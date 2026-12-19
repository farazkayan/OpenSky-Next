const { quickCommand } = require("./languages");
const { shortcut } = require("./shortcuts");
const { windowsApps } = require("./windows-apps");
const folders = ["desktop", "downloads", "documents", "pictures", "videos"];
const programs = {
  calendar: ["Calendar", "outlookcal:"],
  mail: ["Mail", "mailto:"],
  calculator: ["Calculator", "calc.exe"],
  notes: ["Notes", "notepad.exe"],
  files: ["Finder", "explorer.exe"],
  browser: ["Safari", "https://www.google.com"],
  settings: ["System Settings", "ms-settings:"],
  music: ["Music", "spotify:"],
  camera: ["Photo Booth", "microsoft.windows.camera:"],
  spotify: ["Spotify", "spotify:"],
  chrome: ["Google Chrome", "chrome.exe"],
  slack: ["Slack", "slack:"],
  textedit: ["TextEdit", "notepad.exe"],
  notepad: ["TextEdit", "notepad.exe"],
};
const appNames = [...Object.keys(programs), ...folders];
if (process.platform === "win32") appNames.push(...windowsApps);
// Names models often use for the same programs.
const aliases = {
  safari: "browser",
  "web browser": "browser",
  "default browser": "browser",
  "google chrome": "chrome",
  "microsoft edge": "edge",
  "ms edge": "edge",
  "microsoft word": "word",
  "microsoft excel": "excel",
  "microsoft teams": "teams",
  "visual studio code": "vscode",
  "vs code": "vscode",
  finder: "files",
  "file explorer": "files",
  "windows explorer": "files",
  "system settings": "settings",
  "system preferences": "settings",
  "photo booth": "camera",
  "apple music": "music",
};
// "Chrome", "Google Chrome.app" and "Safari" mean listed programs.
function appName(text) {
  const name = text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\.app$/, "");
  return Object.hasOwn(aliases, name) ? aliases[name] : name;
}
// Every desktop driver accepts these chords.
const chordPattern =
  "(?:meta|(?:(?:primary|ctrl|alt|shift|meta)\\s*\\+\\s*){0,4}(?:[a-z0-9,./=[\\]-]|space|enter|tab|escape|backspace|delete|home|end|left|right|up|down|pageup|pagedown))";
const chordOnly = new RegExp("^" + chordPattern + "$", "i");
// Models and people spell the same keys many ways. Map every alias onto a
// canonical chord the drivers and chordPattern already accept.
const aliasKeys = {
  control: "ctrl",
  ctl: "ctrl",
  cmd: "primary",
  command: "primary",
  win: "meta",
  windows: "meta",
  super: "meta",
  os: "meta",
  gui: "meta",
  option: "alt",
  opt: "alt",
  return: "enter",
  cr: "enter",
  esc: "escape",
  del: "delete",
  bs: "backspace",
  spacebar: "space",
  "space bar": "space",
  arrowup: "up",
  arrow_up: "up",
  "arrow up": "up",
  arrowdown: "down",
  arrow_down: "down",
  "arrow down": "down",
  arrowleft: "left",
  arrow_left: "left",
  "arrow left": "left",
  arrowright: "right",
  arrow_right: "right",
  "arrow right": "right",
  pgup: "pageup",
  page_up: "pageup",
  "page up": "pageup",
  prior: "pageup",
  pgdn: "pagedown",
  page_down: "pagedown",
  "page down": "pagedown",
  next: "pagedown",
  equal: "=",
  equals: "=",
  minus: "-",
  dash: "-",
  hyphen: "-",
  comma: ",",
  period: ".",
  dot: ".",
  slash: "/",
  forwardslash: "/",
  bracketleft: "[",
  leftbracket: "[",
  bracketright: "]",
  rightbracket: "]",
};
// Empty components stay in the result so chordOnly and the drivers reject
// "+delete", "ctrl++a" and "ctrl+enter+" instead of dropping them. A literal
// plus stays unsupported: unshifted "=" types "=" on a US layout.
function normalizeShortcut(value) {
  return value
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\s*\+\s*/g, "+")
    .split("+")
    .map((part) => (Object.hasOwn(aliasKeys, part) ? aliasKeys[part] : part))
    .join("+");
}

