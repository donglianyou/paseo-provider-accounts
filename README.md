# Provider Accounts & Relay Manager

Manage accounts and models across hosts, switch between official and relay endpoints, share Codex logins, check quotas and balances, and schedule daily check-ins. Configure SSH routes, HTTP/SOCKS5 proxies and API, MCP or ACP access.

The UI follows Paseo's app language across all 9 supported languages (`en`, `zh-CN`, `ja`, `ko`, `es`, `fr`, `pt-BR`, `ru`, `ar`).

![Provider Accounts & Relay Manager](assets/screenshot.png)

## Installation

Use Paseo 0.21.4 or later and install the relevant CLI on each host that runs it.

```sh
paseo plugin add github:donglianyou/paseo-provider-accounts
```

## One installation for all hosts

Choose an always-on management host. Set **Settings → Plugins → This host only** there. Open **Accounts** in the sidebar. The bar inside the page lists all hosts known to the app, including offline hosts and hosts without the plugin. The server icon marks the installation. The extra header selector disappears when only one installation provides this screen.

1. Add and connect the target in Paseo. Select it in the bar. Sign in, review quotas and choose **Manage models**. Keep Node.js and the relevant CLI available on that host. Some operations also require an open workspace and management permissions.
2. Open the target workspace to use its agents. Authentication and model configuration stay on the target. Switching targets leaves accounts in place. A disconnected target cannot redirect a write to the management host.
3. Open **Access hub** from any target to manage one gateway. Publishing a remote agent requires a separate authorized daemon connection, a dedicated workspace and explicit access grants. A host appearing in the bar does not publish its models.

The manager uses the available panel width. Large panels show accounts in two columns. Narrow windows and phones use one column. Adjust the width limit, spacing and minimum card width in `client/manager-layout.json`.

**Moving from several installations.** Back up each host’s plugin settings, account configuration and `$PASEO_HOME/plugin-data/provider-accounts/` privately. Verify local launchers and Codex connections first. Changing the source to **This host only** withdraws managed replicas as the app reconnects to both hosts. Remove any independent installations separately. Keep the data and standalone launchers. Do not uninstall Paseo. Update the plugin only on the management host.

## Local models sharing a GPU

Use this optional setup on the **execution host** for Codex relays backed by Ollama, Strata or a Fermion gateway. The host needs Node.js 22 or later, the npm Codex CLI, installed model weights and a working local Responses endpoint per account. The plugin never downloads weights. The local services stay on loopback. Sending a loopback URL to another computer would select that computer's own service.

1. In **Accounts**, select the execution host and add a GPT / Codex relay for each service. Use its exact model ID, `http://127.0.0.1:<port>/v1` and a local API key. Give each provider its own `CODEX_HOME` at `$PASEO_HOME/provider-accounts/<id>/home`. Its Codex `config.toml` must select the matching model and endpoint, use the provider's `OPENAI_API_KEY` and set the real `model_context_window`. Keep the model's existing compaction and reasoning settings.
2. In `$PASEO_HOME/provider-accounts/local-models.json`, list only the accounts allowed to share this GPU. Match the account IDs and endpoints exactly. For example, a Windows host with one NVIDIA GPU might use the following settings.

```json
{
  "ollama-local": {
    "engine": "ollama", "model": "qwen3.5:9b", "baseUrl": "http://127.0.0.1:11434/v1",
    "vision": true, "startOnDemand": true, "ollamaPath": "C:/Ollama/ollama.exe"
  },
  "strata-local": {
    "engine": "strata", "model": "qwen4-35b-a3b-compact", "baseUrl": "http://127.0.0.1:8081/v1",
    "minVramMiB": 8192, "minRamMiB": 10240
  },
  "neutrino-local": {
    "engine": "fermion", "model": "neutrino-2", "baseUrl": "http://127.0.0.1:8082/v1",
    "minVramMiB": 7800, "minRamMiB": 6144
  }
}
```

