type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => (value && typeof value === "object" ? (value as Fields) : {});
const entries = (value: unknown) => (Array.isArray(value) ? value.map(fields) : []);
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const date = (value: unknown) => Date.parse(text(value)) || 0;
const labels = new Map(
  Object.entries({
    codex: "Codex",
    claudeAgent: "Claude",
    cursor: "Cursor",
    grok: "Grok Build",
    antigravity: "Antigravity",
    opencode: "OpenCode",
    pi: "Pi",
    muse: "Muse Code",
  }),
);
const labelFor = (driver: string) => labels.get(driver) ?? driver;

const CODEX_PLAN_CAPACITY: Record<string, number> = {
  "ChatGPT Plus Subscription": 1,
  "ChatGPT Pro 100 Subscription": 5,
  "ChatGPT Pro 200 Subscription": 20,
  plus: 1,
  pro: 5,
  pro100: 5,
  pro200: 20,
};
const CLAUDE_SESSION_CAPACITY: Record<string, number> = {
  Pro: 1,
  Max: 5,
  Ultra: 20,
  pro: 1,
  max: 5,
  max5: 5,
  max20: 20,
  ultra: 20,
};

function planCapacity(driver: string, plan: string, kind: string): number | undefined {
  if (!plan) return undefined;
  if (driver === "codex" && (kind === "session" || kind === "weekly")) {
    return CODEX_PLAN_CAPACITY[plan] ?? CODEX_PLAN_CAPACITY[plan.toLowerCase()];
  }
  if (driver === "claudeAgent" && kind === "session") {
    return CLAUDE_SESSION_CAPACITY[plan] ?? CLAUDE_SESSION_CAPACITY[plan.toLowerCase()];
  }
  return undefined;
}

