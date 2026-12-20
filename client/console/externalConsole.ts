import type { ExternalConsoleStatus } from "../../shared/console/contracts";

export interface ExternalConsoleSnapshot extends ExternalConsoleStatus {
  readonly resolved: boolean;
}

class ExternalConsoleStore {
  private current: ExternalConsoleSnapshot = {
    resolved: false,
    active: false,
    pluginId: null,
  };
  private readonly listeners = new Set<() => void>();

  getSnapshot = (): ExternalConsoleSnapshot => this.current;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  setStatus(status: ExternalConsoleStatus): void {
    if (
      this.current.resolved &&
      this.current.active === status.active &&
      this.current.pluginId === status.pluginId
    ) {
      return;
    }
    this.current = {
      resolved: true,
      active: status.active,
      pluginId: status.pluginId,
    };
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // ignore subscriber errors
      }
    }
  }

  reset(): void {
    this.current = { resolved: false, active: false, pluginId: null };
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // ignore subscriber errors
      }
    }
  }
}

export const externalConsoleStore = new ExternalConsoleStore();
