/**
 * The lab's server: the issue tracker on a TripleServer, with the inspect hook
 * on. Clients connect over WebSockets on :3001; the inspector reads
 * GET /inspect/state and streams GET /inspect/events on :3002.
 *
 *   pnpm lab   (from packages/sdk)
 */

import * as prettier from "prettier";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { createServer, type ServerResponse } from "node:http";
import { transformQueryModule } from "../sdk/fn/extract.ts";
import { TripleServer } from "../sdk/server/server.ts";
import { listenTripleSockets } from "../sdk/server/ws.ts";
import type { InspectEvent } from "../sdk/server/inspect.ts";
import { defineMutations } from "../sdk/shared/fnmutate.ts";
import { defineRegistry } from "../sdk/shared/fnquery.ts";
import { decodeValue } from "../sdk/shared/value.ts";
import { FieldBuilder, entityName, isMany, manyTarget, modelRoleSource, modelRules, refTarget, ruleSource, type EntityDef, type RuleTermInput } from "../sdk/shared/schema.ts";
import * as lab from "./app.ts";
import { benchmarks } from "./bench.ts";

const SOCKETS = 3001;
const INSPECTOR = 3002;

// The browser bundle stamps each function with the hash of its syntax tree
// (the functionQueries() Vite plugin). Register the same functions under the
// same hashes, computed from the same source.
const source = readFileSync(new URL("./app.ts", import.meta.url), "utf8");
const { entries } = transformQueryModule(source, "app.ts");
const names: Record<string, string> = {};
const queries: Record<string, unknown> = {};
const mutations: Record<string, unknown> = {};
for (const entry of entries) {
  const exported = (lab as unknown as Record<string, { fn: (...args: never[]) => unknown }>)[entry.name]!;
  names[entry.hash] = entry.name;
  if (entry.kind === "mutation") mutations[entry.hash] = lab.app.mutation(exported.fn as never, entry.hash);
  else queries[entry.hash] = lab.app.query(exported.fn as never, entry.hash);
}

// ---- the inspector's stream ------------------------------------------------

const listeners = new Set<ServerResponse>();
const recent: InspectEvent[] = [];
/** The mutation each person last sent: its commit is labelled with it. */
const sent = new Map<string, { name: string; args: unknown }>();
function broadcast(event: InspectEvent): void {
  if (event.type === "commit") {
    // A row is new when every triple it has now came from this write. A write
    // that only adds (a label, a first note) leaves the row's other triples
    // in place, so it is not new.
    const added = new Set(event.added.map(tripleId));
    const created = [...new Set(event.added.map((triple) => triple[0]))].filter((subject) =>
      server.storage.match([subject, undefined, undefined]).every((triple) => added.has(tripleId(triple))),
    );
    event = { ...event, created } as InspectEvent;
  }
  if (event.type === "commit" && sent.has(event.actorId)) {
    const actorId = event.actorId;
    event = { ...event, mutation: sent.get(actorId) } as InspectEvent;
    sent.delete(actorId);
  }
  recent.push(event);
  if (recent.length > 400) recent.shift();
  const line = `data: ${JSON.stringify(event)}\n\n`;
  for (const response of listeners) response.write(line);
}

const server = new TripleServer({
  app: lab.app,
  queries: defineRegistry(queries as never),
  mutations: defineMutations(mutations as never),
  inspect: broadcast,
});

// Which mutation each commit came from, for the inspector.
const runMutation = server.mutations.run.bind(server.mutations);
server.mutations.run = (message, actorId) => {
  const hash = message.hash.split("@")[0]!;
  sent.set(actorId, { name: names[hash] ?? hash.slice(0, 8), args: message.args });
  return runMutation(message, actorId);
};

// ---- seed: two teams, three people, four issues ----------------------------

