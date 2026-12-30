const { contextBridge, ipcRenderer } = require("electron");
const invoke =
  (name) =>
  (...args) =>
    ipcRenderer.invoke("panel:" + name, ...args);
contextBridge.exposeInMainWorld("paseoDesktop", {
  info: invoke("info"),
  connect: invoke("connect"),
  models: invoke("models"),
  forget: invoke("forget"),
  cancel: invoke("cancel"),
  ask: invoke("ask"),
  onDelta: (receive) => {
    ipcRenderer.on("panel:delta", (_, value) => receive(value));
  },
  onFocus: (focus) => {
    ipcRenderer.on("panel:focus", () => focus());
  },
});
