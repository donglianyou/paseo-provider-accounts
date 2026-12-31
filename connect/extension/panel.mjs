import { gatewayRoot, transport, localUrl, defaults } from "./transport.mjs";

const $ = (id) => document.getElementById(id);
const desktop = window.paseoDesktop;
let client,
  controller,
  busy = false,
  connected = false,
  history = [],
  active = false,
  answer = "";
let frame = 0;
let savedOrigin;
const permission = (origin) => ({ origins: [origin + "/*"] });
async function releaseOrigin(origin) {
  if (origin) await chrome.permissions.remove(permission(origin)).catch(() => false);
}
function notice(text = "", success = false) {
  $("notice").textContent = text;
  $("notice").hidden = !text;
  $("notice").classList.toggle("ok", success);
}
function problem(error) {
  const messages = {
    401: "密钥已失效，请重新连接。",
    403: "请核对密钥通道和浏览器来源。",
    404: "模型不可用，请刷新列表。",
    413: "文本过长，请缩短后重试。",
    424: "WorkBuddy 登录已失效。请在来源主机的 CodeBuddy CLI 输入 /login，登录原账号，重新下发并刷新模型。无需更换桌面端密钥。",
    429: "请求太频繁，请稍后重试。",
    502: "模型暂不可用，请检查上游账号。",
    503: "服务暂不可用，请检查网关和模型主机。",
    504: "请求超时，请重试。",
  };
  notice(messages[error.status] || "无法连接，请检查地址、授权、网络或主机状态。");
}
function showSetup(show) {
  $("setup").hidden = !show;
  $("chat").hidden = show;
  $("forget").hidden = !connected && !savedOrigin;
  $("settings").disabled = !connected || busy;
  if (!show) $("prompt").focus();
}
function loading(value) {
  busy = value;
  for (const id of [
    "settings",
    "model",
    "connect",
    "forget",
    "refresh",
    "selection",
    "reset",
    "url",
    "timeout",
    "key",
  ])
    $(id).disabled = value;
  $("settings").disabled = value || !connected;
  $("send").disabled = value && !active;
  $("send").textContent = active ? "停止" : "发送 ↗";
}
async function invoke(name, ...args) {
  const result = await desktop[name](...args);
  if (!result.ok) throw Object.assign(Error(), { status: result.status });
  return result.value;
}
function reset() {
  history = [];
  answer = "";
  $("copy").disabled = true;
  $("answer").textContent = "发送后在这里查看回复。";
  notice();
}
function populate(models) {
  const previous = $("model").value;
  $("model").replaceChildren(...models.map((id) => new Option(id, id)));
  if (models.includes(previous)) $("model").value = previous;
  else reset();
  connected = true;
  $("state").textContent = "已连接 · " + models.length;
  $("state").className = "online";
  showSetup(false);
  if (!models.length) notice("没有可用模型，请在工作台核对模型授权和密钥范围。");
}
async function extensionConnect(root, key, restore, timeout) {
  const origin = new URL(root).origin;
  const allowed = restore
    ? await chrome.permissions.contains(permission(origin))
    : await chrome.permissions.request(permission(origin));
  if (!allowed) {
    notice("需要允许访问指定网关。");
    return;
  }
  try {
    const candidate = transport({ url: root, key, channel: "extension", timeout });
    const models = await candidate.models({ signal: AbortSignal.timeout(defaults.discoveryMs) });
    if (!restore) await chrome.storage.session.set({ connection: { url: root, key, timeout } });
    if (savedOrigin && savedOrigin !== origin) await releaseOrigin(savedOrigin);
    savedOrigin = origin;
    client = candidate;
    return models;
  } catch (error) {
    if (savedOrigin !== origin) await releaseOrigin(origin);
    throw error;
  }
}
async function connect(url, key, restore = false) {
  loading(true);
  notice();
  try {
    const root = gatewayRoot(url);
    const timeout = Math.round($("timeout").valueAsNumber * 1000);
    let models;
    if (desktop) {
      models = restore ? await invoke("models") : await invoke("connect", root, key, timeout);
    } else {
      models = await extensionConnect(root, key, restore, timeout);
      if (!models) return;
    }
    $("url").value = root;
    $("key").value = "";
    reset();
    populate(models);
  } catch (error) {
    problem(error);
  } finally {
    loading(false);
  }
}
$("auth").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!busy) void connect($("url").value, $("key").value);
});
$("refresh").addEventListener("click", async () => {
  loading(true);
  notice();
  try {
    populate(
      desktop
        ? await invoke("models")
        : await client.models({ signal: AbortSignal.timeout(defaults.discoveryMs) }),
    );
  } catch (error) {
    problem(error);
  } finally {
    loading(false);
  }
});
$("settings").addEventListener("click", () => {
  notice();
  showSetup($("setup").hidden);
});
$("forget").addEventListener("click", async () => {
  loading(true);
  try {
    if (desktop) await invoke("forget");
    else {
      await chrome.storage.session.remove("connection");
      await releaseOrigin(savedOrigin);
      savedOrigin = undefined;
    }
    client = undefined;
    connected = false;
    $("key").value = "";
    $("prompt").value = "";
    $("model").replaceChildren();
    reset();
    $("state").textContent = "未连接";
    $("state").className = "";
    showSetup(true);
  } catch (error) {
    problem(error);
  } finally {
    loading(false);
  }
});
$("model").addEventListener("change", reset);
$("reset").addEventListener("click", () => {
  reset();
  $("prompt").value = "";
  $("prompt").focus();
});
async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    notice("已复制", true);
  } catch {
    notice("请选中文本后复制。");
  }
}
$("copy").addEventListener("click", () => copy(answer));

