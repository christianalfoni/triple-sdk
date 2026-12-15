/**
 * SPEC §4 — Schema.
 *
 * Entities, not bare predicates. An entity is JUST its fields — a plain object —
 * and its name is the key it is registered under in `build`, stated exactly
 * once. The namespaced predicate (`todo/text`) is GENERATED for the triple layer,
 * which is unchanged underneath (§1–§3).
 *
 *   const AppSchema = Schema.configure();
 *   const User = AppSchema.from({ name: Schema.string() });
 *   const Team = AppSchema.from({ member: Schema.ref(User).multiple() });
 *   const Todo = AppSchema.from({
 *     text: Schema.string(),
 *     owner: Schema.ref(User),      // a ref KNOWS its target entity
 *     team: Schema.ref(Team),
 *   });
 *   const app = AppSchema.build({ user: User, team: Team, todo: Todo });
 *
 * The schema is configured first (`actor`, when the app has callers), models are
 * derived from it with `from`, and `build` assembles them. `build` STAMPS each
 * entity with its key (a hidden symbol property), which is how `db.todos` reads
 * and `tx.edit(Todo, …)` know the predicate namespace without being handed the
 * registry — see `entityName`.
 *
 * `Schema.ref(User)` carries the target in the type, which is what lets query
 * selections and policy contexts nest with bare keys (§6.5) — nesting into `team`
 * knows it lands on Team.
 *
 * Mutual references use the thunk form — `Schema.ref(() => B)` — resolved
 * lazily, with interface annotations breaking the TYPE cycle (§4.4).
 */

import type { FunctionQuery, QuerySets, QueryWhere } from "./fnquery.ts";
import type { FunctionMutation, MutSets } from "./fnmutate.ts";
import type { Id, Value } from "./types.ts";
import type { ValueOfField } from "./result.ts";

export type FieldType = "string" | "number" | "boolean" | "ref" | "object" | "collab";

/**
 * §4.7 — the runtime shape of an object field's members, carried on the Field so
 * writes validate against it and the SCHEMA HASH sees it (a shape change is a
 * generation change — the migration machinery must notice). No `multiple`, no
 * refs: an object value has no identity and no triple cardinality inside.
 */
export type ObjectMemberField = {
  type: Exclude<FieldType, "ref"> | readonly Exclude<FieldType, "ref">[];
  optional: boolean;
  shape?: Record<string, ObjectMemberField>;
  /** `Schema.oneOf` members: the only strings allowed. */
  values?: readonly string[];
};

/**
 * What the triple layer sees for one predicate: just enough to decide replace vs
 * append (§4.1). The entity structure above it is a schema-level veneer.
 */
export type Field = {
  /** A single type, or the members of a `Schema.union`. */
  type: FieldType | readonly FieldType[];

  /** §4.7 — present exactly when `type` is "object": the members' shape. */
  shape?: Record<string, ObjectMemberField>;

  /**
   * §4.8 — a `Schema.oneOf("admin", "member")` field: a string whose only
   * legal values are these. Runtime data, like `shape`: writes validate against
   * it and the schema hash sees it, so adding a value is a generation change.
   */
  values?: readonly string[];

  /**
   * Can this (subject, predicate) pair hold more than one value?
   *
   * The store itself does not enforce this — nothing stops two triples sharing a
   * subject and predicate. It is read by `Transaction` (what a write emits), the
   * query executor (array vs scalar), and §9.1 (server-side replace):
   *
   *                     multiple: false          multiple: true
   *   Write (§9)        .set() — replaces        .add() — appends
   *   Read (§6.3)       value or undefined       array, empty if absent
   *   Conflict (§8.3)   last write wins          set union
   */
  multiple: boolean;

  /**
   * May this field be absent (SPEC §4.5)?
   *
   * Fields are REQUIRED by default: their result type claims presence (`string`,
   * not `string | undefined`), and the server enforces it — a write that would
   * leave a required field absent on a surviving subject is rejected. `.optional()`
   * opts a field out of both.
   *
   * Policy contexts ignore this and stay lenient (§10.2): a rule may be looking at
   * a pre-create state where nothing exists yet.
   */
  optional: boolean;
};

/** The flat, per-predicate view (`"todo/text" → Field`) the runtime layers consume. */
export type Schema = Record<string, Field>;

/**
 * One field, mid-construction. Immutable: `.multiple()` returns a NEW builder, so a
 * builder held in a variable can be reused without one call site changing another.
 *
 * `R` is the ref's target entity — `never` for scalars — and is what selection and
 * policy-context types recurse through.
 */
export class FieldBuilder<
  T extends FieldType,
  M extends boolean,
  O extends boolean,
  R = never,
  L = unknown,
> {
  /**
   * Type-level anchor for T, which `field.type` no longer carries exactly (a union
   * stores its members as an array). Without a structural anchor the parameter
   * would be phantom, and conditional types could not tell builders apart.
   */
  declare readonly valueKind?: T;
  /** §4.8 — anchor for L, the literal union of a `Schema.oneOf`; `unknown` = no narrowing. */
  declare readonly literal?: L;

  constructor(
    readonly field: {
      type: FieldType | readonly FieldType[];
      multiple: M;
      optional: O;
      /** §4.7 — object fields carry their members' shape. */
      shape?: Record<string, ObjectMemberField>;
      /** §4.8 — oneOf fields carry their allowed values. */
      values?: readonly string[];
    },
    /** The ref's target — possibly a THUNK for mutual references (§4.4). Read
     * through `refTarget`, never directly. */
    readonly target?: R | (() => R),
  ) {}

  /** This field may hold many values. Writes append instead of replacing. */
  multiple(): FieldBuilder<T, true, O, R, L> {
    return new FieldBuilder({ ...this.field, multiple: true }, this.target);
  }

  /**
   * This field may be absent: results type it `| undefined` and the server stops
   * enforcing its presence (§4.5). Meaningless on `.multiple()` fields — an empty
   * array already expresses absence.
   */
  optional(): FieldBuilder<T, M, true, R, L> {
    return new FieldBuilder({ ...this.field, optional: true }, this.target);
  }
}

export type AnyFieldBuilder = FieldBuilder<FieldType, boolean, boolean, unknown>;

/**
 * A reverse relation. Nothing is stored. `Schema.many(() => Member, "team")`
 * is the rows of Member whose `team` is this row, which is the index that
 * field already has.
 */
export class ManyBuilder<E, FK extends string = string> {
  /** Type-level anchors so two many-relations are not identical. */
  declare readonly entity?: E;
  declare readonly fk?: FK;

  constructor(
    readonly target: E | (() => E),
    readonly field: FK,
  ) {}
}

export type AnyMany = ManyBuilder<EntityDef, string>;

