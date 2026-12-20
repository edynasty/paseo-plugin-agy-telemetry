import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  OMP_ULTRA_BUCKET_ID,
  OMP_ULTRA_GROUP_NAME,
  isUltraMonthlyGroup,
  type QuotaGroup,
} from "../../shared/console/contracts";

const execFileAsync = promisify(execFile);

const CACHE_TTL_MS = 2 * 60_000;
const OMP_TIMEOUT_MS = 8_000;

export interface UltraMonthlyAllowance {
  email: string | null;
  remainingFraction: number;
  resetTime: string | null;
  fetchedAt: number;
}

interface CacheState {
  fetchedAt: number;
  entries: UltraMonthlyAllowance[];
}

let cache: CacheState | null = null;
let inflight: Promise<UltraMonthlyAllowance[]> | null = null;

function resolveOmpBinaries(): string[] {
  const home = process.env.HOME || os.homedir();
  const candidates = [
    "omp",
    ...(home
      ? [
          path.join(home, ".bun", "bin", "omp"),
          path.join(home, ".local", "bin", "omp"),
        ]
      : []),
    "/opt/homebrew/bin/omp",
    "/usr/local/bin/omp",
  ];
  return [...new Set(candidates)];
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function parseOmpUltraAllowances(rawJson: string): UltraMonthlyAllowance[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const reports = (parsed as { reports?: unknown }).reports;
  if (!Array.isArray(reports)) return [];

  const out: UltraMonthlyAllowance[] = [];
  for (const report of reports) {
    if (!report || typeof report !== "object") continue;
    const rec = report as {
      provider?: unknown;
      fetchedAt?: unknown;
      limits?: unknown;
      metadata?: unknown;
    };
    if (rec.provider !== "google-ai-ultra") continue;
    const limits = Array.isArray(rec.limits) ? rec.limits : [];
    const monthly = limits.find((item) => {
      if (!item || typeof item !== "object") return false;
      const limit = item as { id?: unknown; window?: { id?: unknown } };
      return limit.id === "monthly" || limit.window?.id === "monthly";
    }) as
      | {
          amount?: { remainingFraction?: unknown; usedFraction?: unknown };
          window?: { resetsAt?: unknown };
        }
      | undefined;
    if (!monthly?.amount) continue;

    let remainingFraction: number | null = null;
    if (
      typeof monthly.amount.remainingFraction === "number" &&
      Number.isFinite(monthly.amount.remainingFraction)
    ) {
      remainingFraction = clamp01(monthly.amount.remainingFraction);
    } else if (
      typeof monthly.amount.usedFraction === "number" &&
      Number.isFinite(monthly.amount.usedFraction)
    ) {
      remainingFraction = clamp01(1 - monthly.amount.usedFraction);
    }
    if (remainingFraction === null) continue;

    const resetsAt = monthly.window?.resetsAt;
    const resetTime =
      typeof resetsAt === "number" && Number.isFinite(resetsAt) && resetsAt > 0
        ? new Date(resetsAt).toISOString()
        : null;

    const rawEmail =
      rec.metadata && typeof rec.metadata === "object"
        ? (rec.metadata as { email?: unknown }).email
        : null;
    const email =
      typeof rawEmail === "string" && rawEmail.trim().length > 0
        ? rawEmail.trim().toLowerCase()
        : null;

    const fetchedAt =
      typeof rec.fetchedAt === "number" && Number.isFinite(rec.fetchedAt)
        ? rec.fetchedAt
        : Date.now();

    out.push({ email, remainingFraction, resetTime, fetchedAt });
  }
  return out;
}

async function fetchOmpUltraAllowances(): Promise<UltraMonthlyAllowance[]> {
  for (const bin of resolveOmpBinaries()) {
    if (bin.includes(path.sep) && !fs.existsSync(bin)) continue;
    try {
      const { stdout } = await execFileAsync(bin, ["usage", "--json"], {
        timeout: OMP_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, NO_COLOR: "1" },
      });
      const jsonStart = stdout.indexOf("{");
      if (jsonStart < 0) return [];
      return parseOmpUltraAllowances(stdout.slice(jsonStart));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "EACCES") continue;
      // Binary ran but returned non-zero / timed out: don't keep trying other paths.
      return [];
    }
  }
  return [];
}

export function refreshOmpUltraQuota(options?: {
  force?: boolean;
  onUpdated?: () => void;
}): Promise<UltraMonthlyAllowance[]> {
  const now = Date.now();
  if (!options?.force && cache && now - cache.fetchedAt < CACHE_TTL_MS) {
    return Promise.resolve(cache.entries);
  }
  if (inflight) return inflight;
  const prevKey = cache ? JSON.stringify(cache.entries) : "";
  const task = fetchOmpUltraAllowances()
    .then((entries) => {
      cache = { fetchedAt: Date.now(), entries };
      if (options?.onUpdated && JSON.stringify(entries) !== prevKey) {
        options.onUpdated();
      }
      return entries;
    })
    .catch(() => cache?.entries ?? [])
    .finally(() => {
      if (inflight === task) inflight = null;
    });
  inflight = task;
  return task;
}

export function isUltraPlan(plan: string | null | undefined): boolean {
  return typeof plan === "string" && /ultra/i.test(plan);
}

export function mergeUltraAllowanceQuota(
  quota: QuotaGroup[] | null,
  account: { plan: string | null | undefined; email: string | null | undefined },
  entries: readonly UltraMonthlyAllowance[] = cache?.entries ?? [],
): QuotaGroup[] | null {
  if (!isUltraPlan(account.plan) || entries.length === 0) return quota;
  const normalizedEmail = account.email?.trim().toLowerCase() ?? null;
  const match =
    (normalizedEmail ? entries.find((entry) => entry.email === normalizedEmail) : null) ??
    (entries.length === 1 && entries[0]!.email === null ? entries[0]! : null);
  if (!match) return quota;

  const base = (quota ?? []).filter((group) => !isUltraMonthlyGroup(group));
  return [
    ...base,
    {
      name: OMP_ULTRA_GROUP_NAME,
      buckets: [
        {
          id: OMP_ULTRA_BUCKET_ID,
          name: "Monthly allowance",
          window: "monthly",
          remainingFraction: match.remainingFraction,
          resetTime: match.resetTime,
          disabled: false,
        },
      ],
    },
  ];
}
