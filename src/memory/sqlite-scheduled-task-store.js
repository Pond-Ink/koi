const SCHEMA = `
CREATE TABLE IF NOT EXISTS scheduled_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_openid TEXT NOT NULL,
  creator_openid TEXT,
  creator_name TEXT,
  schedule_type TEXT NOT NULL CHECK (schedule_type IN ('once', 'cron')),
  mode TEXT NOT NULL CHECK (mode IN ('reminder', 'ai')),
  cron_expression TEXT,
  content TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'completed')),
  next_run_at INTEGER,
  last_run_at INTEGER,
  run_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS scheduled_tasks_due
ON scheduled_tasks (status, next_run_at);

CREATE INDEX IF NOT EXISTS scheduled_tasks_group
ON scheduled_tasks (group_openid, status, next_run_at);
`;

function mapRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    groupOpenid: row.group_openid,
    creatorOpenid: row.creator_openid,
    creatorName: row.creator_name,
    scheduleType: row.schedule_type,
    mode: row.mode,
    cronExpression: row.cron_expression,
    content: row.content,
    status: row.status,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    runCount: row.run_count,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class SqliteScheduledTaskStore {
  constructor({ database, clock = Date.now }) {
    this.database = database;
    this.clock = clock;
    database.connection.exec(SCHEMA);
    this.countActiveStatement = database.connection.prepare(`
      SELECT COUNT(*) AS total
      FROM scheduled_tasks
      WHERE group_openid = ? AND status IN ('active', 'paused')
    `);
    this.insertStatement = database.connection.prepare(`
      INSERT INTO scheduled_tasks (
        group_openid, creator_openid, creator_name, schedule_type, mode,
        cron_expression, content, status, next_run_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
    `);
    this.getByIdGlobalStatement = database.connection.prepare(`
      SELECT * FROM scheduled_tasks WHERE id = ?
    `);
    this.getByIdGroupStatement = database.connection.prepare(`
      SELECT * FROM scheduled_tasks WHERE group_openid = ? AND id = ?
    `);
    this.listActiveGroupStatement = database.connection.prepare(`
      SELECT * FROM scheduled_tasks
      WHERE group_openid = ? AND status IN ('active', 'paused')
      ORDER BY
        CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END,
        COALESCE(next_run_at, 9223372036854775807) ASC,
        id ASC
    `);
    this.listAllGroupStatement = database.connection.prepare(`
      SELECT * FROM scheduled_tasks
      WHERE group_openid = ?
      ORDER BY
        CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END,
        COALESCE(next_run_at, 9223372036854775807) ASC,
        id ASC
    `);
    this.findDueStatement = database.connection.prepare(`
      SELECT * FROM scheduled_tasks
      WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ?
      ORDER BY next_run_at ASC, id ASC
      LIMIT ?
    `);
    this.updateStatusStatement = database.connection.prepare(`
      UPDATE scheduled_tasks
      SET status = ?, next_run_at = ?, updated_at = ?
      WHERE group_openid = ? AND id = ?
    `);
    this.updateStatusClearErrorStatement = database.connection.prepare(`
      UPDATE scheduled_tasks
      SET status = ?, next_run_at = ?, last_error = NULL, updated_at = ?
      WHERE group_openid = ? AND id = ?
    `);
    this.updateRunActiveStatement = database.connection.prepare(`
      UPDATE scheduled_tasks
      SET status = ?, next_run_at = ?, last_run_at = ?, run_count = run_count + ?,
          last_error = ?, updated_at = ?
      WHERE id = ?
    `);
    this.updateRunPreserveStateStatement = database.connection.prepare(`
      UPDATE scheduled_tasks
      SET last_run_at = ?, run_count = run_count + ?, last_error = ?, updated_at = ?
      WHERE id = ?
    `);
    this.deleteStatement = database.connection.prepare(`
      DELETE FROM scheduled_tasks WHERE id = ? AND group_openid = ?
    `);
  }

  create({
    groupOpenid,
    creatorOpenid = null,
    creatorName = null,
    scheduleType,
    mode,
    cronExpression = null,
    content,
    nextRunAt,
    maxActiveTasksPerGroup = 20,
  }) {
    const now = this.clock();
    return this.database.transaction(() => {
      const { total } = this.countActiveStatement.get(groupOpenid);
      if (total >= maxActiveTasksPerGroup) {
        const error = new Error(`本群最多保留 ${maxActiveTasksPerGroup} 个进行中或已暂停的定时任务`);
        error.code = "TASK_LIMIT_EXCEEDED";
        throw error;
      }
      const result = this.insertStatement.run(
        groupOpenid,
        creatorOpenid,
        creatorName,
        scheduleType,
        mode,
        cronExpression,
        content,
        nextRunAt,
        now,
        now,
      );
      return mapRow(this.getByIdGlobalStatement.get(Number(result.lastInsertRowid)));
    });
  }

  listByGroup(groupOpenid, { includeCompleted = false } = {}) {
    const stmt = includeCompleted ? this.listAllGroupStatement : this.listActiveGroupStatement;
    return stmt.all(groupOpenid).map(mapRow);
  }

  getById(groupOpenid, id) {
    return mapRow(this.getByIdGroupStatement.get(groupOpenid, id));
  }

  findDue(nowMs, { limit = 20 } = {}) {
    return this.findDueStatement.all(nowMs, limit).map(mapRow);
  }

  updateStatus(groupOpenid, id, { status, nextRunAt, clearError = false }) {
    const now = this.clock();
    const stmt = clearError ? this.updateStatusClearErrorStatement : this.updateStatusStatement;
    const result = stmt.run(status, nextRunAt ?? null, now, groupOpenid, id);
    if (!result.changes) return null;
    return this.getById(groupOpenid, id);
  }

  recordRunResult(id, { ranAt, nextRunAt, status, succeeded = true, error = null }) {
    const now = this.clock();
    const increment = succeeded ? 1 : 0;
    return this.database.transaction(() => {
      const row = this.getByIdGlobalStatement.get(id);
      if (!row) return null;
      if (row.status === "active") {
        this.updateRunActiveStatement.run(
          status,
          nextRunAt ?? null,
          ranAt,
          increment,
          error,
          now,
          id,
        );
      } else {
        this.updateRunPreserveStateStatement.run(ranAt, increment, error, now, id);
      }
      return mapRow(this.getByIdGlobalStatement.get(id));
    });
  }

  delete(groupOpenid, id) {
    const result = this.deleteStatement.run(id, groupOpenid);
    return result.changes > 0;
  }
}
