import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const SAFE_CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}$/;
export const DEFAULT_GROUP_TITLE = '事项跟进';
const SCHEMA_VERSION = 2;
const MAX_TITLE_LEN = 240;
const MAX_PROJECT_LEN = 120;
const MAX_NOTE_LEN = 1000;
const MAX_RECORDS = 5000;

function sanitizeText(raw, maxLen) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trimEnd() : cleaned;
}

function sanitizeNote(raw, maxLen = MAX_NOTE_LEN) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
    .trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trimEnd() : cleaned;
}

function sanitizeHref(raw, id) {
  const fallback = `/c/${encodeURIComponent(id)}`;
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (trimmed.startsWith('/c/') && !trimmed.includes('://')) return trimmed;
  return fallback;
}

function positiveMs(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : fallback;
}

function shouldReopenOnUpdate(prev, incomingUpdatedAt, archived, baselineAt) {
  if (!prev || !prev.done || archived || !(incomingUpdatedAt > 0)) return false;
  if (prev.updatedAt > 0) return incomingUpdatedAt > prev.updatedAt;
  return baselineAt > 0 && incomingUpdatedAt > baselineAt;
}

function sanitizePriority(raw) {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return val === 'high' || val === 'medium' ? val : '';
}

function sanitizeCategory(raw) {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return val === 'personal' || val === 'learning' ? val : '';
}

function normalizeRecord(raw, { defaultDone = false, defaultPinned = false, fallbackTime = Date.now() } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || id === '__preview__' || !SAFE_CONVERSATION_ID_RE.test(id)) return null;
  const title = sanitizeText(raw.title || '', MAX_TITLE_LEN) || id;
  const projectName = sanitizeText(raw.projectName || '', MAX_PROJECT_LEN);
  const note = sanitizeNote(raw.note || '');
  const href = sanitizeHref(raw.href, id);
  const done = typeof raw.done === 'boolean' ? raw.done : Boolean(defaultDone);
  const pinned = typeof raw.pinned === 'boolean' ? raw.pinned : Boolean(defaultPinned);
  const waitingOther = Boolean(raw.waitingOther);
  const priority = sanitizePriority(raw.priority);
  const category = sanitizeCategory(raw.category);
  const pinnedAt = pinned ? positiveMs(raw.pinnedAt, positiveMs(raw.addedAt, fallbackTime)) : 0;
  const updatedAt = positiveMs(raw.updatedAt, positiveMs(raw.addedAt, 0));
  const createdAt = positiveMs(raw.createdAt, positiveMs(raw.addedAt, 0));
  return {
    id,
    title,
    projectName,
    note,
    href,
    done,
    pinned,
    waitingOther,
    priority,
    category,
    pinnedAt,
    updatedAt,
    createdAt
  };
}

export function sortFollowUpItems(list) {
  return [...(Array.isArray(list) ? list : [])].sort((a, b) => {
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
}

function defaultState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    collapsed: false,
    groupTitle: DEFAULT_GROUP_TITLE,
    baselineInitialized: false,
    baselineAt: 0,
    records: {}
  };
}

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaultState();
  const collapsed = Boolean(raw.collapsed);
  const rawTitle = sanitizeText(raw.groupTitle || '', 64);

  // v1 -> v2 migration: old focused items stay visible (done: false) and pinned (pinned: true)
  const isV1 = Number(raw.schemaVersion || 0) < 2 || (!raw.records && Array.isArray(raw.items));
  if (isV1) {
    const records = {};
    const groupTitle = !rawTitle || rawTitle === '重点关注' ? DEFAULT_GROUP_TITLE : rawTitle;
    if (Array.isArray(raw.items)) {
      for (const entry of raw.items) {
        const rec = normalizeRecord(entry, {
          defaultDone: false,
          defaultPinned: true,
          fallbackTime: Date.now()
        });
        if (!rec) continue;
        records[rec.id] = rec;
      }
    }
    return {
      schemaVersion: SCHEMA_VERSION,
      collapsed,
      groupTitle,
      baselineInitialized: false,
      baselineAt: 0,
      records
    };
  }

  const groupTitle = rawTitle || DEFAULT_GROUP_TITLE;
  const baselineInitialized = Boolean(raw.baselineInitialized);
  const baselineAt = positiveMs(raw.baselineAt, 0);
  const records = {};
  if (raw.records && typeof raw.records === 'object' && !Array.isArray(raw.records)) {
    let count = 0;
    for (const [key, entry] of Object.entries(raw.records)) {
      if (count >= MAX_RECORDS) break;
      const rec = normalizeRecord({ ...entry, id: entry?.id || key });
      if (!rec) continue;
      records[rec.id] = rec;
      count += 1;
    }
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    collapsed,
    groupTitle,
    baselineInitialized,
    baselineAt,
    records
  };
}

