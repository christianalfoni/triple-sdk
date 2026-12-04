import {
  mutationGeneric,
  queryGeneric,
  type DataModelFromSchemaDefinition,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import type schema from "./schema.ts";

// What `./_generated/server.js` would export, built here so the functions
// typecheck without the Convex CLI's codegen, which needs a running backend.
type DataModel = DataModelFromSchemaDefinition<typeof schema>;
const query: QueryBuilder<DataModel, "public"> = queryGeneric;
const mutation: MutationBuilder<DataModel, "public"> = mutationGeneric;
import { v } from "convex/values";

const TEAMS = 20;
const PER_TEAM = 500;

async function requireMember(ctx: { auth: { getUserIdentity: () => Promise<{ subject: string } | null> }; db: any }, team: string) {
  // The connection already verified the JWT against auth.config.ts.
  // getUserIdentity reads that result. It does not check the signature again.
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("unauthenticated");
  const member = await ctx.db
    .query("members")
    .withIndex("by_user_team", (q: { eq: (field: string, value: string) => any }) => q.eq("user", identity.subject).eq("team", team))
    .unique();
  if (!member) throw new Error(`not a member of ${team}`);
}

export const openCount = query({
  args: { team: v.string() },
  handler: async (ctx, args) => {
    await requireMember(ctx, args.team);
    const issues = await ctx.db
      .query("issues")
      .withIndex("by_team", (q) => q.eq("team", args.team))
      .collect();
    let count = 0;
    for (const issue of issues) if (issue.status !== "done") count++;
    return count;
  },
});

export const openList = query({
  args: { team: v.string() },
  handler: async (ctx, args) => {
    await requireMember(ctx, args.team);
    const issues = await ctx.db
      .query("issues")
      .withIndex("by_team", (q) => q.eq("team", args.team))
      .collect();
    return issues
      .filter((issue) => issue.status !== "done")
      .map((issue) => ({ key: issue.key, title: issue.title, status: issue.status }));
  },
});

export const detail = query({
  args: { key: v.string(), team: v.string() },
  handler: async (ctx, args) => {
    await requireMember(ctx, args.team);
    const row = await ctx.db
      .query("issues")
      .withIndex("by_key", (q) => q.eq("key", args.key))
      .unique();
    if (!row || row.team !== args.team) return null;
    return { key: row.key, title: row.title, status: row.status };
  },
});

export const seedBatch = mutation({
  args: { team: v.number(), start: v.number() },
  handler: async (ctx, args) => {
    const end = Math.min(args.start + 100, PER_TEAM);
    const key = `issue_${args.team}_${args.start}`;
    const existing = await ctx.db
      .query("issues")
      .withIndex("by_key", (q) => q.eq("key", key))
      .unique();
    if (existing) return "already";
    for (let index = args.start; index < end; index++) {
      await ctx.db.insert("issues", {
        key: `issue_${args.team}_${index}`,
        team: `team_${args.team}`,
        title: `Issue ${args.team}.${index}`,
        status: "open",
      });
    }
    return "seeded";
  },
});

export const seedMembers = mutation({
  args: { start: v.number(), end: v.number() },
  handler: async (ctx, args) => {
    for (let index = args.start; index < args.end; index++) {
      const user = `user_${index}`;
      const team = `team_${index % TEAMS}`;
      const existing = await ctx.db
        .query("members")
        .withIndex("by_user_team", (q) => q.eq("user", user).eq("team", team))
        .unique();
      if (existing) continue;
      await ctx.db.insert("members", { user, team });
    }
  },
});

export const setStatus = mutation({
  args: {
    key: v.string(),
    title: v.string(),
    counterKey: v.string(),
    counterStatus: v.string(),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("issues")
      .withIndex("by_key", (q) => q.eq("key", args.key))
      .unique();
    const counter = await ctx.db
      .query("issues")
      .withIndex("by_key", (q) => q.eq("key", args.counterKey))
      .unique();
    if (!row || !counter) throw new Error(`missing ${args.key}`);
    await requireMember(ctx, row.team);
    await requireMember(ctx, counter.team);
    await ctx.db.patch(row._id, { status: "open", title: args.title });
    await ctx.db.patch(counter._id, { status: args.counterStatus });
  },
});

export const teamCount = TEAMS;