3. Use the launchers in `$PASEO_HOME/plugin-data/provider-accounts/runtime`. A standalone target needs `codex-local.mjs`, `local-models.mjs` and `local-catalog.mjs` together from the same plugin version. For each account run `node <runtime>/local-catalog.mjs <id> <absolute-path-to-codex.js>` once. It reads the installed CLI's default instructions from a synthetic, read-only session in a fresh temporary home with a loopback stub. It backs up the account's TOML, preserves project settings and adds a private model catalog. Existing custom catalogs are left alone. Keep catalogs, backups and keys private.
4. Set the account's provider command to `["node", "<runtime>/codex-local.mjs", "<absolute-path-to-codex.js>"]` with both paths expanded on that host. Open a new session. A label edit on the same relay preserves this command and its home.

The launcher checks each new Codex turn. An active managed turn has priority. On a switch, the launcher asks Ollama to expire only the listed runner, checks Strata slots and waits for the servers to confirm idle unloads. Cold starts wait for the configured free memory, while a warm model can reuse its cache. GPU limits use `nvidia-smi` on GPU 0. Omit the memory fields where unavailable or adjust them to your model. The wait is bounded to 45 seconds. Generation requests and tool calls are never replayed.

Strata needs authenticated `/health`, `/slots` and atomic `POST /unload`. Keep its offline profile and lazy loading. If Windows pages GPU memory during Qwen4 generation, use the reserve recommended by the engine log. For example, on a 12 GiB display GPU, adding `"--vram-reserve-mib", "1472"` to the profile's `args` left room for the desktop with the same weights, 32K context, high effort and MTP. Set `min_free_vram_mib` to the cold-start limit if other apps use Strata directly. Restart only an idle service after a profile change.

If a model guesses its identity, you can supply the verified model ID in that single-model account's existing top-level `developer_instructions` in `config.toml`. For example, “The local inference model is qwen4-35b-a3b-compact (Qwen4-35B-A3B Compact), served by Strata. Codex is the coding agent. When asked which model is running, use this model ID.” Keep any other instructions and update the ID when switching weights.

Fermion needs a gateway reporting `model`, `loaded`, `loading`, `releasing`, `active` and `idle_unload: true` on authenticated `/health`. Both gateways must atomically refuse `POST /unload` with HTTP 409 or 429 while busy and return `{"status":"unloaded"}` or `{"status":"not loaded"}` otherwise. A gateway serving older clients can also call `prepareLocalModel(await localPool(home, id), AbortSignal.timeout(45000))` from `local-models.mjs` before its own cold-start capacity check. For optional on-demand startup of Strata or Fermion, set `startOnDemand` only if the account already has a trusted `provider-accounts/<id>/launch.mjs` accepting `--serve-local`. Keep the allowlist and launchers writable only by the host owner.

## Access hub

[Connection instructions and examples](connect/GUIDE.md) · [通用接入步骤与配置示例](connect/GUIDE.zh-CN.md)

[中文接入指南与部署示例](connect/README.md) · [配置与升级说明](connect/CONFIGURATION.md) · [Client source](connect/) · [Optional Traefik overlay](connect/deploy/compose.gateway.yaml)

Open **Access hub** in **Accounts**. The gateway starts disabled with no models, peers or keys enabled. Under **Connect**, pick a channel and a client format to see its fields, copy a sample or copy the full guide. The panel uses the current gateway URL and omits real keys. For MCP, use a client that imports Streamable HTTP servers. A server-only settings page exports its own connection details.

1. In **Service**, enable the listener. In **Models**, select individual models. Apply your changes. If models are missing, check the login and the account's model selection, then refresh.
2. In **Connect**, choose a client and copy the address. Choose **Create access** to open **Access**. Pick the channel, expiration and specific models. Copy the key into the client's secret store. Grant Agent access only to trusted clients.
3. Verify model discovery from the client before sending a prompt. Use the complete model ID. Keys created before channel controls remain limited to local Agents. Create a new key to use remote Agents.

Under **Access**, use **Edit** to change an existing name, channels, Agent permission, models or expiration. The original key and expiry stay in effect unless you explicitly choose a new term. The new term starts when you save. **Copy key** reads one encrypted copy. Older entries have a verification digest only. Paste the original into the manager and choose **Verify and save** to enable copying without changing any clients. If the original is lost, **Reset** issues a replacement with the same permissions and expiry. The old key stops working immediately. Update every affected client.

