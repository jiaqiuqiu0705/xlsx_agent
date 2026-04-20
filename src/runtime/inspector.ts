/**
 * Inspect sheet structure: locate period, metric, and entity anchors,
 * then find intersection candidates.
 *
 * Given a workbook file path and sheet name (plus optional query context),
 * reads the actual Excel data and uses pre-indexed metadata hints to find
 * structural positions. Returns anchors, intersection candidates,
 * lightweight structure evidence, and warnings.
 */

import XLSX from "xlsx";
import type { SheetMetadata } from "../kb/types.js";
import type {
  InspectSheetInput,
  InspectSheetResult,
  Anchor,
  IntersectionCandidate,
  StructureEvidence,
} from "./types.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Convert 0-indexed column to A1-style letter. */
function colLetter(c: number): string {
  let s = "";
  let n = c;
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}

/** Build A1-style cell reference from 0-indexed row/col. */
function cellRef(r: number, c: number): string {
  return `${colLetter(c)}${r + 1}`;
}

/** Normalize a value to a trimmed string for matching. */
function toStr(v: unknown): string {
  if (v == null) return "";
  return String(v).trim();
}

function parseNumericLike(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v !== "string") return null;

  const trimmed = v.trim();
  if (!trimmed) return null;

  const normalized = trimmed
    .replace(/，/g, ",")
    .replace(/,/g, "")
    .replace(/\s+/g, "");

  const negativeByParen = normalized.startsWith("(") && normalized.endsWith(")");
  const core = negativeByParen ? normalized.slice(1, -1) : normalized;
  const percent = core.endsWith("%");
  const numericPart = percent ? core.slice(0, -1) : core;

  if (!/^[+-]?\d+(\.\d+)?$/.test(numericPart)) return null;

  const parsed = Number.parseFloat(numericPart);
  if (!Number.isFinite(parsed)) return null;

  const signed = negativeByParen ? -parsed : parsed;
  return percent ? signed / 100 : signed;
}

// ---------------------------------------------------------------------------
// Period matching
// ---------------------------------------------------------------------------

/**
 * Check if a cell value matches the given periodSlot.
 *
 * Handles various period representations:
 * - "202407" matches "2024年7月", "202407", "2024/07", "7月", "07"
 * - "202413" matches "2024年年报", "2024年全年", "年报", "全年"
 */
function isPeriodMatch(cellValue: unknown, periodSlot: string): boolean {
  const s = toStr(cellValue);
  if (!s) return false;

  const year = periodSlot.slice(0, 4);
  const slot = parseInt(periodSlot.slice(4), 10);

  // Exact code match
  if (s === periodSlot) return true;

  if (slot === 13) {
    // Annual report
    if (
      s.includes("年报") ||
      s.includes("全年") ||
      s.includes("年度") ||
      s === year
    ) {
      if (s.includes(year)) return true;
      // "年报" or "全年" alone — less specific but still a match
      if (s === "年报" || s === "全年" || s === "年度") return true;
    }
    // "2024年合计" or similar
    if (s.includes(year) && (s.includes("合计") || s.includes("总计"))) {
      return true;
    }
  } else {
    // Monthly: slot 1-12
    const mm = String(slot).padStart(2, "0");
    // "2024年7月" or "2024年07月"
    if (
      s.includes(year) &&
      (s.includes(`${slot}月`) || s.includes(`${mm}月`))
    )
      return true;
    // "7月" or "07月" (without year, lower confidence but still match)
    if (s === `${slot}月` || s === `${mm}月`) return true;
    // "2024/07" or "2024-07"
    if (
      s === `${year}/${mm}` ||
      s === `${year}-${mm}` ||
      s === `${year}.${mm}`
    )
      return true;
    // Column header like "本月数" or "本期金额" — these are generic period keywords,
    // NOT matched here; they are handled separately as low-confidence fallback.
  }

  return false;
}

// ---------------------------------------------------------------------------
// Metric matching
// ---------------------------------------------------------------------------

