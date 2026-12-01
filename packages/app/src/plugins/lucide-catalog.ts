import * as LucideIcons from "lucide-react-native";

export type LucideCatalog = Record<string, unknown>;

export function getLucideCatalog(): LucideCatalog {
  return LucideIcons;
}

export async function prepareLucideCatalog(): Promise<void> {}
