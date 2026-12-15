import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PLANNED_RESOURCES, PLANNED_TOOLS, RESPONSE_MODES } from "./surface.js";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DEFAULT_PRD_RELATIVE_PATH = path.join("viewer", "PRD_web_ui.json");
const DEFAULT_METRICS_RELATIVE_PATH = path.join(".metrics", "prd_viewer_mcp.jsonl");
const DEFAULT_HTTP_HOST = "127.0.0.1";
const DEFAULT_HTTP_PORT = 3334;
const DEFAULT_HTTP_PATH = "/mcp";
const PROJECT_CONFIG_NAME = "prd.config.json";
const LOCAL_HOSTNAMES = ["localhost", "127.0.0.1", "::1", "[::1]"] as const;

export type PrdMcpTransport = "stdio" | "http";

export type PrdMcpHttpConfig = {
  host: string;
  port: number;
  path: string;
  allowedHosts: string[];
  allowedOrigins: string[];
  url: string;
};

export type PrdMcpConfig = {
  repoRoot: string;
  prdPath: string;
  metricsPath: string;
  transport: PrdMcpTransport;
  mode: "local-read-only";
  plannedResources: readonly string[];
  plannedTools: readonly string[];
  responseModes: readonly string[];
  http: PrdMcpHttpConfig | null;
};

type ServerInfoSnapshot = PrdMcpConfig & {
  prdExists: boolean;
  metricsDirectoryExists: boolean;
};

export type ResolveCliConfigOptions = {
  prdArg?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
};

type CliConfigFileValues = {
  prdPath?: string;
  metricsPath?: string;
};

function resolveRepoRelativePath(repoRoot: string, candidate: string): string {
  return path.isAbsolute(candidate) ? candidate : path.resolve(repoRoot, candidate);
}

export function resolveConfig(env: NodeJS.ProcessEnv = process.env): PrdMcpConfig {
  const root = env.PRD_PROJECT_ROOT ? path.resolve(env.PRD_PROJECT_ROOT) : repoRoot();
  const transport = readTransport(env.PRD_MCP_TRANSPORT);
  const prdPath = resolveRepoRelativePath(root, env.PRD_PATH ?? DEFAULT_PRD_RELATIVE_PATH);
  const metricsPath = resolveRepoRelativePath(root, env.PRD_MCP_METRICS_PATH ?? DEFAULT_METRICS_RELATIVE_PATH);
  const http = transport === "http" ? readHttpConfig(env) : null;

  return {
    repoRoot: root,
    prdPath,
    metricsPath,
    transport,
    mode: "local-read-only",
    plannedResources: PLANNED_RESOURCES,
    plannedTools: PLANNED_TOOLS,
    responseModes: RESPONSE_MODES,
    http
  };
}

export async function resolveConfigFromProjectRoots(
  rootUris: string[],
  env: NodeJS.ProcessEnv = process.env
): Promise<PrdMcpConfig> {
  if (env.PRD_PATH) {
    return resolveConfig(env);
  }

  const candidates = [
    env.PRD_PROJECT_ROOT,
    ...rootUris.map(filePathFromUri).filter((value): value is string => value !== null),
    env.INIT_CWD,
    env.PWD
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    const projectRoot = await findProjectRoot(candidate);
    if (projectRoot) {
      return resolveProjectConfig(projectRoot, env);
    }
  }

  throw new Error(
    "No prd.config.json was found for the active project. Open a PRD project or run the PRD project initializer."
  );
}

