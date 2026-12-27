import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  Pressable,
  Text,
  View,
  type LayoutChangeEvent,
  type PressableStateCallbackType,
} from "react-native";
import type { StyleProp, TextStyle, ViewStyle } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  createControlGeometry,
  controlIconSize,
  type ControlSize,
} from "@/components/ui/control-geometry";
import { useContainedControlSize } from "@/components/ui/control-size";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isWeb } from "@/constants/platform";
import { useMotionProfile } from "@/styles/motion";
import type { Theme } from "@/styles/theme";

interface SegmentRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

type SegmentedControlIconRenderer = (props: { color: string; size: number }) => ReactNode;

export interface SegmentedControlOption<T extends string> {
  value: T;
  label: string;
  icon?: SegmentedControlIconRenderer;
  disabled?: boolean;
  testID?: string;
  /** Shown below the segment while the pointer is over it. */
  tooltip?: string;
}

interface SegmentedControlProps<T extends string> {
  options: SegmentedControlOption<T>[];
  value: T | null;
  onValueChange: (value: T) => void;
  size?: ControlSize;
  /** `"recessed"` renders a warm capsule track with an elevated sliding indicator. */
  surface?: "ghost" | "recessed";
  hideLabels?: boolean;
  asTabs?: boolean;
  /** Share the container's width equally between the segments, for a control that heads a surface. */
  fill?: boolean;
  /** Let the segments run onto more lines when they do not fit on one. */
  wrap?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

interface SegmentIconProps {
  icon: SegmentedControlIconRenderer;
  iconSize: number;
  iconColor: string;
}

function SegmentIcon({ icon, iconSize, iconColor }: SegmentIconProps) {
  return <View style={styles.iconContainer}>{icon({ color: iconColor, size: iconSize })}</View>;
}

const ThemedSegmentIcon = withUnistyles(SegmentIcon);

const TAB_LIST_PROPS = {
  accessibilityRole: "tablist",
  ...(isWeb ? { onKeyDown: navigateTabs } : {}),
} as const;
const SEGMENT_DATASET = { paseoControl: "segment" } as const;
const LABEL_DATASET = { paseoLabel: "" } as const;
const disabledIconMapping = (theme: Theme) => ({ iconColor: theme.colors.foregroundDisabled });
const selectedIconMapping = (theme: Theme) => ({ iconColor: theme.colors.foreground });
const mutedIconMapping = (theme: Theme) => ({ iconColor: theme.colors.foregroundMuted });

export function SegmentedControl<T extends string>({
  options,
  value,
  onValueChange,
  size: sizeProp,
  surface = "ghost",
  hideLabels = false,
  asTabs = false,
  fill = false,
  wrap = false,
  style,
  testID,
}: SegmentedControlProps<T>) {
  const recessed = surface === "recessed";
  const containedSize = useContainedControlSize();
  const size = sizeProp ?? containedSize ?? "md";
  const sizeStyles = {
    sm: { container: styles.containerSm, segment: styles.segmentSm, label: styles.labelSm },
    md: { container: styles.containerMd, segment: styles.segmentMd, label: styles.labelMd },
  }[size];
  const containerSizeStyle = sizeStyles.container;
  const segmentSizeStyle = sizeStyles.segment;
  const labelSizeStyle = sizeStyles.label;
  const iconSize = controlIconSize[size];

  const motion = useMotionProfile();
  const rectsRef = useRef<Map<T, SegmentRect>>(new Map());
  const hasSnappedRef = useRef(false);
  const [measureVersion, setMeasureVersion] = useState(0);

  const sliderX = useSharedValue(0);
  const sliderY = useSharedValue(0);
  const sliderWidth = useSharedValue(0);
  const sliderHeight = useSharedValue(0);
  const sliderVisible = useSharedValue(0);

  const handleSegmentLayout = useCallback((segmentValue: T, rect: SegmentRect) => {
    const prev = rectsRef.current.get(segmentValue);
    if (
      prev &&
      Math.abs(prev.x - rect.x) < 0.5 &&
      Math.abs(prev.y - rect.y) < 0.5 &&
      Math.abs(prev.width - rect.width) < 0.5 &&
      Math.abs(prev.height - rect.height) < 0.5
    ) {
      return;
    }
    rectsRef.current.set(segmentValue, rect);
    setMeasureVersion((v) => v + 1);
  }, []);

  const activeRect = !wrap && value !== null ? (rectsRef.current.get(value) ?? null) : null;
  const usesAnimatedSlider = Boolean(activeRect && activeRect.width > 0 && activeRect.height > 0);

  useEffect(() => {
    if (!usesAnimatedSlider || !activeRect) {
      sliderVisible.value = 0;
      if (value === null) hasSnappedRef.current = false;
      return;
    }
    sliderVisible.value = 1;
    if (!hasSnappedRef.current || motion.reduced) {
      hasSnappedRef.current = true;
      sliderX.value = activeRect.x;
      sliderY.value = activeRect.y;
      sliderWidth.value = activeRect.width;
      sliderHeight.value = activeRect.height;
      return;
    }
    sliderX.value = withSpring(activeRect.x, motion.spring);
    sliderY.value = withSpring(activeRect.y, motion.spring);
    sliderWidth.value = withSpring(activeRect.width, motion.spring);
    sliderHeight.value = withSpring(activeRect.height, motion.spring);
  }, [
    activeRect,
    measureVersion,
    motion.reduced,
    motion.spring,
    sliderHeight,
    sliderVisible,
    sliderWidth,
    sliderX,
    sliderY,
    usesAnimatedSlider,
    value,
  ]);

  const sliderAnimatedStyle = useAnimatedStyle(() => ({
    opacity: sliderVisible.value,
    width: sliderWidth.value,
    height: sliderHeight.value,
    transform: [{ translateX: sliderX.value }, { translateY: sliderY.value }],
  }));

  const tabStop = asTabs ? getTabStop(options, value) : null;
  const containerStyle = useMemo(
    () => [
      styles.container,
      containerSizeStyle,
      recessed && styles.containerRecessed,
      recessed && (size === "sm" ? styles.containerRecessedSm : styles.containerRecessedMd),
      fill ? styles.containerFill : styles.containerFit,
      wrap && styles.containerWrap,
      style,
    ],
    [containerSizeStyle, fill, recessed, size, style, wrap],
  );

  return (
    <View style={containerStyle} testID={testID} {...(asTabs ? TAB_LIST_PROPS : {})}>
      {!wrap ? (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.slider,
            size === "sm" ? styles.sliderSm : styles.sliderMd,
            recessed && styles.sliderRecessed,
            recessed && (size === "sm" ? styles.sliderRecessedSm : styles.sliderRecessedMd),
            sliderAnimatedStyle,
          ]}
        />
      ) : null}
      {options.map((option) => {
        const isSelected = option.value === value;

        return (
          <SegmentItem
            key={option.value}
            option={option}
            asTabs={asTabs}
            tabStop={option.value === tabStop}
            isSelected={isSelected}
            recessed={recessed}
            paintSelectedFill={!usesAnimatedSlider}
            iconSize={iconSize}
            hideLabels={hideLabels}
            fill={fill}
            segmentSizeStyle={[
              segmentSizeStyle,
              recessed && (size === "sm" ? styles.segmentRecessedSm : styles.segmentRecessedMd),
            ]}
            labelSizeStyle={labelSizeStyle}
            currentValue={value}
            onValueChange={onValueChange}
            onMeasure={handleSegmentLayout}
          />
        );
      })}
    </View>
  );
}

