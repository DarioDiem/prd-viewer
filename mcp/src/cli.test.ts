import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import esbuild from "esbuild";

import { getServerInfoSnapshot, resolveCliConfig } from "./config.js";
import { PrdIndexStore } from "./prd-index.js";
import { PrdLoader } from "./prd-loader.js";
import {
  buildCompatibilityPayload,
  buildProjectTrackingPayload,
  buildReadinessPayload,
  buildSectionPayload,
  buildSummaryPayload,
  buildTracePayload,
  listAvailableSectionNames
} from "./resources.js";
import { responseModes, wrapResponse, type ResponseMode } from "./response-modes.js";
import { createFixture, loadSeedPrd, type FixtureVariant } from "./test-fixtures.js";
import {
  buildAgentPacketResult,
  getEntityResult,
  getLinkedEntitiesResult,
  listBlockersResult,
  listOpenQuestionsResult,
  listProposedDecisionsResult,
  searchPrd
} from "./tools.js";

const execFileAsync = promisify(execFile);

const repoRoot = path.resolve(import.meta.dirname, "../..");
const mcpRoot = path.resolve(repoRoot, "mcp");
const mcpPkg = JSON.parse(readFileSync(path.join(mcpRoot, "package.json"), "utf8")) as { version: string };
const cliEntryPath = path.join(mcpRoot, "src", "cli.ts");
const cliBundlePath = path.join(repoRoot, "plugins", "prd-context", "cli", "prd.mjs");
const tsxImport = import.meta.resolve("tsx");

type RunResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

type CliProject = {
  projectRoot: string;
  prdPath: string;
  metricsPath: string;
  cleanup: () => Promise<void>;
};

function cleanEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PRD_PATH;
  delete env.PRD_PROJECT_ROOT;
  delete env.PRD_MCP_METRICS_PATH;
  delete env.PRD_MCP_TRANSPORT;
  delete env.PRD_MCP_HTTP_HOST;
  delete env.PRD_MCP_HTTP_PORT;
  delete env.PRD_MCP_HTTP_PATH;
  delete env.PRD_MCP_HTTP_ALLOWED_ORIGINS;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

async function makeTempDir(prefix: string): Promise<string> {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

async function runCliSource(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<RunResult> {
  return runNode([
    "--import",
    tsxImport,
    cliEntryPath,
    ...args
  ], options.cwd ?? mcpRoot, options.env);
}

async function runNode(
  args: string[],
  cwd: string,
  envOverrides: NodeJS.ProcessEnv = {}
): Promise<RunResult> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, args, {
      cwd,
      env: cleanEnv(envOverrides),
      maxBuffer: 10 * 1024 * 1024
    });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number | string; stdout?: string; stderr?: string };
    return {
      exitCode: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? ""
    };
  }
}

async function createCliProject(
  variant: FixtureVariant = "valid",
  options: {
    prdRelativePath?: string;
    metricsRelativePath?: string;
    includeConfig?: boolean;
    includeSchemas?: boolean;
  } = {}
): Promise<CliProject> {
  const fixture = await createFixture(variant, "prd-cli-test-");
  const projectRoot = await fs.realpath(fixture.tempDir);
  const prdRel = options.prdRelativePath ?? "PRD.json";
  const metricsRel = options.metricsRelativePath ?? ".metrics/prd_viewer_mcp.jsonl";
  const prdPath = path.join(projectRoot, prdRel);
  const metricsPath = path.join(projectRoot, metricsRel);

  await fs.mkdir(path.dirname(prdPath), { recursive: true });
  await fs.rename(fixture.prdPath, prdPath);

  if (options.includeSchemas !== false) {
    await Promise.all([
      fs.copyFile(path.join(repoRoot, "schema.strict.json"), path.join(projectRoot, "schema.strict.json")),
      fs.copyFile(path.join(repoRoot, "schema.versions.json"), path.join(projectRoot, "schema.versions.json"))
    ]);
  }

  if (options.includeConfig !== false) {
    await fs.writeFile(
      path.join(projectRoot, "prd.config.json"),
      JSON.stringify(
        {
          prd: { path: prdRel },
          metrics: { path: metricsRel }
        },
        null,
        2
      )
    );
  }

  return {
    projectRoot,
    prdPath,
    metricsPath,
    cleanup: () => fs.rm(projectRoot, { recursive: true, force: true })
  };
}

function assertSingleLineJsonStdout(result: RunResult): unknown {
  assert.equal(result.exitCode, 0, `expected exit 0, got ${result.exitCode} stderr=${result.stderr}`);
  assert.equal(result.stderr, "");
  assert.ok(result.stdout.endsWith("\n"), "stdout should end with newline");
  const trimmed = result.stdout.slice(0, -1);
  assert.equal(trimmed.includes("\n"), false, "stdout should be a single compact JSON line");
  return JSON.parse(trimmed);
}

function assertSingleLineError(result: RunResult, expectedExitCode: number): string {
  assert.equal(
    result.exitCode,
    expectedExitCode,
    `expected exit ${expectedExitCode}, got ${result.exitCode}; stdout=${result.stdout}; stderr=${result.stderr}`
  );
  assert.equal(result.stdout, "", "stdout must be empty on error");
  assert.ok(result.stderr.endsWith("\n"), "stderr should end with newline");
  const trimmed = result.stderr.slice(0, -1);
  assert.ok(trimmed.length > 0, "stderr must not be empty on error");
  assert.equal(trimmed.includes("\n"), false, "stderr must be a single line");
  return trimmed;
}

function normalizeVolatile(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalizeVolatile);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }

  const record = value as Record<string, unknown>;
  const normalized: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    if (item === undefined) {
      continue;
    }
    if (key === "checkedAt" || key === "loadedAt" || key === "builtAt" || key === "checked_at") {
      normalized[key] = typeof item === "string" ? "<ISO>" : item;
      continue;
    }
    normalized[key] = normalizeVolatile(item);
  }
  return normalized;
}

function shapeCheckParity(
  mode: ResponseMode,
  rawServerInfo: unknown,
  rawCompatibility: unknown,
  rawReadiness: unknown,
  baselineBytes: number | null
) {
  return wrapResponse(
    "check",
    mode,
    {
      server_info: wrapResponse("server_info", mode, rawServerInfo, baselineBytes).payload,
      compatibility: wrapResponse("compatibility", mode, rawCompatibility, baselineBytes).payload,
      readiness: wrapResponse("readiness", mode, rawReadiness, baselineBytes).payload
    },
    baselineBytes
  );
}

