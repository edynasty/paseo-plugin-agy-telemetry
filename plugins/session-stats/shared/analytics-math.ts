import type {
  CacheAnomalyKind,
  DistributionSlice,
  EffortSummary,
  HealthBucket,
  HeatmapDay,
  ParentModelSummary,
  ProjectSummary,
  RequestEventRow,
  ResponseModelSummary,
  RoutingKind,
  TimeRangeKey,
} from "./contracts";
import { EFFORT_ORDER, formatEffortLabel, normalizeEffort } from "./format";

export { EFFORT_ORDER, formatEffortLabel, normalizeEffort };

const DAY_MS = 86_400_000;
const MS_PER_SECOND = 1000;

export interface ModelIdentityResult {
  id: string;
  effort: string;
}

const modelIdentityCache = new Map<string, ModelIdentityResult>();

function computeModelIdentity(raw: string): ModelIdentityResult {
  const effortMatch = raw.match(
    /\((low|medium|high|xhigh|extra[\s_-]+high|max|minimal|thinking)\)|[-_\s](low|medium|high|xhigh|extra[\s_-]+high|max|minimal)$/i,
  );
  const effort = (effortMatch?.[1] || effortMatch?.[2] || "")
    .toLowerCase()
    .replace(/^extra[\s_-]+high$/, "xhigh");

  const orch = raw.match(/^orchestrator(?:\s*\(([^)]+)\)|\s+(.+))?$/i);
  if (orch) {
    const tail = (orch[1] || orch[2] || "")
      .replace(/\([^)]*\)/g, "")
      .replace(/\s+(low|medium|high|xhigh|extra[\s_-]+high|max|minimal|thinking)$/i, "")
      .trim()
      .toLowerCase();
    if (/claude/i.test(tail)) {
      const norm = tail
        .replace(/\s+/g, "-")
        .replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/, "$1-$2");
      return { id: `orchestrator-${norm}`, effort };
    }
    const g4 = tail.match(/(?:gemini[\s-]*4[\s-]*)?(neon|carbon|argon|hydrogen)$/);
    const variant = g4 ? g4[1] : tail.replace(/\s+/g, "-");
    const id = !variant || variant === "carbon" ? "gemini-pro-orchestrator" : `gemini-pro-orchestrator-${variant}`;
    return { id, effort };
  }

  let id = raw
    .toLowerCase()
    .replace(/\([^)]*\)/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-(low|medium|high|xhigh|extra[-_]+high|max|minimal)$/, "");
  id = id.replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/, "$1-$2");
  return { id, effort };
}

export function extractEffortFromModel(model?: string | null, responseModel?: string | null): string {
  return (
    normalizeEffort(modelIdentity(model ?? "").effort) ||
    normalizeEffort(modelIdentity(responseModel ?? "").effort)
  );
}

export function modelIdentity(label = ""): ModelIdentityResult {
  const raw = String(label || "").trim();
  let hit = modelIdentityCache.get(raw);
  if (!hit) {
    hit = computeModelIdentity(raw);
    if (modelIdentityCache.size >= 512) {
      const firstKey = modelIdentityCache.keys().next().value;
      if (firstKey !== undefined) modelIdentityCache.delete(firstKey);
    }
    modelIdentityCache.set(raw, hit);
  }
  return { id: hit.id, effort: hit.effort };
}

export function isAuxiliaryEvent(r: { kind?: string; role?: string } | null | undefined): boolean {
  return Boolean(
    r &&
      (r.kind === "compaction" ||
        r.role === "compaction" ||
        r.kind === "checkpoint" ||
        r.role === "checkpoint"),
  );
}

export function isBufferedTailFlush(
  outputTokens: number,
  streamingMs: number | null | undefined,
  durationMs: number | null | undefined,
): boolean {
  return Boolean(
    durationMs != null &&
      durationMs > 0 &&
      streamingMs != null &&
      streamingMs < 1500 &&
      streamingMs / durationMs < 0.06 &&
      outputTokens >= 500,
  );
}

export interface SpeedResolution {
  durationMs: number | null;
  tpsDurationMs: number | null;
  tps: number | null;
  wholeTps: number | null;
  tpsMode: "stream" | "whole" | null;
  isStreamed: boolean;
}

export function resolveRequestSpeed(input: {
  outputTokens?: number | null;
  ttftMs?: number | null;
  streamingMs?: number | null;
  durationMs?: number | null;
}): SpeedResolution {
  const outTok = typeof input.outputTokens === "number" && Number.isFinite(input.outputTokens) ? input.outputTokens : 0;
  const ttft = typeof input.ttftMs === "number" && Number.isFinite(input.ttftMs) ? input.ttftMs : null;
  const stream = typeof input.streamingMs === "number" && Number.isFinite(input.streamingMs) ? input.streamingMs : null;
  const resolvedDurationMs =
    typeof input.durationMs === "number" && Number.isFinite(input.durationMs)
      ? input.durationMs
      : ttft != null && stream != null
        ? ttft + stream
        : null;
  const bufferedTail = isBufferedTailFlush(outTok, stream, resolvedDurationMs);
  const isStreamed = Boolean(stream != null && stream >= 500 && outTok >= 20 && !bufferedTail);
  const tpsDurationMs = isStreamed ? stream : resolvedDurationMs;
  const tps =
    outTok > 0 && tpsDurationMs != null && tpsDurationMs > 0
      ? Number(((outTok * MS_PER_SECOND) / tpsDurationMs).toFixed(1))
      : null;
  const wholeTps =
    outTok > 0 && resolvedDurationMs != null && resolvedDurationMs > 0
      ? Number(((outTok * MS_PER_SECOND) / resolvedDurationMs).toFixed(1))
      : null;
  const tpsMode = tps == null ? null : isStreamed ? "stream" : "whole";
  return { durationMs: resolvedDurationMs, tpsDurationMs, tps, wholeTps, tpsMode, isStreamed };
}

