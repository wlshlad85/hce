# Architecture

## System Overview

```mermaid
graph TB
    subgraph "Client Layer"
        A[AI Agent / LLM App]
        B[CLI]
        C[Dashboard]
    end

    subgraph "Recall API"
        D[POST /v1/remember]
        E[POST /v1/recall]
        F[POST /v1/explain]
    end

    subgraph "HCE Middleware"
        G[REST API - 30+ endpoints]
        H[Auth & Multi-tenancy]
        I[SSE Streaming]
        J[Context Pack Assembly]
        K[Contradiction Detection]
        L[Embeddings / Semantic Search]
    end

    subgraph "HCE Core"
        M[L0: Messages]
        N[L1: Atoms]
        O[L2: Clusters]
        P[L3: Entity States]
        Q[L4: World Model]
    end

    subgraph "Extraction"
        R[Ollama / Claude / OpenAI]
    end

    subgraph "Storage"
        S[(SQLite - node:sqlite)]
    end

    A --> D & E & F
    B --> G
    C --> G
    D & E & F --> G
    G --> H --> J & K & L
    J --> M
    K --> N
    L --> N
    G --> I
    M --> N --> O --> P --> Q
    R --> N
    M & N & O & P & Q --> S
```

## Data Flow

```
Input Message → L0 Store → Extract Atoms (L1) → Cluster (L2) → Entity Resolution (L3) → World Model (L4)
                                                                                              ↓
                                                                              Context Pack (token-budgeted)
                                                                                              ↓
                                                                                    LLM Prompt Injection
```

## Provenance Chain

Every entry at any level traces back to the exact L0 message that produced it:

```
L4 World Model Entry
  └── L3 Entity State (entity_id, summary)
       └── L2 Cluster (theme, atom_ids)
            └── L1 Atom (subject, predicate, object, confidence)
                 └── L0 Message (role, content, timestamp)
```
