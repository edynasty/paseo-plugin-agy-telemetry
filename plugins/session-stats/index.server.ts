import type { PluginServerContext } from "@getpaseo/plugin/server";
import { clearAllAdapterCaches, recordTurnEnd, recordTurnStart } from "./server/adapters";
import { clearDatabaseCache } from "./server/database";
import { PluginLeaseController } from "./server/plugin-lease";
import {
  clearTelemetryAgentIdStamps,
  resolveSessionTelemetryBatch,
  stampTelemetryAgentId,
} from "./server/session";
import { clearTranscriptCache } from "./server/transcript";
import { sessionTelemetryBatchRpc, telemetrySettings } from "./shared/contracts";
import { sessionStatsLeaseRpc } from "./shared/lease";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(telemetrySettings);
  let defaultPricingMode: "promo" | "standard" = "promo";

  const lease = new PluginLeaseController({
    channel: "paseo-session-stats",
    pluginId: "paseo-session-stats",
    priority: 50,
  });
  lease.start();

  void settings.read().then((state) => {
    if (state.status === "ready") {
      defaultPricingMode = state.values.pricingMode;
    }
  });

  const removeSettingsSub = settings.subscribe((state) => {
    if (state.status === "ready") {
      defaultPricingMode = state.values.pricingMode;
    }
  });

  server.handle(sessionStatsLeaseRpc, () => {
    const status = lease.refresh();
    return {
      isOwner: status.isOwner,
      ownerPluginId: status.ownerPluginId,
    };
  });

  server.handle(sessionTelemetryBatchRpc, async (input, context) => {
    return resolveSessionTelemetryBatch(input.agentIds, input.pricingMode ?? defaultPricingMode, context);
  });

  const removeCreateAfter = server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    if (!lease.isOwner()) return;
    stampTelemetryAgentId(paseo, agent.id, agent.metadata);
  });

  const removeTurnBefore = server.addHook("agent.turn.before", async (payload, { paseo }) => {
    if (!lease.isOwner()) return;
    recordTurnStart(payload.agent.id);
    stampTelemetryAgentId(paseo, payload.agent.id, payload.agent.metadata);
  });

  const removeTurnAfter = server.addHook("agent.turn.after", async (payload) => {
    if (!lease.isOwner()) return;
    recordTurnEnd(payload.agent.id, Date.now(), payload.outcome.kind === "failed");
  });

  return () => {
    lease.stop();
    removeCreateAfter();
    removeTurnBefore();
    removeTurnAfter();
    removeSettingsSub();
    clearTelemetryAgentIdStamps();
    clearDatabaseCache();
    clearTranscriptCache();
    clearAllAdapterCaches();
  };
}
