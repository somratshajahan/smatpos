import { ObjectId } from "mongodb";
import { connectDB } from "../config/db.js";
import { getPlanEntitlements } from "./planEntitlements.js";
import { createTenantBackup } from "./backupService.js";

const DAY_MS = 24 * 60 * 60 * 1000;
let schedulerStarted = false;
let schedulerRunning = false;

async function runScheduledBackups() {
  if (schedulerRunning) return;
  schedulerRunning = true;
  try {
    const db = await connectDB();
    const [stores, businessUsers] = await Promise.all([
      db.collection("stores").find({ status: { $ne: "deleted" } }).toArray(),
      db.collection("platform_users")
        .find({ role: "business" })
        .project({ _id: 1, storeId: 1 })
        .toArray(),
    ]);
    const tenants = new Map();
    for (const store of stores) {
      const storeId = store._id.toString();
      tenants.set(storeId, {
        storeId,
        ownerId: store.ownerId?.toString() || "",
      });
    }
    for (const user of businessUsers) {
      const storeId = (user.storeId || user._id).toString();
      tenants.set(storeId, {
        storeId,
        ownerId: user._id.toString(),
      });
    }

    for (const tenant of tenants.values()) {
      try {
        const entitlements = await getPlanEntitlements(db, {
          id: tenant.ownerId || tenant.storeId,
          storeId: tenant.storeId,
          role: "business",
        });
        const interval = entitlements.limits.backupFrequency === "daily"
          ? DAY_MS
          : entitlements.limits.backupFrequency === "weekly"
            ? 7 * DAY_MS
            : 0;
        if (!interval) continue;

        const latestRun = await db.collection("backup_runs").findOne(
          {
            storeId: new ObjectId(tenant.storeId),
            type: "scheduled",
            status: "completed",
          },
          { sort: { createdAt: -1 }, projection: { createdAt: 1 } }
        );
        if (latestRun && Date.now() - new Date(latestRun.createdAt).getTime() < interval) {
          continue;
        }

        await createTenantBackup(db, {
          ...tenant,
          type: "scheduled",
        });
      } catch (error) {
        try {
          await db.collection("backup_runs").insertOne({
            storeId: new ObjectId(tenant.storeId),
            ownerId: tenant.ownerId && ObjectId.isValid(tenant.ownerId)
              ? new ObjectId(tenant.ownerId)
              : null,
            type: "scheduled",
            status: "failed",
            error: error.message,
            createdAt: new Date(),
          });
        } catch (recordError) {
          console.error(`Could not record backup failure for store ${tenant.storeId}:`, recordError);
        }
        console.error(`Scheduled backup failed for store ${tenant.storeId}:`, error);
      }
    }
  } catch (error) {
    console.error("Could not run scheduled backups:", error);
  } finally {
    schedulerRunning = false;
  }
}

export function startBackupScheduler() {
  if (schedulerStarted) return;
  schedulerStarted = true;
  void runScheduledBackups();
  const timer = setInterval(() => {
    void runScheduledBackups();
  }, 30 * 60 * 1000);
  timer.unref();
}
