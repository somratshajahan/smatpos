import { MongoClient } from "mongodb";

let client;
let db;

export async function connectDB() {
  if (db) return db;

  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error("MONGODB_URI is missing in backend/.env");
  }

  client = new MongoClient(uri);
  await client.connect();
  db = client.db();
  console.log("MongoDB connected");
  return db;
}

export function getDBClient() {
  if (!client) {
    throw new Error("Database has not been connected");
  }
  return client;
}