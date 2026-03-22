/**
 * HCE — Holographic Context Engine
 *
 * Provenance-aware hierarchical memory for LLM agents.
 * Zero runtime dependencies. Uses node:sqlite (built-in on Node 25.x).
 *
 * @example
 * ```typescript
 * import { HCE } from 'hce-core';
 *
 * const hce = new HCE({ dbPath: './hce.db' });
 * const ids = hce.ingest('session-1', [
 *   { role: 'user', content: 'Hello, world!' },
 * ]);
 * ```
 */

import { openDatabase } from './db/connection.ts';
import { migrate } from './db/migrate.ts';
import { HCEStore, atomCID } from './store.ts';
import { EntityResolver } from './extract/entity-resolver.ts';
import { reduceL1toL2 } from './reduce/l1-to-l2.ts';
import { reduceL2toL3 } from './reduce/l2-to-l3.ts';
import { reduceL3toL4, holographicBound } from './reduce/l3-to-l4.ts';
import { health as computeHealth } from './maintenance/health.ts';
import { evaporate as runEvaporation, rehydrate as runRehydration } from './maintenance/evaporation.ts';
import { effectiveConfidence, applyDecay, daysBetween } from './maintenance/decay.ts';
import { drill as runDrill } from './retrieve/drillback.ts';
import { randomUUID } from 'node:crypto';
import type {
  Atom,
  AtomCreate,
  AssembledContext,
  DistillMode,
  DistillOptions,
  DistillRun,
  DrillResult,
  Entity,
  EntityCreate,
  EvaporationOptions,
  EvaporationResult,
  GraphEdge,
  GraphEdgeCreate,
  HCEConfig,
  HCEStats,
  HealthReport,
  Message,
  MessageInput,
  OllamaClient,
  ScoredAtom,
} from './types.ts';

export class HCE {
  private readonly store: HCEStore;
  private readonly entityResolver: EntityResolver;

  constructor(config: HCEConfig, ollamaClient?: OllamaClient) {
    const db = openDatabase(config.dbPath);
    migrate(db);
    this.store = new HCEStore(db);
    this.entityResolver = new EntityResolver(this.store, ollamaClient);
  }

  // ── Messages (L0) ──────────────────────────────────────────

  /** Ingest a batch of messages into L0. Returns message IDs. */
  ingest(sessionId: string, messages: MessageInput[]): string[] {
    return this.store.ingest(sessionId, messages);
  }

  /** Get a message by ID. */
  getMessage(id: string): Message | null {
    return this.store.getMessage(id);
  }

  /** Get all messages in a session, ordered by sequence. */
  getSessionMessages(sessionId: string): Message[] {
    return this.store.getSessionMessages(sessionId);
  }

  // ── Atoms (L1) ─────────────────────────────────────────────

  /** Write an atom with provenance links. Returns atom ID (content-addressed). */
  writeAtom(atom: AtomCreate, messageIds: string[], level?: number): string {
    return this.store.writeAtom(atom, messageIds, level);
  }

  /** Get an atom by ID. */
  getAtom(id: string): Atom | null {
    return this.store.getAtom(id);
  }

  /** Get atoms linked to a specific message. */
  getAtomsForMessage(messageId: string): Atom[] {
    return this.store.getAtomsForMessage(messageId);
  }

  // ── Search ──────────────────────────────────────────────────

  /** Search atoms via FTS5. */
  searchAtoms(query: string, limit?: number): ScoredAtom[] {
    return this.store.searchAtoms(query, limit);
  }

  /** Search messages via FTS5. */
  searchMessages(query: string, limit?: number): Message[] {
    return this.store.searchMessages(query, limit);
  }

  // ── Provenance ──────────────────────────────────────────────

  /** Trace an atom back to its source messages. */
  traceToMessages(atomId: string): Message[] {
    return this.store.traceToMessages(atomId);
  }

  /** Check provenance integrity. Returns count of orphan atoms (should be 0). */
  checkProvenanceIntegrity(): number {
    return this.store.checkProvenanceIntegrity();
  }

  // ── Entities ────────────────────────────────────────────────

  /** Get an entity by ID. */
  getEntity(id: string): Entity | null {
    return this.store.getEntity(id);
  }

  /** Find entity by name or alias. */
  findEntityByName(name: string): Entity | null {
    return this.store.findEntityByName(name);
  }

  /** Upsert an entity. */
  upsertEntity(entity: EntityCreate): string {
    return this.store.upsertEntity(entity);
  }

