import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { SUPPORTED_CURRENCIES } from "./format";

export const TELEMETRY_AGENT_ID_METADATA_KEY = "paseo-telemetry.agentId";
export const MAX_SESSION_CHART_POINTS = 200;
export const DEFAULT_CHART_WINDOW_SIZE = 14;

export const TIME_RANGE_KEYS = [
  "24h",
  "today",
  "yesterday",
  "week",
  "7d",
  "month",
  "30d",
  "all",
] as const;

export const TimeRangeKeySchema = z.enum(TIME_RANGE_KEYS);
export type TimeRangeKey = z.infer<typeof TimeRangeKeySchema>;

export const SourceFilterSchema = z.enum(["all", "cli", "app"]);
export type SourceFilter = z.infer<typeof SourceFilterSchema>;

export const TelemetrySourceSchema = z.enum([
  "cli",
  "app",
  "omp",
  "pi",
  "devin",
  "codex",
  "opencode",
  "claude",
  "lumencortex",
  "paseo",
]);
export type TelemetrySource = z.infer<typeof TelemetrySourceSchema>;

export const TelemetryTierSchema = z.enum(["full", "standard", "basic"]);
export type TelemetryTier = z.infer<typeof TelemetryTierSchema>;

export const PricingModeSchema = z.enum(["promo", "standard"]);
export type PricingModeValue = z.infer<typeof PricingModeSchema>;

export const CurrencyCodeSchema = z.enum(SUPPORTED_CURRENCIES);
export const TokenUnitSchema = z.enum(["kmb", "wan"]);
export const SpeedPillPlacementSchema = z.enum(["header", "composer"]);
export type SpeedPillPlacement = z.infer<typeof SpeedPillPlacementSchema>;

export const RoutingKindSchema = z.enum(["matched", "variant", "mismatch", "unknown"]);
export type RoutingKind = z.infer<typeof RoutingKindSchema>;

export const CacheAnomalyKindSchema = z.enum(["cleared", "dropped", "missed"]).nullable();
export type CacheAnomalyKind = z.infer<typeof CacheAnomalyKindSchema>;

export const telemetrySettingsSchema = z.object({
  currency: CurrencyCodeSchema.default("USD"),
  tokenUnit: TokenUnitSchema.default("kmb"),
  pricingMode: PricingModeSchema.default("promo"),
  includeDesktopApp: z.boolean().default(true),
  showSpeedPill: z.boolean().default(true),
  speedPillPlacement: SpeedPillPlacementSchema.default("composer"),
  showContextPill: z.boolean().default(false),
});

export type TelemetrySettingsValues = z.infer<typeof telemetrySettingsSchema>;

export const telemetrySettings = defineSettings({
  id: "agy-telemetry-settings",
  scope: "host",
  version: 1,
  schema: telemetrySettingsSchema,
});

export function isAntigravityProvider(provider: string | null | undefined): boolean {
  const normalized = String(provider || "").trim().toLowerCase();
  return normalized === "antigravity" || normalized.includes("antigravity");
}

