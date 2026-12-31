// 외부(인터넷)에서 들어오는 연결: 접속 암호를 아는 앱만, 모든 내용을 암호화해서 받음.
// 접속 암호(무작위 80비트)에서 만든 열쇠로 AES-256-GCM. 앱의 LanLink.kt 와 짝
//
//	GET  /x/hello            → 이번에 켜진 서버의 번호(boot). 녹음해 둔 요청을 나중에 다시 트는 것을 막음
//	GET  /x/events  X-M: 봉투 → SSE. 줄마다 봉투 하나 (순서 번호까지 묶어 바꿔치기·되풀이를 막음)
//	POST /x/send    X-M: 봉투 → 본문도 봉투. 머리의 봉투가 맞을 때만 본문을 읽음
package main

import (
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
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

const codeAlphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ" // 헷갈리는 I L O U 없음

func newCode() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	s := ""
	for i, x := range b {
		if i > 0 && i%4 == 0 {
			s += "-"
		}
		s += string(codeAlphabet[x&31])
	}
	return s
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

func codePath() (string, error) {
	d, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(d, "moanote-server", "code.txt"), nil
}

// 접속 암호는 PC 에 적어 두고 다음에도 같은 것을 씀 (휴대폰에 다시 넣지 않아도 되게)
func loadCode(fresh bool) string {
	p, err := codePath()
	if err == nil && !fresh {
		if b, e := os.ReadFile(p); e == nil && len(normCode(string(b))) == 16 {
			return strings.TrimSpace(string(b))
		}
	}
	c := newCode()
	if err == nil {
		if e := os.MkdirAll(filepath.Dir(p), 0o700); e == nil {
			_ = os.WriteFile(p, []byte(c+"\n"), 0o600)
		}
	}
	return c
}

type secure struct {
	c2s, s2c cipher.AEAD
	boot     string
	mu       sync.Mutex
	seen     map[string]bool
}

func gcm(master []byte, label string) cipher.AEAD {
	h := hmac.New(sha256.New, master)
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

func newSecure(code string) *secure {
	k := sha256.Sum256([]byte("moanote-relay-1\n" + normCode(code)))
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return &secure{c2s: gcm(k[:], "c2s"), s2c: gcm(k[:], "s2c"), boot: hex.EncodeToString(b), seen: map[string]bool{}}
}

func seal(a cipher.AEAD, aad string, pt []byte) []byte {
	n := make([]byte, a.NonceSize(), a.NonceSize()+len(pt)+a.Overhead())
	if _, err := rand.Read(n); err != nil {
		panic(err)
	}
	return a.Seal(n, n, pt, []byte(aad))
}

func unseal(a cipher.AEAD, aad string, b []byte) ([]byte, error) {
	if len(b) < a.NonceSize()+a.Overhead() {
		return nil, errors.New("short")
	}
	return a.Open(nil, b[:a.NonceSize()], b[a.NonceSize():], []byte(aad))
}

type head struct {
	Boot string `json:"boot"`
	Room string `json:"room"`
	Name string `json:"name"`
	Dev  string `json:"dev"`
	C    string `json:"c"`
	ID   string `json:"id"`
	To   string `json:"to"`
	N    int64  `json:"n"`
	Len  int64  `json:"len"`
}

func (s *secure) head(req *http.Request, what string) (*head, bool) {
	raw, err := base64.RawURLEncoding.DecodeString(req.Header.Get("X-M"))
	if err != nil {
		return nil, false
	}
	pt, err := unseal(s.c2s, what, raw)
	if err != nil {
		return nil, false
	}
	h := &head{}
	if json.Unmarshal(pt, h) != nil || h.Boot != s.boot || !validRoom(h.Room) || len(h.C) < 16 || len(h.C) > 64 {
		return nil, false
	}
	return h, true
}

func (s *secure) serve(w http.ResponseWriter, req *http.Request) {
	switch {
	case req.URL.Path == "/x/hello" && req.Method == http.MethodGet:
		w.Header().Set("Cache-Control", "no-store")
		fmt.Fprint(w, s.boot)
	case req.URL.Path == "/x/events" && req.Method == http.MethodGet:
		h, ok := s.head(req, "events")
		if !ok {
			http.Error(w, "bad code", http.StatusUnauthorized)
			return
		}
		s.mu.Lock()
		dup := s.seen[h.C]
		s.seen[h.C] = true
		s.mu.Unlock()
		if dup {
			http.Error(w, "bad code", http.StatusUnauthorized)
			return
		}
		n := 0
		stream(w, req, h.Room, h.Name, h.Dev, func(b []byte) string {
			n++
			return base64.RawURLEncoding.EncodeToString(seal(s.s2c, fmt.Sprintf("%s|%d", h.C, n), b))
		})
	case req.URL.Path == "/x/send" && req.Method == http.MethodPost:
		h, ok := s.head(req, "send")
		if !ok {
			http.Error(w, "bad code", http.StatusUnauthorized)
			return
		}
		if h.Len < 0 || h.Len > maxBody {
			http.Error(w, "too large", http.StatusRequestEntityTooLarge)
			return
		}
		if !takeTurn(h.Room, h.ID, h.N) { // 방에 있는 사람이 처음 보내는 것인지 (본문을 읽기 전에)
			http.Error(w, "not in room", http.StatusForbidden)
			return
		}
		want := h.Len + int64(s.c2s.NonceSize()+s.c2s.Overhead())
		raw, err := io.ReadAll(io.LimitReader(req.Body, want+1))
		if err != nil || int64(len(raw)) != want {
			http.Error(w, "bad body", http.StatusBadRequest)
			return
		}
		body, err := unseal(s.c2s, "body|"+h.C, raw)
		if err != nil {
			http.Error(w, "bad body", http.StatusBadRequest)
			return
		}
		relay(w, h.Room, h.ID, h.To, body)
	default:
		http.NotFound(w, req)
	}
}
