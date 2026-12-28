import "dotenv/config";
import { createHash, timingSafeEqual } from "node:crypto";
import Fastify from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import mongoose, { Types } from "mongoose";
import { MongoClient } from "mongodb";
import { z } from "zod";
import { fromNodeHeaders } from "better-auth/node";
import { createAuth } from "./auth.js";
import { env } from "./env.js";
import { isAllowedOrigin } from "./origins.js";
import { Organization, TelegramAccount, Lead, DuplicateLog, QuickReplyTemplate } from "./models/index.js";
import type { AppUser } from "./types.js";
import { classify, effectiveContacts, isNumericId, normPhone, normUsername } from "./duplicates.js";

mongoose.set("strictQuery", true);
// Two drivers share one Atlas cluster; cap each pool so a burst of agents
// cannot exhaust the cluster's connection limit. Queries here are short, so
// a small pool queues briefly instead of opening hundreds of connections.
await mongoose.connect(env.MONGODB_URI, {
  serverSelectionTimeoutMS: env.MONGO_SERVER_SELECTION_TIMEOUT_MS,
  autoIndex: !env.IS_PRODUCTION,
  maxPoolSize: 5,
  minPoolSize: 0
});
const mongoClient = new MongoClient(env.MONGODB_URI, {
  serverSelectionTimeoutMS: env.MONGO_SERVER_SELECTION_TIMEOUT_MS,
  maxPoolSize: 5,
  minPoolSize: 0
});
await mongoClient.connect();
const auth = createAuth(mongoClient.db());

const app = Fastify({
  logger: {
    level: env.LOG_LEVEL,
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        "headers.authorization",
        "headers.cookie",
        "res.headers['set-cookie']"
      ],
      censor: "[redacted]"
    }
  },
  // Per-request logs are pure overhead at scan/poll volume; application
  // logs still honour LOG_LEVEL. Re-enable request logs with debug/trace.
  disableRequestLogging: !["debug", "trace"].includes(env.LOG_LEVEL),
  bodyLimit: env.BODY_LIMIT_BYTES,
  // proxy-addr accepts a hop count at runtime even though Fastify's type only
  // documents boolean/string forms.
  trustProxy: env.TRUST_PROXY as any,
  requestIdHeader: "x-request-id",
  requestIdLogLabel: "requestId",
  connectionTimeout: 30_000,
  keepAliveTimeout: 72_000
});

await app.register(cors, {
  origin: (origin, callback) => callback(null, isAllowedOrigin(origin)),
  credentials: true,
  allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With", "X-Registration-Token"],
  exposedHeaders: ["Retry-After", "X-Request-Id"],
  methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
  maxAge: 86_400
});
await app.register(helmet, {
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: false,
  hsts: env.IS_PRODUCTION ? { maxAge: 15_552_000, includeSubDomains: true } : false
});
await app.register(rateLimit, {
  global: true,
  max: env.RATE_LIMIT_MAX,
  timeWindow: env.RATE_LIMIT_WINDOW,
  keyGenerator: (request) => request.ip
});

app.setErrorHandler((error: any, request, reply) => {
  if (error instanceof z.ZodError) {
    return reply.code(400).send({
      error: "Invalid request",
      details: error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message
      }))
    });
  }
  if (error?.validation) {
    return reply.code(400).send({ error: "Invalid request", details: error.validation });
  }
  if (error?.code === 11000) {
    return reply.code(409).send({ error: "That record already exists." });
  }
  if (error?.name === "CastError" || error?.name === "BSONError") {
    return reply.code(400).send({ error: "Invalid identifier" });
  }
  const statusCode =
    Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode < 600
      ? error.statusCode
      : Number.isInteger(error?.status) && error.status >= 400 && error.status < 600
        ? error.status
        : 500;
  if (statusCode >= 500) {
    request.log.error({ err: error }, "request failed");
    return reply.code(statusCode).send({
      error: env.IS_PRODUCTION ? "Internal server error" : String(error?.message ?? error)
    });
  }
  request.log.warn({ err: error }, "request rejected");
  return reply.code(statusCode).send({ error: String(error?.message ?? "Request rejected") });
});

const authProxy = async (request: any, reply: any) => {
  const headers = fromNodeHeaders(request.headers);
  // Fastify already parsed the body; the original Content-Length may not match
  // the re-serialized JSON exactly and would make undici reject the request.
  headers.delete("content-length");
  const response = await auth.handler(new Request(
    `${env.BETTER_AUTH_URL}${request.url}`,
    {
      method: request.method,
      headers,
      body: ["GET", "HEAD"].includes(request.method) ? undefined : JSON.stringify(request.body)
    }
  ));
  reply.status(response.status);
  reply.header("cache-control", "no-store");
  // Headers.forEach() joins multiple Set-Cookie values into one comma-separated
  // string, which browsers reject. Preserve every cookie header instead.
  const setCookies = typeof (response.headers as any).getSetCookie === "function"
    ? (response.headers as any).getSetCookie() as string[]
    : [];
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === "set-cookie") return;
    reply.header(key, value);
  });
  if (setCookies.length) reply.header("set-cookie", setCookies);
  const text = await response.text();
  return reply.send(text || null);
};

app.route({ method: ["GET", "POST"], url: "/api/auth/*", handler: authProxy });

// Better Auth exposes self-service sign-up and profile updates, and the custom
// user fields (orgId/role) are writable there by design for server-side user
// provisioning. Public access to those routes would let anyone register as an
// OWNER or move themselves into another organization, so they are blocked. The
// CRM creates users through its own owner-only endpoints instead.
app.route({
  method: "POST",
  url: "/api/auth/sign-up/email",
  handler: async (_request, reply) =>
    reply.code(403).send({ error: "Public sign-up is disabled. Ask an organization owner to create your account." })
});
app.route({
  method: "POST",
  url: "/api/auth/update-user",
  handler: async (_request, reply) =>
    reply.code(403).send({ error: "Self-service profile updates are disabled." })
});

const safeEqual = (left: string, right: string): boolean => {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
};

const ownerRegistrationGuard = async (request: any, reply: any) => {
  if (!env.ALLOW_OWNER_REGISTRATION) {
    return reply.code(403).send({ error: "Owner self-registration is disabled on this server." });
  }
  if (env.REGISTRATION_TOKEN) {
    const provided = String(request.headers["x-registration-token"] ?? "");
    if (!provided || !safeEqual(provided, env.REGISTRATION_TOKEN)) {
      return reply.code(403).send({ error: "A valid registration token is required." });
    }
  }
};

