const $ = (id) => document.getElementById(id);
const LIST_MAX = 560;

let state = { messages: [], unread: 0, muted: false, darkMode: false, filter: "unread", bridge: false, contacts: [], phonebookError: null, shortcut: "" };
let book = [];          // the phone book as last received
let view = "messages";  // messages | book
let sheetOpen = false;
let capturing = false;
let drag = null;        // { key, source, el, x0, y0, active, ghost, person }
let lastDragEnd = 0;
let modHeld = "";       // "ctrl" shows the call icon, "alt" shows the SMS icon

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// search ignores case and accents, so "edes" finds "Édesanyám"
const norm = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const digitsOf = (s) => String(s || "").replace(/\D/g, "");

const PHONE = `<svg viewBox="0 0 24 24"><path d="M6.6 10.8c1.4 2.8 3.8 5.1 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1C10.6 21 3 13.4 3 4c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.2.2 2.4.6 3.6.1.4 0 .8-.2 1l-2.3 2.2z"/></svg>`;
const SMS = `<svg viewBox="0 0 24 24"><path d="M20 2H4a2 2 0 0 0-2 2v18l4-4h14a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2z"/></svg>`;

function render() {
  document.documentElement.dataset.theme = state.darkMode ? "dark" : "light";
  const dark = $("dark");
  dark.className = "switch" + (state.darkMode ? " on" : "");
  dark.setAttribute("aria-checked", state.darkMode ? "true" : "false");
  dark.title = state.darkMode ? "Switch to light mode" : "Switch to dark mode";

  renderBrand();
  const pill = $("pill");
  pill.textContent = state.unread ? `${state.unread} unread` : "all read";
  pill.className = "pill" + (state.unread ? "" : " none");

  const onMessages = view === "messages";
  $("tab-unread").className = "tab" + (onMessages && state.filter === "unread" ? " on" : "");
  $("tab-all").className = "tab" + (onMessages && state.filter === "all" ? " on" : "");
  $("tab-book").className = "tab" + (onMessages ? "" : " on");

  $("mark").disabled = state.unread === 0;

  const mute = $("mute");
  mute.className = "ghost" + (state.muted ? " on" : "");
  mute.textContent = state.muted ? "Muted" : "Mute";

  $("list").hidden = !onMessages;
  $("book").hidden = onMessages;
  $("accel").textContent = state.shortcut || "none";

  if (onMessages) renderMessages();
  else renderBook();

  renderStrip();
  paintStatus();
  requestAnimationFrame(fit);
}

// ---------------------------------------------------------------- titlebar icon

let iconKey = "";

/** The systray icon, drawn with the window's ink instead of the panel's. */
function renderBrand() {
  const key = `${state.unread}|${state.muted}|${state.darkMode}`;
  if (key === iconKey) return;
  iconKey = key;
  const ring = state.darkMode ? "#17181c" : "#ffffff";
  $("brand-icon").src = drawIcon(state.unread, state.muted, 48, "#a8aeb6", ring);
}

