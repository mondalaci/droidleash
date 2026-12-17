#!/usr/bin/env node
// Command line into the running notifier.
const net = require("net");
const path = require("path");
const os = require("os");

const SOCK = path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), "droidleash.sock");

function call(cmd) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(SOCK, () => sock.write(JSON.stringify(cmd) + "\n"));
    let buf = "";
    sock.on("data", (d) => (buf += d));
    sock.on("end", () => { try { resolve(JSON.parse(buf)); } catch (e) { reject(e); } });
    sock.on("error", reject);
  });
}

const [cmd, ...args] = process.argv.slice(2);

(async () => {
  const usage = "usage: droidleash send <sender> <text> | call <sender> | missed-read <call_id…> | " +
                "open | toggle | mark-all-read | mute | unmute | dark | light | status | shortcut [accelerator] | " +
                "autostart [on|off]";
  let out;
  try {
    switch (cmd) {
      case "send": out = await call({ cmd: "send", sender: args[0], text: args.slice(1).join(" ") }); break;
      case "call": out = await call({ cmd: "call", sender: args[0] }); break;
      case "missed-read": out = await call({ cmd: "missed-read", call_ids: args.map(Number) }); break;
      case "open": out = await call({ cmd: "open" }); break;
      case "toggle": out = await call({ cmd: "toggle" }); break;
      case "mark-all-read": out = await call({ cmd: "mark-all-read" }); break;
      case "mute": out = await call({ cmd: "set-mute", muted: true }); break;
      case "unmute": out = await call({ cmd: "set-mute", muted: false }); break;
      case "dark": out = await call({ cmd: "set-dark", dark: true }); break;
      case "light": out = await call({ cmd: "set-dark", dark: false }); break;
      case "status": out = await call({ cmd: "status" }); break;
      case "shortcut": out = await call({ cmd: "shortcut", value: args[0] || "" }); break;
      case "autostart": {
        const on = args[0] === "on" ? true : args[0] === "off" ? false : null;
        out = await call({ cmd: "autostart", enabled: on });
        break;
      }
      case "size": out = await call({ cmd: "size" }); break;
      case "clear": out = await call({ cmd: "clear" }); break;
      case "reply": out = await call({ cmd: "reply", id: args[0], text: args.slice(1).join(" ") }); break;
      case "bridge-info": out = await call({ cmd: "bridge-info" }); break;
      case "call-out": out = await call({ cmd: "call-out", number: args[0] }); break;
      case "eval": out = await call({ cmd: "eval", js: args.join(" ") }); break;
      case "shot": out = await call({ cmd: "shot", path: args[0], card: args.includes("--card") }); break;
      default: console.log(usage); process.exit(1);
    }
    console.log(JSON.stringify(out));
  } catch (e) {
    console.error("notifier not running:", e.message);
    process.exit(1);
  }
})();
