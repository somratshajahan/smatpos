import { connectDB } from "../config/db.js";
import { verifyToken } from "./authMiddleware.js";
import { getSubscriptionAccess } from "../utils/planEntitlements.js";

export function requireSubscriptionAccess(req, res, next) {
  const apiPath = `${req.baseUrl}${req.path}`;
  const renewalPath =
    (apiPath === "/api/settings/gateways/available" && req.method === "GET") ||
    (apiPath === "/api/settings/locale" && ["GET", "PUT"].includes(req.method)) ||
    (apiPath === "/api/settings/translations/topbar" && req.method === "POST") ||
    apiPath === "/api/subscriptions/status" ||
    apiPath === "/api/subscriptions/entitlements" ||
    apiPath === "/api/subscriptions/checkout" ||
    apiPath.startsWith("/api/subscriptions/payments/sslcommerz/") ||
    apiPath.startsWith("/api/subscriptions/plans");
  if (renewalPath) return next();

  return verifyToken(req, res, async () => {
    try {
      const db = req.app.locals.db || await connectDB();
      const access = await getSubscriptionAccess(db, req.user);
      if (!access.accessAllowed) {
        return res.status(403).json({
          error: "Your subscription has expired. Renew your plan to continue.",
          code: "SUBSCRIPTION_EXPIRED",
          expiresAt: access.expiresAt,
        });
      }
      return next();
    } catch (error) {
      console.error("Could not verify subscription access:", error);
      return res.status(500).json({ error: "Could not verify subscription access." });
    }
  });
}
