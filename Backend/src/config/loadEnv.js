import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

dotenv.config({
  path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.env"),
});

const encodedPrefix = "SMART_SAAS_ENV_BASE64_";
for (const [key, value] of Object.entries(process.env)) {
  if (!key.startsWith(encodedPrefix) || typeof value !== "string") continue;
  const environmentKey = key.slice(encodedPrefix.length);
  if (/^[A-Z_][A-Z0-9_]*$/.test(environmentKey)) {
    process.env[environmentKey] = Buffer.from(value, "base64").toString("utf8");
  }
  delete process.env[key];
}