// -----------------------------------------------------------------------------
// 1. resolveCliConfig tests
// -----------------------------------------------------------------------------

test("resolveCliConfig discovers prd.config.json upward and resolves relative paths against projectRoot", async (t) => {
  const project = await createCliProject("valid", {
    prdRelativePath: "docs/PRD.json",
    metricsRelativePath: "var/cli-metrics.jsonl"
  });
  t.after(project.cleanup);

  const nestedDir = path.join(project.projectRoot, "packages", "web", "src");
  await fs.mkdir(nestedDir, { recursive: true });

  const config = await resolveCliConfig({ cwd: nestedDir, env: {} });
  assert.equal(config.repoRoot, project.projectRoot);
  assert.equal(config.prdPath, path.join(project.projectRoot, "docs", "PRD.json"));
  assert.equal(config.metricsPath, path.join(project.projectRoot, "var", "cli-metrics.jsonl"));
  assert.equal(config.transport, "stdio");
  assert.equal(config.http, null);
});

test("resolveCliConfig resolves relative --prd against cwd while PRD_PATH and prd.config.json resolve against projectRoot", async (t) => {
  const project = await createCliProject("valid", {
    prdRelativePath: "docs/PRD.json",
    metricsRelativePath: "var/cli-metrics.jsonl"
  });
  t.after(project.cleanup);

  const nestedDir = path.join(project.projectRoot, "apps", "api");
  await fs.mkdir(nestedDir, { recursive: true });

  const fromEnv = await resolveCliConfig({
    cwd: nestedDir,
    env: { PRD_PATH: "env/PRD.json" }
  });
  assert.equal(fromEnv.repoRoot, project.projectRoot);
  assert.equal(fromEnv.prdPath, path.join(project.projectRoot, "env", "PRD.json"));

  const fromFlag = await resolveCliConfig({
    cwd: nestedDir,
    prdArg: "flag/PRD.json",
    env: { PRD_PATH: "env/PRD.json" }
  });
  assert.equal(fromFlag.repoRoot, project.projectRoot);
  assert.equal(fromFlag.prdPath, path.join(nestedDir, "flag", "PRD.json"));
  assert.equal(fromFlag.metricsPath, path.join(project.projectRoot, "var", "cli-metrics.jsonl"));

  const emptyDir = await makeTempDir("prd-cli-empty-cwd-");
  t.after(() => fs.rm(emptyDir, { recursive: true, force: true }));

  const fromProjectRootEnvPath = await resolveCliConfig({
    cwd: emptyDir,
    env: {
      PRD_PROJECT_ROOT: project.projectRoot,
      PRD_PATH: "explicit/PRD.json"
    }
  });
  assert.equal(fromProjectRootEnvPath.repoRoot, project.projectRoot);
  assert.equal(fromProjectRootEnvPath.prdPath, path.join(project.projectRoot, "explicit", "PRD.json"));
  assert.equal(fromProjectRootEnvPath.metricsPath, path.join(project.projectRoot, "var", "cli-metrics.jsonl"));

  const fromProjectRootEnv = await resolveCliConfig({
    cwd: emptyDir,
    prdArg: "explicit/PRD.json",
    env: { PRD_PROJECT_ROOT: project.projectRoot }
  });
  assert.equal(fromProjectRootEnv.repoRoot, project.projectRoot);
  assert.equal(fromProjectRootEnv.prdPath, path.join(emptyDir, "explicit", "PRD.json"));
  assert.equal(fromProjectRootEnv.metricsPath, path.join(project.projectRoot, "var", "cli-metrics.jsonl"));
});

test("resolveCliConfig resolves relative ./local.json, external --prd, and missing --prd fallbacks", async (t) => {
  const project = await createCliProject("valid", {
    prdRelativePath: "docs/PRD.json",
    metricsRelativePath: "var/main-metrics.jsonl"
  });
  const externalProject = await createCliProject("valid", {
    prdRelativePath: "PRD.json",
    metricsRelativePath: "ext-var/ext-metrics.jsonl"
  });
  const emptyDir = await makeTempDir("prd-cli-fallback-empty-");
  t.after(async () => {
    await Promise.all([
      project.cleanup(),
      externalProject.cleanup(),
      fs.rm(emptyDir, { recursive: true, force: true })
    ]);
  });

  const nestedDir = path.join(project.projectRoot, "apps", "api");
  await fs.mkdir(nestedDir, { recursive: true });
  const localPrdPath = path.join(nestedDir, "local.json");
  await fs.copyFile(project.prdPath, localPrdPath);

  const localFlag = await resolveCliConfig({
    cwd: nestedDir,
    prdArg: "./local.json",
    env: {}
  });
  assert.equal(localFlag.prdPath, localPrdPath);
  assert.equal(localFlag.repoRoot, project.projectRoot);
  assert.equal(localFlag.metricsPath, path.join(project.projectRoot, "var", "main-metrics.jsonl"));

  const relExternalArg = path.relative(nestedDir, externalProject.prdPath);
  const relExternalConfig = await resolveCliConfig({
    cwd: nestedDir,
    prdArg: relExternalArg,
    env: {}
  });
  assert.equal(relExternalConfig.prdPath, externalProject.prdPath);
  assert.equal(relExternalConfig.repoRoot, externalProject.projectRoot);
  assert.equal(relExternalConfig.metricsPath, externalProject.metricsPath);

  const absExternalConfig = await resolveCliConfig({
    cwd: nestedDir,
    prdArg: externalProject.prdPath,
    env: {}
  });
  assert.equal(absExternalConfig.prdPath, externalProject.prdPath);
  assert.equal(absExternalConfig.repoRoot, externalProject.projectRoot);
  assert.equal(absExternalConfig.metricsPath, externalProject.metricsPath);

  await fs.rm(path.join(externalProject.projectRoot, "prd.config.json"));

  const relSchemaOnlyConfig = await resolveCliConfig({
    cwd: nestedDir,
    prdArg: relExternalArg,
    env: {}
  });
  assert.equal(relSchemaOnlyConfig.prdPath, externalProject.prdPath);
  assert.equal(relSchemaOnlyConfig.repoRoot, externalProject.projectRoot);
  assert.equal(relSchemaOnlyConfig.metricsPath, path.join(externalProject.projectRoot, ".metrics", "prd_viewer_mcp.jsonl"));

  const absSchemaOnlyConfig = await resolveCliConfig({
    cwd: nestedDir,
    prdArg: externalProject.prdPath,
    env: {}
  });
  assert.equal(absSchemaOnlyConfig.prdPath, externalProject.prdPath);
  assert.equal(absSchemaOnlyConfig.repoRoot, externalProject.projectRoot);
  assert.equal(absSchemaOnlyConfig.metricsPath, path.join(externalProject.projectRoot, ".metrics", "prd_viewer_mcp.jsonl"));

  const missingInsideProject = await resolveCliConfig({
    cwd: nestedDir,
    prdArg: "does-not-exist/PRD.json",
    env: {}
  });
  assert.equal(missingInsideProject.prdPath, path.join(nestedDir, "does-not-exist", "PRD.json"));
  assert.equal(missingInsideProject.repoRoot, project.projectRoot);
  assert.equal(missingInsideProject.metricsPath, path.join(project.projectRoot, "var", "main-metrics.jsonl"));

  const missingOutsideProject = await resolveCliConfig({
    cwd: emptyDir,
    prdArg: "does-not-exist/PRD.json",
    env: {}
  });
  assert.equal(missingOutsideProject.prdPath, path.join(emptyDir, "does-not-exist", "PRD.json"));
  assert.equal(missingOutsideProject.repoRoot, emptyDir);
  assert.equal(missingOutsideProject.metricsPath, path.join(emptyDir, ".metrics", "prd_viewer_mcp.jsonl"));
});

