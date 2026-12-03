import { Router } from "express";
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import SSLCommerzPayment from "sslcommerz-lts";
import { connectDB } from "../../config/db.js";
import {
  verifyToken,
  requirePermission,
  requireRole,
} from "../../middleware/authMiddleware.js";
import {
  getBusinessStoreId,
  getPlanEntitlements,
  getSubscriptionAccess,
} from "../../utils/planEntitlements.js";
import { decryptSecret } from "../../utils/secretEncryption.js";
import { paymentGatewayEnvName } from "../../utils/backendEnvironment.js";

const router = Router();
let subscriptionPaymentIndexPromise;

const frontendUrl = () => (process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/$/, "");
const publicApiUrl = () => (
  process.env.PUBLIC_API_URL ||
  process.env.API_URL ||
  process.env.BACKEND_URL ||
  process.env.NEXT_PUBLIC_API_URL ||
  `http://localhost:${process.env.PORT || 5000}`
).replace(/\/api\/?$/, "").replace(/\/$/, "");

function getPlanPrice(plan) {
  if (plan.priceEnabled === false) return 0;
  const offerPrice = Number(plan.offerPrice);
  const hasOfferPrice = plan.offerPrice !== null &&
    plan.offerPrice !== undefined &&
    plan.offerPrice !== "" &&
    Number.isFinite(offerPrice) &&
    offerPrice > 0;
  const amount = hasOfferPrice
    ? offerPrice
    : Number(plan.subscriptionPrice ?? plan.price);
  return Number.isFinite(amount) && amount >= 0 ? amount : NaN;
}

function getPlanDuration(plan) {
  const duration = Number(plan.durationInDays);
  if (Number.isInteger(duration) && duration > 0) return duration;
  const interval = String(plan.interval || "").toLowerCase();
  if (interval.includes("year")) return 365;
  if (interval.includes("month")) return 30;
  return 30;
}

function getPaymentGatewaySecret(gatewayId, credentials, key) {
  const environmentValue = process.env[paymentGatewayEnvName(gatewayId, key)];
  return environmentValue || decryptSecret(credentials[key]);
}

function hasPaymentGatewaySecret(gatewayId, credentials, key) {
  return Boolean(
    process.env[paymentGatewayEnvName(gatewayId, key)] || credentials[key]
  );
}

function isPlanActive(plan) {
  return plan.isActive !== false && String(plan.status || "").toLowerCase() !== "inactive";
}

function normalizePlan(body, existing = {}) {
  const name = String(body.packageName ?? body.name ?? existing.name ?? "").trim();
  const legacyInterval = String(existing.interval || "").toLowerCase();
  const legacyDuration = legacyInterval.includes("year")
    ? 365
    : legacyInterval.includes("month")
      ? 30
      : 0;
  const durationInDays = Number(body.durationInDays ?? existing.durationInDays ?? legacyDuration);
  const subscriptionPrice = Number(body.subscriptionPrice ?? body.price ?? existing.subscriptionPrice ?? existing.price);
  const rawOfferPrice = body.offerPrice === undefined ? existing.offerPrice : body.offerPrice;
  const offerPrice = rawOfferPrice === "" || rawOfferPrice === null || rawOfferPrice === undefined
    ? null
    : Number(rawOfferPrice);
  const statusValue = body.status ?? existing.status ?? existing.isActive ?? true;
  const isActive = statusValue === true || statusValue === "Active" || statusValue === "active";
  const priceEnabled = body.priceEnabled === undefined
    ? existing.priceEnabled !== false
    : body.priceEnabled === true || body.priceEnabled === "on";

  if (
    !name ||
    name.length > 100 ||
    !Number.isInteger(durationInDays) ||
    durationInDays < 1 ||
    durationInDays > 36500 ||
    !Number.isFinite(subscriptionPrice) ||
    subscriptionPrice < 0 ||
    (offerPrice !== null && (!Number.isFinite(offerPrice) || offerPrice < 0))
  ) {
    return null;
  }

  return {
    name,
    durationInDays,
    interval: "custom",
    offerPrice,
    subscriptionPrice,
    price: subscriptionPrice,
    priceEnabled,
    status: isActive ? "Active" : "Inactive",
    isActive,
    currency: String(body.currency ?? existing.currency ?? "BDT").slice(0, 10),
    features: Array.isArray(body.features)
      ? body.features.map((feature) => String(feature).trim().slice(0, 250)).filter(Boolean).slice(0, 30)
      : existing.features || [],
    limits: body.limits && typeof body.limits === "object" ? body.limits : existing.limits || {},
    updatedAt: new Date(),
  };
}

