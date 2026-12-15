/**
 * Function mutations. The same async function runs optimistically on the client
 * and, later, inside one transaction on the server. The client sends the hash,
 * the args, and a seed — never the source.
 *
 * `db.id()` reads the seed's nonce, so a run that takes the same path mints
 * the same ids on both sides. `db.now()` is the server's clock on the server:
 * a client's clock can be wrong, or changed on purpose, and the time a
 * mutation writes is shared data. The client's run uses the seed's time for
 * its optimistic paint, and the ack replaces it. If the server saw different
 * data, its delta and its subject snapshots win and the client rebases.
 */

import { checkRoleWrite, rowMatches } from "./access.ts";
import { callerActor, isActorPredicate, isActorSubject } from "./actor.ts";
import { collabPlainText } from "./collab.ts";
import { hashText, type QueryCtx, type QueryWhere } from "./fnquery.ts";
import type { ValueOfField } from "./result.ts";
import type { MutateMessage } from "./protocol.ts";
import {
  collectionName,
  eachField,
  entityName,
  predicateOf,
  subjectEntityName,
  type AnyFieldBuilder,
  type BuiltSchema,
  type Collection,
  type EntityDef,
  type Entities,
  FieldBuilder,
  type FieldType,
} from "./schema.ts";
import { withDelta } from "./store.ts";
import { Transaction } from "./transaction.ts";
import type { Delta, Id, Readable, Ref, Triple } from "./types.ts";
import type { Operation } from "./protocol.ts";

export class MutationRejected extends Error {
  constructor(
    readonly code: "access" | "failed" | "invalid" | "unknown_mutation" | "schema_mismatch",
    message: string,
  ) {
    super(message);
    this.name = "MutationRejected";
  }
}

export type MutationSeed = { now: number; nonce: string };

export type MutationRow<E extends EntityDef> = { readonly _id: string } & {
  [K in keyof E as E[K] extends AnyFieldBuilder ? K : never]: E[K] extends FieldBuilder<
    FieldType,
    true,
    boolean,
    unknown
  >
    ? ValueOfField<E[K]>[]
    : E[K] extends FieldBuilder<FieldType, false, true, unknown>
      ? ValueOfField<E[K]> | undefined
      : ValueOfField<E[K]>;
};

type RefInput = Id | { readonly _id: string; readonly [key: string]: unknown };

type Writable<B> = B extends FieldBuilder<"ref", boolean, boolean, unknown> ? RefInput : ValueOfField<B>;

/** A patch. A ref accepts an id string or any object whose `_id` is that id. Only the id is stored. */
type PatchOf<E extends EntityDef> = Partial<{
  [K in keyof E as E[K] extends AnyFieldBuilder ? K : never]: E[K] extends FieldBuilder<
    FieldType,
    true,
    boolean,
    unknown
  >
    ? Writable<E[K]>[]
    : Writable<E[K]>;
}>;

/**
 * The seed half of a mutation's `db`. Rows are read and written through the
 * models (`db.issues.get`, `.update`, `.create`, `.remove`), the same names a
 * query uses. `id` is a pure function of the seed; `now` is the server's
 * clock on the server and the seed's time in the client's optimistic run.
 */
export type MutDb = {
  now(): number;
  id<E extends EntityDef>(entity: E): Ref<E>;
};

export class FunctionMutation<Args extends object, Result, Db = MutDb> {
  readonly kind = "function-mutation" as const;
  readonly fn: (db: Db, ctx: QueryCtx, args: Args) => Result | Promise<Result>;
  hash: string;

  constructor(fn: (db: Db, ctx: QueryCtx, args: Args) => Result | Promise<Result>, hash?: string) {
    this.fn = fn;
    this.hash = hash ?? hashText(fn.toString());
  }

