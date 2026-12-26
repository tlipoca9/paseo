import { AppearanceText as Text } from "@/appearance/text";
import { Alert as HostAlert } from "@/components/ui/alert";
import {
  Button as HostButton,
  type ButtonVariant as HostButtonVariant,
} from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useMenuContext } from "@/components/ui/menu";
import { PressHighlight } from "@/components/ui/press-highlight";
import { foregroundIconColorMapping, mutedIconColorMapping } from "@/components/ui/icon-color";
import { PaneContentToolbar } from "@/components/ui/pane-content-toolbar";
import { SearchField as HostSearchField } from "@/components/ui/search-field";
import {
  SegmentedControl as HostSegmentedControl,
  type SegmentedControlOption as HostSegmentedControlOption,
} from "@/components/ui/segmented-control";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isWeb } from "@/constants/platform";
import { CODE_SURFACE_DATASET } from "@/styles/code-surface";
import { ICON_SIZE, type Theme } from "@/styles/theme";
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
  DisclosureProps,
  EmptyStateProps,
  KbdProps,
  PopoverProps,
  StatusDotProps,
  TabsProps,
  IconButtonProps,
  PaneToolbarProps,
  SearchFieldProps,
  SegmentedControlProps,
} from "@getpaseo/plugin/client/ui";
import { Check, ChevronDown, ChevronRight, Copy } from "lucide-react-native";
import {
  cloneElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type MouseEvent,
} from "react";
import {
  Text as NativeText,
  View,
  type PressableStateCallbackType,
  type GestureResponderEvent,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Icon } from "../icons";
import { copyText } from "./clipboard";

const ThemedIcon = withUnistyles(Icon);
const ThemedCheck = withUnistyles(Check);
const ThemedDown = withUnistyles(ChevronDown);
const ThemedRight = withUnistyles(ChevronRight);
const disabledIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundDisabled });
const successIconMapping = (theme: Theme) => ({ color: theme.colors.statusSuccess });
const ICON_DATASET = { paseoControl: "icon-button" } as const;
const LABEL_DATASET = { paseoLabel: "" } as const;
const DISCLOSURE_DATASET = { paseoControl: "disclosure" } as const;

function mapButtonVariant(variant: ButtonVariant | undefined): HostButtonVariant {
  if (variant === "primary") return "default";
  return variant ?? "secondary";
}

