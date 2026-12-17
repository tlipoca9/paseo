import fs from "node:fs";
import path from "node:path";
import { transformSync } from "@babel/core";
import { defineConfig, type Plugin } from "vite";

const appRoot = __dirname;
const appSrcRoot = path.resolve(appRoot, "src");
const appNodeModules = path.resolve(appRoot, "node_modules");
const rootNodeModules = path.resolve(appRoot, "../../node_modules");

const DESKTOP_EXTENSIONS = [
  ".electron.mjs",
  ".electron.js",
  ".electron.mts",
  ".electron.ts",
  ".electron.jsx",
  ".electron.tsx",
  ".web.mjs",
  ".web.js",
  ".web.mts",
  ".web.ts",
  ".web.jsx",
  ".web.tsx",
  ".mjs",
  ".js",
  ".mts",
  ".ts",
  ".jsx",
  ".tsx",
  ".json",
];

const ASSET_REQUIRE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".ico",
  ".wav",
  ".mp3",
  ".ttf",
  ".otf",
  ".woff",
  ".woff2",
]);

function resolvePackageEntry(packageName: string): string {
  const appPackagePath = path.resolve(appNodeModules, packageName);
  if (fs.existsSync(appPackagePath)) {
    return appPackagePath;
  }
  return path.resolve(rootNodeModules, packageName);
}

function tryResolveWithExtensions(basePath: string): string | null {
  for (const ext of DESKTOP_EXTENSIONS) {
    const direct = `${basePath}${ext}`;
    if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
      return direct;
    }
  }
  if (fs.existsSync(basePath) && fs.statSync(basePath).isDirectory()) {
    for (const ext of DESKTOP_EXTENSIONS) {
      const indexFile = path.join(basePath, `index${ext}`);
      if (fs.existsSync(indexFile) && fs.statSync(indexFile).isFile()) {
        return indexFile;
      }
    }
  }
  return null;
}

function electronOverlayResolverPlugin(): Plugin {
  return {
    name: "paseo-electron-overlay-resolver",
    enforce: "pre",
    resolveId(source, importer) {
      if (!importer || source.startsWith("\0")) {
        return null;
      }

      let candidateBase: string | null = null;
      if (source.startsWith("@/")) {
        candidateBase = path.resolve(appSrcRoot, source.slice(2));
      } else if (source.startsWith("./") || source.startsWith("../")) {
        const cleanImporter = importer.split("?")[0];
        if (!cleanImporter.startsWith(appSrcRoot)) {
          return null;
        }
        candidateBase = path.resolve(path.dirname(cleanImporter), source);
      } else {
        return null;
      }

      // Let direct explicit-extension imports (e.g. `.png`, `.css`) flow through Vite.
      if (path.extname(candidateBase) && fs.existsSync(candidateBase)) {
        return null;
      }

      const resolved = tryResolveWithExtensions(candidateBase);
      if (resolved && resolved.includes(".electron.")) {
        return resolved;
      }
      return null;
    },
  };
}

