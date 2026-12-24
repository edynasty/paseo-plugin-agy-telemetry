import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  EFFORT_ORDER,
  buildDistributions,
  buildHealthTimeline,
  buildHeatmap371,
  buildProjectSummaries,
  buildSparklines,
  dateRangeBounds,
  extractEffortFromModel,
  formatEffortLabel,
  isAuxiliaryEvent,
  modelIdentity,
  normalizeEffort,
  robustPeakTps,
  summarizeEfforts,
  summarizeParentModelsWithVariants,
  summarizeResponseModelsFlat,
  summarizeTtftValues,
} from "../shared/analytics-math";
import type {
  DashboardSummaryResponse,
  RequestEventRow,
  RequestStatusFilter,
  SourceFilter,
  TimeRangeKey,
} from "../shared/contracts";
import { formatCurrency, formatDurationZh, formatSpeed, formatTokens, type CurrencyCode, type TokenUnit } from "../shared/format";
import { estimateCacheSavingsUsd, type PricingMode } from "../shared/pricing";
import { applyPricingMode, readConversationDb } from "./database";
import { getDesktopAppDataDir, listAllCliAppDataDirs } from "./paths";

const DB_FILE_RE = /^[a-zA-Z0-9_-]+\.db$/;
const SCAN_TTL_MS = 15_000;
const YIELD_SLICE_MS = 12;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

interface DiscoveredDb {
  conversationId: string;
  dbPath: string;
  source: "cli" | "app";
  mtimeMs: number;
}

interface ScannedCorpus {
  builtAtMs: number;
  includeDesktopApp: boolean;
  scannedDbs: number;
  cliDbCount: number;
  appDbCount: number;
  events: RequestEventRow[];
}

let cachedCorpus: ScannedCorpus | null = null;
let cacheGeneration = 0;
const inflightCorpus = new Map<boolean, Promise<{ corpus: ScannedCorpus; scanMs: number }>>();

export function clearDashboardCache(): void {
  cacheGeneration += 1;
  cachedCorpus = null;
  inflightCorpus.clear();
}

function listDbFiles(conversationsDir: string, source: "cli" | "app"): DiscoveredDb[] {
  if (!existsSync(conversationsDir)) return [];
  const out: DiscoveredDb[] = [];
  let entries;
  try {
    entries = readdirSync(conversationsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isFile() || !DB_FILE_RE.test(entry.name)) continue;
    const dbPath = join(conversationsDir, entry.name);
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(dbPath).mtimeMs;
    } catch {
      continue;
    }
    out.push({
      conversationId: entry.name.slice(0, -3),
      dbPath,
      source,
      mtimeMs,
    });
  }
  return out;
}

async function getCorpus(
  includeDesktopApp: boolean,
  forceRefresh = false,
): Promise<{ corpus: ScannedCorpus; scanMs: number }> {
  const now = Date.now();
  if (
    !forceRefresh &&
    cachedCorpus &&
    cachedCorpus.includeDesktopApp === includeDesktopApp &&
    now - cachedCorpus.builtAtMs < SCAN_TTL_MS
  ) {
    return { corpus: cachedCorpus, scanMs: 0 };
  }

  if (!forceRefresh) {
    const existing = inflightCorpus.get(includeDesktopApp);
    if (existing) return existing;
  }

  const gen = cacheGeneration;
  const run = (async (): Promise<{ corpus: ScannedCorpus; scanMs: number }> => {
    const startMs = Date.now();
    const byConvId = new Map<string, DiscoveredDb>();

    for (const cliDir of listAllCliAppDataDirs()) {
      const cliFiles = listDbFiles(join(cliDir, "conversations"), "cli");
      for (const f of cliFiles) {
        const existing = byConvId.get(f.conversationId);
        if (!existing || f.mtimeMs > existing.mtimeMs) {
          byConvId.set(f.conversationId, f);
        }
      }
    }

    let appFiles: DiscoveredDb[] = [];
    if (includeDesktopApp) {
      appFiles = listDbFiles(join(getDesktopAppDataDir(), "conversations"), "app");
      for (const f of appFiles) {
        const existing = byConvId.get(f.conversationId);
        // Prefer CLI entry unless Desktop DB does not exist in CLI at all.
        if (!existing) byConvId.set(f.conversationId, f);
      }
    }

    const allEvents: RequestEventRow[] = [];
    let cliDbCount = 0;
    let appDbCount = 0;
    let sliceStart = Date.now();
    for (const item of byConvId.values()) {
      if (Date.now() - sliceStart >= YIELD_SLICE_MS) {
        await yieldToEventLoop();
        sliceStart = Date.now();
      }
      const parsed = readConversationDb(item.dbPath, item.source);
      if (!parsed) continue;
      if (item.source === "cli") cliDbCount += 1;
      else appDbCount += 1;
      for (const ev of parsed.baseEvents) {
        allEvents.push(ev);
      }
    }

    if (Date.now() - sliceStart >= YIELD_SLICE_MS) {
      await yieldToEventLoop();
    }
    allEvents.sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0) || (a.stepIndex ?? 0) - (b.stepIndex ?? 0));

    const builtAtMs = Date.now();
    const corpus: ScannedCorpus = {
      builtAtMs,
      includeDesktopApp,
      scannedDbs: cliDbCount + appDbCount,
      cliDbCount,
      appDbCount,
      events: allEvents,
    };
    if (gen === cacheGeneration) {
      cachedCorpus = corpus;
    }
    return { corpus, scanMs: builtAtMs - startMs };
  })();

  if (!forceRefresh) {
    inflightCorpus.set(includeDesktopApp, run);
  }
  try {
    return await run;
  } finally {
    if (inflightCorpus.get(includeDesktopApp) === run) {
      inflightCorpus.delete(includeDesktopApp);
    }
  }
}

