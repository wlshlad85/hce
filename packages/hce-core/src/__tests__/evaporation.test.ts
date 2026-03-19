/**
 * Evaporation & Decay Tests
 *
 * Tests the confidence decay formula and evaporation lifecycle:
 *   - Decay formula: effective_confidence = base_confidence × 2^(-days/half_life)
 *   - Temporal facts decay fastest (2 days), identity facts never decay
 *   - Evaporation: stale atoms lose FTS entries but remain in DB
 *   - Rehydration: restores FTS entries and updates last_referenced
 *   - Evaporated atoms don't appear in FTS search
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL } from '../db/schema.ts';
import { HCEStore } from '../store.ts';
import { effectiveConfidence, applyDecay, daysBetween, isStale } from '../maintenance/decay.ts';
import { evaporate, rehydrate } from '../maintenance/evaporation.ts';
import type { Atom } from '../types.ts';

// ── Helpers ───────────────────────────────────────────────────

function createTestDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);
  return db;
}

/** Create a date string N days from a base date */
function daysFromNow(baseDateStr: string, days: number): string {
  const base = new Date(baseDateStr);
  return new Date(base.getTime() + days * 86_400_000).toISOString();
}

const BASE_DATE = '2026-01-01T00:00:00.000Z';

/** Backdate an atom's created_at in the DB (for testing evaporation timing) */
function backdateAtom(db: DatabaseSync, atomId: string, date: string): void {
  db.prepare('UPDATE atoms SET created_at = ? WHERE id = ?').run(date, atomId);
}

// ── Decay Tests ───────────────────────────────────────────────

