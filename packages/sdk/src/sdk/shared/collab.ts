/**
 * The one CRDT in the system. A `collabText` field stores a Yjs document as
 * `yjs:<base64>`. Clients send updates; the server merges them into that
 * document and broadcasts the update. Every other field stays last-write-wins.
 */

import * as Y from "yjs";

const TEXT = "t";

export function isCollabValue(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("yjs:");
}

export function collabPlainText(stored: string | undefined): string {
  if (!stored) return "";
  return docFrom(stored).getText(TEXT).toString();
}

/** Merge one client update into the stored document. Returns the new snapshot and is a no-op on a repeat of the same bytes. */
export function mergeCollabUpdate(stored: string | undefined, updateBase64: string): string {
  const doc = stored ? docFrom(stored) : new Y.Doc();
  Y.applyUpdate(doc, decode(updateBase64));
  return encodeDoc(doc);
}

/** Local edit: insert or delete, and the update bytes to send. */
export function localCollabEdit(
  stored: string | undefined,
  edit: { insert: { index: number; text: string } } | { delete: { index: number; length: number } },
): { stored: string; update: string; text: string } {
  const doc = stored ? docFrom(stored) : new Y.Doc();
  const before = Y.encodeStateVector(doc);
  const text = doc.getText(TEXT);
  if ("insert" in edit) text.insert(edit.insert.index, edit.insert.text);
  else text.delete(edit.delete.index, edit.delete.length);
  const update = Y.encodeStateAsUpdate(doc, before);
  return { stored: encodeDoc(doc), update: Buffer.from(update).toString("base64"), text: text.toString() };
}

export function applyCollabUpdateTo(stored: string | undefined, updateBase64: string): { stored: string; text: string } {
  const next = mergeCollabUpdate(stored, updateBase64);
  return { stored: next, text: collabPlainText(next) };
}

function docFrom(stored: string): Y.Doc {
  const doc = new Y.Doc();
  if (stored.startsWith("yjs:")) Y.applyUpdate(doc, decode(stored.slice(4)));
  return doc;
}

function encodeDoc(doc: Y.Doc): string {
  return `yjs:${Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64")}`;
}

function decode(base64: string): Uint8Array {
  return new Uint8Array(Buffer.from(base64, "base64"));
}
