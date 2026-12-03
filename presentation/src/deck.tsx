import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import {
  CornerUpLeft,
  Database,
  Eye,
  EyeOff,
  FileText,
  HardDrive,
  Hash,
  List,
  Loader,
  Lock,
  Monitor,
  RefreshCw,
  Server,
  Share2,
  Type,
  Users,
  Zap,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

type Slide = {
  steps: number;
  render: (step: number) => ReactNode;
};

const slides: Slide[] = [
  { steps: 1, render: Title },
  { steps: 1, render: Problem },
  { steps: 1, render: TriplesVsDocuments },
  { steps: 1, render: EachSide },
  { steps: 1, render: Model },
  { steps: 1, render: SelectFields },
  { steps: 1, render: Functions },
  { steps: 1, render: Seed },
  { steps: 2, render: LiveUpdates },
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
    <div className="fill">
      <p className="kicker">triple-sdk</p>
      <h1>Apps that feel instant, and stay live.</h1>
      <div className="icon-row three bottom">
        <Mark icon={Monitor} title="Already there" text="Open a screen and the list is on it." />
        <Mark icon={Users} title="Seen together" text="Change it, and the people who care see it." />
        <Mark icon={CornerUpLeft} title="No wait on return" text="Come back, and you do not wait." />
      </div>
    </div>
  );
}

function Problem() {
  return (
    <div className="fill">
      <header>
        <p className="kicker">The feeling to leave behind</p>
        <h2>The app makes you wait, then guess.</h2>
      </header>
      <div className="icon-row four">
        <Mark tone="rose" icon={Loader} title="Spinners" text="Every screen starts empty while a request is in flight." />
        <Mark tone="rose" icon={Users} title="Stale lists" text="You closed an issue. A teammate still sees it open." />
        <Mark tone="rose" icon={RefreshCw} title="Refresh" text="The only way to trust the screen is to reload it." />
        <Mark tone="rose" icon={EyeOff} title="Wrong rows" text="A draft shows up for the whole team, or a private issue leaks." />
      </div>
    </div>
  );
}

function TriplesVsDocuments() {
  return (
    <div className="fill">
      <header>
        <p className="kicker">The unit of a fact</p>
        <h2>A document is one blob. A triple is one field.</h2>
      </header>
      <div className="versus long">
        <div>
          <FileText strokeWidth={1.15} className="versus-icon rose" />
          <h3>Convex, a document</h3>
          <ul>
            <li><strong>One blob.</strong> A patch writes a new version of the whole document.</li>
            <li><strong>Whole reads.</strong> There is no field projection. Subscriptions track documents and index ranges, so a title edit re-runs a query that only used status.</li>
            <li><strong>Per document.</strong> Convex retries the whole mutation. It does not merge offline edits field by field.</li>
            <li><strong>In the function.</strong> Access is code in every function. Hiding a field is manual, and per function.</li>
          </ul>
        </div>
        <div>
          <Database strokeWidth={1.15} className="versus-icon" />
          <h3 className="with-sticker">Triplit, a triple <Sticker kind="triples" /></h3>
          <ul>
            <li><strong>One attribute.</strong> Triplit breaks every entity into attributes, each with its own timestamp.</li>
            <li><strong>Last writer wins.</strong> That win is per attribute, not per row. Sync sends that attribute.</li>
            <li><strong>Same model.</strong> triple-sdk stores the field as its own fact, and adds a read set and a rule for that field.</li>
          </ul>
        </div>
      </div>
      <p className="cost">The cost is more rows, and a screen has to assemble them back into the thing a person reads.</p>
    </div>
  );
}

function EachSide() {
  return (
    <div className="fill">
      <header>
        <p className="kicker">The two neighbors</p>
        <h2 className="wide">Each one already solved the other’s hard part.</h2>
      </header>
      <div className="versus long">
        <div>
          <h3>Triplit has it. Convex does not.</h3>
          <ul>
            <li><strong>The field.</strong> Select names attributes. A Convex subscription tracks the document.</li>
            <li><strong>The device.</strong> Triplit queries a local database, offline. A Convex query runs on the server.</li>
            <li><strong>The rule.</strong> A filter on the collection. Not on one field. Convex writes the check in each function.</li>
            <li><strong>The attribute.</strong> Its own timestamp, last writer wins. Convex retries the whole mutation.</li>
          </ul>
        </div>
        <div>
          <h3>Convex has it. Triplit does not.</h3>
          <ul>
            <li><strong>The function.</strong> The API is a query or a mutation on the server. Triplit’s client queries its database.</li>
            <li><strong>The transaction.</strong> A mutation is serializable. Triplit resolves a conflict per attribute.</li>
            <li><strong>The caller.</strong> <code>ctx.auth</code> is the connection. A Triplit rule can match <code>$token.sub</code>. No function receives that caller.</li>
            <li><strong>The body.</strong> A branch, a check, a write. A Triplit permission is a filter, not that function.</li>
          </ul>
        </div>
      </div>
      <p className="cost">triple-sdk takes the function, the seed, and me from the connection. It takes the field, the select, and the rule.</p>
    </div>
  );
}

