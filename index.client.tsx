import type {
  PluginClientContext,
  PluginScreenParams,
  PluginSidebarItemProps,
  PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useSyncExternalStore } from "react";
import { observeAgents } from "./client/agents";
import { createUnifiedBottomCapsule } from "./client/bottom-capsule";
import { externalConsoleStore } from "./client/console/externalConsole";
import { antigravityBrandMark, antigravityLogoSvg } from "./client/console/logo";
import { messages } from "./client/console/messages";
import { registerAntigravityConsoleClient } from "./client/console/register";
import { AccountsClientContext } from "./client/console/useAccounts";
import {
  ContextBreakdownPopover,
  createSessionStatsPopover,
} from "./client/session-popover";
import { telemetryStore } from "./client/store";
import { UNIFIED_SCREEN_ID, UNIFIED_SETTINGS_ID, UNIFIED_TAB_PARAM } from "./client/unified-navigation";
import { UnifiedConsoleScreen } from "./client/unified-screen";

const sidebarLogo = { svg: antigravityBrandMark };
const settingsLogo = { svg: antigravityLogoSvg("settings") };
const commandLogo = { svg: antigravityLogoSvg("command") };

function ConsoleSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const external = useSyncExternalStore(
    externalConsoleStore.subscribe,
    externalConsoleStore.getSnapshot,
  );
  return (
    <SidebarRow
      icon={sidebarLogo}
      label={external.active ? "AGY 统计看板" : "Antigravity 控制台"}
      active={currentScreen?.screenId === UNIFIED_SCREEN_ID}
      onPress={() => openScreen({ screenId: UNIFIED_SCREEN_ID })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];
  const SessionStatsPopover = createSessionStatsPopover(client);
  const consoleReg = registerAntigravityConsoleClient(client);
  const UnifiedBottomCapsule = createUnifiedBottomCapsule(client, consoleReg.observation);
  cleanups.push(consoleReg.dispose);

  const consoleTitle = messages.message("title");

  function Screen(props: PluginSurfaceProps & { params?: PluginScreenParams }) {
    consoleReg.observation.useNotifications();
    return (
      <AccountsClientContext.Provider value={client}>
        <UnifiedConsoleScreen {...props} observation={consoleReg.observation} />
      </AccountsClientContext.Provider>
    );
  }

  cleanups.push(
    client.addScreen({
      id: UNIFIED_SCREEN_ID,
      title: consoleTitle,
      Component: Screen,
    }),
  );

  cleanups.push(
    client.addSidebarHeaderItem({
      id: "agy-telemetry-nav",
      title: consoleTitle,
      Component: ConsoleSidebarItem,
    }),
  );

  cleanups.push(
    client.addSettingsScreen({
      id: UNIFIED_SETTINGS_ID,
      title: "AGY Powertools",
      icon: settingsLogo,
      Component: Screen,
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "open-agy-dashboard",
      title: consoleTitle,
      icon: commandLogo,
      keywords: [
        "agy",
        "antigravity",
        "console",
        "accounts",
        "quota",
        "powertools",
        "telemetry",
        "stats",
        "dashboard",
        "token",
        "控制台",
        "账号",
        "额度",
        "统计",
        "看板",
        "吞吐",
        "变体",
      ],
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: UNIFIED_SCREEN_ID });
      },
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "telemetry",
      description: "打开当前 AGY 会话的深度统计",
      argumentHint: "",
      context: "agent",
      onSubmit({ agent, openScreen }) {
        const convId = telemetryStore.getSession(agent.id)?.conversationId;
        openScreen({
          screenId: UNIFIED_SCREEN_ID,
          params: {
            [UNIFIED_TAB_PARAM]: "telemetry",
            ...(convId ? { conversationId: convId } : {}),
          },
        });
      },
    }),
  );

  cleanups.push(
    client.addComposerItem({
      id: "context-speed",
      Component: UnifiedBottomCapsule,
    }),
  );

  cleanups.push(
    observeAgents(client, {
      SessionStatsPopover,
      ContextBreakdownPopover,
    }),
  );

  return () => {
    for (const cleanup of cleanups.splice(0)) {
      try {
        cleanup();
      } catch {
        /* ignore host teardown races */
      }
    }
  };
}
