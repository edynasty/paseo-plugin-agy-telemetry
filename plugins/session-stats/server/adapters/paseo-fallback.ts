import { homedir } from "node:os";
import { join } from "node:path";
import type { SessionTelemetrySnapshot } from "../../shared/contracts";
import type { PricingMode } from "../../shared/pricing";
import { loadSqliteModule, withReadOnlySqlite } from "../database";
import {
  buildProviderTelemetrySnapshot,
  createBoundedCache,
  getSqliteFileStamp,
  inferContextWindowTokens,
  parseIsoOrEpochMs,
  toFiniteNumber,
  toPositiveNumber,
  type NormalizedGeneration,
  type SqliteModule,
} from "./builder";

export interface PaseoLastUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalCostUsd?: number;
  contextWindowMaxTokens?: number;
  contextWindowUsedTokens?: number;
}

interface TurnTimerEntry {
  activeStartMs: number | null;
  completedModelMs: number;
  completedTurns: number;
  failedTurns: number;
  lastTurnEndMs: number | null;
}

interface PaseoTimelineStats {
  turnCount: number;
  stepCount: number;
  toolCount: number;
  errorCount: number;
  compactionCount: number;
  toolTimeMs: number | null;
  timelineModelMs: number | null;
  lastTimestampMs: number | null;
  lastModelTimestampMs: number | null;
}

const MAX_TURN_ENTRIES = 512;
const turnTimers = new Map<string, TurnTimerEntry>();
const timelineCache = createBoundedCache<PaseoTimelineStats>(128);

export function recordTurnStart(agentId: string, nowMs = Date.now()): void {
  if (!agentId) return;
  const existing = turnTimers.get(agentId) ?? {
    activeStartMs: null,
    completedModelMs: 0,
    completedTurns: 0,
    failedTurns: 0,
    lastTurnEndMs: null,
  };
  existing.activeStartMs = nowMs;
  turnTimers.delete(agentId);
  turnTimers.set(agentId, existing);
  if (turnTimers.size > MAX_TURN_ENTRIES) {
    const oldest = turnTimers.keys().next().value;
    if (oldest !== undefined) turnTimers.delete(oldest);
  }
}

export function recordTurnEnd(agentId: string, nowMs = Date.now(), failed = false): void {
  if (!agentId) return;
  const existing = turnTimers.get(agentId);
  if (!existing) {
    if (!failed && Number.isFinite(nowMs) && nowMs > 0) {
      turnTimers.set(agentId, {
        activeStartMs: null,
        completedModelMs: 0,
        completedTurns: 1,
        failedTurns: 0,
        lastTurnEndMs: nowMs,
      });
      if (turnTimers.size > MAX_TURN_ENTRIES) {
        const oldest = turnTimers.keys().next().value;
        if (oldest !== undefined) turnTimers.delete(oldest);
      }
    }
    return;
  }
  if (existing.activeStartMs != null && nowMs > existing.activeStartMs) {
    const delta = Math.min(3_600_000, nowMs - existing.activeStartMs);
    existing.completedModelMs += delta;
  }
  existing.activeStartMs = null;
  existing.completedTurns += 1;
  if (failed) existing.failedTurns += 1;
  else if (Number.isFinite(nowMs) && nowMs > 0) existing.lastTurnEndMs = nowMs;
}

export function clearTurnTracker(): void {
  turnTimers.clear();
  timelineCache.clear();
}

export function getDefaultPaseoDbPath(): string {
  return join(homedir(), ".paseo", "paseo.db");
}

