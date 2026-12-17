// Shared agent intelligence for autonomous multi-step desktop tasks:
// - Classifies recoverable validation/runtime errors so the model receives
//   exact feedback, corrects its parameters or target, and continues.
// - Never swallows physical manual takeover, cancellations, approval refusals,
//   or execution-integrity errors.
// - Prevents infinite retries of identical failing invalid actions without
//   imposing arbitrary turn-wide step or recovery ceilings.
const { actions, appNames } = require("./commands");

const safetyPatterns = [
  /^Cancelled$/i,
  /^Action cancelled$/i,
  /^Paused · You took control/i,
  /^Paused · Another action is pending/i,
  /^Paused · The pointer moved off target/i,
  /^Paused · Couldn[’']t confirm this button/i,
  /^Paused · Duplicate/i,
  /^Paused · The completed call changed/i,
  /^Windows blocked input/i,
  /^Allow Accessibility/i,
  /^No current screen/i,
  /^Pointer outside the primary display/i,
  /^Display changed/i,
];

function isSafetyStop(error) {
  if (!error) return false;
  if (error.name === "AbortError") return true;
  const message = String(error.message || "");
  return safetyPatterns.some((pattern) => pattern.test(message));
}

// Categorize errors that can be returned to the model safely (either before
// any desktop input executed, or after a clean non-destructive failure /
// target transition).
function classifyRecoverable(
  error,
  { steps, platform = process.platform } = {},
) {
  if (!error || isSafetyStop(error)) return null;
  const message = String(error.message || "").trim();
  if (!message) return null;

  const searchHint =
    platform === "darwin"
      ? "press primary+space, type the app name, and press enter"
      : "press meta, type the app name, and press enter";

  if (message === "Expected at least one action") {
    // Only recover an empty steps array; keep non-array malformed payloads
    // failing fast.
    if (!Array.isArray(steps)) return null;
    return {
      kind: "validation",
      key: "validation:empty",
      message:
        "No actions from that batch ran. Error: Expected at least one action. Provide one or more valid steps, or reply with your final answer if the task is finished.",
    };
  }
  if (message === "Unsupported app") {
    const requested = Array.isArray(steps)
      ? steps.find((s) => s?.action === "open")?.text
      : "";
    return {
      kind: "validation",
      key: "validation:app:" + String(requested || "").toLowerCase(),
      message: `No actions from that batch ran. Error: Unsupported app. Listed open names: ${appNames.join(", ")}. For any other app, ${searchHint}.`,
    };
  }
  if (message === "Unsupported shortcut") {
    const requested = Array.isArray(steps)
      ? steps.find((s) => s?.action === "press")?.text
      : "";
    return {
      kind: "validation",
      key: "validation:shortcut:" + String(requested || "").toLowerCase(),
      message:
        "No actions from that batch ran. Error: Unsupported shortcut. Use canonical chords like primary+c, ctrl+shift+t, alt+tab, enter, escape, tab, backspace, delete, space, left, right, up, down, home, end, pageup, pagedown, or meta.",
    };
  }
  if (message === "Unsupported action") {
    return {
      kind: "validation",
      key: "validation:action",
      message: `No actions from that batch ran. Error: Unsupported action. Valid actions: ${actions.join(", ")}.`,
    };
  }
  if (message === "Invalid position") {
    return {
      kind: "validation",
      key: "validation:position",
      message:
        "No actions from that batch ran. Error: Invalid position. Every x and y must be a finite number between 0 and 1000 (origin top left).",
    };
  }
  if (message === "Invalid region") {
    return {
      kind: "validation",
      key: "validation:region",
      message:
        "No actions from that batch ran. Error: Invalid region. For box, circle, line and screenshot regions, provide x/y plus positive w/h (width/height), not the opposite corner. Coordinates use the full-display 0–1000 grid; regions are clipped to the display edges.",
    };
  }
  if (message === "Invalid scroll amount") {
    return {
      kind: "validation",
      key: "validation:scroll",
      message:
        "No actions from that batch ran. Error: Invalid scroll amount. dy must be an integer between -3000 and 3000 (positive scrolls down).",
    };
  }
  if (message === "Invalid text") {
    return {
      kind: "validation",
      key: "validation:text",
      message:
        "No actions from that batch ran. Error: Invalid text. Provide a non-empty string up to 5000 characters.",
    };
  }
  if (message === "Record 1–15 seconds") {
    return {
      kind: "validation",
      key: "validation:record",
      message:
        "No actions from that batch ran. Error: Record 1–15 seconds. Recording length must be an integer from 1 to 15 seconds.",
    };
  }
  if (message === "Wait 0.1–5 seconds") {
    return {
      kind: "validation",
      key: "validation:wait",
      message:
        "No actions from that batch ran. Error: Wait 0.1–5 seconds. Wait duration must be a number between 0.1 and 5 seconds (or omit seconds for a short pause).",
    };
  }
  if (message === "Unsupported key") {
    return {
      kind: "validation",
      key: "validation:key",
      message:
        "No actions from that batch ran. Error: Unsupported key. key_down and key_up take a single key name such as shift, ctrl, alt, meta, primary, a-z, 0-9, enter, tab, space, escape, or arrow keys.",
    };
  }
  if (message === "Invalid mouse button") {
    return {
      kind: "validation",
      key: "validation:button",
      message:
        "No actions from that batch ran. Error: Invalid mouse button. Use left, right, or middle.",
    };
  }
  if (message === "Invalid drag destination") {
    return {
      kind: "validation",
      key: "validation:drag-to",
      message:
        "No actions from that batch ran. Error: Invalid drag destination. Provide to: {x, y} or to_x and to_y with numbers between 0 and 1000.",
    };
  }
  if (message === "Invalid drag duration") {
    return {
      kind: "validation",
      key: "validation:drag-duration",
      message:
        "No actions from that batch ran. Error: Invalid drag duration. duration_ms must be between 50 and 10000.",
    };
  }
  if (message === "Invalid drag points") {
    return {
      kind: "validation",
      key: "validation:drag-points",
      message:
        "No actions from that batch ran. Error: Invalid drag points. points must be an array of {x, y} coordinates between 0 and 1000.",
    };
  }
  if (/^Paused · The target changed/i.test(message)) {
    return {
      kind: "runtime",
      key: "runtime:target-changed",
      message:
        "The screen or focused window changed before the remaining actions ran, so the rest of that batch was stopped safely. Inspect the latest screenshot, reassess your target, and continue.",
    };
  }
  if (
    /was not found in a standard Windows installation\.$/i.test(message) ||
    /^Could not open /i.test(message)
  ) {
    return {
      kind: "runtime",
      key: "runtime:open:" + message,
      message: `Action failed: ${message} Try opening it via OS search (${searchHint}) or choose another approach.`,
    };
  }
  return null;
}

// Canonical step fingerprint for loop-awareness across consecutive rounds.
function stepFingerprint(step) {
  const { action } = step;
  if (
    action.includes("click") ||
    action === "mouse_down" ||
    action === "mouse_up"
  ) {
    const bx = Number.isFinite(step.x) ? Math.round(step.x / 20) : "cur";
    const by = Number.isFinite(step.y) ? Math.round(step.y / 20) : "cur";
    return `${action}:${step.button || "left"}:${bx},${by}`;
  }
  if (action === "drag") {
    const sx = Math.round(step.x / 20),
      sy = Math.round(step.y / 20),
      tx = Math.round(step.to_x / 20),
      ty = Math.round(step.to_y / 20);
    return `drag:${step.button || "left"}:${sx},${sy}->${tx},${ty}`;
  }
  if (action === "scroll") return `scroll:${Math.sign(step.dy || 0)}`;
  if (
    action === "type" ||
    action === "press" ||
    action === "open" ||
    action === "key_down" ||
    action === "key_up"
  )
    return `${action}:${step.text}`;
  return action;
}

const mutatingActions = new Set([
  "click",
  "double_click",
  "right_click",
  "drag",
  "mouse_down",
  "mouse_up",
  "type",
  "press",
  "key_down",
  "key_up",
  "scroll",
  "open",
]);

function batchFingerprint(steps) {
  const mutating = steps.filter((s) => mutatingActions.has(s.action));
  if (!mutating.length) return null;
  const scrollOnly = mutating.every((s) => s.action === "scroll");
  return {
    key: mutating.map(stepFingerprint).join("|"),
    scrollOnly,
  };
}

class AgentSession {
  constructor({
    maxSameConsecutive = 1,
    maxConsecutiveRecoveries = 6,
    platform = process.platform,
  } = {}) {
    this.maxSameConsecutive = maxSameConsecutive;
    this.maxConsecutiveRecoveries = maxConsecutiveRecoveries;
    this.platform = platform;
    this.consecutiveRecoveries = 0;
    this.consecutiveSame = new Map();
    this.history = [];
    this.noChangeStreak = 0;
  }

  // Decide whether an error can be returned to the model for self-correction.
  // Returns feedback text or null (caller should throw the original error).
  // Counters reset whenever an action batch completes, so long-running tasks
  // are never capped while identical consecutive invalid calls cannot loop forever.
  recover(error, steps) {
    const info = classifyRecoverable(error, {
      steps,
      platform: this.platform,
    });
    if (!info) return null;
    if (this.consecutiveRecoveries >= this.maxConsecutiveRecoveries)
      return null;
    const count = this.consecutiveSame.get(info.key) || 0;
    if (count >= this.maxSameConsecutive) return null;
    this.consecutiveRecoveries++;
    this.consecutiveSame.set(info.key, count + 1);
    return info.message;
  }

  // Record a completed batch, reset consecutive failure counters, and surface
  // non-blocking guidance if recent actions appear stuck without visible change.
  record(steps, resultText = "") {
    this.consecutiveRecoveries = 0;
    this.consecutiveSame.clear();

    const noChange = /No immediate visible change/i.test(resultText || "");
    const batch = batchFingerprint(steps);
    if (!batch) return {};

    if (noChange) this.noChangeStreak++;
    else this.noChangeStreak = 0;

    this.history.push({ ...batch, noChange });
    if (this.history.length > 8) this.history.shift();

    const len = this.history.length;
    const repeatedNoChange =
      len >= 2 &&
      !batch.scrollOnly &&
      this.history[len - 1].key === this.history[len - 2].key &&
      noChange;
    const oscillating =
      len >= 4 &&
      this.history[len - 1].key === this.history[len - 3].key &&
      this.history[len - 2].key === this.history[len - 4].key &&
      this.history[len - 1].key !== this.history[len - 2].key &&
      this.history[len - 1].noChange &&
      this.history[len - 2].noChange;

    if (repeatedNoChange || oscillating || this.noChangeStreak >= 3) {
      return {
        note: "Observation: recent actions repeated with no visible screen change. Inspect the latest screenshot closely, try a different target or approach if needed, or report to the user if the task is already complete or genuinely blocked.",
      };
    }

    return {};
  }
}

// Parse tool arguments safely from JSON string or an already-decoded plain
// object (used by some OpenAI-compatible gateways and local servers).
function parseToolArguments(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw !== "string") return undefined;
  return JSON.parse(raw);
}

// Extract a single JSON object from a local model reply that may be wrapped in
// a markdown code fence (```json ... ```). Never extracts partial/multiple blocks.
function extractJsonObject(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed);
    if (!fenced) return null;
    try {
      return JSON.parse(fenced[1].trim());
    } catch {
      return null;
    }
  }
}

// Wrap tool output with on-demand screenshots only when images were captured.
// Plain text results stay plain strings for full backward compatibility.
function createToolResult(text = "", screenshots = []) {
  const list = Array.isArray(screenshots)
    ? screenshots.filter((s) => s && typeof s.url === "string" && s.url)
    : [];
  if (!list.length) return text || "";
  return { text: text || "", screenshots: list };
}

function unpackToolResult(result) {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    return {
      text: typeof result.text === "string" ? result.text : "",
      screenshots: Array.isArray(result.screenshots)
        ? result.screenshots.filter(
            (s) => s && typeof s.url === "string" && s.url,
          )
        : [],
    };
  }
  return { text: typeof result === "string" ? result : "", screenshots: [] };
}

module.exports = {
  AgentSession,
  isSafetyStop,
  classifyRecoverable,
  parseToolArguments,
  extractJsonObject,
  createToolResult,
  unpackToolResult,
};