export function isMany(value: unknown): value is AnyMany {
  return value instanceof ManyBuilder;
}

/** The model a many-relation points at, resolving the thunk. */
export function manyTarget(builder: AnyMany): EntityDef {
  const raw = builder.target;
  return typeof raw === "function" ? (raw as () => EntityDef)() : (raw as EntityDef);
}

/** The value types a union's members produce, e.g. `string | number`. */
type UnionOf<Members extends readonly AnyFieldBuilder[]> =
  Members[number] extends FieldBuilder<infer T, boolean, boolean, unknown>
    ? T
    : never;

/**
 * What may live INSIDE a `Schema.object`: one primitive each. No refs, no
 * nested objects, no lists. The value is one triple and is replaced whole.
 */
export type ObjectShape = Record<
  string,
  FieldBuilder<"string" | "number" | "boolean", false, boolean, unknown, unknown>
>;

/**
 * One entity: its fields, plus a many-relation or the non-enumerable
 * `.roles()` / `.rules()` chain. The NAME is the key in `build` (§4.6).
 */
export type EntityDef = Record<string, AnyFieldBuilder | AnyMany | ((...args: any[]) => any)>;

/** Field builders only. Skips the non-enumerable query-grant chain. */
export function eachField(entity: EntityDef): [string, AnyFieldBuilder][] {
  const out: [string, AnyFieldBuilder][] = [];
  for (const [field, builder] of Object.entries(entity)) {
    if (builder instanceof FieldBuilder) out.push([field, builder]);
  }
  return out;
}

/** The app's entity registry, e.g. `{ user: User, team: Team, todo: Todo }`. */
export type Entities = Record<string, EntityDef>;

/**
 * Roles and rules live on the model. A role is either a field path that ends
 * on a `$actor` ref (`"author.actor"`) or a boolean on the actor row
 * (`"$actor.isAdmin"`). `.rules({ read: ["author"] })` allows a verb when any
 * listed entry holds. An entry is a role name, or `{ roles, where }` where
 * every named role holds and the row matches `where`. No `.rules()` means
 * the model is public.
 */
const ROLES = Symbol("roles");
const ROLE_SOURCE = Symbol("role source");
const RULES = Symbol("rules");
const FACTORY = Symbol("actorFactory");

declare const FIELD_READ: unique symbol;

/** What a rule function returns. An omitted verb is denied. `update` covers create and delete when those are omitted. */
export type RuleDecision = {
  read?: boolean;
  create?: boolean;
  update?: boolean;
  delete?: boolean;
  fields?: {
    [field: string]: { read?: boolean; write?: boolean };
  };
};

export type RuleFn = (ctx: {
  actor: { readonly _id: string; readonly [field: string]: unknown } | null;
  role: Readonly<Record<string, boolean>>;
  row: { readonly _id: string; readonly [field: string]: unknown };
}) => RuleDecision;

export type NotCmp = { readonly not: string | number | boolean | readonly (string | number | boolean)[] };

export function isNotCmp(value: unknown): value is NotCmp {
  return (
    typeof value === "object" &&
    value !== null &&
    "not" in value &&
    Object.keys(value).length === 1
  );
}

type ModelKey<E> = {
  [K in keyof E]-?: E[K] extends AnyFieldBuilder | AnyMany ? K & string : never;
}[keyof E];

type RefKey<E> = {
  [K in keyof E]-?: E[K] extends FieldBuilder<"ref", boolean, boolean, any> ? K & string : never;
}[keyof E];

type Depth = 0 | 1 | 2 | 3 | 4 | 5 | 6;
type DecDepth = { 0: 0; 1: 0; 2: 1; 3: 2; 4: 3; 5: 4; 6: 5 };

/**
 * A role path that ends on a `$actor` ref. `"author"` is not a member when
 * `author` points at User; `"author.actor"` is, when `User.actor` is `$actor`.
 */
export type ActorPath<E> = ActorStep<E, 6>;

type ActorStep<E, D extends Depth> = [D] extends [0]
  ? never
  : {
      [K in ModelKey<E>]: E[K] extends FieldBuilder<"ref", boolean, boolean, infer R>
        ? R extends "$actor"
          ? K
          : R extends object
            ? `${K}.${ActorStep<R, DecDepth[D]>}`
            : never
        : E[K] extends ManyBuilder<infer R, any>
          ? R extends object
            ? `${K}.${ActorStep<R, DecDepth[D]>}`
            : never
          : never;
    }[ModelKey<E>];

type BooleanKey<A> = {
  [K in keyof A]-?: A[K] extends FieldBuilder<"boolean", boolean, boolean, any, any> ? K & string : never;
}[keyof A];

/** `"$actor.isAdmin"` when `isAdmin` is a boolean on the actor shape. */
export type ActorFlag<A> = BooleanKey<A> extends infer K ? (K extends string ? `$actor.${K}` : never) : never;

type ScalarKey<E> = {
  [K in keyof E]-?: E[K] extends FieldBuilder<"string" | "number" | "boolean", boolean, boolean, any, any>
    ? K & string
    : never;
}[keyof E];

/**
 * A path to a plain field (string, number, boolean) on the row or on a row it
 * refs: `"orgId"`, `"project.orgId"`. A list field counts; it compares by item.
 * A ref compares by its id: `"team"` equals `"$actor.teamId"` when it points at it.
 */
export type FieldPath<E> = FieldStep<E, 6>;

type FieldStep<E, D extends Depth> = [D] extends [0]
  ? never
  :
      | ScalarKey<E>
      | RefKey<E>
      | {
          [K in RefKey<E>]: E[K] extends FieldBuilder<"ref", boolean, boolean, infer R>
            ? R extends object
              ? `${K}.${FieldStep<R, DecDepth[D]>}`
              : never
            : never;
        }[RefKey<E>];

type ActorKey<A> = {
  [K in keyof A]-?: A[K] extends FieldBuilder<"string" | "number" | "boolean", boolean, boolean, any, any> ? K & string : never;
}[keyof A];

/**
 * A role that holds when a field of the caller's actor row equals a field of
 * the row: `["$actor.orgId", "=", "orgId"]`, or through a ref,
 * `["$actor.orgId", "=", "project.orgId"]`. A list field on the row holds when
 * any item equals: `["$actor.email", "=", "invited"]`. A ref compares by id:
 * `["$actor.teamId", "=", "team"]`, the team taken from the sign-in.
 */
export type ActorCompare<E, A> = readonly [`$actor.${ActorKey<A>}`, CompareOp, FieldPath<E>];

