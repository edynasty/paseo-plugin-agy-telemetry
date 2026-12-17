import { settingsRpc } from "@getpaseo/plugin";
import type { PluginButton, PluginButtonRegistration, PluginClientContext, PluginText } from "@getpaseo/plugin/client";
import type { ComponentType } from "react";
import {
  sessionTelemetryBatchRpc,
  telemetrySettings,
  telemetrySettingsSchema,
  type SessionTelemetrySnapshot,
} from "../shared/contracts";
import { formatSpeedTriggerLabel, formatSpeedTriggerTitle } from "../shared/format";
import { telemetryStore } from "./store";

interface AgentRow {
  id: string;
  workspaceId?: string | null;
  archivedAt?: unknown;
  provider: string;
  status: string;
}

interface ObservedAgent {
  id: string;
  workspaceId: string | null;
  running: boolean;
}

const ACTIVE_POLL_MS = 3500;
const IDLE_POLL_MS = 20_000;
const COMPOSER_PILL_SETTLE_MS = 1200;
const RECONNECT_BASE_MS = 3000;
const RECONNECT_MAX_MS = 30_000;
const BATCH_SIZE = 64;

function isUnsupportedBackgroundFilterError(error: unknown): boolean {
  const msg = String(error instanceof Error ? error.message : error || "").toLowerCase();
  return msg.includes("includebackground") || msg.includes("unknown") || msg.includes("validation");
}

