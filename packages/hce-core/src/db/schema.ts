/**
 * HCE Database Schema
 *
 * All DDL statements matching CLINE-BRIEF.md exactly.
 * Schema is versioned via schema_migrations table.
 */

export const SCHEMA_VERSION = 4;

export const PRAGMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA mmap_size = 268435456;
PRAGMA cache_size = -64000;
PRAGMA foreign_keys = ON;
`;

export const SCHEMA_SQL = `
-- L0: Raw messages (IMMUTABLE — never modify or delete)
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('user','assistant','system','tool')),
  content TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  metadata_json TEXT,
  sequence INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_session_seq
  ON messages(session_id, sequence);
CREATE INDEX IF NOT EXISTS idx_messages_session_id
  ON messages(session_id);
CREATE INDEX IF NOT EXISTS idx_messages_timestamp
  ON messages(timestamp);

-- L1: Extracted atoms
CREATE TABLE IF NOT EXISTS atoms (
  id TEXT PRIMARY KEY,
  atom_type TEXT NOT NULL CHECK(atom_type IN ('fact','event','task','preference','opinion','identity','relationship')),
  subject TEXT NOT NULL,
  predicate TEXT NOT NULL,
  object TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 1.0,
  decay_class TEXT NOT NULL CHECK(decay_class IN ('identity','state','temporal','opinion')),
  valid_at TEXT,
  last_referenced TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_atoms_type ON atoms(atom_type);
CREATE INDEX IF NOT EXISTS idx_atoms_decay ON atoms(decay_class);
CREATE INDEX IF NOT EXISTS idx_atoms_created ON atoms(created_at);

-- JUNCTION TABLE: atoms <-> messages (many-to-many)
CREATE TABLE IF NOT EXISTS message_atoms (
  message_id TEXT NOT NULL REFERENCES messages(id),
  atom_id TEXT NOT NULL REFERENCES atoms(id),
  PRIMARY KEY (message_id, atom_id)
);
CREATE INDEX IF NOT EXISTS idx_message_atoms_atom ON message_atoms(atom_id);

-- Cross-level provenance links
CREATE TABLE IF NOT EXISTS atom_links (
  parent_level INTEGER NOT NULL,
  parent_id TEXT NOT NULL,
  child_level INTEGER NOT NULL,
  child_id TEXT NOT NULL,
  link_type TEXT NOT NULL DEFAULT 'derived_from',
  PRIMARY KEY (parent_id, child_id)
);
CREATE INDEX IF NOT EXISTS idx_atom_links_child ON atom_links(child_id);

-- Knowledge graph: entities
CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY,
  canonical_name TEXT NOT NULL,
  entity_type TEXT NOT NULL CHECK(entity_type IN ('person','project','tool','concept','org')),
  aliases_json TEXT,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  mention_count INTEGER DEFAULT 1
);

-- Knowledge graph: edges (EVERY edge must reference a source atom)
CREATE TABLE IF NOT EXISTS graph_edges (
  id TEXT PRIMARY KEY,
  src_entity_id TEXT NOT NULL REFERENCES entities(id),
  dst_entity_id TEXT NOT NULL REFERENCES entities(id),
  edge_type TEXT NOT NULL,
  weight REAL DEFAULT 1.0,
  source_atom_id TEXT NOT NULL REFERENCES atoms(id),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_graph_edges_src ON graph_edges(src_entity_id);
CREATE INDEX IF NOT EXISTS idx_graph_edges_dst ON graph_edges(dst_entity_id);
CREATE INDEX IF NOT EXISTS idx_graph_edges_atom ON graph_edges(source_atom_id);

-- L2: Topic/episode clusters
CREATE TABLE IF NOT EXISTS l2_clusters (
  id TEXT PRIMARY KEY,
  cluster_type TEXT NOT NULL CHECK(cluster_type IN ('episode','topic')),
  summary TEXT NOT NULL,
  start_at TEXT,
  end_at TEXT,
  created_at TEXT NOT NULL
);

-- L3: Entity states
CREATE TABLE IF NOT EXISTS l3_entity_states (
  id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL REFERENCES entities(id),
  state_type TEXT,
  summary TEXT NOT NULL,
  freshness_score REAL DEFAULT 1.0,
  last_verified_at TEXT NOT NULL
);

-- L4: World model
CREATE TABLE IF NOT EXISTS l4_world_model (
  id TEXT PRIMARY KEY,
  theme TEXT NOT NULL,
  summary TEXT NOT NULL,
  importance_score REAL DEFAULT 1.0,
  token_cost INTEGER NOT NULL
);

-- Embeddings (with model version for migration)
CREATE TABLE IF NOT EXISTS embeddings (
  id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL CHECK(source_type IN ('atom','cluster','entity_state')),
  source_id TEXT NOT NULL,
  vector BLOB NOT NULL,
  model_version TEXT NOT NULL,
  is_active INTEGER DEFAULT 1
);

-- Reduction quality tracking
CREATE TABLE IF NOT EXISTS reduction_runs (
  id TEXT PRIMARY KEY,
  level_from INTEGER NOT NULL,
  level_to INTEGER NOT NULL,
  items_in INTEGER NOT NULL,
  items_out INTEGER NOT NULL,
  reconstruction_loss REAL,
  information_density REAL,
  created_at TEXT NOT NULL
);

-- Context assembly logging
CREATE TABLE IF NOT EXISTS context_assemblies (
  id TEXT PRIMARY KEY,
  query TEXT,
  temperature REAL,
  items_included INTEGER,
  items_available INTEGER,
  total_tokens INTEGER,
  l4_tokens INTEGER,
  created_at TEXT NOT NULL
);

-- Sessions (RFC-013)
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  name TEXT,
  created_at TEXT NOT NULL,
  last_active_at TEXT NOT NULL,
  message_count INTEGER DEFAULT 0,
  metadata_json TEXT,
  is_active INTEGER DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_sessions_last_active ON sessions(last_active_at);
CREATE INDEX IF NOT EXISTS idx_sessions_active ON sessions(is_active);

-- Schema Migrations
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Distillation run tracking (RFC-010)
CREATE TABLE IF NOT EXISTS distill_runs (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  pre_l3_entity_count INTEGER NOT NULL,
  pre_l4_entry_count INTEGER NOT NULL,
  pre_l4_total_tokens INTEGER NOT NULL,
  pre_information_density REAL NOT NULL,
  post_l3_entity_count INTEGER NOT NULL,
  post_l4_entry_count INTEGER NOT NULL,
  post_l4_total_tokens INTEGER NOT NULL,
  post_information_density REAL NOT NULL,
  compression_ratio REAL NOT NULL,
  density_gain REAL NOT NULL,
  entities_merged INTEGER NOT NULL DEFAULT 0,
  entities_pruned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL
);

-- FTS5 indexes
CREATE VIRTUAL TABLE IF NOT EXISTS fts_messages USING fts5(content, tokenize='porter');
CREATE VIRTUAL TABLE IF NOT EXISTS fts_atoms USING fts5(subject, predicate, object, tokenize='porter');
CREATE VIRTUAL TABLE IF NOT EXISTS fts_clusters USING fts5(summary, tokenize='porter');
`;