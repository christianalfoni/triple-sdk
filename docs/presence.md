# Presence

Cursors and "who's viewing" are not facts. They must not hit the log, and they must disappear when the connection does.

```ts
const room = client.presence<{ cursor: number; name: string }>("doc:" + docId);
room.set({ cursor: 12, name: "Ada" });
const stop = room.watch((peers) => {
  // { actor, state } for everyone currently in the room, including you
});
room.leave();
```

The server keeps the roster in memory, per room. `set` updates your state and broadcasts the roster on the stream. `watch` subscribes this connection. `leave`, or the last stream for your actor closing, removes you. The storage version does not move.

The connection roster (`client.online`, the actors with an open stream) is a different list. It is also ephemeral. It is not this room API.

A lost presence update is lost. The next `set` replaces it. Nothing is replayed from the log, because it was never written there.
