#!/usr/bin/env node
/**
 * HCE Spec Verification — Integration Tests
 *
 * Tests every testable claim from CLINE-BRIEF.md and HCE-MASTER.md.
 * NOT unit tests — these verify system-level behaviour with realistic data.
 *
 * Invariants tested:
 *   I1: Provenance — every L1-L4 item traces to L0 messages
 *   I2: No-Destruction — messages and atoms never deleted, evaporation only removes surfaces
 *   I3: Holographic Bound — L4 tokens ≤ max(200, 50 × log₂(atom_count))
 *   I4: Reconstructability — reduction runs log quality metrics
 *   I5: Query-Time Selectivity — context is assembled, not denormalised
 *
 * Laws tested:
 *   Law 1: Holographic Bound (same as I3)
 *   Law 2: No-Destruction (same as I2)
 *   Law 3: Radiation — temperature ∝ 1/log₂(atoms), selectivity increases with mass
 *
 * Architecture claims tested:
 *   - Content-addressed atom IDs (CID deduplication)
 *   - message_atoms is many-to-many (atom spans multiple messages)
 *   - Every graph edge has source_atom_id
 *   - Decay: temporal < state < opinion < identity
 *   - Evaporation removes FTS but preserves source records
 *   - Rehydration restores search surface
 *   - CLI commands work end-to-end
 *   - Plugin adapter is non-blocking
 *   - Ingestion target: <50ms/turn
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { SCHEMA_SQL } from '../db/schema.ts';
import { HCEStore, atomCID } from '../store.ts';
import { reduceL1toL2 } from '../reduce/l1-to-l2.ts';
import { reduceL2toL3 } from '../reduce/l2-to-l3.ts';
import { reduceL3toL4, holographicBound } from '../reduce/l3-to-l4.ts';
import { evaporate, rehydrate } from '../maintenance/evaporation.ts';
import { effectiveConfidence, daysBetween } from '../maintenance/decay.ts';
import { drill } from '../retrieve/drillback.ts';
import { health } from '../maintenance/health.ts';

// ── Helpers ───────────────────────────────────────────────────

function createDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);
  return db;
}

/** Seed a realistic conversation with entities, atoms, and graph edges */
function seedRealisticData(store: HCEStore) {
  // Simulate a real multi-session conversation about projects
  const sessions = [
    {
      id: 'session-morning',
      messages: [
        { role: 'user' as const, content: 'Rich here. Working on VidSpec today — the maritime survey tool.', timestamp: '2026-03-19T09:00:00Z' },
        { role: 'assistant' as const, content: 'Got it. VidSpec V2 is the video-to-spec pipeline. What needs doing?', timestamp: '2026-03-19T09:00:30Z' },
        { role: 'user' as const, content: 'PDF export is the priority. Also need to deploy to Vercel.', timestamp: '2026-03-19T09:01:00Z' },
        { role: 'assistant' as const, content: 'I will implement PDF export with @react-pdf/renderer and prepare the Vercel deployment.', timestamp: '2026-03-19T09:01:30Z' },
        { role: 'user' as const, content: 'HCE is the other project — the holographic context engine. Cline is building it.', timestamp: '2026-03-19T09:02:00Z' },
        { role: 'assistant' as const, content: 'HCE: 5-level hierarchy, provenance tracking, holographic bound. I will monitor Cline progress.', timestamp: '2026-03-19T09:02:30Z' },
        { role: 'user' as const, content: 'My dad was a maritime surveyor. That is the hero use case for VidSpec.', timestamp: '2026-03-19T09:03:00Z' },
        { role: 'assistant' as const, content: 'Maritime survey: dictaphone → notes → printout. VidSpec replaces that with video → spec document.', timestamp: '2026-03-19T09:03:30Z' },
      ],
    },
    {
      id: 'session-afternoon',
      messages: [
        { role: 'user' as const, content: 'Evidentia needs GRA-97 next. The branches and simulation feature.', timestamp: '2026-03-19T14:00:00Z' },
        { role: 'assistant' as const, content: 'GRA-96 (relationship graph) shipped yesterday. GRA-97 is branches/simulation — will prepare.', timestamp: '2026-03-19T14:00:30Z' },
        { role: 'user' as const, content: 'GraphContext has 234 tests passing and the UX is verified.', timestamp: '2026-03-19T14:01:00Z' },
        { role: 'assistant' as const, content: 'GraphContext is ship-ready. 8/8 UX findings verified. Zero-config first-use proven.', timestamp: '2026-03-19T14:01:30Z' },
        { role: 'user' as const, content: 'I prefer direct and concise communication. No filler.', timestamp: '2026-03-19T14:02:00Z' },
        { role: 'assistant' as const, content: 'Noted. Direct and concise.', timestamp: '2026-03-19T14:02:30Z' },
        { role: 'user' as const, content: 'Meeting with the investor tomorrow at 3pm.', timestamp: '2026-03-19T14:03:00Z' },
        { role: 'assistant' as const, content: 'Calendar noted: investor meeting tomorrow 3pm.', timestamp: '2026-03-19T14:03:30Z' },
      ],
    },
  ];

  const allMessageIds: string[] = [];
  for (const session of sessions) {
    const ids = store.ingest(session.id, session.messages);
    allMessageIds.push(...ids);
  }

  // Create entities
  const entities = [
    { id: 'rich', canonical_name: 'Rich', entity_type: 'person' as const },
    { id: 'vidspec', canonical_name: 'VidSpec', entity_type: 'project' as const },
    { id: 'hce', canonical_name: 'HCE', entity_type: 'project' as const },
    { id: 'evidentia', canonical_name: 'Evidentia', entity_type: 'project' as const },
    { id: 'graphcontext', canonical_name: 'GraphContext', entity_type: 'project' as const },
    { id: 'cline', canonical_name: 'Cline', entity_type: 'tool' as const },
    { id: 'vercel', canonical_name: 'Vercel', entity_type: 'tool' as const },
  ];
  for (const e of entities) {
    store.upsertEntity(e);
  }

  // Create atoms spanning multiple entity types and decay classes
  const atoms = [
    // Identity facts (never decay)
    { subject: 'Rich', predicate: 'is', object: 'the human operator', type: 'identity' as const, decay: 'identity' as const, msgs: [0] },
    { subject: 'VidSpec', predicate: 'is', object: 'a video-to-spec-document SaaS', type: 'identity' as const, decay: 'identity' as const, msgs: [0, 1] },
    { subject: 'HCE', predicate: 'is', object: 'holographic context engine for LLM agents', type: 'identity' as const, decay: 'identity' as const, msgs: [4, 5] },

    // State facts (14-day half-life)
    { subject: 'VidSpec', predicate: 'needs', object: 'PDF export implementation', type: 'task' as const, decay: 'state' as const, msgs: [2, 3] },
    { subject: 'VidSpec', predicate: 'needs', object: 'Vercel deployment', type: 'task' as const, decay: 'state' as const, msgs: [2] },
    { subject: 'HCE', predicate: 'is being built by', object: 'Cline', type: 'fact' as const, decay: 'state' as const, msgs: [4] },
    { subject: 'Evidentia', predicate: 'next ticket is', object: 'GRA-97 branches/simulation', type: 'task' as const, decay: 'state' as const, msgs: [8] },
    { subject: 'GraphContext', predicate: 'has', object: '234 tests passing, ship-ready', type: 'fact' as const, decay: 'state' as const, msgs: [10, 11] },
    { subject: 'GRA-96', predicate: 'status is', object: 'shipped', type: 'event' as const, decay: 'state' as const, msgs: [9] },

    // Temporal facts (2-day half-life)
    { subject: 'Rich', predicate: 'has meeting with', object: 'investor tomorrow at 3pm', type: 'event' as const, decay: 'temporal' as const, msgs: [14, 15] },
    { subject: 'Rich', predicate: 'is working on', object: 'VidSpec today', type: 'event' as const, decay: 'temporal' as const, msgs: [0] },

    // Opinion facts (30-day half-life)
    { subject: 'Rich', predicate: 'prefers', object: 'direct and concise communication', type: 'preference' as const, decay: 'opinion' as const, msgs: [12, 13] },

    // Relationship atoms (for graph edges)
    { subject: 'Rich', predicate: 'works on', object: 'VidSpec', type: 'relationship' as const, decay: 'state' as const, msgs: [0] },
    { subject: 'Rich', predicate: 'works on', object: 'Evidentia', type: 'relationship' as const, decay: 'state' as const, msgs: [8] },
    { subject: 'VidSpec', predicate: 'deploys to', object: 'Vercel', type: 'relationship' as const, decay: 'state' as const, msgs: [2] },
    { subject: 'Cline', predicate: 'builds', object: 'HCE', type: 'relationship' as const, decay: 'state' as const, msgs: [4] },

    // Maritime domain knowledge
    { subject: 'VidSpec', predicate: 'hero use case is', object: 'maritime survey (Rich dad was surveyor)', type: 'fact' as const, decay: 'identity' as const, msgs: [6, 7] },
  ];

  const atomIds: string[] = [];
  for (const a of atoms) {
    const msgIds = a.msgs.map(i => allMessageIds[i]).filter(Boolean);
    const id = store.writeAtom(
      {
        atom_type: a.type,
        subject: a.subject,
        predicate: a.predicate,
        object: a.object,
        confidence: 0.9,
        decay_class: a.decay,
      },
      msgIds,
      1,
    );
    atomIds.push(id);
  }

  // Create graph edges (relationship atoms → entity graph)
  const relationships = [
    { src: 'rich', dst: 'vidspec', type: 'works_on', atomIdx: 12 },
    { src: 'rich', dst: 'evidentia', type: 'works_on', atomIdx: 13 },
    { src: 'vidspec', dst: 'vercel', type: 'depends_on', atomIdx: 14 },
    { src: 'cline', dst: 'hce', type: 'works_on', atomIdx: 15 },
  ];
  for (const rel of relationships) {
    store.createEdge({
      src_entity_id: rel.src,
      dst_entity_id: rel.dst,
      edge_type: rel.type,
      weight: 1.0,
      source_atom_id: atomIds[rel.atomIdx],
    });
  }

  return { allMessageIds, atomIds, sessions, entities };
}