function paint() {
  frame = 0;
  const area = $("answer");
  const bottom = area.scrollHeight - area.scrollTop - area.clientHeight < 40;
  area.textContent = answer;
  if (bottom) area.scrollTop = area.scrollHeight;
}
function append(chunk) {
  if (!active) return;
  answer += chunk;
  if (!frame) frame = requestAnimationFrame(paint);
}
async function ask() {
  if (active) {
    controller.abort();
    if (desktop) await invoke("cancel");
    return;
  }
  if (busy || !connected || $("chat").hidden) return;
  const model = $("model").value,
    text = $("prompt").value.trim();
  if (!model || !text) {
    notice("请选择模型并输入问题。");
    return;
  }
  controller = new AbortController();
  const messages = [...history, { role: "user", content: text }];
  answer = "";
  active = true;
  loading(true);
  notice();
  $("copy").disabled = true;
  $("answer").textContent = "正在生成…";
  try {
    if (desktop) await invoke("ask", model, messages);
    else
      for await (const chunk of client.stream(model, messages, { signal: controller.signal }))
        append(chunk);
    if (controller.signal.aborted) {
      notice("已停止");
      return;
    }
    if (!answer) throw Error();
    history = [...messages, { role: "assistant", content: answer }].slice(
      -defaults.historyMessages,
    );
    while (history.reduce((n, m) => n + m.content.length, 0) > defaults.historyChars)
      history.splice(0, 2);
    if ($("prompt").value.trim() === text) $("prompt").value = "";
  } catch (error) {
    if (controller.signal.aborted) notice("已停止");
    else problem(error);
  } finally {
    if (frame) cancelAnimationFrame(frame);
    paint();
    $("copy").disabled = !answer;
    active = false;
    loading(false);
    $("prompt").focus();
  }
}
$("send").addEventListener("click", ask);
$("prompt").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.isComposing && !busy) {
    event.preventDefault();
    void ask();
  }
});
async function start() {
  $("url").value = localUrl;
  $("timeout").max = String(defaults.limits.timerMs / 1000);
  $("timeout").value = defaults.timeoutMs / 1000;
  $("prompt").maxLength = defaults.inputChars;
  showSetup(true);
  if (desktop) {
    document.body.classList.add("desktop");
    $("hint").textContent = "在工作台的统一授权页创建「桌面端」密钥。";
    $("mode").textContent = "Esc 隐藏";
    desktop.onDelta(append);
    desktop.onFocus(() => {
      if (!$("chat").hidden) $("prompt").focus();
    });
    const info = await invoke("info");
    $("url").value = info.url;
    $("timeout").value = info.timeout / 1000;
    const unavailable = info.hotkey ? "快捷键不可用，可从任务栏打开" : "已关闭全局快捷键";
    $("shortcut").textContent = info.registered
      ? info.hotkey.replace("CommandOrControl", "Ctrl / ⌘").split("+").join(" + ") + " 唤起"
      : unavailable;
    if (!info.registered) $("mode").textContent = "Esc 最小化";
    if (info.models) {
      $("url").value = info.url;
      $("forget").hidden = false;
      await connect(info.url, "", true);
    }
  } else {
    $("hint").textContent = "在工作台创建「浏览器扩展」密钥，仅可使用直连模型。";
    $("extension").hidden = false;
    $("selection").hidden = false;
    const commands = await chrome.commands.getAll();
    $("shortcut").textContent =
      commands.find((command) => command.name === "_execute_action")?.shortcut ||
      "在浏览器中设置快捷键";
    $("mode").textContent = "选中文本需手动发送";
    $("origin").textContent = location.origin;
    $("origin").addEventListener("click", () => copy(location.origin));
    $("selection").addEventListener("click", async () => {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        const [result] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          args: [defaults.inputChars],
          func: (limit) => window.getSelection()?.toString().slice(0, limit),
        });
        if (!result.result) {
          notice("请先在网页中选择一段文字。");
          return;
        }
        $("prompt").value = result.result;
        $("prompt").focus();
        notice("已填入，请确认内容后发送。", true);
      } catch {
        notice("此页面不允许读取选区，请手动粘贴文本。");
      }
    });
    const { connection } = await chrome.storage.session.get("connection");
    if (connection) {
      savedOrigin = new URL(connection.url).origin;
      $("forget").hidden = false;
      $("url").value = connection.url;
      $("timeout").value = (connection.timeout ?? defaults.timeoutMs) / 1000;
      await connect(connection.url, connection.key, true);
    }
  }
}
start().catch(problem);
