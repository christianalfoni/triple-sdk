/**
 * The server's one question-answerer for access: who may read a triple, see a
 * row, or make a write, and which rows a write may have moved in or out of
 * someone's view.
 *
 * Two implementations answer it. A closure `Policy` (the escape hatch), and the
 * `.roles()` / `.rules()` on the models. Every path the server has — function
 * queries, declarative queries, raw transacts, the delta stream, catch-up
 * replay, collaborative text, ephemeral broadcasts — asks the guard, so a rule
 * written on a model holds on all of them.
 */

import {
  accessAllows,
  signatureFor,
  checkRoleWrite,
  holdersView,
  roleReadFilter,
  rolePathPredicates,
  shareHolders,
  visibilityRoots,
} from "../shared/access.ts";
import { modelRules, subjectEntityName, type BuiltSchema } from "../shared/schema.ts";
import type { Delta, Id, Readable, Triple } from "../shared/types.ts";
import { canSeeSubject, checkWrite, createFilterFactory, type Policy } from "./policy.ts";

export type Guard = {
  readonly kind: "policy" | "roles";
  /**
   * One factory per store state, shared across callers: fan-out builds one for
   * the state before a write and one for after, then asks it per subscriber.
   */
  filterFactory(store: Readable): (actor: Id) => (triple: Triple) => boolean;
  /** May this caller see this row at all? */
  canSee(store: Readable, actor: Id, subject: Id): boolean;
  /** A rejection reason, or null. `store` is the state before the write. */
  checkWrite(store: Readable, actor: Id, delta: Delta, deleted: ReadonlySet<Id>): string | null;
  /** Rows whose visibility this write may have changed, for anyone (§10.6). */
  affected(delta: Delta, pre: Readable, post: Readable): Set<Id>;
  /**
   * Optional. For a fan-out over these rows: filters for the state before and
   * after, and a signature such that callers with the same one see the same
   * triples of these rows. The server filters once per signature.
   */
  /**
   * Optional. Told of every delta the store applied, right after it applied
   * it: a guard that keeps answers across writes forgets the ones it moved.
   */
  applied?(delta: Delta): void;
  fanOut?(
    pre: Readable,
    post: Readable,
    subjects: readonly Id[],
    delta: Delta,
  ): {
    before: (actor: Id) => (triple: Triple) => boolean;
    after: (actor: Id) => (triple: Triple) => boolean;
    signature: (actor: Id) => string;
  };
};

export function policyGuard(policy: Policy): Guard {
  return {
    kind: "policy",
    filterFactory: (store) => createFilterFactory(store, policy),
    canSee: (store, actor, subject) => canSeeSubject(store, policy, actor, subject),
    checkWrite: (store, actor, delta, deleted) => checkWrite(store, policy, actor, delta, deleted),
    affected(delta, pre, post) {
      const affected = new Set<Id>();
      for (const [subject, predicate] of [...delta.added, ...delta.removed]) {
        const paths = policy.dependencies.get(predicate);
        if (!paths) continue;
        for (const path of paths) {
          let level = new Set<Id>([subject]);
          for (let i = path.length - 1; i >= 0; i--) {
            const refPredicate = path[i]!;
            const next = new Set<Id>();
            for (const mid of level) {
              for (const [s] of pre.match([undefined, refPredicate, { _id: mid }])) next.add(s);
              for (const [s] of post.match([undefined, refPredicate, { _id: mid }])) next.add(s);
            }
            level = next;
          }
          for (const root of level) affected.add(root);
        }
      }
      return affected;
    },
  };
}

/**
 * The roles on the models, as a guard. Undefined when no model has rules: an
 * app without auth or rules is open, and the server skips every check.
 */
export function rolesGuard(built: BuiltSchema): Guard | undefined {
  const entities = built.entities;
  if (!Object.values(entities).some((entity) => modelRules(entity))) return undefined;
  // How many applied writes have touched a role path. Holder sets found on the
  // server's storage are kept while it stays the same: a title or status
  // write does not move who holds a row's roles, a membership write does.
  let rolePaths = 0;
  return {
    kind: "roles",
    applied(delta) {
      const onPaths = rolePathPredicates(entities);
      if ([...delta.added, ...delta.removed].some((triple) => onPaths.has(triple[1]))) rolePaths++;
    },
    // One factory serves every subscriber of a fan-out: the holders view finds
    // each changed row's role holders once instead of once per caller.
    filterFactory(store) {
      const view = holdersView(store);
      return (actor) => roleReadFilter(view, entities, actor);
    },
    canSee(store, actor, subject) {
      const entity = entities[subjectEntityName(subject)];
      if (!entity) return false;
      return accessAllows(store, entity, actor, subject);
    },
    checkWrite: (store, actor, delta, deleted) => checkRoleWrite(store, entities, actor, delta, deleted),
    affected: (delta, pre, post) => visibilityRoots(entities, delta, pre, post),
    fanOut(pre, post, subjects, delta) {
      // `pre` is the server's storage as committed: its holder sets keep
      // until an applied write touches a role path.
      const before = holdersView(pre, rolePaths);
      const after = holdersView(post);
      // A title or status write moves no role holder: the rows' holders after
      // it are the ones before it, so the after state reuses those walks.
      const onPaths = rolePathPredicates(entities);
      if (![...delta.added, ...delta.removed].some((triple) => onPaths.has(triple[1]))) shareHolders(after, before);
      return {
        before: (actor) => roleReadFilter(before, entities, actor),
        after: (actor) => roleReadFilter(after, entities, actor),
        signature: signatureFor(entities, subjects, [before, after]),
      };
    },
  };
}
