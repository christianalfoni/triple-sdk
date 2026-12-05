/**
 * SPEC §6.11 — extract `query()` functions, hash their source, stamp the hash
 * into the call, and emit a server registry.
 *
 *   tsx src/sdk/fn/extract.ts --out src/server/queries.registry.ts src/queries.ts
 *
 * The Vite plugin (`functionQueries()`) does the same stamp at bundle time so
 * the client and the server hash the source text, not the minified function.
 * The registry imports those functions; the server runs the import, never a
 * string the client sent.
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import type { Plugin } from "vite";
import { hashText } from "../shared/fnquery.ts";

export type ExtractedQuery = {
  name: string;
  hash: string;
  line: number;
  kind: "query" | "mutation";
};

/**
 * Hash of the function's AST with comments removed and whitespace printed
 * canonically. Renaming a local changes the hash — that is not safe to
 * normalize. A comment or a line break does not.
 */
export function hashQueryAst(source: string): string {
  const wrapped = `const __query = ${source.trim()};`;
  const file = ts.createSourceFile("query.ts", wrapped, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const statement = file.statements[0];
  if (!statement || !ts.isVariableStatement(statement)) {
    throw new Error("query() source is not a function.");
  }
  const initializer = statement.declarationList.declarations[0]?.initializer;
  if (!initializer || (!ts.isArrowFunction(initializer) && !ts.isFunctionExpression(initializer))) {
    throw new Error("query() source is not a function.");
  }
  const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
  const printed = printer.printNode(ts.EmitHint.Unspecified, initializer, file);
  // The printer keeps some of the original line breaks. Collapsing whitespace
  // makes a reformat the same hash without renaming any identifier.
  return hashText(printed.replace(/\s+/g, " ").trim());
}

export function transformQueryModule(
  source: string,
  fileName = "queries.ts",
): { code: string; entries: ExtractedQuery[] } {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: { call: ts.CallExpression; name: string }[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isRegisteredCall(node) && registeredFunction(node)) {
      const name = exportedName(node);
      if (!name) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        throw new Error(
          `${fileName}:${line + 1}: query() and mutation() must be exported consts so the server registry can import them.`,
        );
      }
      found.push({ call: node, name });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  const edits: { pos: number; text: string }[] = [];
  const entries: ExtractedQuery[] = [];
  for (const { call, name } of found) {
    const fn = registeredFunction(call)!;
    const fnIndex = call.arguments.indexOf(fn);
    const stamped = call.arguments[fnIndex + 1];
    const hash =
      stamped !== undefined && ts.isStringLiteral(stamped) ? stamped.text : hashQueryAst(fn.getText(sourceFile));
    const { line } = sourceFile.getLineAndCharacterOfPosition(call.getStart(sourceFile));
    const kind = callKind(call);
    entries.push({ name, hash, line: line + 1, kind });
    if (stamped === undefined || !ts.isStringLiteral(stamped)) {
      // Right after the function, not before the closing parenthesis: a call
      // formatted with a trailing comma, `query(fn,\n)`, would become
      // `query(fn,\n, "hash")`, which does not parse.
      edits.push({ pos: fn.end, text: `, ${JSON.stringify(hash)}` });
    }
  }
  edits.sort((a, b) => b.pos - a.pos);
  let code = source;
  for (const edit of edits) {
    code = code.slice(0, edit.pos) + edit.text + code.slice(edit.pos);
  }
  return { code, entries };
}

export function renderRegistry(options: {
  entries: { name: string; hash: string; from: string; kind?: "query" | "mutation" }[];
  fnImport: string;
}): string {
  const byFile = new Map<string, string[]>();
  for (const entry of options.entries) {
    const names = byFile.get(entry.from) ?? [];
    if (!names.includes(entry.name)) names.push(entry.name);
    byFile.set(entry.from, names);
  }
  const imports = [...byFile.entries()].map(
    ([from, names]) => `import { ${names.join(", ")} } from ${JSON.stringify(from)};`,
  );
  const queries = options.entries.filter((entry) => entry.kind !== "mutation");
  const mutations = options.entries.filter((entry) => entry.kind === "mutation");
  const queryRows = queries.map((entry) => `  ${JSON.stringify(entry.hash)}: ${entry.name},`);
  const mutationRows = mutations.map((entry) => `  ${JSON.stringify(entry.hash)}: ${entry.name},`);
  return `// Generated by triple function-query extract. Do not edit.
import { defineMutations, defineRegistry } from ${JSON.stringify(options.fnImport)};
${imports.join("\n")}

export const queryRegistry = defineRegistry({
${queryRows.join("\n")}
});

export const mutationRegistry = defineMutations({
${mutationRows.join("\n")}
});
`;
}

/** Vite/esbuild-style plugin: stamp source hashes into `query(fn)` calls. */
export function functionQueries(): Plugin {
  return {
    name: "triple-function-queries",
    enforce: "pre",
    transform(code, id) {
      if (id.includes("node_modules")) return null;
      if (!/\.[cm]?tsx?$/.test(id)) return null;
      if (!code.includes(".query(") && !code.includes(".mutation(") && !code.includes("query(") && !code.includes("mutation(")) {
        return null;
      }
      const transformed = transformQueryModule(code, id);
      if (transformed.code === code) return null;
      return { code: transformed.code, map: null };
    },
  };
}

function isRegisteredCallee(expression: ts.Expression): boolean {
  return ts.isIdentifier(expression) && (expression.text === "query" || expression.text === "mutation");
}

/** `app.query(fn)`, `app.mutation(fn)`, and the older `query(fn)` / `mutation(fn)` forms. */
function isRegisteredCall(node: ts.CallExpression): boolean {
  if (isAppFunction(node.expression)) return true;
  if (isRegisteredCallee(node.expression)) return true;
  return ts.isCallExpression(node.expression) && isRegisteredCallee(node.expression.expression);
}

function isAppFunction(expression: ts.Expression): boolean {
  return (
    ts.isPropertyAccessExpression(expression) &&
    (expression.name.text === "query" || expression.name.text === "mutation")
  );
}

function callKind(call: ts.CallExpression): "query" | "mutation" {
  const expression = call.expression;
  if (ts.isIdentifier(expression) && expression.text === "mutation") return "mutation";
  if (ts.isPropertyAccessExpression(expression) && expression.name.text === "mutation") return "mutation";
  if (ts.isCallExpression(expression) && isRegisteredCallee(expression.expression) && ts.isIdentifier(expression.expression) && expression.expression.text === "mutation") {
    return "mutation";
  }
  return "query";
}

function registeredFunction(node: ts.CallExpression): ts.ArrowFunction | ts.FunctionExpression | undefined {
  const direct = node.arguments.find((argument) => isFunction(argument));
  return direct && isFunction(direct) ? direct : undefined;
}

function isFunction(node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

function exportedName(call: ts.CallExpression): string | null {
  const declaration = call.parent;
  if (!ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name)) return null;
  const list = declaration.parent;
  if (!ts.isVariableDeclarationList(list)) return null;
  const statement = list.parent;
  if (!ts.isVariableStatement(statement)) return null;
  const exported = statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false;
  return exported ? declaration.name.text : null;
}

function relativeImport(fromFile: string, toFile: string): string {
  let relative = path.relative(path.dirname(fromFile), toFile).replaceAll("\\", "/");
  if (!relative.startsWith(".")) relative = `./${relative}`;
  return relative;
}

function main(): void {
  const argv = process.argv.slice(2);
  const outFlag = argv.indexOf("--out");
  const outPath = outFlag === -1 ? undefined : argv[outFlag + 1];
  if (!outPath) {
    console.error("usage: extract-queries --out registry.ts <file.ts>...");
    process.exitCode = 1;
    return;
  }
  const inputs = argv.filter((arg, index) => arg !== "--out" && index !== outFlag + 1);
  if (inputs.length === 0) {
    console.error("extract-queries: no input files.");
    process.exitCode = 1;
    return;
  }
  const outFile = path.resolve(outPath);
  const fnFile = fileURLToPath(new URL("../shared/fnquery.ts", import.meta.url));
  const entries: { name: string; hash: string; from: string; kind: "query" | "mutation" }[] = [];
  for (const input of inputs) {
    const file = path.resolve(input);
    const transformed = transformQueryModule(readFileSync(file, "utf8"), file);
    const from = relativeImport(outFile, file);
    for (const entry of transformed.entries) {
      // The kind decides which registry it lands in: without it, every
      // mutation was registered as a query and could not be called.
      entries.push({ name: entry.name, hash: entry.hash, from, kind: entry.kind });
    }
  }
  writeFileSync(
    outFile,
    renderRegistry({ entries, fnImport: relativeImport(outFile, fnFile) }),
  );
  const mutations = entries.filter((entry) => entry.kind === "mutation").length;
  console.log(`wrote ${entries.length - mutations} queries and ${mutations} mutations to ${outFile}`);
}

const invoked = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) main();
