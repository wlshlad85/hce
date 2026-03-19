/**
 * Provenance Drill API Tests
 *
 * Verifies:
 *   - drill() from L4 returns full chain L4 → L3 → L2 → L1 → L0 messages
 *   - drill() from L3, L2, L1 each work correctly
 *   - Human-readable formatted output
 *   - Error on unknown ID
 *   - Correct message count and depth
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL } from '../db/schema.ts';
import { HCEStore } from '../store.ts';
import { reduceL1toL2 } from '../reduce/l1-to-l2.ts';
import { reduceL2toL3 } from '../reduce/l2-to-l3.ts';
import { reduceL3toL4 } from '../reduce/l3-to-l4.ts';
import { drill } from '../retrieve/drillback.ts';
import type { ProvenanceNode } from '../types.ts';

// ── Test Helpers ──────────────────────────────────────────────

function createTestDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);
  return db;
}

/** Seed a complete hierarchy: messages → atoms → entities → clusters → entity states → world model */
function seedFullPipeline(store: HCEStore): {
  atomIds: string[];
  messageIds: string[];
  entityIds: string[];
} {
  const sessionId = 'drill-session';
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

  // Ingest 25 messages
  const messageInputs = [];
  for (let i = 0; i < 25; i++) {
    messageInputs.push({
      role: 'user' as const,
      content: `Drill test message ${i} about ${entityNames[i % 5]} and ${entityNames[(i + 1) % 5]}`,
      timestamp: new Date(2026, 2, 1, 10, i).toISOString(),
    });
  }
  const messageIds = store.ingest(sessionId, messageInputs);

  // Create 50 atoms with unique predicates
  const atomIds: string[] = [];
  const predicates = ['works on', 'depends on', 'status is', 'prefers', 'created', 'uses', 'owns', 'deploys', 'tests', 'reviews'];

  for (let i = 0; i < 50; i++) {
    const subjectEntity = entityNames[i % 5];
    const objectEntity = entityNames[(i + 2) % 5];
    const predicate = `${predicates[i % predicates.length]} (drill-${i})`;

    const atomId = store.writeAtom(
      {
        atom_type: 'fact',
        subject: subjectEntity,
        predicate,
        object: objectEntity,
        confidence: 0.8 + (i % 3) * 0.1,
        decay_class: i % 10 === 0 ? 'identity' : 'state',
      },
      [messageIds[Math.floor(i / 2)]],
      1,
    );
    atomIds.push(atomId);
  }

  // Run full reduction pipeline
  reduceL1toL2(store);
  reduceL2toL3(store);
  reduceL3toL4(store);

  return { atomIds, messageIds, entityIds };
}

/** Recursively collect all node types in a tree */
function collectTypes(node: ProvenanceNode): Set<string> {
  const types = new Set<string>();
  types.add(node.type);
  for (const child of node.children) {
    for (const t of collectTypes(child)) {
      types.add(t);
    }
  }
  return types;
}

/** Recursively collect all levels in a tree */
function collectLevels(node: ProvenanceNode): Set<number> {
  const levels = new Set<number>();
  levels.add(node.level);
  for (const child of node.children) {
    for (const l of collectLevels(child)) {
      levels.add(l);
    }
  }
  return levels;
}

/** Find all leaf message nodes */
function collectMessageNodes(node: ProvenanceNode): ProvenanceNode[] {
  if (node.type === 'message') return [node];
  const msgs: ProvenanceNode[] = [];
  for (const child of node.children) {
    msgs.push(...collectMessageNodes(child));
  }
  return msgs;
}

// ── Tests ─────────────────────────────────────────────────────

