package main

import "testing"

// inkstone/arcrun-rag#416：「有新版」只在雲端版號嚴格大於手上版號時成立。
func TestNewerThanCurrent(t *testing.T) {
	cases := []struct {
		name, cur, latest string
		want              bool
	}{
		{"雲端較舊不提示", "0.18.127", "0.18.126", false},
		{"雲端較新提示", "0.18.126", "0.18.127", true},
		{"相同不提示", "0.18.127", "0.18.127", false},
		{"按數字比 9 對 10", "0.18.9", "0.18.10", true},
		{"按數字比 10 對 9", "0.18.10", "0.18.9", false},
		{"minor 進位", "0.18.200", "0.19.0", true},
		{"v 前綴", "0.18.126", "v0.18.127", true},
		{"dev 不提示", "dev", "9.9.9", false},
		{"空版本不提示", "", "0.18.1", false},
		{"雲端格式壞", "0.18.126", "abc", false},
		{"雲端空字串", "0.18.126", "", false},
		{"雲端段數不對", "0.18.126", "0.18", false},
		{"雲端含空段", "0.18.126", "0..9", false},
		{"手上格式壞", "garbage", "0.18.127", false},
		{"rc 版（0.18.127-rc.1）遇到更舊的 0.18.124 不提示（#421：字串 != 會把它當新版暫存）", "0.18.127-rc.1", "0.18.124", false},
		{"rc 版遇到真的更新的 0.18.128 提示", "0.18.127-rc.1", "0.18.128", true},
		{"超大數字不 panic", "0.18.1", "0.18.99999999999999999999", false},
	}
	old := version
	t.Cleanup(func() { version = old })
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			version = c.cur
			if got := newerThanCurrent(c.latest); got != c.want {
				t.Fatalf("cur=%q latest=%q: got %v want %v", c.cur, c.latest, got, c.want)
			}
		})
	}
}