function readTimelineStats(
  sqlite: SqliteModule,
  dbPath: string,
  agentId: string,
): PaseoTimelineStats | null {
  const preStamp = getSqliteFileStamp(dbPath);
  if (!preStamp) return null;
  const cacheHit = timelineCache.get(`${dbPath}|${preStamp}|${agentId}`);
  if (cacheHit) return cacheHit;

  return withReadOnlySqlite(sqlite, dbPath, (db, snapshotStamp) => {
    const stampKey = `${dbPath}|${snapshotStamp}|${agentId}`;
    const insideHit = timelineCache.get(stampKey);
    if (insideHit) return insideHit;

    const scope = db
      .prepare("SELECT id FROM timeline_scopes WHERE agent_id = ? AND subagent_id IS NULL LIMIT 1")
      .get(agentId) as { id?: number } | undefined;
    if (!scope || scope.id == null) return null;

    const rows = db
      .prepare(
        "SELECT item_type, turn_id, row FROM timeline_rows WHERE scope_id = ? AND retired_by IS NULL ORDER BY seq_start ASC",
      )
      .all(scope.id) as Array<{ item_type: string; turn_id: string | null; row: string }>;

    let userMessages = 0;
    const distinctTurns = new Set<string>();
    let toolCount = 0;
    let errorCount = 0;
    let compactionCount = 0;
    let toolTimeSum = 0;
    let hasToolTime = false;
    let lastTimestampMs: number | null = null;
    let lastModelTimestampMs: number | null = null;
    const turnBounds = new Map<string, { min: number; max: number }>();

    for (const r of rows) {
      if (r.turn_id) distinctTurns.add(r.turn_id);
      if (r.item_type === "user_message") userMessages += 1;
      else if (r.item_type === "tool_call") toolCount += 1;
      else if (r.item_type === "error") errorCount += 1;
      else if (r.item_type === "compaction") compactionCount += 1;

      const isModelRow =
        r.item_type === "assistant_message" ||
        r.item_type === "reasoning" ||
        r.item_type === "thinking" ||
        r.item_type === "tool_call" ||
        r.item_type === "todo" ||
        r.item_type === "compaction";

      if (r.row && (isModelRow || r.turn_id)) {
        try {
          const parsedRow = JSON.parse(r.row) as Record<string, unknown>;
          const ts = parseIsoOrEpochMs(parsedRow.timestamp);
          if (ts != null) {
            lastTimestampMs = lastTimestampMs == null || ts > lastTimestampMs ? ts : lastTimestampMs;
            if (isModelRow) {
              lastModelTimestampMs =
                lastModelTimestampMs == null || ts > lastModelTimestampMs ? ts : lastModelTimestampMs;
            }
            if (r.turn_id) {
              const b = turnBounds.get(r.turn_id);
              if (!b) turnBounds.set(r.turn_id, { min: ts, max: ts });
              else {
                if (ts < b.min) b.min = ts;
                if (ts > b.max) b.max = ts;
              }
            }
          }
          if (r.item_type === "tool_call") {
            const item =
              parsedRow.item && typeof parsedRow.item === "object"
                ? (parsedRow.item as Record<string, unknown>)
                : null;
            const detail =
              item?.detail && typeof item.detail === "object"
                ? (item.detail as Record<string, unknown>)
                : null;
            const dMs =
              toPositiveNumber(detail?.durationMs) ??
              (toPositiveNumber(detail?.durationSeconds) != null
                ? toPositiveNumber(detail?.durationSeconds)! * 1000
                : null);
            if (dMs != null) {
              toolTimeSum += dMs;
              hasToolTime = true;
            }
          }
        } catch {
          /* ignore unparseable row payload */
        }
      }
    }

    let timelineModelMs = 0;
    for (const b of turnBounds.values()) {
      const span = b.max - b.min;
      if (span > 0 && span <= 3_600_000) timelineModelMs += span;
    }

    const stats: PaseoTimelineStats = {
      turnCount: userMessages > 0 ? userMessages : distinctTurns.size,
      stepCount: rows.length,
      toolCount,
      errorCount,
      compactionCount,
      toolTimeMs: hasToolTime ? Math.round(toolTimeSum) : null,
      timelineModelMs: timelineModelMs > 0 ? Math.round(timelineModelMs) : null,
      lastTimestampMs,
      lastModelTimestampMs,
    };
    timelineCache.set(stampKey, stats);
    return stats;
  });
}

