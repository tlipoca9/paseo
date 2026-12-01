/// <reference types="vite/client" />
import { createDesktopRouterContext } from "./router-context";

const lazyRouteLoaders = import.meta.glob<Record<string, unknown>>("../app/**/*.{ts,tsx}", {
  eager: false,
});

export const desktopRouterContext = createDesktopRouterContext({
  eagerModules: {},
  lazyLoaders: lazyRouteLoaders,
});