// Every HTTP request used to do a fresh session lookup in Mongo. Agents
// poll/scan constantly, so cache the resolved session briefly per credential.
// 20s keeps deactivation lag tiny while removing most lookups. The cache key
// is a hash, never the credential itself.
const SESSION_CACHE_MS = 20_000;
const sessionCache = new Map<string, { session: any; expires: number }>();
async function getSessionCached(headers: Headers) {
  const credential = headers.get("authorization") ?? headers.get("cookie") ?? "";
  if (!credential) return auth.api.getSession({ headers });
  const key = createHash("sha256").update(credential).digest("hex");
  const hit = sessionCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.session;
  const session = await auth.api.getSession({ headers });
  if (session?.user) {
    if (sessionCache.size > 1000) sessionCache.clear();
    sessionCache.set(key, { session, expires: Date.now() + SESSION_CACHE_MS });
  } else {
    sessionCache.delete(key);
  }
  return session;
}

const authenticate = async (request: any, reply: any) => {
  const session = await getSessionCached(fromNodeHeaders(request.headers));
  if (!session?.user || session.user.isActive !== true) {
    return reply.code(401).send({ error: "Unauthorized or inactive account" });
  }
  request.user = session.user as AppUser;
  request.session = session.session;
};

const ownerOnly = async (request: any, reply: any) => {
  await authenticate(request, reply);
  if (reply.sent) return;
  if (request.user.role !== "OWNER") return reply.code(403).send({ error: "Owner access required" });
};

const orgId = (user: AppUser) => {
  if (!Types.ObjectId.isValid(user.orgId)) throw new Error("Invalid organization context");
  return new Types.ObjectId(user.orgId);
};

const proxyUrlSchema = z.string().trim().max(500).refine((value) => {
  try {
    const parsed = new URL(value);
    return ["http:", "https:", "socks5:"].includes(parsed.protocol) && !!parsed.hostname;
  } catch {
    return false;
  }
}, "Proxy must be a valid http, https or socks5 URL");

app.get("/health", async (_request, reply) => {
  const dbReady = mongoose.connection.readyState === 1;
  if (!dbReady) {
    return reply.code(503).send({ status: "degraded", service: "okscrm-api", database: "unavailable" });
  }
  return { status: "ok", service: "okscrm-api", database: "ok", uptimeSeconds: Math.round(process.uptime()) };
});

const usernameSchema = z.string().trim().min(3).max(32).regex(/^[a-zA-Z0-9_.]+$/, "Use letters, numbers, dots or underscores");
const passwordSchema = z.string().min(12).max(128, "Password must be between 12 and 128 characters");

