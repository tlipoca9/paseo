import { useSyncExternalStore } from "react";
import { APP_SETTINGS_KEY } from "@/hooks/use-settings/keys";
import { parseAppLanguage, type AppLanguage } from "./locales";

const listeners = new Set<() => void>();
let currentLanguage: AppLanguage | null = null;

export function parseStoredAppLanguagePreference(raw: string | null): AppLanguage {
  if (!raw) {
    return "system";
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && "language" in parsed) {
      return parseAppLanguage(parsed.language) ?? "system";
    }
  } catch {
    // Corrupt localStorage JSON falls back to the system language preference.
    return "system";
  }
  return "system";
}

function readInitialLanguage(): AppLanguage {
  if (typeof window === "undefined" || !window.localStorage) {
    return "system";
  }
  try {
    return parseStoredAppLanguagePreference(window.localStorage.getItem(APP_SETTINGS_KEY));
  } catch {
    // Storage access can throw in restricted contexts; fall back to system.
    return "system";
  }
}

export function getAppLanguagePreference(): AppLanguage {
  if (currentLanguage === null) {
    currentLanguage = readInitialLanguage();
  }
  return currentLanguage;
}

export function publishAppLanguagePreference(language: AppLanguage): void {
  if (currentLanguage === language) {
    return;
  }
  currentLanguage = language;
  for (const listener of listeners) {
    listener();
  }
}

function subscribeLanguagePreference(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useAppLanguagePreference(): AppLanguage {
  return useSyncExternalStore(
    subscribeLanguagePreference,
    getAppLanguagePreference,
    getAppLanguagePreference,
  );
}
