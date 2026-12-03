/**
 * Function mutations. The same async function runs optimistically on the client
 * and, later, inside one transaction on the server. The client sends the hash,
 * the args, and a seed — never the source.
 *
 * `db.now()` and `db.id()` read the seed, so a run that takes the same path
 * mints the same values on both sides. If the server saw different data, its
 * delta and its subject snapshots win and the client rebases.
 */

import { fieldsWriteAllowed, writeAllows } from "./access.ts";
import { collabPlainText } from "./collab.ts";
import { hashText, type QueryCtx } from "./fnquery.ts";
import type { ValueOfField } from "./query.ts";
import type { MutateMessage } from "./protocol.ts";
import {
  collectionName,
  eachField,
  entityName,
  predicateOf,
  subjectEntityName,
  type AnyFieldBuilder,
  type AppSchema,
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

export type MutationRow<E extends EntityDef> = { readonly id: string } & {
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

type Writable<B> = B extends FieldBuilder<"ref", boolean, boolean, unknown> ? Ref | Id : ValueOfField<B>;

/** A patch. A ref accepts the caller's id, which is a string, or a `{ id }`. */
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
 * What a mutation is allowed to do. Reads see the store plus this run's own
 * writes. `now` and `id` are pure functions of the seed.
 */
export type MutDb = {
  get<E extends EntityDef>(id: Ref<E> | Id): Promise<MutationRow<E> | null>;
  set<E extends EntityDef>(id: Ref<E> | Id, patch: PatchOf<E>): Promise<void>;
  remove(id: Ref | Id): Promise<void>;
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

type SchemaEntities<S> = S extends AppSchema<infer Es> ? Es : S;

type MutModels<Es> = {
  [K in keyof Es as string extends K ? never : number extends K ? never : Collection<K & string>]: Es[K] extends EntityDef
    ? MutModel<Es[K]>
    : never;
};

type MutModel<E extends EntityDef> = {
  get(id: Ref<E> | Id): Promise<MutationRow<E> | null>;
  update(id: Ref<E> | Id, patch: PatchOf<E>): Promise<void>;
  create(data: PatchOf<E> & Record<string, unknown>): Promise<Ref<E>>;
  remove(id: Ref<E> | Id): Promise<void>;
};

/** `db` in a mutation: `db.issues.update`, plus `db.now()` and `db.id()`. */
export type MutSets<Es extends Entities = Entities> = MutDb & MutModels<Es>;

type MutFn<S extends AppSchema<any>, Args extends object, Result> = (
  db: MutSets<SchemaEntities<S>>,
  ctx: QueryCtx,
  args: Args,
) => Result | Promise<Result>;

/**
 * `Mutation.from(schema)(async (db, { me }, args) => db.issues.update(...))`.
 * The schema value types `db` and is not read. `me` is the signed-in caller.
 */
export const Mutation = {
  from<S extends AppSchema<any>>(schema: S) {
    void schema;
    return <Args extends object, Result>(
      fn: MutFn<S, Args, Result>,
      hash?: string,
    ): FunctionMutation<Args, Result, MutSets<SchemaEntities<S>>> => new FunctionMutation(fn, hash);
  },
};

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
      throw new Error(`Registry entry "${hash}" is not a Mutation.from() function.`);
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
  schema: AppSchema;
  seed: MutationSeed;
  /** The connection's caller. Writes are checked against the rules when this is set. */
  actor?: Id;
  visible?: (subject: Id) => boolean;
}): Promise<ExecutedMutation> {
  const subjects = new Set<Id>();
  let minted = 0;
  const tx = new Transaction(options.schema.flat, options.store);
  const db: MutDb = {
    async get(id) {
      const subject = subjectOf(id);
      subjects.add(subject);
      if (options.visible && !options.visible(subject)) return null;
      const view = withDelta(options.store, tx.build().delta);
      return rowFrom(view, options.schema, subject);
    },
    async set(id, patch) {
      const subject = subjectOf(id);
      subjects.add(subject);
      const name = subjectEntityName(subject);
      const entity = options.schema.entities[name];
      if (!entity) throw new MutationRejected("invalid", `No entity named "${name}".`);
      const draft = tx.edit(entity, subject) as unknown as Record<string, unknown>;
      for (const [field, value] of Object.entries(patch)) {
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
    async remove(id) {
      const subject = subjectOf(id);
      subjects.add(subject);
      tx.delete(subject);
    },
    now() {
      return options.seed.now;
    },
    id(entity) {
      const id = `${entityName(entity)}_${options.seed.nonce}_${minted++}`;
      subjects.add(id);
      return { id } as Ref<typeof entity>;
    },
  };

  for (const [name, entity] of Object.entries(options.schema.entities)) {
    const model = collectionName(name);
    (db as unknown as Record<string, unknown>)[model] = {
      get: (id: Ref | Id) => db.get(id as Ref<EntityDef>),
      update: (id: Ref | Id, patch: PatchOf<EntityDef>) => db.set(id as Ref<EntityDef>, patch),
      create: async (data: PatchOf<EntityDef>) => {
        const id = db.id(entity);
        await db.set(id, data);
        return id;
      },
      remove: (id: Ref | Id) => db.remove(id),
    };
  }

  let returned: unknown;
  try {
    returned = await options.mutation.fn(db as never, { me: options.actor ?? "" }, options.args as never);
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
  if (options.actor) {
    const after = withDelta(options.store, built.delta);
    const deleted = new Set<Id>();
    for (const operation of built.operations) {
      if (operation.op === "delete") deleted.add(operation.subject);
    }
    const fieldsBySubject = new Map<Id, Set<string>>();
    for (const triple of [...built.delta.added, ...built.delta.removed]) {
      const slash = triple[1].indexOf("/");
      if (slash === -1) continue;
      let fields = fieldsBySubject.get(triple[0]);
      if (!fields) fieldsBySubject.set(triple[0], (fields = new Set()));
      fields.add(triple[1].slice(slash + 1));
    }
    for (const subject of deleted) {
      const entity = options.schema.entities[subjectEntityName(subject)];
      if (!entity) continue;
      if (!writeAllows(options.store, entity, options.actor, subject)) {
        throw new MutationRejected("access", `Not allowed to write ${subject}.`);
      }
    }
    for (const [subject, fields] of fieldsBySubject) {
      if (deleted.has(subject)) continue;
      const entity = options.schema.entities[subjectEntityName(subject)];
      if (!entity) continue;
      if (!fieldsWriteAllowed(after, entity, options.actor, subject, [...fields])) {
        throw new MutationRejected("access", `Not allowed to write ${subject}.`);
      }
    }
  }
  return { result, operations: built.operations, delta: built.delta, subjects: [...subjects] };
}

/** Post-state write check for one subject. A missing entity is a rejection. */
export function subjectWriteAllowed(
  store: Readable,
  schema: AppSchema,
  actor: Id,
  subject: Id,
): boolean {
  const entity = schema.entities[subjectEntityName(subject)];
  if (!entity) return false;
  return writeAllows(store, entity, actor, subject);
}

function subjectOf(id: Ref | Id): Id {
  return typeof id === "string" ? id : id.id;
}

function rowFrom<E extends EntityDef>(store: Readable, schema: AppSchema, subject: Id): MutationRow<E> | null {
  const triples = store.match([subject, undefined, undefined]);
  if (triples.length === 0) return null;
  const name = subjectEntityName(subject);
  const entity = schema.entities[name];
  if (!entity) throw new MutationRejected("invalid", `No entity named "${name}".`);
  const row: Record<string, unknown> = { id: subject };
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