/**
 * How a comparison role compares, read left to right: the actor value, then
 * the row's. `["$actor.level", ">=", "clearance"]` holds when the caller's
 * level is at least the row's clearance. A list field holds when any item
 * does; `!=` holds when the row has a value and none of them is equal. A ref
 * compares by id, with `=` or `!=` only.
 */
export type CompareOp = "=" | "!=" | ">" | ">=" | "<" | "<=";

export const COMPARE_OPS: readonly CompareOp[] = ["=", "!=", ">", ">=", "<", "<="];

/**
 * A role that holds when a path from the row reaches the caller's own actor
 * row: `["owner.actor", "=", "$actor"]`, or through a list,
 * `["team.members.user.actor", "=", "$actor"]`.
 */
export type ActorMember<E> = readonly [ActorPath<E>, "=", "$actor"];

/** A role that holds when a boolean on the caller's actor row is true: `["$actor.isAdmin", "=", true]`. */
export type ActorTrue<A> = readonly [ActorFlag<A>, "=", true];

/** Every role is written out as a comparison: what it compares, how, and with what. */
export type RoleValue<E, A> = ActorMember<E> | ActorTrue<A> | ActorCompare<E, A>;

/** A role as `.roles()` takes it at runtime. */
export type RoleInput = readonly [string, CompareOp, string | boolean];

/**
 * A role as the engine reads it: a path that ends on $actor, `$actor.<flag>`,
 * or a comparison. `.roles()` turns what was written into this.
 */
export type RoleSpec = string | readonly [string, CompareOp, string];

type RoleNames<R> = keyof R & string;

/**
 * One entry in a verb list. A role name allows on its own. `{ roles, where }`
 * allows when every named role holds and the row matches `where`. The list
 * allows when any entry does; inside one entry everything must hold.
 *
 * `where` is the same shape as a query's where (operators, a nested ref), or a
 * function of the row for what that shape cannot say:
 * `{ roles: ["cleared"], after: { where: (row) => (row.title ?? "").trim() !== "" } }`.
 */
type ClauseBase<R, E extends EntityDef> = {
  readonly roles?: readonly RoleNames<R>[];
  readonly where?: QueryWhere<E> | RuleWhereFn<E>;
};

/** A read entry: roles and a where on the row. No `after`: a read has no row "as it lands". */
export type RuleClause<R, E extends EntityDef> = ClauseBase<R, E> & { readonly after?: never };

/** The row a function `where` is given: its own fields, refs as `{ _id }`. A field the row does not have is undefined. */
export type RuleRow<E> = { readonly _id: string } & {
  readonly [K in keyof E as E[K] extends FieldBuilder<FieldType, boolean, boolean, unknown, unknown> ? K : never]?: ValueOfField<E[K]>;
};

/**
 * A `where` as a function of the row it is judged on: the row before the
 * write, or, under `after`, the row as the write leaves it. It holds when it
 * returns true; a throw does not hold.
 *
 * It is not given the caller. Everything that depends on who is asking is a
 * role, which the engine can read, so it can still tell which callers share
 * an answer; a function's answer is the same for everyone.
 */
export type RuleWhereFn<E> = (row: RuleRow<E>) => boolean;

/**
 * `"anyone"`: every caller holds it, signed in or not. `read: ["anyone"]` is a
 * public read. An empty list is the opposite: nobody (`create: []`).
 */
export const ANYONE = "anyone";

export type RuleTerm<R, E extends EntityDef> = RoleNames<R> | typeof ANYONE | RuleClause<R, E>;

/**
 * A write entry. `roles` and `where` are judged on the row before the write
 * (for a create, the row as it lands); `after` on the row as it lands. Moving
 * an issue only to a team you are in: `{ roles: ["owner"], after: { roles: ["teammate"] } }`.
 * A status that only moves forward: `{ where: { status: "open" }, after: { where: { status: ["open", "done"] } } }`.
 */
export type WriteTerm<R, E extends EntityDef> = RoleNames<R> | typeof ANYONE | (ClauseBase<R, E> & { readonly after?: ClauseBase<R, E> });

/** Each verb is a list of role names, row clauses and callbacks. Any entry allows. */
export type RuleList<R extends Record<string, unknown>, E extends EntityDef> = {
  read?: readonly RuleTerm<R, E>[];
  create?: readonly WriteTerm<R, E>[];
  update?: readonly WriteTerm<R, E>[];
  delete?: readonly RuleTerm<R, E>[];
  fields?: {
    [field: string]: {
      read?: readonly RuleTerm<R, E>[];
      write?: readonly WriteTerm<R, E>[];
    };
  };
};

type ListedReadKeys<Spec> = Spec extends { fields?: infer Fields }
  ? {
      [K in keyof Fields]: Fields[K] extends { read: unknown } ? K & string : never;
    }[keyof Fields]
  : never;

type ListMarks<Spec> = [ListedReadKeys<Spec>] extends [never] ? {} : FieldReads<ListedReadKeys<Spec> & string>;

/** A model whose named fields come back as `T | undefined`, because a read rule can hide them. */
export type FieldReads<Keys extends string> = { readonly [FIELD_READ]: { readonly [K in Keys]: true } };

export type ReadGuarded<E, K> = E extends { readonly [FIELD_READ]: infer FR }
  ? [K] extends [keyof FR]
    ? true
    : false
  : false;

type OptionalField<B> = B extends FieldBuilder<FieldType, boolean, infer O, unknown, unknown>
  ? O extends true
    ? true
    : false
  : false;

type ActorFieldsOf<A> = {
  readonly _id: string;
} & {
  readonly [K in keyof A]: OptionalField<A[K]> extends true ? ValueOfField<A[K]> | undefined : ValueOfField<A[K]>;
};

type Ruled<F extends EntityDef, R extends Record<string, unknown>> = F & {
  rules<const Spec extends RuleList<R, F>>(spec: Spec): F & ListMarks<Spec>;
};

export type ActorModel<F extends EntityDef, A> = F & {
  roles<const R extends Record<string, RoleValue<F, A>> & { readonly anyone?: never }>(spec: R): Ruled<F, R>;
  rules<const Spec extends RuleList<Record<string, never>, F>>(spec: Spec): F & ListMarks<Spec>;
};

/** The roles as they were written in `.roles()`, for showing them. */
export function modelRoleSource(entity: EntityDef): Readonly<Record<string, RoleInput>> | undefined {
  return (entity as { [ROLE_SOURCE]?: Readonly<Record<string, RoleInput>> })[ROLE_SOURCE];
}

export function modelRoles(entity: EntityDef): Readonly<Record<string, RoleSpec>> | undefined {
  return (entity as { [ROLES]?: Readonly<Record<string, RoleSpec>> })[ROLES];
}

export function modelRules(entity: EntityDef): RuleFn | undefined {
  return (entity as { [RULES]?: RuleFn })[RULES];
}

