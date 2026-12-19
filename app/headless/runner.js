// Electron-free port of the action loop in main.js. Positions use the space
// of screen.bounds() and screen.cursor(), which must match driver.move().
const { setTimeout: sleep } = require("node:timers/promises");
const { validate } = require("../commands");
const { createToolResult } = require("../agent");
const {
  InputState,
  buildDragPath,
  normalizedToLogical,
} = require("../controls/input-state");
const {
  pointerMode,
  movedDuringAction,
  typeWindowsText,
  macText,
} = require("../input-guard");
const { createOpen } = require("./open");

// Both need Electron (desktop capture and the image clipboard).
const unsupported = ["copy_region", "record"];
const marks = ["label", "box", "circle", "line"];

function toScreen(bounds, point) {
  return normalizedToLogical(bounds, point);
}

// Rejects the whole batch before any input.
function supported(steps) {
  validate(steps);
  const blocked = steps.find((s) => unsupported.includes(s.action));
  if (blocked)
    throw Error(blocked.action.replace("_", " ") + " needs the desktop app.");
}

function createRunner({
  driver,
  screen,
  platform = process.platform,
  open = createOpen({ platform, driver }),
  onMark = () => {},
  slow = false,
  pointer,
  delay = sleep,
}) {
  const mode = pointerMode(pointer, platform);
  const windows = platform === "win32";
  // These drivers click wherever the pointer is, not at the point passed in.
  const exactClick = windows || platform === "linux";
  const inputState = new InputState();
  let lastPointer;
  let busy = false;

  // Same policy as alignWindowsPointer, without Electron's DIP conversion:
  // the headless screen already reports the space SetCursorPos uses.
  async function align(target, current, { send, read }) {
    const atTarget = (p) => p.x === target.x && p.y === target.y;
    if (atTarget(current)) return;
    await send("move", target);
    const observed = await read();
    if (atTarget(observed)) return;
    if (!movedDuringAction(mode, target, observed)) {
      await send("move", target);
      if (atTarget(await read())) return;
    }
    throw Error("Paused · The pointer moved off target");
  }

  async function execute(steps, signal, verify = async () => {}, geometry) {
    let step, keyTarget;
    const screenshots = [];
    let result = "";
    const append = (note) => {
      if (!note) return;
      result = result ? result + "\n" + note : note;
    };
    const cancelled = () => {
      if (signal?.aborted) throw Error("Cancelled");
    };
    const send = async (method, ...args) => {
      await verify(step, method);
      cancelled();
      const current = await check();
      const exact =
        (method === "click" && exactClick) ||
        (method === "mouseDown" && exactClick && step.x != null) ||
        (method === "scroll" && step.x != null);
      if (exact && (current.x !== last.x || current.y !== last.y))
        throw Error("Paused · The pointer moved off target");
      cancelled();
      if (
        windows &&
        (method === "press" || method === "type" || method === "keyDown") &&
        (!keyTarget || driver.active() !== keyTarget)
      )
        throw Error("Paused · The target changed. Ask again.");
      if (method === "mouseDown") await inputState.pressMouse(driver, ...args);
      else if (method === "mouseUp")
        await inputState.releaseMouse(driver, ...args);
      else if (method === "keyDown") await inputState.pressKey(driver, ...args);
      else if (method === "keyUp") await inputState.releaseKey(driver, ...args);
      else await driver[method](...args);
      cancelled();
    };
    const read = async () => {
      const point = await screen.cursor();
      cancelled();
      return point;
    };
    const pause = async (ms) => {
      await delay(ms);
      cancelled();
    };
    // A bound batch moves in the geometry its targets were checked against.
    const bounds = geometry ?? (await screen.bounds());
    cancelled();
    let last = await screen.cursor();
    lastPointer = last;
    const check = async () => {
      const current = await read();
      const ignored = inputState.ignoredWindowsVirtualKeys();
      const typing = ignored ? driver.typing(ignored) : driver.typing();
      if (movedDuringAction(mode, last, current) || typing)
        throw Error("Paused · You took control");
      return current;
    };
    const moveTo = async (targetPoint) => {
      const start = last;
      const frames = slow ? 16 : 1;
      for (let i = 1; i <= frames; i++) {
        // While verify() is pending, takeover is measured from the
        // previous position. Advance it only after the move succeeds.
        const next = {
          x: Math.round(start.x + ((targetPoint.x - start.x) * i) / frames),
          y: Math.round(start.y + ((targetPoint.y - start.y) * i) / frames),
        };
        const activeButton = inputState.activeMouseButton();
        await (activeButton
          ? send("move", next, activeButton)
          : send("move", next));
        last = next;
        lastPointer = last;
        if (frames > 1) await pause(12);
      }
    };
    try {
      for (const s of steps) {
        step = s;
        const a = s.action;
        cancelled();
        // verify() enforces the original approval. Also pin the foreground
        // window across the waits in send(), including the last cursor read.
        if (windows && (a === "press" || a === "type" || a === "key_down"))
          keyTarget = driver.active();
        const pointerInput =
          a.includes("click") ||
          a === "scroll" ||
          a === "drag" ||
          a === "mouse_down" ||
          a === "mouse_up";
        let observed;
        if (!marks.includes(a) && a !== "open" && a !== "screenshot")
          observed = await check();
        if (marks.includes(a)) {
          const { action, x, y, w, h, text } = s;
          onMark({ action, x, y, w, h, text });
          continue;
        }
        if (a === "screenshot") {
          const hasRegion =
            s.x != null && s.y != null && s.w != null && s.h != null;
          const region = hasRegion ? { x: s.x, y: s.y, w: s.w, h: s.h } : null;
          const url = region
            ? await screen.crop(region, signal)
            : await screen.frame(signal);
          cancelled();
          if (!url) throw Error("Could not capture a screenshot.");
          const label = region
            ? `Region screenshot (x=${Math.round(region.x)}, y=${Math.round(region.y)}, w=${Math.round(region.w)}, h=${Math.round(region.h)} on 0-1000 grid)`
            : "Full-screen screenshot";
          screenshots.push({ url, region, label });
          append(`Captured ${label.toLowerCase()}.`);
          continue;
        }
        if (a === "open") {
          await verify(s, "open");
          cancelled();
          await open(s.text);
          cancelled();
          await pause(220);
          continue;
        }
        if (a === "wait") {
          const total =
            s.seconds == null
              ? 400
              : Math.min(5000, Math.max(100, Math.round(s.seconds * 1000)));
          await pause(total);
          continue;
        }
        if (a === "drag") {
          const startPt = toScreen(bounds, { x: s.x, y: s.y });
          const endPt = toScreen(bounds, { x: s.to_x, y: s.to_y });
          const button = s.button || "left";
          await moveTo(startPt);
          await pause(15);
          const current = await check();
          if (exactClick) await align(last, current, { send, read });
          const waypoints = [
            startPt,
            ...(Array.isArray(s.points)
              ? s.points.map((pt) => toScreen(bounds, pt))
              : []),
            endPt,
          ];
          const path = buildDragPath(waypoints, s.duration_ms ?? 400);
          await send("mouseDown", last, button);
          try {
            await pause(20);
            for (const next of path) {
              const target = { x: next.x, y: next.y };
              await send("move", target, button);
              last = target;
              lastPointer = last;
              await pause(next.waitMs);
            }
            await pause(20);
          } finally {
            if (inputState.heldMouseButtons().includes(button))
              await inputState
                .releaseMouse(driver, last, button)
                .catch(() => {});
          }
          await pause(slow ? 250 : 55);
          continue;
        }
        if (
          s.x != null &&
          (a === "move" || a === "mouse_move" || pointerInput)
        ) {
          await moveTo(toScreen(bounds, s));
          if (a.includes("click") || a === "mouse_down") await pause(15);
          if (
            a.includes("click") ||
            a === "mouse_down" ||
            (a === "scroll" && windows)
          )
            observed = await check();
        }
        if (
          (a.includes("click") || a === "scroll" || a === "mouse_down") &&
          windows
        )
          await align(last, observed, { send, read });
        if (a.includes("click")) {
          const current = await check();
          if (exactClick) await align(last, current, { send, read });
          await send(
            "click",
            last,
            a === "right_click" ? "right" : "left",
            a === "double_click" ? 2 : 1,
          );
        }
        if (a === "mouse_down") {
          const current = await check();
          if (exactClick) await align(last, current, { send, read });
          await send("mouseDown", last, s.button || "left");
        }
        if (a === "mouse_up") {
          await send("mouseUp", last, s.button || "left");
        }
        if (a === "scroll") {
          await check();
          await send("scroll", s.dy);
        }
        if (a === "press") await send("press", s.text, signal);
        if (a === "key_down") await send("keyDown", s.text);
        if (a === "key_up") await send("keyUp", s.text);
        // Paced like the app, stopping once the foreground window changes. Each
        // character still goes through send(), so cancel and verify apply.
        if (a === "type" && windows)
          await typeWindowsText(
            s.text,
            { active: () => driver.active(), type: (c) => send("type", c) },
            check,
            pause,
            keyTarget,
          );
        else if (a === "type") {
          // One code point per helper on Linux, so focus, takeover and cancel
          // are checked before each one, and a cancel stops the running helper.
          const linux = platform === "linux";
          for (const chunk of linux
            ? [...s.text]
            : s.text.match(/.{1,60}/gsu)) {
            await check();
            await send("type", chunk, signal);
            await pause(12);
          }
        }
        await pause(slow ? 250 : 55);
      }
      return createToolResult(result, screenshots);
    } catch (error) {
      if (inputState.hasHeldInputs())
        await inputState.releaseAll(driver, last).catch(() => {});
      throw error;
    }
  }

  // verify(step, method) runs before every input and throws to stop the batch.
  // `bounds` is the geometry verify() checks the display against.
  async function act(steps, { signal, verify, bounds } = {}) {
    supported(steps);
    if (busy) throw Error("Paused · Another action is pending.");
    busy = true;
    try {
      return await execute(steps, signal, verify, bounds);
    } finally {
      busy = false;
    }
  }

  return {
    act,
    inputState,
    releaseAll: () => inputState.releaseAll(driver, lastPointer),
  };
}

module.exports = { createRunner, supported, toScreen };
