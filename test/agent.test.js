const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const {
  AgentSession,
  isSafetyStop,
  parseToolArguments,
  extractJsonObject,
} = require("../app/agent");
const { validate, tool } = require("../app/commands");
const ChatCompletions = require("../app/chat-completions");
const { Subscription } = require("../app/codex");
const LocalVision = require("../app/local-vision");
const Live = require("../app/realtime");
const { Gemini } = require("../app/gemini");
const { Guard } = require("../app/controls/guard");
const { cost } = require("../app/controls/cost");
const { openWindowsChrome } = require("../app/windows-apps");
const { createOpen } = require("../app/headless/open");

test("safety stops, cancellations and manual takeovers are never recoverable", () => {
  const session = new AgentSession();
  const stopErrors = [
    Object.assign(Error("aborted"), { name: "AbortError" }),
    Error("Cancelled"),
    Error("Action cancelled"),
    Error("Paused · You took control. Ask again when ready."),
    Error("Paused · Another action is pending."),
    Error("Paused · The pointer moved off target. Ask again."),
    Error("Paused · Couldn’t confirm this button. No second click was sent."),
    Error("Paused · Duplicate tool request."),
    Error("Windows blocked input to an elevated window."),
    Error("Allow Accessibility in Settings to control apps."),
    Error("No current screen. Paused."),
  ];
  for (const error of stopErrors) {
    assert.equal(isSafetyStop(error), true, error.message);
    assert.equal(
      session.recover(error, [{ action: "click", x: 100, y: 100 }]),
      null,
      error.message,
    );
  }
});

test("schema and validate allow unlimited batch sizes while still validating every step", () => {
  assert.equal(tool.parameters.properties.steps.maxItems, undefined);
  const batch = Array.from({ length: 25 }, (_, i) => ({
    action: "click",
    x: (i * 37) % 1000,
    y: (i * 53) % 1000,
    effect: "none",
  }));
  const validated = validate(batch);
  assert.equal(validated.length, 25);

  // Even one invalid step in a large batch rejects the entire batch before running.
  const badBatch = [...batch, { action: "scroll", dy: 9000 }];
  assert.throws(() => validate(badBatch), /Invalid scroll amount/);
  assert.throws(() => validate([]), /Expected at least one action/);
  assert.throws(() => validate(null), /Expected at least one action/);
});

test("AgentSession recovers validation & target-change errors and resets counters after progress", () => {
  const session = new AgentSession({ platform: "win32" });

  // Recoverable validation errors explain that zero actions ran.
  const appFeedback = session.recover(Error("Unsupported app"), [
    { action: "open", text: "notion" },
  ]);
  assert.match(appFeedback, /No actions from that batch ran/);
  assert.match(appFeedback, /Unsupported app/);
  assert.match(appFeedback, /press meta/);

  // Identical consecutive invalid call is not retried infinitely.
  assert.equal(
    session.recover(Error("Unsupported app"), [
      { action: "open", text: "notion" },
    ]),
    null,
  );

  // Different validation errors still recover.
  assert.match(
    session.recover(Error("Invalid scroll amount"), [
      { action: "scroll", dy: 9000 },
    ]),
    /Invalid scroll amount/,
  );

  // Target-changed runtime error is recoverable so the AI reassesses on the new screen.
  const targetFeedback = session.recover(
    Error("Paused · The target changed. Ask again."),
    [{ action: "click", x: 100, y: 100 }],
  );
  assert.match(targetFeedback, /reassess your target/);

  // Non-array malformed steps fail fast instead of recovering.
  assert.equal(
    session.recover(Error("Expected at least one action"), null),
    null,
  );

  // Recording a successful batch resets consecutive failure counters for long-running tasks.
  session.record([{ action: "press", text: "meta" }], "The screen changed.");
  assert.match(
    session.recover(Error("Unsupported app"), [
      { action: "open", text: "notion" },
    ]),
    /Unsupported app/,
  );
});