app.post(
  "/api/org/register-owner",
  { preHandler: ownerRegistrationGuard, config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
  async (request, reply) => {
    const body = z.object({
      organizationName: z.string().trim().min(2).max(120),
      name: z.string().trim().min(2).max(100),
      username: usernameSchema,
      password: passwordSchema
    }).parse(request.body);
    const username = body.username.toLowerCase();
    const existing = await Organization.findOne({ name: body.organizationName });
    if (existing) return reply.code(409).send({ error: "Organization name already exists" });
    const organization = await Organization.create({ name: body.organizationName, ownerUserId: "pending" });
    try {
      const result = await auth.api.signUpEmail({
        body: {
          name: body.name,
          email: `${username}@okscrm.invalid`,
          password: body.password,
          username,
          orgId: organization._id.toString(),
          role: "OWNER"
        },
        asResponse: false
      });
      organization.ownerUserId = result.user.id;
      await organization.save();
      return reply.code(201).send({ organization, user: result.user, token: result.token });
    } catch (error: any) {
      await Organization.deleteOne({ _id: organization._id });
      if (error?.statusCode === 422 || error?.status === 422 || /already exists|unique/i.test(String(error?.message))) {
        return reply.code(409).send({ error: "That username is already taken." });
      }
      throw error;
    }
  }
);

app.get("/api/owner/agents", { preHandler: ownerOnly }, async (request: any) => {
  const users = await mongoClient.db().collection("user").find(
    { orgId: request.user.orgId, role: "AGENT" },
    { projection: { id: 1, name: 1, username: 1, isActive: 1, createdAt: 1 } }
  ).toArray();
  return users;
});

app.post("/api/owner/agents", { preHandler: ownerOnly }, async (request: any, reply) => {
  const body = z.object({
    name: z.string().trim().min(2).max(100),
    username: usernameSchema,
    password: passwordSchema
  }).parse(request.body);
  const username = body.username.toLowerCase();
  try {
    const result = await auth.api.signUpEmail({
      body: {
        name: body.name,
        email: `${username}@okscrm.invalid`,
        password: body.password,
        username,
        orgId: request.user.orgId,
        role: "AGENT"
      },
      asResponse: false
    });
    return reply.code(201).send({ id: result.user.id, name: result.user.name, username, role: "AGENT" });
  } catch (error: any) {
    if (error?.statusCode === 422 || error?.status === 422 || /already exists|unique/i.test(String(error?.message))) {
      return reply.code(409).send({ error: "That username is already taken." });
    }
    throw error;
  }
});

app.patch("/api/owner/agents/:id/status", { preHandler: ownerOnly }, async (request: any, reply) => {
  const body = z.object({ isActive: z.boolean() }).parse(request.body);
  const result = await mongoClient.db().collection("user").updateOne(
    { id: request.params.id, orgId: request.user.orgId, role: "AGENT" },
    { $set: { isActive: body.isActive, updatedAt: new Date() } }
  );
  if (!result.matchedCount) return reply.code(404).send({ error: "Agent not found" });
  if (!body.isActive) await mongoClient.db().collection("session").deleteMany({ userId: request.params.id });
  return { success: true };
});

app.get("/api/owner/telegram-accounts", { preHandler: ownerOnly }, async (request: any) =>
  // proxyUrl can embed credentials and the owner UI never uses it; don't ship it.
  TelegramAccount.find({ orgId: orgId(request.user) }, { proxyUrl: 0 }).sort({ createdAt: -1 }).lean());

app.post("/api/owner/telegram-accounts", { preHandler: ownerOnly }, async (request: any, reply) => {
  const body = z.object({ label: z.string().trim().min(1).max(80), phoneNumber: z.string().max(40).optional(), proxyUrl: proxyUrlSchema.optional(), assignedAgentId: z.string().nullable().optional() }).parse(request.body);
  if (body.assignedAgentId) {
    const agent = await mongoClient.db().collection("user").findOne({ id: body.assignedAgentId, orgId: request.user.orgId, role: "AGENT" });
    if (!agent) return reply.code(400).send({ error: "Agent does not belong to this organization" });
  }
  return reply.code(201).send(await TelegramAccount.create({
    ...body,
    phoneNorm: normPhone(body.phoneNumber),
    orgId: orgId(request.user)
  }));
});

app.patch("/api/owner/telegram-accounts/:id/assign", { preHandler: ownerOnly }, async (request: any, reply) => {
  const body = z.object({ assignedAgentId: z.string().nullable() }).parse(request.body);
  if (body.assignedAgentId) {
    const agent = await mongoClient.db().collection("user").findOne({ id: body.assignedAgentId, orgId: request.user.orgId, role: "AGENT", isActive: true });
    if (!agent) return reply.code(400).send({ error: "Active agent not found in this organization" });
  }
  const account = await TelegramAccount.findOneAndUpdate(
    { _id: request.params.id, orgId: orgId(request.user) },
    { assignedAgentId: body.assignedAgentId },
    { new: true }
  );
  if (!account) return reply.code(404).send({ error: "Account not found" });
  return account;
});

app.get("/api/agent/my-accounts", { preHandler: authenticate }, async (request: any) =>
  TelegramAccount.find({
    orgId: orgId(request.user),
    ...(request.user.role === "OWNER" ? {} : { assignedAgentId: request.user.id })
  }).sort({ createdAt: -1 }).lean());

app.post("/api/agent/telegram-accounts", { preHandler: authenticate }, async (request: any, reply) => {
  if (request.user.role !== "AGENT") return reply.code(403).send({ error: "Only agents can add their own Telegram accounts" });
  const body = z.object({
    label: z.string().trim().min(1).max(80).optional().default("New session"),
    phoneNumber: z.string().max(40).optional(),
    proxyUrl: proxyUrlSchema.optional()
  }).parse(request.body);
  return reply.code(201).send(await TelegramAccount.create({
    ...body,
    phoneNorm: normPhone(body.phoneNumber),
    orgId: orgId(request.user),
    assignedAgentId: request.user.id
  }));
});

app.patch("/api/agent/telegram-accounts/:id", { preHandler: authenticate }, async (request: any, reply) => {
  const body = z.object({
    status: z.enum(["ONLINE", "OFFLINE"]).optional(),
    phoneNumber: z.string().max(40).optional(),
    telegramUserId: z.string().regex(/^\d{0,20}$/).optional(),
    telegramUsername: z.string().max(64).optional(),
    telegramName: z.string().max(160).optional(),
    profilePhoto: z.string().max(500000).optional()
  }).strict().parse(request.body);
  const oid = orgId(request.user);
  const filter = request.user.role === "OWNER"
    ? { _id: request.params.id, orgId: oid }
    : { _id: request.params.id, orgId: oid, assignedAgentId: request.user.id };
  // Identity fields are only ever overwritten with non-empty values. An empty
  // string (e.g. from a transient OFFLINE report) must not erase the stored
  // Telegram user id / username / phone — duplicate detection depends on them.
  const update: Record<string, unknown> = {};
  if (body.status !== undefined) update.status = body.status;
  if (body.phoneNumber) {
    update.phoneNumber = body.phoneNumber;
    update.phoneNorm = normPhone(body.phoneNumber);
  }
  if (body.telegramUserId) update.telegramUserId = body.telegramUserId;
  if (body.telegramUsername) update.telegramUsername = body.telegramUsername;
  if (body.telegramName) update.telegramName = body.telegramName;
  if (body.profilePhoto) update.profilePhoto = body.profilePhoto;
  const account = await TelegramAccount.findOneAndUpdate(filter, { $set: update }, { new: true });
  if (!account) return reply.code(404).send({ error: "Account not found" });

  // The same Telegram login added to two CRM sessions (by one agent or two) would
  // make every client look like a duplicate of itself, so flag it.
  let duplicateOf: any = null;
  const phone = normPhone(account.phoneNumber);
  const identity: Record<string, string>[] = [];
  if (account.telegramUserId) identity.push({ telegramUserId: account.telegramUserId });
  if (phone) {
    // Match the normalised number so "+251 911 234 567" and "251911234567"
    // are the same login. The raw branch keeps pre-migration rows working.
    identity.push({ phoneNorm: phone });
    if (account.phoneNumber) identity.push({ phoneNumber: account.phoneNumber });
  }
  if (account.status === "ONLINE" && identity.length) {
    const others = await TelegramAccount.find({ orgId: oid, _id: { $ne: account._id }, $or: identity }).lean();
    duplicateOf = others.find((o: any) =>
      (account.telegramUserId && o.telegramUserId === account.telegramUserId) ||
      (phone && normPhone(o.phoneNumber) === phone)) ?? null;
  }
  const previous = account.duplicateOfAccountId ? String(account.duplicateOfAccountId) : "";
  const nextDuplicateId = duplicateOf ? String(duplicateOf._id) : "";
  if (nextDuplicateId !== previous) {
    account.duplicateOfAccountId = duplicateOf?._id ?? null;
    await account.save();
    // The pairing changed (or was resolved): clear the old partner's back-link
    // so it does not keep showing a "DUP LOGIN" badge for a session that is no
    // longer the duplicate.
    if (previous && previous !== nextDuplicateId) {
      await TelegramAccount.updateOne(
        { _id: previous, orgId: oid, duplicateOfAccountId: account._id },
        { $set: { duplicateOfAccountId: null } }
      );
    }
    if (duplicateOf) {
      // Two-way flag: point the other session back at this one too, so BOTH
      // accounts show the duplicate instead of only the one just saved.
      await TelegramAccount.updateOne(
        { _id: duplicateOf._id, orgId: oid },
        { $set: { duplicateOfAccountId: account._id } }
      );
      const ownerName = duplicateOf.assignedAgentId
        ? (await mongoClient.db().collection("user").findOne({ id: duplicateOf.assignedAgentId }))?.name ?? ""
        : "";
      await DuplicateLog.create({
        orgId: oid, leadId: account._id, kind: "ACCOUNT", subjectName: account.label,
        attemptedByAgentId: request.user.id, attemptedByAgentName: request.user.name,
        attemptedAccountId: account._id, originalAgentName: ownerName, originalAccountLabels: [duplicateOf.label]
      });
      const accountAlert = {
        kind: "ACCOUNT" as const,
        accountId: String(account._id),
        accountLabel: account.label,
        accountUsername: (account as any).telegramUsername ?? "",
        accountPhoneNumber: (account as any).phoneNumber ?? "",
        otherAccountId: String(duplicateOf._id),
        otherAccountLabel: duplicateOf.label,
        otherAccountUsername: (duplicateOf as any).telegramUsername ?? "",
        otherAccountPhoneNumber: (duplicateOf as any).phoneNumber ?? "",
        otherAgentName: ownerName,
        actingAgentName: request.user.name,
        attemptedByAgentName: request.user.name,
        originalAgentName: ownerName,
        originalAccountLabels: [duplicateOf.label],
        lead: { clientName: account.label }
      };
      io.to(`org:${request.user.orgId}:owners`).emit("owner:duplicate_alert", accountAlert);
      // Notify EVERY agent who owns one of the two sessions (in-app banner +
      // native notification), so both sides learn about the shared login.
      const notifyAgentIds = new Set<string>();
      if (request.user.id) notifyAgentIds.add(String(request.user.id));
      if ((account as any).assignedAgentId) notifyAgentIds.add(String((account as any).assignedAgentId));
      if (duplicateOf.assignedAgentId) notifyAgentIds.add(String(duplicateOf.assignedAgentId));
      for (const agentId of notifyAgentIds) {
        io.to(`org:${request.user.orgId}:agent:${agentId}`).emit("account:duplicate", accountAlert);
      }
    }
  }
  // The client only reads _id/label/telegramUsername/duplicateOf from this
  // response; profilePhoto is a large data URL and proxyUrl may embed
  // credentials, so omit both.
  const { profilePhoto: _photo, proxyUrl: _proxy, ...accountPublic } = account.toObject();
  return { ...accountPublic, duplicateOf: duplicateOf ? { _id: duplicateOf._id, label: duplicateOf.label, telegramUsername: duplicateOf.telegramUsername ?? "" } : null };
});

app.delete("/api/agent/telegram-accounts/:id", { preHandler: authenticate }, async (request: any, reply) => {
  const filter = request.user.role === "OWNER"
    ? { _id: request.params.id, orgId: orgId(request.user) }
    : { _id: request.params.id, orgId: orgId(request.user), assignedAgentId: request.user.id };
  const account = await TelegramAccount.findOneAndDelete(filter);
  if (!account) return reply.code(404).send({ error: "Account not found" });
  // Remove stale two-way "duplicate login" back-links to the deleted session.
  await TelegramAccount.updateMany(
    { orgId: orgId(request.user), duplicateOfAccountId: account._id },
    { $set: { duplicateOfAccountId: null } }
  );
  return { ok: true };
});

app.get("/api/owner/dashboard-stats", { preHandler: ownerOnly }, async (request: any) => {
  const oid = orgId(request.user);
  const [byAgent, byStage, duplicates] = await Promise.all([
    Lead.aggregate([{ $match: { orgId: oid, isArchived: false } }, { $group: { _id: "$claimedByAgentId", agentName: { $first: "$claimedByAgentName" }, count: { $sum: 1 } } }, { $sort: { count: -1 } }]),
    Lead.aggregate([{ $match: { orgId: oid, isArchived: false } }, { $group: { _id: "$leadStage", count: { $sum: 1 } } }]),
    DuplicateLog.find({ orgId: oid }).sort({ detectedAt: -1 }).limit(30).lean()
  ]);
  return { byAgent, byStage, duplicates };
});

app.get("/api/leads", { preHandler: authenticate }, async (request: any) => {
  const query = z.object({
    stage: z.enum(["NEW", "CONTACTED", "VIEWING", "NEGOTIATING", "CLOSED", "LOST"]).optional(),
    // Boolean("false") is true; parse the literal query value instead.
    archived: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100)
  }).parse(request.query);
  return Lead.find({
    orgId: orgId(request.user),
    ...(request.user.role === "AGENT" ? { claimedByAgentId: request.user.id } : {}),
    ...(query.stage ? { leadStage: query.stage } : {}),
    ...(query.archived !== undefined ? { isArchived: query.archived } : { isArchived: false })
    // contacts/norm keys are server-side matching data; excluding them keeps
    // the frequently reloaded lead list small.
  }, { contacts: 0, usernameNorm: 0, phoneNorm: 0 }).sort({ updatedAt: -1 }).limit(query.limit).lean();
});

