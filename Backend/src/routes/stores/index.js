import { Router } from "express";
import { ObjectId } from "mongodb";
import { connectDB } from "../../config/db.js";
import { verifyToken, requireRole, requirePermission } from "../../middleware/authMiddleware.js";
import { listPlatformStores } from "../../utils/superAdmin.js";

const router = Router();

// All store routes require authentication
router.use(verifyToken);

// Get all stores (requires stores.view permission)
router.get("/", requirePermission("stores", "view"), async (req, res) => {
  try {
    const db = await connectDB();
    const stores = await listPlatformStores(db);
    res.json({ stores });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create store (requires stores.create permission)
router.post("/", requirePermission("stores", "create"), async (req, res) => {
  try {
    const { name, email, phone, address, subscriptionPlan, ownerId } = req.body;
    
    if (!name || !email || !ownerId) {
      return res.status(400).json({ error: "Name, email, and ownerId are required" });
    }

    const db = await connectDB();
    
    // Check if owner exists
    const owner = await db.collection("platform_users").findOne({ 
      _id: new ObjectId(ownerId) 
    });
    if (!owner) {
      return res.status(404).json({ error: "Owner not found" });
    }

    const store = {
      name: name.trim(),
      email: email.trim().toLowerCase(),
      phone: phone?.trim() || "",
      address: address?.trim() || "",
      subscriptionPlan: subscriptionPlan || "basic",
      ownerId: new ObjectId(ownerId),
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await db.collection("stores").insertOne(store);
    
    // Update user role to business if not already
    await db.collection("platform_users").updateOne(
      { _id: store.ownerId },
      { $set: { role: "business", storeId: result.insertedId } }
    );

    res.status(201).json({ store: { ...store, _id: result.insertedId } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get single store (requires stores.view permission)
router.get("/:id", requirePermission("stores", "view"), async (req, res) => {
  try {
    const db = await connectDB();
    const store = await db.collection("stores").findOne({ _id: new ObjectId(req.params.id) });
    
    if (!store) {
      return res.status(404).json({ error: "Store not found" });
    }
    
    res.json({ store });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update store (requires stores.update permission)
router.put("/:id", requirePermission("stores", "update"), async (req, res) => {
  try {
    const db = await connectDB();
    
    const updateData = {
      ...req.body,
      updatedAt: new Date(),
    };
    
    // Remove fields that shouldn't be updated directly
    delete updateData._id;
    delete updateData.ownerId;
    delete updateData.createdAt;

    const result = await db.collection("stores").findOneAndUpdate(
      { _id: new ObjectId(req.params.id) },
      { $set: updateData },
      { returnDocument: "after" }
    );

    if (!result) {
      return res.status(404).json({ error: "Store not found" });
    }

    res.json({ store: result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete store (requires stores.delete permission)
router.delete("/:id", requirePermission("stores", "delete"), async (req, res) => {
  try {
    const db = await connectDB();
    
    const store = await db.collection("stores").findOne({ _id: new ObjectId(req.params.id) });
    if (!store) {
      return res.status(404).json({ error: "Store not found" });
    }

    // Also update the owner user
    await db.collection("platform_users").updateOne(
      { _id: store.ownerId },
      { $unset: { storeId: "", role: "" }, $set: { role: "business" } }
    );

    await db.collection("stores").deleteOne({ _id: new ObjectId(req.params.id) });
    res.json({ message: "Store deleted successfully" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;