export { readMany, readHash, computeHash, computeLineHash } from "./read";
export type { ReadResult, ReadHashResult } from "./read";
export { grepMany, symbolLookupMany } from "./grep";
export type { GrepResult, GrepManyResult, SymbolLookupResult } from "./grep";
export { search, parseZgMarkdown, matchesSource, DEFAULT_SOURCE_GLOBS } from "./search";
export type { SearchResult, SearchHit, ZgSearchResult, GrepSearchResult, SearchOptions } from "./search";
export { replaceHash } from "./hash-edit";
export type { ReplaceHashResult, ReplaceHashOptions } from "./hash-edit";
export {
  computeLineMetrics,
  describeLineMetrics,
  computeChangedLinesScore,
} from "./line-metrics";
export type { LineMetrics, LineComparer } from "./line-metrics";
export {
  findSymbols,
  findSymbolsDetailed,
  MAX_AST_DEPTH,
  renameSymbol,
  replaceBody,
  addImport,
  removeImport,
  insertBeforeSymbol,
  insertAfterSymbol,
  insertParameter,
  insertCallArg,
  detectLanguage,
  isLanguageSupported,
  supportedLanguages,
  astCapabilities,
  parseSource,
  firstParseError,
  setAllowParseErrors,
  getAllowParseErrors,
  probeParsers,
  AST_LANGUAGES,
} from "./ast-edit";
export type { ParseIssue, ParserProbe } from "./ast-edit";
export type { ASTEditResult, SymbolInfo, LanguageCapability } from "./ast-edit";
export { detectModuleSystem, nearestPackageType } from "./module-system";
export type { ModuleSystem, ModuleSystemSignal, ModuleSystemVerdict } from "./module-system";
export { verifyChanges, recordVerifyBaseline } from "./verify";
export type { VerifyResult, VerifyOptions, ToolRun, RecordBaselineResult } from "./verify";
export { buildTestInvocation, parseFailures } from "./verify-scope";
export type { TestInvocation } from "./verify-scope";
export { compareToBaseline, currentCommit, readBaseline, writeBaseline, scopeSignature } from "./verify-baseline";
export type { Baseline, BaselineReport, BaselineSource } from "./verify-baseline";
export {
  recordEvent,
  readEvents,
  lastReadSkipped,
  TelemetryReadError,
  clearEvents,
  summary,
  health,
  healthTrend,
  ErrorCode,
  listSessions,
  exportEvents,
  pruneEvents,
  prunePayloads,
  diskUsage,
  DISK_WARN_BYTES,
  configureTelemetry,
  enableTelemetry,
  resolveTelemetryEnabled,
  getSessionId,
  newSession,
  setSessionId,
  MAX_FILE_SIZE,
  MAX_ROTATED_FILES,
  RETENTION_DAYS,
  MAX_RECORD_BYTES,
} from "./telemetry";
export type { TelemetryEvent, HealthReport, HealthTrend, SessionSummary } from "./telemetry";
export { generateUnifiedDiff, toPreview, parsePatch, applyPatchToSource, applyPatch } from "./diff-engine";
export type { Hunk, PatchResult } from "./diff-engine";
export { chooseRoute, routeEdit } from "./router";
export type { EditRoute, RouterResult, RouteExplanation } from "./router";
export { editMany, editManySerial } from "./batch-edit";
export type { BatchParams, BatchResult, BatchSummary, BatchEditOptions } from "./batch-edit";
export {
  acquireLock,
  acquireSortedLocks,
  LOCK_TIMEOUT_MS,
  lockPathFor,
  LockAcquireError,
  pruneStaleLocks,
} from "./locking";
export { parseIntent, findSymbolDefinition, findReferences, generatePlan } from "./intent";
export type {
  IntentOperation,
  StructuredIntent,
  AddParameterIntent,
  RemoveParameterIntent,
  RenameExportedSymbolIntent,
  ReferenceLocation,
  SymbolDefinition,
  EditStep,
  EditPlan,
  UnresolvedItem,
} from "./intent";
export { executeIntent, executePlan } from "./plan-executor";
export type { StepResult, PlanResult, IntentResult } from "./plan-executor";
export { loadConfig, policyForce, setActiveConfigPath, setBootstrappedConfig } from "./config";
export type { HashPilotConfig, RoutePolicy, TelemetryConfig, ProvenanceConfig, SnapshotConfig, SearchConfig } from "./config";
export {
  recordSnapshot,
  readIndex,
  lastSnapshotIndexSkipped,
  listChangeSets,
  lastChangeSetId,
  undoChangeSet,
  pruneSnapshots,
  scheduleSnapshotPrune,
  cleanOrphanTempFiles,
  configureSnapshots,
  resetSnapshots,
  setCurrentChangeSet,
  getCurrentChangeSet,
  snapshotRoot,
  DEFAULT_RETENTION,
} from "./snapshot";
export type { SnapshotRecord, ChangeSetSummary, UndoResult, UndoFileResult, SnapshotRetention } from "./snapshot";
export { createChangeSet, buildProvenanceFields, provenanceQuery, changeSetQuery, formatProvenanceHuman, clearConfigCache } from "./provenance";
export type { ProvenanceInput, ProvenanceEntry, ChangeSetResult } from "./provenance";
export { doctor, detectInstallMode } from "./doctor";
export type { DoctorReport, DoctorCheck, InstallMode } from "./doctor";
export { escapeRegex, mapWithConcurrency, DEFAULT_CONCURRENCY } from "./utils";
export { parseRange } from "./cli-args";
export {
  assertWritable,
  assertAllWritable,
  safeWrite,
  atomicWrite,
  simulateCrashAfterTempWrite,
  findProjectRoot,
  configureWriteBoundary,
  resetWriteBoundary,
  PathDeniedError,
} from "./paths";
export type { AssertWritableOptions } from "./paths";
export { ExitCode, exitCodeFor, finish, usageError, setOutputFormat, getOutputFormat, resolveFormat, renderText } from "./exit-codes";
export type { OutputFormat } from "./format";
export { wrap, wrapResult, addWarning, takeWarnings, setCommand, currentCommandName, API_VERSION } from "./envelope";
export type { Envelope, EnvelopeError, EnvelopeWarning } from "./envelope";
export type { ResultLike } from "./exit-codes";
export type { RecoveryMode } from "./hash-edit";
export { UnsupportedIntentError } from "./intent";
export { redactSecrets, redactEvent, isSensitiveFile } from "./redact";
export { normalizePath, pathsEqual } from "./path-normalize";
export { decodeText, encodeText, readDecoded } from "./encoding";
export type { FileEncoding } from "./encoding";
export { resolveContent } from "./resolve-content";
export {
  configureOutput,
  resetOutput,
  resolveColor,
  resolveVerbosity,
  getVerbosity,
  isQuiet,
  isVerbose,
  colorEnabled,
  verboseLog,
  colorizeGlyphs,
} from "./output";
export type { Verbosity, OutputOptions } from "./output";
export {
  SKILL_AGENTS,
  skillTargetPath,
  parseSkillAgents,
  detectSkillAgents,
  loadSkillTemplate,
  installSkill,
} from "./skill-install";
export type {
  SkillAgent,
  SkillScope,
  SkillAction,
  SkillTarget,
  SkillInstallResult,
  SkillInstallOptions,
} from "./skill-install";
