import { Router } from "express";
import { ObjectId } from "mongodb";
import { connectDB } from "../../config/db.js";
import { verifyToken, requirePermission } from "../../middleware/authMiddleware.js";

const router = Router();

router.use(verifyToken);

// Get all categories (requires categories.view permission)
router.get("/", requirePermission("categories", "view"), async (req, res) => {
  try {
    const db = await connectDB();
    const storeId = req.user.storeId || req.query.storeId;
    
    const filter = storeId ? { storeId: new ObjectId(storeId) } : {};
    const categories = await db.collection("categories").find(filter).sort({ name: 1 }).toArray();
    res.json({ categories });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create category (requires categories.create permission)
router.post("/", requirePermission("categories", "create"), async (req, res) => {
  try {
    const { name, description, storeId, parentId } = req.body;
    
    if (!name) {
      return res.status(400).json({ error: "Category name is required" });
    }

    const db = await connectDB();
    
    const targetStoreId = storeId || req.user.storeId;
    if (!targetStoreId) {
      return res.status(400).json({ error: "Store ID required" });
    }

    const category = {
      name: name.trim(),
      description: description?.trim() || "",
      storeId: new ObjectId(targetStoreId),
      parentId: parentId ? new ObjectId(parentId) : null,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await db.collection("categories").insertOne(category);
    res.status(201).json({ category: { ...category, _id: result.insertedId } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get single category (requires categories.view permission)
router.get("/:id", requirePermission("categories", "view"), async (req, res) => {
  try {
    const db = await connectDB();
    const category = await db.collection("categories").findOne({ _id: new ObjectId(req.params.id) });
    
    if (!category) {
      return res.status(404).json({ error: "Category not found" });
    }
    
    res.json({ category });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update category (requires categories.update permission)
router.put("/:id", requirePermission("categories", "update"), async (req, res) => {
  try {
    const db = await connectDB();
    
    const updateData = {
      ...req.body,
      updatedAt: new Date(),
    };
    
    delete updateData._id;
    delete updateData.storeId;
    delete updateData.createdAt;
    
    if (updateData.parentId) {
      updateData.parentId = new ObjectId(updateData.parentId);
    }

    const result = await db.collection("categories").findOneAndUpdate(
      { _id: new ObjectId(req.params.id) },
      { $set: updateData },
      { returnDocument: "after" }
    );

    if (!result) {
      return res.status(404).json({ error: "Category not found" });
    }

    res.json({ category: result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete category (requires categories.delete permission)
router.delete("/:id", requirePermission("categories", "delete"), async (req, res) => {
  try {
    const db = await connectDB();
    
    // Check if category has products
    const productCount = await db.collection("products").countDocuments({ 
      categoryId: new ObjectId(req.params.id) 
    });
    
    if (productCount > 0) {
      return res.status(400).json({ error: "Cannot delete category with existing products" });
    }

    await db.collection("categories").deleteOne({ _id: new ObjectId(req.params.id) });
    res.json({ message: "Category deleted successfully" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;