import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCdpHost, isHubTarget } from '../lib/cdp-host.mjs';
import { createFocusGroupRenderer } from '../lib/renderer-ui.js';
import { createFocusGroupStore, sortFollowUpItems } from '../lib/store.mjs';

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('createFocusGroupStore v2', () => {
  it('migrates v1 items to pinned active v2 records preserving notes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ptmod-fg-mig-'));
    try {
      writeFileSync(join(dir, 'focus-group.json'), JSON.stringify({
        schemaVersion: 1,
        collapsed: false,
        groupTitle: '重点关注',
        items: [
          { id: 'v1-chat', title: 'Legacy Focus', projectName: 'Alpha', note: 'Keep this note', href: '/c/v1-chat', addedAt: 1000 }
        ]
      }), 'utf8');

      const store = createFocusGroupStore({ dataDir: dir });
      const st = store.getState();
      assert.equal(st.schemaVersion, 2);
      assert.equal(st.groupTitle, '事项跟进');
      assert.equal(st.baselineInitialized, false);
      assert.equal(st.items.length, 1);
      assert.equal(st.items[0].id, 'v1-chat');
      assert.equal(st.items[0].done, false);
      assert.equal(st.items[0].pinned, true);
      assert.equal(st.items[0].note, 'Keep this note');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports baseline cutoff, new conversation default done=false, pinning, and updatedAt sorting', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ptmod-fg-store-'));
    try {
      const store = createFocusGroupStore({ dataDir: dir });
      // Pre-existing v1/added item
      store.add({ id: 'keep-me', title: 'Kept', note: 'Important', updatedAt: 100 });
      store.setPinned('keep-me', true);

      // One-time baseline marks existing other conversations done=true
      const base = store.initBaseline({
        baselineAt: 2000,
        entries: [
          { id: 'keep-me', title: 'Kept Renamed', updatedAt: 150, createdAt: 50 },
          { id: 'old-1', title: 'Old Chat 1', updatedAt: 1800, createdAt: 1000 },
          { id: 'old-2', title: 'Old Chat 2', updatedAt: 1900, createdAt: 1200 }
        ]
      });
      assert.equal(base.initialized, true);
      assert.equal(store.getRecord('old-1').done, true);
      assert.equal(store.getRecord('old-2').done, true);
      assert.equal(store.getRecord('keep-me').done, false);
      assert.equal(store.getRecord('keep-me').pinned, true);
      assert.equal(store.getRecord('keep-me').note, 'Important');
      assert.equal(store.getRecord('keep-me').title, 'Kept Renamed');

      // Calling initBaseline again is a no-op
      assert.equal(store.initBaseline({ baselineAt: 9999, entries: [] }).initialized, false);

      // Directory sync adds a new chat (done=false) and a lazily discovered old chat (done=true)
      store.syncDirectory({
        entries: [
          { id: 'new-1', title: 'New Chat 1', updatedAt: 3000, createdAt: 2500 },
          { id: 'new-2', title: 'New Chat 2', updatedAt: 4000, createdAt: 3500 },
          { id: 'late-old', title: 'Late Old', updatedAt: 1500, createdAt: 1500 }
        ]
      });
      assert.equal(store.getRecord('new-1').done, false);
      assert.equal(store.getRecord('new-2').done, false);
      assert.equal(store.getRecord('late-old').done, true);

      // Sort order: pinned first, then createdAt desc
      assert.deepEqual(store.getState().items.map(i => i.id), ['keep-me', 'new-2', 'new-1']);

      // Updating updatedAt on new-1 does NOT reorder it above new-2 (stable createdAt order)
      store.syncDirectory({ entries: [{ id: 'new-1', updatedAt: 5000 }] });
      assert.deepEqual(store.getState().items.map(i => i.id), ['keep-me', 'new-2', 'new-1']);

      // Pinning an old/done conversation brings it to visible pinned section sorted by createdAt desc
      store.setPinned('old-1', true, { updatedAt: 6000 });
      assert.equal(store.getRecord('old-1').done, false);
      assert.equal(store.getRecord('old-1').pinned, true);
      assert.deepEqual(store.getState().items.map(i => i.id), ['old-1', 'keep-me', 'new-2', 'new-1']);

      // Marking done hides item while preserving note and clearing waitingOther
      store.setNote('new-1', 'Follow up Friday');
      store.setWaitingOther('new-1', true);
      assert.equal(store.getRecord('new-1').waitingOther, true);
      store.setDone('new-1', true);
      assert.equal(store.has('new-1'), false);
      assert.equal(store.getRecord('new-1').done, true);
      assert.equal(store.getRecord('new-1').waitingOther, false);
      assert.equal(store.getRecord('new-1').note, 'Follow up Friday');

      // setWaitingOther(true) on a done chat reopens it to done=false
      store.setWaitingOther('new-1', true);
      assert.equal(store.getRecord('new-1').done, false);
      assert.equal(store.getRecord('new-1').waitingOther, true);
      store.setDone('new-1', true);
      assert.equal(store.getRecord('new-1').waitingOther, false);

      // setPriority & setCategory validate values and persist across done/reopen
      assert.equal(store.setPriority('new-1', 'high').updated, true);
      assert.equal(store.setPriority('new-1', 'invalid').priority, '');
      assert.equal(store.setCategory('new-1', 'learning').updated, true);
      assert.equal(store.setCategory('new-1', 'other').category, '');
      store.setCategory('new-1', 'learning');
      store.setPriority('new-1', 'medium');
      assert.equal(store.getRecord('new-1').priority, 'medium');
      assert.equal(store.getRecord('new-1').category, 'learning');

      // Same updatedAt keeps done=true; stale lower updatedAt never regresses; strictly newer updatedAt reopens to done=false
      store.setDone('new-1', true, { updatedAt: 100 });
      assert.equal(store.getRecord('new-1').updatedAt, 5000);
      store.syncDirectory({ entries: [{ id: 'new-1', updatedAt: 5000 }] });
      assert.equal(store.getRecord('new-1').done, true);
      store.syncDirectory({ entries: [{ id: 'new-1', updatedAt: 7000 }] });
      assert.equal(store.getRecord('new-1').done, false);
      assert.equal(store.getRecord('new-1').note, 'Follow up Friday');

      // Archived conversation with newer updatedAt stays done=true
      store.setDone('old-2', true);
      store.syncDirectory({ entries: [{ id: 'old-2', updatedAt: 8000, archived: true }] });
      assert.equal(store.getRecord('old-2').done, true);

      // Unseen old conversation updated AFTER baselineAt enters with done=false
      store.syncDirectory({ entries: [{ id: 'old-reopened', title: 'Old Updated', createdAt: 1000, updatedAt: 9000 }] });
      assert.equal(store.getRecord('old-reopened').done, false);

      // Reload persistence (pinned by createdAt desc: old-1=1000, keep-me=50; regular by createdAt desc: new-2=3500, new-1=2500, old-reopened=1000)
      const reloaded = createFocusGroupStore({ dataDir: dir });
      assert.deepEqual(reloaded.getState().items.map(i => i.id), ['old-1', 'keep-me', 'new-2', 'new-1', 'old-reopened']);
      assert.equal(reloaded.getRecord('new-1').note, 'Follow up Friday');

      // clear() marks all visible items done=true
      reloaded.clear();
      assert.equal(reloaded.getState().items.length, 0);
      assert.equal(reloaded.getRecord('keep-me').done, true);

      // Invalid ID rejected
      assert.equal(reloaded.setDone('bad id!', false).error, 'invalid-conversation-id');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sortFollowUpItems sorts pinned desc then createdAt desc', () => {
    const sorted = sortFollowUpItems([
      { id: 'a', pinned: false, createdAt: 300, updatedAt: 999 },
      { id: 'b', pinned: true, createdAt: 100, updatedAt: 999 },
      { id: 'c', pinned: false, createdAt: 500, updatedAt: 100 },
      { id: 'd', pinned: true, createdAt: 200, updatedAt: 100 }
    ]);
    assert.deepEqual(sorted.map(i => i.id), ['d', 'b', 'c', 'a']);
  });

  it('recovers gracefully from corrupt JSON', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ptmod-fg-corrupt-'));
    try {
      writeFileSync(join(dir, 'focus-group.json'), '{not valid json', 'utf8');
      const store = createFocusGroupStore({ dataDir: dir });
      assert.deepEqual(store.getState().items, []);
      assert.equal(store.add({ id: 'conv-ok', title: 'Recovered' }).added, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('isHubTarget', () => {
  it('matches Antigravity hub targets and rejects unrelated targets', () => {
    assert.equal(isHubTarget({ type: 'page', title: 'Antigravity', url: 'http://127.0.0.1:4321/' }), true);
    assert.equal(isHubTarget({ type: 'page', title: 'Chat', url: 'http://127.0.0.1:4321/c/conv-123' }), true);
    assert.equal(isHubTarget({ type: 'page', title: 'Plugins', url: 'http://localhost:4321/customizations' }), true);
    assert.equal(isHubTarget({ type: 'page', title: 'DevTools', url: 'http://127.0.0.1:4321/' }), false);
    assert.equal(isHubTarget({ type: 'page', title: 'Antigravity', url: 'http://127.0.0.1:9999/' }, { ignorePort: 9999 }), false);
    assert.equal(isHubTarget({ type: 'page', title: 'Antigravity', url: 'https://example.com/' }), false);
    assert.equal(isHubTarget({ type: 'iframe', title: 'Antigravity', url: 'http://127.0.0.1:4321/' }), false);
    assert.equal(isHubTarget({ type: 'page', title: 'Blank', url: 'about:blank' }), false);
  });
});

describe('Companion Mod compliance and static security scan', () => {
  it('has a valid plugin.json matching Agy Powertools rules', async () => {
    const manifestPath = join(PLUGIN_ROOT, 'plugin.json');
    const st = lstatSync(manifestPath);
    assert.equal(st.isSymbolicLink(), false);
    assert.equal(st.isFile(), true);
    assert.ok(st.size <= 32 * 1024);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.match(manifest.name, /^agy-powertools-mods-[a-z0-9][a-z0-9-]{0,47}$/);
    const ptCompanionPath = join(homedir(), '.gemini', 'config', 'plugins', 'agy-powertools', 'lib', 'companion-mods.mjs');
    if (existsSync(ptCompanionPath)) {
      const { isValidCompanionModId } = await import(pathToFileURL(ptCompanionPath).href);
      assert.equal(isValidCompanionModId(manifest.name), true);
    }
  });

  it('contains zero unsafe DOM/eval APIs or app.asar references in runtime code', () => {
    const scanFiles = [];
    const walk = dir => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'test' || entry.name === '.git') continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(?:mjs|js|cjs)$/.test(entry.name)) scanFiles.push(full);
      }
    };
    walk(PLUGIN_ROOT);
    assert.ok(scanFiles.length >= 5);
    const forbidden = [
      /\binnerHTML\b/,
      /\bouterHTML\b/,
      /\binsertAdjacentHTML\b/,
      /\beval\s*\(/,
      /\bnew\s+Function\b/,
      /\bapp\.asar\b/
    ];
    for (const file of scanFiles) {
      const src = readFileSync(file, 'utf8');
      for (const re of forbidden) {
        assert.equal(re.test(src), false, `Forbidden pattern ${re} found in ${file}`);
      }
    }
  });
});

