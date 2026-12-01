import { runPluginClientBundle } from "./evaluate";

export type PluginBundleEvaluator = typeof runPluginClientBundle;

export function getPluginBundleEvaluator(): PluginBundleEvaluator {
  return runPluginClientBundle;
}

export async function preparePluginEvaluator(): Promise<void> {}
