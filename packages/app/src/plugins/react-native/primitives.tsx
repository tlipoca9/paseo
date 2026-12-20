import { AppearanceText as Text } from "@/appearance/text";
import { Alert as HostAlert } from "@/components/ui/alert";
import { Button as HostButton, type ButtonVariant as HostButtonVariant } from "@/components/ui/button";
import { PaneContentToolbar } from "@/components/ui/pane-content-toolbar";
import { SearchField as HostSearchField } from "@/components/ui/search-field";
import {
  SegmentedControl as HostSegmentedControl,
  type SegmentedControlOption as HostSegmentedControlOption,
} from "@/components/ui/segmented-control";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isWeb } from "@/constants/platform";
import { CODE_SURFACE_DATASET } from "@/styles/code-surface";
import { ICON_SIZE } from "@/styles/theme";
import type {
  AlertProps,
  BadgeProps,
  BadgeTone,
  ButtonProps,
  ButtonVariant,
  CardProps,
  CodeTextProps,
  CodeTextTone,
  CopyButtonProps,
  EmptyStateProps,
  IconButtonProps,
  PaneToolbarProps,
  SearchFieldProps,
  SegmentedControlProps,
} from "@getpaseo/plugin/client/ui";
import { Check, Copy } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { Pressable, Text as NativeText, View, type PressableStateCallbackType } from "react-native";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import { Icon } from "../icons";
import { copyText } from "./clipboard";

const BUTTON_MOTION_DATASET = { paseoControl: "button" } as const;

function mapButtonVariant(variant: ButtonVariant | undefined): HostButtonVariant {
  if (variant === "primary") return "default";
  return variant ?? "secondary";
}

export function Button({
  children,
  variant = "secondary",
  size = "md",
  icon,
  trailing,
  disabled,
  loading,
  onPress,
  accessibilityLabel,
  style,
  testID,
}: ButtonProps): ReactElement {
  const iconSize = size === "sm" ? ICON_SIZE.xs : ICON_SIZE.sm;
  const leftIcon = useMemo(
    () => (icon ? (color: string) => <Icon icon={icon} size={iconSize} color={color} /> : undefined),
    [icon, iconSize],
  );
  return (
    <HostButton
      variant={mapButtonVariant(variant)}
      size={size}
      leftIcon={leftIcon}
      trailing={trailing}
      disabled={disabled}
      loading={loading}
      onPress={onPress}
      accessibilityLabel={accessibilityLabel}
      style={style}
      testID={testID}
    >
      {children}
    </HostButton>
  );
}

