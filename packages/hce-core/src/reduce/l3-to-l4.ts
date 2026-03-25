/**
 * L3→L4 Reduction: World Model with Holographic Bound
 *
 * Scores entity states using additive formula with floors:
 *   score = max(recency, 0.1) + max(mention_count, 0.1) + max(importance, 0.1)
 *
 * Caps output at holographic bound:
 *   max_tokens(L4) = max(200, 50 × log₂(atom_count))
 *
 * Token cost estimate: summary.length / 4
 *
 * Deterministic. Idempotent: clears old L4 before rebuild.
 * Creates atom_links from L4 to L3.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { HCEStore } from '../store.js';
import { computeFreshness } from '../maintenance/decay.js';

/**
 * Compute the holographic bound for L4 token budget.
 */
export function holographicBound(atomCount: number): number {
  return Math.max(200, Math.floor(50 * Math.log2(Math.max(atomCount, 2))));
}

/**
 * Estimate token cost of a string (chars / 4).
 */
function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Generate a deterministic world model entry ID.
 */
function worldModelCID(theme: string, entityStateIds: string[]): string {
  const sorted = [...entityStateIds].sort();
  return createHash('sha256')
    .update(`world_model\0${theme}\0${sorted.join('\0')}`)
    .digest('hex');
}

interface ScoredState {
  id: string;
  entity_id: string;
  summary: string;
  freshness_score: number;
  theme: string;
  score: number;
  tokenCost: number;
}

/**
 * Run L3→L4 reduction: build world model from entity states, capped at holographic bound.
 */
export function reduceL3toL4(store: HCEStore): { entriesCreated: number; totalTokens: number; bound: number } {
  const atomCount = store.getAtomCount();
  const bound = holographicBound(atomCount);
  const entityStates = store.getAllEntityStates();
  const entities = store.getAllEntities();

  // Clear existing L4 (idempotent rebuild)
  store.clearWorldModel();

  if (entityStates.length === 0) {
    // Log reduction run even if nothing to do
    store.insertReductionRun(randomUUID(), 3, 4, 0, 0, null, null);
    return { entriesCreated: 0, totalTokens: 0, bound };
  }

  // Build entity lookup for mention_count
  const entityMap = new Map(entities.map(e => [e.id, e]));

  // Pre-compute atom counts for all entities to normalise importance
  const entityIds = entityStates.map(es => es.entity_id);
  const atomCounts = entityIds.map((id: string) => store.getAtomCountForEntity(id));
  const maxAtomCount = Math.max(...atomCounts, 1); // guard div-by-zero

  // Score each entity state
  const scored: ScoredState[] = entityStates.map((es, idx) => {
    const entity = entityMap.get(es.entity_id);

    // Recency: time-based freshness from last_verified_at (live, not stored constant)
    const recency = computeFreshness(es.last_verified_at);

    // Mention count: normalise to 0-1 range (cap at 50 mentions)
    const rawMentions = entity?.mention_count ?? 1;
    const mentionWeight = Math.min(rawMentions / 50, 1.0);

    // Importance: atom density — how many L1 atoms mention this entity, normalised 0-1
    // Distinct from recency; entities with more atoms are more important regardless of age
    const atomCount = atomCounts[idx];
    const importance = atomCount / maxAtomCount;

    // Additive scoring with floors (NOT multiplicative)
    const score = Math.max(recency, 0.1) + Math.max(mentionWeight, 0.1) + Math.max(importance, 0.1);

    // Theme: use entity canonical name
    const theme = entity?.canonical_name ?? es.entity_id;

    return {
      id: es.id,
      entity_id: es.entity_id,
      summary: es.summary,
      freshness_score: es.freshness_score,
      theme,
      score,
      tokenCost: estimateTokens(es.summary),
    };
  });

  // Sort by score descending (deterministic: break ties by theme name)
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.theme.localeCompare(b.theme);
  });

  // Select entries within holographic bound
  let totalTokens = 0;
  let entriesCreated = 0;
  const selectedStateIds: string[] = [];

  for (const entry of scored) {
    if (totalTokens + entry.tokenCost > bound) {
      // Try to compress: truncate summary to fit remaining budget
      const remaining = bound - totalTokens;
      if (remaining >= 10) {
        // Truncate summary to fit
        const maxChars = remaining * 4;
        const truncatedSummary = entry.summary.slice(0, maxChars);
        const truncatedTokens = estimateTokens(truncatedSummary);

        const entryId = worldModelCID(entry.theme, [entry.id]);
        store.insertWorldModel(entryId, entry.theme, truncatedSummary, entry.score, truncatedTokens);
        store.insertAtomLink(4, entryId, 3, entry.id);
        selectedStateIds.push(entry.id);

        totalTokens += truncatedTokens;
        entriesCreated++;
      }
      break;
    }

    const entryId = worldModelCID(entry.theme, [entry.id]);
    store.insertWorldModel(entryId, entry.theme, entry.summary, entry.score, entry.tokenCost);

    // Create atom_links: L4 → L3
    store.insertAtomLink(4, entryId, 3, entry.id);
    selectedStateIds.push(entry.id);

    totalTokens += entry.tokenCost;
    entriesCreated++;
  }

  // Log reduction run
  const density = entriesCreated > 0 && totalTokens > 0
    ? entities.length / totalTokens
    : null;
  store.insertReductionRun(randomUUID(), 3, 4, entityStates.length, entriesCreated, null, density);

  return { entriesCreated, totalTokens, bound };
}