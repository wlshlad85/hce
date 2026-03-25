#!/usr/bin/env node
/**
 * HCE CLI — Command-line interface for Holographic Context Engine
 *
 * Commands:
 *   hce stats              — Counts and budgets per level
 *   hce health             — Reconstruction loss, density, freshness, bound compliance
 *   hce drill <id>         — Human-readable provenance chain
 *   hce query <text>       — Test FTS search
 *   hce reduce             — Manually trigger full reduction pipeline
 *
 * Options:
 *   --db <path>            — Path to SQLite database (default: HCE_DB_PATH or ./hce.db)
 *   --json                 — Output as JSON instead of formatted text
 *   --help, -h             — Show help
 *
 * Zero runtime dependencies. Uses raw process.argv parsing.
 */

import { openDatabase } from './db/connection.js';
import { migrate } from './db/migrate.js';
import { HCEStore } from './store.js';
import { drill } from './retrieve/drillback.js';
import { health } from './maintenance/health.js';
import { reduceL1toL2 } from './reduce/l1-to-l2.js';
import { reduceL2toL3 } from './reduce/l2-to-l3.js';
import { reduceL3toL4 } from './reduce/l3-to-l4.js';
import { HCE } from './index.js';
import type { DistillMode } from './types.js';

// ── Argument Parsing ──────────────────────────────────────────

interface CLIArgs {
  command: string;
  args: string[];
  dbPath: string;
  json: boolean;
  help: boolean;
  mode: string;
}

function parseArgs(argv: string[]): CLIArgs {
  // Skip node and script path
  const raw = argv.slice(2);

  let dbPath = process.env.HCE_DB_PATH ?? './hce.db';
  let json = false;
  let help = false;
  let mode = 'upper';
  const positional: string[] = [];

  for (let i = 0; i < raw.length; i++) {
    const arg = raw[i];
    if (arg === '--db' && i + 1 < raw.length) {
      dbPath = raw[++i];
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--mode' && i + 1 < raw.length) {
      mode = raw[++i];
    } else if (!arg.startsWith('-')) {
      positional.push(arg);
    }
  }

  return {
    command: positional[0] ?? '',
    args: positional.slice(1),
    dbPath,
    json,
    help,
    mode,
  };
}

// ── Help Text ─────────────────────────────────────────────────

const HELP_TEXT = `
HCE — Holographic Context Engine CLI

Usage:
  hce <command> [options]

Commands:
  stats              Counts and budgets per level
  health             Reconstruction loss, density, freshness, bound compliance
  drill <id>         Human-readable provenance chain for any L1–L4 item
  query <text>       Search atoms via FTS5
  reduce             Run full reduction pipeline (L1→L2→L3→L4)
  distill            Re-distill upper layers from L1 atoms (--mode upper)

Options:
  --db <path>        Path to SQLite database (default: $HCE_DB_PATH or ./hce.db)
  --json             Output as JSON instead of formatted text
  --mode <mode>      Distill mode: upper (default)
  --help, -h         Show this help message

Examples:
  hce stats
  hce health --json
  hce drill abc123def456
  hce query "VidSpec deployment"
  hce reduce --db ./my-agent.db
  hce distill --mode upper
`.trim();

// ── Command Handlers ──────────────────────────────────────────

function openStore(dbPath: string): HCEStore {
  const db = openDatabase(dbPath);
  migrate(db);
  return new HCEStore(db);
}

function cmdStats(store: HCEStore, json: boolean): void {
  const stats = store.stats();

  if (json) {
    process.stdout.write(JSON.stringify(stats, null, 2) + '\n');
    return;
  }

  process.stdout.write(`═══ HCE STATS ═══\n`);
  process.stdout.write(`Messages (L0):      ${stats.messages}\n`);
  process.stdout.write(`Atoms (L1):         ${stats.atoms}\n`);
  process.stdout.write(`Clusters (L2):      ${stats.clusters}\n`);
  process.stdout.write(`Entity States (L3): ${stats.entity_states}\n`);
  process.stdout.write(`World Model (L4):   ${stats.world_model_entries}\n`);
  process.stdout.write(`Entities:           ${stats.entities}\n`);
  process.stdout.write(`Graph Edges:        ${stats.edges}\n`);
  process.stdout.write(`DB Size:            ${(stats.dbSizeBytes / 1024).toFixed(1)} KB\n`);
}

