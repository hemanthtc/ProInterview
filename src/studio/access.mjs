import mongoose from "mongoose";

export function paid(account, now = Date.now()) {
  return (
    !!account &&
    ["Pro Plan", "Elite Plan", "Enterprise Plan", "Enterprise Tier"].includes(
      account.subscriptionPlan,
    ) &&
    (!account.subscriptionExpiresAt ||
      Date.parse(account.subscriptionExpiresAt) > now)
  );
}
export async function accountFor({ role, identifier }, selector = null) {
  const collection = {
    admin: "org_admin",
    employee: "org_employee",
    user: "user",
  }[role];
  if (!collection) return null;
  return mongoose.connection.db.collection(collection).findOne(
    {
      identifier,
      isVerified: true,
      ...(selector ? { sessions: selector } : {}),
    },
    { projection: { subscriptionPlan: 1, subscriptionExpiresAt: 1 } },
  );
}
