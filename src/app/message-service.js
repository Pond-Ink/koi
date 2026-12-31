import { CommandError } from "../commands/command-registry.js";
import { McpSession } from "../mcp/mcp-client.js";
import { formatMessageForAi, formatMessageForLog } from "../ai/message-context.js";
import {
  isSupportedGroupMessageEvent,
  normalizeGroupMessageEvent,
} from "../qq/qq-event-normalizer.js";

function splitText(text, maxChars) {
  const chunks = [];
  let remaining = text.trim();
  while (remaining.length > maxChars) {
    let cut = remaining.lastIndexOf("\n", maxChars);
    if (cut < maxChars / 2) cut = remaining.lastIndexOf(" ", maxChars);
    if (cut < maxChars / 2) cut = maxChars;
    chunks.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

function stripLeadingMentions(text) {
  let remaining = text.trimStart();
  while (remaining.startsWith("<@")) {
    const closingBracket = remaining.indexOf(">");
    if (closingBracket < 3) break;
    remaining = remaining.slice(closingBracket + 1).trimStart();
  }
  return remaining;
}

function classifyMessage(message, { aiEnabled, commandPrefix }) {
  const commandText = message.isExplicitBotMention
    ? stripLeadingMentions(message.text)
    : "";
  if (commandText.startsWith(commandPrefix)) {
    return { kind: "command", commandText };
  }
  if (!aiEnabled) return { kind: "ignored" };
  if (!message.text && !message.imageUrls?.length && !message.replyTo?.imageUrls?.length
    && !message.forwardedMessages?.length && !message.isExplicitBotMention) {
    return { kind: "archive-only" };
  }
  if (message.mentionsAll && !message.isExplicitBotMention) {
    return { kind: "silent-memory", route: "mention-all-silent" };
  }
  return {
    kind: "ai",
    engagement: message.isExplicitBotMention ? "direct" : "selective",
  };
}

export class MessageService {
  constructor({
    qqApi,
    registry,
    aiAgent,
    deduplicator,
    memory,
    chatArchive = null,
    longTermMemory = null,
    mcpServers = {},
    botIdentityResolver,
    aiControl,
    scheduler = null,
    maxReplyChars = 1500,
    clock = Date.now,
    logger,
  }) {
    this.qqApi = qqApi;
    this.registry = registry;
    this.aiAgent = aiAgent;
    this.deduplicator = deduplicator;
    this.memory = memory;
    this.chatArchive = chatArchive;
    this.longTermMemory = longTermMemory;
    this.mcpServers = mcpServers;
    this.botIdentityResolver = botIdentityResolver;
    this.aiControl = aiControl;
    this.scheduler = scheduler;
    this.maxReplyChars = maxReplyChars;
    this.clock = clock;
    this.logger = logger;
    this.groupQueues = new Map();
  }

  async observeLongTermMemory(message) {
    if (!this.longTermMemory || !message.text) return 0;
    try {
      return await this.longTermMemory.observe(message);
    } catch (error) {
      this.logger.error("写入长期记忆失败", { error, msgId: message.msgId });
      return 0;
    }
  }

  async recallLongTermMemory(message) {
    if (!this.longTermMemory) return [];
    try {
      return await this.longTermMemory.recall({
        groupOpenid: message.groupOpenid,
        query: message.text,
      });
    } catch (error) {
      this.logger.error("召回长期记忆失败", { error, msgId: message.msgId });
      return [];
    }
  }

  async waitForIdle() {
    await Promise.allSettled([...this.groupQueues.values()]);
  }

  async handleGatewayPayload(payload) {
    if (!isSupportedGroupMessageEvent(payload)) return false;
    const botMemberOpenid = await this.resolveBotMemberOpenid(payload);
    const message = normalizeGroupMessageEvent(payload, { botMemberOpenid });
    if (!message) return false;
    if (this.deduplicator.isDuplicate(message.dedupKey)) {
      this.logger.debug("忽略重复群消息", { msgId: message.msgId, msgIndex: message.msgIndex });
      return false;
    }

    return this.enqueue(message);
  }

  async resolveBotMemberOpenid(payload) {
    const groupOpenid = payload?.d?.group_openid;
    if (payload?.t !== "GROUP_MESSAGE_CREATE" || !groupOpenid) return null;

    try {
      return await this.botIdentityResolver.getMemberOpenid(String(groupOpenid));
    } catch (error) {
      this.logger.error("获取机器人群身份失败", {
        error,
        groupOpenid: String(groupOpenid),
      });
      return null;
    }
  }

  enqueueGroupTask(groupOpenid, taskFn) {
    const previous = this.groupQueues.get(groupOpenid) || Promise.resolve();
    const current = previous.catch(() => {}).then(taskFn);
    const tracked = current.finally(() => {
      if (this.groupQueues.get(groupOpenid) === tracked) {
        this.groupQueues.delete(groupOpenid);
      }
    });
    this.groupQueues.set(groupOpenid, tracked);
    return tracked;
  }

  enqueue(message) {
    return this.enqueueGroupTask(message.groupOpenid, () => this.processMessage(message));
  }

  async processMessage(message) {
    const aiWasEnabled = this.aiControl.isEnabled(message.groupOpenid);
    const route = classifyMessage(message, {
      aiEnabled: aiWasEnabled,
      commandPrefix: this.registry.prefix,
    });
    const commandContext = {
      message,
      aiControl: this.aiControl,
      scheduler: this.scheduler,
    };
    const memoryContent = formatMessageForAi(message);
    const logContent = formatMessageForLog(message);

    if (route.kind === "ignored") {
      this.logMessageHandling(message, "", "AI 回避期间忽略", {
        route: "ai-avoid",
      });
      return true;
    }
    const archived = aiWasEnabled && this.chatArchive
      && this.saveArchiveRecord(message, () => this.chatArchive.recordIncoming(message));
    if (route.kind === "archive-only") {
      this.logMessageHandling(message, logContent, archived ? "已保存群聊记录" : "群聊记录未保存", {
        route: archived ? "archive-only" : "archive-error",
      });
      return true;
    }
    if (route.kind === "silent-memory") {
      return this.rememberWithoutReply(message, memoryContent, logContent, route.route);
    }
    let result;
    try {
      result = await this.executeRoute(route, message, commandContext);
    } catch (error) {
      if (route.engagement === "selective") {
        this.logger.error("旁听群消息时 AI 处理失败，已静默降级", { error, msgId: message.msgId });
        return this.rememberWithoutReply(message, memoryContent, logContent, "ai-observe-fallback");
      }
      if (error instanceof CommandError) {
        result = { text: `命令错误：${error.message}`, route: "command-error" };
      } else {
        this.logger.error("生成群聊回复失败", { error, msgId: message.msgId });
        result = { text: "处理消息时发生错误，请稍后重试。", route: "error" };
      }
    }

    if (route.engagement === "selective" && result.text === null) {
      return this.rememberWithoutReply(message, memoryContent, logContent, result.route);
    }

    let replyChunks;
    try {
      replyChunks = await this.sendReply(message, result.text, aiWasEnabled);
    } catch (error) {
      if (aiWasEnabled && this.aiControl.isEnabled(message.groupOpenid) && route.kind !== "command") {
        await this.memory.addUserMessage(message.groupOpenid, memoryContent).catch(() => {});
      }
      throw error;
    }
    const aiIsEnabledAfter = this.aiControl.isEnabled(message.groupOpenid);
    if (aiWasEnabled && aiIsEnabledAfter) {
      await this.memory.addTurn(message.groupOpenid, {
        user: memoryContent,
        assistant: result.text,
      });
    }
    const remembered = route.kind === "command" || !aiIsEnabledAfter
      ? 0
      : await this.observeLongTermMemory(message);
    this.logMessageHandling(message, logContent, "已处理消息", {
      route: result.route,
      commandName: result.commandName,
      replyChunks,
      longTermOperations: remembered,
    });
    return true;
  }

  async executeRoute(route, message, commandContext) {
    if (route.kind === "command") {
      return {
        ...(await this.registry.executeSlash(route.commandText, commandContext)),
        route: "slash",
      };
    }

    const mcp = route.engagement === "direct" && Object.keys(this.mcpServers).length
      ? await new McpSession({ servers: this.mcpServers, groupOpenid: message.groupOpenid, logger: this.logger }).connect()
      : null;
    const tools = this.registry.toAiTools().filter((tool) => (
      this.scheduler || tool.name !== "command_schedule"
    ));
    try {
      return await this.aiAgent.respond({
        message,
        history: await this.memory.get(message.groupOpenid),
        longTermMemories: await this.recallLongTermMemory(message),
        tools,
        executeTool: (name, args) => this.registry.executeTool(name, args, commandContext),
        searchHistory: this.chatArchive
          ? (args) => this.chatArchive.search(message.groupOpenid, args, {
            excludeMessageId: message.msgId,
            currentMemberOpenid: message.memberOpenid,
          })
          : undefined,
        readForwarded: this.chatArchive
          ? (args) => this.chatArchive.readForwarded(message.groupOpenid, args, message.forwardedMessages)
          : undefined,
        engagement: route.engagement,
        mcp,
      });
    } finally {
      if (mcp) await mcp.close();
    }
  }

  async rememberWithoutReply(message, memoryContent, logContent, route) {
    await this.memory.addUserMessage(message.groupOpenid, memoryContent);
    const remembered = await this.observeLongTermMemory(message);
    this.logMessageHandling(message, logContent, "已静默写入记忆", {
      route,
      longTermOperations: remembered,
    });
    return true;
  }

  logMessageHandling(message, content, action, details = {}) {
    this.logger.info("群消息处理", {
      eventType: message.type,
      msgId: message.msgId,
      groupOpenid: message.groupOpenid,
      content,
      action,
      ...details,
    });
  }

  saveArchiveRecord(message, operation) {
    try {
      operation();
      return true;
    } catch (error) {
      this.logger.error("保存完整聊天记录失败", { error, msgId: message.msgId });
      return false;
    }
  }

  async sendReply(message, text, archiveEnabled) {
    const chunks = splitText(text, this.maxReplyChars);
    for (let index = 0; index < chunks.length; index += 1) {
      const response = await this.qqApi.sendGroupText({
        groupOpenid: message.groupOpenid,
        content: chunks[index],
        msgId: message.msgId,
        msgSeq: index + 1,
      });
      if (archiveEnabled && this.chatArchive) {
        this.saveArchiveRecord(message, () => this.chatArchive.recordReply(message, {
          content: chunks[index],
          msgSeq: index + 1,
          response,
        }));
      }
    }
    return chunks.length;
  }

  async sendProactive(groupOpenid, text, { triggerKey, archiveEnabled }) {
    const chunks = splitText(text, this.maxReplyChars);
    for (let index = 0; index < chunks.length; index += 1) {
      const response = await this.qqApi.sendGroupText({
        groupOpenid,
        content: chunks[index],
      });
      if (archiveEnabled && this.chatArchive) {
        this.saveArchiveRecord(
          { msgId: `scheduled:${triggerKey}` },
          () => this.chatArchive.recordProactive({
            groupOpenid,
            triggerKey,
            content: chunks[index],
            msgSeq: index + 1,
            response,
          }),
        );
      }
    }
    return chunks.length;
  }

  runScheduledTask(task) {
    return this.enqueueGroupTask(task.groupOpenid, async () => {
      const now = this.clock();
      const triggerKey = `${task.id}:${now}`;
      const aiEnabled = this.aiControl.isEnabled(task.groupOpenid);

      if (task.mode === "reminder") {
        const sentChunks = await this.sendProactive(task.groupOpenid, task.content, {
          triggerKey,
          archiveEnabled: aiEnabled,
        });
        if (aiEnabled && this.aiControl.isEnabled(task.groupOpenid)) {
          await this.memory.addAssistantMessage(task.groupOpenid, task.content);
        }
        this.logger.info("定时任务已执行", {
          taskId: task.id,
          groupOpenid: task.groupOpenid,
          mode: task.mode,
          sentChunks,
          aiEnabled,
        });
        return { skipped: false, sentChunks };
      }

      if (!aiEnabled) {
        this.logger.info("群聊处于 AI 回避状态，跳过 AI 定时任务", {
          taskId: task.id,
          groupOpenid: task.groupOpenid,
        });
        return { skipped: true, reason: "群聊处于 AI 回避状态，已跳过执行" };
      }

      const syntheticMessage = {
        type: "SCHEDULED_TASK",
        msgId: `scheduled-${task.id}-${now}`,
        scheduledTaskId: task.id,
        groupOpenid: task.groupOpenid,
        memberOpenid: task.creatorOpenid || "system",
        username: task.creatorName || "群成员",
        text: task.content,
        rawText: task.content,
        sentAt: now,
        isExplicitBotMention: true,
        mentionsAll: false,
        mentions: [],
        attachments: [],
        imageUrls: [],
        forwardedMessages: [],
        replyTo: null,
      };

      const mcp = Object.keys(this.mcpServers).length
        ? await new McpSession({ servers: this.mcpServers, groupOpenid: task.groupOpenid, logger: this.logger }).connect()
        : null;
      let result;
      try {
        result = await this.aiAgent.respond({
          message: syntheticMessage,
          history: await this.memory.get(task.groupOpenid),
          longTermMemories: await this.recallLongTermMemory(syntheticMessage),
          tools: [],
          executeTool: async () => {
            throw new CommandError("定时 AI 任务不允许调用本地命令");
          },
          searchHistory: this.chatArchive
            ? (args) => this.chatArchive.search(task.groupOpenid, args, {
              currentMemberOpenid: task.creatorOpenid || null,
            })
            : undefined,
          readForwarded: this.chatArchive
            ? (args) => this.chatArchive.readForwarded(task.groupOpenid, args, [])
            : undefined,
          engagement: "scheduled",
          mcp,
        });
      } finally {
        if (mcp) await mcp.close();
      }

      const sentChunks = await this.sendProactive(task.groupOpenid, result.text, {
        triggerKey,
        archiveEnabled: true,
      });
      if (this.aiControl.isEnabled(task.groupOpenid)) {
        await this.memory.addAssistantMessage(task.groupOpenid, result.text);
      }
      this.logger.info("定时任务已执行", {
        taskId: task.id,
        groupOpenid: task.groupOpenid,
        mode: task.mode,
        route: result.route,
        sentChunks,
      });
      return { skipped: false, sentChunks };
    });
  }
}
