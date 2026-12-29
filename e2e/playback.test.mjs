// Drives the proxy the way Plex apps do, against a real Jellyfin server, and decodes what comes back.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import { TOKENS } from './fakeplextv.mjs';

const PLEX = process.env.PLEX_URL;
const JELLYFIN = process.env.JELLYFIN_URL;
const API_KEY = process.env.API_KEY;
const USER_ID = process.env.USER_ID;
const run = promisify(execFile);

// What the apps say about themselves decides how the proxy plays a file to them.
const CLIENTS = {
  ps5: { product: 'Plex for PlayStation', platform: 'PlayStation 5' },
  web: { product: 'Plex Web', platform: 'Chrome' },
  android: { product: 'Plex for Android', platform: 'Android' },
};

function plexUrl(path, params = {}, client = 'ps5', session = '') {
  const url = new URL(path, PLEX);
  const all = {
    ...params,
    'X-Plex-Token': TOKENS.server,
    'X-Plex-Client-Identifier': `e2e-${client}`,
    'X-Plex-Product': CLIENTS[client].product,
    'X-Plex-Platform': CLIENTS[client].platform,
    ...(session ? { 'X-Plex-Session-Identifier': session } : {}),
  };
  for (const [key, value] of Object.entries(all)) url.searchParams.set(key, String(value));
  return url.href;
}

async function get(url, headers = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(60_000) });
  const body = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, body };
}

async function plex(path, params, client, session) {
  const res = await get(plexUrl(path, params, client, session), { Accept: 'application/json' });
  assert.equal(res.status, 200, `${path}: HTTP ${res.status} ${res.body.toString().slice(0, 200)}`);
  return res.body.length ? JSON.parse(res.body).MediaContainer : undefined;
}

async function jellyfinItem(name, type = 'Movie') {
  const url = `${JELLYFIN}/Users/${USER_ID}/Items?Recursive=true&IncludeItemTypes=${type}&SearchTerm=${encodeURIComponent(name)}`;
  const res = await get(url, { 'X-Emby-Token': API_KEY, Authorization: `MediaBrowser Token="${API_KEY}"` });
  assert.equal(res.status, 200);
  return JSON.parse(res.body).Items[0];
}

async function eventually(what, check, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await check();
    } catch (err) {
      if (Date.now() > deadline) throw new Error(`Still not true: ${what}`, { cause: err });
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

/** Plays a stream or file right through with ffmpeg, failing on any decoding error. */
async function decode(input) {
  const { stdout, stderr } = await run(
    'ffmpeg',
    ['-hide_banner', '-nostdin', '-v', 'error', '-xerror', '-i', input,
      '-map', '0:v:0', '-map', '0:a:0', '-progress', 'pipe:1', '-f', 'null', '-'],
    { timeout: 120_000 },
  );
  assert.equal(stderr.trim(), '', 'ffmpeg reported errors');
  const last = (key) => Number(stdout.match(new RegExp(`^${key}=(\\d+)`, 'gm')).at(-1).split('=')[1]);
  return { frames: last('frame'), seconds: last('out_time_us') / 1e6 };
}

/** The whole 30 seconds of 25 fps test pattern, give or take what a transcoder pads or trims. */
function assertWholeFilm({ frames, seconds }) {
  assert.ok(frames >= 740 && frames <= 760, `decoded ${frames} frames, expected about 750`);
  assert.ok(seconds >= 29.5 && seconds <= 31, `decoded ${seconds}s, expected about 30s`);
}

async function probe(buffer, name) {
  const file = `/tmp/${name}`;
  await writeFile(file, buffer);
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries',
    'stream=codec_name:packet=pts_time', '-of', 'json', file]);
  const data = JSON.parse(stdout);
  return { codec: data.streams[0].codec_name, pts: data.packets.map((p) => Number(p.pts_time)) };
}

/** Title to Plex metadata, filled from the library listings. */
const movies = {};
let sections;

before(async () => {
  sections = (await plex('/library/sections')).Directory;
  const movieSection = sections.find((s) => s.type === 'movie');
  for (const item of (await plex(`/library/sections/${movieSection.key}/all`)).Metadata) movies[item.title] = item;
});

const playPath = (title) => `/library/metadata/${movies[title].ratingKey}`;
const partOf = async (title, client) => (await plex(playPath(title), {}, client)).Metadata[0].Media[0].Part[0];
const decide = (title, client, protocol, session) =>
  plex('/video/:/transcode/universal/decision', { path: playPath(title), protocol, directPlay: 1 }, client, session);
const decisionOf = async (...args) => (await decide(...args)).Metadata[0].Media[0].Part[0];