// Workflows also accept these prefixes but their values are case-sensitive.
function withoutCommandPrefix(input) {
  return input
    .replace(/^(?:hey,?\s+)?open\s*sky,?\s+/i, "")
    .replace(/^(?:please,?\s+)?(?:can|could)\s+you\s+/i, "")
    .replace(/^please,?\s+/i, "");
}
function spoken(input) {
  const text = input
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/, "")
    .trim()
    .replace(/\s+/g, " ");
  return withoutCommandPrefix(text).replace(/,? please$/, "");
}
const chineseCommands = (language = "auto") =>
  ["auto", "zh", "zh-Hans", "zh-Hant"].includes(language);
const arrows = { 左: "left", 右: "right", 上: "up", 下: "down" };

function local(input, language, platform = process.platform) {
  const typed = /^type ([\s\S]+)$/i.exec(input.trimStart());
  if (typed && typed[1].trim()) return { action: "type", text: typed[1] };
  const label = /^label ([\s\S]+)$/i.exec(input.trim());
  if (label) return { action: "label", text: label[1], x: 500, y: 400 };
  if (chineseCommands(language)) {
    if (
      /^(?:打开|打開|开启|開啟) *(?:Google +)?Chrome[。！.!]?$/i.test(
        input.trim(),
      )
    )
      return { action: "open", text: "chrome" };
    const arrow = /^按下?向([左右上下])[键鍵][。！.!]?$/.exec(input.trim());
    if (arrow) return { action: "press", text: arrows[arrow[1]] };
  }
  const text = spoken(input);
  // "Open up Safari", "open the calculator app" and "open my pictures folder".
  const open =
    /^open (?:up )?(?:(?:my|the) )?([a-z ]+?)(?: (app|folder))?$/.exec(text);
  if (open) {
    const name = appName(open[1]);
    const kind = open[2];
    if (
      (kind !== "app" && folders.includes(name)) ||
      (kind !== "folder" &&
        (Object.hasOwn(programs, name) ||
          (platform === "win32" && windowsApps.includes(name))))
    )
      return { action: "open", text: name };
  }
  const step = shortcut(text, platform);
  if (step) return step;
  // Keep punctuation keys (press primary+.) intact and accept key aliases.
  // Normalize and validate each candidate in order: the raw text, then
  // prefixes stripped with the literal period kept, then the spoken form.
  // An invalid candidate falls through, so negations and added actions that
  // merely contain "press ..." stay rejected.
  const key = /^press ([\s\S]+)$/i;
  const spaced = input.trim().replace(/\s+/g, " ");
  for (const candidate of [input.trim(), withoutCommandPrefix(spaced), text]) {
    const chord = key.exec(candidate);
    if (!chord) continue;
    // Speech often omits the plus signs. Only split leading modifiers,
    // leaving names like "page down" and the model's grammar intact.
    let press = normalizeShortcut(chord[1]);
    if (!press.includes("+") && press.includes(" ")) {
      const words = press.split(" ");
      const modifiers = [];
      while (modifiers.length < 4 && words.length > 1) {
        const key = normalizeShortcut(words[0]);
        if (!/^(primary|ctrl|alt|shift|meta)$/.test(key)) break;
        modifiers.push(key);
        words.shift();
      }
      press = [...modifiers, normalizeShortcut(words.join(" "))].join("+");
    }
    if (chordOnly.test(press)) return { action: "press", text: press };
  }
  if (text === "click") return { action: "click" };
  const record = /^record (\d+)(?: seconds?)?$/.exec(text);
  if (record) return { action: "record", seconds: +record[1] };
  return quickCommand(input, language);
}

// Only exact, single navigation commands can bypass a ChatGPT turn.
function navigation(step) {
  return (
    step?.action === "scroll" ||
    step?.action === "open" ||
    (step?.action === "press" &&
      /^(?:primary\+[0-9tfl=-]|ctrl\+(?:shift\+)?tab|pageup|pagedown|left|right|up|down)$/.test(
        step.text,
      ))
  );
}

