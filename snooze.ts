const minute = 60_000;
const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const defaults = [60, 180].map(minutes => ({ kind: "after", minutes }) as Record<string, unknown>).concat([
  { kind: "at", day: "today", time: "18:00" }, { kind: "at", day: "tomorrow", time: "09:00" }, { kind: "at", day: "monday", time: "09:00" },
]);

export const INDEFINITE_SNOOZE_ISO = "9999-12-31T23:59:59.000Z";
export const INDEFINITE_SNOOZE_MS = Date.parse(INDEFINITE_SNOOZE_ISO);
const INDEFINITE_SNOOZE_THRESHOLD_MS = Date.parse("9999-01-01T00:00:00.000Z");

export function isIndefiniteSnooze(wakeMs: number): boolean {
  return Number.isFinite(wakeMs) && wakeMs >= INDEFINITE_SNOOZE_THRESHOLD_MS;
}

export function formatSnoozeWakeLabel(wakeMs: number, nowMs: number): string {
  if (isIndefiniteSnooze(wakeMs)) return "∞";
  if (!Number.isFinite(wakeMs) || !Number.isFinite(nowMs) || wakeMs <= nowMs) return "now";
  const minutes = Math.max(1, Math.floor(wakeMs / minute) - Math.floor(nowMs / minute));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.ceil(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.ceil(hours / 24)}d`;
}

export interface SnoozeChoice { id: string; label: string; detail: string; wake: number; minutes: number }

export function localSnoozeField(epoch: number): string {
  const date = new Date(epoch);
  const digits = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${digits(date.getMonth() + 1)}-${digits(date.getDate())}T${digits(date.getHours())}:${digits(date.getMinutes())}`;
}

export function customSnoozeDeadline(mode: string, field: string, amount: string, unit: string, now: number): number {
  let wake: number;
  if (mode === "date") {
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(field)) return 0;
    wake = new Date(field).getTime();
    if (localSnoozeField(wake) !== field) return 0;
  } else if (mode === "duration") {
    const multiplier = unit === "minutes" ? minute : unit === "hours" ? 60 * minute : unit === "days" ? 1440 * minute : 0;
    wake = new Date(now + Number(amount) * multiplier).getTime();
  } else return 0;
  return wake > now ? wake : 0;
}

export function snoozeChoices(
  settings: unknown,
  now: number,
  options?: { includeIndefinite?: boolean; limitResetAt?: number },
): SnoozeChoice[] {
  const start = new Date(now);
  const candidates: Array<{ bucket: number; choice: SnoozeChoice }> = [];
  const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
  const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" });
  for (const setting of Array.isArray(settings) ? settings.slice(0, 8) : defaults) {
    if (!setting || typeof setting !== "object") continue;
    let id: string, label: string, minutes = 0, namesDay = false;
    const date = new Date(now);
    if (setting.kind === "after") {
      minutes = setting.minutes;
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 43200) continue;
      date.setTime(now + minutes * minute);
      const divisor = minutes % 1440 === 0 ? 1440 : minutes % 60 === 0 ? 60 : 1;
      const count = minutes / divisor;
      label = `In ${count} ${divisor === 1440 ? "day" : divisor === 60 ? "hour" : "minute"}${count === 1 ? "" : "s"}`;
      id = `after:${minutes}`;
    } else if (setting.kind === "at" && typeof setting.time === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(setting.time)) {
      const day = setting.day, index = weekdays.indexOf(day);
      if (index < 0 && day !== "today" && day !== "tomorrow") continue;
      const days = day === "today" ? 0 : day === "tomorrow" ? 1 : (index - start.getDay() + 7) % 7 || 7;
      const hour = Number(setting.time.slice(0, 2));
      date.setDate(date.getDate() + days);
      date.setHours(hour, Number(setting.time.slice(3)), 0, 0);
      if (date.getTime() <= now) continue;
      label = days === 0 ? (hour < 12 ? "This morning" : hour < 17 ? "This afternoon" : "This evening") : days === 1 ? "Tomorrow" : day === "monday" ? "Next week" : `${days === 7 ? "Next " : ""}${day[0].toUpperCase()}${day.slice(1)}`;
      namesDay = label !== "Next week";
      id = `at:${day}:${setting.time}`;
    } else continue;
    const bucket = Math.floor(date.getTime() / minute);
    candidates.push({
      bucket,
      choice: {
        id,
        label,
        detail: (namesDay || date.toDateString() === start.toDateString() ? "" : `${weekday.format(date)} `) + clock.format(date),
        wake: date.getTime(),
        minutes,
      },
    });
  }
  candidates.sort((left, right) => left.bucket - right.bucket);
  const results = new Map<number, SnoozeChoice>();
  for (const entry of candidates) {
    if (!results.has(entry.bucket)) results.set(entry.bucket, entry.choice);
  }
  const ordered = [...results.values()];
  const resetAt = options?.limitResetAt;
  if (typeof resetAt === "number" && Number.isFinite(resetAt) && resetAt > now) {
    const resetDate = new Date(resetAt);
    ordered.unshift({
      id: "until-limit-reset",
      label: "Until limit resets",
      detail: (resetDate.toDateString() === start.toDateString() ? "" : `${weekday.format(resetDate)} `) + clock.format(resetDate),
      wake: resetAt,
      minutes: 0,
    });
  }
  if (options?.includeIndefinite) {
    ordered.push({ id: "indefinite", label: "Indefinitely", detail: "", wake: INDEFINITE_SNOOZE_MS, minutes: 0 });
  }
  return ordered;
}

export function snoozeDeadline(choice: SnoozeChoice | undefined, now: number): number {
  if (!choice) return 0;
  if (choice.id === "indefinite" || isIndefiniteSnooze(choice.wake)) return INDEFINITE_SNOOZE_MS;
  const wake = choice.minutes ? now + choice.minutes * minute : choice.wake;
  return wake > now ? wake : 0;
}

export function canDeferThread(row: Record<string, unknown>, now: number): boolean {
  const request = row.pendingRuntimeRequest as {kind?: string} | null;
  const runtimeStatus = String(row.activityRunStatus ?? row.status ?? "");
  if (
    (request && request.kind !== "user_input") ||
    row.pendingSubagentRequest != null ||
    Number(row.pendingGuestMessageCount) > 0 ||
    ["queued", "preparing", "starting"].includes(runtimeStatus) ||
    ["queued", "preparing", "starting"].includes(String(row.status ?? ""))
  ) {
    return false;
  }
  const sent = Date.parse(String(row.latestUserMessageAt));
  const sessionStatus =
    row.session && typeof row.session === "object"
      ? String((row.session as Record<string, unknown>).status ?? "")
      : "";
  if (
    !Number.isFinite(sent) ||
    Math.abs(now - sent) > 2 * minute ||
    row.status === "failed" ||
    row.status === "error" ||
    sessionStatus === "error"
  ) {
    return true;
  }
  return [row.latestRunRequestedAt, row.latestRunStartedAt, row.latestRunCompletedAt].some(value => Date.parse(String(value)) >= sent);
}