export function modelFactory(entity: EntityDef): number | undefined {
  return (entity as { [FACTORY]?: number })[FACTORY];
}

/** `issue` → `issues`. The last word only, so `issueClaim` → `issueClaims`. */
export type Plural<S extends string> = S extends `${string}${"a" | "e" | "i" | "o" | "u"}y`
  ? `${S}s`
  : S extends `${infer Head}y`
    ? `${Head}ies`
    : S extends `${string}${"ch" | "sh" | "s" | "x" | "z"}`
      ? `${S}es`
      : `${S}s`;

type Uncap<S extends string> = S extends `${infer Head}${infer Tail}` ? `${Lowercase<Head>}${Tail}` : S;

/** `Issue` and `issue` both name the collection `issues`. */
export type Collection<S extends string> = Plural<Uncap<S>>;

/** Type only: carries an app's actor row. Nothing is stored under it. */
export declare const ACTOR_ROW: unique symbol;

/** Any actor row: an id and unknown fields. What a server sees when its app's actor type is not known. */
export type AnyActorRow = { readonly _id: string; readonly [field: string]: unknown };

/**
 * What the server and the client read from an app: the built schema. The actor
 * row type rides along on `ACTOR_ROW`, so `server.actor.upsert` is typed.
 */
export type AnyApp = { readonly schema: BuiltSchema; readonly [ACTOR_ROW]?: unknown };

/** The actor row an app was configured with, or `AnyActorRow` when that is not known. */
export type ActorOf<A> = A extends { readonly [ACTOR_ROW]?: infer Actor }
  ? unknown extends Actor
    ? AnyActorRow
    : Actor
  : AnyActorRow;

/** What `configure(...).build` returns: the models, the built schema, and its functions. */
export type App<Es extends Entities = Entities, Actor = { readonly _id: string }> = {
  readonly schema: BuiltSchema<Es>;
  readonly [ACTOR_ROW]?: Actor;
  query<Args extends object, Result>(
    fn: (db: QuerySets<Es>, ctx: { readonly actor: Actor | null }, args: Args) => Result | Promise<Result>,
    hash?: string,
  ): FunctionQuery<Args, Result>;
  mutation<Args extends object, Result>(
    fn: (db: MutSets<Es>, ctx: { readonly actor: Actor | null }, args: Args) => Result | Promise<Result>,
    hash?: string,
  ): FunctionMutation<Args, Result, MutSets<Es>>;
} & Es;

type FunctionBuilder = (fn: (...args: never[]) => unknown, hash?: string) => unknown;
let buildQuery: FunctionBuilder | undefined;
let buildMutation: FunctionBuilder | undefined;

/** Called once when the function runtime loads. `app.query` uses it. */
export function registerFunctionBuilders(builders: { query: FunctionBuilder; mutation: FunctionBuilder }): void {
  buildQuery = builders.query;
  buildMutation = builders.mutation;
}

function functionBuilder(kind: "query" | "mutation"): FunctionBuilder {
  const builder = kind === "query" ? buildQuery : buildMutation;
  if (!builder) {
    throw new Error(`app.${kind} needs the function runtime. Import the module that defines Query.`);
  }
  return builder;
}

/** Plural of a `build` key. `issue` → `issues`, `issueClaim` → `issueClaims`. */
export function pluralize(name: string): string {
  if (/(?:ch|sh|s|x|z)$/.test(name)) return `${name}es`;
  if (/[^aeiou]y$/.test(name)) return `${name.slice(0, -1)}ies`;
  return `${name}s`;
}

/** `Issue` → `issues`, `issue` → `issues`. The name queries use on `db`. `$actor` is `actors`. */
export function collectionName(name: string): string {
  if (name === "$actor") return "actors";
  return pluralize(name.slice(0, 1).toLowerCase() + name.slice(1));
}


/**
 * Where a stamped entity keeps its name. A symbol, and non-enumerable, so
 * iterating an entity still yields exactly its fields and nothing else.
 */
const ENTITY_NAME = Symbol("entityName");
const MODELS = Symbol("schemaModels");

/**
 * The name an entity was registered under. Everything downstream of the schema —
 * the query builder, transactions, policy assembly — resolves names through this,
 * so the object key in `build` is the ONLY place a name is ever written.
 */
/** The models `build` grouped this entity with, if it has been built. */
export function entityModels(entity: EntityDef): Entities | undefined {
  return (entity as { [MODELS]?: Entities })[MODELS];
}

export function entityName(entity: EntityDef): string {
  const name = (entity as { [ENTITY_NAME]?: string })[ENTITY_NAME];
  if (name === undefined) {
    throw new Error(
      "This entity has no name yet: names come from the key in build({ … }). " +
        "Register the entity there (in the module that defines it) before using it.",
    );
  }
  return name;
}

/** A ref's target entity, resolving the mutual-reference thunk form (§4.4). */
export function refTarget(builder: AnyFieldBuilder): EntityDef | undefined {
  const raw = builder.target;
  if (raw === undefined) return undefined;
  return typeof raw === "function" ? (raw as () => EntityDef)() : (raw as EntityDef);
}

/** `"text"` on Todo → `"todo/text"` — the wire predicate for one entity field. */
export function predicateOf(entity: EntityDef, field: string): string {
  return `${entityName(entity)}/${field}`;
}

/**
 * §4 — THE schema: the entity registry with its derived forms computed once.
 * Shared by both sides. Pure DATA — this module knows nothing about policies;
 * the server pairs rules with it via `Policy.build(schema, …)` (§10.1).
 */
export class BuiltSchema<Es extends Entities = Entities> {
  /** The flat predicate map (`"todo/text" → Field`) the runtime layers consume. */
  readonly flat: Schema;
  /** The schema generation (§7.3). */
  readonly hash: string;

  /**
   * @param rawWrites Whether clients may write with raw operations
   *   (`client.transact`, `POST /api/transact`). Off by default: then only
   *   registered mutations write, so an invariant a mutation checks in code
   *   cannot be skipped by sending the operations directly.
   */
  constructor(
    readonly entities: Es,
    readonly rawWrites = false,
  ) {
    // The key IS the name: stamp it onto each entity so standalone call sites
    // (tx.edit(Todo, …), tx.create(Todo, …)) can resolve predicates later.
    for (const [name, entity] of Object.entries(entities)) {
      const stamped = (entity as { [ENTITY_NAME]?: string })[ENTITY_NAME];
      if (stamped !== undefined && stamped !== name) {
        throw new Error(
          `This entity is already registered as "${stamped}" — it cannot also be "${name}".`,
        );
      }
      if (stamped === undefined) {
        Object.defineProperty(entity, ENTITY_NAME, { value: name });
      }
      Object.defineProperty(entity, MODELS, {
        value: entities,
        enumerable: false,
        configurable: true,
      });
    }
    this.flat = flattenEntities(entities);
    this.hash = schemaHash(entities);
  }
}

