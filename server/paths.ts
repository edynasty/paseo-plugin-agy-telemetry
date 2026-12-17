import { existsSync } from "node:fs";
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

const VALID_CONV_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

export function isValidConversationId(id: string | null | undefined): id is string {
  return typeof id === "string" && VALID_CONV_ID_RE.test(id);
}

export function locateConversationDb(
  conversationId: string,
): { dbPath: string; appDataDir: string; source: "cli" | "app" } | null {
  if (!isValidConversationId(conversationId)) return null;
  const cliDir = getCliAppDataDir();
  const cliDb = join(cliDir, "conversations", `${conversationId}.db`);
  if (existsSync(cliDb)) {
    return { dbPath: cliDb, appDataDir: cliDir, source: "cli" };
  }
  const desktopDir = getDesktopAppDataDir();
  const desktopDb = join(desktopDir, "conversations", `${conversationId}.db`);
  if (existsSync(desktopDb)) {
    return { dbPath: desktopDb, appDataDir: desktopDir, source: "app" };
  }
  return null;
}
