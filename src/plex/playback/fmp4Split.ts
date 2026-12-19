/**
 * Pure-Node ISO-BMFF (fMP4) track splitter.
 * Splits a muxed Jellyfin HLS fMP4 init/segment (video + audio) into separate
 * single-track DASH initialization and media segments in < 1 ms with zero ffmpeg overhead.
 */

interface BoxRange {
  type: string;
  start: number;
  end: number;
  headerSize: number;
  size: number;
}

function listBoxes(buf: Buffer, start: number, end: number): BoxRange[] {
  const boxes: BoxRange[] = [];
  let off = start;
  while (off + 8 <= end) {
    const rawSize = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    let headerSize = 8;
    let size = rawSize;
    if (rawSize === 1) {
      if (off + 16 > end) break;
      const hi = buf.readUInt32BE(off + 8);
      const lo = buf.readUInt32BE(off + 12);
      size = hi * 0x1_0000_0000 + lo;
      headerSize = 16;
    } else if (rawSize === 0) {
      size = end - off;
    }
    if (size < headerSize || off + size > end) break;
    boxes.push({ type, start: off, end: off + size, headerSize, size });
    off += size;
  }
  return boxes;
}

function wrapBox(type: string, children: Buffer[]): Buffer {
  const totalPayload = children.reduce((acc, b) => acc + b.length, 0);
  const header = Buffer.allocUnsafe(8);
  header.writeUInt32BE(8 + totalPayload, 0);
  header.write(type, 4, 4, 'ascii');
  return Buffer.concat([header, ...children]);
}

function getTrakInfo(buf: Buffer, trak: BoxRange): { trackId: number; handler: string } {
  let trackId = 0;
  let handler = '';
  for (const child of listBoxes(buf, trak.start + trak.headerSize, trak.end)) {
    if (child.type === 'tkhd' && child.start + child.headerSize + 24 <= child.end) {
      const version = buf[child.start + child.headerSize];
      const idOffset = child.start + child.headerSize + (version === 1 ? 20 : 12);
      if (idOffset + 4 <= child.end) {
        trackId = buf.readUInt32BE(idOffset);
      }
    } else if (child.type === 'mdia') {
      for (const mChild of listBoxes(buf, child.start + child.headerSize, child.end)) {
        if (mChild.type === 'hdlr' && mChild.start + mChild.headerSize + 12 <= mChild.end) {
          handler = buf.toString('ascii', mChild.start + mChild.headerSize + 8, mChild.start + mChild.headerSize + 12);
        }
      }
    }
  }
  return { trackId, handler };
}

export function splitFmp4Init(buf: Buffer, handlerType: 'vide' | 'soun'): { buffer: Buffer; trackId: number } | null {
  const topBoxes = listBoxes(buf, 0, buf.length);
  const ftyp = topBoxes.find((b) => b.type === 'ftyp');
  const moov = topBoxes.find((b) => b.type === 'moov');
  if (!moov) return null;

  let chosenTrackId = 0;
  const moovChildren: Buffer[] = [];
  const moovSubs = listBoxes(buf, moov.start + moov.headerSize, moov.end);

  // First pass: find the matching trackId
  for (const sub of moovSubs) {
    if (sub.type === 'trak') {
      const info = getTrakInfo(buf, sub);
      if (info.handler === handlerType) {
        chosenTrackId = info.trackId;
        break;
      }
    }
  }
  if (!chosenTrackId) return null;

  // Second pass: rebuild moov keeping only the selected trak and matching mvex/trex
  for (const sub of moovSubs) {
    if (sub.type === 'trak') {
      const info = getTrakInfo(buf, sub);
      if (info.trackId === chosenTrackId) {
        moovChildren.push(buf.subarray(sub.start, sub.end));
      }
    } else if (sub.type === 'mvex') {
      const mvexChildren: Buffer[] = [];
      for (const mvSub of listBoxes(buf, sub.start + sub.headerSize, sub.end)) {
        if (mvSub.type === 'trex') {
          const tidOff = mvSub.start + mvSub.headerSize + 4;
          if (tidOff + 4 <= mvSub.end && buf.readUInt32BE(tidOff) === chosenTrackId) {
            mvexChildren.push(buf.subarray(mvSub.start, mvSub.end));
          }
        } else {
          mvexChildren.push(buf.subarray(mvSub.start, mvSub.end));
        }
      }
      moovChildren.push(wrapBox('mvex', mvexChildren));
    } else {
      moovChildren.push(buf.subarray(sub.start, sub.end));
    }
  }

  const outParts: Buffer[] = [];
  if (ftyp) outParts.push(buf.subarray(ftyp.start, ftyp.end));
  outParts.push(wrapBox('moov', moovChildren));

  return {
    buffer: Buffer.concat(outParts),
    trackId: chosenTrackId,
  };
}

interface TrunSlice {
  oldDataOffset: number;
  byteLength: number;
  relOffsetInTraf: number;
  hasDataOffset: boolean;
}

