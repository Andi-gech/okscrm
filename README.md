# OKSCRM

A TypeScript monorepo for a real-estate lead CRM with a Windows Electron client, multi-account Telegram Web workspace, organization-scoped lead ownership, duplicate detection, real-time events, and native desktop notifications.

## Architecture

- `server`: Fastify, Better Auth, MongoDB/Mongoose, Socket.IO.
- `desktop`: Electron, React, Vite, TypeScript, Tailwind CSS, Socket.IO client.
- Telegram accounts are user-authorized browser sessions stored in isolated Electron partitions. The Telegram Web integration is best-effort because Telegram does not publish a stable DOM, IndexedDB, or message-event API.

## Requirements

- Node.js 20.19+ or 22+
- npm 10+
- MongoDB 7+ or MongoDB Atlas
- Windows 10/11 for native Windows notifications and tray behavior

No Python or native Node addons are used by this project.

## Setup

1. Install dependencies from the repository root:

   ```bash
   npm install
   ```

2. Configure the backend:

   ```bash
   cp server/.env.example server/.env
   ```

   Set `MONGODB_URI`, `BETTER_AUTH_SECRET` (at least 32 random characters), `BETTER_AUTH_URL`, and `CORS_ORIGIN`. Generate a secret with:

   ```bash
   node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
   ```

   The server validates its configuration at startup and refuses to boot with a missing or weak secret.

3. Start MongoDB, then run:

   ```bash
   npm run dev:server
   ```

4. Create the first owner using the registration endpoint:

   ```http
   POST http://localhost:4000/api/org/register-owner
   Content-Type: application/json

   {
     "organizationName": "Example Realty",
     "name": "Owner",
     "username": "owner",
     "password": "replace-this-with-a-long-password"
   }
   ```

   The response includes the owner profile and bearer token. There is deliberately no hard-coded `admin/admin123` account.

   Owner self-registration is enabled by default in development. In production it is disabled unless `ALLOW_OWNER_REGISTRATION=true`, and when enabled a `REGISTRATION_TOKEN` (24+ characters) must be sent in the `X-Registration-Token` header. The one-off CLI bootstrap is also available:

   ```bash
   npm run seed --workspace server
   ```

5. Start the desktop client:

   ```bash
   npm run dev:desktop
   ```

   Enter the server URL, username, and password. Add Telegram account profiles in the Owner panel, then open each account and sign in to Telegram Web yourself.

## Production

Build both workspaces, then point the server at a hardened environment:

```bash
npm install
npm run build
NODE_ENV=production node server/dist/index.js
```

- Build with `npm run build`.
- Set `BETTER_AUTH_URL` to the public HTTPS server URL and set a strict `CORS_ORIGIN`.
- Set `NODE_ENV=production`. This disables owner self-registration, turns on HSTS, and makes the server fail fast if MongoDB indexes cannot be created.
- Set `TRUST_PROXY` to the number of proxy hops (for example `1`) when the API runs behind Nginx, Caddy, a load balancer or a PaaS. Leave it `false` when the API is directly exposed, otherwise clients can spoof their IP and bypass rate limiting.
- Keep `ALLOW_DESKTOP_CLIENT=true` so the packaged desktop client (`Origin: app://okscrm`) can authenticate. Set it to `false` only if you ship a pure web client.
- Use a managed MongoDB deployment with backups and least-privilege credentials. Never expose MongoDB publicly.
- Put the API behind TLS and a reverse proxy. The API already sets security headers and rate limits; a shared limiter in front is still recommended for multi-instance deployments.
- Health check: `GET /health` returns `503` until MongoDB is connected, so it works as a readiness probe.
- Graceful shutdown: `SIGINT`/`SIGTERM` drain HTTP and Socket.IO connections before exit (`SHUTDOWN_TIMEOUT_MS`, default 15s).
- Configure Electron code signing and Windows installer publishing before distribution. Unsigned installers trigger SmartScreen warnings.
- Replace `desktop/build/icon.png` with your signed product icon.

### Server environment

All variables are validated on startup (see `server/.env.example`). The important ones:

| Variable | Purpose |
| --- | --- |
| `NODE_ENV` | `production` for a deployed server. |
| `MONGODB_URI` | MongoDB connection string. |
| `BETTER_AUTH_SECRET` | 32+ random characters; signs sessions/tokens. |
| `BETTER_AUTH_URL` | Public base URL of the API (HTTPS). |
| `CORS_ORIGIN` | Comma-separated browser origins. |
| `TRUST_PROXY` | `false`, `true`, or a hop count. |
| `ALLOW_OWNER_REGISTRATION` | Off by default in production. |
| `REGISTRATION_TOKEN` | Required header value when registration is enabled in production. |
| `ALLOW_DESKTOP_CLIENT` | Allow the packaged Electron client origin. |
| `ENSURE_INDEXES` | Create/verify Mongo indexes at startup (keep on). |
| `LOG_LEVEL`, `RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW` | Observability and throttling. |

