import {
  MAX_ONCE_HORIZON_MS,
  nextCronRunAt,
  parseCronExpression,
  parseOnceTime,
  validateCronMinInterval,
} from "../scheduler/schedule-parser.js";

export class ScheduledTaskError extends Error {
  constructor(message) {
    super(message);
    this.name = "ScheduledTaskError";
  }
}

function formatTaskError(error) {
  const errCode = Number(error?.errCode);
  if (errCode === 40034105) return "QQ 群未开启主动消息权限（40034105）";
  if (errCode === 40034100) return "主动消息发送超过频控限制（40034100）";
  if (errCode === 40054002) return "机器人在本群被禁言（40054002）";
  if (errCode === 40034101 || errCode === 40054003) return `机器人已不在该群（${errCode}）`;
  const message = Number.isFinite(errCode) && errCode > 0
    ? `QQ API 错误（${errCode}）：${error?.message || "发送失败"}`
    : (error?.message || String(error));
  return message.slice(0, 300);
}

export class ScheduledTaskService {
  constructor({
    store,
    onTrigger = null,
    enabled = true,
    pollIntervalMs = 15_000,
    maxActiveTasksPerGroup = 20,
    minCronIntervalMs = 300_000,
    maxOverdueMs = 3_600_000,
    maxContentLength = 500,
    clock = Date.now,
    logger = null,
  }) {
    this.store = store;
    this.onTrigger = onTrigger;
    this.enabled = Boolean(enabled);
    this.pollIntervalMs = pollIntervalMs;
    this.maxActiveTasksPerGroup = maxActiveTasksPerGroup;
    this.minCronIntervalMs = minCronIntervalMs;
    this.maxOverdueMs = maxOverdueMs;
    this.maxContentLength = maxContentLength;
    this.clock = clock;
    this.logger = logger;
    this.running = false;
    this.timer = null;
    this.inFlight = new Map();
  }

  setTriggerHandler(handler) {
    this.onTrigger = handler;
  }

  createTask({
    groupOpenid,
    creatorOpenid = null,
    creatorName = null,
    scheduleType,
    mode = "reminder",
    runAt = null,
    cronExpression = null,
    content,
  }) {
    if (!groupOpenid) throw new ScheduledTaskError("缺少群聊上下文");
    if (typeof content !== "string" || !content.trim()) {
      throw new ScheduledTaskError("任务内容不能为空");
    }
    const normalizedContent = content.trim();
    if (normalizedContent.length > this.maxContentLength) {
      throw new ScheduledTaskError(`任务内容不能超过 ${this.maxContentLength} 字符`);
    }
    const normalizedMode = mode ?? "reminder";
    if (!["reminder", "ai"].includes(normalizedMode)) {
      throw new ScheduledTaskError("任务模式必须是 reminder 或 ai");
    }

    const now = this.clock();
    let nextRunAt;
    let normalizedCron = null;

    if (scheduleType === "once") {
      try {
        nextRunAt = parseOnceTime(runAt, now);
      } catch (error) {
        throw new ScheduledTaskError(error.message);
      }
      if (nextRunAt <= now) {
        throw new ScheduledTaskError("一次性定时任务的时间必须晚于当前时间");
      }
      if (nextRunAt > now + MAX_ONCE_HORIZON_MS) {
        throw new ScheduledTaskError("一次性定时任务最多支持提前 366 天");
      }
    } else if (scheduleType === "cron") {
      let parsed;
      try {
        parsed = parseCronExpression(cronExpression);
        validateCronMinInterval(parsed, now, this.minCronIntervalMs);
        nextRunAt = nextCronRunAt(parsed, now);
      } catch (error) {
        throw new ScheduledTaskError(error.message);
      }
      normalizedCron = parsed.expression;
    } else {
      throw new ScheduledTaskError("任务类型必须是 once 或 cron");
    }

    try {
      return this.store.create({
        groupOpenid,
        creatorOpenid,
        creatorName,
        scheduleType,
        mode: normalizedMode,
        cronExpression: normalizedCron,
        content: normalizedContent,
        nextRunAt,
        maxActiveTasksPerGroup: this.maxActiveTasksPerGroup,
      });
    } catch (error) {
      if (error?.code === "TASK_LIMIT_EXCEEDED") {
        throw new ScheduledTaskError(
          `本群最多保留 ${this.maxActiveTasksPerGroup} 个进行中或已暂停的定时任务，请先删除旧任务`,
        );
      }
      throw error;
    }
  }

  listTasks(groupOpenid) {
    if (!groupOpenid) throw new ScheduledTaskError("缺少群聊上下文");
    return this.store.listByGroup(groupOpenid);
  }

