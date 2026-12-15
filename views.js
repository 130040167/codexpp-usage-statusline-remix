  const remixScopes = {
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
    if (!r || r.phase !== "generating" || !Number.isFinite(r.estimatedOutputTokens)) return;
    const points = state.samples;
    const last = points.at(-1);
    const at = r.sampledAt, output = r.estimatedOutputTokens;
    if (last && (last.id !== r.id || last.start !== r.startedAtMs || last.attempt !== r.attempts
        || at - last.at > 5000 || output < last.output)) points.length = 0;
    const elapsed = at - r.startedAtMs;
    const first = r.firstTokenMs;
    if (!Number.isFinite(first) || first < 0 || elapsed <= first) return;
    const anchor = points.find(p => at - p.at <= 4000);
    const sliding = anchor && at - anchor.at >= 1000;
    const ms = sliding ? at - anchor.at : elapsed - first;
    const delta = sliding ? output - anchor.output : output;
    const rate = ms >= 500 && (delta === 0 || codexPlusUsageTimingSampleIsPlausible(delta,ms))
      ? delta * 1000 / ms : null;
    points.push({id:r.id,start:r.startedAtMs,attempt:r.attempts,at,output,rate,sliding});
    if (points.length > 30) points.shift();
  }

  function remixCurrentRequest(snapshot,ledger,clock,live,requests) {
    if (live && (!clock || (clock.ended ? live.startedAtMs > clock.at : live.startedAtMs >= clock.started))
        && !requests?.some(r => r.id === live.id)) {
      const ms = live.sampledAt - live.startedAtMs;
      const sample = codexPlusUsageState.samples.at(-1);
      const active = live.phase === "generating";
      const output = active ? live.estimatedOutputTokens : undefined;
      return {
        id:live.id, phase:live.phase, at:live.sampledAt, ms, output,
        firstTokenMs:active ? live.firstTokenMs : null,
        decodeSpeed:active && sample?.at === live.sampledAt && sample.id === live.id ? sample.rate : null,
        callTps:active && codexPlusUsageTimingSampleIsPlausible(output,ms) ? output * 1000 / ms : null,
        note:!active ? "等待本次请求输出" : sample?.sliding
          ? "最近 4 秒内的输出增量 ÷ 采样时长，使用网关估算值" : "生成中，按首字后的网关估算输出计算",
      };
    }
    if (!snapshot.recentTiming && clock && ledger?.latestTurn !== clock.id && ledger?.latestAt <= clock.at) return;
    const last = ledger?.calls?.at(-1);
    const timing = snapshot.recentTiming ?? last?.timing;
    const output = snapshot.recentRequest?.output ?? last?.output;
    if (!timing) return output == null ? undefined : {phase:"done", output, at:last.at, note:"最近请求缺少计时记录"};
    const {ms,first,end} = timing;
    const valid = Number.isFinite(first) && first >= 0 && first <= ms;
    return {
      id:timing.id, phase:"done", at:end, ms, output, firstTokenMs:valid ? first : null,
      decodeSpeed:valid && codexPlusUsageTimingSampleIsPlausible(output,ms-first) ? output * 1000 / (ms-first) : null,
      callTps:codexPlusUsageTimingSampleIsPlausible(output,ms) ? output * 1000 / ms : null,
      note:"最近请求的正式用量 ÷ 扣除首字等待后的生成时长",
    };
  }

  function remixSaveViews() {
    const {speedScope,tokenScope,charts} = codexPlusUsageState;
    codexPlusUsageHost.storage.set("metricViews",{
      speed:speedScope, cache:tokenScope, speedChart:charts.speed, cacheChart:charts.cache,
    });
  }

  function remixSelectScope(button) {
    const state = codexPlusUsageState;
    const key = button.dataset.speedScope ? "speedScope" : "tokenScope";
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
    const scope = part.scope = document.createElement("div");
    scope.className = "codex-plus-usage-scope";
    scope.setAttribute("role","radiogroup");
    scope.setAttribute("aria-label",key === "speed" ? "速度统计范围" : "用量统计范围");
    part.scopeButtons = Object.entries(remixScopes[key]).map(([value,label]) => {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset[key === "speed" ? "speedScope" : "tokenScope"] = value;
      button.setAttribute("role","radio");
      button.textContent = label;
      scope.append(button);
      return button;
    });
    scope.style.setProperty("--scopes",part.scopeButtons.length);
    sheet.insertBefore(scope,sheet.children[2]);
    const trend = part.trend = document.createElement("div");
    trend.id = `${popover.id}-trend`;
    trend.className = "remix-sheet remix-trend";
    trend.hidden = true;
    trend.setAttribute("role","group");
    trend.setAttribute("aria-label",key === "speed" ? "速度趋势" : "用量与缓存命中趋势");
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

  function remixUpdateView(part,scope) {
    if (part.activeScope === scope) return;
    part.activeScope = scope;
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
    let unknown = rows.filter(r => r.unknownCache).length;
    const points = [];
    for (const r of [...rows,...tail.reverse()].slice(0,30)) {
      const data = scope === "request" ? r : {total,input,cached,missingHistory,unknownCache:unknown};
      points.push({at:r.at,values:[data.total,remixHitRate(data)],single:remixHitRate(r)});
      total -= r.total;
      input -= r.input;
      cached -= r.cached;
      if (r.unknownCache) unknown--;
    }
    return points.reverse();
  }

  const remixTime = new Intl.DateTimeFormat("zh-CN",{hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"});

  function remixDrawTrend(part,snapshot,ledger) {
    const {key,activeScope:scope,trend} = part;
    const speed = key === "speed";
    const points = speed ? remixSpeedSeries(ledger,snapshot,scope) : remixUsageSeries(ledger,snapshot,scope);
    const cumulative = !speed && scope !== "request";
    const captions = speed ? [scope === "turn" && snapshot?.decodeSpeed == null ? "输出吞吐" : "输出速度"]
      : cumulative ? ["累计 Token 用量","累计缓存命中"] : ["Token 用量","缓存命中"];
    const unit = scope === "live" && points.some(p=>p.sample) ? "个采样点" : "次请求";
    const signature = [scope,unit,captions[0],...points.map(p=>`${p.at}:${p.values}:${p.single}`)].join("|");
    if (part.chartKey === signature) {
      part.highlight?.(part.hover);
      return;
    }
    part.chartKey = signature;
    part.highlight = null;
    const n = points.length;
    if (!n) {
      trend.innerHTML = '<div class="remix-empty">暂无趋势数据</div>';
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
            <path class="line" fill="none" stroke="var(--ink)" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
            <path class="guide" stroke="var(--ink)" stroke-opacity=".45" stroke-dasharray="3 2"/>
            <circle r="3" fill="var(--ink)" stroke="var(--color-token-bg-primary,Canvas)" stroke-width="1.5"/>
          </svg>`).join("")}</div>`;
      const plot = trend.querySelector(".remix-plot");
      plot.onpointermove = event => {
        const box = plot.getBoundingClientRect();
        part.highlight((event.clientX-box.left)/box.width);
      };
      plot.onpointerleave = plot.onblur = () => part.highlight?.(null);
    }
    const last = n-1;
    const x = j => last ? 4 + 260 * j / last : 134;
    trend.querySelector(".remix-head span").textContent = `${remixScopes[key][scope]} · ${n === 30 ? "最近 " : ""}${n} ${unit}`;
    const time = trend.querySelector("time");
    const series = [...trend.querySelectorAll("svg")].map((svg,i) => {
      const label = svg.previousElementSibling;
      const data = points.map(p => p.values[i]);
      const known = data.filter(Number.isFinite);
      const low = known.length ? Math.min(...known) : 0;
      const high = known.length ? Math.max(...known) : 0;
      const span = Math.max(high-low,1);
      const y = v => 30 + ((high+low)/2-v)*48/span;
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
        label.firstElementChild.textContent = detail && points[j].single != null
          ? `单次 ${remixHitLabel(points[j].single,2)} · 累计缓存命中` : captions[i];
        label.lastElementChild.textContent = !knownValue ? "--" : speed ? `${Number(v.toFixed(1))} tok/s`
          : i ? remixHitLabel(v,detail ? 3 : 1) : `${codexPlusUsageFormatNumber(v)} tok`;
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
      time.textContent = Number.isFinite(at) ? remixTime.format(at) : "";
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
      if (!r || !["generating","done"].includes(r.phase)) return [];
      const points = state.samples.filter(p => p.rate != null && p.id === r.id && p.at < r.at)
        .map(p => ({at:p.at,values:[p.rate],sample:true}));
      if (!points.length && r.phase === "done") {
        // 重载后没有流式采样，只回显真实请求均速，不插值补造实时曲线。
        for (const c of ledger?.recent || []) {
          if (!c.timing || c.timing.id === r.id || c.timing.end >= r.at) continue;
          const {first,ms,end} = c.timing;
          if (Number.isFinite(first) && first >= 0 && codexPlusUsageTimingSampleIsPlausible(c.output,ms-first)) {
            points.push({at:end,values:[c.output*1000/(ms-first)]});
          }
        }
      }
      if (r.decodeSpeed != null) points.push({at:r.at,values:[r.decodeSpeed],sample:r.phase === "generating"});
      return points.slice(-30);
    }
    const valid = !snapshot?.currentTurn || state.turnClock?.id === ledger?.latestTurn;
    const points = valid ? ledger?.rateHistory?.slice() || [] : [];
    const current = snapshot?.decodeSpeed ?? snapshot?.outputThroughput;
    if (current != null && (snapshot.provisional || !points.length)) {
      points.push({at:snapshot.streaming ? state.liveRequest.sampledAt : snapshot.recentRequest?.at ?? ledger?.latestAt,values:[current]});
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
    .remix-usage .remix-plot{position:relative;cursor:crosshair;outline-offset:3px;border-radius:3px}
    .remix-usage .remix-plot:focus-visible{outline:1px solid color-mix(in srgb,var(--ink) 55%,transparent)}
    .remix-usage .remix-plot svg{overflow:visible;display:block;width:100%;height:54px;margin:3px 0 2px}
    .remix-usage [data-usage=speed] .remix-plot svg{height:86px}
    .remix-usage .remix-empty{text-align:center;padding:18px 0;opacity:.65}
    @media(max-height:520px){
      .remix-usage .remix-plot svg{height:35px}
    }
  `;
