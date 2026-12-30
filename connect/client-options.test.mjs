import { afterEach, expect, test, vi } from "vitest";
import { clientOptions, desktopOptions, editorOptions } from "./client-options.mjs";
import { defaults, gatewayRoot, transport } from "./extension/transport.mjs";
import access from "../shared/access.json" with { type: "json" };
import bundled from "./extension/access.json" with { type: "json" };
import manifest from "./extension/manifest.json" with { type: "json" };
import desktop from "./desktop/package.json" with { type: "json" };
import plugin from "../package.json" with { type: "json" };

afterEach(() => vi.unstubAllGlobals());

test("packaged clients agree with the shared channel registry, shortcut and release", () => {
  expect(bundled).toEqual(access);
  expect(manifest.version).toBe(plugin.version);
  expect(desktop.version).toBe(plugin.version);
  expect(manifest.commands._execute_action.suggested_key).toEqual(defaults.extensionKeys);
  expect(clientOptions({})).toEqual({
    url: "http://" + access.local.host + ":" + access.local.port,
    timeout: defaults.timeoutMs,
    discovery: defaults.discoveryMs,
  });
  expect(desktopOptions({}).shortcut).toBe(defaults.hotkey);
  expect(desktopOptions({ PASEO_GATEWAY_SHORTCUT: "off" }).shortcut).toBe("");
  expect(desktopOptions({ PASEO_GATEWAY_SHORTCUT: " Ctrl+F9 " }).shortcut).toBe("Ctrl+F9");
});

test("editor options accept a custom HTTPS prefix, timeout and bounded session history", () => {
  expect(
    editorOptions({
      PASEO_GATEWAY_URL: "https://workbench.example.org/team/v1/",
      PASEO_GATEWAY_TIMEOUT_MS: "42000",
      PASEO_GATEWAY_DISCOVERY_MS: "2000",
      PASEO_ACP_MAX_SESSIONS: "8",
      PASEO_ACP_HISTORY_MESSAGES: "16",
      PASEO_ACP_HISTORY_CHARS: "1024",
    }),
  ).toEqual({
    url: "https://workbench.example.org/team",
    timeout: 42000,
    discovery: 2000,
    maxSessions: 8,
    historyMessages: 16,
    historyChars: 1024,
  });
  for (const value of ["0", "-1", "abc", "0.1", "Infinity", "2147483648"])
    expect(() => clientOptions({ PASEO_GATEWAY_TIMEOUT_MS: value })).toThrow();
  expect(() =>
    editorOptions({ PASEO_ACP_MAX_SESSIONS: String(defaults.limits.maxSessions + 1) }),
  ).toThrow();
  expect(() => gatewayRoot("http://external.example.org")).toThrow();
  expect(() => gatewayRoot("https://example.org/path?key=fixture")).toThrow();
  expect(() => gatewayRoot("invalid-input")).toThrow("Invalid gateway URL");
});

test("client URLs use the scoped prefix, preserving the deployment path and refusing redirects", async () => {
  const fetchMock = vi.fn(async () => Response.json({ data: [{ id: "demo" }] }));
  vi.stubGlobal("fetch", fetchMock);
  const root = "https://gateway.example.org/dept";
  for (const [channel, profile] of Object.entries(bundled.channels)) {
    const options = { url: root, key: "fixture", channel };
    if (profile.protocol !== "chat") {
      expect(() => transport(options)).toThrow();
      continue;
    }
    expect(await transport(options).models()).toEqual(["demo"]);
    expect(fetchMock).toHaveBeenLastCalledWith(
      root + profile.prefix + "/v1/models",
      expect.objectContaining({ credentials: "omit", redirect: "error", cache: "no-store" }),
    );
  }
});