export function readPaseoFallbackTelemetry(input: {
  agentId: string;
  provider: string;
  model: string | null;
  effort?: string | null;
  lastUsage: PaseoLastUsage | null;
  pricingMode: PricingMode;
  supportsDashboard?: boolean;
  fallbackUpdatedAtMs?: number | null;
  dbPath?: string;
  sqlite?: SqliteModule | null;
}): SessionTelemetrySnapshot | null {
  const sqlite = input.sqlite !== undefined ? input.sqlite : loadSqliteModule();
  const dbPath = input.dbPath ?? getDefaultPaseoDbPath();
  const stats = sqlite ? readTimelineStats(sqlite, dbPath, input.agentId) : null;

  const timer = turnTimers.get(input.agentId);
  const liveModelMs = timer
    ? timer.completedModelMs +
      (timer.activeStartMs != null ? Math.min(3_600_000, Math.max(0, Date.now() - timer.activeStartMs)) : 0)
    : 0;

  const u = input.lastUsage;
  const rawIn = toFiniteNumber(u?.inputTokens);
  const cacheRead = toFiniteNumber(u?.cachedInputTokens);
  const outTok = toFiniteNumber(u?.outputTokens);
  const hasUsage = rawIn > 0 || cacheRead > 0 || outTok > 0 || (u?.totalCostUsd ?? 0) > 0;

  const turnCount = Math.max(stats?.turnCount ?? 0, timer?.completedTurns ?? 0, hasUsage ? 1 : 0);
  const stepCount = stats?.stepCount ?? 0;

  if (turnCount === 0 && stepCount === 0 && !hasUsage && liveModelMs <= 0) {
    return null;
  }

  const modelName = String(input.model || "").trim() || "Unknown";
  const modelTimeMs =
    liveModelMs > 0 ? liveModelMs : stats?.timelineModelMs ?? null;

  const primaryActivityCandidates = [
    stats?.lastModelTimestampMs ?? null,
    timer?.lastTurnEndMs ?? null,
  ].filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
  const resolvedLastActivityMs =
    primaryActivityCandidates.length > 0
      ? Math.max(...primaryActivityCandidates)
      : hasUsage
        ? (stats?.lastTimestampMs ?? toPositiveNumber(input.fallbackUpdatedAtMs) ?? null)
        : null;

  const generations: NormalizedGeneration[] = [];
  if (hasUsage) {
    // When rawIn >= cacheRead, providers typically include cachedInputTokens inside inputTokens
    // (both single-turn and cumulative multi-step ACP/OpenAI/DeepSeek usage). Only treat them as
    // disjoint (Anthropic-style split) when contextWindowUsedTokens closely matches rawIn + cacheRead.
    const usedCtx = toPositiveNumber(u?.contextWindowUsedTokens);
    const splitMatchesCtx =
      usedCtx != null &&
      Math.abs(usedCtx - (rawIn + cacheRead)) < Math.abs(usedCtx - rawIn) &&
      usedCtx >= rawIn + cacheRead * 0.75;
    const inputIncludesCached = cacheRead > 0 && rawIn >= cacheRead && !splitMatchesCtx;
    const nonCachedIn = inputIncludesCached ? Math.max(0, rawIn - cacheRead) : rawIn;

    const contextUsed = usedCtx ?? (nonCachedIn + cacheRead > 0 ? nonCachedIn + cacheRead : null);
    generations.push({
      id: "paseo-last-usage",
      timestampMs: resolvedLastActivityMs,
      requestedModel: modelName,
      responseModel: modelName,
      inputTokens: nonCachedIn,
      cacheReadTokens: cacheRead,
      outputTokens: outTok,
      durationMs: turnCount <= 1 ? modelTimeMs : null,
      costUsd: toPositiveNumber(u?.totalCostUsd),
      status: stats && stats.errorCount > 0 ? "error" : "success",
      contextUsedTokens: contextUsed,
      contextMaxTokens: toPositiveNumber(u?.contextWindowMaxTokens) ?? inferContextWindowTokens(modelName, contextUsed),
    });
  }

  const contextUsed =
    toPositiveNumber(u?.contextWindowUsedTokens) ??
    (hasUsage && rawIn + cacheRead > 0 ? rawIn : null);
  const contextMax =
    toPositiveNumber(u?.contextWindowMaxTokens) ?? inferContextWindowTokens(modelName, contextUsed);

  const snap = buildProviderTelemetrySnapshot({
    agentId: input.agentId,
    conversationId: input.agentId,
    provider: input.provider || "paseo",
    source: "paseo",
    telemetryTier: hasUsage ? "standard" : "basic",
    supportsDashboard: input.supportsDashboard ?? false,
    requestedModel: modelName,
    fallbackEffort: input.effort,
    turnCount,
    stepCount,
    toolCount: stats?.toolCount ?? 0,
    toolTimeMs: stats?.toolTimeMs ?? null,
    modelTimeMsOverride: modelTimeMs,
    lastActivityMsOverride: resolvedLastActivityMs,
    compactionCount: stats?.compactionCount ?? 0,
    contextUsedTokens: contextUsed,
    contextMaxTokens: contextMax,
    generations,
    pricingMode: input.pricingMode,
  });

  if (!hasUsage && stats && stats.errorCount > 0) {
    snap.errorCount = stats.errorCount;
  }
  return snap;
}