  /** Resolve entities from atoms and create graph edges. */
  async resolveEntities(atoms: Atom[]) {
    return this.entityResolver.resolveFromAtoms(atoms);
  }

  // ── Graph ───────────────────────────────────────────────────

  /** Create a graph edge with evidence link. */
  createEdge(edge: GraphEdgeCreate): string {
    return this.store.createEdge(edge);
  }

  /** Get edges for an entity. */
  getEdgesForEntity(entityId: string): GraphEdge[] {
    return this.store.getEdgesForEntity(entityId);
  }

  // ── Reduction Pipeline ──────────────────────────────────────

  /** Run full L1→L2→L3→L4 reduction pipeline. Idempotent. */
  reduce(): { l1_to_l2: { clustersCreated: number; atomsProcessed: number }; l2_to_l3: { statesCreated: number; entitiesProcessed: number }; l3_to_l4: { entriesCreated: number; totalTokens: number; bound: number } } {
    const l2 = reduceL1toL2(this.store);
    const l3 = reduceL2toL3(this.store);
    const l4 = reduceL3toL4(this.store);
    return { l1_to_l2: l2, l2_to_l3: l3, l3_to_l4: l4 };
  }

  // ── Health ─────────────────────────────────────────────────

  /** Full health report: reconstruction loss, density, freshness, bound compliance. */
  health(): HealthReport {
    return computeHealth(this.store);
  }

  // ── Distillation (RFC-010) ─────────────────────────────────

  /**
   * Re-distill the upper layers (L2–L4) from L1 atoms.
   *
   * Phase 1: mode='upper' only.
   * Clears L2, L3, L4 and re-runs the full reduction pipeline,
   * recording compression metrics as a DistillRun.
   */
  distill(mode: DistillMode = 'upper', options?: DistillOptions): DistillRun {
    if (mode !== 'upper') {
      throw new Error(`distill mode '${mode}' not yet implemented`);
    }

    const startMs = Date.now();

    // 1. Snapshot pre-distill metrics
    const preEntityStates = this.store.getAllEntityStates();
    const preWorldModel = this.store.getAllWorldModel();
    const preL3Count = preEntityStates.length;
    const preL4Count = preWorldModel.length;
    const preL4Tokens = preWorldModel.reduce((sum, w) => sum + w.token_cost, 0);

    const preHealth = computeHealth(this.store);
    const preRuns = this.store.getReductionRuns();
    const preLatestDensity = preRuns.length > 0 ? (preRuns[0].information_density ?? 0) : 0;

    // 2. Clear L2, L3, L4 (preserves L0 messages and L1 atoms)
    this.store.clearUpperLayers();

    // 3. Re-run full reduction pipeline: L1→L2→L3→L4
    reduceL1toL2(this.store);
    reduceL2toL3(this.store);
    reduceL3toL4(this.store);

    // 4. Snapshot post-distill metrics
    const postEntityStates = this.store.getAllEntityStates();
    const postWorldModel = this.store.getAllWorldModel();
    const postL3Count = postEntityStates.length;
    const postL4Count = postWorldModel.length;
    const postL4Tokens = postWorldModel.reduce((sum, w) => sum + w.token_cost, 0);

    const postRuns = this.store.getReductionRuns();
    const postLatestDensity = postRuns.length > 0 ? (postRuns[0].information_density ?? 0) : 0;

    const durationMs = Date.now() - startMs;

    // 5. Compute compression stats
    const compressionRatio = preL4Tokens > 0 ? postL4Tokens / preL4Tokens : 1;
    const densityGain = postLatestDensity - preLatestDensity;

    // Count merges: entity states that got merged (more atoms going in than states out)
    const entitiesMerged = Math.max(0, preL3Count - postL3Count);
    const entitiesPruned = 0; // Phase 1: no pruning

    // 6. Warn if density declined
    if (densityGain < 0) {
      process.stderr.write(
        `[HCE distill] WARNING: information density declined after distillation (gain=${densityGain.toFixed(4)}). ` +
        `Pre: ${preLatestDensity.toFixed(4)}, Post: ${postLatestDensity.toFixed(4)}\n`
      );
    }

    // 7. Record and return DistillRun
    const run: DistillRun = {
      id: randomUUID(),
      mode,
      pre_l3_entity_count: preL3Count,
      pre_l4_entry_count: preL4Count,
      pre_l4_total_tokens: preL4Tokens,
      pre_information_density: preLatestDensity,
      post_l3_entity_count: postL3Count,
      post_l4_entry_count: postL4Count,
      post_l4_total_tokens: postL4Tokens,
      post_information_density: postLatestDensity,
      compression_ratio: compressionRatio,
      density_gain: densityGain,
      entities_merged: entitiesMerged,
      entities_pruned: entitiesPruned,
      created_at: new Date().toISOString(),
      duration_ms: durationMs,
    };

    this.store.insertDistillRun(run);
    return run;
  }

