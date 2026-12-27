package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"net/http"
	"time"
)

const (
	webSessionCookie = "__Secure-rexweb-session"
	webSessionTTL    = 12 * time.Hour
	webSessionSize   = 8 + sha256.Size
)

type webAuth struct {
	passwordHash [sha256.Size]byte
	sessionKey   [32]byte
}

func newWebAuth(password string) webAuth {
	a := webAuth{passwordHash: sha256.Sum256([]byte(password))}
	if password != "" {
		// New key on every service start. No session state survives a restart.
		rand.Read(a.sessionKey[:])
	}
	return a
}

func (a *webAuth) sign(expiry []byte) []byte {
	mac := hmac.New(sha256.New, a.sessionKey[:])
	mac.Write(expiry)
	return mac.Sum(nil)
}

func (a *webAuth) sessionToken(expires time.Time) string {
	var token [webSessionSize]byte
	binary.BigEndian.PutUint64(token[:8], uint64(expires.Unix()))
	copy(token[8:], a.sign(token[:8]))
	return base64.RawURLEncoding.EncodeToString(token[:])
}

func (a *webAuth) validSession(value string, now time.Time) bool {
	if len(value) != base64.RawURLEncoding.EncodedLen(webSessionSize) {
		return false
	}
	var token [webSessionSize]byte
	n, err := base64.RawURLEncoding.Strict().Decode(token[:], []byte(value))
	return err == nil && n == len(token) &&
		int64(binary.BigEndian.Uint64(token[:8])) > now.Unix() &&
		hmac.Equal(token[8:], a.sign(token[:8]))
}

func (a *webAuth) authorize(w http.ResponseWriter, r *http.Request, basePath string, secure bool) bool {
	now := time.Now()
	if secure {
		if cookie, err := r.Cookie(webSessionCookie); err == nil && a.validSession(cookie.Value, now) {
			return true
		}
	}
	user, pass, ok := r.BasicAuth()
	got := sha256.Sum256([]byte(pass))
	if !ok || user != "rexweb" || subtle.ConstantTimeCompare(got[:], a.passwordHash[:]) != 1 {
		w.Header().Set("WWW-Authenticate", `Basic realm="rexweb", charset="UTF-8"`)
		http.Error(w, "authentication required", http.StatusUnauthorized)
		return false
	}

	// Bootstrap the browser on its HTTPS entry page, or refresh an expired/rotated
	// cookie when an open browser workspace tab re-authenticates via Basic auth
	// (WebKit omits Basic credentials on wss:// terminal upgrades). API clients
	// keep using Basic credentials without receiving or storing a session cookie.
	browserAPI := r.Header.Get("X-Rexweb-Browser") == "1"
	if secure && ((r.Method == http.MethodGet && (r.URL.Path == basePath || r.URL.Path == basePath+"index.html")) || browserAPI) {
		expires := now.Add(webSessionTTL)
		http.SetCookie(w, &http.Cookie{
			Name:     webSessionCookie,
			Value:    a.sessionToken(expires),
			Path:     basePath,
			Expires:  expires,
			MaxAge:   int(webSessionTTL / time.Second),
			Secure:   true,
			HttpOnly: true,
			SameSite: http.SameSiteLaxMode,
		})
	}
	return true
}