  pauseTask(groupOpenid, id) {
    if (!groupOpenid) throw new ScheduledTaskError("缺少群聊上下文");
    const task = this.store.getById(groupOpenid, id);
    if (!task) throw new ScheduledTaskError(`未找到本群定时任务 #${id}`);
    if (task.status === "completed") {
      throw new ScheduledTaskError(`定时任务 #${id} 已完成，无法暂停`);
    }
    if (task.status === "paused") return task;
    return this.store.updateStatus(groupOpenid, id, {
      status: "paused",
      nextRunAt: task.nextRunAt,
    });
  }

  resumeTask(groupOpenid, id) {
    if (!groupOpenid) throw new ScheduledTaskError("缺少群聊上下文");
    const task = this.store.getById(groupOpenid, id);
    if (!task) throw new ScheduledTaskError(`未找到本群定时任务 #${id}`);
    if (task.status === "completed") {
      throw new ScheduledTaskError(`定时任务 #${id} 已完成，无法恢复`);
    }
    if (task.status === "active") return task;

    const now = this.clock();
    let nextRunAt = task.nextRunAt;
    if (task.scheduleType === "once") {
      if (!Number.isFinite(nextRunAt) || nextRunAt <= now) {
        throw new ScheduledTaskError(`一次性定时任务 #${id} 的触发时间已过，请重新创建`);
      }
    } else {
      try {
        nextRunAt = nextCronRunAt(parseCronExpression(task.cronExpression), now);
      } catch (error) {
        throw new ScheduledTaskError(error.message);
      }
    }

    return this.store.updateStatus(groupOpenid, id, {
      status: "active",
      nextRunAt,
      clearError: true,
    });
  }

  deleteTask(groupOpenid, id) {
    if (!groupOpenid) throw new ScheduledTaskError("缺少群聊上下文");
    const deleted = this.store.delete(groupOpenid, id);
    if (!deleted) throw new ScheduledTaskError(`未找到本群定时任务 #${id}`);
    return true;
  }

  start() {
    if (!this.enabled || this.running) return;
    this.running = true;
    this.scheduleNextTick(0);
  }

  stop() {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  scheduleNextTick(delayMs) {
    if (!this.running) return;
    this.timer = setTimeout(async () => {
      this.timer = null;
      if (!this.running) return;
      try {
        await this.runDueTasks();
      } catch (error) {
        this.logger?.error("定时任务轮询失败", { error });
      } finally {
        if (this.running) this.scheduleNextTick(this.pollIntervalMs);
      }
    }, delayMs);
    this.timer.unref?.();
  }

  async waitForIdle() {
    await Promise.allSettled([...this.inFlight.values()]);
  }

  async runDueTasks() {
    const due = this.store.findDue(this.clock(), { limit: 20 });
    const started = [];
    for (const task of due) {
      if (this.inFlight.has(task.id)) continue;
      const promise = this.executeTask(task).finally(() => {
        if (this.inFlight.get(task.id) === promise) this.inFlight.delete(task.id);
      });
      this.inFlight.set(task.id, promise);
      started.push(promise);
    }
    await Promise.allSettled(started);
  }

  computeNextSchedule(task, referenceMs) {
    if (task.scheduleType === "once") {
      return { status: "completed", nextRunAt: null };
    }
    const parsed = parseCronExpression(task.cronExpression);
    return { status: "active", nextRunAt: nextCronRunAt(parsed, referenceMs) };
  }

  async executeTask(task) {
    const now = this.clock();
    if (Number.isFinite(task.nextRunAt) && now - task.nextRunAt > this.maxOverdueMs) {
      const next = this.computeNextSchedule(task, now);
      this.logger?.warn("跳过已过期的定时任务", {
        taskId: task.id,
        groupOpenid: task.groupOpenid,
        scheduledFor: task.nextRunAt,
        overdueMs: now - task.nextRunAt,
      });
      this.store.recordRunResult(task.id, {
        ranAt: now,
        nextRunAt: next.nextRunAt,
        status: next.status,
        succeeded: false,
        error: "已超过补发窗口，已跳过本次执行",
      });
      return;
    }

    try {
      if (!this.onTrigger) throw new Error("未配置定时任务执行处理器");
      const result = await this.onTrigger(task);
      const completedAt = this.clock();
      const skipped = Boolean(result?.skipped);
      const next = this.computeNextSchedule(task, Math.max(completedAt, task.nextRunAt ?? completedAt));
      this.store.recordRunResult(task.id, {
        ranAt: now,
        nextRunAt: next.nextRunAt,
        status: next.status,
        succeeded: !skipped,
        error: skipped ? (result.reason || "已跳过执行") : null,
      });
    } catch (error) {
      const failedAt = this.clock();
      const reason = formatTaskError(error);
      this.logger?.error("执行定时任务失败", {
        error,
        taskId: task.id,
        groupOpenid: task.groupOpenid,
        reason,
      });
      const next = this.computeNextSchedule(task, Math.max(failedAt, task.nextRunAt ?? failedAt));
      this.store.recordRunResult(task.id, {
        ranAt: now,
        nextRunAt: next.nextRunAt,
        status: next.status,
        succeeded: false,
        error: reason,
      });
    }
  }
}