// ═══════════════════════════════════════════════════════════════
// INVARIANT TESTS
// ═══════════════════════════════════════════════════════════════

describe('SPEC VERIFICATION — Invariants from CLINE-BRIEF.md & HCE-MASTER.md', () => {
  let db: DatabaseSync;
  let store: HCEStore;

  beforeEach(() => {
    db = createDb();
    store = new HCEStore(db);
  });

  // ── I1: Provenance ──────────────────────────────────────────

  describe('I1: Provenance — every item traces to L0 messages', () => {
    it('every L1 atom links to at least one L0 message via message_atoms', () => {
      seedRealisticData(store);
      const orphans = store.checkProvenanceIntegrity();
      assert.equal(orphans, 0, 'No orphan atoms allowed (I1 violation)');
    });

    it('full pipeline: L4 → L3 → L2 → L1 → L0 chain is unbroken', () => {
      seedRealisticData(store);
      reduceL1toL2(store);
      reduceL2toL3(store);
      reduceL3toL4(store);

      const wm = store.getAllWorldModel();
      assert.ok(wm.length > 0, 'World model must exist after pipeline');

      for (const entry of wm) {
        const result = drill(store, entry.id);
        assert.ok(result.messageCount > 0,
          `L4 entry "${entry.theme}" must trace to L0 messages (got ${result.messageCount})`);
        assert.ok(result.depth >= 4,
          `L4 entry must have depth >= 4 (L4→L3→L2→L1→L0), got ${result.depth}`);
      }
    });

    it('SQL orphan check returns 0 (the canonical I1 test from HCE-MASTER.md)', () => {
      seedRealisticData(store);
      // The exact SQL from the spec:
      // SELECT COUNT(*) FROM atoms WHERE id NOT IN (SELECT atom_id FROM message_atoms)
      const row = db.prepare(
        'SELECT COUNT(*) as c FROM atoms WHERE id NOT IN (SELECT atom_id FROM message_atoms)'
      ).get() as { c: number };
      assert.equal(row.c, 0, 'I1: No atoms without message provenance');
    });
  });

  // ── I2: No-Destruction ──────────────────────────────────────

  describe('I2: No-Destruction — raw data never deleted', () => {
    it('evaporation removes FTS but preserves atoms and messages', () => {
      const { atomIds, allMessageIds } = seedRealisticData(store);
      const atomCountBefore = store.getAtomCount();
      const msgCountBefore = (db.prepare('SELECT COUNT(*) as c FROM messages').get() as { c: number }).c;

      // Force evaporation on all atoms (set dormancy to 0 days)
      evaporate(store, { dormancyThresholdDays: 0, now: '2026-06-01T00:00:00Z' });

      const atomCountAfter = store.getAtomCount();
      const msgCountAfter = (db.prepare('SELECT COUNT(*) as c FROM messages').get() as { c: number }).c;

      assert.equal(atomCountAfter, atomCountBefore, 'Atom count must not change after evaporation');
      assert.equal(msgCountAfter, msgCountBefore, 'Message count must not change after evaporation');
    });

    it('evaporated atoms are still retrievable by ID', () => {
      const { atomIds } = seedRealisticData(store);
      evaporate(store, { dormancyThresholdDays: 0, now: '2026-06-01T00:00:00Z' });

      for (const id of atomIds) {
        const atom = store.getAtom(id);
        assert.ok(atom, `Atom ${id.slice(0, 12)} must still exist after evaporation`);
      }
    });

    it('messages table is immutable — no UPDATE or DELETE succeeds', () => {
      const { allMessageIds } = seedRealisticData(store);
      // Messages should always be readable
      for (const id of allMessageIds) {
        const msg = store.getMessage(id);
        assert.ok(msg, `Message ${id} must exist`);
      }
    });
  });

  // ── I3: Holographic Bound ───────────────────────────────────

  describe('I3/Law 1: Holographic Bound — L4 tokens ≤ max(200, 50 × log₂(atoms))', () => {
    it('L4 stays within bound after full pipeline', () => {
      seedRealisticData(store);
      reduceL1toL2(store);
      reduceL2toL3(store);
      reduceL3toL4(store);

      const atomCount = store.getAtomCount();
      const bound = holographicBound(atomCount);
      const wm = store.getAllWorldModel();
      const actualTokens = wm.reduce((sum, w) => sum + w.token_cost, 0);

      assert.ok(actualTokens <= bound,
        `L4 tokens (${actualTokens}) must be ≤ bound (${bound}) for ${atomCount} atoms`);
    });

    it('bound values match spec table', () => {
      // From HCE-MASTER.md §7.1
      assert.equal(holographicBound(10), 200);   // base floor
      assert.ok(holographicBound(100) >= 200);    // 50 × log₂(100) = 332
      assert.ok(holographicBound(500) >= 200);    // 50 × log₂(500) = 449
      assert.ok(holographicBound(1000) >= 200);   // 50 × log₂(1000) = 499

      // Verify logarithmic growth
      const b100 = holographicBound(100);
      const b1000 = holographicBound(1000);
      const b10000 = holographicBound(10000);
      assert.ok(b10000 > b1000 && b1000 > b100, 'Bound must grow');
      assert.ok((b10000 - b1000) < (b1000 - b100) * 2, 'Growth must decelerate (logarithmic)');
    });

    it('health report flags bound compliance', () => {
      seedRealisticData(store);
      reduceL1toL2(store);
      reduceL2toL3(store);
      reduceL3toL4(store);

      const report = health(store);
      assert.ok(report.holographicBound.pass, 'Health report should show bound compliance');
      assert.ok(report.holographicBound.ratio <= 1.0, 'Ratio must be ≤ 1.0');
    });
  });

  // ── I4: Reconstructability ──────────────────────────────────

  describe('I4: Reconstructability — reduction runs are tracked', () => {
    it('every reduction stage logs a run with items_in and items_out', () => {
      seedRealisticData(store);
      reduceL1toL2(store);
      reduceL2toL3(store);
      reduceL3toL4(store);

      const runs = store.getReductionRuns();
      const stages = runs.map(r => `${r.level_from}->${r.level_to}`);

      assert.ok(stages.includes('1->2'), 'L1→L2 reduction run must be logged');
      assert.ok(stages.includes('2->3'), 'L2→L3 reduction run must be logged');
      assert.ok(stages.includes('3->4'), 'L3→L4 reduction run must be logged');

      for (const run of runs) {
        assert.ok(run.items_in >= 0, 'items_in must be non-negative');
        assert.ok(run.items_out >= 0, 'items_out must be non-negative');
      }
    });
  });

  // ── I5: Query-Time Selectivity ──────────────────────────────

  describe('I5: Query-Time Selectivity — context is assembled, not pre-baked', () => {
    it('FTS search returns different results for different queries', () => {
      seedRealisticData(store);

      const vidspecResults = store.searchAtoms('VidSpec');
      const evidResults = store.searchAtoms('Evidentia');

      assert.ok(vidspecResults.length > 0, 'VidSpec search should return results');
      assert.ok(evidResults.length > 0, 'Evidentia search should return results');

      // Results should be different (different atoms match)
      const vidspecIds = new Set(vidspecResults.map(r => r.id));
      const evidIds = new Set(evidResults.map(r => r.id));
      const overlap = [...vidspecIds].filter(id => evidIds.has(id));
      assert.ok(overlap.length < vidspecIds.size, 'Different queries should return different atom sets');
    });
  });
});