export interface SpeedSample {
  outputTokens: number;
  streamingMs?: number | null;
  ttftMs?: number | null;
  durationMs?: number | null;
  tpsDurationMs?: number | null;
  tps?: number | null;
  wholeTps?: number | null;
  tpsMode?: "stream" | "whole" | null;
  kind?: string;
  role?: string;
}

export function robustPeakTps(
  rows: readonly SpeedSample[],
  options: { minStreamMs?: number; minOutputTokens?: number; iqrFactor?: number; minSamplesForFence?: number } = {},
): number | null {
  const {
    minStreamMs = 3000,
    minOutputTokens = 100,
    iqrFactor = 1.5,
    minSamplesForFence = 5,
  } = options;
  if (!rows.length) return null;

  const valid: Array<{
    outputTokens: number;
    streamingMs: number | null;
    tpsMode: "stream" | "whole" | null;
    tps: number;
    wholeTps: number | null;
  }> = [];

  for (const r of rows) {
    if (!r || isAuxiliaryEvent(r)) continue;
    const outTok = Number(r.outputTokens);
    if (!(outTok > 0)) continue;
    const fullDur =
      typeof r.durationMs === "number" && Number.isFinite(r.durationMs) && r.durationMs > 0
        ? r.durationMs
        : r.ttftMs != null && r.streamingMs != null && r.ttftMs + r.streamingMs > 0
          ? r.ttftMs + r.streamingMs
          : null;
    const bufferedTail =
      (r.tpsMode === "stream" ||
        (r.tpsMode == null && r.tpsDurationMs != null && r.streamingMs != null && r.tpsDurationMs === r.streamingMs)) &&
      isBufferedTailFlush(outTok, r.streamingMs, fullDur);
    const tpsMode = bufferedTail ? "whole" : (r.tpsMode ?? null);
    const speedDur = bufferedTail
      ? fullDur
      : r.tpsDurationMs && r.tpsDurationMs > 0
        ? r.tpsDurationMs
        : fullDur;
    if (!(speedDur && speedDur > 0)) continue;
    const wholeTps =
      typeof r.wholeTps === "number" && Number.isFinite(r.wholeTps) && r.wholeTps > 0
        ? r.wholeTps
        : fullDur != null && fullDur > 0
          ? Number(((outTok * 1000) / fullDur).toFixed(1))
          : null;
    const tps = bufferedTail
      ? wholeTps
      : typeof r.tps === "number" && Number.isFinite(r.tps)
        ? r.tps
        : (outTok * 1000) / speedDur;
    if (!tps || !(tps > 0) || !Number.isFinite(tps)) continue;
    valid.push({
      outputTokens: outTok,
      streamingMs: r.streamingMs ?? null,
      tpsMode,
      tps: Number(tps.toFixed(1)),
      wholeTps,
    });
  }

  if (!valid.length) return null;
  const sustained = valid.filter(
    (r) => r.streamingMs != null && r.streamingMs >= minStreamMs && r.outputTokens >= minOutputTokens && r.tpsMode !== "whole",
  );
  const pool = sustained.length ? sustained : valid;
  const maxOf = (list: typeof pool) => {
    let peak = -Infinity;
    for (const item of list) if (item.tps > peak) peak = item.tps;
    return Number.isFinite(peak) ? peak : null;
  };
  if (pool.length < minSamplesForFence) return maxOf(pool);

  const sorted = pool.map((r) => r.tps).sort((a, b) => a - b);
  const quantile = (p: number) => {
    const pos = (sorted.length - 1) * p;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  };
  const q1 = quantile(0.25);
  const q3 = quantile(0.75);
  const fence = Math.max(q3 + iqrFactor * (q3 - q1), q3 * 1.25);
  const accepted = pool.filter((r) => r.tps <= fence || (r.wholeTps != null && r.wholeTps >= r.tps * 0.5));
  return accepted.length ? maxOf(accepted) : sorted[sorted.length - 1] ?? null;
}

export function summarizeTtftValues(values: readonly number[]): {
  avgTtftMs: number | null;
  p50TtftMs: number | null;
  p90TtftMs: number | null;
} {
  const pool = values.filter((v) => typeof v === "number" && Number.isFinite(v) && v > 0);
  if (!pool.length) return { avgTtftMs: null, p50TtftMs: null, p90TtftMs: null };
  const sorted = pool.slice().sort((a, b) => a - b);
  const percentile = (p: number) => {
    const pos = (sorted.length - 1) * p;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo));
  };
  return {
    avgTtftMs: Math.round(pool.reduce((s, v) => s + v, 0) / pool.length),
    p50TtftMs: percentile(0.5),
    p90TtftMs: percentile(0.9),
  };
}

