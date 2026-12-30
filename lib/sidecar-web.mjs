import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

function readJsonBody(req, maxBytes = 8192) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function renderStatusHtml({ version }) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>事项跟进</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      margin: 0;
      padding: 16px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: var(--background, #18181b);
      color: var(--foreground, #f4f4f5);
      font-size: 13px;
      line-height: 1.5;
    }
    .card {
      border: 1px solid var(--border, rgba(128,128,128,0.28));
      border-radius: 10px;
      background: var(--card, rgba(128,128,128,0.08));
      padding: 12px 14px;
      margin-bottom: 12px;
    }
    .title { font-weight: 600; font-size: 14px; margin: 0 0 6px; }
    .muted { color: var(--muted-foreground, #a1a1aa); font-size: 12px; }
    .list { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; }
    .row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 8px;
      border-radius: 6px;
      background: var(--secondary, rgba(128,128,128,0.12));
    }
    .row-info { display: flex; flex-direction: column; min-width: 0; gap: 2px; flex: 1; }
    .row-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .row-note { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: var(--muted-foreground, #a1a1aa); }
    .prio-high { color: #f87171; }
    .prio-medium { color: #facc15; }
    @media (prefers-color-scheme: light) {
      .prio-high { color: #dc2626; }
      .prio-medium { color: #ca8a04; }
    }
    .row-btns { display: inline-flex; gap: 4px; flex: none; }
    button {
      border: 1px solid var(--border, rgba(128,128,128,0.35));
      background: transparent;
      color: inherit;
      border-radius: 6px;
      padding: 3px 8px;
      font-size: 12px;
      cursor: pointer;
    }
    button:hover { background: var(--secondary, rgba(128,128,128,0.2)); }
    .actions { display: flex; justify-content: space-between; align-items: center; margin-top: 2px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="title">事项跟进 (v${String(version).replace(/[^0-9A-Za-z._-]/g, '')})</div>
    <div id="status" class="muted">正在读取状态...</div>
  </div>
  <div class="card">
    <div class="actions">
      <div id="activeTitle" class="title" style="margin:0">跟进中</div>
      <button id="clearBtn" type="button">全部标为已完成</button>
    </div>
    <div id="activeList" class="list"></div>
  </div>
  <div class="card">
    <div id="doneTitle" class="title">已完成</div>
    <div id="doneList" class="list"></div>
  </div>
  <script>
    (() => {
      const token = new URLSearchParams(location.search).get('token') || '';
      const headers = token ? { 'x-sidecar-token': token, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' };
      const statusEl = document.getElementById('status');
      const activeTitleEl = document.getElementById('activeTitle');
      const activeListEl = document.getElementById('activeList');
      const doneTitleEl = document.getElementById('doneTitle');
      const doneListEl = document.getElementById('doneList');
      const clearBtn = document.getElementById('clearBtn');

      const clearChildren = el => { while (el.firstChild) el.removeChild(el.firstChild); };

      const renderRow = (item, isDone) => {
        const row = document.createElement('div');
        row.className = 'row';
        const info = document.createElement('div');
        info.className = 'row-info';
        const catPrefix = item.category === 'personal' ? '👤 ' : (item.category === 'learning' ? '📖 ' : '');
        const prioClass = item.priority === 'high' ? ' prio-high' : (item.priority === 'medium' ? ' prio-medium' : '');
        const title = document.createElement('span');
        title.className = 'row-title' + (!item.note ? prioClass : '');
        title.textContent = catPrefix + (item.pinned && !isDone ? '📌 ' : '') + (item.waitingOther && !isDone ? '⏳ ' : '') + (item.title || item.id);
        info.appendChild(title);
        if (item.note) {
          const note = document.createElement('span');
          note.className = 'row-note' + prioClass;
          note.textContent = String(item.note).replace(/\s*\r?\n\s*/g, ' ');
          info.appendChild(note);
        }
        const btns = document.createElement('div');
        btns.className = 'row-btns';
        if (!isDone) {
          const pinBtn = document.createElement('button');
          pinBtn.type = 'button';
          pinBtn.textContent = item.pinned ? '取消置顶' : '置顶';
          pinBtn.addEventListener('click', async () => {
            const res = await fetch('/api/pin', { method: 'POST', headers, body: JSON.stringify({ id: item.id, pinned: !item.pinned }) });
            if (res.ok) render(await res.json());
          });
          const waitBtn = document.createElement('button');
          waitBtn.type = 'button';
          waitBtn.textContent = item.waitingOther ? '取消等他人' : '等他人';
          waitBtn.addEventListener('click', async () => {
            const res = await fetch('/api/waiting-other', { method: 'POST', headers, body: JSON.stringify({ id: item.id, waitingOther: !item.waitingOther }) });
            if (res.ok) render(await res.json());
          });
          const doneBtn = document.createElement('button');
          doneBtn.type = 'button';
          doneBtn.textContent = '完成';
          doneBtn.addEventListener('click', async () => {
            const res = await fetch('/api/done', { method: 'POST', headers, body: JSON.stringify({ id: item.id, done: true }) });
            if (res.ok) render(await res.json());
          });
          btns.appendChild(pinBtn);
          btns.appendChild(waitBtn);
          btns.appendChild(doneBtn);
        } else {
          const restoreBtn = document.createElement('button');
          restoreBtn.type = 'button';
          restoreBtn.textContent = '恢复跟进';
          restoreBtn.addEventListener('click', async () => {
            const res = await fetch('/api/done', { method: 'POST', headers, body: JSON.stringify({ id: item.id, done: false }) });
            if (res.ok) render(await res.json());
          });
          btns.appendChild(restoreBtn);
        }
        row.appendChild(info);
        row.appendChild(btns);
        return row;
      };

      const render = data => {
        const s = data.status || {};
        statusEl.textContent = s.connected
          ? '已接入 ' + s.windowCount + ' 个 Antigravity 窗口'
          : '等待 Antigravity 调试端口' + (s.lastError ? ' (' + s.lastError + ')' : '');

        const activeItems = (data.state && Array.isArray(data.state.items)) ? data.state.items : [];
        const records = (data.state && data.state.records && typeof data.state.records === 'object') ? Object.values(data.state.records) : [];
        const doneItems = records
          .filter(r => r && r.done)
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
          .slice(0, 50);

        activeTitleEl.textContent = '跟进中 (' + activeItems.length + ')';
        clearChildren(activeListEl);
        if (activeItems.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'muted';
          empty.textContent = '暂无待跟进事项。';
          activeListEl.appendChild(empty);
        } else {
          for (const item of activeItems) activeListEl.appendChild(renderRow(item, false));
        }

        doneTitleEl.textContent = '已完成 (' + records.filter(r => r && r.done).length + ')';
        clearChildren(doneListEl);
        if (doneItems.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'muted';
          empty.textContent = '暂无已完成会话。';
          doneListEl.appendChild(empty);
        } else {
          for (const item of doneItems) doneListEl.appendChild(renderRow(item, true));
        }
      };

      const load = async () => {
        const res = await fetch('/api/state', { headers });
        if (!res.ok) {
          statusEl.textContent = '鉴权失败 (' + res.status + ')';
          return;
        }
        render(await res.json());
      };

      clearBtn.addEventListener('click', async () => {
        const res = await fetch('/api/clear', { method: 'POST', headers, body: '{}' });
        if (res.ok) render(await res.json());
      });

      void load();
      setInterval(() => { void load(); }, 4000);
    })();
  </script>
</body>
</html>`;
}

export function startSidecarWebUi({
  port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0),
  token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  version = '2.0.0',
  store,
  getStatus,
  onMutate = () => {}
} = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve({ close: async () => {}, port: 0 });
  }
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  const authorized = (req, url) => {
    if (!cleanToken) return false;
    const rawHeader = req.headers['x-sidecar-token'];
    const provided = String((Array.isArray(rawHeader) ? rawHeader[0] : rawHeader) || url.searchParams.get('token') || '');
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(cleanToken, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderStatusHtml({ version }));
      return;
    }
    if (!authorized(req, url)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ state: store.getState(), status: getStatus?.() || {} }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/done') {
      const body = await readJsonBody(req).catch(() => ({}));
      const result = store.setDone(body?.id, Boolean(body?.done));
      if (result.updated) onMutate(result.state);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ state: result.state, status: getStatus?.() || {} }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/pin') {
      const body = await readJsonBody(req).catch(() => ({}));
      const result = store.setPinned(body?.id, Boolean(body?.pinned));
      if (result.updated) onMutate(result.state);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ state: result.state, status: getStatus?.() || {} }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/waiting-other') {
      const body = await readJsonBody(req).catch(() => ({}));
      const result = store.setWaitingOther(body?.id, Boolean(body?.waitingOther));
      if (result.updated) onMutate(result.state);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ state: result.state, status: getStatus?.() || {} }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/priority') {
      const body = await readJsonBody(req).catch(() => ({}));
      const result = store.setPriority(body?.id, body?.priority);
      if (result.updated) onMutate(result.state);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ state: result.state, status: getStatus?.() || {} }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/category') {
      const body = await readJsonBody(req).catch(() => ({}));
      const result = store.setCategory(body?.id, body?.category);
      if (result.updated) onMutate(result.state);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ state: result.state, status: getStatus?.() || {} }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/remove') {
      const body = await readJsonBody(req).catch(() => ({}));
      const result = store.remove(body?.id);
      if (result.removed) onMutate(result.state);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ state: result.state, status: getStatus?.() || {} }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/clear') {
      const result = store.clear();
      onMutate(result.state);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ state: result.state, status: getStatus?.() || {} }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'not-found' }));
  });

  return new Promise(resolve => {
    server.listen(port, '127.0.0.1', () => {
      resolve({
        port,
        close: () => new Promise(done => server.close(() => done()))
      });
    });
  });
}
