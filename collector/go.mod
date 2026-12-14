module arcrun-rag/collector

go 1.25.0

require (
	arcrun-rag/officetext v0.0.0
	arcrun-rag/pdftext v0.0.0
	github.com/google/uuid v1.6.0 // indirect
	github.com/jolestar/go-commons-pool/v2 v2.1.2 // indirect
	github.com/klippa-app/go-pdfium v1.19.5 // indirect
	github.com/tetratelabs/wazero v1.12.0 // indirect
	golang.org/x/net v0.57.0 // indirect
	golang.org/x/sys v0.47.0 // indirect
	golang.org/x/text v0.40.0 // indirect
)

// officetext 是 collector 目錄裡的子模組（inkstone/Arcrun#656：雲端零件編同一份原始碼，所以它必須自成一個模組）。
replace arcrun-rag/officetext => ./officetext
replace arcrun-rag/pdftext => ./pdftext
