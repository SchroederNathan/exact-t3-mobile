export type UsageDays = 1 | 7 | 30 | 90;

const USD_FORMAT = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const INT_FORMAT = new Intl.NumberFormat("en-US");
const TOKEN_SUFFIXES = ["K", "M", "B", "T"] as const;
const USAGE_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function nonnegative(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new Error("This environment returned incomplete usage totals.");
  return value;
}

function optionalNonnegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function fields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function tokenCount(value: unknown) {
  const totals = fields(value);
  return (
    nonnegative(totals.uncachedInputTokens) +
    nonnegative(totals.cachedInputTokens) +
    nonnegative(totals.cacheCreationTokens) +
    nonnegative(totals.outputTokens)
  );
}

function trimCompact(value: number): string {
  const abs = Math.abs(value);
  const digits = abs >= 100 ? 0 : abs >= 10 ? 1 : 2;
  return value.toFixed(digits).replace(/\.0+$/, "");
}

export function formatUsd(value: number): string {
  return USD_FORMAT.format(Number.isFinite(value) ? value : 0);
}

export function formatCount(value: number): string {
  return INT_FORMAT.format(Math.round(Number.isFinite(value) ? value : 0));
}

export function formatCompactTokens(value: number): string {
  const finite = Number.isFinite(value) ? value : 0;
  if (Math.abs(Math.round(finite)) < 1e3) return INT_FORMAT.format(Math.round(finite));
  let scaled = finite / 1e3;
  let unit = 0;
  while (Math.abs(Number(trimCompact(scaled))) >= 1e3 && unit < TOKEN_SUFFIXES.length - 1) {
    scaled /= 1e3;
    unit += 1;
  }
  return `${trimCompact(scaled)}${TOKEN_SUFFIXES[unit]}`;
}

export function formatSharePercent(share: number, digits = 1): string {
  const percent = (Number.isFinite(share) ? share : 0) * 100;
  const smallest = 10 ** -digits;
  if (percent > 0 && percent < smallest) return `<${smallest.toFixed(digits)}%`;
  const largest = 100 - smallest;
  if (percent < 100 && percent > largest) return `>${largest.toFixed(digits)}%`;
  return `${percent.toFixed(digits)}%`;
}

const providers = ["codex", "claude", "grok", "cursor", "opencode", "antigravity", "pi", "muse"];
const providerNames: Record<string, string> = {
  codex: "Codex",
  claude: "Claude Code",
  grok: "Grok Build",
  cursor: "Cursor",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  pi: "Pi",
  muse: "Muse Code",
};
export function usageProviderLabel(id: string): string {
  return Object.hasOwn(providerNames, id) ? providerNames[id]! : id;
}

function providerOrder(left: string, right: string) {
  const priority = (key: string) => (providers.includes(key) ? providers.indexOf(key) : providers.length);
  return priority(left) - priority(right) || left.localeCompare(right);
}

