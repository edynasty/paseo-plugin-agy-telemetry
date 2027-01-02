import { homedir } from "node:os";
import { join } from "node:path";
import { extractEffortFromModel } from "../../shared/analytics-math";
import type { SessionTelemetrySnapshot } from "../../shared/contracts";
import type { PricingMode } from "../../shared/pricing";
import { loadSqliteModule, withReadOnlySqlite } from "../database";
import {
  buildProviderTelemetrySnapshot,
  createBoundedCache,
  getSqliteFileStamp,
  parseIsoOrEpochMs,
  toFiniteNumber,
  toPositiveNumber,
  type NormalizedGeneration,
  type SqliteModule,
} from "./builder";

interface DevinParsedSession {
  sessionModel: string;
  turnCount: number;
  stepCount: number;
  toolCount: number;
  compactionCount: number;
  subagentCount: number;
  generations: NormalizedGeneration[];
}

const sessionCache = createBoundedCache<DevinParsedSession>(128);

export function clearDevinCache(): void {
  sessionCache.clear();
}

export function getDefaultDevinDbPath(): string {
  return join(homedir(), ".local", "share", "devin", "cli", "sessions.db");
}

function queryDevinParsedSession(
  sqlite: SqliteModule,
  dbPath: string,
  sessionId: string,
): DevinParsedSession | null {
  const preStamp = getSqliteFileStamp(dbPath);
  if (!preStamp) return null;
  const cacheHit = sessionCache.get(`${dbPath}|${preStamp}|${sessionId}`);
  if (cacheHit) return cacheHit;

  const res = withReadOnlySqlite(sqlite, dbPath, (db, snapshotStamp) => {
    const stampKey = `${dbPath}|${snapshotStamp}|${sessionId}`;
    const insideHit = sessionCache.get(stampKey);
    if (insideHit) return insideHit;

    const sessionRow = db
      .prepare("SELECT model, agent_mode, last_activity_at, metadata FROM sessions WHERE id = ?")
      .get(sessionId) as { model?: unknown } | undefined;
    if (!sessionRow) return null;

    const sessionModel = String(sessionRow.model || "").trim();

    const rows = db
      .prepare("SELECT node_id, created_at, chat_message FROM message_nodes WHERE session_id = ? ORDER BY node_id ASC")
      .all(sessionId) as Array<{ node_id: number; created_at: unknown; chat_message: string }>;

    const subRow = db
      .prepare("SELECT COUNT(*) AS cnt FROM subagent_heads WHERE session_id = ?")
      .get(sessionId) as { cnt?: unknown } | undefined;
    const subagentCount = toFiniteNumber(subRow?.cnt);

    const toolRow = db
      .prepare("SELECT COUNT(*) AS cnt FROM tool_call_state WHERE session_id = ?")
      .get(sessionId) as { cnt?: unknown } | undefined;
    const toolStateCount = toFiniteNumber(toolRow?.cnt);

    const explicitUserIds = new Set<string>();
    const allUserIds = new Set<string>();
    const distinctStepIds = new Set<string>();
    const fallbackToolIds = new Set<string>();
    const assistantByKey = new Map<string, { score: number; gen: NormalizedGeneration }>();
    let pendingTurnStart = false;
    let lastAssistantKey: string | null = null;

    for (const row of rows) {
      let cm: Record<string, unknown>;
      try {
        cm = JSON.parse(row.chat_message) as Record<string, unknown>;
      } catch {
        continue;
      }

      const role = String(cm.role || "");
      const meta =
        cm.metadata && typeof cm.metadata === "object"
          ? (cm.metadata as Record<string, unknown>)
          : {};
      const msgId = typeof cm.message_id === "string" && cm.message_id ? cm.message_id : `node_${row.node_id}`;

      if (role !== "system") {
        distinctStepIds.add(msgId);
      }

      if (role === "user") {
        allUserIds.add(msgId);
        if (meta.is_user_input === true) explicitUserIds.add(msgId);
        pendingTurnStart = true;
        if (lastAssistantKey) {
          const prevAsst = assistantByKey.get(lastAssistantKey);
          if (prevAsst) prevAsst.gen.turnEnd = true;
        }
        continue;
      }

      if (role === "tool") {
        fallbackToolIds.add(msgId);
        continue;
      }

      if (role !== "assistant") continue;

      const metrics =
        meta.metrics && typeof meta.metrics === "object"
          ? (meta.metrics as Record<string, unknown>)
          : null;
      const finishReason = String(meta.finish_reason || "");
      const isError = finishReason === "error";
      if (!metrics && !isError) continue;

      const dedupKey = String(meta.request_id || cm.message_id || `node_${row.node_id}`);
      const inTok = toFiniteNumber(metrics?.input_tokens);
      const cacheCreate = toFiniteNumber(metrics?.cache_creation_tokens);
      const cacheRead = toFiniteNumber(metrics?.cache_read_tokens);
      const outTok = toFiniteNumber(metrics?.output_tokens);
      const contextIn =
        toPositiveNumber(metrics?.context_input_tokens) ??
        (inTok + cacheCreate + cacheRead > 0 ? inTok + cacheCreate + cacheRead : null);

      const ttftMs = toPositiveNumber(metrics?.ttft_ms);
      const durationMs = toPositiveNumber(metrics?.total_time_ms);
      const streamingMs =
        durationMs != null && ttftMs != null && durationMs > ttftMs ? durationMs - ttftMs : null;
      const nativeTps = toPositiveNumber(metrics?.tokens_per_sec);
      const timestampMs =
        parseIsoOrEpochMs(meta.created_at) ??
        parseIsoOrEpochMs(meta.started_generation_at) ??
        parseIsoOrEpochMs(row.created_at);

      const rawGenModel = String(meta.generation_model || "").trim();
      const responseModel = rawGenModel || sessionModel || "Unknown";
      const isCompactor = rawGenModel.toLowerCase() === "compactor";
      const effort = isCompactor
        ? ""
        : extractEffortFromModel(rawGenModel, rawGenModel ? "" : sessionModel);

      const prev = assistantByKey.get(dedupKey);
      const turnStart = prev
        ? Boolean(prev.gen.turnStart)
        : !isCompactor && (pendingTurnStart || assistantByKey.size === 0);
      if (!prev && !isCompactor && pendingTurnStart) {
        pendingTurnStart = false;
      }
      const normFinish = finishReason.trim().toLowerCase();
      const turnEnd =
        (!isCompactor && (normFinish === "stop" || normFinish === "end_turn")) ||
        Boolean(prev?.gen.turnEnd);

      const gen: NormalizedGeneration = {
        id: dedupKey,
        timestampMs,
        requestedModel: sessionModel || responseModel,
        responseModel,
        effort,
        compacted: isCompactor,
        turnStart,
        turnEnd,
        inputTokens: inTok + cacheCreate,
        cacheReadTokens: cacheRead,
        outputTokens: outTok,
        ttftMs,
        streamingMs,
        durationMs,
        nativeTps,
        status: isError ? "error" : "success",
        error: isError ? finishReason : "",
        contextUsedTokens: contextIn,
      };

      const score = outTok + (contextIn ?? 0) + (metrics ? 1 : 0);
      if (!prev || score >= prev.score) {
        assistantByKey.set(dedupKey, { score, gen });
      } else if (turnEnd) {
        prev.gen.turnEnd = true;
      }
      if (!isCompactor) {
        lastAssistantKey = dedupKey;
      }
    }

    const generations = [...assistantByKey.values()].map((item) => item.gen);
    const compactionCount = generations.filter((g) => g.compacted).length;
    const turnCount = explicitUserIds.size > 0 ? explicitUserIds.size : allUserIds.size;

    const parsed: DevinParsedSession = {
      sessionModel,
      turnCount,
      stepCount: distinctStepIds.size || rows.length,
      toolCount: toolStateCount > 0 ? toolStateCount : fallbackToolIds.size,
      compactionCount,
      subagentCount,
      generations,
    };
    sessionCache.set(stampKey, parsed);
    return parsed;
  });

  return res;
}

