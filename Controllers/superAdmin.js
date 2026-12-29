const mongoose = require('mongoose');
const asyncHandler = require('../Utils/asyncHandler');
const Academy = require('../Modals/Academy');
const User = require('../Modals/User');
const PlatformPlan = require('../Modals/PlatformPlan');
const AcademySubscription = require('../Modals/AcademySubscription');
const PlatformAuditLog = require('../Modals/PlatformAuditLog');
const {
  parseSubscriptionDate,
  evaluateSubscriptionExpiry,
  syncExpiredSubscriptions,
} = require('../Utils/planEnforcer');

const DAY_MS = 24 * 60 * 60 * 1000;
const VALID_SUB_STATUSES = ['trialing', 'active', 'past_due', 'cancelled', 'expired'];
const VALID_BILLING_CYCLES = ['monthly', 'annual'];

const audit = (req, action, targetType, targetId, academyId = null, reason = '', metadata = {}) => PlatformAuditLog.create({
  actorId: req.user._id, action, targetType, targetId: targetId || null, academyId,
  reason, metadata, ip: req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress || '',
});

const serializeSubscription = (sub, now = new Date()) => {
  if (!sub) return null;
  const plain = typeof sub.toObject === 'function' ? sub.toObject() : { ...sub };
  const expiry = evaluateSubscriptionExpiry(plain, now);
  return {
    ...plain,
    effectiveStatus: expiry.effectiveStatus,
    isExpired: expiry.expired,
    isExpiringSoon: expiry.isExpiringSoon,
    daysRemaining: expiry.daysRemaining,
    effectiveEndDate: expiry.effectiveEndDate,
    expiryCode: expiry.code,
  };
};

const buildExpiringSoonFilter = (now = new Date()) => {
  const sevenDaysLater = new Date(now.getTime() + 7 * DAY_MS);
  return {
    $or: [
      {
        status: 'active',
        currentPeriodEnd: { $gte: now, $lte: sevenDaysLater },
      },
      {
        status: 'trialing',
        $or: [
          { trialEndsAt: { $gte: now, $lte: sevenDaysLater } },
          {
            trialEndsAt: null,
            currentPeriodEnd: { $gte: now, $lte: sevenDaysLater },
          },
        ],
      },
    ],
  };
};

const attachLatestSubscriptions = async (academies, now = new Date()) => {
  if (!academies.length) return [];
  const academyIds = academies.map((a) => a._id);
  const subs = await AcademySubscription.find({ academyId: { $in: academyIds } })
    .sort({ createdAt: -1 })
    .populate('planId', 'name code monthlyPrice annualPrice');

  const latestMap = new Map();
  for (const sub of subs) {
    const key = String(sub.academyId);
    if (!latestMap.has(key)) {
      const ser = serializeSubscription(sub, now);
      latestMap.set(key, {
        _id: ser._id,
        status: ser.status,
        effectiveStatus: ser.effectiveStatus,
        isExpired: ser.isExpired,
        isExpiringSoon: ser.isExpiringSoon,
        daysRemaining: ser.daysRemaining,
        effectiveEndDate: ser.effectiveEndDate,
        billingCycle: ser.billingCycle,
        startsAt: ser.startsAt,
        currentPeriodEnd: ser.currentPeriodEnd,
        trialEndsAt: ser.trialEndsAt,
        amount: ser.amount,
        planName: ser.planId?.name || null,
        planCode: ser.planId?.code || null,
      });
    }
  }

  return academies.map((aca) => {
    const plain = typeof aca.toObject === 'function' ? aca.toObject() : { ...aca };
    return {
      ...plain,
      latestSubscription: latestMap.get(String(plain._id)) || null,
    };
  });
};

