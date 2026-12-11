export type ExcerptRun = { start: number; text: string; highlighted: boolean };

const STROKE_FOLDS: Record<string, string> = {
  ø: "o",
  ð: "d",
  đ: "d",
  ł: "l",
  ß: "ss",
  æ: "ae",
  œ: "oe",
  þ: "th",
};

const fold = (value: string) =>
  value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[øðđłßæœþ]/g, (ch) => STROKE_FOLDS[ch] ?? ch);

const CJK_OR_NON_LATIN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export function parseSearchTokens(query: string): { phrases: string[]; words: string[] } {
  const trimmed = query.trim();
  if (!trimmed) return { phrases: [], words: [] };
  const phrases: string[] = [];
  const rest = trimmed.replace(/"([^"]+)"/g, (_, inner: string) => {
    const folded = fold(inner).trim();
    if (folded) phrases.push(folded);
    return " ";
  });
  const words = fold(rest)
    .replace(/^['`“”]+|['`“”]+$/g, "")
    .split(/\s+/)
    .map((token) => token.replace(/^["'`“”]+|["'`“”]+$/g, ""))
    .filter(Boolean);
  return { phrases, words };
}

export function needsServerMessageSearch(query: string): boolean {
  const { phrases, words } = parseSearchTokens(query);
  const all = [...phrases, ...words];
  return all.some((token) => token.length >= 3 || (token.length >= 2 && CJK_OR_NON_LATIN.test(token)));
}

function editDistanceAtMostOne(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a === b) return true;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else {
      i++;
      j++;
    }
  }
  return true;
}

function scoreField(rawText: string, tokens: readonly string[], phrases: readonly string[], weight: number): number {
  const folded = fold(rawText);
  if (!folded) return 0;
  for (const phrase of phrases) {
    if (!folded.includes(phrase)) return 0;
  }
  const words = folded.split(/[^\p{L}\p{N}#/_-]+/u).filter(Boolean);
  let total = phrases.length * weight * 1.4;
  for (const token of tokens) {
    if (folded === token) {
      total += weight * 3.0;
    } else if (folded.startsWith(token)) {
      total += weight * 2.2;
    } else if (words.some((word) => word === token)) {
      total += weight * 2.0;
    } else if (words.some((word) => word.startsWith(token))) {
      total += weight * 1.6;
    } else if (folded.includes(token)) {
      total += weight * 1.0;
    } else if (token.length >= 4 && words.some((word) => word.length >= 4 && editDistanceAtMostOne(word, token))) {
      total += weight * 0.55;
    } else {
      return 0;
    }
  }
  return total;
}

export interface SearchableThread {
  title: string;
  project: string;
  branch?: string;
  searchReferences: readonly string[];
  searchTerms: readonly string[];
  activityAt: number;
}

export function scoreThreadSearch(thread: SearchableThread, query: string, now = Date.now()): number {
  const { phrases, words } = parseSearchTokens(query);
  const allTerms = [...phrases, ...words];
  if (allTerms.length === 0) return 0;
  const fullQuery = fold(query.trim());
  if (thread.searchReferences.some((ref) => fold(ref) === fullQuery)) {
    return 1000;
  }
  const titleScore = scoreField(thread.title, words, phrases, 120);
  const projectScore = scoreField(thread.project, words, phrases, 70);
  const branchScore = thread.branch ? scoreField(thread.branch, words, phrases, 65) : 0;
  const termScore = Math.max(0, ...thread.searchTerms.map((term) => scoreField(term, words, phrases, 55)));
  const combined = [thread.title, thread.project, thread.branch ?? "", ...thread.searchTerms, ...thread.searchReferences].join(" ");
  const crossScore = scoreField(combined, words, phrases, 40);
  const base = Math.max(titleScore, projectScore, branchScore, termScore, crossScore);
  if (base <= 0) return 0;
  const ageDays = Math.max(0, (now - thread.activityAt) / 86_400_000);
  const recencyBonus = Math.max(0, 15 - Math.min(15, ageDays * 0.5));
  return base + recencyBonus;
}

export function excerptRuns(snippet: string, query: string): ExcerptRun[] {
  let normalized = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let offset = 0;
  for (const char of snippet) {
    const folded = fold(char);
    const charEnd = offset + char.length;
    if (folded.length === 0) {
      if (ends.length > 0) {
        const prevStart = starts[starts.length - 1]!;
        for (let i = ends.length - 1; i >= 0 && starts[i] === prevStart; i--) ends[i] = charEnd;
      }
    } else {
      for (let index = 0; index < folded.length; index++) {
        starts.push(offset);
        ends.push(charEnd);
      }
    }
    normalized += folded;
    offset = charEnd;
  }
  const highlighted = new Set<number>();
  const { phrases, words } = parseSearchTokens(query);
  const terms = [...new Set([...phrases, ...words])];
  for (const term of terms) {
    let cursor = 0;
    while (cursor < normalized.length) {
      const start = normalized.indexOf(term, cursor);
      if (start < 0) break;
      const end = start + term.length;
      if (end > start) {
        for (let index = starts[start]!; index < ends[end - 1]!; index++) highlighted.add(index);
      }
      cursor = end;
    }
  }
  const runs: ExcerptRun[] = [];
  for (let index = 0; index < snippet.length;) {
    const start = index, selected = highlighted.has(index++);
    while (index < snippet.length && highlighted.has(index) === selected) index++;
    runs.push({ start, text: snippet.slice(start, index), highlighted: selected });
  }
  return runs;
}