export async function resolveProjectConfig(
  projectRoot: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<PrdMcpConfig> {
  const configPath = path.join(projectRoot, PROJECT_CONFIG_NAME);
  const document = JSON.parse(await fs.readFile(configPath, "utf8")) as Record<string, unknown>;
  const prd = asRecord(document.prd);
  const metrics = asRecord(document.metrics);
  const prdPath = readPath(prd?.path, "PRD.json", "prd.path");
  const metricsPath = readPath(
    metrics?.path,
    DEFAULT_METRICS_RELATIVE_PATH,
    "metrics.path"
  );

  return resolveConfig({
    ...env,
    PRD_PROJECT_ROOT: projectRoot,
    PRD_PATH: prdPath,
    PRD_MCP_METRICS_PATH: metricsPath,
    PRD_MCP_TRANSPORT: env.PRD_MCP_TRANSPORT ?? "stdio"
  });
}

async function inferProjectFromPrdPath(
  prdPath: string,
  fallbackRoot: string,
  fallbackConfig: CliConfigFileValues
): Promise<{ projectRoot: string; configValues: CliConfigFileValues }> {
  const prdDir = path.dirname(prdPath);
  const inferredConfigRoot = await findProjectRoot(prdDir);
  if (inferredConfigRoot) {
    return {
      projectRoot: inferredConfigRoot,
      configValues: await readCliProjectConfig(path.join(inferredConfigRoot, PROJECT_CONFIG_NAME))
    };
  }

  const inferredSchemaRoot = await findSchemaRoot(prdDir);
  if (inferredSchemaRoot) {
    return {
      projectRoot: inferredSchemaRoot,
      configValues: {}
    };
  }

  let realPrdDir: string | null = null;
  try {
    realPrdDir = path.dirname(await fs.realpath(prdPath));
  } catch {
    realPrdDir = null;
  }

  if (realPrdDir && realPrdDir !== prdDir) {
    const realConfigRoot = await findProjectRoot(realPrdDir);
    if (realConfigRoot) {
      return {
        projectRoot: realConfigRoot,
        configValues: await readCliProjectConfig(path.join(realConfigRoot, PROJECT_CONFIG_NAME))
      };
    }
    const realSchemaRoot = await findSchemaRoot(realPrdDir);
    if (realSchemaRoot) {
      return {
        projectRoot: realSchemaRoot,
        configValues: {}
      };
    }
  }

  return {
    projectRoot: fallbackRoot,
    configValues: fallbackConfig
  };
}

export async function resolveCliConfig(
  options: ResolveCliConfigOptions = {}
): Promise<PrdMcpConfig> {
  const env = options.env ?? process.env;
  const envPrdPath = normalizeEnvValue(env.PRD_PATH);
  const envMetricsPath = normalizeEnvValue(env.PRD_MCP_METRICS_PATH);
  const envProjectRoot = normalizeEnvValue(env.PRD_PROJECT_ROOT);
  const prdOverride = options.prdArg?.trim() ? options.prdArg.trim() : undefined;
  const cwd = path.resolve(options.cwd ?? process.cwd());

  let baseProjectRoot: string | null = null;
  let baseConfigValues: CliConfigFileValues = {};

  if (envProjectRoot) {
    baseProjectRoot = path.resolve(envProjectRoot);
    const configPath = path.join(baseProjectRoot, PROJECT_CONFIG_NAME);
    if (await pathExists(configPath)) {
      baseConfigValues = await readCliProjectConfig(configPath);
    }
  } else {
    const discoveredRoot = await findProjectRoot(cwd);
    if (discoveredRoot) {
      baseProjectRoot = discoveredRoot;
      baseConfigValues = await readCliProjectConfig(path.join(discoveredRoot, PROJECT_CONFIG_NAME));
    }
  }

  let projectRoot: string;
  let configValues: CliConfigFileValues = {};
  let prdPath: string;

  if (prdOverride) {
    prdPath = path.isAbsolute(prdOverride) ? prdOverride : path.resolve(cwd, prdOverride);
    const inferred = await inferProjectFromPrdPath(
      prdPath,
      baseProjectRoot ?? cwd,
      baseProjectRoot ? baseConfigValues : {}
    );
    projectRoot = inferred.projectRoot;
    configValues = inferred.configValues;
  } else if (baseProjectRoot) {
    projectRoot = baseProjectRoot;
    configValues = baseConfigValues;
    const prdCandidate = envPrdPath ?? configValues.prdPath ?? "PRD.json";
    prdPath = resolveRepoRelativePath(projectRoot, prdCandidate);
  } else if (envPrdPath) {
    prdPath = path.isAbsolute(envPrdPath) ? envPrdPath : path.resolve(cwd, envPrdPath);
    const inferred = await inferProjectFromPrdPath(prdPath, cwd, {});
    projectRoot = inferred.projectRoot;
    configValues = inferred.configValues;
  } else {
    throw new Error(
      "No prd.config.json was found for the active project. Pass --prd <path>, set PRD_PATH, or run inside a project containing prd.config.json."
    );
  }

  const metricsCandidate = envMetricsPath ?? configValues.metricsPath ?? DEFAULT_METRICS_RELATIVE_PATH;
  const metricsPath = resolveRepoRelativePath(projectRoot, metricsCandidate);

  return {
    repoRoot: projectRoot,
    prdPath,
    metricsPath,
    transport: "stdio",
    mode: "local-read-only",
    plannedResources: PLANNED_RESOURCES,
    plannedTools: PLANNED_TOOLS,
    responseModes: RESPONSE_MODES,
    http: null
  };
}

export function repoRoot(): string {
  return REPO_ROOT;
}

async function findProjectRoot(start: string): Promise<string | null> {
  let current = path.resolve(start);

  try {
    if (!(await fs.stat(current)).isDirectory()) {
      current = path.dirname(current);
    }
  } catch {
    return null;
  }

  while (true) {
    if (await pathExists(path.join(current, PROJECT_CONFIG_NAME))) {
      return current;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

async function findSchemaRoot(start: string): Promise<string | null> {
  let current = path.resolve(start);

  try {
    if (!(await fs.stat(current)).isDirectory()) {
      current = path.dirname(current);
    }
  } catch {
    return null;
  }

  while (true) {
    const [hasStrict, hasVersions] = await Promise.all([
      pathExists(path.join(current, "schema.strict.json")),
      pathExists(path.join(current, "schema.versions.json"))
    ]);
    if (hasStrict && hasVersions) {
      return current;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

async function readCliProjectConfig(configPath: string): Promise<CliConfigFileValues> {
  const raw = await fs.readFile(configPath, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  const document = asRecord(parsed);
  if (!document) {
    throw new Error(`${PROJECT_CONFIG_NAME} must contain a JSON object.`);
  }

  if (document.prd !== undefined && asRecord(document.prd) === null) {
    throw new Error(`prd in ${PROJECT_CONFIG_NAME} must be an object.`);
  }
  if (document.metrics !== undefined && asRecord(document.metrics) === null) {
    throw new Error(`metrics in ${PROJECT_CONFIG_NAME} must be an object.`);
  }

  const prd = asRecord(document.prd);
  const metrics = asRecord(document.metrics);

  return {
    prdPath: readOptionalConfigPath(prd?.path, "prd.path"),
    metricsPath: readOptionalConfigPath(metrics?.path, "metrics.path")
  };
}

function readOptionalConfigPath(value: unknown, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${field} in ${PROJECT_CONFIG_NAME} must be a non-empty string.`);
  }
  return value;
}

function normalizeEnvValue(value: string | undefined): string | undefined {
  return value?.trim() ? value.trim() : undefined;
}

function filePathFromUri(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "file:" ? fileURLToPath(url) : null;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readPath(value: unknown, fallback: string, field: string): string {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${field} in ${PROJECT_CONFIG_NAME} must be a non-empty string.`);
  }
  return value;
}

export async function getServerInfoSnapshot(config: PrdMcpConfig): Promise<ServerInfoSnapshot> {
  const [prdExists, metricsDirectoryExists] = await Promise.all([
    pathExists(config.prdPath),
    pathExists(path.dirname(config.metricsPath))
  ]);

  return {
    ...config,
    prdExists,
    metricsDirectoryExists
  };
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function isLocalHostname(value: string): boolean {
  return LOCAL_HOSTNAMES.includes(value as (typeof LOCAL_HOSTNAMES)[number]);
}

function readTransport(value: string | undefined): PrdMcpTransport {
  if (value === "http") {
    return "http";
  }

  return "stdio";
}

function readHttpConfig(env: NodeJS.ProcessEnv): PrdMcpHttpConfig {
  const host = env.PRD_MCP_HTTP_HOST ?? DEFAULT_HTTP_HOST;
  if (!isLocalHostname(host)) {
    throw new Error(`PRD_MCP_HTTP_HOST must stay on localhost; received ${host}`);
  }

  const port = readPort(env.PRD_MCP_HTTP_PORT);
  const pathValue = normalizeHttpPath(env.PRD_MCP_HTTP_PATH ?? DEFAULT_HTTP_PATH);
  const allowedOrigins = readCsv(env.PRD_MCP_HTTP_ALLOWED_ORIGINS);
  const allowedHosts = [...new Set(LOCAL_HOSTNAMES)];

  return {
    host,
    port,
    path: pathValue,
    allowedHosts,
    allowedOrigins,
    url: `http://${formatHttpHost(host)}:${port}${pathValue}`
  };
}

function readPort(value: string | undefined): number {
  if (!value) {
    return DEFAULT_HTTP_PORT;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`PRD_MCP_HTTP_PORT must be an integer between 0 and 65535; received ${value}`);
  }

  return parsed;
}

function normalizeHttpPath(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith("/")) {
    throw new Error(`PRD_MCP_HTTP_PATH must start with '/'; received ${value}`);
  }

  return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
}

function readCsv(value: string | undefined): string[] {
  if (!value) {
    return [];
  }

  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function formatHttpHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}
