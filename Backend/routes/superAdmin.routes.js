import { Router } from "express";
import { ObjectId } from "mongodb";
import { connectDB } from "../config/db.js";
import { verifyToken, requireRole } from "../middleware/authMiddleware.js";
import { listPlatformStores } from "../utils/superAdmin.js";

const router = Router();

router.use(verifyToken, requireRole("super_admin"));

const idString = (value) => value?.toString?.() || "";

async function getStoreSubscriptionStates(db, now = new Date()) {
  const [stores, subscriptions, plans] = await Promise.all([
    listPlatformStores(db),
    db.collection("subscriptions").find({}).toArray(),
    db.collection("subscription_plans").find({}).toArray(),
  ]);
  const storesById = new Map();
  for (const store of stores) {
    for (const id of [store._id, store.ownerId, store.storeId]) {
      const key = idString(id);
      if (key) storesById.set(key, store);
    }
  }
  const subscriptionsByStore = new Map();
  for (const subscription of subscriptions) {
    const store = storesById.get(idString(subscription.storeId));
    if (!store) continue;
    const storeId = idString(store._id);
    const storeSubscriptions = subscriptionsByStore.get(storeId) || [];
    storeSubscriptions.push(subscription);
    subscriptionsByStore.set(storeId, storeSubscriptions);
  }
  const plansById = new Map(plans.map((plan) => [idString(plan._id), plan]));

  return stores.map((store) => {
    const storeId = idString(store._id);
    const storeSubscriptions = subscriptionsByStore.get(storeId) || [];
    const activeSubscriptions = storeSubscriptions
      .filter((subscription) => {
        const startsAt = subscription.startDate
          ? new Date(subscription.startDate).getTime()
          : null;
        const endsAt = subscription.endDate
          ? new Date(subscription.endDate).getTime()
          : null;
        return String(subscription.status || "").toLowerCase() === "active" &&
          (startsAt === null || startsAt <= now.getTime()) &&
          (endsAt === null || endsAt >= now.getTime());
      })
      .sort((left, right) =>
        new Date(right.createdAt || right.startDate || 0) -
        new Date(left.createdAt || left.startDate || 0)
      );
    const latestSubscription = storeSubscriptions
      .slice()
      .sort((left, right) =>
        new Date(right.createdAt || right.startDate || 0) -
        new Date(left.createdAt || left.startDate || 0)
      )[0] || null;
    const subscription = activeSubscriptions[0] || latestSubscription;
    const plan = subscription
      ? plansById.get(idString(subscription.planId))
      : null;

    return {
      id: storeId,
      storeName: store.name || "Unnamed store",
      category: store.businessCategory || "General Store",
      phone: store.phone || "",
      package: plan?.name || store.subscriptionPlan || "Free",
      lastEnroll:
        subscription?.createdAt ||
        subscription?.startDate ||
        store.createdAt ||
        null,
      expiredDate: subscription?.endDate || store.subscriptionEndDate || null,
      status: activeSubscriptions.length || !storeSubscriptions.length
        ? "active"
        : "expired",
    };
  });
}

