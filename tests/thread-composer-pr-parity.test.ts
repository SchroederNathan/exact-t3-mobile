import { describe, expect, test } from "bun:test";
import { pullListPredicate, pullSearch } from "../pull-search";
import { pullRow } from "../pull-row";
import { pullDiffRows } from "../pull-diff-view";
import { removeComposerContextOnce } from "../composer-context";

describe("PR 6 Thread, Composer, Tools, Terminal, Git, and PR parity", () => {
  test("pullListPredicate enforces review:* and checks:* on PRs with missing fields and combines labels", () => {
    const page = { providers: [{ host: "github.com", searchesOnHost: false }], viewers: {} };
    const noChecksPr = {
      host: "github.com",
      state: "open",
      isDraft: false,
      reviewDecision: null,
      checksState: null,
      labels: [{ name: "bug" }, { name: "ui" }],
      author: { login: "alice" },
      repository: "org/repo",
      number: 1,
      title: "Fix bug",
    };
    const approvedPr = {
      ...noChecksPr,
      number: 2,
      reviewDecision: "approved",
      checksState: "passing",
    };

    const reviewApproved = pullListPredicate(page, "open", "all", "review:approved");
    expect(reviewApproved(noChecksPr)).toBe(false);
    expect(reviewApproved(approvedPr)).toBe(true);

    const reviewNone = pullListPredicate(page, "open", "all", "review:none");
    expect(reviewNone(noChecksPr)).toBe(true);
    expect(reviewNone(approvedPr)).toBe(false);

    const checksPassing = pullListPredicate(page, "open", "all", "checks:passing");
    expect(checksPassing(noChecksPr)).toBe(false);
    expect(checksPassing(approvedPr)).toBe(true);

    // Typed label: qualifier overrides chip label selection as expected by pull-search
    const override = pullSearch("label:ui", ["bug"]);
    expect(override.filters?.labels).toEqual([["ui"]]);
  });

  test("pullRow extracts avatarUrl with GitHub fallback and formats additions/deletions", () => {
    const withAvatar = pullRow({
      provider: "github",
      host: "github.com",
      number: 193,
      title: "Add widgets",
      state: "open",
      author: { login: "octocat", avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4" },
      additions: 4189,
      deletions: 733,
      updatedAt: "2026-12-01T10:00:00Z",
    });
    expect(withAvatar.avatarUrl).toBe("https://avatars.githubusercontent.com/u/1?v=4");
    expect(withAvatar.addedText).toBe("+4,189");
    expect(withAvatar.deletedText).toBe("−733");

    const fallbackGithub = pullRow({
      provider: "github",
      host: "github.com",
      number: 7,
      title: "Parity",
      state: "open",
      author: { login: "SchroederNathan", avatarUrl: null },
      additions: 569,
      deletions: 21,
      updatedAt: "2026-12-01T10:00:00Z",
    });
    expect(fallbackGithub.avatarUrl).toBe("https://github.com/SchroederNathan.png?size=64");
    expect(fallbackGithub.addedText).toBe("+569");
    expect(fallbackGithub.deletedText).toBe("−21");
  });

  test("pullDiffRows attaches syntax-highlighted CodeRun tokens to diff lines", () => {
    const rows = pullDiffRows(
      [
        {
          path: "src/index.ts",
          name: "index.ts",
          directory: "src",
          testFile: false,
          additions: 1,
          deletions: 0,
          omitted: false,
          rows: [
            { id: "1", kind: "addition", text: 'export const count = 42;', oldLine: "", newLine: "1" },
          ],
        },
      ],
      [],
    );
    expect(rows).toHaveLength(2);
    expect(rows[1]?.runs.length).toBeGreaterThan(1);
    expect(rows[1]?.runs.some((r) => r.kind === 0)).toBe(true);
    expect(rows[1]?.runs.some((r) => r.kind === 4 || r.kind === 5)).toBe(true);
  });

  test("removeComposerContextOnce removes only the first occurrence and prunes orphaned context JSON", () => {
    const chip = "[Thread A](t3-context://v1/thread/ctx-1)";
    const ctx = JSON.stringify({
      version: 1,
      records: [
        { contextId: "ctx-1", kind: "thread", label: "Thread A" },
        { contextId: "ctx-2", kind: "thread", label: "Orphan" },
      ],
    });
    const duplicate = removeComposerContextOnce(`See ${chip} and ${chip}`, chip, ctx);
    expect(duplicate.text).toBe(`See  and ${chip}`);
    expect(JSON.parse(duplicate.context).records).toHaveLength(1);

    const single = removeComposerContextOnce(`See ${chip}`, chip, ctx);
    expect(single.text).toBe("See ");
    expect(single.context).toBe("");
  });
});
