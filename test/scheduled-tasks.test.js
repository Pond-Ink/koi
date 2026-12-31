import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OpenAIResponsesAgent } from "../src/ai/openai-responses-agent.js";
import { EventDeduplicator } from "../src/app/event-deduplicator.js";
import { GroupAiControl } from "../src/app/group-ai-control.js";
import { LangChainGroupMemory } from "../src/app/langchain-group-memory.js";
import { MessageService } from "../src/app/message-service.js";
import { ScheduledTaskError, ScheduledTaskService } from "../src/app/scheduled-task-service.js";
import { createBuiltinCommandRegistry } from "../src/commands/builtins/index.js";
import { SqliteChatArchive } from "../src/memory/sqlite-chat-archive.js";
import { SqliteDatabase } from "../src/memory/sqlite-database.js";
import { SqliteScheduledTaskStore } from "../src/memory/sqlite-scheduled-task-store.js";
import { QqApiError } from "../src/qq/qq-api-client.js";
import {
  formatBeijingShortTime,
  nextCronRunAt,
  parseCronExpression,
  parseOnceTime,
  validateCronMinInterval,
} from "../src/scheduler/schedule-parser.js";

const logger = { debug() {}, info() {}, warn() {}, error() {} };

function atEvent({ id, groupOpenid = "group-1", memberOpenid = "member-1", username = "小明", content }) {
  return {
    id: `event-${id}`,
    op: 0,
    s: 1,
    t: "GROUP_AT_MESSAGE_CREATE",
    d: {
      id,
      content,
      group_openid: groupOpenid,
      author: { member_openid: memberOpenid, username, bot: false },
      mentions: [{ member_openid: "bot-member-openid", bot: true, username: "Koi" }],
      message_scene: { ext: [`msg_idx=${id}`] },
    },
  };
}

function createHarness({
  now = Date.parse("2026-12-31T08:00:00+08:00"),
  aiAgent,
  longTermMemory = null,
  enableScheduler = true,
  sendGroupText,
  maxActiveTasksPerGroup = 20,
  minCronIntervalMs = 300_000,
  maxOverdueMs = 3_600_000,
} = {}) {
  let currentNow = now;
  const clock = () => currentNow;
  const sent = [];
  const database = new SqliteDatabase();
  const memory = new LangChainGroupMemory({ database });
  const archive = new SqliteChatArchive({ database, clock });
  const aiControl = new GroupAiControl({ database, clock });
  const store = new SqliteScheduledTaskStore({ database, clock });
  const scheduler = new ScheduledTaskService({
    store,
    enabled: enableScheduler,
    pollIntervalMs: 60_000,
    maxActiveTasksPerGroup,
    minCronIntervalMs,
    maxOverdueMs,
    clock,
    logger,
  });
  const service = new MessageService({
    qqApi: {
      async sendGroupText(message) {
        const response = await sendGroupText?.(message);
        sent.push(message);
        return response ?? { id: `sent-${sent.length}` };
      },
    },
    registry: createBuiltinCommandRegistry(),
    aiAgent: aiAgent || { async respond() { return { text: "ok", route: "ai-text" }; } },
    deduplicator: new EventDeduplicator(),
    memory,
    chatArchive: archive,
    longTermMemory,
    aiControl,
    scheduler: enableScheduler ? scheduler : null,
    botIdentityResolver: {
      async getMemberOpenid() { return "bot-member-openid"; },
    },
    clock,
    logger,
  });
  scheduler.setTriggerHandler((task) => service.runScheduledTask(task));
  return {
    database,
    memory,
    archive,
    aiControl,
    store,
    scheduler,
    service,
    sent,
    setNow(value) { currentNow = value; },
    advanceMs(ms) { currentNow += ms; },
  };
}

