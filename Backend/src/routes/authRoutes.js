import { Router } from "express";
import { ObjectId } from "mongodb";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { connectDB } from "../config/db.js";
import { verifyToken } from "../middleware/authMiddleware.js";
import { generateSlug, ensureUniqueSlug } from "../utils/slug.js";
import { getPlanEntitlements } from "../utils/planEntitlements.js";
import { decryptSecret, encryptSecret } from "../utils/secretEncryption.js";
import {
  createOtpAuthUrl,
  generateTotpSecret,
  verifyTotp,
} from "../utils/totp.js";

const router = Router();
const BUSINESS_ROLES = new Set(["business", "staff"]);

function signTemporaryMfaToken(user, purpose) {
  return jwt.sign(
    { userId: user._id.toString(), purpose },
    process.env.JWT_SECRET,
    { expiresIn: "5m" }
  );
}

function readTemporaryMfaToken(token, purpose) {
  const decoded = jwt.verify(token, process.env.JWT_SECRET);
  if (decoded.purpose !== purpose || !ObjectId.isValid(decoded.userId)) {
    throw new Error("Invalid or expired multi-factor authentication session.");
  }
  return decoded.userId;
}

async function createSessionResponse(db, user, res) {
  const resolvedSlug = await resolveUserSlug(db, user);
  const token = jwt.sign(
    {
      id: user._id.toString(),
      email: user.email,
      role: user.role,
      slug: resolvedSlug,
      storeId: user.storeId?.toString(),
    },
    process.env.JWT_SECRET,
    { expiresIn: "7d" }
  );
  return res.json({
    token,
    user: {
      id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      slug: resolvedSlug,
      storeId: user.storeId,
      createdAt: user.createdAt,
    },
  });
}

async function getPremiumBusinessUser(db, userId) {
  const user = await db.collection("platform_users").findOne({
    _id: new ObjectId(userId),
  });
  if (!user || !BUSINESS_ROLES.has(user.role)) return null;
  const entitlements = await getPlanEntitlements(db, {
    id: user._id.toString(),
    storeId: user.storeId?.toString(),
    role: user.role,
  });
  return entitlements.tier === "premium" ? user : null;
}

async function resolveUserSlug(db, user) {
  if (user.slug) return user.slug;

  let store = null;
  if (user.storeId) {
    try {
      store = await db.collection("stores").findOne({
        _id: new ObjectId(user.storeId),
      });
    } catch {}
  }

  if (!store && user.role === "business") {
    store = await db.collection("stores").findOne({ ownerId: user._id });
  }

  if (!store && user.role === "business") {
    const fallbackSlug = await ensureUniqueSlug(db, generateSlug(user.name));
    await db.collection("platform_users").updateOne(
      { _id: user._id },
      { $set: { slug: fallbackSlug } }
    );
    return fallbackSlug;
  }

  if (!store) return undefined;

  let slug = store.slug;
  if (!slug) {
    slug = await ensureUniqueSlug(db, generateSlug(store.name));
  }

  await db.collection("stores").updateOne(
    { _id: store._id },
    { $set: { slug } }
  );

  if (store.ownerId) {
    await db.collection("platform_users").updateMany(
      {
        $or: [
          { _id: store.ownerId },
          { storeId: store._id },
        ],
      },
      { $set: { slug } }
    );
  } else {
    await db.collection("platform_users").updateOne(
      { _id: user._id },
      { $set: { slug } }
    );
  }

  return slug;
}


