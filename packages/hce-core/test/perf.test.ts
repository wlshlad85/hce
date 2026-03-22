/**
 * HCE Performance Benchmark Suite
 *
 * Categories:
 *   1. Ingestion Throughput — messages/sec at 100, 1k, 10k
 *   2. Reduction Pipeline  — reduce() time at 100, 500, 2k atoms
 *   3. Query Latency       — p50/p95/p99 for search, context, drill, health
 *   4. Memory / DB Size    — atom growth ratios at 100, 1k, 5k messages
 *   5. Evaporation         — time + atoms evaporated for 2k atom dataset
 *
 * Run: npm run test:perf
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unlinkSync, existsSync } from 'node:fs';

import { HCEStore } from '../src/store.ts';
import { HCE } from '../src/index.ts';
import { SCHEMA_SQL } from '../src/db/schema.ts';
import { evaporate as runEvaporation } from '../src/maintenance/evaporation.ts';
import type { AtomCreate, EntityCreate, MessageInput } from '../src/types.ts';

// ── Helpers ───────────────────────────────────────────────────

function createInMemoryStore(): HCEStore {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SCHEMA_SQL);
  return new HCEStore(db);
}

function makeTempDbPath(): string {
  return join(tmpdir(), `hce-perf-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
}

function cleanupDb(dbPath: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    const p = dbPath + suffix;
    if (existsSync(p)) {
      try { unlinkSync(p); } catch { /* ignore */ }
    }
  }
}

function percentile(sorted: number[], p: number): number {
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)];
}

function runBench(fn: () => void, iterations: number): { p50: number; p95: number; p99: number; mean: number } {
  const times: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    fn();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return {
    p50: percentile(times, 50),
    p95: percentile(times, 95),
    p99: percentile(times, 99),
    mean: times.reduce((a, b) => a + b, 0) / times.length,
  };
}

