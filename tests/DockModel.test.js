const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const vm = require("node:vm")

function loadQmlJs(path) {
  const source = fs.readFileSync(path, "utf8").replace(/^\.pragma library\s*/, "")
  const context = { module: { exports: {} }, console }
  // Provide a minimal Qt mock so Qt.include works under Node.js.
  context.Qt = {
    include: (includePath) => {
      const incSource = fs.readFileSync(includePath, "utf8").replace(/^\.pragma library\s*/, "")
      vm.runInNewContext(incSource, context, { filename: includePath })
    }
  }
  vm.runInNewContext(source, context, { filename: path })
  return context.module.exports
}

const model = loadQmlJs("DockModel.js")

test("parses and normalizes pinned ids", () => {
  assert.deepEqual(Array.from(model.parsePinned('{"pinned":["code.desktop","code","ghostty"]}')), ["code", "ghostty"])
})

test("merges app-library and desktop entries for installed apps without windows", () => {
  const merged = model.mergeAppEntries(
    [{ entry: { id: "running.desktop", name: "Running", icon: "running-icon" } }],
    [
      { id: "running.desktop", name: "Duplicate", icon: "duplicate-icon" },
      { id: "idle.desktop", name: "Idle App", icon: "idle-icon" },
    ],
  )

  assert.deepEqual(JSON.parse(JSON.stringify(merged)), [
    { id: "running", name: "Running", icon: "running-icon" },
    { id: "idle", name: "Idle App", icon: "idle-icon" },
  ])
})

test("merged app entries preserve searchable names and ids", () => {
  const merged = model.mergeAppEntries([], [
    { desktopId: "org.example.Writer.desktop", displayName: "Writer" },
    { id: "terminal", name: "Terminal", iconName: "kitty" },
  ])

  assert.equal(merged[0].id, "org.example.Writer")
  assert.equal(merged[0].name, "Writer")
  assert.equal(merged[1].id, "terminal")
  assert.equal(merged[1].icon, "kitty")
})

test("round trips pins", () => {
  assert.deepEqual(Array.from(model.parsePinned(model.serializePinned(["code", "ghostty"]))), ["code", "ghostty"])
})

test("serializePinned persists the full order alongside pins", () => {
  const content = model.serializePinned(["spotify"], ["firefox", "terminal", "vscode", "spotify", "files"])
  const parsed = JSON.parse(content)
  assert.deepEqual(Array.from(parsed.pinned), ["spotify"])
  assert.deepEqual(Array.from(parsed.order), ["firefox", "terminal", "vscode", "spotify", "files"])
  assert.equal(parsed.version, 1)
})

test("parseOrder reads the order field and falls back safely", () => {
  const content = model.serializePinned(["a"], ["x", "a", "y"])
  assert.deepEqual(Array.from(model.parseOrder(content, [])), ["x", "a", "y"])
  assert.deepEqual(Array.from(model.parseOrder('{"pinned":["a"]}', ["old"])), ["old"])
  assert.deepEqual(Array.from(model.parseOrder("not json", ["old"])), ["old"])
  assert.deepEqual(Array.from(model.parseOrder("", ["old"])), ["old"])
  assert.deepEqual(Array.from(model.parseOrder('{"order":["a","a","b.desktop"]}', [])), ["a", "b"])
})

test("restored order is a preference, not an authority", () => {
  const restored = model.reconcileDockOrder(["a", "b", "c", "d"], ["a", "c", "d"], ["a", "c", "d"])
  assert.deepEqual(Array.from(restored), ["a", "c", "d"])
  const afterLaunch = model.reconcileDockOrder(restored, ["a", "c", "d"], ["a", "b", "c", "d"])
  assert.deepEqual(Array.from(afterLaunch), ["a", "c", "d", "b"])
})

test("acceptance: pin keeps position, survives restart, unpin removes", () => {
  let dockOrder = model.reconcileDockOrder([], [], ["firefox", "terminal", "vscode", "spotify", "files"])
  const persisted = model.serializePinned(["spotify"], dockOrder)
  let pinned = model.parsePinned(persisted, [])
  let restored = model.parseOrder(persisted, [])
  assert.deepEqual(Array.from(pinned), ["spotify"])

  // Pin does not reorder: membership changes, order does not.
  const before = dockOrder.join("|")
  dockOrder = model.reconcileDockOrder(dockOrder, pinned, ["firefox", "terminal", "vscode", "spotify", "files"])
  assert.equal(dockOrder.join("|"), before)

  // Spotify closes; restart with only some apps running: it stays mid-dock.
  dockOrder = model.reconcileDockOrder(restored, pinned, ["firefox", "terminal", "vscode"])
  assert.deepEqual(Array.from(dockOrder), ["firefox", "terminal", "vscode", "spotify"])

  // Unpin, close, restart: Spotify gone; relaunch appends at the end.
  pinned = model.removePinned(pinned, "spotify")
  dockOrder = model.reconcileDockOrder(dockOrder, pinned, ["firefox", "terminal", "vscode"])
  assert.equal(dockOrder.indexOf("spotify"), -1)
  dockOrder = model.reconcileDockOrder(dockOrder, pinned, ["firefox", "terminal", "vscode", "spotify"])
  assert.deepEqual(Array.from(dockOrder), ["firefox", "terminal", "vscode", "spotify"])
})

