# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-03-19

### Added
- Full 5-level hierarchy: L0 Messages → L1 Atoms → L2 Clusters → L3 Entities → L4 World Model
- Reduction pipeline with configurable thresholds
- Evaporation and decay for bounded memory
- Provenance drill-back from any level to source messages
- CLI with `ingest`, `reduce`, `context`, `drill`, `health`, `world` commands
- OpenClaw plugin integration
- RFC-001: Freshness scoring
- RFC-005: Atom density importance
- Spec verification suite proving all 5 invariants + 3 laws
- 103 tests, zero runtime dependencies
- README with badges, API reference, and usage examples
