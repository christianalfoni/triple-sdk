import { Fragment, useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import {
  CornerUpLeft,
  Database,
  FileCode,
  FileText,
  GitMerge,
  HardDrive,
  List,
  ListChecks,
  Loader,
  Lock,
  Monitor,
  Radio,
  RefreshCw,
  Server,
  Share2,
  ShieldCheck,
  Type,
  UserCheck,
  Users,
  EyeOff,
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
  { steps: 1, render: Strengths },
  { steps: 1, triples: true, render: Relation },
  { steps: 1, triples: true, render: Rules },
  { steps: 1, triples: true, render: SelectFields },
  { steps: 1, render: QueryFn },
  { steps: 1, render: MutationFn },
  { steps: 1, render: Seed },
  { steps: 2, triples: true, render: LiveUpdates },
  { steps: 1, render: Shared },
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

function Relation() {
  return (
    <div className="frame">
      <Head kicker="A relation" title="Members point at the team. The team does not store them." />
      <div className="code-split">
        <Code
          lines={[
            { code: "const Team = Schema.from({" },
            { code: "  name: Schema.string()," },
            { code: "  members: Schema.many(() => Member, \"team\"),", focus: true, mark: 1 },
            { code: "})" },
            { code: "" },
            { code: "const Member = Schema.from({" },
            { code: "  team: Schema.ref(Team),", focus: true, mark: 2 },
            { code: "  user: Schema.ref(User)," },
            { code: "})" },
          ]}
        />
        <Notes
          items={[
            { title: "Not a column", text: "members is a reverse relation. Team has no list of member ids." },
            { title: "The stored fact", text: "Member.team is the triple. members finds every Member whose team is this one." },
            { title: "An index", text: "That find is a lookup on the team field, not a scan of the table." },
          ]}
        />
      </div>
    </div>
  );
}

function Rules() {
  return (
    <div className="frame tight">
      <Head kicker="On the model" title="A role is a path. A rule names it." />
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
          { code: "  .roles({" },
          { code: "    owner: \"owner\"," },
          { code: "    teammate: \"team.members.user\",", focus: true, mark: 1 },
          { code: "    admin: \"$me.isAdmin\"," },
          { code: "  })" },
          { code: "  .rules({" },
          { code: "    read: [" },
          { code: "      \"owner\"," },
          { code: "      { role: \"teammate\", when: { status: Schema.not(\"draft\") } },", focus: true, mark: 2 },
          { code: "      \"admin\"," },
          { code: "    ]," },
          { code: "    write: [\"owner\", \"admin\"]," },
          { code: "    fields: {" },
          { code: "      notes: { read: [\"owner\", \"admin\"] },", focus: true, mark: 3 },
          { code: "      status: { write: [\"owner\", \"teammate\", \"admin\"] },", focus: true, mark: 3 },
          { code: "    }," },
          { code: "  });" },
        ]}
      />
      <div className="marks three compact">
        <Mark icon={Users} title="A path to you" text="team.members.user looks up the caller. It does not scan the team." />
        <Mark icon={EyeOff} title="A condition" text="A teammate reads the issue once it is no longer a draft." />
        <Mark icon={Lock} title="One field" text="Notes stay with the owner. A teammate may set status, not title." />
      </div>
    </div>
  );
}

function SelectFields() {
  return (
    <div className="frame">
      <Head kicker="Ask for the fields" title="What you select is what can wake the query." />
      <div className="code-split">
        <Code
          lines={[
            { code: "db.issues.get(id).select({" },
            { code: "  title: true,", focus: true, mark: 1 },
            { code: "  status: true,", focus: true, mark: 1 },
            { code: "  notes: true," },
            { code: "  owner: {" },
            { code: "    name: true,", focus: true, mark: 2 },
            { code: "  }," },
            { code: "  comments: {" },
            { code: "    body: true,", focus: true },
            { code: "    author: { name: true }," },
            { code: "  }," },
            { code: "})" },
          ]}
        />
        <Notes
          items={[
            { title: "One triple each", text: "true reads that field. Only those fields enter the read set." },
            { title: "Follow a relation", text: "A nested object follows a ref, or a many-relation back to this issue." },
            { title: "Still ruled", text: "A field you may not read is undefined, and is never loaded." },
          ]}
        />
      </div>
    </div>
  );
}

function QueryFn() {
  return (
    <div className="frame">
      <Head kicker="A query" title="Write it once. The client and the server both run it." />
      <div className="code-split">
        <Code
          lines={[
            { code: "export const openForMe = app.query(" },
            { code: "  async (db, { me }) =>", focus: true, mark: 1 },
            { code: "    db.issues.where({" },
            { code: "      owner: me,", focus: true, mark: 2 },
            { code: "      status: Query.not(\"done\")," },
            { code: "    }).select({" },
            { code: "      title: true," },
            { code: "      status: true," },
            { code: "    })," },
            { code: ");" },
          ]}
        />
        <Notes
          items={[
            { title: "me", text: "The signed-in connection. It is not an argument the client can set." },
            { title: "On the device first", text: "If those rows are already here, the list paints before the server answers." },
            { title: "Then the server", text: "It runs the same function, records the reads, and that result replaces the paint." },
          ]}
        />
      </div>
    </div>
  );
}

