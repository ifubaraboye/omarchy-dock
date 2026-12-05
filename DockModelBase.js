.pragma library

var DEFAULT_PINNED = []

// Fixed macOS-style section. These ids are not apps: they never join the
// pinned list or the reorderable dock order, and the separator always sits
// after every pinned and running icon.
var SEPARATOR_ID = "__separator__"
var DOWNLOADS_ID = "downloads"
var TRASH_ID = "trash"

var lastWrittenHash = null

var LAYOUT_OPTS = {
    slotWidth: 58,
    spacing: 8,
    iconSize: 50,
    hoverScale: 1.36,
    radius: 104,
    sidePadding: 18,
    separatorWidth: 14
}

function normalizeId(value) {
    var id = String(value || "").trim()
    return id.endsWith(".desktop") ? id.slice(0, -8) : id
}

// Combines the shell's app-library view with the desktop-entry index. The
// former may be ordered/fuzzy and may omit apps that have no open window;
// the latter is the complete set of entries Quickshell exposes. Earlier
// entries win so the app-library's richer metadata remains authoritative.
function mergeAppEntries(primary, secondary) {
    var result = []
    var seen = {}

    function append(source) {
        ;(source || []).forEach(function(row) {
            var entry = row && row.entry ? row.entry : row
            if (!entry) return
            var id = normalizeId(entry.id || entry.desktopId)
            if (!id || seen[id]) return

            var copy = {}
            for (var key in entry) copy[key] = entry[key]
            copy.id = id
            if (entry.startupClass && !copy.startupClass) copy.startupClass = entry.startupClass
            if (!copy.name) copy.name = copy.displayName || id
            if (!copy.icon) copy.icon = copy.iconName || copy.appIcon || ""

            seen[id] = true
            result.push(copy)
        })
    }

    append(primary)
    append(secondary)
    return result
}

function stripDesktop(value) { return normalizeId(value) }

function toArray(value) {
    if (Array.isArray(value)) return value
    if (value && Array.isArray(value.pinned)) return value.pinned
    return []
}

function parsePinned(text, fallback) {
    var source = String(text || "").trim()
    if (!source) return (fallback || DEFAULT_PINNED).slice()
    try {
        var parsed = JSON.parse(source)
        var values = toArray(parsed)
        var result = []
        values.forEach(function(value) {
            var id = normalizeId(value)
            if (id && result.indexOf(id) === -1) result.push(id)
        })
        return result
    } catch (error) {
        return (fallback || DEFAULT_PINNED).slice()
    }
}

function serializePinned(ids, order) {
    var clean = parsePinned(JSON.stringify(ids || []), [])
    var orderClean = []
    ;(order || []).forEach(function(value) {
        var id = normalizeId(value)
        if (id && orderClean.indexOf(id) === -1) orderClean.push(id)
    })
    return JSON.stringify({ version: 1, pinned: clean, order: orderClean }, null, 2) + "\n"
}

// Reads the persisted full dock order. The `order` field records the spatial
// layout (pinned and running interleaved); `pinned` records membership only.
// A legacy file without the field falls back to the caller's current order.
function parseOrder(text, fallback) {
    var source = String(text || "").trim()
    if (!source) return (fallback || []).slice()
    try {
        var parsed = JSON.parse(source)
        if (!parsed || !Array.isArray(parsed.order)) return (fallback || []).slice()
        var result = []
        parsed.order.forEach(function(value) {
            var id = normalizeId(value)
            if (id && result.indexOf(id) === -1) result.push(id)
        })
        return result
    } catch (error) {
        return (fallback || []).slice()
    }
}

function isPinned(ids, id) {
    return (ids || []).indexOf(normalizeId(id)) !== -1
}

function togglePinned(ids, id) {
    var next = (ids || []).slice()
    var value = normalizeId(id)
    var index = next.indexOf(value)
    if (index >= 0) next.splice(index, 1)
    else if (value) next.push(value)
    return next
}

