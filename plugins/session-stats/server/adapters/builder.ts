import { closeSync, lstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import {
  extractEffortFromModel,
  normalizeEffort,
  resolveRequestSpeed,
  robustPeakTps,
  summarizeEfforts,
  summarizeResponseModelsFlat,
  summarizeTtftValues,
} from "../../shared/analytics-math";
import {
  formatProviderDisplayName,
  MAX_SESSION_CHART_POINTS,
  type ContextBreakdown,
  type ContextCategory,
  type RequestEventRow,
  type SessionChartPoint,
  type SessionSubagentSummary,
  type SessionTelemetrySnapshot,
  type TelemetrySource,
  type TelemetryTier,
} from "../../shared/contracts";
import { estimateCacheSavingsUsd, estimateCost, type PricingMode } from "../../shared/pricing";
import type { loadSqliteModule } from "../database";

export type SqliteModule = NonNullable<ReturnType<typeof loadSqliteModule>>;

export const MAX_TEXT_LOG_BYTES = 64 * 1024 * 1024;

export interface NormalizedGeneration {
  id: string;
  timestampMs: number | null;
  requestedModel: string;
  responseModel: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens?: number;
  ttftMs?: number | null;
  streamingMs?: number | null;
  durationMs?: number | null;
  nativeTps?: number | null;
  costUsd?: number | null;
  status?: "success" | "error" | "recorded";
  error?: string;
  retries?: number;
  contextUsedTokens?: number | null;
  contextMaxTokens?: number | null;
  effort?: string;
  compacted?: boolean;
  turnStart?: boolean;
  turnEnd?: boolean;
}

export interface ProviderSessionData {
  agentId: string;
  conversationId: string;
  provider: string;
  source: TelemetrySource;
  telemetryTier: TelemetryTier;
  supportsDashboard?: boolean;
  requestedModel?: string;
  fallbackEffort?: string | null;
  turnCount: number;
  stepCount: number;
  toolCount: number;
  toolTimeMs: number | null;
  modelTimeMsOverride?: number | null;
  lastActivityMsOverride?: number | null;
  compactionCount?: number;
  contextMaxTokens?: number | null;
  contextUsedTokens?: number | null;
  subagents?: SessionSubagentSummary | null;
  generations: NormalizedGeneration[];
  pricingMode: PricingMode;
}

export function createBoundedCache<V>(maxEntries = 128) {
  const map = new Map<string, V>();
  return {
    get(key: string): V | undefined {
      const hit = map.get(key);
      if (hit !== undefined) {
        map.delete(key);
        map.set(key, hit);
      }
      return hit;
    },
    set(key: string, value: V): void {
      if (map.has(key)) map.delete(key);
      map.set(key, value);
      if (map.size > maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
    },
    clear(): void {
      map.clear();
    },
  };
}

export function toFiniteNumber(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function toPositiveNumber(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function parseIsoOrEpochMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) {
        return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
      }
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export function mergeIntervalsDuration(intervals: ReadonlyArray<[number, number]>): number | null {
  const valid: Array<[number, number]> = [];
  for (const [start, end] of intervals) {
    if (Number.isFinite(start) && Number.isFinite(end) && end > start && end - start <= 3_600_000) {
      valid.push([start, end]);
    }
  }
  if (!valid.length) return null;
  valid.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let total = 0;
  let [curStart, curEnd] = valid[0];
  for (let i = 1; i < valid.length; i++) {
    const [s, e] = valid[i];
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  total += curEnd - curStart;
  return total > 0 ? Math.round(total) : null;
}

export function inferContextWindowTokens(
  model: string,
  observedUsedTokens?: number | null,
): number | null {
  const m = String(model || "").trim().toLowerCase();
  if (!m || m === "unknown") return null;
  const used =
    typeof observedUsedTokens === "number" && Number.isFinite(observedUsedTokens) && observedUsedTokens > 0
      ? observedUsedTokens
      : 0;
  let base: number | null = null;
  if (/\b1m\b|1000k/i.test(m)) base = 1_000_000;
  else if (/gemini[-\s]*(?:2\.5|3|4)/.test(m)) base = 1_000_000;
  else if (/gpt[-\s]*4[.-]?1/.test(m)) base = 1_000_000;
  else if (/gpt[-\s]*(?:5|6)/.test(m)) base = 400_000;
  else if (/gpt[-\s]*4o|\bo3\b|\bo4[-\s]*mini\b/.test(m)) base = 200_000;
  else if (/claude/.test(m)) base = 1_000_000;
  else if (/deepseek/.test(m)) base = 128_000;

  if (base != null && used > base) {
    return used <= 1_000_000 && /claude/.test(m) ? 1_000_000 : null;
  }
  return base;
}

export function buildContextBreakdown(
  usedTokens: number | null | undefined,
  maxTokens: number | null | undefined,
  compactionCount = 0,
): ContextBreakdown | null {
  if (typeof usedTokens !== "number" || !Number.isFinite(usedTokens) || usedTokens <= 0) return null;
  const max = typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : null;
  const usedPercent = max ? Number(Math.min(100, (usedTokens / max) * 100).toFixed(1)) : null;
  const freePercent = usedPercent != null ? Number(Math.max(0, 100 - usedPercent).toFixed(1)) : null;

  const categories: ContextCategory[] = [
    {
      key: "used",
      label: "当前输入上下文",
      tokens: Math.round(usedTokens),
      percent: usedPercent,
      tone: "active",
    },
  ];
  if (max && max > usedTokens) {
    categories.push({
      key: "free",
      label: "剩余可用空间",
      tokens: Math.round(max - usedTokens),
      percent: freePercent,
      tone: "free",
    });
  }

  return {
    usedTokens: Math.round(usedTokens),
    maxTokens: max ? Math.round(max) : null,
    usedPercent,
    freePercent,
    compactedPending: false,
    preCompactUsedTokens: null,
    preCompactPercent: null,
    compactionCount,
    lastCompactionMs: null,
    categories,
  };
}

export function getFileStamp(
  filePath: string,
  maxBytes = MAX_TEXT_LOG_BYTES,
): { stamp: string; size: number } | null {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
    return { stamp: `${Math.round(st.mtimeMs)}:${st.size}`, size: st.size };
  } catch {
    return null;
  }
}

export function getSqliteFileStamp(dbPath: string): string | null {
  try {
    const st = lstatSync(dbPath);
    if (!st.isFile()) return null;
    const dbPart = `${Math.round(st.mtimeMs)}:${st.size}`;
    try {
      const wal = lstatSync(`${dbPath}-wal`);
      return `${dbPart}|${Math.round(wal.mtimeMs)}:${wal.size}`;
    } catch {
      return `${dbPart}|`;
    }
  } catch {
    return null;
  }
}

export function readLinesSyncBounded(filePath: string, maxBytes = MAX_TEXT_LOG_BYTES): string[] | null {
  const info = getFileStamp(filePath, maxBytes);
  if (!info) return null;
  try {
    const content = readFileSync(filePath, "utf8");
    return content.split(/\r?\n/);
  } catch {
    return null;
  }
}

export interface IncrementalJsonlCursor {
  ino: number;
  dev: number;
  offset: number;
  size: number;
  mtimeMs: number;
}

export interface IncrementalJsonlEntry<S> {
  cursor: IncrementalJsonlCursor;
  state: S;
}

const DEFAULT_JSONL_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_SINGLE_JSONL_LINE_BYTES = 32 * 1024 * 1024;

/**
 * Incrementally streams JSONL records from arbitrary-sized files using byte
 * offsets, raw-Buffer newline splitting (safe for multi-byte UTF-8 across chunk
 * boundaries), bounded line buffers, and safe handling of EOF partial lines.
 */
export function readJsonlIncremental<S>(
  filePath: string,
  prev: IncrementalJsonlEntry<S> | undefined,
  createState: () => S,
  onLine: (state: S, line: string) => void,
  chunkBytes = DEFAULT_JSONL_CHUNK_BYTES,
): IncrementalJsonlEntry<S> | null {
  let st;
  try {
    st = statSync(filePath);
    if (!st.isFile()) return null;
  } catch {
    return null;
  }

  const mtimeMs = Math.round(st.mtimeMs);
  if (
    prev &&
    prev.cursor.ino === st.ino &&
    prev.cursor.dev === st.dev &&
    prev.cursor.size === st.size &&
    prev.cursor.mtimeMs === mtimeMs
  ) {
    return prev;
  }

  const reset =
    !prev ||
    prev.cursor.ino !== st.ino ||
    prev.cursor.dev !== st.dev ||
    st.size < prev.cursor.offset;
  const state = reset ? createState() : prev.state;
  const startOffset = reset ? 0 : prev.cursor.offset;

  let pos = startOffset;
  let committedOffset = startOffset;
  let pendingChunks: Buffer[] = [];
  let pendingBytes = 0;
  let skipOversized = false;

  if (pos < st.size) {
    let fd: number | null = null;
    try {
      fd = openSync(filePath, "r");
      const safeChunk = Math.max(1024, chunkBytes);
      const buf = Buffer.allocUnsafe(Math.min(safeChunk, st.size - pos));
      while (pos < st.size) {
        const toRead = Math.min(buf.length, st.size - pos);
        const bytesRead = readSync(fd, buf, 0, toRead, pos);
        if (bytesRead <= 0) break;

        let segStart = 0;
        while (segStart < bytesRead) {
          const nl = buf.indexOf(0x0a, segStart);
          if (nl === -1 || nl >= bytesRead) break;

          if (!skipOversized) {
            const segLen = nl - segStart;
            if (pendingBytes + segLen <= MAX_SINGLE_JSONL_LINE_BYTES) {
              let lineBuf: Buffer;
              if (pendingChunks.length === 0) {
                lineBuf = buf.subarray(segStart, nl);
              } else {
                pendingChunks.push(buf.subarray(segStart, nl));
                lineBuf = Buffer.concat(pendingChunks);
              }
              const trimmedEnd =
                lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d
                  ? lineBuf.length - 1
                  : lineBuf.length;
              if (trimmedEnd > 0) {
                onLine(state, lineBuf.toString("utf8", 0, trimmedEnd));
              }
            }
          }
          pendingChunks = [];
          pendingBytes = 0;
          skipOversized = false;
          committedOffset = pos + nl + 1;
          segStart = nl + 1;
        }

        if (segStart < bytesRead && !skipOversized) {
          const remLen = bytesRead - segStart;
          if (pendingBytes + remLen > MAX_SINGLE_JSONL_LINE_BYTES) {
            skipOversized = true;
            pendingChunks = [];
            pendingBytes = 0;
          } else {
            pendingChunks.push(Buffer.from(buf.subarray(segStart, bytesRead)));
            pendingBytes += remLen;
          }
        }
        pos += bytesRead;
      }
    } catch {
      return reset ? null : prev;
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
  }

  if (pendingBytes > 0 && !skipOversized) {
    const tail = Buffer.concat(pendingChunks).toString("utf8").trim();
    if (!tail) {
      committedOffset = pos;
    } else {
      try {
        JSON.parse(tail);
        onLine(state, tail);
        committedOffset = pos;
      } catch {
        // Live writer mid-flush: keep committedOffset before the partial line.
      }
    }
  }

  return {
    cursor: {
      ino: st.ino,
      dev: st.dev,
      offset: committedOffset,
      size: st.size,
      mtimeMs,
    },
    state,
  };
}

export function buildProviderTelemetrySnapshot(data: ProviderSessionData): SessionTelemetrySnapshot {
  const pricingMode = data.pricingMode;
  const fallbackRequested = String(data.requestedModel || "").trim();
  const fallbackEffort = normalizeEffort(data.fallbackEffort);
  const hasExplicitGenEffort = data.generations.some((g) =>
    Boolean(
      g.effort !== undefined
        ? normalizeEffort(g.effort)
        : extractEffortFromModel(g.requestedModel, g.responseModel),
    ),
  );

  const syntheticRows: RequestEventRow[] = [];
  const rawSamples: Array<{
    gen: NormalizedGeneration;
    tps: number | null;
    tpsMode: "stream" | "whole" | null;
    cacheHitPct: number | null;
    costUsd: number | null;
    durationMs: number | null;
  }> = [];

  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let costUsd = 0;
  let pricedCount = 0;
  let successCount = 0;
  let errorCount = 0;
  let retryCount = 0;
  let modelTimeMs = 0;
  let timedStreamOut = 0;
  let timedStreamMs = 0;
  let timedWholeOut = 0;
  let timedWholeMs = 0;
  const nativeTpsPool: number[] = [];
  const ttfts: number[] = [];
  const distinctResponseModels: string[] = [];

  data.generations.forEach((gen, idx) => {
    const inTok = toFiniteNumber(gen.inputTokens);
    const cacheRead = toFiniteNumber(gen.cacheReadTokens);
    const outTok = toFiniteNumber(gen.outputTokens);
    const thinkTok = Math.min(outTok, toFiniteNumber(gen.thinkingTokens));
    const respTok = Math.max(0, outTok - thinkTok);
    const reqModel = gen.requestedModel.trim() || fallbackRequested || gen.responseModel.trim() || "Unknown";
    const respModel = gen.responseModel.trim() || reqModel;
    if (respModel && respModel !== "Unknown" && !distinctResponseModels.includes(respModel)) {
      distinctResponseModels.push(respModel);
    }

    const speed = resolveRequestSpeed({
      outputTokens: outTok,
      ttftMs: gen.ttftMs,
      streamingMs: gen.streamingMs,
      durationMs: gen.durationMs,
    });

    const nativeTps = gen.nativeTps != null && Number.isFinite(gen.nativeTps) && gen.nativeTps > 0
      ? Number(gen.nativeTps.toFixed(1))
      : null;
    const tps = speed.tps ?? nativeTps;
    const tpsMode =
      speed.tpsMode ??
      (tps != null
        ? gen.streamingMs != null && gen.streamingMs > 0
          ? "stream"
          : "whole"
        : null);

    if (tps != null && speed.tps == null) {
      nativeTpsPool.push(tps);
    }

    const rowTotalIn = inTok + cacheRead;
    const cacheHitPct = rowTotalIn > 0 ? Number(((cacheRead / rowTotalIn) * 100).toFixed(1)) : null;

    const computedCost =
      gen.costUsd != null && Number.isFinite(gen.costUsd) && gen.costUsd > 0
        ? gen.costUsd
        : estimateCost(
            {
              model: reqModel,
              responseModel: respModel,
              timestampMs: gen.timestampMs,
              inputTokens: inTok,
              cacheReadTokens: cacheRead,
              outputTokens: outTok,
            },
            { pricingMode },
          );

    inputTokens += inTok;
    cacheReadTokens += cacheRead;
    outputTokens += outTok;
    thinkingTokens += thinkTok;

    if (computedCost != null && Number.isFinite(computedCost)) {
      costUsd += computedCost;
      pricedCount += 1;
    }

    const status = gen.status ?? (gen.error ? "error" : "success");
    if (status === "success") successCount += 1;
    else if (status === "error") errorCount += 1;

    const retries = toFiniteNumber(gen.retries);
    retryCount += retries;

    const dur = speed.durationMs ?? toPositiveNumber(gen.durationMs);
    if (dur != null && dur > 0) modelTimeMs += dur;
    else if (gen.ttftMs != null || gen.streamingMs != null) modelTimeMs += (gen.ttftMs ?? 0) + (gen.streamingMs ?? 0);

    if (gen.ttftMs != null && gen.ttftMs > 0) ttfts.push(gen.ttftMs);

    if (outTok > 0) {
      if (tpsMode === "stream" && gen.streamingMs && gen.streamingMs > 0) {
        timedStreamOut += outTok;
        timedStreamMs += gen.streamingMs;
      } else if (dur && dur > 0) {
        timedWholeOut += outTok;
        timedWholeMs += dur;
      }
    }

    const explicitEffort =
      gen.effort !== undefined
        ? normalizeEffort(gen.effort)
        : extractEffortFromModel(reqModel, respModel);
    const resolvedEffort = explicitEffort || (hasExplicitGenEffort ? "" : fallbackEffort);

    const ev: RequestEventRow = {
      id: gen.id || `gen-${idx}`,
      conversationId: data.conversationId,
      source: "cli",
      stepIndex: idx + 1,
      timestampMs: gen.timestampMs,
      projectName: "",
      projectPath: "",
      model: reqModel,
      responseModel: respModel,
      modelEnum: null,
      role: "execution",
      kind: "generation",
      routingKind: "matched",
      routingBadge: "",
      variantSwitched: false,
      variantSwitchFrom: null,
      effort: resolvedEffort,
      status,
      error: gen.error ?? "",
      streamStall: false,
      retries,
      retryErrors: [],
      compacted: Boolean(gen.compacted),
      tps,
      tpsMode,
      ttftMs: gen.ttftMs ?? null,
      streamingMs: gen.streamingMs ?? null,
      durationMs: dur ?? null,
      inputTokens: inTok,
      cacheReadTokens: cacheRead,
      outputTokens: outTok,
      thinkingTokens: thinkTok,
      responseTokens: respTok,
      totalTokens: inTok + cacheRead + outTok,
      cacheHitPct,
      cacheAnomaly: null,
      cacheAnomalyDetail: null,
      costUsd: computedCost,
      requestId: gen.id || `gen-${idx}`,
      serviceTier: "",
    };
    syntheticRows.push(ev);
    rawSamples.push({ gen, tps, tpsMode, cacheHitPct, costUsd: computedCost, durationMs: dur ?? null });
  });

  const totalTokens = inputTokens + cacheReadTokens + outputTokens;
  const totalIn = inputTokens + cacheReadTokens;
  const cacheHitPct = totalIn > 0 ? Number(((cacheReadTokens / totalIn) * 100).toFixed(1)) : null;

  const avgTps =
    timedStreamMs > 0
      ? Number(((timedStreamOut * 1000) / timedStreamMs).toFixed(1))
      : timedWholeMs > 0
        ? Number(((timedWholeOut * 1000) / timedWholeMs).toFixed(1))
        : nativeTpsPool.length > 0
          ? Number((nativeTpsPool.reduce((s, v) => s + v, 0) / nativeTpsPool.length).toFixed(1))
          : null;

  const peakFromRows = robustPeakTps(syntheticRows);
  const peakTps =
    peakFromRows ??
    (nativeTpsPool.length > 0 ? Math.max(...nativeTpsPool) : null);

  const recentCandidates: Array<{ ev: RequestEventRow; turnStart: boolean; turnEnd: boolean }> = [];
  let carriedTurnStart = false;
  for (let i = 0; i < syntheticRows.length; i += 1) {
    const ev = syntheticRows[i];
    const gen = data.generations[i];
    const kept = ev.tps != null || ev.outputTokens > 0 || ev.cacheHitPct != null;
    if (kept) {
      recentCandidates.push({
        ev,
        turnStart: Boolean(gen?.turnStart) || carriedTurnStart,
        turnEnd: Boolean(gen?.turnEnd),
      });
      carriedTurnStart = false;
    } else {
      if (gen?.turnStart) carriedTurnStart = true;
      if (gen?.turnEnd && recentCandidates.length > 0) {
        recentCandidates[recentCandidates.length - 1].turnEnd = true;
      }
    }
  }
  const seriesStartIdx = Math.max(0, recentCandidates.length - MAX_SESSION_CHART_POINTS);
  const windowRows = recentCandidates.slice(seriesStartIdx);
  const recentSeries: SessionChartPoint[] = windowRows.map(({ ev, turnStart, turnEnd }, index) => ({
    idx: seriesStartIdx + index,
    timestampMs: ev.timestampMs,
    tps: ev.tps,
    tpsMode: ev.tpsMode,
    cacheHitPct: ev.cacheHitPct,
    outputTokens: ev.outputTokens,
    inputTokens: ev.inputTokens,
    cacheReadTokens: ev.cacheReadTokens,
    ttftMs: ev.ttftMs,
    retries: ev.retries,
    error: ev.error,
    responseModel: ev.responseModel,
    routingKind: ev.routingKind,
    routingBadge: ev.routingBadge,
    variantSwitched: ev.variantSwitched,
    effort: ev.effort,
    compacted: ev.compacted,
    turnStart,
    turnEnd,
  }));

  const lastGen = data.generations[data.generations.length - 1] ?? null;
  const lastRow = syntheticRows[syntheticRows.length - 1] ?? null;
  const lastPoint = recentSeries[recentSeries.length - 1] ?? null;
  const latestPrimaryResponseModel = (() => {
    for (let i = syntheticRows.length - 1; i >= 0; i -= 1) {
      const rm = syntheticRows[i]?.responseModel?.trim();
      if (rm && rm !== "Unknown" && !/^compactor$/i.test(rm)) return rm;
    }
    for (let i = syntheticRows.length - 1; i >= 0; i -= 1) {
      const rm = syntheticRows[i]?.responseModel?.trim();
      if (rm && rm !== "Unknown") return rm;
    }
    return "";
  })();
  const latestResponseModel =
    latestPrimaryResponseModel ||
    distinctResponseModels[distinctResponseModels.length - 1] ||
    fallbackRequested ||
    "Unknown";
  const requestedModel = fallbackRequested || lastRow?.model || latestResponseModel;

  const contextUsed =
    data.contextUsedTokens ??
    lastGen?.contextUsedTokens ??
    (lastGen ? toFiniteNumber(lastGen.inputTokens) + toFiniteNumber(lastGen.cacheReadTokens) : null);
  const contextMax =
    data.contextMaxTokens ??
    lastGen?.contextMaxTokens ??
    inferContextWindowTokens(latestResponseModel || requestedModel, contextUsed);

  const ttftSummary = summarizeTtftValues(ttfts);
  const cacheSavingsUsd = estimateCacheSavingsUsd(
    syntheticRows.map((ev) => ({
      model: ev.model,
      responseModel: ev.responseModel,
      timestampMs: ev.timestampMs,
      cacheReadTokens: ev.cacheReadTokens,
    })),
    { pricingMode },
  );

  // Strip routing prefixes on byResponseModel for clean non-AGY display; ensure all rows say "matched"
  const byResponseModel = summarizeResponseModelsFlat(syntheticRows).map((item) => ({
    ...item,
    routingKind: "matched" as const,
    routingBadge: "",
  }));
  const byEffort = summarizeEfforts(syntheticRows);
  let latestEffort = "";
  for (let i = syntheticRows.length - 1; i >= 0; i--) {
    if (syntheticRows[i].effort) {
      latestEffort = syntheticRows[i].effort;
      break;
    }
  }
  if (!latestEffort) latestEffort = fallbackEffort;

  const resolvedModelTimeMs =
    modelTimeMs > 0 ? Math.round(modelTimeMs) : data.modelTimeMsOverride && data.modelTimeMsOverride > 0 ? Math.round(data.modelTimeMsOverride) : null;

  let lastGenTimestampMs: number | null = null;
  for (const row of syntheticRows) {
    if (typeof row.timestampMs === "number" && Number.isFinite(row.timestampMs) && row.timestampMs > 0) {
      if (lastGenTimestampMs == null || row.timestampMs > lastGenTimestampMs) {
        lastGenTimestampMs = row.timestampMs;
      }
    }
  }
  const overrideActivityMs = toPositiveNumber(data.lastActivityMsOverride);
  const lastActivityMs =
    lastGenTimestampMs != null && overrideActivityMs != null
      ? Math.max(Math.round(lastGenTimestampMs), Math.round(overrideActivityMs))
      : lastGenTimestampMs != null
        ? Math.round(lastGenTimestampMs)
        : overrideActivityMs != null
          ? Math.round(overrideActivityMs)
          : null;

  return {
    agentId: data.agentId,
    conversationId: data.conversationId,
    provider: data.provider,
    providerLabel: formatProviderDisplayName(data.provider),
    telemetryTier: data.generations.length > 0 ? data.telemetryTier : "basic",
    supportsDashboard: data.supportsDashboard ?? false,
    source: data.source,
    turnCount: data.turnCount,
    stepCount: data.stepCount,
    requestedModel,
    latestResponseModel,
    routingKind: "matched",
    routingBadge: "",
    variantSwitched: distinctResponseModels.length > 1,
    distinctResponseModels,
    totalTokens,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    thinkingTokens,
    responseTokens: Math.max(0, outputTokens - thinkingTokens),
    cacheHitPct,
    costUsd: pricedCount > 0 ? costUsd : null,
    cacheSavingsUsd,
    avgTps,
    peakTps,
    latestTps: lastPoint?.tps ?? null,
    latestTpsMode: lastPoint?.tpsMode ?? null,
    latestOutputTokens: lastPoint?.outputTokens ?? lastRow?.outputTokens ?? 0,
    latestTtftMs: lastPoint?.ttftMs ?? lastRow?.ttftMs ?? null,
    latestRetries: lastPoint?.retries ?? lastRow?.retries ?? 0,
    recentSeries,
    requests: syntheticRows.length,
    successCount,
    errorCount,
    retryCount,
    toolCount: data.toolCount,
    modelTimeMs: resolvedModelTimeMs,
    toolTimeMs: data.toolTimeMs,
    avgTtftMs: ttftSummary.avgTtftMs,
    p50TtftMs: ttftSummary.p50TtftMs,
    p90TtftMs: ttftSummary.p90TtftMs,
    latestEffort,
    byEffort,
    byResponseModel,
    context: buildContextBreakdown(contextUsed, contextMax, data.compactionCount ?? 0),
    subagents: data.subagents ?? null,
    lastActivityMs,
    updatedAtMs: Date.now(),
  };
}
