import { Router } from "express";
import { ObjectId } from "mongodb";
import { connectDB } from "../../config/db.js";
import { verifyToken, requirePermission } from "../../middleware/authMiddleware.js";

const router = Router();

router.use(verifyToken);

const requireCustomerAccess = (action) => (req, res, next) => {
  if (["super_admin", "admin", "business"].includes(req.user.role)) {
    return next();
  }
  return requirePermission("customers", action)(req, res, next);
};

const getStoreId = (req) => req.user.storeId || req.user.id;

router.get("/", requireCustomerAccess("view"), async (req, res) => {
  try {
    const storeId = getStoreId(req);
    if (!ObjectId.isValid(storeId)) {
      return res.status(400).json({ error: "Valid store ID required" });
    }

    const db = await connectDB();
    const search = String(req.query.search || "").trim();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit, 10) || 100));
    const filter = { storeId: new ObjectId(storeId) };
    if (search) {
      const safeSearch = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.$or = [
        { name: { $regex: safeSearch, $options: "i" } },
        { phone: { $regex: safeSearch, $options: "i" } },
        { email: { $regex: safeSearch, $options: "i" } },
      ];
    }

    const [customers, total] = await Promise.all([
      db.collection("customers")
        .find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      db.collection("customers").countDocuments(filter),
    ]);

    res.json({
      customers: customers.map((customer) => ({
        ...customer,
        due: Number(customer.dueAmount ?? customer.due) || 0,
      })),
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/", requireCustomerAccess("create"), async (req, res) => {
  try {
    const storeId = getStoreId(req);
    if (!ObjectId.isValid(storeId)) {
      return res.status(400).json({ error: "Valid store ID required" });
    }

    const name = String(req.body.name || "").trim();
    const phone = String(req.body.phone || "").trim();
    const email = String(req.body.email || "").trim();
    const due = Number(req.body.due ?? 0);
    if (!name || !phone) {
      return res.status(400).json({ error: "Customer name and phone number are required." });
    }
    if (!Number.isFinite(due) || due < 0) {
      return res.status(400).json({ error: "Due amount must be a non-negative number." });
    }
    if (due > 0) {
      return res.status(400).json({ error: "Customer dues are created by completing a sale." });
    }

    const db = await connectDB();
    const existing = await db.collection("customers").findOne({
      storeId: new ObjectId(storeId),
      phone,
    });
    if (existing) {
      return res.status(409).json({ error: "A customer with this phone number already exists." });
    }

    const customer = {
      storeId: new ObjectId(storeId),
      name,
      phone,
      email,
      type: String(req.body.type || "Retailer").trim(),
      address: String(req.body.address || "").trim(),
      image: String(req.body.image || "").trim(),
      dueAmount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const result = await db.collection("customers").insertOne(customer);
    res.status(201).json({ customer: { ...customer, due: 0, _id: result.insertedId } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put("/:id", requireCustomerAccess("update"), async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: "Valid customer ID required" });
    }
    const storeId = getStoreId(req);
    if (!ObjectId.isValid(storeId)) {
      return res.status(400).json({ error: "Valid store ID required" });
    }

    const updateData = {
      name: String(req.body.name || "").trim(),
      phone: String(req.body.phone || "").trim(),
      email: String(req.body.email || "").trim(),
      type: String(req.body.type || "Retailer").trim(),
      image: String(req.body.image || "").trim(),
      updatedAt: new Date(),
    };
    if (!updateData.name || !updateData.phone) {
      return res.status(400).json({ error: "Customer name and phone number are required." });
    }
    if (req.body.due !== undefined) {
      return res.status(400).json({ error: "Adjust customer dues from the due list." });
    }

    const db = await connectDB();
    const duplicate = await db.collection("customers").findOne({
      storeId: new ObjectId(storeId),
      phone: updateData.phone,
      _id: { $ne: new ObjectId(req.params.id) },
    });
    if (duplicate) {
      return res.status(409).json({ error: "A customer with this phone number already exists." });
    }

    const result = await db.collection("customers").findOneAndUpdate(
      { _id: new ObjectId(req.params.id), storeId: new ObjectId(storeId) },
      { $set: updateData },
      { returnDocument: "after" }
    );
    if (!result) {
      return res.status(404).json({ error: "Customer not found" });
    }
    res.json({
      customer: {
        ...result,
        due: Number(result.dueAmount ?? result.due) || 0,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete("/:id", requireCustomerAccess("delete"), async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: "Valid customer ID required" });
    }
    const storeId = getStoreId(req);
    if (!ObjectId.isValid(storeId)) {
      return res.status(400).json({ error: "Valid store ID required" });
    }

    const db = await connectDB();
    const customerId = new ObjectId(req.params.id);
    const hasSales = await db.collection("sales").findOne({
      storeId: new ObjectId(storeId),
      customerId,
    });
    if (hasSales) {
      return res.status(409).json({ error: "Customers with sales history cannot be deleted." });
    }

    const result = await db.collection("customers").deleteOne({
      _id: customerId,
      storeId: new ObjectId(storeId),
    });
    if (!result.deletedCount) {
      return res.status(404).json({ error: "Customer not found" });
    }
    res.json({ message: "Customer deleted successfully" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