describe('library', () => {
  test('both Jellyfin libraries appear', () => {
    assert.deepEqual(sections.map((s) => [s.title, s.type]).sort(), [['Movies', 'movie'], ['Shows', 'show']]);
  });

  test('movies are listed with their duration', () => {
    assert.deepEqual(Object.keys(movies).sort(), ['Direct', 'Legacy', 'Remux']);
    for (const movie of Object.values(movies)) {
      assert.ok(Math.abs(movie.duration - 30_000) < 1000, `${movie.title}: ${movie.duration}ms`);
    }
  });

  test('a show can be browsed down to its episode', async () => {
    const section = sections.find((s) => s.type === 'show');
    const [show] = (await plex(`/library/sections/${section.key}/all`)).Metadata;
    assert.equal(show.title, 'Pattern Show');
    const [season] = (await plex(`/library/metadata/${show.ratingKey}/children`)).Metadata;
    const [episode] = (await plex(`/library/metadata/${season.ratingKey}/children`)).Metadata;
    assert.equal(episode.type, 'episode');
    assert.equal(episode.index, 1);
  });

  test('XML is the default, with elements named by type', async () => {
    const xml = async (path) => {
      const res = await get(plexUrl(path));
      assert.equal(res.status, 200, path);
      assert.match(res.headers.get('content-type'), /^text\/xml/);
      const body = res.body.toString();
      assert.match(body, /^<\?xml version="1\.0" encoding="UTF-8"\?>\s*<MediaContainer /);
      return body;
    };
    assert.match(await xml('/library/sections'), /<Directory [^>]*title="Movies"/);
    const movie = await xml(playPath('Direct'));
    assert.match(movie, /<Video [^>]*title="Direct"/);
    assert.match(movie, /<Media [^>]*>\s*<Part [^>]*key="/);
  });

  test('search finds a movie', async () => {
    const { Hub } = await plex('/hubs/search', { query: 'Remux' });
    assert.ok(Hub.some((hub) => hub.Metadata?.some((item) => item.title === 'Remux')));
  });
});

describe('direct play', () => {
  for (const client of Object.keys(CLIENTS)) {
    test(`${client} is told to play the MP4 as it is`, async () => {
      assert.equal((await decisionOf('Direct', client, 'http')).decision, 'directplay');
    });
  }

  test('the file arrives whole and decodes', async () => {
    const { key } = await partOf('Direct', 'ps5');
    const whole = await get(plexUrl(key));
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get('content-type'), 'video/mp4');
    assert.equal(whole.body.length, Number(whole.headers.get('content-length')));
    assertWholeFilm(await decode(plexUrl(key)));

    const part = await get(plexUrl(key), { Range: 'bytes=1000-1999' });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), `bytes 1000-1999/${whole.body.length}`);
    assert.deepEqual(part.body, whole.body.subarray(1000, 2000));
  });
});

describe('DASH, as the PS5 plays what it cannot play directly', () => {
  for (const [title, videoDecision] of [['Remux', 'copy'], ['Legacy', 'transcode']]) {
    test(`${title}: video ${videoDecision}, and the whole stream decodes`, async () => {
      const session = `dash-${title}`;
      const part = await decisionOf(title, 'ps5', 'dash', session);
      assert.equal(part.decision, 'transcode');
      assert.equal(part.Stream.find((s) => s.streamType === 1).decision, videoDecision);
      const mpd = plexUrl('/video/:/transcode/universal/start.mpd', { path: playPath(title) }, 'ps5', session);
      assertWholeFilm(await decode(mpd));
    });
  }

  test('a late segment can be fetched first, as when seeking', async () => {
    const session = 'dash-seek';
    await decide('Legacy', 'ps5', 'dash', session);
    const mpdUrl = plexUrl('/video/:/transcode/universal/start.mpd', { path: playPath('Legacy') }, 'ps5', session);
    const mpd = (await get(mpdUrl)).body.toString();
    // The timeline appears once for video and again for audio; the first is enough.
    const timeline = mpd.match(/<SegmentTimeline>([\s\S]*?)<\/SegmentTimeline>/)[1];
    const durations = [...timeline.matchAll(/<S [^>]*?d="(\d+)"(?: r="(\d+)")?/g)].flatMap(([, d, r]) =>
      Array(1 + Number(r ?? 0)).fill(Number(d) / 1e6),
    );
    assert.ok(durations.length > 2, `only ${durations.length} segments`);
    // Two thirds of the way through: far past anything transcoded in order by the time it is asked for.
    const target = Math.floor((durations.length * 2) / 3);
    const startsAt = durations.slice(0, target).reduce((a, b) => a + b, 0);
    const base = mpd.match(/initialization="([^"$]+)\$RepresentationID\$/)[1];

    for (const [rep, codec] of [['0', 'h264'], ['1', 'aac']]) {
      const fetchAsset = async (name) => {
        const res = await get(new URL(`${base}${rep}/${name}`, mpdUrl).href);
        assert.equal(res.status, 200, `${rep}/${name}: HTTP ${res.status}`);
        return res.body;
      };
      const segment = await fetchAsset(`${target}.m4s`);
      const media = await probe(Buffer.concat([await fetchAsset('header'), segment]), `seek-${rep}.mp4`);
      assert.equal(media.codec, codec);
      const first = Math.min(...media.pts);
      assert.ok(Math.abs(first - startsAt) < 2, `segment ${target} starts at ${first}s, expected ${startsAt}s`);
    }
  });
});

