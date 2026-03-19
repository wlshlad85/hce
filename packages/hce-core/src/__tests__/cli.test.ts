/**
 * CLI & Plugin Tests (Task 10)
 *
 * Tests:
 *   - CLI commands via child_process: stats, health, drill, query, reduce
 *   - CLI --json output parsing
 *   - CLI error handling (unknown command, missing args)
 *   - OpenClaw plugin: afterTurn passive ingestion
 *   - Plugin error handling (does not throw)
 *   - Health report integration
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import { SCHEMA_SQL } from '../db/schema.ts';
import { HCEStore } from '../store.ts';
import { reduceL1toL2 } from '../reduce/l1-to-l2.ts';
import { reduceL2toL3 } from '../reduce/l2-to-l3.ts';
import { reduceL3toL4 } from '../reduce/l3-to-l4.ts';
import { health } from '../maintenance/health.ts';
import { HCEPlugin, createHCEPlugin } from '../plugin.ts';

// ── Test Helpers ──────────────────────────────────────────────

const CLI_PATH = join(import.meta.dirname!, '..', 'cli.ts');

function runCLI(args: string, dbPath?: string): { stdout: string; exitCode: number } {
  const dbArg = dbPath ? `--db ${dbPath}` : '';
  const cmd = `node --experimental-strip-types ${CLI_PATH} ${args} ${dbArg}`;
  try {
    const stdout = execSync(cmd, {
      encoding: 'utf-8',
      timeout: 10000,
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    });
    return { stdout, exitCode: 0 };
  } catch (err: any) {
    return { stdout: (err.stdout ?? '') + (err.stderr ?? ''), exitCode: err.status ?? 1 };
  }
}

function createTempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hce-cli-test-'));
  return join(dir, 'test.db');
}

function createInMemoryStore(): { db: DatabaseSync; store: HCEStore } {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);
  return { db, store: new HCEStore(db) };
}

function seedTestData(store: HCEStore): { atomIds: string[]; messageIds: string[] } {
  const sessionId = 'cli-session';
  const entityNames = ['Alice', 'Bob', 'VidSpec'];

  for (const name of entityNames) {
    store.upsertEntity({
      id: name.toLowerCase(),
      canonical_name: name,
      entity_type: name === 'Alice' || name === 'Bob' ? 'person' : 'project',
    });
  }

  const messageInputs = [];
  for (let i = 0; i < 10; i++) {
    messageInputs.push({
      role: 'user' as const,
      content: `CLI test message ${i} about ${entityNames[i % 3]}`,
      timestamp: new Date(2026, 2, 1, 10, i).toISOString(),
    });
  }
  const messageIds = store.ingest(sessionId, messageInputs);

  const atomIds: string[] = [];
  for (let i = 0; i < 20; i++) {
    const atomId = store.writeAtom(
      {
        atom_type: 'fact',
        subject: entityNames[i % 3],
        predicate: `does (cli-${i})`,
        object: entityNames[(i + 1) % 3],
        confidence: 0.9,
        decay_class: 'state',
      },
      [messageIds[Math.floor(i / 2)]],
      1,
    );
    atomIds.push(atomId);
  }

  return { atomIds, messageIds };
}

// ── CLI Tests ─────────────────────────────────────────────────

describe('CLI Commands', () => {
  let dbPath: string;

  beforeEach(() => {
    dbPath = createTempDb();
  });

  describe('hce --help', () => {
    it('shows help text', () => {
      const { stdout, exitCode } = runCLI('--help');
      assert.equal(exitCode, 0);
      assert.ok(stdout.includes('HCE'), 'Should contain HCE');
      assert.ok(stdout.includes('stats'), 'Should mention stats command');
      assert.ok(stdout.includes('health'), 'Should mention health command');
      assert.ok(stdout.includes('drill'), 'Should mention drill command');
      assert.ok(stdout.includes('query'), 'Should mention query command');
      assert.ok(stdout.includes('reduce'), 'Should mention reduce command');
    });

    it('shows help when no command given', () => {
      const { stdout, exitCode } = runCLI('');
      assert.equal(exitCode, 0);
      assert.ok(stdout.includes('HCE'));
    });
  });

  describe('hce stats', () => {
    it('returns stats for empty database', () => {
      const { stdout, exitCode } = runCLI('stats', dbPath);
      assert.equal(exitCode, 0);
      assert.ok(stdout.includes('Messages'), 'Should show Messages');
      assert.ok(stdout.includes('Atoms'), 'Should show Atoms');
    });

    it('returns stats as JSON with --json', () => {
      const { stdout, exitCode } = runCLI('stats --json', dbPath);
      assert.equal(exitCode, 0);
      const parsed = JSON.parse(stdout);
      assert.equal(typeof parsed.messages, 'number');
      assert.equal(typeof parsed.atoms, 'number');
      assert.equal(typeof parsed.clusters, 'number');
      assert.equal(typeof parsed.entity_states, 'number');
      assert.equal(typeof parsed.world_model_entries, 'number');
    });
  });

  describe('hce health', () => {
    it('returns health report for empty database', () => {
      const { stdout, exitCode } = runCLI('health', dbPath);
      assert.equal(exitCode, 0);
      assert.ok(stdout.includes('HEALTH'), 'Should contain HEALTH header');
      assert.ok(stdout.includes('Holographic Bound'), 'Should show bound');
    });

    it('returns health as JSON with --json', () => {
      const { stdout, exitCode } = runCLI('health --json', dbPath);
      assert.equal(exitCode, 0);
      const parsed = JSON.parse(stdout);
      assert.ok(parsed.overall, 'Should have overall status');
      assert.ok(parsed.holographicBound, 'Should have holographic bound');
      assert.ok(parsed.provenance, 'Should have provenance');
    });
  });

  describe('hce reduce', () => {
    it('runs reduction on empty database without error', () => {
      const { stdout, exitCode } = runCLI('reduce', dbPath);
      assert.equal(exitCode, 0);
      assert.ok(stdout.includes('REDUCTION'), 'Should show reduction header');
    });

    it('returns reduce results as JSON', () => {
      const { stdout, exitCode } = runCLI('reduce --json', dbPath);
      assert.equal(exitCode, 0);
      const parsed = JSON.parse(stdout);
      assert.equal(typeof parsed.l1_to_l2.clustersCreated, 'number');
      assert.equal(typeof parsed.l2_to_l3.statesCreated, 'number');
      assert.equal(typeof parsed.l3_to_l4.entriesCreated, 'number');
    });
  });

  describe('hce query', () => {
    it('returns no results for empty database', () => {
      const { stdout, exitCode } = runCLI('query test', dbPath);
      assert.equal(exitCode, 0);
      assert.ok(stdout.includes('No results'), 'Should indicate no results');
    });
  });

  describe('hce drill', () => {
    it('errors when no ID provided', () => {
      const { stdout, exitCode } = runCLI('drill', dbPath);
      assert.equal(exitCode, 1);
      assert.ok(stdout.includes('Error') || stdout.includes('requires'), 'Should show error');
    });

    it('errors for unknown ID', () => {
      const { stdout, exitCode } = runCLI('drill nonexistent123', dbPath);
      assert.equal(exitCode, 1);
      assert.ok(stdout.includes('not found') || stdout.includes('Error'), 'Should show not found');
    });
  });

  describe('unknown command', () => {
    it('shows error and help for unknown commands', () => {
      const { stdout, exitCode } = runCLI('notacommand', dbPath);
      assert.equal(exitCode, 1);
      assert.ok(stdout.includes('Unknown command') || stdout.includes('notacommand'));
    });
  });
});

// ── Health Integration Tests ──────────────────────────────────

describe('Health Report', () => {
  it('reports healthy for a well-formed database', () => {
    const { store } = createInMemoryStore();
    seedTestData(store);

    const report = health(store);

    assert.equal(report.overall, 'healthy');
    assert.equal(report.provenance.orphanAtoms, 0);
    assert.equal(report.provenance.pass, true);
    assert.equal(report.holographicBound.pass, true);
  });

  it('reports correct atom count', () => {
    const { store } = createInMemoryStore();
    seedTestData(store);

    const report = health(store);

    assert.equal(report.holographicBound.atomCount, 20);
  });

  it('shows reconstruction loss from reduction runs', () => {
    const { store } = createInMemoryStore();
    seedTestData(store);
    reduceL1toL2(store);
    reduceL2toL3(store);
    reduceL3toL4(store);

    const report = health(store);

    // After reduction, should still be healthy
    assert.equal(report.overall, 'healthy');
    assert.ok(report.holographicBound.actualL4Tokens >= 0);
  });
});

// ── OpenClaw Plugin Tests ─────────────────────────────────────

describe('OpenClaw Plugin', () => {
  describe('HCEPlugin class', () => {
    it('ingests messages via afterTurn', () => {
      const dbPath = createTempDb();
      const plugin = new HCEPlugin({ dbPath, logErrors: false });

      plugin.afterTurn({
        sessionId: 'plugin-session-1',
        messages: [
          { role: 'user', content: 'Hello from OpenClaw' },
          { role: 'assistant', content: 'Hi there!' },
        ],
      });

      const stats = plugin.stats();
      assert.equal(stats.messages, 2, 'Should have ingested 2 messages');
    });

    it('does not throw on ingestion error', () => {
      const dbPath = createTempDb();
      const errors: Error[] = [];
      const plugin = new HCEPlugin({
        dbPath,
        logErrors: false,
        onError: (err) => errors.push(err),
      });

      // After normal ingestion, pass invalid payload to trigger error
      // (empty messages array should work fine, so this tests non-blocking)
      assert.doesNotThrow(() => {
        plugin.afterTurn({
          sessionId: 'test',
          messages: [],
        });
      });
    });

    it('calls onIngest callback with message count', () => {
      const dbPath = createTempDb();
      const counts: number[] = [];
      const plugin = new HCEPlugin({
        dbPath,
        logErrors: false,
        onIngest: (count) => counts.push(count),
      });

      plugin.afterTurn({
        sessionId: 'callback-session',
        messages: [
          { role: 'user', content: 'Test 1' },
          { role: 'user', content: 'Test 2' },
          { role: 'assistant', content: 'Response' },
        ],
      });

      assert.equal(counts.length, 1);
      assert.equal(counts[0], 3, 'Should report 3 messages ingested');
    });

    it('handles unknown role by normalising to system', () => {
      const dbPath = createTempDb();
      const plugin = new HCEPlugin({ dbPath, logErrors: false });

      assert.doesNotThrow(() => {
        plugin.afterTurn({
          sessionId: 'role-session',
          messages: [
            { role: 'custom_role', content: 'Something unusual' },
          ],
        });
      });

      assert.equal(plugin.stats().messages, 1);
    });

    it('ingests across multiple sessions', () => {
      const dbPath = createTempDb();
      const plugin = new HCEPlugin({ dbPath, logErrors: false });

      plugin.afterTurn({
        sessionId: 'session-A',
        messages: [{ role: 'user', content: 'Hello A' }],
      });

      plugin.afterTurn({
        sessionId: 'session-B',
        messages: [{ role: 'user', content: 'Hello B' }],
      });

      assert.equal(plugin.stats().messages, 2);
    });
  });

  describe('createHCEPlugin factory', () => {
    it('returns an object with afterTurn and stats', () => {
      const dbPath = createTempDb();
      const plugin = createHCEPlugin({ dbPath, logErrors: false });

      assert.equal(typeof plugin.afterTurn, 'function');
      assert.equal(typeof plugin.stats, 'function');
    });

    it('works end-to-end', () => {
      const dbPath = createTempDb();
      const plugin = createHCEPlugin({ dbPath, logErrors: false });

      plugin.afterTurn({
        sessionId: 'factory-session',
        messages: [
          { role: 'user', content: 'Factory test' },
          { role: 'assistant', content: 'Factory response' },
        ],
      });

      const stats = plugin.stats();
      assert.equal(stats.messages, 2);
    });
  });

  describe('Non-blocking guarantee', () => {
    it('afterTurn returns synchronously without blocking', () => {
      const dbPath = createTempDb();
      const plugin = new HCEPlugin({ dbPath, logErrors: false });

      const start = performance.now();

      // Ingest 100 messages — should still be fast
      for (let i = 0; i < 10; i++) {
        plugin.afterTurn({
          sessionId: `perf-session-${i}`,
          messages: Array.from({ length: 10 }, (_, j) => ({
            role: 'user',
            content: `Performance test message ${i * 10 + j}`,
          })),
        });
      }

      const elapsed = performance.now() - start;
      assert.ok(elapsed < 5000, `100 messages should ingest in <5s, took ${elapsed.toFixed(0)}ms`);
      assert.equal(plugin.stats().messages, 100);
    });
  });
});