import jwt from "jsonwebtoken";

export function verifyToken(req, res, next) {
  const authHeader = req.headers.authorization;
  const token =
    (authHeader && authHeader.startsWith("Bearer ")
      ? authHeader.split(" ")[1]
      : null) || req.cookies?.token;

  if (!token) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.user = decoded;
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

export function requireRole(...allowedRoles) {
  const roles = allowedRoles.flat();
  return (req, res, next) => {
    if (!req.user?.role || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: "Forbidden: insufficient role" });
    }
    next();
  };
}

export function requirePermission(moduleKey, actionKey) {
  return async (req, res, next) => {
    try {
      if (!req.user?.role) {
        return res.status(403).json({ error: "Forbidden: no role assigned" });
      }

      // super_admin bypasses all permission checks
      if (req.user.role === "super_admin") {
        return next();
      }

      const db = req.app.locals.db || (await import("../../config/db.js")).connectDB();
      const { ObjectId } = await import("mongodb");
      
      // Fetch user's role permissions
      const userRole = await db.collection("roles").findOne({ name: req.user.role });
      
      if (!userRole) {
        return res.status(403).json({ error: "Forbidden: role not found" });
      }

      const permissions = userRole.permissions || {};
      const modulePerms = permissions[moduleKey] || [];
      
      if (!modulePerms.includes(actionKey)) {
        return res.status(403).json({ 
          error: `Forbidden: missing permission ${moduleKey}.${actionKey}` 
        });
      }

      next();
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  };
}

export function checkPermission(moduleKey, actionKey) {
  return async (req, res, next) => {
    try {
      if (!req.user?.role) {
        req.hasPermission = false;
        return next();
      }

      // super_admin bypasses all permission checks
      if (req.user.role === "super_admin") {
        req.hasPermission = true;
        return next();
      }

      const db = req.app.locals.db || (await import("../../config/db.js")).connectDB();
      
      const userRole = await db.collection("roles").findOne({ name: req.user.role });
      
      if (!userRole) {
        req.hasPermission = false;
        return next();
      }

      const permissions = userRole.permissions || {};
      const modulePerms = permissions[moduleKey] || [];
      
      req.hasPermission = modulePerms.includes(actionKey);
      next();
    } catch (err) {
      req.hasPermission = false;
      next();
    }
  };
}