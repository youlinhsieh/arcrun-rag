package main

// latest.go — 「最新版本」要讀得到數字（inkstone/arcrun-collector#4）
//
// leo 2026-12-19 看到 Store 版寫「最新版本 —」且沒有按鈕可按。兩個平台都要有數字：
//   · Mac（與測試版 exe）：最新版＝安裝器 manifest 的 daemon 版本，按更新照舊從那裡下載。
//   · Windows 正式版：唯一下載來源是 Microsoft Store，所以最新版＝**Store 上實際提供的那一版**。
//     不能拿 manifest 的版號頂替——Store 送審落後時，會叫人去拿一個 Store 裡沒有的版本。
//     查不到就沿用上一次查到的；從沒查到過就不給數字（Portal 整塊不畫「最新」），不猜。

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
)

// storeCatalogURL：Microsoft Store 公開目錄（winget 也讀它），免金鑰、不帶任何使用者資料。
var storeCatalogURL = "https://displaycatalog.mp.microsoft.com/v7.0/products/9PD1JJ81FQ5P?market=TW&languages=zh-TW"

// msix 套件全名：Uncle6.Arcrun_0.18.126.0_x64__<hash>
var storePackageVersion = regexp.MustCompile(`^[^_]+_(\d+\.\d+\.\d+)\.\d+_`)

// fetchStoreVersion 查 Store 上目前提供的版本（取最大的那個套件）。測試換掉它。
var fetchStoreVersion = func() (string, error) {
	cli := &http.Client{Timeout: 8 * time.Second}
	resp, err := cli.Get(storeCatalogURL)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return "", fmt.Errorf("Store 目錄 HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return "", err
	}
	return storeVersionFromCatalog(body)
}

func storeVersionFromCatalog(body []byte) (string, error) {
	var c struct {
		Product struct {
			DisplaySkuAvailabilities []struct {
				Sku struct {
					Properties struct {
						Packages []struct{ PackageFullName string }
					}
				}
			}
		}
	}
	if err := json.Unmarshal(body, &c); err != nil {
		return "", err
	}
	best, bestV := "", [3]int{}
	for _, a := range c.Product.DisplaySkuAvailabilities {
		for _, p := range a.Sku.Properties.Packages {
			m := storePackageVersion.FindStringSubmatch(strings.TrimSpace(p.PackageFullName))
			if m == nil {
				continue
			}
			v, ok := parseVersion(m[1])
			if !ok {
				continue
			}
			if best == "" || versionLess(bestV, v) {
				best, bestV = m[1], v
			}
		}
	}
	if best == "" {
		return "", fmt.Errorf("Store 目錄裡沒有套件版本")
	}
	return best, nil
}

func versionLess(a, b [3]int) bool {
	for i := range a {
		if a[i] != b[i] {
			return a[i] < b[i]
		}
	}
	return false
}

var (
	latestMu  sync.Mutex
	latestVer string
)

func knownLatest() string {
	latestMu.Lock()
	defer latestMu.Unlock()
	return latestVer
}

func setKnownLatest(v string) {
	if v = strings.TrimPrefix(strings.TrimSpace(v), "v"); v == "" {
		return
	}
	latestMu.Lock()
	latestVer = v
	latestMu.Unlock()
}

// refreshLatest 依這一份小幫手的更新來源查一次最新版。
func refreshLatest() error {
	if updatesManagedByStore() {
		v, err := fetchStoreVersion()
		if err != nil {
			return err
		}
		setKnownLatest(v)
		return nil
	}
	rel, err := fetchLatestRelease()
	if err != nil {
		return err
	}
	setKnownLatest(rel.Version)
	return nil
}

// startLatestWatcher：開機查一次、之後每小時一次（查不到 10 分鐘後再試）。只讀版本號，不下載任何東西。
func startLatestWatcher() {
	go func() {
		for {
			wait := time.Hour
			if err := refreshLatest(); err != nil {
				appLog("查最新版本失敗：%v", err)
				wait = 10 * time.Minute
			}
			time.Sleep(wait)
		}
	}()
}
