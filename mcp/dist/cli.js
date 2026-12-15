import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { getServerInfoSnapshot, resolveCliConfig } from "./config.js";
import { MetricsRecorder } from "./metrics.js";
import { PrdIndexStore } from "./prd-index.js";
import { PrdLoader } from "./prd-loader.js";
import { buildCompatibilityPayload, buildProjectTrackingPayload, buildReadinessPayload, buildSectionPayload, buildSummaryPayload, buildTracePayload, listAvailableSectionNames } from "./resources.js";
import { responseModes, wrapResponse } from "./response-modes.js";
import { agentPacketPresets, buildAgentPacketResult, getEntityResult, getLinkedEntitiesResult, listBlockersResult, listOpenQuestionsResult, listProposedDecisionsResult, searchPrd } from "./tools.js";
function resolveCliVersion() {
    if (typeof __PRD_CLI_VERSION__ === "string" && __PRD_CLI_VERSION__.length > 0) {
        return __PRD_CLI_VERSION__;
    }
    const pkgUrl = new URL("../package.json", import.meta.url);
    const pkg = JSON.parse(readFileSync(pkgUrl, "utf8"));
    if (typeof pkg.version === "string" && pkg.version.length > 0) {
        return pkg.version;
    }
    throw new Error("Unable to determine CLI version from mcp/package.json.");
}
const CLI_VERSION = resolveCliVersion();
const COMMAND_NAMES = [
    "search",
    "get",
    "links",
    "section",
    "summary",
    "blockers",
    "questions",
    "decisions",
    "packet",
    "check"
];
class CliError extends Error {
    exitCode;
    constructor(exitCode, message) {
        super(message);
        this.exitCode = exitCode;
        this.name = "CliError";
    }
}
const VALUE_FLAGS = new Set([
    "--prd",
    "--mode",
    "--limit",
    "--section",
    "--preset",
    "--id",
    "--goal",
    "--max-tokens"
]);
const BOOLEAN_FLAGS = new Set([
    "--help",
    "-h",
    "--version",
    "-v",
    "--envelope",
    "--no-metrics",
    "--list",
    "--tracking",
    "--include-unresolved",
    "--no-unresolved"
]);
function renderHelp() {
    return [
        `prd v${CLI_VERSION} - Standalone PRD query & validation CLI`,
        "",
        "Usage:",
        "  prd <command> [options]",
        "",
        "Commands:",
        "  search <text> [--section <s>]... [--limit 1..25]   Search entities and sections",
        "  get <ID>                                         Get one entity with links",
        "  links <ID>                                       Get linked entities and trace graph",
        "  section <name> | section --list                  Read one section or list section names",
        "  summary [--tracking]                             Read PRD summary or project tracking",
        "  blockers                                         List project-tracking blockers",
        "  questions                                        List unresolved open questions",
        "  decisions                                        List proposed decisions",
        "  packet [options]                                 Build a token-budgeted agent packet",
        "    [--preset implementation|review|triage|schema_change]",
        "    [--id <ID>]... [--section <s>]... [--goal <text>]",
        "    [--max-tokens 256..32000] [--include-unresolved|--no-unresolved]",
        "  check                                            Report server info, compatibility, readiness",
        "",
        "Global options:",
        "  --prd <path>        Override PRD file path",
        "  --mode <mode>       compact | standard | full (default: compact)",
        "  --envelope          Wrap output in ResponseEnvelope",
        "  --no-metrics        Disable JSONL metrics recording",
        "  -h, --help          Show this help message",
        "  -v, --version       Show CLI version"
    ].join("\n");
}
function parseStrictInteger(raw, flagName, min, max) {
    if (!/^\d+$/.test(raw)) {
        throw new CliError(2, `${flagName} must be an integer between ${min} and ${max}; received ${JSON.stringify(raw)}.`);
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < min || value > max) {
        throw new CliError(2, `${flagName} must be between ${min} and ${max}; received ${raw}.`);
    }
    return value;
}
function parseArgs(argv) {
    let showHelp = false;
    let showVersion = false;
    let prdArg;
    let mode = "compact";
    let envelope = false;
    let noMetrics = false;
    const sections = [];
    let limit = 10;
    let listSections = false;
    let tracking = false;
    let preset;
    const ids = [];
    let goal = null;
    let maxTokens;
    let sawIncludeUnresolved = false;
    let sawNoUnresolved = false;
    const usedCommandFlags = new Set();
    const positionals = [];
    let afterDoubleDash = false;
    for (let i = 0; i < argv.length; i += 1) {
        const token = argv[i];
        if (!afterDoubleDash && token === "--") {
            afterDoubleDash = true;
            continue;
        }
        if (!afterDoubleDash && token.startsWith("-") && token !== "-") {
            const eqIndex = token.indexOf("=");
            const flag = eqIndex === -1 ? token : token.slice(0, eqIndex);
            const inlineValue = eqIndex === -1 ? undefined : token.slice(eqIndex + 1);
            if (BOOLEAN_FLAGS.has(flag)) {
                if (inlineValue !== undefined) {
                    throw new CliError(2, `Flag ${flag} does not accept a value.`);
                }
                switch (flag) {
                    case "--help":
                    case "-h":
                        showHelp = true;
                        break;
                    case "--version":
                    case "-v":
                        showVersion = true;
                        break;
                    case "--envelope":
                        envelope = true;
                        break;
                    case "--no-metrics":
                        noMetrics = true;
                        break;
                    case "--list":
                        listSections = true;
                        usedCommandFlags.add("--list");
                        break;
                    case "--tracking":
                        tracking = true;
                        usedCommandFlags.add("--tracking");
                        break;
                    case "--include-unresolved":
                        sawIncludeUnresolved = true;
                        usedCommandFlags.add("--include-unresolved");
                        break;
                    case "--no-unresolved":
                        sawNoUnresolved = true;
                        usedCommandFlags.add("--no-unresolved");
                        break;
                }
                continue;
            }
            if (VALUE_FLAGS.has(flag)) {
                let value;
                if (inlineValue !== undefined) {
                    value = inlineValue;
                }
                else {
                    if (i + 1 >= argv.length) {
                        throw new CliError(2, `Missing value for ${flag}.`);
                    }
                    i += 1;
                    value = argv[i];
                }
                switch (flag) {
                    case "--prd":
                        if (value.trim().length === 0) {
                            throw new CliError(2, "--prd must not be empty.");
                        }
                        prdArg = value;
                        break;
                    case "--mode":
                        if (!responseModes.includes(value)) {
                            throw new CliError(2, `--mode must be one of ${responseModes.join(", ")}; received ${JSON.stringify(value)}.`);
                        }
                        mode = value;
                        break;
                    case "--limit":
                        usedCommandFlags.add("--limit");
                        limit = parseStrictInteger(value, "--limit", 1, 25);
                        break;
                    case "--section":
                        usedCommandFlags.add("--section");
                        if (value.length === 0) {
                            throw new CliError(2, "--section must not be empty.");
                        }
                        sections.push(value);
                        break;
                    case "--preset":
                        usedCommandFlags.add("--preset");
                        if (!agentPacketPresets.includes(value)) {
                            throw new CliError(2, `--preset must be one of ${agentPacketPresets.join(", ")}; received ${JSON.stringify(value)}.`);
                        }
                        preset = value;
                        break;
                    case "--id":
                        usedCommandFlags.add("--id");
                        if (value.length === 0) {
                            throw new CliError(2, "--id must not be empty.");
                        }
                        ids.push(value);
                        break;
                    case "--goal":
                        usedCommandFlags.add("--goal");
                        if (value.length > 1000) {
                            throw new CliError(2, "--goal must be at most 1000 characters.");
                        }
                        goal = value;
                        break;
                    case "--max-tokens":
                        usedCommandFlags.add("--max-tokens");
                        maxTokens = parseStrictInteger(value, "--max-tokens", 256, 32000);
                        break;
                }
                continue;
            }
            throw new CliError(2, `Unknown option: ${flag}.`);
        }
        positionals.push(token);
    }
    if (showHelp) {
        return { kind: "help" };
    }
    if (showVersion) {
        return { kind: "version" };
    }
    if (positionals.length === 0) {
        throw new CliError(2, "Missing command. Run with --help for usage.");
    }
    const rawCommand = positionals[0];
    if (!COMMAND_NAMES.includes(rawCommand)) {
        throw new CliError(2, `Unknown command: ${rawCommand}. Run with --help for usage.`);
    }
    const command = rawCommand;
    const commandArgs = positionals.slice(1);
    const allowedFlagsByCommand = {
        search: new Set(["--section", "--limit"]),
        get: new Set(),
        links: new Set(),
        section: new Set(["--list"]),
        summary: new Set(["--tracking"]),
        blockers: new Set(),
        questions: new Set(),
        decisions: new Set(),
        packet: new Set([
            "--preset",
            "--id",
            "--section",
            "--goal",
            "--max-tokens",
            "--include-unresolved",
            "--no-unresolved"
        ]),
        check: new Set()
    };
    for (const flag of usedCommandFlags) {
        if (!allowedFlagsByCommand[command].has(flag)) {
            throw new CliError(2, `Flag ${flag} is not valid for command ${command}.`);
        }
    }
    if (sawIncludeUnresolved && sawNoUnresolved) {
        throw new CliError(2, "--include-unresolved and --no-unresolved cannot be used together.");
    }
    const includeUnresolved = sawIncludeUnresolved
        ? true
        : sawNoUnresolved
            ? false
            : undefined;
    let searchText;
    let id;
    let sectionName;
    switch (command) {
        case "search":
            if (commandArgs.length === 0) {
                throw new CliError(2, "search requires a <text> argument.");
            }
            if (commandArgs.length > 1) {
                throw new CliError(2, `Unexpected positional argument for search: ${commandArgs[1]}.`);
            }
            if (commandArgs[0].length === 0) {
                throw new CliError(2, "search <text> must not be empty.");
            }
            searchText = commandArgs[0];
            break;
        case "get":
        case "links":
            if (commandArgs.length === 0) {
                throw new CliError(2, `${command} requires an <ID> argument.`);
            }
            if (commandArgs.length > 1) {
                throw new CliError(2, `Unexpected positional argument for ${command}: ${commandArgs[1]}.`);
            }
            if (commandArgs[0].length === 0) {
                throw new CliError(2, `${command} <ID> must not be empty.`);
            }
            id = commandArgs[0];
            break;
        case "section":
            if (listSections) {
                if (commandArgs.length > 0) {
                    throw new CliError(2, "section --list cannot be combined with a section <name>.");
                }
            }
            else {
                if (commandArgs.length === 0) {
                    throw new CliError(2, "section requires a <name> argument or --list.");
                }
                if (commandArgs.length > 1) {
                    throw new CliError(2, `Unexpected positional argument for section: ${commandArgs[1]}.`);
                }
                if (commandArgs[0].length === 0) {
                    throw new CliError(2, "section <name> must not be empty.");
                }
                sectionName = commandArgs[0];
            }
            break;
        case "summary":
        case "blockers":
        case "questions":
        case "decisions":
        case "packet":
        case "check":
            if (commandArgs.length > 0) {
                throw new CliError(2, `Unexpected positional argument for ${command}: ${commandArgs[0]}.`);
            }
            break;
    }
    return {
        kind: "run",
        command,
        prdArg,
        mode,
        envelope,
        noMetrics,
        searchText,
        sections,
        limit,
        id,
        sectionName,
        listSections,
        tracking,
        preset,
        ids,
        goal,
        maxTokens,
        includeUnresolved
    };
}
async function verifySchemaFiles(repoRoot) {
    const [strictText, versionsText] = await Promise.all([
        fs.readFile(path.join(repoRoot, "schema.strict.json"), "utf8"),
        fs.readFile(path.join(repoRoot, "schema.versions.json"), "utf8")
    ]);
    JSON.parse(strictText);
    JSON.parse(versionsText);
}
async function executeCommand(parsed, config, load, index) {
    const baselineBytes = load.snapshot.file.size;
    if (parsed.command === "check") {
        const serverSnapshot = await getServerInfoSnapshot(config);
        const response = wrapResponse("check", parsed.mode, {
            server_info: {
                ...serverSnapshot,
                activePrd: load.snapshot,
                activeIndex: index.snapshot
            },
            compatibility: buildCompatibilityPayload(load),
            readiness: buildReadinessPayload(load, index)
        }, baselineBytes);
        return {
            metricName: "check",
            metricTarget: "check",
            metricInput: { mode: parsed.mode },
            response
        };
    }
    if (load.snapshot.status !== "valid") {
        const reasons = load.snapshot.failureReasons.join(", ") || "blocked";
        return {
            metricName: parsed.command,
            metricTarget: parsed.command,
            metricInput: buildMetricInput(parsed),
            error: new CliError(1, `PRD is blocked (${reasons}).`)
        };
    }
    switch (parsed.command) {
        case "search": {
            const text = parsed.searchText;
            const results = searchPrd(text, index, parsed.sections, parsed.limit);
            const response = wrapResponse("search_prd", parsed.mode, {
                query: text,
                count: results.length,
                results
            }, baselineBytes);
            return {
                metricName: "search",
                metricTarget: "search",
                metricInput: buildMetricInput(parsed),
                response
            };
        }
        case "get": {
            const id = parsed.id;
            const entity = getEntityResult(id, load, index);
            if (!entity) {
                return {
                    metricName: "get",
                    metricTarget: "get",
                    metricInput: buildMetricInput(parsed),
                    error: new CliError(3, `Entity ${id} not found.`),
                    metricError: new CliError(3, "Entity not found.")
                };
            }
            return {
                metricName: "get",
                metricTarget: "get",
                metricInput: buildMetricInput(parsed),
                response: wrapResponse("entity", parsed.mode, entity, baselineBytes)
            };
        }
        case "links": {
            const id = parsed.id;
            const linked = getLinkedEntitiesResult(id, load, index);
            const trace = buildTracePayload(id, index);
            if (!linked || !trace) {
                return {
                    metricName: "links",
                    metricTarget: "links",
                    metricInput: buildMetricInput(parsed),
                    error: new CliError(3, `Entity ${id} not found.`),
                    metricError: new CliError(3, "Entity not found.")
                };
            }
            return {
                metricName: "links",
                metricTarget: "links",
                metricInput: buildMetricInput(parsed),
                response: wrapResponse("links", parsed.mode, { ...linked, trace }, baselineBytes)
            };
        }
        case "section": {
            if (parsed.listSections) {
                const sections = listAvailableSectionNames();
                return {
                    metricName: "section_list",
                    metricTarget: "section:--list",
                    metricInput: buildMetricInput(parsed),
                    response: wrapResponse("section_list", parsed.mode, { count: sections.length, sections }, baselineBytes)
                };
            }
            const name = parsed.sectionName;
            if (name in Object.prototype) {
                return {
                    metricName: "section",
                    metricTarget: "section",
                    metricInput: buildMetricInput(parsed),
                    error: new CliError(3, `Section ${name} not found.`),
                    metricError: new CliError(3, "Section not found.")
                };
            }
            const sectionPayload = buildSectionPayload(name, load, index);
            if (!sectionPayload) {
                return {
                    metricName: "section",
                    metricTarget: "section",
                    metricInput: buildMetricInput(parsed),
                    error: new CliError(3, `Section ${name} not found.`),
                    metricError: new CliError(3, "Section not found.")
                };
            }
            return {
                metricName: "section",
                metricTarget: "section",
                metricInput: buildMetricInput(parsed),
                response: wrapResponse("section", parsed.mode, sectionPayload, baselineBytes)
            };
        }
        case "summary": {
            if (parsed.tracking) {
                return {
                    metricName: "summary_tracking",
                    metricTarget: "summary --tracking",
                    metricInput: buildMetricInput(parsed),
                    response: wrapResponse("project_tracking", parsed.mode, buildProjectTrackingPayload(load, index), baselineBytes)
                };
            }
            return {
                metricName: "summary",
                metricTarget: "summary",
                metricInput: buildMetricInput(parsed),
                response: wrapResponse("summary", parsed.mode, buildSummaryPayload(load, index), baselineBytes)
            };
        }
        case "blockers":
            return {
                metricName: "blockers",
                metricTarget: "blockers",
                metricInput: buildMetricInput(parsed),
                response: wrapResponse("list_blockers", parsed.mode, listBlockersResult(load, index), baselineBytes)
            };
        case "questions":
            return {
                metricName: "questions",
                metricTarget: "questions",
                metricInput: buildMetricInput(parsed),
                response: wrapResponse("list_open_questions", parsed.mode, listOpenQuestionsResult(load), baselineBytes)
            };
        case "decisions":
            return {
                metricName: "decisions",
                metricTarget: "decisions",
                metricInput: buildMetricInput(parsed),
                response: wrapResponse("list_proposed_decisions", parsed.mode, listProposedDecisionsResult(load), baselineBytes)
            };
        case "packet": {
            const packet = buildAgentPacketResult(load, index, parsed.ids, parsed.sections, parsed.goal, {
                preset: parsed.preset,
                maxTokens: parsed.maxTokens,
                includeUnresolved: parsed.includeUnresolved
            });
            return {
                metricName: "packet",
                metricTarget: "packet",
                metricInput: buildMetricInput(parsed),
                response: wrapResponse("build_agent_packet", parsed.mode, packet, baselineBytes)
            };
        }
    }
}
// Metrics must not carry typed text: any word passes the shape check in metrics.ts.
function knownSections(names) {
    const known = new Set(listAvailableSectionNames());
    return names.filter((name) => known.has(name));
}
function buildMetricInput(parsed) {
    const input = { mode: parsed.mode };
    if (parsed.command === "search") {
        input.query = parsed.searchText;
        input.sections = knownSections(parsed.sections);
        input.limit = parsed.limit;
    }
    else if (parsed.command === "get" || parsed.command === "links") {
        input.id = parsed.id;
    }
    else if (parsed.command === "section") {
        if (parsed.listSections) {
            input.list = true;
        }
        else if (parsed.sectionName) {
            input.sections = knownSections([parsed.sectionName]);
        }
    }
    else if (parsed.command === "summary" && parsed.tracking) {
        input.tracking = true;
    }
    else if (parsed.command === "packet") {
        input.ids = parsed.ids;
        input.sections = knownSections(parsed.sections);
        if (parsed.goal !== null) {
            input.goal = parsed.goal;
        }
        if (parsed.preset !== undefined) {
            input.preset = parsed.preset;
        }
        if (parsed.maxTokens !== undefined) {
            input.max_tokens = parsed.maxTokens;
        }
        if (parsed.includeUnresolved !== undefined) {
            input.include_unresolved = parsed.includeUnresolved;
        }
    }
    return input;
}
function formatSingleLineError(error) {
    const raw = error instanceof Error ? error.message : String(error);
    const collapsed = raw.replace(/\s+/g, " ").trim();
    const message = collapsed.length > 0 ? collapsed : "Unknown error";
    return message.startsWith("Error:") ? `${message}\n` : `Error: ${message}\n`;
}
async function runCli(argv) {
    const startedAt = performance.now();
    const parsed = parseArgs(argv);
    if (parsed.kind === "help") {
        process.stdout.write(`${renderHelp()}\n`);
        return 0;
    }
    if (parsed.kind === "version") {
        process.stdout.write(`${CLI_VERSION}\n`);
        return 0;
    }
    let config;
    try {
        config = await resolveCliConfig({ prdArg: parsed.prdArg });
        await verifySchemaFiles(config.repoRoot);
    }
    catch (error) {
        throw error instanceof CliError ? error : new CliError(4, error instanceof Error ? error.message : String(error));
    }
    let index;
    let load;
    try {
        const loader = new PrdLoader(config);
        const indexStore = new PrdIndexStore(loader);
        index = await indexStore.load();
        load = index.load;
    }
    catch (error) {
        throw error instanceof CliError ? error : new CliError(4, error instanceof Error ? error.message : String(error));
    }
    if (load.snapshot.failureReasons.includes("missing_file")) {
        throw new CliError(4, `PRD file not found at ${config.prdPath}.`);
    }
    const result = await executeCommand(parsed, config, load, index);
    if (!parsed.noMetrics) {
        try {
            const recorder = new MetricsRecorder(config);
            await recorder.record({
                channel: "cli",
                transport: "cli",
                name: result.metricName,
                target: result.metricTarget,
                requestedMode: parsed.mode,
                input: result.metricInput,
                load,
                index,
                response: result.response,
                durationMs: performance.now() - startedAt,
                error: result.metricError ?? result.error
            });
        }
        catch (error) {
            throw new CliError(4, error instanceof Error ? error.message : String(error));
        }
    }
    if (result.error) {
        throw result.error;
    }
    const output = parsed.envelope ? result.response : result.response?.payload;
    process.stdout.write(`${JSON.stringify(output)}\n`);
    return 0;
}
runCli(process.argv.slice(2))
    .then((code) => {
    process.exitCode = code;
})
    .catch((error) => {
    process.stderr.write(formatSingleLineError(error));
    process.exitCode = error instanceof CliError ? error.exitCode : 4;
});
