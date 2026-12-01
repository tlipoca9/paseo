import type { runPluginClientBundle } from "./evaluate";
import { prepareLucideCatalog } from "./lucide-catalog";

export type PluginBundleEvaluator = typeof runPluginClientBundle;

let loadedEvaluator: PluginBundleEvaluator | null = null;
let inflightLoad: Promise<void> | null = null;

export function getPluginBundleEvaluator(): PluginBundleEvaluator {
  if (!loadedEvaluator) {
    throw new Error("Plugin evaluator was not prepared before installing a plugin catalog");
  }
  return loadedEvaluator;
}

export function preparePluginEvaluator(): Promise<void> {
  if (loadedEvaluator) {
    return Promise.resolve();
  }
  if (!inflightLoad) {
    inflightLoad = Promise.all([import("./evaluate"), prepareLucideCatalog()])
      .then(([evaluateModule]) => {
        loadedEvaluator = evaluateModule.runPluginClientBundle;
        return undefined;
      })
      .catch((error: unknown) => {
        inflightLoad = null;
        throw error;
      });
  }
  return inflightLoad;
}