function reorderPinned(ids, fromIndex, toIndex) {
    var next = (ids || []).slice()
    if (fromIndex < 0 || fromIndex >= next.length || toIndex < 0 || toIndex >= next.length)
        return next
    var item = next.splice(fromIndex, 1)[0]
    next.splice(toIndex, 0, item)
    return next
}

function insertPinned(ids, id, index) {
    var value = normalizeId(id)
    var next = (ids || []).slice()
    if (!value || next.indexOf(value) !== -1) return next
    var idx = Math.max(0, Math.min(index || 0, next.length))
    next.splice(idx, 0, value)
    return next
}

function removePinned(ids, id) {
    var value = normalizeId(id)
    var next = (ids || []).slice()
    var index = next.indexOf(value)
    if (index >= 0) next.splice(index, 1)
    return next
}

// Builds the visual order of items that flow through the dock. `floatingId`
// is the item being dragged (excluded from the flow; the ghost represents it),
// and `phantomIndex` (>= 0) inserts an empty placeholder slot anywhere in the
// full flow (pinned cluster followed by running unpinned apps) that shows
// where the dragged item will settle, so the gap tracks the cursor across the
// entire dock.
function buildFlow(pinned, runningUnpinned, floatingId, phantomIndex) {
    var flow = []
    var floating = normalizeId(floatingId)
    var hasPhantom = typeof phantomIndex === "number" && phantomIndex >= 0
    var combined = []

    ;(pinned || []).forEach(function(id) {
        var value = normalizeId(id)
        if (value !== floating) combined.push({ id: value })
    })
    ;(runningUnpinned || []).forEach(function(id) {
        var value = normalizeId(id)
        if (value !== floating) combined.push({ id: value })
    })

    var idx = hasPhantom ? Math.max(0, Math.min(phantomIndex, combined.length)) : -1
    for (var i = 0; i < combined.length; i++) {
        if (hasPhantom && i === idx) flow.push({ id: "__phantom__", phantom: true })
        flow.push(combined[i])
    }
    if (hasPhantom && idx === combined.length) flow.push({ id: "__phantom__", phantom: true })
    return flow
}

// Builds the session dock order: pinned apps first (persistent), then running
// apps that are not pinned, preserving their previous relative order so drag
// reorders survive window/app refreshes. Unknown apps append in list order.
function buildDockOrder(pinnedIds, runningIds, previousOrder) {
    var pinned = (pinnedIds || []).map(normalizeId)
    var running = (runningIds || []).map(normalizeId)
    var unpinned = []
    running.forEach(function(id) {
        if (pinned.indexOf(id) === -1 && unpinned.indexOf(id) === -1) unpinned.push(id)
    })
    var position = {}
    ;(previousOrder || []).forEach(function(id, index) { position[normalizeId(id)] = index })
    unpinned.sort(function(a, b) {
        var pa = position[a] === undefined ? 9999 : position[a]
        var pb = position[b] === undefined ? 9999 : position[b]
        return pa - pb
    })
    return pinned.concat(unpinned)
}

// Reconciles the session order against reality: keeps every app that is still
// pinned or running in its current position, appends newly pinned and newly
// running apps in order. This is what lets any app sit in any slot without
// being persisted.
function reconcileDockOrder(previousOrder, pinnedIds, runningIds) {
    var pinned = (pinnedIds || []).map(normalizeId)
    var running = (runningIds || []).map(normalizeId)
    var result = []
    ;(previousOrder || []).forEach(function(id) {
        var value = normalizeId(id)
        if (running.indexOf(value) !== -1 || pinned.indexOf(value) !== -1)
            result.push(value)
    })
    pinned.forEach(function(id) { if (result.indexOf(id) === -1) result.push(id) })
    running.forEach(function(id) { if (result.indexOf(id) === -1) result.push(id) })
    return result
}

// Moves an app to a new slot within the session order. Returns a new array.
function moveInOrder(order, id, index) {
    var value = normalizeId(id)
    var next = (order || []).slice()
    var from = next.indexOf(value)
    if (from < 0) {
        var idx = Math.max(0, Math.min(index || 0, next.length))
        next.splice(idx, 0, value)
        return next
    }
    next.splice(from, 1)
    var idx = Math.max(0, Math.min(index || 0, next.length))
    next.splice(idx, 0, value)
    return next
}

