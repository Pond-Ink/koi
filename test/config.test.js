import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.js";

function baseEnv(overrides = {}) {
  return {
    QQ_BOT_APP_ID: "app-id",
    QQ_BOT_APP_SECRET: "app-secret",
    OPENAI_API_KEY: "api-key",
    OPENAI_MODEL: "text-default",
    OPENAI_BASE_URL: "https://text.example/v1/",
    ...overrides,
  };
}

test("文本处理与 Embedding 可使用不同的模型和 BASE_URL", () => {
  const env = baseEnv({
    OPENAI_TEXT_API_KEY: "text-api-key",
    OPENAI_TEXT_MODEL: "text-model",
    OPENAI_TEXT_BASE_URL: "https://text-provider.example/v1/",
    OPENAI_MEMORY_MODEL: "memory-model",
    OPENAI_EMBEDDING_API_KEY: "embedding-api-key",
    OPENAI_EMBEDDING_MODEL: "embedding-model",
    OPENAI_EMBEDDING_BASE_URL: "https://embedding-provider.example/v1/",
  });
  delete env.OPENAI_API_KEY;
  const config = loadConfig({
    env,
  });

  assert.equal(config.ai.apiKey, "text-api-key");
  assert.equal(config.ai.model, "text-model");
  assert.equal(config.ai.baseUrl, "https://text-provider.example/v1");
  assert.equal(config.ai.reasoningEffort, "high");
  assert.equal(config.memory.extractionModel, "memory-model");
  assert.equal(config.memory.embeddingModel, "embedding-model");
  assert.equal(config.memory.embeddingBaseUrl, "https://embedding-provider.example/v1");
  assert.equal(config.memory.embeddingApiKey, "embedding-api-key");
});

test("未配置专用地址时 Embedding 沿用文本处理配置", () => {
  const config = loadConfig({ env: baseEnv() });

  assert.equal(config.ai.model, "text-default");
  assert.equal(config.ai.apiKey, "api-key");
  assert.equal(config.ai.baseUrl, "https://text.example/v1");
  assert.equal(config.memory.extractionModel, "text-default");
  assert.equal(config.memory.embeddingBaseUrl, "https://text.example/v1");
  assert.equal(config.memory.embeddingApiKey, "api-key");
});

test("推理强度可由环境变量覆盖", () => {
  assert.equal(
    loadConfig({ env: baseEnv({ OPENAI_REASONING_EFFORT: "low" }) }).ai.reasoningEffort,
    "low",
  );

  const configUrl = new URL("../config.json", import.meta.url);
  const config = loadConfig({
    env: baseEnv(),
    configUrl,
  });
  assert.equal(config.ai.reasoningEffort, "high");
});

test("已有 MadModel 配置可继续使用独立凭据", () => {
  assert.equal(loadConfig({ env: baseEnv() }).ai.chatCompletions, null);
  const config = loadConfig({ env: baseEnv({
    MADMODEL_BASE_URL: "https://bridge.example/proxy/madmodel/v1/",
    MADMODEL_API_KEY: "bridge-key",
    MADMODEL_TIMEOUT_MS: "15000",
  }) });
  assert.deepEqual(config.ai.chatCompletions, {
    baseUrl: "https://bridge.example/proxy/madmodel/v1",
    apiKey: "bridge-key",
    model: "DeepSeek-V4.1-Flash",
    profile: "madmodel",
    timeoutMs: 15_000,
    cooldownMs: 60_000,
  });
  assert.equal(config.ai.apiKey, "api-key");
  assert.throws(() => loadConfig({ env: baseEnv({ MADMODEL_BASE_URL: "https://bridge.example/v1" }) }), /MADMODEL_API_KEY/);
});

test("通用 Chat Completions 配置优先并支持选择 MadModel 适配", () => {
  const env = baseEnv({
    MADMODEL_BASE_URL: "https://old-bridge.example/v1",
    MADMODEL_API_KEY: "legacy-token",
    CHAT_COMPLETIONS_BASE_URL: "http://localhost:8000/v1/",
    CHAT_COMPLETIONS_MODEL: "generic-model",
  });
  assert.deepEqual(loadConfig({ env }).ai.chatCompletions, {
    baseUrl: "http://localhost:8000/v1",
    model: "generic-model",
    apiKey: null,
    profile: "standard",
    timeoutMs: 20_000,
    cooldownMs: 60_000,
  });
  const madModelEnv = { ...env, CHAT_COMPLETIONS_PROFILE: "madmodel" };
  assert.throws(() => loadConfig({ env: madModelEnv }), /CHAT_COMPLETIONS_API_KEY/);
  const config = loadConfig({ env: { ...madModelEnv, CHAT_COMPLETIONS_API_KEY: "profile-token" } });
  assert.equal(config.ai.chatCompletions.profile, "madmodel");
  assert.equal(config.ai.chatCompletions.apiKey, "profile-token");
});

test("DeepSeek Flash 自动启用联网搜索，其他服务商保持原行为，可显式覆盖", () => {
  const deepseekEnv = baseEnv({
    OPENAI_TEXT_MODEL: "deepseek-v4-flash",
    OPENAI_TEXT_BASE_URL: "https://api.deepseek.com/v1",
  });
  assert.equal(loadConfig({ env: deepseekEnv }).ai.webSearch, "deepseek");
  assert.equal(loadConfig({ env: { ...deepseekEnv, OPENAI_TEXT_MODEL: "deepseek-flash" } }).ai.webSearch, "deepseek");
  assert.equal(loadConfig({ env: { ...deepseekEnv, OPENAI_WEB_SEARCH: "off" } }).ai.webSearch, null);
  assert.equal(loadConfig({ env: baseEnv() }).ai.webSearch, null);
  assert.equal(loadConfig({ env: baseEnv({ OPENAI_WEB_SEARCH: "deepseek" }) }).ai.webSearch, "deepseek");
  assert.throws(() => loadConfig({ env: baseEnv({ OPENAI_WEB_SEARCH: "invalid" }) }), /OPENAI_WEB_SEARCH/);
});

test("定时任务配置支持默认值、环境变量覆盖与校验", () => {
  const defaults = loadConfig({ env: baseEnv() }).scheduler;
  assert.deepEqual(defaults, {
    enabled: true,
    pollIntervalMs: 15_000,
    maxActiveTasksPerGroup: 20,
    minCronIntervalMs: 300_000,
    maxOverdueMs: 3_600_000,
  });

  const overridden = loadConfig({
    env: baseEnv({ SCHEDULER_ENABLED: "false", SCHEDULER_POLL_INTERVAL_MS: "5000" }),
  }).scheduler;
  assert.equal(overridden.enabled, false);
  assert.equal(overridden.pollIntervalMs, 5_000);
  assert.equal(loadConfig({ env: baseEnv({ SCHEDULER_ENABLED: "1" }) }).scheduler.enabled, true);
  assert.equal(loadConfig({ env: baseEnv({ SCHEDULER_ENABLED: "0" }) }).scheduler.enabled, false);

  assert.throws(
    () => loadConfig({ env: baseEnv({ SCHEDULER_ENABLED: "yes" }) }),
    /SCHEDULER_ENABLED/,
  );
  assert.throws(
    () => loadConfig({ env: baseEnv({ SCHEDULER_POLL_INTERVAL_MS: "0" }) }),
    /SCHEDULER_POLL_INTERVAL_MS/,
  );
});