async function findPlan(db, id) {
  if (!ObjectId.isValid(id)) return null;
  return db.collection("subscription_plans").findOne({ _id: new ObjectId(id) });
}

async function activatePayment(db, payment, extra = {}) {
  const paymentCollection = db.collection("subscription_payments");
  let claim = await paymentCollection.updateOne(
    { _id: payment._id, status: "initiated" },
    { $set: { status: "processing", processingAt: new Date(), ...extra } }
  );
  if (!claim.modifiedCount) {
    const currentPayment = await paymentCollection.findOne({ _id: payment._id });
    const staleBefore = new Date(Date.now() - 2 * 60 * 1000);
    if (
      currentPayment?.status !== "processing" ||
      !currentPayment.processingAt ||
      currentPayment.processingAt >= staleBefore
    ) {
      return currentPayment;
    }
    claim = await paymentCollection.updateOne(
      { _id: payment._id, status: "processing", processingAt: currentPayment.processingAt },
      { $set: { processingAt: new Date(), ...extra } }
    );
    if (!claim.modifiedCount) return paymentCollection.findOne({ _id: payment._id });
  }

  if (!subscriptionPaymentIndexPromise) {
    subscriptionPaymentIndexPromise = db.collection("subscriptions").createIndex(
      { paymentId: 1 },
      { unique: true, sparse: true }
    );
  }
  await subscriptionPaymentIndexPromise;

  const now = new Date();
  try {
    let subscription = await db.collection("subscriptions").findOne({ paymentId: payment._id });
    if (!subscription) {
      const latest = await db.collection("subscriptions")
        .find({ storeId: payment.storeId, status: "active", endDate: { $gt: now } })
        .sort({ endDate: -1 })
        .limit(1)
        .next();
      const startDate = latest ? new Date(latest.endDate) : now;
      const endDate = new Date(startDate.getTime() + payment.durationInDays * 86400000);
      const inserted = await db.collection("subscriptions").insertOne({
        storeId: payment.storeId,
        planId: payment.planId,
        startDate,
        endDate,
        status: "active",
        paymentMethod: payment.gateway,
        paymentId: payment._id,
        createdAt: now,
        updatedAt: now,
      });
      subscription = { _id: inserted.insertedId, endDate };
    }
    await paymentCollection.updateOne(
      { _id: payment._id, status: "processing" },
      { $set: { status: "paid", activatedAt: now, endDate: subscription.endDate, updatedAt: now } }
    );
  } catch (error) {
    await paymentCollection.updateOne(
      { _id: payment._id, status: "processing" },
      { $set: { status: "activation_failed", activationError: error.message, updatedAt: new Date() } }
    );
    throw error;
  }
  return paymentCollection.findOne({ _id: payment._id });
}

function subscriptionReturnUrl(slug, result) {
  if (!slug) return `${frontendUrl()}/login?payment=${result}`;
  return `${frontendUrl()}/${encodeURIComponent(slug)}/admin/subscriptions?payment=${result}`;
}

