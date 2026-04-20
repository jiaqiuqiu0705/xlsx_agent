/**
 * High-risk ambiguity guards and final answer verification.
 *
 * Implements guard logic that:
 * - Blocks read/compute when period is year-only and unresolved
 * - Blocks final answer when entity scope is unresolved
 * - Verifies provenance completeness before final answer
 * - Verifies slot consistency for yoy calculations (slot 12 vs slot 13)
 *
 * All functions are pure — they inspect TurnState and return results
 * without side effects, making them easy to test and integrate with
 * the state machine.
 */

import type {
  NormalizedQuery,
  TurnAmbiguity,
  TurnClarification,
  TurnConfirmations,
  TurnEvidence,
  TurnState,
  TurnVerification,
  VerificationErrorCode,
  SessionState,
} from "./types.js";

// ---------------------------------------------------------------------------
// Year-only period detection
// ---------------------------------------------------------------------------

/**
 * Check if a periodSlot represents a year-only period (e.g. "2024")
 * without a resolved monthly or annual interpretation.
 *
 * A fully resolved slot looks like "202407" (monthly) or "202413" (annual).
 * A year-only slot is exactly 4 digits with no month component.
 */
export function isYearOnlyPeriod(periodSlot?: string): boolean {
  if (!periodSlot) return false;
  // Fully resolved: YYYYMM where MM is 01-12, or YYYY13 for annual
  if (/^\d{4}(0[1-9]|1[0-2]|13)$/.test(periodSlot)) return false;
  // Year-only: exactly 4 digits
  if (/^\d{4}$/.test(periodSlot)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Ambiguity detection
// ---------------------------------------------------------------------------

/**
 * Detect a year-only period ambiguity.
 *
 * Returns a blocking TurnAmbiguity if the period slot is year-only
 * (e.g. "2024") and the session preference requires clarification.
 * Returns null if no ambiguity.
 */
export function detectPeriodAmbiguity(
  query: NormalizedQuery,
  confirmations: TurnConfirmations,
  periodPreference?: SessionState["confirmedContext"]["periodPreference"],
): TurnAmbiguity | null {
  // Only check if period slot is year-only
  if (!isYearOnlyPeriod(query.periodSlot)) {
    return null;
  }

  // If period is already confirmed, no ambiguity
  if (confirmations.periodConfirmed) {
    return null;
  }

  // If session preference says "treat_as_annual", not ambiguous
  if (periodPreference?.whenUserSaysYearOnly === "treat_as_annual") {
    return null;
  }

  return {
    type: "period",
    level: "high",
    blocking: true,
    message: `期间"${query.periodText ?? query.periodSlot}"仅为年份，未明确是年报还是月报。请明确：您要查的是年报(YYYY13)还是某个月的月报？`,
  };
}

/**
 * Detect an unresolved entity ambiguity.
 *
 * Returns a blocking TurnAmbiguity if entity text is provided but
 * entity scope is not confirmed (e.g. "5160" or a short name like "示例" without knowing
 * if it's consolidated or standalone).
 */
export function detectEntityAmbiguity(
  query: NormalizedQuery,
  confirmations: TurnConfirmations,
): TurnAmbiguity | null {
  // Only check if entity text is provided
  if (!query.entityText) {
    return null;
  }

  // If entity is already confirmed, no ambiguity
  if (confirmations.entityConfirmed) {
    return null;
  }

  // Known ambiguous entity patterns: numeric codes or short Chinese names
  // that might refer to multiple entities
  const entityText = query.entityText;
  const isPotentiallyAmbiguous =
    /^\d+$/.test(entityText) ||   // Pure numeric codes like "5160"
    entityText.length <= 4;         // Short Chinese names like "示例"

  if (!isPotentiallyAmbiguous) {
    return null;
  }

  return {
    type: "entity",
    level: "high",
    blocking: true,
    message: `主体"${entityText}"的范围不明确。请明确：您要查的是合并口径还是单体口径？`,
  };
}

/**
 * Check all blocking ambiguities for a turn.
 * Returns an array of blocking ambiguities (may be empty).
 */
export function checkBlockingAmbiguities(
  query: NormalizedQuery,
  confirmations: TurnConfirmations,
  periodPreference?: SessionState["confirmedContext"]["periodPreference"],
): TurnAmbiguity[] {
  const ambiguities: TurnAmbiguity[] = [];

  const periodAmbiguity = detectPeriodAmbiguity(query, confirmations, periodPreference);
  if (periodAmbiguity) ambiguities.push(periodAmbiguity);

  const entityAmbiguity = detectEntityAmbiguity(query, confirmations);
  if (entityAmbiguity) ambiguities.push(entityAmbiguity);

  return ambiguities;
}

// ---------------------------------------------------------------------------
// Pre-tool guards
// ---------------------------------------------------------------------------

export interface GuardResult {
  /** Whether the tool call is allowed */
  allowed: boolean;
  /** If blocked, the clarification that should be produced */
  clarification?: TurnClarification;
  /** The blocking ambiguity if any */
  ambiguity?: TurnAmbiguity;
}

/**
 * Guard that checks if READ_EVIDENCE should be allowed.
 *
 * Blocks if:
 * - Period is year-only and unresolved → clarification needed
 * - Entity scope is unresolved → clarification needed
 */
export function guardBeforeRead(
  query: NormalizedQuery,
  confirmations: TurnConfirmations,
  periodPreference?: SessionState["confirmedContext"]["periodPreference"],
): GuardResult {
  // Check period ambiguity first (highest priority)
  const periodAmbiguity = detectPeriodAmbiguity(query, confirmations, periodPreference);
  if (periodAmbiguity) {
    return {
      allowed: false,
      clarification: {
        pendingSlot: "period",
        question: periodAmbiguity.message,
        asked: false,
      },
      ambiguity: periodAmbiguity,
    };
  }

  // Check entity ambiguity
  const entityAmbiguity = detectEntityAmbiguity(query, confirmations);
  if (entityAmbiguity) {
    return {
      allowed: false,
      clarification: {
        pendingSlot: "entity",
        question: entityAmbiguity.message,
        asked: false,
      },
      ambiguity: entityAmbiguity,
    };
  }

  return { allowed: true };
}

/**
 * Guard that checks if COMPUTE_RESULT should be allowed.
 *
 * Blocks if:
 * - Period is year-only and unresolved
 * - Entity scope is unresolved
 * - For yoy: comparison slots are incompatible (slot 12 vs slot 13)
 */
export function guardBeforeCompute(
  query: NormalizedQuery,
  confirmations: TurnConfirmations,
  periodPreference?: SessionState["confirmedContext"]["periodPreference"],
): GuardResult {
  // First check the same guards as read
  const readGuard = guardBeforeRead(query, confirmations, periodPreference);
  if (!readGuard.allowed) return readGuard;

  // Additional check for yoy: slot 12 vs slot 13 mixing
  if (query.comparisonMode === "yoy" && query.periodSlot && query.comparisonSlot) {
    const currentSlot = query.periodSlot;
    const compSlot = query.comparisonSlot;

    // Extract month part from slots (last 2 digits)
    const currentMonth = currentSlot.slice(-2);
    const compMonth = compSlot.slice(-2);

    // Slot 12 (monthly) vs slot 13 (annual) mixing
    const is12v13 =
      (currentMonth === "12" && compMonth === "13") ||
      (currentMonth === "13" && compMonth === "12");

    if (is12v13) {
      return {
        allowed: false,
        clarification: {
          pendingSlot: "period",
          question: `同比计算的期间口径不一致：当前数据来自 slot ${currentSlot}（${currentMonth === "12" ? "月报" : "年报"}），对比数据来自 slot ${compSlot}（${compMonth === "12" ? "月报" : "年报"}）。月报 slot 12 与年报 slot 13 不可混比。`,
          asked: false,
        },
        ambiguity: {
          type: "period",
          level: "high",
          blocking: true,
          message: `yoy 计算中 slot ${currentSlot} 与 slot ${compSlot} 不兼容（12 vs 13）`,
        },
      };
    }
  }

  return { allowed: true };
}

// ---------------------------------------------------------------------------
// Final answer verification
// ---------------------------------------------------------------------------

/**
 * Verify a turn's computed result and evidences before emitting a final answer.
 *
 * Checks:
 * 1. All evidences have complete provenance (filePath, sheetName, cell or range)
 * 2. For yoy: both inputs come from the same slot (no 12 vs 13 mixing)
 * 3. Entity scope is confirmed (if entity was queried)
 * 4. No unresolved blocking ambiguities remain
 *
 * Returns a TurnVerification with passed=true or a list of error codes.
 */
export function verifyFinalAnswer(
  evidences: TurnEvidence[],
  query: NormalizedQuery,
  confirmations: TurnConfirmations,
  periodPreference?: SessionState["confirmedContext"]["periodPreference"],
): TurnVerification {
  const errors: VerificationErrorCode[] = [];
  const warnings: string[] = [];

  // --- Check 1: Provenance completeness ---
  for (const ev of evidences) {
    const p = ev.provenance;
    if (!p.filePath || !p.sheetName || (!p.cell && !p.range)) {
      if (!errors.includes("missing_provenance")) {
        errors.push("missing_provenance");
      }
      warnings.push(
        `Evidence "${ev.evidenceId}" missing provenance: file=${!!p.filePath}, sheet=${!!p.sheetName}, cell/range=${!!(p.cell || p.range)}`,
      );
    }
  }

  // --- Check 2: Slot consistency for yoy ---
  if (query.comparisonMode === "yoy" && query.periodSlot && query.comparisonSlot) {
    const currentSlot = query.periodSlot;
    const compSlot = query.comparisonSlot;
    const currentMonth = currentSlot.slice(-2);
    const compMonth = compSlot.slice(-2);

    // Slot 12 vs 13 mixing
    if (
      (currentMonth === "12" && compMonth === "13") ||
      (currentMonth === "13" && compMonth === "12")
    ) {
      errors.push("slot_mismatch");
      warnings.push(
        `yoy slot mismatch: current=${currentSlot}, comparison=${compSlot} (12 vs 13 mixing not allowed)`,
      );
    }
  }

  // Also check evidence-level slot consistency for yoy
  if (query.comparisonMode === "yoy" && evidences.length >= 2) {
    const slots = evidences
      .map((ev) => ev.semantics.periodSlot)
      .filter((s): s is string => !!s);
    if (slots.length >= 2) {
      const uniqueSlots = new Set(slots);
      if (uniqueSlots.size > 1) {
        // Check if any pair is 12 vs 13
        const months = [...uniqueSlots].map((s) => s.slice(-2));
        if (months.includes("12") && months.includes("13")) {
          if (!errors.includes("slot_mismatch")) {
            errors.push("slot_mismatch");
          }
          warnings.push(
            `Evidence-level slot mismatch: slots ${[...uniqueSlots].join(", ")} contain 12/13 mixing`,
          );
        }
      }
    }
  }

  // --- Check 3: Entity scope confirmation ---
  if (query.entityText && !confirmations.entityConfirmed) {
    errors.push("scope_mismatch");
    warnings.push(
      `Entity scope not confirmed for "${query.entityText}"`,
    );
  }

  // --- Check 4: No unresolved blocking ambiguities ---
  const blockingAmbiguities = checkBlockingAmbiguities(query, confirmations, periodPreference);
  if (blockingAmbiguities.length > 0) {
    if (!errors.includes("unresolved_ambiguity")) {
      errors.push("unresolved_ambiguity");
    }
    warnings.push(
      `Unresolved blocking ambiguities: ${blockingAmbiguities.map((a) => a.type).join(", ")}`,
    );
  }

  // --- Check 5: Metric scope (if metric text is present but unconfirmed) ---
  if (query.metricText && !confirmations.metricConfirmed) {
    // Metric ambiguity is not blocking for verification, just a warning
    warnings.push(`Metric "${query.metricText}" not explicitly confirmed`);
  }

  return {
    passed: errors.length === 0,
    errors,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// TurnState-level convenience wrappers
// ---------------------------------------------------------------------------

/**
 * Check blocking ambiguities for a TurnState.
 * Convenience wrapper that extracts the relevant fields.
 */
export function checkTurnAmbiguities(turn: TurnState, session?: SessionState): TurnAmbiguity[] {
  if (!turn.normalizedQuery) return [];
  return checkBlockingAmbiguities(
    turn.normalizedQuery,
    turn.confirmations,
    session?.confirmedContext?.periodPreference,
  );
}

/**
 * Guard before READ_EVIDENCE for a TurnState.
 */
export function guardTurnBeforeRead(turn: TurnState, session?: SessionState): GuardResult {
  if (!turn.normalizedQuery) return { allowed: true };
  return guardBeforeRead(
    turn.normalizedQuery,
    turn.confirmations,
    session?.confirmedContext?.periodPreference,
  );
}

/**
 * Guard before COMPUTE_RESULT for a TurnState.
 */
export function guardTurnBeforeCompute(turn: TurnState, session?: SessionState): GuardResult {
  if (!turn.normalizedQuery) return { allowed: true };
  return guardBeforeCompute(
    turn.normalizedQuery,
    turn.confirmations,
    session?.confirmedContext?.periodPreference,
  );
}

/**
 * Verify the final answer for a TurnState.
 * Uses the turn's evidences, normalizedQuery, confirmations, and session.
 */
export function verifyTurnFinalAnswer(turn: TurnState, session?: SessionState): TurnVerification {
  const evidences = turn.evidences ?? [];
  const query = turn.normalizedQuery ?? {};
  return verifyFinalAnswer(
    evidences,
    query,
    turn.confirmations,
    session?.confirmedContext?.periodPreference,
  );
}
