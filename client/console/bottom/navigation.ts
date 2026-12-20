import type { PluginClientContext, PluginScreenParams } from "@getpaseo/plugin/client";
import { ACCOUNTS_SCREEN_CONVERSATION_PARAM } from "../../../shared/console/contracts";
import { UNIFIED_SCREEN_ID, UNIFIED_TAB_PARAM } from "../../unified-navigation";

export function openAccountsScreen(
  client: Pick<PluginClientContext, "openScreen">,
  conversationId?: string | null,
): void {
  const id = conversationId?.trim();
  client.openScreen(
    id
      ? {
          screenId: UNIFIED_SCREEN_ID,
          params: { [UNIFIED_TAB_PARAM]: "accounts", [ACCOUNTS_SCREEN_CONVERSATION_PARAM]: id },
        }
      : { screenId: UNIFIED_SCREEN_ID, params: { [UNIFIED_TAB_PARAM]: "accounts" } },
  );
}

export function focusConversationIdFromParams(params?: PluginScreenParams | null): string | null {
  const raw = params?.[ACCOUNTS_SCREEN_CONVERSATION_PARAM];
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}