export function usageChart(buckets: unknown, window: ReturnType<typeof usageWindow>, tolerant = false) {
  const hourly = window.resolution === "hour";
  const step = hourly ? 3600000 : 86400000;
  const start = Date.parse(hourly ? window.sinceTime : window.sinceDay);
  const end = Date.parse(hourly ? window.untilTime : window.untilDay) + (hourly ? 0 : step);
  const formatter = new Intl.DateTimeFormat(
    undefined,
    hourly ? { timeZone: window.timeZone, hour: "numeric" } : { timeZone: "UTC", month: "short", day: "numeric" },
  );
  const bins = new Map<string, Map<string, { tokens: number; cost: number }>>();
  for (let time = start; time < end && bins.size < 120; time += step) {
    const iso = new Date(time).toISOString();
    bins.set(hourly ? iso : iso.slice(0, 10), new Map());
  }
  let notice = "",
    maxTokens = 0,
    maxCost = 0;
  for (const raw of Array.isArray(buckets) ? buckets : []) {
    const entry = fields(raw);
    const provider = text(entry.provider);
    if (!provider) {
      notice = "Chart unavailable: the environment returned incomplete time buckets.";
      continue;
    }
    let key = "";
    let validFormat = false;
    if (hourly) {
      const instant = Date.parse(String(entry.hourStart));
      if (Number.isFinite(instant)) {
        key = new Date(instant).toISOString();
        validFormat = true;
      }
    } else {
      const day = text(entry.day);
      if (USAGE_DAY_RE.test(day)) {
        key = day;
        validFormat = true;
      }
    }
    if (!validFormat) {
      notice = "Chart unavailable: the environment returned incomplete time buckets.";
      continue;
    }
    const bin = bins.get(key);
    if (!bin) continue;
    const value = bin.get(provider) ?? { tokens: 0, cost: 0 };
    if (tolerant) {
      const totals = fields(entry.totals);
      value.tokens +=
        optionalNonnegative(totals.uncachedInputTokens) +
        optionalNonnegative(totals.cachedInputTokens) +
        optionalNonnegative(totals.cacheCreationTokens) +
        optionalNonnegative(totals.outputTokens);
      value.cost += optionalNonnegative(entry.costUsd);
    } else {
      value.tokens += tokenCount(entry.totals);
      value.cost += nonnegative(entry.costUsd);
    }
    bin.set(provider, value);
  }
  const periods = [...bins].map(([id, bin]) => {
    const segments = [...bin.keys()]
      .sort(providerOrder)
      .map((provider) => ({ provider, ...bin.get(provider)!, costPercent: 0, tokenPercent: 0 }));
    maxTokens = Math.max(
      maxTokens,
      segments.reduce((sum, part) => sum + part.tokens, 0),
    );
    maxCost = Math.max(
      maxCost,
      segments.reduce((sum, part) => sum + part.cost, 0),
    );
    return { id, label: formatter.format(new Date(id)), segments };
  });
  for (const period of periods)
    for (const part of period.segments) {
      part.costPercent = maxCost ? (part.cost / maxCost) * 100 : 0;
      part.tokenPercent = maxTokens ? (part.tokens / maxTokens) * 100 : 0;
    }
  const legend = [...new Set(periods.flatMap((period) => period.segments.map((part) => part.provider)))]
    .sort(providerOrder)
    .map((id) => ({ id, label: usageProviderLabel(id) }));
  return {
    periods,
    legend,
    notice,
    hasActivity: maxTokens > 0 || maxCost > 0,
    startLabel: periods[0]?.label ?? "",
    endLabel: periods.at(-1)?.label ?? "",
  };
}

export function usageTotals(value: unknown) {
  const summary = fields(value);
  if (![4, 5, 6].includes(Number(summary.contractVersion)))
    throw new Error("This environment reports an incompatible usage version.");
  if (!Array.isArray(summary.buckets) || !Array.isArray(summary.sources))
    throw new Error("This environment returned incomplete usage totals.");
  let tokens = 0,
    cost = 0,
    sessions = 0,
    unpriced = 0,
    records = 0;
  for (const item of summary.buckets) {
    const bucket = fields(item);
    tokens += tokenCount(bucket.totals);
    cost += nonnegative(bucket.costUsd);
    records += nonnegative(bucket.records);
    unpriced += nonnegative(bucket.unpricedRecords);
  }
  let partial = false;
  for (const item of summary.sources) {
    const source = fields(item);
    sessions += nonnegative(source.distinctSessions);
    if (source.status === "failed" || source.status === "partial") partial = true;
  }
  return { tokens, cost, sessions, unpriced, priced: records === 0 || records > unpriced, partial };
}

interface RawFingerprint {
  hostId: string;
  provider: string;
  resolvedHomePath: string;
  volumeId: string;
  physicalSourceId?: string;
}

function parseFingerprint(value: unknown): RawFingerprint {
  const fp = fields(value);
  return {
    hostId: text(fp.hostId),
    provider: text(fp.provider),
    resolvedHomePath: text(fp.resolvedHomePath),
    volumeId: typeof fp.volumeId === "string" ? fp.volumeId : "",
    ...(text(fp.physicalSourceId) ? { physicalSourceId: text(fp.physicalSourceId) } : {}),
  };
}

function fingerprintLegacyKey(fp: RawFingerprint): string {
  return [fp.hostId, fp.provider, fp.resolvedHomePath, fp.volumeId].join(" ");
}

