/**
 * Runtime types for the report query routing and QA pipeline.
 *
 * These types model the route_report_query tool input/output,
 * matching the TurnState routeResult structure from the design doc.
 */

// ---------------------------------------------------------------------------
// Route query input
// ---------------------------------------------------------------------------

export type PeriodKindHint = "monthly" | "annual_report" | "unknown";

export interface RouteQueryInput {
  /** Entity text from user query (e.g. "示例合并口径", "DEMO_1240", "5160") */
  entityText?: string;
  /** Period text from user query (e.g. "2024年7月", "2024年", "202407") */
  periodText?: string;
  /** Resolved period slot (e.g. "202407", "202413"), if already resolved by normalizer */
  periodSlot?: string;
  /** Metric text from user query (e.g. "营业收入", "利润总额", "资产") */
  metricText?: string;
  /** Comparison slot for yoy queries (e.g. "202307") */
  comparisonSlot?: string;
  /** Intent hint */
  intent?: "single_point" | "aggregate" | "aggregate_yoy" | "clarification";
}

// ---------------------------------------------------------------------------
// Route candidates
// ---------------------------------------------------------------------------

export interface WorkbookCandidate {
  workbookId: string;
  filePath: string;
  periodType: string;
  templateFamily?: string;
  templateVersion?: string;
  score: number;
  reason: string;
}

export interface SheetCandidate {
  workbookId: string;
  sheetId: string;
  sheetName: string;
  score: number;
  reason: string;
}

// ---------------------------------------------------------------------------
// Ambiguity
// ---------------------------------------------------------------------------

export type AmbiguityType = "period" | "entity" | "metric" | "scope";
export type AmbiguityLevel = "high" | "medium" | "low";

