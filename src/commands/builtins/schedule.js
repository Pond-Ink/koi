import { CommandError } from "../command-registry.js";
import {
  formatBeijingShortTime,
  parseCronExpression,
  validateOnceTimeFormat,
} from "../../scheduler/schedule-parser.js";

const MAX_CONTENT_LENGTH = 500;
const ACTIONS = new Set(["create", "list", "pause", "resume", "delete"]);
const ALLOWED_KEYS = new Set([
  "action",
  "schedule_type",
  "mode",
  "run_at",
  "cron_expression",
  "content",
  "task_id",
]);

const SLASH_LIST = new Set(["list", "ls", "列表"]);
const SLASH_ONCE = new Set(["once", "at", "in", "一次", "单次", "提醒"]);
const SLASH_CRON = new Set(["cron", "every", "repeat", "周期", "重复"]);
const SLASH_PAUSE = new Set(["pause", "暂停"]);
const SLASH_RESUME = new Set(["resume", "恢复", "继续"]);
const SLASH_DELETE = new Set(["delete", "del", "rm", "remove", "cancel", "删除", "取消"]);

const USAGE = "/schedule <list|once|cron|pause|resume|delete> ...";

function emptyArgs(action) {
  return {
    action,
    schedule_type: null,
    mode: null,
    run_at: null,
    cron_expression: null,
    content: null,
    task_id: null,
  };
}

function stripAiFlag(input) {
  const match = /^--?ai\s+([\s\S]+)$/i.exec(input);
  if (match) return { mode: "ai", rest: match[1].trim() };
  return { mode: "reminder", rest: input };
}

function parseTaskId(raw) {
  const match = /^#?(\d+)$/.exec(raw.trim());
  if (!match) throw new CommandError("任务 ID 必须是正整数，例如 /schedule pause 1");
  const id = Number(match[1]);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new CommandError("任务 ID 必须是正整数");
  }
  return id;
}

function formatTaskLine(task) {
  const statusLabel = task.status === "paused" ? "已暂停" : "运行中";
  const modeLabel = task.mode === "ai" ? "AI任务" : "文本提醒";
  const typeLabel = task.scheduleType === "cron" ? `周期(${task.cronExpression})` : "一次性";
  const nextLabel = Number.isFinite(task.nextRunAt)
    ? `下次：${formatBeijingShortTime(task.nextRunAt)}`
    : "无后续执行";
  const errorPart = task.lastError ? ` | 上次错误：${task.lastError}` : "";
  return `#${task.id} [${statusLabel}] [${modeLabel}] ${typeLabel} | ${nextLabel} | ${task.content}${errorPart}`;
}