describe('Confidence Decay', () => {
  it('identity atoms never decay', () => {
    const atom: Atom = {
      id: 'test-identity',
      atom_type: 'identity',
      subject: 'Rich',
      predicate: 'father was',
      object: 'maritime surveyor',
      confidence: 0.95,
      decay_class: 'identity',
      valid_at: null,
      last_referenced: BASE_DATE,
      created_at: BASE_DATE,
    };

    // Even after 1000 days, identity doesn't decay
    const future = daysFromNow(BASE_DATE, 1000);
    const ec = effectiveConfidence(atom, future);
    assert.equal(ec, 0.95, 'Identity atoms should never decay');
  });

  it('temporal atoms decay with half-life of 2 days', () => {
    const atom: Atom = {
      id: 'test-temporal',
      atom_type: 'event',
      subject: 'Meeting',
      predicate: 'scheduled at',
      object: '3pm tomorrow',
      confidence: 1.0,
      decay_class: 'temporal',
      valid_at: null,
      last_referenced: BASE_DATE,
      created_at: BASE_DATE,
    };

    // After 2 days: confidence should be ~0.5
    const after2 = effectiveConfidence(atom, daysFromNow(BASE_DATE, 2));
    assert.ok(Math.abs(after2 - 0.5) < 0.01, `After 2 days: expected ~0.5, got ${after2}`);

    // After 4 days: confidence should be ~0.25
    const after4 = effectiveConfidence(atom, daysFromNow(BASE_DATE, 4));
    assert.ok(Math.abs(after4 - 0.25) < 0.01, `After 4 days: expected ~0.25, got ${after4}`);

    // After 10 days: confidence should be very low
    const after10 = effectiveConfidence(atom, daysFromNow(BASE_DATE, 10));
    assert.ok(after10 < 0.05, `After 10 days: expected <0.05, got ${after10}`);
  });

  it('state atoms decay with half-life of 14 days', () => {
    const atom: Atom = {
      id: 'test-state',
      atom_type: 'fact',
      subject: 'VidSpec',
      predicate: 'status is',
      object: 'pre-deploy',
      confidence: 1.0,
      decay_class: 'state',
      valid_at: null,
      last_referenced: BASE_DATE,
      created_at: BASE_DATE,
    };

    // After 14 days: confidence should be ~0.5
    const after14 = effectiveConfidence(atom, daysFromNow(BASE_DATE, 14));
    assert.ok(Math.abs(after14 - 0.5) < 0.01, `After 14 days: expected ~0.5, got ${after14}`);

    // After 28 days: confidence should be ~0.25
    const after28 = effectiveConfidence(atom, daysFromNow(BASE_DATE, 28));
    assert.ok(Math.abs(after28 - 0.25) < 0.01, `After 28 days: expected ~0.25, got ${after28}`);
  });

  it('opinion atoms decay with half-life of 30 days', () => {
    const atom: Atom = {
      id: 'test-opinion',
      atom_type: 'opinion',
      subject: 'Rich',
      predicate: 'prefers',
      object: 'SQLite over Postgres',
      confidence: 1.0,
      decay_class: 'opinion',
      valid_at: null,
      last_referenced: BASE_DATE,
      created_at: BASE_DATE,
    };

    // After 30 days: confidence should be ~0.5
    const after30 = effectiveConfidence(atom, daysFromNow(BASE_DATE, 30));
    assert.ok(Math.abs(after30 - 0.5) < 0.01, `After 30 days: expected ~0.5, got ${after30}`);
  });

  it('temporal decays faster than state, which decays faster than opinion', () => {
    const makeAtom = (decayClass: 'temporal' | 'state' | 'opinion'): Atom => ({
      id: `test-${decayClass}`,
      atom_type: 'fact',
      subject: 'Test',
      predicate: 'is',
      object: 'value',
      confidence: 1.0,
      decay_class: decayClass,
      valid_at: null,
      last_referenced: BASE_DATE,
      created_at: BASE_DATE,
    });

    const after7 = daysFromNow(BASE_DATE, 7);
    const temporal = effectiveConfidence(makeAtom('temporal'), after7);
    const state = effectiveConfidence(makeAtom('state'), after7);
    const opinion = effectiveConfidence(makeAtom('opinion'), after7);

    assert.ok(temporal < state, `Temporal (${temporal}) should decay faster than state (${state})`);
    assert.ok(state < opinion, `State (${state}) should decay faster than opinion (${opinion})`);
  });

  it('uses last_referenced if available, otherwise created_at', () => {
    const atom: Atom = {
      id: 'test-ref',
      atom_type: 'fact',
      subject: 'Test',
      predicate: 'is',
      object: 'value',
      confidence: 1.0,
      decay_class: 'state',
      valid_at: null,
      last_referenced: daysFromNow(BASE_DATE, 10),  // Referenced 10 days after creation
      created_at: BASE_DATE,
    };

    // 14 days after last_referenced (not created_at)
    const checkDate = daysFromNow(BASE_DATE, 24);  // 10 + 14
    const ec = effectiveConfidence(atom, checkDate);
    assert.ok(Math.abs(ec - 0.5) < 0.01, `Should decay from last_referenced, got ${ec}`);
  });

  it('daysBetween computes correctly', () => {
    assert.equal(daysBetween(BASE_DATE, daysFromNow(BASE_DATE, 7)), 7);
    assert.equal(daysBetween(BASE_DATE, daysFromNow(BASE_DATE, 0.5)), 0.5);
    assert.equal(daysBetween(BASE_DATE, BASE_DATE), 0);
  });

  it('applyDecay returns batch with effective_confidence', () => {
    const atoms: Atom[] = [
      {
        id: 'a1', atom_type: 'fact', subject: 'A', predicate: 'is', object: 'B',
        confidence: 1.0, decay_class: 'identity', valid_at: null,
        last_referenced: BASE_DATE, created_at: BASE_DATE,
      },
      {
        id: 'a2', atom_type: 'fact', subject: 'C', predicate: 'is', object: 'D',
        confidence: 1.0, decay_class: 'temporal', valid_at: null,
        last_referenced: BASE_DATE, created_at: BASE_DATE,
      },
    ];

    const result = applyDecay(atoms, daysFromNow(BASE_DATE, 4));
    assert.equal(result.length, 2);
    assert.equal(result[0].effective_confidence, 1.0);  // identity
    assert.ok(result[1].effective_confidence < 0.3);     // temporal after 4 days
  });

  it('isStale correctly identifies stale atoms', () => {
    const atom: Atom = {
      id: 'stale', atom_type: 'event', subject: 'X', predicate: 'at', object: 'Y',
      confidence: 1.0, decay_class: 'temporal', valid_at: null,
      last_referenced: BASE_DATE, created_at: BASE_DATE,
    };

    assert.equal(isStale(atom, 0.1, daysFromNow(BASE_DATE, 1)), false);
    assert.equal(isStale(atom, 0.1, daysFromNow(BASE_DATE, 10)), true);
  });
});

// ── Evaporation Tests ─────────────────────────────────────────

