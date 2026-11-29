/**
 * Sync groups (SPEC §7.8).
 *
 *   pnpm --filter triple-sdk groups
 *
 * Join with a null cursor hydrates from a snapshot. A numeric cursor replays
 * only the tail. Live deltas reach members who joined that group and nobody
 * else. Leaving drops the group's facts. A write into a group you are not in
 * is rejected, and so is any client write of membership facts.
 */

import { tmpdir } from "node:os";
import { rmSync } from "node:fs";
import { TripleServer } from "../sdk/server/server.ts";
import { SqliteStorage } from "../sdk/server/sqlite.ts";
import { MemoryStorage, type StorageAdapter } from "../sdk/shared/storage.ts";
import { TripleClient } from "../sdk/client/client.ts";
import type { Transport } from "../sdk/client/transport.ts";
import { Query } from "../sdk/shared/query.ts";
import { Store } from "../sdk/shared/store.ts";
import { tripleKey } from "../sdk/shared/value.ts";
import type { Delta, Id, Triple } from "../sdk/shared/types.ts";
import { policy } from "./server/policy.ts";
import {
  privateGroupId,
  SYNC_MEMBER,
  WORKSPACE_GROUP,
} from "../sdk/shared/groups.ts";
import type { StreamMessage } from "../sdk/shared/protocol.ts";
import { schema, Todo, User } from "./shared/schema.ts";

const ROOM = "group:room";
function fail(message: string): never {
  console.error(`  groups: ${message}`);
  throw new Error(message);
}

function textOf(messages: StreamMessage[], needle: string): boolean {
  return messages.some((message) => {
    if (message.kind === "snapshot") {
      return message.triples.some((triple) => triple[2] === needle);
    }
    if (message.kind === "delta") {
      return [...message.delta.added, ...message.delta.removed].some((triple) => triple[2] === needle);
    }
    return false;
  });
}

