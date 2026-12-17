const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { setImmediate: flush } = require("node:timers/promises");

const { validate, tool } = require("../app/commands");
const normalizeStep = (step) => validate([step])[0];
const { createToolResult, unpackToolResult } = require("../app/agent");
const { needsReview, mutates } = require("../app/controls/guard");
const {
  InputState,
  buildDragPath,
  normalizedToLogical,
  logicalToPhysical,
  normalizedRegionToPixels,
} = require("../app/controls/input-state");
const { windowsTyping } = require("../app/input-guard");
const { linux } = require("../app/linux");
const { createRunner, toScreen } = require("../app/headless/runner");
const { bindTarget } = require("../app/headless/target");
const { CustomGateway } = require("../app/vercel");
const { input: openaiInput } = require("../app/openai");
const { Gemini } = require("../app/gemini");
const {
  google: googleWire,
  router: routerWire,
} = require("../app/gemini-wire");
const { Subscription } = require("../app/codex");
const Live = require("../app/realtime");
const LocalVision = require("../app/local-vision");

const JPEG_A = "data:image/jpeg;base64,QUFB";
const JPEG_B = "data:image/jpeg;base64,QkJC";
const PNG_REGION = "data:image/png;base64,Q1JPUA==";

function fakeEnv({
  bounds = { x: 0, y: 0, width: 1000, height: 1000 },
  cursor = { x: 100, y: 100 },
  platform = "win32",
  activeWindow = "win-1",
  frame = JPEG_A,
  crop = PNG_REGION,
  typing = () => false,
  onCall,
} = {}) {
  const calls = [];
  let pos = { ...cursor };
  const record = async (name, ...args) => {
    calls.push([name, ...args]);
    if (onCall)
      await onCall(name, args, { setCursor: (p) => (pos = { ...p }) });
  };
  const driver = {
    active: () => activeWindow,
    typing: (ignored) => typing(ignored),
    move: async (p, button) => {
      pos = { ...p };
      await record("move", { ...p }, ...(button ? [button] : []));
    },
    click: async (p, button, count) => {
      await record("click", { ...p }, button, count);
    },
    mouseDown: async (p, button) => {
      await record("mouseDown", { ...p }, button);
    },
    mouseUp: async (p, button) => {
      await record("mouseUp", { ...p }, button);
    },
    scroll: async (dy) => {
      await record("scroll", dy);
    },
    press: async (key) => {
      await record("press", key);
    },
    keyDown: async (key) => {
      await record("keyDown", key);
    },
    keyUp: async (key) => {
      await record("keyUp", key);
    },
    type: async (text) => {
      await record("type", text);
    },
  };
  const screen = {
    bounds: async () => ({ ...bounds }),
    cursor: async () => ({ ...pos }),
    focus: async () => activeWindow,
    frame: async () => {
      calls.push(["frame"]);
      return typeof frame === "function" ? frame() : frame;
    },
    crop: async (region) => {
      calls.push(["crop", { ...region }]);
      return typeof crop === "function" ? crop(region) : crop;
    },
  };
  const runner = createRunner({
    driver,
    screen,
    platform,
    delay: async () => {},
  });
  return {
    driver,
    screen,
    runner,
    calls,
    setCursor: (p) => (pos = { ...p }),
    getCursor: () => ({ ...pos }),
  };
}

// 1. Schema, normalization, guard rules, and full-screen screenshot capture
test("1. full-screen screenshot capture schema, normalization, guard, and runner output", async () => {
  const step = normalizeStep({ action: "take_screenshot" });
  assert.equal(step.action, "screenshot");
  validate([step]);
  assert.equal(needsReview(step), false);
  assert.equal(mutates(step), false);
  assert.ok(
    tool.parameters.properties.steps.items.properties.action.enum.includes(
      "screenshot",
    ),
  );
  assert.ok(
    tool.parameters.properties.steps.items.properties.action.enum.includes(
      "drag",
    ),
  );
  assert.ok(
    tool.parameters.properties.steps.items.properties.action.enum.includes(
      "mouse_down",
    ),
  );
  assert.ok(
    tool.parameters.properties.steps.items.properties.action.enum.includes(
      "mouse_up",
    ),
  );
  assert.ok(
    tool.parameters.properties.steps.items.properties.action.enum.includes(
      "mouse_move",
    ),
  );
  assert.ok(
    tool.parameters.properties.steps.items.properties.action.enum.includes(
      "key_down",
    ),
  );
  assert.ok(
    tool.parameters.properties.steps.items.properties.action.enum.includes(
      "key_up",
    ),
  );
  assert.ok(
    tool.parameters.properties.steps.items.properties.action.enum.includes(
      "point",
    ),
  );
  assert.ok(tool.description.includes("native accessibility bounds"));
  assert.ok(
    tool.parameters.properties.steps.items.properties.action.enum.includes(
      "circle",
    ),
  );
  assert.equal(normalizeStep({ action: "point", text: "Save" }).text, "Save");
  assert.throws(() => validate([{ action: "point" }]), /Invalid text/);

  const { runner, calls } = fakeEnv({ frame: JPEG_B });
  const raw = await runner.act([{ action: "screenshot" }]);
  const unpacked = unpackToolResult(raw);
  assert.equal(unpacked.screenshots.length, 1);
  assert.equal(unpacked.screenshots[0].url, JPEG_B);
  assert.equal(unpacked.screenshots[0].region, null);
  assert.match(unpacked.text, /full-screen screenshot/i);
  assert.deepEqual(calls, [["frame"]]);
});

