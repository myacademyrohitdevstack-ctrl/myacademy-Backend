const mongoose = require("mongoose");
const AcademySubscription = require("../Modals/AcademySubscription");
const PlatformPlan = require("../Modals/PlatformPlan");
const Academy = require("../Modals/Academy");
const User = require("../Modals/User");
const Course = require("../Modals/Courses");
const Batch = require("../Modals/Batches");

/**
 * Normalizes feature key strings for robust matching.
 * e.g., "Fee Management" -> "feemanagement", "fee_management" -> "feemanagement"
 */
function normalizeFeatureKey(str) {
  const trimmed = String(str || "").trim().toLowerCase();
  if (trimmed === "*" || trimmed === "all") return "*";
  return trimmed.replace(/[^a-z0-9]/g, "");
}

/**
 * Common keyword / alias mappings between programmatic module keys and UI feature titles
 */
const FEATURE_KEYWORD_MAP = {
  whatsapp_reminders: [
    "whatsapp",
    "whatsapp_reminders",
    "whatsappreminders",
    "whatsappalerts",
    "automatedwhatsappalerts",
    "whatsappgateway",
  ],
  fee_management: [
    "fee",
    "fees",
    "feemanagement",
    "feemanagementandinvoicing",
    "feeledgers",
    "feeledgersandofflinereceipts",
    "invoicing",
  ],
  homework: [
    "homework",
    "assignment",
    "assignments",
    "homeworkandassignments",
  ],
  exam: [
    "exam",
    "exams",
    "examination",
    "exammanagement",
    "exammanagementandresults",
    "reportcards",
  ],
  exams: [
    "exam",
    "exams",
    "examination",
    "exammanagement",
    "exammanagementandresults",
    "reportcards",
  ],
  attendance: [
    "attend",
    "attendance",
    "attendancetracking",
    "attendancemanagement",
  ],
  batches: [
    "batch",
    "batches",
    "batchandcoursemanagement",
    "batchmanagement",
  ],
  courses: [
    "course",
    "courses",
    "batchandcoursemanagement",
    "coursemanagement",
  ],
  live_classes: [
    "live",
    "liveclasses",
    "livevirtualclasses",
    "zoom",
    "meet",
  ],
  analytics: [
    "analytic",
    "analytics",
    "report",
    "reports",
    "advancedanalyticsandreports",
  ],
  branding: [
    "brand",
    "branding",
    "custombranding",
    "customacademybranding",
    "customacademybrandingandreceipts",
  ],
  audit_logs: [
    "audit",
    "auditlogs",
    "security",
    "auditlogsandsecurityhistory",
  ],
  parent_portal: [
    "parent",
    "parentportal",
  ],
  student_portal: [
    "student",
    "studentportal",
  ],
  teacher_portal: [
    "teacher",
    "teacherportal",
  ],
};

/**
 * Checks if a feature is present in the plan's feature list.
 */
