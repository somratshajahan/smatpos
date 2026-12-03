import { Router } from "express";
import multer from "multer";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  createAd,
  deleteAd,
  getAllAds,
  getPublicBusinessAds,
  updateAd,
  updateAdStatus,
} from "../../controllers/advertising.controller.js";
import { requireRole, verifyToken } from "../../middleware/authMiddleware.js";

// Ensure uploads/ads directory exists
const uploadDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../uploads/ads"
);
fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const ext = path.extname(file.originalname).toLowerCase();
    const uniqueName = `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;
    cb(null, uniqueName);
  },
});

const fileFilter = (req, file, cb) => {
  const allowed = [".jpg", ".jpeg", ".png", ".webp", ".gif"];
  const ext = path.extname(file.originalname).toLowerCase();
  if (allowed.includes(ext)) {
    cb(null, true);
  } else {
    cb(new Error("Only image files are allowed"), false);
  }
};

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
});

const router = Router();

router.get("/public/active", verifyToken, getPublicBusinessAds);

router.use(verifyToken, requireRole("super_admin"));
router.get("/", getAllAds);
router.post("/", upload.single("image"), createAd);
router.patch("/:id/status", updateAdStatus);
router.put("/:id", upload.single("image"), updateAd);
router.delete("/:id", deleteAd);

export default router;