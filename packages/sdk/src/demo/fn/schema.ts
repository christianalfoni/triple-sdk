// Shape shared by the function-query tests. Policy stays in the test file.
import { Schema } from "../../sdk/shared/schema.ts";

export const User = Schema.from({
  name: Schema.string(),
});

export const Issue = Schema.from({
  title: Schema.string(),
  status: Schema.string(),
  note: Schema.string().optional(),
  owner: Schema.ref(User),
  updatedAt: Schema.number(),
});

export const app = Schema.define({ user: User, issue: Issue });
export const schema = app.schema;
