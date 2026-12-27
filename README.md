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
Choose **Check in all hosts**. Provider Accounts 1.4.10 runs setup on the target host,
including machines without a Paseo workspace. If the check-in bridge is unavailable,
Paseo checks the installed extension, installs or upgrades it when needed and opens
a new empty window. Existing windows stay open. The host waits up to a minute for
the bridge before reporting a startup failure.

Inspections, individual claims and scheduled runs do not install extensions or open
windows. The manual desktop action reports setup failures and does not resubmit a claim
over HTTP. A lost reply requires a status check before another submission.

The rewards list omits unavailable TRAE accounts. An unsuccessful desktop is still
eligible on the next manual run. Distinct successful logins count separately.
Select a host to see the latest account result.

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
