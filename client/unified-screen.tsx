import {
  useRpc,
  useTranslation,
  type PluginScreenParams,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View } from "react-native";
import {
  AUTO_ACCOUNT_ID,
  DEFAULT_CONSOLE_THEME,
  SYSTEM_ACCOUNT_ID,
  accountRemovalPreviewRpc,
  clearCooldownRpc,
  createAccountRpc,
  moveAccountRpc,
  refreshAccountsRpc,
  removeAccountRpc,
  renameAccountRpc,
  setAccountOptionsRpc,
  setConsoleThemeRpc,
  setDefaultAccountRpc,
  setSystemHiddenRpc,
  signOutAccountRpc,
  type AccountRemovalPreview,
  type AccountSummary,
  type ConsoleThemeId,
  type WeeklyPoolEstimate,
} from "../shared/console/contracts";
import type { CardAction } from "./console/AccountCard";
import { AccountsGrid, ManageAgentsDialogHost } from "./console/AccountsScreen";
import type { AgentObservation } from "./console/agents";
import { focusConversationIdFromParams } from "./console/bottom/navigation";
import { resolveConsoleTheme, type ConsoleVisualTheme } from "./console/consoleThemes";
import {
  ConfirmHideSystem,
  ConfirmRemove,
  ConfirmSignOut,
  NameDialog,
  NoteDialog,
  RecoverFilesDialog,
  RoutingPreviewDialog,
  WorkspaceDefaultsDialog,
} from "./console/dialogs";
import { displayLabel } from "./console/labels";
import { externalConsoleStore } from "./console/externalConsole";
import { antigravityLogoSvg } from "./console/logo";
import { errorMessage, messages } from "./console/messages";
import { SignIn } from "./console/signIn";
import { UsageSection } from "./console/stats";
import { font, radius, space, tabular, tint } from "./console/theme";
import { Avatar, Button, Callout, ConsoleSectionHeader, Muted } from "./console/ui";
import { useAccounts } from "./console/useAccounts";
import { TelemetryPanel, type TelemetryPanelMeta } from "./telemetry-panel";
import { withAlpha } from "./theme";
import {
  resolveInitialTab,
  telemetryConversationIdFromParams,
  type UnifiedConsoleTab,
} from "./unified-navigation";
import { UnifiedSettingsContent } from "./unified-settings";

const EMPTY_ACCOUNTS: readonly AccountSummary[] = [];

type Dialog =
  | { kind: "add" }
  | { kind: "rename"; account: AccountSummary }
  | { kind: "editNote"; account: AccountSummary }
  | { kind: "remove"; account: AccountSummary }
  | { kind: "signOut"; account: AccountSummary }
  | { kind: "signIn"; account: AccountSummary }
  | { kind: "recoverFiles"; account: AccountSummary }
  | { kind: "manageAgents"; account: AccountSummary }
  | { kind: "hideSystem"; preview: AccountRemovalPreview }
  | { kind: "routingPreview" }
  | { kind: "workspaceDefaults" };

interface TabDef {
  readonly id: UnifiedConsoleTab;
  readonly label: string;
  readonly compactLabel: string;
  readonly icon: "Users" | "BarChart3" | "ScrollText" | "SlidersHorizontal";
}

const TABS: readonly TabDef[] = [
  { id: "accounts", label: "账号与用量", compactLabel: "账号", icon: "Users" },
  { id: "telemetry", label: "深度统计", compactLabel: "统计", icon: "BarChart3" },
  { id: "logs", label: "请求日志", compactLabel: "日志", icon: "ScrollText" },
  { id: "settings", label: "设置", compactLabel: "设置", icon: "SlidersHorizontal" },
];

