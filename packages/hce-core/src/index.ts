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
import { evaporate as runEvaporation, rehydrate as runRehydration } from './maintenance/evaporation.ts';
import { effectiveConfidence, applyDecay, daysBetween } from './maintenance/decay.ts';
import { drill as runDrill } from './retrieve/drillback.ts';
import type {
  Atom,
  AtomCreate,
  DrillResult,
  Entity,
  EntityCreate,
  EvaporationOptions,
  EvaporationResult,
  GraphEdge,
  GraphEdgeCreate,
  HCEConfig,
  HCEStats,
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
export { evaporate, rehydrate } from './maintenance/evaporation.ts';
export { drill } from './retrieve/drillback.ts';
export { effectiveConfidence, applyDecay, daysBetween, isStale } from './maintenance/decay.ts';
export type * from './types.ts';
