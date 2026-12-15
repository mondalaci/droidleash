const $ = (id) => document.getElementById(id);
const LIST_MAX = 560;

let state = { messages: [], unread: 0, muted: false, filter: "unread", bridge: false };

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function render() {
  const pill = $("pill");
  pill.textContent = state.unread ? `${state.unread} unread` : "all read";
  pill.className = "pill" + (state.unread ? "" : " none");

  $("tab-unread").className = "tab" + (state.filter === "unread" ? " on" : "");
  $("tab-all").className = "tab" + (state.filter === "all" ? " on" : "");

  $("mark").disabled = state.unread === 0;

  const mute = $("mute");
  mute.className = "ghost" + (state.muted ? " on" : "");
  mute.textContent = state.muted ? "Muted" : "Mute";

  const list = $("list");
  if (!state.messages.length) {
    list.innerHTML = `<div class="empty">${state.filter === "all" ? "No messages" : "Nothing unread"}</div>`;
  } else {
    list.innerHTML = state.messages.map((m) => {
      const call = m.kind === "missed-call";
      const avatar = m.avatar ? `<img class="avatar" src="file://${m.avatar}">` : "";
      const code = m.code ? `<button class="code" data-copy="${m.id}">${esc(m.code)}</button>` : "";
      const callBtn = `<button class="call" data-call="${m.id}" title="Call ${esc(m.sender)}"
        ${state.bridge ? "" : "disabled"}>
        <svg viewBox="0 0 24 24"><path d="M6.6 10.8c1.4 2.8 3.8 5.1 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1C10.6 21 3 13.4 3 4c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.2.2 2.4.6 3.6.1.4 0 .8-.2 1l-2.3 2.2z"/></svg>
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
  requestAnimationFrame(fit);
}

// size the window to its content, capped
function fit() {
  const tb = document.querySelector(".titlebar").offsetHeight;
  const list = $("list");
  const rows = [...list.children].reduce((sum, el) => sum + el.offsetHeight, 0) || 110;
  window.sms.act({ action: "height", value: tb + Math.min(rows, LIST_MAX) + 1 });
  window.sms.act({ action: "width", value: 560 });
}

$("tab-unread").onclick = () => window.sms.act({ action: "filter", value: "unread" });
$("tab-all").onclick = () => window.sms.act({ action: "filter", value: "all" });
$("mark").onclick = () => window.sms.act({ action: "markAllRead" });
$("mute").onclick = () => window.sms.act({ action: "mute", muted: !state.muted });
$("wmin").onclick = () => window.sms.act({ action: "minimize" });
$("wclose").onclick = () => window.sms.act({ action: "hide" });

document.addEventListener("keydown", (e) => {
  if (e.ctrlKey && e.key.toLowerCase() === "a") { window.sms.act({ action: "markAllRead" }); e.preventDefault(); }
  else if (e.ctrlKey && e.key.toLowerCase() === "m") { window.sms.act({ action: "mute", muted: !state.muted }); e.preventDefault(); }
  else if (e.key === "Escape") { window.sms.act({ action: "hide" }); }
});

window.sms.onState((s) => { state = s; render(); });
window.sms.ready();
render();
