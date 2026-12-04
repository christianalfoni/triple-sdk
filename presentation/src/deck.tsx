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
  const document = `{
  "issues": [
    {
      "id": "issue_17",
      "title": "Fix login",
      "status": "open",
      "owner": { "id": "user_3", "name": "Ada" }
    },
    {
      "id": "issue_18",
      "title": "Slow query",
      "status": "draft",
      "owner": { "id": "user_9", "name": "Bea" }
    }
  ]
}`;
  const facts: [string, string, string][] = [
    ["issue_17", "title", "Fix login"],
    ["issue_17", "status", "open"],
    ["issue_17", "owner", "user_3"],
    ["user_3", "name", "Ada"],
    ["issue_18", "title", "Slow query"],
    ["issue_18", "status", "draft"],
    ["issue_18", "owner", "user_9"],
    ["user_9", "name", "Bea"],
  ];
  return (
    <div className="frame">
      <Head kicker="What a write contains" title="The same issues. A write is the tree, the row, or the field." />
      <div className="compare three">
        <section>
          <h3><FileText strokeWidth={1.4} className="rose" /> One document</h3>
          <pre className="doc-block">{document}</pre>
        </section>
        <section>
          <h3><Table strokeWidth={1.4} className="amber" /> One row per table</h3>
          <div className="mini">
            <span className="mini-label">issue</span>
            <div className="mini-head cols4"><span>id</span><span>title</span><span>status</span><span>owner</span></div>
            <div className="mini-row cols4"><span>issue_17</span><span>Fix login</span><span>open</span><span>user_3</span></div>
            <div className="mini-row cols4"><span>issue_18</span><span>Slow query</span><span>draft</span><span>user_9</span></div>
          </div>
          <div className="mini">
            <span className="mini-label">user</span>
            <div className="mini-head cols2"><span>id</span><span>name</span></div>
            <div className="mini-row cols2"><span>user_3</span><span>Ada</span></div>
            <div className="mini-row cols2"><span>user_9</span><span>Bea</span></div>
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
    ["1", "Select names the fields", "status is loaded. title and notes are not, so a notes write does not wake this query."],
    ["2", "The subscription is those keys", "It is the keys this run read. A title write is a different triple, so this query does not re-run."],
    ["3", "where is an index lookup", "(status, \"open\") finds the rows. title and notes are not scanned to find them."],
    ["4", "Each field is its own commit", "A’s status and B’s title each replace one triple. A later status replaces the earlier status."],
    ["5", "A new field is a new predicate", "Adding notes adds issue/notes. The triples already stored stay as they are."],
  ];
  const mark = (n: number) => (step === n ? true : undefined);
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
        <Code
          dense
          lines={[
            { code: "db.issues.where({ status: \"open\" }).select({", focus: mark(0) },
            { code: "  status: true, // (issue, status) is in the read set", focus: mark(0) },
            { code: "  // title and notes are not selected", focus: mark(0) },
            { code: "})", focus: mark(0) },
            { code: "" },
            { code: "// the subscription is the keys this run read", focus: mark(1) },
            { code: "// (status, \"open\") and (issue_17, status)", focus: mark(1) },
            { code: "// a title write is not one of those keys", focus: mark(1) },
            { code: "" },
            { code: "// where({ status: \"open\" }) is one index lookup", focus: mark(2) },
            { code: "// on (status, \"open\"). Other fields are not read.", focus: mark(2) },
            { code: "" },
            { code: "// A commits status. B commits title.", focus: mark(3) },
            { code: "// each commit replaces its own triple", focus: mark(3) },
            { code: "// a later status replaces the earlier status", focus: mark(3) },
            { code: "" },
            { code: "// adding notes adds the predicate issue/notes", focus: mark(4) },
            { code: "// existing triples are not rewritten", focus: mark(4) },
          ]}
        />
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
      <Head kicker="Roles" title="A role ends on $Auth, or reads a boolean." />
      <Code
        lines={[
          { code: "const schema = Schema.withAuth({ isAdmin: Schema.boolean() })" },
          { code: "const User = schema.from({" },
          { code: "  name: Schema.string()," },
          { code: "  auth: Schema.ref(\"$Auth\"), // the path ends on this ref" },
          { code: "})" },
          { code: "const Issue = schema.from({" },
          { code: "  author: Schema.ref(User)," },
          { code: "  team: Schema.ref(Team)," },
          { code: "})" },
          { code: "  .roles({" },
          { code: "    owner: \"author.auth\", // holds when that id is $auth.id" },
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
      <Head kicker="Rules" title="A verb lists the roles that allow it." />
      <Code
        dense
        lines={[
          { code: ".roles({ owner: \"author.auth\", teammate: \"team.members.user.auth\", admin: \"$auth.isAdmin\" })" },
          { code: ".rules({" },
          { code: "  // any named role allows. an omitted verb denies." },
          { code: "  // update covers create and delete." },
          { code: "  read: [\"owner\", \"teammate\", \"admin\"]," },
          { code: "  update: [\"owner\", \"admin\"]," },
          { code: "  fields: {" },
          { code: "    // hidden: the triple is not loaded. The type is string | undefined." },
          { code: "    notes: { read: [\"owner\", \"admin\"] }," },
          { code: "    // a teammate may set status. title uses update." },
          { code: "    status: { write: [\"owner\", \"teammate\", \"admin\"] }," },
          { code: "  }," },
          { code: "})" },
          { code: "// ({ $auth, role, row }) => ... is the fallback when the rule reads the row" },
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
          { code: "export const openForMe = app.query(async (db, { $auth }) =>" },
          { code: "  // $auth.id is the caller, from the connection" },
          { code: "  db.issues" },
          { code: "    .where({ owner: { auth: $auth?.id }, status: Query.not(\"done\") })" },
          { code: "    // User/auth is one index lookup, then Issue/owner for each match" },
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
            { code: "// owner: \"author.auth\" is the caller id", focus: mark(0) },
            { code: "// teammate: \"team.members.user.auth\" is the sorted team ids", focus: mark(0) },
            { code: "// admin: \"$auth.isAdmin\". Same value, same execution.", focus: mark(0) },
            { code: "// a function that reads $auth puts the caller in the key", focus: mark(0) },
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
          { code: "    // $auth is _ctx.$auth, from the connection. id is the argument." },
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
            { code: "// nonce: Math.floor(Math.random() * 0xffffffff)", focus: mark(3) },
            { code: "//   .toString(16).padStart(8, \"0\")", focus: mark(3) },
            { code: "// db.id() is Name_nonce_counter, starting at 0", focus: mark(1) },
            { code: "" },
            { code: "export const addComments = app.mutation(async (db, _ctx, { issue }) => {", focus: mark(0) },
            { code: "  await db.comments.create({ issue, body: \"First\" }); // _0", focus: mark(1) },
            { code: "  await db.comments.create({ issue, body: \"Second\" }); // _1", focus: mark(1) },
            { code: "});", focus: mark(0) },
            { code: "" },
            { code: "await client.mutate(addComments, { issue });", focus: mark(0) },
            { code: "// { now: 1733250000000, nonce: \"9f2c41ab\" }", focus: mark(0) },
            { code: "// Comment_9f2c41ab_0", focus: mark(1) },
            { code: "// Comment_9f2c41ab_1", focus: mark(1) },
            { code: "" },
            { code: "await client.mutate(addComments, { issue });", focus: mark(2) },
            { code: "// { now: 1733250001840, nonce: \"04ab19e2\" }", focus: mark(2) },
            { code: "// Comment_04ab19e2_0", focus: mark(2) },
            { code: "// Comment_04ab19e2_1", focus: mark(2) },
            { code: "" },
            { code: "// retry of { now: 1733250000000, nonce: \"9f2c41ab\" }", focus: mark(3) },
            { code: "// returns the first ack. The function does not run.", focus: mark(3) },
            { code: "// there is no Comment_9f2c41ab_2", focus: mark(3) },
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

function Scale(step: number) {
  const events = [
    ["1", "Write, as the herd grows", "One shared execution. Re-runs stay 1. Time until the watch shows the write. The ack returns first."],
    ["2", "Time until every watch is ready", "p50 and p99 both climb with the herd. In-process: a function call, not a socket."],
    ["3", "A key that was not read", "fn:bench, separate from the herd. A missed key is 0 re-runs. A membership role is 1 re-run."],
  ];
  const write: [string, string, string, number, number][] = [
    ["100", "2.21", "2.73", 4, 5],
    ["1,000", "4.66", "6.52", 8, 12],
    ["5,000", "4.20", "6.20", 7, 11],
    ["10,000", "10.27", "56.65", 18, 100],
  ];
  const ready: [string, string, string, number, number][] = [
    ["100", "58.83", "61.80", 3, 3],
    ["1,000", "276.16", "292.82", 12, 13],
    ["5,000", "1,164.59", "1,248.03", 52, 56],
    ["10,000", "2,120.47", "2,238.77", 95, 100],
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
            <div className="bench-head"><span>subscribers</span><span></span><span>p50 ms</span><span>p99 ms</span></div>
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