  stamp(hash: string): void {
    this.hash = hash;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
// The db type parameter is contravariant. `any` lets every schema's mutation
// sit in one registry and be passed to `client.mutate`.
export type AnyFunctionMutation = FunctionMutation<any, any, any>;

type MutModels<Es> = {
  [K in keyof Es as string extends K
    ? never
    : number extends K
      ? never
      : K extends "$actor"
        ? never
        : Collection<K & string>]: Es[K] extends EntityDef ? MutModel<Es[K]> : never;
};

type MutModel<E extends EntityDef> = {
  get(id: RefInput): Promise<MutationRow<E> | null>;
  /**
   * The rows that match, as they are in this run: earlier writes included,
   * rows the caller may not read left out. The same operators as a query's
   * where. Mutations run one at a time per workspace, so what this counts
   * cannot change before the run's writes commit.
   */
  where(filter: QueryWhere<E>): Promise<MutationRow<E>[]>;
  update(id: RefInput, patch: PatchOf<E>): Promise<void>;
  create(data: PatchOf<E> & Record<string, unknown>): Promise<Ref<E>>;
  remove(id: RefInput): Promise<void>;
};

/** `db` in a mutation: `db.issues.update`, plus `db.now()` and `db.id()`. */
export type MutSets<Es extends Entities = Entities> = MutDb & MutModels<Es>;

export function isFunctionMutation(value: unknown): value is FunctionMutation<object, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: string }).kind === "function-mutation"
  );
}

export type MutationRegistry = {
  get(hash: string): AnyFunctionMutation | undefined;
};

/** Same contract as `defineRegistry`, for mutations. */
export function defineMutations(
  entries: Record<string, AnyFunctionMutation>,
  options?: { previous?: Record<string, AnyFunctionMutation> },
): MutationRegistry {
  const map = new Map<string, AnyFunctionMutation>();
  const add = (hash: string, fn: AnyFunctionMutation, stamp: boolean) => {
    if (!isFunctionMutation(fn)) {
      throw new Error(`Registry entry "${hash}" is not an app.mutation() function.`);
    }
    if (stamp) fn.stamp(hash);
    if (map.has(hash)) throw new Error(`Duplicate function mutation hash "${hash}".`);
    map.set(hash, fn);
  };
  for (const [hash, fn] of Object.entries(entries)) add(hash, fn, true);
  for (const [hash, fn] of Object.entries(options?.previous ?? {})) {
    if (!map.has(hash)) add(hash, fn, false);
  }
  return {
    get(hash: string) {
      return map.get(hash);
    },
  };
}

export type ExecutedMutation = {
  result: unknown;
  operations: Operation[];
  delta: Delta;
  /** Every subject the function read, wrote, or minted. */
  subjects: Id[];
};

export function assertSeed(seed: MutateMessage["seed"]): MutationSeed {
  if (
    !seed ||
    typeof seed.now !== "number" ||
    !Number.isFinite(seed.now) ||
    typeof seed.nonce !== "string" ||
    !/^[0-9a-f]{1,16}$/.test(seed.nonce)
  ) {
    throw new MutationRejected("invalid", "A mutation seed needs a finite now and a hex nonce.");
  }
  return seed;
}

/**
 * Run one mutation against `store`. `visible` hides a subject the caller may
 * not read (the server). The client omits it: its store is already filtered.
 */
