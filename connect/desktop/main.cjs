const { app, BrowserWindow, globalShortcut, ipcMain, session } = require("electron");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const page = join(__dirname, "..", "extension", "panel.html");
let connectedTimeout;
let win,
  client,
  controller,
  connectedUrl,
  registered = false;
function show() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  win.webContents.send("panel:focus");
}
function invoke(name, handler) {
  ipcMain.handle("panel:" + name, async (event, ...args) => {
    if (
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame ||
      event.senderFrame.url !== pathToFileURL(page).href
    )
      throw Error("Invalid window");
    try {
      return { ok: true, value: await handler(...args) };
    } catch (error) {
      return { ok: false, status: Number(error.status) || 0 };
    }
  });
}
async function launch() {
  const { transport, gatewayRoot } = await import("../extension/transport.mjs");
  const { desktopOptions } = await import("../client-options.mjs");
  const options = desktopOptions(process.env);
  const hotkey = options.shortcut;
  session.defaultSession.setPermissionRequestHandler((_, __, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  win = new BrowserWindow({
    title: "Paseo",
    ...options.window,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      devTools: false,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());
  win.webContents.on("before-input-event", (event, input) => {
    if (input.key === "Escape" && input.type === "keyDown") {
      event.preventDefault();
      if (registered) win.hide();
      else win.minimize();
    }
  });
  win.on("closed", () => {
    controller?.abort();
    app.quit();
  });
  try {
    registered = Boolean(hotkey) && globalShortcut.register(hotkey, show);
  } catch {
    registered = false;
  }
  invoke("info", () => ({
    registered,
    hotkey,
    url: connectedUrl ?? options.url,
    timeout: connectedTimeout ?? options.timeout,
    models: Boolean(client),
  }));
  invoke("connect", async (url, key, timeout = options.timeout) => {
    const root = gatewayRoot(url);
    const candidate = transport({ url: root, key, channel: "desktop", timeout });
    const models = await candidate.models({ signal: AbortSignal.timeout(options.discovery) });
    client = candidate;
    connectedUrl = root;
    connectedTimeout = timeout;
    return models;
  });
  invoke("models", () => client.models({ signal: AbortSignal.timeout(options.discovery) }));
  invoke("forget", () => {
    controller?.abort();
    client = undefined;
    connectedUrl = undefined;
    connectedTimeout = undefined;
  });
  invoke("cancel", () => controller?.abort());
  invoke("ask", async (model, messages) => {
    if (!client || controller || typeof model !== "string" || !Array.isArray(messages))
      throw Error("Unavailable");
    controller = new AbortController();
    try {
      for await (const chunk of client.stream(model, messages, { signal: controller.signal })) {
        if (win.isDestroyed() || controller.signal.aborted) break;
        win.webContents.send("panel:delta", chunk);
      }
    } finally {
      controller = undefined;
    }
  });
  win.once("ready-to-show", show);
  await win.loadFile(page);
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", show);
  app.on("activate", show);
  app.on("will-quit", () => globalShortcut.unregisterAll());
  app
    .whenReady()
    .then(launch)
    .catch(() => {
      console.error("Paseo desktop failed to start.");
      app.quit();
    });
}
