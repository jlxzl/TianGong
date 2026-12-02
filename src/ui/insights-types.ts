/**
 * 天工（TianGong）上下文洞察、单会话剖析与编队视图共享 TypeScript 类型契约
 * 与 `src/core/insights-contract.mjs` 保持严格一一对应（零运行时依赖、零 emoji）
 */

export type InsightsRpcMethod =
  | 'insights.overview'
  | 'insights.session'
  | 'insights.stepDetail'
  | 'insights.fleet'
  | 'insights.previewFile';

export type InsightsRange = '1d' | '7d' | '30d';

export type InsightsSort = 'recent' | 'tokens' | 'context' | 'drops' | 'cost';

export type SessionTabId = 'chat' | 'context' | 'fleet';

export type TimelineGranularity = 'step' | 'turn';

export type TimelineMode = 'total' | 'delta';

export type FleetTabVisibility = 'always' | 'when-children' | 'hidden';

export type CacheDropCause =
  | 'prefix_rule_changed'
  | 'prefix_skill_changed'
  | 'prefix_plugin_changed'
  | 'prefix_mcp_changed'
  | 'settings_change'
  | 'compaction'
  | 'idle_ttl'
  | 'server_restart'
  | 'image_attachment'
  | 'upstream_eviction'
  | 'first_switch';

export type ContextCategoryKey =
  | 'prefixLocal'
  | 'prefixHost'
  | 'user'
  | 'system'
  | 'skills'
  | 'thinking'
  | 'answer'
  | 'tools'
  | 'media'
  | 'free';

export type ContextCategoryTone =
  | 'indigo'
  | 'slate'
  | 'blue'
  | 'amber'
  | 'violet'
  | 'purple'
  | 'emerald'
  | 'cyan'
  | 'rose'
  | 'muted';

export interface ContextCategoryMeta {
  key: ContextCategoryKey;
  label: string;
  tone: ContextCategoryTone;
}

export type InsightsEventType =
  | 'cache_drop'
  | 'compaction'
  | 'model_switch'
  | 'skill_load'
  | 'subagent_spawn'
  | 'prefix_change'
  | 'settings_change';

export interface WorkspaceRef {
  name: string;
  path: string;
}

export interface InsightsSettings {
  enabled: boolean;
  sessionTabsEnabled: boolean;
  resetTabOnConversationChange: boolean;
  fleetTabVisibility: FleetTabVisibility;
  defaultOverviewRange: InsightsRange;
  defaultTimelineGranularity: TimelineGranularity;
  defaultTimelineMode: TimelineMode;
}

export interface UsageCostBreakdown {
  inputUsd: number;
  cacheUsd: number;
  outputUsd: number;
  totalUsd: number;
}

/* ============================================================================
 * 前缀指纹与缓存重建归因
 * ============================================================================ */

export type PrefixSourceKind = 'rule' | 'skill' | 'plugin' | 'mcp';

export interface PrefixFileRecord {
  path: string;
  displayPath: string;
  kind: PrefixSourceKind;
  bytes: number;
  estimatedTokens: number;
  mtimeMs: number;
  sha256: string;
}

export interface PrefixChangeItem {
  path: string;
  displayPath: string;
  kind: PrefixSourceKind;
  changeType: 'added' | 'modified' | 'removed';
  prevSha256: string;
  nextSha256: string;
  deltaBytes: number;
  deltaTokens: number;
  detectedAtMs: number;
}

export interface LocalPrefixKindSummary {
  tokens: number;
  bytes: number;
  count: number;
}

export interface LocalPrefixBreakdown {
  totalTokens: number;
  totalBytes: number;
  byKind: Record<PrefixSourceKind, LocalPrefixKindSummary>;
  files: PrefixFileRecord[];
}

export interface CacheDropAttribution {
  cause: CacheDropCause;
  label: string;
  confidence: 'high' | 'medium' | 'low';
  detail: string;
  changedFiles: PrefixChangeItem[];
  prevCtxTokens: number;
  currCtxTokens: number;
  estimatedWasteUsd: number;
}

/* ============================================================================
 * RPC 1: insights.overview（跨会话全局上下文洞察总览）
 * ============================================================================ */

export interface InsightsOverviewRequest {
  range?: InsightsRange;
  date?: string;
  workspace?: string;
  query?: string;
  sort?: InsightsSort;
  page?: number;
  pageSize?: number;
  forceRefresh?: boolean;
}

export interface InsightsOverviewKpi {
  sessionsCount: number;
  turnsCount: number;
  stepsCount: number;
  totalInputTokens: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  answerTokens: number;
  totalTokens: number;
  cacheHitRatePct: number | null;
  estimatedCostUsd: number;
  unexpectedDrops: number;
  unexpectedWasteUsd: number;
  activeDurationMs: number;
}