// Keeps only the pinned members of an order, in that order (used to persist
// pinned-app rearrangements without ever persisting running apps).
function orderPinned(order, pinnedIds) {
    var result = []
    ;(order || []).forEach(function(id) {
        var value = normalizeId(id)
        if ((pinnedIds || []).indexOf(value) !== -1 && result.indexOf(value) === -1)
            result.push(value)
    })
    return result
}

// Smooth pointer wave used by the dock. The cosine falloff keeps the hover
// response soft at both ends of the reach; the matching ramp is its integral,
// so neighboring slots move exactly far enough to make room for the growth.
function hoverFalloff(distance, reach) {
    var t = Math.abs(distance) / reach
    if (t >= 1) return 0
    return 0.5 * (1 + Math.cos(Math.PI * t))
}

function hoverRamp(distance, reach) {
    var u = distance / reach
    if (u >= 1) return 0.5
    if (u <= -1) return -0.5
    return 0.5 * u + Math.sin(Math.PI * u) / (2 * Math.PI)
}

// Continuous layout driven by the cursor. Slot centers are measured from the
// resting row, then every slot receives a scale and a centered shift. This is
// important: measuring each center after the previous slot has grown makes the
// hover wave feed back into itself and causes the row to wobble at the edges.
function computeLayout(flow, cursorX, opts) {
    opts = opts || LAYOUT_OPTS
    var placements = {}
    var cursorValid = typeof cursorX === "number" && cursorX >= 0
    var reach = Math.max(opts.slotWidth, opts.radius)
    var growth = opts.iconSize * (opts.hoverScale - 1)
    var spread = growth * (reach / opts.slotWidth)
    var resting = []
    var x = 0

    for (var i = 0; i < flow.length; i++) {
        var item = flow[i]
        var slot = item.separator ? opts.separatorWidth : opts.slotWidth
        resting.push({ item: item, x: x, slot: slot, center: x + slot / 2 })
        x += slot + opts.spacing
    }

    var contentWidth = Math.max(0, x - opts.spacing)
    var pointer = cursorValid ? cursorX : -1
    var startShift = cursorValid ? spread * hoverRamp(-pointer, reach) : 0
    var endShift = cursorValid ? spread * hoverRamp(contentWidth - pointer, reach) : 0
    var recenter = (startShift + endShift) / 2
    var lastEnd = 0
    var grownWidth = 0

    for (var j = 0; j < resting.length; j++) {
        var entry = resting[j]
        var item = entry.item
        var scale = 1
        var lift = 0
        var shift = 0
        if (cursorValid && !item.separator) {
            var distance = entry.center - pointer
            scale = 1 + (opts.hoverScale - 1) * hoverFalloff(distance, reach)
            shift = spread * hoverRamp(distance, reach) - recenter
            lift = (scale - 1) * opts.iconSize * 0.5
        }
        // The delegate itself widens around its center, so its resting x plus
        // the wave shift is already the correct left edge. Keeping that edge
        // stable also keeps a one-icon dock centered while it magnifies.
        var placedX = entry.x + shift
        placements[item.id] = { x: placedX, scale: scale, lift: lift, phantom: !!item.phantom }
        lastEnd = Math.max(lastEnd, placedX + entry.slot * scale)
        grownWidth += entry.slot * (scale - 1)
    }

    var expandedWidth = contentWidth + grownWidth
    return { placements: placements, flowWidth: expandedWidth, totalWidth: expandedWidth + 2 * opts.sidePadding }
}