export function observeAgents(
  client: PluginClientContext,
  popovers: {
    SessionStatsPopover: ComponentType<any>;
    ContextBreakdownPopover: ComponentType<any>;
  },
) {
  const lifetime = new AbortController();
  const agents = new Map<string, ObservedAgent>();
  const speedPills = new Map<string, PluginButtonRegistration<PluginText>>();
  const contextPills = new Map<string, PluginButtonRegistration<PluginText>>();
  const headerButtons = new Map<string, PluginButtonRegistration<PluginText>>();
  const speedSigs = new Map<string, string>();
  const contextSigs = new Map<string, string>();
  const headerSigs = new Map<string, string>();
  const workspaceLayoutSubs = new Map<string, () => void>();
  const lastPolledAt = new Map<string, number>();

  let stopped = false;
  let polling = false;
  let composerPillReady = false;
  let headerWatchersActive = false;
  let reconnectAttempts = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let soonTimer: ReturnType<typeof setTimeout> | undefined;
  const composerPillSettleTimer = setTimeout(() => {
    if (stopped) return;
    composerPillReady = true;
    for (const agent of agents.values()) renderPillsForAgent(agent);
  }, COMPOSER_PILL_SETTLE_MS);
  let activeUnsubscribe: (() => void) | null = null;
  let activeRelease: (() => Promise<void>) | null = null;

  function isHeaderModeEnabled(): boolean {
    const settings = telemetryStore.getSettings();
    return Boolean(settings.showSpeedPill && settings.speedPillPlacement === "header");
  }

  function resolveWorkspaceActiveAgent(workspaceId: string): string | null {
    const wsAgents: ObservedAgent[] = [];
    for (const a of agents.values()) {
      if (a.workspaceId === workspaceId) wsAgents.push(a);
    }
    if (!wsAgents.length) return null;

    if (typeof client.workspaceLayout === "function") {
      try {
        const state = client.workspaceLayout(workspaceId).get();
        const extractAgentId = (tabId: string | null | undefined): string | null => {
          if (!tabId) return null;
          const tab = state.tabs.find((t) => t.id === tabId);
          if (tab?.panelId === "paseo/agent" && typeof tab.params.agentId === "string") {
            return tab.params.agentId;
          }
          return null;
        };
        const focusedAgentId = extractAgentId(state.focusedTabId);
        if (focusedAgentId) {
          return agents.has(focusedAgentId) ? focusedAgentId : null;
        }
        const mainPane = state.panes.find((p) => p.kind === "main");
        const paneAgentId = extractAgentId(mainPane?.activeTabId);
        if (paneAgentId) {
          return agents.has(paneAgentId) ? paneAgentId : null;
        }
      } catch {
        /* workspace layout unavailable or not currently open */
      }
    }

    const withTelemetry = (a: ObservedAgent) => {
      const s = telemetryStore.getSession(a.id);
      return Boolean(s && (s.requests > 0 || s.totalTokens > 0 || s.turnCount > 0 || s.stepCount > 0));
    };
    return (
      wsAgents.find((a) => a.running && withTelemetry(a))?.id ??
      wsAgents.find((a) => a.running)?.id ??
      wsAgents.find((a) => withTelemetry(a))?.id ??
      null
    );
  }

  function refreshWorkspaceActiveAgent(workspaceId: string, preferFocus = false): string | null {
    const activeAgentId = resolveWorkspaceActiveAgent(workspaceId);
    telemetryStore.setWorkspaceActiveAgent(workspaceId, activeAgentId);
    if (preferFocus && activeAgentId) {
      telemetryStore.setLastFocusedAgent(activeAgentId);
    }
    return activeAgentId;
  }

  function renderWorkspaceHeader(workspaceId: string): void {
    const settings = telemetryStore.getSettings();
    if (!settings.showSpeedPill || settings.speedPillPlacement !== "header" || typeof client.addHeaderButton !== "function") {
      headerButtons.get(workspaceId)?.remove();
      headerButtons.delete(workspaceId);
      headerSigs.delete(workspaceId);
      return;
    }

    const activeAgentId = telemetryStore.getWorkspaceActiveAgent(workspaceId) ?? resolveWorkspaceActiveAgent(workspaceId);
    if (!activeAgentId) {
      headerButtons.get(workspaceId)?.remove();
      headerButtons.delete(workspaceId);
      headerSigs.delete(workspaceId);
      return;
    }

    const snap = telemetryStore.getSession(activeAgentId);
    const label = snap
      ? formatSpeedTriggerLabel({ ...snap, tokenUnit: settings.tokenUnit }, "header")
      : null;
    if (label === null) {
      headerButtons.get(workspaceId)?.remove();
      headerButtons.delete(workspaceId);
      headerSigs.delete(workspaceId);
      return;
    }

    const title = snap
      ? formatSpeedTriggerTitle({ ...snap, tokenUnit: settings.tokenUnit })
      : "会话统计";
    const sig = `${activeAgentId}|${label}|${title}`;
    const existing = headerButtons.get(workspaceId);
    if (!existing || headerSigs.get(workspaceId) !== sig) {
      headerSigs.set(workspaceId, sig);
      const button: PluginButton<PluginText> = {
        icon: "Activity",
        title,
        label,
        behavior: { kind: "popover", Content: popovers.SessionStatsPopover },
      };
      if (existing) {
        existing.update({ label: button.label, title: button.title, icon: button.icon });
      } else {
        headerButtons.set(
          workspaceId,
          client.addHeaderButton({
            id: "agy-session-stats-header",
            workspaceId,
            button,
          }),
        );
      }
    }
  }

  function syncWorkspaceLayoutWatchers(): void {
    if (!isHeaderModeEnabled()) {
      headerWatchersActive = false;
      for (const unsub of workspaceLayoutSubs.values()) {
        try {
          unsub();
        } catch {
          /* ignore */
        }
      }
      workspaceLayoutSubs.clear();
      for (const btn of headerButtons.values()) btn.remove();
      headerButtons.clear();
      headerSigs.clear();
      return;
    }

    headerWatchersActive = true;
    const activeWs = new Set<string>();
    for (const agent of agents.values()) {
      if (agent.workspaceId) activeWs.add(agent.workspaceId);
    }
    const removedWs: string[] = [];
    for (const wsId of [...workspaceLayoutSubs.keys()]) {
      if (!activeWs.has(wsId)) {
        removedWs.push(wsId);
        try {
          workspaceLayoutSubs.get(wsId)?.();
        } catch {
          /* ignore */
        }
        workspaceLayoutSubs.delete(wsId);
      }
    }
    for (const wsId of [...headerButtons.keys()]) {
      if (!activeWs.has(wsId)) {
        headerButtons.get(wsId)?.remove();
        headerButtons.delete(wsId);
        headerSigs.delete(wsId);
      }
    }
    for (const wsId of activeWs) {
      if (!workspaceLayoutSubs.has(wsId) && typeof client.workspaceLayout === "function") {
        try {
          const unsub = client.workspaceLayout(wsId).subscribe(() => {
            try {
              refreshWorkspaceActiveAgent(wsId, true);
              renderWorkspaceHeader(wsId);
            } catch {
              /* ignore layout listener errors */
            }
          });
          workspaceLayoutSubs.set(wsId, unsub);
        } catch {
          /* workspace not active on client yet; retry on next poll/event */
        }
      }
    }
    const updates: Array<[string, string | null]> = [];
    for (const wsId of activeWs) {
      updates.push([wsId, resolveWorkspaceActiveAgent(wsId)]);
    }
    telemetryStore.setWorkspaceActiveAgentsBatch(updates, removedWs);
    for (const wsId of activeWs) {
      renderWorkspaceHeader(wsId);
    }
  }

  function renderPillsForAgent(agent: ObservedAgent) {
    const snap = telemetryStore.getSession(agent.id);
    const settings = telemetryStore.getSettings();
    const canAddComposerPill = typeof client.addComposerPill === "function";

    // 1. Speed / Session Stats Pill (only rendered in composer when speedPillPlacement === "composer")
    const speedLabel =
      settings.showSpeedPill && settings.speedPillPlacement === "composer" && agent.workspaceId && snap
        ? formatSpeedTriggerLabel({ ...snap, tokenUnit: settings.tokenUnit }, "composer")
        : null;
    if (!agent.workspaceId || speedLabel === null || !canAddComposerPill) {
      speedPills.get(agent.id)?.remove();
      speedPills.delete(agent.id);
      speedSigs.delete(agent.id);
    } else {
      const existing = speedPills.get(agent.id);
      if (existing || composerPillReady) {
        const title = snap
          ? formatSpeedTriggerTitle({ ...snap, tokenUnit: settings.tokenUnit })
          : "会话统计";
        const sig = `${agent.workspaceId}|${speedLabel}|${title}`;
        if (!existing || speedSigs.get(agent.id) !== sig) {
          speedSigs.set(agent.id, sig);
          const button: PluginButton<PluginText> = {
            icon: "Activity",
            title,
            label: speedLabel,
            behavior: { kind: "popover", Content: popovers.SessionStatsPopover },
          };
          if (existing) existing.update({ label: button.label, icon: button.icon, title: button.title });
          else {
            speedPills.set(
              agent.id,
              client.addComposerPill({
                id: "agy-session-stats",
                agentId: agent.id,
                workspaceId: agent.workspaceId,
                button,
              }),
            );
          }
        }
      }
    }

    // 2. Optional Context Breakdown Pill (off by default to avoid duplicating antigravity-accounts pill)
    const ctxPct = snap?.context?.usedPercent;
    const ctxLabel =
      settings.showContextPill && agent.workspaceId && ctxPct != null ? `${ctxPct.toFixed(1)}%` : null;
    if (!agent.workspaceId || ctxLabel === null || !canAddComposerPill) {
      contextPills.get(agent.id)?.remove();
      contextPills.delete(agent.id);
      contextSigs.delete(agent.id);
    } else {
      const sig = `${agent.workspaceId}|${ctxLabel}`;
      const existing = contextPills.get(agent.id);
      if (!existing || contextSigs.get(agent.id) !== sig) {
        contextSigs.set(agent.id, sig);
        const button: PluginButton<PluginText> = {
          icon: "Gauge",
          title: "上下文窗口",
          label: ctxLabel,
          behavior: { kind: "popover", Content: popovers.ContextBreakdownPopover },
        };
        if (existing) existing.update({ label: button.label });
        else {
          contextPills.set(
            agent.id,
            client.addComposerPill({
              id: "agy-context-breakdown",
              agentId: agent.id,
              workspaceId: agent.workspaceId,
              button,
            }),
          );
        }
      }
    }
  }

  const removeStoreListener = telemetryStore.subscribe(() => {
    for (const agent of agents.values()) renderPillsForAgent(agent);
    const headerEnabled = isHeaderModeEnabled();
    if (headerEnabled !== headerWatchersActive) {
      syncWorkspaceLayoutWatchers();
      return;
    }
    if (headerEnabled) {
      const seenWs = new Set<string>();
      for (const agent of agents.values()) {
        if (agent.workspaceId && !seenWs.has(agent.workspaceId)) {
          seenWs.add(agent.workspaceId);
          renderWorkspaceHeader(agent.workspaceId);
        }
      }
    }
  });

  function removeAgentLocal(agentId: string): boolean {
    const existed = agents.delete(agentId);
    lastPolledAt.delete(agentId);
    speedPills.get(agentId)?.remove();
    speedPills.delete(agentId);
    speedSigs.delete(agentId);
    contextPills.get(agentId)?.remove();
    contextPills.delete(agentId);
    contextSigs.delete(agentId);
    return existed;
  }

  function upsertAgentLocal(row: AgentRow): { added: boolean; removed: boolean; needsPoll: boolean } {
    if (row.archivedAt) {
      removeAgentLocal(row.id);
      return { added: false, removed: true, needsPoll: false };
    }
    const workspaceId = row.workspaceId ?? null;
    const running = row.status === "running" || row.status === "initializing";
    const prev = agents.get(row.id);
    if (prev && prev.workspaceId !== workspaceId) {
      speedPills.get(row.id)?.remove();
      speedPills.delete(row.id);
      speedSigs.delete(row.id);
      contextPills.get(row.id)?.remove();
      contextPills.delete(row.id);
      contextSigs.delete(row.id);
    }
    const member: ObservedAgent = { id: row.id, workspaceId, running };
    agents.set(row.id, member);
    const needsPoll = !prev || prev.running !== running;
    if (needsPoll) lastPolledAt.delete(row.id);
    return { added: !prev, removed: false, needsPoll };
  }

  function removeAgent(agentId: string) {
    removeAgentLocal(agentId);
    telemetryStore.deleteSession(agentId);
    if (isHeaderModeEnabled()) syncWorkspaceLayoutWatchers();
  }

  function upsertAgent(row: AgentRow) {
    if (row.archivedAt) {
      removeAgent(row.id);
      return;
    }
    const { needsPoll } = upsertAgentLocal(row);
    telemetryStore.trackAgent(row.id);
    const member = agents.get(row.id);
    if (member) renderPillsForAgent(member);
    if (isHeaderModeEnabled()) syncWorkspaceLayoutWatchers();
    if (needsPoll) schedulePollSoon();
  }

  async function syncSettings() {
    try {
      const res = await client.rpc(settingsRpc(telemetrySettings.id).read, {});
      if (res.status === "ready") {
        const parsed = telemetrySettingsSchema.safeParse(res.values);
        if (parsed.success) telemetryStore.setSettings(parsed.data);
      }
    } catch {
      /* keep current defaults */
    }
  }

  async function pollSessions(forceAll = false) {
    if (polling || stopped || lifetime.signal.aborted) return;
    const now = Date.now();
    const due: string[] = [];
    for (const agent of agents.values()) {
      if (!agent.workspaceId) continue;
      const last = lastPolledAt.get(agent.id) ?? 0;
      if (forceAll || agent.running || last === 0 || now - last >= IDLE_POLL_MS) {
        due.push(agent.id);
      }
    }
    if (!due.length) return;
    polling = true;
    try {
      const pricingMode = telemetryStore.getSettings().pricingMode;
      for (let i = 0; i < due.length; i += BATCH_SIZE) {
        if (stopped || lifetime.signal.aborted) break;
        const batch = due.slice(i, i + BATCH_SIZE);
        const res = await client.rpc(sessionTelemetryBatchRpc, { agentIds: batch, pricingMode });
        if (stopped || lifetime.signal.aborted) break;
        const nowBatch = Date.now();
        const updates: Array<[string, SessionTelemetrySnapshot | null]> = [];
        for (const id of batch) {
          lastPolledAt.set(id, nowBatch);
          if (Object.prototype.hasOwnProperty.call(res.sessions, id)) {
            updates.push([id, res.sessions[id] ?? null]);
          }
        }
        telemetryStore.setSessionsBatch(updates);
        if (isHeaderModeEnabled()) syncWorkspaceLayoutWatchers();
      }
    } catch {
      /* transient rpc error */
    } finally {
      polling = false;
    }
  }

  function schedulePollSoon() {
    if (stopped) return;
    clearTimeout(soonTimer);
    soonTimer = setTimeout(() => void pollSessions(), 600);
  }

  const pollTimer = setInterval(() => void pollSessions(), ACTIVE_POLL_MS);
  const settingsTimer = setInterval(() => void syncSettings(), 15_000);

  function detachSubscription() {
    const unsub = activeUnsubscribe;
    const rel = activeRelease;
    activeUnsubscribe = null;
    activeRelease = null;
    unsub?.();
    if (rel) void rel().catch(() => undefined);
  }

  function scheduleReconnect() {
    if (stopped || lifetime.signal.aborted || reconnectTimer !== undefined) return;
    const delayMs = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * Math.pow(2, Math.min(reconnectAttempts, 4)));
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void observe();
    }, delayMs);
  }

  async function subscribeAgents() {
    const options = { subscribe: {}, signal: lifetime.signal };
    try {
      return await client.paseo.agents.list({ ...options, filter: { includeBackground: true } });
    } catch (err) {
      if (!isUnsupportedBackgroundFilterError(err)) throw err;
      return await client.paseo.agents.list(options);
    }
  }

  async function observe() {
    detachSubscription();
    try {
      const { subscription } = await subscribeAgents();
      if (stopped || lifetime.signal.aborted) {
        void subscription.release().catch(() => undefined);
        return;
      }
      const release = () => subscription.release();
      activeRelease = release;
      activeUnsubscribe = subscription.subscribe({
        snapshot({ entries }) {
          if (stopped || activeRelease !== release) return;
          try {
            reconnectAttempts = 0;
            const seen = new Set<string>();
            const addedIds: string[] = [];
            const removedIds: string[] = [];
            for (const entry of entries) {
              const row = entry.agent as AgentRow;
              seen.add(row.id);
              const outcome = upsertAgentLocal(row);
              if (outcome.added) addedIds.push(row.id);
              if (outcome.removed) removedIds.push(row.id);
            }
            for (const id of [...agents.keys()]) {
              if (!seen.has(id)) {
                removeAgentLocal(id);
                removedIds.push(id);
              }
            }
            telemetryStore.trackAgentsBatch(addedIds);
            telemetryStore.deleteSessionsBatch(removedIds);
            for (const agent of agents.values()) renderPillsForAgent(agent);
            syncWorkspaceLayoutWatchers();
            void pollSessions(true);
          } catch (err) {
            console.warn("[agy-telemetry] snapshot failed:", err);
          }
        },
        update(msg) {
          if (stopped || activeRelease !== release || msg.type !== "agent_update") return;
          try {
            const payload = msg.payload;
            if (payload.kind === "remove") removeAgent(payload.agentId);
            else upsertAgent(payload.agent as AgentRow);
          } catch (err) {
            console.warn("[agy-telemetry] update failed:", err);
          }
        },
        error() {
          if (stopped || activeRelease !== release) return;
          detachSubscription();
          scheduleReconnect();
        },
      });
    } catch {
      if (!stopped && !lifetime.signal.aborted) scheduleReconnect();
    }
  }

  void syncSettings().then(() => observe());

  return () => {
    stopped = true;
    lifetime.abort();
    clearInterval(pollTimer);
    clearInterval(settingsTimer);
    clearTimeout(soonTimer);
    clearTimeout(composerPillSettleTimer);
    clearTimeout(reconnectTimer);
    removeStoreListener();
    detachSubscription();
    for (const pill of speedPills.values()) pill.remove();
    for (const pill of contextPills.values()) pill.remove();
    for (const btn of headerButtons.values()) btn.remove();
    for (const unsub of workspaceLayoutSubs.values()) {
      try {
        unsub();
      } catch {
        /* ignore */
      }
    }
    speedPills.clear();
    contextPills.clear();
    headerButtons.clear();
    headerSigs.clear();
    workspaceLayoutSubs.clear();
    telemetryStore.clear();
  };
}