function appLiteralRequireToEsmPlugin(): Plugin {
  const requirePattern = /\brequire\(\s*(["'])([^"']+)\1\s*\)/g;
  return {
    name: "paseo-app-literal-require-to-esm",
    enforce: "pre",
    transform(source, id) {
      if (id.startsWith("\0")) {
        return null;
      }
      const cleanId = id.split("?")[0];
      if (!cleanId.startsWith(appSrcRoot) || !/\.[tj]sx?$/.test(cleanId)) {
        return null;
      }
      if (!source.includes("require(")) {
        return null;
      }

      const imports: string[] = [];
      let counter = 0;
      const rewritten = source.replace(
        requirePattern,
        (_match, _quote: string, specifier: string) => {
          const binding = `__paseoReq_${counter}`;
          counter += 1;
          const ext = path.extname(specifier).toLowerCase();
          if (ASSET_REQUIRE_EXTENSIONS.has(ext)) {
            imports.push(`import ${binding} from ${JSON.stringify(specifier)};`);
          } else {
            imports.push(`import * as ${binding} from ${JSON.stringify(specifier)};`);
          }
          return binding;
        },
      );

      if (imports.length === 0) {
        return null;
      }
      return {
        code: `${imports.join("\n")}\n${rewritten}`,
        map: null,
      };
    },
  };
}

// Keep in sync with react-native-unistyles/plugin REPLACE_WITH_UNISTYLES_PATHS so
// Animated.View / Animated.ScrollView / Animated.Text / Animated.Image / Animated.FlatList
// wrap Unistyles-aware primitives instead of raw react-native-web components.
export const UNISTYLES_AUTO_PROCESS_PATHS = [
  "/node_modules/react-native-reanimated/lib/module/component/",
  "/node_modules/react-native-reanimated/src/component/",
] as const;

function isUnistylesAutoProcessPath(cleanId: string): boolean {
  const normalized = cleanId.split(path.sep).join("/");
  return UNISTYLES_AUTO_PROCESS_PATHS.some((segment) => normalized.includes(segment));
}

function unistylesAndReactCompilerPlugin(): Plugin {
  return {
    name: "paseo-unistyles-and-react-compiler",
    enforce: "pre",
    transform(source, id) {
      if (id.startsWith("\0")) {
        return null;
      }
      const cleanId = id.split("?")[0];
      if (!/\.[tj]sx?$/.test(cleanId)) {
        return null;
      }
      const isAppSource =
        cleanId.startsWith(appSrcRoot) &&
        !cleanId.includes(".test.") &&
        !cleanId.includes(".spec.");
      const isUnistylesNodeModule = !isAppSource && isUnistylesAutoProcessPath(cleanId);
      if (!isAppSource && !isUnistylesNodeModule) {
        return null;
      }

      const plugins: Array<[string, Record<string, unknown>]> = [
        ["react-native-unistyles/plugin", { root: "src" }],
      ];
      if (isAppSource) {
        plugins.push(["babel-plugin-react-compiler", { target: "19" }]);
        // Match babel-preset-expo: run react-native-worklets/plugin last so Reanimated hooks
        // (useAnimatedStyle / useAnimatedReaction / useDerivedValue) receive `__closure` and
        // `__workletHash` on web/Electron, while omitting native-only `__initData` source blobs.
        plugins.push(["react-native-worklets/plugin", { omitNativeOnlyData: true }]);
      }

      const result = transformSync(source, {
        filename: cleanId,
        cwd: appRoot,
        babelrc: false,
        configFile: false,
        parserOpts: { plugins: ["typescript", "jsx"] },
        plugins,
        sourceMaps: false,
      });

      if (!result?.code) {
        return null;
      }
      return { code: result.code, map: null };
    },
  };
}

function markdownWasmCommonjsPlugin(): Plugin {
  return {
    name: "paseo-markdown-wasm-commonjs-export",
    transform(source, id) {
      if (!id.split("?")[0].endsWith("/lib/module/web/wasm/md4c.js")) {
        return null;
      }
      const trailer = source.lastIndexOf("\nif (typeof exports === 'object'");
      if (trailer < 0) {
        throw new Error("Markdown WASM CommonJS trailer was not found");
      }
      return {
        code: `${source.slice(0, trailer)}\nexport default createMd4cModule;`,
        map: null,
      };
    },
  };
}

function reanimatedWebStyleHelpersPlugin(): Plugin {
  return {
    name: "paseo-reanimated-web-style-helpers",
    transform(_source, id) {
      if (
        !id.split("?")[0].endsWith("/lib/module/ReanimatedModule/js-reanimated/webUtils.web.js")
      ) {
        return null;
      }
      return {
        code: [
          'export { default as createReactDOMStyle } from "react-native-web/dist/exports/StyleSheet/compiler/createReactDOMStyle";',
          'export { createTransformValue, createTextShadowValue } from "react-native-web/dist/exports/StyleSheet/preprocess";',
        ].join("\n"),
        map: null,
      };
    },
  };
}

export const EXPO_ROUTER_SYMBOL_MODULES: Readonly<Record<string, string>> = {
  ExpoRoot: "expo-router/build/ExpoRoot",
  Navigator: "expo-router/build/views/Navigator",
  Redirect: "expo-router/build/link/Redirect",
  Slot: "expo-router/build/views/Navigator",
  Stack: "expo-router/build/layouts/Stack",
  router: "expo-router/build/imperative-api",
  useFocusEffect: "expo-router/build/useFocusEffect",
  useGlobalSearchParams: "expo-router/build/hooks",
  useIsFocused: "expo-router/build/useIsFocused",
  useLocalSearchParams: "expo-router/build/hooks",
  useNavigation: "expo-router/build/useNavigation",
  useNavigationContainerRef: "expo-router/build/hooks",
  usePathname: "expo-router/build/hooks",
  useRootNavigationState: "expo-router/build/hooks",
  useRouter: "expo-router/build/hooks",
  useSegments: "expo-router/build/hooks",
  withLayoutContext: "expo-router/build/layouts/withLayoutContext",
};

function expoRouterDesktopOptimizePlugin(): Plugin {
  const importPattern = /import\s*\{([^}]+)\}\s*from\s*["']expo-router["']\s*;?/g;

  return {
    name: "paseo-expo-router-desktop-optimize",
    enforce: "pre",
    resolveId(source, importer) {
      if (source === "react-native") {
        if (
          importer &&
          importer.split(path.sep).join("/").includes("/node_modules/expo-router/build/")
        ) {
          return path.resolve(appSrcRoot, "desktop/expo-router-rn-subset.mjs");
        }
        return path.resolve(appSrcRoot, "desktop/react-native-esm-shim.mjs");
      }
      return null;
    },
    transform(source, id) {
      if (id.startsWith("\0")) {
        return null;
      }
      const cleanId = id.split("?")[0];

      // Paseo always ships src/app/_layout.tsx, so the fallback DefaultNavigator in getRoutes.js
      // is unreachable; removing its static require keeps StackClient/elements/native-stack out
      // of the cold-boot entry chunk until _layout.tsx loads.
      if (cleanId.endsWith("/expo-router/build/getRoutes.js")) {
        const rewritten = source.replace(
          /require\(['"]\.\/views\/Navigator['"]\)\s*\.DefaultNavigator/,
          "function EmptyDefaultNavigator() { return null; }",
        );
        if (rewritten !== source) {
          return { code: rewritten, map: null };
        }
      }

      // expo-router/build/utils/splash.js only uses requireOptionalNativeModule, which lives in
      // expo-modules-core. Avoiding the bare "expo" import keeps Metro's Expo.fx/winter/async-require
      // polyfills out of the Vite ESM entry chunk.
      if (cleanId.endsWith("/expo-router/build/utils/splash.js")) {
        const rewritten = source.replace(
          /require\(["']expo["']\)/g,
          'require("expo-modules-core")',
        );
        if (rewritten !== source) {
          return { code: rewritten, map: null };
        }
      }

      // Convert Metro-style inline require() calls in Expo's raw TypeScript ESM sources so
      // browser/Electron renderers (nodeIntegration: false) never hit ReferenceError: require.
      if (cleanId.endsWith("/expo/src/winter/runtime.ts")) {
        return {
          code: [
            'import { ImportMetaRegistry } from "./ImportMetaRegistry";',
            'Object.defineProperty(globalThis, "__ExpoImportMetaRegistry", {',
            "  value: ImportMetaRegistry,",
            "  enumerable: false,",
            "  writable: true,",
            "});",
          ].join("\n"),
          map: null,
        };
      }
      if (cleanId.endsWith("/expo/src/async-require/fetchThenEval.web.ts")) {
        const rewritten = source.replace(
          "return require('./fetchThenEvalJs').fetchThenEvalAsync(url);",
          'return Promise.reject(new Error("Unsupported async require in Vite ESM build"));',
        );
        if (rewritten !== source) {
          return { code: rewritten, map: null };
        }
      }
      if (cleanId.endsWith("/expo/src/launch/AppRegistry.web.tsx")) {
        const rewritten = [
          'import { createRoot, hydrateRoot } from "react-dom/client";',
          'import StyleSheet from "react-native-web/dist/exports/StyleSheet";',
          'import { createSheet } from "react-native-web/dist/exports/StyleSheet/dom";',
          source
            .replace(
              "return require('react-native-web/dist/exports/StyleSheet');",
              "return StyleSheet;",
            )
            .replace(
              "const mod = require('react-native-web/dist/exports/StyleSheet/dom');\n    return mod?.createSheet ?? null;",
              "return createSheet ?? null;",
            )
            .replace("const { createRoot, hydrateRoot } = require('react-dom/client');", ""),
        ].join("\n");
        return { code: rewritten, map: null };
      }

      // Replace dev-only expo-router CJS views that pull in bottom-tabs / sitemap UI.
      if (cleanId.endsWith("/expo-router/build/views/EmptyRoute.js")) {
        return {
          code: '"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\nexports.EmptyRoute = function EmptyRoute() { return null; };\n',
          map: null,
        };
      }
      if (cleanId.endsWith("/expo-router/build/views/Sitemap.js")) {
        return {
          code: '"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\nexports.Sitemap = function Sitemap() { return null; };\nexports.getNavOptions = function getNavOptions() { return {}; };\n',
          map: null,
        };
      }
      if (cleanId.endsWith("/expo-router/build/views/Toast.js")) {
        return {
          code: '"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\nexports.Toast = function Toast() { return null; };\nexports.ToastWrapper = function ToastWrapper(props) { return props && props.children ? props.children : null; };\n',
          map: null,
        };
      }
      if (cleanId.endsWith("/expo-router/build/onboard/Tutorial.js")) {
        return {
          code: '"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\nexports.Tutorial = function Tutorial() { return null; };\n',
          map: null,
        };
      }

      if (
        !cleanId.startsWith(appSrcRoot) ||
        (!source.includes('"expo-router"') && !source.includes("'expo-router'"))
      ) {
        return null;
      }

      let changed = false;
      const rewritten = source.replace(importPattern, (fullMatch, rawSpecifiers: string) => {
        const groups = new Map<string, string[]>();
        for (const rawPart of rawSpecifiers.split(",")) {
          const part = rawPart.trim();
          if (!part) {
            continue;
          }
          if (part.startsWith("type ")) {
            continue;
          }
          const [imported, alias] = part.split(/\s+as\s+/).map((segment) => segment.trim());
          const targetModule = EXPO_ROUTER_SYMBOL_MODULES[imported];
          if (!targetModule) {
            return fullMatch;
          }
          const list = groups.get(targetModule) ?? [];
          list.push(alias ? `${imported} as ${alias}` : imported);
          groups.set(targetModule, list);
        }
        changed = true;
        if (groups.size === 0) {
          return "";
        }
        return [...groups.entries()]
          .map(
            ([mod, specifiers]) =>
              `import { ${specifiers.join(", ")} } from ${JSON.stringify(mod)};`,
          )
          .join("\n");
      });

      if (!changed) {
        return null;
      }
      return { code: rewritten, map: null };
    },
  };
}

function desktopHtmlAndPublicAssetsPlugin(): Plugin {
  let outDir = path.resolve(appRoot, "dist");
  return {
    name: "paseo-desktop-html-and-public-assets",
    configResolved(config) {
      outDir = path.resolve(appRoot, config.build.outDir);
    },
    closeBundle() {
      const generatedDesktopHtml = path.join(outDir, "desktop-index.html");
      const targetIndexHtml = path.join(outDir, "index.html");
      if (fs.existsSync(generatedDesktopHtml)) {
        fs.renameSync(generatedDesktopHtml, targetIndexHtml);
      }

      const publicDir = path.resolve(appRoot, "public");
      if (!fs.existsSync(publicDir)) {
        return;
      }
      for (const entry of fs.readdirSync(publicDir, { withFileTypes: true })) {
        if (entry.name === "index.html") {
          continue;
        }
        const srcPath = path.join(publicDir, entry.name);
        const destPath = path.join(outDir, entry.name);
        fs.cpSync(srcPath, destPath, { recursive: true, force: true });
      }
    },
  };
}

export default defineConfig({
  root: appRoot,
  base: "/",
  publicDir: false,
  plugins: [
    electronOverlayResolverPlugin(),
    expoRouterDesktopOptimizePlugin(),
    appLiteralRequireToEsmPlugin(),
    unistylesAndReactCompilerPlugin(),
    markdownWasmCommonjsPlugin(),
    reanimatedWebStyleHelpersPlugin(),
    desktopHtmlAndPublicAssetsPlugin(),
  ],
  esbuild: {
    jsx: "automatic",
    target: "es2022",
  },
  define: {
    __DEV__: "false",
    "process.env.NODE_ENV": JSON.stringify("production"),
    "process.env.EXPO_OS": JSON.stringify("web"),
    "process.env.EXPO_ROUTER_IMPORT_MODE": JSON.stringify("lazy"),
    "process.env.PASEO_WEB_PLATFORM": JSON.stringify("electron"),
    "process.env.JEST_WORKER_ID": "undefined",
    global: "globalThis",
  },
  resolve: {
    extensions: DESKTOP_EXTENSIONS,
    alias: [
      {
        find: /^@getpaseo\/relay\/e2ee$/,
        replacement: path.resolve(appRoot, "../relay/src/e2ee.ts"),
      },
      {
        find: /^@getpaseo\/relay$/,
        replacement: path.resolve(appRoot, "../relay/src/index.ts"),
      },
      { find: "@", replacement: appSrcRoot },
      {
        find: /^expo-router\/head$/,
        replacement: path.resolve(appSrcRoot, "desktop/expo-router-head-shim.tsx"),
      },
      {
        find: /^react-native\/Libraries\/Renderer\/shims\/ReactFabric$/,
        replacement: path.resolve(appSrcRoot, "desktop/react-native-fabric-shim.ts"),
      },
      {
        find: /^react-native-reanimated\/scripts\/validate-worklets-version$/,
        replacement: path.resolve(appSrcRoot, "desktop/reanimated-validate-worklets-shim.ts"),
      },
      {
        find: /^react-native-gesture-handler$/,
        replacement: path.resolve(
          resolvePackageEntry("react-native-gesture-handler"),
          "lib/module/index.js",
        ),
      },
      {
        find: /^react-native-keyboard-controller$/,
        replacement: path.resolve(
          resolvePackageEntry("react-native-keyboard-controller"),
          "lib/module/index.js",
        ),
      },
      {
        find: /^react-native-safe-area-context$/,
        replacement: path.resolve(
          resolvePackageEntry("react-native-safe-area-context"),
          "lib/module/index.js",
        ),
      },
      {
        find: /^react-native-svg$/,
        replacement: path.resolve(resolvePackageEntry("react-native-svg"), "lib/module/index.js"),
      },
      {
        find: /^@gorhom\/bottom-sheet$/,
        replacement: path.resolve(
          resolvePackageEntry("@gorhom/bottom-sheet"),
          "lib/module/index.js",
        ),
      },
      {
        find: /^@floating-ui\/react-native$/,
        replacement: path.resolve(
          resolvePackageEntry("@floating-ui/react-native"),
          "dist/floating-ui.react-native.esm.js",
        ),
      },
      {
        find: /^@react-native-async-storage\/async-storage$/,
        replacement: path.resolve(
          resolvePackageEntry("@react-native-async-storage/async-storage"),
          "lib/module/index.js",
        ),
      },
      { find: "react", replacement: resolvePackageEntry("react") },
      { find: "react-dom", replacement: resolvePackageEntry("react-dom") },
    ],
  },
  worker: {
    format: "es",
    plugins: () => [
      {
        name: "paseo-worker-no-dom-decode",
        enforce: "pre",
        resolveId(source) {
          // decode-named-character-reference's browser export calls document.createElement("i")
          // at module evaluation time, which throws ReferenceError in Dedicated Web Workers.
          if (source === "decode-named-character-reference") {
            return path.resolve(
              resolvePackageEntry("decode-named-character-reference"),
              "index.js",
            );
          }
          return null;
        },
      },
    ],
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    minify: "esbuild",
    sourcemap: false,
    assetsInlineLimit: 4096,
    rollupOptions: {
      input: path.resolve(appRoot, "desktop-index.html"),
      treeshake: {
        moduleSideEffects(id) {
          const normalized = id.split(path.sep).join("/");
          if (
            normalized.includes("/react-native-web/dist/") ||
            normalized.endsWith("/src/desktop/react-native-esm-shim.mjs")
          ) {
            return false;
          }
          return true;
        },
      },
      onwarn(warning, warn) {
        if (warning.code === "MODULE_LEVEL_DIRECTIVE") {
          return;
        }
        warn(warning);
      },
    },
  },
});