// Resolve a short follow-up only after a successful local scroll. Never infer
// clicks, target coordinates, or a direction from a model's previous actions.
class LocalCommands {
  constructor(now = () => performance.now()) {
    this.now = now;
  }
  reset() {
    this.previous = null;
  }
  match(input, language) {
    const step = this.peek(input, language);
    this.reset();
    return step;
  }
  // The same answer, without using up the follow-up.
  peek(input, language = "auto") {
    const { previous } = this;
    if (
      previous &&
      this.now() - previous.at < 15000 &&
      (/^(?:a little more|a bit more|scroll a little more)$/.test(
        spoken(input),
      ) ||
        (chineseCommands(language) &&
          /^(?:再滚动一点|再滾動一點|再捲動一點)[。！？.!?]?$/.test(
            input.trim(),
          )))
    )
      return { action: "scroll", dy: previous.direction * 200 };
    return local(input, language);
  }
  completed(step) {
    if (step.action === "scroll" && step.dy)
      this.previous = { at: this.now(), direction: Math.sign(step.dy) };
  }
}
const mouseButtons = ["left", "right", "middle"];
const singleKeyOnly =
  /^(?:primary|ctrl|alt|shift|meta|[a-z0-9,./=[\]-]|space|enter|tab|escape|backspace|delete|home|end|left|right|up|down|pageup|pagedown)$/i;
