import { Fragment, useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import {
  Database,
  EyeOff,
  FileCode,
  FileText,
  Loader,
  Monitor,
  RefreshCw,
  Shield,
  Users,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

type Slide = {
  steps: number;
  triples?: boolean;
  render: (step: number) => ReactNode;
};

const slides: Slide[] = [
  { steps: 1, render: Title },
  { steps: 1, render: Problem },
  { steps: 1, render: TriplesVsDocuments },
  { steps: 6, triples: true, render: Store },
  { steps: 1, render: SchemaModels },
  { steps: 1, render: Roles },
  { steps: 1, render: Rules },
  { steps: 2, render: QuerySelect },
  { steps: 5, triples: true, render: Realtime },
  { steps: 4, render: Shared },
  { steps: 1, render: MutationFn },
  { steps: 4, render: Seed },
  { steps: 1, render: Collab },
  { steps: 1, render: Presence },
  { steps: 4, render: Offline },
  { steps: 1, render: Scale },
  { steps: 1, render: Close },
];

export function Deck() {
  const [index, setIndex] = useState(0);
  const [step, setStep] = useState(0);
  const slide = slides[index]!;

  const advance = useCallback(() => {
    if (step < slide.steps - 1) {
      setStep(step + 1);
      return;
    }
    if (index >= slides.length - 1) return;
    setIndex(index + 1);
    setStep(0);
  }, [index, slide.steps, step]);

  const back = useCallback(() => {
    if (step > 0) {
      setStep(step - 1);
      return;
    }
    if (index === 0) return;
    const next = index - 1;
    setIndex(next);
    setStep(slides[next]!.steps - 1);
  }, [index, step]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "ArrowRight" || event.key === "ArrowDown" || event.key === " " || event.key === "PageDown") {
        event.preventDefault();
        advance();
      } else if (event.key === "ArrowLeft" || event.key === "ArrowUp" || event.key === "Backspace" || event.key === "PageUp") {
        event.preventDefault();
        back();
      } else if (event.key === "Home") {
        setIndex(0);
        setStep(0);
      } else if (event.key === "End") {
        setIndex(slides.length - 1);
        setStep(0);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [advance, back]);

  return (
    <div className="deck">
      <main className="slide" onClick={advance}>
        {slide.triples ? <TriplesBadge /> : null}
        {slide.render(step)}
      </main>
      <footer className="footer">
        <div className="keys">
          <kbd>←</kbd> <kbd>→</kbd>
          {slide.steps > 1 ? <span> · step {step + 1} of {slide.steps}</span> : null}
        </div>
        <div className="dots">
          {slides.map((_, dot) => (
            <button
              key={dot}
              className={dot === index ? "on" : ""}
              aria-label={`Slide ${dot + 1}`}
              onClick={(event) => {
                event.stopPropagation();
                setIndex(dot);
                setStep(0);
              }}
            />
          ))}
        </div>
        <div>
          {index + 1} / {slides.length}
        </div>
      </footer>
    </div>
  );
}

function Title() {
  return (
    <div className="frame title-slide">
      <div>
        <h1>triple-sdk</h1>
        <p className="lede">A triple store sync engine with query and mutation functions.</p>
      </div>
      <div className="marks three">
        <Mark icon={Monitor} title="Optimistic" />
        <Mark icon={RefreshCw} title="Realtime" />
        <Mark icon={Shield} title="Safe" />
      </div>
    </div>
  );
}

function Problem() {
  return (
    <div className="frame">
      <Head kicker="What the user hits" title="The app makes you wait, then guess." />
      <div className="marks four center">
        <Mark tone="rose" icon={Loader} title="Spinners" text="The screen has no rows until a request comes back." />
        <Mark tone="rose" icon={Users} title="Stale lists" text="You closed an issue. The other screen still shows it open." />
        <Mark tone="rose" icon={RefreshCw} title="Refresh" text="The only way to trust what you see is to reload." />
        <Mark tone="rose" icon={EyeOff} title="Wrong rows" text="A draft shows up for the whole team, or a private issue leaks." />
      </div>
    </div>
  );
}

function TriplesVsDocuments() {
  const docs = [
    '{ "_id": "issue_17", "title": "Fix login", "status": "open", "notes": "Repro on Safari", "owner": "user_3", "team": "team_1" }',
    '{ "_id": "issue_18", "title": "Slow query", "status": "draft", "notes": "Only on the dashboard", "owner": "user_9", "team": "team_1" }',
  ];
  const facts: [string, string, string][] = [
    ["issue_17", "title", "Fix login"],
    ["issue_17", "status", "open"],
    ["issue_17", "owner", "user_3"],
    ["issue_18", "title", "Slow query"],
    ["issue_18", "status", "draft"],
    ["issue_18", "owner", "user_9"],
  ];
  return (
    <div className="frame">
      <Head kicker="What a write contains" title="One document per issue, or one triple per field." />
      <div className="compare rows-compare">
        <section>
          <h3><FileText strokeWidth={1.4} className="rose" /> One document per issue</h3>
          <div className="doc-rows">
            {docs.map((json) => (
              <div className="doc-row" key={json}>
                <code>{json}</code>
              </div>
            ))}
          </div>
        </section>
        <section>
          <h3><Database strokeWidth={1.4} /> One triple per field</h3>
          <div className="fact-table">
            <div className="fact-head"><span>entity</span><span>attribute</span><span>value</span></div>
            {facts.map(([entity, attribute, value]) => (
              <div className="fact-row" key={`${entity}-${attribute}`}>
                <span>{entity}</span>
                <span>{attribute}</span>
                <span>{value}</span>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}

function Store(step: number) {
  const events = [
    ["1", "The row, before either write", "issue_17 has three triples."],
    ["2", "A sets status. B sets title.", "Neither write is committed yet."],
    ["3", "The server commits 41, then 42.", "41 is A’s status. 42 is B’s title."],
    ["4", "Both commits are in the row.", "42 wrote title, and left status alone."],
    ["5", "Version 43 writes title again.", "That triple is replaced. Status stays."],
    ["6", "Why a field is its own triple", "What that keeps us from doing."],
  ];
  const title = step >= 4 ? "Login times out" : step >= 3 ? "Slow on Safari" : "Fix login";
  const status = step >= 3 ? "done" : "open";
  const rows: [string, string, boolean][] = [
    ["title", title, step === 3 || step === 4],
    ["status", status, step === 3],
    ["owner", "user_3", false],
  ];
  return (
    <div className="frame tight">
      <Head kicker="The store" title="One field is one triple. The commit version is the order." />
      <div className="story">
        <ol className="timeline dense">
          {events.map(([n, label, detail], index) => (
            <li className={index === step ? "on" : ""} key={n}>
              <i>{n}</i>
              <div>
                <strong>{label}</strong>
                <span>{detail}</span>
              </div>
            </li>
          ))}
        </ol>
        {step < 5 ? (
          <div className="fact-table">
            <div className="fact-head"><span>entity</span><span>attribute</span><span>value</span></div>
            {rows.map(([attribute, value, on]) => (
              <div className={on ? "fact-row on" : "fact-row"} key={attribute}>
                <span>issue_17</span>
                <span>{attribute}</span>
                <span>{value}</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="avoid">
            <article>
              <strong>Subscriptions</strong>
              <span>We avoid a subscription per row by waking a query only when a write hits a triple key it read. A title write leaves a status query alone.</span>
            </article>
            <article>
              <strong>The rest of the row</strong>
              <span>We avoid rewriting every field of an issue. A status write replaces that one triple.</span>
            </article>
            <article>
              <strong>Edits of different fields</strong>
              <span>We avoid rebasing two edits of different fields. Each commit replaces its own triple. The later version of the same field replaces the earlier one.</span>
            </article>
            <article>
              <strong>A new field</strong>
              <span>We avoid altering the triples table. Adding a field adds a predicate. Existing triples are not rewritten.</span>
            </article>
          </div>
        )}
      </div>
    </div>
  );
}

function SchemaModels() {
  return (
    <div className="frame tight">
      <Head kicker="Schema" title="Models, fields, and refs." />
      <Code
        lines={[
          { code: "const Team = Schema.from({" },
          { code: "  name: Schema.string(), // one attribute" },
          { code: "  members: Schema.many(() => Member, \"team\"), // nothing is stored" },
          { code: "})" },
          { code: "" },
          { code: "const Member = Schema.from({" },
          { code: "  team: Schema.ref(Team), // the stored triple: Member/team" },
          { code: "  user: Schema.ref(User)," },
          { code: "})" },
        ]}
      />
    </div>
  );
}

function Roles() {
  return (
    <div className="frame tight">
      <Head kicker="Roles" title="A role is a path. The path compiles to lookups." />
      <Code
        lines={[
          { code: "const Issue = Schema.from({" },
          { code: "  owner: Schema.ref(User)," },
          { code: "  team: Schema.ref(Team)," },
          { code: "})" },
          { code: "  .roles({" },
          { code: "    // Issue/owner, compared with the caller" },
          { code: "    owner: \"owner\"," },
          { code: "    // Issue/team, then Member where team = that id, then Member/user" },
          { code: "    teammate: \"team.members.user\"," },
          { code: "    // User/isAdmin on the caller. $me.email is a string, so it is not a path." },
          { code: "    admin: \"$me.isAdmin\"," },
          { code: "  });" },
        ]}
      />
    </div>
  );
}

function Rules() {
  return (
    <div className="frame tight">
      <Head kicker="Rules" title="read and write name roles. when is a where-clause." />
      <Code
        dense
        lines={[
          { code: "const Issue = Schema.from({ title, status, notes, owner, team, comments })" },
          { code: "  .roles({ owner: \"owner\", teammate: \"team.members.user\", admin: \"$me.isAdmin\" })" },
          { code: "  .rules({" },
          { code: "    // no .rules() is public. An omitted write uses read. [] denies." },
          { code: "    read: [" },
          { code: "      \"owner\"," },
          { code: "      // Query.not, same helper as where(). \"dne\" is a type error on this oneOf." },
          { code: "      { role: \"teammate\", when: { status: Query.not(\"draft\") } }," },
          { code: "      \"admin\"," },
          { code: "    ]," },
          { code: "    write: [\"owner\", \"admin\"]," },
          { code: "    fields: {" },
          { code: "      // replaces the model list. Hidden: the triple is not loaded, type is string | undefined." },
          { code: "      notes: { read: [\"owner\", \"admin\"] }," },
          { code: "      // teammate may set status. title still uses the model write list." },
          { code: "      status: { write: [\"owner\", \"teammate\", \"admin\"] }," },
          { code: "    }," },
          { code: "  });" },
        ]}
      />
    </div>
  );
}

function QuerySelect(step: number) {
  const mark = (n: number) => (step === n ? true : undefined);
  return (
    <div className="frame tight">
      <Head kicker="Queries" title="The same function runs here, then on the server." />
      <Code
        dense
        lines={[
          { code: "// the client runs this on the triples already here", focus: mark(0) },
          { code: "// every key covered: the answer is local, before the server returns", focus: mark(0) },
          { code: "// the server runs the same function. That result is the authority.", focus: mark(1) },
          { code: "// the wire is { hash, args }. The server syncs the triples this run read.", focus: mark(1) },
          { code: "export const openForMe = app.query(async (db, { me }) =>" },
          { code: "  // me: from the signed-in connection, not a client arg" },
          { code: "  db.issues" },
          { code: "    .where({ owner: me, status: Query.not(\"done\") })" },
          { code: "    .select({" },
          { code: "      title: true, // one triple. Unselected fields stay out of the read set." },
          { code: "      status: true," },
          { code: "    })," },
          { code: ");" },
          { code: "" },
          { code: "export const issueDetail = app.query(" },
          { code: "  async (db, _ctx, { id }: { id: Ref<typeof Issue> }) =>" },
          { code: "    db.issues.get(id).select({" },
          { code: "      title: true," },
          { code: "      status: true," },
          { code: "      notes: true, // field read rule: string | undefined, not loaded when denied" },
          { code: "      owner: { name: true }, // follow the ref" },
          { code: "      comments: { body: true, author: { name: true } }," },
          { code: "    })," },
          { code: ");" },
        ]}
      />
    </div>
  );
}

function Realtime(step: number) {
  const events = [
    ["1", "The read set is triple keys", "(issue_17, status) and (issue_18, status)."],
    ["2", "A write lands", "Version 42 replaces issue_17’s status triple."],
    ["3", "The key matches", "(issue_17, status) is in the read set. The query is stale."],
    ["4", "The query re-runs and pushes", "One execution. Every subscriber of that run gets the result."],
    ["5", "A miss wakes nothing", "(issue_17, title) is not in this read set. No re-run."],
  ];
  const status = step >= 1 ? "done" : "open";
  const rows: [string, string, string, boolean][] = [
    ["issue_17", "status", status, step === 1 || step === 2],
    ["issue_18", "status", "open", false],
  ];
  if (step >= 4) rows.push(["issue_17", "title", "Login times out", true]);
  return (
    <div className="frame tight">
      <Head kicker="Realtime" title="A write wakes the query whose keys it hits." />
      <div className="story">
        <ol className="timeline dense">
          {events.map(([n, label, detail], index) => (
            <li className={index === step ? "on" : ""} key={n}>
              <i>{n}</i>
              <div>
                <strong>{label}</strong>
                <span>{detail}</span>
              </div>
            </li>
          ))}
        </ol>
        <div className="fact-table">
          <div className="fact-head"><span>entity</span><span>attribute</span><span>value</span></div>
          {rows.map(([entity, attribute, value, on]) => (
            <div className={on ? "fact-row on" : "fact-row"} key={`${entity}-${attribute}`}>
              <span>{entity}</span>
              <span>{attribute}</span>
              <span>{value}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function Shared(step: number) {
  const events = [
    ["1", "The execution key", "Hash, args, and the role inputs."],
    ["2", "One run for that key", "The function runs once."],
    ["3", "One payload", "The result is stringified once."],
    ["4", "Every subscriber", "That same string is sent to each actor on the key."],
  ];
  const mark = (n: number) => (step === n ? true : undefined);
  return (
    <div className="frame tight">
      <Head kicker="Sharing" title="Hash, args, and role inputs are one execution." />
      <div className="story">
        <ol className="timeline">
          {events.map(([n, label, detail], index) => (
            <li className={index === step ? "on" : ""} key={n}>
              <i>{n}</i>
              <div>
                <strong>{label}</strong>
                <span>{detail}</span>
              </div>
            </li>
          ))}
        </ol>
        <Code
          lines={[
            { code: "// the execution key", focus: mark(0) },
            { code: "hash + args + role inputs", focus: mark(0) },
            { code: "// owner: the caller id", focus: mark(0) },
            { code: "// team.members.user: the sorted team ids", focus: mark(0) },
            { code: "// $me.isAdmin: the boolean. Every admin shares it.", focus: mark(0) },
            { code: "// a function that reads me puts the caller in the key", focus: mark(0) },
            { code: "// no .rules() is \"*\"", focus: mark(0) },
            { code: "" },
            { code: "// one run of the function for that key", focus: mark(1) },
            { code: "" },
            { code: "// one JSON.stringify of the result", focus: mark(2) },
            { code: "" },
            { code: "// the same string goes to every actor on that execution", focus: mark(3) },
          ]}
        />
      </div>
    </div>
  );
}

function MutationFn() {
  return (
    <div className="frame tight">
      <Head kicker="Mutations" title="The client runs it first. The server’s run is stored." />
      <Code
        lines={[
          { code: "export const closeIssue = app.mutation(" },
          { code: "  async (db, _ctx, { id }: { id: Ref<typeof Issue> }) => {" },
          { code: "    // me is _ctx.me, from the connection. id is the argument." },
          { code: "    await db.issues.update(id, { status: \"done\" });" },
          { code: "  }," },
          { code: ");" },
          { code: "" },
          { code: "// client.mutate runs this on local rows. Watches move before the ack." },
          { code: "// the server runs the same function in one transaction. That delta is stored." },
          { code: "// denial: MutationRejected, code \"access\". The optimistic delta comes off." },
        ]}
      />
    </div>
  );
}

function Seed(step: number) {
  const events = [
    ["1", "First mutate()", "now 1733250000000, nonce 9f2c41ab."],
    ["2", "Second mutate()", "A new now, and a new nonce."],
    ["3", "Third mutate()", "Each call mints its own ids."],
    ["4", "Where the nonce comes from", "Math.random, once per call. A retry does not mint again."],
  ];
  const mark = (n: number) => (step === n ? true : undefined);
  return (
    <div className="frame tight">
      <Head kicker="The seed" title="Each mutate() gets its own now and nonce." />
      <div className="story">
        <ol className="timeline">
          {events.map(([n, label, detail], index) => (
            <li className={index === step ? "on" : ""} key={n}>
              <i>{n}</i>
              <div>
                <strong>{label}</strong>
                <span>{detail}</span>
              </div>
            </li>
          ))}
        </ol>
        <Code
          dense
          lines={[
            { code: "// Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, \"0\")", focus: mark(3) },
            { code: "// Date.now(). Once per client.mutate().", focus: mark(3) },
            { code: "" },
            { code: "await client.mutate(addComments, { issue });", focus: mark(0) },
            { code: "// { now: 1733250000000, nonce: \"9f2c41ab\" }", focus: mark(0) },
            { code: "// Comment_9f2c41ab_0", focus: mark(0) },
            { code: "// Comment_9f2c41ab_1", focus: mark(0) },
            { code: "" },
            { code: "await client.mutate(addComments, { issue });", focus: mark(1) },
            { code: "// { now: 1733250001840, nonce: \"04ab19e2\" }", focus: mark(1) },
            { code: "// Comment_04ab19e2_0", focus: mark(1) },
            { code: "" },
            { code: "await client.mutate(addComments, { issue });", focus: mark(2) },
            { code: "// { now: 1733250003102, nonce: \"c31d0aa7\" }", focus: mark(2) },
            { code: "// Comment_c31d0aa7_0", focus: mark(2) },
            { code: "" },
            { code: "// retry of the same nonce:now returns the first ack", focus: mark(3) },
            { code: "// the function does not run, so no second row", focus: mark(3) },
          ]}
        />
      </div>
    </div>
  );
}

function Collab() {
  return (
    <div className="frame tight">
      <Head kicker="Collaborative text" title="One field merges. The rest of the row does not." />
      <Code
        lines={[
          { code: "const Doc = Schema.from({" },
          { code: "  title: Schema.string()," },
          { code: "  body: Schema.collabText(), // one triple. The value is a Yjs document." },
          { code: "});" },
          { code: "" },
          { code: "const body = client.collabText(Doc, docId, \"body\");" },
          { code: "body.insert(0, \"Hello\"); // local, then the update is sent" },
          { code: "body.subscribe((text) => render(text));" },
          { code: "// the server merges the update into that triple and broadcasts it" },
          { code: "// a title write does not wake a read of body" },
          { code: "// applying the same update twice changes nothing" },
        ]}
      />
    </div>
  );
}

function Presence() {
  return (
    <div className="frame tight">
      <Head kicker="Presence" title="A room is who is here. It is not a row." />
      <Code
        lines={[
          { code: "const room = client.presence<{ cursor: number; name: string }>(" },
          { code: "  \"doc:\" + docId," },
          { code: ");" },
          { code: "room.set({ cursor: 12, name: \"Ada\" });" },
          { code: "room.watch((peers) => {" },
          { code: "  // { actor, state } for whoever is in the room, including you" },
          { code: "});" },
          { code: "room.leave(); // or the stream closes. The server forgets you." },
          { code: "// nothing is written to the log. The storage version does not move." },
        ]}
      />
    </div>
  );
}

function Scale() {
  const herd: [string, string, string][] = [
    ["100", "1", "2.21 ms"],
    ["1,000", "1", "4.66 ms"],
    ["5,000", "1", "4.20 ms"],
    ["10,000", "1", "10.27 ms"],
  ];
  return (
    <div className="frame tight">
      <Head kicker="In-process herd" title="Re-runs stay at one while subscribers grow." />
      <div className="scale">
        <div className="num">
          <div className="num-head"><span>subscribers</span><span>re-runs</span><span>write p50</span></div>
          {herd.map(([n, runs, ms]) => (
            <div className="num-row" key={n}>
              <span>{n}</span>
              <span>{runs}</span>
              <span>{ms}</span>
            </div>
          ))}
        </div>
        <div className="scale-cards">
          <article>
            <strong>Read-set keys</strong>
            <p>1,000 subscribers. A title write against a status-only read: 0 re-runs, 0.03 ms. A status write: 1 re-run, 0.47 ms.</p>
          </article>
          <article>
            <strong>Role input</strong>
            <p>1,000 subscribers, 20 teams. Membership: 1 re-run, 2.57 ms. The same rule as a closure: 50 re-runs, 24.15 ms.</p>
          </article>
          <article>
            <strong>Group commit</strong>
            <p>Membership probe: 201 flushes, batch p50 of 4, max 8. One fsync for the batch.</p>
          </article>
          <article>
            <strong>One log per cell</strong>
            <p>A Durable Object is one cell. A central server hosts many cells, one writer each.</p>
          </article>
        </div>
      </div>
    </div>
  );
}

function Offline(step: number) {
  const events = [
    ["1", "One read, then memory", "IndexedDB. await client.ready before the first paint."],
    ["2", "A triple lives while a watch holds it", "The last close waits 200ms, then the next flush deletes it."],
    ["3", "The outbox replays its seeds", "A write made before ready waits, then queues behind them."],
    ["4", "A schema change keeps what still fits", "Cursors are cleared. Every watch resyncs."],
  ];
  const mark = (n: number) => (step === n ? true : undefined);
  return (
    <div className="frame tight">
      <Head kicker="Offline storage" title="What you can read offline is what a watch holds." />
      <div className="story">
        <ol className="timeline">
          {events.map(([n, label, detail], index) => (
            <li className={index === step ? "on" : ""} key={n}>
              <i>{n}</i>
              <div>
                <strong>{label}</strong>
                <span>{detail}</span>
              </div>
            </li>
          ))}
        </ol>
        <Code
          dense
          lines={[
            { code: "const client = new TripleClient({", focus: mark(0) },
            { code: "  schema,", focus: mark(0) },
            { code: "  transport,", focus: mark(0) },
            { code: "  persistence: indexedDbPersistence({ name: \"app\" }),", focus: mark(0) },
            { code: "});", focus: mark(0) },
            { code: "await client.ready; // one read: triples, outbox, cursors, meta", focus: mark(0) },
            { code: "// later flushes put or delete one triple at a time", focus: mark(0) },
            { code: "" },
            { code: "const held = client.watch(openForMe); // refcount stays above 0", focus: mark(1) },
            { code: "const screen = client.watch(openForMe);", focus: mark(1) },
            { code: "screen.close();", focus: mark(1) },
            { code: "// the last close waits fnGraceMs (200), then that triple is deleted", focus: mark(1) },
            { code: "" },
            { code: "// a reload awaits ready, then sends each outbox call", focus: mark(2) },
            { code: "// with the seed it was queued with", focus: mark(2) },
            { code: "" },
            { code: "// schema hash differs: a triple stays when its field exists", focus: mark(3) },
            { code: "// and the value still matches the type. The rest are dropped.", focus: mark(3) },
            { code: "// covered keys and cursors are cleared, so every watch resyncs", focus: mark(3) },
            { code: "// a row the server does not return is removed", focus: mark(3) },
            { code: "// an outbox entry that still compiles is carried and replayed", focus: mark(3) },
          ]}
        />
      </div>
    </div>
  );
}

function Close() {
  return (
    <div className="frame">
      <Head kicker="triple-sdk" title="Triples, functions, and rules." />
      <div className="marks three center">
        <Mark icon={Database} title="Triples" text="One field is one fact. The commit version is the order." />
        <Mark icon={FileCode} title="Functions" text="A query and a mutation run on the client, then on the server." />
        <Mark icon={Shield} title="Rules" text="Roles and field lists decide who can read and write." />
      </div>
    </div>
  );
}

function TriplesBadge() {
  return (
    <span className="badge" title="Possible because each field is its own fact">
      <i />
      <i />
      <i />
      Triples
    </span>
  );
}

function Head({ kicker, title }: { kicker: string; title: string }) {
  return (
    <header className="head">
      <p className="kicker">{kicker}</p>
      <h2>{title}</h2>
    </header>
  );
}

function Mark({
  icon: Icon,
  title,
  text,
  tone = "mint",
}: {
  icon: LucideIcon;
  title: string;
  text?: string;
  tone?: "mint" | "rose";
}) {
  return (
    <figure className={`mark ${tone}`}>
      <Icon strokeWidth={1.2} />
      <figcaption>
        <strong>{title}</strong>
        {text ? <span>{text}</span> : null}
      </figcaption>
    </figure>
  );
}

function Code({ lines, dense = false }: { lines: { code: string; focus?: boolean }[]; dense?: boolean }) {
  return (
    <pre className={dense ? "code dense" : "code"}>
      {lines.map((line, index) => (
        <span className={line.focus ? "ln focus" : "ln"} key={index}>
          {line.code === "" ? "\u00a0" : highlight(line.code)}
        </span>
      ))}
    </pre>
  );
}

const token =
  /(\/\/.*$)|("(?:[^"\\]|\\.)*")|\b(const|export|async|await|true|false|return|null)\b|([A-Za-z_$][\w$]*)(?=\()|([A-Za-z_$][\w$]*)(?=\s*:)|(\b\d[\d_]*\b)/g;

function highlight(source: string): ReactNode {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of source.matchAll(token)) {
    const at = match.index ?? 0;
    if (at > last) parts.push(source.slice(last, at));
    const kind = match[1] ? "com" : match[2] ? "str" : match[3] ? "key" : match[4] ? "fn" : match[5] ? "prop" : "num";
    parts.push(
      <span className={`c-${kind}`} key={at}>
        {match[0]}
      </span>,
    );
    last = at + match[0].length;
  }
  if (last < source.length) parts.push(source.slice(last));
  return <Fragment>{parts}</Fragment>;
}
