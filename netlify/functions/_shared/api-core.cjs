const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Readable } = require("stream");

const isNetlifyFunction = Boolean(process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME);
const root = path.resolve(__dirname, "../../..");
const dataDir = isNetlifyFunction ? path.join("/tmp", "viralscope") : path.join(root, "data");
const dbPath = path.join(dataDir, "db.json");
const port = Number(process.env.PORT || 4173);
const dbVersion = 6;
const appUrl = process.env.APP_URL || process.env.URL || process.env.DEPLOY_URL || `http://localhost:${port}`;
const blobStoreName = process.env.NETLIFY_BLOBS_STORE || "viralscope-data";
const blobDbKey = process.env.NETLIFY_BLOBS_DB_KEY || "db.json";
let blobReadFailed = false;
let dbDirty = false;

const planEntitlements = {
  free: {
    label: "Free",
    connectedAccounts: 0,
    trackedUrls: 5,
    aiAudits: 0,
    reports: 1,
    teamSeats: 1,
    features: ["manual_url_tracking", "basic_dashboard", "limited_discovery"]
  },
  pro: {
    label: "Pro",
    connectedAccounts: 8,
    trackedUrls: 50,
    aiAudits: 50,
    reports: 20,
    teamSeats: 1,
    features: ["oauth_connections", "scheduled_syncs", "ai_audits", "revenue_attribution", "reports", "alerts"]
  },
  studio: {
    label: "Studio",
    connectedAccounts: 25,
    trackedUrls: 250,
    aiAudits: 200,
    reports: 100,
    teamSeats: 8,
    features: ["oauth_connections", "scheduled_syncs", "ai_audits", "revenue_attribution", "reports", "alerts", "team_roles", "client_portal"]
  }
};

const stripePlanPriceEnv = {
  pro: "STRIPE_PRO_PRICE_ID",
  studio: "STRIPE_STUDIO_PRICE_ID"
};

const providerConfig = {
  youtube: {
    label: "YouTube",
    authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    clientIdEnv: "YOUTUBE_CLIENT_ID",
    clientSecretEnv: "YOUTUBE_CLIENT_SECRET",
    scopes: ["https://www.googleapis.com/auth/youtube.readonly", "https://www.googleapis.com/auth/yt-analytics.readonly"],
    authParams: { access_type: "offline", prompt: "consent", include_granted_scopes: "true" }
  },
  instagram: {
    label: "Instagram",
    authUrl: "https://www.facebook.com/v21.0/dialog/oauth",
    tokenUrl: "https://graph.facebook.com/v21.0/oauth/access_token",
    clientIdEnv: "META_CLIENT_ID",
    clientSecretEnv: "META_CLIENT_SECRET",
    scopeSeparator: ",",
    scopes: ["public_profile"],
    advancedScopes: ["pages_show_list", "pages_read_engagement", "instagram_basic", "instagram_manage_insights"]
  },
  facebook: {
    label: "Facebook",
    authUrl: "https://www.facebook.com/v21.0/dialog/oauth",
    tokenUrl: "https://graph.facebook.com/v21.0/oauth/access_token",
    clientIdEnv: "META_CLIENT_ID",
    clientSecretEnv: "META_CLIENT_SECRET",
    scopeSeparator: ",",
    scopes: ["public_profile"],
    advancedScopes: ["pages_show_list", "pages_read_engagement", "read_insights"]
  },
  tiktok: {
    label: "TikTok",
    authUrl: "https://www.tiktok.com/v2/auth/authorize/",
    tokenUrl: "https://open.tiktokapis.com/v2/oauth/token/",
    clientIdEnv: "TIKTOK_CLIENT_KEY",
    clientSecretEnv: "TIKTOK_CLIENT_SECRET",
    scopeSeparator: ",",
    scopes: ["user.info.basic", "video.list"]
  },
  twitch: {
    label: "Twitch",
    authUrl: "https://id.twitch.tv/oauth2/authorize",
    tokenUrl: "https://id.twitch.tv/oauth2/token",
    clientIdEnv: "TWITCH_CLIENT_ID",
    clientSecretEnv: "TWITCH_CLIENT_SECRET",
    scopes: ["channel:read:subscriptions", "analytics:read:games", "clips:edit"]
  },
  kick: {
    label: "Kick",
    authUrl: process.env.KICK_AUTH_URL || "https://kick.com/oauth/authorize",
    tokenUrl: process.env.KICK_TOKEN_URL || "https://kick.com/api/oauth/token",
    clientIdEnv: "KICK_CLIENT_ID",
    clientSecretEnv: "KICK_CLIENT_SECRET",
    scopes: ["user:read", "channel:read", "chat:read"]
  }
};

const tokenEncryptionSecret = process.env.TOKEN_ENCRYPTION_KEY || "viralscope-local-dev-token-key-change-before-production";

function providerCredentials(provider) {
  return {
    clientId: envValue(provider.clientIdEnv),
    clientSecret: envValue(provider.clientSecretEnv)
  };
}

function providerRedirectUri(slug) {
  return `${appUrl}/api/oauth/callback/${slug}`;
}

function normalizeOAuthScopes(value, fallback = []) {
  const values = Array.isArray(value) ? value : String(value || "").split(/[\s,]+/);
  const scopes = values.map((item) => String(item).trim()).filter(Boolean);
  return scopes.length ? Array.from(new Set(scopes)) : [...fallback];
}

function buildOAuthAuthorizationUrl({ provider, slug, clientId, redirectUri, state }) {
  const authUrl = new URL(provider.authUrl);
  authUrl.searchParams.set(slug === "tiktok" ? "client_key" : "client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", provider.scopes.join(provider.scopeSeparator || " "));
  authUrl.searchParams.set("state", state);
  Object.entries(provider.authParams || {}).forEach(([key, value]) => {
    authUrl.searchParams.set(key, value);
  });
  return authUrl.toString();
}

function ensureDb() {
  fs.mkdirSync(dataDir, { recursive: true });
  if (!fs.existsSync(dbPath)) {
    fs.writeFileSync(dbPath, JSON.stringify({ version: dbVersion, users: [], sessions: {}, oauthStates: {}, workspaces: [], metricSnapshots: [], urlEvents: [], syncRuns: [], aiRuns: [], waitlist: [], auditLog: [] }, null, 2));
  }
}

function defaultWorkspace(user) {
  return {
    id: user.workspaceId || crypto.randomUUID(),
    ownerId: user.id,
    name: `${user.name || "Creator"} workspace`,
    createdAt: new Date().toISOString(),
    settings: {
      timezone: "America/Chicago",
      brandName: "CommandCue",
      defaultCta: "Join the waitlist in my bio",
      aiTrainingAllowed: false,
      weeklyReport: "Monday morning"
    },
    trackedUrls: [],
    team: [{ userId: user.id, role: "owner", status: "active" }]
  };
}

function normalizeDb(db) {
  let changed = false;
  db.version = db.version || 1;
  db.users = Array.isArray(db.users) ? db.users : [];
  db.sessions = db.sessions || {};
  db.oauthStates = db.oauthStates || {};
  db.workspaces = Array.isArray(db.workspaces) ? db.workspaces : [];
  db.metricSnapshots = Array.isArray(db.metricSnapshots) ? db.metricSnapshots : [];
  db.urlEvents = Array.isArray(db.urlEvents) ? db.urlEvents : [];
  db.syncRuns = Array.isArray(db.syncRuns) ? db.syncRuns : [];
  db.aiRuns = Array.isArray(db.aiRuns) ? db.aiRuns : [];
  db.waitlist = Array.isArray(db.waitlist) ? db.waitlist : [];
  db.auditLog = Array.isArray(db.auditLog) ? db.auditLog : [];

  db.users.forEach((user) => {
    if (!user.createdAt) {
      user.createdAt = new Date().toISOString();
      changed = true;
    }
    if (!user.plan) {
      user.plan = "free";
      changed = true;
    }
    if (user.plan === "enterprise") {
      user.plan = "studio";
      changed = true;
    }
    if (!user.role) {
      user.role = "owner";
      changed = true;
    }
    if (!user.workspaceId) {
      user.workspaceId = crypto.randomUUID();
      changed = true;
    }
    if (!db.workspaces.some((workspace) => workspace.id === user.workspaceId)) {
      db.workspaces.push(defaultWorkspace(user));
      changed = true;
    }
  });

  if (db.version !== dbVersion) {
    db.version = dbVersion;
    changed = true;
  }
  return changed;
}

function readDb() {
  ensureDb();
  const db = JSON.parse(fs.readFileSync(dbPath, "utf8"));
  if (normalizeDb(db)) writeDb(db);
  return db;
}

function writeDb(db) {
  dbDirty = true;
  fs.writeFileSync(dbPath, JSON.stringify(db, null, 2));
}

async function loadDbFromBlob() {
  if (!isNetlifyFunction) return;
  fs.mkdirSync(dataDir, { recursive: true });
  blobReadFailed = false;
  try {
    const { getStore } = require("@netlify/blobs");
    const store = getStore({ name: blobStoreName, consistency: "strong" });
    const db = await store.get(blobDbKey, { type: "json" });
    if (db) {
      fs.writeFileSync(dbPath, JSON.stringify(db, null, 2));
      return;
    }
    const backup = await store.get(`${blobDbKey}.previous`, { type: "json" });
    if (backup) {
      fs.writeFileSync(dbPath, JSON.stringify(backup, null, 2));
      return;
    }
  } catch (error) {
    blobReadFailed = true;
    console.warn("Netlify Blobs read failed; using local function fallback.", error.message);
  }
  ensureDb();
}

async function saveDbToBlob() {
  if (!isNetlifyFunction || !fs.existsSync(dbPath)) return;
  if (!dbDirty) return;
  if (blobReadFailed) {
    console.warn("Skipping Netlify Blobs write because the read failed; preserving durable account data.");
    return;
  }
  try {
    const { getStore } = require("@netlify/blobs");
    const store = getStore({ name: blobStoreName, consistency: "strong" });
    const db = JSON.parse(fs.readFileSync(dbPath, "utf8"));
    await store.setJSON(`${blobDbKey}.previous`, db);
    await store.setJSON(blobDbKey, db);
    dbDirty = false;
  } catch (error) {
    console.warn("Netlify Blobs write failed; request completed without durable persistence.", error.message);
  }
}

const planRank = { free: 0, pro: 1, studio: 2 };

function billingRank(billing = {}) {
  const status = billing.checkoutStatus;
  if (["active", "trialing"].includes(status)) return 4;
  if (status === "complete") return 3;
  if (status === "open") return 2;
  return billing.checkoutSessionId ? 1 : 0;
}

function effectiveUserPlan(user) {
  const paidStatus = ["active", "trialing", "complete"].includes(user.billing?.checkoutStatus);
  const paidPlan = paidStatus && planEntitlements[user.billing?.requestedPlan] ? user.billing.requestedPlan : null;
  return (planRank[paidPlan] || 0) > (planRank[user.plan] || 0) ? paidPlan : user.plan || "free";
}

