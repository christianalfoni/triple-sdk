/**
 * Instant's published self-host images, from
 * https://github.com/instantdb/instant/blob/main/self-hosting/docker-compose.yml
 * The workload is measured only if a subscriber can be opened. Otherwise the
 * row is the error from the attempt.
 */

import { compose, imageDigest, logs, waitHttp } from "./docker.ts";
import type { Row } from "./stats.ts";

export async function measureInstant(file: string, sizes: number[]): Promise<Row[]> {
  const version = await imageDigest("ghcr.io/instantdb/server:latest");
  const note = "Official ghcr.io/instantdb/server plus its Postgres and MinIO. https://www.instantdb.com/docs/self-hosting";
  try {
    await compose(file, ["--profile", "instant", "up", "-d", "instant"]);
    await waitHttp("http://127.0.0.1:8888/health/system", 180_000);
    const health = await fetch("http://127.0.0.1:8888/health/system");
    const body = (await health.text()).slice(0, 300);
    const apps = await fetch("http://127.0.0.1:8888/dash/apps");
    const appsBody = (await apps.text()).slice(0, 400);
    throw new Error(
      `Backend health ${health.status} ${body}. App list ${apps.status} ${appsBody}. Opening a subscriber needs an app id from the dashboard login, and this harness has no session, so no latency was measured.`,
    );
  } catch (error) {
    const tail = await logs(file, "instant");
    const message = `${error instanceof Error ? error.message : String(error)}\n${tail}`.slice(0, 2500);
    await compose(file, ["--profile", "instant", "stop", "instant", "instant-minio", "instant-postgres"]).catch(() => undefined);
    return sizes.map((subscribers) => ({
      system: "InstantDB",
      version,
      subscribers,
      error: message,
      note,
    }));
  }
}
