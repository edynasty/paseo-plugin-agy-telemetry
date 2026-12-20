import type { PluginComposerItemProps } from "@getpaseo/plugin/client";
import { Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { radius, space, tint } from "../theme";
import { closePopover, openPopover, usePopoverOpen } from "./popoverState";

export interface BottomPopoverProps {
  popoverKey: string;
  theme: PluginComposerItemProps["theme"];
  layout: PluginComposerItemProps["layout"];
  preferredWidth?: number;
  title?: string;
  icon?: ReactNode;
  accessibilityLabel: string;
  closeLabel: string;
  trigger: (state: { open: boolean; pressed: boolean; hovered?: boolean }) => ReactNode;
  triggerStyle?: (state: { open: boolean; pressed: boolean; hovered?: boolean }) => Record<string, unknown>;
  header?: ReactNode;
  footer?: ReactNode;
  overlay?: ReactNode;
  children: ReactNode;
}

export function BottomPopover({
  popoverKey,
  theme,
  title,
  icon,
  accessibilityLabel,
  trigger,
  triggerStyle,
  header,
  footer,
  overlay,
  children,
}: BottomPopoverProps) {
  const { colors } = theme;
  // Composer items mount in both the hidden measuring toolbar slot and the Features sheet;
  // instance-scoped ownership prevents the hidden mount from opening or auto-closing the host modal.
  const [owner] = useState(() => Symbol(popoverKey));
  const open = usePopoverOpen(popoverKey, owner);

  useEffect(() => () => closePopover(popoverKey, owner), [popoverKey, owner]);

  const handlePress = () => {
    if (open) {
      closePopover(popoverKey, owner);
      return;
    }
    openPopover(popoverKey, owner);
  };

  return (
    <View collapsable={false}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ expanded: open }}
        onPress={handlePress}
        style={(state) => {
          const hovered = (state as { hovered?: boolean }).hovered;
          const base = {
            flexDirection: "row" as const,
            alignItems: "center" as const,
            gap: 5,
            paddingHorizontal: space.sm,
            paddingVertical: 4,
            borderRadius: radius.md,
            backgroundColor: open
              ? tint(colors.foreground, 0.08)
              : state.pressed || hovered
                ? tint(colors.foreground, 0.05)
                : "transparent",
          };
          return triggerStyle ? { ...base, ...triggerStyle({ open, pressed: state.pressed, hovered }) } : base;
        }}
      >
        {(state) =>
          trigger({
            open,
            pressed: state.pressed,
            hovered: (state as { hovered?: boolean }).hovered,
          })
        }
      </Pressable>

      <Modal
        title={title ?? accessibilityLabel}
        icon={icon}
        open={open}
        onOpenChange={(next) => {
          if (!next) closePopover(popoverKey, owner);
        }}
      >
        <Modal.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
          {header}
          <View style={{ flex: 1, minHeight: 0, position: "relative" }}>
            <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 14, gap: 14 }}>
              {children}
            </ScrollView>
            {overlay}
          </View>
          {footer}
        </Modal.Content>
      </Modal>
    </View>
  );
}