test("resolveCliConfig treats empty/whitespace env vars as unset and ignores HTTP transport env", async (t) => {
  const project = await createCliProject("valid", {
    prdRelativePath: "docs/PRD.json",
    metricsRelativePath: "var/metrics.jsonl"
  });
  t.after(project.cleanup);

  const nestedDir = path.join(project.projectRoot, "nested");
  await fs.mkdir(nestedDir, { recursive: true });

  const config = await resolveCliConfig({
    cwd: nestedDir,
    env: {
      PRD_PATH: "   ",
      PRD_MCP_METRICS_PATH: "\t\n ",
      PRD_PROJECT_ROOT: " ",
      PRD_MCP_TRANSPORT: "http",
      PRD_MCP_HTTP_HOST: "not-localhost.example.com",
      PRD_MCP_HTTP_PORT: "99999"
    }
  });

  assert.equal(config.repoRoot, project.projectRoot);
  assert.equal(config.prdPath, path.join(project.projectRoot, "docs", "PRD.json"));
  assert.equal(config.metricsPath, path.join(project.projectRoot, "var", "metrics.jsonl"));
  assert.equal(config.transport, "stdio");
  assert.equal(config.http, null);
});

test("resolveCliConfig avoids double-resolution when --prd sub/proj/PRD.json is passed from parent dir", async (t) => {
  const parentDir = await makeTempDir("prd-cli-parent-");
  t.after(() => fs.rm(parentDir, { recursive: true, force: true }));

  const subProject = path.join(parentDir, "sub", "proj");
  await fs.mkdir(subProject, { recursive: true });
  const seed = await loadSeedPrd();
  await Promise.all([
    fs.writeFile(path.join(subProject, "PRD.json"), JSON.stringify(seed)),
    fs.copyFile(path.join(repoRoot, "schema.strict.json"), path.join(subProject, "schema.strict.json")),
    fs.copyFile(path.join(repoRoot, "schema.versions.json"), path.join(subProject, "schema.versions.json")),
    fs.writeFile(
      path.join(subProject, "prd.config.json"),
      JSON.stringify({ prd: { path: "PRD.json" }, metrics: { path: "custom/cli.jsonl" } })
    )
  ]);

  const config = await resolveCliConfig({
    cwd: parentDir,
    prdArg: path.join("sub", "proj", "PRD.json"),
    env: {}
  });

  assert.equal(config.prdPath, path.join(subProject, "PRD.json"));
  assert.equal(config.repoRoot, subProject);
  assert.equal(config.metricsPath, path.join(subProject, "custom", "cli.jsonl"));

  await fs.rm(path.join(subProject, "prd.config.json"));
  const schemaOnlyConfig = await resolveCliConfig({
    cwd: parentDir,
    prdArg: path.join("sub", "proj", "PRD.json"),
    env: {}
  });

  assert.equal(schemaOnlyConfig.prdPath, path.join(subProject, "PRD.json"));
  assert.equal(schemaOnlyConfig.repoRoot, subProject);
  assert.equal(schemaOnlyConfig.metricsPath, path.join(subProject, ".metrics", "prd_viewer_mcp.jsonl"));
});

test("resolveCliConfig throws on missing prd.config.json without override or malformed prd.config.json", async (t) => {
  const emptyDir = await makeTempDir("prd-cli-noconfig-");
  t.after(() => fs.rm(emptyDir, { recursive: true, force: true }));

  await assert.rejects(
    () => resolveCliConfig({ cwd: emptyDir, env: {} }),
    /No prd\.config\.json/i
  );

  await fs.writeFile(path.join(emptyDir, "prd.config.json"), "{");
  await assert.rejects(() => resolveCliConfig({ cwd: emptyDir, env: {} }));

  await fs.writeFile(path.join(emptyDir, "prd.config.json"), JSON.stringify({ prd: { path: "" } }));
  await assert.rejects(() => resolveCliConfig({ cwd: emptyDir, env: {} }), /prd\.path/i);

  await fs.writeFile(
    path.join(emptyDir, "prd.config.json"),
    JSON.stringify({ prd: { path: "PRD.json" }, metrics: { path: 123 } })
  );
  await assert.rejects(() => resolveCliConfig({ cwd: emptyDir, env: {} }), /metrics\.path/i);
});

test("resolveCliConfig and CLI follow symlinked --prd when cwd has no prd.config.json", async (t) => {
  const project = await createCliProject("valid", {
    metricsRelativePath: "var/symlink-metrics.jsonl"
  });
  const emptyDir = await makeTempDir("prd-cli-symlink-cwd-");
  t.after(async () => {
    await Promise.all([
      project.cleanup(),
      fs.rm(emptyDir, { recursive: true, force: true })
    ]);
  });

  const symlinkPath = path.join(emptyDir, "linked-PRD.json");
  await fs.symlink(project.prdPath, symlinkPath);

  const config = await resolveCliConfig({ cwd: emptyDir, prdArg: symlinkPath, env: {} });
  assert.equal(config.repoRoot, project.projectRoot);
  assert.equal(config.metricsPath, project.metricsPath);

  const res = await runCliSource(["summary", "--prd", symlinkPath, "--no-metrics"], { cwd: emptyDir });
  const json = assertSingleLineJsonStdout(res) as Record<string, unknown>;
  assert.equal(json.status, "valid");
});

