import { Router } from "express";
import express from "express";
import { requireRole, verifyToken } from "../middleware/authMiddleware.js";
import {
  clearGlobalAsset,
  getGlobalSettings,
  updateGlobalAsset,
  updateGlobalSettings,
} from "../controllers/platformSettings.controller.js";

const router = Router();
const imageTypes = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/x-icon",
  "image/vnd.microsoft.icon",
];

router.get("/global", getGlobalSettings);
router.put("/global", verifyToken, requireRole("super_admin"), updateGlobalSettings);
router.post(
  "/global/assets/:field",
  verifyToken,
  requireRole("super_admin"),
  express.raw({
    type: (req) => imageTypes.includes(req.headers["content-type"]?.split(";")[0]),
    limit: "5mb",
  }),
  updateGlobalAsset
);
router.delete(
  "/global/assets/:field",
  verifyToken,
  requireRole("super_admin"),
  clearGlobalAsset
);

export default router;