import {
  TELEMETRY_AGENT_ID_METADATA_KEY,
  type SessionTelemetrySnapshot,
  type TelemetrySettingsValues,
} from "../shared/contracts";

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

export interface TrackedAgentMeta {
  readonly provider?: string | null;
  readonly status?: string | null;
}

export type TrackedAgentInput = string | ({ readonly id: string } & TrackedAgentMeta);

function isComposerLike(value: unknown): value is ComposerLike {
  return Boolean(value && typeof value === "object");
}

function extractMetadataAgentId(composer: ComposerLike | null): string | null {
  const metadata = composer?.agent?.metadata;
  if (!metadata || typeof metadata !== "object") return null;
  for (const key of ["antigravity-accounts.agentId", TELEMETRY_AGENT_ID_METADATA_KEY, "paseo.agentId"] as const) {
    const raw = metadata[key];
    if (typeof raw === "string" && raw.length > 0) return raw;
  }
  return null;
}

function composerContradictsEntry(
  composer: ComposerLike,
  entryItem: ComposerLike,
): boolean {
  const entryMetaId = extractMetadataAgentId(entryItem);
  if (entryMetaId) {
    // Callers already short-circuit when composer itself carries a metadata agentId, so an entry
    // stamped with a concrete agentId cannot match a different or unstamped composer.
    const composerMetaId = extractMetadataAgentId(composer);
    if (composerMetaId !== entryMetaId) return true;
  }
  return false;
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
  private readonly agentMeta = new Map<string, { provider: string; closed: boolean }>();
  private readonly visibleAgents = new Map<string, number>();
  private readonly workspaceActiveAgents = new Map<string, string | null>();
  private lastFocusedAgentId: string | null = null;
  private settings: TelemetrySettingsValues = DEFAULT_SETTINGS;
  private readonly listeners = new Set<() => void>();
  private version = 0;
  private emitting = false;
  private emitQueued = false;

  private applyAgentMeta(agentId: string, meta?: TrackedAgentMeta): boolean {
    if (!meta) return false;
    const prev = this.agentMeta.get(agentId);
    const nextProvider =
      typeof meta.provider === "string" && meta.provider.trim().length > 0
        ? meta.provider.trim()
        : (prev?.provider ?? "");
    const nextClosed =
      typeof meta.status === "string" && meta.status.trim().length > 0
        ? meta.status.trim().toLowerCase() === "closed"
        : (prev?.closed ?? false);
    if (prev && prev.provider === nextProvider && prev.closed === nextClosed) {
      return false;
    }
    this.agentMeta.set(agentId, { provider: nextProvider, closed: nextClosed });
    return true;
  }

  private knownProviderOf(agentId: string): string | null {
    const metaProvider = this.agentMeta.get(agentId)?.provider;
    if (metaProvider) return metaProvider;
    const sessionProvider = this.sessions.get(agentId)?.provider;
    return sessionProvider || null;
  }

  private isClosedAgent(agentId: string): boolean {
    return this.agentMeta.get(agentId)?.closed === true;
  }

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

  trackAgent(agentId: string, meta?: TrackedAgentMeta): void {
    let changed = false;
    if (!this.knownAgents.has(agentId)) {
      this.knownAgents.add(agentId);
      changed = true;
    }
    if (this.applyAgentMeta(agentId, meta)) changed = true;
    if (changed) this.emit();
  }

  trackAgentsBatch(entries: readonly TrackedAgentInput[]): void {
    let changed = false;
    for (const entry of entries) {
      const agentId = typeof entry === "string" ? entry : entry.id;
      if (!agentId) continue;
      if (!this.knownAgents.has(agentId)) {
        this.knownAgents.add(agentId);
        changed = true;
      }
      if (typeof entry !== "string" && this.applyAgentMeta(agentId, entry)) {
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
    const visibleAll = [...this.visibleAgents.keys()];
    const visibleKnown = visibleAll.filter((id) => this.knownAgents.has(id));
    const visibleSet = new Set(visibleAll);

    if (getComposers) {
      const candidates = [
        ...visibleAll,
        ...[...this.knownAgents].filter((id) => !visibleSet.has(id)),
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
        const providerEntries = liveEntries.filter((entry) => {
          if (composerContradictsEntry(composerLike, entry.item)) return false;
          if (!composerProvider) return true;
          return providersCompatible(
            composerProvider,
            entry.item.agent?.provider ?? this.knownProviderOf(entry.id),
          );
        });

        const targetModel = composerLike.agent.model ?? null;
        const targetMode = composerLike.agent.mode ?? null;
        const targetThinking = composerLike.agent.thinking ?? null;
        const targetPrompt = typeof composerLike.prompt === "string" ? composerLike.prompt : null;
        const targetOptions = stableSerialize(composerLike.agent.options ?? null);
        const targetMeta = stableSerialize(composerLike.agent.metadata ?? null);

        const matchesConfig = (item: ComposerLike): boolean =>
          Boolean(item.agent) &&
          (item.agent?.provider ?? null) === (composerProvider ?? null) &&
          (item.agent?.model ?? null) === targetModel &&
          (item.agent?.mode ?? null) === targetMode &&
          (item.agent?.thinking ?? null) === targetThinking &&
          stableSerialize(item.agent?.options ?? null) === targetOptions &&
          stableSerialize(item.agent?.metadata ?? null) === targetMeta;

        const matchFingerprint = (entries: readonly { id: string; item: ComposerLike }[]): string | null => {
          if (!entries.length) return null;
          const tierA = uniqueMatch(
            entries,
            (item) =>
              matchesConfig(item) &&
              (targetPrompt === null || (typeof item.prompt === "string" ? item.prompt : null) === targetPrompt),
          );
          if (tierA) return tierA;

          const tierB = uniqueMatch(entries, matchesConfig);
          if (tierB) return tierB;

          const tierC = uniqueMatch(
            entries,
            (item) =>
              Boolean(item.agent) &&
              (item.agent?.provider ?? null) === (composerProvider ?? null) &&
              stableSerialize(item.agent?.options ?? null) === targetOptions &&
              stableSerialize(item.agent?.metadata ?? null) === targetMeta,
          );
          return tierC;
        };

        const matchProviderOnly = (entries: readonly { id: string; item: ComposerLike }[]): string | null => {
          if (!composerProvider || !entries.length) return null;
          return uniqueMatch(
            entries,
            (item) =>
              Boolean(item.agent?.provider) &&
              providersCompatible(composerProvider, item.agent?.provider) &&
              (!targetModel || !item.agent?.model || item.agent.model === targetModel),
          );
        };

        const isLockedValid = (id: string | null | undefined): id is string => {
          if (!id || (!this.knownAgents.has(id) && !visibleSet.has(id))) return false;
          const lockedLive = liveEntries.filter((entry) => entry.id === id);
          if (lockedLive.length > 0) {
            return lockedLive.some(
              (entry) =>
                !composerContradictsEntry(composerLike, entry.item) &&
                providersCompatible(composerProvider, entry.item.agent?.provider) &&
                matchesConfig(entry.item),
            );
          }
          return providersCompatible(composerProvider, this.knownProviderOf(id));
        };

        if (visibleAll.length > 0) {
          const visibleProviderEntries = providerEntries.filter((entry) => visibleSet.has(entry.id));
          const visibleActiveEntries = visibleProviderEntries.filter((entry) => !this.isClosedAgent(entry.id));

          const visibleFp = matchFingerprint(visibleProviderEntries) ?? matchFingerprint(visibleActiveEntries);
          if (visibleFp) return visibleFp;

          if (isLockedValid(lockedAgentId) && visibleSet.has(lockedAgentId)) {
            return lockedAgentId;
          }

          const visibleTierD =
            matchProviderOnly(visibleProviderEntries) ?? matchProviderOnly(visibleActiveEntries);
          if (visibleTierD) return visibleTierD;

          const compatibleVisible = composerProvider
            ? visibleKnown.filter((id) => {
                const knownProvider = this.knownProviderOf(id);
                if (knownProvider === null || !providersCompatible(composerProvider, knownProvider)) {
                  return false;
                }
                const liveForId = liveEntries.filter((entry) => entry.id === id);
                if (liveForId.length > 0 && liveForId.every((entry) => composerContradictsEntry(composerLike, entry.item))) {
                  return false;
                }
                return true;
              })
            : visibleKnown;
          if (compatibleVisible.length === 1 && visibleAll.length === visibleKnown.length) {
            return compatibleVisible[0];
          }
          if (compatibleVisible.length > 1 && visibleAll.length === visibleKnown.length) {
            const activeCompatibleVisible = compatibleVisible.filter((id) => !this.isClosedAgent(id));
            if (activeCompatibleVisible.length === 1) {
              return activeCompatibleVisible[0];
            }
          }
          return null;
        }

        const activeProviderEntries = providerEntries.filter((entry) => !this.isClosedAgent(entry.id));
        const activeFp = matchFingerprint(activeProviderEntries);
        if (activeFp) return activeFp;

        const allFp = matchFingerprint(providerEntries);
        if (allFp) return allFp;

        if (isLockedValid(lockedAgentId)) {
          return lockedAgentId;
        }

        const tierD = matchProviderOnly(activeProviderEntries) ?? matchProviderOnly(providerEntries);
        if (tierD) return tierD;
      } else if (lockedAgentId && this.knownAgents.has(lockedAgentId)) {
        return lockedAgentId;
      }

      return null;
    }

    if (lockedAgentId && this.knownAgents.has(lockedAgentId)) {
      if (providersCompatible(composerProvider, this.knownProviderOf(lockedAgentId))) {
        return lockedAgentId;
      }
    }

    if (visibleKnown.length > 0) {
      const compatibleVisible = composerProvider
        ? visibleKnown.filter((id) => providersCompatible(composerProvider, this.knownProviderOf(id)))
        : visibleKnown;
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
    const hadMeta = this.agentMeta.delete(agentId);
    const hadSession = this.sessions.delete(agentId);
    if (hadSession || hadKnown || hadMeta || hadFocused) this.emit();
  }

  deleteSessionsBatch(agentIds: readonly string[]): void {
    let changed = false;
    for (const agentId of agentIds) {
      const hadFocused = this.lastFocusedAgentId === agentId;
      if (hadFocused) this.lastFocusedAgentId = null;
      const hadKnown = this.knownAgents.delete(agentId);
      const hadMeta = this.agentMeta.delete(agentId);
      const hadSession = this.sessions.delete(agentId);
      if (hadSession || hadKnown || hadMeta || hadFocused) changed = true;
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
      this.agentMeta.size > 0 ||
      this.visibleAgents.size > 0 ||
      this.workspaceActiveAgents.size > 0 ||
      this.lastFocusedAgentId !== null;
    this.sessions.clear();
    this.knownAgents.clear();
    this.agentMeta.clear();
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
