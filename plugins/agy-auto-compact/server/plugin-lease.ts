import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface PluginLeaseRecord {
  pluginId: string;
  pid: number;
  priority: number;
  startedAtMs: number;
  updatedAtMs: number;
}

export interface PluginLeaseStatus {
  channel: string;
  pluginId: string;
  isOwner: boolean;
  ownerPluginId: string | null;
  legacyExternalActive: boolean;
}

const LEASE_STALE_MS = 45_000;
const HEARTBEAT_MS = 12_000;

export function getPaseoHomeDir(): string {
  return process.env.PASEO_HOME || path.join(os.homedir(), ".paseo");
}

export function getLeaseDir(channel: string): string {
  return path.join(getPaseoHomeDir(), "plugin-data", channel);
}

export function getLeaseFilePath(channel: string): string {
  return path.join(getLeaseDir(channel), "owner.json");
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means the process exists even though we cannot signal it.
    return code === "EPERM";
  }
}

export function readLeaseRecord(channel: string): PluginLeaseRecord | null {
  try {
    const raw = fs.readFileSync(getLeaseFilePath(channel), "utf8");
    const parsed = JSON.parse(raw) as Partial<PluginLeaseRecord>;
    if (
      !parsed ||
      typeof parsed.pluginId !== "string" ||
      typeof parsed.pid !== "number" ||
      typeof parsed.priority !== "number" ||
      typeof parsed.updatedAtMs !== "number"
    ) {
      return null;
    }
    return {
      pluginId: parsed.pluginId,
      pid: parsed.pid,
      priority: parsed.priority,
      startedAtMs: typeof parsed.startedAtMs === "number" ? parsed.startedAtMs : parsed.updatedAtMs,
      updatedAtMs: parsed.updatedAtMs,
    };
  } catch {
    return null;
  }
}

export function isLeaseRecordLive(record: PluginLeaseRecord | null, now = Date.now()): boolean {
  if (!record) return false;
  if (now - record.updatedAtMs > LEASE_STALE_MS) return false;
  return isProcessAlive(record.pid);
}

function writeLeaseRecord(channel: string, record: PluginLeaseRecord): void {
  const dir = getLeaseDir(channel);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = getLeaseFilePath(channel);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, filePath);
}

export interface PluginLeaseOptions {
  channel: string;
  pluginId: string;
  priority: number;
  /**
   * Optional legacy marker filename (inside `getLeaseDir(channel)`).
   * If no live `owner.json` exists AND this marker already exists while we do NOT own it,
   * we treat a legacy (pre-lease) standalone plugin as active and yield until the marker clears.
   */
  legacyMarkerFile?: string;
  onOwnershipChange?: (status: PluginLeaseStatus) => void;
}

export class PluginLeaseController {
  private readonly channel: string;
  private readonly pluginId: string;
  private readonly priority: number;
  private readonly legacyMarkerFile: string | null;
  private readonly startedAtMs = Date.now();
  private readonly onOwnershipChange?: (status: PluginLeaseStatus) => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private ownedBySelf = false;
  private lastStatus: PluginLeaseStatus;

  constructor(options: PluginLeaseOptions) {
    this.channel = options.channel;
    this.pluginId = options.pluginId;
    this.priority = options.priority;
    this.legacyMarkerFile = options.legacyMarkerFile ?? null;
    this.onOwnershipChange = options.onOwnershipChange;
    this.lastStatus = {
      channel: this.channel,
      pluginId: this.pluginId,
      isOwner: false,
      ownerPluginId: null,
      legacyExternalActive: false,
    };
  }

  private legacyMarkerExists(): boolean {
    if (!this.legacyMarkerFile) return false;
    try {
      return fs.existsSync(path.join(getLeaseDir(this.channel), this.legacyMarkerFile));
    } catch {
      return false;
    }
  }

  start(): PluginLeaseStatus {
    this.stopped = false;
    const status = this.refresh();
    if (!this.timer) {
      this.timer = setInterval(() => {
        if (!this.stopped) this.refresh();
      }, HEARTBEAT_MS);
      this.timer.unref?.();
    }
    return status;
  }

  refresh(): PluginLeaseStatus {
    if (this.stopped) return this.lastStatus;
    const now = Date.now();
    const existing = readLeaseRecord(this.channel);
    const live = isLeaseRecordLive(existing, now);

    // Check legacy pre-lease standalone plugin only when NO owner.json exists at all.
    // If an owner.json record already exists on disk (even if stale/dead after a crash),
    // the leftover marker came from a lease-aware plugin and must NOT block reclaiming ownership.
    if (existing === null && !live && !this.ownedBySelf && this.legacyMarkerExists()) {
      const status: PluginLeaseStatus = {
        channel: this.channel,
        pluginId: this.pluginId,
        isOwner: false,
        ownerPluginId: `${this.channel} (legacy)`,
        legacyExternalActive: true,
      };
      this.commitStatus(status);
      return status;
    }

    const isSameInstance =
      live && existing !== null && existing.pluginId === this.pluginId && existing.pid === process.pid;
    const shouldClaim =
      !live ||
      isSameInstance ||
      (existing !== null && existing.priority < this.priority) ||
      (existing !== null &&
        existing.priority === this.priority &&
        existing.pluginId === this.pluginId &&
        existing.startedAtMs <= this.startedAtMs);

    if (shouldClaim) {
      try {
        writeLeaseRecord(this.channel, {
          pluginId: this.pluginId,
          pid: process.pid,
          priority: this.priority,
          startedAtMs: this.startedAtMs,
          updatedAtMs: now,
        });
        this.ownedBySelf = true;
        const status: PluginLeaseStatus = {
          channel: this.channel,
          pluginId: this.pluginId,
          isOwner: true,
          ownerPluginId: this.pluginId,
          legacyExternalActive: false,
        };
        this.commitStatus(status);
        return status;
      } catch {
        // Fall back to non-owner if lease directory is temporarily unwritable.
      }
    }

    this.ownedBySelf = false;
    const status: PluginLeaseStatus = {
      channel: this.channel,
      pluginId: this.pluginId,
      isOwner: false,
      ownerPluginId: live && existing ? existing.pluginId : null,
      legacyExternalActive: false,
    };
    this.commitStatus(status);
    return status;
  }

  status(): PluginLeaseStatus {
    return this.lastStatus;
  }

  isOwner(): boolean {
    return this.refresh().isOwner;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const existing = readLeaseRecord(this.channel);
    if (existing && existing.pluginId === this.pluginId && existing.pid === process.pid) {
      try {
        fs.rmSync(getLeaseFilePath(this.channel), { force: true });
      } catch {
        // ignore cleanup race
      }
    }
    this.ownedBySelf = false;
    this.lastStatus = {
      channel: this.channel,
      pluginId: this.pluginId,
      isOwner: false,
      ownerPluginId: null,
      legacyExternalActive: false,
    };
  }

  private commitStatus(next: PluginLeaseStatus): void {
    const changed =
      next.isOwner !== this.lastStatus.isOwner ||
      next.ownerPluginId !== this.lastStatus.ownerPluginId ||
      next.legacyExternalActive !== this.lastStatus.legacyExternalActive;
    this.lastStatus = next;
    if (changed) {
      try {
        this.onOwnershipChange?.(next);
      } catch {
        // ignore listener failure
      }
    }
  }
}
