// 모아노트 현장 함께 쓰기 서버.
// PC 한 대에서 실행해 두면, 휴대폰 최대 4대가 노트 하나를 함께 씀.
// - 같은 와이파이만(기본): 같은 공유기·핫스팟에 붙은 휴대폰만. 사설 IP 가 아닌 곳에서 온 요청은 거절
// - 외부에서도(켤 때 고름): 휴대폰 인터넷(LTE·5G)으로도. 접속 암호가 있어야 하고 모든 내용을 암호화 (secure.go, upnp.go)
// - 휴대폰끼리 주고받는 내용을 전달만 하고 저장하지 않음
// - 방 이름(방 코드)마다 따로. 먼저 들어온 사람(보통 노트를 연 사람)이 새로 들어온 사람에게 노트 전체를 보내 줌
// - 표준 라이브러리만 사용 (Server-Sent Events + POST)
package main

import (
	"bufio"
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
	"os/signal"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode"
)

const maxMembers = 4
const maxBody = 64 << 20

type member struct {
	id, name, dev string
	ch            chan []byte
	out           chan struct{} // 닫히면 자리를 비움 (같은 휴대폰이 다시 들어왔을 때)
	lastN         int64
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

// 지금 전체 몇 명이 어느 방에 있는지 (들어오고 나갈 때마다 창에 보여 줌)
func status() string {
	roomsMu.Lock()
	all := make(map[string]*room, len(rooms))
	ids := []string{}
	for k, r := range rooms {
		all[k] = r
		ids = append(ids, k)
	}
	roomsMu.Unlock()
	sort.Strings(ids)
	total, open, alone := 0, 0, 0
	lines := ""
	for _, k := range ids {
		r := all[k]
		names := []string{}
		r.mu.Lock()
		for _, x := range r.members {
			names = append(names, x.name)
		}
		r.mu.Unlock()
		if len(names) == 0 {
			continue
		}
		total += len(names)
		open++
		if len(names) == 1 {
			alone++
		}
		lines += fmt.Sprintf("       방 %s : %d명 - %s\n", k, len(names), strings.Join(names, ", "))
	}
	if total == 0 {
		return "   ▶ 지금 전체 0명"
	}
	s := fmt.Sprintf("   ▶ 지금 전체 %d명 (방 %d개)\n%s", total, open, lines)
	if alone > 1 {
		s += "       * 서로 다른 방에 혼자 있어요. 함께 쓰려면 방 번호가 같아야 해요\n"
	}
	return strings.TrimRight(s, "\n")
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

// GET /r/{room}/events?name=이름&dev=기기 → SSE. 첫 이벤트로 내 id 를 알려 줌
func events(w http.ResponseWriter, req *http.Request, rm string) {
	q := req.URL.Query()
	stream(w, req, rm, q.Get("name"), q.Get("dev"), func(b []byte) string { return string(b) })
}

func stream(w http.ResponseWriter, req *http.Request, rm, name, dev string, wrap func([]byte) string) {
	fl, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "no stream", 500)
		return
	}
	r := getRoom(rm)
	name = strings.Map(func(c rune) rune { // 이 창의 글자를 어지럽히는 제어 문자는 뺌
		if unicode.IsControl(c) {
			return -1
		}
		return c
	}, name)
	if len([]rune(name)) > 30 {
		name = string([]rune(name)[:30])
	}
	me := &member{id: newID(), name: name, dev: dev, ch: make(chan []byte, 4096), out: make(chan struct{})}
	r.mu.Lock()
	if dev != "" { // 끊겼다 다시 들어온 휴대폰: 서버가 아직 모르는 옛 자리를 비움
		for i, x := range r.members {
			if x.dev == dev {
				close(x.out)
				r.members = append(r.members[:i:i], r.members[i+1:]...)
				break
			}
		}
	}
	if len(r.members) >= maxMembers {
		r.mu.Unlock()
		http.Error(w, "room full", http.StatusConflict)
		return
	}
	r.members = append(r.members, me)
	r.broadcastMembers()
	count := len(r.members)
	r.mu.Unlock()
	log.Printf("[%s] 들어옴: %s (이 방 %d/%d명)\n%s", rm, name, count, maxMembers, status())
	defer func() {
		r.mu.Lock()
		for i, x := range r.members {
			if x == me {
				r.members = append(r.members[:i:i], r.members[i+1:]...)
				r.broadcastMembers()
				break
			}
		}
		left := len(r.members)
		r.mu.Unlock()
		log.Printf("[%s] 나감: %s (이 방 %d/%d명)\n%s", rm, name, left, maxMembers, status())
	}()

	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Accel-Buffering", "no")
	hello, _ := json.Marshal(map[string]any{"sys": "hello", "id": me.id})
	fmt.Fprintf(w, "data: %s\n\n", wrap(hello))
	fl.Flush()
	tick := time.NewTicker(15 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-req.Context().Done():
			return
		case <-me.out:
			return
		case b := <-me.ch:
			if _, err := fmt.Fprintf(w, "data: %s\n\n", wrap(b)); err != nil {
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
	relay(w, rm, from, to, body)
}

// 보내는 번호가 앞의 것보다 클 때만 받음 (같은 요청을 다시 트는 것을 막음)
func takeTurn(rm, id string, n int64) bool {
	r := getRoom(rm)
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, x := range r.members {
		if x.id == id && n > x.lastN {
			x.lastN = n
			return true
		}
	}
	return false
}

func relay(w http.ResponseWriter, rm, from, to string, body []byte) {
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

// 이 PC 가 인터넷에 나갈 때 쓰는 주소 (가상 네트워크 주소와 가려냄). 실제로 보내는 것은 없음
func mainAddr() string {
	c, err := net.Dial("udp4", "192.0.2.1:9")
	if err != nil {
		return ""
	}
	defer c.Close()
	return c.LocalAddr().(*net.UDPAddr).IP.String()
}

func handler(sec *secure) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path == "/" || req.URL.Path == "/ping" {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			fmt.Fprintln(w, "moanote-server ok")
			return
		}
		if sec != nil {
			// 외부에서도: 누구든 접속 암호가 있어야 함. 공유기에 따라 밖에서 온 것도 안에서 온 것처럼 보일 수 있어, 주소로 가리지 않음
			if strings.HasPrefix(req.URL.Path, "/x/") {
				sec.serve(w, req)
			} else {
				http.Error(w, "code required", http.StatusUnauthorized)
			}
			return
		}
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
		http.NotFound(w, req)
	})
}

