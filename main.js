// SMS Bridge — desktop side.
// Owns the message store, the tray badge, the inbox window and the cards.
// The Android bridge will talk to the unix socket below.

const { app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, nativeImage, clipboard, screen } = require("electron");
const path = require("path");
const net = require("net");
const fs = require("fs");
const os = require("os");
const { Store } = require("./lib/store");
const { openDb } = require("./lib/db");
const { Bridge } = require("./lib/bridge");

const SOCK = path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), "smsbridge.sock");
const MARK_READ_ACCEL = "Control+Alt+R";
const INBOX_WIDTH = 560;
const LIST_MAX = 560;

let store = null;
let muted = false;
let bridge = null;
let bridgeConnected = false;
let filter = "unread";
let tray = null;
let inbox = null;
let iconWin = null;
const cards = [];

// ---------------------------------------------------------------- state

function snapshot() {
  return { ...store.snapshot(filter, muted), bridge: bridgeConnected };
}

function pushState() {
  if (inbox && !inbox.isDestroyed()) {
    inbox.webContents.send("state", snapshot());
  }
}

async function refreshTray() {
  if (!tray) return;
  const count = store.unreadCount;
  tray.setToolTip(count ? `${count} unread${muted ? ", muted" : ""}` : `SMS notifier${muted ? " (muted)" : ""}`);
  if (!iconWin) return;
  try {
    const url = await iconWin.webContents.executeJavaScript(`drawIcon(${count}, ${muted}, 48)`);
    tray.setImage(nativeImage.createFromDataURL(url));
  } catch (e) {
    console.error("tray icon failed:", e.message);
  }
  if (trayMenu) {
    const item = trayMenu.getMenuItemById("mute");
    if (item && item.checked !== muted) item.checked = muted;
    const read = trayMenu.getMenuItemById("read");
    if (read) read.enabled = count > 0;
  }
}

function afterChange() {
  refreshTray();
  pushState();
}

// ---------------------------------------------------------------- delivery

function deliver({ sender, text, avatar = null, kind = "sms" }) {
  const msg = store.add({ sender: sender || "Unknown", text, avatar, kind });
  console.log(`stored ${kind} from ${msg.sender} (unread ${store.unreadCount})`);
  if (kind === "missed-call") {
    console.log("no card: missed calls never pop up");
  } else if (muted) {
    console.log("suppressed: muted");
  } else {
    showCard(msg);
  }
  afterChange();
  return msg;
}

// ---------------------------------------------------------------- inbox

function createInbox() {
  inbox = new BrowserWindow({
    width: INBOX_WIDTH,
    height: 480,
    minWidth: 460,
    minHeight: 240,
    frame: false,
    show: false,
    backgroundColor: "#ffffff",
    skipTaskbar: false,
    webPreferences: { preload: path.join(__dirname, "preload-inbox.js") },
  });
  inbox.loadFile(path.join(__dirname, "renderer/inbox.html"));
  inbox.on("ready-to-show", () => inbox.show());
  inbox.on("close", (e) => {
    if (!app.isQuitting) { e.preventDefault(); inbox.hide(); }
  });
  inbox.on("closed", () => { inbox = null; });
  return inbox;
}

function showInbox() {
  if (!inbox || inbox.isDestroyed()) createInbox();
  inbox.show();
  inbox.focus();
  pushState();
}

function toggleInbox() {
  if (inbox && !inbox.isDestroyed() && inbox.isVisible()) inbox.hide();
  else showInbox();
}

// ---------------------------------------------------------------- cards

function cardLayout() {
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  return { display, area: display.workArea };
}

function placeCards() {
  const { area } = cardLayout();
  let bottom = area.y + area.height - 28;
  for (const w of cards) {
    if (w.isDestroyed()) continue;
    const [cw, ch] = w.getSize();
    w.setPosition(area.x + area.width - cw - 28, Math.round(bottom - ch));
    bottom -= ch + 8;
  }
}

function showCard(msg) {
  const card = new BrowserWindow({
    width: 380,
    height: 300,
    frame: false,
    transparent: true,
    resizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, "preload-card.js"),
      additionalArguments: [`--msg=${msg.id}`],
    },
  });
  card.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  card.loadFile(path.join(__dirname, "renderer/card.html"));
  card.webContents.on("did-finish-load", () => {
    const row = store.snapshot("all", muted).messages.find((m) => m.id === msg.id);
    card.webContents.send("card-data", row);
  });
  cards.push(card);
  card.on("closed", () => {
    const i = cards.indexOf(card);
    if (i >= 0) cards.splice(i, 1);
    placeCards();
  });
  card.once("show", () => { placeCards(); card.focus(); });
  return card;
}

// ---------------------------------------------------------------- tray

let trayMenu = null;

