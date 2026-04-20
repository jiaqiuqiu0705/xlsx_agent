/**
 * End-to-end pipeline entrypoint: wires all tools into a complete QA loop.
 *
 * This module provides the `runQuestion` function that executes the full pipeline:
 *   normalize → route → guard → inspect → read → compute → verify → answer
 *
 * It can be called from a CLI script, a test, or any other host.
 * No LLM is used — the pipeline is fully deterministic.
 */

import XLSX from "xlsx";
import type { SheetMetadata, WorkbookFileEntry, WorkbookMap } from "./kb/types.js";
import { normalizeQuery } from "./normalizer.js";
import { routeReportQuery } from "./runtime/router.js";
import { inspectSheetStructure } from "./runtime/inspector.js";
import { readSheetCells } from "./runtime/reader.js";
import { computeReportMetric } from "./runtime/computer.js";
import {
  checkBlockingAmbiguities,
  guardBeforeRead,
  verifyFinalAnswer,
} from "./runtime/guards.js";
import type {
  NormalizedQuery,
  TurnConfirmations,
  TurnEvidence,
  TurnRouteResult,
  StructureLocation,
  EvidenceEntry,
  IntersectionCandidate,
  InspectSheetResult,
  ComputedResult,
  TurnVerification,
  SessionState,
} from "./runtime/types.js";

// ---------------------------------------------------------------------------
// Public output types
// ---------------------------------------------------------------------------

export interface ProvenanceRef {
  file: string;
  sheet: string;
  cell?: string;
  range?: string;
}

export interface PipelineAnswer {
  /** The numeric result, if any */
  value?: number;
  /** Human-readable display value */
  displayValue?: string;
  /** Formula text describing the computation */
  formulaText?: string;
  /** Provenance references */
  provenance: ProvenanceRef[];
}

export interface PipelineClarification {
  /** The slot that needs clarification */
  slot: "period" | "entity" | "metric" | "scope";
  /** The clarification question to ask the user */
  question: string;
}

export interface PipelineResult {
  /** Whether the pipeline completed successfully */
  success: boolean;
  /** Final answer with provenance, if available */
  answer?: PipelineAnswer;
  /** Clarification request, if the pipeline stopped for clarification */
  clarification?: PipelineClarification;
  /** Error message if the pipeline failed */
  error?: string;
  /** Warnings collected during execution */
  warnings: string[];
  /** Pipeline trace for debugging */
  trace: PipelineTrace;
}

export interface PipelineTrace {
  normalizedQuery?: NormalizedQuery;
  routeResult?: TurnRouteResult;
  structureLocation?: StructureLocation;
  evidenceCount: number;
  computation?: ComputedResult;
  verification?: TurnVerification;
  discovery?: DiscoveryTrace;
}

