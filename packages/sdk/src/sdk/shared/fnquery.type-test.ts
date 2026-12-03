/**
 * Type-level tests for SPEC §6.11 — `npm run typecheck` IS the assertion.
 */

import { query, type EntityRow, type FunctionQueryResult } from "./fnquery.ts";
import { Schema, not, type FieldBuilder } from "./schema.ts";
import type { Ref } from "./types.ts";

type Equal<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

const User = Schema.from({ name: Schema.string() });
const Issue = Schema.from({
  title: Schema.string(),
  status: Schema.string(),
  note: Schema.string().optional(),
  owner: Schema.ref(User),
  updatedAt: Schema.number(),
});

const schema = Schema.build({ user: User, issue: Issue });

const openForMe = query<typeof schema>()(async (db, { me }) => {
  const open = await db.issues.where({ owner: me, status: not("done") });
  return open.map((issue) => ({ id: issue.id, title: issue.title }));
});

type Row = EntityRow<typeof Issue>;
type _title = Expect<Equal<Row["title"], string>>;
type _note = Expect<Equal<Row["note"], string | undefined>>;
type _owner = Expect<Equal<Row["owner"], Ref>>;
type _updated = Expect<Equal<Row["updatedAt"], number>>;
type _result = Expect<Equal<FunctionQueryResult<typeof openForMe>, { id: string; title: string }[]>>;

export type _anchors = [_title, _note, _owner, _updated, _result, FieldBuilder<"string", false, false>];

// A caller id is a string. The read coerces it to `{ id }` on a ref field.
query<typeof schema>()(async (db, { me }) => db.issues.where({ owner: me }));

// @ts-expect-error no such field
query<typeof schema>()(async (db) => db.issues.where({ missing: true }));