router.post("/register", async (req, res) => {
  try {
    const {
      companyName,
      businessCategory,
      phone,
      email,
      password,
      companyAddress,
      startingBalance,
    } = req.body;

    if (!companyName || !email || !password) {
      return res
        .status(400)
        .json({ error: "Company name, email, and password are required." });
    }

    const db = await connectDB();
    const users = db.collection("platform_users");
    const normalizedEmail = email.trim().toLowerCase();

    const existing = await users.findOne({ email: normalizedEmail });
    if (existing) {
      return res.status(409).json({ error: "Email already exists." });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const baseSlug = generateSlug(companyName);
    const slug = await ensureUniqueSlug(db, baseSlug);

    const newUser = {
      name: companyName.trim(),
      email: normalizedEmail,
      password: hashedPassword,
      role: "business",
      businessCategory: businessCategory || "General Store",
      phone: phone?.trim() || "",
      companyAddress: companyAddress?.trim() || "",
      startingBalance: Number(startingBalance || 0),
      slug,
      createdAt: new Date(),
    };

    const insertRes = await users.insertOne(newUser);
    const trialPlan = await db.collection("subscription_plans").findOne({
      name: /^free$/i,
      isActive: { $ne: false },
      status: { $ne: "Inactive" },
    });
    const trialStartDate = new Date();
    const trialDuration = Number(trialPlan?.durationInDays) || 7;
    await db.collection("subscriptions").insertOne({
      storeId: insertRes.insertedId,
      planId: trialPlan?._id || null,
      startDate: trialStartDate,
      endDate: new Date(trialStartDate.getTime() + trialDuration * 86400000),
      status: "active",
      paymentMethod: "trial",
      createdAt: trialStartDate,
      updatedAt: trialStartDate,
    });

    const token = jwt.sign(
      {
        id: insertRes.insertedId.toString(),
        email: newUser.email,
        role: newUser.role,
        slug: newUser.slug,
      },
      process.env.JWT_SECRET,
      { expiresIn: "7d" }
    );

    return res.status(201).json({
      token,
      user: {
        id: insertRes.insertedId,
        name: newUser.name,
        email: newUser.email,
        role: newUser.role,
        slug: newUser.slug,
      },
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Server error" });
  }
});

// কমন লগইন (Super Admin, Admin, Business সবার জন্য)
router.post("/login", async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res
        .status(400)
        .json({ error: "Email and password are required." });
    }

    const db = await connectDB();
    const user = await db
      .collection("platform_users")
      .findOne({ email: email.trim().toLowerCase() });

    if (!user) {
      return res.status(401).json({ error: "Invalid email or password." });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(401).json({ error: "Invalid email or password." });
    }

    const entitlements = await getPlanEntitlements(db, {
      id: user._id.toString(),
      storeId: user.storeId?.toString(),
      role: user.role,
    });
    if (user.mfaEnabled) {
      return res.json({
        mfaRequired: true,
        mfaToken: signTemporaryMfaToken(user, "mfa-login"),
      });
    }
    if (BUSINESS_ROLES.has(user.role) && entitlements.tier === "premium") {
      return res.json({
        mfaSetupRequired: true,
        mfaToken: signTemporaryMfaToken(user, "mfa-setup"),
      });
    }

    return createSessionResponse(db, user, res);
  } catch (err) {
    return res.status(500).json({ error: err.message || "Server error" });
  }
});

router.post("/mfa/verify-login", async (req, res) => {
  try {
    const userId = readTemporaryMfaToken(req.body?.mfaToken, "mfa-login");
    const db = await connectDB();
    const user = await db.collection("platform_users").findOne({
      _id: new ObjectId(userId),
      mfaEnabled: true,
    });
    if (!user?.mfaSecretEncrypted) {
      return res.status(401).json({ error: "Multi-factor authentication is not configured." });
    }

    const secret = decryptSecret(user.mfaSecretEncrypted);
    const counter = verifyTotp(secret, req.body?.code);
    if (counter === null) {
      return res.status(401).json({ error: "Invalid authenticator code." });
    }
    const updated = await db.collection("platform_users").updateOne(
      {
        _id: user._id,
        mfaEnabled: true,
        $or: [
          { mfaLastCounter: { $lt: counter } },
          { mfaLastCounter: { $exists: false } },
        ],
      },
      { $set: { mfaLastCounter: counter } }
    );
    if (!updated.matchedCount) {
      return res.status(401).json({ error: "This authenticator code has already been used." });
    }
    return createSessionResponse(db, user, res);
  } catch (err) {
    return res.status(401).json({ error: err.message || "Could not verify authenticator code." });
  }
});