// 휴대폰이 같은 네트워크 안에서만 붙게: 사설 IP(공유기 안) 가 아닌 곳에서 온 요청은 거절
func localOnly(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		host, _, _ := net.SplitHostPort(req.RemoteAddr)
		ip := net.ParseIP(host)
		if ip == nil || !(ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast()) {
			http.Error(w, "local network only", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, req)
	})
}

func main() {
	port := flag.Int("port", 8765, "포트 번호")
	outside := flag.Bool("external", false, "묻지 않고 외부(휴대폰 인터넷)에서도 접속하게 켬")
	inside := flag.Bool("local", false, "묻지 않고 같은 와이파이에서만 접속하게 켬")
	fresh := flag.Bool("newcode", false, "외부 접속 암호를 새로 만듦")
	flag.Parse()
	ln, err := net.Listen("tcp", fmt.Sprintf(":%d", *port))
	if err != nil {
		fmt.Fprintf(os.Stderr, "포트 %d 를 열 수 없어요: %v\n(이미 켜져 있거나 다른 프로그램이 쓰는 중이면 -port 8766 처럼 바꿔 실행)\n", *port, err)
		time.Sleep(8 * time.Second) // 두 번 눌러 켠 창이 바로 닫히면 읽을 수 없음
		os.Exit(1)
	}
	fmt.Println("==============================================")
	fmt.Println(" 모아노트 함께 쓰기 서버")
	fmt.Println("==============================================")
	ext := *outside
	if !*outside && !*inside {
		fmt.Println(" 어디에서 접속하나요?")
		fmt.Println("   1  같은 와이파이에서만 (그냥 엔터)")
		fmt.Println("   2  외부에서도 - 휴대폰 인터넷(LTE·5G)으로")
		fmt.Println("   3  2번과 같고, 접속 암호를 새로 만듦 (전에 알려 준 암호는 못 쓰게)")
		fmt.Print(" 번호를 누르고 엔터: ")
		line, _ := bufio.NewReader(os.Stdin).ReadString('\n')
		switch strings.TrimSpace(line) {
		case "2":
			ext = true
		case "3":
			ext, *fresh = true, true
		}
		fmt.Println()
	}
	mine := mainAddr()
	var sec *secure
	var h http.Handler
	if ext {
		code := loadCode(*fresh)
		sec = newSecure(code)
		h = handler(sec)
		defer goOutside(*port, mine, code)()
	} else {
		h = localOnly(handler(nil))
		fmt.Println(" 켜졌어요 (같은 와이파이에서만)")
		fmt.Println(" 모아노트 → 노트 ⋮ → 현장에서 함께 쓰기 → PC 서버 에 아래 주소를 넣으세요:")
		for _, a := range lanAddrs() {
			if a == mine {
				fmt.Printf("     %s:%d   ← 먼저 이 주소로\n", a, *port)
			}
		}
		for _, a := range lanAddrs() {
			if a != mine {
				fmt.Printf("     %s:%d   (안 되면 이 주소로)\n", a, *port)
			}
		}
	}
	fmt.Println()
	fmt.Println(" * Windows 방화벽이 물어보면 액세스를 허용해 주세요")
	fmt.Println(" * 이 창을 닫으면 서버가 꺼져요. 노트 내용은 이 PC 에 저장되지 않아요")
	fmt.Println(" * 방 하나에 최대 4명")
	fmt.Println("----------------------------------------------")
	srv := &http.Server{Handler: h, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16 << 10}
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM) // Windows 에서 창을 닫을 때도 SIGTERM 으로 옴
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ln) }()
	select {
	case <-stop:
	case err := <-done:
		log.Print(err)
	}
}

