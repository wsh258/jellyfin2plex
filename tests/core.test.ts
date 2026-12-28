import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { ADMIN_TOKEN_FILE, resolveAdminToken } from '../src/admin/token.js';
import { createLogger, describeError, redactText, unredacted } from '../src/logger.js';
import { createAdminHandler, createAdminServer, handleAdminRequest, type AdminContext } from '../src/admin/ui.js';
import { loadConfig } from '../src/config.js';
import { JellyfinClient } from '../src/jellyfin/client.js';
import { DualServer, type DualServerOptions } from '../src/net/dualServer.js';
import { pipeToResponse } from '../src/net/pipeToResponse.js';
import { authenticateRequest, buildPlexContext, resetAuthCaches } from '../src/plex/auth.js';
import { estimateMediaSize, mapJellyfinItemToPlex, normalizeContainer, ticksToMs } from '../src/plex/mapper.js';
import { buildSplitDashMpd, resetFfmpegAvailability } from '../src/plex/playback/dashManager.js';
import { decidePlayback } from '../src/plex/playback/decision.js';
import { splitFmp4Init, splitFmp4Segment } from '../src/plex/playback/fmp4Split.js';
import { buildTimelineDashMpd, extractMasterCodecs, parseJellyfinHlsPlaylist } from '../src/plex/playback/jellyfinDash.js';
import {
  buildLocalHlsMasterPlaylist,
  buildLocalHlsVodPlaylist,
  rewriteLocalHlsPlaylist,
  LocalHlsManager,
} from '../src/plex/playback/localHlsManager.js';
import { readLines, sanitizeMediaOutput } from '../src/plex/playback/mediaOutput.js';
import {
  getStrmProbeCacheCount,
  mapFormatToContainer,
  needsStrmProbe,
  probeStrmUrl,
  resolveDirectContentType,
} from '../src/plex/playback/strmProbe.js';
import {
  cleanSubtitleText,
  disposePlaybackManagers,
  parseSubtitleProfileFormat,
  resolveTranscodeSubtitleFormat,
  rewriteHlsPlaylist,
  subtitleContentType,
} from '../src/plex/routes/playback.js';
import { createPlexHandler } from '../src/plex/router.js';
import { marshalPlex, sendPlex, setPlexCorsHeaders } from '../src/plex/serializer.js';
import { parseAccessTokensXml, PlexTvDisabledError, PlexTvError } from '../src/plextv/client.js';
import { generatePlexDirectCsr, generateSelfSignedCert } from '../src/plextv/csr.js';
import { GdmResponder } from '../src/plextv/gdm.js';
import { PubsubPresence } from '../src/plextv/pubsub.js';
import { PlexRegistrar } from '../src/plextv/registrar.js';
import type { PlexDeps } from '../src/plex/types.js';
import { Store } from '../src/store.js';

test('marshalPlex serializes XML and JSON per PMS conventions', () => {
  const container = {
    size: 2,
    allowSync: false,
    claimed: true,
    Metadata: [
      {
        ratingKey: '10001',
        type: 'movie',
        title: 'Test & "Movie"',
        addedAt: 1700000000,
        Media: [{ id: 10001, container: 'mp4', hasVoiceActivity: false }],
      },
      {
        ratingKey: '10002',
        type: 'show',
        title: 'Test Show',
        leafCount: 12,
      },
    ],
  };

  const xml = marshalPlex(container, 'xml');
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(xml, /allowSync="0"/);
  assert.match(xml, /claimed="1"/);
  assert.match(xml, /<Video ratingKey="10001"/);
  assert.match(xml, /title="Test &amp; &quot;Movie&quot;"/);
  assert.match(xml, /<Directory ratingKey="10002"/);
  assert.match(xml, /hasVoiceActivity="0"/);

  const jsonRaw = marshalPlex(container, 'json');
  const parsed = JSON.parse(jsonRaw) as { MediaContainer: Record<string, unknown> };
  assert.equal(parsed.MediaContainer.allowSync, false);
  assert.equal(parsed.MediaContainer.claimed, true);
  assert.ok(Array.isArray(parsed.MediaContainer.Metadata));
  assert.equal((parsed.MediaContainer.Metadata as Array<{ type: string }>)[0].type, 'movie');

  const myPlex = { _tag: 'MyPlex', username: 'owner', mappingState: 'mapped', signInState: 'ok' };
  const myPlexJson = JSON.parse(marshalPlex(myPlex, 'json')) as { MyPlex: Record<string, unknown> };
  assert.equal(myPlexJson.MyPlex.username, 'owner');
  assert.equal(myPlexJson.MyPlex.signInState, 'ok');
  assert.match(marshalPlex(myPlex, 'xml'), /<MyPlex username="owner"/);
});

test('generatePlexDirectCsr emits NEW CERTIFICATE REQUEST matching private key and raw subject', () => {
  const { csrPem, keyPem, publicKeyPem } = generatePlexDirectCsr('*.abcd1234.plex.direct');
  assert.match(csrPem, /^-----BEGIN NEW CERTIFICATE REQUEST-----/);
  assert.match(csrPem, /-----END NEW CERTIFICATE REQUEST-----\n$/);
  assert.match(keyPem, /-----BEGIN PRIVATE KEY-----/);
  const priv = crypto.createPrivateKey(keyPem);
  const derivedPub = crypto.createPublicKey(priv).export({ type: 'spki', format: 'pem' });
  assert.equal(derivedPub, publicKeyPem);

  // Also ensure verbatim DER subject sequence works
  const dummySubjectDer = Buffer.from([0x30, 0x00]); // minimal empty SEQUENCE
  const csr2 = generatePlexDirectCsr('*.deadbeef.plex.direct', dummySubjectDer);
  assert.match(csr2.csrPem, /^-----BEGIN NEW CERTIFICATE REQUEST-----/);
});

test('generateSelfSignedCert produces parseable X.509 cert matching key', () => {
  const { certPem, keyPem } = generateSelfSignedCert('jellyfin2plex.local', 30);
  const cert = new crypto.X509Certificate(certPem);
  assert.match(cert.subject, /CN=jellyfin2plex\.local/);
  const privPub = crypto.createPublicKey(crypto.createPrivateKey(keyPem)).export({ type: 'spki', format: 'der' });
  assert.ok(privPub.equals(cert.publicKey.export({ type: 'spki', format: 'der' })));
});

test('DualServer serves HTTP and HTTPS on the exact same port', async () => {
  const server = new DualServer({
    handler: (req, res) => {
      const proto = 'encrypted' in req.socket && req.socket.encrypted ? 'https' : 'http';
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ url: req.url, proto }));
    },
    fallbackCommonName: 'localhost',
  });

  const port = await server.listen(0, '127.0.0.1');
  try {
    const httpBody = await new Promise<string>((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${port}/identity`, (res) => {
          let buf = '';
          res.on('data', (c) => (buf += c));
          res.on('end', () => resolve(buf));
        })
        .on('error', reject);
    });
    assert.deepEqual(JSON.parse(httpBody), { url: '/identity', proto: 'http' });

    const httpsBody = await new Promise<string>((resolve, reject) => {
      https
        .get(`https://127.0.0.1:${port}/identity`, { rejectUnauthorized: false }, (res) => {
          let buf = '';
          res.on('data', (c) => (buf += c));
          res.on('end', () => resolve(buf));
        })
        .on('error', reject);
    });
    assert.deepEqual(JSON.parse(httpsBody), { url: '/identity', proto: 'https' });
  } finally {
    await server.close();
  }
});