export function readDevinSessionTelemetry(input: {
  agentId: string;
  sessionId: string | null;
  provider: string;
  model: string | null;
  effort?: string | null;
  pricingMode: PricingMode;
  dbPath?: string;
  sqlite?: SqliteModule | null;
}): SessionTelemetrySnapshot | null {
  if (!input.sessionId) return null;
  const sqlite = input.sqlite !== undefined ? input.sqlite : loadSqliteModule();
  if (!sqlite) return null;

  const dbPath = input.dbPath ?? getDefaultDevinDbPath();
  const parsed = queryDevinParsedSession(sqlite, dbPath, input.sessionId);
  if (!parsed || (parsed.generations.length === 0 && parsed.turnCount === 0)) return null;

  const fallbackModel = parsed.sessionModel || String(input.model || "").trim() || "Unknown";
  return buildProviderTelemetrySnapshot({
    agentId: input.agentId,
    conversationId: input.sessionId,
    provider: input.provider || "devin",
    source: "devin",
    telemetryTier: "full",
    supportsDashboard: false,
    requestedModel: fallbackModel,
    fallbackEffort: input.effort,
    turnCount: Math.max(parsed.turnCount, parsed.generations.length > 0 ? 1 : 0),
    stepCount: parsed.stepCount,
    toolCount: parsed.toolCount,
    toolTimeMs: null,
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