export function formatProviderDisplayName(provider: string | null | undefined): string {
  const raw = String(provider || "").trim();
  const norm = raw.toLowerCase();
  if (!norm) return "Agent";
  if (norm === "antigravity" || norm.includes("antigravity")) return "AGY";
  if (norm === "omp") return "OMP";
  if (norm === "pi") return "Pi";
  if (norm === "devin" || norm === "devin-acp" || norm.startsWith("devin")) return "Devin";
  if (norm === "codex") return "Codex";
  if (norm === "opencode") return "OpenCode";
  if (norm === "claude" || norm === "claude-code") return "Claude";
  if (norm === "copilot") return "Copilot";
  if (norm === "muse") return "Muse";
  if (norm === "lumencortex") return "LumenCortex";
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

export const SessionChartPointSchema = z.object({
  idx: z.number(),
  timestampMs: z.number().nullable(),
  tps: z.number().nullable(),
  tpsMode: z.enum(["stream", "whole"]).nullable(),
  cacheHitPct: z.number().nullable(),
  outputTokens: z.number(),
  inputTokens: z.number(),
  cacheReadTokens: z.number(),
  ttftMs: z.number().nullable(),
  retries: z.number(),
  error: z.string(),
  responseModel: z.string(),
  routingKind: RoutingKindSchema,
  routingBadge: z.string(),
  variantSwitched: z.boolean(),
  effort: z.string().default(""),
  compacted: z.boolean().default(false),
  turnStart: z.boolean().default(false),
  turnEnd: z.boolean().default(false),
});
export type SessionChartPoint = z.infer<typeof SessionChartPointSchema>;

export const ContextCategoryChildSchema = z.object({
  label: z.string(),
  tokens: z.number(),
  percent: z.number().nullable(),
});
export type ContextCategoryChild = z.infer<typeof ContextCategoryChildSchema>;

export const ContextCategorySchema = z.object({
  key: z.string(),
  label: z.string(),
  tokens: z.number(),
  percent: z.number().nullable(),
  tone: z.enum(["active", "free"]),
  estimated: z.boolean().optional(),
  children: z.array(ContextCategoryChildSchema).optional(),
});
export type ContextCategory = z.infer<typeof ContextCategorySchema>;

export const ContextBreakdownSchema = z.object({
  usedTokens: z.number(),
  maxTokens: z.number().nullable(),
  usedPercent: z.number().nullable(),
  freePercent: z.number().nullable(),
  compactedPending: z.boolean(),
  preCompactUsedTokens: z.number().nullable(),
  preCompactPercent: z.number().nullable(),
  compactionCount: z.number(),
  lastCompactionMs: z.number().nullable(),
  categories: z.array(ContextCategorySchema),
});
export type ContextBreakdown = z.infer<typeof ContextBreakdownSchema>;

export const ResponseModelSummarySchema = z.object({
  key: z.string(),
  responseModel: z.string(),
  requestedModel: z.string(),
  modelEnum: z.number().nullable(),
  unrecorded: z.boolean(),
  routingKind: RoutingKindSchema,
  routingBadge: z.string(),
  requests: z.number(),
  sharePct: z.number(),
  successCount: z.number(),
  errorCount: z.number(),
  recordedCount: z.number(),
  retryCount: z.number(),
  inputTokens: z.number(),
  cacheReadTokens: z.number(),
  outputTokens: z.number(),
  thinkingTokens: z.number(),
  totalTokens: z.number(),
  cacheHitPct: z.number().nullable(),
  avgTps: z.number().nullable(),
  streamAvgTps: z.number().nullable(),
  wholeAvgTps: z.number().nullable(),
  avgTpsMode: z.enum(["stream", "whole"]).nullable(),
  peakTps: z.number().nullable(),
  avgTtftMs: z.number().nullable(),
  p50TtftMs: z.number().nullable(),
  p90TtftMs: z.number().nullable(),
  costUsd: z.number().nullable(),
});
export type ResponseModelSummary = z.infer<typeof ResponseModelSummarySchema>;

export const ParentModelSummarySchema = z.object({
  modelId: z.string(),
  modelName: z.string(),
  requests: z.number(),
  successCount: z.number(),
  errorCount: z.number(),
  recordedCount: z.number(),
  retryCount: z.number(),
  inputTokens: z.number(),
  cacheReadTokens: z.number(),
  outputTokens: z.number(),
  thinkingTokens: z.number(),
  totalTokens: z.number(),
  cacheHitPct: z.number().nullable(),
  avgTps: z.number().nullable(),
  peakTps: z.number().nullable(),
  avgTtftMs: z.number().nullable(),
  p50TtftMs: z.number().nullable(),
  p90TtftMs: z.number().nullable(),
  costUsd: z.number().nullable(),
  variantCount: z.number(),
  variants: z.array(ResponseModelSummarySchema),
});
export type ParentModelSummary = z.infer<typeof ParentModelSummarySchema>;

export const EffortSummarySchema = z.object({
  effort: z.string(),
  label: z.string(),
  unrecorded: z.boolean(),
  requests: z.number(),
  sharePct: z.number(),
  successCount: z.number(),
  errorCount: z.number(),
  recordedCount: z.number(),
  retryCount: z.number(),
  inputTokens: z.number(),
  cacheReadTokens: z.number(),
  outputTokens: z.number(),
  thinkingTokens: z.number(),
  thinkingSharePct: z.number().nullable(),
  totalTokens: z.number(),
  cacheHitPct: z.number().nullable(),
  avgTps: z.number().nullable(),
  peakTps: z.number().nullable(),
  avgTtftMs: z.number().nullable(),
  p50TtftMs: z.number().nullable(),
  p90TtftMs: z.number().nullable(),
  costUsd: z.number().nullable(),
});
export type EffortSummary = z.infer<typeof EffortSummarySchema>;

export const SessionSubagentSummarySchema = z.object({
  count: z.number(),
  requests: z.number(),
  errorCount: z.number(),
  totalTokens: z.number(),
  costUsd: z.number().nullable(),
});
export type SessionSubagentSummary = z.infer<typeof SessionSubagentSummarySchema>;

export const SessionTelemetrySnapshotSchema = z.object({
  agentId: z.string(),
  conversationId: z.string(),
  provider: z.string().default("antigravity"),
  providerLabel: z.string().default("AGY"),
  telemetryTier: TelemetryTierSchema.default("full"),
  supportsDashboard: z.boolean().default(true),
  source: TelemetrySourceSchema,
  turnCount: z.number(),
  stepCount: z.number(),
  requestedModel: z.string(),
  latestResponseModel: z.string(),
  routingKind: RoutingKindSchema,
  routingBadge: z.string(),
  variantSwitched: z.boolean(),
  distinctResponseModels: z.array(z.string()),
  totalTokens: z.number(),
  inputTokens: z.number(),
  cacheReadTokens: z.number(),
  outputTokens: z.number(),
  thinkingTokens: z.number(),
  responseTokens: z.number(),
  cacheHitPct: z.number().nullable(),
  costUsd: z.number().nullable(),
  cacheSavingsUsd: z.number(),
  avgTps: z.number().nullable(),
  peakTps: z.number().nullable(),
  latestTps: z.number().nullable(),
  latestTpsMode: z.enum(["stream", "whole"]).nullable(),
  latestOutputTokens: z.number(),
  latestTtftMs: z.number().nullable(),
  latestRetries: z.number(),
  recentSeries: z.array(SessionChartPointSchema),
  requests: z.number(),
  successCount: z.number(),
  errorCount: z.number(),
  retryCount: z.number(),
  toolCount: z.number(),
  modelTimeMs: z.number().nullable(),
  toolTimeMs: z.number().nullable(),
  avgTtftMs: z.number().nullable(),
  p50TtftMs: z.number().nullable(),
  p90TtftMs: z.number().nullable(),
  latestEffort: z.string().default(""),
  byEffort: z.array(EffortSummarySchema).default([]),
  byResponseModel: z.array(ResponseModelSummarySchema),
  context: ContextBreakdownSchema.nullable(),
  subagents: SessionSubagentSummarySchema.nullable(),
  lastActivityMs: z.number().nullable().default(null),
  updatedAtMs: z.number(),
});
export type SessionTelemetrySnapshot = z.infer<typeof SessionTelemetrySnapshotSchema>;

export const HeatmapDaySchema = z.object({
  date: z.string(),
  requests: z.number(),
  tokens: z.number(),
  costUsd: z.number(),
});
export type HeatmapDay = z.infer<typeof HeatmapDaySchema>;

export const HealthBucketSchema = z.object({
  startMs: z.number(),
  endMs: z.number(),
  success: z.number(),
  error: z.number(),
  retries: z.number(),
});
export type HealthBucket = z.infer<typeof HealthBucketSchema>;

export const DistributionSliceSchema = z.object({
  modelId: z.string(),
  label: z.string(),
  tokens: z.number(),
  costUsd: z.number().nullable(),
  pct: z.number(),
});
export type DistributionSlice = z.infer<typeof DistributionSliceSchema>;

export const ProjectSummarySchema = z.object({
  id: z.string(),
  projectName: z.string(),
  projectPath: z.string(),
  unassigned: z.boolean(),
  requests: z.number(),
  errorCount: z.number(),
  conversations: z.number(),
  inputTokens: z.number(),
  cacheReadTokens: z.number(),
  outputTokens: z.number(),
  totalTokens: z.number(),
  cacheHitPct: z.number().nullable(),
  costUsd: z.number().nullable(),
  sharePct: z.number(),
  heatBuckets: z.array(z.number()),
  lastActiveMs: z.number().nullable(),
});
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;

export const DashboardSummaryResponseSchema = z.object({
  meta: z.object({
    generatedAtMs: z.number(),
    scannedDbs: z.number(),
    cliDbCount: z.number(),
    appDbCount: z.number(),
    scanMs: z.number(),
    range: TimeRangeKeySchema,
    source: SourceFilterSchema,
    pricingMode: PricingModeSchema,
    rangeStartMs: z.number(),
    rangeEndMs: z.number(),
  }),
  kpis: z.object({
    requests: z.number(),
    successCount: z.number(),
    errorCount: z.number(),
    recordedCount: z.number(),
    retryCount: z.number(),
    totalTokens: z.number(),
    inputTokens: z.number(),
    cacheReadTokens: z.number(),
    outputTokens: z.number(),
    thinkingTokens: z.number(),
    cacheHitPct: z.number().nullable(),
    costUsd: z.number().nullable(),
    pricedCount: z.number(),
    cacheSavingsUsd: z.number(),
    avgCostUsd: z.number().nullable(),
    avgTps: z.number().nullable(),
    peakTps: z.number().nullable(),
    avgTtftMs: z.number().nullable(),
    p50TtftMs: z.number().nullable(),
    p90TtftMs: z.number().nullable(),
    cacheAnomalyCount: z.number(),
    routingVariantCount: z.number(),
    routingMismatchCount: z.number(),
    routingSwitchCount: z.number(),
  }),
  sparklines: z.object({
    requests: z.array(z.number()),
    tokens: z.array(z.number()),
    cost: z.array(z.number()),
    cacheHitPct: z.array(z.number()).optional(),
  }),
  heatmap: z.object({
    startDate: z.string(),
    days: z.array(HeatmapDaySchema),
  }),
  healthTimeline: z.array(HealthBucketSchema),
  tokenDistribution: z.array(DistributionSliceSchema),
  costDistribution: z.array(DistributionSliceSchema),
  projects: z.array(ProjectSummarySchema),
  parentModels: z.array(ParentModelSummarySchema),
  responseModels: z.array(ResponseModelSummarySchema),
  efforts: z.array(EffortSummarySchema).default([]),
});
export type DashboardSummaryResponse = z.infer<typeof DashboardSummaryResponseSchema>;

export const RequestEventRowSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  source: z.enum(["cli", "app"]),
  stepIndex: z.number().nullable(),
  timestampMs: z.number().nullable(),
  projectName: z.string(),
  projectPath: z.string(),
  model: z.string(),
  responseModel: z.string(),
  modelEnum: z.number().nullable(),
  role: z.string(),
  kind: z.string(),
  routingKind: RoutingKindSchema,
  routingBadge: z.string(),
  variantSwitched: z.boolean(),
  variantSwitchFrom: z.string().nullable(),
  effort: z.string().default(""),
  status: z.enum(["success", "error", "recorded"]),
  error: z.string(),
  streamStall: z.boolean(),
  retries: z.number(),
  retryErrors: z.array(z.string()),
  compacted: z.boolean(),
  tps: z.number().nullable(),
  tpsMode: z.enum(["stream", "whole"]).nullable(),
  ttftMs: z.number().nullable(),
  streamingMs: z.number().nullable(),
  durationMs: z.number().nullable(),
  inputTokens: z.number(),
  cacheReadTokens: z.number(),
  outputTokens: z.number(),
  thinkingTokens: z.number(),
  responseTokens: z.number(),
  totalTokens: z.number(),
  cacheHitPct: z.number().nullable(),
  cacheAnomaly: CacheAnomalyKindSchema,
  cacheAnomalyDetail: z.string().nullable(),
  costUsd: z.number().nullable(),
  requestId: z.string(),
  serviceTier: z.string(),
});
export type RequestEventRow = z.infer<typeof RequestEventRowSchema>;

