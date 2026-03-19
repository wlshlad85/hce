/**
 * HCE OpenClaw Plugin Adapter
 *
 * Thin wrapper that hooks into the OpenClaw `afterTurn` event to call
 * hce.ingest() passively. Must not block the main agent loop.
 *
 * Usage in OpenClaw:
 *   import { createHCEPlugin } from 'hce-core/plugin';
 *   const plugin = createHCEPlugin({ dbPath: './hce.db' });
 *   agent.use(plugin);
 *
 * Or standalone:
 *   import { HCEPlugin } from 'hce-core/plugin';
 *   const plugin = new HCEPlugin({ dbPath: './hce.db' });
 *   plugin.afterTurn({ sessionId: 'sess-1', messages: [...] });
 */

import { openDatabase } from './db/connection.ts';
import { migrate } from './db/migrate.ts';
import { HCEStore } from './store.ts';
import type { HCEConfig, MessageInput, HCEStats } from './types.ts';

// ── Types ─────────────────────────────────────────────────────

export interface OpenClawMessage {
  role: string;
  content: string;
  timestamp?: string;
  metadata?: Record<string, unknown>;
}

export interface AfterTurnPayload {
  sessionId: string;
  messages: OpenClawMessage[];
}

export interface HCEPluginOptions {
  /** Path to SQLite database (default: HCE_DB_PATH or ./hce.db) */
  dbPath?: string;
  /** Whether to log errors to console (default: true) */
  logErrors?: boolean;
  /** Hook called after successful ingestion */
  onIngest?: (count: number) => void;
  /** Hook called on ingestion error */
  onError?: (error: Error) => void;
}

// ── Plugin Class ──────────────────────────────────────────────

export class HCEPlugin {
  private readonly store: HCEStore;
  private readonly logErrors: boolean;
  private readonly onIngest?: (count: number) => void;
  private readonly onError?: (error: Error) => void;

  constructor(opts?: HCEPluginOptions) {
    const dbPath = opts?.dbPath ?? process.env.HCE_DB_PATH ?? './hce.db';
    this.logErrors = opts?.logErrors ?? true;
    this.onIngest = opts?.onIngest;
    this.onError = opts?.onError;

    const db = openDatabase(dbPath);
    migrate(db);
    this.store = new HCEStore(db);
  }

  /**
   * Hook for OpenClaw afterTurn event.
   * Ingests messages into HCE. Synchronous — returns immediately.
   * Errors are caught and logged, never thrown to avoid blocking the agent.
   */
  afterTurn(payload: AfterTurnPayload): void {
    try {
      const messages: MessageInput[] = payload.messages.map(m => ({
        role: normaliseRole(m.role),
        content: m.content,
        timestamp: m.timestamp,
        metadata: m.metadata,
      }));

      const ids = this.store.ingest(payload.sessionId, messages);
      this.onIngest?.(ids.length);
    } catch (err: any) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.onError?.(error);
      if (this.logErrors) {
        console.error('[HCE Plugin] Ingestion error:', error.message);
      }
      // Never throw — don't block the agent loop
    }
  }

  /**
   * Get stats for debugging/monitoring.
   */
  stats(): HCEStats {
    return this.store.stats();
  }
}

// ── Helper ────────────────────────────────────────────────────

function normaliseRole(role: string): MessageInput['role'] {
  const r = role.toLowerCase();
  if (r === 'user' || r === 'assistant' || r === 'system' || r === 'tool') {
    return r;
  }
  // Default unknown roles to 'system'
  return 'system';
}

// ── Factory ───────────────────────────────────────────────────

/**
 * Create an OpenClaw-compatible plugin object.
 * Returns an object with an `afterTurn` method.
 */
export function createHCEPlugin(opts?: HCEPluginOptions): {
  afterTurn: (payload: AfterTurnPayload) => void;
  stats: () => HCEStats;
} {
  const plugin = new HCEPlugin(opts);
  return {
    afterTurn: (payload) => plugin.afterTurn(payload),
    stats: () => plugin.stats(),
  };
}