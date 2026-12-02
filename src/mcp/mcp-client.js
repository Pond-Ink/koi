import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const TIMEOUT = 15_000;

function interpolate(value, env) {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => {
    if (env[name] === undefined) throw new Error(`MCP 环境变量 ${name} 未设置`);
    return env[name];
  });
}

function stringMap(value, env, label) {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} 必须是对象`);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (typeof item !== "string") throw new Error(`${label}.${key} 必须是字符串`);
    return [key, interpolate(item, env)];
  }));
}

export function loadMcpConfig({ path, env = process.env } = {}) {
  if (!path) {
    path = "./config/mcp.json";
    if (!existsSync(path)) return {};
  }
  const config = JSON.parse(readFileSync(path, "utf8"));
  if (!config || typeof config.mcpServers !== "object" || !config.mcpServers || Array.isArray(config.mcpServers)) {
    throw new Error("MCP 配置必须包含 mcpServers 对象");
  }
  return Object.fromEntries(Object.entries(config.mcpServers).map(([name, server]) => {
    if (!server || typeof server !== "object" || Array.isArray(server)) throw new Error(`MCP 服务器 ${name} 配置无效`);
    if (server.disabled === true) return [name, { disabled: true }];
    if (!Array.isArray(server.allowedGroups) || !server.allowedGroups.length || server.allowedGroups.some((group) => typeof group !== "string" || !group.trim() || group === "*")) {
      throw new Error(`MCP 服务器 ${name} 必须配置明确的 allowedGroups`);
    }
    if (server.allowedTools !== undefined && (!Array.isArray(server.allowedTools) || server.allowedTools.some((tool) => typeof tool !== "string"))) {
      throw new Error(`MCP 服务器 ${name} 的 allowedTools 必须是字符串数组`);
    }
    const type = server.type || (server.url ? "http" : "stdio");
    const common = { type, allowedGroups: server.allowedGroups, allowedTools: server.allowedTools };
    if (type === "stdio") {
      if (typeof server.command !== "string" || !server.command.trim() || (server.args !== undefined && (!Array.isArray(server.args) || server.args.some((arg) => typeof arg !== "string")))) {
        throw new Error(`MCP 服务器 ${name} 的 command 或 args 无效`);
      }
      return [name, { ...common, command: interpolate(server.command, env), args: (server.args || []).map((arg) => interpolate(arg, env)), env: stringMap(server.env, env, `${name}.env`), ...(server.cwd ? { cwd: interpolate(server.cwd, env) } : {}) }];
    }
    if (type !== "http" && type !== "streamable-http") throw new Error(`MCP 服务器 ${name} 的传输类型不支持`);
    if (typeof server.url !== "string") throw new Error(`MCP 服务器 ${name} 必须配置 url`);
    const url = new URL(interpolate(server.url, env));
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error(`MCP 服务器 ${name} 的 URL 无效`);
    return [name, { ...common, url: url.href, headers: stringMap(server.headers, env, `${name}.headers`) }];
  }));
}

export class McpSession {
  constructor({ servers, groupOpenid, logger }) {
    this.servers = servers;
    this.groupOpenid = groupOpenid;
    this.logger = logger;
    this.clients = [];
    this.tools = new Map();
  }

  async connect() {
    await Promise.all(Object.entries(this.servers).map(async ([name, config]) => {
      if (config.disabled || !config.allowedGroups.includes(this.groupOpenid)) return;
      const client = new Client({ name: "koi", version: "1.0.0" });
      this.clients.push(client);
      const transport = config.type === "stdio"
        ? new StdioClientTransport({ command: config.command, args: config.args, cwd: config.cwd, env: { ...getDefaultEnvironment(), ...config.env }, stderr: "ignore" })
        : new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } });
      try {
        await client.connect(transport, { timeout: TIMEOUT });
        let cursor;
        let pages = 0;
        do {
          const result = await client.listTools(cursor ? { cursor } : {}, { timeout: TIMEOUT });
          for (const tool of result.tools) {
            if (config.allowedTools && !config.allowedTools.includes(tool.name)) continue;
            const id = `mcp_${createHash("sha256").update(JSON.stringify([name, tool.name])).digest("hex").slice(0, 24)}`;
            this.tools.set(id, { client, originalName: tool.name, definition: {
              type: "function", name: id, description: `[${name}] ${tool.name}: ${tool.description || ""}`.slice(0, 1024),
              strict: false, parameters: tool.inputSchema,
            } });
          }
          cursor = result.nextCursor;
          pages += 1;
        } while (cursor && pages < 10);
      } catch {
        // Avoid logging remote errors that may contain access tokens or private data.
        this.logger?.warn("MCP 服务器连接或工具发现失败", { server: name });
        for (const [id, tool] of this.tools) if (tool.client === client) this.tools.delete(id);
        await client.close().catch(() => {});
      }
    }));
    return this;
  }

  definitions() { return [...this.tools.values()].map((tool) => tool.definition); }
  has(name) { return this.tools.has(name); }

  async call(name, args) {
    const tool = this.tools.get(name);
    if (!tool) throw new Error("未知 MCP 工具");
    if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("MCP 工具参数必须是对象");
    const result = await tool.client.callTool({ name: tool.originalName, arguments: args }, undefined, { timeout: TIMEOUT });
    const content = (result.content || []).map((item) => item.type === "text"
      ? { type: "text", text: item.text.slice(0, 12000) }
      : { type: item.type, note: "非文本内容未传递给模型" });
    const output = JSON.stringify({ isError: Boolean(result.isError), content, ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}) });
    return output.length <= 30000 ? output : JSON.stringify({ isError: true, content: [{ type: "text", text: "MCP 工具返回内容过大" }] });
  }

  async close() { await Promise.allSettled(this.clients.map((client) => client.close())); }
}
