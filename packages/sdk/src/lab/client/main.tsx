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
  { id: "ada", name: "Ada", team: "team_web", teamName: "Web", color: "#2F5BD3" },
  { id: "bea", name: "Bea", team: "team_web", teamName: "Web", color: "#14866A" },
  { id: "cal", name: "Cal", team: "team_ios", teamName: "iOS", color: "#8B44C9" },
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
        <div className="avatar" style={{ background: person.color }}>{person.name[0]}</div>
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
type Tab = "activity" | "queries" | "schema" | "store" | "connections";

/** A person, in their color, wherever they appear. */
function Who({ actor }: { actor: string }) {
  const person = PEOPLE.find((each) => `$Auth_${each.id}` === actor);
  if (!person) return <span className="pill server">{who(actor)}</span>;
  return <span className="pill" style={{ ["--c" as string]: person.color }}>{person.name}</span>;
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

/** What one person was sent for one write: each query and kind once, with how many (one per open tab). */
function groupSent(delivers: Extract<InspectEvent, { type: "deliver" }>[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const deliver of delivers) {
    const label = `${NAMES_BY_HASH.get(deliver.hash) ?? deliver.hash.slice(0, 8)} · ${deliver.kind} · ${deliver.bytes} B`;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts];
}

/** A write the server made to sign-in records ($Auth rows) only. */
function authOnly(commit: Commit): boolean {
  return [...commit.added, ...commit.removed].every((triple) => triple[0].startsWith("$Auth"));
}

/** Function names by hash, filled from the server's state. */
const NAMES_BY_HASH = new Map<string, string>();

function Code({ text }: { text?: string }) {
  if (!text) return null;
  return <pre className="code">{text}</pre>;
}

function Inspector() {
  const [events, setEvents] = useState<InspectEvent[]>([]);
  const [state, setState] = useState<State | undefined>();
  const [schema, setSchema] = useState<Schema | undefined>();
  const [tab, setTab] = useState<Tab>("activity");
  const [order, setOrder] = useState<"eav" | "ave">("eav");
  const [filter, setFilter] = useState("");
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
      const event = JSON.parse(message.data) as InspectEvent;
      setEvents((list) => [...list.slice(-800), event]);
      clearTimeout(refresh.current);
      refresh.current = setTimeout(load, 80);
    };
    return () => source.close();
  }, []);

  const names = state?.names ?? {};
  for (const [hash, name] of Object.entries(names)) NAMES_BY_HASH.set(hash, name);
  const fn = (hash: string) => names[hash] ?? hash.slice(0, 8);
  const execs = new Map((state?.executions ?? []).map((execution) => [execution.id, execution]));
  const argsText = (args: unknown) => {
    const text = JSON.stringify(args ?? {});
    return text === "{}" ? "" : text.replace(/\{"_id":"([^"]+)"\}/g, "$1").replace(/"([a-zA-Z]+)":/g, "$1: ");
  };
  const runName = (id: string, hash?: string) => {
    const execution = execs.get(id);
    return `${fn(execution?.hash ?? hash ?? "")}(${execution ? argsText(execution.args) : ""})`;
  };
  const sourceOf = (name: string) => schema?.functions.find((each) => each.name === name)?.source;

  // Each write with what it set off: the runs it woke, re-runs, moves, what was sent.
  const writes = useMemo(() => {
    const byVersion = new Map<number, { commit?: Commit; match?: Extract<InspectEvent, { type: "match" }>; reruns: Extract<InspectEvent, { type: "rerun" }>[]; delivers: Extract<InspectEvent, { type: "deliver" }>[]; moves: Extract<InspectEvent, { type: "move" }>[] }>();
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

  const runs = state?.executions.length ?? 0;
  const tabs: [Tab, string, number | undefined][] = [
    ["activity", "Activity", writes.length],
    ["queries", "Queries", queries.length],
    ["schema", "Schema", schema?.models.length],
    ["store", "Store", state?.triples.length],
    ["connections", "Connections", state?.connections.length],
  ];

  return (
    <div className="inspector">
      <header className="ihead">
        <div className="ititle">
          <div className="brand">Server</div>
          <div className="sub">one TripleServer, shared by the three people</div>
        </div>
        <div className={`live ${live ? "on" : ""}`}>{live ? "live" : "offline"}</div>
        <div className="stats">
          <div><b>v{state?.version ?? 0}</b><span>version</span></div>
          <div><b>{state?.connections.length ?? 0}</b><span>connections</span></div>
          <div><b>{runs}</b><span>runs</span></div>
          <div><b>{state?.triples.length ?? 0}</b><span>triples</span></div>
        </div>
      </header>
      <nav className="tabs">
        {tabs.map(([id, label, count]) => (
          <button key={id} className={tab === id ? "on" : ""} onClick={() => setTab(id)}>
            {label}
            {count !== undefined ? <span className="count">{count}</span> : null}
          </button>
        ))}
      </nav>

      {tab === "activity" ? (
        <div className="scroll">
          <p className="hint">Every write, newest first: what changed, which runs it woke, and who was sent what.</p>
          {writes.map(([version, entry], index) => {
            const commit = entry.commit!;
            const changes = changesOf(commit);
            const seed = commit.actor === "seed";
            const recipients = new Map<string, Extract<InspectEvent, { type: "deliver" }>[]>();
            for (const deliver of entry.delivers) recipients.set(deliver.actor, [...(recipients.get(deliver.actor) ?? []), deliver]);
            return (
              <article className={`card write ${index === 0 ? "latest" : ""}`} key={version}>
                <div className="whead">
                  {seed ? <span className="pill server">seed</span> : <Who actor={commit.actor} />}
                  <span className="mutation">{commit.mutation ? `${commit.mutation.name}(${argsText(commit.mutation.args)})` : seed ? "the starting data" : authOnly(commit) ? "a sign-in record" : "a write"}</span>
                  <span className="vchip">v{version}</span>
                </div>
                {seed ? (
                  <div className="muted">{commit.added.length} triples: teams, people, issues</div>
                ) : (
                  <div className="changes">
                    {changes.map((change) => (
                      <div key={change.entity} className="change">
                        <span className="entity">{change.entity}</span>
                        {change.created ? <span className="tag new">created</span> : null}
                        {change.fields.map((field) => (
                          <span key={field.field} className="field">
                            <span className="fname">{field.field}</span>
                            {field.from !== undefined ? <span className="from">{field.from}</span> : null}
                            {field.from !== undefined && field.to !== undefined ? <span className="arrow">→</span> : null}
                            {field.to !== undefined ? <span className="to">{field.to}</span> : <span className="tag gone">removed</span>}
                          </span>
                        ))}
                      </div>
                    ))}
                  </div>
                )}
                {!seed ? (
                  <ol className="flow">
                    <li>
                      <span className="step">woke</span>
                      <span><b>{entry.match?.woke.length ?? 0}</b> of {entry.match?.live ?? 0} runs: only those whose read set holds what changed{entry.match ? ` · ${entry.match.ms.toFixed(2)} ms` : ""}</span>
                    </li>
                    {entry.reruns.length > 0 ? (
                      <li>
                        <span className="step">re-ran</span>
                        <span className="chips">
                          {entry.reruns.map((rerun, i) => (
                            <span key={i} className={`run-chip ${rerun.changed ? "changed" : "same"}`} title={rerun.changed ? "the result changed" : "same result: nothing sent"}>
                              {runName(rerun.execution, rerun.hash)} <em>{rerun.ms.toFixed(1)} ms</em>
                            </span>
                          ))}
                        </span>
                      </li>
                    ) : null}
                    {entry.moves.length > 0 ? (
                      <li>
                        <span className="step">moved</span>
                        <span className="chips">
                          {entry.moves.map((move, i) => (
                            <span key={i} className="moved"><Who actor={move.actor} /> off a shared {fn(move.hash)}: their answers to its questions changed</span>
                          ))}
                        </span>
                      </li>
                    ) : null}
                    <li>
                      <span className="step">sent</span>
                      {recipients.size === 0 ? <span className="muted">nothing: no one's answer changed</span> : (
                        <span className="chips">
                          {[...recipients].map(([actor, delivers]) => (
                            <span key={actor} className="recipient">
                              <Who actor={actor} />
                              {groupSent(delivers).map(([label, count]) => <span key={label} className="sent">{label}{count > 1 ? ` ×${count}` : ""}</span>)}
                            </span>
                          ))}
                        </span>
                      )}
                    </li>
                  </ol>
                ) : null}
              </article>
            );
          })}
        </div>
      ) : null}

      {tab === "queries" ? (
        <div className="scroll">
          <p className="hint">Each watched query, with its arguments. People who would get the same answer share one run; a rule that answers differently per person gives each their own.</p>
          {queries.length === 0 ? <div className="empty">No query is being watched.</div> : null}
          {queries.map((query) => {
            const people = query.runs.flatMap((run) => Object.keys(run.actors));
            return (
              <article className="card" key={`${query.hash}${JSON.stringify(query.args)}`}>
                <div className="qhead">
                  <span className="qname">{fn(query.hash)}<span className="qargs">({argsText(query.args)})</span></span>
                  <span className="q-people">{people.map((actor) => <Who key={actor} actor={actor} />)}</span>
                </div>
                <div className={`verdict ${query.runs.length === 1 && people.length > 1 ? "shared" : ""}`}>
                  {query.runs.length === 1
                    ? people.length > 1 ? `one run, shared by ${people.length}: they answer its questions alike` : "one run"
                    : `${query.runs.length} runs: their answers to its questions differ`}
                </div>
                {query.runs.map((run) => (
                  <details key={run.id} className="runbox">
                    <summary>
                      run for {Object.keys(run.actors).map((actor) => <Who key={actor} actor={actor} />)}
                      <span className="muted">{run.resultBytes} B · v{run.version}</span>
                    </summary>
                    <div className="section-label">questions about the caller</div>
                    {run.asked.length === 0 ? <div className="muted small">none: the answer is the same for anyone who may see it</div> : (
                      <ul className="facts">
                        {run.asked.map((fact) => (
                          <li key={fact.question}>
                            <span>{fact.question}</span>
                            <span className={`answer ${fact.answer === "yes" ? "yes" : fact.answer === "no" ? "no" : ""}`}>{fact.answer.startsWith("$Auth_") ? who(fact.answer) : fact.answer}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                    <div className="section-label">wakes on a write to</div>
                    <div className="keys">{run.keys.map((key) => <code key={key}>{key}</code>)}{run.ranges.map((range, i) => <code key={`r${i}`}>{range.predicate} in a range</code>)}</div>
                  </details>
                ))}
                {sourceOf(fn(query.hash)) ? (
                  <details className="srcbox"><summary>source: the query function, as written</summary><Code text={sourceOf(fn(query.hash))} /></details>
                ) : null}
              </article>
            );
          })}
        </div>
      ) : null}

      {tab === "schema" ? (
        <div className="scroll">
          <p className="hint">The app's models: their fields, the roles a person can hold on a row, and the rules that say which role may do what.</p>
          {(schema?.models ?? []).filter((model) => model.name !== "$Auth").map((model) => (
            <article className="card model" key={model.name}>
              <div className="mhead">
                <span className="mname">{model.exported ?? model.name}</span>
                <span className="muted">{model.name}</span>
              </div>
              <table className="fields">
                <tbody>
                  {model.fields.map((field) => (
                    <tr key={field.name}>
                      <td className="fname">{field.name}</td>
                      <td className="ftype">{field.type}{field.optional ? <span className="tag opt">optional</span> : null}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {model.roles.length > 0 ? (
                <div className="block">
                  <div className="section-label">roles: who you are to a row</div>
                  {model.roles.map((role) => (
                    <div key={role.name} className="role">
                      <span className="rname">{role.name}</span>
                      <span className="path" title={role.path}>
                        {[model.name, ...role.path.split(".")].map((step, i) => (
                          <span key={i} className="hop-wrap">
                            {i > 0 ? <span className="arrow">→</span> : null}
                            <span className="hop">{step}</span>
                          </span>
                        ))}
                        <span className="you">is you</span>
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}
              {model.rules ? (
                <div className="block">
                  <div className="section-label">rules: what each role may do</div>
                  {model.rules.callback ? <div className="muted small">a function of the row and the caller</div> : null}
                  {(model.rules.verbs ?? []).map((verb) => (
                    <div key={verb.verb} className="rule">
                      <span className="verb">{verb.verb}</span>
                      <span className="chips">{verb.terms.map((term, i) => <span key={i} className="role-pill">{term}</span>)}</span>
                    </div>
                  ))}
                  {(model.rules.fields ?? []).map((field) => (
                    <div key={field.field} className="rule">
                      <span className="verb">{field.field}</span>
                      <span className="chips">
                        {field.read ? <>read by {field.read.map((term, i) => <span key={i} className="role-pill">{term}</span>)}</> : null}
                        {field.write ? <> · written by {field.write.map((term, i) => <span key={i} className="role-pill">{term}</span>)}</> : null}
                      </span>
                    </div>
                  ))}
                </div>
              ) : <div className="muted small">no rules: anyone may read and write it</div>}
              <details className="srcbox"><summary>source: the model, its roles and rules, as written</summary><Code text={model.source} /></details>
            </article>
          ))}
          <h3 className="group-title">Queries and mutations</h3>
          {(schema?.functions ?? []).map((each) => (
            <article className="card" key={each.name}>
              <div className="mhead">
                <span className="mname">{each.name}</span>
                <span className={`tag ${each.kind === "mutation" ? "mut" : "qry"}`}>{each.kind}</span>
                <span className="muted mono">#{each.hash.slice(0, 8)}</span>
              </div>
              <Code text={each.source} />
            </article>
          ))}
        </div>
      ) : null}

      {tab === "store" ? (
        <div className="scroll">
          <p className="hint">Everything the server holds: one triple per field of a row. The last write is highlighted.</p>
          <div className="tools">
            <div className="seg">
              <button className={order === "eav" ? "on" : ""} onClick={() => setOrder("eav")}>by row</button>
              <button className={order === "ave" ? "on" : ""} onClick={() => setOrder("ave")}>by field</button>
            </div>
            <input placeholder="filter…" value={filter} onChange={(event) => setFilter(event.target.value)} />
          </div>
          <table className="triples">
            <thead>
              <tr>{order === "eav" ? <><th>row</th><th>field</th><th>value</th></> : <><th>field</th><th>value</th><th>row</th></>}</tr>
            </thead>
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
        <div className="scroll">
          <p className="hint">Each open connection and what it watches. Toggle a person offline to see theirs close, and their runs let go.</p>
          {(state?.connections ?? []).map((connection) => (
            <article className="card" key={connection.id}>
              <div className="qhead">
                <Who actor={connection.actor} />
                <span className="muted mono">connection #{connection.id}</span>
                <span className="tag">{connection.patches ? "applies patches" : "whole results"}</span>
              </div>
              <div className="keys">
                {Object.entries(connection.watching).map(([key, count]) => {
                  const [hash, args] = key.split("\u0000");
                  return <code key={key}>{fn(hash!)}({args === "{}" ? "" : argsText(JSON.parse(args!))}){count > 1 ? ` ×${count}` : ""}</code>;
                })}
              </div>
            </article>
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
