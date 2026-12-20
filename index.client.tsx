import type { PluginClientContext, PluginScreenProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { observeAgents } from "./client/agents";
import { registerAntigravityConsoleClient } from "./client/console/register";
import { DashboardScreen } from "./client/dashboard-screen";
import { ContextBreakdownPopover, createSessionStatsPopover } from "./client/session-popover";
import { TelemetrySettingsScreen } from "./client/settings-screen";
import { telemetryStore } from "./client/store";

function TelemetrySidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Activity"
      label="AGY 统计看板"
      active={currentScreen?.screenId === "dashboard"}
      onPress={() => openScreen({ screenId: "dashboard" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];

  const SessionStatsPopover = createSessionStatsPopover(client);

  cleanups.push(
    client.addScreen({
      id: "dashboard",
      title: "AGY 统计看板",
      Component: (props: PluginScreenProps) => (
        <DashboardScreen {...props} onOpenSettings={() => client.openSettings("telemetry-settings")} />
      ),
    }),
  );

  cleanups.push(
    client.addSidebarHeaderItem({
      id: "agy-telemetry-nav",
      title: "AGY 统计看板",
      Component: TelemetrySidebarItem,
    }),
  );

  cleanups.push(
    client.addSettingsScreen({
      id: "telemetry-settings",
      title: "AGY 统计设置",
      icon: "BarChart3",
      Component: TelemetrySettingsScreen,
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "open-agy-dashboard",
      title: "打开 AGY 统计看板",
      icon: "Activity",
      keywords: ["agy", "powertools", "telemetry", "stats", "dashboard", "token", "统计", "看板", "吞吐", "变体"],
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: "dashboard" });
      },
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "telemetry",
      description: "打开当前 AGY 会话的统计看板",
      argumentHint: "",
      context: "agent",
      onSubmit({ agent, openScreen }) {
        const convId = telemetryStore.getSession(agent.id)?.conversationId;
        openScreen({
          screenId: "dashboard",
          ...(convId ? { params: { conversationId: convId } } : {}),
        });
      },
    }),
  );

  cleanups.push(
    observeAgents(client, {
      SessionStatsPopover,
      ContextBreakdownPopover,
    }),
  );

  cleanups.push(registerAntigravityConsoleClient(client));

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