let nextFactory = 1;

function checkFields(fields: EntityDef): void {
  for (const [field, builder] of Object.entries(fields)) {
    if (builder instanceof FieldBuilder || builder instanceof ManyBuilder) continue;
    throw new Error(
      `Field "${field}" is not a field builder — use Schema.string(), Schema.ref(…), Schema.many(…), ….`,
    );
  }
}

/** A function `where` as the engine calls it. */
export type RuleWhereFnInput = (row: { readonly _id: string; readonly [field: string]: unknown }) => boolean;

/** A role name, or every named role plus a row `where`, an object or a function. */
type ClauseInput = { readonly roles?: readonly string[]; readonly where?: Readonly<Record<string, unknown>> | RuleWhereFnInput };

/** A role name, or a clause. In a write list a clause may add `after`: what must hold on the row as it lands. */
export type RuleTermInput = string | (ClauseInput & { readonly after?: ClauseInput });

export type RuleListInput = {
  read?: readonly RuleTermInput[];
  create?: readonly RuleTermInput[];
  update?: readonly RuleTermInput[];
  delete?: readonly RuleTermInput[];
  fields?: Record<string, { read?: readonly RuleTermInput[]; write?: readonly RuleTermInput[] } | undefined>;
};

/** The list as it was written in `.rules()`, for showing it: `"anyone"` stays `"anyone"`. */
export function ruleSource(fn: RuleFn): RuleListInput | undefined {
  return (fn as { written?: RuleListInput }).written ?? ruleList(fn);
}

const EVERY_ROW = { where: {} } as const;

function withAnyone(spec: RuleListInput): RuleListInput {
  const map = (terms: readonly RuleTermInput[] | undefined) => terms?.map((term) => (term === ANYONE ? EVERY_ROW : term));
  const out: { -readonly [K in keyof RuleListInput]: RuleListInput[K] } = {};
  for (const verb of ["read", "create", "update", "delete"] as const) if (spec[verb] !== undefined) out[verb] = map(spec[verb]);
  if (spec.fields) {
    out.fields = Object.fromEntries(
      Object.entries(spec.fields).map(([field, bits]) => [field, bits && { ...(bits.read && { read: map(bits.read) }), ...(bits.write && { write: map(bits.write) }) }]),
    );
  }
  return out;
}

/** The list a compiled rule closes over. Absent on the built-in `$actor` self-read. */
export function ruleList(fn: RuleFn): RuleListInput | undefined {
  return (fn as { list?: RuleListInput }).list;
}

const FIELD_PATH = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const ACTOR_FIELD = /^\$actor\.[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * A written role as the engine reads it, or undefined when it is none of the
 * three: `["owner.actor", "=", "$actor"]` is the path `owner.actor`;
 * `["$actor.isAdmin", "=", true]` the flag `$actor.isAdmin`;
 * `["$actor.orgId", "=", "orgId"]` stays a comparison.
 */
function roleSpecOf(spec: unknown): RoleSpec | undefined {
  if (!Array.isArray(spec) || spec.length !== 3) return undefined;
  const [left, op, right] = spec as [unknown, unknown, unknown];
  if (typeof left !== "string") return undefined;
  if (right === "$actor") return op === "=" && FIELD_PATH.test(left) ? left : undefined;
  if (right === true) return op === "=" && ACTOR_FIELD.test(left) ? left : undefined;
  if (ACTOR_FIELD.test(left) && COMPARE_OPS.includes(op as CompareOp) && typeof right === "string" && FIELD_PATH.test(right)) {
    return [left, op as CompareOp, right];
  }
  return undefined;
}

function assertRuleList(spec: RuleListInput, known: Readonly<Record<string, unknown>>): void {
  // `after` is a write's own condition: a read has no row "as it lands".
  for (const verb of ["read", "delete"] as const) assertRoleCheck(spec[verb], known, verb, false);
  for (const verb of ["create", "update"] as const) assertRoleCheck(spec[verb], known, verb, true);
  for (const [field, bits] of Object.entries(spec.fields ?? {})) {
    assertRoleCheck(bits?.read, known, `fields.${field}.read`, false);
    assertRoleCheck(bits?.write, known, `fields.${field}.write`, true);
  }
}

function assertRoleCheck(value: unknown, known: Readonly<Record<string, unknown>>, where: string, after: boolean): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    throw new Error(
      `rules().${where} is a list of role names or { roles: ["teammate"], where: { status: Query.not("draft") } }.`,
    );
  }
  for (const term of value) assertTerm(term, known, where, after);
}

function assertTerm(term: unknown, known: Readonly<Record<string, unknown>>, where: string, after: boolean): void {
  if (typeof term === "function") {
    throw new Error(`rules().${where} takes a function as a where: { where: (row) => … }, so it combines with the clause's roles.`);
  }
  if (typeof term === "string") {
    if (term === ANYONE) return;
    if (!(term in known)) throw new Error(`rules().${where} names an unknown role "${term}".`);
    return;
  }
  if (term === null || typeof term !== "object" || Array.isArray(term)) {
    throw new Error(`rules().${where} takes a role name or { roles, where }.`);
  }
  const clause = term as { roles?: unknown; where?: unknown; after?: unknown };
  for (const key of Object.keys(clause)) {
    if (key === "after" && !after) {
      throw new Error(`rules().${where} cannot use "after": only create, update and a field's write list judge the row as it lands.`);
    }
    if (key !== "roles" && key !== "where" && key !== "after") throw new Error(`rules().${where} has an unknown key "${key}".`);
  }
  if (clause.roles === undefined && clause.where === undefined && clause.after === undefined) {
    throw new Error(`rules().${where} needs roles, a where, or after.`);
  }
  if (clause.after !== undefined) {
    const nested = clause.after;
    if (nested === null || typeof nested !== "object" || Array.isArray(nested) || "after" in nested) {
      throw new Error(`rules().${where} after is { roles, where }.`);
    }
    assertTerm(nested, known, `${where}.after`, false);
  }
  if (clause.roles !== undefined) {
    if (!Array.isArray(clause.roles) || clause.roles.some((name) => typeof name !== "string")) {
      throw new Error(`rules().${where} roles is a list of role names.`);
    }
    if (clause.roles.length === 0) throw new Error(`rules().${where} roles is a list of role names.`);
    for (const name of clause.roles) {
      if (!(name in known)) throw new Error(`rules().${where} names an unknown role "${name}".`);
    }
  }
  if (clause.where !== undefined && typeof clause.where !== "function" && !isWhereRecord(clause.where)) {
    throw new Error(`rules().${where} where is an object, the same shape as a query where, or (row) => boolean.`);
  }
}

function isWhereRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The list is stored on the function. The engine reads the role names for the
 * sharing key and applies `where` to a real row. An omitted verb stays omitted,
 * so `update` still covers create and delete.
 */
function compileRuleList(spec: RuleListInput): RuleFn {
  const fn: RuleFn = () => {
    throw new Error("A rule list is evaluated by the engine, against the row.");
  };
  // The engine reads `"anyone"` as the clause every row matches, so it shares
  // like one: it adds nothing to who shares a watcher. The written list is kept
  // for showing it.
  Object.defineProperty(fn, "list", { value: withAnyone(spec) });
  Object.defineProperty(fn, "written", { value: spec });
  // A callback is part of the schema's fingerprint by its source text: two
  // builds that differ in a rule body are different generations.
  const text = JSON.stringify(spec, (_key, value: unknown) => (typeof value === "function" ? `fn:${String(value)}` : value));
  Object.defineProperty(fn, "toString", { value: () => `rules(${text})` });
  return fn;
}

function assertActorField(name: string, builder: unknown): void {
  if (!(builder instanceof FieldBuilder)) {
    throw new Error(`Actor field "${name}" is not a field builder.`);
  }
  const type = builder.field.type;
  const types = Array.isArray(type) ? type : [type];
  if (types.some((item) => item === "ref" || item === "object" || item === "collab")) {
    throw new Error(`Actor field "${name}" must be a primitive. Refs are not allowed.`);
  }
  if (builder.field.multiple) throw new Error(`Actor field "${name}" cannot be a list.`);
}

/** `Schema.ref("User")` and `Schema.ref("$actor")` resolve when the schema is defined. */
function resolveNamedRefs(entities: Entities): void {
  for (const entity of Object.values(entities)) {
    for (const [field, builder] of eachField(entity)) {
      if (typeof builder.target !== "string") continue;
      const name = builder.target;
      const target = entities[name];
      if (!target) throw new Error(`Schema.ref("${name}") does not name a model in this schema.`);
      (entity as Record<string, unknown>)[field] = new FieldBuilder(builder.field, () => target);
    }
  }
}

function schemaRef<E extends EntityDef>(target: E | (() => E)): FieldBuilder<"ref", false, false, E>;
function schemaRef(name: "$actor"): FieldBuilder<"ref", false, false, "$actor">;
function schemaRef(name: string): FieldBuilder<"ref", false, false, string>;
function schemaRef(
  target: EntityDef | (() => EntityDef) | string,
): FieldBuilder<"ref", false, false, EntityDef | string> {
  if (typeof target === "string" && target.length === 0) {
    throw new Error("Schema.ref needs a model or a model name.");
  }
  return new FieldBuilder({ type: "ref", multiple: false, optional: false }, target as EntityDef);
}

/** Actor fields are primitives: a string, a number, a boolean, or `Schema.oneOf`. */
export type ActorShape = Record<string, FieldBuilder<"string" | "number" | "boolean", false, boolean, unknown, unknown>>;

/**
 * What `Schema.configure` returns. Models are derived from it with `from`, and
 * the app is built from those models with `build`. `build` accepts only models
 * from this same configured schema.
 */
export type ConfiguredSchema<A, Extra extends Entities, Actor> = {
  from<F extends EntityDef>(fields: F): ActorModel<F, A>;
  build<Es extends Record<string, EntityDef>>(entities: Es): App<Es & Extra, Actor>;
};

function configureSchema(actor: ActorShape | undefined, rawWrites: boolean) {
  const factory = nextFactory++;
  let actorFields: EntityDef | undefined;
  if (actor) {
    for (const [name, builder] of Object.entries(actor)) {
      assertActorField(name, builder);
    }
    actorFields = { ...actor };
    const self: RuleFn = ({ actor: caller, row }) => ({ read: caller?._id === row._id });
    // The schema hash reads a rule as text. This one is the SDK's own code,
    // whose text depends on what compiled it: tsx strips the spaces, Vite
    // keeps them, and a server and its browser clients disagreed on the hash.
    Object.defineProperty(self, "toString", { value: () => "rules(self)" });
    Object.defineProperty(actorFields, RULES, { value: self, enumerable: false });
    Object.defineProperty(actorFields, FACTORY, { value: factory });
  }

  const from = (modelFields: EntityDef) => {
    checkFields(modelFields);
    const attachRules = (known: Readonly<Record<string, unknown>>) => {
      const rules = (spec: RuleListInput) => {
        if (typeof spec === "function" || spec === null || typeof spec !== "object" || Array.isArray(spec)) {
          throw new Error(
            'rules() takes { read: ["owner", { roles: ["teammate"], where: { status: Query.not("draft") } }] }.',
          );
        }
        assertRuleList(spec, known);
        Object.defineProperty(modelFields, RULES, {
          value: compileRuleList(spec),
          enumerable: false,
          configurable: true,
        });
        return modelFields;
      };
      Object.defineProperty(modelFields, "rules", { enumerable: false, configurable: true, value: rules });
    };
    attachRules({});
    const roles = (spec: Record<string, RoleInput>) => {
      const compiled: Record<string, RoleSpec> = {};
      for (const [name, written] of Object.entries(spec)) {
        if (name === ANYONE) throw new Error(`Role "${ANYONE}" is built in: every caller holds it. Name the role something else.`);
        const role = roleSpecOf(written);
        if (role === undefined) {
          const hint = typeof written === "string" ? ` A role is written out: ${JSON.stringify(written).startsWith('"$actor.') ? `[${JSON.stringify(written)}, "=", true]` : `[${JSON.stringify(written)}, "=", "$actor"]`}.` : "";
          throw new Error(
            `Role "${name}" needs ["<path ending on $actor>", "=", "$actor"], ["$actor.<boolean>", "=", true], or ["$actor.<field>", "=" | "!=" | ">" | ">=" | "<" | "<=", "<field path>"].${hint}`,
          );
        }
        compiled[name] = role;
      }
      Object.defineProperty(modelFields, ROLES, { value: compiled, enumerable: false, configurable: true });
      Object.defineProperty(modelFields, ROLE_SOURCE, { value: spec, enumerable: false, configurable: true });
      attachRules(compiled);
      return modelFields;
    };
    Object.defineProperty(modelFields, "roles", { enumerable: false, configurable: true, value: roles });
    Object.defineProperty(modelFields, FACTORY, { value: factory });
    return modelFields;
  };

  const build = (entities: Entities) => {
    for (const [name, entity] of Object.entries(entities)) {
      if (name === "$actor") throw new Error('"$actor" is reserved for the actor entity.');
      if (modelFactory(entity) !== factory) {
        throw new Error(`"${name}" was not derived from this schema. Use schema.from().`);
      }
    }
    const all: Entities = actorFields ? { ...entities, $actor: actorFields } : { ...entities };
    resolveNamedRefs(all);
    const built = new BuiltSchema(all, rawWrites);
    const api = {
      schema: built,
      query(fn: (...args: never[]) => unknown, hash?: string) {
        return functionBuilder("query")(fn, hash);
      },
      mutation(fn: (...args: never[]) => unknown, hash?: string) {
        return functionBuilder("mutation")(fn, hash);
      },
    };
    return Object.assign(api, all);
  };

  return { from, build };
}

