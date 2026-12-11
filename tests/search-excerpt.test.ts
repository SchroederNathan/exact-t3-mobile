import { expect, test } from "bun:test";
import { excerptRuns, needsServerMessageSearch, scoreThreadSearch } from "../search-excerpt";

test("matching emphasis preserves original text, accents and emoji", () => {
  const text = "🌿 Café or CAFE\u0301?";
  const runs = excerptRuns(text, "“cafe”");
  expect(runs.map(run => run.text).join("")).toBe(text);
  expect(runs.filter(run => run.highlighted).map(run => run.text)).toEqual(["Café", "CAFE\u0301"]);
});

test("overlapping words merge and punctuation matches literally", () => {
  const matches = excerptRuns("Reopened (.NET) [x]", "open opened .net [x]");
  expect(matches.filter(run => run.highlighted).map(run => run.text)).toEqual(["opened", ".NET", "[x]"]);
  expect(excerptRuns("Anything", " ")).toEqual([{ start: 0, text: "Anything", highlighted: false }]);
});

test("multi-character folds and non-Latin word boundaries highlight and score accurately", () => {
  const eszett = excerptRuns("Hauptstraße 10", "as");
  expect(eszett.map(run => run.text).join("")).toBe("Hauptstraße 10");
  expect(eszett.filter(run => run.highlighted).map(run => run.text)).toEqual(["aß"]);

  const ligature = excerptRuns("a\uFB03x test", "ff");
  expect(ligature.filter(run => run.highlighted).map(run => run.text)).toEqual(["\uFB03"]);

  expect(needsServerMessageSearch("日本")).toBe(true);
  expect(needsServerMessageSearch('"a b"')).toBe(true);
  expect(needsServerMessageSearch("ab")).toBe(false);

  const score = scoreThreadSearch(
    { title: "日本語テスト 検索", project: "app", searchReferences: [], searchTerms: [], activityAt: 0 },
    "検索",
    0,
  );
  expect(score).toBeGreaterThan(200);

  expect(
    scoreThreadSearch(
      { title: "Fix login", project: "ui", searchReferences: ["fixture/ui#72", "#72"], searchTerms: [], activityAt: 0 },
      "#72",
      0,
    ),
  ).toBe(1000);
  expect(
    scoreThreadSearch(
      { title: "Fix login", project: "ui", searchReferences: ["fixture/ui#72", "#72"], searchTerms: [], activityAt: 0 },
      "#7",
      0,
    ),
  ).toBe(0);
});
