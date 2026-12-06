# Provider accounts and relay manager

Manage built-in and isolated coding agent accounts from Paseo. Switch between official services and compatible third-party relays, and configure account and proxy settings across connected hosts.

The plugin reads the selected host's provider configuration and login status. It updates the provider entries and CLI settings used to start agents. Isolated accounts can use separate configuration directories. Depending on the CLI, you can sign in with a browser or device code, configure an API key or personal access token, or use a CLI login command in a terminal.

On a signed-in or API-key account card, choose **Check quota**. Subscriptions can report a remaining percentage, credits, or a reset time. Supported billing APIs show the available balance in each currency. For example, DeepSeek can return both CNY and USD. When a provider requires its billing console, open the usage page from the result. The selected host runs the query using that account’s credentials.

Daily auto check-in runs on the daemon for supported accounts, including WorkBuddy and CodeBuddy China personal OAuth accounts, MiniMax Code OAuth accounts, Qoder and Qoder CN, TRAE CN desktop sessions, and compatible New API or One API relays with a configured check-in token or session cookie. You can set the daily check-in time, pause auto check-in globally or per account, and trigger an immediate check-in from the Accounts screen. The daemon stores check-in state under `$PASEO_HOME/plugin-data/provider-accounts/checkin-state.json`, deduplicates shared accounts within the same day, catches up after sleep or wake, and stops without bypassing CAPTCHA or risk challenges.

## Setup

- Use Paseo 0.15.0 or later. Install the relevant CLI on each host that runs it. The manager supports Codex, Claude Code, Antigravity, TRAE, Qoder International, Qoder CN, WorkBuddy, CodeBuddy, ZCode, Kimi Code, Qwen Code, and custom ACP agents. CLI availability and login methods vary by operating system.
- For a relay, supply its API base URL and key or token. For a Codex relay, select or enter model IDs supported by its OpenAI Responses API. For Antigravity, the available modes include Google sign-in, a Gemini API key, and a compatible reverse proxy.
- For optional cross-host routing, configure a reachable LAN proxy or an SSH host alias and credentials on the target daemon. Claude and Antigravity can use an existing proxy or an SSH SOCKS tunnel. Codex source-host mode also needs a signed-in source account, a compatible Codex installation, and the source Docker container and volume details.

## Data, permissions, and limits

- The daemon reads and can update local configuration and authentication files, including those under `~/.paseo` (or `PASEO_HOME`), `~/.codex`, `~/.claude`, `~/.gemini`, `~/.qoder`, `~/.qoder-cn`, and configured account directories. The app can display account email addresses, subscription plans, login status, and CLI output. Logging out clears local login state for the selected account. Deleting an isolated account can also remove its credential directory when selected.
- The CLI sends credentials, prompts, and tool results to its configured official service or third-party relay. Model discovery sends the configured API key to the relay's model endpoint. Proxy traffic traverses the configured LAN proxy or SSH tunnel. In Codex source-host mode the source host handles model requests and its account session, while commands and file operations run on the target host.
- Syncing updates provider or proxy settings on selected remote Paseo daemons. Codex source-host mode can replace the target host's built-in `codex` command when you choose to overwrite it. When requested, supported sync flows can transfer a model key or Qoder login files and machine ID to the destination; Qoder login sync writes the auth files through a temporary provider that is removed afterwards. The receiving daemon stores the transferred data in its provider configuration or account directory.
- The plugin runs installed CLIs and, for optional routing, SSH and Docker commands with the daemon's OS permissions. Browser callback login may require a browser on the target host. Some providers share a system credential store or require a separate login on the destination. Relays and proxy routes are limited to compatible providers and endpoints.
