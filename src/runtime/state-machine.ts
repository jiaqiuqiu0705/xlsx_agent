/**
 * State machine for the report QA agent pipeline.
 *
 * Implements a strict state machine that enforces the ordered pipeline:
 *   WAIT_USER → NORMALIZE_QUERY → ROUTE_CANDIDATES → CHECK_AMBIGUITY →
 *   (WAIT_CLARIFICATION → NORMALIZE_QUERY)* → LOCATE_STRUCTURE →
 *   READ_EVIDENCE → COMPUTE_RESULT → VERIFY_RESULT → FINAL_ANSWER → WAIT_USER
 *
 * Only transitions defined in the ALLOWED_TRANSITIONS table are valid.
 * This prevents skipping phases and ensures every answer goes through
 * the full verification pipeline.
 */

import type {
  AgentMainState,
  TurnState,
  SessionState,
  StateTransition,
  TransitionCondition,
  TransitionResult,
  OnStateChange,
  NormalizedQuery,
  TurnAmbiguity,
  TurnClarification,
  TurnRouteResult,
  StructureLocation,
  TurnEvidence,
  TurnComputedResult,
  TurnVerification,
  TurnAnswer,
} from "./types.js";

// ---------------------------------------------------------------------------
// Allowed transitions (V1)
// ---------------------------------------------------------------------------

const ALLOWED_TRANSITIONS: StateTransition[] = [
  { from: "WAIT_USER", to: "NORMALIZE_QUERY", when: "received_user_input" },
  { from: "NORMALIZE_QUERY", to: "ROUTE_CANDIDATES", when: "normalized_query_ready" },
  { from: "ROUTE_CANDIDATES", to: "CHECK_AMBIGUITY", when: "route_result_ready" },
  { from: "CHECK_AMBIGUITY", to: "WAIT_CLARIFICATION", when: "has_blocking_ambiguity" },
  { from: "CHECK_AMBIGUITY", to: "LOCATE_STRUCTURE", when: "no_blocking_ambiguity" },
  { from: "WAIT_CLARIFICATION", to: "NORMALIZE_QUERY", when: "clarification_answer_received" },
  { from: "LOCATE_STRUCTURE", to: "READ_EVIDENCE", when: "structure_confident_enough" },
  { from: "LOCATE_STRUCTURE", to: "ROUTE_CANDIDATES", when: "sheet_not_matched" },
  { from: "LOCATE_STRUCTURE", to: "WAIT_CLARIFICATION", when: "scope_or_metric_still_ambiguous" },
  { from: "READ_EVIDENCE", to: "COMPUTE_RESULT", when: "evidence_ready" },
  { from: "READ_EVIDENCE", to: "LOCATE_STRUCTURE", when: "evidence_insufficient" },
  { from: "COMPUTE_RESULT", to: "VERIFY_RESULT", when: "computed_result_ready" },
  { from: "COMPUTE_RESULT", to: "WAIT_CLARIFICATION", when: "comparison_or_scope_invalid" },
  { from: "VERIFY_RESULT", to: "FINAL_ANSWER", when: "verification_passed" },
  { from: "VERIFY_RESULT", to: "WAIT_CLARIFICATION", when: "unresolved_ambiguity" },
  { from: "VERIFY_RESULT", to: "LOCATE_STRUCTURE", when: "missing_or_inconsistent_provenance" },
  { from: "VERIFY_RESULT", to: "ROUTE_CANDIDATES", when: "route_or_template_wrong" },
  { from: "FINAL_ANSWER", to: "WAIT_USER", when: "turn_completed" },
  // Any state can transition to FAILED
  { from: "WAIT_USER", to: "FAILED", when: "failed" },
  { from: "NORMALIZE_QUERY", to: "FAILED", when: "failed" },
  { from: "ROUTE_CANDIDATES", to: "FAILED", when: "failed" },
  { from: "CHECK_AMBIGUITY", to: "FAILED", when: "failed" },
  { from: "WAIT_CLARIFICATION", to: "FAILED", when: "failed" },
  { from: "LOCATE_STRUCTURE", to: "FAILED", when: "failed" },
  { from: "READ_EVIDENCE", to: "FAILED", when: "failed" },
  { from: "COMPUTE_RESULT", to: "FAILED", when: "failed" },
  { from: "VERIFY_RESULT", to: "FAILED", when: "failed" },
  { from: "FINAL_ANSWER", to: "FAILED", when: "failed" },
];