function parseTrafForSplit(buf: Buffer, traf: BoxRange): { trackId: number; truns: TrunSlice[] } {
  let trackId = 0;
  let defaultSampleSize = 0;
  const truns: TrunSlice[] = [];

  for (const sub of listBoxes(buf, traf.start + traf.headerSize, traf.end)) {
    if (sub.type === 'tfhd' && sub.start + sub.headerSize + 8 <= sub.end) {
      const flags = buf.readUInt32BE(sub.start + sub.headerSize) & 0xffffff;
      let off = sub.start + sub.headerSize + 4;
      trackId = buf.readUInt32BE(off);
      off += 4;
      if (flags & 0x000001) off += 8; // base_data_offset
      if (flags & 0x000002) off += 4; // sample_description_index
      if (flags & 0x000008) off += 4; // default_sample_duration
      if ((flags & 0x000010) && off + 4 <= sub.end) {
        defaultSampleSize = buf.readUInt32BE(off);
      }
    } else if (sub.type === 'trun' && sub.start + sub.headerSize + 8 <= sub.end) {
      const fullHeaderStart = sub.start + sub.headerSize;
      const flags = buf.readUInt32BE(fullHeaderStart) & 0xffffff;
      const sampleCount = buf.readUInt32BE(fullHeaderStart + 4);
      let off = fullHeaderStart + 8;

      const hasDataOffset = (flags & 0x000001) !== 0;
      let oldDataOffset = 0;
      if (hasDataOffset && off + 4 <= sub.end) {
        oldDataOffset = buf.readInt32BE(off);
        off += 4;
      }
      if (flags & 0x000004) off += 4; // first_sample_flags

      const hasDuration = (flags & 0x000100) !== 0;
      const hasSize = (flags & 0x000200) !== 0;
      const hasFlags = (flags & 0x000400) !== 0;
      const hasCto = (flags & 0x000800) !== 0;

      let byteLength = 0;
      if (hasSize) {
        const entrySize = (hasDuration ? 4 : 0) + 4 + (hasFlags ? 4 : 0) + (hasCto ? 4 : 0);
        const sizeDelta = hasDuration ? 4 : 0;
        for (let i = 0; i < sampleCount; i++) {
          const sampleSizeOff = off + i * entrySize + sizeDelta;
          if (sampleSizeOff + 4 > sub.end) break;
          byteLength += buf.readUInt32BE(sampleSizeOff);
        }
      } else if (defaultSampleSize > 0) {
        byteLength = sampleCount * defaultSampleSize;
      }

      truns.push({
        oldDataOffset,
        byteLength,
        relOffsetInTraf: sub.start - traf.start,
        hasDataOffset,
      });
    }
  }

  return { trackId, truns };
}

export function splitFmp4Segment(buf: Buffer, wantTrackId: number): Buffer {
  const topBoxes = listBoxes(buf, 0, buf.length);
  const outParts: Buffer[] = [];

  for (let i = 0; i < topBoxes.length; i++) {
    const box = topBoxes[i];
    if (box.type === 'styp') {
      outParts.push(buf.subarray(box.start, box.end));
      continue;
    }
    if (box.type !== 'moof') {
      continue;
    }

    const mdat = topBoxes[i + 1]?.type === 'mdat' ? topBoxes[i + 1] : undefined;
    if (!mdat) continue;
    i++; // consume paired mdat

    const moofSubs = listBoxes(buf, box.start + box.headerSize, box.end);
    const newMoofChildren: Buffer[] = [];
    let keptTrafInfo: { copy: Buffer; truns: TrunSlice[] } | null = null;

    for (const sub of moofSubs) {
      if (sub.type === 'mfhd') {
        newMoofChildren.push(buf.subarray(sub.start, sub.end));
      } else if (sub.type === 'traf') {
        const info = parseTrafForSplit(buf, sub);
        if (info.trackId === wantTrackId) {
          const copy = Buffer.from(buf.subarray(sub.start, sub.end));
          keptTrafInfo = { copy, truns: info.truns };
          newMoofChildren.push(copy);
        }
      }
    }

    if (!keptTrafInfo) continue;

    // Build new moof first (trun.data_offset is patched in-place right after)
    const newMoof = wrapBox('moof', newMoofChildren);
    const newMoofSize = newMoof.length;
    const trafOffsetInMoof = newMoof.length - keptTrafInfo.copy.length;

    const payloadChunks: Buffer[] = [];
    let writeCursorFromMdatStart = 8; // new mdat has 8-byte header

    const mdatPayloadStart = mdat.start + mdat.headerSize;
    const mdatPayloadLen = mdat.end - mdatPayloadStart;

    for (const trun of keptTrafInfo.truns) {
      if (!trun.hasDataOffset) continue;
      // Locate this trun inside newMoof: trafOffsetInMoof + relOffsetInTraf + 8 (box header) + 4 (ver/flags) + 4 (sample_count)
      const dataOffFieldPos = trafOffsetInMoof + trun.relOffsetInTraf + 16;

      let sliceStartInBuf = box.start + trun.oldDataOffset;
      if (sliceStartInBuf < mdatPayloadStart || sliceStartInBuf >= mdat.end) {
        sliceStartInBuf = mdatPayloadStart;
      }
      const maxAvail = mdat.end - sliceStartInBuf;
      const sliceLen = trun.byteLength > 0 ? Math.min(trun.byteLength, maxAvail) : Math.min(mdatPayloadLen, maxAvail);

      payloadChunks.push(buf.subarray(sliceStartInBuf, sliceStartInBuf + sliceLen));
      if (dataOffFieldPos + 4 <= newMoof.length) {
        newMoof.writeInt32BE(newMoofSize + writeCursorFromMdatStart, dataOffFieldPos);
      }
      writeCursorFromMdatStart += sliceLen;
    }

    const totalPayload = payloadChunks.reduce((acc, c) => acc + c.length, 0);
    const mdatHeader = Buffer.allocUnsafe(8);
    mdatHeader.writeUInt32BE(8 + totalPayload, 0);
    mdatHeader.write('mdat', 4, 4, 'ascii');

    outParts.push(newMoof, mdatHeader, ...payloadChunks);
  }

  return Buffer.concat(outParts);
}
