// Pure formatters shared by the access panel and the generated offline guides.
// Inputs deliberately exclude accounts, grant records, model IDs and credentials.
const json = (value) => JSON.stringify(value, null, 2);
const sample = (label, hint, code, language = "json", fields = {}) => ({
  label,
  hint,
  code,
  language,
  ...fields,
});

export function connectionAddress(definition, root) {
  const base = root.replace(/\/+$/, "");
  if (definition.protocol === "native") return base + definition.prefix + "/v1";
  if (definition.protocol === "mcp") return base + definition.prefix;
  return base;
}

function apiSamples({ address, root, t }) {
  const message = { role: "user", content: "Hello" };
  const model = "<MODEL_ID>";
  const url = address + "/models";
  const discovery = { endpoint: url, method: "GET" };
  return [
    sample("Chat Completions", t("connection.chat"), json({ model, messages: [message] }), "json", {
      endpoint: address + "/chat/completions",
      method: "POST",
    }),
    sample(
      "Responses",
      t("connection.responses"),
      json({ model, input: message.content }),
      "json",
      { endpoint: address + "/responses", method: "POST" },
    ),
    sample(
      "Messages",
      t("connection.messages"),
      json({ model, max_tokens: 256, messages: [message] }),
      "json",
      { address: root, endpoint: address + "/messages", method: "POST" },
    ),
    sample(
      "PowerShell",
      t("connection.powershell"),
      [
        "try {",
        '  $secret = Read-Host "API Key" -AsSecureString',
        '  $auth = "Bearer " + [Net.NetworkCredential]::new("", $secret).Password',
        "  $result = Invoke-RestMethod -Uri '" +
          url +
          "' -Method Get -MaximumRedirection 0 -Headers @{ Authorization = $auth }",
        "  $result.data | Select-Object -ExpandProperty id",
        "} finally {",
        "  $auth = $null",
        "  if ($secret) { $secret.Dispose() }",
        "}",
      ].join("\n"),
      "powershell",
      discovery,
    ),
    sample(
      "cURL",
      t("connection.curl"),
      [
        ': "${PASEO_GATEWAY_KEY:?Set PASEO_GATEWAY_KEY}" &&',
        "  printf 'Authorization: Bearer %s\\n' \"$PASEO_GATEWAY_KEY\" |",
        "  curl -fsS -H @- '" + url + "'",
      ].join("\n"),
      "sh",
      discovery,
    ),
  ];
}

function mcpSamples({ address, t }) {
  const server = {
    type: "http",
    url: address,
    headers: { Authorization: "Bearer <MCP_KEY>" },
  };
  const input = "paseo-mcp-key";
  return [
    sample("mcpServers", t("connection.mcpFile"), json({ mcpServers: { paseo_models: server } })),
    sample(t("connection.entry"), t("connection.entryHelp"), json(server)),
    sample(
      "VS Code",
      t("connection.vscode"),
      json({
        inputs: [{ type: "promptString", id: input, description: "MCP Key", password: true }],
        servers: {
          paseo_models: { ...server, headers: { Authorization: "Bearer ${input:" + input + "}" } },
        },
      }),
    ),
    sample(
      "Codex · PowerShell",
      t("connection.codex"),
      [
        "$previous = $env:PASEO_MCP_KEY",
        "try {",
        '  $secret = Read-Host "MCP Key" -AsSecureString',
        '  $env:PASEO_MCP_KEY = [Net.NetworkCredential]::new("", $secret).Password',
        "  codex.cmd -c 'mcp_servers.paseo_models.url=\"" +
          address +
          "\"' -c 'mcp_servers.paseo_models.bearer_token_env_var=\"PASEO_MCP_KEY\"'",
        "} finally {",
        "  $env:PASEO_MCP_KEY = $previous",
        "  if ($secret) { $secret.Dispose() }",
        "}",
      ].join("\n"),
      "powershell",
    ),
    sample(
      "Codex · TOML",
      t("connection.toml"),
      [
        "[mcp_servers.paseo_models]",
        "url = " + json(address),
        'bearer_token_env_var = "PASEO_MCP_KEY"',
      ].join("\n"),
      "toml",
    ),
  ];
}

function acpSamples({ root, t }) {
  const adapter = "<ABSOLUTE_PATH>/connect/acp.mjs";
  const env = { PASEO_GATEWAY_URL: root, PASEO_GATEWAY_KEY: "<ACP_KEY>" };
  return [
    sample(
      "stdio",
      t("connection.stdio"),
      [
        "command = node",
        "args[0] = " + adapter,
        "",
        ...Object.entries(env).map(([name, value]) => name + "=" + value),
      ].join("\n"),
      "text",
    ),
    sample("JSON", t("connection.acpJson"), json({ command: "node", args: [adapter], env })),
  ];
}

