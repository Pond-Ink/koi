import { OpenAIResponsesAgent } from "./ai/openai-responses-agent.js";
import { ChatCompletionsClient } from "./ai/chat-completions-client.js";
import { LangChainGroupMemory } from "./app/langchain-group-memory.js";
import { EventDeduplicator } from "./app/event-deduplicator.js";
import { GroupAiControl } from "./app/group-ai-control.js";
import { MessageService } from "./app/message-service.js";
import { LongTermMemoryService } from "./app/long-term-memory-service.js";
import { ScheduledTaskService } from "./app/scheduled-task-service.js";
import { createBuiltinCommandRegistry } from "./commands/builtins/index.js";
import { loadConfig } from "./config.js";
import { createLogger } from "./infra/logger.js";
import { LongTermMemoryExtractor } from "./memory/long-term-memory-extractor.js";
import { OpenAISdkEmbeddings } from "./memory/openai-embeddings.js";
import { SqliteDatabase } from "./memory/sqlite-database.js";
import { SqliteChatArchive } from "./memory/sqlite-chat-archive.js";
import { SqliteLongTermMemoryStore } from "./memory/sqlite-long-term-memory-store.js";
import { SqliteScheduledTaskStore } from "./memory/sqlite-scheduled-task-store.js";
import { loadMcpConfig } from "./mcp/mcp-client.js";
import { loadPersona } from "./persona/persona-loader.js";
import { AccessTokenManager } from "./qq/access-token-manager.js";
import { GroupBotIdentityResolver } from "./qq/group-bot-identity-resolver.js";
import { QqApiClient } from "./qq/qq-api-client.js";
import { QqGatewayClient } from "./qq/qq-gateway-client.js";

const config = loadConfig();
const logger = createLogger({ level: config.logLevel });
const persona = loadPersona({ personaUrl: config.persona.configPath });
const mcpServers = loadMcpConfig({ path: process.env.MCP_CONFIG_PATH });

const tokenManager = new AccessTokenManager({
  appId: config.qq.appId,
  appSecret: config.qq.appSecret,
  requestTimeoutMs: config.qq.requestTimeoutMs,
  endpoint: `${config.qq.apiBaseUrl}/app/getAppAccessToken`,
});

const qqApi = new QqApiClient({
  tokenManager,
  baseUrl: config.qq.apiBaseUrl,
  requestTimeoutMs: config.qq.requestTimeoutMs,
  maxRetries: config.qq.maxRetries,
  logger,
});

const registry = createBuiltinCommandRegistry({ prefix: config.bot.commandPrefix });
const chatCompletionsClient = config.ai.chatCompletions
  ? new ChatCompletionsClient({ ...config.ai.chatCompletions, logger })
  : null;
const aiAgent = new OpenAIResponsesAgent({ ...config.ai, persona, chatCompletionsClient });
const database = new SqliteDatabase({ filename: config.memory.databasePath });
const embeddings = new OpenAISdkEmbeddings({
  ...config.ai,
  apiKey: config.memory.embeddingApiKey,
  model: config.memory.embeddingModel,
  baseUrl: config.memory.embeddingBaseUrl,
});
const longTermMemory = new LongTermMemoryService({
  extractor: new LongTermMemoryExtractor({
    ...config.ai,
    model: config.memory.extractionModel,
    maxOperations: config.memory.maxOperationsPerMessage,
  }),
  embeddings,
  store: new SqliteLongTermMemoryStore({ database }),
  recallLimit: config.memory.recallLimit,
  candidateLimit: config.memory.candidateLimit,
  minimumSimilarity: config.memory.minimumSimilarity,
});
const scheduledTaskStore = new SqliteScheduledTaskStore({ database });
const scheduler = new ScheduledTaskService({
  store: scheduledTaskStore,
  ...config.scheduler,
  logger,
});
const messageService = new MessageService({
  qqApi,
  registry,
  aiAgent,
  deduplicator: new EventDeduplicator({ ttlMs: config.bot.dedupTtlMs }),
  memory: new LangChainGroupMemory({
    database,
    maxMessages: config.memory.historyMessages,
  }),
  chatArchive: new SqliteChatArchive({ database, botName: persona.name }),
  longTermMemory,
  mcpServers,
  botIdentityResolver: new GroupBotIdentityResolver({ qqApi }),
  aiControl: new GroupAiControl({ database }),
  scheduler: config.scheduler.enabled ? scheduler : null,
  maxReplyChars: config.bot.maxReplyChars,
  logger,
});
scheduler.setTriggerHandler((task) => messageService.runScheduledTask(task));

const gateway = new QqGatewayClient({
  apiClient: qqApi,
  tokenManager,
  intents: config.qq.intents,
  onDispatch: (payload) => messageService.handleGatewayPayload(payload),
  logger,
  reconnectBaseDelayMs: config.qq.reconnectBaseDelayMs,
  reconnectMaxDelayMs: config.qq.reconnectMaxDelayMs,
});

let cleanupPromise = null;
function cleanup() {
  if (!cleanupPromise) {
    cleanupPromise = (async () => {
      scheduler.stop();
      await scheduler.waitForIdle();
      await messageService.waitForIdle();
      database.close();
    })();
  }
  return cleanupPromise;
}

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info("收到退出信号", { signal });
  gateway.stop();
  await cleanup();
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

logger.info("启动 QQ 群聊机器人", {
  intents: config.qq.intents,
  model: config.ai.model,
  webSearch: config.ai.webSearch,
  chatCompletionsModel: config.ai.chatCompletions?.model ?? null,
  persona: persona.name,
  memoryDatabase: database.filename,
  schedulerEnabled: config.scheduler.enabled,
});
try {
  // Start before gateway.start(), which loops until shutdown.
  if (config.scheduler.enabled) scheduler.start();
  await gateway.start();
} finally {
  await cleanup();
}
