import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";

type Slide = {
  steps: number;
  render: (step: number) => ReactNode;
};

const slides: Slide[] = [
  { steps: 1, render: Title },
  { steps: 1, render: Problem },
  { steps: 1, render: Feel },
  { steps: 1, render: Model },
  { steps: 1, render: Functions },
  { steps: 5, render: QueryFlow },
  { steps: 2, render: LiveUpdates },
  { steps: 6, render: MutationFlow },
  { steps: 1, render: Keep },
  { steps: 1, render: Shaky },
  { steps: 1, render: WhyFast },
  { steps: 1, render: Benchmarks },
  { steps: 1, render: Recap },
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
    <>
      <p className="kicker">triple-sdk</p>
      <h1>Apps that feel instant, and stay live.</h1>
      <p className="lede">
        Open a screen and the list is already there. Change it, and the people who care see it. Come back, and you do not wait.
      </p>
    </>
  );
}

function Problem() {
  return (
    <>
      <p className="kicker">The feeling to leave behind</p>
      <h2>The app makes you wait, then guess.</h2>
      <div className="grid four">
        <article className="card bad">
          <h3>Spinners</h3>
          <p>Every screen starts empty while a request is in flight.</p>
        </article>
        <article className="card bad">
          <h3>Stale lists</h3>
          <p>You closed an issue. A teammate still sees it open.</p>
        </article>
        <article className="card bad">
          <h3>Refresh</h3>
          <p>The only way to trust the screen is to reload it.</p>
        </article>
        <article className="card bad">
          <h3>Wrong rows</h3>
          <p>A draft shows up for the whole team, or a private issue leaks.</p>
        </article>
      </div>
    </>
  );
}

function Feel() {
  return (
    <>
      <p className="kicker">What people should feel</p>
      <h2>Instant. Live. Correct. Still there.</h2>
      <div className="grid four">
        <article className="card good">
          <h3>Instant</h3>
          <p>The list paints from rows this screen already has.</p>
        </article>
        <article className="card good">
          <h3>Live</h3>
          <p>A change shows up on the other screens that read it.</p>
        </article>
        <article className="card good">
          <h3>Correct</h3>
          <p>You only see rows the rules allow. The server is the authority.</p>
        </article>
        <article className="card good">
          <h3>Resilient</h3>
          <p>A dropped connection does not lose the write you just made.</p>
        </article>
      </div>
    </>
  );
}

function Model() {
  return (
    <>
      <p className="kicker">Safe access, written on the model</p>
      <h2>Who can see a row lives next to the row.</h2>
      <pre>{code(
        <>
          <span className="c-key">export const</span> Issue = Schema.from({"{"}
          {"\n"}  title: Schema.string(), status: Schema.string(),
          {"\n"}  owner: Schema.ref(User), team: Schema.ref(Team),
          {"\n"}{"}"})
          {"\n"}  .<span className="c-fn">query</span>((rules) =&gt; [
          {"\n"}    rules.<span className="c-fn">me</span>(<span className="c-str">&quot;owner&quot;</span>).<span className="c-fn">when</span>(<span className="c-str">&quot;status&quot;</span>, <span className="c-str">&quot;draft&quot;</span>), <span className="c-com">// your drafts</span>
          {"\n"}    rules.<span className="c-fn">via</span>(<span className="c-str">&quot;team&quot;</span>, Member, <span className="c-str">&quot;user&quot;</span>).<span className="c-fn">whenNot</span>(<span className="c-str">&quot;status&quot;</span>, <span className="c-str">&quot;draft&quot;</span>),
          {"\n"}  ])
          {"\n"}  .<span className="c-fn">mutate</span>((rules) =&gt; [rules.<span className="c-fn">me</span>(<span className="c-str">&quot;owner&quot;</span>)]); <span className="c-com">// only the owner writes</span>
        </>,
      )}</pre>
      <p className="note">Rules in one list are combined with or. A teammate can read an issue once it leaves draft, and still cannot change it.</p>
    </>
  );
}

