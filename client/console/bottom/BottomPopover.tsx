import type { PluginComposerItemProps } from "@getpaseo/plugin/client";
import { Modal as HostModal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Modal as RNModal, Pressable, View, useWindowDimensions } from "react-native";
import { radius, space, tint } from "../theme";
import { computePopoverRect, isSheetLayout, type AnchorRect } from "./geometry";
import { closePopover, openPopover, usePopoverOpen } from "./popoverState";

export interface BottomPopoverProps {
  popoverKey: string;
  theme: PluginComposerItemProps["theme"];
  layout: PluginComposerItemProps["layout"];
  preferredWidth?: number;
  contentPadding?: number;
  contentGap?: number;
  title?: string;
  icon?: ReactNode;
  accessibilityLabel: string;
  closeLabel: string;
  trigger: (state: { open: boolean; pressed: boolean; hovered?: boolean }) => ReactNode;
  triggerStyle?: (state: { open: boolean; pressed: boolean; hovered?: boolean }) => Record<string, unknown>;
  containerStyle?: Record<string, unknown>;
  header?: ReactNode;
  footer?: ReactNode;
  overlay?: ReactNode;
  children: ReactNode;
}

export function BottomPopover({
  popoverKey,
  theme,
  layout,
  preferredWidth = 340,
  contentPadding = 14,
  contentGap = 14,
  title,
  icon,
  accessibilityLabel,
  closeLabel,
  trigger,
  triggerStyle,
  containerStyle,
  header,
  footer,
  overlay,
  children,
}: BottomPopoverProps) {
  const { colors } = theme;
  // Composer items mount in both the hidden measuring toolbar slot and the Features sheet;
  // instance-scoped ownership prevents the hidden mount from opening or auto-closing the popover.
  const [owner] = useState(() => Symbol(popoverKey));
  const open = usePopoverOpen(popoverKey, owner);
  const anchorRef = useRef<View>(null);
  const [anchorRect, setAnchorRect] = useState<AnchorRect | null>(null);
  const [useHostModal, setUseHostModal] = useState(false);
  const windowSize = useWindowDimensions();
  const prevWindowRef = useRef(windowSize);
  const sheet = isSheetLayout(layout);

  useEffect(() => {
    const prev = prevWindowRef.current;
    prevWindowRef.current = windowSize;
    if (open && (prev.width !== windowSize.width || prev.height !== windowSize.height)) {
      closePopover(popoverKey, owner);
    }
  }, [open, owner, popoverKey, windowSize]);

  useEffect(() => () => closePopover(popoverKey, owner), [popoverKey, owner]);

  const handleClose = () => closePopover(popoverKey, owner);

  const handlePress = () => {
    if (open) {
      handleClose();
      return;
    }
    if (sheet) {
      setUseHostModal(true);
      openPopover(popoverKey, owner);
      return;
    }
    // Measure strictly on user press; background tabs mount hidden instances whose rects are 0,0.
    // Inline bottom toolbar buttons sit near the bottom edge and open a frameless anchored popover.
    // If opened from inside the desktop Features overflow sheet (higher on screen), fall back to
    // the host Modal to avoid nested focus-trap deadlocks.
    const ref = anchorRef.current;
    if (!ref || typeof ref.measureInWindow !== "function") {
      setUseHostModal(true);
      openPopover(popoverKey, owner);
      return;
    }
    ref.measureInWindow((x, y, width, height) => {
      const hasRect = Number.isFinite(x) && Number.isFinite(y) && width > 0 && height > 0;
      const inBottomBar = hasRect && windowSize.height - y <= 200;
      if (inBottomBar) {
        setAnchorRect({ x, y, width, height });
        setUseHostModal(false);
      } else {
        setAnchorRect(null);
        setUseHostModal(true);
      }
      openPopover(popoverKey, owner);
    });
  };

  const rect =
    open && !sheet && !useHostModal && anchorRect
      ? computePopoverRect(anchorRect, windowSize, preferredWidth)
      : null;

  return (
    <View ref={anchorRef} collapsable={false} style={containerStyle}>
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

      {rect ? (
        <RNModal transparent animationType="none" visible onRequestClose={handleClose}>
          <View style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={closeLabel}
              onPress={handleClose}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                backgroundColor: "transparent",
              }}
            />

            <View
              style={{
                position: "absolute",
                left: rect.left,
                bottom: rect.bottom,
                width: rect.width,
                maxHeight: Math.min(rect.maxHeight, 560),
                backgroundColor: colors.surface1,
                borderRadius: radius.lg,
                borderWidth: 1,
                borderColor: colors.border,
                overflow: "hidden",
                shadowColor: "#000000",
                shadowOpacity: 0.34,
                shadowRadius: 20,
                shadowOffset: { width: 0, height: 8 },
                elevation: 10,
              }}
            >
              {header}
              <View style={{ flexShrink: 1, minHeight: 0, position: "relative" }}>
                <ScrollView
                  style={{ flexShrink: 1 }}
                  contentContainerStyle={{ padding: contentPadding, gap: contentGap }}
                >
                  {children}
                </ScrollView>
                {overlay}
              </View>
              {footer}
            </View>
          </View>
        </RNModal>
      ) : null}

      {open && (sheet || useHostModal) ? (
        <HostModal
          title={title ?? accessibilityLabel}
          icon={icon}
          open
          onOpenChange={(next) => {
            if (!next) handleClose();
          }}
        >
          <HostModal.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
            {header}
            <View style={{ flex: 1, minHeight: 0, position: "relative" }}>
              <ScrollView
                style={{ flex: 1 }}
                contentContainerStyle={{ padding: contentPadding, gap: contentGap }}
              >
                {children}
              </ScrollView>
              {overlay}
            </View>
            {footer}
          </HostModal.Content>
        </HostModal>
      ) : null}
    </View>
  );
}
