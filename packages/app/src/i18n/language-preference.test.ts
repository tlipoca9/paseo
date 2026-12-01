import { describe, expect, it } from "vitest";
import {
  getAppLanguagePreference,
  parseStoredAppLanguagePreference,
  publishAppLanguagePreference,
} from "./language-preference";

describe("app language preference store", () => {
  it("parses valid persisted language settings and falls back to system on invalid input", () => {
    expect(parseStoredAppLanguagePreference(null)).toBe("system");
    expect(parseStoredAppLanguagePreference("")).toBe("system");
    expect(parseStoredAppLanguagePreference("{not-json")).toBe("system");
    expect(parseStoredAppLanguagePreference(JSON.stringify({ language: "xx-INVALID" }))).toBe(
      "system",
    );
    expect(parseStoredAppLanguagePreference(JSON.stringify({ language: "zh-CN" }))).toBe("zh-CN");
    expect(parseStoredAppLanguagePreference(JSON.stringify({ language: "ja" }))).toBe("ja");
  });

  it("updates current language via publishAppLanguagePreference", () => {
    publishAppLanguagePreference("fr");
    expect(getAppLanguagePreference()).toBe("fr");
    publishAppLanguagePreference("system");
    expect(getAppLanguagePreference()).toBe("system");
  });
});
