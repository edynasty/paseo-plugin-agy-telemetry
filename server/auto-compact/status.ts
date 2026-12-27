import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AutoCompactStatus } from "../../shared/auto-compact";
import type { PluginLeaseStatus } from "../plugin-lease";
import { BRAKE_HOOK_SCRIPT_SOURCE } from "./brake-script-source";
import {
  ensureDataDirs,
  getConfigPath,
  getDataDir,
  getLatestCompactTimestamp,
  readConfig,
} from "./config";

const HOOK_GROUP_NAME = "paseo-agy-auto-compact";
const HOOK_SCRIPT_BASENAME = "agy-pre-invocation-brake.mjs";
const AGY_VERSION_CACHE_TTL_MS = 5 * 60 * 1000;
const SEMVER_RE = /\b(\d+\.\d+\.\d+(?:[-+][^\s]+)?)\b/;

let cachedAgyVersion: string | null | undefined;
let cachedAgyVersionAt = 0;

export function parseAgyVersion(raw: string): string | null {
  const match = SEMVER_RE.exec(String(raw || "").trim());
  return match ? match[1] : null;
}

export function isNativeOverrideSupported(version: string | null): boolean {
  if (!version) return false;
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 32)));
}

export function detectAgyVersion(options?: { bypassCache?: boolean }): string | null {
  if (typeof process.env.PASEO_AGY_VERSION_OVERRIDE === "string") {
    const raw = process.env.PASEO_AGY_VERSION_OVERRIDE.trim();
    if (!raw || raw.toLowerCase() === "none") return null;
    return parseAgyVersion(raw);
  }

  const now = Date.now();
  if (
    !options?.bypassCache &&
    cachedAgyVersion !== undefined &&
    now - cachedAgyVersionAt < AGY_VERSION_CACHE_TTL_MS
  ) {
    return cachedAgyVersion;
  }

  const home = process.env.HOME || os.homedir();
  const candidates = [
    "agy",
    ...(home
      ? [path.join(home, ".local", "bin", "agy"), path.join(home, ".gemini", "bin", "agy")]
      : []),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ];

  let detected: string | null = null;
  for (const bin of [...new Set(candidates)]) {
    try {
      const out = execFileSync(bin, ["--version"], {
        encoding: "utf8",
        timeout: 1500,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const parsed = parseAgyVersion(out);
      if (parsed) {
        detected = parsed;
        break;
      }
    } catch {
      // Try next candidate path
    }
  }

  cachedAgyVersion = detected;
  cachedAgyVersionAt = now;
  return detected;
}

interface AgyHookAction {
  type?: string;
  command?: string;
  timeout?: number;
  hooks?: AgyHookAction[];
}

interface AgyHookGroup {
  PreInvocation?: AgyHookAction[];
  [key: string]: unknown;
}

type AgyHooksFile = Record<string, unknown>;

export function getHooksFilePath(): string {
  const geminiDir = process.env.ANTIGRAVITY_GEMINI_DIR || path.join(os.homedir(), ".gemini");
  return path.join(geminiDir, "config", "hooks.json");
}

function toDisplayPath(filePath: string): string {
  const home = os.homedir();
  if (home && (filePath === home || filePath.startsWith(`${home}${path.sep}`))) {
    return `~${filePath.slice(home.length)}`;
  }
  return filePath;
}

export function getInstalledHookScriptPath(): string {
  return path.join(getDataDir(), HOOK_SCRIPT_BASENAME);
}

export function resolveBundledHookScriptPath(): string | null {
  const candidates: string[] = [
    path.join(process.cwd(), "scripts", HOOK_SCRIPT_BASENAME),
  ];

  try {
    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(
      path.resolve(moduleDir, "..", "..", "scripts", HOOK_SCRIPT_BASENAME),
      path.resolve(moduleDir, "..", "scripts", HOOK_SCRIPT_BASENAME),
      path.resolve(moduleDir, "scripts", HOOK_SCRIPT_BASENAME),
    );
  } catch {
    // Ignore when bundled without file URL
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function resolveNodeBinary(): string {
  const execBase = path.basename(process.execPath).toLowerCase();
  if (execBase === "node" || execBase === "node.exe" || execBase.startsWith("node-")) {
    return process.execPath;
  }
  return "node";
}

function quoteCommandArg(arg: string): string {
  return /\s/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}

type HooksFileReadResult =
  | { ok: true; exists: false; hooks: AgyHooksFile; rawText: "" }
  | { ok: true; exists: true; hooks: AgyHooksFile; rawText: string }
  | { ok: false; error: string };

function readHooksFileSafe(filePath: string): HooksFileReadResult {
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { ok: true, exists: false, hooks: {}, rawText: "" };
    }
    return { ok: false, error: `Failed to read ${toDisplayPath(filePath)}: ${String(err)}` };
  }
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: `${toDisplayPath(filePath)} must contain a JSON object.` };
    }
    return { ok: true, exists: true, hooks: parsed as AgyHooksFile, rawText };
  } catch (err) {
    return {
      ok: false,
      error: `${toDisplayPath(filePath)} contains invalid JSON (${err instanceof Error ? err.message : String(err)}).`,
    };
  }
}

