import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import {
  Columns2,
  CornerUpLeft,
  Database,
  Eye,
  EyeOff,
  FileCode,
  FileText,
  HardDrive,
  Hash,
  List,
  Loader,
  Lock,
  Monitor,
  PenLine,
  Radio,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Send,
  Server,
  Share2,
  Type,
  User,
  Users,
  WifiOff,
  Zap,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

type Slide = {
  steps: number;
  render: (step: number) => ReactNode;
};

const slides: Slide[] = [
  { steps: 1, render: Title },
  { steps: 1, render: TriplesVsDocuments },
  { steps: 1, render: Problem },
  { steps: 1, render: Feel },
  { steps: 1, render: Model },
  { steps: 1, render: SelectFields },
  { steps: 1, render: Functions },
  { steps: 1, render: BestOfBoth },
  { steps: 1, render: WhyReads },
  { steps: 1, render: WhyOptimistic },
  { steps: 1, render: WhyShared },
  { steps: 1, render: WhySecure },
  { steps: 1, render: WhyRetry },
  { steps: 5, render: QueryFlow },
  { steps: 2, render: LiveUpdates },
  { steps: 6, render: MutationFlow },
  { steps: 1, render: Keep },
  { steps: 1, render: Shaky },
  { steps: 1, render: WhyFast },
  { steps: 1, render: Benchmarks },
  { steps: 1, render: Recap },
  { steps: 1, render: Sources },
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
      <Kicker source="both">triple-sdk</Kicker>
      <h1>Apps that feel instant, and stay live.</h1>
      <div className="icon-row three bottom">
        <Mark icon={Monitor} title="Already there" text="Open a screen and the list is on it." />
        <Mark icon={Users} title="Seen together" text="Change it, and the people who care see it." />
        <Mark icon={CornerUpLeft} title="No wait on return" text="Come back, and you do not wait." />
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
          <h3>Triplit, a triple</h3>
          <ul>
            <li><strong>One attribute.</strong> Triplit breaks every entity into attributes, each with its own timestamp.</li>
            <li><strong>Last writer wins.</strong> That win is per attribute, not per row.</li>
            <li><strong>Same model.</strong> triple-sdk does the same, and adds field-level read sets and rules.</li>
          </ul>
        </div>
      </div>
      <p className="cost">The cost is more rows, and a screen has to assemble them back into the thing a person reads.</p>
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

function Feel() {
  return (
    <div className="fill">
      <header>
        <Kicker source="both">What people should feel</Kicker>
        <h2>Instant. Live. Correct. Still there.</h2>
      </header>
      <div className="icon-row four">
        <Mark source="functions" icon={Zap} title="Instant" text="The same function runs on rows this screen already has." />
        <Mark source="both" icon={Radio} title="Live" text="A write wakes the function that read that fact." />
        <Mark source="triples" icon={Lock} title="Correct" text="A field rule can hide one field. The server is the authority." />
        <Mark source="functions" icon={WifiOff} title="Resilient" text="A dropped connection retries the same call." />
      </div>
    </div>
  );
}

function Model() {
  return (
    <div className="fill">
      <header>
        <Kicker source="triples">Safe access, written on the model</Kicker>
        <h2>A role is a path. The rules name it.</h2>
      </header>
      <div className="split">
        <pre>{code(
          <>
            .<span className="c-fn">roles</span>({ "{"} owner: <span className="c-str">&quot;owner&quot;</span>, teammate: <span className="c-str">&quot;team.members.user&quot;</span> {"}"})
            {"\n"}.<span className="c-fn">rules</span>({ "{"}
            {"\n"}  read: [<span className="c-str">&quot;owner&quot;</span>, {"{"} role: <span className="c-str">&quot;teammate&quot;</span>, when: {"{"} status: <span className="c-fn">Schema.not</span>(<span className="c-str">&quot;draft&quot;</span>) {"}"} {"}"}],
            {"\n"}  write: [<span className="c-str">&quot;owner&quot;</span>],
            {"\n"}  fields: {"{"} notes: {"{"} read: [<span className="c-str">&quot;owner&quot;</span>] {"}"} {"}"},
            {"\n"}{"}"})
          </>,
        )}</pre>
        <div className="legend">
          <Mark icon={Lock} title="Your drafts" text="A draft is visible only to its owner." />
          <Mark icon={Users} title="Your team" text="team.members.user is an index lookup, not a scan." />
          <Mark icon={PenLine} title="One field" text="Notes stay with the owner. A teammate can still read the title." />
        </div>
      </div>
    </div>
  );
}

function SelectFields() {
  return (
    <div className="fill">
      <header>
        <Kicker source="triples">Ask for the fields</Kicker>
        <h2>What you select is what can wake the query.</h2>
      </header>
      <div className="split">
        <pre>{code(
          <>
            db.issues.<span className="c-fn">get</span>(id).<span className="c-fn">select</span>({ "{"}
            {"\n"}  title: <span className="c-key">true</span>, status: <span className="c-key">true</span>,
            {"\n"}  owner: {"{"} name: <span className="c-key">true</span> {"}"},
            {"\n"}  comments: {"{"} body: <span className="c-key">true</span> {"}"},
            {"\n"}{"}"})
          </>,
        )}</pre>
        <div className="legend">
          <Mark icon={List} title="One triple each" text="true reads that field. A nested object follows a ref or a many-relation." />
          <Mark icon={EyeOff} title="Left out" text="A title write does not re-run a query that never selected title." />
          <Mark icon={Lock} title="Still ruled" text="A field you cannot read comes back undefined, and is not loaded." />
        </div>
      </div>
    </div>
  );
}

function BestOfBoth() {
  return (
    <div className="fill">
      <header>
        <Kicker source="both">Two neighbors</Kicker>
        <h2>The use case from one. The approach from the other.</h2>
      </header>
      <div className="icon-row three">
        <Mark source="functions" icon={FileCode} title="From Convex" text="Functions in a tracking context. Identity from the connection. Named calls. Deterministic writes." />
        <Mark source="triples" icon={Database} title="From Triplit" text="A typed schema, relations, Select and Include, and the index doing the work." />
        <Mark source="both" icon={Columns2} title="Neither has" text="Typed role paths and per-field rules, one shared run, and a select that narrows the read set." />
      </div>
    </div>
  );
}

function Functions() {
  return (
    <div className="fill">
      <header>
        <Kicker source="functions">The list is a function</Kicker>
        <h2>You write it once. Both sides run it.</h2>
      </header>
      <div className="split">
        <pre>{code(
          <>
            <span className="c-key">export const</span> openForMe = app.<span className="c-fn">query</span>(<span className="c-key">async</span> (db, {"{"} me {"}"}) =&gt;
            {"\n"}  db.issues.<span className="c-fn">where</span>({ "{"} owner: me, status: <span className="c-fn">Query.not</span>(<span className="c-str">&quot;done&quot;</span>) {"}"})
            {"\n"}    .<span className="c-fn">select</span>({ "{"} title: <span className="c-key">true</span>, status: <span className="c-key">true</span> {"}"}));
          </>,
        )}</pre>
        <div className="flow tall">
          <Node source="functions" icon={FileCode} on label="The function" text="Written in the app." />
          <Arrow on down />
          <Node source="functions" icon={Hash} on label="A hash" text="The build stamps it. The source stays home." />
          <Arrow on down />
          <Node source="functions" icon={Server} on label="The server" text="Runs the function it already has." />
        </div>
      </div>
    </div>
  );
}

function WhyReads() {
  return (
    <div className="fill">
      <header>
        <Kicker source="both">Why a function</Kicker>
        <h2>It records exactly what it reads.</h2>
      </header>
      <div className="flow">
        <Node source="functions" icon={Eye} on label="The run" text="Every read happens inside a tracking context." />
        <Arrow on />
        <Node source="triples" icon={List} on label="The facts" text="Status, not the whole row, if that is all you touched." />
        <Arrow on />
        <Node source="triples" icon={Type} on label="A title write" text="Does not re-run a count that never read the title." />
      </div>
      <p className="step-line">Live updates, without waking every screen that happens to be open.</p>
    </div>
  );
}

function WhyOptimistic() {
  return (
    <div className="fill">
      <header>
        <Kicker source="functions">Why a function</Kicker>
        <h2>The same function paints first, then the server decides.</h2>
      </header>
      <div className="flow">
        <Node source="functions" icon={Monitor} on label="Your screen" text="Runs it on rows already here. The list updates immediately." />
        <Arrow on />
        <Node source="functions" icon={Server} on label="The server" text="Runs it again. That result is the authority." />
        <Arrow on />
        <Node source="functions" icon={RotateCcw} on label="Confirm or roll back" text="If the server says no, the optimistic change comes off the screen." />
      </div>
      <p className="step-line">Instant UI, and you are not stuck with a guess.</p>
    </div>
  );
}

function WhyShared() {
  return (
    <div className="fill">
      <header>
        <Kicker source="functions">Why a function</Kicker>
        <h2>People with the same inputs share one run.</h2>
      </header>
      <div className="icon-row three">
        <Mark icon={Users} title="Same access, same arguments" text="Two teammates watching the same list are not two executions." />
        <Mark icon={Server} title="One run" text="A write re-runs it once, not once per person." />
        <Mark icon={Share2} title="One answer" text="That result is encoded once and sent to everyone on it." />
      </div>
    </div>
  );
}

function WhySecure() {
  return (
    <div className="fill">
      <header>
        <Kicker source="functions">Why a function</Kicker>
        <h2>The client never gets the database.</h2>
      </header>
      <div className="icon-row three">
        <Mark icon={Hash} title="A name, not a query" text="The app calls a function by the hash the build stamped. The source stays on the server." />
        <Mark icon={ShieldCheck} title="Only what was registered" text="An unknown hash is an error. There is no raw read or write from the client." />
        <Mark icon={Lock} title="me is the connection" text="Who you are is not an argument you can set. The server takes it from the sign-in." />
      </div>
    </div>
  );
}

function WhyRetry() {
  return (
    <div className="fill">
      <header>
        <Kicker source="functions">Why a function</Kicker>
        <h2>A retry after a drop is the same write.</h2>
      </header>
      <div className="flow">
        <Node source="functions" icon={WifiOff} on label="The connection drops" text="The close is still on your screen." />
        <Arrow on />
        <Node source="functions" icon={RefreshCw} on label="The same call" text="db.now and db.id come from a seed chosen once." />
        <Arrow on />
        <Node source="functions" icon={Server} on label="The original result" text="The server returns the ack it already made. It does not apply the mutation twice." />
      </div>
      <p className="step-line">Mutations are deterministic, so a shaky network does not duplicate the write.</p>
    </div>
  );
}

const querySteps = [
  "You open the issue list.",
  "If those rows are already here, the list paints before the server answers.",
  "The server runs the same function, and hides rows the rules deny.",
  "It records the facts that function read.",
  "People with the same access share that one run. The answer is encoded once.",
];

function QueryFlow(step: number) {
  return (
    <div className="fill">
      <Kicker source="both">Opening a list</Kicker>
      <div className="flow">
        <Node source="functions" icon={User} on={step >= 0} label="You" text="Open the issue list." />
        <Arrow on={step >= 1} />
        <Node source="functions" icon={Monitor} on={step >= 1} label="This screen" text="Run it on rows already here." />
        <Arrow on={step >= 2} />
        <Node source="both" icon={Server} on={step >= 2} label="Server" text={step >= 3 ? "Field rules hide facts. The run records each read." : "Run it on rows the rules allow."} />
        <Arrow on={step >= 4} />
        <Node source="functions" icon={Users} on={step >= 4} label="Teammates" text="Same access. One run. One answer." />
      </div>
      <p className="step-line">{querySteps[step] ?? ""}</p>
    </div>
  );
}

function LiveUpdates(step: number) {
  const status = step === 0;
  return (
    <div className="fill">
      <header>
        <Kicker source="triples">A change reaches the right screens</Kicker>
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
          ? "A status write wakes the count, and leaves a title watch alone."
          : "A title write wakes the title, and leaves the count alone."}
      </p>
    </div>
  );
}

const mutationSteps = [
  "You close an issue.",
  "Your list updates immediately, before the server answers.",
  "The server runs the mutation. Writes that arrived together share one commit, and that commit waits for the disk.",
  "Your call is acknowledged, with its own version.",
  "Queries that read those facts run again. Subscribers get one encoded update.",
  "The screen confirms. If the server says no, the change rolls back.",
];

function MutationFlow(step: number) {
  return (
    <div className="fill">
      <Kicker source="functions">Closing an issue</Kicker>
      <div className="flow">
        <Node source="functions" icon={Monitor} on={step >= 0} label="Your screen" text={step >= 1 ? "The list already shows it closed." : "You press close."} />
        <Arrow on={step >= 2} />
        <Node source="functions" icon={HardDrive} on={step >= 2} label="Server" text={step >= 4 ? "Ack sent. Affected queries run again." : "One flush, then the disk."} />
        <Arrow on={step >= 4} />
        <Node source="functions" icon={Users} on={step >= 4} label="Other screens" text={step >= 5 ? "They show the same close. Yours confirms, or rolls back." : "One encoded update."} />
      </div>
      <p className="step-line">{mutationSteps[step] ?? ""}</p>
    </div>
  );
}

function Keep() {
  return (
    <div className="fill">
      <header>
        <Kicker source="functions">Coming back</Kicker>
        <h2>The list is still here.</h2>
      </header>
      <div className="flow">
        <Node source="functions" icon={List} on label="The list" text="You leave it. That watch closes." />
        <Arrow on />
        <Node source="functions" icon={FileText} on label="The detail" text="You open one issue." />
        <Arrow on />
        <Node source="functions" icon={CornerUpLeft} on label="Back" text="The list paints at once." />
      </div>
      <div className="held">
        <Database strokeWidth={1.25} />
        <p><code>keep</code> holds the list rows the whole time you are away.</p>
      </div>
    </div>
  );
}

function Shaky() {
  return (
    <div className="fill">
      <header>
        <Kicker source="functions">The connection drops</Kicker>
        <h2>The write you made is still on screen.</h2>
      </header>
      <div className="drop">
        <WifiOff className="drop-core" strokeWidth={1.15} />
        <div className="spine" />
        <div className="drop-list">
          <div className="drop-row">
            <Arrow on />
            <Mark source="functions" icon={RefreshCw} title="It retries" text="It waits, with jitter, from a fraction of a second up to 30 seconds, and connects again." />
          </div>
          <div className="drop-row">
            <Arrow on />
            <Mark source="functions" icon={RotateCcw} title="It resumes" text="It sends the cursor it already has, so the server continues that watch." />
          </div>
          <div className="drop-row">
            <Arrow on />
            <Mark source="functions" icon={Send} title="It replays" text="The same seed is sent again. The server returns the original result." />
          </div>
        </div>
      </div>
    </div>
  );
}

function WhyFast() {
  return (
    <div className="fill">
      <Kicker source="both">Why that feels fast</Kicker>
      <ul className="rows">
        <li><Tag source="functions" /><span>Rows already on the device paint before the server answers, so a familiar screen has no spinner.</span></li>
        <li><Tag source="triples" /><span>A title edit does not redraw a status count, because that query never read the title.</span></li>
        <li><Tag source="functions" /><span>People with the same access share one run, so a team does not pay once per person.</span></li>
        <li><Tag source="functions" /><span>That result is encoded once, so everyone receives the same update together.</span></li>
        <li><Tag source="functions" /><span><code>keep</code> holds the list while you are on a detail, so coming back is instant.</span></li>
        <li><Tag source="triples" /><span>A sync sends the changed facts. Writes that arrive together still share one disk flush.</span></li>
      </ul>
    </div>
  );
}

function Benchmarks() {
  const rows = [
    { name: "triple-sdk", ms: 42.73, tone: "mint" },
    { name: "Triplit", ms: 67.82, tone: "blue" },
    { name: "Convex", ms: 134.15, tone: "amber" },
  ];
  const max = 134.15;
  return (
    <div className="fill">
      <header>
        <Kicker source="both">Two neighbors</Kicker>
        <h2>How long until someone else sees a write.</h2>
      </header>
      <div className="bars" aria-label="Typical update time">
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
            <strong>808 / 808</strong>
            <span>Burst writes kept up. Triplit 807 / 807. Convex 629 / 807.</span>
          </div>
        </figure>
        <figure>
          <Server strokeWidth={1.25} />
          <div>
            <strong>327 MB</strong>
            <span>Server memory. Triplit 183 MB. Convex 1,517 MB. Triplit is lighter.</span>
          </div>
        </figure>
      </div>
      <p className="note">
        Convex is the use case, an app backend. Triplit is the approach, a triple store.
        Triplit’s adapter uses synchronous=NORMAL and fsyncs at checkpoint. Its writer returns on the device, and is not waiting for the server.
        Slowest 1%: triple-sdk 80 ms, Triplit 86 ms, Convex 466 ms. With about 15 ms of delay each way: 78 ms, 84 ms, and 152 ms.
      </p>
    </div>
  );
}

function Recap() {
  return (
    <div className="fill">
      <header>
        <Kicker source="both">Take it with you</Kicker>
        <h2>Instant when you know the rows. Live for the people who share them. The server decides.</h2>
      </header>
      <div className="icon-row four">
        <Mark source="functions" icon={Monitor} title="Already here" text="The list paints from what is on the device, and keep holds it while you step away." />
        <Mark source="triples" icon={List} title="Only what changed" text="A write moves the screens that read those facts." />
        <Mark source="both" icon={Lock} title="The server decides" text="Field rules hide facts, and the server’s answer replaces yours." />
        <Mark source="functions" icon={WifiOff} title="Still yours" text="A dropped connection retries, resumes, and sends a waiting write once." />
      </div>
    </div>
  );
}

function Sources() {
  return (
    <div className="fill">
      <header>
        <p className="kicker">Where it comes from</p>
        <h2>Two reasons the screen stays honest.</h2>
      </header>
      <div className="versus">
        <div>
          <Tag source="triples" />
          <h3>The facts are small</h3>
          <ul>
            <li>Select reads one field at a time.</li>
            <li>A title edit leaves a status query alone.</li>
            <li>A rule can hide one field.</li>
            <li>Last write wins on that field.</li>
            <li>Sync carries the changed facts.</li>
          </ul>
        </div>
        <div>
          <Tag source="functions" />
          <h3>The call is a function</h3>
          <ul>
            <li>The run records what it read.</li>
            <li>The same function paints on the client first.</li>
            <li>Same inputs share one execution.</li>
            <li>The client calls a hash. Me comes from the connection.</li>
            <li>A retry is the same write.</li>
          </ul>
        </div>
      </div>
      <p className="cost">Some of it needs both. The function records the read. The triple is what that read is.</p>
    </div>
  );
}

type Source = "triples" | "functions" | "both";

function Tag({ source }: { source: Source }) {
  const label = source === "triples" ? "Triples" : source === "functions" ? "Functions" : "Both";
  return <span className={`tag ${source}`}>{label}</span>;
}

function Kicker({ children, source }: { children: ReactNode; source?: Source }) {
  return (
    <div className="kicker-row">
      <p className="kicker">{children}</p>
      {source ? <Tag source={source} /> : null}
    </div>
  );
}

function Mark({
  icon: Icon,
  title,
  text,
  tone = "mint",
  source,
}: {
  icon: LucideIcon;
  title: string;
  text: string;
  tone?: "mint" | "rose" | "amber" | "blue" | "dim";
  source?: Source;
}) {
  return (
    <figure className={`mark ${tone}`}>
      <Icon strokeWidth={1.15} />
      <figcaption>
        {source ? <Tag source={source} /> : null}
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
  source,
}: {
  icon: LucideIcon;
  on: boolean;
  label: string;
  text: string;
  source?: Source;
}) {
  return (
    <figure className={on ? "node on" : "node"}>
      <Icon strokeWidth={1.15} />
      <figcaption>
        {source ? <Tag source={source} /> : null}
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
