/**
 * The server half of the SDK.
 *
 * Deliberately transport-agnostic: it takes a message in and gives a message back.
 * Whether those arrive over HTTP, a WebSocket, or a function call in a test is not
 * its problem — see ./http.ts for the Node HTTP binding.
 */

import { subjectEntityName, type AppSchema, type Schema } from "../shared/schema.ts";
import { MemoryStorage, type StorageAdapter } from "../shared/storage.ts";
import { collectPayloadTriples } from "../shared/query.ts";
import { compileOperations, Transaction } from "../shared/transaction.ts";
import {
  canSeeSubject,
  checkWrite,
  createFilterFactory,
  createReadFilter,
  type Policy,
} from "./policy.ts";
import type { Id } from "../shared/types.ts";
import {
  isPrivateGroup,
  isSyncPredicate,
  membershipSubject,
  privateGroupId,
  SYNC_MEMBER,
  WORKSPACE_GROUP,
} from "../shared/groups.ts";
import {
  SchemaMismatchError,
} from "../shared/protocol.ts";
import type {
  AckMessage,
  GroupCursors,
  QueryMessage,
  QueryResultMessage,
  RejectMessage,
  StreamMessage,
  TransactMessage,
} from "../shared/protocol.ts";
import { withDelta } from "../shared/store.ts";
import { RetentionPass, subjectsPointingAt, type Retention } from "./retention.ts";
import { isEmptyDelta, type Delta, type Readable, type Triple } from "../shared/types.ts";
import { tripleKey } from "../shared/value.ts";

export type TripleServerOptions = {
  /** The app's schema — `Schema.build({...})`, the same object clients hold. */
  schema: AppSchema;
  /**
   * The access rules, assembled by `Policy.build(schema, { … })` from one
   * `Policy.from(Entity, …)` per entity (SPEC §10) — coverage is checked there,
   * at compile time. Omit for a wide-open dev server. Clients never see rules.
   */
  policy?: Policy;
  /** Defaults to in-memory. Swap for SQLite/Postgres behind the same interface (§5). */
  storage?: StorageAdapter;
  /**
   * The server's history+policy generation (SPEC §7.3). Clients that reconnect and
   * see a different epoch drop their cache and re-query. Defaults to process start,
   * so a restarted in-memory server (reseeded, versions reset) or a policy deploy
   * never leaves reconnecting clients on stale data. Pin it explicitly when the
   * storage is durable and the policy unchanged.
   */
  epoch?: number;
  /**
   * Prior schema generations this build still serves correctly (§7.3) — the expand
   * phase of a migration lists the pre-expand hash here so already-deployed clients
   * keep working; the contract phase drops it, freezing the stragglers. Empty means
   * hard-freeze on any change. The migration actor knows what broke; this is where
   * they say so.
   */
  compatibleSchemas?: string[];
  /**
   * §7.3 — the compaction POLICY: keep at least this many log entries; older ones
   * are forgotten once per that many commits. The store is the snapshot, so
   * compaction never loses data — only replayability: a subscriber whose cursor
   * predates the floor gets `resync` and re-queries from state (built, §7.4).
   * Omit to retain the full log. The floor never moves past the newest cached
   * snapshot (§7.8): snapshot + the log after it always covers the group. With
   * no snapshot yet, a stale cursor still heals by reading triples.
   */
  retainLog?: number;
  /**
   * Persist an immutable snapshot of a group every N committed versions
   * (`version % N === 0`). Omit to snapshot only when a join would replay a
   * long tail (`snapshotTail`) or when no cache exists.
   */
  snapshotEvery?: number;
  /**
   * If a join would replay at least this many entries, write a snapshot at the
   * head first and serve that instead. Default 100. `0` disables the on-demand
   * rebuild (a missing cache still falls back to the live triples).
   */
  snapshotTail?: number;
  /**
   * Which entities sync, and which stay on the server until pinned (§7.9).
   * Omit and every entity is active. Rules are server-only, like policy.
   */
  retention?: Retention;
};

type Subscriber = {
  actor: Id;
  /** Groups this stream asked to follow. Live deltas are fanned out only here. */
  groups: Set<Id>;
  send: (message: StreamMessage) => void;
};

export class TripleServer {
  /** The flat predicate map (`"todo/text" → Field`) the runtime layers consume. */
  schema!: Schema;
  readonly storage: StorageAdapter;
  policy?: Policy;

  readonly epoch: number;
  /** This build's schema generation (§7.3). */
  schemaHash!: string;
  /** Generations this build accepts: its own plus `compatibleSchemas`. */
  acceptedSchemas!: ReadonlySet<string>;

  readonly #subscribers = new Set<Subscriber>();
  /** Per entity name, the predicates of its required fields (§4.5). */
  readonly #required = new Map<string, string[]>();
  readonly #retainLog: number | undefined;
  readonly #snapshotEvery: number | undefined;
  /** Rebuild a snapshot when a join's tail is at least this long. 0 disables. */
  readonly #snapshotTail: number;
  retention?: Retention;
  /** Clock for retention rules. `sweepRetention(now)` sets it. */
  #retentionNow = Date.now();
  /** Entity names whose rules have called `daysAgo`. */
  readonly #clockTypes = new Set<string>();
  #retentionClassified = false;
  /** Last retention answer per subject, so a sweep can see what flipped. */
  readonly #retained = new Map<Id, boolean>();
  readonly #ruled = new Set<string>();