test("toggles and reorders pins", () => {
  assert.deepEqual(Array.from(model.togglePinned(["a"], "b")), ["a", "b"])
  assert.deepEqual(Array.from(model.togglePinned(["a", "b"], "a")), ["b"])
  assert.deepEqual(Array.from(model.reorderPinned(["a", "b", "c"], 0, 2)), ["b", "c", "a"])
})

test("builds pinned and running items with Downloads and Trash after a separator", () => {
  const items = model.buildDockItems(["a"], [{ id: "a", name: "A" }, { id: "b", name: "B" }], ["a", "b"])
  assert.equal(items[0].running, true)
  assert.equal(items[0].pinned, true)
  assert.equal(items[1].id, "b")
  assert.equal(items[1].pinned, false)
  assert.equal(items[1].running, true)
  assert.deepEqual(Array.from(items.map(item => item.id)), ["a", "b", "__separator__", "downloads", "trash"])
  assert.equal(items[2].separator, true)
  assert.equal(items[3].icon, "folder-download")
  assert.equal(items[3].special, true)
  assert.equal(items[3].pinned, false)
  assert.equal(items[4].icon, "user-trash")
  assert.equal(items[4].running, false)
})

test("special section stays after apps and honors showDownloads/showTrash", () => {
  const full = model.appendSpecialItems(model.buildFlow(["a", "downloads", "b"], ["x"], "b", 1), { trashFull: false })
  assert.deepEqual(Array.from(full.map(item => item.id)), ["a", "__phantom__", "x", "__separator__", "downloads", "trash"])
  assert.equal(full[3].separator, true)
  assert.equal(full[4].icon, "folder-download")
  assert.equal(full[5].icon, "user-trash")

  const fullTrash = model.buildDockItems(["pin"], [], ["run"], { showDownloads: true, showTrash: true, trashFull: true })
  assert.deepEqual(Array.from(fullTrash.map(item => item.id)), ["pin", "run", "__separator__", "downloads", "trash"])
  assert.equal(fullTrash[fullTrash.length - 1].icon, "user-trash-full")

  const trashOnly = model.buildDockItems(["a"], [], ["b"], { showDownloads: false, showTrash: true, trashFull: true })
  assert.deepEqual(Array.from(trashOnly.map(item => item.id)), ["a", "b", "__separator__", "trash"])
  assert.equal(trashOnly[3].icon, "user-trash-full")

  const downloadsOnly = model.appendSpecialItems([{ id: "a" }], { showDownloads: true, showTrash: false })
  assert.deepEqual(Array.from(downloadsOnly.map(item => item.id)), ["a", "__separator__", "downloads"])

  const appsOnly = model.buildDockItems(["downloads", "a"], [], ["trash", "b"], { showDownloads: false, showTrash: false })
  assert.deepEqual(Array.from(appsOnly.map(item => item.id)), ["a", "b"])
  assert.equal(appsOnly.some(item => item.separator), false)
})

test("special ids are stripped from the reorderable dock", () => {
  assert.equal(model.isSpecialId("downloads"), true)
  assert.equal(model.isSpecialId("trash.desktop"), true)
  assert.equal(model.isSpecialId("__separator__"), true)
  assert.equal(model.isSpecialId("firefox"), false)
  assert.deepEqual(Array.from(model.stripSpecialIds(["firefox", "downloads", "trash", "__separator__", "files"])), ["firefox", "files"])
})

test("separator keeps its own width and does not magnify", () => {
  const opts = model.LAYOUT_OPTS
  const flow = model.appendSpecialItems([{ id: "a" }, { id: "b" }], { showDownloads: true, showTrash: true })
  const rest = model.computeLayout(flow, -1, opts)
  const separatorX = opts.slotWidth * 2 + opts.spacing * 2
  assert.equal(rest.placements.__separator__.x, separatorX)
  assert.equal(rest.placements.downloads.x, separatorX + opts.separatorWidth + opts.spacing)
  assert.equal(rest.placements.trash.x, rest.placements.downloads.x + opts.slotWidth + opts.spacing)
  assert.ok(rest.placements.trash.x > rest.placements.b.x, "specials sit after the apps")

  const center = rest.placements.__separator__.x + opts.separatorWidth / 2
  const mag = model.computeLayout(flow, center, opts)
  assert.equal(mag.placements.__separator__.scale, 1)
  assert.equal(mag.placements.__separator__.lift, 0)
  assert.equal(mag.placements.a.scale >= 1, true)
})

test("write guard ignores matching content", () => {
  model.resetWrittenGuard()
  model.markWritten("hello")
  assert.equal(model.shouldReprocess("hello"), false)
  assert.equal(model.shouldReprocess("world"), true)
})

test("inserts and removes pins", () => {
  assert.deepEqual(Array.from(model.insertPinned(["a", "c"], "b", 1)), ["a", "b", "c"])
  assert.deepEqual(Array.from(model.insertPinned(["a"], "x", 5)), ["a", "x"])
  assert.deepEqual(Array.from(model.insertPinned(["a", "b"], "b", 0)), ["a", "b"])
  assert.deepEqual(Array.from(model.removePinned(["a", "b", "c"], "b")), ["a", "c"])
  assert.deepEqual(Array.from(model.removePinned(["a"], "z")), ["a"])
})

