/**
 * AtomStore — DEPRECATED
 *
 * This module's functionality has been merged into store.ts.
 * Kept as a thin re-export for backwards compatibility.
 *
 * @deprecated Use HCEStore from './store.ts' instead.
 */

export { HCEStore as AtomStore } from './store.ts';
export { atomCID as computeCid } from './store.ts';