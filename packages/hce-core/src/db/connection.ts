/**
 * HCE Database Connection
 *
 * Opens SQLite via node:sqlite with optimal pragmas.
 * Zero external dependencies.
 */

import { DatabaseSync } from 'node:sqlite';
import { PRAGMA_SQL } from './schema.js';

/**
 * Open an HCE database with optimal settings.
 * Creates the file if it doesn't exist.
 */
export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);

  // Apply all PRAGMAs from CLINE-BRIEF.md
  for (const line of PRAGMA_SQL.trim().split('\n')) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('--')) {
      db.exec(trimmed);
    }
  }

  return db;
}