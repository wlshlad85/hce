/**
 * HCE Database Migration
 *
 * Creates all tables with proper PRAGMA settings.
 * Idempotent — safe to call on every startup.
 */

import type { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL, SCHEMA_VERSION } from './schema.js';

/**
 * Run migrations to bring the database up to the current schema version.
 * All CREATE statements use IF NOT EXISTS, so this is safe to re-run.
 */
export function migrate(db: DatabaseSync): void {
  // Check if we've already applied this version
  try {
    const row = db.prepare(
      'SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1'
    ).get() as { version: number } | undefined;

    if (row && row.version >= SCHEMA_VERSION) {
      return; // Already up to date
    }
  } catch {
    // Table doesn't exist yet — proceed with creation
  }

  // Apply schema (all CREATE IF NOT EXISTS, safe to re-run)
  db.exec(SCHEMA_SQL);

  // Record migration
  db.prepare(
    'INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)'
  ).run(SCHEMA_VERSION);
}