function makeSourceIdentity(fingerprints: RawFingerprint[]): (fp: RawFingerprint) => string {
  const parent = new Map<string, string>();
  const find = (key: string): string => {
    const next = parent.get(key);
    if (next === undefined || next === key) return key;
    const root = find(next);
    parent.set(key, root);
    return root;
  };
  for (const fp of fingerprints) {
    if (!fp.physicalSourceId) continue;
    const legacy = find(fingerprintLegacyKey(fp));
    const physical = find(`\u0000${fp.provider}\u0000${fp.physicalSourceId}`);
    if (legacy !== physical) parent.set(legacy, physical);
  }
  return (fp) => find(fingerprintLegacyKey(fp));
}

export interface EnvironmentUsageInput {
  environmentId: string;
  label: string;
  summary?: unknown;
  error?: string;
}

export interface MergedUsageView {
  hasData: boolean;
  error: string;
  cost: string;
  priced: boolean;
  tokens: string;
  sessions: string;
  duplicateSourcesNote: string;
  sourceMessages: string[];
  chart: ReturnType<typeof usageChart> & { nativeSeries: string };
  accessRequests: Array<{
    key: string;
    environmentId: string;
    environmentLabel: string;
    instanceId: string;
    driver: string;
    provider: string;
    providerLabel: string;
    detail: string;
  }>;
  providersByCost: Array<{
    id: string;
    label: string;
    value: string;
    detail: string;
    percent: number;
  }>;
  providersByTokens: Array<{
    id: string;
    label: string;
    value: string;
    detail: string;
    percent: number;
  }>;
  totals: Array<{
    id: string;
    label: string;
    value: string;
    detail: string;
  }>;
  costByType: Array<{
    id: string;
    label: string;
    value: string;
    color: string;
    percent: number;
  }>;
  costBySpeed: Array<{
    id: string;
    label: string;
    value: string;
    color: string;
    percent: number;
  }>;
  speedPremium: string;
  efficiencyNote: string;
  modelsByCost: Array<{
    key: string;
    provider: string;
    model: string;
    value: string;
    detail: string;
  }>;
  modelsByTokens: Array<{
    key: string;
    provider: string;
    model: string;
    value: string;
    detail: string;
  }>;
}

export function emptyMergedUsage(error = ""): MergedUsageView {
  return {
    hasData: false,
    error,
    cost: "$0.00",
    priced: true,
    tokens: "0",
    sessions: "Across 0 sessions",
    duplicateSourcesNote: "",
    sourceMessages: [],
    chart: {
      periods: [],
      legend: [],
      nativeSeries: "[]",
      startLabel: "",
      endLabel: "",
      hasActivity: false,
      notice: "",
    },
    accessRequests: [],
    providersByCost: [],
    providersByTokens: [],
    totals: [],
    costByType: [],
    costBySpeed: [],
    speedPremium: "",
    efficiencyNote: "",
    modelsByCost: [],
    modelsByTokens: [],
  };
}

