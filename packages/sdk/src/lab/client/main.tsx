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
import { addIssue, app, closeIssue, issueDetail, myIssues, renameIssue, reopenIssue, teamIssues } from "../app.ts";

const PEOPLE = [
  { id: "ada", name: "Ada", team: "team_web", teamName: "Web", color: "#2F5BD3" },
  { id: "bea", name: "Bea", team: "team_web", teamName: "Web", color: "#14866A" },
  { id: "cal", name: "Cal", team: "team_ios", teamName: "iOS", color: "#8B44C9" },
] as const;
type Person = (typeof PEOPLE)[number];

const personOf = (actor: string) => PEOPLE.find((each) => `$Auth_${each.id}` === actor || `user_${each.id}` === actor || each.name === actor);
const who = (actor: string) => personOf(actor)?.name ?? (actor === "system" ? "server" : actor);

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
    const transport = new WebSocketTransport(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/ws?actor=${encodeURIComponent(`$Auth_${person.id}`)}`);
    const made = new TripleClient({ app, transport, auth: `$Auth_${person.id}` });
    made.connect();
    return made;
  }, [person.id]);
  const [online, setOnline] = useState(true);
  const [selected, setSelected] = useState<string | undefined>();
  const [draft, setDraft] = useState("");
  const [renaming, setRenaming] = useState<{ id: string; title: string } | undefined>();
  const [error, setError] = useState<string | undefined>();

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

      <section>
        <h4>Team <Status status={team.status} /></h4>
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

      <section>
        <h4>Mine <Status status={mine.status} /></h4>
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
      </section>

      {selected ? (
        <section className="detail">
          <h4>Issue <Status status={detail.status} /></h4>
          {detail.data ? (
            <div className="detail-card">
              <div className="dtitle">{detail.data.title}</div>
              <div className="dmeta"><Initial name={who(detail.data.owner)} /> {detail.data.status}</div>
            </div>
          ) : <p className="quiet">Not visible to {person.name}.</p>}
        </section>
      ) : null}
    </div>
  );
}

// ---- the server ----------------------------------------------------------------------------

type State = InspectState & { names: Record<string, string> };
type Schema = {
  models: {
    name: string;
    exported?: string;
    fields: { name: string; type: string; optional: boolean }[];
    roles: { name: string; path: string }[];
    rules?: { verbs?: { verb: string; terms: string[] }[]; fields?: { field: string; read?: string[]; write?: string[] }[]; callback?: boolean };
    source?: string;
  }[];
  functions: { name: string; kind: string; hash: string; source?: string }[];
};
type Commit = Extract<InspectEvent, { type: "commit" }> & { mutation?: { name: string; args: unknown } };
type Deliver = Extract<InspectEvent, { type: "deliver" }>;
type Tab = "activity" | "queries" | "schema" | "store" | "connections";

function Who({ actor }: { actor: string }) {
  const person = personOf(actor);
  return <span className="pill" style={{ ["--c" as string]: person?.color ?? "#8592A8" }}>{who(actor)}</span>;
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
    created: [...fields.values()].every((entry) => entry.from.length === 0),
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

/** The run's number, from its id (`hash\0args\0number`). */
const runNumber = (id: string) => id.split("\u0000")[2] ?? "?";

/** Repeated labels once each, with how many: one per open tab of the same person. */
function grouped(labels: string[]): string[] {
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return [...counts].map(([label, count]) => (count > 1 ? `${label} ×${count}` : label));
}

/** The seed, and the server's own sign-in records: hidden unless asked for. */
function isSystem(commit: Commit): boolean {
  return commit.actor === "seed" || commit.actor === "reset" || [...commit.added, ...commit.removed].every((triple) => triple[0].startsWith("$Auth"));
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

  const latest = writes[0]?.[1].commit;
  const fresh = new Set(latest ? latest.added.map((triple) => JSON.stringify(triple)) : []);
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
          <span><b>{state?.executions.length ?? 0}</b> runs</span>
        </span>
        {open ? (
          <nav className="tabs" onClick={(event) => event.stopPropagation()}>
            {tabs.map(([id, label]) => (
              <button key={id} className={tab === id ? "on" : ""} onClick={() => setTab(id)}>{label}</button>
            ))}
          </nav>
        ) : (
          <span className="bar-hint">{last?.mutation ? <><Who actor={last.actor} /> {last.mutation.name}</> : null}</span>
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
              {shown.map(([version, entry], index) => {
                const commit = entry.commit!;
                const recipients = new Map<string, Deliver[]>();
                for (const deliver of entry.delivers) recipients.set(deliver.actor, [...(recipients.get(deliver.actor) ?? []), deliver]);
                const changed = entry.reruns.filter((rerun) => rerun.changed).length;
                return (
                  <article className={`write ${index === 0 ? "latest" : ""}`} key={version}>
                    <div className="write-main">
                      {isSystem(commit) ? <span className="pill">{commit.actor === "seed" || commit.actor === "reset" ? commit.actor : "server"}</span> : <Who actor={commit.actor} />}
                      <span className="op">{commit.mutation?.name ?? (commit.actor === "seed" ? "starting data" : commit.actor === "reset" ? "back to the seed" : "sign-in record")}</span>
                      <span className="diff">
                        {commit.actor === "seed" ? <span className="quiet">{commit.added.length} triples</span> : changesOf(commit).map((change) => (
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
                      <details className="effect">
                        <summary>
                          <Stats items={[
                            { label: "woke", value: `${entry.match.woke.length}/${entry.match.live}`, help: "runs this write woke, of all live runs: only those whose read set holds a field it changed" },
                            { label: "changed", value: changed, help: "re-runs whose result changed", tone: changed > 0 ? "good" : undefined },
                            { label: "updates", value: entry.delivers.length, help: "updates sent: one per changed run, to each connection watching it" },
                            { label: "people", value: recipients.size, help: "people who were sent updates" },
                            ...(entry.moves.length > 0 ? [{ label: "moved", value: entry.moves.length, help: "people moved off a shared run: an answer about them changed", tone: "warn" as const }] : []),
                            { label: "match", value: `${entry.match.ms.toFixed(2)} ms`, help: "time to find the runs this write woke" },
                          ]} />
                          <span className="sent-to">{[...recipients.keys()].map((actor) => <Who key={actor} actor={actor} />)}</span>
                        </summary>
                        <div className="effect-body">
                          {entry.reruns.map((rerun, i) => (
                            <div key={i} className="line">
                              <span className={`mark ${rerun.changed ? "yes" : ""}`} />
                              <code>{runName(rerun.execution, rerun.hash)}</code>
                              <span className={`tag ${rerun.changed ? "good" : ""}`}>{rerun.changed ? "changed" : "same"}</span>
                              <span className="quiet">{rerun.ms.toFixed(1)} ms</span>
                            </div>
                          ))}
                          {entry.moves.map((move, i) => (
                            <div key={`m${i}`} className="line">
                              <span className="mark move" />
                              <Who actor={move.actor} />
                              <span className="tag warn">moved</span>
                              <span className="quiet">{fn(move.hash)}</span>
                            </div>
                          ))}
                          {[...recipients].map(([actor, delivers]) => (
                            <div key={`s${actor}`} className="line">
                              <span className="mark sent" />
                              <Who actor={actor} />
                              <span className="quiet">{grouped(delivers.map((deliver) => `${fn(deliver.hash)} ${deliver.kind}, ${deliver.bytes} B`)).join(" · ")}</span>
                            </div>
                          ))}
                        </div>
                      </details>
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
                const shared = query.runs.length === 1 && people.length > 1;
                return (
                  <article className="card" key={`${query.hash}${JSON.stringify(query.args)}`}>
                    <div className="card-head">
                      <code className="qname">{fn(query.hash)}<span>({argsText(query.args)})</span></code>
                    </div>
                    <div className="card-people">{people.map((actor) => <Who key={actor} actor={actor} />)}</div>
                    <Stats items={[
                      { label: "runs", value: query.runs.length, help: "runs on the server: people who answer its questions alike share one", tone: shared ? "good" : undefined },
                      { label: "people", value: people.length, help: "people watching it" },
                      { label: "result", value: `${query.runs.reduce((sum, run) => sum + run.resultBytes, 0)} B`, help: "result size, all runs together" },
                    ]} />
                    {query.runs.map((run) => (
                      <details key={run.id} className="fold">
                        <summary>
                          <span className="run-id">run #{runNumber(run.id)}</span>
                          {Object.keys(run.actors).map((actor) => <Who key={actor} actor={actor} />)}
                        </summary>
                        <Stats items={[
                          { label: "questions", value: run.asked.length, help: "questions it asked about its caller: everyone on it answers them alike" },
                          { label: "read set", value: run.keys.length + run.ranges.length, help: "keys a write is looked up in to wake it" },
                          { label: "result", value: `${run.resultBytes} B`, help: "its result's size" },
                          { label: "version", value: `v${run.version}`, help: "the store version it last read" },
                        ]} />
                        {run.asked.length > 0 ? (
                          <>
                            <h5>Questions</h5>
                            <ul className="facts">
                              {run.asked.map((fact) => (
                                <li key={fact.question}>
                                  <span>{fact.question}</span>
                                  <b className={fact.answer === "yes" ? "yes" : fact.answer === "no" ? "no" : ""}>{fact.answer.startsWith("$Auth_") ? who(fact.answer) : fact.answer}</b>
                                </li>
                              ))}
                            </ul>
                          </>
                        ) : null}
                        <h5>Read set</h5>
                        <div className="keys">{run.keys.map((key) => <code key={key}>{key}</code>)}</div>
                      </details>
                    ))}
                    {sourceOf(fn(query.hash)) ? (
                      <details className="fold"><summary>Source</summary><pre className="code">{sourceOf(fn(query.hash))}</pre></details>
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
              {(schema?.models ?? []).filter((model) => model.name !== "$Auth").map((model) => (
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
                          <span className="path">
                            {[model.name, ...role.path.split(".")].map((step, i) => (
                              <span key={i}>{i > 0 ? <span className="arrow">→</span> : null}{step}</span>
                            ))}
                            <span className="you">= you</span>
                          </span>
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
                      {(model.rules.fields ?? []).map((field) => (
                        <div key={field.field} className="rule"><span className="verb">{field.field}</span>{(field.read ?? []).map((term, i) => <span key={i} className="role-pill">{term}</span>)}<span className="quiet">may read</span></div>
                      ))}
                    </div>
                  )}
                  <details className="fold"><summary>Source</summary><pre className="code">{model.source}</pre></details>
                </article>
              ))}
            </div>
            <h3 className="section">Queries and mutations</h3>
            <div className="grid">
              {(schema?.functions ?? []).map((each) => (
                <article className="card" key={each.name}>
                  <div className="card-head"><code className="qname">{each.name}</code><span className={`kind ${each.kind}`}>{each.kind}</span></div>
                  <pre className="code">{each.source}</pre>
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
                  <tr key={index} className={fresh.has(JSON.stringify(triple)) ? "fresh" : ""}>
                    {order === "eav"
                      ? <><td>{triple[0]}</td><td>{triple[1]}</td><td>{show(triple[2])}</td></>
                      : <><td>{triple[1]}</td><td>{show(triple[2])}</td><td>{triple[0]}</td></>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}

        {tab === "connections" ? (
          <div className="pane-scroll">
            <div className="grid">
              {(state?.connections ?? []).map((connection) => (
                <article className="card" key={connection.id}>
                  <div className="card-head"><Who actor={connection.actor} /><span className="quiet">#{connection.id}</span></div>
                  <Stats items={[
                    { label: "watches", value: Object.values(connection.watching).reduce((sum, count) => sum + count, 0), help: "queries this connection watches" },
                    { label: "updates as", value: connection.patches ? "patches" : "whole", help: "how it is sent changes: the rows that changed, or whole results" },
                  ]} />
                  <div className="keys">
                    {Object.entries(connection.watching).map(([key, count]) => {
                      const [hash, args] = key.split("\u0000");
                      return <code key={key}>{fn(hash!)}({args === "{}" ? "" : argsText(JSON.parse(args!))}){count > 1 ? ` ×${count}` : ""}</code>;
                    })}
                  </div>
                </article>
              ))}
            </div>
          </div>
        ) : null}
      </div>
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
