export { bootstrapKb } from "./kb/index.js";
export {
  buildAliases,
  buildDatasets,
  enrichWorkbookMap,
  exploreWorkbookIndex,
  exploreSourceWorkbooks,
  mergeExplorationsToWorkbookMap,
  resolveKbArtifacts,
  resolveWorkbookMapPath,
  renderIndexMarkdown,
  runKbLint,
  writeWorkbookExploration,
  writeKnowledgeBaseDocs,
  curateWiki,
} from "./kb/index.js";
export type { BootstrapResult, WorkbookMap, TemplateRegistry, WikiCuratorResult } from "./kb/index.js";
export type {
  WorkbookExploration,
  SheetExploration,
  ToolTraceStep,
  ExploreSourceResult,
  ResolvedKbArtifacts,
  MergeExplorationResult,
  KbLintReport,
  LintResult,
} from "./kb/index.js";
export { normalizeQuery } from "./normalizer.js";
export { runQuestion } from "./entrypoint.js";
export { createReportAgent, loadKnowledgeBase } from "./agent-host.js";
export { createDeepSeekModel, resolveDeepSeekApiKey, resolveReportAgentRuntime } from "./llm-config.js";
export { createReportAgentTools } from "./agent-tools.js";
export type { PipelineResult, PipelineAnswer, PipelineClarification, PipelineTrace, ProvenanceRef } from "./entrypoint.js";
export { routeReportQuery } from "./runtime/router.js";
export { inspectSheetStructure } from "./runtime/inspector.js";
export { runInspectDebugScenario } from "./runtime/inspect-debug.js";
export { readSheetCells } from "./runtime/reader.js";
export { computeReportMetric } from "./runtime/computer.js";
export type {
  InspectDebugResult,
  InspectDebugTarget,
  InspectDebugInspection,
} from "./runtime/inspect-debug.js";
export {
  isYearOnlyPeriod,
  detectPeriodAmbiguity,
  detectEntityAmbiguity,
  checkBlockingAmbiguities,
  guardBeforeRead,
  guardBeforeCompute,
  verifyFinalAnswer,
  checkTurnAmbiguities,
  guardTurnBeforeRead,
  guardTurnBeforeCompute,
  verifyTurnFinalAnswer,
} from "./runtime/guards.js";
export type { GuardResult } from "./runtime/guards.js";
export {
  ReportStateMachine,
  runPipeline,
  getValidTransitions,
  isValidTransition,
  getTransitionTarget,
} from "./runtime/state-machine.js";
export {
  createCompactionSnapshot,
  restoreFromSnapshot,
  transformContext,
} from "./runtime/compaction.js";
export type {
  RouteQueryInput,
  RouteResult,
  WorkbookCandidate,
  SheetCandidate,
  AmbiguityDimension,
  AmbiguityType,
  AmbiguityLevel,
  PeriodKindHint,
  InspectSheetInput,
  InspectSheetResult,
  Anchor,
  IntersectionCandidate,
  StructureEvidence,
  ReadCellsInput,
  ReadCellsResult,
  EvidenceEntry,
  CellProvenance,
  MergedContext,
  ComputeMetricInput,
  ComputedResult,
  MetricOperation,
  GuardCheck,
  // State machine types
  AgentMainState,
  TurnIntent,
  ComparisonMode,
  VerificationErrorCode,
  TurnAmbiguity,
  TurnClarification,
  NormalizedQuery,
  TurnConfirmations,
  TurnRouteResult,
  StructureLocation,
  EvidenceProvenance,
  EvidenceValue,
  EvidenceSemantics,
  TurnEvidence,
  TurnComputedResult,
  TurnVerification,
  TurnAnswer,
  TurnRuntimeMeta,
  TurnState,
  SessionState,
  TransitionCondition,
  StateTransition,
  TransitionResult,
  OnStateChange,
  // Compaction types
  EvidenceSummary,
  TurnCompactionSnapshot,
  CompactionOutput,
} from "./runtime/types.js";
