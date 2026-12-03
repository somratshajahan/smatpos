import { randomUUID } from "node:crypto";
import { chmod, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const backendEnvPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../.env"
);

export function paymentGatewayEnvName(gatewayId, credentialKey) {
  const normalize = (value) =>
    String(value).toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "");
  return `PAYMENT_GATEWAY_${normalize(gatewayId)}_${normalize(credentialKey)}`;
}

let writeQueue = Promise.resolve();
const BASE64_ENV_PREFIX = "SMART_SAAS_ENV_BASE64_";

function encodeEnvValue(value) {
  if (typeof value !== "string" || value.includes("\0")) {
    throw new TypeError("Environment values must be strings without null bytes.");
  }
  if (value.includes("\r") || value.includes("\n")) {
    return { serialized: Buffer.from(value, "utf8").toString("base64"), encoded: true };
  }
  const delimiter = ["'", "`", '"'].find(
    (quote) =>
      !value.includes(quote) &&
      !(quote === '"' && /\\[nr]/.test(value))
  );
  if (delimiter) return { serialized: `${delimiter}${value}${delimiter}` };
  return { serialized: Buffer.from(value, "utf8").toString("base64"), encoded: true };
}

async function writeEnvironmentFile(updates, envPath) {
  const entries = Object.entries(updates);
  const pending = new Map();
  for (const [key, value] of entries) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key) || typeof value !== "string") {
      throw new TypeError("Invalid environment variable update.");
    }
    const alias = `${BASE64_ENV_PREFIX}${key}`;
    const encoded = encodeEnvValue(value);
    if (encoded.encoded) {
      pending.set(key, null);
      pending.set(alias, encoded.serialized);
    } else {
      pending.set(key, encoded.serialized);
      pending.set(alias, null);
    }
  }

  let contents = "";
  try {
    contents = await readFile(envPath, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const endOfLine = contents.includes("\r\n") ? "\r\n" : "\n";
  const hasTrailingNewline = contents.endsWith("\n");
  const lines = contents ? contents.split(/\r?\n/) : [];
  if (hasTrailingNewline) lines.pop();

  const written = new Set();
  const nextLines = [];
  for (const line of lines) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (!match || !pending.has(match[1])) {
      nextLines.push(line);
      continue;
    }
    const key = match[1];
    if (written.has(key)) continue;
    const value = pending.get(key);
    if (value !== null) nextLines.push(`${key}=${value}`);
    written.add(key);
  }

  for (const [key, value] of pending) {
    if (value !== null && !written.has(key)) nextLines.push(`${key}=${value}`);
  }

  const output = nextLines.join(endOfLine) +
    (hasTrailingNewline || nextLines.length ? endOfLine : "");
  const temporaryPath = `${envPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, output, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await chmod(temporaryPath, 0o600);
    await rename(temporaryPath, envPath);
  } catch (error) {
    try {
      await rm(temporaryPath, { force: true });
    } catch (cleanupError) {
      if (cleanupError.code !== "ENOENT") {
        console.error("Could not clean up temporary environment file:", cleanupError.message);
      }
    }
    throw error;
  }
}

export function saveBackendEnvironment(updates, envPath = backendEnvPath) {
  const operation = writeQueue.then(() => writeEnvironmentFile(updates, envPath));
  writeQueue = operation.catch(() => {});
  return operation;
}
