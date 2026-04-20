/**
 * CLI entrypoint for the report QA agent.
 *
 * Usage:
 *   npx tsx src/cli.ts "在“9-分支机构利润表.xlsx”里，营业收入是多少？" --kb ./kb
 *
 * Reads the workbook_map.json from the knowledge base directory and runs
 * the full pipeline against the indexed workbooks.
 *
 * Outputs structured JSON to stdout, suitable for piping or logging.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { WorkbookMap } from "./kb/types.js";
import { resolveWorkbookMapPath } from "./kb/map-resolver.js";
import { runQuestion } from "./entrypoint.js";
import type { PipelineResult } from "./entrypoint.js";

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): { question: string; kbDir: string; json: boolean } {
  const args = argv.slice(2);

  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    console.error("Usage: npx tsx src/cli.ts <question> [--kb <knowledge-base-dir>]");
    console.error("");
    console.error("Options:");
    console.error("  --kb <dir>  Path to knowledge base directory (default: ./kb)");
    console.error("  --json      Output raw JSON");
    console.error("  --help      Show this help message");
    process.exit(args.includes("--help") || args.includes("-h") ? 0 : 1);
  }

  let question = "";
  let kbDir = "./kb";
  let json = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--kb" && i + 1 < args.length) {
      kbDir = args[++i];
    } else if (args[i] === "--json") {
      json = true;
    } else if (!args[i].startsWith("--")) {
      question = args[i];
    }
  }

  if (!question) {
    console.error("Error: No question provided");
    process.exit(1);
  }

  return { question, kbDir, json };
}

// ---------------------------------------------------------------------------
// Load knowledge base
// ---------------------------------------------------------------------------

function loadWorkbookMap(kbDir: string): { workbookMap: WorkbookMap; filePaths: Record<string, string> } {
  const mapPath = resolveWorkbookMapPath(kbDir);

  if (!mapPath || !fs.existsSync(mapPath)) {
    console.error(`Error: workbook_map not found under ${path.resolve(kbDir)}.`);
    console.error("Run either:");
    console.error("  - npm run kb:build");
    console.error("  - npm run kb:explore && npm run kb:merge");
    process.exit(1);
  }

  const workbookMap: WorkbookMap = JSON.parse(fs.readFileSync(mapPath, "utf-8"));

  // Build filePaths from the workbook map entries
  const filePaths: Record<string, string> = {};
  for (const file of workbookMap.files) {
    // Use relativePath from the map; resolve relative to the KB dir
    const resolved = path.isAbsolute(file.relativePath)
      ? file.relativePath
      : path.resolve(kbDir, file.relativePath);
    filePaths[file.id] = resolved;
  }

  return { workbookMap, filePaths };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function formatResult(result: PipelineResult): string {
  if (result.clarification) {
    return [
      "需要澄清",
      `- 维度：${result.clarification.slot}`,
      `- 问题：${result.clarification.question}`,
    ].join("\n");
  }

  if (result.answer) {
    const lines = [
      "问答结果",
      `- 数值：${result.answer.displayValue ?? result.answer.value ?? "未知"}`,
    ];
    if (result.answer.formulaText) {
      lines.push(`- 计算：${result.answer.formulaText}`);
    }
    if (result.answer.provenance.length > 0) {
      lines.push("- 来源：");
      for (const provenance of result.answer.provenance) {
        lines.push(`  - ${provenance.file} / ${provenance.sheet} / ${provenance.cell ?? provenance.range ?? "unknown"}`);
      }
    }
    if (result.warnings.length > 0) {
      lines.push("- 警告：");
      for (const warning of result.warnings) lines.push(`  - ${warning}`);
    }
    return lines.join("\n");
  }

  return [
    "执行失败",
    `- 错误：${result.error ?? "未知错误"}`,
    ...(result.warnings.length > 0 ? ["- 警告：", ...result.warnings.map((warning) => `  - ${warning}`)] : []),
  ].join("\n");
}

function main(): void {
  const { question, kbDir, json } = parseArgs(process.argv);

  const { workbookMap, filePaths } = loadWorkbookMap(kbDir);

  const result = runQuestion(question, workbookMap, filePaths);

  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatResult(result));
  }

  // Exit with non-zero if pipeline failed
  if (!result.success) {
    process.exit(1);
  }
}

main();