app.patch("/api/leads/:id", { preHandler: authenticate }, async (request: any, reply) => {
  const body = z.object({
    clientName: z.string().min(1).max(160).optional(),
    phoneNumber: z.string().max(40).optional(),
    telegramUsername: z.string().max(64).optional(),
    budget: z.string().max(100).optional(),
    preferredLocation: z.string().max(160).optional(),
    propertyType: z.string().max(80).optional(),
    chosenId: z.string().max(160).optional(),
    leadStage: z.enum(["NEW", "CONTACTED", "VIEWING", "NEGOTIATING", "CLOSED", "LOST"]).optional(),
    notes: z.string().max(10000).optional(),
    isArchived: z.boolean().optional()
  }).strict().parse(request.body);
  const lead = await Lead.findOneAndUpdate({
    _id: request.params.id,
    orgId: orgId(request.user),
    ...(request.user.role === "AGENT" ? { claimedByAgentId: request.user.id } : {})
  }, { $set: body }, { new: true, runValidators: true });
  if (!lead) return reply.code(404).send({ error: "Lead not found or access denied" });
  return lead;
});

app.get("/api/templates", { preHandler: authenticate }, async (request: any) =>
  QuickReplyTemplate.find({ orgId: orgId(request.user) }).sort({ createdAt: -1 }).lean());

app.post("/api/templates", { preHandler: authenticate }, async (request: any, reply) => {
  const body = z.object({ title: z.string().min(1).max(100), content: z.string().min(1).max(5000) }).parse(request.body);
  return reply.code(201).send(await QuickReplyTemplate.create({ ...body, orgId: orgId(request.user) }));
});