interface FilterSpec {
  range: TimeRangeKey;
  source: SourceFilter;
  modelFilter?: string | null;
  responseModelFilter?: string | null;
  effortFilter?: string | null;
  projectFilter?: string | null;
  conversationId?: string | null;
  pricingMode?: PricingMode;
}

function filterEvents(
  allEvents: readonly RequestEventRow[],
  filter: FilterSpec,
): {
  sourceScoped: RequestEventRow[];
  preEffortSelected: RequestEventRow[];
  selected: RequestEventRow[];
  startMs: number;
  endMs: number;
} {
  const pricingMode: PricingMode = filter.pricingMode === "standard" ? "standard" : "promo";
  const priced = applyPricingMode(allEvents, pricingMode);
  const now = Date.now();

  let oldestMs: number | undefined;
  const sourceScoped = priced.filter((ev) => {
    if (ev.timestampMs == null || !Number.isFinite(ev.timestampMs)) return false;
    if (filter.source !== "all" && ev.source !== filter.source) return false;
    if (filter.conversationId && ev.conversationId !== filter.conversationId) return false;
    if (oldestMs === undefined || ev.timestampMs < oldestMs) oldestMs = ev.timestampMs;
    return true;
  });

  const bounds = dateRangeBounds(filter.range, now, oldestMs);
  const preEffortSelected = sourceScoped.filter((ev) => {
    if (ev.timestampMs == null) return false;
    if (ev.timestampMs < bounds.start || ev.timestampMs >= bounds.end) return false;
    if (filter.modelFilter && modelIdentity(ev.model).id !== filter.modelFilter) return false;
    if (filter.responseModelFilter) {
      if (filter.responseModelFilter === "__unrecorded__") {
        if (ev.responseModel.trim()) return false;
      } else if (ev.responseModel.trim() !== filter.responseModelFilter) {
        return false;
      }
    }
    if (filter.projectFilter) {
      const pKey = ev.projectPath.trim().replace(/\\/g, "/") || ev.projectName.trim() || "__unassigned__";
      if (pKey !== filter.projectFilter && ev.projectName !== filter.projectFilter) return false;
    }
    return true;
  });

  const selected = filter.effortFilter
    ? preEffortSelected.filter((ev) => {
        const evEffort =
          typeof ev.effort === "string"
            ? normalizeEffort(ev.effort)
            : extractEffortFromModel(ev.model, ev.responseModel);
        if (filter.effortFilter === "__unrecorded__") return !evEffort;
        return evEffort === normalizeEffort(filter.effortFilter);
      })
    : preEffortSelected;

  return { sourceScoped, preEffortSelected, selected, startMs: bounds.start, endMs: bounds.end };
}

