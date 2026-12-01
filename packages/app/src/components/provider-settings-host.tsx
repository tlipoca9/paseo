import { lazy, Suspense, useCallback } from "react";
import { OverlayLayerProvider } from "@/lib/overlay-root";
import { useProviderSettingsStore } from "@/stores/provider-settings-store";

const LazyProviderDetailSheet = lazy(() =>
  import("@/provider-settings").then((mod) => ({ default: mod.ProviderDetailSheet })),
);

export function ProviderSettingsHost() {
  const serverId = useProviderSettingsStore((state) => state.serverId);
  const provider = useProviderSettingsStore((state) => state.provider);
  const visible = useProviderSettingsStore((state) => state.visible);
  const overlayParentLayer = useProviderSettingsStore((state) => state.overlayParentLayer);
  const close = useProviderSettingsStore((state) => state.close);

  const handleClose = useCallback(() => {
    close();
  }, [close]);

  if (!serverId || !provider) {
    return null;
  }

  return (
    <OverlayLayerProvider layer={overlayParentLayer}>
      <Suspense fallback={null}>
        <LazyProviderDetailSheet
          key={`${serverId}:${provider}`}
          provider={provider}
          serverId={serverId}
          visible={visible}
          onClose={handleClose}
        />
      </Suspense>
    </OverlayLayerProvider>
  );
}
