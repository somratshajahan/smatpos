import { Router } from "express";
import { ObjectId } from "mongodb";
import { connectDB } from "../config/db.js";
import { requireRole, verifyToken } from "../middleware/authMiddleware.js";

const router = Router();

const metadataTypes = {
  categories: "category",
  units: "unit",
  "medicine-types": "medicineType",
  manufacturers: "manufacturer",
  "box-sizes": "boxSize",
};

const defaultOptions = {
  category: [
    "Antibiotic",
    "Analgesic & Antipyretic",
    "Antacid & Ulcerant",
    "Cold & Flu",
    "Allergy Relief",
    "Pain Relief",
    "Digestive Health",
    "Heart Health",
    "Skin Care",
    "Baby Care",
    "Vitamins & Supplements",
    "First Aid",
  ],
  unit: ["Strip", "Box", "Bottle", "Vial", "Packet", "Tube", "Piece"],
  medicineType: [
    "Tablet",
    "Capsule",
    "Syrup",
    "Suspension",
    "Injection",
    "Cream & Ointment",
    "Drops",
    "Inhaler & Spray",
    "Allopathic",
    "Herbal",
    "OTC",
  ],
  manufacturer: [
    "Square Pharmaceuticals",
    "Beximco Pharmaceuticals",
    "Incepta Pharmaceuticals",
    "Renata Limited",
    "Healthcare Pharmaceuticals",
    "ACME Laboratories",
  ],
  boxSize: [
    "10 x 10",
    "10 x 12",
    "1 x 10",
    "1 x 20",
    "50 ML",
    "100 ML",
    "200 ML",
    "20 x 10",
    "50 x 10",
    "1 Bottle",
  ],
};

const getMetadataType = (type) => metadataTypes[type];
const serializeMetadata = (item) => ({
  ...item,
  id: item._id.toString(),
});

async function ensureDefaultMetadata(db) {
  const collection = db.collection("product_metadata");
  await collection.createIndex({ type: 1, normalizedName: 1 }, { unique: true });

  const migrationId = "default-product-metadata-v1";
  if (await collection.findOne({ _id: migrationId })) return;

  const now = new Date();
  const defaults = Object.entries(defaultOptions).flatMap(([type, names]) =>
    names.map((name) => ({
      updateOne: {
        filter: { type, normalizedName: name.toLowerCase() },
        update: {
          $setOnInsert: {
            type,
            name,
            normalizedName: name.toLowerCase(),
            description: "",
            status: true,
            createdAt: now,
            updatedAt: now,
          },
        },
        upsert: true,
      },
    }))
  );
  await collection.bulkWrite(defaults);

  try {
    await collection.insertOne({
      _id: migrationId,
      type: "_migration",
      status: false,
      createdAt: now,
    });
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
}

router.use(verifyToken);

router.get("/", async (_req, res) => {
  try {
    const db = await connectDB();
    await ensureDefaultMetadata(db);
    const items = await db
      .collection("product_metadata")
      .find({ status: true })
      .sort({ name: 1 })
      .toArray();
    const activeItems = (type) =>
      items.filter((item) => item.type === type).map((item) => item.name);

    res.json({
      options: {
        categories: activeItems("category"),
        units: activeItems("unit"),
        medicineTypes: activeItems("medicineType"),
        manufacturers: activeItems("manufacturer"),
        boxSizes: activeItems("boxSize"),
      },
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get("/:type", requireRole("super_admin"), async (req, res) => {
  const type = getMetadataType(req.params.type);
  if (!type) {
    return res.status(404).json({ error: "Unknown product metadata type" });
  }

  try {
    const db = await connectDB();
    await ensureDefaultMetadata(db);
    const items = await db
      .collection("product_metadata")
      .find({ type })
      .sort({ createdAt: -1 })
      .toArray();
    res.json({ items: items.map(serializeMetadata) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post("/:type", requireRole("super_admin"), async (req, res) => {
  const type = getMetadataType(req.params.type);
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  if (!type) {
    return res.status(404).json({ error: "Unknown product metadata type" });
  }
  if (!name) {
    return res.status(400).json({ error: "Name is required" });
  }

  try {
    const db = await connectDB();
    await ensureDefaultMetadata(db);
    const collection = db.collection("product_metadata");
    const normalizedName = name.toLowerCase();
    const existing = await collection.findOne({ type, normalizedName });
    if (existing) {
      return res.status(409).json({ error: "This value already exists" });
    }

    const now = new Date();
    const item = {
      type,
      name,
      normalizedName,
      description:
        typeof req.body.description === "string" ? req.body.description.trim() : "",
      status: typeof req.body.status === "boolean" ? req.body.status : true,
      createdAt: now,
      updatedAt: now,
    };
    const result = await collection.insertOne(item);
    res.status(201).json({
      item: serializeMetadata({ ...item, _id: result.insertedId }),
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.patch("/:type/:id", requireRole("super_admin"), async (req, res) => {
  const type = getMetadataType(req.params.type);
  if (!type) {
    return res.status(404).json({ error: "Unknown product metadata type" });
  }
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Valid product metadata ID required" });
  }

  try {
    const db = await connectDB();
    await ensureDefaultMetadata(db);
    const collection = db.collection("product_metadata");
    const id = new ObjectId(req.params.id);
    const item = await collection.findOne({ _id: id, type });
    if (!item) {
      return res.status(404).json({ error: "Product metadata not found" });
    }

    const updates = { updatedAt: new Date() };
    if (typeof req.body.name === "string") {
      const name = req.body.name.trim();
      if (!name) return res.status(400).json({ error: "Name is required" });
      const normalizedName = name.toLowerCase();
      const duplicate = await collection.findOne({
        type,
        normalizedName,
        _id: { $ne: id },
      });
      if (duplicate) {
        return res.status(409).json({ error: "This value already exists" });
      }
      updates.name = name;
      updates.normalizedName = normalizedName;
    }
    if (typeof req.body.description === "string") {
      updates.description = req.body.description.trim();
    }
    if (typeof req.body.status === "boolean") {
      updates.status = req.body.status;
    }

    await collection.updateOne({ _id: id, type }, { $set: updates });
    res.json({ item: serializeMetadata({ ...item, ...updates }) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.delete("/:type/:id", requireRole("super_admin"), async (req, res) => {
  const type = getMetadataType(req.params.type);
  if (!type) {
    return res.status(404).json({ error: "Unknown product metadata type" });
  }
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Valid product metadata ID required" });
  }

  try {
    const db = await connectDB();
    await ensureDefaultMetadata(db);
    const result = await db
      .collection("product_metadata")
      .deleteOne({ _id: new ObjectId(req.params.id), type });
    if (!result.deletedCount) {
      return res.status(404).json({ error: "Product metadata not found" });
    }
    res.json({ message: "Product metadata deleted" });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

export default router;
