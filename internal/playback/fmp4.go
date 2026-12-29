package playback

import (
	"encoding/binary"
	"errors"
	"iter"
)

// Jellyfin's HLS is fragmented MP4 with video and audio muxed together. DASH wants a track each, so the
// init segment and every media segment are split, without re-encoding. The media is hostile input.

// box is where an ISO base media box lies in a buffer.
type box struct {
	kind               string
	start, end, header int
}

func (b box) body() int { return b.start + b.header }

// boxes are those lying one after another in b[start:end]. It stops at the first which does not fit.
func boxes(b []byte, start, end int) iter.Seq[box] {
	return func(yield func(box) bool) {
		for off := start; end-off >= 8; {
			size, header := uint64(binary.BigEndian.Uint32(b[off:])), 8
			switch size {
			case 0:
				size = uint64(end - off)
			case 1:
				if end-off < 16 {
					return
				}
				size, header = binary.BigEndian.Uint64(b[off+8:]), 16
			}
			if size < uint64(header) || size > uint64(end-off) {
				return
			}
			next := off + int(size)
			if !yield(box{string(b[off+4 : off+8]), off, next, header}) {
				return
			}
			off = next
		}
	}
}

func children(b []byte, parent box) iter.Seq[box] { return boxes(b, parent.body(), parent.end) }

// appendBox appends a box of the given kind around the parts.
func appendBox(out []byte, kind string, parts ...[]byte) []byte {
	size := 8
	for _, part := range parts {
		size += len(part)
	}
	out = binary.BigEndian.AppendUint32(out, uint32(size))
	out = append(out, kind...)
	for _, part := range parts {
		out = append(out, part...)
	}
	return out
}

// trakInfo returns the ID and handler ("vide" or "soun") of a track.
func trakInfo(b []byte, trak box) (id uint32, handler string) {
	for child := range children(b, trak) {
		switch {
		case child.kind == "tkhd" && child.end-child.body() >= 24:
			offset := child.body() + 12
			if b[child.body()] == 1 {
				offset = child.body() + 20
			}
			if child.end-offset >= 4 {
				id = binary.BigEndian.Uint32(b[offset:])
			}
		case child.kind == "mdia":
			for media := range children(b, child) {
				if media.kind == "hdlr" && media.end-media.body() >= 12 {
					handler = string(b[media.body()+8 : media.body()+12])
				}
			}
		}
	}
	return id, handler
}

// splitInit returns an init segment holding only the first track of a handler, and that track's ID; false
// if there is no such track.
func splitInit(b []byte, handler string) ([]byte, uint32, bool) {
	var ftyp, moov box
	for top := range boxes(b, 0, len(b)) {
		if top.kind == "ftyp" && ftyp.end == 0 {
			ftyp = top
		}
		if top.kind == "moov" && moov.end == 0 {
			moov = top
		}
	}
	if moov.end == 0 {
		return nil, 0, false
	}
	var chosen uint32
	for sub := range children(b, moov) {
		if sub.kind == "trak" {
			if id, h := trakInfo(b, sub); h == handler {
				chosen = id
				break
			}
		}
	}
	if chosen == 0 {
		return nil, 0, false
	}

	var kept []byte
	for sub := range children(b, moov) {
		switch sub.kind {
		case "trak":
			if id, _ := trakInfo(b, sub); id == chosen {
				kept = append(kept, b[sub.start:sub.end]...)
			}
		case "mvex":
			var extends []byte
			for child := range children(b, sub) {
				if child.kind == "trex" {
					at := child.body() + 4
					if child.end-at < 4 || binary.BigEndian.Uint32(b[at:]) != chosen {
						continue
					}
				}
				extends = append(extends, b[child.start:child.end]...)
			}
			kept = appendBox(kept, "mvex", extends)
		default:
			kept = append(kept, b[sub.start:sub.end]...)
		}
	}
	out := append([]byte(nil), b[ftyp.start:ftyp.end]...)
	return appendBox(out, "moov", kept), chosen, true
}

// trun is one run of samples in a track fragment.
type trun struct {
	dataOffset int32  // from the start of the moof
	length     uint64 // of its samples; 0 is not known
	at         int    // of the box, from the start of the traf
	hasOffset  bool
}

