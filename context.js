// 2026-12-12：复用会话上下文调节的编辑器，底栏由二创版直接渲染。
function installRemixContext(ctx) {
  const api = ctx.get('sessionContext');
  if (!api) return;
  const windowKey = ({threadId, model}) => `window:${JSON.stringify([threadId, model])}`;
  let lastKey;
  const zh = () => (ctx.locale.current || document.documentElement.lang || 'en').startsWith('zh');
  const t = (cn, en) => zh() ? cn : en;
  const format = (value) => new Intl.NumberFormat(zh() ? 'zh-CN' : 'en-US').format(value);
  const compact = (value) => {
    if (value < 1000) return String(value);
    const fraction = String(value % 1000).padStart(3, '0').replace(/0+$/, '');
    return `${Math.trunc(value / 1000)}${fraction ? `.${fraction}` : ''}K`;
  };
  const parseWindow = (text) => {
    const match = /^(\d+)(?:\.(\d+))?\s*([km])?$/i.exec(text.trim());
    if (!match) return null;
    const places = match[3]?.toLowerCase() === 'm' ? 6 : match[3] ? 3 : 0;
    const fraction = (match[2] ?? '').replace(/0+$/, '');
    if (fraction.length > places) return null;
    const value = Number(match[1]) * 10 ** places + Number(fraction.padEnd(places, '0'));
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  };
  const nativeAction = '[data-remix-context-target="native"]';
  const compactAction = '[data-remix-context-target="compact"]';
  const targets = `${nativeAction},${compactAction}`;
  const detailsTrigger = '#codex-plus-usage-remix button[data-usage="context"]';
  const native = `[data-codex-composer-root] span:is([role="img"],${nativeAction}):is([aria-label^="上下文用量"],[aria-label^="Context usage"],[aria-label^="Context window"],[aria-label^="Context used"])`;
  const modelTrigger = '[data-composer-navigation-target="reasoning"]';
  let panel = null;
  let anchor = null;
  let updatePanel = null;
  let observedModelTrigger = null;
  const make = (tag, name = '', text) => {
    const node = document.createElement(tag);
    node.dataset.codexPlusExt = 'usage-statusline-remix';
    node.className = name;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const close = () => {
    if (!panel) return;
    panel.remove(); panel = null; updatePanel = null;
    if (anchor?.isConnected) anchor.focus({ preventScroll: true });
    anchor = null;
  };
  const open = (button) => {
    let selected = api.read();
    if (!selected || (button.matches(detailsTrigger) && selected.threadId !== codexPlusUsageState.threadId)) return;
    close(); anchor = button;
    const dialog = panel = make('dialog', 'remix-context-panel');
    dialog.id = 'remix-context-panel'; dialog.setAttribute('aria-labelledby', 'remix-context-heading');
    const form = make('form', 'remix-context-form');
    const header = make('div', 'remix-context-head');
    const heading = make('h2', '', t('上下文窗口', 'Context window')); heading.id = 'remix-context-heading';
    const reset = make('button', 'remix-context-reset'); reset.type = 'button';
    reset.title = t('恢复默认', 'Reset to default'); reset.setAttribute('aria-label', reset.title);
    reset.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 1 2.6 6.4M3 6v6h6"/></svg>';
    header.append(heading, reset);
    const input = make('input', 'remix-context-input min-w-0 border text-default outline-none placeholder:text-tertiary aria-invalid:border-text-danger aria-invalid:ring-2 aria-invalid:ring-text-danger/20 disabled:cursor-not-allowed disabled:text-secondary w-full h-9 rounded-md bg-primary-soft px-2.5 text-sm focus:border-ring disabled:bg-text/5 border-primary-outline');
    input.id = 'remix-context-window'; input.type = 'text'; input.spellcheck = false; input.autocomplete = 'off';
    input.setAttribute('aria-label', t('上下文窗口大小（tokens）', 'Context window size (tokens)'));
    input.setAttribute('aria-describedby', 'remix-context-default remix-context-error');
    const defaults = make('div', 'remix-context-default'); defaults.id = 'remix-context-default';
    const defaultValue = make('span');
    const scope = make('span', '', t('仅对本会话中的此模型生效', 'This chat and model only'));
    scope.id = 'remix-context-scope';
    defaults.append(defaultValue, ' · ', scope);
    const error = make('div', 'remix-context-error'); error.setAttribute('role', 'alert'); error.hidden = true;
    error.id = 'remix-context-error';
    const footer = make('div', 'remix-context-footer');
    const buttonStyle = 'no-drag cursor-interaction disabled:cursor-default focus:outline-hidden disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring whitespace-nowrap border rounded-button-action border-default px-4 py-1.5 text-base leading-[18px]';
    const dismiss = make('button', `${buttonStyle} bg-primary-soft-alpha hover:bg-primary-ghost-hover`, t('关闭', 'Close')); dismiss.type = 'button'; dismiss.onclick = close;
    const save = make('button', `${buttonStyle} bg-primary-solid not-disabled:hover:bg-text/80 text-primary-solid`); save.type = 'submit'; footer.append(dismiss, save);
    let verified = false;
    let draft = 'initial';
    const sync = (busy) => {
      input.disabled = !selected.threadId || busy;
      save.disabled = input.disabled || !verified;
      save.textContent = busy ? t('应用中…', 'Applying…') : t('应用', 'Apply');
      reset.disabled = save.disabled;
    };
    const showError = (reason) => {
      error.textContent = String(reason?.message || reason);
      error.hidden = false;
    };
    const updateSelection = (latest) => {
      if (!latest || latest.threadId !== selected.threadId || latest.model !== selected.model) { close(); return; }
      selected = latest;
      if (draft !== 'custom') {
        const value = compact(draft === 'default' ? latest.defaultWindow : latest.config.model_context_window);
        if (input.value !== value) {
          input.value = value;
          if (document.activeElement === input) input.select();
        }
      }
      const defaultWindow = compact(latest.defaultWindow);
      if (input.placeholder !== defaultWindow) input.placeholder = defaultWindow;
      const text = t(`默认 ${defaultWindow}`, `Default ${defaultWindow}`);
      if (defaultValue.textContent !== text) {
        defaultValue.textContent = text;
        defaultValue.title = `${format(latest.defaultWindow)} tokens`;
      }
    };
    const apply = async (value) => {
      sync(true); error.hidden = true;
      try {
        const key = windowKey(selected);
        const result = await api.set(selected.threadId, selected.model, value);
        if (value === null) ctx.storage.remove(key);
        else ctx.storage.set(key, value);
        if (result?.status === 'deferred') ctx.toast(t('已保存，下次发送前应用。', 'Saved. Applies before the next message.'));
        if (panel === dialog) close();
      }
      catch (reason) { if (panel === dialog) { showError(reason); sync(false); } }
    };
    input.oninput = () => {
      draft = 'custom';
      input.removeAttribute('aria-invalid');
      if (verified) error.hidden = true;
    };
    reset.onclick = () => {
      draft = 'default';
      updateSelection(selected);
      input.removeAttribute('aria-invalid');
      error.hidden = true;
      input.focus();
      input.select();
    };
    form.onsubmit = (event) => {
      event.preventDefault();
      if (save.disabled) return;
      const value = parseWindow(input.value);
      if (value !== null) { void apply(draft === 'default' || value === selected.defaultWindow ? null : value); return; }
      input.setAttribute('aria-invalid', 'true');
      showError(t('请输入正整数 token 数，或使用 K、M，例如 400K 或 1.2M。', 'Enter a positive token count, or use K or M (for example, 400K or 1.2M).'));
      input.focus();
    };
    updateSelection(selected);
    sync(false);
    form.append(header, make('div', 'remix-context-model', selected.label), input, defaults, error, footer);
    dialog.append(form); document.body.append(dialog); dialog.showModal();
    if (input.disabled) dismiss.focus(); else { input.focus(); input.select(); }
    dialog.addEventListener('cancel', (event) => { event.preventDefault(); close(); });
    dialog.addEventListener('click', (event) => { if (event.target === dialog) close(); });
    void api.refresh().then((latest) => {
      if (panel !== dialog) return;
      updateSelection(latest);
      if (panel !== dialog) return;
      verified = true;
      updatePanel = updateSelection;
      if (!selected.threadId) defaults.append(t(' · 首条消息发出后可修改', ' · Editable after the first message'));
      sync(false);
    }).catch((reason) => {
      if (panel !== dialog) return;
      defaultValue.textContent = t('未能读取默认窗口', 'Default window unavailable');
      showError(reason);
    });
  };
  // 保留 React 的原生节点和提示。判定视图仅在同一位置展示独立触发器。
  let compactRing;
  const syncRing = () => {
    const state = codexPlusUsageState;
    const part = state.parts?.context;
    const root = part?.item.closest('[data-codex-composer-root]');
    const source = root?.querySelector(nativeAction);
    const marker = root?.querySelector('[data-above-composer-conversation-id]')?.dataset.aboveComposerConversationId;
    if (!source || !state.threadId || state.contextScope !== 'compact' ||
        (marker && marker !== state.threadId) || api.read()?.threadId !== state.threadId) {
      compactRing?.remove();
      return;
    }
    if (!compactRing) {
      compactRing = make('button',source.className);
      compactRing.type = 'button';
      compactRing.dataset.remixContextTarget = 'compact';
      compactRing.setAttribute('aria-haspopup','dialog');
      const icon = part.titleIcon.cloneNode(true);
      icon.style.cssText = 'width:12px;height:12px';
      compactRing.append(icon);
    }
    if (source.nextElementSibling !== compactRing) source.after(compactRing);
    const arc = compactRing.firstElementChild.lastElementChild;
    const dash = state.parts.ring.getAttribute('stroke-dasharray');
    if (dash && arc.getAttribute('stroke-dasharray') !== dash) arc.setAttribute('stroke-dasharray',dash);
    const hint = `${part.titleLabel.textContent} · ${part.titleValue.textContent}\n${part.item.title}`;
    if (compactRing.title !== hint) {
      compactRing.title = hint;
      compactRing.setAttribute('aria-label',part.item.getAttribute('aria-label'));
    }
  };
  codexPlusUsageHost.syncRing = syncRing;
  const restoreNative = (ring) => {
    ring.removeAttribute('data-remix-context-target');
    ring.setAttribute('role', 'img');
    ring.removeAttribute('tabindex');
    ring.removeAttribute('aria-haspopup');
  };
  codexPlusUsageHost.edit = open;
  codexPlusUsageHost.selection = () => api.read();
  const paint = () => {
    const composer = [...document.querySelectorAll('[data-codex-composer-root]')]
      .find((node) => node.getBoundingClientRect().width > 0);
    const trigger = [...(composer?.querySelectorAll(modelTrigger) ?? [])]
      .find((node) => node.getBoundingClientRect().width > 0);
    if (trigger !== observedModelTrigger) {
      modelObserver.disconnect();
      observedModelTrigger = trigger;
      // React can update the committed model by changing only the existing text node.
      if (trigger) modelObserver.observe(trigger, { subtree: true, childList: true, characterData: true });
    }
    let current = api.read();
    // 仅在进入会话或切换模型时恢复。set 会同步触发 changed，先标记避免递归。
    if (current?.threadId && current.model) {
      const key = windowKey(current);
      if (key !== lastKey) {
        lastKey = key;
        const saved = ctx.storage.get(key);
        if (current.override != null) {
          if (saved !== current.override) ctx.storage.set(key, current.override);
        } else if (Number.isSafeInteger(saved) && saved > 0) {
          void api.set(current.threadId, current.model, saved).catch(reason => ctx.fail(reason));
          current = api.read();
        }
      }
    }
    const standalone = document.getElementById('codex-plus-ext-session-context-window-style');
    for (const ring of document.querySelectorAll(nativeAction)) {
      if (!current || standalone || !ring.matches(native)) restoreNative(ring);
    }
    if (current && !standalone) for (const ring of document.querySelectorAll(native)) {
      if (!ring.getClientRects().length) continue;
      // Keep Codex's own trigger, SVG and tooltip handlers on the same node.
      if (!ring.matches(nativeAction)) {
        ring.dataset.remixContextTarget = 'native';
        ring.tabIndex = 0;
        ring.setAttribute('aria-haspopup', 'dialog');
      }
      if (ring.getAttribute('role') !== 'button') ring.setAttribute('role', 'button');
    }
    codexPlusUsageRender(codexPlusUsageSnapshot(codexPlusUsageState.cache.get(codexPlusUsageState.threadId)));
    syncRing();
    if (panel) {
      if (!current || !anchor.isConnected || !anchor.matches(`${targets},${detailsTrigger}`)) close();
      else updatePanel?.(current);
    }
  };
  const modelObserver = new MutationObserver(paint);
  ctx.effect(() => {
    const style = make('style'); style.id = 'codex-plus-ext-usage-statusline-remix-style';
    style.textContent = `
      ${targets}{cursor:pointer;border-radius:4px;min-inline-size:20px;min-block-size:20px}
      ${nativeAction}:has(+ ${compactAction}){display:none!important}
      ${compactAction}{display:inline-flex;align-items:center;justify-content:center;border:0;padding:0;background:none;vertical-align:middle}
      ${compactAction}:hover{background:var(--color-token-bg-tertiary,rgba(127,127,127,.14))}
      ${nativeAction}:hover,.remix-context-reset:hover,.remix-context-cancel:hover{background:var(--color-token-bg-tertiary,var(--codex-plus-bg-hover,rgba(127,127,127,.14)))}
      #remix-context-panel{position:fixed;inset:0;margin:auto;box-sizing:border-box;width:min(420px,92vw);height:fit-content;max-height:calc(100vh - 24px);padding:0;border:0;border-radius:var(--radius-3xl,25px);color:var(--color-text,var(--color-token-text-primary));background:color-mix(in oklab,var(--color-surface-elevated-secondary,var(--codex-plus-bg-elevated)) 90%,transparent);box-shadow:0 0 0 .5px var(--color-border,var(--codex-plus-border)),var(--shadow-lg,0 4px 8px -2px #0002);backdrop-filter:blur(24px);font:inherit;overflow:auto}
      .remix-context-panel::backdrop{background:rgba(0,0,0,.20)}
      .remix-context-form{display:grid;gap:8px;padding:20px;font-size:13px}
      .remix-context-head,.remix-context-footer{display:flex;align-items:center;gap:12px;min-width:0}
      .remix-context-head{justify-content:space-between}.remix-context-head h2{margin:0;font-size:20px;line-height:28px;font-weight:600}
      .remix-context-model,.remix-context-default{color:var(--color-text-secondary,var(--codex-plus-muted));margin:0;overflow-wrap:anywhere}
      .remix-context-default{font-size:12px}.remix-context-model{margin-top:4px}
      .remix-context-input{font-variant-numeric:tabular-nums}
      .remix-context-footer{justify-content:flex-end;margin-top:4px;flex-wrap:wrap}
      .remix-context-reset{width:24px;height:24px;display:grid;place-items:center;padding:0;border:0;border-radius:4px;background:none;color:inherit;cursor:pointer}.remix-context-reset svg{width:16px;height:16px}
      ${nativeAction}:focus-visible,.remix-context-reset:focus-visible{outline:2px solid var(--color-ring,currentColor);outline-offset:1px}
      .remix-context-reset:disabled{opacity:.4;cursor:default}.remix-context-error{color:var(--color-text-danger,#d63939);overflow-wrap:anywhere}
    `;
    document.head.append(style);
    return () => {
      modelObserver.disconnect();
      close();
      compactRing?.remove();
      delete codexPlusUsageHost.syncRing;
      document.querySelectorAll(nativeAction).forEach(restoreNative);
      style.remove();
    };
  });
  ctx.listen(document, 'click', (event) => {
    const button = event.target.closest?.(targets);
    if (button) { event.preventDefault(); open(button); }
  }, true);
  ctx.listen(window, 'keydown', (event) => {
    if (!panel?.contains(event.target)) {
      if ((event.key === 'Enter' || event.key === ' ') && event.target.matches?.(targets)) {
        event.preventDefault();
        if (event.key === 'Enter' && !event.repeat) open(event.target);
      }
      return;
    }
    event.stopPropagation();
    if (event.key === 'Escape') { event.preventDefault(); close(); }
  }, true);
  ctx.listen(window, 'keyup', (event) => {
    if (event.key === ' ' && event.target.matches?.(targets)) {
      event.preventDefault();
      open(event.target);
    }
  }, true);
  ctx.listen(window, 'focus', () => { void api.refresh().then(paint).catch((reason) => ctx.fail(reason)); });
  ctx.on('sessionContext/changed', paint);
  ctx.onScan(paint, { phase: 'light' });
  paint();
}
