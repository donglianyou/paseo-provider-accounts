import { describe, expect, test, vi } from "vitest";
import manifest from "../paseo-plugin.json";
import { translateDiagnostic } from "./diagnostics";
import { messages, type Translate } from "./messages";

const locales = ["en", "zh-CN", "ja", "ko", "es", "fr", "pt-BR", "ru", "ar"];

type Resource = { readonly [key: string]: string | Resource };

function flatten(resource: Resource, parent = ""): Map<string, string> {
  const entries = new Map<string, string>();
  for (const [key, value] of Object.entries(resource)) {
    const path = parent ? `${parent}.${key}` : key;
    if (typeof value === "string") {
      entries.set(path, value);
    } else {
      for (const [child, text] of flatten(value, path)) entries.set(child, text);
    }
  }
  return entries;
}

function placeholders(value: string): string[] {
  return [...value.matchAll(/{{(\w+)}}/g)].map((match) => match[1]).sort();
}

describe("plugin translations", () => {
  test("ships the full runtime catalog for each canonical Paseo locale", () => {
    expect(Object.keys(messages.resources).sort()).toEqual([...locales].sort());
    const english = flatten(messages.resources.en);
    for (const locale of locales) {
      expect(Intl.getCanonicalLocales(locale)).toEqual([locale]);
      const entries = flatten(messages.resources[locale]);
      expect([...entries.keys()].sort(), locale).toEqual([...english.keys()].sort());
      for (const [key, source] of english) {
        const value = entries.get(key)!;
        expect(value.trim(), `${locale}: ${key}`).not.toBe("");
        expect(placeholders(value), `${locale}: ${key}`).toEqual(placeholders(source));
      }
    }
    expect(messages.message("navigation.title")).toBeDefined();
    expect(messages.message("account.modelCount", { length: 2 })).toBeDefined();
  });

  test("lists only translated names and descriptions in the manifest", () => {
    expect(manifest.name.trim()).not.toBe("");
    expect(manifest.description.trim()).not.toBe("");
    expect(Object.keys(manifest.translations).sort()).toEqual(locales.slice(1).sort());
    for (const [locale, translation] of Object.entries(manifest.translations)) {
      expect(Intl.getCanonicalLocales(locale)).toEqual([locale]);
      expect(Object.keys(translation).sort()).toEqual(["description", "name"]);
      expect(translation.name.trim()).not.toBe("");
      expect(translation.description.trim()).not.toBe("");
    }
    expect(manifest.requirements.paseo).toBe(">=0.15.0");
    expect(manifest).not.toHaveProperty("media", []);
  });

  test("translates recognized RPC diagnostics and preserves external errors", () => {
    const t = vi.fn<Translate>().mockReturnValue("Localized diagnostic");
    expect(translateDiagnostic(t, "The Qoder account returned 0 available models. Sign out and switch to a working account, or enter QODER_PERSONAL_ACCESS_TOKEN in Edit."))
      .toBe("Localized diagnostic");
    expect(t).toHaveBeenCalledWith(expect.any(String), {
      badge: "Qoder",
      tokenEnvKey: "QODER_PERSONAL_ACCESS_TOKEN",
    });
    t.mockClear();
    expect(translateDiagnostic(t, "Example CLI exited with status 127")).toBe("Example CLI exited with status 127");
    expect(t).not.toHaveBeenCalled();
  });
});
