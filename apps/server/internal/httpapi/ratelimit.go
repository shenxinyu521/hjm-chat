package httpapi

import (
	"maps"
	"net/http"
	"strconv"
	"sync"
	"time"
)

// RateLimiter is shared by the public authentication writes on this node.
type RateLimiter struct {
	mu        sync.Mutex
	now       func() time.Time
	rpm       int
	capacity  time.Duration
	nextSweep time.Time
	buckets   map[string]rateBucket
}

type rateBucket struct {
	credit time.Duration
	last   time.Time
}

func NewRateLimiter(rpm int, now func() time.Time) *RateLimiter {
	if now == nil {
		now = time.Now
	}
	burst := min(max(rpm/3, 5), rpm)
	return &RateLimiter{
		now: now, rpm: rpm, capacity: time.Duration(burst) * time.Minute,
		buckets: make(map[string]rateBucket),
	}
}

// Allow returns the decision and whole seconds until the next token. Each
// token costs one minute of credit accrued at rpm times elapsed time. Integer
// arithmetic preserves fractional refills across frequent rejected requests.
func (l *RateLimiter) Allow(ip string) (bool, int) {
	if l.rpm <= 0 {
		return true, 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	if !now.Before(l.nextSweep) {
		// Every bucket refills in at most a minute. Sweep on traffic so an
		// idle router needs neither a background goroutine nor a Close hook.
		maps.DeleteFunc(l.buckets, func(_ string, b rateBucket) bool {
			return now.Sub(b.last) >= time.Minute
		})
		l.nextSweep = now.Add(time.Minute)
	}
	b, ok := l.buckets[ip]
	if !ok {
		b = rateBucket{credit: l.capacity, last: now}
	} else if elapsed := now.Sub(b.last); elapsed > 0 {
		b.credit = min(l.capacity, b.credit+min(elapsed, time.Minute)*time.Duration(l.rpm))
		b.last = now
	}
	allowed := b.credit >= time.Minute
	if allowed {
		b.credit -= time.Minute
	}
	l.buckets[ip] = b
	if allowed {
		return true, 0
	}
	perSecond := time.Duration(l.rpm) * time.Second
	return false, int((time.Minute - b.credit + perSecond - 1) / perSecond)
}

func (l *RateLimiter) limitAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/auth/register", "/api/v1/auth/login", "/api/v1/auth/refresh":
			if ok, retry := l.Allow(requestIP(r)); !ok {
				w.Header().Set("Retry-After", strconv.Itoa(retry))
				writeFailure(w, r, http.StatusTooManyRequests, "rate_limited", "Too many requests, please try again later")
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}
