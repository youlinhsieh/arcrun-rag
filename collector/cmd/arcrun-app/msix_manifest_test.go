package main

// msix_manifest_test.go — 鎖定 Microsoft Store MSIX 的 AppxManifest.xml 能力宣告（inkstone/arcrun-rag#387）。
// Packaged Win32 App（EntryPoint="Windows.FullTrustApplication"）有 runFullTrust 就具備
// 使用者權限下存取自選資料夾與寫入隱藏 .wiki/ 的能力；broadFileSystemAccess 是給 UWP
// StorageFolder 的受限能力，對 Win32 冗餘且會觸發 Microsoft Store 10.6.3 額外審查退件。
// 本測試檔屬 *_test.go，不進 daemon-version.py 的源碼指紋。

import (
	"fmt"
	"os"
	"regexp"
	"strings"
	"testing"
)

var (
	msixManifestHeredocRe = regexp.MustCompile(`(?s)cat > "\$OUT/root/AppxManifest\.xml" <<EOF\r?\n(.*?)\r?\nEOF`)
	msixCapabilitiesRe    = regexp.MustCompile(`(?s)<Capabilities>(.*?)</Capabilities>`)
	msixCapabilityDeclRe  = regexp.MustCompile(`<((?:[a-zA-Z0-9_-]+:)?Capability)\s+Name="([^"]+)"\s*/>`)
)

func extractMSIXManifestFromScript(raw []byte) (string, error) {
	normalized := strings.ReplaceAll(string(raw), "\r\n", "\n")
	m := msixManifestHeredocRe.FindStringSubmatch(normalized)
	if m == nil {
		return "", fmt.Errorf("build-msix.sh 找不到 AppxManifest.xml heredoc 區塊")
	}
	return m[1], nil
}

func extractMSIXManifestTemplate(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile("build-msix.sh")
	if err != nil {
		t.Fatalf("讀不到 build-msix.sh：%v", err)
	}
	manifest, err := extractMSIXManifestFromScript(raw)
	if err != nil {
		t.Fatal(err)
	}
	return manifest
}

func verifyMSIXManifestCapabilities(t *testing.T, manifest string) {
	t.Helper()

	if strings.Contains(manifest, "broadFileSystemAccess") {
		t.Errorf("AppxManifest.xml 不可再宣告冗餘的受限能力 broadFileSystemAccess（inkstone/arcrun-rag#387）")
	}
	if !strings.Contains(manifest, `EntryPoint="Windows.FullTrustApplication"`) {
		t.Errorf("AppxManifest.xml 缺少 Windows.FullTrustApplication EntryPoint")
	}

	capBlock := msixCapabilitiesRe.FindSubmatch([]byte(manifest))
	if capBlock == nil {
		t.Fatalf("AppxManifest.xml 缺少 <Capabilities> 區塊")
	}

	matches := msixCapabilityDeclRe.FindAllSubmatch(capBlock[1], -1)

	got := map[string]string{}
	for _, m := range matches {
		got[string(m[2])] = string(m[1])
	}

	want := map[string]string{
		"runFullTrust":   "rescap:Capability",
		"internetClient": "Capability",
	}

	if len(got) != len(want) {
		t.Errorf("Capabilities 數量不符：got=%v, want=%v", got, want)
	}
	for name, tag := range want {
		if got[name] != tag {
			t.Errorf("Capability %q 不符：got tag=%q, want tag=%q", name, got[name], tag)
		}
	}
}

func TestMSIXManifestCapabilitiesMinimal(t *testing.T) {
	manifest := extractMSIXManifestTemplate(t)
	verifyMSIXManifestCapabilities(t, manifest)
}

func TestMSIXManifestCapabilitiesMinimal_CRLF(t *testing.T) {
	raw, err := os.ReadFile("build-msix.sh")
	if err != nil {
		t.Fatalf("讀不到 build-msix.sh：%v", err)
	}
	crlf := strings.ReplaceAll(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n", "\r\n")
	if !strings.Contains(crlf, "\r\n") {
		t.Fatalf("測試輸入必須包含 CRLF")
	}
	manifest, err := extractMSIXManifestFromScript([]byte(crlf))
	if err != nil {
		t.Fatalf("CRLF 輸入解析失敗：%v", err)
	}
	verifyMSIXManifestCapabilities(t, manifest)
}
