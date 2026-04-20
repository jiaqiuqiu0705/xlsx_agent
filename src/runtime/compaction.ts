/**
 * Compaction snapshot utilities for the report QA agent.
 *
 * When a long conversation triggers context compression, these functions:
 * 1. Create a structured `TurnCompactionSnapshot` preserving critical state
 * 2. Restore a TurnState from a snapshot so the pipeline can continue
 * 3. Generate a human-readable summary for model context injection
 */

import type {
  TurnState,
  SessionState,
  TurnCompactionSnapshot,
  EvidenceSummary,
  CompactionOutput,
  MetricOperation,
  VerificationErrorCode,
} from "./types.js";

// ---------------------------------------------------------------------------
// createCompactionSnapshot
// ---------------------------------------------------------------------------

/**
 * Create a structured compaction snapshot from the current TurnState and
 * SessionState. This preserves the minimum information needed to continue
 * the pipeline after context compression.
 */
export function createCompactionSnapshot(
  turn: TurnState,
  session?: SessionState,
): CompactionOutput {
  const snapshot: TurnCompactionSnapshot = {
    turnId: turn.turnId,
    state: turn.state,
    confirmations: { ...turn.confirmations },
  };

  // Normalized query (core slots only)
  if (turn.normalizedQuery) {
    snapshot.normalizedQuery = {
      entityText: turn.normalizedQuery.entityText,
      periodText: turn.normalizedQuery.periodText,
      periodSlot: turn.normalizedQuery.periodSlot,
      comparisonSlot: turn.normalizedQuery.comparisonSlot,
      metricText: turn.normalizedQuery.metricText,
      intent: turn.normalizedQuery.intent,
    };
  }

  // Only keep blocking ambiguities
  const blocking = turn.ambiguities.filter((a) => a.blocking);
  if (blocking.length > 0) {
    snapshot.blockingAmbiguities = blocking.map((a) => ({
      type: a.type,
      message: a.message,
    }));
  }

  // Clarification state
  if (turn.clarification) {
    snapshot.clarification = {
      pendingSlot: turn.clarification.pendingSlot,
      question: turn.clarification.question,
    };
  }

  // Selected route (best candidate only)
  if (turn.routeResult) {
    const bestWb = turn.routeResult.workbookCandidates[0];
    const bestSheet = turn.routeResult.sheetCandidates[0];
    if (bestWb) {
      snapshot.selectedRoute = {
        workbookId: bestWb.workbookId,
        sheetId: bestSheet?.sheetId,
        templateVersion: bestWb.templateVersion,
      };
    }
  }

  // Selected structure anchors
  if (turn.structureLocation) {
    const loc = turn.structureLocation;
    snapshot.selectedStructure = {};
    if (loc.periodAnchor) {
      snapshot.selectedStructure.periodColumn = loc.periodAnchor.columnRef;
    }
    if (loc.metricAnchor) {
      snapshot.selectedStructure.metricRow = loc.metricAnchor.rowRef;
    }
    if (loc.entityAnchor) {
      snapshot.selectedStructure.entityAnchor =
        loc.entityAnchor.columnRef ?? loc.entityAnchor.rowRef;
    }
    if (loc.intersectionCandidates[0]) {
      snapshot.selectedStructure.cell = loc.intersectionCandidates[0].cell;
    }
    // Remove empty object
    if (Object.keys(snapshot.selectedStructure).length === 0) {
      snapshot.selectedStructure = undefined;
    }
  }

  // Evidence summaries
  if (turn.evidences && turn.evidences.length > 0) {
    snapshot.evidenceSummaries = turn.evidences.map(
      (e): EvidenceSummary => ({
        evidenceId: e.evidenceId,
        filePath: e.provenance.filePath,
        sheetName: e.provenance.sheetName,
        cellOrRange: e.provenance.cell ?? e.provenance.range ?? "",
        displayValue: e.value.displayValue,
        periodSlot: e.semantics.periodSlot,
        metricKey: e.semantics.metricKey,
        entityId: e.semantics.entityId,
      }),
    );
  }

  // Computed result summary
  if (turn.computedResult) {
    snapshot.computedResult = {
      operation: turn.computedResult.operation,
      rawValue: turn.computedResult.value,
      displayValue: turn.computedResult.displayValue,
      formulaText: turn.computedResult.formulaText,
      inputEvidenceIds: turn.computedResult.inputEvidenceIds,
    };
  }

  // Verification status
  if (turn.verification) {
    snapshot.verificationStatus = {
      passed: turn.verification.passed,
      lastErrors:
        turn.verification.errors.length > 0
          ? [...turn.verification.errors]
          : undefined,
    };
  }

  // Runtime metadata
  snapshot.runtimeMeta = {
    retryCount: turn.runtimeMeta.retryCount,
  };

  // Generate human-readable summary
  const summary = generateSummary(snapshot);

  return { snapshot, summary };
}