// Returns the flow index the cursor currently falls over (0..flow.length),
// using the same scaled geometry as the rendered layout so the drop lands
// on the icon the user sees.
function insertionIndexFor(cursorX, flow, opts) {
    opts = opts || LAYOUT_OPTS
    if (!flow || flow.length === 0) return 0
    var x = 0
    var cursorValid = typeof cursorX === "number" && cursorX >= 0
    for (var i = 0; i < flow.length; i++) {
        var item = flow[i]
        var slot = item.separator ? opts.separatorWidth : opts.slotWidth
        var center = x + slot / 2
        var scale = 1
        if (cursorValid) {
            var reach = Math.max(opts.slotWidth, opts.radius)
            scale = 1 + (opts.hoverScale - 1) * hoverFalloff(cursorX - center, reach)
        }
        if (cursorX < x + slot * scale / 2) return i
        x += slot * scale + opts.spacing
    }
    return flow.length
}

function isWebAppClass(value) {
    var v = String(value || "").toLowerCase()
    if (/^chrome[-_.]/.test(v) || /^chromium[-_.]/.test(v) || /^google-chrome[-_.]/.test(v)) return true
    if (/__-default(-\d+)?$/.test(v) || /\.-default(-\d+)?$/.test(v)) return true
    return /^[a-z0-9]+(\.[a-z0-9][a-z0-9-]*)+$/.test(v)
}

// Resolves a window class/appId to a desktop-entry id. Pass 1 is an exact
// id match; pass 2 is the legacy Name-substring fallback, gated on
// isWebAppClass() so short web-app names (e.g. `X`) cannot hijack ordinary
// classes such as `firefox` (see issue #19). Returns the normalized raw id
// when nothing matches, mirroring the previous QML fallback.
// Resolves a window class/appId to a desktop-entry id. Pass 1 is an exact
// id match; pass 2 matches StartupWMClass (`startupClass`); pass 3 is the
// legacy Name-substring fallback, gated on isWebAppClass() so short web-app
// names (e.g. `X`) cannot hijack ordinary classes such as `firefox` (see
// issue #19). Returns the normalized raw id when nothing matches.
function desktopIdForWindow(rawId, entries) {
    var raw = normalizeId(rawId)
    var lower = raw.toLowerCase()
    if (!lower) return ""
    var list = entries || []
    for (var i = 0; i < list.length; i++) {
        var entry = list[i] && list[i].entry ? list[i].entry : (list[i] || {})
        var id = normalizeId(entry.id || entry.desktopId)
        if (id && id.toLowerCase() === lower) return id
    }
    for (var k = 0; k < list.length; k++) {
        var wmEntry = list[k] && list[k].entry ? list[k].entry : (list[k] || {})
        var wmId = normalizeId(wmEntry.id || wmEntry.desktopId)
        var startupClass = String(wmEntry.startupClass || "").trim().toLowerCase()
        if (wmId && startupClass && startupClass === lower) return wmId
    }
    if (!isWebAppClass(lower)) return raw
    for (var j = 0; j < list.length; j++) {
        var candidate = list[j] && list[j].entry ? list[j].entry : (list[j] || {})
        var candidateId = normalizeId(candidate.id || candidate.desktopId)
        var name = String(candidate.name || candidate.displayName || "").toLowerCase()
        if (candidateId && name && lower.indexOf(name) !== -1) return candidateId
    }
    return raw
}

function isSpecialId(id) {
    var value = normalizeId(id)
    return value === SEPARATOR_ID || value === DOWNLOADS_ID || value === TRASH_ID
}

function stripSpecialIds(ids) {
    var result = []
    ;(ids || []).forEach(function(id) {
        var value = normalizeId(id)
        if (!value || isSpecialId(value) || result.indexOf(value) !== -1) return
        result.push(value)
    })
    return result
}

// Downloads and Trash, preceded by the divider. Omitted entirely when both
// toggles are off so the dock does not keep an empty separator. `trashFull`
// only swaps the trash icon; the item stays in the same slot.
function specialSection(options) {
    var opts = options || {}
    var showDownloads = opts.showDownloads !== false
    var showTrash = opts.showTrash !== false
    if (!showDownloads && !showTrash) return []
    var items = [{
        id: SEPARATOR_ID, separator: true, name: "", icon: "",
        pinned: false, running: false, special: true
    }]
    if (showDownloads) items.push({
        id: DOWNLOADS_ID, name: "Downloads", icon: "folder-download",
        pinned: false, running: false, special: true
    })
    if (showTrash) items.push({
        id: TRASH_ID, name: "Trash", icon: opts.trashFull ? "user-trash-full" : "user-trash",
        pinned: false, running: false, special: true
    })
    return items
}