  constructor(options: TripleServerOptions) {
    this.storage = options.storage ?? new MemoryStorage();
    this.#retainLog = options.retainLog;
    this.#snapshotEvery = options.snapshotEvery;
    this.#snapshotTail = options.snapshotTail ?? 100;
    this.retention = options.retention;
    if (options.retention) {
      for (const name of options.retention.rules.keys()) this.#ruled.add(name);
    }
    this.epoch = options.epoch ?? this.storage.epoch ?? Date.now();
    this.#adopt(options);
  }

  /**
   * §4.9 — swap the schema (and policy) IN PLACE: the storage, the log, the
   * epoch and every open stream stay. Subscribers get a fresh `hello` naming the
   * new generation and what it still accepts, so a client on a compatible
   * generation keeps working and one that is not freezes (§7.3). This is how a
   * workspace whose schema is data takes a new declaration without a restart.
   */
  reload(options: Pick<TripleServerOptions, "schema" | "policy" | "compatibleSchemas">): void {
    this.#adopt(options);
    for (const subscriber of this.#subscribers) {
      subscriber.send(this.#hello(subscriber.actor));
    }
  }

  #adopt(options: Pick<TripleServerOptions, "schema" | "policy" | "compatibleSchemas">): void {
    const app = options.schema;
    if (options.policy && options.policy.app !== app) {
      throw new Error(
        "This policy was built from a DIFFERENT schema — Policy.build(schema, …) " +
          "must be given the same schema object this server runs.",
      );
    }
    this.schema = app.flat;
    this.policy = options.policy;
    this.schemaHash = app.hash;
    this.acceptedSchemas = new Set([this.schemaHash, ...(options.compatibleSchemas ?? [])]);
    this.#required.clear();
    for (const [name, entity] of Object.entries(app.entities)) {
      const required = Object.entries(entity)
        .filter(([, builder]) => !builder.field.multiple && !builder.field.optional)
        .map(([field]) => `${name}/${field}`);
      this.#required.set(name, required);
    }
  }

  /**
   * SPEC §7.5 — answer a query with the triples needed to evaluate it locally,
   * filtered to what this actor may read (§10).
   *
   * The filter is pushed INTO the scan rather than applied to the result, so an
   * entity you cannot see never becomes a root and never leaks through a count.
   */
  query(message: QueryMessage, actor: Id): QueryResultMessage {
    if (!this.acceptedSchemas.has(message.schema)) throw new SchemaMismatchError();
    this.ensureActor(actor);
    // Group membership first, then the optional per-fact policy (§7.8, §10.5).
    const canRead = this.#visibleNow(actor);

    return {
      kind: "queryResult",
      version: this.storage.version,
      triples: collectPayloadTriples(this.storage, message.payload, canRead),
    };
  }

  /**
   * SPEC §7.2 — server authority. The client proposes; we decide.
   *
   * `actor` is supplied by the transport, which authenticated the connection — it
   * is NOT read off the message, because the client controls that (SPEC §7.4).
   */
  transact(message: TransactMessage, actor: Id): AckMessage | RejectMessage {
    const reject = (reason: string): RejectMessage => ({
      kind: "reject",
      mutationId: message.mutationId,
      reason,
    });
    if (!this.acceptedSchemas.has(message.schema)) {
      return reject(new SchemaMismatchError().message);
    }
    // Membership facts are server state. A client cannot grant itself a group,
    // even by writing the fact that mirrors membership into its private group.
    for (const operation of message.operations) {
      if (operation.op !== "delete" && isSyncPredicate(operation.predicate)) {
        return reject("Membership is server-authoritative — clients cannot write sync facts.");
      }
      if (operation.op === "delete" && operation.subject.startsWith("mem:")) {
        return reject("Membership is server-authoritative — clients cannot write sync facts.");
      }
    }

    this.ensureActor(actor);

    let delta, deleted;
    try {
      // SPEC §9.1 — the wire carried intent; compile it against the truth.
      ({ delta, deleted } = compileOperations(this.storage, this.schema, message.operations));
    } catch (cause) {
      return reject(cause instanceof Error ? cause.message : String(cause));
    }

    const resolved = this.#resolveGroup(actor, delta, message.group);
    if ("error" in resolved) return reject(resolved.error);
    const group = resolved.group;

    if (this.policy) {
      // Checked AFTER §9.1 normalization, so the server-derived removes are
      // authorized too. Per subject, per verb, all-or-nothing (§10.4).
      // Group membership was already required; policy is the finer filter.
      const reason = checkWrite(this.storage, this.policy, actor, delta, deleted);
      if (reason) return reject(reason);
    }

    {
      // §4.5 — required fields are a schema guarantee, so the types can claim
      // presence. Enforced here, after authorization, even with no policy set.
      const reason = this.#checkRequired(delta);
      if (reason) return reject(reason);
    }

    const subs = this.#subscribersFor(group);
    const wire = this.#withRetention(delta);
    const fanOut = this.#prepareFanOut(wire, subs, group, actor);
    this.#stripStaleAdds(fanOut.subscribers);
    const ackDelta = this.#pinnedAck(actor, message.pinned, delta, this.#withoutStaleAdds(fanOut.ackDelta ?? wire));
    const entry = this.storage.apply(delta, actor, group);
    if (entry) this.#noteCommit(group, entry.version);

    if (!entry) {
      // Nothing changed. Still an ack: the client's intent holds (§8.2).
      return {
        kind: "ack",
        mutationId: message.mutationId,
        group,
        version: this.storage.groupVersion(group),
        delta: { added: [], removed: [] },
      };
    }

    this.#send(fanOut.subscribers, group, entry.version, actor);

    // The ack's delta is the AUTHOR's visible view, including any visibility diffs
    // their own write caused (§10.6).
    return {
      kind: "ack",
      mutationId: message.mutationId,
      group,
      version: entry.version,
      delta: ackDelta,
    };
  }

