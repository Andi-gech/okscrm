import mongoose, { Schema, type InferSchemaType, type Model } from "mongoose";

const organizationSchema = new Schema({
  name: { type: String, required: true, trim: true, maxlength: 120 },
  ownerUserId: { type: String, required: true, index: true }
}, { timestamps: true });

organizationSchema.index({ name: 1 }, { unique: true });

const telegramAccountSchema = new Schema({
  orgId: { type: Schema.Types.ObjectId, ref: "Organization", required: true, index: true },
  label: { type: String, required: true, trim: true, maxlength: 80 },
  phoneNumber: { type: String, default: "" },
  // Digits-only phone, used to detect the same Telegram login added twice even
  // when the two sessions report the number in different formats.
  phoneNorm: { type: String, default: "" },
  telegramUsername: { type: String, default: "" },
  telegramName: { type: String, default: "" },
  // The real Telegram user id of the logged-in session. Used to recognise our own
  // sessions when they appear as a "client", and the same login added twice.
  telegramUserId: { type: String, default: "", index: true },
  duplicateOfAccountId: { type: Schema.Types.ObjectId, ref: "TelegramAccount", default: null },
  profilePhoto: { type: String, default: "" },
  proxyUrl: { type: String, default: "" },
  assignedAgentId: { type: String, default: null, index: true },
  status: { type: String, enum: ["ONLINE", "OFFLINE"], default: "OFFLINE" }
}, { timestamps: true });

telegramAccountSchema.index({ orgId: 1, telegramUserId: 1 });
telegramAccountSchema.index({ orgId: 1, assignedAgentId: 1, createdAt: -1 });
telegramAccountSchema.index({ orgId: 1, phoneNorm: 1 });

const leadContactSchema = new Schema({
  accountId: { type: Schema.Types.ObjectId, ref: "TelegramAccount", required: true },
  agentId: { type: String, required: true },
  agentName: { type: String, default: "" },
  // Snapshot of the Telegram session (account) that saw this client, so a scan
  // stores the client's Telegram user id together with the account's own
  // Telegram user id, username and phone number.
  accountTelegramUserId: { type: String, default: "" },
  accountUsername: { type: String, default: "" },
  accountPhoneNumber: { type: String, default: "" },
  firstSeenAt: { type: Date, default: Date.now },
  lastSeenAt: { type: Date, default: Date.now }
}, { _id: false });

const leadSchema = new Schema({
  orgId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
  telegramUserId: { type: String, required: true },
  telegramUsername: { type: String, default: "" },
  phoneNumber: { type: String, default: "" },
  // Normalised identity keys (lower-case username without "@", digits-only phone).
  usernameNorm: { type: String, default: "" },
  phoneNorm: { type: String, default: "" },
  // Every Telegram session (account) that has talked to this client.
  contacts: { type: [leadContactSchema], default: [] },
  clientName: { type: String, required: true, trim: true, maxlength: 160 },
  claimedByAgentId: { type: String, required: true, index: true },
  claimedByAgentName: { type: String, required: true },
  claimedViaAccountId: { type: Schema.Types.ObjectId, ref: "TelegramAccount" },
  isArchived: { type: Boolean, default: false },
  budget: { type: String, default: "" },
  preferredLocation: { type: String, default: "" },
  propertyType: { type: String, default: "" },
  chosenId: { type: String, default: "" },
  leadStage: { type: String, enum: ["NEW", "CONTACTED", "VIEWING", "NEGOTIATING", "CLOSED", "LOST"], default: "NEW" },
  notes: { type: String, default: "", maxlength: 10000 }
}, { timestamps: true });

leadSchema.index({ orgId: 1, telegramUserId: 1 }, { unique: true });
leadSchema.index({ orgId: 1, phoneNumber: 1 }, { sparse: true });
leadSchema.index({ orgId: 1, usernameNorm: 1 });
leadSchema.index({ orgId: 1, phoneNorm: 1 });
leadSchema.index({ orgId: 1, claimedByAgentId: 1, updatedAt: -1 });
leadSchema.index({ orgId: 1, leadStage: 1, isArchived: 1 });

const duplicateLogSchema = new Schema({
  orgId: { type: Schema.Types.ObjectId, required: true, index: true },
  leadId: { type: Schema.Types.ObjectId, ref: "Lead", required: true },
  attemptedByAgentId: { type: String, required: true },
  attemptedByAgentName: { type: String, required: true },
  attemptedAccountId: { type: Schema.Types.ObjectId, ref: "TelegramAccount" },
  // OTHER_AGENT: another agent owns the client.
  // SAME_AGENT_OTHER_ACCOUNT: same agent, but a different Telegram account already talked to the client.
  // ACCOUNT: the same Telegram login was added twice.
  kind: { type: String, enum: ["OTHER_AGENT", "SAME_AGENT_OTHER_ACCOUNT", "ACCOUNT"], default: "OTHER_AGENT" },
  subjectName: { type: String, default: "" },
  originalAgentName: { type: String, default: "" },
  originalAccountLabels: { type: [String], default: [] },
  detectedAt: { type: Date, default: Date.now }
});

// Supports the "was this lead already alerted in the last 10 minutes?" check
// and the recent-alerts dashboard query without scanning the whole org.
duplicateLogSchema.index({ orgId: 1, leadId: 1, attemptedByAgentId: 1, kind: 1, detectedAt: -1 });
duplicateLogSchema.index({ orgId: 1, detectedAt: -1 });

const quickReplyTemplateSchema = new Schema({
  orgId: { type: Schema.Types.ObjectId, required: true, index: true },
  title: { type: String, required: true, trim: true, maxlength: 100 },
  content: { type: String, required: true, maxlength: 5000 }
}, { timestamps: true });

quickReplyTemplateSchema.index({ orgId: 1, createdAt: -1 });

export const Organization: Model<any> = mongoose.models.Organization ?? mongoose.model("Organization", organizationSchema);
export const TelegramAccount: Model<any> = mongoose.models.TelegramAccount ?? mongoose.model("TelegramAccount", telegramAccountSchema);
export const Lead: Model<any> = mongoose.models.Lead ?? mongoose.model("Lead", leadSchema);
export const DuplicateLog: Model<any> = mongoose.models.DuplicateLog ?? mongoose.model("DuplicateLog", duplicateLogSchema);
export const QuickReplyTemplate: Model<any> = mongoose.models.QuickReplyTemplate ?? mongoose.model("QuickReplyTemplate", quickReplyTemplateSchema);

export type LeadDocument = InferSchemaType<typeof leadSchema>;
