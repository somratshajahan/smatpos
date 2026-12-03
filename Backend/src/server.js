import "./config/loadEnv.js";
import express from "express";
import cors from "cors";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectDB } from "./config/db.js";
import authRoutes from "./routes/authRoutes.js";
import setupAdminRoutes from "./routes/setupAdminRoutes.js";
import storesRoutes from "./routes/stores/index.js";
import categoriesRoutes from "./routes/categories/index.js";
import productsRoutes from "./routes/products/index.js";
import customersRoutes from "./routes/customers/index.js";
import salesRoutes from "./routes/sales/index.js";
import subscriptionsRoutes from "./routes/subscriptions/index.js";
import reportsRoutes from "./routes/reports/index.js";
import staffRoutes from "./routes/staff/index.js";
import rolesRoutes from "./routes/roles/index.js";
import settingsRoutes from "./routes/settings/index.js";
import platformSettingsRoutes from "./routes/platformSettings.routes.js";
import superAdminRoutes from "./routes/superAdmin.routes.js";
import backupRoutes from "./routes/backups/index.js";
import { startBackupScheduler } from "./utils/backupScheduler.js";
import { requireSubscriptionAccess } from "./middleware/subscriptionAccessMiddleware.js";
import advertisingRoutes from "./routes/advertising/advertising.routes.js";
import productMetadataRoutes from "./routes/productMetadata.routes.js";
const app = express();
const PORT = process.env.PORT || 5000;
const uploadsDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../uploads"
);

app.use(
  cors({
    origin: process.env.FRONTEND_URL || "http://localhost:3000",
    credentials: true,
  })
);
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: false }));
app.use("/uploads", express.static(uploadsDirectory, { dotfiles: "deny", index: false }));

// Initialize DB connection and make it available to routes/middleware
let dbPromise;
async function initDB() {
  const db = await connectDB();
  app.locals.db = db;
  return db;
}

app.use(async (req, res, next) => {
  if (!app.locals.db) {
    try {
      const db = await initDB();
      req.app.locals.db = db;
    } catch (err) {
      return res.status(500).json({ error: "Database connection failed" });
    }
  }
  next();
});
app.use("/uploads", express.static(path.join(process.cwd(), "uploads")));

// Advertising routes
app.use("/api/advertising", advertisingRoutes);

app.use("/api/settings", platformSettingsRoutes);
app.use("/api/super-admin", superAdminRoutes);

app.get("/api/health", async (_req, res) => {
  try {
    const db = await initDB();
    await db.command({ ping: 1 });
    res.json({ ok: true, database: "connected" });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.use("/api/auth", authRoutes);
app.use("/api", setupAdminRoutes);
app.use("/api", requireSubscriptionAccess);
app.use("/api/product-metadata", productMetadataRoutes);
app.use("/api/stores", storesRoutes);
app.use("/api/categories", categoriesRoutes);
app.use("/api/products", productsRoutes);
app.use("/api/customers", customersRoutes);
app.use("/api/sales", salesRoutes);
app.use("/api/subscriptions", subscriptionsRoutes);
app.use("/api/reports", reportsRoutes);
app.use("/api/staff", staffRoutes);
app.use("/api/backups", backupRoutes);
app.use("/api/roles", rolesRoutes);
app.use("/api/settings", settingsRoutes);

app.listen(PORT, () => {
  console.log(`Backend server running on http://localhost:${PORT}`);
  startBackupScheduler();
});