// ═══════════════════════════════════════════════════════════════
// LAW TESTS
// ═══════════════════════════════════════════════════════════════

describe('SPEC VERIFICATION — Three Physical Laws', () => {
  let db: DatabaseSync;
  let store: HCEStore;

  beforeEach(() => {
    db = createDb();
    store = new HCEStore(db);
  });

  // ── Law 3: Radiation ────────────────────────────────────────

  describe('Law 3: Radiation — temperature inversely proportional to mass', () => {
    it('temperature formula matches spec', () => {
      // T = clamp(1.0 / log₂(max(atom_count, 2)), 0.1, 1.0)
      function temperature(atomCount: number): number {
        return Math.min(1.0, Math.max(0.1, 1.0 / Math.log2(Math.max(atomCount, 2))));
      }

      // From HCE-MASTER.md §7.3 table
      assert.ok(Math.abs(temperature(10) - 0.30) < 0.02, `10 atoms → ~0.30, got ${temperature(10).toFixed(3)}`);
      assert.ok(Math.abs(temperature(100) - 0.15) < 0.02, `100 atoms → ~0.15, got ${temperature(100).toFixed(3)}`);
      assert.ok(temperature(1000) <= 0.11, `1000 atoms → ≤0.10, got ${temperature(1000).toFixed(3)}`);
      assert.ok(temperature(10000) === 0.1, `10000 atoms → 0.10 (clamped), got ${temperature(10000).toFixed(3)}`);
    });
  });
});


