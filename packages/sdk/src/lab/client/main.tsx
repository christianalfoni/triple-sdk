/**
 * The lab: three people using the issue tracker, side by side, and an
 * inspector of the server they share. Click something as Ada and watch what
 * the server does, and what reaches Bea and Cal.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { TripleClient } from "../../sdk/client/index.ts";
import { WebSocketTransport } from "../../sdk/client/transport.ts";
import type { InspectEvent, InspectState } from "../../sdk/server/inspect.ts";
import type { Triple } from "../../sdk/shared/types.ts";
import { addIssue, app, closeIssue, issueDetail, myIssues, renameIssue, reopenIssue, teamIssues } from "../app.ts";

const PEOPLE = [
  { id: "ada", name: "Ada", team: "team_web", teamName: "Web" },
  { id: "bea", name: "Bea", team: "team_web", teamName: "Web" },
  { id: "cal", name: "Cal", team: "team_ios", teamName: "iOS" },
] as const;
type Person = (typeof PEOPLE)[number];

const NAMES: Record<string, string> = {
  ...Object.fromEntries(PEOPLE.map((person) => [`$Auth_${person.id}`, person.name])),
  seed: "seed",
  system: "server",
};
const who = (actor: string) => NAMES[actor] ?? actor;

// ---- a live query, as React state ---------------------------------------------

type Live<T> = { data: T | undefined; status: string };

function useLive<T>(open: () => { data: T | undefined; status: string; subscribe(listener: () => void): () => void; close(): void } | null, deps: unknown[]): Live<T> {
  const [state, setState] = useState<Live<T>>({ data: undefined, status: "loading" });
  useEffect(() => {
    const live = open();
    if (!live) {
      setState({ data: undefined, status: "—" });
      return;
    }
    const update = () => setState({ data: live.data, status: live.status });
    const stop = live.subscribe(update);
    // The status changes without new data (local → confirmed), so look again now and then.
    const timer = setInterval(update, 250);
    update();
    return () => {
      clearInterval(timer);
      stop();
      live.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return state;
}

// ---- one person's app ---------------------------------------------------------------

function UserPane({ person }: { person: Person }) {
  const client = useMemo(() => {
    const transport = new WebSocketTransport(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/ws?actor=${encodeURIComponent(`$Auth_${person.id}`)}`);
    const made = new TripleClient({ app, transport, auth: `$Auth_${person.id}` });
    made.connect();
    return made;
  }, [person.id]);
  const [online, setOnline] = useState(true);
  const [selected, setSelected] = useState<string | undefined>();
  const [draft, setDraft] = useState("");
  const [renaming, setRenaming] = useState<{ id: string; title: string } | undefined>();

  const team = useLive<{ _id: string; title: string; owner: { name: string } | null }[]>(
    () => client.watch(teamIssues, { team: { _id: person.team } }) as never,
    [client],
  );
  const mine = useLive<{ _id: string; title: string; status: string; notes?: string }[]>(() => client.watch(myIssues, {}) as never, [client]);
  const detail = useLive<{ title: string; status: string; owner: string } | null>(
    () => (selected ? (client.watch(issueDetail, { id: selected }) as never) : null),
    [client, selected],
  );

  const toggle = () => {
    if (online) client.disconnect();
    else client.connect();
    setOnline(!online);
  };
  const [error, setError] = useState<string | undefined>();
  const run = (promise: Promise<unknown>) => {
    setError(undefined);
    return promise.catch((cause: Error) => setError(cause.message));
  };

  return (
    <div className={`pane ${online ? "" : "offline"}`}>
      <header>
        <div className="avatar">{person.name[0]}</div>
        <div>
          <div className="pname">{person.name}</div>
          <div className="pteam">team {person.teamName}</div>
        </div>
        <button className={`net ${online ? "on" : ""}`} onClick={toggle}>{online ? "online" : "offline"}</button>
      </header>

      {error ? <div className="error" onClick={() => setError(undefined)}>{error}</div> : null}

      <section>
        <h4>Team issues <span className={`chip ${team.status}`}>{team.status}</span></h4>
        <ul>
          {(team.data ?? []).map((issue) => (
            <li key={issue._id} className={selected === issue._id ? "sel" : ""} onClick={() => setSelected(issue._id)}>
              {renaming?.id === issue._id ? (
                <input
                  autoFocus
                  value={renaming.title}
                  onChange={(event) => setRenaming({ id: issue._id, title: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      void run(client.mutate(renameIssue, { id: issue._id, title: renaming.title }));
                      setRenaming(undefined);
                    }
                    if (event.key === "Escape") setRenaming(undefined);
                  }}
                  onClick={(event) => event.stopPropagation()}
                />
              ) : (
                <span className="title" onDoubleClick={() => setRenaming({ id: issue._id, title: issue.title })}>{issue.title}</span>
              )}
              <span className="owner">{issue.owner?.name}</span>
              <button title="close" onClick={(event) => { event.stopPropagation(); void run(client.mutate(closeIssue, { id: issue._id })); }}>✓</button>
            </li>
          ))}
        </ul>
        <form onSubmit={(event) => {
          event.preventDefault();
          if (!draft.trim()) return;
          void run(client.mutate(addIssue, { team: { _id: person.team }, owner: { _id: `user_${person.id}` }, title: draft.trim() }));
          setDraft("");
        }}>
          <input placeholder="New issue…" value={draft} onChange={(event) => setDraft(event.target.value)} />
        </form>
      </section>

      <section>
        <h4>My issues <span className={`chip ${mine.status}`}>{mine.status}</span></h4>
        <ul>
          {(mine.data ?? []).map((issue) => (
            <li key={issue._id} className={issue.status === "done" ? "done" : ""} onClick={() => setSelected(issue._id)}>
              <span className="title">{issue.title}{issue.notes ? <span className="note">{issue.notes}</span> : null}</span>
              {issue.status === "done" ? (
                <button title="reopen" onClick={(event) => { event.stopPropagation(); void run(client.mutate(reopenIssue, { id: issue._id })); }}>↺</button>
              ) : null}
            </li>
          ))}
        </ul>
      </section>

      <section className="detail">
        <h4>Detail <span className={`chip ${detail.status}`}>{selected ? detail.status : "—"}</span></h4>
        {selected && detail.data ? (
          <div>
            <div className="dtitle">{detail.data.title}</div>
            <div className="dline">status: {detail.data.status}</div>
            <div className="dline">owner: {detail.data.owner.replace("user_", "")}</div>
          </div>
        ) : selected ? <em>not visible to {person.name}</em> : <em>click an issue</em>}
      </section>
    </div>
  );
}

// ---- the inspector -----------------------------------------------------------------------

function value(v: unknown): string {
  if (typeof v === "object" && v !== null && "_id" in v) return `→ ${(v as { _id: string })._id}`;
  return JSON.stringify(v);
}

type State = InspectState & { names: Record<string, string> };

function Inspector() {
  const [events, setEvents] = useState<InspectEvent[]>([]);
  const [state, setState] = useState<State | undefined>();
  const [tab, setTab] = useState<"store" | "connections" | "queries" | "writes">("store");
  const [order, setOrder] = useState<"eav" | "ave">("eav");
  const [filter, setFilter] = useState("");
  const refresh = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    const load = () => fetch("/inspect/state").then((response) => response.json()).then(setState);
    void load();
    const source = new EventSource("/inspect/events");
    source.onmessage = (message) => {
      const event = JSON.parse(message.data) as InspectEvent;
      setEvents((list) => [...list.slice(-500), event]);
      clearTimeout(refresh.current);
      refresh.current = setTimeout(load, 80);
    };
    return () => source.close();
  }, []);

  const names = state?.names ?? {};
  const fn = (hash: string) => names[hash] ?? hash.slice(0, 8);
  const execs = new Map((state?.executions ?? []).map((execution) => [execution.id, execution]));
  const runName = (id: string, hash?: string) => {
    const execution = execs.get(id);
    const name = fn(execution?.hash ?? hash ?? "");
    const args = execution ? JSON.stringify(execution.args) : "";
    return `${name}(${args === "{}" ? "" : args})`;
  };

  // The writes, newest first: each commit with what it woke, re-ran and sent.
  const writes = useMemo(() => {
    const byVersion = new Map<number, { commit?: InspectEvent; match?: InspectEvent; reruns: InspectEvent[]; delivers: InspectEvent[]; moves: InspectEvent[] }>();
    for (const event of events) {
      if (!("version" in event)) continue;
      let entry = byVersion.get(event.version);
      if (!entry) byVersion.set(event.version, (entry = { reruns: [], delivers: [], moves: [] }));
      if (event.type === "commit") entry.commit = event;
      else if (event.type === "match") entry.match = event;
      else if (event.type === "rerun") entry.reruns.push(event);
      else if (event.type === "deliver") entry.delivers.push(event);
      else if (event.type === "move") entry.moves.push(event);
    }
    return [...byVersion.entries()].filter(([, entry]) => entry.commit).sort((a, b) => b[0] - a[0]);
  }, [events]);
  const queries = useMemo(() => {
    const groups = new Map<string, { hash: string; args: Record<string, unknown>; runs: NonNullable<typeof state>["executions"] }>();
    for (const execution of state?.executions ?? []) {
      const key = `${execution.hash}\u0000${JSON.stringify(execution.args)}`;
      let group = groups.get(key);
      if (!group) groups.set(key, (group = { hash: execution.hash, args: execution.args, runs: [] }));
      group.runs.push(execution);
    }
    return [...groups.values()].sort((a, b) => fn(a.hash).localeCompare(fn(b.hash)) || JSON.stringify(a.args).localeCompare(JSON.stringify(b.args)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);
  const latest = writes[0]?.[1].commit;
  const fresh = new Set(latest && latest.type === "commit" ? latest.added.map((triple) => JSON.stringify(triple)) : []);

  const triples = useMemo(() => {
    const list = [...(state?.triples ?? [])].filter((triple) => !filter || JSON.stringify(triple).toLowerCase().includes(filter.toLowerCase()));
    const key = (triple: Triple) => (order === "eav" ? [triple[0], triple[1], value(triple[2])] : [triple[1], value(triple[2]), triple[0]]).join("\u0000");
    return list.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  }, [state, order, filter]);

  return (
    <div className="inspector">
      <header>
        <div className="brand">Server</div>
        <nav>
          {(["store", "connections", "queries", "writes"] as const).map((name) => (
            <button key={name} className={tab === name ? "on" : ""} onClick={() => setTab(name)}>
              {name}
              {name === "queries" ? ` ${queries.length}` : name === "store" ? ` ${state?.triples.length ?? 0}` : name === "connections" ? ` ${state?.connections.length ?? 0}` : ""}
            </button>
          ))}
        </nav>
        <div className="ver">v{state?.version ?? 0}</div>
      </header>

      {tab === "writes" ? (
        <div className="scroll">
          {writes.map(([version, entry]) => {
            const commit = entry.commit as Extract<InspectEvent, { type: "commit" }>;
            const match = entry.match as Extract<InspectEvent, { type: "match" }> | undefined;
            return (
              <div className="write" key={version}>
                <div className="whead"><b>v{version}</b> · {who(commit.actor)} · {commit.added.length + commit.removed.length} triples</div>
                <div className="delta">
                  {commit.removed.map((triple, index) => <div key={`r${index}`} className="minus">− {triple[0]} · {triple[1]} · {value(triple[2])}</div>)}
                  {commit.added.map((triple, index) => <div key={`a${index}`} className="plus">+ {triple[0]} · {triple[1]} · {value(triple[2])}</div>)}
                </div>
                {match ? (
                  <div className="step">
                    <span className="label">matched</span>
                    {match.woke.length} of {match.live} runs · {match.ms.toFixed(2)} ms
                  </div>
                ) : null}
                {entry.reruns.map((event, index) => {
                  const rerun = event as Extract<InspectEvent, { type: "rerun" }>;
                  return (
                    <div className="step" key={`x${index}`}>
                      <span className="label">re-ran</span>
                      {runName(rerun.execution, rerun.hash)} · {rerun.ms.toFixed(2)} ms · {rerun.changed ? "changed" : "same result"}
                    </div>
                  );
                })}
                {entry.moves.map((event, index) => {
                  const move = event as Extract<InspectEvent, { type: "move" }>;
                  return (
                    <div className="step split" key={`s${index}`}>
                      <span className="label">moved</span>
                      {who(move.actor)} · {fn(move.hash)} · their answers no longer match the run they were on
                    </div>
                  );
                })}
                {entry.delivers.map((event, index) => {
                  const deliver = event as Extract<InspectEvent, { type: "deliver" }>;
                  return (
                    <div className="step" key={`d${index}`}>
                      <span className="label">sent</span>
                      → {who(deliver.actor)} · {fn(deliver.hash)} · {deliver.kind} · {deliver.bytes} B
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      ) : null}

      {tab === "queries" ? (
        <div className="scroll">
          {queries.length === 0 ? <div className="empty">No query is being watched.</div> : null}
          {queries.map((query) => {
            const users = query.runs.flatMap((run) => Object.keys(run.actors));
            return (
              <div className="run" key={`${query.hash}${JSON.stringify(query.args)}`}>
                <div className="rhead">
                  <b>{fn(query.hash)}</b>({JSON.stringify(query.args) === "{}" ? "" : JSON.stringify(query.args)})
                </div>
                <div className="users">
                  <span className="label">used by</span>
                  {users.map((actor) => <span key={actor} className="who">{who(actor)}</span>)}
                </div>
                <div className="runs-note">
                  {query.runs.length === 1
                    ? users.length > 1 ? "one run on the server, shared" : "one run on the server"
                    : `${query.runs.length} runs on the server, one per person`}
                </div>
                {query.runs.map((run) => (
                  <details key={run.id} className="runbox">
                    <summary>
                      run for {Object.keys(run.actors).map(who).join(", ")} · {run.resultBytes} B · v{run.version}
                    </summary>
                    <div className="kv top"><span>asked</span>
                      <div>
                        {run.asked.length === 0 ? <div className="key">nothing about the caller</div> : null}
                        {run.asked.map((fact) => <div key={fact.question} className="key">{fact.question} → {fact.answer}</div>)}
                      </div>
                    </div>
                    <div className="kv top"><span>read set</span>
                      <div>{run.keys.map((key) => <div key={key} className="key">{key}</div>)}
                        {run.ranges.map((range, index) => <div key={`g${index}`} className="key">{range.predicate} range</div>)}
                      </div>
                    </div>
                  </details>
                ))}
              </div>
            );
          })}
        </div>
      ) : null}

      {tab === "store" ? (
        <div className="scroll">
          <div className="tools">
            <button className={order === "eav" ? "on" : ""} onClick={() => setOrder("eav")}>EAV</button>
            <button className={order === "ave" ? "on" : ""} onClick={() => setOrder("ave")}>AVE</button>
            <input placeholder="filter…" value={filter} onChange={(event) => setFilter(event.target.value)} />
          </div>
          <table className="triples">
            <thead>
              <tr>{order === "eav" ? <><th>entity</th><th>attribute</th><th>value</th></> : <><th>attribute</th><th>value</th><th>entity</th></>}</tr>
            </thead>
            <tbody>
              {triples.map((triple, index) => (
                <tr key={index} className={fresh.has(JSON.stringify(triple)) ? "fresh" : ""}>
                  {order === "eav"
                    ? <><td>{triple[0]}</td><td>{triple[1]}</td><td>{value(triple[2])}</td></>
                    : <><td>{triple[1]}</td><td>{value(triple[2])}</td><td>{triple[0]}</td></>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {tab === "connections" ? (
        <div className="scroll">
          {(state?.connections ?? []).map((connection) => (
            <div className="run" key={connection.id}>
              <div className="rhead"><b>#{connection.id}</b> {who(connection.actor)} <span className="shared">{connection.patches ? "applies patches" : "whole results"}</span></div>
              {Object.entries(connection.watching).map(([key, count]) => {
                const [hash, args] = key.split("\u0000");
                return <div key={key} className="key">{fn(hash!)}({args === "{}" ? "" : args}){count > 1 ? ` ×${count}` : ""}</div>;
              })}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function Lab() {
  return (
    <div className="lab">
      <div className="people">{PEOPLE.map((person) => <UserPane key={person.id} person={person} />)}</div>
      <Inspector />
    </div>
  );
}

// No StrictMode: it builds each pane's client twice in development, and the
// spare connection would show up in the inspector.
createRoot(document.getElementById("root")!).render(<Lab />);
