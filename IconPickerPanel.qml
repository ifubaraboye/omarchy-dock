import QtQuick
import QtQuick.Dialogs
import Quickshell
import Quickshell.Io
import Quickshell.Wayland
import qs.Commons
import qs.Commons as Commons
import "IconResolver.js" as IconResolver
import "IconSearch.js" as IconSearch

// macOS "Get Info"-style icon picker. Two views share one glass surface:
//  - picker: change the icon of one app (macOSicons search, own image, URL)
//  - manage: browse every installed app and open the picker for any of them,
//    docked or not. Custom icons are keyed by app id, so an app that is not
//    on the dock shows its assigned icon the moment it appears.
//
// All downloads, normalization and persistence happen in the omarchy-dock-icon
// helper through Quickshell Processes; the dock's dock-icons.json watcher
// hot-reloads changes, so the dock updates without a restart.
PanelWindow {
  id: root

  DockTranslations { id: strings }

  property bool open: false
  property string mode: "picker" // "picker" | "manage"
  property string currentAppId: ""
  property string currentAppName: ""
  property bool fromManage: false
  property bool fromDockMenu: false
  property var customIcons: ({})
  property var iconSourceFor: function(id) { return "" }
  property string helperPath: ""
  // DockPanelBase passes the plugin-resolved guard; resolving here keeps the
  // panel's bounded commands guarded if it is ever instantiated on its own.
  property string guardPath: {
    var path = String(Qt.resolvedUrl("scripts/omarchy-dock-guard")).replace(/^file:\/\//, "")
    try { return decodeURIComponent(path) } catch (e) { return path }
  }
  property var shell: null

  property var results: []
  property var appRows: []
  property bool busy: false
  property bool applyCancelling: false
  property string statusText: ""
  // Bumped after every successful apply/clear and when the icon mapping is
  // reloaded, forcing preview/row bindings (which cannot track property reads
  // inside the iconSourceFor function) to re-evaluate.
  property int appliedRevision: 0
  property bool pasteVisible: false
  property int gridCell: 112
  property int searchOutputLimit: 2 * 1024 * 1024
  // Remote previews are fetched through the helper (bounded HTTPS transfer,
  // private cache) instead of being handed to Qt's image loader, which would
  // buffer the whole response before decoding it.
  property var previewPaths: ({})
  property var previewQueue: []
  property var previewQueued: ({})
  property bool previewRunning: false
  property int previewRevision: 0

  signal backRequested()

  function appHasCustomIcon(id) {
    return IconResolver.customIconFile(root.customIcons, id) !== ""
  }

  function previewSource(id) {
    var source = root.iconSourceFor(id)
    if (!source) return ""
    return String(source) + "?v=" + root.appliedRevision
  }

  function openForApp(appId, appName, fromManage, fromDockMenu) {
    root.currentAppId = String(appId || "")
    root.currentAppName = String(appName || IconResolver.sanitizeName(root.currentAppId))
    root.fromManage = !!fromManage
    root.fromDockMenu = !!fromDockMenu
    root.mode = "picker"
    root.pasteVisible = false
    root.statusText = ""
    root.open = true
    root.appliedRevision++
    Qt.callLater(function() { searchField.focusInput() })
    root.prefillSearch()
  }

  function openManage(fromDockMenu) {
    root.fromManage = false
    root.fromDockMenu = !!fromDockMenu
    root.mode = "manage"
    root.statusText = ""
    root.open = true
    root.appliedRevision++
    root.reloadApps()
    Qt.callLater(function() { appsField.focusInput() })
  }

  function close() {
    root.open = false
    root.fromManage = false
    root.fromDockMenu = false
    root.results = []
    root.appRows = []
    root.statusText = ""
    // Stop helper processes the closed surface owns instead of only hiding it:
    // a download or conversion must not outlive the panel that started it.
    if (searchProcess.running) searchProcess.running = false
    if (previewProcess.running) previewProcess.running = false
    root.previewQueue = []
    root.previewQueued = ({})
    if (applyProcess.running) {
      // Keep `busy` set until the process is really gone: Quickshell starts a
      // replacement command only after the old process exits, so clearing it
      // now would let a new apply race the terminating one.
      root.applyCancelling = true
      applyProcess.running = false
    } else {
      root.busy = false
    }
  }

  function previewImageSource(url) {
    var revision = root.previewRevision // keep the binding live across fetches
    var key = String(url || "")
    return key && root.previewPaths[key] ? root.previewPaths[key] : ""
  }

  function requestPreview(url) {
    var key = String(url || "")
    if (!key || root.previewPaths[key] || root.previewQueued[key]) return
    if (!/^https:\/\//.test(key)) return
    if (!root.helperPath) return
    root.previewQueued[key] = true
    // Replace the array: an in-place push on a `property var` list is not kept.
    root.previewQueue = root.previewQueue.concat([key])
    root.pumpPreviewQueue()
  }

  function pumpPreviewQueue() {
    if (root.previewRunning || root.previewQueue.length === 0 || !root.helperPath) return
    var pending = root.previewQueue.slice()
    var url = pending.shift()
    root.previewQueue = pending
    previewProcess.requestedUrl = url
    previewProcess.output = ""
    previewProcess.exited = false
    previewProcess.streamDone = false
    previewProcess.exitCode = -1
    previewProcess.command = root.boundedCommand(75, [root.helperPath, "preview", url])
    root.previewRunning = true
    previewProcess.running = true
  }

  // Seed the grid with the app's own name so users rarely have to type.
  function prefillSearch() {
    searchField.text = ""
    var query = IconResolver.sanitizeName(root.currentAppName).toLowerCase()
    if (!query) return
    root.searching(query)
  }

  function searching(query) {
    searchTimer.stop()
    if (!String(query).trim()) {
      root.results = []
      root.statusText = ""
      return
    }
    root.searchingNow(query)
  }

  function searchingNow(query) {
    if (!root.helperPath) {
      root.statusText = strings.t("picker.helperNotFound")
      return
    }
    root.statusText = strings.t("picker.searching")
    searchProcess.outputTooLarge = false
    searchProcess.command = root.boundedCommand(45, [root.helperPath, "search", String(query).trim()])
    searchProcess.running = true
  }

  function applyResult(item) {
    if (!item || !item.iOSUrl) return
    root.applyWith([root.helperPath, "set", root.currentAppId, item.iOSUrl], strings.t("picker.iconUpdated"))
  }

  function applyLocalFile(path) {
    if (!String(path).trim()) return
    root.applyWith([root.helperPath, "set", root.currentAppId, "--file", path], strings.t("picker.iconUpdated"))
  }

  function applyPastedUrl() {
    var url = String(pasteField.text).trim()
    if (!/^https?:\/\//.test(url)) {
      root.statusText = strings.t("picker.enterValidUrl")
      return
    }
    root.applyWith([root.helperPath, "set", root.currentAppId, url], strings.t("picker.iconUpdated"))
  }

  function clearIcon(appId) {
    root.applyWith([root.helperPath, "clear", appId], strings.t("picker.iconCleared"))
  }

  function applyWith(command, successMessage) {
    if (root.busy || !root.helperPath) {
      if (!root.helperPath) root.statusText = strings.t("picker.helperNotFound")
      return
    }
    root.busy = true
    root.applyCancelling = false
    root.statusText = strings.t("picker.applying")
    applyProcess.pendingSuccess = successMessage
    // Bound the whole helper run, not just its curl calls: the ImageMagick
    // conversion that follows a download must not hang the busy state forever.
    applyProcess.command = root.boundedCommand(90, command)
    applyProcess.running = true
  }

  // Quickshell does not emit onExited when a Process binary is missing
  // (QProcess::FailedToStart only clears `running`), which would leave busy
  // flags and queues stuck. bash always exists, so exec the deadline wrapper
  // through it: a missing timeout(1) then exits 127 and still runs onExited.
  // The guard is timeout's immediate child; see DockPanelBase.boundedCommand.
  function boundedCommand(seconds, command) {
    return ["bash", "-c", 'exec "$@"', "bash", "timeout", "-k", "5", String(seconds),
            root.guardPath, "2"].concat(command)
  }

  function reloadApps() {
    var query = String(appsField.text).trim().toLowerCase()
    var list = []
    var seen = ({})

    function addEntry(entry) {
      if (!entry) return
      var id = String(entry.id || entry.desktopId || "").replace(/\.desktop$/, "")
      if (!id || seen[id]) return
      var name = String(entry.name || entry.displayName || id)
      if (query && name.toLowerCase().indexOf(query) === -1
          && id.toLowerCase().indexOf(query) === -1) return
      seen[id] = true
      list.push({ id: id, name: name })
    }

    // The shell library is useful because it applies Omarchy's hidden-entry
    // rules and fuzzy ordering, but it is not the complete source of truth in
    // every shell version. In particular, its scoped facade can lag behind
    // DesktopEntries while an app has no open window.
    if (root.shell && root.shell.appLibrary) {
      try {
        var rows = root.shell.appLibrary.sortedEntries(String(appsField.text).trim()) || []
        for (var i = 0; i < rows.length && list.length < 400; i++) {
          var entry = rows[i] && rows[i].entry ? rows[i].entry : (rows[i] || {})
          addEntry(entry)
        }
      } catch (error) {
      }
    }

    // Always merge the live desktop-entry index. This includes installed apps
    // that have no Toplevel/window and also covers shell versions whose
    // appLibrary facade is unavailable or stale.
    try {
      var values = DesktopEntries.applications.values || []
      for (var j = 0; j < values.length && list.length < 400; j++) {
        addEntry(values[j])
      }
    } catch (error) {
    }
    root.appRows = list
  }

  function openAppPicker(row) {
    if (!row || !row.id) return
    root.openForApp(row.id, row.name, true)
  }

  visible: root.open
  color: "transparent"
  exclusionMode: ExclusionMode.Ignore
  WlrLayershell.layer: WlrLayer.Overlay
  WlrLayershell.namespace: "macos-dock-icon-picker"
  WlrLayershell.keyboardFocus: root.open ? WlrKeyboardFocus.Exclusive : WlrKeyboardFocus.None
  anchors { top: true; bottom: true; left: true; right: true }
  mask: Region { item: dismissSurface }

  onCustomIconsChanged: root.appliedRevision++

  // Search debounce. The macOSicons API is polled on a short timer so typing
  // never fires a request per keystroke.
  Timer {
    id: searchTimer
    interval: 250
    onTriggered: root.searchingNow(String(searchField.text).trim())
  }

  Timer {
    id: appsTimer
    interval: 200
    onTriggered: root.reloadApps()
  }

  Process {
    id: searchProcess
    property bool outputTooLarge: false
    stdout: StdioCollector {
      waitForEnd: false
      onDataChanged: {
        if (!searchProcess.outputTooLarge && data.byteLength > root.searchOutputLimit) {
          searchProcess.outputTooLarge = true
          searchProcess.running = false
        }
      }
      onStreamFinished: {
        if (!root.open) return
        if (searchProcess.outputTooLarge) {
          root.results = []
          root.statusText = strings.t("picker.responseTooLarge")
          return
        }
        var parsed = IconSearch.parseResponse(text)
        // Reset the preview queue first: assigning the results creates the grid
        // delegates, which enqueue their previews right away. Clearing the queue
        // afterwards threw all of them (except the one already running) away.
        root.previewQueue = []
        root.previewQueued = ({})
        root.results = parsed
        if (parsed.length > 0)
          root.statusText = strings.tn("picker.iconsFound", parsed.length).arg(strings.formatNumber(parsed.length))
        else
          root.statusText = strings.t("picker.noMatches")
      }
    }
    stderr: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        if (text.trim() && root.results.length === 0)
          root.statusText = strings.t("picker.connectionError")
      }
    }
    onExited: function(exitCode) {
      if (!root.open) return
      if (searchProcess.outputTooLarge)
        root.statusText = strings.t("picker.responseTooLarge")
      else if (exitCode !== 0 && root.results.length === 0)
        root.statusText = strings.t("picker.connectionError")
    }
  }

  Process {
    id: previewProcess
    property string requestedUrl: ""
    property string output: ""
    // The process can report "exited" before or after its stdout collector
    // reports "finished". Acting on whichever came first lost the path when the
    // exit arrived early, so most previews never showed. Finish only when both
    // have happened.
    property bool exited: false
    property bool streamDone: false
    property int exitCode: -1

    function finish() {
      if (!previewProcess.exited || !previewProcess.streamDone) return
      var url = previewProcess.requestedUrl
      root.previewRunning = false
      delete root.previewQueued[url]
      if (previewProcess.exitCode === 0 && previewProcess.output !== "") {
        root.previewPaths[url] = previewProcess.output
        root.previewRevision++
      }
      previewProcess.output = ""
      previewProcess.requestedUrl = ""
      previewProcess.exited = false
      previewProcess.streamDone = false
      root.pumpPreviewQueue()
    }

    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        previewProcess.output = text.trim()
        previewProcess.streamDone = true
        previewProcess.finish()
      }
    }
    onExited: function(exitCode) {
      previewProcess.exitCode = exitCode
      previewProcess.exited = true
      previewProcess.finish()
    }
  }

  Process {
    id: applyProcess
    property string pendingSuccess: ""
    stderr: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        if (text.trim()) root.applyError = text.trim()
      }
    }
    onExited: function(exitCode) {
      var cancelled = root.applyCancelling
      root.applyCancelling = false
      var success = exitCode === 0
      root.busy = false
      if (cancelled) {
        root.applyError = ""
        applyProcess.pendingSuccess = ""
        return
      }
      if (success) {
        root.appliedRevision++
        root.statusText = applyProcess.pendingSuccess
      } else {
        root.statusText = strings.t("picker.failedWithReason").arg(root.applyError || strings.t("picker.failedGeneric"))
      }
      root.applyError = ""
    }
  }

  property string applyError: ""

  FileDialog {
    id: fileDialog
    title: strings.t("picker.chooseImageFor").arg(root.currentAppName)
    nameFilters: ["Images (*.png *.webp)", "All files (*)"]
    onAccepted: root.applyLocalFile(IconSearch.fileUrlToPath(fileDialog.selectedFile))
  }

  Connections {
    target: root.shell && root.shell.appLibrary ? root.shell.appLibrary : null
    function onAppsChanged() { if (root.open && root.mode === "manage") root.reloadApps() }
  }

  Connections {
    target: DesktopEntries.applications
    function onValuesChanged() { if (root.open && root.mode === "manage") root.reloadApps() }
  }

  // ---- Surface -------------------------------------------------------------

  Item {
    id: dismissSurface
    anchors.fill: parent
    z: -1

    MouseArea {
      anchors.fill: parent
      onClicked: root.close()
    }
  }

  Rectangle {
    id: card
    anchors.centerIn: parent
    width: 760
    height: root.mode === "manage" ? 600 : 540
    radius: 18
    color: Util.alpha(Commons.Color.background, 0.97)
    border.color: Util.alpha(Commons.Color.foreground, 0.18)
    border.width: 1

    Item {
      id: keyCatcher
      anchors.fill: parent
      focus: true
      Keys.onEscapePressed: function(event) { root.close(); event.accepted = true }

      Column {
        anchors.fill: parent
        anchors.margins: 18
        spacing: 12

        // Header -------------------------------------------------------------
        Item {
          id: headerRow
          width: parent.width
          height: 50

          Rectangle {
            id: previewTile
            width: 48
            height: 48
            anchors.left: parent.left
            radius: 12
            color: Util.alpha(Commons.Color.foreground, 0.07)
            visible: root.mode === "picker"

            Image {
              id: previewImage
              anchors.centerIn: parent
              width: 40
              height: 40
              source: root.mode === "picker" ? root.previewSource(root.currentAppId) : ""
              sourceSize: Qt.size(80, 80)
              fillMode: Image.PreserveAspectFit
              cache: true

              Text {
        textFormat: Text.PlainText
                anchors.centerIn: parent
                visible: parent.status !== Image.Ready
                text: "◆"
                color: Commons.Color.foreground
                font.pixelSize: 18
              }
            }
          }

          Column {
            anchors.left: parent.left
            anchors.leftMargin: root.mode === "picker" ? previewTile.width + 12 : 0
            anchors.verticalCenter: parent.verticalCenter
            width: parent.width - (root.mode === "picker" ? previewTile.width + 12 : 0) - ((root.mode === "picker" || root.mode === "manage") && (root.fromManage || root.fromDockMenu) ? backButton.width + 12 : 0) - closeButton.width - 12
            spacing: 2

            Text {
        textFormat: Text.PlainText
              width: parent.width
              text: root.mode === "picker" ? root.currentAppName : strings.t("picker.titleManage")
              elide: Text.ElideRight
              color: Commons.Color.foreground
              font.family: Style.font.family
              font.pixelSize: Style.font.title
              font.bold: true
            }
            Text {
        textFormat: Text.PlainText
              width: parent.width
              text: root.mode === "picker"
                ? strings.t("picker.subtitlePicker")
                : strings.t("picker.subtitleManage")
              elide: Text.ElideRight
              color: Qt.darker(Commons.Color.foreground, 1.5)
              font.family: Style.font.family
              font.pixelSize: Style.font.bodySmall
            }
          }

          Rectangle {
            id: backButton
            anchors.verticalCenter: parent.verticalCenter
            width: 108
            height: 34
            radius: 8
            color: backMouse.containsMouse ? Util.alpha(Commons.Color.foreground, 0.10) : "transparent"
            visible: (root.mode === "picker" && (root.fromManage || root.fromDockMenu)) || (root.mode === "manage" && root.fromDockMenu)
            anchors.right: closeButton.left
            anchors.rightMargin: 12

            Text {
        textFormat: Text.PlainText
              anchors.centerIn: parent
              text: {
                var arrow = strings.isRightToLeft() ? "›" : "‹"
                return root.fromManage ? strings.t("picker.backAllApps").arg(arrow) : strings.t("picker.backDockMenu").arg(arrow)
              }
              color: Commons.Color.foreground
              font.family: Style.font.family
              font.pixelSize: Style.font.bodySmall
            }
            MouseArea {
              id: backMouse
              anchors.fill: parent
              hoverEnabled: true
              onClicked: {
                if (root.fromManage) {
                  root.mode = "manage"
                  root.statusText = ""
                  Qt.callLater(function() { appsField.focusInput() })
                } else {
                  root.backRequested()
                }
              }
            }
          }

          Rectangle {
            id: closeButton
            anchors.verticalCenter: parent.verticalCenter
            anchors.right: parent.right
            width: 36
            height: 36
            radius: 10
            color: closeMouse.containsMouse ? Util.alpha(Commons.Color.foreground, 0.10) : "transparent"

            Text {
        textFormat: Text.PlainText
              anchors.centerIn: parent
              text: "✕"
              color: Commons.Color.foreground
              font.family: Style.font.family
              font.pixelSize: 18
            }
            MouseArea {
              id: closeMouse
              anchors.fill: parent
              hoverEnabled: true
              onClicked: root.close()
            }
          }
        }

        // Search row ---------------------------------------------------------
        Rectangle {
          id: searchRow
          width: parent.width
          height: 38
          radius: 10
          color: Util.alpha(Commons.Color.foreground, 0.06)
          border.color: Util.alpha(Commons.Color.foreground, 0.12)
          border.width: 1

          Text {
        textFormat: Text.PlainText
            anchors.left: parent.left
            anchors.leftMargin: 12
            anchors.verticalCenter: parent.verticalCenter
            text: root.mode === "picker" ? "🔍" : "🔎"
            color: Qt.darker(Commons.Color.foreground, 1.4)
            font.pixelSize: 14
          }

          // BoundedTextField keeps the string in QML and reads the clipboard
          // only on an explicit paste; see its header for the Qt/Wayland
          // reason the native TextField is not used here.
          BoundedTextField {
            id: searchField
            guardPath: root.guardPath
            visible: root.mode === "picker"
            anchors.left: parent.left
            anchors.leftMargin: 34
            anchors.right: parent.right
            anchors.rightMargin: 8
            anchors.verticalCenter: parent.verticalCenter
            placeholderText: strings.t("picker.searchPlaceholder")
            color: Commons.Color.foreground
            font.family: Style.font.family
            font.pixelSize: Style.font.body
            onTextChanged: { root.pasteVisible = false; root.statusText = ""; searchTimer.restart() }
            onAccepted: root.searching(String(searchField.text).trim())
            onEscapePressed: root.close()
            onPasteFailed: root.statusText = strings.t("picker.pasteFailed")
          }

          BoundedTextField {
            id: appsField
            guardPath: root.guardPath
            visible: root.mode === "manage"
            anchors.left: parent.left
            anchors.leftMargin: 34
            anchors.right: parent.right
            anchors.rightMargin: 8
            anchors.verticalCenter: parent.verticalCenter
            placeholderText: strings.t("picker.searchAppsPlaceholder")
            color: Commons.Color.foreground
            font.family: Style.font.family
            font.pixelSize: Style.font.body
            onTextChanged: { root.statusText = ""; appsTimer.restart() }
            onAccepted: { appsTimer.stop(); root.reloadApps() }
            onEscapePressed: root.close()
            onPasteFailed: root.statusText = strings.t("picker.pasteFailed")
          }
        }

        // Paste URL row ------------------------------------------------------
        Rectangle {
          width: parent.width
          height: 34
          radius: 10
          color: Util.alpha(Commons.Color.foreground, 0.05)
          visible: root.pasteVisible && root.mode === "picker"

          BoundedTextField {
            id: pasteField
            guardPath: root.guardPath
            anchors.left: parent.left
            anchors.leftMargin: 10
            anchors.right: pasteApply.left
            anchors.rightMargin: 8
            anchors.verticalCenter: parent.verticalCenter
            placeholderText: strings.t("picker.pasteUrlPlaceholder")
            color: Commons.Color.foreground
            font.family: Style.font.family
            font.pixelSize: Style.font.bodySmall
            maximumLength: 2048
            onAccepted: root.applyPastedUrl()
            onEscapePressed: root.pasteVisible = false
            onPasteFailed: root.statusText = strings.t("picker.pasteFailed")
          }

          Rectangle {
            id: pasteApply
            anchors.right: parent.right
            anchors.rightMargin: 6
            anchors.verticalCenter: parent.verticalCenter
            width: 64
            height: 26
            radius: 8
            color: pasteApplyMouse.containsMouse ? Util.alpha(Commons.Color.accent, 0.85) : Util.alpha(Commons.Color.accent, 0.7)
            Text {
        textFormat: Text.PlainText
              anchors.centerIn: parent
              text: strings.t("picker.apply")
              color: Commons.Color.background
              font.family: Style.font.family
              font.pixelSize: Style.font.bodySmall
            }
            MouseArea {
              id: pasteApplyMouse
              anchors.fill: parent
              hoverEnabled: true
              onClicked: root.applyPastedUrl()
            }
          }
        }

        // Content ------------------------------------------------------------
        Rectangle {
          width: parent.width
          height: root.mode === "manage"
            ? 400
            : 314 - (root.pasteVisible ? 58 : 0)
          radius: 12
          clip: true
          color: "transparent"

          GridView {
            id: resultGrid
            visible: root.mode === "picker"
            anchors.fill: parent
            model: root.results
            cellWidth: root.gridCell
            cellHeight: root.gridCell
            clip: true
            boundsBehavior: Flickable.StopAtBounds

            delegate: Rectangle {
              required property var modelData
              width: root.gridCell
              height: root.gridCell
              radius: 12
              color: gridMouse.containsMouse ? Util.alpha(Commons.Color.foreground, 0.10) : "transparent"
              Component.onCompleted: root.requestPreview(modelData.lowResPngUrl)
              onModelDataChanged: root.requestPreview(modelData.lowResPngUrl)

              Column {
                anchors.fill: parent
                anchors.margins: 6
                spacing: 4

                Rectangle {
                  anchors.horizontalCenter: parent.horizontalCenter
                  width: 76
                  height: 76
                  radius: 16
                  color: Util.alpha(Commons.Color.foreground, 0.06)

                  Image {
                    anchors.centerIn: parent
                    width: 68
                    height: 68
                    source: root.previewImageSource(modelData.lowResPngUrl)
                    sourceSize: Qt.size(136, 136)
                    fillMode: Image.PreserveAspectFit
                    cache: true
                    asynchronous: true
                  }
                }

                Text {
        textFormat: Text.PlainText
                  anchors.horizontalCenter: parent.horizontalCenter
                  width: root.gridCell - 12
                  text: modelData.appName || "icon"
                  horizontalAlignment: Text.AlignHCenter
                  elide: Text.ElideRight
                  color: Commons.Color.foreground
                  font.family: Style.font.family
                  font.pixelSize: Style.font.bodySmall
                }
              }

              MouseArea {
                id: gridMouse
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: root.applyResult(modelData)
              }
            }

            Text {
        textFormat: Text.PlainText
              anchors.centerIn: parent
              visible: root.results.length === 0 && root.statusText === ""
              text: strings.t("picker.typeToSearch")
              color: Qt.darker(Commons.Color.foreground, 1.5)
              font.family: Style.font.family
              font.pixelSize: Style.font.body
            }
          }

          ListView {
            id: appList
            visible: root.mode === "manage"
            anchors.fill: parent
            model: root.appRows
            clip: true
            boundsBehavior: Flickable.StopAtBounds
            spacing: 4

            delegate: Rectangle {
              required property var modelData
              required property int index
              width: ListView.view.width
              height: 52
              radius: 10
              color: rowMouse.containsMouse ? Util.alpha(Commons.Color.foreground, 0.08) : (index % 2 === 1 ? Util.alpha(Commons.Color.foreground, 0.03) : "transparent")

              Image {
                id: rowIcon
                anchors.left: parent.left
                anchors.leftMargin: 10
                anchors.verticalCenter: parent.verticalCenter
                width: 36
                height: 36
                source: root.previewSource(modelData.id)
                sourceSize: Qt.size(72, 72)
                fillMode: Image.PreserveAspectFit
                cache: true
                asynchronous: true
              }

              Text {
        textFormat: Text.PlainText
                anchors.left: rowIcon.right
                anchors.leftMargin: 12
                anchors.verticalCenter: parent.verticalCenter
                text: modelData.name
                elide: Text.ElideRight
                color: Commons.Color.foreground
                font.family: Style.font.family
                font.pixelSize: Style.font.body
              }

              Row {
                anchors.right: parent.right
                anchors.rightMargin: 10
                anchors.verticalCenter: parent.verticalCenter
                spacing: 8

                Rectangle {
                  width: 70
                  height: 28
                  radius: 8
                  color: changeMouse.containsMouse ? Util.alpha(Commons.Color.foreground, 0.16) : Util.alpha(Commons.Color.foreground, 0.08)
                  Text {
        textFormat: Text.PlainText
                    anchors.centerIn: parent
                    text: strings.t("picker.change")
                    color: Commons.Color.foreground
                    font.family: Style.font.family
                    font.pixelSize: Style.font.bodySmall
                  }
                  MouseArea {
                    id: changeMouse
                    anchors.fill: parent
                    hoverEnabled: true
                    cursorShape: Qt.PointingHandCursor
                    onClicked: root.openAppPicker(modelData)
                  }
                }

                Rectangle {
                  width: 56
                  height: 28
                  radius: 8
                  color: clearMouse.containsMouse ? Util.alpha(Commons.Color.foreground, 0.16) : Util.alpha(Commons.Color.foreground, 0.08)
                  visible: root.appHasCustomIcon(modelData.id)
                  Text {
        textFormat: Text.PlainText
                    anchors.centerIn: parent
                    text: strings.t("picker.clear")
                    color: Commons.Color.foreground
                    font.family: Style.font.family
                    font.pixelSize: Style.font.bodySmall
                  }
                  MouseArea {
                    id: clearMouse
                    anchors.fill: parent
                    hoverEnabled: true
                    cursorShape: Qt.PointingHandCursor
                    onClicked: root.clearIcon(modelData.id)
                  }
                }
              }

              MouseArea {
                id: rowMouse
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: root.openAppPicker(modelData)
              }
            }

            Text {
        textFormat: Text.PlainText
              anchors.centerIn: parent
              visible: root.appRows.length === 0
              text: String(appsField.text).trim() !== "" ? strings.t("picker.noAppsMatch") : strings.t("picker.noAppsFound")
              color: Qt.darker(Commons.Color.foreground, 1.5)
              font.family: Style.font.family
              font.pixelSize: Style.font.body
            }
          }
        }

        // Bottom actions ------------------------------------------------------
        Row {
          id: bottomRow
          width: parent.width
          height: 38
          spacing: 8
          visible: root.mode === "picker"

          ActionButton {
            text: strings.t("picker.useOwnImage")
            width: 168
            onClicked: fileDialog.open()
          }
          ActionButton {
            text: strings.t("picker.pasteImageUrl")
            width: 138
            onClicked: {
              root.pasteVisible = !root.pasteVisible
              if (root.pasteVisible) Qt.callLater(function() { pasteField.focusInput() })
            }
          }
          ActionButton {
            text: strings.t("picker.clearCustomIcon")
            width: 150
            enabled: root.appHasCustomIcon(root.currentAppId)
            dimmed: !root.appHasCustomIcon(root.currentAppId)
            onClicked: root.clearIcon(root.currentAppId)
          }

          Item { width: 1; height: 1 }

          ActionButton {
            text: strings.t("picker.done")
            width: 72
            accent: true
            onClicked: root.close()
          }
        }

        // Status --------------------------------------------------------------
        Row {
          id: statusRow
          width: parent.width
          height: 16

          Text {
        textFormat: Text.PlainText
            width: parent.width
            text: root.statusText
            elide: Text.ElideRight
            color: Qt.darker(Commons.Color.foreground, 1.5)
            font.family: Style.font.family
            font.pixelSize: Style.font.bodySmall
          }
        }
      }
    }
  }

  component ActionButton: Rectangle {
    id: buttonSelf
    property string text: ""
    property bool accent: false
    property bool enabled: true
    property bool dimmed: false
    height: 34
    radius: 10
    color: {
      if (!buttonSelf.enabled || buttonSelf.dimmed) return Util.alpha(Commons.Color.foreground, 0.05)
      if (buttonSelf.accent) return buttonMouse.containsMouse ? Util.alpha(Commons.Color.accent, 0.85) : Util.alpha(Commons.Color.accent, 0.7)
      return buttonMouse.containsMouse ? Util.alpha(Commons.Color.foreground, 0.16) : Util.alpha(Commons.Color.foreground, 0.08)
    }
    signal clicked()

    Text {
        textFormat: Text.PlainText
      anchors.centerIn: parent
      text: buttonSelf.text
      color: buttonSelf.accent ? Commons.Color.background : Commons.Color.foreground
      font.family: Style.font.family
      font.pixelSize: Style.font.bodySmall
    }

    MouseArea {
      id: buttonMouse
      anchors.fill: parent
      hoverEnabled: true
      cursorShape: buttonSelf.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor
      onClicked: if (buttonSelf.enabled) buttonSelf.clicked()
    }
  }
}
