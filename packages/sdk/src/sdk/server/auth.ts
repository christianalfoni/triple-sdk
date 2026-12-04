/**
 * Server-side auth writes, and the connection index.
 *
 * `upsert` and `delete` go through `commit`, so a connected caller is refreshed
 * and their queries re-run. Clients cannot take this path.
 */

import { rememberAuth, readAuth, authSubject, AUTH_ENTITY } from "../shared/auth.ts";
import { FieldBuilder, type AnyAuthRow } from "../shared/schema.ts";
import type { Id } from "../shared/types.ts";
import type { TripleServer } from "./server.ts";

type Conn = { actor: Id };

/** The fields `upsert` writes: the auth row without `_id`, which the system assigns. */
export type AuthWrite<Auth> = { -readonly [K in keyof Auth as K extends "_id" ? never : K]: Auth[K] };

export class ConnectionAuth<Auth = AnyAuthRow> {
  readonly #byAuth = new Map<string, Set<Conn>>();

  // The server's own auth type does not matter here: this class only reads its storage and schema.
  constructor(private readonly server: TripleServer<any>) {}

  /** Create or replace the auth row for a verified token. Returns the subject id. */
  upsert(id: string, fields: AuthWrite<Auth>): string {
    const entity = this.server.built.entities[AUTH_ENTITY];
    if (!entity) throw new Error("This schema has no auth. Configure it with Schema.configure({ auth }).");
    const subject = authSubject(id);
    const tx = this.server.transaction();
    const row = tx.edit(entity, subject) as unknown as Record<string, unknown>;
    for (const [field, value] of Object.entries(fields as Record<string, unknown>)) {
      if (!(entity[field] instanceof FieldBuilder)) {
        throw new Error(`$Auth has no field "${field}".`);
      }
      row[field] = value;
    }
    this.server.commit(tx);
    return subject;
  }

  /** Remove the auth row. Connected callers with this id are refreshed. */
  delete(id: string): void {
    if (!this.server.built.entities[AUTH_ENTITY]) {
      throw new Error("This schema has no auth. Configure it with Schema.configure({ auth }).");
    }
    const tx = this.server.transaction();
    tx.delete(authSubject(id));
    this.server.commit(tx);
  }

  attach(conn: Conn): void {
    let set = this.#byAuth.get(conn.actor);
    if (!set) this.#byAuth.set(conn.actor, (set = new Set()));
    set.add(conn);
    const entity = this.server.built.entities[AUTH_ENTITY];
    if (entity) rememberAuth(this.server.storage, conn.actor, readAuth(this.server.storage, entity, conn.actor));
  }

  detach(conn: Conn): void {
    const set = this.#byAuth.get(conn.actor);
    if (!set) return;
    set.delete(conn);
    if (set.size === 0) this.#byAuth.delete(conn.actor);
  }

  /** Actors with a live connection for this auth subject. */
  actors(authId: string): string[] {
    return this.#byAuth.has(authId) ? [authId] : [];
  }

  reload(authId: string): void {
    const entity = this.server.built.entities[AUTH_ENTITY];
    if (!entity) return;
    rememberAuth(this.server.storage, authId, readAuth(this.server.storage, entity, authId));
  }
}
