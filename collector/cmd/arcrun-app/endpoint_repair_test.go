package main

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestVerifiedTLSOrigin(t *testing.T) {
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" || r.Header.Get("X-Arcrun-API-Key") != "" {
			t.Error("probe sent credentials")
		}
		w.WriteHeader(http.StatusUnauthorized)
	})
	tlsServer := httptest.NewTLSServer(handler)
	defer tlsServer.Close()
	plain := httptest.NewServer(handler)
	defer plain.Close()
	for _, tc := range []struct{ addr, want string }{
		{tlsServer.Listener.Addr().String(), "https://example.com:8443"},
		{plain.Listener.Addr().String(), "http://example.com:8443"},
	} {
		tr := tlsServer.Client().Transport.(*http.Transport).Clone()
		tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, tc.addr)
		}
		client := &http.Client{Transport: tr}
		if got := verifiedTLSOrigin("http://example.com:8443", client); got != tc.want {
			t.Errorf("got %s want %s", got, tc.want)
		}
		tr.CloseIdleConnections()
	}
}