test('Store persists idMap, sections (including split mixed library), and track selections', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-store-'));
  try {
    const store1 = new Store(tmpDir);
    const k1 = store1.getOrAssignRatingKey('AABBCCDDEEFF00112233445566778899');
    const k2 = store1.getOrAssignRatingKey('11223344556677889900aabbccddeeff');
    assert.equal(k2, k1 + 1);
    store1.syncSections([
      { libraryId: 'lib1', type: 'show', title: 'Local (TV Shows)', sourceName: 'Local', isSplit: true },
      { libraryId: 'lib1', type: 'movie', title: 'Local (Movies)', sourceName: 'Local', isSplit: true },
    ]);
    store1.setTrackSelection(k1, { audioStreamIndex: 2, subtitleStreamIndex: 3 });
    store1.flushIdMap();

    const store2 = new Store(tmpDir);
    assert.equal(store2.getJellyfinId(k1), 'aabbccddeeff00112233445566778899');
    assert.equal(store2.getRatingKey('aabbccddeeff00112233445566778899'), k1);
    assert.equal(store2.getSections().length, 2);
    assert.equal(store2.getSectionById(1)?.title, 'Local (TV Shows)');
    assert.equal(store2.getSectionById(2)?.title, 'Local (Movies)');
    assert.deepEqual(store2.getTrackSelection(k1), { audioStreamIndex: 2, subtitleStreamIndex: 3 });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mapper estimates STRM size and converts Jellyfin metadata accurately', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-map-'));
  try {
    const store = new Store(tmpDir);
    const durationMs = ticksToMs(71_322_240_000)!;
    assert.equal(durationMs, 7_132_224);

    const est = estimateMediaSize({ Id: 'x', Size: 160, Bitrate: 2_000_000 }, durationMs);
    assert.ok(est > 1_000_000_000, `Expected estimated size > 1GB, got ${est}`);

    const mapped = mapJellyfinItemToPlex(
      {
        Id: 'caef1f9e1aeb1c05edacad4d159f4c16',
        Name: 'Kim Ji-young, Born 1982',
        Type: 'Movie',
        ProductionYear: 2019,
        RunTimeTicks: 71_322_240_000,
        ProviderIds: { Tmdb: '591273', Imdb: 'tt11052808' },
        Genres: ['Drama'],
        ImageTags: { Primary: 'tag1' },
        BackdropImageTags: ['bd1'],
        MediaSources: [
          {
            Id: 'caef1f9e1aeb1c05edacad4d159f4c16',
            Container: 'mov,mp4,m4a,3gp,3g2,mj2',
            Size: 160,
            Bitrate: 2_114_796,
            IsRemote: true,
            RunTimeTicks: 71_322_240_000,
            MediaStreams: [
              { Type: 'Video', Index: 0, Codec: 'h264', Width: 1920, Height: 1080, AverageFrameRate: 23.976 },
              { Type: 'Audio', Index: 1, Codec: 'aac', Channels: 2, IsDefault: true },
              { Type: 'Subtitle', Index: 2, Codec: 'subrip', Language: 'zho', IsExternal: true },
            ],
          },
        ],
      },
      store,
      { sectionId: 1, libraryId: 'lib-strm', type: 'movie', title: 'Movies strm', uuid: 'u1', sourceName: 'Movies strm', isSplit: false },
    );

    assert.equal(mapped.type, 'movie');
    assert.equal(mapped.duration, 7_132_224);
    assert.equal(mapped.year, 2019);
    const media = (mapped.Media as Array<Record<string, unknown>>)[0];
    assert.equal(media.container, 'mp4');
    assert.equal(media.videoCodec, 'h264');
    const part = (media.Part as Array<Record<string, unknown>>)[0];
    assert.ok(Number(part.size) > 1_000_000_000);
    const streams = part.Stream as Array<Record<string, unknown>>;
    assert.equal(streams.length, 3);
    assert.equal(streams[2].codec, 'srt');
    assert.match(String(streams[2].key), /^\/library\/streams\/\d+\?format=srt$/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('decidePlayback applies PS5, Web, and Native rules properly', () => {
  // PS5 MP4 H.264 AAC -> Direct Play
  const ps5Mp4 = decidePlayback({
    container: 'mp4',
    videoCodec: 'h264',
    audioCodec: 'aac',
    audioChannels: 2,
    directPlayRequested: true,
    directStreamRequested: true,
    protocol: 'dash',
    subtitlesMode: 'auto',
    platform: 'PlayStation',
    product: 'Plex for PlayStation',
    device: 'PS5',
    profileName: 'PlayStation 4 App',
  });
  assert.equal(ps5Mp4.kind, 'directplay');
  assert.equal(ps5Mp4.generalDecisionCode, 1000);

  // PS5 MKV HEVC AAC -> DASH remux (copy video & copy audio)
  const ps5Mkv = decidePlayback({
    container: 'mkv',
    videoCodec: 'hevc',
    audioCodec: 'aac',
    audioChannels: 2,
    directPlayRequested: true,
    directStreamRequested: true,
    protocol: 'dash',
    subtitlesMode: 'auto',
    platform: 'PlayStation',
    product: 'Plex for PlayStation',
    device: 'PS5',
    profileName: 'PlayStation 4 App',
  });
  assert.equal(ps5Mkv.kind, 'transcode');
  assert.equal(ps5Mkv.targetProtocol, 'dash');
  assert.equal(ps5Mkv.videoDecision, 'copy');
  assert.equal(ps5Mkv.audioDecision, 'copy');

  // PS5 MP4 with PGS image subtitle -> burn-in transcode
  const ps5Pgs = decidePlayback({
    container: 'mp4',
    videoCodec: 'h264',
    audioCodec: 'aac',
    audioChannels: 2,
    selectedSubtitleCodec: 'pgs',
    directPlayRequested: true,
    directStreamRequested: true,
    protocol: 'hls',
    subtitlesMode: 'auto',
    platform: 'PlayStation',
    product: 'Plex for PlayStation',
    device: 'PS5',
    profileName: 'PlayStation 4 App',
  });
  assert.equal(ps5Pgs.kind, 'transcode');
  assert.equal(ps5Pgs.videoDecision, 'transcode');
  assert.equal(ps5Pgs.burnSubtitles, true);

  // Native client (Infuse) MKV -> Direct Play
  const infuseMkv = decidePlayback({
    container: 'mkv',
    videoCodec: 'hevc',
    audioCodec: 'truehd',
    audioChannels: 8,
    directPlayRequested: true,
    directStreamRequested: true,
    protocol: 'hls',
    subtitlesMode: 'auto',
    platform: 'tvOS',
    product: 'Infuse',
    device: 'Apple TV',
    profileName: '',
  });
  assert.equal(infuseMkv.kind, 'directplay');
});

test('rewriteHlsPlaylist strips Jellyfin api_key and proxies URIs', () => {
  const input = [
    '#EXTM3U',
    '#EXT-X-MAP:URI="hls1/main/-1.mp4?MediaSourceId=abc&api_key=SECRET123&runtimeTicks=0"',
    '#EXTINF:6.000000,',
    'hls1/main/0.mp4?MediaSourceId=abc&api_key=SECRET123&runtimeTicks=0',
    'main.m3u8?MediaSourceId=abc&ApiKey=SECRET123',
  ].join('\n');
  const out = rewriteHlsPlaylist(input, 'sess-1', '');
  assert.doesNotMatch(out, /SECRET123/);
  assert.doesNotMatch(out, /api_key/i);
  assert.match(out, /URI="\/video\/:\/transcode\/universal\/session\/sess-1\/hls1\/main\/-1\.mp4\?MediaSourceId=abc&runtimeTicks=0"/);
  assert.match(out, /^\/video\/:\/transcode\/universal\/session\/sess-1\/hls1\/main\/0\.mp4\?MediaSourceId=abc&runtimeTicks=0$/m);
  assert.match(out, /^\/video\/:\/transcode\/universal\/session\/sess-1\/main\.m3u8\?MediaSourceId=abc$/m);
});

test('parseAccessTokensXml reads an empty list and refuses anything which is not the whole document', () => {
  for (const empty of [
    '<?xml version="1.0" encoding="UTF-8"?>\n<MediaContainer size="0"/>\n',
    '\uFEFF<?xml version="1.0"?><MediaContainer friendlyName="a>b" size="0">\n</MediaContainer>',
    '<access_tokens type="array"/>',
    '<!-- none --><access_tokens></access_tokens>',
  ]) {
    assert.deepEqual(parseAccessTokensXml(empty), [], empty);
  }
  assert.deepEqual(parseAccessTokensXml('<MediaContainer><access_token device="a>b" token="t"/></MediaContainer>'), ['t']);
  for (const bad of [
    '',
    '<?xml version="1.0"?>',
    '<!DOCTYPE html><html><body>Down for maintenance</body></html>',
    '<html/>',
    '<errors><error>Invalid token</error></errors>',
    '{"errors":[]}',
    '<MediaContainer',
    '<MediaContainer size="2"><access_token token="a"/>',
    '<MediaContainer size="2"><access_token token="a"/><access_token tok',
    '<access_tokens><access_token><token>a</token></access_token></access_tokens>',
    '<MediaContainer><SharedServer accessToken="a"/></MediaContainer>',
    '<MediaContainer/><html></html>',
  ]) {
    assert.throws(() => parseAccessTokensXml(bad), /plex\.tv access list/, bad);
  }
});

test('parseAccessTokensXml extracts deduplicated tokens from <access_token> and <token> elements', () => {
  const xml = `
    <access_tokens>
      <access_token device="PS5-030" token="tok_ps5" owned="1" username="u" id="1"/>
      <access_token device="Microsoft Edge" token="tok_edge" owned="1" username="u" id="1"/>
      <access_token device="Dup" token="tok_ps5" owned="1" username="u" id="1"/>
      <token token="tok_legacy" />
    </access_tokens>
  `;
  assert.deepEqual(parseAccessTokensXml(xml), ['tok_ps5', 'tok_edge', 'tok_legacy']);
});

test('setPlexCorsHeaders echoes Access-Control-Request-Headers and sets Private Network Access', () => {
  const headers = new Map<string, string>();
  const fakeReq = {
    headers: {
      origin: 'https://app.plex.tv',
      'access-control-request-headers': 'X-Plex-Token, X-Plex-Client-Capabilities',
    },
  } as unknown as http.IncomingMessage;
  const fakeRes = {
    setHeader(k: string, v: string) {
      headers.set(k.toLowerCase(), v);
    },
  } as unknown as http.ServerResponse;
  setPlexCorsHeaders(fakeReq, fakeRes);
  assert.equal(headers.get('access-control-allow-origin'), 'https://app.plex.tv');
  assert.equal(headers.get('vary'), 'Origin');
  assert.equal(headers.get('access-control-allow-private-network'), 'true');
  assert.equal(headers.get('access-control-allow-headers'), 'X-Plex-Token, X-Plex-Client-Capabilities');
});

test('subtitle handling: ASS burn-in decision, SRT sidecar, tag cleaning, and mapper keys', () => {
  // PS5 external ASS with subtitles=auto -> burn-in transcode
  const ps5Ass = decidePlayback({
    container: 'mp4',
    videoCodec: 'h264',
    audioCodec: 'aac',
    audioChannels: 2,
    selectedSubtitleCodec: 'ass',
    selectedSubtitleIsExternal: true,
    directPlayRequested: true,
    directStreamRequested: true,
    protocol: 'dash',
    subtitlesMode: 'auto',
    platform: 'PlayStation',
    product: 'Plex for PlayStation 5',
    device: 'PS5',
    profileName: '',
  });
  assert.equal(ps5Ass.kind, 'transcode');
  assert.equal(ps5Ass.burnSubtitles, true);
  assert.equal(ps5Ass.videoDecision, 'transcode');

  // PS5 SRT with subtitles=auto -> sidecar direct play
  const ps5Srt = decidePlayback({
    container: 'mp4',
    videoCodec: 'h264',
    audioCodec: 'aac',
    audioChannels: 2,
    selectedSubtitleCodec: 'srt',
    selectedSubtitleIsExternal: true,
    directPlayRequested: true,
    directStreamRequested: true,
    protocol: 'dash',
    subtitlesMode: 'auto',
    platform: 'PlayStation',
    product: 'Plex for PlayStation 5',
    device: 'PS5',
    profileName: '',
  });
  assert.equal(ps5Srt.kind, 'directplay');
  assert.equal(ps5Srt.burnSubtitles, false);
  assert.equal(ps5Srt.subtitleDecision, 'sidecar');

  // Infuse external ASS -> direct play
  const infuseAss = decidePlayback({
    container: 'mkv',
    videoCodec: 'hevc',
    audioCodec: 'flac',
    audioChannels: 2,
    selectedSubtitleCodec: 'ass',
    selectedSubtitleIsExternal: true,
    directPlayRequested: true,
    directStreamRequested: true,
    protocol: 'hls',
    subtitlesMode: 'auto',
    platform: 'tvOS',
    product: 'Infuse',
    device: 'Apple TV',
    profileName: '',
  });
  assert.equal(infuseAss.kind, 'directplay');
  assert.equal(infuseAss.burnSubtitles, false);

  // cleanSubtitleText strips BOM, normalizes CRLF, strips ASS override blocks & converts \N while keeping raw ASS intact
  const sample = '{\\fad(1000,0)\\pos(960,20)}Café\\Nworld';
  assert.equal(cleanSubtitleText(sample, 'srt'), 'Café\nworld');
  assert.equal(cleanSubtitleText(sample, 'vtt'), 'Café\nworld');
  assert.equal(cleanSubtitleText(sample, 'ass'), sample);
  assert.equal(
    cleanSubtitleText('\uFEFF1\r\n00:00:01,000 --> 00:00:02,000\r\nCafé\\Nworld', 'srt'),
    '1\n00:00:01,000 --> 00:00:02,000\nCafé\nworld',
  );

  // mapper exposes key ONLY for external text subtitles, omits index on external tracks,
  // and shifts embedded container indices by preceding external streams
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-submap-'));
  try {
    const store = new Store(tmpDir);
    const mapped = mapJellyfinItemToPlex(
      {
        Id: 'abc00000000000000000000000000001',
        Name: 'SubTest',
        Type: 'Movie',
        MediaSources: [
          {
            Id: 'abc00000000000000000000000000001',
            Container: 'mkv',
            Size: 500_000_000,
            MediaStreams: [
              { Type: 'Subtitle', Index: 0, Codec: 'ass', IsExternal: true, IsTextSubtitleStream: true, SupportsExternalStream: true },
              { Type: 'Video', Index: 1, Codec: 'h264', Width: 1920, Height: 1080 },
              { Type: 'Audio', Index: 2, Codec: 'aac', Channels: 2, IsDefault: true },
              { Type: 'Subtitle', Index: 3, Codec: 'subrip', IsExternal: false, IsTextSubtitleStream: true, SupportsExternalStream: true },
              { Type: 'Subtitle', Index: 4, Codec: 'pgssub', IsExternal: false, IsTextSubtitleStream: false, SupportsExternalStream: false },
            ],
          },
        ],
      },
      store,
    );
    const part = ((mapped.Media as Array<Record<string, unknown>>)[0].Part as Array<Record<string, unknown>>)[0];
    const streams = part.Stream as Array<Record<string, unknown>>;
    assert.equal(streams[0].index, undefined);
    assert.match(String(streams[0].key), /^\/library\/streams\/\d+000\?format=ass$/);
    assert.equal(streams[1].index, 0);
    assert.equal(streams[2].index, 1);
    assert.equal(streams[3].index, 2);
    assert.equal(streams[3].key, undefined);
    assert.equal(streams[4].index, 3);
    assert.equal(streams[4].key, undefined);

    // Non-native clients (PS5 / Web) receive sidecar SRT keys for embedded text subtitles too, never PGS
    const ps5Mapped = mapJellyfinItemToPlex(
      {
        Id: 'abc00000000000000000000000000002',
        Name: 'SubTestPS5',
        Type: 'Movie',
        MediaSources: [
          {
            Id: 'abc00000000000000000000000000002',
            Container: 'mkv',
            Size: 500_000_000,
            MediaStreams: [
              { Type: 'Video', Index: 0, Codec: 'h264', Width: 1920, Height: 1080 },
              { Type: 'Audio', Index: 1, Codec: 'aac', Channels: 2, IsDefault: true },
              { Type: 'Subtitle', Index: 2, Codec: 'subrip', IsExternal: false, IsTextSubtitleStream: true },
              { Type: 'Subtitle', Index: 3, Codec: 'ass', IsExternal: false, IsTextSubtitleStream: true },
              { Type: 'Subtitle', Index: 4, Codec: 'pgssub', IsExternal: false, IsTextSubtitleStream: false },
            ],
          },
        ],
      },
      store,
      undefined,
      { exposeEmbeddedSubtitleKeys: true },
    );
    const ps5Part = ((ps5Mapped.Media as Array<Record<string, unknown>>)[0].Part as Array<Record<string, unknown>>)[0];
    const ps5Streams = ps5Part.Stream as Array<Record<string, unknown>>;
    assert.match(String(ps5Streams[2].key), /^\/library\/streams\/\d+002\?format=srt$/);
    assert.equal(ps5Streams[2].format, 'srt');
    assert.match(String(ps5Streams[3].key), /^\/library\/streams\/\d+003\?format=srt$/);
    assert.equal(ps5Streams[3].format, 'srt');
    assert.equal(ps5Streams[4].key, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('fmp4Split splits muxed init and segment cleanly and builds RLE SegmentTimeline MPD', () => {
  const box = (type: string, ...payloads: Buffer[]) => {
    const payload = Buffer.concat(payloads);
    const hdr = Buffer.alloc(8);
    hdr.writeUInt32BE(8 + payload.length, 0);
    hdr.write(type, 4, 4, 'ascii');
    return Buffer.concat([hdr, payload]);
  };
  const makeTrak = (trackId: number, handler: string) => {
    const tkhdPayload = Buffer.alloc(84); // version 0
    tkhdPayload.writeUInt32BE(trackId, 12);
    const hdlrPayload = Buffer.alloc(24);
    hdlrPayload.write(handler, 8, 4, 'ascii');
    return box('trak', box('tkhd', tkhdPayload), box('mdia', box('hdlr', hdlrPayload)));
  };
  const makeTrex = (trackId: number) => {
    const p = Buffer.alloc(24);
    p.writeUInt32BE(trackId, 4);
    return box('trex', p);
  };
  const ftyp = box('ftyp', Buffer.from('isom0000', 'ascii'));
  const init = Buffer.concat([
    ftyp,
    box('moov', box('mvhd', Buffer.alloc(16)), makeTrak(1, 'vide'), makeTrak(2, 'soun'), box('mvex', makeTrex(1), makeTrex(2))),
  ]);

  const vInit = splitFmp4Init(init, 'vide')!;
  const aInit = splitFmp4Init(init, 'soun')!;
  assert.equal(vInit.trackId, 1);
  assert.equal(aInit.trackId, 2);
  assert.ok(vInit.buffer.includes(Buffer.from('vide', 'ascii')));
  assert.ok(!vInit.buffer.includes(Buffer.from('soun', 'ascii')));
  assert.ok(aInit.buffer.includes(Buffer.from('soun', 'ascii')));
  assert.ok(!aInit.buffer.includes(Buffer.from('vide', 'ascii')));

  // Build synthetic segment with track 1 (10 bytes: 'V'*10) and track 2 (6 bytes: 'A'*6)
  const makeTraf = (trackId: number, dataOffset: number, sampleSizes: number[]) => {
    const tfhd = Buffer.alloc(8);
    tfhd.writeUInt32BE(trackId, 4);
    const trun = Buffer.alloc(12 + sampleSizes.length * 4);
    trun.writeUInt32BE(0x000201, 0); // data_offset + sample_size
    trun.writeUInt32BE(sampleSizes.length, 4);
    trun.writeInt32BE(dataOffset, 8);
    sampleSizes.forEach((s, idx) => trun.writeUInt32BE(s, 12 + idx * 4));
    return box('traf', box('tfhd', tfhd), box('trun', trun));
  };
  const mfhd = box('mfhd', Buffer.alloc(8));
  const dummyTraf1 = makeTraf(1, 0, [4, 6]);
  const dummyTraf2 = makeTraf(2, 0, [6]);
  const moofSize = 8 + mfhd.length + dummyTraf1.length + dummyTraf2.length;
  const realMoof = box('moof', mfhd, makeTraf(1, moofSize + 8, [4, 6]), makeTraf(2, moofSize + 8 + 10, [6]));
  const mdat = box('mdat', Buffer.from('VVVVVVVVVVAAAAAA', 'ascii'));
  const seg = Buffer.concat([box('styp', Buffer.from('msdh', 'ascii')), realMoof, mdat]);

  const vSeg = splitFmp4Segment(seg, 1);
  const aSeg = splitFmp4Segment(seg, 2);
  assert.ok(vSeg.includes(Buffer.from('VVVVVVVVVV', 'ascii')));
  assert.ok(!vSeg.includes(Buffer.from('AAAAAA', 'ascii')));
  assert.ok(aSeg.includes(Buffer.from('AAAAAA', 'ascii')));
  assert.ok(!aSeg.includes(Buffer.from('VVVVVVVVVV', 'ascii')));

  // Verify patched trun data_offset points straight to start of mdat payload
  const checkDataOff = (singleSeg: Buffer, expectedPayload: string) => {
    const moofPos = singleSeg.indexOf(Buffer.from('moof', 'ascii')) - 4;
    const trunPos = singleSeg.indexOf(Buffer.from('trun', 'ascii')) - 4;
    const dataOff = singleSeg.readInt32BE(trunPos + 16);
    assert.equal(singleSeg.toString('ascii', moofPos + dataOff, moofPos + dataOff + expectedPayload.length), expectedPayload);
  };
  checkDataOff(vSeg, 'VVVVVVVVVV');
  checkDataOff(aSeg, 'AAAAAA');

  // Verify playlist parser + RLE MPD
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:CODECS="avc1.424029,mp4a.40.2"\nmain.m3u8';
  assert.deepEqual(extractMasterCodecs(master), { videoCodecStr: 'avc1.424029', audioCodecStr: 'mp4a.40.2' });
  const parsed = parseJellyfinHlsPlaylist(
    '#EXTM3U\n#EXT-X-MAP:URI="hls1/main/-1.mp4?runtimeTicks=0"\n#EXTINF:3.0,\nhls1/main/0.mp4\n#EXTINF:3.0,\nhls1/main/1.mp4\n#EXTINF:2.5,\nhls1/main/2.mp4',
    'http://jf/videos/abc',
    'KEY1',
  );
  assert.equal(parsed.segments.length, 3);
  assert.match(parsed.initUrl, /api_key=KEY1/);
  const mpd = buildTimelineDashMpd({
    sessionId: 's1',
    durationMs: 8500,
    segments: parsed.segments,
    width: 1920,
    height: 1080,
    videoCodecStr: 'avc1.424029',
    audioCodecStr: 'mp4a.40.2',
    hasAudio: true,
    audioChannels: 2,
    audioSampleRate: 48000,
    videoBitrateBps: 8_000_000,
    audioBitrateBps: 256_000,
  });
  assert.match(mpd, /<S t="0" d="3000000" r="1" \/>/);
  assert.match(mpd, /<S d="2500000" \/>/);
});

test('sendPlex preserves pre-set Cache-Control header', () => {
  const headers = new Map<string, string>();
  const mockReq = { headers: { accept: 'application/json' }, url: '/test', method: 'GET' } as unknown as http.IncomingMessage;
  const mockRes = {
    statusCode: 0,
    getHeader: (k: string) => headers.get(k.toLowerCase()),
    setHeader: (k: string, v: unknown) => { headers.set(k.toLowerCase(), String(v)); },
    end: () => {},
  } as unknown as http.ServerResponse;

  mockRes.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  sendPlex(mockReq, mockRes, { size: 0 });
  assert.equal(headers.get('cache-control'), 'no-store, no-cache, must-revalidate');
});

test('Store drops persisted non-Jellyfin sections', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-legacy-store-'));
  try {
    const section = (sectionId: number, provider: string) => ({
      sectionId,
      libraryId: `${provider}:main`,
      type: 'movie',
      title: provider,
      uuid: `uuid-${sectionId}`,
      sourceName: provider,
      isSplit: false,
      provider,
    });
    fs.writeFileSync(
      path.join(dir, 'idmap.json'),
      JSON.stringify({ sections: [section(1, 'jellyfin'), section(2, 'bilibili'), section(3, 'live')], nextSectionId: 4 }),
    );
    assert.deepEqual(
      new Store(dir).getSections().map((s) => s.sectionId),
      [1],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('STRM Content-Type sanitizer, needsStrmProbe, ASS sidecar preference', () => {
  assert.equal(resolveDirectContentType('application/x-www-form-urlencoded; charset=utf-8', 'video/mp4'), 'video/mp4');
  assert.equal(resolveDirectContentType('text/html', 'video/x-matroska'), 'video/x-matroska');
  assert.equal(resolveDirectContentType('video/mp4', 'application/octet-stream'), 'video/mp4');
  assert.equal(resolveDirectContentType('audio/mp4', 'video/mp4'), 'audio/mp4');
  assert.equal(resolveDirectContentType(null, 'video/mp4'), 'video/mp4');

  assert.equal(
    needsStrmProbe(
      { Id: '1', Name: 'LOTR', Type: 'Movie' },
      { Id: '1', IsRemote: true, Protocol: 'Http', Container: 'strm', Path: 'https://example.com/a.mkv', MediaStreams: [] },
    ),
    true,
  );
  assert.equal(
    needsStrmProbe(
      { Id: '2', Name: 'Local', Type: 'Movie', RunTimeTicks: 10_000_000 },
      {
        Id: '2',
        IsRemote: false,
        Protocol: 'File',
        Container: 'mkv',
        Path: '/mnt/a.mkv',
        RunTimeTicks: 10_000_000,
        MediaStreams: [{ Type: 'Video', Index: 0 }],
      },
    ),
    false,
  );
  assert.equal(
    needsStrmProbe(
      { Id: '3', Name: 'ProbedMp4', Type: 'Movie', RunTimeTicks: 10_000_000 },
      {
        Id: '3',
        IsRemote: true,
        Protocol: 'Http',
        Container: 'mp4',
        Path: 'https://example.com/b.mp4',
        RunTimeTicks: 10_000_000,
        MediaStreams: [{ Type: 'Video', Index: 0 }],
      },
    ),
    false,
  );

  const assSidecar = decidePlayback({
    container: 'mkv',
    videoCodec: 'hevc',
    audioCodec: 'opus',
    audioChannels: 2,
    selectedSubtitleCodec: 'ass',
    directPlayRequested: false,
    directStreamRequested: true,
    protocol: 'dash',
    subtitlesMode: 'auto',
    platform: 'PlayStation',
    product: 'Plex for PlayStation 5',
    device: 'PlayStation 5',
    profileName: 'Generic',
    preferAssSidecar: true,
  });
  assert.equal(assSidecar.burnSubtitles, false);
  assert.equal(assSidecar.videoDecision, 'copy');
  assert.equal(assSidecar.subtitleDecision, 'sidecar');
});

test('RMVB container mapping, legacy codec rejection, HLS audio copy rules, and local HLS playlist rewriting', () => {
  assert.equal(mapFormatToContainer('rm'), 'rmvb');
  assert.equal(mapFormatToContainer('flv'), 'flv');
  assert.equal(mapFormatToContainer('asf'), 'asf');
  assert.equal(normalizeContainer('rmvb'), 'rmvb');
  assert.equal(normalizeContainer('rm'), 'rmvb');
  assert.equal(normalizeContainer(undefined, 'https://example.com/movie.rmvb'), 'rmvb');
  assert.equal(normalizeContainer('asf'), 'asf');
  assert.equal(normalizeContainer('ogg'), 'ogg');

  for (const container of ['rmvb', 'mkv']) {
    const dec = decidePlayback({
      container,
      videoCodec: 'rv40',
      audioCodec: 'cook',
      audioChannels: 2,
      directPlayRequested: true,
      directStreamRequested: true,
      protocol: 'hls',
      subtitlesMode: 'auto',
      platform: 'Android',
      product: 'Plex for Android (Mobile)',
      device: 'Android',
      profileName: 'Generic',
    });
    assert.equal(dec.kind, 'transcode');
    assert.equal(dec.videoDecision, 'transcode');
    assert.equal(dec.audioDecision, 'transcode');
    assert.equal(dec.targetVideoCodec, 'h264');
    assert.equal(dec.targetAudioCodec, 'aac');
  }

  for (const audioCodec of ['dca', 'flac']) {
    const dec = decidePlayback({
      container: 'mkv',
      videoCodec: 'h264',
      audioCodec,
      audioChannels: 6,
      directPlayRequested: false,
      directStreamRequested: true,
      protocol: 'hls',
      subtitlesMode: 'auto',
      platform: 'Android',
      product: 'Plex for Android (Mobile)',
      device: 'Android',
      profileName: 'Generic',
    });
    assert.equal(dec.audioDecision, 'transcode');
    assert.equal(dec.targetAudioCodec, 'aac');
  }

  for (const audioCodec of ['ac3', 'aac']) {
    const dec = decidePlayback({
      container: 'mkv',
      videoCodec: 'h264',
      audioCodec,
      audioChannels: 6,
      directPlayRequested: false,
      directStreamRequested: true,
      protocol: 'hls',
      subtitlesMode: 'auto',
      platform: 'Android',
      product: 'Plex for Android (Mobile)',
      device: 'Android',
      profileName: 'Generic',
    });
    assert.equal(dec.audioDecision, 'copy');
    assert.equal(dec.targetAudioCodec, audioCodec);
  }

  const master = buildLocalHlsMasterPlaylist('sess-abc', {
    width: 1280,
    height: 720,
    videoCodec: 'h264',
    audioCodec: 'aac',
    bandwidthBps: 4_000_000,
    hasAudio: true,
  });
  assert.match(master, /^#EXTM3U/m);
  assert.match(master, /\/video\/:\/transcode\/universal\/session\/sess-abc\/localhls\/index\.m3u8/);

  const rewritten = rewriteLocalHlsPlaylist(
    '#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4.000,\nseg_00000.ts\n#EXTINF:4.000,\nseg_00001.ts\n',
    'sess-abc',
  );
  assert.match(rewritten, /^\/video\/:\/transcode\/universal\/session\/sess-abc\/localhls\/seg_00000\.ts$/m);
  assert.match(rewritten, /^\/video\/:\/transcode\/universal\/session\/sess-abc\/localhls\/seg_00001\.ts$/m);
});

test('buildLocalHlsVodPlaylist emits full VOD playlist and remote STRMs ignore bitrate caps', () => {
  const vod0 = buildLocalHlsVodPlaylist('sess-1', 10_500, 4, 0);
  assert.match(vod0, /#EXT-X-PLAYLIST-TYPE:VOD/);
  assert.match(vod0, /#EXT-X-ENDLIST/);
  const segs0 = vod0.split('\n').filter((l) => l.endsWith('.ts'));
  assert.equal(segs0.length, 3);
  assert.match(segs0[0], /\/video\/:\/transcode\/universal\/session\/sess-1\/localhls\/seg_00000\.ts$/);
  assert.match(segs0[2], /\/video\/:\/transcode\/universal\/session\/sess-1\/localhls\/seg_00002\.ts$/);
  assert.match(vod0, /#EXTINF:2\.500000,/);

  const vod4 = buildLocalHlsVodPlaylist('sess-1', 10_500, 4, 4);
  const segs4 = vod4.split('\n').filter((l) => l.endsWith('.ts'));
  assert.equal(segs4.length, 2);
  assert.match(vod4, /#EXTINF:2\.500000,/);

  for (const [label, platform, product, device, profileName, protocol] of [
    ['android', 'Android', 'Plex for Android (Mobile)', 'Android', 'Generic', 'hls'],
    ['ps5', 'PlayStation', 'Plex for PlayStation', 'PS5', 'PlayStation', 'dash'],
  ] as const) {
    const dec = decidePlayback({
      container: 'mkv',
      videoCodec: 'hevc',
      audioCodec: 'truehd',
      audioChannels: 8,
      directPlayRequested: false,
      directStreamRequested: true,
      protocol,
      subtitlesMode: 'auto',
      sourceBitrateKbps: 60_000,
      maxVideoBitrateKbps: 20_000,
      platform,
      product,
      device,
      profileName,
      isRemoteStrm: true,
    });
    assert.equal(dec.videoDecision, 'copy', `${label} should copy STRM HEVC video`);
    assert.equal(dec.audioDecision, 'transcode', `${label} should transcode TrueHD audio`);
  }
});

test('buildSplitDashMpd picks accurate HEVC profile/level and PS5 skips PGS burn-in for remote STRMs', () => {
  const base = {
    sessionId: 'ps5-s1',
    durationMs: 600_000,
    segmentDurationSec: 6,
    videoCodec: 'hevc',
    audioCodec: 'aac',
    audioChannels: 6,
    audioSampleRate: 48000,
    videoBitrateBps: 8_000_000,
    audioBitrateBps: 256_000,
  };
  assert.match(buildSplitDashMpd({ ...base, width: 3840, height: 2160, videoBitDepth: 10 }), /codecs="hvc1\.2\.4\.L153\.B0"/);
  assert.match(buildSplitDashMpd({ ...base, width: 1920, height: 1080, videoBitDepth: 10 }), /codecs="hvc1\.2\.4\.L120\.B0"/);
  assert.match(buildSplitDashMpd({ ...base, width: 1920, height: 1080, videoBitDepth: 8 }), /codecs="hvc1\.1\.6\.L120\.90"/);

  const strmPgs = decidePlayback({
    container: 'mkv',
    videoCodec: 'hevc',
    audioCodec: 'ac3',
    audioChannels: 6,
    selectedSubtitleCodec: 'pgs',
    directPlayRequested: false,
    directStreamRequested: true,
    protocol: 'dash',
    subtitlesMode: 'auto',
    platform: 'PlayStation',
    product: 'Plex for PlayStation 5',
    device: 'PS5',
    profileName: 'Generic',
    isRemoteStrm: true,
  });
  assert.equal(strmPgs.burnSubtitles, false);
  assert.equal(strmPgs.videoDecision, 'copy');
  assert.equal(strmPgs.subtitleDecision, 'none');

  const strmPgsBurn = decidePlayback({
    container: 'mkv',
    videoCodec: 'hevc',
    audioCodec: 'ac3',
    audioChannels: 6,
    selectedSubtitleCodec: 'pgs',
    directPlayRequested: false,
    directStreamRequested: true,
    protocol: 'dash',
    subtitlesMode: 'burn',
    platform: 'PlayStation',
    product: 'Plex for PlayStation 5',
    device: 'PS5',
    profileName: 'Generic',
    isRemoteStrm: true,
  });
  assert.equal(strmPgsBurn.burnSubtitles, false);
  assert.equal(strmPgsBurn.videoDecision, 'copy');
  assert.equal(strmPgsBurn.subtitleDecision, 'none');

  const localPgs = decidePlayback({
    container: 'mkv',
    videoCodec: 'hevc',
    audioCodec: 'ac3',
    audioChannels: 6,
    selectedSubtitleCodec: 'pgs',
    directPlayRequested: false,
    directStreamRequested: true,
    protocol: 'dash',
    subtitlesMode: 'auto',
    platform: 'PlayStation',
    product: 'Plex for PlayStation 5',
    device: 'PS5',
    profileName: 'Generic',
    isRemoteStrm: false,
  });
  assert.equal(localPgs.burnSubtitles, true);
  assert.equal(localPgs.videoDecision, 'transcode');
  assert.equal(localPgs.subtitleDecision, 'burn');
});

test('subtitle profile parsing, format negotiation, MIME types, and VTT cleanup', () => {
  const lgSrtExtra =
    'add-limitation(scope=videoCodec&scopeName=h264&type=upperBound&name=video.level&value=51)' +
    '+add-transcode-target(type=subtitleProfile&context=all&protocol=http&container=srt&subtitleCodec=srt)';
  assert.equal(parseSubtitleProfileFormat(lgSrtExtra), 'srt');

  const assExtra =
    'add-transcode-target(type=subtitleProfile&context=streaming&protocol=http&container=ass&subtitleCodec=ass)';
  assert.equal(parseSubtitleProfileFormat(assExtra), 'ass');

  const replaceExtra =
    assExtra +
    '+add-transcode-target(type=subtitleProfile&context=all&protocol=http&replace=true&container=vtt&subtitleCodec=webvtt)';
  assert.equal(parseSubtitleProfileFormat(replaceExtra), 'vtt');

  assert.equal(parseSubtitleProfileFormat(''), null);
  assert.equal(
    parseSubtitleProfileFormat('add-transcode-target(type=videoProfile&context=streaming&protocol=hls&container=mpegts)'),
    null,
  );
  assert.equal(
    parseSubtitleProfileFormat('add-transcode-target(type=subtitleProfile&context=all&protocol=hls&container=vtt&subtitleCodec=vtt)'),
    null,
  );

  // PS5 defaults to SRT when neither query format nor profileExtra specifies one
  assert.equal(resolveTranscodeSubtitleFormat({ clientKind: 'playstation' }), 'srt');
  // PS5 respects subtitleCodec=ass from profileExtra or saved session
  assert.equal(resolveTranscodeSubtitleFormat({ profileExtra: assExtra, clientKind: 'playstation' }), 'ass');
  assert.equal(resolveTranscodeSubtitleFormat({ sessionProfileFormat: 'ass', clientKind: 'playstation' }), 'ass');
  // Plex Web defaults to ASS when query format and profileExtra are absent
  assert.equal(resolveTranscodeSubtitleFormat({ clientKind: 'web' }), 'ass');
  // Explicit query format overrides profileExtra and client defaults
  assert.equal(
    resolveTranscodeSubtitleFormat({ queryFormat: 'webvtt', profileExtra: assExtra, clientKind: 'playstation' }),
    'vtt',
  );
  assert.equal(
    resolveTranscodeSubtitleFormat({ queryFormat: 'vtt', clientKind: 'web' }),
    'vtt',
  );
  assert.equal(
    resolveTranscodeSubtitleFormat({ queryFormat: 'subrip', clientKind: 'web' }),
    'srt',
  );

  assert.equal(subtitleContentType('srt'), 'application/x-subrip; charset=utf-8');
  assert.equal(subtitleContentType('ass'), 'text/x-ssa; charset=utf-8');
  assert.equal(subtitleContentType('vtt'), 'text/vtt; charset=utf-8');

  const dirtyVtt =
    '\uFEFFWEBVTT\r\n\r\n' +
    'Region: id:subtitle width:80% lines:3 regionanchor:50%,100% viewportanchor:50%,90%\r\n\r\n' +
    '00:00:12.179 --> 00:00:13.555 region:subtitle line:90%\r\n' +
    'Ouch, ouch, ouch\r\n\r\n' +
    '00:00:16.433 --> 00:00:17.768 region:subtitle line:90%\r\n' +
    '{\\pos(960,20)}How could this happen…\r\n';
  assert.equal(
    cleanSubtitleText(dirtyVtt, 'vtt'),
    'WEBVTT\n\n00:00:12.179 --> 00:00:13.555\nOuch, ouch, ouch\n\n00:00:16.433 --> 00:00:17.768\nHow could this happen…\n',
  );
});

const ADMIN_TEST_TOKEN = 'test-admin-token-0123456789abcdef';

/** A registrar whose plex.tv calls are all stubbed; any other fetch fails the test. */
function makeClaimFixture(t: TestContext, enablePlexTv = true) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-claim-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Tests must not contact outside hosts');
  });
  const config = loadConfig({
    JELLYFIN_URL: 'http://127.0.0.1:1',
    JELLYFIN_API_KEY: 'k',
    DATA_DIR: tmpDir,
    ENABLE_PLEX_TV: String(enablePlexTv),
    ADVERTISE_IP: '192.168.1.2',
  });
  const store = new Store(tmpDir);
  const registrar = new PlexRegistrar({ config, store, onCertUpdated: () => {} });
  const exchange = t.mock.method(registrar.serverClient, 'exchangeClaim', async (c: string) => `token-for-${c}`);
  t.mock.method(registrar.serverClient, 'getUser', async () => ({ id: 7, username: 'owner', email: 'o@example.test' }));
  t.mock.method(registrar.serverClient, 'publishConnections', async () => {});
  t.mock.method(registrar.serverClient, 'registerServer', async () => {});
  t.mock.method(registrar.serverClient, 'getAccessTokens', async () => ['shared-token']);
  const createPin = t.mock.method(registrar.appClient, 'createPin', async () => ({ id: 1, code: 'c', clientIdentifier: 'x' }));
  t.mock.method(registrar.appClient, 'checkPin', async () => ({ id: 1, code: 'c', clientIdentifier: 'x', authToken: 'user' }));
  t.mock.method(registrar.appClient, 'getClaimToken', async () => 'claim-from-pin');
  const presenceStart = t.mock.method(registrar.presence, 'start', () => {});
  const presenceStop = t.mock.method(registrar.presence, 'stop', () => {});
  const certificate = t.mock.method(registrar.certManager, 'ensureCertificate', async () => true);
  const jellyfin = {
    getCachedSystemInfo: () => undefined,
    getResolvedUser: () => ({ id: 'u', name: 'n' }),
  } as unknown as PlexDeps['jellyfin'];
  const deps: PlexDeps = { config, store, jellyfin, registrar, activeSessions: new Map() };
  return { tmpDir, config, store, registrar, deps, exchange, createPin, presenceStart, presenceStop, certificate };
}

async function listenOnLoopback(t: TestContext, handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as { port: number }).port;
}

function localRequest(
  port: number,
  requestPath: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: requestPath, method: options.method ?? 'GET', headers: options.headers },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end(options.body);
  });
}

async function startAdmin(t: TestContext) {
  const fixture = makeClaimFixture(t);
  const ctx: AdminContext = { deps: fixture.deps, hasRealCert: () => false, adminToken: ADMIN_TEST_TOKEN };
  const port = await listenOnLoopback(t, (req, res) => {
    void handleAdminRequest(req, res, new URL(req.url ?? '/', 'http://x').pathname, ctx);
  });
  return { ...fixture, port };
}

test('admin API requires the token in a header and compares it exactly', async (t) => {
  const { port } = await startAdmin(t);
  const status = async (headers: Record<string, string>, query = '') =>
    (await localRequest(port, `/api/status${query}`, { headers })).status;

  assert.equal(await status({}), 401);
  assert.equal(await status({ 'X-Admin-Token': 'wrong' }), 401);
  assert.equal(await status({ Authorization: `Bearer ${ADMIN_TEST_TOKEN}x` }), 401);
  assert.equal(await status({}, `?token=${ADMIN_TEST_TOKEN}`), 401);
  assert.equal(await status({ 'X-Admin-Token': ADMIN_TEST_TOKEN }), 200);
  assert.equal(await status({ Authorization: `Bearer ${ADMIN_TEST_TOKEN}` }), 200);
  assert.equal((await localRequest(port, '/api/unclaim', { method: 'POST' })).status, 401);

  const page = await localRequest(port, '/');
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.body, new RegExp(ADMIN_TEST_TOKEN));
});

test('admin POSTs require a JSON content type and a same-host Origin', async (t) => {
  const { port, store } = await startAdmin(t);
  const post = async (extra: Record<string, string>) =>
    (
      await localRequest(port, '/api/settings/playback', {
        method: 'POST',
        headers: { 'X-Admin-Token': ADMIN_TEST_TOKEN, ...extra },
        body: JSON.stringify({ assSubtitleMode: 'burn' }),
      })
    ).status;
  const json = { 'Content-Type': 'application/json' };

  assert.equal(await post({}), 415);
  assert.equal(await post({ 'Content-Type': 'text/plain' }), 415);
  assert.equal(await post({ ...json, Origin: 'https://evil.example' }), 403);
  assert.equal(await post({ ...json, Origin: `http://127.0.0.1:${port + 1}` }), 403);
  assert.equal(await post({ ...json, Origin: 'null' }), 403);
  assert.equal(store.getState().assSubtitleMode, undefined);

  assert.equal(await post(json), 200);
  assert.equal(await post({ 'Content-Type': 'application/json; charset=utf-8', Origin: `http://127.0.0.1:${port}` }), 200);
  assert.equal(store.getState().assSubtitleMode, 'burn');
});

test('generated admin token is persisted with mode 0600, reused, and logged only once', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-token-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const lines: string[] = [];
  for (const level of ['log', 'warn'] as const) {
    t.mock.method(console, level, (line: string) => lines.push(line));
  }
  const file = path.join(tmpDir, ADMIN_TOKEN_FILE);

  const first = resolveAdminToken(tmpDir);
  assert.ok(Buffer.from(first, 'base64url').length >= 24);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(lines.join('\n').includes(first));

  lines.length = 0;
  fs.chmodSync(file, 0o644);
  assert.equal(resolveAdminToken(tmpDir), first);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(lines.join('\n').includes(file));
  assert.ok(!lines.join('\n').includes(first));

  lines.length = 0;
  assert.equal(resolveAdminToken(tmpDir, 'my-own-secret'), 'my-own-secret');
  assert.ok(!lines.join('\n').includes('my-own-secret'));

  fs.writeFileSync(file, '');
  assert.notEqual(resolveAdminToken(tmpDir), '');
});

test('the Plex port serves no admin panel', async (t) => {
  const { deps } = makeClaimFixture(t);
  const port = await listenOnLoopback(t, createPlexHandler({ deps }));
  for (const requestPath of ['/jellyfin2plex', '/jellyfin2plex/', '/jellyfin2plex/api/status']) {
    const res = await localRequest(port, requestPath);
    assert.equal(res.status, 404, requestPath);
    assert.doesNotMatch(res.body, /Jellyfin2Plex Admin|ownerEmail/);
  }
});

test('a claimed server refuses to be claimed again by any route', async (t) => {
  const { port, registrar, store, exchange, createPin, deps } = await startAdmin(t);
  await registrar.claimWithCode('claim-first');
  assert.equal(store.getState().plexToken, 'token-for-claim-first');

  await assert.rejects(registrar.claimWithCode('claim-second'), /already claimed/);
  await assert.rejects(registrar.startPinClaim(), /already claimed/);

  const headers = { 'X-Admin-Token': ADMIN_TEST_TOKEN, 'Content-Type': 'application/json' };
  const claim = await localRequest(port, '/api/claim', {
    method: 'POST',
    headers,
    body: JSON.stringify({ claimToken: 'claim-third' }),
  });
  assert.equal(claim.status, 409);
  assert.equal((await localRequest(port, '/api/pin/start', { method: 'POST', headers })).status, 409);

  const plexPort = await listenOnLoopback(t, createPlexHandler({ deps }));
  const viaPlex = await localRequest(plexPort, '/myplex/claim?token=claim-fourth', {
    method: 'POST',
    headers: { 'X-Plex-Token': 'token-for-claim-first' },
  });
  assert.equal(viaPlex.status, 400);

  assert.equal(store.getState().plexToken, 'token-for-claim-first');
  assert.equal(exchange.mock.callCount(), 1);
  assert.equal(createPin.mock.callCount(), 0);
});

test('a PIN flow that completes late cannot replace or restore a claim', async (t) => {
  const { registrar, store, exchange } = makeClaimFixture(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  await registrar.startPinClaim();
  await registrar.claimWithCode('claim-manual');
  t.mock.timers.tick(2000);
  await settle();
  assert.equal(store.getState().plexToken, 'token-for-claim-manual');
  assert.equal(registrar.getStatus().pendingPin?.status, 'error');
  assert.equal(exchange.mock.callCount(), 1);

  // Unclaim while the PIN check is waiting on plex.tv.
  registrar.unclaim();
  await registrar.startPinClaim();
  let release = () => {};
  t.mock.method(registrar.appClient, 'checkPin', () => new Promise((resolve) => {
    release = () => resolve({ id: 1, code: 'c', clientIdentifier: 'x', authToken: 'user' });
  }));
  t.mock.timers.tick(2000);
  registrar.unclaim();
  release();
  await settle();
  assert.equal(store.getState().claimed, false);
  assert.equal(store.getState().plexToken, undefined);
  assert.equal(exchange.mock.callCount(), 1);
});

test('a claim in progress is dropped if the server is unclaimed meanwhile', async (t) => {
  const { registrar, store } = makeClaimFixture(t);
  const pending = registrar.claimWithCode('claim-slow');
  registrar.unclaim();
  await assert.rejects(pending, /cancelled/);
  assert.equal(store.getState().claimed, false);
});

test('unclaim clears the claim, revokes tokens at once, and allows a new claim', async (t) => {
  const fixture = await startAdmin(t);
  const { port, registrar, store, deps, presenceStart, presenceStop } = fixture;
  const machineId = store.getState().machineIdentifier;
  // Claim with plex.tv integration on, so that presence is started.
  fixture.config.enablePlexTv = true;
  await registrar.claimWithCode('claim-first');
  assert.equal(presenceStart.mock.callCount(), 1);
  assert.deepEqual(store.getState().sharedTokens, ['shared-token']);

  const check = async (token: string) => {
    const req = {
      url: '/library/sections',
      headers: { 'x-plex-token': token },
      socket: { remoteAddress: '203.0.113.5' },
    } as unknown as http.IncomingMessage;
    return authenticateRequest(buildPlexContext(req, deps.config, store), deps);
  };
  // Verified through plex.tv, so this token is now cached as well as stored.
  assert.equal(await check('owner-device-token'), true);

  const res = await localRequest(port, '/api/unclaim', {
    method: 'POST',
    headers: { 'X-Admin-Token': ADMIN_TEST_TOKEN, 'Content-Type': 'application/json' },
  });
  assert.equal(res.status, 200);
  assert.equal(presenceStop.mock.callCount(), 1);
  const after = new Store(fixture.tmpDir).getState();
  assert.equal(after.claimed, false);
  assert.equal(after.plexToken, undefined);
  assert.equal(after.ownerId, undefined);
  assert.equal(after.ownerEmail, undefined);
  assert.deepEqual(after.sharedTokens, []);
  assert.equal(after.machineIdentifier, machineId);
  for (const token of ['token-for-claim-first', 'shared-token', 'owner-device-token']) {
    assert.equal(await check(token), false, token);
  }

  await registrar.claimWithCode('claim-second');
  assert.equal(presenceStart.mock.callCount(), 2);
  assert.equal(await check('owner-device-token'), true);
  assert.deepEqual(fixture.certificate.mock.calls.at(-1)?.arguments, ['token-for-claim-second', true]);
});

test('access tokens fetched before an unclaim are discarded', async (t) => {
  const { registrar, store, config } = makeClaimFixture(t);
  await registrar.claimWithCode('claim-first');
  config.enablePlexTv = true;
  const sync = registrar.syncSharedTokens();
  registrar.unclaim();
  await sync;
  assert.deepEqual(store.getState().sharedTokens, []);
});

test('restarting PubSub presence ignores the dropped connection', async (t) => {
  const requests: Array<EventEmitter & { destroyed: boolean }> = [];
  t.mock.method(https, 'request', () => {
    const req = Object.assign(new EventEmitter(), {
      destroyed: false,
      end() {},
      destroy() {
        req.destroyed = true;
      },
    });
    requests.push(req);
    return req;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let token = 'old';
  const presence = new PubsubPresence({
    client: { getPubsubServers: async () => [`${token}.example.test`] } as never,
    isEnabled: () => true,
    getCredentials: () => ({ ownerId: 1, machineId: 'm', token, ok: true }),
  });
  const connect = async () => {
    t.mock.timers.tick(100);
    await new Promise((resolve) => setImmediate(resolve));
  };

  presence.start();
  await connect();
  presence.stop();
  token = 'new';
  presence.start();
  await connect();
  assert.equal(requests.length, 2);

  requests[0].emit('error', new Error('socket hang up'));
  assert.equal(presence.getStatus().lastError, undefined);
  presence.stop();
  assert.equal(requests[1].destroyed, true);
});

const SESSION_BASE = '/video/:/transcode/universal/session/';

/** A claimed server in front of a loopback stand-in for Jellyfin, which records every request it gets. */
async function startPlayback(t: TestContext) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-play-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  disposePlaybackManagers();
  t.after(() => disposePlaybackManagers());

  const upstream: string[] = [];
  const jfPort = await listenOnLoopback(t, (req, res) => {
    const url = new URL(req.url ?? '/', 'http://jf');
    upstream.push(req.url ?? '');
    const q = 'MediaSourceId=src1&api_key=SECRET';
    if (url.pathname.endsWith('/master.m3u8')) {
      res.end(
        [
          '#EXTM3U',
          `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="en",URI="src1/Subtitles/2/subtitles.m3u8?SegmentLength=30&ApiKey=SECRET"`,
          '#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.640028,mp4a.40.2",SUBTITLES="subs"',
          `main.m3u8?${q}`,
          `#EXT-X-IMAGE-STREAM-INF:BANDWIDTH=1,URI="Trickplay/320/tiles.m3u8?${q}"`,
        ].join('\n'),
      );
    } else if (url.pathname.endsWith('/main.m3u8')) {
      res.end(
        `#EXTM3U\n#EXT-X-MAP:URI="hls1/main/-1.mp4?${q}&runtimeTicks=0"\n#EXTINF:6.0,\nhls1/main/0.mp4?${q}&runtimeTicks=0\n`,
      );
    } else if (url.pathname.endsWith('/subtitles.m3u8')) {
      res.end('#EXTM3U\n#EXTINF:30,\nstream.vtt?CopyTimestamps=true&StartPositionTicks=0&ApiKey=SECRET\n');
    } else {
      res.end('media-bytes');
    }
  });
  const jfUrl = `http://127.0.0.1:${jfPort}`;

  const config = loadConfig({
    JELLYFIN_URL: jfUrl,
    JELLYFIN_API_KEY: 'SECRET',
    DATA_DIR: tmpDir,
    TRANSCODE_DIR: path.join(tmpDir, 'transcode'),
  });
  const store = new Store(tmpDir);
  store.updateState({ claimed: true, plexToken: 'plex-token' });
  const streams = [
    { Type: 'Video', Index: 0, Codec: 'h264', Width: 1280, Height: 720 },
    { Type: 'Audio', Index: 1, Codec: 'aac', Channels: 2 },
  ];
  const item = (id: string, source: Record<string, unknown> = {}) => ({
    Id: id,
    Name: id,
    Type: 'Movie',
    RunTimeTicks: 600_000_000,
    MediaSources: [{ Id: 'src1', Container: 'mkv', RunTimeTicks: 600_000_000, MediaStreams: streams, ...source }],
  });
  const items = new Map([
    ['local', item('local')],
    ['strm', item('strm', { IsRemote: true, Protocol: 'Http', Path: `${jfUrl}/remote.mkv` })],
  ]);
  const stopped: string[] = [];
  const jellyfin = {
    baseUrl: jfUrl,
    apiKey: 'SECRET',
    authHeaders: () => ({}),
    buildUrl: (p: string, params: Record<string, unknown> = {}) =>
      `${jfUrl}${p}?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))}`,
    getItem: async (id: string) => items.get(id),
    stopActiveEncoding: async (_deviceId: string, playSessionId: string) => void stopped.push(playSessionId),
  } as unknown as PlexDeps['jellyfin'];
  const deps = { config, store, jellyfin, activeSessions: new Map() } as unknown as PlexDeps;
  const port = await listenOnLoopback(t, createPlexHandler({ deps }));

  const get = (requestPath: string, method = 'GET') => localRequest(port, requestPath, { method });
  const start = async (
    id: string,
    manifest: 'start.m3u8' | 'start.mpd',
    session = 'client-session',
    token = 'plex-token',
  ) => {
    const ratingKey = store.getOrAssignRatingKey(id);
    const res = await get(
      `/video/:/transcode/universal/${manifest}?path=/library/metadata/${ratingKey}&session=${session}&X-Plex-Token=${token}`,
    );
    assert.equal(res.status, 200);
    return res.body;
  };
  const control = (action: 'ping' | 'stop') =>
    get(`/video/:/transcode/universal/${action}?session=client-session&X-Plex-Token=plex-token`);
  return { get, start, control, upstream, stopped, store };
}

/** The URLs in a playlist, both on their own lines and in URI="..." attributes. */
function playlistUrls(body: string): string[] {
  return body
    .split('\n')
    .flatMap((line) => (line.startsWith('#') ? [...line.matchAll(/URI="([^"]+)"/g)].map((m) => m[1]) : [line]))
    .filter(Boolean);
}

test('tokenless HLS playback follows the handed-out playlist URLs', async (t) => {
  const { get, start, upstream } = await startPlayback(t);
  const master = await start('local', 'start.m3u8');
  const [subs, main, tiles] = playlistUrls(master);
  assert.match(main, /\/session\/[0-9a-f]{32}\/main\.m3u8\?/);
  assert.doesNotMatch(master, /SECRET|client-session/);
  assert.equal((await get(tiles)).status, 200);

  const media = await get(main);
  assert.equal(media.status, 200);
  const [init, segment] = playlistUrls(media.body);
  for (const url of [init, segment]) {
    assert.equal((await get(url)).body, 'media-bytes');
    assert.equal((await get(url, 'HEAD')).status, 200);
    // A native player may still add its own parameters; they are not passed on to Jellyfin.
    assert.equal((await get(`${url}&X-Plex-Client-Identifier=abc`)).status, 200);
  }
  assert.doesNotMatch(upstream.join(), /j2pSig|X-Plex/);
  assert.match(upstream.at(-1)!, /^\/videos\/local\/hls1\/main\/0\.mp4\?MediaSourceId=src1&runtimeTicks=0&api_key=SECRET$/);

  const [subSegment] = playlistUrls((await get(subs)).body);
  assert.match(subSegment, /\/src1\/Subtitles\/2\/stream\.vtt\?/);
  assert.equal((await get(subSegment)).status, 200);
});

test('tokenless session URLs cannot reach anything that was not handed out', async (t) => {
  const { get, start, upstream } = await startPlayback(t);
  const [, main] = playlistUrls(await start('local', 'start.m3u8'));
  const [, segment] = playlistUrls((await get(main)).body);
  const base = segment.slice(0, segment.indexOf('hls1/'));
  const query = segment.slice(segment.indexOf('?'));
  const before = upstream.length;

  for (const url of [
    `${base}stream?static=true`,
    `${base}stream${query}`,
    `${base}..%2f..%2fSystem%2fInfo`,
    `${base}hls1/..%2f..%2fSystem%2fInfo/0.mp4${query}`,
    `${base}hls1%2fmain%2f0.mp4${query}`,
    `${base}hls1%5cmain%5c0.mp4${query}`,
    segment.replace('MediaSourceId=src1', 'MediaSourceId=other'),
    segment.replace('/0.mp4', '/1.mp4'),
    `${segment}&MediaSourceId=other`,
    segment.replace(/&j2pSig=.*/, ''),
    main.replace(/\?.*/, ''),
    segment.replace(base, `${SESSION_BASE}client-session/`),
    `${SESSION_BASE}client-session/stream?static=true`,
  ]) {
    assert.equal((await get(url)).status, 404, url);
  }
  assert.equal(upstream.length, before);

  assert.equal((await get(segment, 'POST')).status, 401);
  assert.equal((await get(`${segment}&X-Plex-Token=plex-token`, 'DELETE')).status, 405);
  // Static is dropped even when appended to a genuine URL.
  assert.equal((await get(`${segment}&static=true`)).status, 200);
  assert.doesNotMatch(upstream.at(-1)!, /static/i);
});

test('idle HLS sessions expire, ping keeps them alive, and stop ends them', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000_000 });
  const { get, start, control, stopped } = await startPlayback(t);
  const [, main] = playlistUrls(await start('local', 'start.m3u8'));
  const minutes = (n: number) => {
    for (let i = 0; i < n; i++) t.mock.timers.tick(60_000);
  };

  minutes(20);
  assert.equal((await control('ping')).status, 200);
  minutes(20);
  assert.equal((await get(main)).status, 200);
  assert.deepEqual(stopped, []);
  minutes(32);
  assert.deepEqual(stopped, ['j2p-own-client-session']);
  assert.equal((await get(main)).status, 404);

  const [, again] = playlistUrls(await start('local', 'start.m3u8'));
  assert.notEqual(again.split('/')[6], main.split('/')[6]);
  assert.equal((await get(again)).status, 200);
  assert.equal((await control('stop')).status, 200);
  assert.equal(stopped.length, 2);
  assert.equal((await get(again)).status, 404);
});

test('DASH and local HLS URLs carry the random session component', async (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-bin-'));
  const oldPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = oldPath;
    fs.rmSync(bin, { recursive: true, force: true });
    resetFfmpegAvailability();
  });
  // Stands in for ffmpeg: writes one segment next to the requested output, then idles.
  fs.writeFileSync(
    path.join(bin, 'ffmpeg'),
    '#!/bin/sh\n[ "$1" = "-version" ] && exit 0\nfor last; do :; done\necho x > "$(dirname "$last")/seg_00000.ts"\nexec sleep 30\n',
    { mode: 0o755 },
  );
  process.env.PATH = `${bin}:${oldPath}`;
  resetFfmpegAvailability();
  const { get, start, control } = await startPlayback(t);
  const tokenOf = (body: string) => body.match(/session\/([0-9a-f]{32})\//)![1];

  // Jellyfin DASH, then local DASH: PS5 fetches the MPD twice and must get the same URLs.
  for (const [id, session] of [['local', 'dash-jf'], ['strm', 'dash-local']]) {
    const mpd = await start(id, 'start.mpd', session);
    assert.doesNotMatch(mpd, new RegExp(session));
    assert.equal(tokenOf(await start(id, 'start.mpd', session)), tokenOf(mpd));
    const byClientId = await get(`${SESSION_BASE}${session}/0/0.m4s`);
    assert.equal(byClientId.status, 404);
  }

  const master = await start('strm', 'start.m3u8');
  const [index] = playlistUrls(master);
  assert.equal(index, `${SESSION_BASE}${tokenOf(master)}/localhls/index.m3u8`);
  assert.equal(tokenOf(await start('strm', 'start.m3u8')), tokenOf(master));
  const [segment] = playlistUrls((await get(index)).body);
  assert.ok(segment.startsWith(`${SESSION_BASE}${tokenOf(master)}/localhls/seg_`));
  assert.equal((await get(segment)).status, 200);
  assert.equal((await get(segment.replace(tokenOf(master), 'client-session'))).status, 404);

  assert.equal((await control('ping')).status, 200);
  assert.equal((await control('stop')).status, 200);
  assert.equal((await get(segment)).status, 404);
});

/** A claimed server (owner id 7) whose plex.tv stubs know an owner device and a shared user. */
function makeSharingFixture(t: TestContext, env: Record<string, string> = {}) {
  const fixture = makeClaimFixture(t);
  resetAuthCaches();
  t.after(() => resetAuthCaches());
  const config = { ...fixture.config, enablePlexTv: true, ...loadConfigSubset(env) };
  fixture.store.updateState({ claimed: true, plexToken: 'server-token', ownerId: 7 });
  fixture.registrar.syncSharedTokens = async () => {
    fixture.store.updateState({ sharedTokens: ['friend-token', 'owner-listed'] });
  };
  const offline = { value: false };
  const getUser = t.mock.method(fixture.registrar.serverClient, 'getUser', async (token: string) => {
    if (offline.value) throw new Error('getaddrinfo ENOTFOUND plex.tv');
    if (token === 'revoked-token') throw new PlexTvError(401, 'HTTP 401');
    return { id: token.startsWith('owner') ? 7 : 8, username: token.startsWith('owner') ? 'owner' : 'friend' };
  });
  const deps: PlexDeps = { ...fixture.deps, config };
  const request = (token: string) =>
    ({
      url: '/library/sections',
      headers: { 'x-plex-token': token },
      socket: { remoteAddress: '203.0.113.5' },
    }) as unknown as http.IncomingMessage;
  const check = (token: string) => authenticateRequest(buildPlexContext(request(token), config, fixture.store), deps);
  const immediate = (token: string) => buildPlexContext(request(token), config, fixture.store).authenticated;
  return { ...fixture, config, deps, check, immediate, offline, getUser };
}

function loadConfigSubset(env: Record<string, string>) {
  const { jellyfinUserId, jellyfinUsername } = loadConfig(env);
  return { jellyfinUserId, jellyfinUsername };
}

test('without a chosen Jellyfin user only the Plex owner gets in', async (t) => {
  const lines: string[] = [];
  t.mock.method(console, 'warn', (line: string) => lines.push(line));
  const { check, immediate, store, offline, getUser, registrar, tmpDir } = makeSharingFixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });

  await registrar.syncSharedTokens();
  assert.equal(immediate('friend-token'), false);
  assert.equal(immediate('server-token'), true);
  assert.equal(await check('friend-token'), false);
  assert.equal(await check('revoked-token'), false);
  assert.equal(immediate('owner-listed'), false);
  assert.equal(await check('owner-listed'), true);
  assert.equal(immediate('owner-listed'), true);
  assert.deepEqual(
    new Store(tmpDir).getState().ownerTokens.map((o) => o.token),
    ['owner-listed'],
  );

  // A sync does not re-admit a refused token.
  await registrar.syncSharedTokens();
  assert.equal(immediate('friend-token'), false);
  assert.equal(await check('friend-token'), false);

  const warnings = lines.join('\n');
  assert.equal(warnings.match(/JELLYFIN_USERNAME/g)?.length, 1);
  assert.doesNotMatch(warnings, /friend-token|revoked-token/);

  // With plex.tv unreachable, verified owner devices keep working; others are refused only briefly.
  offline.value = true;
  resetAuthCaches();
  assert.equal(await check('owner-listed'), true);
  assert.equal(await check('owner-new'), false);
  const calls = getUser.mock.callCount();
  offline.value = false;
  assert.equal(await check('owner-new'), false);
  assert.equal(getUser.mock.callCount(), calls);
  t.mock.timers.tick(6000);
  assert.equal(await check('owner-new'), true);

  registrar.unclaim();
  assert.deepEqual(new Store(tmpDir).getState().ownerTokens, []);
  assert.equal(store.getState().claimed, false);
});

// One test each: the fixture mocks fetch, which only unwinds cleanly once per test.
const CHOSEN_USERS: Array<Record<string, string>> = [{ JELLYFIN_USERNAME: 'family' }, { JELLYFIN_USER_ID: 'abc' }];
for (const env of CHOSEN_USERS) {
  test(`setting ${Object.keys(env)[0]} lets people the server is shared with in`, async (t) => {
    const { check, immediate, registrar } = makeSharingFixture(t, env);
    assert.equal(await check('friend-token'), true);
    await registrar.syncSharedTokens();
    assert.equal(immediate('friend-token'), true);
    assert.equal(await check('stranger-token'), false);
  });
}

const HIDDEN_ID = 'f'.repeat(32);
const VISIBLE_ID = 'a'.repeat(32);
const PERSON_ID = 'b'.repeat(32);
const SERIES_ID = 'c'.repeat(32);
const LIBRARY_ID = 'd'.repeat(32);

/**
 * A real JellyfinClient behind the router, against a loopback Jellyfin where the user "family" cannot
 * see HIDDEN_ID but the API key can fetch anything.
 */
async function startJellyfin(t: TestContext, env: Record<string, string> = {}, admin = false) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-jf-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  disposePlaybackManagers();
  t.after(() => disposePlaybackManagers());

  const upstream: string[] = [];
  const movie = { Id: VISIBLE_ID, Name: 'Seen', Type: 'Movie', SeriesId: SERIES_ID, People: [{ Id: PERSON_ID }] };
  const users = [
    { Id: 'admin-id', Name: 'root', Policy: { IsAdministrator: true } },
    { Id: 'family-id', Name: 'Family', Policy: { IsAdministrator: admin } },
  ];
  const jfPort = await listenOnLoopback(t, (req, res) => {
    const url = new URL(req.url ?? '/', 'http://jf');
    upstream.push(`${req.method} ${url.pathname}`);
    const json = (body: unknown) => res.end(JSON.stringify(body));
    const userItem = url.pathname.match(/^\/Users\/[^/]+\/Items\/([^/]+)$/);
    if (url.pathname === '/Users') json(users);
    else if (url.pathname === '/System/Info') json({ ServerName: 'jf', Version: '10' });
    else if (url.pathname.endsWith('/Views')) json({ Items: [{ Id: LIBRARY_ID, Name: 'Films', CollectionType: 'movies' }] });
    else if (userItem && userItem[1] === HIDDEN_ID) {
      res.statusCode = 404;
      res.end();
    } else if (userItem) json({ ...movie, Id: userItem[1] });
    else if (/^\/Users\/[^/]+\/Items$/.test(url.pathname)) json({ Items: [movie], TotalRecordCount: 1 });
    else json({ Items: [] });
  });

  const config = loadConfig({
    JELLYFIN_URL: `http://127.0.0.1:${jfPort}`,
    JELLYFIN_API_KEY: 'SECRET',
    DATA_DIR: tmpDir,
    ...env,
  });
  const store = new Store(tmpDir);
  store.updateState({ claimed: true, plexToken: 'plex-token' });
  const jellyfin = new JellyfinClient(config, store);
  const deps = { config, store, jellyfin, activeSessions: new Map() } as unknown as PlexDeps;
  const port = await listenOnLoopback(t, createPlexHandler({ deps }));
  const call = (requestPath: string, method = 'GET') =>
    localRequest(port, requestPath, { method, headers: { 'X-Plex-Token': 'plex-token' } });
  return { call, jellyfin, store, upstream, users };
}

test('a chosen Jellyfin user that does not exist is an error, never the administrator', async (t) => {
  for (const [env, name] of [
    [{ JELLYFIN_USERNAME: 'famly' }, /JELLYFIN_USERNAME "famly" matches no Jellyfin user/],
    [{ JELLYFIN_USER_ID: 'gone' }, /JELLYFIN_USER_ID "gone" matches no Jellyfin user/],
  ] as const) {
    const { jellyfin, call, upstream } = await startJellyfin(t, env);
    await assert.rejects(jellyfin.initialize(), name);
    assert.equal(jellyfin.getResolvedUser().id, null);
    assert.equal((await call('/library/sections')).status, 500);
    assert.equal(upstream.some((r) => r.includes('admin-id')), false);
  }

  // It is retried, so correcting the user in Jellyfin is enough.
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { jellyfin, users } = await startJellyfin(t, { JELLYFIN_USERNAME: 'later' });
  await assert.rejects(jellyfin.ensureUserId(), /matches no Jellyfin user/);
  users.push({ Id: 'later-id', Name: 'Later', Policy: { IsAdministrator: false } });
  t.mock.timers.tick(61_000);
  assert.equal(await jellyfin.ensureUserId(), 'later-id');
});

test('mapping an administrator is warned about once', async (t) => {
  const lines: string[] = [];
  t.mock.method(console, 'warn', (line: string) => lines.push(line));
  for (const [env, admin, expected] of [
    [{}, false, 1],
    [{ JELLYFIN_USERNAME: 'family' }, true, 1],
    [{ JELLYFIN_USERNAME: 'family' }, false, 0],
    [{ JELLYFIN_USER_ID: 'family-id' }, false, 0],
  ] as const) {
    lines.length = 0;
    const { jellyfin } = await startJellyfin(t, env, admin);
    await Promise.all([jellyfin.ensureUserId(), jellyfin.ensureUserId()]);
    await jellyfin.ensureUserId();
    assert.equal(lines.filter((l) => /administrator.*non-admin/.test(l)).length, expected);
  }
});

test('client-supplied item IDs are checked against the mapped user before the API key is used', async (t) => {
  const { call, store, upstream } = await startJellyfin(t, { JELLYFIN_USERNAME: 'family' });
  const hidden = store.getOrAssignRatingKey(HIDDEN_ID);
  for (const key of [String(hidden), HIDDEN_ID]) {
    for (const element of ['thumb', 'art/1', 'banner']) {
      assert.equal((await call(`/library/metadata/${key}/${element}`)).status, 404);
    }
    assert.equal((await call(`/photo/:/transcode?url=/library/metadata/${key}/thumb`)).status, 404);
    assert.doesNotMatch((await call(`/library/metadata/${key}/related`)).body, /Hub/);
    assert.doesNotMatch((await call(`/hubs/metadata/${key}/related`)).body, /Hub/);
    await call(`/:/scrobble?key=${key}`);
    await call(`/:/unscrobble?key=${key}`);
    await call(`/:/timeline?ratingKey=${key}&state=playing&time=5000`);
    await call(`/:/timeline?ratingKey=${key}&state=stopped&time=5000`);
    for (const requestPath of [`/library/metadata/${key}`, `/library/metadata/${key}/children`, `/library/metadata/${key}/allLeaves`]) {
      assert.notEqual((await call(requestPath)).status, 200, requestPath);
    }
  }
  assert.equal((await call(`/library/streams/${hidden * 1000 + 2}`)).status, 404);
  assert.equal((await call(`/library/parts/${hidden}`, 'PUT')).status, 404);
  assert.notEqual((await call(`/library/parts/${hidden}/1/file.mkv`)).status, 200);
  // The only requests naming the hidden item are the user-scoped lookups.
  for (const request of upstream.filter((r) => r.includes(HIDDEN_ID))) {
    assert.equal(request, `GET /Users/family-id/Items/${HIDDEN_ID}`);
  }
});

test('images for items in user-scoped listings need no extra lookup', async (t) => {
  const { call, store, upstream } = await startJellyfin(t, { JELLYFIN_USERNAME: 'family' });
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  assert.equal((await call('/library/sections/1/all')).status, 200);
  const lookups = () => upstream.filter((r) => /^GET \/Users\/[^/]+\/Items\/[^/]+$/.test(r)).length;

  // The item itself, its cast and its series, by rating key.
  for (const id of [VISIBLE_ID, PERSON_ID, SERIES_ID]) {
    assert.equal((await call(`/library/metadata/${store.getOrAssignRatingKey(id)}/thumb/1`)).status, 200);
  }
  assert.equal((await call('/library/sections/1/thumb')).status, 200);
  assert.equal((await call('/photo/:/transcode?url=/library/sections/1/art')).status, 200);
  assert.equal(lookups(), 0);

  // An ID that has not been listed, or was listed long ago, is looked up once.
  const other = store.getOrAssignRatingKey('e'.repeat(32));
  assert.equal((await call(`/library/metadata/${other}/thumb`)).status, 200);
  assert.equal((await call(`/library/metadata/${other}/thumb`)).status, 200);
  assert.equal(lookups(), 1);
  t.mock.timers.tick(11 * 60 * 1000);
  assert.equal((await call(`/library/metadata/${store.getRatingKey(VISIBLE_ID)}/thumb`)).status, 200);
  assert.equal(lookups(), 2);
});

test('claiming over the Plex port refuses foreign origins and anyone but the owner', async (t) => {
  const { deps, store, exchange, registrar } = makeClaimFixture(t);
  resetAuthCaches();
  const port = await listenOnLoopback(t, createPlexHandler({ deps }));
  const claim = (headers: Record<string, string>) =>
    localRequest(port, '/myplex/claim?token=claim-web', { method: 'POST', headers });

  // Unclaimed, so LAN apps need no token, but other websites are not let in at all.
  for (const origin of ['https://evil.example', 'null', `http://127.0.0.1:${port + 1}`, 'http://app.plex.tv']) {
    assert.equal((await claim({ Origin: origin })).status, 401, origin);
  }
  assert.equal(exchange.mock.callCount(), 0);
  assert.equal(store.getState().claimed, false);

  assert.equal((await claim({ Origin: 'https://app.plex.tv' })).status, 200);
  assert.equal(store.getState().claimed, true);
  registrar.unclaim();
  assert.equal((await claim({ Origin: `http://127.0.0.1:${port}` })).status, 200);
  registrar.unclaim();
  assert.equal((await claim({})).status, 200);

  // Claimed: a shared user may use the server but not this.
  deps.config.jellyfinUsername = 'family';
  t.mock.method(registrar.serverClient, 'getUser', async () => ({ id: 8, username: 'friend', email: '' }));
  const account = (token: string) =>
    localRequest(port, '/myplex/claim', { method: 'POST', headers: { 'X-Plex-Token': token } });
  assert.equal((await account('unknown-token')).status, 401);
  store.updateState({ sharedTokens: ['shared-token'] });
  assert.equal((await account('shared-token')).status, 403);
  assert.equal((await account('token-for-claim-web')).status, 200);
});

/** Sends bytes exactly as given and returns everything received until the server closes the connection. */
function rawExchange(port: number, payload: string, secure = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = secure
      ? tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => socket.write(payload, 'latin1'))
      : net.connect(port, '127.0.0.1', () => socket.write(payload, 'latin1'));
    let received = '';
    socket.setTimeout(5000, () => socket.destroy(new Error('no response')));
    socket.on('data', (chunk) => (received += chunk));
    socket.on('error', reject);
    socket.on('close', () => resolve(received));
  });
}