function renderMessages() {
  const list = $("list");
  if (!state.messages.length) {
    list.innerHTML = `<div class="empty">${state.filter === "all" ? "No messages" : "Nothing unread"}</div>`;
    return;
  }
  list.innerHTML = state.messages.map((m) => {
    const call = m.kind === "missed-call";
    const avatarTitle = m.number || m.sender;
    const avatar = m.avatar ? `<img class="avatar" src="file://${m.avatar}" title="${esc(avatarTitle)}" alt="">` : "";
    const code = m.code ? `<button class="code" data-copy="${m.id}">${esc(m.code)}</button>` : "";
    const off = state.bridge ? "" : "disabled";
    const callBtn = `<button class="call" data-call="${m.id}" title="Call ${esc(m.sender)}"
      ${off}>
      ${PHONE}
    </button>`;
    const smsBtn = `<button class="sms-act" data-sms="${esc(m.number || m.sender)}"
      title="Text ${esc(m.sender)}" ${off}>
      ${SMS}
    </button>`;
    return `<div class="row${m.unread ? " unread" : ""}" data-id="${m.id}">
      <div class="time">${m.time}</div>
      ${avatar}
      <div class="who">
        <div class="sender">${esc(m.sender)}</div>
        <div class="text${call ? " missed" : ""}">${call ? "Missed call" : esc(m.text)}</div>
      </div>
      ${code}
      ${callBtn}
      ${smsBtn}
    </div>`;
  }).join("");

  list.querySelectorAll(".row").forEach((el) => {
    el.onclick = () => window.sms.act({ action: "markRead", id: Number(el.dataset.id) });
  });
  list.querySelectorAll(".call").forEach((el) => {
    el.onclick = (ev) => {
      ev.stopPropagation();
      window.sms.act({ action: "callOut", id: Number(el.dataset.call) });
    };
  });
  list.querySelectorAll(".sms-act").forEach((el) => {
    el.onclick = (ev) => {
      ev.stopPropagation();
      window.sms.act({ action: "composeSender", sender: el.dataset.sms });
    };
  });
  list.querySelectorAll(".code").forEach((el) => {
    el.onclick = (ev) => {
      ev.stopPropagation();
      const id = Number(el.dataset.copy);
      window.sms.act({ action: "copy", id });
      el.classList.add("ok");
      el.textContent = "copied";
    };
  });
}

// ---------------------------------------------------------------- avatars

const initials = (name) => {
  const raw = String(name || "").trim();
  if (!raw) return "?";
  // a bare number is better identified by its tail than by its first digits
  if (/^[+\d][\d\s().-]*$/.test(raw)) return raw.replace(/\D/g, "").slice(-2) || "#";
  return raw.split(/\s+/).slice(0, 2).map((w) => w[0] || "").join("").toUpperCase() || "?";
};

const hue = (name) => {
  let h = 0;
  for (const ch of String(name || "")) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
};

const face = (p) => p.avatar
  ? `<img src="file://${esc(p.avatar)}" alt="">`
  : `<span class="mono" style="--h:${hue(p.name)}">${esc(initials(p.name))}</span>`;

// ---------------------------------------------------------------- quick call strip

function personEl(p, index) {
  const el = document.createElement("div");
  el.className = "qc" + (state.bridge ? "" : " off");
  el.dataset.key = p.key;
  const label = p.number ? `${p.name} — ${p.number}` : p.name;
  el.title = state.bridge ? label : `${label} — no phone connected`;
  // the pill is always there: 1 through 9 from the left, 0 for the tenth
  const num = index == null || index > 9
    ? "" : `<span class="qc-num">${index === 9 ? 0 : index + 1}</span>`;
  const off = state.bridge ? "" : "disabled";
  el.innerHTML = `<span class="qc-face">${num}${face(p)}` +
    `<button class="qc-act qc-call" data-act="call" title="Call ${esc(label)}" ${off}>${PHONE}</button>` +
    `<button class="qc-act qc-sms" data-act="sms" title="Text ${esc(label)}" ${off}>${SMS}</button>` +
    `</span>` +
    `<span class="qc-name">${esc(p.name)}</span>`;
  return el;
}

function renderStrip() {
  if (drag && drag.active) return;          // a live drag owns the strip's DOM
  const row = $("qc-row");
  row.innerHTML = "";
  const people = state.contacts || [];
  if (!people.length) {
    // an empty strip still adds: the hint is the way into the phone book
    const hint = document.createElement("button");
    hint.className = "qc-hint";
    hint.textContent = book.length
      ? "Drag people here from the phone book"
      : "Open the phone book to add people";
    hint.onclick = () => showView("book");
    row.appendChild(hint);
  }
  for (let i = 0; i < people.length; i++) row.appendChild(personEl(people[i], i));
}

/** The strip index a digit addresses: 1–9 are the first nine, 0 is the tenth. */
const digitIndex = (key) => (/^[0-9]$/.test(key) ? (key === "0" ? 9 : key.charCodeAt(0) - 49) : -1);