function Functions() {
  return (
    <>
      <p className="kicker">The list is a function</p>
      <h2>You write it once. Both sides run it.</h2>
      <pre>{code(
        <>
          <span className="c-key">export const</span> openForMe = <span className="c-fn">query</span>(<span className="c-key">async</span> (db, {"{"} me {"}"}) =&gt; {"{"}
          {"\n"}  <span className="c-key">const</span> issues = <span className="c-key">await</span> db.find(Issue, {"{"} owner: me {"}"});
          {"\n"}  <span className="c-key">return</span> issues.filter((issue) =&gt; issue.status !== <span className="c-str">&quot;done&quot;</span>);
          {"\n"}{"}"});
        </>,
      )}</pre>
      <p className="lede">The build stamps a hash of that function. The app sends the hash and the arguments. The server runs the function it already has. The source never travels.</p>
    </>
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
    <>
      <p className="kicker">Opening a list</p>
      <div className="flow">
        <Node on={step >= 0} title="You" text="Open the issue list." />
        <Node on={step >= 1} title="This screen" text="Run the function on rows already here." />
        <Node on={step >= 2} title="Server" text={step >= 3 ? "Run it, filter by the rules, record the read set." : "Run it on rows the rules allow."} />
        <Node on={step >= 4} title="Teammates" text="Same access, one run, one encoded answer." />
      </div>
      <p className="step-line">{querySteps[step] ?? ""}</p>
    </>
  );
}

function LiveUpdates(step: number) {
  const status = step === 0;
  return (
    <>
      <p className="kicker">A change reaches the right screens</p>
      <h2>{status ? "You change a status." : "You change a title."}</h2>
      <div className="grid two">
        <article className={status ? "card good" : "card"}>
          <h3>Open count</h3>
          <p>{status ? "This query read status, so it runs again." : "It did not read title, so it stays put."}</p>
        </article>
        <article className="card">
          <h3>Issue title</h3>
          <p>{status ? "This screen is watching the title, and the status write does not wake it." : "Only a query that read title runs again."}</p>
        </article>
      </div>
      <p className="step-line">A write is a few facts. Only queries that read those facts run again. Everyone else keeps the screen they had.</p>
    </>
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
    <>
      <p className="kicker">Closing an issue</p>
      <div className="flow three">
        <Node on={step >= 0} title="Your screen" text={step >= 1 ? "The list already shows it closed." : "You press close."} />
        <Node on={step >= 2} title="Server" text={step >= 4 ? "Ack sent. Affected queries run again." : "Run the mutation. One flush, then fsync."} />
        <Node on={step >= 4} title="Other screens" text={step >= 5 ? "They show the same close. Yours confirms, or rolls back." : "They receive the one encoded update."} />
      </div>
      <p className="step-line">{mutationSteps[step] ?? ""}</p>
    </>
  );
}

function Keep() {
  return (
    <>
      <p className="kicker">Coming back</p>
      <h2>The list is still here.</h2>
      <div className="grid three">
        <article className="card">
          <h3>1. The list</h3>
          <p>You leave it. That screen’s watch closes.</p>
        </article>
        <article className="card">
          <h3>2. The detail</h3>
          <p>You open one issue. The list rows stay on the client.</p>
        </article>
        <article className="card good">
          <h3>3. Back</h3>
          <p>The list paints at once. <code>keep</code> never let go of it.</p>
        </article>
      </div>
      <pre>{code(
        <>
          <span className="c-key">const</span> client = <span className="c-key">new</span> TripleClient({"{"}
          {"\n"}  schema, transport,
          {"\n"}  sync: [<span className="c-fn">keep</span>(openForMe, {"{"} me {"}"})],
          {"\n"}{"}"});
        </>,
      )}</pre>
    </>
  );
}

