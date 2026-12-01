import { lazy, Suspense } from "react";
import { useChangelogStore } from "./internal/changelog-store";

const LazyChangelogSheet = lazy(() =>
  import("./internal/changelog-sheet").then((mod) => ({ default: mod.ChangelogSheet })),
);

/** Mounted once by the app shell so any surface can call `openChangelog()`. */
export function ChangelogHost() {
  const visible = useChangelogStore((state) => state.visible);
  const close = useChangelogStore((state) => state.close);

  if (!visible) {
    return null;
  }

  return (
    <Suspense fallback={null}>
      <LazyChangelogSheet visible={visible} onClose={close} />
    </Suspense>
  );
}
