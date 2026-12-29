const { test, describe } = require("node:test");
const assert = require("node:assert");

describe("SaaS Plan Enforcement: Feature Permission Matching", () => {
  function normalizeFeatureKey(str) {
    const trimmed = String(str || "").trim().toLowerCase();
    if (trimmed === "*" || trimmed === "all") return "*";
    return trimmed.replace(/[^a-z0-9]/g, "");
  }

  function isFeatureAllowed(featuresList, requestedFeature) {
    if (!Array.isArray(featuresList) || featuresList.length === 0) {
      return true;
    }
    const normalizedRequested = normalizeFeatureKey(requestedFeature);
    return featuresList.some((f) => {
      const norm = normalizeFeatureKey(f);
      return norm === "*" || norm === normalizedRequested;
    });
  }

  test("Allows feature when wildcard '*' is present", () => {
    assert.strictEqual(isFeatureAllowed(["*"], "fee_management"), true);
    assert.strictEqual(isFeatureAllowed(["all"], "whatsapp_reminders"), true);
    assert.strictEqual(isFeatureAllowed([], "exams"), true);
  });

  test("Allows specific matched feature regardless of case or hyphenation", () => {
    const features = ["Fee Management", "whatsapp-reminders", "exams"];
    assert.strictEqual(isFeatureAllowed(features, "fee_management"), true);
    assert.strictEqual(isFeatureAllowed(features, "FEE MANAGEMENT"), true);
    assert.strictEqual(isFeatureAllowed(features, "whatsapp_reminders"), true);
    assert.strictEqual(isFeatureAllowed(features, "exams"), true);
  });

  test("Rejects unpermitted features", () => {
    const features = ["Attendance", "Courses"];
    assert.strictEqual(isFeatureAllowed(features, "fee_management"), false);
    assert.strictEqual(isFeatureAllowed(features, "whatsapp_reminders"), false);
    assert.strictEqual(isFeatureAllowed(features, "exams"), false);
  });
});

describe("SaaS Plan Enforcement: Quota Math & Boundary Conditions", () => {
  function evaluateQuota(current, requested, limit) {
    if (limit === -1 || limit === undefined) {
      return { allowed: true, remaining: Infinity };
    }
    if (current + requested > limit) {
      return {
        allowed: false,
        limit,
        current,
        requested,
        available: Math.max(0, limit - current),
      };
    }
    return {
      allowed: true,
      remaining: limit - (current + requested),
    };
  }

  test("Allows additions when under limit", () => {
    const res = evaluateQuota(80, 1, 100);
    assert.strictEqual(res.allowed, true);
    assert.strictEqual(res.remaining, 19);
  });

  test("Allows exact reaching of limit", () => {
    const res = evaluateQuota(99, 1, 100);
    assert.strictEqual(res.allowed, true);
    assert.strictEqual(res.remaining, 0);
  });

  test("Blocks single addition when quota is exhausted", () => {
    const res = evaluateQuota(100, 1, 100);
    assert.strictEqual(res.allowed, false);
    assert.strictEqual(res.available, 0);
  });

  test("Blocks bulk import when it exceeds remaining slots", () => {
    const res = evaluateQuota(90, 20, 100);
    assert.strictEqual(res.allowed, false);
    assert.strictEqual(res.available, 10);
  });

  test("Always allows additions when limit is -1 (unlimited)", () => {
    const res = evaluateQuota(15000, 500, -1);
    assert.strictEqual(res.allowed, true);
    assert.strictEqual(res.remaining, Infinity);
  });
});

describe("SaaS Subscription Expiry & Date Parsing", () => {
  const {
    parseSubscriptionDate,
    evaluateSubscriptionExpiry,
  } = require("../Utils/planEnforcer");

  test("Parses YYYY-MM-DD end dates to end-of-day IST (+05:30)", () => {
    const start = parseSubscriptionDate("2026-12-29", { endOfDay: false });
    const end = parseSubscriptionDate("2026-12-29", { endOfDay: true });
    assert.strictEqual(start.toISOString(), "2026-12-28T18:30:00.000Z");
    assert.strictEqual(end.toISOString(), "2026-12-29T18:29:59.999Z");
  });

  test("Marks active subscription past currentPeriodEnd as expired", () => {
    const now = new Date("2026-12-29T06:00:00.000Z");
    const res = evaluateSubscriptionExpiry(
      {
        status: "active",
        currentPeriodEnd: new Date("2026-12-28T18:29:59.999Z"),
      },
      now
    );
    assert.strictEqual(res.expired, true);
    assert.strictEqual(res.effectiveStatus, "expired");
    assert.strictEqual(res.code, "SUBSCRIPTION_EXPIRED");
    assert.strictEqual(res.isExpiringSoon, false);
  });

  test("Marks trialing subscription past trialEndsAt as TRIAL_EXPIRED", () => {
    const now = new Date("2026-12-29T06:00:00.000Z");
    const res = evaluateSubscriptionExpiry(
      {
        status: "trialing",
        trialEndsAt: new Date("2026-12-20T18:29:59.999Z"),
        currentPeriodEnd: new Date("2027-01-20T18:29:59.999Z"),
      },
      now
    );
    assert.strictEqual(res.expired, true);
    assert.strictEqual(res.effectiveStatus, "expired");
    assert.strictEqual(res.code, "TRIAL_EXPIRED");
  });

  test("Flags active subscription ending within 7 days as expiring soon", () => {
    const now = new Date("2026-12-29T06:00:00.000Z");
    const res = evaluateSubscriptionExpiry(
      {
        status: "active",
        currentPeriodEnd: new Date("2027-01-02T18:29:59.999Z"),
      },
      now
    );
    assert.strictEqual(res.expired, false);
    assert.strictEqual(res.effectiveStatus, "active");
    assert.strictEqual(res.isExpiringSoon, true);
    assert.ok(res.daysRemaining >= 4 && res.daysRemaining <= 5);
  });

  test("Preserves open-ended active subscription and non-active statuses", () => {
    const now = new Date("2026-12-29T06:00:00.000Z");
    const open = evaluateSubscriptionExpiry({ status: "active", currentPeriodEnd: null }, now);
    assert.strictEqual(open.expired, false);
    assert.strictEqual(open.effectiveStatus, "active");
    assert.strictEqual(open.isExpiringSoon, false);

    const cancelled = evaluateSubscriptionExpiry(
      { status: "cancelled", currentPeriodEnd: new Date("2026-12-20T00:00:00.000Z") },
      now
    );
    assert.strictEqual(cancelled.expired, false);
    assert.strictEqual(cancelled.effectiveStatus, "cancelled");
  });
});