describe('Provenance Drill API', () => {
  let db: DatabaseSync;
  let store: HCEStore;

  beforeEach(() => {
    db = createTestDb();
    store = new HCEStore(db);
  });

  describe('drill() from L4 world model', () => {
    it('returns full provenance chain L4 → L3 → L2 → L1 → L0', () => {
      seedFullPipeline(store);
      const wm = store.getAllWorldModel();
      assert.ok(wm.length > 0, 'World model should have entries');

      const result = drill(store, wm[0].id);

      // Root should be L4
      assert.equal(result.root.level, 4);
      assert.equal(result.root.type, 'world_model');

      // Should contain all levels from 4 down to 0
      const levels = collectLevels(result.root);
      assert.ok(levels.has(4), 'Should have L4');
      assert.ok(levels.has(3), 'Should have L3');
      assert.ok(levels.has(2), 'Should have L2');
      assert.ok(levels.has(1), 'Should have L1');
      assert.ok(levels.has(0), 'Should have L0');
    });

    it('reaches L0 messages at the bottom of the chain', () => {
      const { messageIds } = seedFullPipeline(store);
      const wm = store.getAllWorldModel();
      const result = drill(store, wm[0].id);

      assert.ok(result.messageCount > 0, 'Should reach at least one source message');

      // Verify messages are real
      const msgNodes = collectMessageNodes(result.root);
      assert.ok(msgNodes.length > 0, 'Should have message leaf nodes');
      for (const msgNode of msgNodes) {
        assert.equal(msgNode.level, 0);
        assert.equal(msgNode.type, 'message');
        assert.ok(msgNode.summary.startsWith('[user]'), 'Message summary should show role');
      }
    });

    it('has correct depth (5 levels: L4, L3, L2, L1, L0)', () => {
      seedFullPipeline(store);
      const wm = store.getAllWorldModel();
      const result = drill(store, wm[0].id);

      assert.equal(result.depth, 5, 'Full chain should have depth 5');
    });

    it('produces formatted output with all sections', () => {
      seedFullPipeline(store);
      const wm = store.getAllWorldModel();
      const result = drill(store, wm[0].id);

      assert.ok(result.formatted.includes('PROVENANCE DRILL'), 'Should have header');
      assert.ok(result.formatted.includes('L4 World Model'), 'Should show L4');
      assert.ok(result.formatted.includes('L3 Entity State'), 'Should show L3');
      assert.ok(result.formatted.includes('L2 Cluster'), 'Should show L2');
      assert.ok(result.formatted.includes('L1 Atom'), 'Should show L1');
      assert.ok(result.formatted.includes('L0 Message'), 'Should show L0');
      assert.ok(result.formatted.includes('Depth: 5'), 'Should show depth');
    });
  });

  describe('drill() from L3 entity state', () => {
    it('returns chain L3 → L2 → L1 → L0', () => {
      seedFullPipeline(store);
      const states = store.getAllEntityStates();
      assert.ok(states.length > 0, 'Should have entity states');

      const result = drill(store, states[0].id);

      assert.equal(result.root.level, 3);
      assert.equal(result.root.type, 'entity_state');

      const levels = collectLevels(result.root);
      assert.ok(levels.has(3), 'Should have L3');
      assert.ok(levels.has(2), 'Should have L2');
      assert.ok(levels.has(1), 'Should have L1');
      assert.ok(levels.has(0), 'Should have L0');
      assert.ok(!levels.has(4), 'Should NOT have L4');
    });

    it('has depth 4 (L3, L2, L1, L0)', () => {
      seedFullPipeline(store);
      const states = store.getAllEntityStates();
      const result = drill(store, states[0].id);

      assert.equal(result.depth, 4);
    });
  });

  describe('drill() from L2 cluster', () => {
    it('returns chain L2 → L1 → L0', () => {
      seedFullPipeline(store);
      const clusters = store.getAllClusters();
      assert.ok(clusters.length > 0, 'Should have clusters');

      const result = drill(store, clusters[0].id);

      assert.equal(result.root.level, 2);
      assert.equal(result.root.type, 'cluster');

      const levels = collectLevels(result.root);
      assert.ok(levels.has(2), 'Should have L2');
      assert.ok(levels.has(1), 'Should have L1');
      assert.ok(levels.has(0), 'Should have L0');
    });

    it('has depth 3 (L2, L1, L0)', () => {
      seedFullPipeline(store);
      const clusters = store.getAllClusters();
      const result = drill(store, clusters[0].id);

      assert.equal(result.depth, 3);
    });
  });

  describe('drill() from L1 atom', () => {
    it('returns chain L1 → L0 messages', () => {
      seedFullPipeline(store);
      const atoms = store.getAllAtoms();
      assert.ok(atoms.length > 0, 'Should have atoms');

      const result = drill(store, atoms[0].id);

      assert.equal(result.root.level, 1);
      assert.equal(result.root.type, 'atom');
      assert.ok(result.messageCount > 0, 'Should reach source messages');

      const levels = collectLevels(result.root);
      assert.ok(levels.has(1), 'Should have L1');
      assert.ok(levels.has(0), 'Should have L0');
    });

    it('has depth 2 (L1, L0)', () => {
      seedFullPipeline(store);
      const atoms = store.getAllAtoms();
      const result = drill(store, atoms[0].id);

      assert.equal(result.depth, 2);
    });

    it('traces to the correct source message', () => {
      // Create a minimal setup: 1 message → 1 atom
      const msgIds = store.ingest('mini-session', [
        { role: 'user', content: 'The sky is blue' },
      ]);
      const atomId = store.writeAtom(
        {
          atom_type: 'fact',
          subject: 'sky',
          predicate: 'is',
          object: 'blue',
          confidence: 1.0,
          decay_class: 'identity',
        },
        msgIds,
        1,
      );

      const result = drill(store, atomId);

      assert.equal(result.root.type, 'atom');
      assert.equal(result.root.children.length, 1, 'Should have exactly 1 message child');
      assert.equal(result.root.children[0].type, 'message');
      assert.equal(result.root.children[0].id, msgIds[0]);
      assert.ok(result.root.children[0].summary.includes('The sky is blue'));
    });
  });

  describe('Error handling', () => {
    it('throws on unknown ID', () => {
      assert.throws(
        () => drill(store, 'nonexistent-id-12345'),
        /ID not found/,
      );
    });
  });

  describe('Formatted output', () => {
    it('includes indentation for nested levels', () => {
      seedFullPipeline(store);
      const wm = store.getAllWorldModel();
      const result = drill(store, wm[0].id);

      // Check that indentation increases
      const lines = result.formatted.split('\n').filter(l => l.trim().length > 0);
      let foundIndented = false;
      for (const line of lines) {
        if (line.startsWith('    ')) {  // 2+ levels of indentation
          foundIndented = true;
          break;
        }
      }
      assert.ok(foundIndented, 'Should have indented lines for nested levels');
    });

    it('shows link types in the tree', () => {
      seedFullPipeline(store);
      const wm = store.getAllWorldModel();
      const result = drill(store, wm[0].id);

      // atom_links use 'derived_from' by default
      assert.ok(
        result.formatted.includes('derived_from') || result.formatted.includes('source'),
        'Should show link types'
      );
    });
  });

  describe('Multiple world model entries drill independently', () => {
    it('each L4 entry drills to potentially different message sets', () => {
      seedFullPipeline(store);
      const wm = store.getAllWorldModel();

      if (wm.length < 2) {
        // Only 1 WM entry — skip this test
        return;
      }

      const result1 = drill(store, wm[0].id);
      const result2 = drill(store, wm[1].id);

      // Both should reach messages
      assert.ok(result1.messageCount > 0);
      assert.ok(result2.messageCount > 0);

      // They should be independent trees
      assert.notEqual(result1.root.id, result2.root.id);
    });
  });
});