function UnifiedHeader({
  visual,
  compact,
  summary,
  activeTab,
  externalConsoleActive,
  refreshing,
  onRefresh,
  onAdd,
  onExport,
}: {
  visual: ConsoleVisualTheme;
  compact: boolean;
  summary: string | null;
  activeTab: UnifiedConsoleTab;
  externalConsoleActive: boolean;
  refreshing: boolean;
  onRefresh(): void;
  onAdd(): void;
  onExport(): void;
}) {
  const { t } = useTranslation(messages);
  const { colors } = visual;
  const isTelemetryView = activeTab === "telemetry" || activeTab === "logs";

  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: compact ? space.sm + 2 : space.lg }}>
      <Avatar colors={colors} label="A" logo={antigravityLogoSvg("header")} size={compact ? 36 : 42} />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text
          accessibilityRole="header"
          numberOfLines={1}
          style={{
            fontSize: compact ? 17 : 20,
            lineHeight: compact ? 22 : 26,
            fontWeight: "600",
            color: colors.foreground,
          }}
        >
          {externalConsoleActive ? "AGY Powertools" : t("title")}
        </Text>
        {summary ? (
          <Text numberOfLines={1} style={{ ...font.small, color: colors.foregroundMuted, ...tabular }}>
            {summary}
          </Text>
        ) : null}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
        <Button
          colors={colors}
          variant="secondary"
          size={compact ? "sm" : "md"}
          icon="RefreshCw"
          label={compact ? "" : t("refreshAll")}
          accessibilityLabel={t("refreshAll")}
          loading={refreshing}
          onPress={onRefresh}
        />
        {isTelemetryView ? (
          <Button
            colors={colors}
            variant="secondary"
            size={compact ? "sm" : "md"}
            icon="Copy"
            label={compact ? "" : "导出报告"}
            accessibilityLabel="导出 Markdown 报告"
            onPress={onExport}
          />
        ) : !externalConsoleActive ? (
          <Button
            colors={colors}
            variant="primary"
            size={compact ? "sm" : "md"}
            icon="Plus"
            label={compact ? "" : t("add")}
            accessibilityLabel={t("add")}
            onPress={onAdd}
          />
        ) : null}
      </View>
    </View>
  );
}

