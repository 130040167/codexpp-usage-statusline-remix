import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const stateDir = process.env.CODEX_PLUS_STATE_DIR || join(homedir(), ".codex-session-delete");
const string = (value) => typeof value === "string" ? value.trim() : "";
const number = (value) => typeof value === "number" && Number.isFinite(value) ? value : null;

export async function readGateway() {
  return JSON.parse((await readFile(join(stateDir, "gateway.json"), "utf8")).replace(/^\uFEFF/, ""));
}

function endpoint(relay) {
  try {
    const url = new URL(relay.upstreamBaseUrl || relay.baseUrl);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
    const path = url.pathname.replace(/\/+$/, "");
    const version = /\/v\d+(?:[a-z][a-z\d]*)?$/i;
    return {
      root: url.origin + path.replace(version, ""),
      v1: url.origin + (version.test(path) ? path : `${path}/v1`),
      canUseAccessToken: url.protocol === "https:" || ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname),
    };
  } catch {
    return null;
  }
}

function siteId(id, root) {
  return createHash("sha256").update(`${id}\0${root}`).digest("hex");
}

export function supplierInventory(gateway, models) {
  const definitions = new Map((gateway.providers || []).filter((p) => p.enabled !== false && p.relay?.id)
    .map((p) => [p.relay.id, p]));
  const providers = new Map();
  for (const model of models) {
    const id = string(model.id);
    if (!id) continue;
    const slash = id.indexOf("/");
    const prefix = slash > 0 ? id.slice(0, slash) : "";
    const attributed = string(model.providerId);
    if (prefix === "group") continue;
    const providerId = definitions.has(attributed) ? attributed : prefix;
    const provider = definitions.get(providerId);
    if (!provider || providers.has(providerId)) continue;
    const url = endpoint(provider.relay);
    providers.set(providerId, {
      id: providerId,
      name: (attributed === providerId && string(model.providerName)) || string(provider.relay.name) || providerId,
      kind: provider.relay.sub2apiEnabled ? "sub2api" : provider.newapiAccess?.token ? "newapi" : "unknown",
      site: url ? siteId(providerId, url.root) : "",
      queryable: Boolean(url),
      tokenAllowed: Boolean(url?.canUseAccessToken),
      hasGatewayToken: Boolean(url?.canUseAccessToken && provider.newapiAccess?.token),
    });
  }
  return [...providers.values()];
}

function gatewayApiKey(relay) {
  const keys = Array.isArray(relay.apiKeys) ? relay.apiKeys : [];
  const entry = keys.find((key) => key.id === relay.activeApiKeyId && string(key.apiKey)) ??
    keys.find((key) => string(key.apiKey));
  return string(entry?.apiKey) || string(relay.apiKey);
}

async function jsonGet(url, headers, fetcher, signal = AbortSignal.timeout(5000)) {
  const origin = new URL(url).origin;
  try {
    for (let redirect = 0; redirect < 3; redirect++) {
      const response = await fetcher(url, { headers: { Accept: "application/json", ...headers },
        redirect: "manual", signal });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const next = new URL(response.headers.get("location") || url, url);
        if (next.origin !== origin || next.username || next.password) {
          await response.body?.cancel();
          return { status: response.status };
        }
        await response.body?.cancel();
        url = next.href;
        continue;
      }
      if (!response.ok || !response.headers.get("content-type")?.includes("json")) {
        await response.body?.cancel();
        return { status: response.status };
      }
      return { status: response.status, value: await response.json() };
    }
  } catch {
    return { status: 0 };
  }
  return { status: 0 };
}

function consumptionRatios(value) {
  const logs = Array.isArray(value?.data) ? value.data : value?.data?.items;
  const ratios = [];
  if (!Array.isArray(logs)) return ratios;
  for (const entry of logs) {
    if (entry?.type !== 2) continue;
    let detail = entry.other;
    if (typeof detail === "string") {
      try { detail = JSON.parse(detail); } catch { continue; }
    }
    const override = number(detail?.user_group_ratio);
    const ratio = override !== null && override >= 0 ? override : number(detail?.group_ratio);
    if (ratio !== null && ratio >= 0) ratios.push(ratio);
  }
  return ratios;
}

function accountBalance(quota, status) {
  const settings = status?.data;
  const scale = number(settings?.quota_per_unit);
  if (!(scale > 0)) return { amount: quota, unit: "\u70b9\u6570" };
  const kind = string(settings.quota_display_type).toUpperCase();
  if (kind === "TOKENS") return { amount: quota, unit: "\u70b9\u6570" };
  const rate = number(settings.usd_exchange_rate);
  if (kind === "CNY" && rate > 0) return { amount: quota / scale * rate, unit: "CNY" };
  const customRate = number(settings.custom_currency_exchange_rate);
  if (kind === "CUSTOM" && customRate > 0) {
    return { amount: quota / scale * customRate, unit: string(settings.custom_currency_symbol) || "USD" };
  }
  return { amount: quota / scale, unit: "USD" };
}

