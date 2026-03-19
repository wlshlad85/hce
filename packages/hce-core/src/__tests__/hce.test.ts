/**
 * HCE Test Suite — node:test format
 *
 * Tests:
 *   1. Message ingestion: insert, round-trip, FTS5, monotonic sequence
 *   2. Atom CRUD: CID generation, message_atoms links, FTS, deduplication
 *   3. Entity resolution: alias resolution, graph edges, source_atom_id enforcement
 *   4. Provenance integrity
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { HCEStore, atomCID } from '../store.ts';
import { EntityResolver, normaliseEntityId } from '../extract/entity-resolver.ts';
import { SCHEMA_SQL } from '../db/schema.ts';
import type { Atom, AtomCreate, MessageInput } from '../types.ts';

// ── Test Helpers ──────────────────────────────────────────────

function createTestDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SCHEMA_SQL);
  return db;
}

function createTestStore(): HCEStore {
  return new HCEStore(createTestDb());
}

// ── Message Ingestion Tests ───────────────────────────────────

describe('Message Ingestion', () => {
  let store: HCEStore;

  beforeEach(() => {
    store = createTestStore();
  });

  it('should insert messages and return IDs', () => {
    const ids = store.ingest('session-1', [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi there!' },
    ]);

    assert.equal(ids.length, 2);
    assert.ok(ids[0].length > 0);
    assert.ok(ids[1].length > 0);
    assert.notEqual(ids[0], ids[1]);
  });

  it('should round-trip messages correctly', () => {
    const input: MessageInput[] = [
      { role: 'user', content: 'Test message', timestamp: '2026-03-19T12:00:00.000Z' },
    ];
    const ids = store.ingest('session-1', input);
    const msg = store.getMessage(ids[0]);

    assert.ok(msg);
    assert.equal(msg.role, 'user');
    assert.equal(msg.content, 'Test message');
    assert.equal(msg.session_id, 'session-1');
    assert.equal(msg.timestamp, '2026-03-19T12:00:00.000Z');
    assert.equal(msg.sequence, 1);
  });

  it('should assign monotonic sequence numbers within a session', () => {
    // First batch
    store.ingest('session-1', [
      { role: 'user', content: 'First' },
      { role: 'assistant', content: 'Second' },
    ]);

    // Second batch — sequence should continue
    store.ingest('session-1', [
      { role: 'user', content: 'Third' },
    ]);

    const messages = store.getSessionMessages('session-1');
    assert.equal(messages.length, 3);
    assert.equal(messages[0].sequence, 1);
    assert.equal(messages[1].sequence, 2);
    assert.equal(messages[2].sequence, 3);

    // Verify monotonicity
    for (let i = 1; i < messages.length; i++) {
      assert.ok(messages[i].sequence > messages[i - 1].sequence,
        `Sequence ${messages[i].sequence} should be > ${messages[i - 1].sequence}`);
    }
  });

  it('should keep separate sequence counters per session', () => {
    store.ingest('session-A', [{ role: 'user', content: 'A1' }]);
    store.ingest('session-B', [{ role: 'user', content: 'B1' }]);
    store.ingest('session-A', [{ role: 'user', content: 'A2' }]);

    const msgsA = store.getSessionMessages('session-A');
    const msgsB = store.getSessionMessages('session-B');

    assert.equal(msgsA.length, 2);
    assert.equal(msgsA[0].sequence, 1);
    assert.equal(msgsA[1].sequence, 2);

    assert.equal(msgsB.length, 1);
    assert.equal(msgsB[0].sequence, 1);
  });

  it('should insert 100 messages and verify round-trip', () => {
    const inputs: MessageInput[] = [];
    for (let i = 0; i < 100; i++) {
      inputs.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `Message ${i}` });
    }

    const ids = store.ingest('session-bulk', inputs);
    assert.equal(ids.length, 100);

    const messages = store.getSessionMessages('session-bulk');
    assert.equal(messages.length, 100);

    // Verify all messages round-trip correctly
    for (let i = 0; i < 100; i++) {
      assert.equal(messages[i].content, `Message ${i}`);
      assert.equal(messages[i].sequence, i + 1);
    }
  });

  it('should populate FTS5 and find messages via search', () => {
    store.ingest('session-1', [
      { role: 'user', content: 'TypeScript is great for building APIs' },
      { role: 'assistant', content: 'I agree, especially with Node.js' },
      { role: 'user', content: 'What about Python for machine learning?' },
    ]);

    const results = store.searchMessages('TypeScript');
    assert.ok(results.length >= 1);
    assert.ok(results[0].content.includes('TypeScript'));
  });

  it('should store metadata as JSON', () => {
    const ids = store.ingest('session-1', [
      { role: 'user', content: 'Hello', metadata: { tool: 'test', priority: 1 } },
    ]);
    const msg = store.getMessage(ids[0]);

    assert.ok(msg);
    assert.ok(msg.metadata_json);
    const parsed = JSON.parse(msg.metadata_json);
    assert.equal(parsed.tool, 'test');
    assert.equal(parsed.priority, 1);
  });

  it('should return tail messages in correct order', () => {
    const inputs: MessageInput[] = [];
    for (let i = 0; i < 10; i++) {
      inputs.push({ role: 'user', content: `Message ${i}` });
    }
    store.ingest('session-1', inputs);

    const tail = store.getTailMessages('session-1', 3);
    assert.equal(tail.length, 3);
    assert.equal(tail[0].content, 'Message 7');
    assert.equal(tail[1].content, 'Message 8');
    assert.equal(tail[2].content, 'Message 9');
  });
});

// ── Atom CRUD Tests ───────────────────────────────────────────

describe('Atom CRUD', () => {
  let store: HCEStore;

  beforeEach(() => {
    store = createTestStore();
  });

  it('should compute content-addressed IDs correctly', () => {
    const id1 = atomCID('VidSpec', 'status is', 'pre-deploy', 1);
    const id2 = atomCID('VidSpec', 'status is', 'pre-deploy', 1);
    const id3 = atomCID('VidSpec', 'status is', 'deployed', 1);

    assert.equal(id1, id2, 'Same inputs should produce same CID');
    assert.notEqual(id1, id3, 'Different inputs should produce different CID');
    assert.equal(id1.length, 64, 'SHA-256 hex should be 64 chars');
  });

  it('should write an atom with message links', () => {
    const msgIds = store.ingest('session-1', [
      { role: 'user', content: 'VidSpec is in pre-deploy status' },
    ]);

    const atomId = store.writeAtom(
      { atom_type: 'fact', subject: 'VidSpec', predicate: 'status is', object: 'pre-deploy', decay_class: 'state' },
      msgIds,
    );

    assert.equal(atomId.length, 64);

    const atom = store.getAtom(atomId);
    assert.ok(atom);
    assert.equal(atom.subject, 'VidSpec');
    assert.equal(atom.predicate, 'status is');
    assert.equal(atom.object, 'pre-deploy');
    assert.equal(atom.atom_type, 'fact');
    assert.equal(atom.decay_class, 'state');
    assert.equal(atom.confidence, 1.0);
  });

  it('should create message_atoms junction records', () => {
    const msgIds = store.ingest('session-1', [
      { role: 'user', content: 'First message' },
      { role: 'user', content: 'Second message' },
    ]);

    const atomId = store.writeAtom(
      { atom_type: 'fact', subject: 'Test', predicate: 'spans', object: 'two messages', decay_class: 'state' },
      msgIds,
    );

    // Verify atom is linked to both messages
    const atomsForMsg1 = store.getAtomsForMessage(msgIds[0]);
    const atomsForMsg2 = store.getAtomsForMessage(msgIds[1]);

    assert.equal(atomsForMsg1.length, 1);
    assert.equal(atomsForMsg2.length, 1);
    assert.equal(atomsForMsg1[0].id, atomId);
    assert.equal(atomsForMsg2[0].id, atomId);
  });

  it('should deduplicate atoms with same content (same CID)', () => {
    const msgIds1 = store.ingest('session-1', [{ role: 'user', content: 'First' }]);
    const msgIds2 = store.ingest('session-1', [{ role: 'user', content: 'Second' }]);

    const atom: AtomCreate = {
      atom_type: 'fact', subject: 'X', predicate: 'is', object: 'Y', decay_class: 'identity',
    };

    const id1 = store.writeAtom(atom, msgIds1);
    const id2 = store.writeAtom(atom, msgIds2);

    assert.equal(id1, id2, 'Same content should produce same CID');

    // But it should be linked to both messages now
    const msgs = store.traceToMessages(id1);
    assert.equal(msgs.length, 2, 'Deduped atom should link to both source messages');
  });

  it('should populate FTS5 for atoms and find via search', () => {
    const msgIds = store.ingest('session-1', [{ role: 'user', content: 'Test' }]);

    store.writeAtom(
      { atom_type: 'fact', subject: 'TypeScript', predicate: 'is used for', object: 'building APIs', decay_class: 'state' },
      msgIds,
    );
    store.writeAtom(
      { atom_type: 'fact', subject: 'Python', predicate: 'is used for', object: 'machine learning', decay_class: 'state' },
      msgIds,
    );

    const results = store.searchAtoms('TypeScript');
    assert.ok(results.length >= 1);
    assert.equal(results[0].subject, 'TypeScript');
    assert.ok(results[0].score > 0);
    assert.ok(results[0].score <= 1);
  });
});

// ── Provenance Tests ──────────────────────────────────────────

describe('Provenance', () => {
  let store: HCEStore;

  beforeEach(() => {
    store = createTestStore();
  });

  it('should trace atom to source messages', () => {
    const msgIds = store.ingest('session-1', [
      { role: 'user', content: 'Rich is building HCE' },
    ]);

    const atomId = store.writeAtom(
      { atom_type: 'fact', subject: 'Rich', predicate: 'is building', object: 'HCE', decay_class: 'state' },
      msgIds,
    );

    const sourceMessages = store.traceToMessages(atomId);
    assert.equal(sourceMessages.length, 1);
    assert.equal(sourceMessages[0].content, 'Rich is building HCE');
  });

  it('should report 0 orphan atoms when all have provenance', () => {
    const msgIds = store.ingest('session-1', [{ role: 'user', content: 'Test' }]);
    store.writeAtom(
      { atom_type: 'fact', subject: 'A', predicate: 'is', object: 'B', decay_class: 'state' },
      msgIds,
    );

    assert.equal(store.checkProvenanceIntegrity(), 0);
  });
});

// ── Entity Tests ──────────────────────────────────────────────

describe('Entities', () => {
  let store: HCEStore;

  beforeEach(() => {
    store = createTestStore();
  });

  it('should create and retrieve an entity', () => {
    store.upsertEntity({
      id: 'richard-wing',
      canonical_name: 'Richard Wing',
      entity_type: 'person',
      aliases: ['Rich', 'Richard'],
    });

    const entity = store.getEntity('richard-wing');
    assert.ok(entity);
    assert.equal(entity.canonical_name, 'Richard Wing');
    assert.equal(entity.entity_type, 'person');
    assert.equal(entity.mention_count, 1);
    assert.ok(entity.aliases_json);
    const aliases = JSON.parse(entity.aliases_json);
    assert.ok(aliases.includes('Rich'));
    assert.ok(aliases.includes('Richard'));
  });

  it('should find entity by alias', () => {
    store.upsertEntity({
      id: 'richard-wing',
      canonical_name: 'Richard Wing',
      entity_type: 'person',
      aliases: ['Rich', 'Richard'],
    });

    const found = store.findEntityByName('Rich');
    assert.ok(found);
    assert.equal(found.id, 'richard-wing');
  });

  it('should find entity by canonical name (case-insensitive)', () => {
    store.upsertEntity({
      id: 'hce',
      canonical_name: 'HCE',
      entity_type: 'project',
    });

    const found = store.findEntityByName('hce');
    assert.ok(found);
    assert.equal(found.id, 'hce');
  });

  it('should increment mention_count on upsert', () => {
    store.upsertEntity({
      id: 'hce',
      canonical_name: 'HCE',
      entity_type: 'project',
    });
    store.upsertEntity({
      id: 'hce',
      canonical_name: 'HCE',
      entity_type: 'project',
    });

    const entity = store.getEntity('hce');
    assert.ok(entity);
    assert.equal(entity.mention_count, 2);
  });

  it('should merge aliases on upsert', () => {
    store.upsertEntity({
      id: 'richard-wing',
      canonical_name: 'Richard Wing',
      entity_type: 'person',
      aliases: ['Rich'],
    });
    store.upsertEntity({
      id: 'richard-wing',
      canonical_name: 'Richard Wing',
      entity_type: 'person',
      aliases: ['Richard', 'Rich'],  // Rich already exists, should not duplicate
    });

    const entity = store.getEntity('richard-wing');
    assert.ok(entity?.aliases_json);
    const aliases: string[] = JSON.parse(entity.aliases_json);
    assert.equal(aliases.length, 2);  // Rich + Richard, no duplicates
    assert.ok(aliases.includes('Rich'));
    assert.ok(aliases.includes('Richard'));
  });
});

// ── Graph Edge Tests ──────────────────────────────────────────

describe('Graph Edges', () => {
  let store: HCEStore;

  beforeEach(() => {
    store = createTestStore();
  });

  it('should create a graph edge with source_atom_id', () => {
    // Setup: create entities and an atom
    store.upsertEntity({ id: 'rich', canonical_name: 'Rich', entity_type: 'person' });
    store.upsertEntity({ id: 'hce', canonical_name: 'HCE', entity_type: 'project' });

    const msgIds = store.ingest('s1', [{ role: 'user', content: 'Rich works on HCE' }]);
    const atomId = store.writeAtom(
      { atom_type: 'relationship', subject: 'Rich', predicate: 'works on', object: 'HCE', decay_class: 'state' },
      msgIds,
    );

    const edgeId = store.createEdge({
      src_entity_id: 'rich',
      dst_entity_id: 'hce',
      edge_type: 'works_on',
      source_atom_id: atomId,
    });

    const edges = store.getEdgesForEntity('rich');
    assert.equal(edges.length, 1);
    assert.equal(edges[0].src_entity_id, 'rich');
    assert.equal(edges[0].dst_entity_id, 'hce');
    assert.equal(edges[0].edge_type, 'works_on');
    assert.equal(edges[0].source_atom_id, atomId);
  });

  it('should deduplicate edges from same evidence', () => {
    store.upsertEntity({ id: 'rich', canonical_name: 'Rich', entity_type: 'person' });
    store.upsertEntity({ id: 'hce', canonical_name: 'HCE', entity_type: 'project' });

    const msgIds = store.ingest('s1', [{ role: 'user', content: 'Test' }]);
    const atomId = store.writeAtom(
      { atom_type: 'relationship', subject: 'Rich', predicate: 'works on', object: 'HCE', decay_class: 'state' },
      msgIds,
    );

    const id1 = store.createEdge({
      src_entity_id: 'rich', dst_entity_id: 'hce', edge_type: 'works_on', source_atom_id: atomId,
    });
    const id2 = store.createEdge({
      src_entity_id: 'rich', dst_entity_id: 'hce', edge_type: 'works_on', source_atom_id: atomId,
    });

    assert.equal(id1, id2, 'Same evidence should return same edge ID');

    const edges = store.getEdgesForEntity('rich');
    assert.equal(edges.length, 1, 'Should not create duplicate edges');
  });

  it('should allow different edges from different evidence', () => {
    store.upsertEntity({ id: 'rich', canonical_name: 'Rich', entity_type: 'person' });
    store.upsertEntity({ id: 'hce', canonical_name: 'HCE', entity_type: 'project' });

    const msgIds1 = store.ingest('s1', [{ role: 'user', content: 'Evidence 1' }]);
    const msgIds2 = store.ingest('s1', [{ role: 'user', content: 'Evidence 2' }]);

    const atom1 = store.writeAtom(
      { atom_type: 'relationship', subject: 'Rich', predicate: 'works on', object: 'HCE', decay_class: 'state' },
      msgIds1,
    );
    const atom2 = store.writeAtom(
      { atom_type: 'relationship', subject: 'Rich', predicate: 'created', object: 'HCE', decay_class: 'identity' },
      msgIds2,
    );

    store.createEdge({
      src_entity_id: 'rich', dst_entity_id: 'hce', edge_type: 'works_on', source_atom_id: atom1,
    });
    store.createEdge({
      src_entity_id: 'rich', dst_entity_id: 'hce', edge_type: 'owns', source_atom_id: atom2,
    });

    const edges = store.getEdgesForEntity('rich');
    assert.equal(edges.length, 2, 'Different evidence should create different edges');
  });
});

// ── Entity Resolver Tests ─────────────────────────────────────

describe('Entity Resolver', () => {
  let store: HCEStore;
  let resolver: EntityResolver;

  beforeEach(() => {
    store = createTestStore();
    resolver = new EntityResolver(store); // No Ollama — heuristic mode
  });

  it('should normalise entity IDs correctly', () => {
    assert.equal(normaliseEntityId('Richard Wing'), 'richard-wing');
    assert.equal(normaliseEntityId('HCE'), 'hce');
    assert.equal(normaliseEntityId('  SQLite  '), 'sqlite');
    assert.equal(normaliseEntityId('Node.js'), 'node-js');
  });

  it('should resolve entities from relationship atoms', async () => {
    // Setup: create some messages and atoms
    const msgIds = store.ingest('s1', [{ role: 'user', content: 'Rich works on HCE' }]);

    const atomId = store.writeAtom(
      {
        atom_type: 'relationship',
        subject: 'Richard Wing',
        predicate: 'works on',
        object: 'HCE',
        decay_class: 'state',
        confidence: 0.9,
      },
      msgIds,
    );

    const atom = store.getAtom(atomId)!;
    const result = await resolver.resolveFromAtoms([atom]);

    // Should have created two entities
    assert.ok(result.entities.length >= 2);

    // Should have created one edge
    assert.equal(result.edges.length, 1);

    // Verify the edge has correct source_atom_id
    const edges = store.getEdgesForEntity('richard-wing');
    assert.ok(edges.length >= 1);
    assert.equal(edges[0].source_atom_id, atomId);
  });

  it('should resolve existing entities via alias', async () => {
    // Pre-create entity with alias
    store.upsertEntity({
      id: 'richard-wing',
      canonical_name: 'Richard Wing',
      entity_type: 'person',
      aliases: ['Rich', 'Richard'],
    });

    const msgIds = store.ingest('s1', [{ role: 'user', content: 'Rich likes TypeScript' }]);
    const atomId = store.writeAtom(
      {
        atom_type: 'fact',
        subject: 'Rich',
        predicate: 'likes',
        object: 'TypeScript',
        decay_class: 'opinion',
      },
      msgIds,
    );

    const atom = store.getAtom(atomId)!;
    const result = await resolver.resolveFromAtoms([atom]);

    // Should have found existing entity via alias
    const richEntity = result.entities.find(e => e.entityId === 'richard-wing');
    assert.ok(richEntity, 'Should resolve "Rich" to existing entity "richard-wing"');
    assert.equal(richEntity.isNew, false, 'Should be marked as existing');
  });

  it('should not create edges for non-relationship atoms', async () => {
    const msgIds = store.ingest('s1', [{ role: 'user', content: 'Test' }]);
    const atomId = store.writeAtom(
      {
        atom_type: 'fact',
        subject: 'VidSpec',
        predicate: 'status is',
        object: 'pre-deploy',
        decay_class: 'state',
      },
      msgIds,
    );

    const atom = store.getAtom(atomId)!;
    const result = await resolver.resolveFromAtoms([atom]);

    assert.equal(result.edges.length, 0, 'Non-relationship atoms should not create edges');
  });

  it('should skip stop words as entities', async () => {
    const msgIds = store.ingest('s1', [{ role: 'user', content: 'Test' }]);
    const atomId = store.writeAtom(
      {
        atom_type: 'fact',
        subject: 'the',
        predicate: 'is',
        object: 'a',
        decay_class: 'state',
      },
      msgIds,
    );

    const atom = store.getAtom(atomId)!;
    const result = await resolver.resolveFromAtoms([atom]);

    assert.equal(result.entities.length, 0, 'Stop words should not become entities');
  });

  it('should use mock Ollama for classification', async () => {
    // Mock Ollama client
    const mockOllama = {
      generate: async (_prompt: string) => 'person',
      embed: async (_text: string) => [0.1, 0.2, 0.3],
    };

    const resolverWithOllama = new EntityResolver(store, mockOllama);

    const msgIds = store.ingest('s1', [{ role: 'user', content: 'Test' }]);
    const atomId = store.writeAtom(
      {
        atom_type: 'relationship',
        subject: 'Alice',
        predicate: 'works on',
        object: 'ProjectX',
        decay_class: 'state',
      },
      msgIds,
    );

    const atom = store.getAtom(atomId)!;
    const result = await resolverWithOllama.resolveFromAtoms([atom]);

    // Alice should be classified as person by mock Ollama
    const alice = result.entities.find(e => e.canonicalName === 'Alice');
    assert.ok(alice);
    assert.equal(alice.entityType, 'person');
  });
});

// ── Stats Tests ───────────────────────────────────────────────

describe('Stats', () => {
  it('should return correct counts', () => {
    const store = createTestStore();

    const msgIds = store.ingest('s1', [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi' },
    ]);

    store.writeAtom(
      { atom_type: 'fact', subject: 'A', predicate: 'is', object: 'B', decay_class: 'state' },
      msgIds,
    );

    const stats = store.stats();
    assert.equal(stats.messages, 2);
    assert.equal(stats.atoms, 1);
    assert.equal(stats.entities, 0);
    assert.equal(stats.edges, 0);
    assert.ok(stats.dbSizeBytes > 0);
  });
});