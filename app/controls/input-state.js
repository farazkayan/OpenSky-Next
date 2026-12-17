// Centralized held-input state tracking, smooth drag interpolation, and
// coordinate/DPI mapping shared between desktop main.js and headless runner.
const { normalizeShortcut } = require("../commands");

// Windows virtual-key codes for canonical single keys so takeover detection
// can ignore agent-held keys without loading native FFI bindings.
const windowsVirtualKeys = {
  enter: [13],
  tab: [9],
  space: [32],
  escape: [27],
  backspace: [8],
  delete: [46],
  left: [37],
  right: [39],
  down: [40],
  up: [38],
  home: [36],
  end: [35],
  pageup: [33],
  pagedown: [34],
  primary: [17, 0xa2, 0xa3],
  ctrl: [17, 0xa2, 0xa3],
  shift: [16, 0xa0, 0xa1],
  alt: [18, 0xa4, 0xa5],
  meta: [91, 92],
  "-": [189],
  "=": [187],
  ",": [188],
  ".": [190],
  "/": [191],
  "[": [219],
  "]": [221],
};
for (let i = 0; i < 26; i++)
  windowsVirtualKeys[String.fromCharCode(97 + i)] = [65 + i];
for (let i = 0; i < 10; i++) windowsVirtualKeys[String(i)] = [48 + i];

function normalizedToLogical(bounds, { x, y }) {
  const lx =
    bounds.x +
    Math.max(
      0,
      Math.min(bounds.width - 1, Math.round((x * bounds.width) / 1000)),
    );
  const ly =
    bounds.y +
    Math.max(
      0,
      Math.min(bounds.height - 1, Math.round((y * bounds.height) / 1000)),
    );
  return { x: lx, y: ly };
}

function logicalToPhysical(
  point,
  { dipToScreenPoint, scaleFactor = 1, bounds } = {},
) {
  if (typeof dipToScreenPoint === "function") return dipToScreenPoint(point);
  if (!Number.isFinite(scaleFactor) || scaleFactor === 1)
    return { x: Math.round(point.x), y: Math.round(point.y) };
  const ox = bounds?.x ?? 0;
  const oy = bounds?.y ?? 0;
  return {
    x: Math.round(ox * scaleFactor + (point.x - ox) * scaleFactor),
    y: Math.round(oy * scaleFactor + (point.y - oy) * scaleFactor),
  };
}

function normalizedRegionToPixels({ x, y, w, h }, width, height) {
  const left = Math.min(width - 1, Math.max(0, Math.floor((width * x) / 1000)));
  const top = Math.min(
    height - 1,
    Math.max(0, Math.floor((height * y) / 1000)),
  );
  return {
    x: left,
    y: top,
    width: Math.max(1, Math.min(width - left, Math.floor((width * w) / 1000))),
    height: Math.max(
      1,
      Math.min(height - top, Math.floor((height * h) / 1000)),
    ),
  };
}

// Build smooth intermediate screen coordinates across [start, ...points, end]
// over durationMs, hitting every waypoint and the exact final destination.
function buildDragPath(waypoints, durationMs = 400) {
  if (!Array.isArray(waypoints) || waypoints.length < 2) return [];
  const totalMs = Math.max(50, Math.min(10000, Math.round(durationMs)));
  const segments = [];
  let totalDist = 0;
  for (let i = 0; i < waypoints.length - 1; i++) {
    const from = waypoints[i];
    const to = waypoints[i + 1];
    const dist = Math.hypot(to.x - from.x, to.y - from.y);
    segments.push({ from, to, dist });
    totalDist += dist;
  }
  if (totalDist === 0) {
    const end = waypoints.at(-1);
    return [{ x: Math.round(end.x), y: Math.round(end.y), waitMs: totalMs }];
  }
  const targetSteps = Math.max(
    segments.length * 2,
    Math.min(120, Math.round(totalMs / 16)),
  );
  const steps = [];
  for (const seg of segments) {
    const share = seg.dist > 0 ? seg.dist / totalDist : 0;
    const count =
      seg.dist === 0 ? 1 : Math.max(2, Math.round(targetSteps * share));
    const segMs = Math.max(10, Math.round(totalMs * share));
    const waitMs = Math.max(1, Math.round(segMs / count));
    for (let i = 1; i <= count; i++) {
      const t = i / count;
      steps.push({
        x: Math.round(seg.from.x + (seg.to.x - seg.from.x) * t),
        y: Math.round(seg.from.y + (seg.to.y - seg.from.y) * t),
        waitMs,
      });
    }
  }
  return steps;
}

