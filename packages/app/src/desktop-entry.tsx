// Install runtime polyfills before any other module evaluates. Keep this the first import.
// oxlint-disable-next-line import/no-unassigned-import -- Polyfills install on import.
import "./polyfills/install-early";

// Configure Unistyles before routes or components call StyleSheet.create.
// oxlint-disable-next-line import/no-unassigned-import -- Unistyles configures themes on import.
import "./styles/unistyles";

import { startTransition } from "react";
import { createRoot } from "react-dom/client";
import { desktopRouterContext } from "./desktop/desktop-router-context";
import { recordColdBootInteractive } from "./performance/perf-tracer";
import { RootRouter } from "./root-router";
import { RenderProfile } from "./utils/render-profiler";
import { startWatchdog } from "./watchdog";

startWatchdog();

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Missing #root mount container for Paseo desktop renderer");
}

const root = createRoot(rootElement);
startTransition(() => {
  root.render(
    <RenderProfile id="App">
      <RootRouter context={desktopRouterContext} />
    </RenderProfile>,
  );
});

if (typeof requestAnimationFrame === "function") {
  requestAnimationFrame(() => {
    recordColdBootInteractive({ entry: "desktop-esm" });
  });
}
