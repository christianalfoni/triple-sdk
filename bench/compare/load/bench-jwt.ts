/** Bench-only RSA key. It signs the JWTs the Convex container verifies. */
import { createHmac, createSign } from "node:crypto";

export const convexIssuer = "http://host.docker.internal:3220";
export const convexAudience = "bench";
export const convexKeyId = "bench";
export const convexPublicJwk = {
  "kty": "RSA",
  "n": "gk8bXQjfPmm4d2ZWLKQL3X0GfqnqH8VNzU7wRE0i3mDoC4J50VP9_TQ5skxwpVvoVEH-oeQMpTwSrgETGmqmDW6AHdyHcVNazWht9lIOCljjqgxok8WkFnR0VFy93Ae51xHxuaJ3ao-1j8R-6Qe2ooYInhHtpU-nSHJYpXyJccFDXkjg5Oxjk8TFF8_7FUU14eGtsHN4iOMeuYKWmrS1KFPRWriGZ9kzTVelKbimO7weUx82S3XYDK1_2nNQi0YZ4I5eBtF3KQoFygDUmVzZPqoMijflrKBh-ej5ljJyDFloLhWwDTLM2_4mWH-NtHm7RXOu0sEwsLjyFgqoa7Diyw",
  "e": "AQAB",
  "kid": "bench",
  "alg": "RS256",
  "use": "sig"
} as const;
export const convexPrivateKey = "-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCCTxtdCN8+abh3\nZlYspAvdfQZ+qeofxU3NTvBETSLeYOgLgnnRU/39NDmyTHClW+hUQf6h5AylPBKu\nARMaaqYNboAd3IdxU1rNaG32Ug4KWOOqDGiTxaQWdHRUXL3cB7nXEfG5ondqj7WP\nxH7pB7aihgieEe2lT6dIclilfIlxwUNeSODk7GOTxMUXz/sVRTXh4a2wc3iI4x65\ngpaatLUoU9FauIZn2TNNV6UpuKY7vB5THzZLddgMrX/ac1CLRhngjl4G0XcpCgXK\nANSZXNk+qgyKN+WsoGH56PmWMnIMWWguFbANMszb/iZYf420ebtFc67SwTCwuPIW\nCqhrsOLLAgMBAAECggEAFEn03Ltw5urXCeApMrIoFshMppQWG/RAdOMBjeDkuPMl\nrgUWqn0FYtMq2JQGRfjVZ6kO2G4FegSsc+M+8jIAwL6fvAaGICL2VF0aIewMu5ez\netqLvdZcAhMHucrm1MdvLAljNaASL8lIX6YcjHPi/9MWrGXmNoL8bM9A9iM50zgn\nQNxJmjfQg/wbJwrDmX99UCW192mFsY9DX+lAmIEthPHfePphFSs4Rlj8oKPsxqj8\nuKdq3uDKRBguXlVMYs+Oal2+76XUvQc/J3DdhYgKYbd7HFG1G9tWUDBQBr3ypy2Q\nlgu4a1o9uf505VrZu4W55tWq+cvjcLRRlI2qRGlyYQKBgQC3CHkGDlRE86sPaCYB\nkj7+rx7rI8pxnsDhxpJFEXtqej2N2zu9TFFgUjbRQ7vJtzSh20zbq74B7f+J2uL7\nU76JfE2PTig5nePWIIaXDKYxbYu2qm1X/N8ZHd/1BGphHza94EZFee8AMUiR0dtG\n8pbpXu4wYV1EVvTNeHKnnu6i3QKBgQC2QdpuMZQjJXQmM/sxs+tAI4gZ1AYgbV8H\nR+v9mNWXMiqf86ZHqexxGQBwgh9ylKRNj+cjkq5GMRVDNPW4qe7livw73saiU43Y\nlrYGzBjnMhzo5WP1ArxQGMh8UGb9bfuiSRYAue8szIYKcfmzFDBbXqeRhf27qiei\nvLjZG75dxwKBgAVXuPilSG5u0mpzttBK7Y3PnM5uUAV7BdRRUIm1le2ovc07PgYr\niSCPpcv79ypPL7kdxqOO4s/5m4Dxo7iEXEZ1G2p4dJIh+rmQX31fQCanNPHTDbgI\nyJZaGeR0CYrmN1nZhxOWGJTf22duQcFTaXZMcBV3chqBk0nAH1CnQf39AoGAfggF\nyyN/o9o3el+BuboH2L95Uxr57ZyUFQ3YE/KG6Nno/djXyECp3v+B/UsOAgblozj6\nhe/dkW5JnMLXlI32REca6y+/Per3cKmvT/38zosp0KcnuvrcS6sHoGddAKz4UB2o\nGHJ7AQihPEHagMpaMiS/TXNRpV8hr3g/fuqfdmsCgYB4tHQ04o0OPiOU1whN96wz\n95qD+u1mQ38W0ivJ28IzBSj09SAh1QGsdADcZ5i5k3T2HpQ2C1cqxE8I6/eURw4V\nurG6XL8zEZlnbC37YY+k7oaOGcLQCZgSFRQZOaIkzgl+g4faDqg0kW+4sjwaIy6G\nr7pKdBtp61zTMgaJJtZ3OA==\n-----END PRIVATE KEY-----\n";

const triplitSecret = "bench-compare-triplit-hs256-secret-32b";

function base64url(value: string): string {
  return Buffer.from(value).toString("base64url");
}

function hs256(header: string, body: string): string {
  return createHmac("sha256", triplitSecret).update(`${header}.${body}`).digest("base64url");
}

const convexTokens = new Map<string, string>();

/**
 * One JWT per user for the life of this process. Convex refetches the token
 * on the connection; a new string each call would look like a new login.
 * `sub` is `user_<index>`. The backend verified this token when the
 * connection authenticated. Queries then read that identity.
 */
export function convexToken(subject: string, now = Date.now()): string {
  const cached = convexTokens.get(subject);
  if (cached) return cached;
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: convexKeyId }));
  const payload = base64url(
    JSON.stringify({
      sub: subject,
      iss: convexIssuer,
      aud: convexAudience,
      iat: Math.floor(now / 1000),
      exp: Math.floor(now / 1000) + 60 * 60,
    }),
  );
  const data = `${header}.${payload}`;
  const signature = createSign("RSA-SHA256").update(data).sign(convexPrivateKey).toString("base64url");
  const token = `${data}.${signature}`;
  convexTokens.set(subject, token);
  return token;
}

/** Service token. Seeding uses it, so the seed is not what the permission rules filter. */
export function triplitServiceToken(): string {
  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64url(JSON.stringify({ "x-triplit-token-type": "secret" }));
  return `${header}.${body}.${hs256(header, body)}`;
}

/** User token. `sub` selects the authenticated role. `team` is the membership the rule filters on. */
export function triplitUserToken(subject: string, team: string): string {
  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64url(JSON.stringify({ sub: subject, "x-triplit-user-id": subject, team }));
  return `${header}.${body}.${hs256(header, body)}`;
}
