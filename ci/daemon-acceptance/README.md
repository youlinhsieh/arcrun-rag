# 小幫手出貨前驗收（arcrun-rag#499）

用戶拿到的是預設設定。所以這裡只用預設設定，把一份現做的圖片 PDF 送到 youlin stage，再讀回同一張知識卡。沒過就沒有紀錄，沒有紀錄就放行不了。

## 出一版的順序

1. 照舊跑 `build-win.sh`、`build-dmg.sh`、`build-msix.sh`。檔案會在 `collector/cmd/arcrun-app/unverified/`。
2. 先在打包機試一次（不貼票）：`node ci/daemon-acceptance/run.mjs --probe <同一份原始碼編的原生執行檔>`
3. Windows 的檔：在 x64 和 ARM 各跑一次 `node ci/daemon-acceptance/run.mjs --artifact <安裝檔>`。用 GitHub 跑的話，把 `windows.yml.example` 放進**私人** repo。
4. Mac 的檔：在 Mac 上跑一次同樣的指令。
5. 放行：`node installer/scripts/daemon-acceptance-gate.mjs --promote <安裝檔>`。票上紀錄齊了，才會搬到 `dist`／`dist-stage`。

出貨線的 daemon-check 會再查一次。重編過就要重驗。沒有跳過的參數。

## 環境變數（只寫名字）

`STAGE_USERNAME_YOULIN`、`STAGE_PASSWORD_YOULIN`、`AHUB_TOKEN`

## 改過這裡之後

- `node --test installer/scripts/daemon-acceptance-gate.test.mjs`
- `node ci/daemon-acceptance/selftest.mjs --bad <0.18.146 的 collector> --good <新的 collector>`：用假雲端跑真的小幫手，12-13 之後的壞版本一定要被擋下。這不是驗收。

`wiring.patch` 把關卡接進打包腳本和出貨線：在 repo 根目錄 `git apply ci/daemon-acceptance/wiring.patch`，套完就可以刪掉。