import assert from "node:assert/strict";
import test from "node:test";
import { ChatCompletionsClient } from "../src/ai/chat-completions-client.js";
import { OpenAIResponsesAgent } from "../src/ai/openai-responses-agent.js";

const baseUrl = "https://bridge.example/proxy/madmodel/v1";
const model = "DeepSeek-V4.1-Flash";
const message = { username: "成员", text: "你好" };

function bridgeConfig(options = {}) {
  return { baseUrl, model, apiKey: "bridge-key", timeoutMs: 20_000, cooldownMs: 60_000, ...options };
}

function completion(content) {
  return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
}

test("转发超时后同一条消息走官方，冷却后仅放行一个恢复请求", async () => {
  let now = 1_000;
  let bridgeCalls = 0;
  let releaseProbe;
  const probe = new Promise((resolve) => { releaseProbe = resolve; });
  const logEntries = [];
  const officialRequests = [];
  const chatCompletionsClient = new ChatCompletionsClient(bridgeConfig({
    clock: () => now,
    logger: { warn: (message, fields) => logEntries.push({ message, ...fields }), info: (message) => logEntries.push({ message }) },
    async fetchImpl(url, init) {
      bridgeCalls += 1;
      assert.equal(url, `${baseUrl}/chat/completions`);
      assert.equal(init.headers.Authorization, "Bearer bridge-key");
      assert.equal(init.redirect, "error");
      const request = JSON.parse(init.body);
      assert.equal(request.model, model);
      assert.match(request.messages.at(-1).content, /你好/);
      if (bridgeCalls === 1) throw new DOMException("timeout", "TimeoutError");
      if (bridgeCalls === 2) return probe;
      return completion("转发正常");
    },
  }));
  const agent = new OpenAIResponsesAgent({
    model: "official-model", chatCompletionsClient,
    client: { responses: { async create(body) {
      officialRequests.push(body);
      return { output_text: "官方回复" };
    } } },
  });
  const respond = () => agent.respond({ message, history: [] });
  assert.equal((await respond()).text, "官方回复");
  assert.equal((await respond()).text, "官方回复");
  assert.equal(bridgeCalls, 1);

  now += 60_000;
  const restoring = respond();
  assert.equal((await respond()).text, "官方回复");
  assert.equal(bridgeCalls, 2);
  releaseProbe(completion("转发恢复"));
  assert.equal((await restoring).text, "转发恢复");
  assert.equal((await respond()).text, "转发正常");
  assert.equal(bridgeCalls, 3);
  assert.equal(officialRequests.length, 3);
  assert.ok(officialRequests.every((request) => request.model === "official-model" && request.store === false));
  assert.equal(logEntries[0].reason, "timeout");
  assert.match(logEntries[1].message, /恢复/);
});

test("MadModel 接收图片和工具，MCP 执行后转发断开时用官方整理已有结果", async () => {
  const bridgeRequests = [];
  const officialRequests = [];
  const definition = { type: "function", name: "mcp_status", parameters: { type: "object" } };
  let executions = 0;
  const mcp = {
    definitions: () => [definition],
    has: (name) => name === definition.name,
    async call() { executions += 1; return "existing result"; },
  };
  const chatCompletionsClient = new ChatCompletionsClient(bridgeConfig({
    profile: "madmodel",
    async fetchImpl(_url, { body }) {
      bridgeRequests.push(JSON.parse(body));
      if (bridgeRequests.length > 1) return new Response(null, { status: 503 });
      return Response.json({ choices: [{ message: { tool_calls: [
        { id: "call_mcp", type: "function", function: { name: definition.name, arguments: "{}" } },
      ] } }] });
    },
  }));
  const agent = new OpenAIResponsesAgent({
    model: "official-model", chatCompletionsClient, reasoningEffort: "high",
    client: { responses: { async create(body) {
      officialRequests.push(body);
      return { output_text: "查询成功" };
    } } },
  });
  const image = "https://example.invalid/image.png";
  const result = await agent.respond({ message: { ...message, imageUrls: [image] }, history: [], mcp });
  assert.deepEqual(result, { route: "ai-mcp", text: "查询成功" });
  assert.equal(executions, 1);
  assert.deepEqual(bridgeRequests[0].messages.at(-1).content[1], {
    type: "image_url", image_url: { url: image, detail: "auto" },
  });
  assert.equal(bridgeRequests[0].tools[0].function.name, definition.name);
  assert.equal(bridgeRequests[0].reasoning_effort, "high");
  assert.ok(!("temperature" in bridgeRequests[0]) && !("top_p" in bridgeRequests[0]));
  assert.equal(bridgeRequests[1].thinking.type, "disabled");
  assert.deepEqual(bridgeRequests[1].messages.at(-1), {
    role: "tool", tool_call_id: "call_mcp", content: "existing result",
  });
  assert.equal(officialRequests.length, 1);
  assert.deepEqual(officialRequests[0].input.at(-1), {
    type: "function_call_output", call_id: "call_mcp", output: "existing result",
  });
});

