# Collaborative text

Every field except this one is last-write-wins per triple. A title, a status, an owner: the server transaction decides, and a retry does not double-apply.

`Schema.collabText()` is the exception. The value stored in the triple is a Yjs document (`yjs:` plus the base64 state). Clients send updates. The server merges the update into the stored document, writes that one triple, and broadcasts the update on the stream, next to query-function updates. The broadcast is not its own log entry. The merged document is.

```ts
import { Schema } from "triple-sdk/schema";

const AppSchema = Schema.configure();

export const Doc = AppSchema.from({
  title: Schema.string(),
  body: Schema.collabText(),
});

const body = client.collabText(Doc, docId, "body");
body.insert(0, "Hello");
body.subscribe((text) => render(text));
```

A function that reads `doc.body` gets the plain string. The read set records that one field, `(E, body)`, so a title write does not wake it and a keystroke does. Two editors inserting into the same document both keep their characters. Yjs merges the updates. Applying the same update twice is a no-op, which is what a retried request needs.

`db.docs.update(id, { body: "..." })` is rejected. Replacing the document from a mutation would throw away concurrent edits. Status and title stay on `db.docs.update`.

This is not a general CRDT database. There is no CRDT counter, no CRDT map of fields, and no offline merge of two status writes. Those stay server-authoritative.
