import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  AGY_CONTEXT_WINDOW_TOKENS,
  COOLDOWN_OPTIONS,
  DEFAULT_RESUME_PROMPT,
  DEFAULT_THRESHOLD_TOKENS,
  KNOWN_AGY_MODEL_PRESETS,
  MAX_THRESHOLD_TOKENS,
  MINIMAL_RESUME_PROMPT,
  MIN_THRESHOLD_TOKENS,
  THRESHOLD_PRESETS,
  canonicalModelRuleKey,
  formatTokensCompact,
  normalizeModelKey,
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
  const [modelKeyDraft, setModelKeyDraft] = useState("");
  const [modelThresholdDraft, setModelThresholdDraft] = useState("384k");
  const [modelRuleError, setModelRuleError] = useState<string | null>(null);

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

  const handleSaveModelRule = useCallback(async () => {
    const key = normalizeModelKey(modelKeyDraft);
    if (!key) {
      setModelRuleError("请输入或点选模型 ID（例如 claude-opus-5-5、gemini-4-neon）");
      return;
    }
    const parsed = parseThresholdInput(modelThresholdDraft);
    if ("errorCode" in parsed) {
      setModelRuleError(
        parsed.errorCode === "empty"
          ? "请输入该模型的上下文阈值，例如 256k 或 512k"
          : parsed.errorCode === "invalid_format"
            ? "格式无效，请输入数字或带 k/m 后缀"
            : `阈值需在 ${formatTokensCompact(MIN_THRESHOLD_TOKENS)} – ${formatTokensCompact(MAX_THRESHOLD_TOKENS)} 之间`,
      );
      return;
    }
    setModelRuleError(null);
    const nextRules = {
      ...(acConfig?.modelThresholds ?? {}),
      [key]: parsed.tokens,
    };
    const ok = await savePatch(
      { modelThresholds: nextRules },
      `已为 ${key} 设置专属阈值 ${formatTokensCompact(parsed.tokens)}`,
    );
    if (ok) {
      setModelKeyDraft("");
    }
  }, [acConfig?.modelThresholds, modelKeyDraft, modelThresholdDraft, savePatch]);

  const handleRemoveModelRule = useCallback(
    async (key: string) => {
      const nextRules = { ...(acConfig?.modelThresholds ?? {}) };
      delete nextRules[key];
      await savePatch({ modelThresholds: nextRules }, `已移除 ${key} 的专属阈值`);
    },
    [acConfig?.modelThresholds, savePatch],
  );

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
      ? "请输入上下文阈值，例如 384k 或 384000"
      : thresholdErrorCode === "invalid_format"
        ? "格式无效，请输入数字或带 k/m 后缀，例如 384k、384000"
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
            <Text style={{ fontSize: 11, color: canvas.foregroundMuted, ...tabular }}>384K 推荐阈值</Text>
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
          hint="支持填精确数字或简写，如 272000、384k、512K（范围 50K – 1M）。"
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
                placeholder="例如 384000 或 384k"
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

      {/* 2.5 Per-Model Context Thresholds (OMP-style) */}
      <ConsoleSettingsCard visual={visual}>
        <StackedRow
          visual={visual}
          first
          label="按模型单独设置上下文上限"
          hint="类似 OMP 的单模型上下文配置；支持完整模型 ID 或子串匹配（最长匹配优先，自动忽略 antigravity/ 前缀），未匹配的模型沿用上方全局默认阈值。"
          error={modelRuleError}
        >
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {KNOWN_AGY_MODEL_PRESETS.map((preset) => {
              const ruleKey = canonicalModelRuleKey(preset.key);
              const configured = acConfig.modelThresholds?.[ruleKey];
              const active = normalizeModelKey(modelKeyDraft) === ruleKey;
              return (
                <Pressable
                  key={preset.key}
                  accessibilityRole="button"
                  disabled={saving}
                  onPress={() => {
                    setModelKeyDraft(ruleKey);
                    setModelThresholdDraft(
                      configured ? formatTokensCompact(configured).toLowerCase() : String(acConfig.thresholdTokens),
                    );
                    if (modelRuleError) setModelRuleError(null);
                  }}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: radius.md,
                    borderWidth: 1,
                    borderColor: active || configured ? canvas.accent : canvas.border,
                    backgroundColor: active
                      ? tint(canvas.accent, 0.2)
                      : configured
                        ? tint(canvas.accent, 0.1)
                        : canvas.surface2,
                  }}
                >
                  <Text
                    style={{
                      ...font.caption,
                      fontWeight: active || configured ? "600" : "500",
                      color: active || configured ? canvas.accent : canvas.foreground,
                      ...tabular,
                    }}
                  >
                    {configured ? `${preset.label} · ${formatTokensCompact(configured)}` : preset.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, paddingTop: 2 }}>
            <View style={{ flex: 2, minWidth: 180 }}>
              <TextInput
                accessibilityLabel="模型 ID 或关键词"
                value={modelKeyDraft}
                editable={!saving}
                onChangeText={(text) => {
                  setModelKeyDraft(text);
                  if (modelRuleError) setModelRuleError(null);
                }}
                placeholder="模型 ID，如 claude-opus-5-5、gemini-4-neon"
                placeholderTextColor={tint(canvas.foregroundMuted, 0.7)}
                style={inputStyle}
              />
            </View>
            <View style={{ flex: 1, minWidth: 110 }}>
              <TextInput
                accessibilityLabel="该模型的上下文阈值"
                value={modelThresholdDraft}
                editable={!saving}
                onChangeText={(text) => {
                  setModelThresholdDraft(text);
                  if (modelRuleError) setModelRuleError(null);
                }}
                onSubmitEditing={() => void handleSaveModelRule()}
                placeholder="例如 256k / 512k"
                placeholderTextColor={tint(canvas.foregroundMuted, 0.7)}
                style={inputStyle}
              />
            </View>
            <Button
              colors={canvas}
              size="md"
              variant="primary"
              label="保存模型规则"
              disabled={saving}
              onPress={() => void handleSaveModelRule()}
            />
          </View>

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {[200_000, 272_000, 384_000, 512_000, 640_000].map((tokens) => (
              <Pressable
                key={tokens}
                accessibilityRole="button"
                disabled={saving}
                onPress={() => {
                  setModelThresholdDraft(String(tokens));
                  if (modelRuleError) setModelRuleError(null);
                }}
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  borderRadius: radius.sm,
                  borderWidth: 1,
                  borderColor: canvas.border,
                  backgroundColor: canvas.surface2,
                }}
              >
                <Text style={{ fontSize: 11, color: canvas.foregroundMuted, ...tabular }}>
                  {formatTokensCompact(tokens)}
                </Text>
              </Pressable>
            ))}
          </View>

          {Object.keys(acConfig.modelThresholds ?? {}).length > 0 ? (
            <View style={{ gap: 6, paddingTop: 4 }}>
              {Object.entries(acConfig.modelThresholds ?? {}).map(([key, tokens]) => (
                <View
                  key={key}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: space.sm,
                    paddingHorizontal: space.md,
                    paddingVertical: 8,
                    borderRadius: radius.md,
                    borderWidth: 1,
                    borderColor: canvas.border,
                    backgroundColor: canvas.surface2,
                  }}
                >
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      setModelKeyDraft(key);
                      setModelThresholdDraft(String(tokens));
                    }}
                    style={{ flex: 1, minWidth: 0, gap: 2 }}
                  >
                    <Text numberOfLines={1} style={{ ...font.small, fontWeight: "600", color: canvas.foreground }}>
                      {key}
                    </Text>
                    <Text style={{ ...font.caption, color: canvas.foregroundMuted, ...tabular }}>
                      {`${formatTokensCompact(tokens)} · ${tokens.toLocaleString("en-US")} tokens`}
                    </Text>
                  </Pressable>
                  <Button
                    colors={canvas}
                    size="sm"
                    variant="secondary"
                    label="移除"
                    disabled={saving}
                    onPress={() => void handleRemoveModelRule(key)}
                  />
                </View>
              ))}
            </View>
          ) : (
            <Text style={{ ...font.caption, color: canvas.foregroundMuted }}>
              {`未配置模型专属上限，所有模型均使用全局默认 ${formatTokensCompact(acConfig.thresholdTokens)}。`}
            </Text>
          )}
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
          label="回合开始前超限先压缩"
          hint="发新消息开始本轮前，若历史上下文已超阈值（非 /compact 且不含新附图片），先暂停自动压缩再继续处理本条请求；需已挂载 PreInvocation Hook。"
          disabled={saving || !acConfig.enabled}
        >
          <ConsoleSwitch
            visual={visual}
            label="回合开始前超限先压缩"
            value={acConfig.turnStartCompact}
            disabled={saving || !acConfig.enabled}
            onValueChange={(turnStartCompact) =>
              void savePatch(
                { turnStartCompact },
                turnStartCompact ? "已开启回合开始前超限先压缩" : "已关闭回合开始前超限先压缩",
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
          hint="重置为 384K 全局阈值、清空单模型规则并恢复默认提示词与推荐策略。"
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
                  modelThresholds: {},
                  nativeAutoCompact: true,
                  turnStartCompact: true,
                  midTurnBrake: true,
                  endOfTurnCompact: true,
                  cooldownMs: 90_000,
                  resumePrompt: DEFAULT_RESUME_PROMPT,
                  endOfTurnPrompt: "",
                },
                "已恢复默认设置（384K）",
              ).then((ok) => {
                if (ok) {
                  setResumeDraft(null);
                  setEndDraft(null);
                  setModelKeyDraft("");
                  setModelRuleError(null);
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
              : `未检测到有效挂载（${acStatus.hooksFilePath}），回合前压缩与长任务中途刹车不会触发。`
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
