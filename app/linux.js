// Linux input is deliberately unprivileged. Never interpolate a prompt into a shell.
const { execFile, spawn } = require("node:child_process");
const { homedir } = require("node:os");
const { gnome, isGnomeWayland } = require("./gnome");
const { normalizeShortcut } = require("./commands");
const { waylandCommands, scrollSteps } = require("./wayland");

function run(file, args, stdin, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        encoding: "buffer",
        timeout: 6000,
        maxBuffer: 48 * 1024 * 1024,
        signal,
      },
      (error, out) => {
        // execFile reports an abort before the helper exits. Its key events
        // must finish before the caller can safely release a partial chord.
        if (signal?.aborted && error?.code === "ABORT_ERR")
          return child.once("close", () => reject(signal.reason));
        if (signal?.aborted) return reject(signal.reason);
        if (error)
          return reject(
            Error(
              error.code === "ENOENT"
                ? "Install " + file + " to use this command."
                : file + " failed. Check your desktop session and permissions.",
            ),
          );
        resolve(out);
      },
    );
    // The clipboard owner outlives wl-copy and inherits its stderr pipe.
    if (file === "wl-copy") child.stderr.destroy();
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });
}
const symbols = {
  enter: "Return",
  tab: "Tab",
  backspace: "BackSpace",
  space: "space",
  escape: "Escape",
  delete: "Delete",
  home: "Home",
  end: "End",
  left: "Left",
  up: "Up",
  down: "Down",
  right: "Right",
  pageup: "Prior",
  pagedown: "Next",
  "-": "minus",
  "=": "equal",
  ",": "comma",
  ".": "period",
  "/": "slash",
  "[": "bracketleft",
  "]": "bracketright",
};
const modifiers = {
  ctrl: "ctrl",
  primary: "ctrl",
  alt: "alt",
  shift: "shift",
  meta: "super",
};
const x11HoldModifiers = {
  ctrl: "Control_L",
  primary: "Control_L",
  alt: "Alt_L",
  shift: "Shift_L",
  meta: "Super_L",
};
function x11Button(button) {
  if (button === "right") return "3";
  if (button === "middle") return "2";
  return "1";
}
function singleX11Key(value) {
  const name = normalizeShortcut(value);
  if (Object.hasOwn(x11HoldModifiers, name)) return x11HoldModifiers[name];
  if (Object.hasOwn(symbols, name)) return symbols[name];
  if (/^[a-z0-9]$/.test(name)) return name;
  throw Error("Unsupported key");
}
function chord(value) {
  const parts = normalizeShortcut(value)
    .split("+")
    .map((s) => s.trim());
  const key = parts.pop();
  if (
    parts.length > 4 ||
    parts.some((k) => !Object.hasOwn(modifiers, k)) ||
    (!/^[a-z0-9]$/.test(key) && !Object.hasOwn(symbols, key))
  )
    throw Error("Unsupported shortcut");
  return { mods: parts.map((k) => modifiers[k]), key: symbols[key] || key };
}
const apps = {
  files: ["xdg-open", homedir()],
  browser: ["xdg-open", "https://www.google.com"],
  mail: ["xdg-email"],
  calculator: ["gnome-calculator"],
  calendar: ["gnome-calendar"],
  notes: ["obsidian"],
  chrome: ["chromium"],
  music: ["spotify"],
  spotify: ["spotify"],
  slack: ["slack"],
  camera: ["snapshot"],
  settings: ["omarchy-menu"],
  textedit: ["gnome-text-editor"],
  notepad: ["gnome-text-editor"],
};
const gnomeApps = { ...apps, settings: ["gnome-control-center"] };
function launch(name, list = apps) {
  if (!Object.hasOwn(list, name)) throw Error("Unknown Linux application");
  const [bin, ...args] = list[name];
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: "ignore", detached: true });
    child.once("error", () =>
      reject(Error("Could not open " + bin + ". Is it installed?")),
    );
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}
function linux(env = process.env, exec = run) {
  if (isGnomeWayland(env)) {
    const driver = gnome();
    return {
      ...driver,
      launch: (name) => launch(name, gnomeApps),
      async press(value) {
        const names = normalizeShortcut(value).split("+");
        chord(names.join("+"));
        await driver.press(names);
      },
      async keyDown(value) {
        const name = normalizeShortcut(value);
        singleX11Key(name);
        await driver.keyDown(name);
      },
      async keyUp(value) {
        const name = normalizeShortcut(value);
        singleX11Key(name);
        await driver.keyUp(name);
      },
    };
  }
  const hypr = Boolean(env.HYPRLAND_INSTANCE_SIGNATURE);
  function supported() {
    if (!hypr && env.WAYLAND_DISPLAY)
      throw Error("Input requires GNOME, Hyprland or an X11 session.");
  }
  async function dispatch(expr) {
    const output = await exec("hyprctl", ["dispatch", expr]);
    if (output.toString().trim() !== "ok")
      throw Error("Hyprland rejected the action. Check your Hyprland version.");
  }
  return {
    hypr,
    wayland: waylandCommands(env, exec),
    launch,
    typing: () => false,
    // Ask X for the actual input focus. A window manager's active window
    // can lag behind it, and the focused child may have no WM_CLASS.
    keyboardTarget:
      env.WAYLAND_DISPLAY || hypr
        ? undefined
        : async (signal) => {
            const id = (
              await exec("xdotool", ["getwindowfocus", "-f"], undefined, signal)
            )
              .toString()
              .trim();
            // X11 reserves None (0) and PointerRoot (1) for non-window focus.
            return /^[1-9]\d{0,9}$/.test(id) &&
              Number(id) > 1 &&
              Number(id) <= 0xffffffff
              ? id
              : null;
          },
    async release() {
      if (hypr) await dispatch("hl.dsp.focus({ last = true })");
    },
    async cursor() {
      const { x, y } = JSON.parse(await exec("hyprctl", ["-j", "cursorpos"]));
      if (!Number.isFinite(x) || !Number.isFinite(y))
        throw Error("Cannot read the Hyprland pointer.");
      return { x, y };
    },
    async monitor() {
      const monitors = JSON.parse(await exec("hyprctl", ["-j", "monitors"]));
      if (monitors.length !== 1)
        throw Error(
          "Hyprland control currently requires a single active output.",
        );
      const { x, y, width, height, scale, transform, name } = monitors[0];
      const rotated = transform % 2 === 1;
      return {
        name,
        x,
        y,
        width: Math.round((rotated ? height : width) / scale),
        height: Math.round((rotated ? width : height) / scale),
      };
    },
    async screenshot(output) {
      return exec("grim", ["-o", output, "-t", "png", "-l", "1", "-"]);
    },
    async move({ x, y }) {
      supported();
      if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y))
        throw Error("Invalid pointer coordinates.");
      if (hypr)
        return dispatch("hl.dsp.cursor.move({ x = " + x + ", y = " + y + " })");
      await exec("xdotool", ["mousemove", String(x), String(y)]);
    },
    async mouseDown(_, button = "left") {
      supported();
      if (hypr)
        throw Error("Mouse hold and drag are not supported on Hyprland yet.");
      await exec("xdotool", ["mousedown", x11Button(button)]);
    },
    async mouseUp(_, button = "left") {
      supported();
      if (hypr)
        throw Error("Mouse hold and drag are not supported on Hyprland yet.");
      await exec("xdotool", ["mouseup", x11Button(button)]);
    },
    async click(_, button, count) {
      supported();
      if (hypr) {
        for (let i = 0; i < count; i++)
          await exec("wlrctl", ["pointer", "click", button]);
      } else
        await exec("xdotool", [
          "click",
          "--repeat",
          String(count),
          x11Button(button),
        ]);
    },
    async scroll(dy) {
      supported();
      if (!dy) return;
      const steps = scrollSteps(dy);
      if (hypr) await exec("wlrctl", ["pointer", "scroll", String(steps), "0"]);
      else
        await exec("xdotool", [
          "click",
          "--repeat",
          String(Math.abs(steps)),
          "--delay",
          "12",
          dy > 0 ? "5" : "4",
        ]);
    },
    async keyDown(value, signal) {
      supported();
      signal?.throwIfAborted();
      if (hypr) throw Error("Key hold is not supported on Hyprland yet.");
      await exec(
        "xdotool",
        ["keydown", singleX11Key(value)],
        undefined,
        signal,
      );
    },
    async keyUp(value) {
      supported();
      if (hypr) throw Error("Key hold is not supported on Hyprland yet.");
      await exec("xdotool", ["keyup", singleX11Key(value)]);
    },
    async press(value, signal) {
      supported();
      signal?.throwIfAborted();
      const { mods, key } = chord(value);
      if (hypr) {
        const wtypeMods = mods.map((m) => (m === "super" ? "logo" : m));
        await exec("wtype", [
          ...wtypeMods.flatMap((m) => ["-M", m]),
          "-k",
          key,
          ...wtypeMods.reverse().flatMap((m) => ["-m", m]),
        ]);
        return;
      }
      try {
        await exec(
          "xdotool",
          ["key", "--clearmodifiers", [...mods, key].join("+")],
          undefined,
          signal,
        );
      } catch (error) {
        // Stop can land between key down and key up. Only release keys in
        // this shortcut, in reverse order, without the cancelled signal.
        if (signal?.aborted)
          await exec("xdotool", ["keyup", key, ...mods.reverse()]);
        throw error;
      }
    },
    async type(text, signal) {
      supported();
      if (hypr) await exec("wtype", ["-"], text, signal);
      else
        await exec(
          "xdotool",
          ["type", "--delay", "0", "--file", "-"],
          text,
          signal,
        );
    },
  };
}
module.exports = { linux, chord };
