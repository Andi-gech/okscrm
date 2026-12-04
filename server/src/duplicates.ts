// Pure helpers for duplicate-client detection. Kept free of database access so the
// rules can be unit-tested on their own.

export type Contact = {
  accountId: unknown;
  agentId: string;
  agentName?: string;
  accountTelegramUserId?: string;
  accountUsername?: string;
  accountPhoneNumber?: string;
};
export type DuplicateKind = "NONE" | "OTHER_AGENT" | "SAME_AGENT_OTHER_ACCOUNT";

export const normUsername = (value?: string | null): string =>
  (value ?? "").trim().replace(/^@/, "").toLowerCase();

// Short numbers are not a reliable identity, so they never match.
export const normPhone = (value?: string | null): string => {
  const digits = (value ?? "").replace(/\D/g, "");
  return digits.length >= 7 ? digits : "";
};

// Telegram user ids are numeric. Anything else coming from the URL is a @username route.
export const isNumericId = (value: string): boolean => /^\d{3,20}$/.test(value);

export function effectiveContacts(lead: {
  contacts?: Contact[];
  claimedViaAccountId?: unknown;
  claimedByAgentId?: string;
  claimedByAgentName?: string;
}): Contact[] {
  const contacts = [...(lead.contacts ?? [])];
  // Leads created before per-account tracking only know the account they were claimed through.
  if (!contacts.length && lead.claimedViaAccountId) {
    contacts.push({
      accountId: lead.claimedViaAccountId,
      agentId: lead.claimedByAgentId ?? "",
      agentName: lead.claimedByAgentName
    });
  }
  return contacts;
}

export function classify(
  lead: { claimedByAgentId: string } & Parameters<typeof effectiveContacts>[0],
  userId: string,
  accountId?: string,
  // CRM accounts that are actually the same Telegram login (the same session
  // added twice). Their chats are identical, so they must count as one account
  // when deciding whether a client was touched from "another" account.
  sameLoginAccountIds: Iterable<string> = []
): { kind: DuplicateKind; otherContacts: Contact[] } {
  if (lead.claimedByAgentId !== userId) {
    return { kind: "OTHER_AGENT", otherContacts: effectiveContacts(lead) };
  }
  if (!accountId) return { kind: "NONE", otherContacts: [] };
  const sameLogin = new Set<string>(Array.from(sameLoginAccountIds, (id) => String(id)));
  sameLogin.add(String(accountId));
  const otherContacts = effectiveContacts(lead).filter(c => !sameLogin.has(String(c.accountId)));
  return { kind: otherContacts.length ? "SAME_AGENT_OTHER_ACCOUNT" : "NONE", otherContacts };
}
