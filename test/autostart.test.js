const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// the lib reads XDG_CONFIG_HOME per call, so a throwaway home keeps the real autostart
// directory (and the running app's own entry) out of the test
function tempHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "droidleash-autostart-"));
  process.env.XDG_CONFIG_HOME = home;
  return home;
}

const autostart = require("../lib/autostart");

test("the entry is written where the session looks for it, starting hidden", () => {
  const home = tempHome();
  assert.strictEqual(autostart.isEnabled(), false);

  const file = path.join(home, "run.sh");
  assert.strictEqual(autostart.setEnabled(true, file), true);
  assert.strictEqual(autostart.entryPath(), path.join(home, "autostart", "droidleash.desktop"));

  const text = fs.readFileSync(autostart.entryPath(), "utf8");
  assert.match(text, /^\[Desktop Entry\]$/m);
  assert.strictEqual(text.split("\n").find((l) => l.startsWith("Exec=")), `Exec="${file}" --hidden`);
  assert.match(text, /^StartupNotify=false$/m);      // nothing for the desktop to wait for, or raise
  assert.strictEqual(autostart.isEnabled(), true);
});

test("switching it off removes the file, and the state follows the file", () => {
  const home = tempHome();
  autostart.setEnabled(true, path.join(home, "run.sh"));
  assert.strictEqual(autostart.setEnabled(false), false);
  assert.strictEqual(fs.existsSync(path.join(home, "autostart", "droidleash.desktop")), false);
  assert.strictEqual(autostart.isEnabled(), false);
});

test("an entry Cinnamon switched off is not reported as on", () => {
  const home = tempHome();
  autostart.setEnabled(true, path.join(home, "run.sh"));

  // the Startup Applications panel disables an entry in place
  const file = autostart.entryPath();
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/^X-GNOME-Autostart-enabled=true$/m, "Hidden=true"));
  assert.strictEqual(autostart.isEnabled(), false);

  // and turning it back on rewrites the file rather than trusting the old contents
  autostart.setEnabled(true, path.join(home, "run.sh"));
  assert.strictEqual(autostart.isEnabled(), true);
});

test("a moved checkout is recognised as a stale entry", () => {
  const home = tempHome();
  autostart.setEnabled(true, path.join(home, "old-droidleash", "run.sh"));
  assert.strictEqual(autostart.pointsAt(path.join(home, "old-droidleash", "run.sh")), true);
  assert.strictEqual(autostart.pointsAt(path.join(home, "droidleash", "run.sh")), false);
});

test("a path with spaces and a quote stays one argument", () => {
  const text = autostart.desktopFile('/home/laci/my "apps"/droidleash/run.sh');
  const exec = text.split("\n").find((l) => l.startsWith("Exec="));
  assert.strictEqual(exec, 'Exec="/home/laci/my \\"apps\\"/droidleash/run.sh" --hidden');
});