function getTabStop<T extends string>(options: SegmentedControlOption<T>[], value: T | null) {
  const selected = options.find((option) => option.value === value && !option.disabled);
  return (selected ?? options.find((option) => !option.disabled))?.value;
}

function navigateTabs(event: KeyboardEvent<HTMLElement>) {
  const { key, currentTarget, target } = event;
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return;
  const tabs = Array.from(
    currentTarget.querySelectorAll<HTMLElement>('[role="tab"]:not([aria-disabled="true"])'),
  );
  const index = tabs.findIndex((tab) => tab === target);
  if (index === -1) return;
  event.preventDefault();
  const forward = (key === "ArrowRight") !== (getComputedStyle(currentTarget).direction === "rtl");
  let next = (index + (forward ? 1 : -1) + tabs.length) % tabs.length;
  if (key === "Home") next = 0;
  if (key === "End") next = tabs.length - 1;
  tabs[next].focus();
  tabs[next].click();
}

function SegmentItem<T extends string>({
  option,
  asTabs,
  tabStop,
  isSelected,
  recessed,
  paintSelectedFill,
  iconSize,
  hideLabels,
  fill,
  segmentSizeStyle,
  labelSizeStyle,
  currentValue,
  onValueChange,
  onMeasure,
}: {
  option: SegmentedControlOption<T>;
  asTabs: boolean;
  tabStop: boolean;
  isSelected: boolean;
  recessed: boolean;
  paintSelectedFill: boolean;
  iconSize: number;
  hideLabels: boolean;
  fill: boolean;
  segmentSizeStyle: StyleProp<ViewStyle>;
  labelSizeStyle: StyleProp<TextStyle>;
  currentValue: T | null;
  onValueChange: (value: T) => void;
  onMeasure: (value: T, rect: SegmentRect) => void;
}) {
  const labelStyle = useMemo(
    () => [
      styles.label,
      labelSizeStyle,
      isSelected && styles.labelSelected,
      option.disabled && styles.labelDisabled,
    ],
    [labelSizeStyle, isSelected, option.disabled],
  );
  const handlePress = useCallback(() => {
    if (!option.disabled && option.value !== currentValue) {
      onValueChange(option.value);
    }
  }, [option.disabled, option.value, currentValue, onValueChange]);
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { x, y, width, height } = event.nativeEvent.layout;
      onMeasure(option.value, { x, y, width, height });
    },
    [onMeasure, option.value],
  );
  const pressableStyle = useCallback(
    ({ hovered, pressed }: PressableStateCallbackType & { hovered?: boolean }) => [
      styles.segment,
      segmentSizeStyle,
      fill && styles.segmentFill,
      isSelected &&
        paintSelectedFill &&
        (recessed ? styles.segmentSelectedRecessed : styles.segmentSelected),
      Boolean(hovered) && !isSelected && styles.segmentHover,
      pressed && !isSelected && styles.segmentPressed,
      option.disabled && styles.segmentDisabled,
    ],
    [fill, isSelected, option.disabled, paintSelectedFill, recessed, segmentSizeStyle],
  );
  const accessibilityState = useMemo(
    () => ({ selected: isSelected, disabled: option.disabled }),
    [isSelected, option.disabled],
  );
  const iconMapping = isSelected ? selectedIconMapping : mutedIconMapping;
  const segment = (
    <Pressable
      accessibilityRole={asTabs ? "tab" : "button"}
      tabIndex={asTabs && !tabStop ? -1 : undefined}
      accessibilityState={accessibilityState}
      dataSet={isWeb ? SEGMENT_DATASET : undefined}
      aria-selected={isSelected}
      disabled={option.disabled}
      testID={option.testID}
      onLayout={handleLayout}
      onPress={handlePress}
      style={pressableStyle}
    >
      {option.icon ? (
        <ThemedSegmentIcon
          icon={option.icon}
          iconSize={iconSize}
          uniProps={option.disabled ? disabledIconMapping : iconMapping}
        />
      ) : null}
      {hideLabels ? null : (
        <Text dataSet={isWeb ? LABEL_DATASET : undefined} style={labelStyle} numberOfLines={1}>
          {option.label}
        </Text>
      )}
    </Pressable>
  );
  if (!option.tooltip) return segment;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{segment}</TooltipTrigger>
      <TooltipContent side="bottom" offset={8}>
        <Text style={styles.tooltipText}>{option.tooltip}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create((theme) => {
  const geometry = createControlGeometry(theme);

  return {
    container: {
      position: "relative",
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: "transparent",
      gap: theme.spacing[1],
    },
    containerRecessed: {
      backgroundColor: theme.colorScheme === "dark" ? "rgba(0, 0, 0, 0.24)" : theme.colors.surface2,
      borderWidth: theme.borderWidth[1],
      borderColor: theme.colors.border,
      padding: 2,
      gap: 2,
      ...(isWeb ? {} : { alignSelf: "flex-start" as const }),
    },
    containerFit: {
      maxWidth: "100%",
      _web: {
        width: "fit-content",
      },
    },
    containerFill: {
      alignSelf: "stretch",
      _web: {
        width: "100%",
      },
    },
    containerRecessedSm: {
      borderRadius: 10,
      minHeight: 32,
    },
    containerRecessedMd: {
      borderRadius: 12,
      minHeight: 38,
    },
    slider: {
      position: "absolute",
      top: 0,
      left: 0,
      backgroundColor: theme.colors.surface3,
      zIndex: 0,
    },
    sliderSm: {
      borderRadius: geometry.segmentedSegmentSm.borderRadius,
    },
    sliderMd: {
      borderRadius: geometry.segmentedSegmentMd.borderRadius,
    },
    sliderRecessed: {
      backgroundColor: theme.colorScheme === "dark" ? theme.colors.surface3 : theme.colors.surface1,
      borderWidth: theme.borderWidth[1],
      borderColor: theme.colorScheme === "dark" ? theme.colors.border : "transparent",
      ...(isWeb
        ? {
            boxShadow:
              theme.colorScheme === "dark"
                ? "0 1px 3px rgba(0, 0, 0, 0.42)"
                : "0 1px 3px rgba(24, 20, 14, 0.09)",
          }
        : {}),
    },
    sliderRecessedSm: {
      borderRadius: 7,
    },
    sliderRecessedMd: {
      borderRadius: 9,
    },
    containerWrap: {
      flexWrap: "wrap",
    },
    containerSm: {
      ...geometry.segmentedContainerSm,
    },
    containerMd: {
      ...geometry.segmentedContainerMd,
    },
    segment: {
      position: "relative",
      zIndex: 1,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      flexShrink: 0,
      gap: 6,
    },
    segmentSm: {
      ...geometry.segmentedSegmentSm,
    },
    segmentMd: {
      ...geometry.segmentedSegmentMd,
    },
    segmentRecessedSm: {
      borderRadius: 7,
      minHeight: 26,
      paddingHorizontal: 10,
    },
    segmentRecessedMd: {
      borderRadius: 9,
      minHeight: 32,
      paddingHorizontal: 12,
    },
    segmentFill: {
      flexGrow: 1,
      flexBasis: 0,
      flexShrink: 1,
      minWidth: 0,
    },
    segmentSelected: {
      backgroundColor: theme.colors.surface3,
    },
    segmentSelectedRecessed: {
      backgroundColor: theme.colorScheme === "dark" ? theme.colors.surface3 : theme.colors.surface1,
    },
    segmentHover: {
      backgroundColor: theme.colors.surfaceHover,
    },
    segmentPressed: {
      backgroundColor: theme.colors.surfaceActive,
    },
    segmentDisabled: {
      backgroundColor: theme.colors.surfaceDisabled,
    },
    labelDisabled: {
      color: theme.colors.foregroundDisabled,
    },
    iconContainer: {
      alignItems: "center",
      justifyContent: "center",
    },
    label: {
      color: theme.colors.foregroundMuted,
      fontWeight: theme.fontWeight.normal,
    },
    labelSm: {
      ...geometry.segmentedLabelSm,
    },
    labelMd: {
      ...geometry.segmentedLabelMd,
    },
    labelSelected: {
      color: theme.colors.foreground,
      fontWeight: theme.fontWeight.medium,
    },
    tooltipText: {
      fontSize: theme.fontSize.base,
      color: theme.colors.popoverForeground,
    },
  };
});
