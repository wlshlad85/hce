/**
 * AtomStore Tests
 * 
 * Unit tests for the AtomStore class.
 */

import { DatabaseSync } from 'node:sqlite';
import { AtomStore } from '../atom-store.ts';

// Setup an in-memory database for testing
let db: DatabaseSync;
let atomStore: AtomStore;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  atomStore = new AtomStore(db);
});

describe('AtomStore', () => {
  describe('writeAtom', () => {
    it('should write an L0 atom with message links', () => {
      // First create a mock message
      db.exec(`CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, content TEXT)`);
      const msgResult = db.prepare(`INSERT INTO messages (content) VALUES (?)`).run('Test message');
      const messageId = Number(msgResult.lastInsertRowid);
      
      // Write an L0 atom
      const cid = atomStore.writeAtom(
        'Test content',
        'test-source',
        0,
        { messageIds: [messageId] }
      );
      
      expect(typeof cid).toBe('string');
      expect(cid).toHaveLength(64); // SHA-256 hex length
      
      // Verify atom was stored
      const atom = db.prepare('SELECT * FROM atoms WHERE cid = ?').get(cid);
      expect(atom).toBeDefined();
      expect(atom.content).toBe('Test content');
      expect(atom.source).toBe('test-source');
      expect(atom.level).toBe(0);
    });
    
    it('should write an L1 atom with parent links', () => {
      // Create a parent atom first
      const parentCid = atomStore.writeAtom(
        'Parent content',
        'parent-source',
        0,
        { messageIds: [1] }
      );
      
      // Write an L1 atom with parent link
      const cid = atomStore.writeAtom(
        'Child content',
        'child-source',
        1,
        { parentCids: [parentCid] }
      );
      
      expect(typeof cid).toBe('string');
      expect(cid).toHaveLength(64);
      
      // Verify link was stored
      const link = db.prepare('SELECT * FROM atom_links WHERE parent_cid = ?').get(cid);
      expect(link).toBeDefined();
      expect(link.child_cid).toBe(parentCid);
    });
    
    it('should reject L0 atom without message links', () => {
      expect(() => {
        atomStore.writeAtom('Test content', 'test-source', 0, {});
      }).toThrow('Invariant I1 violation: L0 atoms MUST have at least one messageId');
    });
    
    it('should reject L1 atom without parent links', () => {
      expect(() => {
        atomStore.writeAtom('Test content', 'test-source', 1, {});
      }).toThrow('Invariant I2 violation: L1+ atoms MUST have at least one parentCid');
    });
  });
  
  describe('traceToMessages', () => {
    it('should trace from L0 atom to its source message', () => {
      // Setup: Create message and L0 atom
      db.exec(`CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, content TEXT)`);
      const msgResult = db.prepare(`INSERT INTO messages (content) VALUES (?)`).run('Source message');
      const messageId = Number(msgResult.lastInsertRowid);
      
      const cid = atomStore.writeAtom(
        'Test content',
        'test-source',
        0,
        { messageIds: [messageId] }
      );
      
      // Trace back to messages
      const messages = atomStore.traceToMessages(cid);
      
      expect(messages).toHaveLength(1);
      expect(messages[0].id).toBe(messageId);
      expect(messages[0].content).toBe('Source message');
    });
  });
  
  describe('search', () => {
    it('should find atoms matching search query', () => {
      // Setup: Create some test atoms
      db.exec(`CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, content TEXT)`);
      const msgResult = db.prepare(`INSERT INTO messages (content) VALUES (?)`).run('Test message');
      const messageId = Number(msgResult.lastInsertRowid);
      
      atomStore.writeAtom(
        'JavaScript development guide',
        'test-source',
        0,
        { messageIds: [messageId] }
      );
      
      atomStore.writeAtom(
        'TypeScript programming handbook',
        'test-source',
        0,
        { messageIds: [messageId] }
      );
      
      // Search for "JavaScript"
      const results = atomStore.search('JavaScript');
      
      expect(results).toHaveLength(1);
      expect(results[0].content).toContain('JavaScript');
      expect(results[0].score).toBeGreaterThanOrEqual(0);
      expect(results[0].score).toBeLessThanOrEqual(1);
    });
  });
});