test("buildFlow inserts phantom among pinned and appends running unpinned", () => {
  assert.deepEqual(Array.from(model.buildFlow(["a", "b", "c"], ["x", "y"], "", -1).map(i => i.id)), ["a", "b", "c", "x", "y"])
  assert.deepEqual(Array.from(model.buildFlow(["a", "b", "c"], [], "", 1).map(i => i.id)), ["a", "__phantom__", "b", "c"])
  assert.deepEqual(Array.from(model.buildFlow(["a", "b", "c"], [], "", 0).map(i => i.id)), ["__phantom__", "a", "b", "c"])
  assert.deepEqual(Array.from(model.buildFlow(["a", "b", "c"], [], "", 3).map(i => i.id)), ["a", "b", "c", "__phantom__"])
  assert.equal(model.buildFlow(["a", "b", "c"], [], "", 1).filter(i => i.phantom).length, 1)
})

test("buildFlow excludes the floating item", () => {
  assert.deepEqual(Array.from(model.buildFlow(["a", "b", "c"], ["x"], "b", 1).map(i => i.id)), ["a", "__phantom__", "c", "x"])
  assert.deepEqual(Array.from(model.buildFlow(["a"], ["x", "y"], "y", -1).map(i => i.id)), ["a", "x"])
})

test("buildFlow phantom tracks the full flow including running apps", () => {
  assert.deepEqual(Array.from(model.buildFlow(["a"], ["x", "y"], "y", 1).map(i => i.id)), ["a", "__phantom__", "x"])
  assert.deepEqual(Array.from(model.buildFlow(["a"], ["x", "y"], "y", 2).map(i => i.id)), ["a", "x", "__phantom__"])
  assert.deepEqual(Array.from(model.buildFlow(["a"], ["x", "y"], "x", 0).map(i => i.id)), ["__phantom__", "a", "y"])
  assert.deepEqual(Array.from(model.buildFlow(["a"], ["x", "y"], "y", 9).map(i => i.id)), ["a", "x", "__phantom__"])
})

test("pinnedIndexForInsertion maps a full-flow index into the pinned cluster", () => {
  const pinned = ["a", "b"]
  const running = ["x", "y"]
  assert.deepEqual(Array.from(model.buildDockOrder(pinned, running, [])), ["a", "b", "x", "y"])
  assert.deepEqual(Array.from(model.buildDockOrder(pinned, running, ["a", "x", "b", "y"])), ["a", "b", "x", "y"])
})

test("buildDockOrder preserves the previous relative order of running apps", () => {
  assert.deepEqual(Array.from(model.buildDockOrder(["a"], ["x", "y"], ["a", "y", "x"])), ["a", "y", "x"])
  assert.deepEqual(Array.from(model.buildDockOrder(["a"], ["x", "y", "z"], ["a", "y", "x"])), ["a", "y", "x", "z"])
})

test("reconcileDockOrder keeps session slots and appends new apps", () => {
  assert.deepEqual(Array.from(model.reconcileDockOrder(["a", "x", "y"], ["a"], ["a", "x", "y"])), ["a", "x", "y"])
  assert.deepEqual(Array.from(model.reconcileDockOrder(["a", "x"], ["a"], ["a", "x", "y"])), ["a", "x", "y"])
  assert.deepEqual(Array.from(model.reconcileDockOrder(["a", "x", "y"], ["a"], ["a", "x"])), ["a", "x"])
  assert.deepEqual(Array.from(model.reconcileDockOrder(["x"], ["a", "b"], ["x"])), ["x", "a", "b"])
})

test("moveInOrder reorders any app without touching the pinned list", () => {
  assert.deepEqual(Array.from(model.moveInOrder(["a", "x", "y"], "x", 0)), ["x", "a", "y"])
  assert.deepEqual(Array.from(model.moveInOrder(["a", "x", "y"], "y", 1)), ["a", "y", "x"])
  assert.deepEqual(Array.from(model.moveInOrder(["a", "x"], "z", 2)), ["a", "x", "z"])
  assert.deepEqual(Array.from(model.moveInOrder(["a", "x", "y"], "a", 0)), ["a", "x", "y"])
})

test("orderPinned keeps only pinned members in order", () => {
  assert.deepEqual(Array.from(model.orderPinned(["b", "x", "a"], ["a", "b"])), ["b", "a"])
  assert.deepEqual(Array.from(model.orderPinned(["x", "y"], ["a"])), ["a"].filter(i => ["x", "y"].includes(i)))
  assert.deepEqual(Array.from(model.orderPinned(["x", "a", "y"], ["a"])), ["a"])
})