// 2. Region screenshot capture and clamping
test("2. region screenshot capture supports flat and nested region formats with pixel clamping", async () => {
  const nested = normalizeStep({
    action: "screenshot",
    region: { x: 100, y: 200, w: 300, h: 400 },
  });
  assert.deepEqual(
    {
      action: nested.action,
      x: nested.x,
      y: nested.y,
      w: nested.w,
      h: nested.h,
    },
    {
      action: "screenshot",
      x: 100,
      y: 200,
      w: 300,
      h: 400,
    },
  );
  validate([nested]);

  const circle = normalizeStep({
    action: "circle",
    region: { x: 900, y: 920, width: 200, height: 150 },
  });
  assert.deepEqual(
    {
      action: circle.action,
      x: circle.x,
      y: circle.y,
      w: circle.w,
      h: circle.h,
    },
    { action: "circle", x: 900, y: 920, w: 100, h: 80 },
  );
  validate([circle]);

  const reverseBox = normalizeStep({
    action: "box",
    x: 500,
    y: 450,
    x2: 200,
    y2: 100,
  });
  assert.deepEqual(
    {
      x: reverseBox.x,
      y: reverseBox.y,
      w: reverseBox.w,
      h: reverseBox.h,
    },
    { x: 200, y: 100, w: 300, h: 350 },
  );
  validate([reverseBox]);

  const { runner, calls } = fakeEnv({ crop: PNG_REGION });
  const raw = await runner.act([nested]);
  const unpacked = unpackToolResult(raw);
  assert.equal(unpacked.screenshots.length, 1);
  assert.equal(unpacked.screenshots[0].url, PNG_REGION);
  assert.deepEqual(unpacked.screenshots[0].region, {
    x: 100,
    y: 200,
    w: 300,
    h: 400,
  });
  assert.deepEqual(calls, [["crop", { x: 100, y: 200, w: 300, h: 400 }]]);

  // Partial region parameters are rejected cleanly
  assert.throws(
    () => validate([{ action: "screenshot", x: 100, y: 200 }]),
    /Invalid region/,
  );

  // Pixel region clamping keeps edge/oversized regions inside the frame
  assert.deepEqual(
    normalizedRegionToPixels({ x: 950, y: 950, w: 200, h: 200 }, 1920, 1080),
    { x: 1824, y: 1026, width: 96, height: 54 },
  );
  assert.deepEqual(
    normalizedRegionToPixels({ x: 0, y: 0, w: 1, h: 1 }, 100, 100),
    { x: 0, y: 0, width: 1, height: 1 },
  );
});

