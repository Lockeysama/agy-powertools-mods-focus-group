import { readFileSync } from 'node:fs';
import { createCdpHost } from '../../lib/cdp-host.mjs';
import { devToolsPortFile, pluginDataDir } from '../../lib/paths.mjs';
import { startSidecarWebUi } from '../../lib/sidecar-web.mjs';
import { createFocusGroupStore } from '../../lib/store.mjs';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const version = pkg.version || '1.0.0';

const store = createFocusGroupStore({ dataDir: pluginDataDir() });
const sidecarWebPort = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);

const cdpHost = createCdpHost({
  store,
  version,
  portFile: devToolsPortFile(),
  sidecarWebPort,
  onStatus: msg => console.log(`[focus-group] ${msg}`)
});

const webUi = await startSidecarWebUi({
  port: sidecarWebPort,
  token: process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  version,
  store,
  getStatus: () => cdpHost.getStatus(),
  onMutate: state => cdpHost.broadcastState(state)
});

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await cdpHost.stop();
    await webUi.close();
  } finally {
    process.exit(0);
  }
};

process.on('uncaughtException', err => {
  console.error('[focus-group] uncaughtException:', err?.stack || err);
});
process.on('unhandledRejection', err => {
  console.error('[focus-group] unhandledRejection:', err?.stack || err);
});

process.on('SIGINT', () => { void shutdown(); });
process.on('SIGTERM', () => { void shutdown(); });
