# Contributing to HCE

Thanks for your interest in contributing to the Holographic Context Engine.

## Development Setup

```bash
git clone https://github.com/wlshlad85/hce.git
cd hce/packages/hce-core
npm install
npm test
```

Requires Node.js >= 25.6.0 (uses `node:sqlite`).

## Running Tests

```bash
npm test                    # Core tests (103)
npm run test:all           # All tests including experimental
npm run test:perf          # Performance benchmarks
```

## Code Style

- TypeScript with `--experimental-strip-types` (no build step)
- Zero runtime dependencies — keep it that way
- Every new feature needs tests
- Every atom must trace back to an L0 message (provenance is sacred)

## Pull Requests

1. Fork the repo
2. Create a feature branch (`git checkout -b feat/my-feature`)
3. Write tests first
4. Make your changes
5. Run the full test suite
6. Open a PR with a clear description

## Architecture

```
L0 Messages → L1 Atoms → L2 Clusters → L3 Entities → L4 World Model
```

The reduction pipeline is one-way. Information flows up, provenance traces down. Never break the chain.

## License

MIT — see [LICENSE](LICENSE).