const KNOWN_RESPONSE_MODEL_ALIASES: Record<string, readonly string[]> = {
  "gemini-pro-orchestrator": ["gemini-pro-orchestrator"],
  "gemini-pro-orchestrator-argon": ["gemini-pro-orchestrator-argon", "gemini-pro-orchestrator-g1-pro"],
  "gemini-pro-orchestrator-neon": ["gemini-pro-orchestrator-neon"],
};

function canonicalModelToken(value = ""): string {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^models\//, "")
    .replace(/(\d+)\.(\d+)/g, "$1-$2");
}

function formatVariantBadge(suffix = ""): string {
  const clean = String(suffix || "").replace(/^[-_]+/, "").trim().toLowerCase();
  if (!clean) return "var";
  if (/^[a-z0-9]{1,3}$/.test(clean)) return `-${clean}`;
  if (clean.startsWith("tiered")) return "tiered";
  if (clean.startsWith("trial")) return "trial";
  const head = clean.split(/[-_]/)[0] || clean;
  return head.length <= 12 ? head : head.slice(0, 12);
}

export function classifyModelRouting(request: {
  model?: string | null;
  modelName?: string | null;
  responseModel?: string | null;
  modelEnum?: number | null;
}): {
  kind: RoutingKind;
  expectedId: string;
  responseModel: string;
  badge: string;
  suffix: string;
} {
  const rawModel = String(request.model ?? request.modelName ?? "").trim();
  const rawResponse = String(request.responseModel ?? "").trim();
  const { id, effort } = modelIdentity(rawModel);
  if (!rawResponse || !id) {
    return { kind: "unknown", expectedId: id, responseModel: rawResponse, badge: "", suffix: "" };
  }
  const respCanon = canonicalModelToken(rawResponse);
  const idCanon = canonicalModelToken(id);
  const bases = new Set<string>([idCanon]);
  for (const alias of KNOWN_RESPONSE_MODEL_ALIASES[id] ?? []) {
    bases.add(canonicalModelToken(alias));
  }
  if (request.modelEnum === 1669 || (id === "gemini-4-hydrogen" && /\(\s*orchestrator\s*\)/i.test(rawModel))) {
    bases.add("gemini-flash-worker-agy");
  }
  const exact = new Set(bases);
  if (effort) {
    for (const base of bases) exact.add(`${base}-${effort}`);
  }
  if (exact.has(respCanon)) {
    return { kind: "matched", expectedId: id, responseModel: rawResponse, badge: "", suffix: "" };
  }
  const sortedBases = [...bases].sort((a, b) => b.length - a.length);
  for (const base of sortedBases) {
    if (respCanon.startsWith(`${base}-`)) {
      const suffix = respCanon.slice(base.length + 1);
      return {
        kind: "variant",
        expectedId: id,
        responseModel: rawResponse,
        badge: formatVariantBadge(suffix),
        suffix,
      };
    }
  }
  return { kind: "mismatch", expectedId: id, responseModel: rawResponse, badge: "异族", suffix: "" };
}

export interface CacheAnomalyInfo {
  kind: Exclude<CacheAnomalyKind, null>;
  gapMs: number;
  prevHit: number;
  curHit: number;
  prevCache: number;
  curCache: number;
}

export function annotateCacheAnomalies(
  requests: readonly RequestEventRow[],
  options: {
    maxGapMs?: number;
    minPrevCache?: number;
    minPrevHit?: number;
    minCurInput?: number;
    minMissedInput?: number;
    minKeepRatio?: number;
  } = {},
): Map<string, CacheAnomalyInfo> {
  const {
    maxGapMs = 180_000,
    minPrevCache = 4000,
    minPrevHit = 50,
    minCurInput = 4000,
    minMissedInput = 16_000,
    minKeepRatio = 0.6,
  } = options;
  const anomalies = new Map<string, CacheAnomalyInfo>();
  if (!requests.length) return anomalies;

  const cachedModels = new Set<string>();
  const modelTier = (model: string) => {
    const { id, effort } = modelIdentity(model);
    return `${id}::${effort}`;
  };

  const byConv = new Map<string, RequestEventRow[]>();
  for (const r of requests) {
    if (!r.conversationId || r.timestampMs == null || !Number.isFinite(r.timestampMs) || r.status === "error") continue;
    if (r.cacheReadTokens > 0) cachedModels.add(modelTier(r.model));
    const list = byConv.get(r.conversationId) ?? [];
    list.push(r);
    byConv.set(r.conversationId, list);
  }

  for (const convRows of byConv.values()) {
    if (convRows.length < 2) continue;
    convRows.sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0) || a.id.localeCompare(b.id));
    const lastByTier = new Map<
      string,
      { timestampMs: number; cache: number; hit: number; totalIn: number; anomalous: boolean }
    >();
    for (const r of convRows) {
      if (r.compacted || r.kind === "compaction" || r.role === "compaction") {
        lastByTier.clear();
        if (r.kind === "compaction" || r.role === "compaction") continue;
      }
      if (r.kind === "checkpoint" || r.role === "checkpoint") continue;
      const tier = modelTier(r.model);
      const curIn = r.inputTokens;
      const curCache = r.cacheReadTokens;
      const curTotalIn = curIn + curCache;
      const curHit = curTotalIn > 0 ? Number(((curCache / curTotalIn) * 100).toFixed(1)) : null;
      const prev = lastByTier.get(tier);
      let anomalous = false;
      if (prev && curHit != null && curTotalIn >= minCurInput && curTotalIn >= prev.totalIn * minKeepRatio && r.timestampMs != null) {
        const gapMs = r.timestampMs - prev.timestampMs;
        if (gapMs >= 0 && gapMs <= maxGapMs) {
          if (prev.cache >= minPrevCache && prev.hit >= minPrevHit) {
            if (curCache === 0) {
              anomalies.set(r.id, {
                kind: "cleared",
                gapMs,
                prevHit: prev.hit,
                curHit: 0,
                prevCache: prev.cache,
                curCache: 0,
              });
              anomalous = true;
            } else if (prev.hit - curHit >= 40 && curHit < 20 && curCache < prev.cache * 0.5) {
              anomalies.set(r.id, {
                kind: "dropped",
                gapMs,
                prevHit: prev.hit,
                curHit,
                prevCache: prev.cache,
                curCache,
              });
              anomalous = true;
            }
          } else if (curCache === 0 && cachedModels.has(tier) && (prev.anomalous || prev.totalIn >= minMissedInput)) {
            anomalies.set(r.id, {
              kind: "missed",
              gapMs,
              prevHit: prev.hit,
              curHit: 0,
              prevCache: prev.cache,
              curCache: 0,
            });
            anomalous = true;
          }
        }
      }
      if (curTotalIn >= 2000 && curHit != null && r.timestampMs != null) {
        lastByTier.set(tier, { timestampMs: r.timestampMs, cache: curCache, hit: curHit, totalIn: curTotalIn, anomalous });
      }
    }
  }
  return anomalies;
}

