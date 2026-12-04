// Shape shared by the function-query tests. Policy stays in the test file.
import { Schema } from "../../sdk/shared/schema.ts";

// These tests write with raw operations too, so the schema opts in.
const AppSchema = Schema.configure({ rawWrites: true });

export const User = AppSchema.from({
  name: Schema.string(),
});

export const Issue = AppSchema.from({
  title: Schema.string(),
  status: Schema.string(),
  note: Schema.string().optional(),
  owner: Schema.ref(User),
  updatedAt: Schema.number(),
});

export const app = AppSchema.build({ user: User, issue: Issue });
export const schema = app.schema;
