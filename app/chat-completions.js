const { conversation } = require("./conversation");
const { Speech, noTranscript } = require("./speech");
const { readMessage, IncompleteResponseError } = require("./chat-stream");
const { instructions } = require("./realtime");
const { tool, validate, LocalCommands } = require("./commands");
const {
  AgentSession,
  parseToolArguments,
  unpackToolResult,
} = require("./agent");

// Keep conversation history lean by stripping image payloads and per-frame
// control observations from older user turns once the model has processed them.
const ephemeralParts = new WeakSet();
const ephemeral = (part) => {
  ephemeralParts.add(part);
  return part;
};

function stripPriorImages(messages) {
  for (const msg of messages) {
    if (msg?.role === "user" && Array.isArray(msg.content)) {
      msg.content = msg.content.filter(
        (part) => part?.type !== "image_url" && !ephemeralParts.has(part),
      );
      if (!msg.content.length)
        msg.content = [{ type: "text", text: "Previous screen inspection." }];
    }
  }
}

// This check only adds a hint to the displayed answer. Some gateways leave
// a closing tool tag and an extra brace after the JSON. Never dispatch it.
function desktopAsText(content) {
  const text = content.trim();
  if (!text.startsWith("{") && !text.startsWith("<tool_call>")) return false;
  try {
    const plan = JSON.parse(
      text.replace(/^<tool_call>/, "").replace(/}}?\s*<\/tool_call>$/, "}"),
    );
    if (Object.keys(plan).length !== 1) return false;
    validate(plan.steps);
    return true;
  } catch {
    return false;
  }
}

// A rejected request can quote the Authorization header, for example when the
// key contains a line break. Match only known causes. Never show the raw error.
function requestFailure(error) {
  if (error?.name === "TimeoutError") return "{provider} timed out. Try again.";
  if (error instanceof IncompleteResponseError)
    return "The response from {provider} ended early. Check your connection.";
  switch (error?.cause?.code) {
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "Could not resolve {provider}. Check your network and DNS.";
    case "ECONNREFUSED":
      return "The {provider} connection was refused. Check your network or proxy settings.";
    case "ENETUNREACH":
    case "EHOSTUNREACH":
    case "ENETDOWN":
    case "ETIMEDOUT":
    case "UND_ERR_CONNECT_TIMEOUT":
      return "Could not reach {provider}. Check your network or proxy settings.";
    case "CERT_NOT_YET_VALID":
    case "CERT_HAS_EXPIRED":
    case "CERT_REVOKED":
    case "CERT_UNTRUSTED":
    case "CERT_REJECTED":
    case "CERT_SIGNATURE_FAILURE":
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "UNABLE_TO_GET_ISSUER_CERT":
    case "UNABLE_TO_GET_ISSUER_CERT_LOCALLY":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return "Could not verify the {provider} server certificate. Check your device clock or contact your network administrator.";
    default:
      return "{provider} request failed. Check your network and API key.";
  }
}

