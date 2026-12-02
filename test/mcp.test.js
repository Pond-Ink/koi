import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { McpSession, loadMcpConfig } from "../src/mcp/mcp-client.js";
import { OpenAIResponsesAgent } from "../src/ai/openai-responses-agent.js";

test("真实 stdio MCP 服务按群和工具白名单发现、调用并关闭", async () => {
  const servers = { sample: { type: "stdio", command: process.execPath,
    args: [fileURLToPath(new URL("../fixtures/mcp-test-server.mjs", import.meta.url))], env: {},
    allowedGroups: ["group-a"], allowedTools: ["echo"] } };
  const denied = await new McpSession({ servers, groupOpenid: "group-b" }).connect();
  assert.deepEqual(denied.definitions(), []);
  await denied.close();
  const session = await new McpSession({ servers, groupOpenid: "group-a" }).connect();
  try {
    const [tool] = session.definitions();
    assert.equal(session.definitions().length, 1);
    assert.match(tool.description, /sample.*echo/);
    assert.deepEqual(JSON.parse(await session.call(tool.name, { text: "真实工具返回" })).content, [{ type: "text", text: "真实工具返回" }]);
    await assert.rejects(session.call("unknown", {}), /未知/);
  } finally { await session.close(); }
});

test("模型调用 MCP 后收到工具结果再生成回复", async () => {
  const requests = [];
  const definition = { type: "function", name: "mcp_test", description: "查询", strict: false, parameters: { type: "object", properties: {} } };
  const mcp = { definitions: () => [definition], has: (name) => name === definition.name,
    call: async (name, args) => JSON.stringify({ content: [{ type: "text", text: `结果 ${args.value}` }] }) };
  const agent = new OpenAIResponsesAgent({ model: "test", client: { responses: { async create(request) {
    requests.push(request);
    return requests.length === 1
      ? { output: [{ type: "function_call", name: "mcp_test", call_id: "call_1", arguments: '{"value":42}' }] }
      : { output_text: "查询结果是 42" };
  } } } });
  const result = await agent.respond({ message: { username: "用户", text: "帮我查询" }, history: [], mcp });
  assert.equal(result.route, "ai-mcp");
  assert.equal(result.text, "查询结果是 42");
  assert.equal(requests[0].tools[0].name, "mcp_test");
  assert.equal(requests[1].input.at(-1).type, "function_call_output");
  assert.match(requests[1].input.at(-1).output, /结果 42/);
});

test("示例配置的服务器默认禁用且不需要填写密钥", () => {
  const servers = loadMcpConfig({ path: fileURLToPath(new URL("../config/mcp.example.json", import.meta.url)), env: {} });
  assert.ok(Object.values(servers).every((server) => server.disabled));
});

test("配置文件替换环境变量，缺少群白名单或变量时拒绝启动", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "koi-mcp-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "mcp.json");
  const server = { url: "https://example.invalid/mcp", headers: { Authorization: "Bearer ${TOKEN}" }, allowedGroups: ["group-a"] };
  writeFileSync(path, JSON.stringify({ mcpServers: { remote: server } }));
  assert.equal(loadMcpConfig({ path, env: { TOKEN: "secret" } }).remote.headers.Authorization, "Bearer secret");
  assert.throws(() => loadMcpConfig({ path, env: {} }), /TOKEN/);
  delete server.allowedGroups;
  writeFileSync(path, JSON.stringify({ mcpServers: { remote: server } }));
  assert.throws(() => loadMcpConfig({ path, env: {} }), /allowedGroups/);
});

test("真实 Streamable HTTP MCP 服务携带授权头发现并调用工具", async (t) => {
  const http = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer test-token") { res.writeHead(401).end(); return; }
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    const server = new Server({ name: "http-test", version: "1.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "hello", inputSchema: { type: "object", properties: {} } }] }));
    server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: "text", text: "http-ok" }] }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => http.close(resolve)));
  const session = new McpSession({ groupOpenid: "g", servers: { remote: { type: "http", url: `http://127.0.0.1:${http.address().port}/mcp`, headers: { Authorization: "Bearer test-token" }, allowedGroups: ["g"] } } });
  try {
    await session.connect();
    const [tool] = session.definitions();
    assert.ok(tool);
    assert.match(await session.call(tool.name, {}), /http-ok/);
  } finally { await session.close(); }
});

test("MCP 连接失败不影响其他服务器，且不会泄漏错误详情", async () => {
  const messages = [];
  const servers = {
    broken: { type: "stdio", command: "koi-nonexistent-mcp-command", args: [], env: {}, allowedGroups: ["g"] },
    working: { type: "stdio", command: process.execPath, args: [fileURLToPath(new URL("../fixtures/mcp-test-server.mjs", import.meta.url))], env: {}, allowedGroups: ["g"] },
  };
  const session = new McpSession({ servers, groupOpenid: "g", logger: { warn: (...args) => messages.push(args) } });
  try {
    await session.connect();
    assert.equal(session.definitions().length, 2);
    assert.deepEqual(messages, [["MCP 服务器连接或工具发现失败", { server: "broken" }]]);
  } finally { await session.close(); }
});

test("旁听不暴露或执行 MCP 工具", async () => {
  const requests = [];
  let called = false;
  const mcp = { definitions: () => [{ type: "function", name: "mcp_hidden", parameters: { type: "object" } }],
    has: () => true, call: () => { called = true; } };
  const agent = new OpenAIResponsesAgent({ model: "test", client: { responses: { async create(request) {
    requests.push(request); return { output_text: "[[KOI_NO_REPLY]]" };
  } } } });
  const result = await agent.respond({ message: { username: "用户", text: "讨论" }, history: [], engagement: "selective", mcp });
  assert.equal(result.text, null);
  assert.ok(!requests[0].tools.some((tool) => tool.name === "mcp_hidden"));
  assert.equal(called, false);
});
