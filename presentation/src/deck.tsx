import { Fragment, useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import {
  Database,
  EyeOff,
  FileCode,
  Files,
  FileText,
  Loader,
  Monitor,
  RefreshCw,
  Shield,
  Table,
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
  { steps: 5, triples: true, render: Store },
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
  { steps: 3, render: Scale },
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
        <Mark icon={Shield} title="Secure" />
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
  const tree = `{
  "issues": [{
    "id": "issue_17",
    "title": "Fix login",
    "status": "open",
    "owner": { "id": "user_3", "name": "Ada" }
  }],
  "users": [{ "id": "user_3", "name": "Ada" }]
}`;
  const perRow = `issue_17
{ "title": "Fix login",
  "status": "open",
  "ownerId": "user_3" }

user_3
{ "name": "Ada" }`;
  const facts: [string, string, string][] = [
    ["issue_17", "title", "Fix login"],
    ["issue_17", "status", "open"],
    ["issue_17", "owner", "user_3"],
    ["user_3", "name", "Ada"],
  ];
  return (
    <div className="frame">
      <Head kicker="What a write contains" title="The same issues. A write is the tree, the document, the row, or the field." />
      <div className="compare four">
        <section>
          <h3><FileText strokeWidth={1.4} className="rose" /> One document for all of it</h3>
          <pre className="doc-block">{tree}</pre>
          <p className="caption">A write replaces the whole value.</p>
        </section>
        <section>
          <h3><Files strokeWidth={1.4} className="rose" /> One document per row</h3>
          <pre className="doc-block">{perRow}</pre>
          <p className="caption">A write replaces that document, including the fields that did not change.</p>
        </section>
        <section>
          <h3><Table strokeWidth={1.4} className="amber" /> One row per table</h3>
          <div className="mini">
            <span className="mini-label">issue</span>
            <div className="mini-head cols4"><span>id</span><span>title</span><span>status</span><span>owner</span></div>
            <div className="mini-row cols4"><span>issue_17</span><span>Fix login</span><span>open</span><span>user_3</span></div>
          </div>
          <div className="mini">
            <span className="mini-label">user</span>
            <div className="mini-head cols2"><span>id</span><span>name</span></div>
            <div className="mini-row cols2"><span>user_3</span><span>Ada</span></div>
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
          <p className="caption">A write replaces the one field that changed.</p>
        </section>
      </div>
    </div>
  );
}

function Store(step: number) {
  const events = [
    ["1", "Select names the fields", "status is loaded. title and notes are not, so a notes write does not wake this query."],
    ["2", "The subscription is those keys", "It is the keys this run read. A title write is a different triple, so this query does not re-run."],
    ["3", "where is an index lookup", "(status, \"open\") finds the rows. title and notes are not scanned to find them."],
    ["4", "Each field is its own commit", "A’s status and B’s title each replace one triple. A later status replaces the earlier status."],
    ["5", "A new field is a new predicate", "Adding notes adds issue/notes. The triples already stored stay as they are."],
  ];
  return (
    <div className="frame tight">
      <Head kicker="The store" title="A field is its own triple. The query names which ones." />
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
        <StoreVisual step={step} />
      </div>
    </div>
  );
}

function StoreVisual({ step }: { step: number }) {
  if (step === 0) {
    return (
      <div className="visual">
        <Facts rows={[["issue_17", "status", "open", "on"], ["issue_18", "status", "open", "on"]]} />
        <p className="caption">title and notes are not in this read.</p>
      </div>
    );
  }
  if (step === 1) {
    return (
      <div className="visual">
        <div className="keys">
          <span className="key"><b>read</b>(status, "open")</span>
          <span className="key"><b>read</b>(issue_17, status)</span>
          <span className="key"><b>read</b>(issue_18, status)</span>
        </div>
        <Facts rows={[["issue_17", "title", "Fix login", "miss"]]} />
        <p className="caption">A title write is not one of those keys.</p>
      </div>
    );
  }
  if (step === 2) {
    return (
      <div className="visual">
        <div className="keys">
          <span className="key"><b>index</b>(status, "open")</span>
          <span className="arrow">→</span>
          <span className="key"><b>rows</b>issue_17, issue_18</span>
        </div>
        <p className="caption">title and notes are not read to find them.</p>
      </div>
    );
  }
  if (step === 3) {
    return (
      <div className="visual">
        <Facts rows={[["issue_17", "status", "done", "on"], ["issue_18", "title", "Slow query", "on"]]} />
        <p className="caption">Two commits. Each one replaces its own triple.</p>
      </div>
    );
  }
  return (
    <div className="visual">
      <Facts
        rows={[
          ["issue_17", "status", "open", ""],
          ["issue_17", "title", "Fix login", ""],
          ["issue_17", "notes", "after login", "on"],
        ]}
      />
      <p className="caption">issue/notes is new. The triples already stored stay.</p>
    </div>
  );
}

function Facts({ rows }: { rows: [string, string, string, string][] }) {
  return (
    <div className="fact-table">
      <div className="fact-head"><span>entity</span><span>attribute</span><span>value</span></div>
      {rows.map(([entity, attribute, value, tone]) => (
        <div className={tone ? `fact-row ${tone}` : "fact-row"} key={`${entity}-${attribute}`}>
          <span>{entity}</span>
          <span>{attribute}</span>
          <span>{value}</span>
        </div>
      ))}
    </div>
  );
}

function SchemaModels() {
  return (
    <div className="frame tight">
      <Head kicker="Schema" title="Models, fields, and refs." />
      <Code
        lines={[
          { code: "const Team = AppSchema.from({" },
          { code: "  name: Schema.string(), // one attribute" },
          { code: "  members: Schema.many(() => Member, \"team\"), // nothing is stored" },
          { code: "})" },
          { code: "" },
          { code: "const Member = AppSchema.from({" },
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
      <Head kicker="Roles" title="A role ends on $Auth, or reads a boolean." />
      <Code
        lines={[
          { code: "const AppSchema = Schema.configure({ auth: { isAdmin: Schema.boolean() } })" },
          { code: "const User = AppSchema.from({" },
          { code: "  name: Schema.string()," },
          { code: "  auth: Schema.ref(\"$Auth\"), // the path ends on this ref" },
          { code: "})" },
          { code: "const Issue = AppSchema.from({" },
          { code: "  author: Schema.ref(User)," },
          { code: "  team: Schema.ref(Team)," },
          { code: "})" },
          { code: "  .roles({" },
          { code: "    owner: \"author.auth\", // holds when that id is auth._id" },
          { code: "    teammate: \"team.members.user.auth\"," },
          { code: "    admin: \"$auth.isAdmin\", // holds when the boolean is true" },
          { code: "  })" },
        ]}
      />
    </div>
  );
}

function Rules() {
  return (
    <div className="frame tight">
      <Head kicker="Rules" title="A verb lists roles. A where filters the row." />
      <Code
        lines={[
          { code: ".roles({" },
          { code: "  owner: \"author.auth\"," },
          { code: "  teammate: \"team.members.user.auth\"," },
          { code: "  admin: \"$auth.isAdmin\"," },
          { code: "})" },
          { code: ".rules({" },
          { code: "  read: [" },
          { code: "    \"owner\", \"admin\", // any one allows" },
          { code: "    { roles: [\"teammate\"], where: { status: Query.not(\"draft\") } }," },
          { code: "  ]," },
          { code: "  update: [\"owner\", \"admin\"], // also create and delete" },
          { code: "  fields: {" },
          { code: "    notes: { read: [\"owner\", \"admin\"] }, // hidden: string | undefined" },
          { code: "    status: { write: [\"owner\", \"teammate\", \"admin\"] }," },
          { code: "  }," },
          { code: "})" },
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
          { code: "export const openForMe = app.query(async (db, { auth }) =>" },
          { code: "  // auth is the caller. The object compares by _id." },
          { code: "  db.issues" },
          { code: "    .where({ owner: { auth }, status: Query.not(\"done\") })" },
          { code: "    // user/auth, then issue/owner for each matched id" },
          { code: "    .select({" },
          { code: "      title: true, // one triple. Unselected fields stay out of the read set." },
          { code: "      status: true," },
          { code: "    })," },
          { code: ");" },
          { code: "" },
          { code: "export const issueDetail = app.query(" },
          { code: "  async (db, _ctx, { issueId }: { issueId: string }) =>" },
          { code: "    db.issues.get(issueId).select({" },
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
        <ShareVisual step={step} />
      </div>
    </div>
  );
}

function ShareVisual({ step }: { step: number }) {
  if (step === 0) {
    return (
      <div className="visual">
        <div className="keys">
          <span className="key"><b>hash</b>openForMe</span>
          <span className="key"><b>args</b>{"{ }"}</span>
          <span className="key"><b>roles</b>team_0</span>
        </div>
        <p className="caption">owner is the caller id. teammate is the sorted team ids. admin is $auth.isAdmin. A function that reads auth puts the caller in the key.</p>
      </div>
    );
  }
  if (step === 1) {
    return (
      <div className="visual">
        <div className="keys">
          <span className="key"><b>one run</b>openForMe · team_0</span>
        </div>
        <p className="caption">Ada and Bea are both on team_0, so this function runs once.</p>
      </div>
    );
  }
  if (step === 2) {
    return (
      <div className="visual">
        <div className="keys">
          <span className="key"><b>one string</b>{"[{ \"title\": \"Fix login\" }]"}</span>
        </div>
        <p className="caption">JSON.stringify runs once for that execution.</p>
      </div>
    );
  }
  return (
    <div className="visual">
      <div className="keys">
        <span className="key"><b>payload</b>{"[{ \"title\": \"Fix login\" }]"}</span>
      </div>
      <span className="arrow">↓</span>
      <div className="keys">
        <span className="key"><b>Ada</b>same string</span>
        <span className="key"><b>Bea</b>same string</span>
        <span className="key"><b>Cy</b>same string</span>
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
          { code: "  async (db, _ctx, { issueId }: { issueId: string }) => {" },
          { code: "    // the stored ref is { _id }. The caller sends the id." },
          { code: "    await db.issues.update(issueId, { status: \"done\" });" },
          { code: "  }," },
          { code: ");" },
          { code: "" },
          { code: "await client.mutate(closeIssue, { issueId });" },
          { code: "// watches move before the ack. The server’s transaction is what is stored." },
          { code: "// denial: MutationRejected, code \"access\". The optimistic delta comes off." },
        ]}
      />
    </div>
  );
}

function Seed(step: number) {
  const events = [
    ["1", "One mutate(), one seed", "now and nonce are minted once. Both creates in addComments share them."],
    ["2", "The counter is inside that call", "db.id() appends _0, then _1. The next mutate() starts again at _0."],
    ["3", "A second mutate() is a new seed", "A new now and a new nonce. The counter does not carry over."],
    ["4", "A retry does not mint", "The same seed returns the first ack. The function does not run, so there is no _2."],
  ];
  const mark = (n: number) => (step === n ? true : undefined);
  return (
    <div className="frame tight">
      <Head kicker="The seed" title="One mutate() is one seed. The counter is inside it." />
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
            { code: "// once per client.mutate()", focus: mark(0) },
            { code: "// now: Date.now()", focus: mark(0) },
            { code: "// nonce: crypto.getRandomValues(new Uint8Array(6))", focus: mark(0) },
            { code: "//   → 12 hex chars", focus: mark(0) },
            { code: "// db.id() is Name_nonce_counter, starting at 0", focus: mark(1) },
            { code: "" },
            { code: "export const addComments = app.mutation(async (db, _ctx, { issueId }) => {", focus: mark(0) },
            { code: "  await db.comments.create({ issue: issueId, body: \"First\" }); // _0", focus: mark(1) },
            { code: "  await db.comments.create({ issue: issueId, body: \"Second\" }); // _1", focus: mark(1) },
            { code: "});", focus: mark(0) },
            { code: "" },
            { code: "await client.mutate(addComments, { issueId });", focus: mark(0) },
            { code: "// { now: 1733250000000, nonce: \"9f2c41ab04e1\" }", focus: mark(0) },
            { code: "// Comment_9f2c41ab04e1_0", focus: mark(1) },
            { code: "// Comment_9f2c41ab04e1_1", focus: mark(1) },
            { code: "" },
            { code: "await client.mutate(addComments, { issueId });", focus: mark(2) },
            { code: "// { now: 1733250001840, nonce: \"04ab19e2c8d3\" }", focus: mark(2) },
            { code: "// Comment_04ab19e2c8d3_0", focus: mark(2) },
            { code: "// Comment_04ab19e2c8d3_1", focus: mark(2) },
            { code: "" },
            { code: "// retry of { now: 1733250000000, nonce: \"9f2c41ab04e1\" }", focus: mark(3) },
            { code: "// returns the first ack. The function does not run.", focus: mark(3) },
            { code: "// there is no Comment_9f2c41ab04e1_2", focus: mark(3) },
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
          { code: "const Doc = AppSchema.from({" },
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

function Scale(step: number) {
  const events = [
    ["1", "Write, as the herd grows", "One shared execution. Re-runs stay 1. Time until the watch shows the write. The ack returns first."],
    ["2", "Server-side, until the last frame", "This machine. First subscribe to the last frame. Microseconds are that span, per subscriber."],
    ["3", "A key that was not read", "fn:bench, separate from the herd. A missed key is 0 re-runs. A membership role is 1 re-run."],
  ];
  const write: [string, string, string, number, number][] = [
    ["100", "2.21", "2.73", 4, 5],
    ["1,000", "4.66", "6.52", 8, 12],
    ["5,000", "4.20", "6.20", 7, 11],
    ["10,000", "10.27", "56.65", 18, 100],
  ];
  const ready: [string, string, string, number, number][] = [
    ["100", "20.8", "208", 14, 14],
    ["1,000", "36.8", "36.8", 25, 25],
    ["5,000", "87.6", "17.5", 61, 61],
    ["10,000", "144.4", "14.4", 100, 100],
  ];
  const rows = step === 1 ? ready : write;
  const tone = step === 1 ? "blue" : "mint";
  return (
    <div className="frame tight">
      <Head kicker="In-process herd" title="The same write, as more people are watching." />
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
        {step < 2 ? (
          <div className="bench">
            <div className="bench-head"><span>subscribers</span><span></span><span>{step === 1 ? "server ms" : "p50 ms"}</span><span>{step === 1 ? "usec" : "p99 ms"}</span></div>
            {rows.map(([n, p50, p99, w50, w99]) => (
              <div className="bench-row" key={n}>
                <span className="bench-name">{n}</span>
                <span className="track">
                  <i className={`fillbar p99 ${tone}`} style={{ width: `${w99}%` }} />
                  <i className={`fillbar ${tone}`} style={{ width: `${w50}%` }} />
                </span>
                <span className="bench-num">{p50}</span>
                <span className="bench-num dim">{p99}</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="num wide">
            <div className="num-head"><span>what was measured</span><span>re-runs</span><span>ms</span></div>
            <div className="num-row"><span>status write, 1,000 subscribers</span><span>1</span><span>0.47</span></div>
            <div className="num-row"><span>title write, 1,000 subscribers</span><span>0</span><span>0.03</span></div>
            <div className="num-row"><span>status write, 100 subscribers</span><span>1</span><span>0.53</span></div>
            <div className="num-row"><span>title write, 100 subscribers</span><span>0</span><span>0.05</span></div>
            <div className="num-row"><span>membership role, 20 teams</span><span>1</span><span>2.57</span></div>
            <div className="num-row"><span>same rule as a closure</span><span>50</span><span>24.15</span></div>
          </div>
        )}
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
        <OfflineVisual step={step} />
      </div>
    </div>
  );
}

function OfflineVisual({ step }: { step: number }) {
  if (step === 0) {
    return (
      <Code
        lines={[
          { code: "const client = new TripleClient({" },
          { code: "  app," },
          { code: "  transport," },
          { code: "  persistence: indexedDbPersistence({ name: \"app\" })," },
          { code: "});" },
          { code: "await client.ready;" },
        ]}
      />
    );
  }
  if (step === 1) {
    return (
      <div className="visual">
        <Code
          lines={[
            { code: "const held = client.watch(openForMe);" },
            { code: "const screen = client.watch(openForMe);" },
            { code: "screen.close();" },
            { code: "held.close();" },
          ]}
        />
        <div className="keys">
          <span className="key"><b>refcount</b>2 → 1 → 0</span>
          <span className="key"><b>then</b>200ms, then delete</span>
        </div>
      </div>
    );
  }
  if (step === 2) {
    return (
      <div className="visual">
        <div className="fact-table">
          <div className="fact-head"><span>call</span><span>seed</span><span>when</span></div>
          <div className="fact-row"><span>closeIssue</span><span>9f2c41ab04e1</span><span>queued</span></div>
          <div className="fact-row on"><span>closeIssue</span><span>9f2c41ab04e1</span><span>replayed</span></div>
        </div>
        <p className="caption">A reload sends each queued call with the seed it already has.</p>
      </div>
    );
  }
  return (
    <div className="visual">
      <Facts
        rows={[
          ["issue_17", "title", "Fix login", "on"],
          ["issue_17", "rank", "1", "miss"],
        ]}
      />
      <p className="caption">title still fits, so it stays. rank is gone, so that triple is dropped. Cursors are cleared.</p>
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
