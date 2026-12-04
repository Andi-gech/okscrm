import "dotenv/config";
import mongoose from "mongoose";
import { MongoClient } from "mongodb";
import { createAuth } from "./auth.js";
import { env } from "./env.js";
import { Organization } from "./models/index.js";

const name = process.env.SEED_OWNER_NAME ?? "Workspace Owner";
const username = process.env.SEED_OWNER_USERNAME?.trim().toLowerCase();
const password = process.env.SEED_OWNER_PASSWORD;
const organizationName = process.env.SEED_ORG_NAME ?? "My Real Estate Office";
if (!username || !password || password.length < 12) {
  throw new Error("Set SEED_OWNER_USERNAME and SEED_OWNER_PASSWORD (12+ chars).");
}
if (!/^[a-zA-Z0-9_.]{3,32}$/.test(username)) {
  throw new Error("SEED_OWNER_USERNAME must be 3-32 letters, numbers, dots or underscores.");
}

await mongoose.connect(env.MONGODB_URI, { serverSelectionTimeoutMS: env.MONGO_SERVER_SELECTION_TIMEOUT_MS });
const client = new MongoClient(env.MONGODB_URI, { serverSelectionTimeoutMS: env.MONGO_SERVER_SELECTION_TIMEOUT_MS });
await client.connect();
const auth = createAuth(client.db());
const org = await Organization.create({ name: organizationName, ownerUserId: "pending" });
try {
  const result = await auth.api.signUpEmail({
    body: {
      name,
      email: `${username}@okscrm.invalid`,
      password,
      username,
      orgId: org._id.toString(),
      role: "OWNER"
    },
    asResponse: false
  });
  org.ownerUserId = result.user.id;
  await org.save();
  console.log(`Created owner ${username} for ${organizationName}`);
} catch (error) {
  await Organization.deleteOne({ _id: org._id });
  throw error;
} finally {
  await client.close();
  await mongoose.disconnect();
}