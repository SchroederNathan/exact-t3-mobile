import { describe, expect, test } from "bun:test";
import {
  formatCompactTokens,
  formatSharePercent,
  formatUsd,
  mergeEnvironmentUsage,
  usageChart,
  usageWindow,
} from "../usage";
import { limitReports, poolLimitReports } from "../limit-pools";

describe("PR 5 Settings, Usage, and Archive parity", () => {
  test("usageChart allows 90+ day windows and skips valid out-of-window buckets without wiping chart", () => {
    const window = usageWindow(90, new Date("2026-12-01T12:00:00Z"), "UTC");
    const chart = usageChart(
      [
        {
          day: "2026-09-02", // valid ISO day outside 90d window (starts 2026-09-03)
          provider: "claude",
          costUsd: 5,
          records: 1,
          unpricedRecords: 0,
          totals: { uncachedInputTokens: 100, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0 },
        },
        {
          day: "2026-12-01",
          provider: "antigravity",
          costUsd: 37.38,
          records: 10,
          unpricedRecords: 0,
          totals: { uncachedInputTokens: 1_000_000, cachedInputTokens: 99_000_000, cacheCreationTokens: 0, outputTokens: 1_000_000, reasoningTokens: 250_000 },
        },
      ],
      window,
    );
    expect(chart.periods).toHaveLength(90);
    expect(chart.notice).toBe("");
    expect(chart.hasActivity).toBe(true);
    expect(chart.periods.at(-1)?.segments[0]).toMatchObject({ provider: "antigravity", cost: 37.38 });
  });

  test("compact token, currency, and percentage formatting match Expo", () => {
    expect(formatCompactTokens(999)).toBe("999");
    expect(formatCompactTokens(999_999)).toBe("1M");
    expect(formatCompactTokens(101_000_000)).toBe("101M");
    expect(formatCompactTokens(142_839_012)).toBe("143M");
    expect(formatCompactTokens(14_280_000)).toBe("14.3M");
    expect(formatUsd(1234.56)).toBe("$1,234.56");
    expect(formatSharePercent(0.972)).toBe("97.2%");
    expect(formatSharePercent(0.0002)).toBe("<0.1%");
    expect(formatSharePercent(0.9998)).toBe(">99.9%");
  });

  test("mergeEnvironmentUsage deduplicates shared directories, merges providers/totals/costMix/models, and collects accessRequests", () => {
    const window = usageWindow(30, new Date("2026-12-01T12:00:00Z"), "UTC");
    const sharedSource = {
      fingerprint: {
        hostId: "host-1",
        provider: "claude",
        resolvedHomePath: "/Users/dev/.claude",
        volumeId: "dev:1",
        physicalSourceId: "phys-claude",
      },
      status: "ok",
      scannedFiles: 4,
      skippedFiles: 0,
      malformedRecords: 0,
      distinctSessions: 3,
      message: null,
    };
    const agSource = {
      fingerprint: {
        hostId: "host-2",
        provider: "antigravity",
        resolvedHomePath: "/Users/dev/.antigravity",
        volumeId: "dev:2",
      },
      status: "ok",
      scannedFiles: 8,
      skippedFiles: 0,
      malformedRecords: 0,
      distinctSessions: 5,
      message: null,
    };
    const claudeBucket = {
      day: "2026-12-01",
      provider: "claude",
      model: "claude-opus-4",
      sourcePath: "/Users/dev/.claude",
      totals: { uncachedInputTokens: 100_000, cachedInputTokens: 900_000, cacheCreationTokens: 50_000, outputTokens: 20_000, reasoningTokens: 5_000 },
      costUsd: 1.5,
      cacheSavingsUsd: 3.0,
      categoryCostUsd: { input: 0.4, cacheRead: 0.3, cacheWrite: 0.2, output: 0.6 },
      costSource: "modelPriced",
      records: 4,
      unpricedRecords: 0,
      sessions: 3,
    };
    const agBucket = {
      day: "2026-12-01",
      provider: "antigravity",
      model: "gemini-3-pro",
      sourcePath: "/Users/dev/.antigravity",
      totals: { uncachedInputTokens: 1_000_000, cachedInputTokens: 99_000_000, cacheCreationTokens: 0, outputTokens: 1_000_000, reasoningTokens: 200_000 },
      costUsd: 37.38,
      cacheSavingsUsd: 120.0,
      categoryCostUsd: { input: 10.0, cacheRead: 12.0, cacheWrite: 0, output: 15.38 },
      fastCostUsd: 5.0,
      speedPremiumUsd: 2.0,
      costSource: "modelPriced",
      records: 10,
      unpricedRecords: 0,
      sessions: 5,
    };
    const merged = mergeEnvironmentUsage(
      [
        {
          environmentId: "env-a",
          label: "Mac Mini",
          summary: {
            contractVersion: 6,
            readAt: "2026-12-01T12:00:00Z",
            buckets: [claudeBucket],
            sources: [sharedSource],
            accessRequests: [
              { instanceId: "codex-1", driver: "codex", provider: "codex", paths: ["~/.codex"] },
            ],
          },
        },
        {
          environmentId: "env-b",
          label: "Mac Mini Mirror",
          summary: {
            contractVersion: 6,
            readAt: "2026-12-01T11:55:00Z",
            buckets: [claudeBucket, agBucket],
            sources: [sharedSource, agSource],
          },
        },
      ],
      window,
    );
    expect(merged.hasData).toBe(true);
    expect(merged.cost).toBe("$38.88");
    expect(merged.sessions).toBe("Across 8 sessions");
    expect(merged.duplicateSourcesNote).toContain("Mac Mini Mirror");
    expect(merged.providersByCost.map((p) => p.id)).toEqual(["antigravity", "claude"]);
    expect(merged.totals).toHaveLength(6);
    expect(merged.costByType.length).toBeGreaterThanOrEqual(4);
    expect(merged.costBySpeed.length).toBeGreaterThanOrEqual(2);
    expect(merged.speedPremium).toBe("$2.00 premium");
    expect(merged.modelsByCost.map((m) => m.model)).toEqual(["gemini-3-pro", "claude-opus-4"]);
    expect(merged.accessRequests).toHaveLength(1);
    expect(merged.accessRequests[0]).toMatchObject({ environmentId: "env-a", instanceId: "codex-1" });
  });

  test("poolLimitReports uses Claude label, plan capacity weights, pace badges, and refill summaries", () => {
    const now = Date.parse("2026-12-01T12:00:00Z");
    const reports = limitReports(
      "env-1",
      "Mac Mini",
      [
        {
          instanceId: "claude-pro",
          driver: "claudeAgent",
          displayName: "Claude Pro",
          enabled: true,
          installed: true,
          auth: { email: "a@example.test", plan: "Pro" },
          usageLimits: {
            checkedAt: "2026-12-01T12:00:00Z",
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "Session",
                usedPercent: 100,
                resetsAt: "2026-12-01T14:00:00Z", // 2h left of 5h -> 60% elapsed
                windowDurationMins: 300,
              },
            ],
          },
        },
        {
          instanceId: "claude-max",
          driver: "claudeAgent",
          displayName: "Claude Max",
          enabled: true,
          installed: true,
          auth: { email: "b@example.test", plan: "Max" },
          usageLimits: {
            checkedAt: "2026-12-01T12:00:00Z",
            resetCredits: { availableCount: 2 },
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "Session",
                usedPercent: 0,
                resetsAt: "2026-12-01T14:00:00Z", // 2h left of 5h -> 60% elapsed
                windowDurationMins: 300,
              },
            ],
          },
        },
      ],
      [],
    );
    const pooled = poolLimitReports(reports, now);
    expect(pooled).toHaveLength(1);
    expect(pooled[0]!.provider).toBe("Claude");
    // Pro (weight 1, 100% used) + Max (weight 5, 0% used) => 100/6 = 16.67% used => 83% remaining!
    const session = pooled[0]!.windows[0]!;
    expect(session.remaining).toBe(83);
    expect(session.paceStatus).toBe("under");
    expect(session.paceLabel).toBe("Under pace");
    expect(session.pacePercent).toBe(40);
    expect(session.nextRefillLabel).toBe("+17% in 2h");
    expect(session.columns[0]?.name).toBe("Claude Max");
    expect(session.columns[0]?.credits).toBe(2);
    expect(session.columns[0]?.resetCompact).toBe("2h");
    expect(session.columns[1]?.name).toBe("Claude Pro");
    expect(JSON.stringify(pooled)).not.toContain("@example.test");
  });
});
