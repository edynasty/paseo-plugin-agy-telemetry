import type { PluginClientContext, PluginScreenParams } from "@getpaseo/plugin/client";
import { ACCOUNTS_SCREEN_CONVERSATION_PARAM } from "../shared/console/contracts";

export const UNIFIED_SCREEN_ID = "dashboard";
export const UNIFIED_SETTINGS_ID = "agy-settings";
export const UNIFIED_TAB_PARAM = "tab";

export type UnifiedConsoleTab = "accounts" | "telemetry" | "logs" | "settings";

const VALID_TABS = new Set<UnifiedConsoleTab>(["accounts", "telemetry", "logs", "settings"]);

export function parseUnifiedTab(value: unknown): UnifiedConsoleTab | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim() as UnifiedConsoleTab;
  return VALID_TABS.has(trimmed) ? trimmed : null;
}

/**
 * Determine which top-level tab should be active when opening the unified screen.
 * Priority:
 * 1. Explicit `params.tab`
 * 2. `params.conversation` (conversation bill drill-down from bottom pills) -> "accounts"
 * 3. `params.conversationId` (session telemetry drill-down from /telemetry or speed popover) -> "telemetry"
 * 4. Default -> "accounts"
 */
export function resolveInitialTab(params?: PluginScreenParams | null): UnifiedConsoleTab {
  const explicit = parseUnifiedTab(params?.[UNIFIED_TAB_PARAM]);
  if (explicit) return explicit;
  const billConv = params?.[ACCOUNTS_SCREEN_CONVERSATION_PARAM];
  if (typeof billConv === "string" && billConv.trim().length > 0) return "accounts";
  const telemetryConv = params?.conversationId;
  if (typeof telemetryConv === "string" && telemetryConv.trim().length > 0) return "telemetry";
  return "accounts";
}

export function telemetryConversationIdFromParams(params?: PluginScreenParams | null): string | null {
  const raw = params?.conversationId;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function openUnifiedConsole(
  client: Pick<PluginClientContext, "openScreen">,
  options?: {
    tab?: UnifiedConsoleTab;
    conversation?: string | null;
    conversationId?: string | null;
  },
): void {
  const params: Record<string, string> = {};
  if (options?.tab) params[UNIFIED_TAB_PARAM] = options.tab;
  const conv = options?.conversation?.trim();
  if (conv) params[ACCOUNTS_SCREEN_CONVERSATION_PARAM] = conv;
  const convId = options?.conversationId?.trim();
  if (convId) params.conversationId = convId;
  client.openScreen(
    Object.keys(params).length > 0
      ? { screenId: UNIFIED_SCREEN_ID, params }
      : { screenId: UNIFIED_SCREEN_ID },
  );
}
