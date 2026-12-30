import { readFileSync } from 'node:fs';
import { buildRendererScript } from './renderer-ui.js';

const HUB_TITLE_RE = /(?:(?:^| - |\(\d+\) )Antigravity(?:\s*(?:\([^)]+\)|\[[^\]]+\]))?|(?:\s|^)(?:\((?:SSH|WSL):\s*[^)]+\)|\[(?:SSH|WSL):\s*[^\]]+\]))$/;
const HUB_PATH_RE = /^\/(?:c\/[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}|powertools|customizations|automations)(?:\/|$)/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const BINDING_NAME = '__ptmodFocusGroupHost';

export function isHubTarget(target, { ignorePort = 0 } = {}) {
  if (!target || target.type !== 'page' || typeof target.url !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(target.url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) return false;
  if (ignorePort > 0 && Number(parsed.port || 0) === Number(ignorePort)) return false;
  const title = String(target.title || '');
  if (title.startsWith('DevTools')) return false;
  if (HUB_TITLE_RE.test(title)) return true;
  if (HUB_PATH_RE.test(parsed.pathname)) return true;
  return false;
}

function connectWebSocket(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const pending = new Map();
    const listeners = new Set();
    let seq = 0;

    const timer = setTimeout(() => {
      try { socket.close(); } catch {}
      reject(new Error('CDP websocket connect timeout'));
    }, 4000);

    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('CDP websocket unavailable'));
    });

    socket.addEventListener('close', () => {
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('CDP websocket closed'));
      }
      pending.clear();
    });

    socket.addEventListener('message', event => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      const p = pending.get(msg.id);
      if (p) {
        clearTimeout(p.timer);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
        else p.resolve(msg.result);
      } else {
        for (const listener of listeners) {
          try {
            listener(msg);
          } catch {}
        }
      }
    });

    socket.addEventListener('open', () => {
      clearTimeout(timer);
      resolve({
        socket,
        onEvent(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        send(method, params = {}) {
          if (socket.readyState !== WebSocket.OPEN) {
            return Promise.reject(new Error('CDP websocket closed'));
          }
          return new Promise((res, rej) => {
            const id = ++seq;
            const reqTimer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`${method} timeout`));
            }, 8000);
            pending.set(id, { resolve: res, reject: rej, timer: reqTimer });
            socket.send(JSON.stringify({ id, method, params }));
          });
        }
      });
    });
  });
}

export function createFocusGroupRpcHandler(store, broadcastState = () => {}) {
  return function handleRpc(method, params = {}) {
    if (method === 'getState') return { state: store.getState() };
    if (method === 'initBaseline') {
      const res = store.initBaseline(params);
      if (res.initialized) broadcastState(res.state);
      return res;
    }
    if (method === 'syncDirectory') {
      const res = store.syncDirectory(params);
      if (res.changed) broadcastState(res.state);
      return res;
    }
    if (method === 'setDone') {
      const res = store.setDone(params?.id, params?.done, params);
      if (res.updated) broadcastState(res.state);
      return res;
    }
    if (method === 'toggleDone') {
      const res = store.toggleDone(params);
      if (res.updated) broadcastState(res.state);
      return res;
    }
    if (method === 'setPinned') {
      const res = store.setPinned(params?.id, params?.pinned, params);
      if (res.updated) broadcastState(res.state);
      return res;
    }
    if (method === 'togglePinned') {
      const res = store.togglePinned(params);
      if (res.updated) broadcastState(res.state);
      return res;
    }
    if (method === 'setWaitingOther') {
      const res = store.setWaitingOther(params?.id, params?.waitingOther, params);
      if (res.updated) broadcastState(res.state);
      return res;
    }
    if (method === 'toggleWaitingOther') {
      const res = store.toggleWaitingOther(params);
      if (res.updated) broadcastState(res.state);
      return res;
    }
    if (method === 'add') {
      const res = store.add(params);
      if (res.added || res.updated) broadcastState(res.state);
      return res;
    }
    if (method === 'remove') {
      const res = store.remove(params?.id);
      if (res.removed) broadcastState(res.state);
      return res;
    }
    if (method === 'toggle') {
      const res = store.toggle(params);
      broadcastState(res.state);
      return res;
    }
    if (method === 'setNote') {
      const res = store.setNote(params?.id, params?.note);
      if (res.updated) broadcastState(res.state);
      return res;
    }
    if (method === 'setPriority') {
      const res = store.setPriority(params?.id, params?.priority, params);
      if (res.updated) broadcastState(res.state);
      return res;
    }
    if (method === 'setCategory') {
      const res = store.setCategory(params?.id, params?.category, params);
      if (res.updated) broadcastState(res.state);
      return res;
    }
    if (method === 'setCollapsed') {
      const res = store.setCollapsed(params?.collapsed);
      broadcastState(res.state);
      return res;
    }
    if (method === 'syncMetadata') {
      const res = store.syncMetadata(params?.entries);
      if (res.changed) broadcastState(res.state);
      return res;
    }
    if (method === 'clear') {
      const res = store.clear();
      broadcastState(res.state);
      return res;
    }
    return { error: `unknown-method:${String(method)}` };
  };
}

