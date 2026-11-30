.pragma library
// Probe.js — how the widget starts a one-shot process. Pure JS so the command
// shape and the deadlines are unit-tested without QML (test/deadline.test.mjs).
//
// v0.5.1, marketplace review #16029 (same finding as on a sibling plugin):
// the plugin's two external commands had no hard deadline, so a stalled one
// kept its Process "running" until the next tick sent it a SIGTERM — and
// forever, if that TERM never landed. Every run now goes through timeout(1):
//
//   timeout -k 1 <deadline> <command> [args]
//
// timeout puts itself and the command in one process group; at the deadline the
// whole group gets SIGTERM, a second later SIGKILL — a stalled helper takes its
// children with it. The run then ends one of two ways, both counted by the
// hosts: timeout exits 124 when its TERM took, or dies by the SIGKILL it sent
// its own group when it did not (the engine reports that as exit code 9 with
// CrashExit; a shell would print 137). Either way the TZ environment still
// reached date, partial output fails the row's h:mm AM/PM check, and `running`
// clears on process death, which re-arms the kill-and-restart guard for the
// next tick. Exit codes and deadline hits are recorded per host through
// onExited(code, status) (BarWidget.qml, Panel.qml).
//
// Deadlines are per command and sit at least 5x above the runtime measured on
// the reference machine (date ~1 ms, omarchy-notification-send ~13 ms), never
// under 2 s; the fire-and-forget notification gets 5 s.

var TIMEOUT = "/usr/bin/timeout"
var KILL_AFTER_S = 1

// Milliseconds a run may take before it is terminated.
var DEADLINE_MS = {
  zone: 2000,    // TZ=<zone> date +%-I:%M %p — one per configured world clock, once a minute (Panel.qml, SettingsView.qml)
  notify: 5000   // omarchy-notification-send — fire-and-forget, once per pomodoro phase flip (BarWidget.qml)
}

// [timeout, -k, 1, <seconds>, argv…]. The deadline rounds UP to whole seconds.
function wrap(deadlineMs, argv) {
  var out = [TIMEOUT, "-k", String(KILL_AFTER_S), String(Math.ceil(deadlineMs / 1000))]
  for (var i = 0; i < argv.length; i++) out.push(argv[i])
  return out
}

// A probe script under /bin/bash, its own arguments after the path.
function script(deadlineMs, scriptPath, args) {
  var argv = ["/bin/bash", scriptPath]
  if (args) {
    for (var i = 0; i < args.length; i++) argv.push(args[i])
  }
  return wrap(deadlineMs, argv)
}
