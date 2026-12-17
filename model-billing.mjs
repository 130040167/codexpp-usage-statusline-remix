import { querySupplier, readGateway, supplierInventory } from "./suppliers.mjs";

export default function modelBilling({ loadGateway = readGateway, query = querySupplier } = {}) {
  const cache = new Map();
  const pending = new Map();

  return {
    async compactUsage({ id }) {
      const { compactUsage } = await import("./compact-usage.mjs");
      return compactUsage(id);
    },
    async billing({ id } = {}) {
      if (typeof id !== "string" || !id || id.length > 128) return null;
      const cached = cache.get(id);
      if (cached && Date.now() - cached.at < (cached.value ? 60_000 : 15_000)) return cached.value;
      if (pending.has(id)) return pending.get(id);

      const task = (async () => {
        const gateway = await loadGateway();
        const provider = gateway.providers?.find((item) =>
          item.enabled !== false && (item.id === id || item.relay?.id === id));
        if (!provider?.relay?.id) return null;
        const [entry] = supplierInventory(gateway, [{ id: "billing", providerId: provider.relay.id }]);
        if (!entry?.queryable) return null;
        const result = await query(gateway, entry);
        const amount = result?.balance?.amount;
        const unit = result?.balance?.unit;
        const ratio = Number.isFinite(result?.ratio) && result.ratio >= 0 ? result.ratio : null;
        const balance = Number.isFinite(amount) && typeof unit === "string" && unit.length <= 16 ? { amount, unit } : null;
        return ratio !== null || balance ? { ratio, balance } : null;
      })().catch(() => null).then((value) => {
        cache.delete(id);
        cache.set(id, { at: Date.now(), value });
        if (cache.size > 32) cache.delete(cache.keys().next().value);
        return value;
      }).finally(() => pending.delete(id));
      pending.set(id, task);
      return task;
    },
  };
}
