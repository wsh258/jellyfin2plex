// Takes a new Jellyfin server through first-run setup, adds the test libraries and waits for the scan.
// Prints the API key and the ID of the viewing user as shell assignments.
const JELLYFIN = process.env.JELLYFIN_URL;
const ADMIN = { name: 'admin', password: 'e2e-admin-password' };
const VIEWER = { name: 'viewer', password: 'e2e-viewer-password' };
const CLIENT = 'MediaBrowser Client="e2e", Device="e2e", DeviceId="e2e", Version="1"';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what, check, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (err) {
      last = err;
    }
    await sleep(1000);
  }
  throw new Error(`Timed out waiting for ${what}`, { cause: last });
}

let token = '';

async function call(method, path, body) {
  const res = await fetch(`${JELLYFIN}${path}`, {
    method,
    headers: {
      Authorization: token ? `${CLIENT}, Token="${token}"` : CLIENT,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : undefined;
}

await until('Jellyfin to start', () => call('GET', '/System/Info/Public'));
// The wizard's endpoints answer a little later than the public ones.
await until('the setup wizard', () =>
  call('POST', '/Startup/Configuration', {
    UICulture: 'en-US',
    MetadataCountryCode: 'US',
    PreferredMetadataLanguage: 'en',
  }).then(() => true),
);
await call('GET', '/Startup/User'); // Creates the first user, which the next call renames.
await call('POST', '/Startup/User', { Name: ADMIN.name, Password: ADMIN.password });
await call('POST', '/Startup/Complete');

token = (await call('POST', '/Users/AuthenticateByName', { Username: ADMIN.name, Pw: ADMIN.password })).AccessToken;

for (const [name, type, path] of [
  ['Movies', 'movies', '/media/movies'],
  ['Shows', 'tvshows', '/media/shows'],
]) {
  await call('POST', `/Library/VirtualFolders?name=${name}&collectionType=${type}&refreshLibrary=false`, {
    LibraryOptions: {
      PathInfos: [{ Path: path }],
      // Empty lists of fetchers: a title is whatever the file is called.
      TypeOptions: ['Movie', 'Series', 'Season', 'Episode'].map((t) => ({
        Type: t,
        MetadataFetchers: [],
        ImageFetchers: [],
      })),
    },
  });
}

// One scan for both: scans started by adding libraries one after another can miss the second.
await call('POST', '/Library/Refresh');

const viewer = await call('POST', '/Users/New', { Name: VIEWER.name, Password: VIEWER.password });

await until('the library scan', async () => {
  const { Items } = await call(
    'GET',
    `/Users/${viewer.Id}/Items?Recursive=true&IncludeItemTypes=Movie,Episode&Fields=MediaSources`,
  );
  const ready = Items.filter((item) => item.MediaSources?.[0]?.RunTimeTicks > 0);
  if (ready.length === 4) return true;
  throw new Error(`only found ${ready.map((item) => item.Name).join(', ') || 'nothing'}`);
});

await call('POST', '/Auth/Keys?app=jellyfin2plex');
const key = (await call('GET', '/Auth/Keys')).Items.find((k) => k.AppName === 'jellyfin2plex').AccessToken;

console.log(`API_KEY=${key}`);
console.log(`USER_ID=${viewer.Id}`);
