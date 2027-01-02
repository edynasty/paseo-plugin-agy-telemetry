import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  classifyModelRouting,
  isAuxiliaryEvent,
  normalizeEffort,
  robustPeakTps,
  summarizeEfforts,
  summarizeResponseModelsFlat,
  summarizeTtftValues,
} from "../shared/analytics-math";
import {
  formatProviderDisplayName,
  isAntigravityProvider,
  MAX_SESSION_CHART_POINTS,
  TELEMETRY_AGENT_ID_METADATA_KEY,
  type RequestEventRow,
  type SessionChartPoint,
  type SessionSubagentSummary,
  type SessionTelemetrySnapshot,
} from "../shared/contracts";
import { estimateCacheSavingsUsd, type PricingMode } from "../shared/pricing";
import {
  readPaseoFallbackTelemetry,
  resolveNonAgySessionTelemetry,
  type PaseoLastUsage,
} from "./adapters";
import { parseIsoOrEpochMs } from "./adapters/builder";
import { applyPricingMode, readChildConversationIds, readConversationDb } from "./database";
import { isValidConversationId, locateConversationDb } from "./paths";
import { readTranscriptMetrics } from "./transcript";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_STAMPED_AGENTS = 2048;
const stampedTelemetryAgents = new Set<string>();
const stampingTelemetryAgents = new Set<string>();

export function hasAgentIdMetadata(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  agentId: string,
): boolean {
  if (!metadata || typeof metadata !== "object") return false;
  return (
    metadata["antigravity-accounts.agentId"] === agentId ||
    metadata[TELEMETRY_AGENT_ID_METADATA_KEY] === agentId ||
    metadata["paseo.agentId"] === agentId
  );
}

export function stampTelemetryAgentId(
  paseo: PluginHandlerContext["paseo"] | null | undefined,
  agentId: string,
  metadata?: Readonly<Record<string, unknown>> | null,
): void {
  if (!paseo || !agentId) return;
  if (hasAgentIdMetadata(metadata, agentId)) {
    if (!stampedTelemetryAgents.has(agentId)) {
      if (stampedTelemetryAgents.size >= MAX_STAMPED_AGENTS) {
        const oldest = stampedTelemetryAgents.values().next().value;
        if (oldest !== undefined) stampedTelemetryAgents.delete(oldest);
      }
      stampedTelemetryAgents.add(agentId);
    }
    return;
  }
  if (stampedTelemetryAgents.has(agentId) || stampingTelemetryAgents.has(agentId)) return;
  let ref: ReturnType<PluginHandlerContext["paseo"]["agents"]["ref"]>;
  try {
    ref = paseo.agents.ref(agentId);
  } catch {
    return;
  }
  if (!ref || typeof ref.setMetadata !== "function") return;
  stampingTelemetryAgents.add(agentId);
  void ref
    .setMetadata({ [TELEMETRY_AGENT_ID_METADATA_KEY]: agentId })
    .then(() => {
      if (stampedTelemetryAgents.size >= MAX_STAMPED_AGENTS) {
        const oldest = stampedTelemetryAgents.values().next().value;
        if (oldest !== undefined) stampedTelemetryAgents.delete(oldest);
      }
      stampedTelemetryAgents.add(agentId);
    })
    .catch(() => undefined)
    .finally(() => {
      stampingTelemetryAgents.delete(agentId);
    });
}

export function clearTelemetryAgentIdStamps(): void {
  stampedTelemetryAgents.clear();
  stampingTelemetryAgents.clear();
}

