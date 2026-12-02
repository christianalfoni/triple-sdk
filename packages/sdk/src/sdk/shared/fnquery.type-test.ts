/**
 * Type-level tests for SPEC §6.11 — `npm run typecheck` IS the assertion.
 */

import { query, type EntityRow, type FunctionQueryResult } from "./fnquery.ts";
import { Schema, type FieldBuilder } from "./schema.ts";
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

const openForMe = query(async (db, args: { me: Ref }) => {
  const issues = await db.find(Issue, { owner: args.me });
  return issues
    .filter((issue) => issue.status !== "done")
    .map((issue) => ({ id: issue.id, title: issue.title }));
});

type Row = EntityRow<typeof Issue>;
type _title = Expect<Equal<Row["title"], string>>;
type _note = Expect<Equal<Row["note"], string | undefined>>;
type _owner = Expect<Equal<Row["owner"], Ref>>;
type _updated = Expect<Equal<Row["updatedAt"], number>>;
type _result = Expect<Equal<FunctionQueryResult<typeof openForMe>, { id: string; title: string }[]>>;

export type _anchors = [_title, _note, _owner, _updated, _result, FieldBuilder<"string", false, false>];

// @ts-expect-error owner is a ref, not a string
query(async (db) => db.find(Issue, { owner: "user_a" }));

// @ts-expect-error no such field
query(async (db) => db.find(Issue, { missing: true }));