// Realtime websocket removed (Vercel serverless hosting). These are no-op
// stand-ins so duplicate/lead detection logic below stays unchanged.
const io = { to: (_room: string) => ({ emit: (_event: string, _payload?: unknown) => {} }) };

  const labelsFor = async (oid: Types.ObjectId, contacts: { accountId: unknown }[]) => {
    const ids = contacts.map(c => c.accountId).filter(Boolean);
    if (!ids.length) return [] as {
      accountId: string; label: string; agentName: string;
      telegramUsername: string; phoneNumber: string;
    }[];
    const docs = await TelegramAccount.find(
      { orgId: oid, _id: { $in: ids } },
      { label: 1, telegramUsername: 1, phoneNumber: 1 }
    ).lean();
    const byId = new Map(docs.map((d: any) => [String(d._id), d]));
    return contacts.map((c: any) => {
      const account = byId.get(String(c.accountId)) as any;
      return {
        accountId: String(c.accountId),
        label: account?.label ?? "Deleted account",
        agentName: c.agentName ?? "",
        // The Telegram @username identifies *which* login the duplicate was
        // found on; the CRM label alone is often "New session" on both sides.
        telegramUsername: account?.telegramUsername ?? "",
        phoneNumber: account?.phoneNumber ?? ""
      };
    });
  };

  // The same Telegram login can be added to more than one CRM session. Those
  // sessions see an identical chat list and the identical history, so for
  // duplicate-client purposes they are ONE account: otherwise the session that
  // happens to auto-import a chat is treated as the owner and every other
  // session flags that entire chat list as "already contacted from another
  // account". Group the cluster by Telegram user id or normalised phone.
  // Account identity sets change rarely but were re-queried on every peer
  // check and chat-list scan. Cache them for a minute per org/account.
  const IDENTITY_CACHE_MS = 60_000;
  const sameLoginCache = new Map<string, { ids: string[]; expires: number }>();
  const ownTelegramIdsCache = new Map<string, { ids: Set<string>; expires: number }>();

  const sameLoginAccountIdsFor = async (oid: Types.ObjectId, account: any): Promise<string[]> => {
    const cacheKey = `${oid}:${account._id}:${account.telegramUserId ?? ""}:${normPhone(account.phoneNumber)}`;
    const hit = sameLoginCache.get(cacheKey);
    if (hit && hit.expires > Date.now()) return hit.ids;
    const ids = new Set<string>([String(account._id)]);
    const or: Record<string, unknown>[] = [];
    if (account.telegramUserId) or.push({ telegramUserId: String(account.telegramUserId) });
    const phone = normPhone(account.phoneNumber);
    if (phone) {
      or.push({ phoneNorm: phone });
      if (account.phoneNumber) or.push({ phoneNumber: account.phoneNumber });
    }
    if (or.length) {
      const others = await TelegramAccount.find(
        { orgId: oid, _id: { $ne: account._id }, $or: or },
        { _id: 1 }
      ).lean();
      for (const other of others) ids.add(String((other as any)._id));
    }
    const result = Array.from(ids);
    if (sameLoginCache.size > 1000) sameLoginCache.clear();
    sameLoginCache.set(cacheKey, { ids: result, expires: Date.now() + IDENTITY_CACHE_MS });
    return result;
  };

  // Telegram user ids of our own sessions in an org, for the "not a client"
  // check. Cached like the same-login sets above.
  const ownTelegramIdsFor = async (oid: Types.ObjectId): Promise<Set<string>> => {
    const key = String(oid);
    const hit = ownTelegramIdsCache.get(key);
    if (hit && hit.expires > Date.now()) return hit.ids;
    const rows = await TelegramAccount.find(
      { orgId: oid, telegramUserId: { $nin: ["", null] } },
      { telegramUserId: 1 }
    ).lean();
    const ids = new Set((rows as any[]).map((r) => String(r.telegramUserId)));
    if (ownTelegramIdsCache.size > 1000) ownTelegramIdsCache.clear();
    ownTelegramIdsCache.set(key, { ids, expires: Date.now() + IDENTITY_CACHE_MS });
    return ids;
  };

  app.post("/api/leads/check-or-claim", { preHandler: authenticate }, async (request: any, reply) => {
    const user = request.user as AppUser;
    const payload = request.body;
    try {
      const data = z.object({
        telegramUserId: z.string().min(1).max(100),
        telegramUsername: z.string().max(64).optional().default(""),
        phoneNumber: z.string().max(40).optional().default(""),
        clientName: z.string().min(1).max(160),
        accountId: z.string().optional(),
        isArchived: z.boolean().optional().default(false)
      }).parse(payload);
      const oid = orgId(user);
      const account = data.accountId ? await TelegramAccount.findOne({
        _id: data.accountId, orgId: oid,
        ...(user.role === "AGENT" ? { assignedAgentId: user.id } : {})
      }) : null;
      if (data.accountId && !account) throw new Error("Telegram account is not assigned to this user");
      const accountId = account ? String(account._id) : undefined;
      // Sessions that share this Telegram login count as one account, so a
      // client auto-imported by the twin session is not a "duplicate".
      const sameLoginAccountIds = account ? await sameLoginAccountIdsFor(oid, account) : [];

      // The URL route can be a @username instead of the numeric id; keep both identities.
      let telegramUserId = data.telegramUserId.trim();
      let username = normUsername(data.telegramUsername);
      if (!isNumericId(telegramUserId)) {
        username = username || normUsername(telegramUserId);
      }
      const phone = normPhone(data.phoneNumber);

      // Our own Telegram sessions are not clients.
      if (isNumericId(telegramUserId)) {
        if ((await ownTelegramIdsFor(oid)).has(telegramUserId)) {
          const result = { isDuplicate: false, isInternalAccount: true };
        return reply.send(result);
        }
      }

      if (data.isArchived) {
        await Lead.updateOne({ orgId: oid, telegramUserId, claimedByAgentId: user.id }, { isArchived: true });
        const result = { isDuplicate: false, isArchived: true };
        return reply.send(result);
      }

      // A client is recognised by Telegram id, username or phone, whichever the
      // other agent/account happened to see. Only non-empty values are used so a
      // blank optional field never matches every lead.
      const identityFilters: Record<string, string>[] = [{ telegramUserId }];
      if (username) identityFilters.push({ usernameNorm: username });
      if (phone) identityFilters.push({ phoneNorm: phone });
      let lead = await Lead.findOne({ orgId: oid, $or: identityFilters });

      const myContact = () => ({
        accountId: account?._id, agentId: user.id, agentName: user.name,
        accountTelegramUserId: (account as any)?.telegramUserId ?? "",
        accountUsername: (account as any)?.telegramUsername ?? "",
        accountPhoneNumber: (account as any)?.phoneNumber ?? "",
        firstSeenAt: new Date(), lastSeenAt: new Date()
      });

      if (!lead) {
        try {
          lead = await Lead.create({
            orgId: oid, telegramUserId, telegramUsername: username || data.telegramUsername,
            usernameNorm: username, phoneNumber: data.phoneNumber, phoneNorm: phone,
            clientName: data.clientName, claimedByAgentId: user.id, claimedByAgentName: user.name,
            claimedViaAccountId: account?._id, isArchived: false,
            contacts: account ? [myContact()] : []
          });
          const result = { isDuplicate: false, isNewLead: true, lead };
        // realtime push removed (HTTP mode)
        io.to(`org:${user.orgId}:owners`).emit("org:new_lead", { lead, agentName: user.name });
          return reply.send(result); return;
        } catch (error: any) {
          if (error?.code !== 11000) throw error;
          lead = await Lead.findOne({ orgId: oid, telegramUserId });
          if (!lead) throw error;
        }
      }

      // Learn identities the first sighting did not have, so later matches from
      // other accounts hit even when they only see the username or the phone.
      let dirty = false;
      if (username && !lead.usernameNorm) { lead.usernameNorm = username; lead.telegramUsername = lead.telegramUsername || username; dirty = true; }
      if (phone && !lead.phoneNorm) { lead.phoneNorm = phone; lead.phoneNumber = lead.phoneNumber || data.phoneNumber; dirty = true; }
      if (isNumericId(telegramUserId) && !isNumericId(lead.telegramUserId)) {
        const clash = await Lead.exists({ orgId: oid, telegramUserId });
        if (!clash) { lead.telegramUserId = telegramUserId; dirty = true; }
      }

      const info = classify(lead, user.id, accountId, sameLoginAccountIds);

      if (info.kind === "OTHER_AGENT" && (lead.isArchived || lead.leadStage === "LOST")) {
        lead.claimedByAgentId = user.id;
        lead.claimedByAgentName = user.name;
        lead.claimedViaAccountId = account?._id;
        lead.contacts = account ? [myContact()] : [];
        lead.isArchived = false;
        lead.leadStage = "NEW";
        await lead.save();
        const result = { isDuplicate: false, isReclaimed: true, lead };
        return reply.send(result);
      }

      if (info.kind === "OTHER_AGENT") {
        if (dirty) await lead.save();
        const original = await labelsFor(oid, info.otherContacts);
        const labels = original.map(o => o.label);
        const recent = await DuplicateLog.findOne({
          orgId: oid, leadId: lead._id, attemptedByAgentId: user.id, kind: "OTHER_AGENT",
          detectedAt: { $gte: new Date(Date.now() - 10 * 60 * 1000) }
        }).lean();
        if (!recent) {
          await DuplicateLog.create({
            orgId: oid, leadId: lead._id, kind: "OTHER_AGENT", subjectName: lead.clientName, attemptedByAgentId: user.id,
            attemptedByAgentName: user.name, attemptedAccountId: account?._id,
            originalAgentName: lead.claimedByAgentName, originalAccountLabels: labels
          });
          io.to(`org:${user.orgId}:owners`).emit("owner:duplicate_alert", {
            kind: "OTHER_AGENT", lead, attemptedByAgentName: user.name,
            attemptedAccountLabel: account?.label ?? "",
            attemptedAccountUsername: (account as any)?.telegramUsername ?? "",
            originalAgentName: lead.claimedByAgentName,
            originalAccountLabels: labels,
            originalAccounts: original
          });
          // Two-way: push the same duplicate notice to the agent who already
          // owns the client, so BOTH agents know this client was contacted again.
          if (lead.claimedByAgentId && lead.claimedByAgentId !== user.id) {
            io.to(`org:${user.orgId}:agent:${lead.claimedByAgentId}`).emit("lead:duplicate_notice", {
              kind: "OTHER_AGENT",
              perspective: "original",
              subjectName: lead.clientName,
              actingAgentName: user.name,
              actingAccountLabel: account?.label ?? "",
              actingAccountUsername: (account as any)?.telegramUsername ?? "",
              originalAgentName: lead.claimedByAgentName,
              originalAccounts: original,
              originalAccountLabels: labels,
              lead: { _id: lead._id, clientName: lead.clientName, telegramUserId: lead.telegramUserId }
            });
          }
        }
        const result = {
          isDuplicate: true, kind: "OTHER_AGENT", lead, originalAgentName: lead.claimedByAgentName,
          originalAccounts: original, claimedAt: lead.createdAt
        };
        return reply.send(result);
      }

      // Same agent. Remember this account, and warn when a different Telegram
      // account of theirs has already talked to the same client.
      const known = account && lead.contacts.some((c: any) => String(c.accountId) === accountId);
      if (account && !known) {
        // Persist legacy single-account leads before adding the new account.
        if (!lead.contacts.length) lead.contacts = effectiveContacts(lead) as any;
        lead.contacts.push(myContact());
        dirty = true;
      } else if (account) {
        const entry = lead.contacts.find((c: any) => String(c.accountId) === accountId);
        if (entry) {
          // Peer checks fire on every incoming message; writing lastSeenAt
          // each time is a Mongo write per message. Refresh at most every
          // 5 minutes, or when a snapshot field is still missing.
          const stale = !entry.lastSeenAt || (Date.now() - new Date(entry.lastSeenAt).getTime() > 5 * 60 * 1000);
          const snapMissing =
            (!entry.accountTelegramUserId && (account as any).telegramUserId) ||
            (!entry.accountUsername && (account as any).telegramUsername) ||
            (!entry.accountPhoneNumber && (account as any).phoneNumber);
          if (stale || snapMissing) {
            entry.lastSeenAt = new Date();
            if (!entry.accountTelegramUserId && (account as any).telegramUserId) entry.accountTelegramUserId = (account as any).telegramUserId;
            if (!entry.accountUsername && (account as any).telegramUsername) entry.accountUsername = (account as any).telegramUsername;
            if (!entry.accountPhoneNumber && (account as any).phoneNumber) entry.accountPhoneNumber = (account as any).phoneNumber;
            dirty = true;
          }
        }
      }
      if (lead.isArchived) { lead.isArchived = false; dirty = true; }
      if (dirty) await lead.save();

      if (info.kind === "SAME_AGENT_OTHER_ACCOUNT") {
        const others = await labelsFor(oid, info.otherContacts);
        if (account && !known) {
          await DuplicateLog.create({
            orgId: oid, leadId: lead._id, kind: "SAME_AGENT_OTHER_ACCOUNT", subjectName: lead.clientName, attemptedByAgentId: user.id,
            attemptedByAgentName: user.name, attemptedAccountId: account._id,
            originalAgentName: user.name, originalAccountLabels: others.map(o => o.label)
          });
          io.to(`org:${user.orgId}:owners`).emit("owner:duplicate_alert", {
            kind: "SAME_AGENT_OTHER_ACCOUNT", lead, attemptedByAgentName: user.name,
            attemptedAccountLabel: account.label, originalAgentName: user.name,
            originalAccountLabels: others.map(o => o.label)
          });
        }
        const result = {
          isDuplicate: true, isOwnLead: true, kind: "SAME_AGENT_OTHER_ACCOUNT", lead,
          originalAgentName: lead.claimedByAgentName, originalAccounts: others, claimedAt: lead.createdAt
        };
        return reply.send(result);
      }

      const result = { isDuplicate: false, isOwnLead: true, lead, originalAgentName: lead.claimedByAgentName, claimedAt: lead.createdAt };
      return reply.send(result);
    } catch (error: any) {
      const result = { error: error?.message ?? "Unable to process lead" };
      return reply.code(400).send(result);
    }
  });

  // Read-only batch lookup used to badge duplicate clients in a Telegram account's
  // chat list in real time. It never claims or modifies a lead.
  app.post("/api/leads/lookup-many", { preHandler: authenticate }, async (request: any, reply) => {
    const user = request.user as AppUser;
    const payload = request.body;
    try {
      const data = z.object({
        accountId: z.string(),
        autoImport: z.boolean().optional().default(false),
        peers: z.array(z.object({
          telegramUserId: z.string().min(1).max(100),
          telegramUsername: z.string().max(64).optional().default(""),
          phoneNumber: z.string().max(40).optional().default(""),
          clientName: z.string().max(160).optional().default("")
        })).max(300)
      }).parse(payload);
      const oid = orgId(user);
      // The same peer can appear twice in one scan payload; process each once.
      const peers = Array.from(new Map(data.peers.map((p) => [p.telegramUserId, p])).values());
      const account = await TelegramAccount.findOne({
        _id: data.accountId, orgId: oid,
        ...(user.role === "AGENT" ? { assignedAgentId: user.id } : {})
      }).lean();
      if (!account) throw new Error("Telegram account is not assigned to this user");
      const accountId = String((account as any)._id);
      // Ignore contact entries that belong to another session of the same
      // Telegram login; those sessions are the same account in practice.
      const sameLoginAccountIds = await sameLoginAccountIdsFor(oid, account);

      // De-duplicate identities and index the matching leads in memory so the
      // per-peer lookup below is O(1) instead of a linear scan over every lead.
      const ids = Array.from(new Set(peers.map(p => p.telegramUserId)));
      const usernames = Array.from(new Set(peers.map(p => normUsername(p.telegramUsername)).filter(Boolean)));
      const phones = Array.from(new Set(peers.map(p => normPhone(p.phoneNumber)).filter(Boolean)));
      const or: Record<string, unknown>[] = [{ telegramUserId: { $in: ids } }];
      if (usernames.length) or.push({ usernameNorm: { $in: usernames } });
      if (phones.length) or.push({ phoneNorm: { $in: phones } });
      const [leads, ownAccounts] = await Promise.all([
        // Project only matching/classification fields; notes and CRM fields
        // would make every 300-peer scan payload needlessly large.
        Lead.find(
          { orgId: oid, isArchived: false, leadStage: { $ne: "LOST" }, $or: or },
          { telegramUserId: 1, telegramUsername: 1, usernameNorm: 1, phoneNumber: 1, phoneNorm: 1,
            contacts: 1, claimedByAgentId: 1, claimedByAgentName: 1, claimedViaAccountId: 1, clientName: 1 }
        ).lean(),
        TelegramAccount.find({ orgId: oid, telegramUserId: { $in: ids } }, { telegramUserId: 1 }).lean()
      ]);
      const ownIds = new Set(ownAccounts.map((a: any) => a.telegramUserId));
      const accountLabelIds = new Set<string>();
      const byId = new Map<string, any>();
      const byUsername = new Map<string, any>();
      const byPhone = new Map<string, any>();
      const registerLead = (l: any) => {
        if (!l) return;
        if (l.telegramUserId && !byId.has(String(l.telegramUserId))) byId.set(String(l.telegramUserId), l);
        if (l.usernameNorm && !byUsername.has(l.usernameNorm)) byUsername.set(l.usernameNorm, l);
        if (l.phoneNorm && !byPhone.has(l.phoneNorm)) byPhone.set(l.phoneNorm, l);
      };
      for (const l of leads as any[]) {
        registerLead(l);
        for (const c of effectiveContacts(l)) accountLabelIds.add(String(c.accountId));
      }
      const accountDocs = accountLabelIds.size
        ? await TelegramAccount.find(
            { orgId: oid, _id: { $in: Array.from(accountLabelIds) } },
            { label: 1, telegramUsername: 1, phoneNumber: 1 }
          ).lean()
        : [];
      const accountById = new Map(accountDocs.map((a: any) => [String(a._id), a]));

      const duplicates: Record<string, {
        kind: string; agentName: string; accountLabels: string[];
        accounts: { accountId: string; label: string; telegramUsername: string; phoneNumber: string }[];
        clientName: string; clientUsername: string;
      }> = {};
      const registeredIds = new Set<string>();
      let imported = 0;
      // Backfill/lastSeen writes are collected and sent as one bulkWrite
      // instead of one awaited updateOne per lead in the scan.
      const writeOps: any[] = [];
      for (const peer of peers) {
        if (ownIds.has(peer.telegramUserId)) continue;
        const username = normUsername(peer.telegramUsername);
        const phone = normPhone(peer.phoneNumber);
        let lead: any = byId.get(peer.telegramUserId);
        if (!lead && username) lead = byUsername.get(username);
        if (!lead && phone) lead = byPhone.get(phone);
        if (!lead && data.autoImport) {
          const telegramUserId = peer.telegramUserId.trim();
          if (!isNumericId(telegramUserId)) continue;
          try {
            const created = await Lead.create({
              orgId: oid, telegramUserId,
              telegramUsername: username || peer.telegramUsername || "",
              usernameNorm: username, phoneNumber: peer.phoneNumber || "", phoneNorm: phone,
              clientName: (peer.clientName || "").trim().slice(0, 160) || telegramUserId,
              claimedByAgentId: user.id, claimedByAgentName: user.name,
              claimedViaAccountId: (account as any)?._id, isArchived: false,
              contacts: account ? [{
                accountId: (account as any)._id, agentId: user.id, agentName: user.name,
                accountTelegramUserId: (account as any).telegramUserId ?? "",
                accountUsername: (account as any).telegramUsername ?? "",
                accountPhoneNumber: (account as any).phoneNumber ?? "",
                firstSeenAt: new Date(), lastSeenAt: new Date()
              }] : []
            });
            lead = created;
            registerLead(created.toObject ? created.toObject() : created);
            imported++;
            io.to(`org:${user.orgId}:owners`).emit("org:new_lead", { lead: created, agentName: user.name });
          } catch (error: any) {
            if (error?.code === 11000) {
              lead = await Lead.findOne({ orgId: oid, $or: [{ telegramUserId }, ...(username ? [{ usernameNorm: username }] : []), ...(phone ? [{ phoneNorm: phone }] : [])] }).lean();
              if (lead) registerLead(lead);
            } else {
              throw error;
            }
          }
        }
        if (!lead) continue;
        registeredIds.add(peer.telegramUserId);
        const info = classify(lead, user.id, accountId, sameLoginAccountIds);
        if (info.kind !== "NONE") {
          const accounts = info.otherContacts.map((c: any) => {
            const found = accountById.get(String(c.accountId)) as any;
            return {
              accountId: String(c.accountId),
              label: found?.label ?? "Deleted account",
              telegramUsername: found?.telegramUsername ?? "",
              phoneNumber: found?.phoneNumber ?? ""
            };
          });
          duplicates[peer.telegramUserId] = {
            kind: info.kind,
            agentName: lead.claimedByAgentName,
            accountLabels: accounts.map((a) => a.label),
            accounts,
            clientName: lead.clientName || peer.clientName || "",
            clientUsername: lead.telegramUsername || peer.telegramUsername || ""
          };
        }
        // The automatic chat scan also *stores* what it learns: the client's
        // Telegram user id together with username/phone (backfilled onto the
        // lead when missing) and, for our own leads, this Telegram account's
        // username/phone snapshot on the contact. Without this, a client first
        // seen by id only could never be matched later by username or phone,
        // so duplicates between accounts were missed.
        const leadId = (lead as any)._id;
        if (leadId) {
          const backfill: Record<string, string> = {};
          if (username && !lead.usernameNorm) { backfill.usernameNorm = username; if (!lead.telegramUsername) backfill.telegramUsername = username; }
          if (phone && !lead.phoneNorm) { backfill.phoneNorm = phone; if (!lead.phoneNumber) backfill.phoneNumber = peer.phoneNumber; }
          if (isNumericId(peer.telegramUserId) && !isNumericId(String(lead.telegramUserId))) backfill.telegramUserId = peer.telegramUserId;
          if (Object.keys(backfill).length) {
            writeOps.push({ updateOne: { filter: { _id: leadId }, update: { $set: backfill } } });
            Object.assign(lead, backfill);
          }
          if (lead.claimedByAgentId === user.id) {
            const contacts = effectiveContacts(lead);
            const mine = contacts.find((c: any) => String(c.accountId) === accountId);
            if (mine) {
              const lastSeen = (mine as any).lastSeenAt;
              const stale = !lastSeen || (Date.now() - new Date(lastSeen).getTime() > 5 * 60 * 1000);
              const snapMissing = !(mine as any).accountUsername && (account as any).telegramUsername;
              if (stale || snapMissing) {
                writeOps.push({ updateOne: {
                  filter: { _id: leadId, "contacts.accountId": (account as any)._id },
                  update: { $set: {
                    "contacts.$.lastSeenAt": new Date(),
                    ...(!(mine as any).accountTelegramUserId && (account as any).telegramUserId ? { "contacts.$.accountTelegramUserId": (account as any).telegramUserId } : {}),
                    ...(snapMissing ? { "contacts.$.accountUsername": (account as any).telegramUsername } : {}),
                    ...(!(mine as any).accountPhoneNumber && (account as any).phoneNumber ? { "contacts.$.accountPhoneNumber": (account as any).phoneNumber } : {})
                  } }
                } });
              }
            }
          }
        }
      }
      if (writeOps.length) {
        try { await Lead.bulkWrite(writeOps, { ordered: false }); } catch {}
      }
      const result = { accountId, duplicates, imported, registeredIds: Array.from(registeredIds) };
      return reply.send(result);
    } catch (error: any) {
      return reply.code(400).send({ error: error?.message ?? "Lookup failed" });
    }
  });

