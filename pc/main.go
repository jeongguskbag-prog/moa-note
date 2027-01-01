// 모아노트 PC 프로그램: 휴대폰 앱과 같은 화면(app/src/main/assets/www)을 PC 창으로 띄움.
//
// 이 프로그램 안에 화면 파일이 모두 들어 있고, 이 PC 안에서만 열리는 주소(127.0.0.1)로 Edge·Chrome 의 전용 창에 보여 줌.
// 노트는 이 PC 의 전용 폴더(설정 폴더/MoaNote)에 저장. 평소 쓰는 브라우저의 기록·로그인과 섞이지 않음.
// 인터넷으로 보내는 것은 없음. "함께 쓰기"를 켰을 때만 사용자가 넣은 PC 서버로 연결.
package main

import (
	"archive/zip"
	"bytes"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

//go:embed www.zip
var wwwZip []byte

//go:embed host.js
var hostJS string

//go:embed icon.png
var iconPNG []byte

// 노트는 주소(포트까지)별로 저장되므로 포트를 바꾸면 안 됨
var addr = "127.0.0.1:" + envOr("MOANOTE_PORT", "47865") // 환경 변수는 시험용
var origin = "http://" + addr

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

const maxFile = 300 << 20

var version = "dev"

var mimes = map[string]string{ // Windows 의 레지스트리 설정에 흔들리지 않게 직접 정함
	".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".wasm": "application/wasm",
	".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".json": "application/json", ".txt": "text/plain; charset=utf-8",
}

type app struct {
	files map[string]*zip.File
	dir   string
	token string // 두 번째로 켠 프로그램이 파일을 넘길 때 씀

	mu      sync.Mutex
	page    chan string // 열려 있는 화면으로 보내는 줄. 없으면 nil
	main    bool        // 노트 화면인지 (사용 설명서를 보는 중이면 아님)
	seen    bool
	left    time.Time // 화면이 마지막으로 닫힌 때
	link    *link
	inbox   map[string][]byte
	seq     int
	pending []string // 화면이 준비되면 열 파일
	doc     []byte
}

func newApp(dir string) (*app, error) {
	z, err := zip.NewReader(bytes.NewReader(wwwZip), int64(len(wwwZip)))
	if err != nil {
		return nil, err
	}
	a := &app{files: map[string]*zip.File{}, dir: dir, inbox: map[string][]byte{}, left: time.Now()}
	for _, f := range z.File {
		a.files["/"+f.Name] = f
	}
	return a, nil
}

// 화면에 사건을 알림
func (a *app) push(typ string, v any) {
	b, _ := json.Marshal(map[string]any{"t": typ, "d": v})
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.page != nil {
		select {
		case a.page <- string(b):
		default: // 화면이 멈춰 있음
		}
	}
}

func (a *app) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	// 다른 웹사이트가 이 주소를 몰래 부르지 못하게: 주소 이름이 맞고, 내 화면에서 온 것만
	if req.Host != addr {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	h := w.Header()
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Content-Security-Policy", "frame-ancestors 'self'")
	h.Set("Referrer-Policy", "no-referrer")
	p := req.URL.Path
	switch {
	case p == "/__pc__/ping":
		fmt.Fprint(w, "moanote-pc "+version)
	case p == "/__pc__/open": // 두 번째로 켠 프로그램
		if req.Method != http.MethodPost || a.token == "" || req.Header.Get("X-Token") != a.token {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var files []string
		if json.NewDecoder(io.LimitReader(req.Body, 1<<20)).Decode(&files) == nil && a.hasPage() {
			a.queue(files)
			fmt.Fprint(w, "ok")
			return
		}
		http.Error(w, "no page", http.StatusConflict)
	case strings.HasPrefix(p, "/__"):
		if req.Header.Get("X-Moa") != "1" && !(p == "/__pc__/events" && sameSite(req)) && !(req.Method == http.MethodGet && (strings.HasPrefix(p, "/__doc__/") || strings.HasPrefix(p, "/__collab__/")) && sameSite(req)) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		h.Set("Cache-Control", "no-store")
		a.bridge(w, req, p)
	case req.Method != http.MethodGet && req.Method != http.MethodHead:
		http.Error(w, "method", http.StatusMethodNotAllowed)
	case p == "/favicon.ico", p == "/__icon.png":
		h.Set("Content-Type", "image/png")
		w.Write(iconPNG)
	default:
		a.static(w, req, p)
	}
}

func sameSite(req *http.Request) bool {
	s := req.Header.Get("Sec-Fetch-Site")
	return s == "same-origin" || s == "" && req.Header.Get("Origin") == ""
}

func (a *app) static(w http.ResponseWriter, req *http.Request, p string) {
	if strings.HasSuffix(p, "/") {
		p += "index.html"
	}
	f := a.files[p]
	if f == nil {
		http.NotFound(w, req)
		return
	}
	tag := fmt.Sprintf(`"%s-%08x"`, version, f.CRC32)
	w.Header().Set("ETag", tag)
	w.Header().Set("Cache-Control", "no-cache")
	if req.Header.Get("If-None-Match") == tag {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	r, err := f.Open()
	if err != nil {
		http.Error(w, "read", http.StatusInternalServerError)
		return
	}
	defer r.Close()
	t := mimes[strings.ToLower(path.Ext(p))]
	if t == "" {
		t = "application/octet-stream"
	}
	w.Header().Set("Content-Type", t)
	if path.Ext(p) == ".html" {
		b, err := io.ReadAll(r)
		if err != nil {
			http.Error(w, "read", http.StatusInternalServerError)
			return
		}
		s := strings.Replace(string(b), "<head>", "<head><link rel=\"icon\" type=\"image/png\" href=\"/__icon.png\"><script>"+hostJS+"</script>", 1)
		io.WriteString(w, s)
		return
	}
	w.Header().Set("Content-Length", strconv.FormatUint(f.UncompressedSize64, 10))
	if req.Method != http.MethodHead {
		io.Copy(w, r)
	}
}

func (a *app) bridge(w http.ResponseWriter, req *http.Request, p string) {
	post := req.Method == http.MethodPost
	switch {
	case p == "/__pc__/events":
		a.events(w, req)
	case p == "/__doc__/current":
		a.mu.Lock()
		b := a.doc
		a.doc = nil
		a.mu.Unlock()
		w.Write(b)
	case strings.HasPrefix(p, "/__collab__/"):
		id := strings.TrimPrefix(p, "/__collab__/")
		a.mu.Lock()
		b := a.inbox[id]
		delete(a.inbox, id)
		a.mu.Unlock()
		w.Write(b)
	case p == "/__pc__/next" && post: // 앞 파일을 다 읽음 → 다음 파일
		go a.next()
	case p == "/__pc__/lan" && post:
		var q struct{ Addr, Room, Name string }
		if json.NewDecoder(io.LimitReader(req.Body, 1<<16)).Decode(&q) != nil {
			http.Error(w, "bad", http.StatusBadRequest)
			return
		}
		a.join(q.Addr, q.Room, q.Name)
	case p == "/__pc__/send" && post:
		b, err := io.ReadAll(http.MaxBytesReader(w, req.Body, 64<<20))
		if err != nil {
			http.Error(w, "too large", http.StatusRequestEntityTooLarge)
			return
		}
		a.mu.Lock()
		l := a.link
		a.mu.Unlock()
		if l != nil {
			l.send(req.URL.Query().Get("to"), b)
		}
	case p == "/__pc__/stop" && post:
		a.leave()
	default:
		http.NotFound(w, req)
	}
}

func (a *app) hasPage() bool { a.mu.Lock(); defer a.mu.Unlock(); return a.page != nil }

func (a *app) events(w http.ResponseWriter, req *http.Request) {
	fl, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "stream", http.StatusInternalServerError)
		return
	}
	ch := make(chan string, 8192)
	a.mu.Lock()
	a.page, a.seen, a.main = ch, true, req.URL.Query().Get("main") == "1"
	a.mu.Unlock()
	w.Header().Set("Content-Type", "text/event-stream")
	fmt.Fprint(w, ": hi\n\n")
	fl.Flush()
	go a.next() // 켤 때 받은 파일. 화면은 준비가 끝난 뒤에 처리함
	t := time.NewTicker(10 * time.Second)
	defer t.Stop()
	defer func() {
		a.mu.Lock()
		mine := a.page == ch
		if mine {
			a.page, a.left = nil, time.Now()
		}
		a.mu.Unlock()
		if mine {
			a.leave() // 화면이 닫히거나 다시 열리면 함께 쓰기도 끝
		}
	}()
	for {
		var err error
		select {
		case <-req.Context().Done():
			return
		case s := <-ch:
			_, err = fmt.Fprintf(w, "data: %s\n\n", s)
		case <-t.C:
			_, err = fmt.Fprint(w, ": .\n\n")
		}
		if err != nil {
			return
		}
		fl.Flush()
	}
}

// ---------- 함께 쓰기 ----------
func (a *app) join(addr, room, name string) {
	a.leave()
	var l *link
	cur := func() bool { a.mu.Lock(); defer a.mu.Unlock(); return a.link == l }
	l = newLink(addr, room, name, a.device(), func(t string, v any) {
		if cur() {
			a.push("collab", map[string]any{"type": t, "json": v})
		}
	}, func(from string, body []byte) {
		if !cur() {
			return
		}
		a.mu.Lock()
		a.seq++
		id := strconv.Itoa(a.seq)
		a.inbox[id] = body
		a.mu.Unlock()
		a.push("collab", map[string]any{"type": "msg", "json": map[string]string{"id": id, "from": from}})
	})
	a.mu.Lock()
	a.link = l
	a.mu.Unlock()
	l.start()
}
func (a *app) leave() {
	a.mu.Lock()
	l := a.link
	a.link, a.inbox = nil, map[string][]byte{}
	a.mu.Unlock()
	if l != nil {
		l.stop()
	}
}

// 이 PC 를 알아보는 번호: 끊겼다 다시 들어올 때 서버가 옛 자리를 비우는 데 씀
func (a *app) device() string {
	p := filepath.Join(a.dir, "device.txt")
	if b, err := os.ReadFile(p); err == nil && len(strings.TrimSpace(string(b))) == 32 {
		return strings.TrimSpace(string(b))
	}
	d := randomHex()
	_ = os.WriteFile(p, []byte(d), 0o600)
	return d
}

// ---------- 파일 열기 (프로그램 아이콘에 끌어다 놓거나 "연결 프로그램"으로) ----------
func (a *app) queue(files []string) {
	a.mu.Lock()
	idle := len(a.pending) == 0
	a.pending = append(a.pending, files...)
	a.mu.Unlock()
	if idle && len(files) > 0 {
		go a.next()
	}
}
func (a *app) next() {
	a.mu.Lock()
	if len(a.pending) == 0 || a.page == nil || !a.main {
		a.mu.Unlock()
		return
	}
	f := a.pending[0]
	a.pending = a.pending[1:]
	a.mu.Unlock()
	a.push("reading", filepath.Base(f))
	st, err := os.Stat(f)
	if err == nil && st.Size() > maxFile {
		err = errors.New("파일이 너무 커요")
	}
	var b []byte
	if err == nil {
		b, err = os.ReadFile(f)
	}
	if err != nil {
		a.push("failed", filepath.Base(f))
		a.next()
		return
	}
	a.mu.Lock()
	a.doc = b
	a.mu.Unlock()
	a.push("file", filepath.Base(f))
}

// ---------- 시작 ----------
func main() {
	var files []string
	for _, f := range os.Args[1:] {
		if p, err := filepath.Abs(f); err == nil {
			if st, err := os.Stat(p); err == nil && !st.IsDir() {
				files = append(files, p)
			}
		}
	}
	base, err := os.UserConfigDir() // Windows 는 로컬 폴더(LocalAppData) 를 씀: 노트가 커서 동기화되는 Roaming 에 두지 않음
	if d := os.Getenv("LOCALAPPDATA"); runtime.GOOS == "windows" && d != "" {
		base, err = d, nil
	}
	if d := os.Getenv("MOANOTE_DIR"); d != "" { // 시험용
		base, err = d, nil
	}
	if err != nil {
		alert("노트를 저장할 폴더를 찾지 못했어요: " + err.Error())
		os.Exit(1)
	}
	dir := filepath.Join(base, "MoaNote")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		alert("노트를 저장할 폴더를 만들지 못했어요: " + err.Error())
		os.Exit(1)
	}
	a, err := newApp(dir)
	if err != nil {
		alert("프로그램 파일이 깨졌어요. 다시 받아 주세요")
		os.Exit(1)
	}
	tokenFile := filepath.Join(dir, "token.txt")
	ln, err := net.Listen("tcp4", addr)
	if err != nil {
		if !running() {
			alert("다른 프로그램이 모아노트가 쓰는 자리(" + addr + ")를 쓰고 있어요. PC 를 다시 켠 뒤 열어 주세요")
			os.Exit(1)
		}
		if len(files) > 0 && handOver(tokenFile, files) {
			return
		}
		if _, err := openWindow(dir); err != nil {
			alert(err.Error())
		}
		return
	}
	a.token = randomHex()
	_ = os.WriteFile(tokenFile, []byte(a.token), 0o600)
	a.pending = files
	go func() {
		srv := &http.Server{Handler: a, ReadHeaderTimeout: 10 * time.Second}
		_ = srv.Serve(ln)
	}()
	done, err := openWindow(dir)
	if err != nil {
		alert(err.Error())
		os.Exit(1)
	}
	// 창이 닫히면 끝냄: 브라우저가 끝났고, 열려 있는 화면도 없을 때
	gone := false
	for range time.Tick(time.Second) {
		select {
		case <-done:
			gone = true
			done = nil
		default:
		}
		a.mu.Lock()
		page, seen, since := a.page != nil, a.seen, time.Since(a.left)
		a.mu.Unlock()
		if page {
			continue
		}
		if gone && seen && since > 3*time.Second || gone && !seen && since > 60*time.Second || seen && since > 60*time.Second {
			return
		}
	}
}

