import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, effectiveContacts, isNumericId, normPhone, normUsername } from "./duplicates.js";

test("normalises usernames and phones", () => {
  assert.equal(normUsername(" @Alice "), "alice");
  assert.equal(normUsername(undefined), "");
  assert.equal(normPhone("+251 911 234 567"), "251911234567");
  assert.equal(normPhone("12345"), "", "short phone numbers are not identities");
});

test("recognises numeric Telegram ids", () => {
  assert.equal(isNumericId("123456789"), true);
  assert.equal(isNumericId("12"), false);
  assert.equal(isNumericId("@username"), false);
});

test("falls back to the legacy claimed account as a contact", () => {
  const contacts = effectiveContacts({ claimedViaAccountId: "a1", claimedByAgentId: "u1", claimedByAgentName: "Agent" });
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0]?.accountId, "a1");
});

test("classifies another agent's lead", () => {
  const result = classify({ claimedByAgentId: "u2", claimedByAgentName: "Other", contacts: [] }, "u1", "a1");
  assert.equal(result.kind, "OTHER_AGENT");
});

test("classifies the same agent on a different account", () => {
  const lead = {
    claimedByAgentId: "u1",
    claimedByAgentName: "Agent",
    contacts: [{ accountId: "a1", agentId: "u1" }]
  };
  const result = classify(lead, "u1", "a2");
  assert.equal(result.kind, "SAME_AGENT_OTHER_ACCOUNT");
  assert.equal(result.otherContacts.length, 1);
});

test("treats the same agent and account as no duplicate", () => {
  const lead = {
    claimedByAgentId: "u1",
    claimedByAgentName: "Agent",
    contacts: [{ accountId: "a1", agentId: "u1" }]
  };
  assert.equal(classify(lead, "u1", "a1").kind, "NONE");
});

test("treats twin sessions of one Telegram login as a single account", () => {
  const lead = {
    claimedByAgentId: "u1",
    claimedByAgentName: "Agent",
    contacts: [{ accountId: "a1", agentId: "u1" }]
  };
  // a1 and a2 are the same login added twice: the contact from a1 is not
  // "another account" when the chat is viewed through a2.
  const twin = classify(lead, "u1", "a2", ["a1", "a2"]);
  assert.equal(twin.kind, "NONE");
  assert.equal(twin.otherContacts.length, 0);

  // A genuinely different login is still reported as a second account.
  const otherLogin = classify(lead, "u1", "a9", ["a2", "a9"]);
  assert.equal(otherLogin.kind, "SAME_AGENT_OTHER_ACCOUNT");
  assert.deepEqual(otherLogin.otherContacts.map((c) => String(c.accountId)), ["a1"]);

  // Ownership by another agent is unaffected by the login grouping.
  assert.equal(classify({ claimedByAgentId: "u2", claimedByAgentName: "Other", contacts: [] }, "u1", "a2", ["a1", "a2"]).kind, "OTHER_AGENT");
});