/**
 * Row and value types: what a field holds, and the shape of a row read from
 * an entity. Query functions (`db.<entity>.get` / `.where().select()`),
 * mutations and transactions all type their rows with these.
 *
 * Keys are BARE field names: a row is read from one entity, so the namespace
 * is implied, and nesting into a ref switches to the target entity's fields.
 */

import type { EntityDef, FieldBuilder, FieldType } from "./schema.ts";
import type { Id, ObjectValue, Ref } from "./types.ts";

/** A field's declared type → the JS type it holds. */
export type ValueOfType<T extends FieldType> = T extends "string"
  ? string
  : T extends "number"
    ? number
    : T extends "boolean"
      ? boolean
      : T extends "ref"
        ? Ref
        : T extends "object"
          ? ObjectValue // untyped fallback; ValueOfField derives the real shape
          : T extends "collab"
            ? string
            : never;

/** §4.7 — the TS type an object field's declared shape produces. */
export type ObjectValueOf<S> = {
  [K in keyof S as S[K] extends FieldBuilder<FieldType, false, false, unknown>
    ? K
    : never]: ValueOfField<S[K]>;
} & {
  [K in keyof S as S[K] extends FieldBuilder<FieldType, false, true, unknown>
    ? K
    : never]?: ValueOfField<S[K]>;
};

/** The value type a field builder accepts and yields — a `oneOf` yields its literal union (§4.8). */
export type ValueOfField<B> =
  B extends FieldBuilder<infer T, boolean, boolean, infer R, infer L>
    ? unknown extends L
      ? T extends "object"
        ? ObjectValueOf<R>
        : ValueOfType<T>
      : L
    : never;

/**
 * The shape a selection produces. Keys are the bare field names — there is no
 * namespace to strip, because the selection was scoped to an entity all along.
 *
 * `Strict` (the default) trusts §4.5: a required single field types as `T`, an
 * `.optional()` one as `T | undefined`, a multiple as `T[]`. The lenient form
 * (`Strict = false`, everything `| undefined`) is for a state where those
 * guarantees may not hold yet, such as before a create lands.
 */
export type EntityResult<
  E extends EntityDef,
  Sel,
  Strict extends boolean = true,
> = { readonly _id: Id } & {
  [K in keyof Sel & keyof E & string]: FieldResult<E[K], Sel[K], Strict>;
};

type Presence<V, O, Strict> = Strict extends true
  ? O extends true
    ? V | undefined
    : V
  : V | undefined;

/**
 * One field's type in a row. `multiple` decides array vs scalar and `optional`
 * decides `| undefined`, mirroring the runtime rules (§4.5) so the static type
 * and the value cannot disagree.
 */
type FieldResult<B, Sel, Strict extends boolean> =
  B extends FieldBuilder<FieldType, infer M, infer O, infer R>
    ? Sel extends boolean // `true` in the source; widened inside nested selections
      ? M extends true
        ? ValueOfField<B>[]
        : Presence<ValueOfField<B>, O, Strict>
      : R extends EntityDef
        ? M extends true
          ? EntityResult<R, Sel, Strict>[]
          : Presence<EntityResult<R, Sel, Strict>, O, Strict>
        : never
    : never;