async function ensureIndexes() {
  await Promise.all([
    Organization.createIndexes(),
    TelegramAccount.createIndexes(),
    Lead.createIndexes(),
    DuplicateLog.createIndexes(),
    QuickReplyTemplate.createIndexes()
  ]);
}

if (env.ENSURE_INDEXES) {
  try {
    await ensureIndexes();
    app.log.info("MongoDB indexes ensured");
  } catch (error) {
    app.log.error({ err: error }, "MongoDB index creation failed");
    // Uniqueness (especially lead identity) is a correctness requirement; do not
    // run a production API that silently lost its indexes.
    if (env.IS_PRODUCTION) throw error;
  }
}

// Older leads predate normalised identity keys and per-account contacts.
async function backfillLeads() {
  const cursor = Lead.find({ $or: [{ usernameNorm: { $exists: false } }, { phoneNorm: { $exists: false } }] }).cursor();
  let batch: any[] = [];
  const flush = async () => { if (batch.length) { await Lead.bulkWrite(batch); batch = []; } };
  for await (const lead of cursor) {
    const usernameNorm = normUsername(lead.telegramUsername);
    const phoneNorm = normPhone(lead.phoneNumber);
    const contacts = effectiveContacts(lead as any);
    batch.push({ updateOne: { filter: { _id: lead._id }, update: { $set: { usernameNorm, phoneNorm, ...(lead.contacts?.length ? {} : { contacts }) } } } });
    if (batch.length >= 500) await flush();
  }
  await flush();
}
await backfillLeads().catch(error => app.log.error(error, "Lead backfill failed"));