test("Cron 解析支持北京时间、通配符、步长、范围、列表、英文名、5-7 和闰年", () => {
  const base = Date.parse("2026-12-31T08:00:00+08:00"); // Thursday

  const daily = parseCronExpression("30 9 * * *");
  assert.equal(daily.expression, "30 9 * * *");
  assert.equal(formatBeijingShortTime(nextCronRunAt(daily, base)), "2026-12-31 09:30 (+08:00)");

  const step = parseCronExpression("*/15 * * * *");
  assert.equal(formatBeijingShortTime(nextCronRunAt(step, base)), "2026-12-31 08:15 (+08:00)");

  const named = parseCronExpression("0 10 * JAN MON-FRI");
  assert.equal(formatBeijingShortTime(nextCronRunAt(named, base)), "2027-01-01 10:00 (+08:00)");

  const sunday7 = parseCronExpression("0 9 * * 7");
  assert.deepEqual([...sunday7.daysOfWeek], [0]);
  assert.equal(formatBeijingShortTime(nextCronRunAt(sunday7, base)), "2027-01-03 09:00 (+08:00)");

  const wrapRange = parseCronExpression("0 9 * * 5-7");
  assert.deepEqual([...wrapRange.daysOfWeek].sort(), [0, 5, 6]);

  // Both DOM and DOW non-wildcard => OR semantics in Vixie cron.
  // 2027-01-01 is Friday (dow=5), 2027-01-02 is Saturday (dow=6), 2027-01-03 is Sunday (dow=0).
  const domOrDow = parseCronExpression("0 9 2 * 0");
  assert.equal(formatBeijingShortTime(nextCronRunAt(domOrDow, base)), "2027-01-02 09:00 (+08:00)");
  assert.equal(
    formatBeijingShortTime(nextCronRunAt(domOrDow, Date.parse("2027-01-02T09:00:00+08:00"))),
    "2027-01-03 09:00 (+08:00)",
  );

  // Wildcard DOM + specific DOW => AND semantics (matches only Sunday).
  const onlySunday = parseCronExpression("0 9 * * SUN");
  assert.equal(formatBeijingShortTime(nextCronRunAt(onlySunday, base)), "2027-01-03 09:00 (+08:00)");

  // Leap year Feb 29.
  const leap = parseCronExpression("0 8 29 2 *");
  assert.equal(formatBeijingShortTime(nextCronRunAt(leap, base)), "2028-02-29 08:00 (+08:00)");

  // Reject invalid expressions.
  assert.throws(() => parseCronExpression("0 9 ? * MON"), /不支持 \? 通配符/);
  assert.throws(() => parseCronExpression("0 0 9 * * *"), /5 个字段/);
  assert.throws(() => parseCronExpression("0 10-8 * * *"), /起始值不能大于结束值/);
  assert.throws(() => parseCronExpression("0 0 * * */0"), /步长必须大于 0/);
  assert.throws(() => nextCronRunAt(parseCronExpression("0 0 31 2 *"), base), /未来 5 年内没有可执行的日期/);

  // Min interval catches both * * * * * and dense comma lists like 0,1 9 * * *.
  assert.throws(() => validateCronMinInterval(parseCronExpression("* * * * *"), base, 300_000), /间隔不能小于/);
  assert.throws(() => validateCronMinInterval(parseCronExpression("0,1 9 * * *"), base, 300_000), /间隔不能小于/);
  assert.doesNotThrow(() => validateCronMinInterval(parseCronExpression("0,10 9 * * *"), base, 300_000));
});

test("一次性时间解析支持相对时长、时刻翻日、北京时间与 ISO 时区并拒绝非法日期", () => {
  const now = Date.parse("2026-12-31T08:00:00+08:00");
  assert.equal(parseOnceTime("10m", now), now + 600_000);
  assert.equal(parseOnceTime("1h30m", now), now + 5_400_000);
  assert.equal(parseOnceTime("2d", now), now + 2 * 86_400_000);
  assert.equal(formatBeijingShortTime(parseOnceTime("09:30", now)), "2026-12-31 09:30 (+08:00)");
  assert.equal(formatBeijingShortTime(parseOnceTime("07:30", now)), "2027-01-01 07:30 (+08:00)");
  assert.equal(formatBeijingShortTime(parseOnceTime("2026-12-31 20:00", now)), "2026-12-31 20:00 (+08:00)");
  assert.equal(
    formatBeijingShortTime(parseOnceTime("2027-01-01T00:00:00Z", now)),
    "2027-01-01 08:00 (+08:00)",
  );

  assert.throws(() => parseOnceTime("2026-02-30 10:00", now), /无效的北京时间/);
  assert.throws(() => parseOnceTime("25:00", now), /时间格式无效/);
  assert.throws(() => parseOnceTime("0m", now), /相对时间必须大于 0/);

  const { scheduler } = createHarness({ now });
  assert.throws(
    () => scheduler.createTask({
      groupOpenid: "group-1",
      scheduleType: "once",
      runAt: "2026-12-31T07:59:00+08:00",
      content: "过去的任务",
    }),
    /必须晚于当前时间/,
  );
  assert.throws(
    () => scheduler.createTask({
      groupOpenid: "group-1",
      scheduleType: "once",
      runAt: "2028-02-01T08:00:00+08:00",
      content: "太远的任务",
    }),
    /366 天/,
  );
});