export const sessionTelemetryBatchRpc = defineRpc({
  name: "agy-telemetry.session-batch",
  input: z.object({
    agentIds: z.array(z.string()),
    pricingMode: PricingModeSchema.optional(),
  }),
  output: z.object({
    sessions: z.record(z.string(), SessionTelemetrySnapshotSchema.nullable()),
  }),
});

export const dashboardSummaryRpc = defineRpc({
  name: "agy-telemetry.dashboard-summary",
  input: z.object({
    range: TimeRangeKeySchema,
    source: SourceFilterSchema,
    modelFilter: z.string().nullable().optional(),
    responseModelFilter: z.string().nullable().optional(),
    effortFilter: z.string().nullable().optional(),
    projectFilter: z.string().nullable().optional(),
    conversationId: z.string().nullable().optional(),
    pricingMode: PricingModeSchema.optional(),
    forceRefresh: z.boolean().optional(),
  }),
  output: DashboardSummaryResponseSchema,
});

export const RequestStatusFilterSchema = z.enum([
  "all",
  "ok",
  "error",
  "cache_anomaly",
  "routing_diff",
]);
export type RequestStatusFilter = z.infer<typeof RequestStatusFilterSchema>;

export const requestEventsRpc = defineRpc({
  name: "agy-telemetry.request-events",
  input: z.object({
    range: TimeRangeKeySchema,
    source: SourceFilterSchema,
    tab: z.enum(["requests", "errors"]),
    search: z.string().optional(),
    modelFilter: z.string().nullable().optional(),
    responseModelFilter: z.string().nullable().optional(),
    effortFilter: z.string().nullable().optional(),
    projectFilter: z.string().nullable().optional(),
    conversationId: z.string().nullable().optional(),
    statusFilter: RequestStatusFilterSchema.optional(),
    page: z.number().int().min(1).optional(),
    pageSize: z.number().int().min(10).max(200).optional(),
    pricingMode: PricingModeSchema.optional(),
    forceRefresh: z.boolean().optional(),
  }),
  output: z.object({
    total: z.number(),
    page: z.number(),
    pageSize: z.number(),
    items: z.array(RequestEventRowSchema),
    availableModels: z.array(z.string()),
    availableResponseModels: z.array(z.string()),
    availableEfforts: z.array(z.string()).default([]),
  }),
});

export const exportDashboardMarkdownRpc = defineRpc({
  name: "agy-telemetry.export-markdown",
  input: z.object({
    range: TimeRangeKeySchema,
    source: SourceFilterSchema,
    currency: CurrencyCodeSchema,
    tokenUnit: TokenUnitSchema,
    pricingMode: PricingModeSchema,
    modelFilter: z.string().nullable().optional(),
    responseModelFilter: z.string().nullable().optional(),
    effortFilter: z.string().nullable().optional(),
    projectFilter: z.string().nullable().optional(),
    conversationId: z.string().nullable().optional(),
  }),
  output: z.object({
    markdown: z.string(),
  }),
});
