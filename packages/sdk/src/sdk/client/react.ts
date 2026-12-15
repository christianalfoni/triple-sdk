/**
 * React binding — the hook that hides the watch lifecycle.
 *
 * `useQuery` owns consumption of a query function: create the watch, subscribe,
 * re-render on change, close on unmount — the `watch()/subscribe()/close()`
 * choreography an app would otherwise hand-write per component.
 *
 * A watch is the query function plus its arguments. The hook compares the
 * arguments by value (canonical JSON), so an inline `{ team }` literal does
 * not open a new watch on every render:
 *
 *   const teamTodos = app.query(async (db, _ctx, args: { team: string }) => ...);
 *   function TeamTodos({ team }: { team: string }) {
 *     const todos = useQuery(teamTodos, { team });   // re-keys when team changes
 *     ...
 *   }
 *
 * When the query or its arguments change, the old watch closes and the new one
 * attaches. The watch runs locally first when the cache already covers what it
 * reads, so a hydrated client paints before the server answers.
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { canonicalJson, type FunctionQuery } from "../shared/fnquery.ts";
import type { Id } from "../shared/types.ts";
import type { TripleClient } from "./client.ts";
import type { FnStatus, FunctionLive } from "./fnlive.ts";
import type { Transaction } from "../shared/transaction.ts";

export type TransactionState =
  | { status: "idle" }
  | { status: "pending" }
  | { status: "committed" }
  | { status: "queued" }
  | { status: "rejected"; error: Error };

export type UseQueryResult<Result> = {
  /** Undefined until the first run (local or server) lands. */
  data: Result | undefined;
  status: FnStatus;
  error: Error | undefined;
};

/** Bind the hooks to YOUR client once, at module level, next to the client. */
export function createHooks(client: TripleClient) {
  function useQuery<Args extends object, Result>(
    query: FunctionQuery<Args, Result>,
    ...rest: Record<string, never> extends Args ? [args?: Args] : [args: Args]
  ): UseQueryResult<Result> {
    const args = (rest[0] ?? {}) as Args;
    const key = canonicalJson(args);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the arguments' VALUE is the key
    const cell = useMemo(() => makeCell(client, query, args), [query, key]);
    useEffect(() => cell.attach(), [cell]);
    useSyncExternalStore(cell.subscribe, cell.version, cell.version);
    return cell.read();
  }

  /**
   * The write-side hook: `[run, state]`, mirroring React's useActionState. The
   * callback takes the draft-writing tx plus YOUR call-time arguments; `state`
   * follows the §8.2 outcomes — "committed" (acked) or "queued" (durable in the
   * offline outbox), with "rejected" carrying the server's reason. Raw writes
   * need `Schema.configure({ rawWrites: true })`.
   *
   *   const [toggle, toggling] = useTransaction((tx, todo: { _id: string; completed: boolean }) => {
   *     tx.edit(Todo, todo._id).completed = !todo.completed;
   *   });
   *   …
   *   <input type="checkbox" onChange={() => void toggle(todo)} />
   */
  function useTransaction<Args extends unknown[]>(
    build: (tx: Transaction, ...args: Args) => void,
  ): [(...args: Args) => Promise<"committed" | "queued">, TransactionState] {
    const [state, setState] = useState<TransactionState>({ status: "idle" });
    const latest = useRef(build);
    latest.current = build;
    const run = useCallback(async (...args: Args): Promise<"committed" | "queued"> => {
      setState({ status: "pending" });
      try {
        const outcome = await client.transact((tx) => latest.current(tx, ...args));
        setState({ status: outcome });
        return outcome;
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        setState({ status: "rejected", error });
        throw error;
      }
    }, []);
    return [run, state];
  }

  /** The live roster (§13): re-renders on join/leave diffs. */
  function usePresence(): readonly Id[] {
    return useSyncExternalStore(
      (onChange) => client.onPresence(onChange),
      () => client.online,
      () => client.online,
    );
  }

  return { useQuery, useTransaction, usePresence };
}

/**
 * One watch's bridge to React. `version` is the external-store snapshot — a
 * counter bumped on every emission, so React re-reads `read()` exactly when the
 * watch said something changed.
 */
function makeCell<Args extends object, Result>(
  client: TripleClient,
  query: FunctionQuery<Args, Result>,
  args: Args,
) {
  let live: FunctionLive<Result> | undefined;
  let bumps = 0;
  const listeners = new Set<() => void>();
  const bump = () => {
    bumps++;
    for (const listener of listeners) listener();
  };
  return {
    /** Effect-time: create the watch; the cleanup closes it. */
    attach(): () => void {
      const watched = (client.watch as (q: FunctionQuery<Args, Result>, a: Args) => FunctionLive<Result>)(query, args);
      live = watched;
      const off = watched.subscribe(bump);
      // A failed or outdated watch does not call subscribers. Re-read when it settles.
      void watched.ready.then(bump, bump);
      return () => {
        off();
        watched.close();
        if (live === watched) live = undefined;
      };
    },
    subscribe(onChange: () => void): () => void {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
    version: (): number => bumps,
    read(): UseQueryResult<Result> {
      if (live !== undefined) return { data: live.data, status: live.status, error: live.error };
      return { data: undefined, status: "loading", error: undefined };
    },
  };
}