export function conversationIdFromPersistence(persistence: unknown): string | null {
  if (!persistence) return null;
  if (typeof persistence === "string") {
    const trimmed = persistence.trim();
    return trimmed || null;
  }
  if (typeof persistence !== "object") return null;

  const record = persistence as Record<string, unknown>;
  const meta =
    record.metadata && typeof record.metadata === "object"
      ? (record.metadata as Record<string, unknown>)
      : undefined;

  const candidates: unknown[] = [];
  const pushProviderHandle = (handle: unknown) => {
    const data =
      handle && typeof handle === "object" ? ((handle as { data?: Record<string, unknown> }).data ?? null) : null;
    if (data) {
      candidates.push(data.sessionId, data.conversationId);
    }
  };

  pushProviderHandle(meta?.pluginProviderPersistence);
  for (const handle of [record.sessionId, record.nativeHandle]) {
    if (typeof handle === "string" && handle.startsWith("plugin:")) {
      try {
        pushProviderHandle(JSON.parse(handle.slice(7)));
      } catch {
        /* try plain fields */
      }
    }
  }
  candidates.push(
    record.conversationId,
    record.nativeHandle,
    record.sessionId,
    meta?.conversationId,
    meta?.nativeHandle,
    meta?.sessionId,
  );

  const strings = candidates.filter((v): v is string => typeof v === "string");
  return strings.find((v) => UUID_RE.test(v)) ?? strings.map((v) => v.trim()).find(Boolean) ?? null;
}

function summarizeSubagents(
  appDataDir: string,
  parentConversationId: string,
  pricingMode: PricingMode,
): SessionSubagentSummary | null {
  const childIds = readChildConversationIds(appDataDir, parentConversationId);
  if (!childIds.length) return null;

  let count = 0;
  let requests = 0;
  let errorCount = 0;
  let totalTokens = 0;
  let costUsd = 0;
  let priced = 0;

  for (const childId of childIds) {
    const loc = locateConversationDb(childId);
    if (!loc) continue;
    const childDb = readConversationDb(loc.dbPath, loc.source);
    if (!childDb) continue;
    count += 1;
    const events = applyPricingMode(childDb.baseEvents, pricingMode);
    for (const ev of events) {
      requests += 1;
      if (ev.status === "error") errorCount += 1;
      totalTokens += ev.totalTokens;
      if (ev.costUsd != null && Number.isFinite(ev.costUsd)) {
        costUsd += ev.costUsd;
        priced += 1;
      }
    }
  }

  if (count === 0) return null;
  return {
    count,
    requests,
    errorCount,
    totalTokens,
    costUsd: priced > 0 ? costUsd : null,
  };
}

