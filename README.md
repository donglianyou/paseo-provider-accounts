# Provider Accounts & Relay Manager

Manage built-in and isolated coding agent accounts, official and relay endpoints, and SSH or LAN proxy routes across connected Paseo hosts.

The UI follows Paseo's app language across all 9 supported languages (`en`, `zh-CN`, `ja`, `ko`, `es`, `fr`, `pt-BR`, `ru`, `ar`).

![Provider Accounts & Relay Manager](assets/screenshot.png)

## Installation

Requires Paseo 0.15.0 or later and the relevant CLI on each host:

```sh
paseo plugin add github:donglianyou/paseo-provider-accounts
```

Open **Accounts** from the Paseo sidebar or **Provider accounts and relays** from the Command Center. Select a host to inspect its providers and login status. Use **Add account** for an isolated account, or edit a built-in provider to change its endpoint or proxy.

See the overviews for provider support, setup, and what data is stored or sent across the network:

- [English overview](OVERVIEW.md)
- [简体中文概览](OVERVIEW.zh-CN.md)

## Development

```sh
npm ci
npm run typecheck
npm test
```

[MIT license](LICENSE)
