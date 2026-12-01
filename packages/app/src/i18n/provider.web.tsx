import { type ReactNode, useMemo } from "react";
import { I18nextProvider } from "react-i18next";
import { i18n } from "./i18next";
import { useAppLanguagePreference } from "./language-preference";
import { resolveSupportedLocale } from "./locales";
import { ensureI18nLanguageForRender } from "./sync-language";

interface I18nProviderProps {
  children: ReactNode;
}

function getWebSystemLocales(): string[] {
  if (typeof navigator !== "undefined" && navigator.languages.length > 0) {
    return [...navigator.languages];
  }
  return [];
}

export function I18nProvider({ children }: I18nProviderProps) {
  const language = useAppLanguagePreference();
  const systemLocales = useMemo(() => getWebSystemLocales(), []);
  const locale = resolveSupportedLocale(language, systemLocales);

  ensureI18nLanguageForRender(locale, i18n);

  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}
