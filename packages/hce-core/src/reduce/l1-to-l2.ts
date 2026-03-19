/**
 * L1→L2 Reduction: Entity-Overlap Clustering
 *
 * Groups L1 atoms sharing entities into L2 clusters.
 * Deterministic: overlap threshold, time window, cluster size caps.
 * Creates atom_links from L2 cluster to constituent L1 atoms.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { HCEStore } from '../store.ts';
import type { Atom } from '../types.ts';

export interface L1toL2Options {
  maxClusterSize?: number;    // default 20
  overlapThreshold?: number;  // default 1 (shared entities)
}

/**
 * Extract normalised entity tokens from an atom's subject and object.
 * Normalises to lowercase slugs for consistent clustering.
 */
function extractEntities(atom: Atom): string[] {
  const entities: string[] = [];
  for (const field of [atom.subject, atom.object]) {
    if (!field || field.length < 2) continue;
    // Normalise: lowercase, strip non-alphanum, collapse whitespace
    const normalised = field.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (normalised.length >= 2) entities.push(normalised);
    // Also add individual words for multi-word entities
    const words = field.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3);
    for (const w of words) entities.push(w);
  }
  // Deduplicate
  return [...new Set(entities)];
}

/**
 * Generate a deterministic cluster ID from sorted atom IDs.
 */
function clusterCID(atomIds: string[]): string {
  const sorted = [...atomIds].sort();
  return createHash('sha256')
    .update('cluster\0' + sorted.join('\0'))
    .digest('hex');
}

/**
 * Run L1→L2 reduction: group atoms by entity overlap into clusters.
 */
export function reduceL1toL2(store: HCEStore, opts?: L1toL2Options): { clustersCreated: number; atomsProcessed: number } {
  const maxSize = opts?.maxClusterSize ?? 20;
  const atoms = store.getAllAtoms();

  if (atoms.length === 0) return { clustersCreated: 0, atomsProcessed: 0 };

  // Build entity → atom mapping
  const entityToAtoms = new Map<string, Set<string>>();
  const atomEntities = new Map<string, Set<string>>();

  for (const atom of atoms) {
    const ents = extractEntities(atom);
    atomEntities.set(atom.id, new Set(ents));
    for (const e of ents) {
      if (!entityToAtoms.has(e)) entityToAtoms.set(e, new Set());
      entityToAtoms.get(e)!.add(atom.id);
    }
  }

  // Union-Find for clustering atoms with shared entities
  const parent = new Map<string, string>();
  function find(x: string): string {
    if (!parent.has(x)) parent.set(x, x);
    if (parent.get(x) !== x) parent.set(x, find(parent.get(x)!));
    return parent.get(x)!;
  }
  function union(a: string, b: string): void {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  }

  // Union atoms that share entities
  for (const atomSet of entityToAtoms.values()) {
    const arr = Array.from(atomSet);
    for (let i = 1; i < arr.length; i++) {
      union(arr[0], arr[i]);
    }
  }

  // Group atoms by cluster root
  const clusterGroups = new Map<string, string[]>();
  for (const atom of atoms) {
    const root = find(atom.id);
    if (!clusterGroups.has(root)) clusterGroups.set(root, []);
    clusterGroups.get(root)!.push(atom.id);
  }

  // Create clusters (split if over maxSize)
  let clustersCreated = 0;
  const atomMap = new Map(atoms.map(a => [a.id, a]));

  for (const [_root, atomIds] of clusterGroups) {
    // Split large clusters into chunks
    for (let i = 0; i < atomIds.length; i += maxSize) {
      const chunk = atomIds.slice(i, i + maxSize);
      if (chunk.length === 0) continue;

      const id = clusterCID(chunk);
      const chunkAtoms = chunk.map(aid => atomMap.get(aid)!).filter(Boolean);

      // Build summary from atom triples
      const summary = chunkAtoms
        .map(a => `${a.subject} ${a.predicate} ${a.object}`)
        .join('; ');

      // Time range
      const timestamps = chunkAtoms
        .map(a => a.created_at)
        .filter(Boolean)
        .sort();
      const startAt = timestamps[0] ?? null;
      const endAt = timestamps[timestamps.length - 1] ?? null;

      store.insertCluster(id, 'topic', summary, startAt, endAt);

      // Create atom_links: L2 → L1
      for (const atomId of chunk) {
        store.insertAtomLink(2, id, 1, atomId);
      }

      clustersCreated++;
    }
  }

  // Log reduction run
  store.insertReductionRun(randomUUID(), 1, 2, atoms.length, clustersCreated, null, null);

  return { clustersCreated, atomsProcessed: atoms.length };
}