/** A held modifier shows its matching action icon on every avatar. */
function showModifier(mode) {
  mode = mode === "alt" || mode === "ctrl" ? mode : "";
  if (mode === modHeld) return;
  modHeld = mode;
  document.body.classList.toggle("alt", mode === "alt");
  document.body.classList.toggle("ctrl", mode === "ctrl");
}

function personByKey(key) {
  return (state.contacts || []).find((c) => c.key === key)
    || book.find((c) => c.key === key)
    || { key, name: key, avatar: null };
}

// ---------------------------------------------------------------- bridge status

// The phone dials in whenever it can; the desktop cannot rush it, so "waiting" is a
// pulse rather than a bar. A sync that the desktop did ask for gets a bar, because it
// is the one thing here with a real end.
const WAITING = "Waiting for phone";
const SYNC_TIMEOUT = 12000;

let status = { phase: "waiting", label: WAITING, timer: 0 };
let lastBridge = null;   // null until the first state arrives
let syncFrom = 0;        // phonebookAt when the current sync was asked for

function paintStatus() {
  const el = $("qc-status");
  el.hidden = status.phase === "idle" || (drag && drag.active);
  el.className = `qc-status ${status.phase}`;
  $("qc-status-label").textContent = status.label;
  el.title = status.phase === "waiting"
    ? "The phone connects to this machine over Wi-Fi when droidleash is open on it"
    : status.label;
}

/** Whatever is true when there is nothing to report: waiting if the phone is away, else silence. */
function restStatus() {
  if (state.bridge) setStatus("idle", "");
  else setStatus("waiting", WAITING);
}

/** Move the indicator on; `hideAfter` returns it to that resting state. */
function setStatus(phase, label, hideAfter = 0) {
  clearTimeout(status.timer);
  status.phase = phase;
  status.label = label;
  if (hideAfter) status.timer = setTimeout(restStatus, hideAfter);
  paintStatus();
}

function beginSync() {
  syncFrom = state.phonebookAt || 0;
  setStatus("syncing", "Syncing phone book");
  status.timer = setTimeout(() => {
    if (status.phase === "syncing") setStatus("failed", "No answer from the phone", 5000);
  }, SYNC_TIMEOUT);
}

/** A state push carrying a fresher phone book is the sync finishing. */
function syncFinished(s) {
  if (status.phase !== "syncing" || !s.phonebookAt || s.phonebookAt === syncFrom) return;
  if (s.phonebookError) setStatus("failed", "Phone book not allowed", 5000);
  else if (s.phonebookCount > 0) setStatus("ready", `Synced ${s.phonebookCount} contacts`, 2600);
  else setStatus("ready", "Phone connected", 2600);
}

// ---------------------------------------------------------------- phone book view

function showView(next) {
  view = next;
  if (view === "book") {
    window.sms.act({ action: "book" });
    render();
    $("book-search").focus();
    $("book-search").select();
  } else {
    $("book-search").blur();
    render();
  }
}

function renderBook() {
  if (drag && drag.active) return;
  const search = $("book-search");
  search.placeholder = book.length ? `Search ${book.length} contacts` : "Search phone book";

  const list = $("book-list");
  if (!book.length) {
    list.innerHTML = state.phonebookError
      ? `<div class="book-empty">The phone has not granted contacts access
          (<code>${esc(state.phonebookError)}</code>).<br>
          Open <b>droidleash</b> on the phone, tap <b>Grant permissions</b> and allow
          <b>Contacts</b>, then press Sync.</div>`
      : `<div class="book-empty">No phone book yet. Press Sync, or the phone will send one the
          next time it connects.</div>`;
    return;
  }

  const q = search.value.trim();
  const nq = norm(q);
  const nd = digitsOf(q);
  const pinned = new Set((state.contacts || []).map((c) => c.key));
  const rows = book.filter((c) => !q
    || norm(c.name).includes(nq)
    || (nd.length > 1 && digitsOf(c.number).includes(nd)));

  const off = state.bridge ? "" : "disabled";
  list.innerHTML = rows.length ? rows.map((c) => `
    <div class="book-row${pinned.has(c.key) ? " pinned" : ""}" data-key="${esc(c.key)}">
      <span class="book-face" title="${esc(c.number || c.name)}">${face(c)}</span>
      <span class="book-who">
        <span class="book-name">${esc(c.name)}</span>
        <span class="book-num">${esc(c.number)}</span>
      </span>
      <span class="book-acts">
        <button class="call" data-book-call="${esc(c.key)}" title="Call ${esc(c.name)}" ${off}>${PHONE}</button>
        <button class="sms-act" data-book-sms="${esc(c.key)}" title="Text ${esc(c.name)}" ${off}>${SMS}</button>
      </span>
    </div>`).join("") : `<div class="book-empty">Nothing matches “${esc(q)}”.</div>`;
}