function MutationFn() {
  return (
    <div className="frame">
      <Head kicker="A mutation" title="The same function closes it, here first." />
      <div className="code-split">
        <Code
          lines={[
            { code: "export const closeIssue = app.mutation(" },
            { code: "  async (db, { me }, { id }) => {", focus: true, mark: 1 },
            { code: "    await db.issues.update(id, {" },
            { code: "      status: \"done\"," },
            { code: "    });" },
            { code: "  }," },
            { code: ");" },
          ]}
        />
        <Notes
          items={[
            { title: "me, then the arguments", text: "The second argument is the connection. id is what the caller passed." },
            { title: "Optimistic", text: "The client runs it on rows already here. The issue shows done before the server answers." },
            { title: "Then the authority", text: "The server runs it again. That result replaces the paint, or the close comes back off." },
          ]}
        />
      </div>
    </div>
  );
}

function Seed() {
  return (
    <div className="frame">
      <Head kicker="The seed" title="The optimistic row and the stored row are the same row." />
      <div className="seed-grid">
        <div>
          <p className="seed-kicker">Picked once, on the client, per call</p>
          <Code
            lines={[
              { code: "seed = {" },
              { code: "  now: 1733250000000,", focus: true, mark: 1 },
              { code: "  nonce: \"9f2c41ab\",", focus: true, mark: 1 },
              { code: "}" },
              { code: "" },
              { code: "db.now()", focus: true, mark: 2 },
              { code: "// 1733250000000" },
              { code: "" },
              { code: "db.comments.create({ issue, body, author: me })", focus: true, mark: 3 },
              { code: "// id is Comment_9f2c41ab_0" },
            ]}
          />
        </div>
        <div className="swap">
          <div className="swap-card">
            <span>On the screen, immediately</span>
            <strong>Comment_9f2c41ab_0</strong>
            <em>1733250000000</em>
          </div>
          <div className="swap-arrow" aria-hidden="true" />
          <div className="swap-card">
            <span>After the server answers</span>
            <strong>Comment_9f2c41ab_0</strong>
            <em>1733250000000</em>
          </div>
        </div>
      </div>
      <p className="foot">
        The client generates the timestamp and the nonce, and sends them with the call. Both runs read them, so the ids and the times match.
        The optimistic row is replaced by the real one in place: no flicker, no remapping. The same seed again returns the original ack.
      </p>
    </div>
  );
}

function LiveUpdates(step: number) {
  return (
    <div className="frame">
      <Head kicker="A change reaches the right screens" title="A write wakes the query that read that field." />
      <div className="pair">
        <Mark big icon={List} tone={step === 0 ? "mint" : "dim"} title="Open count" text="This query reads status." />
        <div className="hairline" />
        <Mark big icon={Type} tone={step === 1 ? "mint" : "dim"} title="Issue title" text="This query reads title." />
      </div>
      <p className="foot caption">
        {step === 0
          ? "You change a status. The count runs again. The title stays put."
          : "You change a title. The title runs again. The count stays put."}
      </p>
    </div>
  );
}

function Shared() {
  return (
    <div className="frame">
      <Head kicker="One run" title="Same access and arguments share one execution." />
      <div className="marks three center">
        <Mark icon={Users} title="Same role inputs" text="Teammates on the same team list are keyed by the team ids, not by person." />
        <Mark icon={Server} title="One re-run" text="A write re-runs it once, not once per person watching." />
        <Mark icon={Share2} title="One answer" text="The result is encoded once and sent to everyone on it." />
      </div>
    </div>
  );
}

function Keep() {
  return (
    <div className="frame">
      <Head kicker="Coming back" title="The list is still here." />
      <div className="flow">
        <Node icon={List} on label="The list" text="You leave it. That watch closes." />
        <Arrow on />
        <Node icon={FileText} on label="The detail" text="You open one issue." />
        <Arrow on />
        <Node icon={CornerUpLeft} on label="Back" text="The list paints at once." />
      </div>
      <p className="foot"><code>keep</code> holds the list’s rows the whole time you are away.</p>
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
      <h1>The list is already there. The server decides.</h1>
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
  big = false,
}: {
  icon: LucideIcon;
  title: string;
  text: string;
  tone?: "mint" | "rose" | "dim";
  big?: boolean;
}) {
  return (
    <figure className={`mark ${tone}${big ? " big" : ""}`}>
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

function Notes({ items }: { items: { title: string; text: string }[] }) {
  return (
    <ol className="notes">
      {items.map((item, index) => (
        <li key={item.title}>
          <i>{index + 1}</i>
          <div>
            <strong>{item.title}</strong>
            <span>{item.text}</span>
          </div>
        </li>
      ))}
    </ol>
  );
}

function Node({ icon: Icon, on, label, text }: { icon: LucideIcon; on: boolean; label: string; text: string }) {
  return (
    <figure className={on ? "node on" : "node"}>
      <Icon strokeWidth={1.2} />
      <figcaption>
        <strong>{label}</strong>
        <span>{text}</span>
      </figcaption>
    </figure>
  );
}

function Arrow({ on }: { on: boolean }) {
  return (
    <span className={on ? "arrow on" : "arrow"} aria-hidden="true">
      <span className="shaft" />
      <svg viewBox="0 0 16 24">
        <polyline points="2,4 14,12 2,20" />
      </svg>
    </span>
  );
}

type Line = { code: string; focus?: boolean; mark?: number };

function Code({ lines, dense = false }: { lines: Line[]; dense?: boolean }) {
  return (
    <pre className={dense ? "code dense" : "code"}>
      {lines.map((line, index) => {
        const first = line.mark !== undefined && lines[index - 1]?.mark !== line.mark;
        return (
          <span className={line.focus ? "ln focus" : "ln"} key={index}>
            {first ? <i className="pin">{line.mark}</i> : null}
            {line.code === "" ? "\u00a0" : highlight(line.code)}
          </span>
        );
      })}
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