// 3. Screenshot delivery to vision models + no history bloat + non-vision handling
test("3. on-demand screenshots are delivered as real images across providers without bloating history", async (t) => {
  // 3a. ChatCompletions (OpenAI, OpenRouter, Vercel, DeepSeek, CustomGateway)
  const sentBodies = [];
  let frameCalls = 0;
  let round = 0;
  const answers = [];
  const gateway = new CustomGateway(
    "sample",
    {
      baseUrl: "http://127.0.0.1:8081/v1",
      model: "vision/model",
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => {
        frameCalls++;
        return JPEG_A;
      },
      act: async (steps) => {
        if (steps[0].action === "screenshot") {
          return createToolResult("Captured region screenshot.", [
            {
              url: PNG_REGION,
              region: { x: 10, y: 20, w: 300, h: 200 },
              label:
                "Region screenshot (x=10, y=20, w=300, h=200 on 0-1000 grid)",
            },
          ]);
        }
        return "";
      },
      done: (text) => answers.push(text),
      error: (msg) => assert.fail("Unexpected error: " + msg),
    },
    async (_url, init) => {
      sentBodies.push(JSON.parse(init.body));
      round++;
      if (round === 1) {
        return Response.json({
          choices: [
            {
              message: {
                role: "assistant",
                tool_calls: [
                  {
                    id: "call-shot",
                    type: "function",
                    function: {
                      name: "desktop",
                      arguments: JSON.stringify({
                        steps: [
                          {
                            action: "screenshot",
                            x: 10,
                            y: 20,
                            w: 300,
                            h: 200,
                          },
                        ],
                      }),
                    },
                  },
                ],
              },
            },
          ],
        });
      }
      return Response.json({
        choices: [{ message: { content: "I see the zoomed region." } }],
      });
    },
  );
  await gateway.ask("Zoom into the top-left corner");
  assert.deepEqual(answers, ["I see the zoomed region."]);
  // Frame was called once for the initial request, NOT redundantly after screenshot action
  assert.equal(frameCalls, 1);
  assert.equal(sentBodies.length, 2);
  // Second request delivers the actual region screenshot image and strips the stale first image!
  const secondMsgs = sentBodies[1].messages;
  const allImageUrls = secondMsgs
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((p) => p.type === "image_url")
    .map((p) => p.image_url.url);
  assert.deepEqual(allImageUrls, [PNG_REGION]);
  // OpenAI Responses API input() converter preserves image_url as input_image
  const converted = openaiInput(secondMsgs);
  const inputImages = converted
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((p) => p.type === "input_image")
    .map((p) => p.image_url);
  assert.deepEqual(inputImages, [PNG_REGION]);

  // 3b. Non-vision model (vision: false) receives an honest text notice and no image payloads
  const nonVisionBodies = [];
  let nvRound = 0;
  const nvAnswers = [];
  const textOnly = new CustomGateway(
    "sample",
    {
      baseUrl: "http://127.0.0.1:8081/v1",
      model: "text/only",
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => JPEG_A,
      act: async () =>
        createToolResult("Captured full-screen screenshot.", [
          { url: JPEG_B, region: null, label: "Full-screen screenshot" },
        ]),
      done: (text) => nvAnswers.push(text),
      error: (msg) => assert.fail("Unexpected error: " + msg),
    },
    async (_url, init) => {
      nonVisionBodies.push(JSON.parse(init.body));
      nvRound++;
      if (nvRound === 1) {
        return Response.json({
          choices: [
            {
              message: {
                role: "assistant",
                tool_calls: [
                  {
                    id: "call-nv",
                    type: "function",
                    function: {
                      name: "desktop",
                      arguments: JSON.stringify({
                        steps: [{ action: "screenshot" }],
                      }),
                    },
                  },
                ],
              },
            },
          ],
        });
      }
      return Response.json({
        choices: [{ message: { content: "Text-only fallback noted." } }],
      });
    },
  );
  textOnly.vision = false;
  await textOnly.ask("Inspect screen");
  assert.deepEqual(nvAnswers, ["Text-only fallback noted."]);
  const nvSecond = nonVisionBodies[1].messages;
  const nvImages = nvSecond
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((p) => p.type === "image_url");
  assert.equal(nvImages.length, 0);
  const toolMsg = nvSecond.find((m) => m.role === "tool");
  assert.match(toolMsg.content, /cannot accept image input/i);

  // 3c. Gemini Live wire supports PNG + multi-image tool delivery
  const gWire = googleWire("key", "gemini-4-live", "");
  const googleSent = gWire.results(
    [{ id: "c1", name: "desktop", response: { output: "Captured." } }],
    [
      { mimeType: "image/png", data: "Q1JPUA==" },
      { mimeType: "image/jpeg", data: "QkJC" },
    ],
  );
  const gParts = googleSent[0].toolResponse.functionResponses[0].parts;
  assert.equal(gParts.length, 2);
  assert.equal(gParts[0].inlineData.mimeType, "image/png");
  assert.equal(gParts[0].inlineData.data, "Q1JPUA==");
  assert.equal(gParts[1].inlineData.mimeType, "image/jpeg");
  assert.equal(gParts[1].inlineData.data, "QkJC");

  const rWire = routerWire("key", "gemini-4-live", "");
  const routerSent = rWire.results(
    [{ id: "c2", name: "desktop", response: { output: "Captured." } }],
    [{ mimeType: "image/png", data: "Q1JPUA==" }],
  );
  assert.equal(routerSent.length, 3); // tool output + image message + response.create
  assert.equal(
    routerSent[1].item.content.find((c) => c.type === "input_image").image_url,
    PNG_REGION,
  );

  // 3d. Gemini Live end-to-end tool execution delivers captured screenshot directly
  class MockSocket extends EventEmitter {
    readyState = 0;
    sent = [];
    open() {
      this.readyState = 1;
      this.emit("open");
    }
    send(raw) {
      this.sent.push(JSON.parse(raw));
    }
    message(event) {
      this.emit("message", Buffer.from(JSON.stringify(event)));
    }
    close() {
      this.readyState = 3;
    }
  }
  const gemini = new Gemini(
    "google-test",
    {
      provider: "gemini",
      model: "gemini-4-live",
      preferences: "",
      frame: async () => JPEG_A,
      arm() {},
      cancel() {},
      status() {},
      done() {},
      error: (m) => assert.fail(m),
      act: async () =>
        createToolResult("Captured region screenshot.", [
          {
            url: PNG_REGION,
            region: { x: 0, y: 0, w: 500, h: 500 },
            label: "Region screenshot",
          },
        ]),
    },
    MockSocket,
  );
  t.after(() => gemini.close());
  const askPromise = gemini.ask("Check region");
  const ws = gemini.ws;
  ws.open();
  ws.message({ setupComplete: {} });
  await askPromise;
  ws.message({
    toolCall: {
      functionCalls: [
        {
          id: "fc-1",
          name: "desktop",
          args: {
            steps: [{ action: "screenshot", x: 0, y: 0, w: 500, h: 500 }],
          },
        },
      ],
    },
  });
  await flush();
  await flush();
  const toolResp = ws.sent.find((m) => m.toolResponse);
  assert.ok(toolResp);
  assert.equal(
    toolResp.toolResponse.functionResponses[0].parts[0].inlineData.mimeType,
    "image/png",
  );

  // 3e. LocalVision (Ollama) sends on-demand screenshot in `images` array without retaining old images
  const ollamaBodies = [];
  let lvRound = 0;
  const lvAnswers = [];
  const lv = new LocalVision(
    "",
    {
      provider: "ollama",
      model: "qwen2.5vl:7b",
      baseUrl: "http://127.0.0.1:11434",
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => JPEG_A,
      act: async () =>
        createToolResult("Captured region screenshot.", [
          {
            url: PNG_REGION,
            region: { x: 0, y: 0, w: 200, h: 200 },
            label: "Region screenshot",
          },
        ]),
      done: (text) => lvAnswers.push(text),
      error: (m) => assert.fail("LocalVision error: " + m),
    },
    async (url, init) => {
      if (String(url).endsWith("/api/tags")) {
        return Response.json({ models: [{ name: "qwen2.5vl:7b" }] });
      }
      if (String(url).endsWith("/api/show")) {
        return Response.json({ capabilities: ["vision", "tools"] });
      }
      ollamaBodies.push(JSON.parse(init.body));
      lvRound++;
      if (lvRound === 1) {
        return Response.json({
          message: {
            content: JSON.stringify({
              answer: "",
              steps: [{ action: "screenshot", x: 0, y: 0, w: 200, h: 200 }],
            }),
          },
          done_reason: "stop",
        });
      }
      return Response.json({
        message: {
          content: JSON.stringify({
            answer: "Zoomed in locally.",
            steps: [],
          }),
        },
        done_reason: "stop",
      });
    },
  );
  await lv.ask("Look closer");
  assert.deepEqual(lvAnswers, ["Zoomed in locally."]);
  assert.equal(ollamaBodies.length, 2);
  const secondOllamaMsgs = ollamaBodies[1].messages;
  const imageMessages = secondOllamaMsgs.filter(
    (m) => Array.isArray(m.images) && m.images.length,
  );
  assert.equal(imageMessages.length, 1);
  assert.deepEqual(imageMessages[0].images, ["Q1JPUA=="]);

  // 3f. Realtime Live respond() sends actual image input for on-demand screenshots
  const liveSent = [];
  const live = new Live("test-key", {
    preferences: "",
    frame: async () => JPEG_A,
    arm() {},
    cancel() {},
    status() {},
    done() {},
    error() {},
    act: async () =>
      createToolResult("Captured region screenshot.", [
        {
          url: PNG_REGION,
          region: { x: 10, y: 10, w: 100, h: 100 },
          label: "Region screenshot",
        },
      ]),
  });
  live.ws = {
    readyState: 1,
    send: (raw) => liveSent.push(JSON.parse(raw)),
    close() {},
  };
  live.ready = true;
  live.seen = new Set();
  const g = live.generation;
  await live.perform(
    {
      call_id: "call-rt",
      name: "desktop",
      arguments: JSON.stringify({
        steps: [{ action: "screenshot", x: 10, y: 10, w: 100, h: 100 }],
      }),
    },
    g,
  );
  await live.respond(g);
  const rtImgMsg = liveSent.find(
    (m) =>
      m.type === "conversation.item.create" &&
      Array.isArray(m.item?.content) &&
      m.item.content.some((c) => c.type === "input_image"),
  );
  assert.ok(rtImgMsg);
  assert.equal(
    rtImgMsg.item.content.find((c) => c.type === "input_image").image_url,
    PNG_REGION,
  );
  live.close();

  // 3g. Codex Subscription delivers on-demand screenshot directly in tool contentItems
  const codexSent = [];
  const { AgentSession } = require("../app/agent");
  class MockCodexServer {
    async account() {
      return { type: "chatgpt" };
    }
    async request() {
      return {};
    }
    send(msg) {
      codexSent.push(msg);
    }
    close() {}
  }
  const sub = new Subscription(
    "",
    {
      preferences: "",
      frame: async () => JPEG_A,
      arm() {},
      cancel() {},
      status() {},
      done() {},
      error: (m) => assert.fail("Codex error: " + m),
      act: async () =>
        createToolResult("Captured region screenshot.", [
          {
            url: PNG_REGION,
            region: { x: 10, y: 10, w: 100, h: 100 },
            label: "Region screenshot",
          },
        ]),
    },
    MockCodexServer,
  );
  sub.threadId = "t1";
  sub.current = {
    id: "u1",
    reply: "",
    rounds: 0,
    lastFrame: "",
    frameChanged: false,
    agent: new AgentSession(),
  };
  await sub.receive({
    id: "r1",
    method: "item/tool/call",
    params: {
      threadId: "t1",
      turnId: "u1",
      tool: "desktop",
      arguments: {
        steps: [{ action: "screenshot", x: 10, y: 10, w: 100, h: 100 }],
      },
    },
  });
  assert.equal(codexSent.length, 1);
  assert.equal(codexSent[0].result.success, true);
  assert.ok(
    codexSent[0].result.contentItems.some(
      (item) => item.type === "inputImage" && item.imageUrl === PNG_REGION,
    ),
  );
  sub.close();
});

