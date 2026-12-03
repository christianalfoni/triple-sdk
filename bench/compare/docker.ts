import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { parseDockerMem } from "./stats.ts";

const exec = promisify(execFile);

export async function dockerOk(): Promise<boolean> {
  try {
    await exec("docker", ["info"], { timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

export async function compose(file: string, args: string[], timeoutMs = 180_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", ["compose", "-f", file, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let settled = false;
    const finish = (error?: Error, value?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value ?? "");
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`docker compose timed out after ${Math.round(timeoutMs / 1000)}s\n${out.slice(-800)}`));
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (code === 0) finish(undefined, out.trim());
      else finish(new Error(`docker compose exit ${code}\n${out.slice(-800)}`));
    });
  });
}

export async function psql(file: string, database: string, sql: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = execFile(
      "docker",
      ["compose", "-f", file, "exec", "-T", "postgres", "psql", "-U", "postgres", "-d", database, "-v", "ON_ERROR_STOP=1"],
      { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (error) reject(new Error(`${error.message}\n${stderr ?? ""}`.slice(0, 1500)));
        else resolve();
      },
    );
    child.stdin?.end(sql);
  });
}

export async function logs(file: string, service: string): Promise<string> {
  try {
    const { stdout, stderr } = await exec("docker", ["compose", "-f", file, "logs", "--tail", "60", service], {
      timeout: 20_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return `${stdout}\n${stderr}`.trim().slice(-2000);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export async function serviceMemory(prefix: string): Promise<Record<string, number>> {
  const { stdout } = await exec("docker", ["stats", "--no-stream", "--format", "{{.Name}}\t{{.MemUsage}}"], {
    timeout: 20_000,
  });
  const out: Record<string, number> = {};
  for (const line of stdout.split("\n")) {
    const [name, usage] = line.split("\t");
    if (!name?.includes(prefix) || !usage) continue;
    const mb = parseDockerMem(usage);
    if (mb !== undefined) out[name] = mb;
  }
  return out;
}

export async function imageDigest(image: string): Promise<string> {
  try {
    const { stdout } = await exec("docker", ["image", "inspect", "--format", "{{index .RepoDigests 0}}", image], {
      timeout: 20_000,
    });
    return stdout.trim() || image;
  } catch {
    return image;
  }
}

export async function waitHttp(url: string, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  let last = "no response";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(3_000) });
      if (response.status < 500) return;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`timed out waiting for ${url}: ${last}`);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function until(predicate: () => boolean, ms: number): Promise<boolean> {
  const deadline = performance.now() + ms;
  while (!predicate()) {
    if (performance.now() > deadline) return false;
    await sleep(2);
  }
  return true;
}
