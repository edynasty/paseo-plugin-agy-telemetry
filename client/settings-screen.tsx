import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  Loading,
  ScrollView,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { Pressable, Text } from "react-native";
import { telemetrySettings, type TelemetrySettingsValues } from "../shared/contracts";
import { CURRENCY_META, SUPPORTED_CURRENCIES } from "../shared/format";
import { telemetryStore } from "./store";

export function TelemetrySettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(telemetrySettings);
  const toast = useToast();

  if (settings.status === "loading") {
    return <Loading />;
  }
  if (settings.status === "error" || settings.status === "invalid") {
    return (
      <ScrollView
        style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
        contentContainerStyle={{ padding: 20, gap: 12 }}
      >
        <Text style={{ color: theme.colors.statusDanger }}>加载设置失败：{settings.error}</Text>
        {settings.status === "invalid" && (
          <Pressable
            onPress={() => void settings.reset()}
            disabled={settings.saving}
            style={{
              alignSelf: "flex-start",
              paddingHorizontal: 12,
              paddingVertical: 7,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ fontSize: 13, fontWeight: "600", color: theme.colors.foreground }}>
              恢复默认设置
            </Text>
          </Pressable>
        )}
      </ScrollView>
    );
  }

  const vals = settings.values;

  async function savePatch(patch: Partial<TelemetrySettingsValues>) {
    if (settings.status !== "ready") return;
    const next = { ...settings.values, ...patch };
    const ok = await settings.save(next, settings.revision);
    if (ok) {
      telemetryStore.setSettings(next);
      toast.show("统计设置已保存", { variant: "success" });
    } else {
      toast.error("保存失败，请重试");
    }
  }

  const currencyOptions = SUPPORTED_CURRENCIES.map((code) => ({
    value: code,
    label: CURRENCY_META[code].label,
  }));

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: layout.compact ? 14 : 24, gap: 18, maxWidth: 820 }}
    >
      <SettingsSection title="计价与显示单位">
        <SettingsCard>
          <SettingsSelect
            label="显示货币"
            hint="所有 API 参考费用与缓存节省金额按对应汇率换算显示（仅作估算参考）。"
            value={vals.currency}
            options={currencyOptions}
            disabled={settings.saving}
            onValueChange={(currency) => void savePatch({ currency })}
          />
          <SettingsSelect
            label="Token 计数单位"
            hint="选择 K/M/B 英文简写，或 万/亿 中文简写。"
            value={vals.tokenUnit}
            options={[
              { value: "kmb", label: "K / M / B (例如 1.3M, 25B)" },
              { value: "wan", label: "万 / 亿 (例如 130万, 250亿)" },
            ]}
            disabled={settings.saving}
            onValueChange={(tokenUnit) => void savePatch({ tokenUnit })}
          />
          <SettingsSelect
            label="计费口径"
            hint="促销/按请求生效日切换标准 API 单价，或全程按标准单价核算。"
            value={vals.pricingMode}
            options={[
              { value: "promo", label: "按请求时间匹配标准/限时价 (默认)" },
              { value: "standard", label: "始终按官方标准 API 单价计算" },
            ]}
            disabled={settings.saving}
            onValueChange={(pricingMode) => void savePatch({ pricingMode })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="数据源与输入框胶囊">
        <SettingsCard>
          <SettingsSwitch
            label="合并统计 Antigravity Desktop 日志"
            hint="开启后同时读取 ~/.gemini/antigravity 与 ~/.gemini/antigravity-cli，并自动按会话去重。"
            value={vals.includeDesktopApp}
            disabled={settings.saving}
            onValueChange={(includeDesktopApp) => void savePatch({ includeDesktopApp })}
          />
          <SettingsSwitch
            label="显示「会话统计 / 速度」快捷入口"
            hint="为所有会话 Provider（AGY / OMP / Pi / Devin / Codex / OpenCode / Claude 等）显示生成速率、Token 或轮次胶囊，点击弹出完整会话统计弹窗。"
            value={vals.showSpeedPill}
            disabled={settings.saving}
            onValueChange={(showSpeedPill) => void savePatch({ showSpeedPill })}
          />
          <SettingsSelect
            label="会话统计入口位置"
            hint="默认放在输入框上方胶囊最右侧（如 271/s 或 48k），点击弹出会话统计 HUD 浮窗；也可切回工作区顶部标题栏。「AGY 统计看板」整页统计仍仅展示 Antigravity 数据。"
            value={vals.speedPillPlacement}
            options={[
              { value: "composer", label: "输入框上方胶囊（默认，靠最右、超精简如 271/s）" },
              { value: "header", label: "工作区顶部标题栏（完整显示，如 271.2 tok/s）" },
            ]}
            disabled={settings.saving || !vals.showSpeedPill}
            onValueChange={(speedPillPlacement) => void savePatch({ speedPillPlacement })}
          />
          <SettingsSwitch
            label="显示独立「上下文窗口占比」胶囊"
            hint="若已安装 antigravity-accounts 可保持关闭，避免底部胶囊重复；展开「会话统计 -> 更多统计」也可查看明细。"
            value={vals.showContextPill}
            disabled={settings.saving}
            onValueChange={(showContextPill) => void savePatch({ showContextPill })}
          />
          <SettingsRow
            label="数据库读取模式"
            hint="纯只读 / WAL 临时快照，绝不向 Antigravity 目录写入任何 sidecar 文件。"
          >
            <Text style={{ fontSize: 12, color: theme.colors.statusSuccess, fontWeight: "600" }}>
              WAL-Safe 只读
            </Text>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}
