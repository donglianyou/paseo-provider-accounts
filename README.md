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

Sign in to TRAE CN once on each Windows host with an enabled `desktop-trae-cn` account.
You can then close the IDE. Keep the same Windows account signed in. Provider
Accounts 1.4.14 supports Paseo running in the background in Windows session 0
under that account. If more than one desktop is signed in under the same
account, open TRAE CN on just the desktop you want to use.

Choose **Install TRAE check-in on all PCs** to verify the extension and
install or upgrade it as needed without checking in or opening a
window. Each host reports its installed version or the step that failed.
The installer uses a temporary provider when no workspace terminal is available.
Repeated probes for the same click share the result.

Choose **Check in all hosts** to collect rewards. The app sends startup
requests to online Windows desktops in parallel before other hosts finish their
check-ins. The panel shows which hosts have acknowledged startup. Keep the app
connected until the results appear. Each host's result is saved as it finishes.

Paseo can start TRAE CN even without a Paseo workspace. If the check-in bridge
is unavailable, Paseo installs or upgrades the extension and opens an empty window
with your existing profile. Existing windows stay open. The host waits up to two
minutes for the bridge to connect.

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