// ---------------------------------------------------------------------------
// restoreFromSnapshot
// ---------------------------------------------------------------------------

/**
 * Restore a TurnState from a compaction snapshot. The restored TurnState
 * can be used to continue the pipeline from where it left off without
 * recomputing the entire turn from raw user text.
 *
 * Note: The restored state is placed at the snapshot's state. The caller
 * must verify that the state is valid for continued execution.
 */
export function restoreFromSnapshot(
  snapshot: TurnCompactionSnapshot,
  rawQuestion?: string,
): TurnState {
  const turn: TurnState = {
    turnId: snapshot.turnId,
    state: snapshot.state,
    userInput: {
      rawQuestion: rawQuestion ?? "",
      timestamp: new Date().toISOString(),
    },
    confirmations: { ...snapshot.confirmations },
    ambiguities:
      snapshot.blockingAmbiguities?.map((a) => ({
        type: a.type,
        level: "high" as const,
        blocking: true,
        message: a.message,
      })) ?? [],
    runtimeMeta: {
      retryCount: snapshot.runtimeMeta?.retryCount ?? 0,
      maxAutoRetry: 3,
    },
  };

  // Restore normalized query
  if (snapshot.normalizedQuery) {
    turn.normalizedQuery = {
      entityText: snapshot.normalizedQuery.entityText,
      periodText: snapshot.normalizedQuery.periodText,
      periodSlot: snapshot.normalizedQuery.periodSlot,
      comparisonSlot: snapshot.normalizedQuery.comparisonSlot,
      metricText: snapshot.normalizedQuery.metricText,
      intent: snapshot.normalizedQuery.intent,
    };
  }

  // Restore clarification
  if (snapshot.clarification?.pendingSlot || snapshot.clarification?.question) {
    turn.clarification = {
      pendingSlot: snapshot.clarification.pendingSlot ?? "period",
      question: snapshot.clarification.question ?? "",
      asked: false,
    };
  }

  // Restore route result (best candidate only → single-element arrays)
  if (snapshot.selectedRoute) {
    turn.routeResult = {
      workbookCandidates: [
        {
          workbookId: snapshot.selectedRoute.workbookId,
          filePath: "",
          periodType: "",
          templateVersion: snapshot.selectedRoute.templateVersion,
          score: 1,
          reason: "restored from compaction snapshot",
        },
      ],
      sheetCandidates: snapshot.selectedRoute.sheetId
        ? [
            {
              workbookId: snapshot.selectedRoute.workbookId,
              sheetId: snapshot.selectedRoute.sheetId,
              sheetName: "",
              score: 1,
              reason: "restored from compaction snapshot",
            },
          ]
        : [],
      warnings: [],
    };
  }

  // Restore structure location
  if (snapshot.selectedStructure || snapshot.selectedRoute) {
    turn.structureLocation = {
      workbookId: snapshot.selectedRoute?.workbookId ?? "",
      sheetId: snapshot.selectedRoute?.sheetId ?? "",
      sheetName: "",
      filePath: "",
      intersectionCandidates: snapshot.selectedStructure?.cell
        ? [
            {
              cell: snapshot.selectedStructure.cell,
              confidence: 1,
              reason: "restored from compaction snapshot",
            },
          ]
        : [],
      warnings: [],
    };
    if (snapshot.selectedStructure?.periodColumn) {
      turn.structureLocation.periodAnchor = {
        slot: snapshot.normalizedQuery?.periodSlot ?? "",
        columnRef: snapshot.selectedStructure.periodColumn,
        confidence: 1,
      };
    }
    if (snapshot.selectedStructure?.metricRow) {
      turn.structureLocation.metricAnchor = {
        metricKey: snapshot.normalizedQuery?.metricText ?? "",
        rowRef: snapshot.selectedStructure.metricRow,
        confidence: 1,
      };
    }
    if (snapshot.selectedStructure?.entityAnchor) {
      turn.structureLocation.entityAnchor = {
        rowRef: snapshot.selectedStructure.entityAnchor,
        confidence: 1,
      };
    }
  }

  // Restore evidence summaries as TurnEvidence
  if (snapshot.evidenceSummaries && snapshot.evidenceSummaries.length > 0) {
    turn.evidences = snapshot.evidenceSummaries.map((es) => ({
      evidenceId: es.evidenceId,
      provenance: {
        workbookId: snapshot.selectedRoute?.workbookId ?? "",
        filePath: es.filePath,
        sheetId: snapshot.selectedRoute?.sheetId ?? "",
        sheetName: es.sheetName,
        cell: es.cellOrRange.includes(":") ? undefined : es.cellOrRange,
        range: es.cellOrRange.includes(":") ? es.cellOrRange : undefined,
      },
      value: {
        rawValue: es.displayValue,
        displayValue: es.displayValue,
      },
      semantics: {
        periodSlot: es.periodSlot,
        metricKey: es.metricKey,
        entityId: es.entityId,
      },
    }));
  }

  // Restore computed result
  if (snapshot.computedResult) {
    turn.computedResult = {
      operation: snapshot.computedResult.operation as MetricOperation,
      value: snapshot.computedResult.rawValue ?? 0,
      displayValue: snapshot.computedResult.displayValue,
      formulaText: snapshot.computedResult.formulaText,
      inputEvidenceIds: snapshot.computedResult.inputEvidenceIds,
      warnings: [],
    };
  }

  // Restore verification
  if (snapshot.verificationStatus) {
    turn.verification = {
      passed: snapshot.verificationStatus.passed,
      errors:
        snapshot.verificationStatus.lastErrors?.map(
          (e) => e as VerificationErrorCode,
        ) ?? [],
      warnings: [],
    };
  }

  return turn;
}

