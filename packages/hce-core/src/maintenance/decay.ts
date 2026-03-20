/**
 * Confidence Decay — Query-Time Adjustment
 *
 * Applies time-based decay to atom confidence scores.
 * Formula: effective_confidence = base_confidence × 2^(-days_since_affirmed / half_life)
 *
 * Half-lives per decay class:
 *   identity = ∞ (no decay)
 *   state    = 14 days
 *   temporal = 2 days
 *   opinion  = 30 days
 */

import type { Atom, DecayClass } from '../types.ts';
import { HALF_LIVES } from '../types.ts';

/**
 * Compute the number of days between two ISO 8601 dates.
 */
export function daysBetween(from: string, to: string): number {
  const msPerDay = 86_400_000;
  const fromMs = new Date(from).getTime();
  const toMs = new Date(to).getTime();
  return Math.max(0, (toMs - fromMs) / msPerDay);
}

/**
 * Compute effective confidence for an atom at a given point in time.
 *
 * effective_confidence = base_confidence × 2^(-days_since_affirmed / half_life)
 *
 * Identity atoms never decay (returns base_confidence).
 */
export function effectiveConfidence(atom: Atom, now?: string): number {
  const halfLife = HALF_LIVES[atom.decay_class];

  // Identity: no decay
  if (!isFinite(halfLife)) {
    return atom.confidence;
  }

  const referenceDate = atom.last_referenced ?? atom.created_at;
  const currentDate = now ?? new Date().toISOString();
  const days = daysBetween(referenceDate, currentDate);

  return atom.confidence * Math.pow(2, -days / halfLife);
}

/**
 * Compute effective confidence for a batch of atoms.
 */
export function applyDecay(atoms: Atom[], now?: string): Array<Atom & { effective_confidence: number }> {
  return atoms.map(atom => ({
    ...atom,
    effective_confidence: effectiveConfidence(atom, now),
  }));
}

/**
 * Check if an atom should be considered "stale" (effective confidence below threshold).
 */
export function isStale(atom: Atom, threshold: number = 0.1, now?: string): boolean {
  return effectiveConfidence(atom, now) < threshold;
}

/**
 * Compute time-based freshness score from a timestamp.
 * Returns 1.0 for brand-new, decays linearly to 0.1 over 7 days.
 * Returns 0.5 for null/missing timestamps.
 */
export function computeFreshness(updatedAt: string | null | undefined): number {
  if (!updatedAt) return 0.5;
  const ageHours = (Date.now() - new Date(updatedAt).getTime()) / (1000 * 60 * 60);
  if (ageHours < 0) return 1.0; // future timestamp clamp
  return Math.max(0.1, Math.min(1.0, 1 - ageHours / 168)); // 168h = 7 days
}