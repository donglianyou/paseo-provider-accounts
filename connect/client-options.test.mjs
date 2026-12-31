import { afterEach, expect, test, vi } from "vitest";
import { connectionGuide, guideText } from "../client/connection-guide.mjs";
import english from "../client/locales/en.json" with { type: "json" };
import { clientOptions, desktopOptions, editorOptions } from "./client-options.mjs";
import { defaults, gatewayRoot, transport } from "./extension/transport.mjs";
import access from "../shared/access.json" with { type: "json" };
import bundled from "./extension/access.json" with { type: "json" };
import manifest from "./extension/manifest.json" with { type: "json" };
import desktop from "./desktop/package.json" with { type: "json" };
import plugin from "../package.json" with { type: "json" };

afterEach(() => vi.unstubAllGlobals());

const gatewayExample = "https://gateway.example.net/team/tools";
const dictionary = (key, params) => {
  const [group, id] = key.split(".");
  return english[group][id].replace(/{{(\w+)}}/g, (_, name) => params[name]);
};
function instructions(channel, url = gatewayExample, config = access) {
  return connectionGuide(channel, url, config, dictionary);
}

test("guide formats preserve proxy paths and distinguish base URLs from full API endpoints", () => {
  const guide = instructions("api", gatewayExample + "/");
  const [chat, responses, messages, powershell, curl] = guide.examples;
  const base = gatewayExample + "/v1";
  expect(guide.address).toBe(base);
  expect([chat, responses, messages].map((x) => x.endpoint)).toEqual([
    base + "/chat/completions",
    base + "/responses",
    base + "/messages",
  ]);
  expect(messages.address).toBe(gatewayExample);
  expect(JSON.parse(chat.code)).toMatchObject({
    model: "<MODEL_ID>",
    messages: [{ role: "user" }],
  });
  expect(JSON.parse(responses.code)).toHaveProperty("input");
  expect(JSON.parse(messages.code).max_tokens).toBeGreaterThan(0);
  for (const example of [powershell, curl]) {
    expect(example.code).toContain(base + "/models");
    expect(example.code).not.toContain("/v1/v1");
    expect(example.method).toBe("GET");
  }
  expect(powershell.code).toContain("Read-Host");
  expect(powershell.code).toContain("-AsSecureString");
  expect(curl.code).toContain("PASEO_GATEWAY_KEY");
  expect(curl.code).toContain("curl -fsS -H @-");
  expect(curl.code).not.toMatch(/curl .*PASEO_GATEWAY_KEY/);
});

test("MCP single entry, wrapper, VS Code and Codex settings describe the same server", () => {
  const custom = structuredClone(access);
  custom.channels.mcp.prefix = "/tools-bridge";
  const guide = instructions("mcp", gatewayExample, custom);
  const [file, single, editor, terminal, config] = guide.examples;
  const entry = JSON.parse(single.code);
  expect(entry).toEqual({
    type: "http",
    url: gatewayExample + "/tools-bridge",
    headers: { Authorization: "Bearer <MCP_KEY>" },
  });
  expect(JSON.parse(file.code)).toEqual({ mcpServers: { paseo_models: entry } });
  const { inputs, servers } = JSON.parse(editor.code);
  expect(inputs[0]).toMatchObject({ type: "promptString", password: true });
  expect(servers.paseo_models.url).toBe(entry.url);
  expect(servers.paseo_models.headers.Authorization).toBe("Bearer ${input:" + inputs[0].id + "}");
  expect(terminal.code).toContain("-AsSecureString");
  expect(terminal.code).toContain("finally");
  for (const example of [terminal, config]) {
    expect(example.code).toContain(entry.url);
    expect(example.code).toContain("PASEO_MCP_KEY");
    expect(example.code).not.toContain("<MCP_KEY>");
  }
});

test("companion instructions take the root URL, existing file layout and configured shortcuts", () => {
  const custom = structuredClone(access);
  custom.clients.hotkey = "Control+Shift+Q";
  custom.clients.extensionKeys = { default: "Ctrl+Shift+D", mac: "Command+Shift+D" };
  const source = "https://docs.example.org/custom/clients";
  for (const channel of ["sdk", "desktop", "acp", "extension"]) {
    const guide = instructions(channel, gatewayExample, custom);
    expect(guide.address).toBe(gatewayExample);
    expect(guide.source).toBe(true);
    for (const example of guide.examples) {
      const text = guideText(guide, example, source);
      expect(text).toContain(source);
      expect(text).toContain(example.code);
      expect(text).toContain(guide.verify);
      expect(text).toContain(gatewayExample);
      expect(text).not.toContain(gatewayExample + "/" + channel);
    }
  }
  const ide = JSON.parse(instructions("acp").examples[1].code);
  expect(ide.command).toBe("node");
  expect(ide.args).toHaveLength(1);
  expect(ide.args[0]).toContain("connect/acp.mjs");
  expect(editorOptions(ide.env).url).toBe(gatewayExample);
  expect(instructions("desktop", gatewayExample, custom).steps.join(" ")).toContain(
    custom.clients.hotkey,
  );
  const extension = instructions("extension", gatewayExample, custom);
  for (const key of Object.values(custom.clients.extensionKeys))
    expect(extension.verify).toContain(key);
  for (const example of instructions("sdk").examples) {
    expect(example.code).toContain("process.env.PASEO_GATEWAY_KEY");
    expect(example.code).toContain("connect/sdk.mjs");
  }
});

test("copyable snippets accept loopback and refuse credentials, query tokens and shell syntax", () => {
  const root = "http://" + access.local.host + ":" + access.local.port;
  expect(instructions("api", root).address).toBe(root + "/v1");
  for (const url of [root, "https://localhost", "http://[::1]/team"]) {
    const local = instructions("mcp", url);
    expect(guideText(local, local.examples[0], "")).toContain(english.connection.local);
  }
  const remote = instructions("mcp");
  expect(guideText(remote, remote.examples[0], "")).not.toContain(english.connection.local);
  for (const url of [
    "http://gateway.example.org",
    "https://name:password@gateway.example.org",
    gatewayExample + "?token=private",
    gatewayExample + "#fragment",
    gatewayExample + "/'command",
    gatewayExample + "/$(echo)",
    gatewayExample + '/"',
    gatewayExample + "\nignored",
  ]) {
    expect(instructions("api", url)).toBeUndefined();
    expect(instructions("mcp", url)).toBeUndefined();
  }
});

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
