/**
 * Returns YYYY-MM-DD in Asia/Shanghai (UTC+8) for deterministic daily quota & circuit resets.
 */
export function getTodayDateStringUTC8(now: Date = new Date()): string {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return formatter.format(now);
}
