/**
 * The lab: three people using the issue tracker, side by side, and the
 * server they share in a drawer from the bottom (click its bar, or press S).
 * Do something as Ada and watch what the server does, and what reaches Bea
 * and Cal.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { TripleClient } from "../../sdk/client/index.ts";
import { WebSocketTransport } from "../../sdk/client/transport.ts";
import type { InspectEvent, InspectState } from "../../sdk/server/inspect.ts";
import type { Triple } from "../../sdk/shared/types.ts";
import { Code } from "./highlight.tsx";
import { addIssue, app, closeIssue, issueDetail, myIssues, renameIssue, reopenIssue, teamIssues, toggleLabel } from "../app.ts";

const LABELS = ["bug", "design", "urgent"] as const;

const PEOPLE = [
  { id: "ada", name: "Ada", team: "team_web", teamName: "Web", color: "#2F5BD3" },
  { id: "bea", name: "Bea", team: "team_web", teamName: "Web", color: "#14866A" },
  { id: "cal", name: "Cal", team: "team_ios", teamName: "iOS", color: "#8B44C9" },
] as const;
type Person = (typeof PEOPLE)[number];

const personOf = (actorId: string) => PEOPLE.find((each) => `$actor_${each.id}` === actorId || `user_${each.id}` === actorId || each.name === actorId);
const who = (actorId: string) => personOf(actorId)?.name ?? (actorId === "system" ? "server" : actorId);

// ---- a live query, as React state ---------------------------------------------

type Live<T> = { data: T | undefined; status: string };

function useLive<T>(open: () => { data: T | undefined; status: string; subscribe(listener: () => void): () => void; close(): void } | null, deps: unknown[]): Live<T> {
  const [state, setState] = useState<Live<T>>({ data: undefined, status: "loading" });
  useEffect(() => {
    const live = open();
    if (!live) {
      setState({ data: undefined, status: "idle" });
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

const STATUS_HELP: Record<string, string> = {
  confirmed: "the server's answer",
  local: "answered from this device; the server has not confirmed it yet",
  provisional: "shown from what this device holds while the server is asked",
  loading: "waiting for the first answer",
};

/** A watch's state as a dot: words only when it is not settled. */
function Status({ status }: { status: string }) {
  return (
    <span className={`status ${status}`} title={`${status}: ${STATUS_HELP[status] ?? ""}`}>
      {status === "confirmed" ? null : <span className="status-text">{status}</span>}
    </span>
  );
}

/** A person's initial in their color. */
function Initial({ name }: { name: string | undefined }) {
  const person = name ? personOf(name) : undefined;
  return (
    <span className="initial" style={{ background: person?.color ?? "#8592A8" }} title={name}>
      {name?.[0] ?? "?"}
    </span>
  );
}

// ---- one person's app ---------------------------------------------------------------

