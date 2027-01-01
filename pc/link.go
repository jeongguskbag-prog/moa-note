// PC 서버(moanote-server)와의 연결 하나. 안드로이드 앱의 LanLink.kt 와 같은 일을 함 (약속은 server/secure.go 참고)
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

type link struct {
	addr, room, name, dev string
	emit                  func(typ string, v any)
	deliver               func(from string, body []byte)

	ctx    context.Context
	cancel context.CancelFunc
	out    chan outMsg
	mu     sync.Mutex
	over   bool
	self   string

	base, boot string
	box        *box
	turn       int64 // sender 안에서만 씀
}
type outMsg struct {
	to   string
	body []byte
}
type refused string

func (r refused) Error() string { return string(r) }

var (
	roomRe = regexp.MustCompile(`^[0-9]{6}$`)
	bootRe = regexp.MustCompile(`^[0-9a-f]{32}$`)
	// 회사 프록시 설정을 따르지 않고 서버로 바로 감
	httpc = &http.Client{
		Transport:     &http.Transport{DialContext: (&net.Dialer{Timeout: 10 * time.Second}).DialContext, ResponseHeaderTimeout: 60 * time.Second},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
)

func newLink(addr, room, name, dev string, emit func(string, any), deliver func(string, []byte)) *link {
	ctx, cancel := context.WithCancel(context.Background())
	return &link{addr: addr, room: room, name: name, dev: dev, emit: emit, deliver: deliver, ctx: ctx, cancel: cancel, out: make(chan outMsg, 4096)}
}

func (l *link) start() { go l.run() }
func (l *link) stop()  { l.end() }

// 끝났음을 한 번만 표시
func (l *link) end() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.over {
		return false
	}
	l.over = true
	l.cancel()
	return true
}
func (l *link) state(s, msg string) { l.emit("state", map[string]string{"state": s, "msg": msg}) }
func (l *link) fail(s, msg string) {
	if l.end() {
		l.state(s, msg)
	}
}
func (l *link) id() string { l.mu.Lock(); defer l.mu.Unlock(); return l.self }

func (l *link) run() {
	if !roomRe.MatchString(l.room) {
		l.fail("error", "방 번호는 숫자 6자리예요")
		return
	}
	host, code, secured := strings.Cut(l.addr, "#")
	if secured {
		c := normCode(code)
		if len(c) != 16 {
			l.fail("error", "접속 암호(# 뒤)가 맞지 않아요. PC 서버 창에 나온 한 줄을 그대로 넣어 주세요")
			return
		}
		l.box = newBox(c)
	}
	l.base = baseURL(host, secured)
	if l.base == "" {
		if secured {
			l.fail("error", "PC 서버 주소가 맞지 않아요. PC 서버 창에 나온 한 줄을 그대로 넣어 주세요")
		} else {
			l.fail("error", "외부 주소에는 접속 암호가 필요해요. PC 서버를 '외부에서도'로 켜고, 창에 나온 # 까지 한 줄을 그대로 넣어 주세요")
		}
		return
	}
	err := l.listen()
	var r refused
	switch {
	case errors.As(err, &r):
		l.fail("error", string(r))
	case l.id() != "":
		l.fail("closed", "PC 서버와 연결이 끊겼어요")
	case secured:
		l.fail("error", "PC 서버에 연결하지 못했어요. PC 서버가 켜져 있는지, 주소가 맞는지 확인해 주세요. 같은 와이파이나 같은 PC 라면 서버 창에 나온 192.168… 주소를 써 보세요")
	default:
		l.fail("error", "PC 서버에 연결하지 못했어요. 같은 와이파이인지, 서버가 켜져 있는지, 주소가 맞는지 확인해 주세요")
	}
}

