import { Router } from "express";
import { ObjectId } from "mongodb";
import { connectDB, getDBClient } from "../../config/db.js";
import { verifyToken, requirePermission } from "../../middleware/authMiddleware.js";

const router = Router();

router.use(verifyToken);

const requireSalesAccess = (action) => (req, res, next) => {
  if (["super_admin", "admin", "business"].includes(req.user.role)) {
    return next();
  }
  return requirePermission("sales", action)(req, res, next);
};

const getStoreId = (req) => req.user.storeId || req.user.id;
const roundMoney = (value) => Math.round((value + Number.EPSILON) * 100) / 100;
const clientError = (status, message) => Object.assign(new Error(message), { status });
const getSaleFilter = (req, saleId) => ({
  _id: new ObjectId(saleId),
  storeId: new ObjectId(getStoreId(req)),
});

router.get("/", requireSalesAccess("view"), async (req, res) => {
  try {
    const storeId = getStoreId(req);
    if (!ObjectId.isValid(storeId)) {
      return res.status(400).json({ error: "Valid store ID required" });
    }

    const db = await connectDB();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const filter = { storeId: new ObjectId(storeId) };
    if (req.query.status && req.query.status !== "All") {
      filter.status = req.query.status;
    }
    const search = String(req.query.search || "").trim();
    if (search) {
      const safeSearch = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.$or = [
        { invoiceNo: { $regex: safeSearch, $options: "i" } },
        { customerName: { $regex: safeSearch, $options: "i" } },
        { paymentType: { $regex: safeSearch, $options: "i" } },
        { status: { $regex: safeSearch, $options: "i" } },
      ];
    }

    const [sales, total] = await Promise.all([
      db.collection("sales")
        .find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      db.collection("sales").countDocuments(filter),
    ]);
    res.json({ sales, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/dues", requireSalesAccess("view"), async (req, res) => {
  try {
    const storeId = getStoreId(req);
    if (!ObjectId.isValid(storeId)) {
      return res.status(400).json({ error: "Valid store ID required" });
    }

    const db = await connectDB();
    const filter = {
      storeId: new ObjectId(storeId),
      dueAmount: { $gt: 0 },
    };
    if (req.query.cashOnly === "true") filter.paymentType = "Cash";
    const sales = await db.collection("sales")
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(1000)
      .toArray();
    const totalDue = roundMoney(sales.reduce((sum, sale) => sum + Number(sale.dueAmount || 0), 0));
    res.json({ sales, totalDue });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/:id", requireSalesAccess("view"), async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: "Valid sale ID required" });
    }
    const storeId = getStoreId(req);
    if (!ObjectId.isValid(storeId)) {
      return res.status(400).json({ error: "Valid store ID required" });
    }

    const db = await connectDB();
    const storeObjectId = new ObjectId(storeId);
    const [sale, store, settings] = await Promise.all([
      db.collection("sales").findOne({
        _id: new ObjectId(req.params.id),
        storeId: storeObjectId,
      }),
      db.collection("stores").findOne(
        { _id: storeObjectId },
        { projection: { name: 1, storeName: 1, slug: 1, email: 1, phone: 1, address: 1, logo: 1, businessLogo: 1 } }
      ),
      db.collection("settings").findOne(
        { storeId: storeObjectId },
        {
          projection: {
            companyName: 1,
            businessName: 1,
            businessCategory: 1,
            phoneNumber: 1,
            email: 1,
            address: 1,
            taxTitle: 1,
            taxNumber: 1,
            invoiceLogo: 1,
            logo: 1,
            businessLogo: 1,
            invoiceNote: 1,
            currencySymbol: 1,
          },
        }
      ),
    ]);
    if (!sale) {
      return res.status(404).json({ error: "Sale not found" });
    }
    res.json({ sale, store: store || {}, settings: settings || {} });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/", requireSalesAccess("create"), async (req, res) => {
  const storeId = getStoreId(req);
  if (!ObjectId.isValid(storeId)) {
    return res.status(400).json({ error: "Valid store ID required" });
  }

  const inputItems = req.body.items;
  if (!Array.isArray(inputItems) || inputItems.length === 0 || inputItems.length > 100) {
    return res.status(400).json({ error: "Add between 1 and 100 products to the sale." });
  }

  const quantityByProduct = new Map();
  for (const item of inputItems) {
    if (!item || !ObjectId.isValid(item.productId)) {
      return res.status(400).json({ error: "Every sale item must have a valid product." });
    }
    const quantity = Number(item.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      return res.status(400).json({ error: "Product quantity must be greater than 0." });
    }
    const productId = item.productId.toString();
    quantityByProduct.set(productId, (quantityByProduct.get(productId) || 0) + quantity);
  }

  const customerId = req.body.customerId
    ? ObjectId.isValid(req.body.customerId) ? new ObjectId(req.body.customerId) : null
    : null;
  if (req.body.customerId && !customerId) {
    return res.status(400).json({ error: "Valid customer ID required." });
  }

  const receivedAmount = Number(req.body.receivedAmount ?? 0);
  const deliveryCost = Number(req.body.deliveryCost ?? 0);
  const gstRate = Number(req.body.gstRate ?? 0);
  const discountRate = Number(req.body.discountRate ?? 0);
  if (
    !Number.isFinite(receivedAmount) || receivedAmount < 0 ||
    !Number.isFinite(deliveryCost) || deliveryCost < 0 ||
    !Number.isFinite(gstRate) || gstRate < 0 || gstRate > 100 ||
    !Number.isFinite(discountRate) || discountRate < 0 || discountRate > 100
  ) {
    return res.status(400).json({ error: "Payment, delivery, GST, and discount values must be valid non-negative amounts or rates." });
  }

  const extraPayments = Array.isArray(req.body.extraPayments) ? req.body.extraPayments : [];
  const normalizedPayments = [{ type: String(req.body.paymentType || "Cash"), amount: receivedAmount }];
  for (const payment of extraPayments) {
    const amount = Number(payment.amount);
    if (!Number.isFinite(amount) || amount < 0) {
      return res.status(400).json({ error: "Extra payment amounts must be valid non-negative numbers." });
    }
    if (amount > 0) {
      normalizedPayments.push({ type: String(payment.type || "Cash"), amount });
    }
  }

  const db = await connectDB();
  const client = getDBClient();
  const session = client.startSession();

  try {
    let sale;
    await session.withTransaction(async () => {
      const customer = customerId
        ? await db.collection("customers").findOne(
            { _id: customerId, storeId: new ObjectId(storeId) },
            { session }
          )
        : null;
      if (customerId && !customer) {
        throw clientError(404, "Customer not found for this business.");
      }

      const items = [];
      let subtotal = 0;
      for (const [productIdValue, quantity] of quantityByProduct) {
        const productId = new ObjectId(productIdValue);
        const product = await db.collection("products").findOne(
          {
            _id: productId,
            $or: [{ storeId: new ObjectId(storeId) }, { isGlobal: true }],
          },
          { session }
        );
        if (!product || product.isActive === false) {
          throw clientError(404, "A selected product is no longer available.");
        }

        const businessPrice = product.isGlobal
          ? product.overridesByStore?.[storeId]?.salePrice
          : undefined;
        const unitPrice = Number(businessPrice ?? product.salePrice ?? product.sellingPrice);
        if (!Number.isFinite(unitPrice) || unitPrice < 0) {
          throw clientError(409, `A valid sale price is missing for ${product.name}.`);
        }

        const stockField = product.isGlobal ? `stockByStore.${storeId}` : "stock";
        const currentStock = product.isGlobal
          ? Number(product.stockByStore?.[storeId] ?? 0)
          : Number(product.stock ?? 0);
        if (!Number.isFinite(currentStock) || currentStock < quantity) {
          throw clientError(409, `Insufficient stock for ${product.name}. Available: ${Number.isFinite(currentStock) ? currentStock : 0}.`);
        }

        const stockFilter = product.isGlobal
          ? { _id: productId, isGlobal: true, [stockField]: { $gte: quantity } }
          : { _id: productId, storeId: new ObjectId(storeId), stock: { $gte: quantity } };
        const stockUpdate = await db.collection("products").updateOne(
          stockFilter,
          { $inc: { [stockField]: -quantity }, $set: { updatedAt: new Date() } },
          { session }
        );
        if (!stockUpdate.matchedCount) {
          throw clientError(409, `Stock changed while selling ${product.name}. Please retry.`);
        }

        const lineTotal = roundMoney(unitPrice * quantity);
        subtotal = roundMoney(subtotal + lineTotal);
        items.push({
          productId,
          name: product.name,
          sku: String(product.sku || product.barcode || ""),
          batch: String(product.batch || product.batchNumber || product.sku || product.barcode || "—"),
          quantity,
          price: unitPrice,
          costPrice: Number(product.purchasePrice) || 0,
          lineTotal,
        });
      }

      const gstAmount = roundMoney(subtotal * gstRate / 100);
      const discountAmount = roundMoney(subtotal * discountRate / 100);
      const total = roundMoney(Math.max(0, subtotal + gstAmount - discountAmount + deliveryCost));
      const totalReceived = roundMoney(normalizedPayments.reduce((sum, payment) => sum + payment.amount, 0));
      const paidAmount = roundMoney(Math.min(total, totalReceived));
      const dueAmount = roundMoney(Math.max(0, total - paidAmount));
      if (dueAmount > 0 && !customer) {
        throw clientError(400, "Select a customer before completing a sale with an outstanding due.");
      }

      const counterId = `sales:${storeId}`;
      await db.collection("counters").updateOne(
        { _id: counterId },
        { $inc: { sequence: 1 } },
        { upsert: true, session }
      );
      const counter = await db.collection("counters").findOne({ _id: counterId }, { session });

      const now = new Date();
      sale = {
        storeId: new ObjectId(storeId),
        invoiceNo: String(counter.sequence),
        customerId: customer?._id || null,
        customerName: customer?.name || "Walk-in Customer",
        customerPhone: customer?.phone || "",
        customerEmail: customer?.email || "",
        items,
        subtotal,
        gstRate,
        gstAmount,
        discountRate,
        discountAmount,
        deliveryCost,
        total,
        receivedAmount: totalReceived,
        paidAmount,
        changeAmount: roundMoney(Math.max(0, totalReceived - total)),
        dueAmount,
        paymentType: String(req.body.paymentType || "Cash"),
        payments: normalizedPayments.filter((payment) => payment.amount > 0),
        salesBy: String(req.user.name || req.user.email || "Admin"),
        status: dueAmount === 0 ? "Paid" : paidAmount > 0 ? "Partial Paid" : "Unpaid",
        createdAt: now,
        updatedAt: now,
      };

      const insertResult = await db.collection("sales").insertOne(sale, { session });
      sale._id = insertResult.insertedId;

      if (customer && dueAmount > 0) {
        await db.collection("customers").updateOne(
          { _id: customer._id, storeId: new ObjectId(storeId) },
          { $inc: { dueAmount: dueAmount }, $set: { updatedAt: now } },
          { session }
        );
      }
    });

    res.status(201).json({ sale });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  } finally {
    await session.endSession();
  }
});

router.patch("/:id/payments", requireSalesAccess("update"), async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: "Valid sale ID required" });
    }
    const amount = Number(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: "Payment amount must be greater than 0." });
    }

    const storeId = getStoreId(req);
    if (!ObjectId.isValid(storeId)) {
      return res.status(400).json({ error: "Valid store ID required" });
    }
    const db = await connectDB();
    const client = getDBClient();
    const session = client.startSession();
    let sale;
    try {
      await session.withTransaction(async () => {
        const filter = getSaleFilter(req, req.params.id);
        const current = await db.collection("sales").findOne(filter, { session });
        if (!current) throw clientError(404, "Sale not found.");
        if (amount > Number(current.dueAmount || 0)) {
          throw clientError(400, "Payment cannot exceed the outstanding due.");
        }
        const dueAmount = roundMoney(Number(current.dueAmount || 0) - amount);
        const paidAmount = roundMoney(Number(current.paidAmount || 0) + amount);
        const payment = { type: String(req.body.paymentType || "Cash"), amount, createdAt: new Date() };
        await db.collection("sales").updateOne(
          filter,
          {
            $set: {
              dueAmount,
              paidAmount,
              receivedAmount: roundMoney(Number(current.receivedAmount || 0) + amount),
              status: dueAmount === 0 ? "Paid" : "Partial Paid",
              updatedAt: new Date(),
            },
            $push: { payments: payment },
          },
          { session }
        );
        if (current.customerId) {
          await db.collection("customers").updateOne(
            { _id: current.customerId, storeId: new ObjectId(storeId) },
            { $inc: { dueAmount: -amount }, $set: { updatedAt: new Date() } },
            { session }
          );
        }
        sale = { ...current, dueAmount, paidAmount, status: dueAmount === 0 ? "Paid" : "Partial Paid" };
      });
    } finally {
      await session.endSession();
    }
    res.json({ sale });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.patch("/:id/due", requireSalesAccess("update"), async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: "Valid sale ID required" });
    }
    const dueAmount = Number(req.body.dueAmount);
    if (!Number.isFinite(dueAmount) || dueAmount < 0) {
      return res.status(400).json({ error: "Due amount must be a non-negative number." });
    }
    const storeId = getStoreId(req);
    if (!ObjectId.isValid(storeId)) {
      return res.status(400).json({ error: "Valid store ID required" });
    }

    const db = await connectDB();
    const client = getDBClient();
    const session = client.startSession();
    let sale;
    try {
      await session.withTransaction(async () => {
        const filter = getSaleFilter(req, req.params.id);
        const current = await db.collection("sales").findOne(filter, { session });
        if (!current) throw clientError(404, "Sale not found.");
        if (dueAmount > Number(current.total)) {
          throw clientError(400, "Due amount cannot exceed the sale total.");
        }
        const normalizedDue = roundMoney(dueAmount);
        const difference = roundMoney(normalizedDue - Number(current.dueAmount || 0));
        const paidAmount = roundMoney(Number(current.total) - normalizedDue);
        const status = normalizedDue === 0 ? "Paid" : paidAmount > 0 ? "Partial Paid" : "Unpaid";
        await db.collection("sales").updateOne(
          filter,
          { $set: { dueAmount: normalizedDue, paidAmount, status, updatedAt: new Date() } },
          { session }
        );
        if (current.customerId && difference !== 0) {
          await db.collection("customers").updateOne(
            { _id: current.customerId, storeId: new ObjectId(storeId) },
            { $inc: { dueAmount: difference }, $set: { updatedAt: new Date() } },
            { session }
          );
        }
        sale = { ...current, dueAmount: normalizedDue, paidAmount, status };
      });
    } finally {
      await session.endSession();
    }
    res.json({ sale });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.delete("/:id", requireSalesAccess("delete"), async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: "Valid sale ID required" });
    }
    const storeId = getStoreId(req);
    if (!ObjectId.isValid(storeId)) {
      return res.status(400).json({ error: "Valid store ID required" });
    }

    const db = await connectDB();
    const client = getDBClient();
    const session = client.startSession();
    try {
      await session.withTransaction(async () => {
        const filter = getSaleFilter(req, req.params.id);
        const sale = await db.collection("sales").findOne(filter, { session });
        if (!sale) throw clientError(404, "Sale not found.");
        if (Number(sale.paidAmount || 0) > 0) {
          throw clientError(409, "Sales with received payments cannot be deleted until a refund is recorded.");
        }

        for (const item of sale.items) {
          const productId = new ObjectId(item.productId);
          const product = await db.collection("products").findOne({ _id: productId }, { session });
          if (!product) throw clientError(409, `Cannot reverse stock for missing product ${item.name}.`);
          const stockField = product.isGlobal ? `stockByStore.${storeId}` : "stock";
          await db.collection("products").updateOne(
            { _id: productId },
            { $inc: { [stockField]: Number(item.quantity) }, $set: { updatedAt: new Date() } },
            { session }
          );
        }

        if (sale.customerId && Number(sale.dueAmount) > 0) {
          await db.collection("customers").updateOne(
            { _id: sale.customerId, storeId: new ObjectId(storeId) },
            { $inc: { dueAmount: -Number(sale.dueAmount) }, $set: { updatedAt: new Date() } },
            { session }
          );
        }
        await db.collection("sales").deleteOne(filter, { session });
      });
    } finally {
      await session.endSession();
    }
    res.json({ message: "Sale deleted and stock restored." });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

export default router;
