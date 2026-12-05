/**
 * The lab's server: the issue tracker on a TripleServer, with the inspect hook
 * on. Clients connect over WebSockets on :3001; the inspector reads
 * GET /inspect/state and streams GET /inspect/events on :3002.
 *
 *   pnpm lab   (from packages/sdk)
 */

import { readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { transformQueryModule } from "../sdk/fn/extract.ts";
import { TripleServer } from "../sdk/server/server.ts";
import { listenTripleSockets } from "../sdk/server/ws.ts";
import type { InspectEvent, InspectState } from "../sdk/server/inspect.ts";
import { defineMutations } from "../sdk/shared/fnmutate.ts";
import { defineRegistry } from "../sdk/shared/fnquery.ts";
import { decodeValue } from "../sdk/shared/value.ts";
import * as lab from "./app.ts";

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
function broadcast(event: InspectEvent): void {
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

// ---- seed: two teams, three people, four issues ----------------------------

const PEOPLE = [
  { id: "ada", name: "Ada", team: "web" },
  { id: "bea", name: "Bea", team: "web" },
  { id: "cal", name: "Cal", team: "ios" },
];
for (const person of PEOPLE) server.auth.upsert(person.id, { isAdmin: false } as never);
const seed = server.transaction();
seed.edit(lab.Team, "team_web").name = "Web";
seed.edit(lab.Team, "team_ios").name = "iOS";
for (const person of PEOPLE) {
  seed.edit(lab.User, `user_${person.id}`).name = person.name;
  seed.edit(lab.User, `user_${person.id}`).auth = { _id: `$Auth_${person.id}` };
  seed.edit(lab.Member, `member_${person.id}`).team = { _id: `team_${person.team}` };
  seed.edit(lab.Member, `member_${person.id}`).user = { _id: `user_${person.id}` };
}
const ISSUES = [
  { id: "issue_17", title: "Fix login", owner: "ada", team: "web", notes: "Fails on Safari" },
  { id: "issue_18", title: "Dark mode", owner: "bea", team: "web" },
  { id: "issue_19", title: "Slow search", owner: "ada", team: "web" },
  { id: "issue_40", title: "Push alerts", owner: "cal", team: "ios", notes: "Needs a new certificate" },
];
for (const issue of ISSUES) {
  const row = seed.edit(lab.Issue, issue.id);
  row.title = issue.title;
  row.status = "open";
  row.owner = { _id: `user_${issue.owner}` };
  row.team = { _id: `team_${issue.team}` };
  if (issue.notes) row.notes = issue.notes;
}
server.commit(seed, "seed");

// ---- read-set keys, readable ------------------------------------------------

function show(encoded: string): string {
  try {
    const value = decodeValue(encoded);
    return typeof value === "object" && value !== null && "_id" in value ? (value as { _id: string })._id : JSON.stringify(value);
  } catch {
    return encoded;
  }
}

/** `av\0issue/team\0…` → `issue/team = team_web`, and so on for every key kind. */
function readable(key: string): string {
  const [kind, a, b, c] = key.split("\u0000");
  switch (kind) {
    case "e":
      return `${a} · every field`;
    case "ea":
      return `${a} · ${b}`;
    case "av":
      return `${a} = ${show(b!)}`;
    case "ma":
      return `${a} · any row`;
    case "ava":
      return `${c} where ${a} = ${show(b!)}`;
    default:
      return key;
  }
}

function state(): InspectState & { names: Record<string, string> } {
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
