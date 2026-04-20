import { Type } from "@sinclair/typebox";
import type { Static } from "@sinclair/typebox";
import type { AgentTool } from "../pi-mono/packages/agent/dist/index.js";
import type { WorkbookMap } from "./kb/types.js";
import { runQuestion } from "./entrypoint.js";
import { routeReportQuery } from "./runtime/router.js";
import { inspectSheetStructure } from "./runtime/inspector.js";
import { readSheetCells } from "./runtime/reader.js";
import { computeReportMetric } from "./runtime/computer.js";
import type { ComputeMetricInput, RouteQueryInput } from "./runtime/types.js";

export interface ReportAgentToolContext {
  workbookMap: WorkbookMap;
  filePaths: Record<string, string>;
}

const kbOverviewSchema = Type.Object({});
const runPipelineSchema = Type.Object({
  question: Type.String({ description: "用户的完整问数问题。" }),
});
const routeReportQuerySchema = Type.Object({
  entityText: Type.Optional(Type.String()),
  periodText: Type.Optional(Type.String()),
  periodSlot: Type.Optional(Type.String()),
  metricText: Type.Optional(Type.String()),
  comparisonSlot: Type.Optional(Type.String()),
  intent: Type.Optional(
    Type.Union([
      Type.Literal("single_point"),
      Type.Literal("aggregate"),
      Type.Literal("aggregate_yoy"),
      Type.Literal("clarification"),
    ]),
  ),
});
const inspectSheetStructureSchema = Type.Object({
  workbookId: Type.String({ description: "workbook_map.json 中的 workbookId" }),
  sheetName: Type.String({ description: "目标 sheet 名称" }),
  periodSlot: Type.Optional(Type.String()),
  metricText: Type.Optional(Type.String()),
  entityText: Type.Optional(Type.String()),
});
const readSheetCellsSchema = Type.Object({
  workbookId: Type.String({ description: "workbook_map.json 中的 workbookId" }),
  sheetName: Type.String({ description: "目标 sheet 名称" }),
  refs: Type.Array(Type.String(), {
    minItems: 1,
    description: "A1 风格单元格或范围，如 C5 或 C5:D8",
  }),
});
const computeReportMetricSchema = Type.Object({
  operation: Type.Union([
    Type.Literal("single_point"),
    Type.Literal("sum"),
    Type.Literal("diff"),
    Type.Literal("yoy"),
    Type.Literal("ratio"),
  ]),
  evidence: Type.Array(
    Type.Object({
      evidenceId: Type.String(),
      rawValue: Type.Union([Type.Number(), Type.String()]),
      displayValue: Type.Optional(Type.String()),
      filePath: Type.Optional(Type.String()),
      sheetName: Type.Optional(Type.String()),
      requestedRef: Type.Optional(Type.String()),
      periodSlot: Type.Optional(Type.String()),
      metricKey: Type.Optional(Type.String()),
      entityKey: Type.Optional(Type.String()),
    }),
    { minItems: 1 },
  ),
  sameSlotGuard: Type.Optional(Type.Boolean()),
});

type RunPipelineParams = Static<typeof runPipelineSchema>;
type InspectSheetParams = Static<typeof inspectSheetStructureSchema>;
type ReadSheetParams = Static<typeof readSheetCellsSchema>;
type ComputeMetricParams = Static<typeof computeReportMetricSchema>;

function makeTextResult(text: string, details: unknown) {
  return {
    content: [{ type: "text" as const, text }],
    details,
  };
}

function getWorkbookEntry(context: ReportAgentToolContext, workbookId: string) {
  return context.workbookMap.files.find((file) => file.id === workbookId);
}

function getWorkbookPath(context: ReportAgentToolContext, workbookId: string): string {
  const filePath = context.filePaths[workbookId];
  if (!filePath) {
    throw new Error(`Unknown workbookId: ${workbookId}`);
  }
  return filePath;
}