function sdkSamples({ root, t }) {
  const setup = [
    'import { createGateway } from "./connect/sdk.mjs";',
    "const ai = createGateway({",
    "  url: " + json(root) + ",",
    "  key: process.env.PASEO_GATEWAY_KEY,",
    "});",
  ].join("\n");
  const send = [
    setup,
    "const model = process.env.PASEO_GATEWAY_MODEL;",
    'if (!model) throw Error("Set PASEO_GATEWAY_MODEL");',
    'const messages = [{role: "user", content: "Hello"}];',
  ].join("\n");
  return [
    sample("models()", t("connection.modelsJs"), setup + "\nconsole.log(await ai.models());", "js"),
    sample(
      "chat()",
      t("connection.chatJs"),
      send + "\nconsole.log(await ai.chat(model, messages));",
      "js",
    ),
    sample(
      "stream()",
      t("connection.streamJs"),
      send +
        "\nfor await (const part of ai.stream(model, messages)) {\n  process.stdout.write(part);\n}",
      "js",
    ),
  ];
}

function desktopSamples({ t }) {
  const hint = t("connection.desktopRun");
  return [
    sample(
      "Windows",
      hint,
      [
        "Push-Location -LiteralPath ./connect/desktop -ErrorAction Stop",
        "try {",
        "  npm.cmd ci",
        "  if ($LASTEXITCODE -eq 0) { npm.cmd start }",
        "} finally { Pop-Location }",
      ].join("\n"),
      "powershell",
    ),
    sample("macOS / Linux", hint, "cd connect/desktop && npm ci && npm start", "sh"),
  ];
}

function extensionSamples({ t }) {
  const hint = t("connection.browserInstall");
  return [
    sample("Chrome", hint, "chrome://extensions/", "text"),
    sample("Edge", hint, "edge://extensions/", "text"),
  ];
}

const recipes = {
  api: { label: "Base URL", examples: apiSamples },
  mcp: { label: "Streamable HTTP", examples: mcpSamples },
  acp: { source: true, examples: acpSamples },
  sdk: { source: true, examples: sdkSamples },
  desktop: { source: true, examples: desktopSamples },
  extension: { source: true, examples: extensionSamples },
};

export function connectionGuide(channel, root, access, translate) {
  // Deployment addresses are interpolated into shell and JSON snippets. Reject
  // credentials, query strings and shell metacharacters, even on an old host.
  if (!/^https?:\/\/(?:[a-z0-9._-]+|\[[a-f0-9:]+\])(?::\d+)?(?:\/[a-z0-9_/-]*)?$/i.test(root))
    return undefined;
  const local = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(root);
  if (!root.startsWith("https://") && !local) return undefined;
  const base = root.replace(/\/+$/, "");
  const recipe = recipes[channel];
  const profile = access.channels[channel];
  if (!recipe || !profile) return undefined;
  const address = connectionAddress(profile, base);
  const { hotkey, extensionKeys } = access.clients;
  const t = (key) =>
    translate(key, {
      hotkey: hotkey.replace("CommandOrControl", "Ctrl/⌘"),
      extensionKey: extensionKeys.default,
      macKey: extensionKeys.mac,
    });
  const name =
    channel === "desktop" || channel === "extension"
      ? t("gateway." + channel)
      : channel.toUpperCase();
  return {
    name,
    address,
    addressLabel: recipe.label ?? t("connection.root"),
    source: Boolean(recipe.source),
    setup: t("gateway.setup"),
    localWarning: local ? t("connection.local") : undefined,
    troubleLabel: t("connection.trouble"),
    troubleshooting: ["wrongKey", "wrongURL", "noModels", "busy"].map((key) =>
      t("connection." + key),
    ),
    steps: [t("gateway." + channel + "Help"), t("connection." + channel + "Setup")],
    verify: t("connection." + channel + "Verify"),
    examples: recipe.examples({ address, root: base, t }),
  };
}

export function guideText(guide, example, clientSource) {
  const lines = [
    guide.name + " · " + example.label,
    guide.addressLabel + "  " + (example.address ?? guide.address),
    example.endpoint && example.method + "  " + example.endpoint,
    guide.source && clientSource,
    "",
    guide.setup,
    ...guide.steps,
    guide.localWarning,
    example.hint,
    "",
    example.code,
    "",
    guide.verify,
    "",
    guide.troubleLabel,
    ...guide.troubleshooting,
  ];
  return lines.filter((value) => typeof value === "string").join("\n");
}