export function mergeEnvironmentUsage(
  entries: EnvironmentUsageInput[],
  window: ReturnType<typeof usageWindow>,
  nativeChart = false,
): MergedUsageView {
  const validEnvs: Array<{
    environmentId: string;
    label: string;
    readAt: number;
    buckets: Record<string, unknown>[];
    sources: Array<{
      raw: Record<string, unknown>;
      fingerprint: RawFingerprint;
      status: string;
      distinctSessions: number;
      malformedRecords: number;
      message: string;
    }>;
  }> = [];
  const errors: string[] = [];
  const accessRequests: MergedUsageView["accessRequests"] = [];

  for (const entry of entries) {
    if (entry.error) {
      errors.push(entries.length > 1 ? `${entry.label}: ${entry.error}` : entry.error);
      continue;
    }
    const summary = fields(entry.summary);
    if (![4, 5, 6].includes(Number(summary.contractVersion))) {
      errors.push(
        entries.length > 1
          ? `${entry.label}: Incompatible usage version.`
          : "This environment reports an incompatible usage version.",
      );
      continue;
    }
    if (!Array.isArray(summary.buckets) || !Array.isArray(summary.sources)) {
      errors.push(
        entries.length > 1
          ? `${entry.label}: Incomplete usage totals.`
          : "This environment returned incomplete usage totals.",
      );
      continue;
    }
    for (const rawReq of Array.isArray(summary.accessRequests) ? summary.accessRequests : []) {
      const req = fields(rawReq);
      const instanceId = text(req.instanceId);
      const driver = text(req.driver);
      const provider = text(req.provider) || (driver === "claudeAgent" ? "claude" : driver);
      if (!instanceId || !driver) continue;
      const paths = Array.isArray(req.paths) ? req.paths.map(text).filter(Boolean) : [];
      accessRequests.push({
        key: `${entry.environmentId}:${instanceId}`,
        environmentId: entry.environmentId,
        environmentLabel: entry.label,
        instanceId,
        driver,
        provider,
        providerLabel: usageProviderLabel(provider),
        detail: paths.length > 0 ? paths.join(", ") : "Reads local usage transcripts",
      });
    }
    const parsedSources = summary.sources.map((rawSource) => {
      const src = fields(rawSource);
      return {
        raw: src,
        fingerprint: parseFingerprint(src.fingerprint),
        status: text(src.status),
        distinctSessions: optionalNonnegative(src.distinctSessions),
        malformedRecords: optionalNonnegative(src.malformedRecords),
        message: text(src.message),
      };
    });
    validEnvs.push({
      environmentId: entry.environmentId,
      label: entry.label,
      readAt: Date.parse(text(summary.readAt)) || 0,
      buckets: summary.buckets.map(fields),
      sources: parsedSources,
    });
  }

  if (validEnvs.length === 0) {
    return emptyMergedUsage(errors.join("\n"));
  }

  const allFingerprints = validEnvs.flatMap((env) => env.sources.map((s) => s.fingerprint));
  const sourceKey = makeSourceIdentity(allFingerprints);
  const ordered = [...validEnvs].sort(
    (a, b) => b.readAt - a.readAt || a.environmentId.localeCompare(b.environmentId),
  );
  const ownerByFingerprint = new Map<string, { envId: string; source: (typeof validEnvs)[number]["sources"][number] }>();
  const duplicates: string[] = [];

  for (const status of ["ok", "partial", "failed"] as const) {
    for (const env of ordered) {
      for (const source of env.sources) {
        if (source.status !== status) continue;
        const hasIdentity = Boolean(source.fingerprint.hostId || source.fingerprint.resolvedHomePath);
        const key = hasIdentity
          ? sourceKey(source.fingerprint)
          : `${env.environmentId}:${source.fingerprint.provider}:${Math.random()}`;
        if (hasIdentity && ownerByFingerprint.has(key)) {
          duplicates.push(`${env.label}: ${source.fingerprint.resolvedHomePath || source.fingerprint.provider}`);
          continue;
        }
        ownerByFingerprint.set(key, { envId: env.environmentId, source });
      }
    }
  }

  const ownedBuckets: Record<string, unknown>[] = [];
  let costUsd = 0;
  let cacheSavingsUsd = 0;
  let uncachedInputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let records = 0;
  let unpricedRecords = 0;
  let sessions = 0;
  const categoryCost = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  const speedCost = { fast: 0, ultrafast: 0, premium: 0 };
  const providerTotals = new Map<string, { costUsd: number; tokens: number; sessions: number; records: number }>();
  const modelTotals = new Map<
    string,
    { provider: string; model: string; costUsd: number; tokens: number; records: number; unpricedRecords: number }
  >();
  const messages = new Set<string>();
  let malformedTotal = 0;

  for (const env of ordered) {
    const ownedProviders = new Set<string>();
    const listedProviders = new Set<string>();
    const ownedPaths = new Set<string>();
    for (const source of env.sources) {
      if ((source.status === "partial" || source.status === "failed") && source.message) {
        messages.add(source.message);
      }
      if (source.status === "missing") continue;
      if (source.fingerprint.provider) listedProviders.add(source.fingerprint.provider);
      const hasIdentity = Boolean(source.fingerprint.hostId || source.fingerprint.resolvedHomePath);
      const key = hasIdentity ? sourceKey(source.fingerprint) : "";
      const isOwner = !hasIdentity || ownerByFingerprint.get(key)?.source === source;
      if (!isOwner) continue;
      if (source.malformedRecords > 0) malformedTotal += source.malformedRecords;
      const prov = source.fingerprint.provider;
      if (prov) {
        ownedProviders.add(prov);
        if (source.fingerprint.resolvedHomePath) ownedPaths.add(`${prov}\0${source.fingerprint.resolvedHomePath}`);
      }
      sessions += source.distinctSessions;
      if (prov && source.distinctSessions > 0) {
        const current = providerTotals.get(prov) ?? { costUsd: 0, tokens: 0, sessions: 0, records: 0 };
        current.sessions += source.distinctSessions;
        providerTotals.set(prov, current);
      }
    }

    const hasSourceList = env.sources.length > 0;
    for (const bucket of env.buckets) {
      const provider = text(bucket.provider);
      const sourcePath = text(bucket.sourcePath);
      if (hasSourceList) {
        if (sourcePath && !ownedPaths.has(`${provider}\0${sourcePath}`)) continue;
        if (!sourcePath && listedProviders.has(provider) && !ownedProviders.has(provider)) continue;
      }
      ownedBuckets.push(bucket);
      const totals = fields(bucket.totals);
      const uIn = optionalNonnegative(totals.uncachedInputTokens);
      const cIn = optionalNonnegative(totals.cachedInputTokens);
      const cCr = optionalNonnegative(totals.cacheCreationTokens);
      const out = optionalNonnegative(totals.outputTokens);
      const reas = optionalNonnegative(totals.reasoningTokens);
      const bTokens = uIn + cIn + cCr + out;
      const bCost = optionalNonnegative(bucket.costUsd);
      const bRecords = optionalNonnegative(bucket.records);
      const bUnpriced = optionalNonnegative(bucket.unpricedRecords);

      costUsd += bCost;
      cacheSavingsUsd += optionalNonnegative(bucket.cacheSavingsUsd);
      uncachedInputTokens += uIn;
      cachedInputTokens += cIn;
      cacheCreationTokens += cCr;
      outputTokens += out;
      reasoningTokens += reas;
      records += bRecords;
      unpricedRecords += bUnpriced;

      const cat = fields(bucket.categoryCostUsd);
      categoryCost.input += optionalNonnegative(cat.input);
      categoryCost.cacheRead += optionalNonnegative(cat.cacheRead);
      categoryCost.cacheWrite += optionalNonnegative(cat.cacheWrite);
      categoryCost.output += optionalNonnegative(cat.output);

      speedCost.fast += optionalNonnegative(bucket.fastCostUsd);
      speedCost.ultrafast += optionalNonnegative(bucket.ultrafastCostUsd);
      speedCost.premium += optionalNonnegative(bucket.speedPremiumUsd);

      if (provider) {
        const pEntry = providerTotals.get(provider) ?? { costUsd: 0, tokens: 0, sessions: 0, records: 0 };
        pEntry.costUsd += bCost;
        pEntry.tokens += bTokens;
        pEntry.records += bRecords;
        providerTotals.set(provider, pEntry);
      }

      const modelName = text(bucket.model);
      if (provider && modelName) {
        const mKey = `${provider} ${modelName}`;
        const mEntry = modelTotals.get(mKey) ?? {
          provider,
          model: modelName,
          costUsd: 0,
          tokens: 0,
          records: 0,
          unpricedRecords: 0,
        };
        mEntry.costUsd += bCost;
        mEntry.tokens += bTokens;
        mEntry.records += bRecords;
        mEntry.unpricedRecords += bUnpriced;
        modelTotals.set(mKey, mEntry);
      }
    }
  }

  if (malformedTotal > 0) {
    messages.add(`${malformedTotal} malformed usage record(s) were skipped; usage may be incomplete.`);
  }
  for (const err of errors) messages.add(err);

  const totalTokens = uncachedInputTokens + cachedInputTokens + cacheCreationTokens + outputTokens;
  const priced = records === 0 || records > unpricedRecords;
  const chartBase = usageChart(ownedBuckets, window, true);
  const activePeriods = chartBase.periods.filter((p) => p.segments.some((s) => s.tokens > 0)).length;
  const periodAverage = activePeriods === 0 ? 0 : totalTokens / activePeriods;
  const observedInput = uncachedInputTokens + cachedInputTokens;
  const cachedShare = observedInput === 0 ? 0 : cachedInputTokens / observedInput;
  const unpricedShare = records === 0 ? 0 : unpricedRecords / records;

  const providerList = [...providerTotals.entries()].filter(([, t]) => t.tokens > 0 || t.costUsd > 0 || t.sessions > 0);
  const providersByCost = [...providerList]
    .sort((a, b) => b[1].costUsd - a[1].costUsd || b[1].tokens - a[1].tokens)
    .map(([id, t]) => {
      const share = costUsd === 0 ? 0 : t.costUsd / costUsd;
      return {
        id,
        label: usageProviderLabel(id),
        value: formatUsd(t.costUsd),
        detail: `${formatSharePercent(share)} of cost · ${formatCompactTokens(t.tokens)} ${Math.round(t.tokens) === 1 ? "token" : "tokens"}`,
        percent: Math.max(0, Math.min(100, share * 100)),
      };
    });
  const providersByTokens = [...providerList]
    .sort((a, b) => b[1].tokens - a[1].tokens || b[1].costUsd - a[1].costUsd)
    .map(([id, t]) => {
      const share = totalTokens === 0 ? 0 : t.tokens / totalTokens;
      return {
        id,
        label: usageProviderLabel(id),
        value: formatCompactTokens(t.tokens),
        detail: `${formatSharePercent(share)} of tokens · ${formatUsd(t.costUsd)}`,
        percent: Math.max(0, Math.min(100, share * 100)),
      };
    });

  const totals: MergedUsageView["totals"] = [
    {
      id: "tokens",
      label: "Processed tokens",
      value: formatCompactTokens(totalTokens),
      detail: `${formatCompactTokens(periodAverage)} per active ${window.resolution === "hour" ? "hour" : "day"}`,
    },
    {
      id: "cache-savings",
      label: "Cache savings",
      value: formatUsd(cacheSavingsUsd),
      detail: costUsd > 0 ? `${(cacheSavingsUsd / costUsd).toFixed(1)}x the raw cost` : "vs full input rates",
    },
    {
      id: "cached-input",
      label: "Cached input",
      value: formatCompactTokens(cachedInputTokens),
      detail: `${formatSharePercent(cachedShare)} of observed input`,
    },
    {
      id: "uncached-input",
      label: "Uncached input",
      value: formatCompactTokens(uncachedInputTokens),
      detail: `${formatCompactTokens(cacheCreationTokens)} ${cacheCreationTokens === 1 ? "token" : "tokens"} written to cache`,
    },
    {
      id: "output",
      label: "Output",
      value: formatCompactTokens(outputTokens),
      detail: `incl. ${formatCompactTokens(reasoningTokens)} reasoning`,
    },
    {
      id: "unpriced",
      label: "Unpriced",
      value: formatSharePercent(unpricedShare),
      detail: "of records, excluded from cost",
    },
  ];

  const unsplit = Math.max(
    0,
    costUsd - categoryCost.input - categoryCost.cacheRead - categoryCost.cacheWrite - categoryCost.output,
  );
  const rawTypeSegments = [
    { id: "input", label: "Input", raw: categoryCost.input, color: "mix-input" },
    { id: "cacheRead", label: "Cache read", raw: categoryCost.cacheRead, color: "mix-cache-read" },
    { id: "cacheWrite", label: "Cache write", raw: categoryCost.cacheWrite, color: "mix-cache-write" },
    { id: "output", label: "Output", raw: categoryCost.output, color: "mix-output" },
    { id: "other", label: "Other", raw: unsplit >= 0.005 ? unsplit : 0, color: "mix-other" },
  ].filter((seg) => seg.raw > 0);
  const typeTotal = rawTypeSegments.reduce((sum, seg) => sum + seg.raw, 0);
  const costByType = rawTypeSegments.map((seg) => ({
    id: seg.id,
    label: seg.label,
    value: formatUsd(seg.raw),
    color: seg.color,
    percent: typeTotal > 0 ? (seg.raw / typeTotal) * 100 : 0,
  }));

  const standardCost = Math.max(0, costUsd - speedCost.fast - speedCost.ultrafast);
  const hasSpeedMix = speedCost.fast + speedCost.ultrafast > 0;
  const rawSpeedSegments = hasSpeedMix
    ? [
        { id: "standard", label: "Standard", raw: standardCost, color: "mix-standard" },
        { id: "fast", label: "Fast", raw: speedCost.fast, color: "mix-fast" },
        { id: "ultrafast", label: "Ultrafast", raw: speedCost.ultrafast, color: "mix-ultrafast" },
      ].filter((seg) => seg.raw > 0)
    : [];
  const speedTotal = rawSpeedSegments.reduce((sum, seg) => sum + seg.raw, 0);
  const costBySpeed = rawSpeedSegments.map((seg) => ({
    id: seg.id,
    label: seg.label,
    value: formatUsd(seg.raw),
    color: seg.color,
    percent: speedTotal > 0 ? (seg.raw / speedTotal) * 100 : 0,
  }));

  const modelsArray = [...modelTotals.values()];
  const modelsByCost = [...modelsArray]
    .sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens)
    .slice(0, 40)
    .map((m) => {
      const unknown = m.records > 0 && m.unpricedRecords >= m.records;
      const share = costUsd === 0 ? 0 : m.costUsd / costUsd;
      return {
        key: `${m.provider}:${m.model}`,
        provider: m.provider,
        model: m.model,
        value: unknown ? "Unpriced" : formatUsd(m.costUsd),
        detail: unknown
          ? `${formatCompactTokens(m.tokens)} tokens · unpriced`
          : `${formatSharePercent(share)} of cost · ${formatCompactTokens(m.tokens)} tokens`,
      };
    });
  const modelsByTokens = [...modelsArray]
    .sort((a, b) => b.tokens - a.tokens || b.costUsd - a.costUsd)
    .slice(0, 40)
    .map((m) => {
      const unknown = m.records > 0 && m.unpricedRecords >= m.records;
      const share = totalTokens === 0 ? 0 : m.tokens / totalTokens;
      return {
        key: `${m.provider}:${m.model}`,
        provider: m.provider,
        model: m.model,
        value: formatCompactTokens(m.tokens),
        detail: unknown
          ? `${formatSharePercent(share)} of tokens · unpriced`
          : `${formatSharePercent(share)} of tokens · ${formatUsd(m.costUsd)}`,
      };
    });

  let efficiencyNote = "";
  if (costUsd > 0 && speedCost.premium > 0 && speedCost.premium / costUsd >= 0.15) {
    efficiencyNote = `Fast mode added ${formatUsd(speedCost.premium)} (${formatSharePercent(speedCost.premium / costUsd)} of spend).`;
    if (cacheSavingsUsd >= 1) {
      efficiencyNote += ` Prompt caching saved ${formatUsd(cacheSavingsUsd)}.`;
    }
  } else if (observedInput >= 100_000 && cachedShare < 0.25 && costUsd >= 1) {
    efficiencyNote = `Only ${formatSharePercent(cachedShare)} of input tokens hit prompt cache; keeping sessions warm can lower cost.`;
  } else if (cacheSavingsUsd >= 1 && costUsd > 0) {
    efficiencyNote = `Prompt caching saved ${formatUsd(cacheSavingsUsd)} (${formatSharePercent(cachedShare)} cache hit rate).`;
  }

  return {
    hasData: true,
    error: "",
    cost: priced ? formatUsd(costUsd) : "Unpriced",
    priced,
    tokens: formatCompactTokens(totalTokens),
    sessions: `Across ${formatCount(sessions)} ${sessions === 1 ? "session" : "sessions"}`,
    duplicateSourcesNote:
      duplicates.length > 0
        ? `Counted once across environments sharing a transcript directory: ${duplicates.join(", ")}`
        : "",
    sourceMessages: [...messages],
    chart: {
      ...chartBase,
      nativeSeries: nativeChart ? JSON.stringify(chartBase.periods) : "[]",
    },
    accessRequests,
    providersByCost,
    providersByTokens,
    totals,
    costByType,
    costBySpeed,
    speedPremium: hasSpeedMix && speedCost.premium > 0 ? `${formatUsd(speedCost.premium)} premium` : "",
    efficiencyNote,
    modelsByCost,
    modelsByTokens,
  };
}

export function usageWindow(days: UsageDays, now: Date, timeZone: string) {
  const calendar = new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone,
  });
  const localDay = (date: Date) => calendar.format(date);
  if (days === 1) {
    const end = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
    const start = new Date(end.getTime() - 86_400_000);
    return {
      timeZone,
      resolution: "hour" as const,
      sinceDay: localDay(start),
      untilDay: localDay(end),
      sinceTime: start.toISOString(),
      untilTime: end.toISOString(),
    };
  }
  const untilDay = localDay(now);
  const start = new Date(`${untilDay}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - days + 1);
  return {
    timeZone,
    resolution: "day" as const,
    sinceDay: start.toISOString().slice(0, 10),
    untilDay,
  };
}
