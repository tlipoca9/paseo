export const DESKTOP_ENTRY_MAX_UNCOMPRESSED_BYTES: number;
export const DESKTOP_ENTRY_MAX_BROTLI_BYTES: number;

export interface DesktopChunkMetric {
  file: string;
  uncompressedBytes: number;
  brotliBytes: number;
}

export interface DesktopBundleReport {
  distDir: string;
  entryFile: string;
  entryFiles: string[];
  entryChunkMetrics: DesktopChunkMetric[];
  entryUncompressedBytes: number;
  entryBrotliBytes: number;
  lazyChunkCount: number;
  topLazyChunks: DesktopChunkMetric[];
  hasMermaidSandboxHtml: boolean;
  forbiddenMatches: string[];
  workerForbiddenMatches: string[];
}

export interface DesktopBundleBudgetResult {
  ok: boolean;
  violations: string[];
  report: DesktopBundleReport;
}

export function analyzeDesktopBundle(distDir: string): DesktopBundleReport;
export function verifyDesktopBundleBudget(distDir: string): DesktopBundleBudgetResult;