// ---------------------------------------------------------------- settings

const KEY_NAMES = {
  " ": "Space", ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
  Escape: "Escape", Enter: "Return", Tab: "Tab", Backspace: "Backspace", Delete: "Delete",
  Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown", Insert: "Insert",
};

/** The modifier presses that arrive before the real key; they are not a shortcut yet. */
const MODIFIERS = new Set([
  "Control", "Alt", "Shift", "Meta", "AltGraph", "CapsLock", "NumLock", "ScrollLock",
  "OS", "Super", "Hyper", "Fn", "FnLock",
]);

/** Turn a key event into an Electron accelerator, or null when it is not usable. */
function accelFrom(e) {
  if (MODIFIERS.has(e.key)) return null;   // a modifier on its own: keep waiting for the key
  const parts = [];
  if (e.ctrlKey) parts.push("Control");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) parts.push("Super");
  if (!parts.length) return null;          // a bare key would swallow typing system-wide
  let key = e.key;
  if (key.length === 1) key = key.toUpperCase();
  else key = KEY_NAMES[key] || key;
  if (!key || key === "Unidentified" || key === "Dead" || key === "Process") return null;
  parts.push(key);
  return parts.join("+");
}

const NOTE_IDLE = "Click the shortcut, then press the combination. Escape cancels, Backspace clears it.";

function armCapture() {
  capturing = true;
  showModifier("");              // modifiers are captured too; no icons while a combination is read
  // let go of the global grabs: the current combination must reach us, not toggle the window
  window.sms.act({ action: "captureStart" });
  const el = $("accel");
  el.textContent = "Press a shortcut…";
  el.classList.add("waiting");
  $("accel-note").textContent = "Escape cancels, Backspace clears the shortcut.";
}

function disarmCapture(text) {
  const wasCapturing = capturing;
  capturing = false;
  if (wasCapturing) window.sms.act({ action: "captureEnd" });
  const el = $("accel");
  el.classList.remove("waiting");
  el.textContent = text != null ? text : (state.shortcut || "none");
  $("accel-note").textContent = NOTE_IDLE;
}

function toggleSheet(open) {
  sheetOpen = open == null ? !sheetOpen : open;
  $("sheet").hidden = !sheetOpen;
  $("gear").classList.toggle("on", sheetOpen);
  if (!sheetOpen) disarmCapture();
}

// ---------------------------------------------------------------- dragging

const overStrip = (x, y) => {
  const r = $("quickcall").getBoundingClientRect();
  return x >= r.left && x <= r.right && y >= r.top - 10 && y <= r.bottom + 10;
};

/** Only what is in the strip can be taken out of it. */
const inStrip = (key) => (state.contacts || []).some((c) => c.key === key);

const overTrash = (x, y) => {
  const t = $("qc-trash");
  if (t.hidden) return false;
  const r = t.getBoundingClientRect();
  return x >= r.left - 6 && x <= r.right + 6 && y >= r.top - 6 && y <= r.bottom + 6;
};

function showTrash() {
  const t = $("qc-trash");
  t.classList.remove("over");
  t.hidden = false;                        // its entrance animation is the reveal
}

function hideTrash() {
  const t = $("qc-trash");
  t.classList.remove("over");
  t.hidden = true;
}

