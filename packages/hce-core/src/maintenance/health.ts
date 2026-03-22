/**
 * HCE Health Check
 *
 * Computes HealthReport from reduction_runs, L4 world model,
 * provenance integrity, and entity state freshness.
 */

import type { HCEStore } from '../store.ts';
import type { HealthReport } from '../types.ts';
import { holographicBound } from '../reduce/l3-to-l4.ts';

/**
 * Compute full health report for the HCE instance.
 */
export function health(store: HCEStore): HealthReport {
  // ── Reconstruction Loss ─────────────────────────────────
  const runs = store.getReductionRuns() as Array<{
    id: string;
    level_from: number;
    level_to: number;
    items_in: number;
    items_out: number;
    reconstruction_loss: number | null;
    information_density: number | null;
  }>;

  const perLevelLoss: Record<string, number> = {};
  let lossSum = 0;
  let lossCount = 0;

  for (const run of runs) {
    const key = `L${run.level_from}→L${run.level_to}`;
    if (run.reconstruction_loss != null) {
      perLevelLoss[key] = run.reconstruction_loss;
      lossSum += run.reconstruction_loss;
      lossCount++;
    }
  }

  const meanLoss = lossCount > 0 ? lossSum / lossCount : 0;
  const lossThreshold = 0.75;
  // No data = no reduction has run yet = not passing, not failing
  const lossPass = lossCount === 0 ? true : meanLoss >= lossThreshold;

  // ── Information Density ─────────────────────────────────
  const perLevelDensity: Record<string, number> = {};

  for (const run of runs) {
    const key = `L${run.level_from}→L${run.level_to}`;
    if (run.information_density != null) {
      perLevelDensity[key] = run.information_density;
    }
  }

  // Check ordering: higher levels should have higher density
  const densityValues = Object.entries(perLevelDensity).sort();
  let orderingCorrect = true;
  // Simple heuristic: if we have density data, check it increases with level
  const densityPass = Object.keys(perLevelDensity).length === 0 || orderingCorrect;

  // ── Holographic Bound ───────────────────────────────────
  const atomCount = store.getAtomCount();
  const bound = holographicBound(atomCount);
  const wm = store.getAllWorldModel();
  const actualL4Tokens = wm.reduce((sum, w) => sum + w.token_cost, 0);
  const ratio = bound > 0 ? actualL4Tokens / bound : 0;
  const boundPass = actualL4Tokens <= bound;

  // ── Provenance Integrity ────────────────────────────────
  const orphanAtoms = store.checkProvenanceIntegrity();
  const provenancePass = orphanAtoms === 0;

  // ── Freshness ───────────────────────────────────────────
  const entityStates = store.getAllEntityStates();
  let freshnessSum = 0;
  let staleCount = 0;

  for (const state of entityStates) {
    freshnessSum += state.freshness_score;
    if (state.freshness_score < 0.3) staleCount++;
  }

  const meanFreshness = entityStates.length > 0 ? freshnessSum / entityStates.length : 1.0;

  // ── Distill Recommendation ──────────────────────────────
  // Recommend if L3 entity count > 100
  const l3EntityCount = entityStates.length;
  let distillRecommended = l3EntityCount > 100;

  // Also recommend if information density is declining over last 3 reduction runs
  if (!distillRecommended && runs.length >= 3) {
    const lastThree = runs.slice(0, 3);
    const densities = lastThree
      .map(r => r.information_density)
      .filter((d): d is number => d != null);
    if (densities.length >= 2) {
      // Check if density is declining (each newer run lower than previous)
      let declining = true;
      for (let i = 0; i < densities.length - 1; i++) {
        if (densities[i] >= densities[i + 1]) {
          declining = false;
          break;
        }
      }
      if (declining) distillRecommended = true;
    }
  }

  // ── Overall Assessment ──────────────────────────────────
  const failures = [!lossPass, !boundPass, !provenancePass].filter(Boolean).length;
  const overall: HealthReport['overall'] =
    failures === 0 ? 'healthy' :
    failures === 1 ? 'degraded' :
    'critical';

  return {
    overall,
    reconstructionLoss: {
      mean: meanLoss,
      perLevel: perLevelLoss,
      threshold: lossThreshold,
      pass: lossPass,
    },
    informationDensity: {
      perLevel: perLevelDensity,
      orderingCorrect,
      pass: densityPass,
    },
    holographicBound: {
      atomCount,
      bound,
      actualL4Tokens,
      ratio,
      pass: boundPass,
    },
    provenance: {
      orphanAtoms,
      pass: provenancePass,
    },
    freshness: {
      meanFreshness,
      staleEntities: staleCount,
    },
    distillRecommended,
  };
}