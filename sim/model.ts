/**
 * The simulated product: an issue tracker for many teams. Shared by the
 * server and the load generators, so both register and call the same
 * functions under the same hashes.
 */

import "../packages/sdk/src/sdk/shared/fnquery.ts";
import { Schema, type FieldBuilder, type ManyBuilder } from "../packages/sdk/src/sdk/shared/schema.ts";
import type { Ref } from "../packages/sdk/src/sdk/shared/types.ts";

// ---- size and timeline, overridable from the environment --------------------

const num = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

export const CLIENTS = num("SIM_CLIENTS", 2000);
export const TEAMS = num("SIM_TEAMS", 50);
export const ISSUES = num("SIM_ISSUES", 20000);

/** Seconds from the start, for every phase. */
export const TIMELINE = {
  /** Clients connect, spread evenly over this stretch. */
  rampEnd: num("SIM_RAMP_S", 20),
  /** People join and leave teams, from the server, between these. */
  churnStart: num("SIM_CHURN_START_S", 50),
  churnEnd: num("SIM_CHURN_END_S", 80),
  /** One team is hammered: power users write to it, its members look at it. */
  hotStart: num("SIM_HOT_START_S", 80),
  hotEnd: num("SIM_HOT_END_S", 100),
  /** Every client drops its connection and comes back at once. */
  storm: num("SIM_STORM_S", 105),
  /** Writes stop; whatever is in flight settles. */
  quiesce: num("SIM_QUIESCE_S", 125),
  /** Every client compares what it shows with the server. */
  check: num("SIM_CHECK_S", 135),
  end: num("SIM_END_S", 150),
};

/** The team hammered during the hot phase: the biggest. */
export const HOT_TEAM = 0;

// ---- schema ---------------------------------------------------------------------

const AppSchema = Schema.configure({ auth: { isAdmin: Schema.boolean() } });

export const User = AppSchema.from({ name: Schema.string(), auth: Schema.ref("$Auth") }).rules({ read: [{ where: {} }] });

type TeamFields = { name: FieldBuilder<"string", false, false>; members: ManyBuilder<MemberFields, "team"> };
type MemberFields = {
  team: FieldBuilder<"ref", false, false, TeamFields>;
  user: FieldBuilder<"ref", false, false, typeof User>;
};
export const Team: TeamFields = AppSchema.from({ name: Schema.string(), members: Schema.many((): MemberFields => Member, "team") });
export const Member: MemberFields = AppSchema.from({ team: Schema.ref((): TeamFields => Team), user: Schema.ref(User) });

export const Issue = AppSchema.from({
  title: Schema.string(),
  status: Schema.oneOf("open", "blocked", "done"),
  priority: Schema.number(),
  notes: Schema.string().optional(),
  owner: Schema.ref(User),
  team: Schema.ref(Team),
})
  .roles({ owner: "owner.auth", teammate: "team.members.user.auth" })
  .rules({
    read: ["owner", "teammate"],
    update: ["owner", "teammate"],
    fields: { notes: { read: ["owner"] } },
  });

export const app = AppSchema.build({ user: User, team: Team, member: Member, issue: Issue });

// ---- queries --------------------------------------------------------------------

/** A team's open issues: the board. Shared by the team. */
export const teamIssues = app.query(async (db, _ctx, { team }: { team: Ref<typeof Team> }) =>
  db.issues.where({ team, status: "open" }).select({ title: true, priority: true, owner: { name: true } }),
);

/** How many open issues a team has: the badge. */
export const teamCount = app.query(async (db, _ctx, { team }: { team: Ref<typeof Team> }) =>
  (await db.issues.where({ team, status: "open" })).length,
);

/** The caller's own issues, with their notes: one per person. */
export const myIssues = app.query(async (db, { auth }) =>
  db.issues.where({ owner: { auth } }).select({ title: true, status: true, notes: true }),
);

/** One issue, with notes when it is yours. */
export const issueDetail = app.query(async (db, _ctx, { id }: { id: string }) => {
  const issue = await db.issues.get(id);
  return issue ? { title: issue.title, status: issue.status, priority: issue.priority, notes: issue.notes ?? null } : null;
});

/** Urgent open issues across every team the caller may see: rows outside their teams ask about ownership. */
export const urgent = app.query(async (db) =>
  db.issues.where({ priority: 4, status: "open" }).select({ title: true, team: { name: true } }),
);

// ---- mutations ------------------------------------------------------------------

export const renameIssue = app.mutation(async (db, _ctx, { id, title }: { id: string; title: string }) => {
  await db.issues.update(id, { title });
});

export const setStatus = app.mutation(async (db, _ctx, { id, status }: { id: string; status: "open" | "blocked" | "done" }) => {
  await db.issues.update(id, { status });
});

export const reassign = app.mutation(async (db, _ctx, { id, owner }: { id: string; owner: Ref<typeof User> }) => {
  await db.issues.update(id, { owner });
});

export const createIssue = app.mutation(
  async (db, _ctx, { team, owner, title, priority }: { team: Ref<typeof Team>; owner: Ref<typeof User>; title: string; priority: number }) => {
    await db.issues.create({ title, status: "open", priority, team, owner });
  },
);

export const queries = { teamIssues, teamCount, myIssues, issueDetail, urgent };
export const mutations = { renameIssue, setStatus, reassign, createIssue };

// ---- seed: deterministic, so every process knows who is on which team ------------

/** A small seeded random generator (mulberry32): small seeds mix well from the first draw. */
export function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Team weights: a few big teams, a long tail of small ones. */
export function teamWeight(team: number): number {
  return 1 / (team + 1) ** 0.8;
}

function pickWeighted(random: () => number, weights: number[]): number {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let roll = random() * total;
  for (let index = 0; index < weights.length; index++) {
    roll -= weights[index]!;
    if (roll <= 0) return index;
  }
  return weights.length - 1;
}

/** Each user's teams at the start: one to three, bigger teams likelier. */
export function membershipsOf(user: number): number[] {
  const random = rng(user * 7919 + 17);
  const weights = Array.from({ length: TEAMS }, (_, team) => teamWeight(team));
  const count = 1 + Math.floor(random() * 3);
  const teams = new Set<number>();
  while (teams.size < count) teams.add(pickWeighted(random, weights));
  return [...teams];
}

export const userId = (user: number) => `user_${user}`;
export const authId = (user: number) => `$Auth_u${user}`;
export const teamId = (team: number) => `team_${team}`;
export const issueId = (issue: number) => `issue_${issue}`;
export const memberId = (user: number, team: number) => `member_${user}_${team}`;

/** Every team's members at the start. */
export function teamMembers(): number[][] {
  const members: number[][] = Array.from({ length: TEAMS }, () => []);
  for (let user = 0; user < CLIENTS; user++) for (const team of membershipsOf(user)) members[team]!.push(user);
  return members;
}

/** A title carrying who wrote it and when, so a watcher can time how long it took to arrive. */
export function stamp(base: string, writer: string): string {
  return `${base} ~${writer}@${Date.now()}`;
}

/** The writer and time in a stamped title, if it has them. */
export function readStamp(title: string): { writer: string; at: number } | undefined {
  const match = /~([^@\s]+)@(\d+)$/.exec(title);
  return match ? { writer: match[1]!, at: Number(match[2]) } : undefined;
}

export const WORDS = ["Login", "Search", "Export", "Billing", "Sync", "Upload", "Profile", "Settings", "Invite", "Report"];
