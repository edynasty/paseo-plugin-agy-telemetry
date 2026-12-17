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

  resolveComposerSession(
    composer: unknown,
    getComposers?: (agentId: string) => readonly unknown[],
  ): SessionTelemetrySnapshot | null {
    const visibleAgy = [...this.visibleAgents.keys()].filter((id) => this.knownAgents.has(id));

    if (getComposers) {
      const candidates = [
        ...visibleAgy,
        ...[...this.knownAgents].filter((id) => !this.visibleAgents.has(id)),
      ];
      for (const id of candidates) {
        try {
          const items = getComposers(id);
          if (items.some((item) => item === composer)) {
            return this.sessions.get(id) ?? null;
          }
        } catch {
          /* ignore unavailable composer lookup */
        }
      }
    }

    if (visibleAgy.length > 0) {
      if (this.lastFocusedAgentId && visibleAgy.includes(this.lastFocusedAgentId)) {
        return this.sessions.get(this.lastFocusedAgentId) ?? null;
      }
      return this.sessions.get(visibleAgy[visibleAgy.length - 1]) ?? null;
    }

    if (this.visibleAgents.size > 0) {
      return null;
    }

    return this.getLastFocusedSession();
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
