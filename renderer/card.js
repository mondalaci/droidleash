const $ = (id) => document.getElementById(id);
const HOLD_MS = 1000;

let msg = null;
let raf = null;
let start = 0;
let holding = false;

function hint(text, kind) {
  const h = $("hint");
  h.textContent = text;
  h.className = "hint" + (kind ? " " + kind : "");
}

function fit() {
  requestAnimationFrame(() => {
    window.sms.act({ action: "resize", value: document.body.scrollHeight });
  });
}

window.sms.onData((m) => {
  msg = m;
  if (m.avatar) {
    $("avatar").src = "file://" + m.avatar;
    $("avatar").style.display = "";
  }
  $("sender").textContent = m.sender;
  $("msg").textContent = m.compose ? m.number : m.text;
  if (m.compose) {
    $("msg").classList.add("compose-to");
    $("reply").placeholder = "Message…";
    hint("hold Send or Ctrl+Enter  ·  Esc closes");
  }
  if (m.code) {
    $("code").textContent = m.code;
    $("code").style.display = "";
  }
  fit();
});

const reply = $("reply");
reply.addEventListener("input", () => {
  reply.style.height = "auto";
  reply.style.height = Math.min(reply.scrollHeight, 172) + "px";
  fit();
});

// ---------- copy the code ----------
function copyCode() {
  if (!msg) return;
  if (!msg.code) { hint("No code in this message", "warn"); return; }
  window.sms.act({ action: "copy", code: msg.code, id: msg.id });
  const chip = $("code");
  chip.classList.add("ok");
  chip.textContent = "copied";
  hint(`${msg.code} copied`, "good");
  setTimeout(() => window.sms.act({ action: "close", id: msg.id }), 650);
}

// ---------- hold to send ----------
const sendBtn = $("send");
const fill = $("fill");

function beginHold() {
  if (holding) return;
  holding = true;
  start = performance.now();
  const step = () => {
    const p = Math.min(1, (performance.now() - start) / HOLD_MS);
    fill.style.width = p * 100 + "%";
    if (p >= 1) { finishHold(); return; }
    raf = requestAnimationFrame(step);
  };
  raf = requestAnimationFrame(step);
}

function cancelHold() {
  if (!holding) return;
  holding = false;
  cancelAnimationFrame(raf);
  fill.style.width = "0%";
}

function finishHold() {
  holding = false;
  cancelAnimationFrame(raf);
  const text = reply.value.trim();
  if (!text) {
    fill.style.width = "0%";
    hint("Nothing to send", "warn");
    return;
  }
  fill.style.width = "100%";
  sendBtn.classList.add("complete");
  window.sms.act({ action: "sent", id: msg.id, text });
}

sendBtn.addEventListener("pointerdown", (e) => { e.preventDefault(); beginHold(); });
sendBtn.addEventListener("pointerup", cancelHold);
sendBtn.addEventListener("pointerleave", cancelHold);
sendBtn.addEventListener("pointercancel", cancelHold);

$("code").addEventListener("click", copyCode);
$("close").addEventListener("click", () => window.sms.act({ action: "close", id: msg.id }));

document.addEventListener("keydown", (e) => {
  if (e.ctrlKey && (e.key === "c" || e.key === "C")) {
    if (!window.getSelection().toString()) { e.preventDefault(); copyCode(); }
  } else if (e.ctrlKey && (e.key === "Enter" || e.key === "Return")) {
    e.preventDefault();
    beginHold();
  } else if (e.key === "Escape") {
    window.sms.act({ action: "close", id: msg.id });
  }
});

document.addEventListener("keyup", (e) => {
  if (e.key === "Enter" || e.key === "Return") cancelHold();
});

reply.focus();
fit();