function UserPane({ person }: { person: Person }) {
  const client = useMemo(() => {
    const transport = new WebSocketTransport(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/ws?actorId=${encodeURIComponent(`$actor_${person.id}`)}`);
    const made = new TripleClient({ app, transport, actor: `$actor_${person.id}` });
    made.connect();
    return made;
  }, [person.id]);
  const [online, setOnline] = useState(true);
  const [selected, setSelected] = useState<string | undefined>();
  const [draft, setDraft] = useState("");
  const [renaming, setRenaming] = useState<{ id: string; title: string } | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [view, setView] = useState<"team" | "mine">("team");

  // Both lists are watched here, above the tabs, whichever tab is showing:
  // switching tabs shows a result the client already has, so it is instant.
  const team = useLive<{ _id: string; title: string; labels: string[]; owner: { name: string } | null }[]>(
    () => client.watch(teamIssues, { team: { _id: person.team } }) as never,
    [client],
  );
  const mine = useLive<{ _id: string; title: string; status: string; notes?: string }[]>(() => client.watch(myIssues, {}) as never, [client]);
  const detail = useLive<{ title: string; status: string; labels: string[]; owner: string } | null>(
    () => (selected ? (client.watch(issueDetail, { id: selected }) as never) : null),
    [client, selected],
  );

  const toggle = () => {
    if (online) client.disconnect();
    else client.connect();
    setOnline(!online);
  };
  const run = (promise: Promise<unknown>) => {
    setError(undefined);
    return promise.catch((cause: Error) => setError(cause.message));
  };
  const pick = (id: string) => setSelected(selected === id ? undefined : id);

  return (
    <div className={`pane ${online ? "" : "offline"}`} style={{ ["--c" as string]: person.color }}>
      <header>
        <div className="avatar">{person.name[0]}</div>
        <div className="who-block">
          <div className="pname">{person.name}</div>
          <div className="pteam">{person.teamName}</div>
        </div>
        <button className={`switch ${online ? "on" : ""}`} onClick={toggle} title={online ? "go offline" : "go online"}>
          <span />{online ? "Online" : "Offline"}
        </button>
      </header>

      {error ? <div className="error" onClick={() => setError(undefined)}>{error}</div> : null}

      <nav className="ptabs" role="tablist">
        {([["team", "Team", team], ["mine", "Mine", mine]] as const).map(([id, label, live]) => (
          <button key={id} role="tab" aria-selected={view === id} className={view === id ? "on" : ""} onClick={() => setView(id)}>
            {label}
            <span className="count">{live.data?.length ?? "–"}</span>
            <Status status={live.status} />
          </button>
        ))}
      </nav>

      {view === "team" ? (
      <section>
        <ul className="issues">
          {(team.data ?? []).map((issue) => (
            <li key={issue._id} className={selected === issue._id ? "sel" : ""} onClick={() => pick(issue._id)}>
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
                  onBlur={() => setRenaming(undefined)}
                  onClick={(event) => event.stopPropagation()}
                />
              ) : (
                <span className="title" onDoubleClick={() => setRenaming({ id: issue._id, title: issue.title })} title="double-click to rename">{issue.title}</span>
              )}
              <span className="labels">{issue.labels.map((label) => <span key={label} className={`label l-${label}`}>{label}</span>)}</span>
              <Initial name={issue.owner?.name} />
              <button className="act" title="close issue" onClick={(event) => { event.stopPropagation(); void run(client.mutate(closeIssue, { id: issue._id })); }}>✓</button>
            </li>
          ))}
        </ul>
        <form onSubmit={(event) => {
          event.preventDefault();
          if (!draft.trim()) return;
          void run(client.mutate(addIssue, { team: { _id: person.team }, owner: { _id: `user_${person.id}` }, title: draft.trim() }));
          setDraft("");
        }}>
          <input className="add" placeholder="Add an issue" value={draft} onChange={(event) => setDraft(event.target.value)} />
        </form>
      </section>
      ) : (
      <section>
        <ul className="issues">
          {(mine.data ?? []).map((issue) => (
            <li key={issue._id} className={`${issue.status === "done" ? "done" : ""} ${selected === issue._id ? "sel" : ""}`} onClick={() => pick(issue._id)}>
              <span className="title">
                {issue.title}
                {issue.notes ? <span className="note">{issue.notes}</span> : null}
              </span>
              {issue.status === "done" ? (
                <button className="act" title="reopen" onClick={(event) => { event.stopPropagation(); void run(client.mutate(reopenIssue, { id: issue._id })); }}>↺</button>
              ) : null}
            </li>
          ))}
        </ul>
        {mine.data?.length === 0 ? <p className="quiet">No issues assigned to {person.name}.</p> : null}
      </section>
      )}

      {selected ? (
        <section className="detail">
          <h4>Issue <Status status={detail.status} /></h4>
          {detail.data ? (
            <div className="detail-card">
              <div className="dtitle">{detail.data.title}</div>
              <div className="dmeta"><Initial name={who(detail.data.owner)} /> {detail.data.status}</div>
              <div className="dlabels">
                {LABELS.map((label) => {
                  const on = detail.data!.labels.includes(label);
                  return (
                    <button key={label} className={`label l-${label} ${on ? "" : "off"}`} title={on ? "remove label" : "add label"} onClick={() => void run(client.mutate(toggleLabel, { id: selected, label }))}>
                      {on ? "" : "+ "}{label}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : <p className="quiet">Not visible to {person.name}.</p>}
        </section>
      ) : null}
    </div>
  );
}

// ---- the server ----------------------------------------------------------------------------

type ReadKey = { field: string; where?: { field: string; value: string }; wakes: string };
type State = Omit<InspectState, "executions"> & {
  executions: (Omit<InspectState["executions"][number], "keys"> & { keys: ReadKey[] })[];
  names: Record<string, string>;
};
type Schema = {
  models: {
    name: string;
    exported?: string;
    fields: { name: string; type: string; optional: boolean }[];
    roles: { name: string; definition: string[] }[];
    rules?: { verbs?: { verb: string; terms: string[] }[]; fields?: { field: string; read?: string[]; write?: string[] }[]; callback?: boolean };
    source?: string;
  }[];
  functions: { name: string; kind: string; hash: string; source?: string }[];
};
type Commit = Extract<InspectEvent, { type: "commit" }> & { mutation?: { name: string; args: unknown }; created?: string[] };
type Deliver = Extract<InspectEvent, { type: "deliver" }>;
type Tab = "activity" | "queries" | "schema" | "store" | "connections" | "bench";
type BenchGroup = import("../bench.ts").BenchGroup;

function Who({ actorId }: { actorId: string }) {
  const person = personOf(actorId);
  return <span className="pill" style={{ ["--c" as string]: person?.color ?? "#8592A8" }}>{who(actorId)}</span>;
}

function show(v: unknown): string {
  if (typeof v === "object" && v !== null && "_id" in v) return (v as { _id: string })._id;
  return typeof v === "string" ? `"${v}"` : JSON.stringify(v);
}

/** A commit as field changes: old → new per row and field, a new row as created. */
function changesOf(commit: Commit): { entity: string; created: boolean; fields: { field: string; from?: string; to?: string }[] }[] {
  const rows = new Map<string, Map<string, { from: string[]; to: string[] }>>();
  const slot = (triple: Triple) => {
    let row = rows.get(triple[0]);
    if (!row) rows.set(triple[0], (row = new Map()));
    const field = triple[1].slice(triple[1].indexOf("/") + 1);
    let entry = row.get(field);
    if (!entry) row.set(field, (entry = { from: [], to: [] }));
    return entry;
  };
  for (const triple of commit.removed) slot(triple).from.push(show(triple[2]));
  for (const triple of commit.added) slot(triple).to.push(show(triple[2]));
  return [...rows].map(([entity, fields]) => ({
    entity,
    created: commit.created?.includes(entity) ?? false,
    fields: [...fields].map(([field, entry]) => ({ field, from: entry.from.join(", ") || undefined, to: entry.to.join(", ") || undefined })),
  }));
}

/** A row of figures: each a value over its label, what it counts in its tooltip. */
function Stats({ items }: { items: { label: string; value: string | number; help: string; tone?: "good" | "warn" }[] }) {
  return (
    <div className="stats">
      {items.map((item) => (
        <div key={item.label} className={`stat ${item.tone ?? ""}`} title={item.help}>
          <b>{item.value}</b>
          <span>{item.label}</span>
        </div>
      ))}
    </div>
  );
}

/**
 * One thing the access rules checked about the person, as the role and the
 * row it was checked on: `issue.owner: issue_17 is mine` is the owner role on
 * issue_17. "who I am" is the query reading the caller itself.
 */
function AccessCheck({ question, answer }: { question: string; answer: string }) {
  const role = /^[^.]+\.([^:]+): (.+) is mine$/.exec(question);
  const tone = answer === "yes" ? "yes" : answer === "no" ? "no" : "";
  if (question === "who I am") return null;
  if (!role) return <li className="access"><span>{question}</span><b className={tone}>{answer}</b></li>;
  return (
    <li className="access">
      <span><span className="role-pill">{role[1]}</span> <code>{role[2]}</code></span>
      <b className={tone}>{answer}</b>
    </li>
  );
}

/** The run's number, from its id (`hash\0args\0number`). */
const runNumber = (id: string) => id.split("\u0000")[2] ?? "?";

/** The seed, and the server's own sign-in records: hidden unless asked for. */
function isSystem(commit: Commit): boolean {
  return commit.actorId === "seed" || commit.actorId === "reset" || [...commit.added, ...commit.removed].every((triple) => triple[0].startsWith("$actor"));
}

function Server({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const [events, setEvents] = useState<InspectEvent[]>([]);
  const [state, setState] = useState<State | undefined>();
  const [schema, setSchema] = useState<Schema | undefined>();
  const [tab, setTab] = useState<Tab>("activity");
  const [order, setOrder] = useState<"eav" | "ave">("eav");
  const [filter, setFilter] = useState("");
  const [system, setSystem] = useState(false);
  const [live, setLive] = useState(false);
  const refresh = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    const load = () => fetch("/inspect/state").then((response) => response.json()).then(setState);
    void load();
    void fetch("/inspect/schema").then((response) => response.json()).then(setSchema);
    const source = new EventSource("/inspect/events");
    source.onopen = () => setLive(true);
    source.onerror = () => setLive(false);
    source.onmessage = (message) => {
      const event = JSON.parse(message.data) as InspectEvent | { type: "reset" };
      if (event.type === "reset") {
        setEvents([]);
        return;
      }
      setEvents((list) => [...list.slice(-800), event as InspectEvent]);
      clearTimeout(refresh.current);
      refresh.current = setTimeout(load, 80);
    };
    return () => source.close();
  }, []);

  const names = state?.names ?? {};
  const fn = (hash: string) => names[hash] ?? hash.slice(0, 8);
  const execs = new Map((state?.executions ?? []).map((execution) => [execution.id, execution]));
  const argsText = (args: unknown) => {
    const text = JSON.stringify(args ?? {});
    return text === "{}" ? "" : text.replace(/\{"_id":"([^"]+)"\}/g, "$1").replace(/"([a-zA-Z]+)":/g, "$1: ").replace(/,/g, ", ");
  };
  const runName = (id: string, hash?: string) => {
    const execution = execs.get(id);
    return `${fn(execution?.hash ?? hash ?? "")}(${execution ? argsText(execution.args) : ""})`;
  };
  const sourceOf = (name: string) => schema?.functions.find((each) => each.name === name)?.source;

  const writes = useMemo(() => {
    const byVersion = new Map<number, { commit?: Commit; match?: Extract<InspectEvent, { type: "match" }>; reruns: Extract<InspectEvent, { type: "rerun" }>[]; delivers: Deliver[]; moves: Extract<InspectEvent, { type: "move" }>[] }>();
    for (const event of events) {
      if (!("version" in event)) continue;
      let entry = byVersion.get(event.version);
      if (!entry) byVersion.set(event.version, (entry = { reruns: [], delivers: [], moves: [] }));
      if (event.type === "commit") entry.commit = event as Commit;
      else if (event.type === "match") entry.match = event;
      else if (event.type === "rerun") entry.reruns.push(event);
      else if (event.type === "deliver") entry.delivers.push(event);
      else if (event.type === "move") entry.moves.push(event);
    }
    return [...byVersion.entries()].filter(([, entry]) => entry.commit).sort((a, b) => b[0] - a[0]);
  }, [events]);
  const shown = writes.filter(([, entry]) => system || !isSystem(entry.commit!));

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

  const triples = useMemo(() => {
    const list = [...(state?.triples ?? [])].filter((triple) => !filter || JSON.stringify(triple).toLowerCase().includes(filter.toLowerCase()));
    const key = (triple: Triple) => (order === "eav" ? [triple[0], triple[1], show(triple[2])] : [triple[1], show(triple[2]), triple[0]]).join("\u0000");
    return list.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  }, [state, order, filter]);

  const tabs: [Tab, string][] = [
    ["activity", "Activity"],
    ["queries", "Queries"],
    ["schema", "Schema"],
    ["store", "Store"],
    ["connections", "Connections"],
    ["bench", "Benchmarks"],
  ];
  const last = shown[0]?.[1].commit;

  return (
    <div className={`drawer ${open ? "open" : ""}`}>
      <div className="bar" onClick={onToggle} role="button" title={open ? "close (Esc)" : "open the server (S)"}>
        <span className="bar-title">Server</span>
        <span className={`live ${live ? "on" : ""}`} title={live ? "connected" : "not connected"} />
        <span className="bar-stats">
          <span><b>v{state?.version ?? 0}</b></span>
          <span><b>{state?.connections.length ?? 0}</b> connections</span>
          <span><b>{state?.executions.length ?? 0}</b> watchers</span>
        </span>
        {open ? (
          <nav className="tabs" onClick={(event) => event.stopPropagation()}>
            {tabs.map(([id, label]) => (
              <button key={id} className={tab === id ? "on" : ""} onClick={() => setTab(id)}>{label}</button>
            ))}
          </nav>
        ) : (
          <span className="bar-hint">{last?.mutation ? <><Who actorId={last.actorId} /> {last.mutation.name}</> : null}</span>
        )}
        <button className="reset" title="put the data back as it was seeded" onClick={(event) => { event.stopPropagation(); void fetch("/inspect/reset", { method: "POST" }); }}>Reset</button>
        <span className="chevron">{open ? <>Close ↓<kbd>esc</kbd></> : <>Open ↑<kbd>S</kbd></>}</span>
      </div>

      <div className="drawer-body">
        {tab === "activity" ? (
          <div className="pane-scroll">
            <div className="toolbar">
              <label className="check"><input type="checkbox" checked={system} onChange={(event) => setSystem(event.target.checked)} /> Show server writes</label>
            </div>
            {shown.length === 0 ? <p className="quiet">Nothing yet. Rename, close or add an issue as one of the people.</p> : null}
            <div className="feed">
              {shown.map(([version, entry]) => {
                const commit = entry.commit!;
                return (
                  <article className="write" key={version}>
                    <div className="write-main">
                      {isSystem(commit) ? <span className="pill">{commit.actorId === "seed" || commit.actorId === "reset" ? commit.actorId : "server"}</span> : <Who actorId={commit.actorId} />}
                      <span className="op">{commit.mutation?.name ?? (commit.actorId === "seed" ? "starting data" : commit.actorId === "reset" ? "back to the seed" : "sign-in record")}</span>
                      <span className="diff">
                        {commit.actorId === "seed" ? <span className="quiet">{commit.added.length} triples</span> : changesOf(commit).map((change) => (
                          <span key={change.entity} className="row-change">
                            <span className="entity">{change.entity}</span>
                            {change.created ? <span className="created">new</span> : change.fields.map((field) => (
                              <span key={field.field} className="field-change">
                                <span className="fname">{field.field}</span>
                                {field.from ? <s>{field.from}</s> : null}
                                {field.to ? <span className="to">{field.to}</span> : null}
                              </span>
                            ))}
                          </span>
                        ))}
                      </span>
                      <span className="version">v{version}</span>
                    </div>
                    {entry.match ? (
                      <div className="effect">
                        <Stats items={[{ label: entry.reruns.length === 1 ? "query run" : "query runs", value: entry.reruns.length, help: `query runs this write caused: the runs whose read set holds what it changed, ${entry.match.woke.length} of the ${entry.match.live} live (found in ${entry.match.ms.toFixed(2)} ms)` }]} />
                        <div className="runs">
                          {entry.reruns.length === 0 ? <span className="quiet">none: no one is watching what it changed</span> : null}
                          {entry.reruns.map((rerun, i) => {
                            const sentTo = [...new Set(entry.delivers.filter((deliver) => deliver.execution === rerun.execution).map((deliver) => deliver.actorId))];
                            const people = sentTo.length > 0 ? sentTo : Object.keys(execs.get(rerun.execution)?.actors ?? {});
                            return (
                              <div key={i} className="run-row">
                                <code>{runName(rerun.execution, rerun.hash)}</code>
                                <span className="run-people">{people.map((actorId) => <Who key={actorId} actorId={actorId} />)}</span>
                                {rerun.changed ? null : <span className="tag" title="it re-ran and its result was the same: nothing was sent">same result</span>}
                              </div>
                            );
                          })}
                          {entry.moves.map((move, i) => (
                            <div key={`m${i}`} className="run-row">
                              <code>{fn(move.hash)}</code>
                              <span className="run-people"><Who actorId={move.actorId} /></span>
                              <span className="tag warn" title="moved off a shared run: an answer about them changed">moved</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
          </div>
        ) : null}

        {tab === "queries" ? (
          <div className="pane-scroll">
            {queries.length === 0 ? <p className="quiet">No query is being watched.</p> : null}
            <div className="grid">
              {queries.map((query) => {
                const people = query.runs.flatMap((run) => Object.keys(run.actors));
                return (
                  <article className="card" key={`${query.hash}${JSON.stringify(query.args)}`}>
                    <div className="card-head">
                      <code className="qname">{fn(query.hash)}<span>({argsText(query.args)})</span></code>
                    </div>
                    <div className="card-people">{people.map((actorId) => <Who key={actorId} actorId={actorId} />)}</div>
                    <Stats items={[
                      { label: query.runs.length === 1 ? "watcher" : "watchers", value: query.runs.length, help: "watchers on the server: each keeps the query's result live for its subscribers, and people the access rules answer alike share one" },
                      { label: "subscribers", value: people.length, help: "people watching it" },
                    ]} />
                    {query.runs.map((run) => (
                      <details key={run.id} className="fold">
                        <summary>
                          <span className="run-id">watcher #{runNumber(run.id)}</span>
                          {Object.keys(run.actors).map((actorId) => <Who key={actorId} actorId={actorId} />)}
                        </summary>
                        <Stats items={[
                          { label: "size", value: `${run.resultBytes} B`, help: "the size of its result" },
                          { label: "version", value: `v${run.version}`, help: "the store version it last read" },
                        ]} />
                        {run.asked.length > 0 ? (
                          <>
                            <h5 title="what the access rules checked about the person: everyone sharing this watcher got the same answers">Access checks</h5>
                            <ul className="list">
                              {run.asked.map((fact) => <AccessCheck key={fact.question} question={fact.question} answer={fact.answer} />)}
                            </ul>
                          </>
                        ) : null}
                        <h5 title="what this result read: a write to any of these re-runs it">Read set</h5>
                        <ul className="list">{run.keys.filter((key, i, all) => all.findIndex((other) => other.field === key.field && other.where?.field === key.where?.field && other.where?.value === key.where?.value) === i).map((key, i) => (
                          <li key={i} title={`re-runs on ${key.wakes}`}>
                            <code className="readkey">
                              <span className="k-field">{key.field}</span>
                              {key.where ? <> <span className="k-word">where</span> <span className="k-field">{key.where.field}</span> <span className="k-word">=</span> <span className="k-value">{key.where.value}</span></> : <> <span className="k-word">on any row</span></>}
                            </code>
                          </li>
                        ))}</ul>
                      </details>
                    ))}
                    {sourceOf(fn(query.hash)) ? (
                      <details className="fold"><summary>Source</summary><pre className="code"><Code source={sourceOf(fn(query.hash))!} /></pre></details>
                    ) : null}
                  </article>
                );
              })}
            </div>
          </div>
        ) : null}

        {tab === "schema" ? (
          <div className="pane-scroll">
            <div className="grid">
              {(schema?.models ?? []).filter((model) => model.name !== "$actor").map((model) => (
                <article className="card" key={model.name}>
                  <div className="card-head"><span className="model">{model.exported ?? model.name}</span></div>
                  <dl className="fields">
                    {model.fields.map((field) => (
                      <div key={field.name}>
                        <dt>{field.name}</dt>
                        <dd>{field.type}{field.optional ? "?" : ""}</dd>
                      </div>
                    ))}
                  </dl>
                  {model.roles.length > 0 ? (
                    <>
                      <h5>Roles</h5>
                      {model.roles.map((role) => (
                        <div key={role.name} className="role">
                          <span className="role-name">{role.name}</span>
                          <code className="definition">[{role.definition.join(", ")}]</code>
                        </div>
                      ))}
                    </>
                  ) : null}
                  <h5>Rules</h5>
                  {!model.rules ? <p className="quiet">None: anyone may read and write.</p> : model.rules.callback ? <p className="quiet">A function of the row and the caller.</p> : (
                    <div className="rules">
                      {(model.rules.verbs ?? []).map((verb) => (
                        <div key={verb.verb} className="rule"><span className="verb">{verb.verb}</span>{verb.terms.map((term, i) => <span key={i} className="role-pill">{term}</span>)}</div>
                      ))}
                      {(model.rules.fields ?? []).flatMap((field) => (["read", "write"] as const).flatMap((verb) => field[verb] ? [
                        <div key={`${field.field}.${verb}`} className="rule"><span className="verb">{field.field}.{verb}</span>{field[verb]!.map((term, i) => <span key={i} className="role-pill">{term}</span>)}</div>,
                      ] : []))}
                    </div>
                  )}
                  <details className="fold"><summary>Source</summary><pre className="code">{model.source ? <Code source={model.source} /> : null}</pre></details>
                </article>
              ))}
            </div>
            <h3 className="section">Queries and mutations</h3>
            <div className="grid">
              {(schema?.functions ?? []).map((each) => (
                <article className="card" key={each.name}>
                  <div className="card-head"><code className="qname">{each.name}</code><span className={`kind ${each.kind}`}>{each.kind}</span></div>
                  <pre className="code">{each.source ? <Code source={each.source} /> : null}</pre>
                </article>
              ))}
            </div>
          </div>
        ) : null}

        {tab === "store" ? (
          <div className="pane-scroll">
            <div className="toolbar">
              <div className="seg">
                <button className={order === "eav" ? "on" : ""} onClick={() => setOrder("eav")}>By row</button>
                <button className={order === "ave" ? "on" : ""} onClick={() => setOrder("ave")}>By field</button>
              </div>
              <input className="search" placeholder="Filter" value={filter} onChange={(event) => setFilter(event.target.value)} />
            </div>
            <table className="triples">
              <thead><tr>{order === "eav" ? <><th>Row</th><th>Field</th><th>Value</th></> : <><th>Field</th><th>Value</th><th>Row</th></>}</tr></thead>
              <tbody>
                {triples.map((triple, index) => (
                  <tr key={index}>
                    {order === "eav"
                      ? <><td>{triple[0]}</td><td>{triple[1]}</td><td>{show(triple[2])}</td></>
                      : <><td>{triple[1]}</td><td>{show(triple[2])}</td><td>{triple[0]}</td></>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}

        {tab === "bench" ? <Benchmarks /> : null}

        {tab === "connections" ? (
          <div className="pane-scroll">
            <div className="grid">
              {(state?.connections ?? []).map((connection) => (
                <article className="card" key={connection.id}>
                  <div className="card-head"><Who actorId={connection.actorId} /><span className="quiet">#{connection.id}</span></div>
                  <code className="actor" title="the $actor record this connection signed in as: what rules read about the caller">
                    {[connection.actorId, ...(state?.triples ?? []).filter((triple) => triple[0] === connection.actorId).map((triple) => `${triple[1].slice(triple[1].indexOf("/") + 1)} ${show(triple[2])}`)].join("  ·  ")}
                  </code>
                  <h5>Watching</h5>
                  <ul className="list">
                    {Object.entries(connection.watching).map(([key, count]) => {
                      const [hash, args] = key.split("\u0000");
                      return <li key={key}><code>{fn(hash!)}({args === "{}" ? "" : argsText(JSON.parse(args!))}){count > 1 ? ` ×${count}` : ""}</code></li>;
                    })}
                  </ul>
                </article>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** The benchmark tables, read by the server from docs/performance.md and the last simulation report. */
function Benchmarks() {
  const [groups, setGroups] = useState<BenchGroup[] | undefined>();
  useEffect(() => {
    void fetch("/inspect/bench").then((response) => response.json()).then(setGroups);
  }, []);
  if (!groups) return <div className="pane-scroll"><p className="quiet">Loading…</p></div>;
  return (
    <div className="pane-scroll bench">
      {groups.map((group) => (
        <section key={group.title} className="bench-group">
          <h3 className="section">{group.title}</h3>
          <p className="quiet">
            {group.note} <span className="bench-source">From <code>{group.source}</code>{group.link ? <> · <a href={group.link} target="_blank" rel="noreferrer">the run</a></> : null}</span>
          </p>
          {group.sections.map((section) => (
            <article key={section.title} className="card">
              <div className="card-head"><span className="model">{section.title}</span></div>
              <p className="quiet">{section.about}</p>
              <div className="bench-table">
                <table>
                  <thead><tr>{section.table.header.map((cell, i) => <th key={i} className={section.table.align[i]}>{cell}</th>)}</tr></thead>
                  <tbody>
                    {section.table.rows.map((row, r) => (
                      <tr key={r} className={section.highlight && row[0]?.startsWith(section.highlight) ? "ours" : ""}>
                        {row.map((cell, i) => <td key={i} className={section.table.align[i]}>{cell}</td>)}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </article>
          ))}
        </section>
      ))}
      {groups.length === 0 ? <p className="quiet">No benchmark files found.</p> : null}
    </div>
  );
}

function Lab() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLInputElement) return;
      if (event.key === "s" || event.key === "S") setOpen((value) => !value);
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div className="lab">
      <div className="people">{PEOPLE.map((person) => <UserPane key={person.id} person={person} />)}</div>
      <Server open={open} onToggle={() => setOpen((value) => !value)} />
    </div>
  );
}

// No StrictMode: it builds each pane's client twice in development, and the
// spare connection would show up in the inspector.
createRoot(document.getElementById("root")!).render(<Lab />);