async function handleSslCommerzSuccess(req, res) {
  try {
    const tranId = String(req.body?.tran_id || req.query?.tran_id || "");
    const validationId = String(req.body?.val_id || req.query?.val_id || "");
    const db = await connectDB();
    const payment = await db.collection("subscription_payments").findOne({
      tranId,
      gateway: "sslcommerz",
    });
    if (!payment || !validationId) {
      return res.redirect(subscriptionReturnUrl(payment?.storeSlug, "failed"));
    }

    if (payment.status !== "paid") {
      const settings = await db.collection("settings").findOne(
        { isGlobal: true },
        { projection: { "paymentGateways.sslcommerz": 1 } }
      );
      const gateway = settings?.paymentGateways?.sslcommerz;
      const credentials = gateway?.credentialsEncrypted || {};
      if (
        !hasPaymentGatewaySecret("sslcommerz", credentials, "STORE_ID") ||
        !hasPaymentGatewaySecret("sslcommerz", credentials, "STORE_PASSWORD")
      ) {
        return res.redirect(subscriptionReturnUrl(payment.storeSlug, "failed"));
      }

      const ssl = new SSLCommerzPayment(
        getPaymentGatewaySecret("sslcommerz", credentials, "STORE_ID"),
        getPaymentGatewaySecret("sslcommerz", credentials, "STORE_PASSWORD"),
        gateway.mode === "Live"
      );
      const result = await ssl.validate({ val_id: validationId });
      const verifiedAmount = Number(result.amount);
      const sameAmount = Number.isFinite(verifiedAmount) &&
        Math.abs(verifiedAmount - Number(payment.amount)) < 0.01;
      const valid = ["VALID", "VALIDATED"].includes(String(result.status || "").toUpperCase()) &&
        String(result.tran_id) === payment.tranId &&
        sameAmount &&
        String(result.currency || "").toUpperCase() === "BDT";
      if (!valid) {
        await db.collection("subscription_payments").updateOne(
          { _id: payment._id, status: "initiated" },
          { $set: { status: "failed", validationStatus: String(result.status || "invalid"), updatedAt: new Date() } }
        );
        return res.redirect(subscriptionReturnUrl(payment.storeSlug, "failed"));
      }
      const activatedPayment = await activatePayment(db, payment, {
        validationId,
        bankTransactionId: String(result.bank_tran_id || ""),
        validatedAt: new Date(),
      });
      if (activatedPayment?.status !== "paid") {
        return res.redirect(subscriptionReturnUrl(
          payment.storeSlug,
          activatedPayment?.status === "processing" ? "pending" : "failed"
        ));
      }
    }
    return res.redirect(subscriptionReturnUrl(payment.storeSlug, "success"));
  } catch (error) {
    console.error("SSLCommerz subscription callback failed:", error);
    return res.redirect(subscriptionReturnUrl("", "failed"));
  }
}

router.post("/payments/sslcommerz/success", handleSslCommerzSuccess);
router.get("/payments/sslcommerz/success", handleSslCommerzSuccess);
async function handleSslCommerzExit(req, res, status) {
  try {
    const tranId = String(req.body?.tran_id || req.query?.tran_id || "");
    const db = await connectDB();
    const result = await db.collection("subscription_payments").findOneAndUpdate(
      { tranId, gateway: "sslcommerz", status: "initiated" },
      { $set: { status, updatedAt: new Date() } },
      { returnDocument: "after" }
    );
    const payment = result?.value || result;
    return res.redirect(subscriptionReturnUrl(payment?.storeSlug, status));
  } catch (error) {
    console.error(`SSLCommerz ${status} callback failed:`, error);
    return res.redirect(subscriptionReturnUrl("", status));
  }
}

router.post("/payments/sslcommerz/failure", (req, res) => handleSslCommerzExit(req, res, "failed"));
router.post("/payments/sslcommerz/cancel", (req, res) => handleSslCommerzExit(req, res, "cancelled"));

router.use(verifyToken);

