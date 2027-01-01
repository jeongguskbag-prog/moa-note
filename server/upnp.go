// 공유기에 "이 포트로 온 것은 이 PC 로 보내 줘" 를 부탁함 (UPnP IGD). 공유기 설정 화면에 들어가지 않아도 되게.
// 공유기가 UPnP 를 꺼 두었으면 실패하고, 그때는 손으로 포트포워딩하는 방법을 화면에 알려 줌
package main

import (
	"bufio"
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type gateway struct{ control, service, local string }

var upnpHTTP = &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{Proxy: nil}}

type igdService struct {
	Type    string `xml:"serviceType"`
	Control string `xml:"controlURL"`
}
type igdDevice struct {
	Services []igdService `xml:"serviceList>service"`
	Devices  []igdDevice  `xml:"deviceList>device"`
}

func (d igdDevice) find() (igdService, bool) {
	for _, s := range d.Services {
		if strings.Contains(s.Type, ":WANIPConnection:") || strings.Contains(s.Type, ":WANPPPConnection:") {
			return s, true
		}
	}
	for _, x := range d.Devices {
		if s, ok := x.find(); ok {
			return s, true
		}
	}
	return igdService{}, false
}

// ssdp 는 시험할 때 바꿔 끼움
var ssdp = "239.255.255.250:1900"

func findGateway(local string) (*gateway, error) {
	c, err := net.ListenPacket("udp4", net.JoinHostPort(local, "0"))
	if err != nil {
		return nil, err
	}
	defer c.Close()
	to, err := net.ResolveUDPAddr("udp4", ssdp)
	if err != nil {
		return nil, err
	}
	for i := 0; i < 2; i++ {
		for _, st := range []string{"urn:schemas-upnp-org:device:InternetGatewayDevice:1", "urn:schemas-upnp-org:device:InternetGatewayDevice:2"} {
			_, _ = c.WriteTo([]byte("M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\nST: "+st+"\r\n\r\n"), to)
		}
	}
	_ = c.SetReadDeadline(time.Now().Add(4 * time.Second))
	buf := make([]byte, 4096)
	tried := map[string]bool{}
	for {
		n, from, err := c.ReadFrom(buf)
		if err != nil {
			return nil, errors.New("공유기가 자동 설정(UPnP)에 답하지 않아요")
		}
		res, err := http.ReadResponse(bufio.NewReader(bytes.NewReader(buf[:n])), nil)
		if err != nil {
			continue
		}
		loc := res.Header.Get("Location")
		u, err := url.Parse(loc)
		// 답한 기기 자신의 주소만 믿음
		if err != nil || u.Scheme != "http" || tried[loc] || u.Hostname() != from.(*net.UDPAddr).IP.String() {
			continue
		}
		tried[loc] = true
		if g, err := readGateway(u, local); err == nil {
			return g, nil
		}
	}
}

func readGateway(u *url.URL, local string) (*gateway, error) {
	r, err := upnpHTTP.Get(u.String())
	if err != nil {
		return nil, err
	}
	defer r.Body.Close()
	var root struct {
		Device igdDevice `xml:"device"`
	}
	if err := xml.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&root); err != nil {
		return nil, err
	}
	s, ok := root.Device.find()
	if !ok {
		return nil, errors.New("no wan service")
	}
	c, err := u.Parse(strings.TrimSpace(s.Control))
	if err != nil || c.Host != u.Host {
		return nil, errors.New("bad control url")
	}
	return &gateway{c.String(), strings.TrimSpace(s.Type), local}, nil
}

func (g *gateway) call(action, args string) (string, error) {
	body := `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:` +
		action + ` xmlns:u="` + g.service + `">` + args + `</u:` + action + `></s:Body></s:Envelope>`
	req, err := http.NewRequest("POST", g.control, strings.NewReader(body))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", `text/xml; charset="utf-8"`)
	req.Header.Set("SOAPAction", `"`+g.service+`#`+action+`"`)
	r, err := upnpHTTP.Do(req)
	if err != nil {
		return "", err
	}
	defer r.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(r.Body, 1<<16))
	if r.StatusCode != 200 {
		return string(b), fmt.Errorf("공유기가 거절했어요 (%d %s)", r.StatusCode, between(string(b), "errorCode>", "<"))
	}
	return string(b), nil
}

