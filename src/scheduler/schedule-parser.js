import { validTimestamp } from "../infra/time.js";

export const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
export const MAX_ONCE_HORIZON_MS = 366 * 24 * 60 * 60 * 1000;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const FIVE_YEARS_MS = 5 * 366 * DAY_MS;

const MONTH_NAMES = new Map([
  ["JAN", 1], ["FEB", 2], ["MAR", 3], ["APR", 4],
  ["MAY", 5], ["JUN", 6], ["JUL", 7], ["AUG", 8],
  ["SEP", 9], ["OCT", 10], ["NOV", 11], ["DEC", 12],
]);

const DOW_NAMES = new Map([
  ["SUN", 0], ["MON", 1], ["TUE", 2], ["WED", 3],
  ["THU", 4], ["FRI", 5], ["SAT", 6],
]);

const CRON_FIELDS = [
  { name: "分钟", min: 0, max: 59, names: null, normalize: null },
  { name: "小时", min: 0, max: 23, names: null, normalize: null },
  { name: "日期", min: 1, max: 31, names: null, normalize: null },
  { name: "月份", min: 1, max: 12, names: MONTH_NAMES, normalize: null },
  { name: "星期", min: 0, max: 7, names: DOW_NAMES, normalize: (value) => (value === 7 ? 0 : value) },
];

function parseCronAtom(token, spec) {
  const upper = token.toUpperCase();
  if (spec.names?.has(upper)) return spec.names.get(upper);
  if (!/^\d+$/.test(token)) {
    throw new TypeError(`Cron ${spec.name}字段包含无效值：${token}`);
  }
  const value = Number(token);
  if (!Number.isSafeInteger(value) || value < spec.min || value > spec.max) {
    throw new TypeError(`Cron ${spec.name}字段超出范围（${spec.min}-${spec.max}）：${token}`);
  }
  return value;
}

function parseCronField(field, spec) {
  if (field.includes("?")) {
    throw new TypeError("不支持 ? 通配符，请使用 *");
  }
  const values = new Set();
  const segments = field.split(",");
  for (const segment of segments) {
    if (!segment) {
      throw new TypeError(`Cron ${spec.name}字段包含空项：${field}`);
    }
    const stepParts = segment.split("/");
    if (stepParts.length > 2) {
      throw new TypeError(`Cron ${spec.name}字段步长格式无效：${segment}`);
    }
    const [base, stepText] = stepParts;
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText)) {
        throw new TypeError(`Cron ${spec.name}字段步长必须是正整数：${segment}`);
      }
      step = Number(stepText);
      if (!Number.isSafeInteger(step) || step <= 0) {
        throw new TypeError(`Cron ${spec.name}字段步长必须大于 0：${segment}`);
      }
    }

    let rangeStart;
    let rangeEnd;
    if (base === "*") {
      rangeStart = spec.min;
      rangeEnd = spec.max;
    } else if (base.includes("-")) {
      const bounds = base.split("-");
      if (bounds.length !== 2 || !bounds[0] || !bounds[1]) {
        throw new TypeError(`Cron ${spec.name}字段范围格式无效：${segment}`);
      }
      rangeStart = parseCronAtom(bounds[0], spec);
      rangeEnd = parseCronAtom(bounds[1], spec);
      if (rangeStart > rangeEnd) {
        throw new TypeError(`Cron ${spec.name}字段范围起始值不能大于结束值：${segment}`);
      }
    } else {
      const single = parseCronAtom(base, spec);
      rangeStart = single;
      rangeEnd = stepText !== undefined ? spec.max : single;
    }

    // Validate rangeStart <= rangeEnd above before mapping Sunday 7 -> 0 so e.g. 5-7 expands to [5, 6, 0].
    for (let value = rangeStart; value <= rangeEnd; value += step) {
      values.add(spec.normalize ? spec.normalize(value) : value);
    }
  }

  if (!values.size) {
    throw new TypeError(`Cron ${spec.name}字段未匹配任何有效值：${field}`);
  }
  return values;
}

export function parseCronExpression(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new TypeError("Cron 表达式不能为空");
  }
  const fields = raw.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new TypeError("Cron 表达式必须包含 5 个字段（分 时 日 月 周），例如 0 9 * * 1-5");
  }
  const [minutes, hours, daysOfMonth, months, daysOfWeek] = fields.map(
    (field, index) => parseCronField(field, CRON_FIELDS[index]),
  );
  return {
    expression: fields.join(" "),
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    domWildcard: fields[2] === "*",
    dowWildcard: fields[4] === "*",
  };
}

