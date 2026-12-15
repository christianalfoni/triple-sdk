/**
 * The workload: how many people, teams and issues, the timeline, and the
 * deterministic seed every process derives memberships from. The product
 * itself (schema, queries, client, server) is in app/.
 */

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
export const actorOf = (user: number) => `$actor_u${user}`;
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