### Security model

- Public Better Auth self-service sign-up and self-service profile updates are blocked. Users are created only through owner-scoped API routes, so nobody can self-assign `OWNER` or move between organizations.
- All REST and Socket.IO access requires a bearer token and is organization-scoped and role-checked.
- The server rejects unknown request fields, validates every body/query with Zod, and maps validation/duplicate/cast errors to `400`/`409` instead of `500`.
- The packaged desktop shell is served from `app://okscrm` (not `file://`), which gives auth and CORS a real origin to trust and keeps `nodeIntegration` off with `sandbox` on.
- Telegram is remote content: its views run sandboxed, only the `media`, `fullscreen` and sanitized-clipboard permissions are granted, navigation is pinned to `web.telegram.org`, and other links open in the system browser.

### Windows installers (MSI + NSIS)

The desktop client packages into a Windows **MSI** and a **setup .EXE**:

```bash
# from the repository root
npm install
npm run dist:win --workspace desktop        # builds MSI + NSIS
# or one at a time
npm run dist:msi --workspace desktop
npm run dist:nsis --workspace desktop
```

Output lands in `desktop/release/`:

- `OKSCRM <version>.msi` — MSI installer (WiX)
- `OKSCRM Setup <version>.exe` — NSIS installer
- `win-unpacked/` — unpacked app for a portable/zip distribution

Notes:

- The Electron version is pinned in `desktop/package.json` (`electronVersion`)
  because electron-builder needs an exact version to fetch platform binaries.
- The installer icon comes from `desktop/build/icon.png` (a 256×256 PNG;
  electron-builder converts it to `.ico`). Replace it with your product icon.
- Builds are unsigned until a code-signing certificate is configured
  (`win.certificateFile` / `CSC_LINK`). Windows SmartScreen will warn on
  unsigned installers, so sign before public distribution.
- An **APK is not produced**: this is an Electron desktop application, not an
  Android app. Shipping to Android would require a separate mobile client
  (e.g. React Native / Capacitor) that talks to the same REST + Socket.IO API.

## Security notes

- Never expose MongoDB publicly.
- Never commit `.env`.
- Use a unique `BETTER_AUTH_SECRET`; rotate it if exposed.
- Agent creation, account assignment, lead edits, and dashboard access are organization-scoped and role-checked.
- Telegram sessions contain private account data. Only add accounts you own or are explicitly authorized to manage. Each account uses a separate persistent Electron session partition.
- Telegram Web's internal IndexedDB stores and DOM selectors are undocumented and may change. This integration does not bypass Telegram login, MFA, or access controls. Review local laws, Telegram terms, and your organization's consent policy before deploying message monitoring.
- Native notifications can expose client names and message previews on a shared screen. Disable previews or mute notifications where appropriate.
- Automatic translation sends message text to public Google translate endpoints from the desktop client. Disable translation if message content must not leave your network.
- Sessions/tokens are held in the desktop renderer's local storage for the life of the session; use OS-level device encryption and lock machines that hold Telegram sessions.

## Main API

- `POST /api/org/register-owner`
- `GET/POST /api/owner/agents`
- `PATCH /api/owner/agents/:id/status`
- `GET/POST /api/owner/telegram-accounts`
- `PATCH /api/owner/telegram-accounts/:id/assign`
- `GET /api/agent/my-accounts`
- `GET /api/owner/dashboard-stats`
- `PATCH /api/leads/:id`
- `GET/POST /api/templates`
- `GET /api/leads`
- Better Auth routes under `/api/auth/*`

## Telegram integration caveat

The desktop app provides isolated Telegram Web tabs and a conservative best-effort bridge. Telegram may change its application internals without notice. The CRM remains usable through its REST API and manual lead creation/editing even if Telegram peer detection is unavailable. Do not treat browser-side message interception as a guaranteed or authoritative source of messages.

## Realtime translation

Incoming messages in every Telegram session are translated automatically, as they arrive, into the agent's receive language (Session panel > Translation). It is on by default; there is no manual "Translate chat" button. Edited messages are re-translated, failed translations are retried, and desktop notification previews are translated too.

## Duplicate detection

A client is matched by Telegram numeric id, username or phone number, so it is recognised however a chat was opened (`#id` or `#@username`).

- `OTHER_AGENT`: another agent already owns the client. The agent sees a banner and the owner is alerted.
- `SAME_AGENT_OTHER_ACCOUNT`: the same agent already talked to the client from a different Telegram account of theirs. Each account that contacts a client is recorded on the lead (`contacts`).
- `ACCOUNT`: the same Telegram login was added as two CRM sessions.

Checks run when a chat opens and again on every incoming message. Each session's chat list also gets live `TAKEN` / `DUP` badges (read-only lookup, nothing is claimed). Group and channel chats are ignored, and the agent's own Telegram sessions are never treated as clients. Existing leads are backfilled automatically on server start.