function buildTray(icon) {
  tray = new Tray(icon);
  tray.setToolTip("SMS notifier");
  tray.on("click", toggleInbox);

  trayMenu = Menu.buildFromTemplate([
    { label: "Inbox", click: showInbox },
    { id: "read", label: "Mark all as read", click: () => markAllRead("tray menu") },
    { type: "separator" },
    {
      id: "mute", label: "Mute notifications", type: "checkbox", checked: muted,
      click: (item) => setMuted(item.checked, "tray menu"),
    },
    { type: "separator" },
    { label: "Quit", click: () => { app.isQuitting = true; app.quit(); } },
  ]);
  tray.setContextMenu(trayMenu);
}

async function createIconRenderer() {
  iconWin = new BrowserWindow({
    width: 96, height: 96, show: false, frame: false,
    webPreferences: { offscreen: false, backgroundThrottling: false },
  });
  await iconWin.loadFile(path.join(__dirname, "renderer/tray.html"));
  return iconWin;
}

// ---------------------------------------------------------------- actions

function markAllRead(why = "command") {
  const n = store.markAllRead();
  console.log(`marked ${n} as read (${why})`);
  afterChange();
}

function markRead(id, why = "interaction") {
  if (store.markRead(id)) {
    console.log(`message ${id} read (${why})`);
    afterChange();
  }
}

function setMuted(value, why = "command") {
  muted = !!value;
  if (store) store.setSetting("muted", muted ? "1" : "0");
  console.log(`mute ${muted ? "on" : "off"} (${why})`);
  afterChange();
}

function requestCall(idOrNumber) {
  const numeric = Number(idOrNumber);
  const msg = Number.isFinite(numeric) && String(numeric) === String(idOrNumber)
    ? store.get(numeric) : null;
  const target = msg ? msg.sender : String(idOrNumber);
  if (!bridgeConnected) {
    console.log(`call-out to ${target} requested, but no phone is connected`);
    return { ok: false, error: "no phone connected", target };
  }
  bridge.send({ t: "call", number: target, id: msg ? msg.id : null });
  console.log(`call-out -> ${target}`);
  return { ok: true, target };
}

// ---------------------------------------------------------------- socket

function startSocket() {
  try { fs.unlinkSync(SOCK); } catch {}
  const server = net.createServer((sock) => {
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString();
      if (!buf.includes("\n")) return;
      const line = buf.slice(0, buf.indexOf("\n"));
      buf = "";
      let reply = { ok: true };
      try {
        reply = handleCommand(JSON.parse(line));
      } catch (e) {
        reply = { ok: false, error: e.message };
      }
      Promise.resolve(reply).then((r) => sock.end(JSON.stringify(r) + "\n"));
    });
    sock.on("error", () => {});
  });
  server.listen(SOCK, () => {
    fs.chmodSync(SOCK, 0o600);
    console.log("socket:", SOCK);
  });
  return server;
}

function handleCommand(cmd) {
  switch (cmd.cmd) {
    case "send":
      deliver({ sender: cmd.sender, text: cmd.text, avatar: cmd.avatar });
      return { ok: true, unread: store.unreadCount };
    case "call":
      deliver({ sender: cmd.sender, text: "", kind: "missed-call" });
      return { ok: true, unread: store.unreadCount };
    case "open":
      showInbox();
      return { ok: true };
    case "toggle":
      toggleInbox();
      return { ok: true };
    case "mark-all-read":
      markAllRead("command");
      return { ok: true, cleared: store.unreadCount };
    case "set-mute":
      setMuted(cmd.muted);
      return { ok: true, muted };
    case "shot": {
      // pixel-perfect capture through Chromium (no window shadow margins)
      const target = cmd.card ? cards[cards.length - 1] : inbox;
      if (!target) return { ok: false, error: "no window" };
      return target.webContents.capturePage().then((img) => {
        require("fs").writeFileSync(cmd.path, img.toPNG());
        return { ok: true, path: cmd.path, size: target.getContentSize() };
      });
    }
    case "clear": {
      const n = store.clear();
      for (const c of [...cards]) { try { c.close(); } catch {} }
      console.log(`cleared ${n} messages`);
      afterChange();
      return { ok: true, cleared: n };
    }
    case "reply": {
      const m = store.get(Number(cmd.id));
      if (!m) return { ok: false, error: "no such message" };
      if (!bridgeConnected) return { ok: false, error: "no phone connected" };
      bridge.send({ t: "send-sms", to: m.sender, text: cmd.text, id: m.id });
      markRead(m.id, "replied via cli");
      return { ok: true, to: m.sender };
    }
    case "bridge-info":
      return { ok: true, ...bridge.info() };
    case "call-out":
      return { ok: true, ...requestCall(cmd.id || cmd.number) };
    case "eval":
      if (!inbox) return { ok: false, error: "no inbox" };
      return inbox.webContents.executeJavaScript(cmd.js).then((v) => ({ ok: true, value: v }));
    case "resize":
      if (inbox) inbox.setContentSize(cmd.width || 560, cmd.height || 240);
      return { ok: true, content: inbox ? inbox.getContentSize() : null };
    case "size":
      return { ok: true, bounds: inbox ? inbox.getBounds() : null,
               content: inbox ? inbox.getContentSize() : null };
    case "status":
      return { ok: true, unread: store.unreadCount, muted, messages: store.messages.length };
    default:
      return { ok: false, error: `unknown command ${cmd.cmd}` };
  }
}

