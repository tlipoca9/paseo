export type LucideCatalog = Record<string, unknown>;

let loadedCatalog: LucideCatalog | null = null;
let inflightCatalog: Promise<void> | null = null;

export function getLucideCatalog(): LucideCatalog | null {
  return loadedCatalog;
}

export function prepareLucideCatalog(): Promise<void> {
  if (loadedCatalog) {
    return Promise.resolve();
  }
  if (!inflightCatalog) {
    inflightCatalog = import("lucide-react-native")
      .then((mod) => {
        loadedCatalog = mod;
        return undefined;
      })
      .catch((error: unknown) => {
        inflightCatalog = null;
        throw error;
      });
  }
  return inflightCatalog;
}
