export const DESKTOP_ORB_WIDTH = 172
export const DESKTOP_ORB_HEIGHT = 204
export const DESKTOP_PANEL_WIDTH = 440
export const DESKTOP_PANEL_HEIGHT = 680
export const DESKTOP_TASK_SURFACE_WIDTH = 360
export const DESKTOP_TASK_CARD_HEIGHT = 54
export const DESKTOP_TASK_CARD_GAP = 8
export const DESKTOP_TASK_STACK_PADDING = 8
export const DESKTOP_TASK_STACK_LIFT = 14
const SILENT_ROW_INSET = 40
const PREVIEW_WIDTH = 256
const PREVIEW_HEIGHT = 174
const PREVIEW_GAP = 6
const DESKTOP_TASK_PLACEMENT_HYSTERESIS = 48

function clamp(value, minimum, maximum) {
  return Math.min(Math.max(minimum, value), maximum)
}

export function desktopConversationPanelBounds({
  orbBounds,
  workArea,
  width = DESKTOP_PANEL_WIDTH,
  height = DESKTOP_PANEL_HEIGHT,
}) {
  const panelWidth = Math.min(width, workArea.width)
  const panelHeight = Math.min(height, workArea.height)
  return {
    // Grow towards the left from the orb's right edge. The orb therefore
    // returns to the same visual anchor when the panel is collapsed.
    x: clamp(
      orbBounds.x + orbBounds.width - panelWidth,
      workArea.x,
      workArea.x + workArea.width - panelWidth,
    ),
    y: clamp(
      orbBounds.y,
      workArea.y,
      workArea.y + workArea.height - panelHeight,
    ),
    width: panelWidth,
    height: panelHeight,
  }
}

export function desktopOrbAnchorFromPanel({ bounds, workArea }) {
  return {
    x: clamp(
      bounds.x + bounds.width - DESKTOP_ORB_WIDTH,
      workArea.x,
      workArea.x + workArea.width - DESKTOP_ORB_WIDTH,
    ),
    y: clamp(
      bounds.y,
      workArea.y,
      workArea.y + workArea.height - DESKTOP_ORB_HEIGHT,
    ),
    width: DESKTOP_ORB_WIDTH,
    height: DESKTOP_ORB_HEIGHT,
  }
}

function normalizedTaskCount(value) {
  return Math.max(0, Math.floor(Number(value) || 0))
}

function taskSurfaceHeight(taskCount) {
  const count = normalizedTaskCount(taskCount)
  if (count === 0) return 0
  const stackHeight = (
    count * DESKTOP_TASK_CARD_HEIGHT
    + Math.max(0, count - 1) * DESKTOP_TASK_CARD_GAP
    + DESKTOP_TASK_STACK_PADDING * 2
  )
  return stackHeight - DESKTOP_TASK_STACK_LIFT
}

export function desktopSurfaceSize(taskCount, {
  taskAreaHeight = Number.POSITIVE_INFINITY,
  workAreaHeight,
  followsPreview = false,
} = {}) {
  const count = normalizedTaskCount(taskCount)
  if (count === 0) {
    return { width: DESKTOP_ORB_WIDTH, height: DESKTOP_ORB_HEIGHT }
  }
  const legacyAvailableHeight = Number.isFinite(workAreaHeight)
    ? Math.max(0, workAreaHeight - DESKTOP_ORB_HEIGHT)
    : Number.POSITIVE_INFINITY
  const availableHeight = Number.isFinite(taskAreaHeight)
    ? Math.max(0, taskAreaHeight)
    : legacyAvailableHeight
  return {
    width: DESKTOP_TASK_SURFACE_WIDTH,
    height: DESKTOP_ORB_HEIGHT + Math.min(
      taskSurfaceHeight(count) + (followsPreview ? DESKTOP_TASK_STACK_LIFT : 0),
      availableHeight,
    ),
  }
}

export function desktopOrbBounds(bounds, {
  taskCount = 0,
  placement = 'below',
  orbOffsetX,
  previewInset = 0,
} = {}) {
  const hasTaskSurface = normalizedTaskCount(taskCount) > 0
  const horizontalOffset = (hasTaskSurface || previewInset > 0) && Number.isFinite(orbOffsetX)
    ? orbOffsetX
    : Math.round((bounds.width - DESKTOP_ORB_WIDTH) / 2)
  return {
    x: bounds.x + horizontalOffset,
    y: hasTaskSurface && placement === 'above'
      ? bounds.y + bounds.height - DESKTOP_ORB_HEIGHT - previewInset
      : bounds.y,
    width: DESKTOP_ORB_WIDTH,
    height: DESKTOP_ORB_HEIGHT,
  }
}

