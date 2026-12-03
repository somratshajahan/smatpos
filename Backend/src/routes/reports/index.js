import { Router } from "express";
import { ObjectId } from "mongodb";
import { connectDB } from "../../config/db.js";
import { verifyToken, requirePermission } from "../../middleware/authMiddleware.js";
import { getPlanEntitlements } from "../../utils/planEntitlements.js";

const router = Router();

router.use(verifyToken);

const requireDashboardAccess = (req, res, next) => {
  if (["super_admin", "admin", "business"].includes(req.user.role)) return next();
  return requirePermission("reports", "view")(req, res, next);
};

const requireMonthlyReports = async (req, res, next) => {
  try {
    const db = await connectDB();
    const entitlements = await getPlanEntitlements(db, req.user);
    if (entitlements.tier === "free") {
      return res.status(403).json({
        error: "Detailed reports are available with the Basic plan and above.",
        code: "PLAN_REPORT_LIMIT_REACHED",
      });
    }
    if (req.query.startDate || req.query.endDate) {
      const start = req.query.startDate
        ? new Date(req.query.startDate)
        : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      const end = req.query.endDate ? new Date(req.query.endDate) : new Date();
      if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) {
        return res.status(400).json({ error: "Enter a valid report date range." });
      }
      if (entitlements.tier === "standard" && end - start > 31 * 24 * 60 * 60 * 1000) {
        return res.status(403).json({
          error: "The Basic plan supports report periods of up to one month.",
          code: "PLAN_REPORT_PERIOD_LIMIT",
        });
      }
    }
    return next();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};

