/**
 * HCE Core Types
 *
 * All TypeScript interfaces for the Holographic Context Engine.
 * Matches CLINE-BRIEF.md data model exactly.
 */

// ── Message types ──────────────────────────────────────────────

export type MessageRole = 'user' | 'assistant' | 'system' | 'tool';

export interface Message {
  id: string;
  session_id: string;
  role: MessageRole;
  content: string;
  timestamp: string;
  metadata_json: string | null;
  sequence: number;
}

export interface MessageInput {
  role: MessageRole;
  content: string;
  timestamp?: string;
  metadata?: Record<string, unknown>;
}

// ── Atom types ─────────────────────────────────────────────────

export type AtomType =
  | 'fact'
  | 'event'
  | 'task'
  | 'preference'
  | 'opinion'
  | 'identity'
  | 'relationship';

export type DecayClass = 'identity' | 'state' | 'temporal' | 'opinion';

export interface Atom {
  id: string;
  atom_type: AtomType;
  subject: string;
  predicate: string;
  object: string;
  confidence: number;
  decay_class: DecayClass;
  valid_at: string | null;
  last_referenced: string | null;
  created_at: string;
}

export interface AtomCreate {
  atom_type: AtomType;
  subject: string;
  predicate: string;
  object: string;
  confidence?: number;
  decay_class: DecayClass;
  valid_at?: string;
}

// ── Provenance types ───────────────────────────────────────────

export type LinkType = 'derived_from' | 'summarises' | 'contradicts';

export interface AtomLink {
  parent_level: number;
  parent_id: string;
  child_level: number;
  child_id: string;
  link_type: LinkType;
}

export interface MessageAtom {
  message_id: string;
  atom_id: string;
}

// ── Entity types ───────────────────────────────────────────────

export type EntityType = 'person' | 'project' | 'tool' | 'concept' | 'org';

export interface Entity {
  id: string;
  canonical_name: string;
  entity_type: EntityType;
  aliases_json: string | null;
  first_seen: string;
  last_seen: string;
  mention_count: number;
}

export interface EntityCreate {
  id: string;
  canonical_name: string;
  entity_type: EntityType;
  aliases?: string[];
}

// ── Knowledge Graph types ──────────────────────────────────────

export interface GraphEdge {
  id: string;
  src_entity_id: string;
  dst_entity_id: string;
  edge_type: string;
  weight: number;
  source_atom_id: string;
  created_at: string;
}

export interface GraphEdgeCreate {
  src_entity_id: string;
  dst_entity_id: string;
  edge_type: string;
  weight?: number;
  source_atom_id: string;
}

// ── Level 2–4 types ────────────────────────────────────────────

export interface L2Cluster {
  id: string;
  cluster_type: 'episode' | 'topic';
  summary: string;
  start_at: string | null;
  end_at: string | null;
  created_at: string;
}

export interface L3EntityState {
  id: string;
  entity_id: string;
  state_type: string | null;
  summary: string;
  freshness_score: number;
  last_verified_at: string;
}

export interface L4WorldModel {
  id: string;
  theme: string;
  summary: string;
  importance_score: number;
  token_cost: number;
}

// ── Embedding types ────────────────────────────────────────────

export type EmbeddingSourceType = 'atom' | 'cluster' | 'entity_state';

export interface Embedding {
  id: string;
  source_type: EmbeddingSourceType;
  source_id: string;
  vector: Buffer;
  model_version: string;
  is_active: number;
}

// ── Reduction & Context types ──────────────────────────────────

export interface ReductionRun {
  id: string;
  level_from: number;
  level_to: number;
  items_in: number;
  items_out: number;
  reconstruction_loss: number | null;
  information_density: number | null;
  created_at: string;
}

export interface ContextAssembly {
  id: string;
  query: string | null;
  temperature: number | null;
  items_included: number | null;
  items_available: number | null;
  total_tokens: number | null;
  l4_tokens: number | null;
  created_at: string;
}

// ── Search types ───────────────────────────────────────────────

export interface ScoredAtom extends Atom {
  score: number;
}

export type SearchMode = 'fulltext' | 'semantic' | 'hybrid';