function Model() {
  return (
    <div className="fill">
      <header>
        <p className="kicker">On the model</p>
        <h2>The path is the role. The rule names it.</h2>
      </header>
      <pre className="schema">{code(
        <>
          <span className="c-key">const</span> Issue = <span className="c-fn">Schema.from</span>({ "{"}
          {"\n"}  title: <span className="c-fn">Schema.string</span>(),
          {"\n"}  status: <span className="c-fn">Schema.oneOf</span>(<span className="c-str">&quot;draft&quot;</span>, <span className="c-str">&quot;open&quot;</span>, <span className="c-str">&quot;done&quot;</span>),
          {"\n"}  notes: <span className="c-fn">Schema.string</span>(),
          {"\n"}  owner: <span className="c-fn">Schema.ref</span>(User),
          {"\n"}  team: <span className="c-fn">Schema.ref</span>(Team),
          {"\n"}  comments: <span className="c-fn">Schema.many</span>(() =&gt; Comment, <span className="c-str">&quot;issue&quot;</span>),
          {"\n"}{"}"})
          {"\n"}  .<span className="hi"><span className="c-fn">roles</span>({ "{"} owner: <span className="c-str">&quot;owner&quot;</span>, teammate: <span className="c-str">&quot;team.members.user&quot;</span>, admin: <span className="c-str">&quot;$me.isAdmin&quot;</span> {"}"})</span>
          {"\n"}  .<span className="c-fn">rules</span>({ "{"}
          {"\n"}    read: [<span className="c-str">&quot;owner&quot;</span>, <span className="hi">{"{"} role: <span className="c-str">&quot;teammate&quot;</span>, when: {"{"} status: <span className="c-fn">Schema.not</span>(<span className="c-str">&quot;draft&quot;</span>) {"}"} {"}"}</span>, <span className="c-str">&quot;admin&quot;</span>],
          {"\n"}    write: [<span className="c-str">&quot;owner&quot;</span>, <span className="c-str">&quot;admin&quot;</span>],
          {"\n"}    fields: {"{"}
          {"\n"}      <span className="hi">notes: {"{"} read: [<span className="c-str">&quot;owner&quot;</span>, <span className="c-str">&quot;admin&quot;</span>] {"}"}</span>,
          {"\n"}      <span className="hi">status: {"{"} write: [<span className="c-str">&quot;owner&quot;</span>, <span className="c-str">&quot;teammate&quot;</span>, <span className="c-str">&quot;admin&quot;</span>] {"}"}</span>,
          {"\n"}    {"}"},
          {"\n"}  {"}"});
        </>,
      )}</pre>
      <div className="icon-row three bottom compact">
        <Mark icon={Users} title="team.members.user" text="An index lookup to the caller. Not a scan of the team." />
        <Mark icon={EyeOff} title="Not a draft" text="A teammate reads the issue only when status is not draft." />
        <Mark sticker="triples" icon={Lock} title="One field" text="Notes stay with the owner. A teammate can still set status." />
      </div>
    </div>
  );
}

function SelectFields() {
  return (
    <div className="fill">
      <header>
        <p className="kicker">Ask for the fields</p>
        <h2>What you select is what can wake the query.</h2>
      </header>
      <div className="split">
        <pre>{code(
          <>
            db.issues.<span className="c-fn">get</span>(id).<span className="c-fn">select</span>({ "{"}
            {"\n"}  <span className="hi">title: <span className="c-key">true</span></span>, <span className="hi">status: <span className="c-key">true</span></span>,
            {"\n"}  owner: {"{"} <span className="hi">name: <span className="c-key">true</span></span> {"}"},
            {"\n"}  comments: {"{"} <span className="hi">body: <span className="c-key">true</span></span> {"}"},
            {"\n"}{"}"})
          </>,
        )}</pre>
        <div className="legend">
          <Mark icon={List} title="One triple each" text="true reads that field. A nested object follows a ref or a many-relation." />
          <Mark sticker="triples" icon={EyeOff} title="Left out" text="A title write does not re-run a query that never selected title." />
          <Mark icon={Lock} title="Still ruled" text="A field you cannot read comes back undefined, and is not loaded." />
        </div>
      </div>
    </div>
  );
}