export function describeCacheAnomaly(info: CacheAnomalyInfo | undefined): string | null {
  if (!info) return null;
  const gapSec = Math.max(1, Math.round(info.gapMs / 1000));
  if (info.kind === "cleared") return `间隔 ${gapSec}s 缓存由 ${info.prevHit}% 归零`;
  if (info.kind === "dropped") return `间隔 ${gapSec}s 命中率从 ${info.prevHit}% 骤降至 ${info.curHit}%`;
  return `间隔 ${gapSec}s 连续请求未命中缓存`;
}

export function annotateModelRoutingSwitches(
  requests: readonly RequestEventRow[],
): Map<string, { from: string; to: string }> {
  const switches = new Map<string, { from: string; to: string }>();
  if (requests.length < 2) return switches;

  const buckets = new Map<string, RequestEventRow[]>();
  for (const r of requests) {
    if (!r.id || isAuxiliaryEvent(r) || !r.responseModel.trim() || !r.conversationId) continue;
    const modelId = modelIdentity(r.model).id;
    if (!modelId) continue;
    const key = `${r.conversationId}::${modelId}`;
    const list = buckets.get(key) ?? [];
    list.push(r);
    buckets.set(key, list);
  }

  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    list.sort(
      (a, b) =>
        (a.timestampMs ?? 0) - (b.timestampMs ?? 0) ||
        (a.stepIndex ?? 0) - (b.stepIndex ?? 0) ||
        a.id.localeCompare(b.id),
    );
    let prevResp = list[0].responseModel.trim();
    for (let i = 1; i < list.length; i++) {
      const cur = list[i];
      const curResp = cur.responseModel.trim();
      if (curResp !== prevResp) {
        switches.set(cur.id, { from: prevResp, to: curResp });
      }
      prevResp = curResp;
    }
  }
  return switches;
}

function requestDurationForAverage(r: RequestEventRow): number | null {
  if (r.durationMs != null && r.durationMs > 0) return r.durationMs;
  if (r.ttftMs != null && r.streamingMs != null) return r.ttftMs + r.streamingMs;
  return null;
}

interface VariantAccumulator {
  key: string;
  responseModel: string;
  requestedModel: string;
  modelEnum: number | null;
  unrecorded: boolean;
  requests: number;
  successCount: number;
  errorCount: number;
  recordedCount: number;
  retryCount: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  costUsd: number;
  pricedCount: number;
  streamOut: number;
  streamDur: number;
  wholeOut: number;
  wholeDur: number;
  ttfts: number[];
  fallbackTtfts: number[];
  rows: RequestEventRow[];
}

function createVariantAccumulator(
  key: string,
  responseModel: string,
  requestedModel: string,
  modelEnum: number | null,
  unrecorded: boolean,
): VariantAccumulator {
  return {
    key,
    responseModel,
    requestedModel,
    modelEnum,
    unrecorded,
    requests: 0,
    successCount: 0,
    errorCount: 0,
    recordedCount: 0,
    retryCount: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    pricedCount: 0,
    streamOut: 0,
    streamDur: 0,
    wholeOut: 0,
    wholeDur: 0,
    ttfts: [],
    fallbackTtfts: [],
    rows: [],
  };
}