// -----------------------------------------------------------------------------
// 2. Subprocess CLI tests
// -----------------------------------------------------------------------------

test("CLI --help/-h and --version/-v work without project config", async (t) => {
  const emptyDir = await makeTempDir("prd-cli-help-");
  t.after(() => fs.rm(emptyDir, { recursive: true, force: true }));

  for (const flag of ["--help", "-h"]) {
    const res = await runCliSource([flag], { cwd: emptyDir });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stderr, "");
    for (const cmd of ["search", "get", "links", "section", "summary", "blockers", "questions", "decisions", "packet", "check"]) {
      assert.ok(res.stdout.includes(cmd), `help output for ${flag} should mention ${cmd}`);
    }
  }

  for (const flag of ["--version", "-v"]) {
    const res = await runCliSource([flag], { cwd: emptyDir });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stderr, "");
    assert.equal(res.stdout.trim(), mcpPkg.version);
  }
});

test("CLI commands match MCP builders/wrappers across compact, standard, full, and --envelope", async (t) => {
  const project = await createCliProject("valid");
  t.after(project.cleanup);

  const config = await resolveCliConfig({ cwd: project.projectRoot, env: {} });
  const loader = new PrdLoader(config);
  const indexStore = new PrdIndexStore(loader);
  const [load, index] = await Promise.all([loader.load(), indexStore.load()]);
  const baselineBytes = load.snapshot.file.size;
  const serverSnapshot = await getServerInfoSnapshot(config);

  const cases: Array<{
    label: string;
    args: string[];
    expectedEnvelope: (mode: ResponseMode) => ReturnType<typeof wrapResponse>;
  }> = [
    {
      label: "search",
      args: ["search", "FR-012", "--section", "requirements", "--limit", "5"],
      expectedEnvelope: (mode) => {
        const results = searchPrd("FR-012", index, ["requirements"], 5);
        return wrapResponse("search_prd", mode, { query: "FR-012", count: results.length, results }, baselineBytes);
      }
    },
    {
      label: "get",
      args: ["get", "PTW-008"],
      expectedEnvelope: (mode) => wrapResponse("entity", mode, getEntityResult("PTW-008", load, index), baselineBytes)
    },
    {
      label: "links",
      args: ["links", "PTW-008"],
      expectedEnvelope: (mode) => {
        const linked = getLinkedEntitiesResult("PTW-008", load, index);
        const trace = buildTracePayload("PTW-008", index);
        const payload =
          mode === "full"
            ? { ...linked, trace }
            : {
                ...(wrapResponse("get_linked_entities", mode, linked, baselineBytes).payload as Record<string, unknown>),
                trace: wrapResponse("trace", mode, trace, baselineBytes).payload
              };
        return wrapResponse("links", mode, payload, baselineBytes);
      }
    },
    {
      label: "section",
      args: ["section", "project_tracking.pending_work"],
      expectedEnvelope: (mode) =>
        wrapResponse("section", mode, buildSectionPayload("project_tracking.pending_work", load, index), baselineBytes)
    },
    {
      label: "section --list",
      args: ["section", "--list"],
      expectedEnvelope: (mode) => {
        const sections = listAvailableSectionNames();
        return wrapResponse("section_list", mode, { count: sections.length, sections }, baselineBytes);
      }
    },
    {
      label: "summary",
      args: ["summary"],
      expectedEnvelope: (mode) => wrapResponse("summary", mode, buildSummaryPayload(load, index), baselineBytes)
    },
    {
      label: "summary --tracking",
      args: ["summary", "--tracking"],
      expectedEnvelope: (mode) =>
        wrapResponse("project_tracking", mode, buildProjectTrackingPayload(load, index), baselineBytes)
    },
    {
      label: "blockers",
      args: ["blockers"],
      expectedEnvelope: (mode) => wrapResponse("list_blockers", mode, listBlockersResult(load, index), baselineBytes)
    },
    {
      label: "questions",
      args: ["questions"],
      expectedEnvelope: (mode) => wrapResponse("list_open_questions", mode, listOpenQuestionsResult(load), baselineBytes)
    },
    {
      label: "decisions",
      args: ["decisions"],
      expectedEnvelope: (mode) => wrapResponse("list_proposed_decisions", mode, listProposedDecisionsResult(load), baselineBytes)
    },
    {
      label: "packet",
      args: [
        "packet",
        "--preset",
        "review",
        "--id",
        "FR-012",
        "--id",
        "PTW-008",
        "--section",
        "project_tracking.pending_work",
        "--goal",
        "Review slice",
        "--max-tokens",
        "2000"
      ],
      expectedEnvelope: (mode) =>
        wrapResponse(
          "build_agent_packet",
          mode,
          buildAgentPacketResult(load, index, ["FR-012", "PTW-008"], ["project_tracking.pending_work"], "Review slice", {
            preset: "review",
            maxTokens: 2000
          }),
          baselineBytes
        )
    },
    {
      label: "check",
      args: ["check"],
      expectedEnvelope: (mode) =>
        shapeCheckParity(
          mode,
          {
            ...serverSnapshot,
            activePrd: load.snapshot,
            activeIndex: index.snapshot
          },
          buildCompatibilityPayload(load),
          buildReadinessPayload(load, index),
          baselineBytes
        )
    }
  ];

  for (const mode of responseModes) {
    for (const testCase of cases) {
      const expected = testCase.expectedEnvelope(mode);

      const rawRes = await runCliSource([...testCase.args, "--mode", mode, "--no-metrics"], {
        cwd: project.projectRoot
      });
      const rawJson = assertSingleLineJsonStdout(rawRes);
      assert.deepEqual(
        normalizeVolatile(rawJson),
        normalizeVolatile(expected.payload),
        `${testCase.label} (${mode}, raw) parity mismatch`
      );

      const envRes = await runCliSource([...testCase.args, "--mode", mode, "--envelope", "--no-metrics"], {
        cwd: project.projectRoot
      });
      const envJson = assertSingleLineJsonStdout(envRes) as Record<string, unknown>;
      assert.deepEqual(
        normalizeVolatile(envJson),
        normalizeVolatile(expected),
        `${testCase.label} (${mode}, --envelope) parity mismatch`
      );
    }
  }
});