export function createReportAgentTools(context: ReportAgentToolContext): AgentTool<any>[] {
  const getKbOverviewTool: AgentTool<typeof kbOverviewSchema, unknown> = {
    label: "KB Overview",
    name: "get_kb_overview",
    description: "获取当前报表知识库的总览，包括数据集、主体、期间、模板族数量。",
    parameters: kbOverviewSchema,
    execute: async () => {
      const periods = Array.from(new Set(context.workbookMap.files.map((file) => file.period))).sort();
      const entities = Array.from(
        new Set(context.workbookMap.files.map((file) => file.entitySemantic.entityDisplayName)),
      ).sort((a, b) => a.localeCompare(b, "zh-CN"));
      const templateFamilies = Array.from(
        new Set(context.workbookMap.files.map((file) => file.template.family)),
      ).sort((a, b) => a.localeCompare(b, "zh-CN"));

      const summary = {
        fileCount: context.workbookMap.files.length,
        datasetCount: context.workbookMap.datasets.length,
        aliasCount: Object.keys(context.workbookMap.aliases).length,
        samplePeriods: periods,
        sampleEntities: entities,
        sampleTemplateFamilies: templateFamilies,
      };

      return makeTextResult(JSON.stringify(summary, null, 2), summary);
    },
  };

  const runPipelineTool: AgentTool<typeof runPipelineSchema, unknown> = {
    label: "Run Report Pipeline",
    name: "run_report_pipeline",
    description: "对完整问数问题执行当前确定性问数管线，优先获取结论、澄清或 provenance。",
    parameters: runPipelineSchema,
    execute: async (_toolCallId, params: RunPipelineParams) => {
      const result = runQuestion(params.question, context.workbookMap, context.filePaths);
      return makeTextResult(JSON.stringify(result, null, 2), result);
    },
  };

  const routeTool: AgentTool<typeof routeReportQuerySchema, unknown> = {
    label: "Route Report Query",
    name: "route_report_query",
    description: "把主体、期间、指标路由到候选 workbook 和 sheet。",
    parameters: routeReportQuerySchema,
    execute: async (_toolCallId, params: RouteQueryInput) => {
      const result = routeReportQuery(context.workbookMap, params);
      return makeTextResult(JSON.stringify(result, null, 2), result);
    },
  };

  const inspectTool: AgentTool<typeof inspectSheetStructureSchema, unknown> = {
    label: "Inspect Sheet Structure",
    name: "inspect_sheet_structure",
    description: "在具体 workbook/sheet 中定位 period anchor、metric anchor 和候选交叉点。",
    parameters: inspectSheetStructureSchema,
    execute: async (_toolCallId, params: InspectSheetParams) => {
      const workbook = getWorkbookEntry(context, params.workbookId);
      const filePath = getWorkbookPath(context, params.workbookId);
      const sheetMetadata = workbook?.sheets.find((sheet) => sheet.name === params.sheetName);
      const result = inspectSheetStructure({
        filePath,
        sheetName: params.sheetName,
        periodSlot: params.periodSlot,
        metricText: params.metricText,
        entityText: params.entityText,
        sheetMetadata,
      });
      return makeTextResult(JSON.stringify(result, null, 2), result);
    },
  };

  const readTool: AgentTool<typeof readSheetCellsSchema, unknown> = {
    label: "Read Sheet Cells",
    name: "read_sheet_cells",
    description: "读取具体 workbook/sheet 中的单元格或小范围，返回值、公式与 provenance。",
    parameters: readSheetCellsSchema,
    execute: async (_toolCallId, params: ReadSheetParams) => {
      const filePath = getWorkbookPath(context, params.workbookId);
      const result = readSheetCells({
        filePath,
        sheetName: params.sheetName,
        refs: params.refs,
      });
      return makeTextResult(JSON.stringify(result, null, 2), result);
    },
  };

  const computeTool: AgentTool<typeof computeReportMetricSchema, unknown> = {
    label: "Compute Report Metric",
    name: "compute_report_metric",
    description: "对 evidence 执行 single_point/sum/diff/yoy/ratio 确定性计算。",
    parameters: computeReportMetricSchema,
    execute: async (_toolCallId, params: ComputeMetricParams) => {
      const evidences = params.evidence.map((entry) => ({
        evidenceId: entry.evidenceId,
        filePath: entry.filePath ?? "",
        sheetName: entry.sheetName ?? "",
        type: "cell" as const,
        requestedRef: entry.requestedRef ?? "",
        rawValue: entry.rawValue,
        displayValue: entry.displayValue ?? String(entry.rawValue),
        valid: true,
        validationErrors: [],
      }));

      const evidenceIds = evidences.map((entry) => entry.evidenceId);
      const slotContext = Object.fromEntries(
        params.evidence.filter((entry) => entry.periodSlot).map((entry) => [entry.evidenceId, entry.periodSlot!]),
      );
      const metricContext = Object.fromEntries(
        params.evidence.filter((entry) => entry.metricKey).map((entry) => [entry.evidenceId, entry.metricKey!]),
      );
      const entityContext = Object.fromEntries(
        params.evidence.filter((entry) => entry.entityKey).map((entry) => [entry.evidenceId, entry.entityKey!]),
      );

      const input: ComputeMetricInput = {
        operation: params.operation,
        evidenceIds,
        evidences,
        sameSlotGuard: params.sameSlotGuard,
        slotContext: Object.keys(slotContext).length > 0 ? slotContext : undefined,
        metricContext: Object.keys(metricContext).length > 0 ? metricContext : undefined,
        entityContext: Object.keys(entityContext).length > 0 ? entityContext : undefined,
      };

      const result = computeReportMetric(input);
      return makeTextResult(JSON.stringify(result, null, 2), result);
    },
  };

  return [
    getKbOverviewTool,
    runPipelineTool,
    routeTool,
    inspectTool,
    readTool,
    computeTool,
  ] as AgentTool<any>[];
}