| Client | Entry relative to the gateway root | Setup |
| --- | --- | --- |
| AI application | `/v1` | OpenAI-compatible base URL or native Messages |
| MCP tools | `/mcp` | Streamable HTTP with Bearer auth, `list_models` and `ask_model` |
| ACP editor | `/acp/v1` | Launch `node connect/acp.mjs` over stdio with `PASEO_GATEWAY_URL` and `PASEO_GATEWAY_KEY` |
| JavaScript or TypeScript backend | `/sdk/v1` | Import `createGateway` from [sdk.mjs](connect/sdk.mjs), use `models`, `chat` or `stream` |
| Desktop | `/desktop/v1` | Run `npm ci` then `npm start` in `connect/desktop`. Use Ctrl/⌘ + Shift + Space |
| Chrome or Edge | `/extension/v1` | Load `connect/extension` unpacked and allow its exact origin. Use Ctrl/⌘ + Shift + Y |

The bundled clients take a **root URL** such as `http://127.0.0.1:8787` or `https://workbench.example.com/ai` and append their channel paths. Use Node.js 22.12+ for the companions. Keep the entire `connect` folder together. Each channel is a separate HTTP path guarded by a Bearer key. A channel does not verify device identity. The browser extension supports direct models only.

To opt into remote Agents, connect a trusted Paseo host and open one empty folder as a dedicated workspace there. Use the name shown in the panel, which defaults to `paseo-gateway`. Select that host in **Models**, apply, then enable individual `agent/remote~…` IDs. Only ready providers in the remote host's catalog are eligible. The hub uses the existing Paseo connection and leaves credentials on the remote host.

### WorkBuddy sign-in recovery

A WorkBuddy CLI can list models after its login has been revoked. If an Agent call fails and the official China personal quota endpoint rejects the same unexpired login with HTTP 401, the gateway returns `424 upstream_login_expired`. It temporarily omits the affected models while preserving their grants. Sign in to the original China account using `/login` in the standalone CodeBuddy CLI on the source host. Resend the same account with login sharing enabled, then refresh the models. Existing desktop keys still work.

On secure clients with Web Crypto and a working Paseo terminal on the source host, a direct personal China login can be checked before deployment. A rejected or expired login can be replaced with a verified newer CLI login for the same user and site. This check skips custom API endpoints, API keys and configured proxies.

## Configuration and upgrades

No configuration file is required. Adjust cache lifetimes, discovery deadlines and request size under **Service → Performance and capacity**. Apply changes to take effect. Cache lifetimes of zero disable reuse. The restore button uses the current host defaults.

For deployment policy, put an [optional JSON file](connect/deploy/access-config.example.json) at `$PASEO_HOME/plugin-data/provider-accounts/access-config.json` or set `PASEO_ACCOUNTS_CONFIG` to its absolute path. Keep it outside the plugin checkout. Reload the plugin after edits. `PASEO_ACCOUNTS_PORT`, `PASEO_ACCOUNTS_PUBLIC_URL` and `PASEO_ACCOUNTS_PROXY` take precedence over the corresponding file fields. A deployment port overrides the saved port until removed. Invalid policy blocks the listener and preserves the saved state. Adjust existing settings if they exceed new host limits.

**Upgrade note.** The gateway requires HTTPS for remote API-key upstreams. Plain HTTP works on loopback only. Update LAN endpoints before upgrading. Existing keys and service settings remain in place. Update the complete `connect` folder to use the new client options. Set `PASEO_GATEWAY_SHORTCUT=off` to disable the desktop shortcut. See the [configuration reference](connect/CONFIGURATION.md) for client, timer, adapter and proxy settings.

For maintainers, edit the source configuration in `shared/` and the version in `package.json`. Run `npm run config:sync` to refresh the standalone files and `npm run typecheck` to verify them. The sync tool reads only repository configuration.

### If account settings do not load after an update

Check the selected host in **Accounts**. The server icon marks the management host. A different target can be managed without its own plugin.