function createMockDom() {
  class MockElement {
    constructor(tagName) {
      this.tagName = String(tagName).toUpperCase();
      this.attrs = new Map();
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this.style = {};
      this.dataset = {};
      this._textContent = '';
      this.className = '';
      this.id = '';
      this.href = '';
      this.type = '';
    }
    get firstChild() { return this.children[0] || null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? (this.parentNode.children[idx + 1] || null) : null;
    }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map(c => c.textContent).join('');
    }
    set textContent(v) {
      this._textContent = String(v ?? '');
      this.children = [];
    }
    setAttribute(k, v) {
      const sv = String(v);
      this.attrs.set(k, sv);
      if (k === 'id') this.id = sv;
      if (k === 'class') this.className = sv;
      if (k === 'href') this.href = sv;
      if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[key] = sv;
      }
    }
    getAttribute(k) {
      if (k === 'class') return this.className || this.attrs.get(k) || null;
      if (k === 'href') return this.href || this.attrs.get(k) || null;
      if (k === 'id') return this.id || this.attrs.get(k) || null;
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    removeAttribute(k) {
      this.attrs.delete(k);
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.children.indexOf(ref);
      child.parentNode = this;
      if (idx < 0) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatchEvent(event) {
      event.target ||= this;
      const list = [...(this.listeners.get(event.type) || [])];
      for (const fn of list) fn(event);
    }
    click() {
      this.dispatchEvent({ type: 'click', button: 0, preventDefault() {}, stopPropagation() {} });
    }
    matches(sel) {
      const parts = sel.split(',').map(s => s.trim()).filter(Boolean);
      return parts.some(part => {
        if (part.includes(' ')) {
          const tokens = part.split(/\s+/);
          const last = tokens[tokens.length - 1];
          if (!this.matches(last)) return false;
          let cur = this.parentNode;
          for (let i = tokens.length - 2; i >= 0; i--) {
            while (cur && !cur.matches(tokens[i])) cur = cur.parentNode;
            if (!cur) return false;
            cur = cur.parentNode;
          }
          return true;
        }
        const tagMatch = part.match(/^[a-z]+/i);
        if (tagMatch && this.tagName !== tagMatch[0].toUpperCase()) return false;
        const classMatches = [...part.matchAll(/\.([a-zA-Z0-9_-]+)/g)];
        const classes = (this.className || '').split(/\s+/).filter(Boolean);
        for (const cm of classMatches) {
          if (!classes.includes(cm[1])) return false;
        }
        const attrMatches = [...part.matchAll(/\[([^=\]]+)(?:([*^]?=)"([^"]*)")?\]/g)];
        for (const am of attrMatches) {
          const val = this.getAttribute(am[1]);
          if (val === null) return false;
          if (am[2] === '=' && val !== am[3]) return false;
          if (am[2] === '^=' && !val.startsWith(am[3])) return false;
          if (am[2] === '*=' && !val.includes(am[3])) return false;
        }
        return true;
      });
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches?.(sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const visit = node => {
        for (const ch of node.children) {
          if (ch.matches?.(sel)) out.push(ch);
          visit(ch);
        }
      };
      visit(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
  }

  const html = new MockElement('html');
  const head = new MockElement('head');
  const body = new MockElement('body');
  html.appendChild(head);
  html.appendChild(body);

  const winListeners = new Map();
  const doc = {
    documentElement: html,
    head,
    body,
    createElement: tag => new MockElement(tag),
    createElementNS: (_, tag) => new MockElement(tag),
    getElementById: id => html.querySelectorAll('*').find(el => el.id === id) || null,
    querySelector: sel => html.querySelector(sel),
    querySelectorAll: sel => html.querySelectorAll(sel),
    addEventListener: (t, fn) => body.addEventListener(t, fn),
    removeEventListener: (t, fn) => body.removeEventListener(t, fn),
    dispatchEvent: e => body.dispatchEvent(e)
  };
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    location: {
      pathname: '/c/conv-active',
      assigned: [],
      assign(url) { this.assigned.push(url); }
    },
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener: (t, fn) => {
      const list = winListeners.get(t);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent: e => {
      for (const fn of [...(winListeners.get(e.type) || [])]) fn(e);
    }
  };
  return { doc, win, MockElement };
}

describe('createFocusGroupRenderer v2', () => {
  it('mounts cleanly, injects pin/done menu items on reused portal, shows pin icon, and marks done', async () => {
    const { doc, win } = createMockDom();
    const navItems = doc.createElement('div');
    navItems.setAttribute('data-testid', 'sidebar-navigation-items');
    const ptNode = doc.createElement('span');
    ptNode.setAttribute('data-agy-powertools-root', 'sidebar-running-group');
    navItems.appendChild(ptNode);
    doc.body.appendChild(navItems);

    const makeRow = (id, title) => {
      const row = doc.createElement('div');
      row.className = 'agy-sidebar-row';
      row.setAttribute('data-testid', 'conversation-row-sidebar');
      row.setAttribute('data-cascade-id', id);
      const link = doc.createElement('a');
      link.href = `/c/${id}`;
      const span = doc.createElement('span');
      span.textContent = title;
      link.appendChild(span);
      row.appendChild(link);
      doc.body.appendChild(row);
      return span;
    };

    const span1 = makeRow('conv-one', 'First Focus');
    const span2 = makeRow('conv-two', 'Second Focus');

    const observedTargets = [];
    const OrigMO = globalThis.MutationObserver;
    globalThis.MutationObserver = class MockMO {
      constructor() {}
      observe(target) { observedTargets.push(target); }
      disconnect() {}
    };

    const dir = mkdtempSync(join(tmpdir(), 'ptmod-fg-ui-'));
    try {
      const store = createFocusGroupStore({ dataDir: dir });
      store.initBaseline({ baselineAt: 1000, entries: [{ id: 'conv-one', title: 'First Focus', createdAt: 500 }, { id: 'conv-two', title: 'Second Focus', createdAt: 500 }] });

      const prevPt = globalThis.__agyPowertools;
      globalThis.__agyPowertools = { settings: { enabled: true } };

      const renderer = createFocusGroupRenderer(doc, win, {
        version: '2.3.1',
        initialState: store.getState(),
        onRpc: (method, params) => {
          if (method === 'setPinned') return store.setPinned(params.id, params.pinned, params);
          if (method === 'setWaitingOther') return store.setWaitingOther(params.id, params.waitingOther, params);
          if (method === 'setPriority') return store.setPriority(params.id, params.priority, params);
          if (method === 'setCategory') return store.setCategory(params.id, params.category, params);
          if (method === 'setDone') return store.setDone(params.id, params.done, params);
          if (method === 'setNote') return store.setNote(params.id, params.note);
          if (method === 'setCollapsed') return store.setCollapsed(params.collapsed);
          return { state: store.getState() };
        }
      });

      assert.equal(observedTargets.includes(doc.documentElement), false);
      const section = navItems.querySelector('[data-testid="ptmod-focus-group-section"]');
      assert.ok(section);
      assert.equal(navItems.children[0], ptNode);
      assert.equal(navItems.children[navItems.children.length - 1], section);
      assert.equal(section.querySelector('[data-testid="ptmod-focus-group-count"]').textContent, '0');
      assert.equal(section.querySelector('[data-testid="ptmod-focus-group-stat-high"]'), null);
      assert.equal(section.querySelector('[data-testid="ptmod-focus-group-stat-waiting"]'), null);
      assert.equal(section.querySelector('[data-testid="ptmod-focus-group-stats"]').getAttribute('title'), '暂无待跟进事项');

      const sharedMenu = doc.createElement('div');
      sharedMenu.setAttribute('role', 'menu');
      sharedMenu.setAttribute('data-testid', 'agy-conv-context-menu');
      const wrap = doc.createElement('div');
      const pinItem = doc.createElement('button');
      pinItem.setAttribute('role', 'menuitem');
      pinItem.textContent = '置顶';
      wrap.appendChild(pinItem);
      sharedMenu.appendChild(wrap);
      doc.body.appendChild(sharedMenu);

      // Right-click done conversation #1 -> pin it (sets done=false, pinned=true)
      win.dispatchEvent({ type: 'contextmenu', target: span1, clientX: 50, clientY: 50, preventDefault() {}, stopPropagation() {} });
      renderer.tryInjectIntoOpenMenus();
      assert.equal(sharedMenu.querySelector('[data-testid="ptmod-focus-group-menu-pin"]').textContent, '重点关注置顶');
      assert.equal(sharedMenu.querySelector('[data-testid="ptmod-focus-group-menu-done"]').textContent, '加入事项跟进');
      sharedMenu.querySelector('[data-testid="ptmod-focus-group-menu-pin"]').click();
      await new Promise(r => setTimeout(r, 15));

      assert.equal(store.getRecord('conv-one').pinned, true);
      assert.equal(store.getRecord('conv-one').done, false);
      assert.equal(section.querySelector('[data-testid="ptmod-focus-group-count"]').textContent, '1');
      assert.equal(section.querySelector('[data-testid="ptmod-focus-group-pin-icon"]'), null);
      assert.equal(section.querySelector('[data-testid="ptmod-focus-group-item"]').getAttribute('data-pinned'), 'true');
      const railOnlyPin = section.querySelector('[data-testid="ptmod-focus-group-icon-rail"]');
      assert.ok(railOnlyPin);
      assert.equal(railOnlyPin.parentNode.className, 'ptmod-focus-group-row');
      assert.equal(railOnlyPin.children.length, 0);
      assert.equal(railOnlyPin.getAttribute('aria-hidden'), 'true');
      const pinBtnSvg = section.querySelector('[data-testid="ptmod-focus-group-pin-btn"] svg');
      assert.ok(pinBtnSvg);
      assert.equal(pinBtnSvg.getAttribute('fill'), 'none');
      assert.ok(pinBtnSvg.querySelectorAll('path').some(p => p.getAttribute('d') === 'M9 15l-4.5 4.5'));

      // Right-click done conversation #2 on reused menu -> join follow-up (done=false, pinned=false)
      win.dispatchEvent({ type: 'contextmenu', target: span2, clientX: 60, clientY: 60, preventDefault() {}, stopPropagation() {} });
      renderer.tryInjectIntoOpenMenus();
      assert.equal(sharedMenu.querySelector('[data-testid="ptmod-focus-group-menu-done"]').textContent, '加入事项跟进');
      sharedMenu.querySelector('[data-testid="ptmod-focus-group-menu-done"]').click();
      await new Promise(r => setTimeout(r, 15));

      const items = section.querySelectorAll('[data-testid="ptmod-focus-group-item"]');
      assert.equal(items.length, 2);
      assert.equal(items[0].getAttribute('data-conversation-id'), 'conv-one');
      assert.equal(items[1].getAttribute('data-conversation-id'), 'conv-two');
      assert.ok(section.querySelector('[data-testid="ptmod-focus-group-pin-divider"]'));
      const railEmpty = items[1].parentNode.querySelector('[data-testid="ptmod-focus-group-icon-rail"]');
      assert.ok(railEmpty);
      assert.equal(railEmpty.children.length, 0);
      assert.equal(railEmpty.getAttribute('aria-hidden'), 'true');

      // Hover actions order: [pin-btn, waiting-btn, done-btn]
      const actions0 = section.querySelectorAll('.ptmod-focus-group-actions')[0];
      assert.equal(actions0.children.length, 3);
      assert.equal(actions0.children[0].getAttribute('data-testid'), 'ptmod-focus-group-pin-btn');
      assert.equal(actions0.children[1].getAttribute('data-testid'), 'ptmod-focus-group-waiting-btn');
      assert.equal(actions0.children[2].getAttribute('data-testid'), 'ptmod-focus-group-done-btn');

      // Toggle waiting-other on pinned conv-one -> waiting icon appears right after pin icon
      actions0.children[1].click();
      await new Promise(r => setTimeout(r, 15));
      assert.equal(store.getRecord('conv-one').waitingOther, true);
      const item0 = section.querySelectorAll('[data-testid="ptmod-focus-group-item"]')[0];
      assert.equal(item0.getAttribute('data-waiting-other'), 'true');
      const top0 = item0.querySelector('.ptmod-focus-group-top');
      assert.equal(top0.children.length, 2);
      assert.equal(top0.children[0].className, 'ptmod-focus-group-title');
      assert.equal(top0.children[1].className, 'ptmod-focus-group-status');
      const rail0 = item0.parentNode.querySelector('[data-testid="ptmod-focus-group-icon-rail"]');
      assert.equal(rail0.children.length, 1);
      assert.equal(rail0.children[0].getAttribute('data-testid'), 'ptmod-focus-group-waiting-icon');
      assert.equal(section.querySelector('[data-testid="ptmod-focus-group-stat-waiting"]').textContent, '1');
      assert.equal(section.querySelector('[data-testid="ptmod-focus-group-stat-high"]'), null);

      // Context menu inside follow-up list includes waiting-other toggle, priority, and category pills
      win.dispatchEvent({ type: 'contextmenu', target: item0, clientX: 80, clientY: 80, preventDefault() {}, stopPropagation() {} });
      assert.equal(doc.querySelector('[data-testid="ptmod-focus-group-menu-waiting"]').textContent, '取消等待他人处理');
      doc.querySelector('[data-testid="ptmod-focus-group-priority-high"]').click();
      await new Promise(r => setTimeout(r, 15));
      assert.equal(store.getRecord('conv-one').priority, 'high');

      const item0AfterPrio = section.querySelectorAll('[data-testid="ptmod-focus-group-item"]')[0];
      assert.equal(item0AfterPrio.getAttribute('data-priority'), 'high');
      win.dispatchEvent({ type: 'contextmenu', target: item0AfterPrio, clientX: 80, clientY: 80, preventDefault() {}, stopPropagation() {} });
      doc.querySelector('[data-testid="ptmod-focus-group-category-learning"]').click();
      await new Promise(r => setTimeout(r, 15));
      assert.equal(store.getRecord('conv-one').category, 'learning');

      const item0Final = section.querySelectorAll('[data-testid="ptmod-focus-group-item"]')[0];
      assert.equal(item0Final.getAttribute('data-category'), 'learning');
      const top0Final = item0Final.querySelector('.ptmod-focus-group-top');
      assert.equal(top0Final.children.length, 2);
      assert.equal(top0Final.children[0].className, 'ptmod-focus-group-title');
      assert.equal(top0Final.children[1].className, 'ptmod-focus-group-status');
      const rail0Final = item0Final.parentNode.querySelector('[data-testid="ptmod-focus-group-icon-rail"]');
      assert.equal(rail0Final.children.length, 2);
      assert.equal(rail0Final.children[0].getAttribute('data-testid'), 'ptmod-focus-group-category-icon');
      assert.equal(rail0Final.children[1].getAttribute('data-testid'), 'ptmod-focus-group-waiting-icon');
      assert.equal(section.querySelector('[data-testid="ptmod-focus-group-stat-high"]').textContent, '1');
      assert.equal(section.querySelector('[data-testid="ptmod-focus-group-stat-waiting"]').textContent, '1');
      const statsTitle = section.querySelector('[data-testid="ptmod-focus-group-stats"]').getAttribute('title');
      assert.ok(statsTitle.includes('共 2 条待跟进'));
      assert.ok(statsTitle.includes('置顶 1'));
      assert.ok(statsTitle.includes('高优 1'));
      assert.ok(statsTitle.includes('等待他人 1'));
      assert.ok(statsTitle.includes('学习 1'));

      // Clicking hover Done button on conv-two hides it
      const doneBtns = section.querySelectorAll('[data-testid="ptmod-focus-group-done-btn"]');
      doneBtns[1].click();
      await new Promise(r => setTimeout(r, 15));
      assert.equal(store.getRecord('conv-two').done, true);
      assert.equal(section.querySelectorAll('[data-testid="ptmod-focus-group-item"]').length, 1);
      assert.equal(section.querySelector('[data-testid="ptmod-focus-group-pin-divider"]'), null);

      // Clicking item navigates and highlights synchronously (0ms) before location changes
      const itemToClick = section.querySelector('[data-testid="ptmod-focus-group-item"]');
      itemToClick.click();
      assert.equal(itemToClick.getAttribute('aria-current'), 'page');
      assert.equal(win.location.assigned.includes('/c/conv-one'), true);

      // Clicking native sidebar row switches aria-current synchronously (0ms)
      win.dispatchEvent({ type: 'click', target: span2 });
      assert.equal(itemToClick.getAttribute('aria-current'), null);

      renderer.dispose();
      assert.equal(doc.querySelector('[data-testid="ptmod-focus-group-section"]'), null);
      globalThis.__agyPowertools = prevPt;
    } finally {
      globalThis.MutationObserver = OrigMO;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('samples native group header typography, row indentation, and keeps normal weight', () => {
    const { doc, win } = createMockDom();
    const sidebar = doc.createElement('aside');
    sidebar.setAttribute('data-testid', 'sidebar');
    const navItems = doc.createElement('div');
    navItems.setAttribute('data-testid', 'sidebar-navigation-items');
    sidebar.appendChild(navItems);

    const nativeHead = doc.createElement('button');
    nativeHead.setAttribute('aria-expanded', 'true');
    const headLabel = doc.createElement('span');
    headLabel.textContent = 'Projects';
    nativeHead.appendChild(headLabel);
    sidebar.appendChild(nativeHead);

    const boldRow = doc.createElement('div');
    boldRow.setAttribute('data-testid', 'conversation-row-sidebar');
    boldRow.setAttribute('data-cascade-id', 'conv-bold');
    const boldTitleSpan = doc.createElement('span');
    boldTitleSpan.textContent = 'Bold Unread Conversation';
    boldRow.appendChild(boldTitleSpan);
    sidebar.appendChild(boldRow);

    const nativeRow = doc.createElement('div');
    nativeRow.setAttribute('data-testid', 'conversation-row-sidebar');
    nativeRow.setAttribute('data-cascade-id', 'conv-sample');
    const titleSpan = doc.createElement('span');
    titleSpan.textContent = 'Sample Conversation';
    const nativeSpinner = doc.createElement('span');
    nativeSpinner.setAttribute('data-agy-sb-native-spinner', 'true');
    nativeSpinner.getBoundingClientRect = () => ({ width: 16, height: 16 });
    nativeRow.appendChild(titleSpan);
    nativeRow.appendChild(nativeSpinner);
    sidebar.appendChild(nativeRow);
    doc.body.appendChild(sidebar);

    const styles = new Map([
      [headLabel, { fontFamily: '"Inter", sans-serif', fontSize: '12px', fontWeight: '500', lineHeight: '16px', letterSpacing: '0.01em', color: 'rgb(148, 163, 184)' }],
      [nativeHead, { paddingLeft: '8px', fontSize: '12px' }],
      [boldTitleSpan, { fontFamily: '"Inter", sans-serif', fontSize: '13px', fontWeight: '600', lineHeight: '18px', color: 'rgb(255, 255, 255)' }],
      [titleSpan, { fontFamily: '"Inter", sans-serif', fontSize: '13px', fontWeight: '400', lineHeight: '18px', color: 'rgb(226, 232, 240)' }]
    ]);
    win.getComputedStyle = el => styles.get(el) || {};

    nativeHead.getBoundingClientRect = () => ({ left: 10 });
    nativeRow.getBoundingClientRect = () => ({ left: 22 });
    titleSpan.getBoundingClientRect = () => ({ left: 30 });

    const setProps = {};
    const renderer = createFocusGroupRenderer(doc, win, {
      version: '2.0.0',
      initialState: {
        schemaVersion: 2,
        collapsed: false,
        groupTitle: '事项跟进',
        baselineInitialized: true,
        baselineAt: 1000,
        records: { 'conv-sample': { id: 'conv-sample', title: 'Sample Conversation', done: false, pinned: false } }
      }
    });

    const section = doc.querySelector('[data-testid="ptmod-focus-group-section"]');
    section.getBoundingClientRect = () => ({ left: 10 });
    section.style.setProperty = (k, v) => { setProps[k] = v; };
    section.style.removeProperty = k => { delete setProps[k]; };

    renderer.syncNativeGroupMetrics(true);

    assert.equal(setProps['--ptmod-fg-head-font'], '"Inter", sans-serif');
    assert.equal(setProps['--ptmod-fg-head-size'], '12px');
    assert.equal(setProps['--ptmod-fg-head-weight'], '500');
    assert.equal(setProps['--ptmod-fg-head-color'], 'rgb(148, 163, 184)');
    assert.equal(setProps['--ptmod-fg-head-pad-x'], '8px');
    assert.equal(setProps['--ptmod-fg-title-size'], '13px');
    assert.equal(setProps['--ptmod-fg-title-weight'], '400');
    assert.equal(setProps['--ptmod-fg-title-color'], 'rgb(226, 232, 240)');
    assert.equal(setProps['--ptmod-fg-list-indent'], '12px');
    assert.equal(setProps['--ptmod-fg-item-pad-left'], '8px');
    assert.equal(setProps['--ptmod-fg-spinner-size'], '16px');
    assert.equal(setProps['--ptmod-fg-spinner-dot'], '4.3px');

    const toggleBtn = section.querySelector('[data-testid="ptmod-focus-group-toggle"]');
    assert.equal(toggleBtn.children.length, 4);
    assert.equal(toggleBtn.children[0].className, 'ptmod-focus-group-icon');
    assert.equal(toggleBtn.children[1].className, 'ptmod-focus-group-label');
    assert.equal(toggleBtn.children[2].className, 'ptmod-focus-group-chev');
    assert.equal(toggleBtn.children[3].className, 'ptmod-focus-group-stats');
    assert.ok(toggleBtn.children[3].querySelector('[data-testid="ptmod-focus-group-count"]'));

    renderer.dispose();
  });

  it('aligns running, waiting, and unread indicators via __agyNativeAdapter and DOM fallback', async () => {
    const { doc, win } = createMockDom();
    const navItems = doc.createElement('div');
    navItems.setAttribute('data-testid', 'sidebar-navigation-items');
    doc.body.appendChild(navItems);

    const prevAdapter = globalThis.__agyNativeAdapter;
    let storeListener = null;
    let routerResolvedCb = null;
    let routerUnsubbed = false;
    let unsubscribed = false;
    let runningItems = [
      { id: 'conv-run', status: 'running', activeSubagents: 2 },
      { id: 'conv-wait', status: 'waiting', activeSubagents: 0 }
    ];
    let unreadItems = [{ id: 'conv-unread' }];
    const unreadCalls = [];

    globalThis.__agyNativeAdapter = {
      runningConversations: () => runningItems,
      unreadConversations: () => unreadItems,
      setConversationUnread: async (id, nextUnread) => {
        unreadCalls.push([id, nextUnread]);
        unreadItems = nextUnread
          ? [...unreadItems.filter(item => item.id !== id), { id }]
          : unreadItems.filter(item => item.id !== id);
        return { ok: true, unread: nextUnread };
      },
      router: () => ({
        subscribe: (eventName, cb) => {
          if (eventName === 'onResolved') routerResolvedCb = cb;
          return () => { routerUnsubbed = true; };
        }
      }),
      subscribeStore: cb => {
        storeListener = cb;
        return () => { unsubscribed = true; };
      }
    };

    try {
      const renderer = createFocusGroupRenderer(doc, win, {
        version: '2.0.0',
        initialState: {
          schemaVersion: 2,
          collapsed: false,
          groupTitle: '事项跟进',
          baselineInitialized: true,
          baselineAt: 1000,
          records: {
            'conv-run': { id: 'conv-run', title: 'Running Chat', done: false, pinned: false, updatedAt: 300 },
            'conv-wait': { id: 'conv-wait', title: 'Waiting Chat', done: false, pinned: false, updatedAt: 200 },
            'conv-unread': { id: 'conv-unread', title: 'Unread Chat', done: false, pinned: false, updatedAt: 100 }
          }
        }
      });

      const byId = id => doc.querySelectorAll('[data-testid="ptmod-focus-group-item"]').find(el => el.getAttribute('data-conversation-id') === id);
      assert.equal(byId('conv-run').getAttribute('data-status'), 'running');
      assert.ok(byId('conv-run').querySelector('[data-testid="ptmod-focus-group-spinner"]'));
      assert.equal(byId('conv-run').querySelector('[data-testid="ptmod-focus-group-subagent-badge"]').textContent, '+2');
      assert.equal(byId('conv-wait').getAttribute('data-status'), 'waiting');
      assert.equal(byId('conv-wait').querySelector('[data-testid="ptmod-focus-group-status-badge"]').textContent, '等待确认');
      assert.equal(byId('conv-unread').getAttribute('data-status'), 'unread');
      assert.ok(byId('conv-unread').querySelector('[data-testid="ptmod-focus-group-unread-dot"]'));

      runningItems = [{ id: 'conv-run', status: 'stopping', activeSubagents: 0 }];
      unreadItems = [];
      storeListener();
      await new Promise(r => setTimeout(r, 60));

      assert.equal(byId('conv-run').getAttribute('data-status'), 'stopping');
      assert.equal(byId('conv-run').querySelector('[data-testid="ptmod-focus-group-status-badge"]').textContent, '停止中');
      assert.equal(byId('conv-wait').getAttribute('data-status'), 'idle');
      assert.equal(byId('conv-unread').getAttribute('data-status'), 'idle');

      // Right-click menu toggles native unread/read via __agyNativeAdapter.setConversationUnread
      win.dispatchEvent({ type: 'contextmenu', target: byId('conv-wait'), clientX: 80, clientY: 80, preventDefault() {}, stopPropagation() {} });
      const markUnreadBtn = doc.querySelector('[data-testid="ptmod-focus-group-menu-unread"]');
      assert.equal(markUnreadBtn.textContent, '标为未读');
      markUnreadBtn.click();
      await new Promise(r => setTimeout(r, 20));
      assert.deepEqual(unreadCalls[unreadCalls.length - 1], ['conv-wait', true]);
      assert.equal(byId('conv-wait').getAttribute('data-status'), 'unread');
      assert.ok(byId('conv-wait').querySelector('[data-testid="ptmod-focus-group-unread-dot"]'));

      win.dispatchEvent({ type: 'contextmenu', target: byId('conv-wait'), clientX: 80, clientY: 80, preventDefault() {}, stopPropagation() {} });
      const markReadBtn = doc.querySelector('[data-testid="ptmod-focus-group-menu-unread"]');
      assert.equal(markReadBtn.textContent, '标为已读');
      markReadBtn.click();
      await new Promise(r => setTimeout(r, 20));
      assert.deepEqual(unreadCalls[unreadCalls.length - 1], ['conv-wait', false]);
      assert.equal(byId('conv-wait').getAttribute('data-status'), 'idle');

      // Router onResolved updates aria-current immediately without polling
      win.location.pathname = '/c/conv-run';
      assert.equal(typeof routerResolvedCb, 'function');
      routerResolvedCb();
      assert.equal(byId('conv-run').getAttribute('aria-current'), 'page');
      assert.equal(byId('conv-wait').getAttribute('aria-current'), null);

      delete globalThis.__agyNativeAdapter;
      const domRow = doc.createElement('div');
      domRow.setAttribute('data-testid', 'conversation-row-sidebar');
      domRow.setAttribute('data-cascade-id', 'conv-wait');
      domRow.setAttribute('data-agy-sb-running', 'true');
      domRow.setAttribute('data-agy-sb-state', 'running');
      doc.body.appendChild(domRow);

      renderer.syncItemStatuses(true);
      assert.equal(byId('conv-wait').getAttribute('data-status'), 'running');
      assert.ok(byId('conv-wait').querySelector('[data-testid="ptmod-focus-group-spinner"]'));

      renderer.dispose();
      assert.equal(unsubscribed, true);
      assert.equal(routerUnsubbed, true);
    } finally {
      globalThis.__agyNativeAdapter = prevAdapter;
    }
  });

  it('auto-discovers new conversations via conversationDirectory and updates titles instantly', async () => {
    const { doc, win } = createMockDom();
    const navItems = doc.createElement('div');
    navItems.setAttribute('data-testid', 'sidebar-navigation-items');
    doc.body.appendChild(navItems);

    const prevAdapter = globalThis.__agyNativeAdapter;
    const dir = mkdtempSync(join(tmpdir(), 'ptmod-fg-dir-'));
    let storeListener = null;
    const summaries = {
      'old-chat': { createdTime: { seconds: 1 }, lastModifiedTime: { seconds: 1 }, annotations: { title: 'Old' } },
      'new-chat': { createdTime: { seconds: 10 }, lastModifiedTime: { seconds: 10 }, annotations: { title: 'New Chat' } }
    };
    const directoryById = {
      'old-chat': { id: 'old-chat', title: 'Old', projectName: 'P1', archived: false, updatedAtMs: 1000 },
      'new-chat': { id: 'new-chat', title: 'New Chat', projectName: 'P1', archived: false, updatedAtMs: 10000 }
    };

    globalThis.__agyNativeAdapter = {
      store: () => ({ getState: () => ({ trajectorySummaries: { summaries } }) }),
      conversationDirectory: () => ({ byId: directoryById }),
      subscribeStore: cb => {
        storeListener = cb;
        return () => {};
      }
    };

    try {
      const store = createFocusGroupStore({ dataDir: dir });
      store.initBaseline({ baselineAt: 5000, entries: [{ id: 'old-chat', title: 'Old', createdAt: 1000, updatedAt: 1000 }] });

      const renderer = createFocusGroupRenderer(doc, win, {
        version: '2.3.1',
        initialState: store.getState(),
        onRpc: (method, params) => {
          if (method === 'syncDirectory') return store.syncDirectory(params);
          if (method === 'setDone') return store.setDone(params.id, params.done, params);
          return { state: store.getState() };
        }
      });

      // Only new-chat should appear (old-chat was baseline done=true)
      const items = doc.querySelectorAll('[data-testid="ptmod-focus-group-item"]');
      assert.equal(items.length, 1);
      assert.equal(items[0].getAttribute('data-conversation-id'), 'new-chat');
      const origLink = items[0];

      // Rename updates in-place immediately
      directoryById['new-chat'].title = 'New Chat Renamed';
      storeListener();
      await new Promise(r => setTimeout(r, 120));

      const afterLink = doc.querySelector('[data-testid="ptmod-focus-group-item"]');
      assert.equal(afterLink, origLink);
      assert.equal(afterLink.querySelector('.ptmod-focus-group-title').textContent, 'New Chat Renamed');

      // Updating old-chat's updatedAtMs automatically reopens done=false while preserving stable createdAt order
      directoryById['old-chat'].updatedAtMs = 20000;
      storeListener();
      await new Promise(r => setTimeout(r, 120));

      const reopenedItems = doc.querySelectorAll('[data-testid="ptmod-focus-group-item"]');
      assert.equal(reopenedItems.length, 2);
      assert.equal(reopenedItems[0].getAttribute('data-conversation-id'), 'new-chat');
      assert.equal(reopenedItems[1].getAttribute('data-conversation-id'), 'old-chat');

      // Regression test: single Done click succeeds even after directory updatedAtMs advances without re-rendering doneBtn
      directoryById['new-chat'].updatedAtMs = 25000;
      storeListener();
      await new Promise(r => setTimeout(r, 120));
      const newChatDoneBtn = doc.querySelectorAll('[data-testid="ptmod-focus-group-done-btn"]')[0];
      newChatDoneBtn.click();
      await new Promise(r => setTimeout(r, 20));
      storeListener();
      renderer.syncDirectoryFromHost({ allowDom: true, force: true });
      await new Promise(r => setTimeout(r, 120));
      assert.equal(store.getRecord('new-chat').done, true);
      assert.equal(store.getRecord('new-chat').updatedAt, 25000);
      assert.deepEqual(
        doc.querySelectorAll('[data-testid="ptmod-focus-group-item"]').map(el => el.getAttribute('data-conversation-id')),
        ['old-chat']
      );

      renderer.dispose();
    } finally {
      globalThis.__agyNativeAdapter = prevAdapter;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-expands list height and supports subtitle notes with delayed hover popover', async () => {
    const { doc, win } = createMockDom();
    const navItems = doc.createElement('div');
    navItems.setAttribute('data-testid', 'sidebar-navigation-items');
    doc.body.appendChild(navItems);

    const dir = mkdtempSync(join(tmpdir(), 'ptmod-fg-note-'));
    try {
      const store = createFocusGroupStore({ dataDir: dir });
      store.add({ id: 'conv-note', title: 'Note Target' });

      const renderer = createFocusGroupRenderer(doc, win, {
        version: '2.0.0',
        noteHoverDelayMs: 60,
        initialState: store.getState(),
        onRpc: (method, params) => {
          if (method === 'setNote') return store.setNote(params.id, params.note);
          return { state: store.getState() };
        }
      });

      const styleText = doc.getElementById('ptmod-focus-group-style').textContent;
      const listRule = styleText.match(/\.ptmod-focus-group-list\s*\{[^}]*\}/)?.[0] || '';
      assert.ok(listRule);
      assert.equal(listRule.includes('max-height: 260px'), false);
      assert.equal(listRule.includes('overflow-y: auto'), false);
      assert.ok(listRule.includes('overflow-y: visible'));

      const focusItem = doc.querySelector('[data-testid="ptmod-focus-group-item"]');
      assert.equal(focusItem.getAttribute('data-has-note'), 'false');
      win.dispatchEvent({ type: 'contextmenu', target: focusItem, clientX: 80, clientY: 80, preventDefault() {}, stopPropagation() {} });
      const noteMenuBtn = doc.querySelector('[data-testid="ptmod-focus-group-menu-note"]');
      assert.equal(noteMenuBtn.textContent, '添加备注');
      noteMenuBtn.click();

      const dialog = doc.querySelector('[data-testid="ptmod-focus-group-note-dialog"]');
      dialog.querySelector('[data-testid="ptmod-focus-group-note-input"]').value = 'First line note\nSecond line details';
      dialog.querySelector('[data-testid="ptmod-focus-group-note-save"]').click();
      await new Promise(r => setTimeout(r, 20));

      assert.equal(store.getRecord('conv-note').note, 'First line note\nSecond line details');
      const updatedItem = doc.querySelector('[data-testid="ptmod-focus-group-item"]');
      assert.equal(updatedItem.getAttribute('data-has-note'), 'true');
      const noteEl = doc.querySelector('[data-testid="ptmod-focus-group-note"]');
      assert.equal(noteEl.textContent, 'First line note\nSecond line details');
      const noteRule = styleText.match(/(?:^|\n)\s*\.ptmod-focus-group-note\s*\{[^}]*\}/)?.[0] || '';
      assert.ok(noteRule.includes('white-space: pre-wrap;'));
      assert.ok(noteRule.includes('word-break: break-word;'));
      assert.equal(noteRule.includes('white-space: nowrap;'), false);

      // Swapped typography rules, priority colors, pinned blue tint/divider, and external 16x16 badge rail
      assert.ok(styleText.includes('.ptmod-focus-group-item[data-has-note="true"] .ptmod-focus-group-title'));
      assert.ok(styleText.includes('.ptmod-focus-group-item[data-has-note="true"] .ptmod-focus-group-note'));
      assert.ok(styleText.includes('[data-priority="high"][data-has-note="true"] .ptmod-focus-group-note'));
      assert.ok(styleText.includes('[data-priority="medium"]:not([data-has-note="true"]) .ptmod-focus-group-title'));
      assert.ok(styleText.includes('.ptmod-focus-group-item[data-pinned="true"]'));
      assert.ok(styleText.includes('.ptmod-focus-group-pin-divider'));
      assert.ok(styleText.includes('margin: 4px 6px 4px 39px;'));
      assert.ok(styleText.includes('.ptmod-focus-group-icon-rail'));
      assert.ok(styleText.includes('justify-content: flex-end;'));
      assert.ok(styleText.includes('width: 35px;'));
      assert.ok(styleText.includes('width: 16px;'));
      assert.ok(styleText.includes('border-radius: 4px;'));
      assert.equal(styleText.includes('margin-inline-start: 28px;'), false);
      assert.ok(styleText.includes('.ptmod-focus-group-stats'));
      assert.ok(styleText.includes('.ptmod-focus-group-stat-pill[data-tone="high"]'));
      assert.ok(styleText.includes('.ptmod-focus-group-item[aria-current="page"],'));
      assert.ok(styleText.includes('box-shadow: inset 2px 0 0 var(--primary, #4285f4), inset -2px 0 0 var(--primary, #4285f4);'));
      assert.ok(styleText.includes('transition: none;'));
      assert.ok(styleText.includes('padding-inline-start: 4px;'));

      noteEl.dispatchEvent({ type: 'pointerenter' });
      await new Promise(r => setTimeout(r, 20));
      noteEl.dispatchEvent({ type: 'pointerleave' });
      await new Promise(r => setTimeout(r, 70));
      assert.equal(doc.querySelector('[data-testid="ptmod-focus-group-note-popover"]'), null);

      noteEl.dispatchEvent({ type: 'pointerenter' });
      await new Promise(r => setTimeout(r, 90));
      assert.equal(doc.querySelector('[data-testid="ptmod-focus-group-note-popover"]').textContent, 'First line note\nSecond line details');

      renderer.dispose();
      assert.equal(doc.querySelector('[data-testid="ptmod-focus-group-note-popover"]'), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('createCdpHost v2 RPC integration', () => {
  it('handles initBaseline, syncDirectory, setPinned, setDone, and setNote RPCs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ptmod-fg-cdp-'));
    try {
      const store = createFocusGroupStore({ dataDir: dir });
      const evalCalls = [];
      let onEventHandler = null;

      const fakeClient = {
        socket: { addEventListener() {}, close() {} },
        onEvent(fn) {
          onEventHandler = fn;
          return () => { onEventHandler = null; };
        },
        async send(method, params = {}) {
          if (method === 'Runtime.evaluate') {
            assert.equal(typeof params.expression, 'string');
            assert.ok(params.expression.length > 0);
            evalCalls.push(params);
            return { result: { value: true } };
          }
          if (method === 'Page.addScriptToEvaluateOnNewDocument') {
            return { identifier: 'script-1' };
          }
          return {};
        }
      };

      const host = createCdpHost({
        store,
        version: '2.0.0',
        portFile: 'unused',
        pollIntervalMs: 60000,
        readPort: () => '9222',
        fetchTargets: async () => [{
          id: 'win-1',
          type: 'page',
          title: 'Antigravity',
          url: 'http://127.0.0.1:4321/c/conv-a',
          webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/win-1'
        }],
        connect: async () => fakeClient
      });

      await host.ready;
      const sendBinding = (id, method, params) => {
        onEventHandler({
          method: 'Runtime.bindingCalled',
          params: {
            name: '__ptmodFocusGroupHost',
            executionContextId: 7,
            payload: JSON.stringify({ id, method, params })
          }
        });
      };

      sendBinding('r1', 'initBaseline', { baselineAt: 1000, entries: [{ id: 'old-a', title: 'Old A', createdAt: 500, updatedAt: 500 }] });
      sendBinding('r2', 'syncDirectory', { entries: [{ id: 'new-b', title: 'New B', createdAt: 2000, updatedAt: 2000 }] });
      sendBinding('r3', 'setPinned', { id: 'old-a', pinned: true, updatedAt: 900 });
      sendBinding('r4', 'setNote', { id: 'old-a', note: 'Pinned note' });
      sendBinding('r5', 'setWaitingOther', { id: 'old-a', waitingOther: true });
      sendBinding('r6', 'setPriority', { id: 'old-a', priority: 'high' });
      sendBinding('r7', 'setCategory', { id: 'old-a', category: 'personal' });
      sendBinding('r8', 'setDone', { id: 'new-b', done: true });

      await new Promise(r => setTimeout(r, 25));

      const reloaded = createFocusGroupStore({ dataDir: dir });
      assert.deepEqual(reloaded.getState().items.map(i => i.id), ['old-a']);
      assert.equal(reloaded.getRecord('old-a').pinned, true);
      assert.equal(reloaded.getRecord('old-a').waitingOther, true);
      assert.equal(reloaded.getRecord('old-a').priority, 'high');
      assert.equal(reloaded.getRecord('old-a').category, 'personal');
      assert.equal(reloaded.getRecord('old-a').note, 'Pinned note');
      assert.equal(reloaded.getRecord('new-b').done, true);

      const replies = evalCalls.filter(c => c.contextId === 7);
      assert.equal(replies.length, 8);
      await host.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
