// 모아노트 현장 함께 쓰기 서버.
// PC 한 대에서 실행해 두면, 같은 와이파이(공유기·핫스팟)에 붙은 휴대폰 최대 4대가 노트 하나를 함께 씀.
// - 외부 인터넷으로는 아무것도 보내지 않음: 휴대폰끼리 주고받는 내용을 같은 네트워크 안에서 전달만 하고 저장하지 않음
// - 방 이름(방 코드)마다 따로. 먼저 들어온 사람(보통 노트를 연 사람)이 새로 들어온 사람에게 노트 전체를 보내 줌
// - 표준 라이브러리만 사용 (Server-Sent Events + POST)
package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

const maxMembers = 4
const maxBody = 64 << 20

type member struct {
	id, name string
	ch       chan []byte
	joined   time.Time
}

type room struct {
	mu      sync.Mutex
	members []*member
}

var (
	roomsMu sync.Mutex
	rooms   = map[string]*room{}
)

func getRoom(name string) *room {
	roomsMu.Lock()
	defer roomsMu.Unlock()
	r := rooms[name]
	if r == nil {
		r = &room{}
		rooms[name] = r
	}
	return r
}

func (r *room) broadcastMembers() {
	type m struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}
	list := []m{}
	hub := ""
	for i, x := range r.members {
		if i == 0 {
			hub = x.id
		}
		list = append(list, m{x.id, x.name})
	}
	b, _ := json.Marshal(map[string]any{"sys": "members", "hub": hub, "list": list})
	for _, x := range r.members {
		select {
		case x.ch <- b:
		default:
		}
	}
}

func validRoom(s string) bool {
	if len(s) < 1 || len(s) > 40 {
		return false
	}
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

func newID() string { b := make([]byte, 6); rand.Read(b); return hex.EncodeToString(b) }

// GET /r/{room}/events?name=이름 → SSE. 첫 이벤트로 내 id 를 알려 줌
func events(w http.ResponseWriter, req *http.Request, rm string) {
	fl, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "no stream", 500)
		return
	}
	r := getRoom(rm)
	name := req.URL.Query().Get("name")
	if len([]rune(name)) > 30 {
		name = string([]rune(name)[:30])
	}
	me := &member{id: newID(), name: name, ch: make(chan []byte, 4096), joined: time.Now()}
	r.mu.Lock()
	if len(r.members) >= maxMembers {
		r.mu.Unlock()
		http.Error(w, "room full", http.StatusConflict)
		return
	}
	r.members = append(r.members, me)
	r.broadcastMembers()
	r.mu.Unlock()
	log.Printf("[%s] 들어옴: %s (%d명)", rm, name, len(r.members))
	defer func() {
		r.mu.Lock()
		for i, x := range r.members {
			if x == me {
				r.members = append(r.members[:i], r.members[i+1:]...)
				break
			}
		}
		r.broadcastMembers()
		left := len(r.members)
		r.mu.Unlock()
		log.Printf("[%s] 나감: %s (%d명)", rm, name, left)
	}()

	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Accel-Buffering", "no")
	hello, _ := json.Marshal(map[string]any{"sys": "hello", "id": me.id})
	fmt.Fprintf(w, "data: %s\n\n", hello)
	fl.Flush()
	tick := time.NewTicker(15 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-req.Context().Done():
			return
		case b := <-me.ch:
			if _, err := fmt.Fprintf(w, "data: %s\n\n", b); err != nil {
				return
			}
			fl.Flush()
		case <-tick.C:
			if _, err := io.WriteString(w, ": ping\n\n"); err != nil {
				return
			}
			fl.Flush()
		}
	}
}

