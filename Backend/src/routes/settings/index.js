import { randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { Router } from "express";
import { ObjectId } from "mongodb";
import { connectDB } from "../../config/db.js";
import { verifyToken, requirePermission, requireRole } from "../../middleware/authMiddleware.js";
import { DEFAULT_CURRENCIES, DEFAULT_LANGUAGES } from "../../utils/localeCatalog.js";
import { decryptSecret, encryptSecret } from "../../utils/secretEncryption.js";
import { TOPBAR_TRANSLATION_TEXTS } from "../../utils/topbarTranslationCatalog.js";
import {
  paymentGatewayEnvName,
  saveBackendEnvironment,
} from "../../utils/backendEnvironment.js";

const router = Router();
const settingsUploadDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../uploads/store-settings"
);
const IMAGE_TYPES = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
};
const IMAGE_CONTENT_TYPES = Object.keys(IMAGE_TYPES);
const SYSTEM_SECTIONS = new Set(["app", "drivers", "mail", "others"]);
const environmentCacheDriver = String(process.env.CACHE_DRIVER || "").toLowerCase();
const environmentDebug = String(process.env.APP_DEBUG || "").toLowerCase();
const DEFAULT_SYSTEM_ENVIRONMENT = {
  app: {
    APP_NAME: process.env.APP_NAME || "Smart SaaS",
    APP_DEBUG: ["true", "1"].includes(environmentDebug)
      ? "True (Developers Only)"
      : ["false", "0"].includes(environmentDebug) || process.env.NODE_ENV === "production"
      ? "False (Production)"
      : "True (Developers Only)",
    APP_URL: process.env.APP_URL || process.env.FRONTEND_URL || "http://localhost:3000",
  },
  drivers: {
    CACHE_DRIVER: {
      file: "File (Good Performance)",
      redis: "Redis",
      memcached: "Memcached",
      array: "Array",
      "file (good performance)": "File (Good Performance)",
    }[environmentCacheDriver] || "File (Good Performance)",
    QUEUE_CONNECTION: process.env.QUEUE_CONNECTION || "database",
    SESSION_DRIVER: process.env.SESSION_DRIVER || "file",
    SESSION_LIFETIME: process.env.SESSION_LIFETIME || "200",
  },
  mail: {
    QUEUE_MAIL: process.env.QUEUE_MAIL || "false",
    MAIL_DRIVER_TYPE: process.env.MAIL_DRIVER_TYPE || "SMTP",
    MAIL_DRIVER: process.env.MAIL_DRIVER || "smtp",
    MAIL_HOST: process.env.MAIL_HOST || "",
    MAIL_PORT: process.env.MAIL_PORT || "587",
    MAIL_USERNAME: process.env.MAIL_USERNAME || "",
    MAIL_ENCRYPTION: process.env.MAIL_ENCRYPTION || "tls",
    MAIL_FROM_ADDRESS: process.env.MAIL_FROM_ADDRESS || "",
    MAIL_FROM_NAME: process.env.MAIL_FROM_NAME || process.env.APP_NAME || "Smart SaaS",
  },
  others: {
    CACHE_LIFETIME: process.env.CACHE_LIFETIME || "3500",
    TIMEZONE: process.env.TIMEZONE || process.env.TZ || "Asia/Dhaka",
  },
};

router.use(verifyToken);

function getSystemEnvironmentResponse(environment = {}) {
  const { APP_KEY_ENCRYPTED, ...app } = environment.app || {};
  const { MAIL_PASSWORD_ENCRYPTED, ...mail } = environment.mail || {};
  return {
    app: {
      ...DEFAULT_SYSTEM_ENVIRONMENT.app,
      ...app,
      APP_KEY: "",
      APP_KEY_CONFIGURED: Boolean(APP_KEY_ENCRYPTED || process.env.APP_KEY),
    },
    drivers: {
      ...DEFAULT_SYSTEM_ENVIRONMENT.drivers,
      ...(environment.drivers || {}),
    },
    mail: {
      ...DEFAULT_SYSTEM_ENVIRONMENT.mail,
      ...mail,
      MAIL_PASSWORD: "",
      MAIL_PASSWORD_CONFIGURED: Boolean(MAIL_PASSWORD_ENCRYPTED || process.env.MAIL_PASSWORD),
    },
    others: {
      ...DEFAULT_SYSTEM_ENVIRONMENT.others,
      ...(environment.others || {}),
    },
  };
}

