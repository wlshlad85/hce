/**
 * L2→L3 Reduction: Entity State Synthesis
 *
 * For each entity, aggregates all L2 clusters that reference it,
 * synthesises the current state (deterministic, latest claims, decay-aware),
 * and creates atom_links from L3 to L2.
 *
 * ID: SHA-256("entity_state" + entity_id + sorted_cluster_ids)
 */

import { createHash, randomUUID } from 'node:crypto';
import type { HCEStore } from '../store.js';
import { computeFreshness } from '../maintenance/decay.js';

/**
 * Generate a deterministic entity state ID.
 */
function entityStateCID(entityId: string, clusterIds: string[]): string {
  const sorted = [...clusterIds].sort();
  return createHash('sha256')
    .update('entity_state\0' + entityId + '\0' + sorted.join('\0'))
    .digest('hex');
}

/**
 * Run L2→L3 reduction: synthesise per-entity states from clusters.
 */
export function reduceL2toL3(store: HCEStore): { statesCreated: number; entitiesProcessed: number } {
  const entities = store.getAllEntities();
  const clusters = store.getAllClusters();

  if (entities.length === 0 || clusters.length === 0) {
    return { statesCreated: 0, entitiesProcessed: 0 };
  }

  // Clear existing L3 (idempotent rebuild, like L4 does)
  store.clearEntityStates();

  // Build a map: for each cluster, get its child L1 atom IDs via atom_links
  // Then from those atoms, extract which entities are mentioned
  const clusterToAtomIds = new Map<string, string[]>();
  for (const cluster of clusters) {
    const links = store.getChildLinks(cluster.id);
    const atomIds = links
      .filter(l => l.child_level === 1)
      .map(l => l.child_id);
    clusterToAtomIds.set(cluster.id, atomIds);
  }

  // Build entity name → entity ID lookup (canonical + aliases)
  const nameToEntityId = new Map<string, string>();
  for (const entity of entities) {
    nameToEntityId.set(entity.canonical_name.toLowerCase(), entity.id);
    if (entity.aliases_json) {
      try {
        const aliases: string[] = JSON.parse(entity.aliases_json);
        for (const alias of aliases) {
          nameToEntityId.set(alias.toLowerCase(), entity.id);
        }
      } catch { /* ignore */ }
    }
  }

  // For each cluster, determine which entities it references
  // by tokenising atom fields and checking membership in entity name set
  const entityToClusters = new Map<string, Set<string>>();

  // Build a word-to-entity-ids index for O(1) lookups
  const wordToEntityIds = new Map<string, Set<string>>();
  for (const [name, entId] of nameToEntityId) {
    const words = name.split(/\s+/);
    for (const w of words) {
      if (w.length < 2) continue;
      if (!wordToEntityIds.has(w)) wordToEntityIds.set(w, new Set());
      wordToEntityIds.get(w)!.add(entId);
    }
    // Also index the full name for multi-word matches
    if (!wordToEntityIds.has(name)) wordToEntityIds.set(name, new Set());
    wordToEntityIds.get(name)!.add(entId);
  }

  for (const cluster of clusters) {
    const atomIds = clusterToAtomIds.get(cluster.id) ?? [];
    const referencedEntities = new Set<string>();

    for (const atomId of atomIds) {
      const atom = store.getAtom(atomId);
      if (!atom) continue;

      // Tokenise subject and object, check each token against index
      const text = `${atom.subject} ${atom.object}`.toLowerCase();
      const tokens = text.split(/[^a-z0-9-]+/).filter(t => t.length >= 2);

      for (const token of tokens) {
        const ids = wordToEntityIds.get(token);
        if (ids) {
          for (const id of ids) referencedEntities.add(id);
        }
      }

      // Also check full entity names (multi-word) via substring
      for (const [name, entId] of nameToEntityId) {
        if (name.includes(' ') && text.includes(name)) {
          referencedEntities.add(entId);
        }
      }
    }

    for (const entId of referencedEntities) {
      if (!entityToClusters.has(entId)) entityToClusters.set(entId, new Set());
      entityToClusters.get(entId)!.add(cluster.id);
    }
  }

  // Collect orphan clusters — clusters not tied to any entity
  const assignedClusters = new Set<string>();
  for (const clusterSet of entityToClusters.values()) {
    for (const cid of clusterSet) assignedClusters.add(cid);
  }
  const orphanClusterIds = clusters
    .map(c => c.id)
    .filter(cid => !assignedClusters.has(cid));

  // Ensure a "general" entity exists for orphan facts
  if (orphanClusterIds.length > 0) {
    store.upsertEntity({
      id: 'general',
      canonical_name: 'General',
      entity_type: 'concept',
    });
    if (!entityToClusters.has('general')) entityToClusters.set('general', new Set());
    for (const cid of orphanClusterIds) {
      entityToClusters.get('general')!.add(cid);
    }
  }

  let statesCreated = 0;
  let entitiesProcessed = 0;

  // Re-fetch entities in case "general" was just created
  const allEntities = store.getAllEntities();

  for (const entity of allEntities) {
    const relatedClusterIds = entityToClusters.get(entity.id);
    if (!relatedClusterIds || relatedClusterIds.size === 0) continue;

    entitiesProcessed++;

    const clusterIdArray = Array.from(relatedClusterIds);
    const id = entityStateCID(entity.id, clusterIdArray);

    // Gather all atoms from related clusters for this entity
    const entityAtoms: Array<{ subject: string; predicate: string; object: string; created_at: string; decay_class: string; confidence: number }> = [];

    for (const cid of clusterIdArray) {
      const atomIds = clusterToAtomIds.get(cid) ?? [];
      for (const atomId of atomIds) {
        const atom = store.getAtom(atomId);
        if (!atom) continue;

        // Only include atoms that actually mention this entity
        const subLower = atom.subject.toLowerCase();
        const objLower = atom.object.toLowerCase();
        const entityName = entity.canonical_name.toLowerCase();

        let mentions = subLower.includes(entityName) || objLower.includes(entityName);
        if (!mentions && entity.aliases_json) {
          try {
            const aliases: string[] = JSON.parse(entity.aliases_json);
            mentions = aliases.some(a =>
              subLower.includes(a.toLowerCase()) || objLower.includes(a.toLowerCase())
            );
          } catch { /* ignore */ }
        }

        if (mentions) {
          entityAtoms.push({
            subject: atom.subject,
            predicate: atom.predicate,
            object: atom.object,
            created_at: atom.created_at,
            decay_class: atom.decay_class,
            confidence: atom.confidence,
          });
        }
      }
    }

    if (entityAtoms.length === 0) continue;

    // Sort by created_at descending (most recent first) for latest-state logic
    entityAtoms.sort((a, b) => b.created_at.localeCompare(a.created_at));

    // Synthesise summary: deterministic, latest claims first
    // Deduplicate by predicate (keep most recent)
    const seenPredicates = new Set<string>();
    const uniqueClaims: string[] = [];
    for (const a of entityAtoms) {
      const key = `${a.predicate.toLowerCase().trim()}`;
      if (!seenPredicates.has(key)) {
        seenPredicates.add(key);
        uniqueClaims.push(`${a.subject} ${a.predicate} ${a.object}`);
      }
    }

    const summary = uniqueClaims.join('. ');

    // Freshness: time-based freshness for newly reduced entity (always ~1.0 for fresh reductions)
    const freshness = computeFreshness(new Date().toISOString());

    store.insertEntityState(id, entity.id, null, summary, freshness);

    // Create atom_links: L3 → L2
    for (const clusterId of clusterIdArray) {
      store.insertAtomLink(3, id, 2, clusterId);
    }

    statesCreated++;
  }

  // Log reduction run
  store.insertReductionRun(randomUUID(), 2, 3, clusters.length, statesCreated, null, null);

  return { statesCreated, entitiesProcessed };
}