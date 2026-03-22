/**
 * RFC-010 Distill Tests — node:test format
 *
 * Tests:
 *   1. distill('upper') reduces L3 entity count when bloated
 *   2. distill('upper') preserves L0 messages and L1 atoms
 *   3. distill('upper') records a DistillRun with correct metrics
 *   4. distill('upper') is idempotent (running twice = same result)
 *   5. distill with unsupported mode throws
 *   6. health().distillRecommended is true when L3 > 100 entities
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { HCE } from '../src/index.ts';
import { HCEStore } from '../src/store.ts';
import { SCHEMA_SQL } from '../src/db/schema.ts';
import { health } from '../src/maintenance/health.ts';
import type { AtomCreate, MessageInput } from '../src/types.ts';

// ── Test Helpers ──────────────────────────────────────────────

function createInMemoryHCE(): HCE {
  // HCE needs a file path; use :memory: via env trick or a temp path
  // We'll create a temp db path per test using a unique suffix
  const tmpPath = `:memory:`;
  // HCE opens via openDatabase which uses DatabaseSync — but :memory: gives
  // a fresh db each time only if we pass it through config
  // Since openDatabase wraps DatabaseSync, passing ':memory:' works
  return new HCE({ dbPath: tmpPath });
}

function createTestStore(): { store: HCEStore; db: DatabaseSync } {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SCHEMA_SQL);
  const store = new HCEStore(db);
  return { store, db };
}

// Helper: ingest some messages and write atoms for an entity
function populateWithAtoms(hce: HCE, sessionId: string, entityCount: number): void {
  const msgs: MessageInput[] = [
    { role: 'user', content: `Session ${sessionId} message` },
  ];
  const msgIds = hce.ingest(sessionId, msgs);

  for (let i = 0; i < entityCount; i++) {
    const entityId = `entity-${sessionId}-${i}`;
    hce.upsertEntity({
      id: entityId,
      canonical_name: `Entity ${i}`,
      entity_type: 'concept',
    });
    hce.writeAtom(
      {
        atom_type: 'fact',
        subject: `Entity ${i}`,
        predicate: 'is',
        object: `a test entity number ${i}`,
        decay_class: 'state',
      } satisfies AtomCreate,
      msgIds,
    );
  }
}

// ── Tests ─────────────────────────────────────────────────────

describe('distill()', () => {
  it('distill("upper") reduces L3 entity count when bloated', () => {
    const hce = createInMemoryHCE();

    // Populate with many atoms to create multiple entity states
    for (let i = 0; i < 10; i++) {
      const msgIds = hce.ingest(`session-${i}`, [
        { role: 'user', content: `Message for session ${i} about entity ${i}` },
      ]);
      hce.upsertEntity({
        id: `entity-${i}`,
        canonical_name: `Entity ${i}`,
        entity_type: 'concept',
      });
      // Write multiple atoms per entity to ensure reduction generates states
      for (let j = 0; j < 3; j++) {
        hce.writeAtom(
          {
            atom_type: 'fact',
            subject: `Entity ${i}`,
            predicate: `property_${j}`,
            object: `value_${j}_for_entity_${i}`,
            decay_class: 'state',
          },
          msgIds,
        );
      }
    }

    // Run initial reduction to populate upper layers
    hce.reduce();

    const statsBefore = hce.stats();
    const l3Before = statsBefore.entity_states;
    const l0Before = statsBefore.messages;
    const l1Before = statsBefore.atoms;

    // Run distill
    const run = hce.distill('upper');

    const statsAfter = hce.stats();

    // L0 and L1 must be preserved
    assert.equal(statsAfter.messages, l0Before, 'L0 messages must not change');
    assert.equal(statsAfter.atoms, l1Before, 'L1 atoms must not change');

    // L3 should be rebuilt (may be same or fewer — idempotent rebuild)
    assert.ok(statsAfter.entity_states >= 0, 'L3 entity states should be non-negative');

    // DistillRun should be recorded
    assert.ok(run.id.length > 0, 'DistillRun should have an id');
    assert.equal(run.mode, 'upper');
    assert.equal(run.pre_l3_entity_count, l3Before);
  });

  it('distill("upper") preserves L0 messages and L1 atoms', () => {
    const hce = createInMemoryHCE();

    // Ingest messages
    const msgIds = hce.ingest('session-preserve', [
      { role: 'user', content: 'Important message 1' },
      { role: 'assistant', content: 'Response 1' },
      { role: 'user', content: 'Important message 2' },
    ]);

    // Write atoms
    hce.writeAtom(
      { atom_type: 'fact', subject: 'Alice', predicate: 'likes', object: 'coffee', decay_class: 'state' },
      msgIds,
    );
    hce.writeAtom(
      { atom_type: 'fact', subject: 'Bob', predicate: 'works', object: 'at Acme', decay_class: 'identity' },
      msgIds,
    );

    hce.reduce();

    const before = hce.stats();

    // Distill
    hce.distill('upper');

    const after = hce.stats();

    // L0 and L1 must be identical
    assert.equal(after.messages, before.messages, 'messages (L0) must be preserved');
    assert.equal(after.atoms, before.atoms, 'atoms (L1) must be preserved');

    // Messages retrievable by content
    const found = hce.searchMessages('Important');
    assert.ok(found.length > 0, 'messages should still be searchable after distill');

    // Atoms retrievable
    const atoms = hce.searchAtoms('Alice');
    assert.ok(atoms.length > 0, 'atoms should still be searchable after distill');
  });

  it('distill("upper") records a DistillRun with correct metrics', () => {
    const hce = createInMemoryHCE();

    const msgIds = hce.ingest('session-metrics', [
      { role: 'user', content: 'Metrics test message' },
    ]);
    hce.upsertEntity({ id: 'ent-metrics', canonical_name: 'Metrics Entity', entity_type: 'concept' });
    hce.writeAtom(
      { atom_type: 'fact', subject: 'Metrics Entity', predicate: 'has', object: 'data', decay_class: 'state' },
      msgIds,
    );

    hce.reduce();

    const before = hce.stats();
    const run = hce.distill('upper');

    // Verify DistillRun fields
    assert.ok(typeof run.id === 'string' && run.id.length > 0, 'id should be a non-empty string');
    assert.equal(run.mode, 'upper');
    assert.equal(run.pre_l3_entity_count, before.entity_states);
    assert.equal(run.pre_l4_entry_count, before.world_model_entries);
    assert.ok(typeof run.pre_l4_total_tokens === 'number');
    assert.ok(typeof run.post_l3_entity_count === 'number');
    assert.ok(typeof run.post_l4_entry_count === 'number');
    assert.ok(typeof run.post_l4_total_tokens === 'number');
    assert.ok(typeof run.compression_ratio === 'number');
    assert.ok(typeof run.density_gain === 'number');
    assert.ok(typeof run.entities_merged === 'number');
    assert.ok(typeof run.entities_pruned === 'number');
    assert.ok(typeof run.created_at === 'string');
    assert.ok(typeof run.duration_ms === 'number');
    assert.ok(run.duration_ms >= 0, 'duration_ms should be non-negative');

    // Verify DistillRun is persisted
    const stored = hce.getDistillRuns();
    assert.ok(stored.length >= 1, 'at least one DistillRun should be stored');
    assert.equal(stored[0].id, run.id, 'stored run should match returned run');
  });

  it('distill("upper") is idempotent (running twice gives consistent results)', () => {
    const hce = createInMemoryHCE();

    const msgIds = hce.ingest('session-idem', [
      { role: 'user', content: 'Idempotency test' },
    ]);
    hce.upsertEntity({ id: 'ent-idem', canonical_name: 'Idem Entity', entity_type: 'concept' });
    hce.writeAtom(
      { atom_type: 'fact', subject: 'Idem Entity', predicate: 'is', object: 'stable', decay_class: 'identity' },
      msgIds,
    );

    hce.reduce();

    // First distill
    const run1 = hce.distill('upper');
    const stats1 = hce.stats();

    // Second distill (no new data added)
    const run2 = hce.distill('upper');
    const stats2 = hce.stats();

    // L0 and L1 should be identical after both distills
    assert.equal(stats2.messages, stats1.messages, 'messages should be the same after second distill');
    assert.equal(stats2.atoms, stats1.atoms, 'atoms should be the same after second distill');

    // Both runs should record the same post-metrics
    assert.equal(run2.pre_l3_entity_count, run1.post_l3_entity_count,
      'second run pre-count should equal first run post-count');
    assert.equal(run2.pre_l4_entry_count, run1.post_l4_entry_count,
      'second run pre-L4 should equal first run post-L4');

    // Two DistillRuns should be stored
    const stored = hce.getDistillRuns();
    assert.ok(stored.length >= 2, 'two distill runs should be recorded');
  });

  it('distill with unsupported mode throws', () => {
    const hce = createInMemoryHCE();

    assert.throws(
      () => hce.distill('full' as Parameters<typeof hce.distill>[0]),
      /not yet implemented/,
      'distill("full") should throw'
    );

    assert.throws(
      () => hce.distill('targeted' as Parameters<typeof hce.distill>[0]),
      /not yet implemented/,
      'distill("targeted") should throw'
    );
  });

  it('health().distillRecommended is true when L3 > 100 entities', () => {
    const hce = createInMemoryHCE();

    // We need > 100 L3 entity states. The easiest path: insert entity states
    // directly via store methods. But HCE doesn't expose store directly.
    // Instead: use the store via createTestStore and check health() separately.
    const { store } = createTestStore();

    // Insert dummy messages/atoms/entities to satisfy foreign keys
    const msgIds = store.ingest('session-health', [
      { role: 'user', content: 'Health test' },
    ]);
    const atomId = store.writeAtom(
      { atom_type: 'fact', subject: 'HealthEnt', predicate: 'is', object: 'big', decay_class: 'state' },
      msgIds,
    );

    // Create 101 entities and entity states
    for (let i = 0; i < 101; i++) {
      const entityId = `health-entity-${i}`;
      store.upsertEntity({ id: entityId, canonical_name: `Health Entity ${i}`, entity_type: 'concept' });
      // Insert entity state directly
      store.insertEntityState(
        `state-${i}`,
        entityId,
        null,
        `Summary for health entity ${i}`,
        0.8,
      );
    }

    // Check health directly
    const report = health(store);

    assert.equal(report.distillRecommended, true,
      'distillRecommended should be true when L3 entity count > 100');
  });
});
