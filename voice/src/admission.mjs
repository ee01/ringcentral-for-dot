export function normalizeCaller(value) {
  if (typeof value !== "string") return null;
  const uri = value.trim().replace(/^sips?:/i, "").split("@", 1)[0];
  const normalized = uri.replace(/[^\d+]/g, "");
  return normalized || null;
}

export function isOwnerCaller(value, config) {
  const caller = normalizeCaller(value);
  if (!caller) return false;
  return [config.ownerExtension, config.ownerNumber]
    .map(normalizeCaller)
    .some((owner) => owner !== null && owner === caller);
}
