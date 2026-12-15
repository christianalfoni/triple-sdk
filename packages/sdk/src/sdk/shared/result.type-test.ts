/**
 * Type-level tests for row types (§4.5) — `npm run typecheck` IS the assertion.
 */

import type { EntityResult } from "./result.ts";
import { Schema } from "./schema.ts";
import type { Ref } from "./types.ts";

const AppSchema = Schema.configure();

type Equal<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false;
type Expect<T extends true> = T;
type Flat<T> = T extends object ? { [K in keyof T]: T[K] } : T;

const User = AppSchema.from({ name: Schema.string() });
const Todo = AppSchema.from({
  text: Schema.string(), // required — the default (§4.5)
  note: Schema.string().optional(),
  priority: Schema.union(Schema.string(), Schema.number()), // transitional retype (§4.5)
  tags: Schema.string().multiple(),
  owner: Schema.ref(User), // required ref
  reviewer: Schema.ref(User).optional(),
});

type Row = EntityResult<
  typeof Todo,
  { text: true; note: true; priority: true; tags: true; owner: { name: true }; reviewer: true }
>;

/** Required single → T. Optional → T | undefined. Multiple → T[]. */
type _text = Expect<Equal<Row["text"], string>>;
type _note = Expect<Equal<Row["note"], string | undefined>>;
type _tags = Expect<Equal<Row["tags"], string[]>>;

/** A union field is just a union of its members' value types. */
type _priority = Expect<Equal<Row["priority"], string | number>>;

/** A required ref followed → the nested row, present. Optional ref → | undefined. */
type _owner = Expect<Equal<Flat<Row["owner"]>, { readonly _id: string; name: string }>>;
type _reviewer = Expect<Equal<Row["reviewer"], Ref | undefined>>;

type _id = Expect<Equal<Row["_id"], string>>;

/** The LENIENT form: every field `| undefined`, for a state with no guarantees yet. */
type Lenient = EntityResult<typeof Todo, { text: true; owner: true }, false>;
type _lenientText = Expect<Equal<Lenient["text"], string | undefined>>;
type _lenientOwner = Expect<Equal<Lenient["owner"], Ref | undefined>>;

// @ts-expect-error — union members must be scalars, not refs
Schema.union(Schema.string(), Schema.ref(User));

export type {
  _text, _note, _tags, _priority, _owner, _reviewer, _id, _lenientText, _lenientOwner,
};

// -----------------------------------------------------------------------------
// §4.4 — mutually-referencing entities: thunk refs + interface annotations
// -----------------------------------------------------------------------------

// type aliases, not interfaces: only aliases carry the implicit index
// signature that EntityDef (a Record) requires.
type PersonSchema = {
  name: Schema.String;
  dog: Schema.Optional<Schema.Ref<DogSchema>>;
};
type DogSchema = {
  called: Schema.String;
  human: Schema.Ref<PersonSchema>;
};
const Person = AppSchema.from({
  name: Schema.string(),
  dog: Schema.ref((): DogSchema => Dog).optional(),
});
const Dog = AppSchema.from({
  called: Schema.string(),
  human: Schema.ref((): PersonSchema => Person),
});
export const cyclic = AppSchema.build({ person: Person, dog: Dog }).schema;

// traversal works in BOTH directions, through the cycle:
type CycleRow = EntityResult<typeof Person, { name: true; dog: { called: true; human: { name: true } } }>;
type CycleDog = Flat<NonNullable<CycleRow["dog"]>>;
type _ccalled = Expect<Equal<CycleDog["called"], string>>;
type _chuman = Expect<Equal<Flat<CycleDog["human"]>, { readonly _id: string; name: string }>>;
export type _cycleAssertions = [_ccalled, _chuman];

// A type that disagrees with its model is an error on the thunk: here the type
// says `called` is optional, the model says it is required.
type LooseDogSchema = { called: Schema.Optional<Schema.String>; human: Schema.Ref<PersonSchema> };
// @ts-expect-error the model's `called` is required, not optional
AppSchema.from({ dog: Schema.ref((): LooseDogSchema => Dog) });
