#!/bin/sh
# Find how much activity one server sustains: the same people, writing more
# often each run, until the checks fail. Each argument is the mean seconds
# between one person's writes; every other setting (SIM_CLIENTS, SIM_TEAMS,
# SIM_ACTIVITY, SIM_FN_WORKERS, ...) is taken from the environment as for
# run.sh. Results: sim/results/sweep.md, and each run's report beside it.
#
#   SIM_ACTIVITY=realistic SIM_CLIENTS=2000 SIM_TEAMS=100 SIM_ISSUES=40000 \
#     SIM_FULL_CLIENTS=200 SIM_FN_WORKERS=4 SIM_SERVER_CPUS=6 sh sim/sweep.sh 60 30 15 8
cd "$(dirname "$0")"
mkdir -p results
out=results/sweep.md
{
  echo "# Activity sweep"
  echo
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) · ${SIM_CLIENTS:-2000} clients · ${SIM_TEAMS:-50} teams · activity ${SIM_ACTIVITY:-stress} · ${SIM_FN_WORKERS:-0} query workers · ${SIM_SERVER_CPUS:-2} server CPUs"
  echo
  echo "| write every | writes/s (all writing) | updates pushed/s | viewers per write | board p99 | longest stall | storm recovery | failed checks |"
  echo "| ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |"
} > "$out"
for every in "$@"; do
  # A run that ends without a report (the server out of memory) must not
  # leave the previous run's to be read as its own.
  rm -f results/report.md results/report.json
  SIM_WRITE_EVERY_S="$every" sh run.sh > "results/sweep-$every.log" 2>&1
  if [ ! -f results/report.json ]; then
    reason="no report"
    grep -q "OOMErrorHandler" "results/sweep-$every.log" && reason="no report: the server ran out of memory"
    echo "| $every s | – | – | – | – | – | – | $reason |" >> "$out"
    continue
  fi
  cp results/report.md "results/report-every-$every.md"
  node -e '
    const report = JSON.parse(require("node:fs").readFileSync("results/report.json", "utf8"));
    const all = report.activity?.["all writing"] ?? {};
    const value = (check) => report.verdicts.find((verdict) => verdict.check.startsWith(check))?.value ?? "–";
    const failed = report.verdicts.filter((verdict) => !verdict.pass).map((verdict) => verdict.check).join("; ") || "none";
    const row = [process.argv[1] + " s", (all.writes ?? 0).toFixed(0), (all.pushed ?? 0).toFixed(0), (all.viewers ?? 0).toFixed(1),
      value("write-to-visible"), value("longest server stall"), value("every watch confirmed"), failed];
    console.log(`| ${row.join(" | ")} |`);
  ' "$every" >> "$out"
done
cat "$out"