function fmt(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms.toFixed(1)}ms`;
}

function fmtRate(count: number, ms: number): string {
  const rate = Math.round(count / (ms / 1000));
  return rate.toLocaleString();
}

function fmtBytes(bytes: number): string {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

/** Generate N varied messages with realistic content */
function makeMessages(n: number, sessionId = 'bench-session'): MessageInput[] {
  const roles: Array<'user' | 'assistant' | 'system'> = ['user', 'assistant', 'user', 'assistant'];
  const topics = [
    'GraphContext is a knowledge graph engine for LLM agents.',
    'The HCE pipeline ingests messages and extracts atoms.',
    'Reduction compresses L1 atoms into L2 clusters.',
    'Provenance links trace every atom back to source messages.',
    'Evaporation removes stale atoms to reclaim holographic budget.',
    'Entity resolution maps subject/object to canonical nodes.',
    'The world model provides a compressed summary of all context.',
    'FTS5 full-text search enables fast atom and message retrieval.',
    'Decay classes control how quickly atom confidence degrades.',
    'Session isolation ensures benchmarks do not interfere.',
  ];
  return Array.from({ length: n }, (_, i) => ({
    role: roles[i % roles.length],
    content: `[msg-${i}] ${topics[i % topics.length]} (iteration ${i}, detail: lorem ipsum benchmark data at index ${i % 1000})`,
    timestamp: new Date(Date.now() - (n - i) * 1000).toISOString(),
  }));
}

const ATOM_TYPES: AtomCreate['atom_type'][] = ['fact', 'event', 'task', 'preference', 'opinion', 'identity', 'relationship'];
const DECAY_CLASSES: AtomCreate['decay_class'][] = ['identity', 'state', 'temporal', 'opinion'];
const SUBJECTS = ['User', 'System', 'HCE', 'GraphContext', 'Agent', 'Pipeline', 'Cluster', 'Entity', 'Session', 'Atom'];
const PREDICATES = ['uses', 'contains', 'manages', 'processes', 'stores', 'retrieves', 'updates', 'monitors', 'optimizes', 'tracks'];
const OBJECTS = ['memory', 'context', 'data', 'atoms', 'messages', 'entities', 'sessions', 'graphs', 'embeddings', 'provenance'];
const BENCH_ENTITIES: EntityCreate[] = [
  { id: 'alice', canonical_name: 'Alice', entity_type: 'person' },
  { id: 'bob', canonical_name: 'Bob', entity_type: 'person' },
  { id: 'hce', canonical_name: 'HCE', entity_type: 'project' },
  { id: 'graphcontext', canonical_name: 'GraphContext', entity_type: 'project' },
  { id: 'openclaw', canonical_name: 'OpenClaw', entity_type: 'tool' },
  { id: 'sqlite', canonical_name: 'SQLite', entity_type: 'tool' },
  { id: 'ollama', canonical_name: 'Ollama', entity_type: 'tool' },
  { id: 'pipeline', canonical_name: 'Pipeline', entity_type: 'concept' },
  { id: 'session', canonical_name: 'Session', entity_type: 'concept' },
  { id: 'context', canonical_name: 'Context', entity_type: 'concept' },
];

/** Create a realistic AtomCreate for index i */
function makeAtomCreate(i: number): AtomCreate {
  return {
    atom_type: ATOM_TYPES[i % ATOM_TYPES.length],
    subject: `${SUBJECTS[i % SUBJECTS.length]}-${Math.floor(i / SUBJECTS.length)}`,
    predicate: PREDICATES[i % PREDICATES.length],
    object: `${OBJECTS[i % OBJECTS.length]}-${i}`,
    confidence: 0.5 + (i % 5) * 0.1,
    decay_class: DECAY_CLASSES[i % DECAY_CLASSES.length],
    valid_at: new Date(Date.now() - i * 60000).toISOString(),
  };
}

function makePipelineAtomCreate(i: number): AtomCreate {
  const subject = BENCH_ENTITIES[i % BENCH_ENTITIES.length].canonical_name;
  const object = BENCH_ENTITIES[(i + 3) % BENCH_ENTITIES.length].canonical_name;

  return {
    atom_type: ATOM_TYPES[i % ATOM_TYPES.length],
    subject,
    predicate: `${PREDICATES[i % PREDICATES.length]} (${i})`,
    object,
    confidence: 0.5 + (i % 5) * 0.1,
    decay_class: DECAY_CLASSES[i % DECAY_CLASSES.length],
    valid_at: new Date(Date.now() - i * 60000).toISOString(),
  };
}

/** Seed a store with N atoms, each linked to 1-2 messages from msgIds */
function seedAtoms(store: HCEStore, msgIds: string[], n: number): string[] {
  const atomIds: string[] = [];
  for (let i = 0; i < n; i++) {
    const ac = makeAtomCreate(i);
    // Link to 1 or 2 messages
    const linked = [msgIds[i % msgIds.length]];
    if (i % 3 === 0 && msgIds.length > 1) linked.push(msgIds[(i + 1) % msgIds.length]);
    const id = store.writeAtom(ac, linked, 1);
    atomIds.push(id);
  }
  return atomIds;
}

function seedBenchEntities(target: { upsertEntity(entity: EntityCreate): unknown }): void {
  for (const entity of BENCH_ENTITIES) {
    target.upsertEntity(entity);
  }
}

function seedPipelineAtoms(target: { writeAtom(atom: AtomCreate, messageIds: string[], level?: number): string }, msgIds: string[], n: number): string[] {
  const atomIds: string[] = [];
  for (let i = 0; i < n; i++) {
    const linked = [msgIds[i % msgIds.length]];
    if (i % 3 === 0 && msgIds.length > 1) linked.push(msgIds[(i + 1) % msgIds.length]);
    atomIds.push(target.writeAtom(makePipelineAtomCreate(i), linked, 1));
  }
  return atomIds;
}

function backdateAtom(db: DatabaseSync, atomId: string, isoTimestamp: string): void {
  db.prepare(
    'UPDATE atoms SET created_at = ?, valid_at = ?, last_referenced = NULL WHERE id = ?'
  ).run(isoTimestamp, isoTimestamp, atomId);
}

// ── Benchmark 1: Ingestion Throughput ─────────────────────────

describe('HCE BENCHMARK: Ingestion Throughput', () => {
  it('measures messages/sec at 100, 1k, 10k', () => {
    const scales = [100, 1_000, 10_000];
    const results: Array<{ n: number; ms: number }> = [];

    console.log('\n═══ HCE BENCHMARK: Ingestion Throughput ═══');

    for (const n of scales) {
      const store = createInMemoryStore();
      const messages = makeMessages(n);
      // Warm up with a tiny batch
      store.ingest('warmup', makeMessages(5));

      const start = performance.now();
      store.ingest(`bench-${n}`, messages);
      const elapsed = performance.now() - start;

      results.push({ n, ms: elapsed });
      console.log(`  ${n.toLocaleString().padStart(6)} messages: ${fmt(elapsed).padStart(8)} (${fmtRate(n, elapsed)} msgs/sec)`);
    }

    // Sanity: larger batches should not be faster than smaller on absolute time
    assert.ok(results[0].ms <= results[2].ms, 'Larger batches should take more time');
    // Throughput should be at least 100 msgs/sec even in CI
    for (const { n, ms } of results) {
      const rate = n / (ms / 1000);
      assert.ok(rate > 100, `Expected >100 msgs/sec, got ${rate.toFixed(0)} for n=${n}`);
    }
  });
});

// ── Benchmark 2: Reduction Pipeline ──────────────────────────

describe('HCE BENCHMARK: Reduction Pipeline', () => {
  it('measures reduce() time at 100, 500, 2000 atoms', () => {
    const scales = [100, 500, 2_000];

    console.log('\n═══ HCE BENCHMARK: Reduction Pipeline ═══');

    for (const atomCount of scales) {
      const dbPath = makeTempDbPath();
      try {
        const hce = new HCE({ dbPath });
        seedBenchEntities(hce);

        // Seed messages first (needed for provenance)
        const msgCount = Math.min(atomCount, 500);
        const msgIds = hce.ingest('bench-reduce', makeMessages(msgCount));

        // Seed L1 atoms
        seedPipelineAtoms(hce, msgIds, atomCount);

        // Benchmark the reduction pipeline
        const start = performance.now();
        const result = hce.reduce();
        const elapsed = performance.now() - start;

        console.log(
          `  ${atomCount.toLocaleString().padStart(5)} atoms: ${fmt(elapsed).padStart(8)}` +
          `  (L2 clusters: ${result.l1_to_l2.clustersCreated}, L3 states: ${result.l2_to_l3.statesCreated}, L4 entries: ${result.l3_to_l4.entriesCreated})`
        );

        assert.ok(result.l1_to_l2.clustersCreated > 0, 'Reduction benchmark should create L2 clusters');
        assert.ok(result.l2_to_l3.statesCreated > 0, 'Reduction benchmark should create L3 entity states');
        assert.ok(result.l3_to_l4.entriesCreated > 0, 'Reduction benchmark should create L4 world model entries');
        assert.ok(elapsed < 60_000, `Reduction took too long: ${elapsed.toFixed(0)}ms for ${atomCount} atoms`);
      } finally {
        cleanupDb(dbPath);
      }
    }
  });
});

// ── Benchmark 3: Query Latency ────────────────────────────────

describe('HCE BENCHMARK: Query Latency', () => {
  it('measures p50/p95/p99 for search, context, drill, health', () => {
    const ITERATIONS = 100;

    console.log('\n═══ HCE BENCHMARK: Query Latency (100 iterations each) ═══');

    // ── Build seeded HCE instance ──
    const dbPath = makeTempDbPath();
    let drillId = '';
    try {
      const hce = new HCE({ dbPath });
      seedBenchEntities(hce);

      // Seed 1,000 messages
      const msgIds = hce.ingest('bench-query', makeMessages(1_000));

      // Seed 500 atoms
      const atomIds = seedPipelineAtoms(hce, msgIds, 500);
      drillId = atomIds[0] ?? '';

      // Run reduce() so higher levels are populated for context/health
      const reduction = hce.reduce();
      assert.ok(reduction.l2_to_l3.statesCreated > 0, 'Query benchmark must seed L3 entity states');
      assert.ok(reduction.l3_to_l4.entriesCreated > 0, 'Query benchmark must seed L4 world model entries');

      // ── searchAtoms ──
      const searchAtomsBench = runBench(() => {
        hce.searchAtoms('HCE', 20);
      }, ITERATIONS);
      console.log(
        `  searchAtoms():   p50=${fmt(searchAtomsBench.p50)}  p95=${fmt(searchAtomsBench.p95)}  p99=${fmt(searchAtomsBench.p99)}  mean=${fmt(searchAtomsBench.mean)}`
      );

      // ── searchMessages ──
      const searchMsgBench = runBench(() => {
        hce.searchMessages('benchmark lorem ipsum', 20);
      }, ITERATIONS);
      console.log(
        `  searchMessages(): p50=${fmt(searchMsgBench.p50)}  p95=${fmt(searchMsgBench.p95)}  p99=${fmt(searchMsgBench.p99)}  mean=${fmt(searchMsgBench.mean)}`
      );

      // ── context ──
      const contextBench = runBench(() => {
        hce.context('bench-query', { tailCount: 20, budget: 2000 });
      }, ITERATIONS);
      console.log(
        `  context():        p50=${fmt(contextBench.p50)}  p95=${fmt(contextBench.p95)}  p99=${fmt(contextBench.p99)}  mean=${fmt(contextBench.mean)}`
      );

      // ── drill ──
      const drillBench = runBench(() => {
        hce.drill(drillId);
      }, ITERATIONS);
      console.log(
        `  drill():          p50=${fmt(drillBench.p50)}  p95=${fmt(drillBench.p95)}  p99=${fmt(drillBench.p99)}  mean=${fmt(drillBench.mean)}`
      );

      // ── health ──
      const healthBench = runBench(() => {
        hce.health();
      }, ITERATIONS);
      console.log(
        `  health():         p50=${fmt(healthBench.p50)}  p95=${fmt(healthBench.p95)}  p99=${fmt(healthBench.p99)}  mean=${fmt(healthBench.mean)}`
      );

      // Sanity: p99 < 5s for each query on CI
      for (const [name, bench] of [
        ['searchAtoms', searchAtomsBench],
        ['searchMessages', searchMsgBench],
        ['context', contextBench],
        ['drill', drillBench],
        ['health', healthBench],
      ] as const) {
        assert.ok(
          bench.p99 < 5_000,
          `${name} p99 too slow: ${bench.p99.toFixed(1)}ms`
        );
      }
    } finally {
      cleanupDb(dbPath);
    }
  });
});

// ── Benchmark 4: Memory / DB Size ────────────────────────────

describe('HCE BENCHMARK: Memory / DB Size', () => {
  it('measures atom growth ratios at 100, 1k, 5k messages', () => {
    const scales = [100, 1_000, 5_000];

    console.log('\n═══ HCE BENCHMARK: Memory / DB Size ═══');
    console.log('  Messages | Atoms(L1) | L2 Clusters | L3 States | L4 Entries | Atoms/Msg | DB Size');

    for (const n of scales) {
      const dbPath = makeTempDbPath();
      try {
        const hce = new HCE({ dbPath });
        seedBenchEntities(hce);

        const msgIds = hce.ingest('bench-size', makeMessages(n));
        const atomCount = Math.floor(n / 2);
        seedPipelineAtoms(hce, msgIds, atomCount);
        const reduction = hce.reduce();

        const stats = hce.stats();
        const atomsPerMsg = stats.atoms > 0 ? (stats.atoms / n).toFixed(2) : '0.00';

        console.log(
          `  ${n.toLocaleString().padStart(8)} | ` +
          `${stats.atoms.toString().padStart(9)} | ` +
          `${stats.clusters.toString().padStart(11)} | ` +
          `${stats.entity_states.toString().padStart(9)} | ` +
          `${stats.world_model_entries.toString().padStart(10)} | ` +
          `${atomsPerMsg.padStart(8)} | ` +
          `${fmtBytes(stats.dbSizeBytes).padStart(8)}`
        );

        assert.ok(reduction.l1_to_l2.clustersCreated > 0, 'Memory benchmark should create L2 clusters');
        assert.ok(stats.atoms >= 0, 'Atom count should be non-negative');
        assert.ok(stats.messages >= n, `Expected >= ${n} messages, got ${stats.messages}`);
      } finally {
        cleanupDb(dbPath);
      }
    }

    // Show growth ratio between 100 and 5000
    console.log(`\n  Note: 50x more messages → check atom growth above`);
  });
});

// ── Benchmark 5: Evaporation Performance ─────────────────────

describe('HCE BENCHMARK: Evaporation Performance', () => {
  it('evaporates 2000 atoms of varying ages', () => {
    console.log('\n═══ HCE BENCHMARK: Evaporation Performance ═══');

    const dbPath = makeTempDbPath();
    try {
      const db = new DatabaseSync(dbPath);
      db.exec('PRAGMA foreign_keys = ON');
      db.exec(SCHEMA_SQL);
      const store = new HCEStore(db);

      // Seed messages
      const msgIds = store.ingest('bench-evap', makeMessages(200));

      // Seed 2000 atoms with varied ages and decay classes
      const now = Date.now();
      const oneDay = 86_400_000;
      let staleCandidates = 0;

      for (let i = 0; i < 2_000; i++) {
        const ac = makePipelineAtomCreate(i);

        // Vary age: ~30% stale (>90 days), ~40% aging (30-90 days), ~30% fresh (<30 days)
        const ageGroup = i % 10;
        let ageDays: number;
        if (ageGroup < 3) {
          ageDays = 91 + (i % 30);  // stale: 91-120 days old
        } else if (ageGroup < 7) {
          ageDays = 30 + (i % 60);  // aging: 30-89 days old
        } else {
          ageDays = i % 30;          // fresh: 0-29 days old
        }

        const atomAge = new Date(now - ageDays * oneDay).toISOString();
        const linked = [msgIds[i % msgIds.length]];

        const atomId = store.writeAtom({ ...ac, valid_at: atomAge }, linked, 1);
        backdateAtom(db, atomId, atomAge);

        if (ac.decay_class !== 'identity' && ageDays > 90) {
          staleCandidates++;
        }
      }

      const statsBefore = store.stats();
      console.log(`  Atoms before evaporation: ${statsBefore.atoms}`);
      console.log(`  Eligible stale atoms:      ${staleCandidates}`);

      // Time evaporation pass
      const start = performance.now();
      const result = runEvaporation(store, {
        dormancyThresholdDays: 90,
        now: new Date(now).toISOString(),
      });
      const elapsed = performance.now() - start;

      const statsAfter = store.stats();
      const evaporated = result.atomsEvaporated ?? 0;

      console.log(`  Evaporation time:         ${fmt(elapsed)}`);
      console.log(`  Atoms evaporated:         ${evaporated}`);
      console.log(`  FTS entries removed:      ${result.ftsEntriesRemoved}`);
      console.log(`  Atoms remaining stored:   ${statsAfter.atoms}`);
      console.log(`  Evaporation rate:         ${statsBefore.atoms > 0 ? ((evaporated / statsBefore.atoms) * 100).toFixed(1) : '0'}%`);

      assert.ok(elapsed < 30_000, `Evaporation took too long: ${elapsed.toFixed(0)}ms`);
      assert.ok(evaporated > 0, 'Evaporation benchmark should evaporate some stale atoms');
      assert.ok(evaporated >= 0, 'Evaporated count should be non-negative');
    } finally {
      cleanupDb(dbPath);
    }
  });
});
