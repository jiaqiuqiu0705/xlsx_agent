/**
 * Route report query: match a normalized user query to candidate workbooks and sheets.
 *
 * Given entity, period, metric, and intent, searches the workbook_map.json index
 * to find at most 3 workbook candidates and at most 3 sheet candidates,
 * with scores, reasons, warnings, and ambiguity dimensions.
 */

import type { WorkbookMap, WorkbookFileEntry, SheetMetadata } from "../kb/types.js";
import type {
  RouteQueryInput,
  RouteResult,
  WorkbookCandidate,
  SheetCandidate,
  AmbiguityDimension,
} from "./types.js";

// ---------------------------------------------------------------------------
// Max candidates
// ---------------------------------------------------------------------------

const MAX_WORKBOOK_CANDIDATES = 3;
const MAX_SHEET_CANDIDATES = 3;

// ---------------------------------------------------------------------------
// Period parsing helpers
// ---------------------------------------------------------------------------

/**
 * Parse period text into a structured form.
 *
 * Recognized patterns:
 * - "202407" or "2024年7月" → { year: 2024, slot: 7, kind: "monthly" }
 * - "202413" or "2024年年报" → { year: 2024, slot: 13, kind: "annual_report" }
 * - "2024年" → { year: 2024, slot: null, kind: "unknown" }
 * - "2024年全年" → { year: 2024, slot: 13, kind: "annual_report" }
 */