func (l *link) listen() error {
	once := randomHex()
	// 답이 오지 않으면 끊음: 서버는 15초쯤마다 살아 있다는 줄을 보냄
	ctx, cancel := context.WithCancel(l.ctx)
	defer cancel()
	quiet := time.AfterFunc(15*time.Second, cancel)
	defer quiet.Stop()
	var req *http.Request
	var err error
	if l.box == nil {
		req, err = http.NewRequestWithContext(ctx, "GET", l.base+"/r/"+l.room+"/events?"+url.Values{"name": {l.name}, "dev": {l.dev}}.Encode(), nil)
	} else {
		h, e := http.NewRequestWithContext(ctx, "GET", l.base+"/x/hello", nil)
		if e != nil {
			return e
		}
		res, e := httpc.Do(h)
		if e != nil {
			return e
		}
		b, _ := io.ReadAll(io.LimitReader(res.Body, 64))
		res.Body.Close()
		l.boot = strings.TrimSpace(string(b))
		if res.StatusCode != 200 || !bootRe.MatchString(l.boot) {
			return refused("이 서버는 외부 접속용이 아니에요. PC 서버를 최신 것으로 바꾸고 '외부에서도'로 켜 주세요")
		}
		req, err = http.NewRequestWithContext(ctx, "GET", l.base+"/x/events", nil)
		if err == nil {
			req.Header.Set("X-M", l.head("events", map[string]any{"boot": l.boot, "room": l.room, "name": l.name, "dev": l.dev, "c": once}))
		}
	}
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "text/event-stream")
	res, err := httpc.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case 200:
	case 401:
		if l.box == nil {
			return refused("이 서버는 접속 암호가 필요해요. PC 서버 창에 나온 # 까지 한 줄을 그대로 넣어 주세요")
		}
		return refused("접속 암호가 맞지 않아요. PC 서버 창에 나온 한 줄을 그대로 넣어 주세요")
	case 409:
		return refused("방이 가득 찼어요 (최대 4명)")
	default:
		return refused(fmt.Sprintf("PC 서버 응답이 이상해요 (%d)", res.StatusCode))
	}
	r := bufio.NewReaderSize(alive{res.Body, quiet}, 1<<16)
	for seq := 0; ; {
		line, err := r.ReadString('\n')
		if err != nil {
			return err
		}
		s, ok := strings.CutPrefix(strings.TrimRight(line, "\r\n"), "data: ")
		if !ok {
			continue
		}
		pt := []byte(s)
		if l.box != nil {
			seq++
			raw, err := base64.RawURLEncoding.DecodeString(s)
			if err != nil {
				return err
			}
			if pt, err = l.box.open(fmt.Sprintf("%s|%d", once, seq), raw); err != nil {
				return err
			}
		}
		var o struct {
			Sys, ID, Hub, From string
			Msg                json.RawMessage
			List               json.RawMessage
		}
		if err := json.Unmarshal(pt, &o); err != nil {
			return err
		}
		switch o.Sys {
		case "hello":
			l.mu.Lock()
			l.self = o.ID
			over := l.over
			l.mu.Unlock()
			if !over {
				go l.sender()
				l.state("connected", "")
			}
		case "members":
			if len(o.List) == 0 {
				o.List = json.RawMessage("[]")
			}
			l.emit("peers", map[string]any{"self": l.id(), "hub": o.Hub, "list": o.List})
		default:
			var m string
			if json.Unmarshal(o.Msg, &m) != nil {
				m = string(o.Msg)
			}
			l.deliver(o.From, []byte(m))
		}
	}
}

// 무엇이든 읽히면 시계를 되감음
type alive struct {
	r io.Reader
	t *time.Timer
}

func (a alive) Read(p []byte) (int, error) {
	n, err := a.r.Read(p)
	if n > 0 {
		a.t.Reset(40 * time.Second)
	}
	return n, err
}

func (l *link) send(to string, body []byte) {
	if l.id() == "" {
		return
	}
	select {
	case l.out <- outMsg{to, body}:
	case <-l.ctx.Done():
	}
}

func (l *link) sender() {
	for {
		var m outMsg
		select {
		case <-l.ctx.Done():
			return
		case m = <-l.out:
		}
		// 인터넷은 잠깐씩 끊기므로 다시 보냄. 끝내 못 보내면 끊긴 것으로 알림 (다시 들어오면 합쳐짐)
		ok := false
		for _, wait := range []time.Duration{time.Second, 3 * time.Second, 0} {
			code := l.post(m)
			if ok = code/100 == 2 || code == 413; ok || code == 401 || code == 403 {
				break
			}
			select {
			case <-l.ctx.Done():
				return
			case <-time.After(wait):
			}
		}
		if !ok {
			l.fail("closed", "PC 서버와 연결이 끊겼어요")
			return
		}
	}
}

