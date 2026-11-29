/**
 * Sync groups (SPEC §7.8).
 *
 * A group is the unit of replication: one append-only log, one monotonic
 * version, one set of members. Every subject lives in exactly one group.
 * Membership rows are server state; the `sync/member` facts that mirror them
 * into a user's private group are server writes too.
 */

import type { Id } from "./types.ts";

/**
 * The cell's shared log. Connecting joins it, because the edge already decided
 * this actor may enter the workspace — per-fact policy still filters inside it.
 * Every other shared group is created and joined explicitly.
 */
export const WORKSPACE_GROUP = "group:workspace";

/** Predicate of a membership fact. Clients may not write `sync/*`. */
export const SYNC_MEMBER = "sync/member";

export function privateGroupId(actor: Id): Id {
  return `private:${actor}`;
}

/** Subject of the membership fact mirrored into `actor`'s private group. */
export function membershipSubject(actor: Id, group: Id): Id {
  return `mem:${actor}:${group}`;
}

export function isSyncPredicate(predicate: string): boolean {
  return predicate === SYNC_MEMBER || predicate.startsWith("sync/");
}

export function isPrivateGroup(group: Id): boolean {
  return group.startsWith("private:");
}
