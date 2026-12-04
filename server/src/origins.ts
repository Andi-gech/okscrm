import { env } from "./env.js";

const configuredOrigins = new Set(env.CORS_ORIGINS);

// The auth base URL is always a trusted origin (e.g. a future web client or
// docs served from the same host).
try {
  configuredOrigins.add(new URL(env.BETTER_AUTH_URL).origin);
} catch {
  // env.ts already validated this; keep the guard for defensive clarity.
}

// The packaged Electron renderer is served from app://okscrm (see
// desktop/electron/main.ts). Older/unpacked builds may still run from file://,
// whose opaque origin is reported as "null". Every API call still needs a
// bearer token, so these origins only control which shell may read responses.
if (env.ALLOW_DESKTOP_CLIENT) {
  configuredOrigins.add("app://okscrm");
  configuredOrigins.add("null");
  configuredOrigins.add("file://");
  configuredOrigins.add("file:///");
}

// During development Vite can land on any loopback port. Accepting loopback
// only outside production keeps local DX working without weakening a deployed
// API.
const loopbackOrigin = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

export function isAllowedOrigin(origin?: string | null): boolean {
  if (!origin) return true;
  if (configuredOrigins.has(origin)) return true;
  if (!env.IS_PRODUCTION && loopbackOrigin.test(origin)) return true;
  return false;
}

export function trustedOriginsFor(request?: Request): string[] {
  const origin = request?.headers.get("origin");
  const origins = Array.from(configuredOrigins);
  return origin && !env.IS_PRODUCTION && loopbackOrigin.test(origin)
    ? [...origins, origin]
    : origins;
}