  /**
   * SPEC §7.8 — register a live subscriber for the groups in `cursors`.
   *
   * `null` (or a null cursor) hydrates that group from a snapshot at version V,
   * then replays the log since V. A number replays since that cursor. A cursor
   * below the retained floor gets a fresh snapshot instead of a gap. After
   * catch-up, `synced` marks the handoff to live deltas — and live deltas are
   * sent only for groups this stream joined.
   *
   * Omit `cursors` to bootstrap every group the actor belongs to (first connect).
   */
  subscribe(
    actor: Id,
    send: (message: StreamMessage) => void,
    cursors?: GroupCursors | null,
  ): () => void {
    this.ensureActor(actor);
    const wanted: GroupCursors =
      cursors == null
        ? Object.fromEntries(this.storage.groupsOf(actor).map((group) => [group, null]))
        : cursors;

    const subscriber: Subscriber = { actor, send, groups: new Set() };
    const firstOfActor = ![...this.#subscribers].some((s) => s.actor === actor);
    this.#subscribers.add(subscriber);

    // §7.3 — HELLO IS ALWAYS FIRST on a stream.
    send(this.#hello(actor));

    // §13 — the newcomer gets the roster once; everyone else gets an O(1) diff.
    send({ kind: "presence", online: this.#online() });
    if (firstOfActor) {
      for (const other of this.#subscribers) {
        if (other !== subscriber) other.send({ kind: "presence", joined: actor });
      }
    }

    for (const [group, since] of Object.entries(wanted)) {
      if (!this.storage.isMember(group, actor)) {
        send({ kind: "group-gone", group });
        continue;
      }
      subscriber.groups.add(group);
      this.#catchUp(actor, group, since, send);
    }
    send({ kind: "synced" });

    return () => this.#unsubscribe(subscriber);
  }

  #online(): Id[] {
    return [...new Set([...this.#subscribers].map((s) => s.actor))];
  }

  #unsubscribe(subscriber: Subscriber): void {
    this.#subscribers.delete(subscriber);
    const lastOfActor = ![...this.#subscribers].some((s) => s.actor === subscriber.actor);
    if (lastOfActor) {
      for (const other of this.#subscribers) {
        other.send({ kind: "presence", left: subscriber.actor });
      }
    }
  }

  /**
   * SPEC §13 — fan an ephemeral payload. Never logged, never versioned. With
   * `about`, only subscribers whose read policy admits that subject receive it —
   * transient activity honors the same visibility as the data it concerns.
   */
  broadcast(actor: Id, payload: unknown, about?: Id): void {
    const aboutGroup = about === undefined ? undefined : this.storage.groupOf(about);
    const visible = (subscriberActor: Id): boolean => {
      if (about === undefined) return true;
      if (aboutGroup === undefined || !this.storage.isMember(aboutGroup, subscriberActor)) return false;
      if (!this.policy) return true;
      return canSeeSubject(this.storage, this.policy, subscriberActor, about);
    };
    const verdicts = new Map<Id, boolean>();
    for (const subscriber of this.#subscribers) {
      let ok = verdicts.get(subscriber.actor);
      if (ok === undefined) verdicts.set(subscriber.actor, (ok = visible(subscriber.actor)));
      if (ok) subscriber.send({ kind: "ephemeral", actor, payload });
    }
  }

  /**
   * §4.5 — no surviving subject may be left without a required field.
   *
   * Covers creates that omit one, updates that remove one, AND deletes of an entity
   * that something else required a ref to — referential integrity as a side effect
   * (delete a user and any todo still requiring `owner` blocks it: reassign or
   * delete the todos first). A fully deleted subject is exempt. `commit()` bypasses
   * this like everything else — migrations need to write transitional states.
   */
  #checkRequired(delta: Delta): string | null {
    const after = withDelta(this.storage, delta);
    const seen = new Set<string>();

    for (const [subject, predicate] of [...delta.removed, ...delta.added]) {
      const slash = predicate.indexOf("/");
      const entityName = slash === -1 ? "" : predicate.slice(0, slash);
      const key = `${subject}|${entityName}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const required = this.#required.get(entityName);
      if (!required || required.length === 0) continue;
      if (after.match([subject, undefined, undefined]).length === 0) continue;

      for (const requiredPredicate of required) {
        if (after.match([subject, requiredPredicate, undefined]).length === 0) {
          return `"${requiredPredicate}" is required — ${subject} cannot be left without it.`;
        }
      }
    }
    return null;
  }

  /**
   * Everything the fan-out needs, computed BEFORE the delta is applied.
   *
   * Per subscriber (§7.7): the delta's own triples — removed filtered by the
   * pre-state, added by the post-state — plus the §10.6 visibility diffs for every
   * subject whose policy context this delta touches.
   *
   * Three layers of sharing keep this O(distinct actors), not O(subscribers):
   * policy CONTEXTS are actor-independent, so one filter factory per state shares
   * one context cache across all actors; the per-subject before/after triple
   * lists are computed once; and the final visible delta is memoized per AUTHOR —
   * five hundred subscribers signed in as twenty users cost twenty evaluations.
   */
  #prepareFanOut(
    delta: Delta,
    subscribers: Subscriber[],
    group: Id,
    ackActor?: Id,
  ): { subscribers: [Subscriber, Delta][]; ackDelta?: Delta } {
    // A new subject's group isn't stored until apply. Treat it as this commit's
    // group. Facts owned by some other group stay out of this log's fan-out —
    // a move delivers them on the other group's stream instead.
    const ownedHere = (triple: Triple): boolean => {
      const owner = this.storage.groupOf(triple[0]);
      return owner === undefined || owner === group;
    };
    const see = (policyOk: boolean, triple: Triple): boolean =>
      ownedHere(triple) && (isSyncPredicate(triple[1]) || policyOk);

    if (!this.policy) {
      const visibleDelta = {
        added: delta.added.filter(ownedHere),
        removed: delta.removed.filter(ownedHere),
      };
      return {
        subscribers: subscribers.map((subscriber) => [subscriber, visibleDelta]),
        ...(ackActor !== undefined ? { ackDelta: visibleDelta } : {}),
      };
    }

    const post = withDelta(this.storage, delta);
    const affected = this.#affectedSubjects(delta, post);

    // Shared across every actor: filter factories (one fields cache per state)…
    const preFilterFor = createFilterFactory(this.storage, this.policy);
    const postFilterFor = createFilterFactory(post, this.policy);
    // …and the affected subjects' triples, listed once.
    const subjectTriples = [...affected].map((subject) => ({
      before: this.storage.match([subject, undefined, undefined]),
      after: post.match([subject, undefined, undefined]),
    }));

    const byActor = new Map<Id, Delta>();
    const visible = (actor: Id): Delta => {
      const cached = byActor.get(actor);
      if (cached) return cached;

      const preFilter = preFilterFor(actor);
      const postFilter = postFilterFor(actor);

      const added = new Map<string, Triple>();
      const removed = new Map<string, Triple>();
      for (const triple of delta.added) {
        if (see(postFilter(triple), triple)) added.set(tripleKey(triple), triple);
      }
      for (const triple of delta.removed) {
        if (see(preFilter(triple), triple)) removed.set(tripleKey(triple), triple);
      }

      for (const { before, after } of subjectTriples) {
        const visibleBefore = new Map(
          before.filter((t) => see(preFilter(t), t)).map((t) => [tripleKey(t), t] as const),
        );
        const visibleAfter = new Map(
          after.filter((t) => see(postFilter(t), t)).map((t) => [tripleKey(t), t] as const),
        );
        for (const [key, t] of visibleBefore) if (!visibleAfter.has(key)) removed.set(key, t);
        for (const [key, t] of visibleAfter) if (!visibleBefore.has(key)) added.set(key, t);
      }

      const result = { added: [...added.values()], removed: [...removed.values()] };
      byActor.set(actor, result);
      return result;
    };

    return {
      subscribers: subscribers.map((subscriber) => [subscriber, visible(subscriber.actor)]),
      ...(ackActor !== undefined ? { ackDelta: visible(ackActor) } : {}),
    };
  }

  /**
   * §10.6 — which subjects' VISIBILITY may this delta change?
   *
   * For each touched predicate, the policy's dependency map lists the ref paths
   * from a context root to that predicate. The empty path means the triple's own
   * subject; a non-empty one is walked BACKWARDS through the ref triples (in both
   * pre- and post-state, since the delta may add or remove the refs themselves).
   */
  #affectedSubjects(delta: Delta, post: Readable): Set<Id> {
    const affected = new Set<Id>();
    if (!this.policy) return affected;

    for (const [subject, predicate] of [...delta.added, ...delta.removed]) {
      const paths = this.policy.dependencies.get(predicate);
      if (!paths) continue;
      for (const path of paths) {
        let level = new Set<Id>([subject]);
        for (let i = path.length - 1; i >= 0; i--) {
          const refPredicate = path[i]!;
          const next = new Set<Id>();
          for (const mid of level) {
            for (const [s] of this.storage.match([undefined, refPredicate, { id: mid }]))
              next.add(s);
            for (const [s] of post.match([undefined, refPredicate, { id: mid }]))
              next.add(s);
          }
          level = next;
        }
        for (const root of level) affected.add(root);
      }
    }
    return affected;
  }



  /** Build a delta against server state — used for seeding (see demo/server/seed.ts). */
  transaction(): Transaction {
    return new Transaction(this.schema, this.storage);
  }

  /**
   * Commit a transaction directly, bypassing the wire — and therefore bypassing
   * both §9.1 and the policy (§10). Server-side writes only: seeding, migrations,
   * background jobs. Anything originating from a client must go through `transact`,
   * where the actor comes from the authenticated connection (§7.4).
   *
   * There is no connection here to derive an actor from, so the log records the
   * server itself — `"system"` — unless the write should be attributed differently.
   */
  commit(transaction: Transaction, actor: Id = "system", options?: { group?: Id }) {
    // Server-side transactions read the LIVE store, so their compiled delta is
    // already authoritative — no re-compile needed on this trusted path.
    const { delta } = transaction.build();
    if (actor !== "system") this.ensureActor(actor);
    const group = options?.group ?? this.#groupForCommit(delta, options?.group);
    this.storage.ensureGroup(group);
    return this.#writeRaw(group, delta, actor);
  }

  /**
   * Create a shared group. Private groups and the workspace group already exist;
   * they are not created here. Membership is a separate, server-only step.
   */
  createGroup(group: Id): void {
    if (isPrivateGroup(group) || group === WORKSPACE_GROUP) {
      throw new Error(`${group} is reserved.`);
    }
    this.storage.ensureGroup(group);
  }

  /**
   * Grant `actor` membership of `group` and mirror a `sync/member` fact into
   * their private group so a connected client learns about it and can join.
   * Clients cannot do this themselves.
   */
  addMember(group: Id, actor: Id): void {
    if (isPrivateGroup(group) && group !== privateGroupId(actor)) {
      throw new Error("A private group has exactly one member.");
    }
    this.ensureActor(actor);
    this.storage.ensureGroup(group);
    if (this.storage.isMember(group, actor)) return;
    this.storage.addMember(group, actor);
    if (group === privateGroupId(actor)) return;
    this.#writeRaw(
      privateGroupId(actor),
      { added: [[membershipSubject(actor, group), SYNC_MEMBER, { id: group }]], removed: [] },
      "system",
    );
  }

  /** Revoke membership. The actor's private log drops the fact; live streams are told. */
  removeMember(group: Id, actor: Id): void {
    if (group === privateGroupId(actor)) {
      throw new Error("The private group cannot be revoked.");
    }
    if (!this.storage.isMember(group, actor)) return;
    this.storage.removeMember(group, actor);
    const subject = membershipSubject(actor, group);
    const removed = this.storage.match([subject, SYNC_MEMBER, undefined]);
    if (removed.length > 0) {
      this.#writeRaw(privateGroupId(actor), { added: [], removed }, "system");
    }
    for (const subscriber of this.#subscribers) {
      if (subscriber.actor !== actor || !subscriber.groups.has(group)) continue;
      subscriber.groups.delete(group);
      subscriber.send({ kind: "group-gone", group });
    }
  }

  /**
   * Move a subject to another group. Members of the old group see a removal;
   * members of the new group see an addition. That is the whole move (§7.8).
   */
  moveSubject(subject: Id, toGroup: Id, actor: Id = "system"): void {
    const from = this.storage.groupOf(subject);
    if (from === undefined || from === toGroup) return;
    this.storage.ensureGroup(toGroup);
    const triples = this.storage.match([subject, undefined, undefined]);
    if (triples.length === 0) return;
    this.#writeRaw(from, { added: [], removed: triples }, actor);
    this.#writeRaw(toGroup, { added: triples, removed: [] }, actor);
  }

  /** Private group plus the workspace group. Idempotent. */
  ensureActor(actor: Id): void {
    const personal = privateGroupId(actor);
    this.storage.ensureGroup(personal);
    this.storage.addMember(personal, actor);
    this.storage.ensureGroup(WORKSPACE_GROUP);
    if (!this.storage.isMember(WORKSPACE_GROUP, actor)) {
      this.storage.addMember(WORKSPACE_GROUP, actor);
      this.#writeRaw(
        personal,
        {
          added: [[membershipSubject(actor, WORKSPACE_GROUP), SYNC_MEMBER, { id: WORKSPACE_GROUP }]],
          removed: [],
        },
        "system",
      );
    }
  }

  /**
   * §7.3 / §7.8 — after a commit, maybe persist a snapshot at this version,
   * then compact. The snapshot is written first so compaction can drop the log
   * it covers and no further.
   */
  #noteCommit(group: Id, version: number): void {
    const every = this.#snapshotEvery;
    if (every !== undefined && every > 0 && version % every === 0) this.#writeSnapshot(group);
    this.#compactIfDue(group, version);
  }

  /**
   * §7.3 — opportunistic compaction: once every `retainLog` commits, forget
   * entries at or below `version - retainLog`. Deterministic in the version.
   * The adapter refuses to move the floor above the newest cached snapshot.
   */
  #compactIfDue(group: Id, version: number): void {
    const retain = this.#retainLog;
    if (retain === undefined) return;
    if (version % retain === 0) this.storage.compact(group, version - retain);
  }

  /** Facts of `group` at its current version, stored as an immutable blob. */
  #writeSnapshot(group: Id): void {
    const snap = this.storage.snapshotGroup(group);
    this.storage.putSnapshot(group, snap.version, snap.triples);
  }

  /**
   * A long tail is cheaper to fold once into a snapshot than to ship on every
   * join. Skipped when a recent snapshot already covers the gap.
   */
  #maybeSnapshotForTail(group: Id, from: number): void {
    const limit = this.#snapshotTail;
    if (limit <= 0) return;
    const head = this.storage.groupVersion(group);
    if (head - from < limit) return;
    const latest = this.storage.latestSnapshot(group);
    if (latest && head - latest.version < limit) return;
    this.#writeSnapshot(group);
  }

  #send(outgoing: [Subscriber, Delta][], group: Id, version: number, actor: Id): void {
    for (const [subscriber, visible] of outgoing) {
      // An invisible commit still moves the group's cursor — but names no author.
      subscriber.send({
        kind: "delta",
        group,
        version,
        ...(isEmptyDelta(visible) ? {} : { actor }),
        delta: visible,
      });
    }
  }

  #subscribersFor(group: Id): Subscriber[] {
    return [...this.#subscribers].filter((subscriber) => subscriber.groups.has(group));
  }

  #hello(actor: Id): StreamMessage {
    return {
      kind: "hello",
      epoch: this.epoch,
      version: this.storage.version,
      schema: this.schemaHash,
      compatible: [...this.acceptedSchemas],
      actor,
      groups: this.storage.groupsOf(actor).map((id) => ({
        id,
        version: this.storage.groupVersion(id),
      })),
    };
  }

  /**
   * Facts this actor may hold right now: member of the subject's group, and —
   * inside that group — the optional per-fact policy. `sync/*` is readable to
   * members; it is how a private group advertises the other groups to join.
   */
  #visibleNow(actor: Id): (triple: Triple) => boolean {
    const groups = new Set(this.storage.groupsOf(actor));
    const policyFilter = this.policy
      ? createReadFilter(this.storage, this.policy, actor)
      : undefined;
    return (triple) => {
      const owner = this.storage.groupOf(triple[0]);
      if (owner === undefined || !groups.has(owner)) return false;
      if (!this.#isRetained(triple[0])) return false;
      if (isSyncPredicate(triple[1])) return true;
      return policyFilter ? policyFilter(triple) : true;
    };
  }

  /** Policy filter for a group's log. Membership was already checked. */
  #visibleInLog(actor: Id): ((triple: Triple) => boolean) | undefined {
    if (!this.policy) return undefined;
    const policyFilter = createReadFilter(this.storage, this.policy, actor);
    return (triple) => isSyncPredicate(triple[1]) || policyFilter(triple);
  }

  #resolveGroup(
    actor: Id,
    delta: Delta,
    requested?: Id,
  ): { group: Id } | { error: string } {
    const subjects = new Set<Id>();
    for (const [subject] of [...delta.added, ...delta.removed]) subjects.add(subject);
    const found = new Set<Id>();
    for (const subject of subjects) {
      const owner = this.storage.groupOf(subject);
      if (owner) found.add(owner);
    }
    if (found.size > 1) {
      return { error: `A transaction cannot span groups (${[...found].join(", ")}).` };
    }
    let group: Id;
    if (found.size === 1) {
      group = [...found][0]!;
      if (requested !== undefined && requested !== group) {
        return { error: `Those entities belong to ${group}, not ${requested}.` };
      }
    } else {
      group = requested ?? WORKSPACE_GROUP;
    }
    if (!this.storage.isMember(group, actor)) {
      return { error: `Not a member of ${group}.` };
    }
    return { group };
  }

  #groupForCommit(delta: Delta, requested?: Id): Id {
    if (requested) return requested;
    const found = new Set<Id>();
    for (const [subject] of [...delta.added, ...delta.removed]) {
      const owner = this.storage.groupOf(subject);
      if (owner) found.add(owner);
    }
    if (found.size === 1) return [...found][0]!;
    return WORKSPACE_GROUP;
  }

  #writeRaw(group: Id, delta: Delta, actor: Id) {
    if (isEmptyDelta(delta)) return null;
    const subs = this.#subscribersFor(group);
    const wire = this.#withRetention(delta);
    const fanOut = this.#prepareFanOut(wire, subs, group);
    this.#stripStaleAdds(fanOut.subscribers);
    const entry = this.storage.apply(delta, actor, group);
    if (!entry) return null;
    this.#noteCommit(group, entry.version);
    this.#send(fanOut.subscribers, group, entry.version, actor);
    return entry;
  }

  /**
   * Null cursor, a cursor below the cached snapshot, or a cursor the log no
   * longer covers: send a snapshot (cached if we have one) and the log after
   * that version. A cursor at or above the cache, still inside the log, gets
   * only the tail. Per-fact policy is applied at send time — the blob itself
   * is the whole group, identical for every member (§7.8).
   */
  #catchUp(
    actor: Id,
    group: Id,
    since: number | null,
    send: (message: StreamMessage) => void,
  ): void {
    this.#maybeSnapshotForTail(group, since ?? 0);
    const cached = this.storage.latestSnapshot(group);
    const logCovers = since !== null && this.storage.entriesSince(group, since) !== null;
    if (since !== null && logCovers && (cached === null || since >= cached.version)) {
      this.#replay(actor, group, since, send);
      return;
    }

    const cachedTailOk = cached !== null && this.storage.entriesSince(group, cached.version) !== null;
    if (cached && cachedTailOk && (since === null || since < cached.version || !logCovers)) {
      this.#sendSnapshot(actor, group, cached.version, cached.triples, send);
      this.#replay(actor, group, cached.version, send);
      return;
    }

    // No usable cache: fold the live triples once and keep the blob.
    const snap = this.storage.snapshotGroup(group);
    this.storage.putSnapshot(group, snap.version, snap.triples);
    this.#sendSnapshot(actor, group, snap.version, snap.triples, send);
    this.#replay(actor, group, snap.version, send);
  }

  /**
   * The cached blob is every fact in the group. Filter it here so two members
   * with different per-fact visibility do not share a wire image. A group with
   * no policy sends the blob unchanged — that is the one a CDN could serve.
   */
  #sendSnapshot(
    actor: Id,
    group: Id,
    version: number,
    triples: Triple[],
    send: (message: StreamMessage) => void,
  ): void {
    const policy = this.#visibleInLog(actor);
    const visible = triples.filter((triple) => {
      const owner = this.storage.groupOf(triple[0]);
      if (owner !== undefined && owner !== group) return false;
      if (!this.#isRetained(triple[0])) return false;
      return policy ? policy(triple) : true;
    });
    send({ kind: "snapshot", group, version, triples: visible });
  }

  #replay(
    actor: Id,
    group: Id,
    since: number,
    send: (message: StreamMessage) => void,
  ): void {
    const entries = this.storage.entriesSince(group, since);
    if (entries === null || entries.length === 0) return;
    this.#emitEntries(actor, group, entries, send);
  }

  #emitEntries(
    actor: Id,
    group: Id,
    entries: { version: number; actor: Id; delta: Delta }[],
    send: (message: StreamMessage) => void,
  ): void {
    const canRead = this.#visibleInLog(actor);
    for (const entry of entries) {
      const admit = (triple: Triple, added: boolean): boolean => {
        if (added && !this.#isRetained(triple[0])) return false;
        return canRead ? canRead(triple) : true;
      };
      const visible = {
        added: entry.delta.added.filter((triple) => admit(triple, true)),
        removed: entry.delta.removed.filter((triple) => admit(triple, false)),
      };
      send({
        kind: "delta",
        group,
        version: entry.version,
        ...(isEmptyDelta(visible) ? {} : { actor: entry.actor }),
        delta: visible,
      });
    }

    if (entries.length === 0 || (!this.policy && !this.retention)) return;
    const aggregate = {
      added: entries.flatMap((entry) => entry.delta.added),
      removed: entries.flatMap((entry) => entry.delta.removed),
    };
    const subjects = new Set<Id>(this.#affectedSubjects(aggregate, this.storage));
    for (const triple of [...aggregate.added, ...aggregate.removed]) subjects.add(triple[0]);
    const evict: Id[] = [];
    const refresh: Triple[] = [];
    for (const subject of subjects) {
      if (this.storage.groupOf(subject) !== group) continue;
      const readable = !this.policy || canSeeSubject(this.storage, this.policy, actor, subject);
      if (this.retention && !this.#isRetained(subject)) {
        // A removal in the tail means the client may already hold the entity.
        // Evict by id, not by value. A create that was stale from the start
        // has no removal, so its id stays unmentioned.
        if (readable && aggregate.removed.some((triple) => triple[0] === subject)) evict.push(subject);
        continue;
      }
      if (!readable) {
        evict.push(subject);
        continue;
      }
      if (!this.policy || !canRead) continue;
      for (const triple of this.storage.match([subject, undefined, undefined])) {
        if (canRead(triple) && this.#isRetained(triple[0])) refresh.push(triple);
      }
    }
    if (evict.length > 0 || refresh.length > 0) {
      send({ kind: "repair", group, evict, refresh: { added: refresh, removed: [] } });
    }
  }

  /**
   * Adjust a committed delta for retention, without touching the log. A subject
   * that goes stale is replaced by a removal of every fact it held. One that
   * becomes active is replaced by an addition of every fact it holds now.
   * Subjects that stay stale contribute nothing — other members never see the edit.
   */
  #withoutStaleAdds(delta: Delta): Delta {
    if (!this.retention) return delta;
    return {
      added: delta.added.filter((triple) => this.#isRetained(triple[0])),
      removed: delta.removed,
    };
  }

  #stripStaleAdds(subscribers: [Subscriber, Delta][]): void {
    if (!this.retention) return;
    for (const pair of subscribers) pair[1] = this.#withoutStaleAdds(pair[1]);
  }

  #withRetention(delta: Delta): Delta {
    if (!this.retention) return delta;
    const post = withDelta(this.storage, delta);
    const beforePass = new RetentionPass(this.storage, this.schema, this.retention, this.#retentionNow, this.#clockTypes);
    const afterPass = new RetentionPass(post, this.schema, this.retention, this.#retentionNow, this.#clockTypes);
    const seeds = new Set<Id>();
    for (const [subject] of [...delta.added, ...delta.removed]) seeds.add(subject);
    const seen = new Set<Id>();
    const queue = [...seeds];
    const subjects: Id[] = [];
    while (queue.length > 0) {
      const subject = queue.pop()!;
      if (seen.has(subject)) continue;
      seen.add(subject);
      subjects.push(subject);
      if (!this.#ruled.has(subjectEntityName(subject)) && !seeds.has(subject)) continue;
      for (const dep of subjectsPointingAt(this.storage, this.schema, this.#ruled, subject)) queue.push(dep);
      for (const dep of subjectsPointingAt(post, this.schema, this.#ruled, subject)) queue.push(dep);
    }

    const replace = new Set<Id>();
    const added = new Map<string, Triple>();
    const removed = new Map<string, Triple>();
    for (const subject of subjects) {
      const name = subjectEntityName(subject);
      if (!this.#ruled.has(name)) continue;
      const previously = this.#retained.get(subject);
      const was = previously ?? beforePass.isRetained(subject);
      const now = afterPass.isRetained(subject);
      this.#retained.set(subject, now);
      if (was === now) {
        if (!now) replace.add(subject);
        continue;
      }
      replace.add(subject);
      if (was && !now) {
        for (const triple of this.storage.match([subject, undefined, undefined])) {
          removed.set(tripleKey(triple), triple);
        }
      } else {
        // Full current facts, and drop whatever the pre-state held so a client
        // that pinned the stale entity replaces it instead of keeping both.
        for (const triple of this.storage.match([subject, undefined, undefined])) {
          removed.set(tripleKey(triple), triple);
        }
        for (const triple of post.match([subject, undefined, undefined])) {
          removed.delete(tripleKey(triple));
          added.set(tripleKey(triple), triple);
        }
      }
    }
    for (const triple of delta.added) {
      if (!replace.has(triple[0])) added.set(tripleKey(triple), triple);
    }
    for (const triple of delta.removed) {
      if (!replace.has(triple[0])) removed.set(tripleKey(triple), triple);
    }
    return { added: [...added.values()], removed: [...removed.values()] };
  }

  /**
   * The author of a write to a pinned stale entity still needs the new facts in
   * the ack. Everyone else's fan-out keeps the retention-adjusted delta.
   */
  #pinnedAck(actor: Id, pinned: Id[] | undefined, original: Delta, ack: Delta): Delta {
    if (!pinned || pinned.length === 0 || !this.retention) return ack;
    const post = withDelta(this.storage, original);
    const touched = new Set<Id>();
    for (const [subject] of [...original.added, ...original.removed]) touched.add(subject);
    const added = new Map(ack.added.map((triple) => [tripleKey(triple), triple] as const));
    const removed = new Map(ack.removed.map((triple) => [tripleKey(triple), triple] as const));
    const canRead = this.#visibleInLog(actor);
    for (const subject of pinned) {
      if (!touched.has(subject) || this.#isRetained(subject)) continue;
      const group = this.storage.groupOf(subject);
      if (!group || !this.storage.isMember(group, actor)) continue;
      for (const triple of this.storage.match([subject, undefined, undefined])) {
        if (!canRead || canRead(triple)) removed.set(tripleKey(triple), triple);
      }
      for (const triple of post.match([subject, undefined, undefined])) {
        if (canRead && !canRead(triple)) continue;
        removed.delete(tripleKey(triple));
        added.set(tripleKey(triple), triple);
      }
    }
    return { added: [...added.values()], removed: [...removed.values()] };
  }

  #isRetained(subject: Id): boolean {
    if (!this.retention || !this.#ruled.has(subjectEntityName(subject))) return true;
    const cached = this.#retained.get(subject);
    if (cached !== undefined) return cached;
    const pass = new RetentionPass(this.storage, this.schema, this.retention, this.#retentionNow, this.#clockTypes);
    const value = pass.isRetained(subject);
    this.#retained.set(subject, value);
    return value;
  }

  /**
   * Re-evaluate time-based retention at `now`. Deterministic for that clock.
   * The first call classifies which rules consult `daysAgo`; later calls skip
   * entity types that do not, and only walk dependents of a subject that
   * flipped (via the ref index, not a second full scan).
   *
   * Not a commit: stale facts stay in the store and the log. Live subscribers
   * get a `retention` message. A client that missed it heals on the next
   * snapshot, which is filtered with the same clock.
   */
  sweepRetention(now: number): { evict: Id[]; restore: Id[] } {
    this.#retentionNow = now;
    const evict: Id[] = [];
    const restore: Id[] = [];
    if (!this.retention) return { evict, restore };
    const types = this.#retentionClassified && this.#clockTypes.size > 0
      ? this.#clockTypes
      : new Set(this.retention.rules.keys());
    if (this.#retentionClassified && this.#clockTypes.size === 0) return { evict, restore };

    const flipped: { id: Id; retained: boolean; group: Id }[] = [];
    const consider = (subject: Id): void => {
      const name = subjectEntityName(subject);
      if (!this.#ruled.has(name)) return;
      const pass = new RetentionPass(this.storage, this.schema, this.retention, now, this.#clockTypes);
      const next = pass.isRetained(subject);
      const prev = this.#retained.get(subject);
      this.#retained.set(subject, next);
      if (prev === undefined || prev === next) return;
      const group = this.storage.groupOf(subject);
      if (!group) return;
      flipped.push({ id: subject, retained: next, group });
    };

    const seen = new Set<Id>();
    for (const [subject] of this.storage.snapshot().triples) {
      const name = subjectEntityName(subject);
      if (!types.has(name) || seen.has(subject)) continue;
      seen.add(subject);
      consider(subject);
    }
    const queue = flipped.map((flip) => flip.id);
    const queued = new Set(queue);
    while (queue.length > 0) {
      const subject = queue.pop()!;
      for (const dep of subjectsPointingAt(this.storage, this.schema, this.#ruled, subject)) {
        if (queued.has(dep)) continue;
        queued.add(dep);
        const before = flipped.length;
        consider(dep);
        if (flipped.length !== before) queue.push(dep);
      }
    }
    this.#retentionClassified = true;

    const byGroup = new Map<Id, typeof flipped>();
    for (const flip of flipped) {
      const list = byGroup.get(flip.group) ?? [];
      list.push(flip);
      byGroup.set(flip.group, list);
      if (flip.retained) restore.push(flip.id);
      else evict.push(flip.id);
    }
    for (const [group, flips] of byGroup) {
      for (const subscriber of this.#subscribersFor(group)) {
        const readable = (subject: Id) =>
          !this.policy || canSeeSubject(this.storage, this.policy, subscriber.actor, subject);
        const canRead = this.#visibleInLog(subscriber.actor);
        const gone = flips.filter((flip) => !flip.retained && readable(flip.id)).map((flip) => flip.id);
        const back: Triple[] = [];
        for (const flip of flips) {
          if (!flip.retained || !readable(flip.id)) continue;
          for (const triple of this.storage.match([flip.id, undefined, undefined])) {
            if (!canRead || canRead(triple)) back.push(triple);
          }
        }
        if (gone.length === 0 && back.length === 0) continue;
        subscriber.send({ kind: "retention", group, evict: gone, restore: back });
      }
    }
    return { evict, restore };
  }

  /**
   * One entity, including when retention has made it stale. Group membership
   * and per-fact policy still apply — an invisible subject is an empty result,
   * same as a missing one. `retained` tells the client whether the stream will
   * keep the facts or the pin has to.
   */
  pin(actor: Id, subject: Id): { triples: Triple[]; group: Id | null; retained: boolean } {
    this.ensureActor(actor);
    const group = this.storage.groupOf(subject) ?? null;
    if (!group || !this.storage.isMember(group, actor)) {
      return { triples: [], group: null, retained: false };
    }
    const canRead = this.#visibleInLog(actor);
    const triples = this.storage.match([subject, undefined, undefined]).filter((triple) =>
      canRead ? canRead(triple) : true,
    );
    if (triples.length === 0) return { triples: [], group, retained: false };
    return { triples, group, retained: this.#isRetained(subject) };
  }
}