function readHooksFile(filePath: string): AgyHooksFile {
  const res = readHooksFileSafe(filePath);
  return res.ok ? res.hooks : {};
}

export function extractBrakeHookScriptPath(command: string): string | null {
  if (typeof command !== "string" || !command.includes(HOOK_SCRIPT_BASENAME)) {
    return null;
  }
  const tokens: string[] = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(command)) !== null) {
    const raw =
      match[1] !== undefined
        ? match[1].replace(/\\(["\\])/g, "$1")
        : match[2] !== undefined
          ? match[2]
          : match[3];
    if (raw) tokens.push(raw);
  }
  const found = tokens.find(
    (tok) =>
      tok === HOOK_SCRIPT_BASENAME ||
      tok.endsWith(`/${HOOK_SCRIPT_BASENAME}`) ||
      tok.endsWith(`\\${HOOK_SCRIPT_BASENAME}`),
  );
  if (!found) return null;
  if (found.startsWith("~/")) {
    return path.join(os.homedir(), found.slice(2));
  }
  return found;
}

function collectBrakeHookCommands(actions: unknown, out: string[]): void {
  if (!Array.isArray(actions)) return;
  for (const item of actions) {
    if (!item || typeof item !== "object") continue;
    const action = item as AgyHookAction;
    if (typeof action.command === "string" && action.command.includes(HOOK_SCRIPT_BASENAME)) {
      out.push(action.command);
    }
    if (Array.isArray(action.hooks)) {
      collectBrakeHookCommands(action.hooks, out);
    }
  }
}

export interface AutoCompactHookInspection {
  registered: boolean;
  healthy: boolean;
  scriptPath: string | null;
}

export function inspectAutoCompactHook(hooks: AgyHooksFile): AutoCompactHookInspection {
  const commands: string[] = [];
  collectBrakeHookCommands(hooks.PreInvocation, commands);
  for (const entry of Object.values(hooks)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const group = entry as AgyHookGroup;
    collectBrakeHookCommands(group.PreInvocation, commands);
  }
  if (commands.length === 0) {
    return { registered: false, healthy: false, scriptPath: null };
  }
  let firstScriptPath: string | null = null;
  for (const cmd of commands) {
    const scriptPath = extractBrakeHookScriptPath(cmd);
    if (scriptPath && firstScriptPath === null) {
      firstScriptPath = scriptPath;
    }
    if (scriptPath && fs.existsSync(scriptPath)) {
      return { registered: true, healthy: true, scriptPath };
    }
  }
  return { registered: true, healthy: false, scriptPath: firstScriptPath };
}

export function hasAutoCompactHook(hooks: AgyHooksFile): boolean {
  return inspectAutoCompactHook(hooks).registered;
}

function stripBrokenBrakeActions(actions: unknown): AgyHookAction[] {
  if (!Array.isArray(actions)) return [];
  const kept: AgyHookAction[] = [];
  for (const item of actions) {
    if (!item || typeof item !== "object") {
      kept.push(item as AgyHookAction);
      continue;
    }
    const action = item as AgyHookAction;
    if (typeof action.command === "string" && action.command.includes(HOOK_SCRIPT_BASENAME)) {
      const scriptPath = extractBrakeHookScriptPath(action.command);
      if (!scriptPath || !fs.existsSync(scriptPath)) {
        continue;
      }
    }
    if (Array.isArray(action.hooks)) {
      const nextNested = stripBrokenBrakeActions(action.hooks);
      if (nextNested.length === 0 && !action.command) {
        continue;
      }
      kept.push({ ...action, hooks: nextNested });
      continue;
    }
    kept.push(action);
  }
  return kept;
}

function stripBrokenBrakeHooks(hooks: AgyHooksFile): AgyHooksFile {
  const next: AgyHooksFile = { ...hooks };
  if (Array.isArray(next.PreInvocation)) {
    const cleaned = stripBrokenBrakeActions(next.PreInvocation);
    if (cleaned.length > 0) next.PreInvocation = cleaned;
    else delete next.PreInvocation;
  }
  for (const [key, entry] of Object.entries(next)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const group = entry as AgyHookGroup;
    if (!Array.isArray(group.PreInvocation)) continue;
    const cleaned = stripBrokenBrakeActions(group.PreInvocation);
    next[key] = { ...group, PreInvocation: cleaned };
  }
  return next;
}

export function materializeHookScriptToDataDir(sourcePath: string | null): string {
  ensureDataDirs();
  const targetPath = getInstalledHookScriptPath();
  const srcBuf = sourcePath
    ? fs.readFileSync(sourcePath)
    : Buffer.from(BRAKE_HOOK_SCRIPT_SOURCE, "utf8");
  try {
    if (fs.existsSync(targetPath)) {
      const dstBuf = fs.readFileSync(targetPath);
      if (srcBuf.equals(dstBuf)) return targetPath;
    }
  } catch {
    // fall through
  }
  const tmpPath = `${targetPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, srcBuf);
  fs.chmodSync(tmpPath, 0o755);
  fs.renameSync(tmpPath, targetPath);
  return targetPath;
}

export function syncInstalledHookScript(): void {
  try {
    const installedPath = getInstalledHookScriptPath();
    const hookInspection = inspectAutoCompactHook(readHooksFile(getHooksFilePath()));
    if (!fs.existsSync(installedPath) && hookInspection.scriptPath !== installedPath) return;
    const bundledPath = resolveBundledHookScriptPath();
    materializeHookScriptToDataDir(bundledPath);
  } catch (err) {
    console.error("[agy-auto-compact] Failed to sync installed hook script:", err);
  }
}

export function getAutoCompactStatus(ownership: PluginLeaseStatus): AutoCompactStatus {
  const hooksFilePath = getHooksFilePath();
  const bundledScriptPath = resolveBundledHookScriptPath();
  const hooks = readHooksFile(hooksFilePath);
  const hookInspection = inspectAutoCompactHook(hooks);
  const cfg = readConfig();
  const agyVersion = detectAgyVersion();

  return {
    hookInstalled: hookInspection.healthy,
    hooksFilePath: toDisplayPath(hooksFilePath),
    hookScriptPath: toDisplayPath(bundledScriptPath ?? getInstalledHookScriptPath()),
    configFilePath: toDisplayPath(getConfigPath()),
    activeThresholdTokens: cfg.thresholdTokens,
    lastCompactAt: getLatestCompactTimestamp(),
    agyVersion,
    nativeOverrideSupported: isNativeOverrideSupported(agyVersion),
    ownership: {
      isOwner: ownership.isOwner,
      ownerPluginId: ownership.ownerPluginId,
      legacyExternalActive: ownership.legacyExternalActive,
    },
  };
}

export function installAutoCompactHook() {
  const hooksFilePath = getHooksFilePath();
  const bundledScriptPath = resolveBundledHookScriptPath();
  const hooksRead = readHooksFileSafe(hooksFilePath);
  if (!hooksRead.ok) {
    return {
      hookInstalled: false,
      code: "hooks_file_invalid" as const,
      hookScriptPath: toDisplayPath(bundledScriptPath ?? getInstalledHookScriptPath()),
      message: `${hooksRead.error} 已拒绝覆盖 ${toDisplayPath(hooksFilePath)}。`,
    };
  }
  const hooks = hooksRead.hooks;
  const hookInspection = inspectAutoCompactHook(hooks);
  if (hookInspection.healthy) {
    const stablePath = materializeHookScriptToDataDir(bundledScriptPath);
    return {
      hookInstalled: true,
      code: "already_installed" as const,
      hookScriptPath: toDisplayPath(stablePath),
      message: "AGY PreInvocation Hook 已挂载，无需重复安装。",
    };
  }

  const repairedBroken = hookInspection.registered;
  const stableScriptPath = materializeHookScriptToDataDir(bundledScriptPath);
  const nodeBin = resolveNodeBinary();
  const command = `${quoteCommandArg(nodeBin)} ${quoteCommandArg(stableScriptPath)}`;

  const cleanedHooks = repairedBroken ? stripBrokenBrakeHooks(hooks) : hooks;
  const existingGroup =
    cleanedHooks[HOOK_GROUP_NAME] &&
    typeof cleanedHooks[HOOK_GROUP_NAME] === "object" &&
    !Array.isArray(cleanedHooks[HOOK_GROUP_NAME])
      ? (cleanedHooks[HOOK_GROUP_NAME] as AgyHookGroup)
      : {};
  const existingPre = Array.isArray(existingGroup.PreInvocation) ? existingGroup.PreInvocation : [];

  const nextHooks: AgyHooksFile = {
    ...cleanedHooks,
    [HOOK_GROUP_NAME]: {
      ...existingGroup,
      PreInvocation: [
        ...existingPre,
        {
          type: "command",
          command,
          timeout: 5,
        },
      ],
    },
  };

  let resolvedHooksPath = hooksFilePath;
  let existingMode: number | null = null;
  try {
    resolvedHooksPath = fs.realpathSync(hooksFilePath);
    existingMode = fs.statSync(resolvedHooksPath).mode & 0o777;
  } catch {
    // Write directly when file does not exist yet
  }

  fs.mkdirSync(path.dirname(resolvedHooksPath), { recursive: true });
  if (hooksRead.exists) {
    try {
      const currentRaw = fs.readFileSync(resolvedHooksPath, "utf8");
      if (currentRaw !== hooksRead.rawText) {
        return {
          hookInstalled: false,
          code: "hooks_file_invalid" as const,
          hookScriptPath: toDisplayPath(stableScriptPath),
          message: `${toDisplayPath(hooksFilePath)} 在写入前已变化，请重试。`,
        };
      }
      fs.writeFileSync(`${resolvedHooksPath}.bak`, hooksRead.rawText, "utf8");
    } catch {
      // Ignore backup failure; atomic rename still protects the target file
    }
  }
  const tmpPath = `${resolvedHooksPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(nextHooks, null, 2)}\n`, "utf8");
  if (existingMode !== null) {
    try {
      fs.chmodSync(tmpPath, existingMode);
    } catch {
      // Ignore chmod failures on non-POSIX filesystems
    }
  }
  fs.renameSync(tmpPath, resolvedHooksPath);

  console.log(
    `[agy-auto-compact] ${repairedBroken ? "Repaired" : "Registered"} PreInvocation hook in ${hooksFilePath}`,
  );
  return {
    hookInstalled: true,
    code: "installed" as const,
    hookScriptPath: toDisplayPath(stableScriptPath),
    message: repairedBroken
      ? "检测到旧 Hook 路径失效，已自动修复并重新挂载 AGY PreInvocation Hook。"
      : "已自动挂载 AGY PreInvocation Hook，所有 Paseo 托管的 AGY 会话即刻生效。",
  };
}
