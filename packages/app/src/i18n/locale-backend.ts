import type { BackendModule, ResourceKey } from "i18next";

// Literal requires keep every locale bundled for offline native use while
// evaluating each resource module only when selected.
export function createLocaleBackend(englishResource: ResourceKey): BackendModule {
  return {
    type: "backend",
    init() {},
    read(language, _namespace, callback) {
      switch (language) {
        case "en":
          callback(null, englishResource);
          return;
        case "ar":
          callback(null, require("./resources/ar").ar);
          return;
        case "es":
          callback(null, require("./resources/es").es);
          return;
        case "fr":
          callback(null, require("./resources/fr").fr);
          return;
        case "ja":
          callback(null, require("./resources/ja").ja);
          return;
        case "ko":
          callback(null, require("./resources/ko").ko);
          return;
        case "pt-BR":
          callback(null, require("./resources/pt-BR").ptBR);
          return;
        case "ru":
          callback(null, require("./resources/ru").ru);
          return;
        case "zh-CN":
          callback(null, require("./resources/zh-CN").zhCN);
          return;
        default:
          callback(null, undefined);
      }
    },
  };
}