const actions = [
  "open",
  "move",
  "mouse_move",
  "click",
  "double_click",
  "right_click",
  "drag",
  "mouse_down",
  "mouse_up",
  "scroll",
  "press",
  "key_down",
  "key_up",
  "type",
  "screenshot",
  "label",
  "point",
  "box",
  "circle",
  "line",
  "copy_region",
  "record",
  "wait",
];
const { effects } = require("./controls/cost");
const number = { type: "number", minimum: 0, maximum: 1000 };
const pointSchema = {
  type: "object",
  required: ["x", "y"],
  properties: { x: number, y: number },
};
const tool = {
  type: "function",
  name: "desktop",
  description:
    "Perform ordered desktop actions, including screenshots, smooth drags, marks and mouse/key holds. Positions and dimensions use a 0–1000 grid across the entire shared display (origin top left), including after a cropped screenshot. For rectangles, circles/ovals, lines and screenshots, x/y are the top-left corner and w/h are positive width/height, not the bottom-right coordinate. A region may be supplied flat or in region: {x,y,w,h}; regions are clipped to the screen edges. Use circle to draw an oval outline, box for a rectangle, line for a line and label for a pointer label. For a named button or control, prefer point with its exact visible name: Opensky anchors it to native accessibility bounds instead of estimating coordinates.",
  parameters: {
    type: "object",
    required: ["steps"],
    properties: {
      steps: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          required: ["action", "effect"],
          properties: {
            action: { type: "string", enum: actions },
            x: {
              ...number,
              description: "Left coordinate from 0 to 1000 on the full display.",
            },
            y: {
              ...number,
              description: "Top coordinate from 0 to 1000 on the full display.",
            },
            w: {
              ...number,
              description:
                "Positive width in the same 0–1000 display grid, measured from x.",
            },
            h: {
              ...number,
              description:
                "Positive height in the same 0–1000 display grid, measured from y.",
            },
            width: number,
            height: number,
            x2: number,
            y2: number,
            region: {
              type: "object",
              description:
                "Optional rectangle geometry. Supports x, y, w, h or x, y, width, height; x2 and y2 may specify the opposite corner.",
              properties: {
                x: number,
                y: number,
                w: number,
                h: number,
                width: number,
                height: number,
                x2: number,
                y2: number,
              },
            },
            to_x: number,
            to_y: number,
            from: pointSchema,
            to: pointSchema,
            points: {
              type: "array",
              items: pointSchema,
              description:
                "Optional intermediate drag waypoints [{x, y}] in 0–1000 coordinates.",
            },
            button: {
              type: "string",
              enum: mouseButtons,
              description:
                "Mouse button for drag, mouse_down, or mouse_up. Defaults to left.",
            },
            duration_ms: {
              type: "number",
              minimum: 50,
              maximum: 10000,
              description:
                "Drag duration in milliseconds (50–10000). Defaults to 400.",
            },
            text: {
              type: "string",
              description:
                "Literal typing, label text, exact visible control name for point, shortcut, single key for key_down/key_up, or app name: " +
                appNames.join(", "),
            },
            dy: {
              type: "integer",
              description: "Scroll amount. Positive down.",
            },
            seconds: {
              type: "number",
              description:
                "Recording length (1–15s) or wait duration (0.1–5s).",
            },
            effect: {
              type: "string",
              enum: effects,
              description:
                "What this step itself causes. pay: buys, books or orders. delete: removes anything. send: sends, posts, publishes or shares. move: moves or renames files. run: runs a command. agree: accepts terms, installs or grants access. Otherwise none. Opensky asks the person first.",
            },
          },
        },
      },
    },
  },
};
const actionAliases = {
  point_at: "point",
  doubleclick: "double_click",
  "double-click": "double_click",
  "double click": "double_click",
  rightclick: "right_click",
  "right-click": "right_click",
  "right click": "right_click",
  copyregion: "copy_region",
  "copy-region": "copy_region",
  "copy region": "copy_region",
  mousedown: "mouse_down",
  "mouse-down": "mouse_down",
  "mouse down": "mouse_down",
  mouseup: "mouse_up",
  "mouse-up": "mouse_up",
  "mouse up": "mouse_up",
  mousemove: "mouse_move",
  "mouse-move": "mouse_move",
  "mouse move": "mouse_move",
  keydown: "key_down",
  "key-down": "key_down",
  "key down": "key_down",
  keyup: "key_up",
  "key-up": "key_up",
  "key up": "key_up",
  drag_and_drop: "drag",
  "drag-and-drop": "drag",
  "drag and drop": "drag",
  capture: "screenshot",
  take_screenshot: "screenshot",
  capture_screen: "screenshot",
  screen_capture: "screenshot",
  key: "press",
  hotkey: "press",
  shortcut: "press",
  keypress: "press",
  input: "type",
  write: "type",
  launch: "open",
  sleep: "wait",
  pause: "wait",
};
const numericString = /^-?\d+(?:\.\d+)?$/;
function normalizeNumber(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return numericString.test(trimmed) ? Number(trimmed) : value;
}
function validCoord(n) {
  return Number.isFinite(n) && n >= 0 && n <= 1000;
}
function normalizeStep(step) {
  if (!step || typeof step !== "object") return;
  if (typeof step.action === "string") {
    const raw = step.action.trim().toLowerCase().replace(/\s+/g, " ");
    step.action = Object.hasOwn(actionAliases, raw) ? actionAliases[raw] : raw;
  }
  if (typeof step.effect === "string")
    step.effect = step.effect.trim().toLowerCase();
  if (typeof step.button === "string")
    step.button = step.button.trim().toLowerCase();
  if (
    ["box", "circle", "line", "copy_region", "screenshot"].includes(
      step.action,
    )
  ) {
    const region =
      step.region && typeof step.region === "object" ? step.region : {};
    for (const field of ["x", "y", "w", "h"]) {
      if (step[field] == null && region[field] != null)
        step[field] = region[field];
    }
    if (step.w == null) step.w = step.width ?? region.width;
    if (step.h == null) step.h = step.height ?? region.height;
    if (step.x2 == null && region.x2 != null) step.x2 = region.x2;
    if (step.y2 == null && region.y2 != null) step.y2 = region.y2;
    if (step.w == null && step.x2 != null && step.x != null)
      step.w = Number(step.x2) - Number(step.x);
    if (step.h == null && step.y2 != null && step.y != null)
      step.h = Number(step.y2) - Number(step.y);
  }
  if (step.action === "drag") {
    if (step.from && typeof step.from === "object") {
      if (step.x == null && step.from.x != null) step.x = step.from.x;
      if (step.y == null && step.from.y != null) step.y = step.from.y;
    }
    if (step.x == null && step.from_x != null) step.x = step.from_x;
    if (step.y == null && step.from_y != null) step.y = step.from_y;
    if (step.to && typeof step.to === "object") {
      if (step.to_x == null && step.to.x != null) step.to_x = step.to.x;
      if (step.to_y == null && step.to.y != null) step.to_y = step.to.y;
    }
  }
  if (
    (step.action === "key_down" || step.action === "key_up") &&
    step.text == null &&
    typeof step.key === "string"
  ) {
    step.text = step.key;
  }
  for (const field of [
    "x",
    "y",
    "w",
    "h",
    "width",
    "height",
    "x2",
    "y2",
    "to_x",
    "to_y",
    "dy",
    "seconds",
    "duration_ms",
  ]) {
    if (step[field] != null) step[field] = normalizeNumber(step[field]);
  }
  if (
    ["box", "circle", "line", "copy_region", "screenshot"].includes(
      step.action,
    )
  ) {
    // Normalize reversed corners, then clip the region to the shared display.
    // This keeps a slightly overhanging outline usable instead of rejecting it.
    for (const [position, size] of [["x", "w"], ["y", "h"]]) {
      const start = step[position];
      const extent = step[size];
      if (!Number.isFinite(start) || !Number.isFinite(extent)) continue;
      const first = Math.min(start, start + extent);
      const last = Math.max(start, start + extent);
      const clippedStart = Math.max(0, first);
      const clippedEnd = Math.min(1000, last);
      step[position] = clippedStart;
      step[size] = Math.max(0, clippedEnd - clippedStart);
    }
  }
  if (Array.isArray(step.points)) {
    step.points = step.points.map((pt) =>
      pt && typeof pt === "object"
        ? { x: normalizeNumber(pt.x), y: normalizeNumber(pt.y) }
        : pt,
    );
  }
}
function validate(steps) {
  if (!Array.isArray(steps) || !steps.length)
    throw Error("Expected at least one action");
  for (const s of steps) {
    normalizeStep(s);
    if (!s || !actions.includes(s.action)) throw Error("Unsupported action");
    const { action: a, x, y, w, h } = s;
    if (
      [
        "open",
        "type",
        "press",
        "label",
        "point",
        "key_down",
        "key_up",
      ].includes(a) &&
      (typeof s.text !== "string" || !s.text || s.text.length > 5000)
    )
      throw Error("Invalid text");
    if (a === "open") {
      const name = appName(s.text);
      if (!appNames.includes(name)) throw Error("Unsupported app");
      s.text = name;
    }
    if (a === "press") {
      s.text = normalizeShortcut(s.text);
      if (!chordOnly.test(s.text)) throw Error("Unsupported shortcut");
    }
    if (a === "key_down" || a === "key_up") {
      s.text = normalizeShortcut(s.text);
      if (!singleKeyOnly.test(s.text)) throw Error("Unsupported key");
    }
    if (a === "scroll" && (!Number.isInteger(s.dy) || Math.abs(s.dy) > 3000))
      throw Error("Invalid scroll amount");
    if (
      a === "record" &&
      (!Number.isInteger(s.seconds) || s.seconds < 1 || s.seconds > 15)
    )
      throw Error("Record 1–15 seconds");
    if (
      a === "wait" &&
      s.seconds != null &&
      (!Number.isFinite(s.seconds) || s.seconds <= 0 || s.seconds > 5)
    )
      throw Error("Wait 0.1–5 seconds");
    if (["drag", "mouse_down", "mouse_up"].includes(a)) {
      if (s.button == null) s.button = "left";
      else if (!mouseButtons.includes(s.button))
        throw Error("Invalid mouse button");
    }
    if (a === "drag") {
      if (![x, y].every(validCoord)) throw Error("Invalid position");
      if (![s.to_x, s.to_y].every(validCoord))
        throw Error("Invalid drag destination");
      if (s.duration_ms == null) s.duration_ms = 400;
      else if (
        !Number.isFinite(s.duration_ms) ||
        s.duration_ms < 50 ||
        s.duration_ms > 10000
      )
        throw Error("Invalid drag duration");
      if (s.points != null) {
        if (
          !Array.isArray(s.points) ||
          s.points.some(
            (pt) =>
              !pt ||
              typeof pt !== "object" ||
              !validCoord(pt.x) ||
              !validCoord(pt.y),
          )
        )
          throw Error("Invalid drag points");
      }
    }
    if (
      [
        "move",
        "mouse_move",
        "label",
        "line",
        "box",
        "circle",
        "copy_region",
      ].includes(
        a,
      ) ||
      x != null ||
      y != null
    ) {
      if (![x, y].every(validCoord)) throw Error("Invalid position");
    }
    if (
      ["box", "circle", "line", "copy_region"].includes(a) &&
      ![w, h].every((n) => Number.isFinite(n) && n > 0)
    )
      throw Error("Invalid region");
    if (a === "screenshot") {
      const hasRegion = [x, y, w, h].some((v) => v != null);
      if (hasRegion) {
        if (
          ![x, y].every(validCoord) ||
          ![w, h].every((n) => Number.isFinite(n) && n > 0)
        )
          throw Error("Invalid region");
      }
    }
  }
  return steps;
}
module.exports = {
  chineseCommands,
  spoken,
  withoutCommandPrefix,
  local,
  navigation,
  normalizeShortcut,
  LocalCommands,
  programs,
  folders,
  actions,
  mouseButtons,
  singleKeyOnly,
  appNames,
  validate,
  tool,
};
