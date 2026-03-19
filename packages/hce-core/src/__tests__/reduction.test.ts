/**
 * Reduction Pipeline Tests
 *
 * Feeds 50 atoms across 5 entities with message provenance,
 * runs full L1→L2→L3→L4 pipeline, and verifies:
 *   - L4 exists and token_cost ≤ holographic bound
 *   - atom_links chain: L4 → L3 → L2 → L1 → messages
 *   - reduction_runs logged for each stage
 *   - Idempotency: running twice produces identical output
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { PRAGMA_SQL, SCHEMA_SQL } from '../db/schema.ts';
import { HCEStore } from '../store.ts';
import { reduceL1toL2 } from '../reduce/l1-to-l2.ts';
import { reduceL2toL3 } from '../reduce/l2-to-l3.ts';
import { reduceL3toL4, holographicBound } from '../reduce/l3-to-l4.ts';

// ── Test Helpers ──────────────────────────────────────────────

function createTestDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  // Apply PRAGMAs (skip WAL for in-memory)
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);
  return db;
}

/** Seed the database with 50 atoms across 5 entities, all linked to messages. */
function seedTestData(store: HCEStore): { atomIds: string[]; messageIds: string[]; entityIds: string[] } {
  const sessionId = 'test-session-1';
  const entityNames = ['Alice', 'Bob', 'VidSpec', 'HCE', 'Ollama'];
  const entityIds: string[] = [];

  // Create entities
  for (const name of entityNames) {
    const id = name.toLowerCase();
    store.upsertEntity({
      id,
      canonical_name: name,
      entity_type: name === 'Alice' || name === 'Bob' ? 'person' : 'project',
    });
    entityIds.push(id);
  }

  // Ingest 25 messages (2 atoms per message = 50 atoms)
  const messageInputs = [];
  for (let i = 0; i < 25; i++) {
    messageInputs.push({
      role: 'user' as const,
      content: `Message ${i} about ${entityNames[i % 5]} and ${entityNames[(i + 1) % 5]}`,
      timestamp: new Date(2026, 2, 1, 10, i).toISOString(),
    });
  }
  const messageIds = store.ingest(sessionId, messageInputs);

  // Create 50 atoms — 10 per entity, linking to messages
  // Include index in predicate to ensure all 50 are unique (CID dedup)
  const atomIds: string[] = [];
  const predicates = ['works on', 'depends on', 'status is', 'prefers', 'created', 'uses', 'owns', 'deploys', 'tests', 'reviews'];

  for (let i = 0; i < 50; i++) {
    const subjectEntity = entityNames[i % 5];
    const objectEntity = entityNames[(i + 2) % 5];
    const predicate = `${predicates[i % predicates.length]} (${i})`;

    const atomId = store.writeAtom(
      {
        atom_type: 'fact',
        subject: subjectEntity,
        predicate: predicate,
        object: objectEntity,
        confidence: 0.8 + (i % 3) * 0.1,
        decay_class: i % 10 === 0 ? 'identity' : 'state',
      },
      [messageIds[Math.floor(i / 2)]],  // 2 atoms per message
      1,
    );
    atomIds.push(atomId);
  }

  return { atomIds, messageIds, entityIds };
}

// ── Tests ─────────────────────────────────────────────────────