function beginDrag(ev, key, source, el) {
  if (ev.button !== 0) return;
  drag = {
    key, source, el, person: personByKey(key),
    x0: ev.clientX, y0: ev.clientY, active: false, ghost: null,
  };
  window.addEventListener("pointermove", moveDrag);
  window.addEventListener("pointerup", endDrag, { once: true });
  window.addEventListener("pointercancel", endDrag, { once: true });
}

function moveDrag(ev) {
  if (!drag) return;
  if (!drag.active) {
    if (Math.hypot(ev.clientX - drag.x0, ev.clientY - drag.y0) < 5) return;
    startGhost(ev);
  }
  ev.preventDefault();
  drag.ghost.style.left = `${ev.clientX - drag.dx}px`;
  drag.ghost.style.top = `${ev.clientY - drag.dy}px`;
  placeSlot(ev.clientX, ev.clientY);
}

function startGhost(ev) {
  drag.active = true;
  const r = drag.el.getBoundingClientRect();
  drag.dx = ev.clientX - r.left;
  drag.dy = ev.clientY - r.top;
  const ghost = document.createElement("div");
  ghost.className = "qc ghost";
  ghost.innerHTML = `<span class="qc-face">${face(drag.person)}</span>` +
    `<span class="qc-name">${esc(drag.person.name)}</span>`;
  ghost.style.left = `${r.left}px`;
  ghost.style.top = `${r.top}px`;
  document.body.appendChild(ghost);
  drag.ghost = ghost;
  drag.el.classList.add("dragging");
  if (inStrip(drag.key)) showTrash();      // nothing to remove, nothing to offer
  paintStatus();                           // the bin has the end of the strip now
}

/** Show where the avatar would land, or nowhere when the pointer leaves the strip. */
function placeSlot(x, y) {
  const row = $("qc-row");
  const slot = row.querySelector(".qc-slot") || document.createElement("span");
  slot.className = "qc-slot";

  // the bin replaces the drop marker: a contact is either placed or taken out
  if (overTrash(x, y)) {
    slot.remove();
    $("qc-trash").classList.add("over");
    drag.ghost.classList.add("away");
    return;
  }
  $("qc-trash").classList.remove("over");
  drag.ghost.classList.remove("away");
  if (!overStrip(x, y)) { slot.remove(); return; }

  const others = [...row.querySelectorAll(".qc")].filter((el) => el !== drag.el);
  let before = null;
  for (const el of others) {
    const r = el.getBoundingClientRect();
    if (x < r.left + r.width / 2) { before = el; break; }
  }
  if (before) row.insertBefore(slot, before); else row.appendChild(slot);
  const hint = row.querySelector(".qc-hint");
  if (hint) hint.remove();
}

function endDrag(ev) {
  window.removeEventListener("pointermove", moveDrag);
  const d = drag;
  drag = null;
  if (!d) return;

  if (!d.active) {                       // a tap, not a drag — let the click through
    d.el.classList.remove("dragging");
    return;
  }
  lastDragEnd = Date.now();
  const onTrash = overTrash(ev.clientX, ev.clientY);
  hideTrash();
  if (d.ghost) d.ghost.remove();
  d.el.classList.remove("dragging");

  const row = $("qc-row");
  const slot = row.querySelector(".qc-slot");
  const inside = !onTrash && overStrip(ev.clientX, ev.clientY);

  if (onTrash && inStrip(d.key)) {       // dropped on the bin
    if (slot) slot.remove();
    if (d.source === "strip") d.el.remove();
    window.sms.act({ action: "unpin", key: d.key });
  } else if (inside) {
    // rebuild the order around the drop marker and commit it
    if (d.source === "strip") {
      d.el.remove();
      if (slot) row.insertBefore(d.el, slot); else row.appendChild(d.el);
    } else {
      const el = personEl(d.person);
      if (slot) row.insertBefore(el, slot); else row.appendChild(el);
    }
    if (slot) slot.remove();
    const keys = [...row.querySelectorAll(".qc")].map((el) => el.dataset.key);
    window.sms.act({ action: "stripOrder", keys });
  } else {
    renderStrip();                       // dropped nowhere: put the strip back
  }
  paintStatus();
}