const getDashboard = asyncHandler(async (req, res) => {
  const now = new Date();
  await syncExpiredSubscriptions(null, now);

  const [
    totalAcademies,
    activeAcademies,
    suspendedAcademies,
    pendingAcademies,
    totalUsers,
    activeSubscriptions,
    trials,
    expiredSubscriptions,
    pastDueSubscriptions,
    expiringSoonSubscriptions,
    plans,
    recentAcademiesRaw,
    subscriptionsByStatus,
  ] = await Promise.all([
    Academy.countDocuments({ isDeleted: false }),
    Academy.countDocuments({ isDeleted: false, status: 'active' }),
    Academy.countDocuments({ isDeleted: false, status: 'suspended' }),
    Academy.countDocuments({ isDeleted: false, status: 'pending' }),
    User.countDocuments({ isDeleted: false, platformRole: { $ne: 'super_admin' } }),
    AcademySubscription.countDocuments({ status: 'active' }),
    AcademySubscription.countDocuments({ status: 'trialing' }),
    AcademySubscription.countDocuments({ status: 'expired' }),
    AcademySubscription.countDocuments({ status: 'past_due' }),
    AcademySubscription.countDocuments(buildExpiringSoonFilter(now)),
    PlatformPlan.countDocuments({ isActive: true }),
    Academy.find({ isDeleted: false })
      .sort({ createdAt: -1 })
      .limit(8)
      .select('name slug email phone owner plan status approvalStatus rejectionReason holdReason suspensionReason createdAt')
      .populate('owner', 'fullName email phone approvalStatus status'),
    AcademySubscription.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
  ]);

  const recentAcademies = await attachLatestSubscriptions(recentAcademiesRaw, now);

  res.json({
    success: true,
    data: {
      metrics: {
        totalAcademies,
        activeAcademies,
        suspendedAcademies,
        pendingAcademies,
        totalUsers,
        activeSubscriptions,
        trials,
        expiredSubscriptions,
        pastDueSubscriptions,
        expiringSoonSubscriptions,
        activePlans: plans,
      },
      subscriptionsByStatus,
      recentAcademies,
    },
  });
});

