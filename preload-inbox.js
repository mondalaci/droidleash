const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("sms", {
  ready: () => ipcRenderer.send("inbox-ready"),
  onState: (cb) => ipcRenderer.on("state", (_e, s) => cb(s)),
  onPhonebook: (cb) => ipcRenderer.on("phonebook", (_e, book) => cb(book)),
  act: (msg) => ipcRenderer.send("action", msg),
});