async function backfillAccountPhones() {
  const cursor = TelegramAccount.find({ $or: [{ phoneNorm: { $exists: false } }, { phoneNorm: "" }] }).cursor();
  let batch: any[] = [];
  const flush = async () => { if (batch.length) { await TelegramAccount.bulkWrite(batch); batch = []; } };
  for await (const account of cursor) {
    const phoneNorm = normPhone((account as any).phoneNumber);
    if (!phoneNorm) continue;
    batch.push({ updateOne: { filter: { _id: (account as any)._id }, update: { $set: { phoneNorm } } } });
    if (batch.length >= 500) await flush();
  }
  await flush();
}
await backfillAccountPhones().catch(error => app.log.error(error, "Account phone backfill failed"));

if (env.IS_PRODUCTION && env.BETTER_AUTH_URL.startsWith("http://")) {
  app.log.warn(
    "BETTER_AUTH_URL is not HTTPS. Sessions and bearer tokens will travel in clear text; terminate TLS at the proxy and use an https:// public URL."
  );
}

const isVercel = !!process.env.VERCEL;

if (!isVercel) {
  await app.listen({ port: env.PORT, host: env.HOST });
  app.log.info(
    { port: env.PORT, host: env.HOST, environment: env.NODE_ENV, ownerRegistration: env.ALLOW_OWNER_REGISTRATION },
    "OKSCRM API listening"
  );

  // Graceful shutdown so a deploy/restart drains in-flight requests.
  let shuttingDown = false;
  async function shutdown(signal: string, exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info(`Received ${signal}; shutting down`);
    const force = setTimeout(() => {
      app.log.error("Shutdown timed out; forcing exit");
      process.exit(1);
    }, env.SHUTDOWN_TIMEOUT_MS);
    force.unref();
    try { await app.close(); } catch (error) { app.log.error({ err: error }, "Error closing HTTP server"); }
    try { await mongoose.connection.close(); } catch {}
    try { await mongoClient.close(); } catch {}
    clearTimeout(force);
    process.exit(exitCode);
  }
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("unhandledRejection", (reason) => {
    app.log.error({ err: reason }, "Unhandled promise rejection");
  });
  process.on("uncaughtException", (error) => {
    app.log.fatal({ err: error }, "Uncaught exception");
    void shutdown("uncaughtException", 1);
  });
}

// Vercel serverless handler (no persistent server / no websockets).
export default async function handler(req: any, res: any) {
  await app.ready();
  app.server.emit("request", req, res);
}
