import { Router } from "express";
import { ObjectId } from "mongodb";
import { connectDB } from "../../config/db.js";
import { verifyToken, requirePermission } from "../../middleware/authMiddleware.js";

const router = Router();

router.use(verifyToken);

// Get all roles (requires roles.view permission)
router.get("/", requirePermission("roles", "view"), async (req, res) => {
  try {
    const db = await connectDB();
    const roles = await db.collection("roles").find({}).toArray();
    res.json({ roles });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create role (requires roles.create permission)
router.post("/", requirePermission("roles", "create"), async (req, res) => {
  try {
    const { name, permissions, description } = req.body;
    
    if (!name) {
      return res.status(400).json({ error: "Role name is required" });
    }

    const db = await connectDB();
    
    const existing = await db.collection("roles").findOne({ name: name.trim() });
    if (existing) {
      return res.status(409).json({ error: "Role name already exists" });
    }

    const role = {
      name: name.trim(),
      description: description?.trim() || "",
      permissions: permissions || {},
      isSystem: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await db.collection("roles").insertOne(role);
    res.status(201).json({ role: { ...role, _id: result.insertedId } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get single role (requires roles.view permission)
router.get("/:id", requirePermission("roles", "view"), async (req, res) => {
  try {
    const db = await connectDB();
    const role = await db.collection("roles").findOne({ _id: new ObjectId(req.params.id) });
    
    if (!role) {
      return res.status(404).json({ error: "Role not found" });
    }
    
    res.json({ role });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update role (requires roles.update permission)
router.put("/:id", requirePermission("roles", "update"), async (req, res) => {
  try {
    const db = await connectDB();
    
    const updateData = {
      ...req.body,
      updatedAt: new Date(),
    };
    
    delete updateData._id;
    delete updateData.createdAt;
    delete updateData.isSystem;

    const result = await db.collection("roles").findOneAndUpdate(
      { _id: new ObjectId(req.params.id) },
      { $set: updateData },
      { returnDocument: "after" }
    );

    if (!result) {
      return res.status(404).json({ error: "Role not found" });
    }

    res.json({ role: result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete role (requires roles.delete permission)
router.delete("/:id", requirePermission("roles", "delete"), async (req, res) => {
  try {
    const db = await connectDB();
    
    const role = await db.collection("roles").findOne({ _id: new ObjectId(req.params.id) });
    if (!role) {
      return res.status(404).json({ error: "Role not found" });
    }
    
    if (role.isSystem) {
      return res.status(400).json({ error: "Cannot delete system role" });
    }

    // Check if role is assigned to any users
    const userCount = await db.collection("staff").countDocuments({ role: role.name });
    if (userCount > 0) {
      return res.status(400).json({ error: "Cannot delete role assigned to users" });
    }

    await db.collection("roles").deleteOne({ _id: new ObjectId(req.params.id) });
    res.json({ message: "Role deleted successfully" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;