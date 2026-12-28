import type http from 'node:http';
import { resolveAdminToken } from './admin/token.js';
import { createAdminServer } from './admin/ui.js';
import { loadConfig } from './config.js';
import { JellyfinClient } from './jellyfin/client.js';
import { createLogger, describeError, setLogLevel } from './logger.js';
import { DualServer } from './net/dualServer.js';
import { createPlexHandler } from './plex/router.js';
import { getStrmProbeCacheCount } from './plex/playback/strmProbe.js';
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
  getStrmProbeCacheCount(config.dataDir); // Loading drops URLs stored by earlier versions.
  const jellyfin = new JellyfinClient(config, store);
  const activeSessions = new Map<string, ActiveSessionInfo>();

  try {
    await jellyfin.initialize();
  } catch (err) {
    log.error('Initial Jellyfin connection failed (will retry on incoming requests)', {
      err: err instanceof Error ? err.message : String(err),
    });
  }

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

  const handler = createPlexHandler({ deps });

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
    const adminCtx = {
      deps,
      gdm,
      hasRealCert: () => dualServer?.hasRealCert() ?? false,
      adminToken: resolveAdminToken(config.dataDir, config.adminToken),
    };
    adminServer = createAdminServer(adminCtx);
    await new Promise<void>((resolve, reject) => {
      adminServer!.once('error', reject);
      adminServer!.listen(config.adminPort, '0.0.0.0', () => {
        adminServer!.removeListener('error', reject);
        resolve();
      });
    });
    // An unheard 'error' after startup (e.g. a failed accept) would end the process.
    adminServer.on('error', (err) => log.error('Admin server error', { err: err.message }));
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
    adminServer?.closeAllConnections();
    if (dualServer) {
      await dualServer.close();
    }
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Fatal startup error:', describeError(err));
  process.exit(1);
});
