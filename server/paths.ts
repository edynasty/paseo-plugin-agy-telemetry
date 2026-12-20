import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function getCliAppDataDir(): string {
  const configured = process.env.ANTIGRAVITY_CLI_DATA_DIR?.trim();
  return configured ? resolve(configured) : join(homedir(), ".gemini", "antigravity-cli");
}

export function getDesktopAppDataDir(): string {
  const configured = process.env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  return configured ? resolve(configured) : join(homedir(), ".gemini", "antigravity");
}

export function listAllCliAppDataDirs(): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string) => {
    if (!dir) return;
    let key = resolve(dir);
    try {
      key = realpathSync(dir);
    } catch {
      /* keep resolved path */
    }
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(dir);
  };

  add(getCliAppDataDir());

  const paseoHome = process.env.PASEO_HOME?.trim()
    ? resolve(process.env.PASEO_HOME.trim())
    : join(homedir(), ".paseo");
  const profilesDir = join(paseoHome, "plugin-data", "antigravity-accounts", "profiles");
  if (existsSync(profilesDir)) {
    try {
      for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const candidate = join(profilesDir, entry.name, "home", ".gemini", "antigravity-cli");
        if (existsSync(candidate)) add(candidate);
      }
    } catch {
      /* ignore unreadable profile root */
    }
  }
  return dirs;
}

const VALID_CONV_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

export function isValidConversationId(id: string | null | undefined): id is string {
  return typeof id === "string" && VALID_CONV_ID_RE.test(id);
}

export function locateConversationDb(
  conversationId: string,
): { dbPath: string; appDataDir: string; source: "cli" | "app" } | null {
  if (!isValidConversationId(conversationId)) return null;
  for (const cliDir of listAllCliAppDataDirs()) {
    const cliDb = join(cliDir, "conversations", `${conversationId}.db`);
    if (existsSync(cliDb)) {
      return { dbPath: cliDb, appDataDir: cliDir, source: "cli" };
    }
  }
  const desktopDir = getDesktopAppDataDir();
  const desktopDb = join(desktopDir, "conversations", `${conversationId}.db`);
  if (existsSync(desktopDb)) {
    return { dbPath: desktopDb, appDataDir: desktopDir, source: "app" };
  }
  return null;
}
