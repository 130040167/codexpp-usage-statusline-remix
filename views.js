  const remixScopes = {
    context: { native: "原生用量", compact: "压缩判定" },
    speed: { live: "实时", turn: "本轮对话" },
    cache: { request: "最近请求", turn: "本轮对话", session: "整个会话" },
  };
  const remixSpeedRows = {
    live: [
      ["请求耗时", "从本次请求开始计时；空闲时保留最近一次结果"],
      ["首字延迟", "从网关收到请求到首段输出，含排队和重试"],
      ["模型调用速度", "本次输出 ÷ 请求耗时，包含首字等待"],
      ["本次输出", "生成期间为网关估算，完成后采用正式用量"],
    ],
    turn: [
      ["本轮耗时", "按 Codex 消息的整轮时长统计，包含模型请求、工具执行和等待"],
      ["平均首字延迟", "本轮流式请求从网关收到请求到首段输出的平均时间，含排队和重试"],
      ["模型调用速度", "本轮有效请求的总输出 ÷ 请求总时长，包含首字等待"],
      ["本轮输出吞吐", "本轮输出 ÷ 本轮耗时，含工具和等待。缺少起止时间时使用相邻用量记录的有效区间"],
    ],
  };

  function remixHitRate(usage) {
    return usage?.input > 0 && !usage.unknownCache && !usage.missingHistory && Number.isFinite(usage.cached)
      ? usage.cached * 100 / usage.input : null;
  }

  function remixHitLabel(rate, digits = 1) {
    if (rate == null) return "--";
    const display = rate < 100 ? Math.min(rate,100 - 10 ** -digits) : rate;
    return `${display.toFixed(digits)}%`;
  }

  // 只在网关新样本到达时计算。估算计数回退、重试或休眠后不跨段算差值。
  function remixSampleRequest(r) {
    const state = codexPlusUsageState;
    if (r?.phase === "retrying") state.samples.length = 0;
    if (!r || r.phase !== "generating" || !Number.isFinite(r.estimatedOutputTokens)) return;
    const points = state.samples;
    const last = points.at(-1);
    const at = r.sampledAt, output = r.estimatedOutputTokens;
    if (last && (last.id !== r.id || last.start !== r.startedAtMs || last.attempt !== r.attempts
        || at - last.at > 5000 || output < last.output)) points.length = 0;
    const elapsed = at - r.startedAtMs;
    const first = r.firstTokenMs;
    const anchor = points.find(p => at - p.at <= 4000);
    const sliding = anchor && at - anchor.at >= 1000;
    const ms = sliding ? at - anchor.at : 0;
    const delta = sliding ? output - anchor.output : 0;
    const baseline = remixBaseline(state.cache.get(state.threadId)?.requests || [],r.model);
    const burst = sliding && delta > 0 && delta * 1000 / ms > 4 * (baseline || 100) && delta === output-last.output;
    r.unreliable = burst || !remixCanMeasureDecode(output,elapsed,first,baseline);
    const rate = sliding && !burst && (delta === 0 || codexPlusUsageTimingSampleIsPlausible(delta,ms))
      ? delta * 1000 / ms : null;
    points.push({id:r.id,start:r.startedAtMs,attempt:r.attempts,at,output,rate,sliding});
    if (points.length > 30) points.shift();
  }

  function remixRequestPoint(output,timing) {
    if (!timing) return null;
    const {ms,first,end} = timing;
    const useCall = timing.useCall || !remixCanMeasureDecode(output,ms,first);
    if (useCall && !codexPlusUsageTimingSampleIsPlausible(output,ms)) return null;
    return {at:end,values:[output * 1000 / (useCall ? ms : ms-first)],useCall};
  }

  function remixPendingRequest(r,ledger,clock,model) {
    if (!r.success || !r.usage || !remixModelMatches(model,r.model) || ledger?.matchedIds?.has(r.id)) return false;
    if (clock && !clock.ended && r.startedAtMs >= clock.started) {
      // 同轮其他调用可能先落盘。已超出最近窗口的旧请求不能再次叠加。
      if (r.timestampMs > (ledger?.latestAt ?? -Infinity)) return true;
      return ledger.latestTurn === clock.id && (ledger.recent.length < 30 || r.timestampMs >= ledger.recent[0].at)
        && !ledger.recent.some(c=>c.at >= r.timestampMs && c.input === r.usage.inputTokens && c.output === r.usage.outputTokens);
    }
    return (!clock || clock.ended) && r.timestampMs > (ledger?.latestAt ?? -Infinity);
  }

  function remixCurrentRequest(snapshot,ledger,clock,live,requests) {
    // 先合并已完成但尚未落入会话用量的请求，避免下一次等待覆盖上一笔正式速度。
    const points = [];
    for (const c of ledger?.recent || []) {
      const point = remixRequestPoint(c.output,c.timing);
      if (point) points.push(point);
    }
    let completed;
    const pending = [];
    const model = requests?.length ? codexPlusUsageHost.selection()?.model : null;
    for (const r of requests || []) {
      if (!remixPendingRequest(r,ledger,clock,model)) continue;
      const timing = {id:r.id,ms:r.durationMs,first:r.stream ? r.firstTokenMs : null,end:r.timestampMs,useCall:r.useCall};
      const output = r.usage.outputTokens;
      completed ??= {timing,output};
      const point = remixRequestPoint(output,timing);
      if (point) pending.push(point);
      if (pending.length === 30) break;
    }
    points.push(...pending.reverse());
    points.sort((a,b)=>a.at-b.at);
    snapshot.liveHistory = points.slice(-30);
    const latest = points.at(-1);
    const recent = latest?.useCall ? {callSpeed:latest.values[0]} : {decodeSpeed:latest?.values[0]};
    if (live && (!clock || (clock.ended ? live.startedAtMs > clock.at : live.startedAtMs >= clock.started))
        && !ledger?.matchedIds?.has(live.id) && !requests?.some(r => r.id === live.id)) {
      const ms = live.sampledAt - live.startedAtMs;
      const sample = codexPlusUsageState.samples.at(-1);
      const active = live.phase === "generating";
      const output = active ? live.estimatedOutputTokens : undefined;
      const rate = active && sample?.at === live.sampledAt && sample.id === live.id ? sample.rate : null;
      return {
        id:live.id, phase:live.phase, at:live.sampledAt, ms, output,
        firstTokenMs:active ? live.firstTokenMs : null,
        ...(rate == null ? recent : {decodeSpeed:rate}), previous:rate == null && !!latest,
        callTps:active && codexPlusUsageTimingSampleIsPlausible(output,ms) ? output * 1000 / ms : null,
        note:rate == null ? (!latest ? "等待本次请求输出" : latest.useCall ? "当前请求暂无测速样本，显示最近一次调用均速，含首字等待" : "当前请求暂无测速样本，显示最近一次有效速度")
          : "最近 4 秒内的输出增量 ÷ 采样时长，使用网关估算值",
      };
    }
    const last = completed && completed.timing.end === latest?.at ? completed : ledger?.recent.at(-1);
    if (!last) return;
    const {timing,output} = last;
    if (!timing) return {phase:"done",output,at:last.at,...recent,previous:!!latest,note:!latest ? "最近请求缺少计时记录" : "最近请求缺少计时，显示最近一次有效速度"};
    const {ms,first,end} = timing;
    const valid = Number.isFinite(first) && first >= 0 && first <= ms;
    return {
      id:timing.id, phase:"done", at:end, ms, output, firstTokenMs:valid ? first : null,
      ...recent,
      callTps:codexPlusUsageTimingSampleIsPlausible(output,ms) ? output * 1000 / ms : null,
      note:latest?.useCall ? "首字后的生成时长不可靠，按输出量 ÷ 请求总耗时计算，含首字等待" : "最近一次有效请求的正式输出量 ÷ 扣除首字等待后的生成时长",
    };
  }

  function remixSaveViews() {
    const {speedScope,tokenScope,contextScope,charts} = codexPlusUsageState;
    codexPlusUsageHost.storage.set("metricViews",{
      context:contextScope,
      speed:speedScope, cache:tokenScope, speedChart:charts.speed, cacheChart:charts.cache, contextChart:charts.context,
    });
  }

  function remixSelectScope(button) {
    const state = codexPlusUsageState;
    const key = button.dataset.contextScope ? "contextScope" : button.dataset.speedScope ? "speedScope" : "tokenScope";
    const next = button.dataset[key];
    if (state[key] === next) return;
    state[key] = next;
    remixSaveViews();
    codexPlusUsageRender(codexPlusUsageSnapshot(state.cache.get(state.threadId)));
  }

  function remixBuildView(part,key) {
    part.key = key;
    const {popover,title} = part;
    popover.classList.add("remix-stack");
    const sheet = document.createElement("div");
    sheet.className = "remix-sheet";
    sheet.append(...popover.children);
    remixBuildScopes(part,key,sheet);
    const trend = part.trend = document.createElement("div");
    trend.id = `${popover.id}-trend`;
    trend.className = "remix-sheet remix-trend";
    trend.hidden = true;
    trend.setAttribute("role","group");
    trend.setAttribute("aria-label",{speed:"速度趋势",cache:"用量与缓存命中趋势",context:"上下文占用趋势"}[key]);
    title.type = "button";
    title.setAttribute("aria-controls",trend.id);
    title.addEventListener("click",() => {
      const {charts} = codexPlusUsageState;
      charts[key] = !charts[key];
      remixSaveViews();
      remixOpenTrend(part);
    });
    popover.append(trend,sheet);
  }

  function remixBuildScopes(part,key,sheet) {
    const scope = part.scope = document.createElement("div");
    scope.className = "codex-plus-usage-scope";
    scope.setAttribute("role","radiogroup");
    scope.setAttribute("aria-label",key === "context" ? "上下文统计方式" : key === "speed" ? "速度统计范围" : "用量统计范围");
    part.scopeButtons = Object.entries(remixScopes[key]).map(([value,label]) => {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset[key === "cache" ? "tokenScope" : `${key}Scope`] = value;
      if (key === "context") button.title = value === "native" ? "最近一次用量回报 ÷ 当前窗口" : remixCompactHint;
      button.setAttribute("role","radio");
      button.textContent = label;
      scope.append(button);
      return button;
    });
    scope.style.setProperty("--scopes",part.scopeButtons.length);
    sheet.insertBefore(scope,sheet.children[2]);
  }

  function remixUpdateView(part,scope) {
    if (part.activeScope === scope) return;
    part.activeScope = scope;
    part.chartKey = null;
    const index = Object.keys(remixScopes[part.key]).indexOf(scope);
    part.scope.style.setProperty("--usage-scope-index",index);
    part.scopeButtons.forEach((b,i) => {
      b.setAttribute("aria-checked",String(index === i));
      b.tabIndex = index === i ? 0 : -1;
    });
    if (part.key === "speed") Object.values(part.popoverRows).forEach((value,i) => {
      const [name,hint] = remixSpeedRows[scope][i];
      value.previousElementSibling.textContent = name;
      value.parentElement.title = hint;
    });
  }

  function remixOpenTrend(part) {
    const state = codexPlusUsageState;
    const open = state.charts[part.key];
    part.title.setAttribute("aria-expanded",String(open));
    part.title.title = open ? "收起趋势图" : "展开趋势图";
    part.trend.hidden = !open;
    remixFitTrend(part);
    if (!open) return;
    part.hover = null;
    remixDrawTrend(part,codexPlusUsageSnapshot(state.cache.get(state.threadId)),state.tokenUsage.get(state.threadId));
  }

  function remixFitTrend(part) {
    const available = Math.floor(codexPlusUsageState.node.getBoundingClientRect().top)-18;
    part.popover.style.maxHeight = `${Math.max(100,available)}px`;
  }

  // 以当前视图的总数为锚点逆推历史，避免把截断历史当作从零开始。
  function remixUsageSeries(ledger,snapshot,scope) {
    const current = codexPlusUsageScopedTokens(ledger,snapshot,scope);
    if (!current?.total) return [];
    const calls = scope === "turn" ? ledger?.calls : ledger?.recent;
    const rows = (snapshot?.extra || []).filter(r => scope !== "request" || !r.streaming);
    const previousTurn = scope === "turn" && snapshot?.currentTurn && ledger?.latestTurn !== codexPlusUsageState.turnClock?.id;
    const tail = previousTurn ? [] : calls?.slice(-30) || [];
    let {total,input,cached,missingHistory} = current;
    let unknown = Number(current.unknownCache || 0);
    const points = [];
    for (const r of [...rows,...tail.reverse()].slice(0,30)) {
      const data = scope === "request" ? r : {total,input,cached,missingHistory,unknownCache:unknown};
      points.push({at:r.at,values:[data.total,remixHitRate(data)],single:remixHitRate(r)});
      total -= r.total;
      input -= r.input;
      cached -= r.cached;
      if (r.unknownCache && unknown > 0) unknown--;
    }
    return points.reverse();
  }

  const remixDate = new Intl.DateTimeFormat("en-US",{month:"2-digit",day:"2-digit"});
  const remixTime = new Intl.DateTimeFormat("zh-CN",{hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"});

  function remixDrawTrend(part,snapshot,ledger) {
    const {key,activeScope:scope,trend} = part;
    const speed = key === "speed";
    const context = key === "context";
    // 用每次实际调用的占用及窗口，避免用会话累计量或待生效窗口重算历史。
    const compact = context && scope === "compact";
    const points = context ? (compact ? ledger?.compactPoints : ledger?.contextHistory) || []
      : speed ? remixSpeedSeries(ledger,snapshot,scope) : remixUsageSeries(ledger,snapshot,scope);
    const cumulative = key === "cache" && scope !== "request";
    const captions = context ? [compact ? "压缩判定" : "上下文已用"] : speed ? [scope === "turn" && snapshot?.decodeSpeed == null ? "输出吞吐" : "输出速度"]
      : cumulative ? ["累计 Token 用量","累计缓存命中"] : ["Token 用量","缓存命中"];
    const unit = "次请求";
    // 上下文按请求追加，重建历史也会产生新记录，无需每次刷新都遍历整条曲线。
    const signature = context ? points.at(-1) ?? (compact && ledger?.compactPending ? "loading" : "empty") : [scope,unit,captions[0],...points.map(p=>`${p.at}:${p.values}:${p.single}:${p.useCall}`)].join("|");
    const limitLine = part.limitLine;
    if (part.chartKey === signature && part.chartLimit === limitLine?.tokens && part.chartWindow === limitLine?.size) {
      part.highlight?.(part.hover);
      return;
    }
    part.chartKey = signature;
    part.chartLimit = limitLine?.tokens;
    part.chartWindow = limitLine?.size;
    part.highlight = null;
    const n = points.length;
    if (!n) {
      part.step = null;
      trend.innerHTML = `<div class="remix-empty">${compact && ledger?.compactPending ? "读取判定记录中" : "暂无趋势数据"}</div>`;
      return;
    }
    if (!trend.querySelector(".remix-plot")) {
      trend.innerHTML = `<div class="remix-head"><span></span><time></time></div>
        <div class="remix-plot" tabindex="0" role="group" aria-label="趋势数据">${captions.map((_,i) => `
          <div class="remix-series"${i ? ' style="--ink:var(--alt)"' : ""}><span></span><b></b></div>
          <svg viewBox="0 0 268 60" preserveAspectRatio="none" aria-hidden="true"${i ? ' style="--ink:var(--alt)"' : ""}>
            <defs><linearGradient id="${trend.id}-${i}" x1="0" x2="0" y1="0" y2="1">
              <stop stop-color="var(--ink)" stop-opacity=".19"/><stop offset="1" stop-color="var(--ink)" stop-opacity=".01"/>
            </linearGradient></defs>
            <path d="M4 6H264 M4 30H264 M4 54H264" fill="none" stroke="currentColor" stroke-opacity=".12" stroke-dasharray="3 4"/>
            <path class="area" fill="url(#${trend.id}-${i})"/>
            ${context ? '<path class="remix-limit-line" stroke="currentColor" stroke-dasharray="5 4" vector-effect="non-scaling-stroke"><title></title></path>' : ''}
            <path class="line" fill="none" stroke="var(--ink)" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
            <path class="guide" stroke="var(--ink)" stroke-opacity=".45" stroke-dasharray="3 2"/>
            <circle r="3" fill="var(--ink)" stroke="var(--color-token-bg-primary,Canvas)" stroke-width="1.5"/>
          </svg>`).join("")}</div>${context ? '<div class="remix-limit-key"></div>' : ''}`;
      const plot = trend.querySelector(".remix-plot");
      plot.onpointermove = event => {
        const box = plot.getBoundingClientRect();
        part.highlight((event.clientX-box.left)/box.width);
      };
      plot.onpointerleave = plot.onblur = () => part.highlight?.(null);
    }
    const last = n-1;
    const x = j => last ? 4 + 260 * j / last : 134;
    const full = n === (context ? remixContextHistoryLimit : 30);
    trend.querySelector(".remix-head span").textContent = `${context ? "上下文" : remixScopes[key][scope]} · ${full ? "最近 " : ""}${n} ${unit}`;
    const time = trend.querySelector("time");
    const series = [...trend.querySelectorAll("svg")].map((svg,i) => {
      const label = svg.previousElementSibling;
      if (context && !compact) label.parentElement.removeAttribute("title");
      const data = points.map(p => compact ? p.reading?.total : context ? p.contextTokens : p.values[i]);
      const known = data.filter(Number.isFinite);
      if (limitLine) known.push(0,limitLine.size);
      const low = known.length ? Math.min(...known) : 0;
      const high = known.length ? Math.max(...known) : 0;
      const span = Math.max(high-low,1);
      const y = v => 30 + ((high+low)/2-v)*48/span;
      if (context) {
        const line = svg.querySelector('.remix-limit-line');
        const key = trend.querySelector('.remix-limit-key');
        key.hidden = !limitLine;
        if (limitLine) {
          line.setAttribute('d',`M4 ${y(limitLine.tokens)}H264`);
          key.textContent = `当前阈值 ${limitLine.label}`;
          key.title = `当前配置的自动压缩阈值：${limitLine.label}（窗口 ${remixContextK(limitLine.size)}）`;
          line.firstElementChild.textContent = key.title;
        } else line.removeAttribute('d');
      }
      let path = "", area = "", start = null;
      data.forEach((v,j) => {
        if (!Number.isFinite(v)) return;
        const px = x(j), py = y(v);
        if (start == null) {
          start = px;
          path += `M${px},${py}h0.01`;
          area += `M${px},56L${px},${py}`;
        } else {
          path += `L${px},${py}`;
          area += `L${px},${py}`;
        }
        if (!Number.isFinite(data[j+1])) {
          area += `L${px},56Z`;
          start = null;
        }
      });
      svg.querySelector(".line").setAttribute("d",path);
      svg.querySelector(".area").setAttribute("d",area);
      const guide = svg.querySelector(".guide"), dot = svg.querySelector("circle");
      return (j,inspecting) => {
        const v = data[j];
        const knownValue = Number.isFinite(v);
        const detail = inspecting && i === 1 && cumulative;
        label.firstElementChild.textContent = points[j].useCall ? "调用均速（含首字等待）" : detail && points[j].single != null
          ? `单次 ${remixHitLabel(points[j].single,2)} · 累计缓存命中` : captions[i];
        label.lastElementChild.textContent = !knownValue ? "--" : speed ? `${Number(v.toFixed(1))} tok/s`
          : i ? remixHitLabel(v,detail ? 3 : 1) : `${codexPlusUsageFormatNumber(v)} tok`;
        if (compact) label.parentElement.title = remixCompactFormula(points[j].reading);
        if (context && knownValue) {
          const limit = points[j].contextWindow;
          const percent = codexPlusUsagePercent(v,limit);
          const caption = compact && !points[j].reading.actual ? "判定估算" : captions[i];
          label.firstElementChild.textContent = percent == null ? caption : `${caption} ${remixHitLabel(percent)}`;
          label.lastElementChild.textContent = limit > 0 ? `${remixContextK(v)} / ${remixContextK(limit)}` : `${remixContextK(v)} tok`;
        }
        guide.setAttribute("d",`M${x(j)},2V57`);
        dot.style.display = knownValue ? "" : "none";
        dot.setAttribute("cx",x(j));
        if (knownValue) dot.setAttribute("cy",y(v));
      };
    });
    let index = -1, inspecting = false;
    part.highlight = ratio => {
      part.hover = ratio;
      const j = ratio == null ? last : Math.min(last,Math.max(0,Math.round((ratio*268-4)/260*last)));
      if (j === index && inspecting === (ratio != null)) return;
      index = j;
      inspecting = ratio != null;
      const at = points[j].at;
      time.textContent = Number.isFinite(at) ? `${remixDate.format(at)} ${remixTime.format(at)}` : "";
      series.forEach(show => show(j,inspecting));
    };
    part.step = key => part.highlight(x(key === "Home" ? 0 : key === "End" ? last :
      index + (key === "ArrowLeft" ? -1 : 1))/268);
    part.highlight(part.hover);
  }

  function remixSpeedSeries(ledger,snapshot,scope) {
    const state = codexPlusUsageState;
    if (scope === "live") {
      const r = snapshot?.realtime;
      const points = snapshot?.liveHistory || [];
      if (r?.phase !== "generating" || r.previous || r.decodeSpeed == null) return points;
      return [...points.slice(-29),{at:r.at,values:[r.decodeSpeed]}];
    }
    const valid = !snapshot?.currentTurn || state.turnClock?.id === ledger?.latestTurn;
    const points = valid ? ledger?.rateHistory?.slice() || [] : [];
    const current = snapshot?.decodeSpeed ?? snapshot?.callSpeed ?? snapshot?.outputThroughput;
    if (current != null && (snapshot.provisional || !points.length)) {
      points.push({at:snapshot.streaming ? state.liveRequest.sampledAt : snapshot.recentRequest?.at ?? ledger?.latestAt,values:[current],useCall:snapshot.callSpeed != null});
    }
    return points.slice(-30);
  }

  const remixViewStyle = `
    .remix-usage .codex-plus-usage-popover.remix-stack{display:grid;grid-auto-rows:max-content;gap:7px;padding:0;background:transparent;border:none;box-shadow:none;overflow:auto;scrollbar-width:thin;filter:drop-shadow(0 5px 11px #182d391c)}
    .remix-usage .remix-sheet{box-sizing:border-box;min-width:0;border:1px solid var(--color-token-border-secondary,color-mix(in srgb,CanvasText 13%,Canvas));border-radius:8px;background:var(--color-token-bg-primary,Canvas);padding:12px 15px 10px;font-variant-numeric:tabular-nums}
    .remix-usage .remix-stack button.codex-plus-usage-popover-title{width:calc(100% + 10px);min-height:24px;padding:3px 5px;margin:-3px -5px 7px;border-radius:5px;border:none;background:transparent;cursor:pointer;font-family:inherit;flex-wrap:wrap;gap:2px 6px}
    .remix-usage .remix-stack button.codex-plus-usage-popover-title:hover{background:color-mix(in srgb,CanvasText 5%,transparent)}
    .remix-usage .remix-stack .codex-plus-usage-title-label:after{content:"";width:5px;height:5px;border:solid currentColor;border-width:1.25px 1.25px 0 0;transform:translateY(1px) rotate(-45deg);opacity:.55;margin-left:2px}
    .remix-usage .remix-stack [aria-expanded=true] .codex-plus-usage-title-label:after{transform:translateY(-1px) rotate(135deg)}
    .remix-usage .remix-trend{--ink:light-dark(#127e72,#62d3b8);--alt:light-dark(#526dc3,#99b5ff);font-size:11px;line-height:16px}
    .remix-usage .remix-head,.remix-usage .remix-series{display:flex;align-items:center;justify-content:space-between;gap:4px}
    .remix-usage .remix-head{color:color-mix(in srgb,CanvasText 64%,transparent);margin-bottom:6px}
    .remix-usage .remix-series{font-size:12px;margin-top:5px}
    .remix-usage .remix-series b{font-weight:550;color:var(--ink)}
    .remix-usage .remix-limit-line,.remix-usage .remix-limit-key{color:light-dark(#a36130,#e7b687)}
    .remix-usage .remix-limit-key{text-align:right;line-height:15px;cursor:help}
    .remix-usage .remix-limit-key:before{content:"";display:inline-block;width:18px;border-top:1px dashed;margin-right:6px;vertical-align:middle}
    .remix-usage .remix-plot{position:relative;cursor:crosshair;outline-offset:3px;border-radius:3px}
    .remix-usage .remix-plot:focus-visible{outline:1px solid color-mix(in srgb,var(--ink) 55%,transparent)}
    .remix-usage .remix-plot svg{overflow:visible;display:block;width:100%;height:54px;margin:3px 0 2px}
    .remix-usage :is([data-usage=speed],[data-usage=context]) .remix-plot svg{height:86px}
    .remix-usage .remix-empty{text-align:center;padding:18px 0;opacity:.65}
    @media(max-height:520px){
      .remix-usage .remix-plot svg{height:35px}
    }
  `;
