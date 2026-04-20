import * as fs from "node:fs";
import * as path from "node:path";
import { bootstrapKb } from "./kb/bootstrap.js";
import { indexWorkbooks } from "./kb/indexer.js";
import {
  exploreSourceWorkbooks,
  exploreWorkbookIndex,
  writeWorkbookExploration,
} from "./kb/index-agent.js";
import { mergeExplorationsToWorkbookMap } from "./kb/exploration-merge.js";
import { runKbLint } from "./kb/lint.js";
import { resolveKbArtifacts } from "./kb/map-resolver.js";
import { writeKnowledgeBaseDocs } from "./kb/render.js";
import { curateWiki } from "./kb/wiki-curator.js";
import { normalizeQuery } from "./normalizer.js";
import { runInspectDebugScenario } from "./runtime/inspect-debug.js";
import type { RouteQueryInput } from "./runtime/types.js";
import type { TemplateRegistry, WorkbookMap } from "./kb/types.js";

type Command = "bootstrap" | "build" | "status" | "curate" | "explore" | "merge" | "lint" | "inspect-debug";

interface ParsedArgs {
  command: Command;
  kbDir: string;
  sourceDir: string;
  outDir?: string;
  model?: string;
  filePath?: string;
  mapPath?: string;
  maxSheets?: number;
  question?: string;
  workbookId?: string;
  sheetName?: string;
  periodSlot?: string;
  metricText?: string;
  entityText?: string;
  topWorkbooks?: number;
  topSheets?: number;
  useLlm: boolean;
}

function usage(): never {
  console.error("Usage: node dist/kb-cli.js <bootstrap|build|status|curate|explore|merge|lint|inspect-debug> [--kb <dir>] [--source <dir>]");
  console.error("");
  console.error("Curate options:");
  console.error("  --out <dir>  Wiki output directory (default: <kb>/wiki)");
  console.error("  --model <id> DeepSeek model id (default: deepseek-chat)");
  console.error("  --no-llm    Generate deterministic wiki scaffold without calling DeepSeek");
  console.error("");
  console.error("Explore options:");
  console.error("  --file <path>      Explore one workbook file");
  console.error("  --out <dir>        Exploration output directory (default: <kb>/explorations)");
  console.error("  --max-sheets <n>   Max sheets to inspect per workbook");
  console.error("");
  console.error("Merge options:");
  console.error("  --source <dir>     Exploration directory (default: <kb>/explorations)");
  console.error("  --out <file>       workbook_map.v2 output path (default: <kb>/workbook_map.v2.json)");
  console.error("");
  console.error("Lint options:");
  console.error("  --map <file>       Workbook map file path (default: workbook_map.v2.json if exists)");
  console.error("  --source <dir>     Exploration directory (default: <kb>/explorations)");
  console.error("  --out <dir>        Lint report output dir (default: <kb>/reports)");
  console.error("");
  console.error("Inspect-debug options:");
  console.error("  --question <text>      Natural language question to normalize+route");
  console.error("  --workbook-id <id>     Force inspect one workbook id");
  console.error("  --sheet <name>         Force inspect one sheet name");
  console.error("  --period-slot <slot>   Override period slot (e.g. 202407)");
  console.error("  --metric <text>        Override metric text");
  console.error("  --entity <text>        Override entity text");
  console.error("  --top-workbooks <n>    Max workbook targets from route (default: 2)");
  console.error("  --top-sheets <n>       Max sheet targets per workbook from route (default: 2)");
  process.exit(1);
}