export async function querySupplier(gateway, { id, site, access, mode }, fetcher = fetch) {
  const provider = (gateway.providers || []).find((item) => item.enabled !== false && item.relay?.id === id);
  const relay = provider?.relay;
  const url = relay && endpoint(relay);
  if (!url || siteId(id, url.root) !== site) return { kind: "unknown", state: "unavailable" };

  const key = url.canUseAccessToken ? gatewayApiKey(relay) : "";
  const keyHeaders = key ? { Authorization: `Bearer ${key}`, "x-api-key": key } : null;
  const token = url.canUseAccessToken && (string(access?.token) || string(provider.newapiAccess?.token));
  const userId = string(access?.token ? access.userId : provider.newapiAccess?.userId);
  const signal = AbortSignal.timeout(6500);
  const upstream = (path, headers, root = url.root) => jsonGet(root + path, headers, fetcher, signal);
  const forceSub = mode === "sub2api";
  const probeSub = forceSub || (mode !== "newapi" && (relay.sub2apiEnabled || !(token || provider.newapiAccess?.token)));
  if (keyHeaders && probeSub) {
    const [bill, usage] = await Promise.all([
      upstream("/sub2api/billing", keyHeaders, url.v1),
      upstream("/usage", keyHeaders, url.v1),
    ]);
    const billingRatio = number(bill.value?.effective_rate_multiplier);
    const data = usage.value;
    const usageRecognized = ["quota_limited", "unrestricted"].includes(data?.mode);
    if (billingRatio !== null || usageRecognized || relay.sub2apiEnabled) {
      const amount = usageRecognized && data.isValid !== false
        ? number(data.balance) ?? number(data.remaining) ?? number(data.quota?.remaining) : null;
      const scope = data?.mode === "quota_limited" ? "key" : data?.subscription ? "subscription" : "account";
      return { kind: "sub2api", state: amount !== null || billingRatio !== null ? "ok" : "unavailable",
        balance: amount === null ? null : { amount, unit: string(data.unit) || "USD", scope },
        ratio: billingRatio !== null && billingRatio >= 0 ? billingRatio : null, ratioSource: "effective" };
    }
  }

  if (forceSub) return { kind: "sub2api", state: "unavailable" };

  const accountHeaders = token ? { Authorization: `Bearer ${token}`, ...(userId && { "New-Api-User": userId }) } : null;
  const [status, usage, log, account] = await Promise.all([
    upstream("/api/status", {}),
    keyHeaders && upstream("/api/usage/token/", { Authorization: keyHeaders.Authorization }),
    keyHeaders && upstream("/api/log/token", { Authorization: keyHeaders.Authorization }),
    accountHeaders && upstream("/api/user/self", accountHeaders),
  ]);
  const usageData = usage?.value?.data;
  const known = Boolean(provider.newapiAccess?.token || token || usageData?.object === "token_usage" ||
    number(status.value?.data?.quota_per_unit) !== null || Array.isArray(log?.value?.data));
  if (!known) return { kind: relay.sub2apiEnabled ? "sub2api" : "unknown", state: "unavailable" };
  const accountQuota = account?.value?.success === true ? number(account.value.data?.quota) : null;
  const keyQuota = usageData?.unlimited_quota === false ? number(usageData.total_available) : null;
  const quota = keyQuota ?? accountQuota ?? number(usageData?.user_quota?.total_available);
  let ratio = consumptionRatios(log?.value)[0] ?? null;
  let ratioSource = ratio === null ? null : "latest";
  const keyGroup = string(usageData?.group);
  if (ratio === null && keyGroup && keyGroup !== "auto") {
    const pricing = await upstream("/api/pricing", {});
    ratio = number(Object.hasOwn(pricing.value?.group_ratio || {}, keyGroup) ? pricing.value.group_ratio[keyGroup] : null);
    if (ratio !== null && ratio >= 0) ratioSource = "published";
    else ratio = null;
  }
  return {
    kind: "newapi",
    state: !url.canUseAccessToken ? "httpsRequired" : !token ? "tokenRequired" : quota === null ? "accountError" : "ok",
    balance: quota === null ? null : { ...accountBalance(quota, status.value), scope: keyQuota === null ? "account" : "key" },
    ratio,
    ratioSource,
  };
}
