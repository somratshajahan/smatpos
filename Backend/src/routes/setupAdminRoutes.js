import { Router } from "express";
import { ObjectId } from "mongodb";
import bcrypt from "bcryptjs";
import { connectDB } from "../../config/db.js";

const router = Router();

router.post("/setup-super-admin", async (req, res) => {
  try {
    const { name, email, password, setupKey } = req.body;

    if (!setupKey || setupKey !== process.env.SETUP_ADMIN_KEY) {
      return res.status(403).json({ error: "Invalid setup key." });
    }

    if (!name || !email || !password || password.length < 8) {
      return res.status(400).json({
        error: "Name, email, and at least 8-character password are required.",
      });
    }

    const db = await connectDB();
    const users = db.collection("platform_users");

    const existingSuperAdmin = await users.findOne({ role: "super_admin" });
    if (existingSuperAdmin) {
      return res.status(409).json({
        error: "A Super Admin already exists. Only one Super Admin is allowed.",
      });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const existingEmail = await users.findOne({ email: normalizedEmail });
    if (existingEmail) {
      return res.status(409).json({ error: "Email already registered." });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const result = await users.insertOne({
      name: name.trim(),
      email: normalizedEmail,
      password: hashedPassword,
      role: "super_admin",
      createdAt: new Date(),
    });

    return res.status(201).json({
      message: "Super Admin created successfully!",
      user: {
        id: result.insertedId,
        name: name.trim(),
        email: normalizedEmail,
        role: "super_admin",
      },
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Server error" });
  }
});

export default router;