test("Chat Completions 模型可以决定联网，实际搜索请求只走官方 API", async () => {
  const query = "产品官方发布公告";
  const source = "https://example.invalid/release";
  const bridgeCalls = [];
  const chatCompletionsClient = new ChatCompletionsClient(bridgeConfig({
    async fetchImpl(_url, { body }) {
      const payload = JSON.parse(body);
      bridgeCalls.push(payload);
      if (bridgeCalls.length === 1) {
        assert.equal(payload.tools[0].function.name, "request_web_search");
        return Response.json({ choices: [{ message: { tool_calls: [{
          id: "call_search", type: "function",
          function: { name: "request_web_search", arguments: JSON.stringify({ query }) },
        }] } }] });
      }
      assert.equal(payload.tools, undefined);
      assert.match(payload.messages.at(-1).content, /联网核实结果/);
      return completion("刚查了，已经发布了。");
    },
  }));
  const agent = new OpenAIResponsesAgent({
    model: "official-model", webSearch: "deepseek", chatCompletionsClient,
    client: { responses: { async create(body) {
      assert.deepEqual(body.tools, [{ type: "deepseek_web_search" }]);
      assert.deepEqual(body.input, [{ role: "user", content: query }]);
      return {
        status: "completed", output_text: "已发布",
        output: [{ type: "web_search_call", status: "completed", page: { url: source } }],
      };
    } } },
  });
  const result = await agent.respond({ message, history: [] });
  assert.equal(bridgeCalls.length, 2);
  assert.deepEqual(result, { route: "ai-search", text: `刚查了，已经发布了。\n\n参考来源：\n${source}` });
});

test("标准 Chat Completions 后端可用独立模型和无鉴权地址，不收到 MadModel 扩展", async () => {
  let captured;
  const chatCompletionsClient = new ChatCompletionsClient(bridgeConfig({
    baseUrl: "http://localhost:8000/custom/v1",
    model: "generic-model",
    apiKey: null,
    async fetchImpl(url, { body, headers }) {
      captured = { url, payload: JSON.parse(body), headers };
      return completion("主线路回复");
    },
  }));
  const agent = new OpenAIResponsesAgent({
    model: "official-model", chatCompletionsClient, reasoningEffort: "high",
    client: { responses: { async create() { assert.fail("不应调用备用 API"); } } },
  });
  assert.deepEqual(await agent.respond({ message, history: [] }), { route: "ai-text", text: "主线路回复" });
  assert.equal(captured.url, "http://localhost:8000/custom/v1/chat/completions");
  assert.deepEqual(captured.headers, { "Content-Type": "application/json" });
  assert.deepEqual(Object.keys(captured.payload).sort(), ["messages", "model", "stream"]);
  assert.equal(captured.payload.model, "generic-model");
});
