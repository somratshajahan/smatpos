import { ObjectId } from "mongodb";

const TIER_DEFAULTS = {
  free: {
    maxUsers: 1,
    maxProducts: 500,
    reports: "daily",
    csvExport: false,
    excelExport: false,
    pdfExport: false,
    backupFrequency: "manual",
    twoFactor: false,
  },
  standard: {
    maxUsers: 3,
    maxProducts: 1000,
    reports: "monthly",
    csvExport: true,
    excelExport: true,
    pdfExport: false,
    backupFrequency: "weekly",
    twoFactor: false,
  },
  premium: {
    maxUsers: Infinity,
    maxProducts: Infinity,
    reports: "advanced",
    csvExport: true,
    excelExport: true,
    pdfExport: true,
    backupFrequency: "daily",
    twoFactor: true,
  },
};
let quotaIndexPromise;

function idString(value) {
  return value?.toString?.() || "";
}

export function getBusinessStoreId(user) {
  const value = user?.storeId || user?.id || user?._id;
  return ObjectId.isValid(value) ? value.toString() : "";
}

export function normalizePlanTier(name) {
  const normalized = String(name || "").toLowerCase();
  if (/premium|pro|business/.test(normalized)) return "premium";
  if (/standard|basic/.test(normalized)) return "standard";
  return "free";
}

export async function getSubscriptionAccess(db, user, now = new Date()) {
  if (["super_admin", "admin"].includes(user?.role)) {
    return {
      accessAllowed: true,
      expired: false,
      subscription: null,
      plan: null,
      expiresAt: null,
      daysRemaining: null,
      warningDays: null,
    };
  }

  const storeId = getBusinessStoreId(user);
  if (!storeId) {
    return {
      accessAllowed: true,
      expired: false,
      subscription: null,
      plan: null,
      expiresAt: null,
      daysRemaining: null,
      warningDays: null,
    };
  }

  const userId = idString(user?.id || user?._id);
  const storeIds = [new ObjectId(storeId)];
  if (ObjectId.isValid(userId) && userId !== storeId) {
    storeIds.push(new ObjectId(userId));
  }

  const subscriptions = await db.collection("subscriptions")
    .find({ storeId: { $in: storeIds } })
    .sort({ createdAt: -1 })
    .toArray();
  if (!subscriptions.length) {
    return {
      accessAllowed: true,
      expired: false,
      subscription: null,
      plan: null,
      expiresAt: null,
      daysRemaining: null,
      warningDays: null,
    };
  }

  const subscription = subscriptions.find((item) => {
    const startsAt = item.startDate ? new Date(item.startDate) : null;
    const endsAt = item.endDate ? new Date(item.endDate) : null;
    return item.status === "active" &&
      (!startsAt || startsAt <= now) &&
      (!endsAt || endsAt >= now);
  });
  if (!subscription) {
    const latestSubscription = subscriptions[0];
    const plan = latestSubscription.planId
      ? await db.collection("subscription_plans").findOne({
          _id: ObjectId.isValid(latestSubscription.planId)
            ? new ObjectId(latestSubscription.planId)
            : latestSubscription.planId,
        })
      : null;
    return {
      accessAllowed: false,
      expired: true,
      subscription: latestSubscription,
      plan,
      expiresAt: latestSubscription.endDate || null,
      daysRemaining: 0,
      warningDays: null,
    };
  }

  const plan = subscription.planId
    ? await db.collection("subscription_plans").findOne({
        _id: ObjectId.isValid(subscription.planId)
          ? new ObjectId(subscription.planId)
          : subscription.planId,
      })
    : null;
  const expiresAt = subscription.endDate ? new Date(subscription.endDate) : null;
  const daysRemaining = expiresAt
    ? Math.max(0, Math.ceil((expiresAt.getTime() - now.getTime()) / 86400000))
    : null;
  const warningDays = [7, 3, 1].includes(daysRemaining) ? daysRemaining : null;
  return {
    accessAllowed: true,
    expired: false,
    subscription,
    plan,
    expiresAt,
    daysRemaining,
    warningDays,
  };
}