test("computeLayout rests evenly with no cursor and grows with magnification", () => {
  const opts = model.LAYOUT_OPTS
  const rest = model.computeLayout([{ id: "a" }, { id: "b" }, { id: "c" }], -1, opts)
  assert.equal(rest.totalWidth, opts.slotWidth * 3 + opts.spacing * 2 + 2 * opts.sidePadding)
  assert.deepEqual({ ...rest.placements.a }, { x: 0, scale: 1, lift: 0, phantom: false })
  assert.equal(rest.placements.b.x, opts.slotWidth + opts.spacing)
  assert.equal(rest.placements.c.x, 2 * (opts.slotWidth + opts.spacing))

  const center = rest.placements.b.x + opts.slotWidth / 2
  const mag = model.computeLayout([{ id: "a" }, { id: "b" }, { id: "c" }], center, opts)
  assert.ok(mag.placements.b.scale > 1, "hovered icon magnifies")
  assert.ok(mag.placements.a.scale < mag.placements.b.scale, "neighbors are smaller than hovered icon")
  assert.ok(mag.totalWidth > rest.totalWidth, "dock grows as the cursor approaches")
  assert.ok(mag.placements.b.lift > 0, "magnified icon lifts")
})

test("computeLayout keeps icons from overlapping under magnification", () => {
  const opts = model.LAYOUT_OPTS
  const flow = [{ id: "a" }, { id: "b" }, { id: "c" }]
  const center = opts.slotWidth + opts.slotWidth / 2
  const result = model.computeLayout(flow, center, opts)
  for (const id of ["a", "b", "c"]) {
    const p = result.placements[id]
    const painted = opts.iconSize * p.scale
    const left = p.x + (opts.slotWidth * p.scale - painted) / 2
    assert.ok(left + painted <= p.x + opts.slotWidth * p.scale, `icon ${id} fits in its slot`)
  }
})

test("single magnified icon is centered in the dock", () => {
  const opts = model.LAYOUT_OPTS
  // Cursor directly over the one slot: full magnification, no neighbors.
  const result = model.computeLayout([{ id: "a" }], opts.slotWidth / 2, opts)
  const p = result.placements.a
  // Icon center = wrapper center = slot center; flowWidth = scaled slot width.
  assert.ok(Math.abs(p.x + (opts.slotWidth * p.scale) / 2 - result.flowWidth / 2) < 0.01)
  assert.ok(Math.abs(p.x + (opts.slotWidth * p.scale) / 2 - result.flowWidth / 2) === 0
    ? true : result.flowWidth > 0)
  assert.equal(result.totalWidth, p.x + opts.slotWidth * p.scale + 2 * opts.sidePadding)
})

test("multi-item flowWidth equals the content span", () => {
  const opts = model.LAYOUT_OPTS
  const rest = model.computeLayout([{ id: "a" }, { id: "b" }], -1, opts)
  assert.equal(rest.flowWidth, opts.slotWidth + opts.spacing + opts.slotWidth)
})

test("insertionIndexFor picks the nearest slot", () => {
  const opts = model.LAYOUT_OPTS
  const flow = [{ id: "a" }, { id: "b" }, { id: "c" }]
  assert.equal(model.insertionIndexFor(0, flow, opts), 0)
  assert.equal(model.insertionIndexFor(50, flow, opts), 1)
  assert.equal(model.insertionIndexFor(100, flow, opts), 1)
  assert.equal(model.insertionIndexFor(9999, flow, opts), 3)
})

test("settings parse and serialize autoHide", () => {
  assert.equal(model.parseSettings('{"autoHide":true}', { autoHide: false }).autoHide, true)
  assert.equal(model.parseSettings('{"autoHide":false}', { autoHide: true }).autoHide, false)
  assert.equal(model.parseSettings('', { autoHide: true }).autoHide, true)
  assert.equal(model.parseSettings('not json', { autoHide: false }).autoHide, false)
  assert.equal(model.parseSettings('{}', { autoHide: true }).autoHide, true)
  const s = model.serializeSettings({ autoHide: false })
  const parsed = JSON.parse(s)
  assert.equal(parsed.autoHide, false)
  assert.equal(parsed.version, 1)
  assert.equal(model.parseSettings(s, { autoHide: true }).autoHide, false)
  assert.equal(model.serializeSettings({ autoHide: true }).includes('"autoHide": true'), true)
})

test("settings parse and serialize dockSide", () => {
  assert.equal(model.parseSettings('{"dockSide":"left"}', {}).dockSide, "left")
  assert.equal(model.parseSettings('{"dockSide":"right"}', {}).dockSide, "right")
  assert.equal(model.parseSettings('{"dockSide":"top"}', {}).dockSide, "bottom")
  assert.equal(model.parseSettings('{"dockSide":"LEFT"}', {}).dockSide, "left")
  assert.equal(model.parseSettings('', {}).dockSide, "bottom")
  assert.equal(model.parseSettings('not json', { dockSide: "left" }).dockSide, "left")
  const s = model.serializeSettings({ autoHide: true, dockSide: "right" })
  const parsed = JSON.parse(s)
  assert.equal(parsed.dockSide, "right")
  assert.equal(model.parseSettings(s, {}).autoHide, true)
  assert.equal(model.parseSettings(s, {}).dockSide, "right")
  assert.equal(model.serializeSettings({ autoHide: true }).includes('"dockSide": "bottom"'), true)
  assert.equal(model.serializeSettings({ autoHide: true, dockSide: "weird" }).includes('"dockSide": "bottom"'), true)
})

