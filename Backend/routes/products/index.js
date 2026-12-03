import { Router } from "express";
import { ObjectId } from "mongodb";
import { connectDB } from "../../config/db.js";
import { verifyToken, requirePermission } from "../../middleware/authMiddleware.js";
import {
  getBusinessStoreId,
  getPlanEntitlements,
  reservePlanQuota,
  releasePlanQuota,
} from "../../utils/planEntitlements.js";

const router = Router();

router.use(verifyToken);

const requireProductPermission = (action) => (req, res, next) => {
  if (["super_admin", "admin", "business"].includes(req.user.role)) {
    return next();
  }
  return requirePermission("products", action)(req, res, next);
};

const hasGlobalProductAccess = (user) => ["super_admin", "admin"].includes(user.role);
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);
const isValidImageUrl = (value) => {
  if (!value) return true;
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};

function serializeProduct(product, inventoryStoreId) {
  const { stockByStore, overridesByStore, ...visibleProduct } = product;
  const storeOverride = product.isGlobal
    ? overridesByStore?.[inventoryStoreId] || {}
    : {};
  const stock = inventoryStoreId && product.isGlobal
    ? Number(stockByStore?.[inventoryStoreId] ?? 0)
    : Number(product.stock);

  return {
    ...visibleProduct,
    ...(hasOwn(storeOverride, "salePrice")
      ? { salePrice: storeOverride.salePrice }
      : {}),
    expiryDate: hasOwn(storeOverride, "expiryDate")
      ? storeOverride.expiryDate
      : product.expiryDate ?? product.expireDate ?? null,
    stock: Number.isFinite(stock) ? stock : 0,
  };
}

async function getAllStoreIds(db) {
  const [stores, businessAccounts] = await Promise.all([
    db.collection("stores").find({}).project({ _id: 1 }).toArray(),
    db.collection("platform_users")
      .find({ role: { $in: ["business", "admin"] } })
      .project({ _id: 1, role: 1, storeId: 1 })
      .toArray(),
  ]);
  return [
    ...new Set([
      ...stores.map((store) => store._id.toString()),
      ...businessAccounts
        .map((account) => account.storeId?.toString() || (account.role === "business" ? account._id.toString() : ""))
        .filter(Boolean),
    ]),
  ].filter(ObjectId.isValid);
}

