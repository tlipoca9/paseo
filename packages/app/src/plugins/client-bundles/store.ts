import type {
  PluginClientBundle,
  PluginClientBundleStore,
} from "@getpaseo/client/internal/daemon-client";

/** Each adapter is scoped to one host. Writes publish a complete file/record atomically. */
export interface PluginBundleFiles {
  list(): Promise<string[]>;
  read(name: string): Promise<string>;
  writeAtomic(name: string, contents: string): Promise<void>;
  remove(name: string): Promise<void>;
  /** Optional transactional whole-host replace for backends that support atomic multi-key writes. */
  replaceAll?(entries: ReadonlyMap<string, string>, verified: ReadonlySet<string>): Promise<void>;
}

export function createPluginClientBundleStore(
  files: PluginBundleFiles,
  sha256: (contents: string) => Promise<string>,
): PluginClientBundleStore {
  const verified = new Set<string>();
  const filename = (bundle: PluginClientBundle) =>
    `${encodeURIComponent(bundle.id)}.${bundle.clientBundleHash}.js`;
  return {
    async load() {
      const names = await files.list();
      const existing = new Set(names);
      for (const name of verified) {
        if (!existing.has(name)) verified.delete(name);
      }
      const bundles: PluginClientBundle[] = [];
      for (const name of names) {
        try {
          const match = /^(.*)\.([a-f0-9]{64})\.js$/.exec(name);
          if (!match) continue;
          const id = decodeURIComponent(match[1]!);
          const clientBundleHash = match[2]!;
          const clientBundle = await files.read(name);
          if ((await sha256(clientBundle)) !== clientBundleHash) continue;
          verified.add(name);
          bundles.push({ id, clientBundleHash, clientBundle });
        } catch {
          // Missing, unreadable or corrupt files are cache misses, never executable code.
        }
      }
      return bundles;
    },
    async replace(bundles) {
      const entries = new Map<string, string>();
      for (const bundle of bundles) {
        entries.set(filename(bundle), bundle.clientBundle);
      }
      if (files.replaceAll) {
        await files.replaceAll(entries, verified);
        verified.clear();
        for (const name of entries.keys()) verified.add(name);
        return;
      }
      const existing = new Set(await files.list());
      for (const name of verified) {
        if (!existing.has(name)) verified.delete(name);
      }
      for (const [name, contents] of entries) {
        if (verified.has(name)) continue;
        await files.writeAtomic(name, contents);
        verified.add(name);
      }
      for (const name of await files.list()) {
        if (entries.has(name)) continue;
        await files.remove(name);
        verified.delete(name);
      }
    },
  };
}