export async function getDashboardSummary(
  input: {
    range: TimeRangeKey;
    source: SourceFilter;
    modelFilter?: string | null;
    responseModelFilter?: string | null;
    effortFilter?: string | null;
    projectFilter?: string | null;
    conversationId?: string | null;
    pricingMode?: PricingMode;
    forceRefresh?: boolean;
  },
  includeDesktopApp: boolean,
): Promise<DashboardSummaryResponse> {
  const effectiveIncludeDesktop = includeDesktopApp || input.source === "app";
  const { corpus, scanMs } = await getCorpus(effectiveIncludeDesktop, Boolean(input.forceRefresh));
  const pricingMode: PricingMode = input.pricingMode === "standard" ? "standard" : "promo";
  const { sourceScoped, selected, startMs, endMs } = filterEvents(corpus.events, {
    ...input,
    pricingMode,
  });

  let successCount = 0;
  let errorCount = 0;
  let recordedCount = 0;
  let retryCount = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let costUsd = 0;
  let pricedCount = 0;
  let cacheAnomalyCount = 0;
  let routingVariantCount = 0;
  let routingMismatchCount = 0;
  let routingSwitchCount = 0;
  let streamOut = 0;
  let streamDur = 0;
  let wholeOut = 0;
  let wholeDur = 0;
  const ttfts: number[] = [];

  for (const ev of selected) {
    if (ev.status === "success") successCount += 1;
    else if (ev.status === "error") errorCount += 1;
    else recordedCount += 1;
    retryCount += ev.retryErrors.length || (ev.status !== "error" && ev.retries > 0 ? ev.retries : 0);
    inputTokens += ev.inputTokens;
    cacheReadTokens += ev.cacheReadTokens;
    outputTokens += ev.outputTokens;
    thinkingTokens += ev.thinkingTokens;
    if (ev.costUsd != null && Number.isFinite(ev.costUsd)) {
      costUsd += ev.costUsd;
      pricedCount += 1;
    }
    if (ev.cacheAnomaly) cacheAnomalyCount += 1;
    if (ev.routingKind === "variant") routingVariantCount += 1;
    if (ev.routingKind === "mismatch") routingMismatchCount += 1;
    if (ev.variantSwitched) routingSwitchCount += 1;
    if (!isAuxiliaryEvent(ev)) {
      if (ev.ttftMs != null && ev.ttftMs > 0) ttfts.push(ev.ttftMs);
      if (ev.outputTokens > 0) {
        if (ev.tpsMode === "stream" && ev.streamingMs && ev.streamingMs > 0) {
          streamOut += ev.outputTokens;
          streamDur += ev.streamingMs;
        } else if (ev.durationMs && ev.durationMs > 0) {
          wholeOut += ev.outputTokens;
          wholeDur += ev.durationMs;
        }
      }
    }
  }

  const totalTokens = inputTokens + cacheReadTokens + outputTokens;
  const totalIn = inputTokens + cacheReadTokens;
  const cacheHitPct = totalIn > 0 ? Number(((cacheReadTokens / totalIn) * 100).toFixed(1)) : null;
  const avgTps =
    streamDur > 0
      ? Number(((streamOut * 1000) / streamDur).toFixed(1))
      : wholeDur > 0
        ? Number(((wholeOut * 1000) / wholeDur).toFixed(1))
        : null;
  const decodeSelected = selected.filter((ev) => !isAuxiliaryEvent(ev));
  const peakTps = robustPeakTps(decodeSelected);
  const ttftStats = summarizeTtftValues(ttfts);
  const cacheSavingsUsd = estimateCacheSavingsUsd(selected, { pricingMode });

  const parentModels = summarizeParentModelsWithVariants(selected);
  const responseModels = summarizeResponseModelsFlat(selected);
  const efforts = summarizeEfforts(selected);
  const sparklines = buildSparklines(selected, startMs, endMs, 32);
  const heatmap = buildHeatmap371(sourceScoped, Date.now());
  const healthTimeline = buildHealthTimeline(selected, startMs, endMs, 32);
  const { tokenDistribution, costDistribution } = buildDistributions(parentModels, 6);
  const projects = buildProjectSummaries(selected, startMs, endMs);

  return {
    meta: {
      generatedAtMs: Date.now(),
      scannedDbs: corpus.scannedDbs,
      cliDbCount: corpus.cliDbCount,
      appDbCount: corpus.appDbCount,
      scanMs,
      range: input.range,
      source: input.source,
      pricingMode,
      rangeStartMs: startMs,
      rangeEndMs: endMs,
    },
    kpis: {
      requests: selected.length,
      successCount,
      errorCount,
      recordedCount,
      retryCount,
      totalTokens,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens,
      cacheHitPct,
      costUsd: pricedCount > 0 ? costUsd : selected.length ? null : 0,
      pricedCount,
      cacheSavingsUsd,
      avgCostUsd: pricedCount > 0 ? costUsd / pricedCount : null,
      avgTps,
      peakTps,
      avgTtftMs: ttftStats.avgTtftMs,
      p50TtftMs: ttftStats.p50TtftMs,
      p90TtftMs: ttftStats.p90TtftMs,
      cacheAnomalyCount,
      routingVariantCount,
      routingMismatchCount,
      routingSwitchCount,
    },
    sparklines,
    heatmap,
    healthTimeline,
    tokenDistribution,
    costDistribution,
    projects,
    parentModels,
    responseModels,
    efforts,
  };
}

