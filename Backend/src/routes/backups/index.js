import { Router } from "express";
import { ObjectId } from "mongodb";
import { connectDB } from "../../config/db.js";
import { requireRole, verifyToken } from "../../middleware/authMiddleware.js";
import {
  createTenantBackup,
  getBackupDownloadStream,
} from "../../utils/backupService.js";

const router = Router();

router.use(verifyToken, requireRole("business", "super_admin"));

function getStoreId(req) {
  if (req.user.role === "super_admin") return req.query.storeId || req.body?.storeId;
  return req.user.storeId || req.user.id;
}

router.get("/", async (req, res) => {
  try {
    const storeId = getStoreId(req);
    if (!ObjectId.isValid(storeId)) {
      return res.status(400).json({ error: "Valid store ID required." });
    }
    const db = await connectDB();
    const backups = await db.collection("backup_runs")
      .find({ storeId: new ObjectId(storeId), status: "completed" })
      .project({ localPath: 0, remoteKey: 0 })
      .sort({ createdAt: -1 })
      .limit(20)
      .toArray();
    return res.json({ backups });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.post("/", async (req, res) => {
  try {
    const storeId = getStoreId(req);
    if (!ObjectId.isValid(storeId)) {
      return res.status(400).json({ error: "Valid store ID required." });
    }
    const db = await connectDB();
    const backup = await createTenantBackup(db, {
      storeId,
      ownerId: req.user.id,
      type: "manual",
    });
    return res.status(201).json({
      backup: {
        _id: backup._id,
        filename: backup.filename,
        size: backup.size,
        storageMethod: backup.storageMethod,
        createdAt: backup.createdAt,
      },
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || "Could not create backup." });
  }
});

router.get("/:id/download", async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: "Valid backup ID required." });
    }
    const storeId = getStoreId(req);
    if (!ObjectId.isValid(storeId)) {
      return res.status(400).json({ error: "Valid store ID required." });
    }
    const db = await connectDB();
    const backup = await db.collection("backup_runs").findOne({
      _id: new ObjectId(req.params.id),
      storeId: new ObjectId(storeId),
      status: "completed",
    });
    if (!backup) return res.status(404).json({ error: "Backup not found." });

    res.setHeader("Content-Type", "application/gzip");
    res.setHeader("Content-Disposition", `attachment; filename="${backup.filename}"`);
    const stream = await getBackupDownloadStream(db, backup);
    stream.on("error", (error) => {
      console.error("Could not stream backup download:", error);
      if (!res.headersSent) res.status(500).end();
      else res.destroy();
    });
    stream.pipe(res);
    return undefined;
  } catch (error) {
    return res.status(500).json({ error: error.message || "Could not download backup." });
  }
});

export default router;