// 4. Successful smooth drag (nested from/to AND flat x,y,to_x,to_y)
test("4. drag executes move to start -> mouseDown -> smooth intermediate moves -> mouseUp at destination", async () => {
  const nested = normalizeStep({
    action: "drag",
    from: { x: 100, y: 200 },
    to: { x: 700, y: 600 },
    button: "left",
    duration_ms: 400,
  });
  assert.equal(nested.x, 100);
  assert.equal(nested.y, 200);
  assert.equal(nested.to_x, 700);
  assert.equal(nested.to_y, 600);
  assert.equal(nested.button, "left");
  assert.equal(nested.duration_ms, 400);
  validate([nested]);
  assert.equal(needsReview(nested), true);
  assert.equal(mutates(nested), true);

  const { runner, calls, getCursor } = fakeEnv({
    bounds: { x: 0, y: 0, width: 1000, height: 1000 },
    cursor: { x: 0, y: 0 },
  });
  await runner.act([nested]);

  // First move lands at start (100, 200) before mouseDown
  assert.deepEqual(calls[0], ["move", { x: 100, y: 200 }]);
  const downIdx = calls.findIndex((c) => c[0] === "mouseDown");
  const upIdx = calls.findIndex((c) => c[0] === "mouseUp");
  assert.ok(downIdx > 0, "mouseDown happens after moving to start");
  assert.deepEqual(calls[downIdx], ["mouseDown", { x: 100, y: 200 }, "left"]);
  assert.ok(
    upIdx > downIdx + 2,
    "multiple intermediate moves happen between mouseDown and mouseUp",
  );
  const dragMoves = calls.slice(downIdx + 1, upIdx);
  assert.ok(dragMoves.every((c) => c[0] === "move" && c[2] === "left"));
  // Ends at exact destination (700, 600)
  assert.deepEqual(dragMoves.at(-1)[1], { x: 700, y: 600 });
  assert.deepEqual(calls[upIdx], ["mouseUp", { x: 700, y: 600 }, "left"]);
  assert.deepEqual(getCursor(), { x: 700, y: 600 });
  assert.equal(runner.inputState.hasHeldInputs(), false);
});

