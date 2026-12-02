import { mutation, query } from "./_generated/server.js";
import { v } from "convex/values";

const TEAMS = 20;
const PER_TEAM = 25;

export const openCount = query({
  args: { team: v.string() },
  handler: async (ctx, args) => {
    const issues = await ctx.db
      .query("issues")
      .withIndex("by_team", (q) => q.eq("team", args.team))
      .collect();
    let count = 0;
    for (const issue of issues) if (issue.status !== "done") count++;
    return count;
  },
});

export const seed = mutation({
  args: {},
  handler: async (ctx) => {
    const existing = await ctx.db.query("issues").take(1);
    if (existing.length > 0) return "already";
    for (let team = 0; team < TEAMS; team++) {
      for (let index = 0; index < PER_TEAM; index++) {
        await ctx.db.insert("issues", {
          key: `issue_${team}_${index}`,
          team: `team_${team}`,
          title: `Issue ${team}.${index}`,
          status: "open",
        });
      }
    }
    return "seeded";
  },
});

export const setStatus = mutation({
  args: { key: v.string(), status: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("issues")
      .withIndex("by_key", (q) => q.eq("key", args.key))
      .unique();
    if (!row) throw new Error(`missing ${args.key}`);
    await ctx.db.patch(row._id, { status: args.status });
  },
});
