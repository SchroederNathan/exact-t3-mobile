import { describe, expect, test } from "bun:test";
import { betweenOrderKey, buildHomeProjectScopes, projectHomeList, type HomeThreadInput } from "../home-list";
import { formatSnoozeWakeLabel, INDEFINITE_SNOOZE_MS, snoozeChoices, snoozeDeadline } from "../snooze";
import { needsServerMessageSearch, scoreThreadSearch } from "../search-excerpt";
import { DirectSession } from "../connection";

function makeThread(overrides: Partial<HomeThreadInput> = {}): HomeThreadInput {
  return {
    id: "env:t1",
    serverThreadId: "t1",
    environmentId: "env",
    project: "exact-t3-mobile",
    projectId: "env:p1",
    branch: "main",
    title: "Default Thread",
    listed: true,
    settled: false,
    working: false,
    pinRank: -1,
    wakeAt: 0,
    status: "",
    activityAt: 1000,
    returnAt: 1000,
    sendAt: 1000,
    settledAt: 1000,
    activeOrderKey: "",
    searchTerms: [],
    searchReferences: [],
    ...overrides,
  };
}

describe("PR 4 home list sorting, search, filters, snooze, and row status parity", () => {
  test("sorts Active by returnAt/activeOrderKey, Working by sendAt, Settled by settledAt + code-unit id with pagination", () => {
    const settled = Array.from({ length: 14 }, (_, i) =>
      makeThread({
        id: `env:s-${String(i).padStart(2, "0")}`,
        serverThreadId: `s-${String(i).padStart(2, "0")}`,
        settled: true,
        settledAt: 5000 - i * 10,
      }),
    );
    const result = projectHomeList({
      environments: [
        { id: "env-b", label: "Beta", enabled: true },
        { id: "env", label: "Alpha", enabled: true },
        { id: "env-off", label: "Disabled", enabled: false },
      ],
      projects: [
        { id: "env:p1", title: "exact-t3-mobile", environmentId: "env", workspaceRoot: "/a", isScratch: false, pinned: false, updatedAt: 500, repositoryKey: "repo-1" },
        { id: "env-b:p2", title: "exact-t3-mobile", environmentId: "env-b", workspaceRoot: "/b", isScratch: false, pinned: false, updatedAt: 600, repositoryKey: "repo-1" },
      ],
      threads: [
        makeThread({ id: "env:w-old", serverThreadId: "w-old", working: true, sendAt: 2000, activityAt: 9000, status: "Working" }),
        makeThread({ id: "env:w-new", serverThreadId: "w-new", working: true, sendAt: 8000, activityAt: 3000, status: "Working" }),
        makeThread({ id: "env:a-returned", serverThreadId: "a-returned", returnAt: 9500, activityAt: 1000 }),
        makeThread({ id: "env:a-older", serverThreadId: "a-older", returnAt: 5000, activityAt: 5000 }),
        makeThread({ id: "env:p-top", serverThreadId: "p-top", pinRank: 0, returnAt: 100 }),
        ...settled,
      ],
      drafts: [],
      hits: [],
      selectedEnvironment: "",
      selectedProject: "",
      query: "",
      showWorking: true,
      showSettled: true,
      showSnoozed: true,
      workingShelfEnabled: true,
      settledLimit: 10,
      selectedId: "",
      now: 10000,
    });
    expect(result.filterEnvironments.map((e) => e.label)).toEqual(["Alpha", "Beta"]);
    expect(result.projectScopes).toHaveLength(1);
    expect(result.activeIds).toEqual(["env:p-top", "env:a-returned", "env:a-older"]);
    expect(result.workingIds).toEqual(["env:w-new", "env:w-old"]);
    expect(result.settledIds).toHaveLength(10);
    expect(result.hiddenSettledCount).toBe(4);
    expect(result.hasLiveTimer).toBe(true);
  });

  test("filters unsent drafts by environment, grouped project scope, and search query; preserves repo scope across env switch", () => {
    const result = projectHomeList({
      environments: [
        { id: "env-a", label: "Mac A", enabled: true },
        { id: "env-b", label: "Mac B", enabled: true },
      ],
      projects: [
        { id: "env-a:p1", title: "MyRepo", environmentId: "env-a", workspaceRoot: "/a", isScratch: false, pinned: false, updatedAt: 100, repositoryKey: "gh:me/myrepo" },
        { id: "env-b:p2", title: "MyRepo", environmentId: "env-b", workspaceRoot: "/b", isScratch: false, pinned: false, updatedAt: 200, repositoryKey: "gh:me/myrepo" },
      ],
      threads: [],
      drafts: [
        { key: "d1", kind: "draft", title: "Fix login", threadId: "", environmentId: "env-b", projectId: "env-b:p2", branch: "main", environmentLabel: "Mac B", machineSymbol: "macmini", faviconUrl: "", monogram: "MR", monogramColor: "#2b7fff" },
        { key: "d2", kind: "draft", title: "Other env", threadId: "", environmentId: "env-a", projectId: "env-a:p1", branch: "main", environmentLabel: "Mac A", machineSymbol: "macmini", faviconUrl: "", monogram: "MR", monogramColor: "#2b7fff" },
      ],
      hits: [],
      selectedEnvironment: "env-b",
      selectedProject: "env-a:p1",
      query: "login",
      showWorking: true,
      showSettled: false,
      showSnoozed: false,
      workingShelfEnabled: true,
      settledLimit: 10,
      selectedId: "",
      now: 10000,
    });
    expect(result.resolvedProject).toBe("repo:gh:me/myrepo");
    expect(result.selectedProjectLabel).toBe("MyRepo");
    expect(result.filteredDraftKeys).toEqual(["d1"]);
  });

  test("flattens search shelves, ranks fuzzy matches above content-only hits, and gates 2-char ASCII server search", () => {
    expect(needsServerMessageSearch("hi")).toBe(false);
    expect(needsServerMessageSearch("abc")).toBe(true);
    expect(needsServerMessageSearch("日本語")).toBe(true);
    const result = projectHomeList({
      environments: [{ id: "env", label: "Mac", enabled: true }],
      projects: [],
      threads: [
        makeThread({ id: "env:title-hit", serverThreadId: "title-hit", title: "SwiftUI Sheet Fix", settled: true }),
        makeThread({ id: "env:content-hit", serverThreadId: "content-hit", title: "Unrelated Thread" }),
      ],
      drafts: [],
      hits: [
        { id: "env:title-hit", snippet: "SwiftUI mention", source: "assistant", messageId: "m1" },
        { id: "env:content-hit", snippet: "found SwiftUI in body", source: "user", messageId: "m2" },
      ],
      selectedEnvironment: "",
      selectedProject: "",
      query: "swiftui",
      showWorking: false,
      showSettled: false,
      showSnoozed: false,
      workingShelfEnabled: true,
      settledLimit: 10,
      selectedId: "",
      now: 10000,
    });
    expect(result.searching).toBe(true);
    expect(result.searchRows).toEqual([
      { id: "env:title-hit", contentOnly: false, messageId: "" },
      { id: "env:content-hit", contentOnly: true, messageId: "m2" },
    ]);
    expect(scoreThreadSearch({ title: "Fix søk", project: "App", searchReferences: [], searchTerms: [], activityAt: 0 }, "sok", 0)).toBeGreaterThan(0);
  });

  test("snooze supports Indefinitely preset, infinity wake label, and clock-minute boundaries", () => {
    const now = Date.UTC(2026, 10, 11, 10, 0, 0);
    const choices = snoozeChoices(undefined, now, { includeIndefinite: true });
    const indefinite = choices.at(-1)!;
    expect(indefinite.id).toBe("indefinite");
    expect(indefinite.label).toBe("Indefinitely");
    expect(snoozeDeadline(indefinite, now)).toBe(INDEFINITE_SNOOZE_MS);
    expect(formatSnoozeWakeLabel(INDEFINITE_SNOOZE_MS, now)).toBe("∞");
    expect(formatSnoozeWakeLabel(Date.UTC(2026, 10, 11, 10, 59, 59), now)).toBe("59m");
  });

  test("DirectSession maps PR badges, lucide symbols, Failed-on-visit clearing, interrupted non-Done, and betweenOrderKey", () => {
    const sent: string[] = [];
    const session = new DirectSession({ id: "env", label: "Mac", url: "http://127.0.0.1:3773", enabled: true, status: "Connected", machineSymbol: "macmini" });
    session.open({ readyState: 1, bufferedAmount: 0, send: (d) => sent.push(String(d)), close() {} });
    session.receive(JSON.stringify({
      _tag: "Chunk",
      requestId: "1",
      values: [{
        kind: "snapshot",
        snapshot: {
          projects: [{ id: "p-scratch", title: "No project", workspaceRoot: "/scratch", projectIcon: { kind: "lucide", name: "message-square-dashed", color: "gray" } }],
          threads: [
            {
              id: "t-pr",
              projectId: "p-scratch",
              title: "With PR",
              status: "completed",
              latestRunId: "r1",
              latestRunStatus: "interrupted",
              latestRunCompletedAt: "2026-11-11T10:05:00Z",
              lastVisitedAt: "2026-11-11T10:00:00Z",
              pullRequests: [{ number: 193, state: "open", url: "https://github.com/a/b/pull/193" }],
            },
            {
              id: "t-failed-visited",
              projectId: "p-scratch",
              title: "Visited Failure",
              status: "failed",
              latestRunId: "r2",
              latestRunCompletedAt: "2026-11-11T10:00:00Z",
              lastVisitedAt: "2026-11-11T10:05:00Z",
            },
          ],
          archivedThreads: [],
        },
      }],
    }));
    const rows = session.threads(Date.parse("2026-11-11T10:10:00Z"));
    const withPr = rows.find((r) => r.serverThreadId === "t-pr")!;
    const failedVisited = rows.find((r) => r.serverThreadId === "t-failed-visited")!;
    expect(withPr.projectIconKind).toBe("symbol");
    expect(withPr.projectIcon).toBe("symbol:sf/text.bubble");
    expect(withPr.prBadgeNumber).toBe(193);
    expect(withPr.prBadgeState).toBe("open");
    expect(withPr.status).toBe("");
    expect(failedVisited.status).toBe("");
    const mid = betweenOrderKey("g", "m");
    expect(mid > "g" && mid < "m").toBe(true);
  });

  test("betweenOrderKey preserves strict lexicographic order across boundaries and base62 keys, and orderKeyFor separates pinned vs active keys", () => {
    const cases: Array<[string | null, string | null]> = [
      [null, null],
      [null, "b"],
      [null, "a"],
      ["a", "b"],
      ["ab", "ac"],
      ["m", "ma"],
      ["a0", "a1"],
      ["A", "a"],
      ["z", null],
    ];
    for (const [low, high] of cases) {
      const key = betweenOrderKey(low, high);
      if (low) expect(key > low).toBe(true);
      if (high) expect(key < high).toBe(true);
    }

    const session = new DirectSession({ id: "env", label: "Mac", url: "http://127.0.0.1:3773", enabled: true, status: "Connected", machineSymbol: "macmini" });
    session.open({ readyState: 1, bufferedAmount: 0, send() {}, close() {} });
    session.receive(JSON.stringify({
      _tag: "Chunk",
      requestId: "1",
      values: [{
        kind: "snapshot",
        snapshot: {
          projects: [{ id: "p1", title: "App", workspaceRoot: "/app" }],
          threads: [
            { id: "t1", projectId: "p1", title: "Pinned", pinnedAt: "2026-11-11T10:00:00Z", pinOrderKey: "g", activeOrderKey: "z", updatedAt: "2026-11-11T10:00:00Z", createdAt: "2026-11-11T10:00:00Z" },
          ],
        },
      }],
    }));
    expect(session.orderKeyFor("t1", "pinned")).toBe("g");
    expect(session.orderKeyFor("t1", "active")).toBe("z");
  });

  test("projectGrouping groups by repository, repository_path, or separate checkouts", () => {
    const envs = [
      { id: "mac", label: "Mac", enabled: true },
      { id: "linux", label: "Linux", enabled: true },
    ];
    const projects = [
      { id: "mac:p1", title: "App", environmentId: "mac", workspaceRoot: "/code/app", isScratch: false, pinned: false, updatedAt: 200, repositoryKey: "gh/org/app" },
      { id: "linux:p1", title: "App", environmentId: "linux", workspaceRoot: "/code/app", isScratch: false, pinned: false, updatedAt: 150, repositoryKey: "gh/org/app" },
      { id: "mac:p2", title: "App", environmentId: "mac", workspaceRoot: "/worktrees/app-v2", isScratch: false, pinned: false, updatedAt: 100, repositoryKey: "gh/org/app" },
    ];
    const byRepo = buildHomeProjectScopes(projects, [], "", "repository", envs);
    expect(byRepo).toHaveLength(1);
    expect(byRepo[0]!.projectIds).toEqual(["mac:p1", "linux:p1", "mac:p2"]);

    const byRepoPath = buildHomeProjectScopes(projects, [], "", "repository_path", envs);
    expect(byRepoPath).toHaveLength(2);
    expect(byRepoPath[0]!.projectIds).toEqual(["mac:p1", "linux:p1"]);
    expect(byRepoPath[1]!.projectIds).toEqual(["mac:p2"]);

    const separate = buildHomeProjectScopes(projects, [], "", "separate", envs);
    expect(separate).toHaveLength(3);
    expect(separate.map((s) => s.title)).toEqual(["App · Mac", "App · Linux", "App · Mac"]);
  });
});