// ---------------------------------------------------------------------------
// transformContext (summary generation)
// ---------------------------------------------------------------------------

/**
 * Generate a compact human-readable summary from a TurnCompactionSnapshot.
 * This summary can be injected into the model context via transformContext
 * while the runtime still consumes the structured snapshot directly.
 */
export function transformContext(snapshot: TurnCompactionSnapshot): string {
  const lines: string[] = [];
  lines.push(`[Turn ${snapshot.turnId} | State: ${snapshot.state}]`);

  if (snapshot.normalizedQuery) {
    const q = snapshot.normalizedQuery;
    const parts: string[] = [];
    if (q.entityText) parts.push(`entity="${q.entityText}"`);
    if (q.periodSlot) parts.push(`period=${q.periodSlot}`);
    else if (q.periodText) parts.push(`period="${q.periodText}"`);
    if (q.comparisonSlot) parts.push(`compareWith=${q.comparisonSlot}`);
    if (q.metricText) parts.push(`metric="${q.metricText}"`);
    if (q.intent) parts.push(`intent=${q.intent}`);
    if (parts.length > 0) {
      lines.push(`Query: ${parts.join(", ")}`);
    }
  }

  const c = snapshot.confirmations;
  const confirmed = [
    c.entityConfirmed && "entity",
    c.periodConfirmed && "period",
    c.metricConfirmed && "metric",
    c.scopeConfirmed && "scope",
  ].filter(Boolean);
  if (confirmed.length > 0) {
    lines.push(`Confirmed: ${confirmed.join(", ")}`);
  }

  if (snapshot.blockingAmbiguities?.length) {
    lines.push(
      `Blocking: ${snapshot.blockingAmbiguities.map((a) => `[${a.type}] ${a.message}`).join("; ")}`,
    );
  }

  if (snapshot.clarification?.question) {
    lines.push(`Clarification needed (${snapshot.clarification.pendingSlot}): ${snapshot.clarification.question}`);
  }

  if (snapshot.selectedRoute) {
    lines.push(
      `Route: workbook=${snapshot.selectedRoute.workbookId}` +
        (snapshot.selectedRoute.sheetId ? `, sheet=${snapshot.selectedRoute.sheetId}` : ""),
    );
  }

  if (snapshot.selectedStructure?.cell) {
    lines.push(`Target cell: ${snapshot.selectedStructure.cell}`);
  }

  if (snapshot.evidenceSummaries?.length) {
    lines.push(
      `Evidence: ${snapshot.evidenceSummaries
        .map((e) => `${e.cellOrRange}=${e.displayValue}`)
        .join(", ")}`,
    );
  }

  if (snapshot.computedResult) {
    lines.push(
      `Result: ${snapshot.computedResult.operation} → ${snapshot.computedResult.displayValue} (${snapshot.computedResult.formulaText})`,
    );
  }

  if (snapshot.verificationStatus) {
    lines.push(
      snapshot.verificationStatus.passed
        ? "Verification: passed"
        : `Verification: failed [${snapshot.verificationStatus.lastErrors?.join(", ")}]`,
    );
  }

  if (snapshot.runtimeMeta && snapshot.runtimeMeta.retryCount > 0) {
    lines.push(`Retries: ${snapshot.runtimeMeta.retryCount}`);
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function generateSummary(snapshot: TurnCompactionSnapshot): string {
  return transformContext(snapshot);
}
