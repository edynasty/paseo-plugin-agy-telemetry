import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  AGY_CONTEXT_WINDOW_TOKENS,
  COOLDOWN_OPTIONS,
  DEFAULT_RESUME_PROMPT,
  DEFAULT_THRESHOLD_TOKENS,
  MAX_THRESHOLD_TOKENS,
  MINIMAL_RESUME_PROMPT,
  MIN_THRESHOLD_TOKENS,
  THRESHOLD_PRESETS,
  formatTokensCompact,
  parseThresholdInput,
  type AutoCompactConfigValues,
  type ThresholdParseErrorCode,
} from "../shared/auto-compact";
import { useAutoCompact } from "./auto-compact-query";
import type { ConsoleVisualTheme } from "./console/consoleThemes";
import { errorMessage } from "./console/messages";
import { font, radius, space, tabular, tint, type Colors } from "./console/theme";
import {
  Button,
  Callout,
  ConsoleSectionHeader,
  ConsoleSelect,
  ConsoleSettingsCard,
  ConsoleSettingsRow,
  ConsoleSwitch,
} from "./console/ui";

function formatLocalTime(ms: number | null): string {
  if (!ms) return "尚未触发";
  try {
    return new Date(ms).toLocaleString("zh-CN");
  } catch {
    return String(ms);
  }
}

function StackedRow({
  visual,
  first = false,
  label,
  hint,
  error,
  children,
}: {
  visual: ConsoleVisualTheme;
  first?: boolean;
  label: string;
  hint?: string;
  error?: string | null;
  children: React.ReactNode;
}) {
  const { colors } = visual;
  return (
    <View
      style={{
        paddingHorizontal: space.lg,
        paddingVertical: space.md,
        borderTopWidth: first ? 0 : 1,
        borderTopColor: colors.border,
        gap: space.sm,
      }}
    >
      <View style={{ gap: 2 }}>
        <Text style={{ ...font.body, fontWeight: "500", color: colors.foreground }}>{label}</Text>
        {hint ? (
          <Text selectable style={{ ...font.caption, color: colors.foregroundMuted }}>
            {hint}
          </Text>
        ) : null}
      </View>
      {children}
      {error ? (
        <Text style={{ ...font.caption, color: colors.statusDanger }}>{error}</Text>
      ) : null}
    </View>
  );
}