test("settings default showDownloads and showTrash to true", () => {
  const defaults = model.parseSettings("{}", {})
  assert.equal(defaults.showDownloads, true)
  assert.equal(defaults.showTrash, true)
  assert.equal(model.parseSettings("", { autoHide: true }).showDownloads, true)
  assert.equal(model.parseSettings('{"showDownloads":false,"showTrash":false}', {}).showDownloads, false)
  assert.equal(model.parseSettings('{"showDownloads":false,"showTrash":false}', {}).showTrash, false)
  assert.equal(model.parseSettings('{"showDownloads":"true","showTrash":"false"}', {}).showDownloads, true)
  assert.equal(model.parseSettings('{"showDownloads":"true","showTrash":"false"}', {}).showTrash, false)
  const raw = model.serializeSettings({ autoHide: true, dockSide: "left", showDownloads: false, showTrash: true })
  const parsed = JSON.parse(raw)
  assert.equal(parsed.showDownloads, false)
  assert.equal(parsed.showTrash, true)
  assert.equal(parsed.dockSide, "left")
  assert.equal(model.parseSettings(raw, { showDownloads: true, showTrash: false }).showDownloads, false)
  assert.equal(model.parseSettings(raw, { showDownloads: true, showTrash: false }).showTrash, true)
  assert.equal(model.serializeSettings({ autoHide: true }).includes('"showDownloads": true'), true)
  assert.equal(model.serializeSettings({ autoHide: true }).includes('"showTrash": true'), true)
  // Existing files without the keys stay on.
  assert.equal(model.parseSettings('{"autoHide":false,"dockSide":"right"}', {}).showDownloads, true)
  assert.equal(model.parseSettings('{"autoHide":false,"dockSide":"right"}', {}).showTrash, true)
  assert.equal(model.parseSettings('{"autoHide":false,"dockSide":"right"}', {}).autoHide, false)
})

test("settings write guard ignores matching content", () => {
  model.resetSettingsGuard()
  model.markSettingsWritten('{"autoHide":true}\n')
  assert.equal(model.shouldReprocessSettings('{"autoHide":true}\n'), false)
  assert.equal(model.shouldReprocessSettings('{"autoHide":false}\n'), true)
})

test("auto-hide state machine: shouldHideDock and shouldScheduleHide require ready, engaged, suppressed", () => {
  const base = { autoHide: true, enabled: true, dockReady: true, autoHidden: false, dockEngaged: false, hideSuppressed: false, dockHovered: false, edgeHovered: false }
  assert.equal(model.shouldHideDock(base), true)
  assert.equal(model.shouldScheduleHide(base), true)

  // Disabled variants
  assert.equal(model.shouldHideDock({ ...base, autoHide: false }), false)
  assert.equal(model.shouldHideDock({ ...base, enabled: false }), false)
  assert.equal(model.shouldHideDock({ ...base, dockReady: false }), false)
  assert.equal(model.shouldHideDock({ ...base, autoHidden: true }), false)
  assert.equal(model.shouldHideDock({ ...base, dockEngaged: true }), false)
  assert.equal(model.shouldHideDock({ ...base, dockHovered: true }), false)
  assert.equal(model.shouldHideDock({ ...base, edgeHovered: true }), false)
  assert.equal(model.shouldHideDock({ ...base, hideSuppressed: true }), false)

  assert.equal(model.shouldScheduleHide({ ...base, dockReady: false }), false)
  assert.equal(model.shouldScheduleHide({ ...base, hideSuppressed: true }), false)
  assert.equal(model.shouldScheduleHide({ ...base, dockEngaged: true }), false)
})

test("auto-hide shouldRevealDock only when hidden and edge hovered", () => {
  const hiddenAtEdge = { autoHide: true, enabled: true, autoHidden: true, edgeHovered: true }
  assert.equal(model.shouldRevealDock(hiddenAtEdge), true)
  assert.equal(model.shouldRevealDock({ ...hiddenAtEdge, edgeHovered: false }), false)
  assert.equal(model.shouldRevealDock({ ...hiddenAtEdge, autoHidden: false }), false)
  assert.equal(model.shouldRevealDock({ ...hiddenAtEdge, autoHide: false }), false)
  assert.equal(model.shouldRevealDock({ ...hiddenAtEdge, enabled: false }), false)
})

test("auto-hide matrix: menu/picker/preview/floating/altTab suppress hide", () => {
  const idle = { autoHide: true, enabled: true, dockReady: true, autoHidden: false, dockEngaged: false, hideSuppressed: false }
  assert.equal(model.shouldHideDock(idle), true)
  assert.equal(model.shouldHideDock({ ...idle, hideSuppressed: true }), false)
  // hideSuppressed covers menu/picker/preview/floating/altTab
  assert.equal(model.shouldHideDock({ ...idle, dockEngaged: true }), false)
  assert.equal(model.shouldRevealDock({ autoHide: true, enabled: true, autoHidden: true, edgeHovered: true }), true)
  assert.equal(model.shouldRevealDock({ autoHide: true, enabled: true, autoHidden: true, edgeHovered: false }), false)
})

