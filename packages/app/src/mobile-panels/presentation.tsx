import {
  useEffect,
  useId,
  useMemo,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Pressable, StyleSheet, View, type ViewStyle } from "react-native";
import { GestureDetector, type GestureType } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { isWeb } from "@/constants/platform";
import { useMotionProfile } from "@/styles/motion";
import { WindowChromeRootRegion } from "@/utils/desktop-window";
import { usePanelStore, type MobilePanelView } from "@/stores/panel-store";
import { getMobilePanelFrame } from "./model";
import { useIsMobilePanelActive, useMobilePanelsRuntime } from "./provider";

type OverlayPanel = Exclude<MobilePanelView, "agent">;
type DockPhase = "closed" | "entering" | "opening" | "open" | "closing";

interface MobilePanelOverlayProps {
  children: ReactNode;
  closeGesture: GestureType;
  panel: OverlayPanel;
  presentation?: "overlay" | "dock";
  dockVisible?: boolean;
  /** Explicit desktop dock width (px) so open/close animations interpolate smoothly without reflowing text. */
  dockWidth?: number;
  /** True while the user is actively dragging a resize handle; suppresses transition lag. */
  dockResizing?: boolean;
  frameStyle?: ComponentProps<typeof Animated.View>["style"];
  panelStyle?: ComponentProps<typeof Animated.View>["style"];
}