const PEOPLE = [
  { id: "ada", name: "Ada", team: "web" },
  { id: "bea", name: "Bea", team: "web" },
  { id: "cal", name: "Cal", team: "ios" },
];
for (const person of PEOPLE) server.actor.upsert(person.id, { isAdmin: false } as never);
const seed = server.transaction();
seed.edit(lab.Team, "team_web").name = "Web";
seed.edit(lab.Team, "team_ios").name = "iOS";
for (const person of PEOPLE) {
  seed.edit(lab.User, `user_${person.id}`).name = person.name;
  seed.edit(lab.User, `user_${person.id}`).actor = { _id: `$actor_${person.id}` };
  seed.edit(lab.Member, `member_${person.id}`).team = { _id: `team_${person.team}` };
  seed.edit(lab.Member, `member_${person.id}`).user = { _id: `user_${person.id}` };
}
const ISSUES = [
  { id: "issue_17", title: "Fix login", owner: "ada", team: "web", notes: "Fails on Safari", labels: ["bug", "urgent"] },
  { id: "issue_18", title: "Dark mode", owner: "bea", team: "web", labels: ["design"] },
  { id: "issue_19", title: "Slow search", owner: "ada", team: "web", labels: [] },
  { id: "issue_40", title: "Push alerts", owner: "cal", team: "ios", notes: "Needs a new certificate", labels: ["bug"] },
];
for (const issue of ISSUES) {
  const row = seed.edit(lab.Issue, issue.id);
  row.title = issue.title;
  row.status = "open";
  row.owner = { _id: `user_${issue.owner}` };
  row.team = { _id: `team_${issue.team}` };
  if (issue.notes) row.notes = issue.notes;
  for (const label of issue.labels) row.labels.push(label as "bug" | "design" | "urgent");
}
server.commit(seed, "seed");

// ---- reset: back to the seed, as one write ------------------------------------

/** The store right after seeding: what a reset goes back to. */
const seeded = server.storage.match([undefined, undefined, undefined]);
function tripleId(triple: readonly unknown[]): string {
  return JSON.stringify(triple);
}

/**
 * Everything written since the seed taken out and the seed put back, as one
 * commit: the people's watches update as for any write, and their runs stay.
 */
function reset(): void {
  recent.length = 0;
  for (const response of listeners) response.write(`data: ${JSON.stringify({ type: "reset" })}\n\n`);
  const now = server.storage.match([undefined, undefined, undefined]);
  const seedIds = new Set(seeded.map(tripleId));
  const nowIds = new Set(now.map(tripleId));
  const delta = { added: seeded.filter((triple) => !nowIds.has(tripleId(triple))), removed: now.filter((triple) => !seedIds.has(tripleId(triple))) };
  if (delta.added.length + delta.removed.length === 0) return;
  server.commit({ build: () => ({ operations: [], delta }) } as never, "reset");
}

// ---- read-set keys, readable ------------------------------------------------

function show(encoded: string): string {
  try {
    const value = decodeValue(encoded);
    return typeof value === "object" && value !== null && "_id" in value ? (value as { _id: string })._id : JSON.stringify(value);
  } catch {
    return encoded;
  }
}

/**
 * One read-set key as a field and the rows it covers, plus the change that
 * wakes the result: `ava\0issue/team\0team_web\0issue/status` is
 * `issue/status where issue/team = team_web`, woken when the status of an
 * issue on team_web changes. Every kind reads as `field where condition`.
 */
export type ReadKey = { field: string; where?: { field: string; value: string }; wakes: string };

function readable(key: string): ReadKey {
  const [kind, a, b, c] = key.split("\u0000");
  switch (kind) {
    case "e":
      return { field: "every field", where: { field: "id", value: a! }, wakes: `any change to ${a}` };
    case "ea":
      return { field: b!, where: { field: "id", value: a! }, wakes: `a change to ${b} on ${a}` };
    case "av":
      return { field: a!, where: { field: a!, value: show(b!) }, wakes: `a row getting or losing ${a} = ${show(b!)}` };
    case "ma":
      return { field: a!, wakes: `a change to ${a} on any row` };
    case "ava":
      return { field: c!, where: { field: a!, value: show(b!) }, wakes: `a change to ${c} on a row where ${a} = ${show(b!)}` };
    default:
      return { field: key === "*" ? "every field" : key, wakes: key === "*" ? "any write" : key };
  }
}

// ---- the schema, for the inspector's Schema tab -------------------------------

/** Each exported declaration of app.ts, with its doc comment: what the Schema tab shows as source. */
const declarations = new Map<string, string>();
const written = new Map<string, string>();
{
  const file = ts.createSourceFile("app.ts", source, ts.ScriptTarget.Latest, true);
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    if (!statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name)) continue;
      const comments = ts.getLeadingCommentRanges(source, statement.getFullStart()) ?? [];
      const doc = comments.map((range) => source.slice(range.pos, range.end)).filter((text) => text.startsWith("/**")).join("\n");
      written.set(declaration.name.text, `${doc ? `${doc}\n` : ""}${statement.getText(file)}`);
    }
  }
}
// Formatted to the width of a card in the inspector.
for (const [name, text] of written) {
  try {
    declarations.set(name, (await prettier.format(text, { parser: "typescript", printWidth: 60 })).trimEnd());
  } catch {
    declarations.set(name, text);
  }
}