export async function executeMutation(options: {
  mutation: AnyFunctionMutation;
  args: object;
  store: Readable;
  schema: BuiltSchema;
  seed: MutationSeed;
  /**
   * What `db.now()` returns. The server passes its own clock; the client
   * leaves it out and paints with the seed's time.
   */
  now?: number;
  /** The connection's caller. Writes are checked against the rules when this is set. */
  actorId?: Id;
  visible?: (subject: Id) => boolean;
}): Promise<ExecutedMutation> {
  const subjects = new Set<Id>();
  let minted = 0;
  const tx = new Transaction(options.schema.flat, options.store);
  const rows = {
    async get(id: RefInput) {
      const subject = subjectOf(id);
      subjects.add(subject);
      if (options.visible && !options.visible(subject)) return null;
      const view = withDelta(options.store, tx.build().delta);
      return rowFrom(view, options.schema, subject);
    },
    async where(entity: EntityDef, name: string, given: Record<string, unknown>) {
      const view = withDelta(options.store, tx.build().delta);
      // A ref may be given as its id: the store holds it as { _id }.
      const filter: Record<string, unknown> = {};
      for (const [field, expected] of Object.entries(given)) {
        const builder = entity[field];
        const isRefField = builder instanceof FieldBuilder && builder.field.type === "ref";
        filter[field] = isRefField && typeof expected === "string" ? { _id: expected } : expected;
      }
      const prefix = `${name}_`;
      const ids = new Set<Id>();
      // An equality on a field narrows by its index; otherwise every row of the model.
      const indexed = Object.entries(filter).find(([field, expected]) => {
        const builder = entity[field];
        return builder instanceof FieldBuilder && indexable(expected);
      });
      if (indexed) {
        const [field, expected] = indexed;
        const value = typeof expected === "object" && expected !== null ? { _id: (expected as { _id: string })._id } : expected;
        for (const [subject] of view.match([undefined, predicateOf(entity, field), value as never])) ids.add(subject);
      } else {
        for (const [field] of eachField(entity)) {
          for (const [subject] of view.match([undefined, predicateOf(entity, field), undefined])) ids.add(subject);
        }
      }
      const rows: MutationRow<EntityDef>[] = [];
      for (const subject of [...ids].sort()) {
        if (!subject.startsWith(prefix)) continue;
        if (options.visible && !options.visible(subject)) continue;
        if (!rowMatches(view, entity, subject, filter)) continue;
        subjects.add(subject);
        const row = rowFrom(view, options.schema, subject);
        if (row) rows.push(row);
      }
      return rows;
    },
    async set(id: RefInput, patch: Record<string, unknown>) {
      const subject = subjectOf(id);
      subjects.add(subject);
      const name = subjectEntityName(subject);
      const entity = options.schema.entities[name];
      if (!entity) throw new MutationRejected("invalid", `No entity named "${name}".`);
      const draft = tx.edit(entity, subject) as unknown as Record<string, unknown>;
      for (const [field, value] of Object.entries(patch)) {
        if (field === "_id") throw new MutationRejected("invalid", "The id is assigned by the system.");
        if (value === undefined) continue;
        const builder = entity[field];
        if (!(builder instanceof FieldBuilder)) {
          throw new MutationRejected("invalid", `${name} has no field "${field}".`);
        }
        if (builder.field.type === "collab") {
          throw new MutationRejected(
            "invalid",
            `${name}.${field} is collaborative text — send a CRDT update, don't set it.`,
          );
        }
        if (builder.field.multiple) {
          if (!Array.isArray(value)) {
            throw new MutationRejected("invalid", `${name}.${field} is a list.`);
          }
          const list = draft[field] as {
            length: number;
            [index: number]: unknown;
            push: (...items: unknown[]) => void;
            remove: (item: unknown) => void;
          };
          const current: unknown[] = [];
          for (let index = 0; index < list.length; index++) current.push(list[index]);
          for (const item of current) list.remove(item);
          for (const item of value) list.push(item);
        } else {
          draft[field] = value;
        }
      }
    },
    async remove(id: RefInput) {
      const subject = subjectOf(id);
      subjects.add(subject);
      tx.delete(subject);
    },
  };
  const db: MutDb = {
    now() {
      return options.now ?? options.seed.now;
    },
    id(entity) {
      const id = `${entityName(entity)}_${options.seed.nonce}_${minted++}`;
      subjects.add(id);
      return { _id: id } as Ref<typeof entity>;
    },
  };

  for (const [name, entity] of Object.entries(options.schema.entities)) {
    if (name === "$actor") continue;
    const model = collectionName(name);
    // `db.issues.update(userId, …)` would write a user. Each model only takes its own ids.
    const own = (id: RefInput): RefInput => {
      const subject = subjectOf(id);
      if (subjectEntityName(subject) !== name) {
        throw new MutationRejected("invalid", `${subject} is not a ${name}.`);
      }
      return id;
    };
    (db as unknown as Record<string, unknown>)[model] = {
      get: (id: RefInput) => rows.get(own(id)),
      where: (filter: Record<string, unknown>) => rows.where(entity, name, filter),
      update: (id: RefInput, patch: Record<string, unknown>) => rows.set(own(id), patch),
      create: async (data: Record<string, unknown>) => {
        const id = db.id(entity);
        // The id comes from the client's seed. One that already names a row
        // would turn this create into an overwrite of it.
        const view = withDelta(options.store, tx.build().delta);
        if (view.match([id._id, undefined, undefined]).length > 0) {
          throw new MutationRejected("invalid", `${id._id} already exists. A create mints a new id.`);
        }
        await rows.set(id, data);
        return id;
      },
      remove: (id: RefInput) => rows.remove(own(id)),
    };
  }

  let returned: unknown;
  try {
    returned = await options.mutation.fn(
      db as never,
      { actor: callerActor(options.store, options.schema.entities, options.actorId) },
      options.args as never,
    );
  } catch (cause) {
    if (cause instanceof MutationRejected) throw cause;
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new MutationRejected("failed", detail);
  }
  let result: unknown = returned === undefined ? null : returned;
  try {
    result = JSON.parse(JSON.stringify(result)) as unknown;
  } catch {
    throw new MutationRejected("invalid", "A mutation must return JSON.");
  }
  const built = tx.build();
  if ([...built.delta.added, ...built.delta.removed].some((triple) => isActorSubject(triple[0]) || isActorPredicate(triple[1]))) {
    throw new MutationRejected("access", "Clients cannot write $actor.");
  }
  if (options.actorId) {
    // The same check the server makes, so a write the server would refuse
    // fails here before it paints. The server's answer is still the one kept.
    const deleted = new Set<Id>();
    for (const operation of built.operations) {
      if (operation.op === "delete") deleted.add(operation.subject);
    }
    const reason = checkRoleWrite(options.store, options.schema.entities, options.actorId, built.delta, deleted);
    if (reason) throw new MutationRejected("access", reason);
  }
  return { result, operations: built.operations, delta: built.delta, subjects: [...subjects] };
}

