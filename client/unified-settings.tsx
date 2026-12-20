import {
  useRpc,
  useSettings,
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import {
  AUTO_ACCOUNT_ID,
  CONSOLE_THEME_IDS,
  DEFAULT_CONSOLE_THEME,
  SYSTEM_ACCOUNT_ID,
  accountRemovalPreviewRpc,
  setBackgroundRefreshRpc,
  setConsoleThemeRpc,
  setDefaultAccountRpc,
  setFallbackRpc,
  setHiddenUiRpc,
  setSystemHiddenRpc,
  type AccountRemovalPreview,
  type AccountsState,
  type BackgroundRefreshMode,
  type ConsoleThemeId,
  type DefaultAccountId,
  type FallbackStrategy,
  type HiddenUi,
} from "../shared/console/contracts";
import { telemetrySettings, type TelemetrySettingsValues } from "../shared/contracts";
import { CURRENCY_META, SUPPORTED_CURRENCIES } from "../shared/format";
import { AutoCompactSettingsSection } from "./auto-compact-settings";
import { resolveConsoleTheme, type ConsoleVisualTheme } from "./console/consoleThemes";
import { ConfirmHideSystem, RoutingPreviewDialog, WorkspaceDefaultsDialog } from "./console/dialogs";
import { displayLabel } from "./console/labels";
import { errorMessage, messages } from "./console/messages";
import { font, mono, space, type Colors } from "./console/theme";
import {
  Button,
  Callout,
  ConsoleSectionHeader,
  ConsoleSelect,
  ConsoleSettingsCard,
  ConsoleSettingsRow,
  ConsoleSwitch,
  Muted,
} from "./console/ui";
import { useAccounts } from "./console/useAccounts";
import { telemetryStore } from "./store";

export interface UnifiedSettingsContentProps {
  visual: ConsoleVisualTheme;
  modalColors: Colors;
  data: AccountsState | undefined;
  accept(state: AccountsState): void;
  hidingSystem: boolean;
  onHideSystem(): void;
  onShowSystem(): void;
  onOpenWorkspaceDefaults(): void;
  onOpenRoutingPreview(): void;
  onChangeTheme(theme: ConsoleThemeId): void;
}

/**
 * Unified settings sections shared by both the in-console "设置" tab and
 * Paseo's Settings -> Plugins -> Antigravity 控制台 screen.
 */
export function UnifiedSettingsContent({
  visual,
  modalColors,
  data,
  accept,
  hidingSystem,
  onHideSystem,
  onShowSystem,
  onOpenWorkspaceDefaults,
  onOpenRoutingPreview,
  onChangeTheme,
}: UnifiedSettingsContentProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const canvas = visual.colors;

  const setDefault = useRpc(setDefaultAccountRpc);
  const setFallback = useRpc(setFallbackRpc);
  const setBackgroundRefresh = useRpc(setBackgroundRefreshRpc);
  const setHiddenUi = useRpc(setHiddenUiRpc);

  const settings = useSettings(telemetrySettings);

  useEffect(() => {
    if (settings.status === "ready") {
      telemetryStore.setSettings(settings.values);
    }
  }, [settings]);

  const updateHiddenUi = useCallback(
    (patch: Partial<HiddenUi>) => {
      void setHiddenUi(patch)
        .then(accept)
        .catch((reason: unknown) => toast.error(errorMessage(reason)));
    },
    [setHiddenUi, accept, toast],
  );

  const saveTelemetryPatch = useCallback(
    async (patch: Partial<TelemetrySettingsValues>) => {
      if (settings.status !== "ready") return;
      const next = { ...settings.values, ...patch };
      const ok = await settings.save(next, settings.revision);
      if (ok) {
        telemetryStore.setSettings(next);
        toast.show("统计设置已保存", { variant: "success" });
      } else {
        toast.error("保存失败，请重试");
      }
    },
    [settings, toast],
  );

  const fallback =
    data && data.defaultAccountId !== AUTO_ACCOUNT_ID
      ? data.accounts.find((account) => account.id === data.defaultAccountId)
      : undefined;
  const resolvedAutoAccount =
    data && data.defaultAccountId === AUTO_ACCOUNT_ID && data.resolvedDefaultAccountId
      ? data.accounts.find((account) => account.id === data.resolvedDefaultAccountId)
      : undefined;
  const defaultUnavailable =
    fallback && fallback.kind === "profile" && (!fallback.usable || fallback.status === "signed-out");

  const vals: TelemetrySettingsValues =
    settings.status === "ready" ? settings.values : telemetryStore.getSettings();
  const telemetryDisabled = settings.status !== "ready" || settings.saving;
  const externalConsoleActive = Boolean(data?.externalConsole?.active);
  const externalConsolePluginId = data?.externalConsole?.pluginId ?? "antigravity-accounts";

  const currencyOptions = SUPPORTED_CURRENCIES.map((code) => ({
    value: code,
    label: CURRENCY_META[code].label,
  }));

  return (
    <View style={{ gap: space.xl }}>
      {externalConsoleActive ? (
        <Callout
          colors={canvas}
          tone="accent"
          icon="Info"
          title={`多账号与控制台由 ${externalConsolePluginId} 接管`}
        >
          <Muted colors={canvas}>
            已检测到独立安装的 Antigravity Console。账号路由、自动切换、侧边栏额度与面板设置请前往独立插件修改；本页继续独立管理统计看板、会话速度胶囊与自动压缩。
          </Muted>
        </Callout>
      ) : null}
      {/* 1. Multi-account routing & fallback */}
      {data && !externalConsoleActive ? (
        <View style={{ gap: space.md }}>
          <ConsoleSectionHeader visual={visual} title="多账号与路由策略" />
          <ConsoleSettingsCard visual={visual}>
            <ConsoleSettingsRow
              visual={visual}
              first
              label={t("overview.default")}
              hint={
                data.defaultAccountId === AUTO_ACCOUNT_ID
                  ? resolvedAutoAccount
                    ? t("auto.resolvedHint", {
                        label: displayLabel(resolvedAutoAccount.label, t, resolvedAutoAccount.kind),
                      })
                    : t("auto.noEligible")
                  : undefined
              }
            >
              <ConsoleSelect<string>
                colors={canvas}
                modalColors={modalColors}
                title={t("overview.default")}
                value={data.defaultAccountId}
                options={[
                  { value: AUTO_ACCOUNT_ID, label: t("auto.option") },
                  ...data.accounts
                    .filter((account) => account.usable || account.id === data.defaultAccountId)
                    .map((account) => ({
                      value: account.id,
                      label: displayLabel(account.label, t, account.kind),
                    })),
                ]}
                onValueChange={(accountId) => {
                  void setDefault({ accountId: accountId as DefaultAccountId })
                    .then(accept)
                    .catch((reason: unknown) => toast.error(errorMessage(reason)));
                }}
              />
            </ConsoleSettingsRow>
            <ConsoleSettingsRow visual={visual} label={t("settings.fallback")}>
              <ConsoleSwitch
                visual={visual}
                label={t("settings.fallback")}
                value={data.fallback.enabled}
                onValueChange={(enabled) => {
                  void setFallback({ enabled })
                    .then(accept)
                    .catch((reason: unknown) => toast.error(errorMessage(reason)));
                }}
              />
            </ConsoleSettingsRow>
            <ConsoleSettingsRow visual={visual} label={t("settings.retries")} disabled={!data.fallback.enabled}>
              <ConsoleSelect
                colors={canvas}
                modalColors={modalColors}
                title={t("settings.retries")}
                disabled={!data.fallback.enabled}
                value={String(data.fallback.retries)}
                options={[0, 1, 2, 3].map((count) => ({
                  value: String(count),
                  label: count === 0 ? t("settings.retryNone") : t("settings.retryCount", { count }),
                }))}
                onValueChange={(value) => {
                  void setFallback({ retries: Number(value) })
                    .then(accept)
                    .catch((reason: unknown) => toast.error(errorMessage(reason)));
                }}
              />
            </ConsoleSettingsRow>
            <ConsoleSettingsRow
              visual={visual}
              label={t("settings.strategy")}
              disabled={!data.fallback.enabled && data.defaultAccountId !== AUTO_ACCOUNT_ID}
            >
              <ConsoleSelect<FallbackStrategy>
                colors={canvas}
                modalColors={modalColors}
                title={t("settings.strategy")}
                disabled={!data.fallback.enabled && data.defaultAccountId !== AUTO_ACCOUNT_ID}
                value={data.fallback.strategy}
                options={[
                  { value: "order", label: t("settings.strategyOrder") },
                  { value: "quota", label: t("settings.strategyQuota") },
                  { value: "reset", label: t("settings.strategyReset") },
                ]}
                onValueChange={(strategy) => {
                  void setFallback({ strategy })
                    .then(accept)
                    .catch((reason: unknown) => toast.error(errorMessage(reason)));
                }}
              />
            </ConsoleSettingsRow>
            <ConsoleSettingsRow
              visual={visual}
              label={t("settings.preemptive")}
              hint={t("settings.preemptiveHint")}
              disabled={!data.fallback.enabled}
            >
              <ConsoleSelect
                colors={canvas}
                modalColors={modalColors}
                title={t("settings.preemptive")}
                disabled={!data.fallback.enabled}
                value={String(data.fallback.preemptiveThreshold)}
                options={[
                  { value: "0", label: t("settings.preemptiveOff") },
                  { value: "0.05", label: t("settings.preemptivePct", { pct: 5 }) },
                  { value: "0.1", label: t("settings.preemptivePct", { pct: 10 }) },
                  { value: "0.15", label: t("settings.preemptivePct", { pct: 15 }) },
                  { value: "0.2", label: t("settings.preemptivePct", { pct: 20 }) },
                ]}
                onValueChange={(value) => {
                  void setFallback({ preemptiveThreshold: Number(value) })
                    .then(accept)
                    .catch((reason: unknown) => toast.error(errorMessage(reason)));
                }}
              />
            </ConsoleSettingsRow>
            <ConsoleSettingsRow
              visual={visual}
              label={t("settings.backgroundRefresh")}
              hint={t("settings.backgroundRefreshHint")}
            >
              <ConsoleSelect<BackgroundRefreshMode>
                colors={canvas}
                modalColors={modalColors}
                title={t("settings.backgroundRefresh")}
                value={data.backgroundRefresh}
                options={[
                  { value: "all", label: t("settings.backgroundRefreshAll") },
                  { value: "active", label: t("settings.backgroundRefreshActive") },
                  { value: "manual", label: t("settings.backgroundRefreshManual") },
                ]}
                onValueChange={(mode) => {
                  void setBackgroundRefresh({ mode })
                    .then(accept)
                    .catch((reason: unknown) => toast.error(errorMessage(reason)));
                }}
              />
            </ConsoleSettingsRow>
            <ConsoleSettingsRow
              visual={visual}
              label={t("workspaceDefaults.row")}
              hint={
                Object.keys(data.workspaceDefaults ?? {}).length > 0
                  ? t("workspaceDefaults.configured", {
                      count: Object.keys(data.workspaceDefaults ?? {}).length,
                    })
                  : t("workspaceDefaults.noneConfigured")
              }
            >
              <Button
                colors={canvas}
                size="sm"
                variant="secondary"
                icon="FolderCog"
                label={t("workspaceDefaults.manage")}
                onPress={onOpenWorkspaceDefaults}
              />
            </ConsoleSettingsRow>
            <ConsoleSettingsRow visual={visual} label={t("routing.previewRow")} hint={t("routing.previewRowHint")}>
              <Button
                colors={canvas}
                size="sm"
                variant="secondary"
                icon="GitBranch"
                label={t("routing.previewButton")}
                onPress={onOpenRoutingPreview}
              />
            </ConsoleSettingsRow>
          </ConsoleSettingsCard>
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

      {/* 1.5 Auto-Compact (complete settings parity with paseo-agy-auto-compact) */}
      <AutoCompactSettingsSection visual={visual} modalColors={modalColors} />

      {/* 2. Telemetry units, pricing & data source */}
      <View style={{ gap: space.md }}>
        <ConsoleSectionHeader visual={visual} title="统计口径与数据源" />
        {settings.status === "error" || settings.status === "invalid" ? (
          <Callout
            colors={canvas}
            tone="danger"
            icon="CircleAlert"
            title={`统计设置异常：${settings.error}`}
            action={
              settings.status === "invalid" ? (
                <Button
                  colors={canvas}
                  size="sm"
                  label="恢复默认"
                  disabled={settings.saving}
                  onPress={() => void settings.reset()}
                />
              ) : undefined
            }
          />
        ) : null}
        <ConsoleSettingsCard visual={visual}>
          <ConsoleSettingsRow
            visual={visual}
            first
            label="显示货币"
            hint="所有 API 参考费用与缓存节省金额按对应汇率换算显示（仅作估算参考）。"
            disabled={telemetryDisabled}
          >
            <ConsoleSelect
              colors={canvas}
              modalColors={modalColors}
              title="显示货币"
              disabled={telemetryDisabled}
              value={vals.currency}
              options={currencyOptions}
              onValueChange={(currency) => void saveTelemetryPatch({ currency })}
            />
          </ConsoleSettingsRow>
          <ConsoleSettingsRow
            visual={visual}
            label="Token 计数单位"
            hint="选择 K/M/B 英文简写，或 万/亿 中文简写。"
            disabled={telemetryDisabled}
          >
            <ConsoleSelect
              colors={canvas}
              modalColors={modalColors}
              title="Token 计数单位"
              disabled={telemetryDisabled}
              value={vals.tokenUnit}
              options={[
                { value: "kmb", label: "K / M / B (1.3M)" },
                { value: "wan", label: "万 / 亿 (130万)" },
              ]}
              onValueChange={(tokenUnit) => void saveTelemetryPatch({ tokenUnit })}
            />
          </ConsoleSettingsRow>
          <ConsoleSettingsRow
            visual={visual}
            label="计费口径"
            hint="按请求时间匹配标准/限时价，或全程按官方标准 API 单价核算。"
            disabled={telemetryDisabled}
          >
            <ConsoleSelect
              colors={canvas}
              modalColors={modalColors}
              title="计费口径"
              disabled={telemetryDisabled}
              value={vals.pricingMode}
              options={[
                { value: "promo", label: "按时间匹配标准/限时价" },
                { value: "standard", label: "始终按官方标准单价" },
              ]}
              onValueChange={(pricingMode) => void saveTelemetryPatch({ pricingMode })}
            />
          </ConsoleSettingsRow>
          <ConsoleSettingsRow
            visual={visual}
            label="合并统计 Desktop App 日志"
            hint="同时读取 ~/.gemini/antigravity 与 ~/.gemini/antigravity-cli，并自动按会话去重。"
            disabled={telemetryDisabled}
          >
            <ConsoleSwitch
              visual={visual}
              label="合并统计 Desktop App 日志"
              value={vals.includeDesktopApp}
              disabled={telemetryDisabled}
              onValueChange={(includeDesktopApp) => void saveTelemetryPatch({ includeDesktopApp })}
            />
          </ConsoleSettingsRow>
          <ConsoleSettingsRow
            visual={visual}
            label="数据库读取模式"
            hint="纯只读 / WAL 临时快照，绝不向 Antigravity 目录写入任何 sidecar 文件。"
          >
            <Text style={{ ...font.caption, fontWeight: "600", color: canvas.statusSuccess }}>
              WAL-Safe 只读
            </Text>
          </ConsoleSettingsRow>
        </ConsoleSettingsCard>
      </View>

      {/* 3. Pills, sidebar & UI visibility */}
      <View style={{ gap: space.md }}>
        <ConsoleSectionHeader visual={visual} title="胶囊与界面显示" />
        <ConsoleSettingsCard visual={visual}>
          <ConsoleSettingsRow
            visual={visual}
            first
            label="显示「会话统计 / 速度」胶囊"
            hint="为所有 Provider（AGY / OMP / Pi / Devin / Codex / Claude 等）显示速度或 Token 胶囊，点击弹出会话统计 HUD。"
            disabled={telemetryDisabled}
          >
            <ConsoleSwitch
              visual={visual}
              label="显示会话统计胶囊"
              value={vals.showSpeedPill}
              disabled={telemetryDisabled}
              onValueChange={(showSpeedPill) => void saveTelemetryPatch({ showSpeedPill })}
            />
          </ConsoleSettingsRow>
          <ConsoleSettingsRow
            visual={visual}
            label="会话统计入口位置"
            hint="默认放在输入框底部工具栏（如 179/s · 异族），也可切回工作区顶部标题栏。"
            disabled={telemetryDisabled || !vals.showSpeedPill}
          >
            <ConsoleSelect
              colors={canvas}
              modalColors={modalColors}
              title="会话统计入口位置"
              disabled={telemetryDisabled || !vals.showSpeedPill}
              value={vals.speedPillPlacement}
              options={[
                { value: "composer", label: "输入框底部工具栏（默认）" },
                { value: "header", label: "工作区顶部标题栏" },
              ]}
              onValueChange={(speedPillPlacement) => void saveTelemetryPatch({ speedPillPlacement })}
            />
          </ConsoleSettingsRow>
          <ConsoleSettingsRow
            visual={visual}
            label="显示独立「上下文占比」统计胶囊"
            hint="控制台已内置上下文胶囊，通常可保持关闭以避免重复显示。"
            disabled={telemetryDisabled}
          >
            <ConsoleSwitch
              visual={visual}
              label="显示独立上下文占比胶囊"
              value={vals.showContextPill}
              disabled={telemetryDisabled}
              onValueChange={(showContextPill) => void saveTelemetryPatch({ showContextPill })}
            />
          </ConsoleSettingsRow>
          {data && !externalConsoleActive ? (
            <>
              <ConsoleSettingsRow
                visual={visual}
                label={t("settings.showSystemCard")}
                hint={
                  !data.systemHidden && !data.canHideSystem
                    ? t("settings.showSystemCardDisabledHint")
                    : t("settings.showSystemCardHint")
                }
                disabled={!data.systemHidden && !data.canHideSystem}
              >
                <ConsoleSwitch
                  visual={visual}
                  label={t("settings.showSystemCard")}
                  value={!data.systemHidden}
                  disabled={hidingSystem || (!data.systemHidden && !data.canHideSystem)}
                  onValueChange={(shown) => {
                    if (shown) onShowSystem();
                    else onHideSystem();
                  }}
                />
              </ConsoleSettingsRow>
              <ConsoleSettingsRow
                visual={visual}
                label={t("settings.showAccountPill")}
                hint={t("settings.showAccountPillHint")}
              >
                <ConsoleSwitch
                  visual={visual}
                  label={t("settings.showAccountPill")}
                  value={!data.hiddenUi.account}
                  onValueChange={(shown) => updateHiddenUi({ account: !shown })}
                />
              </ConsoleSettingsRow>
              <ConsoleSettingsRow
                visual={visual}
                label={t("settings.showContextPill")}
                hint={t("settings.showContextPillHint")}
              >
                <ConsoleSwitch
                  visual={visual}
                  label={t("settings.showContextPill")}
                  value={!data.hiddenUi.context}
                  onValueChange={(shown) => updateHiddenUi({ context: !shown })}
                />
              </ConsoleSettingsRow>
              <ConsoleSettingsRow
                visual={visual}
                label={t("settings.showNativeContext")}
                hint={t("settings.showNativeContextHint")}
              >
                <ConsoleSwitch
                  visual={visual}
                  label={t("settings.showNativeContext")}
                  value={!data.hiddenUi.nativeContext}
                  onValueChange={(shown) => updateHiddenUi({ nativeContext: !shown })}
                />
              </ConsoleSettingsRow>
              <ConsoleSettingsRow
                visual={visual}
                label={t("settings.showSidebarUsage")}
                hint={t("settings.showSidebarUsageHint")}
              >
                <ConsoleSwitch
                  visual={visual}
                  label={t("settings.showSidebarUsage")}
                  value={!data.hiddenUi.sidebarUsage}
                  onValueChange={(shown) => updateHiddenUi({ sidebarUsage: !shown })}
                />
              </ConsoleSettingsRow>
            </>
          ) : null}
        </ConsoleSettingsCard>
      </View>

      {/* 4. Theme & Runtime */}
      {data ? (
        <View style={{ gap: space.md }}>
          <ConsoleSectionHeader visual={visual} title="外观与运行环境" />
          <ConsoleSettingsCard visual={visual}>
            <ConsoleSettingsRow visual={visual} first label={t("console.theme")} hint={t("console.themeHint")}>
              <ConsoleSelect<ConsoleThemeId>
                colors={canvas}
                modalColors={modalColors}
                title={t("console.theme")}
                value={visual.id}
                options={CONSOLE_THEME_IDS.map((id) => ({
                  value: id,
                  label: t(`console.themes.${id}.name`),
                  description: t(`console.themes.${id}.description`),
                }))}
                onValueChange={onChangeTheme}
              />
            </ConsoleSettingsRow>
            <ConsoleSettingsRow visual={visual} label={t("overview.cli")} hint={data.agyPath ?? undefined}>
              <Text style={{ ...font.small, fontFamily: mono, color: data.agyPath ? canvas.foreground : canvas.statusWarning }}>
                {data.agyPath ? t("overview.cliValue", { version: data.agyVersion ?? "?" }) : t("overview.cliMissing")}
              </Text>
            </ConsoleSettingsRow>
          </ConsoleSettingsCard>
        </View>
      ) : null}
    </View>
  );
}

/**
 * Standalone Settings surface registered once under Paseo Settings -> Plugins -> Antigravity 控制台.
 */
export function UnifiedSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const { colors } = theme;
  const { t } = useTranslation(messages);
  const toast = useToast();
  const { data, error, accept, refetch } = useAccounts();
  const saveConsoleTheme = useRpc(setConsoleThemeRpc);
  const setSystemHidden = useRpc(setSystemHiddenRpc);
  const removalPreview = useRpc(accountRemovalPreviewRpc);

  const [optimisticTheme, setOptimisticTheme] = useState<ConsoleThemeId | null>(null);
  const themeRequest = useRef(0);
  const [hidingSystem, setHidingSystem] = useState(false);
  const hidingSystemRef = useRef(false);
  const [dialog, setDialog] = useState<
    | null
    | { kind: "workspaceDefaults" }
    | { kind: "routingPreview" }
    | { kind: "hideSystem"; preview: AccountRemovalPreview }
  >(null);

  const visual = resolveConsoleTheme(optimisticTheme ?? data?.consoleTheme ?? DEFAULT_CONSOLE_THEME, colors);
  const canvas = visual.colors;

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

  const handleHideSystem = useCallback(async () => {
    if (hidingSystemRef.current) return;
    hidingSystemRef.current = true;
    setHidingSystem(true);
    try {
      const preview = await removalPreview({ accountId: SYSTEM_ACCOUNT_ID });
      if (preview.activeAgents.length === 0 && preview.pendingInboundAgents.length === 0) {
        accept(await setSystemHidden({ hidden: true }));
      } else {
        setDialog({ kind: "hideSystem", preview });
      }
    } catch (reason) {
      toast.error(errorMessage(reason));
    } finally {
      hidingSystemRef.current = false;
      setHidingSystem(false);
    }
  }, [removalPreview, setSystemHidden, accept, toast]);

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

  return (
    <View style={{ flex: 1, backgroundColor: canvas.surface0 }}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        indicatorStyle={visual.isDark ? "white" : "black"}
        contentContainerStyle={{
          padding: layout.compact ? space.lg : space.xxl,
          alignItems: "center",
        }}
      >
        <View style={{ width: "100%", maxWidth: 880, gap: space.lg }}>
          {error ? (
            <Callout
              colors={canvas}
              tone="danger"
              icon="CircleAlert"
              title={error.message}
              action={<Button colors={canvas} size="sm" label={t("retry")} onPress={() => void refetch()} />}
            />
          ) : null}
          {!data && !error ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.md }}>
              <ActivityIndicator size="small" color={canvas.accent} />
              <Muted colors={canvas}>{t("loading")}</Muted>
            </View>
          ) : null}

          <UnifiedSettingsContent
            visual={visual}
            modalColors={colors}
            data={data}
            accept={accept}
            hidingSystem={hidingSystem}
            onHideSystem={() => void handleHideSystem()}
            onShowSystem={handleShowSystem}
            onOpenWorkspaceDefaults={() => setDialog({ kind: "workspaceDefaults" })}
            onOpenRoutingPreview={() => setDialog({ kind: "routingPreview" })}
            onChangeTheme={changeTheme}
          />
        </View>
      </ScrollView>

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
