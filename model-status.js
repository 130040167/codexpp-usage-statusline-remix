function remixModelMatches(model, candidate) {
  return model && candidate && (model === candidate || ((!model.includes("/") || !candidate.includes("/"))
    && candidate.split("/").at(-1) === model.split("/").at(-1)));
}

function createCodexPlusUsageModelStatus(ctx) {
  const labels = {
    idle: "空闲", requesting: "正在请求", waiting: "等待上游返回",
    generating: "正在生成", cancelling: "正在取消", unavailable: "状态不可用",
    loading: "正在同步",
  };
  let active = true;
  let thread = "";
  let model = "";
  let providerHint = "";
  let catalogModel = "";
  let catalogProvider = "";
  let gatewayProviders = new Map();
  let catalogGroups = new Map();
  let catalogModels = new Map();
  let providerByModel = new Map();
  let catalogsLoading = false;
  let catalogsAt = 0;
  let requests = [];
  let status = "loading";
  let inFlight = false;
  let catalogAt = 0;
  let providersAt = -Infinity;
  const billingByProvider = new Map();
  const billingNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 });

  function billingFor(providerId, expanded) {
    if (!providerId) return null;
    const now = Date.now();
    const entry = billingByProvider.get(providerId);
    if (expanded && ctx.backend?.call && !entry?.pending && (!entry || now >= entry.expires)) {
      const next = { pending: true, value: entry?.value };
      billingByProvider.delete(providerId);
      billingByProvider.set(providerId, next);
      if (billingByProvider.size > 32) billingByProvider.delete(billingByProvider.keys().next().value);
      void Promise.resolve().then(() => active ? ctx.backend.call("billing", { id: providerId }) : null)
        .then((value) => {
          if (!Number.isFinite(value?.ratio) && !Number.isFinite(value?.balance?.amount)) return;
          next.value = {
            multiplier: Number.isFinite(value.ratio) ? `${billingNumber.format(value.ratio)}\u00d7` : "--",
            balance: Number.isFinite(value.balance?.amount)
              ? `${billingNumber.format(value.balance.amount)} ${value.balance.unit}` : "--",
          };
        })
        .catch((e) => codexPlusUsageDiagnoseOnce("usage_billing_failed", e.name, { errorName: e.name }))
        .finally(() => {
          next.pending = false;
          next.expires = Date.now() + (next.value ? 60_000 : 15_000);
        });
    }
    return entry?.value;
  }

  const normalizeThread = (value) => String(value || "").replace(/^local:/, "").trim();
  const text = (value) => String(value || "").replace(/\s+/g, " ").trim();
  const sameThread = (item) => thread && normalizeThread(item?.threadId) === thread;
  const localService = (value) => /^Codex\+\+\s*本地服务$/i.test(text(value));

  async function loadCatalog() {
    if (catalogsLoading) return;
    if (!active) return;
    catalogsLoading = true;
    try {
      const catalog = await ctx.call("/model-catalog/public", {}, { timeout: 2500 });
      if (!active || !Array.isArray(catalog?.models)) return;
      const metadata = catalog.modelMetadata || {};
      const models = catalog.models.map((id) => {
        const entry = metadata[id] || {};
        return { id: text(id), providerId: text(entry.codex_plus_group_id),
          providerName: text(entry.codex_plus_group || entry.codex_plus_group_name) };
      }).filter(({ id }) => id);
      catalogModels = new Map(models.map((model) => [model.id, model]));
      catalogGroups = new Map(models.filter(({ providerId }) => providerId)
        .map(({ providerId, providerName }) => [providerId, providerName]));
      providerByModel = new Map(models.map(({ id, providerId }) => [id, providerId]));
      catalogModel = text(catalog.model || catalog.default_model);
      catalogProvider = text(catalog.provider_name || catalog.model_provider);
      catalogsAt = Date.now();
    } catch (e) {
      catalogsAt = Date.now();
      codexPlusUsageDiagnoseOnce("usage_catalog_failed", e.name, { errorName: e.name });
    } finally {
      catalogsLoading = false;
    }
  }

  async function loadProviders() {
    if (!active) return;
    try {
      const prices = await ctx.call("/provider-prices/public", {}, { timeout: 2000 });
      const providers = prices?.providers || prices?.pool;
      if (!active || !Array.isArray(providers)) return;
      gatewayProviders = new Map(providers.map(({ id, name }) => [text(id), text(name)]).filter(([id]) => id));
      providersAt = Date.now();
    } catch (e) {
      providersAt = Date.now();
      codexPlusUsageDiagnoseOnce("usage_providers_failed", e.name, { errorName: e.name });
    }
  }

  function endpointFor(source) {
    const path = typeof source?.path === "string" ? source.path.split(/[?#]/, 1)[0] : "";
    if (/^\/(?:v[0-9]+\/)?(?:responses(?:\/compact)?|chat\/completions|messages(?:\/count_tokens)?|completions|embeddings|images\/generations)\/?$/.test(path)) {
      return path.replace(/\/$/, "");
    }
    return new Map([
      ["responses", "/v1/responses"], ["chat", "/v1/chat/completions"],
      ["messages", "/v1/messages"], ["anthropic", "/v1/messages"],
    ]).get(source?.wireApi) || "--";
  }

  function providerFromLog(item) {
    if (!item) return { id: "", name: "" };
    const direct = text(item.relayId || item.providerId);
    return {
      id: direct,
      name: text(item.providerName || item.relayName || item.provider),
    };
  }

  function providerFor(modelId, item) {
    const fullModel = text(modelId);
    const slash = fullModel.indexOf("/");
    const prefix = slash > 0 ? fullModel.slice(0, slash) : "";
    const meta = catalogModels.get(fullModel);
    const logged = providerFromLog(item);
    const requestName = text(item?.relayName);
    const validRequestName = requestName && !localService(requestName) ? requestName : "";
    const selected = text(model);
    const selectedPrefix = selected.includes("/") ? selected.slice(0, selected.indexOf("/")) : "";
    const nameHint = validRequestName || (localService(logged.name) ? "" : logged.name) || (fullModel === selected ? providerHint : "");
    const matches = nameHint ? [...gatewayProviders].filter(([, name]) => name === nameHint) : [];
    const routedId = logged.id || (matches.length === 1 ? matches[0][0] : "");
    const id = routedId || (validRequestName ? "" : meta?.providerId || providerByModel.get(fullModel) || prefix || (fullModel === selected ? selectedPrefix : ""));
    const mapped = catalogGroups.get(id) || gatewayProviders.get(id);
    const name = validRequestName || mapped || meta?.providerName || nameHint;
    return { id, name: localService(name) ? "" : text(name), prefix };
  }

  function selectedRequest(rows) {
    // 同会话可能并发后台请求。优先完整模型名；一侧不带供应商时才按短名匹配。
    return rows.find(r => r.model === model)
      || rows.find(r => remixModelMatches(model, r.model));
  }

  function describe(expanded) {
    const primary = selectedRequest(requests);
    const request = primary || requests[0];
    const full = text(request?.model || model);
    const recent = codexPlusUsageState.cache.get(thread)?.requests || [];
    const previous = recent.find((entry) => entry.model === full && (!request || (request.relayName && request.relayName === entry.relayName)));
    const routed = providerFor(full, request || previous);
    const provider = routed.name || routed.prefix || (full === catalogModel ? catalogProvider : "");
    const phase = request ? request.phase || "active" : status;
    const retries = Number(request?.autoRetries) || 0;
    const label = phase === "retrying" ? `正在重试 ×${Math.max(1, retries)}`
      : phase === "waiting" && request.attempts === 0 ? "等待调度"
      : labels[phase] || "请求进行中";
    const meta = [];
    if (phase !== "idle" && full) meta.push(full);
    if (request?.startedAtMs > 0) {
      const seconds = Math.max(0, Math.floor((Date.now() - request.startedAtMs) / 1000));
      meta.push(seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`);
    }
    const tokens = request?.estimatedOutputTokens;
    if (phase === "generating" && tokens > 0) meta.push(`~${tokens > 999 ? (tokens / 1000).toFixed(1) + "k" : tokens} tok`);
    else if (request?.attempts > 1) meta.push(`第 ${request.attempts} 次`);
    if (requests.length > 1) meta.push(`+${requests.length - 1}`);
    const last = request?.attemptDetails?.at(-1);
    const error = text(last?.code || last?.message || request?.retryReasons?.at(-1)).slice(0,80);
    const liveEndpoint = endpointFor(request);
    const endpoint = liveEndpoint !== "--" ? liveEndpoint : endpointFor(previous);
    const others = requests.filter(r => r !== request);
    return {
      phase, label: request && !primary ? `其他模型 · ${label}` : label, detail: meta.join(" · "), error: error ? `上次 ${error}` : "",
      parallel: others.length ? `同会话另有 ${others.length} 个请求：${others.map(r => text(r.model) || "未知模型").join("、")}` : "",
      provider, model: full.slice(full.indexOf("/") + 1),
      endpoint, endpointHint: liveEndpoint === "--" && endpoint !== "--" ? "来自同模型已完成的请求" : "",
      first: request?.firstTokenMs != null ? `${request.firstTokenMs} ms` : "",
      ...billingFor(routed.id, expanded && !document.hidden),
    };
  }

  function readSelection() {
    const currentThread = normalizeThread(codexPlusUsageState.threadId);
    if (currentThread !== thread) {
      thread = currentThread;
      requests = [];
      status = thread ? "loading" : "idle";
    }
    const selection = [...document.querySelectorAll("[data-codex-composer-root] [data-model-selection-label]")]
      .find((node) => node.getClientRects().length && !node.closest("[aria-hidden='true']"));
    const selected = codexPlusUsageHost.selection();
    model = (selected?.threadId === thread && selected.model) || text(selection?.dataset.modelSelectionLabel) || catalogModel;
    providerHint = text(selection?.textContent).match(/[\uFF08(]([^\uFF09)]+)[\uFF09)]\s*$/)?.[1] || "";
  }

  async function poll() {
    if (document.hidden || inFlight) return;
    inFlight = true;
    readSelection();
    const polledThread = thread;
    try {
      if (!active) return;
      if ((!model || (!providerHint && !model.includes("/"))) && Date.now() - catalogAt > 5000) {
        catalogAt = Date.now();
        void loadCatalog();
      }
      if (codexPlusUsageState.showRequest && Date.now() - catalogsAt > 15_000) void loadCatalog();
      if (codexPlusUsageState.showRequest && Date.now() - providersAt >= 30_000) void loadProviders();
      if (!polledThread) { status = "idle"; return; }
      const live = await ctx.call("/proxy-status", {}, { timeout: 2500 });
      if (!active || normalizeThread(codexPlusUsageState.threadId) !== polledThread) return;
      if (live?.status !== "ok" || !Array.isArray(live.requests)) throw new Error("Invalid proxy status");
      requests = live.requests.filter(sameThread).sort((a, b) => b.startedAtMs - a.startedAtMs);
      status = "idle";
    } catch (e) {
      if (active && thread === polledThread) {
        requests = [];
        status = "unavailable";
        codexPlusUsageDiagnoseOnce("usage_proxy_failed", e.name, {errorName:e.name});
      }
    } finally {
      inFlight = false;
      if (active) {
        readSelection();
        codexPlusUsageRenderRelay();
        const state = codexPlusUsageState;
        const current = selectedRequest(requests);
        if (thread && (current || state.liveRequest || state.turnClock && !state.turnClock.ended)) {
          state.liveRequest = current ? { ...current, sampledAt: Date.now() } : null;
          remixSampleRequest(state.liveRequest);
          codexPlusUsageRender(codexPlusUsageSnapshot(state.cache.get(thread)));
        }
      }
    }
  }

  const stopPolling = ctx.setInterval(poll, 1000);
  void poll();
  return {
    cached(threadId, expanded = false) {
      if (!active || normalizeThread(threadId) !== thread) return null;
      return describe(expanded);
    },
    dispose() {
      active = false;
      stopPolling();
      billingByProvider.clear();
    },
  };
}
