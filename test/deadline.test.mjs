#!/usr/bin/env node
// deadline.test.mjs — every process the widget starts has a hard deadline (v0.5.1).
//
// Marketplace review (#16029) on a sibling plugin: "recurring probe processes
// have no hard deadline, output cap, or timeout cleanup. A stalled local
// helper leaves that probe permanently running; the refresh guards then
// prevent recovery." TimePiece runs two external commands — `date`, once a
// minute per configured world clock, and `omarchy-notification-send` per
// pomodoro phase flip — and neither had one. These tests pin the fix:
//   1. every Process command is built through Probe.js (timeout(1) in front),
//      and every exit is recorded through onExited(code),
//   2. a stalled helper is TERM'd at its deadline and KILL'd a second later,
//      together with every descendant it spawned,
//   3. a run that hit its deadline never looks like a success (non-zero exit),
//   4. the real commands finish far inside their deadlines, output untouched.
// Run: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TIMEOUT = "/usr/bin/timeout";

// Probe.js is a QML JS library (`.pragma library`), not an ES module: evaluate
// it the way the QML engine does — one shared, stateless scope.
const Probe = vm.createContext({});
vm.runInContext(
  readFileSync(path.join(root, "Probe.js"), "utf8").replace(/^\.pragma library\s*$/m, ""),
  Probe, { filename: "Probe.js" });

// Probe.js is evaluated in its own realm, so its arrays carry another
// Array.prototype; copy them into this one before a strict deepEqual.
const argv = (a) => [...a];
const run = (argv_, timeout = 20_000, env = process.env) =>
  spawnSync(argv_[0], argv_.slice(1), { encoding: "utf8", timeout, env });