/**
 * Check if a cell value matches the given metric text.
 * Uses Chinese-aware substring matching.
 */
function isMetricMatch(cellValue: unknown, metricText: string): boolean {
  const s = toStr(cellValue);
  if (!s) return false;

  const ml = metricText.toLowerCase().trim();
  const sl = s.toLowerCase();

  // Exact match
  if (sl === ml) return true;

  // metric appears in cell (preferred direction)
  if (sl.includes(ml) && ml.length >= 2) return true;

  // Chinese reverse containment fallback with stricter gate.
  // Example we avoid: metric="外卖业务净利润" matching cell="利润".
  const hasChinese = /[\u4e00-\u9fff]/.test(ml);
  if (hasChinese && ml.length >= 2) {
    const genericShortLabels = new Set(["利润", "收入", "成本", "费用", "毛利", "净利"]);
    if (ml.includes(sl)) {
      if (sl.length >= 3 && !genericShortLabels.has(sl)) {
        return true;
      }
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// Entity matching
// ---------------------------------------------------------------------------

/**
 * Check if a cell value matches the given entity text.
 * Supports substring containment for both Chinese and alphanumeric text.
 */
function isEntityMatch(cellValue: unknown, entityText: string): boolean {
  const s = toStr(cellValue);
  if (!s) return false;

  const el = entityText.toLowerCase().trim();
  const sl = s.toLowerCase();

  // Exact
  if (sl === el) return true;

  // Substring containment (either direction)
  if (el.length >= 2) {
    if (sl.includes(el)) return true;
    // Also check if entity text contains the cell value
    if (el.includes(sl) && sl.length >= 2) return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// Main inspect function
// ---------------------------------------------------------------------------

/**
 * Inspect the structure of a specific sheet to locate period, metric,
 * and entity anchors and their intersection candidates.
 *
 * @param input - Inspection parameters including file path, sheet name, and query context
 * @returns Structure inspection result with anchors, intersections, evidence, and warnings
 */
export function inspectSheetStructure(
  input: InspectSheetInput,
): InspectSheetResult {
  const {
    filePath,
    sheetName,
    periodSlot,
    metricText,
    entityText,
    sheetMetadata,
  } = input;

  const warnings: string[] = [];
  const periodAnchors: Anchor[] = [];
  const metricAnchors: Anchor[] = [];
  const entityAnchors: Anchor[] = [];
  const intersectionCandidates: IntersectionCandidate[] = [];

  // --- Read the workbook ---
  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.readFile(filePath, { cellDates: true });
  } catch (err) {
    return {
      periodAnchors: [],
      metricAnchors: [],
      entityAnchors: [],
      intersectionCandidates: [],
      structureEvidence: {},
      warnings: [
        `Failed to read workbook: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }

  const ws = workbook.Sheets[sheetName];
  if (!ws || !ws["!ref"]) {
    return {
      periodAnchors: [],
      metricAnchors: [],
      entityAnchors: [],
      intersectionCandidates: [],
      structureEvidence: {},
      warnings: [`Sheet "${sheetName}" not found or is empty`],
    };
  }

  const rows: unknown[][] = XLSX.utils.sheet_to_json(ws, { header: 1 });
  const merges: XLSX.Range[] = ws["!merges"] || [];

  // --- Determine header range from metadata or scan ---
  let headerStart = 0;
  let headerEnd = 0;

  if (sheetMetadata?.header) {
    headerStart = sheetMetadata.header.headerRowRange[0] - 1; // convert 1-indexed to 0
    headerEnd = sheetMetadata.header.headerRowRange[1] - 1;
  } else {
    // Scan: find first row with >=2 non-empty cells
    for (let r = 0; r < Math.min(rows.length, 30); r++) {
      const nonEmpty = (rows[r] || []).filter(
        (c) => c != null && String(c).trim() !== "",
      ).length;
      if (nonEmpty >= 2) {
        headerStart = r;
        break;
      }
    }
    // Find header end: scan until a row has numeric majority
    for (let r = headerStart; r < Math.min(rows.length, 30); r++) {
      const row = rows[r] || [];
      const numCount = row.filter((c) => typeof c === "number").length;
      const txtCount = row.filter(
        (c) => typeof c === "string" && c.trim() !== "",
      ).length;
      if (numCount > txtCount && numCount >= 2) {
        headerEnd = r - 1;
        break;
      }
      headerEnd = r;
    }
  }

  const dataStart = headerEnd + 1;
  const maxCol = rows.reduce(
    (max, row) => Math.max(max, row.length),
    0,
  );

  const getCellRaw = (r: number, c: number): unknown => {
    if (r < 0 || c < 0 || r >= rows.length) return undefined;
    const row = rows[r] || [];
    if (c >= row.length) return undefined;
    return row[c];
  };

  // --- Build structure evidence ---
  const structureEvidence: StructureEvidence = {};

  // Header row samples
  const headerSamples: string[][] = [];
  for (let r = headerStart; r <= headerEnd; r++) {
    const row = rows[r] || [];
    const sample: string[] = [];
    for (let c = 0; c < Math.min(row.length, 15); c++) {
      const v = toStr(row[c]);
      if (v) sample.push(v);
    }
    if (sample.length > 0) headerSamples.push(sample);
  }
  if (headerSamples.length > 0) structureEvidence.headerRows = headerSamples;

  // Left-axis row samples
  const leftSamples: string[][] = [];
  for (let r = dataStart; r < Math.min(rows.length, dataStart + 15); r++) {
    const row = rows[r] || [];
    const sample: string[] = [];
    for (let c = 0; c < Math.min(row.length, 3); c++) {
      const v = toStr(row[c]);
      if (v) sample.push(v);
    }
    if (sample.length > 0) leftSamples.push(sample);
  }
  if (leftSamples.length > 0) structureEvidence.leftAxisRows = leftSamples;

  // Merged ranges
  const mergedSummaries = merges.slice(0, 20).map((m) => {
    const label = toStr(rows[m.s.r]?.[m.s.c]);
    return {
      range: `${cellRef(m.s.r, m.s.c)}:${cellRef(m.e.r, m.e.c)}`,
      label,
    };
  });
  if (mergedSummaries.length > 0) structureEvidence.mergedRanges = mergedSummaries;

  // --- Find period anchors in header rows ---
  if (periodSlot) {
    for (let r = headerStart; r <= Math.min(headerEnd + 1, rows.length - 1); r++) {
      const row = rows[r] || [];
      for (let c = 0; c < row.length; c++) {
        if (isPeriodMatch(row[c], periodSlot)) {
          periodAnchors.push({
            ref: cellRef(r, c),
            row: r,
            col: c,
            confidence: 0.9,
            reason: `Cell value "${toStr(row[c])}" matches period slot ${periodSlot}`,
          });
        }
      }
    }

    // If no header match, try scanning the full sheet for period-like headers
    if (periodAnchors.length === 0) {
      for (let r = 0; r < Math.min(rows.length, 50); r++) {
        const row = rows[r] || [];
        for (let c = 0; c < row.length; c++) {
          if (isPeriodMatch(row[c], periodSlot)) {
            periodAnchors.push({
              ref: cellRef(r, c),
              row: r,
              col: c,
              confidence: 0.6,
              reason: `Cell value "${toStr(row[c])}" matches period slot ${periodSlot} (found outside header range)`,
            });
          }
        }
      }
    }

    if (periodAnchors.length === 0) {
      // Fallback: look for generic period-like column headers
      const periodKeywords = ["本月", "本期", "本年", "累计", "上年", "同期"];
      for (let r = headerStart; r <= headerEnd; r++) {
        const row = rows[r] || [];
        for (let c = 0; c < row.length; c++) {
          const v = toStr(row[c]);
          if (periodKeywords.some((kw) => v.includes(kw))) {
            periodAnchors.push({
              ref: cellRef(r, c),
              row: r,
              col: c,
              confidence: 0.3,
              reason: `Generic period keyword "${v}" found (no exact period match)`,
            });
          }
        }
      }
      if (periodAnchors.length === 0) {
        warnings.push(
          `No period anchor found for period slot ${periodSlot}`,
        );
      }
    }
  }

  // --- Find metric anchors in the data area ---
  if (metricText) {
    // First scan left axis (column A typically) for row labels
    const leftColRange = sheetMetadata?.leftAxis?.primaryColumns
      ? [0] // Default to column A
      : [0];

    for (let r = dataStart; r < rows.length; r++) {
      const row = rows[r] || [];
      for (const c of leftColRange) {
        if (c < row.length && isMetricMatch(row[c], metricText)) {
          metricAnchors.push({
            ref: cellRef(r, c),
            row: r,
            col: c,
            confidence: 0.85,
            reason: `Left-axis value "${toStr(row[c])}" matches metric "${metricText}"`,
          });
        }
      }
    }

    // Also scan wider (columns 0-3) in case metric is not in the primary left axis
    if (metricAnchors.length === 0) {
      for (let r = dataStart; r < rows.length; r++) {
        const row = rows[r] || [];
        for (let c = 0; c < Math.min(row.length, 5); c++) {
          if (isMetricMatch(row[c], metricText)) {
            // Avoid duplicates
            const alreadyFound = metricAnchors.some((a) => a.row === r);
            if (!alreadyFound) {
              metricAnchors.push({
                ref: cellRef(r, c),
                row: r,
                col: c,
                confidence: 0.7,
                reason: `Row label "${toStr(row[c])}" matches metric "${metricText}" (non-primary column)`,
              });
            }
          }
        }
      }
    }

    // Search header rows too (metric might be a column header in pivot tables)
    for (let r = headerStart; r <= headerEnd; r++) {
      const row = rows[r] || [];
      for (let c = 0; c < row.length; c++) {
        if (isMetricMatch(row[c], metricText)) {
          metricAnchors.push({
            ref: cellRef(r, c),
            row: r,
            col: c,
            confidence: 0.5,
            reason: `Header value "${toStr(row[c])}" matches metric "${metricText}"`,
          });
        }
      }
    }

    if (metricAnchors.length === 0) {
      warnings.push(`No metric anchor found for "${metricText}"`);
    }
  }

  // --- Find entity anchors ---
  if (entityText) {
    // Scan header and first few data rows for entity mentions
    for (let r = 0; r < Math.min(rows.length, dataStart + 10); r++) {
      const row = rows[r] || [];
      for (let c = 0; c < row.length; c++) {
        if (isEntityMatch(row[c], entityText)) {
          entityAnchors.push({
            ref: cellRef(r, c),
            row: r,
            col: c,
            confidence: r <= headerEnd ? 0.7 : 0.5,
            reason: `Cell value "${toStr(row[c])}" matches entity "${entityText}"`,
          });
        }
      }
    }

    if (entityAnchors.length === 0) {
      warnings.push(`No entity anchor found for "${entityText}"`);
    }
  }

  // --- Compute intersection candidates ---
  if (periodAnchors.length > 0 && metricAnchors.length > 0) {
    const pushIntersection = (
      targetRow: number,
      targetCol: number,
      baseConfidence: number,
      reason: string,
    ): void => {
      const rawVal = getCellRaw(targetRow, targetCol);
      const numericParsed = parseNumericLike(rawVal);
      const confidence = Math.min(
        1,
        baseConfidence * (numericParsed === null ? 0.65 : 1),
      );

      intersectionCandidates.push({
        cellRef: cellRef(targetRow, targetCol),
        row: targetRow,
        col: targetCol,
        confidence,
        reason,
        rawValue: rawVal,
      });
    };

    // Statement orientation: metric row × period column
    for (const ma of metricAnchors) {
      for (const pa of periodAnchors) {
        if (ma.row === pa.row && ma.col === pa.col) continue;

        pushIntersection(
          ma.row,
          pa.col,
          Math.min(ma.confidence, pa.confidence) * 0.95,
          `Intersection of metric "${toStr(rows[ma.row]?.[ma.col])}" (row ${ma.row + 1}) and period "${toStr(rows[pa.row]?.[pa.col])}" (col ${colLetter(pa.col)})`,
        );

        // Transposed orientation fallback: period row × metric column
        // Useful for pivot-style tables where metrics are columns and periods are rows.
        pushIntersection(
          pa.row,
          ma.col,
          Math.min(ma.confidence, pa.confidence) * 0.8,
          `Transposed intersection fallback of period "${toStr(rows[pa.row]?.[pa.col])}" (row ${pa.row + 1}) and metric "${toStr(rows[ma.row]?.[ma.col])}" (col ${colLetter(ma.col)})`,
        );
      }
    }

    // Deduplicate by cellRef, keeping highest confidence
    const seen = new Map<string, IntersectionCandidate>();
    for (const ic of intersectionCandidates) {
      const existing = seen.get(ic.cellRef);
      if (!existing || ic.confidence > existing.confidence) {
        seen.set(ic.cellRef, ic);
      }
    }
    intersectionCandidates.length = 0;
    intersectionCandidates.push(...seen.values());
  }

  // If we have metric anchors but no period anchors, return the metric row
  // values as low-confidence candidates
  if (metricAnchors.length > 0 && periodAnchors.length === 0 && !periodSlot) {
    const rowNumericCandidate = (row: unknown[], anchorCol: number): number | null => {
      for (let c = anchorCol + 1; c < row.length; c++) {
        if (parseNumericLike(row[c]) !== null) return c;
      }
      for (let c = anchorCol - 1; c >= 0; c--) {
        if (parseNumericLike(row[c]) !== null) return c;
      }
      return null;
    };

    const columnNumericCandidate = (anchorRow: number, anchorCol: number): { row: number; col: number } | null => {
      const probeCols = [anchorCol, anchorCol + 1, anchorCol - 1, anchorCol + 2, anchorCol - 2]
        .filter((col) => col >= 0 && col < maxCol);

      for (const col of probeCols) {
        for (let r = anchorRow + 1; r < rows.length; r++) {
          if (parseNumericLike(getCellRaw(r, col)) !== null) {
            return { row: r, col };
          }
        }
      }
      return null;
    };

    for (const ma of metricAnchors) {
      const row = rows[ma.row] || [];
      const sameRowCol = rowNumericCandidate(row, ma.col);
      if (sameRowCol !== null) {
        intersectionCandidates.push({
          cellRef: cellRef(ma.row, sameRowCol),
          row: ma.row,
          col: sameRowCol,
          confidence: ma.confidence * 0.5,
          reason: `Numeric value near metric row "${toStr(row[ma.col])}" (no period anchor)`,
          rawValue: row[sameRowCol],
        });
        continue;
      }

      const sameColumn = columnNumericCandidate(ma.row, ma.col);
      if (sameColumn) {
        intersectionCandidates.push({
          cellRef: cellRef(sameColumn.row, sameColumn.col),
          row: sameColumn.row,
          col: sameColumn.col,
          confidence: ma.confidence * 0.42,
          reason: `Numeric value under metric header "${toStr(row[ma.col])}" (no period anchor)`,
          rawValue: getCellRaw(sameColumn.row, sameColumn.col),
        });
      }
    }
  }

  // Sort candidates by confidence descending
  intersectionCandidates.sort((a, b) => b.confidence - a.confidence);

  // --- Emit low-confidence warnings ---
  if (intersectionCandidates.length > 0) {
    const top = intersectionCandidates[0];
    if (top.confidence < 0.4) {
      warnings.push(
        `Best intersection candidate has low confidence (${top.confidence.toFixed(2)}): ${top.reason}`,
      );
    }
  } else if (periodAnchors.length > 0 || metricAnchors.length > 0) {
    warnings.push(
      "Could not compute intersection candidates from available anchors",
    );
  }

  return {
    periodAnchors,
    metricAnchors,
    entityAnchors,
    intersectionCandidates,
    structureEvidence,
    warnings,
  };
}