async function run(label: string, storage: StorageAdapter): Promise<void> {
  const server = new TripleServer({ schema, storage });
  server.createGroup(ROOM);
  server.addMember(ROOM, "user_a");
  server.addMember(ROOM, "user_b");

  const seed = server.transaction();
  seed.edit(User, "user_a").name = "A";
  seed.edit(Todo, "todo_room").text = "shared";
  seed.edit(Todo, "todo_room").completed = false;
  seed.edit(Todo, "todo_room").owner = { id: "user_a" };
  server.commit(seed, "system", { group: ROOM });
  const seeded = server.storage.groupVersion(ROOM);

  // --- join with a null cursor: snapshot at V, nothing newer to replay --------
  const joined: StreamMessage[] = [];
  server.subscribe("user_a", (message) => joined.push(message), { [ROOM]: null });
  const snapshot = joined.find((message) => message.kind === "snapshot");
  if (snapshot === undefined || snapshot.kind !== "snapshot") {
    fail(`${label}: snapshot join wanted ${ROOM} @ v${seeded}, got ${JSON.stringify(snapshot)}`);
  }
  if (snapshot.group !== ROOM || snapshot.version !== seeded) {
    fail(`${label}: snapshot join wanted ${ROOM} @ v${seeded}, got ${snapshot.group} @ v${snapshot.version}`);
  }
  if (!snapshot.triples.some((triple) => triple[0] === "todo_room" && triple[2] === "shared")) {
    fail(`${label}: snapshot missing the room's current facts`);
  }
  const replay = joined.filter((message) => message.kind === "delta" && message.version > seeded);
  if (replay.length !== 0) fail(`${label}: snapshot was followed by a delta past v${seeded}`);
  if (!joined.some((message) => message.kind === "synced")) fail(`${label}: stream never synced`);

  // --- catch-up from a cursor: the tail only, not another snapshot ------------
  const more = server.transaction();
  more.edit(Todo, "todo_room").text = "shared-2";
  server.commit(more, "system", { group: ROOM });
  const caught: StreamMessage[] = [];
  server.subscribe("user_a", (message) => caught.push(message), { [ROOM]: seeded });
  if (caught.some((message) => message.kind === "snapshot")) {
    fail(`${label}: cursor catch-up sent a snapshot`);
  }
  const tail = caught.filter((message) => message.kind === "delta");
  if (tail.length !== 1 || tail[0]!.kind !== "delta" || tail[0]!.version !== seeded + 1) {
    fail(`${label}: catch-up tail wrong: ${JSON.stringify(tail)}`);
  }
  if (!textOf(tail, "shared-2")) fail(`${label}: catch-up delta missing the new text`);

  // A cursor older than the retained log heals from a snapshot. The log at and
  // above that snapshot's version is still there to replay.
  server.storage.compact(ROOM, server.storage.groupVersion(ROOM));
  const compacted: StreamMessage[] = [];
  server.subscribe("user_b", (message) => compacted.push(message), { [ROOM]: 0 });
  const healed = compacted.find((message) => message.kind === "snapshot");
  if (healed?.kind !== "snapshot") fail(`${label}: compacted cursor did not heal from a snapshot`);
  const healedTail = compacted.filter((message) => message.kind === "delta" && message.group === ROOM);
  if (!textOf([healed, ...healedTail], "shared-2")) {
    fail(`${label}: healed join lost the latest text`);
  }
  if (server.storage.entriesSince(ROOM, healed.version) === null) {
    fail(`${label}: compaction dropped the log above the snapshot`);
  }

  // --- live deltas: members who joined, and nobody else -----------------------
  const roomVersion = server.storage.groupVersion(ROOM);
  const liveA: StreamMessage[] = [];
  const liveB: StreamMessage[] = [];
  const liveBPrivate: StreamMessage[] = [];
  const liveC: StreamMessage[] = [];
  server.subscribe("user_a", (message) => liveA.push(message), { [ROOM]: roomVersion });
  server.subscribe("user_b", (message) => liveB.push(message), { [ROOM]: roomVersion });
  server.subscribe(
    "user_b",
    (message) => liveBPrivate.push(message),
    { [privateGroupId("user_b")]: server.storage.groupVersion(privateGroupId("user_b")) },
  );
  const stopC = server.subscribe("user_c", (message) => liveC.push(message));
  liveA.length = 0;
  liveB.length = 0;
  liveBPrivate.length = 0;
  liveC.length = 0;

  const fan = server.transaction();
  fan.edit(Todo, "todo_live").text = "fan";
  fan.edit(Todo, "todo_live").completed = false;
  fan.edit(Todo, "todo_live").owner = { id: "user_a" };
  server.commit(fan, "system", { group: ROOM });

  const roomDelta = (messages: StreamMessage[]) =>
    messages.filter((message) => message.kind === "delta" && message.group === ROOM);
  if (roomDelta(liveA).length !== 1 || roomDelta(liveB).length !== 1) {
    fail(`${label}: joined members missed the live delta (a=${roomDelta(liveA).length} b=${roomDelta(liveB).length})`);
  }
  if (!textOf(roomDelta(liveA), "fan") || !textOf(roomDelta(liveB), "fan")) {
    fail(`${label}: live delta did not carry the new fact`);
  }
  if (roomDelta(liveBPrivate).length !== 0) {
    fail(`${label}: a member who did not join the room still received its delta`);
  }
  if (roomDelta(liveC).length !== 0 || textOf(liveC, "fan")) {
    fail(`${label}: a non-member received the room's delta`);
  }
  stopC();

  // Asking for a group you are not in is refused, not snapshotted.
  const refused: StreamMessage[] = [];
  server.subscribe("user_c", (message) => refused.push(message), { [ROOM]: null });
  if (!refused.some((message) => message.kind === "group-gone" && message.group === ROOM)) {
    fail(`${label}: non-member join was not refused`);
  }
  if (refused.some((message) => message.kind === "snapshot" && message.group === ROOM)) {
    fail(`${label}: non-member received a room snapshot`);
  }

  // --- writes: non-members and membership facts are rejected -------------------
  const outsider = server.transact(
    {
      kind: "transact",
      schema: server.schemaHash,
      mutationId: "outsider",
      group: ROOM,
      operations: [
        { op: "set", subject: "todo_nope", predicate: "todo/text", value: "nope" },
        { op: "set", subject: "todo_nope", predicate: "todo/completed", value: false },
        { op: "set", subject: "todo_nope", predicate: "todo/owner", value: { id: "user_c" } },
      ],
    },
    "user_c",
  );
  if (outsider.kind !== "reject" || !outsider.reason.includes("Not a member")) {
    fail(`${label}: outsider write should be rejected, got ${JSON.stringify(outsider)}`);
  }

  const forged = server.transact(
    {
      kind: "transact",
      schema: server.schemaHash,
      mutationId: "forge",
      operations: [
        { op: "set", subject: "mem:user_c:group:room", predicate: SYNC_MEMBER, value: { id: ROOM } },
      ],
    },
    "user_c",
  );
  if (forged.kind !== "reject" || !forged.reason.includes("server-authoritative")) {
    fail(`${label}: membership write should be rejected, got ${JSON.stringify(forged)}`);
  }
  const forgedByMember = server.transact(
    {
      kind: "transact",
      schema: server.schemaHash,
      mutationId: "forge-member",
      operations: [
        { op: "set", subject: "mem:user_a:group:room", predicate: SYNC_MEMBER, value: { id: ROOM } },
      ],
    },
    "user_a",
  );
  if (forgedByMember.kind !== "reject") {
    fail(`${label}: a member was allowed to write membership`);
  }

  // --- move is a delete in one group and an add in the other -------------------
  const moved: StreamMessage[] = [];
  server.subscribe(
    "user_a",
    (message) => moved.push(message),
    {
      [ROOM]: server.storage.groupVersion(ROOM),
      [privateGroupId("user_a")]: server.storage.groupVersion(privateGroupId("user_a")),
    },
  );
  moved.length = 0;
  server.moveSubject("todo_live", privateGroupId("user_a"));
  const removed = moved.find(
    (message) => message.kind === "delta" && message.group === ROOM &&
      message.delta.removed.some((triple) => triple[0] === "todo_live"),
  );
  const added = moved.find(
    (message) => message.kind === "delta" && message.group === privateGroupId("user_a") &&
      message.delta.added.some((triple) => triple[0] === "todo_live"),
  );
  if (!removed || !added || server.storage.groupOf("todo_live") !== privateGroupId("user_a")) {
    fail(`${label}: move did not present as a delete plus an add`);
  }

  // --- client: leave drops the group's facts and the live query updates -------
  const transport: Transport = {
    query: async (message) => server.query(message, "user_a"),
    transact: async (message) => server.transact(message, "user_a"),
    broadcast: async () => {},
    pin: async (message) => server.pin("user_a", message.subject),
    deltas: (getCursors, onMessage) => server.subscribe("user_a", onMessage, getCursors()),
  };
  const client = new TripleClient({ schema, transport });
  client.connect();
  const live = client.watch(Query.from(Todo).select({ text: true }));
  await live.ready;
  if (!live.data.some((row) => row.text === "shared-2")) {
    fail(`${label}: client did not hydrate the room (${live.data.map((row) => row.text).join(", ")})`);
  }
  const before = client.size;
  client.leave(ROOM);
  if (live.data.some((row) => row.text === "shared-2")) {
    fail(`${label}: leaving the room left its todo visible`);
  }
  if (client.snapshot().some((triple) => triple[2] === "shared-2")) {
    fail(`${label}: leaving the room left its triples in the store`);
  }
  if (client.size >= before) fail(`${label}: leave did not drop facts (${before} → ${client.size})`);

  const rejected = await client
    .transact(
      (tx) => {
        const draft = tx.create(Todo, { text: "smuggle", completed: false, owner: { id: "user_a" } });
        void draft;
      },
      { group: "group:secret" },
    )
    .then(() => "ALLOWED")
    .catch((error: Error) => error.message);
  if (!rejected.includes("Not a member")) {
    fail(`${label}: client write to a non-member group was ${rejected}`);
  }

  client.disconnect();
  console.log(`  ${label.padEnd(8)} snapshot join · cursor catch-up · member fan-out · leave · write rejection ✓`);
}

