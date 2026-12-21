import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { getWbiMixinKey, signWbiParams } from '../src/bilibili/client.js';
import { parseBiliId, stripHtmlTags } from '../src/bilibili/ids.js';
import {
  buildBiliDashMpd,
  buildBiliSubtitleStreams,
  mapBiliSummaryToPlex,
  selectBiliDashStreams,
} from '../src/bilibili/mapper.js';
import { optimizeBiliThumbUrl, resolvePosterDimensions } from '../src/bilibili/poster.js';
import { encodeQrMatrix, generateQrSvg } from '../src/bilibili/qrcode.js';
import { biliLanToPlexLang, convertBiliSubtitle } from '../src/bilibili/subtitle.js';
import { makeLiveRoomId, parseLiveId, parseRoomInput } from '../src/live/ids.js';
import {
  buildLiveHlsMasterPlaylist,
  buildStaticLiveDashMpdFromFfmpeg,
  isDashMpdReady,
  rewriteLiveDashMpd,
  rewriteLiveHlsPlaylist,
} from '../src/live/remuxManager.js';
import { generateDouyinABogus } from '../src/live/sites/douyinAbogus.js';
import { buildHuyaAntiCode, encodeHuyaCdnTokenExReq, rotl64 } from '../src/live/sites/huya.js';
import { DualServer } from '../src/net/dualServer.js';
import { estimateMediaSize, mapJellyfinItemToPlex, normalizeContainer, ticksToMs } from '../src/plex/mapper.js';
import { buildSplitDashMpd } from '../src/plex/playback/dashManager.js';
import { decidePlayback } from '../src/plex/playback/decision.js';
import { splitFmp4Init, splitFmp4Segment } from '../src/plex/playback/fmp4Split.js';
import { buildTimelineDashMpd, extractMasterCodecs, parseJellyfinHlsPlaylist } from '../src/plex/playback/jellyfinDash.js';
import {
  buildLocalHlsMasterPlaylist,
  buildLocalHlsVodPlaylist,
  rewriteLocalHlsPlaylist,
} from '../src/plex/playback/localHlsManager.js';
import { mapFormatToContainer, needsStrmProbe, resolveDirectContentType } from '../src/plex/playback/strmProbe.js';
import {
  cleanSubtitleText,
  parseSubtitleProfileFormat,
  resolveTranscodeSubtitleFormat,
  rewriteHlsPlaylist,
  subtitleContentType,
} from '../src/plex/routes/playback.js';
import { marshalPlex, sendPlex, setPlexCorsHeaders } from '../src/plex/serializer.js';
import { parseAccessTokensXml } from '../src/plextv/client.js';
import { generatePlexDirectCsr, generateSelfSignedCert } from '../src/plextv/csr.js';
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
      { libraryId: 'lib1', type: 'show', title: '本地 (剧集)', sourceName: '本地', isSplit: true },
      { libraryId: 'lib1', type: 'movie', title: '本地 (电影)', sourceName: '本地', isSplit: true },
    ]);
    store1.setTrackSelection(k1, { audioStreamIndex: 2, subtitleStreamIndex: 3 });
    store1.flushIdMap();

    const store2 = new Store(tmpDir);
    assert.equal(store2.getJellyfinId(k1), 'aabbccddeeff00112233445566778899');
    assert.equal(store2.getRatingKey('aabbccddeeff00112233445566778899'), k1);
    assert.equal(store2.getSections().length, 2);
    assert.equal(store2.getSectionById(1)?.title, '本地 (剧集)');
    assert.equal(store2.getSectionById(2)?.title, '本地 (电影)');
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
        Name: '82年生的金智英',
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
      { sectionId: 1, libraryId: 'lib-strm', type: 'movie', title: '电影strm', uuid: 'u1', sourceName: '电影strm', isSplit: false },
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
  const sample = '{\\fad(1000,0)\\pos(960,20)}你好\\N世界';
  assert.equal(cleanSubtitleText(sample, 'srt'), '你好\n世界');
  assert.equal(cleanSubtitleText(sample, 'vtt'), '你好\n世界');
  assert.equal(cleanSubtitleText(sample, 'ass'), sample);
  assert.equal(
    cleanSubtitleText('\uFEFF1\r\n00:00:01,000 --> 00:00:02,000\r\n你好\\N世界', 'srt'),
    '1\n00:00:01,000 --> 00:00:02,000\n你好\n世界',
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

test('Bilibili WBI signing filters unsafe chars and produces deterministic MD5', () => {
  const imgKey = '7cd084941338484aae1ad9425b84077c';
  const subKey = '4932caff0ff746eab6f01bf08b70ac45';
  const mixin = getWbiMixinKey(imgKey + subKey);
  assert.equal(mixin.length, 32);
  const signed = signWbiParams({ foo: '114', bar: "514!()*'", baz: 1919810 }, imgKey, subKey, 1702204169);
  assert.equal(signed.bar, '514');
  assert.equal(signed.wts, '1702204169');
  const expectedQuery = 'bar=514&baz=1919810&foo=114&wts=1702204169';
  const expectedRid = crypto.createHash('md5').update(expectedQuery + mixin).digest('hex');
  assert.equal(signed.w_rid, expectedRid);
});

test('Store preserves case for Bilibili BV IDs and isolates provider sections', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-bili-store-'));
  try {
    const store = new Store(dir);
    const k1 = store.getOrAssignRatingKey('bili:v:BV1xx411c7mD');
    const k2 = store.getOrAssignRatingKey('bili:v:BV1XX411c7mD');
    assert.notEqual(k1, k2);
    assert.equal(store.getJellyfinId(k1), 'bili:v:BV1xx411c7mD');
    assert.equal(store.getJellyfinId(k2), 'bili:v:BV1XX411c7mD');

    // Jellyfin 32-hex remains case-insensitive
    const jf1 = store.getOrAssignRatingKey('ABCDEF0123456789ABCDEF0123456789');
    const jf2 = store.getOrAssignRatingKey('abcdef0123456789abcdef0123456789');
    assert.equal(jf1, jf2);

    store.syncProviderSections('jellyfin', [
      { libraryId: 'jf1', type: 'movie', title: 'Movies', sourceName: 'Movies', isSplit: false },
    ]);
    store.syncProviderSections('bilibili', [
      { libraryId: 'bili:main', type: 'movie', title: '哔哩哔哩', sourceName: 'Bilibili (Web)', isSplit: false },
    ]);
    assert.equal(store.getSections().length, 2);
    // Re-syncing Jellyfin must preserve Bilibili section
    store.syncProviderSections('jellyfin', [
      { libraryId: 'jf1', type: 'movie', title: 'Movies', sourceName: 'Movies', isSplit: false },
    ]);
    assert.equal(store.getSections().length, 2);
    assert.equal(store.getSections()[1].libraryId, 'bili:main');

    assert.deepEqual(parseBiliId('bili:v:BV1xx411c7mD'), { kind: 'video', bvid: 'BV1xx411c7mD' });
    assert.deepEqual(parseBiliId('bili:p:BV1xx411c7mD:12345:2'), { kind: 'page', bvid: 'BV1xx411c7mD', cid: 12345, page: 2 });
    assert.equal(stripHtmlTags('<em class="keyword">黑神话</em> &amp; 悟空'), '黑神话 & 悟空');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('selectBiliDashStreams avoids AV1 and buildBiliDashMpd emits SegmentBase MPD', () => {
  const { video, audio } = selectBiliDashStreams({
    quality: 80,
    format: 'hdflv2',
    timelength: 125000,
    dash: {
      duration: 125,
      video: [
        {
          id: 80,
          baseUrl: 'https://cdn.example/av1.m4s',
          bandwidth: 2000000,
          mimeType: 'video/mp4',
          codecs: 'av01.0.08M.08',
          width: 1920,
          height: 1080,
          frameRate: '30',
          codecid: 13,
          SegmentBase: { Initialization: '0-800', indexRange: '801-1200' },
        },
        {
          id: 80,
          base_url: 'https://cdn.example/hevc.m4s',
          bandwidth: 2200000,
          mime_type: 'video/mp4',
          codecs: 'hev1.1.6.L120.90',
          width: 1920,
          height: 1080,
          frame_rate: '30',
          codecid: 12,
          segmentBase: { initialization: '0-900', indexRange: '901-1300' },
        },
        {
          id: 80,
          baseUrl: 'https://cdn.example/avc.m4s',
          backupUrl: ['https://bak.example/avc.m4s'],
          bandwidth: 2100000,
          mimeType: 'video/mp4',
          codecs: 'avc1.640028',
          width: 1920,
          height: 1080,
          frameRate: '30',
          codecid: 7,
          SegmentBase: { Initialization: '0-850', indexRange: '851-1250' },
        },
      ],
      audio: [
        {
          id: 30280,
          baseUrl: 'https://cdn.example/audio.m4s',
          bandwidth: 192000,
          mimeType: 'audio/mp4',
          codecs: 'mp4a.40.2',
          SegmentBase: { Initialization: '0-700', indexRange: '701-950' },
        },
      ],
    },
  });
  assert.ok(video && audio);
  assert.equal(video.codecid, 7);
  assert.equal(video.urls.length, 2);
  assert.equal(audio.codecs, 'mp4a.40.2');

  const mpd = buildBiliDashMpd({ sessionId: 'bili1', durationMs: 125000, video, audio });
  assert.match(mpd, /profiles="urn:mpeg:dash:profile:isoff-on-demand:2011"/);
  assert.match(mpd, /<BaseURL>session\/bili1\/bili-video\.m4s<\/BaseURL>/);
  assert.match(mpd, /<BaseURL>session\/bili1\/bili-audio\.m4s<\/BaseURL>/);
  assert.match(mpd, /indexRange="851-1250"/);
  assert.match(mpd, /<Initialization range="0-850" \/>/);
});

test('QR encoder generates valid finder/timing patterns for short strings and Bilibili login URLs', () => {
  const shortM = encodeQrMatrix('hello');
  assert.equal(shortM.length, 21); // v1
  assert.equal(shortM[0][0], true);
  assert.equal(shortM[6][6], true);
  assert.equal(shortM[6][7], false);
  assert.equal(shortM[6][8], true);

  const biliUrl =
    'https://passport.bilibili.com/h5-app/passport/login/scan?navhide=1&qrcode_key=0123456789abcdef0123456789abcdef&from=main-fe-header&extra=12345';
  assert.ok(biliUrl.length > 130);
  const longM = encodeQrMatrix(biliUrl);
  const n = longM.length;
  assert.ok(n >= 45); // v7+
  // Top-left, top-right, bottom-left finder corners
  assert.equal(longM[0][0], true);
  assert.equal(longM[0][n - 1], true);
  assert.equal(longM[n - 1][0], true);
  assert.equal(longM[3][3], true);
  assert.equal(longM[1][1], false);

  const svg = generateQrSvg(biliUrl, 220);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /<path d="M/);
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

test('Bilibili subtitle conversion, language mapping, stream IDs, and /thumb/fit2 URL', () => {
  assert.deepEqual(biliLanToPlexLang('ai-zh'), { language: 'Chinese', languageCode: 'zho', languageTag: 'zh' });
  assert.deepEqual(biliLanToPlexLang('en-US'), { language: 'English', languageCode: 'eng', languageTag: 'en' });
  assert.deepEqual(biliLanToPlexLang('ja'), { language: 'Japanese', languageCode: 'jpn', languageTag: 'ja' });

  const cues = [
    { from: 1.25, to: 3.86, content: '大家好欢迎来到本期视频' },
    { from: 4.0, to: 4.0, content: '短句兜底' },
    { from: 5.0, to: 6.0, content: '   ' },
  ];
  const srt = convertBiliSubtitle(cues, 'srt');
  assert.match(srt, /^1\n00:00:01,250 --> 00:00:03,860\n大家好欢迎来到本期视频/);
  assert.match(srt, /2\n00:00:04,000 --> 00:00:04,500\n短句兜底/);
  assert.ok(!srt.includes('3\n'));

  const vtt = convertBiliSubtitle(cues, 'vtt');
  assert.match(vtt, /^WEBVTT\n\n00:00:01\.250 --> 00:00:03\.860\n大家好欢迎来到本期视频/);
  assert.match(vtt, /00:00:04\.000 --> 00:00:04\.500\n短句兜底/);

  const tracks = [
    { id: '1', lan: 'ai-zh', lanDoc: '中文（自动生成）', subtitleUrl: 'https://aisubtitle.hdslb.com/1.json', isAi: true },
    { id: '2', lan: 'en-US', lanDoc: 'English', subtitleUrl: 'https://aisubtitle.hdslb.com/2.json', isAi: false },
  ];
  const defStreams = buildBiliSubtitleStreams(11500, tracks);
  assert.equal(defStreams.length, 2);
  assert.equal(defStreams[0].id, 11500010);
  assert.equal(defStreams[0].selected, true);
  assert.equal(defStreams[1].id, 11500011);
  assert.equal(defStreams[1].selected, false);
  assert.equal(defStreams[0].key, '/library/streams/11500010?format=srt');

  const expStreams = buildBiliSubtitleStreams(11500, tracks, 11);
  assert.equal(expStreams[0].selected, false);
  assert.equal(expStreams[1].selected, true);

  const offStreams = buildBiliSubtitleStreams(11500, tracks, -1);
  assert.equal(offStreams[0].selected, false);
  assert.equal(offStreams[1].selected, false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-bili-map-'));
  try {
    const store = new Store(dir);
    const node = mapBiliSummaryToPlex(
      {
        bvid: 'BV1xx411c7mD',
        aid: 1,
        cid: 2,
        title: 'Test Bili',
        desc: '',
        pic: 'https://i0.hdslb.com/bfs/archive/test.jpg',
        durationSec: 60,
        pubdate: 1700000000,
        ownerName: 'UP',
        ownerMid: 123,
        viewCount: 1000,
      },
      store,
      undefined,
      { includeMedia: true, subtitles: tracks },
    );
    assert.match(String(node.thumb), /\/library\/metadata\/\d+\/thumb\/fit2$/);
    assert.match(String(node.art), /\/library\/metadata\/\d+\/art$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Bilibili poster dimensions and CDN optimization', () => {
  assert.deepEqual(resolvePosterDimensions(), { width: 400, height: 600 });
  assert.deepEqual(resolvePosterDimensions(640, 360), { width: 400, height: 600 });
  assert.deepEqual(resolvePosterDimensions(300, 450), { width: 300, height: 450 });
  assert.deepEqual(resolvePosterDimensions(100, 150), { width: 200, height: 300 });
  assert.deepEqual(resolvePosterDimensions(800, 1200), { width: 480, height: 720 });
  assert.equal(
    optimizeBiliThumbUrl('https://i0.hdslb.com/bfs/archive/abc.jpg', 400),
    'https://i0.hdslb.com/bfs/archive/abc.jpg@480w.jpg',
  );
  assert.equal(
    optimizeBiliThumbUrl('https://i0.hdslb.com/bfs/archive/abc.jpg@600w.jpg', 400),
    'https://i0.hdslb.com/bfs/archive/abc.jpg@600w.jpg',
  );
});

test('Live ID parsing, room URL extraction, and 3-provider Store isolation', () => {
  assert.deepEqual(parseRoomInput('https://www.douyu.com/100'), { platform: 'douyu', roomId: '100' });
  assert.deepEqual(parseRoomInput('https://www.huya.com/998'), { platform: 'huya', roomId: '998' });
  assert.deepEqual(parseRoomInput('https://live.douyin.com/141601416352'), {
    platform: 'douyin',
    roomId: '141601416352',
  });
  assert.deepEqual(parseRoomInput('douyu:666'), { platform: 'douyu', roomId: '666' });
  assert.deepEqual(parseRoomInput('998', 'huya'), { platform: 'huya', roomId: '998' });
  assert.equal(parseRoomInput('invalid room id'), null);

  assert.equal(makeLiveRoomId('douyin', '141601416352'), 'live:douyin:141601416352');
  assert.deepEqual(parseLiveId('live:douyin:141601416352'), { platform: 'douyin', roomId: '141601416352' });
  assert.equal(parseLiveId('live:unknown:1'), null);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j2p-live-store-'));
  try {
    const store = new Store(dir);
    store.syncProviderSections('jellyfin', [
      { libraryId: 'jf1', type: 'movie', title: 'Movies', sourceName: 'Movies', isSplit: false },
    ]);
    store.syncProviderSections('bilibili', [
      { libraryId: 'bili:main', type: 'movie', title: '哔哩哔哩', sourceName: 'Bilibili (Web)', isSplit: false },
    ]);
    store.syncProviderSections('live', [
      { libraryId: 'live:main', type: 'movie', title: '聚合直播', sourceName: 'SimpleLive', isSplit: false },
    ]);
    assert.equal(store.getSections().length, 3);
    store.syncProviderSections('bilibili', [
      { libraryId: 'bili:main', type: 'movie', title: '哔哩哔哩', sourceName: 'Bilibili (Web)', isSplit: false },
    ]);
    assert.equal(store.getSections().length, 3);
    assert.equal(store.getSections()[2].libraryId, 'live:main');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Huya Tars encoder, rotl64, antiCode, Douyin A-Bogus, and Live MPD rewriter', () => {
  const pkt = encodeHuyaCdnTokenExReq('123456-123456');
  assert.ok(pkt.length > 40);
  assert.equal(pkt.readUInt32BE(0), pkt.length);
  assert.ok(pkt.includes(Buffer.from('getCdnTokenInfoEx', 'ascii')));
  assert.ok(pkt.includes(Buffer.from('liveui', 'ascii')));

  assert.equal(rotl64(0x12345678), String(0x34567812));

  const fm = encodeURIComponent(Buffer.from('DWq8BcJ3h6DJt6TY_$0_$1_$2_$3').toString('base64'));
  const anti = buildHuyaAntiCode('stream1', 12345, `wsSecret=abc&wsTime=6b267edf&fm=${fm}&fs=bgct&ctype=huya_pc_exe&t=100`, 1700000000000);
  assert.match(anti, /wsSecret=[0-9a-f]{32}/);
  assert.match(anti, /seqid=1700000012345/);
  assert.match(anti, /wsTime=6b267edf/);

  const ab = generateDouyinABogus('aid=6383&app_name=douyin_web', 'Mozilla/5.0 Chrome/116.0.0.0');
  assert.ok(typeof ab === 'string' && ab.length > 40);

  const sampleMpd =
    '<MPD suggestedPresentationDelay="PT2S"><Period><AdaptationSet><Representation><SegmentTemplate initialization="init-$RepresentationID$.m4s" media="chunk-$RepresentationID$-$Number%05d$.m4s"></SegmentTemplate></Representation></AdaptationSet></Period></MPD>';
  const rewritten = rewriteLiveDashMpd(sampleMpd, 'sess1');
  assert.match(rewritten, /initialization="session\/sess1\/live\/init-\$RepresentationID\$\.m4s"/);
  assert.match(rewritten, /media="session\/sess1\/live\/chunk-\$RepresentationID\$-\$Number%05d\$\.m4s"/);
  assert.match(rewritten, /suggestedPresentationDelay="PT4S"/);
  assert.match(rewritten, /<UTCTiming schemeIdUri="urn:mpeg:dash:utc:direct:2014" value="[^"]+" \/>/);

  const master = buildLiveHlsMasterPlaylist('sess1');
  assert.match(master, /#EXT-X-STREAM-INF:/);
  assert.match(master, /\/video\/:\/transcode\/universal\/session\/sess1\/live\/index\.m3u8/);

  const sampleHls = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-MAP:URI="init-0.m4s"',
    '#EXTINF:2.0,',
    'chunk-00001.ts',
    '',
  ].join('\n');
  const rewrittenHls = rewriteLiveHlsPlaylist(sampleHls, 'sess1');
  assert.match(rewrittenHls, /#EXT-X-MAP:URI="\/video\/:\/transcode\/universal\/session\/sess1\/live\/init-0\.m4s"/);
  assert.match(rewrittenHls, /^\/video\/:\/transcode\/universal\/session\/sess1\/live\/chunk-00001\.ts$/m);

  const audioOnlyMpd =
    '<MPD minimumUpdatePeriod="PT0S" suggestedPresentationDelay="PT0S"><Period><AdaptationSet id="0" contentType="video"><SegmentTimeline></SegmentTimeline></AdaptationSet><AdaptationSet id="1" contentType="audio"><SegmentTimeline><S t="0" d="96248" /></SegmentTimeline></AdaptationSet></Period></MPD>';
  assert.equal(isDashMpdReady(audioOnlyMpd), false);
  assert.match(rewriteLiveDashMpd(audioOnlyMpd, 'sess1'), /suggestedPresentationDelay="PT4S"/);

  const readyMpd =
    '<MPD minimumUpdatePeriod="PT4S" suggestedPresentationDelay="PT4S"><Period><AdaptationSet id="0" contentType="video"><SegmentTimeline><S t="1344" d="66128" /></SegmentTimeline></AdaptationSet><AdaptationSet id="1" contentType="audio"><SegmentTimeline><S t="0" d="96248" /></SegmentTimeline></AdaptationSet></Period></MPD>';
  assert.equal(isDashMpdReady(readyMpd), true);

  const ffmpegDynamicMpd = `<?xml version="1.0" encoding="utf-8"?>
<MPD type="dynamic" availabilityStartTime="2026-12-19T13:10:47.390Z" minimumUpdatePeriod="PT4S" suggestedPresentationDelay="PT4S">
  <Period id="0" start="PT0.0S">
    <AdaptationSet id="0" contentType="video">
      <Representation id="0" mimeType="video/mp4" codecs="avc1.640033" bandwidth="8192000" width="2560" height="1440">
        <SegmentTemplate timescale="16000" initialization="init-$RepresentationID$.m4s" media="chunk-$RepresentationID$-$Number%05d$.m4s" startNumber="1">
          <SegmentTimeline><S t="800" d="63984" /></SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
    <AdaptationSet id="1" contentType="audio">
      <Representation id="1" mimeType="audio/mp4" codecs="mp4a.40.2" bandwidth="133196" audioSamplingRate="44100">
        <AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="2" />
        <SegmentTemplate timescale="44100" initialization="init-$RepresentationID$.m4s" media="chunk-$RepresentationID$-$Number%05d$.m4s" startNumber="1">
          <SegmentTimeline><S t="22" d="89116" /></SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
  const staticMpd = buildStaticLiveDashMpdFromFfmpeg(ffmpegDynamicMpd, 'sess1');
  assert.match(staticMpd, /type="static"/);
  assert.match(staticMpd, /mediaPresentationDuration="PT12H0M0\.000S"/);
  assert.match(staticMpd, /<Period start="PT0S" id="0" duration="PT12H0M0\.000S">/);
  assert.ok(!staticMpd.includes('type="dynamic"'));
  assert.ok(!staticMpd.includes('availabilityStartTime'));
  assert.ok(!staticMpd.includes('%05d'));
  assert.match(staticMpd, /timescale="1000" duration="3999" initialization="session\/sess1\/live\/init-\$RepresentationID\$\.m4s" media="session\/sess1\/live\/chunk-\$RepresentationID\$-\$Number\$\.m4s" startNumber="1"/);
  assert.match(staticMpd, /timescale="1000" duration="2021" initialization="session\/sess1\/live\/init-\$RepresentationID\$\.m4s" media="session\/sess1\/live\/chunk-\$RepresentationID\$-\$Number\$\.m4s" startNumber="1"/);
  assert.match(staticMpd, /audioSamplingRate="44100"/);
});

test('STRM Content-Type sanitizer, needsStrmProbe, ASS sidecar preference, and Bilibili quality cap', () => {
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

  const picked = selectBiliDashStreams(
    {
      quality: 120,
      format: 'dash',
      timelength: 10_000,
      dash: {
        duration: 10,
        video: [
          {
            id: 120,
            baseUrl: 'https://example.com/4k.m4s',
            bandwidth: 8_000_000,
            codecs: 'avc1.640033',
            codecid: 7,
            segmentBase: { initialization: '0-100', indexRange: '101-200' },
          },
          {
            id: 80,
            baseUrl: 'https://example.com/1080.m4s',
            bandwidth: 2_000_000,
            codecs: 'avc1.640028',
            codecid: 7,
            segmentBase: { initialization: '0-100', indexRange: '101-200' },
          },
          {
            id: 64,
            baseUrl: 'https://example.com/720.m4s',
            bandwidth: 1_000_000,
            codecs: 'avc1.64001f',
            codecid: 7,
            segmentBase: { initialization: '0-100', indexRange: '101-200' },
          },
        ],
        audio: [],
      },
    },
    undefined,
    80,
  );
  assert.equal(picked.video?.id, 80);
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

test('subtitle profile parsing, format negotiation, MIME types, VTT cleanup, and Bilibili ASS output', () => {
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
    '痛痛痛\r\n\r\n' +
    '00:00:16.433 --> 00:00:17.768 region:subtitle line:90%\r\n' +
    '{\\pos(960,20)}怎么会这样…\r\n';
  assert.equal(
    cleanSubtitleText(dirtyVtt, 'vtt'),
    'WEBVTT\n\n00:00:12.179 --> 00:00:13.555\n痛痛痛\n\n00:00:16.433 --> 00:00:17.768\n怎么会这样…\n',
  );

  const biliAss = convertBiliSubtitle(
    [
      { from: 1.25, to: 3.5, content: '第一行\n第二行' },
      { from: 5, to: 7.12, content: '测试' },
    ],
    'ass',
  );
  assert.match(biliAss, /^\[Script Info\]/);
  assert.match(biliAss, /\[V4\+ Styles\]/);
  assert.match(biliAss, /\[Events\]/);
  assert.match(biliAss, /Dialogue: 0,0:00:01\.25,0:00:03\.50,Default,第一行\\N第二行/);
  assert.match(biliAss, /Dialogue: 0,0:00:05\.00,0:00:07\.12,Default,测试/);
});
