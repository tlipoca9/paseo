import { lazy, Suspense } from "react";
import { isElectronRuntime } from "@/desktop/host";
import { useAppDiagnosticStore } from "@/diagnostics/store";
import { resolveAppVersion } from "@/utils/app-version";

const LazyAppDiagnosticSheet = lazy(() =>
  import("@/components/app-diagnostic-sheet").then((mod) => ({ default: mod.AppDiagnosticSheet })),
);

export function AppDiagnosticHost() {
  const visible = useAppDiagnosticStore((state) => state.visible);
  const close = useAppDiagnosticStore((state) => state.close);

  if (!visible) {
    return null;
  }

  return (
    <Suspense fallback={null}>
      <LazyAppDiagnosticSheet
        visible={visible}
        onClose={close}
        appVersion={resolveAppVersion()}
        isDesktopApp={isElectronRuntime()}
      />
    </Suspense>
  );
}
