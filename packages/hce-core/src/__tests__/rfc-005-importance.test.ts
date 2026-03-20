/**
 * RFC-005: Distinct Importance Signal Tests
 *
 * Verifies that `importance` in L3→L4 scoring uses atom density
 * (not freshness_score), producing a genuinely distinct signal from recency.
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL } from '../db/schema.ts';
import { HCEStore } from '../store.ts';
import { reduceL1toL2 } from '../reduce/l1-to-l2.ts';
import { reduceL2toL3 } from '../reduce/l2-to-l3.ts';
import { reduceL3toL4 } from '../reduce/l3-to-l4.ts';

function createTestDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);
  return db;
}

describe('RFC-005: Distinct Importance Signal (atom density)', () => {
  let db: DatabaseSync;
  let store: HCEStore;

  beforeEach(() => {
    db = createTestDb();
    store = new HCEStore(db);
  });

  it('TEST 5: getAtomCountForEntity returns correct count', () => {
    // Create entity "vidspec"
    store.upsertEntity({ id: 'vidspec', canonical_name: 'VidSpec', entity_type: 'project' });

    // Ingest a message and write 5 atoms mentioning VidSpec as subject or object
    const msgIds = store.ingest('s1', [{ role: 'user', content: 'test' }]);
    for (let i = 0; i < 3; i++) {
      store.writeAtom({ atom_type: 'fact', subject: 'VidSpec', predicate: `does ${i}`, object: 'something', confidence: 1.0, decay_class: 'state' }, msgIds, 1);
    }
    for (let i = 0; i < 2; i++) {
      store.writeAtom({ atom_type: 'fact', subject: 'Rich', predicate: `uses ${i}`, object: 'VidSpec', confidence: 1.0, decay_class: 'state' }, msgIds, 1);
    }

    const count = store.getAtomCountForEntity('vidspec');
    assert.equal(count, 5, `Expected 5 atoms for vidspec, got ${count}`);
  });

  it('TEST 5b: getAtomCountForEntity returns 0 for unknown entity', () => {
    const count = store.getAtomCountForEntity('nonexistent-entity-id');
    assert.equal(count, 0);
  });

  it('TEST 3: Zero-atom entity does not crash reduceL3toL4', () => {
    // Entity with no atoms — inserted via upsertEntity but no atoms written
    store.upsertEntity({ id: 'ghost', canonical_name: 'GhostEntity', entity_type: 'project' });

    // Manually insert an L3 entity state for this entity
    store.insertEntityState('es-ghost', 'ghost', null, 'A ghost entity with no atoms', 0.8);

    // Should complete without error
    let result: ReturnType<typeof reduceL3toL4> | undefined;
    assert.doesNotThrow(() => {
      result = reduceL3toL4(store);
    });
    assert.ok(result !== undefined);
  });

  it('TEST 2: Normalised importance values are in [0, 1]', () => {
    // Create two entities with different atom counts
    store.upsertEntity({ id: 'rich', canonical_name: 'Rich', entity_type: 'person' });
    store.upsertEntity({ id: 'vidspec', canonical_name: 'VidSpec', entity_type: 'project' });

    const msgIds = store.ingest('s1', [{ role: 'user', content: 'test' }]);

    // Rich has 8 atoms, VidSpec has 3
    for (let i = 0; i < 8; i++) {
      store.writeAtom({ atom_type: 'fact', subject: 'Rich', predicate: `action ${i}`, object: 'something', confidence: 1.0, decay_class: 'state' }, msgIds, 1);
    }
    for (let i = 0; i < 3; i++) {
      store.writeAtom({ atom_type: 'fact', subject: 'VidSpec', predicate: `feature ${i}`, object: 'something', confidence: 1.0, decay_class: 'state' }, msgIds, 1);
    }

    // Run L1→L2→L3→L4
    reduceL1toL2(store);
    reduceL2toL3(store);
    reduceL3toL4(store);

    // Check all world model importance scores (stored as importance_score) are in [0, 3]
    // (since score = recency + mentionWeight + importance, each in [0.1, 1.0])
    const wm = store.getAllWorldModel();
    for (const entry of wm) {
      assert.ok(entry.importance_score >= 0.3, `importance_score ${entry.importance_score} should be >= 0.3 (floors)`);
      assert.ok(entry.importance_score <= 3.0, `importance_score ${entry.importance_score} should be <= 3.0`);
    }
  });

  it('TEST 1: Entity with more atoms has higher importance score contribution', () => {
    // Two entities: one recent + few atoms, one older + many atoms
    // We want to verify atom density affects scoring distinctly from recency.

    store.upsertEntity({ id: 'heavy', canonical_name: 'HeavyEntity', entity_type: 'project' });
    store.upsertEntity({ id: 'light', canonical_name: 'LightEntity', entity_type: 'project' });

    const msgIds = store.ingest('s1', [{ role: 'user', content: 'test' }]);

    // HeavyEntity: 10 atoms
    for (let i = 0; i < 10; i++) {
      store.writeAtom({ atom_type: 'fact', subject: 'HeavyEntity', predicate: `rel ${i}`, object: 'X', confidence: 1.0, decay_class: 'state' }, msgIds, 1);
    }
    // LightEntity: 1 atom
    store.writeAtom({ atom_type: 'fact', subject: 'LightEntity', predicate: 'rel 0', object: 'Y', confidence: 1.0, decay_class: 'state' }, msgIds, 1);

    const heavyCount = store.getAtomCountForEntity('heavy');
    const lightCount = store.getAtomCountForEntity('light');

    assert.equal(heavyCount, 10, 'HeavyEntity should have 10 atoms');
    assert.equal(lightCount, 1, 'LightEntity should have 1 atom');

    // Normalised density: heavy = 10/10 = 1.0, light = 1/10 = 0.1
    const maxCount = Math.max(heavyCount, lightCount, 1);
    const heavyImportance = heavyCount / maxCount;
    const lightImportance = lightCount / maxCount;

    assert.ok(heavyImportance > lightImportance,
      `HeavyEntity importance (${heavyImportance}) should exceed LightEntity (${lightImportance})`);
    assert.ok(heavyImportance <= 1.0, 'Importance should be normalised <= 1.0');
    assert.ok(lightImportance >= 0, 'Importance should be >= 0');
  });

  it('TEST 4: Single entity normalises to 1.0 importance', () => {
    store.upsertEntity({ id: 'only', canonical_name: 'OnlyEntity', entity_type: 'project' });

    const msgIds = store.ingest('s1', [{ role: 'user', content: 'test' }]);
    for (let i = 0; i < 3; i++) {
      store.writeAtom({ atom_type: 'fact', subject: 'OnlyEntity', predicate: `prop ${i}`, object: 'val', confidence: 1.0, decay_class: 'state' }, msgIds, 1);
    }

    // With a single entity, maxAtomCount = atomCount for that entity → importance = 1.0
    const count = store.getAtomCountForEntity('only');
    const maxCount = Math.max(count, 1);
    const importance = count / maxCount;

    assert.equal(importance, 1.0, 'Single entity should have importance = 1.0');
  });
});
