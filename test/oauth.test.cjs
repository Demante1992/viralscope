const test = require("node:test");
const assert = require("node:assert/strict");

const {
  applyStripeCheckoutCompletion,
  buildOAuthAuthorizationUrl,
  checkoutBelongsToUser,
  mergeIdentityUsers,
  normalizeOAuthScopes,
  tiktokProfileFields
} = require("../netlify/functions/_shared/api-core.cjs")._test;

test("duplicate Identity accounts merge into the paid account", () => {
  const freeUser = {
    id: "free-user",
    identityId: "identity-1",
    email: "creator@example.com",
    name: "Creator",
    plan: "free",
    workspaceId: "workspace-free",
    connections: ["TikTok"],
    oauthTokens: { tiktok: { tokenStatus: "connected" } },
    createdAt: "2026-02-01T00:00:00.000Z"
  };
  const proUser = {
    id: "pro-user",
    email: "creator@example.com",
    name: "Creator",
    plan: "pro",
    workspaceId: "workspace-pro",
    connections: ["YouTube"],
    oauthTokens: { youtube: { tokenStatus: "connected" } },
    billing: { checkoutStatus: "complete", requestedPlan: "pro", checkoutSessionId: "cs_test_paid" },
    createdAt: "2026-01-01T00:00:00.000Z"
  };
  const db = {
    users: [freeUser, proUser],
    workspaces: [
      { id: "workspace-free", ownerId: "free-user", trackedUrls: [{ id: "url-1", url: "one" }] },
      { id: "workspace-pro", ownerId: "pro-user", trackedUrls: [{ id: "url-2", url: "two" }] }
    ],
    metricSnapshots: [{ workspaceId: "workspace-free" }],
    urlEvents: [],
    syncRuns: [],
    aiRuns: [],
    oauthStates: { state: { userId: "free-user" } },
    auditLog: []
  };

  const result = mergeIdentityUsers(db, { id: "identity-1", email: "creator@example.com" });
  assert.equal(result.user.id, "pro-user");
  assert.equal(result.user.plan, "pro");
  assert.deepEqual(result.user.connections.sort(), ["TikTok", "YouTube"]);
  assert.equal(Object.keys(result.user.oauthTokens).length, 2);
  assert.equal(db.users.length, 1);
  assert.equal(db.workspaces.length, 1);
  assert.equal(db.workspaces[0].trackedUrls.length, 2);
  assert.equal(db.metricSnapshots[0].workspaceId, "workspace-pro");
  assert.equal(db.oauthStates.state.userId, "pro-user");
});

test("completed test checkout upgrades its matching account", () => {
  const user = {
    id: "user-1",
    plan: "free",
    billing: { checkoutSessionId: "cs_test_1", requestedPlan: "pro" }
  };
  const db = { users: [user], auditLog: [] };
  const checkout = {
    id: "cs_test_1",
    livemode: false,
    customer: "cus_test_1",
    subscription: "sub_test_1",
    metadata: { userId: "user-1", plan: "pro", interval: "monthly" }
  };

  assert.equal(checkoutBelongsToUser(checkout, user), true);
  assert.equal(applyStripeCheckoutCompletion(db, checkout, user), true);
  assert.equal(user.plan, "pro");
  assert.equal(user.billing.mode, "test");
  assert.equal(user.billing.checkoutStatus, "complete");
});

test("checkout confirmation rejects a different account", () => {
  const user = { id: "user-2", billing: { checkoutSessionId: "cs_test_2" } };
  const checkout = { id: "cs_test_1", metadata: { userId: "user-1" } };
  assert.equal(checkoutBelongsToUser(checkout, user), false);
});

test("TikTok authorization uses client_key without client_id", () => {
  const url = new URL(buildOAuthAuthorizationUrl({
    provider: {
      authUrl: "https://www.tiktok.com/v2/auth/authorize/",
      scopes: ["user.info.basic", "video.list"],
      scopeSeparator: ","
    },
    slug: "tiktok",
    clientId: "test-client-key",
    redirectUri: "https://example.com/api/oauth/callback/tiktok",
    state: "test-state"
  }));

  assert.equal(url.searchParams.get("client_key"), "test-client-key");
  assert.equal(url.searchParams.has("client_id"), false);
  assert.equal(url.searchParams.get("scope"), "user.info.basic,video.list");
  assert.equal(url.searchParams.get("state"), "test-state");
});

test("TikTok basic scope requests only fields that basic scope grants", () => {
  assert.deepEqual(tiktokProfileFields(["user.info.basic", "video.list"]), [
    "open_id",
    "union_id",
    "avatar_url",
    "display_name"
  ]);
});

test("TikTok profile and statistics fields require their matching scopes", () => {
  const fields = tiktokProfileFields("user.info.basic,user.info.profile,user.info.stats");
  assert.equal(fields.includes("bio_description"), true);
  assert.equal(fields.includes("follower_count"), true);
});

test("OAuth scopes normalize comma and space separated responses", () => {
  assert.deepEqual(normalizeOAuthScopes("user.info.basic,video.list user.info.profile"), [
    "user.info.basic",
    "video.list",
    "user.info.profile"
  ]);
});