describe('Evaporation', () => {
  let db: DatabaseSync;
  let store: HCEStore;

  beforeEach(() => {
    db = createTestDb();
    store = new HCEStore(db);
  });

  it('evaporates stale non-identity atoms', () => {
    // Create a message and atoms with old timestamps
    const msgIds = store.ingest('s1', [
      { role: 'user', content: 'old message', timestamp: BASE_DATE },
    ]);

    const stateAtomId = store.writeAtom(
      { atom_type: 'fact', subject: 'VidSpec', predicate: 'status is', object: 'deployed', decay_class: 'state' },
      msgIds, 1,
    );
    backdateAtom(db, stateAtomId, BASE_DATE);

    const temporalAtomId = store.writeAtom(
      { atom_type: 'event', subject: 'Deploy', predicate: 'scheduled for', object: 'Friday', decay_class: 'temporal' },
      msgIds, 1,
    );
    backdateAtom(db, temporalAtomId, BASE_DATE);

    // Verify atoms are searchable before evaporation
    const beforeSearch = store.searchAtoms('VidSpec');
    assert.ok(beforeSearch.length > 0, 'Atom should be searchable before evaporation');

    // Evaporate with now = 60 days after BASE_DATE (well past 30-day threshold)
    const now = daysFromNow(BASE_DATE, 60);
    const result = evaporate(store, { dormancyThresholdDays: 30, now });

    assert.ok(result.atomsEvaporated >= 2, `Should evaporate at least 2 atoms, got ${result.atomsEvaporated}`);
    assert.ok(result.ftsEntriesRemoved >= 2, `Should remove FTS entries, got ${result.ftsEntriesRemoved}`);

    // Verify atoms still exist in DB
    const stateAtom = store.getAtom(stateAtomId);
    assert.ok(stateAtom, 'Atom should still exist in DB after evaporation');

    // Verify atoms are no longer searchable via FTS
    const afterSearch = store.searchAtoms('VidSpec');
    assert.equal(afterSearch.length, 0, 'Evaporated atom should not appear in FTS search');
  });

  it('never evaporates identity atoms', () => {
    const msgIds = store.ingest('s1', [
      { role: 'user', content: 'identity info', timestamp: BASE_DATE },
    ]);

    const identityAtomId = store.writeAtom(
      { atom_type: 'identity', subject: 'Rich', predicate: 'father was', object: 'maritime surveyor', decay_class: 'identity' },
      msgIds, 1,
    );

    // Evaporate with a very old "now" date
    const now = daysFromNow(BASE_DATE, 365);
    const result = evaporate(store, { dormancyThresholdDays: 30, now });

    assert.equal(result.atomsEvaporated, 0, 'Identity atoms should never evaporate');

    // Verify identity atom is still searchable
    const search = store.searchAtoms('Rich');
    assert.ok(search.length > 0, 'Identity atom should remain searchable');
  });

  it('skips already-evaporated atoms', () => {
    const msgIds = store.ingest('s1', [
      { role: 'user', content: 'test', timestamp: BASE_DATE },
    ]);

    const atomId = store.writeAtom(
      { atom_type: 'fact', subject: 'X', predicate: 'is', object: 'Y', decay_class: 'state' },
      msgIds, 1,
    );
    backdateAtom(db, atomId, BASE_DATE);

    const now = daysFromNow(BASE_DATE, 60);

    // First evaporation
    const first = evaporate(store, { dormancyThresholdDays: 30, now });
    assert.equal(first.atomsEvaporated, 1);

    // Second evaporation — should skip already-evaporated
    const second = evaporate(store, { dormancyThresholdDays: 30, now });
    assert.equal(second.atomsEvaporated, 0, 'Should skip already-evaporated atoms');
    assert.ok(second.atomsSkipped > 0, 'Should report skipped atoms');
  });

  it('does not evaporate recently-referenced atoms', () => {
    const msgIds = store.ingest('s1', [
      { role: 'user', content: 'recent', timestamp: BASE_DATE },
    ]);

    const atomId = store.writeAtom(
      { atom_type: 'fact', subject: 'Fresh', predicate: 'is', object: 'data', decay_class: 'state' },
      msgIds, 1,
    );
    backdateAtom(db, atomId, BASE_DATE);

    // Mark as recently referenced
    const recentRef = daysFromNow(BASE_DATE, 50);
    store.updateLastReferenced(atomId, recentRef);

    // Evaporate at day 60 with 30-day threshold
    // Threshold date = day 30, but atom was referenced at day 50 (after threshold)
    const now = daysFromNow(BASE_DATE, 60);
    const result = evaporate(store, { dormancyThresholdDays: 30, now });

    assert.equal(result.atomsEvaporated, 0, 'Recently referenced atoms should not evaporate');
  });

  it('preserves source records (No-Destruction law)', () => {
    const msgIds = store.ingest('s1', [
      { role: 'user', content: 'preserved message', timestamp: BASE_DATE },
    ]);

    const atomId = store.writeAtom(
      { atom_type: 'fact', subject: 'Keep', predicate: 'this', object: 'data', decay_class: 'state' },
      msgIds, 1,
    );
    backdateAtom(db, atomId, BASE_DATE);

    // Evaporate
    const now = daysFromNow(BASE_DATE, 60);
    evaporate(store, { dormancyThresholdDays: 30, now });

    // Verify source records still exist
    const atom = store.getAtom(atomId);
    assert.ok(atom, 'Atom record must survive evaporation');

    const messages = store.traceToMessages(atomId);
    assert.ok(messages.length > 0, 'Message provenance must survive evaporation');

    // Verify message still exists
    const msg = store.getMessage(msgIds[0]);
    assert.ok(msg, 'Message must survive evaporation');
  });
});