test("SQLite 定时任务跨重启持久化、群上限校验与严格跨群隔离", () => {
  const dir = mkdtempSync(join(tmpdir(), "koi-schedule-"));
  const dbPath = join(dir, "koi.sqlite");
  const now = Date.parse("2026-12-31T08:00:00+08:00");
  try {
    let db = new SqliteDatabase({ filename: dbPath });
    let store = new SqliteScheduledTaskStore({ database: db, clock: () => now });
    let service = new ScheduledTaskService({ store, maxActiveTasksPerGroup: 2, clock: () => now });

    const t1 = service.createTask({
      groupOpenid: "group-a",
      creatorOpenid: "u1",
      creatorName: "小明",
      scheduleType: "once",
      runAt: "10m",
      content: "群 A 提醒 1",
    });
    const t2 = service.createTask({
      groupOpenid: "group-a",
      scheduleType: "cron",
      cronExpression: "0 9 * * *",
      mode: "ai",
      content: "群 A 提醒 2",
    });
    assert.throws(
      () => service.createTask({
        groupOpenid: "group-a",
        scheduleType: "once",
        runAt: "20m",
        content: "超限任务",
      }),
      (error) => error instanceof ScheduledTaskError && /最多保留 2 个/.test(error.message),
    );
    const t3 = service.createTask({
      groupOpenid: "group-b",
      scheduleType: "once",
      runAt: "10m",
      content: "群 B 提醒",
    });
    db.close();

    db = new SqliteDatabase({ filename: dbPath });
    store = new SqliteScheduledTaskStore({ database: db, clock: () => now });
    service = new ScheduledTaskService({ store, maxActiveTasksPerGroup: 2, clock: () => now });

    assert.deepEqual(service.listTasks("group-a").map((t) => t.id), [t1.id, t2.id]);
    assert.deepEqual(service.listTasks("group-b").map((t) => t.id), [t3.id]);
    assert.throws(() => service.pauseTask("group-b", t1.id), /未找到本群定时任务/);
    assert.throws(() => service.resumeTask("group-b", t1.id), /未找到本群定时任务/);
    assert.throws(() => service.deleteTask("group-b", t1.id), /未找到本群定时任务/);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("斜杠命令（含别名）与自然语言工具共享同一命令层，禁用时隐藏工具", async () => {
  const now = Date.parse("2026-12-31T08:00:00+08:00");
  const h = createHarness({ now });

  await h.service.handleGatewayPayload(atEvent({ id: "s1", content: "/schedule once 10m 交周报" }));
  assert.match(h.sent.at(-1).content, /已创建定时任务 #1（文本提醒 \/ 一次性）/);

  await h.service.handleGatewayPayload(atEvent({ id: "s2", content: "/定时 once --ai 2026-12-31 20:00 跨年总结" }));
  assert.match(h.sent.at(-1).content, /已创建定时任务 #2（AI任务 \/ 一次性）/);

  await h.service.handleGatewayPayload(atEvent({ id: "s3", content: '/remind cron "0 9 * * 1-5" 早上好' }));
  assert.match(h.sent.at(-1).content, /已创建定时任务 #3（文本提醒 \/ 周期（0 9 \* \* 1-5））/);

  await h.service.handleGatewayPayload(atEvent({ id: "s4", content: "/schedule cron --ai 30 8 * * * 搜一下今日新闻" }));
  assert.match(h.sent.at(-1).content, /已创建定时任务 #4（AI任务 \/ 周期（30 8 \* \* \*））/);

  await h.service.handleGatewayPayload(atEvent({ id: "s5", content: "/schedule list" }));
  assert.match(h.sent.at(-1).content, /共 4 个/);

  await h.service.handleGatewayPayload(atEvent({ id: "s6", content: "/schedule pause #1" }));
  assert.match(h.sent.at(-1).content, /#1 已暂停/);

  await h.service.handleGatewayPayload(atEvent({ id: "s7", content: "/schedule resume 1" }));
  assert.match(h.sent.at(-1).content, /#1 已恢复/);

  await h.service.handleGatewayPayload(atEvent({ id: "s8", content: "/schedule delete 4" }));
  assert.match(h.sent.at(-1).content, /已删除定时任务 #4/);

  // Natural language through OpenAIResponsesAgent -> command_schedule.
  let toolSeen = false;
  const agent = new OpenAIResponsesAgent({
    model: "test-model",
    clock: () => now,
    client: {
      responses: {
        async create(body) {
          toolSeen = body.tools.some((tool) => tool.name === "command_schedule");
          return {
            output: [{
              type: "function_call",
              name: "command_schedule",
              call_id: "call-sched-1",
              arguments: JSON.stringify({
                action: "create",
                schedule_type: "once",
                mode: "reminder",
                run_at: "2026-12-31T09:00:00+08:00",
                cron_expression: null,
                content: "喝水",
                task_id: null,
              }),
            }],
          };
        },
      },
    },
  });
  h.service.aiAgent = agent;
  await h.service.handleGatewayPayload(atEvent({ id: "nl1", content: "9点提醒我喝水" }));
  assert.equal(toolSeen, true);
  assert.match(h.sent.at(-1).content, /已创建定时任务 #5/);
  assert.match(h.sent.at(-1).content, /喝水/);

  // When scheduler is disabled, command_schedule is omitted from AI tools and slash command fails cleanly.
  let seenWhenDisabled = true;
  const disabled = createHarness({
    now,
    enableScheduler: false,
    aiAgent: {
      async respond({ tools }) {
        seenWhenDisabled = tools.some((tool) => tool.name === "command_schedule");
        return { text: "ok", route: "ai-text" };
      },
    },
  });
  await disabled.service.handleGatewayPayload(atEvent({ id: "d1", content: "提醒我一下" }));
  assert.equal(seenWhenDisabled, false);
  await disabled.service.handleGatewayPayload(atEvent({ id: "d2", content: "/schedule list" }));
  assert.match(disabled.sent.at(-1).content, /未启用定时任务/);
});

test("一次性与周期文本提醒通过主动消息发送并正确存档和记忆", async () => {
  const start = Date.parse("2026-12-31T08:00:00+08:00");
  const h = createHarness({ now: start });

  const onceTask = h.scheduler.createTask({
    groupOpenid: "group-1",
    scheduleType: "once",
    runAt: "10m",
    content: "交周报啦",
  });
  const cronTask = h.scheduler.createTask({
    groupOpenid: "group-1",
    scheduleType: "cron",
    cronExpression: "0 9 * * *",
    content: "早安打卡",
  });

  h.setNow(Date.parse("2026-12-31T08:10:00+08:00"));
  await h.scheduler.runDueTasks();

  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].content, "交周报啦");
  assert.equal(h.sent[0].msgId, undefined);
  assert.equal(h.sent[0].msgSeq, undefined);
  assert.equal(h.store.getById("group-1", onceTask.id).status, "completed");
  assert.equal(h.store.getById("group-1", cronTask.id).status, "active");

  h.setNow(Date.parse("2026-12-31T09:00:00+08:00"));
  await h.scheduler.runDueTasks();

  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[1].content, "早安打卡");
  assert.equal(
    formatBeijingShortTime(h.store.getById("group-1", cronTask.id).nextRunAt),
    "2027-01-01 09:00 (+08:00)",
  );
  assert.equal(h.store.getById("group-1", cronTask.id).runCount, 1);

  const shortTerm = await h.memory.get("group-1");
  assert.deepEqual(shortTerm, [
    { role: "assistant", content: "交周报啦" },
    { role: "assistant", content: "早安打卡" },
  ]);
  const archived = h.archive.search("group-1", { order: "oldest" }).messages;
  assert.deepEqual(archived.map((m) => ({ role: m.role, content: m.content })), [
    { role: "assistant", content: "交周报啦" },
    { role: "assistant", content: "早安打卡" },
  ]);
});

test("AI 定时任务携带北京时间、历史与长期记忆，开放搜索/查历史但不暴露命令工具", async () => {
  const start = Date.parse("2026-12-31T08:00:00+08:00");
  let capturedBody;
  let recallArgs;
  const agent = new OpenAIResponsesAgent({
    model: "deepseek-flash",
    webSearch: "deepseek",
    clock: () => start + 600_000,
    client: {
      responses: {
        async create(body) {
          capturedBody = body;
          return { output_text: "各位早，记得看今天的周会纪要。" };
        },
      },
    },
  });
  const h = createHarness({
    now: start,
    aiAgent: agent,
    longTermMemory: {
      async observe() { return 0; },
      async recall(args) {
        recallArgs = args;
        return [{
          scope: "group",
          kind: "fact",
          content: "每周四上午开周会",
          updatedAt: start,
        }];
      },
    },
  });

  await h.memory.addUserMessage("group-1", "小明：明天记得提醒周会");
  const task = h.scheduler.createTask({
    groupOpenid: "group-1",
    creatorOpenid: "u1",
    creatorName: "小明",
    scheduleType: "once",
    mode: "ai",
    runAt: "10m",
    content: "提醒大家开周会并简单寒暄",
  });

  h.setNow(start + 600_000);
  await h.scheduler.runDueTasks();

  assert.deepEqual(recallArgs, { groupOpenid: "group-1", query: "提醒大家开周会并简单寒暄" });
  assert.match(capturedBody.instructions, /2026-12-31T08:10:00\.000\+08:00/);
  assert.match(capturedBody.instructions, /定时任务/);
  const toolNames = capturedBody.tools.map((t) => t.name);
  assert.ok(toolNames.includes("request_web_search"));
  assert.ok(toolNames.includes("search_chat_history"));
  assert.ok(toolNames.includes("read_forwarded_message"));
  assert.ok(!toolNames.some((name) => name.startsWith("command_")));
  assert.match(JSON.stringify(capturedBody.input), /每周四上午开周会/);
  assert.match(JSON.stringify(capturedBody.input), /明天记得提醒周会/);
  assert.match(JSON.stringify(capturedBody.input), /提醒大家开周会并简单寒暄/);

  assert.equal(h.sent[0].content, "各位早，记得看今天的周会纪要。");
  assert.equal(h.sent[0].msgId, undefined);
  assert.equal(h.store.getById("group-1", task.id).status, "completed");
  assert.equal(h.archive.search("group-1").messages[0].content, "各位早，记得看今天的周会纪要。");
  assert.equal((await h.memory.get("group-1")).at(-1).content, "各位早，记得看今天的周会纪要。");
});

test("AI 回避期间跳过 AI 定时任务，文本提醒仍发出但不写记忆和存档，斜杠命令可用", async () => {
  const start = Date.parse("2026-12-31T08:00:00+08:00");
  let aiCalls = 0;
  const h = createHarness({
    now: start,
    aiAgent: {
      async respond() {
        aiCalls += 1;
        return { text: "不应发送", route: "ai-text" };
      },
    },
  });

  const reminderTask = h.scheduler.createTask({
    groupOpenid: "group-1",
    scheduleType: "once",
    mode: "reminder",
    runAt: "10m",
    content: "固定喝水提醒",
  });
  const aiTask = h.scheduler.createTask({
    groupOpenid: "group-1",
    scheduleType: "once",
    mode: "ai",
    runAt: "10m",
    content: "生成早报",
  });

  h.aiControl.setEnabled("group-1", false);
  h.setNow(start + 600_000);
  await h.scheduler.runDueTasks();

  assert.equal(aiCalls, 0);
  assert.deepEqual(h.sent.map((m) => m.content), ["固定喝水提醒"]);
  assert.equal(h.store.getById("group-1", reminderTask.id).status, "completed");
  assert.equal(h.store.getById("group-1", reminderTask.id).runCount, 1);
  assert.equal(h.store.getById("group-1", aiTask.id).status, "completed");
  assert.equal(h.store.getById("group-1", aiTask.id).runCount, 0);
  assert.match(h.store.getById("group-1", aiTask.id).lastError, /AI 回避/);
  assert.equal((await h.memory.get("group-1")).length, 0);
  assert.equal(h.archive.search("group-1").messages.length, 0);

  await h.service.handleGatewayPayload(atEvent({ id: "list-avoid", content: "/schedule list" }));
  assert.match(h.sent.at(-1).content, /暂无定时任务/);
});

test("过期补发窗口与主动发送失败（40034105）安全推进调度且不崩溃", async () => {
  const start = Date.parse("2026-12-31T08:00:00+08:00");
  const h = createHarness({
    now: start,
    maxOverdueMs: 1_800_000, // 30m
    async sendGroupText({ content }) {
      if (content === "无权限发送") {
        throw new QqApiError("QQ API 调用失败", { status: 400, errCode: 40034105 });
      }
      return { id: "ok" };
    },
  });

  // Within overdue window (20m late) -> fires once, advances cron without burst.
  const cronOk = h.scheduler.createTask({
    groupOpenid: "group-1",
    scheduleType: "cron",
    cronExpression: "*/10 * * * *",
    content: "周期提醒",
  });
  h.setNow(Date.parse("2026-12-31T08:30:00+08:00")); // scheduled 08:10, 20m overdue
  await h.scheduler.runDueTasks();
  assert.deepEqual(h.sent.map((m) => m.content), ["周期提醒"]);
  assert.equal(
    formatBeijingShortTime(h.store.getById("group-1", cronOk.id).nextRunAt),
    "2026-12-31 08:40 (+08:00)",
  );

  // Beyond overdue window (2h late) -> skipped without sending.
  const expiredOnce = h.scheduler.createTask({
    groupOpenid: "group-1",
    scheduleType: "once",
    runAt: "10m",
    content: "已过期提醒",
  });
  h.setNow(Date.parse("2026-12-31T10:40:00+08:00"));
  await h.scheduler.runDueTasks();
  assert.equal(h.sent.length, 1);
  assert.equal(h.store.getById("group-1", expiredOnce.id).status, "completed");
  assert.match(h.store.getById("group-1", expiredOnce.id).lastError, /超过补发窗口/);

  // Proactive permission error 40034105 -> records clear lastError, marks once completed.
  const deniedTask = h.scheduler.createTask({
    groupOpenid: "group-1",
    scheduleType: "once",
    runAt: "10m",
    content: "无权限发送",
  });
  h.setNow(Date.parse("2026-12-31T10:50:00+08:00"));
  await h.scheduler.runDueTasks();
  const savedDenied = h.store.getById("group-1", deniedTask.id);
  assert.equal(savedDenied.status, "completed");
  assert.equal(savedDenied.runCount, 0);
  assert.match(savedDenied.lastError, /40034105/);
});

test("执行期间暂停或删除任务会保留用户最新状态，stop 与 waitForIdle 安全收敛", async () => {
  const start = Date.parse("2026-12-31T08:00:00+08:00");
  let currentNow = start;
  const database = new SqliteDatabase();
  const store = new SqliteScheduledTaskStore({ database, clock: () => currentNow });
  let releasePause;
  let releaseDelete;
  const pauseStarted = new Promise((resolve) => { releasePause = resolve; });
  const deleteStarted = new Promise((resolve) => { releaseDelete = resolve; });
  let finishPause;
  let finishDelete;
  const pauseGate = new Promise((resolve) => { finishPause = resolve; });
  const deleteGate = new Promise((resolve) => { finishDelete = resolve; });

  const scheduler = new ScheduledTaskService({
    store,
    pollIntervalMs: 50,
    clock: () => currentNow,
    logger,
    async onTrigger(task) {
      if (task.content === "pause-me") {
        releasePause();
        await pauseGate;
      } else {
        releaseDelete();
        await deleteGate;
      }
      return { skipped: false };
    },
  });

  const tPause = scheduler.createTask({
    groupOpenid: "group-1",
    scheduleType: "cron",
    cronExpression: "0 9 * * *",
    content: "pause-me",
  });
  const tDelete = scheduler.createTask({
    groupOpenid: "group-1",
    scheduleType: "cron",
    cronExpression: "0 9 * * *",
    content: "delete-me",
  });

  currentNow = Date.parse("2026-12-31T09:00:00+08:00");
  const runPromise = scheduler.runDueTasks();
  await Promise.all([pauseStarted, deleteStarted]);

  scheduler.pauseTask("group-1", tPause.id);
  scheduler.deleteTask("group-1", tDelete.id);

  finishPause();
  finishDelete();
  scheduler.stop();
  await Promise.all([runPromise, scheduler.waitForIdle()]);

  assert.equal(store.getById("group-1", tPause.id).status, "paused");
  assert.equal(store.getById("group-1", tPause.id).runCount, 1);
  assert.equal(store.getById("group-1", tDelete.id), null);
  database.close();
});
