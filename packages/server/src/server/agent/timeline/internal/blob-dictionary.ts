import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const DEFAULT_TIMELINE_BLOB_DICT_VERSION = 1;
export const TIMELINE_BLOB_DICT_BYTES = 65_536;
export const TIMELINE_BLOB_DICT_MAGIC = 0xec30a437;

/** Immutable versioned registry of Zstd dictionaries. Historical versions are never replaced. */
export interface TimelineBlobDictionaryRegistry {
  readonly activeVersion: number;
  get(version: number): Uint8Array | undefined;
  versions(): readonly number[];
}

export interface TimelineBlobDictionaryRegistryInput {
  activeVersion: number;
  dictionaries: ReadonlyMap<number, Uint8Array>;
}

let cachedBundledRegistry: TimelineBlobDictionaryRegistry | undefined;

export function resolveBundledTimelineBlobDictionaryPath(version: 1 = 1): string {
  return fileURLToPath(new URL(`./assets/timeline-v${version}.zstd.dict`, import.meta.url));
}

export function createTimelineBlobDictionaryRegistry(
  input: TimelineBlobDictionaryRegistryInput,
): TimelineBlobDictionaryRegistry {
  const entries = new Map<number, Uint8Array>();
  for (const [version, bytes] of input.dictionaries) {
    if (!Number.isInteger(version) || version <= 0) {
      throw new RangeError(`Dictionary version must be a positive integer, got ${version}`);
    }
    if (bytes.byteLength === 0) {
      throw new RangeError(`Dictionary version ${version} must not be empty`);
    }
    entries.set(version, bytes);
  }
  if (input.activeVersion !== 0 && !entries.has(input.activeVersion)) {
    throw new RangeError(
      `Active dictionary version ${input.activeVersion} is not registered in the dictionary registry`,
    );
  }
  const orderedVersions = Object.freeze([...entries.keys()].sort((a, b) => a - b));
  return {
    activeVersion: input.activeVersion,
    get(version: number): Uint8Array | undefined {
      return entries.get(version);
    },
    versions(): readonly number[] {
      return orderedVersions;
    },
  };
}

/**
 * Loads and validates the bundled immutable Zstd dictionary assets once per process.
 */
export function loadBundledTimelineBlobDictionaries(): TimelineBlobDictionaryRegistry {
  if (cachedBundledRegistry) return cachedBundledRegistry;
  const dictPath = resolveBundledTimelineBlobDictionaryPath(1);
  const bytes = readFileSync(dictPath);
  validateBundledZstdDictionary(bytes, 1, dictPath);
  cachedBundledRegistry = createTimelineBlobDictionaryRegistry({
    activeVersion: DEFAULT_TIMELINE_BLOB_DICT_VERSION,
    dictionaries: new Map([[1, bytes]]),
  });
  return cachedBundledRegistry;
}

function validateBundledZstdDictionary(bytes: Uint8Array, version: number, filePath: string): void {
  if (bytes.byteLength !== TIMELINE_BLOB_DICT_BYTES) {
    throw new Error(
      `Bundled Zstd dictionary v${version} at ${filePath} has ${bytes.byteLength} bytes; expected ${TIMELINE_BLOB_DICT_BYTES}`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== TIMELINE_BLOB_DICT_MAGIC) {
    throw new Error(
      `Bundled Zstd dictionary v${version} at ${filePath} has invalid magic 0x${magic.toString(16)}`,
    );
  }
}