const EFFORT_RANK = new Map<string, number>(EFFORT_ORDER.map((eff, idx) => [eff, idx]));

export async function getRequestEvents(
  input: {
    range: TimeRangeKey;
    source: SourceFilter;
    tab: "requests" | "errors";
    search?: string;
    modelFilter?: string | null;
    responseModelFilter?: string | null;
    effortFilter?: string | null;
    projectFilter?: string | null;
    conversationId?: string | null;
    statusFilter?: RequestStatusFilter;
    page?: number;
    pageSize?: number;
    pricingMode?: PricingMode;
    forceRefresh?: boolean;
  },
  includeDesktopApp: boolean,
): Promise<{
  total: number;
  page: number;
  pageSize: number;
  items: RequestEventRow[];
  availableModels: string[];
  availableResponseModels: string[];
  availableEfforts: string[];
}> {
  const effectiveIncludeDesktop = includeDesktopApp || input.source === "app";
  const { corpus } = await getCorpus(effectiveIncludeDesktop, Boolean(input.forceRefresh));
  const pricingMode: PricingMode = input.pricingMode === "standard" ? "standard" : "promo";
  const { preEffortSelected, selected } = filterEvents(corpus.events, {
    ...input,
    pricingMode,
  });

  const modelSet = new Set<string>();
  const respSet = new Set<string>();
  const effortSet = new Set<string>();
  for (const ev of selected) {
    const id = modelIdentity(ev.model).id;
    if (id) modelSet.add(id);
    if (ev.responseModel.trim()) respSet.add(ev.responseModel.trim());
  }
  for (const ev of preEffortSelected) {
    const eff =
      typeof ev.effort === "string"
        ? normalizeEffort(ev.effort)
        : extractEffortFromModel(ev.model, ev.responseModel);
    if (eff) effortSet.add(eff);
  }

  const query = String(input.search || "").trim().toLowerCase();
  const statusFilter: RequestStatusFilter =
    input.tab === "errors" ? "error" : input.statusFilter ?? "all";

  const filtered = selected.filter((ev) => {
    if (statusFilter === "ok" && ev.status === "error") return false;
    if (statusFilter === "error" && ev.status !== "error") return false;
    if (statusFilter === "cache_anomaly" && !ev.cacheAnomaly) return false;
    if (
      statusFilter === "routing_diff" &&
      ev.routingKind !== "variant" &&
      ev.routingKind !== "mismatch" &&
      !ev.variantSwitched
    ) {
      return false;
    }
    if (query) {
      const effLabel = ev.effort ? formatEffortLabel(ev.effort) : "";
      const hay =
        `${ev.model} ${ev.responseModel} ${ev.effort} ${effLabel} ${ev.projectName} ${ev.conversationId} ${ev.error} ${ev.requestId}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  // Newest first
  filtered.sort((a, b) => (b.timestampMs ?? 0) - (a.timestampMs ?? 0) || (b.stepIndex ?? 0) - (a.stepIndex ?? 0));

  const pageSize = Math.min(200, Math.max(10, input.pageSize ?? 50));
  const total = filtered.length;
  const maxPage = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(maxPage, Math.max(1, input.page ?? 1));
  const offset = (page - 1) * pageSize;

  return {
    total,
    page,
    pageSize,
    items: filtered.slice(offset, offset + pageSize),
    availableModels: [...modelSet].sort(),
    availableResponseModels: [...respSet].sort(),
    availableEfforts: [...effortSet].sort(
      (a, b) => (EFFORT_RANK.get(a) ?? 999) - (EFFORT_RANK.get(b) ?? 999) || a.localeCompare(b),
    ),
  };
}

export async function exportDashboardMarkdown(
  input: {
    range: TimeRangeKey;
    source: SourceFilter;
    currency: CurrencyCode;
    tokenUnit: TokenUnit;
    pricingMode: PricingMode;
    modelFilter?: string | null;
    responseModelFilter?: string | null;
    effortFilter?: string | null;
    projectFilter?: string | null;
    conversationId?: string | null;
  },
  includeDesktopApp: boolean,
): Promise<string> {
  const summary = await getDashboardSummary(input, includeDesktopApp);
  const { kpis, responseModels, projects, efforts } = summary;
  const lines: string[] = [
    `# AGY Powertools 用量统计报告`,
    ``,
    `- **时间范围**: ${input.range} | **来源**: ${input.source} | **计费模式**: ${input.pricingMode}`,
    `- **生成时间**: ${new Date(summary.meta.generatedAtMs).toLocaleString()}`,
    ``,
    `## 核心指标`,
    `- **请求次数**: ${kpis.requests.toLocaleString("en-US")} (成功 ${kpis.successCount} / 错误 ${kpis.errorCount} / 重试 ${kpis.retryCount})`,
    `- **累计 Token**: ${formatTokens(kpis.totalTokens, input.tokenUnit)} (新输入 ${formatTokens(kpis.inputTokens, input.tokenUnit)}, 缓存读 ${formatTokens(kpis.cacheReadTokens, input.tokenUnit)}, 输出 ${formatTokens(kpis.outputTokens, input.tokenUnit)}, 思考 ${formatTokens(kpis.thinkingTokens, input.tokenUnit)})`,
    `- **缓存命中率**: ${kpis.cacheHitPct != null ? `${kpis.cacheHitPct.toFixed(1)}%` : "--"}`,
    `- **API 参考费用**: ${formatCurrency(kpis.costUsd, input.currency)} (缓存节省 ${formatCurrency(kpis.cacheSavingsUsd, input.currency)})`,
    `- **吞吐速度 / TTFT**: 平均 ${formatSpeed(kpis.avgTps)} / 峰值 ${formatSpeed(kpis.peakTps)} / 平均 TTFT ${formatDurationZh(kpis.avgTtftMs)}`,
  ];

  if (efforts.some((e) => !e.unrecorded)) {
    lines.push(
      ``,
      `## Effort 档位分布`,
      `| Effort | 请求数 | 占比 | 错误数 | 总 Token | 思考 Token | 思考占比 | 命中率 | 平均速度 | TTFT | 费用 |`,
      `| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`,
    );
    for (const row of efforts) {
      lines.push(
        `| ${row.label} | ${row.requests.toLocaleString("en-US")} | ${row.sharePct.toFixed(1)}% | ${row.errorCount} | ${formatTokens(row.totalTokens, input.tokenUnit)} | ${formatTokens(row.thinkingTokens, input.tokenUnit)} | ${row.thinkingSharePct != null ? `${row.thinkingSharePct.toFixed(1)}%` : "--"} | ${row.cacheHitPct != null ? `${row.cacheHitPct.toFixed(1)}%` : "--"} | ${formatSpeed(row.avgTps)} | ${formatDurationZh(row.avgTtftMs)} | ${formatCurrency(row.costUsd, input.currency)} |`,
      );
    }
  }

  lines.push(
    ``,
    `## 实际模型与路由变体`,
    `| 实际模型 | 请求数 | 错误数 | 总 Token | 缓存 Token | 命中率 | 平均速度 | TTFT | 费用 |`,
    `| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`,
  );

  for (const row of responseModels.slice(0, 30)) {
    lines.push(
      `| ${row.responseModel} | ${row.requests.toLocaleString("en-US")} | ${row.errorCount} | ${formatTokens(row.totalTokens, input.tokenUnit)} | ${formatTokens(row.cacheReadTokens, input.tokenUnit)} | ${row.cacheHitPct != null ? `${row.cacheHitPct.toFixed(1)}%` : "--"} | ${formatSpeed(row.avgTps)} | ${formatDurationZh(row.avgTtftMs)} | ${formatCurrency(row.costUsd, input.currency)} |`,
    );
  }

  if (projects.length) {
    lines.push("", `## 项目用量 Top 10`, "", `| 项目 | 请求数 | 总 Token | 命中率 | 费用 |`, `| --- | ---: | ---: | ---: | ---: |`);
    for (const p of projects.slice(0, 10)) {
      lines.push(
        `| ${p.projectName} | ${p.requests.toLocaleString("en-US")} | ${formatTokens(p.totalTokens, input.tokenUnit)} | ${p.cacheHitPct != null ? `${p.cacheHitPct.toFixed(1)}%` : "--"} | ${formatCurrency(p.costUsd, input.currency)} |`,
      );
    }
  }

  return lines.join("\n");
}