// Get all products with filters (requires products.view permission)
router.get("/", requireProductPermission("view"), async (req, res) => {
  try {
    const db = await connectDB();
    const requestedStoreId = req.query.storeId;
    const categoryId = req.query.categoryId;
    const search = req.query.search;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const skip = (page - 1) * limit;

    const filters = [];
    if (!hasGlobalProductAccess(req.user)) {
      const storeId = req.user.storeId || req.user.id;
      if (!ObjectId.isValid(storeId)) {
        return res.status(400).json({ error: "Valid store ID required" });
      }
      filters.push({
        $or: [{ storeId: new ObjectId(storeId) }, { isGlobal: true }],
      });
    } else if (requestedStoreId) {
      if (!ObjectId.isValid(requestedStoreId)) {
        return res.status(400).json({ error: "Valid store ID required" });
      }
      filters.push({
        $or: [{ storeId: new ObjectId(requestedStoreId) }, { isGlobal: true }],
      });
    }
    
    if (categoryId) {
      if (!ObjectId.isValid(categoryId)) {
        return res.status(400).json({ error: "Valid category ID required" });
      }
      filters.push({ categoryId: new ObjectId(categoryId) });
    }
    
    if (search) {
      const safeSearch = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filters.push({ $or: [
        { name: { $regex: safeSearch, $options: "i" } },
        { genericName: { $regex: safeSearch, $options: "i" } },
        { companyName: { $regex: safeSearch, $options: "i" } },
        { manufacturer: { $regex: safeSearch, $options: "i" } },
        { medicineType: { $regex: safeSearch, $options: "i" } },
        { strength: { $regex: safeSearch, $options: "i" } },
        { sku: { $regex: safeSearch, $options: "i" } },
        { barcode: { $regex: safeSearch, $options: "i" } },
      ] });
    }
    const filter = filters.length ? { $and: filters } : {};

    const [productRows, total] = await Promise.all([
      db.collection("products")
        .find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      db.collection("products").countDocuments(filter),
    ]);

    const inventoryStoreId = hasGlobalProductAccess(req.user)
      ? requestedStoreId
      : req.user.storeId || req.user.id;
    let tenantNames = new Map();
    if (hasGlobalProductAccess(req.user) && productRows.length) {
      const tenantIds = [...new Set(productRows.map((item) => item.storeId?.toString()).filter(Boolean))]
        .filter(ObjectId.isValid)
        .map((id) => new ObjectId(id));
      const [stores, accounts] = await Promise.all([
        db.collection("stores").find({ _id: { $in: tenantIds } }).project({ name: 1 }).toArray(),
        db.collection("platform_users")
          .find({ $or: [{ _id: { $in: tenantIds } }, { storeId: { $in: tenantIds } }] })
          .project({ name: 1, storeId: 1 })
          .toArray(),
      ]);
      tenantNames = new Map(
        stores.map((store) => [store._id.toString(), store.name])
      );
      for (const account of accounts) {
        const tenantId = account.storeId?.toString() || account._id.toString();
        if (!tenantNames.has(tenantId)) tenantNames.set(tenantId, account.name);
      }
    }
    const products = productRows.map((product) => {
      return {
        ...serializeProduct(product, inventoryStoreId),
        ...(hasGlobalProductAccess(req.user)
          ? {
              storeName: product.isGlobal
                ? "All stores"
                : tenantNames.get(product.storeId?.toString()) || "Unknown store",
            }
          : {}),
      };
    });

    res.json({ 
      products, 
      pagination: { page, limit, total, pages: Math.ceil(total / limit) } 
    });

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create product (requires products.create permission)
router.post("/", requireProductPermission("create"), async (req, res) => {
  try {
    const { 
      name, sku, barcode, categoryId, unit, purchasePrice, salePrice, 
      stock, minStock, manufacturer, medicineType, boxSize, 
      description, productName, category, genericName, imageUrl,
      strength, expiryDate
    } = req.body;

    const normalizedName = String(name || productName || "").trim();
    const normalizedImageUrl = String(imageUrl || "").trim();
    const isGlobalProduct = hasGlobalProductAccess(req.user);
    if (!normalizedName) {
      return res.status(400).json({ error: "Product name is required" });
    }
    if (!isValidImageUrl(normalizedImageUrl)) {
      return res.status(400).json({ error: "Enter a valid HTTP or HTTPS image URL." });
    }

    const db = await connectDB();

    const targetStoreId = isGlobalProduct ? null : req.user.storeId || req.user.id;
    if (!isGlobalProduct && !ObjectId.isValid(targetStoreId)) {
      return res.status(400).json({ error: "Valid store ID required" });
    }
    if (categoryId && !ObjectId.isValid(categoryId)) {
      return res.status(400).json({ error: "Valid category ID required" });
    }
    let normalizedExpiryDate = null;
    if (expiryDate) {
      normalizedExpiryDate = new Date(expiryDate);
      if (Number.isNaN(normalizedExpiryDate.getTime())) {
        return res.status(400).json({ error: "Expiry date must be a valid date." });
      }
    }

    // Check if SKU already exists in store
    if (sku) {
      const skuFilter = isGlobalProduct
        ? { isGlobal: true, sku: sku.trim() }
        : { storeId: new ObjectId(targetStoreId), sku: sku.trim() };
      const existing = await db.collection("products").findOne(skuFilter);
      if (existing) {
        return res.status(409).json({ error: "SKU already exists in this product catalog" });
      }
    }

    let quotaReserved = false;
    if (!isGlobalProduct) {
      const entitlements = await getPlanEntitlements(db, req.user);
      const currentProductCount = await db.collection("products").countDocuments({
        storeId: new ObjectId(targetStoreId),
      });
      quotaReserved = await reservePlanQuota(
        db,
        targetStoreId,
        "products",
        currentProductCount,
        1,
        entitlements.limits.maxProducts
      );
      if (!quotaReserved) {
        return res.status(403).json({
          error: `Your ${entitlements.planName} plan allows up to ${entitlements.limits.maxProducts} products. Upgrade your plan to add more.`,
          code: "PLAN_PRODUCT_LIMIT_REACHED",
        });
      }
    }

    const product = {
      name: normalizedName,
      sku: sku?.trim() || "",
      barcode: barcode?.trim() || "",
      categoryId: categoryId ? new ObjectId(categoryId) : null,
      categoryName: String(category || "").trim(),
      genericName: String(genericName || "").trim(),
      imageUrl: normalizedImageUrl,
      unit: unit || "pcs",
      purchasePrice: Number(purchasePrice) || 0,
      salePrice: Number(salePrice) || 0,
      stock: Number(stock) || 0,
      minStock: Number(minStock) || 0,
      manufacturer: manufacturer?.trim() || "",
      medicineType: medicineType?.trim() || "",
      boxSize: boxSize?.trim() || "",
      strength: String(strength || "").trim(),
      expiryDate: normalizedExpiryDate,
      description: description?.trim() || "",
      ...(isGlobalProduct
        ? { isGlobal: true }
        : { storeId: new ObjectId(targetStoreId) }),
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    try {
      const result = await db.collection("products").insertOne(product);
      res.status(201).json({ product: { ...product, _id: result.insertedId } });
    } catch (error) {
      if (quotaReserved) {
        await releasePlanQuota(db, targetStoreId, "products");
      }
      throw error;
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get single product (requires products.view permission)
router.get("/:id", requireProductPermission("view"), async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: "Valid product ID required" });
    }

    const db = await connectDB();
    const filter = { _id: new ObjectId(req.params.id) };
    if (!hasGlobalProductAccess(req.user)) {
      const storeId = req.user.storeId || req.user.id;
      if (!ObjectId.isValid(storeId)) {
        return res.status(400).json({ error: "Valid store ID required" });
      }
      filter.$or = [
        { storeId: new ObjectId(storeId) },
        { isGlobal: true },
      ];
    }
    const product = await db.collection("products").findOne(filter);
    
    if (!product) {
      return res.status(404).json({ error: "Product not found" });
    }
    
    const inventoryStoreId = hasGlobalProductAccess(req.user)
      ? req.query.storeId
      : req.user.storeId || req.user.id;
    res.json({ product: serializeProduct(product, inventoryStoreId) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update a store's stock without changing shared global product stock.
router.patch("/:id/stock", requireProductPermission("update"), async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: "Valid product ID required" });
    }

    const rawStock = req.body?.stock;
    const stock = Number(rawStock);
    if (
      rawStock === undefined ||
      rawStock === null ||
      String(rawStock).trim() === "" ||
      !Number.isFinite(stock) ||
      stock < 0
    ) {
      return res.status(400).json({ error: "Stock must be a valid number greater than or equal to 0." });
    }

    const db = await connectDB();
    const productId = new ObjectId(req.params.id);
    if (hasGlobalProductAccess(req.user)) {
      const result = await db.collection("products").updateOne(
        { _id: productId },
        { $set: { stock, updatedAt: new Date() } }
      );
      if (!result.matchedCount) {
        return res.status(404).json({ error: "Product not found" });
      }
      return res.json({ stock });
    }

    const storeId = req.user.storeId || req.user.id;
    if (!ObjectId.isValid(storeId)) {
      return res.status(400).json({ error: "Valid store ID required" });
    }

    const product = await db.collection("products").findOne({
      _id: productId,
      $or: [{ storeId: new ObjectId(storeId) }, { isGlobal: true }],
    });
    if (!product) {
      return res.status(404).json({ error: "Product not found" });
    }

    const update = product.isGlobal
      ? { $set: { [`stockByStore.${storeId}`]: stock, updatedAt: new Date() } }
      : { $set: { stock, updatedAt: new Date() } };
    const updateResult = await db.collection("products").updateOne(
      { _id: productId, ...(product.isGlobal ? { isGlobal: true } : { storeId: new ObjectId(storeId) }) },
      update
    );
    if (!updateResult.matchedCount) {
      return res.status(404).json({ error: "Product not found" });
    }

    res.json({ stock });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update product (requires products.update permission)
router.put("/:id", requireProductPermission("update"), async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: "Valid product ID required" });
    }

    const db = await connectDB();
    
    const updateData = {
      ...req.body,
      updatedAt: new Date(),
    };
    
    delete updateData._id;
    delete updateData.storeId;
    delete updateData.isGlobal;
    delete updateData.createdAt;
    delete updateData.stockByStore;
    
    if (updateData.categoryId) {
      updateData.categoryId = new ObjectId(updateData.categoryId);
    }
    if (hasOwn(updateData, "imageUrl")) {
      updateData.imageUrl = String(updateData.imageUrl || "").trim();
      if (!isValidImageUrl(updateData.imageUrl)) {
        return res.status(400).json({ error: "Enter a valid HTTP or HTTPS image URL." });
      }
    }
    if (hasOwn(updateData, "expireDate") && !hasOwn(updateData, "expiryDate")) {
      updateData.expiryDate = updateData.expireDate;
    }
    delete updateData.expireDate;
    if (hasOwn(updateData, "salePrice")) {
      const salePrice = Number(updateData.salePrice);
      if (!Number.isFinite(salePrice) || salePrice < 0) {
        return res.status(400).json({ error: "Sale price must be a valid non-negative number." });
      }
      updateData.salePrice = salePrice;
    }
    if (hasOwn(updateData, "expiryDate")) {
      if (updateData.expiryDate === "" || updateData.expiryDate === null) {
        updateData.expiryDate = null;
      } else {
        const expiryDate = new Date(updateData.expiryDate);
        if (Number.isNaN(expiryDate.getTime())) {
          return res.status(400).json({ error: "Expiry date must be a valid date." });
        }
        updateData.expiryDate = expiryDate;
      }
    }

    const filter = { _id: new ObjectId(req.params.id) };
    let inventoryStoreId = req.query.storeId;
    if (!hasGlobalProductAccess(req.user)) {
      inventoryStoreId = req.user.storeId || req.user.id;
      if (!ObjectId.isValid(inventoryStoreId)) {
        return res.status(400).json({ error: "Valid store ID required" });
      }
      filter.$or = [
        { storeId: new ObjectId(inventoryStoreId) },
        { isGlobal: true },
      ];

      const existingProduct = await db.collection("products").findOne(filter, {
        projection: { isGlobal: 1 },
      });
      if (!existingProduct) {
        return res.status(404).json({ error: "Product not found" });
      }

      if (existingProduct.isGlobal) {
        const editableFields = Object.keys(updateData).filter(
          (field) => field !== "updatedAt"
        );
        if (editableFields.some((field) => !["salePrice", "expiryDate"].includes(field))) {
          return res.status(400).json({
            error: "Business accounts can only edit price and expiry for shared products.",
          });
        }

        const scopedUpdates = {
          [`overridesByStore.${inventoryStoreId}.updatedAt`]: new Date(),
        };
        if (hasOwn(updateData, "salePrice")) {
          scopedUpdates[`overridesByStore.${inventoryStoreId}.salePrice`] =
            updateData.salePrice;
        }
        if (hasOwn(updateData, "expiryDate")) {
          scopedUpdates[`overridesByStore.${inventoryStoreId}.expiryDate`] =
            updateData.expiryDate;
        }

        await db.collection("products").updateOne(filter, { $set: scopedUpdates });
        const updatedProduct = await db.collection("products").findOne(filter);
        return res.json({
          product: serializeProduct(updatedProduct, inventoryStoreId),
        });
      }

      if (Object.prototype.hasOwnProperty.call(updateData, "stock")) {
        const stock = Number(updateData.stock);
        if (!Number.isFinite(stock) || stock < 0) {
          return res.status(400).json({
            error: "Stock must be a valid number greater than or equal to 0.",
          });
        }
      }
    }

    const result = await db.collection("products").findOneAndUpdate(
      filter,
      { $set: updateData },
      { returnDocument: "after" }
    );

    if (!result) {
      return res.status(404).json({ error: "Product not found" });
    }

    res.json({ product: serializeProduct(result, inventoryStoreId) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete product (requires products.delete permission)
router.delete("/:id", requireProductPermission("delete"), async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: "Valid product ID required" });
    }

    const db = await connectDB();
    const filter = { _id: new ObjectId(req.params.id) };
    if (!hasGlobalProductAccess(req.user)) {
      const storeId = req.user.storeId || req.user.id;
      if (!ObjectId.isValid(storeId)) {
        return res.status(400).json({ error: "Valid store ID required" });
      }
      filter.storeId = new ObjectId(storeId);
    }
    const product = await db.collection("products").findOne(filter);
    if (!product) {
      return res.status(404).json({ error: "Product not found" });
    }
    
    // Check if product has sales/purchases
    const salesCount = await db.collection("sales").countDocuments({ 
      "items.productId": new ObjectId(req.params.id) 
    });
    
    if (salesCount > 0) {
      return res.status(400).json({ error: "Cannot delete product with sales history" });
    }

    await db.collection("products").deleteOne(filter);
    if (!product.isGlobal && product.storeId) {
      await releasePlanQuota(db, product.storeId.toString(), "products");
    }
    res.json({ message: "Product deleted successfully" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Bulk import products (requires products.create permission)
router.post("/bulk-import", requireProductPermission("create"), async (req, res) => {
  try {
    const { products } = req.body;
    
    if (!Array.isArray(products) || products.length === 0) {
      return res.status(400).json({ error: "Products array required" });
    }
    if (products.length > 500) {
      return res.status(400).json({ error: "Import at most 500 products per request." });
    }

    const db = await connectDB();
    let targetStoreIds;
    let targetStoreCount;
    if (hasGlobalProductAccess(req.user)) {
      targetStoreIds = [];
      targetStoreCount = (await getAllStoreIds(db)).length;
    } else {
      const storeId = req.user.storeId || req.user.id;
      if (!ObjectId.isValid(storeId)) {
        return res.status(400).json({ error: "Valid store ID required" });
      }
      targetStoreIds = [storeId];
      targetStoreCount = 1;
    }

    const normalizedProducts = [];
    for (let index = 0; index < products.length; index += 1) {
      const row = products[index];
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        return res.status(400).json({ error: `Row ${index + 1} must be a product object.` });
      }
      const name = String(row.name || "").trim();
      const genericName = String(row.genericName || "").trim();
      const companyName = String(row.companyName || "").trim();
      const price = Number(row.price);

      if (!name || !genericName || !companyName || !Number.isFinite(price) || price <= 0) {
        return res.status(400).json({
          error: `Row ${index + 1} needs Name, Generic Name, Company Name, and a valid Price greater than 0.`,
        });
      }

      normalizedProducts.push({
        name,
        genericName,
        companyName,
        manufacturer: companyName,
        medicineType: String(row.type || "").trim(),
        strength: String(row.strength || "").trim(),
        unit: String(row.type || "").trim() || "pcs",
        salePrice: price,
        purchasePrice: 0,
        stock: 0,
        minStock: 0,
        imageUrl: String(row.imageUrl || "").trim(),
        sourceLink: String(row.sourceLink || "").trim(),
        categoryId: null,
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }

    const docs = hasGlobalProductAccess(req.user)
      ? normalizedProducts.map((product) => ({ ...product, isGlobal: true }))
      : targetStoreIds.flatMap((storeId) =>
          normalizedProducts.map((product) => ({
            ...product,
            storeId: new ObjectId(storeId),
          }))
        );
    let quotaReserved = false;
    if (!hasGlobalProductAccess(req.user)) {
      const storeId = getBusinessStoreId(req.user);
      const entitlements = await getPlanEntitlements(db, req.user);
      const currentProductCount = await db.collection("products").countDocuments({
        storeId: new ObjectId(storeId),
      });
      quotaReserved = await reservePlanQuota(
        db,
        storeId,
        "products",
        currentProductCount,
        normalizedProducts.length,
        entitlements.limits.maxProducts
      );
      if (!quotaReserved) {
        return res.status(403).json({
          error: `This import exceeds your ${entitlements.planName} plan product limit of ${entitlements.limits.maxProducts}.`,
          code: "PLAN_PRODUCT_LIMIT_REACHED",
        });
      }
    }
    let result;
    try {
      result = await db.collection("products").insertMany(docs, { ordered: true });
    } catch (error) {
      if (quotaReserved) {
        const storeId = getBusinessStoreId(req.user);
        const actualProductCount = await db.collection("products").countDocuments({
          storeId: new ObjectId(storeId),
        });
        await db.collection("plan_usage").updateOne(
          { storeId: new ObjectId(storeId), resource: "products" },
          { $set: { count: actualProductCount, updatedAt: new Date() } }
        );
      }
      throw error;
    }
    res.status(201).json({
      inserted: normalizedProducts.length,
      recordsInserted: result.insertedCount,
      stores: targetStoreCount,
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ error: "Duplicate SKU in import" });
    }
    res.status(500).json({ error: err.message });
  }
});

export default router;