export interface DiscoveryTrace {
  entityInference?: {
    selected?: string;
    candidates: Array<{
      entity: string;
      matched: string;
      score: number;
    }>;
  };
  metricRefinements?: Array<{
    stage: "single_point" | "yoy" | "diff";
    workbookId: string;
    sheetName: string;
    fromMetric?: string;
    toMetric?: string;
    score?: number;
  }>;
  ratioInference?: {
    numeratorText?: string;
    denominatorText?: string;
    routingMetric?: string;
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function colLetter(c: number): string {
  let s = "";
  let n = c;
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}

function toNumber(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const cleaned = v.replace(/[,，\s¥$€%]/g, "");
    if (!cleaned || cleaned === "-" || cleaned === "--") return NaN;
    const n = Number(cleaned);
    return Number.isNaN(n) ? NaN : n;
  }
  return NaN;
}

function normalizeQuestionPhrase(phrase: string): string {
  let normalized = phrase.trim();
  if (!normalized) return "";

  normalized = normalized.replace(/^(关于|有关|的)/, "").trim();
  const trailingWords = [
    "是多少",
    "有多少",
    "是什么",
    "是什么呢",
    "是多少呢",
    "情况",
    "数据",
    "结果",
    "多少",
    "值",
    "是",
    "吗",
    "呢",
  ];

  let changed = true;
  while (changed && normalized.length >= 2) {
    changed = false;
    for (const suffix of trailingWords) {
      if (normalized.endsWith(suffix) && normalized.length > suffix.length + 1) {
        normalized = normalized.slice(0, -suffix.length).trim();
        changed = true;
        break;
      }
    }
  }

  return normalized;
}

function collectQuestionPhrases(question: string): string[] {
  const raw = question.match(/[\u4e00-\u9fffA-Za-z]{2,30}/g) ?? [];
  const normalized = raw
    .map((part) => normalizeQuestionPhrase(part))
    .filter((part) => part.length >= 2);
  return Array.from(new Set(normalized));
}

function rowHasNumericNeighbor(row: unknown[], anchorCol: number): boolean {
  for (let c = 0; c < row.length; c++) {
    if (c === anchorCol) continue;
    const num = toNumber(row[c]);
    if (!Number.isNaN(num)) return true;
  }
  return false;
}

function toLabel(v: unknown): string {
  if (v == null) return "";
  return String(v).trim();
}

function findHorizontalMergeAt(
  merges: XLSX.Range[],
  row: number,
  col: number,
): XLSX.Range | null {
  for (const merge of merges) {
    if (merge.s.r !== row || merge.e.r !== row) continue;
    if (col >= merge.s.c && col <= merge.e.c) return merge;
  }
  return null;
}

function getMergedLabel(
  rows: unknown[][],
  merges: XLSX.Range[],
  row: number,
  col: number,
): string {
  if (row < 0 || col < 0 || row >= rows.length) return "";
  for (const merge of merges) {
    if (row >= merge.s.r && row <= merge.e.r && col >= merge.s.c && col <= merge.e.c) {
      return toLabel(rows[merge.s.r]?.[merge.s.c]);
    }
  }
  return toLabel(rows[row]?.[col]);
}

function inferHeaderRange(
  rows: unknown[][],
  sheetMeta?: SheetMetadata,
): { headerStart: number; headerEnd: number; dataStart: number } {
  if (sheetMeta?.header) {
    const headerStart = Math.max(0, sheetMeta.header.headerRowRange[0] - 1);
    const headerEnd = Math.max(headerStart, sheetMeta.header.headerRowRange[1] - 1);
    return { headerStart, headerEnd, dataStart: headerEnd + 1 };
  }

  let headerStart = 0;
  let headerEnd = 0;
  for (let r = 0; r < Math.min(rows.length, 30); r++) {
    const nonEmpty = (rows[r] || []).filter((c) => toLabel(c) !== "").length;
    if (nonEmpty >= 2) {
      headerStart = r;
      break;
    }
  }
  for (let r = headerStart; r < Math.min(rows.length, 30); r++) {
    const row = rows[r] || [];
    const numCount = row.filter((c) => !Number.isNaN(toNumber(c))).length;
    const txtCount = row.filter((c) => typeof c === "string" && toLabel(c) !== "").length;
    if (numCount > txtCount && numCount >= 2) {
      headerEnd = r - 1;
      break;
    }
    headerEnd = r;
  }
  return { headerStart, headerEnd, dataStart: headerEnd + 1 };
}

function collectHeaderPathForColumn(
  rows: unknown[][],
  merges: XLSX.Range[],
  headerStart: number,
  headerEnd: number,
  col: number,
): string[] {
  const labels: string[] = [];
  const seen = new Set<string>();
  for (let r = headerStart; r <= Math.min(headerEnd, rows.length - 1); r++) {
    const label = getMergedLabel(rows, merges, r, col);
    if (!label || seen.has(label)) continue;
    seen.add(label);
    labels.push(label);
  }
  return labels;
}

function scoreHeaderPathAgainstMetric(path: string[], metricText: string): number {
  const metric = metricText.toLowerCase().trim();
  if (!metric) return 0;

  const fullPath = path.join(" ").toLowerCase();
  let score = 0;
  if (fullPath.includes(metric)) score += 8;

  for (const label of path) {
    const normalized = label.toLowerCase();
    if (!normalized) continue;
    if (normalized === metric) {
      score += 10;
      continue;
    }
    if (normalized.includes(metric) && metric.length >= 2) {
      score += 6;
      continue;
    }
    if (metric.includes(normalized) && normalized.length >= 3) {
      score += 3;
    }
  }

  return score;
}

function scoreAggregatePreference(path: string[]): number {
  let score = 0;
  for (const label of path) {
    if (label.includes("总计") || label.includes("合计")) score += 4;
    if (label.includes("金额") || label.includes("投入") || label.includes("拨款")) score += 2;
    if (label.includes("其中")) score -= 3;
    if (label.includes("增长") || label.includes("同比") || label.includes("%")) score -= 4;
  }
  return score;
}

function isRateLikePath(path: string[]): boolean {
  return path.some((label) =>
    label.includes("%") ||
    label.includes("增长") ||
    label.includes("同比") ||
    label.includes("比上年"),
  );
}

interface EntityMetricNoPeriodResolution {
  refs: string[];
  operation: "single_point" | "sum";
  confidence: number;
  reason: string;
}

function resolveEntityMetricWithoutPeriod(params: {
  rows: unknown[][];
  merges: XLSX.Range[];
  inspectResult: InspectSheetResult;
  metricText?: string;
  sheetMeta?: SheetMetadata;
}): EntityMetricNoPeriodResolution | null {
  const { rows, merges, inspectResult, metricText, sheetMeta } = params;
  if (!metricText) return null;
  if (inspectResult.entityAnchors.length === 0 || inspectResult.metricAnchors.length === 0) return null;

  const { headerStart, headerEnd, dataStart } = inferHeaderRange(rows, sheetMeta);
  const entityAnchor = [...inspectResult.entityAnchors]
    .sort((a, b) => b.confidence - a.confidence)
    .find((a) => a.row >= dataStart)
    ?? [...inspectResult.entityAnchors].sort((a, b) => b.confidence - a.confidence)[0];
  if (!entityAnchor) return null;

  const entityRow = entityAnchor.row;
  if (entityRow < 0 || entityRow >= rows.length) return null;

  const metricAnchors = [...inspectResult.metricAnchors].sort((a, b) => {
    const pathA = collectHeaderPathForColumn(rows, merges, headerStart, headerEnd, a.col);
    const pathB = collectHeaderPathForColumn(rows, merges, headerStart, headerEnd, b.col);
    const scoreA =
      scoreHeaderPathAgainstMetric(pathA, metricText) * 10 +
      scoreAggregatePreference(pathA) * 4 +
      (a.row <= headerEnd ? 8 : 0) +
      a.confidence * 5;
    const scoreB =
      scoreHeaderPathAgainstMetric(pathB, metricText) * 10 +
      scoreAggregatePreference(pathB) * 4 +
      (b.row <= headerEnd ? 8 : 0) +
      b.confidence * 5;
    if (scoreA !== scoreB) return scoreB - scoreA;
    return b.confidence - a.confidence;
  });
  for (const metricAnchor of metricAnchors) {
    let rangeStart = metricAnchor.col;
    let rangeEnd = metricAnchor.col;
    const metricMerge = findHorizontalMergeAt(merges, metricAnchor.row, metricAnchor.col);
    if (metricMerge && metricMerge.e.c > metricMerge.s.c) {
      rangeStart = metricMerge.s.c;
      rangeEnd = metricMerge.e.c;
    }

    const directValue = toNumber(rows[entityRow]?.[metricAnchor.col]);
    if (!Number.isNaN(directValue)) {
      return {
        refs: [`${colLetter(metricAnchor.col)}${entityRow + 1}`],
        operation: "single_point",
        confidence: Math.min(1, metricAnchor.confidence * entityAnchor.confidence),
        reason: `Direct value at entity row ${entityRow + 1} and metric column ${colLetter(metricAnchor.col)}`,
      };
    }

    const pickBestColumn = (startCol: number, endCol: number): number | null => {
      let bestCol: number | null = null;
      let bestScore = -Infinity;
      for (let c = startCol; c <= endCol; c++) {
        const numeric = toNumber(rows[entityRow]?.[c]);
        if (Number.isNaN(numeric)) continue;
        const path = collectHeaderPathForColumn(rows, merges, headerStart, headerEnd, c);
        const metricScore = scoreHeaderPathAgainstMetric(path, metricText);
        const aggregateScore = scoreAggregatePreference(path);
        const anchorBonus = c === metricAnchor.col ? 2 : 0;
        const totalScore = metricScore * 5 + aggregateScore * 3 + anchorBonus;
        if (bestCol === null || totalScore > bestScore || (totalScore === bestScore && c < bestCol)) {
          bestCol = c;
          bestScore = totalScore;
        }
      }
      return bestCol;
    };

    const childGroups: Array<{ start: number; end: number; label: string }> = [];
    const childRow = metricAnchor.row + 1;
    if (rangeEnd > rangeStart && childRow <= headerEnd) {
      for (let c = rangeStart; c <= rangeEnd;) {
        const merge = findHorizontalMergeAt(merges, childRow, c);
        const start = c;
        const end = merge ? Math.min(rangeEnd, merge.e.c) : c;
        const label = getMergedLabel(rows, merges, childRow, c);
        childGroups.push({ start, end, label });
        c = end + 1;
      }
    }

    if (childGroups.length >= 2) {
      const refs: string[] = [];
      for (const group of childGroups) {
        const col = pickBestColumn(group.start, group.end);
        if (col === null) continue;
        const path = collectHeaderPathForColumn(rows, merges, headerStart, headerEnd, col);
        if (isRateLikePath(path)) continue;
        refs.push(`${colLetter(col)}${entityRow + 1}`);
      }
      const uniqueRefs = Array.from(new Set(refs));
      if (uniqueRefs.length >= 2) {
        return {
          refs: uniqueRefs,
          operation: "sum",
          confidence: Math.min(1, metricAnchor.confidence * entityAnchor.confidence * 0.88),
          reason: `Derived aggregate from child header groups under "${toLabel(rows[metricAnchor.row]?.[metricAnchor.col])}"`,
        };
      }
    }

    const bestCol = pickBestColumn(rangeStart, rangeEnd);
    if (bestCol !== null) {
      return {
        refs: [`${colLetter(bestCol)}${entityRow + 1}`],
        operation: "single_point",
        confidence: Math.min(1, metricAnchor.confidence * entityAnchor.confidence * 0.82),
        reason: `Best metric column selected within header range ${colLetter(rangeStart)}-${colLetter(rangeEnd)}`,
      };
    }
  }

  return null;
}

function discoverMetricBySheetExploration(
  question: string,
  metricText: string | undefined,
  filePath: string,
  sheetName: string,
): { metricText?: string; score: number } {
  if (!metricText) return { score: -1 };

  const candidatePhrases = collectQuestionPhrases(question).filter((phrase) =>
    phrase.length > metricText.length &&
    phrase.includes(metricText) &&
    !phrase.includes("报表") &&
    !phrase.endsWith("表"),
  );
  if (candidatePhrases.length === 0) return { score: -1 };

  let rows: unknown[][];
  try {
    const workbook = XLSX.readFile(filePath);
    const worksheet = workbook.Sheets[sheetName];
    if (!worksheet) return { score: -1 };
    rows = XLSX.utils.sheet_to_json(worksheet, { header: 1 });
  } catch {
    return { score: -1 };
  }

  let bestCandidate: string | undefined;
  let bestScore = -1;

  for (const candidate of candidatePhrases) {
    for (let r = 0; r < Math.min(rows.length, 400); r++) {
      const row = rows[r] || [];
      for (let c = 0; c < row.length; c++) {
        const text = String(row[c] ?? "").trim();
        if (!text || !text.includes(candidate)) continue;

        let score = candidate.length * 2;
        if (text === candidate) score += 2;
        if (r >= 2) score += 2;
        if (rowHasNumericNeighbor(row, c)) score += 12;

        if (score > bestScore) {
          bestScore = score;
          bestCandidate = candidate;
        }
      }
    }
  }

  if (!bestCandidate) return { score: bestScore };
  if (bestScore < 12) return { score: bestScore };
  return { metricText: bestCandidate, score: bestScore };
}

function normalizeEntityToken(token: string): string[] {
  const trimmed = token.trim();
  if (!trimmed) return [];

  const tokens = new Set<string>();
  tokens.add(trimmed);

  // Remove common leading index prefixes such as "9-门店利润表" -> "门店利润表"
  const stripped = trimmed.replace(/^[\d]+[\-_.、\s]*/, "").trim();
  if (stripped.length >= 2) {
    tokens.add(stripped);
  }

  return Array.from(tokens).filter((item) => item.length >= 2);
}

function discoverEntityByWorkbookExploration(
  question: string,
  workbookMap: WorkbookMap,
): {
  selected?: string;
  candidates: Array<{ entity: string; matched: string; score: number }>;
} {
  const questionPhrases = new Set(collectQuestionPhrases(question));
  const bestScoreByEntity = new Map<string, { score: number; matched: string }>();

  for (const file of workbookMap.files) {
    const entityName = file.entitySemantic.entityDisplayName;
    const rawTokens = [
      file.entitySemantic.entityDisplayName,
      file.entitySemantic.entityId,
      ...file.entitySemantic.entityAliases,
      file.template.family,
      ...file.tags,
    ];

    for (const rawToken of rawTokens) {
      for (const token of normalizeEntityToken(rawToken)) {
        if (!question.includes(token) && !questionPhrases.has(token)) {
          continue;
        }

        let score = token.length * 2;
        if (token === file.entitySemantic.entityDisplayName) score += 4;
        if (token === file.entitySemantic.entityId) score += 2;
        if (question.includes(token)) score += 2;

        const existing = bestScoreByEntity.get(entityName);
        if (!existing || score > existing.score) {
          bestScoreByEntity.set(entityName, { score, matched: token });
        }
      }
    }
  }

  const ranked = Array.from(bestScoreByEntity.entries())
    .map(([entity, info]) => ({ entity, ...info }))
    .sort((a, b) => b.score - a.score);

  if (ranked.length === 0) {
    return { candidates: [] };
  }
  if (ranked[0].score < 6) {
    return { candidates: ranked };
  }
  if (ranked.length > 1 && ranked[0].score - ranked[1].score <= 1) {
    return { candidates: ranked };
  }

  return {
    selected: ranked[0].matched,
    candidates: ranked,
  };
}

const RATIO_QUERY_FILLERS = new Set([
  "请问",
  "帮我",
  "查询",
  "查下",
  "查一下",
  "查看",
  "统计",
  "分析",
  "计算",
  "多少",
  "是多少",
  "有多少",
  "是什么",
  "比例",
  "占比",
  "数据",
  "情况",
  "结果",
  "呢",
  "吗",
  "的",
  "请",
]);

const RATIO_METRIC_HINTS = [
  "收入",
  "利润",
  "成本",
  "费用",
  "现金流",
  "资产",
  "负债",
  "数量",
  "金额",
  "率",
];

function metricSegmentScore(text: string): number {
  let score = text.length;
  if (text.endsWith("表") || text.includes("报表")) score -= 8;
  if (text.includes("占比") || text.includes("比例")) score -= 4;
  let hintHits = 0;
  for (const hint of RATIO_METRIC_HINTS) {
    if (text.includes(hint)) hintHits += 1;
  }
  score += hintHits * 6;
  return score;
}

function pickMetricPhraseFromSegment(segment: string): string | undefined {
  const candidates = collectQuestionPhrases(segment)
    .map((part) => normalizeQuestionPhrase(part))
    .map((part) => part.replace(/的?(比例|占比)$/g, "").replace(/的$/g, "").trim())
    .map((part) => part.replace(/^(本月|当月|本年|本期|上月|上年|月|年|季)/g, "").trim())
    .filter((part) => part.length >= 2)
    .filter((part) => !RATIO_QUERY_FILLERS.has(part));
  if (candidates.length === 0) return undefined;

  const ranked = [...new Set(candidates)].sort((a, b) => {
    const scoreDiff = metricSegmentScore(b) - metricSegmentScore(a);
    if (scoreDiff !== 0) return scoreDiff;
    return b.length - a.length;
  });

  return ranked[0];
}

function extractRatioMetricPair(
  question: string,
  fallbackMetric?: string,
): { numeratorText?: string; denominatorText?: string } {
  const ratioMatch = question.match(/(.+?)占(.+?)(?:的)?(?:比例|占比)/);
  if (!ratioMatch) {
    return { numeratorText: fallbackMetric };
  }

  const numeratorText = pickMetricPhraseFromSegment(ratioMatch[1]) ?? fallbackMetric;
  const denominatorText = pickMetricPhraseFromSegment(ratioMatch[2]);

  return { numeratorText, denominatorText };
}

function normalizeMetricLabelForMatch(text: string): string {
  return text
    .replace(/\s+/g, "")
    .replace(/[：:]/g, "")
    .replace(/产生的/g, "")
    .replace(/本期|本月|本年|累计|其中/g, "")
    .trim();
}

function findBestMetricRow(rows: unknown[][], metricText: string | undefined): number {
  if (!metricText) return -1;
  const metricNormalized = normalizeMetricLabelForMatch(metricText);

  let bestRow = -1;
  let bestScore = -1;
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r] || [];
    for (let c = 0; c < Math.min(row.length, 6); c++) {
      const raw = String(row[c] ?? "").trim();
      if (!raw) continue;
      const rawNormalized = normalizeMetricLabelForMatch(raw);

      let score = -1;
      if (raw === metricText || rawNormalized === metricNormalized) score = 40;
      else if (
        raw.includes(metricText) ||
        metricText.includes(raw) ||
        rawNormalized.includes(metricNormalized) ||
        metricNormalized.includes(rawNormalized)
      ) {
        score = 24;
      }
      if (score < 0) continue;

      if (rowHasNumericNeighbor(row, c)) score += 10;
      score += Math.max(0, 4 - c);

      if (score > bestScore) {
        bestScore = score;
        bestRow = r;
      }
    }
  }

  return bestScore >= 20 ? bestRow : -1;
}