export interface AmbiguityDimension {
  type: AmbiguityType;
  level: AmbiguityLevel;
  blocking: boolean;
  message: string;
  detail?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Route result
// ---------------------------------------------------------------------------

export interface RouteResult {
  workbookCandidates: WorkbookCandidate[];
  sheetCandidates: SheetCandidate[];
  warnings: string[];
  ambiguities: AmbiguityDimension[];
}

// ---------------------------------------------------------------------------
// Inspect sheet structure
// ---------------------------------------------------------------------------

export interface InspectSheetInput {
  /** Absolute or relative path to the workbook file */
  filePath: string;
  /** Sheet name to inspect */
  sheetName: string;
  /** Resolved period slot (e.g. "202407") from the route step */
  periodSlot?: string;
  /** Metric text from the query (e.g. "营业收入") */
  metricText?: string;
  /** Entity text from the query (e.g. "示例合并口径") */
  entityText?: string;
  /** Optional pre-loaded sheet metadata from workbook_map.json */
  sheetMetadata?: import("../kb/types.js").SheetMetadata;
}

export interface Anchor {
  /** Cell reference in A1 notation, e.g. "B3" or row/col description */
  ref: string;
  /** 0-indexed row */
  row: number;
  /** 0-indexed column */
  col: number;
  /** Confidence score 0..1 */
  confidence: number;
  /** Human-readable explanation of why this anchor was selected */
  reason: string;
}

export interface IntersectionCandidate {
  /** Cell reference in A1 notation */
  cellRef: string;
  /** 0-indexed row */
  row: number;
  /** 0-indexed column */
  col: number;
  /** Confidence score 0..1 */
  confidence: number;
  /** Human-readable explanation */
  reason: string;
  /** The raw value at this cell, if found */
  rawValue?: unknown;
}

export interface StructureEvidence {
  /** Header row samples (first few cells from each header row) */
  headerRows?: string[][];
  /** Left-axis row samples (first few data rows, leftmost columns) */
  leftAxisRows?: string[][];
  /** Merged range summaries in A1 notation with labels */
  mergedRanges?: { range: string; label: string }[];
}

export interface InspectSheetResult {
  /** Period anchors found in header rows */
  periodAnchors: Anchor[];
  /** Metric anchors found in the sheet body */
  metricAnchors: Anchor[];
  /** Entity anchors found in the sheet body */
  entityAnchors: Anchor[];
  /** Intersection candidates (where period and metric anchors cross) */
  intersectionCandidates: IntersectionCandidate[];
  /** Lightweight structure evidence for debugging */
  structureEvidence: StructureEvidence;
  /** Warnings (low confidence, missing data, etc.) */
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Read sheet cells
// ---------------------------------------------------------------------------

export interface ReadCellsInput {
  /** Workbook identifier from routing step */
  workbookId?: string;
  /** Absolute or relative path to the workbook file */
  filePath: string;
  /** Sheet name to read from */
  sheetName: string;
  /** Cell or range references in A1 notation (e.g. ["C4", "D4:E10"]) */
  refs: string[];
}

export interface CellProvenance {
  /** Cell reference in A1 notation (e.g. "C4") */
  cellRef: string;
  /** 0-indexed row */
  row: number;
  /** 0-indexed column */
  col: number;
  /** Raw value from the cell */
  rawValue: unknown;
  /** Display/formatted value */
  displayValue: string;
  /** Formula if the cell has one */
  formula?: string;
}

export interface MergedContext {
  /** The full merge range in A1 notation (e.g. "C4:D4") */
  range: string;
  /** The logical top-left cell reference */
  topLeftRef: string;
  /** Whether the requested cell is the top-left of the merge */
  isTopLeft: boolean;
  /** Explanation of the merge */
  explanation: string;
}

export interface EvidenceEntry {
  /** Unique evidence identifier */
  evidenceId: string;
  /** Workbook identifier */
  workbookId?: string;
  /** File path */
  filePath: string;
  /** Sheet name */
  sheetName: string;
  /** Whether this evidence is for a single cell or a range */
  type: "cell" | "range";
  /** The originally requested reference */
  requestedRef: string;
  /** Raw value (for single cells) */
  rawValue?: unknown;
  /** Display value (for single cells) */
  displayValue?: string;
  /** Formula if available */
  formula?: string;
  /** Merged cell context */
  mergedContext?: MergedContext;
  /** For ranges: individual cell provenance entries */
  cells?: CellProvenance[];
  /** Whether this evidence is valid */
  valid: boolean;
  /** Validation errors if invalid */
  validationErrors: string[];
}

export interface ReadCellsResult {
  /** Evidence entries for each requested reference */
  evidences: EvidenceEntry[];
  /** Warnings */
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Compute report metric
// ---------------------------------------------------------------------------

export type MetricOperation = "single_point" | "sum" | "diff" | "yoy" | "ratio";

export interface GuardCheck {
  /** Whether the check passed */
  passed: boolean;
  /** Human-readable explanation when the check fails */
  reason?: string;
}

export interface ComputeMetricInput {
  /** The computation operation to perform */
  operation: MetricOperation;
  /** IDs of the evidence entries to use as inputs */
  evidenceIds: string[];
  /** The evidence entries to look up values from */
  evidences: EvidenceEntry[];
  /** When true and operation is yoy, inputs must come from the same period slot */
  sameSlotGuard?: boolean;
  /** Number of decimal places to round to (undefined = no rounding) */
  rounding?: number;
  /** Optional slot check context: maps evidenceId to its period slot */
  slotContext?: Record<string, string>;
  /** Optional metric scope check: maps evidenceId to its metric label */
  metricContext?: Record<string, string>;
  /** Optional entity scope check: maps evidenceId to its entity label */
  entityContext?: Record<string, string>;
}

export interface ComputedResult {
  /** Whether the computation succeeded */
  success: boolean;
  /** The operation that was performed */
  operation: MetricOperation;
  /** The raw numeric result */
  rawValue: number;
  /** Display-formatted result (respects rounding) */
  displayValue: string;
  /** Human-readable formula describing the computation */
  formulaText: string;
  /** IDs of the evidence entries used as inputs */
  inputEvidenceIds: string[];
  /** Whether rounding was applied to the result */
  roundingApplied: boolean;
  /** Slot guard check result */
  slotCheck?: GuardCheck;
  /** Metric scope check result */
  metricCheck?: GuardCheck;
  /** Entity scope check result */
  entityCheck?: GuardCheck;
  /** Warnings encountered during computation */
  warnings: string[];
  /** Errors that caused computation failure */
  errors: string[];
}

// ---------------------------------------------------------------------------
// State machine types
// ---------------------------------------------------------------------------

/** The main states of the agent state machine. */
export type AgentMainState =
  | "WAIT_USER"
  | "NORMALIZE_QUERY"
  | "ROUTE_CANDIDATES"
  | "CHECK_AMBIGUITY"
  | "WAIT_CLARIFICATION"
  | "LOCATE_STRUCTURE"
  | "READ_EVIDENCE"
  | "COMPUTE_RESULT"
  | "VERIFY_RESULT"
  | "FINAL_ANSWER"
  | "FAILED";

/** The intent of the user's turn. */
export type TurnIntent =
  | "single_point"
  | "aggregate"
  | "aggregate_yoy"
  | "clarification";

/** Comparison mode for the turn. */
export type ComparisonMode = "yoy" | "mom" | "none";

/** Verification error codes for the VERIFY_RESULT state. */
export type VerificationErrorCode =
  | "missing_provenance"
  | "unresolved_ambiguity"
  | "slot_mismatch"
  | "scope_mismatch"
  | "metric_mismatch"
  | "insufficient_evidence"
  | "route_not_confident"
  | "structure_not_confident";

/** A simplified ambiguity dimension used in TurnState. */
export interface TurnAmbiguity {
  type: "period" | "entity" | "metric" | "scope";
  level: "high" | "medium" | "low";
  blocking: boolean;
  message: string;
}

/** Clarification state for the turn. */
export interface TurnClarification {
  pendingSlot: "period" | "entity" | "metric" | "scope";
  question: string;
  asked: boolean;
  answer?: string;
}

/** The normalized query extracted from user input. */
export interface NormalizedQuery {
  entityText?: string;
  periodText?: string;
  periodSlot?: string;
  comparisonSlot?: string;
  metricText?: string;
  intent?: TurnIntent;
  comparisonMode?: ComparisonMode;
  hints?: {
    entityCandidates?: string[];
    metricCandidates?: string[];
  };
}

/** Confirmation flags for the turn. */
export interface TurnConfirmations {
  entityConfirmed: boolean;
  periodConfirmed: boolean;
  metricConfirmed: boolean;
  scopeConfirmed: boolean;
}

/** Route result stored in TurnState. */
export interface TurnRouteResult {
  workbookCandidates: WorkbookCandidate[];
  sheetCandidates: SheetCandidate[];
  warnings: string[];
}

/** Structure location result stored in TurnState. */
export interface StructureLocation {
  workbookId: string;
  sheetId: string;
  sheetName: string;
  filePath: string;
  periodAnchor?: {
    slot: string;
    columnRef: string;
    confidence: number;
  };
  metricAnchor?: {
    metricKey: string;
    rowRef: string;
    confidence: number;
  };
  entityAnchor?: {
    entityId?: string;
    rowRef?: string;
    columnRef?: string;
    confidence: number;
  };
  intersectionCandidates: Array<{
    cell: string;
    confidence: number;
    reason: string;
  }>;
  warnings: string[];
}

/** Evidence provenance information. */
export interface EvidenceProvenance {
  workbookId: string;
  filePath: string;
  sheetId: string;
  sheetName: string;
  cell?: string;
  range?: string;
  templateFamily?: string;
  templateVersion?: string;
}

/** Evidence value information. */
export interface EvidenceValue {
  rawValue: string | number | null;
  displayValue: string;
  formula?: string;
}

/** Evidence semantics. */
export interface EvidenceSemantics {
  periodSlot?: string;
  metricKey?: string;
  entityId?: string;
  unit?: string;
}

/** A single evidence entry in the turn. */
export interface TurnEvidence {
  evidenceId: string;
  provenance: EvidenceProvenance;
  value: EvidenceValue;
  semantics: EvidenceSemantics;
}

/** Computed result stored in TurnState. */
export interface TurnComputedResult {
  operation: MetricOperation;
  value: string | number;
  displayValue: string;
  formulaText: string;
  inputEvidenceIds: string[];
  warnings: string[];
}

/** Verification result stored in TurnState. */
export interface TurnVerification {
  passed: boolean;
  errors: VerificationErrorCode[];
  warnings: string[];
}

/** Final answer stored in TurnState. */
export interface TurnAnswer {
  text: string;
  sourceSummary: string[];
  assumptions: string[];
  warnings: string[];
}

/** Runtime metadata for the turn. */
export interface TurnRuntimeMeta {
  retryCount: number;
  maxAutoRetry: number;
  lastToolName?: string;
  lastToolCallId?: string;
}

/**
 * TurnState: the single source of truth for one question-answer turn.
 * Each pipeline stage writes only to its own fields.
 */
export interface TurnState {
  turnId: string;
  state: AgentMainState;
  userInput: {
    rawQuestion: string;
    timestamp: string;
  };
  normalizedQuery?: NormalizedQuery;
  confirmations: TurnConfirmations;
  ambiguities: TurnAmbiguity[];
  clarification?: TurnClarification;
  routeResult?: TurnRouteResult;
  structureLocation?: StructureLocation;
  evidences?: TurnEvidence[];
  computedResult?: TurnComputedResult;
  verification?: TurnVerification;
  answer?: TurnAnswer;
  runtimeMeta: TurnRuntimeMeta;
}

/**
 * SessionState: cross-turn state that preserves confirmed context
 * separately from per-turn transient state.
 */
export interface SessionState {
  sessionId: string;
  confirmedContext: {
    entityId?: string;
    entityText?: string;
    periodPreference?: {
      whenUserSaysYearOnly: "must_clarify" | "treat_as_annual";
    };
    metricPreference?: Record<string, string>;
    scopePreference?: Record<string, string>;
  };
  businessRules: {
    year13MeansAnnual: true;
    yoyMustCompareSameSlot: true;
    noAutoRollupBeforeBusinessConfirmation: true;
  };
  lastResolvedTurn?: {
    entityId?: string;
    periodSlot?: string;
    metricKey?: string;
    workbookId?: string;
    sheetId?: string;
    templateVersion?: string;
  };
}

// ---------------------------------------------------------------------------
// State machine transition types
// ---------------------------------------------------------------------------

/** The condition that triggers a state transition. */
export type TransitionCondition =
  | "received_user_input"
  | "normalized_query_ready"
  | "route_result_ready"
  | "has_blocking_ambiguity"
  | "no_blocking_ambiguity"
  | "clarification_answer_received"
  | "structure_confident_enough"
  | "sheet_not_matched"
  | "scope_or_metric_still_ambiguous"
  | "evidence_ready"
  | "evidence_insufficient"
  | "computed_result_ready"
  | "comparison_or_scope_invalid"
  | "verification_passed"
  | "unresolved_ambiguity"
  | "missing_or_inconsistent_provenance"
  | "route_or_template_wrong"
  | "turn_completed"
  | "failed";

/** A single state transition rule. */
export interface StateTransition {
  from: AgentMainState;
  to: AgentMainState;
  when: TransitionCondition;
}

/** Result of attempting a state transition. */
export interface TransitionResult {
  /** Whether the transition was valid */
  valid: boolean;
  /** The new state (same as old if invalid) */
  newState: AgentMainState;
  /** Error message if the transition was invalid */
  error?: string;
}

/** Callback type for state change notifications. */
export type OnStateChange = (
  oldState: AgentMainState,
  newState: AgentMainState,
  condition: TransitionCondition,
  turn: TurnState,
) => void;

// ---------------------------------------------------------------------------
// Compaction snapshot types
// ---------------------------------------------------------------------------

/** Summary of a single evidence entry, kept after compaction. */
export interface EvidenceSummary {
  evidenceId: string;
  filePath: string;
  sheetName: string;
  cellOrRange: string;
  displayValue: string;
  periodSlot?: string;
  metricKey?: string;
  entityId?: string;
}

/**
 * TurnCompactionSnapshot: the structured minimum that survives compaction.
 * When a long conversation triggers context compression, this snapshot preserves
 * the critical structured state needed for the runtime to continue executing
 * without recomputing the entire turn from raw user text.
 */
export interface TurnCompactionSnapshot {
  /** The turn being compacted */
  turnId: string;
  /** Current agent state at compaction time */
  state: AgentMainState;

