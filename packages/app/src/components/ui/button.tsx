import { AppearanceText as Text } from "@/appearance/text";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useContainedControlSize } from "@/components/ui/control-size";
import {
  default as React,
  useCallback,
  useMemo,
  useState,
  type ComponentType,
  type PropsWithChildren,
  type ReactElement,
  type ReactNode,
} from "react";
import { Pressable, View } from "react-native";
import type {
  PressableProps,
  PressableStateCallbackType,
  StyleProp,
  TextStyle,
  ViewStyle,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  controlIconSize,
  createControlGeometry,
  type ControlSize,
} from "@/components/ui/control-geometry";
import { isWeb } from "@/constants/platform";
import type { Theme } from "@/styles/theme";

export type ButtonVariant =
  | "default"
  | "secondary"
  | "outline"
  | "ghost"
  | "danger-subtle"
  | "destructive";

const LABEL_DATASET = { paseoLabel: "" } as const;
const BUTTON_MOTION_DATASET = { paseoControl: "button" } as const;

type LeftIcon =
  | ReactElement
  | ComponentType<{ color: string; size: number }>
  | ((color: string) => ReactElement)
  | null;

interface ButtonIconProps {
  loading: boolean;
  leftIcon?: LeftIcon;
  iconSize: number;
  iconColor: string;
}

function ButtonIcon({ loading, leftIcon, iconSize, iconColor }: ButtonIconProps) {
  if (loading) {
    return (
      <View>
        <LoadingSpinner size="small" color={iconColor} />
      </View>
    );
  }

  if (!leftIcon) return null;

  if (typeof leftIcon === "object" && "type" in leftIcon) {
    return <View>{leftIcon}</View>;
  }

  if (
    typeof leftIcon === "function" &&
    !leftIcon.prototype?.isReactComponent &&
    leftIcon.length > 0
  ) {
    return <View>{(leftIcon as (color: string) => ReactElement)(iconColor)}</View>;
  }

  const Icon = leftIcon as ComponentType<{ color: string; size: number }>;
  return (
    <View>
      <Icon color={iconColor} size={iconSize} />
    </View>
  );
}

const ThemedButtonIcon = withUnistyles(ButtonIcon);

const disabledIconMapping = (theme: Theme) => ({ iconColor: theme.colors.foregroundDisabled });
const foregroundIconMapping = (theme: Theme) => ({ iconColor: theme.colors.foreground });
const foregroundMutedIconMapping = (theme: Theme) => ({
  iconColor: theme.colors.foregroundMuted,
});
const accentForegroundIconMapping = (theme: Theme) => ({
  iconColor: theme.colors.accentForeground,
});
const destructiveForegroundIconMapping = (theme: Theme) => ({
  iconColor: theme.colors.destructiveForeground,
});
const statusDangerIconMapping = (theme: Theme) => ({
  iconColor: theme.colors.statusDanger,
});

const styles = StyleSheet.create((theme) => {
  const geometry = createControlGeometry(theme);

  return {
    base: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: theme.spacing[2],
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      borderColor: "transparent",
    },
    md: {
      ...geometry.buttonMd,
    },
    sm: {
      ...geometry.buttonSm,
    },
    iconOnlySm: geometry.buttonIconOnlySm,
    iconOnlyMd: geometry.buttonIconOnlyMd,
    default: {
      backgroundColor: theme.colors.accent,
      borderColor: theme.colors.accent,
    },
    filledHovered: {
      backgroundColor: theme.colors.accentHover,
      borderColor: theme.colors.accentHover,
    },
    filledPressed: {
      backgroundColor: theme.colors.accentActive,
      borderColor: theme.colors.accentActive,
    },
    destructiveHovered: {
      backgroundColor: theme.colors.destructiveHover,
      borderColor: theme.colors.destructiveHover,
    },
    secondary: {
      backgroundColor: theme.colors.surface2,
      borderColor: theme.colors.border,
    },
    secondaryHovered: {
      backgroundColor: theme.colors.surfaceHover,
      borderColor: theme.colors.borderAccent,
    },
    outline: {
      backgroundColor: "transparent",
      borderColor: theme.colors.borderAccent,
    },
    surfaceHovered: {
      backgroundColor: theme.colors.surfaceHover,
    },
    ghost: {
      backgroundColor: "transparent",
      borderColor: "transparent",
    },
    dangerSubtle: {
      backgroundColor: theme.colors.statusDangerTint,
      borderColor: "transparent",
    },
    destructive: {
      backgroundColor: theme.colors.destructive,
      borderColor: theme.colors.destructive,
    },
    pressed: {
      backgroundColor: theme.colors.surfaceActive,
    },
    disabled: geometry.controlDisabled,
    textDisabled: {
      color: theme.colors.foregroundDisabled,
    },
    text: {
      color: theme.colors.foreground,
      ...geometry.buttonTextMd,
      fontWeight: theme.fontWeight.medium,
    },
    textSm: {
      ...geometry.buttonTextSm,
    },
    textDefault: {
      color: theme.colors.accentForeground,
    },
    textDangerSubtle: {
      color: theme.colors.statusDanger,
    },
    textDangerSubtleHovered: {
      color: theme.colors.destructiveForeground,
    },
    textDestructive: {
      color: theme.colors.destructiveForeground,
    },
    textGhost: {
      color: theme.colors.foregroundMuted,
    },
    textGhostHovered: {
      color: theme.colors.foreground,
    },
  };
});