  /** Get all past distillation runs, ordered by created_at desc. */
  getDistillRuns(): DistillRun[] {
    return this.store.getDistillRuns();
  }

  // ── World Model ────────────────────────────────────────────

  /** Get current L4 world model entries. */
  world(): { worldModel: Array<{ id: string; theme: string; summary: string; importance_score: number; token_cost: number }>; l4Tokens: number; holographicBound: number } {
    const wm = this.store.getAllWorldModel();
    const atomCount = this.store.getAtomCount();
    return {
      worldModel: wm,
      l4Tokens: wm.reduce((sum, w) => sum + w.token_cost, 0),
      holographicBound: holographicBound(atomCount),
    };
  }

  // ── Context Assembly (CLINE-BRIEF §13.6) ───────────────────

  /**
   * Assemble runtime context from the hierarchy.
   *
   * Algorithm:
   *  1. World model (L4) — filtered by query if provided
   *  2. Entity states (L3) — filtered by query if provided
   *  3. Graph relationships — edges for top entities
   *  4. Active themes — top L2 clusters
   *  5. Message tail — last N messages from session
   *
   * Full semantic search version (with embeddings + temperature)
   * requires Ollama embed endpoint. This is the deterministic path.
   */
  context(sessionId?: string, options?: { tailCount?: number; budget?: number; query?: string; worldMaxItems?: number; entityMaxItems?: number }): AssembledContext & { graphRelationships?: Array<{ source: string; relation: string; target: string }>; activeThemes?: Array<{ type: string; summary: string }> } {
    const tailCount = options?.tailCount ?? 32;
    const budget = options?.budget ?? 4000;
    const query = options?.query?.toLowerCase() || '';
    const worldMaxItems = options?.worldMaxItems ?? 4;
    const entityMaxItems = options?.entityMaxItems ?? 3;

    let worldModel = this.store.getAllWorldModel();
    let entityStates = this.store.getAllEntityStates();

    // Query-aware filtering and ranking
    if (query) {
      // Score world model entries
      worldModel = worldModel
        .map(w => ({
          ...w,
          _score:
            (query.includes(w.theme.toLowerCase()) ? 5 : 0) +
            w.summary
              .toLowerCase()
              .split(/\W+/)
              .filter(word => word.length > 2 && query.includes(word)).length,
        }))
        .sort((a, b) => b._score - a._score)
        .slice(0, worldMaxItems);

      // Score entity states
      entityStates = entityStates
        .map(e => ({
          ...e,
          _score:
            (query.includes(e.entity_id?.toLowerCase() || '') ? 5 : 0) +
            e.summary
              .toLowerCase()
              .split(/\W+/)
              .filter(word => word.length > 2 && query.includes(word)).length,
        }))
        .filter(e => e._score > 0)
        .sort((a, b) => b._score - a._score)
        .slice(0, entityMaxItems);
    } else {
      // No query: just take top items
      worldModel = worldModel.slice(0, worldMaxItems);
      entityStates = entityStates.slice(0, entityMaxItems);
    }

    const atomCount = this.store.getAtomCount();
    const bound = holographicBound(atomCount);

    // Section: World Model
    const wmLines: string[] = [];
    if (worldModel.length > 0) {
      wmLines.push('═══ WORLD MODEL ═══');
      for (const w of worldModel) wmLines.push(`• [${w.theme}] ${w.summary}`);
    }
    const wmText = wmLines.join('\n');
    const wmTokens = Math.ceil(wmText.length / 4);

    // Section: Entity States
    const esLines: string[] = [];
    if (entityStates.length > 0) {
      esLines.push('═══ ENTITY STATES ═══');
      for (const s of entityStates) esLines.push(`• [${s.entity_id}] ${s.summary.slice(0, 150)}`);
    }
    const esText = esLines.join('\n');
    const esTokens = Math.ceil(esText.length / 4);

    // Section: Message Tail
    const tailLines: string[] = [];
    if (sessionId) {
      const tail = this.store.getTailMessages(sessionId, tailCount);
      if (tail.length > 0) {
        tailLines.push('═══ CONVERSATION ═══');
        for (const m of tail) tailLines.push(`[${m.role}] ${m.content}`);
      }
    }
    const tailText = tailLines.join('\n');
    const tailTokens = Math.ceil(tailText.length / 4);

    // Section: Graph context (entities mentioned in world model)
    const graphLines: string[] = [];
    const graphRelationships: Array<{ source: string; relation: string; target: string }> = [];
    const entities = this.store.getAllEntities();
    const entitiesWithEdges = entities.filter(e => {
      const edges = this.store.getEdgesForEntity(e.id);
      return edges.length > 0;
    });
    if (entitiesWithEdges.length > 0) {
      graphLines.push('═══ RELATIONSHIPS ═══');
      for (const e of entitiesWithEdges.slice(0, 10)) {
        const edges = this.store.getEdgesForEntity(e.id);
        for (const edge of edges.slice(0, 3)) {
          graphLines.push(`• ${e.canonical_name} —[${edge.edge_type}]→ ${edge.dst_entity_id}`);
          graphRelationships.push({
            source: e.canonical_name,
            relation: edge.edge_type,
            target: edge.dst_entity_id,
          });
        }
      }
    }
    const graphText = graphLines.join('\n');

    // Section: Themes (L2 clusters)
    const clusters = this.store.getAllClusters();
    const themeLines: string[] = [];
    const activeThemes: Array<{ type: string; summary: string }> = [];
    if (clusters.length > 0) {
      themeLines.push('═══ ACTIVE THEMES ═══');
      for (const c of clusters.slice(0, 5)) {
        themeLines.push(`• [${c.cluster_type}] ${c.summary.slice(0, 100)}`);
        activeThemes.push({
          type: c.cluster_type,
          summary: c.summary.slice(0, 100),
        });
      }
    }

    const totalTokens = wmTokens + esTokens + tailTokens;
    const sections = [wmText, esText, graphText, themeLines.join('\n'), tailText].filter(Boolean);
    const formatted = sections.join('\n\n');

    return {
      worldModel: wmText,
      entityStates: esLines.slice(1), // without header
      graphContext: graphLines.slice(1),
      themes: themeLines.slice(1),
      episodes: [],
      messageTail: tailLines.slice(1),
      formatted,
      graphRelationships,
      activeThemes,
      stats: {
        totalTokens,
        perSection: {
          worldModel: wmTokens,
          entityStates: esTokens,
          messageTail: tailTokens,
        },
        itemsIncluded: worldModel.length + entityStates.length,
        itemsExcluded: 0,
      },
    };
  }