// Appends the fixed section after the app flow. Special ids already present
// (a stale pin, a drag) are dropped so they cannot sit among apps; the
// phantom placeholder is left where buildFlow put it.
function appendSpecialItems(flow, options) {
    var next = []
    ;(flow || []).forEach(function(item) {
        if (!item) return
        if (!item.phantom && isSpecialId(item.id)) return
        next.push(item)
    })
    return next.concat(specialSection(options))
}

function entryFor(id, entries) {
    var value = normalizeId(id)
    var list = entries || []
    var lowerValue = value.toLowerCase()
    for (var i = 0; i < list.length; i++) {
        var entry = list[i] && list[i].entry ? list[i].entry : (list[i] || {})
        var candidate = normalizeId(entry.id || entry.desktopId)
        if (candidate === value || candidate.toLowerCase() === lowerValue) return entry
    }
    var pretty = value.split(".").pop().replace(/[-_]+/g, " ").trim()
    if (pretty) pretty = pretty.charAt(0).toUpperCase() + pretty.slice(1)
    return { id: value, name: pretty || value, icon: "application-x-executable" }
}

function buildDockItems(pinned, entries, runningIds, options) {
    var result = []
    var pinnedIds = stripSpecialIds(pinned)
    var running = stripSpecialIds(runningIds || [])
    pinnedIds.forEach(function(id) {
        var entry = entryFor(id, entries)
        result.push({ id: normalizeId(id), name: entry.name || entry.displayName || id,
            icon: entry.icon || entry.iconName || "", pinned: true,
            running: running.indexOf(normalizeId(id)) >= 0 })
    })

    var unpinned = []
    running.forEach(function(id) {
        var normalized = normalizeId(id)
        if (!isPinned(pinnedIds, normalized) && unpinned.indexOf(normalized) === -1)
            unpinned.push(normalized)
    })
    unpinned.forEach(function(id) {
        var entry = entryFor(id, entries)
        result.push({ id: id, name: entry.name || entry.displayName || id,
            icon: entry.icon || entry.iconName || "", pinned: false, running: true })
    })
    return appendSpecialItems(result, options)
}

function hashContent(value) {
    var text = String(value || "")
    var hash = 0
    for (var i = 0; i < text.length; i++)
        hash = (Math.imul(31, hash) + text.charCodeAt(i)) | 0
    return hash
}

function shouldReprocess(content) {
    return hashContent(content) !== lastWrittenHash
}

function markWritten(content) { lastWrittenHash = hashContent(content) }

function resetWrittenGuard() { lastWrittenHash = null }

// ---- Dock settings (auto-hide, placement) ------------------------------
var lastSettingsHash = null

function normalizeSide(side) {
    var s = String(side || "bottom").toLowerCase()
    if (s === "left" || s === "right") return s
    return "bottom"
}

function flagSetting(value, fallback) {
    if (typeof value === "boolean") return value
    if (typeof value === "string") return value === "true"
    if (typeof fallback === "boolean") return fallback
    return true
}

// Which outputs the dock occupies: "all" (every connected output, the
// default), "primary" (the first screen only, the pre-multi-output behaviour),
// or an output name from `hyprctl monitors` such as "DP-1".
function normalizeScreenMode(value) {
    if (typeof value !== "string") return "all"
    var mode = value.trim()
    if (!mode) return "all"
    if (mode.toLowerCase() === "primary") return "primary"
    if (mode.toLowerCase() === "all") return "all"
    return mode
}

