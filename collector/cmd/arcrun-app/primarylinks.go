package main

// primarylinks.go — 「讀主帳號雲端的連結清單」那幾支小工具（inkstone/arcrun-rag#402、Arcrun#636）。
// 只有 linkticket.go（借別的帳號換登入票）用它。小幫手自己的聊天、跨帳號問答、看卡畫面已不存在
// （inkstone/arcrun-rag#418：畫面只有 Portal 一套），原本放在 chat.go／cards.go 的整套後端一併移除。

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"
	"time"
)

type chatLinkRow struct {
	LinkID  string `json:"link_id"`
	Label   string `json:"label"`
	BaseURL string `json:"base_url"`
}

func chatBearer(base, method, path, key string, body any, timeout time.Duration) (int, []byte, error) {
	var rd *bytes.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	} else {
		rd = bytes.NewReader(nil)
	}
	req, err := http.NewRequest(method, base+path, rd)
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Authorization", "Bearer "+key)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	return appDo(req, timeout)
}

func sameOrigin(a, b string) bool {
	return strings.EqualFold(hostOf(a), hostOf(b))
}

type linkListErr struct {
	msg          string
	unauthorized bool
}

func listPrimaryLinks(pbase, key string) ([]chatLinkRow, *linkListErr) {
	status, raw, err := chatBearer(pbase, http.MethodGet, "/portal/data/links", key, nil, appReadTimeout)
	if err != nil {
		return nil, &linkListErr{msg: err.Error()}
	}
	if status == http.StatusUnauthorized {
		return nil, &linkListErr{msg: "連線憑證已失效", unauthorized: true}
	}
	if status != http.StatusOK {
		return nil, &linkListErr{msg: appErrMessage(status, raw)}
	}
	var b struct {
		Linked []chatLinkRow `json:"linked"`
	}
	if json.Unmarshal(raw, &b) != nil {
		return nil, &linkListErr{msg: "第一個知識庫回的連結清單看不懂"}
	}
	return b.Linked, nil
}

func hasLink(rows []chatLinkRow, otherURL string) bool {
	for _, r := range rows {
		if sameOrigin(r.BaseURL, otherURL) {
			return true
		}
	}
	return false
}