const rawRequest = (target: string, host = 'localhost', method = 'GET', headers = '') =>
  `${method} ${target} HTTP/1.1\r\nHost: ${host}\r\n${headers}Connection: close\r\n\r\n`;

const statusOf = (response: string) => Number(response.split(' ')[1]);

const MALFORMED_REQUESTS = [
  rawRequest('/identity', 'bad host'),
  rawRequest('/identity', '['),
  rawRequest('/identity', 'localhost:port'),
  rawRequest('/identity', 'user@localhost'),
  rawRequest('/identity', 'localhost/path'),
  rawRequest('/identity', ''),
  rawRequest('/%'),
  rawRequest('/%zz'),
  rawRequest('/identity?x=%E0%A4'),
  rawRequest('http://['),
  rawRequest('identity'),
  rawRequest('*'),
  rawRequest('/', 'bad host', 'OPTIONS'),
  // Refused by Node's HTTP parser rather than by us.
  'GET /a b HTTP/1.1\r\nHost: localhost\r\n\r\n',
  'nonsense\r\n\r\n',
];

test('malformed requests get 400 on the admin port, which keeps serving', async (t) => {
  const { deps } = makeClaimFixture(t);
  const ctx: AdminContext = { deps, hasRealCert: () => false, adminToken: ADMIN_TEST_TOKEN };
  const port = await listenOnLoopback(t, createAdminHandler(ctx));
  t.mock.method(console, 'error', () => {});

  for (const request of MALFORMED_REQUESTS) {
    assert.equal(statusOf(await rawExchange(port, request)), 400, JSON.stringify(request));
  }
  // Targets that once threw are now ordinary paths.
  for (const target of ['//', '/', 'http://elsewhere.invalid/', '/index.html']) {
    assert.equal(statusOf(await rawExchange(port, rawRequest(target))), 200, target);
  }
  assert.equal(statusOf(await rawExchange(port, rawRequest('//elsewhere.invalid/index.html'))), 404);
  assert.equal(statusOf(await rawExchange(port, rawRequest('*', 'localhost', 'OPTIONS'))), 200);
});

