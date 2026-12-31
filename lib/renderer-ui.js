export function createFocusGroupRenderer(doc, win, opts = {}) {
  const version = String(opts.version || '2.3.0');
  const bindingName = String(opts.bindingName || '__ptmodFocusGroupHost');
  const noteHoverDelayMs = Number.isFinite(Number(opts.noteHoverDelayMs))
    ? Math.max(0, Number(opts.noteHoverDelayMs))
    : 1000;
  const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}$/;
  const STYLE_ID = 'ptmod-focus-group-style';
  const SIDEBAR_ROOT_ATTR = 'data-ptmod-focus-group-root';
  const MENU_ITEM_ATTR = 'data-ptmod-focus-group-menuitem';
  const CONVERSATION_MENU_TEXT_RE = /(?:^|\s)(?:Rename|Pin|Unpin|Archive|Delete|Restore|Mark Read|Mark Unread|Copy Conversation ID|重命名|置顶|取消置顶|归档|删除|恢复|标为已读|标为未读|复制会话 ID)(?:\s|$)/i;
  const PIN_ITEM_TEXT_RE = /^(?:Pin|Unpin|置顶|取消置顶|置頂|取消置頂)$/i;

  const positiveMs = (value, fallback = 0) => {
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? Math.floor(num) : fallback;
  };

  const sortItems = list => [...(Array.isArray(list) ? list : [])].sort((a, b) => {
    const pinDiff = Number(Boolean(b?.pinned)) - Number(Boolean(a?.pinned));
    if (pinDiff !== 0) return pinDiff;
    const aTime = Number(a?.createdAt) || Number(a?.updatedAt) || 0;
    const bTime = Number(b?.createdAt) || Number(b?.updatedAt) || 0;
    const createdDiff = bTime - aTime;
    if (createdDiff !== 0) return createdDiff;
    const pinAtDiff = (Number(b?.pinnedAt) || 0) - (Number(a?.pinnedAt) || 0);
    if (pinAtDiff !== 0) return pinAtDiff;
    return String(a?.id || '').localeCompare(String(b?.id || ''));
  });

  const sanitizePriority = raw => {
    const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    return val === 'high' || val === 'medium' ? val : '';
  };

  const sanitizeCategory = raw => {
    const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    return val === 'personal' || val === 'learning' ? val : '';
  };

  const normalizeRecord = (raw, { defaultDone = false, defaultPinned = false } = {}) => {
    if (!raw || typeof raw !== 'object') return null;
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!id || id === '__preview__' || !SAFE_ID_RE.test(id)) return null;
    const done = typeof raw.done === 'boolean' ? raw.done : Boolean(defaultDone);
    const pinned = typeof raw.pinned === 'boolean' ? raw.pinned : Boolean(defaultPinned);
    return {
      id,
      title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : id,
      projectName: typeof raw.projectName === 'string' ? raw.projectName.trim() : '',
      note: typeof raw.note === 'string' ? raw.note.replace(/\r\n?/g, '\n').trim() : '',
      href: typeof raw.href === 'string' && raw.href.startsWith('/c/') ? raw.href : `/c/${encodeURIComponent(id)}`,
      done,
      pinned,
      waitingOther: Boolean(raw.waitingOther),
      priority: sanitizePriority(raw.priority),
      category: sanitizeCategory(raw.category),
      pinnedAt: pinned ? positiveMs(raw.pinnedAt, positiveMs(raw.addedAt, 0)) : 0,
      updatedAt: positiveMs(raw.updatedAt, positiveMs(raw.addedAt, 0)),
      createdAt: positiveMs(raw.createdAt, positiveMs(raw.addedAt, 0))
    };
  };

  const normalizeState = raw => {
    const records = {};
    if (raw?.records && typeof raw.records === 'object' && !Array.isArray(raw.records)) {
      for (const [key, entry] of Object.entries(raw.records)) {
        const rec = normalizeRecord({ ...entry, id: entry?.id || key });
        if (rec) records[rec.id] = rec;
      }
    } else if (Array.isArray(raw?.items)) {
      for (const entry of raw.items) {
        const rec = normalizeRecord(entry, { defaultDone: false, defaultPinned: Boolean(entry?.pinned) });
        if (rec) records[rec.id] = rec;
      }
    }
    const rawTitle = typeof raw?.groupTitle === 'string' && raw.groupTitle.trim() ? raw.groupTitle.trim() : '事项跟进';
    return {
      schemaVersion: 2,
      collapsed: Boolean(raw?.collapsed),
      groupTitle: rawTitle === '重点关注' ? '事项跟进' : rawTitle,
      baselineInitialized: Boolean(raw?.baselineInitialized),
      baselineAt: positiveMs(raw?.baselineAt, 0),
      records
    };
  };

  let state = normalizeState(opts.initialState);
  let liveDirectoryPopulated = false;
  const liveDirectoryMap = new Map();
  let disposed = false;
  let seq = 0;
  let sidebarSection = null;
  let activeMenuCleanup = null;
  let activeDialogCleanup = null;
  let activeNotePopoverCleanup = null;
  let activeNoteAnchor = null;
  let noteShowTimer = null;
  let noteHideTimer = null;
  let pendingMenuConv = null;
  let menuObserver = null;
  let menuWatchTimer = null;
  let menuCheckScheduled = false;
  let healthTimer = null;
  let storeUnsub = null;
  let routerUnsub = null;
  let storeDebounceTimer = null;
  let storeDirtyWhileCooling = false;
  let storeCooling = false;
  let dirSyncTimer = null;
  let dirSyncPending = new Map();
  let baselineInFlight = false;
  let mountedAt = Date.now();
  let lastDomMetaAt = 0;
  let lastDirSyncAt = 0;
  let lastRenderedSig = '';
  let lastActiveId = '';
  let lastMetricsSig = '';
  let lastThemeSig = '';
  let metricsCaptured = false;
  let lastStatusSig = '';
  const pendingRpc = new Map();
  const timers = new Set();
  const abortController = typeof AbortController === 'function' ? new AbortController() : null;

  const scheduleTimer = (fn, ms) => {
    const id = setTimeout(() => {
      timers.delete(id);
      if (!disposed) fn();
    }, ms);
    timers.add(id);
    return id;
  };

  const stopMenuWatch = () => {
    if (menuObserver) {
      try { menuObserver.disconnect(); } catch {}
      menuObserver = null;
    }
    if (menuWatchTimer) {
      clearTimeout(menuWatchTimer);
      timers.delete(menuWatchTimer);
      menuWatchTimer = null;
    }
    menuCheckScheduled = false;
  };

  const cancelNoteTimers = () => {
    if (noteShowTimer) {
      clearTimeout(noteShowTimer);
      timers.delete(noteShowTimer);
      noteShowTimer = null;
    }
    if (noteHideTimer) {
      clearTimeout(noteHideTimer);
      timers.delete(noteHideTimer);
      noteHideTimer = null;
    }
  };

  const clearAllTimers = () => {
    stopMenuWatch();
    cancelNoteTimers();
    if (storeDebounceTimer) {
      clearTimeout(storeDebounceTimer);
      timers.delete(storeDebounceTimer);
      storeDebounceTimer = null;
    }
    storeDirtyWhileCooling = false;
    storeCooling = false;
    if (dirSyncTimer) {
      clearTimeout(dirSyncTimer);
      timers.delete(dirSyncTimer);
      dirSyncTimer = null;
    }
    dirSyncPending.clear();
    if (healthTimer) {
      clearInterval(healthTimer);
      healthTimer = null;
    }
    for (const id of timers) clearTimeout(id);
    timers.clear();
  };

  const getVisibleItems = () => {
    const list = [];
    for (const rec of Object.values(state.records)) {
      if (!rec || rec.done) continue;
      if (liveDirectoryPopulated) {
        const live = liveDirectoryMap.get(rec.id);
        if (!live || live.archived) continue;
      }
      list.push(rec);
    }
    return sortItems(list);
  };

  const getRecord = id => (typeof id === 'string' && state.records[id] ? state.records[id] : null);
  const isRecordDone = id => {
    const rec = getRecord(id);
    return rec ? Boolean(rec.done) : true;
  };
  const isRecordPinnedActive = id => {
    const rec = getRecord(id);
    return Boolean(rec && !rec.done && rec.pinned);
  };

  const callHost = (method, params = {}) => {
    if (typeof opts.onRpc === 'function') {
      return Promise.resolve().then(() => opts.onRpc(method, params));
    }
    const bridge = win?.[bindingName] || globalThis?.[bindingName];
    if (typeof bridge !== 'function') {
      return Promise.resolve(null);
    }
    const id = `ptmod-fg-${++seq}`;
    return new Promise(resolve => {
      const timer = scheduleTimer(() => {
        pendingRpc.delete(id);
        resolve(null);
      }, 4000);
      pendingRpc.set(id, {
        resolve: value => {
          clearTimeout(timer);
          timers.delete(timer);
          resolve(value);
        }
      });
      try {
        bridge(JSON.stringify({ id, method, params }));
      } catch {
        clearTimeout(timer);
        timers.delete(timer);
        pendingRpc.delete(id);
        resolve(null);
      }
    });
  };

  const onHostReply = (id, reply) => {
    const entry = pendingRpc.get(id);
    if (!entry) return;
    pendingRpc.delete(id);
    entry.resolve(reply);
  };

  const createSvgIcon = (kind, size = 14, filled = false) => {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = typeof doc.createElementNS === 'function'
      ? doc.createElementNS(ns, 'svg')
      : doc.createElement('svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', filled ? 'currentColor' : 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', (kind === 'checklist' || kind === 'star') && !filled ? '1.75' : '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const makePath = d => {
      const p = typeof doc.createElementNS === 'function'
        ? doc.createElementNS(ns, 'path')
        : doc.createElement('path');
      p.setAttribute('d', d);
      return p;
    };
    if (kind === 'checklist') {
      svg.appendChild(makePath('M9 6h11M9 12h11M9 18h11M4 6l1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2'));
    } else if (kind === 'pin') {
      svg.appendChild(makePath('M15 4.5l-4 4L7 10l-1.5 1.5 7 7L14 17l1.5-4 4-4'));
      svg.appendChild(makePath('M9 15l-4.5 4.5'));
      svg.appendChild(makePath('M14.5 4l5.5 5.5'));
    } else if (kind === 'check') {
      svg.appendChild(makePath('M20 6L9 17l-5-5'));
    } else if (kind === 'star') {
      svg.appendChild(makePath('M12 2.5l2.9 5.88 6.49.94-4.7 4.58 1.11 6.46L12 17.3l-5.8 3.06 1.11-6.46-4.7-4.58 6.49-.94L12 2.5z'));
    } else if (kind === 'chevron') {
      svg.appendChild(makePath('M9 6l6 6-6 6'));
    } else if (kind === 'close') {
      svg.appendChild(makePath('M18 6L6 18M6 6l12 12'));
    } else if (kind === 'open') {
      svg.appendChild(makePath('M14 5h5v5M10 14L19 5M19 14v5H5V5h5'));
    } else if (kind === 'copy') {
      svg.appendChild(makePath('M9 9h10v10H9zM5 15H4V4h11v1'));
    } else if (kind === 'folder') {
      svg.appendChild(makePath('M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z'));
    } else if (kind === 'edit') {
      svg.appendChild(makePath('M12 20h9M16.5 3.5a2.12 2.12 0 013 3L7 19l-4 1 1-4L16.5 3.5z'));
    } else if (kind === 'clock') {
      const c = typeof doc.createElementNS === 'function'
        ? doc.createElementNS(ns, 'circle')
        : doc.createElement('circle');
      c.setAttribute('cx', '12');
      c.setAttribute('cy', '12');
      c.setAttribute('r', '9');
      svg.appendChild(c);
      svg.appendChild(makePath('M12 7v5l3 2'));
    } else if (kind === 'user') {
      const c = typeof doc.createElementNS === 'function'
        ? doc.createElementNS(ns, 'circle')
        : doc.createElement('circle');
      c.setAttribute('cx', '12');
      c.setAttribute('cy', '8');
      c.setAttribute('r', '4');
      svg.appendChild(c);
      svg.appendChild(makePath('M4 20a8 8 0 0 1 16 0'));
    } else if (kind === 'book') {
      svg.appendChild(makePath('M2 4h6a4 4 0 0 1 4 4v12a3 3 0 0 0-3-3H2zM22 4h-6a4 4 0 0 0-4 4v12a3 3 0 0 1 3-3h7z'));
    } else if (kind === 'unread') {
      svg.appendChild(makePath('M12.7 3H5a2 2 0 0 0-2 2v14l3.5-3H19a2 2 0 0 0 2-2v-2.7'));
      const dot = typeof doc.createElementNS === 'function'
        ? doc.createElementNS(ns, 'circle')
        : doc.createElement('circle');
      dot.setAttribute('cx', '18');
      dot.setAttribute('cy', '6');
      dot.setAttribute('r', '3');
      dot.setAttribute('fill', 'currentColor');
      svg.appendChild(dot);
    } else if (kind === 'read') {
      svg.appendChild(makePath('M21 14a2 2 0 0 1-2 2H6.5L3 19V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z'));
      svg.appendChild(makePath('M8.5 9.5l2.2 2.2L15.5 7'));
    }
    return svg;
  };

  const buildCss = () => `
    @keyframes ptmod-fg-dot-pulse {
      0%, 24.99% { opacity: 0.95; }
      25%, 100% { opacity: 0.28; }
    }
    .ptmod-focus-group {
      display: flex;
      flex-direction: column;
      gap: 2px;
      width: 100%;
      min-width: 0;
      margin: 4px 0 2px;
      padding: 2px 0;
      color: var(--foreground, inherit);
      font-family: inherit;
      box-sizing: border-box;
    }
    .ptmod-focus-group-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 4px;
      padding: 0;
      min-height: 24px;
    }
    .ptmod-focus-group-toggle {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex: 1;
      width: 100%;
      padding: 3px var(--ptmod-fg-head-pad-x, 8px);
      border: 0;
      border-radius: 8px;
      background: transparent;
      color: var(--ptmod-fg-head-color, var(--muted-foreground));
      font: inherit;
      font-family: var(--ptmod-fg-head-font, inherit);
      font-size: var(--ptmod-fg-head-size, 12px);
      font-weight: var(--ptmod-fg-head-weight, var(--agy-fw-normal, 400));
      line-height: var(--ptmod-fg-head-lh, 16px);
      letter-spacing: var(--ptmod-fg-head-ls, 0);
      text-align: left;
      cursor: pointer;
      transition: color 140ms ease, background-color 140ms ease;
    }
    .ptmod-focus-group-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: none;
      color: currentColor;
      opacity: 0.82;
    }
    .ptmod-focus-group-toggle:hover .ptmod-focus-group-icon {
      opacity: 1;
    }
    .ptmod-focus-group-toggle:hover {
      color: var(--foreground, inherit);
      background: color-mix(in srgb, var(--sidebar-muted, var(--secondary, rgba(128,128,128,0.14))) 55%, transparent);
    }
    .ptmod-focus-group-toggle:focus-visible {
      outline: 2px solid var(--primary, #4285f4);
      outline-offset: -2px;
    }
    .ptmod-focus-group-label {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-family: inherit;
      font-size: inherit;
      font-weight: inherit;
      line-height: inherit;
      letter-spacing: inherit;
      color: inherit;
    }
    .ptmod-focus-group-chev {
      display: inline-flex;
      flex: none;
      opacity: 0.72;
      transition: transform 150ms ease, opacity 140ms ease;
    }
    .ptmod-focus-group-toggle:hover .ptmod-focus-group-chev {
      opacity: 1;
    }
    .ptmod-focus-group-toggle[aria-expanded="true"] .ptmod-focus-group-chev {
      transform: rotate(90deg);
    }
    .ptmod-focus-group-stats {
      margin-inline-start: auto;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      flex: none;
    }
    .ptmod-focus-group-stat-pill {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      height: 16px;
      padding: 0 5px;
      border-radius: 9999px;
      font-size: 10.5px;
      line-height: 1;
      font-variant-numeric: tabular-nums;
      font-weight: var(--agy-fw-medium, 500);
      flex: none;
    }
    .ptmod-focus-group-stat-pill[data-tone="high"] {
      color: #DC2626;
      background: rgba(220, 38, 38, 0.12);
    }
    .dark .ptmod-focus-group-stat-pill[data-tone="high"] {
      color: #F87171;
      background: rgba(248, 113, 113, 0.16);
    }
    .ptmod-focus-group-stat-pill[data-tone="waiting"] {
      color: #D97706;
      background: rgba(217, 119, 6, 0.13);
    }
    .dark .ptmod-focus-group-stat-pill[data-tone="waiting"] {
      color: #FBBF24;
      background: rgba(251, 191, 36, 0.16);
    }
    .ptmod-focus-group-stat-dot {
      width: 5px;
      height: 5px;
      border-radius: 9999px;
      background: currentColor;
      flex: none;
    }
    .ptmod-focus-group-count {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 0 2px;
      color: var(--muted-foreground, #888);
      opacity: 0.78;
      font-size: 11px;
      line-height: 1;
      font-variant-numeric: tabular-nums;
      font-weight: var(--agy-fw-normal, 400);
      flex: none;
    }
    .ptmod-focus-group-list {
      display: flex;
      flex-direction: column;
      gap: 1px;
      max-height: none;
      overflow-y: visible;
      overflow-x: hidden;
      padding: 1px 0 2px;
      padding-inline-start: 4px;
      box-sizing: border-box;
    }
    .ptmod-focus-group-empty {
      padding: 4px var(--ptmod-fg-head-pad-x, 8px) 6px;
      font-size: 12px;
      line-height: 1.4;
      color: var(--muted-foreground, #888);
      opacity: 0.8;
    }
    .ptmod-focus-group-row {
      position: relative;
      display: flex;
      align-items: center;
      gap: 4px;
      min-width: 0;
    }
    .ptmod-focus-group-item {
      display: flex;
      flex-direction: column;
      gap: 1px;
      flex: 1;
      min-width: 0;
      padding: 4px 8px;
      border-radius: 8px;
      color: var(--ptmod-fg-title-color, var(--secondary-foreground, var(--foreground, inherit)));
      font-family: var(--ptmod-fg-title-font, inherit);
      font-size: var(--ptmod-fg-title-size, 13px);
      font-weight: var(--ptmod-fg-title-weight, var(--agy-fw-normal, 400));
      line-height: var(--ptmod-fg-title-lh, 18px);
      text-decoration: none;
      background: transparent;
      cursor: pointer;
      box-sizing: border-box;
      transition: background-color 70ms ease, color 70ms ease;
    }
    .ptmod-focus-group-item[data-pinned="true"] {
      background: color-mix(in srgb, var(--primary, #4285f4) 7%, transparent);
    }
    .dark .ptmod-focus-group-item[data-pinned="true"] {
      background: color-mix(in srgb, var(--primary, #4285f4) 10%, transparent);
    }
    .ptmod-focus-group-item[data-pinned="true"]:hover,
    .ptmod-focus-group-row:hover .ptmod-focus-group-item[data-pinned="true"] {
      background: color-mix(in srgb, var(--primary, #4285f4) 13%, var(--sidebar-muted, var(--secondary, rgba(128,128,128,0.14))));
    }
    .dark .ptmod-focus-group-item[data-pinned="true"]:hover,
    .dark .ptmod-focus-group-row:hover .ptmod-focus-group-item[data-pinned="true"] {
      background: color-mix(in srgb, var(--primary, #4285f4) 16%, var(--sidebar-muted, var(--secondary, rgba(128,128,128,0.18))));
    }
    .ptmod-focus-group-pin-divider {
      height: 1px;
      margin: 4px 6px 4px 39px;
      background: color-mix(in srgb, var(--border, rgba(128,128,128,0.26)) 70%, transparent);
    }
    .ptmod-focus-group-item:hover,
    .ptmod-focus-group-row:hover .ptmod-focus-group-item {
      color: var(--foreground, inherit);
      background: var(--sidebar-muted, var(--secondary, rgba(128,128,128,0.14)));
    }
    .ptmod-focus-group-item[aria-current="page"],
    .ptmod-focus-group-item[data-pinned="true"][aria-current="page"],
    .dark .ptmod-focus-group-item[aria-current="page"],
    .dark .ptmod-focus-group-item[data-pinned="true"][aria-current="page"],
    .ptmod-focus-group-row:hover .ptmod-focus-group-item[aria-current="page"],
    .ptmod-focus-group-row:hover .ptmod-focus-group-item[data-pinned="true"][aria-current="page"],
    .dark .ptmod-focus-group-row:hover .ptmod-focus-group-item[aria-current="page"],
    .dark .ptmod-focus-group-row:hover .ptmod-focus-group-item[data-pinned="true"][aria-current="page"] {
      color: var(--foreground, inherit);
      background: color-mix(in srgb, var(--primary, #4285f4) 17%, var(--sidebar-muted, var(--secondary, rgba(128,128,128,0.2))));
      box-shadow: inset 2px 0 0 var(--primary, #4285f4), inset -2px 0 0 var(--primary, #4285f4);
      transition: none;
    }
    .ptmod-focus-group-item:not([data-has-note="true"]):hover .ptmod-focus-group-title,
    .ptmod-focus-group-item:not([data-has-note="true"])[aria-current="page"] .ptmod-focus-group-title,
    .ptmod-focus-group-item:not([data-has-note="true"])[data-status="unread"]:not([aria-current="page"]) .ptmod-focus-group-title {
      color: var(--foreground, inherit);
    }
    .ptmod-focus-group-item[data-has-note="true"] .ptmod-focus-group-title {
      font-size: 11.5px;
      line-height: 15px;
      color: var(--muted-foreground, #888);
      opacity: 0.9;
    }
    .ptmod-focus-group-item[data-has-note="true"] .ptmod-focus-group-note {
      font-size: var(--ptmod-fg-title-size, 13px);
      line-height: var(--ptmod-fg-title-lh, 18px);
      color: var(--ptmod-fg-title-color, var(--secondary-foreground, var(--foreground, inherit)));
      opacity: 1;
    }
    .ptmod-focus-group-item[data-has-note="true"]:hover .ptmod-focus-group-note,
    .ptmod-focus-group-item[data-has-note="true"][aria-current="page"] .ptmod-focus-group-note,
    .ptmod-focus-group-item[data-has-note="true"][data-status="unread"]:not([aria-current="page"]) .ptmod-focus-group-note {
      color: var(--foreground, inherit);
    }
    .ptmod-focus-group-item[data-priority="high"]:not([data-has-note="true"]) .ptmod-focus-group-title,
    .ptmod-focus-group-item[data-priority="high"]:not([data-has-note="true"]):hover .ptmod-focus-group-title,
    .ptmod-focus-group-item[data-priority="high"]:not([data-has-note="true"])[aria-current="page"] .ptmod-focus-group-title,
    .ptmod-focus-group-item[data-priority="high"]:not([data-has-note="true"])[data-status="unread"]:not([aria-current="page"]) .ptmod-focus-group-title,
    .ptmod-focus-group-item[data-priority="high"][data-has-note="true"] .ptmod-focus-group-note,
    .ptmod-focus-group-item[data-priority="high"][data-has-note="true"]:hover .ptmod-focus-group-note,
    .ptmod-focus-group-item[data-priority="high"][data-has-note="true"][aria-current="page"] .ptmod-focus-group-note,
    .ptmod-focus-group-item[data-priority="high"][data-has-note="true"][data-status="unread"]:not([aria-current="page"]) .ptmod-focus-group-note {
      color: #DC2626;
    }
    .dark .ptmod-focus-group-item[data-priority="high"]:not([data-has-note="true"]) .ptmod-focus-group-title,
    .dark .ptmod-focus-group-item[data-priority="high"]:not([data-has-note="true"]):hover .ptmod-focus-group-title,
    .dark .ptmod-focus-group-item[data-priority="high"]:not([data-has-note="true"])[aria-current="page"] .ptmod-focus-group-title,
    .dark .ptmod-focus-group-item[data-priority="high"]:not([data-has-note="true"])[data-status="unread"]:not([aria-current="page"]) .ptmod-focus-group-title,
    .dark .ptmod-focus-group-item[data-priority="high"][data-has-note="true"] .ptmod-focus-group-note,
    .dark .ptmod-focus-group-item[data-priority="high"][data-has-note="true"]:hover .ptmod-focus-group-note,
    .dark .ptmod-focus-group-item[data-priority="high"][data-has-note="true"][aria-current="page"] .ptmod-focus-group-note,
    .dark .ptmod-focus-group-item[data-priority="high"][data-has-note="true"][data-status="unread"]:not([aria-current="page"]) .ptmod-focus-group-note {
      color: #F87171;
    }
    .ptmod-focus-group-item[data-priority="medium"]:not([data-has-note="true"]) .ptmod-focus-group-title,
    .ptmod-focus-group-item[data-priority="medium"]:not([data-has-note="true"]):hover .ptmod-focus-group-title,
    .ptmod-focus-group-item[data-priority="medium"]:not([data-has-note="true"])[aria-current="page"] .ptmod-focus-group-title,
    .ptmod-focus-group-item[data-priority="medium"]:not([data-has-note="true"])[data-status="unread"]:not([aria-current="page"]) .ptmod-focus-group-title,
    .ptmod-focus-group-item[data-priority="medium"][data-has-note="true"] .ptmod-focus-group-note,
    .ptmod-focus-group-item[data-priority="medium"][data-has-note="true"]:hover .ptmod-focus-group-note,
    .ptmod-focus-group-item[data-priority="medium"][data-has-note="true"][aria-current="page"] .ptmod-focus-group-note,
    .ptmod-focus-group-item[data-priority="medium"][data-has-note="true"][data-status="unread"]:not([aria-current="page"]) .ptmod-focus-group-note {
      color: #CA8A04;
    }
    .dark .ptmod-focus-group-item[data-priority="medium"]:not([data-has-note="true"]) .ptmod-focus-group-title,
    .dark .ptmod-focus-group-item[data-priority="medium"]:not([data-has-note="true"]):hover .ptmod-focus-group-title,
    .dark .ptmod-focus-group-item[data-priority="medium"]:not([data-has-note="true"])[aria-current="page"] .ptmod-focus-group-title,
    .dark .ptmod-focus-group-item[data-priority="medium"]:not([data-has-note="true"])[data-status="unread"]:not([aria-current="page"]) .ptmod-focus-group-title,
    .dark .ptmod-focus-group-item[data-priority="medium"][data-has-note="true"] .ptmod-focus-group-note,
    .dark .ptmod-focus-group-item[data-priority="medium"][data-has-note="true"]:hover .ptmod-focus-group-note,
    .dark .ptmod-focus-group-item[data-priority="medium"][data-has-note="true"][aria-current="page"] .ptmod-focus-group-note,
    .dark .ptmod-focus-group-item[data-priority="medium"][data-has-note="true"][data-status="unread"]:not([aria-current="page"]) .ptmod-focus-group-note {
      color: #FACC15;
    }
    .ptmod-focus-group-item:focus-visible {
      outline: 2px solid var(--primary, #4285f4);
      outline-offset: -2px;
    }
    .ptmod-focus-group-top {
      display: flex;
      align-items: center;
      gap: 4px;
      min-width: 0;
      width: 100%;
    }
    .ptmod-focus-group-icon-rail {
      display: inline-flex;
      align-items: center;
      justify-content: flex-end;
      gap: 3px;
      width: 35px;
      flex: none;
    }
    .ptmod-focus-group-category-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: none;
      width: 16px;
      height: 16px;
      border-radius: 4px;
      opacity: 1;
    }
    .ptmod-focus-group-category-icon[data-category="personal"] {
      color: #0284C7;
      background: rgba(2, 132, 199, 0.14);
    }
    .dark .ptmod-focus-group-category-icon[data-category="personal"] {
      color: #38BDF8;
      background: rgba(56, 189, 248, 0.18);
    }
    .ptmod-focus-group-category-icon[data-category="learning"] {
      color: #059669;
      background: rgba(5, 150, 105, 0.14);
    }
    .dark .ptmod-focus-group-category-icon[data-category="learning"] {
      color: #34D399;
      background: rgba(52, 211, 153, 0.18);
    }
    .ptmod-focus-group-waiting-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: none;
      width: 16px;
      height: 16px;
      border-radius: 4px;
      color: #D97706;
      background: rgba(217, 119, 6, 0.15);
      opacity: 1;
    }
    .dark .ptmod-focus-group-waiting-icon {
      color: #FBBF24;
      background: rgba(251, 191, 36, 0.18);
    }
    .ptmod-focus-group-title {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-family: inherit;
      font-size: inherit;
      font-weight: inherit;
      line-height: inherit;
      color: inherit;
    }
    .ptmod-focus-group-status {
      flex: none;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      transition: opacity 120ms ease;
    }
    .ptmod-focus-group-badge {
      flex: none;
      display: inline-flex;
      align-items: center;
      height: 16px;
      padding: 0 6px;
      border-radius: 9999px;
      font-size: 11px;
      line-height: 1;
      font-weight: var(--agy-fw-medium, 500);
      white-space: nowrap;
      background: color-mix(in srgb, var(--foreground, #888) 7%, transparent);
      color: var(--secondary-foreground, var(--muted-foreground, #888));
    }
    .ptmod-focus-group-badge[data-tone="subagent"] {
      background: color-mix(in srgb, var(--primary, #4285f4) 14%, transparent);
      color: var(--primary, #4285f4);
    }
    .ptmod-focus-group-badge[data-tone="waiting"] {
      background: color-mix(in srgb, #F59E0B 16%, transparent);
      color: #925D06;
    }
    .dark .ptmod-focus-group-badge[data-tone="waiting"] {
      background: color-mix(in srgb, #FBBF24 18%, transparent);
      color: #FBBF24;
    }
    .ptmod-focus-group-unread-dot {
      flex: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 16px;
      height: 16px;
    }
    .ptmod-focus-group-unread-dot::after {
      content: '';
      width: 7px;
      height: 7px;
      border-radius: 9999px;
      background: var(--primary, #4285f4);
    }
    .ptmod-focus-group-spinner {
      flex: none;
      display: inline-grid;
      grid-template-columns: repeat(2, var(--ptmod-fg-spinner-dot, 4px));
      grid-template-rows: repeat(2, var(--ptmod-fg-spinner-dot, 4px));
      gap: var(--ptmod-fg-spinner-gap, 3px);
      place-content: center;
      width: var(--ptmod-fg-spinner-size, 16px);
      height: var(--ptmod-fg-spinner-size, 16px);
      color: var(--muted-foreground, #888);
    }
    .ptmod-focus-group-spinner-dot {
      width: var(--ptmod-fg-spinner-dot, 4px);
      height: var(--ptmod-fg-spinner-dot, 4px);
      border-radius: 9999px;
      background: currentColor;
      opacity: 0.28;
    }
    @media (prefers-reduced-motion: no-preference) {
      .ptmod-focus-group-spinner-dot { animation: ptmod-fg-dot-pulse 1.2s steps(1, end) infinite; }
      .ptmod-focus-group-spinner-dot:nth-child(2) { animation-delay: 0.3s; }
      .ptmod-focus-group-spinner-dot:nth-child(4) { animation-delay: 0.6s; }
      .ptmod-focus-group-spinner-dot:nth-child(3) { animation-delay: 0.9s; }
    }
    .ptmod-focus-group-note {
      display: block;
      max-width: 100%;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 11.5px;
      line-height: 15px;
      color: var(--muted-foreground, #888);
      opacity: 0.9;
      margin-top: 1px;
    }
    .ptmod-focus-group-note-popover {
      position: fixed;
      z-index: 99985;
      min-width: 140px;
      max-width: 320px;
      max-height: 240px;
      overflow-y: auto;
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px solid var(--border, rgba(128,128,128,0.28));
      background: var(--card, #1e1e1e);
      color: var(--foreground, #f5f5f5);
      font-family: inherit;
      font-size: 12px;
      line-height: 1.5;
      white-space: pre-wrap;
      word-break: break-word;
      box-shadow: 0 10px 28px rgba(0,0,0,0.22), 0 2px 8px rgba(0,0,0,0.1);
      box-sizing: border-box;
    }
    :root:not(.dark) .ptmod-focus-group-note-popover {
      background: var(--card, #ffffff);
      color: var(--foreground, #111111);
    }
    .ptmod-focus-group-dialog-backdrop {
      position: fixed;
      inset: 0;
      z-index: 99990;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
      background: rgba(0, 0, 0, 0.36);
      box-sizing: border-box;
    }
    .ptmod-focus-group-dialog {
      width: min(360px, calc(100vw - 32px));
      padding: 14px 16px;
      border-radius: 12px;
      border: 1px solid var(--border, rgba(128,128,128,0.28));
      background: var(--card, #1e1e1e);
      color: var(--foreground, #f5f5f5);
      font-family: inherit;
      box-shadow: 0 16px 40px rgba(0,0,0,0.28), 0 2px 10px rgba(0,0,0,0.12);
      box-sizing: border-box;
    }
    :root:not(.dark) .ptmod-focus-group-dialog {
      background: var(--card, #ffffff);
      color: var(--foreground, #111111);
    }
    .ptmod-focus-group-dialog-title {
      font-size: 14px;
      font-weight: var(--agy-fw-semibold, 600);
      line-height: 20px;
      margin: 0 0 2px;
    }
    .ptmod-focus-group-dialog-sub {
      font-size: 12px;
      line-height: 16px;
      color: var(--muted-foreground, #888);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      margin: 0 0 10px;
    }
    .ptmod-focus-group-dialog-textarea {
      display: block;
      width: 100%;
      min-height: 76px;
      max-height: 200px;
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px solid var(--border, rgba(128,128,128,0.32));
      background: var(--background, transparent);
      color: var(--foreground, inherit);
      font-family: inherit;
      font-size: 13px;
      line-height: 1.45;
      resize: vertical;
      box-sizing: border-box;
    }
    .ptmod-focus-group-dialog-textarea:focus {
      outline: 2px solid var(--primary, #4285f4);
      outline-offset: -1px;
    }
    .ptmod-focus-group-dialog-actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 12px;
    }
    .ptmod-focus-group-dialog-btn {
      padding: 5px 12px;
      border-radius: 7px;
      border: 1px solid var(--border, rgba(128,128,128,0.32));
      background: transparent;
      color: var(--foreground, inherit);
      font-family: inherit;
      font-size: 12.5px;
      line-height: 18px;
      cursor: pointer;
    }
    .ptmod-focus-group-dialog-btn:hover {
      background: var(--secondary, rgba(128,128,128,0.16));
    }
    .ptmod-focus-group-dialog-btn[data-variant="primary"] {
      border-color: transparent;
      background: var(--primary, #4285f4);
      color: #ffffff;
    }
    .ptmod-focus-group-dialog-btn[data-variant="primary"]:hover {
      opacity: 0.92;
    }
    .ptmod-focus-group-dialog-btn[data-variant="ghost"] {
      margin-inline-end: auto;
      border-color: transparent;
      color: var(--muted-foreground, #888);
    }
    .ptmod-focus-group-meta {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      min-width: 0;
      font-size: 11px;
      line-height: 1.25;
      color: var(--muted-foreground, #888);
    }
    .ptmod-focus-group-proj {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ptmod-focus-group-actions {
      position: absolute;
      right: 4px;
      top: 50%;
      transform: translateY(-50%);
      display: inline-flex;
      align-items: center;
      gap: 2px;
      opacity: 0;
      pointer-events: none;
      transition: opacity 120ms ease;
    }
    .ptmod-focus-group-action-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 22px;
      height: 22px;
      padding: 0;
      border: 0;
      border-radius: 5px;
      background: var(--sidebar-muted, var(--secondary, rgba(128,128,128,0.2)));
      color: var(--muted-foreground, #888);
      cursor: pointer;
      transition: background-color 120ms ease, color 120ms ease;
    }
    .ptmod-focus-group-action-btn[data-pinned="true"] {
      color: var(--primary, #4285f4);
    }
    .ptmod-focus-group-action-btn[data-waiting-other="true"] {
      color: #D97706;
    }
    .dark .ptmod-focus-group-action-btn[data-waiting-other="true"] {
      color: #FBBF24;
    }
    .ptmod-focus-group-action-btn:hover {
      color: var(--foreground, inherit);
      background: color-mix(in srgb, var(--sidebar-muted, var(--secondary, rgba(128,128,128,0.28))) 100%, var(--foreground, #888) 12%);
    }
    .ptmod-focus-group-row:hover .ptmod-focus-group-status,
    .ptmod-focus-group-row:focus-within .ptmod-focus-group-status {
      opacity: 0;
      pointer-events: none;
    }
    .ptmod-focus-group-row:hover .ptmod-focus-group-actions,
    .ptmod-focus-group-row:focus-within .ptmod-focus-group-actions {
      opacity: 1;
      pointer-events: auto;
    }
    .ptmod-focus-group-menu {
      position: fixed;
      z-index: 99980;
      min-width: 196px;
      max-width: 268px;
      padding: 4px;
      border-radius: 10px;
      border: 1px solid var(--border, rgba(128,128,128,0.28));
      background: var(--card, #1e1e1e);
      color: var(--foreground, #f5f5f5);
      font-family: inherit;
      box-shadow: 0 10px 28px rgba(0,0,0,0.22), 0 2px 8px rgba(0,0,0,0.1);
      box-sizing: border-box;
    }
    :root:not(.dark) .ptmod-focus-group-menu {
      background: var(--card, #ffffff);
      color: var(--foreground, #111111);
    }
    .ptmod-focus-group-menuitem {
      display: flex;
      align-items: center;
      gap: 8px;
      width: 100%;
      padding: 6px 8px;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: var(--foreground, inherit);
      font-family: inherit;
      font-size: 13px;
      line-height: 18px;
      text-align: left;
      cursor: pointer;
      box-sizing: border-box;
    }
    .ptmod-focus-group-menuitem:hover {
      background: var(--secondary, rgba(128,128,128,0.16));
    }
    .ptmod-focus-group-menuitem:focus-visible {
      outline: 2px solid var(--primary, #4285f4);
      outline-offset: -2px;
    }
    .ptmod-focus-group-menuitem-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--secondary-foreground, var(--muted-foreground, #888));
      flex-shrink: 0;
    }
    .ptmod-focus-group-menuitem[data-ptmod-active="true"] .ptmod-focus-group-menuitem-icon {
      color: var(--primary, #4285f4);
    }
    .ptmod-focus-group-menuitem-label {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ptmod-focus-group-sep {
      height: 1px;
      margin: 4px 6px;
      background: var(--border, rgba(128,128,128,0.22));
    }
    .ptmod-focus-group-menu-section {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 4px 8px;
    }
    .ptmod-focus-group-menu-row-label {
      font-size: 11.5px;
      color: var(--muted-foreground, #888);
      flex: none;
    }
    .ptmod-focus-group-menu-pills {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .ptmod-focus-group-pill {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      padding: 2px 7px;
      border: 1px solid var(--border, rgba(128,128,128,0.28));
      border-radius: 6px;
      background: transparent;
      color: var(--foreground, inherit);
      font-family: inherit;
      font-size: 11.5px;
      line-height: 16px;
      cursor: pointer;
    }
    .ptmod-focus-group-pill:hover {
      background: var(--secondary, rgba(128,128,128,0.16));
    }
    .ptmod-focus-group-pill[data-selected="true"] {
      background: var(--secondary, rgba(128,128,128,0.22));
      border-color: var(--primary, #4285f4);
    }
    .ptmod-focus-group-pill[data-tone="high"] { color: #DC2626; }
    .dark .ptmod-focus-group-pill[data-tone="high"] { color: #F87171; }
    .ptmod-focus-group-pill[data-tone="medium"] { color: #CA8A04; }
    .dark .ptmod-focus-group-pill[data-tone="medium"] { color: #FACC15; }
    .ptmod-focus-group-pill[data-tone="personal"] { color: #0284C7; }
    .dark .ptmod-focus-group-pill[data-tone="personal"] { color: #38BDF8; }
    .ptmod-focus-group-pill[data-tone="learning"] { color: #059669; }
    .dark .ptmod-focus-group-pill[data-tone="learning"] { color: #34D399; }
  `;

  const ensureStyle = () => {
    if (!doc?.head || typeof doc.getElementById !== 'function') return;
    if (doc.getElementById(STYLE_ID)) return;
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = buildCss();
    doc.head.appendChild(style);
  };

  const parseConversationIdFromHref = href => {
    if (typeof href !== 'string') return '';
    const m = href.match(/^\/c\/([^/?#+]+)(?:[/?#+]|$)/);
    if (!m) return '';
    try {
      const decoded = decodeURIComponent(m[1]);
      return decoded && decoded !== '__preview__' && SAFE_ID_RE.test(decoded) ? decoded : '';
    } catch {
      return '';
    }
  };

  const currentConversationId = () => {
    const pathname = win?.location?.pathname || '';
    const fromWin = parseConversationIdFromHref(pathname);
    if (fromWin) return fromWin;
    try {
      const routerState = globalThis.__agyNativeAdapter?.router?.()?.state;
      const routerPath = routerState?.resolvedLocation?.pathname || routerState?.location?.pathname || '';
      return parseConversationIdFromHref(routerPath);
    } catch {
      return '';
    }
  };

  const findCleanTitleElement = row => {
    if (!row) return null;
    const ptTitle = row.querySelector?.('.pt-run-title');
    if (ptTitle?.textContent?.trim()) return ptTitle;
    const candidates = row.querySelectorAll?.('span, a, div') || [];
    for (const el of candidates) {
      if (el.closest?.('[data-agy-powertools-root],[data-testid="subagent-node"],button,.text-muted-foreground')) {
        continue;
      }
      if (el.children && el.children.length > 0) continue;
      const text = String(el.textContent || '').trim();
      if (text) return el;
    }
    return null;
  };

  const findCleanTitle = row => {
    if (!row) return '';
    const el = findCleanTitleElement(row);
    if (el?.textContent?.trim()) return el.textContent.trim();
    const fallback = String(row.textContent || '').trim();
    return fallback ? fallback.split(/\r?\n/)[0].trim() : '';
  };

  const findProjectName = row => {
    if (!row) return '';
    const ptProj = row.querySelector?.('.pt-run-proj');
    if (ptProj?.textContent?.trim()) return ptProj.textContent.trim();
    const subtext = row.getAttribute?.('data-subtext');
    if (typeof subtext === 'string' && subtext.trim()) return subtext.trim();
    const muted = row.querySelector?.('.text-muted-foreground');
    if (muted?.textContent?.trim()) return muted.textContent.trim();
    return '';
  };

  const extractCreatedAtMs = summary => {
    const sec = Number(summary?.createdTime?.seconds || summary?.trajectoryMetadata?.createdAt?.seconds || 0);
    return Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0;
  };

  const extractConversationFromTarget = target => {
    if (!target || typeof target.closest !== 'function') return null;

    const focusItem = target.closest('.ptmod-focus-group-item[data-conversation-id], .ptmod-focus-group-row[data-conversation-id]');
    if (focusItem) {
      const id = String(focusItem.getAttribute('data-conversation-id') || '').trim();
      if (id && SAFE_ID_RE.test(id)) {
        const stored = getRecord(id);
        return {
          id,
          title: stored?.title || findCleanTitle(focusItem) || id,
          projectName: stored?.projectName || findProjectName(focusItem),
          note: stored?.note || '',
          href: stored?.href || `/c/${encodeURIComponent(id)}`,
          updatedAt: stored?.updatedAt || 0,
          createdAt: stored?.createdAt || 0,
          sourceKind: 'focus-group'
        };
      }
    }

    const runItem = target.closest('.pt-run-item[data-conversation-id]');
    if (runItem) {
      const id = String(runItem.getAttribute('data-conversation-id') || '').trim();
      if (id && id !== '__preview__' && SAFE_ID_RE.test(id)) {
        const stored = getRecord(id);
        return {
          id,
          title: findCleanTitle(runItem) || stored?.title || id,
          projectName: findProjectName(runItem) || stored?.projectName || '',
          href: runItem.getAttribute('href') || `/c/${encodeURIComponent(id)}`,
          updatedAt: liveDirectoryMap.get(id)?.updatedAt || stored?.updatedAt || 0,
          createdAt: liveDirectoryMap.get(id)?.createdAt || stored?.createdAt || 0,
          sourceKind: 'powertools-running'
        };
      }
    }

    const nativeRow = target.closest('[data-testid="conversation-row-sidebar"], .agy-sidebar-row');
    if (nativeRow) {
      const link = nativeRow.querySelector?.('a[href^="/c/"]');
      const href = link?.getAttribute?.('href') || '';
      const rawId = String(
        nativeRow.getAttribute?.('data-cascade-id')
        || nativeRow.dataset?.cascadeId
        || parseConversationIdFromHref(href)
        || ''
      ).trim();
      if (rawId && rawId !== '__preview__' && SAFE_ID_RE.test(rawId)) {
        const stored = getRecord(rawId);
        return {
          id: rawId,
          title: findCleanTitle(nativeRow) || stored?.title || rawId,
          projectName: findProjectName(nativeRow) || stored?.projectName || '',
          href: href || `/c/${encodeURIComponent(rawId)}`,
          updatedAt: liveDirectoryMap.get(rawId)?.updatedAt || stored?.updatedAt || 0,
          createdAt: liveDirectoryMap.get(rawId)?.createdAt || stored?.createdAt || 0,
          sourceKind: 'native-sidebar'
        };
      }
    }

    const convLink = target.closest('a[href^="/c/"]');
    if (convLink && !convLink.closest?.(`[${SIDEBAR_ROOT_ATTR}]`)) {
      const href = convLink.getAttribute?.('href') || '';
      const id = parseConversationIdFromHref(href);
      if (id) {
        const stored = getRecord(id);
        return {
          id,
          title: findCleanTitle(convLink) || stored?.title || id,
          projectName: stored?.projectName || '',
          href: href || `/c/${encodeURIComponent(id)}`,
          updatedAt: liveDirectoryMap.get(id)?.updatedAt || stored?.updatedAt || 0,
          createdAt: liveDirectoryMap.get(id)?.createdAt || stored?.createdAt || 0,
          sourceKind: 'link'
        };
      }
    }
    return null;
  };

  const navigateToConversation = async item => {
    if (!item?.id) return;
    updateActiveHighlight(item.id);
    try {
      const router = globalThis.__agyNativeAdapter?.router?.();
      if (typeof router?.navigate === 'function') {
        await router.navigate({ to: '/c/$cascadeId', params: { cascadeId: item.id } });
        updateActiveHighlight();
        syncItemStatuses();
        return;
      }
    } catch {}
    const selector = `a[href^="/c/${encodeURIComponent(item.id)}"]`;
    const links = doc.querySelectorAll?.(selector) || [];
    for (const link of links) {
      if (!link.closest?.(`[${SIDEBAR_ROOT_ATTR}]`)) {
        link.click?.();
        return;
      }
    }
    win?.location?.assign?.(`/c/${encodeURIComponent(item.id)}`);
  };

  const copyText = text => {
    if (!text) return;
    try {
      const clip = win?.navigator?.clipboard || globalThis?.navigator?.clipboard;
      if (typeof clip?.writeText === 'function') {
        void clip.writeText(text);
      }
    } catch {}
  };

  const getComputed = el => {
    if (!el) return null;
    try {
      if (typeof win?.getComputedStyle === 'function') return win.getComputedStyle(el);
      if (typeof globalThis.getComputedStyle === 'function') return globalThis.getComputedStyle(el);
    } catch {}
    return null;
  };

  const isVisibleColor = value => {
    const c = String(value || '').trim();
    return Boolean(c && c !== 'transparent' && c !== 'rgba(0, 0, 0, 0)');
  };

  const getThemeSignature = () => {
    const rootCls = doc?.documentElement?.className || '';
    const agyTheme = doc?.body?.getAttribute?.('data-agy-theme') || '';
    return `${rootCls}|${agyTheme}`;
  };

  const numericWeight = raw => {
    const s = String(raw || '').trim().toLowerCase();
    if (s === 'normal') return 400;
    if (s === 'medium') return 500;
    if (s === 'semibold') return 600;
    if (s === 'bold') return 700;
    const n = parseInt(s, 10);
    return Number.isFinite(n) && n >= 100 && n <= 900 ? n : NaN;
  };

  const syncNativeGroupMetrics = (force = false) => {
    if (disposed || !sidebarSection?.style?.setProperty) return false;
    const themeSig = getThemeSignature();
    if (!force && metricsCaptured && themeSig === lastThemeSig) return false;

    const values = {};
    const sectionRect = typeof sidebarSection.getBoundingClientRect === 'function'
      ? sidebarSection.getBoundingClientRect()
      : null;
    const navRoot = doc.querySelector?.('[role="navigation"][aria-label="Sidebar"], aside, [data-testid="sidebar"]') || doc;

    const headButtons = navRoot.querySelectorAll?.('button[aria-expanded]') || [];
    let nativeHead = null;
    for (const btn of headButtons) {
      if (btn.closest?.(`[${SIDEBAR_ROOT_ATTR}],[data-agy-powertools-root],[data-testid="conversation-row-sidebar"],[data-testid="subagent-node"]`)) {
        continue;
      }
      const label = String(btn.textContent || '').trim();
      if (label.length >= 1 && label.length <= 32) {
        nativeHead = btn;
        break;
      }
    }
    if (!nativeHead) {
      const projectHeader = navRoot.querySelector?.('[data-testid="project-header"]') || null;
      if (projectHeader && !projectHeader.closest?.(`[${SIDEBAR_ROOT_ATTR}],[data-agy-powertools-root]`)) {
        nativeHead = projectHeader;
      }
    }

    if (nativeHead) {
      const labelEl = nativeHead.querySelector?.('span') || nativeHead;
      const hs = getComputed(labelEl) || getComputed(nativeHead);
      const boxStyle = getComputed(nativeHead) || hs;
      if (hs) {
        if (hs.fontFamily) values['--ptmod-fg-head-font'] = String(hs.fontFamily).trim();
        const hpx = parseFloat(hs.fontSize);
        if (Number.isFinite(hpx) && hpx >= 10 && hpx <= 16) {
          values['--ptmod-fg-head-size'] = `${Math.round(hpx * 10) / 10}px`;
        }
        const hw = numericWeight(hs.fontWeight);
        if (Number.isFinite(hw)) {
          values['--ptmod-fg-head-weight'] = String(Math.min(500, hw));
        }
        const hlh = String(hs.lineHeight || '').trim();
        if (hlh && hlh !== 'normal' && hlh !== '0px') {
          values['--ptmod-fg-head-lh'] = hlh;
        }
        const hls = String(hs.letterSpacing || '').trim();
        if (hls && hls !== 'normal') {
          values['--ptmod-fg-head-ls'] = hls;
        }
        if (isVisibleColor(hs.color)) {
          values['--ptmod-fg-head-color'] = String(hs.color).trim();
        }
      }
      const headRect = typeof nativeHead.getBoundingClientRect === 'function'
        ? nativeHead.getBoundingClientRect()
        : null;
      if (sectionRect && headRect) {
        const padLeft = Math.round(headRect.left - sectionRect.left + (parseFloat(boxStyle?.paddingLeft) || 0));
        if (Number.isFinite(padLeft) && padLeft >= 4 && padLeft <= 24) {
          values['--ptmod-fg-head-pad-x'] = `${padLeft}px`;
        }
      } else {
        const navAnchor = doc.querySelector?.('[data-testid="sidebar-navigation-items"] a[href]:not([href="/powertools"])');
        const ns = getComputed(navAnchor);
        const padLeft = parseFloat(ns?.paddingLeft);
        if (Number.isFinite(padLeft) && padLeft >= 4 && padLeft <= 20) {
          values['--ptmod-fg-head-pad-x'] = `${Math.round(padLeft * 10) / 10}px`;
        }
      }
    }

    const nativeRows = [...(doc.querySelectorAll?.('[data-testid="conversation-row-sidebar"]') || [])]
      .filter(row => !row.closest?.(`[${SIDEBAR_ROOT_ATTR}],[data-agy-powertools-root]`));
    const isActiveRow = row => row?.getAttribute?.('aria-current') === 'page'
      || Boolean(row?.querySelector?.('[aria-current="page"]'));
    const isUnreadRow = row => Boolean(row?.querySelector?.('[data-testid*="unread"], .bg-primary.rounded-full'));
    const isNormalWeightRow = row => {
      const titleEl = findCleanTitleElement(row);
      const w = numericWeight(getComputed(titleEl || row)?.fontWeight);
      return !Number.isFinite(w) || w <= 400;
    };
    const sampleRow = nativeRows.find(row => !isActiveRow(row) && !isUnreadRow(row) && isNormalWeightRow(row))
      || nativeRows.find(row => !isActiveRow(row) && !isUnreadRow(row))
      || nativeRows.find(row => !isActiveRow(row))
      || nativeRows[0]
      || null;
    if (sampleRow) {
      const sampleTitleEl = findCleanTitleElement(sampleRow);
      const ts = getComputed(sampleTitleEl || sampleRow);
      if (ts) {
        if (ts.fontFamily) values['--ptmod-fg-title-font'] = String(ts.fontFamily).trim();
        const tpx = parseFloat(ts.fontSize);
        if (Number.isFinite(tpx) && tpx >= 11 && tpx <= 18) {
          values['--ptmod-fg-title-size'] = `${Math.round(tpx * 10) / 10}px`;
        }
        const tw = numericWeight(ts.fontWeight);
        values['--ptmod-fg-title-weight'] = Number.isFinite(tw) && tw <= 400 ? String(tw) : '400';
        const tlh = String(ts.lineHeight || '').trim();
        if (tlh && tlh !== 'normal' && tlh !== '0px') {
          values['--ptmod-fg-title-lh'] = tlh;
        }
        if (!isActiveRow(sampleRow) && isVisibleColor(ts.color)) {
          values['--ptmod-fg-title-color'] = String(ts.color).trim();
        }
      }
      const rowRect = typeof sampleRow.getBoundingClientRect === 'function'
        ? sampleRow.getBoundingClientRect()
        : null;
      const titleRect = typeof sampleTitleEl?.getBoundingClientRect === 'function'
        ? sampleTitleEl.getBoundingClientRect()
        : null;
      if (sectionRect && rowRect) {
        const rawRowIndent = Math.round(rowRect.left - sectionRect.left);
        const rawTitleOffset = titleRect ? Math.round(titleRect.left - sectionRect.left) : rawRowIndent + 8;
        if (rawRowIndent >= 4) {
          const listIndent = Math.min(28, rawRowIndent);
          values['--ptmod-fg-list-indent'] = `${listIndent}px`;
          values['--ptmod-fg-item-pad-left'] = `${Math.max(6, Math.min(24, rawTitleOffset - listIndent))}px`;
        } else {
          const targetIndent = Math.max(10, Math.min(24, rawTitleOffset - 8));
          values['--ptmod-fg-list-indent'] = `${targetIndent}px`;
          values['--ptmod-fg-item-pad-left'] = `${Math.max(6, Math.min(20, rawTitleOffset - targetIndent))}px`;
        }
      }
    }

    for (const row of nativeRows) {
      const nativeSpinner = row.querySelector?.('[data-agy-sb-native-spinner="true"], svg.animate-spin');
      if (!nativeSpinner || typeof nativeSpinner.getBoundingClientRect !== 'function') continue;
      const sr = nativeSpinner.getBoundingClientRect();
      const size = Math.round(Math.max(sr?.width || 0, sr?.height || 0));
      if (Number.isFinite(size) && size >= 14 && size <= 20) {
        values['--ptmod-fg-spinner-size'] = `${size}px`;
        values['--ptmod-fg-spinner-dot'] = `${Math.round(size * 0.27 * 10) / 10}px`;
        values['--ptmod-fg-spinner-gap'] = `${Math.max(2.5, Math.round(size * 0.2 * 10) / 10)}px`;
        break;
      }
    }

    const keys = [
      '--ptmod-fg-head-font',
      '--ptmod-fg-head-size',
      '--ptmod-fg-head-weight',
      '--ptmod-fg-head-lh',
      '--ptmod-fg-head-ls',
      '--ptmod-fg-head-color',
      '--ptmod-fg-head-pad-x',
      '--ptmod-fg-title-font',
      '--ptmod-fg-title-size',
      '--ptmod-fg-title-weight',
      '--ptmod-fg-title-lh',
      '--ptmod-fg-title-color',
      '--ptmod-fg-list-indent',
      '--ptmod-fg-item-pad-left',
      '--ptmod-fg-spinner-size',
      '--ptmod-fg-spinner-dot',
      '--ptmod-fg-spinner-gap'
    ];
    const sig = keys.map(k => values[k] || '').join('|');
    if (sig === lastMetricsSig && themeSig === lastThemeSig) {
      if (nativeHead || sampleRow) metricsCaptured = true;
      return false;
    }
    lastMetricsSig = sig;
    lastThemeSig = themeSig;
    if (nativeHead || sampleRow) metricsCaptured = true;

    for (const k of keys) {
      if (values[k]) sidebarSection.style.setProperty(k, values[k]);
      else sidebarSection.style.removeProperty?.(k);
    }
    return true;
  };

  const collectLiveStatuses = visibleItems => {
    const statusMap = new Map();
    if (!visibleItems.length) return statusMap;
    const activeIds = new Set(visibleItems.map(item => item.id));
    const adapter = globalThis.__agyNativeAdapter;

    try {
      const runningList = adapter?.runningConversations?.();
      if (Array.isArray(runningList)) {
        for (const entry of runningList) {
          if (!entry || !activeIds.has(entry.id)) continue;
          statusMap.set(entry.id, {
            status: entry.status || 'running',
            activeSubagents: Math.max(0, Number(entry.activeSubagents) || 0)
          });
        }
      }
    } catch {}

    try {
      const focused = typeof doc?.hasFocus === 'function' ? doc.hasFocus() : true;
      const unreadList = adapter?.unreadConversations?.(currentConversationId(), focused);
      if (Array.isArray(unreadList)) {
        for (const entry of unreadList) {
          if (!entry || !activeIds.has(entry.id) || statusMap.has(entry.id)) continue;
          statusMap.set(entry.id, { status: 'unread', activeSubagents: 0 });
        }
      }
    } catch {}

    for (const item of visibleItems) {
      if (statusMap.has(item.id) || !SAFE_ID_RE.test(item.id)) continue;
      const row = doc.querySelector?.(`[data-testid="conversation-row-sidebar"][data-cascade-id="${item.id}"]`);
      if (!row) continue;
      if (row.getAttribute?.('data-agy-sb-running') === 'true') {
        statusMap.set(item.id, {
          status: row.getAttribute?.('data-agy-sb-state') || 'running',
          activeSubagents: 0
        });
      } else if (row.querySelector?.('svg.animate-spin, [role="progressbar"], [data-agy-sb-native-spinner="true"]')) {
        statusMap.set(item.id, { status: 'running', activeSubagents: 0 });
      } else if (row.querySelector?.('[data-testid*="unread"], .bg-primary.rounded-full')) {
        statusMap.set(item.id, { status: 'unread', activeSubagents: 0 });
      }
    }

    return statusMap;
  };

  const renderStatusElement = (container, info) => {
    while (container.firstChild) container.removeChild(container.firstChild);
    const status = info?.status || 'idle';
    const activeSubagents = Math.max(0, Number(info?.activeSubagents) || 0);
    if (status === 'idle') return;

    if (status === 'waiting') {
      const badge = doc.createElement('span');
      badge.className = 'ptmod-focus-group-badge';
      badge.setAttribute('data-tone', 'waiting');
      badge.setAttribute('data-testid', 'ptmod-focus-group-status-badge');
      badge.textContent = '等待确认';
      container.appendChild(badge);
      return;
    }
    if (status === 'stopping') {
      const badge = doc.createElement('span');
      badge.className = 'ptmod-focus-group-badge';
      badge.setAttribute('data-testid', 'ptmod-focus-group-status-badge');
      badge.textContent = '停止中';
      container.appendChild(badge);
      return;
    }
    if (status === 'unread') {
      const dot = doc.createElement('span');
      dot.className = 'ptmod-focus-group-unread-dot';
      dot.setAttribute('title', '未读');
      dot.setAttribute('aria-label', '未读');
      dot.setAttribute('data-testid', 'ptmod-focus-group-unread-dot');
      container.appendChild(dot);
      return;
    }

    if (activeSubagents > 0) {
      const subBadge = doc.createElement('span');
      subBadge.className = 'ptmod-focus-group-badge';
      subBadge.setAttribute('data-tone', 'subagent');
      subBadge.setAttribute('data-testid', 'ptmod-focus-group-subagent-badge');
      subBadge.textContent = `+${activeSubagents}`;
      container.appendChild(subBadge);
    }
    const spinner = doc.createElement('span');
    spinner.className = 'ptmod-focus-group-spinner';
    spinner.setAttribute('title', '进行中');
    spinner.setAttribute('aria-label', '进行中');
    spinner.setAttribute('data-testid', 'ptmod-focus-group-spinner');
    for (let i = 0; i < 4; i++) {
      const dot = doc.createElement('span');
      dot.className = 'ptmod-focus-group-spinner-dot';
      spinner.appendChild(dot);
    }
    container.appendChild(spinner);
  };

  const syncItemStatuses = (force = false) => {
    if (disposed || !sidebarSection) return false;
    const visibleItems = getVisibleItems();
    const statusMap = collectLiveStatuses(visibleItems);
    const sig = visibleItems.map(item => {
      const info = statusMap.get(item.id);
      return `${item.id}:${info?.status || 'idle'}:${info?.activeSubagents || 0}`;
    }).join('|');
    if (!force && sig === lastStatusSig) return false;
    lastStatusSig = sig;

    const links = sidebarSection.querySelectorAll?.('.ptmod-focus-group-item[data-conversation-id]') || [];
    for (const link of links) {
      const id = link.getAttribute?.('data-conversation-id') || '';
      const info = statusMap.get(id) || { status: 'idle', activeSubagents: 0 };
      link.setAttribute('data-status', info.status);
      const container = link.querySelector?.('.ptmod-focus-group-status');
      if (container) renderStatusElement(container, info);
    }
    return true;
  };

  const queueDirectorySync = entries => {
    if (!Array.isArray(entries) || entries.length === 0) return;
    for (const entry of entries) {
      if (entry?.id) dirSyncPending.set(entry.id, entry);
    }
    if (dirSyncTimer) {
      clearTimeout(dirSyncTimer);
      timers.delete(dirSyncTimer);
    }
    dirSyncTimer = scheduleTimer(() => {
      dirSyncTimer = null;
      if (disposed || dirSyncPending.size === 0) return;
      const batch = [...dirSyncPending.values()];
      dirSyncPending.clear();
      void callHost('syncDirectory', { entries: batch }).then(reply => {
        if (reply?.changed && reply?.state) applyState(reply.state);
      });
    }, 250);
  };

  const stateSignature = () => JSON.stringify([
    Boolean(state.collapsed),
    state.groupTitle || '事项跟进',
    getVisibleItems().map(item => [
      item.id,
      item.title,
      item.projectName,
      item.note || '',
      item.pinned ? 1 : 0,
      item.waitingOther ? 1 : 0,
      item.priority || '',
      item.category || '',
      item.href
    ])
  ]);

  const syncDirectoryFromHost = ({ allowDom = true, force = false } = {}) => {
    if (disposed) return false;
    const now = Date.now();
    const adapter = globalThis.__agyNativeAdapter;
    const rawState = adapter?.store?.()?.getState?.();
    const summaries = rawState?.trajectorySummaries?.summaries || null;
    const dir = adapter?.conversationDirectory?.(rawState) || null;
    const byId = dir?.byId && typeof dir.byId === 'object' ? dir.byId : null;

    if (byId) {
      const allEntries = [];
      liveDirectoryMap.clear();
      liveDirectoryPopulated = true;
      for (const [id, entry] of Object.entries(byId)) {
        if (!SAFE_ID_RE.test(id)) continue;
        const normalized = {
          id,
          title: String(entry?.title || '').trim(),
          projectName: String(entry?.projectName || '').trim(),
          archived: Boolean(entry?.archived),
          updatedAt: positiveMs(entry?.updatedAtMs, 0),
          createdAt: extractCreatedAtMs(summaries?.[id]),
          href: `/c/${encodeURIComponent(id)}`
        };
        liveDirectoryMap.set(id, normalized);
        allEntries.push(normalized);
      }

      // One-time baseline initialization: existing old conversations default to done=true
      if (!state.baselineInitialized) {
        if (allEntries.length > 0 && !baselineInFlight) {
          baselineInFlight = true;
          const baselineAt = Date.now();
          void callHost('initBaseline', { entries: allEntries, baselineAt }).then(reply => {
            baselineInFlight = false;
            if (reply?.state) applyState(reply.state);
          });
        }
        return false;
      }

      if (!force && now - lastDirSyncAt < 80) {
        return false;
      }
      lastDirSyncAt = now;

      const changedEntries = [];
      let visualChanged = false;
      let orderOrListChanged = false;

      const shouldReopen = (prev, incomingUpdatedAt, archived) => {
        if (!prev || !prev.done || archived || !(incomingUpdatedAt > 0)) return false;
        if (prev.updatedAt > 0) return incomingUpdatedAt > prev.updatedAt;
        return state.baselineAt > 0 && incomingUpdatedAt > state.baselineAt;
      };

      for (const entry of allEntries) {
        const prev = state.records[entry.id];
        if (!prev) {
          const updatedAfterBaseline = Boolean(state.baselineAt > 0 && entry.updatedAt > state.baselineAt);
          const isOld = Boolean(
            state.baselineInitialized
            && state.baselineAt > 0
            && entry.createdAt > 0
            && entry.createdAt <= state.baselineAt
            && !updatedAfterBaseline
          );
          state.records[entry.id] = normalizeRecord(
            { ...entry, done: isOld, pinned: false, pinnedAt: 0 },
            { defaultDone: isOld, defaultPinned: false }
          );
          changedEntries.push(entry);
          if (!isOld && !entry.archived) {
            visualChanged = true;
            orderOrListChanged = true;
          }
          continue;
        }
        let dirty = false;
        const next = { ...prev };
        if (entry.title && entry.title !== entry.id && entry.title !== prev.title) {
          next.title = entry.title;
          dirty = true;
          if (!prev.done) visualChanged = true;
        }
        if (entry.projectName && entry.projectName !== prev.projectName) {
          next.projectName = entry.projectName;
          dirty = true;
          if (!prev.done) visualChanged = true;
        }
        if (entry.updatedAt > (prev.updatedAt || 0)) {
          next.updatedAt = entry.updatedAt;
          dirty = true;
        }
        if (shouldReopen(prev, entry.updatedAt, Boolean(entry.archived))) {
          next.done = false;
          dirty = true;
          visualChanged = true;
          orderOrListChanged = true;
        }
        if (entry.createdAt > 0 && !prev.createdAt) {
          next.createdAt = entry.createdAt;
          dirty = true;
          if (!prev.done) orderOrListChanged = true;
        }
        if (dirty) {
          state.records[entry.id] = next;
          changedEntries.push(entry);
        }
      }

      if (changedEntries.length > 0) {
        queueDirectorySync(changedEntries);
      }

      const nextSig = stateSignature();
      if (nextSig !== lastRenderedSig) {
        if (orderOrListChanged || !sidebarSection) {
          renderSidebarSection();
        } else {
          // Fast in-place title update when list ordering did not change
          for (const entry of changedEntries) {
            const link = sidebarSection.querySelector?.(`.ptmod-focus-group-item[data-conversation-id="${entry.id}"]`);
            if (link && entry.title) {
              const titleEl = link.querySelector?.('.ptmod-focus-group-title');
              if (titleEl && titleEl.textContent !== entry.title) titleEl.textContent = entry.title;
            }
          }
          lastRenderedSig = nextSig;
        }
        return true;
      }
      return visualChanged;
    }

    // Fallback when __agyNativeAdapter is unavailable (DOM-only mode / standalone tests)
    if (!allowDom) return false;
    if (!force && now - lastDomMetaAt < 800) return false;
    lastDomMetaAt = now;

    if (!state.baselineInitialized && now - mountedAt > 3000 && !baselineInFlight) {
      const domRows = doc.querySelectorAll?.('[data-testid="conversation-row-sidebar"][data-cascade-id]') || [];
      if (domRows.length > 0) {
        const entries = [];
        for (const row of domRows) {
          const id = String(row.getAttribute?.('data-cascade-id') || '').trim();
          if (!SAFE_ID_RE.test(id)) continue;
          entries.push({
            id,
            title: findCleanTitle(row) || id,
            projectName: findProjectName(row),
            updatedAt: 0,
            createdAt: 0
          });
        }
        if (entries.length > 0) {
          baselineInFlight = true;
          void callHost('initBaseline', { entries, baselineAt: now }).then(reply => {
            baselineInFlight = false;
            if (reply?.state) applyState(reply.state);
          });
          return false;
        }
      }
    }

    const domUpdates = [];
    let changedAny = false;
    for (const item of getVisibleItems()) {
      const row = doc.querySelector?.(`[data-testid="conversation-row-sidebar"][data-cascade-id="${item.id}"]`);
      if (!row) continue;
      const domTitle = findCleanTitle(row);
      const domProject = findProjectName(row);
      if ((domTitle && domTitle !== item.title) || (domProject && domProject !== item.projectName)) {
        const nextTitle = domTitle || item.title;
        const nextProject = domProject || item.projectName;
        state.records[item.id] = { ...item, title: nextTitle, projectName: nextProject };
        domUpdates.push({ id: item.id, title: nextTitle, projectName: nextProject });
        changedAny = true;
        const link = sidebarSection?.querySelector?.(`.ptmod-focus-group-item[data-conversation-id="${item.id}"]`);
        if (link) {
          const titleEl = link.querySelector?.('.ptmod-focus-group-title');
          if (titleEl && titleEl.textContent !== nextTitle) titleEl.textContent = nextTitle;
        }
      }
    }
    if (changedAny) {
      lastRenderedSig = stateSignature();
      queueDirectorySync(domUpdates);
      return true;
    }
    return false;
  };

  const runStoreSync = () => {
    if (disposed) return;
    updateActiveHighlight();
    syncDirectoryFromHost({ allowDom: false, force: true });
    syncItemStatuses();
  };

  const ensureRouterSubscription = () => {
    if (disposed || routerUnsub) return;
    try {
      const subscribe = globalThis.__agyNativeAdapter?.router?.()?.subscribe;
      if (typeof subscribe !== 'function') return;
      const unsub = subscribe('onResolved', () => {
        if (disposed) return;
        updateActiveHighlight();
        syncItemStatuses();
      });
      if (typeof unsub === 'function') routerUnsub = unsub;
    } catch {}
  };

  const ensureStoreSubscription = () => {
    if (disposed || storeUnsub) return;
    const subscribe = globalThis.__agyNativeAdapter?.subscribeStore;
    if (typeof subscribe !== 'function') return;
    try {
      const unsub = subscribe(() => {
        if (disposed) return;
        if (storeCooling) {
          storeDirtyWhileCooling = true;
          return;
        }
        storeCooling = true;
        storeDirtyWhileCooling = false;
        scheduleTimer(() => {
          runStoreSync();
          storeDebounceTimer = scheduleTimer(() => {
            storeDebounceTimer = null;
            storeCooling = false;
            if (storeDirtyWhileCooling && !disposed) {
              storeDirtyWhileCooling = false;
              runStoreSync();
            }
          }, 80);
        }, 16);
      });
      if (typeof unsub === 'function') storeUnsub = unsub;
    } catch {}
  };

  const closeCustomMenu = () => {
    if (activeMenuCleanup) {
      const fn = activeMenuCleanup;
      activeMenuCleanup = null;
      fn();
    }
  };

  const closeNotePopover = () => {
    cancelNoteTimers();
    activeNoteAnchor = null;
    if (activeNotePopoverCleanup) {
      const fn = activeNotePopoverCleanup;
      activeNotePopoverCleanup = null;
      fn();
    }
  };

  const closeNoteDialog = () => {
    if (activeDialogCleanup) {
      const fn = activeDialogCleanup;
      activeDialogCleanup = null;
      fn();
    }
  };

  const dismissOpenMenu = menu => {
    closeCustomMenu();
    try {
      const esc = typeof KeyboardEvent === 'function'
        ? new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        : { type: 'keydown', key: 'Escape', bubbles: true, cancelable: true };
      menu?.dispatchEvent?.(esc);
      doc?.dispatchEvent?.(esc);
    } catch {}
  };

  const applyState = nextState => {
    state = normalizeState(nextState);
    const sig = stateSignature();
    if (sig !== lastRenderedSig) {
      renderSidebarSection();
    } else {
      updateActiveHighlight();
      syncItemStatuses();
    }
  };

  const getLatestKnownUpdatedAt = id => {
    const liveMapTs = liveDirectoryMap.get(id)?.updatedAt || 0;
    let adapterTs = 0;
    try {
      const adapter = globalThis.__agyNativeAdapter;
      const rawState = adapter?.store?.()?.getState?.();
      const byId = adapter?.conversationDirectory?.(rawState)?.byId;
      adapterTs = positiveMs(byId?.[id]?.updatedAtMs, 0);
    } catch {}
    return Math.max(liveMapTs, adapterTs);
  };

  const mutate = async (method, params = {}) => {
    const now = Date.now();
    let rpcParams = params;
    if (method === 'setDone' && params?.id) {
      const prev = getRecord(params.id);
      const nextDone = Boolean(params.done);
      const freshestUpdatedAt = Math.max(
        prev?.updatedAt || 0,
        positiveMs(params.updatedAt, 0),
        getLatestKnownUpdatedAt(params.id)
      );
      if (nextDone) dirSyncPending.delete(params.id);
      rpcParams = freshestUpdatedAt > 0 ? { ...params, updatedAt: freshestUpdatedAt } : params;
      state.records[params.id] = normalizeRecord(
        {
          ...(prev || {}),
          ...rpcParams,
          id: params.id,
          done: nextDone,
          waitingOther: nextDone ? false : Boolean(prev?.waitingOther),
          updatedAt: freshestUpdatedAt || now
        },
        { defaultDone: nextDone, defaultPinned: prev?.pinned || false }
      );
      renderSidebarSection();
    } else if (method === 'setWaitingOther' && params?.id) {
      const prev = getRecord(params.id);
      const nextWaiting = Boolean(params.waitingOther);
      const nextDone = nextWaiting ? false : (prev ? prev.done : true);
      const freshestUpdatedAt = Math.max(
        prev?.updatedAt || 0,
        positiveMs(params.updatedAt, 0),
        getLatestKnownUpdatedAt(params.id)
      );
      rpcParams = freshestUpdatedAt > 0 ? { ...params, updatedAt: freshestUpdatedAt } : params;
      state.records[params.id] = normalizeRecord(
        {
          ...(prev || {}),
          ...rpcParams,
          id: params.id,
          waitingOther: nextWaiting,
          done: nextDone,
          updatedAt: freshestUpdatedAt || now
        },
        { defaultDone: nextDone, defaultPinned: prev?.pinned || false }
      );
      renderSidebarSection();
    } else if (method === 'toggleWaitingOther' && params?.id) {
      const prev = getRecord(params.id);
      const nextWaiting = !(prev && !prev.done && prev.waitingOther);
      return mutate('setWaitingOther', { ...params, waitingOther: nextWaiting });
    } else if (method === 'toggleDone' && params?.id) {
      const nextDone = !isRecordDone(params.id);
      return mutate('setDone', { ...params, done: nextDone });
    } else if (method === 'setPinned' && params?.id) {
      const prev = getRecord(params.id);
      const nextPinned = Boolean(params.pinned);
      const nextDone = nextPinned ? false : (prev ? prev.done : true);
      const freshestUpdatedAt = Math.max(
        prev?.updatedAt || 0,
        positiveMs(params.updatedAt, 0),
        getLatestKnownUpdatedAt(params.id)
      );
      rpcParams = freshestUpdatedAt > 0 ? { ...params, updatedAt: freshestUpdatedAt } : params;
      state.records[params.id] = normalizeRecord(
        {
          ...(prev || {}),
          ...rpcParams,
          id: params.id,
          pinned: nextPinned,
          pinnedAt: nextPinned ? (prev?.pinned && prev?.pinnedAt ? prev.pinnedAt : now) : 0,
          done: nextDone,
          updatedAt: freshestUpdatedAt || now
        },
        { defaultDone: nextDone, defaultPinned: nextPinned }
      );
      renderSidebarSection();
    } else if (method === 'togglePinned' && params?.id) {
      const nextPinned = !isRecordPinnedActive(params.id);
      return mutate('setPinned', { ...params, pinned: nextPinned });
    } else if (method === 'setNote' && params?.id) {
      const prev = getRecord(params.id);
      const nextNote = typeof params.note === 'string' ? params.note.replace(/\r\n?/g, '\n').trim() : '';
      if (prev) {
        state.records[params.id] = { ...prev, note: nextNote };
      } else {
        state.records[params.id] = normalizeRecord({ id: params.id, note: nextNote, done: false });
      }
      renderSidebarSection();
    } else if (method === 'setPriority' && params?.id) {
      const prev = getRecord(params.id);
      const nextPriority = sanitizePriority(params.priority);
      if (prev) {
        state.records[params.id] = { ...prev, priority: nextPriority };
      } else {
        state.records[params.id] = normalizeRecord({ id: params.id, priority: nextPriority, done: false });
      }
      renderSidebarSection();
    } else if (method === 'setCategory' && params?.id) {
      const prev = getRecord(params.id);
      const nextCategory = sanitizeCategory(params.category);
      if (prev) {
        state.records[params.id] = { ...prev, category: nextCategory };
      } else {
        state.records[params.id] = normalizeRecord({ id: params.id, category: nextCategory, done: false });
      }
      renderSidebarSection();
    } else if (method === 'setCollapsed') {
      state.collapsed = Boolean(params.collapsed);
      renderSidebarSection();
    }

    const reply = await callHost(method, rpcParams);
    if (reply?.state) {
      applyState(reply.state);
    }
    return reply;
  };

  const showNotePopover = (anchorEl, fullNote) => {
    const text = typeof fullNote === 'string' ? fullNote.trim() : '';
    if (!text || !doc?.body) return;
    closeNotePopover();
    activeNoteAnchor = anchorEl;

    const pop = doc.createElement('div');
    pop.setAttribute('role', 'tooltip');
    pop.setAttribute(SIDEBAR_ROOT_ATTR, 'note-popover');
    pop.setAttribute('data-testid', 'ptmod-focus-group-note-popover');
    pop.className = 'ptmod-focus-group-note-popover';
    pop.textContent = text;

    const vw = win?.innerWidth || 1280;
    const vh = win?.innerHeight || 800;
    const anchorRect = typeof anchorEl?.getBoundingClientRect === 'function' ? anchorEl.getBoundingClientRect() : null;
    const sectionRect = typeof sidebarSection?.getBoundingClientRect === 'function' ? sidebarSection.getBoundingClientRect() : null;
    if (anchorRect) {
      const rightEdge = Math.max(anchorRect.right || 0, sectionRect?.right || 0);
      if (rightEdge > 0 && rightEdge + 220 <= vw) {
        pop.style.left = `${Math.round(rightEdge + 8)}px`;
        pop.style.top = `${Math.max(8, Math.min(vh - 140, Math.round(anchorRect.top || 8)))}px`;
      } else {
        pop.style.left = `${Math.max(8, Math.min(vw - 260, Math.round(anchorRect.left || 8)))}px`;
        pop.style.top = `${Math.max(8, Math.min(vh - 120, Math.round((anchorRect.bottom || 8) + 6)))}px`;
      }
    } else {
      pop.style.left = '240px';
      pop.style.top = '120px';
    }

    const onPopEnter = () => {
      if (noteHideTimer) {
        clearTimeout(noteHideTimer);
        timers.delete(noteHideTimer);
        noteHideTimer = null;
      }
    };
    const onPopLeave = () => {
      if (noteHideTimer) {
        clearTimeout(noteHideTimer);
        timers.delete(noteHideTimer);
      }
      noteHideTimer = scheduleTimer(() => {
        noteHideTimer = null;
        closeNotePopover();
      }, 140);
    };
    const onKeyDown = event => {
      if (event.key === 'Escape') closeNotePopover();
    };
    const onOutsidePointer = event => {
      if (!pop.contains?.(event.target) && event.target !== anchorEl) closeNotePopover();
    };

    pop.addEventListener('pointerenter', onPopEnter);
    pop.addEventListener('mouseenter', onPopEnter);
    pop.addEventListener('pointerleave', onPopLeave);
    pop.addEventListener('mouseleave', onPopLeave);
    doc.addEventListener?.('keydown', onKeyDown, true);
    doc.addEventListener?.('pointerdown', onOutsidePointer, true);
    win?.addEventListener?.('scroll', closeNotePopover, true);
    win?.addEventListener?.('resize', closeNotePopover);
    win?.addEventListener?.('blur', closeNotePopover);

    doc.body.appendChild(pop);

    activeNotePopoverCleanup = () => {
      pop.removeEventListener?.('pointerenter', onPopEnter);
      pop.removeEventListener?.('mouseenter', onPopEnter);
      pop.removeEventListener?.('pointerleave', onPopLeave);
      pop.removeEventListener?.('mouseleave', onPopLeave);
      doc.removeEventListener?.('keydown', onKeyDown, true);
      doc.removeEventListener?.('pointerdown', onOutsidePointer, true);
      win?.removeEventListener?.('scroll', closeNotePopover, true);
      win?.removeEventListener?.('resize', closeNotePopover);
      win?.removeEventListener?.('blur', closeNotePopover);
      pop.remove?.();
    };
  };

  const openNoteDialog = item => {
    if (!item?.id || !doc?.body) return;
    closeCustomMenu();
    closeNotePopover();
    closeNoteDialog();

    const stored = getRecord(item.id) || item;
    const initialNote = typeof stored.note === 'string' ? stored.note : '';

    const backdrop = doc.createElement('div');
    backdrop.className = 'ptmod-focus-group-dialog-backdrop';
    backdrop.setAttribute(SIDEBAR_ROOT_ATTR, 'note-dialog');
    backdrop.setAttribute('data-testid', 'ptmod-focus-group-note-dialog');

    const dialog = doc.createElement('div');
    dialog.className = 'ptmod-focus-group-dialog';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', initialNote ? '编辑备注' : '添加备注');

    const title = doc.createElement('div');
    title.className = 'ptmod-focus-group-dialog-title';
    title.textContent = initialNote ? '编辑备注' : '添加备注';

    const sub = doc.createElement('div');
    sub.className = 'ptmod-focus-group-dialog-sub';
    sub.textContent = stored.title || stored.id;

    const textarea = doc.createElement('textarea');
    textarea.className = 'ptmod-focus-group-dialog-textarea';
    textarea.setAttribute('data-testid', 'ptmod-focus-group-note-input');
    textarea.setAttribute('placeholder', '输入副标题备注（Enter 保存，Shift+Enter 换行）');
    textarea.setAttribute('maxlength', '1000');
    textarea.setAttribute('rows', '3');
    textarea.value = initialNote;

    const actions = doc.createElement('div');
    actions.className = 'ptmod-focus-group-dialog-actions';

    const save = value => {
      closeNoteDialog();
      void mutate('setNote', { id: stored.id, note: value });
    };

    if (initialNote) {
      const clearBtn = doc.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'ptmod-focus-group-dialog-btn';
      clearBtn.setAttribute('data-variant', 'ghost');
      clearBtn.setAttribute('data-testid', 'ptmod-focus-group-note-clear');
      clearBtn.textContent = '清空';
      clearBtn.addEventListener('click', () => save(''));
      actions.appendChild(clearBtn);
    }

    const cancelBtn = doc.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'ptmod-focus-group-dialog-btn';
    cancelBtn.setAttribute('data-testid', 'ptmod-focus-group-note-cancel');
    cancelBtn.textContent = '取消';
    cancelBtn.addEventListener('click', closeNoteDialog);

    const saveBtn = doc.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'ptmod-focus-group-dialog-btn';
    saveBtn.setAttribute('data-variant', 'primary');
    saveBtn.setAttribute('data-testid', 'ptmod-focus-group-note-save');
    saveBtn.textContent = '保存';
    saveBtn.addEventListener('click', () => save(textarea.value));

    actions.appendChild(cancelBtn);
    actions.appendChild(saveBtn);

    dialog.appendChild(title);
    dialog.appendChild(sub);
    dialog.appendChild(textarea);
    dialog.appendChild(actions);
    backdrop.appendChild(dialog);

    const onBackdropClick = event => {
      if (event.target === backdrop) closeNoteDialog();
    };
    const onTextareaKey = event => {
      if (event.key === 'Escape') {
        event.preventDefault?.();
        event.stopPropagation?.();
        closeNoteDialog();
      } else if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault?.();
        event.stopPropagation?.();
        save(textarea.value);
      }
    };
    const onGlobalEscape = event => {
      if (event.key === 'Escape') {
        event.preventDefault?.();
        event.stopPropagation?.();
        closeNoteDialog();
      }
    };

    backdrop.addEventListener('click', onBackdropClick);
    textarea.addEventListener('keydown', onTextareaKey);
    doc.addEventListener?.('keydown', onGlobalEscape, true);

    doc.body.appendChild(backdrop);
    try { textarea.focus?.(); textarea.select?.(); } catch {}

    activeDialogCleanup = () => {
      backdrop.removeEventListener?.('click', onBackdropClick);
      textarea.removeEventListener?.('keydown', onTextareaKey);
      doc.removeEventListener?.('keydown', onGlobalEscape, true);
      backdrop.remove?.();
    };
  };

  const isConversationUnread = id => {
    if (!id) return false;
    try {
      const adapter = globalThis.__agyNativeAdapter;
      const focused = typeof doc?.hasFocus === 'function' ? doc.hasFocus() : true;
      const summary = adapter?.conversationSummary?.(id, currentConversationId(), focused);
      if (summary?.status === 'unread' || summary?.markedAsUnread) return true;
      const unreadList = adapter?.unreadConversations?.(currentConversationId(), focused);
      if (Array.isArray(unreadList) && unreadList.some(entry => entry?.id === id)) return true;
    } catch {}
    const link = sidebarSection?.querySelector?.(`.ptmod-focus-group-item[data-conversation-id="${id}"]`);
    return link?.getAttribute?.('data-status') === 'unread';
  };

  const setConversationUnread = async (id, nextUnread) => {
    if (!id) return;
    try {
      await globalThis.__agyNativeAdapter?.setConversationUnread?.(id, Boolean(nextUnread));
    } catch {}
    syncItemStatuses(true);
    scheduleTimer(() => syncItemStatuses(true), 180);
  };

  const openCustomMenu = ({ x, y, conv, isOwnItem }) => {
    closeCustomMenu();
    closeNotePopover();
    if (!doc?.body) return;
    const menu = doc.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.setAttribute(SIDEBAR_ROOT_ATTR, 'context-menu');
    menu.setAttribute('data-testid', 'ptmod-focus-group-context-menu');
    menu.className = 'ptmod-focus-group-menu';
    menu.style.left = `${Math.max(8, Math.min((win?.innerWidth || 1200) - 216, Number(x) || 0))}px`;
    menu.style.top = `${Math.max(8, Math.min((win?.innerHeight || 800) - 340, Number(y) || 0))}px`;

    const addItem = ({ id, label, icon, filled, active, onClick, testId }) => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      btn.className = 'ptmod-focus-group-menuitem';
      if (testId) btn.setAttribute('data-testid', testId);
      if (active) btn.setAttribute('data-ptmod-active', 'true');
      btn.setAttribute('data-ptmod-focus-action', id);
      const iconWrap = doc.createElement('span');
      iconWrap.className = 'ptmod-focus-group-menuitem-icon';
      iconWrap.appendChild(createSvgIcon(icon, 14, filled));
      const labelEl = doc.createElement('span');
      labelEl.className = 'ptmod-focus-group-menuitem-label';
      labelEl.textContent = label;
      btn.appendChild(iconWrap);
      btn.appendChild(labelEl);
      btn.addEventListener('click', event => {
        event.preventDefault?.();
        event.stopPropagation?.();
        closeCustomMenu();
        onClick();
      });
      menu.appendChild(btn);
    };

    const addSep = () => {
      const sep = doc.createElement('div');
      sep.className = 'ptmod-focus-group-sep';
      menu.appendChild(sep);
    };

    const storedItem = getRecord(conv.id) || conv;
    const pinnedActive = isRecordPinnedActive(conv.id);
    const done = isRecordDone(conv.id);

    addItem({
      id: 'toggle-pin',
      label: pinnedActive ? '取消重点关注置顶' : '重点关注置顶',
      icon: 'pin',
      filled: false,
      active: pinnedActive,
      testId: 'ptmod-focus-group-menu-pin',
      onClick: () => { void mutate('setPinned', { ...storedItem, id: conv.id, pinned: !pinnedActive }); }
    });
    addItem({
      id: 'toggle-done',
      label: done ? '加入事项跟进' : '标为已完成 (Done)',
      icon: 'check',
      testId: 'ptmod-focus-group-menu-done',
      onClick: () => { void mutate('setDone', { ...storedItem, id: conv.id, done: !done }); }
    });

    if (isOwnItem) {
      addItem({
        id: 'toggle-waiting-other',
        label: storedItem.waitingOther ? '取消等待他人处理' : '标为等待他人处理',
        icon: 'clock',
        active: Boolean(storedItem.waitingOther),
        testId: 'ptmod-focus-group-menu-waiting',
        onClick: () => { void mutate('setWaitingOther', { ...storedItem, id: conv.id, waitingOther: !storedItem.waitingOther }); }
      });
      addItem({
        id: 'edit-note',
        label: storedItem.note ? '编辑备注' : '添加备注',
        icon: 'edit',
        testId: 'ptmod-focus-group-menu-note',
        onClick: () => { openNoteDialog(storedItem); }
      });
      const unread = isConversationUnread(conv.id);
      addItem({
        id: 'toggle-unread',
        label: unread ? '标为已读' : '标为未读',
        icon: unread ? 'read' : 'unread',
        active: unread,
        testId: 'ptmod-focus-group-menu-unread',
        onClick: () => { void setConversationUnread(conv.id, !unread); }
      });

      const addPillRow = ({ label, options, current, onSelect }) => {
        const row = doc.createElement('div');
        row.className = 'ptmod-focus-group-menu-section';
        const lbl = doc.createElement('span');
        lbl.className = 'ptmod-focus-group-menu-row-label';
        lbl.textContent = label;
        const pills = doc.createElement('div');
        pills.className = 'ptmod-focus-group-menu-pills';
        for (const opt of options) {
          const pill = doc.createElement('button');
          pill.type = 'button';
          pill.className = 'ptmod-focus-group-pill';
          pill.setAttribute('data-testid', opt.testId);
          pill.setAttribute('data-selected', current === opt.value ? 'true' : 'false');
          if (opt.tone) pill.setAttribute('data-tone', opt.tone);
          if (opt.icon) pill.appendChild(createSvgIcon(opt.icon, 11, false));
          const txt = doc.createElement('span');
          txt.textContent = opt.label;
          pill.appendChild(txt);
          pill.addEventListener('click', event => {
            event.preventDefault?.();
            event.stopPropagation?.();
            closeCustomMenu();
            onSelect(opt.value);
          });
          pills.appendChild(pill);
        }
        row.appendChild(lbl);
        row.appendChild(pills);
        menu.appendChild(row);
      };

      addSep();
      addPillRow({
        label: '优先级',
        current: storedItem.priority || '',
        options: [
          { value: '', label: '无', testId: 'ptmod-focus-group-priority-none' },
          { value: 'high', label: '高', tone: 'high', testId: 'ptmod-focus-group-priority-high' },
          { value: 'medium', label: '中', tone: 'medium', testId: 'ptmod-focus-group-priority-medium' }
        ],
        onSelect: val => { void mutate('setPriority', { ...storedItem, id: conv.id, priority: val }); }
      });
      addPillRow({
        label: '分类',
        current: storedItem.category || '',
        options: [
          { value: '', label: '默认', testId: 'ptmod-focus-group-category-none' },
          { value: 'personal', label: '个人', tone: 'personal', icon: 'user', testId: 'ptmod-focus-group-category-personal' },
          { value: 'learning', label: '学习', tone: 'learning', icon: 'book', testId: 'ptmod-focus-group-category-learning' }
        ],
        onSelect: val => { void mutate('setCategory', { ...storedItem, id: conv.id, category: val }); }
      });

      addSep();
      addItem({
        id: 'open',
        label: '打开对话',
        icon: 'open',
        onClick: () => { void navigateToConversation(storedItem); }
      });
      addItem({
        id: 'copy-id',
        label: '复制会话 ID',
        icon: 'copy',
        onClick: () => { copyText(conv.id); }
      });
    }

    doc.body.appendChild(menu);

    const onOutsidePointer = event => {
      if (!menu.contains?.(event.target)) closeCustomMenu();
    };
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.preventDefault?.();
        event.stopPropagation?.();
        closeCustomMenu();
      }
    };
    doc.addEventListener?.('pointerdown', onOutsidePointer, true);
    doc.addEventListener?.('keydown', onKeyDown, true);
    win?.addEventListener?.('blur', closeCustomMenu);
    win?.addEventListener?.('resize', closeCustomMenu);

    activeMenuCleanup = () => {
      doc.removeEventListener?.('pointerdown', onOutsidePointer, true);
      doc.removeEventListener?.('keydown', onKeyDown, true);
      win?.removeEventListener?.('blur', closeCustomMenu);
      win?.removeEventListener?.('resize', closeCustomMenu);
      menu.remove?.();
    };
  };

  const resolveMenuTargetConversation = () => {
    if (pendingMenuConv && Date.now() - pendingMenuConv.at < 2000) {
      return pendingMenuConv;
    }
    const expandedBtns = doc.querySelectorAll?.(
      'button[aria-label="More options"][aria-expanded="true"], [data-testid="conversation-more-options-button"][aria-expanded="true"]'
    ) || [];
    for (const btn of expandedBtns) {
      const conv = extractConversationFromTarget(btn);
      if (conv) return conv;
    }
    return null;
  };

  const buildMenuItemButton = ({ menu, conv, testId, actionId, label, icon, filled, active, stateSig, onClick }) => {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.setAttribute('role', 'menuitem');
    btn.setAttribute(MENU_ITEM_ATTR, 'true');
    btn.setAttribute('data-ptmod-conv-id', conv.id);
    btn.setAttribute('data-ptmod-state-sig', stateSig);
    btn.setAttribute('data-ptmod-focus-action', actionId);
    if (active) btn.setAttribute('data-ptmod-active', 'true');
    btn.setAttribute('data-testid', testId);
    btn.className = 'ptmod-focus-group-menuitem';

    const iconWrap = doc.createElement('span');
    iconWrap.className = 'ptmod-focus-group-menuitem-icon';
    iconWrap.appendChild(createSvgIcon(icon, 14, filled));

    const labelEl = doc.createElement('span');
    labelEl.className = 'ptmod-focus-group-menuitem-label';
    labelEl.textContent = label;

    btn.appendChild(iconWrap);
    btn.appendChild(labelEl);

    btn.addEventListener('pointerdown', event => { event.stopPropagation?.(); });
    btn.addEventListener('mousedown', event => {
      event.preventDefault?.();
      event.stopPropagation?.();
    });
    btn.addEventListener('click', event => {
      event.preventDefault?.();
      event.stopPropagation?.();
      pendingMenuConv = null;
      stopMenuWatch();
      onClick();
      dismissOpenMenu(menu);
    });
    return btn;
  };

  const tryInjectIntoOpenMenus = () => {
    if (disposed) return false;
    const conv = resolveMenuTargetConversation();
    if (!conv) return false;
    const menus = doc.querySelectorAll?.('[data-testid="agy-conv-context-menu"], [role="menu"]') || [];
    let injectedAny = false;
    const pinnedActive = isRecordPinnedActive(conv.id);
    const done = isRecordDone(conv.id);
    const stateSig = `${pinnedActive ? 1 : 0}:${done ? 1 : 0}`;

    for (const menu of menus) {
      if (
        menu.closest?.(`[${SIDEBAR_ROOT_ATTR}="context-menu"]`)
        || menu.getAttribute?.('data-testid') === 'agy-conv-context-submenu'
        || menu.getAttribute?.('data-testid') === 'agy-file-context-menu'
        || menu.getAttribute?.('data-testid') === 'agy-media-context-menu'
      ) {
        continue;
      }

      const existing = [...(menu.querySelectorAll?.(`[${MENU_ITEM_ATTR}="true"]`) || [])];
      if (
        existing.length === 2
        && existing.every(el => el.getAttribute?.('data-ptmod-conv-id') === conv.id && el.getAttribute?.('data-ptmod-state-sig') === stateSig)
      ) {
        injectedAny = true;
        continue;
      }
      for (const el of existing) el.remove?.();

      const isPowertoolsConvMenu = menu.getAttribute?.('data-testid') === 'agy-conv-context-menu';
      const menuText = String(menu.textContent || '');
      const recentFromSidebar = Boolean(pendingMenuConv && Date.now() - pendingMenuConv.at < 1500);
      if (!isPowertoolsConvMenu && !CONVERSATION_MENU_TEXT_RE.test(menuText) && !recentFromSidebar) {
        continue;
      }

      const pinBtn = buildMenuItemButton({
        menu,
        conv,
        testId: 'ptmod-focus-group-menu-pin',
        actionId: 'toggle-pin',
        label: pinnedActive ? '取消重点关注置顶' : '重点关注置顶',
        icon: 'pin',
        filled: false,
        active: pinnedActive,
        stateSig,
        onClick: () => { void mutate('setPinned', { ...conv, pinned: !pinnedActive }); }
      });

      const doneBtn = buildMenuItemButton({
        menu,
        conv,
        testId: 'ptmod-focus-group-menu-done',
        actionId: 'toggle-done',
        label: done ? '加入事项跟进' : '标为已完成 (Done)',
        icon: 'check',
        filled: false,
        active: !done,
        stateSig,
        onClick: () => { void mutate('setDone', { ...conv, done: !done }); }
      });

      const items = [...(menu.querySelectorAll?.('[role="menuitem"]') || [])];
      const pinNative = items.find(el => PIN_ITEM_TEXT_RE.test(String(el.textContent || '').trim()));
      const insertAfter = (parent, ref, nodes) => {
        let cursor = ref ? ref.nextSibling : null;
        for (const n of nodes) {
          if (cursor) parent.insertBefore(n, cursor);
          else parent.appendChild(n);
        }
      };
      if (pinNative?.parentNode) {
        insertAfter(pinNative.parentNode, pinNative, [pinBtn, doneBtn]);
      } else if (items[0]?.parentNode) {
        items[0].parentNode.insertBefore(pinBtn, items[0]);
        items[0].parentNode.insertBefore(doneBtn, items[0]);
      } else if (menu.firstChild) {
        menu.insertBefore(pinBtn, menu.firstChild);
        menu.insertBefore(doneBtn, pinBtn.nextSibling || null);
      } else {
        menu.appendChild(pinBtn);
        menu.appendChild(doneBtn);
      }
      injectedAny = true;
    }

    if (injectedAny) {
      stopMenuWatch();
    }
    return injectedAny;
  };

  const updateActiveHighlight = overrideId => {
    if (!sidebarSection) return;
    const activeId = typeof overrideId === 'string' ? overrideId : currentConversationId();
    if (activeId === lastActiveId) return;
    lastActiveId = activeId;
    const links = sidebarSection.querySelectorAll?.('.ptmod-focus-group-item[data-conversation-id]') || [];
    for (const link of links) {
      if (activeId && link.getAttribute?.('data-conversation-id') === activeId) {
        link.setAttribute('aria-current', 'page');
      } else {
        link.removeAttribute?.('aria-current');
      }
    }
  };

  const renderSidebarSection = () => {
    if (!sidebarSection) return;
    const visibleItems = getVisibleItems();
    lastRenderedSig = stateSignature();
    lastActiveId = currentConversationId();
    lastStatusSig = '';
    while (sidebarSection.firstChild) {
      sidebarSection.removeChild(sidebarSection.firstChild);
    }

    const head = doc.createElement('div');
    head.className = 'ptmod-focus-group-head';

    const toggleBtn = doc.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'ptmod-focus-group-toggle';
    toggleBtn.setAttribute('aria-expanded', state.collapsed ? 'false' : 'true');
    toggleBtn.setAttribute('data-testid', 'ptmod-focus-group-toggle');
    toggleBtn.addEventListener('click', () => {
      void mutate('setCollapsed', { collapsed: !state.collapsed });
    });

    const iconWrap = doc.createElement('span');
    iconWrap.className = 'ptmod-focus-group-icon';
    iconWrap.setAttribute('data-testid', 'ptmod-focus-group-icon');
    iconWrap.appendChild(createSvgIcon('checklist', 15, false));

    const label = doc.createElement('span');
    label.className = 'ptmod-focus-group-label';
    label.textContent = state.groupTitle || '事项跟进';

    const chev = doc.createElement('span');
    chev.className = 'ptmod-focus-group-chev';
    chev.appendChild(createSvgIcon('chevron', 13, false));

    const total = visibleItems.length;
    let pinnedCount = 0;
    let highCount = 0;
    let mediumCount = 0;
    let waitingCount = 0;
    let personalCount = 0;
    let learningCount = 0;
    for (const item of visibleItems) {
      if (item.pinned) pinnedCount++;
      if (item.priority === 'high') highCount++;
      else if (item.priority === 'medium') mediumCount++;
      if (item.waitingOther) waitingCount++;
      if (item.category === 'personal') personalCount++;
      else if (item.category === 'learning') learningCount++;
    }
    const statsSummary = total === 0
      ? '暂无待跟进事项'
      : [
        `共 ${total} 条待跟进`,
        pinnedCount ? `置顶 ${pinnedCount}` : '',
        highCount ? `高优 ${highCount}` : '',
        mediumCount ? `中优 ${mediumCount}` : '',
        waitingCount ? `等待他人 ${waitingCount}` : '',
        personalCount ? `个人 ${personalCount}` : '',
        learningCount ? `学习 ${learningCount}` : ''
      ].filter(Boolean).join(' · ');

    const stats = doc.createElement('span');
    stats.className = 'ptmod-focus-group-stats';
    stats.setAttribute('data-testid', 'ptmod-focus-group-stats');
    stats.setAttribute('title', statsSummary);
    stats.setAttribute('aria-label', statsSummary);

    if (highCount > 0) {
      const highPill = doc.createElement('span');
      highPill.className = 'ptmod-focus-group-stat-pill';
      highPill.setAttribute('data-tone', 'high');
      highPill.setAttribute('data-testid', 'ptmod-focus-group-stat-high');
      const dot = doc.createElement('span');
      dot.className = 'ptmod-focus-group-stat-dot';
      dot.setAttribute('aria-hidden', 'true');
      highPill.appendChild(dot);
      const highText = doc.createElement('span');
      highText.textContent = String(highCount);
      highPill.appendChild(highText);
      stats.appendChild(highPill);
    }

    if (waitingCount > 0) {
      const waitingPill = doc.createElement('span');
      waitingPill.className = 'ptmod-focus-group-stat-pill';
      waitingPill.setAttribute('data-tone', 'waiting');
      waitingPill.setAttribute('data-testid', 'ptmod-focus-group-stat-waiting');
      waitingPill.appendChild(createSvgIcon('clock', 10, false));
      const waitingText = doc.createElement('span');
      waitingText.textContent = String(waitingCount);
      waitingPill.appendChild(waitingText);
      stats.appendChild(waitingPill);
    }

    const count = doc.createElement('span');
    count.className = 'ptmod-focus-group-count';
    count.setAttribute('data-testid', 'ptmod-focus-group-count');
    count.textContent = String(total);
    stats.appendChild(count);

    toggleBtn.appendChild(iconWrap);
    toggleBtn.appendChild(label);
    toggleBtn.appendChild(chev);
    toggleBtn.appendChild(stats);
    head.appendChild(toggleBtn);
    sidebarSection.appendChild(head);

    if (state.collapsed) return;

    const list = doc.createElement('div');
    list.className = 'ptmod-focus-group-list';
    list.setAttribute('role', 'list');
    list.setAttribute('data-testid', 'ptmod-focus-group-list');

    if (visibleItems.length === 0) {
      const empty = doc.createElement('div');
      empty.className = 'ptmod-focus-group-empty';
      empty.textContent = '暂无待跟进事项（新会话自动加入，右键旧会话可恢复）';
      list.appendChild(empty);
      sidebarSection.appendChild(list);
      return;
    }

    const activeId = lastActiveId;
    for (let i = 0; i < visibleItems.length; i++) {
      const item = visibleItems[i];
      const row = doc.createElement('div');
      row.className = 'ptmod-focus-group-row';
      row.setAttribute('role', 'listitem');
      row.setAttribute('data-conversation-id', item.id);

      const link = doc.createElement('a');
      link.className = 'ptmod-focus-group-item';
      link.href = item.href || `/c/${encodeURIComponent(item.id)}`;
      link.setAttribute('data-testid', 'ptmod-focus-group-item');
      link.setAttribute('data-conversation-id', item.id);
      link.setAttribute('data-pinned', item.pinned ? 'true' : 'false');
      link.setAttribute('data-waiting-other', item.waitingOther ? 'true' : 'false');
      link.setAttribute('data-priority', item.priority || 'none');
      link.setAttribute('data-category', item.category || 'none');
      link.setAttribute('data-has-note', item.note ? 'true' : 'false');
      link.setAttribute('data-status', 'idle');
      if (activeId && activeId === item.id) {
        link.setAttribute('aria-current', 'page');
      }
      link.addEventListener('click', event => {
        if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && (event.button === 0 || event.button === undefined)) {
          event.preventDefault?.();
          closeNotePopover();
          void navigateToConversation(item);
        }
      });

      const top = doc.createElement('div');
      top.className = 'ptmod-focus-group-top';

      const iconRail = doc.createElement('span');
      iconRail.className = 'ptmod-focus-group-icon-rail';
      iconRail.setAttribute('data-testid', 'ptmod-focus-group-icon-rail');

      if (item.category) {
        const catBadge = doc.createElement('span');
        catBadge.className = 'ptmod-focus-group-category-icon';
        catBadge.setAttribute('data-testid', 'ptmod-focus-group-category-icon');
        catBadge.setAttribute('data-category', item.category);
        catBadge.setAttribute('title', item.category === 'personal' ? '个人会话' : '学习提升');
        catBadge.appendChild(createSvgIcon(item.category === 'personal' ? 'user' : 'book', 12, false));
        iconRail.appendChild(catBadge);
      }

      if (item.waitingOther) {
        const waitBadge = doc.createElement('span');
        waitBadge.className = 'ptmod-focus-group-waiting-icon';
        waitBadge.setAttribute('data-testid', 'ptmod-focus-group-waiting-icon');
        waitBadge.setAttribute('title', '等待他人处理');
        waitBadge.appendChild(createSvgIcon('clock', 12, false));
        iconRail.appendChild(waitBadge);
      }

      if (iconRail.children.length === 0) {
        iconRail.setAttribute('aria-hidden', 'true');
      }

      const title = doc.createElement('span');
      title.className = 'ptmod-focus-group-title';
      title.textContent = item.title || item.id;

      const status = doc.createElement('span');
      status.className = 'ptmod-focus-group-status';

      top.appendChild(title);
      top.appendChild(status);
      link.appendChild(top);

      if (item.note) {
        const noteEl = doc.createElement('span');
        noteEl.className = 'ptmod-focus-group-note';
        noteEl.setAttribute('data-testid', 'ptmod-focus-group-note');
        noteEl.textContent = item.note.replace(/\s*\r?\n\s*/g, ' ');
        const onNoteEnter = () => {
          if (noteHideTimer) {
            clearTimeout(noteHideTimer);
            timers.delete(noteHideTimer);
            noteHideTimer = null;
          }
          if (activeNoteAnchor === noteEl) return;
          if (noteShowTimer) {
            clearTimeout(noteShowTimer);
            timers.delete(noteShowTimer);
          }
          noteShowTimer = scheduleTimer(() => {
            noteShowTimer = null;
            showNotePopover(noteEl, item.note);
          }, noteHoverDelayMs);
        };
        const onNoteLeave = () => {
          if (noteShowTimer) {
            clearTimeout(noteShowTimer);
            timers.delete(noteShowTimer);
            noteShowTimer = null;
          }
          if (activeNoteAnchor === noteEl) {
            if (noteHideTimer) {
              clearTimeout(noteHideTimer);
              timers.delete(noteHideTimer);
            }
            noteHideTimer = scheduleTimer(() => {
              noteHideTimer = null;
              closeNotePopover();
            }, 140);
          }
        };
        noteEl.addEventListener('pointerenter', onNoteEnter);
        noteEl.addEventListener('mouseenter', onNoteEnter);
        noteEl.addEventListener('pointerleave', onNoteLeave);
        noteEl.addEventListener('mouseleave', onNoteLeave);
        noteEl.addEventListener('dblclick', event => {
          event.preventDefault?.();
          event.stopPropagation?.();
          openNoteDialog(item);
        });
        link.appendChild(noteEl);
      }

      if (item.projectName) {
        const meta = doc.createElement('span');
        meta.className = 'ptmod-focus-group-meta';
        meta.appendChild(createSvgIcon('folder', 10, false));
        const proj = doc.createElement('span');
        proj.className = 'ptmod-focus-group-proj';
        proj.textContent = item.projectName;
        meta.appendChild(proj);
        link.appendChild(meta);
      }

      const actions = doc.createElement('div');
      actions.className = 'ptmod-focus-group-actions';

      const pinBtn = doc.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = 'ptmod-focus-group-action-btn';
      pinBtn.setAttribute('data-pinned', item.pinned ? 'true' : 'false');
      pinBtn.setAttribute('title', item.pinned ? '取消重点关注置顶' : '重点关注置顶');
      pinBtn.setAttribute('aria-label', item.pinned ? '取消重点关注置顶' : '重点关注置顶');
      pinBtn.setAttribute('data-testid', 'ptmod-focus-group-pin-btn');
      pinBtn.appendChild(createSvgIcon('pin', 12, false));
      pinBtn.addEventListener('click', event => {
        event.preventDefault?.();
        event.stopPropagation?.();
        closeNotePopover();
        const latest = getRecord(item.id) || item;
        void mutate('setPinned', { ...latest, pinned: !latest.pinned });
      });

      const waitingBtn = doc.createElement('button');
      waitingBtn.type = 'button';
      waitingBtn.className = 'ptmod-focus-group-action-btn';
      waitingBtn.setAttribute('data-waiting-other', item.waitingOther ? 'true' : 'false');
      waitingBtn.setAttribute('title', item.waitingOther ? '取消等待他人处理' : '标为等待他人处理');
      waitingBtn.setAttribute('aria-label', item.waitingOther ? '取消等待他人处理' : '标为等待他人处理');
      waitingBtn.setAttribute('data-testid', 'ptmod-focus-group-waiting-btn');
      waitingBtn.appendChild(createSvgIcon('clock', 12, false));
      waitingBtn.addEventListener('click', event => {
        event.preventDefault?.();
        event.stopPropagation?.();
        closeNotePopover();
        const latest = getRecord(item.id) || item;
        void mutate('setWaitingOther', { ...latest, waitingOther: !latest.waitingOther });
      });

      const doneBtn = doc.createElement('button');
      doneBtn.type = 'button';
      doneBtn.className = 'ptmod-focus-group-action-btn';
      doneBtn.setAttribute('title', '标为已完成 (Done)');
      doneBtn.setAttribute('aria-label', '标为已完成 (Done)');
      doneBtn.setAttribute('data-testid', 'ptmod-focus-group-done-btn');
      doneBtn.appendChild(createSvgIcon('check', 12, false));
      doneBtn.addEventListener('click', event => {
        event.preventDefault?.();
        event.stopPropagation?.();
        closeNotePopover();
        const latest = getRecord(item.id) || item;
        void mutate('setDone', { ...latest, done: true });
      });

      actions.appendChild(pinBtn);
      actions.appendChild(waitingBtn);
      actions.appendChild(doneBtn);

      row.appendChild(iconRail);
      row.appendChild(link);
      row.appendChild(actions);
      list.appendChild(row);

      if (item.pinned && visibleItems[i + 1] && !visibleItems[i + 1].pinned) {
        const divider = doc.createElement('div');
        divider.className = 'ptmod-focus-group-pin-divider';
        divider.setAttribute('role', 'separator');
        divider.setAttribute('data-testid', 'ptmod-focus-group-pin-divider');
        list.appendChild(divider);
      }
    }

    sidebarSection.appendChild(list);
    syncItemStatuses(true);
  };

  const resolveSidebarMountParent = () => {
    const navItems = doc.querySelector?.('[data-testid="sidebar-navigation-items"]');
    if (navItems) return navItems;
    const sidebar = doc.querySelector?.('[role="navigation"][aria-label="Sidebar"], aside, [data-testid="sidebar"]');
    return sidebar || null;
  };

  const syncSidebarMount = () => {
    if (disposed) return;
    ensureStyle();
    const parent = resolveSidebarMountParent();
    if (!parent) return;
    if (!sidebarSection) {
      sidebarSection = doc.createElement('section');
      sidebarSection.className = 'ptmod-focus-group';
      sidebarSection.setAttribute(SIDEBAR_ROOT_ATTR, 'sidebar');
      sidebarSection.setAttribute('data-testid', 'ptmod-focus-group-section');
      sidebarSection.setAttribute('aria-label', state.groupTitle || '事项跟进');
      renderSidebarSection();
    }
    if (sidebarSection.parentNode !== parent) {
      parent.appendChild(sidebarSection);
    }
    syncNativeGroupMetrics();
    updateActiveHighlight();
    ensureStoreSubscription();
    ensureRouterSubscription();
    syncDirectoryFromHost({ allowDom: true });
    syncItemStatuses();
  };

  const scheduleBurstMetaSync = () => {
    scheduleTimer(() => syncDirectoryFromHost({ allowDom: true, force: true }), 50);
    scheduleTimer(() => syncDirectoryFromHost({ allowDom: true, force: true }), 200);
    scheduleTimer(() => syncDirectoryFromHost({ allowDom: true, force: true }), 600);
  };

  const scheduleBurstStatusSync = () => {
    scheduleTimer(() => {
      updateActiveHighlight();
      syncItemStatuses();
    }, 30);
    scheduleTimer(() => {
      updateActiveHighlight();
      syncItemStatuses();
    }, 120);
    scheduleTimer(() => {
      updateActiveHighlight();
      syncItemStatuses();
    }, 300);
  };

  const onRouteOrFocusRefresh = () => {
    if (disposed) return;
    updateActiveHighlight();
    syncDirectoryFromHost({ allowDom: true });
    syncItemStatuses();
  };

  const onGlobalClick = event => {
    if (disposed) return;
    const target = event?.target;
    if (!target || typeof target.closest !== 'function') return;
    if (target.closest('a[href^="/c/"], [data-testid="conversation-row-sidebar"], .pt-run-item[data-conversation-id], .ptmod-focus-group-item')) {
      const clicked = extractConversationFromTarget(target);
      if (clicked?.id) updateActiveHighlight(clicked.id);
      scheduleBurstStatusSync();
      return;
    }
    if (target.closest('[data-testid="agy-conv-rename-dialog"] button')) {
      scheduleBurstMetaSync();
    }
  };

  const isRenameTarget = target => Boolean(
    target?.closest?.('[data-testid="inline-edit-input"], [data-testid="agy-conv-rename-dialog"]')
  );

  const onGlobalKeyDown = event => {
    if (disposed || event?.key !== 'Enter') return;
    if (isRenameTarget(event?.target)) {
      scheduleBurstMetaSync();
    }
  };

  const onGlobalFocusOut = event => {
    if (disposed) return;
    if (isRenameTarget(event?.target)) {
      scheduleBurstMetaSync();
    }
  };

  const startMenuWatch = () => {
    stopMenuWatch();
    if (tryInjectIntoOpenMenus()) return;
    if (typeof MutationObserver === 'function' && doc?.body) {
      menuObserver = new MutationObserver(() => {
        if (disposed || menuCheckScheduled) return;
        menuCheckScheduled = true;
        const run = () => {
          menuCheckScheduled = false;
          tryInjectIntoOpenMenus();
        };
        if (typeof win?.requestAnimationFrame === 'function') win.requestAnimationFrame(run);
        else scheduleTimer(run, 16);
      });
      menuObserver.observe(doc.body, { childList: true, subtree: true });
    }
    menuWatchTimer = scheduleTimer(() => {
      menuWatchTimer = null;
      stopMenuWatch();
    }, 1200);
    scheduleTimer(tryInjectIntoOpenMenus, 30);
    scheduleTimer(tryInjectIntoOpenMenus, 100);
  };

  const listenerOpts = abortController ? { capture: true, signal: abortController.signal } : true;

  const onContextMenu = event => {
    if (disposed) return;
    const conv = extractConversationFromTarget(event.target);
    if (!conv) return;
    if (conv.sourceKind === 'focus-group') {
      event.preventDefault?.();
      event.stopPropagation?.();
      openCustomMenu({ x: event.clientX, y: event.clientY, conv, isOwnItem: true });
      return;
    }
    pendingMenuConv = { ...conv, at: Date.now() };
    startMenuWatch();

    const powertoolsEnabled = Boolean(globalThis.__agyPowertools?.settings?.enabled);
    if (!powertoolsEnabled) {
      const row = event.target?.closest?.('.agy-sidebar-row, [data-testid="conversation-row-sidebar"]');
      const moreBtn = row?.querySelector?.('button[aria-label="More options"], [data-testid="conversation-more-options-button"]');
      event.preventDefault?.();
      event.stopPropagation?.();
      if (moreBtn) {
        if (moreBtn.getAttribute?.('aria-expanded') !== 'true') {
          moreBtn.click?.();
        }
        scheduleTimer(tryInjectIntoOpenMenus, 20);
      } else {
        openCustomMenu({ x: event.clientX, y: event.clientY, conv, isOwnItem: false });
      }
    }
  };

  const onPointerDown = event => {
    if (disposed) return;
    const moreBtn = event.target?.closest?.('button[aria-label="More options"], [data-testid="conversation-more-options-button"]');
    if (!moreBtn) return;
    const conv = extractConversationFromTarget(moreBtn);
    if (conv) {
      pendingMenuConv = { ...conv, at: Date.now() };
      startMenuWatch();
    }
  };

  win?.addEventListener?.('contextmenu', onContextMenu, listenerOpts);
  win?.addEventListener?.('pointerdown', onPointerDown, listenerOpts);
  win?.addEventListener?.('click', onGlobalClick, listenerOpts);
  win?.addEventListener?.('popstate', onRouteOrFocusRefresh, abortController ? { signal: abortController.signal } : false);
  win?.navigation?.addEventListener?.('currententrychange', onRouteOrFocusRefresh, abortController ? { signal: abortController.signal } : false);
  win?.addEventListener?.('focus', onRouteOrFocusRefresh, abortController ? { signal: abortController.signal } : false);
  doc?.addEventListener?.('visibilitychange', onRouteOrFocusRefresh, abortController ? { signal: abortController.signal } : false);
  doc?.addEventListener?.('keydown', onGlobalKeyDown, listenerOpts);
  doc?.addEventListener?.('focusout', onGlobalFocusOut, listenerOpts);

  syncSidebarMount();
  healthTimer = setInterval(() => {
    if (disposed) return;
    if (!sidebarSection || !sidebarSection.isConnected || !sidebarSection.parentNode) {
      syncSidebarMount();
    } else {
      syncNativeGroupMetrics();
      updateActiveHighlight();
      ensureStoreSubscription();
      ensureRouterSubscription();
      syncDirectoryFromHost({ allowDom: true });
      syncItemStatuses();
    }
  }, 500);
  healthTimer.unref?.();

  const dispose = () => {
    disposed = true;
    clearAllTimers();
    closeCustomMenu();
    closeNotePopover();
    closeNoteDialog();
    if (storeUnsub) {
      try { storeUnsub(); } catch {}
      storeUnsub = null;
    }
    if (routerUnsub) {
      try { routerUnsub(); } catch {}
      routerUnsub = null;
    }
    if (abortController) {
      abortController.abort();
    } else {
      win?.removeEventListener?.('contextmenu', onContextMenu, true);
      win?.removeEventListener?.('pointerdown', onPointerDown, true);
    }
    pendingRpc.clear();
    if (sidebarSection) {
      sidebarSection.remove?.();
      sidebarSection = null;
    }
    doc?.getElementById?.(STYLE_ID)?.remove?.();
    if (globalThis.__ptmodFocusGroup === api) {
      delete globalThis.__ptmodFocusGroup;
    }
  };

  const api = {
    version,
    dispose,
    _applyState: applyState,
    _onHostReply: onHostReply,
    getState: () => ({ ...state, items: getVisibleItems() }),
    syncSidebarMount,
    syncNativeGroupMetrics,
    syncItemStatuses,
    syncDirectoryFromHost,
    tryInjectIntoOpenMenus,
    extractConversationFromTarget
  };

  globalThis.__ptmodFocusGroup = api;
  return api;
}

export function buildRendererScript({
  version = '2.3.0',
  initialState = {},
  bindingName = '__ptmodFocusGroupHost'
} = {}) {
  const payload = JSON.stringify({ version, initialState, bindingName });
  return `(() => {
  try { globalThis.__ptmodFocusGroup?.dispose?.(); } catch {}
  const factory = ${createFocusGroupRenderer.toString()};
  return factory(document, window, ${payload});
})();`;
}