// 5. Drag with intermediate points, right/middle button, and custom duration
test("5. drag supports explicit intermediate waypoints, right/middle button, and flat schema", async () => {
  const step = normalizeStep({
    action: "drag",
    x: 100,
    y: 100,
    to_x: 900,
    to_y: 100,
    points: [
      { x: 500, y: 500 },
      { x: 700, y: 300 },
    ],
    button: "right",
    duration_ms: 600,
  });
  validate([step]);

  const { runner, calls } = fakeEnv({
    bounds: { x: 0, y: 0, width: 1000, height: 1000 },
    cursor: { x: 50, y: 50 },
  });
  await runner.act([step]);

  const down = calls.find((c) => c[0] === "mouseDown");
  const up = calls.find((c) => c[0] === "mouseUp");
  assert.deepEqual(down, ["mouseDown", { x: 100, y: 100 }, "right"]);
  assert.deepEqual(up, ["mouseUp", { x: 900, y: 100 }, "right"]);

  // Verify the path actually visits the intermediate waypoint (500, 500) and (700, 300)
  const movedPoints = calls.filter((c) => c[0] === "move").map((c) => c[1]);
  assert.ok(movedPoints.some((p) => p.x === 500 && p.y === 500));
  assert.ok(movedPoints.some((p) => p.x === 700 && p.y === 300));
  assert.deepEqual(movedPoints.at(-1), { x: 900, y: 100 });
  assert.equal(runner.inputState.hasHeldInputs(), false);

  // buildDragPath respects duration bounds and handles zero-distance drags
  const samePointPath = buildDragPath(
    [
      { x: 200, y: 200 },
      { x: 200, y: 200 },
    ],
    150,
  );
  assert.deepEqual(samePointPath, [{ x: 200, y: 200, waitMs: 150 }]);
});

