/**
 * Compute report metric: deterministic single-point, sum, diff, yoy, and ratio
 * operations over evidence entries.
 *
 * All results include formulaText, inputEvidenceIds, roundingApplied flag,
 * and optional guard checks for slot, metric, and entity scope consistency.
 */

import type {
  ComputeMetricInput,
  ComputedResult,
  EvidenceEntry,
  GuardCheck,
  MetricOperation,
} from "./types.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Extract a numeric value from an evidence entry.
 * Returns NaN if the value is not a valid number.
 */
function toNumber(ev: EvidenceEntry): number {
  const v = ev.rawValue;
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    // Try parsing, stripping common non-numeric chars (commas, currency symbols)
    const cleaned = v.replace(/[,，\s¥$€%]/g, "");
    const n = Number(cleaned);
    return Number.isNaN(n) ? NaN : n;
  }
  return NaN;
}

/** Round to N decimal places, returning the same number if rounding is undefined. */
function round(value: number, decimals?: number): number {
  if (decimals === undefined || decimals < 0) return value;
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

/** Format a number for display. */
function formatNumber(value: number, decimals?: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (decimals !== undefined && decimals >= 0) {
    return value.toFixed(decimals);
  }
  return String(value);
}

/** Resolve evidence entries by IDs, returning the entries and any missing IDs. */
function resolveEvidences(
  evidenceIds: string[],
  evidences: EvidenceEntry[],
): { found: EvidenceEntry[]; missing: string[] } {
  const found: EvidenceEntry[] = [];
  const missing: string[] = [];
  for (const id of evidenceIds) {
    const ev = evidences.find((e) => e.evidenceId === id);
    if (ev) {
      found.push(ev);
    } else {
      missing.push(id);
    }
  }
  return { found, missing };
}

// ---------------------------------------------------------------------------
// Guard checks
// ---------------------------------------------------------------------------

function checkSlotGuard(
  input: ComputeMetricInput,
): GuardCheck | undefined {
  if (!input.slotContext || Object.keys(input.slotContext).length === 0) {
    return undefined;
  }
  const slots = input.evidenceIds
    .map((id) => input.slotContext![id])
    .filter(Boolean);
  if (slots.length === 0) return undefined;
  const allSame = slots.every((s) => s === slots[0]);
  return {
    passed: allSame,
    reason: allSame
      ? undefined
      : `Slot mismatch: evidence comes from different period slots (${slots.join(", ")})`,
  };
}

function checkMetricGuard(
  input: ComputeMetricInput,
): GuardCheck | undefined {
  if (!input.metricContext || Object.keys(input.metricContext).length === 0) {
    return undefined;
  }
  const metrics = input.evidenceIds
    .map((id) => input.metricContext![id])
    .filter(Boolean);
  if (metrics.length === 0) return undefined;
  const allSame = metrics.every((m) => m === metrics[0]);
  return {
    passed: allSame,
    reason: allSame
      ? undefined
      : `Metric scope mismatch: evidence has different metrics (${metrics.join(", ")})`,
  };
}

function checkEntityGuard(
  input: ComputeMetricInput,
): GuardCheck | undefined {
  if (!input.entityContext || Object.keys(input.entityContext).length === 0) {
    return undefined;
  }
  const entities = input.evidenceIds
    .map((id) => input.entityContext![id])
    .filter(Boolean);
  if (entities.length === 0) return undefined;
  const allSame = entities.every((e) => e === entities[0]);
  return {
    passed: allSame,
    reason: allSame
      ? undefined
      : `Entity scope mismatch: evidence has different entities (${entities.join(", ")})`,
  };
}

/**
 * For yoy operations with sameSlotGuard enabled, verify both inputs
 * come from the same period slot (e.g., both monthly or both annual).
 */
function checkSameSlotGuard(input: ComputeMetricInput): string | null {
  if (input.operation !== "yoy" || !input.sameSlotGuard) return null;

  const slotContext = input.slotContext;
  if (!slotContext) return "sameSlotGuard requires slotContext for yoy operations";

  const slots = input.evidenceIds.map((id) => slotContext[id]).filter(Boolean);
  if (slots.length < input.evidenceIds.length) {
    return "sameSlotGuard: some evidence IDs have no slot context";
  }
  if (slots.length >= 2 && !slots.every((s) => s === slots[0])) {
    return `sameSlotGuard failed: period slots differ (${slots.join(", ")})`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Computation functions
// ---------------------------------------------------------------------------

function computeSinglePoint(
  nums: number[],
  ids: string[],
  decimals?: number,
): Pick<ComputedResult, "rawValue" | "displayValue" | "formulaText" | "success" | "errors"> {
  if (nums.length !== 1) {
    return {
      success: false,
      rawValue: NaN,
      displayValue: "",
      formulaText: "",
      errors: [`single_point requires exactly 1 evidence input, got ${nums.length}`],
    };
  }
  const raw = round(nums[0], decimals);
  const roundingApplied = decimals !== undefined && decimals >= 0;
  return {
    success: true,
    rawValue: raw,
    displayValue: formatNumber(raw, decimals),
    formulaText: `= ${ids[0]} (${raw})`,
    errors: [],
  };
}

function computeSum(
  nums: number[],
  ids: string[],
  decimals?: number,
): Pick<ComputedResult, "rawValue" | "displayValue" | "formulaText" | "success" | "errors"> {
  if (nums.length < 2) {
    return {
      success: false,
      rawValue: NaN,
      displayValue: "",
      formulaText: "",
      errors: [`sum requires at least 2 evidence inputs, got ${nums.length}`],
    };
  }
  const total = nums.reduce((a, b) => a + b, 0);
  const raw = round(total, decimals);
  return {
    success: true,
    rawValue: raw,
    displayValue: formatNumber(raw, decimals),
    formulaText: `= ${ids.join(" + ")} = ${raw}`,
    errors: [],
  };
}

function computeDiff(
  nums: number[],
  ids: string[],
  decimals?: number,
): Pick<ComputedResult, "rawValue" | "displayValue" | "formulaText" | "success" | "errors"> {
  if (nums.length !== 2) {
    return {
      success: false,
      rawValue: NaN,
      displayValue: "",
      formulaText: "",
      errors: [`diff requires exactly 2 evidence inputs, got ${nums.length}`],
    };
  }
  const diff = nums[0] - nums[1];
  const raw = round(diff, decimals);
  return {
    success: true,
    rawValue: raw,
    displayValue: formatNumber(raw, decimals),
    formulaText: `= ${ids[0]} - ${ids[1]} = ${nums[0]} - ${nums[1]} = ${raw}`,
    errors: [],
  };
}

function computeYoy(
  nums: number[],
  ids: string[],
  decimals?: number,
): Pick<ComputedResult, "rawValue" | "displayValue" | "formulaText" | "success" | "errors"> {
  if (nums.length !== 2) {
    return {
      success: false,
      rawValue: NaN,
      displayValue: "",
      formulaText: "",
      errors: [`yoy requires exactly 2 evidence inputs (current, prior), got ${nums.length}`],
    };
  }
  const [current, prior] = nums;
  if (prior === 0) {
    return {
      success: false,
      rawValue: NaN,
      displayValue: "",
      formulaText: `= (${ids[0]} - ${ids[1]}) / ${ids[1]}`,
      errors: ["yoy division by zero: prior value is 0"],
    };
  }
  const pctChange = ((current - prior) / Math.abs(prior)) * 100;
  const raw = round(pctChange, decimals);
  return {
    success: true,
    rawValue: raw,
    displayValue: `${formatNumber(raw, decimals)}%`,
    formulaText: `= (${ids[0]} - ${ids[1]}) / |${ids[1]}| * 100 = (${current} - ${prior}) / ${Math.abs(prior)} * 100 = ${raw}%`,
    errors: [],
  };
}

function computeRatio(
  nums: number[],
  ids: string[],
  decimals?: number,
): Pick<ComputedResult, "rawValue" | "displayValue" | "formulaText" | "success" | "errors"> {
  if (nums.length !== 2) {
    return {
      success: false,
      rawValue: NaN,
      displayValue: "",
      formulaText: "",
      errors: [`ratio requires exactly 2 evidence inputs (numerator, denominator), got ${nums.length}`],
    };
  }
  const [numerator, denominator] = nums;
  if (denominator === 0) {
    return {
      success: false,
      rawValue: NaN,
      displayValue: "",
      formulaText: `= ${ids[0]} / ${ids[1]}`,
      errors: ["ratio division by zero: denominator is 0"],
    };
  }
  const ratioVal = numerator / denominator;
  const raw = round(ratioVal, decimals);
  return {
    success: true,
    rawValue: raw,
    displayValue: formatNumber(raw, decimals),
    formulaText: `= ${ids[0]} / ${ids[1]} = ${numerator} / ${denominator} = ${raw}`,
    errors: [],
  };
}

// ---------------------------------------------------------------------------
// Main function
// ---------------------------------------------------------------------------

/**
 * Compute a report metric from evidence entries.
 *
 * Supports five operations:
 * - single_point: return a single evidence value directly
 * - sum: add multiple evidence values
 * - diff: subtract second value from first
 * - yoy: year-over-year percentage change = (current - prior) / |prior| * 100
 * - ratio: divide first value by second
 *
 * Results include rawValue, displayValue, formulaText, inputEvidenceIds,
 * roundingApplied, and optional guard checks.
 */
export function computeReportMetric(
  input: ComputeMetricInput,
): ComputedResult {
  const { operation, evidenceIds, evidences, rounding } = input;
  const warnings: string[] = [];
  const errors: string[] = [];

  // --- Resolve evidence entries ---
  const { found, missing } = resolveEvidences(evidenceIds, evidences);
  if (missing.length > 0) {
    return {
      success: false,
      operation,
      rawValue: NaN,
      displayValue: "",
      formulaText: "",
      inputEvidenceIds: evidenceIds,
      roundingApplied: false,
      slotCheck: checkSlotGuard(input),
      metricCheck: checkMetricGuard(input),
      entityCheck: checkEntityGuard(input),
      warnings,
      errors: [`Missing evidence entries: ${missing.join(", ")}`],
    };
  }

  // --- Check for invalid evidence ---
  const invalidEvs = found.filter((ev) => !ev.valid);
  if (invalidEvs.length > 0) {
    const invalidIds = invalidEvs.map((ev) => ev.evidenceId);
    warnings.push(`Some evidence entries are invalid: ${invalidIds.join(", ")}`);
  }

  // --- Extract numeric values ---
  const nums = found.map((ev) => toNumber(ev));
  const nonFiniteIdx = nums.findIndex((n) => !Number.isFinite(n));
  if (nonFiniteIdx !== -1) {
    return {
      success: false,
      operation,
      rawValue: NaN,
      displayValue: "",
      formulaText: "",
      inputEvidenceIds: evidenceIds,
      roundingApplied: false,
      slotCheck: checkSlotGuard(input),
      metricCheck: checkMetricGuard(input),
      entityCheck: checkEntityGuard(input),
      warnings,
      errors: [
        `Evidence "${evidenceIds[nonFiniteIdx]}" has non-numeric value: ${found[nonFiniteIdx].rawValue}`,
      ],
    };
  }

  // --- Same-slot guard check for yoy ---
  const slotBlock = checkSameSlotGuard(input);
  if (slotBlock) {
    return {
      success: false,
      operation,
      rawValue: NaN,
      displayValue: "",
      formulaText: "",
      inputEvidenceIds: evidenceIds,
      roundingApplied: false,
      slotCheck: { passed: false, reason: slotBlock },
      metricCheck: checkMetricGuard(input),
      entityCheck: checkEntityGuard(input),
      warnings,
      errors: [slotBlock],
    };
  }

  // --- Perform computation ---
  const roundingApplied = rounding !== undefined && rounding >= 0;
  let result: Pick<ComputedResult, "rawValue" | "displayValue" | "formulaText" | "success" | "errors">;

  switch (operation) {
    case "single_point":
      result = computeSinglePoint(nums, evidenceIds, rounding);
      break;
    case "sum":
      result = computeSum(nums, evidenceIds, rounding);
      break;
    case "diff":
      result = computeDiff(nums, evidenceIds, rounding);
      break;
    case "yoy":
      result = computeYoy(nums, evidenceIds, rounding);
      break;
    case "ratio":
      result = computeRatio(nums, evidenceIds, rounding);
      break;
    default:
      return {
        success: false,
        operation,
        rawValue: NaN,
        displayValue: "",
        formulaText: "",
        inputEvidenceIds: evidenceIds,
        roundingApplied: false,
        warnings,
        errors: [`Unknown operation: "${String(operation)}"`],
      };
  }

  return {
    success: result.success,
    operation,
    rawValue: result.rawValue,
    displayValue: result.displayValue,
    formulaText: result.formulaText,
    inputEvidenceIds: evidenceIds,
    roundingApplied,
    slotCheck: checkSlotGuard(input),
    metricCheck: checkMetricGuard(input),
    entityCheck: checkEntityGuard(input),
    warnings: [...warnings],
    errors: result.errors,
  };
}
