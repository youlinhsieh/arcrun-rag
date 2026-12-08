package main

import (
	"io"
	"net/http"
	"net/url"
	"strings"
)

// An old pairing can have only the API address. Confirm the exact TLS-listener
// rejection before changing it. Neither probe carries a key or document.
func verifiedTLSOrigin(raw string, client *http.Client) string {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "http" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return raw
	}
	if u.Port() != "443" && u.Port() != "8443" {
		return raw
	}
	res, err := client.Get(raw)
	if err != nil {
		return raw
	}
	body, readErr := io.ReadAll(io.LimitReader(res.Body, 128))
	res.Body.Close()
	if readErr != nil || res.StatusCode != http.StatusBadRequest || strings.TrimSpace(string(body)) != "Client sent an HTTP request to an HTTPS server." {
		return raw
	}
	u.Scheme = "https"
	res, err = client.Get(u.String())
	if err != nil {
		return raw
	}
	res.Body.Close()
	return u.String()
}
