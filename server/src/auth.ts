import { betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { username, bearer } from "better-auth/plugins";
import type { Db } from "mongodb";
import { env } from "./env.js";
import { trustedOriginsFor } from "./origins.js";

export function createAuth(db: Db) {
  return betterAuth({
    database: mongodbAdapter(db),
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    trustedOrigins: (request) => trustedOriginsFor(request),
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
      minPasswordLength: 12,
      maxPasswordLength: 128
    },
    // Auth endpoints are rate limited even before they reach a Fastify route.
    // Storage is per-process memory; a multi-instance deployment should put a
    // shared limiter in front of the API as well.
    rateLimit: {
      enabled: true,
      window: 60,
      max: 100,
      customRules: {
        "/sign-in/username": { window: 60, max: 10 },
        "/sign-in/email": { window: 60, max: 10 },
        "/sign-up/email": { window: 60, max: 5 },
        "/change-password": { window: 60, max: 5 }
      }
    },
    plugins: [username(), bearer()],
    user: {
      additionalFields: {
        orgId: { type: "string", required: true, input: true },
        role: { type: "string", required: true, defaultValue: "AGENT", input: true },
        isActive: { type: "boolean", required: true, defaultValue: true, input: false }
      }
    },
    session: {
      // Browsers (and better-call) reject cookie Max-Age > 400 days.
      expiresIn: 60 * 60 * 24 * 400,
      updateAge: 60 * 60 * 24
    }
  });
}