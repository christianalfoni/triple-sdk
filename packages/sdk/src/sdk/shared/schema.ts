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
 * The schema is configured first (`auth`, when the app has callers), models are
 * derived from it with `from`, and `build` assembles them. `build` STAMPS each
 * entity with its key (a hidden symbol property), which is how `Query.from(Todo)`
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
import type { ValueOfField } from "./query.ts";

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
 * on a `$Auth` ref (`"author.auth"`) or a boolean on the auth row
 * (`"$auth.isAdmin"`). `.rules({ read: ["author"] })` allows a verb when any
 * listed entry holds. An entry is a role name, or `{ roles, where }` where
 * every named role holds and the row matches `where`. No `.rules()` means
 * the model is public.
 */
const ROLES = Symbol("roles");
const RULES = Symbol("rules");
const FACTORY = Symbol("authFactory");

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
  auth: { readonly _id: string; readonly [field: string]: unknown } | null;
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
 * A role path that ends on a `$Auth` ref. `"author"` is not a member when
 * `author` points at User; `"author.auth"` is, when `User.auth` is `$Auth`.
 */
export type AuthPath<E> = AuthStep<E, 6>;

type AuthStep<E, D extends Depth> = [D] extends [0]
  ? never
  : {
      [K in ModelKey<E>]: E[K] extends FieldBuilder<"ref", boolean, boolean, infer R>
        ? R extends "$Auth"
          ? K
          : R extends object
            ? `${K}.${AuthStep<R, DecDepth[D]>}`
            : never
        : E[K] extends ManyBuilder<infer R, any>
          ? R extends object
            ? `${K}.${AuthStep<R, DecDepth[D]>}`
            : never
          : never;
    }[ModelKey<E>];

type BooleanKey<A> = {
  [K in keyof A]-?: A[K] extends FieldBuilder<"boolean", boolean, boolean, any, any> ? K & string : never;
}[keyof A];

/** `"$auth.isAdmin"` when `isAdmin` is a boolean on the auth shape. */
export type AuthFlag<A> = BooleanKey<A> extends infer K ? (K extends string ? `$auth.${K}` : never) : never;

export type RoleValue<E, A> = AuthPath<E> | AuthFlag<A>;

type RoleNames<R> = keyof R & string;

/**
 * One entry in a verb list. A role name allows on its own. `{ roles, where }`
 * allows when every named role holds and the row matches `where` (the same
 * operators as a query, including a nested ref). The list allows when any
 * entry does. `roles` inside one entry is an and: `{ roles: ["owner", "teammate"] }`.
 */
export type RuleClause<R, E extends EntityDef> = {
  readonly roles?: readonly RoleNames<R>[];
  readonly where?: QueryWhere<E>;
};

export type RuleTerm<R, E extends EntityDef> = RoleNames<R> | RuleClause<R, E>;

