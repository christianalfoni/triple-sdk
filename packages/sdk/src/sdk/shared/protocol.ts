/**
 * SPEC §7.1 — Wire protocol.
 */

import type { QueryPayload } from "./query.ts";
import type { Delta, Id, Triple, Value } from "./types.ts";

/**
 * SPEC §9.1 — the wire carries INTENT; the log carries materialized deltas.
 *
 * The client does not compile "set text" into remove+add pairs for the server —
 * its cache is partial, so its view of the "old value" cannot be trusted anyway.
 * It states what it means; the server compiles that against the truth. `delete`
 * exists here precisely because a triple delta cannot express it: the client
 * cannot enumerate inbound refs it never synced.
 */
export type Operation =
  | { op: "set"; subject: Id; predicate: string; value: Value }
  | { op: "add"; subject: Id; predicate: string; value: Value }
  | { op: "remove"; subject: Id; predicate: string; value: Value }
  | { op: "delete"; subject: Id };

// --- Client -> Server --------------------------------------------------------

/**
 * Propose a delta. `mutationId` is client-generated and echoed back in ack/reject so
 * the client can match the response to its pending mutation (§8.2).
 *
 * Note what is NOT here: who is writing. Identity comes from the authenticated
 * connection, never from the message body — see SPEC §7.4.
 */
/** Ask for everything needed to answer this query. */
export type QueryMessage = {
  kind: "query";
  /** The client's schema generation (§7.3). Mismatch → the request is refused. */
  schema: string;
  payload: QueryPayload;
};

export type TransactMessage = {
  kind: "transact";
  /** The client's schema generation (§7.3). Mismatch → the request is refused. */
  schema: string;
  mutationId: string;
  operations: Operation[];
  /**
   * Group for subjects this transaction creates (§7.8). Omitted → the workspace
   * group. Subjects that already exist stay in their own group; a transaction
   * that would span two groups is rejected.
   */
  group?: Id;
  /**
   * Subjects this client has pinned (§7.9). A write that leaves them stale is
   * still echoed in the ack, so the pin can show it. Fan-out to everyone else
   * does not include a stale entity.
   */
  pinned?: Id[];
};

// --- Server -> Client --------------------------------------------------------

/**
 * The triples needed to answer a query locally (SPEC §7.5).
 *
 * Not the materialized result: the client applies these to its own store and then
 * runs the same executor, which is why a local write can update the result without
 * another round trip.
 */
export type QueryResultMessage = {
  kind: "queryResult";
  version: number;
  triples: Triple[];
};

/** The proposed delta was committed. The client drops it from `pending` (§8.2). */
export type AckMessage = {
  kind: "ack";
  mutationId: string;
  /** The group the transaction was appended to (§7.8). */
  group: Id;
  /** That group's version after the commit. */
  version: number;
  /** The EFFECTIVE delta — may be smaller than proposed if some triples existed. */
  delta: Delta;
};

/** The proposed delta was refused. The client drops it from `pending` (§8.2). */
export type RejectMessage = {
  kind: "reject";
  mutationId: string;
  reason: string;
};

/**
 * One committed change, pushed to a subscriber (SPEC §7.7). Filtered per subscriber:
 * added triples against the post-state, removed against the pre-state — you are told
 * about removals of what you COULD see, additions of what you CAN see.
 *
 * `version` is the dedupe cursor: a client skips any delta at or below its own.
 *
 * A commit you may see NOTHING of still arrives — as an empty delta carrying
 * only its version, so every subscriber walks the same log positions and
 * "behind" stays one number for everyone. That envelope names no `actor`:
 * who wrote something you cannot see is not yours to know either.
 */
export type DeltaMessage = {
  kind: "delta";
  /** Which group's log this version belongs to (§7.8). */
  group: Id;
  version: number;
  /** Absent when nothing in `delta` was visible to you. */
  actor?: Id;
  delta: Delta;
};

/**
 * Full current facts of one group, at `version` (§7.8). Sent when the client
 * joins with a null cursor, or when its cursor fell off the retained log.
 * The client replaces its copy of that group, then applies any later deltas.
 */
export type SnapshotMessage = {
  kind: "snapshot";
  group: Id;
  version: number;
  triples: Triple[];
};

/** Catch-up for the groups on this stream is done; live deltas follow. */
export type SyncedMessage = {
  kind: "synced";
};

