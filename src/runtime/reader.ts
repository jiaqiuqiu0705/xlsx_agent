/**
 * Read sheet cells: extract raw values, display values, formulas, and
 * provenance from a specific sheet in a workbook.
 *
 * Handles single cells, ranges, and merged cells. Each evidence entry
 * includes full provenance (workbookId, filePath, sheetName, cell/range).
 * Invalid or missing-provenance entries are surfaced explicitly.
 */

import XLSX from "xlsx";
import type {
  ReadCellsInput,
  ReadCellsResult,
  EvidenceEntry,
  CellProvenance,
  MergedContext,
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

/** Build A1-style range reference from 0-indexed start/end. */
function rangeRef(sr: number, sc: number, er: number, ec: number): string {
  return `${cellRef(sr, sc)}:${cellRef(er, ec)}`;
}

interface ParsedRef {
  type: "cell" | "range";
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
  original: string;
}

/** Regex for a valid A1-style cell reference (e.g. "C4", "AB12") */
const CELL_REF_RE = /^[A-Z]{1,3}\d+$/;

/** Parse an A1-style reference string (cell or range). */
function parseRef(ref: string): ParsedRef {
  const trimmed = ref.trim().toUpperCase();
  if (trimmed.includes(":")) {
    const parts = trimmed.split(":");
    if (!CELL_REF_RE.test(parts[0]) || !CELL_REF_RE.test(parts[1])) {
      throw new Error(`Invalid cell reference in range: "${ref}"`);
    }
    const start = XLSX.utils.decode_cell(parts[0]);
    const end = XLSX.utils.decode_cell(parts[1]);
    return {
      type: "range",
      startRow: start.r,
      startCol: start.c,
      endRow: end.r,
      endCol: end.c,
      original: ref,
    };
  }
  if (!CELL_REF_RE.test(trimmed)) {
    throw new Error(`Invalid cell reference: "${ref}"`);
  }
  const cell = XLSX.utils.decode_cell(trimmed);
  return {
    type: "cell",
    startRow: cell.r,
    startCol: cell.c,
    endRow: cell.r,
    endCol: cell.c,
    original: ref,
  };
}

/**
 * Find the merge range containing the given cell, if any.
 * Returns the XLSX.Range or undefined.
 */
function findMerge(
  row: number,
  col: number,
  merges: XLSX.Range[],
): XLSX.Range | undefined {
  return merges.find(
    (m) => row >= m.s.r && row <= m.e.r && col >= m.s.c && col <= m.e.c,
  );
}

/**
 * Extract raw value, display value, and formula from a cell object.
 * Returns defaults if cell is undefined.
 */
function extractCellInfo(
  cell: XLSX.CellObject | undefined,
): { rawValue: unknown; displayValue: string; formula: string | undefined } {
  if (!cell) {
    return { rawValue: undefined, displayValue: "", formula: undefined };
  }
  const rawValue = cell.v !== undefined ? cell.v : undefined;
  const displayValue =
    cell.w || (cell.v != null ? String(cell.v) : "");
  const formula = cell.f;
  return { rawValue, displayValue, formula };
}

// ---------------------------------------------------------------------------
// Build evidence entries
// ---------------------------------------------------------------------------

function buildCellEvidence(
  evidenceId: string,
  workbookId: string | undefined,
  filePath: string,
  sheetName: string,
  requestedRef: string,
  row: number,
  col: number,
  ws: XLSX.WorkSheet,
  merges: XLSX.Range[],
): EvidenceEntry {
  const addr = cellRef(row, col);
  const cellObj = ws[addr];

  let { rawValue, displayValue, formula } = extractCellInfo(cellObj);
  let mergedContext: MergedContext | undefined;

  // Check merged cells
  const merge = findMerge(row, col, merges);
  if (merge) {
    const topLeftRef = cellRef(merge.s.r, merge.s.c);
    const mergeRange = rangeRef(merge.s.r, merge.s.c, merge.e.r, merge.e.c);
    const isTopLeft = row === merge.s.r && col === merge.s.c;

    mergedContext = {
      range: mergeRange,
      topLeftRef,
      isTopLeft,
      explanation: isTopLeft
        ? `Cell ${addr} is the logical top-left of merged range ${mergeRange}`
        : `Cell ${addr} is within merged range ${mergeRange}; logical value is at top-left ${topLeftRef}`,
    };

    // If not the top-left, the actual value lives at the top-left cell
    if (!isTopLeft) {
      const topLeftCell = ws[topLeftRef];
      if (topLeftCell) {
        const tl = extractCellInfo(topLeftCell);
        if (rawValue === undefined || rawValue === null || rawValue === "") {
          rawValue = tl.rawValue;
          displayValue = tl.displayValue || displayValue;
          if (!formula) formula = tl.formula;
        }
      }
    }
  }

  return {
    evidenceId,
    workbookId,
    filePath,
    sheetName,
    type: "cell",
    requestedRef,
    rawValue,
    displayValue,
    formula,
    mergedContext,
    valid: true,
    validationErrors: [],
  };
}

function buildRangeEvidence(
  evidenceId: string,
  workbookId: string | undefined,
  filePath: string,
  sheetName: string,
  requestedRef: string,
  startRow: number,
  startCol: number,
  endRow: number,
  endCol: number,
  ws: XLSX.WorkSheet,
  merges: XLSX.Range[],
): EvidenceEntry {
  const cells: CellProvenance[] = [];
  const mergeContexts: string[] = [];

  for (let r = startRow; r <= endRow; r++) {
    for (let c = startCol; c <= endCol; c++) {
      const addr = cellRef(r, c);
      const cellObj = ws[addr];
      let { rawValue, displayValue, formula } = extractCellInfo(cellObj);

      // Check if this cell is within a merge
      const merge = findMerge(r, c, merges);
      if (merge) {
        const topLeftRef = cellRef(merge.s.r, merge.s.c);
        const isTopLeft = r === merge.s.r && c === merge.s.c;

        // Collect unique merge ranges for the overall mergedContext
        const mr = rangeRef(merge.s.r, merge.s.c, merge.e.r, merge.e.c);
        if (!mergeContexts.includes(mr)) {
          mergeContexts.push(mr);
        }

        // Non-top-left cells in a merge inherit the top-left value
        if (!isTopLeft) {
          const tlCell = ws[topLeftRef];
          if (tlCell) {
            const tl = extractCellInfo(tlCell);
            if (rawValue === undefined || rawValue === null || rawValue === "") {
              rawValue = tl.rawValue;
              displayValue = tl.displayValue || displayValue;
              if (!formula) formula = tl.formula;
            }
          }
        }
      }

      cells.push({
        cellRef: addr,
        row: r,
        col: c,
        rawValue,
        displayValue,
        formula,
      });
    }
  }

  // Build merged context summary for the range
  let mergedContext: MergedContext | undefined;
  if (mergeContexts.length > 0) {
    const firstMerge = merges.find(
      (m) =>
        rangeRef(m.s.r, m.s.c, m.e.r, m.e.c) === mergeContexts[0],
    )!;
    const topLeftRef = cellRef(firstMerge.s.r, firstMerge.s.c);
    const firstRange = mergeContexts[0];

    mergedContext = {
      range: firstRange,
      topLeftRef,
      isTopLeft: true,
      explanation:
        mergeContexts.length === 1
          ? `Range contains merged region ${firstRange}`
          : `Range contains ${mergeContexts.length} merged regions: ${mergeContexts.join(", ")}`,
    };
  }

  return {
    evidenceId,
    workbookId,
    filePath,
    sheetName,
    type: "range",
    requestedRef,
    mergedContext,
    cells,
    valid: true,
    validationErrors: [],
  };
}

// ---------------------------------------------------------------------------
// Main function
// ---------------------------------------------------------------------------

/**
 * Read cell values from a workbook sheet and return evidence entries
 * with full provenance.
 *
 * Each requested ref can be a single cell (e.g. "C4") or a range (e.g. "C4:D10").
 * Returns evidence entries containing rawValue, displayValue, formula (if available),
 * merged cell context, and individual cell provenance for ranges.
 *
 * Entries missing required provenance are marked as invalid.
 */
export function readSheetCells(input: ReadCellsInput): ReadCellsResult {
  const { workbookId, filePath, sheetName, refs } = input;
  const warnings: string[] = [];
  const evidences: EvidenceEntry[] = [];

  // --- Validate required input fields ---
  if (!filePath || !sheetName || !refs || refs.length === 0) {
    const validationErrors: string[] = [];
    if (!filePath) validationErrors.push("missing filePath");
    if (!sheetName) validationErrors.push("missing sheetName");
    if (!refs || refs.length === 0) validationErrors.push("missing refs");

    return {
      evidences: [
        {
          evidenceId: "ev-invalid-input",
          workbookId,
          filePath: filePath || "",
          sheetName: sheetName || "",
          type: "cell",
          requestedRef: refs?.join(",") || "",
          valid: false,
          validationErrors,
        },
      ],
      warnings: [...validationErrors],
    };
  }

  // --- Read workbook ---
  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.readFile(filePath, { cellFormula: true, cellDates: true });
  } catch (err) {
    return {
      evidences: [],
      warnings: [
        `Failed to read workbook: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }

  const ws = workbook.Sheets[sheetName];
  if (!ws) {
    return {
      evidences: [],
      warnings: [`Sheet "${sheetName}" not found in workbook`],
    };
  }

  const merges: XLSX.Range[] = ws["!merges"] || [];

  // --- Process each ref ---
  for (let i = 0; i < refs.length; i++) {
    const ref = refs[i];
    const evidenceId = `ev-${i}`;

    try {
      const parsed = parseRef(ref);

      if (parsed.type === "cell") {
        evidences.push(
          buildCellEvidence(
            evidenceId,
            workbookId,
            filePath,
            sheetName,
            ref,
            parsed.startRow,
            parsed.startCol,
            ws,
            merges,
          ),
        );
      } else {
        evidences.push(
          buildRangeEvidence(
            evidenceId,
            workbookId,
            filePath,
            sheetName,
            ref,
            parsed.startRow,
            parsed.startCol,
            parsed.endRow,
            parsed.endCol,
            ws,
            merges,
          ),
        );
      }
    } catch (err) {
      evidences.push({
        evidenceId,
        workbookId,
        filePath,
        sheetName,
        type: "cell",
        requestedRef: ref,
        valid: false,
        validationErrors: [
          `Invalid reference "${ref}": ${err instanceof Error ? err.message : String(err)}`,
        ],
      });
    }
  }

  // --- Validate each evidence for required provenance ---
  for (const ev of evidences) {
    const errors: string[] = [];
    if (!ev.filePath) errors.push("missing filePath");
    if (!ev.sheetName) errors.push("missing sheetName");
    if (!ev.requestedRef) errors.push("missing cell/range reference");

    if (errors.length > 0 && ev.valid) {
      ev.valid = false;
      ev.validationErrors = [...ev.validationErrors, ...errors];
    }
  }

  return { evidences, warnings };
}
