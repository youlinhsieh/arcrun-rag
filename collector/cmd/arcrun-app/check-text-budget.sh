#!/usr/bin/env bash
# check-text-budget.sh — 打包閘：畫面字數預算（inkstone/arcrun-rag#240 c18306）＋元素 BOM（#261）
# 1) Go：GetState 回給前端的字串在預算內（go test，textbudget_test.go）
# 預算數值只有一份：repo 根的 schemas/text-budget.json（安裝器的檢查也讀它）。
set -euo pipefail
cd "$(dirname "$0")"
go test -run 'TextBudget|GetStateStrings' . >/dev/null
# 🔴 inkstone/arcrun-rag#418：小幫手不再有自己的畫面（視窗直接載入 Portal），
#    原本在這裡的「瀏覽器逛每一頁量字數」「用量分頁」「元素 BOM」三道閘量的都是已拿掉的畫面，隨之移除。
#    剩下的 Go 這道照舊：GetState 回出去的字串（托盤面板與 Portal 底部列的來源）仍在預算內。
