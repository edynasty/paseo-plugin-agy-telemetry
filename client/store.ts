import type { SessionTelemetrySnapshot, TelemetrySettingsValues } from "../shared/contracts";

const DEFAULT_SETTINGS: TelemetrySettingsValues = {
  currency: "USD",
  tokenUnit: "kmb",
  pricingMode: "promo",
  includeDesktopApp: true,
  showSpeedPill: true,
  speedPillPlacement: "composer",
  showContextPill: false,
};

interface ComposerAgentLike {
  readonly provider?: string | null;
  readonly model?: string | null;
  readonly mode?: string | null;
  readonly thinking?: string | null;
  readonly options?: Readonly<Record<string, unknown>> | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}

interface ComposerLike {
  readonly context?: string;
  readonly prompt?: string;
  readonly agent?: ComposerAgentLike | null;
}

function isComposerLike(value: unknown): value is ComposerLike {
  return Boolean(value && typeof value === "object");
}

function extractMetadataAgentId(composer: ComposerLike | null): string | null {
  const metadata = composer?.agent?.metadata;
  if (!metadata || typeof metadata !== "object") return null;
  for (const key of ["antigravity-accounts.agentId", "paseo.agentId"] as const) {
    const raw = metadata[key];
    if (typeof raw === "string" && raw.length > 0) return raw;
  }
  return null;
}

function normalizeProviderFamily(provider: string | null | undefined): string {
  const norm = String(provider ?? "").trim().toLowerCase();
  if (!norm) return "";
  if (norm === "antigravity" || norm.startsWith("antigravity-") || norm === "agy") return "antigravity";
  if (norm === "devin" || norm.startsWith("devin-") || norm.startsWith("devin_")) return "devin";
  if (norm === "claude" || norm.startsWith("claude-") || norm.startsWith("claude_")) return "claude";
  if (norm === "codex" || norm.startsWith("codex-") || norm.startsWith("codex_")) return "codex";
  if (norm === "omp" || norm === "oh-my-pi") return "omp";
  if (norm === "pi" || norm === "pi-mono") return "pi";
  if (norm === "opencode" || norm.startsWith("opencode-")) return "opencode";
  return norm;
}

function providersCompatible(
  composerProvider: string | null | undefined,
  candidateProvider: string | null | undefined,
): boolean {
  const left = normalizeProviderFamily(composerProvider);
  const right = normalizeProviderFamily(candidateProvider);
  if (!left || !right) return true;
  return left === right;
}

function stableSerialize(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableSerialize(obj[k])}`).join(",")}}`;
}

function uniqueMatch(
  entries: readonly { id: string; item: ComposerLike }[],
  predicate: (item: ComposerLike) => boolean,
): string | null {
  let matchedId: string | null = null;
  for (const entry of entries) {
    if (!predicate(entry.item)) continue;
    if (matchedId === null) {
      matchedId = entry.id;
    } else if (matchedId !== entry.id) {
      return null;
    }
  }
  return matchedId;
}

export class TelemetryStore {
  private readonly sessions = new Map<string, SessionTelemetrySnapshot | null>();
  private readonly knownAgents = new Set<string>();
  private readonly visibleAgents = new Map<string, number>();
  private readonly workspaceActiveAgents = new Map<string, string | null>();
  private lastFocusedAgentId: string | null = null;
  private settings: TelemetrySettingsValues = DEFAULT_SETTINGS;
  private readonly listeners = new Set<() => void>();
  private version = 0;
  private emitting = false;
  private emitQueued = false;

  getSession(agentId: string): SessionTelemetrySnapshot | null | undefined {
    return this.sessions.get(agentId);
  }

  getWorkspaceActiveAgent(workspaceId: string): string | null {
    return this.workspaceActiveAgents.get(workspaceId) ?? null;
  }

  setWorkspaceActiveAgent(workspaceId: string, agentId: string | null): void {
    const prev = this.workspaceActiveAgents.get(workspaceId) ?? null;
    if (prev === agentId && this.workspaceActiveAgents.has(workspaceId)) return;
    this.workspaceActiveAgents.set(workspaceId, agentId);
    if (prev !== agentId) this.emit();
  }

