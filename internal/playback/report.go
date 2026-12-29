package playback

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/jellyfin"
)

const (
	// maxReporting bounds the sessions whose reports are in hand at once, and maxWaiting those of each
	// which wait to be sent.
	maxReporting = 64
	maxWaiting   = 4
	// reportGrace is how long closing waits for reports to be sent.
	reportGrace = 5 * time.Second
)

type reportKind int

const (
	started reportKind = iota
	progressed
	stopped
	left // ends what was reported another way
)

type report struct {
	kind   reportKind
	itemID string
	ticks  int64
	paused bool
	as     jellyfin.Playback
}

// reporter passes watch state to Jellyfin after the client has been answered: in order for each session,
// and with only the latest of the positions which wait.
type reporter struct {
	jf     *jellyfin.Client
	log    *slog.Logger
	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup

	mu      sync.Mutex
	waiting map[string][]report // by play session, which has an entry while it is being sent for
	closed  bool
}

func newReporter(jf *jellyfin.Client, log *slog.Logger) *reporter {
	q := &reporter{jf: jf, log: log, waiting: map[string][]report{}}
	q.ctx, q.cancel = context.WithCancel(context.Background())
	return q
}

func (q *reporter) add(session string, next report) {
	q.mu.Lock()
	defer q.mu.Unlock()
	queue, busy := q.waiting[session]
	if q.closed || !busy && len(q.waiting) >= maxReporting {
		q.log.Warn("Watch state not passed to Jellyfin: too much is waiting")
		return
	}
	if n := len(queue); n > 0 && (n >= maxWaiting ||
		next.kind == progressed && queue[n-1].kind == progressed && queue[n-1].itemID == next.itemID && queue[n-1].as == next.as) {
		queue[n-1] = next
	} else {
		queue = append(queue, next)
	}
	q.waiting[session] = queue
	if !busy {
		q.wg.Go(func() { q.send(session) })
	}
}

// send sends what waits for a session until there is no more.
func (q *reporter) send(session string) {
	for {
		q.mu.Lock()
		queue := q.waiting[session]
		if len(queue) == 0 {
			delete(q.waiting, session)
			q.mu.Unlock()
			return
		}
		next := queue[0]
		q.waiting[session] = queue[1:]
		q.mu.Unlock()

		var err error
		switch next.kind {
		case started:
			err = q.jf.ReportStart(q.ctx, next.itemID, next.as)
		case progressed:
			err = q.jf.ReportProgress(q.ctx, next.itemID, next.ticks, next.paused, next.as)
		case stopped:
			err = q.jf.ReportStopped(q.ctx, next.itemID, next.ticks, next.as)
		case left:
			err = q.jf.ReportLeft(q.ctx, next.itemID, next.as)
		}
		if err != nil {
			q.log.Warn("Failed to pass watch state to Jellyfin", "err", sanitizeURLs(err.Error()))
		}
	}
}

// close sends what is waiting, within a limit, and takes no more.
func (q *reporter) close() {
	q.mu.Lock()
	q.closed = true
	q.mu.Unlock()
	defer time.AfterFunc(reportGrace, q.cancel).Stop()
	q.wg.Wait()
	q.cancel()
}