router.post("/mfa/start-login-setup", async (req, res) => {
  try {
    const userId = readTemporaryMfaToken(req.body?.mfaToken, "mfa-setup");
    const db = await connectDB();
    const user = await getPremiumBusinessUser(db, userId);
    if (!user) {
      return res.status(403).json({ error: "An active Premium plan is required to enable 2FA." });
    }
    if (user.mfaEnabled) {
      return res.status(409).json({ error: "Two-factor authentication is already enabled." });
    }

    const secret = generateTotpSecret();
    await db.collection("platform_users").updateOne(
      { _id: user._id },
      {
        $set: {
          mfaPendingSecretEncrypted: encryptSecret(secret),
          mfaPendingAt: new Date(),
        },
      }
    );
    return res.json({
      secret,
      otpauthUrl: createOtpAuthUrl(secret, user.email),
    });
  } catch (err) {
    return res.status(401).json({ error: err.message || "Could not start 2FA setup." });
  }
});

router.post("/mfa/complete-login-setup", async (req, res) => {
  try {
    const userId = readTemporaryMfaToken(req.body?.mfaToken, "mfa-setup");
    const db = await connectDB();
    const user = await getPremiumBusinessUser(db, userId);
    if (user?.mfaEnabled) {
      return res.status(409).json({ error: "Two-factor authentication is already enabled." });
    }
    if (!user?.mfaPendingSecretEncrypted || !user.mfaPendingAt) {
      return res.status(400).json({ error: "Start authenticator setup again to continue." });
    }
    if (Date.now() - new Date(user.mfaPendingAt).getTime() > 5 * 60 * 1000) {
      return res.status(400).json({ error: "Authenticator setup expired. Start again." });
    }
    const secret = decryptSecret(user.mfaPendingSecretEncrypted);
    const counter = verifyTotp(secret, req.body?.code);
    if (counter === null) {
      return res.status(401).json({ error: "Invalid authenticator code." });
    }
    const updated = await db.collection("platform_users").updateOne(
      { _id: user._id, mfaPendingSecretEncrypted: user.mfaPendingSecretEncrypted },
      {
        $set: {
          mfaSecretEncrypted: user.mfaPendingSecretEncrypted,
          mfaEnabled: true,
          mfaLastCounter: counter,
        },
        $unset: { mfaPendingSecretEncrypted: "", mfaPendingAt: "" },
      }
    );
    if (!updated.matchedCount) {
      return res.status(409).json({ error: "Authenticator setup changed. Start setup again." });
    }
    return createSessionResponse(db, user, res);
  } catch (err) {
    return res.status(401).json({ error: err.message || "Could not complete 2FA setup." });
  }
});