function buildConfirmations(
  query: NormalizedQuery,
  workbookMap: WorkbookMap,
): TurnConfirmations {
  const periodConfirmed = !!query.periodSlot && (
    query.periodSlot.length === 6 || /^\d{4}(0[1-9]|1[0-2]|13)$/.test(query.periodSlot)
  );

  let entityConfirmed = false;
  if (query.entityText) {
    const entityLower = query.entityText.toLowerCase().trim();
    const matchedIds = new Set<string>();
    for (const file of workbookMap.files) {
      const ent = file.entitySemantic;
      if (
        ent.entityId.toLowerCase() === entityLower ||
        ent.entityDisplayName.toLowerCase() === entityLower ||
        ent.entityAliases.some((a) => a.toLowerCase() === entityLower)
      ) {
        matchedIds.add(ent.entityId);
      }
    }
    entityConfirmed = matchedIds.size === 1;
  }

  return {
    entityConfirmed,
    periodConfirmed,
    metricConfirmed: false,
    scopeConfirmed: false,
  };
}

function pickBestCandidate(candidates: IntersectionCandidate[]): IntersectionCandidate {
  const sorted = [...candidates].sort((a, b) => {
    const aNum = typeof a.rawValue === "number" ? 1 : 0;
    const bNum = typeof b.rawValue === "number" ? 1 : 0;
    if (aNum !== bNum) return bNum - aNum;
    return b.confidence - a.confidence;
  });
  return sorted[0];
}