router.get("/entitlements", async (req, res) => {
  try {
    const db = await connectDB();
    const entitlements = await getPlanEntitlements(db, req.user);
    res.json({
      entitlements: {
        ...entitlements,
        limits: Object.fromEntries(
          Object.entries(entitlements.limits).map(([key, value]) => [
            key,
            Number.isFinite(value) ? value : "unlimited",
          ])
        ),
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/status", async (req, res) => {
  try {
    const db = await connectDB();
    const access = await getSubscriptionAccess(db, req.user);
    res.json({
      accessAllowed: access.accessAllowed,
      expired: access.expired,
      expiresAt: access.expiresAt,
      daysRemaining: access.daysRemaining,
      warningDays: access.warningDays,
      plan: access.plan ? { _id: access.plan._id, name: access.plan.name } : null,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get all subscription plans (requires subscriptions.view permission)
router.get("/plans", async (_req, res) => {
  try {
    const db = await connectDB();
    const plans = (await db.collection("subscription_plans").find({}).toArray())
      .filter(isPlanActive);
    res.json({ plans });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/plans/manage", requireRole("super_admin"), async (_req, res) => {
  try {
    const db = await connectDB();
    const plans = await db.collection("subscription_plans").find({}).sort({ createdAt: -1 }).toArray();
    res.json({ plans });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create subscription plan (requires subscriptions.create permission)
router.post("/plans", requireRole("super_admin"), async (req, res) => {
  try {
    const plan = normalizePlan(req.body);
    if (!plan) return res.status(400).json({ error: "Enter a valid plan name, duration, and prices." });
    const db = await connectDB();
    plan.createdAt = new Date();
    const result = await db.collection("subscription_plans").insertOne(plan);
    res.status(201).json({ plan: { ...plan, _id: result.insertedId } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get single subscription plan (requires subscriptions.view permission)
router.get("/plans/:id", requireRole("super_admin"), async (req, res) => {
  try {
    const db = await connectDB();
    const plan = await db.collection("subscription_plans").findOne({ _id: new ObjectId(req.params.id) });
    
    if (!plan) {
      return res.status(404).json({ error: "Plan not found" });
    }
    
    res.json({ plan });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update subscription plan (requires subscriptions.update permission)
router.put("/plans/:id", requireRole("super_admin"), async (req, res) => {
  try {
    const db = await connectDB();
    const existing = await findPlan(db, req.params.id);
    if (!existing) return res.status(404).json({ error: "Plan not found" });
    const updateData = normalizePlan(req.body, existing);
    if (!updateData) return res.status(400).json({ error: "Enter a valid plan name, duration, and prices." });
    const result = await db.collection("subscription_plans").findOneAndUpdate(
      { _id: existing._id },
      { $set: updateData },
      { returnDocument: "after" }
    );

    res.json({ plan: result?.value || result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete subscription plan (requires subscriptions.delete permission)
router.delete("/plans/:id", requireRole("super_admin"), async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid plan ID." });
    const db = await connectDB();
    
    // Check if plan has active subscriptions
    const subCount = await db.collection("subscriptions").countDocuments({ 
      planId: new ObjectId(req.params.id),
      status: "active"
    });
    
    if (subCount > 0) {
      return res.status(400).json({ error: "Cannot delete plan with active subscriptions" });
    }

    await db.collection("subscription_plans").deleteOne({ _id: new ObjectId(req.params.id) });
    res.json({ message: "Plan deleted successfully" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/checkout", async (req, res) => {
  try {
    const storeId = getBusinessStoreId(req.user);
    if (!storeId || req.user.role === "super_admin" || req.user.role === "admin") {
      return res.status(403).json({ error: "Only a business account can purchase a plan." });
    }
    const db = await connectDB();
    const plan = await findPlan(db, req.body?.planId);
    if (!plan || !isPlanActive(plan)) {
      return res.status(404).json({ error: "This plan is not available for purchase." });
    }
    const amount = getPlanPrice(plan);
    const durationInDays = getPlanDuration(plan);
    if (!Number.isFinite(amount) || durationInDays < 1) {
      return res.status(400).json({ error: "This plan has invalid pricing or duration settings." });
    }
    const storeObjectId = new ObjectId(storeId);
    const store = await db.collection("stores").findOne({ _id: storeObjectId });

    if (amount === 0) {
      const now = new Date();
      const latest = await db.collection("subscriptions")
        .find({ storeId: storeObjectId, status: "active", endDate: { $gt: now } })
        .sort({ endDate: -1 })
        .limit(1)
        .next();
      const startDate = latest ? new Date(latest.endDate) : now;
      const endDate = new Date(startDate.getTime() + durationInDays * 86400000);
      await db.collection("subscriptions").insertOne({
        storeId: storeObjectId,
        planId: plan._id,
        startDate,
        endDate,
        status: "active",
        paymentMethod: "free",
        createdAt: now,
        updatedAt: now,
      });
      return res.json({ activated: true, endDate });
    }

    const settings = await db.collection("settings").findOne(
      { isGlobal: true },
      { projection: { "paymentGateways.sslcommerz": 1, "paymentGateways.manual": 1 } }
    );
    const gateways = settings?.paymentGateways || {};
    const requestedGateway = String(req.body?.gateway || "");
    const gateway = gateways[requestedGateway];
    if (!gateway || gateway.status !== "Active" || !["sslcommerz", "manual"].includes(requestedGateway)) {
      return res.status(400).json({ error: "Selected payment method is not currently available." });
    }

    const transactionId = `SUB-${randomUUID()}`;
    const payment = {
      tranId: transactionId,
      storeId: storeObjectId,
      storeSlug: store?.slug || req.user.slug || "",
      userId: ObjectId.isValid(req.user.id) ? new ObjectId(req.user.id) : null,
      planId: plan._id,
      planName: plan.name,
      durationInDays,
      amount: Number(amount.toFixed(2)),
      currency: "BDT",
      gateway: requestedGateway,
      status: "initiated",
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    if (requestedGateway === "manual") {
      const supplied = req.body?.paymentDetails || {};
      const details = {};
      for (const field of gateway.customFields || []) {
        const value = String(supplied[String(field.id)] || "").trim();
        if (field.requirement === "Required" && !value) {
          return res.status(400).json({ error: `${field.label} is required.` });
        }
        if (value) details[field.label] = value.slice(0, 250);
      }
      payment.paymentDetails = details;
      if (req.body?.proofImage) {
        const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(
          String(req.body.proofImage)
        );
        if (gateway.acceptImage !== "Yes" || !match) {
          return res.status(400).json({ error: "Upload a supported payment proof image." });
        }
        const image = Buffer.from(match[2], "base64");
        if (!image.length || image.length > 1024 * 1024) {
          return res.status(413).json({ error: "Payment proof image must be 1 MB or smaller." });
        }
        payment.proofImage = {
          contentType: match[1],
          data: match[2],
          size: image.length,
        };
      }
      payment.status = "initiated";
      const inserted = await db.collection("subscription_payments").insertOne(payment);
      const activatedPayment = await activatePayment(db, { ...payment, _id: inserted.insertedId });
      if (activatedPayment?.status !== "paid") {
        return res.status(500).json({ error: "Manual payment could not activate the subscription." });
      }
      return res.json({ activated: true, message: "Manual payment submitted and the subscription is active." });
    }

    const credentials = gateway.credentialsEncrypted || {};
    if (
      !hasPaymentGatewaySecret("sslcommerz", credentials, "STORE_ID") ||
      !hasPaymentGatewaySecret("sslcommerz", credentials, "STORE_PASSWORD")
    ) {
      return res.status(503).json({ error: "SSLCommerz credentials are not configured." });
    }
    const inserted = await db.collection("subscription_payments").insertOne(payment);
    try {
      const ssl = new SSLCommerzPayment(
        getPaymentGatewaySecret("sslcommerz", credentials, "STORE_ID"),
        getPaymentGatewaySecret("sslcommerz", credentials, "STORE_PASSWORD"),
        gateway.mode === "Live"
      );
      const callbackBase = `${publicApiUrl()}/api/subscriptions/payments/sslcommerz`;
      const customerName = String(req.user.name || store?.name || "Business customer").slice(0, 100);
      const customerEmail = String(req.user.email || "").slice(0, 100);
      const response = await ssl.init({
        total_amount: payment.amount,
        currency: "BDT",
        tran_id: transactionId,
        success_url: `${callbackBase}/success`,
        fail_url: `${callbackBase}/failure`,
        cancel_url: `${callbackBase}/cancel`,
        ipn_url: `${callbackBase}/success`,
        shipping_method: "NO",
        product_name: `Subscription: ${plan.name}`,
        product_category: "Subscription",
        product_profile: "non-physical-goods",
        cus_name: customerName,
        cus_email: customerEmail || "customer@example.com",
        cus_add1: String(store?.address || "Bangladesh").slice(0, 100),
        cus_city: String(store?.city || "Dhaka").slice(0, 50),
        cus_postcode: "1000",
        cus_country: "Bangladesh",
        cus_phone: String(req.user.phone || "01700000000").slice(0, 20),
        ship_name: customerName,
        ship_add1: String(store?.address || "Bangladesh").slice(0, 100),
        ship_city: String(store?.city || "Dhaka").slice(0, 50),
        ship_postcode: "1000",
        ship_country: "Bangladesh",
      });
      const checkoutUrl = response?.GatewayPageURL;
      let checkoutHost = "";
      let checkoutProtocol = "";
      try {
        const parsedCheckoutUrl = new URL(checkoutUrl);
        checkoutHost = parsedCheckoutUrl.hostname.toLowerCase();
        checkoutProtocol = parsedCheckoutUrl.protocol;
      } catch {
        checkoutHost = checkoutProtocol = "";
      }
      if (
        checkoutProtocol !== "https:" ||
        !["sandbox.sslcommerz.com", "securepay.sslcommerz.com"].includes(checkoutHost)
      ) {
        throw new Error("SSLCommerz did not return a valid checkout URL.");
      }
      await db.collection("subscription_payments").updateOne(
        { _id: inserted.insertedId },
        { $set: { sessionKey: response.sessionkey || "", updatedAt: new Date() } }
      );
      return res.json({ checkoutUrl });
    } catch (error) {
      await db.collection("subscription_payments").updateOne(
        { _id: inserted.insertedId, status: "initiated" },
        { $set: { status: "failed", error: error.message, updatedAt: new Date() } }
      );
      throw error;
    }
  } catch (error) {
    console.error("Subscription checkout failed:", error);
    res.status(500).json({ error: "Could not start subscription checkout." });
  }
});
// Get all subscriptions (requires subscriptions.view permission)
router.get("/", requirePermission("subscriptions", "view"), async (req, res) => {
  try {
    const db = await connectDB();
    const storeId = req.user.storeId || req.query.storeId;
    
    const filter = storeId ? { storeId: new ObjectId(storeId) } : {};
    const subscriptions = await db.collection("subscriptions").find(filter).sort({ createdAt: -1 }).toArray();
    res.json({ subscriptions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create subscription (requires subscriptions.create permission)
router.post("/", requirePermission("subscriptions", "create"), async (req, res) => {
  try {
    const { storeId, planId, startDate, endDate, status, paymentMethod, notes } = req.body;
    
    if (!storeId || !planId) {
      return res.status(400).json({ error: "Store ID and Plan ID are required" });
    }

    const db = await connectDB();
    
    const subscription = {
      storeId: new ObjectId(storeId),
      planId: new ObjectId(planId),
      startDate: new Date(startDate),
      endDate: new Date(endDate),
      status: status || "active",
      paymentMethod: paymentMethod || "manual",
      notes: notes?.trim() || "",
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await db.collection("subscriptions").insertOne(subscription);
    res.status(201).json({ subscription: { ...subscription, _id: result.insertedId } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get single subscription (requires subscriptions.view permission)
router.get("/:id", requirePermission("subscriptions", "view"), async (req, res) => {
  try {
    const db = await connectDB();
    const subscription = await db.collection("subscriptions").findOne({ _id: new ObjectId(req.params.id) });
    
    if (!subscription) {
      return res.status(404).json({ error: "Subscription not found" });
    }
    
    res.json({ subscription });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update subscription (requires subscriptions.update permission)
router.put("/:id", requirePermission("subscriptions", "update"), async (req, res) => {
  try {
    const db = await connectDB();
    
    const updateData = {
      ...req.body,
      updatedAt: new Date(),
    };
    
    delete updateData._id;
    delete updateData.storeId;
    delete updateData.planId;
    delete updateData.createdAt;
    
    if (updateData.startDate) updateData.startDate = new Date(updateData.startDate);
    if (updateData.endDate) updateData.endDate = new Date(updateData.endDate);

    const result = await db.collection("subscriptions").findOneAndUpdate(
      { _id: new ObjectId(req.params.id) },
      { $set: updateData },
      { returnDocument: "after" }
    );

    if (!result) {
      return res.status(404).json({ error: "Subscription not found" });
    }

    res.json({ subscription: result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Cancel subscription (requires subscriptions.update permission)
router.post("/:id/cancel", requirePermission("subscriptions", "update"), async (req, res) => {
  try {
    const db = await connectDB();
    
    const result = await db.collection("subscriptions").findOneAndUpdate(
      { _id: new ObjectId(req.params.id) },
      { $set: { status: "cancelled", updatedAt: new Date() } },
      { returnDocument: "after" }
    );

    if (!result) {
      return res.status(404).json({ error: "Subscription not found" });
    }

    res.json({ subscription: result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;