function parseSettings(text, fallback) {
    var defaults = fallback || {}
    var base = {
        autoHide: defaults.autoHide !== undefined ? !!defaults.autoHide : true,
        dockSide: normalizeSide(defaults.dockSide),
        screenMode: normalizeScreenMode(defaults.screenMode),
        showDownloads: flagSetting(undefined, defaults.showDownloads),
        showTrash: flagSetting(undefined, defaults.showTrash)
    }
    var source = String(text || "").trim()
    if (!source) return base
    try {
        var parsed = JSON.parse(source)
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
            return base
        var out = {
            autoHide: base.autoHide,
            dockSide: base.dockSide,
            screenMode: base.screenMode,
            showDownloads: base.showDownloads,
            showTrash: base.showTrash
        }
        if (typeof parsed.autoHide === "boolean") out.autoHide = parsed.autoHide
        else if (typeof parsed.autoHide === "string") out.autoHide = parsed.autoHide === "true"
        if (parsed.dockSide !== undefined) out.dockSide = normalizeSide(parsed.dockSide)
        if (parsed.screenMode !== undefined) out.screenMode = normalizeScreenMode(parsed.screenMode)
        if (parsed.showDownloads !== undefined) out.showDownloads = flagSetting(parsed.showDownloads, base.showDownloads)
        if (parsed.showTrash !== undefined) out.showTrash = flagSetting(parsed.showTrash, base.showTrash)
        return out
    } catch (error) {
        return base
    }
}

function serializeSettings(settings) {
    var value = settings && typeof settings.autoHide === "boolean" ? settings.autoHide : true
    var side = normalizeSide(settings && settings.dockSide)
    var screenMode = normalizeScreenMode(settings && settings.screenMode)
    var showDownloads = flagSetting(settings && settings.showDownloads, true)
    var showTrash = flagSetting(settings && settings.showTrash, true)
    return JSON.stringify({
        version: 1,
        autoHide: value,
        dockSide: side,
        screenMode: screenMode,
        showDownloads: showDownloads,
        showTrash: showTrash
    }, null, 2) + "\n"
}

// Resolve a screen mode against a live screen list (Quickshell.screens in QML,
// plain arrays in tests) to the output names the dock should occupy. A named
// output that is not connected, and an empty screen list, fall back the same
// way the dock always has: the first screen.
function resolveScreenNames(screens, mode) {
    var list = screens || []
    var names = []
    for (var i = 0; i < list.length; i++) {
        var screen = list[i]
        names.push(screen && screen.name ? String(screen.name) : "")
    }
    if (names.length === 0) return []
    var want = normalizeScreenMode(mode)
    if (want === "all") return names
    if (want === "primary") return [names[0]]
    for (var j = 0; j < names.length; j++)
        if (names[j] === want) return [names[j]]
    return [names[0]]
}

// Dock surface top-left corner for one output, in that output's own
// coordinates. Every per-screen surface (dock, spacer, edge hot-zone, glass
// layer) derives its position from this one function, so no output can drift
// from another and a wrong screen size shows up in the tests.
function surfaceFor(side, winWidth, winHeight, surfaceWidth, surfaceHeight, bottomMargin, hideShift) {
    var edge = normalizeSide(side)
    var width = Number(winWidth) || 0
    var height = Number(winHeight) || 0
    var w = Number(surfaceWidth) || 0
    var h = Number(surfaceHeight) || 0
    var margin = Number(bottomMargin) || 0
    var shift = Number(hideShift) || 0
    var x = (width - w) / 2
    if (edge === "right") x = width - w - margin + shift
    else if (edge === "left") x = margin - shift
    var y = edge === "bottom" ? height - h - margin + shift : (height - h) / 2
    return { x: x, y: y }
}

function shouldReprocessSettings(content) {
    return hashContent(content) !== lastSettingsHash
}

function markSettingsWritten(content) { lastSettingsHash = hashContent(content) }

function resetSettingsGuard() { lastSettingsHash = null }