function isFeatureAllowed(featuresList, requestedFeature) {
  if (!Array.isArray(featuresList) || featuresList.length === 0) {
    return true; // If no features are explicitly configured, grant default access
  }

  // Wildcard allows everything
  if (featuresList.some((f) => f === "*" || String(f).trim().toLowerCase() === "all")) {
    return true;
  }

  const reqRaw = String(requestedFeature || "").trim().toLowerCase();
  const normalizedRequested = normalizeFeatureKey(requestedFeature);

  // Check aliases/keywords for requested feature
  const keywords = FEATURE_KEYWORD_MAP[reqRaw] || FEATURE_KEYWORD_MAP[normalizedRequested] || [normalizedRequested];

  return featuresList.some((f) => {
    const rawF = String(f || "").trim().toLowerCase();
    const normF = normalizeFeatureKey(f);

    if (normF === "*" || normF === "all") return true;
    if (normF === normalizedRequested) return true;

    // Check against keyword list
    for (const kw of keywords) {
      if (normF === kw || normF.includes(kw) || rawF.includes(kw)) {
        return true;
      }
    }

    // Direct bidirectional substring check for compound phrases
    if (normalizedRequested.includes("whatsapp") && normF.includes("whatsapp")) return true;
    if (normalizedRequested.includes("fee") && normF.includes("fee")) return true;
    if (normalizedRequested.includes("homework") && normF.includes("homework")) return true;
    if (normalizedRequested.includes("exam") && normF.includes("exam")) return true;
    if (normalizedRequested.includes("attend") && normF.includes("attend")) return true;

    return false;
  });
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Parses a date or YYYY-MM-DD calendar string safely in IST (+05:30).
 * When endOfDay is true for date-only strings, returns 23:59:59.999+05:30 so the
 * subscription remains active through the entire final calendar day.
 */
function parseSubscriptionDate(value, { endOfDay = false } = {}) {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  const str = String(value).trim();
  if (DATE_ONLY_REGEX.test(str)) {
    const suffix = endOfDay ? "T23:59:59.999+05:30" : "T00:00:00.000+05:30";
    const parsed = new Date(`${str}${suffix}`);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const parsed = new Date(str);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Evaluates whether a subscription's trial or billing period has lapsed.
 */
function evaluateSubscriptionExpiry(sub, now = new Date()) {
  if (!sub) {
    return {
      expired: false,
      code: null,
      effectiveStatus: "none",
      effectiveEndDate: null,
      daysRemaining: null,
      isExpiringSoon: false,
    };
  }

  const trialEnd = sub.trialEndsAt ? new Date(sub.trialEndsAt) : null;
  const periodEnd = sub.currentPeriodEnd ? new Date(sub.currentPeriodEnd) : null;
  const validTrialEnd = trialEnd && !Number.isNaN(trialEnd.getTime()) ? trialEnd : null;
  const validPeriodEnd = periodEnd && !Number.isNaN(periodEnd.getTime()) ? periodEnd : null;

  let expired = false;
  let code = null;
  let effectiveEndDate =
    sub.status === "trialing" ? validTrialEnd || validPeriodEnd : validPeriodEnd || validTrialEnd;

  if (sub.status === "trialing") {
    if (validTrialEnd && validTrialEnd < now) {
      expired = true;
      code = "TRIAL_EXPIRED";
      effectiveEndDate = validTrialEnd;
    } else if (validPeriodEnd && validPeriodEnd < now) {
      expired = true;
      code = "SUBSCRIPTION_EXPIRED";
      effectiveEndDate = validPeriodEnd;
    }
  } else if (sub.status === "active") {
    if (validPeriodEnd && validPeriodEnd < now) {
      expired = true;
      code = "SUBSCRIPTION_EXPIRED";
      effectiveEndDate = validPeriodEnd;
    }
  } else if (sub.status === "expired") {
    expired = true;
    code = validTrialEnd && !validPeriodEnd ? "TRIAL_EXPIRED" : "SUBSCRIPTION_EXPIRED";
  }

  const effectiveStatus = expired ? "expired" : sub.status;
  const daysRemaining = effectiveEndDate
    ? Math.ceil((effectiveEndDate.getTime() - now.getTime()) / DAY_MS)
    : null;
  const isExpiringSoon =
    !expired &&
    ["active", "trialing"].includes(effectiveStatus) &&
    daysRemaining !== null &&
    daysRemaining >= 0 &&
    daysRemaining <= 7;

  return {
    expired,
    code,
    effectiveStatus,
    effectiveEndDate,
    daysRemaining,
    isExpiringSoon,
  };
}

/**
 * Transitions stale 'active' or 'trialing' subscriptions whose end date has passed to 'expired'.
 */
async function syncExpiredSubscriptions(academyId = null, now = new Date()) {
  const baseFilter = academyId ? { academyId } : {};
  const result = await AcademySubscription.updateMany(
    {
      ...baseFilter,
      $or: [
        {
          status: "trialing",
          trialEndsAt: { $ne: null, $lt: now },
        },
        {
          status: { $in: ["active", "trialing"] },
          currentPeriodEnd: { $ne: null, $lt: now },
        },
      ],
    },
    {
      $set: { status: "expired" },
    }
  );
  return { modifiedCount: result.modifiedCount || 0 };
}

/**
 * Retrieves the effective subscription, plan, and limits for an academy.
 */
async function getAcademySubscription(academyId) {
  if (!academyId) {
    throw new Error("Academy ID is required for plan validation.");
  }

  const now = new Date();
  await syncExpiredSubscriptions(academyId, now);

  // 1. Try to find the latest active or trialing subscription
  const subscription = await AcademySubscription.findOne({
    academyId,
    status: { $in: ["active", "trialing"] },
  })
    .sort({ createdAt: -1 })
    .populate("planId");

  // 2. If found, double-check time validity
  if (subscription) {
    const expiry = evaluateSubscriptionExpiry(subscription, now);
    if (expiry.expired) {
      return {
        subscription,
        plan: subscription.planId,
        limits: subscription.planId?.limits || {},
        features: subscription.planId?.features || [],
        isActive: false,
        code: expiry.code || "SUBSCRIPTION_EXPIRED",
        reason:
          expiry.code === "TRIAL_EXPIRED"
            ? "Your academy free trial has expired. Please choose a subscription plan to continue adding students, courses, and batches."
            : "Your academy subscription billing cycle has expired. Please renew your plan to continue creating resources.",
      };
    }

    const plan = subscription.planId;
    return {
      subscription,
      plan,
      limits: {
        students: plan?.limits?.students ?? 100,
        courses: plan?.limits?.courses ?? 10,
        batches: plan?.limits?.batches ?? 20,
        staff: plan?.limits?.staff ?? 10,
        branches: plan?.limits?.branches ?? 1,
      },
      features: Array.isArray(plan?.features) ? plan.features : ["*"],
      isActive: true,
    };
  }

  // 3. If no active subscription exists, check if there's any expired or cancelled subscription
  const pastSubscription = await AcademySubscription.findOne({
    academyId,
  })
    .sort({ createdAt: -1 })
    .populate("planId");

  if (pastSubscription) {
    const expiry = evaluateSubscriptionExpiry(pastSubscription, now);
    return {
      subscription: pastSubscription,
      plan: pastSubscription.planId,
      limits: pastSubscription.planId?.limits || {},
      features: pastSubscription.planId?.features || [],
      isActive: false,
      code:
        pastSubscription.status === "expired"
          ? expiry.code || "SUBSCRIPTION_EXPIRED"
          : "SUBSCRIPTION_INACTIVE",
      reason:
        pastSubscription.status === "expired"
          ? expiry.code === "TRIAL_EXPIRED"
            ? "Your academy free trial has expired. Please choose a subscription plan to continue adding students, courses, and batches."
            : "Your academy subscription billing cycle has expired. Please renew your plan to continue creating resources."
          : `Your academy subscription status is currently '${pastSubscription.status}'. Please activate or renew your plan.`,
    };
  }

  // 4. Default fallback: Look for a public default active plan or apply standard starter allowance
  const defaultPlan = await PlatformPlan.findOne({ isActive: true }).sort({
    monthlyPrice: 1,
  });

  if (defaultPlan) {
    return {
      subscription: null,
      plan: defaultPlan,
      limits: {
        students: defaultPlan.limits?.students ?? 50,
        courses: defaultPlan.limits?.courses ?? 5,
        batches: defaultPlan.limits?.batches ?? 10,
        staff: defaultPlan.limits?.staff ?? 5,
        branches: defaultPlan.limits?.branches ?? 1,
      },
      features: Array.isArray(defaultPlan.features) ? defaultPlan.features : ["*"],
      isActive: true,
      isDefaultFallback: true,
    };
  }

  // Absolute safety fallback
  return {
    subscription: null,
    plan: { name: "Starter Trial", code: "starter" },
    limits: {
      students: 50,
      courses: 5,
      batches: 10,
      staff: 5,
      branches: 1,
    },
    features: ["*"],
    isActive: true,
    isDefaultFallback: true,
  };
}

/**
 * Asserts that the academy has not exceeded the designated resource quota.
 * Throws an HTTP 403 error if the quota is reached.
 */
async function assertResourceLimit(academyId, resourceType, requestedCount = 1) {
  const subInfo = await getAcademySubscription(academyId);

  if (!subInfo.isActive) {
    const err = new Error(subInfo.reason);
    err.statusCode = 403;
    err.code = subInfo.code || "SUBSCRIPTION_INACTIVE";
    throw err;
  }

  const limit = subInfo.limits[resourceType];

  // -1 signifies unlimited entitlement
  if (limit === -1 || limit === undefined) {
    return true;
  }

  let currentCount = 0;

  switch (resourceType) {
    case "students":
      currentCount = await User.countDocuments({
        academyId,
        role: "student",
        isDeleted: false,
      });
      break;

    case "courses":
      currentCount = await Course.countDocuments({
        academyId,
        isDeleted: false,
      });
      break;

    case "batches":
      currentCount = await Batch.countDocuments({
        academyId,
        isDeleted: false,
      });
      break;

    case "staff":
      currentCount = await User.countDocuments({
        academyId,
        role: "teacher",
        isDeleted: false,
      });
      break;

    default:
      return true;
  }

  if (currentCount + requestedCount > limit) {
    const resourceLabel =
      resourceType === "staff"
        ? "teachers/staff"
        : resourceType === "courses"
        ? "courses"
        : resourceType === "batches"
        ? "batches"
        : "students";

    const planName = subInfo.plan?.name || "current plan";
    const available = Math.max(0, limit - currentCount);

    const message =
      requestedCount > 1
        ? `SaaS Plan Limit Exceeded: Importing ${requestedCount} ${resourceLabel} would exceed your plan limit of ${limit} (currently used: ${currentCount}, available slots: ${available}). Please upgrade your SaaS plan.`
        : `SaaS Plan Limit Exceeded: You have reached the maximum allowance of ${limit} ${resourceLabel} on your ${planName}. Please upgrade your SaaS plan to add more.`;

    const err = new Error(message);
    err.statusCode = 403;
    err.code = "PLAN_LIMIT_EXCEEDED";
    err.details = {
      resource: resourceType,
      current: currentCount,
      limit,
      requested: requestedCount,
      available,
      planName,
    };
    throw err;
  }

  return true;
}

/**
 * Asserts that the requested feature is unlocked in the academy's plan.
 */
async function assertFeatureEnabled(academyId, featureKey) {
  const subInfo = await getAcademySubscription(academyId);

  if (!subInfo.isActive) {
    const err = new Error(subInfo.reason);
    err.statusCode = 403;
    err.code = subInfo.code || "SUBSCRIPTION_INACTIVE";
    throw err;
  }

  if (!isFeatureAllowed(subInfo.features, featureKey)) {
    const planName = subInfo.plan?.name || "current plan";
    const err = new Error(
      `Feature Not Permitted: The '${featureKey}' module is not included in your ${planName}. Please upgrade your subscription to access this feature.`
    );
    err.statusCode = 403;
    err.code = "FEATURE_NOT_PERMITTED";
    err.details = {
      feature: featureKey,
      planName,
    };
    throw err;
  }

  return true;
}

/**
 * Returns comprehensive plan and quota usage statistics for an academy.
 */
async function getUsageSummary(academyId) {
  const subInfo = await getAcademySubscription(academyId);

  const [studentCount, courseCount, batchCount, staffCount] = await Promise.all([
    User.countDocuments({ academyId, role: "student", isDeleted: false }),
    Course.countDocuments({ academyId, isDeleted: false }),
    Batch.countDocuments({ academyId, isDeleted: false }),
    User.countDocuments({ academyId, role: "teacher", isDeleted: false }),
  ]);

  const limits = subInfo.limits;

  const calculateQuota = (current, limit) => {
    if (limit === -1 || limit === undefined) {
      return {
        current,
        limit: "Unlimited",
        remaining: "Unlimited",
        percent: 0,
        isUnlimited: true,
      };
    }
    const remaining = Math.max(0, limit - current);
    const percent = limit > 0 ? Math.min(100, Math.round((current / limit) * 100)) : 100;
    return {
      current,
      limit,
      remaining,
      percent,
      isUnlimited: false,
      isExceeded: current >= limit,
    };
  };

  const expiry = evaluateSubscriptionExpiry(subInfo.subscription);

  return {
    plan: {
      id: subInfo.plan?._id || null,
      name: subInfo.plan?.name || "Standard Plan",
      code: subInfo.plan?.code || "standard",
      monthlyPrice: subInfo.plan?.monthlyPrice || 0,
      annualPrice: subInfo.plan?.annualPrice || 0,
    },
    subscription: subInfo.subscription
      ? {
          id: subInfo.subscription._id,
          status: subInfo.subscription.status,
          effectiveStatus: expiry.effectiveStatus,
          billingCycle: subInfo.subscription.billingCycle,
          startsAt: subInfo.subscription.startsAt,
          currentPeriodEnd: subInfo.subscription.currentPeriodEnd,
          trialEndsAt: subInfo.subscription.trialEndsAt,
          daysRemaining: expiry.daysRemaining,
          isExpired: expiry.expired,
          isExpiringSoon: expiry.isExpiringSoon,
          isTrial: subInfo.subscription.status === "trialing",
        }
      : null,
    isActive: subInfo.isActive,
    statusReason: subInfo.reason || null,
    statusCode: subInfo.code || "OK",
    usage: {
      students: calculateQuota(studentCount, limits.students),
      courses: calculateQuota(courseCount, limits.courses),
      batches: calculateQuota(batchCount, limits.batches),
      staff: calculateQuota(staffCount, limits.staff),
    },
    features: subInfo.features,
  };
}

module.exports = {
  getAcademySubscription,
  assertResourceLimit,
  assertFeatureEnabled,
  getUsageSummary,
  parseSubscriptionDate,
  evaluateSubscriptionExpiry,
  syncExpiredSubscriptions,
};
