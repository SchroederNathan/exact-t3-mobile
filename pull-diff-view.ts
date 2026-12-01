import type { Args } from "./app.contract.d.ts";
import type { CodeRun } from "./code-highlight";

const CODE_EXTENSIONS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "swift", "kt", "kts", "java",
  "py", "rb", "rs", "go", "c", "h", "cc", "cpp", "hpp", "m", "mm", "cs",
  "php", "sh", "zsh", "bash", "json", "yaml", "yml", "toml", "css", "scss",
  "html", "xml", "sql", "contract", "forma",
]);

const KEYWORDS = new Set([
  "import", "export", "from", "const", "let", "var", "function", "return", "if", "else",
  "for", "while", "switch", "case", "break", "continue", "default", "class", "struct",
  "enum", "interface", "type", "extends", "implements", "async", "await", "try", "catch",
  "finally", "throw", "new", "true", "false", "null", "undefined", "nil", "self", "this",
  "func", "private", "public", "internal", "final", "override", "guard", "defer", "in",
  "def", "elif", "None", "True", "False", "fn", "pub", "mut", "match", "impl", "use",
  "component", "props", "state", "derive", "action", "view", "shape", "resource", "mutation",
  "task", "not", "and", "or",
]);

function extensionOf(path: string): string {
  const name = path.split("/").pop()?.toLowerCase() ?? "";
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1) : "";
}

function highlightDiffLine(line: string, ext: string): CodeRun[] {
  if (!line || !CODE_EXTENSIONS.has(ext) || line.length > 400) {
    return [{ id: "0", text: line || " ", kind: -1 }];
  }
  const runs: CodeRun[] = [];
  const push = (text: string, kind: number) => {
    if (!text) return;
    const prev = runs.at(-1);
    if (prev && prev.kind === kind) prev.text += text;
    else runs.push({ id: String(runs.length), text, kind });
  };
  const hashComment = ext === "py" || ext === "rb" || ext === "sh" || ext === "zsh" || ext === "bash" || ext === "yaml" || ext === "yml" || ext === "toml";
  let i = 0;
  const n = line.length;
  while (i < n) {
    const ch = line[i]!;
    if ((ch === "/" && line[i + 1] === "/") || (hashComment && ch === "#")) {
      push(line.slice(i), 6);
      break;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < n) {
        if (line[j] === "\\" && j + 1 < n) { j += 2; continue; }
        if (line[j] === ch) { j += 1; break; }
        j += 1;
      }
      push(line.slice(i, j), 3);
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]!))) {
      let j = i + 1;
      while (j < n && /[0-9a-fA-FxX._]/.test(line[j]!)) j += 1;
      push(line.slice(i, j), 4);
      i = j;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(line[j]!)) j += 1;
      const word = line.slice(i, j);
      const kind = KEYWORDS.has(word)
        ? 0
        : /^[A-Z][A-Za-z0-9_]*$/.test(word)
          ? 8
          : line[j] === "("
            ? 7
            : -1;
      push(word, kind);
      i = j;
      continue;
    }
    push(ch, -1);
    i += 1;
  }
  return runs.length > 0 ? runs : [{ id: "0", text: line || " ", kind: -1 }];
}

export function pullDiffRows(files: Args<"pullDiffRows">[0], collapsed: readonly string[]) {
  const closed = new Set(collapsed);
  return files.flatMap((file) => {
    const ext = extensionOf(file.path);
    const head = {
      key: `file:${file.path}`,
      path: file.path,
      kind: "file",
      text: file.path,
      oldLine: "",
      newLine: "",
      prefix: "",
      expanded: !closed.has(file.path),
      added: file.additions,
      deleted: file.deletions,
      runs: [] as CodeRun[],
    };
    if (closed.has(file.path)) return [head];
    if (file.omitted) return [head, { ...head, key: `omit:${file.path}`, kind: "meta", text: "Patch omitted", runs: [] }];
    return [
      head,
      ...file.rows.map((line) => ({
        ...head,
        key: `line:${line.id}:${file.path}`,
        kind: line.kind,
        text: line.text,
        oldLine: line.oldLine,
        newLine: line.newLine,
        prefix: line.kind === "addition" ? "+" : line.kind === "deletion" ? "−" : "",
        runs:
          line.kind === "addition" || line.kind === "deletion" || line.kind === "context"
            ? highlightDiffLine(line.text || " ", ext)
            : [],
      })),
    ];
  });
}
