import * as path from "node:path";
import type { WorkbookMap, WorkbookFileEntry, SheetMetadata } from "../kb/types.js";
import { routeReportQuery } from "./router.js";
import { inspectSheetStructure } from "./inspector.js";
import type { InspectSheetResult, RouteQueryInput, RouteResult } from "./types.js";

export interface InspectDebugTarget {
  workbookId: string;
  filePath: string;
  sheetName: string;
  source: "route" | "fallback";
  routeWorkbookScore?: number;
  routeSheetScore?: number;
}

export interface InspectDebugInspection {
  target: InspectDebugTarget;
  inspect: InspectSheetResult;
}

export interface InspectDebugResult {
  query: RouteQueryInput;
  routeResult: RouteResult;
  inspections: InspectDebugInspection[];
  warnings: string[];
}

export interface RunInspectDebugScenarioInput {
  kbDir: string;
  workbookMap: WorkbookMap;
  query: RouteQueryInput;
  workbookId?: string;
  sheetName?: string;
  topWorkbooks?: number;
  topSheets?: number;
}

function clampTop(value: number | undefined, defaultValue: number): number {
  if (!value || !Number.isFinite(value)) return defaultValue;
  return Math.max(1, Math.floor(value));
}

function resolveWorkbookFilePath(kbDir: string, entry: WorkbookFileEntry): string {
  return path.isAbsolute(entry.relativePath)
    ? entry.relativePath
    : path.resolve(kbDir, entry.relativePath);
}

function pickDefaultSheet(entry: WorkbookFileEntry): SheetMetadata | undefined {
  return entry.sheets.find((sheet) => sheet.role !== "catalog" && sheet.role !== "empty")
    ?? entry.sheets[0];
}

function buildRouteBasedTargets(
  kbDir: string,
  workbookMap: WorkbookMap,
  routeResult: RouteResult,
  topWorkbooks: number,
  topSheets: number,
): InspectDebugTarget[] {
  const targets: InspectDebugTarget[] = [];

  const wbCandidates = routeResult.workbookCandidates.slice(0, topWorkbooks);
  for (const workbookCandidate of wbCandidates) {
    const entry = workbookMap.files.find((file) => file.id === workbookCandidate.workbookId);
    if (!entry) continue;

    const sheetCandidates = routeResult.sheetCandidates
      .filter((sheet) => sheet.workbookId === entry.id)
      .slice(0, topSheets);

    if (sheetCandidates.length > 0) {
      for (const sheet of sheetCandidates) {
        targets.push({
          workbookId: entry.id,
          filePath: resolveWorkbookFilePath(kbDir, entry),
          sheetName: sheet.sheetName,
          source: "route",
          routeWorkbookScore: workbookCandidate.score,
          routeSheetScore: sheet.score,
        });
      }
      continue;
    }

    const fallbackSheet = pickDefaultSheet(entry);
    if (!fallbackSheet) continue;
    targets.push({
      workbookId: entry.id,
      filePath: resolveWorkbookFilePath(kbDir, entry),
      sheetName: fallbackSheet.name,
      source: "fallback",
      routeWorkbookScore: workbookCandidate.score,
    });
  }

  return targets;
}

export function runInspectDebugScenario(
  input: RunInspectDebugScenarioInput,
): InspectDebugResult {
  const topWorkbooks = clampTop(input.topWorkbooks, 2);
  const topSheets = clampTop(input.topSheets, 2);
  const routeResult = routeReportQuery(input.workbookMap, input.query);
  const warnings: string[] = [];
  const targets: InspectDebugTarget[] = [];

  if (input.workbookId) {
    const entry = input.workbookMap.files.find((file) => file.id === input.workbookId);
    if (!entry) {
      throw new Error(`Workbook not found in workbook_map: ${input.workbookId}`);
    }

    const resolvedPath = resolveWorkbookFilePath(input.kbDir, entry);
    if (input.sheetName) {
      targets.push({
        workbookId: entry.id,
        filePath: resolvedPath,
        sheetName: input.sheetName,
        source: "fallback",
      });
    } else {
      const routeSheet = routeResult.sheetCandidates.find((sheet) => sheet.workbookId === entry.id);
      if (routeSheet) {
        targets.push({
          workbookId: entry.id,
          filePath: resolvedPath,
          sheetName: routeSheet.sheetName,
          source: "route",
          routeWorkbookScore: routeResult.workbookCandidates.find((wb) => wb.workbookId === entry.id)?.score,
          routeSheetScore: routeSheet.score,
        });
      } else {
        const fallbackSheet = pickDefaultSheet(entry);
        if (!fallbackSheet) {
          throw new Error(`Workbook has no inspectable sheets: ${entry.id}`);
        }
        targets.push({
          workbookId: entry.id,
          filePath: resolvedPath,
          sheetName: fallbackSheet.name,
          source: "fallback",
        });
      }
    }
  } else {
    targets.push(...buildRouteBasedTargets(
      input.kbDir,
      input.workbookMap,
      routeResult,
      topWorkbooks,
      topSheets,
    ));

    if (targets.length === 0) {
      warnings.push("No route-based targets found; fallback to first workbook/sheet.");
      const fallbackWorkbook = input.workbookMap.files[0];
      const fallbackSheet = fallbackWorkbook ? pickDefaultSheet(fallbackWorkbook) : undefined;
      if (fallbackWorkbook && fallbackSheet) {
        targets.push({
          workbookId: fallbackWorkbook.id,
          filePath: resolveWorkbookFilePath(input.kbDir, fallbackWorkbook),
          sheetName: fallbackSheet.name,
          source: "fallback",
        });
      }
    }
  }

  const dedupedTargets: InspectDebugTarget[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    const key = `${target.workbookId}::${target.sheetName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    dedupedTargets.push(target);
  }

  const inspections: InspectDebugInspection[] = dedupedTargets.map((target) => {
    const entry = input.workbookMap.files.find((file) => file.id === target.workbookId);
    const sheetMeta = entry?.sheets.find((sheet) => sheet.name === target.sheetName || sheet.slug === target.sheetName);

    const inspect = inspectSheetStructure({
      filePath: target.filePath,
      sheetName: target.sheetName,
      periodSlot: input.query.periodSlot,
      metricText: input.query.metricText,
      entityText: input.query.entityText,
      sheetMetadata: sheetMeta,
    });

    return {
      target,
      inspect,
    };
  });

  return {
    query: input.query,
    routeResult,
    inspections,
    warnings,
  };
}