describe('Reduction Pipeline', () => {
  let db: DatabaseSync;
  let store: HCEStore;

  beforeEach(() => {
    db = createTestDb();
    store = new HCEStore(db);
  });

  describe('L1→L2 (Entity-overlap clustering)', () => {
    it('creates clusters from atoms sharing entities', () => {
      seedTestData(store);
      const result = reduceL1toL2(store);

      assert.ok(result.clustersCreated > 0, 'Should create at least one cluster');
      assert.equal(result.atomsProcessed, 50, 'Should process all 50 atoms');

      const clusters = store.getAllClusters();
      assert.ok(clusters.length > 0, 'Clusters should exist in DB');
    });

    it('creates atom_links from L2 clusters to L1 atoms', () => {
      seedTestData(store);
      reduceL1toL2(store);

      const clusters = store.getAllClusters();
      for (const cluster of clusters) {
        const links = store.getChildLinks(cluster.id);
        assert.ok(links.length > 0, `Cluster ${cluster.id.slice(0, 8)} should have child links`);
        for (const link of links) {
          assert.equal(link.parent_level, 2);
          assert.equal(link.child_level, 1);
          assert.equal(link.parent_id, cluster.id);
        }
      }
    });

    it('logs a reduction_run for L1→L2', () => {
      seedTestData(store);
      reduceL1toL2(store);

      const runs = store.getReductionRuns();
      const l1l2Run = runs.find(r => r.level_from === 1 && r.level_to === 2);
      assert.ok(l1l2Run, 'Should have a reduction run for L1→L2');
      assert.equal(l1l2Run!.items_in, 50);
      assert.ok(l1l2Run!.items_out > 0);
    });
  });

  describe('L2→L3 (Entity state synthesis)', () => {
    it('creates entity states from clusters', () => {
      seedTestData(store);
      reduceL1toL2(store);
      const result = reduceL2toL3(store);

      assert.ok(result.statesCreated > 0, 'Should create at least one entity state');
      assert.ok(result.entitiesProcessed > 0, 'Should process at least one entity');

      const states = store.getAllEntityStates();
      assert.ok(states.length > 0, 'Entity states should exist in DB');
    });

    it('creates atom_links from L3 entity states to L2 clusters', () => {
      seedTestData(store);
      reduceL1toL2(store);
      reduceL2toL3(store);

      const states = store.getAllEntityStates();
      for (const state of states) {
        const links = store.getChildLinks(state.id);
        assert.ok(links.length > 0, `Entity state ${state.id.slice(0, 8)} should have child links`);
        for (const link of links) {
          assert.equal(link.parent_level, 3);
          assert.equal(link.child_level, 2);
        }
      }
    });

    it('logs a reduction_run for L2→L3', () => {
      seedTestData(store);
      reduceL1toL2(store);
      reduceL2toL3(store);

      const runs = store.getReductionRuns();
      const l2l3Run = runs.find(r => r.level_from === 2 && r.level_to === 3);
      assert.ok(l2l3Run, 'Should have a reduction run for L2→L3');
    });
  });

  describe('L3→L4 (World model with holographic bound)', () => {
    it('creates world model entries from entity states', () => {
      seedTestData(store);
      reduceL1toL2(store);
      reduceL2toL3(store);
      const result = reduceL3toL4(store);

      assert.ok(result.entriesCreated > 0, 'Should create at least one world model entry');
      assert.ok(result.totalTokens > 0, 'Should have non-zero token cost');

      const wm = store.getAllWorldModel();
      assert.ok(wm.length > 0, 'World model should exist in DB');
    });

    it('respects holographic bound', () => {
      seedTestData(store);
      reduceL1toL2(store);
      reduceL2toL3(store);
      const result = reduceL3toL4(store);

      assert.ok(
        result.totalTokens <= result.bound,
        `Total tokens (${result.totalTokens}) should be within holographic bound (${result.bound})`
      );
    });

    it('creates atom_links from L4 to L3', () => {
      seedTestData(store);
      reduceL1toL2(store);
      reduceL2toL3(store);
      reduceL3toL4(store);

      const wm = store.getAllWorldModel();
      for (const entry of wm) {
        const links = store.getChildLinks(entry.id);
        assert.ok(links.length > 0, `World model entry ${entry.id.slice(0, 8)} should have child links`);
        for (const link of links) {
          assert.equal(link.parent_level, 4);
          assert.equal(link.child_level, 3);
        }
      }
    });

    it('logs a reduction_run for L3→L4', () => {
      seedTestData(store);
      reduceL1toL2(store);
      reduceL2toL3(store);
      reduceL3toL4(store);

      const runs = store.getReductionRuns();
      const l3l4Run = runs.find(r => r.level_from === 3 && r.level_to === 4);
      assert.ok(l3l4Run, 'Should have a reduction run for L3→L4');
    });
  });

  describe('Holographic Bound function', () => {
    it('returns base=200 for small atom counts', () => {
      assert.equal(holographicBound(1), 200);
      assert.equal(holographicBound(10), 200);
    });

    it('grows logarithmically', () => {
      const b100 = holographicBound(100);
      const b1000 = holographicBound(1000);
      const b10000 = holographicBound(10000);

      assert.ok(b100 >= 200, `100 atoms: bound=${b100}`);
      assert.ok(b1000 > b100, 'Bound should grow with atom count');
      assert.ok(b10000 > b1000, 'Bound should continue growing');
      // Growth should be sub-linear
      assert.ok(b10000 - b1000 < b1000 - b100 + 100, 'Growth should decelerate');
    });
  });

  describe('Full Pipeline (L1→L2→L3→L4)', () => {
    it('runs complete pipeline and verifies provenance chain L4→L3→L2→L1→messages', () => {
      const { atomIds, messageIds } = seedTestData(store);

      // Run full pipeline
      const l2Result = reduceL1toL2(store);
      const l3Result = reduceL2toL3(store);
      const l4Result = reduceL3toL4(store);

      // Verify all stages produced output
      assert.ok(l2Result.clustersCreated > 0, 'L2 clusters created');
      assert.ok(l3Result.statesCreated > 0, 'L3 entity states created');
      assert.ok(l4Result.entriesCreated > 0, 'L4 world model entries created');

      // Verify provenance chain: L4 → L3 → L2 → L1 → messages
      const wm = store.getAllWorldModel();
      let chainVerified = false;

      for (const entry of wm) {
        // L4 → L3
        const l4Links = store.getChildLinks(entry.id);
        if (l4Links.length === 0) continue;

        for (const l4Link of l4Links) {
          assert.equal(l4Link.parent_level, 4);
          assert.equal(l4Link.child_level, 3);

          // L3 → L2
          const l3Links = store.getChildLinks(l4Link.child_id);
          if (l3Links.length === 0) continue;

          for (const l3Link of l3Links) {
            assert.equal(l3Link.parent_level, 3);
            assert.equal(l3Link.child_level, 2);

            // L2 → L1
            const l2Links = store.getChildLinks(l3Link.child_id);
            if (l2Links.length === 0) continue;

            for (const l2Link of l2Links) {
              assert.equal(l2Link.parent_level, 2);
              assert.equal(l2Link.child_level, 1);

              // L1 → messages (via message_atoms junction)
              const messages = store.traceToMessages(l2Link.child_id);
              assert.ok(messages.length > 0, `Atom ${l2Link.child_id.slice(0, 8)} should trace to messages`);
              chainVerified = true;
            }
          }
        }
      }

      assert.ok(chainVerified, 'At least one full provenance chain L4→L3→L2→L1→messages should be verified');
    });

    it('verifies all reduction runs are logged', () => {
      seedTestData(store);
      reduceL1toL2(store);
      reduceL2toL3(store);
      reduceL3toL4(store);

      const runs = store.getReductionRuns();
      const levels = runs.map(r => `${r.level_from}->${r.level_to}`);

      assert.ok(levels.includes('1->2'), 'L1→L2 run logged');
      assert.ok(levels.includes('2->3'), 'L2→L3 run logged');
      assert.ok(levels.includes('3->4'), 'L3→L4 run logged');
    });

    it('is idempotent: running twice produces identical L4 output', () => {
      seedTestData(store);

      // First run
      reduceL1toL2(store);
      reduceL2toL3(store);
      const firstRun = reduceL3toL4(store);
      const firstWm = store.getAllWorldModel();
      const firstIds = firstWm.map(w => w.id).sort();
      const firstTokens = firstWm.reduce((sum, w) => sum + w.token_cost, 0);

      // Second run (L4 clears and rebuilds)
      const secondRun = reduceL3toL4(store);
      const secondWm = store.getAllWorldModel();
      const secondIds = secondWm.map(w => w.id).sort();
      const secondTokens = secondWm.reduce((sum, w) => sum + w.token_cost, 0);

      // Same output
      assert.equal(firstRun.entriesCreated, secondRun.entriesCreated, 'Same number of entries');
      assert.equal(firstTokens, secondTokens, 'Same total token cost');
      assert.deepEqual(firstIds, secondIds, 'Same world model entry IDs (deterministic)');
    });

    it('L4 token cost stays within holographic bound', () => {
      seedTestData(store);
      reduceL1toL2(store);
      reduceL2toL3(store);
      const result = reduceL3toL4(store);

      const wm = store.getAllWorldModel();
      const actualTokens = wm.reduce((sum, w) => sum + w.token_cost, 0);
      const bound = holographicBound(store.getAtomCount());

      assert.ok(
        actualTokens <= bound,
        `Actual L4 tokens (${actualTokens}) must be ≤ holographic bound (${bound})`
      );
    });
  });

  describe('Edge cases', () => {
    it('handles empty database gracefully', () => {
      const l2 = reduceL1toL2(store);
      assert.equal(l2.clustersCreated, 0);
      assert.equal(l2.atomsProcessed, 0);

      const l3 = reduceL2toL3(store);
      assert.equal(l3.statesCreated, 0);

      const l4 = reduceL3toL4(store);
      assert.equal(l4.entriesCreated, 0);
      assert.equal(l4.totalTokens, 0);
    });

    it('handles atoms without entities gracefully', () => {
      const sessionId = 'orphan-session';
      const msgIds = store.ingest(sessionId, [
        { role: 'user', content: 'test message' },
      ]);

      store.writeAtom(
        {
          atom_type: 'fact',
          subject: 'X',
          predicate: 'is',
          object: 'Y',
          confidence: 1.0,
          decay_class: 'state',
        },
        msgIds,
        1,
      );

      // Should not crash
      const l2 = reduceL1toL2(store);
      assert.ok(l2.atomsProcessed > 0);

      const l3 = reduceL2toL3(store);
      assert.equal(l3.statesCreated, 0, 'No entities → no entity states');
    });
  });
});