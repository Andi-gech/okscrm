import "dotenv/config";
import { z } from "zod";

const emptyToUndefined = (value: unknown) =>
  typeof value === "string" && value.trim() === "" ? undefined : value;

const optionalString = (min = 1) =>
  z.preprocess(emptyToUndefined, z.string().min(min).optional());

const booleanWithDefault = (defaultValue: boolean) =>
  z.preprocess(
    (value) => {
      if (value === undefined || value === null || value === "") return undefined;
      if (typeof value === "boolean") return value;
      return /^(1|true|yes|on)$/i.test(String(value).trim());
    },
    z.boolean().default(defaultValue)
  );

const baseSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  HOST: z.string().min(1).default("0.0.0.0"),
  MONGODB_URI: z.string().min(1),
  BETTER_AUTH_SECRET: z.string().min(32, "BETTER_AUTH_SECRET must be at least 32 characters"),
  BETTER_AUTH_URL: z.string().url().transform((value) => value.replace(/\/+$/, "")),
  CORS_ORIGIN: z.string().default("http://localhost:5173"),
  // "true" or a hop count. Never trust X-Forwarded-* unless a reverse proxy
  // in front of the API actually sets it.
  TRUST_PROXY: z.preprocess(emptyToUndefined, z.string().optional()),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  BODY_LIMIT_BYTES: z.coerce.number().int().min(1024).max(10 * 1024 * 1024).default(1024 * 1024),
  RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(600),
  RATE_LIMIT_WINDOW: z.string().min(1).default("1 minute"),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(15_000),
  ALLOW_OWNER_REGISTRATION: booleanWithDefault(process.env.NODE_ENV !== "production"),
  REGISTRATION_TOKEN: optionalString(24),
  // The packaged Electron app loads its UI from app://okscrm (and older builds
  // from file://, reported as "null"). Keep this enabled unless you only run a
  // web frontend.
  ALLOW_DESKTOP_CLIENT: booleanWithDefault(true),
  ENSURE_INDEXES: booleanWithDefault(true),
  MONGO_SERVER_SELECTION_TIMEOUT_MS: z.coerce.number().int().min(1000).default(10_000)
});

const schema = baseSchema.superRefine((value, ctx) => {
  if (value.NODE_ENV === "production" && value.ALLOW_OWNER_REGISTRATION && !value.REGISTRATION_TOKEN) {
    ctx.addIssue({
      code: "custom",
      path: ["REGISTRATION_TOKEN"],
      message: "REGISTRATION_TOKEN is required when owner registration is enabled in production"
    });
  }
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const details = parsed.error.issues
    .map((issue) => `${issue.path.join(".") || "environment"}: ${issue.message}`)
    .join("\n  ");
  throw new Error(`Invalid server configuration:\n  ${details}`);
}

const rawTrustProxy = parsed.data.TRUST_PROXY;
const trustProxy =
  rawTrustProxy === undefined
    ? false
    : rawTrustProxy === "true"
      ? true
      : rawTrustProxy === "false"
        ? false
        : /^\d+$/.test(rawTrustProxy)
          ? Number(rawTrustProxy)
          : rawTrustProxy;

// In production, owner self-registration is off unless explicitly enabled. That
// keeps a public API from being used to create unlimited organizations.
const allowOwnerRegistration = parsed.data.ALLOW_OWNER_REGISTRATION;

export const env = Object.freeze({
  ...parsed.data,
  TRUST_PROXY: trustProxy,
  ALLOW_OWNER_REGISTRATION: allowOwnerRegistration,
  IS_PRODUCTION: parsed.data.NODE_ENV === "production",
  CORS_ORIGINS: parsed.data.CORS_ORIGIN.split(",")
    .map((value) => value.trim())
    .filter(Boolean)
});

export type Env = typeof env;