func between(s, a, b string) string {
	i := strings.Index(s, a)
	if i < 0 {
		return ""
	}
	s = s[i+len(a):]
	if j := strings.Index(s, b); j >= 0 {
		return strings.TrimSpace(s[:j])
	}
	return ""
}

func (g *gateway) externalIP() net.IP {
	b, err := g.call("GetExternalIPAddress", "")
	if err != nil {
		return nil
	}
	return net.ParseIP(between(b, "NewExternalIPAddress>", "<"))
}

const lease = 3600 // 초. 서버가 갑자기 꺼져도 한 시간 뒤에는 공유기가 스스로 닫음

const mapName = "moanote-server"

var errTaken = errors.New("공유기의 그 포트를 이미 다른 곳에서 쓰고 있어요")

// add 는 바깥 포트 out 을 이 PC 의 port 로 잇고, 공유기가 스스로 닫는 시간을 받아 주었는지(timed) 알려 줌
func (g *gateway) add(out, port int) (timed bool, err error) {
	args := func(sec int) string {
		return fmt.Sprintf("<NewRemoteHost></NewRemoteHost><NewExternalPort>%d</NewExternalPort><NewProtocol>TCP</NewProtocol><NewInternalPort>%d</NewInternalPort><NewInternalClient>%s</NewInternalClient><NewEnabled>1</NewEnabled><NewPortMappingDescription>%s</NewPortMappingDescription><NewLeaseDuration>%d</NewLeaseDuration>", out, port, g.local, mapName, sec)
	}
	b, err := g.call("AddPortMapping", args(lease))
	timed = err == nil
	if err != nil && between(b, "errorCode>", "<") == "725" { // 시간 제한을 모르는 공유기
		b, err = g.call("AddPortMapping", args(0))
	}
	if err != nil && between(b, "errorCode>", "<") == "718" {
		err = errTaken
	}
	return timed, err
}

// open 은 port 와 같은 바깥 포트를 열고, 이미 쓰이고 있으면 다음 번호를 차례로 써 봄. 열린 바깥 포트를 돌려줌.
// 남의 것은 지우지 않음. 이 PC 의 이 프로그램이 지난번에 열고 못 닫은 것만 지우고 다시 엶
func (g *gateway) open(port int) (out int, timed bool, err error) {
	for out = port; out < port+10 && out <= 65535; out++ {
		if timed, err = g.add(out, port); err == errTaken && g.leftover(out) {
			g.close(out)
			timed, err = g.add(out, port)
		}
		if err != errTaken {
			return out, timed, err
		}
	}
	return 0, false, err
}

// 그 바깥 포트가 이 PC 에서 이 프로그램이 열어 둔 것인지
func (g *gateway) leftover(out int) bool {
	b, err := g.call("GetSpecificPortMappingEntry", fmt.Sprintf("<NewRemoteHost></NewRemoteHost><NewExternalPort>%d</NewExternalPort><NewProtocol>TCP</NewProtocol>", out))
	return err == nil && between(b, "NewInternalClient>", "<") == g.local && between(b, "NewPortMappingDescription>", "<") == mapName
}

func (g *gateway) close(port int) {
	_, _ = g.call("DeletePortMapping", fmt.Sprintf("<NewRemoteHost></NewRemoteHost><NewExternalPort>%d</NewExternalPort><NewProtocol>TCP</NewProtocol>", port))
}

// 인터넷에서 바로 닿는 주소인지 (공유기 두 겹·통신사 공유 주소면 아님)
func public(ip net.IP) bool {
	v := ip.To4()
	return v != nil && ip.IsGlobalUnicast() && !ip.IsPrivate() && !(v[0] == 100 && v[1]&0xc0 == 64)
}