export function IconButton({
  icon,
  label,
  size = "sm",
  active = false,
  disabled = false,
  onPress,
  style,
  testID,
}: IconButtonProps): ReactElement {
  const { theme } = useUnistyles();
  const [hovered, setHovered] = useState(false);
  const iconSize = size === "sm" ? ICON_SIZE.sm : ICON_SIZE.md;
  const handleHoverIn = useCallback(() => setHovered(true), []);
  const handleHoverOut = useCallback(() => setHovered(false), []);
  const pressableStyle = useCallback(
    ({ hovered: pointerHovered }: PressableStateCallbackType & { hovered?: boolean }) => [
      styles.iconBtn,
      size === "md" && styles.iconBtnMd,
      (hovered || Boolean(pointerHovered)) && !disabled && styles.iconBtnHovered,
      active && styles.iconBtnActive,
      disabled && styles.disabled,
      style,
    ],
    [active, disabled, hovered, size, style],
  );
  const accessibilityState = useMemo(
    () => ({ disabled, selected: active }),
    [active, disabled],
  );
  const iconColor = active || hovered ? theme.colors.foreground : theme.colors.foregroundMuted;

  return (
    <Tooltip delayDuration={300} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger
        dataSet={isWeb ? BUTTON_MOTION_DATASET : undefined}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={accessibilityState}
        disabled={disabled}
        onHoverIn={handleHoverIn}
        onHoverOut={handleHoverOut}
        onPress={onPress}
        style={pressableStyle}
        testID={testID}
      >
        <Icon icon={icon} size={iconSize} color={iconColor} />
      </TooltipTrigger>
      <TooltipContent side="bottom" align="center" offset={8}>
        <Text style={styles.tooltipText}>{label}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

export function CopyButton({
  text,
  label,
  copiedLabel,
  accessibilityLabel,
  size = "sm",
  variant = "ghost",
  onCopied,
  style,
  testID,
}: CopyButtonProps): ReactElement {
  const { theme } = useUnistyles();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handlePress = useCallback(() => {
    void copyText(text)
      .then(() => {
        setCopied(true);
        onCopied?.();
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setCopied(false), 1450);
      })
      .catch(() => {});
  }, [onCopied, text]);

  const iconSize = size === "sm" ? ICON_SIZE.xs : ICON_SIZE.sm;
  const renderIcon = useCallback(
    (color: string) =>
      copied ? (
        <Check size={iconSize} color={theme.colors.statusSuccess} strokeWidth={2.2} />
      ) : (
        <Copy size={iconSize} color={color} strokeWidth={1.75} />
      ),
    [copied, iconSize, theme.colors.statusSuccess],
  );

  const visibleLabel = copied ? (copiedLabel ?? label) : label;
  return (
    <HostButton
      variant={variant}
      size={size}
      leftIcon={renderIcon}
      onPress={handlePress}
      accessibilityLabel={accessibilityLabel ?? label ?? "Copy"}
      style={[copied && styles.copiedButton, style]}
      textStyle={copied ? styles.copiedText : undefined}
      testID={testID}
    >
      {visibleLabel}
    </HostButton>
  );
}

function resolveBadgeColors(
  tone: BadgeTone,
  theme: ReturnType<typeof useUnistyles>["theme"],
): { bg: string; fg: string } {
  switch (tone) {
    case "accent":
      return { bg: theme.colors.surface2, fg: theme.colors.accentBright };
    case "success":
      return { bg: theme.colors.statusSuccessTint, fg: theme.colors.statusSuccess };
    case "warning":
      return { bg: theme.colors.statusWarningTint, fg: theme.colors.statusWarning };
    case "danger":
      return { bg: theme.colors.statusDangerTint, fg: theme.colors.statusDanger };
    case "info":
      return { bg: theme.colors.statusInfoTint, fg: theme.colors.statusInfo };
    default:
      return { bg: theme.colors.surface2, fg: theme.colors.foregroundMuted };
  }
}

export function Badge({
  label,
  tone = "neutral",
  dot = false,
  size = "sm",
  style,
  testID,
}: BadgeProps): ReactElement {
  const { theme } = useUnistyles();
  const palette = resolveBadgeColors(tone, theme);
  return (
    <View
      testID={testID}
      style={[styles.badge, size === "xs" && styles.badgeXs, { backgroundColor: palette.bg }, style]}
    >
      {dot ? <View style={[styles.badgeDot, { backgroundColor: palette.fg }]} /> : null}
      <Text style={[styles.badgeText, size === "xs" && styles.badgeTextXs, { color: palette.fg }]}>
        {label}
      </Text>
    </View>
  );
}

export function SegmentedControl<Value extends string>({
  options,
  value,
  onValueChange,
  size = "sm",
  fill = false,
  wrap = false,
  style,
  testID,
}: SegmentedControlProps<Value>): ReactElement {
  const mappedOptions = useMemo<HostSegmentedControlOption<Value>[]>(
    () =>
      options.map((option) => ({
        value: option.value,
        label: option.label,
        disabled: option.disabled,
        tooltip: option.tooltip,
        testID: option.testID,
        icon: option.icon
          ? ({ color, size: iconSize }) => <Icon icon={option.icon!} size={iconSize} color={color} />
          : undefined,
      })),
    [options],
  );
  return (
    <HostSegmentedControl
      options={mappedOptions}
      value={value}
      onValueChange={onValueChange}
      size={size}
      fill={fill}
      wrap={wrap}
      style={[styles.segmentedShell, style]}
      testID={testID}
    />
  );
}

export function SearchField({
  value,
  onChangeText,
  placeholder,
  clearAccessibilityLabel = "Clear search",
  accessibilityLabel,
  size = "sm",
  fullWidth = false,
  clearOnEscape = false,
  testID,
}: SearchFieldProps): ReactElement {
  return (
    <HostSearchField
      value={value}
      onChangeText={onChangeText}
      placeholder={placeholder}
      clearAccessibilityLabel={clearAccessibilityLabel}
      accessibilityLabel={accessibilityLabel}
      size={size}
      fullWidth={fullWidth}
      clearOnEscape={clearOnEscape}
      testID={testID}
    />
  );
}

export function PaneToolbar({ children, style, testID }: PaneToolbarProps): ReactElement {
  return (
    <PaneContentToolbar style={[styles.paneToolbar, style]} testID={testID}>
      {children}
    </PaneContentToolbar>
  );
}

export function Card({ children, inset = false, style, testID }: CardProps): ReactElement {
  return (
    <View testID={testID} style={[styles.card, inset && styles.cardInset, style]}>
      {children}
    </View>
  );
}

export function Alert({
  title,
  description,
  tone = "default",
  size = "sm",
  children,
  testID,
}: AlertProps): ReactElement {
  return (
    <HostAlert title={title} description={description} variant={tone} size={size} testID={testID}>
      {children}
    </HostAlert>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  style,
  testID,
}: EmptyStateProps): ReactElement {
  const { theme } = useUnistyles();
  return (
    <View testID={testID} style={[styles.emptyState, style]}>
      {icon ? (
        <View style={styles.emptyIconWell}>
          <Icon icon={icon} size={ICON_SIZE.lg} color={theme.colors.foregroundMuted} />
        </View>
      ) : null}
      <Text style={styles.emptyTitle}>{title}</Text>
      {description ? <Text style={styles.emptyDescription}>{description}</Text> : null}
      {action ? <View style={styles.emptyAction}>{action}</View> : null}
    </View>
  );
}

function resolveCodeToneColor(
  tone: CodeTextTone,
  theme: ReturnType<typeof useUnistyles>["theme"],
): string {
  switch (tone) {
    case "muted":
      return theme.colors.foregroundMuted;
    case "subtle":
      return theme.colors.foregroundExtraMuted;
    case "success":
      return theme.colors.statusSuccess;
    case "warning":
      return theme.colors.statusWarning;
    case "danger":
      return theme.colors.statusDanger;
    case "info":
      return theme.colors.statusInfo;
    default:
      return theme.colors.foreground;
  }
}

export function CodeText({
  size = "code",
  tone = "default",
  style,
  ...props
}: CodeTextProps): ReactElement {
  const { theme } = useUnistyles();
  const color = resolveCodeToneColor(tone, theme);
  const sizeStyle =
    size === "xs"
      ? styles.codeTextXs
      : size === "sm"
        ? styles.codeTextSm
        : styles.codeTextDefault;
  return (
    <NativeText
      {...props}
      dataSet={CODE_SURFACE_DATASET}
      style={[styles.codeTextBase, sizeStyle, { color }, style]}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  iconBtn: {
    width: 28,
    height: 28,
    borderRadius: theme.borderRadius.lg,
    alignItems: "center",
    justifyContent: "center",
  },
  iconBtnMd: {
    width: 32,
    height: 32,
  },
  iconBtnHovered: {
    backgroundColor: theme.colors.surface2,
  },
  iconBtnActive: {
    backgroundColor: theme.colors.surface3,
  },
  disabled: {
    opacity: theme.opacity[50],
  },
  tooltipText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.popoverForeground,
  },
  copiedButton: {
    backgroundColor: theme.colors.statusSuccessTint,
  },
  copiedText: {
    color: theme.colors.statusSuccess,
  },
  badge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderRadius: theme.borderRadius.lg,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 3,
  },
  badgeXs: {
    paddingHorizontal: theme.spacing[1.5],
    paddingVertical: 2,
  },
  badgeDot: {
    width: 6,
    height: 6,
    borderRadius: theme.borderRadius.full,
  },
  badgeText: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  badgeTextXs: {
    fontSize: 11,
  },
  segmentedShell: {
    backgroundColor: theme.colors.surface0,
    borderRadius: 10,
    padding: 2,
  },
  paneToolbar: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: theme.spacing[3],
    gap: theme.spacing[2],
  },
  card: {
    backgroundColor: theme.colors.surface1,
    borderRadius: 14,
    padding: theme.spacing[4],
    gap: theme.spacing[3],
  },
  cardInset: {
    backgroundColor: theme.colors.surface0,
    padding: theme.spacing[3],
  },
  emptyState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.spacing[6],
    paddingVertical: theme.spacing[8],
    gap: theme.spacing[2],
  },
  emptyIconWell: {
    width: 44,
    height: 44,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: theme.spacing[1],
  },
  emptyTitle: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
    textAlign: "center",
  },
  emptyDescription: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    textAlign: "center",
    maxWidth: 320,
    lineHeight: 20,
  },
  emptyAction: {
    marginTop: theme.spacing[2],
  },
  codeTextBase: {
    fontFamily: theme.fontFamily.mono,
    fontVariant: ["tabular-nums"],
  },
  codeTextXs: {
    fontSize: 11,
    lineHeight: 16,
  },
  codeTextSm: {
    fontSize: 12.5,
    lineHeight: 20,
  },
  codeTextDefault: {
    fontSize: theme.fontSize.code,
    lineHeight: Math.round(theme.fontSize.code * 1.6),
  },
}));
