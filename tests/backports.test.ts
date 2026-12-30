import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadConfig } from '../src/config.js';
import { JellyfinClient } from '../src/jellyfin/client.js';
import { Store } from '../src/store.js';


function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-backport-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('playback reports save the resume position for the mapped user', async (t) => {
  const config = loadConfig({ JELLYFIN_URL: 'http://jf.test', JELLYFIN_API_KEY: 'k', JELLYFIN_USER_ID: 'u1', DATA_DIR: tempDir(t) });
  const jellyfin = new JellyfinClient(config, new Store(config.dataDir));
  const calls: Array<{ path: string; body?: { PlaybackPositionTicks?: number } }> = [];
  t.mock.method(jellyfin, 'requestJson', async (url: string, opts?: { method?: string; body?: never }) => {
    if (opts?.method) calls.push({ path: url, body: opts.body });
    return { RunTimeTicks: 1000 };
  });
  const saved = () => calls.filter((c) => !c.path.startsWith('/Sessions/'));

  await jellyfin.reportPlaybackProgress('i', 'i', 500, false);
  assert.equal(saved()[0]?.path, '/UserItems/i/UserData');
  assert.equal(saved()[0]?.body?.PlaybackPositionTicks, 500);
  calls.length = 0;
  await jellyfin.reportPlaybackProgress('i', 'i', 10, false);
  await jellyfin.reportPlaybackProgress('i', 'i', 950, false);
  assert.equal(saved().length, 0);
  await jellyfin.reportPlaybackStopped('i', 'i', 10);
  assert.equal(saved()[0]?.body?.PlaybackPositionTicks, 0);
  calls.length = 0;
  await jellyfin.reportPlaybackStopped('i', 'i', 950);
  assert.equal(saved()[0]?.path, '/Users/u1/PlayedItems/i');
});
