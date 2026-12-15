/**
 * Function queries on worker threads (`fnWorkers`): the same answers as on
 * the server's own thread, through writes, moves and hidden rows.
 *
 *   tsx src/demo/workers.ts
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TripleServer } from "../sdk/server/server.ts";
import { SqliteStorage } from "../sdk/server/sqlite.ts";
import type { StreamMessage } from "../sdk/shared/protocol.ts";
import { app, Issue, Member, mine, queries, Team, urgentTitles, User } from "./fixtures/workerapp.ts";

function check(label: string, ok: boolean, detail?: string): void {
  if (!ok) throw new Error(`${label}${detail ? `: ${detail}` : ""}`);
  console.log(`  ok  ${label}`);
}

const dir = mkdtempSync(join(tmpdir(), "triple-workers-"));
try {
  const storage = new SqliteStorage(join(dir, "db.sqlite"));
  const server = new TripleServer({
    app,
    storage,
    queries,
    fnLingerMs: 0,
    fnWorkers: { count: 2, module: new URL("./fixtures/workerapp.ts", import.meta.url) },
  });
  const seed = server.transaction();
  for (const team of ["team_1", "team_2", "team_7"]) seed.edit(Team, team).name = team;
  const people: [string, string[]][] = [["a", ["team_1"]], ["b", ["team_2"]], ["c", ["team_1", "team_7"]]];
  for (const [who, teams] of people) {
    seed.edit(app.$actor, `$actor_${who}`).isAdmin = false;
    seed.edit(User, `user_${who}`).name = who;
    seed.edit(User, `user_${who}`).actor = { _id: `$actor_${who}` } as never;
    for (const team of teams) {
      const member = seed.edit(Member, `member_${who}_${team}`);
      member.team = { _id: team } as never;
      member.user = { _id: `user_${who}` } as never;
    }
  }
  for (const [id, team] of [["issue_1", "team_1"], ["issue_2", "team_2"]] as const) {
    seed.edit(Issue, id).title = id;
    seed.edit(Issue, id).urgent = true;
    seed.edit(Issue, id).team = { _id: team } as never;
  }
  seed.edit(Issue, "issue_2").owner = { _id: "user_b" } as never;
  server.commit(seed);

  const shown = new Map<string, unknown>();
  const request = { kind: "fn" as const, schema: app.schema.hash, hash: urgentTitles.hash, args: {}, watch: true };
  for (const [who] of people) {
    const actorId = `$actor_${who}`;
    const send = (message: StreamMessage) => {
      const result = (message as { result?: unknown }).result;
      if (message.kind === "fn" && result !== undefined) shown.set(who, result);
    };
    server.subscribe(actorId, send);
    shown.set(who, (await server.functions.watch(request, actorId, send as never)).result);
    await server.functions.watch({ ...request, hash: mine.hash }, actorId, send as never);
  }
  const of = (who: string) => JSON.stringify(shown.get(who));
  check("each person's first answer comes from a worker", server.functions.stats.onWorkers >= 2, `${server.functions.stats.onWorkers} on workers`);
  check("…and is theirs", of("a") === '["issue_1:issue_1"]' && of("b") === '["issue_2:issue_2"]' && of("c") === '["issue_1:issue_1"]', `${of("a")} ${of("b")} ${of("c")}`);

  const write = async (edit: (tx: ReturnType<typeof server.transaction>) => void) => {
    const tx = server.transaction();
    edit(tx);
    server.commit(tx);
    await server.functions.idle();
  };
  await write((tx) => {
    tx.edit(Issue, "issue_3").title = "issue_3";
    tx.edit(Issue, "issue_3").urgent = true;
    tx.edit(Issue, "issue_3").team = { _id: "team_7" } as never;
  });
  check("a new issue on team_7: c sees it, a and b do not", of("c") === '["issue_1:issue_1","issue_3:issue_3"]' && of("a") === '["issue_1:issue_1"]' && of("b") === '["issue_2:issue_2"]', `${of("a")} ${of("b")} ${of("c")}`);

  await write((tx) => {
    tx.edit(Issue, "issue_3").team = { _id: "team_1" } as never;
  });
  check("moved to team_1, a sees it", of("a") === '["issue_1:issue_1","issue_3:issue_3"]', of("a"));

  await write((tx) => {
    tx.edit(Issue, "issue_1").title = "Renamed";
  });
  check("a rename reaches everyone who sees the issue", of("a") === '["issue_1:Renamed","issue_3:issue_3"]' && of("c") === '["issue_1:Renamed","issue_3:issue_3"]', `${of("a")} ${of("c")}`);

  await write((tx) => {
    const member = tx.edit(Member, "member_b_team_1");
    member.team = { _id: "team_1" } as never;
    member.user = { _id: "user_b" } as never;
  });
  check("b joins team_1 and sees its issues", of("b") === '["issue_1:Renamed","issue_2:issue_2","issue_3:issue_3"]', of("b"));

  // A caller's teams are cached across writes that do not touch memberships
  // (`cachedAnchors`): one that does must still take them away.
  await write((tx) => {
    tx.delete("member_b_team_1");
  });
  check("b leaves team_1 and no longer sees its issues", of("b") === '["issue_2:issue_2"]', of("b"));
  await write((tx) => {
    tx.edit(Issue, "issue_3").title = "After b left";
  });
  check("…nor a later write to one of them", of("b") === '["issue_2:issue_2"]' && of("a") === '["issue_1:Renamed","issue_3:After b left"]', `${of("a")} ${of("b")}`);

  // Every run's recorded answers, against its questions asked again here:
  // a fact made on a worker comes back as data and is rebuilt on this thread.
  const audit = await server.functions.audit(1000);
  check("every run's facts, rebuilt here, answer as the worker recorded", audit.mismatches.length === 0 && audit.checked > 0, `${audit.checked} checked: ${JSON.stringify(audit.mismatches.slice(0, 2))}`);

  // The same question asked on this thread, as a one-off, for each person.
  for (const [who] of people) {
    const fresh = await server.functions.run({ kind: "fn", schema: app.schema.hash, hash: urgentTitles.hash, args: {} }, `$actor_${who}`);
    check(`${who}'s watch matches a fresh run`, JSON.stringify(fresh.result) === of(who), `${JSON.stringify(fresh.result)} vs ${of(who)}`);
  }
  console.log("workers: all checks passed");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(0);
