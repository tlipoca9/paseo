import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { isWeb } from "@/constants/platform";
import { useMotionProfile } from "@/styles/motion";

interface IndicatorRect {
  top: number;
  left: number;
  height: number;
}

/**
 * Scroll-content host with a spring-gliding accent bar that tracks whichever child row
 * carries `data-sidebar-selected-row="true"`. Owning the host ref guarantees the ref is
 * populated before `useLayoutEffect` runs on initial mount, and positioning relative to
 * the scroll content keeps scrolling at native 120fps with zero JS work.
 */
export function SidebarActiveIndicatorHost({
  activeKey,
  style,
  children,
}: {
  activeKey: string | null;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const hostRef = useRef<View>(null);
  const motion = useMotionProfile();
  const [rect, setRect] = useState<IndicatorRect | null>(null);
  const [animateGlide, setAnimateGlide] = useState(false);
  const hasPositionedRef = useRef(false);

  useLayoutEffect(() => {
    if (!isWeb) return;
    const host = hostRef.current as unknown as HTMLElement | null;
    if (!host || typeof host.querySelector !== "function") return;

    const measure = () => {
      const target = host.querySelector<HTMLElement>('[data-sidebar-selected-row="true"]');
      if (!target) {
        hasPositionedRef.current = false;
        setAnimateGlide(false);
        setRect(null);
        return;
      }
      const hostRect = host.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      if (targetRect.height <= 0) return;

      const pillHeight = Math.max(16, Math.min(24, Math.round(targetRect.height * 0.54)));
      const next: IndicatorRect = {
        top: Math.round(targetRect.top - hostRect.top + (targetRect.height - pillHeight) / 2),
        left: Math.round(targetRect.left - hostRect.left) + 2,
        height: pillHeight,
      };

      const shouldAnimate = hasPositionedRef.current && !motion.reduced;
      hasPositionedRef.current = true;
      setAnimateGlide(shouldAnimate);
      setRect((prev) =>
        prev && prev.top === next.top && prev.left === next.left && prev.height === next.height
          ? prev
          : next,
      );
    };

    measure();
    const raf = requestAnimationFrame(measure);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(measure);
      observer.observe(host);
    }
    return () => {
      cancelAnimationFrame(raf);
      observer?.disconnect();
    };
  }, [activeKey, motion.reduced]);

  const webStyle =
    isWeb && rect
      ? ({
          transform: `translate3d(${rect.left}px, ${rect.top}px, 0)`,
          height: rect.height,
          opacity: 1,
          transitionProperty: animateGlide ? "transform, height, opacity" : "opacity",
          transitionDuration: animateGlide
            ? "var(--paseo-dur-spring, 380ms), var(--paseo-dur-fast, 160ms), var(--paseo-dur-fast, 160ms)"
            : "var(--paseo-dur-fast, 160ms)",
          transitionTimingFunction: animateGlide
            ? "var(--paseo-ease-spring, cubic-bezier(0.22, 1, 0.36, 1)), var(--paseo-ease-silk, cubic-bezier(0.22, 1, 0.36, 1)), var(--paseo-ease-silk, cubic-bezier(0.22, 1, 0.36, 1))"
            : "var(--paseo-ease-silk, cubic-bezier(0.22, 1, 0.36, 1))",
          willChange: "transform",
        } as unknown as ViewStyle)
      : undefined;

  return (
    <View ref={hostRef} style={[styles.host, style]}>
      {isWeb && rect ? (
        <View
          pointerEvents="none"
          testID="sidebar-active-indicator"
          style={[styles.indicator, webStyle]}
        />
      ) : null}
      {children}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  host: {
    position: "relative",
  },
  indicator: {
    position: "absolute",
    top: 0,
    left: 0,
    width: 3,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accent,
    zIndex: 2,
  },
}));
