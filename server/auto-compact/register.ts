import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  autoCompactGetRpc,
  autoCompactInstallHookRpc,
  autoCompactSaveRpc,
} from "../../shared/auto-compact";
import { PluginLeaseController } from "../plugin-lease";
import {
  ensureDataDirs,
  patchConfig,
  pruneStaleDataFiles,
  readConfig,
  setBrakeHookActive,
  toPublicConfig,
} from "./config";
import { handleAgentOpenBefore, handleTurnAfter, handleTurnBefore } from "./hooks";
import { getAutoCompactStatus, installAutoCompactHook, syncInstalledHookScript } from "./status";

export function registerAutoCompactServer(
  server: PluginServerContext,
  options: { pluginId: string; priority: number },
): () => void {
  ensureDataDirs();
  pruneStaleDataFiles();
  syncInstalledHookScript();

  const lease = new PluginLeaseController({
    channel: "paseo-agy-auto-compact",
    pluginId: options.pluginId,
    priority: options.priority,
    // Respect pre-lease standalone paseo-agy-auto-compact if its marker is already active on boot.
    legacyMarkerFile: "brake-hook-active",
    onOwnershipChange(status) {
      if (status.isOwner) {
        setBrakeHookActive(true);
      }
    },
  });

  const initialStatus = lease.start();
  if (initialStatus.isOwner) {
    setBrakeHookActive(true);
  }

  const readState = () => {
    const ownership = lease.refresh();
    const cfg = readConfig();
    return {
      config: toPublicConfig(cfg),
      status: getAutoCompactStatus(ownership),
    };
  };

  server.handle(autoCompactGetRpc, () => readState());
  server.handle(autoCompactSaveRpc, (patch) => {
    patchConfig(patch);
    return readState();
  });
  server.handle(autoCompactInstallHookRpc, () => installAutoCompactHook());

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
    removeOpenBefore();
    removeTurnBefore();
    removeTurnAfter();
  };
}