func (l *link) post(m outMsg) int {
	ctx, cancel := context.WithTimeout(l.ctx, 60*time.Second)
	defer cancel()
	u, body, hd := "", m.body, ""
	if l.box == nil {
		q := url.Values{"id": {l.id()}}
		if m.to != "" {
			q.Set("to", m.to)
		}
		u = l.base + "/r/" + l.room + "/send?" + q.Encode()
	} else {
		k := randomHex()
		l.turn++
		u = l.base + "/x/send"
		hd = l.head("send", map[string]any{"boot": l.boot, "room": l.room, "id": l.id(), "to": m.to, "n": l.turn, "len": len(m.body), "c": k})
		body = l.box.seal("body|"+k, m.body)
	}
	req, err := http.NewRequestWithContext(ctx, "POST", u, bytes.NewReader(body))
	if err != nil {
		return 0
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	if hd != "" {
		req.Header.Set("X-M", hd)
	}
	res, err := httpc.Do(req)
	if err != nil {
		return 0
	}
	io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
	res.Body.Close()
	return res.StatusCode
}

func (l *link) head(what string, v any) string {
	b, _ := json.Marshal(v)
	return base64.RawURLEncoding.EncodeToString(l.box.seal(what, b))
}

// 접속 암호로 잠그고 여는 상자. 보내는 쪽마다 열쇠가 다름
type box struct{ out, in cipher.AEAD }

func newBox(code string) *box {
	k := sha256.Sum256([]byte("moanote-relay-1\n" + code))
	mk := func(label string) cipher.AEAD {
		h := hmac.New(sha256.New, k[:])
		h.Write([]byte(label))
		b, err := aes.NewCipher(h.Sum(nil))
		if err != nil {
			panic(err)
		}
		g, err := cipher.NewGCM(b)
		if err != nil {
			panic(err)
		}
		return g
	}
	return &box{mk("c2s"), mk("s2c")}
}
func (b *box) seal(aad string, pt []byte) []byte {
	n := make([]byte, 12, 12+len(pt)+16)
	if _, err := rand.Read(n); err != nil {
		panic(err)
	}
	return b.out.Seal(n, n, pt, []byte(aad))
}
func (b *box) open(aad string, s []byte) ([]byte, error) {
	if len(s) < 28 {
		return nil, errors.New("short")
	}
	return b.in.Open(nil, s[:12], s[12:], []byte(aad))
}

func randomHex() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

func normCode(s string) string {
	s = strings.NewReplacer("O", "0", "I", "1", "L", "1").Replace(strings.ToUpper(s))
	return strings.Map(func(c rune) rune {
		if c >= '0' && c <= '9' || c >= 'A' && c <= 'Z' {
			return c
		}
		return -1
	}, s)
}

// "192.168.0.10:8765" → http://192.168.0.10:8765. 접속 암호가 없으면 사설 IP·.local 만
func baseURL(addr string, secured bool) string {
	a := strings.TrimRight(strings.TrimPrefix(strings.TrimSpace(addr), "http://"), "/")
	if !strings.Contains(a, ":") {
		a += ":8765"
	}
	u, err := url.Parse("http://" + a)
	if err != nil || u.Hostname() == "" || u.Port() == "" || u.User != nil || u.Path != "" || u.RawQuery != "" {
		return ""
	}
	if !secured && !strings.HasSuffix(u.Hostname(), ".local") {
		ip := net.ParseIP(u.Hostname())
		if u.Hostname() == "localhost" {
			ip = net.IPv4(127, 0, 0, 1)
		}
		if ip = ip.To4(); ip == nil || !(ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip[0] == 100 && ip[1]&0xc0 == 64) { // 100.64/10 (통신사 핫스팟)
			return ""
		}
	}
	return "http://" + u.Host
}