export interface DailyLedgerBucket {
  date: string;
  sessionsCount: number;
  calls: number;
  turnsCount: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  answerTokens: number;
  totalTokens: number;
  cacheHitRatePct: number | null;
  estimatedCostUsd: number;
  unexpectedDrops: number;
  unexpectedWasteUsd: number;
  activeDurationMs: number;
}

export interface HeatmapDayCell {
  date: string;
  calls: number;
  totalTokens: number;
  estimatedCostUsd: number;
  sessionsCount: number;
  level: 0 | 1 | 2 | 3 | 4;
}

export interface RankedUsageItem {
  name: string;
  count: number;
  sharePct: number;
  extra?: string;
}

export interface ModelUsageBreakdown {
  model: string;
  label: string;
  calls: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  cacheHitRatePct: number | null;
}

export interface CompositionSlice {
  key: ContextCategoryKey;
  label: string;
  tone: ContextCategoryTone;
  tokens: number;
  sharePct: number;
}

export interface WorkspaceGroupSummary {
  name: string;
  path: string;
  sessionsCount: number;
  totalTokens: number;
  estimatedCostUsd: number;
  lastActiveMs: number;
}

export interface OverviewSessionCard {
  conversationId: string;
  title: string;
  workspaceName: string;
  workspacePath: string;
  model: string;
  modelLabel: string;
  status: string;
  isRunning: boolean;
  isChild: boolean;
  agentName: string;
  parentConversationId: string;
  childCount: number;
  turnsCount: number;
  stepsCount: number;
  latestCtxTokens: number;
  contextMaxTokens: number;
  contextFillPct: number | null;
  totalInputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  answerTokens: number;
  cacheHitRatePct: number | null;
  estimatedCostUsd: number;
  unexpectedDrops: number;
  unexpectedWasteUsd: number;
  activeDurationMs: number;
  lastActiveMs: number;
  lastDropCause: CacheDropCause | null;
}

export interface InsightsOverviewResponse {
  schemaVersion: number;
  updatedAt: number;
  range: InsightsRange;
  selectedDate: string;
  selectedWorkspace: string;
  query: string;
  sort: InsightsSort;
  kpi: InsightsOverviewKpi;
  dailySeries: DailyLedgerBucket[];
  heatmapDays: HeatmapDayCell[];
  topSkills: RankedUsageItem[];
  topTools: RankedUsageItem[];
  topCommands: RankedUsageItem[];
  models: ModelUsageBreakdown[];
  composition: CompositionSlice[];
  workspaces: WorkspaceGroupSummary[];
  sessions: OverviewSessionCard[];
  totalSessions: number;
  page: number;
  pageSize: number;
}

/* ============================================================================
 * RPC 2: insights.session（单会话上下文洞察明细）
 * ============================================================================ */

export interface InsightsSessionRequest {
  conversationId: string;
  granularity?: TimelineGranularity;
  forceRefresh?: boolean;
}

export interface SessionHeaderMeta {
  conversationId: string;
  title: string;
  workspaceName: string;
  workspacePath: string;
  workspaceUris: string[];
  model: string;
  modelLabel: string;
  status: string;
  isRunning: boolean;
  isChild: boolean;
  agentName: string;
  parentConversationId: string;
  createdAtMs: number | null;
  lastActiveMs: number | null;
  childCount: number;
}

export interface SessionStats {
  turnsCount: number;
  generationsCount: number;
  stepsCount: number;
  estimatedCostUsd: number;
  costBreakdown: UsageCostBreakdown;
  totalInputTokens: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  answerTokens: number;
  cacheHitRatePct: number | null;
  unexpectedDrops: number;
  unexpectedWasteUsd: number;
  totalDurationMs: number;
  modelDurationMs: number;
  toolDurationMs: number;
  avgTtftMs: number | null;
  avgStreamingMs: number | null;
}

export interface ContextCompositionChild {
  label: string;
  tokens: number;
}

export interface NativeContextCategoryGroup {
  label: string;
  tokens: number;
  children: ContextCompositionChild[];
}

export interface ContextCompositionSegment {
  key: ContextCategoryKey;
  label: string;
  tone: ContextCategoryTone;
  tokens: number;
  sharePct: number;
  estimated: boolean;
  detail?: string;
  children?: ContextCompositionChild[];
}

export interface SessionComposition {
  authoritativeUsedTokens: number;
  contextMaxTokens: number;
  fillPct: number | null;
  staticPrefixTotalTokens: number;
  localPrefixTokens: number;
  hostPrefixTokens: number;
  segments: ContextCompositionSegment[];
  localPrefixFiles: PrefixFileRecord[];
  nativeBreakdown: NativeContextCategoryGroup[];
}

