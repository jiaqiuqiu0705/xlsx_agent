import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "../pi-mono/packages/agent/dist/index.js";
import type { WorkbookMap } from "./kb/types.js";
import { resolveKbArtifacts } from "./kb/map-resolver.js";
import { createReportAgentTools } from "./agent-tools.js";
import { resolveReportAgentRuntime } from "./llm-config.js";

export interface ReportAgentOptions {
  kbDir?: string;
  provider?: string;
  model?: string;
  apiKey?: string;
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
}

export interface LoadedKnowledgeBase {
  workbookMap: WorkbookMap;
  filePaths: Record<string, string>;
}

export function loadKnowledgeBase(kbDir = "./kb"): LoadedKnowledgeBase {
  const resolved = resolveKbArtifacts(kbDir);
  if (!resolved) {
    const resolvedKbDir = path.resolve(kbDir);
    throw new Error(
      `No workbook map found in ${resolvedKbDir}. Run 'npm run kb:build' (legacy) or 'npm run kb:explore && npm run kb:merge' (v2).`,
    );
  }

  const workbookMap: WorkbookMap = JSON.parse(fs.readFileSync(resolved.workbookMapPath, "utf-8"));
  const filePaths: Record<string, string> = {};
  for (const file of workbookMap.files) {
    filePaths[file.id] = path.isAbsolute(file.relativePath)
      ? file.relativePath
      : path.resolve(kbDir, file.relativePath);
  }

  return { workbookMap, filePaths };
}

function buildSystemPrompt(): string {
  return [
    "你是一个面向 Excel 财务报表的智能问数 Agent。",
    "你的目标是：给出精确数值、说明口径、并始终提供 file/sheet/cell 级来源。",
    "",
    "工作规则：",
    "1. 对直接问数问题，优先调用 run_report_pipeline。",
    "2. 如果工具返回 clarification，你必须先向用户提问，不要自行猜测。",
    "3. 如果需要拆解分析，可使用 route_report_query -> inspect_sheet_structure -> read_sheet_cells -> compute_report_metric。",
    "4. 最终回答尽量包含：结论、口径说明、来源单元格。",
    "5. 若证据不足或存在冲突，明确说明不足，不得编造数字。",
    "6. 回答末尾必须附带来源，格式为：来源：<文件路径> / <工作表名> / <单元格>",
    "",
    "保持简洁、专业、可核对。",
  ].join("\n");
}

export function createReportAgent(options: ReportAgentOptions = {}) {
  const kbDir = options.kbDir ?? "./kb";
  const thinkingLevel = options.thinkingLevel ?? "low";
  const { workbookMap, filePaths } = loadKnowledgeBase(kbDir);
  const runtime = resolveReportAgentRuntime({
    provider: options.provider,
    model: options.model,
    apiKey: options.apiKey,
  });

  const agent = new Agent({
    initialState: {
      systemPrompt: buildSystemPrompt(),
      model: runtime.model,
      thinkingLevel,
      tools: createReportAgentTools({ workbookMap, filePaths }),
      messages: [],
    },
    getApiKey: runtime.apiKey
      ? async (provider) => (provider === runtime.provider ? runtime.apiKey : undefined)
      : undefined,
    transformContext: async (messages) => {
      if (messages.length <= 24) return messages;
      return messages.slice(-24);
    },
    beforeToolCall: async ({ toolCall, args }) => {
      if (toolCall.name === "read_sheet_cells") {
        const refs = (args as { refs?: string[] }).refs ?? [];
        if (refs.length > 20) {
          return {
            block: true,
            reason: "单次 read_sheet_cells 最多读取 20 个 ref，请缩小范围。",
          };
        }
      }
      return undefined;
    },
    toolExecution: "sequential",
  });

  return {
    agent,
    kbDir,
    provider: runtime.provider,
    modelId: runtime.modelId,
    apiKeySource: runtime.apiKeySource,
  };
}