// 6. Separate mouse_down, mouse_move, mouse_up across left/right/middle buttons
test("6. separate mouse_down, mouse_move, and mouse_up work across buttons and rounds", async () => {
  const { runner, calls } = fakeEnv({
    bounds: { x: 0, y: 0, width: 1000, height: 1000 },
    cursor: { x: 0, y: 0 },
  });

  // Round 1: press middle button at (200, 300) and hold
  await runner.act([
    normalizeStep({ action: "mouse_down", x: 200, y: 300, button: "middle" }),
  ]);
  assert.deepEqual(runner.inputState.heldMouseButtons(), ["middle"]);
  assert.equal(runner.inputState.activeMouseButton(), "middle");

  // Round 2: move while held, then release at (600, 500)
  await runner.act([
    normalizeStep({ action: "mouse_move", x: 400, y: 400 }),
    normalizeStep({ action: "mouse_up", x: 600, y: 500, button: "middle" }),
  ]);
  assert.deepEqual(runner.inputState.heldMouseButtons(), []);
  assert.equal(runner.inputState.hasHeldInputs(), false);

  assert.deepEqual(calls, [
    ["move", { x: 200, y: 300 }],
    ["mouseDown", { x: 200, y: 300 }, "middle"],
    ["move", { x: 400, y: 400 }, "middle"],
    ["move", { x: 600, y: 500 }, "middle"],
    ["mouseUp", { x: 600, y: 500 }, "middle"],
  ]);

  // Guard rules: mouse_up and mouse_move never block on approval
  assert.equal(needsReview({ action: "mouse_down", x: 10, y: 10 }), true);
  assert.equal(needsReview({ action: "mouse_up", x: 10, y: 10 }), false);
  assert.equal(needsReview({ action: "mouse_move", x: 10, y: 10 }), false);
});

// 7. Keyboard key_down & key_up + Linux X11 xdotool & Hyprland honest error
test("7. key_down and key_up hold modifiers across actions and map cleanly to Linux drivers", async () => {
  const { runner, calls } = fakeEnv({
    bounds: { x: 0, y: 0, width: 1000, height: 1000 },
    cursor: { x: 300, y: 300 },
  });

  await runner.act([
    normalizeStep({ action: "key_down", key: "Shift" }),
    { action: "click", x: 500, y: 500 },
    normalizeStep({ action: "key_up", key: "Shift" }),
  ]);
  assert.equal(runner.inputState.hasHeldInputs(), false);
  assert.deepEqual(calls, [
    ["keyDown", "shift"],
    ["move", { x: 500, y: 500 }],
    ["click", { x: 500, y: 500 }, "left", 1],
    ["keyUp", "shift"],
  ]);

  // Multi-key chord rejected for key_down/key_up
  assert.throws(
    () => validate([{ action: "key_down", text: "ctrl+a" }]),
    /Unsupported key/,
  );
  assert.equal(needsReview({ action: "key_up", text: "shift" }), false);

  // Linux X11 xdotool driver commands
  const x11Calls = [];
  const x11Driver = linux({ DISPLAY: ":0" }, async (cmd, args) => {
    x11Calls.push([cmd, args]);
    return "";
  });
  await x11Driver.mouseDown({ x: 10, y: 20 }, "middle");
  await x11Driver.mouseUp({ x: 30, y: 40 }, "middle");
  await x11Driver.keyDown("shift");
  await x11Driver.keyUp("shift");
  assert.deepEqual(x11Calls, [
    ["xdotool", ["mousedown", "2"]],
    ["xdotool", ["mouseup", "2"]],
    ["xdotool", ["keydown", "Shift_L"]],
    ["xdotool", ["keyup", "Shift_L"]],
  ]);

  // Hyprland reports honest error for unsupported hold operations
  const hyprDriver = linux(
    { HYPRLAND_INSTANCE_SIGNATURE: "sig" },
    async () => "",
  );
  await assert.rejects(
    () => hyprDriver.mouseDown({ x: 0, y: 0 }, "left"),
    /not supported on Hyprland/i,
  );
  await assert.rejects(
    () => hyprDriver.keyDown("shift"),
    /not supported on Hyprland/i,
  );
});

// 8. Cancellation mid-drag guarantees mouseUp and clean InputState
test("8. cancellation mid-drag immediately stops movement and guarantees mouseUp release", async () => {
  const controller = new AbortController();
  let moveCount = 0;
  const { runner, calls } = fakeEnv({
    bounds: { x: 0, y: 0, width: 1000, height: 1000 },
    cursor: { x: 0, y: 0 },
    onCall: async (name) => {
      if (name === "move") {
        moveCount++;
        // Abort after initial move to start + 2 intermediate drag moves
        if (moveCount === 3) controller.abort();
      }
    },
  });

  await assert.rejects(
    () =>
      runner.act(
        [
          {
            action: "drag",
            x: 100,
            y: 100,
            to_x: 900,
            to_y: 900,
            duration_ms: 500,
          },
        ],
        { signal: controller.signal },
      ),
    /Cancelled/,
  );

  assert.equal(runner.inputState.hasHeldInputs(), false);
  const downCalls = calls.filter((c) => c[0] === "mouseDown");
  const upCalls = calls.filter((c) => c[0] === "mouseUp");
  assert.equal(downCalls.length, 1);
  assert.equal(upCalls.length, 1);
  // Did NOT finish dragging all the way to (900, 900)
  assert.notDeepEqual(upCalls[0][1], { x: 900, y: 900 });
});

