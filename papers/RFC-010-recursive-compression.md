# RFC-010: Recursive Compression (distill)

## Problem

HCE's 5-level hierarchy (L0→L4) performs a single reduction pass. Over time:
- L3 entity states accumulate beyond target caps (≤100)
- L4 world model entries grow stale or redundant
- Information that was important weeks ago still occupies the same space as today's critical facts
- No mechanism to re-compress: the system only adds density, never re-distils it

Leo's system shows this failure mode: 180+ L3 entities, L4 serialisation failures, pipeline backup when embeddings fail.

## Solution: `distill()`

Add a `distill()` method to HCE that feeds upper-layer outputs back through the reduction pipeline — the system compresses its own compressed knowledge.

### Core Principle

This is the holographic encoding principle made recursive: information on the boundary can always be re-projected onto a smaller boundary without losing essential content. Each pass increases information density.

### How It Works

```
L4 world model entries
    ↓ (reformat as synthetic L0 messages)
L0 ingestion
    ↓ (extraction)
L1 atoms (new, denser atoms from world model summaries)
    ↓ (clustering)
L2 clusters (meta-clusters: clusters of former world knowledge)
    ↓ (entity extraction)
L3 entity states (merged, pruned, compressed)
    ↓ (world model synthesis)
L4 world model (smaller, sharper, higher density)
```

### Modes

#### 1. `distill('upper')` — Re-reduce L2→L3→L4

Lightest operation. Keeps L0+L1 untouched.

- Wipe L2, L3, L4
- Re-run L1→L2, L2→L3, L3→L4
- Fixes: entity bloat, stale clusters, world model overflow
- Use case: routine maintenance, Leo's current situation

#### 2. `distill('full')` — Feed L4 back through L0

Full recursive compression.

- Export current L4 world model entries as synthetic messages
- Archive existing L0-L4 data (or keep L0 messages as ground truth)
- Inject synthetic messages into L0
- Run full pipeline: extract → cluster → entity → world model
- The new L4 is a compression of the old L4
- Use case: major compaction, long-running agents, memory size management

#### 3. `distill('targeted', { entities: string[] })` — Entity-specific compression

Compress specific entities only.

- Select L3 entity states for named entities
- Re-extract atoms from their source messages
- Re-cluster and re-synthesise just those entity branches
- Leave everything else untouched
- Use case: when a specific entity has accumulated too many states

### Synthetic Message Format

When feeding L4 back through L0, world model entries become synthetic messages:

```typescript
interface SyntheticMessage {
  role: 'system';
  content: `[HCE-DISTILL] Theme: ${theme}\n\n${summary}`;
  timestamp: string; // current time
  metadata: {
    source: 'distill',
    distill_run_id: string,
    original_l4_id: string,
    original_importance_score: number,
    generation: number  // how many times this knowledge has been distilled
  };
}
```

### Generation Tracking

Each distill pass increments a `generation` counter:
- Generation 0: original extraction from raw messages
- Generation 1: first distillation
- Generation 2: second distillation (compressed twice)
- etc.

This enables:
- Tracking information lineage
- Setting max generation limits (prevent infinite recursion)
- Measuring density gain per generation

### Invariants

1. **No information loss below threshold**: distill must not drop atoms above a confidence threshold (default: 0.5)
2. **Density must increase**: post-distill `information_density` must be ≥ pre-distill, or the operation is rolled back
3. **Provenance preserved**: new atoms link back to the distill run, which links to the original L4 entries
4. **Idempotent**: running distill twice with no new data produces the same result
5. **Generation cap**: default max 5 generations to prevent degenerate recursion

### Metrics

Each distill run records:

```typescript
interface DistillRun {
  id: string;
  mode: 'upper' | 'full' | 'targeted';
  generation_from: number;
  generation_to: number;
  
  // Before
  pre_l3_entity_count: number;
  pre_l4_entry_count: number;
  pre_l4_total_tokens: number;
  pre_information_density: number;
  
  // After
  post_l3_entity_count: number;
  post_l4_entry_count: number;
  post_l4_total_tokens: number;
  post_information_density: number;
  
  // Derived
  compression_ratio: number;  // pre_tokens / post_tokens
  density_gain: number;       // post_density / pre_density
  entities_merged: number;
  entities_pruned: number;
  atoms_consolidated: number;
  
  created_at: string;
  duration_ms: number;
}
```

### API

```typescript
// Facade methods
hce.distill('upper');                              // re-reduce upper layers
hce.distill('full');                               // recursive full compression
hce.distill('targeted', { entities: ['Rich'] });   // compress specific entities

// CLI
hce distill --mode upper
hce distill --mode full
hce distill --mode full --max-generations 3
hce distill --mode targeted --entities "Rich,VidSpec,HCE"

// Health check integration
hce.health().distillRecommended  // true when L3 > 100 or density declining
```

### Implementation Plan

#### Phase 1: `distill('upper')` — re-reduce (MVP)
- Add `clearUpperLayers()` to store (wipe L2+L3+L4)
- Add `distill()` to facade with mode='upper'
- Record DistillRun metrics
- Tests: entity count reduces, density increases, provenance intact
- **This fixes Leo's problem immediately**

#### Phase 2: `distill('full')` — recursive compression
- Add synthetic message generation from L4
- Add generation tracking to atoms (new column or metadata)
- Add archive/snapshot before distill
- Implement full feedback loop
- Tests: generation increments, density increases per pass, capped at max

#### Phase 3: `distill('targeted')` — surgical compression
- Entity-scoped distillation
- Selective L3 wipe per entity
- Re-reduce only affected branches
- Tests: unrelated entities untouched, target entity compressed

#### Phase 4: Auto-distill
- Trigger distill automatically based on health metrics:
  - L3 entity count > threshold (default: 100)
  - Information density declining over 3+ reduction runs
  - L4 token budget exceeded
- Configurable: `autoDistill: { enabled: true, entityThreshold: 100 }`
- Runs during maintenance window (evaporation + distill)

### Recall Product Integration

For Recall SaaS, `distill()` becomes a billable feature:
- Free tier: manual distill, max 1/day
- Pro tier: auto-distill, unlimited
- Enterprise: targeted distill, custom thresholds, generation analytics

Marketing angle: "Self-compressing memory that gets sharper over time."

### Relationship to Existing Operations

| Operation | What it does | When to use |
|-----------|-------------|-------------|
| `reduce()` | Forward pass: new data → upper layers | After ingesting new messages |
| `evaporate()` | Prune: remove dormant atoms | Periodic maintenance |
| `distill()` | Compress: re-reduce existing knowledge | When upper layers bloat |
| `context()` | Read: assemble context for queries | Every LLM call |

### Open Questions

1. Should `distill('full')` keep original L0 messages or archive them?
   - **Recommendation**: keep originals, mark synthetic messages distinctly
2. Should distill be allowed to run concurrently with ingestion?
   - **Recommendation**: no, take a write lock
3. What's the right max generation cap?
   - **Recommendation**: 5 (diminishing returns beyond 3 in practice)
4. Should distill trigger evaporation first?
   - **Recommendation**: yes, evaporate stale atoms before distilling

## Success Criteria

- Leo's system recoverable with `distill('upper')`
- 180+ entities → ≤80 after distill
- L4 serialises cleanly
- No provenance chain breaks
- Density measurably increases
- Full test suite passes post-distill