  setLastFocusedAgent(agentId: string | null): void {
    if (this.lastFocusedAgentId === agentId) return;
    this.lastFocusedAgentId = agentId;
    this.emit();
  }

  trackAgent(agentId: string): void {
    if (this.knownAgents.has(agentId)) return;
    this.knownAgents.add(agentId);
    this.emit();
  }

  trackAgentsBatch(agentIds: readonly string[]): void {
    let changed = false;
    for (const agentId of agentIds) {
      if (!this.knownAgents.has(agentId)) {
        this.knownAgents.add(agentId);
        changed = true;
      }
    }
    if (changed) this.emit();
  }

  setWorkspaceActiveAgentsBatch(
    entries: readonly (readonly [string, string | null])[],
    removedWorkspaceIds: readonly string[] = [],
  ): void {
    let changed = false;
    for (const workspaceId of removedWorkspaceIds) {
      if (this.workspaceActiveAgents.delete(workspaceId)) changed = true;
    }
    for (const [workspaceId, agentId] of entries) {
      const prev = this.workspaceActiveAgents.get(workspaceId) ?? null;
      if (prev === agentId && this.workspaceActiveAgents.has(workspaceId)) continue;
      this.workspaceActiveAgents.set(workspaceId, agentId);
      if (prev !== agentId) changed = true;
    }
    if (changed) this.emit();
  }

  mountVisibleAgent(agentId: string): void {
    const prevCount = this.visibleAgents.get(agentId) ?? 0;
    this.visibleAgents.delete(agentId);
    this.visibleAgents.set(agentId, prevCount + 1);
    if (prevCount === 0) {
      this.lastFocusedAgentId = agentId;
      this.emit();
    }
  }

  unmountVisibleAgent(agentId: string): void {
    const prevCount = this.visibleAgents.get(agentId) ?? 0;
    if (prevCount <= 0) return;
    if (prevCount > 1) {
      this.visibleAgents.set(agentId, prevCount - 1);
      return;
    }
    this.visibleAgents.delete(agentId);
    if (this.lastFocusedAgentId === agentId) {
      let latestVisible: string | null = null;
      for (const id of this.visibleAgents.keys()) {
        latestVisible = id;
      }
      this.lastFocusedAgentId = latestVisible;
    }
    this.emit();
  }