export function Button({
  "aria-expanded": expanded,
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
}: ButtonProps & { "aria-expanded"?: boolean }): ReactElement {
  const iconSize = size === "sm" ? ICON_SIZE.xs : ICON_SIZE.sm;
  const leftIcon = useMemo(
    () =>
      icon ? (color: string) => <Icon icon={icon} size={iconSize} color={color} /> : undefined,
    [icon, iconSize],
  );
  return (
    <HostButton
      aria-expanded={expanded}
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
  "aria-expanded": expanded,
  icon,
  label,
  size = "sm",
  active = false,
  disabled = false,
  onPress,
  style,
  testID,
}: IconButtonProps & { "aria-expanded"?: boolean }): ReactElement {
  const [hovered, setHovered] = useState(false);
  const iconSize = size === "sm" ? ICON_SIZE.sm : ICON_SIZE.md;
  const handleHoverIn = useCallback(() => setHovered(true), []);
  const handleHoverOut = useCallback(() => setHovered(false), []);
  const pressableStyle = useCallback(
    ({ pressed, hovered: pointerHovered }: PressableStateCallbackType & { hovered?: boolean }) => [
      styles.iconBtn,
      size === "md" && styles.iconBtnMd,
      (hovered || Boolean(pointerHovered)) && !disabled && styles.iconBtnHovered,
      active && styles.iconBtnActive,
      pressed && styles.iconBtnPressed,
      style,
      disabled && styles.disabled,
    ],
    [active, disabled, hovered, size, style],
  );
  const accessibilityState = useMemo(() => ({ disabled, selected: active }), [active, disabled]);
  const iconMapping = active || hovered ? foregroundIconColorMapping : mutedIconColorMapping;

  return (
    <Tooltip delayDuration={300} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger
        aria-expanded={expanded}
        dataSet={isWeb ? ICON_DATASET : undefined}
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
        <ThemedIcon
          icon={icon}
          size={iconSize}
          uniProps={disabled ? disabledIconMapping : iconMapping}
        />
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
        return true;
      })
      .catch(() => {});
  }, [onCopied, text]);

  const iconSize = size === "sm" ? ICON_SIZE.xs : ICON_SIZE.sm;
  const renderIcon = useCallback(
    (color: string) =>
      copied ? (
        <ThemedCheck size={iconSize} uniProps={successIconMapping} strokeWidth={2.2} />
      ) : (
        <Copy size={iconSize} color={color} strokeWidth={1.75} />
      ),
    [copied, iconSize],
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

function resolveBadgeColors(tone: BadgeTone, theme: Theme): { bg: string; fg: string } {
  switch (tone) {
    case "accent":
      return { bg: theme.colors.accentTint, fg: theme.colors.accentBright };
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
  return (
    <View
      testID={testID}
      style={[styles.badge, size === "xs" && styles.badgeXs, styles.badgeFill(tone), style]}
    >
      {dot &&
        (tone === "neutral" || tone === "accent" ? (
          <View style={[styles.badgeDot, styles.badgeDotFill(tone)]} />
        ) : (
          <StatusDot status={tone === "info" ? "running" : tone} />
        ))}
      <Text
        dataSet={isWeb ? LABEL_DATASET : undefined}
        style={[styles.badgeText, size === "xs" && styles.badgeTextXs, styles.badgeInk(tone)]}
      >
        {label}
      </Text>
    </View>
  );
}

const dotColors = {
  success: "statusDotSuccess",
  warning: "statusDotWarning",
  danger: "statusDotDanger",
  running: "statusDotRunning",
} as const;

export function StatusDot({ status, size = 6, accessibilityLabel }: StatusDotProps): ReactElement {
  return (
    <View
      accessible={Boolean(accessibilityLabel)}
      accessibilityRole={accessibilityLabel ? "image" : undefined}
      accessibilityLabel={accessibilityLabel}
      style={[styles.badgeDot, styles.dot(status, size)]}
    />
  );
}

export function Disclosure({ label, open, onOpenChange, children }: DisclosureProps): ReactElement {
  const Chevron = open ? ThemedDown : ThemedRight;
  const toggle = useCallback(() => onOpenChange(!open), [onOpenChange, open]);
  const state = useMemo(() => ({ expanded: open }), [open]);
  return (
    <View>
      <PressHighlight
        accessibilityRole="button"
        accessibilityState={state}
        aria-expanded={open}
        dataSet={isWeb ? DISCLOSURE_DATASET : undefined}
        onPress={toggle}
        style={disclosureStyle}
        highlightStyle={styles.iconBtnPressed}
      >
        <Chevron size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />
        {typeof label === "string" || typeof label === "number" ? (
          <Text dataSet={isWeb ? LABEL_DATASET : undefined} style={styles.disclosureLabel}>
            {label}
          </Text>
        ) : (
          label
        )}
      </PressHighlight>
      {open ? children : null}
    </View>
  );
}

function disclosureStyle({ hovered }: PressableStateCallbackType & { hovered?: boolean }) {
  return [styles.disclosure, hovered && styles.iconBtnHovered];
}

export function Kbd({ children }: KbdProps): ReactElement {
  return (
    <NativeText dataSet={CODE_SURFACE_DATASET} style={styles.kbd}>
      {children}
    </NativeText>
  );
}

// Menus measure an RN view. Forward focus restoration through it to the actual control.
const anchorFocus = isWeb
  ? {
      tabIndex: -1 as const,
      onFocus: (event: { currentTarget: unknown; target: unknown }) => {
        const { currentTarget, target } = event;
        if (currentTarget === target && currentTarget instanceof HTMLElement) {
          currentTarget
            .querySelector<HTMLElement>("button, a[href], [role=button], [tabindex]")
            ?.focus();
        }
      },
    }
  : {};

function PopoverTrigger({ trigger }: Pick<PopoverProps, "trigger">) {
  const { open, setOpen, triggerRef } = useMenuContext("PopoverTrigger");
  const child = trigger as ReactElement<{
    onPress?: (event: GestureResponderEvent) => void;
    onClick?: (event: MouseEvent) => void;
    "aria-expanded"?: boolean;
  }>;
  const domTrigger =
    isWeb && (child.type === "button" || child.type === "a" || child.props.onClick);
  if (!domTrigger && child.type !== Button && child.type !== IconButton && !child.props.onPress) {
    return <DropdownMenuTrigger accessibilityRole="button">{trigger}</DropdownMenuTrigger>;
  }

  // A pressable already owns its keyboard and pointer target. Only supply the menu anchor.
  return (
    <View ref={triggerRef} collapsable={false} {...anchorFocus}>
      {cloneElement(child, {
        "aria-expanded": open,
        ...(domTrigger
          ? {
              onClick: (event: MouseEvent) => {
                child.props.onClick?.(event);
                if (!event.defaultPrevented) setOpen(!open);
              },
            }
          : {
              onPress: (event: GestureResponderEvent) => {
                child.props.onPress?.(event);
                setOpen(!open);
              },
            }),
      })}
    </View>
  );
}

export function Popover({ trigger, open, onOpenChange, children }: PopoverProps): ReactElement {
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger trigger={trigger} />
      <DropdownMenuContent>{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}

export function Tabs<Value extends string>(props: TabsProps<Value>): ReactElement {
  return <SegmentedControl {...props} asTabs />;
}

export function SegmentedControl<Value extends string>({
  options,
  asTabs,
  value,
  onValueChange,
  size = "sm",
  fill = false,
  wrap = false,
  style,
  testID,
}: SegmentedControlProps<Value> & { asTabs?: boolean }): ReactElement {
  const mappedOptions = useMemo<HostSegmentedControlOption<Value>[]>(
    () =>
      options.map((option) => ({
        value: option.value,
        label: option.label,
        disabled: option.disabled,
        tooltip: option.tooltip,
        testID: option.testID,
        icon: option.icon
          ? ({ color, size: iconSize }) => (
              <Icon icon={option.icon!} size={iconSize} color={color} />
            )
          : undefined,
      })),
    [options],
  );
  return (
    <HostSegmentedControl
      options={mappedOptions}
      asTabs={asTabs}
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
  const field = (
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
  return isWeb ? <div className="paseo-search">{field}</div> : field;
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
  return (
    <View testID={testID} style={[styles.emptyState, style]}>
      {icon ? (
        <View style={styles.emptyIconWell}>
          <ThemedIcon icon={icon} size={ICON_SIZE.lg} uniProps={mutedIconColorMapping} />
        </View>
      ) : null}
      <Text style={styles.emptyTitle}>{title}</Text>
      {description ? <Text style={styles.emptyDescription}>{description}</Text> : null}
      {action ? <View style={styles.emptyAction}>{action}</View> : null}
    </View>
  );
}

function resolveCodeToneColor(tone: CodeTextTone, theme: Theme): string {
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
  const sizeStyle = { xs: styles.codeTextXs, sm: styles.codeTextSm, code: styles.codeTextDefault }[
    size
  ];
  return (
    <NativeText
      {...props}
      dataSet={CODE_SURFACE_DATASET}
      style={[styles.codeTextBase, sizeStyle, styles.codeInk(tone), style]}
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
    backgroundColor: theme.colors.surfaceHover,
  },
  iconBtnActive: {
    backgroundColor: theme.colors.surfaceSelected,
  },
  iconBtnPressed: {
    backgroundColor: theme.colors.surfaceActive,
  },
  disabled: {
    backgroundColor: theme.colors.surfaceDisabled,
    borderColor: theme.colors.borderDisabled,
  },
  disclosure: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    padding: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
  disclosureLabel: {
    fontSize: theme.fontSize.base,
    lineHeight: Math.round(theme.fontSize.base * 1.4),
    color: theme.colors.foreground,
  },
  kbd: {
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.25),
    color: theme.colors.foregroundMuted,
    backgroundColor: theme.colors.surface2,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    borderRadius: theme.borderRadius.base,
    paddingVertical: 2,
    paddingHorizontal: theme.spacing[1],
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
  badgeFill: (tone: BadgeTone) => ({ backgroundColor: resolveBadgeColors(tone, theme).bg }),
  badgeInk: (tone: BadgeTone) => ({ color: resolveBadgeColors(tone, theme).fg }),
  badgeDotFill: (tone: BadgeTone) => ({ backgroundColor: resolveBadgeColors(tone, theme).fg }),
  codeInk: (tone: CodeTextTone) => ({ color: resolveCodeToneColor(tone, theme) }),
  dot: (status: StatusDotProps["status"], size: number) => ({
    width: size,
    height: size,
    backgroundColor: theme.colors[dotColors[status]],
  }),
  badgeDot: {
    width: 6,
    height: 6,
    borderRadius: theme.borderRadius.full,
  },
  badgeText: {
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.25),
    fontWeight: theme.fontWeight.medium,
  },
  badgeTextXs: {
    fontSize: 11,
    lineHeight: 14,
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
