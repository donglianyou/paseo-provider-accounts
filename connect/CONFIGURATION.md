# 接入中心配置

## 升级前先看

- 手动升级插件即可保留原来的网关开关、模型、来源和已发密钥。安装目录之外的 `gateway.json` 存储网关设置、验证摘要和可选的加密副本，请保留原文件。
- 从 1.7.0 升级后，支持客户端工具的 Agent 请求可沿用原有 API 地址和授权。请在 DBX 和 Motty 新建会话测试，详见 [Windows 客户端设置](README.md#windows-上的-dbx-和-motty)。
- 网关直连上游须使用 HTTPS。仅回环主机可用 HTTP。升级前将局域网明文上游换成 HTTPS，否则对应直连模型不会出现在可用目录中。
- 首次安装默认关闭。启用服务、选择可用模型、签发密钥都在工作台进行。修改配置文件不会自动授权新的模型。
- 桌面端、浏览器扩展、ACP 和 SDK 如需新配置功能，请同步更新完整的 `connect` 目录。浏览器扩展更新后在扩展管理页重新加载。旧通道地址仍可用。

## 密钥存储与迁移

从 1.9.1 起，新建、重置或主动补录密钥时，网关在管理主机保存加密副本。普通 API 调用只验证摘要，不会记录传入的 Key。只有可信的工作台管理者应有权访问账号管理。原来的授权不会自动重置。[管理已有密钥](README.md#管理已有密钥)介绍了复制和编辑操作。

- 配置和密钥记录保存在 `$PASEO_HOME/plugin-data/provider-accounts/gateway.json`。主机加密密钥默认在 `$PASEO_HOME/secrets/provider-accounts/gateway.key`，第一次写入加密副本时自动生成。可通过环境变量 `PASEO_ACCOUNTS_KEY_FILE` 指定持久化文件的绝对路径。请勿在环境变量内填写密钥内容。
- 分开保护和备份这两个文件。容器需持久化这两个位置。Linux 和 macOS 上主机加密密钥文件只允许服务账号读写，权限设为 `0600`。Windows 上用目录和文件权限限制访问。禁止将两者提交到 Git、放进镜像或发送给客户端。
- 迁移前先保留原文件。恢复配套的文件后再加载插件，切换到新路径时也要带上原文件。如果主机加密密钥缺失，原 Key 仍可按已有授权调用，但无法复制。优先恢复原文件，再尝试补录。确认原 Key 遗失后才重置。
- 旧版本只认识验证摘要。降级后保存网关设置可能丢弃加密副本，请先备份。

## 先在面板调整

日常调节可直接打开 **接入中心 → 服务设置**。修改参数后点 **保存并应用**。反向代理和客户端的请求超时应大于网关超时，避免长回答中途断开。

| 项目 | 默认值 | 调整建议 |
| --- | --- | --- |
| 并发请求、每密钥每分钟请求 | 4、60 | 按上游配额设置。遇到 429 时先检查上游和网关限制 |
| 单次超时 | 120 秒 | 长任务按需要增加，并同步客户端超时 |
| 本机、远端模型缓存 | 5、15 秒 | 经常换模型可调短，设为 0 时每次读取。想立刻更新可点刷新 |
| 远端探测、本机目录超时 | 4500、10000 毫秒 | 远端经常离线可缩短探测时间。慢速主机可适当增加 |
| 请求体上限 | 4 MiB | 建议先缩减历史消息。并发数高时增大上限会增加内存占用 |

后面三项在 **性能与容量** 展开。**恢复主机默认值** 只重置这五个性能参数，还需要点保存。撤销密钥和收紧授权会立即影响在途请求，无需等缓存到期。

## 给不同主机设置策略

可选文件 `$PASEO_HOME/plugin-data/provider-accounts/access-config.json` 与 `gateway.json` 放在同一目录。未设置 `PASEO_HOME` 时使用用户主目录下的 `.paseo`。也可以用 `PASEO_ACCOUNTS_CONFIG` 指定另一个绝对路径。容器中请用容器内可读的路径。

[下载默认值示例](deploy/access-config.example.json)。只保留要调整的字段即可。文件用 UTF-8 JSON，不含注释。下面的示例限制新密钥的有效期，指定远端工作区，并设置缓存默认值。

```json
{
  "version": 1,
  "workspace": "team-assistant",
  "keyDays": [7, 14, 30],
  "defaultDays": 14,
  "limits": { "concurrency": 8, "keys": 32 },
  "tuning": { "modelCache": 10, "peerCache": 30 }
}
```

修改文件后重新加载插件。修改环境变量后重启读取变量的工作台进程。多人共用时，仅允许主机管理员修改策略文件。**不要在这里填写密钥、登录缓存、账号目录或带凭据的 URL。**

| 字段 | 作用和生效顺序 |
| --- | --- |
| `port` | 1024 至 65535。环境变量 `PASEO_ACCOUNTS_PORT` 优先，其次为策略文件，最后为面板值。前两种会锁定输入框。解除固定后恢复原面板端口 |
| `publicUrl` | HTTPS 根地址，可含部署路径，例如 `https://workbench.example.com/ai`。不要加 `/v1`、查询参数或密钥。`PASEO_ACCOUNTS_PUBLIC_URL` 优先 |
| `proxyMode` | 默认为 `false`。`PASEO_ACCOUNTS_PROXY` 取 `1` 或 `0`，优先于文件。仅在需要通过私有容器网络代理时开启。开启需要有效 HTTPS 根地址，监听所有 IPv4 接口，应在网络层阻止外部直连 |
| `workspace` | 远端专用目录名，默认 `paseo-gateway`。允许 1 至 80 个字母、数字、短横线或下划线。只使用唯一匹配的活跃工作区，改名后重新检查授权 |
| `service` | 首次使用的 `concurrency`、`timeout` 和 `rpm`。已有面板设置优先。不能在这里启用服务 |
| `limits` | 面板与服务端共用的上限。已有设置超限时暂停监听，调整后保存可恢复。缩减密钥容量会限制新增，不会自动吊销已有密钥 |
| `keyDays`、`defaultDays` | 有效期选项为 1 至 365 天，0 代表长期，最多 12 项。明确配置列表后，签发请求只允许这些期限。默认项需在列表内。已有密钥的到期时间不变 |
| `tuning` | 性能参数的默认值。只保存偏离主机默认值的面板参数。恢复默认后，后续修改文件会生效 |
| `http` | 连接数、接收超时、请求头大小和预检缓存。`headersMs` 不能大于 `uploadMs` |
| `clientSource` | 接入指南中复制的客户端源码地址。可指定内部 HTTPS 镜像，禁止账号、密码、查询串和片段 |
| `providers` | 只为明确列出的账号增加受支持的直连适配，参见下节 |

参数名、单位和范围可查阅 [网关默认值与边界](../shared/access-defaults.json)。`modelCache`、`peerCache` 和 `preflightSeconds` 单位为秒，名称以 `Ms` 结尾的参数用毫秒。`bodyMiB` 和 `headerKiB` 分别用 MiB 和 KiB。

默认位置没有文件时沿用内置设置。指定的文件不可读、字段拼错、数值越界或代理地址不合法时，网关保持关闭，原设置、密钥摘要和账号管理不受覆盖。修正后重新加载插件。回退时可移除对应环境变量并将文件移到备份位置，保留 `gateway.json`。

## 自定义兼容账号

例如已有自定义 ACP 账号 `team-chat`，在该账号内配置了成对的 `OPENAI_BASE_URL` 和 `OPENAI_API_KEY`，并已选择模型。若上游兼容 OpenAI Chat，可将以下字段合入策略文件。

```json
{
  "providers": {
    "team-chat": { "protocol": "openai", "auth": "bearer" }
  }
}
```

`protocol` 支持 `openai`、`anthropic`，`auth` 支持 `bearer`、`x-api-key`。地址与密钥必须在同一账号内匹配 [支持的变量组合](../shared/provider-adapters.json)。不读取全局密钥，不覆盖内置官方路由，不接受自定义跳转地址。配置了代理的账号继续通过 Agent 使用。完成后在 **模型管理** 中确认并授权具体模型。

## 后台任务与安装位置

这些环境变量由主机进程读取。超出安全范围时使用内置值，并在主机日志提示变量名。签到时刻和时区仍可在工作台单独设置。

| 主机环境变量 | 默认值 | 范围或用途 |
| --- | --- | --- |
| `PASEO_ACCOUNTS_MODEL_INTERVAL_MIN` | 300 | Codex 模型检查间隔，5 至 10080 分钟 |
| `PASEO_ACCOUNTS_CHECKIN_INTERVAL_MIN` | 5 | 签到轮询，1 至 60 分钟 |
| `PASEO_ACCOUNTS_CHECKIN_STAGGER_MS` | 4000 | 签到错峰上限，0 至 30000 毫秒 |
| `PASEO_ACCOUNTS_RESET_INTERVAL_MIN` | 5 | 已开启自动重置的账号检查间隔，1 至 1440 分钟 |
| `PASEO_ACCOUNTS_LOGIN_TIMEOUT_MIN` | 5 | 本机登录等待，1 至 30 分钟 |
| `PASEO_ACCOUNTS_STARTUP_MS` | 15000 | 模型检查和签到首次启动延迟，1000 至 300000 毫秒 |
| `PASEO_INSTALL_DIR` | 自动查找 | Windows 下指定受信任的 Paseo 安装根目录，使用绝对路径。已有 `PASEO_BIN` 仍优先指定主程序 |

## 维护者

| 配置源 | 内容 |
| --- | --- |
| [access-defaults.json](../shared/access-defaults.json) | 网关默认性能、容量及客户端工具定义数、参数字节数、嵌套深度和调用数量上限 |
| [access.json](../shared/access.json) | 通道、地址、快捷键和配套客户端默认值 |
| [provider-presets.json](../shared/provider-presets.json) 与 [model-profiles.json](../shared/model-profiles.json) | ACP 预设、默认模型、推理选项和匹配顺序 |
| [provider-adapters.json](../shared/provider-adapters.json) 与 [vendor-endpoints.json](../shared/vendor-endpoints.json) | 协议、凭据配对、Agent 启动模式、沙箱选项和受信任的服务商地址 |
| [operations.json](../shared/operations.json) 与 [launcher-config.json](../shared/launcher-config.json) | 定时任务、依赖包、独立启动与便携登录版本 |
| [package.json](../package.json) | 插件版本及源码仓库 |

更改配置源后在仓库根目录运行 `npm run config:sync`，然后执行 `npm run typecheck`。类型检查会先运行 `npm run config:check` 校验扩展、桌面端、部署示例和独立运行文件的一致性。同步脚本只读取仓库内公开的配置源。涉及协议行为、外部凭据去向和可执行程序的更改需要代码审查和针对性测试。