// Build a lookup: from -> condition -> to
const transitionLookup = new Map<string, Map<string, AgentMainState>>();
for (const t of ALLOWED_TRANSITIONS) {
  let conditionMap = transitionLookup.get(t.from);
  if (!conditionMap) {
    conditionMap = new Map();
    transitionLookup.set(t.from, conditionMap);
  }
  conditionMap.set(t.when, t.to);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function generateId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// ---------------------------------------------------------------------------
// State machine class
// ---------------------------------------------------------------------------

export class ReportStateMachine {
  private turn: TurnState;
  private session: SessionState;
  private onStateChange?: OnStateChange;

  constructor(session?: Partial<SessionState>, onStateChange?: OnStateChange) {
    this.onStateChange = onStateChange;
    this.session = {
      sessionId: session?.sessionId ?? generateId(),
      confirmedContext: {
        ...session?.confirmedContext,
      },
      businessRules: {
        year13MeansAnnual: true,
        yoyMustCompareSameSlot: true,
        noAutoRollupBeforeBusinessConfirmation: true,
      },
      lastResolvedTurn: session?.lastResolvedTurn,
    };
    this.turn = this.createInitialTurn();
  }

  // -------------------------------------------------------------------------
  // Public accessors
  // -------------------------------------------------------------------------

  /** Get the current turn state (read-only copy). */
  getTurnState(): Readonly<TurnState> {
    return this.turn;
  }

  /** Get the current session state (read-only copy). */
  getSessionState(): Readonly<SessionState> {
    return this.session;
  }

  /** Get the current agent state. */
  getCurrentState(): AgentMainState {
    return this.turn.state;
  }

  // -------------------------------------------------------------------------
  // State machine transitions
  // -------------------------------------------------------------------------

  /**
   * Attempt a state transition. Returns the result indicating success/failure.
   * On success, the turn state is updated and the onStateChange callback is invoked.
   */
  transition(condition: TransitionCondition): TransitionResult {
    const currentState = this.turn.state;
    const conditionMap = transitionLookup.get(currentState);

    if (!conditionMap) {
      return {
        valid: false,
        newState: currentState,
        error: `No transitions defined from state "${currentState}"`,
      };
    }

    const targetState = conditionMap.get(condition);
    if (!targetState) {
      return {
        valid: false,
        newState: currentState,
        error: `Transition "${condition}" not allowed from state "${currentState}"`,
      };
    }

    const oldState = this.turn.state;
    this.turn = { ...this.turn, state: targetState };

    if (this.onStateChange) {
      this.onStateChange(oldState, targetState, condition, this.turn);
    }

    return { valid: true, newState: targetState };
  }

  // -------------------------------------------------------------------------
  // High-level pipeline operations
  // -------------------------------------------------------------------------

  /**
   * Start a new turn from WAIT_USER with a user question.
   * Transitions to NORMALIZE_QUERY.
   */
  startTurn(rawQuestion: string): TransitionResult {
    if (this.turn.state !== "WAIT_USER") {
      return {
        valid: false,
        newState: this.turn.state,
        error: `Cannot start turn from state "${this.turn.state}", must be in WAIT_USER`,
      };
    }

    this.turn = this.createInitialTurn();
    this.turn.userInput = {
      rawQuestion,
      timestamp: new Date().toISOString(),
    };

    return this.transition("received_user_input");
  }

  /**
   * Set the normalized query and transition to ROUTE_CANDIDATES.
   */
  setNormalizedQuery(query: NormalizedQuery): TransitionResult {
    if (this.turn.state !== "NORMALIZE_QUERY") {
      return {
        valid: false,
        newState: this.turn.state,
        error: `Cannot set normalized query from state "${this.turn.state}"`,
      };
    }

    this.turn = { ...this.turn, normalizedQuery: query };

    return this.transition("normalized_query_ready");
  }

  /**
   * Set route results and transition to CHECK_AMBIGUITY.
   */
  setRouteResult(result: TurnRouteResult): TransitionResult {
    if (this.turn.state !== "ROUTE_CANDIDATES") {
      return {
        valid: false,
        newState: this.turn.state,
        error: `Cannot set route result from state "${this.turn.state}"`,
      };
    }

    this.turn = { ...this.turn, routeResult: result };

    return this.transition("route_result_ready");
  }

  /**
   * Check for ambiguities and transition accordingly.
   * If there are blocking ambiguities, transitions to WAIT_CLARIFICATION.
   * Otherwise transitions to LOCATE_STRUCTURE.
   */
  checkAmbiguities(ambiguities: TurnAmbiguity[]): TransitionResult {
    if (this.turn.state !== "CHECK_AMBIGUITY") {
      return {
        valid: false,
        newState: this.turn.state,
        error: `Cannot check ambiguities from state "${this.turn.state}"`,
      };
    }

    this.turn = { ...this.turn, ambiguities };

    const hasBlocking = ambiguities.some((a) => a.blocking);
    if (hasBlocking) {
      // Create clarification for the first blocking ambiguity
      const blocking = ambiguities.find((a) => a.blocking)!;
      this.turn = {
        ...this.turn,
        clarification: {
          pendingSlot: blocking.type === "period" ? "period"
            : blocking.type === "entity" ? "entity"
            : blocking.type === "metric" ? "metric"
            : "scope",
          question: blocking.message,
          asked: false,
        },
      };
      return this.transition("has_blocking_ambiguity");
    }

    return this.transition("no_blocking_ambiguity");
  }

  /**
   * Provide clarification answer and transition back to NORMALIZE_QUERY.
   */
  answerClarification(answer: string): TransitionResult {
    if (this.turn.state !== "WAIT_CLARIFICATION") {
      return {
        valid: false,
        newState: this.turn.state,
        error: `Cannot answer clarification from state "${this.turn.state}"`,
      };
    }

    if (this.turn.clarification) {
      this.turn = {
        ...this.turn,
        clarification: {
          ...this.turn.clarification,
          answer,
          asked: true,
        },
      };
    }

    return this.transition("clarification_answer_received");
  }

  /**
   * Set structure location and transition to READ_EVIDENCE.
   */
  setStructureLocation(location: StructureLocation): TransitionResult {
    if (this.turn.state !== "LOCATE_STRUCTURE") {
      return {
        valid: false,
        newState: this.turn.state,
        error: `Cannot set structure location from state "${this.turn.state}"`,
      };
    }

    this.turn = { ...this.turn, structureLocation: location };

    return this.transition("structure_confident_enough");
  }

  /**
   * Fall back to ROUTE_CANDIDATES from LOCATE_STRUCTURE (sheet not matched).
   */
  fallbackToRoute(): TransitionResult {
    if (this.turn.state !== "LOCATE_STRUCTURE") {
      return {
        valid: false,
        newState: this.turn.state,
        error: `Cannot fallback to route from state "${this.turn.state}"`,
      };
    }

    // Increment retry count
    this.turn = {
      ...this.turn,
      runtimeMeta: {
        ...this.turn.runtimeMeta,
        retryCount: this.turn.runtimeMeta.retryCount + 1,
      },
    };

    if (this.turn.runtimeMeta.retryCount > this.turn.runtimeMeta.maxAutoRetry) {
      return this.transition("failed");
    }

    return this.transition("sheet_not_matched");
  }

  /**
   * Fall back to WAIT_CLARIFICATION from LOCATE_STRUCTURE (scope/metric ambiguous).
   */
  fallbackToClarificationFromLocate(ambiguity: TurnAmbiguity): TransitionResult {
    if (this.turn.state !== "LOCATE_STRUCTURE") {
      return {
        valid: false,
        newState: this.turn.state,
        error: `Cannot fallback to clarification from state "${this.turn.state}"`,
      };
    }

    this.turn = {
      ...this.turn,
      ambiguities: [...this.turn.ambiguities, ambiguity],
      clarification: {
        pendingSlot: ambiguity.type === "period" ? "period"
          : ambiguity.type === "entity" ? "entity"
          : ambiguity.type === "metric" ? "metric"
          : "scope",
        question: ambiguity.message,
        asked: false,
      },
    };

    return this.transition("scope_or_metric_still_ambiguous");
  }

  /**
   * Set evidences and transition to COMPUTE_RESULT.
   */
  setEvidences(evidences: TurnEvidence[]): TransitionResult {
    if (this.turn.state !== "READ_EVIDENCE") {
      return {
        valid: false,
        newState: this.turn.state,
        error: `Cannot set evidences from state "${this.turn.state}"`,
      };
    }

    this.turn = { ...this.turn, evidences };

    return this.transition("evidence_ready");
  }

  /**
   * Fall back to LOCATE_STRUCTURE from READ_EVIDENCE (evidence insufficient).
   */
  fallbackToLocate(): TransitionResult {
    if (this.turn.state !== "READ_EVIDENCE") {
      return {
        valid: false,
        newState: this.turn.state,
        error: `Cannot fallback to locate from state "${this.turn.state}"`,
      };
    }

    this.turn = {
      ...this.turn,
      runtimeMeta: {
        ...this.turn.runtimeMeta,
        retryCount: this.turn.runtimeMeta.retryCount + 1,
      },
    };

    if (this.turn.runtimeMeta.retryCount > this.turn.runtimeMeta.maxAutoRetry) {
      return this.transition("failed");
    }

    return this.transition("evidence_insufficient");
  }

  /**
   * Set computed result and transition to VERIFY_RESULT.
   */
  setComputedResult(result: TurnComputedResult): TransitionResult {
    if (this.turn.state !== "COMPUTE_RESULT") {
      return {
        valid: false,
        newState: this.turn.state,
        error: `Cannot set computed result from state "${this.turn.state}"`,
      };
    }

    this.turn = { ...this.turn, computedResult: result };

    return this.transition("computed_result_ready");
  }

  /**
   * Fall back to WAIT_CLARIFICATION from COMPUTE_RESULT (comparison/scope invalid).
   */
  fallbackToClarificationFromCompute(message: string): TransitionResult {
    if (this.turn.state !== "COMPUTE_RESULT") {
      return {
        valid: false,
        newState: this.turn.state,
        error: `Cannot fallback to clarification from state "${this.turn.state}"`,
      };
    }

    this.turn = {
      ...this.turn,
      clarification: {
        pendingSlot: "period",
        question: message,
        asked: false,
      },
    };

    return this.transition("comparison_or_scope_invalid");
  }

  /**
   * Set verification result and transition accordingly.
   * If passed → FINAL_ANSWER.
   * If missing provenance → LOCATE_STRUCTURE.
   * If route/template wrong → ROUTE_CANDIDATES.
   * Otherwise → WAIT_CLARIFICATION.
   */
  setVerification(verification: TurnVerification): TransitionResult {
    if (this.turn.state !== "VERIFY_RESULT") {
      return {
        valid: false,
        newState: this.turn.state,
        error: `Cannot set verification from state "${this.turn.state}"`,
      };
    }

    this.turn = { ...this.turn, verification };

    if (verification.passed) {
      return this.transition("verification_passed");
    }

    // Determine fallback direction based on error codes
    if (verification.errors.includes("missing_provenance") ||
        verification.errors.includes("insufficient_evidence")) {
      this.turn = {
        ...this.turn,
        runtimeMeta: {
          ...this.turn.runtimeMeta,
          retryCount: this.turn.runtimeMeta.retryCount + 1,
        },
      };
      if (this.turn.runtimeMeta.retryCount > this.turn.runtimeMeta.maxAutoRetry) {
        return this.transition("failed");
      }
      return this.transition("missing_or_inconsistent_provenance");
    }

    if (verification.errors.includes("route_not_confident")) {
      return this.transition("route_or_template_wrong");
    }

    return this.transition("unresolved_ambiguity");
  }

  /**
   * Set the final answer and transition to WAIT_USER.
   * Also updates the session state with the resolved turn context.
   */
  setFinalAnswer(answer: TurnAnswer): TransitionResult {
    if (this.turn.state !== "FINAL_ANSWER") {
      return {
        valid: false,
        newState: this.turn.state,
        error: `Cannot set final answer from state "${this.turn.state}"`,
      };
    }

    this.turn = { ...this.turn, answer };

    // Update session with resolved turn context
    const resolved: SessionState["lastResolvedTurn"] = {};
    if (this.turn.normalizedQuery?.entityText) {
      resolved.entityId = this.turn.structureLocation?.entityAnchor?.entityId;
    }
    if (this.turn.normalizedQuery?.periodSlot) {
      resolved.periodSlot = this.turn.normalizedQuery.periodSlot;
    }
    if (this.turn.normalizedQuery?.metricText) {
      resolved.metricKey = this.turn.structureLocation?.metricAnchor?.metricKey;
    }
    if (this.turn.routeResult?.workbookCandidates[0]) {
      resolved.workbookId = this.turn.routeResult.workbookCandidates[0].workbookId;
    }
    if (this.turn.structureLocation) {
      resolved.sheetId = this.turn.structureLocation.sheetId;
      resolved.templateVersion = this.turn.routeResult?.workbookCandidates[0]?.templateVersion;
    }

    this.session = {
      ...this.session,
      lastResolvedTurn: resolved,
    };

    return this.transition("turn_completed");
  }

  /**
   * Transition to FAILED state from any state.
   */
  fail(): TransitionResult {
    return this.transition("failed");
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  private createInitialTurn(): TurnState {
    return {
      turnId: generateId(),
      state: "WAIT_USER",
      userInput: {
        rawQuestion: "",
        timestamp: new Date().toISOString(),
      },
      confirmations: {
        entityConfirmed: false,
        periodConfirmed: false,
        metricConfirmed: false,
        scopeConfirmed: false,
      },
      ambiguities: [],
      runtimeMeta: {
        retryCount: 0,
        maxAutoRetry: 3,
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Pure functions for stateless usage
// ---------------------------------------------------------------------------

/**
 * Get the list of valid transitions from a given state.
 */
export function getValidTransitions(state: AgentMainState): StateTransition[] {
  return ALLOWED_TRANSITIONS.filter((t) => t.from === state);
}

/**
 * Check if a specific transition is valid.
 */
export function isValidTransition(
  from: AgentMainState,
  when: TransitionCondition,
): boolean {
  const conditionMap = transitionLookup.get(from);
  if (!conditionMap) return false;
  return conditionMap.has(when);
}

/**
 * Get the target state for a given transition, or null if invalid.
 */
export function getTransitionTarget(
  from: AgentMainState,
  when: TransitionCondition,
): AgentMainState | null {
  const conditionMap = transitionLookup.get(from);
  if (!conditionMap) return null;
  return conditionMap.get(when) ?? null;
}

/**
 * Run a single question through the full pipeline using provided tool callbacks.
 * This is the main entry point for processing a question.
 */
export async function runPipeline(
  machine: ReportStateMachine,
  tools: {
    normalize: (rawQuestion: string, context: SessionState["confirmedContext"]) => NormalizedQuery;
    route: (query: NormalizedQuery) => TurnRouteResult;
    resolveAmbiguities: (ambiguities: TurnAmbiguity[]) => TurnAmbiguity[];
    locateStructure: (route: TurnRouteResult, query: NormalizedQuery) => StructureLocation;
    readEvidence: (location: StructureLocation, query: NormalizedQuery) => TurnEvidence[];
    compute: (evidences: TurnEvidence[], query: NormalizedQuery) => TurnComputedResult;
    verify: (
      computed: TurnComputedResult,
      evidences: TurnEvidence[],
      query: NormalizedQuery,
      location: StructureLocation,
    ) => TurnVerification;
    formatAnswer: (
      computed: TurnComputedResult,
      evidences: TurnEvidence[],
      verification: TurnVerification,
      query: NormalizedQuery,
    ) => TurnAnswer;
  },
): Promise<{
  turn: TurnState;
  session: SessionState;
  clarificationNeeded: boolean;
}> {
  const rawQuestion = machine.getTurnState().userInput.rawQuestion;

  // NORMALIZE_QUERY
  const normalized = tools.normalize(rawQuestion, machine.getSessionState().confirmedContext);
  let result = machine.setNormalizedQuery(normalized);
  if (!result.valid) {
    machine.fail();
    return {
      turn: machine.getTurnState(),
      session: machine.getSessionState(),
      clarificationNeeded: false,
    };
  }

  // ROUTE_CANDIDATES
  const routeResult = tools.route(normalized);
  result = machine.setRouteResult(routeResult);
  if (!result.valid) {
    machine.fail();
    return {
      turn: machine.getTurnState(),
      session: machine.getSessionState(),
      clarificationNeeded: false,
    };
  }

  // CHECK_AMBIGUITY
  const resolvedAmbiguities = tools.resolveAmbiguities(
    routeResult.workbookCandidates.flatMap(() => []),
  );
  // Get the route result's ambiguities from the router
  // We pass them through resolveAmbiguities to let the caller decide
  const query = normalized;
  const allAmbiguities = machine.getTurnState().ambiguities;
  const ambiguitiesToCheck = resolvedAmbiguities.length > 0
    ? resolvedAmbiguities
    : allAmbiguities;
  result = machine.checkAmbiguities(ambiguitiesToCheck);
  if (!result.valid) {
    machine.fail();
    return {
      turn: machine.getTurnState(),
      session: machine.getSessionState(),
      clarificationNeeded: false,
    };
  }

  // If we're in WAIT_CLARIFICATION, return early - caller must handle clarification
  if (machine.getCurrentState() === "WAIT_CLARIFICATION") {
    return {
      turn: machine.getTurnState(),
      session: machine.getSessionState(),
      clarificationNeeded: true,
    };
  }

  // LOCATE_STRUCTURE
  const location = tools.locateStructure(routeResult, query);
  result = machine.setStructureLocation(location);
  if (!result.valid) {
    machine.fail();
    return {
      turn: machine.getTurnState(),
      session: machine.getSessionState(),
      clarificationNeeded: false,
    };
  }

  // READ_EVIDENCE
  const evidences = tools.readEvidence(location, query);
  result = machine.setEvidences(evidences);
  if (!result.valid) {
    machine.fail();
    return {
      turn: machine.getTurnState(),
      session: machine.getSessionState(),
      clarificationNeeded: false,
    };
  }

  // COMPUTE_RESULT
  const computed = tools.compute(evidences, query);
  result = machine.setComputedResult(computed);
  if (!result.valid) {
    machine.fail();
    return {
      turn: machine.getTurnState(),
      session: machine.getSessionState(),
      clarificationNeeded: false,
    };
  }

  // VERIFY_RESULT
  const verification = tools.verify(computed, evidences, query, location);
  result = machine.setVerification(verification);
  if (!result.valid) {
    machine.fail();
    return {
      turn: machine.getTurnState(),
      session: machine.getSessionState(),
      clarificationNeeded: false,
    };
  }

  // If verification failed and we were redirected, return early
  if (machine.getCurrentState() !== "FINAL_ANSWER") {
    return {
      turn: machine.getTurnState(),
      session: machine.getSessionState(),
      clarificationNeeded: machine.getCurrentState() === "WAIT_CLARIFICATION",
    };
  }

  // FINAL_ANSWER
  const answer = tools.formatAnswer(computed, evidences, verification, query);
  result = machine.setFinalAnswer(answer);
  if (!result.valid) {
    machine.fail();
    return {
      turn: machine.getTurnState(),
      session: machine.getSessionState(),
      clarificationNeeded: false,
    };
  }

  return {
    turn: machine.getTurnState(),
    session: machine.getSessionState(),
    clarificationNeeded: false,
  };
}
