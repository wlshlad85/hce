# HCE Core Benchmark Report

Date: `2026-03-21`

Package: `packages/hce-core`

Command: `npm run test:perf`

Harness: `packages/hce-core/test/perf.test.ts`

Git base: `084cd6e` with a dirty working tree

Runtime: `Node v25.6.1`, `npm 11.9.0`, `Darwin arm64`

Sample size: `3` post-fix runs

## Harness corrections

- Seeded `10` canonical entities before the reduction, query, and size benchmarks so the suite exercises `L2 -> L3 -> L4` instead of stopping at L1/L2.
- Updated the memory benchmark to call `reduce()` and report database size.
- Fixed the evaporation benchmark to backdate `created_at` and to use `dormancyThresholdDays`, which is the real API.

## Executive summary

- Ingestion throughput is strong and stable at roughly `52k-53k msgs/sec` for the larger scales.
- Query latency remains sub-millisecond at p99 for search, drill, and health, with `context()` around `1.1-1.2ms p99`.
- Full reduction is now the main deterministic cost center: about `18ms` for `100` atoms, `75ms` for `500`, and `286ms` for `2,000`.
- The holographic bound is visible in the results: the benchmark sustains `10` L3 states but only `1-4` L4 entries depending on token budget pressure.
- Evaporation is now doing real work: `400` stale non-identity atoms are evaporated in about `109-114ms`.

## Results

### Overall suite

| Metric | Value |
| --- | --- |
| Total suite duration | `4.68s` to `4.88s` |
| Average suite duration | `4.78s` |
| Passing suites | `5 / 5` |

### Ingestion throughput

| Scale | Time range | Average time | Average throughput |
| --- | --- | --- | --- |
| `100` messages | `1.8ms` to `2.1ms` | `1.9ms` | `53.4k msgs/sec` |
| `1,000` messages | `18.7ms` to `18.9ms` | `18.8ms` | `53.1k msgs/sec` |
| `10,000` messages | `190.3ms` to `193.0ms` | `191.5ms` | `52.2k msgs/sec` |

Interpretation: ingestion scales close to linearly, with only a small throughput drop as the batch size increases.

### Reduction pipeline

| Scale | Time range | Average time | L2 clusters | L3 states | L4 entries |
| --- | --- | --- | --- | --- | --- |
| `100` atoms | `16.6ms` to `19.3ms` | `17.9ms` | `5` | `10` | `3` |
| `500` atoms | `70.3ms` to `81.5ms` | `74.7ms` | `25` | `10` | `1` |
| `2,000` atoms | `282.7ms` to `292.5ms` | `286.3ms` | `100` | `10` | `1` |

Interpretation: reduction cost grows materially with atom count, but remains comfortably sub-second at `2,000` atoms on this machine. L3 stays fixed because the harness seeds a fixed pool of `10` entities. L4 shrinks under the holographic token bound as summaries grow longer.

### Query latency

| Operation | p50 range | p95 range | p99 range | Mean range |
| --- | --- | --- | --- | --- |
| `searchAtoms()` | `0.1ms` | `0.1ms` | `0.1ms` to `0.2ms` | `0.1ms` |
| `searchMessages()` | `0.6ms` to `0.7ms` | `0.6ms` to `0.7ms` | `0.7ms` | `0.6ms` to `0.7ms` |
| `context()` | `0.2ms` | `0.2ms` | `1.1ms` to `1.2ms` | `0.2ms` |
| `drill()` | `0.0ms` | `0.0ms` to `0.1ms` | `0.1ms` | `0.0ms` |
| `health()` | `0.1ms` | `0.1ms` | `0.2ms` | `0.1ms` |

Interpretation: the read path is very fast. `context()` is the heaviest query here, but it is still around `1.2ms p99`.

### Memory and database growth

| Messages | Atoms (L1) | L2 clusters | L3 states | L4 entries | Atoms / msg | DB size |
| --- | --- | --- | --- | --- | --- | --- |
| `100` | `50` | `3` | `10` | `4` | `0.50` | `376.0 KB` |
| `1,000` | `500` | `25` | `10` | `1` | `0.50` | `1.60 MB` |
| `5,000` | `2,500` | `125` | `10` | `1` | `0.50` | `6.91 MB` to `6.93 MB` |

Interpretation: atom growth is exactly linear in the current harness. Database size growth is also smooth, with the main expansion coming from the message and atom tables rather than from L4.

### Evaporation

| Metric | Result |
| --- | --- |
| Seeded atoms | `2,000` |
| Eligible stale atoms | `400` |
| Evaporation time | `108.9ms` to `113.9ms` |
| Atoms evaporated | `400` |
| FTS entries removed | `400` |
| Stored atoms after evaporation | `2,000` |
| Evaporation rate | `20.0%` |

Interpretation: the benchmark now validates the intended non-destructive behavior. Search surfaces are removed for stale atoms, but source rows remain in storage.

## Assessment

- The current HCE core looks strong on deterministic local operations: ingestion, search, drillback, and health are all cheap.
- Full reduction is the most meaningful synchronous cost in the current design, and it remains within a practical budget at `2,000` atoms.
- The world model is clearly constrained by the holographic bound, which is the intended behavior, not a regression.
- The corrected evaporation benchmark now gives a believable maintenance cost and confirms that stale retrieval surfaces can be removed quickly.

## Caveats

- These are local machine benchmarks, not isolated CI or production measurements.
- The suite uses Node's experimental `node:sqlite` support, so runtime behavior can shift across Node releases.
- The harness still benchmarks the deterministic path; it does not include networked model calls or embedding generation.
