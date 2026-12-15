/**
 * What each version of a store wrote: its (subject, predicate) pairs, for the
 * last few hundred versions. A cache kept per store version (each row's refs)
 * drops just those entries when the version moves on, instead of everything:
 * at 50 writes a second, starting over each time left it nearly always empty.
 */

import type { Delta } from "./types.ts";

const KEEP = 512;

type Journal = { versions: number[]; written: [string, string][][] };

const journals = new WeakMap<object, Journal>();

/** Called by a store after it applied `delta` as `version`. */
export function journalWrite(store: object, version: number, delta: Delta): void {
  let journal = journals.get(store);
  if (!journal) journals.set(store, (journal = { versions: [], written: [] }));
  const pairs: [string, string][] = [];
  for (const triple of delta.added) pairs.push([triple[0], triple[1]]);
  for (const triple of delta.removed) pairs.push([triple[0], triple[1]]);
  journal.versions.push(version);
  journal.written.push(pairs);
  if (journal.versions.length > KEEP) {
    journal.versions.splice(0, journal.versions.length - KEEP);
    journal.written.splice(0, journal.written.length - KEEP);
  }
}

/**
 * Every (subject, predicate) written after version `from` up to `to`, or
 * undefined when the journal does not hold every one of those versions.
 */
export function writtenBetween(store: object, from: number, to: number): [string, string][] | undefined {
  if (to < from) return undefined;
  if (to === from) return [];
  const journal = journals.get(store);
  if (!journal || journal.versions.length === 0) return undefined;
  const first = journal.versions[0]!;
  if (from + 1 < first) return undefined;
  const out: [string, string][] = [];
  let expected = from + 1;
  for (let index = from + 1 - first; index < journal.versions.length && expected <= to; index++) {
    if (journal.versions[index] !== expected) return undefined;
    for (const pair of journal.written[index]!) out.push(pair);
    expected++;
  }
  return expected === to + 1 ? out : undefined;
}