const listAcademies = asyncHandler(async (req, res) => {
  const now = new Date();
  await syncExpiredSubscriptions(null, now);

  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
  const filter = { isDeleted: false };
  if (req.query.status) filter.status = req.query.status;
  if (req.query.search) {
    const regex = new RegExp(String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ name: regex }, { email: regex }, { slug: regex }];
  }
  const [academiesRaw, total] = await Promise.all([
    Academy.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('owner', 'fullName email phone approvalStatus status'),
    Academy.countDocuments(filter),
  ]);
  const academies = await attachLatestSubscriptions(academiesRaw, now);
  res.json({ success: true, academies, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
});

const setAcademyStatus = asyncHandler(async (req, res) => {
  const { status, action, reason = '' } = req.body;
  const academyId = req.params.academyId;

  // Support both status string or action shorthand
  let targetStatus = status;
  if (!targetStatus && action) {
    const actionMap = {
      approve: 'active',
      reject: 'rejected',
      hold: 'on_hold',
      suspend: 'suspended',
      activate: 'active',
      inactivate: 'inactive',
    };
    targetStatus = actionMap[action];
  }

  const validStatuses = ['active', 'inactive', 'suspended', 'pending', 'rejected', 'on_hold'];
  if (!validStatuses.includes(targetStatus)) {
    return res.status(400).json({
      success: false,
      message: `status must be one of: ${validStatuses.join(', ')}.`,
    });
  }

  const trimmedReason = String(reason || '').trim();
  if (['suspended', 'rejected', 'on_hold'].includes(targetStatus) && !trimmedReason) {
    return res.status(400).json({
      success: false,
      message: `A reason is mandatory when setting an academy to ${targetStatus}.`,
    });
  }

  if (!mongoose.isValidObjectId(academyId)) {
    return res.status(400).json({ success: false, message: 'Invalid academy ID.' });
  }

  const academy = await Academy.findOne({ _id: academyId, isDeleted: false });
  if (!academy) {
    return res.status(404).json({ success: false, message: 'Academy not found.' });
  }

  academy.status = targetStatus;

  // Update approval status and audit reasons
  if (targetStatus === 'active') {
    academy.approvalStatus = 'approved';
    academy.approvedAt = new Date();
    academy.approvedBy = req.user._id;
    academy.rejectionReason = null;
    academy.holdReason = null;
    academy.suspensionReason = null;
  } else if (targetStatus === 'rejected') {
    academy.approvalStatus = 'rejected';
    academy.rejectionReason = trimmedReason;
  } else if (targetStatus === 'on_hold') {
    academy.approvalStatus = 'on_hold';
    academy.holdReason = trimmedReason;
  } else if (targetStatus === 'suspended') {
    academy.suspensionReason = trimmedReason;
  } else if (targetStatus === 'pending') {
    academy.approvalStatus = 'pending';
  }

  await academy.save();

  // Synchronize the owner User record
  if (academy.owner) {
    const ownerUpdate = {};
    if (targetStatus === 'active') {
      ownerUpdate.approvalStatus = 'approved';
      ownerUpdate.status = 'active';
      ownerUpdate.approvedAt = new Date();
      ownerUpdate.approvedBy = req.user._id;
      ownerUpdate.rejectionReason = null;
      ownerUpdate.holdReason = null;
    } else if (targetStatus === 'rejected') {
      ownerUpdate.approvalStatus = 'rejected';
      ownerUpdate.rejectionReason = trimmedReason;
    } else if (targetStatus === 'on_hold') {
      ownerUpdate.approvalStatus = 'on_hold';
      ownerUpdate.holdReason = trimmedReason;
    } else if (targetStatus === 'suspended') {
      ownerUpdate.status = 'blocked';
      ownerUpdate.blockReason = trimmedReason;
      ownerUpdate.blockedAt = new Date();
      ownerUpdate.blockedBy = req.user._id;
    } else if (targetStatus === 'pending') {
      ownerUpdate.approvalStatus = 'pending';
      ownerUpdate.status = 'pending';
    }

    await User.findByIdAndUpdate(academy.owner, { $set: ownerUpdate });
  }

  await audit(req, `academy.${targetStatus}`, 'Academy', academy._id, academy._id, trimmedReason);

  // Send email notification to owner if possible
  if (academy.email) {
    try {
      const sendEmail = require('../Utils/sendEmail');
      let subject = `Academy Status Update: ${academy.name}`;
      let bodyText = `Your academy status has been updated to ${targetStatus}.`;

      if (targetStatus === 'active') {
        subject = `🎉 Academy Approved: Welcome to MyAcademy!`;
        bodyText = `Congratulations! Your academy <strong>${academy.name}</strong> has been approved by the platform administrator. You can now log in and begin managing courses, batches, teachers, and students.`;
      } else if (targetStatus === 'on_hold') {
        subject = `Notice: Academy Registration On Hold`;
        bodyText = `Your academy registration for <strong>${academy.name}</strong> has been placed on hold.<br/><br/><strong>Reason:</strong> ${trimmedReason}<br/><br/>Please reply to this email or contact support to resolve this hold.`;
      } else if (targetStatus === 'rejected') {
        subject = `Academy Registration Application Status`;
        bodyText = `Your academy registration application for <strong>${academy.name}</strong> was not approved at this time.<br/><br/><strong>Reason:</strong> ${trimmedReason}`;
      }

      await sendEmail({
        to: academy.email,
        subject,
        html: `
          <div style="font-family: sans-serif; padding: 20px; color: #1e293b;">
            <h2>${subject}</h2>
            <p>${bodyText}</p>
            <p style="margin-top: 24px; font-size: 12px; color: #64748b;">Regards,<br/><strong>MyAcademy Platform Team</strong></p>
          </div>
        `,
      });
    } catch (e) {
      // Email sending failure should not prevent status update
    }
  }

  const populatedAcademy = await Academy.findById(academy._id).populate('owner', 'fullName email phone approvalStatus status');

  res.json({
    success: true,
    message: `Academy status updated to ${targetStatus}.`,
    academy: populatedAcademy,
  });
});

const listPlans = asyncHandler(async (req, res) => {
  const plans = await PlatformPlan.find().sort({ monthlyPrice: 1, name: 1 });
  res.json({ success: true, plans });
});

const createPlan = asyncHandler(async (req, res) => {
  const { name, code, description = '', monthlyPrice, annualPrice, trialDays = 0, limits = {}, features = [], isActive = true } = req.body;
  if (!name || !code || monthlyPrice === undefined || annualPrice === undefined) return res.status(400).json({ success: false, message: 'name, code, monthlyPrice, and annualPrice are required.' });
  const plan = await PlatformPlan.create({ name, code, description, monthlyPrice, annualPrice, trialDays, limits, features, isActive });
  await audit(req, 'plan.created', 'PlatformPlan', plan._id, null, '', { code: plan.code });
  res.status(201).json({ success: true, plan });
});

const updatePlan = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.planId)) return res.status(400).json({ success: false, message: 'Invalid plan ID.' });
  const existing = await PlatformPlan.findById(req.params.planId);
  if (!existing) return res.status(404).json({ success: false, message: 'Plan not found.' });

  const allowed = ['name', 'description', 'monthlyPrice', 'annualPrice', 'trialDays', 'limits', 'features', 'isActive'];
  const update = {};
  for (const key of allowed) {
    if (req.body[key] === undefined) continue;
    if (key === 'limits' && req.body.limits && typeof req.body.limits === 'object') {
      const prevLimits = typeof existing.limits?.toObject === 'function' ? existing.limits.toObject() : { ...(existing.limits || {}) };
      update.limits = { ...prevLimits, ...req.body.limits };
    } else {
      update[key] = req.body[key];
    }
  }
  const plan = await PlatformPlan.findByIdAndUpdate(req.params.planId, { $set: update }, { new: true, runValidators: true });
  await audit(req, 'plan.updated', 'PlatformPlan', plan._id, null, '', { changedFields: Object.keys(update) });
  res.json({ success: true, plan });
});