function accumulateIntoVariant(acc: VariantAccumulator, r: RequestEventRow): void {
  acc.requests += 1;
  acc.inputTokens += r.inputTokens;
  acc.cacheReadTokens += r.cacheReadTokens;
  acc.outputTokens += r.outputTokens;
  acc.thinkingTokens += r.thinkingTokens;
  acc.totalTokens += r.totalTokens;
  if (r.status === "success") acc.successCount += 1;
  else if (r.status === "error") acc.errorCount += 1;
  else acc.recordedCount += 1;
  acc.retryCount += r.retryErrors.length || (r.status !== "error" && r.retries > 0 ? r.retries : 0);
  if (r.costUsd != null && Number.isFinite(r.costUsd)) {
    acc.costUsd += r.costUsd;
    acc.pricedCount += 1;
  }
  const fullDur = requestDurationForAverage(r);
  if (r.ttftMs != null && r.ttftMs > 0) {
    if (isBufferedTailFlush(r.outputTokens, r.streamingMs, fullDur)) {
      acc.fallbackTtfts.push(r.ttftMs);
    } else {
      acc.ttfts.push(r.ttftMs);
    }
  }
  if (r.outputTokens > 0) {
    const isBuffered = isBufferedTailFlush(r.outputTokens, r.streamingMs, fullDur);
    const isStream = r.tpsMode === "stream" && !isBuffered;
    const dur = isBuffered
      ? fullDur
      : isStream && r.streamingMs && r.streamingMs > 0
        ? r.streamingMs
        : fullDur;
    if (dur != null && dur > 0) {
      if (isStream) {
        acc.streamOut += r.outputTokens;
        acc.streamDur += dur;
      } else {
        acc.wholeOut += r.outputTokens;
        acc.wholeDur += dur;
      }
    }
  }
  acc.rows.push(r);
}

function finalizeVariantAccumulator(
  acc: VariantAccumulator,
  totalDenominatorRequests: number,
): ResponseModelSummary {
  const totalIn = acc.inputTokens + acc.cacheReadTokens;
  const streamAvgTps = acc.streamDur > 0 ? Number(((acc.streamOut * 1000) / acc.streamDur).toFixed(1)) : null;
  const wholeAvgTps = acc.wholeDur > 0 ? Number(((acc.wholeOut * 1000) / acc.wholeDur).toFixed(1)) : null;
  const avgTps = streamAvgTps ?? wholeAvgTps;
  const avgTpsMode = streamAvgTps != null ? "stream" : wholeAvgTps != null ? "whole" : null;
  const ttftPool = acc.ttfts.length ? acc.ttfts : acc.fallbackTtfts;
  const ttft = summarizeTtftValues(ttftPool);
  const routing = acc.unrecorded
    ? { kind: "unknown" as RoutingKind, badge: "" }
    : classifyModelRouting({
        model: acc.requestedModel,
        responseModel: acc.responseModel,
        modelEnum: acc.modelEnum,
      });

  return {
    key: acc.key,
    responseModel: acc.unrecorded ? "(未记录返回模型)" : acc.responseModel,
    requestedModel: acc.requestedModel,
    modelEnum: acc.modelEnum,
    unrecorded: acc.unrecorded,
    routingKind: routing.kind,
    routingBadge: routing.badge,
    requests: acc.requests,
    sharePct: totalDenominatorRequests > 0 ? Number(((acc.requests / totalDenominatorRequests) * 100).toFixed(1)) : 0,
    successCount: acc.successCount,
    errorCount: acc.errorCount,
    recordedCount: acc.recordedCount,
    retryCount: acc.retryCount,
    inputTokens: acc.inputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    outputTokens: acc.outputTokens,
    thinkingTokens: acc.thinkingTokens,
    totalTokens: acc.totalTokens,
    cacheHitPct: totalIn > 0 ? Number(((acc.cacheReadTokens / totalIn) * 100).toFixed(1)) : null,
    avgTps,
    streamAvgTps,
    wholeAvgTps,
    avgTpsMode,
    peakTps: robustPeakTps(acc.rows),
    avgTtftMs: ttft.avgTtftMs,
    p50TtftMs: ttft.p50TtftMs,
    p90TtftMs: ttft.p90TtftMs,
    costUsd: acc.pricedCount > 0 ? acc.costUsd : null,
  };
}

/**
 * Flat aggregation grouped by actual `responseModel` (powers Image 2 table & session per-model stats).
 */
export function summarizeResponseModelsFlat(requests: readonly RequestEventRow[]): ResponseModelSummary[] {
  const valid = requests.filter((r) => !isAuxiliaryEvent(r));
  const buckets = new Map<string, VariantAccumulator>();
  for (const r of valid) {
    const resp = r.responseModel.trim();
    const unrecorded = !resp;
    const key = unrecorded ? `unrecorded::${modelIdentity(r.model).id || "unknown"}` : resp;
    let acc = buckets.get(key);
    if (!acc) {
      acc = createVariantAccumulator(key, resp, r.model || "", r.modelEnum, unrecorded);
      buckets.set(key, acc);
    }
    accumulateIntoVariant(acc, r);
  }
  const totalRequests = valid.length;
  return [...buckets.values()]
    .map((acc) => finalizeVariantAccumulator(acc, totalRequests))
    .sort((a, b) => Number(a.unrecorded) - Number(b.unrecorded) || b.requests - a.requests || b.totalTokens - a.totalTokens);
}

/**
 * Hierarchical aggregation grouped by requested model with routing variants inside.
 */