test("AgentSession surfaces non-blocking observations for repeated no-change actions without halting", () => {
  const session = new AgentSession();
  const a = [{ action: "click", x: 100, y: 100 }];
  const noChange =
    "No immediate visible change near the click. Inspect the latest screenshot.";

  // First click with no visible change: no extra warning yet.
  assert.deepEqual(session.record(a, noChange), {});
  // Second identical click with no visible change: non-blocking observation note, no fatal halt.
  const obs = session.record(a, noChange);
  assert.match(obs.note, /Observation:/);
  assert.equal(obs.halt, undefined);

  // Legitimate repeated clicks when the screen DOES change (e.g. clicking Next in a wizard) stay quiet.
  const wizard = new AgentSession();
  for (let i = 0; i < 6; i++) {
    assert.deepEqual(wizard.record(a, "The screen changed."), {});
  }
});

test("commands.validate normalizes safe model aliases and numeric strings", () => {
  const steps = validate([
    {
      action: "doubleClick",
      x: "450",
      y: "320.5",
      effect: "NONE",
    },
    { action: "hotkey", text: "Ctrl + Shift + T", effect: "none" },
    { action: "write", text: "hello", effect: "none" },
    { action: "launch", text: "Windows Explorer", effect: "none" },
    { action: "sleep", seconds: "1.5", effect: "none" },
    { action: "scroll", dy: "-400", effect: "none" },
    { action: "press", text: "meta", effect: "none" },
  ]);
  assert.equal(steps[0].action, "double_click");
  assert.equal(steps[0].x, 450);
  assert.equal(steps[0].y, 320.5);
  assert.equal(steps[0].effect, "none");
  assert.equal(steps[1].action, "press");
  assert.equal(steps[1].text, "ctrl+shift+t");
  assert.equal(steps[2].action, "type");
  assert.equal(steps[3].action, "open");
  assert.equal(steps[3].text, "files");
  assert.equal(steps[4].action, "wait");
  assert.equal(steps[4].seconds, 1.5);
  assert.equal(steps[5].dy, -400);
  assert.equal(steps[6].text, "meta");

  assert.throws(
    () => validate([{ action: "click", x: "500px", y: 100 }]),
    /Invalid position/,
  );
  assert.throws(
    () => validate([{ action: "wait", seconds: 10 }]),
    /Wait 0\.1–5 seconds/,
  );
  assert.throws(
    () => validate([{ action: "wait", seconds: 0 }]),
    /Wait 0\.1–5 seconds/,
  );
});

test("parseToolArguments and extractJsonObject handle objects and fenced JSON", () => {
  assert.deepEqual(parseToolArguments({ steps: [{ action: "wait" }] }), {
    steps: [{ action: "wait" }],
  });
  assert.deepEqual(
    extractJsonObject('```json\n{"answer":"Done","steps":[]}\n```'),
    { answer: "Done", steps: [] },
  );
  assert.equal(extractJsonObject("not json at all"), null);
});