export interface SessionEventFlag {
  id: string;
  type: InsightsEventType;
  label: string;
  tsMs: number;
  stepIndex: number | null;
  generationIdx: number | null;
  turnIndex: number | null;
  severity: 'info' | 'warn' | 'danger';
  summary: string;
  cause?: CacheDropCause;
  attribution?: CacheDropAttribution | null;
  meta?: Record<string, string | number | boolean | null>;
}

export interface SessionTimelinePoint {
  index: number;
  turnIndex: number;
  generationIdx: number;
  stepIndex: number | null;
  stepIndices: number[];
  tsMs: number;
  model: string;
  modelLabel: string;
  totalCtxTokens: number;
  deltaCtxTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  answerTokens: number;
  cacheHitRatePct: number | null;
  estimatedCostUsd: number;
  ttftMs: number | null;
  streamingMs: number | null;
  retries: number;
  byCategory: Partial<Record<ContextCategoryKey, number>>;
  deltaByCategory: Partial<Record<ContextCategoryKey, number>>;
  summaryLines: string[];
  events: SessionEventFlag[];
}

export type ContextStepRole = 'user' | 'system' | 'assistant' | 'tool' | 'checkpoint';

export interface ContextBrowserStepSummary {
  stepIndex: number;
  turnIndex: number;
  generationIdx: number | null;
  stepType: string;
  category: ContextCategoryKey;
  status: string;
  tsMs: number | null;
  durationMs: number | null;
  role: ContextStepRole;
  title: string;
  preview: string;
  estimatedTokens: number;
  deltaTokens: number;
  thinkingTokens: number;
  answerTokens: number;
  toolName?: string;
  toolNames?: string[];
  hasMedia: boolean;
  mediaCount: number;
  hasError: boolean;
  hasTruncatedContent: boolean;
  hasFullDetail: boolean;
}

export interface FileActivityItem {
  path: string;
  displayPath: string;
  name: string;
  reads: number;
  writes: number;
  edits: number;
  searches: number;
  images: number;
  totalOps: number;
  linesAdded: number;
  linesRemoved: number;
  lastStepIndex: number;
  lastTsMs: number | null;
  previewable: boolean;
}

export interface CommandExecutionItem {
  stepIndex: number;
  tsMs: number | null;
  program: string;
  command: string;
  cwd: string;
  durationMs: number | null;
  exitCode: number | null;
  status: 'ok' | 'error' | 'running' | 'unknown';
}

export interface CommandProgramSummary {
  program: string;
  count: number;
  errorCount: number;
  totalDurationMs: number;
}

export interface SessionCommandActivity {
  totalCommands: number;
  errorCount: number;
  programs: CommandProgramSummary[];
  executions: CommandExecutionItem[];
}

export interface InsightsSessionAvailability {
  hasDb: boolean;
  hasTranscript: boolean;
  hasFullTranscript: boolean;
}

export interface InsightsSessionResponse {
  schemaVersion: number;
  found: boolean;
  meta: SessionHeaderMeta | null;
  stats: SessionStats | null;
  composition: SessionComposition | null;
  timeline: SessionTimelinePoint[];
  events: SessionEventFlag[];
  steps: ContextBrowserStepSummary[];
  fileActivity: FileActivityItem[];
  commandActivity: SessionCommandActivity;
  available: InsightsSessionAvailability;
}

/* ============================================================================
 * RPC 3: insights.stepDetail（上下文浏览器按需展开步骤全文）
 * ============================================================================ */

export interface InsightsStepDetailRequest {
  conversationId: string;
  stepIndex: number;
  includeFull?: boolean;
}

export interface StepToolCallDetail {
  id?: string;
  name: string;
  argsText: string;
  resultText?: string;
  isError?: boolean;
  truncated?: boolean;
}

export interface StepMediaAttachment {
  name: string;
  mimeType: string;
  path: string;
  bytes: number;
  previewable: boolean;
}

export interface StepTokenUsageSummary {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  answerTokens: number;
  estimatedTokens: number;
}

export interface InsightsStepDetailResponse {
  schemaVersion: number;
  found: boolean;
  conversationId: string;
  stepIndex: number;
  stepType: string;
  category: ContextCategoryKey;
  role: ContextStepRole;
  status: string;
  tsMs: number | null;
  durationMs: number | null;
  model: string;
  text: string;
  thinking: string;
  toolCalls: StepToolCallDetail[];
  toolOutput: string;
  media: StepMediaAttachment[];
  truncated: boolean;
  source: 'transcript' | 'transcript_full' | 'sqlite_only';
  tokens: StepTokenUsageSummary;
}

/* ============================================================================
 * RPC 4: insights.fleet（多 Agent 编队拓扑、泳道、任务与消息流）
 * ============================================================================ */

export interface InsightsFleetRequest {
  conversationId: string;
  forceRefresh?: boolean;
}

