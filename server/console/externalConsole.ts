import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExternalConsoleStatus } from "../../shared/console/contracts";

const SELF_PLUGIN_ID = "agy-telemetry";
const KNOWN_EXTERNAL_IDS = new Set([
  "antigravity-accounts",
  "antigravity-console",
  "paseo-antigravity-console",
]);
const SOURCE_PATTERN = /paseo-antigravity-console|antigravity-accounts|antigravity-console/i;
const POLL_INTERVAL_MS = 3_000;

export function resolvePaseoHome(): string {
  const fromEnv = process.env.PASEO_HOME?.trim();
  return fromEnv ? path.resolve(fromEnv) : path.join(os.homedir(), ".paseo");
}

function statSignature(filePath: string): string {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "missing";
  }
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function manifestMatchesExternalConsole(pluginDir: string): boolean {
  const manifest = readJsonObject(path.join(pluginDir, "paseo-plugin.json"));
  if (!manifest) return false;
  const id = typeof manifest.id === "string" ? manifest.id.trim() : "";
  return id !== SELF_PLUGIN_ID && KNOWN_EXTERNAL_IDS.has(id);
}

/**
 * Detects whether an external Antigravity Console (`antigravity-accounts` / `paseo-antigravity-console`)
 * plugin is enabled on the same Paseo daemon without requiring any changes to that plugin.
 */
export function detectExternalConsole(homeDir = resolvePaseoHome()): ExternalConsoleStatus {
  const configPath = path.join(homeDir, "config.json");
  const config = readJsonObject(configPath);
  if (!config) return { active: false, pluginId: null };
  if (config.pluginsEnabled === false) return { active: false, pluginId: null };

  const plugins = config.plugins;
  if (!plugins || typeof plugins !== "object" || Array.isArray(plugins)) {
    return { active: false, pluginId: null };
  }

  const sources = readJsonObject(path.join(homeDir, "plugins", "sources.json"));

  for (const [pluginId, rawEntry] of Object.entries(plugins as Record<string, unknown>)) {
    if (pluginId === SELF_PLUGIN_ID) continue;
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as { enabled?: unknown; path?: unknown };
    if (entry.enabled === false) continue;

    if (KNOWN_EXTERNAL_IDS.has(pluginId)) {
      return { active: true, pluginId };
    }

    const src = sources?.[pluginId];
    if (src && typeof src === "object" && !Array.isArray(src)) {
      const srcRec = src as { remote?: unknown; registry?: { id?: unknown } };
      const remote = typeof srcRec.remote === "string" ? srcRec.remote : "";
      const regId = typeof srcRec.registry?.id === "string" ? srcRec.registry.id : "";
      if (SOURCE_PATTERN.test(remote) || SOURCE_PATTERN.test(regId)) {
        return { active: true, pluginId };
      }
    }

    if (typeof entry.path === "string" && entry.path.trim().length > 0) {
      if (manifestMatchesExternalConsole(entry.path.trim())) {
        return { active: true, pluginId };
      }
    }
  }

  return { active: false, pluginId: null };
}

export class ExternalConsoleMonitor {
  private lastSig = "";
  private current: ExternalConsoleStatus = { active: false, pluginId: null };
  private timer: NodeJS.Timeout | null = null;
  private readonly listeners = new Set<(status: ExternalConsoleStatus) => void>();

  constructor(private readonly homeProvider: () => string = resolvePaseoHome) {
    this.refresh();
  }

  start(): ExternalConsoleStatus {
    this.refresh();
    if (!this.timer) {
      this.timer = setInterval(() => {
        this.refresh();
      }, POLL_INTERVAL_MS);
      this.timer.unref?.();
    }
    return this.current;
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.listeners.clear();
  }

  onChange(listener: (status: ExternalConsoleStatus) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  status(): ExternalConsoleStatus {
    return this.current;
  }

  isActive(): boolean {
    return this.current.active;
  }

  refresh(): ExternalConsoleStatus {
    const home = this.homeProvider();
    const sig = `${home}|${statSignature(path.join(home, "config.json"))}|${statSignature(path.join(home, "plugins", "sources.json"))}`;
    if (sig === this.lastSig) return this.current;
    this.lastSig = sig;
    const next = detectExternalConsole(home);
    const changed = next.active !== this.current.active || next.pluginId !== this.current.pluginId;
    this.current = next;
    if (changed) {
      for (const listener of this.listeners) {
        try {
          listener(next);
        } catch (err) {
          console.error("[agy-telemetry] external console change listener failed:", err);
        }
      }
    }
    return next;
  }
}