// POST /r/{room}/send?id=보낸사람&to=받는사람(비우면 나 빼고 모두) — 본문(JSON 글자)을 그대로 전달
func send(w http.ResponseWriter, req *http.Request, rm string) {
	q := req.URL.Query()
	from, to := q.Get("id"), q.Get("to")
	body, err := io.ReadAll(io.LimitReader(req.Body, maxBody+1))
	if err != nil || len(body) > maxBody {
		http.Error(w, "too large", http.StatusRequestEntityTooLarge)
		return
	}
	r := getRoom(rm)
	r.mu.Lock()
	defer r.mu.Unlock()
	known := false
	for _, x := range r.members {
		if x.id == from {
			known = true
		}
	}
	if !known {
		http.Error(w, "not in room", http.StatusForbidden)
		return
	}
	env, _ := json.Marshal(map[string]any{"from": from, "msg": string(body)})
	for _, x := range r.members {
		if x.id == from || (to != "" && x.id != to) {
			continue
		}
		select {
		case x.ch <- env:
		default:
			log.Printf("[%s] %s 의 받을 칸이 가득 차서 하나를 버림", rm, x.name)
		}
	}
	w.WriteHeader(204)
}

func lanAddrs() []string {
	out := []string{}
	ifs, _ := net.Interfaces()
	for _, it := range ifs {
		if it.Flags&net.FlagUp == 0 || it.Flags&net.FlagLoopback != 0 {
			continue
		}
		as, _ := it.Addrs()
		for _, a := range as {
			if ip, ok := a.(*net.IPNet); ok && ip.IP.To4() != nil && ip.IP.IsPrivate() {
				out = append(out, ip.IP.String())
			}
		}
	}
	return out
}

func main() {
	port := flag.Int("port", 8765, "포트 번호")
	flag.Parse()
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, req *http.Request) {
		parts := strings.Split(strings.Trim(req.URL.Path, "/"), "/")
		if len(parts) == 3 && parts[0] == "r" && validRoom(parts[1]) {
			switch {
			case parts[2] == "events" && req.Method == http.MethodGet:
				events(w, req, parts[1])
				return
			case parts[2] == "send" && req.Method == http.MethodPost:
				send(w, req, parts[1])
				return
			}
		}
		if req.URL.Path == "/" || req.URL.Path == "/ping" {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			fmt.Fprintln(w, "moanote-server ok")
			return
		}
		http.NotFound(w, req)
	})
	// 휴대폰이 같은 네트워크 안에서만 붙게: 사설 IP(공유기 안) 가 아닌 곳에서 온 요청은 거절
	guard := http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		host, _, _ := net.SplitHostPort(req.RemoteAddr)
		ip := net.ParseIP(host)
		if ip == nil || !(ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast()) {
			http.Error(w, "local network only", http.StatusForbidden)
			return
		}
		mux.ServeHTTP(w, req)
	})
	addr := fmt.Sprintf(":%d", *port)
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		fmt.Fprintf(os.Stderr, "포트 %d 를 열 수 없어요: %v\n(이미 켜져 있거나 다른 프로그램이 쓰는 중이면 -port 8766 처럼 바꿔 실행)\n", *port, err)
		os.Exit(1)
	}
	fmt.Println("==============================================")
	fmt.Println(" 모아노트 현장 함께 쓰기 서버가 켜졌어요")
	fmt.Println("==============================================")
	fmt.Println(" 휴대폰을 이 PC 와 같은 와이파이에 연결한 뒤,")
	fmt.Println(" 모아노트 → 노트 ⋮ → 👥 현장에서 함께 쓰기 → PC 서버 에 아래 주소를 넣으세요:")
	for _, a := range lanAddrs() {
		fmt.Printf("     %s:%d\n", a, *port)
	}
	fmt.Println()
	fmt.Println(" * 처음 실행할 때 Windows 방화벽이 물어보면 '개인 네트워크 허용' 을 눌러 주세요")
	fmt.Println(" * 이 창을 닫으면 서버가 꺼져요. 노트 내용은 이 PC 에 저장되지 않아요")
	fmt.Println(" * 방 하나에 최대 4명")
	fmt.Println("----------------------------------------------")
	srv := &http.Server{Handler: guard, ReadHeaderTimeout: 10 * time.Second}
	log.Fatal(srv.Serve(ln))
}
