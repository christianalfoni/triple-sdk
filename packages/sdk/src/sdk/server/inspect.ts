/**
 * Watching a server work, for tools: what was committed, which runs a write
 * woke, how long they took, what each connection was sent. Off unless
 * `new TripleServer({ inspect })` is given a listener; with none, every hook
 * is one `undefined` check.
 */

import type { Id, Triple } from "../shared/types.ts";

/** A connection, numbered in the order the server first saw it. */
export type ConnectionId = number;

export type InspectEvent =
  | { type: "commit"; version: number; actorId: Id; at: number; added: Triple[]; removed: Triple[] }
  | {
      type: "match";
      version: number;
      /** The executions this write woke, by id. */
      woke: string[];
      /** How many executions were live when the write was looked up. */
      live: number;
      ms: number;
    }
  | { type: "rerun"; version: number; execution: string; hash: string; ms: number; changed: boolean }
  | {
      type: "deliver";
      version: number;
      execution: string;
      hash: string;
      connection: ConnectionId;
      actorId: Id;
      /** A patch of the rows that changed, or the whole result. */
      kind: "patch" | "whole";
      bytes: number;
    }
  | {
      /**
       * A caller left a run because their answers to its questions about the
       * caller no longer match: a write changed an answer, or a re-run asked
       * something new.
       */
      type: "move";
      version: number;
      hash: string;
      actorId: Id;
      from: string;
      to: string;
    }
  | {
      /** A run failed after a write (time or read budget, or the query threw); it keeps its last result and is retried. */
      type: "fail";
      execution: string;
      hash: string;
      message: string;
    }
  | { type: "connect" | "disconnect"; connection: ConnectionId; actorId: Id }
  | { type: "watch" | "unwatch"; connection: ConnectionId; actorId: Id; hash: string; argsKey: string };

export type InspectedExecution = {
  id: string;
  hash: string;
  args: Record<string, unknown>;
  /** What the run asked about its caller, and the answers. Everyone on it gives these answers. */
  asked: { question: string; answer: string }[];
  /** Who shares it, with how many watches each. */
  actors: Record<Id, number>;
  /** The read set: the keys a write is looked up in. */
  keys: string[];
  ranges: { predicate: string; gt?: string; gte?: string; lt?: string; lte?: string; scope?: { filter: string; value: string } }[];
  widened: boolean;
  version: number;
  resultBytes: number;
  result: unknown;
};

export type InspectedConnection = {
  id: ConnectionId;
  actorId: Id;
  /** `hash\0argsKey` of each watch, with its count. */
  watching: Record<string, number>;
  patches: boolean;
};

export type InspectState = {
  version: number;
  triples: Triple[];
  executions: InspectedExecution[];
  connections: InspectedConnection[];
};