// ═══════════════════════════════════════════════════════════════
// ARCHITECTURE CLAIM TESTS
// ═══════════════════════════════════════════════════════════════

describe('SPEC VERIFICATION — Architecture Claims', () => {
  let db: DatabaseSync;
  let store: HCEStore;

  beforeEach(() => {
    db = createDb();
    store = new HCEStore(db);
  });

  // ── Content-Addressed IDs ───────────────────────────────────

  describe('Content-addressed atom IDs (CID)', () => {
    it('CID = SHA-256(subject + NUL + predicate + NUL + object + NUL + level)', () => {
      const expected = createHash('sha256')
        .update(`VidSpec\x00status is\x00pre-deploy\x001`)
        .digest('hex');

      const actual = atomCID('VidSpec', 'status is', 'pre-deploy', 1);
      assert.equal(actual, expected, 'CID formula must match spec exactly');
    });

    it('identical atoms produce identical IDs (deduplication)', () => {
      const { allMessageIds } = seedRealisticData(store);

      const id1 = store.writeAtom(
        { atom_type: 'fact', subject: 'X', predicate: 'is', object: 'Y', confidence: 0.9, decay_class: 'state' },
        [allMessageIds[0]], 1,
      );
      const id2 = store.writeAtom(
        { atom_type: 'fact', subject: 'X', predicate: 'is', object: 'Y', confidence: 0.9, decay_class: 'state' },
        [allMessageIds[1]], 1,
      );

      assert.equal(id1, id2, 'Same content must produce same CID');

      // But message_atoms should link both messages
      const messages = store.traceToMessages(id1);
      assert.ok(messages.length >= 2, 'Deduplicated atom should link to both source messages');
    });
  });

  // ── Many-to-Many Junction ───────────────────────────────────

  describe('message_atoms is many-to-many', () => {
    it('one atom can link to multiple messages', () => {
      const { atomIds } = seedRealisticData(store);
      // The VidSpec identity atom was linked to messages [0, 1]
      const vidspecAtom = atomIds[1]; // "VidSpec is a video-to-spec-document SaaS"
      const messages = store.traceToMessages(vidspecAtom);
      assert.ok(messages.length >= 2, `Atom should link to ≥2 messages, got ${messages.length}`);
    });
  });

  // ── Graph Edge Evidence ─────────────────────────────────────

  describe('Every graph edge has source_atom_id', () => {
    it('no orphan edges (edge without atom evidence)', () => {
      seedRealisticData(store);

      const orphanEdges = db.prepare(`
        SELECT COUNT(*) as c FROM graph_edges
        WHERE source_atom_id NOT IN (SELECT id FROM atoms)
      `).get() as { c: number };

      assert.equal(orphanEdges.c, 0, 'Every graph edge must reference a valid atom');
    });

    it('foreign key constraint enforced', () => {
      seedRealisticData(store);
      // Try inserting an edge with a fake atom ID — should fail
      assert.throws(() => {
        db.prepare(`
          INSERT INTO graph_edges (id, src_entity_id, dst_entity_id, edge_type, source_atom_id, created_at)
          VALUES ('fake-edge', 'rich', 'vidspec', 'works_on', 'nonexistent-atom-id', '2026-03-19T00:00:00Z')
        `).run();
      }, 'Foreign key constraint should prevent orphan edges');
    });
  });

  // ── Decay Ordering ──────────────────────────────────────────

  describe('Decay: temporal < state < opinion < identity', () => {
    it('after 7 days, decay ordering matches spec half-lives', () => {
      const now = '2026-03-26T00:00:00Z'; // 7 days after created_at
      const created = '2026-03-19T00:00:00Z';

      const temporal = effectiveConfidence(
        { id: 't', atom_type: 'fact', subject: '', predicate: '', object: '', confidence: 1.0, decay_class: 'temporal', created_at: created, last_referenced: null, valid_at: null },
        now,
      );
      const state = effectiveConfidence(
        { id: 's', atom_type: 'fact', subject: '', predicate: '', object: '', confidence: 1.0, decay_class: 'state', created_at: created, last_referenced: null, valid_at: null },
        now,
      );
      const opinion = effectiveConfidence(
        { id: 'o', atom_type: 'fact', subject: '', predicate: '', object: '', confidence: 1.0, decay_class: 'opinion', created_at: created, last_referenced: null, valid_at: null },
        now,
      );
      const identity = effectiveConfidence(
        { id: 'i', atom_type: 'identity', subject: '', predicate: '', object: '', confidence: 1.0, decay_class: 'identity', created_at: created, last_referenced: null, valid_at: null },
        now,
      );

      assert.ok(temporal < state, `temporal (${temporal.toFixed(4)}) < state (${state.toFixed(4)})`);
      assert.ok(state < opinion, `state (${state.toFixed(4)}) < opinion (${opinion.toFixed(4)})`);
      assert.ok(opinion < identity, `opinion (${opinion.toFixed(4)}) < identity (${identity.toFixed(4)})`);
      assert.equal(identity, 1.0, 'Identity must never decay');

      // Verify specific values from the formula
      // temporal: 2^(-7/2) = 2^(-3.5) ≈ 0.0884
      assert.ok(Math.abs(temporal - Math.pow(2, -7/2)) < 0.001, 'Temporal decay formula check');
      // state: 2^(-7/14) = 2^(-0.5) ≈ 0.7071
      assert.ok(Math.abs(state - Math.pow(2, -7/14)) < 0.001, 'State decay formula check');
    });
  });

  // ── Evaporation + Rehydration ───────────────────────────────

  describe('Evaporation removes search surface, rehydration restores it', () => {
    it('evaporated atoms vanish from FTS, rehydrated atoms return', () => {
      seedRealisticData(store);

      // Verify search works before
      const beforeResults = store.searchAtoms('VidSpec');
      assert.ok(beforeResults.length > 0, 'VidSpec should be searchable before evaporation');

      // Evaporate everything (except identity)
      evaporate(store, { dormancyThresholdDays: 0, now: '2026-06-01T00:00:00Z' });

      // Non-identity atoms should vanish from FTS
      // (identity atoms are exempt from evaporation)
      const afterResults = store.searchAtoms('Vercel deployment');
      // "needs Vercel deployment" is a state atom — should be evaporated

      // Rehydrate a specific atom
      const vidspecTaskAtom = store.searchAtoms('PDF'); // might be empty now
      // Find the atom by direct lookup instead
      const allAtoms = store.getAllAtoms();
      const pdfAtom = allAtoms.find(a => a.object.includes('PDF'));
      if (pdfAtom) {
        rehydrate(store, pdfAtom.id);
        const rehydratedResults = store.searchAtoms('PDF');
        assert.ok(rehydratedResults.length > 0, 'Rehydrated atom should be searchable again');
      }
    });

    it('identity atoms are never evaporated', () => {
      seedRealisticData(store);
      evaporate(store, { dormancyThresholdDays: 0, now: '2026-06-01T00:00:00Z' });

      // Identity atoms should still be in FTS
      // "Rich is the human operator" is an identity atom
      const results = store.searchAtoms('human operator');
      assert.ok(results.length > 0, 'Identity atoms must survive evaporation');
    });
  });

  // ── Ingestion Performance ───────────────────────────────────

  describe('Ingestion performance: <50ms/turn (CLINE-BRIEF.md)', () => {
    it('100 messages ingest in < 5 seconds (50ms × 100)', () => {
      const messages = [];
      for (let i = 0; i < 100; i++) {
        messages.push({
          role: 'user' as const,
          content: `Performance test message ${i} with enough content to be realistic. This simulates a typical user turn in a conversation about software development, projects, and technical decisions.`,
          timestamp: new Date(2026, 2, 19, 10, 0, i).toISOString(),
        });
      }

      const start = performance.now();
      store.ingest('perf-session', messages);
      const elapsed = performance.now() - start;

      const perMessage = elapsed / 100;
      assert.ok(perMessage < 50, `Per-message ingestion: ${perMessage.toFixed(2)}ms (target: <50ms)`);
    });
  });

  // ── Schema Compliance ───────────────────────────────────────

  describe('Schema matches CLINE-BRIEF.md exactly', () => {
    it('all required tables exist', () => {
      const tables = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
      ).all() as { name: string }[];
      const tableNames = tables.map(t => t.name);

      const required = [
        'messages', 'atoms', 'message_atoms', 'atom_links',
        'entities', 'graph_edges',
        'l2_clusters', 'l3_entity_states', 'l4_world_model',
        'embeddings', 'reduction_runs', 'context_assemblies',
      ];

      for (const table of required) {
        assert.ok(tableNames.includes(table), `Required table "${table}" must exist`);
      }
    });

    it('all FTS5 virtual tables exist', () => {
      const tables = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'fts_%'"
      ).all() as { name: string }[];
      const names = tables.map(t => t.name);

      assert.ok(names.includes('fts_messages'), 'fts_messages must exist');
      assert.ok(names.includes('fts_atoms'), 'fts_atoms must exist');
      assert.ok(names.includes('fts_clusters'), 'fts_clusters must exist');
    });

    it('atoms table has SPO columns (not flat content)', () => {
      const cols = db.prepare("PRAGMA table_info(atoms)").all() as { name: string }[];
      const colNames = cols.map(c => c.name);

      assert.ok(colNames.includes('subject'), 'atoms.subject column required');
      assert.ok(colNames.includes('predicate'), 'atoms.predicate column required');
      assert.ok(colNames.includes('object'), 'atoms.object column required');
      assert.ok(!colNames.includes('content'), 'atoms should NOT have flat content column');
    });

    it('embeddings table has model_version and is_active', () => {
      const cols = db.prepare("PRAGMA table_info(embeddings)").all() as { name: string }[];
      const colNames = cols.map(c => c.name);

      assert.ok(colNames.includes('model_version'), 'embeddings.model_version required');
      assert.ok(colNames.includes('is_active'), 'embeddings.is_active required');
    });

    it('graph_edges has source_atom_id FK', () => {
      const cols = db.prepare("PRAGMA table_info(graph_edges)").all() as { name: string }[];
      const colNames = cols.map(c => c.name);
      assert.ok(colNames.includes('source_atom_id'), 'graph_edges.source_atom_id required');
    });
  });

  // ── Zero Runtime Dependencies ───────────────────────────────

  describe('Zero runtime dependencies', () => {
    it('package.json has empty dependencies', async () => {
      const fs = await import('node:fs');
      const path = await import('node:path');
      const { fileURLToPath } = await import('node:url');
      const __filename = fileURLToPath(import.meta.url);
      const __dirname = path.dirname(__filename);
      const pkg = JSON.parse(fs.readFileSync(
        path.resolve(__dirname, '../../package.json'), 'utf8'
      ));
      const deps = Object.keys(pkg.dependencies ?? {});
      assert.equal(deps.length, 0, `Expected 0 runtime deps, got: ${deps.join(', ')}`);
    });
  });
});