test('a rejected admin request is answered and logged without its query', async (t) => {
  const { deps } = makeClaimFixture(t);
  const ctx = {
    deps,
    hasRealCert: () => false,
    get adminToken(): string {
      throw new Error('boom');
    },
  };
  const handler = createAdminHandler(ctx);
  const port = await listenOnLoopback(t, handler);
  const startedPort = await listenOnLoopback(t, (req, res) => {
    res.writeHead(200, { 'Content-Length': '100' });
    res.flushHeaders();
    handler(req, res);
  });
  const logged: string[] = [];
  t.mock.method(console, 'error', (line: string) => void logged.push(line));

  assert.equal(statusOf(await rawExchange(port, rawRequest('/api/status?token=secret-value'))), 500);
  // Headers already sent: the connection is dropped.
  const partial = await rawExchange(startedPort, `GET /api/status HTTP/1.1\r\nHost: localhost\r\n\r\n`);
  assert.equal(partial.split('\r\n\r\n')[1], '');
  assert.equal(logged.length, 2);
  assert.match(logged[0], /boom/);
  assert.doesNotMatch(logged.join(), /secret-value/);
  assert.equal(statusOf(await rawExchange(port, rawRequest('/'))), 200);
});

test('malformed requests get 400 on the Plex port over HTTP and HTTPS, which keeps serving', async (t) => {
  const { deps, store } = makeClaimFixture(t);
  store.updateState({ claimed: true, plexToken: 'plex-token' });
  const server = new DualServer({ handler: createPlexHandler({ deps }), fallbackCommonName: 'localhost' });
  const port = await server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  const errors = t.mock.method(console, 'error', () => {});

  const auth = 'X-Plex-Token: plex-token\r\n';
  const badEncoding = [
    // Valid as a request target; the value is decoded a second time by the route.
    rawRequest('/video/:/transcode/universal/start.m3u8?path=%25zz', 'localhost', 'GET', auth),
    rawRequest('/video/:/transcode/universal/decision?path=%25', 'localhost', 'GET', auth),
    rawRequest('/playQueues?uri=%25zz', 'localhost', 'POST', auth),
    rawRequest('/library/sections/1/genre/%zz', 'localhost', 'GET', auth),
  ];
  for (const secure of [false, true]) {
    for (const request of [...MALFORMED_REQUESTS, ...badEncoding]) {
      assert.equal(statusOf(await rawExchange(port, request, secure)), 400, JSON.stringify(request));
    }
    for (const target of ['/identity', '//identity', 'http://elsewhere.invalid/identity']) {
      assert.equal(statusOf(await rawExchange(port, rawRequest(target), secure)), 200, target);
    }
    assert.equal(statusOf(await rawExchange(port, rawRequest('*', 'localhost', 'OPTIONS'), secure)), 200);
  }
  assert.equal(errors.mock.callCount(), 0);
});