export const scheduleCommand = Object.freeze({
  name: "schedule",
  aliases: ["定时", "remind"],
  allowNaturalLanguage: true,
  description: "管理本群定时提醒和周期性 AI 任务（北京时间）",
  aiDescription:
    "仅当用户明确要求创建、查看、暂停、恢复或删除定时任务/定时提醒时调用。普通聊天中随口提到时间不要调用。请根据系统提供的当前北京时间（+08:00），将相对时间（如「10分钟后」「明早9点」）转换为带 +08:00 的 ISO 时间或相对时长（如 10m）；周期任务使用标准 5 段 cron（分 时 日 月 周，按北京时间）。单纯提醒发固定文案选 mode=\"reminder\"；需要到点让 AI 思考、搜新闻或总结内容时选 mode=\"ai\"。",
  usage: USAGE,
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["create", "list", "pause", "resume", "delete"],
        description: "要执行的操作类型",
      },
      schedule_type: {
        type: ["string", "null"],
        description: "create 时填 once（一次性）或 cron（周期性），其他操作填 null",
      },
      mode: {
        type: ["string", "null"],
        description: "create 时填 reminder（直接发文本提醒）或 ai（到点让 AI 执行并回复）；省略/null 默认 reminder",
      },
      run_at: {
        type: ["string", "null"],
        description: "一次性任务触发时间，如 2026-12-31T20:00:00+08:00、09:30 或 10m；其他情况填 null",
      },
      cron_expression: {
        type: ["string", "null"],
        description: "周期任务的标准 5 段 cron 表达式（北京时间，不含 ?），如 0 9 * * 1-5；其他情况填 null",
      },
      content: {
        type: ["string", "null"],
        description: "提醒文本或交给 AI 执行的任务提示词（不超过 500 字符）；非 create 填 null",
      },
      task_id: {
        type: ["integer", "null"],
        description: "pause/resume/delete 时的目标任务 ID（正整数）；其他情况填 null",
      },
    },
    required: [
      "action",
      "schedule_type",
      "mode",
      "run_at",
      "cron_expression",
      "content",
      "task_id",
    ],
    additionalProperties: false,
  },
  parseSlash(raw) {
    const trimmed = raw.trim();
    if (!trimmed) return emptyArgs("list");

    const sep = trimmed.search(/\s/);
    const sub = (sep === -1 ? trimmed : trimmed.slice(0, sep)).toLowerCase();
    const rest = sep === -1 ? "" : trimmed.slice(sep).trim();

    if (SLASH_LIST.has(sub)) {
      if (rest) throw new CommandError("用法：/schedule list");
      return emptyArgs("list");
    }

    if (SLASH_ONCE.has(sub)) {
      const { mode, rest: body } = stripAiFlag(rest);
      if (!body) {
        throw new CommandError("用法：/schedule once [--ai] <时间> <内容>");
      }
      const dateTimeMatch = /^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?)\s+([\s\S]+)$/.exec(body);
      let runAt;
      let content;
      if (dateTimeMatch) {
        runAt = `${dateTimeMatch[1].replace(/\s+/, "T")}+08:00`;
        content = dateTimeMatch[2].trim();
      } else {
        const splitIdx = body.search(/\s/);
        if (splitIdx === -1) {
          throw new CommandError("用法：/schedule once [--ai] <时间> <内容>");
        }
        runAt = body.slice(0, splitIdx).trim();
        content = body.slice(splitIdx).trim();
      }
      if (!runAt || !content) {
        throw new CommandError("用法：/schedule once [--ai] <时间> <内容>");
      }
      return {
        action: "create",
        schedule_type: "once",
        mode,
        run_at: runAt,
        cron_expression: null,
        content,
        task_id: null,
      };
    }

    if (SLASH_CRON.has(sub)) {
      const { mode, rest: body } = stripAiFlag(rest);
      if (!body) {
        throw new CommandError("用法：/schedule cron [--ai] \"<5段cron>\" <内容>");
      }
      const quoted = /^(["'])(.+?)\1\s+([\s\S]+)$/.exec(body);
      const unquoted = !quoted
        ? /^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+([\s\S]+)$/.exec(body)
        : null;
      const cronExpression = quoted ? quoted[2].trim() : unquoted?.[1].trim();
      const content = quoted ? quoted[3].trim() : unquoted?.[2].trim();
      if (!cronExpression || !content) {
        throw new CommandError("用法：/schedule cron [--ai] \"<5段cron>\" <内容>");
      }
      return {
        action: "create",
        schedule_type: "cron",
        mode,
        run_at: null,
        cron_expression: cronExpression,
        content,
        task_id: null,
      };
    }

    if (SLASH_PAUSE.has(sub)) {
      if (!rest) throw new CommandError("用法：/schedule pause <任务ID>");
      return { ...emptyArgs("pause"), task_id: parseTaskId(rest) };
    }
    if (SLASH_RESUME.has(sub)) {
      if (!rest) throw new CommandError("用法：/schedule resume <任务ID>");
      return { ...emptyArgs("resume"), task_id: parseTaskId(rest) };
    }
    if (SLASH_DELETE.has(sub)) {
      if (!rest) throw new CommandError("用法：/schedule delete <任务ID>");
      return { ...emptyArgs("delete"), task_id: parseTaskId(rest) };
    }

    throw new CommandError(`用法：${USAGE}`);
  },
  validate(args) {
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      throw new CommandError(`用法：${USAGE}`);
    }
    for (const key of Object.keys(args)) {
      if (!ALLOWED_KEYS.has(key)) {
        throw new CommandError(`schedule 不支持参数：${key}`);
      }
    }
    if (!ACTIONS.has(args.action)) {
      throw new CommandError(`schedule.action 必须是 ${[...ACTIONS].join("、")} 之一`);
    }

    if (args.action === "list") return;

    if (args.action === "create") {
      if (!["once", "cron"].includes(args.schedule_type)) {
        throw new CommandError("schedule_type 必须是 once 或 cron");
      }
      if (args.mode !== null && args.mode !== undefined && !["reminder", "ai"].includes(args.mode)) {
        throw new CommandError("mode 必须是 reminder、ai 或 null");
      }
      if (typeof args.content !== "string" || !args.content.trim()) {
        throw new CommandError("任务内容不能为空");
      }
      if (args.content.trim().length > MAX_CONTENT_LENGTH) {
        throw new CommandError(`任务内容不能超过 ${MAX_CONTENT_LENGTH} 字符`);
      }
      if (args.schedule_type === "once") {
        if (typeof args.run_at !== "string" || !args.run_at.trim()) {
          throw new CommandError("一次性任务必须提供 run_at 时间");
        }
        try {
          validateOnceTimeFormat(args.run_at);
        } catch (error) {
          throw new CommandError(error.message);
        }
      } else {
        if (typeof args.cron_expression !== "string" || !args.cron_expression.trim()) {
          throw new CommandError("周期任务必须提供 cron_expression");
        }
        try {
          parseCronExpression(args.cron_expression);
        } catch (error) {
          throw new CommandError(error.message);
        }
      }
      return;
    }

    if (!Number.isSafeInteger(args.task_id) || args.task_id <= 0) {
      throw new CommandError("task_id 必须是正整数");
    }
  },
  execute({ message, scheduler }, args) {
    if (!message?.groupOpenid) {
      throw new CommandError("定时任务命令缺少群聊上下文");
    }
    if (!scheduler) {
      throw new CommandError("当前未启用定时任务功能");
    }

    try {
      if (args.action === "list") {
        const tasks = scheduler.listTasks(message.groupOpenid);
        if (!tasks.length) {
          return {
            text: "本群暂无定时任务。发送 /schedule once 10m 提醒内容 或直接告诉我什么时候提醒即可创建。",
          };
        }
        return {
          text: `本群定时任务（共 ${tasks.length} 个）：\n${tasks.map(formatTaskLine).join("\n")}`,
        };
      }

      if (args.action === "create") {
        const task = scheduler.createTask({
          groupOpenid: message.groupOpenid,
          creatorOpenid: message.memberOpenid || null,
          creatorName: message.username || null,
          scheduleType: args.schedule_type,
          mode: args.mode ?? "reminder",
          runAt: args.run_at,
          cronExpression: args.cron_expression,
          content: args.content,
        });
        const modeLabel = task.mode === "ai" ? "AI任务" : "文本提醒";
        const typeLabel = task.scheduleType === "cron" ? `周期（${task.cronExpression}）` : "一次性";
        return {
          text: `已创建定时任务 #${task.id}（${modeLabel} / ${typeLabel}）\n下次执行：${formatBeijingShortTime(task.nextRunAt)}\n内容：${task.content}`,
        };
      }

      if (args.action === "pause") {
        const task = scheduler.pauseTask(message.groupOpenid, args.task_id);
        return {
          text: `定时任务 #${task.id} 已暂停。发送 /schedule resume ${task.id} 可恢复。`,
        };
      }

      if (args.action === "resume") {
        const task = scheduler.resumeTask(message.groupOpenid, args.task_id);
        return {
          text: `定时任务 #${task.id} 已恢复，下次执行：${formatBeijingShortTime(task.nextRunAt)}`,
        };
      }

      scheduler.deleteTask(message.groupOpenid, args.task_id);
      return { text: `已删除定时任务 #${args.task_id}。` };
    } catch (error) {
      if (error?.name === "ScheduledTaskError") {
        throw new CommandError(error.message);
      }
      throw error;
    }
  },
});
