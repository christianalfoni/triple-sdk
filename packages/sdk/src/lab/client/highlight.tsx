// A small TypeScript highlighter for the lab's source views. It colours the
// few kinds of token the schema and query sources use; it is not a parser.
import { Fragment, type ReactNode } from "react";

const KEYWORDS = new Set([
  "const", "let", "var", "export", "import", "from", "async", "await", "return", "if", "else",
  "for", "of", "in", "new", "function", "type", "typeof", "as", "throw", "true", "false", "null", "undefined",
]);

const TOKEN =
  /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|(\b\d+(?:\.\d+)?\b)|(\$?[A-Za-z_][A-Za-z0-9_$]*)/g;

export function Code({ source }: { source: string }): ReactNode {
  const out: ReactNode[] = [];
  let at = 0;
  for (const match of source.matchAll(TOKEN)) {
    const index = match.index;
    if (index > at) out.push(source.slice(at, index));
    const [text, comment, string, number, word] = match;
    out.push(<span key={index} className={classOf(source, index + text.length, { comment, string, number, word })}>{text}</span>);
    at = index + text.length;
  }
  if (at < source.length) out.push(source.slice(at));
  return <Fragment>{out}</Fragment>;
}

function classOf(source: string, end: number, kind: { comment?: string; string?: string; number?: string; word?: string }): string {
  if (kind.comment) return "t-comment";
  if (kind.string) return "t-string";
  if (kind.number) return "t-number";
  const word = kind.word!;
  if (KEYWORDS.has(word)) return "t-keyword";
  if (word.startsWith("$")) return "t-actor";
  const next = source.slice(end).match(/^\s*(\S)/)?.[1];
  if (next === "(") return "t-call";
  if (next === ":" && !source.slice(end).match(/^\s*::/)) return "t-key";
  if (/^[A-Z]/.test(word)) return "t-type";
  return "t-plain";
}