function parseArgs(argv: string[]): ParsedArgs {
  const args = argv.slice(2);
  const command = args[0] as Command | undefined;
  if (!command || !["bootstrap", "build", "status", "curate", "explore", "merge", "lint", "inspect-debug"].includes(command)) usage();

  let kbDir = "./kb";
  let sourceDir = kbDir;
  let outDir: string | undefined;
  let model: string | undefined;
  let filePath: string | undefined;
  let mapPath: string | undefined;
  let maxSheets: number | undefined;
  let question: string | undefined;
  let workbookId: string | undefined;
  let sheetName: string | undefined;
  let periodSlot: string | undefined;
  let metricText: string | undefined;
  let entityText: string | undefined;
  let topWorkbooks: number | undefined;
  let topSheets: number | undefined;
  let useLlm = true;

  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--kb" && args[index + 1]) {
      kbDir = args[++index];
      if (sourceDir === "./kb") sourceDir = kbDir;
    } else if (arg === "--source" && args[index + 1]) {
      sourceDir = args[++index];
    } else if (arg === "--out" && args[index + 1]) {
      outDir = args[++index];
    } else if (arg === "--model" && args[index + 1]) {
      model = args[++index];
    } else if (arg === "--file" && args[index + 1]) {
      filePath = args[++index];
    } else if (arg === "--map" && args[index + 1]) {
      mapPath = args[++index];
    } else if (arg === "--max-sheets" && args[index + 1]) {
      const parsed = Number(args[++index]);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        console.error(`Invalid --max-sheets value: ${args[index]}`);
        process.exit(1);
      }
      maxSheets = parsed;
    } else if (arg === "--question" && args[index + 1]) {
      question = args[++index];
    } else if (arg === "--workbook-id" && args[index + 1]) {
      workbookId = args[++index];
    } else if (arg === "--sheet" && args[index + 1]) {
      sheetName = args[++index];
    } else if (arg === "--period-slot" && args[index + 1]) {
      periodSlot = args[++index];
    } else if (arg === "--metric" && args[index + 1]) {
      metricText = args[++index];
    } else if (arg === "--entity" && args[index + 1]) {
      entityText = args[++index];
    } else if (arg === "--top-workbooks" && args[index + 1]) {
      const parsed = Number(args[++index]);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        console.error(`Invalid --top-workbooks value: ${args[index]}`);
        process.exit(1);
      }
      topWorkbooks = parsed;
    } else if (arg === "--top-sheets" && args[index + 1]) {
      const parsed = Number(args[++index]);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        console.error(`Invalid --top-sheets value: ${args[index]}`);
        process.exit(1);
      }
      topSheets = parsed;
    } else if (arg === "--no-llm") {
      useLlm = false;
    } else if (arg === "--help" || arg === "-h") {
      usage();
    }
  }

  return {
    command,
    kbDir,
    sourceDir,
    outDir,
    model,
    filePath,
    mapPath,
    maxSheets,
    question,
    workbookId,
    sheetName,
    periodSlot,
    metricText,
    entityText,
    topWorkbooks,
    topSheets,
    useLlm,
  };
}

function loadJson<T>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, "utf-8")) as T;
}

function hasKbArtifacts(kbDir: string): boolean {
  return resolveKbArtifacts(kbDir, { requireRegistry: true }) !== null;
}

function buildKbArtifacts(kbDir: string, sourceDir: string) {
  bootstrapKb(kbDir);
  const result = indexWorkbooks(sourceDir, kbDir);
  const renderResult = writeKnowledgeBaseDocs(
    kbDir,
    result.workbookMap,
    result.templateRegistry,
    result.warnings.map((warning) => warning.message),
  );

  return {
    kbDir,
    sourceDir,
    fileCount: renderResult.workbookMap.files.length,
    datasetCount: renderResult.workbookMap.datasets.length,
    aliasCount: Object.keys(renderResult.workbookMap.aliases).length,
    warningCount: result.warnings.length,
    summaryCount: renderResult.summaryCount,
    indexPath: renderResult.indexPath,
  };
}