test("auto-hide hide→reveal→hide cycle is deterministic", () => {
  // Start visible, idle → hide
  let s = { autoHide: true, enabled: true, dockReady: true, autoHidden: false, dockEngaged: false, hideSuppressed: false, edgeHovered: false, dockHovered: false }
  assert.equal(model.shouldHideDock(s), true)
  s.autoHidden = true
  // Hidden, edge not hovered → no reveal
  assert.equal(model.shouldRevealDock(s), false)
  // Edge hovered → reveal
  s.edgeHovered = true
  s.dockEngaged = true
  assert.equal(model.shouldRevealDock(s), true)
  s.autoHidden = false
  s.edgeHovered = false
  s.dockEngaged = false
  // Back to idle → should hide again
  assert.equal(model.shouldHideDock(s), true)
  // Repeat without stuck state
  s.autoHidden = true
  s.edgeHovered = true
  s.dockEngaged = true
  assert.equal(model.shouldRevealDock(s), true)
})

// ---- App-switcher bind takeover -----------------------------------------

function bind(modmask, key, description, extra) {
  return {
    modmask,
    key,
    description,
    dispatcher: "__lua",
    submap: "",
    mouse: false,
    release: false,
    catch_all: false,
    ...(extra || {}),
  }
}

function stockAltTabBinds() {
  return [
    bind(8, "TAB", "Focus on next window"),
    bind(8, "TAB", "Reveal active window on top"),
    bind(9, "TAB", "Focus on previous window"),
    bind(9, "TAB", "Reveal active window on top"),
  ]
}

function plannedActions(plan) {
  return Array.from(plan).map((entry) => (entry && entry.action ? entry.action : entry))
}

function plannedKeys(plan) {
  return plannedActions(plan).map((action) => action.keys)
}

// Apply the eval's effect to a snapshot: only planned combos are unbound and
// rebound. Used to model each startup retry without a compositor.
function applyAltTabPlan(binds, plan) {
  let next = binds.slice()
  for (const entry of plan) {
    const action = entry && entry.action ? entry.action : entry
    if (!entry || entry.unbind !== false) {
      next = next.filter((existing) => !(
        Number(existing.modmask) === action.modmask
        && String(existing.key || "").toUpperCase() === action.key
      ))
    }
    next.push(bind(action.modmask, action.key, action.description))
  }
  return next
}

test("alt-tab takeover replaces Omarchy's stock tiling binds", () => {
  const plan = model.altTabTakeoverPlan(stockAltTabBinds())
  assert.deepEqual(plannedKeys(plan), [
    "ALT + TAB",
    "ALT + SHIFT + TAB",
    "ALT + GRAVE",
    "ALT + SHIFT + GRAVE",
  ])
  const lua = model.altTabBindLua(plan)
  assert.equal(lua.includes('hl.unbind("ALT + TAB")'), true)
  assert.equal(lua.includes('o.bind("ALT + GRAVE", "App switcher next", "omarchy-shell -q macos.dock altTabNext")'), true)
})

test("free combos are claimed by the app switcher", () => {
  const plan = model.altTabTakeoverPlan([])
  assert.deepEqual(plannedKeys(plan), [
    "ALT + TAB",
    "ALT + SHIFT + TAB",
    "ALT + GRAVE",
    "ALT + SHIFT + GRAVE",
  ])
  // A combo that was free in the snapshot is bound but never unbound, so a
  // bind that appeared after the query cannot be removed by this eval.
  assert.equal(model.altTabBindLua(plan).includes("hl.unbind"), false)
})

test("the plugin's own binds can be re-applied idempotently", () => {
  const binds = [
    bind(8, "TAB", "App switcher next"),
    bind(9, "TAB", "App switcher prev"),
    bind(8, "GRAVE", "App switcher next"),
    bind(9, "GRAVE", "App switcher prev"),
  ]
  assert.equal(model.altTabTakeoverPlan(binds).length, 4)
})

test("a user-defined grave bind keeps its action across every startup retry", () => {
  const userBind = bind(8, "GRAVE", "My launcher", { arg: "42" })
  let binds = [userBind, ...stockAltTabBinds()]
  // Component.onCompleted plus the eight retry attempts.
  for (let attempt = 0; attempt <= 8; attempt++) {
    const plan = model.altTabTakeoverPlan(binds)
    assert.equal(plannedKeys(plan).includes("ALT + GRAVE"), false)
    const lua = model.altTabBindLua(plan)
    assert.equal(lua.includes('"ALT + GRAVE"'), false)
    binds = applyAltTabPlan(binds, plan)
  }
  const survivor = binds.find((entry) => entry.description === "My launcher")
  assert.deepEqual(survivor, userBind)
})

test("a user bind that lands after the first eval is left alone by the retry", () => {
  // The first eval claimed all four combos. The config file then adds a user
  // bind on ALT+GRAVE; the next retry must not unbind the combo to clean up
  // its own bind, because that would take the user's action with it.
  let binds = [
    bind(8, "TAB", "App switcher next"),
    bind(9, "TAB", "App switcher prev"),
    bind(8, "GRAVE", "App switcher next"),
    bind(9, "GRAVE", "App switcher prev"),
  ]
  const userBind = bind(8, "GRAVE", "My launcher", { arg: "42" })
  binds.push(userBind)
  const plan = model.altTabTakeoverPlan(binds)
  assert.deepEqual(plannedKeys(plan), ["ALT + TAB", "ALT + SHIFT + TAB", "ALT + SHIFT + GRAVE"])
  assert.equal(model.altTabBindLua(plan).includes('"ALT + GRAVE"'), false)
  binds = applyAltTabPlan(binds, plan)
  assert.deepEqual(binds.find((entry) => entry.description === "My launcher"), userBind)
})

