import type { BackendModule, ResourceKey } from "i18next";

type LocaleResourceLoader = () => Promise<ResourceKey>;

const LOCALE_LOADERS: Readonly<Record<string, LocaleResourceLoader>> = {
  ar: () => import("./resources/ar").then((mod) => mod.ar),
  es: () => import("./resources/es").then((mod) => mod.es),
  fr: () => import("./resources/fr").then((mod) => mod.fr),
  ja: () => import("./resources/ja").then((mod) => mod.ja),
  ko: () => import("./resources/ko").then((mod) => mod.ko),
  "pt-BR": () => import("./resources/pt-BR").then((mod) => mod.ptBR),
  ru: () => import("./resources/ru").then((mod) => mod.ru),
  "zh-CN": () => import("./resources/zh-CN").then((mod) => mod.zhCN),
};

async function deliverLocaleResource(
  pending: Promise<ResourceKey>,
  callback: (error: Error | null, resource: ResourceKey | false) => void,
): Promise<void> {
  try {
    const resource = await pending;
    callback(null, resource);
  } catch (error: unknown) {
    callback(error instanceof Error ? error : new Error(String(error)), false);
  }
}

// Dynamic imports split each non-English locale into its own ESM chunk so
// desktop and web cold starts only load English plus the active locale.
export function createLocaleBackend(englishResource: ResourceKey): BackendModule {
  const inflight = new Map<string, Promise<ResourceKey>>();

  return {
    type: "backend",
    init() {},
    read(language, _namespace, callback) {
      if (language === "en") {
        callback(null, englishResource);
        return;
      }

      const loader = LOCALE_LOADERS[language];
      if (!loader) {
        callback(null, undefined);
        return;
      }

      let pending = inflight.get(language);
      if (!pending) {
        pending = loader().catch((error: unknown) => {
          inflight.delete(language);
          throw error;
        });
        inflight.set(language, pending);
      }

      void deliverLocaleResource(pending, callback);
    },
  };
}