test('DualServer drops connections that send nothing, but not slow ones that have started', async (t) => {
  const server = new DualServer({
    handler: (_req, res) => res.end('ok'),
    fallbackCommonName: 'localhost',
    firstByteTimeoutMs: 200,
  });
  const port = await server.listen(0, '127.0.0.1');
  t.after(() => server.close());

  assert.equal(await rawExchange(port, ''), '');

  const slow = net.connect(port, '127.0.0.1');
  let received = '';
  slow.on('data', (chunk) => (received += chunk));
  const closed = new Promise((resolve) => slow.on('close', resolve));
  slow.write('GET / HTTP/1.1\r\n');
  await new Promise((resolve) => setTimeout(resolve, 500));
  slow.write('Host: localhost\r\nConnection: close\r\n\r\n');
  await closed;
  assert.equal(statusOf(received), 200);
});

test('GDM ignores the failure to reply to source port 0', (t) => {
  const gdm = new GdmResponder({ name: 'n', port: 32400, machineIdentifier: 'm', version: '1' });
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  gdm.start();
  t.after(() => gdm.stop());
  const socket = (gdm as unknown as { socket: EventEmitter }).socket;
  assert.doesNotThrow(() =>
    socket.emit('message', Buffer.from('M-SEARCH * HTTP/1.1\r\n\r\n'), { address: '127.0.0.1', port: 0 }),
  );
});

