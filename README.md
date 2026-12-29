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
button. Scheduled checks use OAuth without interacting with the desktop.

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

If WorkBuddy protects the desktop login and there is no matching receipt for
today, sign in once to the standalone CodeBuddy CLI on the same PC with
the same personal account. The plugin checks the user ID before using it.
An isolated WorkBuddy profile uses its own login files.
An explicitly configured account takes precedence over automatic discovery.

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