function mergeIdentityUsers(db, identityUser) {
  if (!identityUser?.id || !identityUser?.email) return null;
  const email = String(identityUser.email).trim().toLowerCase();
  const candidates = db.users.filter((item) => item.identityId === identityUser.id || String(item.email || "").trim().toLowerCase() === email);
  if (!candidates.length) return null;

  const canonical = [...candidates].sort((left, right) => {
    const planDifference = (planRank[effectiveUserPlan(right)] || 0) - (planRank[effectiveUserPlan(left)] || 0);
    if (planDifference) return planDifference;
    const billingDifference = billingRank(right.billing) - billingRank(left.billing);
    if (billingDifference) return billingDifference;
    return Number(right.identityId === identityUser.id) - Number(left.identityId === identityUser.id);
  })[0];
  const duplicateIds = new Set(candidates.filter((item) => item !== canonical).map((item) => item.id));
  const workspaceIds = new Set(candidates.map((item) => item.workspaceId).filter(Boolean));
  const targetWorkspaceId = canonical.workspaceId || crypto.randomUUID();
  const mergedPlan = candidates.reduce((best, item) => {
    const plan = effectiveUserPlan(item);
    return (planRank[plan] || 0) > (planRank[best] || 0) ? plan : best;
  }, "free");
  const changed = duplicateIds.size > 0
    || canonical.identityId !== identityUser.id
    || canonical.email !== email
    || canonical.authProvider !== "netlify-identity"
    || canonical.plan !== mergedPlan
    || Boolean(canonical.passwordHash);
  canonical.workspaceId = targetWorkspaceId;
  canonical.identityId = identityUser.id;
  canonical.email = email;
  canonical.authProvider = "netlify-identity";
  canonical.plan = mergedPlan;
  const billingOwner = [...candidates].sort((left, right) => billingRank(right.billing) - billingRank(left.billing))[0];
  canonical.billing = { ...(canonical.billing || {}), ...(billingOwner.billing || {}) };
  canonical.connections = Array.from(new Set(candidates.flatMap((item) => item.connections || [])));
  canonical.oauthTokens = candidates.reduce((tokens, item) => ({ ...tokens, ...(item.oauthTokens || {}) }), {});
  canonical.createdAt = candidates.map((item) => item.createdAt).filter(Boolean).sort()[0] || new Date().toISOString();
  delete canonical.passwordHash;

  let targetWorkspace = db.workspaces.find((workspace) => workspace.id === targetWorkspaceId);
  if (!targetWorkspace) {
    targetWorkspace = defaultWorkspace(canonical);
    db.workspaces.push(targetWorkspace);
  }
  const workspaces = db.workspaces.filter((workspace) => workspaceIds.has(workspace.id));
  const trackedUrls = workspaces.flatMap((workspace) => workspace.trackedUrls || []);
  targetWorkspace.ownerId = canonical.id;
  targetWorkspace.trackedUrls = Array.from(new Map(trackedUrls.map((item) => [item.id || item.url, item])).values());
  targetWorkspace.team = [{ userId: canonical.id, role: "owner", status: "active" }];
  db.workspaces = db.workspaces.filter((workspace) => !workspaceIds.has(workspace.id) || workspace.id === targetWorkspaceId);

  ["metricSnapshots", "urlEvents", "syncRuns", "aiRuns"].forEach((collection) => {
    (db[collection] || []).forEach((item) => {
      if (workspaceIds.has(item.workspaceId)) item.workspaceId = targetWorkspaceId;
      if (duplicateIds.has(item.userId)) item.userId = canonical.id;
    });
  });
  Object.values(db.oauthStates || {}).forEach((state) => {
    if (duplicateIds.has(state.userId)) state.userId = canonical.id;
  });
  (db.auditLog || []).forEach((entry) => {
    if (duplicateIds.has(entry.userId)) entry.userId = canonical.id;
  });
  db.users = db.users.filter((item) => !duplicateIds.has(item.id));
  return { user: canonical, merged: duplicateIds.size, changed };
}

function getSession(db, identityUser) {
  if (!identityUser?.id || !identityUser?.email) return null;
  const email = String(identityUser.email).trim().toLowerCase();
  const mergedIdentity = mergeIdentityUsers(db, identityUser);
  let user = mergedIdentity?.user || null;

  if (!user) {
    user = {
      id: crypto.randomUUID(),
      identityId: identityUser.id,
      name: identityUser.name || identityUser.userMetadata?.full_name || email.split("@")[0] || "Creator",
      email,
      plan: "free",
      role: "owner",
      workspaceId: crypto.randomUUID(),
      connections: [],
      oauthTokens: {},
      authProvider: "netlify-identity",
      createdAt: new Date().toISOString()
    };
    db.users.push(user);
    db.workspaces.push(defaultWorkspace(user));
    addAudit(db, user, "auth.identity_signup", { identityId: identityUser.id });
    writeDb(db);
  } else {
    let changed = Boolean(mergedIdentity?.changed);
    if (user.identityId !== identityUser.id) {
      user.identityId = identityUser.id;
      changed = true;
    }
    if (user.email !== email) {
      user.email = email;
      changed = true;
    }
    if (user.passwordHash) {
      delete user.passwordHash;
      changed = true;
    }
    if (user.authProvider !== "netlify-identity") {
      user.authProvider = "netlify-identity";
      changed = true;
    }
    if (!db.workspaces.some((workspace) => workspace.id === user.workspaceId)) {
      db.workspaces.push(defaultWorkspace(user));
      changed = true;
    }
    if (changed) {
      addAudit(db, user, "auth.identity_migrated", { identityId: identityUser.id });
      writeDb(db);
    }
  }

  return { sid: null, user, managed: true };
}

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": process.env.CORS_ORIGIN || appUrl,
    "Access-Control-Allow-Credentials": "true",
    ...extraHeaders
  });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1_000_000) req.destroy();
    });
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        req.destroy();
        reject(new Error("Request body too large."));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function publicUser(user) {
  const entitlements = planEntitlements[user.plan] || planEntitlements.free;
  const oauthStatus = Object.entries(user.oauthTokens || {}).map(([slug, token]) => ({
    provider: slug,
    label: providerConfig[slug]?.label || slug,
    connectedAt: token.connectedAt,
    expiresAt: token.expiresAt,
    tokenStatus: token.tokenStatus || "connected",
    scopes: token.scopes || [],
    profile: token.profile || null,
    latestContent: token.latestContent || []
  }));
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    plan: user.plan,
    role: user.role || "owner",
    workspaceId: user.workspaceId,
    entitlements,
    billing: publicBilling(user.billing),
    connections: user.connections || [],
    oauthStatus
  };
}

function publicBilling(billing = {}) {
  return {
    provider: billing.provider || "none",
    mode: billing.mode || "free",
    interval: billing.interval || null,
    checkoutStatus: billing.checkoutStatus || null,
    requestedPlan: billing.requestedPlan || null,
    customerId: billing.customerId ? "connected" : null,
    subscriptionId: billing.subscriptionId ? "connected" : null,
    upgradedAt: billing.upgradedAt || null,
    cancelledAt: billing.cancelledAt || null,
    currentPeriodEnd: billing.currentPeriodEnd || null
  };
}

function publicWorkspace(workspace) {
  if (!workspace) return null;
  return {
    id: workspace.id,
    name: workspace.name,
    createdAt: workspace.createdAt,
    settings: workspace.settings || {},
    trackedUrls: workspace.trackedUrls || [],
    team: (workspace.team || []).map((member) => ({ role: member.role, status: member.status }))
  };
}