function captureLogs(t: TestContext): string[] {
  const lines: string[] = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    t.mock.method(console, level, (line: string) => void lines.push(line));
  }
  return lines;
}

function tempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const modeOf = (file: string) => fs.statSync(file).mode & 0o777;

/** Puts an executable shell script on PATH for the duration of the test. */
function fakeExecutable(t: TestContext, name: string, script: string): void {
  const bin = tempDir(t, 'j2p-bin-');
  const oldPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = oldPath;
  });
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}`, { mode: 0o755 });
  process.env.PATH = `${bin}:${oldPath}`;
}

test('files holding secrets are created private, in a private new data directory', (t) => {
  const dataDir = path.join(tempDir(t, 'j2p-modes-'), 'nested', 'data');
  const store = new Store(dataDir);
  store.updateState({ plexToken: 'server-token' });
  store.getOrAssignRatingKey('a'.repeat(32));
  store.flushIdMap();
  store.saveCert('cert', 'key');

  assert.equal(modeOf(dataDir), 0o700);
  for (const name of ['state.json', 'idmap.json', 'plex.key']) {
    assert.equal(modeOf(path.join(dataDir, name)), 0o600, name);
  }
  assert.deepEqual(fs.readdirSync(dataDir).filter((f) => f.endsWith('.tmp')), []);
});

test('existing secret files are tightened at start-up, but not an existing directory', (t) => {
  const dataDir = tempDir(t, 'j2p-loose-');
  fs.chmodSync(dataDir, 0o755);
  const secret = ['state.json', 'idmap.json', 'strm-probe.json', 'plex.key', 'plex.key.tmp', 'state.json.12.34.tmp', 'strm-probe.json.12.34.tmp', 'idmap.json.12.34.tmp'];
  for (const name of [...secret, 'other.txt']) {
    fs.writeFileSync(path.join(dataDir, name), '{}');
    fs.chmodSync(path.join(dataDir, name), 0o644);
  }

  const store = new Store(dataDir);
  for (const name of secret) assert.equal(modeOf(path.join(dataDir, name)), 0o600, name);
  assert.equal(modeOf(path.join(dataDir, 'other.txt')), 0o644);
  assert.equal(modeOf(dataDir), 0o755);

  // A leftover temporary file must not lend the new key its mode.
  fs.chmodSync(path.join(dataDir, 'plex.key.tmp'), 0o644);
  store.saveCert('cert', 'key');
  assert.equal(modeOf(path.join(dataDir, 'plex.key')), 0o600);
});

test('a filesystem which refuses chmod only causes warnings', (t) => {
  const dataDir = tempDir(t, 'j2p-nochmod-');
  fs.writeFileSync(path.join(dataDir, 'state.json'), '{}');
  const lines = captureLogs(t);
  t.mock.method(fs, 'chmodSync', () => {
    throw new Error('EPERM: operation not permitted');
  });
  new Store(dataDir);
  resolveAdminToken(dataDir);
  assert.match(lines.join('\n'), /Could not restrict file permissions.*EPERM/);
});

test('the STRM probe cache drops stored URLs and is made private', (t) => {
  const dataDir = tempDir(t, 'j2p-probe-');
  const file = path.join(dataDir, 'strm-probe.json');
  const entry = { url: 'https://cdn.example/a?sig=hunter2', container: 'mkv', durationMs: 1, size: 1, bitrate: 1, streams: [], probedAt: Date.now() };
  fs.writeFileSync(file, JSON.stringify({ fresh: entry, expired: { ...entry, probedAt: 0 } }));
  fs.chmodSync(file, 0o644);

  assert.equal(getStrmProbeCacheCount(dataDir), 1);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /url|hunter2/);
  assert.equal(modeOf(file), 0o600);
});

test('redactText removes each form of secret and keeps the rest', () => {
  const cases = [
    'GET http://jf.example:8096/a/b?X-Plex-Token=hunter2&x=1',
    'https://jf.example/a?x=1&x-plex-token=hunter2',
    '/a?token=hunter2',
    '/a?auth_token=hunter2',
    '/a?api_key=hunter2',
    '/a?ApiKey=hunter2',
    '/a?access_token=hunter2',
    '/a?j2pSig=hunter2',
    '/a?X-Amz-Signature=hunter2',
    'uri=http%3A%2F%2Fh%2F%3Ftoken%3Dhunter2',
    'url=http://h/p?sig=hunter2',
    'Authorization: Bearer hunter2',
    'Authorization: MediaBrowser Client="x", Token="hunter2"',
    'Cookie: a=b; session=hunter2',
    'Set-Cookie: session=hunter2',
    'X-Emby-Token: hunter2',
    'sent Bearer hunter2hunter2',
    'https://user:hunter2@cdn.example/file',
    'code claim-hunter2abc refused',
    '{"AccessToken":"hunter2"}',
    '<authentication-token>hunter2</authentication-token>',
    '<user authToken="hunter2"/>',
    '/video/:/transcode/universal/session/hunter2/localhls/index.m3u8',
  ];
  for (const text of cases) {
    const safe = redactText(text);
    assert.doesNotMatch(safe, /hunter2/, text);
    assert.match(safe, /REDACTED/, text);
  }
  assert.equal(
    redactText('https://jf.example/a?X-Plex-Token=hunter2&x=1'),
    'https://jf.example/a?X-Plex-Token=REDACTED&x=1',
  );
  for (const text of ['http://jf.example:8096/Items/abc?Limit=5', 'exited early (code=1)', 'Claim token must start with "claim-"']) {
    assert.equal(redactText(text), text);
  }
});

test('redactText stays fast on long hostile input', () => {
  const started = Date.now();
  for (const unit of ['a', 'a.', '://', '"a', '<a', 'token=', 'a%3D', 'a-token":', 'Bearer ', 'claim-']) {
    redactText(unit.repeat(200_000 / unit.length));
  }
  assert.ok(Date.now() - started < 3000);
});

test('the logger redacts messages, nested metadata and errors', (t) => {
  const lines = captureLogs(t);
  const err = new Error('fetch http://h/?api_key=hunter2 failed', { cause: new Error('Cookie: hunter2') });
  const loop: Record<string, unknown> = { plexToken: 'hunter2', sharedTokens: ['hunter2'], hasToken: true };
  loop.self = loop;
  createLogger('test').warn('at /a?token=hunter2', {
    err,
    nested: [{ headers: { Authorization: 'hunter2', 'X-Emby-Token': 'hunter2' }, url: 'http://u:hunter2@h/p' }],
    loop,
  });
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /hunter2/);
  assert.match(lines[0], /fetch http:\/\/h\/\?api_key=REDACTED failed/);
  assert.match(lines[0], /"hasToken":true/);
  assert.doesNotMatch(describeError(err), /hunter2/);
  assert.match(describeError(err), /fetch http.*core\.test/s);
});

test('only a value marked as unredacted escapes redaction', (t) => {
  const lines = captureLogs(t);
  createLogger('test').warn('new token', { token: unredacted('readable-token'), other: { token: 'hunter2' } });
  assert.match(lines[0], /"token":"readable-token"/);
  assert.doesNotMatch(lines[0], /hunter2/);
});

test('the Plex port logs a failed request without its query', async (t) => {
  const { deps } = makeClaimFixture(t);
  const broken: PlexDeps = {
    ...deps,
    get config(): never {
      throw new Error('boom at http://h/?api_key=hunter2');
    },
  };
  const port = await listenOnLoopback(t, createPlexHandler({ deps: broken }));
  const lines = captureLogs(t);

  const reply = await rawExchange(port, rawRequest('/library/sections?X-Plex-Token=hunter2&other=hunter3'));
  assert.equal(statusOf(reply), 500);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /"path":"\/library\/sections"/);
  assert.doesNotMatch(lines[0], /hunter/);
});

test('an ffprobe failure is logged without the command line or signed URL', async (t) => {
  // Echoes its whole command line, as a worst case, then the URL as ffprobe does.
  fakeExecutable(t, 'ffprobe', 'echo "$@" >&2\nfor last; do :; done\necho "$last: Server returned 403 Forbidden" >&2\nexit 3\n');
  const lines = captureLogs(t);
  const url = 'https://user:hunter2@cdn.example/d/hunter3/My Film.mkv?sig=hunter4&h=hunter5';

  assert.equal(await probeStrmUrl(url, { Cookie: 'id=hunter6', 'X-Custom': 'hunter7' }), null);
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /hunter/);
  assert.match(lines[0], /"code":3/);
  assert.match(lines[0], /https:\/\/cdn\.example: Server returned 403 Forbidden/);
});

test('ffmpeg output is sanitised in logs and in the errors it causes', async (t) => {
  fakeExecutable(t, 'ffmpeg', 'echo "https://cdn.example/d/hunter2?k=hunter3: Server returned 403" >&2\nexit 1\n');
  const manager = new LocalHlsManager(tempDir(t, 'j2p-hls-'));
  t.after(() => manager.dispose());
  const lines = captureLogs(t);

  await assert.rejects(
    manager.startOrReuse({
      sessionId: 's',
      urlId: 'u',
      signature: 'x',
      inputUrl: 'https://cdn.example/d/hunter2?k=hunter3',
      startSec: 0,
      durationSec: 10,
      copyVideo: true,
      copyAudio: true,
    } as unknown as Parameters<LocalHlsManager['startOrReuse']>[0]),
    (err: Error) => !err.message.includes('hunter') && err.message.includes('https://cdn.example: Server returned 403'),
  );
  assert.match(lines.join('\n'), /https:\/\/cdn\.example: Server returned 403/);
  assert.doesNotMatch(lines.join('\n'), /hunter/);
});

test('ffmpeg output split between chunks is put back together before it is sanitised', async () => {
  const stream = new PassThrough();
  const seen: string[] = [];
  readLines(stream, (lines) => seen.push(sanitizeMediaOutput(lines)));
  stream.write('https://cdn.exam');
  stream.write('ple/d/hunter2?k=');
  stream.write('hunter3: failed\nx'.concat('y'.repeat(70_000)));
  stream.write('hunter4\nlast');
  stream.end();
  await new Promise((resolve) => stream.on('end', resolve));
  assert.equal(seen[0], 'https://cdn.example: failed');
  assert.doesNotMatch(seen.join(), /hunter/);
  assert.match(seen.at(-1)!, /last$/);
});

const SECRET_SOURCES: Array<{ name: string; source: Record<string, unknown> }> = [
  { name: 'a local file', source: { Path: '/srv/zqroot/zqfilms/Zq Secret (2020)/zqrelease.mkv', Protocol: 'File' } },
  { name: 'a Windows path', source: { Path: 'Q:\\zqmedia\\zqshows\\zqepisode.mkv', Protocol: 'File' } },
  {
    name: 'a remote .strm URL',
    source: {
      Path: 'https://zquser:zqpass@zqcdn.invalid:8443/zqdir/zqfile.mkv?zqexpires=1999999999&zqsig=zqsignature',
      Protocol: 'Http',
      IsRemote: true,
    },
  },
];

for (const { name, source } of SECRET_SOURCES) {
  test(`metadata and decisions reveal nothing about ${name}`, async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-paths-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    disposePlaybackManagers();
    t.after(() => disposePlaybackManagers());

    const config = loadConfig({ JELLYFIN_URL: 'http://127.0.0.1:9', JELLYFIN_API_KEY: 'k', DATA_DIR: tmpDir });
    const store = new Store(tmpDir);
    store.updateState({ claimed: true, plexToken: 'plex-token' });
    // Complete enough that a .strm item is not probed, so nothing is fetched.
    const item = {
      Id: 'item1',
      Name: 'Movie',
      Type: 'Movie',
      Path: source.Path,
      RunTimeTicks: 600_000_000,
      MediaSources: [
        {
          ...source,
          Id: 'src1',
          Container: 'mkv',
          RunTimeTicks: 600_000_000,
          MediaStreams: [
            { Type: 'Video', Index: 0, Codec: 'h264', Width: 1280, Height: 720 },
            { Type: 'Audio', Index: 1, Codec: 'aac', Channels: 2 },
          ],
        },
      ],
    };
    const jellyfin = {
      getItem: async () => item,
      findSectionForItem: async () => undefined,
    } as unknown as PlexDeps['jellyfin'];
    const deps = { config, store, jellyfin, activeSessions: new Map() } as unknown as PlexDeps;
    const port = await listenOnLoopback(t, createPlexHandler({ deps }));
    const ratingKey = store.getOrAssignRatingKey('item1');

    const secrets = String(source.Path)
      .split(/[/\\:@?&=. ()]+/)
      .filter((part) => part.length > 3);
    assert.ok(secrets.length >= 3);

    const decision = `/video/:/transcode/universal/decision?path=/library/metadata/${ratingKey}`;
    const requests = [
      `/library/metadata/${ratingKey}?X-Plex-Token=plex-token`,
      `${decision}&directPlay=1&X-Plex-Token=plex-token`,
      `${decision}&directPlay=0&directStream=0&X-Plex-Token=plex-token`,
    ];
    let files = 0;
    let directPlays = 0;
    for (const accept of ['application/xml', 'application/json']) {
      for (const request of requests) {
        // A native client, so that directPlay=1 really is answered with direct play.
        const headers = { accept, 'x-plex-product': 'Plex for Android' };
        const res = await localRequest(port, request, { headers });
        assert.equal(res.status, 200);
        if (/mdeDecisionCode(?:="|":)1000/.test(res.body)) directPlays++;
        for (const secret of secrets) {
          assert.ok(!res.body.toLowerCase().includes(secret.toLowerCase()), `${secret} in ${request} (${accept})`);
        }
        const file = res.body.match(/\bfile(?:="|":")([^"]*)"/);
        if (file) {
          assert.equal(file[1], `/media/${ratingKey}.mkv`);
          files++;
        }
      }
    }
    // Metadata and direct play carry a file name, in both formats; a transcode decision has none.
    assert.equal(directPlays, 2);
    assert.equal(files, 4);
  });
}

test('the advertised file extension matches the container', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-ext-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const node = mapJellyfinItemToPlex(
    { Id: 'ts1', Name: 'Movie', Type: 'Movie', MediaSources: [{ Id: 's', Container: 'ts', Path: '/srv/a.ts' }] },
    new Store(tmpDir),
  );
  const media = node.Media as Array<{ container: string; Part: Array<{ file: string }> }>;
  assert.equal(media[0].container, 'mpegts');
  assert.match(media[0].Part[0].file, /^\/media\/\d+\.ts$/);
});

test('the preferences do not reveal the transcode directory', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-prefs-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const config = loadConfig({ DATA_DIR: tmpDir, TRANSCODE_DIR: path.join(tmpDir, 'zqtranscode') });
  const store = new Store(tmpDir);
  store.updateState({ claimed: true, plexToken: 'plex-token' });
  const deps = { config, store, activeSessions: new Map() } as unknown as PlexDeps;
  const port = await listenOnLoopback(t, createPlexHandler({ deps }));
  const res = await localRequest(port, '/:/prefs?X-Plex-Token=plex-token');
  assert.equal(res.status, 200);
  assert.match(res.body, /id="TranscoderTempDirectory"[^>]* value=""/);
  assert.doesNotMatch(res.body, /zqtranscode/);
});

/**
 * A claimed server with a stored certificate and a real registrar, on stand-ins for the two ways out
 * (fetch and https.request) which record every call. Nothing leaves the machine.
 */
function makeOutboundFixture(t: TestContext, enablePlexTv: boolean, claimed = true) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-plextv-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  resetAuthCaches();
  t.after(() => resetAuthCaches());
  const outbound: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input);
    outbound.push(`${url.host}${url.pathname}`);
    if (!enablePlexTv) throw new Error('Tests must not contact outside hosts');
    if (url.pathname === '/api/v2/user') return new Response(JSON.stringify({ id: 7, username: 'owner' }));
    if (url.pathname === '/services/pubsub/servers') return new Response('<Server host="pubsub.example.test"/>');
    return new Response('<MediaContainer/>');
  });
  t.mock.method(https, 'request', (options: { hostname: string }) => {
    outbound.push(`${options.hostname} (pubsub)`);
    return Object.assign(new EventEmitter(), { end() {}, destroy() {} });
  });
  const config = loadConfig({
    JELLYFIN_URL: 'http://127.0.0.1:1',
    JELLYFIN_API_KEY: 'k',
    DATA_DIR: tmpDir,
    ENABLE_PLEX_TV: String(enablePlexTv),
    ADVERTISE_IP: '192.168.1.2',
    PLEX_CLAIM: 'claim-from-env',
  });
  const store = new Store(tmpDir);
  const cert = generateSelfSignedCert('stored.example.test');
  store.saveCert(cert.certPem, cert.keyPem);
  if (claimed) {
    store.updateState({
      claimed: true,
      plexToken: 'server-token',
      ownerId: 7,
      ownerTokens: [{ token: 'owner-token', verifiedAt: Date.now() }],
      sharedTokens: ['shared-token'],
    });
  }
  const registrar = new PlexRegistrar({ config, store, onCertUpdated: () => {} });
  t.after(() => registrar.stop());
  const jellyfin = {
    getCachedSystemInfo: () => undefined,
    getResolvedUser: () => ({ id: 'u', name: 'n' }),
  } as unknown as PlexDeps['jellyfin'];
  const deps: PlexDeps = { config, store, jellyfin, registrar, activeSessions: new Map() };
  const check = (token: string, remoteAddress = '203.0.113.5') => {
    const req = { url: '/library/sections', headers: { 'x-plex-token': token }, socket: { remoteAddress } };
    return authenticateRequest(buildPlexContext(req as unknown as http.IncomingMessage, config, store), deps);
  };
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  return { config, store, registrar, deps, outbound, check, settle, cert };
}

async function listenAdmin(t: TestContext, deps: PlexDeps) {
  const port = await listenOnLoopback(t, createAdminHandler({ deps, hasRealCert: () => true, adminToken: ADMIN_TEST_TOKEN }));
  const headers = { 'X-Admin-Token': ADMIN_TEST_TOKEN, 'Content-Type': 'application/json' };
  return {
    port,
    status: () => localRequest(port, '/api/status', { headers }),
    post: (action: string, body?: string) => localRequest(port, `/api/${action}`, { method: 'POST', headers, body }),
  };
}

test('with ENABLE_PLEX_TV=false nothing is sent to plex.tv, at start-up, for tokens or from the admin panel', async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (line: string) => warnings.push(line));
  const { config, store, registrar, deps, outbound, check, settle, cert } = makeOutboundFixture(t, false);
  // Due to be re-checked, were plex.tv allowed.
  store.updateState({ ownerTokens: [{ token: 'owner-token', verifiedAt: 0 }] });
  const admin = await listenAdmin(t, deps);
  const plexPort = await listenOnLoopback(t, createPlexHandler({ deps }));
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const pass = async () => {
    for (let i = 0; i < 4; i++) {
      t.mock.timers.tick(31 * 60 * 1000);
      await settle();
    }
  };

  await registrar.start();
  registrar.presence.start();
  await registrar.publishNow();
  await registrar.syncSharedTokens();
  await registrar.reverifyOwnerTokens();
  await pass();
  assert.equal(registrar.certManager.loadStoredCert()?.certPem, cert.certPem);

  for (const token of ['server-token', 'owner-token']) assert.equal(await check(token), true, token);
  assert.equal(await check('shared-token'), false);
  assert.equal(await check('unknown-token'), false);
  config.jellyfinUsername = 'family';
  assert.equal(await check('shared-token'), true);
  assert.equal(await check('unknown-token'), false);
  const warned = warnings.join('\n');
  assert.match(warned, /plex\.tv is disabled/);
  assert.doesNotMatch(warned, /could not be asked|JELLYFIN_USERNAME/);

  for (const [action, body] of [
    ['pin/start'],
    ['claim', JSON.stringify({ claimToken: 'claim-x' })],
    ['publish'],
    ['refresh-cert'],
  ]) {
    const res = await admin.post(action, body);
    assert.equal(res.status, 409, action);
    assert.match(res.body, /ENABLE_PLEX_TV is off/, action);
  }
  assert.equal(JSON.parse((await admin.status()).body).plex.enabled, false);

  const viaPlex = await localRequest(plexPort, '/myplex/claim?token=claim-x', {
    method: 'POST',
    headers: { 'X-Plex-Token': 'server-token' },
  });
  assert.equal(viaPlex.status, 409);
  assert.match(viaPlex.body, /ENABLE_PLEX_TV is off/);
  const stranger = await localRequest(plexPort, '/myplex/claim?token=claim-x', {
    method: 'POST',
    headers: { 'X-Plex-Token': 'unknown-token' },
  });
  assert.equal(stranger.status, 401);

  // The clients themselves refuse, whoever calls them.
  const client = registrar.serverClient;
  for (const call of [
    () => registrar.appClient.createPin(),
    () => client.getUser('t'),
    () => client.getAccessTokens('t'),
    () => client.getPubsubServers('t'),
    () => client.downloadCertificate('t'),
    () => client.publishConnections('t', []),
  ]) {
    await assert.rejects(call, PlexTvDisabledError);
  }

  assert.equal(store.getState().plexToken, 'server-token');
  assert.equal((await admin.post('unclaim')).status, 200);
  assert.equal(store.getState().claimed, false);
  await pass();
  assert.deepEqual(outbound, []);
});

test('with ENABLE_PLEX_TV=false a never-claimed server still serves the LAN and cannot be claimed', async (t) => {
  const { registrar, store, deps, outbound, check } = makeOutboundFixture(t, false, false);
  await registrar.start();
  assert.equal(await check('', '192.168.1.50'), true);
  assert.equal(await check('unknown-token'), false);
  assert.ok(registrar.certManager.loadStoredCert());

  const plexPort = await listenOnLoopback(t, createPlexHandler({ deps }));
  assert.equal((await localRequest(plexPort, '/myplex/claim?token=claim-x', { method: 'POST' })).status, 409);
  const admin = await listenAdmin(t, deps);
  assert.equal((await admin.post('publish')).status, 409);
  assert.equal(store.getState().claimed, false);
  assert.deepEqual(outbound, []);
});

test('with ENABLE_PLEX_TV=true a claimed server still publishes, connects and checks tokens', async (t) => {
  const { registrar, deps, outbound, check, settle } = makeOutboundFixture(t, true);
  t.mock.method(registrar.certManager, 'ensureCertificate', async () => true);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });

  await registrar.start();
  t.mock.timers.tick(100);
  await settle();
  assert.equal(await check('owner-new-device'), true);
  const admin = await listenAdmin(t, deps);
  assert.equal((await admin.post('publish')).status, 200);
  for (const expected of [
    /^plex\.tv\/devices\//,
    /^servers\.plex\.tv\/servers\.xml$/,
    /access_tokens\.xml$/,
    /^plex\.tv\/services\/pubsub\/servers$/,
    /^pubsub\.example\.test \(pubsub\)$/,
    /^servers\.plex\.tv\/api\/v2\/user$/,
  ]) {
    assert.ok(outbound.some((call) => expected.test(call)), String(expected));
  }

  registrar.unclaim();
  const unclaimed = await admin.post('publish');
  assert.equal(unclaimed.status, 409);
  assert.match(unclaimed.body, /not been claimed/);
});

const accessList = (...tokens: string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<MediaContainer size="${tokens.length}">` +
  tokens.map((token) => `<access_token token="${token}"/>`).join('') +
  '</MediaContainer>';