/**
 * The client asked for a group it is not a member of, or the server revoked
 * membership. Drop the group's facts.
 */
export type GroupGoneMessage = {
  kind: "group-gone";
  group: Id;
};

/** Cursor map for `GET /api/subscribe?groups=`. `null` asks for a snapshot. */
export type GroupCursors = Record<string, number | null>;

/** Fetch one entity even if retention has made it stale (§7.9). */
export type PinMessage = {
  kind: "pin";
  schema: string;
  subject: Id;
};

export type PinResult = {
  triples: Triple[];
  group: Id | null;
  /** False when retention currently keeps this entity off the sync stream. */
  retained: boolean;
};

/**
 * A retention sweep (or a flip with no store change the log can express) told
 * live subscribers which subjects left or rejoined the active set. Not a log
 * entry: the server still holds the stale facts. Reconnect re-derives the same
 * answer by filtering the snapshot.
 */
export type RetentionMessage = {
  kind: "retention";
  group: Id;
  evict: Id[];
  restore: Triple[];
};

/**
 * First message on every stream (SPEC §7.3). `epoch` identifies the server's
 * history+policy generation: a client that reconnects and sees a different epoch
 * cannot trust its cache — the store may have been reseeded or the policy
 * redeployed — so it drops everything and re-runs its queries.
 */
export type HelloMessage = {
  kind: "hello";
  epoch: number;
  /** Highest version across groups — informational. Cursors are per group. */
  version: number;
  /** The server's schema generation — a client on a different one must freeze… */
  schema: string;
  /** …unless its generation is in this accepted list (§7.3, migrations). */
  compatible?: string[];
  /** Who the connection authenticated as (§7.4). The server says; the client does not. */
  actor: Id;
  /** Groups this actor currently belongs to, with each log's version. */
  groups: { id: Id; version: number }[];
};

/**
 * "Your cursor predates what the log retains — I cannot replay your gap"
 * (SPEC §7.3). Same epoch, same history, but the middle is compacted away, so the
 * client must fall back to state: drop the cache and re-run its queries.
 */
export type ResyncMessage = {
  kind: "resync";
};

/**
 * SPEC §13 — the ephemeral lane. Rides the same stream as deltas but is NEVER
 * logged and NEVER versioned: cursors, drags-in-progress, typing previews. Lossy
 * by design — a client that missed one loses nothing durable, and the next commit
 * (or the next broadcast) supersedes it.
 */
export type EphemeralMessage = {
  kind: "ephemeral";
  actor: Id;
  payload: unknown;
};

/**
 * SPEC §13 — presence. The full roster travels ONCE per stream (right after
 * `hello`); every change after that is an O(1) diff. A join storm costs each
 * subscriber one small message per event, not the roster squared.
 */
export type PresenceMessage = {
  kind: "presence";
  online?: Id[];
  joined?: Id;
  left?: Id;
};

/**
 * C → S: fan `payload` ephemerally. With `about`, only subscribers who may READ
 * that subject receive it — a drag preview of a private todo does not leak its
 * activity to people the policy hides the todo from (§13).
 */
export type BroadcastMessage = {
  kind: "broadcast";
  payload: unknown;
  about?: Id;
};

/** Everything the server can push down a stream. */
export type StreamMessage =
  | HelloMessage
  | SnapshotMessage
  | DeltaMessage
  | SyncedMessage
  | GroupGoneMessage
  | ResyncMessage
  | RepairMessage
  | EphemeralMessage
  | PresenceMessage
  | RetentionMessage;

/**
 * §10.6 — visibility repair on CATCH-UP. Backlog replay cannot reconstruct
 * pre-states, so a reconnecting client that missed a same-epoch policy change
 * gets this after its backlog: `evict` names subjects now INVISIBLE to it (ids
 * only — never the values, which it may no longer read); `refresh` carries the
 * current readable triples of affected subjects still (or newly) visible.
 * Idempotent: applying it twice changes nothing.
 */
export type RepairMessage = {
  kind: "repair";
  group: Id;
  evict: Id[];
  refresh: Delta;
};

/** Thrown/returned when the caller's schema generation is not accepted (§7.3). */
export class SchemaMismatchError extends Error {
  constructor() {
    super("The server is running a different schema generation — refresh to continue.");
    this.name = "SchemaMismatchError";
  }
}