class ChatCompletions {
  constructor(key, callbacks, request = fetch) {
    Object.assign(this, callbacks);
    this.shortcuts ??= new LocalCommands();
    this.key = key;
    this.request = request;
    this.history = [];
    this.rate = this.constructor.rate;
    this.speech = new Speech(
      () => {
        this.interrupt();
        this.status("Listening…");
      },
      (audio, pending) => this.ask(null, audio, pending),
      this.prepare,
      this.rate,
    );
  }
  audio(data) {
    if (this.closed) return;
    this.speech.push(data);
  }
  async ask(text, audio, pending) {
    if (this.closed) return;
    this.turn?.abort();
    const { label } = this.constructor;
    const endpoint = this.constructor.endpoint ?? this.endpoint;
    const turn = pending?.controller ?? new AbortController();
    this.turn = turn;
    try {
      if (audio && this.speech.recognize) {
        this.arm();
        this.status("Transcribing locally…");
        text = await this.speech.transcript(audio, turn.signal, pending);
        if (turn.signal.aborted) return;
        if (!text) return noTranscript(this);
        this.partial?.(text);
        const workflow = this.workflow?.(text);
        if (workflow) {
          const result = await workflow;
          if (!turn.signal.aborted) this.done(result);
          return;
        }
        const step = this.shortcuts.match(text, this.language);
        const numbered = this.numbers?.(text);
        if (numbered) {
          const result = await numbered;
          if (!turn.signal.aborted) this.done(result);
          return;
        }
        if (step) {
          const result = unpackToolResult(
            await this.act(validate([step]), true),
          ).text;
          if (turn.signal.aborted) return;
          this.shortcuts.completed(step);
          this.done(result || "Done · " + text);
          return;
        }
        if (this.point && (await this.point(text))) {
          if (!turn.signal.aborted) this.done("Marked");
          return;
        }
        if (turn.signal.aborted) return;
        audio = null;
      }
      const dialogue =
        !audio && conversation(text, this.history, this.preferences);
      const messages = dialogue || [
        { role: "system", content: instructions + "\n" + this.preferences },
        ...this.history,
      ];
      const prompt = audio
        ? {
            type: "input_audio",
            input_audio: { format: "wav", data: audio.split(",")[1] },
          }
        : { type: "text", text };
      const seen = new Set();
      const agent = new AgentSession();
      let pendingScreenshots = [];
      let endedWithScreenshot = false;
      for (let i = 0; ; i++) {
        this.arm();
        if (!dialogue) {
          const shots = pendingScreenshots.splice(0);
          const skipAutoFrame = endedWithScreenshot;
          endedWithScreenshot = false;
          if (this.vision === false) {
            const content = [
              i
                ? {
                    type: "text",
                    text: shots.length
                      ? "The active model cannot accept image input. Continue without visual inspection."
                      : "Continue after your actions.",
                  }
                : prompt,
            ];
            messages.push({ role: "user", content });
          } else if (shots.length) {
            const content = [];
            for (const shot of shots) {
              if (shot.label) content.push({ type: "text", text: shot.label });
              content.push({ type: "image_url", image_url: { url: shot.url } });
            }
            if (!skipAutoFrame) {
              this.status("Looking…");
              const url = await this.frame();
              if (turn.signal.aborted) return;
              const hint = this.observe && (await this.observe(url));
              if (turn.signal.aborted) return;
              content.push({
                type: "text",
                text: "Updated screen after your actions.",
              });
              if (hint) content.push(ephemeral({ type: "text", text: hint }));
              content.push(
                ephemeral({ type: "image_url", image_url: { url } }),
              );
            }
            messages.push({ role: "user", content });
          } else {
            this.status("Looking…");
            const url = await this.frame();
            if (turn.signal.aborted) return;
            const hint = this.observe && (await this.observe(url));
            if (turn.signal.aborted) return;
            const content = [
              i
                ? { type: "text", text: "Updated screen after your actions." }
                : prompt,
              ...(hint ? [ephemeral({ type: "text", text: hint })] : []),
              ephemeral({ type: "image_url", image_url: { url } }),
            ];
            messages.push({ role: "user", content });
          }
        }
        this.status("Thinking…");
        const requestSignal = AbortSignal.any([
          turn.signal,
          AbortSignal.timeout(90000),
        ]);
        const res = await this.request(endpoint, {
          method: "POST",
          redirect: "error",
          signal: requestSignal,
          headers: {
            ...(this.key ? { Authorization: "Bearer " + this.key } : {}),
            "Content-Type": "application/json",
            ...this.constructor.headers,
          },
          body: JSON.stringify(this.payload(messages, dialogue)),
        }).catch((e) => {
          throw Error(this.failure(e));
        });
        if (!res.ok)
          throw Error(
            {
              401: "Check your " + label + " API key.",
              402: label + " needs more credits.",
              429: label + " rate limit reached. Try again shortly.",
            }[res.status] ||
              label + " returned " + res.status + ". Check model availability.",
          );
        const message = await this.read(
          res,
          requestSignal,
          (partial) => {
            if (!turn.signal.aborted) this.status(partial);
          },
          label,
        );
        if (turn.signal.aborted) return;
        if (!message) throw Error("No response from " + label + ".");
        if (!message.tool_calls?.length) {
          if (typeof message.content !== "string" || !message.content.trim())
            throw Error("No answer from this model.");
          this.history = [
            ...this.history,
            { role: "user", content: text || "Previous spoken request" },
            { role: "assistant", content: message.content },
          ].slice(-8);
          let answer = message.content;
          if (!dialogue && desktopAsText(answer)) {
            const hint =
              "These steps came back as text and didn’t run. Choose a model that supports native tool calls.";
            answer += "\n\n" + (this.tr?.(hint) ?? hint);
          }
          this.done(answer);
          return;
        }
        if (
          dialogue ||
          message.tool_calls.length !== 1 ||
          !message.tool_calls[0]?.id ||
          message.tool_calls[0].function?.name !== tool.name
        )
          throw Error("Unsupported tool request.");
        const call = message.tool_calls[0];
        if (typeof call.id !== "string" || seen.has(call.id))
          throw Error("Paused · Duplicate tool request.");
        seen.add(call.id);
        let parsed;
        try {
          parsed = parseToolArguments(call.function.arguments);
        } catch {
          throw Error("Invalid tool arguments from " + label + ".");
        }
        const rawSteps =
          parsed &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          !Object.hasOwn(parsed, "steps") &&
          typeof parsed.action === "string"
            ? [parsed]
            : parsed?.steps;
        let checked;
        let result;
        try {
          checked = validate(rawSteps);
          result = await this.act(checked);
        } catch (e) {
          if (turn.signal.aborted) return;
          const feedback = agent.recover(e, rawSteps);
          if (!feedback) throw e;
          stripPriorImages(messages);
          messages.push(message, {
            role: "tool",
            tool_call_id: call.id,
            content: feedback,
          });
          continue;
        }
        if (turn.signal.aborted) return;
        const { text: resultText, screenshots } = unpackToolResult(result);
        if (screenshots.length) {
          pendingScreenshots.push(...screenshots);
          endedWithScreenshot = checked.at(-1)?.action === "screenshot";
        } else {
          endedWithScreenshot = false;
        }
        const check = agent.record(checked, resultText);
        const noVisionNote =
          screenshots.length && this.vision === false
            ? "Screenshot captured, but the active model cannot accept image input. Visual inspection is unavailable."
            : "";
        const output = [resultText || "Executed", noVisionNote, check.note]
          .filter(Boolean)
          .join("\n");
        stripPriorImages(messages);
        messages.push(message, {
          role: "tool",
          tool_call_id: call.id,
          content: output,
        });
      }
    } catch (e) {
      if (turn.signal.aborted) return;
      this.fail(
        e?.name === "TimeoutError" || e instanceof IncompleteResponseError
          ? this.failure(e)
          : e.message,
      );
    }
  }
  // Services with another request format replace these two.
  payload(messages, dialogue) {
    const { name, description, parameters } = tool;
    return {
      model: this.model,
      ...(this.constructor.stream ? { stream: true } : {}),
      messages,
      tools: dialogue
        ? undefined
        : [{ type: "function", function: { name, description, parameters } }],
      ...this.options?.(),
    };
  }
  read(...args) {
    return readMessage(...args);
  }
  failure(error) {
    const text = requestFailure(error);
    const values = { provider: this.constructor.label };
    return (
      this.tr?.(text, values) ?? text.replace("{provider}", values.provider)
    );
  }
  interrupt() {
    this.turn?.abort();
    this.speech.reset();
    this.cancel();
  }
  close() {
    this.closed = true;
    this.turn?.abort();
    this.speech.reset();
    this.history = [];
  }
  fail(message) {
    if (this.closed) return;
    this.close();
    this.error(message);
  }
}
module.exports = ChatCompletions;
