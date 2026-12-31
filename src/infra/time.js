const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

export function validTimestamp(value, fallback = Date.now) {
  if (typeof value === "number" && Number.isFinite(value)
    && Number.isFinite(new Date(value + BEIJING_OFFSET_MS).getTime())) {
    return value;
  }
  return typeof fallback === "function" ? fallback() : fallback;
}

export function formatBeijingTime(timestamp, fallback = Date.now) {
  const value = validTimestamp(timestamp, fallback);
  const beijing = new Date(value + BEIJING_OFFSET_MS);
  return {
    iso: beijing.toISOString().replace("Z", "+08:00"),
    weekday: WEEKDAYS[beijing.getUTCDay()],
  };
}

export function formatCurrentTimeContext(timestamp, fallback = Date.now) {
  const { iso, weekday } = formatBeijingTime(timestamp, fallback);
  return `本群当前时间为 ${iso}（北京时间，${weekday}）。请以此作为判断日期、星期、早晚和相对时间表达的基准。`;
}
