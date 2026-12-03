import type { AuthConfig } from "convex/server";

/**
 * The bench signs RS256 JWTs. The backend fetches the public key from the
 * host, which is where `drive.ts` serves `/.well-known/jwks.json`.
 */
export default {
  providers: [
    {
      type: "customJwt",
      applicationID: "bench",
      issuer: "http://host.docker.internal:3220",
      jwks: "http://host.docker.internal:3220/.well-known/jwks.json",
      algorithm: "RS256",
    },
  ],
} satisfies AuthConfig;