export function AutoCompactSettingsSection({
  visual,
  modalColors,
}: {
  visual: ConsoleVisualTheme;
  modalColors: Colors;
}) {
  const canvas = visual.colors;
  const toast = useToast();
  const autoCompact = useAutoCompact(true);

  const [saving, setSaving] = useState(false);
  const [installingHook, setInstallingHook] = useState(false);
  const [thresholdDraft, setThresholdDraft] = useState("");
  const [thresholdErrorCode, setThresholdErrorCode] = useState<ThresholdParseErrorCode | null>(null);
  const [resumeDraft, setResumeDraft] = useState<string | null>(null);
  const [endDraft, setEndDraft] = useState<string | null>(null);

  const acConfig = autoCompact.data?.config ?? null;
  const acStatus = autoCompact.data?.status ?? null;

  useEffect(() => {
    if (acConfig?.thresholdTokens !== undefined) {
      setThresholdDraft(String(acConfig.thresholdTokens));
      setThresholdErrorCode(null);
    }
  }, [acConfig?.thresholdTokens]);

  const savePatch = useCallback(
    async (patch: Partial<AutoCompactConfigValues>, successMessage?: string) => {
      if (saving) return false;
      setSaving(true);
      try {
        await autoCompact.save(patch);
        if (successMessage) {
          toast.show(successMessage, { variant: "success" });
        }
        return true;
      } catch (reason) {
        toast.error(errorMessage(reason));
        return false;
      } finally {
        setSaving(false);
      }
    },
    [autoCompact, saving, toast],
  );

  const handleApplyCustomThreshold = useCallback(async () => {
    const parsed = parseThresholdInput(thresholdDraft);
    if ("errorCode" in parsed) {
      setThresholdErrorCode(parsed.errorCode);
      return;
    }
    setThresholdErrorCode(null);
    await savePatch(
      { enabled: true, thresholdTokens: parsed.tokens },
      `上下文阈值已设为 ${formatTokensCompact(parsed.tokens)}（${parsed.tokens.toLocaleString("en-US")} tokens）`,
    );
  }, [savePatch, thresholdDraft]);

  const handleInstallHook = useCallback(async () => {
    if (installingHook) return;
    setInstallingHook(true);
    try {
      const res = await autoCompact.installHook();
      toast.show(res.message, { variant: res.hookInstalled ? "success" : "warning" });
    } catch (reason) {
      toast.error(errorMessage(reason));
    } finally {
      setInstallingHook(false);
    }
  }, [autoCompact, installingHook, toast]);

  if (!acConfig || !acStatus) {
    return null;
  }

  const pctOfWindow = (acConfig.thresholdTokens / AGY_CONTEXT_WINDOW_TOKENS) * 100;
  const resumeText = resumeDraft ?? acConfig.resumePrompt;
  const endText = endDraft ?? acConfig.endOfTurnPrompt;
  const nextResume = resumeText.trim() || DEFAULT_RESUME_PROMPT;
  const nextEnd = endText.trim();
  const promptDirty = nextResume !== acConfig.resumePrompt || nextEnd !== acConfig.endOfTurnPrompt;

  const thresholdError =
    thresholdErrorCode === "empty"
      ? "请输入上下文阈值，例如 250k 或 272000"
      : thresholdErrorCode === "invalid_format"
        ? "格式无效，请输入数字或带 k/m 后缀，例如 250k、272000"
        : thresholdErrorCode === "out_of_range"
          ? `阈值需在 ${formatTokensCompact(MIN_THRESHOLD_TOKENS)}（${MIN_THRESHOLD_TOKENS.toLocaleString("en-US")}）到 ${formatTokensCompact(MAX_THRESHOLD_TOKENS)}（${MAX_THRESHOLD_TOKENS.toLocaleString("en-US")}）之间`
          : null;

  const inputStyle = {
    ...font.body,
    color: canvas.foreground,
    backgroundColor: canvas.surface2,
    borderColor: canvas.border,
    borderWidth: 1,
    borderRadius: radius.md,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
  };

  return (
    <View style={{ gap: space.md }}>
      <ConsoleSectionHeader visual={visual} title="自动压缩（Auto-Compact）" />

      {!acStatus.ownership.isOwner ? (
        <Callout
          colors={canvas}
          tone="accent"
          icon="Info"
          title={`由独立插件 ${acStatus.ownership.ownerPluginId ?? "paseo-agy-auto-compact"} 执行中 · 配置实时共享`}
        >
          <Text style={{ ...font.caption, color: canvas.foregroundMuted }}>
            当前已自动避让 Hook 以避免重复触发压缩；移除独立插件后本插件将自动接管，所有配置保持不变。
          </Text>
        </Callout>
      ) : null}

      {/* 1. Summary card */}
      <ConsoleSettingsCard visual={visual}>
        <View style={{ paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.sm + 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.md }}>
            <View style={{ gap: 2, flexShrink: 1 }}>
              <Text style={{ ...font.caption, fontWeight: "600", color: canvas.foregroundMuted }}>
                AGY 自动压缩上下文上限
              </Text>
              <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm, flexWrap: "wrap" }}>
                <Text
                  style={{
                    fontSize: 26,
                    lineHeight: 30,
                    fontWeight: "700",
                    color: canvas.foreground,
                    ...tabular,
                  }}
                >
                  {acConfig.enabled ? formatTokensCompact(acConfig.thresholdTokens) : "已暂停"}
                </Text>
                <Text style={{ ...font.caption, color: canvas.foregroundMuted, ...tabular }}>
                  {`${acConfig.thresholdTokens.toLocaleString("en-US")} / 1,048,576 tokens（${pctOfWindow.toFixed(1)}%）`}
                </Text>
              </View>
            </View>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 10,
                paddingVertical: 4,
                borderRadius: radius.pill,
                backgroundColor: canvas.surface2,
                borderWidth: 1,
                borderColor: acConfig.enabled ? canvas.statusSuccess : canvas.border,
              }}
            >
              <View
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: 999,
                  backgroundColor: acConfig.enabled ? canvas.statusSuccess : canvas.foregroundMuted,
                }}
              />
              <Text style={{ ...font.caption, fontWeight: "600", color: canvas.foreground }}>
                {acConfig.enabled ? "运行中" : "已关闭"}
              </Text>
            </View>
          </View>

          <View
            style={{
              height: 7,
              borderRadius: 999,
              backgroundColor: canvas.surface2,
              overflow: "hidden",
            }}
          >
            <View
              style={{
                height: "100%",
                width: `${Math.max(4, Math.min(100, pctOfWindow))}%`,
                borderRadius: 999,
                backgroundColor: acConfig.enabled ? canvas.accent : canvas.foregroundMuted,
              }}
            />
          </View>
          <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
            <Text style={{ fontSize: 11, color: canvas.foregroundMuted, ...tabular }}>50K</Text>
            <Text style={{ fontSize: 11, color: canvas.foregroundMuted, ...tabular }}>272K 推荐阈值</Text>
            <Text style={{ fontSize: 11, color: canvas.foregroundMuted, ...tabular }}>1M 窗口上限</Text>
          </View>
        </View>
      </ConsoleSettingsCard>

      {/* 2. Threshold & Presets */}
      <ConsoleSettingsCard visual={visual}>
        <ConsoleSettingsRow
          visual={visual}
          first
          label="启用自动压缩"
          hint="达到阈值自动触发 AGY 原生 /compact，关闭后仅使用 AGY 默认行为。"
          disabled={saving}
        >
          <ConsoleSwitch
            visual={visual}
            label="启用自动压缩"
            value={acConfig.enabled}
            disabled={saving}
            onValueChange={(enabled) =>
              void savePatch(
                { enabled },
                enabled
                  ? `已开启 AGY 自动压缩（${formatTokensCompact(acConfig.thresholdTokens)}）`
                  : "已暂停 AGY 自动压缩",
              )
            }
          />
        </ConsoleSettingsRow>

        <StackedRow
          visual={visual}
          label="快捷档位"
          hint="点选即刻生效，同步更新 Paseo 插件与 AGY 中途刹车 Hook。"
        >
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
            {THRESHOLD_PRESETS.map((preset) => {
              const selected = acConfig.enabled && acConfig.thresholdTokens === preset.tokens;
              return (
                <Pressable
                  key={preset.id}
                  accessibilityRole="button"
                  disabled={saving}
                  onPress={() =>
                    void savePatch(
                      { enabled: true, thresholdTokens: preset.tokens },
                      `上下文阈值已切换为 ${preset.shortLabel}`,
                    )
                  }
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 6,
                    borderRadius: radius.md,
                    borderWidth: 1,
                    borderColor: selected ? canvas.accent : canvas.border,
                    backgroundColor: selected ? tint(canvas.accent, 0.16) : canvas.surface2,
                    opacity: saving ? 0.5 : 1,
                  }}
                >
                  <Text
                    style={{
                      ...font.small,
                      fontWeight: "600",
                      color: selected ? canvas.accent : canvas.foreground,
                      ...tabular,
                    }}
                  >
                    {preset.recommended ? `${preset.shortLabel}（推荐）` : preset.shortLabel}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </StackedRow>

        <StackedRow
          visual={visual}
          label="自定义阈值（tokens）"
          hint="支持填精确数字或简写，如 240000、250k、272K（范围 50K – 1M）。"
          error={thresholdError}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <TextInput
                accessibilityLabel="自定义上下文阈值"
                value={thresholdDraft}
                editable={!saving}
                onChangeText={(text) => {
                  setThresholdDraft(text);
                  if (thresholdErrorCode) setThresholdErrorCode(null);
                }}
                onSubmitEditing={() => void handleApplyCustomThreshold()}
                placeholder="例如 272000 或 250k"
                placeholderTextColor={tint(canvas.foregroundMuted, 0.7)}
                style={inputStyle}
              />
            </View>
            <Button
              colors={canvas}
              size="md"
              variant="primary"
              label="应用阈值"
              disabled={saving}
              onPress={() => void handleApplyCustomThreshold()}
            />
          </View>
        </StackedRow>
      </ConsoleSettingsCard>

      {/* 3. Trigger Strategies */}
      <ConsoleSettingsCard visual={visual}>
        <ConsoleSettingsRow
          visual={visual}
          first
          label="原生无缝自动压缩（AGY >= 1.5.32）"
          hint="启动或恢复 AGY 会话时注入 AGY_CLI_AUTO_COMPACT_OVERRIDE，由 AGY 原生中途无缝压缩且不打断回合。"
          disabled={saving || !acConfig.enabled}
        >
          <ConsoleSwitch
            visual={visual}
            label="原生无缝自动压缩"
            value={acConfig.nativeAutoCompact}
            disabled={saving || !acConfig.enabled}
            onValueChange={(nativeAutoCompact) =>
              void savePatch(
                { nativeAutoCompact },
                nativeAutoCompact ? "已开启原生无缝自动压缩" : "已关闭原生无缝自动压缩",
              )
            }
          />
        </ConsoleSettingsRow>

        <ConsoleSettingsRow
          visual={visual}
          label="长任务中途刹车压缩并自动续跑"
          hint="多步工具调用中途超过阈值时，在步骤间隙安全暂停、压缩并自动接着完成剩余任务。"
          disabled={saving || !acConfig.enabled}
        >
          <ConsoleSwitch
            visual={visual}
            label="长任务中途刹车压缩"
            value={acConfig.midTurnBrake}
            disabled={saving || !acConfig.enabled}
            onValueChange={(midTurnBrake) =>
              void savePatch(
                { midTurnBrake },
                midTurnBrake ? "已开启中途刹车压缩" : "已关闭中途刹车压缩",
              )
            }
          />
        </ConsoleSettingsRow>

        <ConsoleSettingsRow
          visual={visual}
          label="单轮结束兜底压缩"
          hint="回合完成时如果上下文已超阈值，自动发送 /compact 为下一轮腾出空间。"
          disabled={saving || !acConfig.enabled}
        >
          <ConsoleSwitch
            visual={visual}
            label="单轮结束兜底压缩"
            value={acConfig.endOfTurnCompact}
            disabled={saving || !acConfig.enabled}
            onValueChange={(endOfTurnCompact) =>
              void savePatch(
                { endOfTurnCompact },
                endOfTurnCompact ? "已开启回合末兜底压缩" : "已关闭回合末兜底压缩",
              )
            }
          />
        </ConsoleSettingsRow>

        <ConsoleSettingsRow
          visual={visual}
          label="防连环压缩冷却时间"
          hint="同一会话刚触发过自动压缩后，在此时间内不会重复触发。"
          disabled={saving}
        >
          <ConsoleSelect
            colors={canvas}
            modalColors={modalColors}
            title="防连环压缩冷却时间"
            disabled={saving}
            value={String(acConfig.cooldownMs)}
            options={COOLDOWN_OPTIONS.map((opt) => ({
              value: String(opt.ms),
              label: opt.label,
            }))}
            onValueChange={(value) => {
              const ms = Number(value);
              if (Number.isFinite(ms)) {
                void savePatch({ cooldownMs: ms }, "冷却时间已更新");
              }
            }}
          />
        </ConsoleSettingsRow>
      </ConsoleSettingsCard>

      {/* 4. Custom Prompts & Reset */}
      <ConsoleSettingsCard visual={visual}>
        <StackedRow
          visual={visual}
          first
          label="自定义压缩提示词"
          hint="长任务中途触发自动压缩时发送；可直接以 /compact 开头，或只写正文（系统会自动补全且不重复）。"
        >
          <TextInput
            accessibilityLabel="中途压缩并续跑的提示词"
            multiline
            numberOfLines={4}
            editable={!saving}
            value={resumeText}
            onChangeText={setResumeDraft}
            placeholder={DEFAULT_RESUME_PROMPT}
            placeholderTextColor={tint(canvas.foregroundMuted, 0.7)}
            style={{
              ...inputStyle,
              minHeight: 104,
              lineHeight: 19,
              textAlignVertical: "top",
            }}
          />
        </StackedRow>

        <StackedRow
          visual={visual}
          label="单轮结束附加压缩提示词（可选）"
          hint="回合正常结束超限时发送；留空则仅发送纯 /compact（避免触发多余续跑）。"
        >
          <TextInput
            accessibilityLabel="回合结束时的压缩提示词"
            multiline
            numberOfLines={2}
            editable={!saving}
            value={endText}
            onChangeText={setEndDraft}
            placeholder="留空则发送纯 /compact"
            placeholderTextColor={tint(canvas.foregroundMuted, 0.7)}
            style={{
              ...inputStyle,
              minHeight: 64,
              lineHeight: 19,
              textAlignVertical: "top",
            }}
          />
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space.sm, paddingTop: 4 }}>
            <Button
              colors={canvas}
              size="sm"
              variant="secondary"
              label="填入极简续跑"
              disabled={saving || resumeText === MINIMAL_RESUME_PROMPT}
              onPress={() => setResumeDraft(MINIMAL_RESUME_PROMPT)}
            />
            <Button
              colors={canvas}
              size="sm"
              variant="secondary"
              label="填入默认提示词"
              disabled={saving || resumeText === DEFAULT_RESUME_PROMPT}
              onPress={() => setResumeDraft(DEFAULT_RESUME_PROMPT)}
            />
            <Button
              colors={canvas}
              size="sm"
              variant="primary"
              label="保存提示词"
              disabled={saving || !promptDirty}
              onPress={() => {
                void savePatch(
                  { resumePrompt: nextResume, endOfTurnPrompt: nextEnd },
                  "压缩提示词已保存",
                ).then((ok) => {
                  if (ok) {
                    setResumeDraft(null);
                    setEndDraft(null);
                  }
                });
              }}
            />
          </View>
        </StackedRow>

        <ConsoleSettingsRow
          visual={visual}
          label="恢复全部默认设置"
          hint="重置为 272K 阈值、默认压缩提示词与全部推荐策略。"
        >
          <Button
            colors={canvas}
            size="sm"
            variant="secondary"
            label="恢复默认"
            disabled={saving}
            onPress={() => {
              void savePatch(
                {
                  enabled: true,
                  thresholdTokens: DEFAULT_THRESHOLD_TOKENS,
                  nativeAutoCompact: true,
                  midTurnBrake: true,
                  endOfTurnCompact: true,
                  cooldownMs: 90_000,
                  resumePrompt: DEFAULT_RESUME_PROMPT,
                  endOfTurnPrompt: "",
                },
                "已恢复默认设置（272K）",
              ).then((ok) => {
                if (ok) {
                  setResumeDraft(null);
                  setEndDraft(null);
                }
              });
            }}
          />
        </ConsoleSettingsRow>
      </ConsoleSettingsCard>

      {/* 5. Runtime Status & Hook */}
      <ConsoleSettingsCard visual={visual}>
        <ConsoleSettingsRow
          visual={visual}
          first
          label="原生自动压缩（AGY_CLI_AUTO_COMPACT_OVERRIDE）"
          hint="对新打开或恢复的 AGY >= 1.5.32 会话直接生效。"
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon
              name={
                acConfig.enabled && acConfig.nativeAutoCompact && acStatus.nativeOverrideSupported
                  ? "CheckCircle2"
                  : "Gauge"
              }
              size={14}
              color={
                acConfig.enabled && acConfig.nativeAutoCompact && acStatus.nativeOverrideSupported
                  ? canvas.statusSuccess
                  : canvas.foregroundMuted
              }
            />
            <Text style={{ ...font.small, color: canvas.foregroundMuted, ...tabular }}>
              {!acConfig.enabled || !acConfig.nativeAutoCompact
                ? "已关闭"
                : acStatus.nativeOverrideSupported && acStatus.agyVersion
                  ? `AGY ${acStatus.agyVersion} · 已就绪`
                  : acStatus.agyVersion
                    ? `AGY ${acStatus.agyVersion} · 需 >= 1.5.32`
                    : "未检测到版本（已注入）"}
            </Text>
          </View>
        </ConsoleSettingsRow>

        <ConsoleSettingsRow
          visual={visual}
          label="AGY PreInvocation Hook"
          hint={
            acStatus.hookInstalled
              ? acStatus.hooksFilePath
              : `未检测到挂载（${acStatus.hooksFilePath}），长任务中途刹车不会触发。`
          }
        >
          {acStatus.hookInstalled ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Icon name="CheckCircle2" size={14} color={canvas.statusSuccess} />
              <Text style={{ ...font.small, color: canvas.statusSuccess, fontWeight: "500" }}>已挂载</Text>
            </View>
          ) : (
            <Button
              colors={canvas}
              size="sm"
              variant="primary"
              label={installingHook ? "挂载中…" : "一键挂载"}
              loading={installingHook}
              disabled={installingHook}
              onPress={() => void handleInstallHook()}
            />
          )}
        </ConsoleSettingsRow>

        <ConsoleSettingsRow visual={visual} label="最近一次自动压缩">
          <Text style={{ ...font.small, color: canvas.foregroundMuted, ...tabular }}>
            {formatLocalTime(acStatus.lastCompactAt)}
          </Text>
        </ConsoleSettingsRow>

        <ConsoleSettingsRow
          visual={visual}
          label="Hook 同步配置"
          hint={acStatus.configFilePath}
        >
          <Text style={{ ...font.small, color: canvas.foregroundMuted, ...tabular }}>
            {formatTokensCompact(acStatus.activeThresholdTokens)}
          </Text>
        </ConsoleSettingsRow>
      </ConsoleSettingsCard>
    </View>
  );
}
