import {
  useComposer,
  type PluginClientContext,
  type PluginComposerItemProps,
} from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";
import { View } from "react-native";
import { isAntigravityProvider } from "../shared/console/contracts";
import { formatSpeedTriggerLabel } from "../shared/format";
import { useAutoCompact } from "./auto-compact-query";
import type { AgentObservation } from "./console/agents";
import { AgentContextItem } from "./console/bottom/ContextItem";
import { isSheetLayout } from "./console/bottom/geometry";
import { ObservationContext } from "./console/bottom/ObservationContext";
import { contextStore } from "./console/context";
import { externalConsoleStore } from "./console/externalConsole";
import { tint } from "./console/theme";
import { AccountsClientContext, useAccounts } from "./console/useAccounts";
import {
  SessionStatsBottomTrigger,
  useResolvedComposerAgentId,
} from "./session-popover";
import { telemetryStore } from "./store";

function UnifiedBottomCapsuleInner(
  props: PluginComposerItemProps & { client: PluginClientContext },
) {
  const { client, theme, layout } = props;
  const { colors } = theme;
  const compactSheet = isSheetLayout(layout);
  const composer = useComposer();
  const { data: accountsData } = useAccounts();
  useSyncExternalStore(contextStore.subscribe, contextStore.snapshot);
  useSyncExternalStore(telemetryStore.subscribe, telemetryStore.snapshot);
  const external = useSyncExternalStore(
    externalConsoleStore.subscribe,
    externalConsoleStore.getSnapshot,
  );
  const externalConsoleActive = Boolean(accountsData?.externalConsole?.active) || external.active;

  const agentId = useResolvedComposerAgentId(client, composer, composer.context === "agent");
  const isAgyAgent =
    composer.context === "agent" &&
    isAntigravityProvider(composer.agent.provider) &&
    Boolean(agentId);
  const autoCompact = useAutoCompact(isAgyAgent);
  const settings = telemetryStore.getSettings();
  const snap =
    composer.context === "agent" &&
    settings.showSpeedPill &&
    settings.speedPillPlacement === "composer" &&
    agentId
      ? telemetryStore.getSession(agentId) ?? null
      : null;

  if (composer.context !== "agent") {
    return null;
  }

  const native = agentId ? contextStore.isNative(agentId) : false;
  const usage = agentId ? contextStore.get(agentId) : undefined;
  const ownsAutoCompact = autoCompact.data?.status.ownership?.isOwner === true;
  const showLeft = externalConsoleActive
    ? isAgyAgent && ownsAutoCompact
    : isAgyAgent &&
      Boolean(accountsData) &&
      !accountsData!.hiddenUi.context &&
      !(native && accountsData!.hiddenUi.nativeContext) &&
      Boolean(usage || autoCompact.data);

  const rightLabel = snap
    ? formatSpeedTriggerLabel({ ...snap, tokenUnit: settings.tokenUnit }, "composer")
    : "";
  const showRight = Boolean(snap && rightLabel);

  if (!showLeft && !showRight) {
    return null;
  }

  if (showLeft && showRight) {
    return (
      <View
        style={
          compactSheet
            ? {
                flexDirection: "row",
                alignItems: "center",
                width: "100%",
                minHeight: 44,
                marginTop: 4,
                borderRadius: 12,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: tint(colors.foreground, 0.03),
                overflow: "hidden",
              }
            : {
                flexDirection: "row",
                alignItems: "center",
                height: 26,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: tint(colors.foreground, 0.09),
                backgroundColor: tint(colors.foreground, 0.04),
                overflow: "hidden",
              }
        }
      >
        <AgentContextItem
          {...props}
          splitPosition="left"
          compactOnly={externalConsoleActive}
          resolvedAgentId={agentId}
        />
        <View
          style={{
            width: 1,
            height: compactSheet ? 22 : 12,
            backgroundColor: compactSheet ? colors.border : tint(colors.foreground, 0.13),
          }}
        />
        <SessionStatsBottomTrigger {...props} client={client} splitPosition="right" snapshot={snap} />
      </View>
    );
  }

  if (showLeft) {
    return (
      <AgentContextItem
        {...props}
        splitPosition="solo"
        compactOnly={externalConsoleActive}
        resolvedAgentId={agentId}
      />
    );
  }

  return <SessionStatsBottomTrigger {...props} client={client} splitPosition="solo" snapshot={snap} />;
}

export function createUnifiedBottomCapsule(
  client: PluginClientContext,
  observation: AgentObservation,
) {
  return function UnifiedBottomCapsule(props: PluginComposerItemProps) {
    return (
      <AccountsClientContext.Provider value={client}>
        <ObservationContext.Provider value={observation}>
          <UnifiedBottomCapsuleInner {...props} client={client} />
        </ObservationContext.Provider>
      </AccountsClientContext.Provider>
    );
  };
}