console.log("sync groups:");
await run("memory", new MemoryStorage());
const dbPath = `${tmpdir()}/rdf-groups-${process.pid}.db`;
const sqlite = new SqliteStorage(dbPath);
await run("sqlite", sqlite);
sqlite.close();
for (const ext of ["", "-wal", "-shm"]) rmSync(dbPath + ext, { force: true });

// Workspace group is still the default target, so an unspecified write lands
// somewhere every connected actor already joined.
{
  const server = new TripleServer({ schema, storage: new MemoryStorage() });
  server.ensureActor("user_a");
  const tx = server.transaction();
  tx.edit(User, "user_a").name = "A";
  server.commit(tx, "user_a");
  if (server.storage.groupOf("user_a") !== WORKSPACE_GROUP) {
    fail(`default commit group was ${server.storage.groupOf("user_a")}`);
  }
  console.log("  default  unspecified commit lands in the workspace group ✓");
}

function canon(triples: Triple[]): string {
  return triples.map(tripleKey).sort().join("\n");
}

function fold(base: Triple[], deltas: Delta[]): Triple[] {
  const store = new Store();
  store.apply({ added: base, removed: [] });
  for (const delta of deltas) store.apply(delta);
  return store.snapshot();
}

/** Count live-triple scans. Building a snapshot calls this; serving a cache must not. */
function watchScans(storage: StorageAdapter): { scans: () => number; reset: () => void } {
  let n = 0;
  const original = storage.snapshotGroup.bind(storage);
  storage.snapshotGroup = (group: Id) => {
    n += 1;
    return original(group);
  };
  return { scans: () => n, reset: () => (n = 0) };
}

