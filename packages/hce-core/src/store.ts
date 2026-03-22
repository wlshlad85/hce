/**
 * HCE Store — Message & Atom CRUD with Invariant Enforcement
 *
 * Matches CLINE-BRIEF.md schema exactly:
 *   - Messages with TEXT id, session_id, sequence
 *   - Atoms with subject/predicate/object triples and decay_class
 *   - message_atoms junction table (many-to-many)
 *   - Content-addressed atom IDs: SHA-256(subject + predicate + object + level)
 */

import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  Atom,
  AtomCreate,
  DistillRun,
  Entity,
  EntityCreate,
  GraphEdge,
  GraphEdgeCreate,
  HCEStats,
  Message,
  MessageInput,
  ScoredAtom,
} from './types.ts';

// ── Summary Merge ─────────────────────────────────────────────

/**
 * Merge two summaries by deduplicating sentences.
 * Splits on period/semicolon, trims, deduplicates, rejoins.
 */
function mergeSummaries(a: string, b: string): string {
  const parts = new Set(
    `${a}. ${b}`
      .split(/[.;]/)
      .map(s => s.trim())
      .filter(s => s.length > 0)
  );
  return Array.from(parts).join('. ');
}

// ── CID Computation ───────────────────────────────────────────

/**
 * Compute content-addressed identifier for an atom.
 * CID = SHA-256(subject + '\0' + predicate + '\0' + object + '\0' + level)
 */
export function atomCID(subject: string, predicate: string, object: string, level: number): string {
  return createHash('sha256')
    .update(`${subject}\0${predicate}\0${object}\0${level}`)
    .digest('hex');
}

// ── Store Class ────────────────────────────────────────────────