// 9. Emergency stop / releaseAll releases all held keys & mouse buttons in LIFO order even if one fails
test("9. emergency stop releaseAll releases every held key and mouse button in reverse order even on partial failure", async () => {
  const state = new InputState();
  const order = [];
  let failRightRelease = true;
  const driver = {
    mouseDown: async (_p, b) => order.push("down:" + b),
    mouseUp: async (_p, b) => {
      order.push("up:" + b);
      if (b === "right" && failRightRelease)
        throw Error("transient release error");
    },
    keyDown: async (k) => order.push("kdown:" + k),
    keyUp: async (k) => order.push("kup:" + k),
  };

  await state.pressKey(driver, "ctrl");
  await state.pressKey(driver, "shift");
  await state.pressMouse(driver, { x: 10, y: 10 }, "left");
  await state.pressMouse(driver, { x: 10, y: 10 }, "right");
  assert.equal(state.hasHeldInputs(), true);

  const summary = await state.releaseAll(driver, { x: 20, y: 20 });
  assert.equal(state.hasHeldInputs(), true);
  assert.deepEqual(state.heldKeyboardKeys(), []);
  assert.deepEqual(state.heldMouseButtons(), ["right"]);
  assert.deepEqual(summary.releasedKeys, ["shift", "ctrl"]);
  assert.deepEqual(summary.releasedButtons, ["left"]);
  assert.equal(summary.errors.length, 1);
  // Release follows the true reverse order in which inputs were pressed.
  assert.deepEqual(order.slice(4), [
    "up:right",
    "up:left",
    "kup:shift",
    "kup:ctrl",
  ]);

  // A later cleanup retries the failed release instead of forgetting it.
  failRightRelease = false;
  const retry = await state.releaseAll(driver, { x: 20, y: 20 });
  assert.equal(state.hasHeldInputs(), false);
  assert.deepEqual(retry.releasedButtons, ["right"]);
  assert.equal(retry.errors.length, 0);
  assert.equal(order.at(-1), "up:right");
});

test("9b. releaseAll serializes pending presses and deduplicates concurrent cleanup", async () => {
  const state = new InputState();
  const events = [];
  let markDownStarted;
  let finishDown;
  const downStarted = new Promise((resolve) => (markDownStarted = resolve));
  const downGate = new Promise((resolve) => (finishDown = resolve));
  const driver = {
    mouseDown: async () => {
      markDownStarted();
      await downGate;
      events.push("down");
    },
    mouseUp: async () => events.push("up"),
  };

  const pressing = state.pressMouse(driver, { x: 5, y: 5 }, "left");
  await downStarted;
  assert.deepEqual(state.heldMouseButtons(), ["left"]);

  const firstCleanup = state.releaseAll(driver, { x: 5, y: 5 });
  const secondCleanup = state.releaseAll(driver, { x: 5, y: 5 });
  assert.strictEqual(firstCleanup, secondCleanup);

  finishDown();
  await Promise.all([pressing, firstCleanup]);
  assert.deepEqual(events, ["down", "up"]);
  assert.equal(state.hasHeldInputs(), false);
});

// 10. Automatic release after exceptions inside held-input sequence
test("10. exception mid-sequence automatically releases all held keys and mouse buttons", async () => {
  let failOnMove = false;
  const { runner, calls } = fakeEnv({
    bounds: { x: 0, y: 0, width: 1000, height: 1000 },
    cursor: { x: 100, y: 100 },
    onCall: async (name) => {
      if (name === "mouseDown") failOnMove = true;
      else if (name === "move" && failOnMove)
        throw Error("Simulated driver failure");
    },
  });

  await assert.rejects(
    () =>
      runner.act([
        { action: "key_down", text: "ctrl" },
        { action: "mouse_down", x: 100, y: 100, button: "left" },
        { action: "mouse_move", x: 500, y: 500 },
      ]),
    /Simulated driver failure/,
  );

  assert.equal(runner.inputState.hasHeldInputs(), false);
  assert.ok(calls.some((c) => c[0] === "keyUp" && c[1] === "ctrl"));
  assert.ok(calls.some((c) => c[0] === "mouseUp" && c[2] === "left"));
});

