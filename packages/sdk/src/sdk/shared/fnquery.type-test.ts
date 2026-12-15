/**
 * Type-level tests for SPEC §6.11 — `npm run typecheck` IS the assertion.
 */

import { Query, type EntityRow, type FunctionQueryResult, type Selected } from "./fnquery.ts";
import { Schema, type FieldBuilder } from "./schema.ts";
import type { Ref } from "./types.ts";

const AppSchema = Schema.configure();

type Equal<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

const User = AppSchema.from({ name: Schema.string() });
const Issue = AppSchema.from({
  title: Schema.string(),
  status: Schema.string(),
  note: Schema.string().optional(),
  owner: Schema.ref(User),
  updatedAt: Schema.number(),
});

const app = AppSchema.build({ user: User, issue: Issue });

const openForMe = app.query(async (db, { actor }) => {
  const open = await db.issues.where({ owner: actor?._id, status: Query.not("done") }).select({ title: true });
  return open.map((issue) => ({ title: issue.title }));
});

type Row = EntityRow<typeof Issue>;
type _title = Expect<Equal<Row["title"], string>>;
type _note = Expect<Equal<Row["note"], string | undefined>>;
type _owner = Expect<Equal<Row["owner"], Ref>>;
type _updated = Expect<Equal<Row["updatedAt"], number>>;
type _result = Expect<Equal<FunctionQueryResult<typeof openForMe>, { title: string }[]>>;

export type _anchors = [_title, _note, _owner, _updated, _result, FieldBuilder<"string", false, false>];

// `select` types a multiple field as an array and an optional one as `| undefined`.
const Labelled = AppSchema.from({ labels: Schema.string().multiple(), note: Schema.string().optional() });
type Picked = Selected<typeof Labelled, { labels: true; note: true }>;
type _labels = Expect<Equal<Picked["labels"], string[]>>;
type _pickedNote = Expect<Equal<Picked["note"], string | undefined>>;
export type _selectAnchors = [_labels, _pickedNote];

// A caller id is a string. The read coerces it to `{ id }` on a ref field.
app.query(async (db, { actor }) => db.issues.where({ owner: actor?._id }));

// A nested object walks the ref and filters the target by its fields.
app.query(async (db) => db.issues.where({ owner: { name: "Ada" } }));

// @ts-expect-error no such field
app.query(async (db) => db.issues.where({ missing: true }));

// @ts-expect-error name is not a field of a bare ref value, and User has no "missing"
app.query(async (db) => db.issues.where({ owner: { missing: true } }));
