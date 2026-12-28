import type { SessionTelemetrySnapshot } from "../../shared/contracts";
import type { PricingMode } from "../../shared/pricing";
import { clearClaudeCache, readClaudeSessionTelemetry } from "./claude";
import { clearCodexCache, readCodexSessionTelemetry } from "./codex";
import { clearDevinCache, readDevinSessionTelemetry } from "./devin";
import { clearLumenCortexCache, readLumenCortexSessionTelemetry } from "./lumencortex";
import { clearOmpCache, readOmpSessionTelemetry } from "./omp";
import { clearOpenCodeCache, readOpenCodeSessionTelemetry } from "./opencode";
import { clearTurnTracker, readPaseoFallbackTelemetry, type PaseoLastUsage } from "./paseo-fallback";

export { clearTurnTracker, recordTurnEnd, recordTurnStart, readPaseoFallbackTelemetry } from "./paseo-fallback";
export type { PaseoLastUsage } from "./paseo-fallback";

function extractPersistenceIds(persistence: unknown): {
  sessionId: string | null;
  nativeHandle: string | null;
  threadId: string | null;
  model: string | null;
  cwd: string | null;
} {
  if (!persistence) {
    return { sessionId: null, nativeHandle: null, threadId: null, model: null, cwd: null };
  }
  if (typeof persistence === "string") {
    const trimmed = persistence.trim();
    return { sessionId: trimmed || null, nativeHandle: trimmed || null, threadId: null, model: null, cwd: null };
  }
  if (typeof persistence !== "object") {
    return { sessionId: null, nativeHandle: null, threadId: null, model: null, cwd: null };
  }

  const record = persistence as Record<string, unknown>;
  const meta =
    record.metadata && typeof record.metadata === "object"
      ? (record.metadata as Record<string, unknown>)
      : undefined;

  let pluginSessionId: string | null = null;
  const pluginData = (meta?.pluginProviderPersistence as { data?: Record<string, unknown> } | undefined)?.data;
  if (typeof pluginData?.sessionId === "string" && pluginData.sessionId.trim()) {
    pluginSessionId = pluginData.sessionId.trim();
  }

  for (const candidate of [record.sessionId, record.nativeHandle]) {
    if (typeof candidate === "string" && candidate.startsWith("plugin:")) {
      try {
        const parsed = JSON.parse(candidate.slice(7)) as { data?: Record<string, unknown> };
        if (typeof parsed?.data?.sessionId === "string" && parsed.data.sessionId.trim()) {
          pluginSessionId = parsed.data.sessionId.trim();
        }
      } catch {
        /* ignore malformed handle */
      }
    }
  }

  const rawSessionId =
    pluginSessionId ??
    (typeof record.sessionId === "string" && !record.sessionId.startsWith("plugin:")
      ? record.sessionId.trim()
      : null) ??
    (typeof meta?.sessionId === "string" ? meta.sessionId.trim() : null);

  const rawNativeHandle =
    typeof record.nativeHandle === "string" && !record.nativeHandle.startsWith("plugin:")
      ? record.nativeHandle.trim()
      : typeof meta?.nativeHandle === "string"
        ? meta.nativeHandle.trim()
        : null;

  const rawThreadId =
    (typeof meta?.threadId === "string" && meta.threadId.trim()) ||
    rawNativeHandle ||
    rawSessionId;

  const rawModel = typeof meta?.model === "string" ? meta.model.trim() : null;
  const rawCwd =
    (typeof meta?.cwd === "string" && meta.cwd.trim()) ||
    (typeof record.cwd === "string" && record.cwd.trim()) ||
    null;

  return {
    sessionId: rawSessionId || null,
    nativeHandle: rawNativeHandle || null,
    threadId: rawThreadId || null,
    model: rawModel || null,
    cwd: rawCwd || null,
  };
}

export function resolveNonAgySessionTelemetry(input: {
  agentId: string;
  provider: string;
  persistence: unknown;
  cwd?: string | null;
  model: string | null;
  effort?: string | null;
  lastUsage: PaseoLastUsage | null;
  pricingMode: PricingMode;
  fallbackUpdatedAtMs?: number | null;
}): SessionTelemetrySnapshot | null {
  const norm = input.provider.trim().toLowerCase();
  const ids = extractPersistenceIds(input.persistence);
  const effectiveModel = String(input.model || "").trim() || ids.model || null;
  const effectiveCwd = String(input.cwd || "").trim() || ids.cwd || null;

  let result: SessionTelemetrySnapshot | null = null;

  if (norm === "omp" || norm === "pi") {
    result = readOmpSessionTelemetry({
      agentId: input.agentId,
      sessionId: ids.sessionId,
      nativeHandle: ids.nativeHandle,
      provider: norm,
      model: effectiveModel,
      effort: input.effort,
      pricingMode: input.pricingMode,
    });
  } else if (norm === "devin" || norm === "devin-acp" || norm.startsWith("devin")) {
    result = readDevinSessionTelemetry({
      agentId: input.agentId,
      sessionId: ids.sessionId ?? ids.nativeHandle,
      provider: norm || "devin",
      model: effectiveModel,
      effort: input.effort,
      pricingMode: input.pricingMode,
    });
  } else if (norm === "codex") {
    result = readCodexSessionTelemetry({
      agentId: input.agentId,
      threadId: ids.threadId,
      model: effectiveModel,
      effort: input.effort,
      pricingMode: input.pricingMode,
    });
  } else if (norm === "opencode") {
    result = readOpenCodeSessionTelemetry({
      agentId: input.agentId,
      sessionId: ids.sessionId ?? ids.nativeHandle,
      model: effectiveModel,
      effort: input.effort,
      pricingMode: input.pricingMode,
    });
  } else if (norm === "claude" || norm === "claude-code") {
    result = readClaudeSessionTelemetry({
      agentId: input.agentId,
      sessionId: ids.sessionId,
      nativeHandle: ids.nativeHandle,
      model: effectiveModel,
      effort: input.effort,
      pricingMode: input.pricingMode,
    });
  } else if (norm === "lumencortex" || norm.startsWith("lumencortex")) {
    result = readLumenCortexSessionTelemetry({
      agentId: input.agentId,
      sessionId: ids.sessionId ?? ids.nativeHandle,
      cwd: effectiveCwd,
      model: effectiveModel,
      effort: input.effort,
      pricingMode: input.pricingMode,
    });
  }

  if (result) return result;

  return readPaseoFallbackTelemetry({
    agentId: input.agentId,
    provider: input.provider || "paseo",
    model: effectiveModel,
    effort: input.effort,
    lastUsage: input.lastUsage,
    pricingMode: input.pricingMode,
    fallbackUpdatedAtMs: input.fallbackUpdatedAtMs,
  });
}

export function clearAllAdapterCaches(): void {
  clearOmpCache();
  clearDevinCache();
  clearCodexCache();
  clearOpenCodeCache();
  clearClaudeCache();
  clearLumenCortexCache();
  clearTurnTracker();
}