async function main(): Promise<void> {
  const {
    command,
    kbDir,
    sourceDir,
    outDir,
    model,
    filePath,
    mapPath,
    maxSheets,
    question,
    workbookId,
    sheetName,
    periodSlot,
    metricText,
    entityText,
    topWorkbooks,
    topSheets,
    useLlm,
  } = parseArgs(process.argv);

  if (command === "bootstrap") {
    const result = bootstrapKb(kbDir);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "build") {
    console.log(JSON.stringify(buildKbArtifacts(kbDir, sourceDir), null, 2));
    return;
  }

  if (command === "curate") {
    if (!hasKbArtifacts(kbDir)) {
      console.error(`[kb:curate] KB 索引不存在，先自动执行构建：source=${sourceDir} -> kb=${kbDir}`);
      buildKbArtifacts(kbDir, sourceDir);
    }

    const result = await curateWiki({
      kbDir,
      outDir,
      model,
      useLlm,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "explore") {
    const targetOutDir = outDir ?? path.join(kbDir, "explorations");

    if (filePath) {
      const exploration = exploreWorkbookIndex(filePath, { maxSheets });
      const savedPath = writeWorkbookExploration(targetOutDir, exploration);
      console.log(JSON.stringify({
        mode: "single_file",
        filePath: path.resolve(filePath),
        savedPath,
        sheetCount: exploration.sheetCount,
        warnings: exploration.warnings,
      }, null, 2));
      return;
    }

    const sourceResult = exploreSourceWorkbooks(sourceDir, { maxSheets });
    const savedPaths: string[] = [];
    for (const exploration of sourceResult.outputs) {
      savedPaths.push(writeWorkbookExploration(targetOutDir, exploration));
    }

    console.log(JSON.stringify({
      mode: "source_dir",
      sourceDir: path.resolve(sourceDir),
      workbookCount: sourceResult.workbookCount,
      outputDir: path.resolve(targetOutDir),
      outputFiles: savedPaths.length,
      warnings: sourceResult.warnings,
    }, null, 2));
    return;
  }

  if (command === "merge") {
    const explorationDir = sourceDir === kbDir ? path.join(kbDir, "explorations") : sourceDir;
    const workbookMapPath = outDir ?? path.join(kbDir, "workbook_map.v2.json");
    const templateRegistryPath = path.join(path.dirname(workbookMapPath), "template_registry.v2.json");

    const result = mergeExplorationsToWorkbookMap({
      kbDir,
      explorationDir,
      workbookMapFile: workbookMapPath,
      templateRegistryFile: templateRegistryPath,
    });

    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "lint") {
    const explorationDir = sourceDir === kbDir ? path.join(kbDir, "explorations") : sourceDir;
    const lint = runKbLint({
      kbDir,
      workbookMapFile: mapPath,
      explorationDir,
      outDir,
    });
    console.log(JSON.stringify({
      jsonPath: lint.jsonPath,
      markdownPath: lint.markdownPath,
      checks: lint.report.checks,
      warnings: lint.report.warnings,
    }, null, 2));
    return;
  }

  if (command === "inspect-debug") {
    const artifacts = resolveKbArtifacts(kbDir);
    if (!artifacts) {
      console.error(`KB not initialized at ${kbDir}. Build or merge index first.`);
      process.exit(1);
    }

    const workbookMap = loadJson<WorkbookMap>(artifacts.workbookMapPath);

    let normalizedQuery: ReturnType<typeof normalizeQuery> | undefined;
    if (question) {
      normalizedQuery = normalizeQuery(question);
    }

    const query: RouteQueryInput = {
      entityText: normalizedQuery?.entityText,
      periodText: normalizedQuery?.periodText,
      periodSlot: normalizedQuery?.periodSlot,
      metricText: normalizedQuery?.metricText,
      comparisonSlot: normalizedQuery?.comparisonSlot,
      intent: normalizedQuery?.intent,
    };

    if (entityText) query.entityText = entityText;
    if (periodSlot) query.periodSlot = periodSlot;
    if (metricText) query.metricText = metricText;
    if (question && !query.periodText) query.periodText = normalizedQuery?.periodText;

    const debug = runInspectDebugScenario({
      kbDir,
      workbookMap,
      query,
      workbookId,
      sheetName,
      topWorkbooks,
      topSheets,
    });

    console.log(JSON.stringify({
      command: "inspect-debug",
      kbDir: path.resolve(kbDir),
      workbookMapPath: artifacts.workbookMapPath,
      mapSource: artifacts.source,
      question,
      normalizedQuery,
      debug,
    }, null, 2));
    return;
  }

  const artifacts = resolveKbArtifacts(kbDir, { requireRegistry: true });
  if (!artifacts || !artifacts.templateRegistryPath) {
    console.error(`KB not initialized at ${kbDir}`);
    process.exit(1);
  }

  const workbookMap = loadJson<WorkbookMap>(artifacts.workbookMapPath);
  const templateRegistry = loadJson<TemplateRegistry>(artifacts.templateRegistryPath);
  console.log(JSON.stringify({
    kbDir,
    source: artifacts.source,
    workbookMapPath: artifacts.workbookMapPath,
    files: workbookMap.files.length,
    datasets: workbookMap.datasets.length,
    aliases: Object.keys(workbookMap.aliases).length,
    templateFamilies: templateRegistry.families.length,
  }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