export function buildSessionTelemetrySnapshot(
  agentId: string,
  conversationId: string,
  pricingMode: PricingMode,
  fallbackEffort?: string | null,
): SessionTelemetrySnapshot | null {
  if (!isValidConversationId(conversationId)) return null;
  const loc = locateConversationDb(conversationId);
  if (!loc) return null;

  const db = readConversationDb(loc.dbPath, loc.source);
  if (!db) return null;

  const events: RequestEventRow[] = applyPricingMode(db.baseEvents, pricingMode);
  const rawDecodeEvents = events.filter((ev) => !isAuxiliaryEvent(ev));
  const normFallback = normalizeEffort(fallbackEffort);
  const hasExplicitEffort = rawDecodeEvents.some((ev) => Boolean(normalizeEffort(ev.effort)));
  const decodeEvents =
    !hasExplicitEffort && normFallback
      ? rawDecodeEvents.map((ev) => ({ ...ev, effort: normFallback }))
      : rawDecodeEvents;
  const transcript = readTranscriptMetrics(loc.appDataDir, conversationId, db.times);

  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let responseTokens = 0;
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
  const ttfts: number[] = [];

  for (const ev of events) {
    inputTokens += ev.inputTokens;
    cacheReadTokens += ev.cacheReadTokens;
    outputTokens += ev.outputTokens;
    thinkingTokens += ev.thinkingTokens;
    responseTokens += ev.responseTokens;
    if (ev.costUsd != null && Number.isFinite(ev.costUsd)) {
      costUsd += ev.costUsd;
      pricedCount += 1;
    }
    if (ev.status === "success") successCount += 1;
    else if (ev.status === "error") errorCount += 1;
    retryCount += ev.retryErrors.length || (ev.status !== "error" && ev.retries > 0 ? ev.retries : 0);
    if (ev.durationMs != null && ev.durationMs > 0) modelTimeMs += ev.durationMs;
    else if (ev.ttftMs != null || ev.streamingMs != null) modelTimeMs += (ev.ttftMs ?? 0) + (ev.streamingMs ?? 0);

    if (!isAuxiliaryEvent(ev)) {
      if (ev.ttftMs != null && ev.ttftMs > 0) ttfts.push(ev.ttftMs);
      if (ev.outputTokens > 0) {
        if (ev.tpsMode === "stream" && ev.streamingMs && ev.streamingMs > 0) {
          timedStreamOut += ev.outputTokens;
          timedStreamMs += ev.streamingMs;
        } else if (ev.durationMs && ev.durationMs > 0) {
          timedWholeOut += ev.outputTokens;
          timedWholeMs += ev.durationMs;
        }
      }
    }
  }

  const totalTokens = inputTokens + cacheReadTokens + outputTokens;
  const totalIn = inputTokens + cacheReadTokens;
  const cacheHitPct = totalIn > 0 ? Number(((cacheReadTokens / totalIn) * 100).toFixed(1)) : null;

  const avgTps =
    timedStreamMs > 0
      ? Number(((timedStreamOut * 1000) / timedStreamMs).toFixed(1))
      : timedWholeMs > 0
        ? Number(((timedWholeOut * 1000) / timedWholeMs).toFixed(1))
        : null;
  const peakTps = robustPeakTps(decodeEvents);

  const distinctResponseModels: string[] = [];
  let latestResponseModel = "";
  let variantSwitched = false;
  let lastRespEvent: RequestEventRow | null = null;
  for (const ev of decodeEvents) {
    const resp = ev.responseModel.trim();
    if (!resp) continue;
    if (!distinctResponseModels.includes(resp)) distinctResponseModels.push(resp);
    if (ev.variantSwitched) variantSwitched = true;
    latestResponseModel = resp;
    lastRespEvent = ev;
  }

  const latestDecode = decodeEvents[decodeEvents.length - 1] ?? null;
  const requestedModel = latestDecode?.model || lastRespEvent?.model || "Unknown";
  const routing = latestResponseModel
    ? classifyModelRouting({
        model: lastRespEvent?.model ?? requestedModel,
        responseModel: latestResponseModel,
        modelEnum: lastRespEvent?.modelEnum,
      })
    : { kind: "unknown" as const, badge: "" };

  const recentCandidates = decodeEvents.filter(
    (ev) => ev.tps != null || ev.outputTokens > 0 || ev.cacheHitPct != null,
  );
  const turnStartFlags = new Array<boolean>(recentCandidates.length).fill(false);
  const turnEndFlags = new Array<boolean>(recentCandidates.length).fill(false);
  if (recentCandidates.length > 0) {
    const sortedUserSteps = [...new Set(db.userInputSteps)].sort((a, b) => a - b);
    if (sortedUserSteps.length > 0) {
      let uIdx = 0;
      for (let i = 0; i < recentCandidates.length; i += 1) {
        const step = recentCandidates[i].stepIndex;
        if (step == null) continue;
        let sawUser = false;
        while (uIdx < sortedUserSteps.length && sortedUserSteps[uIdx] < step) {
          sawUser = true;
          uIdx += 1;
        }
        if (sawUser) {
          turnStartFlags[i] = true;
          if (i > 0) turnEndFlags[i - 1] = true;
        }
      }
      if (!turnStartFlags.some(Boolean)) {
        turnStartFlags[0] = true;
      }
      if (
        uIdx < sortedUserSteps.length ||
        (db.lastStepMeta &&
          db.lastStepMeta.stepType === 15 &&
          (db.lastStepMeta.status == null || db.lastStepMeta.status === 3))
      ) {
        turnEndFlags[recentCandidates.length - 1] = true;
      }
    } else {
      turnStartFlags[0] = true;
    }
  }
  const seriesStartIdx = Math.max(0, recentCandidates.length - MAX_SESSION_CHART_POINTS);
  const windowRows = recentCandidates.slice(seriesStartIdx);
  const recentSeries: SessionChartPoint[] = windowRows.map((ev, index) => ({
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
    turnStart: turnStartFlags[seriesStartIdx + index] ?? false,
    turnEnd: turnEndFlags[seriesStartIdx + index] ?? false,
  }));

  const lastPoint = recentSeries[recentSeries.length - 1] ?? null;
  const ttftSummary = summarizeTtftValues(ttfts);
  const cacheSavingsUsd = estimateCacheSavingsUsd(events, { pricingMode });
  const byEffort = summarizeEfforts(decodeEvents);
  let latestEffort = "";
  for (let i = decodeEvents.length - 1; i >= 0; i--) {
    const eff = normalizeEffort(decodeEvents[i].effort);
    if (eff) {
      latestEffort = eff;
      break;
    }
  }
  if (!latestEffort) latestEffort = normFallback;
  const byResponseModel = summarizeResponseModelsFlat(decodeEvents);
  const subagents = summarizeSubagents(loc.appDataDir, conversationId, pricingMode);

  let lastActivityMs: number | null = null;
  for (const ev of decodeEvents) {
    if (typeof ev.timestampMs === "number" && Number.isFinite(ev.timestampMs) && ev.timestampMs > 0) {
      if (lastActivityMs == null || ev.timestampMs > lastActivityMs) lastActivityMs = ev.timestampMs;
    }
  }
  if (lastActivityMs == null) {
    for (const ev of events) {
      if (typeof ev.timestampMs === "number" && Number.isFinite(ev.timestampMs) && ev.timestampMs > 0) {
        if (lastActivityMs == null || ev.timestampMs > lastActivityMs) lastActivityMs = ev.timestampMs;
      }
    }
  }

  const fallbackTurnCount = Math.max(distinctResponseModels.length > 0 || events.length > 0 ? 1 : 0);

  return {
    agentId,
    conversationId,
    provider: "antigravity",
    providerLabel: formatProviderDisplayName("antigravity"),
    telemetryTier: "full",
    supportsDashboard: true,
    source: loc.source,
    turnCount: transcript ? transcript.turnCount : fallbackTurnCount,
    stepCount: transcript ? transcript.stepCount : db.stepCount,
    requestedModel,
    latestResponseModel: latestResponseModel || requestedModel,
    routingKind: routing.kind,
    routingBadge: routing.badge,
    variantSwitched,
    distinctResponseModels,
    totalTokens,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    thinkingTokens,
    responseTokens,
    cacheHitPct,
    costUsd: pricedCount > 0 ? costUsd : null,
    cacheSavingsUsd,
    avgTps,
    peakTps,
    latestTps: lastPoint?.tps ?? null,
    latestTpsMode: lastPoint?.tpsMode ?? null,
    latestOutputTokens: lastPoint?.outputTokens ?? latestDecode?.outputTokens ?? 0,
    latestTtftMs: lastPoint?.ttftMs ?? latestDecode?.ttftMs ?? null,
    latestRetries: lastPoint?.retries ?? latestDecode?.retries ?? 0,
    recentSeries,
    requests: events.length,
    successCount,
    errorCount,
    retryCount,
    toolCount: transcript?.toolCount ?? 0,
    modelTimeMs: modelTimeMs > 0 ? modelTimeMs : null,
    toolTimeMs: transcript?.toolTimeMs ?? null,
    avgTtftMs: ttftSummary.avgTtftMs,
    p50TtftMs: ttftSummary.p50TtftMs,
    p90TtftMs: ttftSummary.p90TtftMs,
    latestEffort,
    byEffort,
    byResponseModel,
    context: db.context,
    subagents,
    lastActivityMs,
    updatedAtMs: Date.now(),
  };
}

