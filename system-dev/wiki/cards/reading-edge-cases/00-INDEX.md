# 讀檔特例（轉檔／萃取撞到的每一種世界長相）

> 桶子索引。一例一張卡；每張卡指到一支會失敗的測試，沒有就明標「缺測試」。
> 來源票：`inkstone/arcrun-rag#254`（leo 2026-10-10）。規則與卡片格式見 [[讀檔特例卡片規範]]（撞到新特例：先開卡＋測試，再修）。
> 機械檢查：`collector/edgecase_cards_test.go`（每張卡都掛得進本索引、測試指到的函式真的存在）。

> 三個讀者、同一份特例：①開發者看卡 ②小幫手的 Go 讀得到（edgecases.go 登記＋測試）③萃取 LLM 的處理要求（欄三；多數目前是「無」）。

## 格式轉檔

| 開發者看的卡 | Go 的判斷與測試 | LLM 的萃取要求 |
|---|---|---|
| [[PDF抽出的中文帶康熙部首變體字]]（已處理） | `normalizeText`；`TestNormalizeText_NFKC修康熙部首` | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[Word 同一段落被拆成多個 run]]（已處理） | `extractDocx`；`TestExtractDocx_同段落多個run要相連`、`TestExtractDocx_中文與段落` | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[壞檔要報錯不能當機，也不能被講成「沒有文字」]]（已處理） | `ConvertToText`；`TestExtractDocx_壞檔要報錯不當機`、`TestPDF_壞檔要報錯不當機` 等 | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[掃描PDF沒有文字層]]（部分（偵測有、辨識沒做）） | `ErrNoText`；`TestPDF_無文字PDF回ErrNoText`、`TestWiring_抽不出文字要明確失敗不靜默`（待併分支） | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例）。將來做文字辨識時才需要 LLM／OCR 側要求，見 #251 |
| [[瀏覽器列印的PDF用純Go套件會讀成亂碼]]（已處理） | `extractPDF`；`TestPDF_Chrome列印的中文PDF` | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[空簡報或純圖投影片]]（已處理） | `extractPPTX`；`TestExtractPPTX_空簡報ErrNoText` | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[簡報的投影片順序與講者備註]]（已處理） | `pptxNotesRe`；`TestExtractPPTX_數字排序`、`TestExtractPPTX_備註` 等 | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[純文字知識檔的白名單（.feature／.yaml／.org／.rst）]]（已處理） | `IsPlainText`；`TestCanConvert與IsPlainText` | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[認得是文件但讀不了的副檔名（.doc／.key／.jpg）不准安靜略過]]（已處理） | `docLikeExt`；`TestScanReportsSkippedFiles`、`TestSkippedFilesStayOutOfManifest` 等 | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[連續讀很多個PDF不能爆]]（已處理） | `pdfMu`；`TestPDF_連續多檔不爆` | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[整頁底圖讓每一頁都被當成圖片頁]]（已處理） | `dropTemplateImages`；`TestDropTemplateImages_每頁同一張底圖不算圖片頁`、`TestPDF真樣本_有文字層的規格頁不再被當圖片頁讀兩遍` | 無（Go 在轉檔層機械判斷） |

## 表格