function addAudit(db, user, action, detail = {}) {
  db.auditLog.unshift({
    id: crypto.randomUUID(),
    userId: user?.id || null,
    action,
    detail,
    createdAt: new Date().toISOString()
  });
  db.auditLog = db.auditLog.slice(0, 250);
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function compactNumber(value) {
  const number = Number(value || 0);
  if (number >= 1_000_000_000) return `${(number / 1_000_000_000).toFixed(1)}B`;
  if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(1)}M`;
  if (number >= 1_000) return `${(number / 1_000).toFixed(1)}K`;
  return String(Math.round(number));
}

function createMetricSnapshot({ workspaceId, platform, source = "manual", metrics = {}, profile = null, analyticsPreview = null, latestContent = [] }) {
  return {
    id: crypto.randomUUID(),
    workspaceId,
    platform,
    source,
    capturedAt: new Date().toISOString(),
    metrics: {
      views: numberOrNull(metrics.views),
      subscribers: numberOrNull(metrics.subscribers),
      followers: numberOrNull(metrics.followers),
      likes: numberOrNull(metrics.likes),
      comments: numberOrNull(metrics.comments),
      shares: numberOrNull(metrics.shares),
      watchTimeMinutes: numberOrNull(metrics.watchTimeMinutes),
      averageViewDuration: numberOrNull(metrics.averageViewDuration),
      clicks: numberOrNull(metrics.clicks),
      revenue: numberOrNull(metrics.revenue)
    },
    profile,
    analyticsPreview,
    latestContent
  };
}

function latestSnapshotsForWorkspace(db, workspaceId) {
  const latest = new Map();
  db.metricSnapshots
    .filter((snapshot) => snapshot.workspaceId === workspaceId)
    .sort((a, b) => new Date(b.capturedAt) - new Date(a.capturedAt))
    .forEach((snapshot) => {
      if (!latest.has(snapshot.platform)) latest.set(snapshot.platform, snapshot);
    });
  return Array.from(latest.values());
}

function summarizeMetrics(db, workspaceId) {
  const snapshots = latestSnapshotsForWorkspace(db, workspaceId);
  const totals = snapshots.reduce(
    (sum, snapshot) => {
      sum.views += snapshot.metrics.views || 0;
      sum.followers += snapshot.metrics.subscribers || snapshot.metrics.followers || 0;
      sum.engagements += (snapshot.metrics.likes || 0) + (snapshot.metrics.comments || 0) + (snapshot.metrics.shares || 0);
      sum.clicks += snapshot.metrics.clicks || 0;
      sum.revenue += snapshot.metrics.revenue || 0;
      return sum;
    },
    { views: 0, followers: 0, engagements: 0, clicks: 0, revenue: 0 }
  );
  return {
    totals,
    display: {
      views: compactNumber(totals.views),
      followers: compactNumber(totals.followers),
      engagements: compactNumber(totals.engagements),
      clicks: compactNumber(totals.clicks),
      revenue: `$${compactNumber(totals.revenue)}`
    },
    latest: snapshots,
    history: db.metricSnapshots
      .filter((snapshot) => snapshot.workspaceId === workspaceId)
      .sort((a, b) => new Date(a.capturedAt) - new Date(b.capturedAt))
      .slice(-90)
  };
}

function buildAiContext(db, user) {
  const workspace = db.workspaces.find((item) => item.id === user.workspaceId);
  const summary = summarizeMetrics(db, user.workspaceId);
  return {
    creator: { name: user.name, plan: user.plan },
    workspace: { name: workspace?.name || "Creator workspace", settings: workspace?.settings || {} },
    metrics: summary,
    recentSyncs: db.syncRuns.filter((item) => item.workspaceId === user.workspaceId).slice(0, 5),
    trackedUrls: workspace?.trackedUrls || [],
    recentClicks: db.urlEvents.filter((item) => item.workspaceId === user.workspaceId).slice(-25)
  };
}

function fallbackAiResult({ mode, question, action, context }) {
  const latestYouTube = context.metrics.latest.find((item) => item.platform === "YouTube");
  const views = context.metrics.display.views || "your current view baseline";
  const clicks = context.metrics.display.clicks || "your tracked clicks";
  const urlCount = context.trackedUrls.length;
  const deep = mode === "deep";
  const actionLabel = action || "channel_audit";
  return {
    summary: `${deep ? "Deep" : "Fast"} audit: CommandCue reviewed ${views} in recent platform signals, ${clicks} from owned paths, and ${urlCount} tracked URL${urlCount === 1 ? "" : "s"}. The strongest move is to turn the best-performing topic into a tighter content cluster with a clear conversion path.${question ? ` Focus question: "${question}".` : ""}`,
    recommendations: [
      {
        title: "Package the proven topic harder",
        body: latestYouTube
          ? `Use ${latestYouTube.profile?.title || "your YouTube channel"} data to create a sharper title promise, cleaner thumbnail, and first 15-second hook around the same audience pain.`
          : "Use the top demo topic as the anchor, then write one searchable YouTube title and two short-form hooks from the same idea."
      },
      {
        title: "Make the URL path obvious",
        body: urlCount
          ? "Move the highest-value tracked URL into the pinned comment, bio hub, and first description block so CommandCue can attribute more traffic."
          : "Add one tracked URL for the next upload so the AI can connect attention to clicks, leads, and sponsor proof."
      },
      {
        title: "Build one weekly repeatable system",
        body: "Publish one main video, cut three Shorts/Reels, schedule one live or community prompt, then compare lift score and URL clicks after 48 hours."
      }
    ],
    calendar: [
      { day: "Mon", title: "Short: the analytics signal creators miss", platform: "TikTok + Reels", status: "Ready" },
      { day: "Tue", title: "YouTube: your analytics are lying until you track this", platform: "YouTube", status: "Optimize title" },
      { day: "Thu", title: "Carousel: 5 signals sponsors actually care about", platform: "Instagram", status: "Draft" }
    ],
    report: {
      name: actionLabel === "report" ? "AI performance memo" : "AI channel audit",
      audience: "Creator",
      detail: "Summarizes traffic, clicks, packaging risks, content cluster ideas, and next best actions.",
      status: "Generated"
    },
    nextActions: [
      "Sync YouTube metrics before the next audit.",
      "Add one tracked URL to the next upload.",
      "Test the strongest title against the current baseline."
    ]
  };
}

function encryptionKey() {
  return crypto.createHash("sha256").update(tokenEncryptionSecret).digest();
}

function encryptValue(value) {
  if (value == null) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(value), "utf8"), cipher.final()]);
  return {
    alg: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    value: encrypted.toString("base64")
  };
}

function decryptValue(payload) {
  if (!payload || typeof payload === "string") return payload || null;
  const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(payload.iv, "base64"));
  decipher.setAuthTag(Buffer.from(payload.tag, "base64"));
  const decrypted = Buffer.concat([decipher.update(Buffer.from(payload.value, "base64")), decipher.final()]);
  return decrypted.toString("utf8");
}

function providerSlug(value) {
  return String(value || "").toLowerCase();
}

function redirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}

function envValue(name) {
  return String(process.env[name] || "").trim();
}

function stripeConfigured(plan) {
  return Boolean(envValue("STRIPE_SECRET_KEY") && envValue(stripePlanPriceEnv[plan]));
}

function stripeRequest(endpoint, params) {
  return new Promise((resolve, reject) => {
    const body = new URLSearchParams(params).toString();
    const request = https.request(
      {
        hostname: "api.stripe.com",
        path: endpoint,
        method: "POST",
        headers: {
          Authorization: `Bearer ${envValue("STRIPE_SECRET_KEY")}`,
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": Buffer.byteLength(body)
        }
      },
      (response) => {
        let data = "";
        response.on("data", (chunk) => {
          data += chunk;
        });
        response.on("end", () => {
          const parsed = data ? JSON.parse(data) : {};
          if (response.statusCode >= 400) {
            reject(new Error(parsed.error?.message || "Stripe request failed."));
            return;
          }
          resolve(parsed);
        });
      }
    );
    request.on("error", reject);
    request.write(body);
    request.end();
  });
}

function stripeGet(endpoint) {
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        hostname: "api.stripe.com",
        path: endpoint,
        method: "GET",
        headers: {
          Authorization: `Bearer ${envValue("STRIPE_SECRET_KEY")}`
        }
      },
      (response) => {
        let data = "";
        response.on("data", (chunk) => {
          data += chunk;
        });
        response.on("end", () => {
          const parsed = data ? JSON.parse(data) : {};
          if (response.statusCode >= 400) {
            const message = parsed.error?.message || "Stripe request failed.";
            reject(new Error(message.toLowerCase().includes("api key") ? `${message} Check STRIPE_SECRET_KEY in Netlify.` : message));
            return;
          }
          resolve(parsed);
        });
      }
    );
    request.on("error", reject);
    request.end();
  });
}

function httpsJson(urlString, options = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(urlString);
    const body = options.body || null;
    const request = https.request(
      {
        hostname: target.hostname,
        path: `${target.pathname}${target.search}`,
        method: options.method || "GET",
        headers: {
          ...(options.headers || {}),
          ...(body ? { "Content-Length": Buffer.byteLength(body) } : {})
        }
      },
      (response) => {
        let data = "";
        response.on("data", (chunk) => {
          data += chunk;
        });
        response.on("end", () => {
          const parsed = data ? JSON.parse(data) : {};
          if (response.statusCode >= 400) {
            reject(new Error(parsed.error_description || parsed.error?.message || parsed.error || "Provider request failed."));
            return;
          }
          resolve(parsed);
        });
      }
    );
    request.on("error", reject);
    if (body) request.write(body);
    request.end();
  });
}

function postJson(urlString, payload, headers = {}) {
  return httpsJson(urlString, {
    method: "POST",
    body: JSON.stringify(payload),
    headers: {
      "Content-Type": "application/json",
      ...headers
    }
  });
}

function postForm(urlString, params, headers = {}) {
  const body = new URLSearchParams(params).toString();
  return httpsJson(urlString, {
    method: "POST",
    body,
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      ...headers
    }
  });
}

async function exchangeOAuthCode(provider, slug, code, redirectUri) {
  const credentials = providerCredentials(provider);
  if (slug === "instagram" || slug === "facebook") {
    const url = new URL(provider.tokenUrl);
    url.searchParams.set("client_id", credentials.clientId);
    url.searchParams.set("client_secret", credentials.clientSecret);
    url.searchParams.set("code", code);
    url.searchParams.set("redirect_uri", redirectUri);
    return httpsJson(url.toString());
  }
  const params = {
    client_id: credentials.clientId,
    client_secret: credentials.clientSecret,
    code,
    redirect_uri: redirectUri,
    grant_type: "authorization_code"
  };
  if (slug === "tiktok") {
    params.client_key = params.client_id;
    delete params.client_id;
  }
  return postForm(provider.tokenUrl, params);
}

async function extendMetaAccessToken(provider, accessToken) {
  const credentials = providerCredentials(provider);
  if (!accessToken || !credentials.clientId || !credentials.clientSecret) return null;
  const url = new URL("https://graph.facebook.com/v21.0/oauth/access_token");
  url.searchParams.set("grant_type", "fb_exchange_token");
  url.searchParams.set("client_id", credentials.clientId);
  url.searchParams.set("client_secret", credentials.clientSecret);
  url.searchParams.set("fb_exchange_token", accessToken);
  return httpsJson(url.toString());
}

async function refreshOAuthAccessToken(provider, slug, encryptedRefreshToken) {
  if (!encryptedRefreshToken) {
    throw new Error(`${provider.label} needs to be reconnected because no refresh token is stored.`);
  }
  const credentials = providerCredentials(provider);
  if (!credentials.clientId || !credentials.clientSecret) {
    throw new Error(`${provider.label} OAuth credentials are missing in Netlify.`);
  }
  const params = {
    client_id: credentials.clientId,
    client_secret: credentials.clientSecret,
    refresh_token: decryptValue(encryptedRefreshToken),
    grant_type: "refresh_token"
  };
  if (slug === "tiktok") {
    params.client_key = params.client_id;
    delete params.client_id;
  }
  return postForm(provider.tokenUrl, params);
}

async function usableAccessToken(db, user, slug) {
  const provider = providerConfig[slug];
  const token = user.oauthTokens?.[slug];
  if (!provider || !token?.accessToken || token.tokenStatus === "reconnect_required") return null;
  const expiresSoon = token.expiresAt && Number(token.expiresAt) <= Date.now() + 90_000;
  if (!expiresSoon) return decryptValue(token.accessToken);
  const refreshed = await refreshOAuthAccessToken(provider, slug, token.refreshToken);
  if (!refreshed.access_token) {
    throw new Error(`${provider.label} token refresh did not return an access token.`);
  }
  const expiresAt = refreshed.expires_in ? Date.now() + Number(refreshed.expires_in) * 1000 : token.expiresAt;
  user.oauthTokens[slug] = {
    ...token,
    accessToken: encryptValue(refreshed.access_token),
    refreshToken: refreshed.refresh_token ? encryptValue(refreshed.refresh_token) : token.refreshToken,
    expiresAt,
    tokenType: refreshed.token_type || token.tokenType || "Bearer",
    tokenStatus: "refreshed",
    lastRefreshedAt: new Date().toISOString()
  };
  addAudit(db, user, "oauth.token_refreshed", { provider: slug });
  return refreshed.access_token;
}

async function fetchYouTubeProfile(accessToken) {
  const channelUrl = new URL("https://www.googleapis.com/youtube/v3/channels");
  channelUrl.searchParams.set("part", "snippet,statistics,contentDetails");
  channelUrl.searchParams.set("mine", "true");
  const channelData = await httpsJson(channelUrl.toString(), {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  const channel = channelData.items?.[0];
  if (!channel) return null;
  return {
    id: channel.id,
    title: channel.snippet?.title || "YouTube channel",
    handle: channel.snippet?.customUrl || null,
    thumbnail: channel.snippet?.thumbnails?.default?.url || null,
    subscribers: channel.statistics?.subscriberCount || null,
    views: channel.statistics?.viewCount || null,
    videos: channel.statistics?.videoCount || null,
    uploadsPlaylistId: channel.contentDetails?.relatedPlaylists?.uploads || null
  };
}

function parseIsoDurationSeconds(duration = "") {
  const match = String(duration).match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!match) return null;
  return Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0);
}

async function fetchYouTubeRecentContent(accessToken, profile) {
  if (!profile?.uploadsPlaylistId) return [];
  const playlistUrl = new URL("https://www.googleapis.com/youtube/v3/playlistItems");
  playlistUrl.searchParams.set("part", "snippet,contentDetails");
  playlistUrl.searchParams.set("playlistId", profile.uploadsPlaylistId);
  playlistUrl.searchParams.set("maxResults", "8");
  const playlistData = await httpsJson(playlistUrl.toString(), {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  const ids = (playlistData.items || [])
    .map((item) => item.contentDetails?.videoId)
    .filter(Boolean);
  if (!ids.length) return [];
  const videoUrl = new URL("https://www.googleapis.com/youtube/v3/videos");
  videoUrl.searchParams.set("part", "snippet,statistics,contentDetails,liveStreamingDetails");
  videoUrl.searchParams.set("id", ids.join(","));
  const videoData = await httpsJson(videoUrl.toString(), {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  return (videoData.items || []).map((video) => {
    const durationSeconds = parseIsoDurationSeconds(video.contentDetails?.duration);
    const isLive = Boolean(video.liveStreamingDetails);
    return {
      id: video.id,
      title: video.snippet?.title || "Untitled video",
      publishedAt: video.snippet?.publishedAt || null,
      thumbnail: video.snippet?.thumbnails?.medium?.url || video.snippet?.thumbnails?.default?.url || null,
      duration: video.contentDetails?.duration || null,
      durationSeconds,
      type: isLive ? "Live" : durationSeconds != null && durationSeconds <= 60 ? "Short" : "Video",
      views: numberOrNull(video.statistics?.viewCount),
      likes: numberOrNull(video.statistics?.likeCount),
      comments: numberOrNull(video.statistics?.commentCount)
    };
  });
}

async function fetchYouTubeTopVideoAnalytics(accessToken) {
  const end = new Date();
  const start = new Date(end.getTime() - 28 * 24 * 60 * 60 * 1000);
  const formatDate = (date) => date.toISOString().slice(0, 10);
  const analyticsUrl = new URL("https://youtubeanalytics.googleapis.com/v2/reports");
  analyticsUrl.searchParams.set("ids", "channel==MINE");
  analyticsUrl.searchParams.set("startDate", formatDate(start));
  analyticsUrl.searchParams.set("endDate", formatDate(end));
  analyticsUrl.searchParams.set("dimensions", "video");
  analyticsUrl.searchParams.set("metrics", "views,likes,comments,shares,estimatedMinutesWatched,averageViewDuration");
  analyticsUrl.searchParams.set("sort", "-views");
  analyticsUrl.searchParams.set("maxResults", "8");
  try {
    const data = await httpsJson(analyticsUrl.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    const columns = data.columnHeaders?.map((item) => item.name) || [];
    return (data.rows || []).map((row) => Object.fromEntries(columns.map((column, index) => [column, row[index]])));
  } catch (error) {
    return { error: error.message };
  }
}

async function fetchYouTubeAnalyticsPreview(accessToken) {
  const end = new Date();
  const start = new Date(end.getTime() - 28 * 24 * 60 * 60 * 1000);
  const formatDate = (date) => date.toISOString().slice(0, 10);
  const analyticsUrl = new URL("https://youtubeanalytics.googleapis.com/v2/reports");
  analyticsUrl.searchParams.set("ids", "channel==MINE");
  analyticsUrl.searchParams.set("startDate", formatDate(start));
  analyticsUrl.searchParams.set("endDate", formatDate(end));
  analyticsUrl.searchParams.set("metrics", "views,likes,comments,shares,estimatedMinutesWatched,averageViewDuration");
  try {
    const data = await httpsJson(analyticsUrl.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    return {
      range: `${formatDate(start)} to ${formatDate(end)}`,
      columns: data.columnHeaders?.map((item) => item.name) || [],
      totals: data.rows?.[0] || []
    };
  } catch (error) {
    return { range: `${formatDate(start)} to ${formatDate(end)}`, error: error.message };
  }
}

function graphUrl(pathname, accessToken, params = {}) {
  const url = new URL(`https://graph.facebook.com/v21.0/${pathname.replace(/^\//, "")}`);
  Object.entries(params).forEach(([key, value]) => {
    if (value != null) url.searchParams.set(key, value);
  });
  url.searchParams.set("access_token", accessToken);
  return url.toString();
}

function tiktokUrl(pathname, params = {}) {
  const url = new URL(`https://open.tiktokapis.com/v2/${pathname.replace(/^\//, "")}`);
  Object.entries(params).forEach(([key, value]) => {
    if (value != null) url.searchParams.set(key, value);
  });
  return url.toString();
}