test("ChatCompletions runs >20 consecutive rounds, handles large batches, recovers errors & target changes, and stops on takeover", async () => {
  class Gateway extends ChatCompletions {
    static label = "NvidiaGateway";
    static endpoint = "https://example.test/v1/chat/completions";
  }

  // 1. 25 consecutive rounds + large 12-action batch + validation & target-change recovery.
  let round = 0;
  const payloads = [];
  const acted = [];
  const done = [];
  const errors = [];
  const bot = new Gateway(
    "key",
    {
      model: "vision",
      preferences: "",
      arm: () => {},
      cancel: () => {},
      status: () => {},
      frame: async () => "data:image/jpeg;base64,frame-" + round,
      act: async (steps) => {
        acted.push(steps);
        if (acted.length === 1) {
          throw Error("Paused · The target changed. Ask again.");
        }
        return "The screen changed.";
      },
      done: (text) => done.push(text),
      error: (msg) => errors.push(msg),
    },
    async (_, init) => {
      payloads.push(JSON.parse(init.body));
      round++;
      if (round === 1) {
        // Invalid app name using single-step object shorthand -> recovered cleanly
        return {
          ok: true,
          json: async () => ({
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  tool_calls: [
                    {
                      id: "call-1",
                      type: "function",
                      function: {
                        name: "desktop",
                        arguments: {
                          action: "open",
                          text: "notion",
                          effect: "none",
                        },
                      },
                    },
                  ],
                },
              },
            ],
          }),
        };
      }
      if (round <= 26) {
        const steps =
          round === 2
            ? Array.from({ length: 12 }, () => ({
                action: "press",
                text: "down",
                effect: "none",
              }))
            : [{ action: "scroll", dy: 120, effect: "none" }];
        return {
          ok: true,
          json: async () => ({
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  tool_calls: [
                    {
                      id: "call-" + round,
                      type: "function",
                      function: {
                        name: "desktop",
                        arguments: JSON.stringify({ steps }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              finish_reason: "stop",
              message: { role: "assistant", content: "Completed 25 rounds." },
            },
          ],
        }),
      };
    },
  );

  await bot.ask("Complete long multi-step task");
  assert.deepEqual(errors, []);
  assert.deepEqual(done, ["Completed 25 rounds."]);
  assert.equal(acted.length, 25);
  assert.equal(acted[0].length, 12);
  const toolMessages = payloads
    .at(-1)
    .messages.filter((m) => m.role === "tool");
  assert.match(toolMessages[0].content, /No actions from that batch ran/);
  assert.match(toolMessages[1].content, /reassess your target/);

  // 2. Physical manual takeover still aborts immediately without another model call.
  let calls = 0;
  const stopErrors = [];
  const stopped = new Gateway(
    "key",
    {
      model: "vision",
      preferences: "",
      arm: () => {},
      cancel: () => {},
      status: () => {},
      frame: async () => "data:image/jpeg;base64,frame",
      act: async () => {
        throw Error("Paused · You took control. Ask again when ready.");
      },
      done: () => assert.fail("should not finish"),
      error: (msg) => stopErrors.push(msg),
    },
    async () => {
      calls++;
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                tool_calls: [
                  {
                    id: "takeover-1",
                    type: "function",
                    function: {
                      name: "desktop",
                      arguments: JSON.stringify({
                        steps: [{ action: "press", text: "enter" }],
                      }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      };
    },
  );
  await stopped.ask("Submit");
  assert.equal(calls, 1);
  assert.deepEqual(stopErrors, [
    "Paused · You took control. Ask again when ready.",
  ]);
});

test("Codex Subscription runs >20 rounds, handles >8 actions, and recovers validation & target changes with fresh frames", async () => {
  const sent = [];
  class FakeServer {
    account() {
      return Promise.resolve(true);
    }
    request(method) {
      if (method === "model/list") {
        return Promise.resolve({
          data: [
            {
              model: "gpt-5.4",
              displayName: "GPT-5.4",
              inputModalities: ["text", "image"],
            },
          ],
        });
      }
      if (method === "thread/start")
        return Promise.resolve({ thread: { id: "thread-1" } });
      if (method === "turn/start")
        return Promise.resolve({ turn: { id: "turn-1" } });
      return Promise.resolve({});
    }
    send(msg) {
      sent.push(msg);
    }
    close() {}
  }

  let frameNo = 0;
  let actCount = 0;
  const errors = [];
  const done = [];
  const bot = new Subscription(
    "",
    {
      model: "gpt-5.4",
      preferences: "",
      arm: () => {},
      cancel: () => {},
      status: () => {},
      frame: async () =>
        "data:image/jpeg;base64," +
        Buffer.from("frame-" + ++frameNo).toString("base64"),
      act: async () => {
        actCount++;
        if (actCount === 1) {
          throw Error("Paused · The target changed. Ask again.");
        }
        return "The screen changed.";
      },
      done: (text) => done.push(text),
      error: (msg) => errors.push(msg),
    },
    FakeServer,
  );
  await bot.ask("Long Codex task");

  // 1. Validation error recovers cleanly with no actions executed.
  await bot.receive({
    id: 1,
    method: "item/tool/call",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      tool: "desktop",
      arguments: { steps: [{ action: "press", text: "ctrl+notakey" }] },
    },
  });
  assert.equal(sent.at(-1).result.success, false);
  assert.match(sent.at(-1).result.contentItems[0].text, /Unsupported shortcut/);

  // 2. Target-change error recovers with a fresh screenshot so Codex can reassess.
  await bot.receive({
    id: 2,
    method: "item/tool/call",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      tool: "desktop",
      arguments: { steps: [{ action: "click", x: 100, y: 100 }] },
    },
  });
  assert.equal(sent.at(-1).result.success, false);
  assert.match(sent.at(-1).result.contentItems[0].text, /reassess your target/);
  assert.equal(sent.at(-1).result.contentItems[1].type, "inputImage");

  // 3. Run 22 more consecutive tool rounds including a 10-step batch (past old 20-round & 8-step ceilings).
  for (let id = 3; id <= 24; id++) {
    const steps =
      id === 3
        ? Array.from({ length: 10 }, () => ({ action: "press", text: "down" }))
        : [{ action: "scroll", dy: 100 }];
    await bot.receive({
      id,
      method: "item/tool/call",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        tool: "desktop",
        arguments: { steps },
      },
    });
    assert.equal(sent.at(-1).result.success, true);
  }

  await bot.receive({
    method: "item/completed",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { type: "agentMessage", text: "All 24 rounds done." },
    },
  });
  await bot.receive({
    method: "turn/completed",
    params: {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed" },
    },
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(done, ["All 24 rounds done."]);
});

test("LocalVision runs >20 rounds, parses markdown-fenced JSON, and recovers runtime errors", async () => {
  let step = 0;
  const acted = [];
  const done = [];
  const errors = [];
  const bot = new LocalVision(
    "",
    {
      provider: "ollama",
      model: "qwen3-vl:4b",
      preferences: "",
      arm: () => {},
      cancel: () => {},
      status: () => {},
      frame: async () => "data:image/jpeg;base64,AAAA",
      act: async (steps) => {
        acted.push(steps);
        if (acted.length === 1) {
          throw Error(
            "Google Chrome was not found in a standard Windows installation.",
          );
        }
        return "The screen changed.";
      },
      done: (text) => done.push(text),
      error: (msg) => errors.push(msg),
    },
    async (url) => {
      if (url.endsWith("/api/show")) {
        return {
          ok: true,
          json: async () => ({ capabilities: ["vision"] }),
        };
      }
      step++;
      let content;
      if (step === 1) {
        content =
          '```json\n{"answer":"","steps":[{"action":"open","text":"chrome","effect":"none"}]}\n```';
      } else if (step <= 23) {
        content = JSON.stringify({
          answer: "",
          steps: [{ action: "press", text: "meta", effect: "none" }],
        });
      } else {
        content = '{"answer":"Finished 23 local rounds.","steps":[]}';
      }
      return {
        ok: true,
        json: async () => ({
          done: true,
          done_reason: "stop",
          message: { content },
        }),
      };
    },
  );
  await bot.ask("Long local task");
  assert.deepEqual(errors, []);
  assert.deepEqual(done, ["Finished 23 local rounds."]);
  assert.equal(acted.length, 23);
});

test("OpenAI Realtime runs >20 rounds and recovers validation errors without disconnecting", async () => {
  class FakeSocket extends EventEmitter {
    constructor() {
      super();
      this.readyState = 1;
      this.sent = [];
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close() {
      this.readyState = 3;
    }
  }
  const acted = [];
  const done = [];
  const errors = [];
  const bot = new Live(
    "sk-test",
    {
      preferences: "",
      arm: () => {},
      cancel: () => {},
      status: () => {},
      frame: async () => "data:image/jpeg;base64,AAAA",
      act: async (steps) => {
        acted.push(steps);
        return "The screen changed.";
      },
      done: (text) => done.push(text),
      error: (msg) => errors.push(msg),
    },
    FakeSocket,
  );
  await bot.ask("Long realtime task");
  const ws = bot.ws;

  // 1. Validation error recovers cleanly.
  await bot.receive({
    type: "response.done",
    response: {
      metadata: { turn: "1" },
      status: "completed",
      output: [
        {
          type: "function_call",
          name: "desktop",
          call_id: "rt-bad",
          arguments: JSON.stringify({
            steps: [{ action: "scroll", dy: 9000 }],
          }),
        },
      ],
    },
  });
  const toolOut = ws.sent.find(
    (m) =>
      m.item?.type === "function_call_output" && m.item.call_id === "rt-bad",
  );
  assert.match(toolOut.item.output, /Invalid scroll amount/);

  // 2. Execute 22 more consecutive rounds (past old 20-round ceiling).
  for (let i = 1; i <= 22; i++) {
    await bot.receive({
      type: "response.done",
      response: {
        metadata: { turn: "1" },
        status: "completed",
        output: [
          {
            type: "function_call",
            name: "desktop",
            call_id: "rt-" + i,
            arguments: JSON.stringify({
              steps: [{ action: "scroll", dy: 100 }],
            }),
          },
        ],
      },
    });
  }
  assert.equal(acted.length, 22);
  assert.deepEqual(errors, []);
  bot.close();
});

test("Gemini Live runs >20 rounds and recovers validation & target-change errors without closing", async (t) => {
  class FakeSocket extends EventEmitter {
    constructor() {
      super();
      this.readyState = 1;
      this.bufferedAmount = 0;
      this.sent = [];
      queueMicrotask(() => {
        this.emit("open");
        this.emit("message", JSON.stringify({ setupComplete: {} }));
      });
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close() {
      this.readyState = 3;
    }
  }
  const acted = [];
  const done = [];
  const errors = [];
  const bot = new Gemini(
    "AIzaTestKey",
    {
      provider: "gemini",
      model: "gemini-4-live",
      preferences: "",
      arm: () => {},
      cancel: () => {},
      status: () => {},
      frame: async () => "data:image/jpeg;base64,AAAA",
      act: async (steps) => {
        acted.push(steps);
        if (acted.length === 1) {
          throw Error("Paused · The target changed. Ask again.");
        }
        return "The screen changed.";
      },
      done: (text) => done.push(text),
      error: (msg) => errors.push(msg),
    },
    FakeSocket,
  );
  t.after(() => bot.close());
  await bot.ask("Long Gemini task");
  const ws = bot.ws;

  // 1. Validation error recovers cleanly.
  ws.emit(
    "message",
    JSON.stringify({
      toolCall: {
        functionCalls: [
          {
            id: "g-bad",
            name: "desktop",
            args: { steps: [{ action: "open", text: "notion" }] },
          },
        ],
      },
    }),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(ws.readyState, 1);
  assert.match(
    ws.sent.at(-1).toolResponse.functionResponses[0].response.output,
    /Unsupported app/,
  );
  ws.emit("message", JSON.stringify({ serverContent: { turnComplete: true } }));

  // 2. Run 22 consecutive rounds (first triggers target-change recovery, next 21 succeed).
  for (let i = 1; i <= 22; i++) {
    ws.emit(
      "message",
      JSON.stringify({
        toolCall: {
          functionCalls: [
            {
              id: "g-" + i,
              name: "desktop",
              args: {
                steps: [{ action: "click", x: 100 + i * 20, y: 200 }],
              },
            },
          ],
        },
      }),
    );
    await new Promise((r) => setImmediate(r));
    ws.emit(
      "message",
      JSON.stringify({ serverContent: { turnComplete: true } }),
    );
  }
  assert.equal(acted.length, 22);
  assert.deepEqual(errors, []);
  ws.emit("message", JSON.stringify({ serverContent: { turnComplete: true } }));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(done, ["Done"]);
});

test("Guard allows autonomous hover transitions, protects reviewed steps, and extends open poll", async () => {
  const delays = [];
  const frames = ["before", "before", "before"];
  const guard = new Guard({
    access: { run: async () => null, close: () => {} },
    bounds: () => ({ x: 0, y: 0, width: 1000, height: 1000 }),
    read: async () => frames.shift() ?? "after",
    approve: async () => true,
    patchMatches: (a, b) => a === b,
    delay: async (ms) => {
      delays.push(ms);
    },
    reviewMode: () => "never",
  });

  await guard.observe("before", false);
  const click = { action: "click", x: 100, y: 100 };
  const before = await guard.before(click, async () => {});
  // Autonomous (unreviewed) click does not fail on benign hover changes in recheck().
  frames.unshift("hovered");
  await guard.recheck(before, click);

  frames.length = 0;
  frames.push("before", "before");
  const out = await guard.after(click, false);
  assert.match(out, /No immediate visible change near the click/);
  assert.equal(guard.unverified, true);
  assert.equal(guard.unverifiedClick, true);

  // Once the delayed UI paint arrives in a new frame, unverified clears.
  await guard.observe("after", false);
  assert.equal(guard.unverified, false);
  assert.equal(guard.unverifiedClick, false);

  // Slow app open gets a second delayed poll (120ms then 280ms).
  delays.length = 0;
  frames.length = 0;
  frames.push("after", "after", "opened");
  const openStep = { action: "open", text: "chrome" };
  await guard.before(openStep, async () => {});
  const openOut = await guard.after(openStep, false);
  assert.deepEqual(delays, [120, 280]);
  assert.match(openOut, /The screen changed/);
  assert.equal(guard.unverified, false);
});

test("cost allows OS search shortcuts while protecting other meta chords", () => {
  const browser = { id: "chrome", name: "Chrome", browser: true };
  assert.equal(cost({ action: "press", text: "meta" }, { app: browser }), null);
  assert.equal(
    cost({ action: "press", text: "primary+space" }, { app: browser }),
    null,
  );
  assert.equal(
    cost({ action: "press", text: "meta+x" }, { app: browser }),
    "unknown",
  );
  assert.equal(
    cost({ action: "press", text: "meta+r" }, { app: browser }),
    "unknown",
  );
});

test("openWindowsChrome resolves fixed Windows install locations and headless open uses it", async () => {
  const expected =
    "C:\\Users\\alex\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe";
  const launched = [];
  const fakeSpawn = (file, args, opts) => {
    launched.push({ file, args, opts });
    const child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => child.emit("spawn"));
    return child;
  };

  await openWindowsChrome({
    env: {
      ProgramFiles: "C:\\Program Files",
      ProgramW6432: "C:\\Program Files",
      "ProgramFiles(x86)": "C:\\Program Files (x86)",
      LOCALAPPDATA: "C:\\Users\\alex\\AppData\\Local",
    },
    exists: (candidate) => candidate === expected,
    run: fakeSpawn,
  });
  assert.equal(launched.length, 1);
  assert.equal(launched[0].file, expected);
  assert.deepEqual(launched[0].args, []);

  await assert.rejects(
    openWindowsChrome({
      env: {
        ProgramFiles: "C:\\Program Files",
        LOCALAPPDATA: "C:\\Users\\alex\\AppData\\Local",
      },
      exists: () => false,
      run: fakeSpawn,
    }),
    (err) => {
      assert.equal(
        err.message,
        "Google Chrome was not found in a standard Windows installation.",
      );
      assert.ok(!err.message.includes("alex"));
      return true;
    },
  );

  let routed = false;
  const open = createOpen({
    platform: "win32",
    openChrome: async () => {
      routed = true;
    },
  });
  await open("chrome");
  assert.equal(routed, true);
});