  // ── Evaporation & Decay ─────────────────────────────────────

  /** Run evaporation pass: deactivate retrieval surfaces for stale atoms. */
  evaporate(opts?: EvaporationOptions): EvaporationResult {
    return runEvaporation(this.store, opts);
  }

  /** Rehydrate a dormant atom: restore its retrieval surfaces. */
  rehydrate(id: string): boolean {
    return runRehydration(this.store, id);
  }

  // ── Provenance Drill ────────────────────────────────────────

  /** Drill into provenance chain for any ID (L4/L3/L2/L1). Returns full tree to L0 messages. */
  drill(id: string): DrillResult {
    return runDrill(this.store, id);
  }

  // ── Stats ───────────────────────────────────────────────────

  /** Get database statistics. */
  stats(): HCEStats {
    return this.store.stats();
  }
}

// ── Re-exports ────────────────────────────────────────────────

export { atomCID } from './store.ts';
export { HCEStore } from './store.ts';
export { openDatabase } from './db/connection.ts';
export { migrate } from './db/migrate.ts';
export { EntityResolver, normaliseEntityId } from './extract/entity-resolver.ts';
export { reduceL1toL2 } from './reduce/l1-to-l2.ts';
export { reduceL2toL3 } from './reduce/l2-to-l3.ts';
export { reduceL3toL4, holographicBound } from './reduce/l3-to-l4.ts';
export { health } from './maintenance/health.ts';
export { evaporate, rehydrate } from './maintenance/evaporation.ts';
export { drill } from './retrieve/drillback.ts';
export { effectiveConfidence, applyDecay, daysBetween, isStale } from './maintenance/decay.ts';
export type * from './types.ts';