// ---- App-switcher bind takeover (pure, testable) -----------------------
// The plugin registers its app-switcher binds at runtime and intentionally
// replaces Omarchy's stock ALT+TAB window cycling. A bind the user added in
// ~/.config/hypr/bindings.lua must survive that takeover, including the
// startup retry window that re-applies after the config is loaded. Ownership
// is decided from `hyprctl binds -j`: a combo is replaceable only when every
// bind on it is either one of ours ("App switcher next/prev") or part of
// Omarchy's exact stock tiling set. Anything else is user-owned and left
// alone.
var ALT_TAB_ACTIONS = [
    {
        keys: "ALT + TAB",
        modmask: 8,
        key: "TAB",
        description: "App switcher next",
        command: "omarchy-shell -q macos.dock altTabNext",
        stockDescriptions: ["Focus on next window", "Reveal active window on top"]
    },
    {
        keys: "ALT + SHIFT + TAB",
        modmask: 9,
        key: "TAB",
        description: "App switcher prev",
        command: "omarchy-shell -q macos.dock altTabPrev",
        stockDescriptions: ["Focus on previous window", "Reveal active window on top"]
    },
    {
        keys: "ALT + GRAVE",
        modmask: 8,
        key: "GRAVE",
        description: "App switcher next",
        command: "omarchy-shell -q macos.dock altTabNext",
        stockDescriptions: []
    },
    {
        keys: "ALT + SHIFT + GRAVE",
        modmask: 9,
        key: "GRAVE",
        description: "App switcher prev",
        command: "omarchy-shell -q macos.dock altTabPrev",
        stockDescriptions: []
    }
]

function altTabBindReplaceable(bind, action) {
    if (!bind) return false
    if (Number(bind.modmask) !== action.modmask) return false
    if (String(bind.key || "").toUpperCase() !== action.key) return false
    // Only plain global press binds are candidates. A release, mouse, catch-all
    // or submap bind on the same combo belongs to whoever configured it.
    if (bind.mouse || bind.release || bind.catch_all) return false
    if (String(bind.submap || "") !== "") return false
    if (String(bind.dispatcher || "") !== "__lua") return false
    var description = String(bind.description || "")
    return description === action.description
        || action.stockDescriptions.indexOf(description) !== -1
}

// A combo may be replaced when it has no binds, when every bind is ours, or
// when Omarchy's complete stock set is present (optionally alongside ours).
// A partial stock set means someone edited it, so it is user-owned.
function altTabBindSetReplaceable(matching, action) {
    if (!matching.length) return true
    var stockLeft = action.stockDescriptions.slice()
    var pluginCount = 0
    for (var i = 0; i < matching.length; i++) {
        var bind = matching[i]
        if (!altTabBindReplaceable(bind, action)) return false
        var description = String(bind.description || "")
        if (description === action.description) {
            pluginCount++
            continue
        }
        var index = stockLeft.indexOf(description)
        if (index === -1) return false
        stockLeft.splice(index, 1)
    }
    return stockLeft.length === 0
        || (pluginCount > 0 && pluginCount === matching.length)
}

// Returns the actions the plugin may (re)bind. An unreadable bind list yields
// an empty plan: a failed compositor query must never become an unconditional
// unbind. A combo with any unrecognized bind is omitted, so the user's action
// keeps working for the whole session. `unbind` is false for a combo that was
// free in the snapshot: a plain bind there cannot remove a bind that appeared
// between the query and the eval.
function altTabTakeoverPlan(binds) {
    var list = binds
    if (typeof list === "string") {
        try {
            list = JSON.parse(list)
        } catch (error) {
            return []
        }
    }
    if (!Array.isArray(list)) return []
    var plan = []
    for (var i = 0; i < ALT_TAB_ACTIONS.length; i++) {
        var action = ALT_TAB_ACTIONS[i]
        var matching = []
        for (var j = 0; j < list.length; j++) {
            var bind = list[j]
            if (!bind) continue
            if (Number(bind.modmask) !== action.modmask) continue
            if (String(bind.key || "").toUpperCase() !== action.key) continue
            matching.push(bind)
        }
        if (altTabBindSetReplaceable(matching, action))
            plan.push({ action: action, unbind: matching.length > 0 })
    }
    return plan
}

function luaQuote(value) {
    return '"' + String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"'
}

