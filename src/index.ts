import http from 'node:http';
import { handleAdminRequest } from './admin/ui.js';
import { BilibiliClient } from './bilibili/client.js';
import { LiveAggregatorClient } from './live/client.js';
import { loadConfig } from './config.js';
import { JellyfinClient } from './jellyfin/client.js';
import { createLogger, setLogLevel } from './logger.js';
import { DualServer } from './net/dualServer.js';
import { createPlexHandler } from './plex/router.js';
import { disposePlaybackManagers } from './plex/routes/playback.js';
import type { ActiveSessionInfo, PlexDeps } from './plex/types.js';
import { GdmResponder } from './plextv/gdm.js';
import { PlexRegistrar } from './plextv/registrar.js';
import { Store } from './store.js';

// Avoid circular import by re-exporting setLogLevel from logger via config check
export {};

async function main(): Promise<void> {
  const config = loadConfig();
  setLogLevel(config.logLevel);
  const log = createLogger('main');

  log.info('Starting jellyfin2plex', {
    serverName: config.plexServerName,
    jellyfinUrl: config.jellyfinUrl,
    plexPort: config.plexPort,
    adminPort: config.adminPort,
    enablePlexTv: config.enablePlexTv,
    enableGdm: config.enableGdm,
    strmMode: config.strmMode,
  });

  const store = new Store(config.dataDir);
  const jellyfin = new JellyfinClient(config, store);
  const bilibili = new BilibiliClient(config, store);
  const live = new LiveAggregatorClient(config, store);
  const activeSessions = new Map<string, ActiveSessionInfo>();

  try {
    await jellyfin.initialize();
  } catch (err) {
    log.error('Initial Jellyfin connection failed (will retry on incoming requests)', {
      err: err instanceof Error ? err.message : String(err),
    });
  }
  await bilibili.initialize();
  live.initialize();

  let dualServer: DualServer | null = null;

  const registrar = new PlexRegistrar({
    config,
    store,
    onCertUpdated: (certPem, keyPem) => {
      dualServer?.updateCert(certPem, keyPem, false);
    },
  });

  const deps: PlexDeps = {
    config,
    store,
    jellyfin,
    bilibili,
    live,
    registrar,
    activeSessions,
  };

  const gdm = config.enableGdm
    ? new GdmResponder({
        name: config.plexServerName,
        port: config.advertisePort || config.plexPort,
        machineIdentifier: store.getState().machineIdentifier,
        version: config.serverVersion,
      })
    : undefined;

  const adminCtx = {
    deps,
    gdm,
    hasRealCert: () => dualServer?.hasRealCert() ?? false,
  };

  const handler = createPlexHandler({
    deps,
    handleAdmin: (req, res, pathname) => handleAdminRequest(req, res, pathname, '/jellyfin2plex', adminCtx),
  });

  const storedCert = registrar.certManager.loadStoredCert();
  dualServer = new DualServer({
    handler,
    certPem: storedCert?.certPem,
    keyPem: storedCert?.keyPem,
    fallbackCommonName: store.getState().certSubject ?? 'jellyfin2plex.local',
  });

  const boundPlexPort = await dualServer.listen(config.plexPort, '0.0.0.0');
  log.info('Plex HTTP+HTTPS dual server listening', { port: boundPlexPort, realCert: dualServer.hasRealCert() });

  let adminServer: http.Server | null = null;
  if (config.adminPort > 0) {
    adminServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      const pathname = url.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
      void handleAdminRequest(req, res, pathname, '', adminCtx).then((handled) => {
        if (!handled && !res.headersSent) {
          res.statusCode = 404;
          res.end('Not Found');
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      adminServer!.once('error', reject);
      adminServer!.listen(config.adminPort, '0.0.0.0', () => {
        adminServer!.removeListener('error', reject);
        resolve();
      });
    });
    log.info('Admin Web UI listening', { url: `http://0.0.0.0:${config.adminPort}` });
  }

  gdm?.start();
  await registrar.start();

  const shutdown = async (signal: string) => {
    log.info('Shutting down...', { signal });
    registrar.stop();
    gdm?.stop();
    disposePlaybackManagers();
    store.flushIdMap();
    adminServer?.close();
    if (dualServer) {
      await dualServer.close();
    }
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