// ── Rehydration Tests ─────────────────────────────────────────

describe('Rehydration', () => {
  let db: DatabaseSync;
  let store: HCEStore;

  beforeEach(() => {
    db = createTestDb();
    store = new HCEStore(db);
  });

  it('restores evaporated atom to FTS search', () => {
    const msgIds = store.ingest('s1', [
      { role: 'user', content: 'rehydrate test', timestamp: BASE_DATE },
    ]);

    const atomId = store.writeAtom(
      { atom_type: 'fact', subject: 'Rehydrate', predicate: 'this', object: 'atom', decay_class: 'state' },
      msgIds, 1,
    );
    backdateAtom(db, atomId, BASE_DATE);

    // Verify searchable
    assert.ok(store.searchAtoms('Rehydrate').length > 0, 'Should be searchable initially');

    // Evaporate
    const evapNow = daysFromNow(BASE_DATE, 60);
    evaporate(store, { dormancyThresholdDays: 30, now: evapNow });

    // Verify not searchable
    assert.equal(store.searchAtoms('Rehydrate').length, 0, 'Should not be searchable after evaporation');

    // Rehydrate
    const rehydNow = daysFromNow(BASE_DATE, 61);
    const result = rehydrate(store, atomId, rehydNow);
    assert.equal(result, true, 'Rehydration should succeed');

    // Verify searchable again
    assert.ok(store.searchAtoms('Rehydrate').length > 0, 'Should be searchable after rehydration');

    // Verify last_referenced updated
    const atom = store.getAtom(atomId);
    assert.ok(atom?.last_referenced, 'last_referenced should be set after rehydration');
  });

  it('returns false for non-existent atom', () => {
    const result = rehydrate(store, 'non-existent-id');
    assert.equal(result, false);
  });

  it('rehydrated atom survives subsequent evaporation if recently referenced', () => {
    const msgIds = store.ingest('s1', [
      { role: 'user', content: 'survive test', timestamp: BASE_DATE },
    ]);

    const atomId = store.writeAtom(
      { atom_type: 'fact', subject: 'Survive', predicate: 'the', object: 'evaporation', decay_class: 'state' },
      msgIds, 1,
    );
    backdateAtom(db, atomId, BASE_DATE);

    // Evaporate at day 60
    evaporate(store, { dormancyThresholdDays: 30, now: daysFromNow(BASE_DATE, 60) });

    // Rehydrate at day 61 (updates last_referenced)
    rehydrate(store, atomId, daysFromNow(BASE_DATE, 61));

    // Try evaporate again at day 70 (only 9 days since rehydration, < 30 day threshold)
    const result = evaporate(store, { dormancyThresholdDays: 30, now: daysFromNow(BASE_DATE, 70) });
    assert.equal(result.atomsEvaporated, 0, 'Recently rehydrated atom should survive evaporation');

    // Should still be searchable
    assert.ok(store.searchAtoms('Survive').length > 0, 'Should remain searchable');
  });
});