// The XDG autostart entry: one .desktop file in ~/.config/autostart.
//
// Cinnamon starts it with the session, which is what puts the tray (and the badge) there
// before the first SMS arrives. The entry launches the app with --hidden, so startup is
// silent: the inbox is never raised on a login, and a launch that finds an instance
// already running does nothing at all.
//
// The file is the whole of the state, deliberately. Cinnamon's Startup Applications panel
// switches an entry off by writing Hidden=true into it, and a copy kept in the store would
// then disagree with what actually starts; reading the file means the tray checkbox and the
// panel can never tell different stories.

const fs = require("fs");
const os = require("os");
const path = require("path");

function configHome() {
  return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
}

/** Where the session looks for the entry. */
function entryPath() {
  return path.join(configHome(), "autostart", "droidleash.desktop");
}

/** run.sh starts Electron with the environment the app needs (see the ELECTRON_RUN_AS_NODE note). */
function runScript() {
  return path.join(__dirname, "..", "run.sh");
}

/** Exec quoting: a path is one argument, quotes and backslashes escaped, % not a field code. */
function execArg(file) {
  const quoted = String(file).replace(/[\\"]/g, (c) => "\\" + c).replace(/%/g, "%%");
  return `"${quoted}"`;
}

function desktopFile(file = runScript()) {
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=Droidleash",
    "Comment=SMS cards, inbox and tray badge",
    `Exec=${execArg(file)} --hidden`,
    "Terminal=false",
    // no startup notification: the launch is not a window the desktop should wait for or raise
    "StartupNotify=false",
    "X-GNOME-Autostart-enabled=true",
    "",
  ].join("\n");
}

function readEntry() {
  try {
    return fs.readFileSync(entryPath(), "utf8");
  } catch {
    return null;
  }
}

/** True when the entry is there and neither Cinnamon nor us has switched it off in place. */
function isEnabled() {
  const text = readEntry();
  if (!text) return false;
  if (/^\s*Hidden\s*=\s*true\s*$/im.test(text)) return false;
  if (/^\s*X-GNOME-Autostart-enabled\s*=\s*false\s*$/im.test(text)) return false;
  return true;
}

/** True when the entry's Exec still names this checkout — a moved repo leaves a dead entry. */
function pointsAt(file = runScript()) {
  const exec = (readEntry() || "").split("\n").find((l) => /^\s*Exec\s*=/.test(l)) || "";
  return exec.includes(execArg(file));
}

function setEnabled(on, file = runScript()) {
  const target = entryPath();
  if (!on) {
    try { fs.unlinkSync(target); } catch {}
    return false;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, desktopFile(file));
  return isEnabled();
}

module.exports = { entryPath, desktopFile, isEnabled, pointsAt, setEnabled, runScript };