export function summarizeParentModelsWithVariants(requests: readonly RequestEventRow[]): ParentModelSummary[] {
  const valid = requests.filter((r) => !isAuxiliaryEvent(r));
  const byParent = new Map<
    string,
    {
      displayName: string;
      parentAcc: VariantAccumulator;
      variantBuckets: Map<string, VariantAccumulator>;
    }
  >();

  for (const r of valid) {
    const modelId = modelIdentity(r.model).id || "unknown";
    let group = byParent.get(modelId);
    if (!group) {
      group = {
        displayName: r.model || modelId,
        parentAcc: createVariantAccumulator(modelId, modelId, r.model || modelId, null, false),
        variantBuckets: new Map(),
      };
      byParent.set(modelId, group);
    }
    accumulateIntoVariant(group.parentAcc, r);

    const resp = r.responseModel.trim();
    const unrecorded = !resp;
    const vKey = unrecorded ? "__unrecorded__" : resp;
    let vAcc = group.variantBuckets.get(vKey);
    if (!vAcc) {
      vAcc = createVariantAccumulator(vKey, resp, r.model || "", r.modelEnum, unrecorded);
      group.variantBuckets.set(vKey, vAcc);
    }
    accumulateIntoVariant(vAcc, r);
  }

  return [...byParent.entries()]
    .map(([modelId, group]) => {
      const parentSummary = finalizeVariantAccumulator(group.parentAcc, valid.length);
      const variants = [...group.variantBuckets.values()]
        .map((vAcc) => finalizeVariantAccumulator(vAcc, group.parentAcc.requests))
        .sort((a, b) => Number(a.unrecorded) - Number(b.unrecorded) || b.requests - a.requests || b.totalTokens - a.totalTokens);
      const recordedVariantsCount = variants.filter((v) => !v.unrecorded).length;
      return {
        modelId,
        modelName: group.displayName,
        requests: parentSummary.requests,
        successCount: parentSummary.successCount,
        errorCount: parentSummary.errorCount,
        recordedCount: parentSummary.recordedCount,
        retryCount: parentSummary.retryCount,
        inputTokens: parentSummary.inputTokens,
        cacheReadTokens: parentSummary.cacheReadTokens,
        outputTokens: parentSummary.outputTokens,
        thinkingTokens: parentSummary.thinkingTokens,
        totalTokens: parentSummary.totalTokens,
        cacheHitPct: parentSummary.cacheHitPct,
        avgTps: parentSummary.avgTps,
        peakTps: parentSummary.peakTps,
        avgTtftMs: parentSummary.avgTtftMs,
        p50TtftMs: parentSummary.p50TtftMs,
        p90TtftMs: parentSummary.p90TtftMs,
        costUsd: parentSummary.costUsd,
        variantCount: recordedVariantsCount,
        variants,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests);
}

const EFFORT_RANK = new Map<string, number>(EFFORT_ORDER.map((eff, idx) => [eff, idx]));

/**
 * Aggregates non-auxiliary request telemetry by normalized thinking/reasoning effort level.
 */
export function summarizeEfforts(requests: readonly RequestEventRow[]): EffortSummary[] {
  const valid = requests.filter((r) => !isAuxiliaryEvent(r));
  const buckets = new Map<string, { effort: string; unrecorded: boolean; acc: VariantAccumulator }>();

  for (const r of valid) {
    const eff =
      typeof r.effort === "string"
        ? normalizeEffort(r.effort)
        : extractEffortFromModel(r.model, r.responseModel);
    const unrecorded = !eff;
    const key = eff || "__unrecorded__";
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        effort: eff,
        unrecorded,
        acc: createVariantAccumulator(key, eff, r.model || "", r.modelEnum, unrecorded),
      };
      buckets.set(key, bucket);
    }
    accumulateIntoVariant(bucket.acc, r);
  }

  const totalRequests = valid.length;
  return [...buckets.values()]
    .map(({ effort, unrecorded, acc }) => {
      const fin = finalizeVariantAccumulator(acc, totalRequests);
      const thinkingSharePct =
        fin.outputTokens > 0 && fin.thinkingTokens > 0
          ? Number(((fin.thinkingTokens / fin.outputTokens) * 100).toFixed(1))
          : null;
      return {
        effort,
        label: formatEffortLabel(effort),
        unrecorded,
        requests: fin.requests,
        sharePct: fin.sharePct,
        successCount: fin.successCount,
        errorCount: fin.errorCount,
        recordedCount: fin.recordedCount,
        retryCount: fin.retryCount,
        inputTokens: fin.inputTokens,
        cacheReadTokens: fin.cacheReadTokens,
        outputTokens: fin.outputTokens,
        thinkingTokens: fin.thinkingTokens,
        thinkingSharePct,
        totalTokens: fin.totalTokens,
        cacheHitPct: fin.cacheHitPct,
        avgTps: fin.avgTps,
        peakTps: fin.peakTps,
        avgTtftMs: fin.avgTtftMs,
        p50TtftMs: fin.p50TtftMs,
        p90TtftMs: fin.p90TtftMs,
        costUsd: fin.costUsd,
      };
    })
    .sort((a, b) => {
      const unrecDiff = Number(a.unrecorded) - Number(b.unrecorded);
      if (unrecDiff !== 0) return unrecDiff;
      if (b.requests !== a.requests) return b.requests - a.requests;
      const rankA = EFFORT_RANK.get(a.effort) ?? 999;
      const rankB = EFFORT_RANK.get(b.effort) ?? 999;
      if (rankA !== rankB) return rankA - rankB;
      return b.totalTokens - a.totalTokens;
    });
}