// 11. Manual takeover during held inputs: agent-held keys do NOT false-trigger, human key/mouse DOES trigger & releases all
test("11. manual takeover ignores agent-held keys, catches human input, and releases held inputs immediately", async () => {
  // 11a. Unit test windowsTyping with agent-held Shift (VK 16 / 0xA0 / 0xA1)
  const state = new InputState();
  const noopDriver = { keyDown: async () => {}, keyUp: async () => {} };
  await state.pressKey(noopDriver, "shift");
  const ignored = state.ignoredWindowsVirtualKeys();
  assert.ok(ignored.has(16) && ignored.has(0xa0) && ignored.has(0xa1));

  // Only Shift is physically down (GetAsyncKeyState returns < 0) -> NOT human takeover
  assert.equal(
    windowsTyping((vk) => (vk === 16 || vk === 0xa0 ? -32768 : 0), ignored),
    false,
  );
  // Human presses 'A' (VK 65) while Shift is held -> IMMEDIATE human takeover!
  assert.equal(
    windowsTyping((vk) => (vk === 16 || vk === 65 ? -32768 : 0), ignored),
    true,
  );
  // Human presses Escape (VK 27) while Shift is held -> IMMEDIATE human takeover!
  assert.equal(
    windowsTyping((vk) => (vk === 16 || vk === 27 ? -32768 : 0), ignored),
    true,
  );

  // 11b. End-to-end runner: agent holds Shift, continues normally; then human moves mouse mid-drag -> takeover & full release
  let dragMoves = 0;
  let humanPressed = false;
  const { runner, calls, setCursor } = fakeEnv({
    bounds: { x: 0, y: 0, width: 1000, height: 1000 },
    cursor: { x: 100, y: 100 },
    typing: (ignoredKeys) => {
      // Simulate Shift (16) being held by agent, plus optional human 'K' (75)
      return windowsTyping(
        (vk) =>
          (runner.inputState.heldKeyboardKeys().includes("shift") &&
            vk === 16) ||
          (humanPressed && vk === 75)
            ? -32768
            : 0,
        ignoredKeys,
      );
    },
    onCall: async (name) => {
      if (name === "move" && runner.inputState.activeMouseButton() === "left") {
        dragMoves++;
        if (dragMoves === 2) {
          // Simulate human grabbing the mouse and moving it far away
          setCursor({ x: 950, y: 950 });
        }
      }
    },
  });

  // Holding shift + moving does NOT falsely trigger takeover
  await runner.act([
    { action: "key_down", text: "shift" },
    { action: "mouse_move", x: 200, y: 200 },
  ]);
  assert.deepEqual(runner.inputState.heldKeyboardKeys(), ["shift"]);

  // Now drag while shift is still held, and human grabs the mouse mid-drag
  await assert.rejects(
    () =>
      runner.act([
        {
          action: "drag",
          x: 200,
          y: 200,
          to_x: 600,
          to_y: 600,
          duration_ms: 400,
        },
      ]),
    /Paused · You took control/,
  );
  // BOTH left mouse button AND shift key were released automatically!
  assert.equal(runner.inputState.hasHeldInputs(), false);
  assert.ok(calls.some((c) => c[0] === "mouseUp" && c[2] === "left"));
  assert.ok(calls.some((c) => c[0] === "keyUp" && c[1] === "shift"));

  // Human keyboard takeover during held shift
  await runner.act([{ action: "key_down", text: "shift" }]);
  humanPressed = true;
  await assert.rejects(
    () => runner.act([{ action: "mouse_move", x: 300, y: 300 }]),
    /Paused · You took control/,
  );
  assert.equal(runner.inputState.hasHeldInputs(), false);
});

// 12. Coordinate accuracy, multi-monitor offset bounds, DPI scaling, and target verification
test("12. coordinate mapping handles multi-monitor negative offsets, DPI scaling, and target release bypass", async () => {
  // Secondary monitor positioned to the left of primary (-1920, 100) at 150% DPI
  const secondary = { x: -1920, y: 100, width: 1920, height: 1080 };
  assert.deepEqual(normalizedToLogical(secondary, { x: 0, y: 0 }), {
    x: -1920,
    y: 100,
  });
  assert.deepEqual(normalizedToLogical(secondary, { x: 500, y: 500 }), {
    x: -960,
    y: 640,
  });
  // Clamped inside [0, width-1] and [0, height-1]
  assert.deepEqual(normalizedToLogical(secondary, { x: 1000, y: 1000 }), {
    x: -1,
    y: 1179,
  });
  assert.deepEqual(toScreen(secondary, { x: 1000, y: 1000 }), {
    x: -1,
    y: 1179,
  });

  // DPI mapping with custom Electron dipToScreenPoint
  assert.deepEqual(
    logicalToPhysical(
      { x: 500, y: 300 },
      {
        dipToScreenPoint: (p) => ({
          x: Math.round(p.x * 1.5),
          y: Math.round(p.y * 1.5),
        }),
      },
    ),
    { x: 750, y: 450 },
  );
  // Fallback scaleFactor mapping
  assert.deepEqual(
    logicalToPhysical({ x: 400, y: 200 }, { scaleFactor: 1.25 }),
    { x: 500, y: 250 },
  );

  // Target binding never blocks mouseUp / keyUp even if the display or focus changed
  let focusWin = "win-1";
  let screenChanged = false;
  const target = await bindTarget(
    [
      { action: "mouse_down", x: 500, y: 500, button: "left" },
      { action: "mouse_up", x: 500, y: 500, button: "left" },
      { action: "key_down", text: "shift" },
      { action: "key_up", text: "shift" },
    ],
    {
      bounds: async () =>
        screenChanged
          ? { x: 0, y: 0, width: 800, height: 600 }
          : { x: 0, y: 0, width: 1000, height: 1000 },
      cursor: async () => ({ x: 500, y: 500 }),
      focus: async () => focusWin,
      crop: async () => PNG_REGION,
    },
    { review: true },
  );
  focusWin = "win-2";
  screenChanged = true;
  await target.verify(target.steps[1], "mouseUp");
  await target.verify(target.steps[3], "keyUp");
});