function UnifiedTabBar({
  visual,
  compact,
  activeTab,
  onlineSummary,
  errorCount,
  onSelect,
}: {
  visual: ConsoleVisualTheme;
  compact: boolean;
  activeTab: UnifiedConsoleTab;
  onlineSummary: string | null;
  errorCount: number;
  onSelect(tab: UnifiedConsoleTab): void;
}) {
  const { colors } = visual;

  return (
    <View
      accessibilityRole="tablist"
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        padding: 4,
        borderRadius: radius.lg,
        backgroundColor: visual.subtleSurface,
        borderWidth: 1,
        borderColor: colors.border,
      }}
    >
      {TABS.map((tab) => {
        const active = activeTab === tab.id;
        return (
          <Pressable
            key={tab.id}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            onPress={() => onSelect(tab.id)}
            style={(state) => {
              const hovered = (state as { hovered?: boolean }).hovered;
              return {
                flex: 1,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: compact ? 4 : 6,
                height: compact ? 34 : 36,
                paddingHorizontal: compact ? 6 : 12,
                borderRadius: radius.md,
                backgroundColor: active
                  ? colors.surface1
                  : hovered || state.pressed
                    ? tint(colors.foreground, 0.05)
                    : "transparent",
                borderWidth: 1,
                borderColor: active ? visual.borderStrong : "transparent",
                ...(active && visual.cardShadow
                  ? {
                      shadowColor: visual.cardShadow.color,
                      shadowOpacity: visual.cardShadow.opacity,
                      shadowRadius: 4,
                      shadowOffset: { width: 0, height: 1 },
                    }
                  : {}),
              };
            }}
          >
            <Icon
              name={tab.icon}
              size={compact ? 13 : 14}
              color={active ? colors.accent : colors.foregroundMuted}
            />
            <Text
              numberOfLines={1}
              style={{
                fontSize: compact ? 12 : 13,
                fontWeight: active ? "600" : "500",
                color: active ? colors.foreground : colors.foregroundMuted,
              }}
            >
              {compact ? tab.compactLabel : tab.label}
            </Text>
            {tab.id === "accounts" && onlineSummary && !compact ? (
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: "600",
                  color: active ? colors.foregroundMuted : tint(colors.foregroundMuted, 0.75),
                  ...tabular,
                }}
              >
                {onlineSummary}
              </Text>
            ) : null}
            {tab.id === "logs" && errorCount > 0 ? (
              <View
                style={{
                  minWidth: 18,
                  height: 16,
                  paddingHorizontal: 5,
                  borderRadius: 8,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: withAlpha(colors.statusDanger, active ? 0.2 : 0.14),
                }}
              >
                <Text
                  style={{
                    fontSize: 10,
                    fontWeight: "700",
                    color: colors.statusDanger,
                    ...tabular,
                  }}
                >
                  {errorCount > 99 ? "99+" : errorCount}
                </Text>
              </View>
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}

export function UnifiedConsoleScreen({
  theme,
  layout,
  navigation,
  host,
  observation,
  params,
}: PluginSurfaceProps & {
  observation: AgentObservation;
  params?: PluginScreenParams;
}) {
  const focusConversationId = focusConversationIdFromParams(params);
  const paramTelemetryConvId = telemetryConversationIdFromParams(params);
  const { colors } = theme;
  const { t } = useTranslation(messages);
  const toast = useToast();
  const { data, error, accept, refetch } = useAccounts();
  const cache = useQueryClient();
  const externalSnap = useSyncExternalStore(
    externalConsoleStore.subscribe,
    externalConsoleStore.getSnapshot,
  );
  const externalConsoleActive = Boolean(data?.externalConsole?.active) || externalSnap.active;
  const externalConsolePluginId =
    data?.externalConsole?.pluginId ?? externalSnap.pluginId ?? "antigravity-accounts";

  const hasExplicitTabParam = Boolean(params && Object.keys(params).length > 0);
  const [activeTab, setActiveTab] = useState<UnifiedConsoleTab>(() =>
    !hasExplicitTabParam && externalConsoleActive ? "telemetry" : resolveInitialTab(params),
  );
  const userPickedTabRef = useRef(hasExplicitTabParam);
  useEffect(() => {
    if (externalConsoleActive && !userPickedTabRef.current && activeTab === "accounts") {
      setActiveTab("telemetry");
    }
  }, [externalConsoleActive, activeTab]);
  const [logsErrorsOnly, setLogsErrorsOnly] = useState(false);
  const [telemetryConversationFilter, setTelemetryConversationFilter] = useState<string | null>(paramTelemetryConvId);
  const [telemetryRefreshSignal, setTelemetryRefreshSignal] = useState(0);
  const [telemetryExportSignal, setTelemetryExportSignal] = useState(0);
  const [telemetryMeta, setTelemetryMeta] = useState<TelemetryPanelMeta>({
    scannedDbCount: 0,
    errorCount: 0,
    loading: false,
  });

  // React to deep-link navigation params when already mounted.
  useEffect(() => {
    const nextTab = resolveInitialTab(params);
    if (params && Object.keys(params).length > 0) {
      setActiveTab(nextTab);
    }
    if (paramTelemetryConvId) {
      setTelemetryConversationFilter(paramTelemetryConvId);
    }
  }, [params, paramTelemetryConvId]);

  const wasRefreshing = useRef(false);
  useEffect(() => {
    if (wasRefreshing.current && data && !data.refreshing) {
      void cache.invalidateQueries({ queryKey: ["antigravity-accounts", "stats"] });
    }
    wasRefreshing.current = Boolean(data?.refreshing);
  }, [cache, data?.refreshing]);

  const counts = useSyncExternalStore(observation.subscribe, observation.counts);
  const create = useRpc(createAccountRpc);
  const refresh = useRpc(refreshAccountsRpc);
  const rename = useRpc(renameAccountRpc);
  const move = useRpc(moveAccountRpc);
  const setOptions = useRpc(setAccountOptionsRpc);
  const clearCooldown = useRpc(clearCooldownRpc);
  const remove = useRpc(removeAccountRpc);
  const setDefault = useRpc(setDefaultAccountRpc);
  const saveConsoleTheme = useRpc(setConsoleThemeRpc);
  const setSystemHidden = useRpc(setSystemHiddenRpc);
  const removalPreview = useRpc(accountRemovalPreviewRpc);
  const signOut = useRpc(signOutAccountRpc);

  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [busy, setBusy] = useState<Record<string, CardAction | null>>({});
  const [hidingSystem, setHidingSystem] = useState(false);
  const hidingSystemRef = useRef(false);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [weeklyEstimatesByEmail, setWeeklyEstimatesByEmail] = useState<
    Readonly<Record<string, readonly WeeklyPoolEstimate[]>>
  >({});
  const [width, setWidth] = useState(0);
  const dialogTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [optimisticTheme, setOptimisticTheme] = useState<ConsoleThemeId | null>(null);
  const themeRequest = useRef(0);

  const visual = resolveConsoleTheme(optimisticTheme ?? data?.consoleTheme ?? DEFAULT_CONSOLE_THEME, colors);
  const canvas = visual.colors;

  useEffect(() => {
    return () => {
      if (dialogTimerRef.current) clearTimeout(dialogTimerRef.current);
    };
  }, []);

  const handleCloseMenu = useCallback(() => setOpenMenuId(null), []);
  const handleToggleMenu = useCallback((accountId: string) => {
    setOpenMenuId((current) => (current === accountId ? null : accountId));
  }, []);
  const handleAddDialog = useCallback(() => setDialog({ kind: "add" }), []);

  const changeTheme = useCallback(
    (nextTheme: ConsoleThemeId) => {
      const request = ++themeRequest.current;
      setOptimisticTheme(nextTheme);
      void saveConsoleTheme({ theme: nextTheme })
        .then((state) => {
          accept(state);
          if (themeRequest.current === request) setOptimisticTheme(null);
        })
        .catch((reason: unknown) => {
          if (themeRequest.current === request) setOptimisticTheme(null);
          toast.error(errorMessage(reason));
        });
    },
    [saveConsoleTheme, accept, toast],
  );

  const compact = layout.compact || (width > 0 && width < 600);
  const useModalMenu = compact || Platform.OS !== "web";
  const openMenuRef = useRef<string | null>(null);
  openMenuRef.current = openMenuId;

  const openDialog = useCallback((next: Dialog, fromClosingModal = false) => {
    if (dialogTimerRef.current) {
      clearTimeout(dialogTimerRef.current);
      dialogTimerRef.current = null;
    }
    if (fromClosingModal && Platform.OS !== "web") {
      dialogTimerRef.current = setTimeout(() => {
        dialogTimerRef.current = null;
        setDialog(next);
      }, 180);
      return;
    }
    setDialog(next);
  }, []);

  const startHideSystem = useCallback(
    async (fromClosingModal = false) => {
      if (hidingSystemRef.current) return;
      hidingSystemRef.current = true;
      setHidingSystem(true);
      setBusy((current) => ({ ...current, [SYSTEM_ACCOUNT_ID]: "hideSystem" }));
      try {
        const preview = await removalPreview({ accountId: SYSTEM_ACCOUNT_ID });
        if (preview.activeAgents.length === 0 && preview.pendingInboundAgents.length === 0) {
          accept(await setSystemHidden({ hidden: true }));
        } else {
          openDialog({ kind: "hideSystem", preview }, fromClosingModal);
        }
      } catch (reason) {
        toast.error(errorMessage(reason));
      } finally {
        hidingSystemRef.current = false;
        setHidingSystem(false);
        setBusy((current) => ({ ...current, [SYSTEM_ACCOUNT_ID]: null }));
      }
    },
    [removalPreview, setSystemHidden, accept, openDialog, toast],
  );

  const handleShowSystem = useCallback(() => {
    if (hidingSystemRef.current) return;
    hidingSystemRef.current = true;
    setHidingSystem(true);
    void setSystemHidden({ hidden: false })
      .then(accept)
      .catch((reason: unknown) => toast.error(errorMessage(reason)))
      .finally(() => {
        hidingSystemRef.current = false;
        setHidingSystem(false);
      });
  }, [setSystemHidden, accept, toast]);

  const track = useCallback(
    async (accountId: string, action: CardAction, task: () => Promise<void>) => {
      setBusy((current) => ({ ...current, [accountId]: action }));
      try {
        await task();
      } catch (reason) {
        toast.error(errorMessage(reason));
      } finally {
        setBusy((current) => ({ ...current, [accountId]: null }));
      }
    },
    [toast],
  );

  const onAction = useCallback(
    (account: AccountSummary, action: CardAction) => {
      const wasModalMenuOpen = Boolean(openMenuRef.current) && useModalMenu;
      setOpenMenuId(null);
      const input = { accountId: account.id };
      switch (action) {
        case "refresh":
          return void track(account.id, action, async () => {
            accept(await refresh({ accountId: account.id, async: true }));
          });
        case "makeDefault":
          return void track(account.id, action, async () => {
            accept(await setDefault(input));
          });
        case "moveUp":
          return void track(account.id, action, async () => {
            accept(await move({ accountId: account.id, direction: "up" }));
          });
        case "moveDown":
          return void track(account.id, action, async () => {
            accept(await move({ accountId: account.id, direction: "down" }));
          });
        case "toggleFallback":
          return void track(account.id, action, async () => {
            accept(await setOptions({ accountId: account.id, fallbackEnabled: !account.fallbackEnabled }));
          });
        case "clearCooldown":
          return void track(account.id, action, async () => {
            accept(await clearCooldown(input));
            toast.show(t("cooldownCleared", { label: displayLabel(account.label, t, account.kind) }), {
              variant: "success",
            });
          });
        case "signOut":
          return openDialog({ kind: "signOut", account }, wasModalMenuOpen);
        case "rename":
          return openDialog({ kind: "rename", account }, wasModalMenuOpen);
        case "editNote":
          return openDialog({ kind: "editNote", account }, wasModalMenuOpen);
        case "remove":
          return openDialog({ kind: "remove", account }, wasModalMenuOpen);
        case "signIn":
          return openDialog({ kind: "signIn", account }, wasModalMenuOpen);
        case "recoverFiles":
          return openDialog({ kind: "recoverFiles", account }, wasModalMenuOpen);
        case "manageAgents":
          return openDialog({ kind: "manageAgents", account }, wasModalMenuOpen);
        case "hideSystem":
          return void startHideSystem(wasModalMenuOpen);
      }
    },
    [
      useModalMenu,
      track,
      accept,
      refresh,
      setDefault,
      move,
      setOptions,
      clearCooldown,
      toast,
      t,
      openDialog,
      startHideSystem,
    ],
  );

  const padding = compact ? space.md : space.xxl;
  const gap = compact ? space.md : space.lg;
  const maxWidth = 1040;
  const contentWidth = Math.min(Math.max(width - padding * 2, 0), maxWidth);
  const columns = contentWidth >= 820 ? 2 : 1;
  const cardWidth = columns === 2 ? (contentWidth - gap) / 2 : contentWidth;

  const profiles = data?.accounts.filter((account) => account.kind === "profile") ?? [];
  const duplicateProfile = data?.systemDuplicateOf
    ? data.accounts.find((account) => account.id === data.systemDuplicateOf)
    : undefined;
  const duplicateProfileLabel = duplicateProfile
    ? displayLabel(duplicateProfile.label, t, duplicateProfile.kind)
    : null;
  const fallback =
    data && data.defaultAccountId !== AUTO_ACCOUNT_ID
      ? data.accounts.find((account) => account.id === data.defaultAccountId)
      : undefined;
  const defaultUnavailable =
    fallback && fallback.kind === "profile" && (!fallback.usable || fallback.status === "signed-out");

  const openAgent = useMemo(
    () =>
      navigation?.openAgent
        ? (agentId: string) => navigation.openAgent({ agentId, serverId: host.id })
        : undefined,
    [navigation, host.id],
  );

  const showAddTile =
    data !== undefined && (profiles.length === 0 || (columns === 2 && data.accounts.length % 2 === 1));
  const online = data?.accounts.filter((account) => account.usable && account.status === "signed-in").length ?? 0;
  const route = data
    ? data.defaultAccountId === AUTO_ACCOUNT_ID
      ? t("console.routeAuto", { strategy: t(`console.strategy.${data.fallback.strategy}`) })
      : fallback
        ? t("console.routeFixed", { label: displayLabel(fallback.label, t, fallback.kind) })
        : null
    : null;

  const summaryParts = [
    data ? t("console.signedIn", { online, total: data.accounts.length }) : null,
    route,
    telemetryMeta.scannedDbCount > 0 ? `已扫描 ${telemetryMeta.scannedDbCount} 个会话库` : null,
  ].filter(Boolean);
  const summary = summaryParts.length > 0 ? summaryParts.join(" · ") : null;
  const onlineSummary = data && data.accounts.length > 0 ? `${online}/${data.accounts.length}` : null;

  const handleUnifiedRefresh = useCallback(() => {
    setOpenMenuId(null);
    setRefreshingAll(true);
    setTelemetryRefreshSignal((n) => n + 1);
    void cache.invalidateQueries({ queryKey: ["antigravity-accounts", "stats"] });
    void refresh({ async: true })
      .then(accept)
      .catch((reason: unknown) => toast.error(errorMessage(reason)))
      .finally(() => setRefreshingAll(false));
  }, [cache, refresh, accept, toast]);

  const handleSwitchToLogs = useCallback((options?: { errorsOnly?: boolean }) => {
    if (options?.errorsOnly !== undefined) {
      setLogsErrorsOnly(options.errorsOnly);
    }
    setActiveTab("logs");
  }, []);

  const isTelemetryTab = activeTab === "telemetry" || activeTab === "logs";

  return (
    <View
      style={{ flex: 1, backgroundColor: canvas.surface0 }}
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        indicatorStyle={visual.isDark ? "white" : "black"}
        contentContainerStyle={{ padding, alignItems: "center" }}
      >
        {openMenuId && !useModalMenu ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("dialog.close")}
            onPress={() => setOpenMenuId(null)}
            style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 1 }}
          />
        ) : null}

        <View
          style={{
            width: contentWidth || "100%",
            maxWidth,
            gap: compact ? space.lg : space.xl,
            zIndex: openMenuId && !useModalMenu ? 2 : 0,
          }}
        >
          {openMenuId && !useModalMenu ? (
            <Pressable
              accessible={false}
              focusable={false}
              onPress={() => setOpenMenuId(null)}
              style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 10 }}
            />
          ) : null}

          {/* Unified Header + Segmented Tab Bar */}
          <View style={{ gap: space.md }}>
            <UnifiedHeader
              visual={visual}
              compact={compact}
              summary={summary}
              activeTab={activeTab}
              externalConsoleActive={externalConsoleActive}
              refreshing={refreshingAll || Boolean(data?.refreshing) || (isTelemetryTab && telemetryMeta.loading)}
              onRefresh={handleUnifiedRefresh}
              onAdd={() => {
                setOpenMenuId(null);
                setDialog({ kind: "add" });
              }}
              onExport={() => setTelemetryExportSignal((n) => n + 1)}
            />

            <UnifiedTabBar
              visual={visual}
              compact={compact}
              activeTab={activeTab}
              onlineSummary={onlineSummary}
              errorCount={telemetryMeta.errorCount}
              onSelect={(tab) => {
                userPickedTabRef.current = true;
                setOpenMenuId(null);
                setActiveTab(tab);
              }}
            />
          </View>

          {/* Shared Account Status Callouts */}
          {error ? (
            <Callout
              colors={canvas}
              tone="danger"
              icon="CircleAlert"
              title={error.message}
              action={<Button colors={canvas} size="sm" label={t("retry")} onPress={() => void refetch()} />}
            />
          ) : null}
          {data && data.problems.length > 0 ? (
            <Callout colors={canvas} tone="warning" icon="TriangleAlert" title={t("hostProblems")}>
              {data.problems.map((problem) => (
                <Muted key={problem} colors={canvas}>
                  {problem}
                </Muted>
              ))}
            </Callout>
          ) : null}

          {/* TAB 1: ACCOUNTS & BILLS */}
          {activeTab === "accounts" ? (
            <View style={{ gap: compact ? space.xl : space.xxl, zIndex: openMenuId && !useModalMenu ? 20 : 0 }}>
              {externalConsoleActive ? (
                <Callout
                  colors={canvas}
                  tone="accent"
                  icon="Info"
                  title={`已与外部插件 ${externalConsolePluginId} 自动兼容共存`}
                >
                  <Muted colors={canvas}>
                    多账号路由、自动切换、侧边栏额度条、产物与子代理面板已自动让位给独立安装的 Antigravity Console，避免重复显示与并发写入冲突。当前列表为只读镜像，深度统计、请求日志与自动压缩均可在本页正常使用。
                  </Muted>
                </Callout>
              ) : null}
              {!data && !error ? (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.md,
                    paddingVertical: space.xl,
                    alignSelf: "center",
                  }}
                >
                  <ActivityIndicator color={canvas.accent} />
                  <Muted colors={canvas}>{t("loading")}</Muted>
                </View>
              ) : null}

              {data ? (
                <View style={{ gap: space.md, zIndex: openMenuId && !useModalMenu ? 30 : 0 }}>
                  {openMenuId && !useModalMenu ? (
                    <Pressable
                      accessible={false}
                      focusable={false}
                      onPress={handleCloseMenu}
                      style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 40 }}
                    />
                  ) : null}
                  <ConsoleSectionHeader visual={visual} title={t("accountsHeading")} count={data.accounts.length} />
                  <AccountsGrid
                    accounts={data.accounts}
                    visual={visual}
                    modalColors={colors}
                    counts={counts}
                    busy={busy}
                    compact={compact}
                    useModalMenu={useModalMenu}
                    cardWidth={cardWidth}
                    gap={gap}
                    openMenuId={openMenuId}
                    showAddTile={showAddTile}
                    canHideSystem={data.canHideSystem}
                    duplicateProfileLabel={duplicateProfileLabel}
                    weeklyEstimatesByEmail={weeklyEstimatesByEmail}
                    onCloseMenu={handleCloseMenu}
                    onToggleMenu={handleToggleMenu}
                    onAction={onAction}
                    onAdd={handleAddDialog}
                  />
                  {defaultUnavailable && fallback ? (
                    <Callout
                      colors={canvas}
                      tone="warning"
                      icon="TriangleAlert"
                      title={t(
                        data.systemHidden ? "overview.defaultUnavailableHidden" : "overview.defaultUnavailable",
                        { label: displayLabel(fallback.label, t, fallback.kind) },
                      )}
                    />
                  ) : null}
                </View>
              ) : null}

              {contentWidth > 0 ? (
                <UsageSection
                  visual={visual}
                  modalColors={colors}
                  width={contentWidth}
                  compact={compact}
                  accounts={data?.accounts ?? EMPTY_ACCOUNTS}
                  focusConversationId={focusConversationId}
                  onOpenAgent={openAgent}
                  onWeeklyEstimatesChange={setWeeklyEstimatesByEmail}
                />
              ) : null}
            </View>
          ) : null}

          {/* TABS 2 & 3: DEEP TELEMETRY & REQUEST LOGS (kept mounted for instant tab switching & live error badge) */}
          <View style={{ display: isTelemetryTab ? "flex" : "none" }}>
            <TelemetryPanel
              hostTheme={theme}
              visual={visual}
              compact={compact}
              mode={activeTab === "logs" ? "logs" : "telemetry"}
              logsErrorsOnly={logsErrorsOnly}
              onLogsErrorsOnlyChange={setLogsErrorsOnly}
              conversationFilter={telemetryConversationFilter}
              onConversationFilterChange={setTelemetryConversationFilter}
              refreshSignal={telemetryRefreshSignal}
              exportSignal={telemetryExportSignal}
              onSwitchToLogs={handleSwitchToLogs}
              onMetaChange={setTelemetryMeta}
            />
          </View>

          {/* TAB 4: UNIFIED SETTINGS */}
          {activeTab === "settings" ? (
            <UnifiedSettingsContent
              visual={visual}
              modalColors={colors}
              data={data}
              accept={accept}
              hidingSystem={hidingSystem}
              onHideSystem={() => void startHideSystem(false)}
              onShowSystem={handleShowSystem}
              onOpenWorkspaceDefaults={() => setDialog({ kind: "workspaceDefaults" })}
              onOpenRoutingPreview={() => setDialog({ kind: "routingPreview" })}
              onChangeTheme={changeTheme}
            />
          ) : null}
        </View>
      </ScrollView>

      {/* Account & Routing Dialogs */}
      {dialog?.kind === "add" ? (
        <NameDialog
          colors={colors}
          title={t("dialog.addTitle")}
          initial=""
          confirmLabel={t("dialog.continue")}
          onClose={() => setDialog(null)}
          onSubmit={async (label) => {
            const result = await create({ label });
            accept(result.state);
            if (Platform.OS !== "web") {
              setDialog(null);
              openDialog({ kind: "signIn", account: result.account }, true);
            } else {
              setDialog({ kind: "signIn", account: result.account });
            }
          }}
        />
      ) : null}
      {dialog?.kind === "rename" ? (
        <NameDialog
          colors={colors}
          title={t("dialog.renameTitle")}
          initial={displayLabel(dialog.account.label, t, dialog.account.kind)}
          confirmLabel={t("dialog.save")}
          onClose={() => setDialog(null)}
          onSubmit={async (label) => {
            accept(await rename({ accountId: dialog.account.id, label }));
            setDialog(null);
          }}
        />
      ) : null}
      {dialog?.kind === "editNote" ? (
        <NoteDialog
          colors={colors}
          accountLabel={displayLabel(dialog.account.label, t, dialog.account.kind)}
          initial={dialog.account.note ?? ""}
          onClose={() => setDialog(null)}
          onSubmit={async (note) => {
            accept(await setOptions({ accountId: dialog.account.id, note }));
            setDialog(null);
          }}
        />
      ) : null}
      {dialog?.kind === "remove" ? (
        <ConfirmRemove
          colors={colors}
          accountId={dialog.account.id}
          label={displayLabel(dialog.account.label, t, dialog.account.kind)}
          onMigrateFirst={() => {
            const target = dialog.account;
            openDialog({ kind: "manageAgents", account: target }, Platform.OS !== "web");
          }}
          onClose={() => setDialog(null)}
          onConfirm={async (force) => {
            const { state, moved } = await remove({
              accountId: dialog.account.id,
              ...(force ? { force: true } : {}),
            });
            accept(state);
            setDialog(null);
            if (moved) {
              toast.show(t("dialog.removedMoved", { count: moved.items.length, folder: moved.folder }), {
                variant: "success",
                durationMs: 8000,
              });
            }
          }}
        />
      ) : null}
      {dialog?.kind === "signOut" ? (
        <ConfirmSignOut
          colors={colors}
          label={displayLabel(dialog.account.label, t, dialog.account.kind)}
          activeCount={counts?.get(dialog.account.id) ?? 0}
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            accept(await signOut({ accountId: dialog.account.id }));
            setDialog(null);
          }}
        />
      ) : null}
      {dialog?.kind === "routingPreview" ? (
        <RoutingPreviewDialog colors={colors} onClose={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === "workspaceDefaults" && data ? (
        <WorkspaceDefaultsDialog
          colors={colors}
          accounts={data.accounts}
          workspaceDefaults={data.workspaceDefaults ?? {}}
          onUpdated={accept}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === "signIn" ? (
        <SignIn
          key={dialog.account.id}
          account={dialog.account}
          colors={colors}
          accept={accept}
          close={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === "recoverFiles" ? (
        <RecoverFilesDialog colors={colors} account={dialog.account} onClose={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === "manageAgents" && data ? (
        <ManageAgentsDialogHost
          colors={colors}
          account={dialog.account}
          accounts={data.accounts}
          observation={observation}
          onOpenAgent={openAgent}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === "hideSystem" && data ? (
        <ConfirmHideSystem
          colors={colors}
          preview={dialog.preview}
          accounts={data.accounts}
          preferredTargetId={data.systemDuplicateOf}
          onHidden={(state) => {
            accept(state);
            setDialog(null);
          }}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </View>
  );
}
