# Paseo 接入中心

[通用接入步骤与可复制示例](GUIDE.zh-CN.md) · [English connection guide](GUIDE.md) · [配置与升级说明](CONFIGURATION.md)

工作台负责账号、可用模型和访问授权。每个应用使用自己的密钥，调用时只会看到自己有权使用的模型。首次安装默认关闭服务，开放模型、接入主机和访问密钥均为空。

| 用途 | 在「接入指南」选择 | 客户端填写 | 使用方式 |
| --- | --- | --- | --- |
| AI 对话软件 | API | 根地址 + `/v1` | 选择 OpenAI 兼容接口 |
| AI 工具 | MCP | 根地址 + `/mcp` | Streamable HTTP |
| IDE | ACP | 根地址 | Node.js 启动 [acp.mjs](acp.mjs) |
| 自研网站 | SDK | 根地址 | 后端引入 [sdk.mjs](sdk.mjs) |
| 桌面快捷问答 | 桌面端 | 根地址 | Ctrl / ⌘ + Shift + Space |
| 浏览器选文 | 浏览器扩展 | 根地址 | Ctrl / ⌘ + Shift + Y |

根地址在插件主机上默认为 `http://127.0.0.1:8787`。其他设备使用 [配置 HTTPS 后](#线上工作台) 的地址，例如 `https://workbench.example.com/ai`。手机或其他电脑上的 `127.0.0.1` 指向那台设备自己。

升级前请看 [配置与升级说明](CONFIGURATION.md)。常用设置在面板中完成，主机策略和环境变量均为可选。远程直连上游使用 HTTPS，本机回环可用 HTTP。

## 三步开通

1. 打开 **账号管理**，在主机栏确认要接入的账号已启用、已登录且配置了可用模型。任意目标下的 **接入中心 → 服务设置** 都指向同一个管理中心，在这里启用服务。
2. 在 **模型管理** 里选中要提供的模型，点 **保存并应用**。优先选择直连 API，复制完整模型 ID。需要远端模型时先完成 [跨主机设置](#跨主机-agent)。
3. 在 **接入指南** 选通道并复制地址。点 **前往授权**，给应用命名，选择有效期和模型，点 **创建密钥**。点 **复制密钥**，将它存入该应用的密钥管理器。先列出模型，再试发一条简短消息。

**统一授权** 同时检查通道、有效期、全局模型列表和密钥模型列表。默认有效期 30 天。打开「包含将来开放的模型」会随全局列表扩展权限。Agent 还需要单独打开「允许调用 Agent」。早于通道授权的密钥仍只允许本机 Agent。使用远端 Agent 请另发密钥。默认最多保存 64 个，包括已过期的密钥。

### 管理已有密钥

打开 **接入中心 → 统一授权**，在对应记录下操作。

| 操作 | 对客户端的影响 |
| --- | --- |
| 复制密钥 | 已保存加密副本时直接复制。被浏览器拦截时，在弹出的面板重试，或点 **显示密钥** 手动复制。 |
| 补录旧密钥 | 点 **复制密钥**，在插件内粘贴原 Key，点 **校验并保存**。校验通过后可重复复制，原 Key 继续有效。 |
| 编辑 | 修改名称、通道、有效期、Agent 权限和模型，点 **保存更改**。默认保留原到期时间。另选天数后从保存时起算。收紧权限可能中断相关请求。 |
| 重置 | 适用于原 Key 遗失。确认后原 Key 立即失效，授权范围和到期时间不变。把新 Key 填入所有使用该记录的客户端。 |
| 撤销 | 立即失效并中断相关请求，无法撤回。需要平滑换 Key 时，先另建一条授权，逐个客户端切换并验证，再撤销旧 Key。 |

旧记录只有验证摘要，无法从中取回原文。升级、刷新或普通调用不会自动补录或重新签发密钥。不要把密钥发到聊天、工单或日志里。显示 0/0 时仍可编辑原记录，实际调用前请在 **模型管理** 中开放所需模型并保存。

## 线上工作台

已有工作台域名时，建议在同一域名下使用独立的 `/ai/` 前缀。下面以网关端口 8787 为例。**升级插件不会自动修改线上反向代理。**

### Docker Compose 与 Traefik

[叠加配置](deploy/compose.gateway.yaml) 适用于服务名为 `paseo`、已启用 Traefik Docker 路由、入口名为 `https`、证书解析器为 `letsencrypt` 的工作台。在部署目录保留原有配置，将此文件复制到原 Compose 文件旁，在服务器本地的环境文件中增加域名，不带协议和路径。

```dotenv
PASEO_GATEWAY_HOST=workbench.example.com
```

在该目录先校验。安排好维护窗口后再应用，应用过程中工作台容器可能重建。后续部署也要带上两个文件。

```sh
docker compose -f compose.yaml -f compose.gateway.yaml config --quiet
docker compose -f compose.yaml -f compose.gateway.yaml up -d --no-deps paseo
```

模板默认匹配 HTTPS 下的 `/ai/` 路径，移除 `/ai` 后转到容器内 8787。包含代理限速与在途请求上限。保留现有工作台和 WebSocket 路由。仅在可信私有网络使用此模式，**不要发布 8787 到宿主机或公网**。修改 `PASEO_GATEWAY_PORT` 会同时更新插件监听端口和代理目标。无需修改模板。

| 部署环境变量 | 默认值 | 作用 |
| --- | --- | --- |
| `PASEO_GATEWAY_HOST` | 必填 | 工作台域名，不含协议、端口、路径 |
| `PASEO_GATEWAY_PREFIX` | `/ai` | 必须以 `/` 开头，末尾不加 `/` |
| `PASEO_GATEWAY_PORT` | 8787 | 容器内网关端口，面板只读 |
| `PASEO_GATEWAY_ENTRYPOINT`、`PASEO_GATEWAY_CERT_RESOLVER` | `https`、`letsencrypt` | 已有入口和证书解析器 |
| `PASEO_GATEWAY_PRIORITY` | 160 | 代理路由优先级 |
| `PASEO_GATEWAY_RATE`、`PASEO_GATEWAY_BURST`、`PASEO_GATEWAY_INFLIGHT` | 12、24、64 | 代理平均速率、突发量和在途请求上限 |

回退前先在接入中心关闭服务，再用原 Compose 配置重建工作台服务。

### 其他反向代理

- 代理与插件同机时，在工作台进程设置 `PASEO_ACCOUNTS_PUBLIC_URL=https://workbench.example.com/ai`，继续使用回环监听。
- 仅当代理通过独立的私有容器网络连接时，同时设置 `PASEO_ACCOUNTS_PROXY=1`。只有配置有效 HTTPS 地址且显式启用代理模式才会监听 `0.0.0.0`。修改环境变量后需重启对应服务。
- 将 `/ai/` 转至 `http://127.0.0.1:8787/` 或私有容器地址。去掉前缀，保留 Authorization、Origin 和流式响应，关闭缓存及响应缓冲。读取超时应覆盖网关请求超时。网关使用独立密钥，避免把请求重定向至工作台登录页面。代理日志中不要记录请求正文和认证头。

启用后，匿名请求 `GET /ai/v1/models` 应返回 HTTP 401 和 JSON，加入有效 API 密钥后应返回 HTTP 200。返回工作台 HTML 时检查路由优先级和前缀。

## API

把通道选为 API，在客户端填写 Base URL、网关密钥和完整模型 ID。以下示例使用 POSIX Shell，先通过密钥管理器设置 `PASEO_GATEWAY_KEY`。将示例中的 `my-account/my-model` 替换为列表返回的 ID。

```sh
ROOT=https://workbench.example.com/ai
curl -sS "$ROOT/v1/models" -H "Authorization: Bearer $PASEO_GATEWAY_KEY"
curl -N "$ROOT/v1/chat/completions" \
  -H "Authorization: Bearer $PASEO_GATEWAY_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"my-account/my-model","messages":[{"role":"user","content":"你好"}],"stream":true}'
```

| 类型 | 支持的 POST 路径 | 适用范围 |
| --- | --- | --- |
| OpenAI 兼容直连 | `/v1/chat/completions`、`/v1/responses` | 原生转发，功能以实际服务为准 |
| Claude 直连 | `/v1/messages`、`/v1/chat/completions` | 原生 Messages 或文本对话转换 |
| Agent | 上述三条路径 | 文本对话、客户端工具调用和流式输出，每次新建后台会话 |

直连需要可用的 API 密钥。自定义代理账号、仅 CLI 登录的账号可检查是否有对应的 Agent 路径。不会在直连失败后自动改用 Agent。Agent 请求请携带对话历史，不支持附件或持久化响应 ID。上游提供本轮用量时，网关会返回输入与输出 token 数，可能包含工具定义和提示词。Chat 流式请求请启用 `stream_options.include_usage` 并兼容最后一个 `choices` 为空数组的用量事件。上游未报告时，计数缺失或 Messages 中的占位零值表示用量未知。上游只提供 Responses 时，使用 API 通道直接请求该端点。其他配套客户端需要文本 Chat Completions 能力。

### Windows 上的 DBX 和 Motty

在运行网关的工作台上手动升级账号管理插件至 1.8.0 或更高版本。已有可用密钥、模型授权和公网地址可以沿用。更新后新开一次对话，避免带入旧的失败记录。

| 设置 | DBX | Motty |
| --- | --- | --- |
| 服务商 | OpenAI Compatible | OpenAI 兼容接口 |
| 接口类型 | `/chat/completions` | Chat Completions |
| Base URL | 复制接入中心的 API 地址，示例 `https://workbench.example.com/ai/v1` | 同左 |
| API Key | 授予 API 通道的网关密钥 | 建议单独签发一把，便于撤销 |
| 模型 | 获取模型列表后选择完整 ID，保留 `agent/` 前缀 | 同左 |

地址中只保留一个 `/v1`。两个客户端都会补全请求路径，使用 API Key 时无需再添加 Authorization 请求头。使用 `agent/…` 需要在密钥上开启 **允许调用 Agent**，并授权对应模型。

1. 先用 Motty 的“仅问答”或 DBX 的问答模式发送“只回复 OK”，验证普通回复。即使在问答模式，应用也可能随请求声明工具。
2. 在隔离的测试库里切换到 DBX Agent，要求它生成并预览一条只读查询。检查目标连接、SQL 和审批选项后再执行。Motty 的终端操作同样应先核对连接和命令。
3. 工具描述、对话和客户端回传的结果会发给所选模型。只发送必要的脱敏数据，保留客户端的权限检查，避免自动执行写入、删除或终端命令。

| 现象 | 处理方式 |
| --- | --- |
| 能列出模型，对话报 `400 text_only` | 检查实际转发到的插件主机和版本。旧版网关会拒绝带工具的 Agent 请求。 |
| `400 missing_tool_result` 或 `unexpected_tool_result` | 新建会话。自研客户端需按调用 ID 回传每个工具的结果，并附完整历史。 |
| `502 invalid_client_tool_call` | 模型没有按约定返回有效结果。尝试支持结构化输出的模型，检查工具定义和参数。网关不会转发未通过校验的调用。 |
| HTTP 200 返回网页或提示 401 | 网页通常表示反向代理没有匹配 API 路由。401 请检查密钥、有效期和请求头。 |

### Agent 工具调用范围

Chat Completions 支持 `tools`、`tool_calls` 和 `role: tool`，Responses 使用 `function_call` 和 `function_call_output`，Messages 使用 `tool_use` 和 `tool_result`。函数由客户端提供、授权和执行。网关不会把这些函数注册为主机工具。普通文本请求可以直接流式返回。携带工具的请求会等模型本轮输出通过校验后再返回 JSON 或 SSE，首段内容可能稍晚。

网关核对本轮可用的函数名、调用数量、参数结构及常用类型、必填项、枚举和额外属性限制。客户端仍需按完整业务规则检查参数并决定是否执行。工具结果属于外部输入。不要仅凭模型建议授予新的操作权限。

## MCP

请先在 **统一授权** 选择 MCP 通道和允许使用的模型。仅有 API 权限的密钥不能调用 MCP。选择 **接入指南 → MCP**，按客户端支持的格式复制。只接受单个服务器时复制「单条配置」。完整文件中已有其他服务时，只合并所需条目。

Motty 0.5.20 的「设置 → MCP」用于向其他客户端开放 Motty，本身没有导入外部 MCP 的入口。要在右侧 AI 助手中使用模型，请按 [API 方式](#windows-上的-dbx-和-motty) 配置。要在 Motty 里调用网关的 MCP 工具，点 **＋ → 本地终端 → PowerShell**，在已安装并配置好 Codex CLI 的电脑上使用 [Codex · PowerShell 示例](GUIDE.zh-CN.md#mcp)，输入独立的 MCP 密钥后通过 `/mcp` 确认工具。参阅 [Motty MCP 服务说明](https://motty.page/zh/docs/assistant/mcp)、[Codex MCP 配置](https://developers.openai.com/codex/mcp/) 和 [VS Code MCP 配置](https://code.visualstudio.com/docs/copilot/reference/mcp-configuration)。

在支持 Streamable HTTP 的工具中新增服务器，填入下列 URL 与请求头。按工具的密钥存储方式替换占位符。不要将含真实密钥的配置提交到项目。

```json
{
  "mcpServers": {
    "paseo-models": {
      "type": "http",
      "url": "https://workbench.example.com/ai/mcp",
      "headers": { "Authorization": "Bearer <MCP_KEY>" }
    }
  }
}
```

先调用 `list_models`，再调用 `ask_model`，参数示例为 `{"model":"my-account/my-model","prompt":"请用一句话解释缓存"}`。这是无状态工具接口，使用 POST，GET 返回 405 属于正常行为。可查阅 [MCP 传输规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)。它与 Paseo 自身的主机管理 MCP 分开。

## ACP

在支持 [ACP](https://agentclientprotocol.com/protocol/v1/session-setup) 的 IDE 里选择本地 stdio 进程，命令填 `node`，参数填 [acp.mjs](acp.mjs) 的绝对路径。使用 Node.js 22.12 或更高版本，保留整个 `connect` 目录。在 IDE 的环境变量或密钥配置中填入以下内容。

| 变量 | 值 |
| --- | --- |
| `PASEO_GATEWAY_URL` | 网关根地址 |
| `PASEO_GATEWAY_KEY` | ACP 专用密钥 |
| `PASEO_GATEWAY_MODEL` | 可选的完整模型 ID，默认使用首个获授权模型 |
| `PASEO_GATEWAY_TIMEOUT_MS`、`PASEO_GATEWAY_DISCOVERY_MS` | 请求与模型发现超时，默认 130000 和 12000 毫秒。桌面端也支持 |
| `PASEO_ACP_MAX_SESSIONS` | 最多会话数，默认 32，可选 1 至 256 |
| `PASEO_ACP_HISTORY_MESSAGES`、`PASEO_ACP_HISTORY_CHARS` | 每会话历史消息数和字符数，默认 24、256000，上限 256、2097152 |

支持文本对话、流式输出、切换模型、取消与关闭会话。每个会话仅在内存保留最近的对话，切换模型会清空历史。适配器不申请 IDE 读写文件或执行终端命令的权限。启用 Agent 时仍需信任目标主机的执行环境。

## JavaScript 与 TypeScript SDK

保留整个 `connect` 目录，在网站后端的 ES 模块中使用。SDK 自带 [类型声明](sdk.d.mts)，使用 Node.js 22.12 或更高版本，无需安装第三方包。

```js
import { createGateway } from "./connect/sdk.mjs";

const ai = createGateway({
  url: process.env.PASEO_GATEWAY_URL,
  key: process.env.PASEO_GATEWAY_KEY,
  timeout: 130000,
});
const [model] = await ai.models();
if (!model) throw new Error("请检查模型授权");
const messages = [{ role: "user", content: "你好" }];
for await (const text of ai.stream(model, messages)) process.stdout.write(text);
```

普通请求使用 `await ai.chat(model, messages)`。三个方法都接受末尾选项 `{ signal }`，可将网站请求断开的信号传入。HTTP 错误可读取 `error.status`。密钥只留在后端，网站仍需为自己的用户鉴权和限流。

### WorkBuddy 登录失效

上游可能在标注的过期时间前撤销授权。即使 ACP 能列出模型，聊天仍可能失败。从 1.9.9 起，网关在本机托管的中国站个人账号聊天失败时，会用该账号尚未到期的登录查询官方额度接口。仅当接口返回 401 时，网关才暂时停用这份登录并返回 HTTP 424（`upstream_login_expired`）。403、限流和网络超时不会触发停用。访问凭据过期但仍可续期时，CLI 仍可尝试续期。

1. 在来源主机打开独立的 `codebuddy`，输入 `/login`，选择中国站并登录**原账号**。
2. 在账号管理选中原卡片（例如 `workbuddy2`），勾选共享登录，重新下发到原目标主机。在支持 Web Crypto 且来源主机有可用 Paseo 终端和工作区时，插件可在下发前核验直连的中国站个人登录。旧登录被拒绝或到期时，仅采用同一用户、同一站点且经过验证的更新登录。找不到匹配的新登录时，明确被拒绝的旧登录不会覆盖目标。也可以在目标账号填写有效的上游 API Key。
3. 刷新接入中心和客户端的模型列表，再试一次。模型授权和桌面端密钥会保留。网关只在内存中记住该账号和登录的失效记录两分钟，更换登录即可重新检查。独立安装的桌面端或浏览器扩展需要同步更新 `connect` 目录才能显示新提示。

## 桌面端

从插件 Git 仓库下载完整源码，在本机安装 Node.js 与 npm，进入源码根目录执行以下命令。首次运行需要下载 Electron。

```sh
cd connect/desktop
npm ci
npm start
```

填入根地址和桌面端专用密钥，验证后选择模型。默认按 Ctrl / ⌘ + Shift + Space 唤起，Ctrl / ⌘ + Enter 发送，Esc 隐藏。快捷键被占用时从任务栏打开。可在生成中停止，切换模型或点「新对话」清空上下文。关闭窗口退出，密钥仅保存在本次进程内。

启动前可用 `PASEO_GATEWAY_URL` 设置默认根地址，`PASEO_GATEWAY_SHORTCUT` 改为其他 Electron 快捷键组合，例如 `CommandOrControl+Shift+U`。设为 `off` 可关闭全局快捷键，Esc 将最小化窗口。桌面端和浏览器扩展均可在 **连接选项** 调整请求超时，单位为秒。

## 浏览器扩展

1. 打开 `chrome://extensions` 或 `edge://extensions`，启用开发者模式，选择「加载已解压的扩展程序」，定位到 [connect/extension](extension)。
2. 打开扩展，点击复制它显示的 `chrome-extension://…` 来源，粘贴到网关 **服务设置 → 浏览器来源**，保存。多个来源用逗号分隔。
3. 输入根地址和仅限浏览器扩展的密钥，允许访问所选网关。默认快捷键为 Ctrl / ⌘ + Shift + Y，可在浏览器扩展快捷键页修改。可选择网页文字再打开扩展，点击读取选区，确认内容后手动发送。浏览器内部页面可手动粘贴。

扩展仅可使用直连模型，凭据保存在浏览器会话存储中。「断开并清除」会移除会话密钥，并请求浏览器收回该网关的[可选访问权限](https://developer.chrome.com/docs/extensions/reference/api/permissions)。关闭弹窗会中断当前对话。重新安装后如扩展 ID 改变，需要更新允许来源。切勿把带有 Agent 权限的通用密钥交给浏览器。

## 跨主机 Agent

1. 在工作台连接可信的 Paseo 主机。在目标主机按面板提示打开同名空目录作为专用工作区，默认名为 `paseo-gateway`，确保只存在一个这样命名的活跃工作区。
2. 打开工作台 **模型管理 → 接入其他主机**，选择目标主机并保存。确认只开放所需的 `agent/remote~…` 模型，再保存。远端凭据保留在目标主机。
3. 单独创建允许 Agent 的受限密钥。工作区被移除或改名时调用会失败，不会自动改用普通项目目录。重建工作区后请重新核对模型 ID 和密钥范围。

**只向可信调用者提供 Agent 权限。** 插件请求拒绝未授权工具，优先使用只读或规划模式，并在结束后归档会话。专用目录并非系统沙箱，服务商或 CLI 仍可能访问主机文件、调用工具或保留记录。请使用受限系统账号，避免把陌生网页和不可信用户输入直接交给 Agent。

## 性能、安全与故障排查

- 默认每个密钥每分钟 60 次，每台网关同时 4 个请求，超时 120 秒。先按上游并发配额调节。刷新面板可查看本次进程的调用次数、失败数、并发和最近耗时。
- 网关复用模型目录，默认本机缓存 5 秒、远端缓存 15 秒。远端并行探测，默认单轮最多等待约 4.5 秒。指定本机模型的请求不会等待远端目录。服务设置保存和手动刷新会重新读取目录。
- 通道按请求路径鉴权，持有密钥即可使用它允许的通道。每个客户端使用独立短期密钥。带 Origin 的请求需要完整来源且无法使用 Agent。服务端使用摘要验证密钥。撤销会中断相关请求。上游可能已产生费用。
- 配置、验证摘要和加密副本在 `$PASEO_HOME/plugin-data/provider-accounts/gateway.json`。主机加密密钥[单独保存](CONFIGURATION.md#密钥存储与迁移)。不要上传该目录、登录文件、会话、日志和环境变量。不要把共享密钥写入前端、URL 或聊天记录。

| 现象 | 处理 |
| --- | --- |
| 提示主机配置无效 | 按 [主机配置说明](CONFIGURATION.md) 检查路径、字段和环境变量，修复后重新加载插件 |
| 模型列表为空 | 核对账号、可选模型、全局模型和密钥范围。Agent 另需对应权限与可用主机 |
| 401 / 403 | 检查密钥是否过期、通道是否匹配、Origin 是否与允许列表完全相同 |
| 404 / 405 | 检查代理前缀、接口、HTTP 方法和模型 ID，避免重复 `/v1` |
| 413 / 415 | 使用 JSON 请求体，默认上限 4 MiB，可在「性能与容量」调节。设置 `Content-Type: application/json` |
| 429 | 减少并行调用，检查网关限流和上游配额，按 Retry-After 等待 |
| 502 / 503 / 504 | 检查容器端口、代理超时、账号登录和上游状态。长请求不自动重放 |
| 有回复但不能流式显示 | 关闭代理缓冲，检查上游是否支持 SSE 和所选接口 |