function cmdHealth(store: HCEStore, json: boolean): void {
  const report = health(store);

  if (json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return;
  }

  const status = report.overall === 'healthy' ? '✅ HEALTHY' :
                 report.overall === 'degraded' ? '⚠️  DEGRADED' :
                 '❌ CRITICAL';

  process.stdout.write(`═══ HCE HEALTH ═══\n`);
  process.stdout.write(`Overall: ${status}\n\n`);

  process.stdout.write(`Reconstruction Loss:\n`);
  process.stdout.write(`  Mean:      ${report.reconstructionLoss.mean.toFixed(3)}\n`);
  process.stdout.write(`  Threshold: ${report.reconstructionLoss.threshold}\n`);
  process.stdout.write(`  Pass:      ${report.reconstructionLoss.pass ? '✅' : '❌'}\n`);
  for (const [key, val] of Object.entries(report.reconstructionLoss.perLevel)) {
    process.stdout.write(`  ${key}: ${val.toFixed(3)}\n`);
  }

  process.stdout.write(`\nHolographic Bound:\n`);
  process.stdout.write(`  Atoms:        ${report.holographicBound.atomCount}\n`);
  process.stdout.write(`  Bound:        ${report.holographicBound.bound} tokens\n`);
  process.stdout.write(`  Actual L4:    ${report.holographicBound.actualL4Tokens} tokens\n`);
  process.stdout.write(`  Ratio:        ${(report.holographicBound.ratio * 100).toFixed(1)}%\n`);
  process.stdout.write(`  Pass:         ${report.holographicBound.pass ? '✅' : '❌'}\n`);

  process.stdout.write(`\nProvenance Integrity:\n`);
  process.stdout.write(`  Orphan atoms: ${report.provenance.orphanAtoms}\n`);
  process.stdout.write(`  Pass:         ${report.provenance.pass ? '✅' : '❌'}\n`);

  process.stdout.write(`\nFreshness:\n`);
  process.stdout.write(`  Mean:         ${report.freshness.meanFreshness.toFixed(3)}\n`);
  process.stdout.write(`  Stale:        ${report.freshness.staleEntities}\n`);
}

function cmdDrill(store: HCEStore, id: string, json: boolean): void {
  if (!id) {
    process.stderr.write('Error: drill command requires an ID argument\n');
    process.stderr.write('Usage: hce drill <id>\n');
    process.exitCode = 1;
    return;
  }

  try {
    const result = drill(store, id);

    if (json) {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } else {
      process.stdout.write(result.formatted);
    }
  } catch (err: any) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exitCode = 1;
  }
}

function cmdQuery(store: HCEStore, query: string, json: boolean): void {
  if (!query) {
    process.stderr.write('Error: query command requires search text\n');
    process.stderr.write('Usage: hce query <text>\n');
    process.exitCode = 1;
    return;
  }

  const results = store.searchAtoms(query, 20);

  if (json) {
    process.stdout.write(JSON.stringify(results, null, 2) + '\n');
    return;
  }

  if (results.length === 0) {
    process.stdout.write('No results found.\n');
    return;
  }

  process.stdout.write(`═══ SEARCH RESULTS (${results.length}) ═══\n`);
  for (const atom of results) {
    process.stdout.write(`\n[${atom.id.slice(0, 12)}…] score=${atom.score.toFixed(3)}\n`);
    process.stdout.write(`  ${atom.subject} ${atom.predicate} ${atom.object}\n`);
    process.stdout.write(`  type=${atom.atom_type} decay=${atom.decay_class} conf=${atom.confidence}\n`);
  }
}

