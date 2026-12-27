import {
  useAgent,
  useComposer,
  useRpc,
  useTranslation,
  type PluginComposerItemProps,
} from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  THRESHOLD_PRESETS,
  canonicalModelRuleKey,
  formatTokensCompact,
  resolveThresholdForModel,
} from "../../../shared/auto-compact";
import {
  AGENT_ID_METADATA_KEY,
  agentTelemetryRpc,
  isAntigravityProvider,
} from "../../../shared/console/contracts";
import { useAutoCompact } from "../../auto-compact-query";
import { useResolvedComposerAgentId } from "../../session-popover";
import { resolveConsoleTheme } from "../consoleThemes";
import { contextStore } from "../context";
import { errorMessage, messages } from "../messages";
import { integer, percent, relative, tokens, upper } from "../format";
import { font, radius, space, tabular, tint, toneColor } from "../theme";
import { Badge, Bar, Callout } from "../ui";
import { useAccounts, useAccountsClient } from "../useAccounts";
import { BottomPopover } from "./BottomPopover";
import { isSheetLayout } from "./geometry";
import { useObservation } from "./ObservationContext";
import {
  contextCategoryKey,
  getContextStatus,
  normalizeContextBreakdown,
  resolveContextPopoverSnapshot,
} from "./contextLogic";
import { closePopover, usePopoverOpen } from "./popoverState";

export interface AgentContextItemProps extends PluginComposerItemProps {
  splitPosition?: "left" | "solo";
  /** When external antigravity-accounts renders the context bar, only show Auto-Compact threshold. */
  compactOnly?: boolean;
  /** Pre-resolved agent id (supports switched/unstamped Antigravity agents without waiting for metadata). */
  resolvedAgentId?: string | null;
}

