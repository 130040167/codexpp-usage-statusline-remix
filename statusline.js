  /**
   * Modified from BigPizzaV3/CodexPlusPlus official usage-statusline extension.
   * Original source: https://github.com/BigPizzaV3/CodexPlusPlus/tree/main/assets/extensions/usage-statusline
   * Licensed under AGPL-3.0; see LICENSE. The compact popover UI is a local adaptation.
   */
  /**
   * 输入框下方用量状态栏：解码速度 / 首 token 延迟 / 缓存命中率 / 上下文占用，
   * 以及已完成消息的末次模型调用 token 用量。
   *
   * 缓存和上下文来自 Codex 自己写的 rollout 记录（`event_msg.token_count`），解码速度
   * 来自 Codex++ 的请求日志。首 token 延迟取本轮有效流式请求的算术平均。
   * 缓存命中 = cached_input_tokens / input_tokens，上下文占用 =
   * last_token_usage.total_tokens / model_context_window。这里的 model_context_window
   * 正是 Codex++ 注入 model_catalog_json 后 Codex 认到的每模型窗口，所以按模型配置
   * 窗口的功能会直接反映在这一项上。
   *
   * 状态栏的实时数字走 `/thread-usage-live`，宿主只读文件尾部。消息 token 用量需要
   * 完整 turn 记录，只在进入会话和收到 `turn/completed` 时读取一次 `/thread-usage-history`，
   * 不参与秒级轮询。
   *
   * 节点放进公开插槽 composer.below 给的容器（输入框下方、卡片外）；没有插槽容器时紧跟在
   * 输入卡片（[data-composer-surface-variant]）之后。旧版 Codex 没有这个属性，退回旧类名或输入框所在的 form，
   * 会话 id 退回 Codex++ 认的当前会话，挂不上时写诊断日志（issue #2753）。
   * 节点带 data-codex-plus-ext，扫描调度器会把它排除在
   * 自喂循环之外（issue #1960）。
   *
   * 这是官方拓展包「用量状态栏」的引擎：只用公开接口，后端调用、诊断、当前会话都由 main.js 经
   * codexPlusUsageHost 传进来（ctx.call / codexPlus.currentSession）。
   */
  // 2026-12-12 二创：独立命名空间，保留原版的供应商明细和会话用量口径。
  const codexPlusUsageOwner = "usage-statusline-remix";
  /** main.js 在拓展装上时填好：调清单里声明的路由、写诊断日志、取 Codex++ 认的当前会话 id。 */
  const codexPlusUsageHost = {
    call: () => Promise.reject(new Error("用量状态栏还没装上")),
    compact: () => Promise.reject(new Error("会话压缩接口不可用")),
    relay: () => null,
    selection: () => null,
    toast: () => {},
    diagnose: () => {},
    legacySessionId: () => "",
  };

  const codexPlusUsageStatusLineId = "codex-plus-usage-remix";
  const codexPlusUsageStyleId = "codex-plus-usage-remix-style";
  /** 空闲轮询间隔；最近有 token 事件时切到活跃间隔。 */
  const codexPlusUsageIdleIntervalMs = 5000;
  /** 本轮在跑（最近有事件）时的间隔。 */
  const codexPlusUsageActiveIntervalMs = 1200;
  /** 已经拿到会话、但还没写出第一条 token 事件时的间隔。 */
  const codexPlusUsageWarmupIntervalMs = 2500;
  /** 最近一条 token 事件超过这个时间就认为本轮已经结束，速度值转为淡化显示。 */
  const codexPlusUsageStaleMs = 120000;
  /** 请求总耗时和首字后的采样窗口分别校验。 */
  const codexPlusUsageMinTimingWindowMs = 50;
  const remixMinDecodeMs = 500;
  /** 单路模型流不可能达到这个量级；超过时按整块回放等异常遥测丢弃。 */
  const codexPlusUsageMaxPlausibleTps = 5000;
  /** 完整 turn 用量只在进入会话和完成后刷新；短时间内虚拟滚动重挂载不必整读 rollout。 */
  const codexPlusUsageTurnUsageCacheMs = 300000;
  /** 连续失败到这个次数后停掉轮询，避免桥接不可用时每秒写诊断日志。 */
  const codexPlusUsageFailureLimit = 5;

  const codexPlusUsageState = {
    /** 拓展装着时为 true：观察与轮询只在这期间跑。 */
    running: false,
    timer: 0,
    node: null,
    parts: null,
    threadId: "",
    failures: 0,
    inFlight: false,
    lastFingerprint: "",
    cache: new Map(),
    turnUsage: new Map(),
    turnUsageInFlight: new Map(),
    turnUsageLiveInFlight: new Map(),
    tokenUsage: new Map(),
    turnClock: null,
    liveRequest: null,
    speedScope: "turn",
    charts: {speed:false,cache:false},
    samples: [],
    tokenScope: "session",
    aboveHosts: new Set(),
    above: null,
    compacting: new Set(),
    compactTurns: new Map(),
    observer: null,
    /** 页面里出现过新版 composer 标记后就不再走旧版兜底。 */
    modernDom: false,
    /** 已经写过的诊断原因，每个页面生命周期一条只记一次。 */
    diagnosed: new Set(),
    /** composer.below 插槽给的容器（每个输入框一个），由 main.js 增删。 */
    slotHosts: new Set(),
  };

  function codexPlusUsageVisible(node) {
    if (!node || typeof node.getBoundingClientRect !== "function") return false;
    const rect = node.getBoundingClientRect?.();
    return !!rect && rect.width > 0 && rect.height > 0;
  }

  const codexPlusUsageSvgNs = "http://www.w3.org/2000/svg";

  function codexPlusUsageText() {
    const language = (document.documentElement?.lang || navigator.language || "").toLowerCase();
    return language.startsWith("zh")
      ? {
        speed: (value) => `${value} tok/s`,
        cache: (value) => `缓存命中 ${value}`,
        context: (value) => value,
        turnUsage: (value) => `${value} tokens`,
        aria: "用量状态栏",
        turnUsageTitle: (usage) => [
          `本条消息 ${codexPlusUsageFormatNumber(usage.total)} tokens`,
          `输入 ${codexPlusUsageFormatNumber(usage.input)}`,
          `缓存输入 ${codexPlusUsageFormatNumber(usage.cached)}`,
          `输出 ${codexPlusUsageFormatNumber(usage.output)}`,
          usage.reasoning > 0 ? `推理 ${codexPlusUsageFormatNumber(usage.reasoning)}` : "",
          usage.contextLimit > 0 ? `上下文 ${codexPlusUsageFormatNumber(usage.total)} / ${codexPlusUsageFormatNumber(usage.contextLimit)}` : "",
        ].filter(Boolean).join(" · "),
      }
      : {
        speed: (value) => `${value} tok/s`,
        cache: (value) => `cache hit ${value}`,
        context: (value) => value,
        turnUsage: (value) => `${value} tokens`,
        aria: "Usage status line",
        turnUsageTitle: (usage) => [
          `This message used ${codexPlusUsageFormatNumber(usage.total)} tokens`,
          `input ${codexPlusUsageFormatNumber(usage.input)}`,
          `cached input ${codexPlusUsageFormatNumber(usage.cached)}`,
          `output ${codexPlusUsageFormatNumber(usage.output)}`,
          usage.reasoning > 0 ? `reasoning ${codexPlusUsageFormatNumber(usage.reasoning)}` : "",
          usage.contextLimit > 0 ? `context ${codexPlusUsageFormatNumber(usage.total)} / ${codexPlusUsageFormatNumber(usage.contextLimit)}` : "",
        ].filter(Boolean).join(" · "),
      };
  }

  function codexPlusUsageFormatNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0
      ? Math.round(number).toLocaleString(document.documentElement?.lang || navigator.language || undefined)
      : "--";
  }

  function remixContextK(tokens) {
    return tokens < 1000 ? String(tokens) : `${Number((tokens / 1000).toFixed(1))}K`;
  }

  function codexPlusUsageInstallStyle() {
    if (document.getElementById(codexPlusUsageStyleId)) return;
    const style = document.createElement("style");
    style.id = codexPlusUsageStyleId;
    style.dataset.codexPlusExt = codexPlusUsageOwner;
    style.textContent = `
      .remix-usage{display:flex;align-items:center;justify-content:center;box-sizing:border-box;width:100%;margin:0 auto;font:inherit;font-size:12px;line-height:17px;color:var(--color-token-text-secondary,CanvasText);user-select:none;position:relative;container:remix / inline-size}
      #${codexPlusUsageStatusLineId}{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,2fr) minmax(0,1fr);gap:4px;max-width:408px;margin-top:5px}
      #${codexPlusUsageStatusLineId} .codex-plus-usage-group>button{width:100%;justify-content:center;padding-inline:3px}
      [data-codex-plus-ui-slot="composer.below"]:has(#${codexPlusUsageStatusLineId}:not([data-hidden="true"])) [data-script-key="user:usage-statusline"]{display:none}
      #remix-request{justify-content:flex-end;padding:0 4px 3px}
      #remix-request[hidden]{display:none}
      #remix-request .codex-plus-usage-group{flex:0 1 auto}
      #remix-request .codex-plus-usage-item{gap:8px;min-width:0}
      #remix-request .codex-plus-usage-value{flex:none}
      #remix-request .remix-meta:empty{display:none}
      #remix-request [data-phase="idle"]>button{animation:remix-idle .3s ease 2s forwards}
      #remix-request [data-phase="idle"]>button:is(:hover,:focus-visible,[aria-expanded="true"]){opacity:1!important}
      @keyframes remix-idle{from{opacity:1}to{opacity:.75}}
      @media(prefers-reduced-motion:reduce){#remix-request [data-phase="idle"]>button{animation-duration:0s}}
      .remix-usage .remix-meta,.remix-usage .remix-error{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .remix-usage .remix-meta{color:var(--color-text-secondary,inherit);font-weight:400}
      .remix-usage .remix-error{max-width:34%;color:var(--color-text-danger,#c43c34)}
      .remix-usage [data-pending=true]{color:light-dark(#936200,#ffd05b)}
      .remix-usage .remix-actions{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;border-top:1px solid var(--color-token-border-secondary,#e3e6e9);padding-top:8px}
      .remix-usage .remix-actions button{padding-inline:4px}
      .remix-usage .remix-actions .codex-plus-usage-compact{margin-top:0}
      .remix-usage .remix-limit{display:flex;align-items:center;gap:6px}
      .remix-usage .remix-limit output{margin-left:auto;font-variant-numeric:tabular-nums}
      .remix-usage .remix-limit button{padding:2px;min-height:20px}
      .remix-usage .remix-limit label{cursor:help;color:var(--color-text-secondary,inherit)}
      .remix-usage .remix-limit label:hover{text-decoration:underline dotted;text-underline-offset:3px}
      .remix-usage [data-usage="context"] .codex-plus-usage-popover-title{gap:5px}
      .remix-usage [data-usage="context"] .codex-plus-usage-title-value{margin-left:auto}
      .remix-usage .remix-pending{font:inherit;font-weight:400;font-variant-numeric:tabular-nums;white-space:nowrap}
      .remix-usage .remix-other{display:none}
      [data-codex-plus-ui-slot="composer.below"]:has([data-script-key="user:usage-statusline"] #codex-plus-usage-statusline) .remix-usage .remix-other{display:block;color:light-dark(#936200,#ffd05b);cursor:help}
      .remix-usage .remix-window{font-variant-numeric:tabular-nums}
      /* 插槽已经提供上间距，迁入时不能再叠一份，否则输入框会向上跳 6px。 */
      [data-codex-plus-ui-slot="composer.below"] #${codexPlusUsageStatusLineId}{margin-top:0}
      #${codexPlusUsageStatusLineId}[data-hidden="true"]{display:none}
      .remix-usage .codex-plus-usage-group{position:relative;display:flex;flex:1 0 auto;justify-content:center;max-width:100%}
      .remix-usage .codex-plus-usage-compact{justify-content:center;margin-top:3px}
      .remix-usage .codex-plus-usage-compact:disabled{opacity:.45;cursor:default}
      .remix-usage .codex-plus-usage-auto{display:grid;gap:5px;padding:2px 0 5px}
      .remix-usage .codex-plus-usage-auto label{align-items:center;padding:2px 0}
      #remix-threshold{--accent:light-dark(#638f8d,#9cc5bf);appearance:none;display:block;width:100%;height:24px;margin:0 0 3px;padding:0;border:0;background:none;cursor:pointer}
      #remix-threshold[hidden]{display:none}
      #remix-threshold::-webkit-slider-runnable-track{height:4px;border-radius:4px;background:linear-gradient(to right,light-dark(#a6d6bc,#a0cdb6),light-dark(#80b7b8,#8bbabe)) left center / var(--usage-context-fill) 100% no-repeat,color-mix(in srgb,CanvasText 12%,Canvas)}
      #remix-threshold::-webkit-slider-thumb{appearance:none;width:14px;height:14px;margin-top:-5px;border:1px solid #709b953d;border-radius:50%;background:#fcfffe;box-shadow:0 1px 4px #24454030;transition:box-shadow .15s,transform .15s}
      #remix-threshold:is(:hover,:focus-visible)::-webkit-slider-thumb{box-shadow:0 1px 4px #0003,0 0 0 4px color-mix(in srgb,var(--accent) 16%,transparent)}
      #remix-threshold:active::-webkit-slider-thumb{transform:scale(1.1)}
      #remix-threshold:focus-visible{outline:2px solid var(--accent);outline-offset:1px;border-radius:4px}
      .remix-usage [data-usage="relay"].codex-plus-usage-group{min-width:0}
      .remix-usage [data-usage="relay"] .codex-plus-usage-popover{right:0;left:auto}
      .remix-usage [data-usage="relay"] .codex-plus-usage-row span{flex:none}
      .remix-usage [data-usage="relay"] .codex-plus-usage-row strong{min-width:0;overflow-wrap:anywhere}
      .remix-usage .codex-plus-usage-relay-dot{width:7px;height:7px;border-radius:50%;flex:none;background:#8b8f96}
      .remix-usage [data-phase="requesting"] .codex-plus-usage-relay-dot{background:#f59e0b}
      .remix-usage [data-phase="waiting"] .codex-plus-usage-relay-dot{background:#60a5fa}
      .remix-usage [data-phase="retrying"] .codex-plus-usage-relay-dot{background:#f97316}
      .remix-usage [data-phase="generating"] .codex-plus-usage-relay-dot{background:#16a34a}
      .remix-usage [data-phase="unavailable"] .codex-plus-usage-relay-dot{background:#dc2626}
      .remix-usage .codex-plus-usage-item{display:inline-flex;align-items:center;gap:5px;max-width:100%;min-height:25px;padding:2px 8px;border:1px solid transparent;border-radius:5px;background:transparent;color:inherit;font:inherit;line-height:17px;white-space:nowrap;font-variant-numeric:tabular-nums;cursor:pointer;transition:background-color .15s,border-color .15s}
      .remix-usage .codex-plus-usage-item:hover,.remix-usage .codex-plus-usage-item[aria-expanded="true"]{border-color:var(--color-token-border-secondary,color-mix(in srgb,CanvasText 14%,Canvas));background:var(--color-token-bg-secondary,color-mix(in srgb,CanvasText 6%,Canvas))}
      .remix-usage .codex-plus-usage-item:focus-visible{outline:2px solid #6688ef;outline-offset:1px}
      .remix-usage .codex-plus-usage-value{font-weight:550}
      .remix-usage .codex-plus-usage-item svg{flex:0 0 auto;color:color-mix(in srgb,CanvasText 62%,transparent)}
      .remix-usage .codex-plus-usage-separator{color:#9aa2ad}
      .remix-usage .codex-plus-usage-popover{position:absolute;z-index:1000;bottom:calc(100% + 8px);left:0;width:270px;max-width:calc(100vw - 24px);max-height:calc(100dvh - 24px);overflow:auto;padding:14px 15px 11px;border:1px solid var(--color-token-border-secondary,color-mix(in srgb,CanvasText 14%,Canvas));border-radius:8px;background:var(--color-token-bg-primary,Canvas);box-shadow:0 8px 24px rgba(20,27,35,.12);color:var(--color-token-text-primary,CanvasText);white-space:normal;font:inherit;text-align:left}
      .remix-usage .codex-plus-usage-group[data-usage="cache"] .codex-plus-usage-popover{left:50%;transform:translateX(-50%)}
      .remix-usage .codex-plus-usage-group[data-usage="context"] .codex-plus-usage-popover{right:0;left:auto}
      .remix-usage .codex-plus-usage-popover{box-sizing:border-box;width:302px;overscroll-behavior:contain}
      @container remix (max-width:399px){
        .remix-usage .codex-plus-usage-group[data-usage]{position:static}
        .remix-usage .codex-plus-usage-group[data-usage] .codex-plus-usage-popover{box-sizing:border-box;left:50%;right:auto;width:302px;max-width:calc(100% - 12px);transform:translateX(-50%)}
        .remix-usage .codex-plus-usage-group>.codex-plus-usage-item{padding-inline:2px;gap:3px}
        .remix-usage .remix-cache-label{display:none}
      }
      @container remix (max-width:370px){
        .remix-usage .codex-plus-usage-group>.codex-plus-usage-item{font-size:11px}
        .remix-usage .codex-plus-usage-group:not([data-usage=context])>.codex-plus-usage-item svg{display:none}
        .remix-usage .codex-plus-usage-group>.codex-plus-usage-item[data-usage=context]{flex-wrap:wrap;justify-content:center;row-gap:0}
      }
      @container remix (max-width:335px){
        .remix-usage [data-usage=cache]>.codex-plus-usage-item{flex-wrap:wrap;justify-content:center;row-gap:0}
        .remix-usage .codex-plus-usage-separator{display:none}
        .remix-usage [data-usage=speed]>.codex-plus-usage-item{white-space:normal}
      }
      .remix-usage .codex-plus-usage-popover[hidden]{display:none}
      ${remixViewStyle}
      .remix-usage .codex-plus-usage-scope{position:relative;display:grid;grid-template-columns:repeat(var(--scopes),minmax(0,1fr));isolation:isolate;gap:0;margin:0 0 10px;padding:3px;border-radius:6px;background:color-mix(in srgb,CanvasText 6%,Canvas)}
      .remix-usage .codex-plus-usage-scope::before{content:"";position:absolute;z-index:-1;top:3px;bottom:3px;left:3px;width:calc((100% - 6px)/var(--scopes));border-radius:4px;background:var(--color-token-bg-primary,Canvas);box-shadow:0 1px 3px #00000016;transform:translateX(calc(var(--usage-scope-index,0)*100%));transition:transform .18s ease}
      .remix-usage .codex-plus-usage-scope button{min-width:0;min-height:29px;padding:4px 2px;border:0;background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer;opacity:.65}
      .remix-usage .codex-plus-usage-scope button[aria-checked="true"]{opacity:1;font-weight:600}
      .remix-usage .codex-plus-usage-scope button:focus-visible{outline:2px solid #6688ef;outline-offset:-2px;border-radius:4px}
      @media(prefers-reduced-motion:reduce){.remix-usage .codex-plus-usage-scope::before{transition:none}}
      .remix-usage .codex-plus-usage-popover-title{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:0 0 8px;font-size:13px;font-weight:500;color:var(--color-token-text-primary,CanvasText)}
      .remix-usage .codex-plus-usage-title-label{display:inline-flex;align-items:center;gap:6px;min-width:0}
      .remix-usage .codex-plus-usage-title-label svg{width:14px;height:14px;flex:none}
      .remix-usage .codex-plus-usage-title-value{font-variant-numeric:tabular-nums;text-align:right}
      .remix-usage .codex-plus-usage-title-rule{margin-bottom:10px;border-top:1px solid var(--color-token-border-secondary,#e3e6e9)}
      .remix-usage .codex-plus-usage-row{display:flex;justify-content:space-between;gap:16px;padding:4px 0;color:color-mix(in srgb,CanvasText 68%,transparent);font-size:12px}
      .remix-usage [hidden]{display:none!important}
      .remix-usage button:disabled{cursor:default;opacity:.48}
      .remix-usage .codex-plus-usage-row strong{color:var(--color-token-text-primary,CanvasText);font-weight:500;font-variant-numeric:tabular-nums;text-align:right}
      .turn-action-controls>[data-remix-turn-usage]{display:inline-flex;align-items:center;min-height:20px;margin-left:6px;color:var(--color-token-text-tertiary,rgba(180,180,190,.86));font-size:12px;line-height:17px;font-variant-numeric:tabular-nums;white-space:nowrap;user-select:none}
    `;
    document.head?.appendChild(style);
  }

  /** 描边图标，尺寸与颜色都跟随文字，避免在浅色主题下露白。 */
  function codexPlusUsageIcon(shapes) {
    const svg = document.createElementNS(codexPlusUsageSvgNs, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("width", "13");
    svg.setAttribute("height", "13");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.4");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    const created = shapes.map((shape) => {
      const node = document.createElementNS(codexPlusUsageSvgNs, shape.tag);
      Object.entries(shape.attrs).forEach(([key, value]) => node.setAttribute(key, value));
      svg.appendChild(node);
      return node;
    });
    return { svg, created };
  }

  /** 上下文用进度环，环长 2πr；r=6 时周长约 37.7。 */
  const codexPlusUsageRingCircumference = 37.7;

  function codexPlusUsageRingIcon() {
    const icon = codexPlusUsageIcon([
      { tag: "circle", attrs: { cx: "8", cy: "8", r: "6", "stroke-opacity": ".3" } },
      { tag: "circle", attrs: { cx: "8", cy: "8", r: "6", "stroke-dasharray": `0 ${codexPlusUsageRingCircumference}`, transform: "rotate(-90 8 8)" } },
    ]);
    return { svg: icon.svg, ring: icon.created[1] };
  }

  function codexPlusUsageItem(node, key, label, icon) {
    const group = document.createElement("div");
    group.className = "codex-plus-usage-group";
    group.dataset.usage = key;
    const item = document.createElement("button");
    item.type = "button";
    item.className = "codex-plus-usage-item";
    item.dataset.usage = key;
    item.setAttribute("aria-expanded", "false");
    item.setAttribute("aria-label", label);
    item.appendChild(icon);
    const value = document.createElement("span");
    value.className = "codex-plus-usage-value";
    value.textContent = "--";
    item.appendChild(value);
    const popover = document.createElement("div");
    popover.className = "codex-plus-usage-popover";
    popover.id = `${codexPlusUsageStatusLineId}-${key}-details`;
    item.setAttribute("aria-controls", popover.id);
    popover.hidden = true;
    popover.setAttribute("role", "dialog");
    const title = document.createElement(key === "relay" ? "div" : "button");
    title.className = "codex-plus-usage-popover-title";
    title.id = `${popover.id}-title`;
    popover.setAttribute("aria-labelledby", title.id);
    const titleLabel = document.createElement("span");
    titleLabel.className = "codex-plus-usage-title-label";
    const titleIcon = icon.cloneNode(true);
    titleIcon.setAttribute("aria-hidden", "true");
    const titleText = document.createElement("span");
    titleText.textContent = label;
    titleLabel.append(titleIcon, titleText);
    const titleValue = document.createElement("span");
    titleValue.className = "codex-plus-usage-title-value";
    title.append(titleLabel, titleValue);
    const rule = document.createElement("div");
    rule.className = "codex-plus-usage-title-rule";
    rule.setAttribute("aria-hidden", "true");
    popover.append(title, rule);
    group.append(item, popover);
    node.appendChild(group);
    return { group, item, value, label, popover, title, titleLabel: titleText, titleIcon, titleValue };
  }

  function codexPlusUsagePopoverRow(popover, label) {
    const row = document.createElement("div");
    row.className = "codex-plus-usage-row";
    const name = document.createElement("span");
    name.textContent = label;
    const value = document.createElement("strong");
    value.textContent = "--";
    row.append(name, value);
    popover.appendChild(row);
    return value;
  }

  function codexPlusUsageOpenPopover(node, key) {
    for (const group of [...node.children, ...codexPlusUsageState.above.children]) {
      const button = group.querySelector(".codex-plus-usage-item");
      const popover = group.querySelector(".codex-plus-usage-popover");
      const open = group.dataset.usage === key && popover.hidden;
      if (popover.hidden === !open) continue;
      popover.hidden = !open;
      if (open && codexPlusUsageState.parts[key].trend) remixOpenTrend(codexPlusUsageState.parts[key]);
      if (open && key === "relay") codexPlusUsageRenderRelay();
      if (open && key === "speed") {
        remixRenderTurnTime();
        if (!codexPlusUsageState.turnClock?.ended) void remixRestoreTurnTime(codexPlusUsageState.threadId);
      }
      button.setAttribute("aria-expanded", String(open));
    }
  }

  /** DOM 只建一次；之后每轮只改文本与环长，避免每秒重建节点触发扫描。 */
  function codexPlusUsageBuild(node) {
    node.textContent = "";
    const ring = codexPlusUsageRingIcon();
    const parts = {
      speed: codexPlusUsageItem(node, "speed", "speed", codexPlusUsageIcon([
        { tag: "path", attrs: { d: "M2 12.5a6 6 0 0 1 12 0" } },
        { tag: "path", attrs: { d: "M8 12.5 10.8 8.6" } },
      ]).svg),
      cache: codexPlusUsageItem(node, "cache", "cache", codexPlusUsageIcon([
        { tag: "path", attrs: { d: "M8 2.2c2.5 0 4.5.8 4.5 1.8S10.5 5.8 8 5.8 3.5 5 3.5 4 5.5 2.2 8 2.2Z" } },
        { tag: "path", attrs: { d: "M3.5 4v8c0 1 2 1.8 4.5 1.8s4.5-.8 4.5-1.8V4" } },
        { tag: "path", attrs: { d: "M3.5 8c0 1 2 1.8 4.5 1.8S12.5 9 12.5 8" } },
      ]).svg),
      context: codexPlusUsageItem(node, "context", "context", ring.svg),
      ring: ring.ring,
    };
    const relayDot = document.createElement("span");
    relayDot.className = "codex-plus-usage-relay-dot";
    parts.relay = codexPlusUsageItem(codexPlusUsageState.above, "relay", "模型状态", relayDot);
    parts.relay.meta = document.createElement("span");
    parts.relay.meta.className = "remix-meta";
    parts.relay.error = document.createElement("span");
    parts.relay.error.className = "remix-error";
    parts.relay.item.append(parts.relay.meta,parts.relay.error);
    parts.relay.popoverRows = Object.fromEntries([
      ["provider", "供应商名称"], ["model", "模型名称"], ["endpoint", "接入端点"],
      ["first", "本次首字延迟"], ["multiplier", "分组倍率"], ["balance", "当前余额"],
    ].map(([key, label]) => [key, codexPlusUsagePopoverRow(parts.relay.popover, label)]));
    parts.speed.popover.setAttribute("aria-label", "会话统计");
    parts.speed.titleLabel.textContent = "会话统计";
    parts.speed.popoverRows = {
      duration: codexPlusUsagePopoverRow(parts.speed.popover, "本轮耗时"),
      ttft: codexPlusUsagePopoverRow(parts.speed.popover, "平均首字延迟"),
      callTps: codexPlusUsagePopoverRow(parts.speed.popover, "模型调用速度"),
      throughput: codexPlusUsagePopoverRow(parts.speed.popover, "本轮输出吞吐"),
    };
    remixBuildView(parts.speed,"speed");
    parts.cache.popoverRows = {
      hit: codexPlusUsagePopoverRow(parts.cache.popover, "缓存命中"),
      input: codexPlusUsagePopoverRow(parts.cache.popover, "未缓存输入"),
      cached: codexPlusUsagePopoverRow(parts.cache.popover, "缓存读取"),
      output: codexPlusUsagePopoverRow(parts.cache.popover, "输出"),
    };
    remixBuildView(parts.cache,"cache");
    parts.cache.separator = document.createElement("span");
    parts.cache.separator.className = "codex-plus-usage-separator";
    parts.cache.separator.textContent = "·";
    parts.cache.amount = document.createElement("span");
    parts.cache.amount.className = "codex-plus-usage-value";
    parts.cache.item.insertBefore(parts.cache.separator, parts.cache.value);
    parts.cache.item.insertBefore(parts.cache.amount, parts.cache.separator);

    parts.context.titleLabel.textContent = "上下文占用";
    parts.cache.hit = document.createElement("span");
    parts.cache.value.innerHTML = '<span class="remix-cache-label">缓存命中 </span>';
    parts.cache.value.append(parts.cache.hit);
    parts.context.window = document.createElement("span");
    parts.context.window.className = "remix-window";
    parts.context.item.append(parts.context.window);
    parts.context.pending = document.createElement("span");
    parts.context.pending.className = "remix-pending";
    parts.context.pending.dataset.pending = "true";
    parts.context.title.append(parts.context.pending);
    parts.context.reasoning = codexPlusUsagePopoverRow(parts.context.popover,"历史推理估算");
    parts.context.extra = codexPlusUsagePopoverRow(parts.context.popover,"尚未计入的新增内容");
    parts.context.threshold = buildRemixThreshold(parts.context);

    const compact = document.createElement("button");
    compact.type = "button";
    compact.className = "codex-plus-usage-item codex-plus-usage-compact";
    compact.title = "压缩当前上下文 (/compact)";
    compact.setAttribute("aria-label", compact.title);
    compact.appendChild(codexPlusUsageIcon([
      { tag: "path", attrs: { d: "M3 3l4 4M3 7h4V3m6 10-4-4m0 4V9h4" } },
    ]).svg);
    compact.append("立即压缩");
    compact.addEventListener("click", () => {
      const threadId = codexPlusUsageState.threadId;
      if (!node.isConnected || !threadId || compact.disabled) return;
      codexPlusUsageState.compactTurns.delete(threadId);
      void codexPlusUsageCompact(threadId);
    });
    parts.context.compact = compact;
    const actions = document.createElement("div");
    actions.className = "remix-actions";
    const edit = parts.context.edit = document.createElement("button");
    edit.className = "codex-plus-usage-item";
    edit.type = "button";
    edit.setAttribute("aria-haspopup","dialog");
    edit.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497zM15 5l4 4"/></svg>调节上下文';
    edit.onclick = () => {
      codexPlusUsageOpenPopover(node, "");
      codexPlusUsageHost.edit(parts.context.item);
    };
    actions.append(compact,edit);
    parts.context.popover.append(actions);
    remixBuildView(parts.context,"context");
    const inside = target => node.contains(target) || codexPlusUsageState.above.contains(target);

    const clickHandler = (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const scopeButton = target?.closest(".codex-plus-usage-scope button");
      if (scopeButton && node.contains(scopeButton)) {
        remixSelectScope(scopeButton);
        return;
      }
      const button = target?.closest(".codex-plus-usage-item[data-usage]");
      if (button && inside(button)) {
        event.preventDefault();
        codexPlusUsageOpenPopover(node, button.dataset.usage);
      } else if (!inside(event.target)) {
        codexPlusUsageOpenPopover(node, "");
      }
    };
    const keyHandler = (event) => {
      if (event.key === "Escape") {
        const open = [parts.speed, parts.cache, parts.context, parts.relay].find(p => !p.popover.hidden);
        if (!open) return;
        event.stopPropagation();
        event.preventDefault();
        codexPlusUsageOpenPopover(node, "");
        open.item.focus({preventScroll:true});
        return;
      }
      if (inside(event.target)) event.stopPropagation();
      const target = event.target instanceof Element ? event.target : null;
      if (target?.matches(".remix-plot") && node.contains(target)) {
        if (["ArrowLeft","ArrowRight","Home","End"].includes(event.key)) {
          event.preventDefault();
          parts[target.closest("[data-usage]").dataset.usage].step(event.key);
        }
        return;
      }
      if (!target?.matches(".codex-plus-usage-scope button") || !node.contains(target)) return;
      const keys = parts[target.closest("[data-usage]").dataset.usage].scopeButtons;
      let index = keys.indexOf(target);
      if (event.key === "ArrowRight" || event.key === "ArrowDown") index = (index + 1) % keys.length;
      else if (event.key === "ArrowLeft" || event.key === "ArrowUp") index = (index + keys.length - 1) % keys.length;
      else if (event.key === "Home") index = 0;
      else if (event.key === "End") index = keys.length - 1;
      else return;
      event.preventDefault();
      remixSelectScope(keys[index]);
      keys[index].focus({preventScroll:true});
    };
    document.addEventListener("click", clickHandler);
    const dismiss = event => {
      if (event.type === "blur" || !inside(event.target)) codexPlusUsageOpenPopover(node,"");
    };
    const resize = () => {
      for (const part of [parts.speed,parts.cache,parts.context]) {
        if (!part.popover.hidden) remixFitTrend(part);
      }
    };
    window.addEventListener("resize",resize);
    window.addEventListener("blur",dismiss);
    document.addEventListener("focusin",dismiss);
    window.addEventListener("keydown", keyHandler, true);
    parts.cleanup = () => {
      document.removeEventListener("click", clickHandler);
      window.removeEventListener("blur",dismiss);
      document.removeEventListener("focusin",dismiss);
      window.removeEventListener("resize",resize);
      window.removeEventListener("keydown", keyHandler, true);
    };
    codexPlusUsageState.parts = parts;
    codexPlusUsageRenderRelay();
    return parts;
  }

  function remixThreshold(selection) {
    if (!selection?.threadId || selection.threadId !== codexPlusUsageState.threadId) return null;
    const size = selection.config.model_context_window;
    // Codex 按总上下文自动压缩时，即使配置更大也只取窗口的 90%。
    const limit = Math.min(selection.config.model_auto_compact_token_limit, Math.floor(size * 9 / 10));
    if (!(size > 0 && limit > 0)) return null;
    const key = `compact:${selection.threadId}:${selection.model}`;
    const percent = codexPlusUsageHost.storage.get(key);
    const custom = Number.isInteger(percent) && percent > 0 && Math.round(size * percent / 100) < limit;
    return { key, size, limit, custom, percent: custom ? percent : limit * 100 / size,
      tokens: custom ? Math.round(size * percent / 100) : limit };
  }

  function buildRemixThreshold(part) {
    const {popover} = part;
    const panel = document.createElement("div");
    panel.className = "codex-plus-usage-auto";
    const help = "按配置窗口计算，最高为 Codex++ 设置与窗口 90% 中的较低值。调低仅对本会话当前模型生效，正常结束一轮后提前压缩，不能推迟原生压缩。";
    panel.innerHTML = `<div class="remix-limit"><label for="remix-threshold">自动压缩阈值</label>
      <span class="remix-other" title="原用量栏仍在运行，可能按其阈值提前压缩。" role="img" aria-label="原用量栏也可能提前压缩"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 8v4m0 4h.01"/></svg></span>
      <output for="remix-threshold"></output>
      <button type="button" class="codex-plus-usage-item" title="恢复 Codex++ 默认阈值" aria-label="恢复 Codex++ 默认阈值"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 1 2.6 6.4M3 6v6h6"/></svg></button></div>
      <input id="remix-threshold" type="range" min="1" step="1">`;
    popover.append(panel);
    const input = panel.querySelector("input");
    const output = panel.querySelector("output");
    const reset = panel.querySelector("button");
    input.setAttribute("aria-description",help);
    panel.querySelector("label").title = help;
    let setting, draftKey;
    function paint(percent, tokens, custom) {
      output.textContent = `${Number(percent.toFixed(2))}% · ${remixContextK(tokens)}`;
      part.limitLine = {tokens,size:setting.size,label:output.textContent};
      output.title = `${custom ? "仅本会话" : "跟随 Codex++"} · ${codexPlusUsageFormatNumber(tokens)} / ${codexPlusUsageFormatNumber(setting.size)} tokens\n${help}`;
      input.setAttribute("aria-valuetext",output.textContent);
      input.style.setProperty("--usage-context-fill", `${100 * (input.valueAsNumber - 1) / Math.max(1, Number(input.max) - 1)}%`);
    }
    input.oninput = () => {
      draftKey = setting.key;
      const tokens = Math.round(setting.size * input.valueAsNumber / 100);
      if (tokens >= setting.limit) paint(setting.limit * 100 / setting.size, setting.limit, false);
      else paint(input.valueAsNumber, tokens, true);
      if (!part.trend.hidden) remixDrawTrend(part,null,codexPlusUsageState.tokenUsage.get(codexPlusUsageState.threadId));
    };
    function save(percent) {
      const latest = remixThreshold(codexPlusUsageHost.selection());
      draftKey = null;
      if (!latest || latest.key !== setting?.key || latest.size !== setting.size || latest.limit !== setting.limit) return;
      if (percent && Math.round(latest.size * percent / 100) < latest.limit) codexPlusUsageHost.storage.set(latest.key,percent);
      else codexPlusUsageHost.storage.remove(latest.key);
      codexPlusUsageState.lastFingerprint = "";
      codexPlusUsageRender(codexPlusUsageSnapshot(codexPlusUsageState.cache.get(codexPlusUsageState.threadId)));
    }
    input.onchange = () => { if (draftKey === setting?.key) save(input.valueAsNumber); };
    reset.onclick = () => save(null);
    return (next) => {
      if (draftKey && draftKey === next?.key && setting.size === next.size && setting.limit === next.limit) return;
      draftKey = null;
      setting = next;
      reset.disabled = !next?.custom;
      input.disabled = !next || next.limit <= next.size / 100;
      if (!next) {
        part.limitLine = null;
        output.textContent = "--";
        output.title = "当前模型未提供会话阈值";
        input.hidden = true;
        return;
      }
      input.hidden = false;
      input.max = String(Math.max(1,Math.ceil(next.limit * 100 / next.size)));
      input.value = next.custom ? String(next.percent) : input.max;
      paint(next.percent,next.tokens,next.custom);
    };
  }

  function codexPlusUsageRenderRelay() {
    const state = codexPlusUsageState;
    if (!state.showRequest) return;
    const relay = state.parts?.relay;
    if (!relay) return;
    const view = codexPlusUsageHost.relay(state.threadId, !relay.popover.hidden);
    const phase = view?.phase || (state.threadId ? "loading" : "idle");
    const status = view?.label || (state.threadId ? "正在同步" : "空闲");
    const label = [[status,view?.detail,view?.error].filter(Boolean).join(" "),view?.parallel].filter(Boolean).join("\n");
    const set = (node, value) => { if (node.textContent !== value) node.textContent = value; };
    if (relay.group.dataset.relayLinked !== String(!!view)) relay.group.dataset.relayLinked = String(!!view);
    if (relay.group.dataset.phase !== phase) relay.group.dataset.phase = phase;
    if (relay.item.title !== label) {
      relay.item.title = label;
      relay.item.setAttribute("aria-label", view ? `模型状态，${label}` : label);
    }
    set(relay.value, status);
    set(relay.titleValue, status);
    set(relay.meta, view?.detail || "");
    set(relay.error, view?.error || "");
    if (relay.error.hidden !== !view?.error) relay.error.hidden = !view?.error;
    const firstRow = relay.popoverRows.first.parentElement;
    const endpoint = relay.popoverRows.endpoint;
    const hint = view?.endpointHint || "";
    if (endpoint.title !== hint) endpoint.title = hint;
    if (firstRow.hidden !== !view?.first) firstRow.hidden = !view?.first;
    for (const [key, node] of Object.entries(relay.popoverRows)) set(node, view?.[key] || "--");
  }

  /** 当前版本 Codex（26.825 起）的输入卡片。 */
  const codexPlusUsageCardSelector = "[data-composer-surface-variant]";
  /**
   * 旧版 Codex 的输入卡片（issue #2753）：26.825 之前没有 data-composer-surface-variant，
   * 卡片是 `.composer-surface-chrome`，或带 CSS Modules 类名 `_ComposerLayoutRoot_` 的容器，
   * 和 Dream Skin 选择器契约里 composer-chrome 的几代写法一致。Intel Mac 拿不到新版
   * Codex（新版只发 arm64），只能停在旧版，所以这条兜底在 macOS 上最常用到。
   */
  const codexPlusUsageLegacyCardSelector = '.composer-surface-chrome, [class*="_ComposerLayoutRoot_"]';
  const codexPlusUsageEditorSelector = '.ProseMirror[contenteditable="true"], textarea:not(:disabled):not([readonly]), [role="textbox"][contenteditable="true"]';
  /** 同一页面生命周期内诊断事件的上限，避免 DOM 反复变化时刷屏。 */
  const codexPlusUsageDiagnosticLimit = 8;

  /**
   * 找输入卡片，返回 `{ card, source }`；source 记录走的是哪条路径，写进诊断日志。
   *
   * 旧版兜底只在页面从没出现过新版输入卡片标记时启用：新版 Codex 停在设置页等没有 composer 的
   * 页面时，不能把别处的 form 当成输入框。
   *
   * 「新版」只认 data-composer-surface-variant：部分旧版 Codex 已经有 data-codex-composer-root，
   * 却还没有新版卡片标记（#2753 的 Intel Mac 日志：composerRoot=1、surfaceVariant=0），
   * 把根标记也算作新版会让旧版永远走不到兜底。
   */
  function codexPlusUsageComposerCard() {
    let fallback = null;
    for (const card of document.querySelectorAll(codexPlusUsageCardSelector)) {
      if (!codexPlusUsageVisible(card) || card.closest('[data-codex-plus-ext]')) continue;
      fallback = card;
      // 首页可能同时挂着多个 composer 外壳；带真实输入框的那个才是当前会话。
      if (card.querySelector(codexPlusUsageEditorSelector)) return { card, source: "surface-variant" };
    }
    if (fallback) return { card: fallback, source: "surface-variant" };
    if (!codexPlusUsageState.modernDom && document.querySelector(codexPlusUsageCardSelector)) {
      codexPlusUsageState.modernDom = true;
    }
    if (codexPlusUsageState.modernDom) return null;
    for (const card of document.querySelectorAll(codexPlusUsageLegacyCardSelector)) {
      if (!codexPlusUsageVisible(card) || card.closest('[data-codex-plus-ext]')) continue;
      // 旧版类名也可能挂在装饰容器上，必须真的包着输入框才算。
      if (card.querySelector(codexPlusUsageEditorSelector)) return { card, source: "legacy-chrome" };
    }
    // 有 composer 根标记、没有旧类名的过渡版本：根节点包着输入框时就挂在根上。
    for (const card of document.querySelectorAll("[data-codex-composer-root]")) {
      if (!codexPlusUsageVisible(card) || card.closest('[data-codex-plus-ext]')) continue;
      if (card.querySelector(codexPlusUsageEditorSelector)) return { card, source: "composer-root" };
    }
    // 类名也对不上时按输入框本身找：取 ProseMirror 所在的 form。
    for (const editor of document.querySelectorAll('.ProseMirror[contenteditable="true"]')) {
      if (!codexPlusUsageVisible(editor) || editor.closest('[data-codex-plus-ext], [role="dialog"]')) continue;
      const form = editor.closest("form");
      if (form && codexPlusUsageVisible(form)) return { card: form, source: "editor-form" };
    }
    return null;
  }

  function codexPlusUsageValidThreadId(value) {
    const id = String(value || "").replace(/^local:/, "").trim();
    if (!id || id === "__proto__" || id === "prototype" || id === "constructor") return "";
    return /^[A-Za-z0-9_.-]{8,128}$/.test(id) ? id : "";
  }

  /**
   * 新版 Codex 的侧边栏当前行可能晚一拍更新，Codex++ 的当前会话也可能短暂保留旧值。
   * 可见 assistant 自己的 conversation id 是当前对话最直接的标识。
   */
  function codexPlusUsageVisibleConversationId() {
    const nodes = [...(document.querySelectorAll?.("[data-response-annotation-conversation]") || [])]
      .filter((node) => codexPlusUsageVisible(node))
      .reverse();
    for (const node of nodes) {
      const id = codexPlusUsageValidThreadId(node.getAttribute("data-response-annotation-conversation"));
      if (id) return id;
    }
    return "";
  }

  /**
   * 旧版 Codex 的当前会话：Codex++ 认的当前会话（侧边栏当前行 + 地址栏，删除 / 导出也靠它），
   * 由 main.js 经 codexPlus.currentSession() 提供。
   */
  function codexPlusUsageLegacyThreadId() {
    try {
      return String(codexPlusUsageHost.legacySessionId() || "");
    } catch (_) {
      return "";
    }
  }

  /**
   * 当前会话，返回 `{ id, source, reason, placement }`；拿不到 id 时 reason 说明原因。
   *
   * `[data-above-composer-conversation-id]` 是 Codex 自己挂在 composer 上的会话标识，
   * 比侧边栏选中行更贴近「这个输入框属于哪个会话」。侧边栏只作兜底，而且**只在
   * placement=thread 时用**：首页/新会话草稿的 composer 是 placement=home，此时侧边栏
   * 仍选中着上一个 thread，兜底会把上一个会话的读数挂到新会话上。
   * 新会话草稿的 id 形如 `local:client-new-thread:<uuid>`，还没有 rollout，直接当作无会话。
   *
   * 旧版 Codex 的 composer 上既没有 data-codex-composer-root / data-composer-placement，
   * 也没有会话标识（issue #2753），这时 placement 为空，退回侧边栏当前行 + 地址栏。
   */
  function codexPlusUsageResolveThread(card) {
    const none = (reason, placement = "") => ({ id: "", source: "", reason, placement });
    if (!card) return none("no-card");
    const composerRoot = card.closest?.("[data-codex-composer-root]") || null;
    const placement = String(composerRoot?.getAttribute("data-composer-placement") || "");
    const fromComposer = composerRoot
      ?.querySelector("[data-above-composer-conversation-id]")
      ?.getAttribute("data-above-composer-conversation-id");
    if (fromComposer) {
      const id = codexPlusUsageValidThreadId(fromComposer);
      if (id) return { id, source: "composer", reason: "", placement };
      return none(/client-new-thread:/i.test(fromComposer) ? "draft" : "invalid-id", placement);
    }
    if (!placement || placement === "thread") {
      const fromVisibleAssistant = codexPlusUsageVisibleConversationId();
      if (fromVisibleAssistant) {
        return { id: fromVisibleAssistant, source: "visible-assistant", reason: "", placement };
      }
    }
    if (placement === "home") return none("home", placement);
    if (placement === "thread") {
      const fromSidebar = codexPlusUsageValidThreadId(document
        .querySelector('[data-app-action-sidebar-thread-selected="true"][data-app-action-sidebar-thread-id]')
        ?.getAttribute("data-app-action-sidebar-thread-id"));
      if (fromSidebar) return { id: fromSidebar, source: "sidebar", reason: "", placement };
    } else if (placement) {
      // 其它显式 placement（侧边对话等）不认侧边栏，和原来的行为一致。
      return none("other-placement", placement.slice(0, 32));
    }
    const legacy = codexPlusUsageValidThreadId(codexPlusUsageLegacyThreadId());
    if (legacy) return { id: legacy, source: "legacy", reason: "", placement };
    return none("no-thread-id", placement);
  }

  function codexPlusUsageThreadId(card) {
    return codexPlusUsageResolveThread(card).id;
  }

  /** 同一原因每个页面生命周期只记一次。 */
  function codexPlusUsageDiagnoseOnce(event, key, detail) {
    const seen = codexPlusUsageState.diagnosed;
    const fullKey = `${event}:${key}`;
    if (seen.has(fullKey) || seen.size >= codexPlusUsageDiagnosticLimit) return;
    seen.add(fullKey);
    try {
      Promise.resolve(codexPlusUsageHost.diagnose(event, detail)).catch(() => {});
    } catch (_) {
      // 诊断失败不能影响状态栏本身。
    }
  }

  /** 挂载失败时的 DOM 快照：只记数量和布尔值，不记会话 id 与内容。 */
  function codexPlusUsageDomProbe() {
    const count = (selector) => {
      try {
        return document.querySelectorAll(selector).length;
      } catch (_) {
        return -1;
      }
    };
    return {
      surfaceVariant: count(codexPlusUsageCardSelector),
      composerRoot: count("[data-codex-composer-root]"),
      conversationMarker: count("[data-above-composer-conversation-id]"),
      legacyChrome: count(".composer-surface-chrome"),
      layoutRoot: count('[class*="_ComposerLayoutRoot_"]'),
      editors: count('.ProseMirror[contenteditable="true"]'),
      sidebarRows: count("[data-app-action-sidebar-thread-id]"),
      sidebarSelected: count('[data-app-action-sidebar-thread-selected="true"]'),
      currentSessionKnown: !!codexPlusUsageLegacyThreadId(),
    };
  }

  function codexPlusUsageVisibleEditor() {
    return [...document.querySelectorAll('.ProseMirror[contenteditable="true"]')]
      .some((editor) => codexPlusUsageVisible(editor) && !editor.closest("[data-codex-plus-ext]"));
  }

  /**
   * 把挂载结果写进诊断日志（issue #2753：同样设置 Windows 有、Mac 没有，用户侧无从排查）。
   *   - 页面上有输入框却找不到卡片、或找到卡片却认不出会话 → usage_statusline_mount_missing；
   *   - 走了旧版兜底才挂上 → usage_statusline_fallback_mount，方便确认用户是旧版 Codex。
   * 首页、新会话草稿、没有输入框的页面本来就不显示，不记。
   */
  function codexPlusUsageReportPlacement(found, thread) {
    let event = "";
    let detail = null;
    if (!found) {
      if (!codexPlusUsageVisibleEditor()) return;
      event = "usage_statusline_mount_missing";
      detail = { reason: "no-composer-card" };
    } else if (!thread?.id) {
      const reason = thread?.reason || "no-thread-id";
      if (reason === "home" || reason === "draft") return;
      event = "usage_statusline_mount_missing";
      detail = { reason, card: found.source, placement: thread?.placement || "" };
    } else if (found.source !== "surface-variant" || thread.source === "legacy") {
      event = "usage_statusline_fallback_mount";
      detail = { card: found.source, thread: thread.source };
    } else {
      return;
    }
    codexPlusUsageDiagnoseOnce(event, Object.values(detail).join("|"), { ...detail, dom: codexPlusUsageDomProbe() });
  }

  /** 旧版 Codex 的 rollout 可能缺窗口或轮 id：照样显示（对应项为 --），只记一次缺了什么。 */
  function codexPlusUsageNoteDataGaps(events) {
    if (!Array.isArray(events) || !events.length) return;
    const latest = events[events.length - 1] || {};
    const missing = [];
    if (!(Number(latest.context_window) > 0)) missing.push("context_window");
    if (!events.some((item) => typeof item?.turn_id === "string" && item.turn_id)) missing.push("turn_id");
    if (!events.some((item) => Number.isFinite(Date.parse(item?.t)))) missing.push("t");
    if (!missing.length) return;
    codexPlusUsageDiagnoseOnce("usage_statusline_data_partial", missing.join(","), { missing, events: events.length });
  }

  /**
   * 状态栏放在哪：main.js 经公开的 composer.below 插槽登记了容器时放进卡片所在输入框的那个容器，
   * 否则（插槽还没画出来、旧版页面）紧跟在输入卡片后面。
   */
  function codexPlusUsageSlotHost(card) {
    const root = card?.closest?.("[data-codex-composer-root]");
    if (!root) return null;
    for (const container of codexPlusUsageState.slotHosts || []) {
      if (container.isConnected && root.contains(container)) return container;
    }
    return null;
  }

  function codexPlusUsageNodePlaced(node, card) {
    if (!node?.isConnected) return false;
    const host = codexPlusUsageSlotHost(card);
    return host ? node.parentElement === host : node.previousElementSibling === card;
  }

  function codexPlusUsageEnsureNode(card) {
    const host = card?.parentElement;
    if (!host) return null;
    let node = codexPlusUsageState.node;
    if (codexPlusUsageNodePlaced(node, card)) return node;
    if (!node) {
      node = document.createElement("div");
      node.id = codexPlusUsageStatusLineId;
      if (!codexPlusUsageState.showBottom) node.style.display = "none";
      node.className = "remix-usage";
      node.setAttribute("data-codex-plus-ext", codexPlusUsageOwner);
      node.setAttribute("role", "status");
      codexPlusUsageState.node = node;
    }
    const slotHost = codexPlusUsageSlotHost(card);
    if (slotHost) slotHost.appendChild(node);
    else card.insertAdjacentElement("afterend", node);
    return node;
  }

  function codexPlusUsageHide() {
    const node = codexPlusUsageState.node;
    if (node) {
      // 只切属性、不摘节点：新会话在第一条 token 事件写出前会反复走空数据路径，
      // 每秒增删一次节点既浪费又会让 Codex 的 MutationObserver 空转。
      node.dataset.hidden = "true";
    }
    codexPlusUsageState.lastFingerprint = "";
  }

  function codexPlusUsageShow(node) {
    if (node.dataset.hidden !== "true") return;
    node.dataset.hidden = "false";
    codexPlusUsageState.lastFingerprint = "";
  }

  function codexPlusUsagePercent(numerator, denominator) {
    if (!(denominator > 0) || !(numerator >= 0)) return null;
    return Math.min(100, Math.max(0, (numerator / denominator) * 100));
  }

  async function codexPlusUsageCompact(threadId) {
    const state = codexPlusUsageState;
    if (state.compacting.has(threadId)) return;
    const button = state.parts?.context?.compact;
    state.compacting.add(threadId);
    if (button && state.threadId === threadId) button.disabled = true;
    try {
      await codexPlusUsageHost.compact(threadId);
      codexPlusUsageSchedule(0);
    } catch (error) {
      if (state.node?.isConnected) codexPlusUsageHost.toast(`上下文压缩失败：${error?.message || error}`, "error");
    } finally {
      state.compacting.delete(threadId);
      if (button) button.disabled = state.compacting.has(state.threadId);
    }
  }

  // 只接受当前会话的最新轮次。查询返回的历史记录只校时，不触发自动压缩。
  function remixRecordTurnTime(threadId, id, type, at, durationMs) {
    const state = codexPlusUsageState;
    if (!state.running || !id || !Number.isFinite(at) || codexPlusUsageValidThreadId(threadId) !== state.threadId) return;
    const prev = state.turnClock;
    const ended = type !== "turn/start";
    const same = prev?.id === id;
    if (prev && (at < prev.at || (same && !ended) || (!same && ended && !prev.ended))) return;
    const ms = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs
      : ended && same && prev.started != null ? at - prev.started : null;
    const started = same ? prev.started : !ended ? at : ms == null ? null : at - ms;
    state.turnClock = { id, started, at, ended, ms };
    codexPlusUsageRender(codexPlusUsageSnapshot(state.cache.get(state.threadId)));
  }

  async function remixRestoreTurnTime(threadId) {
    if (!threadId) return;
    try {
      const events = await codexPlusUsageHost.turnEvents(threadId);
      for (const { type, time, data } of events) {
        remixRecordTurnTime(threadId, data.turn, type, Date.parse(time), data.durationMs);
      }
    } catch (error) {
      codexPlusUsageDiagnoseOnce("usage_turn_time_failed", error.name, { errorName: error.name });
    }
  }

  function remixRenderTurnTime() {
    const { parts, turnClock: clock, threadId, tokenUsage } = codexPlusUsageState;
    if (!parts) return;
    const ledger = tokenUsage.get(threadId);
    if (codexPlusUsageState.speedScope === "live") return;
    const stale = clock && ledger?.latestTurn !== clock.id && ledger?.latestAt > clock.at;
    const ms = !clock || stale ? null : clock.ended ? clock.ms : Math.max(0, Date.now() - clock.started);
    const seconds = Math.floor(ms / 1000);
    const duration = parts.speed.popoverRows.duration;
    let label = ms == null ? "--" : seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    // 同轮消息在虚拟列表中时沿用原生格式，包括取整和小时单位。
    if (clock && !stale && !parts.speed.popover.hidden) {
      const native = document.querySelector(`[data-content-search-turn-key="${CSS.escape(clock.id)}"] [data-turn-disclosure-button]`);
      const match = native?.textContent.trim().match(/^(?:用时|Worked for)\s*((?:\d+\s*[hms]\s*)+)$/i);
      if (match) label = match[1];
    }
    const title = clock?.ended && ms != null ? `${(ms / 1000).toFixed(3)} 秒` : "";
    if (duration.textContent !== label) duration.textContent = label;
    if (duration.title !== title) duration.title = title;
  }

  function codexPlusUsageTrackCompactTurn(threadId, turnId, time) {
    const state = codexPlusUsageState;
    const id = codexPlusUsageValidThreadId(threadId);
    if (!id || id !== state.threadId || typeof turnId !== "string" || !turnId || state.compacting.has(id)) return;
    if (!Number.isFinite(time)) remixRecordTurnTime(id, turnId, "turn/start", Date.now());
    const selection = codexPlusUsageHost.selection();
    if (selection?.threadId !== id) return;
    if (state.compactTurns.get(id)?.turnId !== turnId) state.compactTurns.set(id, {
      turnId, started: Number.isFinite(time) ? time : Date.now(), model: selection.model, window: selection.effectiveWindow,
    });
  }

  async function codexPlusUsageAutoCompact(threadId, turnId, wait = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms))) {
    const state = codexPlusUsageState;
    const id = codexPlusUsageValidThreadId(threadId);
    const turn = state.compactTurns.get(id);
    const eligible = () => state.running && state.threadId === id
      && state.compactTurns.get(id) === turn && !state.compacting.has(id);
    if (!turn || turn.turnId !== turnId || turn.completed) return;
    turn.completed = true;
    if (!eligible() || !remixThreshold(codexPlusUsageHost.selection())?.custom) return;
    // The completed turn and the final token_count can become visible on different ticks.
    for (const delay of [400, 900, 1700]) {
      await wait(delay);
      if (!eligible()) return;
      const result = await codexPlusUsageHost.call("/thread-usage-live", { session_id: id }).catch((error) => {
        codexPlusUsageDiagnoseOnce("usage_auto_compact_read_failed",error.name,{errorName:error.name});
        return null;
      });
      if (!eligible()) return;
      const latest = result?.status === "ok" && Array.isArray(result.events) ? result.events.at(-1) : null;
      if (latest?.turn_id !== turnId || !(Date.parse(latest.t) >= turn.started - 2000)) continue;
      const selection = codexPlusUsageHost.selection();
      const limit = remixThreshold(selection);
      if (!limit?.custom || selection.model !== turn.model || selection.effectiveWindow !== turn.window
        || latest.context_window !== turn.window) return;
      if (latest.total_tokens >= limit.tokens) await codexPlusUsageCompact(id);
      else continue;
      return;
    }
  }

  function codexPlusUsageTimingSampleIsPlausible(outputTokens, elapsedMs) {
    if (!(outputTokens > 0) || !Number.isFinite(elapsedMs)
      || elapsedMs < codexPlusUsageMinTimingWindowMs) return false;
    return outputTokens / (elapsedMs / 1000) <= codexPlusUsageMaxPlausibleTps;
  }

  // 首字到结束可能只是一次集中下发。与实时采样使用同一最短观测窗口。
  function remixCanMeasureDecode(output,ms,first,baseline) {
    const span = ms-first;
    if (!Number.isFinite(first) || first < 0 || span < remixMinDecodeMs || !codexPlusUsageTimingSampleIsPlausible(output,span)) return false;
    // 长时间等首字后集中到达，测到的可能是传输时间。宁可显示可核验的调用均速。
    if (span < ms * .05 || (span < ms * .2 && output * 1000 / span > 4 * (baseline || 100))) return false;
    return true;
  }

  function remixBaseline(requests,model,start=0) {
    const rates = [];
    for (let i=start;i<requests.length;i++) {
      const r = requests[i];
      if (r.model !== model || !r.success || !r.stream || r.attempts > 1 || !remixCanMeasureDecode(r.usage?.outputTokens,r.durationMs,r.firstTokenMs)) continue;
      rates.push(r.usage.outputTokens*1000/(r.durationMs-r.firstTokenMs));
      if (rates.length === 9) break;
    }
    if (rates.length < 3) return null;
    rates.sort((a,b)=>a-b);
    return rates[Math.floor(rates.length/2)];
  }

  // 只持久化与会话用量核对过的计时。恢复时按时间和输入、输出再次校验。
  function remixSaveTimings(threadId,ledger) {
    const rows = ledger.recent.filter(c=>c.timing).map(({at,input,output,timing:t})=>
      [at,input,output,t.id,t.end,t.ms,t.first,t.useCall]);
    if (!rows.length) return;
    const storage = codexPlusUsageHost.storage;
    const key = `timings1:${threadId}`;
    const old = storage.get(key) ?? [];
    const merged = new Map(old.map(row=>[row[3],row]));
    for (const row of rows) merged.set(row[3],row);
    const next = [...merged.values()].sort((a,b)=>a[4]-b[4]).slice(-30);
    if (JSON.stringify(old) === JSON.stringify(next)) return;
    storage.set(key,next);
    const order = storage.get('timingThreads1') ?? [];
    if (order.at(-1) === threadId) return;
    const ids = order.filter(id=>id!==threadId);
    ids.push(threadId);
    if (ids.length > 32) storage.remove(`timings1:${ids.shift()}`);
    storage.set('timingThreads1',ids);
  }

  /**
   * 只取真实 turn_id 对应的最近一轮。total_token_usage 是会话累计，不会在换轮时
   * 清零；旧记录或尾部截断缺少轮边界时只用最后一次调用，避免把前几轮混进来。
   */
  function codexPlusUsageLatestTurn(events) {
    if (!Array.isArray(events) || !events.length) return [];
    let start = events.length - 1;
    const turnId = events[start].turn_id;
    if (typeof turnId === "string" && turnId) {
      while (start > 0 && events[start - 1].turn_id === turnId) start -= 1;
    }
    return events.slice(start);
  }

  // 网关没有 turn_id。用同会话的输入、输出和完成时间逐条对齐，不按最近 N 条猜轮次。
  function remixTurnTiming(ledger, requests, threadId) {
    if (!ledger?.calls) return;
    const calls = ledger.calls;
    // 本轮汇总只用 calls；匹配计时还要覆盖前几轮留在趋势图中的请求。
    const candidates = ledger.recent.slice(0, Math.max(0, ledger.recent.length - calls.length)).concat(calls);
    if (threadId && !ledger.restored) {
      const rows = codexPlusUsageHost.storage.get(`timings1:${threadId}`) ?? [];
      ledger.restored = new Map(rows.map(row=>[row[0],row]));
    }
    for (const c of ledger.recent) {
      const row = ledger.restored?.get(c.at);
      if (!c.timing && row && row[1] === c.input && row[2] === c.output) {
        const [,,,id,end,ms,first,useCall] = row;
        c.timing = {id,end,ms,first,useCall};
        ledger.version++;
      }
    }
    const used = new Set(candidates.filter(c => c.timing).map(c => c.timing.id));
    let changed = false;
    for (const r of requests) {
      if (!r.success || !r.usage || !(r.durationMs > 0) || used.has(r.id)) continue;
      // 工具执行可能推迟 token_count 落盘。以轮次和先后顺序为界，不限为几秒内。
      let match, distance = Infinity;
      for (const call of candidates) {
        if (call.timing || call.input !== r.usage.inputTokens || call.output !== r.usage.outputTokens) continue;
        const delta = call.at - r.timestampMs;
        if (delta < 0 || r.timestampMs <= call.beforeTurn || (!Number.isFinite(call.beforeTurn) && delta > 120000)) continue;
        if (delta < distance) { match = call; distance = delta; }
      }
      if (!match) continue;
      used.add(r.id);
      match.timing = { id:r.id, end:r.timestampMs, ms:r.durationMs, first:r.stream ? r.firstTokenMs : null, useCall:r.useCall };
      changed = true;
      ledger.version++;
    }
    ledger.matchedIds = used;
    if (changed && threadId) remixSaveTimings(threadId,ledger);
    if (!ledger.latestTurn) return;
    const matched = calls.filter(c => c.timing).sort((a,b) => a.timing.end - b.timing.end);
    let modelMs = 0, start = Infinity, tokens = 0, callMs = 0;
    let firstMs = 0, streams = 0, decodeMs = 0, decoded = 0;
    for (let i = matched.length - 1; i >= 0; --i) {
      const {output, timing:{end, ms, first}} = matched[i];
      modelMs += Math.max(0, Math.min(start,end) - (end-ms));
      start = Math.min(start,end-ms);
      if (codexPlusUsageTimingSampleIsPlausible(output,ms)) { tokens += output; callMs += ms; }
      if (!Number.isFinite(first) || first < 0 || first > ms) continue;
      firstMs += first;
      streams++;
      if (!matched[i].timing.useCall && remixCanMeasureDecode(output,ms,first)) { decoded += output; decodeMs += ms-first; }
    }
    ledger.timingTotals = { tokens, callMs, firstMs, streams, decoded, decodeMs };
    ledger.rateHistory = [];
    const useCall = decoded !== tokens && callMs > 0;
    let prefixTokens = useCall ? tokens : decoded, prefixMs = useCall ? callMs : decodeMs;
    for (let i = matched.length-1; i >= Math.max(0,matched.length-30) && prefixMs > 0; i--) {
      const {output,timing:{ms,first,end}} = matched[i];
      ledger.rateHistory.unshift({at:end,values:[prefixTokens*1000/prefixMs],useCall});
      if (useCall ? codexPlusUsageTimingSampleIsPlausible(output,ms) : remixCanMeasureDecode(output,ms,first)) {
        prefixTokens -= output;
        prefixMs -= useCall ? ms : ms-first;
      }
    }
    ledger.timing = {
      modelMs: modelMs || null, partialTiming: matched.length < calls.length,
      decodeSpeed: !useCall && decodeMs ? decoded * 1000 / decodeMs : null,
      callTps: callMs ? tokens * 1000 / callMs : null,
      firstTokenMs: streams ? firstMs / streams : null,
    };
  }

  /**
   * `/thread-usage-history` 会保留同一轮里的每次模型调用。消息角标只使用该 turn 的
   * 最后一条 usage，不能把工具步骤累加成整轮总量。turn_id 缺失的旧记录直接忽略。
   */
  function codexPlusUsageFinalTurnUsage(history) {
    const result = new Map();
    if (!Array.isArray(history)) return result;
    history.forEach((entry, index) => {
      const turnId = String(entry?.turn_id || "").trim();
      if (!turnId) return;
      const usage = codexPlusUsageMessageUsage(entry?.usage);
      if (!usage || usage.total <= 0) return;
      const observedAt = Date.parse(entry?.observed_at);
      const previous = result.get(turnId);
      if (previous && Number.isFinite(previous.observedAt) && Number.isFinite(observedAt)
        && observedAt < previous.observedAt) return;
      if (previous && !Number.isFinite(observedAt) && previous.index > index) return;
      result.set(turnId, { usage, observedAt, index });
    });
    return result;
  }

  /** 从既有的轻量尾部事件提取每轮最后一次模型调用，供新消息角标增量更新。 */
  function codexPlusUsageLiveTurnUsage(events) {
    const result = new Map();
    if (!Array.isArray(events)) return result;
    events.forEach((event, index) => {
      const turnId = String(event?.turn_id || "").trim();
      if (!turnId) return;
      const usage = codexPlusUsageMessageUsage({
        inputTokens: event?.input_tokens,
        cachedTokens: event?.cached_input_tokens,
        outputTokens: event?.output_tokens,
        reasoningTokens: event?.reasoning_output_tokens,
        totalTokens: event?.total_tokens,
        contextLimit: event?.context_window,
      });
      if (!usage || usage.total <= 0) return;
      result.set(turnId, { usage, observedAt: Date.parse(event?.t), index });
    });
    return result;
  }

  function codexPlusUsageMessageUsage(value) {
    if (!value || typeof value !== "object") return null;
    const input = Math.max(0, Number(value.inputTokens) || 0);
    const cached = Math.max(0, Number(value.cachedTokens) || 0);
    const output = Math.max(0, Number(value.outputTokens) || 0);
    const reasoning = Math.max(0, Number(value.reasoningTokens) || 0);
    const reportedTotal = Math.max(0, Number(value.totalTokens) || 0);
    const total = reportedTotal || input + output;
    if (total <= 0 && input <= 0 && cached <= 0 && output <= 0) return null;
    return {
      total,
      input,
      cached,
      output,
      reasoning,
      contextLimit: Math.max(0, Number(value.contextLimit) || 0),
    };
  }

  function codexPlusUsageTurnTokens(events) {
    const usage = { input: 0, cached: 0, output: 0 };
    for (const event of codexPlusUsageLatestTurn(events)) {
      const input = Math.max(0, Number(event.input_tokens) || 0);
      usage.input += input;
      const record = codexPlusUsageTokenRecord(event);
      if (record.unknownCache) usage.unknownCache = true;
      usage.cached += record.cached;
      usage.output += Math.max(0, Number(event.output_tokens) || 0);
    }
    usage.uncached = Math.max(0, usage.input - usage.cached);
    usage.total = usage.input + usage.output;
    return usage;
  }

  function codexPlusUsageTokenRecord(event) {
    if (!event || !Number.isFinite(Number(event.input_tokens)) || !Number.isFinite(Number(event.output_tokens))) return null;
    const input = Math.max(0, Number(event.input_tokens));
    const raw = event.cached_input_tokens;
    const known = event.cached_known !== false && event.cached_input_tokens_known !== false && raw != null && Number.isFinite(Number(raw)) && raw >= 0 && raw <= input;
    const cached = known ? Number(raw) : 0;
    const output = Math.max(0, Number(event.output_tokens));
    return { input, cached, output, uncached: known ? input - cached : 0, total: input + output, ...(!known && input > 0 ? {unknownCache:true} : {}) };
  }

  function codexPlusUsageTokenKey(event) {
    // 累计计数跨轮次连续；尾读补全 turn_id 不代表多了一次调用。
    return [event.cumulative_total != null ? `total:${event.cumulative_total}` : event.turn_output_tokens ?? event.t,
      event.input_tokens, event.cached_input_tokens || 0, event.output_tokens].join("|");
  }

  function codexPlusUsageAddTokenRecord(ledger, event) {
    const usage = codexPlusUsageTokenRecord(event);
    const key = codexPlusUsageTokenKey(event);
    if (!usage?.total || ledger.seen.has(key)) return;
    ledger.seen.add(key);
    const turnId = String(event.turn_id || "");
    let turn = ledger.byTurn.get(turnId);
    if (!turn) {
      turn = { input: 0, cached: 0, output: 0, uncached: 0, total: 0 };
      ledger.byTurn.set(turnId, turn);
    }
    if (usage.unknownCache) {
      ledger.session.unknownCache = (ledger.session.unknownCache || 0) + 1;
      turn.unknownCache = (turn.unknownCache || 0) + 1;
    }
    for (const name of ["input", "cached", "output", "uncached", "total"]) {
      ledger.session[name] += usage[name];
      turn[name] += usage[name];
    }
    const at = Date.parse(event.t);
    if (!ledger.latest || !Number.isFinite(at) || at >= (ledger.latestAt ?? -Infinity)) {
      if (!ledger.latest || ledger.latestTurn !== turnId) {
        ledger.beforeTurn = ledger.latestAt ?? -Infinity;
        ledger.calls = [];
        ledger.rateHistory = [];
        ledger.timing = null;
        ledger.timingTotals = null;
      }
      if (Number.isFinite(at)) {
        const call = {at,beforeTurn:ledger.beforeTurn,...usage,
          contextTokens:event.total_tokens ?? usage.total, contextWindow:event.context_window};
        ledger.calls.push(call);
        ledger.recent.push(call);
        if (ledger.recent.length > 30) ledger.recent.shift();
        ledger.contextHistory.push(call);
        if (ledger.contextHistory.length > remixContextHistoryLimit) ledger.contextHistory.shift();
      }
      ledger.latest = usage;
      ledger.latestTurn = turnId;
      if (Number.isFinite(at)) ledger.latestAt = at;
    }
    ledger.version += 1;
  }

  // 分段记录：用同会话累计游标补足旧段，只有总数完全吻合才替换明细。
  async function remixSessionCursor(id, ledger, rows) {
    let history;
    try {
      history = await codexPlusUsageHost.call("/usage/history", {
        sessionId:id, period:"all", tokenSnapshot:true, includeSessionCursors:true,
        includeSessionMetadata:false, includeActivity:false, includeFingerprints:false,
      });
    } catch (e) {
      codexPlusUsageDiagnoseOnce("usage_cursor_failed",e.name,{errorName:e.name});
      return;
    }
    if (!codexPlusUsageState.running || codexPlusUsageState.tokenUsage.get(id) !== ledger) return;
    const count = history?.sessionCursors?.find(c => c.sessionId === id)?.total;
    if (!count?.cachedKnown || !(count.totalTokens > 0) || count.inputTokens + count.outputTokens !== count.totalTokens
      || !(count.cachedInputTokens >= 0 && count.cachedInputTokens <= count.inputTokens)) return;
    const index = rows.findLastIndex(row => row.usage?.contextUsed === count.totalTokens);
    if (index < 0 && count.totalTokens !== ledger.session.total) return;
    const totals = {input:count.inputTokens,cached:count.cachedInputTokens,output:count.outputTokens};
    let through = count.totalTokens;
    if (index >= 0) {
      for (const {usage} of rows.slice(index+1)) {
        if (usage.contextUsed === through) continue;
        if (usage.contextUsed !== through + usage.inputTokens + usage.outputTokens) return;
        through = usage.contextUsed;
        totals.input += usage.inputTokens;
        if (usage.cachedTokensKnown === false || !Number.isFinite(usage.cachedTokens)) return;
        totals.cached += usage.cachedTokens;
        totals.output += usage.outputTokens;
      }
      for (const event of ledger.pending.values()) {
        const delta = codexPlusUsageTokenRecord(event);
        if (delta.unknownCache) return;
        totals.input += delta.input;
        totals.cached += delta.cached;
        totals.output += delta.output;
      }
    }
    if (totals.input + totals.output !== ledger.session.total) return;
    delete ledger.session.missingHistory;
    delete ledger.session.unknownCache;
    Object.assign(ledger.session,totals,{uncached:totals.input-totals.cached,partial:false,indexed:true});
    ledger.version++;
    if (codexPlusUsageState.threadId === id) codexPlusUsageRender(codexPlusUsageSnapshot(codexPlusUsageState.cache.get(id)));
  }

  const remixContextHistoryLimit = 100;

  function remixEmptyLedger(version) {
    return {
      session: { input: 0, cached: 0, output: 0, uncached: 0, total: 0 },
      byTurn: new Map(), seen: new Set(), pending: new Map(), recent: [], contextHistory: [],
      latest: null, latestTurn: "", through: -Infinity, version,
    };
  }

  function codexPlusUsageTokenHistory(threadId, history) {
    const previous = codexPlusUsageState.tokenUsage.get(threadId);
    const ledger = remixEmptyLedger((previous?.version || 0) + 1);
    const ordered = history.slice().sort((a, b) => (Date.parse(a.observed_at) || 0) - (Date.parse(b.observed_at) || 0));
    for (const entry of ordered) {
      const usage = entry?.usage;
      if (!usage || !Number.isFinite(Number(usage.inputTokens)) || !Number.isFinite(Number(usage.outputTokens))) continue;
      const at = Date.parse(entry.observed_at);
      if (Number.isFinite(at)) ledger.through = Math.max(ledger.through, at);
      const event = {
        t: entry.observed_at, turn_id: entry.turn_id,
        cumulative_total: usage.contextUsed || entry.observed_at,
        total_tokens: usage.totalTokens, context_window: usage.contextLimit,
        input_tokens: usage.inputTokens, cached_input_tokens: usage.cachedTokens, cached_known:usage.cachedTokensKnown ?? usage.cachedKnown,
        output_tokens: usage.outputTokens,
      };
      codexPlusUsageAddTokenRecord(ledger, event);
    }
    const cumulative = ordered.at(-1)?.usage?.contextUsed;
    if (cumulative > ledger.session.total) {
      ledger.session.total = cumulative;
      ledger.session.partial = true;
      ledger.session.missingHistory = true;
    }
    // Keep the last reading if the host temporarily returns an empty or older history.
    if (previous?.latest && (!ledger.latest || previous.through > ledger.through
      || (previous.latestAt > ledger.latestAt && previous.latestAt <= ledger.through))) return previous;
    codexPlusUsageState.tokenUsage.delete(threadId);
    codexPlusUsageState.tokenUsage.set(threadId, ledger);
    if (codexPlusUsageState.tokenUsage.size > 32) {
      codexPlusUsageState.tokenUsage.delete(codexPlusUsageState.tokenUsage.keys().next().value);
    }
    // Live reads may complete while the full-history read is still in flight.
    codexPlusUsageTokenLive(threadId, [...(previous?.pending?.values() || [])]);
    if (previous?.calls && ledger.calls) {
      const known = new Map([...previous.calls,...previous.recent].map(c => [c.at,c]));
      for (const call of new Set([...ledger.calls,...ledger.recent])) {
        const old = known.get(call.at);
        if (old?.input === call.input && old.output === call.output) call.timing = old.timing;
      }
    }
    remixTurnTiming(ledger, codexPlusUsageState.cache.get(threadId)?.requests || [], threadId);
    if (ledger.session.partial) void remixSessionCursor(threadId,ledger,ordered);
    return ledger;
  }

  function codexPlusUsageTokenLive(threadId, events) {
    if (!events.length) return;
    let ledger = codexPlusUsageState.tokenUsage.get(threadId);
    if (!ledger) {
      ledger = remixEmptyLedger(0);
      ledger.session.partial = true;
      codexPlusUsageState.tokenUsage.set(threadId, ledger);
    }
    // 历史接口给累计总量，尾读给累计输出。用两者重叠的事件对齐，不从分段明细猜累计输出。
    const clock = threadId === codexPlusUsageState.threadId ? codexPlusUsageState.turnClock : null;
    for (const event of events) {
      const at = Date.parse(event.t);
      if (at < ledger.through || !codexPlusUsageTokenRecord(event)?.total) continue;
      const key = codexPlusUsageTokenKey(event);
      if (at === ledger.through) {
        ledger.seen.add(key);
        continue;
      }
      if (ledger.seen.has(key)) continue;
      const row = !event.turn_id && clock?.started != null && at >= clock.started && (!clock.ended || at <= clock.at)
        ? {...event,turn_id:clock.id} : event;
      ledger.pending.set(key, row);
      codexPlusUsageAddTokenRecord(ledger, row);
    }
  }

  function codexPlusUsageScopedTokens(ledger, snapshot, scope) {
    if (scope === "request" && snapshot?.recentRequest) return snapshot.recentRequest;
    if (scope === "session") return snapshot?.sessionTokens ?? ledger?.session;
    if (scope === "turn" && snapshot?.currentTurn) return snapshot.turnTokens;
    if (ledger?.latest) {
      return scope === "request" ? ledger.latest : ledger.byTurn.get(ledger.latestTurn);
    }
    const events = [...(ledger?.pending?.values() || [])]
      .sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
    if (!events.length) return scope === "request" ? snapshot?.requestTokens : snapshot?.turnTokens;
    return scope === "request" ? codexPlusUsageTokenRecord(events.at(-1)) : codexPlusUsageTurnTokens(events);
  }

  /** 单个区间超过这个时长就当作长停顿（等审批、挂起、断线重连），不计入吞吐。 */
  const codexPlusUsageMaxIntervalSeconds = 120;

  /**
   * 输出吞吐（token/s），issue #2636。
   *
   * Codex 只在每次模型调用结束时写一条 token_count，拿不到首个 token 的时间，事件
   * 间隔里同时包含首 token 等待、解码和工具执行，所以这里只能给「吞吐」，不能叫
   * 生成速度 / 解码速度，界面上也按这个口径命名。
   *
   * 口径：本轮各区间的输出 token 求和 ÷ 对应时长求和。不能对各区间速率等权平均：
   * 工具步骤输出少、耗时长，最终回答输出多、耗时短，等权平均会让几十 token 的工具
   * 步骤和上千 token 的回答同样有分量（issue 的算例：10.46 / 14.11 / 109.83 等权得
   * 44.8，按总量是 1781 / 54.293 ≈ 32.8）。
   *
   * 不合格的区间整段剔除（分子分母一起剔）：累计输出没增长（重复记录 / 非单调）、
   * 间隔过短（同一批写入）、间隔过长（中间停了很久）。没有合格区间时返回 null，
   * 界面显示 `--`。turn_output_tokens 是历史字段名，实际为会话累计输出，需用真实
   * 轮 id 切段。
   */
  function codexPlusUsageRate(events) {
    const segment = codexPlusUsageLatestTurn(events);
    let tokens = 0;
    let seconds = 0;
    for (let index = 1; index < segment.length; index += 1) {
      const previous = segment[index - 1];
      const current = segment[index];
      const previousOutput = Number(previous.turn_output_tokens) || 0;
      const currentOutput = Number(current.turn_output_tokens) || 0;
      if (currentOutput <= previousOutput) continue;
      const startedAt = Date.parse(previous.t);
      const endedAt = Date.parse(current.t);
      const interval = (endedAt - startedAt) / 1000;
      if (!(interval >= 0.5) || interval > codexPlusUsageMaxIntervalSeconds) continue;
      tokens += currentOutput - previousOutput;
      seconds += interval;
    }
    return seconds > 0 ? tokens / seconds : null;
  }

  // 网关先于 token_count 返回。临时读数只叠加在展示快照上，不写入用量账本。
  function remixProgress(snapshot, ledger, clock, requests, live) {
    const turn = ledger?.byTurn.get(clock.id);
    const totals = ledger?.latestTurn === clock.id && ledger?.timingTotals;
    let { tokens = 0, callMs = 0, firstMs = 0, streams = 0, decoded = 0, decodeMs = 0 } = totals || {};
    const session = { ...ledger?.session };
    const current = { ...turn };
    const model = requests.length ? codexPlusUsageHost.selection()?.model : null;
    const add = (key, n) => {
      current[key] = (current[key] || 0) + n;
      session[key] = (session[key] || 0) + n;
    };
    const sample = (output, ms, first, useCall) => {
      if (codexPlusUsageTimingSampleIsPlausible(output, ms)) { tokens += output; callMs += ms; }
      if (!Number.isFinite(first) || first < 0 || first > ms) return;
      firstMs += first;
      streams++;
      if (!useCall && remixCanMeasureDecode(output,ms,first)) { decoded += output; decodeMs += ms-first; }
    };
    let provisional = false;
    snapshot.extra = [];
    for (const r of requests) {
      if (r.timestampMs < clock.started) break;
      if (!remixPendingRequest(r,ledger,clock,model)) continue;
      const { inputTokens: input, outputTokens: output, cachedTokens: cached, cachedTokensKnown } = r.usage;
      if (!Number.isFinite(input) || !Number.isFinite(output)) continue;
      const known = cachedTokensKnown !== false && Number.isFinite(cached) && cached >= 0 && cached <= input;
      const usage = {at:r.timestampMs, input, output, total:input+output, cached:known ? cached : 0,
        uncached:known ? input-cached : null, unknownCache:!known};
      snapshot.extra.push(usage);
      if (!snapshot.recentRequest) {
        snapshot.recentRequest = usage;
      }
      add("input", input);
      add("output", output);
      add("total", input + output);
      if (known) {
        add("cached", cached);
        add("uncached", input - cached);
      } else {
        current.unknownCache = (current.unknownCache || 0)+1;
        session.unknownCache = (session.unknownCache || 0)+1;
      }
      sample(output, r.durationMs, r.stream ? r.firstTokenMs : null, r.useCall);
      provisional = true;
    }
    if (live?.phase === "generating" && live.startedAtMs >= clock.started && !requests.some(r => r.id === live.id) && !ledger?.matchedIds?.has(live.id)) {
      const output = live.estimatedOutputTokens || 0;
      if (output > 0) { add("output", output); add("total", output); }
      sample(output, live.sampledAt - live.startedAtMs, live.firstTokenMs, live.attempts > 1 || live.unreliable);
      snapshot.streaming = true;
      if (output > 0) snapshot.extra.unshift({at:live.sampledAt, input:0, cached:0, output, total:output,streaming:true});
    }
    snapshot.currentTurn = true;
    snapshot.provisional = provisional || snapshot.streaming;
    snapshot.sessionTokens = session;
    snapshot.turnTokens = current;
    snapshot.cache = remixHitRate(current);
    snapshot.firstTokenMs = streams ? firstMs / streams : null;
    snapshot.callTps = callMs ? tokens * 1000 / callMs : null;
    snapshot.decodeSpeed = decoded === tokens && decodeMs ? decoded * 1000 / decodeMs : null;
    const elapsed = clock.ended ? clock.ms : (snapshot.streaming ? live.sampledAt : Date.now()) - clock.started;
    if (current.output > 0 && elapsed >= 500) snapshot.outputThroughput = current.output * 1000 / elapsed;
    snapshot.speed = snapshot.outputThroughput;
  }

  function codexPlusUsageSnapshot(source) {
    const state = codexPlusUsageState;
    if (source && source.threadId !== state.threadId) return remixComputeSnapshot(source);
    // DOM 高频扫描复用同一拍的结果；新轮次、用量落盘、网关更新立即失效。
    const ledger = state.tokenUsage.get(state.threadId);
    const second = Math.floor(Date.now() / 1000);
    const prev = state.lastSnapshot;
    if (prev && prev.thread === state.threadId && prev.source === source && prev.ledger === ledger
        && prev.version === ledger?.version && prev.clock === state.turnClock
        && prev.live === state.liveRequest && prev.second === second) return prev.value;
    const value = remixComputeSnapshot(source);
    state.lastSnapshot = { thread:state.threadId, source, ledger, version:ledger?.version,
      clock:state.turnClock, live:state.liveRequest, second, value };
    return value;
  }

  function remixComputeSnapshot(source) {
    const state = codexPlusUsageState;
    const bundle = Array.isArray(source) ? { events: source } : source ?? { threadId: state.threadId };
    const events = Array.isArray(bundle.events) ? bundle.events : [];
    const active = bundle.threadId === state.threadId;
    const live = active ? state.liveRequest : null;
    const clock = active ? state.turnClock : null;
    const ledger = state.tokenUsage.get(bundle.threadId);
    if (!events.length && !bundle.requests?.length && !live && !clock && !ledger?.latest) return null;
    const latest = events.at(-1) || {};
    const observedAt = Date.parse(latest.t);
    const waiting = clock && ledger?.latestTurn !== clock.id && !(ledger?.latestAt > clock.at);
    const outputThroughput = waiting || (ledger?.latestTurn && latest.turn_id !== ledger.latestTurn) ? null : codexPlusUsageRate(events);
    const turnTokens = waiting ? {} : ledger?.byTurn.get(ledger.latestTurn) ?? codexPlusUsageTurnTokens(events);
    const snapshot = {
      speed: outputThroughput,
      ...(waiting ? null : ledger?.timing),
      outputThroughput,
      cache: remixHitRate(turnTokens),
      turnTokens,
      currentTurn: !!waiting,
      requestTokens: codexPlusUsageTokenRecord(latest),
      context: codexPlusUsagePercent(Number(latest.total_tokens), Number(latest.context_window)),
      contextTokens: Number(latest.total_tokens) || 0,
      contextAt: observedAt,
      stale: Number.isFinite(observedAt) ? Date.now() - observedAt > codexPlusUsageStaleMs : false,
      modelContextWindow: Number(latest.context_window) || 0,
    };
    if (clock?.started != null && (!clock.ended || ledger?.latestTurn === clock.id)
        && !(clock.ended && live?.startedAtMs > clock.at)
        && !(clock.ended && ledger?.latestAt > clock.at)) {
      remixProgress(snapshot, ledger, clock, clock.ended ? [] : bundle.requests || [], clock.ended ? null : live);
    } else if (live?.phase === "generating" && live.startedAtMs > (clock?.at ?? -Infinity)) {
      remixProgress(snapshot, ledger, { id: "", started: live.startedAtMs }, [], live);
    }
    if (active) snapshot.realtime = remixCurrentRequest(snapshot,ledger,clock,live,bundle.requests);
    if (snapshot.decodeSpeed == null && snapshot.callTps != null) snapshot.callSpeed = snapshot.callTps;
    return snapshot;
  }

  /**
   * 主速度位的取值：优先 decode_tps；请求日志没有样本时（直连上游、不走本地代理的 profile）
   * 退回 rollout 推算的整轮近似吞吐，不能比改版前更差地永久显示 `--`。
   */
  function codexPlusUsageSpeedDisplay(snapshot) {
    const usable = (value) => value !== null && value !== undefined && Number.isFinite(Number(value));
    const round = (value) => String(Math.max(0, Math.round(Number(value))));
    if (usable(snapshot?.decodeSpeed)) return { value: round(snapshot.decodeSpeed), source: "decode" };
    if (usable(snapshot?.callSpeed)) return { value: round(snapshot.callSpeed), source: "call" };
    if (usable(snapshot?.outputThroughput)) return { value: round(snapshot.outputThroughput), source: "throughput" };
    return { value: "--", source: "none" };
  }

  const remixCompactHint = "压缩判定用量 = 原生用量 + 历史推理估算 + 尚未计入的新增内容（如工具输出）";

  function remixCompactFormula(row) {
    if (!row) return `暂无匹配的判定记录\n${remixCompactHint}`;
    const numbers = [row.native,row.reasoning,row.extra].map(codexPlusUsageFormatNumber).join(" + ");
    const sum = row.native + row.reasoning + row.extra;
    const source = row.actual ? "实际压缩判定用量（Codex 日志）" : "压缩判定估算（无匹配日志）";
    return `${source}：${codexPlusUsageFormatNumber(row.total)} tokens\n${remixCompactHint}\n${numbers} = ${codexPlusUsageFormatNumber(sum)}${sum !== row.total ? "（复算值，以日志为准）" : ""}`;
  }

  async function remixReadCompact(state,ledger,at) {
    const id = state.threadId;
    ledger.compactPending = true;
    ledger.compactAt = at;
    try {
      const rows = await codexPlusUsageHost.compactUsage(id);
      if (!state.running || state.tokenUsage.get(id) !== ledger) return;
      const byTime = new Map(rows.map(r=>[r.at,r]));
      ledger.compactRow = byTime.get(at);
      ledger.compactPoints = ledger.contextHistory.map(({at,contextWindow,contextTokens})=>{
        const r = byTime.get(at);
        return {at,contextWindow,reading:r?.native === contextTokens && r.window === contextWindow ? r : null};
      });
    } catch (error) {
      codexPlusUsageDiagnoseOnce("compact_usage_read_failed",error.name,{errorName:error.name,message:error.message});
      ledger.compactRow = null;
      ledger.compactPoints = [];
    } finally {
      ledger.compactPending = false;
    }
    ledger.version++;
    if (state.running && state.threadId === id) codexPlusUsageRender(codexPlusUsageSnapshot(state.cache.get(id)));
  }

  /** `snapshot` 为 null 时渲染占位符：会话已确定但还没有第一条 token 事件。 */
  function codexPlusUsageRender(snapshot) {
    const node = codexPlusUsageState.node;
    if (!node?.isConnected) return;
    const parts = codexPlusUsageState.parts || codexPlusUsageBuild(node);
    const text = codexPlusUsageText();
    const state = codexPlusUsageState;
    const liveMode = state.speedScope === "live";
    const stats = liveMode ? snapshot?.realtime : snapshot;
    const speedDisplay = codexPlusUsageSpeedDisplay(stats);
    const speed = speedDisplay.value;
    const firstToken = stats?.firstTokenMs == null
      ? "--"
      : `${(Math.max(0, stats.firstTokenMs) / 1000).toFixed(1)}s`;
    const callTps = stats?.callTps == null
      ? null
      : String(Math.max(0, Math.round(stats.callTps)));
    const outputThroughput = snapshot?.outputThroughput == null
      ? null
      : String(Math.max(0, Math.round(snapshot.outputThroughput)));
    const ledger = codexPlusUsageState.tokenUsage.get(codexPlusUsageState.threadId);
    const selectedScope = codexPlusUsageState.tokenScope;
    const scopedTokens = codexPlusUsageScopedTokens(ledger, snapshot, selectedScope);
    const cache = remixHitLabel(remixHitRate(scopedTokens));
    const compactView = state.contextScope === "compact";
    if (compactView && ledger && Number.isFinite(snapshot?.contextAt) && !ledger.compactPending && ledger.compactAt !== snapshot.contextAt) {
      void remixReadCompact(state,ledger,snapshot.contextAt);
    }
    const row = ledger?.compactRow;
    const reading = row && row.at === snapshot?.contextAt && row.native === snapshot.contextTokens && row.window === snapshot.modelContextWindow ? row : null;
    const used = compactView ? reading?.total : snapshot?.contextTokens;
    const percent = compactView ? codexPlusUsagePercent(used,snapshot?.modelContextWindow) : snapshot?.context;
    const context = percent == null ? "--" : percent < 100 && percent >= 99.5 ? ">99%" : `${Math.round(percent)}%`;
    const turnTokens = scopedTokens || {};
    const contextWindow = snapshot?.modelContextWindow || 0;
    const current = codexPlusUsageHost.selection();
    const selection = current?.threadId === codexPlusUsageState.threadId ? current : null;
    const target = selection?.effectiveWindow || contextWindow;
    const pending = !!selection && (contextWindow ? target !== contextWindow : selection.override != null);
    const threshold = remixThreshold(selection);
    remixRenderTurnTime();
    // 指纹一样就不写 DOM：每秒一次无意义赋值会让 Codex 的 MutationObserver 空转。
    const fingerprint = [state.threadId, state.speedScope, selectedScope, ledger?.version, speed, speedDisplay.source, firstToken, callTps, snapshot?.partialTiming, outputThroughput, cache, turnTokens.total, turnTokens.unknownCache, snapshot?.provisional, snapshot?.streaming, context, contextWindow, snapshot?.contextTokens, turnTokens.input, turnTokens.cached, turnTokens.output, selection?.model, target, pending, threshold?.tokens, threshold?.size, threshold?.limit, stats?.at, stats?.ms, stats?.output, stats?.phase, ledger?.timing?.modelMs].join("|");
    if (fingerprint === codexPlusUsageState.lastFingerprint && parts.context.activeScope === state.contextScope) return;
    codexPlusUsageState.lastFingerprint = fingerprint;

    parts.speed.value.textContent = text.speed(speed);
    parts.cache.hit.textContent = cache;
    parts.cache.amount.textContent = `${codexPlusUsageFormatCompact(turnTokens.total)} tok`;
    parts.context.value.textContent = text.context(context);
    const speedLabel = speedDisplay.source === "call" ? stats?.previous ? "最近调用均速" : "调用均速"
      : liveMode ? stats?.phase === "done" || stats?.previous ? "最近速度" : "实时速度"
      : speedDisplay.source === "throughput" ? "输出吞吐" : "输出速度";
    const speedScope = liveMode ? stats?.phase === "done" ? "最近请求" : "实时" : "本轮对话";
    parts.speed.item.setAttribute("aria-label", `会话统计，${speedScope}，${speedLabel} ${text.speed(speed)}`);
    const liveNote = snapshot?.streaming ? "生成中：含网关估算输出，输入和缓存按已返回用量统计" : snapshot?.provisional ? "含网关已返回、待会话确认的用量" : "";
    const scopeLabel = remixScopes.cache[selectedScope];
    const scopeNote = [turnTokens.missingHistory ? "历史明细不完整，仅显示会话总量" : turnTokens.partial ? "历史明细不完整，仅统计可读取的记录" : turnTokens.indexed ? "已核对本机会话用量索引" : "", selectedScope === "request" ? "最近一次已返回用量的请求" : liveNote].filter(Boolean).join(" · ");
    parts.cache.item.title = [scopeLabel,`${codexPlusUsageFormatNumber(turnTokens.total)} tokens`, `缓存命中 ${cache}`,scopeNote].filter(Boolean).join(" · ");
    parts.cache.item.setAttribute("aria-label", parts.cache.item.title);
    const actual = compactView ? (ledger?.compactPending ? "正在读取压缩判定用量" : remixCompactFormula(reading))
      : contextWindow ? `${codexPlusUsageFormatNumber(snapshot.contextTokens)} / ${codexPlusUsageFormatNumber(contextWindow)} tokens` : "暂无上下文记录";
    const future = pending ? `下次发送 · ${codexPlusUsageFormatNumber(target)} tokens（待确认）` : "";
    parts.context.window.textContent = target ? `· ${codexPlusUsageFormatCompact(target)}` : "";
    parts.context.window.dataset.pending = String(pending);
    parts.context.pending.textContent = pending ? `\u2192 ${remixContextK(target)}` : "";
    parts.context.pending.title = future;
    parts.context.pending.setAttribute("aria-label", future);
    parts.context.pending.hidden = !pending;
    parts.context.item.title = [actual, future].filter(Boolean).join("\n");
    const contextLabel = !compactView ? "上下文已用" : reading && !reading.actual ? "判定估算" : "压缩判定";
    parts.context.item.setAttribute("aria-label", `${contextLabel}，${context}，${parts.context.item.title}`);
    parts.context.edit.disabled = !selection?.threadId;
    parts.context.edit.title = selection?.threadId ? "调节本会话的上下文窗口" : "当前会话或模型不支持修改窗口";
    parts.speed.titleValue.textContent = `${speedLabel} ${text.speed(speed)}`;
    parts.speed.item.title = [speedScope, speedLabel, text.speed(speed), liveMode ? stats?.note : liveNote].filter(Boolean).join(" · ");
    parts.speed.titleValue.title = liveMode ? stats?.note || "等待请求数据" : [speedDisplay.source === "call" ? "缺少可靠的生成时长，按本轮有效请求的总输出 ÷ 请求总时长计算，含首字等待"
      : speedDisplay.source === "throughput" ? "缺少有效生成时长，显示本轮输出吞吐，包含工具耗时"
      : "本轮有效流式请求的总输出 ÷ 扣除首字等待后的生成时间" + (snapshot?.partialTiming ? "（仅统计已匹配请求）" : ""), liveNote].filter(Boolean).join(" · ");
    parts.speed.popoverRows.ttft.textContent = firstToken;
    parts.speed.popoverRows.callTps.textContent = callTps == null ? "--" : `${callTps} tok/s`;
    const rows = parts.speed.popoverRows;
    if (liveMode) {
      rows.duration.textContent = stats?.ms == null ? "--" : `${(stats.ms/1000).toFixed(1)}s`;
      rows.duration.title = stats?.phase === "done" ? "最近一次请求" : "当前请求";
      rows.throughput.textContent = `${codexPlusUsageFormatNumber(stats?.output)} tok`;
    } else rows.throughput.textContent = outputThroughput == null ? "--" : `${outputThroughput} tok/s`;
    parts.cache.titleValue.textContent = `${codexPlusUsageFormatNumber(turnTokens.total)} tok`;
    remixUpdateView(parts.speed,state.speedScope);
    remixUpdateView(parts.cache,selectedScope);
    remixUpdateView(parts.context,state.contextScope);
    parts.context.reasoning.parentElement.style.display = compactView ? "" : "none";
    parts.context.extra.parentElement.style.display = compactView ? "" : "none";
    parts.context.extra.textContent = reading ? `+ ${remixContextK(reading.extra)}` : "--";
    parts.context.extra.parentElement.title = reading
      ? `原生用量尚未包含的新增内容（如工具输出），估算为 ${codexPlusUsageFormatNumber(reading.extra)} tokens。压缩判定已考虑这部分。\n${actual}`
      : actual;
    parts.context.reasoning.textContent = reading ? `+ ${remixContextK(reading.reasoning)}` : "--";
    parts.context.reasoning.parentElement.title = `根据前几轮的推理记录长度估算，已计入时不再加。\n${actual}`;
    parts.cache.titleLabel.textContent = scopeLabel;
    parts.cache.titleValue.title = scopeNote;
    for (const value of Object.values(parts.cache.popoverRows)) {
      value.parentElement.title = parts.cache.titleValue.title;
    }
    parts.cache.popoverRows.hit.textContent = cache;
    const hideCache = turnTokens.unknownCache || turnTokens.missingHistory;
    parts.cache.popoverRows.input.textContent = `${codexPlusUsageFormatNumber(hideCache ? undefined : turnTokens.uncached)} tok`;
    parts.cache.popoverRows.cached.textContent = `${codexPlusUsageFormatNumber(hideCache ? undefined : turnTokens.cached)} tok`;
    parts.cache.popoverRows.output.textContent = `${codexPlusUsageFormatNumber(turnTokens.missingHistory ? undefined : turnTokens.output)} tok`;
    parts.context.threshold(threshold);
    for (const part of [parts.speed,parts.cache,parts.context]) {
      if (!part.popover.hidden && !part.trend.hidden) remixDrawTrend(part,snapshot,ledger);
    }
    parts.context.titleLabel.textContent = `${contextLabel} ${context}`;
    parts.context.titleValue.textContent = contextWindow && used != null ? `${remixContextK(used)} / ${remixContextK(contextWindow)}` : "--";
    parts.context.titleValue.title = actual;
    if (parts.ring) {
      const filled = percent == null ? 0 : (percent / 100) * codexPlusUsageRingCircumference;
      parts.ring.setAttribute("stroke-dasharray", `${filled.toFixed(2)} ${codexPlusUsageRingCircumference}`);
      parts.context.titleIcon.lastElementChild.setAttribute("stroke-dasharray",parts.ring.getAttribute("stroke-dasharray"));
      codexPlusUsageHost.syncRing?.();
    }
    node.setAttribute("aria-label", text.aria);
  }

  function codexPlusUsageFormatCompact(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) return "--";
    const units = [[1e9, "B"], [1e6, "M"], [1e3, "K"]];
    const unit = units.find(([threshold]) => number >= threshold);
    if (!unit) return codexPlusUsageFormatNumber(number);
    const scaled = number / unit[0];
    const rounded = Number(scaled.toFixed(scaled < 10 ? 1 : 0));
    return `${rounded}${unit[1]}`;
  }

  /** 把 token 角标放到本轮最后一个已完成 assistant 动作栏，和原生时间提示同一行。 */
  function codexPlusUsageRenderTurnUsage(threadId) {
    if (!threadId) return;
    const bundle = codexPlusUsageState.turnUsage.get(threadId);
    const byTurn = bundle?.byTurn instanceof Map ? bundle.byTurn : new Map();
    const rows = [...document.querySelectorAll(".turn-action-controls")]
      .filter((row) => row.querySelector("[data-assistant-message-sent-time]"));
    const rowTurns = new Map();
    const latestByTurn = new Map();
    for (const row of rows) {
      const turnId = row.closest("[data-content-search-turn-key]")
        ?.getAttribute("data-content-search-turn-key") || "";
      rowTurns.set(row, turnId);
      if (turnId) latestByTurn.set(turnId, row);
    }
    const text = codexPlusUsageText();
    for (const row of rows) {
      const turnId = rowTurns.get(row) || "";
      const isLatestRow = turnId ? latestByTurn.get(turnId) === row : false;
      const usage = isLatestRow && !row.querySelector("[data-codex-plus-turn-usage]") ? byTurn.get(turnId)?.usage : null;
      const badges = [...row.querySelectorAll("[data-remix-turn-usage]")];
      if (!usage) {
        badges.forEach((badge) => badge.remove());
        continue;
      }
      let badge = badges.shift() || null;
      badges.forEach((extra) => extra.remove());
      if (!badge) {
        badge = document.createElement("span");
        badge.dataset.codexPlusExt = codexPlusUsageOwner;
        badge.dataset.remixTurnUsage = turnId;
        badge.setAttribute("role", "note");
      }
      const time = row.querySelector("[data-assistant-message-sent-time]");
      if (badge.parentElement !== row || badge.nextElementSibling !== time) {
        row.insertBefore(badge, time || null);
      }
      const total = text.turnUsage(codexPlusUsageFormatNumber(usage.total));
      if (badge.textContent !== total) {
        badge.textContent = total;
        badge.setAttribute("aria-label", total);
      }
      const title = text.turnUsageTitle(usage);
      if (badge.title !== title) badge.title = title;
    }
  }

  function codexPlusUsageTurnUsageCurrent(threadId) {
    const bundle = codexPlusUsageState.turnUsage.get(threadId);
    return bundle && Date.now() - Number(bundle.loadedAt || 0) < codexPlusUsageTurnUsageCacheMs
      ? bundle
      : null;
  }

  function codexPlusUsageRememberTurnUsage(threadId, bundle) {
    codexPlusUsageState.turnUsage.delete(threadId);
    codexPlusUsageState.turnUsage.set(threadId, bundle);
    if (codexPlusUsageState.turnUsage.size > 32) {
      codexPlusUsageState.turnUsage.delete(codexPlusUsageState.turnUsage.keys().next().value);
    }
  }

  /** 用尾部事件补齐或覆盖当前轮，不整读 rollout，也不延长完整历史的缓存期限。 */
  function codexPlusUsageMergeLiveTurnUsage(threadId, events) {
    const id = codexPlusUsageValidThreadId(threadId);
    if (!id) return null;
    codexPlusUsageTokenLive(id, events);
    const current = codexPlusUsageState.turnUsage.get(id);
    const byTurn = new Map(current?.byTurn instanceof Map ? current.byTurn : []);
    let changed = false;
    for (const [turnId, value] of codexPlusUsageLiveTurnUsage(events)) {
      byTurn.set(turnId, value);
      changed = true;
    }
    if (!changed) return current || null;
    const bundle = {
      byTurn,
      loadedAt: Number(current?.loadedAt || 0),
      liveUpdatedAt: Date.now(),
      failed: false,
    };
    codexPlusUsageRememberTurnUsage(id, bundle);
    if (codexPlusUsageState.threadId === id) codexPlusUsageRenderTurnUsage(id);
    return bundle;
  }

  /** 轮次完成时只补一次轻量尾部；秒级轮询本身也会增量更新同一份角标缓存。 */
  function codexPlusUsageRefreshLiveTurnUsage(threadId) {
    const id = codexPlusUsageValidThreadId(threadId);
    if (!id || !codexPlusUsageState.running) return Promise.resolve(null);
    const pending = codexPlusUsageState.turnUsageLiveInFlight.get(id);
    if (pending) return pending;
    const task = (async () => {
      try {
        const result = await codexPlusUsageHost.call("/thread-usage-live", { session_id: id });
        if (!codexPlusUsageState.running || result?.status !== "ok" || !Array.isArray(result.events)) {
          return null;
        }
        return codexPlusUsageMergeLiveTurnUsage(id, result.events);
      } catch {
        // 常规轮询会继续补数；完成事件上的尾读失败不单独刷诊断日志。
        return null;
      } finally {
        codexPlusUsageState.turnUsageLiveInFlight.delete(id);
      }
    })();
    codexPlusUsageState.turnUsageLiveInFlight.set(id, task);
    return task;
  }

  /**
   * 完整历史只在进入会话或缓存缺失时取。并发请求按 thread id 去重；
   * 新完成的轮次由 `codexPlusUsageMergeLiveTurnUsage` 从轻量尾部增量补齐。
   */
  function codexPlusUsageRefreshTurnUsage(threadId) {
    const id = codexPlusUsageValidThreadId(threadId);
    if (!id || !codexPlusUsageState.running) return Promise.resolve(null);
    const cached = codexPlusUsageState.turnUsage.get(id);
    if (cached && Date.now() - Number(cached.loadedAt || 0) < codexPlusUsageTurnUsageCacheMs) {
      if (codexPlusUsageState.threadId === id) codexPlusUsageRenderTurnUsage(id);
      return Promise.resolve(cached);
    }
    const pending = codexPlusUsageState.turnUsageInFlight.get(id);
    if (pending) return pending;
    const task = (async () => {
      try {
        const result = await codexPlusUsageHost.call("/thread-usage-history", { session_id: id });
        if (!codexPlusUsageState.running) return null;
        if (result?.status !== "ok" || !Array.isArray(result.history)) {
          const status = String(result?.status || "invalid").slice(0, 32);
          codexPlusUsageDiagnoseOnce("usage_statusline_turn_usage_unavailable", status, {
            status,
            message: String(result?.message || "").slice(0, 200),
          });
          if (!cached) {
            codexPlusUsageState.turnUsage.set(id, {
              byTurn: new Map(),
              loadedAt: Date.now(),
              failed: true,
            });
          }
          return null;
        }
        const bundle = {
          byTurn: codexPlusUsageFinalTurnUsage(result.history),
          loadedAt: Date.now(),
          failed: false,
        };
        codexPlusUsageTokenHistory(id, result.history);
        codexPlusUsageRememberTurnUsage(id, bundle);
        if (codexPlusUsageState.threadId === id) codexPlusUsageRender(codexPlusUsageSnapshot(codexPlusUsageState.cache.get(id)));
        if (codexPlusUsageState.threadId === id) codexPlusUsageRenderTurnUsage(id);
        return bundle;
      } catch (error) {
        if (codexPlusUsageState.running) {
          codexPlusUsageHost.diagnose("usage_statusline_turn_usage_failed", {
            errorName: error?.name || "",
            errorMessage: error?.message || String(error),
          });
          if (!cached) {
            codexPlusUsageState.turnUsage.set(id, {
              byTurn: new Map(),
              loadedAt: Date.now(),
              failed: true,
            });
          }
        }
        return null;
      } finally {
        codexPlusUsageState.turnUsageInFlight.delete(id);
      }
    })();
    codexPlusUsageState.turnUsageInFlight.set(id, task);
    return task;
  }

  function codexPlusUsageSchedule(delay) {
    if (!codexPlusUsageState.running) return;
    clearTimeout(codexPlusUsageState.timer);
    codexPlusUsageState.timer = window.setTimeout(codexPlusUsageTick, delay);
  }

  /** 开关就是拓展本身：拓展启用（装上）时显示，停用 / 卸下时撤掉。 */
  function codexPlusUsageEnabled() {
    return codexPlusUsageState.running;
  }

  /** 挂载与取数分开：切换时先恢复栏位，网络请求只更新数值。 */
  function codexPlusUsageSyncPlacement() {
    const enabled = codexPlusUsageEnabled();
    const found = enabled ? codexPlusUsageComposerCard() : null;
    const card = found?.card || null;
    const thread = codexPlusUsageResolveThread(card);
    if (enabled) codexPlusUsageReportPlacement(found, thread);
    const threadId = thread.id;
    if (!card) {
      codexPlusUsageState.above?.remove();
      codexPlusUsageHide();
      codexPlusUsageState.threadId = "";
      codexPlusUsageState.liveRequest = null;
      codexPlusUsageState.samples = [];
      codexPlusUsageState.turnClock = null;
      codexPlusUsageState.compactTurns.clear();
      return null;
    }
    const state = codexPlusUsageState;
    if (!state.above) {
      state.above = document.createElement("div");
      state.above.className = "remix-usage";
      state.above.id = "remix-request";
      state.above.dataset.codexPlusExt = codexPlusUsageOwner;
    }
    const root = card.closest("[data-codex-composer-root]") || card;
    const slot = [...state.aboveHosts].find(c => c.isConnected && c.closest("[data-codex-plus-ui-slot]")?.nextElementSibling === root);
    if (state.showRequest) {
      if (slot && state.above.parentElement !== slot) slot.append(state.above);
      if (!slot && state.above.nextElementSibling !== root) root.before(state.above);
    }
    const changed = codexPlusUsageState.threadId !== threadId
      || !codexPlusUsageState.node?.isConnected
      || !codexPlusUsageNodePlaced(codexPlusUsageState.node, card);
    const node = codexPlusUsageEnsureNode(card);
    if (!node) return null;
    if (changed) {
      if (codexPlusUsageState.threadId !== threadId) {
        state.turnClock = null;
        state.liveRequest = null;
        state.samples = [];
        void remixRestoreTurnTime(threadId);
        codexPlusUsageState.compactTurns.clear();
        if (state.parts) codexPlusUsageOpenPopover(node,"");
      }
      codexPlusUsageState.threadId = threadId;
      codexPlusUsageState.failures = 0;
      codexPlusUsageState.lastFingerprint = "";
    }
    if (!threadId) {
      if (!state.parts) codexPlusUsageBuild(node);
      if (node.dataset.hidden !== "true") codexPlusUsageHide();
      if (changed) codexPlusUsageRenderRelay();
      return null;
    }
    codexPlusUsageShow(node);
    codexPlusUsageRender(codexPlusUsageSnapshot(codexPlusUsageState.cache.get(threadId)));
    if (changed && codexPlusUsageState.parts?.context?.compact) {
      codexPlusUsageState.parts.context.compact.disabled = codexPlusUsageState.compacting.has(threadId);
      codexPlusUsageRenderRelay();
    }
    codexPlusUsageRenderTurnUsage(threadId);
    if (changed) {
      void codexPlusUsageRefreshTurnUsage(threadId);
    }
    return { card, threadId, changed };
  }

  /**
   * Codex 会随滚动重建消息节点。这里只同步轻量 DOM 并复用历史缓存；公开的
   * ctx.onScan 调它，不能把整份 `/thread-usage-history` 带进高频扫描。
   */
  function codexPlusUsageSyncDom() {
    if (!codexPlusUsageState.running) return null;
    const placement = codexPlusUsageSyncPlacement();
    const threadId = placement?.threadId || codexPlusUsageState.threadId;
    if (!threadId) return placement;
    codexPlusUsageRenderTurnUsage(threadId);
    if (!codexPlusUsageTurnUsageCurrent(threadId)) {
      void codexPlusUsageRefreshTurnUsage(threadId);
    }
    return placement;
  }

  /** 轮次结束后只补轻量尾部；当前会话仍以 composer / 可见 assistant 为准。 */
  function codexPlusUsageNoteTurnCompleted(threadId) {
    if (!codexPlusUsageState.running) return;
    const placement = codexPlusUsageSyncPlacement();
    const current = placement?.threadId || codexPlusUsageState.threadId;
    if (!current) return;
    const completed = codexPlusUsageValidThreadId(threadId);
    if (completed && completed !== current) return;
    void codexPlusUsageRefreshLiveTurnUsage(current);
  }

  function codexPlusUsageRemember(threadId, update) {
    const bundle = Array.isArray(update) ? { events: update } : update;
    if (!bundle) return;
    const previous = codexPlusUsageState.cache.get(threadId);
    const incomingRequests = Array.isArray(bundle.requests)
      ? bundle.requests.filter(request => codexPlusUsageValidThreadId(request.threadId) === threadId)
        .map(request => ({...request,threadId})).sort((a,b) => b.timestampMs - a.timestampMs)
      : [];
    // 请求完成事件和 request-log 落盘不是同一时刻。临时空结果或读取失败时保留
    // 本会话最近一组可计算的速度样本，避免轮次刚结束时 TPS 跳成 `--`。
    const old = previous?.requests || [];
    const requests = incomingRequests.length && (incomingRequests.length !== old.length ||
      incomingRequests.some((r,i) => r.id !== old[i].id || r.durationMs !== old[i].durationMs || r.firstTokenMs !== old[i].firstTokenMs || r.usage?.outputTokens !== old[i].usage?.outputTokens)) ? incomingRequests : old;
    if (requests !== old) {
      for (const [index,r] of requests.entries()) {
        if (!r.success || !r.usage) continue;
        const baseline = remixBaseline(requests,r.model,index+1);
        r.useCall = !r.stream || r.attempts > 1 || !remixCanMeasureDecode(r.usage.outputTokens,r.durationMs,r.firstTokenMs,baseline);
      }
    }
    const ledger = codexPlusUsageState.tokenUsage.get(threadId);
    if (requests !== old || ledger?.version !== previous?.timingVersion) remixTurnTiming(ledger, requests, threadId);
    codexPlusUsageState.cache.delete(threadId);
    codexPlusUsageState.cache.set(threadId, { ...bundle, requests, timingVersion:ledger?.version, events: bundle.events.length ? bundle.events.slice(-24) : previous?.events || [] });
    if (codexPlusUsageState.cache.size > 32) {
      codexPlusUsageState.cache.delete(codexPlusUsageState.cache.keys().next().value);
    }
  }

  /** 只观察输入框结构和会话标识，忽略状态栏自身的写入，避免自喂循环。 */
  function codexPlusUsageObserve() {
    if (!document.body || typeof MutationObserver !== "function") return;
    // 旧版 Codex 没有前三个标记，输入框结构变化只能靠旧类名感知（issue #2753）。
    const selector = `[data-codex-composer-root], ${codexPlusUsageCardSelector}, [data-above-composer-conversation-id], ${codexPlusUsageLegacyCardSelector}`;
    codexPlusUsageState.observer = new MutationObserver((records) => {
      const relevant = records.some((record) => {
        if (record.target?.closest?.("[data-codex-plus-ext]")) return false;
        if (record.type === "attributes") return true;
        return [...record.addedNodes, ...record.removedNodes].some((node) =>
          node.nodeType === 1 && !node.matches?.("[data-codex-plus-ext]")
          && (node.matches?.(selector) || node.querySelector?.(selector)));
      });
      if (!relevant) return;
      const placement = codexPlusUsageSyncPlacement();
      if (placement?.changed) codexPlusUsageSchedule(0);
    });
    codexPlusUsageState.observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [
        "data-above-composer-conversation-id", "data-composer-placement",
        "data-app-action-sidebar-thread-selected", "data-app-action-sidebar-thread-id",
        // 旧版侧边栏用 active / aria-current 标当前行。
        "data-app-action-sidebar-thread-active", "aria-current",
      ],
    });
  }

  async function codexPlusUsageRefresh(threadId) {
    if (codexPlusUsageState.inFlight) return null;
    codexPlusUsageState.inFlight = true;
    try {
      // ctx.call 遇到 status: "failed" 会 reject，和桥接出错一样按失败计数。
      const [result, requestLog] = await Promise.all([
        codexPlusUsageHost.call("/thread-usage-live", { session_id: threadId }),
        codexPlusUsageHost.call("/request-log/recent", { limit: 100 }).catch((e) => {
          codexPlusUsageDiagnoseOnce("usage_request_log_failed",e.name,{errorName:e.name});
          return null;
        }),
      ]);
      codexPlusUsageState.failures = 0;
      const requests = requestLog?.status === "ok" && Array.isArray(requestLog.entries)
        ? requestLog.entries
        : [];
      if (result?.status !== "ok" || !Array.isArray(result.events)) {
        // 栏位照样显示占位符；这里只把宿主给的原因记一次，便于区分「没挂上」和「没数据」。
        const status = String(result?.status || "invalid").slice(0, 32);
        codexPlusUsageDiagnoseOnce("usage_statusline_data_unavailable", status, {
          status,
          message: String(result?.message || "").slice(0, 200),
        });
        return { threadId, events: [], requests };
      }
      codexPlusUsageNoteDataGaps(result.events);
      codexPlusUsageMergeLiveTurnUsage(threadId, result.events);
      return { threadId, events: result.events, requests };
    } finally {
      codexPlusUsageState.inFlight = false;
    }
  }

  async function codexPlusUsageTick() {
    if (!codexPlusUsageState.running) return;
    if (!codexPlusUsageEnabled()) {
      codexPlusUsageHide();
      codexPlusUsageSchedule(codexPlusUsageIdleIntervalMs);
      return;
    }
    // 页面不可见时不拉数据，但保留轮询，切回来下一拍就会刷新。
    if (document.hidden) {
      codexPlusUsageSchedule(codexPlusUsageIdleIntervalMs);
      return;
    }
    const placement = codexPlusUsageSyncPlacement();
    if (!placement) {
      codexPlusUsageSchedule(codexPlusUsageIdleIntervalMs);
      return;
    }
    const { threadId } = placement;
    if (codexPlusUsageState.inFlight) {
      codexPlusUsageSchedule(codexPlusUsageActiveIntervalMs);
      return;
    }
    let update = null;
    try {
      update = await codexPlusUsageRefresh(threadId);
    } catch (error) {
      if (codexPlusUsageState.threadId === threadId) codexPlusUsageState.failures += 1;
      if (codexPlusUsageState.failures === codexPlusUsageFailureLimit) {
        codexPlusUsageHost.diagnose("usage_statusline_bridge_failed", {
          errorName: error?.name || "",
          errorMessage: error?.message || String(error),
        });
      }
    }
    if (!codexPlusUsageState.running) return;
    codexPlusUsageRemember(threadId, update);
    const current = codexPlusUsageSyncPlacement();
    if (!current || current.threadId !== threadId) {
      codexPlusUsageSchedule(current ? 0 : codexPlusUsageIdleIntervalMs);
      return;
    }
    const snapshot = codexPlusUsageSnapshot(codexPlusUsageState.cache.get(threadId));
    if (snapshot) {
      codexPlusUsageRender(snapshot);
      codexPlusUsageRenderTurnUsage(threadId);
      // 刚有事件说明本轮在跑，加密轮询；本轮已经结束就拉长间隔。
      const running = codexPlusUsageState.turnClock?.ended === false || codexPlusUsageState.liveRequest;
      codexPlusUsageSchedule(snapshot.stale && !running ? codexPlusUsageIdleIntervalMs : codexPlusUsageActiveIntervalMs);
      return;
    }
    if (codexPlusUsageState.failures >= codexPlusUsageFailureLimit) {
      // 桥接连续失败仍保留栏位与最近读数，只降低取数频率。
      codexPlusUsageSchedule(30000);
      return;
    }
    // 会话已经确定、只是还没写出 token 事件（新会话第一轮）：先显示占位符，
    // 用较慢的间隔等第一条数据，避免空转。
    codexPlusUsageRender(null);
    codexPlusUsageRenderTurnUsage(threadId);
    codexPlusUsageSchedule(codexPlusUsageWarmupIntervalMs);
  }

  /**
   * 观察与轮询随拓展装卸（main.js 的 ctx.effect）：装上时开始，停用 / 热重载时停下并摘掉状态栏与样式，
   * 没装着时什么也不跑。热重载会重新执行本文件，旧实例的状态随旧作用域丢掉。
   */
  function startCodexPlusUsageStatusLine() {
    if (codexPlusUsageState.running) return;
    codexPlusUsageState.running = true;
    codexPlusUsageInstallStyle();
    if (!codexPlusUsageState.observer) codexPlusUsageObserve();
    codexPlusUsageSyncDom();
    codexPlusUsageSchedule(600);
  }

  /** 立即重新挂载、取一次数（插槽容器变了时由 main.js 调）。 */
  function syncCodexPlusUsageStatusLine() {
    codexPlusUsageSyncDom();
    codexPlusUsageSchedule(0);
  }

  function stopCodexPlusUsageStatusLine() {
    codexPlusUsageState.running = false;
    codexPlusUsageState.parts?.cleanup?.();
    clearTimeout(codexPlusUsageState.timer);
    codexPlusUsageState.timer = 0;
    codexPlusUsageState.observer?.disconnect();
    codexPlusUsageState.observer = null;
    // 把节点整个摘掉：留一个隐藏节点等于每次重载多挂一个。
    codexPlusUsageState.node?.remove();
    codexPlusUsageState.above?.remove();
    codexPlusUsageState.above = null;
    codexPlusUsageState.node = null;
    codexPlusUsageState.parts = null;
    codexPlusUsageState.lastFingerprint = "";
    codexPlusUsageState.cache.clear();
    codexPlusUsageState.lastSnapshot = null;
    codexPlusUsageState.liveRequest = null;
    codexPlusUsageState.turnUsage.clear();
    codexPlusUsageState.turnUsageInFlight.clear();
    codexPlusUsageState.turnUsageLiveInFlight.clear();
    codexPlusUsageState.tokenUsage.clear();
    codexPlusUsageState.compactTurns.clear();
    codexPlusUsageState.tokenScope = "session";
    document.querySelectorAll("[data-remix-turn-usage]").forEach((node) => node.remove());
    document.getElementById(codexPlusUsageStyleId)?.remove();
  }
