import { randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectDB } from "../config/db.js";

const SETTINGS_KEY = "global_platform_settings";
const SETTINGS_COLLECTION = "platformsettings";
const settingsDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../uploads/platform-settings"
);

const DEFAULT_SETTINGS = {
  key: SETTINGS_KEY,
  title: "Smart Pos",
  copyright: "© 2026 Smart Pos. All rights reserved.",
  dynamicText: "Development By",
  dynamicLinkText: "Smart IT",
  dynamicLink: "https://smartitcorner.com/",
  appLink: "",
  adminLogo: "",
  frontendLogo: "",
  invoiceLogo: "",
  favicon: "",
};

const TEXT_FIELDS = [
  "title",
  "copyright",
  "dynamicText",
  "dynamicLinkText",
  "dynamicLink",
  "appLink",
];
const ASSET_FIELDS = new Set(["adminLogo", "frontendLogo", "invoiceLogo", "favicon"]);
const IMAGE_TYPES = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/x-icon": ".ico",
  "image/vnd.microsoft.icon": ".ico",
};
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
let indexPromise;

async function getSettingsCollection() {
  const collection = (await connectDB()).collection(SETTINGS_COLLECTION);
  if (!indexPromise) {
    indexPromise = collection.createIndex({ key: 1 }, { unique: true });
  }
  await indexPromise;
  return collection;
}

async function ensureSettingsDocument(collection) {
  const now = new Date();
  await collection.updateOne(
    { key: SETTINGS_KEY },
    {
      $setOnInsert: {
        ...DEFAULT_SETTINGS,
        createdAt: now,
        updatedAt: now,
      },
    },
    { upsert: true }
  );
}

async function getSettingsDocument(collection) {
  await ensureSettingsDocument(collection);
  return collection.findOne({ key: SETTINGS_KEY }, { projection: { _id: 0 } });
}

function isHttpUrl(value) {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function getStoredAssetPath(assetUrl, field) {
  const prefix = "/uploads/platform-settings/";
  if (typeof assetUrl !== "string" || !assetUrl.startsWith(prefix)) return null;

  const filename = assetUrl.slice(prefix.length);
  if (
    path.basename(filename) !== filename ||
    !filename.startsWith(`${field}-`) ||
    !/^[a-zA-Z0-9-]+\.(jpg|png|webp|gif|ico)$/.test(filename)
  ) {
    return null;
  }

  return path.join(settingsDirectory, filename);
}

async function removeStoredAsset(assetUrl, field) {
  const filePath = getStoredAssetPath(assetUrl, field);
  if (!filePath) return;

  try {
    await unlink(filePath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

export async function getGlobalSettings(_req, res) {
  try {
    const collection = await getSettingsCollection();
    const settings = await getSettingsDocument(collection);
    return res.status(200).json({
      success: true,
      data: { ...DEFAULT_SETTINGS, ...settings },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to fetch global settings",
      error: error.message,
    });
  }
}

export async function updateGlobalSettings(req, res) {
  try {
    const updates = {};
    for (const field of TEXT_FIELDS) {
      if (req.body?.[field] === undefined) continue;

      const value = req.body[field];
      if (typeof value !== "string" || value.length > 2048) {
        return res.status(400).json({ success: false, message: `Invalid ${field}.` });
      }

      const normalizedValue = value.trim();
      if (
        ["dynamicLink", "appLink"].includes(field) &&
        normalizedValue &&
        !isHttpUrl(normalizedValue)
      ) {
        return res.status(400).json({
          success: false,
          message: `${field} must be an HTTP or HTTPS URL.`,
        });
      }
      updates[field] = normalizedValue;
    }

    const collection = await getSettingsCollection();
    await ensureSettingsDocument(collection);
    const now = new Date();
    await collection.updateOne(
      { key: SETTINGS_KEY },
      { $set: { ...updates, updatedAt: now } }
    );
    const updated = await getSettingsDocument(collection);

    return res.status(200).json({
      success: true,
      message: "Global settings updated successfully",
      data: updated,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to update global settings",
      error: error.message,
    });
  }
}

export async function updateGlobalAsset(req, res) {
  let savedPath;
  try {
    const { field } = req.params;
    if (!ASSET_FIELDS.has(field)) {
      return res.status(400).json({ success: false, message: "Unknown settings asset." });
    }

    const contentType = req.headers["content-type"]?.split(";")[0];
    const extension = IMAGE_TYPES[contentType];
    if (!extension) {
      return res.status(415).json({ success: false, message: "Unsupported image type." });
    }
    if (!Buffer.isBuffer(req.body) || !req.body.length) {
      return res.status(400).json({ success: false, message: "Image file is required." });
    }
    if (req.body.length > MAX_IMAGE_BYTES) {
      return res.status(413).json({
        success: false,
        message: "Image must be 5 MB or smaller.",
      });
    }

    const filename = `${field}-${randomUUID()}${extension}`;
    await mkdir(settingsDirectory, { recursive: true });
    savedPath = path.join(settingsDirectory, filename);
    await writeFile(savedPath, req.body, { flag: "wx" });

    const assetUrl = `/uploads/platform-settings/${filename}`;
    const collection = await getSettingsCollection();
    await ensureSettingsDocument(collection);
    const now = new Date();
    await collection.updateOne(
      { key: SETTINGS_KEY },
      { $set: { [field]: assetUrl, updatedAt: now } }
    );

    return res.status(200).json({ success: true, url: assetUrl });
  } catch (error) {
    if (savedPath) {
      try {
        await unlink(savedPath);
      } catch (cleanupError) {
        if (cleanupError.code !== "ENOENT") {
          console.error("Failed to remove an incomplete settings asset:", cleanupError);
        }
      }
    }
    return res.status(500).json({
      success: false,
      message: "Failed to upload settings image",
      error: error.message,
    });
  }
}

export async function clearGlobalAsset(req, res) {
  try {
    const { field } = req.params;
    if (!ASSET_FIELDS.has(field)) {
      return res.status(400).json({ success: false, message: "Unknown settings asset." });
    }

    const collection = await getSettingsCollection();
    await ensureSettingsDocument(collection);
    const current = await collection.findOne(
      { key: SETTINGS_KEY },
      { projection: { [field]: 1 } }
    );
    await collection.updateOne(
      { key: SETTINGS_KEY },
      { $set: { [field]: "", updatedAt: new Date() } }
    );
    await removeStoredAsset(current?.[field], field);

    return res.status(200).json({ success: true, message: "Settings image removed." });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Failed to remove settings image",
      error: error.message,
    });
  }
}
