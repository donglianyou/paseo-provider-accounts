# Provider Accounts & Relay Manager

Manage built-in and isolated agent accounts, switch endpoints, and use a signed-in Codex account from another Paseo host.

The UI follows Paseo's app language across all 9 supported languages (`en`, `zh-CN`, `ja`, `ko`, `es`, `fr`, `pt-BR`, `ru`, `ar`).

![Provider Accounts & Relay Manager](assets/screenshot.png)

## Installation

Use Paseo 0.21.4 or later and install the relevant CLI on each host that runs it.

```sh
paseo plugin add github:donglianyou/paseo-provider-accounts
```

Open **Accounts** from the Paseo sidebar or **Provider accounts and relays** from the Command Center. Select a host to inspect its providers and login status. Use **Add account** for an isolated account, or edit a built-in provider to change its endpoint or proxy.

## TRAE CN desktop check-in

Open TRAE CN and sign in on each Windows host with an enabled `desktop-trae-cn` account.
Choose **Check in all hosts** in Accounts. On a manual run, Paseo uses the running IDE's
CLI to install or upgrade the bundled Paseo TRAE CN extension if needed. It opens a new
empty window when the check-in bridge needs to load. Existing windows stay open. The host
needs a Paseo workspace with a working Node terminal for setup.

Inspections, individual claims and scheduled runs do not install extensions or open windows.
If the bridge is unavailable, the existing HTTP check-in remains available. When a desktop
claim loses its reply, the next run checks its status before any further claim.

## Use Codex on another host

Sign in to Codex on the source host, choose **Send to other hosts**, and select the host where you want commands to run. New links prefer an existing Paseo connection between the two daemons or a common host with connections to both. Each connection needs `daemon.manage` permission. Install and enable Provider Accounts 1.4.0 or later on the source, target, and any common host. Use 1.4.2 or later on targets without a local `codex` command. The plugin includes the official Codex CLI for workspace execution.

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