  /** Core normalized query slots */
  normalizedQuery?: {
    entityText?: string;
    periodText?: string;
    periodSlot?: string;
    comparisonSlot?: string;
    metricText?: string;
    intent?: TurnIntent;
  };

  /** Current confirmation flags */
  confirmations: {
    entityConfirmed: boolean;
    periodConfirmed: boolean;
    metricConfirmed: boolean;
    scopeConfirmed: boolean;
  };

  /** Only blocking ambiguities are preserved */
  blockingAmbiguities?: Array<{
    type: "period" | "entity" | "metric" | "scope";
    message: string;
  }>;

  /** Active clarification question, if any */
  clarification?: {
    pendingSlot?: "period" | "entity" | "metric" | "scope";
    question?: string;
  };

  /** Selected route (best candidate only) */
  selectedRoute?: {
    workbookId: string;
    sheetId?: string;
    templateVersion?: string;
  };

  /** Selected structure anchors */
  selectedStructure?: {
    periodColumn?: string;
    metricRow?: string;
    entityAnchor?: string;
    cell?: string;
  };

  /** Evidence summaries (not full evidence entries) */
  evidenceSummaries?: EvidenceSummary[];

  /** Computed result summary */
  computedResult?: {
    operation: string;
    rawValue?: string | number;
    displayValue: string;
    formulaText: string;
    inputEvidenceIds: string[];
  };

  /** Verification status at compaction time */
  verificationStatus?: {
    passed: boolean;
    lastErrors?: string[];
  };

  /** Runtime metadata summary */
  runtimeMeta?: {
    retryCount: number;
  };
}

/** The full compaction output: structured snapshot + human-readable summary. */
export interface CompactionOutput {
  /** The structured snapshot for runtime consumption */
  snapshot: TurnCompactionSnapshot;
  /** A compact human-readable summary derived from the snapshot */
  summary: string;
}