class InputState {
  constructor() {
    this.buttons = [];
    this.keys = [];
    this.order = [];
    this.queue = Promise.resolve();
    this.releasePromise = null;
  }

  _enqueue(operation) {
    const pending = this.queue.then(operation);
    this.queue = pending.catch(() => {});
    return pending;
  }

  _track(kind, value) {
    const list = kind === "key" ? this.keys : this.buttons;
    if (list.includes(value)) return;
    list.push(value);
    this.order.push({ kind, value });
  }

  _untrack(kind, value) {
    const list = kind === "key" ? this.keys : this.buttons;
    const index = list.indexOf(value);
    if (index >= 0) list.splice(index, 1);
    const orderIndex = this.order.findIndex(
      (item) => item.kind === kind && item.value === value,
    );
    if (orderIndex >= 0) this.order.splice(orderIndex, 1);
  }

  hasHeldInputs() {
    return this.buttons.length > 0 || this.keys.length > 0;
  }

  heldMouseButtons() {
    return [...this.buttons];
  }

  heldKeyboardKeys() {
    return [...this.keys];
  }

  activeMouseButton() {
    return this.buttons.length ? this.buttons[this.buttons.length - 1] : null;
  }

  ignoredWindowsVirtualKeys() {
    if (!this.keys.length) return null;
    const ignored = new Set();
    for (const k of this.keys) {
      const codes = windowsVirtualKeys[k];
      if (codes) for (const vk of codes) ignored.add(vk);
    }
    return ignored.size ? ignored : null;
  }

  pressMouse(driver, point, button = "left") {
    return this._enqueue(async () => {
      if (typeof driver?.mouseDown !== "function")
        throw Error("Mouse hold is not supported by this desktop driver.");
      if (this.buttons.includes(button)) return;
      // Track before dispatch so cancellation can queue cleanup while the
      // native down call is still completing. A redundant up is safer than a stuck hold.
      this._track("button", button);
      await driver.mouseDown(point, button);
    });
  }

  releaseMouse(driver, point, button = "left") {
    return this._enqueue(async () => {
      if (typeof driver?.mouseUp !== "function")
        throw Error("Mouse release is not supported by this desktop driver.");
      // Keep it tracked until the OS confirms the release.
      await driver.mouseUp(point, button);
      this._untrack("button", button);
    });
  }

  pressKey(driver, rawKey) {
    return this._enqueue(async () => {
      if (typeof driver?.keyDown !== "function")
        throw Error("Key hold is not supported by this desktop driver.");
      const key = normalizeShortcut(rawKey);
      if (this.keys.includes(key)) return;
      this._track("key", key);
      await driver.keyDown(key);
    });
  }

  releaseKey(driver, rawKey) {
    return this._enqueue(async () => {
      if (typeof driver?.keyUp !== "function")
        throw Error("Key release is not supported by this desktop driver.");
      const key = normalizeShortcut(rawKey);
      await driver.keyUp(key);
      this._untrack("key", key);
    });
  }

  // Serialize cleanup with input operations, release in true reverse press
  // order, and retain inputs whose native release failed for a later retry.
  releaseAll(driver, point) {
    if (this.releasePromise) return this.releasePromise;
    const operation = this._enqueue(async () => {
      const releasedKeys = [];
      const releasedButtons = [];
      const errors = [];
      for (const item of [...this.order].reverse()) {
        const { kind, value } = item;
        const list = kind === "key" ? this.keys : this.buttons;
        if (!list.includes(value)) continue;
        try {
          if (kind === "key") {
            if (typeof driver?.keyUp !== "function")
              throw Error(
                "Key release is not supported by this desktop driver.",
              );
            await driver.keyUp(value);
            this._untrack("key", value);
            releasedKeys.push(value);
          } else {
            if (typeof driver?.mouseUp !== "function")
              throw Error(
                "Mouse release is not supported by this desktop driver.",
              );
            await driver.mouseUp(point, value);
            this._untrack("button", value);
            releasedButtons.push(value);
          }
        } catch (error) {
          errors.push(error);
        }
      }
      return { releasedKeys, releasedButtons, errors };
    });
    let pending;
    pending = operation.finally(() => {
      if (this.releasePromise === pending) this.releasePromise = null;
    });
    this.releasePromise = pending;
    return pending;
  }
}
module.exports = {
  InputState,
  buildDragPath,
  normalizedToLogical,
  logicalToPhysical,
  normalizedRegionToPixels,
  windowsVirtualKeys,
};