function configure<const A extends ActorShape>(options: {
  actor: A;
  rawWrites?: boolean;
}): ConfiguredSchema<A, { $actor: A }, ActorFieldsOf<A>>;
function configure(options?: {
  actor?: undefined;
  rawWrites?: boolean;
}): ConfiguredSchema<{}, {}, { readonly _id: string }>;
function configure(options: { actor?: ActorShape; rawWrites?: boolean } = {}): unknown {
  return configureSchema(options.actor, options.rawWrites === true);
}

export const Schema = {
  /**
   * Configure the schema first. Models are derived from it, and the app is
   * built from those models:
   *
   *   const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } })
   *   const User = AppSchema.from({ name: Schema.string(), actor: Schema.ref("$actor") })
   *   const app = AppSchema.build({ User })
   *
   * `actor` is optional. Without it there is no `$actor` entity, and a role
   * cannot name one.
   *
   * `rawWrites: true` lets clients write with raw operations
   * (`client.transact`). Off by default: only registered mutations write,
   * so what a mutation checks in code holds. The rules apply either way.
   */
  configure,

  string: () =>
    new FieldBuilder<"string", false, false>({
      type: "string",
      multiple: false,
      optional: false,
    }),
  number: () =>
    new FieldBuilder<"number", false, false>({
      type: "number",
      multiple: false,
      optional: false,
    }),
  boolean: () =>
    new FieldBuilder<"boolean", false, false>({
      type: "boolean",
      multiple: false,
      optional: false,
    }),

  /**
   * §4.8 — a string that may only be one of these values:
   * `Schema.oneOf("admin", "member", "appUser")` types as the literal union and
   * REJECTS anything else on write, both sides. The values are shape (they feed
   * the schema hash), so adding one is a generation change — which is what you
   * want when readers switch on the value.
   */
  oneOf<const V extends readonly [string, ...string[]]>(
    ...values: V
  ): FieldBuilder<"string", false, false, never, V[number]> {
    if (new Set(values).size !== values.length) {
      throw new Error(`Schema.oneOf: values must be distinct (${values.join(", ")}).`);
    }
    return new FieldBuilder({ type: "string", multiple: false, optional: false, values });
  },

  /**
   * §4.7 — a structured value WITHOUT identity: stored as ONE triple, replaced
   * whole on every change (which is exactly right when members change together —
   * `{ x, y }` can never tear under per-field merge). Members are primitives
   * only — string, number, boolean, `oneOf` — never refs, nested objects, or
   * lists. A mutation replaces the whole value; a partial object is not a
   * valid write. The shape is
   * runtime data: writes validate against it, and it feeds the schema hash, so
   * reshaping an object is a schema generation change (§7.3).
   */
  /**
   * A collaborative string. The stored value is a Yjs document; clients send
   * updates and the server merges them. Every other field stays last-write-wins
   * per triple. Optional: an absent value is an empty document.
   */
  collabText(): FieldBuilder<"collab", false, true> {
    return new FieldBuilder({ type: "collab", multiple: false, optional: true });
  },

  object<const S extends ObjectShape>(shape: S): FieldBuilder<"object", false, false, S> {
    const members: Record<string, ObjectMemberField> = {};
    for (const [name, builder] of Object.entries(shape)) {
      if (!(builder instanceof FieldBuilder)) {
        throw new Error(`Object member "${name}" is not a field builder.`);
      }
      const type = builder.field.type;
      const types = Array.isArray(type) ? type : [type];
      if (types.some((item) => item === "ref" || item === "object" || item === "collab")) {
        throw new Error(`Object member "${name}" must be a primitive. No refs and no nested objects.`);
      }
      if (builder.field.multiple) {
        throw new Error(`Object member "${name}" is .multiple() — there are no triples inside a value (§4.7).`);
      }
      members[name] = {
        type: type as ObjectMemberField["type"],
        optional: builder.field.optional,
        ...(builder.field.shape !== undefined ? { shape: builder.field.shape } : {}),
        ...(builder.field.values !== undefined ? { values: builder.field.values } : {}),
      };
    }
    return new FieldBuilder(
      { type: "object", multiple: false, optional: false, shape: members },
      shape as never,
    );
  },

  /**
   * A pointer to another entity. For MUTUAL references, pass a thunk —
   * `Schema.ref(() => B)` — resolved lazily at first use (which is always after
   * both consts exist). The one cost of a cycle: TypeScript cannot INFER
   * circular types, so each side writes its fields out as a type and the thunk
   * returns it: `Schema.ref((): TeamSchema => Team)`. See `Schema.String`.
   */
  ref: schemaRef,

  /**
   * A reverse relation. Nothing is stored. `Schema.many(() => Member, "team")`
   * is every Member whose `team` points here, read through that field's index.
   * The field name is checked against the related model.
   */
  many<E extends EntityDef, const FK extends RefKey<E>>(
    target: E | (() => E),
    field: FK,
  ): ManyBuilder<E, FK> {
    return new ManyBuilder(target, field);
  },

  /**
   * A field holding any of several scalar types: `Schema.union(Schema.string(),
   * Schema.number())` → `string | number`. Values are self-describing at runtime,
   * so nothing below the type level changes.
   *
   * Chiefly the RETYPE migration tool (§4.5, README): widen to the union, backfill,
   * verify, narrow back — every reader is forced to handle both meanwhile. Refs and
   * already-multiple/optional members are excluded; chain those on the union itself.
   */
  union<
    const Members extends readonly FieldBuilder<
      Exclude<FieldType, "ref">,
      false,
      false
    >[],
  >(...members: Members): FieldBuilder<UnionOf<Members>, false, false> {
    const types = members.flatMap((member) =>
      Array.isArray(member.field.type) ? member.field.type : [member.field.type],
    ) as FieldType[];
    return new FieldBuilder({ type: types, multiple: false, optional: false });
  },
};

