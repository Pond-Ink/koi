function chatMessages({ instructions, input }) {
  const messages = [{ role: "system", content: instructions }];
  for (const item of input) {
    if (item.type === "function_call") {
      messages.push({
        role: "assistant",
        tool_calls: [{
          id: item.call_id, type: "function",
          function: { name: item.name, arguments: item.arguments },
        }],
      });
    } else if (item.type === "function_call_output") {
      messages.push({ role: "tool", tool_call_id: item.call_id, content: item.output });
    } else {
      const content = Array.isArray(item.content) ? item.content.map((part) => (
        part.type === "input_image"
          ? { type: "image_url", image_url: { url: part.image_url, detail: part.detail } }
          : { type: "text", text: part.text }
      )) : item.content;
      messages.push({ role: item.role === "developer" ? "system" : item.role, content });
    }
  }
  return messages;
}

function chatRequest(model, profile, body) {
  const tools = (body.tools || []).map(({ name, description, parameters }) => ({
    type: "function", function: { name, description, parameters },
  }));
  const request = {
    model,
    messages: chatMessages(body),
    stream: false,
    ...(tools.length ? { tools, tool_choice: body.tool_choice, parallel_tool_calls: false } : {}),
  };
  if (profile !== "madmodel") return request;

  const effort = body.reasoning?.effort;
  // Either provider may have produced the tool call. The shared transcript
  // does not hold the MadModel reasoning needed for a continuation with thinking enabled.
  const thinking = effort !== "none" && !body.input.some((item) => item.type === "function_call_output");
  return {
    ...request,
    thinking: { type: thinking ? "enabled" : "disabled" },
    ...(thinking && effort ? { reasoning_effort: effort } : {}),
  };
}

function functionArguments(value) {
  if (typeof value !== "string") return false;
  try {
    const args = JSON.parse(value);
    return args !== null && typeof args === "object" && !Array.isArray(args);
  } catch {
    return false;
  }
}

function asResponsesOutput(data, tools = []) {
  const choice = data?.choices?.[0];
  if (choice?.finish_reason === "content_filter") return { status: "incomplete", output: [] };
  if (data?.error || ["insufficient_system_resource", "aborted"].includes(choice?.finish_reason)) return null;
  const message = choice?.message;
  const output = [];
  for (const call of message?.tool_calls || []) {
    const { id, function: fn } = call;
    if (!id || call.type !== "function" || !tools.some((tool) => tool.name === fn?.name)
      || !functionArguments(fn?.arguments)) return null;
    output.push({ type: "function_call", call_id: id, name: fn.name, arguments: fn.arguments });
  }
  const text = message?.content;
  if (typeof text === "string" && text.trim()) {
    output.push({ type: "message", content: [{ type: "output_text", text }] });
  }
  return output.length ? { status: "completed", output } : null;
}

export class ChatCompletionsClient {
  constructor({ baseUrl, apiKey, model, profile = "standard", timeoutMs, cooldownMs, logger, fetchImpl = globalThis.fetch, clock = Date.now }) {
    this.url = `${baseUrl}/chat/completions`;
    this.apiKey = apiKey;
    this.model = model;
    this.profile = profile;
    this.timeoutMs = timeoutMs;
    this.cooldownMs = cooldownMs;
    this.logger = logger;
    this.fetchImpl = fetchImpl;
    this.clock = clock;
    this.retryAt = null;
    this.probeInFlight = false;
  }

  async attempt(body) {
    try {
      const response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify(chatRequest(this.model, this.profile, body)),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return {
          reason: "http_error",
          httpStatus: response.status,
          unavailable: response.status >= 500 || [401, 403, 404, 408, 429].includes(response.status),
        };
      }
      const result = asResponsesOutput(await response.json(), body.tools);
      return result ? { result } : { reason: "invalid_completion", unavailable: true };
    } catch (error) {
      const reason = error.name === "TimeoutError" ? "timeout"
        : error instanceof SyntaxError ? "invalid_completion" : "connection_error";
      return { reason, unavailable: true };
    }
  }

  async tryComplete(body) {
    if (body.tools?.some((tool) => tool.type !== "function")) return null;

    const isProbe = this.retryAt !== null;
    if (isProbe && (this.clock() < this.retryAt || this.probeInFlight)) return null;
    if (isProbe) this.probeInFlight = true;
    try {
      const { result, reason, httpStatus, unavailable } = await this.attempt(body);
      if (result || !unavailable) {
        if (isProbe) {
          this.retryAt = null;
          this.logger?.info("Chat Completions 主线路已恢复连接", { model: this.model });
        }
      } else if (isProbe || this.retryAt === null) {
        this.retryAt = this.clock() + this.cooldownMs;
        this.logger?.warn("Chat Completions 主线路不可用，切换到备用 API", {
          model: this.model, reason, httpStatus, retryAfterMs: this.cooldownMs,
        });
      }
      if (!result && !unavailable) {
        this.logger?.warn("Chat Completions 请求失败，本次使用备用 API", { model: this.model, reason, httpStatus });
      }
      return result || null;
    } finally {
      if (isProbe) this.probeInFlight = false;
    }
  }
}