/**
 * A claimed, shared server (owner id 7) with a real registrar and clients, on a stubbed fetch whose
 * answers each test chooses.
 */
function makeRevocationFixture(t: TestContext) {
  const tmpDir = tempDir(t, 'j2p-revoke-');
  resetAuthCaches();
  t.after(() => resetAuthCaches());
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (line: string) => warnings.push(line));
  const plexTv = {
    accessList: async (): Promise<Response> => new Response(accessList()),
    user: async (token: string): Promise<Response> =>
      new Response(JSON.stringify({ id: token.startsWith('owner') ? 7 : 8, username: 'someone' })),
    listCalls: 0,
    asked: [] as string[],
  };
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/access_tokens.xml')) {
      plexTv.listCalls++;
      return plexTv.accessList();
    }
    if (url.pathname === '/api/v2/user') {
      const token = (init?.headers as Record<string, string>)['X-Plex-Token'];
      plexTv.asked.push(token);
      return plexTv.user(token);
    }
    return new Response('<MediaContainer/>');
  });
  const config = loadConfig({
    JELLYFIN_URL: 'http://127.0.0.1:1',
    JELLYFIN_API_KEY: 'k',
    DATA_DIR: tmpDir,
    ADVERTISE_IP: '192.168.1.2',
    JELLYFIN_USERNAME: 'family',
  });
  const store = new Store(tmpDir);
  store.updateState({ claimed: true, plexToken: 'server-token', ownerId: 7 });
  const registrar = new PlexRegistrar({ config, store, onCertUpdated: () => {} });
  t.after(() => registrar.stop());
  t.mock.method(registrar.presence, 'start', () => {});
  t.mock.method(registrar.certManager, 'ensureCertificate', async () => true);
  const jellyfin = {} as unknown as PlexDeps['jellyfin'];
  const deps: PlexDeps = { config, store, jellyfin, registrar, activeSessions: new Map() };
  const check = (token: string) => {
    const req = { url: '/library/sections', headers: { 'x-plex-token': token }, socket: { remoteAddress: '203.0.113.5' } };
    return authenticateRequest(buildPlexContext(req as unknown as http.IncomingMessage, config, store), deps);
  };
  const ownerTokens = () => new Store(tmpDir).getState().ownerTokens.map((o) => o.token);
  return { config, store, registrar, deps, plexTv, check, ownerTokens, warnings };
}

const settleAsync = async () => {
  for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve));
};

test('an empty access list revokes on the next request; a failed fetch changes nothing', async (t) => {
  const { store, registrar, plexTv, check, warnings } = makeRevocationFixture(t);
  plexTv.accessList = async () => new Response(accessList('friend-token'));
  // Admitted by the sync which this request itself triggers.
  assert.equal(await check('friend-token'), true);

  const failures: Array<() => Promise<Response>> = [
    async () => new Response('<html><body>Error</body></html>'),
    async () => new Response(''),
    async () => new Response('<MediaContainer size="1"><access_token token="x"/>'),
    async () => new Response('oops', { status: 500 }),
    async () => new Response(accessList(), { status: 503 }),
    async () => new Response('', { status: 429 }),
    async () => new Response('', { status: 401 }),
    async () => {
      throw new Error('getaddrinfo ENOTFOUND plex.tv');
    },
  ];
  for (const failure of failures) {
    plexTv.accessList = failure;
    await registrar.syncSharedTokens();
    assert.deepEqual(store.getState().sharedTokens, ['friend-token']);
    assert.equal(await check('friend-token'), true);
  }
  assert.equal(warnings.filter((line) => line.includes('keeping the stored one')).length, failures.length);
  assert.doesNotMatch(warnings.join(), /friend-token|server-token/);

  plexTv.accessList = async () => new Response(accessList());
  await registrar.syncSharedTokens();
  assert.deepEqual(store.getState().sharedTokens, []);
  assert.equal(await check('friend-token'), false);
  assert.equal(await check('server-token'), true);
});

test('PubSub sharing changes sync at once, one request at a time, and the newest answer wins', async (t) => {
  const { store, registrar, plexTv } = makeRevocationFixture(t);
  const pending: Array<(body: string) => void> = [];
  plexTv.accessList = () => new Promise((resolve) => pending.push((body) => resolve(new Response(body))));
  const { onCommand } = (registrar.presence as unknown as { options: { onCommand: (c: string, raw: string) => void } })
    .options;

  onCommand('notifySharingChange', '');
  await settleAsync();
  assert.equal(pending.length, 1);
  // These arrive too late for the running request to be trusted with them: they share one more.
  onCommand('notifySharingChange', '');
  onCommand('notifyHomeChange', '');
  const last = registrar.syncSharedTokens();
  await settleAsync();
  assert.equal(pending.length, 1);

  pending[0](accessList('old-token'));
  await settleAsync();
  assert.equal(pending.length, 2);
  pending[1](accessList('new-token'));
  await last;
  assert.deepEqual(store.getState().sharedTokens, ['new-token']);
  await settleAsync();
  assert.equal(plexTv.listCalls, 2);

  // Idle again, so the next change is fetched straight away.
  onCommand('notifyHomeChange', '');
  await settleAsync();
  assert.equal(pending.length, 3);
  pending[2](accessList());
  await settleAsync();
  assert.deepEqual(store.getState().sharedTokens, []);
});

test('owner tokens are dropped only on a definite answer', async (t) => {
  const { store, registrar, plexTv, check, ownerTokens, warnings } = makeRevocationFixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: 100 * 24 * 60 * 60 * 1000 });
  assert.equal(await check('owner-device'), true);
  const hours = (n: number) => t.mock.timers.tick(n * 60 * 60 * 1000);
  const recheck = async (answer: () => Promise<Response>) => {
    plexTv.user = answer;
    plexTv.asked.length = 0;
    await registrar.reverifyOwnerTokens();
    return plexTv.asked.length;
  };
  const owner = async () => new Response(JSON.stringify({ id: 7 }));

  hours(23);
  assert.equal(await recheck(owner), 0);
  hours(1);
  for (const answer of [
    async () => new Response('', { status: 500 }),
    async () => new Response('', { status: 429 }),
    async () => new Response('<html>captive portal</html>'),
    async (): Promise<Response> => {
      throw new Error('getaddrinfo ENOTFOUND plex.tv');
    },
  ]) {
    assert.equal(await recheck(answer), 1);
    assert.deepEqual(ownerTokens(), ['owner-device']);
    assert.equal(await check('owner-device'), true);
  }
  assert.match(warnings.join(), /Could not re-check an owner device token/);
  assert.equal(await recheck(owner), 1);
  assert.equal(store.getState().ownerTokens[0].verifiedAt, Date.now());
  assert.equal(await recheck(owner), 0);

  for (const answer of [
    async () => new Response('', { status: 401 }),
    async () => new Response('', { status: 403 }),
    async () => new Response(JSON.stringify({ id: 8 })),
  ]) {
    plexTv.user = owner;
    assert.equal(await check('owner-device'), true);
    hours(25);
    assert.equal(await recheck(answer), 1);
    assert.deepEqual(ownerTokens(), []);
    // Refused from the next request on.
    assert.equal(await check('owner-device'), false);
    hours(1);
    resetAuthCaches();
  }
  assert.equal(await check('server-token'), true);
  assert.doesNotMatch(warnings.join(), /owner-device/);
});

test('owner re-checks go one at a time, a few per cycle, from start-up and the 30-minute timer', async (t) => {
  const { store, registrar, plexTv } = makeRevocationFixture(t);
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 100 * 24 * 60 * 60 * 1000 });
  const tokens = Array.from({ length: 12 }, (_, i) => `owner-${i}`);
  store.updateState({ ownerTokens: [...tokens, 'server-token'].map((token) => ({ token, verifiedAt: 0 })) });
  let running = 0;
  let most = 0;
  plexTv.user = async () => {
    most = Math.max(most, ++running);
    await new Promise((resolve) => setImmediate(resolve));
    running--;
    return new Response(JSON.stringify({ id: 7 }));
  };

  await registrar.start();
  await settleAsync();
  assert.deepEqual(plexTv.asked, tokens.slice(0, 5));
  for (const expected of [10, 12, 12]) {
    t.mock.timers.tick(30 * 60 * 1000);
    await settleAsync();
    assert.equal(plexTv.asked.length, expected);
  }
  assert.equal(most, 1);
  assert.equal(store.getState().ownerTokens.length, 13);
});

test('an owner token which gets no answer does not hold up the others', async (t) => {
  const { store, registrar, plexTv, ownerTokens } = makeRevocationFixture(t);
  store.updateState({ ownerTokens: ['owner-stuck', 'owner-gone'].map((token) => ({ token, verifiedAt: 0 })) });
  plexTv.user = async (token) => new Response('', { status: token === 'owner-stuck' ? 500 : 401 });
  await registrar.reverifyOwnerTokens();
  assert.deepEqual(plexTv.asked, ['owner-stuck']);
  await registrar.reverifyOwnerTokens();
  assert.deepEqual(ownerTokens(), ['owner-stuck']);
});

test('owner tokens stored by earlier versions are kept and are due for a check', (t) => {
  const tmpDir = tempDir(t, 'j2p-migrate-');
  fs.writeFileSync(
    path.join(tmpDir, 'state.json'),
    JSON.stringify({
      machineIdentifier: 'm',
      clientIdentifier: 'c',
      ownerTokens: ['old-a', { token: 'new-b', verifiedAt: 123 }, 'old-a', '', null, 5, { verifiedAt: 1 }, { token: 'c', verifiedAt: 'x' }],
    }),
  );
  const expected = [
    { token: 'old-a', verifiedAt: 0 },
    { token: 'new-b', verifiedAt: 123 },
    { token: 'c', verifiedAt: 0 },
  ];
  const store = new Store(tmpDir);
  assert.deepEqual(store.getState().ownerTokens, expected);
  store.saveState();
  assert.deepEqual(new Store(tmpDir).getState().ownerTokens, expected);
});

test('session URLs stop working when the token they were issued to is revoked', async (t) => {
  const { get, start, store } = await startPlayback(t);
  store.updateState({ ownerTokens: [{ token: 'device-token', verifiedAt: Date.now() }] });
  const [, main] = playlistUrls(await start('local', 'start.m3u8', 'device-session', 'device-token'));
  const [, segment] = playlistUrls((await get(main)).body);
  const [, serverMain] = playlistUrls(await start('local', 'start.m3u8'));
  assert.equal((await get(segment)).status, 200);

  store.updateState({ ownerTokens: [] });
  assert.equal((await get(segment)).status, 404);
  assert.equal((await get(main)).status, 404);
  assert.equal((await get(serverMain)).status, 200);

  // The same session under another token gets URLs of its own, so the old ones stay dead.
  const [, again] = playlistUrls(await start('local', 'start.m3u8', 'device-session'));
  assert.notEqual(again.split('/')[6], main.split('/')[6]);
  assert.equal((await get(again)).status, 200);
  assert.equal((await get(main)).status, 404);
});

