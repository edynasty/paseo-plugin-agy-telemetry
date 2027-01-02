import { homedir } from "node:os";
import { join } from "node:path";
import { extractEffortFromModel, normalizeEffort } from "../../shared/analytics-math";
import type { SessionTelemetrySnapshot } from "../../shared/contracts";
import type { PricingMode } from "../../shared/pricing";
import { loadSqliteModule, withReadOnlySqlite } from "../database";
import {
  buildProviderTelemetrySnapshot,
  createBoundedCache,
  getSqliteFileStamp,
  mergeIntervalsDuration,
  parseIsoOrEpochMs,
  toFiniteNumber,
  toPositiveNumber,
  type NormalizedGeneration,
  type SqliteModule,
} from "./builder";

interface OpenCodeParsedSession {
  turnCount: number;
  stepCount: number;
  toolCount: number;
  compactionCount: number;
  subagentCount: number;
  toolTimeMs: number | null;
  generations: NormalizedGeneration[];
}

const sessionCache = createBoundedCache<OpenCodeParsedSession>(128);

export function clearOpenCodeCache(): void {
  sessionCache.clear();
}

export function getDefaultOpenCodeDbPath(): string {
  return join(homedir(), ".local", "share", "opencode", "opencode.db");
}

function queryOpenCodeParsedSession(
  sqlite: SqliteModule,
  dbPath: string,
  sessionId: string,
  fallbackModel: string,
): OpenCodeParsedSession | null {
  const preStamp = getSqliteFileStamp(dbPath);
  if (!preStamp) return null;
  const cacheHit = sessionCache.get(`${dbPath}|${preStamp}|${sessionId}`);
  if (cacheHit) return cacheHit;

  return withReadOnlySqlite(sqlite, dbPath, (db, snapshotStamp) => {
    const stampKey = `${dbPath}|${snapshotStamp}|${sessionId}`;
    const insideHit = sessionCache.get(stampKey);
    if (insideHit) return insideHit;

    const msgRows = db
      .prepare("SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC")
      .all(sessionId) as Array<{ id: string; time_created: number; data: string }>;
    if (!msgRows.length) return null;

    const partRows = db
      .prepare("SELECT message_id, time_created, data FROM part WHERE session_id = ? ORDER BY time_created ASC")
      .all(sessionId) as Array<{ message_id?: string | null; time_created?: number | null; data: string }>;

    const subRow = db
      .prepare("SELECT COUNT(*) AS cnt FROM session WHERE parent_id = ?")
      .get(sessionId) as { cnt?: unknown } | undefined;
    const subagentCount = toFiniteNumber(subRow?.cnt);

    let turnCount = 0;
    let lastUserVariant = "";
    let pendingTurnStart = false;
    const generations: NormalizedGeneration[] = [];

    for (const row of msgRows) {
      let d: Record<string, unknown>;
      try {
        d = JSON.parse(row.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      const role = String(d.role || "");
      if (role === "user") {
        turnCount += 1;
        lastUserVariant = normalizeEffort(typeof d.variant === "string" ? d.variant : "");
        pendingTurnStart = true;
        if (generations.length > 0) {
          generations[generations.length - 1].turnEnd = true;
        }
        continue;
      }
      if (role !== "assistant") continue;

      const tokens =
        d.tokens && typeof d.tokens === "object"
          ? (d.tokens as Record<string, unknown>)
          : null;
      const isError = Boolean(d.error);
      if (!tokens && !isError) continue;

      const cache =
        tokens?.cache && typeof tokens.cache === "object"
          ? (tokens.cache as Record<string, unknown>)
          : null;

      const inputRaw = toFiniteNumber(tokens?.input);
      const cacheWrite = toFiniteNumber(cache?.write);
      const cacheRead = toFiniteNumber(cache?.read);
      const outputRaw = toFiniteNumber(tokens?.output);
      const reasoning = toFiniteNumber(tokens?.reasoning);
      const totalRaw = toFiniteNumber(tokens?.total);

      const separateReasoning =
        reasoning > 0 && totalRaw >= inputRaw + cacheWrite + cacheRead + outputRaw + reasoning;
      const outputTokens = separateReasoning ? outputRaw + reasoning : outputRaw;

      const timeObj =
        d.time && typeof d.time === "object" ? (d.time as Record<string, unknown>) : null;
      const startMs = parseIsoOrEpochMs(timeObj?.created) ?? parseIsoOrEpochMs(row.time_created);
      const endMs = parseIsoOrEpochMs(timeObj?.completed);
      const durationMs =
        startMs != null && endMs != null && endMs > startMs && endMs - startMs <= 3_600_000
          ? endMs - startMs
          : null;

      const modelId = String(d.modelID || "").trim() || fallbackModel || "Unknown";
      const effort =
        normalizeEffort(typeof d.variant === "string" ? d.variant : "") ||
        lastUserVariant ||
        extractEffortFromModel(modelId);
      const errText =
        typeof d.error === "string"
          ? d.error
          : d.error && typeof d.error === "object"
            ? String((d.error as Record<string, unknown>).message || "error")
            : "";

      const turnStart = pendingTurnStart || generations.length === 0;
      pendingTurnStart = false;
      const finish = typeof d.finish === "string" ? d.finish.trim().toLowerCase() : "";
      const turnEnd = finish === "stop" || finish === "end_turn";

      generations.push({
        id: row.id,
        timestampMs: endMs ?? startMs,
        requestedModel: modelId,
        responseModel: modelId,
        effort,
        turnStart,
        turnEnd,
        inputTokens: inputRaw + cacheWrite,
        cacheReadTokens: cacheRead,
        outputTokens,
        thinkingTokens: reasoning,
        durationMs,
        costUsd: toPositiveNumber(d.cost),
        status: isError ? "error" : "success",
        error: errText,
      });
    }

    let stepCount = msgRows.length;
    let toolCount = 0;
    let compactionCount = 0;
    const toolIntervals: Array<[number, number]> = [];
    const genById = new Map<string, NormalizedGeneration>(generations.map((g) => [g.id, g]));
    const unmatchedCompactionTimes: number[] = [];

    for (const partRow of partRows) {
      let p: Record<string, unknown>;
      try {
        p = JSON.parse(partRow.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      const pType = String(p.type || "");
      if (pType === "tool") {
        toolCount += 1;
        stepCount += 1;
        const state =
          p.state && typeof p.state === "object" ? (p.state as Record<string, unknown>) : null;
        const timeObj =
          state?.time && typeof state.time === "object"
            ? (state.time as Record<string, unknown>)
            : null;
        const tStart = parseIsoOrEpochMs(timeObj?.start);
        const tEnd = parseIsoOrEpochMs(timeObj?.end);
        if (tStart != null && tEnd != null && tEnd > tStart) {
          toolIntervals.push([tStart, tEnd]);
        }
      } else if (pType === "compaction") {
        compactionCount += 1;
        const directGen = partRow.message_id ? genById.get(partRow.message_id) : undefined;
        if (directGen) {
          directGen.compacted = true;
        } else {
          const partMs = parseIsoOrEpochMs(partRow.time_created);
          if (partMs != null) unmatchedCompactionTimes.push(partMs);
        }
      }
    }

    for (const partMs of unmatchedCompactionTimes) {
      const nextGen = generations.find((g) => g.timestampMs != null && g.timestampMs >= partMs);
      if (nextGen) nextGen.compacted = true;
    }

    const parsed: OpenCodeParsedSession = {
      turnCount,
      stepCount,
      toolCount,
      compactionCount,
      subagentCount,
      toolTimeMs: mergeIntervalsDuration(toolIntervals),
      generations,
    };
    sessionCache.set(stampKey, parsed);
    return parsed;
  });
}

export function readOpenCodeSessionTelemetry(input: {
  agentId: string;
  sessionId: string | null;
  model: string | null;
  effort?: string | null;
  pricingMode: PricingMode;
  dbPath?: string;
  sqlite?: SqliteModule | null;
}): SessionTelemetrySnapshot | null {
  if (!input.sessionId) return null;
  const sqlite = input.sqlite !== undefined ? input.sqlite : loadSqliteModule();
  if (!sqlite) return null;

  const fallbackModel = String(input.model || "").trim() || "Unknown";
  const dbPath = input.dbPath ?? getDefaultOpenCodeDbPath();
  const parsed = queryOpenCodeParsedSession(sqlite, dbPath, input.sessionId, fallbackModel);
  if (!parsed || (parsed.generations.length === 0 && parsed.turnCount === 0)) return null;

  return buildProviderTelemetrySnapshot({
    agentId: input.agentId,
    conversationId: input.sessionId,
    provider: "opencode",
    source: "opencode",
    telemetryTier: "standard",
    supportsDashboard: false,
    requestedModel: fallbackModel,
    fallbackEffort: input.effort,
    turnCount: Math.max(parsed.turnCount, parsed.generations.length > 0 ? 1 : 0),
    stepCount: parsed.stepCount,
    toolCount: parsed.toolCount,
    toolTimeMs: parsed.toolTimeMs,
    compactionCount: parsed.compactionCount,
    subagents:
      parsed.subagentCount > 0
        ? {
            count: parsed.subagentCount,
            requests: 0,
            errorCount: 0,
            totalTokens: 0,
            costUsd: null,
          }
        : null,
    generations: parsed.generations,
    pricingMode: input.pricingMode,
  });
}