router.get("/mfa/status", verifyToken, async (req, res) => {
  try {
    const db = await connectDB();
    const user = await db.collection("platform_users").findOne(
      { _id: new ObjectId(req.user.id) },
      { projection: { mfaEnabled: 1, email: 1, role: 1, storeId: 1 } }
    );
    if (!user) return res.status(404).json({ error: "User not found." });
    const entitlements = await getPlanEntitlements(db, {
      id: user._id.toString(),
      storeId: user.storeId?.toString(),
      role: user.role,
    });
    res.json({
      enabled: Boolean(user.mfaEnabled),
      required: BUSINESS_ROLES.has(user.role) && entitlements.tier === "premium",
      planName: entitlements.planName,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/mfa/setup", verifyToken, async (req, res) => {
  try {
    const db = await connectDB();
    const user = await getPremiumBusinessUser(db, req.user.id);
    if (!user) {
      return res.status(403).json({ error: "An active Premium plan is required to enable 2FA." });
    }
    if (user.mfaEnabled) {
      return res.status(409).json({ error: "Two-factor authentication is already enabled." });
    }
    const secret = generateTotpSecret();
    await db.collection("platform_users").updateOne(
      { _id: user._id },
      {
        $set: {
          mfaPendingSecretEncrypted: encryptSecret(secret),
          mfaPendingAt: new Date(),
        },
      }
    );
    res.json({ secret, otpauthUrl: createOtpAuthUrl(secret, user.email) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/mfa/enable", verifyToken, async (req, res) => {
  try {
    const db = await connectDB();
    const user = await db.collection("platform_users").findOne({
      _id: new ObjectId(req.user.id),
    });
    const premiumUser = await getPremiumBusinessUser(db, req.user.id);
    if (!premiumUser) {
      return res.status(403).json({ error: "An active Premium plan is required to enable 2FA." });
    }
    if (!user?.mfaPendingSecretEncrypted || !user.mfaPendingAt) {
      return res.status(400).json({ error: "Start authenticator setup before enabling 2FA." });
    }
    if (Date.now() - new Date(user.mfaPendingAt).getTime() > 5 * 60 * 1000) {
      return res.status(400).json({ error: "Authenticator setup expired. Start again." });
    }
    const secret = decryptSecret(user.mfaPendingSecretEncrypted);
    const counter = verifyTotp(secret, req.body?.code);
    if (counter === null) {
      return res.status(401).json({ error: "Invalid authenticator code." });
    }
    const updated = await db.collection("platform_users").updateOne(
      { _id: user._id, mfaPendingSecretEncrypted: user.mfaPendingSecretEncrypted },
      {
        $set: {
          mfaSecretEncrypted: user.mfaPendingSecretEncrypted,
          mfaEnabled: true,
          mfaLastCounter: counter,
        },
        $unset: { mfaPendingSecretEncrypted: "", mfaPendingAt: "" },
      }
    );
    if (!updated.matchedCount) {
      return res.status(409).json({ error: "Authenticator setup changed. Start setup again." });
    }
    res.json({ message: "Two-factor authentication enabled." });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/mfa/disable", verifyToken, async (req, res) => {
  try {
    const db = await connectDB();
    const user = await db.collection("platform_users").findOne({
      _id: new ObjectId(req.user.id),
      mfaEnabled: true,
    });
    if (!user?.mfaSecretEncrypted) {
      return res.status(400).json({ error: "Two-factor authentication is not enabled." });
    }
    const counter = verifyTotp(decryptSecret(user.mfaSecretEncrypted), req.body?.code);
    if (counter === null) {
      return res.status(401).json({ error: "Invalid authenticator code." });
    }
    if (BUSINESS_ROLES.has(user.role)) {
      const entitlements = await getPlanEntitlements(db, {
        id: user._id.toString(),
        storeId: user.storeId?.toString(),
        role: user.role,
      });
      if (entitlements.tier === "premium") {
        return res.status(403).json({
          error: "Two-factor authentication is required while this account is on the Premium plan.",
        });
      }
    }
    const updated = await db.collection("platform_users").updateOne(
      {
        _id: user._id,
        mfaEnabled: true,
        $or: [
          { mfaLastCounter: { $lt: counter } },
          { mfaLastCounter: { $exists: false } },
        ],
      },
      {
        $set: { mfaEnabled: false },
        $unset: {
          mfaSecretEncrypted: "",
          mfaPendingSecretEncrypted: "",
          mfaPendingAt: "",
          mfaLastCounter: "",
        },
      }
    );
    if (!updated.matchedCount) {
      return res.status(401).json({ error: "This authenticator code has already been used." });
    }
    res.json({ message: "Two-factor authentication disabled." });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// বর্তমান ইউজার প্রোফাইল
router.get("/me", verifyToken, async (req, res) => {
  const db = await connectDB();
  const user = await db
    .collection("platform_users")
    .findOne({ email: req.user.email }, { projection: { password: 0 } });

  if (!user) {
    return res.status(404).json({ error: "User not found" });
  }

  const resolvedSlug = await resolveUserSlug(db, user);

  return res.json({ user: {
    id: user._id,
    name: user.name,
    email: user.email,
    role: user.role,
    slug: resolvedSlug,
    storeId: user.storeId,
    businessCategory: user.businessCategory,
    phone: user.phone,
    companyAddress: user.companyAddress,
    startingBalance: user.startingBalance,
    createdAt: user.createdAt,
  }});
});

// সাইনআউট
router.post("/logout", (_req, res) => {
  return res.json({ message: "Logged out successfully" });
});

export default router;