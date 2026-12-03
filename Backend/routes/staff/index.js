import { Router } from "express";
import { ObjectId } from "mongodb";
import { connectDB } from "../../config/db.js";
import { verifyToken, requireRole, requirePermission } from "../../middleware/authMiddleware.js";
import {
  getBusinessStoreId,
  getPlanEntitlements,
  reservePlanQuota,
  releasePlanQuota,
} from "../../utils/planEntitlements.js";
import bcrypt from "bcryptjs";

const router = Router();

router.use(verifyToken);

// Get all staff for store (requires users.view permission)
router.get("/", requirePermission("users", "view"), async (req, res) => {
  try {
    const db = await connectDB();
    
    const storeId = ["super_admin", "admin"].includes(req.user.role)
      ? req.user.storeId || req.query.storeId
      : getBusinessStoreId(req.user);
    
    if (!storeId && req.user.role !== "super_admin") {
      return res.status(400).json({ error: "Store ID required" });
    }

    const filter = storeId ? { storeId: new ObjectId(storeId) } : {};
    
    const staff = await db.collection("staff")
      .find(filter)
      .project({ password: 0 })
      .sort({ createdAt: -1 })
      .toArray();
    
    res.json({ staff });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create staff member (requires users.create permission)
router.post("/", requirePermission("users", "create"), async (req, res) => {
  let quotaStoreId = "";
  let quotaReserved = false;
  let db;
  try {
    const { name, email, phone, role, password, storeId, permissions } = req.body;
    
    if (!name || !email || !password) {
      return res.status(400).json({ error: "Name, email, and password are required" });
    }

    db = await connectDB();
    const normalizedEmail = email.trim().toLowerCase();
    const existing = await db.collection("platform_users").findOne({
      email: normalizedEmail,
    });
    if (existing) {
      return res.status(409).json({ error: "Email already registered" });
    }
    
    const isGlobalAdmin = ["super_admin", "admin"].includes(req.user.role);
    const targetStoreId = isGlobalAdmin
      ? storeId || req.user.storeId
      : getBusinessStoreId(req.user);
    if (!targetStoreId && req.user.role !== "super_admin") {
      return res.status(400).json({ error: "Store ID required" });
    }

    if (!isGlobalAdmin) {
      const entitlements = await getPlanEntitlements(db, req.user);
      const maxStaff = Number.isFinite(entitlements.limits.maxUsers)
        ? Math.max(0, entitlements.limits.maxUsers - 1)
        : Infinity;
      const currentStaffCount = await db.collection("staff").countDocuments({
        storeId: new ObjectId(targetStoreId),
      });
      quotaReserved = await reservePlanQuota(
        db,
        targetStoreId,
        "staff",
        currentStaffCount,
        1,
        maxStaff
      );
      if (!quotaReserved) {
        return res.status(403).json({
          error: `Your ${entitlements.planName} plan includes ${entitlements.limits.maxUsers} user account${entitlements.limits.maxUsers === 1 ? "" : "s"}, including the business owner.`,
          code: "PLAN_USER_LIMIT_REACHED",
        });
      }
      quotaStoreId = targetStoreId;
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const staffMember = {
      name: name.trim(),
      email: email.trim().toLowerCase(),
      phone: phone?.trim() || "",
      role: role || "staff",
      password: hashedPassword,
      storeId: targetStoreId ? new ObjectId(targetStoreId) : null,
      permissions: permissions || [],
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await db.collection("staff").insertOne(staffMember);
    try {
      await db.collection("platform_users").insertOne({
        ...staffMember,
        _id: result.insertedId,
      });
    } catch (error) {
      await db.collection("staff").deleteOne({ _id: result.insertedId });
      throw error;
    }

    res.status(201).json({ 
      staff: { ...staffMember, _id: result.insertedId, password: undefined } 
    });
  } catch (err) {
    if (quotaReserved && db) {
      await releasePlanQuota(db, quotaStoreId, "staff");
    }
    res.status(500).json({ error: err.message });
  }
});

// Get single staff (requires users.view permission)
router.get("/:id", requirePermission("users", "view"), async (req, res) => {
  try {
    const db = await connectDB();
    const filter = { _id: new ObjectId(req.params.id) };
    if (!["super_admin", "admin"].includes(req.user.role)) {
      const storeId = getBusinessStoreId(req.user);
      if (!storeId) {
        return res.status(400).json({ error: "Valid store ID required" });
      }
      filter.storeId = new ObjectId(storeId);
    }
    const staff = await db.collection("staff").findOne(
      filter,
      { projection: { password: 0 } }
    );
    
    if (!staff) {
      return res.status(404).json({ error: "Staff not found" });
    }
    
    res.json({ staff });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update staff (requires users.update permission)
router.put("/:id", requirePermission("users", "update"), async (req, res) => {
  try {
    const db = await connectDB();
    const filter = { _id: new ObjectId(req.params.id) };
    if (!["super_admin", "admin"].includes(req.user.role)) {
      const storeId = getBusinessStoreId(req.user);
      if (!storeId) {
        return res.status(400).json({ error: "Valid store ID required" });
      }
      filter.storeId = new ObjectId(storeId);
    }
    
    const updateData = {
      ...req.body,
      updatedAt: new Date(),
    };
    
    delete updateData._id;
    delete updateData.storeId;
    delete updateData.createdAt;
    delete updateData.password;

    const result = await db.collection("staff").findOneAndUpdate(
      filter,
      { $set: updateData },
      { returnDocument: "after", projection: { password: 0 } }
    );

    if (!result) {
      return res.status(404).json({ error: "Staff not found" });
    }

    // Also update platform_users
    await db.collection("platform_users").updateOne(
      filter,
      { $set: updateData }
    );

    res.json({ staff: result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete staff (requires users.delete permission)
router.delete("/:id", requirePermission("users", "delete"), async (req, res) => {
  try {
    const db = await connectDB();
    const filter = { _id: new ObjectId(req.params.id) };
    const isGlobalAdmin = ["super_admin", "admin"].includes(req.user.role);
    if (!isGlobalAdmin) {
      const storeId = getBusinessStoreId(req.user);
      if (!storeId) {
        return res.status(400).json({ error: "Valid store ID required" });
      }
      filter.storeId = new ObjectId(storeId);
    }

    const deleted = await db.collection("staff").findOneAndDelete(filter);
    if (!deleted) {
      return res.status(404).json({ error: "Staff not found" });
    }
    await db.collection("platform_users").deleteOne({ _id: new ObjectId(req.params.id) });
    if (!isGlobalAdmin) await releasePlanQuota(db, filter.storeId.toString(), "staff");
    
    res.json({ message: "Staff deleted successfully" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;