const listSubscriptions = asyncHandler(async (req, res) => {
  const now = new Date();
  await syncExpiredSubscriptions(null, now);

  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
  const filter = {};

  if (req.query.academyId && mongoose.isValidObjectId(req.query.academyId)) {
    filter.academyId = req.query.academyId;
  }

  if (req.query.status === 'expiring_soon') {
    Object.assign(filter, buildExpiringSoonFilter(now));
  } else if (req.query.status && VALID_SUB_STATUSES.includes(req.query.status)) {
    filter.status = req.query.status;
  }

  if (req.query.search && String(req.query.search).trim()) {
    const regex = new RegExp(String(req.query.search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const [matchedAcademies, matchedPlans] = await Promise.all([
      Academy.find({ $or: [{ name: regex }, { slug: regex }, { email: regex }] }).select('_id'),
      PlatformPlan.find({ $or: [{ name: regex }, { code: regex }] }).select('_id'),
    ]);
    const searchOr = [];
    if (matchedAcademies.length) searchOr.push({ academyId: { $in: matchedAcademies.map((a) => a._id) } });
    if (matchedPlans.length) searchOr.push({ planId: { $in: matchedPlans.map((p) => p._id) } });
    if (searchOr.length === 0) {
      return res.json({
        success: true,
        subscriptions: [],
        summary: await getSubscriptionSummary(now),
        pagination: { page, limit, total: 0, pages: 0 },
      });
    }
    if (filter.$or) {
      filter.$and = [{ $or: filter.$or }, { $or: searchOr }];
      delete filter.$or;
    } else {
      filter.$or = searchOr;
    }
  }

  const [subscriptionsRaw, total, summary] = await Promise.all([
    AcademySubscription.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('academyId', 'name slug email status')
      .populate('planId', 'name code monthlyPrice annualPrice trialDays'),
    AcademySubscription.countDocuments(filter),
    getSubscriptionSummary(now),
  ]);

  const subscriptions = subscriptionsRaw.map((sub) => serializeSubscription(sub, now));
  res.json({
    success: true,
    subscriptions,
    summary,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  });
});

async function getSubscriptionSummary(now = new Date()) {
  const [counts, expiringSoon] = await Promise.all([
    AcademySubscription.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    AcademySubscription.countDocuments(buildExpiringSoonFilter(now)),
  ]);
  const map = {};
  let total = 0;
  for (const row of counts) {
    map[row._id] = row.count;
    total += row.count;
  }
  return {
    total,
    active: map.active || 0,
    trialing: map.trialing || 0,
    past_due: map.past_due || 0,
    cancelled: map.cancelled || 0,
    expired: map.expired || 0,
    expiringSoon,
  };
}

const assignSubscription = asyncHandler(async (req, res) => {
  const {
    academyId,
    planId,
    billingCycle = 'monthly',
    status = 'trialing',
    startsAt: rawStartsAt,
    currentPeriodEnd: rawPeriodEnd = null,
    trialEndsAt: rawTrialEndsAt = null,
    amount: rawAmount,
    replaceExisting = true,
  } = req.body;

  if (!mongoose.isValidObjectId(academyId) || !mongoose.isValidObjectId(planId)) {
    return res.status(400).json({ success: false, message: 'Valid academyId and planId are required.' });
  }
  if (!VALID_BILLING_CYCLES.includes(billingCycle) || !VALID_SUB_STATUSES.includes(status)) {
    return res.status(400).json({ success: false, message: 'Invalid billingCycle or status.' });
  }

  const [academy, plan] = await Promise.all([
    Academy.findOne({ _id: academyId, isDeleted: false }),
    PlatformPlan.findOne({ _id: planId, isActive: true }),
  ]);
  if (!academy || !plan) {
    return res.status(404).json({ success: false, message: 'Academy or active plan not found.' });
  }

  const now = new Date();
  const startsAt = parseSubscriptionDate(rawStartsAt, { endOfDay: false }) || now;
  let currentPeriodEnd = parseSubscriptionDate(rawPeriodEnd, { endOfDay: true });
  let trialEndsAt = parseSubscriptionDate(rawTrialEndsAt, { endOfDay: true });

  // Sensible defaults when end dates are omitted
  if (status === 'trialing' && !trialEndsAt) {
    const trialDays = Math.max(1, Number(plan.trialDays) || 14);
    trialEndsAt = new Date(startsAt.getTime() + trialDays * DAY_MS);
  }
  if (status === 'active' && !currentPeriodEnd) {
    const cycleDays = billingCycle === 'annual' ? 365 : 30;
    currentPeriodEnd = new Date(startsAt.getTime() + cycleDays * DAY_MS);
  }

  if (currentPeriodEnd && currentPeriodEnd < startsAt) {
    return res.status(400).json({ success: false, message: 'Period end date must be on or after the start date.' });
  }
  if (trialEndsAt && trialEndsAt < startsAt) {
    return res.status(400).json({ success: false, message: 'Trial end date must be on or after the start date.' });
  }

  // Prevent assigning a brand-new active/trialing subscription whose end date is already past
  if (status === 'active' && currentPeriodEnd && currentPeriodEnd < now) {
    return res.status(400).json({
      success: false,
      message: 'Period end date is already in the past. Choose a future date or set status to expired.',
    });
  }
  if (status === 'trialing' && trialEndsAt && trialEndsAt < now) {
    return res.status(400).json({
      success: false,
      message: 'Trial end date is already in the past. Choose a future date or set status to expired.',
    });
  }

  const parsedAmount =
    rawAmount !== undefined && rawAmount !== null && rawAmount !== ''
      ? Number(rawAmount)
      : billingCycle === 'annual'
      ? plan.annualPrice
      : plan.monthlyPrice;
  if (!Number.isFinite(parsedAmount) || parsedAmount < 0) {
    return res.status(400).json({ success: false, message: 'Amount must be a non-negative number.' });
  }

  // Close out prior active/trialing subscriptions for this academy to avoid duplicate competing rows
  if (replaceExisting && ['active', 'trialing'].includes(status)) {
    await AcademySubscription.updateMany(
      { academyId, status: { $in: ['active', 'trialing'] } },
      { $set: { status: 'cancelled', cancelledAt: now } }
    );
  }

  const subscription = await AcademySubscription.create({
    academyId,
    planId,
    billingCycle,
    status,
    amount: parsedAmount,
    startsAt,
    currentPeriodEnd,
    trialEndsAt,
    cancelledAt: status === 'cancelled' ? now : null,
  });

  // Keep legacy academy.plan populated for existing academy-facing UI; the subscription record is the source of truth.
  academy.plan = ['free', 'basic', 'premium'].includes(plan.code) ? plan.code : academy.plan;
  await academy.save();

  const populated = await AcademySubscription.findById(subscription._id)
    .populate('academyId', 'name slug email status')
    .populate('planId', 'name code monthlyPrice annualPrice trialDays');

  await audit(req, 'subscription.assigned', 'AcademySubscription', subscription._id, academy._id, '', {
    planId: String(plan._id),
    planName: plan.name,
    status,
    billingCycle,
    amount: parsedAmount,
    currentPeriodEnd,
    trialEndsAt,
  });

  res.status(201).json({ success: true, subscription: serializeSubscription(populated, now) });
});

const updateSubscription = asyncHandler(async (req, res) => {
  const { subscriptionId } = req.params;
  if (!mongoose.isValidObjectId(subscriptionId)) {
    return res.status(400).json({ success: false, message: 'Invalid subscription ID.' });
  }

  const subscription = await AcademySubscription.findById(subscriptionId);
  if (!subscription) {
    return res.status(404).json({ success: false, message: 'Subscription not found.' });
  }

  const now = new Date();
  const previousSnapshot = {
    status: subscription.status,
    planId: String(subscription.planId),
    billingCycle: subscription.billingCycle,
    amount: subscription.amount,
    startsAt: subscription.startsAt,
    currentPeriodEnd: subscription.currentPeriodEnd,
    trialEndsAt: subscription.trialEndsAt,
  };

  const {
    planId,
    billingCycle,
    status,
    amount,
    startsAt: rawStartsAt,
    currentPeriodEnd: rawPeriodEnd,
    trialEndsAt: rawTrialEndsAt,
    reason = '',
  } = req.body;

  let nextPlan = null;
  if (planId !== undefined) {
    if (!mongoose.isValidObjectId(planId)) {
      return res.status(400).json({ success: false, message: 'Invalid planId.' });
    }
    nextPlan = await PlatformPlan.findById(planId);
    if (!nextPlan) {
      return res.status(404).json({ success: false, message: 'Plan not found.' });
    }
    subscription.planId = nextPlan._id;
  }

  if (billingCycle !== undefined) {
    if (!VALID_BILLING_CYCLES.includes(billingCycle)) {
      return res.status(400).json({ success: false, message: 'Invalid billingCycle.' });
    }
    subscription.billingCycle = billingCycle;
  }

  if (status !== undefined) {
    if (!VALID_SUB_STATUSES.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status.' });
    }
    subscription.status = status;
  }

  if (amount !== undefined && amount !== null && amount !== '') {
    const parsedAmount = Number(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount < 0) {
      return res.status(400).json({ success: false, message: 'Amount must be a non-negative number.' });
    }
    subscription.amount = parsedAmount;
  } else if (nextPlan && amount === undefined) {
    subscription.amount = subscription.billingCycle === 'annual' ? nextPlan.annualPrice : nextPlan.monthlyPrice;
  }

  if (rawStartsAt !== undefined) {
    const parsedStart = parseSubscriptionDate(rawStartsAt, { endOfDay: false });
    if (!parsedStart) {
      return res.status(400).json({ success: false, message: 'Invalid startsAt date.' });
    }
    subscription.startsAt = parsedStart;
  }

  if (rawPeriodEnd !== undefined) {
    if (rawPeriodEnd === null || rawPeriodEnd === '') {
      subscription.currentPeriodEnd = null;
    } else {
      const parsedEnd = parseSubscriptionDate(rawPeriodEnd, { endOfDay: true });
      if (!parsedEnd) {
        return res.status(400).json({ success: false, message: 'Invalid currentPeriodEnd date.' });
      }
      subscription.currentPeriodEnd = parsedEnd;
    }
  }

  if (rawTrialEndsAt !== undefined) {
    if (rawTrialEndsAt === null || rawTrialEndsAt === '') {
      subscription.trialEndsAt = null;
    } else {
      const parsedTrialEnd = parseSubscriptionDate(rawTrialEndsAt, { endOfDay: true });
      if (!parsedTrialEnd) {
        return res.status(400).json({ success: false, message: 'Invalid trialEndsAt date.' });
      }
      subscription.trialEndsAt = parsedTrialEnd;
    }
  }

  if (subscription.currentPeriodEnd && subscription.startsAt && subscription.currentPeriodEnd < subscription.startsAt) {
    return res.status(400).json({ success: false, message: 'Period end date must be on or after the start date.' });
  }
  if (subscription.trialEndsAt && subscription.startsAt && subscription.trialEndsAt < subscription.startsAt) {
    return res.status(400).json({ success: false, message: 'Trial end date must be on or after the start date.' });
  }

  if (subscription.status === 'active' && subscription.currentPeriodEnd && subscription.currentPeriodEnd < now) {
    return res.status(400).json({
      success: false,
      message: 'Cannot set status to active when the period end date is in the past. Extend the period end date first.',
    });
  }
  if (subscription.status === 'trialing' && subscription.trialEndsAt && subscription.trialEndsAt < now) {
    return res.status(400).json({
      success: false,
      message: 'Cannot set status to trialing when the trial end date is in the past. Extend the trial end date first.',
    });
  }

  if (subscription.status === 'cancelled') {
    if (!subscription.cancelledAt) subscription.cancelledAt = now;
  } else if (['active', 'trialing'].includes(subscription.status)) {
    subscription.cancelledAt = null;
    await AcademySubscription.updateMany(
      {
        _id: { $ne: subscription._id },
        academyId: subscription.academyId,
        status: { $in: ['active', 'trialing'] },
      },
      { $set: { status: 'cancelled', cancelledAt: now } }
    );
  }

  await subscription.save();

  if (nextPlan && ['free', 'basic', 'premium'].includes(nextPlan.code)) {
    await Academy.findByIdAndUpdate(subscription.academyId, { $set: { plan: nextPlan.code } });
  }

  const action =
    subscription.status === 'cancelled' && previousSnapshot.status !== 'cancelled'
      ? 'subscription.cancelled'
      : subscription.status === 'expired' && previousSnapshot.status !== 'expired'
      ? 'subscription.expired'
      : 'subscription.updated';

  await audit(req, action, 'AcademySubscription', subscription._id, subscription.academyId, String(reason || '').trim(), {
    before: previousSnapshot,
    after: {
      status: subscription.status,
      planId: String(subscription.planId),
      billingCycle: subscription.billingCycle,
      amount: subscription.amount,
      startsAt: subscription.startsAt,
      currentPeriodEnd: subscription.currentPeriodEnd,
      trialEndsAt: subscription.trialEndsAt,
    },
  });

  const populated = await AcademySubscription.findById(subscription._id)
    .populate('academyId', 'name slug email status')
    .populate('planId', 'name code monthlyPrice annualPrice trialDays');

  res.json({
    success: true,
    message: 'Subscription updated successfully.',
    subscription: serializeSubscription(populated, now),
  });
});

const syncSubscriptions = asyncHandler(async (req, res) => {
  const { modifiedCount } = await syncExpiredSubscriptions(null, new Date());
  if (modifiedCount > 0) {
    await audit(req, 'subscriptions.synced', 'AcademySubscription', null, null, 'Manual expiry sync', {
      expiredCount: modifiedCount,
    });
  }
  res.json({
    success: true,
    expiredCount: modifiedCount,
    message:
      modifiedCount > 0
        ? `Marked ${modifiedCount} lapsed subscription${modifiedCount > 1 ? 's' : ''} as expired.`
        : 'All subscriptions are already up to date.',
  });
});

const getAuditLogs = asyncHandler(async (req, res) => {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
  const filter = {};
  if (req.query.action) filter.action = req.query.action;
  if (req.query.academyId && mongoose.isValidObjectId(req.query.academyId)) filter.academyId = req.query.academyId;
  const [logs, total] = await Promise.all([PlatformAuditLog.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).populate('actorId', 'fullName email'), PlatformAuditLog.countDocuments(filter)]);
  res.json({ success: true, logs, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
});

module.exports = {
  getDashboard,
  listAcademies,
  setAcademyStatus,
  listPlans,
  createPlan,
  updatePlan,
  listSubscriptions,
  assignSubscription,
  updateSubscription,
  syncSubscriptions,
  getAuditLogs,
};