func running() bool {
	c := &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{}}
	res, err := c.Get(origin + "/__pc__/ping")
	if err != nil {
		return false
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(res.Body, 64))
	return strings.HasPrefix(string(b), "moanote-pc ")
}

func handOver(tokenFile string, files []string) bool {
	t, err := os.ReadFile(tokenFile)
	if err != nil {
		return false
	}
	b, _ := json.Marshal(files)
	req, _ := http.NewRequest("POST", origin+"/__pc__/open", bytes.NewReader(b))
	req.Header.Set("X-Token", string(t))
	res, err := (&http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{}}).Do(req)
	if err != nil {
		return false
	}
	res.Body.Close()
	return res.StatusCode == 200
}

// Edge·Chrome 을 주소창 없는 전용 창으로 띄움. 노트는 브라우저마다 따로 저장되므로 처음 쓴 것을 기억해 계속 씀
func openWindow(dir string) (chan struct{}, error) {
	exe := ""
	memo := filepath.Join(dir, "browser.txt")
	if b, err := os.ReadFile(memo); err == nil {
		if p := strings.TrimSpace(string(b)); isFile(p) {
			exe = p
		}
	}
	if exe == "" {
		for _, p := range browsers() {
			if isFile(p) {
				exe = p
				break
			}
		}
		if exe == "" {
			return nil, errors.New("Edge 나 Chrome 이 필요해요. Chrome 을 설치한 뒤 모아노트를 다시 열어 주세요")
		}
		_ = os.WriteFile(memo, []byte(exe), 0o600)
	}
	args := []string{"--app=" + origin + "/index.html", "--user-data-dir=" + filepath.Join(dir, "data"),
		"--no-first-run", "--no-default-browser-check", "--window-size=1280,860"}
	args = append(args, strings.Fields(os.Getenv("MOANOTE_BROWSER_ARGS"))...) // 시험용
	c := exec.Command(exe, args...)
	if err := c.Start(); err != nil {
		return nil, fmt.Errorf("창을 열지 못했어요: %w", err)
	}
	done := make(chan struct{})
	go func() { c.Wait(); close(done) }()
	return done, nil
}

func isFile(p string) bool {
	st, err := os.Stat(p)
	return p != "" && err == nil && !st.IsDir()
}