/** Each verb is a list of role names and row clauses. Any entry allows. */
export type RuleList<R extends Record<string, string>, E extends EntityDef> = {
  read?: readonly RuleTerm<R, E>[];
  create?: readonly RuleTerm<R, E>[];
  update?: readonly RuleTerm<R, E>[];
  delete?: readonly RuleTerm<R, E>[];
  fields?: {
    [field: string]: {
      read?: readonly RuleTerm<R, E>[];
      write?: readonly RuleTerm<R, E>[];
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

type AuthFieldsOf<A> = {
  readonly _id: string;
} & {
  readonly [K in keyof A]: OptionalField<A[K]> extends true ? ValueOfField<A[K]> | undefined : ValueOfField<A[K]>;
};

type Ruled<F extends EntityDef, R extends Record<string, string>> = F & {
  rules<const Spec extends RuleList<R, F>>(spec: Spec): F & ListMarks<Spec>;
};

export type AuthModel<F extends EntityDef, A> = F & {
  roles<const R extends Record<string, RoleValue<F, A>>>(spec: R): Ruled<F, R>;
  rules<const Spec extends RuleList<Record<string, never>, F>>(spec: Spec): F & ListMarks<Spec>;
};

export function modelRoles(entity: EntityDef): Readonly<Record<string, string>> | undefined {
  return (entity as { [ROLES]?: Readonly<Record<string, string>> })[ROLES];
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

/** Type only: carries an app's auth row. Nothing is stored under it. */
export declare const AUTH_ROW: unique symbol;

/** Any auth row: an id and unknown fields. What a server sees when its app's auth type is not known. */
export type AnyAuthRow = { readonly _id: string; readonly [field: string]: unknown };

/**
 * What the server and the client read from an app: the built schema. The auth
 * row type rides along on `AUTH_ROW`, so `server.auth.upsert` is typed.
 */
export type AnyApp = { readonly schema: BuiltSchema; readonly [AUTH_ROW]?: unknown };

/** The auth row an app was configured with, or `AnyAuthRow` when that is not known. */
export type AuthOf<A> = A extends { readonly [AUTH_ROW]?: infer Auth }
  ? unknown extends Auth
    ? AnyAuthRow
    : Auth
  : AnyAuthRow;

/** What `configure(...).build` returns: the models, the built schema, and its functions. */
export type App<Es extends Entities = Entities, Auth = { readonly _id: string }> = {
  readonly schema: BuiltSchema<Es>;
  readonly [AUTH_ROW]?: Auth;
  query<Args extends object, Result>(
    fn: (db: QuerySets<Es>, ctx: { readonly auth: Auth | null }, args: Args) => Result | Promise<Result>,
    hash?: string,
  ): FunctionQuery<Args, Result>;
  mutation<Args extends object, Result>(
    fn: (db: MutSets<Es>, ctx: { readonly auth: Auth | null }, args: Args) => Result | Promise<Result>,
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

/** `Issue` → `issues`, `issue` → `issues`. The name queries use on `db`. `$Auth` is `auths`. */
export function collectionName(name: string): string {
  if (name === "$Auth") return "auths";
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

  constructor(readonly entities: Es) {
    // The key IS the name: stamp it onto each entity so standalone call sites
    // (Query.from(Todo), tx.edit(Todo, …)) can resolve predicates later.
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

/** A role name, or every named role plus a row `where`. */
export type RuleTermInput =
  | string
  | { readonly roles?: readonly string[]; readonly where?: Readonly<Record<string, unknown>> };

export type RuleListInput = {
  read?: readonly RuleTermInput[];
  create?: readonly RuleTermInput[];
  update?: readonly RuleTermInput[];
  delete?: readonly RuleTermInput[];
  fields?: Record<string, { read?: readonly RuleTermInput[]; write?: readonly RuleTermInput[] } | undefined>;
};

/** The list a compiled rule closes over. Absent on the built-in `$Auth` self-read. */
export function ruleList(fn: RuleFn): RuleListInput | undefined {
  return (fn as { list?: RuleListInput }).list;
}

/** A field path (`author.auth`) or one boolean on the auth row (`auth.isAdmin`). */
function isRoleValue(path: string): boolean {
  if (path.startsWith("$auth.")) return /^\$auth\.[A-Za-z_][A-Za-z0-9_]*$/.test(path);
  return /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(path);
}

function assertRuleList(spec: RuleListInput, known: Readonly<Record<string, string>>): void {
  for (const verb of ["read", "create", "update", "delete"] as const) assertRoleCheck(spec[verb], known, verb);
  for (const [field, bits] of Object.entries(spec.fields ?? {})) {
    assertRoleCheck(bits?.read, known, `fields.${field}.read`);
    assertRoleCheck(bits?.write, known, `fields.${field}.write`);
  }
}

function assertRoleCheck(value: unknown, known: Readonly<Record<string, string>>, where: string): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    throw new Error(
      `rules().${where} is a list of role names or { roles: ["teammate"], where: { status: Query.not("draft") } }.`,
    );
  }
  for (const term of value) assertTerm(term, known, where);
}

function assertTerm(term: unknown, known: Readonly<Record<string, string>>, where: string): void {
  if (typeof term === "string") {
    if (!(term in known)) throw new Error(`rules().${where} names an unknown role "${term}".`);
    return;
  }
  if (term === null || typeof term !== "object" || Array.isArray(term)) {
    throw new Error(`rules().${where} takes a role name or { roles, where }.`);
  }
  const clause = term as { roles?: unknown; where?: unknown };
  for (const key of Object.keys(clause)) {
    if (key !== "roles" && key !== "where") throw new Error(`rules().${where} has an unknown key "${key}".`);
  }
  if (clause.roles === undefined && clause.where === undefined) {
    throw new Error(`rules().${where} needs roles or a where.`);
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
  if (clause.where !== undefined && !isWhereRecord(clause.where)) {
    throw new Error(`rules().${where} where is an object, the same shape as a query where.`);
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
  Object.defineProperty(fn, "list", { value: spec });
  Object.defineProperty(fn, "toString", { value: () => `rules(${JSON.stringify(spec)})` });
  return fn;
}

function assertAuthField(name: string, builder: unknown): void {
  if (!(builder instanceof FieldBuilder)) {
    throw new Error(`Auth field "${name}" is not a field builder.`);
  }
  const type = builder.field.type;
  const types = Array.isArray(type) ? type : [type];
  if (types.some((item) => item === "ref" || item === "object" || item === "collab")) {
    throw new Error(`Auth field "${name}" must be a primitive. Refs are not allowed.`);
  }
  if (builder.field.multiple) throw new Error(`Auth field "${name}" cannot be a list.`);
}

/** `Schema.ref("User")` and `Schema.ref("$Auth")` resolve when the schema is defined. */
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
function schemaRef(name: "$Auth"): FieldBuilder<"ref", false, false, "$Auth">;
function schemaRef(name: string): FieldBuilder<"ref", false, false, string>;
function schemaRef(
  target: EntityDef | (() => EntityDef) | string,
): FieldBuilder<"ref", false, false, EntityDef | string> {
  if (typeof target === "string" && target.length === 0) {
    throw new Error("Schema.ref needs a model or a model name.");
  }
  return new FieldBuilder({ type: "ref", multiple: false, optional: false }, target as EntityDef);
}

/** Auth fields are primitives: a string, a number, a boolean, or `Schema.oneOf`. */
export type AuthShape = Record<string, FieldBuilder<"string" | "number" | "boolean", false, boolean, unknown, unknown>>;

/**
 * What `Schema.configure` returns. Models are derived from it with `from`, and
 * the app is built from those models with `build`. `build` accepts only models
 * from this same configured schema.
 */
export type ConfiguredSchema<A, Extra extends Entities, Auth> = {
  from<F extends EntityDef>(fields: F): AuthModel<F, A>;
  build<Es extends Record<string, EntityDef>>(entities: Es): App<Es & Extra, Auth>;
};

function configureSchema(auth: AuthShape | undefined) {
  const factory = nextFactory++;
  let authFields: EntityDef | undefined;
  if (auth) {
    for (const [name, builder] of Object.entries(auth)) {
      assertAuthField(name, builder);
    }
    authFields = { ...auth };
    const self: RuleFn = ({ auth: caller, row }) => ({ read: caller?._id === row._id });
    Object.defineProperty(authFields, RULES, { value: self, enumerable: false });
    Object.defineProperty(authFields, FACTORY, { value: factory });
  }

  const from = (modelFields: EntityDef) => {
    checkFields(modelFields);
    const attachRules = (known: Readonly<Record<string, string>>) => {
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
    const roles = (spec: Record<string, string>) => {
      for (const [name, path] of Object.entries(spec)) {
        if (typeof path !== "string" || !isRoleValue(path)) {
          throw new Error(`Role "${name}" needs a path ending on $Auth, or "$auth.<boolean>".`);
        }
      }
      Object.defineProperty(modelFields, ROLES, { value: spec, enumerable: false, configurable: true });
      attachRules(spec);
      return modelFields;
    };
    Object.defineProperty(modelFields, "roles", { enumerable: false, configurable: true, value: roles });
    Object.defineProperty(modelFields, FACTORY, { value: factory });
    return modelFields;
  };

  const build = (entities: Entities) => {
    for (const [name, entity] of Object.entries(entities)) {
      if (name === "$Auth") throw new Error('"$Auth" is reserved for the auth entity.');
      if (modelFactory(entity) !== factory) {
        throw new Error(`"${name}" was not derived from this schema. Use schema.from().`);
      }
    }
    const all: Entities = authFields ? { ...entities, $Auth: authFields } : { ...entities };
    resolveNamedRefs(all);
    const built = new BuiltSchema(all);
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

function configure<const A extends AuthShape>(options: {
  auth: A;
}): ConfiguredSchema<A, { $Auth: A }, AuthFieldsOf<A>>;
function configure(options?: { auth?: undefined }): ConfiguredSchema<{}, {}, { readonly _id: string }>;
function configure(options: { auth?: AuthShape } = {}): unknown {
  return configureSchema(options.auth);
}

export const Schema = {
  /**
   * Configure the schema first. Models are derived from it, and the app is
   * built from those models:
   *
   *   const AppSchema = Schema.configure({ auth: { isAdmin: Schema.boolean() } })
   *   const User = AppSchema.from({ name: Schema.string(), auth: Schema.ref("$Auth") })
   *   const app = AppSchema.build({ User })
   *
   * `auth` is optional. Without it there is no `$Auth` entity, and a role
   * cannot name one.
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
   * circular types, so each side of the cycle annotates its fields with an
   * interface (§4.4 shows the pattern; pinned in query.type-test.ts).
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

// -----------------------------------------------------------------------------
// §4.9 — Declarations: the schema as DATA
// -----------------------------------------------------------------------------

/**
 * One field, as data. The builders above are the typed form for code; this is
 * the same shape for a schema that arrives at runtime — declared by an agent
 * over a wire, stored in a cell, served to a browser. `entitiesFromDeclaration`
 * turns it into the very same builders, so everything downstream (validation,
 * the hash, queries, policies) is one mechanism.
 */
export type FieldDeclaration =
  | "string"
  | "number"
  | "boolean"
  | { collabText: true; optional?: boolean }
  | { type: "string" | "number" | "boolean"; multiple?: boolean; optional?: boolean }
  | { ref: string; multiple?: boolean; optional?: boolean }
  | { oneOf: readonly string[]; multiple?: boolean; optional?: boolean }
  | { object: Record<string, FieldDeclaration>; optional?: boolean };

export type EntityDeclaration = { fields: Record<string, FieldDeclaration> };

export type SchemaDeclaration = { entities: Record<string, EntityDeclaration> };

const ENTITY_NAME_RULE = /^[a-z][a-zA-Z0-9]*$/; // ids are `<name>_…`, so no underscores
const FIELD_NAME_RULE = /^[a-z][a-zA-Z0-9]*$/;

/** The part of a configured schema that derives a model. */
export type ModelSource = { from<F extends EntityDef>(fields: F): F };

/**
 * Build entities from a declaration, derived from `schema` like any model.
 * `base` are entities that already exist (a workspace's fixed ones): declared
 * refs may target them, and a declared name may not shadow them. Returns ONLY
 * the declared entities — spread them next to `base` into the same schema's
 * `build`. Every problem is thrown with its path.
 */
export function entitiesFromDeclaration(
  schema: ModelSource,
  declaration: SchemaDeclaration,
  base: Entities = {},
): Entities {
  if (typeof declaration !== "object" || declaration === null || typeof declaration.entities !== "object") {
    throw new Error('A schema declaration is { entities: { <name>: { fields: { … } } } }.');
  }
  const out: Entities = {};
  // Two passes: every entity object exists before any ref resolves, and refs
  // are thunks anyway (§4.4), so declared entities may point at each other.
  for (const name of Object.keys(declaration.entities)) {
    if (!ENTITY_NAME_RULE.test(name)) {
      throw new Error(`Entity "${name}": names are lowerCamelCase letters and digits (ids are "${name}_…").`);
    }
    if (base[name]) throw new Error(`Entity "${name}" already exists in this workspace and cannot be redeclared.`);
    out[name] = {};
  }
  const target = (ref: string, where: string): EntityDef => {
    const entity = out[ref] ?? base[ref];
    if (!entity) throw new Error(`${where}: there is no entity "${ref}" to reference.`);
    return entity;
  };
  for (const [name, entity] of Object.entries(declaration.entities)) {
    if (typeof entity !== "object" || entity === null || typeof entity.fields !== "object") {
      throw new Error(`Entity "${name}": expected { fields: { … } }.`);
    }
    for (const [field, spec] of Object.entries(entity.fields)) {
      const where = `${name}.${field}`;
      if (!FIELD_NAME_RULE.test(field) || field === "id") {
        throw new Error(`${where}: field names are lowerCamelCase; "id" is every row's own.`);
      }
      out[name]![field] = builderFromDeclaration(spec, where, target);
    }
  }
  // Derive each one only once its fields are in: `from` checks them. The
  // object stays the same, so refs captured above still point at it.
  for (const entity of Object.values(out)) schema.from(entity);
  return out;
}

function builderFromDeclaration(
  spec: FieldDeclaration,
  where: string,
  target: (ref: string, where: string) => EntityDef,
): AnyFieldBuilder {
  const scalar = (type: "string" | "number" | "boolean"): AnyFieldBuilder =>
    type === "string" ? Schema.string() : type === "number" ? Schema.number() : Schema.boolean();
  let builder: AnyFieldBuilder;
  let modifiers: { multiple?: boolean; optional?: boolean } = {};
  if (typeof spec === "string") {
    if (spec !== "string" && spec !== "number" && spec !== "boolean") {
      throw new Error(`${where}: "${spec}" is not a type — string, number, boolean, { ref }, { oneOf }, { object }.`);
    }
    builder = scalar(spec);
  } else if (typeof spec !== "object" || spec === null) {
    throw new Error(`${where}: a field is a type name or an object describing one.`);
  } else if ("ref" in spec) {
    const ref = spec.ref;
    if (typeof ref !== "string") throw new Error(`${where}: ref must name an entity.`);
    builder = Schema.ref(() => target(ref, where));
    modifiers = spec;
  } else if ("oneOf" in spec) {
    if (!Array.isArray(spec.oneOf) || spec.oneOf.length === 0 || !spec.oneOf.every((v) => typeof v === "string")) {
      throw new Error(`${where}: oneOf lists at least one string value.`);
    }
    builder = Schema.oneOf(...(spec.oneOf as [string, ...string[]]));
    modifiers = spec;
  } else if ("object" in spec) {
    const shape: ObjectShape = {};
    for (const [member, memberSpec] of Object.entries(spec.object)) {
      if (!FIELD_NAME_RULE.test(member)) throw new Error(`${where}.${member}: member names are lowerCamelCase.`);
      const built = builderFromDeclaration(memberSpec, `${where}.${member}`, target);
      if (built.field.type === "ref" || built.field.multiple) {
        throw new Error(`${where}.${member}: object members are single scalars — no refs, no lists (§4.7).`);
      }
      shape[member] = built as ObjectShape[string];
    }
    builder = Schema.object(shape);
    modifiers = { optional: spec.optional };
  } else if ("collabText" in spec) {
    builder = Schema.collabText();
    modifiers = { optional: true };
  } else if ("type" in spec) {
    if (spec.type !== "string" && spec.type !== "number" && spec.type !== "boolean") {
      throw new Error(`${where}: type must be string, number or boolean.`);
    }
    builder = scalar(spec.type);
    modifiers = spec;
  } else {
    throw new Error(`${where}: describe the field with type, ref, oneOf or object.`);
  }
  if (modifiers.multiple) builder = builder.multiple();
  if (modifiers.optional) builder = builder.optional();
  return builder;
}

/**
 * The declaration form of built entities — the inverse of
 * `entitiesFromDeclaration`, exact enough that rebuilding yields the same hash.
 * This is how a cell ships its whole schema (fixed entities included) to a
 * browser as data.
 */
export function declarationOf(entities: Entities): SchemaDeclaration {
  const out: SchemaDeclaration = { entities: {} };
  for (const [name, entity] of Object.entries(entities)) {
    const fields: Record<string, FieldDeclaration> = {};
    for (const [field, builder] of eachField(entity)) fields[field] = declarationOfField(builder);
    out.entities[name] = { fields };
  }
  return out;
}

function declarationOfField(builder: AnyFieldBuilder): FieldDeclaration {
  const { type, multiple, optional, values, shape } = builder.field;
  const modifiers = { ...(multiple ? { multiple: true } : {}), ...(optional ? { optional: true } : {}) };
  if (type === "ref") return { ref: entityName(refTarget(builder)!), ...modifiers };
  if (type === "collab") return { collabText: true, optional: true };
  if (values) return { oneOf: [...values], ...modifiers };
  if (type === "object") {
    const object: Record<string, FieldDeclaration> = {};
    for (const [member, memberField] of Object.entries(shape ?? {})) {
      object[member] = declarationOfMember(memberField);
    }
    return { object, ...(optional ? { optional: true } : {}) };
  }
  if (Array.isArray(type)) throw new Error("A union field has no declaration form (retype through oneOf).");
  const scalar = type as "string" | "number" | "boolean";
  return Object.keys(modifiers).length === 0 ? scalar : { type: scalar, ...modifiers };
}

function declarationOfMember(member: ObjectMemberField): FieldDeclaration {
  const modifiers = member.optional ? { optional: true } : {};
  if (member.values) return { oneOf: [...member.values], ...modifiers };
  if (member.shape) {
    const object: Record<string, FieldDeclaration> = {};
    for (const [name, nested] of Object.entries(member.shape)) object[name] = declarationOfMember(nested);
    return { object, ...modifiers };
  }
  if (Array.isArray(member.type)) throw new Error("A union member has no declaration form.");
  const scalar = member.type as "string" | "number" | "boolean";
  return member.optional ? { type: scalar, optional: true } : scalar;
}
