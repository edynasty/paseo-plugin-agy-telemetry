import type { PluginServerContext } from "@getpaseo/plugin/server";
import { autoCompactSettings, getStatusRpc, installHookRpc } from "./shared/settings";
import {
  handleAgentCreateBefore,
  handleAgentOpenBefore,
  handleTurnAfter,
  handleTurnBefore,
} from "./server/auto-compact";
import {
  ensureDataDirs,
  getConfigPath,
  pruneStaleDataFiles,
  readConfig,
  setBrakeHookActive,
  syncSettingsToConfig,
} from "./server/config";
import { PluginLeaseController } from "./server/plugin-lease";
import {
  getAutoCompactStatus,
  installAutoCompactHook,
  syncInstalledHookScript,
} from "./server/status";

export default function contribute(server: PluginServerContext) {
  ensureDataDirs();
  pruneStaleDataFiles();
  syncInstalledHookScript();
  const settings = server.registerSettings(autoCompactSettings);

  const lease = new PluginLeaseController({
    channel: "paseo-agy-auto-compact",
    pluginId: "paseo-agy-auto-compact",
    priority: 50,
    onOwnershipChange(status) {
      if (status.isOwner) {
        setBrakeHookActive(true);
      }
    },
  });
  const initialLease = lease.start();
  if (initialLease.isOwner) {
    setBrakeHookActive(true);
  }

  // Sync persisted Paseo settings into config.json only when this plugin owns execution
  // (avoids overwriting changes made from agy-telemetry on boot).
  void settings.read().then((state) => {
    if (state.status === "ready" && lease.isOwner()) {
      syncSettingsToConfig(state.values);
    }
  });

  const removeSettingsSub = settings.subscribe((next) => {
    if (next.status === "ready") {
      syncSettingsToConfig(next.values);
      console.log(
        `[agy-auto-compact] Settings updated (enabled=${next.values.enabled}, thresholdTokens=${next.values.thresholdTokens}, nativeAutoCompact=${next.values.nativeAutoCompact}, turnStartCompact=${next.values.turnStartCompact}, midTurnBrake=${next.values.midTurnBrake}, endOfTurnCompact=${next.values.endOfTurnCompact})`,
      );
    }
  });

  server.handle(getStatusRpc, () => ({
    ...getAutoCompactStatus(),
    ownership: lease.refresh(),
  }));
  server.handle(installHookRpc, installAutoCompactHook);

  const cfg = readConfig();
  console.log(
    `[agy-auto-compact] Loaded (owner=${initialLease.isOwner}, ownerPlugin=${initialLease.ownerPluginId ?? "none"}, enabled=${cfg.enabled}, thresholdTokens=${cfg.thresholdTokens}, config=${getConfigPath()})`,
  );

  const removeCreateBefore = server.addHook("agent.create.before", async (payload) => {
    if (!lease.isOwner()) return;
    return handleAgentCreateBefore(payload);
  });
  const removeOpenBefore = server.addHook("agent.open.before", async (payload, context) => {
    if (!lease.isOwner()) return;
    return handleAgentOpenBefore(payload, context);
  });
  const removeTurnBefore = server.addHook("agent.turn.before", async (event, context) => {
    if (!lease.isOwner()) return;
    return handleTurnBefore(event, context);
  });
  const removeTurnAfter = server.addHook("agent.turn.after", async (event, context) => {
    if (!lease.isOwner()) return;
    return handleTurnAfter(event, context);
  });

  return () => {
    const wasOwner = lease.status().isOwner;
    lease.stop();
    if (wasOwner) {
      setBrakeHookActive(false);
    }
    removeSettingsSub();
    removeCreateBefore();
    removeOpenBefore();
    removeTurnBefore();
    removeTurnAfter();
  };
}