function validateSystemSection(section, values) {
  if (!values || typeof values !== "object" || Array.isArray(values)) {
    return "Settings values are required.";
  }
  const text = (key, maxLength, { required = false, pattern } = {}) => {
    const value = values[key];
    if (typeof value !== "string" || value.length > maxLength || (required && !value.trim())) {
      return null;
    }
    const normalized = value.trim();
    return pattern && normalized && !pattern.test(normalized) ? null : normalized;
  };

  if (section === "app") {
    const name = text("APP_NAME", 100, { required: true });
    const key = text("APP_KEY", 4096);
    const debug = text("APP_DEBUG", 50);
    const appUrl = text("APP_URL", 2048, { required: true });
    let parsedUrl;
    try {
      parsedUrl = new URL(appUrl);
    } catch {
      return "Enter a valid application URL.";
    }
    if (
      !name ||
      key === null ||
      !["True (Developers Only)", "False (Production)"].includes(debug) ||
      !["http:", "https:"].includes(parsedUrl.protocol)
    ) {
      return "Enter valid application settings.";
    }
    return { APP_NAME: name, APP_KEY: key, APP_DEBUG: debug, APP_URL: appUrl };
  }

  if (section === "drivers") {
    const cacheDriver = text("CACHE_DRIVER", 50);
    const queueConnection = text("QUEUE_CONNECTION", 50, {
      required: true,
      pattern: /^[a-z][a-z0-9_-]*$/i,
    });
    const sessionDriver = text("SESSION_DRIVER", 50, {
      required: true,
      pattern: /^[a-z][a-z0-9_-]*$/i,
    });
    const sessionLifetime = text("SESSION_LIFETIME", 10, {
      required: true,
      pattern: /^\d+$/,
    });
    if (
      !["File (Good Performance)", "Redis", "Memcached", "Array"].includes(cacheDriver) ||
      !queueConnection ||
      !sessionDriver ||
      !sessionLifetime ||
      Number(sessionLifetime) < 1 ||
      Number(sessionLifetime) > 525600
    ) {
      return "Enter valid driver settings.";
    }
    return {
      CACHE_DRIVER: cacheDriver,
      QUEUE_CONNECTION: queueConnection,
      SESSION_DRIVER: sessionDriver,
      SESSION_LIFETIME: sessionLifetime,
    };
  }

  if (section === "mail") {
    const queueMail = text("QUEUE_MAIL", 5);
    const driverType = text("MAIL_DRIVER_TYPE", 20);
    const driver = text("MAIL_DRIVER", 50, {
      required: true,
      pattern: /^[a-z][a-z0-9_-]*$/i,
    });
    const host = text("MAIL_HOST", 253);
    const port = text("MAIL_PORT", 5);
    const username = text("MAIL_USERNAME", 254);
    const password = text("MAIL_PASSWORD", 2048);
    const encryption = text("MAIL_ENCRYPTION", 20);
    const fromAddress = text("MAIL_FROM_ADDRESS", 254);
    const fromName = text("MAIL_FROM_NAME", 100, { required: true });
    const usesSmtp = driverType === "SMTP";
    if (
      !["true", "false"].includes(queueMail) ||
      !["MAIL DRIVER", "SMTP", "SENDMAIL"].includes(driverType) ||
      !driver ||
      (usesSmtp && (!host || /\s/.test(host))) ||
      !port ||
      !/^\d+$/.test(port) ||
      Number(port) < 1 ||
      Number(port) > 65535 ||
      (username && /\s/.test(username)) ||
      password === null ||
      encryption === null ||
      !["", "ssl", "tls", "starttls"].includes(encryption.toLowerCase()) ||
      !fromAddress ||
      (fromAddress && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fromAddress)) ||
      !fromName
    ) {
      return "Enter valid mail configuration settings.";
    }
    return {
      QUEUE_MAIL: queueMail,
      MAIL_DRIVER_TYPE: driverType,
      MAIL_DRIVER: driver,
      MAIL_HOST: host,
      MAIL_PORT: port,
      MAIL_USERNAME: username,
      MAIL_PASSWORD: password,
      MAIL_ENCRYPTION: encryption.toLowerCase(),
      MAIL_FROM_ADDRESS: fromAddress,
      MAIL_FROM_NAME: fromName,
    };
  }

  if (section === "others") {
    const cacheLifetime = text("CACHE_LIFETIME", 10, {
      required: true,
      pattern: /^\d+$/,
    });
    const timezone = text("TIMEZONE", 100, { required: true });
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    } catch {
      return "Choose a valid timezone.";
    }
    if (
      !cacheLifetime ||
      !timezone ||
      Number(cacheLifetime) < 1 ||
      Number(cacheLifetime) > 31536000
    ) {
      return "Enter a valid cache lifetime.";
    }
    return { CACHE_LIFETIME: cacheLifetime, TIMEZONE: timezone };
  }

  return "Unknown system settings section.";
}

async function ensureLocaleSettings(db) {
  const collection = db.collection("settings");
  await collection.updateOne(
    { isGlobal: true },
    { $setOnInsert: { isGlobal: true, currencies: DEFAULT_CURRENCIES, languages: DEFAULT_LANGUAGES } },
    { upsert: true }
  );
  await collection.updateOne(
    { isGlobal: true, currencies: { $exists: false } },
    { $set: { currencies: DEFAULT_CURRENCIES } }
  );
  await collection.updateOne(
    { isGlobal: true, languages: { $exists: false } },
    { $set: { languages: DEFAULT_LANGUAGES } }
  );
  let settings = await collection.findOne(
    { isGlobal: true },
    { projection: { currencies: 1, languages: 1 } }
  );
  const missingCatalogs = {};
  if (!Array.isArray(settings?.currencies) || settings.currencies.length === 0) {
    missingCatalogs.currencies = DEFAULT_CURRENCIES;
  }
  if (!Array.isArray(settings?.languages) || settings.languages.length === 0) {
    missingCatalogs.languages = DEFAULT_LANGUAGES;
  }
  if (Object.keys(missingCatalogs).length) {
    await collection.updateOne({ isGlobal: true }, { $set: missingCatalogs });
    settings = { ...settings, ...missingCatalogs };
  }
  return settings;
}

class MyMemoryTranslationError extends Error {
  constructor(message) {
    super(message);
    this.name = "MyMemoryTranslationError";
  }
}

async function translateWithMyMemory(sourceText, targetLocale) {
  const url = new URL("https://api.mymemory.translated.net/get");
  url.searchParams.set("q", sourceText);
  url.searchParams.set("langpair", `en|${targetLocale}`);
  const apiKey = process.env.MYMEMORY_API_KEY?.trim();
  if (apiKey) url.searchParams.set("key", apiKey);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(url, { signal: controller.signal });
    const result = await response.json();
    const translatedText = result?.responseData?.translatedText;
    if (!response.ok || result?.responseStatus !== 200 || typeof translatedText !== "string" || !translatedText.trim()) {
      throw new MyMemoryTranslationError("MyMemory did not return a translation.");
    }
    return translatedText;
  } catch (error) {
    if (error instanceof MyMemoryTranslationError) throw error;
    throw new MyMemoryTranslationError("MyMemory request failed.");
  } finally {
    clearTimeout(timeout);
  }
}

