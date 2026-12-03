import { Fragment, useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import {
  Database,
  EyeOff,
  FileCode,
  FileText,
  GitMerge,
  HardDrive,
  ListChecks,
  Loader,
  Lock,
  Monitor,
  Radio,
  RefreshCw,
  ShieldCheck,
  UserCheck,
  Users,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

type Slide = {
  steps: number;
  triples?: boolean;
  render: () => ReactNode;
};

const slides: Slide[] = [
  { steps: 1, render: Title },
  { steps: 1, render: Problem },
  { steps: 1, render: TriplesVsDocuments },
  { steps: 1, render: Strengths },
  { steps: 1, triples: true, render: Store },
  { steps: 1, render: SchemaModels },
  { steps: 1, render: Roles },
  { steps: 1, render: Rules },
  { steps: 1, render: QuerySelect },
  { steps: 1, triples: true, render: Invalidation },
  { steps: 1, render: Shared },
  { steps: 1, render: MutationFn },
  { steps: 1, render: Seed },
  { steps: 1, render: GroupCommit },
  { steps: 1, render: Keep },
  { steps: 1, render: Benchmarks },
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
        {slide.render()}
      </main>
      <footer className="footer">
        <div className="keys">
          <kbd>←</kbd> <kbd>→</kbd>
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
        <p className="kicker">triple-sdk</p>
        <h1>The best of both, on a screen that feels instant.</h1>
      </div>
      <div className="marks three">
        <Mark icon={FileCode} title="From Convex" text="Functions are the API, and the server is the authority." />
        <Mark icon={Database} title="From Triplit" text="A typed schema of fields, on the device." />
        <Mark icon={Monitor} title="The result" text="Open a list and it is already there. Change it, and the right people see it." />
      </div>
    </div>
  );
}

function Problem() {
  return (
    <div className="frame">
      <Head kicker="The feeling to leave behind" title="The app makes you wait, then guess." />
      <div className="marks four center">
        <Mark tone="rose" icon={Loader} title="Spinners" text="Every screen starts empty while a request is in flight." />
        <Mark tone="rose" icon={Users} title="Stale lists" text="You closed an issue. A teammate still sees it open." />
        <Mark tone="rose" icon={RefreshCw} title="Refresh" text="The only way to trust the screen is to reload it." />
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
      <Head kicker="The unit of a fact" title="One document per issue, or one fact per field." />
      <div className="compare rows-compare">
        <section>
          <h3><FileText strokeWidth={1.4} className="rose" /> Convex, one row per issue</h3>
          <div className="doc-rows">
            {docs.map((json) => (
              <div className="doc-row" key={json}>
                <code>{json}</code>
              </div>
            ))}
          </div>
          <ul className="facts">
            <li>Each issue is one JSON document, with an <code>_id</code>, in a table.</li>
            <li>A patch stores a new version of that whole document.</li>
          </ul>
        </section>
        <section>
          <h3><Database strokeWidth={1.4} /> Triplit, one row per field</h3>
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
          <ul className="facts">
            <li>Each attribute has its own timestamp. Different fields never collide.</li>
            <li>Two issues are more rows of the same shape, not two blobs.</li>
          </ul>
        </section>
      </div>
    </div>
  );
}

function Strengths() {
  return (
    <div className="frame">
      <Head kicker="Two good ideas" title="What each one gets right." />
      <div className="strengths">
        <section>
          <h3>Convex</h3>
          <Row icon={FileCode} title="Functions are the API" text="One function owns the logic. The client cannot send its own query." />
          <Row icon={ShieldCheck} title="Serializable transactions" text="Two edits of one issue never interleave. One runs, then the other." />
          <Row icon={Radio} title="Reactive queries" text="The screen updates when the data it showed changes. Nobody polls." />
          <Row icon={UserCheck} title="Identity in the function" text="The function sees who called, from their token." />
        </section>
        <section>
          <h3>Triplit</h3>
          <Row icon={HardDrive} title="A database on the client" text="The list is on the device, so a screen opens with no round trip." />
          <Row icon={GitMerge} title="Merge per attribute" text="Two people edit different fields, and both edits stay." />
          <Row icon={ListChecks} title="Select attributes" text="Ask for the title, and the title is what comes back." />
          <Row icon={Lock} title="Permissions on the schema" text="Access is declared once, beside the collection." />
        </section>
      </div>
    </div>
  );
}

function Store() {
  const rows: [string, string, string, string][] = [
    ["issue_17", "title", "Fix login", "untouched"],
    ["issue_17", "status", "done", "replaced. was open"],
    ["issue_17", "owner", "user_3", "untouched"],
  ];
  return (
    <div className="frame">
      <Head kicker="The store" title="One triple per field. A write replaces that triple." />
      <div className="fact-table wide">
        <div className="fact-head">
          <span>entity</span><span>attribute</span><span>value</span><span>after status → done</span>
        </div>
        {rows.map(([entity, attribute, value, note]) => (
          <div className="fact-row" key={attribute}>
            <span>{entity}</span>
            <span>{attribute}</span>
            <span>{value}</span>
            <span>{note}</span>
          </div>
        ))}
      </div>
      <p className="foot">
        A later committed write of <code>status</code> replaces that triple again. A write of <code>title</code> does not.
        Two offline edits of one field do not merge: the second mutation re-runs and sees the first commit.
        Collaborative text is the exception. It merges. Every other field stays last-write-wins.
      </p>
    </div>
  );
}

function SchemaModels() {
  return (
    <div className="frame tight">
      <Head kicker="Schema" title="A model is its fields. A back relation is an index." />
      <Code
        lines={[
          { code: "const Team = Schema.from({" },
          { code: "  name: Schema.string()," },
          { code: "  // nothing is stored. Member where team = this, through Member.team's index." },
          { code: "  members: Schema.many(() => Member, \"team\")," },
          { code: "})" },
          { code: "" },
          { code: "const Member = Schema.from({" },
          { code: "  team: Schema.ref(Team), // the stored triple: Member/team" },
          { code: "  user: Schema.ref(User)," },
          { code: "})" },
        ]}
      />
      <p className="foot">
        <code>Schema.define</code> keys the models. The key is the id prefix and the predicate namespace, so <code>team</code> on Member is <code>Member/team</code>.
      </p>
    </div>
  );
}

function Roles() {
  return (
    <div className="frame tight">
      <Head kicker="Roles" title="A role is a path. The path compiles to lookups." />
      <Code
        lines={[
          { code: ".roles({" },
          { code: "  // point read of Issue/owner. The caller is that user." },
          { code: "  owner: \"owner\"," },
          { code: "  // Issue/team, then Member where team = that id, then Member/user." },
          { code: "  teammate: \"team.members.user\"," },
          { code: "  // User/isAdmin on the caller. One boolean, shared by every admin." },
          { code: "  admin: \"$me.isAdmin\"," },
          { code: "})" },
        ]}
      />
      <p className="foot">
        A bad segment is a type error. A row path has to end at the caller, and <code>$me.email</code> fails because email is a string.
        The sharing key is the resolved input: the caller id, the sorted team ids, or the boolean.
      </p>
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
          { code: "const Issue = Schema.from({" },
          { code: "  title: Schema.string()," },
          { code: "  status: Schema.oneOf(\"draft\", \"open\", \"done\")," },
          { code: "  notes: Schema.string()," },
          { code: "  owner: Schema.ref(User)," },
          { code: "  team: Schema.ref(Team)," },
          { code: "  comments: Schema.many(() => Comment, \"issue\")," },
          { code: "})" },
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

function QuerySelect() {
  return (
    <div className="frame tight">
      <Head kicker="Queries" title="A hash on the wire. select names the read set." />
      <Code
        dense
        lines={[
          { code: "// client sends { hash, args }. The server runs the registered function." },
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

function Invalidation() {
  return (
    <div className="frame tight">
      <Head kicker="Invalidation" title="A write matches read sets on (entity, attribute)." />
      <Code
        lines={[
          { code: "// recorded while the function runs" },
          { code: "(issue_17, status)   // this query read status" },
          { code: "(issue_17, title)    // this query read title" },
          { code: "" },
          { code: "// one committed triple" },
          { code: "(issue_17, status)  \"open\" → \"done\"" },
          { code: "" },
          { code: "// hash lookup. The status execution re-runs." },
          { code: "// the title execution does not." },
          { code: "// old value === new value is not a write." },
        ]}
      />
      <p className="foot">
        An equality find records one key for the filter, not one key per row. A range is an interval on that attribute only.
      </p>
    </div>
  );
}

function Shared() {
  const rows: [string, string][] = [
    ["hash + args + access class", "one execution"],
    ["owner", "the caller id"],
    ["team.members.user", "the sorted team ids"],
    ["$me.isAdmin", "the boolean. Every admin shares it."],
    ["the function reads me", "the caller is in the key too"],
    ["no .rules()", "*"],
  ];
  return (
    <div className="frame">
      <Head kicker="Sharing" title="Same role inputs share one execution." />
      <dl className="kv">
        {rows.map(([key, value]) => (
          <div key={key}>
            <dt>{key}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <p className="foot">
        A write re-runs that execution once. The result is encoded once and sent to every subscriber on the key.
        A closure policy is keyed by the actor. When one is installed, it is the check.
      </p>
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
      <p className="foot">
        The client does not enforce write rules. Its cache is partial, so a missing membership triple would look like a denial.
      </p>
    </div>
  );
}

function Seed() {
  return (
    <div className="frame tight">
      <Head kicker="The seed" title="One now, one nonce. Both runs mint the same id." />
      <Code
        lines={[
          { code: "// picked once, on the client, per call. Sent with the hash and the args." },
          { code: "const seed = { now: 1733250000000, nonce: \"9f2c41ab\" };" },
          { code: "" },
          { code: "db.now(); // 1733250000000 on the client and on the server" },
          { code: "await db.comments.create({ issue, body, author: me });" },
          { code: "// id is Comment_9f2c41ab_0 on the screen" },
          { code: "// id is Comment_9f2c41ab_0 after the ack. Same row, no remap." },
          { code: "" },
          { code: "// retry of nonce:now returns the original ack. The function does not run again." },
        ]}
      />
      <p className="foot">
        The server keeps the last 128 successful calls per actor, keyed by <code>nonce:now</code>. A different seed is a different call.
      </p>
    </div>
  );
}

function GroupCommit() {
  const steps = [
    ["1", "Prepare each mutation against the store plus the writes already queued."],
    ["2", "Hold 10ms, then flush after the next poll, so writes already on the socket join."],
    ["3", "One SQLite transaction. WAL fsync, synchronous=FULL."],
    ["4", "Ack each mutation with its own version, after the fsync."],
    ["5", "One query walk for the merged delta."],
  ];
  return (
    <div className="frame">
      <Head kicker="The commit" title="The burst shares one fsync. Then the ack." />
      <ol className="mech">
        {steps.map(([n, text]) => (
          <li key={n}>
            <i>{n}</i>
            <span>{text}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function Keep() {
  return (
    <div className="frame tight">
      <Head kicker="The cache" title="keep holds a watch the screen does not own." />
      <Code
        lines={[
          { code: "const client = new TripleClient({" },
          { code: "  schema," },
          { code: "  transport," },
          { code: "  actor: me, // local runs only. The server uses the connection." },
          { code: "  sync: [keep(openForMe)], // held for the life of the client" },
          { code: "});" },
          { code: "" },
          { code: "const list = client.watch(openForMe);" },
          { code: "list.close(); // this screen's watch ends. The kept one still has the rows." },
          { code: "" },
          { code: "const detail = client.watch(issueDetail, { id });" },
          { code: "detail.close();" },
          { code: "" },
          { code: "// the keys this watch reads are already local" },
          { code: "client.watch(openForMe);" },
        ]}
      />
      <p className="foot">
        The cache is the triples a watch has read. A key never synced stays <code>provisional</code>. An empty result is not flashed.
      </p>
    </div>
  );
}

function Benchmarks() {
  const rows = [
    { name: "triple-sdk", p50: 48.4, p99: 85.31, tone: "mint" },
    { name: "Triplit", p50: 84.98, p99: 98.03, tone: "blue" },
    { name: "Convex", p50: 153.22, p99: 223.46, tone: "amber" },
  ];
  const max = 223.46;
  return (
    <div className="frame">
      <Head kicker="Same CI job, loopback" title="How long until someone else sees a write." />
      <div className="bench">
        <div className="bench-head">
          <span />
          <span>median, and slowest 1%</span>
          <span>p50</span>
          <span>p99</span>
        </div>
        {rows.map((row) => (
          <div className="bench-row" key={row.name}>
            <span className="bench-name">{row.name}</span>
            <div className="track">
              <div className={`fillbar p99 ${row.tone}`} style={{ width: `${(row.p99 / max) * 100}%` }} />
              <div className={`fillbar ${row.tone}`} style={{ width: `${(row.p50 / max) * 100}%` }} />
            </div>
            <span className="bench-num">{row.p50.toFixed(0)} ms</span>
            <span className="bench-num dim">{row.p99.toFixed(0)} ms</span>
          </div>
        ))}
      </div>
      <p className="foot">
        Run 47171093685. 10,000 issues, 200 subscribers, 3 runs, one job. triple-sdk waits for a WAL fsync on every commit
        (synchronous=FULL). Triplit’s server adapter uses synchronous=NORMAL.
      </p>
    </div>
  );
}

function Close() {
  return (
    <div className="frame close-slide">
      <p className="kicker">triple-sdk</p>
      <h1>The function runs here first. The server’s run is stored.</h1>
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
  text: string;
  tone?: "mint" | "rose";
}) {
  return (
    <figure className={`mark ${tone}`}>
      <Icon strokeWidth={1.2} />
      <figcaption>
        <strong>{title}</strong>
        <span>{text}</span>
      </figcaption>
    </figure>
  );
}

function Row({ icon: Icon, title, text }: { icon: LucideIcon; title: string; text: string }) {
  return (
    <div className="row">
      <Icon strokeWidth={1.4} />
      <div>
        <strong>{title}</strong>
        <span>{text}</span>
      </div>
    </div>
  );
}

function Code({ lines, dense = false }: { lines: { code: string }[]; dense?: boolean }) {
  return (
    <pre className={dense ? "code dense" : "code"}>
      {lines.map((line, index) => (
        <span className="ln" key={index}>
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