function cmdDistill(dbPath: string, mode: string, json: boolean): void {
  const hce = new HCE({ dbPath });
  let run;
  try {
    run = hce.distill(mode as DistillMode);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${msg}\n`);
    process.exitCode = 1;
    return;
  }

  if (json) {
    process.stdout.write(JSON.stringify(run, null, 2) + '\n');
    return;
  }

  process.stdout.write(`═══ DISTILL COMPLETE ═══\n\n`);
  process.stdout.write(`Mode:           ${run.mode}\n`);
  process.stdout.write(`Duration:       ${run.duration_ms}ms\n\n`);
  process.stdout.write(`Before:\n`);
  process.stdout.write(`  L3 entities:  ${run.pre_l3_entity_count}\n`);
  process.stdout.write(`  L4 entries:   ${run.pre_l4_entry_count}\n`);
  process.stdout.write(`  L4 tokens:    ${run.pre_l4_total_tokens}\n`);
  process.stdout.write(`  Density:      ${run.pre_information_density.toFixed(4)}\n\n`);
  process.stdout.write(`After:\n`);
  process.stdout.write(`  L3 entities:  ${run.post_l3_entity_count}\n`);
  process.stdout.write(`  L4 entries:   ${run.post_l4_entry_count}\n`);
  process.stdout.write(`  L4 tokens:    ${run.post_l4_total_tokens}\n`);
  process.stdout.write(`  Density:      ${run.post_information_density.toFixed(4)}\n\n`);
  process.stdout.write(`Compression ratio: ${(run.compression_ratio * 100).toFixed(1)}%\n`);
  process.stdout.write(`Density gain:      ${run.density_gain >= 0 ? '+' : ''}${run.density_gain.toFixed(4)}\n`);
  if (run.density_gain < 0) {
    process.stdout.write(`⚠️  Density declined — review atom quality\n`);
  } else {
    process.stdout.write(`✅ Distillation complete\n`);
  }
}

function cmdReduce(store: HCEStore, json: boolean): void {
  const l2 = reduceL1toL2(store);
  const l3 = reduceL2toL3(store);
  const l4 = reduceL3toL4(store);

  const result = {
    l1_to_l2: { clustersCreated: l2.clustersCreated, atomsProcessed: l2.atomsProcessed },
    l2_to_l3: { statesCreated: l3.statesCreated, entitiesProcessed: l3.entitiesProcessed },
    l3_to_l4: { entriesCreated: l4.entriesCreated, totalTokens: l4.totalTokens, bound: l4.bound },
  };

  if (json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }

  process.stdout.write(`═══ REDUCTION PIPELINE ═══\n\n`);
  process.stdout.write(`L1→L2 Clustering:\n`);
  process.stdout.write(`  Atoms processed: ${l2.atomsProcessed}\n`);
  process.stdout.write(`  Clusters created: ${l2.clustersCreated}\n\n`);
  process.stdout.write(`L2→L3 Entity States:\n`);
  process.stdout.write(`  Entities processed: ${l3.entitiesProcessed}\n`);
  process.stdout.write(`  States created: ${l3.statesCreated}\n\n`);
  process.stdout.write(`L3→L4 World Model:\n`);
  process.stdout.write(`  Entries created: ${l4.entriesCreated}\n`);
  process.stdout.write(`  Total tokens: ${l4.totalTokens}\n`);
  process.stdout.write(`  Holographic bound: ${l4.bound}\n`);
  process.stdout.write(`  ${l4.totalTokens <= l4.bound ? '✅ Within bound' : '❌ EXCEEDS bound'}\n`);
}

// ── Main ──────────────────────────────────────────────────────

function main(): void {
  const cli = parseArgs(process.argv);

  if (cli.help || cli.command === 'help' || cli.command === '') {
    process.stdout.write(HELP_TEXT + '\n');
    return;
  }

  // distill uses HCE directly (not raw store) for full pipeline access
  if (cli.command === 'distill') {
    cmdDistill(cli.dbPath, cli.mode, cli.json);
    return;
  }

  const store = openStore(cli.dbPath);

  switch (cli.command) {
    case 'stats':
      cmdStats(store, cli.json);
      break;
    case 'health':
      cmdHealth(store, cli.json);
      break;
    case 'drill':
      cmdDrill(store, cli.args[0], cli.json);
      break;
    case 'query':
      cmdQuery(store, cli.args.join(' '), cli.json);
      break;
    case 'reduce':
      cmdReduce(store, cli.json);
      break;
    default:
      process.stderr.write(`Unknown command: ${cli.command}\n\n`);
      process.stdout.write(HELP_TEXT + '\n');
      process.exitCode = 1;
  }
}

main();