export function dateRangeBounds(
  preset: TimeRangeKey,
  now = Date.now(),
  oldestTimestamp?: number,
): { start: number; end: number } {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (preset === "today") return { start: +start, end: now };
  if (preset === "24h") return { start: now - DAY_MS, end: now };
  if (preset === "yesterday") {
    const until = +start;
    start.setDate(start.getDate() - 1);
    return { start: +start, end: until };
  }
  if (preset === "week") {
    start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
    return { start: +start, end: now };
  }
  if (preset === "7d") {
    start.setDate(start.getDate() - 6);
    return { start: +start, end: now };
  }
  if (preset === "month") {
    start.setDate(1);
    return { start: +start, end: now };
  }
  if (preset === "30d") {
    start.setDate(start.getDate() - 29);
    return { start: +start, end: now };
  }
  const fallbackStart = typeof oldestTimestamp === "number" && Number.isFinite(oldestTimestamp) ? oldestTimestamp : 0;
  return { start: fallbackStart, end: now };
}

export function buildSparklines(
  requests: readonly RequestEventRow[],
  startMs: number,
  endMs: number,
  buckets = 32,
): { requests: number[]; tokens: number[]; cost: number[]; cacheHitPct: number[] } {
  const reqArr = new Array<number>(buckets).fill(0);
  const tokArr = new Array<number>(buckets).fill(0);
  const costArr = new Array<number>(buckets).fill(0);
  const promptArr = new Array<number>(buckets).fill(0);
  const cacheArr = new Array<number>(buckets).fill(0);
  const width = Math.max(1, endMs - startMs);
  for (const r of requests) {
    if (r.timestampMs == null) continue;
    const idx = Math.min(buckets - 1, Math.max(0, Math.floor(((r.timestampMs - startMs) / width) * buckets)));
    reqArr[idx] += 1;
    tokArr[idx] += r.totalTokens;
    costArr[idx] += r.costUsd ?? 0;
    const prompt = r.inputTokens + r.cacheReadTokens;
    if (prompt > 0) {
      promptArr[idx] += prompt;
      cacheArr[idx] += r.cacheReadTokens;
    }
  }
  const cacheHitPct = promptArr.map((p, i) => (p > 0 ? Math.round((cacheArr[i] / p) * 1000) / 10 : 0));
  return { requests: reqArr, tokens: tokArr, cost: costArr, cacheHitPct };
}

export function buildHealthTimeline(
  requests: readonly RequestEventRow[],
  startMs: number,
  endMs: number,
  buckets = 32,
): HealthBucket[] {
  const width = Math.max(1, endMs - startMs);
  const list: HealthBucket[] = Array.from({ length: buckets }, (_, i) => ({
    startMs: Math.round(startMs + (width * i) / buckets),
    endMs: Math.round(startMs + (width * (i + 1)) / buckets),
    success: 0,
    error: 0,
    retries: 0,
  }));
  for (const r of requests) {
    if (r.timestampMs == null) continue;
    const idx = Math.min(buckets - 1, Math.max(0, Math.floor(((r.timestampMs - startMs) / width) * buckets)));
    const bucket = list[idx];
    if (r.status === "error") bucket.error += 1;
    else bucket.success += 1;
    bucket.retries += r.retryErrors.length || (r.status !== "error" && r.retries > 0 ? r.retries : 0);
  }
  return list;
}

function localDateKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function buildHeatmap371(
  requests: readonly RequestEventRow[],
  nowMs = Date.now(),
): { startDate: string; days: HeatmapDay[] } {
  const byDate = new Map<string, { requests: number; tokens: number; costUsd: number }>();
  for (const r of requests) {
    if (r.timestampMs == null) continue;
    const key = localDateKey(r.timestampMs);
    const cell = byDate.get(key) ?? { requests: 0, tokens: 0, costUsd: 0 };
    cell.requests += 1;
    cell.tokens += r.totalTokens;
    cell.costUsd += r.costUsd ?? 0;
    byDate.set(key, cell);
  }
  const end = new Date(nowMs);
  end.setHours(0, 0, 0, 0);
  // Align 53 weeks (371 days) ending cleanly on the current week's Saturday or today
  const totalDays = 371;
  const start = new Date(end);
  start.setDate(start.getDate() - (totalDays - 1));
  const days: HeatmapDay[] = [];
  for (let i = 0; i < totalDays; i++) {
    const cur = new Date(start);
    cur.setDate(start.getDate() + i);
    const date = localDateKey(cur.getTime());
    const found = byDate.get(date);
    days.push({
      date,
      requests: found?.requests ?? 0,
      tokens: found?.tokens ?? 0,
      costUsd: found?.costUsd ?? 0,
    });
  }
  return { startDate: days[0]?.date ?? "", days };
}

