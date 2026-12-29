package playback

import (
	"bytes"
	"encoding/binary"
	"strings"
	"testing"
)

func testBox(kind string, payloads ...[]byte) []byte { return appendBox(nil, kind, payloads...) }

func words(values ...uint32) []byte {
	var out []byte
	for _, v := range values {
		out = binary.BigEndian.AppendUint32(out, v)
	}
	return out
}

// testInit has a video track 1 and an audio track 2.
func testInit() []byte {
	trak := func(id uint32, handler string) []byte {
		tkhd := make([]byte, 84)
		binary.BigEndian.PutUint32(tkhd[12:], id)
		hdlr := make([]byte, 24)
		copy(hdlr[8:], handler)
		return testBox("trak", testBox("tkhd", tkhd), testBox("mdia", testBox("hdlr", hdlr)))
	}
	trex := func(id uint32) []byte { return testBox("trex", words(0, id, 0, 0, 0, 0)) }
	return append(testBox("ftyp", []byte("isom0000")),
		testBox("moov", testBox("mvhd", make([]byte, 16)), trak(1, "vide"), trak(2, "soun"),
			testBox("mvex", trex(1), trex(2)))...)
}

// testSegment has ten bytes of video and six of audio.
func testSegment() []byte {
	traf := func(id, offset uint32, sizes ...uint32) []byte {
		trun := words(append([]uint32{0x201, uint32(len(sizes)), offset}, sizes...)...)
		return testBox("traf", testBox("tfhd", words(0, id)), testBox("trun", trun))
	}
	mfhd := testBox("mfhd", make([]byte, 8))
	size := uint32(8 + len(mfhd) + len(traf(1, 0, 4, 6)) + len(traf(2, 0, 6)))
	moof := testBox("moof", mfhd, traf(1, size+8, 4, 6), traf(2, size+8+10, 6))
	out := append(testBox("styp", []byte("msdh")), moof...)
	return append(out, testBox("mdat", []byte("VVVVVVVVVVAAAAAA"))...)
}

func TestSplitInit(t *testing.T) {
	for handler, want := range map[string]struct {
		id     uint32
		absent string
	}{"vide": {1, "soun"}, "soun": {2, "vide"}} {
		out, id, ok := splitInit(testInit(), handler)
		if !ok || id != want.id || !bytes.Contains(out, []byte(handler)) || bytes.Contains(out, []byte(want.absent)) ||
			bytes.Count(out, []byte("trex")) != 1 || !bytes.Contains(out, []byte("ftyp")) {
			t.Error(handler, id, ok, out)
		}
	}
	if _, _, ok := splitInit(testInit(), "text"); ok {
		t.Error("a track which is not there")
	}
}

func TestSplitSegment(t *testing.T) {
	for id, want := range map[uint32]string{1: "VVVVVVVVVV", 2: "AAAAAA"} {
		parts, err := splitSegment(testSegment(), id)
		out := bytes.Join(parts, nil)
		if err != nil || !bytes.HasSuffix(out, []byte("mdat"+want)) {
			t.Fatal(id, out, err)
		}
		// The rewritten data_offset leads from the moof to the track's data.
		moof := bytes.Index(out, []byte("moof")) - 4
		trun := bytes.Index(out, []byte("trun")) - 4
		at := moof + int(binary.BigEndian.Uint32(out[trun+16:]))
		if !strings.HasPrefix(string(out[at:]), want) {
			t.Error(id, at, out)
		}
	}
	if parts, err := splitSegment(testSegment(), 3); err != nil || !bytes.Equal(bytes.Join(parts, nil),
		testBox("styp", []byte("msdh"))) {
		t.Error(parts, err)
	}
}

func TestRunsMayNotMultiplyTheData(t *testing.T) {
	trun := testBox("trun", words(0x001, 1, 0))
	traf := testBox("traf", testBox("tfhd", words(0, 1)), bytes.Repeat(trun, 1000))
	segment := append(testBox("moof", traf), testBox("mdat", make([]byte, 1000))...)
	if parts, err := splitSegment(segment, 1); err == nil {
		t.Error(len(bytes.Join(parts, nil)))
	}
}

// FuzzSplit: no input may panic, hang or grow.
func FuzzSplit(f *testing.F) {
	f.Add(testInit())
	f.Add(testSegment())
	f.Add(words(1, 0x6d6f6f66, 0xffffffff, 0xffffffff))
	f.Add(testBox("moof", testBox("traf", testBox("tfhd", words(0x3b, 1)),
		testBox("trun", words(0xf05, 0xffffffff, 0x80000000)))))
	f.Fuzz(func(t *testing.T, b []byte) {
		for _, handler := range []string{"vide", "soun"} {
			// Each may rewrite a box header into no more than was there.
			if out, _, ok := splitInit(b, handler); ok && len(out) > len(b) {
				t.Errorf("init grew from %d to %d", len(b), len(out))
			}
		}
		for _, id := range []uint32{0, 1, 2} {
			parts, err := splitSegment(b, id)
			if size := len(bytes.Join(parts, nil)); err == nil && size > len(b) {
				t.Errorf("segment grew from %d to %d", len(b), size)
			}
		}
	})
}