export async function resolveSessionTelemetryBatch(
  agentIds: readonly string[],
  pricingMode: PricingMode,
  context: PluginHandlerContext,
): Promise<{ sessions: Record<string, SessionTelemetrySnapshot | null> }> {
  const uniqueIds = [...new Set(agentIds.filter(Boolean))];
  const resolved = await Promise.all(
    uniqueIds.map(async (agentId) => {
      try {
        const ref = context.paseo.agents.ref(agentId);
        let snapshot = ref.current();
        if (!snapshot || (!snapshot.persistence && !snapshot.lastUsage)) {
          const refreshed = await ref.refresh().catch(() => null);
          snapshot = refreshed?.agent ?? snapshot ?? null;
        }
        return [agentId, snapshot ?? null] as const;
      } catch {
        return [agentId, null] as const;
      }
    }),
  );

  const sessions: Record<string, SessionTelemetrySnapshot | null> = {};
  let sliceStart = Date.now();
  for (const [agentId, snapshot] of resolved) {
    if (uniqueIds.length > 1 && Date.now() - sliceStart >= 12) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      sliceStart = Date.now();
    }
    try {
      if (!snapshot) {
        sessions[agentId] = null;
        continue;
      }

      if (!snapshot.archivedAt && snapshot.status !== "closed") {
        stampTelemetryAgentId(context.paseo, agentId, snapshot.metadata);
      }

      const provider = String(snapshot.provider || snapshot.persistence?.provider || "").trim();
      const persistenceMeta =
        snapshot.persistence?.metadata && typeof snapshot.persistence.metadata === "object"
          ? (snapshot.persistence.metadata as Record<string, unknown>)
          : undefined;
      const model =
        snapshot.runtimeInfo?.model ??
        snapshot.model ??
        (typeof persistenceMeta?.model === "string" ? persistenceMeta.model : null);
      const rawSnap = snapshot as unknown as {
        runtimeInfo?: { thinkingOptionId?: string | null };
        effectiveThinkingOptionId?: string | null;
        thinkingOptionId?: string | null;
      };
      const snapshotEffort =
        rawSnap.runtimeInfo?.thinkingOptionId ??
        rawSnap.effectiveThinkingOptionId ??
        rawSnap.thinkingOptionId ??
        (typeof persistenceMeta?.thinkingOptionId === "string" ? persistenceMeta.thinkingOptionId : null);
      const lastUsage = (snapshot.lastUsage ?? null) as PaseoLastUsage | null;
      const convId = conversationIdFromPersistence(snapshot.persistence);
      const fallbackUpdatedAtMs = parseIsoOrEpochMs((snapshot as unknown as { updatedAt?: unknown }).updatedAt);

      if (isAntigravityProvider(provider) || (!provider && convId && UUID_RE.test(convId))) {
        const agy = convId ? buildSessionTelemetrySnapshot(agentId, convId, pricingMode, snapshotEffort) : null;
        if (agy) {
          sessions[agentId] = agy;
          continue;
        }
        sessions[agentId] = readPaseoFallbackTelemetry({
          agentId,
          provider: provider || "antigravity",
          model,
          effort: snapshotEffort,
          lastUsage,
          pricingMode,
          supportsDashboard: true,
          fallbackUpdatedAtMs,
        });
        continue;
      }

      const snapshotCwd =
        (typeof (snapshot as unknown as { cwd?: unknown }).cwd === "string"
          ? ((snapshot as unknown as { cwd: string }).cwd).trim()
          : "") ||
        (typeof persistenceMeta?.cwd === "string" ? persistenceMeta.cwd.trim() : "") ||
        null;

      sessions[agentId] = resolveNonAgySessionTelemetry({
        agentId,
        provider,
        persistence: snapshot.persistence,
        cwd: snapshotCwd,
        model,
        effort: snapshotEffort,
        lastUsage,
        pricingMode,
        fallbackUpdatedAtMs,
      });
    } catch {
      sessions[agentId] = null;
    }
  }
  return { sessions };
}