function formatDurationCompact(ms: number): string {
  const totalMinutes = Math.max(1, Math.round(ms / 60_000));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

function resetLabelsFor(resetsAt: number, now: number): { compact: string; full: string } {
  if (!resetsAt || !now) return { compact: "", full: "" };
  const diff = resetsAt - now;
  if (diff <= 0) return { compact: "now", full: "Resets now" };
  if (diff < 60_000) return { compact: "<1m", full: "Resets momentarily" };
  const compact = formatDurationCompact(diff);
  return { compact, full: `Resets in ${compact}` };
}

function elapsedShareFor(resetsAt: number, durationMins: number, now: number): number | null {
  if (!resetsAt || !now || durationMins <= 0) return null;
  const length = durationMins * 60_000;
  return Math.max(0, Math.min(1, (length - (resetsAt - now)) / length));
}

function paceStatusOf(usedPercent: number, elapsed: number): { key: string; label: string } {
  const gap = usedPercent - elapsed * 100;
  if (gap > 5) return { key: "ahead", label: "Ahead of pace" };
  if (gap < -5) return { key: "under", label: "Under pace" };
  return { key: "on", label: "On pace" };
}

function compensatedSum(values: number[]): number {
  let sum = 0;
  let correction = 0;
  for (const value of values) {
    const next = sum + value;
    correction += Math.abs(sum) >= Math.abs(value) ? sum - next + value : value - next + sum;
    sum = next;
  }
  return sum + correction;
}

function windowsOf(limits: Fields) {
  return entries(limits.windows).flatMap((window) => {
    const used = window.usedPercent,
      id = text(window.id),
      label = text(window.label);
    if (!id || !label || typeof used !== "number" || !Number.isFinite(used)) return [];
    const kind = ["session", "weekly", "monthly"].includes(text(window.kind)) ? text(window.kind) : "other";
    return [
      {
        id,
        label,
        kind,
        used: Math.max(0, Math.min(100, used)),
        resets: date(window.resetsAt),
        duration: Number(window.windowDurationMins) || 0,
      },
    ];
  });
}

export function limitReports(environmentId: string, environment: string, providers: unknown, sources: unknown) {
  function report(
    id: string,
    driver: string,
    name: string,
    auth: Fields,
    limits: Fields,
    readable: boolean,
    origin: string,
    color: unknown,
  ) {
    const email = text(auth.email).toLowerCase(),
      fingerprint = text(limits.credentialFingerprint);
    const identity = email
      ? JSON.stringify([driver, "email", email])
      : fingerprint
        ? JSON.stringify([driver, "credential", fingerprint])
        : "";
    const windows = readable ? windowsOf(limits) : [],
      unavailable = fields(limits.unavailable);
    const notice = !readable
      ? ""
      : unavailable.reason === "unsupported"
        ? text(unavailable.message) || "This account has no subscription limits."
        : unavailable.reason === "probeFailed"
          ? text(unavailable.message) || "Could not read limits."
          : windows.length
            ? ""
            : "No limits reported.";
    const initials = email
      .split("@")
      .map((part) => [...part][0] ?? "")
      .join("")
      .toUpperCase();
    const plan = text(auth.plan) || text(limits.plan);
    const credits = Math.max(0, Math.floor(Number(fields(limits.resetCredits).availableCount) || 0));
    return {
      id,
      environmentId,
      driver,
      identity,
      workspace: text(auth.workspaceId),
      name: name || initials || labelFor(driver),
      origin,
      plan,
      credits,
      checked: date(limits.checkedAt),
      color: /^#[\da-f]{6}$/i.test(text(color)) ? text(color) : "",
      notice,
      windows: notice ? [] : windows,
    };
  }
  const reports = entries(providers).flatMap((provider) => {
    const driver = text(provider.driver),
      instance = text(provider.instanceId);
    if (!driver || !instance || provider.enabled !== true) return [];
    const readable =
      provider.installed === true &&
      provider.availability !== "unavailable" &&
      Array.isArray(fields(provider.usageLimits).windows);
    return [
      report(
        JSON.stringify([environmentId, instance]),
        driver,
        text(provider.displayName),
        fields(provider.auth),
        fields(provider.usageLimits),
        readable,
        environment,
        provider.accentColor,
      ),
    ];
  });
  for (const source of entries(sources))
    for (const account of entries(source.accounts)) {
      const id = text(account.id),
        driver = text(account.driver),
        sourceId = text(source.id);
      if (id && sourceId && driver)
        reports.push(
          report(
            JSON.stringify(["source", sourceId, id, text(account.workspaceId)]),
            driver,
            text(account.email) ? "" : id.replace(/\.json$/i, ""),
            account,
            fields(account.usageLimits),
            Array.isArray(fields(account.usageLimits).windows),
            [environment, text(source.label)].filter(Boolean).join(" · "),
            undefined,
          ),
        );
    }
  return reports;
}

export type LimitReport = ReturnType<typeof limitReports>[number];

export function poolLimitReports(reports: LimitReport[], now: number) {
  const workspaces = new Map<string, Set<string>>();
  for (const { identity, workspace } of reports)
    if (identity && workspace) {
      const known = workspaces.get(identity) ?? new Set();
      known.add(workspace);
      workspaces.set(identity, known);
    }
  const accounts = new Map<string, LimitReport>();
  for (const report of reports) {
    if (!report.windows.length) continue;
    const known = workspaces.get(report.identity);
    const workspace = report.workspace || (known?.size === 1 ? [...known][0] : "");
    const key = report.identity && (workspace || !known?.size) ? JSON.stringify([report.identity, workspace]) : report.id;
    const previous = accounts.get(key);
    if (!previous || previous.checked < report.checked) accounts.set(key, report);
  }
  const byDriver = new Map<string, LimitReport[]>();
  for (const account of accounts.values()) {
    const members = byDriver.get(account.driver) ?? [];
    members.push(account);
    byDriver.set(account.driver, members);
  }
  const rank = (kind: string) => ["session", "weekly", "monthly", "other"].indexOf(kind);
  const pools = [...byDriver].map(([driver, members]) => {
    const keyOf = (window: LimitReport["windows"][number]) =>
      driver === "codex" ? window.kind : JSON.stringify([window.kind, window.id]);
    const order = members.flatMap((member) => member.windows).sort((left, right) => rank(left.kind) - rank(right.kind))[0]!;
    const firstReset = (member: LimitReport) =>
      member.windows.find((window) => keyOf(window) === keyOf(order))?.resets || Infinity;
    members.sort(
      (left, right) =>
        firstReset(left) - firstReset(right) || left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
    );
    const groups = new Map<
      string,
      Map<LimitReport, { window: LimitReport["windows"][number]; refillPercent: number }>
    >();
    for (const member of members)
      for (const reported of member.windows) {
        const spentWeekly =
          reported.kind === "session"
            ? member.windows.find(
                (item) =>
                  item.used >= 100 &&
                  ((driver === "codex" && item.kind === "weekly") ||
                    (driver === "claudeAgent" && item.id === "seven_day")),
              )
            : undefined;
        let window = reported;
        let refillPercent = reported.used;
        if (spentWeekly) {
          const cutoff = Math.max(now, member.checked);
          let resets = 0;
          refillPercent = 0;
          if (spentWeekly.resets > cutoff && reported.resets > cutoff) {
            if (reported.resets <= spentWeekly.resets) {
              resets = spentWeekly.resets;
              refillPercent = 100;
            } else if (reported.used >= 100) {
              resets = reported.resets;
              refillPercent = 100;
            } else {
              resets = spentWeekly.resets;
              refillPercent = 100 - Math.max(0, Math.min(100, reported.used));
            }
          }
          window = { ...reported, used: 100, resets, duration: 0 };
        }
        let key = keyOf(window);
        if (groups.get(key)?.has(member)) key = JSON.stringify([window.kind, window.id]);
        const group = groups.get(key) ?? new Map();
        group.set(member, { window, refillPercent });
        groups.set(key, group);
      }
    let windows = [...groups]
      .map(([key, group]) => {
        const entriesList = [...group.entries()];
        const first = entriesList[0]![1].window;
        const capacities = entriesList.map(([member]) => planCapacity(driver, member.plan, first.kind));
        const weights = capacities.every((cap) => cap !== undefined)
          ? (capacities as number[])
          : entriesList.map(() => 1);
        const weightByMember = new Map(entriesList.map(([member], idx) => [member, weights[idx]!]));
        const totalWeight = weights.reduce((sum, w) => sum + w, 0);
        const usedWeighted =
          compensatedSum(
            entriesList
              .map(([member, item]) => item.window.used * weightByMember.get(member)!)
              .sort((a, b) => a - b),
          ) / totalWeight;
        const remaining = Math.round(100 - usedWeighted);

        const timed = entriesList.flatMap(([member, item]) => {
          const elapsed = elapsedShareFor(item.window.resets, item.window.duration, now);
          return elapsed === null
            ? []
            : [{ used: item.window.used, elapsed, durationMs: item.window.duration * 60_000, weight: weightByMember.get(member)! }];
        });
        const timedWeight = timed.reduce((sum, t) => sum + t.weight, 0);
        const timedUsed = timedWeight > 0 ? timed.reduce((sum, t) => sum + t.used * t.weight, 0) / timedWeight : 0;
        const meanElapsed =
          timedWeight > 0 ? timed.reduce((sum, t) => sum + t.elapsed * t.weight, 0) / timedWeight : null;
        const meanDurationMs =
          timedWeight > 0 ? timed.reduce((sum, t) => sum + t.durationMs * t.weight, 0) / timedWeight : 0;
        const paceInfo = meanElapsed === null ? { key: "", label: "" } : paceStatusOf(timedUsed, meanElapsed);
        const pacePercent = meanElapsed === null ? -1 : Math.round((1 - meanElapsed) * 100);
        let runwayLabel = "";
        if (
          paceInfo.key === "ahead" &&
          remaining > 0 &&
          meanElapsed !== null &&
          meanElapsed >= 0.05 &&
          timedUsed > 0 &&
          meanDurationMs > 0
        ) {
          const elapsedMs = meanElapsed * meanDurationMs;
          const remainingWindowMs = (1 - meanElapsed) * meanDurationMs;
          const runwayMs = (elapsedMs * (100 - timedUsed)) / timedUsed;
          const shortfallMs = remainingWindowMs - runwayMs;
          if (runwayMs >= 60_000 && shortfallMs >= 60_000) {
            runwayLabel = `Runs out in ~${formatDurationCompact(runwayMs)} (${formatDurationCompact(shortfallMs)} before reset)`;
          }
        }

        const resets = entriesList
          .flatMap(([member, item]) => {
            if (!item.window.resets || !now || item.window.resets <= now) return [];
            const restoresPercent = Math.round((item.refillPercent * weightByMember.get(member)!) / totalWeight);
            if (restoresPercent <= 0) return [];
            return [{ at: item.window.resets, restoresPercent }];
          })
          .sort((a, b) => a.at - b.at);
        const nextReset = resets[0];
        const nextRefillLabel = nextReset
          ? `+${nextReset.restoresPercent}% in ${resetLabelsFor(nextReset.at, now).compact}`
          : "";

        const columns = members.map((member, index) => {
          const item = group.get(member);
          const window = item?.window;
          const elapsed = window ? elapsedShareFor(window.resets, window.duration, now) : null;
          const pace = elapsed === null ? -1 : Math.round((1 - elapsed) * 100);
          const resetInfo = window ? resetLabelsFor(window.resets, now) : { compact: "", full: "" };
          const colRemaining = window ? Math.round(100 - window.used) : 0;
          const refillPercent =
            window && window.resets > 0 ? Math.min(100 - colRemaining, Math.round(item?.refillPercent ?? 0)) : 0;
          return {
            id: `${driver}-${index + 1}`,
            accountId: `${driver}:${index + 1}`,
            number: index + 1,
            name: member.name,
            origin: member.origin,
            plan: member.plan,
            credits: member.credits,
            color: member.color,
            reported: !!window,
            remaining: colRemaining,
            refillPercent,
            pace,
            resetCompact: resetInfo.compact,
            resetFull: resetInfo.full,
          };
        });
        return {
          id: key,
          rawId: first.id,
          kind: first.kind,
          label: first.label,
          remaining,
          paceStatus: paceInfo.key,
          paceLabel: paceInfo.label,
          pacePercent,
          runwayLabel,
          nextRefillLabel,
          columns,
        };
      })
      .sort((left, right) => rank(left.kind) - rank(right.kind));
    if (driver === "cursor" && ["autoPercentUsed", "apiPercentUsed"].every((id) => windows.some((item) => item.rawId === id)))
      windows = windows.filter((item) => item.rawId !== "totalPercentUsed");
    return {
      id: driver,
      provider: labelFor(driver),
      environment: "",
      notice: "",
      windows: windows.map(({ id, label, remaining, paceStatus, paceLabel, pacePercent, runwayLabel, nextRefillLabel, columns }) => ({
        id,
        label,
        remaining,
        paceStatus,
        paceLabel,
        pacePercent,
        runwayLabel,
        nextRefillLabel,
        columns,
      })),
    };
  });
  return pools.concat(
    reports
      .filter((report) => report.notice)
      .map((report) => ({
        id: report.id,
        provider: report.name,
        environment: report.origin,
        notice: report.notice,
        windows: [],
      })),
  );
}