export function AgentContextItem({
  theme,
  layout,
  splitPosition = "solo",
  compactOnly = false,
  resolvedAgentId,
}: AgentContextItemProps) {
  const { colors } = theme;
  const composer = useComposer();
  const client = useAccountsClient();
  const { data } = useAccounts();
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const observation = useObservation();
  const fallbackAgentId = useResolvedComposerAgentId(
    client,
    composer,
    resolvedAgentId === undefined && composer.context === "agent" && isAntigravityProvider(composer.agent.provider),
  );
  const rawAgentId = composer.agent.metadata[AGENT_ID_METADATA_KEY];
  const metaAgentId = typeof rawAgentId === "string" && rawAgentId.length > 0 ? rawAgentId : null;
  const agentId = resolvedAgentId ?? metaAgentId ?? fallbackAgentId;
  const isAgyAgent =
    composer.context === "agent" &&
    isAntigravityProvider(composer.agent.provider) &&
    Boolean(agentId);
  const agentModel = useAgent(agentId ?? "", (agent) => agent.model);
  useSyncExternalStore(contextStore.subscribe, contextStore.snapshot);
  const popoverKey = agentId ? `context:${agentId}` : "context:none";
  const open = usePopoverOpen(popoverKey);
  const fetchTelemetry = useRpc(agentTelemetryRpc);
  const telemetryQuery = useQuery({
    queryKey: ["antigravity-accounts", "telemetry", agentId],
    queryFn: () => (agentId ? fetchTelemetry({ agentId }) : Promise.resolve(null)),
    enabled: open && Boolean(agentId),
    refetchInterval: open ? 5000 : false,
  });
  const autoCompact = useAutoCompact(isAgyAgent);
  const [savingCompact, setSavingCompact] = useState(false);
  const [installingHook, setInstallingHook] = useState(false);
  const [now, setNow] = useState(Date.now);
  // The "Paseo injected" explanation shows as a floating card while hovered (desktop) or toggled (touch).
  const [hintHovered, setHintHovered] = useState(false);
  const [hintPinned, setHintPinned] = useState(false);

  useEffect(() => {
    if (!open) {
      setHintHovered(false);
      setHintPinned(false);
      return;
    }
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, [open]);

  if (!isAgyAgent || !agentId) {
    return null;
  }
  const native = contextStore.isNative(agentId);
  const usage = contextStore.get(agentId);
  const acState = autoCompact.data ?? null;
  if (compactOnly) {
    if (!acState) return null;
  } else {
    if (!data || data.hiddenUi.context || (native && data.hiddenUi.nativeContext)) {
      return null;
    }
    if (!usage && !acState) {
      return null;
    }
  }

  const telemetry = telemetryQuery.data ?? null;
  const snapshot = usage ? resolveContextPopoverSnapshot(usage, telemetry) : null;
  const used = snapshot?.used ?? 0;
  const size = snapshot?.size ?? null;
  const sizeSource = snapshot?.sizeSource ?? null;

  const triggerStatus = usage ? getContextStatus(usage, locale) : null;
  const detailStatus = snapshot
    ? getContextStatus(
        {
          used,
          size,
          sizeSource,
          compactedSinceLastCall: snapshot.compactedSinceLastCall,
        },
        locale,
      )
    : null;
  const fraction = detailStatus?.fraction ?? null;
  const tone = detailStatus?.tone ?? "neutral";
  const nearCompaction = detailStatus?.nearCompaction ?? false;

  const triggerToneColor =
    triggerStatus?.tone === "danger"
      ? colors.statusDanger
      : triggerStatus?.tone === "warning"
        ? colors.statusWarning
        : null;

  const palette = resolveConsoleTheme("host", colors).seriesPalette;
  const categoryColors = [
    ...palette,
    colors.statusWarning,
    colors.statusDanger,
    tint(colors.foregroundMuted, 0.7),
  ];

  const categories = snapshot?.breakdown
    ? normalizeContextBreakdown(snapshot.breakdown)
    : null;
  const hasPaseoInjected = Boolean(categories?.some((cat) => cat.isPaseoInjected));
  const showInjectedHint = hasPaseoInjected && (hintHovered || hintPinned);
  const categorySum = categories
    ? categories.reduce((acc, item) => acc + item.tokens, 0)
    : 0;
  const shareDenominator = used > 0 ? used : categorySum;
  const barDenominator =
    size && size > 0 ? Math.max(size, used) : shareDenominator;

  const compactionsCount = snapshot?.compactionsCount ?? 0;
  const lastAfterRequests = snapshot?.lastAfterRequests ?? null;

  const modelTitle = snapshot?.modelLabel ?? agentModel ?? composer.agent.model ?? null;

  const sourceHint =
    sizeSource === "limit"
      ? t("bottom.context.sourceLimit")
      : sizeSource === "agy"
        ? t("context.sourceAgy")
        : t("context.sourceModel");

  const acConfig = acState?.config ?? null;
  const acStatus = acState?.status ?? null;
  const liveModelId = composer.agent.model ?? agentModel ?? null;
  const modelRuleKey = canonicalModelRuleKey(liveModelId);
  const resolvedCompact = acConfig ? resolveThresholdForModel(acConfig, liveModelId) : null;
  const activeThreshold = resolvedCompact?.tokens ?? acConfig?.thresholdTokens ?? null;
  const matchedModelRuleKey = resolvedCompact?.matchedModelKey ?? null;
  const thresholdLabel = activeThreshold != null ? formatTokensCompact(activeThreshold) : null;
  const isCustomThreshold =
    activeThreshold != null &&
    !THRESHOLD_PRESETS.some((preset) => preset.tokens === activeThreshold);
  const [compactScope, setCompactScope] = useState<"global" | "model">(
    matchedModelRuleKey ? "model" : "global",
  );

  useEffect(() => {
    setCompactScope(matchedModelRuleKey ? "model" : "global");
  }, [matchedModelRuleKey, modelRuleKey]);

  const handleSelectThreshold = async (nextTokens: number | null) => {
    if (savingCompact) return;
    setSavingCompact(true);
    try {
      if (nextTokens === null) {
        await autoCompact.save({ enabled: false });
        toast.show("自动压缩已暂停", { variant: "info" });
      } else if (compactScope === "model" && modelRuleKey) {
        await autoCompact.save({
          enabled: true,
          modelThresholds: {
            ...(acConfig?.modelThresholds ?? {}),
            [modelRuleKey]: nextTokens,
          },
        });
        toast.show(`已为 ${modelRuleKey} 设为 ${formatTokensCompact(nextTokens)}`, { variant: "success" });
      } else {
        await autoCompact.save({ enabled: true, thresholdTokens: nextTokens });
        toast.show(`自动压缩阈值已设为 ${formatTokensCompact(nextTokens)}`, { variant: "success" });
      }
    } catch (reason) {
      toast.error(errorMessage(reason));
    } finally {
      setSavingCompact(false);
    }
  };

  const handleResetModelRule = async () => {
    if (savingCompact || !matchedModelRuleKey) return;
    setSavingCompact(true);
    try {
      const nextRules = { ...(acConfig?.modelThresholds ?? {}) };
      delete nextRules[matchedModelRuleKey];
      await autoCompact.save({ modelThresholds: nextRules });
      toast.show(`已移除 ${matchedModelRuleKey} 专属上限，恢复全局默认`, { variant: "info" });
    } catch (reason) {
      toast.error(errorMessage(reason));
    } finally {
      setSavingCompact(false);
    }
  };

  const handleInstallHook = async () => {
    if (installingHook) return;
    setInstallingHook(true);
    try {
      const res = await autoCompact.installHook();
      toast.show(res.message, { variant: res.hookInstalled ? "success" : "error" });
    } catch (reason) {
      toast.error(errorMessage(reason));
    } finally {
      setInstallingHook(false);
    }
  };

  const compactSheet = isSheetLayout(layout);
  const splitTriggerOverrides = compactSheet
    ? splitPosition === "left"
      ? {
          width: "100%",
          minHeight: 44,
          paddingVertical: 10,
          paddingHorizontal: 12,
          justifyContent: "center" as const,
          gap: 6,
          borderRadius: 0,
        }
      : {
          width: "100%",
          minHeight: 44,
          paddingVertical: 10,
          paddingHorizontal: 14,
          gap: 8,
          borderRadius: radius.lg,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: tint(colors.foreground, 0.03),
        }
    : splitPosition === "left"
      ? {
          height: 24,
          paddingVertical: 0,
          paddingLeft: 9,
          paddingRight: 8,
          gap: 4,
          borderRadius: 0,
        }
      : {
          height: 26,
          paddingVertical: 0,
          paddingHorizontal: 9,
          gap: 5,
          borderRadius: 999,
        };

  return (
    <BottomPopover
      popoverKey={popoverKey}
      theme={theme}
      layout={layout}
      preferredWidth={356}
      title={t("bottom.context.title")}
      icon={
        <Icon
          name="Gauge"
          size={16}
          color={triggerToneColor ?? colors.foreground}
        />
      }
      accessibilityLabel={t("bottom.context.title")}
      closeLabel={t("dialog.close")}
      containerStyle={
        compactSheet
          ? splitPosition === "left"
            ? { flex: 1, minWidth: 0 }
            : { width: "100%", marginTop: 4 }
          : undefined
      }
      triggerStyle={({ open: isOpen, pressed }) => ({
        ...splitTriggerOverrides,
        ...(compactSheet && splitPosition === "solo" && (isOpen || pressed)
          ? { backgroundColor: tint(colors.foreground, isOpen ? 0.08 : 0.06) }
          : {}),
        ...(triggerStatus?.nearCompaction
          ? {
              backgroundColor: tint(
                colors.statusDanger,
                isOpen ? 0.18 : 0.12,
              ),
            }
          : {}),
      })}
      trigger={() => (
        <>
          <Icon
            name="Gauge"
            size={compactSheet ? 15 : 13}
            color={triggerToneColor ?? colors.foregroundMuted}
          />
          {!compactOnly && triggerStatus ? (
            <>
              <Text
                numberOfLines={1}
                style={{
                  fontSize: compactSheet ? 13 : 12,
                  lineHeight: compactSheet ? 18 : 16,
                  ...tabular,
                  fontWeight: triggerStatus.nearCompaction ? "600" : "500",
                  color: triggerToneColor ?? colors.foreground,
                }}
              >
                {triggerStatus.usedText}
              </Text>
              {triggerStatus.pctText ? (
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: compactSheet ? 13 : 12,
                    lineHeight: compactSheet ? 18 : 16,
                    ...tabular,
                    fontWeight: triggerStatus.nearCompaction ? "600" : "400",
                    color: triggerToneColor ?? colors.foregroundMuted,
                  }}
                >
                  {`· ${triggerStatus.pctText}`}
                </Text>
              ) : null}
              {triggerStatus.compacted ? (
                <View
                  style={{
                    paddingHorizontal: 4,
                    paddingVertical: 1,
                    borderRadius: 999,
                    backgroundColor: tint(colors.accent, 0.14),
                  }}
                >
                  <Text
                    style={{
                      fontSize: 10,
                      lineHeight: 13,
                      fontWeight: "600",
                      color: colors.accent,
                    }}
                  >
                    {t("bottom.context.compactedTag")}
                  </Text>
                </View>
              ) : null}
            </>
          ) : (
            <Text
              numberOfLines={1}
              style={{
                fontSize: compactSheet ? 13 : 12,
                lineHeight: compactSheet ? 18 : 16,
                ...tabular,
                fontWeight: "500",
                color: acConfig?.enabled ? colors.foreground : colors.foregroundMuted,
              }}
            >
              {acConfig?.enabled && thresholdLabel ? thresholdLabel : "压缩已关"}
            </Text>
          )}
          {compactSheet && splitPosition === "solo" ? (
            <View style={{ flex: 1, alignItems: "flex-end" }}>
              <Icon name="ChevronRight" size={15} color={colors.foregroundMuted} />
            </View>
          ) : null}
        </>
      )}
      header={
        modelTitle || fraction !== null ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.sm,
              paddingHorizontal: 14,
              paddingVertical: 8,
              borderBottomWidth: 1,
              borderBottomColor: colors.border,
            }}
          >
            {modelTitle ? (
              <Text
                numberOfLines={1}
                style={{
                  ...font.caption,
                  color: colors.foregroundMuted,
                  flex: 1,
                }}
              >
                {modelTitle}
              </Text>
            ) : (
              <View style={{ flex: 1 }} />
            )}
            {fraction !== null ? (
              <Text
                style={{
                  ...font.heading,
                  ...tabular,
                  color: toneColor(colors, tone),
                }}
              >
                {percent(fraction, locale)}
              </Text>
            ) : null}
          </View>
        ) : null
      }
      footer={
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: space.sm,
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderTopWidth: 1,
            borderTopColor: colors.border,
            backgroundColor: tint(colors.foreground, 0.025),
          }}
        >
          <Text
            numberOfLines={2}
            style={{
              ...font.caption,
              color: colors.foregroundMuted,
              flex: 1,
              minWidth: 0,
            }}
          >
            {snapshot?.updatedAt
              ? `${t("bottom.context.footerNote")} · ${relative(snapshot.updatedAt, now, locale)}`
              : t("bottom.context.footerNote")}
          </Text>
          <Pressable
            accessibilityRole="button"
            style={{ flexShrink: 0 }}
            onPress={() => {
              closePopover(popoverKey);
              observation?.openAccountsScreen(snapshot?.conversationId ?? null);
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                ...font.caption,
                fontWeight: "600",
                color: colors.accent,
              }}
            >
              {t("bottom.conversationBill")}
            </Text>
          </Pressable>
        </View>
      }
      overlay={
        showInjectedHint ? (
          <View
            pointerEvents="none"
            style={{
              position: "absolute",
              left: 12,
              right: 12,
              bottom: 10,
              zIndex: 30,
              backgroundColor: colors.surface1,
              borderWidth: 1,
              borderColor: colors.border,
              borderRadius: radius.md,
              paddingHorizontal: 10,
              paddingVertical: 8,
              shadowColor: "#000000",
              shadowOpacity: 0.14,
              shadowRadius: 12,
              shadowOffset: { width: 0, height: 4 },
              elevation: 6,
            }}
          >
            <Text style={{ ...font.caption, color: colors.foreground }}>
              {t("bottom.context.paseoInjectedBody")}
            </Text>
          </View>
        ) : null
      }
    >
      {nearCompaction && size !== null && fraction !== null ? (
        <Callout
          colors={colors}
          tone="danger"
          icon="TriangleAlert"
          title={t("bottom.context.nearCompactionTitle")}
        >
          <Text style={{ ...font.caption, color: colors.foreground }}>
            {t("bottom.context.nearCompactionBody", {
              used: tokens(used),
              size: tokens(size),
              pct: percent(fraction, locale),
            })}
          </Text>
        </Callout>
      ) : null}

      {snapshot?.compactedSinceLastCall ? (
        <Callout
          colors={colors}
          tone="accent"
          icon="Info"
          title={t("bottom.context.compactedNotice")}
        />
      ) : null}

      {snapshot ? (
      <View style={{ gap: 6 }}>
        <Text style={{ ...font.overline, color: colors.foregroundMuted }}>
          {upper(
            sizeSource === "limit"
              ? t("bottom.context.usedOverLimit")
              : t("bottom.context.usedOverWindow"),
            locale,
          )}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
          <Text
            style={{
              fontSize: 28,
              lineHeight: 32,
              fontWeight: "600",
              ...tabular,
              color: colors.foreground,
            }}
          >
            {tokens(used)}
          </Text>
          {size !== null ? (
            <Text style={{ ...font.body, ...tabular, color: colors.foregroundMuted }}>
              {`/ ${tokens(size)}`}
            </Text>
          ) : null}
        </View>

        {categories && categories.length > 0 && barDenominator > 0 ? (
          <View
            style={{
              height: 8,
              borderRadius: 4,
              backgroundColor: tint(colors.foreground, 0.08),
              overflow: "hidden",
              flexDirection: "row",
              marginTop: 2,
            }}
          >
            {categories.map((cat, index) => (
              <View
                key={cat.id}
                style={{
                  width: `${(cat.tokens / barDenominator) * 100}%`,
                  height: "100%",
                  backgroundColor: categoryColors[index % categoryColors.length],
                }}
              />
            ))}
          </View>
        ) : fraction !== null ? (
          <View style={{ marginTop: 2 }}>
            <Bar colors={colors} fraction={fraction} tone={tone} height={8} />
          </View>
        ) : null}

        {size !== null || compactionsCount > 0 ? (
          <Text style={{ ...font.caption, color: colors.foregroundMuted }}>
            {[
              size !== null ? sourceHint : null,
              compactionsCount > 0
                ? t("bottom.context.compactedSummary", { count: compactionsCount })
                : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        ) : null}
      </View>
      ) : (
        <Text style={{ ...font.caption, color: colors.foregroundMuted }}>
          首轮模型请求完成后将显示上下文窗口明细。
        </Text>
      )}

      {telemetryQuery.error ? (
        <Callout
          colors={colors}
          tone="danger"
          icon="CircleAlert"
          title={errorMessage(telemetryQuery.error)}
        />
      ) : null}

      {telemetryQuery.isLoading && !telemetry ? (
        <View style={{ paddingVertical: space.sm, alignItems: "center" }}>
          <ActivityIndicator size="small" color={colors.accent} />
        </View>
      ) : null}

      {categories && categories.length > 0 ? (
        <View
          style={{
            gap: space.sm,
            paddingTop: space.md,
            borderTopWidth: 1,
            borderTopColor: colors.border,
          }}
        >
          <Text style={{ ...font.overline, color: colors.foregroundMuted }}>
            {upper(t("bottom.context.categoriesTitle"), locale)}
          </Text>
          {categories.map((cat, index) => {
            const key = cat.key ?? contextCategoryKey(cat.rawLabel);
            const label = key ? t(`bottom.context.categories.${key}`) : cat.rawLabel;
            const share =
              shareDenominator > 0
                ? percent(cat.tokens / shareDenominator, locale)
                : "—";
            const dotColor = categoryColors[index % categoryColors.length];
            return (
              <View
                key={cat.id}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                <View
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: 2,
                    backgroundColor: dotColor,
                  }}
                />
                {cat.isPaseoInjected ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${label}: ${t("bottom.context.paseoInjectedBody")}`}
                    accessibilityState={{ expanded: showInjectedHint }}
                    onHoverIn={() => setHintHovered(true)}
                    onHoverOut={() => setHintHovered(false)}
                    onPress={() => setHintPinned((shown) => !shown)}
                    style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 4 }}
                  >
                    <Text style={{ ...font.small, color: colors.foreground, flexShrink: 1 }}>{label}</Text>
                    <Icon
                      name="Info"
                      size={12}
                      color={showInjectedHint ? colors.accent : colors.foregroundMuted}
                    />
                  </Pressable>
                ) : (
                  <Text style={{ ...font.small, color: colors.foreground, flex: 1, minWidth: 0 }}>
                    {label}
                  </Text>
                )}
                <Text
                  style={{
                    ...font.caption,
                    ...tabular,
                    color: colors.foregroundMuted,
                    flexShrink: 0,
                  }}
                >
                  {share}
                </Text>
                <Text
                  style={{
                    ...font.small,
                    ...tabular,
                    fontWeight: "500",
                    color: colors.foreground,
                    minWidth: 52,
                    flexShrink: 0,
                    textAlign: "right",
                  }}
                >
                  {tokens(cat.tokens)}
                </Text>
              </View>
            );
          })}

          {size !== null && size > used ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
              }}
            >
              <View
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: 2,
                  backgroundColor: tint(colors.foreground, 0.08),
                  borderWidth: 1,
                  borderColor: colors.border,
                }}
              />
              <Text
                style={{ ...font.small, color: colors.foregroundMuted, flexShrink: 0 }}
              >
                {t("bottom.context.remaining")}
              </Text>
              <Text
                style={{
                  ...font.caption,
                  color: colors.foregroundMuted,
                  flex: 1,
                  minWidth: 0,
                  flexShrink: 1,
                  textAlign: "right",
                }}
              >
                {sizeSource === "limit"
                  ? t("bottom.context.toLimit")
                  : t("bottom.context.toWindow")}
              </Text>
              <Text
                style={{
                  ...font.small,
                  ...tabular,
                  fontWeight: "500",
                  color: colors.foreground,
                  minWidth: 52,
                  flexShrink: 0,
                  textAlign: "right",
                }}
              >
                {tokens(size - used)}
              </Text>
            </View>
          ) : null}
        </View>
      ) : snapshot?.fallbackUsage ? (
        <View
          style={{
            gap: space.sm,
            paddingTop: space.md,
            borderTopWidth: 1,
            borderTopColor: colors.border,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm }}>
            <Text style={{ ...font.small, color: colors.foregroundMuted, flex: 1 }}>
              {t("context.cached")}
            </Text>
            <Text style={{ ...font.small, ...tabular, color: colors.foreground, fontWeight: "500" }}>
              {integer(snapshot.fallbackUsage.cached, locale)}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm }}>
            <Text style={{ ...font.small, color: colors.foregroundMuted, flex: 1 }}>
              {t("context.input")}
            </Text>
            <Text style={{ ...font.small, ...tabular, color: colors.foreground, fontWeight: "500" }}>
              {integer(snapshot.fallbackUsage.input, locale)}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm }}>
            <Text style={{ ...font.small, color: colors.foregroundMuted, flex: 1 }}>
              {t("context.output")}
            </Text>
            <Text style={{ ...font.small, ...tabular, color: colors.foreground, fontWeight: "500" }}>
              {integer(snapshot.fallbackUsage.output, locale)}
            </Text>
          </View>
        </View>
      ) : null}

      {compactionsCount > 0 ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            paddingTop: space.md,
            borderTopWidth: 1,
            borderTopColor: colors.border,
          }}
        >
          <Text style={{ ...font.small, color: colors.foregroundMuted, flexShrink: 0 }}>
            {t("bottom.context.lastCompaction")}
          </Text>
          {lastAfterRequests !== null ? (
            <Text
              style={{
                ...font.caption,
                ...tabular,
                color: colors.foregroundMuted,
                flex: 1,
                minWidth: 0,
                flexShrink: 1,
                textAlign: "right",
              }}
            >
              {t("bottom.context.afterCalls", { count: lastAfterRequests })}
            </Text>
          ) : (
            <View style={{ flex: 1 }} />
          )}
          <View style={{ flexShrink: 0 }}>
            <Badge
              colors={colors}
              tone="accent"
              label={t("bottom.context.compactedCountBadge", { count: compactionsCount })}
            />
          </View>
        </View>
      ) : null}

      {acConfig && acStatus ? (
        <View
          style={{
            gap: space.sm,
            paddingTop: space.md,
            borderTopWidth: 1,
            borderTopColor: colors.border,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text style={{ ...font.overline, color: colors.foregroundMuted }}>
                自动压缩阈值
              </Text>
              <Badge
                colors={colors}
                tone={acConfig.enabled ? "accent" : "neutral"}
                label={
                  acConfig.enabled && thresholdLabel
                    ? matchedModelRuleKey
                      ? `${thresholdLabel} · 模型专属`
                      : thresholdLabel
                    : "已暂停"
                }
              />
            </View>
            {!acStatus.ownership.isOwner ? (
              <Text numberOfLines={1} style={{ fontSize: 10, color: colors.foregroundMuted }}>
                独立插件执行 · 配置共享
              </Text>
            ) : null}
          </View>

          {modelRuleKey ? (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
                <Pressable
                  accessibilityRole="button"
                  disabled={savingCompact}
                  onPress={() => setCompactScope("global")}
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: radius.sm,
                    borderWidth: 1,
                    borderColor: compactScope === "global" ? colors.accent : colors.border,
                    backgroundColor: compactScope === "global" ? tint(colors.accent, 0.14) : "transparent",
                  }}
                >
                  <Text
                    style={{
                      fontSize: 11,
                      fontWeight: compactScope === "global" ? "600" : "500",
                      color: compactScope === "global" ? colors.accent : colors.foregroundMuted,
                    }}
                  >
                    全局默认
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={savingCompact}
                  onPress={() => setCompactScope("model")}
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: radius.sm,
                    borderWidth: 1,
                    borderColor: compactScope === "model" ? colors.accent : colors.border,
                    backgroundColor: compactScope === "model" ? tint(colors.accent, 0.14) : "transparent",
                    flexShrink: 1,
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 11,
                      fontWeight: compactScope === "model" ? "600" : "500",
                      color: compactScope === "model" ? colors.accent : colors.foregroundMuted,
                    }}
                  >
                    {`仅 ${modelRuleKey}`}
                  </Text>
                </Pressable>
              </View>
              {matchedModelRuleKey ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={savingCompact}
                  onPress={() => void handleResetModelRule()}
                  style={{ paddingHorizontal: 6, paddingVertical: 2 }}
                >
                  <Text style={{ fontSize: 10, color: colors.foregroundMuted }}>恢复全局</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {THRESHOLD_PRESETS.map((preset) => {
              const selected =
                acConfig.enabled &&
                (compactScope === "model" && modelRuleKey
                  ? activeThreshold === preset.tokens && Boolean(matchedModelRuleKey)
                  : acConfig.thresholdTokens === preset.tokens);
              return (
                <Pressable
                  key={preset.id}
                  accessibilityRole="button"
                  disabled={savingCompact}
                  onPress={() => void handleSelectThreshold(preset.tokens)}
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 4,
                    borderRadius: radius.sm,
                    borderWidth: 1,
                    borderColor: selected ? colors.accent : colors.border,
                    backgroundColor: selected ? tint(colors.accent, 0.14) : "transparent",
                    opacity: savingCompact ? 0.5 : 1,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 11,
                      fontWeight: selected ? "600" : "500",
                      ...tabular,
                      color: selected ? colors.accent : colors.foreground,
                    }}
                  >
                    {preset.recommended ? `${preset.shortLabel} 推荐` : preset.shortLabel}
                  </Text>
                </Pressable>
              );
            })}
            {isCustomThreshold && acConfig.enabled && thresholdLabel ? (
              <View
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  borderRadius: radius.sm,
                  borderWidth: 1,
                  borderColor: colors.accent,
                  backgroundColor: tint(colors.accent, 0.14),
                }}
              >
                <Text style={{ fontSize: 11, fontWeight: "600", ...tabular, color: colors.accent }}>
                  {`自定义 ${thresholdLabel}`}
                </Text>
              </View>
            ) : null}
            <Pressable
              accessibilityRole="button"
              disabled={savingCompact}
              onPress={() => void handleSelectThreshold(null)}
              style={{
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderRadius: radius.sm,
                borderWidth: 1,
                borderColor: !acConfig.enabled ? colors.statusWarning : colors.border,
                backgroundColor: !acConfig.enabled ? tint(colors.statusWarning, 0.14) : "transparent",
                opacity: savingCompact ? 0.5 : 1,
              }}
            >
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: !acConfig.enabled ? "600" : "500",
                  color: !acConfig.enabled ? colors.statusWarning : colors.foregroundMuted,
                }}
              >
                关闭
              </Text>
            </Pressable>
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted, flex: 1 }}>
              {[
                acConfig.nativeAutoCompact && acStatus.nativeOverrideSupported ? "原生覆盖" : null,
                acConfig.turnStartCompact
                  ? acStatus.hookInstalled
                    ? "回合前先压缩"
                    : "未装刹车Hook"
                  : null,
                acConfig.midTurnBrake
                  ? acStatus.hookInstalled
                    ? "中途刹车"
                    : !acConfig.turnStartCompact
                      ? "未装刹车Hook"
                      : null
                  : null,
                acConfig.endOfTurnCompact ? "回合末兜底" : null,
              ]
                .filter(Boolean)
                .join(" · ") || "所有策略已关闭"}
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
              {acConfig.enabled ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={savingCompact}
                  onPress={() => {
                    if (savingCompact) return;
                    setSavingCompact(true);
                    const next = !acConfig.turnStartCompact;
                    void autoCompact
                      .save({ turnStartCompact: next })
                      .then(() => {
                        toast.show(
                          next ? "已开启回合开始前先压缩" : "已关闭回合开始前先压缩",
                          { variant: next ? "success" : "info" },
                        );
                      })
                      .catch((reason) => {
                        toast.error(errorMessage(reason));
                      })
                      .finally(() => {
                        setSavingCompact(false);
                      });
                  }}
                  style={{
                    paddingHorizontal: 7,
                    paddingVertical: 3,
                    borderRadius: radius.sm,
                    borderWidth: 1,
                    borderColor: acConfig.turnStartCompact ? colors.accent : colors.border,
                    backgroundColor: acConfig.turnStartCompact
                      ? tint(colors.accent, 0.14)
                      : "transparent",
                    opacity: savingCompact ? 0.5 : 1,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 10,
                      fontWeight: "600",
                      color: acConfig.turnStartCompact ? colors.accent : colors.foregroundMuted,
                    }}
                  >
                    {acConfig.turnStartCompact ? "开轮先压 ✓" : "开轮先压"}
                  </Text>
                </Pressable>
              ) : null}
              {(acConfig.midTurnBrake || acConfig.turnStartCompact) && !acStatus.hookInstalled ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={installingHook}
                  onPress={() => void handleInstallHook()}
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: radius.sm,
                    backgroundColor: tint(colors.accent, 0.14),
                  }}
                >
                  <Text style={{ fontSize: 11, fontWeight: "600", color: colors.accent }}>
                    {installingHook ? "修复中…" : "挂载/修复 Hook"}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        </View>
      ) : null}

    </BottomPopover>
  );
}
