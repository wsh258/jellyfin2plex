import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DualServer } from '../src/net/dualServer.js';
import { estimateMediaSize, mapJellyfinItemToPlex, ticksToMs } from '../src/plex/mapper.js';
import { decidePlayback } from '../src/plex/playback/decision.js';
import { splitFmp4Init, splitFmp4Segment } from '../src/plex/playback/fmp4Split.js';
import { buildTimelineDashMpd, extractMasterCodecs, parseJellyfinHlsPlaylist } from '../src/plex/playback/jellyfinDash.js';
import { cleanSubtitleText, rewriteHlsPlaylist } from '../src/plex/routes/playback.js';
import { marshalPlex, setPlexCorsHeaders } from '../src/plex/serializer.js';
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

  // cleanSubtitleText strips ASS override blocks & converts \N while keeping raw ASS intact
  const sample = '{\\fad(1000,0)\\pos(960,20)}你好\\N世界';
  assert.equal(cleanSubtitleText(sample, 'srt'), '你好\n世界');
  assert.equal(cleanSubtitleText(sample, 'vtt'), '你好\n世界');
  assert.equal(cleanSubtitleText(sample, 'ass'), sample);

  // mapper exposes key for embedded extractable text subtitles, not PGS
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
              { Type: 'Video', Index: 0, Codec: 'h264', Width: 1920, Height: 1080 },
              { Type: 'Audio', Index: 1, Codec: 'aac', Channels: 2, IsDefault: true },
              { Type: 'Subtitle', Index: 2, Codec: 'subrip', IsExternal: false, IsTextSubtitleStream: true, SupportsExternalStream: true },
              { Type: 'Subtitle', Index: 3, Codec: 'pgssub', IsExternal: false, IsTextSubtitleStream: false, SupportsExternalStream: false },
            ],
          },
        ],
      },
      store,
    );
    const part = ((mapped.Media as Array<Record<string, unknown>>)[0].Part as Array<Record<string, unknown>>)[0];
    const streams = part.Stream as Array<Record<string, unknown>>;
    assert.match(String(streams[2].key), /^\/library\/streams\/\d+\?format=srt$/);
    assert.equal(streams[3].key, undefined);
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
