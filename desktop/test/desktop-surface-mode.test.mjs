import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createContext, runInContext } from 'node:vm'
import * as surfaceLayout from '../src/desktop-surface-layout.mjs'
import { createOrbPlacement } from '../src/orb-placement.mjs'

// Execute the production handlers, not a second copy of their positioning
// algorithm. BrowserWindow and screen are stubs: these are main-process policy
// regressions, not native-window/UI tests.
const mainSource = readFileSync(new URL('../src/main.mjs', import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n')

function sourceBetween(startMarker, endMarker) {
  const start = mainSource.indexOf(startMarker)
  const end = mainSource.indexOf(endMarker, start)
  assert.ok(start >= 0 && end > start, `production handler boundary: ${startMarker}`)
  return mainSource.slice(start, end)
}

const surfaceModeSource = sourceBetween(
  'function setDesktopSurfaceMode(',
  '\nfunction updateDesktopTaskSurface(',
)
const previewPlacementSource = sourceBetween(
  'function currentDesktopOrbBounds(',
  '\nfunction sendDesktopTaskPlacement(',
)
const taskSurfaceSource = sourceBetween(
  'function updateDesktopTaskSurface(',
  "\nipcMain.on('qwen-audio-agent:task-card-count'",
)
const dragEndSource = sourceBetween('  onDragEnd: () => {', '\n  },\n})')
  .slice('  onDragEnd: () => {'.length)

const PRIMARY = { id: 1, workArea: { x: 0, y: 0, width: 1200, height: 800 } }
const LEFT = { id: 2, workArea: { x: -1200, y: 0, width: 1200, height: 800 } }
const ORB = { width: 172, height: 204 }

function harness({
  point = { x: 40, y: 120 },
  taskCount = 0,
  placement = 'below',
  displays = [PRIMARY],
  adjustPanelBounds = bounds => bounds,
} = {}) {
  let currentDisplays = displays
  const savedPositions = []
  const orbPlacement = createOrbPlacement({
    getDisplays: () => currentDisplays,
    orbSize: ORB,
    loadState: () => savedPositions.at(-1),
    saveState: state => savedPositions.push({ ...state }),
  })
  const initial = surfaceLayout.desktopSurfaceLayout({
    bounds: { ...point, ...ORB },
    taskCount,
    placement,
    workArea: orbPlacement.displayForPosition(point).workArea,
  })
  let bounds = { ...initial.bounds }
  let context
  let previewRequested = false
  const computerUsePreview = {
    refresh() {
      const visible = previewRequested && context.desktopSurfaceMode === 'orb'
      if (visible !== Boolean(context.desktopPreviewInset)) context.reserveDesktopPreview(visible)
    },
    reposition() {},
  }
  const window = {
    isDestroyed: () => false,
    getBounds: () => ({ ...bounds }),
    setBounds(next) {
      bounds = { ...(context.desktopSurfaceMode === 'panel'
        ? adjustPanelBounds({ ...next }) : next) }
    },
    setAlwaysOnTop() {},
    setVisibleOnAllWorkspaces() {},
    setSkipTaskbar() {},
    setHasShadow() {},
    show() {},
    focus() {},
  }
  context = createContext({
    ...surfaceLayout,
    mainWindow: window,
    backendSelection: { computer: false },
    desktopSurfaceMode: 'orb',
    desktopOrbAnchor: null,
    desktopPanelBounds: null,
    desktopTaskCount: taskCount,
    desktopTaskPlacement: initial.placement,
    desktopOrbOffsetX: initial.orbOffsetX,
    desktopPreviewInset: 0,
    desktopPreviewBounds: null,
    desktopPreviewOrigin: null,
    computerUsePreview,
    orbPlacement,
    screen: {
      getDisplayMatching(rectangle) {
        // Match the largest rectangle intersection, as Electron does. Fall
        // back to the real placement policy when a removed display had it.
        let matching = null
        let largest = 0
        for (const display of currentDisplays) {
          const area = display.workArea
          const width = Math.max(0, Math.min(rectangle.x + rectangle.width, area.x + area.width)
            - Math.max(rectangle.x, area.x))
          const height = Math.max(0, Math.min(rectangle.y + rectangle.height, area.y + area.height)
            - Math.max(rectangle.y, area.y))
          if (width * height > largest) {
            largest = width * height
            matching = display
          }
        }
        return matching || orbPlacement.displayForPosition(rectangle)
      },
    },
    orbShell: { cancelDrag() {} },
    configureOrbWindow() {},
    sendDesktopTaskPlacement() {},
  })
  runInContext(`${surfaceModeSource}\n${taskSurfaceSource}\n${previewPlacementSource}\n`
    + `globalThis.runDragEnd = () => {${dragEndSource}\n}`, context)

  return {
    context,
    savedPositions,
    expand: () => context.setDesktopSurfaceMode('panel'),
    collapse: () => context.setDesktopSurfaceMode('orb'),
    taskCount: value => context.updateDesktopTaskSurface(value),
    preview(visible) {
      previewRequested = visible
      computerUsePreview.refresh()
    },
    dragEnd: () => context.runDragEnd(),
    bounds: () => ({ ...bounds }),
    move: (x, y) => {
      bounds = { ...bounds, x, y }
      context.repositionDesktopPreview()
    },
    displays: value => { currentDisplays = value },
    orb: () => ({ ...context.currentDesktopOrbBounds(bounds) }),
  }
}

test('stationary panels restore the original orb at left, right and bottom edges', () => {
  for (const point of [{ x: 40, y: 120 }, { x: 1000, y: 40 }, { x: 40, y: 570 }]) {
    const desktop = harness({ point })
    desktop.expand()
    desktop.collapse()
    assert.deepEqual(desktop.orb(), { ...point, ...ORB })
    assert.deepEqual(desktop.savedPositions.at(-1), { ...point, displayId: PRIMARY.id })
    assert.equal(desktop.context.desktopPanelBounds, null)
  }
})

test('moving only the panel x coordinate preserves follow-position behavior', () => {
  const desktop = harness()
  desktop.expand()
  desktop.move(200, 120)
  desktop.collapse()
  assert.deepEqual(desktop.orb(), { x: 468, y: 120, ...ORB })
})

test('moving only the panel y coordinate preserves follow-position behavior', () => {
  const desktop = harness()
  desktop.expand()
  desktop.move(0, 60)
  desktop.collapse()
  assert.deepEqual(desktop.orb(), { x: 268, y: 60, ...ORB })
})

test('a panel dragged to a negative-coordinate display collapses on that display', () => {
  const desktop = harness({ displays: [PRIMARY, LEFT] })
  desktop.expand()
  desktop.move(-1100, 100)
  desktop.collapse()
  assert.deepEqual(desktop.orb(), { x: -832, y: 100, ...ORB })
  assert.equal(desktop.savedPositions.at(-1).displayId, LEFT.id)
})

test('a stationary clamped panel preserves its negative-coordinate orb anchor', () => {
  const point = { x: -1100, y: 570 }
  const desktop = harness({ point, displays: [PRIMARY, LEFT] })
  desktop.expand()
  assert.deepEqual(desktop.bounds(), { x: -1200, y: 120, width: 440, height: 680 })
  desktop.collapse()
  assert.deepEqual(desktop.orb(), { ...point, ...ORB })
})

test('task cards appearing or disappearing while the panel is open do not move the orb', () => {
  const point = { x: 40, y: 570 }
  for (const [before, after] of [[0, 3], [3, 0]]) {
    const desktop = harness({ point, taskCount: before })
    desktop.expand()
    const panelBounds = desktop.bounds()
    desktop.taskCount(after)
    assert.deepEqual(desktop.bounds(), panelBounds)
    desktop.collapse()
    assert.deepEqual(desktop.orb(), { ...point, ...ORB })
    assert.equal(desktop.bounds().width, after ? 360 : ORB.width)
    assert.deepEqual(desktop.savedPositions.at(-1), { ...point, displayId: PRIMARY.id })
  }
})

test('a docked preview preserves the original orb anchor after expanding the panel', () => {
  const point = { x: 40, y: 570 }
  const desktop = harness({ point })
  desktop.preview(true)
  const dockedOrb = desktop.orb()
  assert.ok(dockedOrb.y < point.y)
  desktop.expand()
  assert.equal(desktop.context.desktopPreviewInset, 0)
  desktop.collapse()
  assert.deepEqual(desktop.orb(), dockedOrb)
  desktop.preview(false)
  assert.deepEqual(desktop.orb(), { ...point, ...ORB })
})

test('moving the docked orb updates the anchor restored by the panel and preview', () => {
  const desktop = harness({ point: { x: 40, y: 120 } })
  desktop.preview(true)
  const before = desktop.bounds()
  desktop.move(before.x + 80, before.y + 60)
  const moved = desktop.orb()
  desktop.expand()
  desktop.collapse()
  assert.deepEqual(desktop.orb(), moved)
  desktop.preview(false)
  assert.deepEqual(desktop.orb(), moved)
})

test('orb drag end stores the actual anchor with above cards or a horizontal edge offset', () => {
  for (const example of [
    { point: { x: 900, y: 570 }, move: { x: 700, y: 400 }, expected: { x: 794, y: 518 } },
    { point: { x: 12, y: 24 }, move: { x: 100, y: 24 }, expected: { x: 112, y: 24 } },
  ]) {
    const desktop = harness({ point: example.point, taskCount: 2 })
    desktop.move(example.move.x, example.move.y)
    desktop.dragEnd()
    assert.deepEqual(desktop.savedPositions.at(-1), { ...example.expected, displayId: PRIMARY.id })
    assert.deepEqual(desktop.orb(), { ...example.expected, ...ORB })
    desktop.expand()
    desktop.collapse()
    assert.deepEqual(desktop.orb(), { ...example.expected, ...ORB })
  }
})

test('each expansion refreshes the remembered orb and panel positions', () => {
  const desktop = harness()
  desktop.expand()
  desktop.collapse()
  desktop.move(600, 200)
  desktop.expand()
  desktop.collapse()
  assert.deepEqual(desktop.orb(), { x: 600, y: 200, ...ORB })
  desktop.expand()
  desktop.move(200, 60)
  desktop.collapse()
  assert.deepEqual(desktop.orb(), { x: 468, y: 60, ...ORB })
  desktop.expand()
  desktop.collapse()
  assert.deepEqual(desktop.orb(), { x: 468, y: 60, ...ORB })
})

test('expansion records actual window-manager-adjusted bounds, not requested bounds', () => {
  const point = { x: 40, y: 570 }
  const desktop = harness({
    point,
    adjustPanelBounds: bounds => ({ ...bounds, x: bounds.x + 7, y: bounds.y - 9 }),
  })
  desktop.expand()
  assert.deepEqual(desktop.bounds(), { x: 7, y: 111, width: 440, height: 680 })
  assert.deepEqual({ ...desktop.context.desktopPanelBounds }, desktop.bounds())
  desktop.collapse()
  assert.deepEqual(desktop.orb(), { ...point, ...ORB })
})

test('removing the anchor display clamps a stationary panel collapse to the remaining display', () => {
  const desktop = harness({ point: { x: -1100, y: 570 }, displays: [PRIMARY, LEFT] })
  desktop.expand()
  desktop.displays([PRIMARY])
  desktop.collapse()
  assert.deepEqual(desktop.orb(), { x: 0, y: 570, ...ORB })
  assert.equal(desktop.savedPositions.at(-1).displayId, PRIMARY.id)
})

test('work-area shrink and a relocated panel after display removal both stay visible', () => {
  const smaller = { id: PRIMARY.id, workArea: { x: 0, y: 0, width: 800, height: 600 } }
  const stationary = harness({ point: { x: 1000, y: 570 } })
  stationary.expand()
  stationary.displays([smaller])
  stationary.collapse()
  assert.deepEqual(stationary.orb(), { x: 628, y: 396, ...ORB })

  const relocated = harness({ point: { x: -1100, y: 570 }, displays: [PRIMARY, LEFT] })
  relocated.expand()
  relocated.displays([PRIMARY])
  relocated.move(200, 100)
  relocated.collapse()
  assert.deepEqual(relocated.orb(), { x: 468, y: 100, ...ORB })
})

test('missing either remembered position falls back to the current panel anchor', () => {
  for (const missing of ['desktopOrbAnchor', 'desktopPanelBounds']) {
    const desktop = harness()
    desktop.expand()
    desktop.context[missing] = null
    desktop.collapse()
    assert.deepEqual(desktop.orb(), { x: 268, y: 120, ...ORB })
  }
})

test('enabling Skydive in the panel reserves the silent row below the original orb', () => {
  const desktop = harness()
  const original = desktop.orb()
  desktop.expand()
  desktop.context.backendSelection.computer = true
  desktop.collapse()
  assert.deepEqual(desktop.orb(), original)
  assert.equal(desktop.bounds().height, original.height + 40)
  desktop.expand()
  desktop.context.backendSelection.computer = false
  desktop.collapse()
  assert.deepEqual(desktop.bounds(), original)
})
