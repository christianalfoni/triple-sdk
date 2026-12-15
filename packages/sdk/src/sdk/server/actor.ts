/**
 * Server-side actor writes, and the connection index.
 *
 * `upsert` and `delete` go through `commit`, so a connected caller is refreshed
 * and their queries re-run. Clients cannot take this path.
 */

import { rememberActor, readActor, actorSubject, ACTOR_ENTITY } from "../shared/actor.ts";
import { FieldBuilder, type AnyActorRow } from "../shared/schema.ts";
import type { Id } from "../shared/types.ts";
import type { TripleServer } from "./server.ts";

type Conn = { actorId: Id };

/** The fields `upsert` writes: the actor row without `_id`, which the system assigns. */
export type ActorWrite<Actor> = { -readonly [K in keyof Actor as K extends "_id" ? never : K]: Actor[K] };

export class ConnectionActor<Actor = AnyActorRow> {
  readonly #byActor = new Map<string, Set<Conn>>();

  // The server's own actor type does not matter here: this class only reads its storage and schema.
  constructor(private readonly server: TripleServer<any>) {}

  /** Create or replace the actor row for a verified token. Returns the subject id. */
  upsert(id: string, fields: ActorWrite<Actor>): string {
    const entity = this.server.built.entities[ACTOR_ENTITY];
    if (!entity) throw new Error("This schema has no actor. Configure it with Schema.configure({ actor }).");
    const subject = actorSubject(id);
    const tx = this.server.transaction();
    const row = tx.edit(entity, subject) as unknown as Record<string, unknown>;
    for (const [field, value] of Object.entries(fields as Record<string, unknown>)) {
      if (!(entity[field] instanceof FieldBuilder)) {
        throw new Error(`$actor has no field "${field}".`);
      }
      row[field] = value;
    }
    this.server.commit(tx);
    return subject;
  }

  /** Remove the actor row. Connected callers with this id are refreshed. */
  delete(id: string): void {
    if (!this.server.built.entities[ACTOR_ENTITY]) {
      throw new Error("This schema has no actor. Configure it with Schema.configure({ actor }).");
    }
    const tx = this.server.transaction();
    tx.delete(actorSubject(id));
    this.server.commit(tx);
  }

  attach(conn: Conn): void {
    let set = this.#byActor.get(conn.actorId);
    if (!set) this.#byActor.set(conn.actorId, (set = new Set()));
    set.add(conn);
    const entity = this.server.built.entities[ACTOR_ENTITY];
    if (entity) rememberActor(this.server.storage, conn.actorId, readActor(this.server.storage, entity, conn.actorId));
  }

  detach(conn: Conn): void {
    const set = this.#byActor.get(conn.actorId);
    if (!set) return;
    set.delete(conn);
    if (set.size === 0) this.#byActor.delete(conn.actorId);
  }

  /** Actors with a live connection for this actor subject. */
  actors(actorId: string): string[] {
    return this.#byActor.has(actorId) ? [actorId] : [];
  }

  reload(actorId: string): void {
    const entity = this.server.built.entities[ACTOR_ENTITY];
    if (!entity) return;
    rememberActor(this.server.storage, actorId, readActor(this.server.storage, entity, actorId));
  }
}