function kickApiUrl(pathname, params = {}) {
  const base = envValue("KICK_API_BASE_URL") || "https://api.kick.com/public/v1";
  const url = new URL(`${base.replace(/\/$/, "")}/${pathname.replace(/^\//, "")}`);
  Object.entries(params).forEach(([key, value]) => {
    if (value != null) url.searchParams.set(key, value);
  });
  return url.toString();
}

function twitchApiHeaders(accessToken, extra = {}) {
  return {
    Authorization: `Bearer ${accessToken}`,
    "Client-Id": envValue("TWITCH_CLIENT_ID"),
    ...extra
  };
}

async function fetchMetaPages(accessToken) {
  const fields = [
    "id",
    "name",
    "access_token",
    "fan_count",
    "followers_count",
    "link",
    "picture{url}",
    "instagram_business_account{id,username,name,profile_picture_url,followers_count,media_count}"
  ].join(",");
  const data = await httpsJson(graphUrl("/me/accounts", accessToken, { fields, limit: 25 }));
  return data.data || [];
}

async function fetchMetaBasicProfile(accessToken, label = "Meta account") {
  const data = await httpsJson(graphUrl("/me", accessToken, { fields: "id,name,picture{url}" }));
  return {
    id: data.id,
    title: data.name || label,
    handle: null,
    thumbnail: data.picture?.data?.url || null,
    followers: null,
    likes: null
  };
}

function metaAdvancedAccessPreview(providerLabel, error) {
  return {
    range: "Basic Meta login connected",
    columns: ["profile_connected", "page_insights", "next_step"],
    totals: [1, 0, 1],
    error: `${providerLabel} profile login is connected. Page, post, and Instagram insights need Meta advanced access/app review before live metrics can sync.${error?.message ? ` Meta response: ${error.message}` : ""}`
  };
}

function metaPageProfile(page) {
  if (!page) return null;
  return {
    id: page.id,
    title: page.name || "Facebook Page",
    handle: page.link || null,
    thumbnail: page.picture?.data?.url || null,
    followers: numberOrNull(page.followers_count || page.fan_count),
    likes: numberOrNull(page.fan_count)
  };
}

function instagramProfileFromPage(page) {
  const account = page?.instagram_business_account;
  if (!account) return null;
  return {
    id: account.id,
    title: account.name || account.username || "Instagram account",
    handle: account.username ? `@${account.username}` : null,
    thumbnail: account.profile_picture_url || null,
    followers: numberOrNull(account.followers_count),
    mediaCount: numberOrNull(account.media_count),
    linkedPageId: page.id,
    linkedPageName: page.name || null
  };
}

async function fetchInstagramRecentMedia(pageAccessToken, profile) {
  if (!profile?.id || !pageAccessToken) return [];
  const fields = "id,caption,media_type,media_url,thumbnail_url,timestamp,like_count,comments_count,permalink";
  const data = await httpsJson(graphUrl(`/${profile.id}/media`, pageAccessToken, { fields, limit: 8 }));
  return (data.data || []).map((item) => ({
    id: item.id,
    title: item.caption ? item.caption.split(/\s+/).slice(0, 12).join(" ") : `${item.media_type || "Instagram"} post`,
    publishedAt: item.timestamp || null,
    thumbnail: item.thumbnail_url || item.media_url || null,
    type: item.media_type === "VIDEO" ? "Reel" : item.media_type || "Post",
    url: item.permalink || null,
    likes: numberOrNull(item.like_count),
    comments: numberOrNull(item.comments_count)
  }));
}

async function fetchFacebookRecentPosts(pageAccessToken, page) {
  if (!page?.id || !pageAccessToken) return [];
  const fields = "id,message,created_time,permalink_url,shares,likes.summary(true),comments.summary(true)";
  const data = await httpsJson(graphUrl(`/${page.id}/posts`, pageAccessToken, { fields, limit: 8 }));
  return (data.data || []).map((item) => ({
    id: item.id,
    title: item.message ? item.message.split(/\s+/).slice(0, 14).join(" ") : "Facebook Page post",
    publishedAt: item.created_time || null,
    type: "Post",
    url: item.permalink_url || null,
    likes: numberOrNull(item.likes?.summary?.total_count),
    comments: numberOrNull(item.comments?.summary?.total_count),
    shares: numberOrNull(item.shares?.count)
  }));
}

async function buildInstagramProviderProfile(accessToken) {
  let pages = [];
  try {
    pages = await fetchMetaPages(accessToken);
  } catch (error) {
    const profile = await fetchMetaBasicProfile(accessToken, "Instagram login");
    return {
      profile,
      analyticsPreview: metaAdvancedAccessPreview("Instagram", error),
      latestContent: []
    };
  }
  const page = pages.find((item) => item.instagram_business_account) || pages[0];
  const profile = instagramProfileFromPage(page);
  if (!profile) {
    const basicProfile = await fetchMetaBasicProfile(accessToken, "Instagram login");
    return {
      profile: basicProfile,
      analyticsPreview: {
        ...metaAdvancedAccessPreview("Instagram", null),
        linkedPage: page?.name || null,
        error: page
          ? "Meta login is connected, but this Facebook Page does not expose a linked Instagram Creator/Business account yet."
          : "Meta login is connected, but no managed Facebook Page was returned yet. Add Page permissions and app review for Instagram insights."
      },
      latestContent: []
    };
  }
  const latestContent = profile ? await fetchInstagramRecentMedia(page.access_token || accessToken, profile) : [];
  return {
    profile,
    analyticsPreview: {
      range: "Meta Graph connection",
      columns: ["followers", "media_count", "latest_media"],
      totals: [profile?.followers || 0, profile?.mediaCount || 0, latestContent.length],
      linkedPage: page?.name || null
    },
    latestContent
  };
}

async function buildFacebookProviderProfile(accessToken) {
  let pages = [];
  try {
    pages = await fetchMetaPages(accessToken);
  } catch (error) {
    const profile = await fetchMetaBasicProfile(accessToken, "Facebook login");
    return {
      profile,
      analyticsPreview: metaAdvancedAccessPreview("Facebook", error),
      latestContent: []
    };
  }
  const page = pages[0];
  const profile = metaPageProfile(page);
  if (!profile) {
    const basicProfile = await fetchMetaBasicProfile(accessToken, "Facebook login");
    return {
      profile: basicProfile,
      analyticsPreview: {
        ...metaAdvancedAccessPreview("Facebook", null),
        error: "Facebook login is connected, but no managed Page was returned yet. Add Page permissions and app review for Page insights."
      },
      latestContent: []
    };
  }
  const latestContent = profile ? await fetchFacebookRecentPosts(page.access_token || accessToken, page) : [];
  return {
    profile,
    analyticsPreview: {
      range: "Meta Graph connection",
      columns: ["followers", "page_likes", "latest_posts"],
      totals: [profile?.followers || 0, profile?.likes || 0, latestContent.length]
    },
    latestContent
  };
}

function tiktokProfileFields(scopes = []) {
  const granted = new Set(normalizeOAuthScopes(scopes));
  const fields = ["open_id", "union_id", "avatar_url", "display_name"];
  if (granted.has("user.info.profile")) {
    fields.push("bio_description", "profile_deep_link", "is_verified");
  }
  if (granted.has("user.info.stats")) {
    fields.push("follower_count", "following_count", "likes_count", "video_count");
  }
  return fields;
}