function parsePeriodText(text: string): {
  year: number;
  slot: number | null;
  kind: "monthly" | "annual_report" | "unknown";
} | null {
  // Pure period code: "202407", "202413"
  const codeMatch = text.match(/^(\d{4})(0[1-9]|1[0-2]|13)$/);
  if (codeMatch) {
    const year = parseInt(codeMatch[1], 10);
    const slot = parseInt(codeMatch[2], 10);
    return { year, slot, kind: slot === 13 ? "annual_report" : "monthly" };
  }

  // "YYYY年M月" or "YYYY年MM月"
  const monthMatch = text.match(/(\d{4})年(\d{1,2})月/);
  if (monthMatch) {
    const year = parseInt(monthMatch[1], 10);
    const slot = parseInt(monthMatch[2], 10);
    if (slot >= 1 && slot <= 12) {
      return { year, slot, kind: "monthly" };
    }
  }

  // "YYYY年全年" or "YYYY年年报"
  const annualMatch = text.match(/(\d{4})年(全年|年报)/);
  if (annualMatch) {
    return { year: parseInt(annualMatch[1], 10), slot: 13, kind: "annual_report" };
  }

  // "YYYY年" alone — ambiguous
  const yearOnlyMatch = text.match(/^(\d{4})年$/);
  if (yearOnlyMatch) {
    return { year: parseInt(yearOnlyMatch[1], 10), slot: null, kind: "unknown" };
  }

  // Year only digits: "2024"
  const yearDigits = text.match(/^(\d{4})$/);
  if (yearDigits) {
    return { year: parseInt(yearDigits[1], 10), slot: null, kind: "unknown" };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Scoring helpers
// ---------------------------------------------------------------------------

interface ScoredWorkbook {
  entry: WorkbookFileEntry;
  score: number;
  reasonParts: string[];
}

interface WorkbookMetricAffinity {
  bestSheetScore: number;
  bestSheetName: string | null;
}

/**
 * Score a workbook entry against the query.
 *
 * Scoring breakdown:
 * - Period exact match: +40
 * - Period year match (slot ambiguous): +15
 * - Period year match (slot mismatch): +5
 * - Entity exact alias match: +30
 * - Entity partial match: +15
 * - Entity family tag match: +10
 */
function scoreWorkbook(
  entry: WorkbookFileEntry,
  query: RouteQueryInput,
  parsedPeriod: ReturnType<typeof parsePeriodText>,
): ScoredWorkbook {
  let score = 0;
  const reasonParts: string[] = [];
  const isUnknownPeriod =
    entry.period === "unknown" ||
    entry.periodType === "unknown" ||
    entry.periodSemantic.periodKind === "unknown";

  // --- Period scoring ---
  if (parsedPeriod && parsedPeriod.slot !== null) {
    const ps = entry.periodSemantic;
    if (ps.periodYear === parsedPeriod.year && ps.periodSlot === parsedPeriod.slot) {
      score += 40;
      reasonParts.push(`period exact match (${entry.period})`);
    } else if (ps.periodYear === parsedPeriod.year) {
      score += 5;
      reasonParts.push(`period year match, slot differs`);
    }
  } else if (parsedPeriod && parsedPeriod.slot === null) {
    // Year-only match — could match monthly or annual
    if (entry.periodSemantic.periodYear === parsedPeriod.year) {
      score += 15;
      reasonParts.push(`period year match (slot unresolved)`);
    }
  }

  // Also match periodSlot if provided directly (from normalizer)
  if (query.periodSlot && !parsedPeriod?.slot) {
    if (entry.period === query.periodSlot) {
      score += 40;
      reasonParts.push(`periodSlot exact match`);
    }
  }

  // --- Entity scoring ---
  if (query.entityText) {
    const ent = entry.entitySemantic;
    const entityLower = query.entityText.toLowerCase().trim();

    // Check entityId
    if (ent.entityId.toLowerCase() === entityLower) {
      score += 30;
      reasonParts.push(`entity ID match`);
    }
    // Check displayName
    else if (ent.entityDisplayName.toLowerCase() === entityLower) {
      score += 30;
      reasonParts.push(`entity display name exact match`);
    }
    // Check aliases (exact, or Chinese substring containment)
    else if (ent.entityAliases.some((a) => {
      const aliasLower = a.toLowerCase();
      if (aliasLower === entityLower) return true;
      // Allow Chinese substring matching (e.g., "示例" in "示例合并口径")
      const hasChinese = /[\u4e00-\u9fff]/.test(aliasLower) || /[\u4e00-\u9fff]/.test(entityLower);
      if (hasChinese && aliasLower.length >= 2) {
        return entityLower.includes(aliasLower) || aliasLower.includes(entityLower);
      }
      return false;
    })) {
      score += 30;
      reasonParts.push(`entity alias match`);
    }
    // Partial: check if entity text matches tag or family exactly
    else if (
      entry.tags.some((t) => t.toLowerCase() === entityLower) ||
      entry.template.family.toLowerCase() === entityLower
    ) {
      score += 10;
      reasonParts.push(`entity tag/family match`);
    }
  }

  // --- Unknown-period downweight ---
  if (isUnknownPeriod) {
    const hasPeriodConstraint = !!query.periodText || !!query.periodSlot;
    if (hasPeriodConstraint) {
      score -= 18;
      reasonParts.push("period unknown (downweighted for period-constrained query)");
    } else {
      score -= 4;
      reasonParts.push("period unknown (slight downweight)");
    }
  }

  return { entry, score, reasonParts };
}

interface ScoredSheet {
  workbookId: string;
  sheetMeta: SheetMetadata;
  score: number;
  reasonParts: string[];
}

function hasChineseBigramMatch(text: string, metric: string): boolean {
  if (!/[\u4e00-\u9fff]/.test(text) || !/[\u4e00-\u9fff]/.test(metric)) {
    return false;
  }
  if (metric.length < 2) return false;

  for (let i = 0; i <= metric.length - 2; i++) {
    const sub = metric.slice(i, i + 2);
    if (/[\u4e00-\u9fff]{2}/.test(sub) && text.includes(sub)) {
      return true;
    }
  }
  return false;
}

/**
 * Score a sheet against metric and intent keywords.
 *
 * Scoring breakdown:
 * - Metric keyword exact match in sheet name: +30
 * - Metric keyword partial match in sheet name: +15
 * - Metric keyword match in sheet keywords: +20
 * - Metric keyword match in header cells sample: +15
 * - Layout type match for intent: +10
 */
function scoreSheet(
  workbookId: string,
  sheet: SheetMetadata,
  query: RouteQueryInput,
): ScoredSheet {
  let score = 0;
  const reasonParts: string[] = [];

  if (query.metricText) {
    const metricLower = query.metricText.toLowerCase().trim();

    // Check sheet name
    const nameLower = sheet.name.toLowerCase();
    if (nameLower.includes(metricLower)) {
      score += 30;
      reasonParts.push(`metric in sheet name`);
    }
    // Also check Chinese partial matching: "利润" should match "利润及利润分配表"
    else {
      const metricChars = [...metricLower].filter((c) => /[\u4e00-\u9fff]/.test(c));
      if (metricChars.length >= 2 && metricChars.some((c) => nameLower.includes(c))) {
        // More refined: check if at least 2-char substring matches
        for (let i = 0; i <= metricLower.length - 2; i++) {
          const sub = metricLower.slice(i, i + 2);
          if (nameLower.includes(sub)) {
            score += 15;
            reasonParts.push(`metric partial match in sheet name`);
            break;
          }
        }
      }
    }

    // Check sheet keywords
    if (sheet.keywords) {
      const kwMatch = sheet.keywords.some(
        (k) => k.toLowerCase().includes(metricLower) || metricLower.includes(k.toLowerCase()),
      );
      if (kwMatch) {
        score += 20;
        reasonParts.push(`metric keyword match`);
      } else {
        const kwPartial = sheet.keywords.some((k) =>
          hasChineseBigramMatch(k.toLowerCase(), metricLower),
        );
        if (kwPartial) {
          score += 8;
          reasonParts.push(`metric partial match in sheet keywords`);
        }
      }
    }

    // Check header cells sample
    if (sheet.header?.headerCellsSample) {
      const headerMatch = sheet.header.headerCellsSample.some(
        (h) => h.toLowerCase().includes(metricLower) || metricLower.includes(h.toLowerCase()),
      );
      if (headerMatch) {
        score += 15;
        reasonParts.push(`metric in header cells`);
      } else {
        const headerPartial = sheet.header.headerCellsSample.some((h) =>
          hasChineseBigramMatch(h.toLowerCase(), metricLower),
        );
        if (headerPartial) {
          score += 6;
          reasonParts.push(`metric partial match in header cells`);
        }
      }
    }
  }

  // Intent-based layout preference
  if (query.intent === "aggregate_yoy" || query.intent === "aggregate") {
    if (sheet.layoutType === "statement" || sheet.layoutType === "symmetric_balance_sheet") {
      score += 10;
      reasonParts.push(`layout type suitable for aggregation`);
    }
  }

  return { workbookId, sheetMeta: sheet, score, reasonParts };
}

function computeWorkbookMetricAffinity(
  entry: WorkbookFileEntry,
  query: RouteQueryInput,
): WorkbookMetricAffinity {
  if (!query.metricText) {
    return {
      bestSheetScore: 0,
      bestSheetName: null,
    };
  }

  // Use metric text only for affinity so intent/layout bonuses do not dominate fallback.
  const metricOnlyQuery: RouteQueryInput = { metricText: query.metricText };
  let bestSheetScore = 0;
  let bestSheetName: string | null = null;

  for (const sheet of entry.sheets) {
    if (sheet.role === "catalog" || sheet.role === "empty") continue;
    const scored = scoreSheet(entry.id, sheet, metricOnlyQuery);
    if (scored.score > bestSheetScore) {
      bestSheetScore = scored.score;
      bestSheetName = sheet.name;
    }
  }

  return { bestSheetScore, bestSheetName };
}

// ---------------------------------------------------------------------------
// Ambiguity detection
// ---------------------------------------------------------------------------

function detectAmbiguities(
  query: RouteQueryInput,
  parsedPeriod: ReturnType<typeof parsePeriodText>,
  workbookCandidates: WorkbookCandidate[],
  sheetCandidates: SheetCandidate[],
): AmbiguityDimension[] {
  const ambiguities: AmbiguityDimension[] = [];

  // Period ambiguity: year-only without slot resolution
  if (parsedPeriod && parsedPeriod.slot === null && !query.periodSlot) {
    ambiguities.push({
      type: "period",
      level: "high",
      blocking: true,
      message: `Period "${query.periodText}" specifies a year but not whether monthly or annual report is needed`,
      detail: { periodText: query.periodText, year: parsedPeriod.year },
    });
  }

  // Period slot conflict: periodText implies one slot, periodSlot implies another
  if (parsedPeriod?.slot && query.periodSlot) {
    const normalizedTextSlot = `${parsedPeriod.year}${String(parsedPeriod.slot).padStart(2, "0")}`;
    if (normalizedTextSlot !== query.periodSlot) {
      ambiguities.push({
        type: "period",
        level: "high",
        blocking: true,
        message: `Period conflict: periodText resolves to ${normalizedTextSlot}, but periodSlot is ${query.periodSlot}`,
        detail: {
          periodTextSlot: normalizedTextSlot,
          periodSlot: query.periodSlot,
        },
      });
    }
  }

  // Entity ambiguity: multiple candidates with different entities
  if (workbookCandidates.length > 1) {
    const entityIds = new Set(workbookCandidates.map((c) => c.workbookId));
    if (entityIds.size > 1 && query.entityText) {
      ambiguities.push({
        type: "entity",
        level: "medium",
        blocking: false,
        message: `Multiple workbook candidates found for entity "${query.entityText}"`,
        detail: {
          entityText: query.entityText,
          candidateCount: workbookCandidates.length,
        },
      });
    }
  }

  // Metric ambiguity: no clear sheet candidate
  if (query.metricText && workbookCandidates.length > 0) {
    if (sheetCandidates.length === 0) {
      ambiguities.push({
        type: "metric",
        level: "medium",
        blocking: false,
        message: `No sheet clearly matches metric "${query.metricText}"`,
        detail: { metricText: query.metricText },
      });
    } else if (sheetCandidates[0].score === 0) {
      // Sheets were returned as low-confidence fallback, not real metric matches
      ambiguities.push({
        type: "metric",
        level: "medium",
        blocking: false,
        message: `No sheet clearly matches metric "${query.metricText}"`,
        detail: { metricText: query.metricText, fallback: true },
      });
    }
  }

  // Scope ambiguity: multiple sheet candidates with similar scores
  if (sheetCandidates.length >= 2) {
    const topScore = sheetCandidates[0].score;
    const secondScore = sheetCandidates[1].score;
    if (topScore - secondScore < 5) {
      ambiguities.push({
        type: "scope",
        level: "low",
        blocking: false,
        message: `Multiple sheet candidates have similar scores, scope may be ambiguous`,
        detail: {
          topSheet: sheetCandidates[0].sheetName,
          secondSheet: sheetCandidates[1].sheetName,
          scoreDiff: topScore - secondScore,
        },
      });
    }
  }

  // Candidate quality ambiguity: period-constrained query but candidate period semantics are unknown
  if ((query.periodText || query.periodSlot) && workbookCandidates.some((candidate) => candidate.periodType === "unknown")) {
    ambiguities.push({
      type: "period",
      level: "medium",
      blocking: false,
      message: "Some candidates have unresolved period semantics (unknown), routing confidence may be lower.",
      detail: {
        unknownPeriodCandidates: workbookCandidates.filter((candidate) => candidate.periodType === "unknown").map((candidate) => candidate.workbookId),
      },
    });
  }

  return ambiguities;
}

// ---------------------------------------------------------------------------
// Period-slot conflict warning
// ---------------------------------------------------------------------------

function checkPeriodConflict(
  query: RouteQueryInput,
  parsedPeriod: ReturnType<typeof parsePeriodText>,
): string | null {
  if (!parsedPeriod?.slot || !query.periodSlot) return null;

  const textSlot = String(parsedPeriod.slot).padStart(2, "0");
  const querySlot = query.periodSlot;

  // Normalize both to comparable format
  const normalizedTextSlot = `${parsedPeriod.year}${textSlot}`;
  if (normalizedTextSlot !== querySlot) {
    return `Period conflict: periodText resolves to ${normalizedTextSlot} but periodSlot is ${querySlot}`;
  }

  return null;
}

// ---------------------------------------------------------------------------
// Main route function
// ---------------------------------------------------------------------------

/**
 * Route a normalized report query to candidate workbooks and sheets.
 *
 * Searches the workbook_map index to find at most 3 workbook candidates
 * and at most 3 sheet candidates, with scores, reasons, warnings,
 * and ambiguity dimensions.
 *
 * @param workbookMap - The loaded workbook_map.json index
 * @param query - Normalized query parameters
 * @returns Route result with candidates, warnings, and ambiguities
 */
export function routeReportQuery(
  workbookMap: WorkbookMap,
  query: RouteQueryInput,
): RouteResult {
  const warnings: string[] = [];
  const files = workbookMap.files;

  // Parse period text
  const parsedPeriod = query.periodText
    ? parsePeriodText(query.periodText)
    : null;

  // Check for period text/slot conflict
  const periodConflict = checkPeriodConflict(query, parsedPeriod);
  if (periodConflict) {
    warnings.push(periodConflict);
  }

  // --- Score workbooks ---
  const scoredWorkbooks = files.map((entry) =>
    scoreWorkbook(entry, query, parsedPeriod),
  );

  // Pre-compute workbook metric affinity for later fallback/rerank.
  const metricAffinityByWorkbook = new Map<string, WorkbookMetricAffinity>();
  if (query.metricText) {
    for (const entry of files) {
      metricAffinityByWorkbook.set(
        entry.id,
        computeWorkbookMetricAffinity(entry, query),
      );
    }
  }

  const hasEntitySignal = !!query.entityText?.trim();
  const hasStrongPeriodSignal =
    !!query.periodSlot || (parsedPeriod !== null && parsedPeriod.slot !== null);
  const weakEntityPeriodSignals = !hasEntitySignal && !hasStrongPeriodSignal;

  // Metric-only / weak-constraint queries: add bounded metric affinity signal.
  if (query.metricText && weakEntityPeriodSignals) {
    for (const scored of scoredWorkbooks) {
      const affinity = metricAffinityByWorkbook.get(scored.entry.id);
      if (!affinity || affinity.bestSheetScore <= 0) continue;

      const boost = Math.min(affinity.bestSheetScore, 20);
      scored.score += boost;
      const sheetHint = affinity.bestSheetName
        ? ` via "${affinity.bestSheetName}"`
        : "";
      scored.reasonParts.push(`metric affinity boost +${boost}${sheetHint}`);
    }
  }

  // Sort by score descending
  scoredWorkbooks.sort((a, b) => b.score - a.score);

  // Take top candidates (only those with score > 0)
  let topWorkbooks = scoredWorkbooks
    .filter((s) => s.score > 0)
    .slice(0, MAX_WORKBOOK_CANDIDATES);

  // Final recall fallback: no workbook score signal, but metric exists.
  // Route by best sheet-level metric affinity to avoid empty candidate sets.
  if (topWorkbooks.length === 0 && query.metricText) {
    const fallbackByMetric = scoredWorkbooks
      .map((scored) => ({
        scored,
        affinity: metricAffinityByWorkbook.get(scored.entry.id),
      }))
      .sort((a, b) => {
        const affinityDiff =
          (b.affinity?.bestSheetScore ?? 0) - (a.affinity?.bestSheetScore ?? 0);
        if (affinityDiff !== 0) return affinityDiff;
        return b.scored.score - a.scored.score;
      })
      .slice(0, MAX_WORKBOOK_CANDIDATES)
      .map(({ scored, affinity }) => {
        const affinityScore = affinity?.bestSheetScore ?? 0;
        const fallbackBoost = Math.min(Math.max(affinityScore, 0), 20);
        const fallbackReason = affinity?.bestSheetName
          ? `fallback by sheet metric affinity (${affinityScore} via "${affinity.bestSheetName}")`
          : "fallback by sheet metric affinity";
        return {
          entry: scored.entry,
          score: Math.max(scored.score, 0) + fallbackBoost,
          reasonParts: [...scored.reasonParts, fallbackReason],
        } satisfies ScoredWorkbook;
      });

    topWorkbooks = fallbackByMetric;
  }

  const workbookCandidates: WorkbookCandidate[] = topWorkbooks.map((s) => ({
    workbookId: s.entry.id,
    filePath: s.entry.relativePath,
    periodType: s.entry.periodType,
    templateFamily: s.entry.template.family,
    templateVersion: s.entry.template.version,
    score: s.score,
    reason: s.reasonParts.join("; ") || "general match",
  }));

  // --- Score sheets from top workbook candidates ---
  const candidateWorkbookIds = new Set(topWorkbooks.map((s) => s.entry.id));
  const candidateEntries = files.filter((f) => candidateWorkbookIds.has(f.id));

  const scoredSheets: ScoredSheet[] = [];
  for (const entry of candidateEntries) {
    for (const sheet of entry.sheets) {
      // Skip catalog and empty sheets unless they're the only ones
      if (sheet.role === "catalog" || sheet.role === "empty") continue;

      const scored = scoreSheet(entry.id, sheet, query);
      scoredSheets.push(scored);
    }
  }

  // Sort by score descending
  scoredSheets.sort((a, b) => b.score - a.score);

  // Take top candidates (include those with score > 0, or first few if none score)
  let topSheets: ScoredSheet[];
  const positiveSheets = scoredSheets.filter((s) => s.score > 0);
  if (positiveSheets.length > 0) {
    topSheets = positiveSheets.slice(0, MAX_SHEET_CANDIDATES);
  } else if (scoredSheets.length > 0) {
    // No metric match: return first few sheets from top workbooks as low-confidence
    topSheets = scoredSheets.slice(0, MAX_SHEET_CANDIDATES);
  } else {
    topSheets = [];
  }

  const sheetCandidates: SheetCandidate[] = topSheets.map((s) => ({
    workbookId: s.workbookId,
    sheetId: s.sheetMeta.slug,
    sheetName: s.sheetMeta.name,
    score: s.score,
    reason: s.reasonParts.join("; ") || "from matched workbook",
  }));

  // --- Detect ambiguities ---
  const ambiguities = detectAmbiguities(
    query,
    parsedPeriod,
    workbookCandidates,
    sheetCandidates,
  );

  return {
    workbookCandidates,
    sheetCandidates,
    warnings,
    ambiguities,
  };
}