function Shaky() {
  return (
    <>
      <p className="kicker">The connection drops</p>
      <h2>The write you made is still on screen.</h2>
      <div className="grid three">
        <article className="card warn">
          <h3>It retries</h3>
          <p>The client waits, with jitter, from a fraction of a second up to 30 seconds, and connects again.</p>
        </article>
        <article className="card info">
          <h3>It resumes</h3>
          <p>It sends the cursor it already has, so the server continues that watch instead of counting a second one.</p>
        </article>
        <article className="card good">
          <h3>It replays</h3>
          <p>A mutation still waiting is sent again with the same seed. The server returns the original result.</p>
        </article>
      </div>
    </>
  );
}

function WhyFast() {
  return (
    <>
      <p className="kicker">Why that feels fast</p>
      <ul className="bullets">
        <li>Rows already on the device paint before the server answers, so a familiar screen has no spinner.</li>
        <li>A write wakes only queries that read it, so a title edit does not redraw a status count.</li>
        <li>People with the same access share one run, so a team does not pay once per person.</li>
        <li>That result is encoded once, so everyone receives the same update together.</li>
        <li><code>keep</code> holds the list while you are on a detail, so coming back is instant.</li>
        <li>Writes that arrive together share one disk flush, so a burst of edits can keep up.</li>
      </ul>
    </>
  );
}

function Benchmarks() {
  const rows = [
    { name: "triple-sdk", ms: 42.73, tone: "" },
    { name: "Convex", ms: 134.15, tone: "slow" },
    { name: "Triplit", ms: 67.82, tone: "other" },
  ];
  const max = 134.15;
  return (
    <>
      <p className="kicker">Two neighbors</p>
      <h2>How long until someone else sees a write.</h2>
      <div className="bars" aria-label="Typical update time">
        {rows.map((row) => (
          <div className="bar-row" key={row.name}>
            <div>{row.name}</div>
            <div className="track">
              <div className={`fill ${row.tone}`} style={{ width: `${(row.ms / max) * 100}%` }} />
            </div>
            <div>{row.ms.toFixed(2)} ms</div>
          </div>
        ))}
      </div>
      <div className="stats">
        <article className="card">
          <h3>Burst, kept up</h3>
          <p>Four people writing every 50 ms, without waiting.</p>
          <p><strong>triple-sdk 808 / 808</strong> · Triplit 807 / 807 · Convex 629 / 807</p>
        </article>
        <article className="card">
          <h3>Server memory</h3>
          <p>Triplit 183 MB · triple-sdk 327 MB · Convex 1,517 MB</p>
          <p>Triplit uses less memory. The speed above is update time and keeping up, not memory.</p>
        </article>
      </div>
      <p className="note">
        Convex is the use case, an app backend with server functions. Triplit is the approach, a triple store.
        Triplit’s adapter uses synchronous=NORMAL and fsyncs at checkpoint. Its writer returns on the device, and is not waiting for the server.
        The slowest 1% was 80 ms, 466 ms, and 86 ms. With about 15 ms of delay each way, the typical times were 78 ms, 152 ms, and 84 ms.
      </p>
    </>
  );
}

function Recap() {
  return (
    <>
      <p className="kicker">Take it with you</p>
      <h2>Instant when you know the rows. Live for the people who share them. The server decides.</h2>
      <ul className="bullets">
        <li>The list paints from what is already here, and <code>keep</code> holds it while you step away.</li>
        <li>A write moves only the screens that read those facts.</li>
        <li>Rules on the model hide the rows you should not see, and the server’s answer replaces yours.</li>
        <li>A dropped connection retries, resumes, and sends a waiting write once.</li>
      </ul>
      <p className="note">One workspace is one writer: a SQLite file, or one Durable Object. The longer pages are in docs/.</p>
    </>
  );
}

function Node({ on, title, text }: { on: boolean; title: string; text: string }) {
  return (
    <article className={on ? "node on" : "node"}>
      <h3>{title}</h3>
      <p>{text}</p>
    </article>
  );
}

function code(children: ReactNode) {
  return children;
}