function buttonFills(variant: ButtonVariant, hovered: boolean): [ViewStyle, ViewStyle, ViewStyle] {
  switch (variant) {
    case "default":
      return [styles.default, styles.filledHovered, styles.filledPressed];
    case "secondary":
      return [styles.secondary, styles.secondaryHovered, styles.pressed];
    case "outline":
      return [styles.outline, styles.surfaceHovered, styles.pressed];
    case "ghost":
      return [styles.ghost, styles.surfaceHovered, styles.pressed];
    case "danger-subtle":
      return [
        styles.dangerSubtle,
        styles.destructive,
        hovered ? styles.destructiveHovered : styles.dangerSubtle,
      ];
    case "destructive":
      return [styles.destructive, styles.destructiveHovered, styles.destructiveHovered];
  }
}

export function Button({
  children,
  variant = "secondary",
  size: sizeProp,
  leftIcon,
  trailing,
  style,
  textStyle,
  numberOfLines,
  disabled,
  loading = false,
  accessibilityRole,
  accessibilityState: accessibilityStateProp,
  ...props
}: PropsWithChildren<
  Omit<PressableProps, "style"> & {
    ref?: React.Ref<View>;
    variant?: ButtonVariant;
    size?: ControlSize;
    leftIcon?: LeftIcon;
    trailing?: ReactNode;
    style?: StyleProp<ViewStyle>;
    textStyle?: StyleProp<TextStyle>;
    numberOfLines?: number;
    loading?: boolean;
  }
>) {
  const [hovered, setHovered] = useState(false);
  const containedSize = useContainedControlSize();
  const size = sizeProp ?? containedSize ?? "md";
  const isDisabled = disabled || loading;

  const [variantStyle, variantHoverStyle, pressedStyle] = buttonFills(variant, hovered);

  const isIconOnly = children == null && leftIcon != null;
  const sizeStyle = size === "sm" ? styles.sm : styles.md;
  const iconOnlyStyle = size === "sm" ? styles.iconOnlySm : styles.iconOnlyMd;
  const isGhostHovered = hovered && variant === "ghost";
  const isDangerSubtleHovered = hovered && variant === "danger-subtle";

  const handleHoverIn = useCallback(() => setHovered(true), []);
  const handleHoverOut = useCallback(() => setHovered(false), []);

  const pressableStyle = useCallback(
    ({
      pressed,
      hovered: pointerHovered,
    }: PressableStateCallbackType & { hovered?: boolean }): StyleProp<ViewStyle> => [
      styles.base,
      sizeStyle,
      isIconOnly ? iconOnlyStyle : null,
      variantStyle,
      (hovered || Boolean(pointerHovered)) && !isDisabled ? variantHoverStyle : null,
      style,
      pressed && !isDisabled ? pressedStyle : null,
      isDisabled ? styles.disabled : null,
    ],
    [
      sizeStyle,
      isIconOnly,
      iconOnlyStyle,
      variantStyle,
      hovered,
      isDisabled,
      variantHoverStyle,
      pressedStyle,
      style,
    ],
  );

  const resolvedTextStyle = useMemo(
    () => [
      styles.text,
      size === "sm" ? styles.textSm : null,
      variant === "default" ? styles.textDefault : null,
      variant === "danger-subtle" ? styles.textDangerSubtle : null,
      variant === "destructive" ? styles.textDestructive : null,
      variant === "ghost" ? styles.textGhost : null,
      textStyle,
      isGhostHovered ? styles.textGhostHovered : null,
      isDangerSubtleHovered ? styles.textDangerSubtleHovered : null,
      isDisabled ? styles.textDisabled : null,
    ],
    [size, variant, textStyle, isGhostHovered, isDangerSubtleHovered, isDisabled],
  );

  const accessibilityState = useMemo(
    () => ({ ...accessibilityStateProp, disabled: isDisabled, busy: loading }),
    [accessibilityStateProp, isDisabled, loading],
  );

  function resolveIconMapping() {
    if (isDisabled) return disabledIconMapping;
    if (variant === "default") {
      return accentForegroundIconMapping;
    }
    if (variant === "destructive") {
      return destructiveForegroundIconMapping;
    }
    if (variant === "danger-subtle") {
      return isDangerSubtleHovered ? destructiveForegroundIconMapping : statusDangerIconMapping;
    }
    if (variant === "ghost") {
      return isGhostHovered ? foregroundIconMapping : foregroundMutedIconMapping;
    }
    return foregroundIconMapping;
  }

  return (
    <Pressable
      {...props}
      dataSet={isWeb ? BUTTON_MOTION_DATASET : undefined}
      accessibilityRole={accessibilityRole ?? "button"}
      accessibilityState={accessibilityState}
      disabled={isDisabled}
      onHoverIn={handleHoverIn}
      onHoverOut={handleHoverOut}
      style={pressableStyle}
    >
      <ThemedButtonIcon
        loading={loading}
        leftIcon={leftIcon}
        iconSize={controlIconSize[size]}
        uniProps={resolveIconMapping()}
      />
      {children != null ? (
        <Text
          dataSet={isWeb ? LABEL_DATASET : undefined}
          numberOfLines={numberOfLines}
          style={resolvedTextStyle}
        >
          {children}
        </Text>
      ) : null}
      {trailing}
    </Pressable>
  );
}
