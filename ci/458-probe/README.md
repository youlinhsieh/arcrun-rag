# 458-probe

inkstone/arcrun-rag#458：在 Windows 上跑真的小幫手 exe，驗證 app.log 逐步紀錄。
`driver/` 只用標準函式庫：自起假雲端（含假慢模型）、自組 PDF、起停 `collector direct`、
逐項印 PASS／FAIL／SKIP 與關鍵 app.log 片段，最後印 app.log 全文。

本機（Linux／macOS）也能跑：

    (cd collector && go build -o /tmp/p458/collector ./cmd/collector)
    (cd ci/458-probe/driver && go run . -collector /tmp/p458/collector -work /tmp/p458/work -short 5 -long 30)

模式 B（連 stage）要設 `STAGE_458_URL`、`STAGE_458_NAMESPACE`、`STAGE_458_KEY` 三個環境變數；沒設就跳過。