// ---------------------------------------------------------------- wiring

$("qc-row").addEventListener("pointerdown", (ev) => {
  if (ev.target.closest(".qc-act")) return;   // action icons are clicks, not drags
  const el = ev.target.closest(".qc");
  if (!el) return;
  beginDrag(ev, el.dataset.key, "strip", el);
});

$("qc-row").addEventListener("click", (ev) => {
  const act = ev.target.closest(".qc-act");
  if (!act || Date.now() - lastDragEnd < 250) return;
  const el = act.closest(".qc");
  if (!el || !state.bridge) return;
  if (act.dataset.act === "sms") {
    window.sms.act({ action: "composeSender", sender: el.dataset.key });
  } else {
    playCallRing(el);
    window.sms.act({ action: "callSender", sender: el.dataset.key });
  }
});

/** A green call badge that expands and fades over the avatar. */
function playCallRing(el) {
  const face = el.querySelector(".qc-face");
  if (!face) return;
  const r = face.getBoundingClientRect();
  document.querySelectorAll(".qc-ring").forEach((n) => n.remove());
  const ring = document.createElement("span");
  ring.className = "qc-ring";
  ring.innerHTML = PHONE;
  ring.style.left = `${r.left + r.width / 2}px`;
  ring.style.top = `${r.top + r.height / 2}px`;
  document.body.appendChild(ring);
  ring.addEventListener("animationend", () => ring.remove(), { once: true });
}

$("book-list").addEventListener("pointerdown", (ev) => {
  if (ev.target.closest("button")) return;   // row action icons are clicks, not drags
  const el = ev.target.closest(".book-row");
  if (!el) return;
  beginDrag(ev, el.dataset.key, "book", el);
});

$("book-list").addEventListener("click", (ev) => {
  const action = ev.target.closest("[data-book-call], [data-book-sms]");
  if (action) {
    ev.stopPropagation();
    if (!state.bridge) return;
    if (action.dataset.bookCall) {
      window.sms.act({ action: "callSender", sender: action.dataset.bookCall });
    } else {
      window.sms.act({ action: "composeSender", sender: action.dataset.bookSms });
    }
    return;
  }
  const el = ev.target.closest(".book-row");
  if (!el || Date.now() - lastDragEnd < 250) return;
  if (ev.ctrlKey) {
    if (!state.bridge) { setStatus("failed", "No phone to send SMS from", 3500); return; }
    window.sms.act({ action: "composeSender", sender: el.dataset.key });
    return;
  }
  if (!state.bridge) { setStatus("failed", "No phone to call from", 3500); return; }
  window.sms.act({ action: "callSender", sender: el.dataset.key });
});

$("book-sync").onclick = () => {
  if (!state.bridge) { setStatus("failed", "No phone to sync with", 3500); return; }
  window.sms.act({ action: "syncContacts" });
  beginSync();
};
$("book-search").oninput = () => renderBook();

$("tab-unread").onclick = () => { window.sms.act({ action: "filter", value: "unread" }); showView("messages"); };
$("tab-all").onclick = () => { window.sms.act({ action: "filter", value: "all" }); showView("messages"); };
$("tab-book").onclick = () => showView("book");

$("mark").onclick = () => window.sms.act({ action: "markAllRead" });
$("mute").onclick = () => window.sms.act({ action: "mute", muted: !state.muted });
$("dark").onclick = () => window.sms.act({ action: "darkMode", dark: !state.darkMode });
$("wmin").onclick = () => window.sms.act({ action: "minimize" });
$("wclose").onclick = () => window.sms.act({ action: "hide" });

$("gear").onclick = (ev) => { ev.stopPropagation(); toggleSheet(); };
$("accel").onclick = () => armCapture();
document.addEventListener("click", (ev) => {
  if (!sheetOpen) return;
  if ($("sheet").contains(ev.target) || $("gear").contains(ev.target)) return;
  toggleSheet(false);
});