test("a user-defined alt-tab bind is preserved while the other direction still takes over", () => {
  const userBind = bind(8, "TAB", "My switcher")
  const binds = [userBind, ...stockAltTabBinds()]
  const plan = model.altTabTakeoverPlan(binds)
  assert.deepEqual(plannedKeys(plan), [
    "ALT + SHIFT + TAB",
    "ALT + GRAVE",
    "ALT + SHIFT + GRAVE",
  ])
  const lua = model.altTabBindLua(plan)
  assert.equal(lua.includes('hl.unbind("ALT + TAB")'), false)
  const survivor = applyAltTabPlan(binds, plan).find((entry) => entry.description === "My switcher")
  assert.deepEqual(survivor, userBind)
})

test("release, submap, mouse and non-Lua binds on a combo are user-owned", () => {
  assert.equal(
    plannedKeys(model.altTabTakeoverPlan([bind(8, "GRAVE", "App switcher next", { release: true })])).includes("ALT + GRAVE"),
    false,
  )
  assert.equal(
    plannedKeys(model.altTabTakeoverPlan([bind(8, "GRAVE", "App switcher next", { submap: "resize" })])).includes("ALT + GRAVE"),
    false,
  )
  assert.equal(
    plannedKeys(model.altTabTakeoverPlan([bind(8, "TAB", "Focus on next window", { dispatcher: "exec" })])).includes("ALT + TAB"),
    false,
  )
  assert.equal(
    plannedKeys(model.altTabTakeoverPlan([bind(8, "TAB", "", { mouse: true })])).includes("ALT + TAB"),
    false,
  )
  assert.equal(
    plannedKeys(model.altTabTakeoverPlan([bind(8, "GRAVE", "App switcher next", { catch_all: true })])).includes("ALT + GRAVE"),
    false,
  )
})

test("a partial or duplicated stock bind set is user-owned", () => {
  const partial = [bind(8, "TAB", "Focus on next window")]
  assert.equal(plannedKeys(model.altTabTakeoverPlan(partial)).includes("ALT + TAB"), false)
  const duplicate = [
    bind(8, "TAB", "Focus on next window"),
    bind(8, "TAB", "Focus on next window"),
    bind(8, "TAB", "Reveal active window on top"),
  ]
  assert.equal(plannedKeys(model.altTabTakeoverPlan(duplicate)).includes("ALT + TAB"), false)
})

test("a complete stock set plus the plugin's own bind is still replaceable", () => {
  const binds = stockAltTabBinds().filter((entry) => entry.modmask === 8)
  binds.push(bind(8, "TAB", "App switcher next"))
  assert.equal(plannedKeys(model.altTabTakeoverPlan(binds)).includes("ALT + TAB"), true)
})

test("an unreadable bind list disables the takeover instead of guessing", () => {
  assert.deepEqual(Array.from(model.altTabTakeoverPlan("")), [])
  assert.deepEqual(Array.from(model.altTabTakeoverPlan("not json")), [])
  assert.deepEqual(Array.from(model.altTabTakeoverPlan(null)), [])
  assert.deepEqual(Array.from(model.altTabTakeoverPlan({})), [])
  assert.equal(model.altTabBindLua([]), "")
})

test("parses the live hyprctl JSON string passed by the query process", () => {
  const binds = stockAltTabBinds().concat([bind(8, "GRAVE", "My launcher")])
  const plan = model.altTabTakeoverPlan(JSON.stringify(binds))
  assert.deepEqual(plannedKeys(plan), ["ALT + TAB", "ALT + SHIFT + TAB", "ALT + SHIFT + GRAVE"])
})

test("isWebAppClass gates browser-generated classes", () => {
  assert.equal(model.isWebAppClass("firefox"), false)
  assert.equal(model.isWebAppClass("opencode"), false)
  assert.equal(model.isWebAppClass("vlc"), false)
  assert.equal(model.isWebAppClass("google-chrome"), false)
  assert.equal(model.isWebAppClass("x.com"), true)
  assert.equal(model.isWebAppClass("web.whatsapp.com"), true)
  assert.equal(model.isWebAppClass("chrome-web.whatsapp.com__-Default"), true)
  assert.equal(model.isWebAppClass("chrome-youtube.com__-Default-123"), true)
})

test("issue #19: short web-app Name does not hijack firefox", () => {
  const entries = [
    { id: "firefox", name: "Firefox" },
    { id: "X", name: "X" },
  ]
  assert.equal(model.desktopIdForWindow("firefox", entries), "firefox")
  assert.equal(model.desktopIdForWindow("opencode", entries), "opencode")
  assert.equal(model.desktopIdForWindow("vlc", entries), "vlc")
})

