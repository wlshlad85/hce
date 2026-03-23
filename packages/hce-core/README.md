# hce-core

Provenance-aware hierarchical memory for LLM agents. Zero runtime dependencies.

[![MIT License](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D25.6-brightgreen)](https://nodejs.org)

---

## What It Is

`hce-core` is the engine behind the [Holographic Context Engine](https://pensaer.io). It replaces raw conversation history with a four-level reduction pipeline that compresses context into a bounded world model — while keeping every original message immutable and drillable.

**3.8–5.1x compression** vs vendor compaction. **Zero information loss.** Full provenance drill-back from world model to source message.

```
L0 Messages → L1 Atoms → L2 Clusters → L3 Entities → L4 World Model
```

Every entry at any level traces back to the exact L0 message that produced it.

---

## Install

```bash
npm install hce-core
```

Requires Node.js 25.6+ (uses built-in `node:sqlite` — no external database needed).

---

## Quick Start

```typescript
import { HCE } from 'hce-core';

// Create engine (SQLite file auto-created)
const hce = new HCE({ dbPath: './hce.db' });

// Ingest messages (L0)
const ids = hce.ingest('session-1', [
  { role: 'user', content: 'I need help with my account. My name is Sarah Chen.' },
  { role: 'assistant', content: 'Hi Sarah, I can help with that. What account issue are you having?' },
  { role: 'user', content: 'I was charged twice for the Premium plan last month.' },
]);

// Run full reduction pipeline (async — uses Ollama for extraction, falls back to regex)
await hce.reduce('session-1');

// Get compressed context pack (L4 world model)
const context = hce.assemble({ tokenBudget: 2000 });
console.log(context.worldModel); // Structured world model, token-bounded

// Drill provenance: world model → source message
const drill = hce.drill(context.worldModel[0].atomId);
console.log(drill.path); // L4 → L3 → L2 → L1 → L0 chain
console.log(drill.sourceMessages); // Original L0 messages
```

---

## Key Concepts

### Four-Level Reduction

| Level | Name | Contents |
|-------|------|----------|
| L0 | Messages | Original conversation turns. Immutable. |
| L1 | Atoms | Extracted facts, events, decisions, entities. Content-addressed. |
| L2 | Clusters | Thematically grouped atoms. |
| L3 | Entity States | Resolved named entities with current state. |
| L4 | World Model | Bounded summary. The context pack passed to your LLM. |

### Provenance Chain

Every atom has `sourceMessageIds`. Every cluster groups atoms. Every entity state aggregates clusters. Every world model entry links to entity states. The chain is complete and immutable.

Call `hce.drill(atomId)` at any level to walk the full provenance path back to L0.

### Holographic Bound

HCE enforces an internal invariant: the L4 world model must stay within `O(√N)` of the original conversation tokens. This is checked via `hce.health()`.

---

## API Reference

### `new HCE(config, ollamaClient?)`

```typescript
const hce = new HCE({
  dbPath: './hce.db',         // SQLite file path
  tokenBudget: 4000,          // Optional: default token budget for assemble()
});
```

### `hce.ingest(sessionId, messages)`

Write raw messages to L0. Returns message IDs.

```typescript
const ids = hce.ingest('session-1', [
  { role: 'user', content: '...' },
  { role: 'assistant', content: '...' },
]);
```

### `hce.reduce(sessionId)` (async)

Run the full extraction and reduction pipeline on a session. Uses Ollama for AI extraction if available; falls back to regex.

### `hce.assemble(options?)`

Retrieve the compressed context pack from L4.

```typescript
const context = hce.assemble({ tokenBudget: 2000, sessionId: 'session-1' });
// Returns: { worldModel, estimatedTokens, sessionIds, ... }
```

### `hce.drill(atomId)`

Walk the provenance chain from any level back to L0.

```typescript
const result = hce.drill('atom-id-here');
// Returns: { atom, clusters, entityStates, worldModelEntries, sourceMessages }
```

### `hce.health()`

Run the 5-invariant health check.

```typescript
const report = hce.health();
// { overall: 'healthy', provenance, holographicBound, entityResolution, ... }
```

### `hce.stats()`

Get counts at each level.

```typescript
const stats = hce.stats();
// { messages, atoms, clusters, entityStates, worldModelEntries, l4Tokens }
```

### `hce.distill(mode, options?)`

Trigger maintenance: re-run reduction, evaporate stale atoms, rehydrate from L0.

```typescript
await hce.distill('upper');   // Re-runs L2→L4 from existing L1 atoms
await hce.distill('full');    // Re-runs entire pipeline from L0
```

---

## Extraction Backend

By default, hce-core uses regex patterns for fact extraction (zero dependencies, always works). For higher-quality extraction, pass an Ollama client:

```typescript
import { HCE } from 'hce-core';

const ollamaClient = {
  async extract(prompt: string): Promise<string> {
    const res = await fetch('http://localhost:11434/api/generate', {
      method: 'POST',
      body: JSON.stringify({ model: 'phi4', prompt, stream: false }),
    });
    const json = await res.json();
    return json.response;
  }
};

const hce = new HCE({ dbPath: './hce.db' }, ollamaClient);
```

For hosted use, see [hce-middleware](https://github.com/wlshlad85/hce-middleware) — the full API server with auth, multi-tenancy, and 30+ endpoints.

---

## Hosted API

Don't want to run the engine yourself? [pensaer.io](https://pensaer.io) offers a hosted API with 99.5% uptime SLA, managed extraction, and a 2-week design partner pilot.

---

## License

MIT — see [LICENSE](LICENSE).

---

## Benchmarks

Tested against raw history, naive truncation, and vendor compaction on real workloads:

| Workload | Raw Tokens | Vendor Compaction | HCE | Compression |
|----------|-----------|-------------------|-----|-------------|
| Customer Support (34 turns) | 1,528 | 688 | **405** | **3.8x** |
| Legal Research (22 turns) | 2,201 | 1,192 | **428** | **5.1x** |

HCE is the only method with provenance drill-back. All 5 invariants held on both workloads.

[Full benchmark methodology →](https://github.com/wlshlad85/hce-middleware/blob/main/docs/BENCHMARK.md)
