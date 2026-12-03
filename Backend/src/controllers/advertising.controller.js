import { ObjectId } from "mongodb";

const getCollection = (req) => req.app.locals.db.collection("advertisings");
const parseStatus = (value, fallback = false) => {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value === "true" || value === "1";
  return fallback;
};

// Super Admin / Admin: Get all ads (search + pagination supported)
export async function getAllAds(req, res) {
  try {
    const { search = "", page = 1, limit = 20 } = req.query;
    const query = {};

    if (typeof search === "string" && search.trim()) {
      const escapedSearch = search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      query.name = { $regex: escapedSearch, $options: "i" };
    }

    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.min(1000, Math.max(1, Number(limit) || 20));
    const skip = (pageNum - 1) * limitNum;

    const [ads, total] = await Promise.all([
      getCollection(req)
        .find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .toArray(),
      getCollection(req).countDocuments(query),
    ]);

    return res.status(200).json({
      success: true,
      data: ads,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum) || 1,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// All Businesses / Stores: Get active ads to show across every business
export async function getPublicBusinessAds(req, res) {
  try {
    const ads = await getCollection(req)
      .find({ status: true, showInAllBusinesses: { $ne: false } })
      .sort({ createdAt: -1 })
      .toArray();
    return res.status(200).json({
      success: true,
      data: ads,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// Create new ad
export async function createAd(req, res) {
  try {
    const { name, status } = req.body;

    if (typeof name !== "string" || !name.trim()) {
      return res
        .status(400)
        .json({ success: false, message: "Advertising name is required" });
    }

    // req.file comes from multer upload middleware; fallback if URL sent in body
    const imageUrl = req.file
      ? `/uploads/ads/${req.file.filename}`
      : req.body.image;

    if (!imageUrl) {
      return res
        .status(400)
        .json({ success: false, message: "Advertising image is required" });
    }

    const ad = {
      name: name.trim(),
      image: imageUrl,
      status: parseStatus(status, true),
      createdBy: ObjectId.isValid(req.user?.id) ? new ObjectId(req.user.id) : null,
      showInAllBusinesses: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const result = await getCollection(req).insertOne(ad);

    return res.status(201).json({
      success: true,
      message: "Advertising created successfully",
      data: { ...ad, _id: result.insertedId },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// Toggle or update status
export async function updateAdStatus(req, res) {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid advertising ID" });
    }
    const collection = getCollection(req);
    const adId = new ObjectId(id);
    const ad = await collection.findOne({ _id: adId });
    if (!ad) {
      return res
        .status(404)
        .json({ success: false, message: "Advertising not found" });
    }

    const status = parseStatus(req.body.status, !ad.status);
    await collection.updateOne(
      { _id: adId },
      { $set: { status, updatedAt: new Date() } }
    );

    return res.status(200).json({
      success: true,
      message: "Status updated",
      data: { ...ad, status, updatedAt: new Date() },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// Update ad (name, status, optional new image)
export async function updateAd(req, res) {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid advertising ID" });
    }
    const collection = getCollection(req);
    const adId = new ObjectId(id);
    const ad = await collection.findOne({ _id: adId });
    if (!ad) {
      return res
        .status(404)
        .json({ success: false, message: "Advertising not found" });
    }

    const updates = { updatedAt: new Date() };
    if (typeof req.body.name === "string" && req.body.name.trim()) {
      updates.name = req.body.name.trim();
    }
    if (req.file) {
      updates.image = `/uploads/ads/${req.file.filename}`;
    } else if (req.body.image) {
      updates.image = req.body.image;
    }
    if (typeof req.body.status !== "undefined") {
      updates.status = parseStatus(req.body.status, ad.status);
    }

    await collection.updateOne({ _id: adId }, { $set: updates });
    const updatedAd = { ...ad, ...updates };

    return res.status(200).json({
      success: true,
      message: "Advertising updated",
      data: updatedAd,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// Delete ad
export async function deleteAd(req, res) {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid advertising ID" });
    }
    const deleted = await getCollection(req).deleteOne({ _id: new ObjectId(id) });

    if (!deleted.deletedCount) {
      return res
        .status(404)
        .json({ success: false, message: "Advertising not found" });
    }

    return res.status(200).json({
      success: true,
      message: "Advertising deleted",
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}