describe('HLS, as Plex Web plays it', () => {
  test('the MKV is converted and the whole stream decodes', async () => {
    const session = 'hls-web';
    assert.equal((await decisionOf('Remux', 'web', 'hls', session)).decision, 'transcode');
    const url = plexUrl('/video/:/transcode/universal/start.m3u8', { path: playPath('Remux') }, 'web', session);
    const master = (await get(url)).body.toString();
    assert.match(master, /#EXTM3U/);
    assert.ok(!master.includes(API_KEY), 'the Jellyfin API key leaked into the playlist');
    assertWholeFilm(await decode(url));
  });
});

describe('subtitles', () => {
  const streamOf = async (codec) =>
    (await partOf('Remux', 'ps5')).Stream.find((s) => s.streamType === 3 && s.codec === codec);

  const fetchSubtitle = async (stream, format) => {
    const session = `subs-${stream.codec}-${format}`;
    await decide('Remux', 'ps5', 'dash', session);
    const res = await get(
      plexUrl('/video/:/transcode/universal/subtitles',
        { path: playPath('Remux'), subtitleStreamID: stream.id, format }, 'ps5', session),
    );
    assert.equal(res.status, 200);
    return { type: res.headers.get('content-type'), text: res.body.toString() };
  };

  test('the SRT file beside the movie is served as SRT and WebVTT', async () => {
    const stream = await streamOf('srt');
    const srt = await fetchSubtitle(stream, 'srt');
    assert.match(srt.type, /^application\/x-subrip/);
    assert.match(srt.text, /00:00:20,000 --> 00:00:24,000\s+Second test line/);
    const vtt = await fetchSubtitle(stream, 'vtt');
    assert.match(vtt.type, /^text\/vtt/);
    assert.match(vtt.text, /^WEBVTT/);
    assert.match(vtt.text, /First test line/);
  });

  test('embedded ASS is converted to SRT without its styling', async () => {
    const { text } = await fetchSubtitle(await streamOf('ass'), 'srt');
    assert.match(text, /Styled\s+test line/);
    assert.doesNotMatch(text, /\\pos|\{|\\N/);
  });
});

describe('watch state reaches Jellyfin', () => {
  const timeline = (state, time) =>
    plex('/:/timeline',
      { ratingKey: movies.Direct.ratingKey, state, time, duration: 30_000 }, 'ps5', 'progress');

  test('the resume position is saved', async () => {
    await timeline('playing', 1000);
    await timeline('paused', 12_000);
    await timeline('stopped', 12_000);
    await eventually('Jellyfin holds a resume position of 12s', async () => {
      const item = await jellyfinItem('Direct');
      assert.equal(item.UserData.PlaybackPositionTicks, 120_000_000);
    });
  });

  test('the movie is then offered under Continue Watching', async () => {
    await eventually('Direct is in the hub with its position', async () => {
      const { Metadata } = await plex('/hubs/continueWatching/items');
      assert.equal(Metadata?.find((item) => item.title === 'Direct')?.viewOffset, 12_000);
    });
  });

  test('stopping at the end marks it watched', async () => {
    await timeline('stopped', 29_000);
    await eventually('Jellyfin holds it as watched', async () => {
      const { UserData } = await jellyfinItem('Direct');
      assert.equal(UserData.Played, true);
      assert.equal(UserData.PlaybackPositionTicks, 0);
    });
  });

  test('a transcoding is shown as one, with its details', async () => {
    const session = 'dashboard';
    await decide('Legacy', 'web', 'dash', session);
    const report = (state) =>
      plex('/:/timeline',
        { ratingKey: movies.Legacy.ratingKey, state, time: 1000, duration: 30_000 }, 'web', session);
    // As a browser does, ask for the stream without the session identifier which the timeline carries.
    const mpdUrl = plexUrl('/video/:/transcode/universal/start.mpd', { path: playPath('Legacy') }, 'web');
    const mpd = (await get(mpdUrl)).body.toString();
    const base = mpd.match(/initialization="([^"$]+)\$RepresentationID\$/)[1];
    for (const name of ['0/header', '0/0.m4s']) {
      assert.equal((await get(new URL(base + name, mpdUrl).href)).status, 200, name);
    }
    await eventually('Jellyfin lists the transcoding', async () => {
      await report('playing');
      const res = await get(`${JELLYFIN}/Sessions`, { Authorization: `MediaBrowser Token="${API_KEY}"` });
      const playing = JSON.parse(res.body).filter((s) => s.NowPlayingItem?.Name === 'Legacy');
      assert.deepEqual(playing.map((s) => s.PlayState.PlayMethod), ['Transcode']);
      assert.ok(playing[0].TranscodingInfo, 'no transcoding details');
    });
    await report('stopped');
  });

  test('scrobble and unscrobble mark it watched and unwatched', async () => {
    for (const [endpoint, played] of [['scrobble', true], ['unscrobble', false]]) {
      await plex(`/:/${endpoint}`, { key: movies.Direct.ratingKey, identifier: 'com.plexapp.plugins.library' });
      assert.equal((await jellyfinItem('Direct')).UserData.Played, played, endpoint);
    }
  });
});