const requireAdvancedReports = async (req, res, next) => {
  try {
    const db = await connectDB();
    const entitlements = await getPlanEntitlements(db, req.user);
    if (entitlements.tier !== "premium") {
      return res.status(403).json({
        error: "Advanced profit-and-loss reports require the Premium plan.",
        code: "PLAN_ADVANCED_REPORT_LIMIT_REACHED",
      });
    }
    return next();
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};

router.get("/dashboard", requireDashboardAccess, buildDashboard);

async function buildDashboard(req, res) {
  try {
    const storeId = req.user.storeId || req.user.id;
    if (!ObjectId.isValid(storeId)) {
      return res.status(400).json({ error: "Valid store ID required" });
    }

    const db = await connectDB();
    const entitlements = await getPlanEntitlements(db, req.user);
    const currentYear = new Date().getUTCFullYear();
    const todayStart = new Date();
    todayStart.setUTCHours(0, 0, 0, 0);
    const tomorrowStart = new Date(todayStart);
    tomorrowStart.setUTCDate(tomorrowStart.getUTCDate() + 1);
    const readYear = (value) => {
      const year = Number.parseInt(value, 10);
      return Number.isInteger(year) && year >= 2000 && year <= 2100 ? year : currentYear;
    };
    const years = entitlements.tier === "free" ? {
      profit: currentYear,
      sales: currentYear,
      overall: currentYear,
    } : {
      profit: readYear(req.query.profitYear),
      sales: readYear(req.query.salesYear),
      overall: readYear(req.query.overallYear),
    };
    const yearRange = (year) => entitlements.tier === "free"
      ? { start: todayStart, end: tomorrowStart }
      : {
          start: new Date(Date.UTC(year, 0, 1)),
          end: new Date(Date.UTC(year + 1, 0, 1)),
        };
    const monthly = (rows, firstKey, secondKey) =>
      Array.from({ length: 12 }, (_, index) => {
        const row = rows.find((item) => item._id === index + 1);
        return {
          month: new Date(Date.UTC(2020, index, 1)).toLocaleString("en", { month: "short", timeZone: "UTC" }),
          [firstKey]: Number(row?.[firstKey] || 0),
          ...(secondKey ? { [secondKey]: Number(row?.[secondKey] || 0) } : {}),
        };
      });
    const storeObjectId = new ObjectId(storeId);
    const nonCancelled = { $nin: ["Cancelled", "cancelled"] };
    const getMonthlySales = async (year, includeProfit) => {
      const { start, end } = yearRange(year);
      const pipeline = [
        {
          $match: {
            storeId: storeObjectId,
            createdAt: { $gte: start, $lt: end },
            status: nonCancelled,
          },
        },
        ...(includeProfit ? [{ $unwind: "$items" }] : []),
        {
          $group: {
            _id: { $month: "$createdAt" },
            ...(includeProfit
              ? {
                  profit: {
                    $sum: {
                      $max: [
                        0,
                        {
                          $subtract: [
                            { $ifNull: ["$items.lineTotal", { $multiply: ["$items.quantity", "$items.price"] }] },
                            { $multiply: ["$items.quantity", { $ifNull: ["$items.costPrice", 0] }] },
                          ],
                        },
                      ],
                    },
                  },
                  loss: {
                    $sum: {
                      $max: [
                        0,
                        {
                          $subtract: [
                            { $multiply: ["$items.quantity", { $ifNull: ["$items.costPrice", 0] }] },
                            { $ifNull: ["$items.lineTotal", { $multiply: ["$items.quantity", "$items.price"] }] },
                          ],
                        },
                      ],
                    },
                  },
                }
              : { sales: { $sum: "$total" } }),
          },
        },
      ];
      return db.collection("sales").aggregate(pipeline).toArray();
    };
    const getMonthlyTotals = async (collectionName, year, fieldCandidates) => {
      const { start, end } = yearRange(year);
      return db.collection(collectionName).aggregate([
        {
          $match: {
            storeId: storeObjectId,
            createdAt: { $gte: start, $lt: end },
            status: nonCancelled,
          },
        },
        {
          $group: {
            _id: { $month: "$createdAt" },
            value: {
              $sum: fieldCandidates.reduceRight(
                (expression, field) => ({ $ifNull: [`$${field}`, expression] }),
                0
              ),
            },
          },
        },
      ]).toArray();
    };

    const salesRange = yearRange(years.sales);
    const overallRange = yearRange(years.overall);
    const productMatch = {
      isActive: { $ne: false },
      $or: [{ storeId: storeObjectId }, { isGlobal: true }],
    };
    const alertQuantityExpression = {
      $max: [
        { $convert: { input: "$minStock", to: "double", onError: 0, onNull: 0 } },
        { $convert: { input: "$lowStockAlert", to: "double", onError: 0, onNull: 0 } },
        { $convert: { input: "$alertQty", to: "double", onError: 0, onNull: 0 } },
      ],
    };
    const tenantExpiryOverride = `$overridesByStore.${storeId}.expiryDate`;
    const effectiveExpiryExpression = {
      $cond: [
        {
          $and: [
            { $eq: ["$isGlobal", true] },
            { $ne: [{ $type: tenantExpiryOverride }, "missing"] },
          ],
        },
        tenantExpiryOverride,
        { $ifNull: ["$expiryDate", "$expireDate"] },
      ],
    };
    const normalizedExpiryExpression = {
      $convert: {
        input: effectiveExpiryExpression,
        to: "date",
        onError: null,
        onNull: null,
      },
    };
    const effectiveStockExpression = {
      $cond: [
        { $eq: ["$isGlobal", true] },
        { $ifNull: [`$stockByStore.${storeId}`, 0] },
        { $ifNull: ["$stock", 0] },
      ],
    };

    const [
      profitRows,
      salesRows,
      purchaseRows,
      overallSales,
      overallPurchases,
      overallIncome,
      overallExpense,
      totalCustomers,
      newCustomersToday,
      totalSuppliers,
      todaySales,
      todayProfitRows,
      inventorySummary,
      lowStockItems,
      expiredProducts,
      topProducts,
      topCustomers,
    ] = await Promise.all([
      getMonthlySales(years.profit, true),
      getMonthlySales(years.sales, false),
      getMonthlyTotals("purchases", years.sales, ["total", "amount"]),
      db.collection("sales").aggregate([
        { $match: { storeId: storeObjectId, createdAt: { $gte: overallRange.start, $lt: overallRange.end }, status: nonCancelled } },
        { $group: { _id: null, value: { $sum: "$total" } } },
      ]).toArray(),
      db.collection("purchases").aggregate([
        { $match: { storeId: storeObjectId, createdAt: { $gte: overallRange.start, $lt: overallRange.end }, status: nonCancelled } },
        { $group: { _id: null, value: { $sum: { $ifNull: ["$total", "$amount"] } } } },
      ]).toArray(),
      db.collection("incomes").aggregate([
        { $match: { storeId: storeObjectId, createdAt: { $gte: overallRange.start, $lt: overallRange.end }, status: nonCancelled } },
        { $group: { _id: null, value: { $sum: { $ifNull: ["$amount", "$total"] } } } },
      ]).toArray(),
      db.collection("expenses").aggregate([
        { $match: { storeId: storeObjectId, createdAt: { $gte: overallRange.start, $lt: overallRange.end }, status: nonCancelled } },
        { $group: { _id: null, value: { $sum: { $ifNull: ["$amount", "$total"] } } } },
      ]).toArray(),
      db.collection("customers").countDocuments({ storeId: storeObjectId }),
      db.collection("customers").countDocuments({ storeId: storeObjectId, createdAt: { $gte: todayStart, $lt: tomorrowStart } }),
      db.collection("suppliers").countDocuments({ storeId: storeObjectId }),
      db.collection("sales").aggregate([
        { $match: { storeId: storeObjectId, createdAt: { $gte: todayStart, $lt: tomorrowStart }, status: nonCancelled } },
        { $group: { _id: null, value: { $sum: "$total" } } },
      ]).toArray(),
      db.collection("sales").aggregate([
        { $match: { storeId: storeObjectId, createdAt: { $gte: todayStart, $lt: tomorrowStart }, status: nonCancelled } },
        { $unwind: "$items" },
        {
          $group: {
            _id: null,
            value: {
              $sum: {
                $subtract: [
                  { $ifNull: ["$items.lineTotal", { $multiply: ["$items.quantity", "$items.price"] }] },
                  { $multiply: ["$items.quantity", { $ifNull: ["$items.costPrice", 0] }] },
                ],
              },
            },
          },
        },
      ]).toArray(),
      db.collection("products").aggregate([
        { $match: productMatch },
        {
          $addFields: {
            effectiveStock: effectiveStockExpression,
            alertQuantity: alertQuantityExpression,
            normalizedExpiry: normalizedExpiryExpression,
          },
        },
        {
          $group: {
            _id: null,
            productsInStock: { $sum: { $cond: [{ $gt: ["$effectiveStock", 0] }, 1, 0] } },
            totalStock: { $sum: "$effectiveStock" },
            lowStockCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $gte: ["$effectiveStock", 0] },
                      { $gt: ["$alertQuantity", 0] },
                      { $lte: ["$effectiveStock", "$alertQuantity"] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            expiredCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $ne: ["$normalizedExpiry", null] },
                      { $lt: ["$normalizedExpiry", todayStart] },
                      { $gt: ["$effectiveStock", 0] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          },
        },
      ]).toArray(),
      db.collection("products").aggregate([
        { $match: productMatch },
        {
          $addFields: {
            effectiveStock: effectiveStockExpression,
            alertQuantity: alertQuantityExpression,
          },
        },
        {
          $match: {
            $expr: {
              $and: [
                { $gte: ["$effectiveStock", 0] },
                { $gt: ["$alertQuantity", 0] },
                { $lte: ["$effectiveStock", "$alertQuantity"] },
              ],
            },
          },
        },
        { $sort: { effectiveStock: 1, name: 1 } },
        { $limit: 5 },
        {
          $project: {
            name: 1,
            batch: 1,
            sku: 1,
            alertQty: "$alertQuantity",
            stock: "$effectiveStock",
          },
        },
      ]).toArray(),
      db.collection("products").aggregate([
        { $match: productMatch },
        {
          $addFields: {
            effectiveStock: effectiveStockExpression,
            normalizedExpiry: normalizedExpiryExpression,
          },
        },
        {
          $match: {
            $expr: {
              $and: [
                { $ne: ["$normalizedExpiry", null] },
                { $lt: ["$normalizedExpiry", todayStart] },
                { $gt: ["$effectiveStock", 0] },
              ],
            },
          },
        },
        { $sort: { normalizedExpiry: 1 } },
        { $limit: 5 },
        { $project: { name: 1, batch: 1, expiryDate: "$normalizedExpiry" } },
      ]).toArray(),
      db.collection("sales").aggregate([
        { $match: { storeId: storeObjectId, createdAt: { $gte: salesRange.start, $lt: salesRange.end }, status: nonCancelled } },
        { $unwind: "$items" },
        {
          $group: {
            _id: "$items.productId",
            name: { $first: "$items.name" },
            batch: { $first: "$items.batch" },
            quantity: { $sum: "$items.quantity" },
            total: { $sum: { $ifNull: ["$items.lineTotal", { $multiply: ["$items.quantity", "$items.price"] }] } },
          },
        },
        { $sort: { quantity: -1 } },
        { $limit: 5 },
      ]).toArray(),
      db.collection("sales").aggregate([
        { $match: { storeId: storeObjectId, createdAt: { $gte: salesRange.start, $lt: salesRange.end }, status: nonCancelled, customerId: { $ne: null } } },
        {
          $group: {
            _id: "$customerId",
            name: { $first: "$customerName" },
            total: { $sum: "$total" },
            orders: { $sum: 1 },
          },
        },
        { $sort: { total: -1 } },
        { $limit: 5 },
      ]).toArray(),
    ]);

    const inventory = inventorySummary[0] || {};
    const profitByMonth = monthly(profitRows, "profit", "loss");
    const salesByMonth = monthly(salesRows, "sales").map((row, index) => ({
      ...row,
      purchase: Number(purchaseRows.find((item) => item._id === index + 1)?.value || 0),
    }));

    return res.json({
      years,
      kpis: {
        totalCustomers,
        newCustomersToday,
        totalSuppliers,
        productsInStock: Number(inventory.productsInStock || 0),
        totalStock: Number(inventory.totalStock || 0),
        lowStockCount: Number(inventory.lowStockCount || 0),
        expiredProducts: Number(inventory.expiredCount || 0),
        todaySales: Number(todaySales[0]?.value || 0),
      },
      profitLoss: {
        months: profitByMonth,
        totals: {
          profit: profitByMonth.reduce((sum, item) => sum + item.profit, 0),
          loss: profitByMonth.reduce((sum, item) => sum + item.loss, 0),
        },
      },
      salesPurchase: {
        months: salesByMonth,
        totals: {
          sales: salesByMonth.reduce((sum, item) => sum + item.sales, 0),
          purchase: salesByMonth.reduce((sum, item) => sum + item.purchase, 0),
        },
      },
      overallReport: {
        sales: Number(overallSales[0]?.value || 0),
        purchase: Number(overallPurchases[0]?.value || 0),
        income: Number(overallIncome[0]?.value || 0),
        expense: Number(overallExpense[0]?.value || 0),
        todayProfit: Number(todayProfitRows[0]?.value || 0),
      },
      lowStockItems,
      topProducts,
      topCustomers,
      expiredProducts,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

// Sales report (requires reports.view permission)
router.get("/sales", requirePermission("reports", "view"), requireMonthlyReports, async (req, res) => {
  try {
    const db = await connectDB();
    
    const storeId = req.user.storeId || req.query.storeId;
    const startDate = req.query.startDate ? new Date(req.query.startDate) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const endDate = req.query.endDate ? new Date(req.query.endDate) : new Date();
    
    if (!storeId) {
      return res.status(400).json({ error: "Store ID required" });
    }

    const sales = await db.collection("sales").aggregate([
      {
        $match: {
          storeId: new ObjectId(storeId),
          createdAt: { $gte: startDate, $lte: endDate },
          status: { $ne: "cancelled" },
        },
      },
      {
        $group: {
          _id: null,
          totalSales: { $sum: "$total" },
          totalOrders: { $sum: 1 },
          avgOrderValue: { $avg: "$total" },
        },
      },
    ]).toArray();

    const topProducts = await db.collection("sales").aggregate([
      {
        $match: {
          storeId: new ObjectId(storeId),
          createdAt: { $gte: startDate, $lte: endDate },
          status: { $ne: "cancelled" },
        },
      },
      { $unwind: "$items" },
      {
        $group: {
          _id: "$items.productId",
          name: { $first: "$items.name" },
          totalSold: { $sum: "$items.quantity" },
          totalRevenue: { $sum: { $multiply: ["$items.quantity", "$items.price"] } },
        },
      },
      { $sort: { totalSold: -1 } },
      { $limit: 10 },
    ]).toArray();

    res.json({ 
      summary: sales[0] || { totalSales: 0, totalOrders: 0, avgOrderValue: 0 },
      topProducts,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Inventory report (requires reports.view permission)
router.get("/inventory", requirePermission("reports", "view"), requireMonthlyReports, async (req, res) => {
  try {
    const db = await connectDB();
    
    const storeId = req.user.storeId || req.query.storeId;
    
    if (!storeId) {
      return res.status(400).json({ error: "Store ID required" });
    }

    const lowStock = await db.collection("products").find({
      storeId: new ObjectId(storeId),
      isActive: true,
      $expr: { $lte: ["$stock", "$minStock"] },
    }).toArray();

    const outOfStock = await db.collection("products").find({
      storeId: new ObjectId(storeId),
      isActive: true,
      stock: 0,
    }).toArray();

    const totalProducts = await db.collection("products").countDocuments({
      storeId: new ObjectId(storeId),
      isActive: true,
    });

    const totalValue = await db.collection("products").aggregate([
      {
        $match: {
          storeId: new ObjectId(storeId),
          isActive: true,
        },
      },
      {
        $group: {
          _id: null,
          totalValue: { $sum: { $multiply: ["$stock", "$salePrice"] } },
        },
      },
    ]).toArray();

    res.json({
      lowStock,
      outOfStock,
      totalProducts,
      inventoryValue: totalValue[0]?.totalValue || 0,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Profit report (requires reports.view permission)
router.get("/profit", requirePermission("reports", "view"), requireAdvancedReports, async (req, res) => {
  try {
    const db = await connectDB();
    
    const storeId = req.user.storeId || req.query.storeId;
    const startDate = req.query.startDate ? new Date(req.query.startDate) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const endDate = req.query.endDate ? new Date(req.query.endDate) : new Date();
    
    if (!storeId) {
      return res.status(400).json({ error: "Store ID required" });
    }

    const profitData = await db.collection("sales").aggregate([
      {
        $match: {
          storeId: new ObjectId(storeId),
          createdAt: { $gte: startDate, $lte: endDate },
          status: { $ne: "cancelled" },
        },
      },
      { $unwind: "$items" },
      {
        $lookup: {
          from: "products",
          localField: "items.productId",
          foreignField: "_id",
          as: "product",
        },
      },
      { $unwind: "$product" },
      {
        $group: {
          _id: null,
          totalRevenue: { $sum: { $multiply: ["$items.quantity", "$items.price"] } },
          totalCost: { $sum: { $multiply: ["$items.quantity", "$product.purchasePrice"] } },
        },
      },
      {
        $project: {
          totalRevenue: 1,
          totalCost: 1,
          profit: { $subtract: ["$totalRevenue", "$totalCost"] },
          margin: {
            $cond: [
              { $gt: ["$totalRevenue", 0] },
              { $multiply: [{ $divide: [{ $subtract: ["$totalRevenue", "$totalCost"] }, "$totalRevenue"] }, 100] },
              0,
            ],
          },
        },
      },
    ]).toArray();

    res.json({ profit: profitData[0] || { totalRevenue: 0, totalCost: 0, profit: 0, margin: 0 } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Customer report (requires reports.view permission)
router.get("/customers", requirePermission("reports", "view"), requireMonthlyReports, async (req, res) => {
  try {
    const db = await connectDB();
    
    const storeId = req.user.storeId || req.query.storeId;
    const startDate = req.query.startDate ? new Date(req.query.startDate) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const endDate = req.query.endDate ? new Date(req.query.endDate) : new Date();
    
    if (!storeId) {
      return res.status(400).json({ error: "Store ID required" });
    }

    const topCustomers = await db.collection("sales").aggregate([
      {
        $match: {
          storeId: new ObjectId(storeId),
          createdAt: { $gte: startDate, $lte: endDate },
          status: { $ne: "cancelled" },
          customerId: { $exists: true, $ne: null },
        },
      },
      {
        $group: {
          _id: "$customerId",
          totalSpent: { $sum: "$total" },
          orderCount: { $sum: 1 },
          lastOrder: { $max: "$createdAt" },
        },
      },
      { $sort: { totalSpent: -1 } },
      { $limit: 20 },
      {
        $lookup: {
          from: "customers",
          localField: "_id",
          foreignField: "_id",
          as: "customer",
        },
      },
      { $unwind: "$customer" },
      {
        $project: {
          _id: 1,
          name: "$customer.name",
          email: "$customer.email",
          phone: "$customer.phone",
          totalSpent: 1,
          orderCount: 1,
          lastOrder: 1,
        },
      },
    ]).toArray();

    const newCustomers = await db.collection("customers").countDocuments({
      storeId: new ObjectId(storeId),
      createdAt: { $gte: startDate, $lte: endDate },
    });

    res.json({ topCustomers, newCustomers });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;