- If the management plugin is restarting, Accounts can show a read-only list from that same host. Wait for the plugin to finish loading and select **Retry**. If the notice persists, check that Provider Accounts is enabled on the management host and reload the plugin there.
- If provider status is unavailable, configured accounts can still appear. Retry when discovery finishes. A missing model list does not mean the account was deleted.
- For a permissions error, check the selected host’s permissions. For a disconnected host, reconnect it in Paseo before retrying. Keep the existing configuration and credential directories in place.

When reporting a failure, include the Paseo and plugin versions, whether the selected host is the management host, and the message under the heading. Omit credentials, configuration files and raw RPC payloads.

## API gateway

The default Base URL on the plugin host is `http://127.0.0.1:8787/v1`.

Use the gateway key as a Bearer token or `x-api-key`. Do not give applications upstream credentials.
Set `PASEO_GATEWAY_KEY` in your shell before running these examples. Replace `my-account/my-model`
with an ID returned by the first request.

```sh
curl http://127.0.0.1:8787/v1/models -H "Authorization: Bearer $PASEO_GATEWAY_KEY"
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer $PASEO_GATEWAY_KEY" -H 'Content-Type: application/json' \
  -d '{"model":"my-account/my-model","messages":[{"role":"user","content":"Hello"}],"stream":true}'
```

| Model route | POST endpoints under `/v1` | Behavior |
| --- | --- | --- |
| OpenAI-compatible API key | `/chat/completions`, `/responses` | Native JSON or SSE. Supported features depend on the configured upstream. |
| Claude API key | `/messages`, `/chat/completions` | Native Messages or text chat converted to Messages. |
| `agent/<provider>/<model>` | `/chat/completions`, `/responses`, `/messages` | Text and client function calls in a fresh background Paseo session. Requires a ready provider, selectable model and an Agent-enabled key. |

Direct routes reuse supported Codex and Claude API-key accounts. Hosts may also opt in compatible custom accounts with matching endpoint and key variables. Accounts with a configured
proxy use the Agent route to preserve their network settings. A direct route never falls
back to an Agent. Send the full conversation on each Agent request. Files, saved response
IDs, sampling controls and exact token limits are unsupported. The gateway returns token counts
when the provider reports them for the turn. For Chat streams, request `stream_options.include_usage`
and accept a final chunk with an empty `choices` array. Missing counts, or placeholder zeros
where Messages requires counts, mean unknown. These counts can include instructions and tool schemas.

### Client tools in DBX, Motty and other apps

Use **OpenAI Compatible → Chat Completions** with the API Base URL from the hub, the gateway
key and the full model ID. A public Base URL might look like `https://workbench.example.com/ai/v1`.
If discovery works but chat fails with `400 text_only`, update the plugin on the serving host
to 1.8.0 or later and start a fresh chat. Even a simple question can include tool definitions.

Agent routes support client-defined functions via Chat Completions, Responses and Messages.
Send the call and its matching result in the next request. The host asks the provider for a
structured reply. It checks the offered names, choice, call count and basic argument shape
before sending JSON or SSE. This can delay the first event on tool-enabled turns. A malformed
decision returns `502 invalid_client_tool_call` without releasing partial calls. Use a provider
that supports structured output. Plain text streaming still uses the provider's timeline.

The client must validate all arguments and approve each operation. Client functions are never
installed on the Paseo host. Review SQL and shell commands locally. Tool descriptions, conversation
history and returned results reach the selected provider, so minimize and redact them.

**Keep Agent keys private.** Treat them as host access. The plugin requests tool denial,
uses an empty temporary directory locally or the named workspace on a peer, and archives the session afterwards. Providers may still
use host tools, read local files or retain conversations. Do not pass untrusted input to an
Agent. Requests with an Origin header cannot use Agent routes. Origin checks alone cannot
authenticate a caller.

