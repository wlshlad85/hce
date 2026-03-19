/**
 * Entity Resolver — Extract entities from atoms, resolve aliases, create graph edges.
 *
 * Fast path: pattern match against known entities in DB.
 * Slow path: use Ollama to classify unrecognised entities.
 * Every graph edge MUST have source_atom_id — no orphan edges (I1 enforcement).
 */

import { randomUUID } from 'node:crypto';
import type { HCEStore } from '../store.ts';
import type {
  Atom,
  EntityCreate,
  EntityType,
  GraphEdgeCreate,
  OllamaClient,
} from '../types.ts';

// ── Types ──────────────────────────────────────────────────────

export interface ResolvedEntity {
  entityId: string;
  canonicalName: string;
  entityType: EntityType;
  isNew: boolean;
}

export interface ExtractedRelationship {
  srcEntityId: string;
  dstEntityId: string;
  edgeType: string;
  sourceAtomId: string;
}

export interface EntityResolutionResult {
  entities: ResolvedEntity[];
  edges: string[];  // edge IDs created
}

// ── Normalisation helpers ──────────────────────────────────────

/**
 * Normalise a name to a slug-style entity ID.
 * "Richard Wing" → "richard-wing"
 */
export function normaliseEntityId(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

// ── Entity Resolver ────────────────────────────────────────────

export class EntityResolver {
  private readonly store: HCEStore;
  private readonly ollama?: OllamaClient;

  constructor(store: HCEStore, ollama?: OllamaClient) {
    this.store = store;
    this.ollama = ollama;
  }

  /**
   * Process a batch of newly extracted L1 atoms for entity mentions.
   * 1. Extract entity names from atom subjects and objects.
   * 2. Fast path: match against known entities in DB.
   * 3. Slow path: use Ollama to classify unknowns (if client provided).
   * 4. Create/update entities with alias resolution.
   * 5. Create graph edges with source_atom_id.
   */
  async resolveFromAtoms(atoms: Atom[]): Promise<EntityResolutionResult> {
    const resolvedEntities: ResolvedEntity[] = [];
    const createdEdgeIds: string[] = [];

    for (const atom of atoms) {
      // Extract entity mentions from subject and object
      const subjectEntity = await this.resolveEntity(atom.subject, atom);
      const objectEntity = await this.resolveEntity(atom.object, atom);

      if (subjectEntity) resolvedEntities.push(subjectEntity);
      if (objectEntity) resolvedEntities.push(objectEntity);

      // If atom_type is 'relationship' and we have both entities, create an edge
      if (atom.atom_type === 'relationship' && subjectEntity && objectEntity) {
        const edgeId = this.store.createEdge({
          src_entity_id: subjectEntity.entityId,
          dst_entity_id: objectEntity.entityId,
          edge_type: this.predicateToEdgeType(atom.predicate),
          weight: atom.confidence,
          source_atom_id: atom.id,
        });
        createdEdgeIds.push(edgeId);
      }
    }

    // Deduplicate resolved entities by ID
    const uniqueEntities = new Map<string, ResolvedEntity>();
    for (const e of resolvedEntities) {
      if (!uniqueEntities.has(e.entityId)) {
        uniqueEntities.set(e.entityId, e);
      }
    }

    return {
      entities: Array.from(uniqueEntities.values()),
      edges: createdEdgeIds,
    };
  }

  /**
   * Resolve a single entity name.
   * Fast path: check DB for existing entity by canonical name or alias.
   * Slow path: classify via Ollama if unknown and client is available.
   */
  private async resolveEntity(name: string, sourceAtom: Atom): Promise<ResolvedEntity | null> {
    if (!name || name.length < 2) return null;

    // Skip common non-entity words
    if (this.isStopWord(name)) return null;

    const normalised = name.trim();
    const entityId = normaliseEntityId(normalised);

    if (!entityId) return null;

    // Fast path: check existing entities
    const existing = this.store.findEntityByName(normalised);
    if (existing) {
      // Update mention_count and last_seen via upsert
      this.store.upsertEntity({
        id: existing.id,
        canonical_name: existing.canonical_name,
        entity_type: existing.entity_type as EntityType,
        aliases: [normalised],
      });
      return {
        entityId: existing.id,
        canonicalName: existing.canonical_name,
        entityType: existing.entity_type as EntityType,
        isNew: false,
      };
    }

    // Slow path: classify via Ollama
    let entityType: EntityType = 'concept'; // default
    if (this.ollama) {
      try {
        entityType = await this.classifyEntity(normalised);
      } catch {
        // Fall back to heuristic classification
        entityType = this.heuristicEntityType(normalised, sourceAtom);
      }
    } else {
      entityType = this.heuristicEntityType(normalised, sourceAtom);
    }

    // Create new entity
    this.store.upsertEntity({
      id: entityId,
      canonical_name: normalised,
      entity_type: entityType,
      aliases: [normalised],
    });

    return {
      entityId,
      canonicalName: normalised,
      entityType,
      isNew: true,
    };
  }

  /**
   * Use Ollama to classify an entity.
   */
  private async classifyEntity(name: string): Promise<EntityType> {
    if (!this.ollama) return 'concept';

    const prompt = `Classify the following entity into exactly one of these types: person, project, tool, concept, org.

Entity: "${name}"

Respond with ONLY the type, nothing else.`;

    const response = await this.ollama.generate(prompt);
    const type = response.trim().toLowerCase() as EntityType;

    const validTypes: EntityType[] = ['person', 'project', 'tool', 'concept', 'org'];
    return validTypes.includes(type) ? type : 'concept';
  }

  /**
   * Heuristic classification when Ollama is unavailable.
   */
  private heuristicEntityType(name: string, atom: Atom): EntityType {
    // Check atom_type for hints
    if (atom.atom_type === 'identity') return 'person';

    // Capitalised multi-word names are likely proper nouns (person or project)
    const words = name.split(/\s+/);
    if (words.length >= 2 && words.every(w => w[0] === w[0].toUpperCase())) {
      return 'person';
    }

    // Single capitalised word with common tool suffixes
    const toolSuffixes = ['js', 'ts', 'db', 'sql', 'api', 'cli', 'sdk'];
    const lower = name.toLowerCase();
    if (toolSuffixes.some(s => lower.endsWith(s))) return 'tool';

    return 'concept';
  }

  /**
   * Convert a predicate string to a graph edge type.
   */
  private predicateToEdgeType(predicate: string): string {
    const lower = predicate.toLowerCase().trim();

    if (lower.includes('works on') || lower.includes('working on')) return 'works_on';
    if (lower.includes('owns') || lower.includes('created')) return 'owns';
    if (lower.includes('depends on') || lower.includes('requires')) return 'depends_on';
    if (lower.includes('related to') || lower.includes('similar')) return 'related_to';
    if (lower.includes('uses') || lower.includes('using')) return 'uses';
    if (lower.includes('is a') || lower.includes('is an')) return 'is_a';

    return 'related_to';
  }

  /**
   * Check if a name is a common stop word that shouldn't be an entity.
   */
  private isStopWord(name: string): boolean {
    const stopWords = new Set([
      'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
      'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could',
      'should', 'may', 'might', 'shall', 'can', 'need', 'dare', 'ought',
      'used', 'to', 'of', 'in', 'for', 'on', 'with', 'at', 'by', 'from',
      'as', 'into', 'through', 'during', 'before', 'after', 'above', 'below',
      'between', 'out', 'off', 'over', 'under', 'again', 'further', 'then',
      'once', 'here', 'there', 'when', 'where', 'why', 'how', 'all', 'each',
      'every', 'both', 'few', 'more', 'most', 'other', 'some', 'such', 'no',
      'not', 'only', 'own', 'same', 'so', 'than', 'too', 'very', 'just',
      'because', 'but', 'and', 'or', 'if', 'while', 'although', 'this',
      'that', 'these', 'those', 'it', 'its', 'he', 'she', 'they', 'them',
      'his', 'her', 'their', 'our', 'my', 'your', 'true', 'false', 'yes',
      'no', 'none', 'null', 'undefined', 'unknown',
    ]);
    return stopWords.has(name.toLowerCase().trim());
  }
}