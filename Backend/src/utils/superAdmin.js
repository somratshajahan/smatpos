function idString(value) {
  return value?.toString?.() || "";
}

export async function listPlatformStores(db) {
  const [storedShops, businessUsers, subscriptions, plans] = await Promise.all([
    db.collection("stores").find({}).toArray(),
    db.collection("platform_users")
      .find({ role: "business" })
      .project({ password: 0 })
      .toArray(),
    db.collection("subscriptions").find({}).sort({ createdAt: -1 }).toArray(),
    db.collection("subscription_plans").find({}).toArray(),
  ]);
  const plansById = new Map(plans.map((plan) => [idString(plan._id), plan]));
  const subscriptionsByStore = new Map();
  for (const subscription of subscriptions) {
    const key = idString(subscription.storeId);
    if (key && !subscriptionsByStore.has(key)) {
      subscriptionsByStore.set(key, subscription);
    }
  }

  const representedUsers = new Set();
  const stores = storedShops.map((store) => {
    const storeId = idString(store._id);
    const owner = businessUsers.find((user) =>
      idString(user._id) === idString(store.ownerId) ||
      idString(user.storeId) === storeId
    );
    if (owner) representedUsers.add(idString(owner._id));

    const subscription =
      subscriptionsByStore.get(storeId) ||
      (owner && subscriptionsByStore.get(idString(owner._id)));
    const plan = subscription
      ? plansById.get(idString(subscription.planId))
      : null;

    return {
      ...store,
      _id: storeId,
      name: store.name || owner?.name || "Unnamed store",
      email: store.email || owner?.email || "",
      phone: store.phone || owner?.phone || "",
      businessCategory:
        store.businessCategory || owner?.businessCategory || "General Store",
      createdAt: store.createdAt || owner?.createdAt || null,
      subscriptionPlan:
        plan?.name || store.subscriptionPlan || "Free",
      subscriptionEndDate: subscription?.endDate || null,
      source: "store",
    };
  });

  for (const user of businessUsers) {
    if (representedUsers.has(idString(user._id))) continue;
    const subscription = subscriptionsByStore.get(idString(user._id));
    const plan = subscription
      ? plansById.get(idString(subscription.planId))
      : null;

    stores.push({
      _id: idString(user._id),
      name: user.name || "Unnamed store",
      email: user.email || "",
      phone: user.phone || "",
      businessCategory: user.businessCategory || "General Store",
      createdAt: user.createdAt || null,
      subscriptionPlan: plan?.name || "Free",
      subscriptionEndDate: subscription?.endDate || null,
      source: "business-account",
    });
  }

  return stores.sort((left, right) => {
    const leftDate = new Date(left.createdAt || 0).getTime();
    const rightDate = new Date(right.createdAt || 0).getTime();
    return rightDate - leftDate;
  });
}
