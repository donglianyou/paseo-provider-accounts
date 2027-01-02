# Provider accounts and relay manager

Manage accounts and models across hosts, switch between official and relay endpoints, share Codex logins, check quotas and balances, and schedule daily check-ins. Configure SSH routes, HTTP/SOCKS5 proxies and API, MCP or ACP access.

### Manage all hosts from one installation

Install on one always-on management host. Choose **This host only**. Add your other hosts in Paseo. Select a target in **Accounts**, sign in and select **Manage models**. The target needs management permissions, Node.js and the appropriate CLI. You can use its agents without installing the plugin there. A target going offline leaves your selection in place.

When migrating, back up settings privately and test each target’s standalone commands and links before withdrawing replicas. The app removes distributed copies after it connects to the source and target. Remove independent copies separately. Keep the target's plugin data directory for the launchers.

### Local models on one GPU

Accounts with an isolated Codex home can opt in to [local model switching](README.md#local-models-sharing-a-gpu). The launcher waits for active turns and asks registered Ollama, Strata and compatible Fermion services to release idle models. The execution host keeps the weights, model catalog and keys. The first turn after a switch includes loading time. Sharing models with another host requires a separate authorized connection.

### Recover account settings after an update

If the management plugin is reloading, you may see a read-only list from the same host. Select **Retry** when the plugin is ready. If only provider status or models are missing, allow discovery to finish. For connection or permission errors, check the selected host. Keep your configuration and sign-in directories. See [troubleshooting](README.md#if-account-settings-do-not-load-after-an-update).

### Access hub

Open **Access hub → Connect**, select a channel and pick the format your client accepts. Copy individual URLs, a sample or the full instructions. The guide uses your current gateway address and leaves out real keys. See [connection examples and checks](connect/GUIDE.md).

Open **Access hub** from any target to manage the central gateway. Enable **Service**, select individual **Models** and apply. Under **Connect**, choose API, MCP, ACP, JavaScript SDK, desktop or browser extension. Issue a dedicated key with an expiry and the minimum required models. Use the complete model ID. By default, only the local machine can reach the listener. For other devices, configure an HTTPS reverse proxy. Reserve Agent access for trusted callers because providers can use host tools and retain conversations. Agent routes can return client function calls for Chat Completions, Responses and Messages. The calling application must review, authorize and run them. See the [setup guide](README.md#access-hub) for clients, remote hosts and deployment.

In **Access**, use **Edit** to change a key’s name, channels, expiry, Agent permission or models without changing the key. **Copy key** can copy a saved key again. If an older entry only has a digest, enter its original key once to verify it and save an encrypted copy. If the original is lost, **Reset** immediately invalidates it. Update all affected clients.

Under **Service → Performance and capacity**, adjust cache lifetimes, timeouts and request size. Hosts can also set the dedicated workspace name, port and key durations. Check remote API endpoints for HTTPS before upgrading. See [configuration and upgrades](README.md#configuration-and-upgrades).

Select a remote host to read its saved configuration, even if the plugin isn't installed there. If provider status is unavailable, choose **Retry** to read it again. **Refresh** updates the model list and can repair outdated launcher commands and synced Antigravity sign-ins.

The plugin updates the provider entries and CLI settings used to start agents, stages standalone cross-host launcher scripts under `$PASEO_HOME/plugin-data/provider-accounts/runtime/` when needed, and manages SSH routes, proxy connectivity checks, and interactive CLI login or sign-out on the selected host. Isolated accounts can use separate configuration directories. Depending on the CLI, you can sign in with a browser or device code, configure an API key or personal access token, or use a CLI login command in a terminal.

Choose **Send to other hosts** on the source account and select online targets. If some hosts fail, the dialog shows their errors and keeps only those hosts selected for retry. Sign in on each target if the account only supports copying settings.

When a WorkBuddy target first installs its CLI, npm uses the configured proxy. If a loopback proxy refuses the connection, the installer retries once directly against the same public registry (npm or npmmirror). This leaves proxy settings unchanged. After upgrading the management plugin, resend the account to failed hosts to update their launcher.

Select a host and choose **Manage models** on an account. The plugin loads selectable models from the agent or queries a configured compatible model endpoint on that host. Remote endpoint checks need a workspace and Node.js. **Fetch upstream models** refreshes the choices. Add IDs, remove models with ×, or select a default. Saving pins the list for that account on that host. For agents that only report pinned models, clear the list and save to resume discovery. Codex relays require at least one model.

While the manager is open it periodically refreshes enabled agents on the selected host. Each host running the plugin also checks enabled Codex accounts every five hours by default in the background. The first check records the model list. Account cards highlight additions until the next successful check. The plugin stores model IDs and the check time in `$PASEO_HOME/plugin-data/provider-accounts/codex-models.json`.

On a signed-in or API-key account card, choose **Check quota**. Subscriptions can report a remaining percentage, credits, or a reset time. For MiniMax Code OAuth sign-ins, the result shows your personal credit balance alongside plan limits when available. Supported billing APIs show the available balance in each currency. For example, DeepSeek can return both CNY and USD. When a provider requires its billing console, open the usage page from the result. The selected host runs the query using that account’s credentials.

For eligible Codex and Claude subscriptions, **Check quota** also shows reset cards and their expiry when available. Checking never spends a card. Confirm a manual reset to spend one card. Automatic resets are off by default. When enabled for an account, the plugin checks every five minutes by default and spends one available card only when the provider confirms exhaustion. If the result is uncertain, check the provider’s usage history. Further automatic attempts wait for quota to recover.

Codex accounts linked to another host reset on the source. Remote automatic resets require a connection from the plugin daemon to the account host, an active workspace and Node.js on that host. Open the manager once after a daemon restart to restore remote access. Enable automatic resets on one host per login.

Daily auto check-in runs on the daemon for supported accounts, including WorkBuddy and CodeBuddy China personal OAuth accounts, MiniMax Code OAuth accounts, Qoder and Qoder CN, TRAE CN desktop sessions, and compatible New API or One API relays with a configured check-in token or session cookie. You can set the daily check-in time, pause auto check-in globally or per account, and trigger an immediate check-in from the Accounts screen. The daemon stores check-in state under `$PASEO_HOME/plugin-data/provider-accounts/checkin-state.json`, deduplicates shared accounts within the same day, catches up after sleep or wake, and stops without bypassing CAPTCHA or risk challenges.

WorkBuddy and CodeBuddy Code share one daily reward per Tencent personal account. When the status service rejects an old copy, the plugin checks the same user’s local personal logins. It never writes a replacement login back or sends it to another host. Isolated profiles stay separate.

On Windows, the plugin can confirm a protected WorkBuddy login against today’s desktop check-in record. If OAuth is unavailable, a manual or scheduled claim can also show the running Tencent-signed app and look for the Chinese check-in button in its account menu. Keep the same Windows user signed in, the desktop unlocked, the sidebar expanded and Simplified Chinese OCR available. Scheduled clicks require 30 seconds without keyboard or mouse input. Recognition runs in memory on the host. No screenshots are saved. Checking points never operates the window. An unconfirmed submission only triggers further status checks.

If the login is still rejected, enter `/login` in the standalone CodeBuddy CLI on that host, sign in with the same personal account and choose **Retry**. Scheduled check-in can try again on the next tick after a five-minute cooldown. You can also sign in at the source and resend a copied account.

On Windows, a scheduled MiniMax Code check starts with OAuth. If the reward remains available after five minutes, the single retry can use the signed app when it is already running with the same account on an unlocked desktop idle for at least 30 seconds. The plugin checks today's status independently before counting the reward.

Fleet check-in and status refresh combine the app’s hosts with the plugin daemon’s enabled connections. Each host runs once. If the app shows a host as offline, an online daemon connection can still reach it. Without a workspace, accounts run individually so a timeout does not skip the next account. On Windows, separate WorkBuddy and MiniMax Code profiles can check in alongside default logins.

For shared installations, the source coordinates online replicas and respects their local schedules and pauses. Replicas read each other’s saved daily results. Each waits up to ten minutes for the source before catching up locally. Independent installations follow their own schedules. App-only connections need an online client with the Accounts sidebar item loaded. Hosts without the plugin need Node.js.

Expand **All hosts & agents check-in** to see records from all hosts grouped by account. Each row lists its source hosts. Offline hosts and read errors appear separately. The account management target at the top does not filter these results.

Choose **Claim points** or **Retry** on the fleet row to use an online host with the matching login. TRAE CN requires a desktop login. A CLI login or PAT alone cannot claim credits. After TRAE reports congestion, automatic retries wait at least 15 minutes. **Submitted, awaiting confirmation** means further checks that day only query the result. Disconnected hosts cannot share results in real time. Daily records are grouped by account when hosts reconnect.

## Setup

- Use Paseo 0.21.4 or later. Install the relevant CLI on each host that runs it. The manager supports Codex, Claude Code, Antigravity, TRAE, Qoder International, Qoder CN, WorkBuddy, CodeBuddy, ZCode, Kimi Code, Qwen Code, and custom ACP agents. CLI availability and login methods vary by operating system.
- For a relay, supply its API base URL and key or token. For a Codex relay, select or enter model IDs supported by its OpenAI Responses API. For Antigravity, the available modes include Google sign-in, a Gemini API key, and a compatible reverse proxy.
- Claude and Antigravity can use a reachable LAN proxy or an SSH SOCKS tunnel. For SSH, configure the host alias and credentials on the target daemon.

### Use Codex across hosts

Use the management host as the sign-in source. Install a compatible Codex CLI on the source and execution host. Sign in with ChatGPT on the source, choose **Send to other hosts**, and select the host with the workspace.

Keep the source signed in. The target checks the source login before each new turn. If the account changes, verify it and send the account again. When a model is at capacity, new turns on that target can use another compatible model in the same family on the same account for 10 minutes. The active turn is never replayed. You can disable temporary switching when sending the account. This does not reset quota or change accounts.

A pluginless target connects directly to the source through its own Paseo daemon. Grant management access only to trusted hosts. A source-to-target connection alone cannot serve this route. See the [setup guide](README.md#use-codex-on-another-host) for CLI discovery, offline recovery and troubleshooting.

The app's hosts and the daemon's registrations are separate. Each Paseo bridge connection needs `daemon.manage`. Legacy installations at both ends can still use a shared coordinator. Migrate those links to a target-to-source route before removing the other installations.

Selecting deployment targets checks existing Paseo connections without pairing. If a connection is missing, verify that you trust the selected targets, enter the **source Paseo password** if required and choose **Pair and deploy**. To use an existing SSH route without pairing, turn off **Pair targets with the source if needed**. For a self-hosted source, check the suggested HTTPS address before entering a password. The plugin suggests the source’s HTTPS app origin only if the hostname is explicitly allowed by that daemon and the relay is disabled or the app lacks automatic pairing. Editing the address clears the password. Supported apps can still request the source relay link using your current session and `access.manage` permission. If the relay is off, the app can use its current direct HTTPS connection. On older apps or if automatic lookup fails, enter the source HTTPS origin (for example, `https://source.example`, after verifying the domain) or paste the link from **Pair device** on the source.

If bridge setup is interrupted, the plugin rechecks the connection before retrying once. It prefers direct routes and can use another authorized route if available. For partial deployments, ✓ marks successful targets and their bridge hosts. Retrying only affects failed targets.

You need `tunnel.manage` on the target. A paired target saves the connection and any password and can manage the source even after you unlink Codex. To revoke this access, run `paseo host ls` on the target and remove the matching registration with `paseo host rm <registrationId>`.

Keep participating daemons online. You can close the Accounts page. Check the source plugin, target launcher, permissions and connection if anything fails. A failed Paseo session will not switch to SSH or replay an active request.

Existing working SSH links keep their configuration. If no eligible Paseo connection is available for a new link, the plugin can use a verified SSH route. That route requires SSH access from the target and the source Docker container and volume details.

## Data, permissions, and limits

- The daemon reads and can update local configuration and authentication files, including those under `~/.paseo` (or `PASEO_HOME`), `~/.codex`, `~/.claude`, `~/.gemini`, `~/.qoder`, `~/.qoder-cn`, and configured account directories. The app can display account email addresses, subscription plans, login status, and CLI output. Logging out clears local login state for the selected account. Deleting an isolated account can also remove its credential directory when selected.
- The CLI sends credentials, prompts, and tool results to its configured official service or third-party relay. Model discovery sends the configured API key to the relay's model endpoint. Proxy traffic traverses the configured LAN proxy or SSH tunnel. For cross-host Codex, the source handles model requests and session renewal. The plugin does not export Codex sign-in files. Commands and file operations run in the target workspace. Prompts, attachments, and tool results travel over the selected connection, so use trusted hosts.
- Syncing updates provider or proxy settings on selected remote Paseo daemons. Codex source-host mode can replace the target host's built-in `codex` command when you choose to overwrite it. When requested, supported sync flows can transfer a model key or Qoder login files and machine ID to the destination; Qoder login sync writes the auth files through a temporary provider that is removed afterwards. The receiving daemon stores the transferred data in its provider configuration or account directory.
- The plugin runs installed CLIs and, for optional routing, SSH and Docker commands with the daemon's OS permissions. Browser callback login may require a browser on the target host. Some providers share a system credential store or require a separate login on the destination. Relays and proxy routes are limited to compatible providers and endpoints.
