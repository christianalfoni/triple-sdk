import { Fragment, useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import {
  CornerUpLeft,
  Database,
  EyeOff,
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
  { steps: 1, triples: true, render: Rules },
  { steps: 1, triples: true, render: SelectFields },
  { steps: 1, render: Functions },
  { steps: 1, render: Seed },
  { steps: 2, triples: true, render: LiveUpdates },
  { steps: 4, render: MutationFlow },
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
        <h1>Apps that feel instant, and stay live.</h1>
      </div>
      <div className="marks three">
        <Mark icon={Monitor} title="Already there" text="Open a screen and the list is on it." />
        <Mark icon={Users} title="Seen together" text="Change it, and the people who care see it." />
        <Mark icon={CornerUpLeft} title="No wait on return" text="Come back, and you do not wait." />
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

const triples: [string, string, string][] = [
  ["title", "\"Fix login\"", "t12"],
  ["status", "\"open\"", "t15"],
  ["notes", "\"Repro on Safari\"", "t9"],
  ["owner", "user_3", "t4"],
  ["team", "team_1", "t4"],
];

function TriplesVsDocuments() {
  return (
    <div className="frame">
      <Head kicker="The unit of a fact" title="One document per issue, or one fact per field." />
      <div className="compare">
        <section>
          <h3><FileText strokeWidth={1.4} className="rose" /> Convex</h3>
          <span className="stack-label">issues table · one document per issue</span>
          <div className="stack">
            <div className="stack-ghost two" />
            <div className="stack-ghost one" />
            <Code
              lines={[
                { code: "{" },
                { code: "  _id: \"issue_17\"," },
                { code: "  title: \"Fix login\"," },
                { code: "  status: \"open\"," },
                { code: "  notes: \"Repro on Safari\"," },
                { code: "  owner: \"user_3\", team: \"team_1\"," },
                { code: "}" },
              ]}
            />
          </div>
          <ul className="facts">
            <li>Each issue is one JSON document with an <code>_id</code>, in a table.</li>
            <li>A patch stores a new version of that document.</li>
            <li>A subscription tracks the documents and index ranges its query read.</li>
          </ul>
        </section>
        <section>
          <h3><Database strokeWidth={1.4} /> Triplit</h3>
          <span className="stack-label">issue_17 · one fact per attribute</span>
          <div className="triples">
            {triples.map(([attribute, value, time]) => (
              <div className="triple" key={attribute}>
                <span className="t-attr">{attribute}</span>
                <span className="t-val">{value}</span>
                <span className="t-time">{time}</span>
              </div>
            ))}
          </div>
          <ul className="facts">
            <li>Each attribute of the issue is stored with its own timestamp.</li>
            <li>Different attributes never conflict. On the same one, the last writer wins.</li>
            <li>Sync sends the attribute-level changes.</li>
          </ul>
        </section>
      </div>
      <p className="foot">The cost of triples: more rows, and the screen assembles them back into an issue.</p>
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
          <Row icon={FileCode} title="Functions are the API" text="Queries and mutations are TypeScript functions on the server." />
          <Row icon={ShieldCheck} title="Serializable transactions" text="A mutation behaves as if it ran alone." />
          <Row icon={Radio} title="Reactive queries" text="A write that overlaps a query’s read set re-runs it." />
          <Row icon={UserCheck} title="Identity in the function" text="ctx.auth.getUserIdentity() comes from the token." />
        </section>
        <section>
          <h3>Triplit</h3>
          <Row icon={HardDrive} title="A database on the client" text="Queries run on a local cache, and work offline by default." />
          <Row icon={GitMerge} title="Merge per attribute" text="Each attribute has its own timestamp." />
          <Row icon={ListChecks} title="Select attributes" text="A query returns the attributes it names." />
          <Row icon={Lock} title="Permissions on the schema" text="Roles from the token, a filter per collection." />
        </section>
      </div>
      <div className="band">
        <strong>triple-sdk</strong>
        <span>Functions are the API, and run on the client too.</span>
        <span><code>me</code> comes from the connection.</span>
        <span>One fact per field, selected and merged per field.</span>
        <span>Roles and field rules on the schema.</span>
      </div>
    </div>
  );
}

function Rules() {
  return (
    <div className="frame">
      <Head kicker="On the model" title="A role is a path. A rule names it." />
      <div className="code-split">
        <Code
          lines={[
            { code: "const Issue = Schema.from({" },
            { code: "  title: Schema.string()," },
            { code: "  status: Schema.oneOf(\"draft\", \"open\", \"done\")," },
            { code: "  notes: Schema.string()," },
            { code: "  owner: Schema.ref(User), team: Schema.ref(Team)," },
            { code: "})" },
            { code: "  .roles({ owner: \"owner\", teammate: \"team.members.user\" })", focus: true, mark: 1 },
            { code: "  .rules({" },
            { code: "    read: [\"owner\",", focus: true, mark: 2 },
            { code: "      { role: \"teammate\", when: { status: Schema.not(\"draft\") } }],", focus: true, mark: 2 },
            { code: "    write: [\"owner\"]," },
            { code: "    fields: {" },
            { code: "      notes: { read: [\"owner\"] },", focus: true, mark: 3 },
            { code: "      status: { write: [\"owner\", \"teammate\"] },", focus: true, mark: 3 },
            { code: "    }," },
            { code: "  });" },
          ]}
        />
        <Notes
          items={[
            { title: "A path to you", text: "team.members.user is an index lookup to the caller, not a scan." },
            { title: "A condition", text: "A teammate reads the issue once it is no longer a draft." },
            { title: "One field", text: "Notes stay with the owner. A teammate may set status, not title." },
          ]}
        />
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
          large
          lines={[
            { code: "db.issues.get(id).select({" },
            { code: "  title: true, status: true,", focus: true, mark: 1 },
            { code: "  owner: { name: true },", focus: true, mark: 2 },
            { code: "  comments: { body: true },", focus: true, mark: 2 },
            { code: "})" },
          ]}
        />
        <Notes
          items={[
            { title: "One triple each", text: "true reads that field, and only that field enters the read set." },
            { title: "Follow a relation", text: "A nested object follows a ref, or a many-relation back to this issue." },
            { title: "Still ruled", text: "A field you may not read is undefined, and is never loaded." },
          ]}
        />
      </div>
    </div>
  );
}

function Functions() {
  return (
    <div className="frame">
      <Head kicker="One function" title="Write it once. The client and the server both run it." />
      <div className="code-split">
        <Code
          large
          lines={[
            { code: "export const openForMe = app.query(", focus: true, mark: 1 },
            { code: "  async (db, { me }) =>", focus: true, mark: 2 },
            { code: "    db.issues" },
            { code: "      .where({ owner: me, status: Query.not(\"done\") })" },
            { code: "      .select({ title: true, status: true })," },
            { code: ");" },
          ]}
        />
        <Notes
          items={[
            { title: "A tracked run", text: "Every read is recorded, so the server knows which writes affect it." },
            { title: "me", text: "The signed-in connection. Not an argument the client can set." },
            { title: "A hash on the wire", text: "The call carries a hash and the arguments, never the source." },
          ]}
        />
      </div>
    </div>
  );
}

function Seed() {
  return (
    <div className="frame">
      <Head kicker="The seed" title="One time and one nonce, picked once, used on both sides." />
      <div className="code-split">
        <Code
          large
          lines={[
            { code: "// picked by client.mutate, sent with the hash" },
            { code: "seed = {" },
            { code: "  now: 1733250000000," },
            { code: "  nonce: \"9f2c41ab\"," },
            { code: "}" },
            { code: "" },
            { code: "// inside the mutation, on both sides" },
            { code: "db.now()        // 1733250000000" },
            { code: "db.id(Comment)  // \"comment_9f2c41ab_0\"" },
          ]}
        />
        <Notes
          items={[
            { title: "Where it comes from", text: "The client picks it per call, and sends it with the hash and the arguments." },
            { title: "Why the paint is instant", text: "The function runs on rows already here, with that seed. Its ids and times are the ones the server will write." },
            { title: "When the server answers", text: "Its triples replace the paint in one step. A denial takes it back off." },
            { title: "After a drop", text: "The same seed is sent again. The server returns the original ack." },
          ]}
          plain
        />
      </div>
    </div>
  );
}

function LiveUpdates(step: number) {
  const status = step === 0;
  return (
    <div className="frame">
      <Head kicker="A change reaches the right screens" title={status ? "You change a status." : "You change a title."} />
      <div className="pair">
        <Mark
          big
          icon={List}
          tone={status ? "mint" : "dim"}
          title="Open count"
          text={status ? "It read status, so it runs again." : "It never read title, so it stays put."}
        />
        <div className="hairline" />
        <Mark
          big
          icon={Type}
          tone={status ? "dim" : "mint"}
          title="Issue title"
          text={status ? "It never read status, so it stays put." : "It read title, so it runs again."}
        />
      </div>
      <p className="foot">The read set is fields, not documents.</p>
    </div>
  );
}

const mutationSteps = [
  "You close an issue.",
  "The same function runs on rows already here. The list shows it closed.",
  "The server runs it with the same seed. That run is the one that is stored.",
  "Other screens get one update. Yours confirms, or the close comes back off.",
];

function MutationFlow(step: number) {
  return (
    <div className="frame">
      <Head kicker="Closing an issue" title={mutationSteps[step] ?? ""} />
      <div className="flow">
        <Node icon={Monitor} on={step >= 0} label="Your screen" text={step >= 1 ? "Closed, from the same function." : "You press close."} />
        <Arrow on={step >= 2} />
        <Node icon={HardDrive} on={step >= 2} label="The server" text="Same seed. One commit, the authority." />
        <Arrow on={step >= 3} />
        <Node icon={Users} on={step >= 3} label="Everyone else" text="One update. Yours confirms, or rolls back." />
      </div>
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
        One GitHub Actions job, run 47171093685. 10,000 issues, 200 subscribers, 3 runs. triple-sdk waits for a WAL fsync on every commit
        (synchronous=FULL). Triplit’s server adapter uses synchronous=NORMAL. Convex self-hosted keeps SQLite’s defaults.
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

function Notes({ items, plain = false }: { items: { title: string; text: string }[]; plain?: boolean }) {
  return (
    <ol className={plain ? "notes plain" : "notes"}>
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

function Code({ lines, large = false }: { lines: Line[]; large?: boolean }) {
  const focused = lines.some((line) => line.focus);
  return (
    <pre className={large ? "code large" : "code"}>
      {lines.map((line, index) => {
        const state = line.focus ? " focus" : focused ? " dim" : "";
        const first = line.mark !== undefined && lines[index - 1]?.mark !== line.mark;
        return (
          <span className={`ln${state}`} key={index}>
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