function resolveLimit(value, fallback) {
  if (value === "unlimited" || value === null) return Infinity;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

async function getQuotaCollection(db) {
  const collection = db.collection("plan_usage");
  if (!quotaIndexPromise) {
    quotaIndexPromise = collection.createIndex(
      { storeId: 1, resource: 1 },
      { unique: true }
    );
  }
  await quotaIndexPromise;
  return collection;
}

export async function reservePlanQuota(
  db,
  storeId,
  resource,
  currentCount,
  amount,
  limit
) {
  if (!Number.isFinite(limit)) return true;
  if (!ObjectId.isValid(storeId) || !Number.isInteger(amount) || amount <= 0) {
    throw new Error("Invalid plan quota reservation.");
  }

  const collection = await getQuotaCollection(db);
  const quotaFilter = { storeId: new ObjectId(storeId), resource };
  try {
    await collection.updateOne(
      quotaFilter,
      {
        $setOnInsert: {
          count: currentCount,
          createdAt: new Date(),
        },
      },
      { upsert: true }
    );
  } catch (error) {
    if (error?.code !== 11000) throw error;
  }

  const result = await collection.findOneAndUpdate(
    { ...quotaFilter, count: { $lte: limit - amount } },
    { $inc: { count: amount }, $set: { updatedAt: new Date() } },
    { returnDocument: "after" }
  );
  return Boolean(result);
}

export async function releasePlanQuota(db, storeId, resource, amount = 1) {
  if (!ObjectId.isValid(storeId) || !Number.isInteger(amount) || amount <= 0) {
    return;
  }

  const collection = await getQuotaCollection(db);
  await collection.updateOne(
    { storeId: new ObjectId(storeId), resource },
    { $inc: { count: -amount }, $set: { updatedAt: new Date() } }
  );
}

export async function getPlanEntitlements(db, user) {
  if (["super_admin", "admin"].includes(user?.role)) {
    return {
      tier: "premium",
      planName: "Premium",
      storeId: "",
      limits: { ...TIER_DEFAULTS.premium },
    };
  }

  const storeId = getBusinessStoreId(user);
  if (!storeId) {
    return {
      tier: "free",
      planName: "Free",
      storeId: "",
      limits: { ...TIER_DEFAULTS.free },
    };
  }

  const storeObjectId = new ObjectId(storeId);
  const userId = idString(user?.id || user?._id);
  const subscriptionStoreIds = [storeObjectId];
  if (ObjectId.isValid(userId) && userId !== storeId) {
    subscriptionStoreIds.push(new ObjectId(userId));
  }

  const [store, account, subscriptions] = await Promise.all([
    db.collection("stores").findOne({ _id: storeObjectId }),
    ObjectId.isValid(userId)
      ? db.collection("platform_users").findOne({ _id: new ObjectId(userId) })
      : Promise.resolve(null),
    db.collection("subscriptions")
      .find({ storeId: { $in: subscriptionStoreIds } })
      .sort({ createdAt: -1 })
      .toArray(),
  ]);
  const now = new Date();
  const subscription = subscriptions.find((item) => {
    const startsAt = item.startDate ? new Date(item.startDate) : null;
    const endsAt = item.endDate ? new Date(item.endDate) : null;
    return item.status === "active" &&
      (!startsAt || startsAt <= now) &&
      (!endsAt || endsAt >= now);
  });
  const plan = subscription?.planId
    ? await db.collection("subscription_plans").findOne({
        _id: ObjectId.isValid(subscription.planId)
          ? new ObjectId(subscription.planId)
          : subscription.planId,
      })
    : null;
  const hasSubscriptionHistory = subscriptions.length > 0;
  const planName = plan?.name ||
    (hasSubscriptionHistory ? "Free" : store?.subscriptionPlan || account?.subscriptionPlan || "Free");
  const tier = normalizePlanTier(planName);
  const defaults = TIER_DEFAULTS[tier];
  const configuredLimits = plan?.limits || {};

  return {
    tier,
    planName,
    storeId,
    limits: {
      ...defaults,
      maxUsers: resolveLimit(
        configuredLimits.maxUsers ?? configuredLimits.users,
        defaults.maxUsers
      ),
      maxProducts: resolveLimit(
        configuredLimits.maxProducts ?? configuredLimits.products,
        defaults.maxProducts
      ),
    },
  };
}