function term(input: RuleTermInput): string {
  if (typeof input === "string") return input;
  const parts: string[] = [];
  if (input.roles?.length) parts.push(input.roles.join(" and "));
  if (input.where) {
    if (typeof input.where === "function") parts.push("where (a function of the row)");
    else if (Object.keys(input.where).length === 0) parts.push("everyone");
    else parts.push(`where ${JSON.stringify(input.where)}`);
  }
  if (input.after) parts.push("after the write: …");
  return parts.join(" ") || "anyone";
}

function schema() {
  const exportOf = (entity: EntityDef) => Object.entries(lab).find(([, value]) => value === entity)?.[0];
  const models = Object.entries(lab.app.schema.entities as Record<string, EntityDef>).map(([name, entity]) => {
    const fields = Object.entries(entity).flatMap(([field, builder]) => {
      if (isMany(builder)) return [{ name: field, type: `many ${entityName(manyTarget(builder))}`, optional: false }];
      if (!(builder instanceof FieldBuilder)) return [];
      const spec = builder.field as { type: string; optional?: boolean; multiple?: boolean; values?: readonly string[] };
      const target = spec.type === "ref" ? refTarget(builder) : undefined;
      const type = target ? `ref ${entityName(target)}` : spec.values ? spec.values.map((value) => JSON.stringify(value)).join(" | ") : spec.type;
      return [{ name: field, type: spec.multiple ? (spec.values ? `(${type})[]` : `${type}[]`) : type, optional: spec.optional === true }];
    });
    // As written in `.roles()`: `["owner.actor", "=", "$actor"]`.
    const roles = Object.entries(modelRoleSource(entity) ?? {}).map(([role, written]) => ({ name: role, definition: written.map((part) => JSON.stringify(part)) }));
    const fn = modelRules(entity);
    const list = fn ? ruleSource(fn) : undefined;
    const verbs = (["read", "create", "update", "delete"] as const).flatMap((verb) => (list?.[verb] ? [{ verb, terms: list[verb]!.map(term) }] : []));
    const fieldRules = Object.entries(list?.fields ?? {}).map(([field, bits]) => ({
      field,
      read: bits?.read?.map(term),
      write: bits?.write?.map(term),
    }));
    const exported = exportOf(entity);
    return {
      name,
      exported,
      fields,
      roles,
      rules: fn ? (list ? { verbs, fields: fieldRules } : { callback: true }) : undefined,
      source: exported ? declarations.get(exported) : undefined,
    };
  });
  const functions = entries.map((entry) => ({ name: entry.name, kind: entry.kind, hash: entry.hash, source: declarations.get(entry.name) }));
  return { models, functions };
}

function state() {
  const snapshot = server.inspectState();
  return {
    ...snapshot,
    executions: snapshot.executions.map((execution) => ({
      ...execution,
      keys: execution.keys.map(readable),
      ranges: execution.ranges,
    })),
    names,
  };
}

// ---- listen ---------------------------------------------------------------------

await listenTripleSockets(server, SOCKETS);

createServer((request, response) => {
  if (request.url === "/inspect/state") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(state()));
    return;
  }
  if (request.url === "/inspect/reset" && request.method === "POST") {
    reset();
    response.writeHead(204).end();
    return;
  }
  if (request.url === "/inspect/bench") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(benchmarks()));
    return;
  }
  if (request.url === "/inspect/schema") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(schema()));
    return;
  }
  if (request.url === "/inspect/events") {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    // Catch up on what happened before this tab opened.
    for (const event of recent) response.write(`data: ${JSON.stringify(event)}\n\n`);
    listeners.add(response);
    request.on("close", () => listeners.delete(response));
    return;
  }
  response.writeHead(404).end();
}).listen(INSPECTOR);

console.log(`\n  lab server  sockets :${SOCKETS} · inspector :${INSPECTOR}`);
console.log(`  ${entries.length} functions: ${entries.map((entry) => entry.name).join(", ")}\n`);
