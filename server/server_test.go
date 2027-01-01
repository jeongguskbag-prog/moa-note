package main

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// 흉내 낸 공유기. noLease 면 시간 제한을 모르는 공유기(725)
// taken: 이미 쓰이는 바깥 포트 → "주소 이름"
func fakeRouter(t *testing.T, ext string, noLease bool, taken map[string]string) *[]string {
	calls := &[]string{}
	mux := http.NewServeMux()
	mux.HandleFunc("/d.xml", func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprint(w, `<?xml version="1.0"?><root xmlns="urn:schemas-upnp-org:device-1-0"><device><serviceList><service><serviceType>urn:x:service:Layer3Forwarding:1</serviceType><controlURL>/no</controlURL></service></serviceList><deviceList><device><deviceList><device><serviceList><service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType><controlURL>/ctl</controlURL></service></serviceList></device></deviceList></device></deviceList></device></root>`)
	})
	mux.HandleFunc("/ctl", func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		s := string(b)
		act := strings.Trim(r.Header.Get("SOAPAction"), `"`)
		act = act[strings.Index(act, "#")+1:]
		*calls = append(*calls, act+" "+between(s, "<NewInternalClient>", "<")+" "+between(s, "<NewLeaseDuration>", "<"))
		out := between(s, "<NewExternalPort>", "<")
		switch {
		case act == "AddPortMapping" && taken[out] != "":
			w.WriteHeader(500)
			fmt.Fprint(w, "<errorCode>718</errorCode>")
			return
		case act == "GetSpecificPortMappingEntry":
			c, d, _ := strings.Cut(taken[out], " ")
			fmt.Fprintf(w, "<NewInternalClient>%s</NewInternalClient><NewPortMappingDescription>%s</NewPortMappingDescription>", c, d)
			return
		case act == "DeletePortMapping":
			delete(taken, out)
		}
		if act == "AddPortMapping" && noLease && !strings.Contains(s, "<NewLeaseDuration>0<") {
			w.WriteHeader(500)
			fmt.Fprint(w, "<errorCode>725</errorCode>")
			return
		}
		fmt.Fprintf(w, "<NewExternalIPAddress>%s</NewExternalIPAddress>", ext)
	})
	web := httptest.NewServer(mux)
	t.Cleanup(web.Close)
	u, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { u.Close() })
	old := ssdp
	ssdp = u.LocalAddr().String()
	t.Cleanup(func() { ssdp = old })
	go func() {
		buf := make([]byte, 2048)
		for {
			_, from, err := u.ReadFrom(buf)
			if err != nil {
				return
			}
			// 남의 주소를 가리키는 거짓 답은 무시해야 함
			u.WriteTo([]byte("HTTP/1.1 200 OK\r\nLOCATION: http://192.0.2.9:1/d.xml\r\n\r\n"), from)
			u.WriteTo([]byte("HTTP/1.1 200 OK\r\nLOCATION: "+web.URL+"/d.xml\r\n\r\n"), from)
		}
	}()
	return calls
}

func TestUPnP(t *testing.T) {
	for _, noLease := range []bool{false, true} {
		calls := fakeRouter(t, "203.0.113.7", noLease, nil)
		g, err := findGateway("127.0.0.1")
		if err != nil {
			t.Fatal(err)
		}
		out, timed, err := g.open(8765)
		if err != nil || timed == noLease || out != 8765 {
			t.Fatal(timed, err)
		}
		if ip := g.externalIP(); ip.String() != "203.0.113.7" {
			t.Fatal(ip)
		}
		g.close(8765)
		got := strings.Join(*calls, "|")
		want := "AddPortMapping 127.0.0.1 3600|GetExternalIPAddress  |DeletePortMapping  "
		if noLease {
			want = "AddPortMapping 127.0.0.1 3600|AddPortMapping 127.0.0.1 0|GetExternalIPAddress  |DeletePortMapping  "
		}
		if got != want {
			t.Fatal(got)
		}
	}
}

// 공유기의 그 포트가 이미 쓰이고 있을 때 (718)
func TestUPnPTaken(t *testing.T) {
	for _, c := range []struct {
		name  string
		taken map[string]string
		out   int
		left  int // 지우지 않고 남아 있어야 할 것
	}{
		{"다른 기기가 씀", map[string]string{"8765": "192.168.0.9 game"}, 8766, 1},
		{"다른 PC 의 모아노트 서버", map[string]string{"8765": "192.168.0.9 moanote-server", "8766": "192.168.0.9 x"}, 8767, 2},
		{"이 PC 의 다른 프로그램", map[string]string{"8765": "127.0.0.1 other"}, 8766, 1},
		{"지난번에 못 닫은 내 것", map[string]string{"8765": "127.0.0.1 moanote-server"}, 8765, 0},
	} {
		fakeRouter(t, "203.0.113.7", false, c.taken)
		g, err := findGateway("127.0.0.1")
		if err != nil {
			t.Fatal(err)
		}
		out, timed, err := g.open(8765)
		if err != nil || !timed || out != c.out || len(c.taken) != c.left {
			t.Fatal(c.name, out, timed, err, c.taken)
		}
	}
	all := map[string]string{}
	for i := 8765; i < 8775; i++ {
		all[fmt.Sprint(i)] = "192.168.0.9 x"
	}
	fakeRouter(t, "203.0.113.7", false, all)
	g, _ := findGateway("127.0.0.1")
	if _, _, err := g.open(8765); err != errTaken || len(all) != 10 {
		t.Fatal(err, len(all))
	}
}

func TestStatus(t *testing.T) {
	roomsMu.Lock()
	old := rooms
	rooms = map[string]*room{
		"214018": {members: []*member{{name: "가"}}},
		"800547": {members: []*member{{name: "나"}}},
		"111111": {},
	}
	roomsMu.Unlock()
	defer func() { roomsMu.Lock(); rooms = old; roomsMu.Unlock() }()
	s := status()
	for _, want := range []string{"전체 2명 (방 2개)", "방 214018 : 1명 - 가", "방 800547 : 1명 - 나", "서로 다른 방"} {
		if !strings.Contains(s, want) {
			t.Fatal(want, s)
		}
	}
	rooms["214018"].members = append(rooms["214018"].members, &member{name: "나"})
	rooms["800547"].members = nil
	if s = status(); !strings.Contains(s, "전체 2명 (방 1개)") || !strings.Contains(s, "2명 - 가, 나") || strings.Contains(s, "서로 다른") || strings.Contains(s, "111111") {
		t.Fatal(s)
	}
}

func TestPublic(t *testing.T) {
	for s, want := range map[string]bool{"8.8.8.8": true, "192.168.0.1": false, "10.1.1.1": false, "100.72.3.4": false, "172.20.0.1": false, "0.0.0.0": false} {
		if public(net.ParseIP(s)) != want {
			t.Error(s)
		}
	}
	if public(nil) {
		t.Error("nil")
	}
}

func TestLocalOnly(t *testing.T) {
	h := localOnly(handler(nil))
	for ip, want := range map[string]int{"8.8.8.8:1": 403, "192.168.0.7:1": 200} {
		r := httptest.NewRequest("GET", "/ping", nil)
		r.RemoteAddr = ip
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Error(ip, w.Code)
		}
	}
}

func TestCode(t *testing.T) {
	c := newCode()
	if len(normCode(c)) != 16 || normCode(strings.ToLower(c)) != normCode(c) || normCode("o-i l") != "011" {
		t.Error(c)
	}
}