export class HCEStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  // ── Sessions (RFC-013) ──────────────────────────────────────

  /**
   * Upsert a session row. Called on every ingest.
   * Creates the session if it doesn't exist, otherwise increments message_count
   * and updates last_active_at.
   */
  upsertSession(sessionId: string, metadata?: Record<string, unknown>): void {
    const now = new Date().toISOString();
    try {
      this.db.prepare(`
        INSERT INTO sessions (id, created_at, last_active_at, message_count, metadata_json)
        VALUES (?, ?, ?, 0, ?)
        ON CONFLICT(id) DO UPDATE SET
          last_active_at = excluded.last_active_at,
          message_count = message_count + 1
      `).run(
        sessionId,
        now,
        now,
        metadata ? JSON.stringify(metadata) : null,
      );
    } catch {
      // sessions table may not exist in old schema — skip silently
    }
  }

  // ── Messages (L0 — immutable, monotonic sequence) ───────────

  /**
   * Ingest a batch of messages into L0 storage.
   * Assigns monotonic sequence numbers within session.
   * Populates fts_messages.
   * Returns the inserted message IDs.
   */
  ingest(sessionId: string, messages: MessageInput[]): string[] {
    const ids: string[] = [];

    // Get current max sequence for this session
    const seqRow = this.db.prepare(
      'SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM messages WHERE session_id = ?'
    ).get(sessionId) as { max_seq: number } | undefined;
    let nextSeq = (seqRow?.max_seq ?? 0) + 1;

    const insertMsg = this.db.prepare(`
      INSERT INTO messages (id, session_id, role, content, timestamp, metadata_json, sequence)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    const insertFts = this.db.prepare(
      'INSERT INTO fts_messages(rowid, content) VALUES (last_insert_rowid(), ?)'
    );

    // We need a way to get rowid for FTS. Use a separate approach:
    // Insert message, then insert into FTS with the rowid
    const getRowid = this.db.prepare(
      'SELECT rowid FROM messages WHERE id = ?'
    );

    const insertFtsDirect = this.db.prepare(
      'INSERT INTO fts_messages(rowid, content) VALUES (?, ?)'
    );

    for (const msg of messages) {
      const id = randomUUID();
      const timestamp = msg.timestamp ?? new Date().toISOString();
      const metadataJson = msg.metadata ? JSON.stringify(msg.metadata) : null;

      insertMsg.run(id, sessionId, msg.role, msg.content, timestamp, metadataJson, nextSeq);

      // Get rowid for FTS
      const row = getRowid.get(id) as { rowid: number } | undefined;
      if (row) {
        insertFtsDirect.run(row.rowid, msg.content);
      }

      ids.push(id);
      nextSeq++;
    }

    return ids;
  }

  /**
   * Get a message by ID.
   */
  getMessage(id: string): Message | null {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.rowToMessage(row) : null;
  }

  /**
   * Get all messages in a session, ordered by sequence.
   */
  getSessionMessages(sessionId: string): Message[] {
    const rows = this.db.prepare(
      'SELECT * FROM messages WHERE session_id = ? ORDER BY sequence ASC'
    ).all(sessionId) as Record<string, unknown>[];
    return rows.map(r => this.rowToMessage(r));
  }

  /**
   * Get the last N messages from a session.
   */
  getTailMessages(sessionId: string, count: number): Message[] {
    const rows = this.db.prepare(
      'SELECT * FROM messages WHERE session_id = ? ORDER BY sequence DESC LIMIT ?'
    ).all(sessionId, count) as Record<string, unknown>[];
    return rows.reverse().map(r => this.rowToMessage(r));
  }

  /**
   * Search messages via FTS5.
   */
  searchMessages(query: string, limit: number = 20): Message[] {
    const rows = this.db.prepare(`
      SELECT m.* FROM fts_messages
      JOIN messages m ON m.rowid = fts_messages.rowid
      WHERE fts_messages MATCH ?
      ORDER BY rank
      LIMIT ?
    `).all(query, limit) as Record<string, unknown>[];
    return rows.map(r => this.rowToMessage(r));
  }

  // ── Atoms (L1 — content-addressed, triple-based) ────────────

  /**
   * Write an atom to the store.
   * ID is content-addressed: SHA-256(subject + predicate + object + level).
   * Deduplicates on insert (INSERT OR IGNORE).
   * Returns the atom ID.
   */
  writeAtom(atom: AtomCreate, messageIds: string[], level: number = 1): string {
    const id = atomCID(atom.subject, atom.predicate, atom.object, level);
    const now = new Date().toISOString();

    // Insert atom (dedup by CID)
    this.db.prepare(`
      INSERT OR IGNORE INTO atoms (id, atom_type, subject, predicate, object, confidence, decay_class, valid_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      atom.atom_type,
      atom.subject,
      atom.predicate,
      atom.object,
      atom.confidence ?? 1.0,
      atom.decay_class,
      atom.valid_at ?? null,
      now,
    );

    // Create message_atoms junction records
    if (messageIds.length > 0) {
      const linkStmt = this.db.prepare(
        'INSERT OR IGNORE INTO message_atoms (message_id, atom_id) VALUES (?, ?)'
      );
      for (const msgId of messageIds) {
        linkStmt.run(msgId, id);
      }
    }

    // Populate FTS (idempotent — check before insert)
    const row = this.db.prepare('SELECT rowid FROM atoms WHERE id = ?').get(id) as { rowid: number } | undefined;
    if (row) {
      const existing = this.db.prepare('SELECT rowid FROM fts_atoms WHERE rowid = ?').get(row.rowid);
      if (!existing) {
        this.db.prepare(
          'INSERT INTO fts_atoms(rowid, subject, predicate, object) VALUES (?, ?, ?, ?)'
        ).run(row.rowid, atom.subject, atom.predicate, atom.object);
      }
    }

    return id;
  }

  /**
   * Get an atom by ID.
   */
  getAtom(id: string): Atom | null {
    const row = this.db.prepare('SELECT * FROM atoms WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.rowToAtom(row) : null;
  }

  /**
   * Get all atoms linked to a specific message.
   */
  getAtomsForMessage(messageId: string): Atom[] {
    const rows = this.db.prepare(`
      SELECT a.* FROM atoms a
      JOIN message_atoms ma ON a.id = ma.atom_id
      WHERE ma.message_id = ?
      ORDER BY a.created_at ASC
    `).all(messageId) as Record<string, unknown>[];
    return rows.map(r => this.rowToAtom(r));
  }

  /**
   * Search atoms via FTS5.
   */
  searchAtoms(query: string, limit: number = 10): ScoredAtom[] {
    const rows = this.db.prepare(`
      SELECT a.*, rank AS fts_rank
      FROM fts_atoms
      JOIN atoms a ON a.rowid = fts_atoms.rowid
      WHERE fts_atoms MATCH ?
      ORDER BY rank
      LIMIT ?
    `).all(query, limit) as Record<string, unknown>[];
    return rows.map(r => ({
      ...this.rowToAtom(r),
      score: 1 / (1 + Math.abs(r.fts_rank as number)),
    }));
  }

  // ── Provenance ──────────────────────────────────────────────

  /**
   * Trace an atom back to its source messages via message_atoms.
   */
  traceToMessages(atomId: string): Message[] {
    const rows = this.db.prepare(`
      SELECT DISTINCT m.* FROM messages m
      JOIN message_atoms ma ON m.id = ma.message_id
      WHERE ma.atom_id = ?
      ORDER BY m.sequence ASC
    `).all(atomId) as Record<string, unknown>[];
    return rows.map(r => this.rowToMessage(r));
  }

  /**
   * Check No-Destruction law: every atom must have at least one source message.
   * Returns count of orphan atoms (should be 0).
   */
  checkProvenanceIntegrity(): number {
    const row = this.db.prepare(
      'SELECT COUNT(*) as c FROM atoms WHERE id NOT IN (SELECT atom_id FROM message_atoms)'
    ).get() as { c: number };
    return row.c;
  }

  // ── Entities ────────────────────────────────────────────────

  /**
   * Get an entity by ID.
   */
  getEntity(id: string): Entity | null {
    const row = this.db.prepare('SELECT * FROM entities WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.rowToEntity(row) : null;
  }

  /**
   * Find entity by name or alias.
   */
  findEntityByName(name: string): Entity | null {
    const normalised = name.toLowerCase().trim();

    // Try exact canonical_name match first
    let row = this.db.prepare(
      'SELECT * FROM entities WHERE LOWER(canonical_name) = ?'
    ).get(normalised) as Record<string, unknown> | undefined;

    if (row) return this.rowToEntity(row);

    // Try alias match
    const all = this.db.prepare(
      'SELECT * FROM entities WHERE aliases_json IS NOT NULL'
    ).all() as Record<string, unknown>[];

    for (const r of all) {
      const aliases: string[] = JSON.parse(r.aliases_json as string);
      if (aliases.some(a => a.toLowerCase() === normalised)) {
        return this.rowToEntity(r);
      }
    }

    return null;
  }

  /**
   * Insert or update an entity. Returns the entity ID.
   */
  upsertEntity(entity: EntityCreate): string {
    const now = new Date().toISOString();
    const aliasesJson = entity.aliases ? JSON.stringify(entity.aliases) : null;

    // Try insert first
    const existing = this.getEntity(entity.id);
    if (existing) {
      // Update: increment mention_count, update last_seen, merge aliases
      let mergedAliases: string[] = [];
      if (existing.aliases_json) {
        mergedAliases = JSON.parse(existing.aliases_json);
      }
      if (entity.aliases) {
        for (const alias of entity.aliases) {
          if (!mergedAliases.includes(alias)) {
            mergedAliases.push(alias);
          }
        }
      }

      this.db.prepare(`
        UPDATE entities SET
          mention_count = mention_count + 1,
          last_seen = ?,
          aliases_json = ?
        WHERE id = ?
      `).run(now, JSON.stringify(mergedAliases), entity.id);
    } else {
      this.db.prepare(`
        INSERT INTO entities (id, canonical_name, entity_type, aliases_json, first_seen, last_seen, mention_count)
        VALUES (?, ?, ?, ?, ?, ?, 1)
      `).run(entity.id, entity.canonical_name, entity.entity_type, aliasesJson, now, now);
    }

    return entity.id;
  }

  // ── Graph Edges ─────────────────────────────────────────────

  /**
   * Create a graph edge. EVERY edge must have source_atom_id.
   * Returns the edge ID. Deduplicates by (src, dst, edge_type, source_atom_id).
   */
  createEdge(edge: GraphEdgeCreate): string {
    const id = randomUUID();
    const now = new Date().toISOString();

    // Check for duplicate: same src, dst, type, and source atom
    const existing = this.db.prepare(`
      SELECT id FROM graph_edges
      WHERE src_entity_id = ? AND dst_entity_id = ? AND edge_type = ? AND source_atom_id = ?
    `).get(edge.src_entity_id, edge.dst_entity_id, edge.edge_type, edge.source_atom_id) as { id: string } | undefined;

    if (existing) {
      return existing.id;
    }

    this.db.prepare(`
      INSERT INTO graph_edges (id, src_entity_id, dst_entity_id, edge_type, weight, source_atom_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, edge.src_entity_id, edge.dst_entity_id, edge.edge_type, edge.weight ?? 1.0, edge.source_atom_id, now);

    return id;
  }

  /**
   * Get all edges for an entity (as source or destination).
   */
  getEdgesForEntity(entityId: string): GraphEdge[] {
    const rows = this.db.prepare(`
      SELECT * FROM graph_edges
      WHERE src_entity_id = ? OR dst_entity_id = ?
      ORDER BY created_at DESC
    `).all(entityId, entityId) as Record<string, unknown>[];
    return rows.map(r => this.rowToEdge(r));
  }

  // ── L2 Clusters ─────────────────────────────────────────────

  insertCluster(id: string, clusterType: 'episode' | 'topic', summary: string, startAt: string | null, endAt: string | null): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT OR IGNORE INTO l2_clusters (id, cluster_type, summary, start_at, end_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, clusterType, summary, startAt, endAt, now);

    // FTS
    const row = this.db.prepare('SELECT rowid FROM l2_clusters WHERE id = ?').get(id) as { rowid: number } | undefined;
    if (row) {
      try {
        this.db.prepare('INSERT INTO fts_clusters(rowid, summary) VALUES (?, ?)').run(row.rowid, summary);
      } catch { /* already in FTS */ }
    }
  }

  getAllClusters(): Array<{ id: string; cluster_type: string; summary: string; start_at: string | null; end_at: string | null; created_at: string }> {
    return this.db.prepare('SELECT * FROM l2_clusters ORDER BY created_at ASC').all() as any[];
  }

  // ── L3 Entity States ────────────────────────────────────────

  /**
   * Upsert an entity state. If one already exists for this entity_id,
   * merge summaries and update. Otherwise insert new.
   * Returns the actual row ID used.
   */
  insertEntityState(id: string, entityId: string, stateType: string | null, summary: string, freshnessScore: number): string {
    const now = new Date().toISOString();

    // Check for existing state for this entity
    const existing = this.db.prepare(
      'SELECT id, summary FROM l3_entity_states WHERE entity_id = ? ORDER BY last_verified_at DESC LIMIT 1'
    ).get(entityId) as { id: string; summary: string } | undefined;

    if (existing) {
      // Merge: deduplicate sentences
      const merged = mergeSummaries(existing.summary, summary);
      const mergedTokens = Math.ceil(merged.length / 4);
      this.db.prepare(
        'UPDATE l3_entity_states SET summary = ?, freshness_score = ?, last_verified_at = ? WHERE id = ?'
      ).run(merged, freshnessScore, now, existing.id);
      return existing.id;
    } else {
      this.db.prepare(`
        INSERT INTO l3_entity_states (id, entity_id, state_type, summary, freshness_score, last_verified_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(id, entityId, stateType, summary, freshnessScore, now);
      return id;
    }
  }

  getAllEntityStates(): Array<{ id: string; entity_id: string; state_type: string | null; summary: string; freshness_score: number; last_verified_at: string }> {
    return this.db.prepare('SELECT * FROM l3_entity_states ORDER BY last_verified_at DESC').all() as any[];
  }

  getEntityStatesForEntity(entityId: string): Array<{ id: string; entity_id: string; summary: string; freshness_score: number }> {
    return this.db.prepare('SELECT * FROM l3_entity_states WHERE entity_id = ? ORDER BY last_verified_at DESC').all(entityId) as any[];
  }

  // ── L4 World Model ──────────────────────────────────────────

  /**
   * Upsert a world model entry. If one already exists for this theme,
   * merge summaries and update. Otherwise insert new.
   * (L4 is rebuilt via clearWorldModel() before reduction, but this
   * handles edge cases and direct inserts safely.)
   */
  insertWorldModel(id: string, theme: string, summary: string, importanceScore: number, tokenCost: number): void {
    const existing = this.db.prepare(
      'SELECT id, summary FROM l4_world_model WHERE theme = ? LIMIT 1'
    ).get(theme) as { id: string; summary: string } | undefined;

    if (existing) {
      const merged = mergeSummaries(existing.summary, summary);
      const mergedTokens = Math.ceil(merged.length / 4);
      this.db.prepare(
        'UPDATE l4_world_model SET summary = ?, importance_score = ?, token_cost = ? WHERE id = ?'
      ).run(merged, importanceScore, mergedTokens, existing.id);
    } else {
      this.db.prepare(`
        INSERT INTO l4_world_model (id, theme, summary, importance_score, token_cost)
        VALUES (?, ?, ?, ?, ?)
      `).run(id, theme, summary, importanceScore, tokenCost);
    }
  }

  getAllWorldModel(): Array<{ id: string; theme: string; summary: string; importance_score: number; token_cost: number }> {
    return this.db.prepare('SELECT * FROM l4_world_model ORDER BY importance_score DESC').all() as any[];
  }

  getWorldModelEntry(id: string): { id: string; theme: string; summary: string; importance_score: number; token_cost: number } | null {
    return (this.db.prepare('SELECT * FROM l4_world_model WHERE id = ?').get(id) as any) ?? null;
  }

  getEntityStateEntry(id: string): { id: string; entity_id: string; state_type: string | null; summary: string; freshness_score: number; last_verified_at: string } | null {
    return (this.db.prepare('SELECT * FROM l3_entity_states WHERE id = ?').get(id) as any) ?? null;
  }

  getClusterEntry(id: string): { id: string; cluster_type: string; summary: string; start_at: string | null; end_at: string | null; created_at: string } | null {
    return (this.db.prepare('SELECT * FROM l2_clusters WHERE id = ?').get(id) as any) ?? null;
  }

  clearEntityStates(): void {
    // Remove atom_links pointing from L3
    this.db.prepare('DELETE FROM atom_links WHERE parent_level = 3').run();
    this.db.prepare('DELETE FROM l3_entity_states').run();
  }

  clearWorldModel(): void {
    // Remove atom_links pointing from L4
    this.db.prepare('DELETE FROM atom_links WHERE parent_level = 4').run();
    this.db.prepare('DELETE FROM l4_world_model').run();
  }

  /**
   * Clear upper layers (L2, L3, L4) and related atom_links.
   * Used by distill('upper') to reset the compression hierarchy.
   */
  clearUpperLayers(): void {
    this.db.prepare('DELETE FROM atom_links WHERE parent_level >= 2').run();
    this.db.prepare('DELETE FROM l4_world_model').run();
    this.db.prepare('DELETE FROM l3_entity_states').run();
    this.db.prepare('DELETE FROM l2_clusters').run();
    // Also clear FTS for clusters (FTS is shadow of l2_clusters)
    this.db.prepare('DELETE FROM fts_clusters').run();
  }

  // ── Distill Runs ────────────────────────────────────────────

  insertDistillRun(run: DistillRun): void {
    this.db.prepare(`
      INSERT INTO distill_runs (
        id, mode,
        pre_l3_entity_count, pre_l4_entry_count, pre_l4_total_tokens, pre_information_density,
        post_l3_entity_count, post_l4_entry_count, post_l4_total_tokens, post_information_density,
        compression_ratio, density_gain, entities_merged, entities_pruned,
        created_at, duration_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      run.id,
      run.mode,
      run.pre_l3_entity_count,
      run.pre_l4_entry_count,
      run.pre_l4_total_tokens,
      run.pre_information_density,
      run.post_l3_entity_count,
      run.post_l4_entry_count,
      run.post_l4_total_tokens,
      run.post_information_density,
      run.compression_ratio,
      run.density_gain,
      run.entities_merged,
      run.entities_pruned,
      run.created_at,
      run.duration_ms,
    );
  }

  getDistillRuns(): DistillRun[] {
    return (this.db.prepare('SELECT * FROM distill_runs ORDER BY created_at DESC').all() as Record<string, unknown>[]).map(
      r => ({
        id: r.id as string,
        mode: r.mode as DistillRun['mode'],
        pre_l3_entity_count: r.pre_l3_entity_count as number,
        pre_l4_entry_count: r.pre_l4_entry_count as number,
        pre_l4_total_tokens: r.pre_l4_total_tokens as number,
        pre_information_density: r.pre_information_density as number,
        post_l3_entity_count: r.post_l3_entity_count as number,
        post_l4_entry_count: r.post_l4_entry_count as number,
        post_l4_total_tokens: r.post_l4_total_tokens as number,
        post_information_density: r.post_information_density as number,
        compression_ratio: r.compression_ratio as number,
        density_gain: r.density_gain as number,
        entities_merged: r.entities_merged as number,
        entities_pruned: r.entities_pruned as number,
        created_at: r.created_at as string,
        duration_ms: r.duration_ms as number,
      })
    );
  }

  // ── Atom Links (cross-level provenance) ─────────────────────

  insertAtomLink(parentLevel: number, parentId: string, childLevel: number, childId: string, linkType: string = 'derived_from'): void {
    this.db.prepare(`
      INSERT OR IGNORE INTO atom_links (parent_level, parent_id, child_level, child_id, link_type)
      VALUES (?, ?, ?, ?, ?)
    `).run(parentLevel, parentId, childLevel, childId, linkType);
  }

  getChildLinks(parentId: string): Array<{ parent_level: number; parent_id: string; child_level: number; child_id: string; link_type: string }> {
    return this.db.prepare('SELECT * FROM atom_links WHERE parent_id = ?').all(parentId) as any[];
  }

  getParentLinks(childId: string): Array<{ parent_level: number; parent_id: string; child_level: number; child_id: string; link_type: string }> {
    return this.db.prepare('SELECT * FROM atom_links WHERE child_id = ?').all(childId) as any[];
  }

  // ── Reduction Runs ──────────────────────────────────────────

  insertReductionRun(id: string, levelFrom: number, levelTo: number, itemsIn: number, itemsOut: number, reconstructionLoss: number | null, informationDensity: number | null): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO reduction_runs (id, level_from, level_to, items_in, items_out, reconstruction_loss, information_density, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, levelFrom, levelTo, itemsIn, itemsOut, reconstructionLoss, informationDensity, now);
  }

  getReductionRuns(): Array<{ id: string; level_from: number; level_to: number; items_in: number; items_out: number }> {
    return this.db.prepare('SELECT * FROM reduction_runs ORDER BY created_at DESC').all() as any[];
  }

  // ── Evaporation & Rehydration ───────────────────────────────

  /**
   * Get atoms that haven't been referenced since before the threshold date.
   * Identity atoms are excluded (they never evaporate).
   */
  getStaleAtoms(thresholdDate: string): Atom[] {
    const rows = this.db.prepare(`
      SELECT * FROM atoms
      WHERE decay_class != 'identity'
        AND (last_referenced IS NULL OR last_referenced < ?)
        AND created_at < ?
      ORDER BY created_at ASC
    `).all(thresholdDate, thresholdDate) as Record<string, unknown>[];
    return rows.map(r => this.rowToAtom(r));
  }

  /**
   * Update last_referenced timestamp for an atom.
   */
  updateLastReferenced(atomId: string, now: string): void {
    this.db.prepare('UPDATE atoms SET last_referenced = ? WHERE id = ?').run(now, atomId);
  }

  /**
   * Remove an atom from the FTS index (evaporation).
   * The atom itself is NOT deleted — only its search surface.
   */
  removeFtsAtom(atomId: string): boolean {
    const row = this.db.prepare('SELECT rowid FROM atoms WHERE id = ?').get(atomId) as { rowid: number } | undefined;
    if (!row) return false;
    try {
      this.db.prepare('DELETE FROM fts_atoms WHERE rowid = ?').run(row.rowid);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Restore an atom to the FTS index (rehydration).
   */
  restoreFtsAtom(atomId: string): boolean {
    const atom = this.getAtom(atomId);
    if (!atom) return false;
    const row = this.db.prepare('SELECT rowid FROM atoms WHERE id = ?').get(atomId) as { rowid: number } | undefined;
    if (!row) return false;
    try {
      this.db.prepare(
        'INSERT INTO fts_atoms(rowid, subject, predicate, object) VALUES (?, ?, ?, ?)'
      ).run(row.rowid, atom.subject, atom.predicate, atom.object);
      return true;
    } catch {
      // Already in FTS
      return false;
    }
  }

  /**
   * Deactivate all embeddings for a source item (evaporation).
   * Sets is_active = 0 — does NOT delete.
   */
  deactivateEmbeddings(sourceId: string): number {
    const result = this.db.prepare(
      'UPDATE embeddings SET is_active = 0 WHERE source_id = ? AND is_active = 1'
    ).run(sourceId);
    return (result as any).changes ?? 0;
  }

  /**
   * Reactivate all embeddings for a source item (rehydration).
   * Sets is_active = 1.
   */
  reactivateEmbeddings(sourceId: string): number {
    const result = this.db.prepare(
      'UPDATE embeddings SET is_active = 1 WHERE source_id = ? AND is_active = 0'
    ).run(sourceId);
    return (result as any).changes ?? 0;
  }

  /**
   * Check if an atom has been evaporated (no FTS entry).
   */
  isAtomEvaporated(atomId: string): boolean {
    const row = this.db.prepare('SELECT rowid FROM atoms WHERE id = ?').get(atomId) as { rowid: number } | undefined;
    if (!row) return false;
    const fts = this.db.prepare('SELECT rowid FROM fts_atoms WHERE rowid = ?').get(row.rowid);
    return !fts;
  }

  // ── Bulk Queries ────────────────────────────────────────────

  getAllAtoms(): Atom[] {
    const rows = this.db.prepare('SELECT * FROM atoms ORDER BY created_at ASC').all() as Record<string, unknown>[];
    return rows.map(r => this.rowToAtom(r));
  }

  getAllEntities(): Entity[] {
    const rows = this.db.prepare('SELECT * FROM entities ORDER BY canonical_name ASC').all() as Record<string, unknown>[];
    return rows.map(r => this.rowToEntity(r));
  }

  getAtomCount(): number {
    return (this.db.prepare('SELECT COUNT(*) as c FROM atoms').get() as { c: number }).c;
  }

  /**
   * Count atoms where subject or object matches the entity's canonical name.
   * Used to compute atom density for L3→L4 importance scoring.
   * Returns 0 if entity not found.
   */
  getAtomCountForEntity(entityId: string): number {
    const entity = this.db.prepare(
      'SELECT canonical_name FROM entities WHERE id = ?'
    ).get(entityId) as { canonical_name: string } | undefined;

    if (!entity) return 0;

    const name = entity.canonical_name.toLowerCase();
    const row = this.db.prepare(`
      SELECT COUNT(*) as c FROM atoms
      WHERE LOWER(subject) = ? OR LOWER(object) = ?
    `).get(name, name) as { c: number };

    return row?.c ?? 0;
  }

  // ── Stats ───────────────────────────────────────────────────

  stats(): HCEStats {
    const q = (sql: string) => (this.db.prepare(sql).get() as { c: number }).c;

    const pageCount = (this.db.prepare('PRAGMA page_count').get() as { page_count: number }).page_count;
    const pageSize = (this.db.prepare('PRAGMA page_size').get() as { page_size: number }).page_size;

    return {
      messages: q('SELECT COUNT(*) as c FROM messages'),
      atoms: q('SELECT COUNT(*) as c FROM atoms'),
      entities: q('SELECT COUNT(*) as c FROM entities'),
      edges: q('SELECT COUNT(*) as c FROM graph_edges'),
      clusters: q('SELECT COUNT(*) as c FROM l2_clusters'),
      entity_states: q('SELECT COUNT(*) as c FROM l3_entity_states'),
      world_model_entries: q('SELECT COUNT(*) as c FROM l4_world_model'),
      dbSizeBytes: pageCount * pageSize,
    };
  }

  // ── Row Mappers ─────────────────────────────────────────────

  private rowToMessage(row: Record<string, unknown>): Message {
    return {
      id: row.id as string,
      session_id: row.session_id as string,
      role: row.role as Message['role'],
      content: row.content as string,
      timestamp: row.timestamp as string,
      metadata_json: (row.metadata_json as string) ?? null,
      sequence: row.sequence as number,
    };
  }

  private rowToAtom(row: Record<string, unknown>): Atom {
    return {
      id: row.id as string,
      atom_type: row.atom_type as Atom['atom_type'],
      subject: row.subject as string,
      predicate: row.predicate as string,
      object: row.object as string,
      confidence: row.confidence as number,
      decay_class: row.decay_class as Atom['decay_class'],
      valid_at: (row.valid_at as string) ?? null,
      last_referenced: (row.last_referenced as string) ?? null,
      created_at: row.created_at as string,
    };
  }

  private rowToEntity(row: Record<string, unknown>): Entity {
    return {
      id: row.id as string,
      canonical_name: row.canonical_name as string,
      entity_type: row.entity_type as Entity['entity_type'],
      aliases_json: (row.aliases_json as string) ?? null,
      first_seen: row.first_seen as string,
      last_seen: row.last_seen as string,
      mention_count: row.mention_count as number,
    };
  }

  private rowToEdge(row: Record<string, unknown>): GraphEdge {
    return {
      id: row.id as string,
      src_entity_id: row.src_entity_id as string,
      dst_entity_id: row.dst_entity_id as string,
      edge_type: row.edge_type as string,
      weight: row.weight as number,
      source_atom_id: row.source_atom_id as string,
      created_at: row.created_at as string,
    };
  }
}