By default the listener binds to IPv4 loopback. To use a same-host HTTPS reverse proxy, set
`PASEO_ACCOUNTS_PUBLIC_URL=https://workbench.example.com/ai` on the plugin host, strip
`/ai` and forward to the listener. For a proxy on a private Docker network, additionally set
`PASEO_ACCOUNTS_PROXY=1`. Both settings are required for the IPv4 wildcard listener.
Keep the gateway port private, preserve Authorization, disable buffering for SSE and allow enough time for model responses.
Keep shared keys on the website backend. For browser calls to direct models, allow the exact HTTPS
origin, local development origin or Chrome extension origin.

The gateway stores settings, verification digests and encrypted copies in
`$PASEO_HOME/plugin-data/provider-accounts/gateway.json`. A separate host file,
`$PASEO_HOME/secrets/provider-accounts/gateway.key`, protects those copies. Set
`PASEO_ACCOUNTS_KEY_FILE` to an absolute path to use a private persistent location.
Keep the files separate, restrict access and exclude both from source control.
A missing host file prevents copying existing encrypted keys. Authentication still works.
Restore the matching file or verify the original key again. Only grant management access
to people you trust with these keys.

Reset and revocation interrupt active calls for that key. For uninterrupted rotation,
create a separate key, migrate clients, then revoke the old one. Refresh the panel
for process-local counts and last request duration. The gateway does not log prompts or responses.

| HTTP status | Check |
| --- | --- |
| 401 / 403 | Key, browser origin, Agent permission or a blocked tool request |
| 404 | Endpoint and the exact model ID visible to this key |
| 413 / 415 | JSON request body within the configured limit (4 MiB by default) with `Content-Type: application/json` |
| 429 | Per-key requests per minute, host concurrency or upstream quota |
| 502 / 503 / 504 | Provider availability, login, client cancellation or timeout |

If the new port is occupied, the previous listener and saved settings remain intact.
A malformed settings file disables startup. Back it up before repair. The gateway does
not replay failed generations. A disconnected or timed-out request may still incur upstream costs.

## WorkBuddy and MiniMax Code on Windows

Provider Accounts checks the Windows user's default WorkBuddy and
MiniMax Code logins during scheduled runs, **Check in all hosts** and status
refreshes. You can use these logins without adding a provider. Refresh the
check-in panel to see each detected account and its individual action.
The plugin reads the login on that PC and saves only the check-in result.

Sign in to MiniMax Code with OAuth. API keys cannot claim rewards.
On Windows, a manual **Check in all hosts** or **Retry** can use the Chinese
MiniMax Code desktop app. Keep the desktop unlocked, the sidebar expanded,
and the app signed in to the same account as the CLI. The plugin can open
the signed app, briefly bring its window to the front and move the pointer
over **每日签到**. It checks the account and current day before invoking the
button. A scheduled check starts with OAuth. If the reward is still available
after five minutes, the one automatic retry can use the signed MiniMax Code
app if it is already running on an unlocked Windows desktop that has been
idle for 30 seconds. It stops interacting if you resume typing or moving the
mouse. It never starts the app for a scheduled check.

Only a separate status query confirming today's check-in counts as success.
The first check after upgrading rechecks older MiniMax receipts, including
those marked successful by 1.4.23. A desktop timeout triggers a status
check without another submission.
If confirmation fails, the panel shows the reason and when you can retry.
After five minutes, a scheduled run can retry once. You can still use **Retry**
or **Check in all hosts** after that, including for unconfirmed attempts saved
by 1.4.17. Each retry checks that the reward is still available. Unconfirmed
submissions are spaced at least five minutes apart. Refreshing the panel
only checks the status.

WorkBuddy and CodeBuddy Code share one daily reward when both use the same
Tencent account. The check-in panel lists both names on one row.

A rejected login may still have a future expiry date. The manager checks
for an updated personal login on that host with the same Tencent user ID.
An isolated WorkBuddy profile uses its own login files.

On Windows the manager can also confirm a protected login from today's
WorkBuddy status refresh. Manual and scheduled claims can show the running
Tencent-signed app and use its Chinese account menu. Keep the same Windows
desktop unlocked and the sidebar expanded. This requires Simplified Chinese
OCR. Images are processed locally in memory. No screenshot or credential
is sent to the management host. Scheduled interaction requires 30 seconds
without keyboard or mouse input. The manager only counts a matching receipt
and will only check the result after an uncertain desktop submission.

