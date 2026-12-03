import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  issues: defineTable({
    key: v.string(),
    team: v.string(),
    title: v.string(),
    status: v.string(),
  })
    .index("by_team", ["team"])
    .index("by_key", ["key"]),
  members: defineTable({
    user: v.string(),
    team: v.string(),
  }).index("by_user_team", ["user", "team"]),
});
