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
  { steps: 1, render: QuerySelect },
  { steps: 1, triples: true, render: Invalidation },
  { steps: 1, render: Shared },
  { steps: 1, render: MutationFn },
  { steps: 1, render: Seed },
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
        <p className="kicker">triple-sdk</p>
        <h1>The row is already here. The server decides.</h1>
      </div>
      <div className="marks three">
        <Mark icon={FileCode} title="A function" text="The screen calls a function. It cannot send a query it invented." />
        <Mark icon={Database} title="A field" text="A write is one field, and that field can already be on the device." />
        <Mark icon={Monitor} title="The screen" text="Open a list and the rows are the ones already here." />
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
      <p className="foot">A spinner is a screen with no rows yet. A stale list is a write the other screen never heard. Both depend on what a write contains.</p>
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
          <ul className="facts">
            <li>The issue is one JSON value. A status edit rewrites the title along with it.</li>
            <li>A screen that showed the title has still read the status, because they were the same value.</li>
          </ul>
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
          <ul className="facts">
            <li>The same two issues, one row per field. A status edit is the status row.</li>
            <li>The row has no time on it. Which write landed first is the server’s commit version.</li>
          </ul>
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
  ];
  const title = step >= 4 ? "Login times out" : step >= 3 ? "Slow on Safari" : "Fix login";
  const status = step >= 3 ? "done" : "open";
  const rows: [string, string, boolean][] = [
    ["title", title, step === 3 || step === 4],
    ["status", status, step === 3],
    ["owner", "user_3", false],
  ];
  const captions = [
    "Three triples for issue_17, one per field. The triple carries no time. Order has to come from somewhere else.",
    "Client A writes status to done. Client B writes title to Slow on Safari. The store on the right has not taken either write.",
    "The server commits A’s write as version 41, then B’s as version 42. The order is that version. It is not stored on the triple.",
    "Version 42 is in the row, and status is still the value from version 41. Title and status are different triples.",
    "Version 43 writes title again, so the title triple is replaced. Status stays at the value version 41 committed.",
  ];
  return (
    <div className="frame tight">
      <Head kicker="The store" title="One field is one triple. The commit version is the order." />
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
      </div>
      <p className="foot caption">{captions[step]}</p>
    </div>
  );
}

function SchemaModels() {
  return (
    <div className="frame tight">
      <Head kicker="Schema" title="The member points at the team. The team stores no list." />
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
        A list of member ids on the team would be another triple, rewritten every time someone joins. <code>Member.team</code> is already stored. <code>members</code> reads the index on that field. <code>Schema.define</code> names the model, so the predicate is <code>Member/team</code>.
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
        The lookup has to answer whether the caller is the user at the end of the path. A bad segment is a type error. <code>$me.email</code> fails because email is a string, and the lookup can test a boolean.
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
      <Head kicker="Queries" title="The screen asks with a function. select is what it read." />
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
        Version 42 wrote title. A query that read status does not match that commit, so it stays. An equality find records the filter once, so a team of issues is one key, not one key per row. A range is an interval on that attribute only.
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
        A status commit wakes that query. One execution for the shared role inputs means one re-run, and one encoded result sent to every subscriber on the key.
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

function Keep() {
  return (
    <div className="frame tight">
      <Head kicker="The cache" title="Leave the list, and that watch closes." />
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