| 開發者看的卡 | Go 的判斷與測試 | LLM 的萃取要求 |
|---|---|---|
| [[CSV 的 BOM、直線字元與欄數不齊]]（已處理） | `extractCSV`；`TestCSV_去BOM`、`TestCSV_欄位含直線要跳脫` 等 | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[PDF 裡的表格頁欄位結構消失]]（已處理） | `detectTextTables`；`TestDetectTextTables_三欄規格表逐格還原`、`TestPDF真樣本_大前規格表每一列逐字進原文表格` 等 | 無（Go 機械還原、逐字寫進文件卡，不經 LLM） |
| [[PDF 裡的條列段落（標準配備、選配）被摘要掉]]（已處理） | `detectTextLists`；`TestDetectTextLists_條列逐字且附頁碼`、`TestExtractPDFDetailed_真PDF的條列進原文條列` 等 | 無（Go 機械還原、逐字寫進文件卡，不經 LLM） |
| [[散文段落（說明、規範、條款）只剩摘要，原句進不了卡]]（已處理） | `detectParagraphs`；`TestDetectParagraphs_散文段原字串逐字且折行併回`、`TestPlainTextReport_純文字檔也走原文保留`、`TestPDF真樣本_大前規格書散文段進原文段落` 等 | 無（Go 機械還原、逐字寫進文件卡，不經 LLM） |
| [[xlsx 的多工作表、分頁名與 XML 命名空間]]（已處理） | `extractXLSX`；`TestXLSX_真Excel檔含多工作表`、`TestXLSX_要用使用者取的分頁名而非sheet1` | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[PDF字級回報失真版面文字被拆成單字元的表]]（已處理） | `normalizeRectSizes`；`TestDetectTextTables_字級失真的真規格表仍逐格還原`、`TestPDF真樣本_Saber型錄不再吐單字元亂碼` 等 | 無（Go 機械還原；拆碎的表標「無法逐字抽取」，不經 LLM） |
| [[曲線圖的座標刻度被當成規格表的列進卡]]（已處理） | `dropChartTicks`；`TestPDF曲線圖的座標刻度不當成規格列進卡`、`TestDetectTextTables_有項目名的數字表不被當成圖` 等 | 無（Go 機械判斷；圖的座標不收並在表尾明說，不經 LLM） |
| [[空表格與超大表格]]（部分（空表有測試，截斷沒有）） | `maxTableRows`；`TestTable_空表格回ErrNoText`（缺測試） | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[表格貼成圖片的頁被靜默略過]]（部分） | buildPDFReport；TestBuildPDFReport_圖片表認法、TestPDF真樣本_NRI期中報告_13張圖片表全認出 | 沒有；Go 機械認出並寫進文件卡。辨識需等 #251 |
| [[訪談逐字稿的切段與出處]]（未處理） | 無（尚未實作）；缺測試 | 雲端已備 `transcript.meaning`（萃意思不留原句、出處指向原檔，#253 c18791）；小幫手尚未偵測 |

## 大檔與續讀

| 開發者看的卡 | Go 的判斷與測試 | LLM 的萃取要求 |
|---|---|---|
| [[切段太大時模型改成摘要而不逐條列（覆蓋率斷崖）]]（已處理） | `candidateRecordLabels`；缺測試 | 有：雲端指示表 extract_wiki 的 `chunk-cliff.count-first`＋`chunk-cliff.candidates`（Arcrun#299） |
| [[卡變薄：原稿大小與概念數脫鉤]]（部分（診斷法已定，切分設計另票）） | 無（尚未實作）；缺測試 | 有：雲端指示表 `thin-card.concept-count`（模型自己決定 1-5 個）；改法屬設計變更，另開票 |
| [[長檔的圖片頁超過單輪讀圖名額，不再停在 60 頁]]（已處理） | `readPDFImagesOpts`；`TestReadPDFImages_長檔分輪讀到底`、`TestAssessReport_評估與存取` 等 | 無（Go 機械分輪與評估；讀圖在雲端 read-image） |
| [[原稿超過雲端模型的視窗，不再拒收而是分次續讀]]（已處理） | `tooBigForWorkersAI`；`TestExtractResumable_額度用完時停下但保住已完成的進度`、`TestExtractResumable_下次呼叫從書籤接著讀不重算已完成的段` 等 | 有：每一段都用雲端同一張指示表 extract_wiki（Arcrun#299） |
| [[舊版留下的「檔太大了」失敗字串讓大檔永遠不重試]]（部分（修在分支，未併 main）） | `FixableKind`；缺測試；待併分支 | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |

## 萃取結果