export function desktopTaskPlacement({
  orbBounds,
  workArea,
  taskCount,
  placement = 'below',
  previewInset = 0,
}) {
  if (normalizedTaskCount(taskCount) === 0) return placement
  const requestedHeight = taskSurfaceHeight(taskCount)
  const availableAbove = Math.max(0, orbBounds.y - workArea.y)
  const availableBelow = Math.max(0, (
    workArea.y + workArea.height
    - orbBounds.y - orbBounds.height - previewInset
  ))
  const aboveFits = availableAbove >= requestedHeight
  const belowFits = availableBelow >= requestedHeight + (previewInset ? DESKTOP_TASK_STACK_LIFT : 0)

  if (aboveFits && !belowFits) return 'above'
  if (belowFits && !aboveFits) return 'below'

  // Prefer the roomier side, but retain the current direction in a narrow
  // band around the screen midpoint so a small drag does not make cards jump.
  if (
    Math.abs(availableAbove - availableBelow)
    <= DESKTOP_TASK_PLACEMENT_HYSTERESIS
  ) return placement
  return availableAbove > availableBelow ? 'above' : 'below'
}

export function desktopSurfaceLayout({
  bounds,
  currentTaskCount = 0,
  taskCount = 0,
  placement = 'below',
  orbOffsetX,
  workArea,
  previewOpen = false,
  silentRow = false,
  currentPreviewInset = 0,
}) {
  const currentOrb = desktopOrbBounds(bounds, {
    taskCount: currentTaskCount,
    placement,
    orbOffsetX,
    previewInset: currentPreviewInset,
  })
  // Reserve the lower controls below the original orb, before any preview.
  const controlsInset = silentRow ? SILENT_ROW_INSET : 0
  const previewHeight = previewOpen
    ? Math.max(0, Math.min(PREVIEW_HEIGHT, workArea.height - DESKTOP_ORB_HEIGHT - controlsInset - PREVIEW_GAP))
    : 0
  const previewWidth = previewHeight ? Math.min(PREVIEW_WIDTH, workArea.width) : 0
  const previewInset = controlsInset + (previewHeight ? previewHeight + PREVIEW_GAP : 0)
  const sideInset = Math.max(0, Math.floor((previewWidth - DESKTOP_ORB_WIDTH) / 2))
  const orbBounds = {
    ...currentOrb,
    x: clamp(
      currentOrb.x,
      workArea.x + sideInset,
      workArea.x + workArea.width - DESKTOP_ORB_WIDTH - sideInset,
    ),
    y: clamp(
      currentOrb.y,
      workArea.y,
      workArea.y + workArea.height - DESKTOP_ORB_HEIGHT - previewInset,
    ),
  }
  const nextPlacement = desktopTaskPlacement({
    orbBounds,
    workArea,
    taskCount,
    placement,
    previewInset,
  })
  const taskAreaHeight = nextPlacement === 'above'
    ? orbBounds.y - workArea.y
    : workArea.y + workArea.height - orbBounds.y - orbBounds.height - previewInset
  const taskSize = desktopSurfaceSize(taskCount, {
    taskAreaHeight,
    followsPreview: previewInset > 0 && nextPlacement === 'below',
  })
  const size = { width: Math.max(taskSize.width, previewWidth), height: taskSize.height + previewInset }
  const x = clamp(
    orbBounds.x - Math.round((size.width - DESKTOP_ORB_WIDTH) / 2),
    workArea.x,
    workArea.x + workArea.width - size.width,
  )
  const y = normalizedTaskCount(taskCount) > 0 && nextPlacement === 'above'
    ? orbBounds.y + DESKTOP_ORB_HEIGHT + previewInset - size.height
    : orbBounds.y

  return {
    bounds: { x, y, width: size.width, height: size.height },
    placement: nextPlacement,
    orbOffsetX: normalizedTaskCount(taskCount) > 0 || previewInset > 0
      ? orbBounds.x - x
      : 0,
    ...(previewInset && { previewInset }),
    ...(previewHeight && {
      preview: {
        x: orbBounds.x - sideInset,
        y: orbBounds.y + DESKTOP_ORB_HEIGHT + controlsInset + PREVIEW_GAP,
        width: previewWidth,
        height: previewHeight,
      },
    }),
  }
}
