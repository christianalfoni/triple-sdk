// The demo's query functions. Imported by the client (which runs them locally
// on its cache) and registered on the server by hash (see ../server/registry.ts):
// the client sends `{ hash, args }`, never code. Every function reads through
// the rules on the models, so a caller only ever gets rows they may see.
//
// They must be exported consts: the build step finds them by name.

import { Query } from "../../sdk/shared/fnquery.ts";
import { app } from "./schema.ts";

/** The signed-in caller's todos, ordered by text, with the owner's name. */
export const myTodos = app.query(async (db, { actor }) => {
  if (!actor) return [];
  return db.todos
    .where({ owner: { actor: actor._id } })
    .orderBy("text")
    .select({ text: true, completed: true, tags: true, owner: { name: true } });
});

/** A team's todos. Visible to its members only — the rule on Todo says so. */
export const teamTodos = app.query(async (db, _ctx, args: { team: string }) =>
  db.todos.where({ team: args.team }).select({ text: true, completed: true, owner: { name: true } }),
);

/** Every todo the caller may see. Someone else's private todo is not hidden by a where: it is absent. */
export const everyTodo = app.query(async (db) =>
  db.todos.where({ completed: [true, false] }).select({ text: true }),
);

/** A user's first `limit` todos by text: a live window the server keeps full. */
export const firstTodos = app.query(async (db, _ctx, args: { owner: string; limit: number }) =>
  db.todos.where({ owner: args.owner }).orderBy("text").limit(args.limit).select({ text: true }),
);

/** One todo by id, or null when it is absent or not yours to see. */
export const oneTodo = app.query(async (db, _ctx, args: { id: string }) =>
  db.todos.get(args.id).select({ text: true, position: true }),
);

/** A user and their todos: the join is two reads in one function. */
export const userWithTodos = app.query(async (db, _ctx, args: { user: string }) => {
  const user = await db.users.get(args.user).select({ name: true });
  if (!user) return null;
  const todos = await db.todos.where({ owner: args.user }).orderBy("text").select({ text: true });
  return { name: user.name, todos };
});

/** A user's todos that are not done. */
export const openTodos = app.query(async (db, _ctx, args: { owner: string }) =>
  db.todos.where({ owner: args.owner, completed: Query.not(true) }).select({ text: true, completed: true }),
);

/** Todos owned by any of these users. */
export const todosOf = app.query(async (db, _ctx, args: { owners: string[] }) =>
  db.todos.where({ owner: args.owners.map((_id) => ({ _id })) }).select({ text: true }),
);

/** A user's name. */
export const userName = app.query(async (db, _ctx, args: { user: string }) =>
  db.users.get(args.user).select({ name: true }),
);