router.post("/translations/topbar", async (req, res) => {
  try {
    const targetLocale = String(req.body?.locale || "").trim();
    if (!/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(targetLocale)) {
      return res.status(400).json({ error: "Choose a valid language." });
    }
    const db = await connectDB();
    const settings = await ensureLocaleSettings(db);
    if (!(settings.languages || []).some((language) => language.locale === targetLocale && language.isActive)) {
      return res.status(400).json({ error: "Choose an active language." });
    }
    if (targetLocale.split("-")[0] === "en") {
      return res.json({
        translations: Object.fromEntries(TOPBAR_TRANSLATION_TEXTS.map((text) => [text, text])),
      });
    }

    const cacheCollection = db.collection("translation_cache");
    const cached = await cacheCollection.findOne(
      { locale: targetLocale },
      { projection: { entries: 1 } }
    );
    const translations = Object.fromEntries(
      (cached?.entries || []).map(({ source, translated }) => [source, translated])
    );
    const missingTexts = TOPBAR_TRANSLATION_TEXTS.filter((text) => !translations[text]);
    let nextIndex = 0;
    const worker = async () => {
      while (nextIndex < missingTexts.length) {
        const index = nextIndex++;
        const source = missingTexts[index];
        translations[source] = await translateWithMyMemory(source, targetLocale);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(4, missingTexts.length) }, () => worker())
    );

    if (missingTexts.length) {
      const entries = TOPBAR_TRANSLATION_TEXTS.map((source) => ({
        source,
        translated: translations[source],
      }));
      await cacheCollection.updateOne(
        { locale: targetLocale },
        { $set: { entries, updatedAt: new Date() } },
        { upsert: true }
      );
    }

    return res.json({ translations });
  } catch (error) {
    console.error("MyMemory topbar translation failed:", error.name || "TranslationError");
    const isUpstreamFailure = error instanceof MyMemoryTranslationError;
    return res
      .status(isUpstreamFailure ? 502 : 500)
      .json({
        error: isUpstreamFailure
          ? "Could not translate topbar text. Please try again later."
          : "Could not load topbar translations.",
      });
  }
});

function localeSettingsResponse(settings, user) {
  const currencies = Array.isArray(settings?.currencies) ? settings.currencies : DEFAULT_CURRENCIES;
  const languages = Array.isArray(settings?.languages) ? settings.languages : DEFAULT_LANGUAGES;
  const activeCurrencies = currencies.filter((item) => item.status === "Active");
  const activeLanguages = languages.filter((item) => item.isActive);
  const defaultCurrency = activeCurrencies.find((item) => item.isDefault) || activeCurrencies[0];
  const defaultLanguage = activeLanguages.find((item) => item.isDefault) || activeLanguages[0];
  const preferences = user?.preferences || {};

  return {
    currencies: activeCurrencies,
    languages: activeLanguages,
    defaultCurrency,
    defaultLanguage,
    preferences: {
      currencyCode: activeCurrencies.some((item) => item.code === preferences.currencyCode)
        ? preferences.currencyCode
        : defaultCurrency?.code,
      languageLocale: activeLanguages.some((item) => item.locale === preferences.languageLocale)
        ? preferences.languageLocale
        : defaultLanguage?.locale,
    },
  };
}