async function fetchTikTokProfile(accessToken, scopes = []) {
  const data = await httpsJson(tiktokUrl("/user/info/", {
    fields: tiktokProfileFields(scopes).join(",")
  }), {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  const user = data.data?.user || data.user || {};
  return {
    id: user.open_id || user.union_id || null,
    title: user.display_name || "TikTok account",
    handle: user.profile_deep_link || null,
    thumbnail: user.avatar_url || null,
    followers: numberOrNull(user.follower_count),
    likes: numberOrNull(user.likes_count),
    videos: numberOrNull(user.video_count),
    bio: user.bio_description || null,
    verified: Boolean(user.is_verified)
  };
}

async function fetchTikTokVideos(accessToken) {
  const data = await postJson(tiktokUrl("/video/list/", { fields: "id,title,cover_image_url,share_url,video_description,duration,create_time,view_count,like_count,comment_count,share_count" }), {
    max_count: 8
  }, {
    Authorization: `Bearer ${accessToken}`
  });
  const videos = data.data?.videos || data.videos || [];
  return videos.map((video) => ({
    id: video.id,
    title: video.title || video.video_description || "TikTok video",
    publishedAt: video.create_time ? new Date(Number(video.create_time) * 1000).toISOString() : null,
    thumbnail: video.cover_image_url || null,
    type: "Video",
    url: video.share_url || null,
    durationSeconds: numberOrNull(video.duration),
    views: numberOrNull(video.view_count),
    likes: numberOrNull(video.like_count),
    comments: numberOrNull(video.comment_count),
    shares: numberOrNull(video.share_count)
  }));
}

async function buildTikTokProviderProfile(accessToken, scopes = []) {
  const profile = await fetchTikTokProfile(accessToken, scopes);
  let latestContent = [];
  let videoError = null;
  try {
    latestContent = await fetchTikTokVideos(accessToken);
  } catch (error) {
    videoError = error.message;
  }
  return {
    profile,
    analyticsPreview: {
      range: "TikTok connection",
      columns: ["followers", "likes", "videos", "latest_videos"],
      totals: [profile?.followers || 0, profile?.likes || 0, profile?.videos || 0, latestContent.length],
      error: videoError
    },
    latestContent
  };
}

async function fetchTwitchProfile(accessToken) {
  const data = await httpsJson("https://api.twitch.tv/helix/users", {
    headers: twitchApiHeaders(accessToken)
  });
  const user = data.data?.[0];
  if (!user) return null;
  return {
    id: user.id,
    title: user.display_name || user.login || "Twitch channel",
    handle: user.login ? `twitch.tv/${user.login}` : null,
    thumbnail: user.profile_image_url || null,
    views: numberOrNull(user.view_count),
    description: user.description || null
  };
}

async function fetchTwitchVideos(accessToken, profile) {
  if (!profile?.id) return [];
  const data = await httpsJson(`https://api.twitch.tv/helix/videos?user_id=${encodeURIComponent(profile.id)}&first=8&type=archive`, {
    headers: twitchApiHeaders(accessToken)
  });
  return (data.data || []).map((video) => ({
    id: video.id,
    title: video.title || "Twitch video",
    publishedAt: video.published_at || video.created_at || null,
    thumbnail: (video.thumbnail_url || "").replace("%{width}", "640").replace("%{height}", "360") || null,
    type: video.type === "archive" ? "Live" : video.type || "Video",
    url: video.url || null,
    views: numberOrNull(video.view_count),
    duration: video.duration || null
  }));
}

async function buildTwitchProviderProfile(accessToken) {
  const profile = await fetchTwitchProfile(accessToken);
  let latestContent = [];
  let videoError = null;
  try {
    latestContent = await fetchTwitchVideos(accessToken, profile);
  } catch (error) {
    videoError = error.message;
  }
  return {
    profile,
    analyticsPreview: {
      range: "Twitch channel connection",
      columns: ["channel_views", "latest_videos"],
      totals: [profile?.views || 0, latestContent.length],
      error: videoError
    },
    latestContent
  };
}

async function buildKickProviderProfile(accessToken) {
  const headers = { Authorization: `Bearer ${accessToken}` };
  try {
    const data = await httpsJson(kickApiUrl("/users"), { headers });
    const user = Array.isArray(data.data) ? data.data[0] : data.data || data.user || data;
    const profile = {
      id: user?.user_id || user?.id || user?.slug || null,
      title: user?.name || user?.username || user?.slug || "Kick channel",
      handle: user?.slug ? `kick.com/${user.slug}` : user?.username || null,
      thumbnail: user?.profile_picture || user?.profile_pic || user?.avatar || null,
      followers: numberOrNull(user?.followers_count || user?.followers)
    };
    return {
      profile,
      analyticsPreview: {
        range: "Kick connection",
        columns: ["followers", "latest_content"],
        totals: [profile.followers || 0, 0]
      },
      latestContent: []
    };
  } catch (error) {
    return {
      profile: { id: null, title: "Kick connected", handle: null, thumbnail: null },
      analyticsPreview: {
        range: "Kick OAuth connected",
        columns: ["profile_connected", "api_access_pending"],
        totals: [1, 1],
        error: `Kick OAuth connected, but profile data is waiting on Kick API access or endpoint configuration. ${error.message}`
      },
      latestContent: []
    };
  }
}

function metricsFromProviderData(slug, providerData = {}) {
  const profile = providerData.profile || {};
  const latestContent = providerData.latestContent || [];
  const contentTotals = latestContent.reduce(
    (sum, item) => {
      sum.likes += numberOrNull(item.likes) || 0;
      sum.comments += numberOrNull(item.comments) || 0;
      sum.shares += numberOrNull(item.shares) || 0;
      sum.views += numberOrNull(item.views) || 0;
      return sum;
    },
    { likes: 0, comments: 0, shares: 0, views: 0 }
  );
  return {
    views: numberOrNull(profile.views) || contentTotals.views,
    subscribers: slug === "youtube" ? numberOrNull(profile.subscribers) : null,
    followers: slug === "youtube" ? null : numberOrNull(profile.followers),
    likes: contentTotals.likes || numberOrNull(profile.likes),
    comments: contentTotals.comments,
    shares: contentTotals.shares,
    clicks: null,
    revenue: null
  };
}

async function buildProviderProfile(slug, accessToken, options = {}) {
  if (slug === "youtube") {
    const profile = await fetchYouTubeProfile(accessToken);
    const [analyticsPreview, recentContent, topVideoAnalytics] = await Promise.all([
      fetchYouTubeAnalyticsPreview(accessToken),
      fetchYouTubeRecentContent(accessToken, profile),
      fetchYouTubeTopVideoAnalytics(accessToken)
    ]);
    const analyticsRows = Array.isArray(topVideoAnalytics) ? topVideoAnalytics : [];
    const analyticsByVideo = new Map(analyticsRows.map((row) => [row.video, row]));
    const latestContent = recentContent.map((item) => ({
      ...item,
      analytics: analyticsByVideo.get(item.id) || null
    }));
    return { profile, analyticsPreview, latestContent, topVideoAnalytics };
  }
  if (slug === "instagram") return buildInstagramProviderProfile(accessToken);
  if (slug === "facebook") return buildFacebookProviderProfile(accessToken);
  if (slug === "tiktok") return buildTikTokProviderProfile(accessToken, options.scopes || []);
  if (slug === "twitch") return buildTwitchProviderProfile(accessToken);
  if (slug === "kick") return buildKickProviderProfile(accessToken);
  return { profile: null, analyticsPreview: null, latestContent: [] };
}

function demoYouTubeSnapshot(workspaceId) {
  const views = 14_800_000 + Math.floor(Math.random() * 420_000);
  const subscribers = 412_000 + Math.floor(Math.random() * 8_000);
  const likes = 690_000 + Math.floor(Math.random() * 28_000);
  const comments = 72_000 + Math.floor(Math.random() * 4_000);
  const shares = 166_000 + Math.floor(Math.random() * 9_000);
  return createMetricSnapshot({
    workspaceId,
    platform: "YouTube",
    source: "demo-sync",
    metrics: {
      views,
      subscribers,
      likes,
      comments,
      shares,
      watchTimeMinutes: 2_400_000 + Math.floor(Math.random() * 110_000),
      averageViewDuration: 214
    },
    profile: {
      id: "youtube-demo",
      title: "Curiosity Below",
      handle: "@curiositybelow",
      subscribers: String(subscribers),
      views: String(views),
      videos: "184"
    },
    analyticsPreview: {
      range: "Demo 28 days",
      columns: ["views", "likes", "comments", "shares", "estimatedMinutesWatched", "averageViewDuration"],
      totals: [views, likes, comments, shares, 2_400_000, 214]
    },
    latestContent: [
      { id: "demo-1", title: "Analytics Are Lying", type: "Video", views: 1_800_000, likes: 92_000, comments: 8_400 },
      { id: "demo-2", title: "Creator Audit", type: "Live", views: 214_000, likes: 18_000, comments: 2_100 },
      { id: "demo-3", title: "Viral Signals", type: "Short", views: 928_000, likes: 74_000, comments: 5_900 },
      { id: "demo-4", title: "Sponsor Fix", type: "Video", views: 640_000, likes: 41_000, comments: 3_200 }
    ]
  });
}

async function syncYouTubeMetrics(db, user) {
  const token = user.oauthTokens?.youtube;
  let snapshot;
  let mode = "demo";
  if (token?.accessToken && token.tokenStatus !== "reconnect_required" && token.tokenStatus !== "exchange_failed") {
    let accessToken;
    let providerData;
    try {
      accessToken = await usableAccessToken(db, user, "youtube");
      providerData = await buildProviderProfile("youtube", accessToken);
    } catch (error) {
      if (user.oauthTokens?.youtube) {
        user.oauthTokens.youtube = {
          ...user.oauthTokens.youtube,
          tokenStatus: "reconnect_required",
          error: error.message,
          lastSyncFailedAt: new Date().toISOString()
        };
      }
      throw new Error(`YouTube sync needs reconnect: ${error.message}`);
    }
    const profile = providerData.profile || token.profile || {};
    const columns = providerData.analyticsPreview?.columns || [];
    const totals = providerData.analyticsPreview?.totals || [];
    const metricByColumn = Object.fromEntries(columns.map((column, index) => [column, totals[index]]));
    const currentToken = user.oauthTokens?.youtube || token;
    snapshot = createMetricSnapshot({
      workspaceId: user.workspaceId,
      platform: "YouTube",
      source: "oauth-sync",
      profile,
      analyticsPreview: providerData.analyticsPreview,
      latestContent: providerData.latestContent || [],
      metrics: {
        views: metricByColumn.views ?? profile.views,
        subscribers: profile.subscribers,
        likes: metricByColumn.likes,
        comments: metricByColumn.comments,
        shares: metricByColumn.shares,
        watchTimeMinutes: metricByColumn.estimatedMinutesWatched,
        averageViewDuration: metricByColumn.averageViewDuration
      }
    });
    user.oauthTokens.youtube = {
      ...currentToken,
      profile,
      analyticsPreview: providerData.analyticsPreview,
      latestContent: providerData.latestContent || [],
      topVideoAnalytics: providerData.topVideoAnalytics || [],
      lastSyncedAt: snapshot.capturedAt,
      tokenStatus: providerData.analyticsPreview?.error ? "partial_sync" : "synced"
    };
    mode = "oauth";
  } else {
    snapshot = demoYouTubeSnapshot(user.workspaceId);
  }
  db.metricSnapshots.push(snapshot);
  db.metricSnapshots = db.metricSnapshots.slice(-1000);
  const syncRun = {
    id: crypto.randomUUID(),
    workspaceId: user.workspaceId,
    platform: "YouTube",
    mode,
    status: "complete",
    snapshotId: snapshot.id,
    startedAt: snapshot.capturedAt,
    finishedAt: new Date().toISOString()
  };
  db.syncRuns.unshift(syncRun);
  db.syncRuns = db.syncRuns.slice(0, 250);
  addAudit(db, user, "sync.youtube", { mode, snapshotId: snapshot.id });
  return { snapshot, syncRun };
}

async function syncProviderMetrics(db, user, slug) {
  if (slug === "youtube") return syncYouTubeMetrics(db, user);
  const provider = providerConfig[slug];
  if (!provider) throw new Error("Provider is not configured.");
  const token = user.oauthTokens?.[slug];
  if (!token?.accessToken || token.tokenStatus === "reconnect_required" || token.tokenStatus === "exchange_failed") {
    throw new Error(`${provider.label} needs to be connected before sync.`);
  }
  let providerData;
  try {
    const accessToken = await usableAccessToken(db, user, slug);
    providerData = await buildProviderProfile(slug, accessToken, { scopes: token.scopes || [] });
  } catch (error) {
    user.oauthTokens[slug] = {
      ...token,
      tokenStatus: "reconnect_required",
      error: error.message,
      lastSyncFailedAt: new Date().toISOString()
    };
    throw new Error(`${provider.label} sync needs reconnect: ${error.message}`);
  }
  const currentToken = user.oauthTokens?.[slug] || token;
  const snapshot = createMetricSnapshot({
    workspaceId: user.workspaceId,
    platform: provider.label,
    source: "oauth-sync",
    profile: providerData.profile || token.profile || null,
    analyticsPreview: providerData.analyticsPreview,
    latestContent: providerData.latestContent || [],
    metrics: metricsFromProviderData(slug, providerData)
  });
  user.oauthTokens[slug] = {
    ...currentToken,
    profile: providerData.profile || currentToken.profile || null,
    analyticsPreview: providerData.analyticsPreview,
    latestContent: providerData.latestContent || [],
    lastSyncedAt: snapshot.capturedAt,
    tokenStatus: "synced"
  };
  db.metricSnapshots.push(snapshot);
  db.metricSnapshots = db.metricSnapshots.slice(-1000);
  const syncRun = {
    id: crypto.randomUUID(),
    workspaceId: user.workspaceId,
    platform: provider.label,
    mode: "oauth",
    status: "complete",
    snapshotId: snapshot.id,
    startedAt: snapshot.capturedAt,
    finishedAt: new Date().toISOString()
  };
  db.syncRuns.unshift(syncRun);
  db.syncRuns = db.syncRuns.slice(0, 250);
  addAudit(db, user, `sync.${slug}`, { mode: "oauth", snapshotId: snapshot.id });
  return { snapshot, syncRun };
}

function extractResponseText(response) {
  if (response.output_text) return response.output_text;
  const message = (response.output || []).find((item) => item.type === "message");
  return message?.content?.find((item) => item.type === "output_text")?.text || "";
}

async function generateAiResult({ mode, question, action, context }) {
  if (!process.env.OPENAI_API_KEY) {
    return { provider: "local", result: fallbackAiResult({ mode, question, action, context }) };
  }
  const prompt = [
    "You are CommandCue's AI growth coach for influencers and content creators.",
    "Use the provided analytics context. Return only valid JSON with keys: summary, recommendations, calendar, report, nextActions.",
    "recommendations must be an array of 3 objects with title and body.",
    "calendar must be an array of 3 objects with day, title, platform, status.",
    "report must have name, audience, detail, status.",
    `Mode: ${mode || "fast"}`,
    `Action: ${action || "channel_audit"}`,
    `Question: ${question || "Review the channel and recommend the next growth moves."}`,
    `Context JSON: ${JSON.stringify(context).slice(0, 12000)}`
  ].join("\n\n");
  try {
    const response = await postJson("https://api.openai.com/v1/responses", {
      model: process.env.OPENAI_MODEL || "gpt-4.1-mini",
      input: prompt
    }, {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`
    });
    const parsed = JSON.parse(extractResponseText(response));
    return { provider: "openai", responseId: response.id, result: parsed };
  } catch (error) {
    return {
      provider: "local-fallback",
      error: error.message,
      result: fallbackAiResult({ mode, question, action, context })
    };
  }
}

function saveAiRun(db, user, payload) {
  const run = {
    id: crypto.randomUUID(),
    workspaceId: user.workspaceId,
    userId: user.id,
    mode: payload.mode || "fast",
    action: payload.action || "channel_audit",
    question: payload.question || "",
    provider: payload.provider,
    responseId: payload.responseId || null,
    error: payload.error || null,
    result: payload.result,
    createdAt: new Date().toISOString()
  };
  db.aiRuns.unshift(run);
  db.aiRuns = db.aiRuns.slice(0, 250);
  addAudit(db, user, "ai.run_created", { runId: run.id, action: run.action, provider: run.provider });
  return run;
}

function verifyStripeSignature(rawBody, signatureHeader) {
  const secret = envValue("STRIPE_WEBHOOK_SECRET");
  if (!secret || !signatureHeader) return false;
  const parts = Object.fromEntries(signatureHeader.split(",").map((part) => {
    const [key, value] = part.split("=");
    return [key, value];
  }));
  const timestamp = parts.t;
  const expected = parts.v1;
  if (!timestamp || !expected) return false;
  const ageSeconds = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!Number.isFinite(ageSeconds) || ageSeconds > 300) return false;
  const signedPayload = `${timestamp}.${rawBody.toString("utf8")}`;
  const digest = crypto.createHmac("sha256", secret).update(signedPayload).digest("hex");
  const expectedBuffer = Buffer.from(expected, "hex");
  const digestBuffer = Buffer.from(digest, "hex");
  return expectedBuffer.length === digestBuffer.length && crypto.timingSafeEqual(expectedBuffer, digestBuffer);
}

function applyStripeCheckoutCompletion(db, sessionObject, preferredUser = null) {
  const userId = sessionObject.metadata?.userId || sessionObject.client_reference_id;
  const user = db.users.find((item) => item.id === userId)
    || (preferredUser?.billing?.checkoutSessionId === sessionObject.id ? preferredUser : null);
  if (!user) return false;
  const requestedPlan = sessionObject.metadata?.plan || user.billing?.requestedPlan;
  const plan = planEntitlements[requestedPlan] ? requestedPlan : "pro";
  user.plan = plan;
  user.billing = {
    provider: "stripe",
    mode: sessionObject.livemode ? "live" : "test",
    checkoutStatus: "complete",
    customerId: sessionObject.customer || user.billing?.customerId || null,
    subscriptionId: sessionObject.subscription || user.billing?.subscriptionId || null,
    checkoutSessionId: sessionObject.id,
    interval: sessionObject.metadata?.interval || user.billing?.interval || "monthly",
    upgradedAt: new Date().toISOString()
  };
  addAudit(db, user, "billing.checkout_completed", { plan, checkoutSessionId: sessionObject.id });
  return true;
}

function planFromStripeSubscription(subscription) {
  const metadataPlan = subscription.metadata?.plan;
  if (planEntitlements[metadataPlan]) return metadataPlan;
  const priceId = subscription.items?.data?.[0]?.price?.id;
  if (priceId && priceId === envValue("STRIPE_STUDIO_PRICE_ID")) return "studio";
  if (priceId && priceId === envValue("STRIPE_PRO_PRICE_ID")) return "pro";
  return "pro";
}

function applyStripeSubscriptionUpdate(db, subscription) {
  const userId = subscription.metadata?.userId;
  const user = db.users.find((item) => item.id === userId || item.billing?.subscriptionId === subscription.id || item.billing?.customerId === subscription.customer);
  if (!user) return false;
  const plan = planFromStripeSubscription(subscription);
  const activeStatuses = new Set(["active", "trialing"]);
  const inactiveStatuses = new Set(["canceled", "unpaid", "incomplete_expired"]);
  user.plan = activeStatuses.has(subscription.status) ? plan : inactiveStatuses.has(subscription.status) ? "free" : user.plan || "free";
  user.billing = {
    ...(user.billing || {}),
    provider: "stripe",
    mode: subscription.livemode ? "live" : "test",
    checkoutStatus: subscription.status,
    customerId: subscription.customer || user.billing?.customerId || null,
    subscriptionId: subscription.id,
    interval: subscription.metadata?.interval || user.billing?.interval || "monthly",
    currentPeriodEnd: subscription.current_period_end ? new Date(subscription.current_period_end * 1000).toISOString() : user.billing?.currentPeriodEnd || null,
    cancelledAt: subscription.canceled_at ? new Date(subscription.canceled_at * 1000).toISOString() : null,
    upgradedAt: user.billing?.upgradedAt || new Date().toISOString()
  };
  addAudit(db, user, "billing.subscription_updated", { subscriptionId: subscription.id, status: subscription.status, plan: user.plan });
  return true;
}

function checkoutBelongsToUser(checkoutSession, user) {
  if (!checkoutSession || !user) return false;
  const ownerId = checkoutSession.metadata?.userId || checkoutSession.client_reference_id;
  return ownerId === user.id || user.billing?.checkoutSessionId === checkoutSession.id;
}

async function reconcilePendingStripeCheckout(db, user) {
  const checkoutSessionId = user?.billing?.checkoutSessionId;
  const pending = user?.billing?.checkoutStatus === "open" || user?.billing?.mode === "checkout";
  if (!checkoutSessionId || !pending || !envValue("STRIPE_SECRET_KEY")) return false;
  const checkoutSession = await stripeGet(`/v1/checkout/sessions/${encodeURIComponent(checkoutSessionId)}`);
  if (!checkoutBelongsToUser(checkoutSession, user)) return false;
  if (checkoutSession.payment_status !== "paid" && checkoutSession.status !== "complete") return false;
  applyStripeCheckoutCompletion(db, checkoutSession, user);
  if (checkoutSession.subscription) {
    try {
      const subscription = await stripeGet(`/v1/subscriptions/${encodeURIComponent(checkoutSession.subscription)}`);
      applyStripeSubscriptionUpdate(db, subscription);
    } catch {
      // Checkout completion is sufficient to unlock the plan; webhooks can fill subscription details later.
    }
  }
  writeDb(db);
  return true;
}

async function handleApi(req, res, url, authContext = {}) {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": process.env.CORS_ORIGIN || appUrl,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS"
    });
    res.end();
    return;
  }

  const db = readDb();
  const session = getSession(db, authContext.identityUser);

  if (url.pathname === "/api/stripe/webhook" && req.method === "POST") {
    const rawBody = await readRawBody(req);
    if (!verifyStripeSignature(rawBody, req.headers["stripe-signature"])) {
      sendJson(res, 400, { error: "Invalid Stripe signature." });
      return;
    }
    let event;
    try {
      event = JSON.parse(rawBody.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "Invalid webhook payload." });
      return;
    }
    if (event.type === "checkout.session.completed") {
      applyStripeCheckoutCompletion(db, event.data.object);
      writeDb(db);
    }
    if (["customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted"].includes(event.type)) {
      applyStripeSubscriptionUpdate(db, event.data.object);
      writeDb(db);
    }
    if (event.type === "invoice.payment_failed") {
      const invoice = event.data.object;
      const user = db.users.find((item) => item.billing?.customerId === invoice.customer || item.billing?.subscriptionId === invoice.subscription);
      if (user) {
        user.billing = { ...(user.billing || {}), checkoutStatus: "payment_failed", lastPaymentFailedAt: new Date().toISOString() };
        addAudit(db, user, "billing.payment_failed", { invoiceId: invoice.id, subscriptionId: invoice.subscription });
        writeDb(db);
      }
    }
    sendJson(res, 200, { received: true });
    return;
  }

  if (url.pathname === "/api/me") {
    if (session) {
      try {
        await reconcilePendingStripeCheckout(db, session.user);
      } catch (error) {
        console.warn("Stripe checkout reconciliation failed.", error.message);
      }
    }
    const workspace = session ? db.workspaces.find((item) => item.id === session.user.workspaceId) : null;
    sendJson(res, 200, { user: session ? publicUser(session.user) : null, workspace: publicWorkspace(workspace) });
    return;
  }

  if (url.pathname === "/api/billing/plans" && req.method === "GET") {
    sendJson(res, 200, { plans: planEntitlements });
    return;
  }

  if (url.pathname === "/api/waitlist" && req.method === "POST") {
    const body = await readBody(req);
    const email = String(body.email || "").trim().toLowerCase();
    const name = String(body.name || "").trim();
    const channel = String(body.channel || "").trim();
    const platform = String(body.platform || "YouTube").trim();
    const goal = String(body.goal || "Grow faster").trim();
    if (!email.includes("@")) {
      sendJson(res, 400, { error: "Use a valid email to join the waitlist." });
      return;
    }
    const existing = db.waitlist.find((item) => item.email === email);
    if (existing) {
      existing.name = name || existing.name;
      existing.channel = channel || existing.channel;
      existing.platform = platform || existing.platform;
      existing.goal = goal || existing.goal;
      existing.updatedAt = new Date().toISOString();
      addAudit(db, null, "waitlist.updated", { email, platform });
      writeDb(db);
      sendJson(res, 200, { entry: existing, count: db.waitlist.length, message: "You're already on the waitlist. I updated your details." });
      return;
    }
    const entry = {
      id: crypto.randomUUID(),
      email,
      name,
      channel,
      platform,
      goal,
      source: String(body.source || "landing").slice(0, 80),
      createdAt: new Date().toISOString()
    };
    db.waitlist.unshift(entry);
    addAudit(db, null, "waitlist.created", { email, platform });
    writeDb(db);
    sendJson(res, 201, { entry, count: db.waitlist.length, message: "You're on the CommandCue waitlist." });
    return;
  }

  if (url.pathname === "/api/waitlist/stats" && req.method === "GET") {
    sendJson(res, 200, {
      count: db.waitlist.length,
      platforms: db.waitlist.reduce((acc, item) => {
        acc[item.platform] = (acc[item.platform] || 0) + 1;
        return acc;
      }, {})
    });
    return;
  }

  if (/^\/api\/auth\/(signup|login|recover|resume|logout)$/.test(url.pathname)) {
    sendJson(res, 410, { error: "This legacy authentication endpoint has been retired. Use CommandCue managed sign-in." });
    return;
  }

  if (url.pathname === "/api/auth/profile" && req.method === "POST") {
    if (!session) {
      sendJson(res, 401, { error: "Log in first." });
      return;
    }
    const body = await readBody(req);
    const name = String(body.name || "").trim();
    if (name.length < 2) {
      sendJson(res, 400, { error: "Creator name must be at least 2 characters." });
      return;
    }
    session.user.name = name;
    addAudit(db, session.user, "auth.profile_update", { name });
    writeDb(db);
    sendJson(res, 200, { user: publicUser(session.user) });
    return;
  }

  if (url.pathname === "/api/workspace" && req.method === "GET") {
    if (!session) {
      sendJson(res, 401, { error: "Log in first." });
      return;
    }
    const workspace = db.workspaces.find((item) => item.id === session.user.workspaceId);
    sendJson(res, 200, { workspace: publicWorkspace(workspace) });
    return;
  }

  if (url.pathname === "/api/workspace" && req.method === "POST") {
    if (!session) {
      sendJson(res, 401, { error: "Log in first." });
      return;
    }
    const body = await readBody(req);
    const workspace = db.workspaces.find((item) => item.id === session.user.workspaceId);
    if (!workspace) {
      sendJson(res, 404, { error: "Workspace not found." });
      return;
    }
    if (body.name) workspace.name = String(body.name).trim().slice(0, 80) || workspace.name;
    workspace.settings = {
      ...(workspace.settings || {}),
      ...(body.settings || {})
    };
    addAudit(db, session.user, "workspace.update", { workspaceId: workspace.id });
    writeDb(db);
    sendJson(res, 200, { workspace: publicWorkspace(workspace) });
    return;
  }

  if (url.pathname === "/api/metrics/summary" && req.method === "GET") {
    if (!session) {
      sendJson(res, 401, { error: "Log in first." });
      return;
    }
    sendJson(res, 200, summarizeMetrics(db, session.user.workspaceId));
    return;
  }

  if (url.pathname === "/api/data/health" && req.method === "GET") {
    if (!session) {
      sendJson(res, 401, { error: "Log in first." });
      return;
    }
    sendJson(res, 200, {
      mode: isNetlifyFunction ? "netlify-blobs" : "local-json",
      store: isNetlifyFunction ? `${blobStoreName}/${blobDbKey}` : "data/db.json",
      readHealthy: !blobReadFailed,
      backupKey: isNetlifyFunction ? `${blobDbKey}.previous` : null,
      counts: {
        users: db.users.length,
        workspaces: db.workspaces.length,
        sessions: Object.keys(db.sessions || {}).length,
        oauthStates: Object.keys(db.oauthStates || {}).length,
        metricSnapshots: db.metricSnapshots.length,
        syncRuns: db.syncRuns.length,
        trackedUrls: db.workspaces.find((item) => item.id === session.user.workspaceId)?.trackedUrls?.length || 0
      },
      currentUser: {
        id: session.user.id,
        email: session.user.email,
        plan: session.user.plan,
        connections: session.user.connections || [],
        oauthProviders: Object.keys(session.user.oauthTokens || {})
      }
    });
    return;
  }

  const syncProvider = url.pathname.match(/^\/api\/sync\/([^/]+)$/);
  if (syncProvider && req.method === "POST") {
    if (!session) {
      sendJson(res, 401, { error: "Log in first." });
      return;
    }
    const slug = providerSlug(syncProvider[1]);
    const provider = providerConfig[slug];
    if (!provider) {
      sendJson(res, 404, { error: "Provider is not configured." });
      return;
    }
    if (session.user.plan === "free") {
      sendJson(res, 402, { error: `${provider.label} metric sync is a Pro feature.`, upgradeRequired: true });
      return;
    }
    try {
      const result = await syncProviderMetrics(db, session.user, slug);
      writeDb(db);
      sendJson(res, 200, { ...result, summary: summarizeMetrics(db, session.user.workspaceId), user: publicUser(session.user) });
      return;
    } catch (error) {
      const syncRun = {
        id: crypto.randomUUID(),
        workspaceId: session.user.workspaceId,
        platform: provider.label,
        status: "failed",
        error: error.message,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString()
      };
      db.syncRuns.unshift(syncRun);
      addAudit(db, session.user, `sync.${slug}_failed`, { error: error.message });
      writeDb(db);
      sendJson(res, 502, { error: error.message, syncRun });
      return;
    }
  }

  if (url.pathname === "/api/urls" && req.method === "GET") {
    if (!session) {
      sendJson(res, 401, { error: "Log in first." });
      return;
    }
    const workspace = db.workspaces.find((item) => item.id === session.user.workspaceId);
    sendJson(res, 200, { urls: workspace?.trackedUrls || [] });
    return;
  }

  if (url.pathname === "/api/urls" && req.method === "POST") {
    if (!session) {
      sendJson(res, 401, { error: "Log in first." });
      return;
    }
    const body = await readBody(req);
    const rawUrl = String(body.url || "").trim();
    if (!rawUrl) {
      sendJson(res, 400, { error: "URL is required." });
      return;
    }
    const workspace = db.workspaces.find((item) => item.id === session.user.workspaceId);
    if (!workspace) {
      sendJson(res, 404, { error: "Workspace not found." });
      return;
    }
    const entitlements = planEntitlements[session.user.plan] || planEntitlements.free;
    workspace.trackedUrls = workspace.trackedUrls || [];
    if (workspace.trackedUrls.length >= entitlements.trackedUrls) {
      sendJson(res, 402, { error: `Your ${entitlements.label} plan supports ${entitlements.trackedUrls} tracked URLs.`, upgradeRequired: true });
      return;
    }
    const trackedUrl = {
      id: crypto.randomUUID(),
      url: rawUrl.replace(/^https?:\/\//, ""),
      source: String(body.source || "Manual").trim() || "Manual",
      createdAt: new Date().toISOString()
    };
    workspace.trackedUrls.unshift(trackedUrl);
    addAudit(db, session.user, "url.created", { urlId: trackedUrl.id });
    writeDb(db);
    sendJson(res, 201, { url: trackedUrl, urls: workspace.trackedUrls });
    return;
  }

  if (url.pathname === "/api/events/click" && req.method === "POST") {
    const body = await readBody(req);
    const workspaceId = String(body.workspaceId || session?.user?.workspaceId || "").trim();
    const urlId = String(body.urlId || "").trim();
    const urlValue = String(body.url || "").trim();
    if (!workspaceId || (!urlId && !urlValue)) {
      sendJson(res, 400, { error: "workspaceId plus urlId or url is required." });
      return;
    }
    const event = {
      id: crypto.randomUUID(),
      workspaceId,
      urlId: urlId || null,
      url: urlValue || null,
      source: String(body.source || "unknown").slice(0, 80),
      referrer: String(body.referrer || req.headers.referer || "").slice(0, 240),
      userAgent: String(req.headers["user-agent"] || "").slice(0, 240),
      createdAt: new Date().toISOString()
    };
    db.urlEvents.push(event);
    db.urlEvents = db.urlEvents.slice(-5000);
    const clickSnapshot = createMetricSnapshot({
      workspaceId,
      platform: "Website",
      source: "url-event",
      metrics: { clicks: db.urlEvents.filter((item) => item.workspaceId === workspaceId).length }
    });
    db.metricSnapshots.push(clickSnapshot);
    writeDb(db);
    sendJson(res, 201, { event });
    return;
  }

  if (url.pathname === "/api/ai/runs" && req.method === "GET") {
    if (!session) {
      sendJson(res, 401, { error: "Log in first." });
      return;
    }
    sendJson(res, 200, {
      runs: db.aiRuns.filter((run) => run.workspaceId === session.user.workspaceId).slice(0, 25)
    });
    return;
  }

  if (url.pathname === "/api/ai/coach" && req.method === "POST") {
    if (!session) {
      sendJson(res, 401, { error: "Log in first." });
      return;
    }
    const body = await readBody(req);
    const mode = body.mode === "deep" ? "deep" : "fast";
    if (mode === "deep" && session.user.plan === "free") {
      sendJson(res, 402, { error: "Deep AI channel audits are a Pro feature.", upgradeRequired: true });
      return;
    }
    const context = buildAiContext(db, session.user);
    const ai = await generateAiResult({
      mode,
      question: String(body.question || "").trim(),
      action: "channel_audit",
      context
    });
    const run = saveAiRun(db, session.user, { ...ai, mode, question: body.question, action: "channel_audit" });
    writeDb(db);
    sendJson(res, 200, { run, result: run.result, provider: run.provider });
    return;
  }

  if (url.pathname === "/api/ai/action" && req.method === "POST") {
    if (!session) {
      sendJson(res, 401, { error: "Log in first." });
      return;
    }
    const body = await readBody(req);
    const action = String(body.action || "title").trim();
    const proActions = new Set(["calendar", "competitors", "report", "launch"]);
    if (proActions.has(action) && session.user.plan === "free") {
      sendJson(res, 402, { error: "This AI action is a Pro feature.", upgradeRequired: true });
      return;
    }
    const context = buildAiContext(db, session.user);
    const ai = await generateAiResult({
      mode: body.mode === "deep" ? "deep" : "fast",
      question: String(body.question || `Create the best ${action} output for this creator.`).trim(),
      action,
      context
    });
    const run = saveAiRun(db, session.user, { ...ai, mode: body.mode || "fast", question: body.question || "", action });
    writeDb(db);
    sendJson(res, 200, { run, result: run.result, provider: run.provider });
    return;
  }

  if (url.pathname === "/api/billing/upgrade" && req.method === "POST") {
    if (!session) {
      sendJson(res, 401, { error: "Log in first." });
      return;
    }
    const body = await readBody(req);
    const requestedPlan = String(body.plan || "pro").toLowerCase();
    const plan = planEntitlements[requestedPlan] ? requestedPlan : "pro";
    if (plan === "free") {
      session.user.plan = "free";
      session.user.billing = { provider: "none", mode: "free", checkoutStatus: "not_required" };
      addAudit(db, session.user, "billing.free_selected", { feature: body.feature || null });
      writeDb(db);
      sendJson(res, 200, { user: publicUser(session.user), mode: "free" });
      return;
    }

    if (stripeConfigured(plan)) {
      const interval = body.interval === "yearly" ? "yearly" : "monthly";
      try {
        const checkoutSession = await stripeRequest("/v1/checkout/sessions", {
          mode: "subscription",
          success_url: `${appUrl}/?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: `${appUrl}/?checkout=cancelled`,
          customer_email: session.user.email,
          client_reference_id: session.user.id,
          "line_items[0][price]": envValue(stripePlanPriceEnv[plan]),
          "line_items[0][quantity]": "1",
          "metadata[userId]": session.user.id,
          "metadata[plan]": plan,
          "metadata[interval]": interval,
          "metadata[feature]": String(body.feature || ""),
          "subscription_data[metadata][userId]": session.user.id,
          "subscription_data[metadata][plan]": plan,
          "subscription_data[metadata][interval]": interval
        });
        session.user.billing = {
          provider: "stripe",
          mode: "checkout",
          interval,
          checkoutStatus: "open",
          checkoutSessionId: checkoutSession.id,
          requestedPlan: plan,
          requestedAt: new Date().toISOString()
        };
        addAudit(db, session.user, "billing.checkout_created", { plan, interval, checkoutSessionId: checkoutSession.id });
        writeDb(db);
        sendJson(res, 200, { checkoutUrl: checkoutSession.url, checkoutSessionId: checkoutSession.id, mode: "stripe" });
        return;
      } catch (error) {
        sendJson(res, 502, { error: error.message });
        return;
      }
    }

    session.user.plan = plan;
    session.user.billing = {
      provider: "stripe",
      mode: "prototype",
      interval: body.interval === "yearly" ? "yearly" : "monthly",
      upgradedAt: new Date().toISOString(),
      checkoutStatus: "simulated"
    };
    addAudit(db, session.user, "billing.upgrade_simulated", { plan, interval: session.user.billing.interval, feature: body.feature || null });
    writeDb(db);
    sendJson(res, 200, { user: publicUser(session.user) });
    return;
  }

  if (url.pathname === "/api/billing/portal" && req.method === "POST") {
    if (!session) {
      sendJson(res, 401, { error: "Log in first." });
      return;
    }
    const customerId = session.user.billing?.customerId;
    if (!envValue("STRIPE_SECRET_KEY") || !customerId) {
      sendJson(res, 200, { mode: "prototype", message: "Stripe customer portal needs a live Stripe customer." });
      return;
    }
    try {
      const portalSession = await stripeRequest("/v1/billing_portal/sessions", {
        customer: customerId,
        return_url: `${appUrl}/?billing=portal-return`
      });
      sendJson(res, 200, { portalUrl: portalSession.url, mode: "stripe" });
      return;
    } catch (error) {
      sendJson(res, 502, { error: error.message });
      return;
    }
  }

  if (url.pathname === "/api/billing/confirm" && req.method === "POST") {
    if (!session) {
      sendJson(res, 401, { error: "Log in first." });
      return;
    }
    const body = await readBody(req);
    const checkoutSessionId = String(body.sessionId || "").trim();
    if (!checkoutSessionId) {
      sendJson(res, 400, { error: "Checkout session ID is required." });
      return;
    }
    if (!envValue("STRIPE_SECRET_KEY")) {
      sendJson(res, 200, { user: publicUser(session.user), mode: "prototype" });
      return;
    }
    try {
      const checkoutSession = await stripeGet(`/v1/checkout/sessions/${encodeURIComponent(checkoutSessionId)}`);
      if (!checkoutBelongsToUser(checkoutSession, session.user)) {
        sendJson(res, 403, { error: "This checkout session belongs to a different account." });
        return;
      }
      if (checkoutSession.payment_status === "paid" || checkoutSession.status === "complete") {
        applyStripeCheckoutCompletion(db, checkoutSession, session.user);
        if (checkoutSession.subscription) {
          try {
            const subscription = await stripeGet(`/v1/subscriptions/${encodeURIComponent(checkoutSession.subscription)}`);
            applyStripeSubscriptionUpdate(db, subscription);
          } catch {
            // The checkout session itself is enough to unlock the account; subscription webhooks will fill details.
          }
        }
        writeDb(db);
      }
      const updatedUser = session.user;
      if (!updatedUser) {
        sendJson(res, 404, { error: "Checkout completed, but the matching CommandCue account was not found." });
        return;
      }
      const workspace = db.workspaces.find((item) => item.id === updatedUser.workspaceId);
      sendJson(res, 200, { user: publicUser(updatedUser), workspace: publicWorkspace(workspace), mode: "stripe", checkoutStatus: checkoutSession.status });
      return;
    } catch (error) {
      sendJson(res, 502, { error: error.message });
      return;
    }
  }

  if (url.pathname === "/api/launch/readiness" && req.method === "GET") {
    const providerStatus = Object.entries(providerConfig).map(([slug, provider]) => {
      const { clientId, clientSecret } = providerCredentials(provider);
      const hasClient = Boolean(clientId);
      const hasSecret = Boolean(clientSecret);
      return {
        slug,
        label: provider.label,
        configured: hasClient && hasSecret,
        status: hasClient && hasSecret ? "Credentials present" : "Needs credentials",
        redirectUri: providerRedirectUri(slug),
        requiredEnv: [provider.clientIdEnv, provider.clientSecretEnv],
        scopes: provider.scopes
      };
    });
    const stripeReady = Boolean(
      envValue("STRIPE_SECRET_KEY") &&
      envValue("STRIPE_WEBHOOK_SECRET") &&
      envValue("STRIPE_PRO_PRICE_ID") &&
      envValue("STRIPE_STUDIO_PRICE_ID")
    );
    const databaseMode = isNetlifyFunction ? "netlify-blobs" : path.basename(dbPath) === "db.json" ? "local-json" : "external";
    const tokenEncryptionReady = Boolean(envValue("TOKEN_ENCRYPTION_KEY"));
    const aiReady = Boolean(process.env.OPENAI_API_KEY);
    const checks = [
      { area: "Product prototype", score: 94, status: "Ready", detail: "Core UI, tabs, charts, Pro gating, onboarding, launch center, alerts, reports, and AI surfaces are demo-ready." },
      { area: "Authentication", score: 92, status: "Managed auth ready", detail: "Netlify Identity now owns login, email confirmation, password recovery, session refresh, and cross-tab sign-out. Enable Identity in the Netlify dashboard to activate it." },
      { area: "Stripe billing", score: stripeReady ? 78 : 64, status: stripeReady ? "Credentials present" : "Next build", detail: stripeReady ? "Stripe environment keys are present. Checkout sessions and webhooks still need final production testing." : "Paywall journey is designed. Production needs Stripe products, checkout sessions, webhooks, and customer portal." },
      { area: "OAuth providers", score: providerStatus.filter((item) => item.configured).length ? 74 : 56, status: "Provider setup", detail: `${providerStatus.filter((item) => item.configured).length}/${providerStatus.length} providers have credentials configured. YouTube and Meta now support real token exchange, encrypted storage, profile fetches, recent content, and metric snapshots.` },
      { area: "Data platform", score: databaseMode === "local-json" ? 58 : 82, status: databaseMode === "local-json" ? "Local only" : "Production database", detail: databaseMode === "local-json" ? "Prototype data persists locally. Launch needs a hosted database, backups, migrations, and event tables." : "External database mode is configured." },
      { area: "AI backend", score: aiReady ? 82 : 66, status: aiReady ? "Model configured" : "Local fallback", detail: aiReady ? "OpenAI Responses API is configured. Validate cost limits, logging policy, and prompt safety before launch." : "AI endpoints are live with deterministic local fallback. Add OPENAI_API_KEY for model-backed audits." },
      { area: "Landing and waitlist", score: db.waitlist.length ? 78 : 70, status: "Built", detail: `Public landing page and waitlist API are ready. Current waitlist count: ${db.waitlist.length}.` },
      { area: "Legal and trust", score: 46, status: "Needs owner", detail: "Privacy policy, terms, cookie notice, data deletion, AI disclosure, and OAuth scope explanations are required." }
    ];
    sendJson(res, 200, {
      checks,
      providerStatus,
      billing: {
        stripeReady,
        mode: stripeReady ? "configured" : "prototype",
        requiredEnv: ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRO_PRICE_ID", "STRIPE_STUDIO_PRICE_ID"].map((name) => ({
          name,
          configured: Boolean(envValue(name))
        }))
      },
      database: { mode: databaseMode, path: isNetlifyFunction ? `${blobStoreName}/${blobDbKey}` : "data/db.json" },
      security: { tokenEncryptionReady, tokenStorage: tokenEncryptionReady ? "env-key" : "local-dev-key" },
      ai: { ready: aiReady, provider: aiReady ? "openai" : "local" },
      waitlist: { count: db.waitlist.length },
      plans: planEntitlements
    });
    return;
  }

  const oauthStart = url.pathname.match(/^\/api\/oauth\/start\/([^/]+)$/);
  if (oauthStart && req.method === "GET") {
    if (!session) {
      sendJson(res, 401, { error: "Log in to connect accounts." });
      return;
    }
    if (!["pro", "studio"].includes(session.user.plan)) {
      sendJson(res, 402, { error: "OAuth account connections are a Pro feature.", upgradeRequired: true });
      return;
    }
    const slug = providerSlug(oauthStart[1]);
    const provider = providerConfig[slug];
    if (!provider) {
      sendJson(res, 404, { error: "Provider is not configured." });
      return;
    }
    const { clientId, clientSecret } = providerCredentials(provider);
    if (!clientId || !clientSecret) {
      if (isNetlifyFunction) {
        sendJson(res, 503, {
          error: `${provider.label} OAuth is not configured yet. Add ${provider.clientIdEnv} and ${provider.clientSecretEnv} in Netlify, then redeploy.`,
          setupRequired: true,
          provider: slug,
          requiredEnv: [provider.clientIdEnv, provider.clientSecretEnv],
          redirectUri: providerRedirectUri(slug)
        });
        return;
      }
      session.user.connections = Array.from(new Set([...(session.user.connections || []), provider.label]));
      session.user.oauthTokens = session.user.oauthTokens || {};
      session.user.oauthTokens[slug] = {
        connectedAt: new Date().toISOString(),
        tokenStatus: "demo_connected",
        scopes: provider.scopes,
        expiresAt: null,
        profile: { title: `${provider.label} demo account`, id: `${slug}-demo` },
        analyticsPreview: { range: "Demo mode", columns: [], totals: [] }
      };
      addAudit(db, session.user, "oauth.demo_connected", { provider: slug });
      writeDb(db);
      sendJson(res, 200, { demo: true, connected: provider.label, user: publicUser(session.user), message: "No provider credentials found, so demo OAuth was simulated." });
      return;
    }
    const state = crypto.randomBytes(18).toString("hex");
    db.oauthStates[state] = { userId: session.user.id, provider: slug, createdAt: Date.now() };
    writeDb(db);
    const redirectUri = providerRedirectUri(slug);
    const redirectUrl = buildOAuthAuthorizationUrl({ provider, slug, clientId, redirectUri, state });
    sendJson(res, 200, { redirectUrl });
    return;
  }

  if (url.pathname === "/api/oauth/status" && req.method === "GET") {
    if (!session) {
      sendJson(res, 401, { error: "Log in to view OAuth status." });
      return;
    }
    sendJson(res, 200, { providers: publicUser(session.user).oauthStatus });
    return;
  }

  const oauthDisconnect = url.pathname.match(/^\/api\/oauth\/disconnect\/([^/]+)$/);
  if (oauthDisconnect && req.method === "POST") {
    if (!session) {
      sendJson(res, 401, { error: "Log in first." });
      return;
    }
    const slug = providerSlug(oauthDisconnect[1]);
    const provider = providerConfig[slug];
    if (!provider) {
      sendJson(res, 404, { error: "Provider is not configured." });
      return;
    }
    session.user.oauthTokens = session.user.oauthTokens || {};
    delete session.user.oauthTokens[slug];
    session.user.connections = (session.user.connections || []).filter((item) => item !== provider.label);
    addAudit(db, session.user, "oauth.disconnected", { provider: slug });
    writeDb(db);
    sendJson(res, 200, { user: publicUser(session.user), disconnected: provider.label });
    return;
  }

  const oauthCallback = url.pathname.match(/^\/api\/oauth\/callback\/([^/]+)$/);
  if (oauthCallback && req.method === "GET") {
    const slug = providerSlug(oauthCallback[1]);
    const state = url.searchParams.get("state");
    const code = url.searchParams.get("code");
    const providerError = url.searchParams.get("error");
    const provider = providerConfig[slug];
    const stored = db.oauthStates[state];
    const stateExpired = !stored?.createdAt || Date.now() - Number(stored.createdAt) > 10 * 60 * 1000;
    if (!provider || !stored || stored.provider !== slug || stateExpired || providerError || !code) {
      if (state && stored) {
        delete db.oauthStates[state];
        writeDb(db);
      }
      const reason = providerError ? "denied" : stored && stateExpired ? "expired" : "invalid_callback";
      redirect(res, `/?oauth=failed&provider=${encodeURIComponent(slug || "platform")}&reason=${reason}`);
      return;
    }
    const user = db.users.find((item) => item.id === stored.userId);
    if (!user) {
      delete db.oauthStates[state];
      writeDb(db);
      redirect(res, "/?oauth=failed");
      return;
    }
    try {
      const redirectUri = providerRedirectUri(slug);
      const tokenResponse = await exchangeOAuthCode(provider, slug, code, redirectUri);
      if ((slug === "instagram" || slug === "facebook") && tokenResponse.access_token) {
        try {
          const longLived = await extendMetaAccessToken(provider, tokenResponse.access_token);
          if (longLived?.access_token) {
            tokenResponse.access_token = longLived.access_token;
            tokenResponse.expires_in = longLived.expires_in || tokenResponse.expires_in;
            tokenResponse.token_type = longLived.token_type || tokenResponse.token_type;
          }
        } catch {
          // Short-lived Meta tokens still work; a reconnect warning will appear when they expire.
        }
      }
      const accessToken = tokenResponse.access_token;
      const refreshToken = tokenResponse.refresh_token;
      if (!accessToken) throw new Error(`${provider.label} did not return an access token.`);
      const grantedScopes = normalizeOAuthScopes(tokenResponse.scope, provider.scopes);
      const expiresAt = tokenResponse.expires_in ? Date.now() + Number(tokenResponse.expires_in) * 1000 : null;
      const providerData = await buildProviderProfile(slug, accessToken, { scopes: grantedScopes });
      user.connections = Array.from(new Set([...(user.connections || []), provider.label]));
      user.oauthTokens = user.oauthTokens || {};
      user.oauthTokens[slug] = {
        connectedAt: new Date().toISOString(),
        tokenStatus: "connected",
        scopes: grantedScopes,
        expiresAt,
        refreshExpiresAt: tokenResponse.refresh_expires_in ? Date.now() + Number(tokenResponse.refresh_expires_in) * 1000 : null,
        providerUserId: tokenResponse.open_id || providerData.profile?.id || null,
        accessToken: encryptValue(accessToken),
        refreshToken: refreshToken ? encryptValue(refreshToken) : user.oauthTokens[slug]?.refreshToken || null,
        tokenType: tokenResponse.token_type || "Bearer",
        profile: providerData.profile,
        analyticsPreview: providerData.analyticsPreview,
        latestContent: providerData.latestContent || []
      };
      if (providerData.profile) {
        const snapshot = createMetricSnapshot({
          workspaceId: user.workspaceId,
          platform: provider.label,
          source: "oauth-connect",
          metrics: metricsFromProviderData(slug, providerData),
          profile: providerData.profile,
          analyticsPreview: providerData.analyticsPreview,
          latestContent: providerData.latestContent || []
        });
        db.metricSnapshots.push(snapshot);
        db.metricSnapshots = db.metricSnapshots.slice(-1000);
      }
      addAudit(db, user, "oauth.connected", { provider: slug, hasRefreshToken: Boolean(refreshToken) });
      delete db.oauthStates[state];
      writeDb(db);
      redirect(res, `/?oauth=connected&provider=${encodeURIComponent(slug)}`);
    } catch (error) {
      if (user) {
        user.oauthTokens = user.oauthTokens || {};
        user.oauthTokens[slug] = {
          connectedAt: new Date().toISOString(),
          tokenStatus: "exchange_failed",
          error: error.message,
          scopes: provider.scopes
        };
      }
      delete db.oauthStates[state];
      writeDb(db);
      redirect(res, `/?oauth=failed&provider=${encodeURIComponent(slug)}&reason=exchange`);
    }
    return;
  }

  sendJson(res, 404, { error: "Not found." });
}