// ---------------------------------------------------------------- ipc

ipcMain.on("inbox-ready", (e) => e.sender.send("state", snapshot()));

ipcMain.on("action", (e, msg) => {
  switch (msg.action) {
    case "markAllRead": markAllRead("inbox"); break;
    case "markRead": markRead(msg.id, "inbox row"); break;
    case "filter": filter = msg.value === "all" ? "all" : "unread"; pushState(); break;
    case "mute": setMuted(msg.muted, "inbox"); break;
    case "copy": {
      const m = store.messages.find((x) => x.id === msg.id);
      if (m && m.code) { clipboard.writeText(m.code.code); markRead(msg.id, "copy"); }
      break;
    }
    case "height": {
      if (inbox && !inbox.isDestroyed()) {
        const h = Math.max(240, Math.min(900, Math.round(msg.value)));
        const [, cur] = inbox.getContentSize();
        if (Math.abs(cur - h) > 2) inbox.setContentSize(INBOX_WIDTH, h);
      }
      break;
    }
    case "callOut": requestCall(msg.id); break;
    case "hide": if (inbox) inbox.hide(); break;
    case "minimize": if (inbox) inbox.minimize(); break;
    case "quit": app.isQuitting = true; app.quit(); break;
    case "windowAction": {
      // from a card
      const card = BrowserWindow.fromWebContents(e.sender);
      if (!card) break;
      if (msg.action === "copy" && msg.code) {
        clipboard.writeText(msg.code);
        markRead(msg.id, "copy from card");
      } else if (msg.action === "read") {
        markRead(msg.id, "card");
      } else if (msg.action === "close") {
        markRead(msg.id, "card closed");
        card.close();
      } else if (msg.action === "resize") {
        const h = Math.max(120, Math.min(760, Math.round(msg.value)));
        card.setContentSize(380, h);
        placeCards();
      }
      break;
    }
    default: break;
  }
});

ipcMain.on("card-action", (e, msg) => {
  const card = BrowserWindow.fromWebContents(e.sender);
  if (!card) return;
  if (msg.action === "close") {
    markRead(msg.id, "card closed");
    card.close();
  } else if (msg.action === "copy" && msg.code) {
    clipboard.writeText(msg.code);
    markRead(msg.id, "copy from card");
  } else if (msg.action === "sent") {
    const m = store.get(msg.id);
    if (!m) return;
    if (!bridgeConnected) {
      console.log(`reply to ${m.sender} dropped: no phone connected`);
      return;
    }
    bridge.send({ t: "send-sms", to: m.sender, text: msg.text, id: m.id });
    console.log(`reply -> ${m.sender}: ${JSON.stringify(msg.text)}`);
    markRead(m.id, "replied");
    card.close();
  } else if (msg.action === "resize") {
    const h = Math.max(120, Math.min(760, Math.round(msg.value)));
    card.setContentSize(380, h);
    placeCards();
  }
});

// ---------------------------------------------------------------- boot

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => showInbox());
  app.whenReady().then(async () => {
    store = new Store(openDb(path.join(app.getPath("userData"), "smsbridge.db")));
    muted = store.setting("muted", "0") === "1";
    console.log(`db: ${store.messages.length} messages, ${store.unreadCount} unread, muted=${muted}`);
    let port = Number(store.setting("bridge_port", "8787"));
    let token = store.setting("bridge_token", null);
    if (!token) {
      token = require("crypto").randomBytes(16).toString("hex");
      store.setSetting("bridge_token", token);
    }
    bridge = new Bridge({
      port,
      token,
      onEvent: (ev) => {
        if (ev.type === "sms") deliver({ sender: ev.sender, text: ev.text });
        else if (ev.type === "missed-call") deliver({ sender: ev.sender, text: "", kind: "missed-call" });
      },
      onClientsChanged: (n) => {
        bridgeConnected = n > 0;
        console.log(`bridge: ${n} phone(s) connected`);
        pushState();
      },
    });
    const info = bridge.info();
    console.log(`bridge listening on ${info.port}, token ${token}`);
    info.addresses.forEach((a) => console.log(`  reachable at ${a.address}:${info.port} (${a.iface})`));

    await createIconRenderer();
    buildTray(nativeImage.createFromDataURL(await iconWin.webContents.executeJavaScript("drawIcon(0,false,48)")));
    await refreshTray();
    startSocket();
    globalShortcut.register(MARK_READ_ACCEL, () => markAllRead(MARK_READ_ACCEL));
    console.log("ready");
  });
  app.on("window-all-closed", (e) => e.preventDefault());
  app.on("before-quit", () => { app.isQuitting = true; });
  app.on("will-quit", () => {
    if (bridge) bridge.close();
    globalShortcut.unregisterAll();
    try { fs.unlinkSync(SOCK); } catch {}
  });
}
