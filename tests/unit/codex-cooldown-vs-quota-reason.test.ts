import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-cooldown-vs-quota-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "cooldown-vs-quota-test-secret";

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const quotaSnapshotsDb = await import("../../src/lib/db/quotaSnapshots.ts");
const quotaCache = await import("../../src/domain/quotaCache.ts");
const auth = await import("../../src/sse/services/auth.ts");

function futureIso(ms: number) {
  return new Date(Date.now() + ms).toISOString();
}

test.beforeEach(() => {
  core.resetDbInstance();
  quotaCache.__clearForTests();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

// Regression: one account genuinely out of weekly quota + one healthy account sidelined
// by a seconds-long transient cooldown (network blip) must report the *cooldown*, not the
// quota reset. Reporting quota made the wait-for-cooldown layer treat a retryable blip as
// quota_exhausted and give up instead of retrying ~5s later.
//
// Since v3.8.50 upstream covers the subset where the cooldown came from a transport status
// (502/503/504/507) via buildMixedAvailabilityError (#9708) — see the third test below.
// This case uses a non-transport error code, which still falls through to our branch.
test("mixed quota-blocked + transient-cooldown pool reports the cooldown, not the quota reset", async () => {
  const QUOTA_RESET_MS = 38 * 60 * 60 * 1000; // ~38h out, like a real weekly reset
  const COOLDOWN_MS = 5_000; // oauth transientCooldown

  const exhausted = (await providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: "codex-quota-exhausted",
    apiKey: null,
    accessToken: "exhausted-access",
    refreshToken: "exhausted-refresh",
    isActive: true,
    testStatus: "active",
    providerSpecificData: {},
  })) as { id: string };

  const coolingDown = (await providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: "codex-transient-cooldown",
    apiKey: null,
    accessToken: "cooldown-access",
    refreshToken: "cooldown-refresh",
    isActive: true,
    testStatus: "active",
    providerSpecificData: {},
  })) as { id: string };

  // Account A: weekly quota fully spent, resets in ~38h.
  quotaSnapshotsDb.saveQuotaSnapshot({
    provider: "codex",
    connection_id: exhausted.id,
    window_key: "session",
    remaining_percentage: 0,
    is_exhausted: 1,
    next_reset_at: futureIso(QUOTA_RESET_MS),
    window_duration_ms: null,
    raw_data: JSON.stringify({ source: "test" }),
  });

  // Account B: quota is fine, but it just failed with a network blip and is cooling down.
  await providersDb.updateProviderConnection(coolingDown.id, {
    rateLimitedUntil: futureIso(COOLDOWN_MS),
    testStatus: "unavailable",
    lastError: "terminated",
    errorCode: 500,
  });

  const result = await auth.getProviderCredentials("codex", null, null, "codex/gpt-5.6-terra");

  assert.equal(result.allRateLimited, true, "pool is empty, so the call must report as blocked");

  // The whole point: retryAfter must be the ~5s cooldown, not the ~38h quota reset.
  const retryAfterMs = new Date(result.retryAfter as string).getTime() - Date.now();
  assert.ok(
    retryAfterMs <= COOLDOWN_MS + 5_000,
    `retryAfter must track the transient cooldown, got ${Math.round(retryAfterMs / 1000)}s`
  );

  assert.equal(
    result.cooldownScope,
    "connection",
    "must carry connection-cooldown semantics so wait-for-cooldown retries"
  );
  assert.notEqual(
    result.lastError,
    "All codex accounts reached configured quota threshold",
    "must not mislabel a transient cooldown as quota exhaustion"
  );
});

// Guard the other direction: with no transient cooldown in play, a genuinely quota-blocked
// pool must still report the quota reset exactly as before.
test("pool blocked purely by quota still reports the quota threshold", async () => {
  const QUOTA_RESET_MS = 38 * 60 * 60 * 1000;

  const exhausted = (await providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: "codex-only-quota-blocked",
    apiKey: null,
    accessToken: "only-quota-access",
    refreshToken: "only-quota-refresh",
    isActive: true,
    testStatus: "active",
    providerSpecificData: {},
  })) as { id: string };

  quotaSnapshotsDb.saveQuotaSnapshot({
    provider: "codex",
    connection_id: exhausted.id,
    window_key: "session",
    remaining_percentage: 0,
    is_exhausted: 1,
    next_reset_at: futureIso(QUOTA_RESET_MS),
    window_duration_ms: null,
    raw_data: JSON.stringify({ source: "test" }),
  });

  const result = await auth.getProviderCredentials("codex", null, null, "codex/gpt-5.6-terra");

  assert.equal(result.allRateLimited, true);
  assert.equal(result.lastError, "All codex accounts reached configured quota threshold");
  assert.equal(result.lastErrorCode, 429);
});

// v3.8.50 (#9708): when the cooldown came from a transport status (502/503/504/507),
// upstream's own mixed-availability branch fires first and reports a 503 with the short
// cooldown as retryAfter. Guards that our branch stays a fallback and does not shadow it.
test("mixed pool with a transport-status cooldown uses the upstream mixed-availability error", async () => {
  const QUOTA_RESET_MS = 38 * 60 * 60 * 1000;
  const COOLDOWN_MS = 5_000;

  const exhausted = (await providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: "codex-quota-exhausted-transport",
    apiKey: null,
    accessToken: "exhausted-access-2",
    refreshToken: "exhausted-refresh-2",
    isActive: true,
    testStatus: "active",
    providerSpecificData: {},
  })) as { id: string };

  const coolingDown = (await providersDb.createProviderConnection({
    provider: "codex",
    authType: "oauth",
    name: "codex-transport-cooldown",
    apiKey: null,
    accessToken: "cooldown-access-2",
    refreshToken: "cooldown-refresh-2",
    isActive: true,
    testStatus: "active",
    providerSpecificData: {},
  })) as { id: string };

  quotaSnapshotsDb.saveQuotaSnapshot({
    provider: "codex",
    connection_id: exhausted.id,
    window_key: "session",
    remaining_percentage: 0,
    is_exhausted: 1,
    next_reset_at: futureIso(QUOTA_RESET_MS),
    window_duration_ms: null,
    raw_data: JSON.stringify({ source: "test" }),
  });

  await providersDb.updateProviderConnection(coolingDown.id, {
    rateLimitedUntil: futureIso(COOLDOWN_MS),
    testStatus: "unavailable",
    lastError: "upstream connect error",
    errorCode: 502,
  });

  const result = await auth.getProviderCredentials("codex", null, null, "codex/gpt-5.6-terra");

  assert.equal(result.allRateLimited, true);
  assert.equal(result.lastErrorCode, 503, "upstream reports the mixed pool as 503, not 429");
  assert.match(result.lastError as string, /quota-filtered/);

  const retryAfterMs = new Date(result.retryAfter as string).getTime() - Date.now();
  assert.ok(
    retryAfterMs <= COOLDOWN_MS + 5_000,
    `retryAfter must track the transport cooldown, got ${Math.round(retryAfterMs / 1000)}s`
  );
});
