import QtQuick
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Ui
import "Model.js" as Model
import "Probe.js" as Probe

// Date/time label for the bar, and the host for the calendar popup.
//
// Left click reveals the calendar — asking "what is the date?" is what a
// click on a clock means — right click walks the common label formats, and
// middle click opens the timezone picker.
BarWidget {
  id: root
  moduleName: "gdeyoung.timepiece"

  property date displayDate: clock.date

  readonly property string configuredFormat: vertical
    ? setting("verticalFormat", "HH\n—\nmm")
    : setting("format", "dddd MMM d h:mm AP")
  readonly property string configuredAltFormat: vertical
    ? setting("verticalFormatAlt", "dd\nMMM\n'W'ww\n''yy")
    : setting("formatAlt", "d MMMM 'W'ww yyyy")

  // The date in the bar label, on by default. The reader accepts both the
  // boolean false and the string "false" — `omarchy bar set` writes bare
  // values as JSON strings, and a reader that only compares against the
  // boolean would leave the date stuck on.
  readonly property bool showDate: {
    var value = setting("showDate", null)
    return !(value === false || value === "false")
  }

  readonly property var formatRing: Model.clockFormatRing(configuredFormat, configuredAltFormat, Model.clockFormats(vertical))

  // What the bar shows is what shell.json stores, so a cycled format is the
  // format from then on rather than something that reverts on restart. The
  // date mask rides on top of whatever the format is.
  readonly property string activeFormat: Model.applyShowDate(configuredFormat, showDate)
  readonly property string displayText: formatted(displayDate)
  readonly property var verticalLines: displayText.split("\n")

  // ---- Countdown timer, bar side. The panel owns the controls and the
  //      state writes; the bar only reads the widget entry and shows what is
  //      left while it runs — and a short "done" ping after it fires.
  //      Tolerant readers: `omarchy bar set` writes bare values as strings.
  readonly property real timerEndsAt: Number(setting("timerEndsAt", 0)) || 0
  readonly property real timerDoneAt: Number(setting("timerDoneAt", 0)) || 0
  readonly property bool timerRunning: {
    var value = setting("timerRunning", null)
    return value === true || value === "true"
  }
  property date timerNow: new Date()

  Timer {
    interval: 1000
    // Ticks while counting down AND while the "done" ping is still inside its
    // two-minute window — otherwise timerNow goes stale and the ping never
    // ages out. Stops itself the moment the suffix empties.
    running: root.timerRunning || root.timerSuffix !== "" || root.pomodoroMode !== "off"
    repeat: true
    onTriggered: {
      root.timerNow = new Date()
      root.checkFires(root.timerNow.getTime())
    }
  }

  readonly property real timerRemainingMs: timerRunning
    ? Math.max(0, timerEndsAt - timerNow.getTime())
    : 0
  readonly property string pomodoroMode: {
    var value = setting("pomodoroMode", "off")
    return (value === "focus" || value === "break" || value === "longbreak") ? value : "off"
  }
  readonly property real pomodoroEndsAt: Number(setting("pomodoroEndsAt", 0)) || 0
  readonly property real pomodoroRemainingMs: Math.max(0, pomodoroEndsAt - timerNow.getTime())
  readonly property int pomodoroCyclesDone: Number(setting("pomodoroCyclesDone", 0)) || 0
  readonly property int pomodoroFocusMin: Model.clampPomodoroMinutes(setting("pomodoroFocusMin", 25), 25, 1, 120)
  readonly property int pomodoroBreakMin: Model.clampPomodoroMinutes(setting("pomodoroBreakMin", 5), 5, 1, 60)

  readonly property string timerSuffix: pomodoroMode !== "off" && pomodoroEndsAt > 0
    ? " · " + Model.pomodoroBarSuffix(pomodoroMode, pomodoroRemainingMs)
    : (timerRunning
        ? " · " + Model.formatCountdown(timerRemainingMs)
        : ((timerDoneAt > 0 && timerNow.getTime() - timerDoneAt < 120000) ? " · done" : ""))

  function refresh() {
    displayDate = new Date()
    if (panelLoader.item && panelLoader.item.refresh) panelLoader.item.refresh()
  }

  // ---- Fires live HERE, not in the popup: the bar widget is mounted the
  //      whole session, while the panel exists only once opened — a fire
  //      that depends on the panel being open silently never happens.
  //      Dual-bar setups race a same-value write at worst (and maybe a
  //      duplicate toast); state stays correct either way.
  function saveSettings(patch) {
    var entry = { id: root.moduleName }
    for (var k in root.settings) if (k !== "id") entry[k] = root.settings[k]
    for (var p in patch) entry[p] = patch[p]
    root.settings = entry
    if (root.bar && root.bar.shell && typeof root.bar.shell.updateEntryInline === "function")
      root.bar.shell.updateEntryInline(root.moduleName, entry)
  }

  function checkFires(now) {
    if (pomodoroMode !== "off" && pomodoroEndsAt > 0 && now >= pomodoroEndsAt) {
      var next = Model.nextPomodoroPhase(pomodoroMode, pomodoroCyclesDone, pomodoroFocusMin, pomodoroBreakMin)
      if (!next) { saveSettings({ pomodoroMode: "off", pomodoroEndsAt: 0 }); return }
      saveSettings({ pomodoroMode: next.mode, pomodoroEndsAt: now + next.minutes * 60000, pomodoroCyclesDone: next.cyclesDone })
      notifyPhase(next.mode)
    }
    else if (timerRunning && timerEndsAt > 0 && now >= timerEndsAt)
      saveSettings({ timerRunning: false, timerRemainingMs: 0, timerDoneAt: now })
    else if (!timerRunning && timerDoneAt > 0 && now - timerDoneAt >= 120000)
      saveSettings({ timerDoneAt: 0 })
  }

  // ---- Probe lifecycle (v0.5.1): the notification runs under a hard deadline
  //      (Probe.js). Last exit code: 0 = clean, 124 = TERM'd at the deadline,
  //      9 + CrashExit = KILL'd a second later (a shell would print 137).
  //      Fire-and-forget, so a dead run keeps nothing busy: `running` clears on
  //      process death and the kill-and-restart guard in notifyPhase() re-arms.
  property int notifyProbeExit: -1
  property int probeFailures: 0      // non-zero exits since load
  property int probeDeadlines: 0     // of those, runs killed at their deadline

  function noteProbeExit(which: string, code: int, status: int) {
    if (which === "notify") root.notifyProbeExit = code
    if (code !== 0)
      root.probeFailures++
    if (code === 124 || code === 137 || (code === 9 && status === 1))
      root.probeDeadlines++
  }

  Process {
    id: pomoNotifyProc
    command: Probe.wrap(Probe.DEADLINE_MS.notify, ["true"])
    onExited: function (code, status) { root.noteProbeExit("notify", code, status) }
  }

  function notifyPhase(mode) {
    var title = mode === "focus" ? "Focus time" : (mode === "longbreak" ? "Long break" : "Break time")
    var body = mode === "focus"
      ? pomodoroFocusMin + " min focus block — go."
      : (mode === "longbreak" ? Model.POMODORO_LONG_BREAK_MIN : pomodoroBreakMin) + " min break."
    if (pomoNotifyProc.running) pomoNotifyProc.running = false
    pomoNotifyProc.command = Probe.wrap(Probe.DEADLINE_MS.notify, ["omarchy-notification-send", title, body])
    pomoNotifyProc.running = true
  }

  function cycleFormat() {
    var current = String(configuredFormat)
    var next = Model.nextClockFormat(formatRing, current)
    if (next === "" || next === current) return

    var entry = { id: root.moduleName }
    for (var key in root.settings) if (key !== "id") entry[key] = root.settings[key]
    entry[vertical ? "verticalFormat" : "format"] = next

    // Applied locally first so the label changes on the click itself; the
    // shell.json write comes back through the bar as the same value.
    root.settings = entry
    if (root.bar && root.bar.shell && typeof root.bar.shell.updateEntryInline === "function")
      root.bar.shell.updateEntryInline(root.moduleName, entry)
  }

  function formatted(date) {
    return Qt.formatDateTime(date, activeFormat.replace(/ww/g, Model.isoWeekLiteral(date.getFullYear(), date.getMonth(), date.getDate())))
  }

  // ---- Calendar popup. Shape contract for shell.summon/hide/toggle
  //      routing: Bar.findPanelWidget requires open/close/opened on the
  //      bar-widget root.
  readonly property bool opened: panelLoader.item ? panelLoader.item.opened === true : false

  function open() {
    if (panelLoader.item) panelLoader.item.open()
  }

  function close() {
    if (panelLoader.item) panelLoader.item.close()
  }

  function togglePanel() {
    if (panelLoader.item) panelLoader.item.toggle()
  }

  function toggleWeekStart() {
    if (panelLoader.item) panelLoader.item.toggleWeekStart()
  }

  // The clock fills more slot than it paints a mark for, at both
  // orientations: horizontally it is a text label in a padded slot, so the
  // dot takes the label width; vertically it is a stack of icon-sized lines,
  // so the dot takes one line — the same mark every icon widget gets, rather
  // than a rule running the height of the whole stack.
  readonly property real openPanelIndicatorWidth: button.labelWidth
  readonly property real openPanelIndicatorHeight: Math.max(Style.space(10), Math.round(Style.bar.iconSlot * 0.55))

  // Forwarded so this widget can stand in for the panel as the bar's popout
  // identity: Bar.requestPopout prefers closeForPopoutSwitch over close, and
  // KeyboardPanel reads popoutSwitchClosing back off its owner.
  readonly property bool popoutSwitchClosing: panelLoader.item ? panelLoader.item.popoutSwitchClosing === true : false

  function closeForPopoutSwitch() {
    if (panelLoader.item) panelLoader.item.closeForPopoutSwitch()
  }

  function injectPanel() {
    var target = panelLoader.item
    if (!target) return
    if ("bar" in target) target.bar = root.bar
    if ("settings" in target) target.settings = root.settings
    if ("anchorItem" in target) target.anchorItem = button
    if ("hostWidget" in target) target.hostWidget = root
  }

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  onBarChanged: injectPanel()
  onSettingsChanged: injectPanel()

  SystemClock {
    id: clock
    precision: SystemClock.Minutes
    onDateChanged: root.displayDate = date
  }

  Loader {
    id: panelLoader
    active: true
    source: Qt.resolvedUrl("Panel.qml")
    visible: false
    onLoaded: {
      root.injectPanel()
      Qt.callLater(root.injectPanel)
    }
  }

  IpcHandler {
    target: "gdeyoung.timepiece"

    function refresh(): void { root.broadcast("refresh") }
    function cycleFormat(): void { root.cycleFormat() }
    function toggleWeekStart(): void { root.toggleWeekStart() }
    function open(): void { root.open() }
    function close(): void { root.close() }
    function show(): void { root.open() }
    function hide(): void { root.close() }
    function toggle(): void { root.togglePanel() }
  }

  WidgetButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    text: root.vertical ? "" : (root.displayText + root.timerSuffix)
    labelVisible: !root.vertical
    hasVisualContent: root.vertical ? root.verticalLines.length > 0 : text !== ""
    fixedHeight: root.vertical ? root.verticalLines.length * Style.bar.iconSlot : -1
    horizontalMargin: 8.75
    verticalPadding: 8.75

    onPressed: function(b) {
      if (b === Qt.RightButton) root.cycleFormat()
      else if (b === Qt.MiddleButton) { if (root.bar) root.bar.run("omarchy-menu-timezone") }
      else root.togglePanel()
    }

    Column {
      visible: root.vertical
      anchors.fill: parent

      Repeater {
        model: root.verticalLines

        OpticalGlyph {
          required property string modelData
          width: button.width
          height: Style.bar.iconSlot
          text: modelData
          fontFamily: button.fontFamily
          fontSize: modelData.length > 3
            ? button.fontSize * 0.9
            : button.fontSize
          color: button.foreground
        }
      }
    }
  }
}