test("CLI links includes trace payload and packet preserves preset unresolved defaults and overrides", async (t) => {
  const project = await createCliProject("valid");
  t.after(project.cleanup);

  const linksCompact = assertSingleLineJsonStdout(
    await runCliSource(["links", "PTW-008", "--no-metrics"], { cwd: project.projectRoot })
  ) as Record<string, any>;
  assert.ok(linksCompact.trace, "links compact output must include trace");
  assert.equal(linksCompact.trace.selected_entity.id, "PTW-008");
  assert.ok(Array.isArray(linksCompact.trace.related_node_ids));

  const reviewDefault = assertSingleLineJsonStdout(
    await runCliSource(["packet", "--preset", "review", "--id", "FR-012", "--no-metrics"], { cwd: project.projectRoot })
  ) as Record<string, unknown>;
  assert.equal(reviewDefault.include_unresolved, true);

  const reviewNoUnresolved = assertSingleLineJsonStdout(
    await runCliSource(["packet", "--preset", "review", "--no-unresolved", "--id", "FR-012", "--no-metrics"], {
      cwd: project.projectRoot
    })
  ) as Record<string, unknown>;
  assert.equal(reviewNoUnresolved.include_unresolved, false);

  const implIncludeUnresolved = assertSingleLineJsonStdout(
    await runCliSource(["packet", "--preset=implementation", "--include-unresolved", "--id=FR-012", "--no-metrics"], {
      cwd: project.projectRoot
    })
  ) as Record<string, unknown>;
  assert.equal(implIncludeUnresolved.include_unresolved, true);

  const packetNoFlags = assertSingleLineJsonStdout(
    await runCliSource(["packet", "--no-metrics"], { cwd: project.projectRoot })
  ) as Record<string, unknown>;
  assert.equal(packetNoFlags.preset, "implementation");
  assert.equal(packetNoFlags.include_unresolved, false);
  assert.equal(packetNoFlags.max_tokens, 6000);
  assert.equal(packetNoFlags.goal, null);
  assert.deepEqual(packetNoFlags.selected_ids, []);
  assert.deepEqual(packetNoFlags.selected_sections, []);

  const triageDefault = assertSingleLineJsonStdout(
    await runCliSource(["packet", "--preset", "triage", "--id", "FR-012", "--no-metrics"], { cwd: project.projectRoot })
  ) as Record<string, unknown>;
  assert.equal(triageDefault.preset, "triage");
  assert.equal(triageDefault.include_unresolved, true);

  const triageNoUnresolved = assertSingleLineJsonStdout(
    await runCliSource(["packet", "--preset", "triage", "--no-unresolved", "--id", "FR-012", "--no-metrics"], {
      cwd: project.projectRoot
    })
  ) as Record<string, unknown>;
  assert.equal(triageNoUnresolved.preset, "triage");
  assert.equal(triageNoUnresolved.include_unresolved, false);

  const schemaChangeDefault = assertSingleLineJsonStdout(
    await runCliSource(["packet", "--preset", "schema_change", "--id", "FR-012", "--no-metrics"], {
      cwd: project.projectRoot
    })
  ) as Record<string, unknown>;
  assert.equal(schemaChangeDefault.preset, "schema_change");
  assert.equal(schemaChangeDefault.include_unresolved, false);

  const schemaChangeIncludeUnresolved = assertSingleLineJsonStdout(
    await runCliSource(["packet", "--preset", "schema_change", "--include-unresolved", "--id", "FR-012", "--no-metrics"], {
      cwd: project.projectRoot
    })
  ) as Record<string, unknown>;
  assert.equal(schemaChangeIncludeUnresolved.preset, "schema_change");
  assert.equal(schemaChangeIncludeUnresolved.include_unresolved, true);
});

test("CLI links reports broken trace links on broken_trace_links fixture", async (t) => {
  const project = await createCliProject("broken_trace_links");
  t.after(project.cleanup);

  const fullLinks = assertSingleLineJsonStdout(
    await runCliSource(["links", "PTW-008", "--mode", "full", "--no-metrics"], { cwd: project.projectRoot })
  ) as {
    trace: {
      broken_links: Array<{ target: string; valid: boolean }>;
      nodes: Array<{ id: string; kind: string }>;
    };
  };
  assert.ok(fullLinks.trace.broken_links.length > 0, "broken_trace_links must report broken_links");
  assert.ok(
    fullLinks.trace.broken_links.some((link) => link.target === "FR-999" && link.valid === false),
    "broken_links should reference invalid FR-999 target"
  );
  assert.ok(
    fullLinks.trace.nodes.some((node) => node.id === "FR-999" && node.kind === "missing"),
    "nodes should include missing FR-999 node"
  );

  const compactLinks = assertSingleLineJsonStdout(
    await runCliSource(["links", "PTW-008", "--no-metrics"], { cwd: project.projectRoot })
  ) as {
    trace: {
      broken_link_count: number;
      related_node_ids: string[];
    };
  };
  assert.ok(compactLinks.trace.broken_link_count > 0);
  assert.ok(compactLinks.trace.related_node_ids.includes("FR-999"));
});

test("CLI rejects invalid arguments with exit code 2, empty stdout, and single-line stderr", async (t) => {
  const project = await createCliProject("valid");
  t.after(project.cleanup);

  const badArgCases: Array<[string, string[]]> = [
    ["no command", []],
    ["unknown command", ["unknowncmd"]],
    ["unknown flag", ["summary", "--unknown-flag"]],
    ["missing option value (--mode)", ["summary", "--mode"]],
    ["missing option value (--prd)", ["--prd"]],
    ["empty --prd space", ["--prd", "", "summary"]],
    ["empty --prd equals", ["--prd=", "summary"]],
    ["invalid --mode", ["summary", "--mode", "xml"]],
    ["empty --mode", ["summary", "--mode="]],
    ["--limit float", ["search", "FR-012", "--limit", "1.5"]],
    ["--limit trailing alpha", ["search", "FR-012", "--limit", "10abc"]],
    ["--limit below min", ["search", "FR-012", "--limit", "0"]],
    ["--limit above max", ["search", "FR-012", "--limit", "26"]],
    ["--max-tokens float", ["packet", "--max-tokens", "256.5"]],
    ["--max-tokens trailing alpha", ["packet", "--max-tokens", "500px"]],
    ["--max-tokens below min", ["packet", "--max-tokens", "255"]],
    ["--max-tokens above max", ["packet", "--max-tokens", "32001"]],
    ["invalid --preset", ["packet", "--preset", "invalid"]],
    ["--goal > 1000 chars", ["packet", "--goal", "g".repeat(1001)]],
    ["conflicting unresolved flags", ["packet", "--include-unresolved", "--no-unresolved"]],
    ["section --list with name", ["section", "--list", "meta"]],
    ["empty search text", ["search", ""]],
    ["empty get ID", ["get", ""]],
    ["empty links ID", ["links", ""]],
    ["empty section name", ["section", ""]],
    ["empty --section flag", ["search", "FR-012", "--section", ""]],
    ["empty --id flag", ["packet", "--id="]],
    ["missing positional for get", ["get"]],
    ["extra positional for summary", ["summary", "extra"]]
  ];

  for (const [label, args] of badArgCases) {
    const res = await runCliSource(args, { cwd: project.projectRoot });
    assertSingleLineError(res, 2);
    assert.ok(res.stderr.length > 0, `${label} should emit single-line stderr`);
  }
});