function pickSheetCandidateForWorkbook(
  routeResult: TurnRouteResult,
  workbookId: string,
  predicate?: (sheetName: string) => boolean,
) {
  const matchingSheets = routeResult.sheetCandidates.filter((candidate) =>
    candidate.workbookId === workbookId &&
    (!predicate || predicate(candidate.sheetName))
  );
  return matchingSheets[0]
    ?? routeResult.sheetCandidates.find((candidate) => candidate.workbookId === workbookId)
    ?? routeResult.sheetCandidates.find((candidate) => !predicate || predicate(candidate.sheetName))
    ?? routeResult.sheetCandidates[0];
}

function scoreWorkbookSheet(sheet: SheetMetadata, metricText?: string): number {
  if (sheet.role === "catalog" || sheet.role === "empty") return -1;
  if (!metricText) return 0;

  let score = 0;
  if (sheet.name.includes(metricText)) score += 50;
  if (sheet.keywords?.some((keyword) => keyword.includes(metricText) || metricText.includes(keyword))) {
    score += 40;
  }
  if (sheet.header?.headerCellsSample?.some((cell) => cell.includes(metricText) || metricText.includes(cell))) {
    score += 30;
  }

  const profitMetrics = ["营业收入", "营业成本", "利润", "净利润", "利润总额"];
  if (profitMetrics.some((keyword) => metricText.includes(keyword))) {
    if (sheet.name.includes("利润")) score += 25;
    if (sheet.name.includes("收入")) score += 25;
    if (sheet.keywords?.some((keyword) => keyword.includes("利润") || keyword.includes("收入"))) score += 15;
  }

  if (metricText.includes("现金流") && sheet.name.includes("现金流")) score += 30;
  if ((metricText.includes("资产") || metricText.includes("负债")) && sheet.name.includes("资产负债")) score += 30;

  return score;
}

function pickSheetFromWorkbook(
  workbook: WorkbookFileEntry | undefined,
  routeResult: TurnRouteResult,
  workbookId: string,
  metricText?: string,
  predicate?: (sheetName: string) => boolean,
): { sheetId: string; sheetName: string; sheetMeta?: SheetMetadata } | undefined {
  const routed = pickSheetCandidateForWorkbook(routeResult, workbookId, predicate);
  if (routed?.workbookId === workbookId) {
    return {
      sheetId: routed.sheetId,
      sheetName: routed.sheetName,
      sheetMeta: workbook?.sheets.find((sheet) => sheet.slug === routed.sheetId || sheet.name === routed.sheetName),
    };
  }

  const sheets = workbook?.sheets.filter((sheet) => !predicate || predicate(sheet.name)) ?? [];
  const sorted = [...sheets].sort((a, b) => scoreWorkbookSheet(b, metricText) - scoreWorkbookSheet(a, metricText));
  const best = sorted.find((sheet) => scoreWorkbookSheet(sheet, metricText) >= 0);
  if (!best) return undefined;

  return {
    sheetId: best.slug,
    sheetName: best.name,
    sheetMeta: best,
  };
}

function appendMetricRefinementTrace(
  trace: PipelineTrace,
  stage: "single_point" | "yoy" | "diff",
  workbookId: string,
  sheetName: string,
  fromMetric: string | undefined,
  toMetric: string | undefined,
  score: number | undefined,
): void {
  const metricRefinements = trace.discovery?.metricRefinements ?? [];
  metricRefinements.push({
    stage,
    workbookId,
    sheetName,
    fromMetric,
    toMetric,
    score,
  });
  trace.discovery = {
    ...(trace.discovery ?? {}),
    metricRefinements,
  };
}

function makeEvidenceEntry(id: string, loc: ValueLocation): EvidenceEntry {
  return {
    evidenceId: id,
    filePath: loc.filePath,
    sheetName: loc.sheetName,
    type: "cell",
    requestedRef: loc.cellRef,
    rawValue: loc.value,
    displayValue: String(loc.value),
    valid: true,
    validationErrors: [],
  };
}

function makeTurnEvidence(
  id: string,
  loc: ValueLocation,
  slot: string | undefined,
  metric: string | undefined,
  workbookId: string,
): TurnEvidence {
  return {
    evidenceId: id,
    provenance: {
      workbookId,
      filePath: loc.filePath,
      sheetId: "",
      sheetName: loc.sheetName,
      cell: loc.cellRef,
    },
    value: { rawValue: loc.value, displayValue: String(loc.value) },
    semantics: { periodSlot: slot, metricKey: metric },
  };
}

function isPeriodHeaderMatch(headerValue: string, periodSlot: string): boolean {
  const s = headerValue.trim();
  if (!s) return false;

  const year = periodSlot.slice(0, 4);
  const slot = parseInt(periodSlot.slice(4), 10);

  if (s === periodSlot) return true;

  if (slot === 13) {
    return s.includes("全年") || s.includes("年报") || s.includes(year);
  } else {
    const mm = String(slot).padStart(2, "0");
    if (s.includes(year) && (s.includes(`${slot}月`) || s.includes(`${mm}月`))) return true;
    if (s === `${year}/${mm}` || s === `${year}-${mm}`) return true;
  }

  return false;
}

interface ValueLocation {
  workbookId: string;
  filePath: string;
  sheetName: string;
  cellRef: string;
  value: number;
  metricText?: string;
}

// ---------------------------------------------------------------------------
// Main pipeline function
// ---------------------------------------------------------------------------

/**
 * Run a single question through the full QA pipeline.
 *
 * This is the main entry point for processing a report question without UI.
 * It executes the full chain: normalize → route → guard → inspect → read →
 * compute → verify, and returns a structured result.
 *
 * @param question - The raw natural language question
 * @param workbookMap - The loaded workbook map index
 * @param filePaths - Map of workbook ID → absolute file path
 * @param session - Optional session state for cross-turn context
 * @returns Structured pipeline result with answer or clarification
 */
