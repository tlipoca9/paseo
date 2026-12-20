import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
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
  hideLabels?: boolean;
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

const selectedIconMapping = (theme: Theme) => ({ iconColor: theme.colors.foreground });
const mutedIconMapping = (theme: Theme) => ({ iconColor: theme.colors.foregroundMuted });

export function SegmentedControl<T extends string>({
  options,
  value,
  onValueChange,
  size: sizeProp,
  hideLabels = false,
  fill = false,
  wrap = false,
  style,
  testID,
}: SegmentedControlProps<T>) {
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

  const containerStyle = useMemo(
    () => [styles.container, containerSizeStyle, wrap && styles.containerWrap, style],
    [containerSizeStyle, style, wrap],
  );

  return (
    <View style={containerStyle} testID={testID}>
      {!wrap ? (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.slider,
            size === "sm" ? styles.sliderSm : styles.sliderMd,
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
            isSelected={isSelected}
            paintSelectedFill={!usesAnimatedSlider}
            iconSize={iconSize}
            hideLabels={hideLabels}
            fill={fill}
            segmentSizeStyle={segmentSizeStyle}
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

function SegmentItem<T extends string>({
  option,
  isSelected,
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
  isSelected: boolean;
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
    () => [styles.label, labelSizeStyle, isSelected && styles.labelSelected],
    [labelSizeStyle, isSelected],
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
      isSelected && paintSelectedFill && styles.segmentSelected,
      Boolean(hovered) && !isSelected && styles.segmentHover,
      pressed && !isSelected && styles.segmentPressed,
      option.disabled && styles.segmentDisabled,
    ],
    [fill, isSelected, option.disabled, paintSelectedFill, segmentSizeStyle],
  );
  const accessibilityState = useMemo(
    () => ({ selected: isSelected, disabled: option.disabled }),
    [isSelected, option.disabled],
  );
  const segment = (
    <Pressable
      accessibilityRole="button"
      accessibilityState={accessibilityState}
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
          uniProps={isSelected ? selectedIconMapping : mutedIconMapping}
        />
      ) : null}
      {hideLabels ? null : (
        <Text style={labelStyle} numberOfLines={1}>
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
      gap: theme.spacing[1],
    },
    segmentSm: {
      ...geometry.segmentedSegmentSm,
    },
    segmentMd: {
      ...geometry.segmentedSegmentMd,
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
    segmentHover: {
      backgroundColor: theme.colors.surface2,
    },
    segmentPressed: {
      backgroundColor: theme.colors.surface3,
    },
    segmentDisabled: {
      opacity: theme.opacity[50],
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
    },
    tooltipText: {
      fontSize: theme.fontSize.base,
      color: theme.colors.popoverForeground,
    },
  };
});