export interface SearchOptions {
  mode?: SearchMode;
  limit?: number;
  threshold?: number;
}

// ── Stats ──────────────────────────────────────────────────────

export interface HCEStats {
  messages: number;
  atoms: number;
  entities: number;
  edges: number;
  clusters: number;
  entity_states: number;
  world_model_entries: number;
  dbSizeBytes: number;
}

// ── Config ─────────────────────────────────────────────────────

export interface HCEConfig {
  /** Path to SQLite database file */
  dbPath: string;
  /** Extraction model (default: 'phi4') */
  extractionModel?: string;
  /** Embedding model (default: 'nomic-embed-text') */
  embeddingModel?: string;
  /** Ollama host (default: 'http://localhost:11434') */
  ollamaHost?: string;
  /** Context assembly budget in tokens (default: 4000) */
  contextBudget?: number;
  /** Number of tail messages to always include (default: 32) */
  tailMessages?: number;
}

// ── Provenance Chain ───────────────────────────────────────────

export interface ProvenanceChain {
  atom: Atom;
  atomChain: Atom[];
  messages: Message[];
}

// ── Context Assembly types ─────────────────────────────────────

export interface AssembledContext {
  worldModel: string;
  entityStates: string[];
  graphContext: string[];
  themes: string[];
  episodes: string[];
  messageTail: string[];
  formatted: string;
  stats: {
    totalTokens: number;
    perSection: Record<string, number>;
    itemsIncluded: number;
    itemsExcluded: number;
  };
}

// ── Provenance Drill types ─────────────────────────────────────

export interface ProvenanceNode {
  level: number;
  id: string;
  type: 'world_model' | 'entity_state' | 'cluster' | 'atom' | 'message';
  summary: string;
  linkType?: string;
  children: ProvenanceNode[];
}

export interface DrillResult {
  root: ProvenanceNode;
  depth: number;
  messageCount: number;
  formatted: string;
}

// ── Decay types ────────────────────────────────────────────────

export const HALF_LIVES: Record<DecayClass, number> = {
  identity: Infinity,
  state: 14,
  temporal: 2,
  opinion: 30,
};

// ── Evaporation types ──────────────────────────────────────────

export interface EvaporationResult {
  atomsEvaporated: number;
  ftsEntriesRemoved: number;
  embeddingsDeactivated: number;
  atomsSkipped: number;
}

export interface EvaporationOptions {
  /** Days of inactivity before evaporation (default: 30) */
  dormancyThresholdDays?: number;
  /** Override "now" for testing (ISO 8601) */
  now?: string;
}

// ── Health types ───────────────────────────────────────────────

export interface HealthReport {
  overall: 'healthy' | 'degraded' | 'critical';
  reconstructionLoss: {
    mean: number;
    perLevel: Record<string, number>;
    threshold: number;
    pass: boolean;
  };
  informationDensity: {
    perLevel: Record<string, number>;
    orderingCorrect: boolean;
    pass: boolean;
  };
  holographicBound: {
    atomCount: number;
    bound: number;
    actualL4Tokens: number;
    ratio: number;
    pass: boolean;
  };
  provenance: {
    orphanAtoms: number;
    pass: boolean;
  };
  freshness: {
    meanFreshness: number;
    staleEntities: number;
  };
  distillRecommended: boolean;
}

// ── Ollama client interface (for dependency injection) ─────────

export interface OllamaClient {
  generate(prompt: string, model?: string): Promise<string>;
  embed(text: string, model?: string): Promise<number[]>;
}

// ── Distillation types ─────────────────────────────────────────

export type DistillMode = 'upper' | 'full' | 'targeted';

export interface DistillOptions {
  entities?: string[];  // for 'targeted' mode (Phase 3)
}

export interface DistillRun {
  id: string;
  mode: DistillMode;
  pre_l3_entity_count: number;
  pre_l4_entry_count: number;
  pre_l4_total_tokens: number;
  pre_information_density: number;
  post_l3_entity_count: number;
  post_l4_entry_count: number;
  post_l4_total_tokens: number;
  post_information_density: number;
  compression_ratio: number;
  density_gain: number;
  entities_merged: number;
  entities_pruned: number;
  created_at: string;
  duration_ms: number;
}