test("CLI returns exit 1 on blocked PRD for query commands and exit 0 for check", async (t) => {
  for (const variant of ["malformed_json", "schema_invalid", "unsupported_schema_version", "required_extension"] as const) {
    const project = await createCliProject(variant);
    t.after(project.cleanup);

    for (const queryArgs of [
      ["summary"],
      ["summary", "--tracking"],
      ["search", "FR-012"],
      ["get", "FR-012"],
      ["links", "PTW-008"],
      ["section", "project_tracking.pending_work"],
      ["section", "--list"],
      ["blockers"],
      ["questions"],
      ["decisions"],
      ["packet", "--id", "FR-012"]
    ]) {
      const queryRes = await runCliSource([...queryArgs, "--no-metrics"], { cwd: project.projectRoot });
      assertSingleLineError(queryRes, 1);
    }

    const checkRes = await runCliSource(["check", "--no-metrics"], { cwd: project.projectRoot });
    const checkJson = assertSingleLineJsonStdout(checkRes) as Record<string, any>;
    assert.equal(checkJson.server_info.activePrd.status, "blocked");
    assert.equal(checkJson.readiness.status, "blocked");
    if (variant === "malformed_json") {
      assert.ok(checkJson.server_info.activePrd.failureReasons.includes("parse_error"));
    }
    if (variant === "schema_invalid") {
      assert.ok(checkJson.server_info.activePrd.failureReasons.includes("schema_invalid"));
    }
  }
});

test("CLI returns exit 3 when entity ID or section name is not found", async (t) => {
  const project = await createCliProject("valid");
  t.after(project.cleanup);

  for (const args of [
    ["get", "FR-999999", "--no-metrics"],
    ["links", "FR-999999", "--no-metrics"],
    ["section", "nonexistent_section", "--no-metrics"],
    ["section", "toString", "--no-metrics"],
    ["section", "constructor", "--no-metrics"],
    ["section", "__proto__", "--no-metrics"]
  ]) {
    const res = await runCliSource(args, { cwd: project.projectRoot });
    assertSingleLineError(res, 3);
  }
});

test("CLI returns exit 4 on missing config, malformed config, missing PRD file, missing schemas, or metrics write failure", async (t) => {
  const emptyDir = await makeTempDir("prd-cli-exit4-");
  t.after(() => fs.rm(emptyDir, { recursive: true, force: true }));

  assertSingleLineError(await runCliSource(["summary", "--no-metrics"], { cwd: emptyDir }), 4);

  const malformedCfgDir = await makeTempDir("prd-cli-badcfg-");
  t.after(() => fs.rm(malformedCfgDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(malformedCfgDir, "prd.config.json"), "{");
  assertSingleLineError(await runCliSource(["summary", "--no-metrics"], { cwd: malformedCfgDir }), 4);
  assertSingleLineError(await runCliSource(["check", "--no-metrics"], { cwd: malformedCfgDir }), 4);

  const missingPrdProject = await createCliProject("valid");
  t.after(missingPrdProject.cleanup);
  await fs.rm(missingPrdProject.prdPath);
  assertSingleLineError(await runCliSource(["summary", "--no-metrics"], { cwd: missingPrdProject.projectRoot }), 4);
  assertSingleLineError(await runCliSource(["check", "--no-metrics"], { cwd: missingPrdProject.projectRoot }), 4);

  const noSchemaProject = await createCliProject("valid", { includeSchemas: false });
  t.after(noSchemaProject.cleanup);
  assertSingleLineError(await runCliSource(["summary", "--no-metrics"], { cwd: noSchemaProject.projectRoot }), 4);
  assertSingleLineError(await runCliSource(["check", "--no-metrics"], { cwd: noSchemaProject.projectRoot }), 4);

  const validProject = await createCliProject("valid");
  t.after(validProject.cleanup);
  const blockerFile = path.join(validProject.projectRoot, "not-a-dir");
  await fs.writeFile(blockerFile, "file");
  const unwritableMetricsRes = await runCliSource(["summary"], {
    cwd: validProject.projectRoot,
    env: { PRD_MCP_METRICS_PATH: path.join(blockerFile, "metrics.jsonl") }
  });
  assertSingleLineError(unwritableMetricsRes, 4);
});

test("CLI records redacted JSONL metrics and respects --no-metrics", async (t) => {
  const project = await createCliProject("valid");
  t.after(project.cleanup);

  const secretQuery = "SECRET_QUERY_PHRASE_42";
  const secretGoal = "SECRET_GOAL_PHRASE_99";

  assertSingleLineJsonStdout(
    await runCliSource(["search", secretQuery], { cwd: project.projectRoot })
  );
  assertSingleLineJsonStdout(
    await runCliSource(["packet", "--id", "FR-012", "--goal", secretGoal], { cwd: project.projectRoot })
  );

  const rawMetrics = await fs.readFile(project.metricsPath, "utf8");
  assert.equal(rawMetrics.includes(secretQuery), false, "metrics file must never contain query text");
  assert.equal(rawMetrics.includes(secretGoal), false, "metrics file must never contain goal text");

  const events = rawMetrics
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, any>);

  assert.equal(events.length, 2);
  for (const event of events) {
    assert.equal(event.schema, "prd.mcp.metric.v1");
    assert.equal(event.transport, "cli");
    assert.equal(event.request.channel, "cli");
    assert.ok(typeof event.response.json_bytes === "number" && event.response.json_bytes > 0);
    assert.ok(typeof event.response.approx_tokens === "number" && event.response.approx_tokens > 0);
  }
  assert.equal(events[0].request.input.query_length, secretQuery.length);
  assert.ok(events[0].request.input.redacted_fields.includes("query"));
  assert.equal(events[1].request.input.goal_length, secretGoal.length);
  assert.ok(events[1].request.input.redacted_fields.includes("goal"));

  const skippedMetricsDir = path.join(project.projectRoot, "skipped-metrics");
  const skippedMetricsPath = path.join(skippedMetricsDir, "cli.jsonl");
  assertSingleLineJsonStdout(
    await runCliSource(["summary", "--no-metrics"], {
      cwd: project.projectRoot,
      env: { PRD_MCP_METRICS_PATH: skippedMetricsPath }
    })
  );
  await assert.rejects(() => fs.access(skippedMetricsDir));
});