For a locked desktop, a Windows service or an unavailable menu, use
**/login** in the standalone CodeBuddy CLI with the same personal account.
Then retry immediately or let the next scheduled check run after five minutes.
For a copied account you can also sign in again on the source and resend it.

## TRAE CN desktop check-in

Sign in to TRAE CN once on each Windows host with an enabled `desktop-trae-cn` account.
You can then close the IDE. Keep the same Windows account signed in. Provider
Accounts 1.4.15 supports Paseo running in the background in Windows session 0
under that account. If more than one desktop is signed in under the same
account, open TRAE CN on just the desktop you want to use.

Choose **Install TRAE check-in on all PCs** to verify the extension and
install or upgrade it as needed without checking in or opening a
window. Each host reports its installed version or the step that failed.
The installer uses a temporary provider when no workspace terminal is available.
Repeated probes for the same click share the result.

Choose **Check in all hosts** to collect rewards. Keep Paseo connected and
**leave each new TRAE CN window open until that PC reports success**. The
extension performs check-in inside the window. Closing it early disconnects
the extension. If that happens, choose **Check in all hosts** again.

Each desktop checks in as soon as its extension is ready. PCs with different
logins can finish independently, and each result appears below the buttons
even when the rewards list is collapsed. A verified installation alone does
not mean a check-in succeeded. If the extension is inactive, Paseo opens an
empty window in the existing profile and leaves your other windows intact.

Inspections, individual claims and scheduled runs do not install extensions or open
windows. The manual desktop action reports setup failures and does not resubmit a claim
over HTTP. A lost reply requires a status check before another submission.

The rewards list omits unavailable TRAE accounts. An unsuccessful desktop is still
eligible on the next manual run. Distinct successful logins count separately.
Select a host to see the latest account result.

## Use Codex on another host

For shared sign-in, sign in on the management host and choose **Send to other hosts**. A target without this plugin needs its own Paseo daemon connection to that source with `daemon.manage`, or a verified SSH route. Confirm pairing only for trusted targets. A management grant remains active after unlinking an account. Review the target’s saved connections to revoke the grant.

The standalone launcher uses the target's existing Paseo CLI and sends session traffic on demand. It does not run a service or copy the source login. For a custom CLI installation, set `PASEO_CODEX_CLIENT_ROOT` on the target to the absolute installation directory that contains `node_modules/@getpaseo/client`.

Install a compatible Codex CLI on each execution host. If the default command is missing, the launcher tries its bundled CLI, then an offline restore from npm’s existing cache. It uses the pinned lockfile, skips package scripts, and stages under `$PASEO_HOME/plugin-data/provider-accounts/executors/`. Set `PASEO_CODEX_EXECUTOR_CACHE=disabled` to disable recovery. An explicitly configured binary still takes precedence. Bridge timeouts and queue limits are in `shared/launcher-config.json`. Run `npm run config:sync` after editing.

Keep all participating daemons online while using Codex. You can close the Accounts page. The source handles model requests and retains the sign-in files. Commands and file operations use the target workspace. Existing working SSH routes stay in place.

See the overviews for setup and data handling.

- [English overview](OVERVIEW.md)
- [简体中文概览](OVERVIEW.zh-CN.md)

## Development

```sh
npm ci
npm run typecheck
npm test
```

[MIT license](LICENSE)

## Publishing to the self-hosted Paseo directory

Commit your changes, then run `npm run release` from a clean checkout. The command checks that your branch includes the current main branch. It keeps a higher stable version if you set one or increments the patch number if the previous version was reused. It synchronizes the package, desktop client, browser extension and lockfiles, publishes main and its tag atomically, then checks the public directory and detail page. Retrying a published release only verifies it.

Maintain the short descriptions in `paseo-plugin.json` and the full descriptions in the two overview files. The self-hosted Paseo registry refreshes on pushes to main independently of GitHub Actions. For an ordinary push without a release tag, the detail page appends the short commit to the package version. Updates to installed plugins remain under the user's control. The upstream Paseo review process is independent.