export function MobilePanelOverlay({
  children,
  closeGesture,
  panel,
  panelStyle,
  presentation = "overlay",
  dockVisible = false,
  dockWidth,
  dockResizing = false,
  frameStyle,
}: MobilePanelOverlayProps) {
  const { leftPanelWidth, position, windowWidth } = useMobilePanelsRuntime();
  const showMobileAgent = usePanelStore((state) => state.showMobileAgent);
  const overlayOpen = useIsMobilePanelActive(panel);
  const docked = presentation === "dock";
  const isOpen = docked ? dockVisible : overlayOpen;
  const hostId = useId();
  const isLeft = panel === "agent-list";
  const width = isLeft ? leftPanelWidth : windowWidth;
  const motion = useMotionProfile();

  const shouldAnimateDock = isWeb && docked && !motion.reduced;
  const [dockPhase, setDockPhase] = useState<DockPhase>(() =>
    dockVisible ? "open" : "closed",
  );

  // Compute the immediate phase on the first render of a `closed -> open` transition so
  // frame 1 paints at width: 0 instead of flashing full-width before effects run.
  const effectiveDockPhase: DockPhase = !shouldAnimateDock
    ? dockVisible
      ? "open"
      : "closed"
    : dockVisible && dockPhase === "closed"
      ? "entering"
      : dockPhase;

  useEffect(() => {
    if (!shouldAnimateDock) {
      setDockPhase(dockVisible ? "open" : "closed");
      return;
    }

    if (dockVisible) {
      if (dockPhase === "open") return;
      if (dockPhase === "closed" || dockPhase === "closing") {
        setDockPhase("entering");
        return;
      }
      if (dockPhase === "entering") {
        let raf2 = 0;
        const raf1 = requestAnimationFrame(() => {
          raf2 = requestAnimationFrame(() => {
            setDockPhase("opening");
          });
        });
        return () => {
          cancelAnimationFrame(raf1);
          cancelAnimationFrame(raf2);
        };
      }
      if (dockPhase === "opening") {
        const timer = setTimeout(() => setDockPhase("open"), motion.sheetDurationMs + 24);
        return () => clearTimeout(timer);
      }
      return;
    }

    // Closing path
    if (dockPhase === "closed") return;
    if (dockPhase !== "closing") {
      setDockPhase("closing");
      return;
    }
    const timer = setTimeout(() => setDockPhase("closed"), motion.sheetDurationMs + 24);
    return () => clearTimeout(timer);
  }, [dockPhase, dockVisible, motion.sheetDurationMs, shouldAnimateDock]);

  const sidebarAnimatedStyle = useAnimatedStyle(() => {
    if (docked) return { transform: [{ translateX: 0 }] };
    const frame = getMobilePanelFrame(position.value, width);
    return {
      transform: [{ translateX: isLeft ? frame.leftTranslateX : frame.rightTranslateX }],
    };
  }, [docked, isLeft, width]);

  const backdropAnimatedStyle = useAnimatedStyle(() => {
    const frame = getMobilePanelFrame(position.value, width);
    return { opacity: isLeft ? frame.leftBackdropOpacity : frame.rightBackdropOpacity };
  }, [isLeft, width]);

  const overlayAnimatedStyle = useAnimatedStyle(() => {
    if (docked) return { opacity: 1, display: "flex" as const, pointerEvents: "box-none" as const };
    const isVisible = isLeft ? position.value < 0 : position.value > 0;
    if (isWeb) {
      return { display: isVisible ? ("flex" as const) : ("none" as const) };
    }
    // Preserve native scroll ranges while hidden. Collapsing layout makes Android
    // spring retained scroll offsets back to zero on touch cancellation or release.
    return {
      opacity: isVisible ? 1 : 0,
      pointerEvents: isVisible ? ("box-none" as const) : ("none" as const),
    };
  }, [docked, isLeft]);

  const positionedPanelStyle = isLeft ? styles.leftPanel : styles.rightPanel;
  const backdropStyle = useMemo(
    () => [styles.backdrop, backdropAnimatedStyle],
    [backdropAnimatedStyle],
  );

  const isDockAnimating =
    shouldAnimateDock &&
    !dockResizing &&
    (effectiveDockPhase === "opening" || effectiveDockPhase === "closing");
  const isDockCollapsedFrame =
    shouldAnimateDock && (effectiveDockPhase === "entering" || effectiveDockPhase === "closing");
  const isDockHidden = docked && effectiveDockPhase === "closed";

  const dockFrameMotionStyle = useMemo<ViewStyle | undefined>(() => {
    if (!isWeb || !docked) return undefined;
    if (isDockHidden) {
      return { display: "none" };
    }
    const explicitWidth =
      !dockResizing && typeof dockWidth === "number" && dockWidth > 0 ? dockWidth : undefined;
    const transitionStyles = isDockAnimating
      ? {
          transitionProperty: "width, opacity",
          transitionDuration: "var(--paseo-dur-sheet, 300ms), var(--paseo-dur-fast, 160ms)",
          transitionTimingFunction:
            "var(--paseo-ease-sheet, cubic-bezier(0.19, 1, 0.22, 1)), var(--paseo-ease-silk, cubic-bezier(0.22, 1, 0.36, 1))",
          willChange: "width, opacity",
        }
      : {
          transitionProperty: "none",
          transitionDuration: "0ms",
        };

    if (isDockCollapsedFrame) {
      return {
        width: 0,
        minWidth: 0,
        opacity: 0,
        overflow: "hidden",
        ...transitionStyles,
      } as unknown as ViewStyle;
    }

    if (isDockAnimating) {
      return {
        ...(explicitWidth !== undefined ? { width: explicitWidth } : {}),
        opacity: 1,
        overflow: "hidden",
        ...transitionStyles,
      } as unknown as ViewStyle;
    }

    return explicitWidth !== undefined
      ? ({ width: explicitWidth } as ViewStyle)
      : undefined;
  }, [dockResizing, dockWidth, docked, isDockAnimating, isDockCollapsedFrame, isDockHidden]);

  const dockInnerSlideStyle = useMemo<ViewStyle | undefined>(() => {
    if (!shouldAnimateDock || dockResizing) return undefined;
    if (effectiveDockPhase === "open" || effectiveDockPhase === "closed") return undefined;
    const shiftX = isLeft ? -14 : 14;
    const explicitWidth =
      typeof dockWidth === "number" && dockWidth > 0 ? dockWidth : undefined;
    return {
      ...(explicitWidth !== undefined ? { width: explicitWidth, minWidth: explicitWidth } : {}),
      transform: isDockCollapsedFrame ? `translateX(${shiftX}px)` : "translateX(0px)",
      transitionProperty: isDockAnimating ? "transform" : "none",
      transitionDuration: isDockAnimating ? "var(--paseo-dur-sheet, 300ms)" : "0ms",
      transitionTimingFunction: "var(--paseo-ease-sheet, cubic-bezier(0.19, 1, 0.22, 1))",
    } as unknown as ViewStyle;
  }, [
    dockResizing,
    dockWidth,
    effectiveDockPhase,
    isDockAnimating,
    isDockCollapsedFrame,
    isLeft,
    shouldAnimateDock,
  ]);

  const combinedPanelStyle = useMemo(
    () => [
      docked ? styles.dockedPanel : styles.panel,
      !docked && positionedPanelStyle,
      !docked && { width },
      panelStyle,
      !docked && sidebarAnimatedStyle,
      dockInnerSlideStyle,
    ],
    [dockInnerSlideStyle, docked, panelStyle, positionedPanelStyle, sidebarAnimatedStyle, width],
  );
  let overlayPointerEvents: "auto" | "box-none" | "none";
  if (!isWeb) {
    overlayPointerEvents = "box-none";
  } else {
    overlayPointerEvents = isOpen ? "auto" : "none";
  }

  const dockWebDataSet =
    isWeb && docked
      ? {
          paseoDockPanel: isLeft ? "left" : "right",
          paseoDockState: dockVisible ? "open" : "closed",
          paseoDockPhase: effectiveDockPhase,
        }
      : undefined;

  if (isWeb && docked) {
    return (
      <View
        accessibilityElementsHidden={!isOpen}
        collapsable={false}
        dataSet={dockWebDataSet}
        importantForAccessibility={isOpen ? "auto" : "no-hide-descendants"}
        nativeID={`${panel}-gesture-host-${hostId}`}
        pointerEvents={overlayPointerEvents}
        style={[styles.dock, frameStyle as ViewStyle, dockFrameMotionStyle]}
      >
        <View style={styles.dockedPanel}>
          <View
            pointerEvents={isOpen ? "auto" : "none"}
            style={[styles.dockedPanel, panelStyle as ViewStyle, dockInnerSlideStyle]}
          >
            <WindowChromeRootRegion corners="both">{children}</WindowChromeRootRegion>
          </View>
        </View>
      </View>
    );
  }

  return (
    <GestureDetector gesture={closeGesture} touchAction="pan-y">
      {/* Fabric needs an always-mounted native host to attach the close handler while the
          retained panel content is hidden. nativeID keeps that host registered. */}
      <Animated.View
        accessibilityElementsHidden={!isOpen}
        collapsable={false}
        dataSet={dockWebDataSet}
        importantForAccessibility={isOpen ? "auto" : "no-hide-descendants"}
        nativeID={`${panel}-gesture-host-${hostId}`}
        pointerEvents={overlayPointerEvents}
        style={[
          docked ? styles.dock : styles.overlay,
          frameStyle,
          !isWeb && docked && !dockVisible && { display: "none" },
        ]}
      >
        <Animated.View style={[docked ? styles.dockedPanel : styles.overlay, overlayAnimatedStyle]}>
          <Pressable
            accessible={false}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            onPress={showMobileAgent}
            pointerEvents={isOpen ? "auto" : "none"}
            style={[StyleSheet.absoluteFill, docked && { display: "none" }]}
            testID={isOpen ? `${panel}-backdrop` : undefined}
          >
            <Animated.View pointerEvents="none" style={backdropStyle} />
          </Pressable>

          <Animated.View pointerEvents={isOpen ? "auto" : "none"} style={combinedPanelStyle}>
            <WindowChromeRootRegion corners="both">{children}</WindowChromeRootRegion>
          </Animated.View>
        </Animated.View>
      </Animated.View>
    </GestureDetector>
  );
}

// Reanimated owns only these static native styles and the derived transform.
// Theme values stay inline at call sites, avoiding Unistyles patching the same
// native node after Fabric commits.
const styles = StyleSheet.create({
  dock: { flexShrink: 0, minHeight: 0 },
  dockedPanel: { flex: 1, minHeight: 0, overflow: "hidden" },
  overlay: {
    ...StyleSheet.absoluteFill,
    zIndex: 1,
  },
  backdrop: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "rgba(0, 0, 0, 0.5)",
  },
  panel: {
    position: "absolute",
    top: 0,
    bottom: 0,
    overflow: "hidden",
  },
  leftPanel: {
    left: 0,
  },
  rightPanel: {
    right: 0,
  },
});