function commitText(server: TripleServer, group: Id, subject: Id, text: string, owner: Id): void {
  const tx = server.transaction();
  tx.edit(Todo, subject).text = text;
  tx.edit(Todo, subject).completed = false;
  tx.edit(Todo, subject).owner = { id: owner };
  server.commit(tx, "system", { group });
}

/**
 * Cached snapshots: join serves the blob plus the tail, compaction stops at
 * the newest blob, and a per-fact policy filters that shared blob at send time.
 */
function runCache(label: string, storage: StorageAdapter): void {
  const server = new TripleServer({
    schema,
    storage,
    snapshotEvery: 2,
    snapshotTail: 0,
    retainLog: 2,
  });
  const group = "group:cache";
  server.createGroup(group);
  server.addMember(group, "user_a");
  commitText(server, group, "todo_c", "v1", "user_a");
  commitText(server, group, "todo_c", "v2", "user_a");
  if (server.storage.latestSnapshot(group)?.version !== 2) {
    fail(`${label}: snapshotEvery did not cache v2 (${server.storage.snapshotVersions(group).join(",")})`);
  }
  commitText(server, group, "todo_c", "v3", "user_a");

  const scans = watchScans(storage);
  const joined: StreamMessage[] = [];
  server.subscribe("user_a", (message) => joined.push(message), { [group]: null });
  if (scans.scans() !== 0) fail(`${label}: null join scanned triples despite a cached snapshot`);
  const snap = joined.find((message) => message.kind === "snapshot");
  if (snap?.kind !== "snapshot" || snap.version !== 2) {
    fail(`${label}: join should serve the cached snapshot at v2`);
  }
  const tail = joined.filter((message) => message.kind === "delta" && message.group === group);
  if (tail.length !== 1 || tail[0]?.kind !== "delta" || tail[0].version !== 3) {
    fail(`${label}: tail after the cached snapshot was ${JSON.stringify(tail)}`);
  }
  const folded = canon(fold(snap.triples, tail.map((message) => (message.kind === "delta" ? message.delta : { added: [], removed: [] }))));
  const live = canon(storage.snapshotGroup(group).triples);
  if (folded !== live) fail(`${label}: cached snapshot + tail !== live triples`);

  // A cursor at the cached version skips the blob.
  const atCache: StreamMessage[] = [];
  server.subscribe("user_a", (message) => atCache.push(message), { [group]: 2 });
  if (atCache.some((message) => message.kind === "snapshot")) {
    fail(`${label}: cursor at the cached version was sent a snapshot`);
  }

  // Rebuild: newer versions replace the spare, the oldest blob is dropped.
  commitText(server, group, "todo_c", "v4", "user_a");
  commitText(server, group, "todo_c", "v5", "user_a");
  commitText(server, group, "todo_c", "v6", "user_a");
  const kept = server.storage.snapshotVersions(group);
  if (kept.join(",") !== "6,4") fail(`${label}: expected snapshots 6,4 kept, got ${kept.join(",")}`);

  // retainLog wants to forget aggressively; the floor cannot pass the newest snapshot.
  storage.compact(group, 100);
  const newest = server.storage.latestSnapshot(group)?.version;
  if (newest !== 6) fail(`${label}: compact changed the cached snapshot`);
  if (storage.entriesSince(group, newest!) === null) {
    fail(`${label}: compaction dropped the log at the snapshot version`);
  }
  if (storage.entriesSince(group, 0) !== null) {
    fail(`${label}: a cursor below the floor should still miss the log and heal from the snapshot`);
  }

  // On-demand rebuild when the tail is long, then the next join uses the cache.
  const tailGroup = "group:long";
  const tailServer = new TripleServer({ schema, storage, snapshotTail: 3 });
  tailServer.createGroup(tailGroup);
  tailServer.addMember(tailGroup, "user_a");
  for (let i = 1; i <= 4; i++) commitText(tailServer, tailGroup, "todo_long", `t${i}`, "user_a");
  scans.reset();
  const first: StreamMessage[] = [];
  tailServer.subscribe("user_a", (message) => first.push(message), { [tailGroup]: 0 });
  const built = first.find((message) => message.kind === "snapshot");
  if (built?.kind !== "snapshot" || built.version !== 4) {
    fail(`${label}: long tail should rebuild a snapshot at the head`);
  }
  if (scans.scans() !== 1) fail(`${label}: long-tail rebuild scanned ${scans.scans()} times`);
  scans.reset();
  const second: StreamMessage[] = [];
  tailServer.subscribe("user_a", (message) => second.push(message), { [tailGroup]: null });
  if (scans.scans() !== 0) fail(`${label}: second join rescanned triples`);
  const again = second.find((message) => message.kind === "snapshot");
  if (again?.kind !== "snapshot" || again.version !== 4) fail(`${label}: second join missed the cached head`);

  // Per-fact policy: one shared blob, filtered per reader at send time.
  const vis = "group:vis";
  const guarded = new TripleServer({ schema, policy, storage, snapshotTail: 0 });
  guarded.createGroup(vis);
  guarded.addMember(vis, "user_a");
  guarded.addMember(vis, "user_b");
  const both = guarded.transaction();
  both.edit(Todo, "todo_a").text = "only-a";
  both.edit(Todo, "todo_a").completed = false;
  both.edit(Todo, "todo_a").owner = { id: "user_a" };
  both.edit(Todo, "todo_b").text = "only-b";
  both.edit(Todo, "todo_b").completed = false;
  both.edit(Todo, "todo_b").owner = { id: "user_b" };
  guarded.commit(both, "system", { group: vis });
  // Prime the cache, then prove the next joins do not read triples.
  const prime: StreamMessage[] = [];
  guarded.subscribe("user_a", (message) => prime.push(message), { [vis]: null });
  scans.reset();
  const asA: StreamMessage[] = [];
  const asB: StreamMessage[] = [];
  guarded.subscribe("user_a", (message) => asA.push(message), { [vis]: null });
  guarded.subscribe("user_b", (message) => asB.push(message), { [vis]: null });
  if (scans.scans() !== 0) fail(`${label}: policy join ignored the cached snapshot`);
  const snapA = asA.find((message) => message.kind === "snapshot");
  const snapB = asB.find((message) => message.kind === "snapshot");
  if (snapA?.kind !== "snapshot" || snapB?.kind !== "snapshot") fail(`${label}: policy join sent no snapshot`);
  const texts = (message: StreamMessage) =>
    message.kind === "snapshot" ? message.triples.filter((triple) => triple[1] === "todo/text").map((triple) => triple[2]) : [];
  const aTexts = texts(snapA);
  const bTexts = texts(snapB);
  if (!aTexts.includes("only-a") || aTexts.includes("only-b")) {
    fail(`${label}: user_a saw ${JSON.stringify(aTexts)}`);
  }
  if (!bTexts.includes("only-b") || bTexts.includes("only-a")) {
    fail(`${label}: user_b saw ${JSON.stringify(bTexts)}`);
  }
  // The stored blob still holds both facts — filtering is send-time only.
  const blob = storage.latestSnapshot(vis);
  const blobTexts = blob?.triples.filter((triple) => triple[1] === "todo/text").map((triple) => String(triple[2])) ?? [];
  if (!blobTexts.includes("only-a") || !blobTexts.includes("only-b")) {
    fail(`${label}: cached blob should be the unfiltered group, got ${blobTexts.join(",")}`);
  }

  console.log(`  ${label.padEnd(8)} cached snapshot · tail · compaction floor · rebuild · per-reader filter ✓`);
}

await runCache("memory", new MemoryStorage());
const cacheDb = `${tmpdir()}/rdf-groups-cache-${process.pid}.db`;
const cacheSqlite = new SqliteStorage(cacheDb);
await runCache("sqlite", cacheSqlite);
cacheSqlite.close();
for (const ext of ["", "-wal", "-shm"]) rmSync(cacheDb + ext, { force: true });

console.log("groups ok");
