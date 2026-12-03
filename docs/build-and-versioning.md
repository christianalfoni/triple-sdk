# Build step and versioning

The client and the server have to agree on which function a hash names, and on the shape of the schema, without the client sending source.

## The hash

`fn:extract` and the Vite plugin `functionQueries()` find every exported `query()` and `mutation()`. They print the function's AST with comments removed, collapse whitespace, and hash that text.

```ts
import { functionQueries } from "triple-sdk/fn/extract";
export default { plugins: [functionQueries()] };
```

A reformat is the same hash. A comment is the same hash. Renaming a local is a new hash. That is not safe to normalize: the name might be load-bearing in a way the printer cannot see, and guessing is worse than a new hash.

The wire form is `astHash@schemaHash`. The schema half is 8 hex characters. A fingerprint the server does not accept is `schema_mismatch`, not a run against the wrong shape.

```
tsx src/sdk/fn/extract.ts --out src/server/queries.registry.ts src/queries.ts
```

The generated file imports the functions and passes them to `defineRegistry` and `defineMutations`. The server runs the import. An unknown hash is an error. Nothing on the server evaluates a string the client sent.

## Schema fingerprint

The fingerprint covers entity names, field names, types, cardinality, optionality, ref targets, and the query grant and mutate grant. Order of fields does not matter. Changing a rule is a new generation, on purpose: the two sides would otherwise disagree about who may see a row. `.access()` and `.write()` are the old names of those grants and hash the same rules.

## Previous hashes

A deploy that changes a function body changes its hash. Clients still on the previous bundle send the old one.

```ts
export const queryRegistry = defineRegistry(
  { [openForMe.hash]: openForMe },
  { previous: { [previousOpenForMeHash]: openForMe } },
);
```

`previous` keeps the old hash runnable. It does not stamp that hash onto the function, so new callers still send the current one. The same option exists on `defineMutations`.

The list is explicit. There is no clock and no automatic expiry. Something in the deploy has to name the old hash. Shipping the previous bundle's hash next to the new one is the whole mechanism.

## Mismatch

A client whose schema hash is not in `acceptedSchemas` (this build, plus `compatibleSchemas`) stops. Watches go `outdated`. Mutations throw `MutationRejected` with `code: "schema_mismatch"`. The cache is disposable. The outbox is not: intents that still compile against the new schema are kept, and the rest are surfaced rather than dropped silently.

`reload` on the server swaps the schema in place and sends a fresh `hello` down open streams, naming the new generation and what it still accepts. A compatible client continues. One that is not freezes.