function Functions() {
  return (
    <div className="fill">
      <header>
        <Kicker sticker="functions">One function</Kicker>
        <h2>The run records the reads. The wire carries a hash.</h2>
      </header>
      <div className="split">
        <pre>{code(
          <>
            <span className="c-key">export const</span> openForMe = app.<span className="c-fn">query</span>(<span className="c-key">async</span> (db, {"{"} me {"}"}) =&gt;
            {"\n"}  db.issues.<span className="c-fn">where</span>({ "{"} owner: me, status: <span className="c-fn">Query.not</span>(<span className="c-str">&quot;done&quot;</span>) {"}"})
            {"\n"}    .<span className="c-fn">select</span>({ "{"} title: <span className="c-key">true</span>, status: <span className="c-key">true</span> {"}"}));
          </>,
        )}</pre>
        <div className="legend">
          <Mark icon={Eye} title="Those two fields" text="Title and status enter the read set. A notes edit does not wake this list." />
          <Mark icon={Users} title="me" text="The connection, not an argument. The client cannot set who it is." />
          <Mark icon={Hash} title="The hash" text="The source stays on the server. An unknown hash is an error." />
        </div>
      </div>
    </div>
  );
}

function Seed() {
  return (
    <div className="fill">
      <header>
        <Kicker sticker="functions">The seed</Kicker>
        <h2>One now, one nonce. Both sides use them.</h2>
      </header>
      <div className="split">
        <pre>{code(
          <>
            <span className="c-com">{"// the client picks this once"}</span>
            {"\n"}seed = {"{"} <span className="hi">now</span>, <span className="hi">nonce</span> {"}"}
            {"\n"}
            {"\n"}<span className="c-fn">db.now</span>()
            {"\n"}<span className="c-com">{"// seed.now, every call in the run"}</span>
            {"\n"}
            {"\n"}<span className="c-fn">db.id</span>(Comment)
            {"\n"}<span className="c-com">{"// comment_<nonce>_0, then _1"}</span>
          </>,
        )}</pre>
        <ol className="steps">
          <li><div><strong>Leaves the client.</strong><span>With the hash and the arguments. Not with a patch the screen invented.</span></div></li>
          <li><div><strong>Paints here.</strong><span>The function runs on rows already synced. The ids and the time are the seed’s, so the row on screen is the real row.</span></div></li>
          <li><div><strong>Runs there.</strong><span>The server uses that same seed. Same branches, same ids. Its result replaces the paint.</span></div></li>
          <li><div><strong>Comes back.</strong><span>A retry sends the same seed. The server returns the original ack and does not write again.</span></div></li>
        </ol>
      </div>
    </div>
  );
}

function LiveUpdates(step: number) {
  const status = step === 0;
  return (
    <div className="fill">
      <header>
        <Kicker sticker="triples">A change reaches the right screens</Kicker>
        <h2>{status ? "You change a status." : "You change a title."}</h2>
      </header>
      <div className="pair">
        <Mark
          icon={List}
          tone={status ? "mint" : "dim"}
          title="Open count"
          text={status ? "This query read status, so it runs again." : "It did not read title, so it stays put."}
        />
        <div className="hairline" />
        <Mark
          icon={Type}
          tone={status ? "dim" : "mint"}
          title="Issue title"
          text={status ? "A status write does not wake a screen that is watching the title." : "Only a query that read title runs again."}
        />
      </div>
      <p className="step-line">
        {status
          ? "The function recorded status. A status write wakes that count."
          : "It never recorded title. A title write leaves the count alone."}
      </p>
    </div>
  );
}

const mutationSteps = [
  "You close an issue.",
  "The same function runs on rows already here. The list shows it closed.",
  "The server runs it again, with the same seed, and that result is the one that is stored.",
  "Other screens get the update. Yours confirms, or the optimistic close comes off.",
];

function MutationFlow(step: number) {
  return (
    <div className="fill">
      <Kicker sticker="functions">Closing an issue</Kicker>
      <div className="flow">
        <Node icon={Monitor} on={step >= 0} label="Your screen" text={step >= 1 ? "Already closed, from the same function." : "You press close."} />
        <Arrow on={step >= 2} />
        <Node icon={HardDrive} on={step >= 2} label="The server" text="Same seed. One commit. The authority." />
        <Arrow on={step >= 3} />
        <Node icon={Users} on={step >= 3} label="Everyone else" text="One update. Yours confirms, or rolls back." />
      </div>
      <p className="step-line">{mutationSteps[step] ?? ""}</p>
    </div>
  );
}

