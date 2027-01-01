import { describe, expect, test, vi } from "vitest";
import manifest from "../paseo-plugin.json";
import access from "../shared/access.json";
import { channels } from "../shared/access-config";
import { connectionGuide, guideText } from "./connection-guide.mjs";
import { codexSyncFeedback, translateDiagnostic } from "./diagnostics";
import { messages, type Translate } from "./messages";

const locales = ["en", "zh-CN", "ja", "ko", "es", "fr", "pt-BR", "ru", "ar"];

interface Resource {
  readonly [key: string]: string | Resource;
}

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

function guideTranslator(locale: string) {
  const catalog = flatten(messages.resources[locale]);
  return (key: string, values: Record<string, string>) => {
    const template = catalog.get(key);
    if (!template) throw Error(locale + " missing " + key);
    return template.replace(/{{(\w+)}}/g, (_, name) => values[name]);
  };
}

describe("plugin translations", () => {
  test("each localized channel includes usable setup, verification, examples and troubleshooting", () => {
    for (const locale of locales) {
      const translate = guideTranslator(locale);
      for (const channel of channels) {
        const guide = connectionGuide(
          channel,
          "https://gateway.example.org/team",
          access,
          translate,
        );
        if (!guide) throw Error(channel);
        expect(guide.steps.length).toBeGreaterThan(0);
        expect(guide.examples.length).toBeGreaterThan(0);
        expect(guide.troubleshooting.length).toBeGreaterThan(0);
        expect(new Set(guide.examples.map((e) => e.label)).size).toBe(guide.examples.length);
        for (const example of guide.examples) {
          const text = guideText(guide, example, "https://example.org/clients");
          expect(text).not.toMatch(/{{\w+}}|\bundefined\b|sk-pa-[\w-]+/);
          expect(text).toContain(guide.verify);
          expect(text).toContain(guide.troubleLabel);
          for (const tip of guide.troubleshooting) expect(text).toContain(tip);
          expect(text).toContain(example.hint);
          if (example.language === "json") expect(JSON.parse(example.code)).toBeTruthy();
        }
      }
    }
  });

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

  test("lists translated names, descriptions and the Chinese gallery in the manifest", () => {
    expect(manifest.name.trim()).not.toBe("");
    expect(manifest.description.trim()).not.toBe("");
    expect(Object.keys(manifest.translations).sort()).toEqual(locales.slice(1).sort());
    for (const [locale, translation] of Object.entries(manifest.translations)) {
      expect(Intl.getCanonicalLocales(locale)).toEqual([locale]);
      expect(Object.keys(translation).sort()).toEqual(
        locale === "zh-CN" ? ["description", "media", "name"] : ["description", "name"],
      );
      expect(translation.name.trim()).not.toBe("");
      expect(translation.description.trim()).not.toBe("");
    }
    expect(manifest.requirements.paseo).toBe(">=0.21.4");
  });

  test("offers the same four feature previews as public images in both gallery languages", () => {
    const features = ["screenshot", "checkin", "models", "gateway"];
    for (const [suffix, media] of [
      ["", manifest.media],
      [".zh-CN", manifest.translations["zh-CN"].media],
    ] as const) {
      expect(media).toHaveLength(features.length);
      expect(
        media.map((source) => {
          const url = new URL(source);
          expect(url.protocol).toBe("https:");
          return url.pathname.split("/").at(-1);
        }),
      ).toEqual(features.map((feature) => feature + suffix + ".png"));
    }
  });

  test("translates the remote Codex status and preserves the account identity", () => {
    const t = vi.fn<Translate>().mockReturnValue("localized");
    const message =
      "Work · Model requests use Center (codex). Files and commands run on this host.";
    expect(translateDiagnostic(t, message, "Work")).toBe("Work · localized");
    expect(t).toHaveBeenCalledWith("diagnostics.modelRequestsUseFilesAndCommandsRun", {
      hostLabel: "Center",
      providerId: "codex",
    });
    expect(translateDiagnostic(t, "Work · Personal", "Work")).toBe("Work · Personal");
  });

  test("names the Paseo bridge host and localizes connection failures", () => {
    expect(placeholders(messages.resources.en.manager.codexPaseoVia)).toEqual(["host"]);
    const t = vi.fn<Translate>().mockReturnValue("localized");
    const error =
      "Could not establish the Codex bridge. Check plugin versions, host permissions and connections.";
    expect(translateDiagnostic(t, error)).toBe("localized");
    expect(t).toHaveBeenCalledWith("diagnostics.codexBridgeFailed");
  });

  test.each([
    ["Checking sign-in status…", "checkingSignIn"],
    [
      "Could not prepare the account directory. Check the path and permissions.",
      "accountDirectoryFailed",
    ],
    [
      "Could not verify this account. Check its configuration and refresh.",
      "accountInspectionFailed",
    ],
    [
      "Could not repair the remote account setup. Check permissions and the plugin runtime on that host.",
      "remoteRepairFailed",
    ],
  ])("localizes account loading diagnostics for %s", (message, key) => {
    const t = vi.fn<Translate>().mockReturnValue("localized");
    expect(translateDiagnostic(t, message)).toBe("localized");
    expect(t).toHaveBeenCalledWith(`diagnostics.${key}`);
  });

  test("distinguishes failed, pending, ready and unrelated hosts after a Codex login", () => {
    const t = vi.fn<Translate>().mockReturnValue("localized");
    const hosts = [
      { serverId: "a", label: "Office" },
      { serverId: "b", label: "Home" },
    ];
    const empty = { refreshedHosts: [], failedHosts: [] };
    expect(codexSyncFeedback(t, hosts, empty)).toBeNull();
    expect(t).not.toHaveBeenCalled();
    expect(
      codexSyncFeedback(t, hosts, {
        refreshedHosts: ["a"],
        pendingHosts: ["b"],
        failedHosts: ["unknown"],
      }),
    ).toEqual({ variant: "error", message: "localized\nlocalized\nlocalized" });
    expect(t).toHaveBeenCalledWith("manager.codexSyncFailed", { hosts: "unknown" });
    expect(t).toHaveBeenCalledWith("manager.codexSyncPending", { hosts: "Home" });
    expect(t).toHaveBeenCalledWith("manager.codexSyncReady", { hosts: "Office" });
    expect(codexSyncFeedback(t, hosts, { ...empty, pendingHosts: ["b"] })?.variant).toBe("warning");
    expect(codexSyncFeedback(t, hosts, { ...empty, refreshedHosts: ["a"] })?.variant).toBe(
      "success",
    );
  });

  test.each([
    [
      "Saved settings for codex-work, but readiness is not verified.",
      "diagnostics.codexReadinessUnverified",
    ],
    [
      "Saved settings for codex-work, but readiness is not verified (loading).",
      "diagnostics.codexReadinessLoading",
    ],
  ])("localizes the Codex readiness warning %s", (warning, key) => {
    const t = vi.fn<Translate>().mockReturnValue("localized");
    expect(translateDiagnostic(t, warning)).toBe("localized");
    expect(t).toHaveBeenCalledWith(key, { provider: "codex-work" });
  });

  test.each([
    [
      "Aliyun has no SSH alias for IDC. Configure SSH access for the Paseo user on Aliyun, then retry.",
      "codexSourceNoAlias",
    ],
    [
      "Aliyun could not connect to IDC over SSH. Check the SSH alias, trusted host key and login permissions on Aliyun.",
      "codexSourceSshFailed",
    ],
    [
      "SSH from Aliyun did not identify IDC (srv_example). Verify the source host and Docker access.",
      "codexSourceMismatch",
    ],
  ])("localizes host-specific SSH diagnostics for %s", (error, key) => {
    const t = vi.fn<Translate>().mockReturnValue("translated");
    expect(translateDiagnostic(t, error)).toBe("translated");
    expect(t).toHaveBeenCalledWith(
      `diagnostics.${key}`,
      expect.objectContaining({ target: "Aliyun", label: "IDC" }),
    );
  });

  test("translates recognized RPC diagnostics and preserves external errors", () => {
    const t = vi.fn<Translate>().mockReturnValue("Localized diagnostic");
    expect(
      translateDiagnostic(
        t,
        "The Qoder account returned 0 available models. Sign out and switch to a working account, or enter QODER_PERSONAL_ACCESS_TOKEN in Edit.",
      ),
    ).toBe("Localized diagnostic");
    expect(t).toHaveBeenCalledWith(expect.any(String), {
      badge: "Qoder",
      tokenEnvKey: "QODER_PERSONAL_ACCESS_TOKEN",
    });
    t.mockClear();
    expect(translateDiagnostic(t, "Example CLI exited with status 127")).toBe(
      "Example CLI exited with status 127",
    );
    expect(t).not.toHaveBeenCalled();
  });
});