export function createCdpHost({
  store,
  version = '2.2.1',
  portFile,
  pollIntervalMs = 5000,
  sidecarWebPort = 0,
  onStatus = () => {},
  connect = connectWebSocket,
  readPort = file => readFileSync(file, 'utf8').split(/\r?\n/)[0],
  fetchTargets = async port => {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(4000)
    });
    if (!res.ok) throw new Error(`CDP HTTP ${res.status}`);
    return res.json();
  }
} = {}) {
  const clients = new Map();
  let stopped = false;
  let polling = false;
  let lastError = '';

  const broadcastState = nextState => {
    const expression = `try { globalThis.__ptmodFocusGroup?._applyState?.(${JSON.stringify(nextState)}); } catch {}`;
    for (const client of clients.values()) {
      void client.send('Runtime.evaluate', { expression }).catch(() => {});
    }
  };

  const handleRpc = createFocusGroupRpcHandler(store, broadcastState);

  const replyToClient = (client, contextId, reqId, payload) => {
    const expression = `try { globalThis.__ptmodFocusGroup?._onHostReply?.(${JSON.stringify(reqId)}, ${JSON.stringify(payload)}); } catch {}`;
    return client.send('Runtime.evaluate', { expression, contextId }).catch(() => {});
  };

  const injectSource = async client => {
    const source = buildRendererScript({
      version,
      initialState: store.getState(),
      bindingName: BINDING_NAME
    });
    if (client.scriptId) {
      const prevId = client.scriptId;
      client.scriptId = '';
      await client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: prevId }).catch(() => {});
    }
    await Promise.all([
      client.send('Page.addScriptToEvaluateOnNewDocument', { source }).then(res => {
        if (res?.identifier) client.scriptId = res.identifier;
      }),
      client.send('Runtime.evaluate', { expression: source })
    ]);
  };

  const attachTarget = async target => {
    if (!target.webSocketDebuggerUrl) return;
    const client = await connect(target.webSocketDebuggerUrl);
    client.endpoint = target.webSocketDebuggerUrl;
    client.targetId = target.id;
    client.onEvent(msg => {
      try {
        if (msg?.method !== 'Runtime.bindingCalled') return;
        if (msg.params?.name !== BINDING_NAME) return;
        let req;
        try {
          req = JSON.parse(msg.params.payload || '{}');
        } catch {
          return;
        }
        const reply = handleRpc(req.method, req.params);
        void replyToClient(client, msg.params.executionContextId, req.id, reply);
      } catch (err) {
        onStatus(`RPC error: ${err?.message || String(err)}`);
      }
    });
    client.socket?.addEventListener?.('close', () => {
      if (clients.get(target.id) === client) clients.delete(target.id);
    });
    await Promise.all([
      client.send('Runtime.addBinding', { name: BINDING_NAME }),
      client.send('Page.enable')
    ]);
    await injectSource(client);
    clients.set(target.id, client);
    onStatus(`Attached to Antigravity target ${target.id}`);
  };

  const poll = async () => {
    if (stopped || polling) return;
    polling = true;
    try {
      const rawPort = readPort(portFile);
      const port = Number(rawPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('DevToolsActivePort is invalid');
      }
      const targets = await fetchTargets(port);
      if (!Array.isArray(targets)) throw new Error('Invalid /json/list response');

      lastError = '';
      const activeIds = new Set();
      for (const target of targets) {
        if (stopped) return;
        if (!isHubTarget(target, { ignorePort: sidecarWebPort })) continue;
        activeIds.add(target.id);
        const existing = clients.get(target.id);
        if (!existing || existing.endpoint !== target.webSocketDebuggerUrl) {
          if (existing) {
            try { existing.socket?.close?.(); } catch {}
            clients.delete(target.id);
          }
          await attachTarget(target).catch(() => {});
        } else {
          const check = await existing.send('Runtime.evaluate', {
            expression: `Boolean(globalThis.__ptmodFocusGroup && globalThis.__ptmodFocusGroup.version === ${JSON.stringify(version)})`,
            returnByValue: true
          }).catch(() => null);
          if (check && check.result?.value === false) {
            await injectSource(existing).catch(() => {});
          }
        }
      }
      for (const [id, client] of clients.entries()) {
        if (!activeIds.has(id)) {
          try { client.socket?.close?.(); } catch {}
          clients.delete(id);
        }
      }
    } catch (err) {
      lastError = err?.message || String(err);
    } finally {
      polling = false;
    }
  };

  const timer = setInterval(() => { void poll(); }, pollIntervalMs);
  timer.unref?.();
  const initialPoll = poll();

  return {
    broadcastState,
    handleRpc,
    poll,
    ready: initialPoll,
    getStatus() {
      return {
        connected: clients.size > 0,
        windowCount: clients.size,
        portFile,
        lastError,
        itemCount: store.getState().items.length
      };
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      const tasks = [];
      for (const client of clients.values()) {
        if (client.scriptId) {
          tasks.push(client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: client.scriptId }).catch(() => {}));
        }
        tasks.push(client.send('Runtime.evaluate', { expression: 'try { globalThis.__ptmodFocusGroup?.dispose?.(); } catch {}' }).catch(() => {}));
      }
      await Promise.race([
        Promise.allSettled(tasks),
        new Promise(resolve => setTimeout(resolve, 1000))
      ]);
      for (const client of clients.values()) {
        try { client.socket?.close?.(); } catch {}
      }
      clients.clear();
    }
  };
}