export type FleetMemberKind = 'root' | 'swarm_worker' | 'subagent' | 'monitor' | 'narrator';

export interface FleetMemberNode {
  conversationId: string;
  parentConversationId: string;
  agentName: string;
  displayName: string;
  title: string;
  kind: FleetMemberKind;
  depth: number;
  isSelf: boolean;
  isRoot: boolean;
  status: string;
  isRunning: boolean;
  killed: boolean;
  model: string;
  modelLabel: string;
  stepsCount: number;
  turnsCount: number;
  ctxTokens: number;
  contextMaxTokens: number;
  contextFillPct: number | null;
  cacheHitRatePct: number | null;
  estimatedCostUsd: number;
  unexpectedDrops: number;
  startedAtMs: number | null;
  lastActiveMs: number | null;
  activeDurationMs: number;
}

export interface FleetEdge {
  fromId: string;
  toId: string;
  kind: 'spawn' | 'message';
  label?: string;
  count?: number;
}

export interface FleetTaskItem {
  id: string;
  title: string;
  status: string;
  owner: string;
  group: string;
  dependencies: string[];
  detail?: string;
}

export interface FleetSwimlaneSpan {
  conversationId: string;
  agentName: string;
  startMs: number;
  endMs: number;
  status: 'running' | 'idle' | 'killed';
  label: string;
}

export interface FleetMessageEvent {
  id: string;
  tsMs: number;
  fromId: string;
  fromName: string;
  toId: string;
  toName: string;
  kind: 'swarm_add' | 'swarm_post' | 'invoke_subagent' | 'send_message' | 'status';
  summary: string;
  stepIndex: number | null;
}

export interface FleetSummaryMetrics {
  totalMembers: number;
  runningCount: number;
  idleCount: number;
  killedCount: number;
  totalTokens: number;
  totalCostUsd: number;
  avgCacheHitRatePct: number | null;
}

export interface InsightsFleetResponse {
  schemaVersion: number;
  found: boolean;
  anchorConversationId: string;
  rootConversationId: string;
  hasSwarmPlan: boolean;
  swarmPlanPath: string;
  summary: FleetSummaryMetrics;
  members: FleetMemberNode[];
  edges: FleetEdge[];
  tasks: FleetTaskItem[];
  swimlanes: FleetSwimlaneSpan[];
  messages: FleetMessageEvent[];
}

/* ============================================================================
 * RPC 5: insights.previewFile（工作区代码 / Markdown / 会话图片只读预览）
 * ============================================================================ */

export interface InsightsPreviewFileRequest {
  conversationId: string;
  filePath: string;
  workspaceRoot?: string;
}

export type PreviewFileErrorCode =
  | 'OUT_OF_BOUNDS'
  | 'NOT_FOUND'
  | 'TOO_LARGE'
  | 'BINARY_UNSUPPORTED'
  | 'INVALID_PATH';

export interface InsightsPreviewFileResponse {
  schemaVersion: number;
  ok: boolean;
  error?: string;
  code?: PreviewFileErrorCode;
  path: string;
  displayPath: string;
  name: string;
  kind: 'code' | 'markdown' | 'image' | 'text';
  language: string;
  mimeType: string;
  bytes: number;
  truncated: boolean;
  content?: string;
  dataUrl?: string;
  lineCount?: number;
}

/* ============================================================================
 * CDP 前端 Redux 实时状态与会话三 Tab 控制器契约
 * ============================================================================ */

export interface LiveConversationSummary {
  conversationId: string;
  title: string;
  status: string;
  isRunning: boolean;
  notFullyIdle: boolean;
  killed: boolean;
  stepCount: number;
  agentName: string;
  parentConversationId: string;
  workspaceUris: string[];
  lastModifiedMs: number;
  unread: boolean;
}

export interface SessionTabBadgeState {
  conversationId: string;
  ctxFillPct: number | null;
  cacheHitRatePct: number | null;
  hasUnexpectedDrop: boolean;
  fleetMemberCount: number;
  fleetRunningCount: number;
}

export interface PreviewDrawerRequest {
  kind: 'file' | 'agent';
  title: string;
  conversationId: string;
  filePath?: string;
  workspaceRoot?: string;
  targetConversationId?: string;
}

export interface SessionTabsController {
  version: string;
  active: boolean;
  getActiveTab: () => SessionTabId;
  setActiveTab: (tab: SessionTabId) => void;
  getCurrentConversationId?: () => string;
  openPreviewDrawer?: (req: PreviewDrawerRequest) => void;
  closePreviewDrawer?: () => void;
}

export type InsightsHostCaller = (
  method: InsightsRpcMethod | string,
  params?: Record<string, unknown>,
  timeoutMs?: number
) => Promise<any>;