| 開發者看的卡 | Go 的判斷與測試 | LLM 的萃取要求 |
|---|---|---|
| [[卡片撞名由機器消歧，不是用戶的錯]]（已處理） | `isCardCollisionText`；`TestBuildWikiDoc_OverlappingRootsNoCollisionError`、`TestBuildWikiDoc_OwnOrphanCardOverwritten` 等 | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[概念名只差大小寫，在不分大小寫的檔案系統撞成同一檔]]（已處理） | `BuildWikiDoc`；`TestBuildWikiDoc_ConceptNameCaseInsensitiveCollision` | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[模型回的 JSON 夾了 bool、null 或單一字串]]（已處理） | `parseWikiExtractJSON`；`TestParseWikiExtractJSON_PointsWithBoolTolerated` | 有：prompt 末段的 JSON 形狀；解析端容忍模型不照形狀 |
| [[模型把 entities 回成字串陣列]]（已處理） | `normalizeObjectFields`；`TestParseWikiExtractJSON_EntitiesAsStringsTolerated` | 有：prompt 末段的 JSON 形狀；解析端容忍模型回字串陣列 |
| [[用 claude -p 當萃取零件的兩個真機才現形的坑]]（已處理） | `claudeExtractTimeout`；缺測試 | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |

## 重複與迴圈

| 開發者看的卡 | Go 的判斷與測試 | LLM 的萃取要求 |
|---|---|---|
| [[內容完全相同的檔出現在不同路徑，只萃一張卡]]（已處理） | `sweepOrphanTwins`；`TestContentTwin_SameHashUnrelatedFolders_OneCard`、`TestContentTwin_CanonicalDeleted_TwinPromotedToOwnCard` 等 | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[同目錄同名不同格式（a.docx 與 a.md）只算一份]]（已處理） | `FormatDupOf`；`TestScan_FormatDuplicate_OnlyOneEventPerStem`、`TestScan_FormatDuplicate_WinnerRemovedLoserPromoted` 等 | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[機器自己寫的卡被當原稿再掃一次（無限迴圈）]]（已處理） | `IsMachineOwnedRel`；`TestMachineOwnedCardsAreNotIngestedAsSource` | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |

## 上傳與額度

| 開發者看的卡 | Go 的判斷與測試 | LLM 的萃取要求 |
|---|---|---|
| [[!N 與資料夾計數的口徑]]（部分（恆等式有測，0/0 資料夾口徑在分支）） | `Errors`；`TestProgress_SumEqualsTotal`、`TestFolderTree混合資料夾的兩個數字對得上` 等（缺測試） | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[連線在長請求中途被切斷不是網路連不上]]（已處理） | `cloudCallErr`；`TestCloudCallErr_中途被切斷不是網路` | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[這台電腦沒連上網路不是卡住]]（已處理） | `isLocalNetworkText`；`TestRouteBreaker201_LocalNetworkDoesNotTrip`、`TestManifest201_LegacyNetworkPauseRetriesByItself` 等 | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[雲端單次呼叫子請求太多（HTTP 500 Too many subrequests）]]（已處理） | `isSubrequestLimitText`；`TestDirect196_SubrequestPausedResumesAfterCloudFix`、`TestDirect196_StillTooBigOnFixedCloudStaysPaused` 等 | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[知識庫回得太慢的失敗不被巡邏重送]]（已處理） | `isTransientCloudText`；`TestShouldRetry_256_SlowCloudNRIRecord` | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[雲端暫時性失敗撞滿 8 次不該永遠停]]（已處理） | `ShouldRetry`；`TestShouldRetry_TransientCloudFailureKeepsTrying` | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |
| [[雲端知識庫的每日寫入額度用完]]（已處理） | `d1QuotaKind`；`TestRejectedSentence_DailyWriteBudgetNamedAsQuota`、`TestShouldRetry_QuotaPauseRetriesAfterWindow` | 無（Go 轉成文字或在上傳前就處理掉，LLM 看不到這一例） |