const withScript = (source, fn) => {
  const dir = mkdtempSync(path.join(tmpdir(), "timepiece-deadline-"));
  const file = path.join(dir, "probe.sh");
  writeFileSync(file, source);
  try {
    return fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const survivors = (marker) => {
  let left = "";
  for (let i = 0; i < 20; i++) {
    left = spawnSync("/usr/bin/pgrep", ["-f", marker], { encoding: "utf8" }).stdout.trim();
    if (left === "") break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  return left;
};

// --- the command the widget starts ---------------------------------------------
test("Probe.wrap: timeout(1) with --kill-after goes in front of the argv", () => {
  assert.deepEqual(argv(Probe.wrap(3000, ["date", "+%-I:%M %p"])),
    [TIMEOUT, "-k", "1", "3", "date", "+%-I:%M %p"]);
  // whole seconds, rounded up: a 2.5 s deadline must not shorten to 2
  assert.deepEqual(argv(Probe.wrap(2500, ["omarchy-notification-send", "a", "b"])),
    [TIMEOUT, "-k", "1", "3", "omarchy-notification-send", "a", "b"]);
});

test("Probe.script: /bin/bash, the script path, then the probe's own arguments", () => {
  assert.deepEqual(argv(Probe.script(3000, "/p/probe.sh", ["x"])),
    [TIMEOUT, "-k", "1", "3", "/bin/bash", "/p/probe.sh", "x"]);
  assert.deepEqual(argv(Probe.script(3000, "/p/probe.sh")),
    [TIMEOUT, "-k", "1", "3", "/bin/bash", "/p/probe.sh"]);
});

test("every deadline is a whole second and never under 2 s", () => {
  for (const [name, ms] of Object.entries(Probe.DEADLINE_MS)) {
    assert.ok(Number.isInteger(ms) && ms >= 2000, `${name}: ${ms} ms`);
    assert.equal(ms % 1000, 0, `${name}: ${ms} ms is not a whole second`);
  }
});

// --- the deadline itself --------------------------------------------------------
test("a stalled helper is terminated at its deadline, with every descendant, and reports failure", () => {
  const marker = `timepiece-deadline-test-${process.pid}`;
  withScript(
    `#!/bin/bash
# a helper that hangs, with a child of its own hanging alongside
exec -a ${marker} /usr/bin/sleep 30 &
wait
`, (file) => {
    const t0 = Date.now();
    const r = run(Probe.script(1000, file));
    const ms = Date.now() - t0;
    assert.equal(r.status, 124, `exit ${r.status} signal ${r.signal}: a stalled run must not look like a success`);
    assert.ok(ms >= 900 && ms < 5000, `deadline 1 s + 1 s grace, the run took ${ms} ms`);
    // The TERM lands on the whole process group. Allow a moment for the reap.
    assert.equal(survivors(marker), "", `a descendant of the stalled helper survived`);
  });
});

test("a helper that ignores TERM is KILL'd a second after the deadline, with every descendant", () => {
  const marker = `timepiece-deadline-stubborn-${process.pid}`;
  withScript(
    `#!/bin/bash
# ignores TERM: the kill-after has to do it
trap '' TERM
exec -a ${marker} /usr/bin/sleep 30 &
wait
`, (file) => {
    const t0 = Date.now();
    const r = run(Probe.script(1000, file));
    const ms = Date.now() - t0;
    // timeout sends the KILL to its whole process group, itself included, so a
    // direct parent (Quickshell's Process) sees it die by SIGKILL — reported as
    // exit code 9 with CrashExit; a shell would print 137 for the same death.
    // Either way: not a clean exit, and not exit 124.
    assert.ok(r.status === 137 || (r.status === null && r.signal === "SIGKILL"),
      `exit ${r.status} signal ${r.signal}`);
    assert.ok(ms >= 1900 && ms < 6000, `deadline 1 s + 1 s kill grace, the run took ${ms} ms`);
    assert.equal(survivors(marker), "", `a descendant of the stalled helper survived the KILL`);
  });
});

test("a healthy probe passes through untouched: same output, exit 0", () => {
  withScript(`#!/bin/bash
echo '{"ok":1}'
`, (file) => {
    const r = run(Probe.script(3000, file));
    assert.equal(r.status, 0, `exit ${r.status} signal ${r.signal}`);
    assert.equal(r.stdout, '{"ok":1}\n');
    assert.equal(r.stderr, "");
  });
});

// --- the real commands ----------------------------------------------------------
// The widget's own output check for the zone probe (Panel.qml, SettingsView.qml).
const ZONE_TIME = /^[0-9]{1,2}:[0-9]{2} (AM|PM)$/;

test("the zone probe (TZ=<zone> date) finishes inside its deadline, with the zone and the output intact", () => {
  const deadlineMs = Probe.DEADLINE_MS.zone;
  const say = (zone) => {
    const t0 = Date.now();
    const r = run(Probe.wrap(deadlineMs, ["date", "+%-I:%M %p"]), 20_000, { ...process.env, TZ: zone });
    const ms = Date.now() - t0;
    assert.equal(r.status, 0, `date under ${zone}: exit ${r.status} signal ${r.signal}`);
    const out = r.stdout.replace(/^\s+|\s+$/g, "");
    assert.match(out, ZONE_TIME); // the regex the row applies before it shows anything
    assert.ok(ms * 5 < deadlineMs, `date under ${zone}: ${ms} ms against a ${deadlineMs} ms deadline`);
    return out;
  };
  // Two zones half an hour apart in their minutes: the TZ environment has to
  // pass THROUGH timeout(1) to date, or every zone would show the local time.
  assert.notEqual(say("America/New_York"), say("Asia/Kolkata"));
});

test("the notification placeholder (true) finishes inside its deadline", () => {
  const deadlineMs = Probe.DEADLINE_MS.notify;
  const t0 = Date.now();
  const r = run(Probe.wrap(deadlineMs, ["true"]));
  assert.equal(r.status, 0, `exit ${r.status} signal ${r.signal}`);
  assert.ok((Date.now() - t0) * 5 < deadlineMs);
});

test("omarchy-notification-send finishes inside its deadline", (t) => {
  // It sends a REAL notification through the session's notification daemon
  // (org.freedesktop.Notifications over the session bus), so it runs only when
  // asked for: TIMEPIECE_TEST_NOTIFY=1 on a desktop session with that daemon.
  if (process.env.TIMEPIECE_TEST_NOTIFY !== "1")
    t.skip("set TIMEPIECE_TEST_NOTIFY=1 on a desktop session to send one transient test notification");
  const deadlineMs = Probe.DEADLINE_MS.notify;
  const t0 = Date.now();
  const r = run(Probe.wrap(deadlineMs, ["omarchy-notification-send", "--transient", "-t", "1",
    "TimePiece deadline test", "transient, expires at once"]));
  const ms = Date.now() - t0;
  assert.equal(r.status, 0, `exit ${r.status} signal ${r.signal}: ${r.stderr}`);
  assert.ok(ms * 5 < deadlineMs, `${ms} ms against a ${deadlineMs} ms deadline`);
});

// --- the widget side -----------------------------------------------------------
const qmlFiles = readdirSync(root).filter((f) => f.endsWith(".qml"));

// Every `Process { ... }` block of a QML file by brace matching, with the line
// it starts on. Double-quoted strings and line comments are skipped.
function processBlocks(qml) {
  const blocks = [];
  const re = /\bProcess\s*\{/g;
  let m;
  while ((m = re.exec(qml))) {
    const start = m.index;
    let depth = 0;
    let i = start + m[0].length - 1;
    for (; i < qml.length; i++) {
      const c = qml[i];
      if (c === '"') {
        // char code 34 is the closing double quote (no nested-quote guessing)
        while (i < qml.length && qml.charCodeAt(i) !== 34) {
          if (qml[i] === "\\") i++;
          i++;
        }
        continue;
      }
      if (c === "/" && qml[i + 1] === "/") {
        while (i < qml.length && qml[i] !== "\n") i++;
        continue;
      }
      if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth === 0) break;
      }
    }
    blocks.push({ block: qml.slice(start, i + 1), line: qml.slice(0, start).split("\n").length });
  }
  return blocks;
}

const EXEMPT = /\/\/ (?:long-lived|unwrapped):/;

test("every Process in every QML file runs under Probe, records its exit, and imports Probe.js the Qt 6.12 way", () => {
  let total = 0;
  for (const file of qmlFiles) {
    const qml = readFileSync(path.join(root, file), "utf8");
    const blocks = processBlocks(qml);
    if (blocks.length === 0) continue;
    total += blocks.length;
    // plain `import`, the form every stock plugin uses; Qt 6.12 rejects `.import`
    assert.match(qml, /^import "Probe\.js" as Probe$/m, `${file}: no Probe.js import`);
    assert.doesNotMatch(qml, /^\.import /m, `${file}: .import is rejected by Qt 6.12`);
    // An imperative re-assignment (command set just before `running = true`)
    // goes through Probe too.
    for (const [n, line] of qml.split("\n").entries()) {
      if (/\.command\s*=\s*\[/.test(line))
        assert.match(line, EXEMPT, `${file}:${n + 1}: bare command assignment: ${line.trim()}`);
    }
    for (const { block, line } of blocks) {
      const where = `${file}:${line}`;
      const commandLine = block.split("\n").find((l) => /^\s*command:/.test(l));
      assert.ok(commandLine, `${where}: no command`);
      assert.ok(
        /Probe\.(?:wrap|script)\(/.test(commandLine) || EXEMPT.test(commandLine),
        `${where}: build the command through Probe.js; bare: ${commandLine.trim()}`);
      // the formal parameter form (the implicit exitCode injection is deprecated)
      assert.match(block, /onExited:\s*function\s*\(\s*code(?:\s*,\s*status)?\s*\)/, `${where}: no onExited(code)`);
      assert.match(block, /noteProbeExit\(\s*"\w+"\s*,\s*code(?:\s*,\s*status)?\s*\)/, `${where}: the exit code is not recorded`);
    }
  }
  // BarWidget (notification), Panel and SettingsView (zone rows) — all three.
  assert.equal(total, 3, `expected 3 Process blocks, found ${total}`);
});

test("the hosts count failures and deadline hits, and the restart guards re-arm on process death", () => {
  const widget = readFileSync(path.join(root, "BarWidget.qml"), "utf8");
  const panel = readFileSync(path.join(root, "Panel.qml"), "utf8");
  const settings = readFileSync(path.join(root, "SettingsView.qml"), "utf8");

  for (const [qml, name, exits] of [
    [widget, "BarWidget", ["notifyProbeExit"]],
    [panel, "Panel", ["zoneProbeExit", "zoneRowProbeExit"]],
  ]) {
    for (const prop of [...exits, "probeFailures", "probeDeadlines"])
      assert.match(qml, new RegExp(`property int ${prop}`), `${name}: ${prop}`);
    const note = qml.match(/function noteProbeExit\([^)]*\)\s*\{([^}]*)\}/);
    assert.ok(note, `${name}: noteProbeExit not found`);
    assert.match(note[1], /code !== 0/);
    // Both ways a deadline kill reaches the engine: timeout exits 124 when its
    // TERM took, and dies by the SIGKILL it sent its own process group when it
    // did not (exit code 9, CrashExit). 137 is what a shell prints for that.
    assert.match(note[1], /code === 124/);
    assert.match(note[1], /code === 9 && status === 1/);
  }
  // SettingsView forwards to the panel it is embedded in.
  assert.match(settings, /clockPanel\.noteProbeExit\("zoneRow", code, status\)/);

  // The guard is kill-and-restart, not skip: `running` clears when the
  // (possibly killed) run dies, so the next tick starts a fresh one.
  assert.match(widget, /if \(pomoNotifyProc\.running\) pomoNotifyProc\.running = false/);
  assert.match(panel, /if \(zoneProc\.running\) zoneProc\.running = false/);
  assert.match(settings, /if \(zoneRowProc\.running\) zoneRowProc\.running = false/);
});

test("v0.5.1: manifest bumped and the README says what changed", () => {
  assert.equal(JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8")).version, "0.5.1");
  const readme = readFileSync(path.join(root, "README.md"), "utf8");
  assert.match(readme, /v0\.5\.1/);
  assert.match(readme, /deadline/);
});
