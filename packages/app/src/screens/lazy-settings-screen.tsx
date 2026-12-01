import { lazy, Suspense } from "react";
import type { SettingsScreenProps } from "@/screens/settings-screen";

const LazySettingsScreenImpl = lazy(() => import("@/screens/settings-screen"));

export default function LazySettingsScreen(props: SettingsScreenProps) {
  return (
    <Suspense fallback={null}>
      <LazySettingsScreenImpl {...props} />
    </Suspense>
  );
}
