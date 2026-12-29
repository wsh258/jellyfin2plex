package server

import (
	"container/list"
	"time"
)

// BucketLimit is the size of a token bucket and how long it takes to gain one.
type BucketLimit struct {
	Burst  float64
	Refill time.Duration
}

// Bucket is a token bucket. The zero value is a new one, which is full.
type Bucket struct {
	Left float64
	At   time.Time
}

// Refill returns the bucket as it stands now.
func (b Bucket) Refill(limit BucketLimit, now time.Time) Bucket {
	if b.At.IsZero() {
		return Bucket{limit.Burst, now}
	}
	gained := float64(max(0, now.Sub(b.At))) / float64(limit.Refill)
	return Bucket{min(limit.Burst, b.Left+gained), now}
}

// AddressBuckets is one bucket per client address, forgetting the quietest so that the number stays
// bounded. It is not safe for concurrent use.
type AddressBuckets struct {
	limit BucketLimit
	max   int
	order *list.List // of entry, quietest first
	byKey map[string]*list.Element
}

type entry struct {
	address string
	bucket  Bucket
}

// NewAddressBuckets holds at most max addresses.
func NewAddressBuckets(limit BucketLimit, max int) *AddressBuckets {
	return &AddressBuckets{limit, max, list.New(), map[string]*list.Element{}}
}

// Get returns the bucket of an address as it stands now.
func (a *AddressBuckets) Get(address string, now time.Time) Bucket {
	var b Bucket
	if e, ok := a.byKey[address]; ok {
		b = e.Value.(entry).bucket
	}
	return b.Refill(a.limit, now)
}

// Set stores the bucket of an address.
func (a *AddressBuckets) Set(address string, b Bucket) {
	if e, ok := a.byKey[address]; ok {
		a.order.Remove(e)
	}
	a.byKey[address] = a.order.PushBack(entry{address, b})
	if a.order.Len() > a.max {
		delete(a.byKey, a.order.Remove(a.order.Front()).(entry).address)
	}
}