/**
 * Collapse entity definitions into the flat predicate map the store, transaction
 * and executor layers read. Those layers never see an entity.
 */
export function flattenEntities(entities: Entities): Schema {
  const flat: Schema = {};
  for (const [name, entity] of Object.entries(entities)) {
    for (const [field, builder] of eachField(entity)) {
      flat[`${name}/${field}`] = builder.field;
    }
  }
  return flat;
}

/**
 * SPEC §4.6 — a subject's entity is declared by its id prefix: `todo_…` is a todo.
 * `newId("todo")` produces conforming ids; every write is checked against it, so a
 * `note/*` triple can never land on a `user_*` subject and entity membership stops
 * being an accident of which predicates happen to be present.
 */
export function subjectEntityName(subject: Id): string {
  const i = subject.indexOf("_");
  return i === -1 ? subject : subject.slice(0, i);
}

/**
 * §4.2 (now enforced) — validate ONE value against a field's declared type, on
 * every write path: the client's draft (early error) and the server's compile
 * (authoritative). Object values check recursively against the shape: required
 * members present, no unknown members, each member typed.
 */
export function validateValue(
  field: {
    type: FieldType | readonly FieldType[];
    shape?: Record<string, ObjectMemberField>;
    values?: readonly string[];
  },
  value: Value,
  where: string,
): void {
  const types = Array.isArray(field.type) ? field.type : [field.type];
  for (const type of types) {
    if (matchesType(type as FieldType, value, field.shape, field.values)) return;
  }
  throw new Error(
    `${where}: ${JSON.stringify(value)} is not a ${
      field.values ? `one of ${field.values.map((v) => JSON.stringify(v)).join(" | ")}` : types.join(" | ")
    }.`,
  );
}

function matchesType(
  type: FieldType,
  value: Value,
  shape: Record<string, ObjectMemberField> | undefined,
  values?: readonly string[],
): boolean {
  switch (type) {
    case "string":
      return typeof value === "string" && (values === undefined || values.includes(value));
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "collab":
      return typeof value === "string" && value.startsWith("yjs:");
    case "ref":
      return (
        typeof value === "object" && value !== null &&
        typeof (value as { _id?: unknown })._id === "string" &&
        Object.keys(value).length === 1
      );
    case "object": {
      if (typeof value !== "object" || value === null || shape === undefined) return false;
      const record = value as Record<string, Value>;
      for (const key of Object.keys(record)) {
        if (shape[key] === undefined) return false; // unknown member
      }
      for (const [member, memberField] of Object.entries(shape)) {
        const held = record[member];
        if (held === undefined) {
          if (!memberField.optional) return false; // missing required member
          continue;
        }
        const memberTypes = Array.isArray(memberField.type) ? memberField.type : [memberField.type];
        if (!memberTypes.some((t) => matchesType(t as FieldType, held, memberField.shape, memberField.values))) {
          return false;
        }
      }
      return true;
    }
  }
}

/** Look a field up by predicate, or throw. An unknown predicate is a bug. */
export function fieldOf(schema: Schema, predicate: Id): Field {
  const field = schema[predicate];
  if (!field) {
    throw new Error(
      `Unknown predicate "${predicate}". Add it to an entity, or fix the typo.`,
    );
  }
  return field;
}

/**
 * A stable fingerprint of the schema's SHAPE (SPEC §7.3): entity names, field
 * names, types, cardinality, optionality, ref targets — order-independent. Client
 * and server each compute it from the code they are running; a mismatch means the
 * two sides are different generations and must not talk past each other.
 */
function relationsOf(entity: EntityDef): { name: string; target: string; field: string }[] {
  const out: { name: string; target: string; field: string }[] = [];
  for (const [name, builder] of Object.entries(entity)) {
    if (!(builder instanceof ManyBuilder)) continue;
    out.push({ name, target: entityName(manyTarget(builder)), field: builder.field });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

export function schemaHash(entities: Entities): string {
  const canonical = Object.entries(entities)
    .map(([entity, fields]) => ({
      name: entity,
      roles: modelRoles(fields) ?? null,
      rules: modelRules(fields) ? modelRules(fields)!.toString() : null,
      many: relationsOf(fields),
      fields: eachField(fields)
        .map(([name, builder]) => ({
          name,
          type: builder.field.type,
          multiple: builder.field.multiple,
          optional: builder.field.optional,
          shape: builder.field.shape ?? null,
          values: builder.field.values ?? null,
          // Ref targets are named too — stamped by the BuiltSchema constructor
          // before this runs. An unregistered target throws a naming error here,
          // which is the eager failure we want.
          target: builder.field.type === "ref" ? entityName(refTarget(builder)!) : null,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  // FNV-1a over the canonical JSON — cheap, deterministic, dependency-free.
  const text = JSON.stringify(canonical);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * The builders as types, for the one place a model is written out by hand:
 * two models that refer to each other. TypeScript cannot infer a cycle, so
 * each side's fields are a type, and the thunk that closes the cycle returns it:
 *
 *   type TeamSchema = { name: Schema.String; members: Schema.Many<MemberSchema, "team"> };
 *   type MemberSchema = { team: Schema.Ref<TeamSchema>; user: Schema.Ref<typeof User> };
 *
 *   const Team = AppSchema.from({ name: Schema.string(), members: Schema.many((): MemberSchema => Member, "team") });
 *   const Member = AppSchema.from({ team: Schema.ref((): TeamSchema => Team), user: Schema.ref(User) });
 *
 * A type that disagrees with the model is an error on that thunk.
 */
export declare namespace Schema {
  /** `Schema.string()` */
  type String = FieldBuilder<"string", false, false>;
  /** `Schema.number()` */
  type Number = FieldBuilder<"number", false, false>;
  /** `Schema.boolean()` */
  type Boolean = FieldBuilder<"boolean", false, false>;
  /** `Schema.oneOf("open", "done")` is `Schema.OneOf<"open" | "done">` */
  type OneOf<V extends string> = FieldBuilder<"string", false, false, never, V>;
  /** `Schema.ref(Team)` is `Schema.Ref<TeamSchema>` */
  type Ref<E> = FieldBuilder<"ref", false, false, E>;
  /** `Schema.many(Member, "team")` is `Schema.Many<MemberSchema, "team">` */
  type Many<E, FK extends string> = ManyBuilder<E, FK>;
  /** `.optional()` */
  type Optional<B> = B extends FieldBuilder<infer T, infer M, boolean, infer R, infer L> ? FieldBuilder<T, M, true, R, L> : never;
  /** `.multiple()` */
  type Multiple<B> = B extends FieldBuilder<infer T, boolean, infer O, infer R, infer L> ? FieldBuilder<T, true, O, R, L> : never;
}