// Build the single runtime eval that unbinds and rebinds only the planned
// combos. Accepts plan entries ({ action, unbind }) or bare actions. Combos
// omitted by altTabTakeoverPlan are never named here, so the eval cannot
// remove a user's bind.
function altTabBindLua(entries) {
    var list = Array.isArray(entries) ? entries : []
    var parts = []
    for (var i = 0; i < list.length; i++) {
        var entry = list[i]
        var action = entry && entry.action ? entry.action : entry
        if (!action || !action.keys) continue
        if (!entry || entry.unbind !== false) parts.push("hl.unbind(" + luaQuote(action.keys) + ")")
        parts.push("o.bind(" + luaQuote(action.keys) + ", "
            + luaQuote(action.description) + ", " + luaQuote(action.command) + ")")
    }
    return parts.join(" ")
}

// ---- Auto-hide state machine (pure, testable) --------------------------
function shouldHideDock(state) {
    var s = state || {}
    var dockEngaged = !!(s.dockEngaged || s.dockHovered || s.edgeHovered)
    return !!(s.autoHide && s.enabled && s.dockReady && !s.autoHidden && !dockEngaged && !s.hideSuppressed)
}

function shouldScheduleHide(state) {
    var s = state || {}
    var dockEngaged = !!(s.dockEngaged || s.dockHovered || s.edgeHovered)
    return !!(s.autoHide && s.enabled && s.dockReady && !s.autoHidden && !dockEngaged && !s.hideSuppressed)
}

function shouldRevealDock(state) {
    var s = state || {}
    return !!(s.autoHide && s.enabled && s.autoHidden && !!s.edgeHovered)
}

// Allows the same pure module to be exercised by Node tests. QML does not
// define `module`, so this branch is inert when imported by Quickshell.
if (typeof module !== "undefined" && module.exports) {
    module.exports = {
        DEFAULT_PINNED: DEFAULT_PINNED,
        SEPARATOR_ID: SEPARATOR_ID,
        DOWNLOADS_ID: DOWNLOADS_ID,
        TRASH_ID: TRASH_ID,
        LAYOUT_OPTS: LAYOUT_OPTS,
        normalizeId: normalizeId,
        mergeAppEntries: mergeAppEntries,
        stripDesktop: stripDesktop,
        toArray: toArray,
        parsePinned: parsePinned,
        parseOrder: parseOrder,
        serializePinned: serializePinned,
        isPinned: isPinned,
        togglePinned: togglePinned,
        reorderPinned: reorderPinned,
        insertPinned: insertPinned,
        removePinned: removePinned,
        buildFlow: buildFlow,
        buildDockOrder: buildDockOrder,
        reconcileDockOrder: reconcileDockOrder,
        moveInOrder: moveInOrder,
        orderPinned: orderPinned,
        computeLayout: computeLayout,
        insertionIndexFor: insertionIndexFor,
        isWebAppClass: isWebAppClass,
        desktopIdForWindow: desktopIdForWindow,
        entryFor: entryFor,
        isSpecialId: isSpecialId,
        stripSpecialIds: stripSpecialIds,
        specialSection: specialSection,
        appendSpecialItems: appendSpecialItems,
        buildDockItems: buildDockItems,
        hashContent: hashContent,
        shouldReprocess: shouldReprocess,
        markWritten: markWritten,
        resetWrittenGuard: resetWrittenGuard,
        parseSettings: parseSettings,
        serializeSettings: serializeSettings,
        normalizeSide: normalizeSide,
        normalizeScreenMode: normalizeScreenMode,
        resolveScreenNames: resolveScreenNames,
        surfaceFor: surfaceFor,
        altTabTakeoverPlan: altTabTakeoverPlan,
        altTabBindLua: altTabBindLua,
        shouldReprocessSettings: shouldReprocessSettings,
        markSettingsWritten: markSettingsWritten,
        resetSettingsGuard: resetSettingsGuard,
        shouldHideDock: shouldHideDock,
        shouldScheduleHide: shouldScheduleHide,
        shouldRevealDock: shouldRevealDock
    }
}
