// Bridge: the phone connects here over the LAN and pushes SMS/call events.
// First frame must authenticate; anything before that is dropped.

const { WebSocketServer } = require("ws");
const os = require("os");
const crypto = require("crypto");

function addresses() {
  const out = [];
  for (const [iface, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === "IPv4" && !a.internal) out.push({ iface, address: a.address });
    }
  }
  return out;
}

function sameToken(a, b) {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

class Bridge {
  constructor({ port, token, onEvent, onContacts, onClientsChanged }) {
    this.port = port;
    this.token = token;
    this.onEvent = onEvent;
    this.onContacts = onContacts || (() => {});
    this.onClientsChanged = onClientsChanged || (() => {});
    this.clients = new Map(); // ws -> { authenticated, device }

    this.wss = new WebSocketServer({ port, host: "0.0.0.0" });
    this.wss.on("connection", (ws, req) => this._onConnection(ws, req));
    this.wss.on("error", (e) => console.error("bridge error:", e.message));
  }

  get count() {
    let n = 0;
    for (const c of this.clients.values()) if (c.authenticated) n++;
    return n;
  }

  get connected() {
    return this.count > 0;
  }

  _onConnection(ws, req) {
    const peer = req.socket.remoteAddress;
    this.clients.set(ws, { authenticated: false, device: null });
    console.log(`bridge: connection from ${peer}`);

    const authTimer = setTimeout(() => {
      if (!this.clients.get(ws)?.authenticated) ws.close(4001, "auth timeout");
    }, 10000);

    ws.on("message", (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      const state = this.clients.get(ws);
      if (!state) return;

      if (!state.authenticated) {
        if (msg.t !== "hello") { ws.close(4002, "hello required"); return; }
        if (!sameToken(msg.token, this.token)) {
          console.log("bridge: rejected bad token");
          ws.close(4003, "bad token");
          return;
        }
        state.authenticated = true;
        state.device = { name: msg.name || "phone", model: msg.model || "" };
        clearTimeout(authTimer);
        console.log(`bridge: ${state.device.name} (${state.device.model}) authenticated`);
        ws.send(JSON.stringify({ t: "hello-ok" }));
        this.onClientsChanged(this.count);
        return;
      }

      switch (msg.t) {
        case "sms":
          this.onEvent({ type: "sms", sender: msg.sender, text: msg.text, ts: msg.ts });
          break;
        case "missed-call":
          this.onEvent({
            type: "missed-call",
            sender: msg.sender,
            ts: msg.ts,
            callId: msg.call_id == null ? null : msg.call_id,
          });
          // tell the phone this CallLog entry made it, so its sync cursor can advance
          if (msg.call_id != null && ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ t: "missed-ack", call_id: msg.call_id }));
          }
          break;
        case "missed-read":
          // the phone acknowledged these CallLog entries; the app must not keep calling
          // them missed
          this.onEvent({
            type: "missed-read",
            callIds: Array.isArray(msg.call_ids) ? msg.call_ids : [],
          });
          break;
        case "contacts":
          this.onContacts(Array.isArray(msg.list) ? msg.list : [],
            msg.error ? String(msg.error) : null);
          break;
        case "ack":
          break;
        case "ping":
          ws.send(JSON.stringify({ t: "pong" }));
          break;
        default:
          break;
      }
    });

    ws.on("close", () => {
      clearTimeout(authTimer);
      const wasAuth = this.clients.get(ws)?.authenticated;
      this.clients.delete(ws);
      console.log("bridge: phone disconnected");
      if (wasAuth) this.onClientsChanged(this.count);
    });

    ws.on("error", () => {});
  }

  send(payload) {
    let sent = 0;
    const data = JSON.stringify(payload);
    for (const [ws, state] of this.clients) {
      if (state.authenticated && ws.readyState === ws.OPEN) { ws.send(data); sent++; }
    }
    return sent;
  }

  /** Ask the phone for a fresh phone book. */
  requestContacts() {
    return this.send({ t: "sync-contacts" });
  }

  /** Ask the phone for any missed calls the desktop has not seen yet. */
  requestMissedCalls() {
    return this.send({ t: "sync-missed" });
  }

  /** Tell the phone these missed calls were read here: clear them and dismiss notifications. */
  dismissMissedCalls(calls) {
    const list = (calls || []).map((c) => ({
      call_id: c.callId != null ? c.callId : c.call_id,
      sender: c.sender || "",
    }));
    if (!list.length) return 0;
    return this.send({ t: "missed-dismiss", calls: list });
  }

  info() {
    return { port: this.port, token: this.token, addresses: addresses(), connected: this.count };
  }

  close() {
    try { this.wss.close(); } catch {}
  }
}

module.exports = { Bridge, addresses };