function cloneState(state) {
  const records = {};
  const visible = [];
  for (const [id, rec] of Object.entries(state.records)) {
    const copy = { ...rec };
    records[id] = copy;
    if (!copy.done) visible.push({ ...copy });
  }
  return {
    schemaVersion: state.schemaVersion,
    collapsed: state.collapsed,
    groupTitle: state.groupTitle,
    baselineInitialized: state.baselineInitialized,
    baselineAt: state.baselineAt,
    records,
    items: sortFollowUpItems(visible)
  };
}

function atomicWriteJson(filePath, dataDir, value) {
  if (!existsSync(dataDir)) {
    mkdirSync(dataDir, { recursive: true });
  }
  const tmpPath = join(dataDir, `.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}.json`);
  writeFileSync(tmpPath, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, filePath);
}

function pruneRecordsIfNeeded(records) {
  const keys = Object.keys(records);
  if (keys.length <= MAX_RECORDS) return;
  const removable = keys
    .map(k => records[k])
    .filter(r => r && r.done && !r.pinned && !r.note)
    .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
  let excess = keys.length - MAX_RECORDS;
  for (const rec of removable) {
    if (excess <= 0) break;
    delete records[rec.id];
    excess -= 1;
  }
}

export function createFocusGroupStore({
  dataDir,
  fileName = 'focus-group.json'
} = {}) {
  if (!dataDir || typeof dataDir !== 'string') {
    throw new Error('dataDir is required');
  }
  const filePath = join(dataDir, fileName);

  let state = defaultState();
  let migrated = false;
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      migrated = Number(parsed?.schemaVersion || 0) < 2;
      state = normalizeState(parsed);
    } catch {
      state = defaultState();
    }
  }

  const persist = () => {
    pruneRecordsIfNeeded(state.records);
    atomicWriteJson(filePath, dataDir, state);
  };

  if (migrated) {
    try { persist(); } catch {}
  }

  const ensureRecord = (raw, { defaultDone = false, defaultPinned = false } = {}) => {
    const id = typeof raw?.id === 'string' ? raw.id.trim() : '';
    if (!id || id === '__preview__' || !SAFE_CONVERSATION_ID_RE.test(id)) return null;
    const prev = state.records[id];
    if (prev) return prev;
    const rec = normalizeRecord(raw, { defaultDone, defaultPinned, fallbackTime: Date.now() });
    if (!rec) return null;
    state.records[id] = rec;
    return rec;
  };

  return {
    filePath,
    getState() {
      return cloneState(state);
    },
    getRecord(id) {
      if (typeof id !== 'string' || !state.records[id]) return null;
      return { ...state.records[id] };
    },
    has(id) {
      if (typeof id !== 'string') return false;
      const rec = state.records[id];
      return Boolean(rec && !rec.done);
    },
    initBaseline({ entries = [], baselineAt = Date.now() } = {}) {
      if (state.baselineInitialized) {
        return { state: cloneState(state), initialized: false };
      }
      state.baselineInitialized = true;
      state.baselineAt = positiveMs(baselineAt, Date.now());
      if (Array.isArray(entries)) {
        for (const raw of entries) {
          const normalized = normalizeRecord(raw, { defaultDone: true, defaultPinned: false });
          if (!normalized) continue;
          const prev = state.records[normalized.id];
          if (prev) {
            // Preserve migrated v1 items' done=false, pinned=true, and note
            state.records[normalized.id] = {
              ...prev,
              title: raw?.title && normalized.title !== normalized.id ? normalized.title : prev.title,
              projectName: normalized.projectName || prev.projectName,
              updatedAt: normalized.updatedAt || prev.updatedAt,
              createdAt: normalized.createdAt || prev.createdAt
            };
          } else {
            state.records[normalized.id] = {
              ...normalized,
              done: true,
              pinned: false,
              pinnedAt: 0
            };
          }
        }
      }
      persist();
      return { state: cloneState(state), initialized: true };
    },
    syncDirectory({ entries = [] } = {}) {
      if (!Array.isArray(entries) || entries.length === 0) {
        return { state: cloneState(state), changed: false };
      }
      let changed = false;
      for (const raw of entries) {
        const id = typeof raw?.id === 'string' ? raw.id.trim() : '';
        if (!id || id === '__preview__' || !SAFE_CONVERSATION_ID_RE.test(id)) continue;
        const incomingTitle = sanitizeText(raw.title || '', MAX_TITLE_LEN);
        const incomingProject = sanitizeText(raw.projectName || '', MAX_PROJECT_LEN);
        const incomingUpdatedAt = positiveMs(raw.updatedAt, 0);
        const incomingCreatedAt = positiveMs(raw.createdAt, 0);
        const prev = state.records[id];

        if (prev) {
          let dirty = false;
          const next = { ...prev };
          if (incomingTitle && incomingTitle !== id && incomingTitle !== prev.title) {
            next.title = incomingTitle;
            dirty = true;
          }
          if (incomingProject && incomingProject !== prev.projectName) {
            next.projectName = incomingProject;
            dirty = true;
          }
          if (incomingUpdatedAt > (prev.updatedAt || 0)) {
            next.updatedAt = incomingUpdatedAt;
            dirty = true;
          }
          if (shouldReopenOnUpdate(prev, incomingUpdatedAt, Boolean(raw.archived), state.baselineAt)) {
            next.done = false;
            dirty = true;
          }
          if (incomingCreatedAt > 0 && !prev.createdAt) {
            next.createdAt = incomingCreatedAt;
            dirty = true;
          }
          if (dirty) {
            state.records[id] = next;
            changed = true;
          }
        } else {
          // New or post-baseline updated conversation defaults to done=false; untouched old conversation defaults to done=true
          const updatedAfterBaseline = Boolean(state.baselineAt > 0 && incomingUpdatedAt > state.baselineAt);
          const isOld = Boolean(
            state.baselineInitialized
            && state.baselineAt > 0
            && incomingCreatedAt > 0
            && incomingCreatedAt <= state.baselineAt
            && !updatedAfterBaseline
          );
          const rec = normalizeRecord(raw, {
            defaultDone: isOld,
            defaultPinned: false,
            fallbackTime: Date.now()
          });
          if (!rec) continue;
          state.records[id] = rec;
          changed = true;
        }
      }
      if (changed) persist();
      return { state: cloneState(state), changed };
    },
    setDone(id, done, meta = {}) {
      const cleanId = typeof id === 'string' ? id.trim() : '';
      if (!cleanId || cleanId === '__preview__' || !SAFE_CONVERSATION_ID_RE.test(cleanId)) {
        return { state: cloneState(state), updated: false, done: Boolean(done), error: 'invalid-conversation-id' };
      }
      const nextDone = Boolean(done);
      const prev = state.records[cleanId];
      if (!prev) {
        const rec = normalizeRecord(
          { ...meta, id: cleanId, done: nextDone, pinned: false, updatedAt: positiveMs(meta?.updatedAt, Date.now()) },
          { defaultDone: nextDone, defaultPinned: false }
        );
        if (!rec) return { state: cloneState(state), updated: false, done: nextDone };
        state.records[cleanId] = rec;
        persist();
        return { state: cloneState(state), updated: true, done: nextDone };
      }
      const nextTitle = meta?.title ? (sanitizeText(meta.title, MAX_TITLE_LEN) || prev.title) : prev.title;
      const nextProject = meta?.projectName ? sanitizeText(meta.projectName, MAX_PROJECT_LEN) : prev.projectName;
      const nextUpdatedAt = Math.max(prev.updatedAt || 0, positiveMs(meta?.updatedAt, 0));
      const nextCreatedAt = prev.createdAt || positiveMs(meta?.createdAt, 0);
      const nextWaiting = nextDone ? false : Boolean(prev.waitingOther);
      const changed = prev.done !== nextDone
        || Boolean(prev.waitingOther) !== nextWaiting
        || nextTitle !== prev.title
        || nextProject !== prev.projectName
        || nextUpdatedAt !== prev.updatedAt
        || nextCreatedAt !== prev.createdAt;
      if (changed) {
        state.records[cleanId] = {
          ...prev,
          title: nextTitle,
          projectName: nextProject,
          updatedAt: nextUpdatedAt,
          createdAt: nextCreatedAt,
          done: nextDone,
          waitingOther: nextWaiting
        };
        persist();
      }
      return { state: cloneState(state), updated: changed, done: nextDone };
    },
    toggleDone(raw) {
      const id = typeof raw === 'string' ? raw.trim() : (typeof raw?.id === 'string' ? raw.id.trim() : '');
      const prev = state.records[id];
      const nextDone = prev ? !prev.done : false;
      return this.setDone(id, nextDone, typeof raw === 'object' && raw ? raw : {});
    },
    setPinned(id, pinned, meta = {}) {
      const cleanId = typeof id === 'string' ? id.trim() : '';
      if (!cleanId || cleanId === '__preview__' || !SAFE_CONVERSATION_ID_RE.test(cleanId)) {
        return { state: cloneState(state), updated: false, pinned: Boolean(pinned), error: 'invalid-conversation-id' };
      }
      const nextPinned = Boolean(pinned);
      const now = Date.now();
      const prev = state.records[cleanId];
      if (!prev) {
        const rec = normalizeRecord(
          {
            ...meta,
            id: cleanId,
            done: nextPinned ? false : true,
            pinned: nextPinned,
            pinnedAt: nextPinned ? now : 0,
            updatedAt: positiveMs(meta?.updatedAt, now)
          },
          { defaultDone: !nextPinned, defaultPinned: nextPinned, fallbackTime: now }
        );
        if (!rec) return { state: cloneState(state), updated: false, pinned: nextPinned };
        state.records[cleanId] = rec;
        persist();
        return { state: cloneState(state), updated: true, pinned: nextPinned };
      }
      const nextDone = nextPinned ? false : prev.done;
      const nextPinnedAt = nextPinned ? (prev.pinned && prev.pinnedAt ? prev.pinnedAt : now) : 0;
      const nextTitle = meta?.title ? (sanitizeText(meta.title, MAX_TITLE_LEN) || prev.title) : prev.title;
      const nextProject = meta?.projectName ? sanitizeText(meta.projectName, MAX_PROJECT_LEN) : prev.projectName;
      const nextUpdatedAt = Math.max(prev.updatedAt || 0, positiveMs(meta?.updatedAt, 0));
      const nextCreatedAt = prev.createdAt || positiveMs(meta?.createdAt, 0);
      const changed = prev.pinned !== nextPinned
        || prev.done !== nextDone
        || prev.pinnedAt !== nextPinnedAt
        || nextTitle !== prev.title
        || nextProject !== prev.projectName
        || nextUpdatedAt !== prev.updatedAt
        || nextCreatedAt !== prev.createdAt;
      if (changed) {
        state.records[cleanId] = {
          ...prev,
          title: nextTitle,
          projectName: nextProject,
          updatedAt: nextUpdatedAt,
          createdAt: nextCreatedAt,
          done: nextDone,
          pinned: nextPinned,
          pinnedAt: nextPinnedAt
        };
        persist();
      }
      return { state: cloneState(state), updated: changed, pinned: nextPinned };
    },
    togglePinned(raw) {
      const id = typeof raw === 'string' ? raw.trim() : (typeof raw?.id === 'string' ? raw.id.trim() : '');
      const prev = state.records[id];
      const nextPinned = !(prev && !prev.done && prev.pinned);
      return this.setPinned(id, nextPinned, typeof raw === 'object' && raw ? raw : {});
    },
    setWaitingOther(id, waitingOther, meta = {}) {
      const cleanId = typeof id === 'string' ? id.trim() : '';
      if (!cleanId || cleanId === '__preview__' || !SAFE_CONVERSATION_ID_RE.test(cleanId)) {
        return { state: cloneState(state), updated: false, waitingOther: Boolean(waitingOther), error: 'invalid-conversation-id' };
      }
      const nextWaiting = Boolean(waitingOther);
      const now = Date.now();
      const prev = state.records[cleanId];
      if (!prev) {
        const rec = normalizeRecord(
          {
            ...meta,
            id: cleanId,
            done: !nextWaiting,
            pinned: false,
            waitingOther: nextWaiting,
            updatedAt: positiveMs(meta?.updatedAt, now)
          },
          { defaultDone: !nextWaiting, defaultPinned: false, fallbackTime: now }
        );
        if (!rec) return { state: cloneState(state), updated: false, waitingOther: nextWaiting };
        state.records[cleanId] = rec;
        persist();
        return { state: cloneState(state), updated: true, waitingOther: nextWaiting };
      }
      const nextDone = nextWaiting ? false : prev.done;
      const nextTitle = meta?.title ? (sanitizeText(meta.title, MAX_TITLE_LEN) || prev.title) : prev.title;
      const nextProject = meta?.projectName ? sanitizeText(meta.projectName, MAX_PROJECT_LEN) : prev.projectName;
      const nextUpdatedAt = Math.max(prev.updatedAt || 0, positiveMs(meta?.updatedAt, 0));
      const nextCreatedAt = prev.createdAt || positiveMs(meta?.createdAt, 0);
      const changed = Boolean(prev.waitingOther) !== nextWaiting
        || prev.done !== nextDone
        || nextTitle !== prev.title
        || nextProject !== prev.projectName
        || nextUpdatedAt !== prev.updatedAt
        || nextCreatedAt !== prev.createdAt;
      if (changed) {
        state.records[cleanId] = {
          ...prev,
          title: nextTitle,
          projectName: nextProject,
          updatedAt: nextUpdatedAt,
          createdAt: nextCreatedAt,
          done: nextDone,
          waitingOther: nextWaiting
        };
        persist();
      }
      return { state: cloneState(state), updated: changed, waitingOther: nextWaiting };
    },
    toggleWaitingOther(raw) {
      const id = typeof raw === 'string' ? raw.trim() : (typeof raw?.id === 'string' ? raw.id.trim() : '');
      const prev = state.records[id];
      const nextWaiting = !(prev && !prev.done && prev.waitingOther);
      return this.setWaitingOther(id, nextWaiting, typeof raw === 'object' && raw ? raw : {});
    },
    setNote(id, note) {
      const cleanId = typeof id === 'string' ? id.trim() : '';
      if (!cleanId || !SAFE_CONVERSATION_ID_RE.test(cleanId)) {
        return { state: cloneState(state), updated: false };
      }
      const prev = ensureRecord({ id: cleanId }, { defaultDone: false, defaultPinned: false });
      if (!prev) return { state: cloneState(state), updated: false };
      const nextNote = sanitizeNote(note || '');
      if ((prev.note || '') === nextNote) {
        return { state: cloneState(state), updated: false };
      }
      state.records[cleanId] = { ...prev, note: nextNote };
      persist();
      return { state: cloneState(state), updated: true };
    },
    setPriority(id, priority, meta = {}) {
      const cleanId = typeof id === 'string' ? id.trim() : '';
      if (!cleanId || cleanId === '__preview__' || !SAFE_CONVERSATION_ID_RE.test(cleanId)) {
        return { state: cloneState(state), updated: false, priority: sanitizePriority(priority), error: 'invalid-conversation-id' };
      }
      const nextPriority = sanitizePriority(priority);
      const now = Date.now();
      const prev = state.records[cleanId];
      if (!prev) {
        const rec = normalizeRecord(
          {
            ...meta,
            id: cleanId,
            done: false,
            priority: nextPriority,
            updatedAt: positiveMs(meta?.updatedAt, now)
          },
          { defaultDone: false, defaultPinned: false, fallbackTime: now }
        );
        if (!rec) return { state: cloneState(state), updated: false, priority: nextPriority };
        state.records[cleanId] = rec;
        persist();
        return { state: cloneState(state), updated: true, priority: nextPriority };
      }
      if ((prev.priority || '') === nextPriority) {
        return { state: cloneState(state), updated: false, priority: nextPriority };
      }
      state.records[cleanId] = { ...prev, priority: nextPriority };
      persist();
      return { state: cloneState(state), updated: true, priority: nextPriority };
    },
    setCategory(id, category, meta = {}) {
      const cleanId = typeof id === 'string' ? id.trim() : '';
      if (!cleanId || cleanId === '__preview__' || !SAFE_CONVERSATION_ID_RE.test(cleanId)) {
        return { state: cloneState(state), updated: false, category: sanitizeCategory(category), error: 'invalid-conversation-id' };
      }
      const nextCategory = sanitizeCategory(category);
      const now = Date.now();
      const prev = state.records[cleanId];
      if (!prev) {
        const rec = normalizeRecord(
          {
            ...meta,
            id: cleanId,
            done: false,
            category: nextCategory,
            updatedAt: positiveMs(meta?.updatedAt, now)
          },
          { defaultDone: false, defaultPinned: false, fallbackTime: now }
        );
        if (!rec) return { state: cloneState(state), updated: false, category: nextCategory };
        state.records[cleanId] = rec;
        persist();
        return { state: cloneState(state), updated: true, category: nextCategory };
      }
      if ((prev.category || '') === nextCategory) {
        return { state: cloneState(state), updated: false, category: nextCategory };
      }
      state.records[cleanId] = { ...prev, category: nextCategory };
      persist();
      return { state: cloneState(state), updated: true, category: nextCategory };
    },
    setCollapsed(collapsed) {
      const next = Boolean(collapsed);
      if (state.collapsed !== next) {
        state.collapsed = next;
        persist();
      }
      return { state: cloneState(state) };
    },
    syncMetadata(entries) {
      if (!Array.isArray(entries) || entries.length === 0) {
        return { state: cloneState(state), changed: false };
      }
      let changed = false;
      for (const raw of entries) {
        if (!raw || typeof raw !== 'object') continue;
        const id = typeof raw.id === 'string' ? raw.id.trim() : '';
        const prev = state.records[id];
        if (!prev) continue;
        const title = sanitizeText(raw.title || '', MAX_TITLE_LEN);
        const projectName = sanitizeText(raw.projectName || '', MAX_PROJECT_LEN);
        const updatedAt = positiveMs(raw.updatedAt, 0);
        let dirty = false;
        const next = { ...prev };
        if (title && title !== prev.title && title !== id) {
          next.title = title;
          dirty = true;
        }
        if (projectName && projectName !== prev.projectName) {
          next.projectName = projectName;
          dirty = true;
        }
        if (updatedAt > 0 && updatedAt !== prev.updatedAt) {
          next.updatedAt = updatedAt;
          dirty = true;
        }
        if (shouldReopenOnUpdate(prev, updatedAt, Boolean(raw.archived), state.baselineAt)) {
          next.done = false;
          dirty = true;
        }
        if (dirty) {
          state.records[id] = next;
          changed = true;
        }
      }
      if (changed) persist();
      return { state: cloneState(state), changed };
    },
    // Backwards-compatible aliases
    add(raw) {
      const id = typeof raw?.id === 'string' ? raw.id.trim() : '';
      if (!id || id === '__preview__' || !SAFE_CONVERSATION_ID_RE.test(id)) {
        return { state: cloneState(state), added: false, error: 'invalid-conversation-id' };
      }
      const prev = state.records[id];
      const res = this.setDone(id, false, raw);
      if (raw?.note !== undefined) {
        this.setNote(id, raw.note);
      }
      return { state: cloneState(state), added: !prev || prev.done, updated: res.updated };
    },
    remove(id) {
      const prev = state.records[id];
      if (!prev || prev.done) {
        return { state: cloneState(state), removed: false };
      }
      const res = this.setDone(id, true);
      return { state: res.state, removed: res.updated };
    },
    toggle(raw) {
      const id = typeof raw?.id === 'string' ? raw.id.trim() : '';
      if (!id || id === '__preview__' || !SAFE_CONVERSATION_ID_RE.test(id)) {
        return { state: cloneState(state), focused: false, error: 'invalid-conversation-id' };
      }
      const prev = state.records[id];
      const nextDone = Boolean(prev && !prev.done);
      const res = this.setDone(id, nextDone, raw);
      return { state: res.state, focused: !nextDone, done: nextDone };
    },
    clear() {
      let changed = false;
      for (const [id, rec] of Object.entries(state.records)) {
        if (!rec.done) {
          state.records[id] = { ...rec, done: true };
          changed = true;
        }
      }
      if (changed) persist();
      return { state: cloneState(state) };
    }
  };
}