router.get("/categories", async (_req, res) => {
  try {
    const db = await connectDB();
    const [stores, managedCategories] = await Promise.all([
      listPlatformStores(db),
      db.collection("business_categories").find({}).sort({ name: 1 }).toArray(),
    ]);

    const categoriesByName = new Map();
    for (const category of managedCategories) {
      const key = String(category.name || "").trim().toLowerCase();
      if (!key) continue;
      categoriesByName.set(key, {
        ...category,
        storeCount: 0,
        isDerived: false,
      });
    }

    for (const store of stores) {
      const name = String(store.businessCategory || "").trim();
      const key = name.toLowerCase();
      if (!key) continue;

      const category = categoriesByName.get(key);
      if (category) {
        category.storeCount += 1;
      } else {
        categoriesByName.set(key, {
          _id: `store-category:${encodeURIComponent(key)}`,
          name,
          description: "",
          isActive: true,
          storeCount: 1,
          isDerived: true,
        });
      }
    }

    const categories = [...categoriesByName.values()].sort((left, right) =>
      left.name.localeCompare(right.name)
    );
    res.json({ categories });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/categories", async (req, res) => {
  try {
    const name = String(req.body?.name || "").trim();
    if (!name) {
      return res.status(400).json({ error: "Category name is required" });
    }

    const db = await connectDB();
    const normalizedName = name.toLowerCase();
    const [existing, stores] = await Promise.all([
      db.collection("business_categories").findOne({ normalizedName }),
      listPlatformStores(db),
    ]);
    const existsOnStore = stores.some(
      (store) =>
        String(store.businessCategory || "").trim().toLowerCase() === normalizedName
    );
    if (existing || existsOnStore) {
      return res.status(409).json({ error: "Category already exists" });
    }

    const category = {
      name,
      normalizedName,
      description: String(req.body?.description || "").trim(),
      isActive: req.body?.isActive !== false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const result = await db.collection("business_categories").insertOne(category);
    res.status(201).json({
      category: { ...category, _id: result.insertedId, storeCount: 0, isDerived: false },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put("/categories/:id", async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: "Valid category ID required" });
    }

    const db = await connectDB();
    const categoryId = new ObjectId(req.params.id);
    const category = await db.collection("business_categories").findOne({ _id: categoryId });
    if (!category) {
      return res.status(404).json({ error: "Category not found" });
    }

    const updateData = { updatedAt: new Date() };
    if (typeof req.body?.description === "string") {
      updateData.description = req.body.description.trim();
    }
    if (typeof req.body?.isActive === "boolean") {
      updateData.isActive = req.body.isActive;
    }

    await db.collection("business_categories").updateOne(
      { _id: categoryId },
      { $set: updateData }
    );
    res.json({
      category: {
        ...category,
        ...updateData,
        storeCount: 0,
        isDerived: false,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete("/categories/:id", async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: "Valid category ID required" });
    }

    const db = await connectDB();
    const categoryId = new ObjectId(req.params.id);
    const category = await db.collection("business_categories").findOne({ _id: categoryId });
    if (!category) {
      return res.status(404).json({ error: "Category not found" });
    }

    const stores = await listPlatformStores(db);
    const isUsed = stores.some(
      (store) =>
        String(store.businessCategory || "").trim().toLowerCase() ===
        String(category.name || "").trim().toLowerCase()
    );
    if (isUsed) {
      return res.status(409).json({ error: "Cannot delete a category used by stores" });
    }

    await db.collection("business_categories").deleteOne({ _id: categoryId });
    res.json({ message: "Category deleted successfully" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/subscription-report", async (_req, res) => {
  try {
    const db = await connectDB();
    const [stores, subscriptions, plans, payments] = await Promise.all([
      listPlatformStores(db),
      db.collection("subscriptions").find({}).toArray(),
      db.collection("subscription_plans").find({}).toArray(),
      db.collection("subscription_payments").find({}).toArray(),
    ]);

    const idString = (value) => value?.toString?.() || "";
    const storesById = new Map();
    for (const store of stores) {
      for (const storeId of [store._id, store.ownerId, store.storeId]) {
        const key = idString(storeId);
        if (key) storesById.set(key, store);
      }
    }
    const plansById = new Map(
      plans.map((plan) => [idString(plan._id), plan])
    );
    const freePlan =
      plans.find(
        (plan) =>
          plan.isActive !== false &&
          (plan.priceEnabled === false ||
            Number(plan.offerPrice ?? plan.subscriptionPrice ?? plan.price) <= 0 ||
            /free/i.test(String(plan.name || "")))
      ) ||
      plans.find(
        (plan) =>
          plan.priceEnabled === false ||
          Number(plan.offerPrice ?? plan.subscriptionPrice ?? plan.price) <= 0 ||
          /free/i.test(String(plan.name || ""))
      );
    const paymentsById = new Map(
      payments.map((payment) => [idString(payment._id), payment])
    );
    const now = Date.now();

    const report = subscriptions
      .map((subscription) => {
        const store = storesById.get(idString(subscription.storeId));
        const plan = plansById.get(idString(subscription.planId));
        const payment = paymentsById.get(idString(subscription.paymentId));
        const endDate = subscription.endDate
          ? new Date(subscription.endDate)
          : null;
        const subscriptionStatus = String(subscription.status || "pending")
          .toLowerCase();
        const status =
          subscriptionStatus === "active" &&
          endDate &&
          endDate.getTime() <= now
            ? "expired"
            : subscriptionStatus;

        return {
          id: idString(subscription._id),
          lastEnroll: subscription.createdAt || subscription.startDate || null,
          storeName: store?.name || "Unknown store",
          category: store?.businessCategory || "General Store",
          startDate: subscription.startDate || null,
          endDate: subscription.endDate || null,
          package: plan?.name || "Unknown plan",
          gatewayMethod: payment?.gateway || subscription.paymentMethod || "N/A",
          status,
        };
      });

    const storesWithSubscriptions = new Set(
      subscriptions
        .map((subscription) =>
          storesById.get(idString(subscription.storeId))
        )
        .filter(Boolean)
        .map((store) => idString(store._id))
    );
    for (const store of stores) {
      const storeId = idString(store._id);
      if (
        !storeId ||
        storesWithSubscriptions.has(storeId) ||
        !/free/i.test(String(store.subscriptionPlan || "Free"))
      ) {
        continue;
      }

      report.push({
        id: `free-${storeId}`,
        lastEnroll: store.createdAt || null,
        storeName: store.name || "Unknown store",
        category: store.businessCategory || "General Store",
        startDate: store.createdAt || null,
        endDate: store.subscriptionEndDate || null,
        package: freePlan?.name || store.subscriptionPlan || "Free",
        gatewayMethod: "Free",
        status: String(store.status || "active").toLowerCase(),
      });
    }

    report.sort(
      (left, right) =>
        new Date(right.lastEnroll || 0) - new Date(left.lastEnroll || 0)
    );

    res.json({ subscriptions: report });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get("/manual-payment-report", async (_req, res) => {
  try {
    const db = await connectDB();
    const [payments, stores, subscriptions, plans] = await Promise.all([
      db.collection("subscription_payments").find({}).toArray(),
      listPlatformStores(db),
      db.collection("subscriptions").find({}).toArray(),
      db.collection("subscription_plans").find({}).toArray(),
    ]);
    const storesById = new Map();
    for (const store of stores) {
      for (const id of [store._id, store.ownerId, store.storeId]) {
        const key = idString(id);
        if (key) storesById.set(key, store);
      }
    }
    const plansById = new Map(plans.map((plan) => [idString(plan._id), plan]));
    const subscriptionsByPayment = new Map(
      subscriptions
        .filter((subscription) => subscription.paymentId)
        .map((subscription) => [idString(subscription.paymentId), subscription])
    );
    const paymentIds = new Set(
      payments.map((payment) => idString(payment._id))
    );
    const formatPaymentStatus = (value) => {
      const status = String(value || "pending").toLowerCase();
      if (["paid", "approved", "active"].includes(status)) return "Approved";
      if (["failed", "rejected", "activation_failed", "cancelled", "canceled"].includes(status)) {
        return "Rejected";
      }
      if (["initiated", "processing", "pending"].includes(status)) return "Pending";
      return status.replace(/[_-]/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
    };
    const report = payments
      .filter((payment) => String(payment.gateway || "").toLowerCase() === "manual")
      .map((payment) => {
        const subscription = subscriptionsByPayment.get(idString(payment._id));
        const store = storesById.get(idString(payment.storeId));
        const plan = plansById.get(
          idString(subscription?.planId || payment.planId)
        );
        return {
          id: idString(payment._id),
          date: payment.createdAt || null,
          storeName: store?.name || "Unknown store",
          category: store?.businessCategory || "General Store",
          package: plan?.name || payment.planName || "Unknown plan",
          started: subscription?.startDate || null,
          end: subscription?.endDate || payment.endDate || null,
          gatewayMethod: "Manual",
          status: formatPaymentStatus(payment.status),
        };
      });

    for (const subscription of subscriptions) {
      if (
        !/manual/i.test(String(subscription.paymentMethod || "")) ||
        (subscription.paymentId && paymentIds.has(idString(subscription.paymentId)))
      ) {
        continue;
      }
      const store = storesById.get(idString(subscription.storeId));
      const plan = plansById.get(idString(subscription.planId));
      report.push({
        id: `subscription-${idString(subscription._id)}`,
        date: subscription.createdAt || subscription.startDate || null,
        storeName: store?.name || "Unknown store",
        category: store?.businessCategory || "General Store",
        package: plan?.name || "Unknown plan",
        started: subscription.startDate || null,
        end: subscription.endDate || null,
        gatewayMethod: "Manual",
        status: ["pending", "initiated", "processing"].includes(
          String(subscription.status || "").toLowerCase()
        )
          ? "Pending"
          : ["failed", "rejected", "activation_failed"].includes(
              String(subscription.status || "").toLowerCase()
            )
            ? "Rejected"
            : "Approved",
      });
    }

    report.sort(
      (left, right) => new Date(right.date || 0) - new Date(left.date || 0)
    );
    res.json({ payments: report });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get("/active-store-report", async (_req, res) => {
  try {
    const db = await connectDB();
    const stores = await getStoreSubscriptionStates(db);
    res.json({ stores: stores.filter((store) => store.status === "active") });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get("/expired-store-report", async (_req, res) => {
  try {
    const db = await connectDB();
    const stores = await getStoreSubscriptionStates(db);
    res.json({ stores: stores.filter((store) => store.status === "expired") });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get("/dashboard", async (req, res) => {
  try {
    const db = await connectDB();
    const currentYear = new Date().getUTCFullYear();
    const parseYear = (value) => {
      const year = Number.parseInt(value, 10);
      return Number.isInteger(year) && year >= 2000 && year <= 2100
        ? year
        : currentYear;
    };
    const subscriptionYear = parseYear(req.query.subYear);
    const financeYear = parseYear(req.query.finYear);

    const [stores, subscriptions, plans, businessCategories] = await Promise.all([
      listPlatformStores(db),
      db.collection("subscriptions").find({}).toArray(),
      db.collection("subscription_plans").find({}).toArray(),
      db.collection("business_categories").find({}).toArray(),
    ]);

    const totalCategories = new Set([
      ...businessCategories.map((category) =>
        String(category.name || "").trim().toLowerCase()
      ),
      ...stores.map((store) =>
        String(store.businessCategory || "").trim().toLowerCase()
      ),
    ].filter(Boolean)).size;
    const activePlans = plans.filter((plan) => plan.isActive !== false);
    const plansById = new Map(plans.map((plan) => [plan._id.toString(), plan]));
    const subscriptionPlan = (item) =>
      plansById.get(item.planId?.toString()) || null;
    const inYear = (date, year) => {
      if (!date) return false;
      const timestamp = new Date(date).getTime();
      return timestamp >= Date.UTC(year, 0, 1) &&
        timestamp < Date.UTC(year + 1, 0, 1);
    };
    const subscriptionsInYear = (year) =>
      subscriptions.filter((item) => inYear(item.createdAt, year));

    const buildYearData = (year) => {
      const yearSubscriptions = subscriptionsInYear(year);
      const freeCount = yearSubscriptions.filter((item) => {
        const plan = subscriptionPlan(item);
        return Number(plan?.price || 0) <= 0 ||
          /free/i.test(plan?.name || "");
      }).length;
      const premiumCount = yearSubscriptions.filter((item) =>
        /premium/i.test(subscriptionPlan(item)?.name || "")
      ).length;
      const yearEnd = Date.UTC(year + 1, 0, 1);
      const expiredBusinesses = subscriptions.filter((item) => {
        const endDate = item.endDate ? new Date(item.endDate).getTime() : NaN;
        return Number.isFinite(endDate) && endDate < yearEnd &&
          !["cancelled", "canceled"].includes(String(item.status || "").toLowerCase());
      }).length;
      const monthlyFinance = Array.from({ length: 12 }, (_, index) => ({
        month: new Date(Date.UTC(2020, index, 1)).toLocaleString("en", {
          month: "short",
          timeZone: "UTC",
        }),
        amount: 0,
      }));

      for (const item of yearSubscriptions) {
        const month = new Date(item.createdAt).getUTCMonth();
        const amount = Number(item.amount ?? item.paidAmount ?? subscriptionPlan(item)?.price ?? 0);
        if (Number.isFinite(amount)) monthlyFinance[month].amount += amount;
      }

      const recentUsers = stores
        .filter((store) => inYear(store.createdAt, year))
        .sort((left, right) =>
          new Date(right.createdAt || 0) - new Date(left.createdAt || 0)
        )
        .slice(0, 10)
        .map((store, index) => {
          const storeId = store._id?.toString();
          const latestSubscription = subscriptions
            .filter((item) =>
              item.storeId?.toString() === storeId ||
              item.storeId?.toString() === store.ownerId?.toString() ||
              item.storeId?.toString() === store.storeId?.toString()
            )
            .sort((left, right) =>
              new Date(right.createdAt || 0) - new Date(left.createdAt || 0)
            )[0];
          return {
            id: storeId,
            sl: index + 1,
            dateTime: store.createdAt
              ? new Date(store.createdAt).toLocaleString("en", {
                  day: "2-digit",
                  month: "short",
                  year: "numeric",
                })
              : "",
            name: store.name || "Unnamed store",
            category: store.businessCategory || "General Store",
            phone: store.phone || "",
            plan: subscriptionPlan(latestSubscription || {})?.name ||
              store.subscriptionPlan ||
              "Free",
          };
        });

      const kpis = {
        totalShops: stores.filter((store) =>
          !store.createdAt || new Date(store.createdAt).getTime() < yearEnd
        ).length,
        expiredBusinesses,
        planSubscribes: yearSubscriptions.length,
        totalCategories,
        totalPlans: activePlans.length,
      };

      return {
        kpis,
        subscriptionSummary: { free: freeCount, premium: premiumCount },
        radarData: [
          { metric: "Free Plan", value: freeCount, fullMark: Math.max(1, yearSubscriptions.length) },
          {
            metric: "Active Users",
            value: stores.filter((store) => store.status !== "inactive").length,
            fullMark: Math.max(1, stores.length),
          },
          {
            metric: "Renewals",
            value: yearSubscriptions.filter((item) => item.status === "active").length,
            fullMark: Math.max(1, yearSubscriptions.length),
          },
          { metric: "Premium", value: premiumCount, fullMark: Math.max(1, yearSubscriptions.length) },
          {
            metric: "Trials",
            value: yearSubscriptions.filter((item) =>
              /trial/i.test(subscriptionPlan(item)?.name || "")
            ).length,
            fullMark: Math.max(1, yearSubscriptions.length),
          },
        ],
        totalSubscriptionAmount: `$${monthlyFinance
          .reduce((sum, item) => sum + item.amount, 0)
          .toFixed(2)}`,
        monthlyFinance,
        recentUsers,
      };
    };

    const data = {
      [subscriptionYear]: buildYearData(subscriptionYear),
      [financeYear]: buildYearData(financeYear),
    };
    res.json({ data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
