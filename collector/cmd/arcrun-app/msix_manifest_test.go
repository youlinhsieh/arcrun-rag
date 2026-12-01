package main

// msix_manifest_test.go — 鎖定 Microsoft Store MSIX 的 AppxManifest.xml 能力宣告（inkstone/arcrun-rag#387）。
// Packaged Win32 App（EntryPoint="Windows.FullTrustApplication"）有 runFullTrust 就具備
// 使用者權限下存取自選資料夾與寫入隱藏 .wiki/ 的能力；broadFileSystemAccess 是給 UWP
// StorageFolder 的受限能力，對 Win32 冗餘且會觸發 Microsoft Store 10.6.3 額外審查退件。
// 本測試檔屬 *_test.go，不進 daemon-version.py 的源碼指紋。

import (
	"os"
	"regexp"
	"strings"
	"testing"
)

func extractMSIXManifestTemplate(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile("build-msix.sh")
	if err != nil {
		t.Fatalf("讀不到 build-msix.sh：%v", err)
	}
	re := regexp.MustCompile(`(?s)cat > "\$OUT/root/AppxManifest\.xml" <<EOF\n(.*?)\nEOF`)
	m := re.FindSubmatch(raw)
	if m == nil {
		t.Fatalf("build-msix.sh 找不到 AppxManifest.xml heredoc 區塊")
	}
	return string(m[1])
}

func TestMSIXManifestCapabilitiesMinimal(t *testing.T) {
	manifest := extractMSIXManifestTemplate(t)

	if strings.Contains(manifest, "broadFileSystemAccess") {
		t.Errorf("AppxManifest.xml 不可再宣告冗餘的受限能力 broadFileSystemAccess（inkstone/arcrun-rag#387）")
	}
	if !strings.Contains(manifest, `EntryPoint="Windows.FullTrustApplication"`) {
		t.Errorf("AppxManifest.xml 缺少 Windows.FullTrustApplication EntryPoint")
	}

	capRe := regexp.MustCompile(`(?s)<Capabilities>(.*?)</Capabilities>`)
	capBlock := capRe.FindSubmatch([]byte(manifest))
	if capBlock == nil {
		t.Fatalf("AppxManifest.xml 缺少 <Capabilities> 區塊")
	}

	declRe := regexp.MustCompile(`<((?:[a-zA-Z0-9_-]+:)?Capability)\s+Name="([^"]+)"\s*/>`)
	matches := declRe.FindAllSubmatch(capBlock[1], -1)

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
