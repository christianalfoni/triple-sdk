/**
 * The bench's Convex functions as a typed API. Convex's `anyApi` accepts any
 * name; this is the same object, typed from `convex/issues.ts`, so a wrong
 * function name or argument fails the typecheck instead of the run.
 */
import { anyApi, type ApiFromModules } from "convex/server";
import type * as issues from "./convex/issues.ts";

export const api = anyApi as unknown as ApiFromModules<{ issues: typeof issues }>;
