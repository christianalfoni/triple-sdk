#!/bin/sh
# Build, run the whole simulation, and leave the report in sim/results.
# Exits 0 when every check passes. Settings: SIM_CLIENTS, SIM_GENS, SIM_SERVER_CPUS, ... (see README).
cd "$(dirname "$0")"
mkdir -p results
docker compose up --build --exit-code-from conductor
status=$?
docker compose down -v --remove-orphans >/dev/null 2>&1
echo "report: sim/results/report.md (exit $status)"
exit $status