function serveStatic(req, res, url) {
  if (url.pathname === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }
  let filePath = url.pathname === "/" ? path.join(root, "index.html") : path.join(root, decodeURIComponent(url.pathname));
  if (url.pathname === "/landing") filePath = path.join(root, "landing.html");
  if (url.pathname === "/app") filePath = path.join(root, "index.html");
  if (!filePath.startsWith(root)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp" };
    res.writeHead(200, { "Content-Type": types[ext] || "application/octet-stream" });
    res.end(data);
  });
}

function netlifyHeadersToNode(headers) {
  return Object.fromEntries([...headers.entries()].map(([key, value]) => [key.toLowerCase(), value]));
}

async function requestToNodeRequest(request) {
  const body = Buffer.from(await request.arrayBuffer());
  const req = Readable.from(body.length ? [body] : []);
  const url = new URL(request.url);
  req.method = request.method;
  req.url = `${url.pathname}${url.search}`;
  req.headers = netlifyHeadersToNode(request.headers);
  return req;
}

function createNodeResponse() {
  const headers = new Headers();
  let status = 200;
  let body = Buffer.alloc(0);
  const res = {
    setHeader(name, value) {
      if (Array.isArray(value)) {
        value.forEach((item) => headers.append(name, item));
        return;
      }
      headers.set(name, value);
    },
    writeHead(nextStatus, nextHeaders = {}) {
      status = nextStatus;
      Object.entries(nextHeaders).forEach(([name, value]) => {
        if (Array.isArray(value)) {
          value.forEach((item) => headers.append(name, item));
        } else {
          headers.set(name, value);
        }
      });
    },
    end(value = "") {
      body = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
      res.finished = true;
      res.resolve();
    },
    finished: false,
    resolve: null,
    promise: null
  };
  res.promise = new Promise((resolve) => {
    res.resolve = resolve;
  });
  return {
    res,
    async toResponse() {
      await res.promise;
      return new Response(body, { status, headers });
    }
  };
}

exports.handler = async (request, _context = {}, authContext = {}) => {
  dbDirty = false;
  await loadDbFromBlob();
  const req = await requestToNodeRequest(request);
  const { res, toResponse } = createNodeResponse();
  const url = new URL(request.url);
  try {
    await handleApi(req, res, url, authContext);
    const response = await toResponse();
    await saveDbToBlob();
    return response;
  } catch (error) {
    console.error(error);
    sendJson(res, 500, { error: "Server error." });
    const response = await toResponse();
    await saveDbToBlob();
    return response;
  }
};

exports._test = {
  applyStripeCheckoutCompletion,
  buildOAuthAuthorizationUrl,
  checkoutBelongsToUser,
  mergeIdentityUsers,
  normalizeOAuthScopes,
  tiktokProfileFields
};