// 외부 접속 준비: 공유기에 포트를 열어 달라고 하고, 휴대폰에 넣을 주소를 보여 줌. 돌려준 함수는 끝날 때 포트를 닫음
func goOutside(port int, mine, code string) func() {
	fmt.Println(" 공유기에 외부 접속을 부탁하는 중… (몇 초 걸려요)")
	g, err := findGateway(mine)
	var timed bool
	var ip net.IP
	out := port // 바깥에서 들어오는 포트. 공유기에서 이미 쓰이고 있으면 port 와 다를 수 있음
	if err == nil {
		ip = g.externalIP()
		out, timed, err = g.open(port)
	}
	fmt.Println()
	stop := func() {}
	if err == nil {
		quit := make(chan struct{})
		if timed {
			go func() {
				t := time.NewTicker(lease / 2 * time.Second)
				defer t.Stop()
				for {
					select {
					case <-quit:
						return
					case <-t.C:
						if _, e := g.add(out, port); e != nil {
							log.Printf("공유기 외부 접속을 이어 가지 못했어요: %v", e)
						}
					}
				}
			}()
		}
		stop = func() { close(quit); g.close(out) }
	}
	switch {
	case err == nil && ip != nil && public(ip):
		fmt.Println(" 켜졌어요 (외부에서도). 휴대폰의 PC 서버 주소 칸에 아래 한 줄을 그대로 넣으세요:")
		fmt.Println()
		fmt.Printf("     %s:%d#%s\n", ip, out, code)
		fmt.Println()
		fmt.Printf(" 되는지 보기: 와이파이를 끈 휴대폰의 인터넷 창에  http://%s:%d/ping\n", ip, out)
		fmt.Println("   'moanote-server ok' 가 나오면 돼요")
		if out != port {
			fmt.Printf(" * 공유기의 %d 번은 이미 쓰이고 있어 %d 번으로 열었어요. 전과 주소가 달라졌으니 새로 알려 주세요\n", port, out)
		}
	case err == nil:
		fmt.Printf(" [외부 접속 안 됨] 공유기는 열렸지만 바깥 주소가 인터넷에서 바로 닿지 않아요 (%v)\n", ip)
		fmt.Println("   공유기가 두 개 겹쳐 있거나, 통신사가 주소를 여럿이 나눠 쓰게 한 경우예요.")
		fmt.Println("   통신사 모뎀을 '브리지'로 바꾸거나 통신사에 공인 IP 를 물어보세요.")
	default:
		fmt.Printf(" [손으로 할 일이 있어요] 공유기를 자동으로 열지 못했어요: %v\n", err)
		if g == nil {
			fmt.Println("   공유기 관리 화면에서 UPnP 를 켜고 이 프로그램을 다시 켜거나,")
		}
		fmt.Printf("   공유기의 포트포워딩에 이렇게 넣으세요:  외부 포트 %d (TCP) → %s 포트 %d\n", port, mine, port)
		if public(ip) {
			fmt.Println("   그다음 휴대폰의 PC 서버 주소 칸에:")
			fmt.Println()
			fmt.Printf("     %s:%d#%s\n", ip, port, code)
		} else {
			fmt.Println("   그다음 휴대폰의 PC 서버 주소 칸에 (공인 IP 는 이 PC 에서 '내 IP' 를 검색하면 나와요):")
			fmt.Println()
			fmt.Printf("     공인IP:%d#%s\n", port, code)
		}
	}
	fmt.Println()
	fmt.Println(" 이 PC 와 같은 와이파이에 있는 휴대폰은 이 주소로 (같은 방에서 함께 쓸 수 있어요):")
	fmt.Printf("     %s:%d#%s\n", mine, port, code)
	fmt.Println()
	fmt.Println(" * # 뒤는 접속 암호예요. 함께 쓸 사람에게만 알려 주세요. 오가는 내용은 이 암호로 암호화돼요")
	return stop
}