  resolveComposerAgentId(
    composer: unknown,
    getComposers?: (agentId: string) => readonly unknown[],
    lockedAgentId?: string | null,
  ): string | null {
    const composerLike = isComposerLike(composer) ? composer : null;
    if (composerLike?.context && composerLike.context !== "agent") {
      return null;
    }

    const metaAgentId = extractMetadataAgentId(composerLike);
    if (metaAgentId) {
      return metaAgentId;
    }

    const composerProvider = composerLike?.agent?.provider ?? null;
    const visibleAgy = [...this.visibleAgents.keys()].filter((id) => this.knownAgents.has(id));

    if (getComposers) {
      const candidates = [
        ...visibleAgy,
        ...[...this.knownAgents].filter((id) => !this.visibleAgents.has(id)),
      ];
      const liveEntries: Array<{ id: string; item: ComposerLike }> = [];
      for (const id of candidates) {
        try {
          const items = getComposers(id);
          for (const item of items) {
            if (item === composer) {
              return id;
            }
            if (isComposerLike(item) && (item.context == null || item.context === "agent")) {
              liveEntries.push({ id, item });
            }
          }
        } catch {
          /* ignore unavailable composer lookup */
        }
      }

      if (composerLike?.agent) {
        const providerEntries = composerProvider
          ? liveEntries.filter((entry) =>
              providersCompatible(
                composerProvider,
                entry.item.agent?.provider ?? this.sessions.get(entry.id)?.provider,
              ),
            )
          : liveEntries;

        const targetModel = composerLike.agent.model ?? null;
        const targetMode = composerLike.agent.mode ?? null;
        const targetThinking = composerLike.agent.thinking ?? null;
        const targetPrompt = typeof composerLike.prompt === "string" ? composerLike.prompt : null;
        const targetOptions = stableSerialize(composerLike.agent.options ?? null);
        const targetMeta = stableSerialize(composerLike.agent.metadata ?? null);

        const tierA = uniqueMatch(
          providerEntries,
          (item) =>
            Boolean(item.agent) &&
            (item.agent?.provider ?? null) === (composerProvider ?? null) &&
            (item.agent?.model ?? null) === targetModel &&
            (item.agent?.mode ?? null) === targetMode &&
            (item.agent?.thinking ?? null) === targetThinking &&
            (targetPrompt === null || (typeof item.prompt === "string" ? item.prompt : null) === targetPrompt) &&
            stableSerialize(item.agent?.options ?? null) === targetOptions &&
            stableSerialize(item.agent?.metadata ?? null) === targetMeta,
        );
        if (tierA) return tierA;

        const tierB = uniqueMatch(
          providerEntries,
          (item) =>
            Boolean(item.agent) &&
            (item.agent?.provider ?? null) === (composerProvider ?? null) &&
            (item.agent?.model ?? null) === targetModel &&
            (item.agent?.mode ?? null) === targetMode &&
            (item.agent?.thinking ?? null) === targetThinking &&
            stableSerialize(item.agent?.options ?? null) === targetOptions &&
            stableSerialize(item.agent?.metadata ?? null) === targetMeta,
        );
        if (tierB) return tierB;

        const tierC = uniqueMatch(
          providerEntries,
          (item) =>
            Boolean(item.agent) &&
            (item.agent?.provider ?? null) === (composerProvider ?? null) &&
            stableSerialize(item.agent?.options ?? null) === targetOptions &&
            stableSerialize(item.agent?.metadata ?? null) === targetMeta,
        );
        if (tierC) return tierC;

        if (lockedAgentId && this.knownAgents.has(lockedAgentId)) {
          const lockedLive = liveEntries.filter((entry) => entry.id === lockedAgentId);
          const lockedSession = this.sessions.get(lockedAgentId);
          const liveProviderOk =
            lockedLive.length === 0 ||
            lockedLive.some((entry) => providersCompatible(composerProvider, entry.item.agent?.provider));
          const sessionProviderOk = providersCompatible(composerProvider, lockedSession?.provider);
          if (liveProviderOk && sessionProviderOk) {
            return lockedAgentId;
          }
        }

        if (composerProvider) {
          const tierD = uniqueMatch(
            providerEntries,
            (item) =>
              Boolean(item.agent?.provider) &&
              providersCompatible(composerProvider, item.agent?.provider),
          );
          if (tierD) return tierD;
        }
      } else if (lockedAgentId && this.knownAgents.has(lockedAgentId)) {
        return lockedAgentId;
      }

      return null;
    }

    if (lockedAgentId && this.knownAgents.has(lockedAgentId)) {
      const lockedSession = this.sessions.get(lockedAgentId);
      if (providersCompatible(composerProvider, lockedSession?.provider)) {
        return lockedAgentId;
      }
    }

    if (visibleAgy.length > 0) {
      const compatibleVisible = composerProvider
        ? visibleAgy.filter((id) => providersCompatible(composerProvider, this.sessions.get(id)?.provider))
        : visibleAgy;
      if (this.lastFocusedAgentId && compatibleVisible.includes(this.lastFocusedAgentId)) {
        return this.lastFocusedAgentId;
      }
      return compatibleVisible[compatibleVisible.length - 1] ?? null;
    }

    if (this.visibleAgents.size > 0) {
      return null;
    }

    const fallback = this.getLastFocusedSession();
    if (!fallback) return null;
    if (composerProvider && !providersCompatible(composerProvider, fallback.provider)) {
      return null;
    }
    return fallback.agentId;
  }

