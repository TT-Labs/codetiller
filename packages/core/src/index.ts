/**
 * What the CLI and the API server build on. Everything else in this package is internal: import
 * it by path from inside the package, and add it here when another package needs it.
 */
export {
  type Config,
  configHash,
  HARNESSES,
  type Harness,
  loadConfig,
} from './config/config.js'
export { estimateTokens } from './context/context.js'
export { generateSkill } from './context/generate.js'
export { loadSkill } from './context/skills.js'
export { runBenchmark } from './evals/benchmark.js'
export {
  type AuditRun,
  auditTask,
  loadLabels,
  sourceFiles,
} from './evals/dataset/audit.js'
export { inferFailToPass } from './evals/dataset/infer.js'
export {
  type Draft,
  mineCandidates,
} from './evals/dataset/mine.js'
export {
  loadSplit,
  splitTasks,
} from './evals/dataset/split.js'
export {
  loadTask,
  type Task,
} from './evals/dataset/task.js'
export { validateTask } from './evals/dataset/validate.js'
export { collectEvidence } from './evals/improve/collect.js'
export {
  IMPROVE_MODEL,
  Improver,
  leakWarnings,
  sanitizeSkill,
} from './evals/improve/improve.js'
export {
  humanMessages,
  MessageAnalyst,
  renderMessageAnalysis,
  sanitizeProposals,
} from './evals/improve/messages.js'
export { compareRuns, compareSolvable } from './evals/report/compare.js'
export {
  gateVerdict,
  renderEvidence,
} from './evals/report/evidence.js'
export { loadRunRows } from './evals/report/metrics.js'
export {
  detectableDelta,
  noiseSummary,
  repeatsFor,
  taskNoise,
} from './evals/report/noise.js'
export { runTask } from './evals/run.js'
export {
  analyze,
  loadAnalyzedTasks,
  renderAnalysis,
} from './factory/analyze.js'
export { type ApproachSettings, approachNext, approachSetting } from './factory/approach.js'
export { maxConcurrentSetting, repoMapSetting } from './factory/deps.js'
export { createFactory, type Factory } from './factory/factory.js'
export { type ProofStatus, proofStatusLines } from './factory/fix-round.js'
export { type FollowupSettings, followupSetting } from './factory/followup.js'
export {
  type CacheTtlEstimate,
  cacheTiming,
  expectedReplayCost,
  type FollowupFilter,
  type FollowupRound,
  followupSummary,
  type RoundResult,
  renderCacheTiming,
  renderFollowupSummary,
  roundCost,
  roundLine,
} from './factory/followup-replay.js'
export { GitHubForge } from './factory/forge.js'
export {
  GitHubAppAuth,
  GitHubAppSetupError,
  type GitHubAuth,
  readAppKey,
  tokenAuth,
} from './factory/github-auth.js'
export { manifestLimitsLine } from './factory/manifest.js'
export { WORK_STATES } from './factory/model.js'
export {
  type ModelLimitsByModel,
  modelLimitsSetting,
} from './factory/model-limits.js'
export { type ModelsByHarness, modelsByHarness } from './factory/models.js'
export { type NamingSettings, namingSettings } from './factory/naming.js'
export {
  type Onboarding,
  onboardingOk,
  sandboxYaml,
} from './factory/onboard.js'
export { type QueueSetting, queueSetting } from './factory/overlap.js'
export {
  describeSizeLimits,
  type PreflightLimits,
  PreflightLimitsSchema,
} from './factory/preflight.js'
export { backoffSeconds } from './factory/rate-limit.js'
export { onboardedRepos } from './factory/registry.js'
export {
  expectedCost,
  type RereadCandidate,
  type RereadResult,
  type RereadSpend,
  renderRereadSummary,
  rereadLine,
  rereadSummary,
} from './factory/reread.js'
export {
  CLASSIFY_MODES,
  type Classify,
  proofLines,
  REVIEW_LEVELS,
  type ReviewLevel,
  type ReviewSettings,
  reviewSettings,
} from './factory/review.js'
export {
  pendingRepoWarning,
  type RepoSettings,
  repoSettings,
  unknownRepos,
} from './factory/security.js'
// the parts of `TaskView` are named by the inferred types of the API routes
export {
  type TaskApproach,
  type TaskAttempt,
  type TaskCi,
  type TaskEventKind,
  type TaskHold,
  type TaskItem,
  type TaskLoop,
  type TaskModel,
  type TaskOrder,
  type TaskParked,
  type TaskPr,
  type TaskPreflight,
  type TaskPrState,
  type TaskReading,
  type TaskRun,
  type TaskVerification,
  taskItem,
} from './factory/task-view.js'
export {
  GitHubIssues,
  type Project,
  ProjectSchema,
} from './factory/tracker.js'
export { factoryVersion } from './factory/version.js'
export { auditSandbox } from './ops/audit.js'
export {
  doctor,
  doctorOk,
  freeBytesOf,
  olderImages,
  renderDoctor,
} from './ops/doctor.js'
export {
  MCP_HEADER,
  MCP_MARK,
  type McpCreateTask,
  type McpSettings,
  type McpTool,
  McpWrites,
  mcpSettings,
  mcpWriteAllowed,
} from './ops/mcp-settings.js'
export { askThroughGateway, askWithKey, localModelsThroughGateway } from './ops/model-key.js'
export {
  identityOf,
  type ProxyAuth,
  proxyAuthSetting,
  proxyHeaderAudit,
  trustedPeer,
} from './ops/proxy-auth.js'
export { judgeRedteam, type RedteamResult, redteamRegistry, redteamSandbox } from './ops/redteam.js'
export { redteamHost } from './ops/redteam-host.js'
export { RepoProfileSchema } from './profile/profile.js'
export { containerGbSetting, gbQuantity, workspaceGbSetting } from './sandbox/disk.js'
export {
  DockerGateway,
  type ModelGateway,
  modelAccess,
  ServiceGateway,
} from './sandbox/gateway.js'
export { DEFAULT_IMAGE, LOCAL_IMAGE } from './sandbox/image.js'
export {
  InClusterApi,
  inClusterNamespace,
  KubernetesSandbox,
} from './sandbox/kubernetes.js'
export {
  isLocalModel,
  type LocalModels,
  localModelsSetting,
  NO_MODEL,
} from './sandbox/local-models.js'
export { type ModelApi, modelApi } from './sandbox/model-api.js'
export { removeOwnNetworksAtExit } from './sandbox/network.js'
export {
  PRICES,
  type Prices,
  PricesSchema,
} from './sandbox/prices.js'
export {
  DockerRegistryProxy,
  REGISTRY_ADMIN_FIX,
  registryAdminSecret,
  ServiceRegistryProxy,
} from './sandbox/registry.js'
export {
  claimVolumes,
  REAP_EVERY_MS,
  reapRunVolumes,
  recordRunVolumeUse,
  runVolumeDaysSetting,
  type VolumeHost,
} from './sandbox/run-volumes.js'
export {
  DockerSandbox,
  type Sandbox,
  type WorkerSandbox,
} from './sandbox/sandbox.js'
export {
  type BenchmarkRecord,
  type RunRecord,
  Store,
} from './store/store.js'
export { missingCommands } from './transcript/missing.js'
export { parseTranscript } from './transcript/transcript.js'
export { UserError } from './util/errors.js'
export {
  GitWorkspaces,
  git,
  patchFiles,
} from './workspace/git.js'