test("issue #19: web-app classes still resolve via Name fallback", () => {
  const entries = [
    { id: "firefox", name: "Firefox" },
    { id: "X", name: "X" },
    { id: "whatsapp", name: "WhatsApp" },
  ]
  assert.equal(model.desktopIdForWindow("x.com", entries), "X")
  assert.equal(
    model.desktopIdForWindow("chrome-web.whatsapp.com__-Default", entries),
    "whatsapp",
  )
})

test("desktopIdForWindow prefers exact id over Name fallback", () => {
  const entries = [
    { id: "X", name: "Firefox" },
    { id: "firefox", name: "Firefox" },
  ]
  assert.equal(model.desktopIdForWindow("firefox", entries), "firefox")
  assert.equal(model.desktopIdForWindow("unknown-app", entries), "unknown-app")
})

test("desktopIdForWindow matches StartupWMClass when desktop id differs", () => {
  const entries = model.mergeAppEntries(
    [],
    [
      { id: "antigravity-ide.desktop", name: "Antigravity IDE", startupClass: "Antigravity IDE", icon: "antigravity-ide" },
      { id: "com.anthropic.Claude.desktop", name: "Claude", startupClass: "com.anthropic.Claude", icon: "claude-desktop" },
    ],
  )
  assert.equal(model.desktopIdForWindow("Antigravity IDE", entries), "antigravity-ide")
  assert.equal(model.desktopIdForWindow("antigravity ide", entries), "antigravity-ide")
  assert.equal(model.desktopIdForWindow("com.anthropic.Claude", entries), "com.anthropic.Claude")
})

test("parses the screen mode, defaulting to every output", () => {
  assert.equal(model.parseSettings("{}", {}).screenMode, "all")
  assert.equal(model.parseSettings("", {}).screenMode, "all")
  assert.equal(model.parseSettings("not json", {}).screenMode, "all")
  assert.equal(model.parseSettings('{"screenMode":"primary"}', {}).screenMode, "primary")
  assert.equal(model.parseSettings('{"screenMode":"DP-1"}', {}).screenMode, "DP-1")
  assert.equal(model.parseSettings('{"screenMode":"  DP-1  "}', {}).screenMode, "DP-1")
  assert.equal(model.parseSettings('{"screenMode":"PRIMARY"}', {}).screenMode, "primary")
  assert.equal(model.parseSettings('{"screenMode":""}', {}).screenMode, "all")
  assert.equal(model.parseSettings('{"screenMode":42}', {}).screenMode, "all")
})

test("serializes the screen mode and round-trips it", () => {
  assert.equal(
    model.serializeSettings({ autoHide: true, screenMode: "primary" }).includes('"screenMode": "primary"'),
    true,
  )
  assert.equal(
    model.serializeSettings({ autoHide: true }).includes('"screenMode": "all"'),
    true,
  )
  const s = model.serializeSettings({ autoHide: false, dockSide: "left", screenMode: "DP-2" })
  assert.equal(model.parseSettings(s, {}).screenMode, "DP-2")
  assert.equal(model.parseSettings(s, {}).dockSide, "left")
  assert.equal(model.parseSettings(s, {}).autoHide, false)
})

test("round-trips every persisted setting together", () => {
  const settings = {
    autoHide: false,
    dockSide: "left",
    screenMode: "DP-2",
    showDownloads: false,
    showTrash: true,
  }
  const parsed = model.parseSettings(model.serializeSettings(settings), {})
  assert.equal(parsed.autoHide, false)
  assert.equal(parsed.dockSide, "left")
  assert.equal(parsed.screenMode, "DP-2")
  assert.equal(parsed.showDownloads, false)
  assert.equal(parsed.showTrash, true)
})

test("resolves the screen mode to output names", () => {
  const screens = [{ name: "eDP-1" }, { name: "DP-1" }]
  assert.deepEqual(Array.from(model.resolveScreenNames(screens, "all")), ["eDP-1", "DP-1"])
  assert.deepEqual(Array.from(model.resolveScreenNames(screens, "")), ["eDP-1", "DP-1"])
  assert.deepEqual(Array.from(model.resolveScreenNames(screens, "primary")), ["eDP-1"])
  assert.deepEqual(Array.from(model.resolveScreenNames(screens, "DP-1")), ["DP-1"])
  assert.deepEqual(Array.from(model.resolveScreenNames(screens, "DP-9")), ["eDP-1"])
  assert.deepEqual(Array.from(model.resolveScreenNames([], "all")), [])
})

test("computes the dock surface position on each output", () => {
  // surfaceFor lives in another VM realm: compare plain JSON, like the other tests.
  const at = (...args) => JSON.parse(JSON.stringify(model.surfaceFor(...args)))
  assert.deepEqual(at("bottom", 1920, 1200, 600, 78, 4, 0), { x: 660, y: 1118 })
  assert.deepEqual(at("right", 1920, 1200, 78, 600, 4, 0), { x: 1838, y: 300 })
  assert.deepEqual(at("left", 1920, 1200, 78, 600, 4, 0), { x: 4, y: 300 })
  assert.deepEqual(at("bottom", 2560, 1440, 600, 78, 4, 0), { x: 980, y: 1358 })
  assert.deepEqual(at("bottom", 1920, 1200, 600, 78, 4, 82), { x: 660, y: 1200 })
})