  resolveComposerSession(
    composer: unknown,
    getComposers?: (agentId: string) => readonly unknown[],
    lockedAgentId?: string | null,
  ): SessionTelemetrySnapshot | null {
    const agentId = this.resolveComposerAgentId(composer, getComposers, lockedAgentId);
    if (!agentId) return null;
    return this.sessions.get(agentId) ?? null;
  }

  getLastFocusedSession(): SessionTelemetrySnapshot | null {
    if (this.lastFocusedAgentId) {
      const focused = this.sessions.get(this.lastFocusedAgentId);
      if (focused) return focused;
    }
    let best: SessionTelemetrySnapshot | null = null;
    for (const session of this.sessions.values()) {
      if (
        !session ||
        (session.requests <= 0 &&
          session.totalTokens <= 0 &&
          session.turnCount <= 0 &&
          session.stepCount <= 0)
      ) {
        continue;
      }
      if (!best || session.updatedAtMs > best.updatedAtMs) {
        best = session;
      }
    }
    return best;
  }

  deleteWorkspaceActiveAgent(workspaceId: string): void {
    if (this.workspaceActiveAgents.delete(workspaceId)) this.emit();
  }

  getSettings(): TelemetrySettingsValues {
    return this.settings;
  }

  setSession(agentId: string, snapshot: SessionTelemetrySnapshot | null): void {
    const prev = this.sessions.get(agentId);
    if (prev !== undefined && JSON.stringify(prev) === JSON.stringify(snapshot)) return;
    this.sessions.set(agentId, snapshot);
    this.emit();
  }

  setSessionsBatch(entries: readonly (readonly [string, SessionTelemetrySnapshot | null])[]): void {
    let changed = false;
    for (const [agentId, snapshot] of entries) {
      const prev = this.sessions.get(agentId);
      if (prev !== undefined && JSON.stringify(prev) === JSON.stringify(snapshot)) continue;
      this.sessions.set(agentId, snapshot);
      changed = true;
    }
    if (changed) this.emit();
  }

  deleteSession(agentId: string): void {
    const hadFocused = this.lastFocusedAgentId === agentId;
    if (hadFocused) this.lastFocusedAgentId = null;
    const hadKnown = this.knownAgents.delete(agentId);
    const hadSession = this.sessions.delete(agentId);
    if (hadSession || hadKnown || hadFocused) this.emit();
  }

  deleteSessionsBatch(agentIds: readonly string[]): void {
    let changed = false;
    for (const agentId of agentIds) {
      const hadFocused = this.lastFocusedAgentId === agentId;
      if (hadFocused) this.lastFocusedAgentId = null;
      const hadKnown = this.knownAgents.delete(agentId);
      const hadSession = this.sessions.delete(agentId);
      if (hadSession || hadKnown || hadFocused) changed = true;
    }
    if (changed) this.emit();
  }

  setSettings(next: TelemetrySettingsValues): void {
    if (JSON.stringify(this.settings) === JSON.stringify(next)) return;
    this.settings = next;
    this.emit();
  }

  clear(): void {
    const had =
      this.sessions.size > 0 ||
      this.knownAgents.size > 0 ||
      this.visibleAgents.size > 0 ||
      this.workspaceActiveAgents.size > 0 ||
      this.lastFocusedAgentId !== null;
    this.sessions.clear();
    this.knownAgents.clear();
    this.visibleAgents.clear();
    this.workspaceActiveAgents.clear();
    this.lastFocusedAgentId = null;
    if (had) this.emit();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  snapshot = () => this.version;

  private emit(): void {
    this.version += 1;
    if (this.emitting) {
      this.emitQueued = true;
      return;
    }
    this.emitting = true;
    try {
      let passes = 0;
      do {
        this.emitQueued = false;
        passes += 1;
        for (const fn of [...this.listeners]) {
          if (this.listeners.has(fn)) fn();
        }
      } while (this.emitQueued && passes < 8);
    } finally {
      this.emitting = false;
      this.emitQueued = false;
    }
  }
}

export const telemetryStore = new TelemetryStore();
