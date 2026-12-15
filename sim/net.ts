/** Small HTTP helpers for talking to the conductor. */

export async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return (await response.json()) as T;
}

export async function postJson(url: string, body: unknown): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (response.ok) return;
      throw new Error(`${url}: ${response.status}`);
    } catch (error) {
      if (attempt >= 30) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

/** Ask until the answer is what we wait for, riding out a conductor that is not up yet. */
export async function waitUntil<T>(ask: () => Promise<T>, done: (value: T) => boolean, everyMs = 500): Promise<T> {
  for (;;) {
    try {
      const value = await ask();
      if (done(value)) return value;
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, everyMs));
  }
}
