const { contextBridge, ipcRenderer } = require("electron");

const arg = process.argv.find((a) => a.startsWith("--msg="));
const id = arg ? Number(arg.split("=")[1]) : null;

contextBridge.exposeInMainWorld("sms", {
  id,
  onData: (cb) => ipcRenderer.on("card-data", (_e, d) => cb(d)),
  act: (msg) => ipcRenderer.send("card-action", Object.assign({ id }, msg)),
});