func parseTraf(b []byte, traf box) (trackID uint32, truns []trun) {
	var defaultSize uint64
	for sub := range children(b, traf) {
		if sub.end-sub.body() < 8 {
			continue
		}
		flags := binary.BigEndian.Uint32(b[sub.body():]) & 0xffffff
		switch sub.kind {
		case "tfhd":
			trackID = binary.BigEndian.Uint32(b[sub.body()+4:])
			off := sub.body() + 8
			if flags&0x01 != 0 {
				off += 8 // base_data_offset
			}
			if flags&0x02 != 0 {
				off += 4 // sample_description_index
			}
			if flags&0x08 != 0 {
				off += 4 // default_sample_duration
			}
			if flags&0x10 != 0 && sub.end-off >= 4 {
				defaultSize = uint64(binary.BigEndian.Uint32(b[off:]))
			}
		case "trun":
			count := uint64(binary.BigEndian.Uint32(b[sub.body()+4:]))
			off := sub.body() + 8
			run := trun{at: sub.start - traf.start, hasOffset: flags&0x01 != 0}
			if run.hasOffset && sub.end-off >= 4 {
				run.dataOffset = int32(binary.BigEndian.Uint32(b[off:]))
				off += 4
			}
			if flags&0x04 != 0 {
				off += 4 // first_sample_flags
			}
			if flags&0x200 != 0 { // each sample has its size
				entry, before := 4, 0
				if flags&0x100 != 0 { // duration
					entry, before = entry+4, 4
				}
				if flags&0x400 != 0 { // flags
					entry += 4
				}
				if flags&0x800 != 0 { // composition time offset
					entry += 4
				}
				// count is not to be trusted; the box's end stops the loop.
				for i, at := uint64(0), off+before; i < count && sub.end-at >= 4; i, at = i+1, at+entry {
					run.length += uint64(binary.BigEndian.Uint32(b[at:]))
				}
			} else {
				run.length = count * defaultSize
			}
			truns = append(truns, run)
		}
	}
	return trackID, truns
}

var errOverlap = errors.New("fMP4 fragment runs claim more than its data")

// splitSegment returns the media segment of one track, in pieces which refer to b where they can.
func splitSegment(b []byte, trackID uint32) ([][]byte, error) {
	var out [][]byte
	var moof box // awaiting its mdat
	for top := range boxes(b, 0, len(b)) {
		if moof.end != 0 && top.kind == "mdat" {
			parts, err := splitFragment(b, moof, top, trackID)
			if err != nil {
				return nil, err
			}
			out = append(out, parts...)
			moof = box{}
			continue
		}
		moof = box{}
		switch top.kind {
		case "styp":
			out = append(out, b[top.start:top.end])
		case "moof":
			moof = top
		}
	}
	return out, nil
}

// splitFragment rewrites a moof and mdat to hold one track; nothing if the track is not in them.
func splitFragment(b []byte, moof, mdat box, trackID uint32) ([][]byte, error) {
	var kept []byte // the children of the new moof
	var runs []trun
	trafLen := 0
	for sub := range children(b, moof) {
		switch sub.kind {
		case "mfhd":
			kept = append(kept, b[sub.start:sub.end]...)
		case "traf":
			if id, truns := parseTraf(b, sub); id == trackID {
				trafLen, runs = sub.end-sub.start, truns
				kept = append(kept, b[sub.start:sub.end]...)
			}
		}
	}
	if trafLen == 0 {
		return nil, nil
	}

	newMoof := appendBox(make([]byte, 0, len(kept)+8), "moof", kept)
	// Where the traf is taken to be: at the end.
	trafOffset := len(newMoof) - trafLen

	available := mdat.end - mdat.body()
	data := [][]byte{nil} // the header goes first
	total := 0
	for _, run := range runs {
		if !run.hasOffset {
			continue
		}
		start := int64(moof.start) + int64(run.dataOffset)
		if start < int64(mdat.body()) || start >= int64(mdat.end) {
			start = int64(mdat.body())
		}
		length := mdat.end - int(start)
		most := uint64(available)
		if run.length > 0 {
			most = run.length
		}
		length = int(min(uint64(length), most))
		// Real runs do not overlap. Without this, many runs over the same data would multiply it.
		if length > available-total {
			return nil, errOverlap
		}
		data = append(data, b[start:int(start)+length])
		// trun: box header, version and flags, sample count, then data_offset.
		if at := trafOffset + run.at + 16; at+4 <= len(newMoof) {
			binary.BigEndian.PutUint32(newMoof[at:], uint32(len(newMoof)+8+total))
		}
		total += length
	}
	header := binary.BigEndian.AppendUint32(nil, uint32(8+total))
	data[0] = append(header, "mdat"...)
	return append([][]byte{newMoof}, data...), nil
}
