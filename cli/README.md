# PRD Standalone CLI (`prd-viewer-cli`)

This package hosts the standalone local CLI and core query/packet builders for canonical PRD artifacts in the PRD framework.

## Architecture & contract

- Trust model: local-only, read-only
- Canonical artifact: JSON on disk (`viewer/PRD_web_ui.json` in this framework repo, or `PRD.json` in scaffolded projects) remains the source of truth
- Bundled executable: `tools/prd.mjs` (`Node >=20.19.0`, zero runtime `node_modules` dependencies)
- Discovery: searches upward from the current working directory for `prd.config.json`, or accepts `--prd <path>` / `PRD_PATH`

## Commands

Run from the repository root (or any subdirectory of a configured project):

- `node tools/prd.mjs summary`
- `node tools/prd.mjs summary --tracking`
- `node tools/prd.mjs search "CLI" --section requirements --limit 5`
- `node tools/prd.mjs get FR-012 --mode standard`
- `node tools/prd.mjs links PTW-019`
- `node tools/prd.mjs section --list`
- `node tools/prd.mjs section <name>`
- `node tools/prd.mjs blockers`
- `node tools/prd.mjs questions`
- `node tools/prd.mjs decisions`
- `node tools/prd.mjs packet --preset implementation --id PTW-019 --max-tokens 4000 --envelope`
- `node tools/prd.mjs check --no-metrics`

### Output & flags

- `--prd <path>`: override PRD file path
- `--mode compact|standard|full`: response detail mode (default: `compact`)
- `--envelope`: wrap JSON payload in `ResponseEnvelope` with byte/character/token estimates and full-document savings
- `--no-metrics`: disable JSONL metrics recording for the run
- `-h, --help` / `-v, --version`: print help or CLI version

Output is single-line JSON on stdout; single-line errors are printed to stderr.

### Exit codes

- `0`: success (or `check` on a readable PRD with blockers)
- `1`: invalid or blocked PRD on query commands
- `2`: bad CLI arguments or unknown command/flag
- `3`: requested entity ID or section not found
- `4`: missing configuration, schema, or I/O error

## Standalone copy requirements

When copying `tools/prd.mjs` into another project (no `node_modules` needed), the target project root requires:

- `tools/prd.mjs` (executable with `node tools/prd.mjs` or directly via `./tools/prd.mjs`)
- `schema.strict.json` (at the project root)
- `schema.versions.json` (at the project root)
- `prd.config.json` (at the project root for automatic upward discovery; optional only when `--prd <path>` or `PRD_PATH` is explicitly supplied)
- The canonical PRD JSON file (for example `PRD.json`) referenced by `prd.config.json`, `--prd`, or `PRD_PATH`

## Content-redacted metrics

Unless `--no-metrics` is passed, each invocation appends a content-redacted JSONL metric row to the configured `metrics.path` (or `.metrics/prd_cli.jsonl` by default, or `PRD_MCP_METRICS_PATH` if set):

- request channel (`cli`), command name, target, requested response mode
- sanitized input metadata (safe IDs, section names, query/goal string lengths, counts; raw search queries, packet goals, and PRD payloads are never stored)
- load and index cache state, latency, byte/character/token estimates, and savings vs. full-document size

## Package scripts

From `cli/` (or `npm --prefix cli run <script>`):

- `npm ci`
- `npm run check`
- `npm run build`
- `npm run build:cli`
- `npm test`

## Reuse plan

- [Framework extraction plan](../docs/framework-extraction-plan.md)
- [Example project configuration](../docs/prd.config.example.json)