test("CLI redacts user targets and not-found/blocked errors in JSONL metrics for get, links, and section", async (t) => {
  const validProject = await createCliProject("valid");
  t.after(validProject.cleanup);

  const secretId = "SECRET_ID_42";
  // No spaces: it must be dropped because it is unknown, not because of its shape.
  const secretSection = "SECRET_SECTION_42";

  assertSingleLineJsonStdout(await runCliSource(["get", "PTW-008"], { cwd: validProject.projectRoot }));
  assertSingleLineJsonStdout(await runCliSource(["links", "PTW-008"], { cwd: validProject.projectRoot }));
  assertSingleLineJsonStdout(
    await runCliSource(["section", "project_tracking.pending_work"], { cwd: validProject.projectRoot })
  );

  const getNotFoundStderr = assertSingleLineError(
    await runCliSource(["get", secretId], { cwd: validProject.projectRoot }),
    3
  );
  assert.ok(getNotFoundStderr.includes(`Entity ${secretId} not found.`));

  const linksNotFoundStderr = assertSingleLineError(
    await runCliSource(["links", secretId], { cwd: validProject.projectRoot }),
    3
  );
  assert.ok(linksNotFoundStderr.includes(`Entity ${secretId} not found.`));

  const sectionNotFoundStderr = assertSingleLineError(
    await runCliSource(["section", secretSection], { cwd: validProject.projectRoot }),
    3
  );
  assert.ok(sectionNotFoundStderr.includes(`Section ${secretSection} not found.`));

  const rawValidMetrics = await fs.readFile(validProject.metricsPath, "utf8");
  assert.equal(rawValidMetrics.includes(secretId), false, "metrics file must never contain secret entity ID");
  assert.equal(rawValidMetrics.includes(secretSection), false, "metrics file must never contain secret section name");

  const validEvents = rawValidMetrics
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, any>);
  assert.equal(validEvents.length, 6);

  assert.equal(validEvents[0].request.target, "get");
  assert.equal(validEvents[0].outcome.status, "success");
  assert.equal(validEvents[1].request.target, "links");
  assert.equal(validEvents[1].outcome.status, "success");
  assert.equal(validEvents[2].request.target, "section");
  assert.equal(validEvents[2].outcome.status, "success");

  assert.equal(validEvents[3].request.target, "get");
  assert.equal(validEvents[3].outcome.status, "error");
  assert.equal(validEvents[3].outcome.error_message, "Entity not found.");
  assert.equal(validEvents[3].request.input.id, null);

  assert.equal(validEvents[4].request.target, "links");
  assert.equal(validEvents[4].outcome.status, "error");
  assert.equal(validEvents[4].outcome.error_message, "Entity not found.");
  assert.equal(validEvents[4].request.input.id, null);

  assert.equal(validEvents[5].request.target, "section");
  assert.equal(validEvents[5].outcome.status, "error");
  assert.equal(validEvents[5].outcome.error_message, "Section not found.");
  assert.deepEqual(validEvents[5].request.input.sections, []);

  for (const variant of ["malformed_json", "schema_invalid"] as const) {
    const blockedProject = await createCliProject(variant);
    t.after(blockedProject.cleanup);

    assertSingleLineError(await runCliSource(["get", secretId], { cwd: blockedProject.projectRoot }), 1);
    assertSingleLineError(await runCliSource(["links", secretId], { cwd: blockedProject.projectRoot }), 1);
    assertSingleLineError(await runCliSource(["section", secretSection], { cwd: blockedProject.projectRoot }), 1);

    const rawBlockedMetrics = await fs.readFile(blockedProject.metricsPath, "utf8");
    assert.equal(rawBlockedMetrics.includes(secretId), false, `${variant} metrics must not contain secret entity ID`);
    assert.equal(
      rawBlockedMetrics.includes(secretSection),
      false,
      `${variant} metrics must not contain secret section name`
    );

    const blockedEvents = rawBlockedMetrics
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, any>);
    assert.equal(blockedEvents.length, 3);

    assert.equal(blockedEvents[0].request.target, "get");
    assert.equal(blockedEvents[0].outcome.status, "error");
    assert.ok(blockedEvents[0].outcome.error_message.startsWith("PRD is blocked ("));
    assert.equal(blockedEvents[0].request.input.id, null);

    assert.equal(blockedEvents[1].request.target, "links");
    assert.equal(blockedEvents[1].outcome.status, "error");
    assert.ok(blockedEvents[1].outcome.error_message.startsWith("PRD is blocked ("));
    assert.equal(blockedEvents[1].request.input.id, null);

    assert.equal(blockedEvents[2].request.target, "section");
    assert.equal(blockedEvents[2].outcome.status, "error");
    assert.ok(blockedEvents[2].outcome.error_message.startsWith("PRD is blocked ("));
    assert.deepEqual(blockedEvents[2].request.input.sections, []);
  }
});

// -----------------------------------------------------------------------------
// 3. Bundled CLI verification (plugins/prd-context/cli/prd.mjs)
// -----------------------------------------------------------------------------