test('the container entrypoint checks the data directory before starting the service', (t) => {
  // As root it would change ownership and switch user, which needs the real image.
  if (process.getuid?.() === 0 || process.platform === 'win32') return t.skip('needs an unprivileged POSIX user');
  const script = path.resolve(import.meta.dirname, '../../docker-entrypoint.sh');
  const run = (dataDir: string) =>
    spawnSync('sh', [script, 'echo', 'started'], { env: { PATH: process.env.PATH, DATA_DIR: dataDir }, encoding: 'utf8' });
  const tmpDir = tempDir(t, 'j2p-entry-');

  const fresh = path.join(tmpDir, 'data');
  assert.equal(run(fresh).stdout, 'started\n');
  assert.equal(fs.statSync(fresh).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(fresh), []);

  const link = path.join(tmpDir, 'link');
  fs.symlinkSync(fresh, link);
  for (const [dataDir, message] of [['', /is empty/], ['/', /must not be/], [link, /symbolic link/]] as const) {
    const result = run(dataDir);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
  }

  const state = path.join(fresh, 'state.json');
  fs.writeFileSync(state, '{}', { mode: 0o000 });
  assert.match(run(fresh).stderr, /state\.json is not readable/);
  fs.chmodSync(state, 0o600);
  fs.chmodSync(fresh, 0o500);
  const readOnly = run(fresh);
  fs.chmodSync(fresh, 0o700); // Before tempDir removes it.
  assert.match(readOnly.stderr, /is not writable/);
});

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Far apart, so that a loaded machine does not turn one outcome into the other.
const FAST_TIMEOUTS = { firstByteTimeoutMs: 400, headersTimeoutMs: 600, requestTimeoutMs: 600, keepAliveTimeoutMs: 400 };
const CLOSE_LIMIT_MS = 6000;
/** Longer than every one of FAST_TIMEOUTS, alone or added together. */
const LONGER_THAN_TIMEOUTS_MS = 2500;

/** Like Promise.race with a pause, but leaves no timer behind to hold up the run. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | 'timed out'> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<'timed out'>((resolve) => (timer = setTimeout(() => resolve('timed out'), ms)));
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

async function startDual(t: TestContext, handler: http.RequestListener, options: Partial<DualServerOptions> = {}) {
  const server = new DualServer({ handler, fallbackCommonName: 'localhost', ...FAST_TIMEOUTS, ...options });
  const port = await server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  return { server, port };
}

/** A raw client connection; "closed" resolves when the server (or the test) ends it. */
async function openClient(port: number, secure: boolean) {
  const socket = secure
    ? tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false })
    : net.connect(port, '127.0.0.1');
  const client = {
    socket,
    bytes: 0,
    head: '',
    isClosed: false,
    closed: new Promise<void>((resolve) => socket.once('close', () => resolve())),
    async waitFor(text: string) {
      const deadline = Date.now() + CLOSE_LIMIT_MS;
      while (!client.head.includes(text)) {
        assert.ok(Date.now() < deadline && !client.isClosed, `never received ${text}`);
        await pause(10);
      }
    },
  };
  socket.on('error', () => {});
  socket.on('close', () => (client.isClosed = true));
  socket.on('data', (chunk: Buffer) => {
    client.bytes += chunk.length;
    if (client.head.length < 100_000) client.head += chunk.toString('latin1');
  });
  await new Promise<void>((resolve) => socket.once(secure ? 'secureConnect' : 'connect', () => resolve()));
  return client;
}

type Client = Awaited<ReturnType<typeof openClient>>;

/** Sends a byte now and then, which an inactivity timeout would never catch. */
function drip(client: Client, text: string): void {
  let sent = 0;
  const timer = setInterval(() => client.socket.write(text[sent++ % text.length]), 100);
  client.socket.once('close', () => clearInterval(timer));
}

async function assertDisconnected(client: Client, what: string): Promise<void> {
  await within(client.closed, CLOSE_LIMIT_MS);
  const closed = client.isClosed;
  client.socket.destroy();
  assert.ok(closed, `${what} was not disconnected`);
}

const GET = 'GET / HTTP/1.1\r\nHost: localhost\r\n\r\n';
const HALF_HEADERS = 'GET / HTTP/1.1\r\nHost: loc';
const HALF_BODY = 'POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\nabc';
/** The start of a TLS record which announces far more than will ever follow. */
const PARTIAL_HELLO = Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00, 0x01]);

for (const secure of [false, true]) {
  const scheme = secure ? 'HTTPS' : 'HTTP';

  test(`DualServer disconnects clients which do not finish a request over ${scheme}`, async (t) => {
    const { port } = await startDual(t, (req, res) => {
      // Answers early when asked to, leaving the body unread; otherwise waits for all of it.
      if (req.url === '/early') res.end('early');
      else req.on('end', () => res.end('ok')).resume();
    });
    const stall = async (what: string, act: (client: Client) => void | Promise<void>, tlsClient = secure) => {
      const client = await openClient(port, tlsClient);
      await act(client);
      await assertDisconnected(client, what);
    };
    const second = (then: (client: Client) => void) => async (client: Client) => {
      client.socket.write(GET);
      await client.waitFor('ok');
      then(client);
    };
    const cases = [
      stall('silence', () => {}),
      stall('half headers', (c) => void c.socket.write(HALF_HEADERS)),
      stall('dripped headers', (c) => drip(c, HALF_HEADERS)),
      stall('unfinished body', (c) => void c.socket.write(HALF_BODY)),
      stall('dripped body', (c) => (c.socket.write(HALF_BODY), drip(c, 'a'))),
      stall('body left unfinished after the response', (c) => (c.socket.write(HALF_BODY.replace('/', '/early')), drip(c, 'a'))),
      stall('half headers in a second request', second((c) => void c.socket.write(HALF_HEADERS))),
      stall('a dripped second request', second((c) => drip(c, HALF_HEADERS))),
      stall('blank lines after a response', second((c) => drip(c, '\r\n'))),
      stall('an unfinished second body', second((c) => void c.socket.write(HALF_BODY))),
    ];
    if (secure) {
      cases.push(
        stall('a partial ClientHello', (c) => void c.socket.write(PARTIAL_HELLO), false),
        stall('a dripped ClientHello', (c) => (c.socket.write(PARTIAL_HELLO), drip(c, 'a')), false),
      );
    }
    await Promise.all(cases);
  });

  test(`DualServer closes idle keep-alive connections over ${scheme}`, async (t) => {
    // The headers deadline is out of the way, so only keepAliveTimeout can close it in time.
    const { port } = await startDual(t, (_req, res) => res.end('ok'), { headersTimeoutMs: 60_000 });
    const client = await openClient(port, secure);
    client.socket.write(GET);
    await client.waitFor('ok');
    await pause(100);
    client.socket.write(GET);
    await pause(100);
    assert.equal(client.head.split('200 OK').length, 3);
    await assertDisconnected(client, 'an idle connection');
  });

  test(`DualServer never cuts a response which is in progress over ${scheme}`, async (t) => {
    const size = 32 * 1024 * 1024;
    const { port } = await startDual(t, (req, res) => {
      if (req.url === '/big') {
        res.setHeader('Content-Length', size);
        res.end(Buffer.alloc(size));
      } else if (req.url === '/late') {
        setTimeout(() => res.end('late-done'), LONGER_THAN_TIMEOUTS_MS);
      } else if (req.url === '/stream') {
        res.write('start');
        const tick = setInterval(() => res.write('.'), 100);
        setTimeout(() => (clearInterval(tick), res.end('stream-done')), LONGER_THAN_TIMEOUTS_MS);
      } else if (req.url === '/quiet') {
        // Nothing moves in either direction, as with an event stream between keepalives.
        res.write('start');
        setTimeout(() => res.end('quiet-done'), LONGER_THAN_TIMEOUTS_MS);
      } else {
        res.end('ok');
      }
    });
    const request = (target: string) => GET.replace('/', target);
    await Promise.all(
      ['late', 'stream', 'quiet'].flatMap((name) =>
        [false, true].map(async (reused) => {
          const client = await openClient(port, secure);
          if (reused) {
            client.socket.write(GET);
            await client.waitFor('ok');
          }
          client.socket.write(request(`/${name}`));
          await client.waitFor(`${name}-done`);
          client.socket.destroy();
        }),
      ),
    );

    // A paused player: reads nothing for a long time, then carries on.
    for (const reused of [false, true]) {
      const client = await openClient(port, secure);
      if (reused) {
        client.socket.write(GET);
        await client.waitFor('ok');
      }
      const before = client.bytes;
      client.socket.write(request('/big'));
      client.socket.pause();
      await pause(LONGER_THAN_TIMEOUTS_MS);
      client.socket.resume();
      const deadline = Date.now() + 20_000;
      while (client.bytes - before < size && !client.isClosed && Date.now() < deadline) await pause(20);
      assert.ok(client.bytes - before > size, `only ${client.bytes - before} bytes arrived`);
      client.socket.destroy();
    }
  });

  test(`DualServer.close ends promptly with every kind of connection open over ${scheme}`, async (t) => {
    // Default timeouts, so that nothing expires by itself.
    const server = new DualServer({
      handler: (req, res) => {
        if (req.url === '/stream') res.write('streaming');
        else if (req.method === 'GET') res.end('ok');
      },
      fallbackCommonName: 'localhost',
    });
    const port = await server.listen(0, '127.0.0.1');
    const clients: Client[] = [];
    const open = async (payload: string | Buffer, tlsClient = secure) => {
      const client = await openClient(port, tlsClient);
      clients.push(client);
      client.socket.write(payload);
      return client;
    };
    await open('');
    await open(HALF_HEADERS);
    await open(HALF_BODY);
    await (await open(GET)).waitFor('ok');
    await (await open(GET.replace('/', '/stream'))).waitFor('streaming');
    if (secure) await open(PARTIAL_HELLO, false);
    await pause(100);

    const started = Date.now();
    await server.close();
    assert.ok(Date.now() - started < 3000, 'close() was slow');
    await Promise.all(clients.map((client) => assertDisconnected(client, 'a client of a closed server')));
  });
}

test('DualServer refuses connections beyond its limit', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const { port } = await startDual(t, (_req, res) => res.end('ok'), {
    maxConnections: 2,
    firstByteTimeoutMs: 30_000,
    headersTimeoutMs: 30_000,
  });
  const held = [await openClient(port, false), await openClient(port, false)];
  const extra = await openClient(port, false);
  await assertDisconnected(extra, 'a connection over the limit');
  assert.ok(held.every((client) => !client.isClosed));
  for (const client of held) client.socket.destroy();
});

test('the admin server enforces timeouts and limits connections', async (t) => {
  const { deps } = makeClaimFixture(t);
  const server = createAdminServer(
    { deps, hasRealCert: () => false, adminToken: ADMIN_TEST_TOKEN },
    { headersTimeout: 500, requestTimeout: 500, connectionsCheckingInterval: 100 },
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => (server.closeAllConnections(), server.close()));
  const port = (server.address() as net.AddressInfo).port;
  assert.equal(server.maxConnections, 64);
  for (const payload of [HALF_HEADERS, HALF_BODY]) {
    const client = await openClient(port, false);
    drip(client, 'a');
    client.socket.write(payload);
    await assertDisconnected(client, 'a stalled admin client');
  }
});

test('the notification stream ends when its token is revoked and leaves no timer behind', async (t) => {
  const { deps, store } = makeClaimFixture(t);
  store.updateState({ claimed: true, plexToken: 'plex-token', ownerTokens: [{ token: 'device', verifiedAt: Date.now() }] });
  const { port } = await startDual(t, createPlexHandler({ deps, eventKeepaliveMs: 50 }));
  const open = async (token: string) => {
    const client = await openClient(port, false);
    client.socket.write(`GET /:/eventsource/notifications?X-Plex-Token=${token} HTTP/1.1\r\nHost: localhost\r\n\r\n`);
    await client.waitFor(': keepalive');
    return client;
  };
  const revoked = await open('device');
  const kept = await open('plex-token');
  const interval = t.mock.method(globalThis, 'clearInterval');

  store.updateState({ ownerTokens: [] });
  // The chunked response is completed, after which the idle connection is closed.
  await revoked.waitFor('\r\n0\r\n\r\n');
  const seen = kept.bytes;
  await pause(200);
  assert.ok(kept.bytes > seen && !kept.head.includes('\r\n0\r\n\r\n'), 'a valid stream was ended');
  revoked.socket.destroy();

  const cleared = interval.mock.callCount();
  kept.socket.destroy();
  await pause(200);
  assert.ok(interval.mock.callCount() > cleared, 'the timer of a departed client was not cleared');
});

test('pipeToResponse releases its source if the client has already gone', async (t) => {
  let source: Readable | undefined;
  let finished = () => {};
  const done = new Promise<void>((resolve) => (finished = resolve));
  const port = await listenOnLoopback(t, (_req, res) => {
    res.once('close', () => {
      source = new Readable({ read() {} });
      pipeToResponse(source, res);
      finished();
    });
  });
  const client = await openClient(port, false);
  client.socket.write(GET);
  await pause(100);
  client.socket.destroy();
  await done;
  assert.equal(source?.destroyed, true);
});

test('a local HLS segment file is closed when the client leaves early', async (t) => {
  if (!fs.existsSync('/proc/self/fd')) return t.skip('needs /proc');
  const dir = fs.realpathSync(tempDir(t, 'j2p-seg-'));
  const segment = path.join(dir, 'seg_00000.ts');
  fs.writeFileSync(segment, Buffer.alloc(32 * 1024 * 1024));
  const manager = new LocalHlsManager(path.join(dir, 'root'));
  t.after(() => manager.dispose());
  const session = { dir, stopping: false, baseSegNum: 0, generation: 0, restarting: null, lastAccess: 0 };
  (manager as unknown as { sessions: Map<string, unknown> }).sessions.set('s', session);
  const openCount = () =>
    fs.readdirSync('/proc/self/fd').filter((fd) => {
      try {
        return fs.readlinkSync(`/proc/self/fd/${fd}`) === segment;
      } catch {
        return false;
      }
    }).length;
  const port = await listenOnLoopback(t, (req, res) => void manager.serveAsset(req, res, 's', 'seg_00000.ts'));

  const client = await openClient(port, false);
  client.socket.write(GET);
  await client.waitFor('200 OK');
  client.socket.pause();
  await pause(100);
  assert.equal(openCount(), 1);
  client.socket.destroy();
  for (let i = 0; i < 100 && openCount() > 0; i++) await pause(20);
  assert.equal(openCount(), 0);
});

test('an upstream stream is dropped when the client leaves a proxied direct play', async (t) => {
  let respondAfterMs = 0;
  let upstreamOpen = 0;
  const jfPort = await listenOnLoopback(t, (_req, res) => {
    upstreamOpen++;
    res.once('close', () => upstreamOpen--);
    setTimeout(() => res.write(Buffer.alloc(64 * 1024)), respondAfterMs);
  });
  // Not makeClaimFixture, which replaces fetch: the loopback upstream has to be reached.
  const dataDir = tempDir(t, 'j2p-direct-');
  const store = new Store(dataDir);
  store.updateState({ claimed: true, plexToken: 'plex-token' });
  const jellyfin = {
    buildUrl: () => `http://127.0.0.1:${jfPort}/stream`,
    authHeaders: () => ({}),
    getItem: async () => ({ Id: 'local', Name: 'local', MediaSources: [{ Id: 'src1', Container: 'mkv' }] }),
  };
  const config = loadConfig({ JELLYFIN_URL: `http://127.0.0.1:${jfPort}`, JELLYFIN_API_KEY: 'key', DATA_DIR: dataDir });
  const deps = { config, store, jellyfin, activeSessions: new Map() } as unknown as PlexDeps;
  const part = store.getOrAssignRatingKey('local');
  const { port } = await startDual(t, createPlexHandler({ deps }));
  const request = `GET /library/parts/${part}/file.mkv?X-Plex-Token=plex-token HTTP/1.1\r\nHost: localhost\r\n\r\n`;

  // Leaving during the stream, and leaving before Jellyfin has answered.
  for (const delay of [0, 500]) {
    respondAfterMs = delay;
    const client = await openClient(port, false);
    client.socket.write(request);
    if (delay === 0) await client.waitFor('200 OK');
    else await pause(150);
    assert.equal(upstreamOpen, 1);
    client.socket.destroy();
    for (let i = 0; i < 200 && upstreamOpen > 0; i++) await pause(20);
    assert.equal(upstreamOpen, 0, `upstream left open (answering after ${delay} ms)`);
  }
});

test('SIGTERM ends the service promptly with connections held open', async (t) => {
  const freePort = async () => {
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address() as net.AddressInfo;
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  const plexPort = await freePort();
  const adminPort = await freePort();
  const dataDir = tempDir(t, 'j2p-stop-');
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/index.js', import.meta.url))], {
    cwd: dataDir,
    env: {
      PATH: process.env.PATH,
      DATA_DIR: dataDir,
      PLEX_PORT: String(plexPort),
      ADMIN_PORT: String(adminPort),
      JELLYFIN_URL: 'http://127.0.0.1:9',
      JELLYFIN_API_KEY: 'key',
      ENABLE_PLEX_TV: 'false',
      ENABLE_GDM: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => void child.kill('SIGKILL'));
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  for (let i = 0; i < 500 && !output.includes('Admin Web UI listening'); i++) await pause(20);
  assert.match(output, /Admin Web UI listening/);
  await pause(500); // The signal handlers are installed just after.

  for (const [port, secure] of [[plexPort, false], [plexPort, true], [adminPort, false]] as const) {
    (await openClient(port, secure)).socket.write(HALF_HEADERS);
  }
  const eventStream = await openClient(plexPort, false);
  eventStream.socket.write('GET /:/eventsource/notifications HTTP/1.1\r\nHost: localhost\r\n\r\n');
  await eventStream.waitFor('event: ping');

  const started = Date.now();
  child.kill('SIGTERM');
  assert.equal(await within(exited, 8000), 0);
  assert.ok(Date.now() - started < 5000);
});