function Shared() {
  return (
    <div className="fill">
      <header>
        <Kicker sticker="functions">One run</Kicker>
        <h2>Same access, same arguments, one execution.</h2>
      </header>
      <div className="icon-row three">
        <Mark icon={Users} title="The same inputs" text="Two teammates on the same list are not two runs. The key is the role inputs, the team ids or the admin bit." />
        <Mark icon={Server} title="One re-run" text="A write runs it once. Not once per person watching." />
        <Mark icon={Share2} title="One answer" text="That result is encoded once and sent to everyone on it." />
      </div>
    </div>
  );
}

function Keep() {
  return (
    <div className="fill">
      <header>
        <p className="kicker">Coming back</p>
        <h2>The list is still here.</h2>
      </header>
      <div className="flow">
        <Node icon={List} on label="The list" text="You leave it. That watch closes." />
        <Arrow on />
        <Node icon={FileText} on label="The detail" text="You open one issue." />
        <Arrow on />
        <Node icon={CornerUpLeft} on label="Back" text="The list paints at once." />
      </div>
      <div className="held">
        <Database strokeWidth={1.25} />
        <p><code>keep</code> holds the list rows the whole time you are away.</p>
      </div>
    </div>
  );
}

function Benchmarks() {
  const rows = [
    { name: "triple-sdk", ms: 48.4, tone: "mint" },
    { name: "Triplit", ms: 84.98, tone: "blue" },
    { name: "Convex", ms: 153.22, tone: "amber" },
  ];
  const max = 153.22;
  return (
    <div className="fill">
      <header>
        <p className="kicker">Same job, loopback</p>
        <h2>How long until someone else sees a write.</h2>
      </header>
      <div className="bars" aria-label="Median update time">
        {rows.map((row) => (
          <div className="bar-row" key={row.name}>
            <div>{row.name}</div>
            <div className="track">
              <div className={`fillbar ${row.tone}`} style={{ width: `${(row.ms / max) * 100}%` }} />
            </div>
            <div>{row.ms.toFixed(0)} ms</div>
          </div>
        ))}
      </div>
      <div className="figures">
        <figure>
          <Zap strokeWidth={1.25} />
          <div>
            <strong>85 / 98 / 223</strong>
            <span>Slowest 1%, milliseconds. triple-sdk, Triplit, Convex.</span>
          </div>
        </figure>
        <figure>
          <Server strokeWidth={1.25} />
          <div>
            <strong>420 MB</strong>
            <span>Server memory. Triplit 192 MB. Convex 1,319 MB.</span>
          </div>
        </figure>
      </div>
      <p className="note">
        10,000 issues, 200 subscribers, 3 runs, one GitHub-hosted job. triple-sdk waits for a SQLite WAL flush at synchronous=FULL.
        Triplit’s adapter uses synchronous=NORMAL. Convex retries a serializable mutation and does not merge a field.
      </p>
    </div>
  );
}

function Close() {
  return (
    <div className="fill close-slide">
      <p className="kicker">triple-sdk</p>
      <h1>The list is already there. The server decides.</h1>
    </div>
  );
}

function Sticker({ kind }: { kind: "triples" | "functions" }) {
  return <span className={`sticker ${kind}`}>{kind === "triples" ? "Triples" : "Functions"}</span>;
}

function Kicker({ children, sticker }: { children: ReactNode; sticker?: "triples" | "functions" }) {
  return (
    <div className="kicker-row">
      <p className="kicker">{children}</p>
      {sticker ? <Sticker kind={sticker} /> : null}
    </div>
  );
}

function Mark({
  icon: Icon,
  title,
  text,
  tone = "mint",
  sticker,
}: {
  icon: LucideIcon;
  title: string;
  text: string;
  tone?: "mint" | "rose" | "amber" | "blue" | "dim";
  sticker?: "triples" | "functions";
}) {
  return (
    <figure className={`mark ${tone}`}>
      <Icon strokeWidth={1.15} />
      <figcaption>
        {sticker ? <Sticker kind={sticker} /> : null}
        <strong>{title}</strong>
        <span>{text}</span>
      </figcaption>
    </figure>
  );
}

function Node({
  icon: Icon,
  on,
  label,
  text,
}: {
  icon: LucideIcon;
  on: boolean;
  label: string;
  text: string;
}) {
  return (
    <figure className={on ? "node on" : "node"}>
      <Icon strokeWidth={1.15} />
      <figcaption>
        <strong>{label}</strong>
        <span>{text}</span>
      </figcaption>
    </figure>
  );
}

function Arrow({ on, down = false }: { on: boolean; down?: boolean }) {
  return (
    <span className={on ? `arrow on${down ? " down" : ""}` : `arrow${down ? " down" : ""}`} aria-hidden="true">
      <span className="shaft" />
      <svg viewBox="0 0 16 24">
        <polyline points="2,4 14,12 2,20" />
      </svg>
    </span>
  );
}

function code(children: ReactNode) {
  return children;
}
