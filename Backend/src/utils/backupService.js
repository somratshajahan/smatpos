import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, stat, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { ObjectId } from "mongodb";
import { decryptSecret } from "./secretEncryption.js";

const privateBackupDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../private-backups"
);

function backupStorageClient(storage) {
  const isWasabi = storage.method === "wasabi";
  const config = isWasabi ? storage.wasabi : storage.aws;
  const region = isWasabi
    ? process.env.WASABI_DEFAULT_REGION
    : process.env.AWS_DEFAULT_REGION;
  const bucket = isWasabi ? process.env.WASABI_BUCKET : process.env.AWS_BUCKET;
  return {
    client: new S3Client({
      region: region || config.region,
      ...(isWasabi
        ? {
            endpoint: process.env.WASABI_ENDPOINT || config.endpoint,
            forcePathStyle: true,
          }
        : {}),
      credentials: {
        accessKeyId:
          (isWasabi ? process.env.WASABI_ACCESS_KEY_ID : process.env.AWS_ACCESS_KEY_ID) ||
          decryptSecret(config.accessKeyIdEncrypted),
        secretAccessKey:
          (isWasabi ? process.env.WASABI_SECRET_ACCESS_KEY : process.env.AWS_SECRET_ACCESS_KEY) ||
          decryptSecret(config.secretAccessKeyEncrypted),
      },
    }),
    bucket: bucket || config.bucket,
  };
}

async function* tenantBackupJson(db, storeId, ownerId) {
  const storeObjectId = new ObjectId(storeId);
  const ownerObjectId = ObjectId.isValid(ownerId) ? new ObjectId(ownerId) : null;
  const names = (await db.listCollections({}, { nameOnly: true }).toArray())
    .map(({ name }) => name)
    .filter((name) => !name.startsWith("system.") && name !== "backup_runs")
    .sort();

  yield JSON.stringify({
    format: "smart-saas-tenant-backup-v1",
    storeId,
    createdAt: new Date().toISOString(),
  }).slice(0, -1) + ',"collections":{';

  for (let index = 0; index < names.length; index += 1) {
    const name = names[index];
    const collection = db.collection(name);
    let filter = { storeId: storeObjectId };
    if (name === "stores") filter = { _id: storeObjectId };
    if (name === "platform_users") {
      filter = {
        $or: [
          { storeId: storeObjectId },
          ...(ownerObjectId ? [{ _id: ownerObjectId }] : []),
        ],
      };
    }
    if (name === "products") {
      filter = { $or: [{ storeId: storeObjectId }, { isGlobal: true }] };
    }

    if (index > 0) yield ",";
    yield `${JSON.stringify(name)}:[`;
    let firstDocument = true;
    for await (const document of collection.find(filter)) {
      let safeDocument = document;
      if (name === "products" && document.isGlobal) {
        const storeKey = storeId.toString();
        const { stockByStore = {}, overridesByStore = {}, ...sharedProduct } = document;
        safeDocument = {
          ...sharedProduct,
          stock: stockByStore[storeKey] ?? 0,
          ...(overridesByStore[storeKey] || {}),
        };
      }
      if (!firstDocument) yield ",";
      yield JSON.stringify(safeDocument);
      firstDocument = false;
    }
    yield "]";
  }
  yield "}}";
}

async function loadStorageSettings(db) {
  const settings = await db.collection("settings").findOne(
    { isGlobal: true },
    { projection: { backupStorage: 1 } }
  );
  const storedStorage = settings?.backupStorage;
  const storage = storedStorage
    ? {
        ...storedStorage,
        method: process.env.BACKUP_STORAGE_METHOD || storedStorage.method,
      }
    : null;
  if (!storage?.method) {
    throw new Error("Backup storage is not configured by Super Admin.");
  }
  if (storage.method === "s3" || storage.method === "wasabi") {
    const config = storage.method === "wasabi" ? storage.wasabi : storage.aws;
    if (
      !config?.accessKeyIdEncrypted ||
      !config?.secretAccessKeyEncrypted ||
      !config?.region ||
      !config?.bucket ||
      (storage.method === "wasabi" && !config?.endpoint)
    ) {
      throw new Error("Configured backup storage credentials are incomplete.");
    }
  }
  if (storage.method !== "public (uploads folder)" && storage.method !== "s3" && storage.method !== "wasabi") {
    throw new Error("Configured backup storage method is not supported.");
  }
  return storage;
}

export async function createTenantBackup(db, { storeId, ownerId, type = "manual" }) {
  if (!ObjectId.isValid(storeId)) throw new Error("A valid store ID is required.");
  const storage = await loadStorageSettings(db);
  const filename = `${storeId}-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}.json.gz`;
  if (storage.method === "public (uploads folder)") {
    await mkdir(privateBackupDirectory, { recursive: true });
  }
  const temporaryDirectory = storage.method === "public (uploads folder)"
    ? privateBackupDirectory
    : os.tmpdir();
  const temporaryPath = path.join(temporaryDirectory, `.${filename}.tmp`);
  let localPath = "";
  let remoteKey = "";

  try {
    await pipeline(
      Readable.from(tenantBackupJson(db, storeId, ownerId)),
      createGzip(),
      createWriteStream(temporaryPath, { flags: "wx" })
    );
    const { size } = await stat(temporaryPath);
    if (storage.method === "public (uploads folder)") {
      localPath = path.join(privateBackupDirectory, filename);
      await rename(temporaryPath, localPath);
    } else {
      const { client, bucket } = backupStorageClient(storage);
      remoteKey = `backups/${storeId}/${filename}`;
      try {
        await client.send(new PutObjectCommand({
          Bucket: bucket,
          Key: remoteKey,
          Body: createReadStream(temporaryPath),
          ContentType: "application/gzip",
          ContentLength: size,
        }));
      } finally {
        client.destroy();
      }
    }

    const record = {
      storeId: new ObjectId(storeId),
      ownerId: ownerId && ObjectId.isValid(ownerId) ? new ObjectId(ownerId) : null,
      type,
      status: "completed",
      filename,
      storageMethod: storage.method,
      ...(localPath ? { localPath } : { remoteKey }),
      size,
      createdAt: new Date(),
    };
    const result = await db.collection("backup_runs").insertOne(record);
    return { ...record, _id: result.insertedId };
  } finally {
    try {
      await unlink(temporaryPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

export async function getBackupDownloadStream(db, record) {
  if (record.localPath) return createReadStream(record.localPath);
  if (!record.remoteKey) throw new Error("Backup file location is unavailable.");

  const configuredStorage = await loadStorageSettings(db);
  if (!["s3", "wasabi"].includes(record.storageMethod)) {
    throw new Error("Backup storage method for this archive is unavailable.");
  }
  const storage = { ...configuredStorage, method: record.storageMethod };
  const { client, bucket } = backupStorageClient(storage);
  let response;
  try {
    response = await client.send(new GetObjectCommand({
      Bucket: bucket,
      Key: record.remoteKey,
    }));
  } catch (error) {
    client.destroy();
    throw error;
  }
  if (!response.Body) {
    client.destroy();
    throw new Error("Backup file is empty or unavailable.");
  }
  response.Body.once("close", () => client.destroy());
  return response.Body;
}