export function runQuestion(
  question: string,
  workbookMap: WorkbookMap,
  filePaths: Record<string, string>,
  session?: Partial<SessionState>,
): PipelineResult {
  const warnings: string[] = [];
  const trace: PipelineTrace = { evidenceCount: 0 };

  try {
    // 1. Normalize query
    const query = normalizeQuery(question);
    const isRatioQuestion =
      query.intent === "aggregate" &&
      (question.includes("比例") || question.includes("占比"));

    const discoveredEntity = discoverEntityByWorkbookExploration(question, workbookMap);
    trace.discovery = {
      ...(trace.discovery ?? {}),
      entityInference: {
        selected: discoveredEntity.selected,
        candidates: discoveredEntity.candidates,
      },
    };
    if (!query.entityText && discoveredEntity.selected) {
      query.entityText = discoveredEntity.selected;
    }
    trace.normalizedQuery = query;

    const confirmations = buildConfirmations(query, workbookMap);

    // 2. Check blocking ambiguities
    const periodPreference = session?.confirmedContext?.periodPreference;
    const blockingAmbiguities = checkBlockingAmbiguities(query, confirmations, periodPreference);
    if (blockingAmbiguities.length > 0) {
      const first = blockingAmbiguities[0];
      return {
        success: true,
        clarification: {
          slot: first.type,
          question: first.message,
        },
        warnings,
        trace,
      };
    }

    if (isRatioQuestion && !query.periodSlot) {
      return {
        success: true,
        clarification: {
          slot: "period",
          question: "比例类问题需要明确期间。请补充具体期间（例如“2024年7月”或“2024年年报”）。",
        },
        warnings,
        trace,
      };
    }

    // 3. Route
    const routeResult = routeReportQuery(workbookMap, {
      entityText: query.entityText,
      periodText: query.periodText,
      periodSlot: query.periodSlot,
      metricText: query.metricText,
      comparisonSlot: query.comparisonSlot,
      intent: query.intent,
    });
    trace.routeResult = routeResult;
    warnings.push(...routeResult.warnings);

    if (routeResult.workbookCandidates.length === 0) {
      return {
        success: false,
        error: "No workbook candidates found by router",
        warnings,
        trace,
      };
    }

    // 4. Guard before read
    const guardResult = guardBeforeRead(query, confirmations, periodPreference);
    if (!guardResult.allowed) {
      return {
        success: true,
        clarification: {
          slot: guardResult.clarification?.pendingSlot ?? "period",
          question: guardResult.clarification?.question ?? "Clarification needed",
        },
        warnings,
        trace,
      };
    }

    // 5. Dispatch by operation type
    if (query.intent === "aggregate_yoy" && query.comparisonMode === "yoy") {
      return runYoyPipeline(question, query, workbookMap, filePaths, confirmations, warnings, trace);
    }

    if (query.intent === "aggregate" && question.includes("差")) {
      return runDiffPipeline(question, query, workbookMap, filePaths, warnings, trace);
    }

    if (query.intent === "aggregate" && (question.includes("比例") || question.includes("占比"))) {
      return runRatioPipeline(question, query, workbookMap, filePaths, warnings, trace);
    }

    // Single-point: locate → read → compute → verify
    return runSinglePointPipeline(question, query, workbookMap, filePaths, routeResult, confirmations, warnings, trace);
  } catch (err) {
    return {
      success: false,
      error: `Unhandled exception: ${err instanceof Error ? err.message : String(err)}`,
      warnings,
      trace,
    };
  }
}

// ---------------------------------------------------------------------------
// Single-point pipeline
// ---------------------------------------------------------------------------