export function buildDistributions(
  parentModels: readonly ParentModelSummary[],
  limit = 6,
): { tokenDistribution: DistributionSlice[]; costDistribution: DistributionSlice[] } {
  const totalTokens = parentModels.reduce((s, m) => s + m.totalTokens, 0);
  const byTokens = parentModels
    .filter((m) => m.totalTokens > 0)
    .slice()
    .sort((a, b) => b.totalTokens - a.totalTokens);
  const topTokens = byTokens.slice(0, limit);
  const restTokens = byTokens.slice(limit);
  const tokenDistribution: DistributionSlice[] = topTokens.map((m) => ({
    modelId: m.modelId,
    label: m.modelName,
    tokens: m.totalTokens,
    costUsd: m.costUsd,
    pct: totalTokens > 0 ? Number(((m.totalTokens / totalTokens) * 100).toFixed(1)) : 0,
  }));
  if (restTokens.length) {
    const sumTok = restTokens.reduce((s, m) => s + m.totalTokens, 0);
    const pricedRest = restTokens.filter((m) => m.costUsd != null);
    tokenDistribution.push({
      modelId: "__other__",
      label: "其他",
      tokens: sumTok,
      costUsd: pricedRest.length ? pricedRest.reduce((s, m) => s + (m.costUsd ?? 0), 0) : null,
      pct: totalTokens > 0 ? Number(((sumTok / totalTokens) * 100).toFixed(1)) : 0,
    });
  }

  const byCost = parentModels
    .filter((m) => (m.costUsd ?? 0) > 0)
    .slice()
    .sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0));
  const totalCost = byCost.reduce((s, m) => s + (m.costUsd ?? 0), 0);
  const topCost = byCost.slice(0, limit);
  const restCost = byCost.slice(limit);
  const costDistribution: DistributionSlice[] = topCost.map((m) => ({
    modelId: m.modelId,
    label: m.modelName,
    tokens: m.totalTokens,
    costUsd: m.costUsd,
    pct: totalCost > 0 ? Number((((m.costUsd ?? 0) / totalCost) * 100).toFixed(1)) : 0,
  }));
  if (restCost.length) {
    const sumCost = restCost.reduce((s, m) => s + (m.costUsd ?? 0), 0);
    costDistribution.push({
      modelId: "__other__",
      label: "其他",
      tokens: restCost.reduce((s, m) => s + m.totalTokens, 0),
      costUsd: sumCost,
      pct: totalCost > 0 ? Number(((sumCost / totalCost) * 100).toFixed(1)) : 0,
    });
  }

  return { tokenDistribution, costDistribution };
}

export function buildProjectSummaries(
  requests: readonly RequestEventRow[],
  startMs: number,
  endMs: number,
): ProjectSummary[] {
  const heatLen = 28;
  const width = Math.max(1, endMs - startMs);
  const map = new Map<
    string,
    {
      id: string;
      projectName: string;
      projectPath: string;
      unassigned: boolean;
      requests: number;
      errorCount: number;
      convs: Set<string>;
      inputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      totalTokens: number;
      costUsd: number;
      pricedCount: number;
      heatBuckets: number[];
      lastActiveMs: number | null;
    }
  >();

  let grandTotalTokens = 0;
  for (const r of requests) {
    grandTotalTokens += r.totalTokens;
    const rawPath = r.projectPath.trim().replace(/\\/g, "/");
    const rawName = r.projectName.trim();
    const unassigned = !rawPath && !rawName;
    const display = rawName || rawPath.split("/").filter(Boolean).pop() || "(未绑定项目)";
    const id = unassigned ? "__unassigned__" : rawPath || display;
    let entry = map.get(id);
    if (!entry) {
      entry = {
        id,
        projectName: display,
        projectPath: rawPath,
        unassigned,
        requests: 0,
        errorCount: 0,
        convs: new Set(),
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        pricedCount: 0,
        heatBuckets: new Array<number>(heatLen).fill(0),
        lastActiveMs: null,
      };
      map.set(id, entry);
    }
    entry.requests += 1;
    if (r.status === "error") entry.errorCount += 1;
    if (r.conversationId) entry.convs.add(r.conversationId);
    entry.inputTokens += r.inputTokens;
    entry.cacheReadTokens += r.cacheReadTokens;
    entry.outputTokens += r.outputTokens;
    entry.totalTokens += r.totalTokens;
    if (r.costUsd != null && Number.isFinite(r.costUsd)) {
      entry.costUsd += r.costUsd;
      entry.pricedCount += 1;
    }
    if (r.timestampMs != null) {
      if (entry.lastActiveMs == null || r.timestampMs > entry.lastActiveMs) entry.lastActiveMs = r.timestampMs;
      const b = Math.min(heatLen - 1, Math.max(0, Math.floor(((r.timestampMs - startMs) / width) * heatLen)));
      entry.heatBuckets[b] += r.totalTokens || 1;
    }
  }

  return [...map.values()]
    .map((e) => {
      const totalIn = e.inputTokens + e.cacheReadTokens;
      return {
        id: e.id,
        projectName: e.projectName,
        projectPath: e.projectPath,
        unassigned: e.unassigned,
        requests: e.requests,
        errorCount: e.errorCount,
        conversations: e.convs.size,
        inputTokens: e.inputTokens,
        cacheReadTokens: e.cacheReadTokens,
        outputTokens: e.outputTokens,
        totalTokens: e.totalTokens,
        cacheHitPct: totalIn > 0 ? Number(((e.cacheReadTokens / totalIn) * 100).toFixed(1)) : null,
        costUsd: e.pricedCount > 0 ? e.costUsd : null,
        sharePct: grandTotalTokens > 0 ? Number(((e.totalTokens / grandTotalTokens) * 100).toFixed(1)) : 0,
        heatBuckets: e.heatBuckets,
        lastActiveMs: e.lastActiveMs,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests);
}

export function resolveSessionLastActivityMs(snap: {
  lastActivityMs?: number | null;
  recentSeries?: ReadonlyArray<{ timestampMs?: number | null }>;
}): number | null {
  let best: number | null =
    typeof snap.lastActivityMs === "number" && Number.isFinite(snap.lastActivityMs) && snap.lastActivityMs > 0
      ? snap.lastActivityMs
      : null;
  if (snap.recentSeries) {
    for (let i = snap.recentSeries.length - 1; i >= 0; i -= 1) {
      const ts = snap.recentSeries[i]?.timestampMs;
      if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
        if (best == null || ts > best) best = ts;
      }
    }
  }
  return best;
}
