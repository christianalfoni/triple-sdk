/**
 * The server's one question-answerer for access: who may read a triple, see a
 * row, or make a write, and which rows a write may have moved in or out of
 * someone's view.
 *
 * The `.roles()` / `.rules()` on the models answer it. Every path the server
 * has — query functions, mutations, raw transacts and their acks, collaborative
 * text, presence, ephemeral broadcasts — asks the guard, so a rule written on a
 * model holds on all of them.
 */

import {
  accessAllows,
  checkRoleWrite,
  roleReadFilter,
  visibilityRoots,
} from "../shared/access.ts";
import { modelRules, subjectEntityName, type BuiltSchema } from "../shared/schema.ts";
import type { Delta, Id, Readable, Triple } from "../shared/types.ts";

export type Guard = {
  readonly kind: "roles";
  /** One factory per store state, shared across callers. */
  filterFactory(store: Readable): (actor: Id) => (triple: Triple) => boolean;
  /** May this caller see this row at all? */
  canSee(store: Readable, actor: Id, subject: Id): boolean;
  /** A rejection reason, or null. `store` is the state before the write. */
  checkWrite(store: Readable, actor: Id, delta: Delta, deleted: ReadonlySet<Id>): string | null;
  /** Rows whose visibility this write may have changed, for anyone (§10.6). */
  affected(delta: Delta, pre: Readable, post: Readable): Set<Id>;
};

/**
 * The roles on the models, as a guard. Undefined when no model has rules: an
 * app without auth or rules is open, and the server skips every check.
 */
export function rolesGuard(built: BuiltSchema): Guard | undefined {
  const entities = built.entities;
  if (!Object.values(entities).some((entity) => modelRules(entity))) return undefined;
  return {
    kind: "roles",
    // One caller at a time (a write's author, a collaborator): their roles
    // walk from their own memberships, cached per caller. The holders view,
    // which finds every holder of a row, paid off only when a commit was
    // filtered for every connection; for one author it walked all 560
    // members of a team to answer about one.
    filterFactory(store) {
      return (actor) => roleReadFilter(store, entities, actor);
    },
    canSee(store, actor, subject) {
      const entity = entities[subjectEntityName(subject)];
      if (!entity) return false;
      return accessAllows(store, entity, actor, subject);
    },
    checkWrite: (store, actor, delta, deleted) => checkRoleWrite(store, entities, actor, delta, deleted),
    affected: (delta, pre, post) => visibilityRoots(entities, delta, pre, post),
  };
}