function subjectOf(id: Ref | Id | { readonly _id: string }): Id {
  return typeof id === "string" ? id : id._id;
}

/** A plain value, or a ref given as an id object: something the attribute-value index can look up. */
function indexable(expected: unknown): boolean {
  if (typeof expected === "string" || typeof expected === "number" || typeof expected === "boolean") return true;
  if (typeof expected !== "object" || expected === null || Array.isArray(expected)) return false;
  const keys = Object.keys(expected);
  return keys.length === 1 && keys[0] === "_id" && typeof (expected as { _id: unknown })._id === "string";
}

function rowFrom<E extends EntityDef>(store: Readable, schema: BuiltSchema, subject: Id): MutationRow<E> | null {
  const triples = store.match([subject, undefined, undefined]);
  if (triples.length === 0) return null;
  const name = subjectEntityName(subject);
  const entity = schema.entities[name];
  if (!entity) throw new MutationRejected("invalid", `No entity named "${name}".`);
  const row: Record<string, unknown> = { _id: subject };
  for (const [field, builder] of eachField(entity)) {
    const values = triples.filter((triple) => triple[1] === predicateOf(entity, field)).map((triple) => triple[2]);
    if (builder.field.type === "collab") {
      const stored = values[0];
      row[field] = collabPlainText(typeof stored === "string" ? stored : undefined);
      continue;
    }
    row[field] = builder.field.multiple ? values : values[0];
  }
  return row as MutationRow<E>;
}

export function subjectSnapshot(store: Readable, subjects: readonly Id[]): Triple[] {
  const out: Triple[] = [];
  for (const subject of subjects) out.push(...store.match([subject, undefined, undefined]));
  return out;
}
