/**
 * Evaporation — Maintenance Pipeline
 *
 * Atoms unreferenced for N days (default 30):
 *   - KEEP: source records in messages and atoms (never delete)
 *   - REMOVE: FTS entries (search surface)
 *   - DEACTIVATE: embeddings (is_active = 0)
 *   - MARK: dormant via last_referenced
 *
 * Identity atoms are NEVER evaporated.
 *
 * Rehydration restores all retrieval surfaces on demand.
 */

import type { HCEStore } from '../store.ts';
import type { EvaporationOptions, EvaporationResult } from '../types.ts';

/**
 * Run evaporation pass: deactivate retrieval surfaces for stale atoms.
 *
 * Does NOT delete any source records (No-Destruction law).
 */
export function evaporate(store: HCEStore, opts?: EvaporationOptions): EvaporationResult {
  const dormancyDays = opts?.dormancyThresholdDays ?? 30;
  const now = opts?.now ?? new Date().toISOString();

  // Compute threshold date
  const thresholdDate = new Date(
    new Date(now).getTime() - dormancyDays * 86_400_000
  ).toISOString();

  // Find stale atoms (excludes identity atoms)
  const staleAtoms = store.getStaleAtoms(thresholdDate);

  let atomsEvaporated = 0;
  let ftsEntriesRemoved = 0;
  let embeddingsDeactivated = 0;
  let atomsSkipped = 0;

  for (const atom of staleAtoms) {
    // Double-check: never evaporate identity atoms
    if (atom.decay_class === 'identity') {
      atomsSkipped++;
      continue;
    }

    // Check if already evaporated (no FTS entry)
    if (store.isAtomEvaporated(atom.id)) {
      atomsSkipped++;
      continue;
    }

    // Remove FTS entry
    const ftsRemoved = store.removeFtsAtom(atom.id);
    if (ftsRemoved) ftsEntriesRemoved++;

    // Deactivate embeddings
    const embDeactivated = store.deactivateEmbeddings(atom.id);
    embeddingsDeactivated += embDeactivated;

    atomsEvaporated++;
  }

  return {
    atomsEvaporated,
    ftsEntriesRemoved,
    embeddingsDeactivated,
    atomsSkipped,
  };
}

/**
 * Rehydrate a dormant atom: restore its retrieval surfaces.
 *
 * - Re-add to FTS index
 * - Reactivate embeddings (is_active = 1)
 * - Update last_referenced to now
 */
export function rehydrate(store: HCEStore, atomId: string, now?: string): boolean {
  const atom = store.getAtom(atomId);
  if (!atom) return false;

  const currentTime = now ?? new Date().toISOString();

  // Restore FTS entry
  store.restoreFtsAtom(atomId);

  // Reactivate embeddings
  store.reactivateEmbeddings(atomId);

  // Update last_referenced
  store.updateLastReferenced(atomId, currentTime);

  return true;
}