document.addEventListener("keydown", (e) => {
  if (capturing) {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") { disarmCapture(); return; }
    if (e.key === "Backspace" || e.key === "Delete") {
      window.sms.act({ action: "shortcut", value: "" });
      disarmCapture("none");
      return;
    }
    const accel = accelFrom(e);
    if (!accel) return;                  // modifiers alone: keep waiting
    window.sms.act({ action: "shortcut", value: accel });
    disarmCapture(accel);
    return;
  }

  // Ctrl+<digit> calls the person under the pill, Alt+<digit> texts them
  const altAlone = e.altKey && !e.ctrlKey && !e.metaKey;
  const ctrlAlone = e.ctrlKey && !e.altKey && !e.metaKey;
  showModifier(altAlone ? "alt" : ctrlAlone ? "ctrl" : "");
  if ((altAlone || ctrlAlone) && !e.shiftKey) {
    const i = digitIndex(e.key);
    const p = i >= 0 ? (state.contacts || [])[i] : null;
    if (p) {
      e.preventDefault();
      if (ctrlAlone) {
        const el = $("qc-row").querySelector(`.qc[data-key="${CSS.escape(p.key)}"]`);
        if (el) playCallRing(el);
        if (state.bridge) window.sms.act({ action: "callSender", sender: p.key });
        else setStatus("failed", "No phone to call from", 3500);
      } else {
        if (state.bridge) window.sms.act({ action: "composeSender", sender: p.key });
        else setStatus("failed", "No phone to send SMS from", 3500);
      }
      return;
    }
  }

  if (e.key === "Escape") {
    if (sheetOpen) { toggleSheet(false); return; }
    if (view === "book") { showView("messages"); return; }
    window.sms.act({ action: "hide" });
    return;
  }
  // typing in the book view goes to the search, wherever the focus sits
  if (view === "book" && document.activeElement !== $("book-search")
      && e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
    $("book-search").focus();
  }
  if (e.ctrlKey && e.key.toLowerCase() === "a") { window.sms.act({ action: "markAllRead" }); e.preventDefault(); }
  else if (e.ctrlKey && e.key.toLowerCase() === "m") { window.sms.act({ action: "mute", muted: !state.muted }); e.preventDefault(); }
});
// letting go of the modifier (or of the window) takes the icon away again
document.addEventListener("keyup", (e) => {
  const alt = e.altKey && !e.ctrlKey && !e.metaKey;
  const ctrl = e.ctrlKey && !e.altKey && !e.metaKey;
  showModifier(alt ? "alt" : ctrl ? "ctrl" : "");
});
window.addEventListener("blur", () => showModifier(""));

// size the window to its content, capped
function fit() {
  const tb = document.querySelector(".titlebar").offsetHeight;
  const strip = $("quickcall");
  const stripH = strip.hidden ? 0 : strip.offsetHeight;
  const list = $("list");
  const rows = list.querySelector(".empty") ? 110
    : [...list.children].reduce((sum, el) => sum + el.offsetHeight, 0) || 110;
  const want = tb + stripH + Math.min(rows, LIST_MAX) + 1;
  // the phone book needs room to be worth opening
  window.sms.act({ action: "height", value: view === "book" ? Math.max(want, 620) : want });
  window.sms.act({ action: "width", value: 560 });
}

window.sms.onState((s) => {
  const connected = !!s.bridge;
  const first = lastBridge === null;
  const wasConnected = lastBridge;
  lastBridge = connected;

  state = s;
  if (!capturing) disarmCapture();

  if (first) {
    setStatus(connected ? "ready" : "waiting", connected ? "Phone connected" : WAITING,
      connected ? 2400 : 0);
  } else if (connected !== wasConnected) {
    if (connected) beginSync(); else setStatus("waiting", WAITING);
  } else {
    syncFinished(s);
  }

  render();
  if (!capturing && state.shortcutProblem) {
    $("accel-note").textContent = `${state.shortcutProblem} — try another combination.`;
  }
});
window.sms.onPhonebook((list) => { book = list || []; if (view === "book") renderBook(); renderStrip(); });
window.sms.ready();
render();