export function nextCronRunAt(parsed, afterMs) {
  let cursor = Math.floor((afterMs + BEIJING_OFFSET_MS) / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const limit = cursor + FIVE_YEARS_MS;

  while (cursor <= limit) {
    const beijing = new Date(cursor);
    const year = beijing.getUTCFullYear();
    const month = beijing.getUTCMonth() + 1;
    const day = beijing.getUTCDate();
    const dow = beijing.getUTCDay();
    const hour = beijing.getUTCHours();
    const minute = beijing.getUTCMinutes();

    if (!parsed.months.has(month)) {
      cursor = Date.UTC(year, month, 1, 0, 0, 0);
      continue;
    }

    const dayMatched = !parsed.domWildcard && !parsed.dowWildcard
      ? parsed.daysOfMonth.has(day) || parsed.daysOfWeek.has(dow)
      : parsed.daysOfMonth.has(day) && parsed.daysOfWeek.has(dow);
    if (!dayMatched) {
      cursor = Date.UTC(year, month - 1, day + 1, 0, 0, 0);
      continue;
    }

    if (!parsed.hours.has(hour)) {
      cursor = Date.UTC(year, month - 1, day, hour + 1, 0, 0);
      continue;
    }

    if (!parsed.minutes.has(minute)) {
      cursor += MINUTE_MS;
      continue;
    }

    return cursor - BEIJING_OFFSET_MS;
  }

  throw new TypeError(`Cron 表达式在未来 5 年内没有可执行的日期：${parsed.expression}`);
}

export function validateCronMinInterval(parsed, nowMs, minIntervalMs) {
  if (minIntervalMs <= 0) return;
  let prev = nextCronRunAt(parsed, nowMs);
  for (let i = 0; i < 4; i += 1) {
    const next = nextCronRunAt(parsed, prev);
    if (next - prev < minIntervalMs) {
      const label = minIntervalMs >= MINUTE_MS
        ? `${Math.ceil(minIntervalMs / MINUTE_MS)} 分钟`
        : `${Math.ceil(minIntervalMs / 1000)} 秒`;
      throw new RangeError(`重复任务的执行间隔不能小于 ${label}`);
    }
    prev = next;
  }
}

function isValidCalendarDate(year, month, day) {
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year
    && check.getUTCMonth() === month - 1
    && check.getUTCDate() === day;
}

function isValidClock(hour, minute, second) {
  return hour >= 0 && hour <= 23
    && minute >= 0 && minute <= 59
    && second >= 0 && second <= 59;
}

export function parseOnceTime(raw, nowMs) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new TypeError("一次性任务时间不能为空");
  }
  const text = raw.trim();

  const relMatch = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(text);
  if (relMatch && (relMatch[1] || relMatch[2] || relMatch[3] || relMatch[4])) {
    const days = Number(relMatch[1] || 0);
    const hours = Number(relMatch[2] || 0);
    const minutes = Number(relMatch[3] || 0);
    const seconds = Number(relMatch[4] || 0);
    const durationMs = days * DAY_MS + hours * 3_600_000 + minutes * MINUTE_MS + seconds * 1000;
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      throw new TypeError(`相对时间必须大于 0：${text}`);
    }
    return nowMs + durationMs;
  }

  const clockMatch = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (clockMatch) {
    const hour = Number(clockMatch[1]);
    const minute = Number(clockMatch[2]);
    const second = Number(clockMatch[3] || 0);
    if (!isValidClock(hour, minute, second)) {
      throw new TypeError(`时间格式无效：${text}`);
    }
    const beijing = new Date(nowMs + BEIJING_OFFSET_MS);
    let candidate = Date.UTC(
      beijing.getUTCFullYear(),
      beijing.getUTCMonth(),
      beijing.getUTCDate(),
      hour,
      minute,
      second,
    ) - BEIJING_OFFSET_MS;
    if (candidate <= nowMs) candidate += DAY_MS;
    return candidate;
  }

  const localMatch = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (localMatch) {
    const year = Number(localMatch[1]);
    const month = Number(localMatch[2]);
    const day = Number(localMatch[3]);
    const hour = Number(localMatch[4]);
    const minute = Number(localMatch[5]);
    const second = Number(localMatch[6] || 0);
    if (!isValidCalendarDate(year, month, day) || !isValidClock(hour, minute, second)) {
      throw new TypeError(`无效的北京时间：${text}`);
    }
    return Date.UTC(year, month - 1, day, hour, minute, second) - BEIJING_OFFSET_MS;
  }

  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|([+-])(\d{2}):(\d{2}))$/.exec(text);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    const hour = Number(isoMatch[4]);
    const minute = Number(isoMatch[5]);
    const second = Number(isoMatch[6] || 0);
    if (!isValidCalendarDate(year, month, day) || !isValidClock(hour, minute, second)) {
      throw new TypeError(`无效的 ISO 时间：${text}`);
    }
    if (isoMatch[8] !== "Z") {
      const offsetHour = Number(isoMatch[10]);
      const offsetMinute = Number(isoMatch[11]);
      if (offsetHour > 23 || offsetMinute > 59) {
        throw new TypeError(`无效的 ISO 时区偏移：${text}`);
      }
    }
    const timestamp = Date.parse(text);
    if (!Number.isFinite(timestamp)) {
      throw new TypeError(`无效的 ISO 时间：${text}`);
    }
    return timestamp;
  }

  throw new TypeError(`时间格式无效，支持 10m、09:30、2026-12-31 20:00 或带时区的 ISO 时间：${text}`);
}

export function validateOnceTimeFormat(raw) {
  parseOnceTime(raw, Date.UTC(2026, 0, 1));
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

export function formatBeijingShortTime(timestamp) {
  const beijing = new Date(validTimestamp(timestamp) + BEIJING_OFFSET_MS);
  const datePart = `${beijing.getUTCFullYear()}-${pad2(beijing.getUTCMonth() + 1)}-${pad2(beijing.getUTCDate())}`;
  const seconds = beijing.getUTCSeconds();
  const timePart = seconds
    ? `${pad2(beijing.getUTCHours())}:${pad2(beijing.getUTCMinutes())}:${pad2(seconds)}`
    : `${pad2(beijing.getUTCHours())}:${pad2(beijing.getUTCMinutes())}`;
  return `${datePart} ${timePart} (+08:00)`;
}
