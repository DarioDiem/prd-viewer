# PRD Framework Extraction Plan

## Goal

Turn the current viewer and CLI work into a reusable local framework that one developer can apply to multiple projects in parallel without copying ad hoc files or re-explaining the PRD workflow to each new agent session.

## Recommended extraction model

Use one shared framework plus one project-local PRD instance.

- Shared framework:
  - PRD schema and compatibility assets
  - Standalone `prd` CLI bundle (`tools/prd.mjs`) and `cli/` package
  - validation scripts
  - generic agent definitions and skills
  - bootstrap templates and examples
- Project-local instance:
  - canonical project PRD JSON
  - local metrics directory
  - optional viewer app or reviewer workspace
  - project-specific agent instructions and IDs

## Target package split

### `packages/prd-schema`

Owns:

- `schema.strict.json`
- `schema.json`
- `schema.versions.json`
- compatibility helpers
- validation helpers

Exports:

- schema files
- version metadata
- validation API

### `packages/prd-cli`

Owns:

- standalone local `prd` CLI (`tools/prd.mjs`) and `cli/` TypeScript core
- focused read/query commands and token-budgeted packets
- local content-redacted JSONL metrics

Depends on:

- `prd-schema`

### `packages/prd-agent-assets`

Owns:

- reusable `.agents/*.yaml`
- generated agent sync rules
- generic skills that are not viewer-specific

### `templates/prd-project`

Owns the starting project skeleton:

- canonical `PRD.json`
- optional viewer workspace
- local metrics directory
- sample `prd.config.example.json`
- minimal `AGENTS.md`

## Per-project contract

Every adopted project should define:

- project name and stable project ID
- canonical PRD path
- local metrics path

The example contract is captured in [prd.config.example.json](prd.config.example.json).

## Recommended runtime model for multiple projects

Use one project-local `prd.config.json` and canonical `PRD.json` per project, queried locally via `tools/prd.mjs`:

- Project A:
  - PRD A
  - `prd.config.json` A
  - metrics A
- Project B:
  - PRD B
  - `prd.config.json` B
  - metrics B

`tools/prd.mjs` discovers the nearest upward `prd.config.json` from the working directory (or accepts `--prd <path>`), keeping project scope isolated without requiring a shared background daemon.

## Instantiation flow for a new project

1. Copy or generate the project template via `tools/init_prd_project.py`.
2. Create the project PRD artifact.
3. Set the project-local PRD path and metrics path in `prd.config.json`.
4. Copy `tools/prd.mjs` alongside `schema.strict.json` and `schema.versions.json` (handled automatically by the bootstrapper).
5. Add project-local `AGENTS.md` guidance that prefers `node tools/prd.mjs` reads over full PRD reads.

## Near-term extraction sequence

### Phase 1: stabilize reusable interfaces

- keep schema versioning deterministic
- keep CLI command names, flags, exit codes, and response shapes stable
- keep metrics redacted and append-only
- keep config settings project-local

### Phase 2: extract shared packages

- move schema assets into `packages/prd-schema`
- move CLI core runtime into `packages/prd-cli`
- move generic agent assets into `packages/prd-agent-assets`

### Phase 3: create the bootstrap path

- add a project template directory
- add a bootstrap script such as `tools/init_prd_project.*`
- emit:
  - PRD file
  - metrics directory
  - starter `AGENTS.md`
  - standalone `tools/prd.mjs` CLI and validation bundle

Implemented locally with:

- `templates/prd-project/`
- `tools/init_prd_project.py`
- `python3 -m unittest tools/test_init_prd_project.py`

Current bootstrap modes:

- default:
  - creates the project PRD, config, metrics scaffold, and `AGENTS.md`
  - copies the schema, standalone `tools/prd.mjs`, and validation bundle into the new project so `PRD.json` can be queried and validated locally without depending on the framework repo layout
  - expects the shared PRD framework repo or host agent skills to remain available for specialist agent definitions
- `--upgrade-existing`:
  - refreshes framework-managed files in place for an already bootstrapped project
  - preserves the existing `PRD.json` by default
  - keeps existing `prd.config.json` values where they already exist (stripping legacy `mcp` keys) and fills in missing framework defaults
  - can be combined with `--include-agents` or used to refresh already-present local agent assets
  - can be combined with `--remove-legacy-agents` to explicitly remove the known PRD-vendored agent assets while preserving unrelated files
- `--include-agents`:
  - copies a curated local subset of `.agents/*.yaml`, `.codex/agents/*`, `.gemini/agents/*`, and reusable PRD skills
  - makes the bootstrapped project more self-contained at the cost of later drift from the framework repo
  - is retained for clients that require project-local specialist definitions

### Phase 4: support multi-project operations

- standardize per-project config discovery
- keep metrics isolated per project
- document branch/repo-local rollout rules

## Acceptance criteria for extraction

- a second project can start without copying files manually
- the standalone CLI can target any project's PRD via `prd.config.json` or `--prd` without code edits
- schema validation works outside this repo layout
- agent instructions remain focused and project-local
- metrics remain separated by project

## What not to do

- do not make derived CLI packets or indexes the source of truth
- do not centralize several projects into one mutable in-memory PRD store
- do not couple the framework to the current viewer app structure
- do not require a background MCP server or runtime `node_modules` install to query a project's PRD