function runSinglePointPipeline(
  question: string,
  query: NormalizedQuery,
  workbookMap: WorkbookMap,
  filePaths: Record<string, string>,
  routeResult: TurnRouteResult,
  confirmations: TurnConfirmations,
  warnings: string[],
  trace: PipelineTrace,
): PipelineResult {
  interface SheetAttempt {
    workbookId: string;
    filePath: string;
    sheetId: string;
    sheetName: string;
    sheetMeta?: SheetMetadata;
  }

  const attempts: SheetAttempt[] = [];
  for (const workbookCandidate of routeResult.workbookCandidates) {
    const wbEntry = workbookMap.files.find((file) => file.id === workbookCandidate.workbookId);
    const filePath = filePaths[workbookCandidate.workbookId];
    if (!wbEntry || !filePath) continue;

    const routedSheets = routeResult.sheetCandidates.filter(
      (sheet) => sheet.workbookId === workbookCandidate.workbookId,
    );

    if (routedSheets.length > 0) {
      for (const routed of routedSheets) {
        const sheetMeta = wbEntry.sheets.find((sheet) =>
          sheet.slug === routed.sheetId || sheet.name === routed.sheetName,
        );
        attempts.push({
          workbookId: workbookCandidate.workbookId,
          filePath,
          sheetId: routed.sheetId,
          sheetName: routed.sheetName,
          sheetMeta,
        });
      }
      continue;
    }

    const picked = pickSheetFromWorkbook(
      wbEntry,
      routeResult,
      workbookCandidate.workbookId,
      query.metricText,
    );
    if (!picked) continue;

    attempts.push({
      workbookId: workbookCandidate.workbookId,
      filePath,
      sheetId: picked.sheetId,
      sheetName: picked.sheetName,
      sheetMeta: picked.sheetMeta,
    });
  }

  const dedupedAttempts: SheetAttempt[] = [];
  const seen = new Set<string>();
  for (const attempt of attempts) {
    const key = `${attempt.workbookId}::${attempt.sheetName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    dedupedAttempts.push(attempt);
  }

  if (dedupedAttempts.length === 0) {
    return { success: false, error: "No sheet candidates found", warnings, trace };
  }

  const inspectWarnings: string[] = [];
  let lastReadError: string | undefined;
  let lastComputeError: string | undefined;

  for (const attempt of dedupedAttempts) {
    const metricExploration = discoverMetricBySheetExploration(
      question,
      query.metricText,
      attempt.filePath,
      attempt.sheetName,
    );
    const refinedMetricText = metricExploration.metricText ?? query.metricText;

    appendMetricRefinementTrace(
      trace,
      "single_point",
      attempt.workbookId,
      attempt.sheetName,
      query.metricText,
      refinedMetricText,
      metricExploration.score,
    );

    if (query.metricText && refinedMetricText && refinedMetricText !== query.metricText) {
      inspectWarnings.push(
        `Metric refined by sheet exploration: "${query.metricText}" -> "${refinedMetricText}" on ${attempt.sheetName}`,
      );
    }

    const inspectResult = inspectSheetStructure({
      filePath: attempt.filePath,
      sheetName: attempt.sheetName,
      periodSlot: query.periodSlot,
      metricText: refinedMetricText,
      entityText: query.entityText,
      sheetMetadata: attempt.sheetMeta,
    });
    inspectWarnings.push(...inspectResult.warnings);

    // No-period + entity-scoped pivot fallback:
    // derive the metric value from entity row and header hierarchy.
    if (!query.periodSlot &&
        inspectResult.entityAnchors.length > 0 &&
        inspectResult.metricAnchors.length > 0) {
      const workbook = XLSX.readFile(attempt.filePath);
      const worksheet = workbook.Sheets[attempt.sheetName];
      if (worksheet?.["!ref"]) {
        const rows: unknown[][] = XLSX.utils.sheet_to_json(worksheet, { header: 1, blankrows: true });
        const merges: XLSX.Range[] = worksheet["!merges"] || [];
        const resolved = resolveEntityMetricWithoutPeriod({
          rows,
          merges,
          inspectResult,
          metricText: refinedMetricText,
          sheetMeta: attempt.sheetMeta,
        });

        if (resolved && resolved.refs.length > 0) {
          const readResult = readSheetCells({
            filePath: attempt.filePath,
            sheetName: attempt.sheetName,
            refs: resolved.refs,
          });
          const validEvidence = readResult.evidences.filter((entry) => entry.valid);
          if (validEvidence.length === resolved.refs.length) {
            const evidenceIds = validEvidence.map((entry) => entry.evidenceId);
            const operation = resolved.operation === "sum" && evidenceIds.length >= 2
              ? "sum"
              : "single_point";
            const computed = computeReportMetric({
              operation,
              evidenceIds,
              evidences: validEvidence,
            });

            if (computed.success) {
              const turnEvidences: TurnEvidence[] = validEvidence.map((entry, index) => ({
                evidenceId: entry.evidenceId,
                provenance: {
                  workbookId: attempt.workbookId,
                  filePath: attempt.filePath,
                  sheetId: attempt.sheetId,
                  sheetName: attempt.sheetName,
                  cell: resolved.refs[index],
                },
                value: {
                  rawValue: typeof entry.rawValue === "number" ? entry.rawValue : toNumber(entry.rawValue),
                  displayValue: entry.displayValue ?? (entry.rawValue == null ? "" : String(entry.rawValue)),
                },
                semantics: {
                  periodSlot: query.periodSlot,
                  metricKey: refinedMetricText,
                },
              }));

              const verification = verifyFinalAnswer(turnEvidences, query, {
                ...confirmations,
                metricConfirmed: true,
                scopeConfirmed: true,
              });

              trace.structureLocation = {
                workbookId: attempt.workbookId,
                sheetId: attempt.sheetId,
                sheetName: attempt.sheetName,
                filePath: attempt.filePath,
                intersectionCandidates: resolved.refs.map((ref) => ({
                  cell: ref,
                  confidence: resolved.confidence,
                  reason: resolved.reason,
                })),
                warnings: [],
              };
              trace.evidenceCount = turnEvidences.length;
              trace.computation = computed;
              trace.verification = verification;

              return {
                success: true,
                answer: {
                  value: computed.rawValue,
                  displayValue: computed.displayValue,
                  formulaText: computed.formulaText,
                  provenance: resolved.refs.map((ref) => ({
                    file: attempt.filePath,
                    sheet: attempt.sheetName,
                    cell: ref,
                  })),
                },
                warnings,
                trace,
              };
            }

            lastComputeError = `Compute failed in no-period entity fallback: ${computed.errors.join("; ")}`;
          } else {
            lastReadError = `Failed to read no-period entity refs ${resolved.refs.join(", ")}: ${readResult.warnings.join("; ")}`;
          }
        }
      }
    }

    // Fallback for balance/pivot-like cases: no period anchors but has metric anchors.
    if (inspectResult.intersectionCandidates.length === 0 &&
        inspectResult.metricAnchors.length > 0 &&
        inspectResult.periodAnchors.length === 0) {
      const ma = inspectResult.metricAnchors[0];
      const workbook = XLSX.readFile(attempt.filePath);
      const worksheet = workbook.Sheets[attempt.sheetName];
      const rows: unknown[][] = XLSX.utils.sheet_to_json(worksheet, { header: 1 });
      const row = rows[ma.row] || [];
      for (let c = ma.col + 1; c < row.length; c++) {
        const maybeNumber = toNumber(row[c]);
        if (!Number.isNaN(maybeNumber)) {
          const fallbackRef = `${colLetter(c)}${ma.row + 1}`;
          const fallbackRead = readSheetCells({
            filePath: attempt.filePath,
            sheetName: attempt.sheetName,
            refs: [fallbackRef],
          });
          if (fallbackRead.evidences.length > 0 && fallbackRead.evidences[0].valid) {
            const fe = fallbackRead.evidences[0];
            const fcomputed = computeReportMetric({
              operation: "single_point",
              evidenceIds: [fe.evidenceId],
              evidences: [fe],
            });
            if (fcomputed.success) {
              const te: TurnEvidence = {
                evidenceId: fe.evidenceId,
                provenance: {
                  workbookId: attempt.workbookId,
                  filePath: attempt.filePath,
                  sheetId: attempt.sheetId,
                  sheetName: attempt.sheetName,
                  cell: fallbackRef,
                },
                value: {
                  rawValue: typeof fe.rawValue === "number" ? fe.rawValue : fcomputed.rawValue,
                  displayValue: fe.displayValue ?? fcomputed.displayValue,
                },
                semantics: {
                  periodSlot: query.periodSlot,
                  metricKey: refinedMetricText,
                },
              };
              const verification = verifyFinalAnswer([te], query, {
                ...confirmations,
                metricConfirmed: true,
                scopeConfirmed: true,
              });
              trace.structureLocation = {
                workbookId: attempt.workbookId,
                sheetId: attempt.sheetId,
                sheetName: attempt.sheetName,
                filePath: attempt.filePath,
                intersectionCandidates: [{
                  cell: fallbackRef,
                  confidence: ma.confidence * 0.5,
                  reason: `First numeric value in metric row "${refinedMetricText}" (no period anchor)`,
                }],
                warnings: [],
              };
              trace.evidenceCount = 1;
              trace.computation = fcomputed;
              trace.verification = verification;

              return {
                success: true,
                answer: {
                  value: fcomputed.rawValue,
                  displayValue: fcomputed.displayValue,
                  formulaText: fcomputed.formulaText,
                  provenance: [{
                    file: attempt.filePath,
                    sheet: attempt.sheetName,
                    cell: fallbackRef,
                  }],
                },
                warnings,
                trace,
              };
            }
            lastComputeError = `Compute failed: ${fcomputed.errors.join("; ")}`;
          } else {
            lastReadError = `Failed to read fallback cell ${fallbackRef}: ${fallbackRead.warnings.join("; ")}`;
          }
          break;
        }
      }
    }

    if (inspectResult.intersectionCandidates.length === 0) {
      continue;
    }

    const bestCandidate = pickBestCandidate(inspectResult.intersectionCandidates);
    const readResult = readSheetCells({
      filePath: attempt.filePath,
      sheetName: attempt.sheetName,
      refs: [bestCandidate.cellRef],
    });

    if (readResult.evidences.length === 0 || !readResult.evidences[0].valid) {
      lastReadError = `Failed to read cell ${bestCandidate.cellRef}: ${readResult.warnings.join("; ")}`;
      continue;
    }

    const evidence = readResult.evidences[0];
    const computed = computeReportMetric({
      operation: "single_point",
      evidenceIds: [evidence.evidenceId],
      evidences: [evidence],
    });

    if (!computed.success) {
      lastComputeError = `Compute failed: ${computed.errors.join("; ")}`;
      continue;
    }

    const turnEvidence: TurnEvidence = {
      evidenceId: evidence.evidenceId,
      provenance: {
        workbookId: attempt.workbookId,
        filePath: attempt.filePath,
        sheetId: attempt.sheetId,
        sheetName: attempt.sheetName,
        cell: bestCandidate.cellRef,
      },
      value: {
        rawValue: typeof evidence.rawValue === "number" ? evidence.rawValue : computed.rawValue,
        displayValue: evidence.displayValue ?? computed.displayValue,
      },
      semantics: {
        periodSlot: query.periodSlot,
        metricKey: refinedMetricText,
      },
    };

    const verification = verifyFinalAnswer([turnEvidence], query, {
      ...confirmations,
      metricConfirmed: true,
      scopeConfirmed: true,
    });

    trace.structureLocation = {
      workbookId: attempt.workbookId,
      sheetId: attempt.sheetId,
      sheetName: attempt.sheetName,
      filePath: attempt.filePath,
      intersectionCandidates: [{
        cell: bestCandidate.cellRef,
        confidence: bestCandidate.confidence,
        reason: bestCandidate.reason,
      }],
      warnings: [],
    };
    trace.evidenceCount = 1;
    trace.computation = computed;
    trace.verification = verification;

    return {
      success: true,
      answer: {
        value: computed.rawValue,
        displayValue: computed.displayValue,
        formulaText: computed.formulaText,
        provenance: [{
          file: attempt.filePath,
          sheet: attempt.sheetName,
          cell: bestCandidate.cellRef,
        }],
      },
      warnings,
      trace,
    };
  }

  const combinedWarnings = [...warnings, ...inspectWarnings];
  if (lastReadError) combinedWarnings.push(lastReadError);
  if (lastComputeError) combinedWarnings.push(lastComputeError);

  return {
    success: false,
    error: "No intersection candidates found",
    warnings: combinedWarnings,
    trace,
  };
}

// ---------------------------------------------------------------------------
// YoY pipeline
// ---------------------------------------------------------------------------

function runYoyPipeline(
  question: string,
  query: NormalizedQuery,
  workbookMap: WorkbookMap,
  filePaths: Record<string, string>,
  confirmations: TurnConfirmations,
  warnings: string[],
  trace: PipelineTrace,
): PipelineResult {
  if (!query.periodSlot || !query.comparisonSlot) {
    return { success: false, error: "YoY requires periodSlot and comparisonSlot", warnings, trace };
  }

  const currentSlot = query.periodSlot;
  const priorSlot = query.comparisonSlot;

  const currentValue = findValueInWorkbook(
    currentSlot,
    question,
    query,
    workbookMap,
    filePaths,
    trace,
    "yoy",
  );
  if (currentValue === null) {
    return { success: false, error: `Could not find current value for slot ${currentSlot}`, warnings, trace };
  }

  const priorValue = findPriorYearValue(currentValue, priorSlot, query);
  if (priorValue === null) {
    return { success: false, error: `Could not find prior value for slot ${priorSlot}`, warnings, trace };
  }

  // Compute YoY (without sameSlotGuard — YoY intentionally compares different year slots)
  const currentEvId = "ev-current";
  const priorEvId = "ev-prior";

  const computed = computeReportMetric({
    operation: "yoy",
    evidenceIds: [currentEvId, priorEvId],
    evidences: [
      makeEvidenceEntry(currentEvId, currentValue),
      makeEvidenceEntry(priorEvId, priorValue),
    ],
  });

  if (!computed.success) {
    return { success: false, error: `YoY compute failed: ${computed.errors.join("; ")}`, warnings, trace };
  }

  // Verify month consistency
  const currentMonth = currentSlot.slice(-2);
  const priorMonth = priorSlot.slice(-2);
  const monthConsistent = currentMonth === priorMonth;
  const is12v13 = (currentMonth === "12" && priorMonth === "13") || (currentMonth === "13" && priorMonth === "12");

  if (!monthConsistent || is12v13) {
    return { success: false, error: `YoY month mismatch: ${currentSlot} vs ${priorSlot}`, warnings, trace };
  }

  const turnEvidences: TurnEvidence[] = [
    makeTurnEvidence(
      currentEvId,
      currentValue,
      currentSlot,
      currentValue.metricText ?? query.metricText,
      currentValue.workbookId,
    ),
    makeTurnEvidence(
      priorEvId,
      priorValue,
      priorSlot,
      priorValue.metricText ?? currentValue.metricText ?? query.metricText,
      currentValue.workbookId,
    ),
  ];

  const verification = verifyFinalAnswer(turnEvidences, query, {
    entityConfirmed: true,
    periodConfirmed: true,
    metricConfirmed: true,
    scopeConfirmed: true,
  });

  trace.evidenceCount = 2;
  trace.computation = computed;
  trace.verification = verification;

  return {
    success: true,
    answer: {
      value: computed.rawValue,
      displayValue: computed.displayValue,
      formulaText: computed.formulaText,
      provenance: [
        { file: currentValue.filePath, sheet: currentValue.sheetName, cell: currentValue.cellRef },
        { file: priorValue.filePath, sheet: priorValue.sheetName, cell: priorValue.cellRef },
      ],
    },
    warnings,
    trace,
  };
}

// ---------------------------------------------------------------------------
// Diff pipeline
// ---------------------------------------------------------------------------

function runDiffPipeline(
  question: string,
  query: NormalizedQuery,
  workbookMap: WorkbookMap,
  filePaths: Record<string, string>,
  warnings: string[],
  trace: PipelineTrace,
): PipelineResult {
  const monthMatches = question.match(/(\d{1,2})月/g);
  const yearMatch = question.match(/(\d{4})年/);

  if (!monthMatches || monthMatches.length < 2 || !yearMatch) {
    return { success: false, error: "Could not extract two periods for diff", warnings, trace };
  }

  const year = yearMatch[1];
  const slot1 = `${year}${monthMatches[0].replace("月", "").padStart(2, "0")}`;
  const slot2 = `${year}${monthMatches[1].replace("月", "").padStart(2, "0")}`;

  const val1 = findValueInWorkbook(slot1, question, query, workbookMap, filePaths, trace, "diff");
  const val2 = findValueInWorkbook(slot2, question, query, workbookMap, filePaths, trace, "diff");

  if (val1 === null || val2 === null) {
    return {
      success: false,
      error: `Could not find values for diff: ${slot1}=${val1 !== null ? "found" : "missing"}, ${slot2}=${val2 !== null ? "found" : "missing"}`,
      warnings,
      trace,
    };
  }

  const ev1Id = "ev-diff-1";
  const ev2Id = "ev-diff-2";

  const computed = computeReportMetric({
    operation: "diff",
    evidenceIds: [ev1Id, ev2Id],
    evidences: [makeEvidenceEntry(ev1Id, val1), makeEvidenceEntry(ev2Id, val2)],
  });

  trace.evidenceCount = 2;
  trace.computation = computed;

  if (!computed.success) {
    return { success: false, error: `Diff compute failed: ${computed.errors.join("; ")}`, warnings, trace };
  }

  return {
    success: true,
    answer: {
      value: computed.rawValue,
      displayValue: computed.displayValue,
      formulaText: computed.formulaText,
      provenance: [
        { file: val1.filePath, sheet: val1.sheetName, cell: val1.cellRef },
        { file: val2.filePath, sheet: val2.sheetName, cell: val2.cellRef },
      ],
    },
    warnings,
    trace,
  };
}

// ---------------------------------------------------------------------------
// Ratio pipeline
// ---------------------------------------------------------------------------

function runRatioPipeline(
  question: string,
  query: NormalizedQuery,
  workbookMap: WorkbookMap,
  filePaths: Record<string, string>,
  warnings: string[],
  trace: PipelineTrace,
): PipelineResult {
  if (!query.periodSlot) {
    return {
      success: true,
      clarification: {
        slot: "period",
        question: "比例类问题需要明确期间。请补充具体期间（例如“2024年7月”或“2024年年报”）。",
      },
      warnings,
      trace,
    };
  }

  const ratioMetrics = extractRatioMetricPair(question, query.metricText);
  const routingMetric = ratioMetrics.numeratorText ?? ratioMetrics.denominatorText ?? query.metricText ?? "比例";
  trace.discovery = {
    ...(trace.discovery ?? {}),
    ratioInference: {
      numeratorText: ratioMetrics.numeratorText,
      denominatorText: ratioMetrics.denominatorText,
      routingMetric,
    },
  };

  // Route to candidate sheet by ratio-related metric phrase.
  const routeResult = routeReportQuery(workbookMap, {
    entityText: query.entityText,
    periodSlot: query.periodSlot,
    metricText: routingMetric,
    intent: "aggregate",
  });

  if (routeResult.workbookCandidates.length === 0) {
    return { success: false, error: "No workbook found for ratio", warnings, trace };
  }

  const wb = routeResult.workbookCandidates[0];
  const wbEntry = workbookMap.files.find((file) => file.id === wb.workbookId);
  const ratioSheet = pickSheetFromWorkbook(
    wbEntry,
    routeResult,
    wb.workbookId,
    routingMetric,
  );

  if (!ratioSheet) {
    return { success: false, error: "No suitable sheet found for ratio query", warnings, trace };
  }

  const filePath = filePaths[wb.workbookId];
  if (!filePath) {
    return { success: false, error: `No file path for ${wb.workbookId}`, warnings, trace };
  }

  const ratioWb = XLSX.readFile(filePath);
  const ws = ratioWb.Sheets[ratioSheet.sheetName];
  if (!ws || !ws["!ref"]) {
    return { success: false, error: "Ratio target sheet is empty", warnings, trace };
  }
  const rows: unknown[][] = XLSX.utils.sheet_to_json(ws, { header: 1 });

  // Find period column
  let periodCol = -1;
  const headerRow = rows[0] || [];
  for (let c = 0; c < headerRow.length; c++) {
    if (isPeriodHeaderMatch(String(headerRow[c] ?? ""), query.periodSlot!)) {
      periodCol = c;
      break;
    }
  }
  if (periodCol === -1) {
    for (let c = 1; c < headerRow.length; c++) {
      if (typeof rows[1]?.[c] === "number") {
        periodCol = c;
        break;
      }
    }
  }

  const numRow = findBestMetricRow(rows, ratioMetrics.numeratorText);
  const denomRow = findBestMetricRow(rows, ratioMetrics.denominatorText);

  if (numRow === -1 || denomRow === -1 || periodCol === -1) {
    return {
      success: false,
      error: `Could not locate ratio components on sheet ${ratioSheet.sheetName} (numerator="${ratioMetrics.numeratorText ?? "?"}", denominator="${ratioMetrics.denominatorText ?? "?"}")`,
      warnings,
      trace,
    };
  }

  const numRef = `${colLetter(periodCol)}${numRow + 1}`;
  const denomRef = `${colLetter(periodCol)}${denomRow + 1}`;

  const readNum = readSheetCells({ filePath, sheetName: ratioSheet.sheetName, refs: [numRef] });
  const readDenom = readSheetCells({ filePath, sheetName: ratioSheet.sheetName, refs: [denomRef] });

  if (readNum.evidences.length === 0 || readDenom.evidences.length === 0) {
    return { success: false, error: "Failed to read numerator/denominator", warnings, trace };
  }

  const numEv = { ...readNum.evidences[0], evidenceId: "ratio-num" };
  const denomEv = { ...readDenom.evidences[0], evidenceId: "ratio-denom" };

  const computed = computeReportMetric({
    operation: "ratio",
    evidenceIds: [numEv.evidenceId, denomEv.evidenceId],
    evidences: [numEv, denomEv],
  });

  trace.evidenceCount = 2;
  trace.computation = computed;

  if (!computed.success) {
    return { success: false, error: `Ratio compute failed: ${computed.errors.join("; ")}`, warnings, trace };
  }

  return {
    success: true,
    answer: {
      value: computed.rawValue,
      displayValue: computed.displayValue,
      formulaText: computed.formulaText,
      provenance: [
        { file: filePath, sheet: ratioSheet.sheetName, cell: numRef },
        { file: filePath, sheet: ratioSheet.sheetName, cell: denomRef },
      ],
    },
    warnings,
    trace,
  };
}

// ---------------------------------------------------------------------------
// Shared value-finding helpers
// ---------------------------------------------------------------------------

function findValueInWorkbook(
  periodSlot: string,
  question: string,
  query: NormalizedQuery,
  workbookMap: WorkbookMap,
  filePaths: Record<string, string>,
  trace?: PipelineTrace,
  stage: "yoy" | "diff" = "yoy",
): ValueLocation | null {
  let candidates = workbookMap.files.filter((f) => f.period === periodSlot);

  if (query.entityText) {
    const entityLower = query.entityText.toLowerCase();
    const entityFiltered = candidates.filter((f) => {
      const ent = f.entitySemantic;
      return (
        ent.entityId.toLowerCase() === entityLower ||
        ent.entityDisplayName.toLowerCase() === entityLower ||
        ent.entityAliases.some((a) => a.toLowerCase() === entityLower)
      );
    });
    if (entityFiltered.length > 0) candidates = entityFiltered;
  }

  if (candidates.length === 0) return null;

  const wb = candidates[0];
  const filePath = filePaths[wb.id];
  if (!filePath) return null;

  let bestSheet = wb.sheets.find(
    (s) => query.metricText && s.keywords?.some(
      (k) => k.includes(query.metricText!) || query.metricText!.includes(k),
    ),
  );
  if (!bestSheet) {
    bestSheet = wb.sheets.find((s) => query.metricText && s.name.includes(query.metricText));
  }
  if (!bestSheet) {
    const profitKeywords = ["营业收入", "利润", "成本", "净利润"];
    if (query.metricText && profitKeywords.some((k) => query.metricText!.includes(k))) {
      bestSheet = wb.sheets.find((s) => s.name.includes("利润"));
    }
  }
  if (!bestSheet) {
    bestSheet = wb.sheets.find((s) => s.role !== "catalog" && s.role !== "empty");
  }
  if (!bestSheet) return null;

  const metricExploration = discoverMetricBySheetExploration(
    question,
    query.metricText,
    filePath,
    bestSheet.name,
  );
  const refinedMetricText = metricExploration.metricText ?? query.metricText;
  if (trace) {
    appendMetricRefinementTrace(
      trace,
      stage,
      wb.id,
      bestSheet.name,
      query.metricText,
      refinedMetricText,
      metricExploration.score,
    );
  }

  const inspectResult = inspectSheetStructure({
    filePath,
    sheetName: bestSheet.name,
    periodSlot,
    metricText: refinedMetricText,
    entityText: query.entityText,
    sheetMetadata: bestSheet,
  });

  if (inspectResult.intersectionCandidates.length === 0) return null;

  const bestCandidate = pickBestCandidate(inspectResult.intersectionCandidates);

  const readResult = readSheetCells({
    filePath,
    sheetName: bestSheet.name,
    refs: [bestCandidate.cellRef],
  });

  if (readResult.evidences.length === 0) return null;

  const ev = readResult.evidences[0];
  const numVal = toNumber(ev.rawValue);
  if (!Number.isFinite(numVal)) return null;

  return {
    workbookId: wb.id,
    filePath,
    sheetName: bestSheet.name,
    cellRef: bestCandidate.cellRef,
    value: numVal,
    metricText: refinedMetricText,
  };
}

function findPriorYearValue(
  currentLocation: ValueLocation,
  priorSlot: string,
  query: NormalizedQuery,
): ValueLocation | null {
  const { filePath, sheetName, workbookId } = currentLocation;

  const inspectResult = inspectSheetStructure({
    filePath,
    sheetName,
    periodSlot: priorSlot,
    metricText: currentLocation.metricText ?? query.metricText,
  });

  if (inspectResult.intersectionCandidates.length === 0) return null;

  const best = pickBestCandidate(inspectResult.intersectionCandidates);

  const readResult = readSheetCells({
    filePath,
    sheetName,
    refs: [best.cellRef],
  });

  if (readResult.evidences.length === 0) return null;

  const ev = readResult.evidences[0];
  const numVal = toNumber(ev.rawValue);
  if (!Number.isFinite(numVal)) return null;

  return {
    workbookId,
    filePath,
    sheetName,
    cellRef: best.cellRef,
    value: numVal,
    metricText: currentLocation.metricText ?? query.metricText,
  };
}