router.get("/locale", async (req, res) => {
  try {
    const db = await connectDB();
    const settings = await ensureLocaleSettings(db);
    const user = await db.collection("platform_users").findOne(
      { _id: new ObjectId(req.user.id) },
      { projection: { preferences: 1 } }
    );
    return res.json(localeSettingsResponse(settings, user));
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.put("/locale", async (req, res) => {
  try {
    const db = await connectDB();
    const settings = await ensureLocaleSettings(db);
    const user = await db.collection("platform_users").findOne(
      { _id: new ObjectId(req.user.id) },
      { projection: { preferences: 1 } }
    );
    if (!user) return res.status(404).json({ error: "User not found." });

    const current = localeSettingsResponse(settings, user).preferences;
    const currencyCode = req.body?.currencyCode ?? current.currencyCode;
    const languageLocale = req.body?.languageLocale ?? current.languageLocale;
    const available = localeSettingsResponse(settings, user);
    if (!available.currencies.some((item) => item.code === currencyCode)) {
      return res.status(400).json({ error: "Choose an active currency." });
    }
    if (!available.languages.some((item) => item.locale === languageLocale)) {
      return res.status(400).json({ error: "Choose an active language." });
    }

    await db.collection("platform_users").updateOne(
      { _id: user._id },
      { $set: { "preferences.currencyCode": currencyCode, "preferences.languageLocale": languageLocale } }
    );
    return res.json({ preferences: { currencyCode, languageLocale } });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.get("/currencies", requireRole("super_admin"), async (_req, res) => {
  try {
    const db = await connectDB();
    const settings = await ensureLocaleSettings(db);
    return res.json({
      currencies: (settings.currencies || DEFAULT_CURRENCIES).map((item) => ({
        ...item,
        id: item.code,
      })),
    });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.post("/currencies", requireRole("super_admin"), async (req, res) => {
  try {
    const { name, countryName, code, symbol, rate, position, status } = req.body || {};
    const normalizedCode = String(code || "").trim().toUpperCase();
    const validPositions = ["left", "right", "left_with_space", "right_with_space"];
    if (
      !String(name || "").trim() ||
      !String(countryName || "").trim() ||
      !/^[A-Z]{3}$/.test(normalizedCode) ||
      !String(symbol || "").trim() ||
      !Number.isFinite(Number(rate)) ||
      Number(rate) <= 0 ||
      !validPositions.includes(position) ||
      !["Active", "Inactive"].includes(status)
    ) {
      return res.status(400).json({ error: "Enter valid currency details." });
    }
    const db = await connectDB();
    const settings = await ensureLocaleSettings(db);
    const currencies = settings.currencies || [];
    if (currencies.some((item) => item.code === normalizedCode)) {
      return res.status(409).json({ error: "That currency code already exists." });
    }
    const currency = {
      name: String(name).trim(),
      countryName: String(countryName).trim(),
      code: normalizedCode,
      symbol: String(symbol).trim(),
      rate: Number(rate),
      position,
      status,
      isDefault: currencies.length === 0 && status === "Active",
    };
    currencies.push(currency);
    await db.collection("settings").updateOne(
      { isGlobal: true },
      { $set: { currencies, updatedAt: new Date() } }
    );
    return res.status(201).json({ currency });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.put("/currencies/:code", requireRole("super_admin"), async (req, res) => {
  try {
    const db = await connectDB();
    const settings = await ensureLocaleSettings(db);
    const currencies = settings.currencies || [];
    const code = String(req.params.code || "").toUpperCase();
    const index = currencies.findIndex((item) => item.code === code);
    if (index < 0) return res.status(404).json({ error: "Currency not found." });

    const current = currencies[index];
    const updated = { ...current };
    for (const key of ["name", "countryName", "symbol"]) {
      if (req.body?.[key] !== undefined) {
        if (typeof req.body[key] !== "string" || !req.body[key].trim()) {
          return res.status(400).json({ error: `Enter a valid ${key}.` });
        }
        updated[key] = req.body[key].trim();
      }
    }
    if (req.body?.rate !== undefined) {
      if (!Number.isFinite(Number(req.body.rate)) || Number(req.body.rate) <= 0) {
        return res.status(400).json({ error: "Enter a valid currency rate." });
      }
      updated.rate = Number(req.body.rate);
    }
    if (req.body?.position !== undefined) {
      if (!["left", "right", "left_with_space", "right_with_space"].includes(req.body.position)) {
        return res.status(400).json({ error: "Choose a valid symbol position." });
      }
      updated.position = req.body.position;
    }
    if (req.body?.status !== undefined) {
      if (!["Active", "Inactive"].includes(req.body.status)) {
        return res.status(400).json({ error: "Choose a valid currency status." });
      }
      if (req.body.status === "Inactive" && current.isDefault) {
        return res.status(400).json({ error: "Set another default currency before deactivating this one." });
      }
      updated.status = req.body.status;
    }
    if (req.body?.isDefault === true) {
      if (updated.status !== "Active") {
        return res.status(400).json({ error: "An inactive currency cannot be the default." });
      }
      currencies.forEach((item) => { item.isDefault = false; });
      updated.isDefault = true;
    }
    currencies[index] = updated;
    await db.collection("settings").updateOne(
      { isGlobal: true },
      { $set: { currencies, updatedAt: new Date() } }
    );
    return res.json({ currency: updated });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.delete("/currencies/:code", requireRole("super_admin"), async (req, res) => {
  try {
    const db = await connectDB();
    const settings = await ensureLocaleSettings(db);
    const currencies = settings.currencies || [];
    const currency = currencies.find((item) => item.code === String(req.params.code || "").toUpperCase());
    if (!currency) return res.status(404).json({ error: "Currency not found." });
    if (currency.isDefault) {
      return res.status(400).json({ error: "Set another default currency before deleting this one." });
    }
    await db.collection("settings").updateOne(
      { isGlobal: true },
      { $set: { currencies: currencies.filter((item) => item.code !== currency.code), updatedAt: new Date() } }
    );
    return res.json({ message: "Currency deleted." });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.get("/languages", requireRole("super_admin"), async (_req, res) => {
  try {
    const db = await connectDB();
    const settings = await ensureLocaleSettings(db);
    return res.json({
      languages: (settings.languages || DEFAULT_LANGUAGES).map((item) => ({
        ...item,
        id: item.locale,
      })),
    });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.put("/languages/:locale", requireRole("super_admin"), async (req, res) => {
  try {
    const db = await connectDB();
    const settings = await ensureLocaleSettings(db);
    const languages = settings.languages || [];
    const locale = String(req.params.locale || "");
    const index = languages.findIndex((item) => item.locale === locale);
    if (index < 0) return res.status(404).json({ error: "Language not found." });
    const language = { ...languages[index] };
    if (req.body?.isActive !== undefined) {
      if (typeof req.body.isActive !== "boolean") {
        return res.status(400).json({ error: "Language active status must be true or false." });
      }
      if (!req.body.isActive && language.isDefault) {
        return res.status(400).json({ error: "Set another default language before deactivating this one." });
      }
      language.isActive = req.body.isActive;
    }
    if (req.body?.isDefault === true) {
      if (!language.isActive) {
        return res.status(400).json({ error: "An inactive language cannot be the default." });
      }
      languages.forEach((item) => { item.isDefault = false; });
      language.isDefault = true;
    }
    languages[index] = language;
    await db.collection("settings").updateOne(
      { isGlobal: true },
      { $set: { languages, updatedAt: new Date() } }
    );
    return res.json({ language });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.delete("/languages/:locale", requireRole("super_admin"), async (req, res) => {
  try {
    const db = await connectDB();
    const settings = await ensureLocaleSettings(db);
    const languages = settings.languages || [];
    const language = languages.find((item) => item.locale === req.params.locale);
    if (!language) return res.status(404).json({ error: "Language not found." });
    if (language.isDefault) {
      return res.status(400).json({ error: "Set another default language before deleting this one." });
    }
    await db.collection("settings").updateOne(
      { isGlobal: true },
      { $set: { languages: languages.filter((item) => item.locale !== language.locale), updatedAt: new Date() } }
    );
    return res.json({ message: "Language deleted." });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.get("/gateways/available", async (_req, res) => {
  try {
    const db = await connectDB();
    const settings = await db.collection("settings").findOne(
      { isGlobal: true },
      { projection: { paymentGateways: 1 } }
    );
    const gateways = Object.entries(settings?.paymentGateways || {})
      .filter(([, gateway]) => gateway.status === "Active")
      .filter(([id]) => ["sslcommerz", "manual"].includes(id))
      .map(([id, gateway]) => ({
        id,
        name: gateway.name,
        charge: gateway.charge,
        currency: gateway.currency,
        mode: gateway.mode,
        isManual: gateway.isManual,
        acceptImage: gateway.acceptImage,
        customFields: gateway.customFields || [],
        instructions: gateway.instructions || "",
        credentialsConfigured: Object.keys(gateway.credentialsEncrypted || {}).length > 0,
      }));
    return res.json({ gateways });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.get("/gateways", requireRole("super_admin"), async (_req, res) => {
  try {
    const db = await connectDB();
    const settings = await db.collection("settings").findOne(
      { isGlobal: true },
      { projection: { paymentGateways: 1 } }
    );
    const gateways = Object.fromEntries(
      Object.entries(settings?.paymentGateways || {}).map(([id, gateway]) => {
        const { credentialsEncrypted = {}, ...publicGateway } = gateway;
        const credentialKeys = new Set([
          ...Object.keys(credentialsEncrypted),
          ...(id === "sslcommerz" ? ["STORE_ID", "STORE_PASSWORD"] : []),
        ]);
        const credentials = Object.fromEntries(
          [...credentialKeys].map((key) => [key, ""])
        );
        return [
          id,
          {
            ...publicGateway,
            credentials,
            credentialsConfigured: Object.keys(credentials).reduce(
              (configured, key) => ({
                ...configured,
                [key]: Boolean(
                  credentialsEncrypted[key] ||
                  process.env[paymentGatewayEnvName(id, key)]
                ),
              }),
              {}
            ),
          },
        ];
      })
    );
    return res.json({ gateways });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.put("/gateways/:id", requireRole("super_admin"), async (req, res) => {
  try {
    const id = String(req.params.id || "").toLowerCase();
    if (!/^[a-z0-9-]{2,40}$/.test(id)) {
      return res.status(400).json({ error: "Invalid payment gateway ID." });
    }
    const body = req.body || {};
    const status = body.status === "Active" ? "Active" : "Inactive";
    const isManual = body.isManual === "Yes" ? "Yes" : "No";
    const credentialsInput = body.credentials || {};
    if (
      !body.name ||
      typeof body.name !== "string" ||
      body.name.trim().length > 100 ||
      !Number.isFinite(Number(body.charge || 0)) ||
      Number(body.charge || 0) < 0 ||
      Number(body.charge || 0) > 100
    ) {
      return res.status(400).json({ error: "Enter a valid gateway name and charge percentage." });
    }
    const db = await connectDB();
    const currentSettings = await db.collection("settings").findOne(
      { isGlobal: true },
      { projection: { paymentGateways: 1 } }
    );
    const currentGateway = currentSettings?.paymentGateways?.[id] || {};
    const credentialsEncrypted = { ...(currentGateway.credentialsEncrypted || {}) };
    for (const [key, value] of Object.entries(credentialsInput)) {
      if (!/^[A-Za-z0-9_]{1,100}$/.test(key) || typeof value !== "string" || value.length > 4096) {
        return res.status(400).json({ error: `Invalid ${key} credential.` });
      }
      if (value.trim()) credentialsEncrypted[key] = encryptSecret(value.trim());
      else if (!credentialsEncrypted[key]) {
        const environmentValue = process.env[paymentGatewayEnvName(id, key)];
        if (environmentValue) credentialsEncrypted[key] = encryptSecret(environmentValue);
      }
    }

    const gateway = {
      name: body.name.trim(),
      charge: String(Number(body.charge || 0)),
      currency: String(body.currency || "Bangladesh Taka").slice(0, 60),
      mode: body.mode === "Live" ? "Live" : "Sandbox",
      status,
      isManual,
      acceptImage: body.acceptImage === "No" ? "No" : "Yes",
      customFields: Array.isArray(body.customFields)
        ? body.customFields
            .slice(0, 10)
            .map((field, index) => ({
              id: Number.isInteger(Number(field.id)) ? Number(field.id) : index + 1,
              label: String(field.label || "").trim().slice(0, 80),
              requirement: field.requirement === "Optional" ? "Optional" : "Required",
            }))
            .filter((field) => field.label)
        : [],
      instructions: String(body.instructions || "").slice(0, 5000),
      credentialsEncrypted,
      updatedAt: new Date(),
    };

    if (
      id === "sslcommerz" &&
      status === "Active" &&
      (!credentialsEncrypted.STORE_ID || !credentialsEncrypted.STORE_PASSWORD)
    ) {
      return res.status(400).json({
        error: "Store ID and Store Password are required before enabling SSLCommerz.",
      });
    }

    await db.collection("settings").updateOne(
      { isGlobal: true },
      { $set: { isGlobal: true, [`paymentGateways.${id}`]: gateway, updatedAt: new Date() } },
      { upsert: true }
    );
    if (Object.keys(credentialsEncrypted).length) {
      await saveBackendEnvironment(
        Object.fromEntries(
          Object.entries(credentialsEncrypted).map(([key, encryptedValue]) => [
            paymentGatewayEnvName(id, key),
            decryptSecret(encryptedValue),
          ])
        )
      );
    }
    const { credentialsEncrypted: _credentialsEncrypted, ...publicGateway } = gateway;
    return res.json({
      message: "Payment gateway settings saved.",
      gateway: {
        ...publicGateway,
        credentials: Object.fromEntries(
          Object.keys(credentialsEncrypted).map((key) => [key, ""])
        ),
        credentialsConfigured: Object.fromEntries(
          Object.keys(credentialsEncrypted).map((key) => [key, true])
        ),
      },
    });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.post(
  "/assets/:field",
  requirePermission("settings", "update"),
  express.raw({
    type: (req) => IMAGE_CONTENT_TYPES.includes(req.headers["content-type"]?.split(";")[0]),
    limit: "5mb",
  }),
  async (req, res) => {
    let savedPath;
    try {
      if (req.params.field !== "invoiceLogo") {
        return res.status(400).json({ error: "Unknown settings asset." });
      }
      const storeId = req.user.storeId;
      if (!ObjectId.isValid(storeId)) {
        return res.status(400).json({ error: "Valid store ID required" });
      }
      const contentType = req.headers["content-type"]?.split(";")[0];
      const extension = IMAGE_TYPES[contentType];
      if (!extension) {
        return res.status(415).json({ error: "Unsupported image type." });
      }
      if (!Buffer.isBuffer(req.body) || !req.body.length) {
        return res.status(400).json({ error: "Image file is required." });
      }
      if (req.body.length > 5 * 1024 * 1024) {
        return res.status(413).json({ error: "Image must be 5 MB or smaller." });
      }

      const filename = `invoiceLogo-${randomUUID()}${extension}`;
      await mkdir(settingsUploadDirectory, { recursive: true });
      savedPath = path.join(settingsUploadDirectory, filename);
      await writeFile(savedPath, req.body, { flag: "wx" });

      const url = `/uploads/store-settings/${filename}`;
      const db = await connectDB();
      await db.collection("settings").updateOne(
        { storeId: new ObjectId(storeId) },
        { $set: { invoiceLogo: url, updatedAt: new Date() } },
        { upsert: true }
      );
      return res.json({ url });
    } catch (err) {
      if (savedPath) {
        try {
          await unlink(savedPath);
        } catch (cleanupError) {
          if (cleanupError.code !== "ENOENT") {
            console.error("Failed to remove an incomplete business logo:", cleanupError);
          }
        }
      }
      return res.status(500).json({ error: err.message });
    }
  }
);

// Get store settings (requires settings.view permission)
router.get("/", requirePermission("settings", "view"), async (req, res) => {
  try {
    const db = await connectDB();
    
    const storeId = req.user.storeId || req.query.storeId;
    
    if (!storeId && req.user.role !== "super_admin") {
      return res.status(400).json({ error: "Store ID required" });
    }

    const filter = storeId ? { storeId: new ObjectId(storeId) } : { isGlobal: true };
    const settings = await db.collection("settings").findOne(filter);
    
    res.json({ settings: settings || {} });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/storage", requireRole("super_admin"), async (_req, res) => {
  try {
    const db = await connectDB();
    const settings = await db.collection("settings").findOne(
      { isGlobal: true },
      { projection: { backupStorage: 1 } }
    );
    const storage = settings?.backupStorage || {};
    const aws = storage.aws || {};
    const wasabi = storage.wasabi || {};
    res.json({
      storage: {
        STORAGE_METHOD:
          storage.method || process.env.BACKUP_STORAGE_METHOD || "public (uploads folder)",
        AWS_ACCESS_KEY_ID: "",
        AWS_SECRET_ACCESS_KEY: "",
        AWS_DEFAULT_REGION: aws.region || process.env.AWS_DEFAULT_REGION || "",
        AWS_BUCKET: aws.bucket || process.env.AWS_BUCKET || "",
        AWS_ACCESS_KEY_ID_CONFIGURED: Boolean(
          aws.accessKeyIdEncrypted || process.env.AWS_ACCESS_KEY_ID
        ),
        AWS_SECRET_ACCESS_KEY_CONFIGURED: Boolean(
          aws.secretAccessKeyEncrypted || process.env.AWS_SECRET_ACCESS_KEY
        ),
        WAS_ACCESS_KEY_ID: "",
        WAS_SECRET_ACCESS_KEY: "",
        WAS_DEFAULT_REGION: wasabi.region || process.env.WASABI_DEFAULT_REGION || "",
        WAS_BUCKET: wasabi.bucket || process.env.WASABI_BUCKET || "",
        WAS_ENDPOINT: wasabi.endpoint || process.env.WASABI_ENDPOINT || "",
        WAS_ACCESS_KEY_ID_CONFIGURED: Boolean(
          wasabi.accessKeyIdEncrypted || process.env.WASABI_ACCESS_KEY_ID
        ),
        WAS_SECRET_ACCESS_KEY_CONFIGURED: Boolean(
          wasabi.secretAccessKeyEncrypted || process.env.WASABI_SECRET_ACCESS_KEY
        ),
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/system", requireRole("super_admin"), async (_req, res) => {
  try {
    const db = await connectDB();
    const settings = await db.collection("settings").findOne(
      { isGlobal: true },
      { projection: { systemEnvironment: 1 } }
    );
    return res.json({
      system: getSystemEnvironmentResponse(settings?.systemEnvironment),
    });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.put("/system", requireRole("super_admin"), async (req, res) => {
  try {
    const section = String(req.body?.section || "");
    if (!SYSTEM_SECTIONS.has(section)) {
      return res.status(400).json({ error: "Choose a valid system settings section." });
    }

    const values = validateSystemSection(section, req.body?.values);
    if (typeof values === "string") {
      return res.status(400).json({ error: values });
    }

    const db = await connectDB();
    const currentSettings = await db.collection("settings").findOne(
      { isGlobal: true },
      { projection: { systemEnvironment: 1 } }
    );
    const currentEnvironment = currentSettings?.systemEnvironment || {};
    const currentSection = currentEnvironment[section] || {};
    let updatedSection;
    let environmentUpdates = {};

    if (section === "app") {
      const { APP_KEY, ...appSettings } = values;
      const appKey = APP_KEY ||
        (currentSection.APP_KEY_ENCRYPTED
          ? decryptSecret(currentSection.APP_KEY_ENCRYPTED)
          : "");
      updatedSection = {
        ...appSettings,
        APP_KEY_ENCRYPTED: APP_KEY
          ? encryptSecret(APP_KEY)
          : currentSection.APP_KEY_ENCRYPTED || "",
      };
      environmentUpdates = {
        ...appSettings,
        APP_DEBUG:
          appSettings.APP_DEBUG === "True (Developers Only)" ? "true" : "false",
        FRONTEND_URL: appSettings.APP_URL,
      };
      if (appKey) environmentUpdates.APP_KEY = appKey;
    } else if (section === "mail") {
      const { MAIL_PASSWORD, ...mailSettings } = values;
      const mailPassword = MAIL_PASSWORD ||
        (currentSection.MAIL_PASSWORD_ENCRYPTED
          ? decryptSecret(currentSection.MAIL_PASSWORD_ENCRYPTED)
          : "");
      updatedSection = {
        ...mailSettings,
        MAIL_PASSWORD_ENCRYPTED: MAIL_PASSWORD
          ? encryptSecret(MAIL_PASSWORD)
          : currentSection.MAIL_PASSWORD_ENCRYPTED || "",
      };
      environmentUpdates = { ...mailSettings };
      if (mailPassword) environmentUpdates.MAIL_PASSWORD = mailPassword;
    } else if (section === "drivers") {
      updatedSection = values;
      environmentUpdates = {
        ...values,
        CACHE_DRIVER: values.CACHE_DRIVER === "File (Good Performance)"
          ? "file"
          : values.CACHE_DRIVER.toLowerCase(),
      };
    } else if (section === "others") {
      updatedSection = values;
      environmentUpdates = { ...values, TZ: values.TIMEZONE };
    } else {
      updatedSection = values;
    }

    const systemEnvironment = { ...currentEnvironment, [section]: updatedSection };
    await db.collection("settings").updateOne(
      { isGlobal: true },
      {
        $set: {
          isGlobal: true,
          [`systemEnvironment.${section}`]: updatedSection,
          updatedAt: new Date(),
        },
      },
      { upsert: true }
    );
    await saveBackendEnvironment(environmentUpdates);
    return res.json({
      message: "System settings saved.",
      system: getSystemEnvironmentResponse(systemEnvironment),
    });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.put("/storage", requireRole("super_admin"), async (req, res) => {
  try {
    const method = String(req.body?.STORAGE_METHOD || "").trim();
    if (!["public (uploads folder)", "s3", "wasabi"].includes(method)) {
      return res.status(400).json({ error: "Select a supported backup storage method." });
    }

    const db = await connectDB();
    const currentSettings = await db.collection("settings").findOne({ isGlobal: true });
    const current = currentSettings?.backupStorage || {};
    const currentAws = current.aws || {};
    const currentWasabi = current.wasabi || {};
    const awsAccessKey = String(req.body?.AWS_ACCESS_KEY_ID || "").trim();
    const awsSecretKey = String(req.body?.AWS_SECRET_ACCESS_KEY || "").trim();
    const wasabiAccessKey = String(req.body?.WAS_ACCESS_KEY_ID || "").trim();
    const wasabiSecretKey = String(req.body?.WAS_SECRET_ACCESS_KEY || "").trim();

    const backupStorage = {
      method,
      aws: {
        accessKeyIdEncrypted: awsAccessKey
          ? encryptSecret(awsAccessKey)
          : currentAws.accessKeyIdEncrypted ||
            (process.env.AWS_ACCESS_KEY_ID
              ? encryptSecret(process.env.AWS_ACCESS_KEY_ID)
              : ""),
        secretAccessKeyEncrypted: awsSecretKey
          ? encryptSecret(awsSecretKey)
          : currentAws.secretAccessKeyEncrypted ||
            (process.env.AWS_SECRET_ACCESS_KEY
              ? encryptSecret(process.env.AWS_SECRET_ACCESS_KEY)
              : ""),
        region: String(req.body?.AWS_DEFAULT_REGION || "").trim(),
        bucket: String(req.body?.AWS_BUCKET || "").trim(),
      },
      wasabi: {
        accessKeyIdEncrypted: wasabiAccessKey
          ? encryptSecret(wasabiAccessKey)
          : currentWasabi.accessKeyIdEncrypted ||
            (process.env.WASABI_ACCESS_KEY_ID
              ? encryptSecret(process.env.WASABI_ACCESS_KEY_ID)
              : ""),
        secretAccessKeyEncrypted: wasabiSecretKey
          ? encryptSecret(wasabiSecretKey)
          : currentWasabi.secretAccessKeyEncrypted ||
            (process.env.WASABI_SECRET_ACCESS_KEY
              ? encryptSecret(process.env.WASABI_SECRET_ACCESS_KEY)
              : ""),
        region: String(req.body?.WAS_DEFAULT_REGION || "").trim(),
        bucket: String(req.body?.WAS_BUCKET || "").trim(),
        endpoint: String(req.body?.WAS_ENDPOINT || "").trim(),
      },
    };

    if (
      method === "s3" &&
      (!backupStorage.aws.accessKeyIdEncrypted ||
        !backupStorage.aws.secretAccessKeyEncrypted ||
        !backupStorage.aws.region ||
        !backupStorage.aws.bucket)
    ) {
      return res.status(400).json({
        error: "AWS access key, secret key, region, and bucket are required.",
      });
    }

    if (
      method === "wasabi" &&
      (!backupStorage.wasabi.accessKeyIdEncrypted ||
        !backupStorage.wasabi.secretAccessKeyEncrypted ||
        !backupStorage.wasabi.region ||
        !backupStorage.wasabi.bucket ||
        !backupStorage.wasabi.endpoint)
    ) {
      return res.status(400).json({
        error: "Wasabi access keys, region, bucket, and endpoint are required.",
      });
    }

    if (method === "wasabi") {
      let endpoint;
      try {
        endpoint = new URL(backupStorage.wasabi.endpoint);
      } catch {
        return res.status(400).json({ error: "Enter a valid Wasabi endpoint URL." });
      }
      if (!["http:", "https:"].includes(endpoint.protocol)) {
        return res.status(400).json({ error: "Wasabi endpoint must use HTTP or HTTPS." });
      }
    }

    await db.collection("settings").updateOne(
      { isGlobal: true },
      {
        $set: {
          isGlobal: true,
          backupStorage,
          updatedAt: new Date(),
        },
      },
      { upsert: true }
    );
    const storageEnvironment = {
      BACKUP_STORAGE_METHOD: method,
      AWS_DEFAULT_REGION: backupStorage.aws.region,
      AWS_BUCKET: backupStorage.aws.bucket,
      WASABI_DEFAULT_REGION: backupStorage.wasabi.region,
      WASABI_BUCKET: backupStorage.wasabi.bucket,
      WASABI_ENDPOINT: backupStorage.wasabi.endpoint,
    };
    if (backupStorage.aws.accessKeyIdEncrypted) {
      storageEnvironment.AWS_ACCESS_KEY_ID = decryptSecret(
        backupStorage.aws.accessKeyIdEncrypted
      );
    }
    if (backupStorage.aws.secretAccessKeyEncrypted) {
      storageEnvironment.AWS_SECRET_ACCESS_KEY = decryptSecret(
        backupStorage.aws.secretAccessKeyEncrypted
      );
    }
    if (backupStorage.wasabi.accessKeyIdEncrypted) {
      storageEnvironment.WASABI_ACCESS_KEY_ID = decryptSecret(
        backupStorage.wasabi.accessKeyIdEncrypted
      );
    }
    if (backupStorage.wasabi.secretAccessKeyEncrypted) {
      storageEnvironment.WASABI_SECRET_ACCESS_KEY = decryptSecret(
        backupStorage.wasabi.secretAccessKeyEncrypted
      );
    }
    await saveBackendEnvironment(storageEnvironment);
    res.json({ message: "Backup storage settings saved." });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update store settings (requires settings.update permission)
router.put("/", requirePermission("settings", "update"), async (req, res) => {
  try {
    const db = await connectDB();
    
    const storeId = req.user.storeId || req.body.storeId;
    
    if (!storeId && req.user.role !== "super_admin") {
      return res.status(400).json({ error: "Store ID required" });
    }

    const updateData = {
      ...req.body,
      updatedAt: new Date(),
    };
    
    delete updateData._id;
    delete updateData.createdAt;
    
    const filter = storeId ? { storeId: new ObjectId(storeId) } : { isGlobal: true };
    
    const result = await db.collection("settings").findOneAndUpdate(
      filter,
      { $set: updateData },
      { upsert: true, returnDocument: "after" }
    );

    res.json({ settings: result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get tax settings (requires settings.view permission)
router.get("/tax", requirePermission("settings", "view"), async (req, res) => {
  try {
    const db = await connectDB();
    
    const storeId = req.user.storeId || req.query.storeId;
    
    if (!storeId && req.user.role !== "super_admin") {
      return res.status(400).json({ error: "Store ID required" });
    }

    const filter = storeId ? { storeId: new ObjectId(storeId) } : { isGlobal: true };
    const taxSettings = await db.collection("tax_settings").find(filter).toArray();
    
    res.json({ taxSettings });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create tax setting (requires settings.create permission)
router.post("/tax", requirePermission("settings", "create"), async (req, res) => {
  try {
    const { name, rate, type, isDefault, storeId } = req.body;
    
    if (!name || rate === undefined) {
      return res.status(400).json({ error: "Name and rate are required" });
    }

    const db = await connectDB();
    
    const targetStoreId = storeId || req.user.storeId;
    
    const taxSetting = {
      name: name.trim(),
      rate: Number(rate),
      type: type || "percentage",
      isDefault: isDefault || false,
      storeId: targetStoreId ? new ObjectId(targetStoreId) : null,
      isGlobal: !targetStoreId,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await db.collection("tax_settings").insertOne(taxSetting);
    res.status(201).json({ taxSetting: { ...taxSetting, _id: result.insertedId } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update tax setting (requires settings.update permission)
router.put("/tax/:id", requirePermission("settings", "update"), async (req, res) => {
  try {
    const db = await connectDB();
    
    const updateData = {
      ...req.body,
      updatedAt: new Date(),
    };
    
    delete updateData._id;
    delete updateData.storeId;
    delete updateData.createdAt;

    const result = await db.collection("tax_settings").findOneAndUpdate(
      { _id: new ObjectId(req.params.id) },
      { $set: updateData },
      { returnDocument: "after" }
    );

    if (!result) {
      return res.status(404).json({ error: "Tax setting not found" });
    }

    res.json({ taxSetting: result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete tax setting (requires settings.delete permission)
router.delete("/tax/:id", requirePermission("settings", "delete"), async (req, res) => {
  try {
    const db = await connectDB();
    
    await db.collection("tax_settings").deleteOne({ _id: new ObjectId(req.params.id) });
    res.json({ message: "Tax setting deleted successfully" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get payment settings (requires settings.view permission)
router.get("/payments", requirePermission("settings", "view"), async (req, res) => {
  try {
    const db = await connectDB();
    
    const storeId = req.user.storeId || req.query.storeId;
    
    if (!storeId && req.user.role !== "super_admin") {
      return res.status(400).json({ error: "Store ID required" });
    }

    const filter = storeId ? { storeId: new ObjectId(storeId) } : { isGlobal: true };
    const paymentSettings = await db.collection("payment_settings").find(filter).toArray();
    
    res.json({ paymentSettings });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create payment setting (requires settings.create permission)
router.post("/payments", requirePermission("settings", "create"), async (req, res) => {
  try {
    const { name, type, config, isDefault, storeId } = req.body;
    
    if (!name || !type) {
      return res.status(400).json({ error: "Name and type are required" });
    }

    const db = await connectDB();
    
    const targetStoreId = storeId || req.user.storeId;
    
    const paymentSetting = {
      name: name.trim(),
      type,
      config: config || {},
      isDefault: isDefault || false,
      storeId: targetStoreId ? new ObjectId(targetStoreId) : null,
      isGlobal: !targetStoreId,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await db.collection("payment_settings").insertOne(paymentSetting);
    res.status(201).json({ paymentSetting: { ...paymentSetting, _id: result.insertedId } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update payment setting (requires settings.update permission)
router.put("/payments/:id", requirePermission("settings", "update"), async (req, res) => {
  try {
    const db = await connectDB();
    
    const updateData = {
      ...req.body,
      updatedAt: new Date(),
    };
    
    delete updateData._id;
    delete updateData.storeId;
    delete updateData.createdAt;

    const result = await db.collection("payment_settings").findOneAndUpdate(
      { _id: new ObjectId(req.params.id) },
      { $set: updateData },
      { returnDocument: "after" }
    );

    if (!result) {
      return res.status(404).json({ error: "Payment setting not found" });
    }

    res.json({ paymentSetting: result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete payment setting (requires settings.delete permission)
router.delete("/payments/:id", requirePermission("settings", "delete"), async (req, res) => {
  try {
    const db = await connectDB();
    
    await db.collection("payment_settings").deleteOne({ _id: new ObjectId(req.params.id) });
    res.json({ message: "Payment setting deleted successfully" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;