test("bundled CLI prd.mjs has clean header, excludes @modelcontextprotocol/sdk and zod, and runs standalone when copied", async (t) => {
  const bundleText = await fs.readFile(cliBundlePath, "utf8");

  assert.ok(bundleText.startsWith("#!/usr/bin/env node\n"), "bundle must start with shebang");
  assert.equal(bundleText.indexOf("#!/usr/bin/env node", 1), -1, "bundle must not have duplicate shebang");
  assert.ok(
    bundleText.startsWith(`#!/usr/bin/env node\n// prd-viewer-cli v${mcpPkg.version} (engines: node >=20.19.0)\n`),
    "bundle must include version header comment after shebang"
  );

  assert.equal(bundleText.includes("@modelcontextprotocol/sdk"), false, "bundle must not contain @modelcontextprotocol/sdk");
  assert.equal(bundleText.includes("McpServer"), false, "bundle must not contain McpServer");
  assert.equal(bundleText.includes("McpError"), false, "bundle must not contain McpError");
  assert.equal(/\bZodError\b/.test(bundleText), false, "bundle must not contain ZodError");
  assert.equal(/node_modules\/zod\b/.test(bundleText), false, "bundle must not bundle node_modules/zod");
  assert.equal(/["']zod["']/.test(bundleText), false, "bundle must not reference zod package");
  assert.equal(bundleText.includes("zod/v"), false, "bundle must not bundle zod internals");

  const isolatedCliDir = await makeTempDir("prd-cli-bundle-bin-");
  const outsideCwd = await makeTempDir("prd-cli-outside-");
  const project = await createCliProject("valid");
  t.after(async () => {
    await Promise.all([
      fs.rm(isolatedCliDir, { recursive: true, force: true }),
      fs.rm(outsideCwd, { recursive: true, force: true }),
      project.cleanup()
    ]);
  });

  const copiedBundle = path.join(isolatedCliDir, "prd.mjs");
  await fs.copyFile(cliBundlePath, copiedBundle);

  const versionRes = await runNode([copiedBundle, "--version"], outsideCwd);
  assert.equal(versionRes.exitCode, 0);
  assert.equal(versionRes.stdout.trim(), mcpPkg.version);

  const helpRes = await runNode([copiedBundle, "--help"], outsideCwd);
  assert.equal(helpRes.exitCode, 0);
  assert.ok(helpRes.stdout.includes("summary"));

  const commands: string[][] = [
    ["summary"],
    ["summary", "--tracking"],
    ["search", "FR-012"],
    ["get", "FR-012"],
    ["links", "PTW-008"],
    ["section", "project_tracking.pending_work"],
    ["section", "--list"],
    ["blockers"],
    ["questions"],
    ["decisions"],
    ["packet", "--id", "FR-012", "--preset", "implementation"],
    ["check"]
  ];

  for (const cmdArgs of commands) {
    const [bundleRawRes, sourceRawRes] = await Promise.all([
      runNode([copiedBundle, ...cmdArgs, "--no-metrics"], project.projectRoot),
      runCliSource([...cmdArgs, "--no-metrics"], { cwd: project.projectRoot })
    ]);
    assert.deepEqual(
      normalizeVolatile(assertSingleLineJsonStdout(bundleRawRes)),
      normalizeVolatile(assertSingleLineJsonStdout(sourceRawRes)),
      `bundle vs source raw parity mismatch for ${cmdArgs.join(" ")}`
    );

    const [bundleEnvRes, sourceEnvRes] = await Promise.all([
      runNode([copiedBundle, ...cmdArgs, "--envelope", "--no-metrics"], project.projectRoot),
      runCliSource([...cmdArgs, "--envelope", "--no-metrics"], { cwd: project.projectRoot })
    ]);
    assert.deepEqual(
      normalizeVolatile(assertSingleLineJsonStdout(bundleEnvRes)),
      normalizeVolatile(assertSingleLineJsonStdout(sourceEnvRes)),
      `bundle vs source --envelope parity mismatch for ${cmdArgs.join(" ")}`
    );
  }

  for (const errCase of [
    { args: ["unknowncmd"], exitCode: 2 },
    { args: ["summary", "--unknown-flag"], exitCode: 2 },
    { args: ["get", "FR-999999", "--no-metrics"], exitCode: 3 },
    { args: ["section", "nonexistent_section", "--no-metrics"], exitCode: 3 }
  ]) {
    const [bundleErrRes, sourceErrRes] = await Promise.all([
      runNode([copiedBundle, ...errCase.args], project.projectRoot),
      runCliSource(errCase.args, { cwd: project.projectRoot })
    ]);
    assertSingleLineError(bundleErrRes, errCase.exitCode);
    assertSingleLineError(sourceErrRes, errCase.exitCode);
  }

  const blockedProject = await createCliProject("malformed_json");
  t.after(blockedProject.cleanup);
  const [bundleBlockedRes, sourceBlockedRes] = await Promise.all([
    runNode([copiedBundle, "summary", "--no-metrics"], blockedProject.projectRoot),
    runCliSource(["summary", "--no-metrics"], { cwd: blockedProject.projectRoot })
  ]);
  assertSingleLineError(bundleBlockedRes, 1);
  assertSingleLineError(sourceBlockedRes, 1);

  const externalInvocation = await runNode(
    [copiedBundle, "summary", "--prd", project.prdPath, "--no-metrics"],
    outsideCwd
  );
  const externalJson = assertSingleLineJsonStdout(externalInvocation) as Record<string, unknown>;
  assert.equal(externalJson.status, "valid");
});

test("esbuild standalone CLI bundle resolves CLI_VERSION without nearby package.json", async (t) => {
  const tempBundleDir = await makeTempDir("prd-cli-esbuild-standalone-");
  const outsideCwd = await makeTempDir("prd-cli-esbuild-outside-");
  t.after(async () => {
    await Promise.all([
      fs.rm(tempBundleDir, { recursive: true, force: true }),
      fs.rm(outsideCwd, { recursive: true, force: true })
    ]);
  });

  const standaloneBundle = path.join(tempBundleDir, "prd.mjs");
  esbuild.buildSync({
    entryPoints: [cliEntryPath],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outfile: standaloneBundle,
    define: {
      __PRD_CLI_VERSION__: JSON.stringify(mcpPkg.version)
    }
  });

  for (const flag of ["--version", "-v"]) {
    const res = await runNode([standaloneBundle, flag], outsideCwd);
    assert.equal(res.exitCode, 0);
    assert.equal(res.stderr, "");
    assert.equal(res.stdout.trim(), mcpPkg.version);
  }
});

test("metrics record only known section names from --section", async (t) => {
  const project = await createCliProject("valid");
  t.after(project.cleanup);

  for (const command of [["search", "a"], ["packet", "--id", "FR-012"]]) {
    await runCliSource([...command, "--section", "SECRET_SECTION_43"], { cwd: project.projectRoot });
  }

  const rawMetrics = await fs.readFile(project.metricsPath, "utf8");
  assert.equal(rawMetrics.includes("SECRET_SECTION_43"), false);
});
