import type { PluginServerContext } from "@getpaseo/plugin/server";
import { clearAllAdapterCaches, recordTurnEnd, recordTurnStart } from "./server/adapters";
import { registerAutoCompactServer } from "./server/auto-compact/register";
import { registerAntigravityConsoleServer } from "./server/console/register";
import {
  clearDashboardCache,
  exportDashboardMarkdown,
  getDashboardSummary,
  getRequestEvents,
} from "./server/dashboard";
import { clearDatabaseCache } from "./server/database";
import { PluginLeaseController } from "./server/plugin-lease";
import { resolveSessionTelemetryBatch } from "./server/session";
import { clearTranscriptCache } from "./server/transcript";
import {
  dashboardSummaryRpc,
  exportDashboardMarkdownRpc,
  requestEventsRpc,
  sessionTelemetryBatchRpc,
  telemetrySettings,
} from "./shared/contracts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(telemetrySettings);
  let includeDesktopApp = true;
  let defaultPricingMode: "promo" | "standard" = "promo";

  const sessionStatsLease = new PluginLeaseController({
    channel: "paseo-session-stats",
    pluginId: "agy-telemetry",
    priority: 100,
  });
  sessionStatsLease.start();

  void settings.read().then((state) => {
    if (state.status === "ready") {
      includeDesktopApp = state.values.includeDesktopApp;
      defaultPricingMode = state.values.pricingMode;
    }
  });

  const removeSettingsSub = settings.subscribe((state) => {
    if (state.status === "ready") {
      includeDesktopApp = state.values.includeDesktopApp;
      defaultPricingMode = state.values.pricingMode;
      clearDashboardCache();
    }
  });

  server.handle(sessionTelemetryBatchRpc, async (input, context) => {
    return resolveSessionTelemetryBatch(input.agentIds, input.pricingMode ?? defaultPricingMode, context);
  });

  server.handle(dashboardSummaryRpc, async (input) => {
    return getDashboardSummary(
      { ...input, pricingMode: input.pricingMode ?? defaultPricingMode },
      includeDesktopApp,
    );
  });

  server.handle(requestEventsRpc, async (input) => {
    return getRequestEvents(
      { ...input, pricingMode: input.pricingMode ?? defaultPricingMode },
      includeDesktopApp,
    );
  });

  server.handle(exportDashboardMarkdownRpc, async (input) => {
    return {
      markdown: await exportDashboardMarkdown(input, includeDesktopApp),
    };
  });

  const removeTurnBefore = server.addHook("agent.turn.before", async (payload) => {
    recordTurnStart(payload.agent.id);
  });

  const removeTurnAfter = server.addHook("agent.turn.after", async (payload) => {
    recordTurnEnd(payload.agent.id, Date.now(), payload.outcome.kind === "failed");
  });

  const stopConsoleServer = registerAntigravityConsoleServer(server);
  const stopAutoCompactServer = registerAutoCompactServer(server, {
    pluginId: "agy-telemetry",
    priority: 100,
  });

  return async () => {
    sessionStatsLease.stop();
    stopAutoCompactServer();
    removeTurnBefore();
    removeTurnAfter();
    removeSettingsSub();
    clearDashboardCache();
    clearDatabaseCache();
    clearTranscriptCache();
    clearAllAdapterCaches();
    await stopConsoleServer();
  };
}
