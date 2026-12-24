// extract_workersai.go — 走「自己雲端實例的 Workers AI」萃卡（t181，**免金鑰**）。
//
// 🔴 為什麼有這條路（leo 2026-08-04 列為最優先）：
//
//	「daemon 的 AI 改用 workers AI」——「這是我的用戶**最大障礙**，
//	 造成首輪測試用戶的**好評或惡評**」。
//
// 舊的 gemma 路要用戶自己去 Google 申請 API Key，實測撞到三種災難：
//  1. 完全不知道要去哪裡設定（封測者是台大資工碩士都卡住 ⇒ leo：「一般人就完蛋了」）
//  2. 拿到的金鑰所屬 Google 帳號被 flag ⇒ 403 PERMISSION_DENIED；換專案無效、
//     申訴要 billing account 而 free tier 進不去＝死結
//  3. 52 檔全滅、零產出，還要把金鑰傳給別人實打才查得出真因
//
// ⇒ 本路徑改打**用戶自己雲端實例**的 `/portal/daemon/extract`，
//
//	那端用 `env.AI` binding（Workers AI）⇒ **完全不需要任何金鑰**。
//	用的是用戶自己 CF 帳號內建的 AI；他的 Google 帳號被封也不受影響。
//
// 架構上與 gemma 路完全對稱（leo 的判斷：「不論用 Claude／Gemini／Workers AI，
// 都是把原文經過 daemon 變成文字送到一個 API，**應該是同一件事**」——是）：
//
//	讀原檔 → ConvertToText（本機轉檔）→ 送 API → 淨化 → 落卡
//	                                    ↑ 只有這一步不同
//
// 🔴 Arcrun#134（2026-08-15）：**提示詞也由 daemon 帶去**（request 的 `prompt` 欄位）。
// 之前雲端自備一份 prompt、daemon 另有一份 gemma 用的，兩份靠註解叮嚀「一起改」——
// InkStoneCo#44 ④ 改了 gemma 那份（JSON 契約＋wikishape 機械組卡），雲端沒跟上，
// 免金鑰預設路的用戶因此繼續拿舊格式卡。修法＝契約只住本 package 一份
// （雲端指示表 extract_wiki ＋ parseWikiExtractJSON ＋ BuildWikiDoc；Arcrun#299 起指示住雲端），
// 雲端只是「用實例自己的 env.AI 跑生成」的執行器，回應 `output` 原文。
// 版本歪斜：舊雲端會忽略 prompt、照舊回 `card`（舊格式 markdown）⇒ 本檔 fallback
// 走 legacy 落卡（收端 lint 新舊雙軌仍接受，#60 的前綴與不覆蓋保護原封不動）。
//
// ⚠️ 隱私邊界不變：送出去的是**已在本機轉成純文字的原稿**，回來的是知識卡；
// 原始檔案（docx/pdf/xlsx）仍然不出用戶的電腦。
package collector

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// workersAIHTTP：沒有整體逾時（#458：一發送出去就等到有答案，上限是 syncWaitCap 保險），
// TCP keepalive 開著，對面真的掛了會以錯誤回來。見 syncwait.go。
var workersAIHTTP = newSyncWaitClient()

// maxWorkersAIExtractBytes＝送進雲端萃取的純文字上限（位元組）。
//
// 🔴 為什麼要有這道閘（2026-08-26 實測 `InkStoneCo`，非推測）：
// 這條路沒有任何長度判斷——整份原稿原封不動塞進 prompt。leo 的
// `system-dev/wiki/mistakes.md`（562 KB）、`status.md`（401 KB）、
// `status-archive-2026-08.md`（511 KB）因此每一輪都撞同一面牆，
// 而使用者看到的是這串**沒有人讀得懂的東西**：
//
//	本地萃取失敗：雲端萃取失敗（HTTP 502）：Workers AI 執行失敗：8007:
//	{"error":{"message":"This model's maximum context length is 131000 tokens…
//
// ⇒ 兩個錯：①明知一定會失敗還是送出去（每次燒一份額度、拖住整個佇列）
//
//	②失敗的理由沒有翻成人話（#104 的紅線：不要讓他猜）。
//
// 300,000 這個數字怎麼來的：實測那份 401,526 位元組的檔，上游回報
// 「prompt contains at least 122,xxx tokens」，而可用輸入是
// 131,000 − 8,192(輸出) ≈ 122,800 ⇒ 中文原稿約 3.3 位元組/token。
// 300 KB ≈ 9 萬 token，留了三成餘裕給提示詞本身與英數混排的變異。
//
// ⚠️ 這個上限只綁**這條路**（雲端 llama-4-scout 的 131k 視窗）。
// gemma 路走 Gemini、視窗大一個數量級，不受此限——判準跟著模型走，
// 不做成全域常數，免得換模型時有人以為它是產品規格。
const maxWorkersAIExtractBytes = 300_000

// wordCountOf 用**實際字元數**（rune）估「約幾萬字」，取代舊版 `len(bytes)/3`。
//
// 🔴 為什麼要改（#213 scout c10575 第 2 點）：bytes/3 假設整份都是中文（UTF-8 中文
// 3 bytes/字），客戶那份 NC 手冊幾乎全英文（1 byte/字）⇒ 舊算法把「約 98 萬字」
// 講成中文讀者的三倍大，使用者以為檔案比實際誇張很多。rune 數是**語言中立**的
// 「這份稿有幾個字元」，中英文都準。
func wordCountOf(srcText string) int {
	return len([]rune(srcText))
}

// tooBigForWorkersAI 回傳「這份原稿太大，這條路讀不完」的人話理由；
// 沒超過回空字串。
//
// 🔴 arcrun-rag#213（leo 2026-09-22 定向）：**超過上限不再直接拒收**——見
// extract_resume.go 的一般化「分次讀、本機存書籤、隔天接著讀」機制。這裡保留的
// 判斷只用來決定「這份原稿要不要走那條路」，訊息本身也改記錄用途（legacy 雲端
// 仍可能撞到，見 extractResumableWorkersAI 的 legacy fallback）。
//
// 🔴 訊息是產品文案不是 debug 字串：要講**多大**、**為什麼**、**他能做什麼**，
// 而且不准出現狀態碼、模型名或 token 這種只有工程師看得懂的詞。
func tooBigForWorkersAI(srcText, relPath string) string {
	if len(srcText) <= maxWorkersAIExtractBytes {
		return ""
	}
	wan := wordCountOf(srcText) / 10000
	return fmt.Sprintf(
		"這份檔比較大（約 %d 萬字），雲端的整理模型一次讀不完，"+
			"改成分次整理、每天接著讀之前讀到的地方。", wan)
}

// ExtractWithWorkersAI 讀原稿 → 送自己雲端的 /portal/daemon/extract 萃卡 → 卡片落地。
// cypherURL/apiKey 用的是 daemon 既有的連線憑證（送卡片上雲時同一把，見 direct.go）。
// 回傳產出的卡片相對路徑（單檔一卡；分次讀的大檔可能是一卡＋多張分次完成的概念卡）。
func ExtractWithWorkersAI(cypherURL, apiKey, absRoot, relPath string, origin SourceOrigin) ([]string, error) {
	return extractWithWorkersAI(cypherURL, apiKey, absRoot, relPath, origin, false)
}

// workersAIExtractURL＝萃取端點。探測（probe_workersai.go）與萃取打的是同一條路，
// 退避（routebackoff.go）也用這一個網址當鍵。
func workersAIExtractURL(cypherURL string) string {
	return strings.TrimSuffix(strings.TrimSpace(cypherURL), "/") + "/portal/daemon/extract"
}

// extractWithWorkersAI＝ExtractWithWorkersAI，多帶 retry：這個檔先前就失敗過。
// `inkstone/arcrun-rag#121`：這條路不經 postJSON，所以在這裡自己把結果記進路由退避——
// 2026-09-13 真機上對 youlin 打最多的正是這一條。
func extractWithWorkersAI(cypherURL, apiKey, absRoot, relPath string, origin SourceOrigin, retry bool) ([]string, error) {
	return extractWithWorkersAIWait(cypherURL, apiKey, absRoot, relPath, origin, retry, 0)
}

// extractWithWorkersAIWait＝extractWithWorkersAI，多帶 slowTries：這份檔先前已經「模型回得太慢」
// 幾次（inkstone/arcrun-rag#458）。每慢一次這一發就多等一倍（slowScaledTimeout），
// slowTries＝0 時等待上限與改版前一字不變。
func extractWithWorkersAIWait(cypherURL, apiKey, absRoot, relPath string, origin SourceOrigin, retry bool, slowTries int) ([]string, error) {
	if strings.TrimSpace(cypherURL) == "" {
		return nil, fmt.Errorf("workers-ai 萃取路需要 cypher_url（config）")
	}
	if strings.TrimSpace(apiKey) == "" {
		return nil, fmt.Errorf("workers-ai 萃取路需要 api_key（config）")
	}

	raw, err := os.ReadFile(filepath.Join(absRoot, filepath.FromSlash(relPath)))
	if err != nil {
		return nil, fmt.Errorf("讀原稿失敗：%w", err)
	}

	// 本地轉檔層與 gemma 路共用同一份（t73/t16）：任何格式在這裡變成純文字。
	// **LLM 只會收到文字，永遠不會收到二進位**。刻意不吞錯——靜默略過正是 leo 撞過的病。
	srcText, readRep, err := ConvertToTextReport(relPath, raw)
	// #294：純文字檔的「原文保留」（plainTextReport）是從 srcText 切出來的，要在它之前遮。
	srcText, secretRep := redactSecretText(srcText, IsPlainText(relPath))
	pageName := pageNameOf(relPath)
	url := workersAIExtractURL(cypherURL)
	if err == nil && IsPlainText(relPath) {
		readRep = plainTextReport(readRep, srcText) // 純文字檔也走原文保留（#277）
	}

	// #444 工頭先評估：讀圖工班派出去之前，先看這份檔裡有哪些文字表、截圖表、掃描頁、是不是長檔，
	// 評估與讀圖進度留在本機 `.wiki/.assessment/`（查得到）。
	assess := AssessReport(relPath, readRep)

	// #251：PDF 裡的圖片頁（含整份掃描）寫入時讀一次存成文字。舊雲端沒有讀圖入口 ⇒ 維持原行為。
	// #444：每輪最多「新讀」maxImageReadPages 頁，讀過的頁（本機快取）不佔名額；剩下的 pending，
	// 見下面回 extractInProgress——檔案不會被當成讀完，下一輪從快取接著讀，直到全部讀完。
	pendingImagePages, totalImagePages := 0, 0
	if (err == nil || errors.Is(err, ErrNoText)) && readRep != nil && len(readRep.ImagePageNums) > 0 {
		cacheDir := filepath.Join(wikiDirFor(absRoot, ""), ".imageread-cache")
		rd := cachedImageReader(cacheDir,
			cloudImageReader(imageReadClientFor(cypherURL), workersAIReadImageURL(cypherURL), apiKey))
		if res, rerr := readPDFImagesOpts(raw, readRep, pageName, rd, imageReadOpts{IsCached: imageCacheHas(cacheDir), NoDeadline: cloudIsLocal(cypherURL)}); rerr == nil && res != nil {
			if t := res.Text(); t != "" {
				if strings.TrimSpace(srcText) == "" {
					srcText = t
				} else {
					srcText = srcText + "\n\n" + t
				}
				err = nil
			}
			pendingImagePages, totalImagePages = len(res.Skipped), len(readRep.ImagePageNums)
			assess.RecordRead(res)
			readRep = readRep.AfterRead(res)
		}
	}
	_ = SaveAssessment(absRoot, relPath, assess) // 評估紀錄寫不下不影響萃取
	if err != nil {
		return nil, fmt.Errorf("轉檔失敗（%s）：%w", relPath, err)
	}

	// 🔴 inkstone/arcrun-rag#294：機敏值在**送出萃取之前**就在本機換成指標，原值不出這台電腦。
	// 舊制是萃完才在卡上擋（H5 硬缺、整份 rejected）——那時原稿早已整份送上雲端了。
	// 逐字段（表格、條列、段落、讀圖原文）不經 LLM、直接寫進卡，落卡後 direct.go 還會再掃一次卡。
	srcText, imgSecretRep := redactSecretText(srcText, false) // 讀圖補進來的文字（第一道之後才有）
	secretRep.merge(imgSecretRep)
	notes := readRep.Notes()
	if n := secretNote(secretRep, relPath); n != "" {
		notes = append(notes, n)
	}

	// 🔴 arcrun-rag#213（leo 2026-09-22 定向）：原稿超過單發上限 ⇒ **不再拒收**，
	// 改走一般化的「分段、本機存書籤、每天接著讀」機制（extract_resume.go）。
	// 這是**任何**大檔的共通路，不綁定文件形狀（不做「查表型偵測」之類的特判）。
	// 0.18.150（#487）：超過「這個知識庫的模型撐得住的長度」就一律分段（逾時會自動對半切小、
	// 做完一段記一段，見 extract_adaptive.go／extract_resume.go），不再整份一發送出。
	startBytes := extractStartBytes(url)
	if len(srcText) > maxWorkersAIExtractBytes || len(srcText) > startBytes {
		cards, rerr := extractResumableWorkersAIWait(url, apiKey, absRoot, relPath, srcText, origin, retry, slowTries, readRep.VerbatimSections(), notes...)
		return withPendingImagePages(cards, rerr, pendingImagePages, totalImagePages)
	}

	// #458：每份只送一次、等到有答案；前一發還在途就不送下一發。
	end, first := tryBeginExtract(url, relPath)
	if !first {
		return nil, &extractInProgress{note: slowModelErr(0)} // #458：前一發還在途 ⇒ 這一輪不重送（不新增畫面文字，只有內部記號）
	}
	defer end()
	client := workersAIHTTP
	evLog("檔 %s：送出整份萃取（第 1/1 段，%d 字元）", relPath, len(srcText))
	output, legacyCard, err := callWorkersAIExtract(client, url, apiKey, pageName, srcText, extractRequestFor(srcText), retry)
	if err != nil {
		evLog("檔 %s：第 1/1 段失敗：%s", relPath, evErr(err))
		if why, split := splitWorthy(err); split && len(srcText) > extractMinChunkBytes {
			// 不原樣重送：記下這個長度撐不住，改走分段（每段不超過一半）。
			rememberExtractSize(url, len(srcText)/2)
			evLog("檔 %s：整份 %d 字元送出後失敗（%s），改成切小段再送（每段約 %d 字元以內）", relPath, len(srcText), why, extractStartBytes(url))
			end()
			cards, rerr := extractResumableWorkersAIWait(url, apiKey, absRoot, relPath, srcText, origin, retry, slowTries, readRep.VerbatimSections(), notes...)
			return withPendingImagePages(cards, rerr, pendingImagePages, totalImagePages)
		}
		return nil, err
	}
	evLog("檔 %s：第 1/1 段模型有回答（回答長度 %d 字元；舊式卡 %d 字元）", relPath, len(output), len(legacyCard))

	// #134 主線：新雲端回 `output`（模型照雲端指示表回的原文，Arcrun#299）⇒
	// 與 gemma 路走**同一段**收尾：解析 JSON 判斷 → wikishape 機械組卡落 `.wiki/`。
	// 兩條萃取路的卡片形狀從此由同一份程式碼保證，不是由兩份 prompt 各自維持。
	if strings.TrimSpace(output) != "" {
		ex, perr := parseWikiExtractJSON(output)
		if perr != nil {
			logJSONBroken(relPath, 1, 1, output, perr)
			// #506：JSON 壞掉先原樣重問一次，還壞才切小（同分段路徑）。
			evLog("檔 %s：JSON 壞掉，先原樣重問一次（還壞才切小）", relPath)
			output, legacyCard, err = callWorkersAIExtract(client, url, apiKey, pageName, srcText, extractRequestFor(srcText), retry)
			if err == nil && strings.TrimSpace(output) != "" {
				ex, perr = parseWikiExtractJSON(output)
				if perr != nil {
					logJSONBroken(relPath, 1, 1, output, perr)
				}
			} else if err != nil {
				perr = err
			}
		}
		if perr != nil {
			if why, split := splitWorthy(perr); split && len(srcText) > extractMinChunkBytes {
				// inkstone/arcrun-rag#506：JSON 壞掉不整份停住，改成切小段再送（同額度用光那一套）。
				rememberExtractSize(url, len(srcText)/2)
				evLog("檔 %s：整份 %d 字元的回答 JSON 壞掉（%s），改成切小段再送", relPath, len(srcText), why)
				end()
				cards, rerr := extractResumableWorkersAIWait(url, apiKey, absRoot, relPath, srcText, origin, retry, slowTries, readRep.VerbatimSections(), notes...)
				return withPendingImagePages(cards, rerr, pendingImagePages, totalImagePages)
			}
			return nil, perr
		}
		ex.Unreadable = notes                    // #253：圖片表等讀不到的部分，文件卡明講；#294：沒萃的機敏值也在這裡講
		ex.Verbatim = readRep.VerbatimSections() // #253：文字層的表逐字存進文件卡，不經 LLM
		cards, berr := BuildWikiDoc(absRoot, relPath, srcText, ex, origin, time.Now())
		if berr != nil {
			return nil, berr
		}
		// 沒有可萃概念＝合法結果：不產卡，00-INDEX 列「空」（同 gemma 路）。
		if len(cards) == 0 {
			evLog("檔 %s：模型回答合法但沒有可萃的概念 ⇒ 空結果，不產卡（會記為完成、沒有卡上雲）", relPath)
		}
		return withPendingImagePages(cards, nil, pendingImagePages, totalImagePages)
	}

	// legacy fallback：舊雲端（不認得 prompt）回 `card`（舊格式 markdown）。
	// 與 gemma 舊路同一套淨化與落卡（第一行必須是「# <頁名>」），#60 保護不動。
	card := cleanLegacyCard(legacyCard, pageName)
	if !strings.HasPrefix(card, "# ") {
		return nil, fmt.Errorf("萃出內容不像卡片（未以 # 開頭）：%.120s", card)
	}
	// arcrun-rag#60：路徑與檔名都由 cardRelFor 決定——非 vault 落 system-dev/wiki/cards/、
	// vault 落隱藏目錄，且**檔名一律帶 arcrun- 前綴**（第二輪：光換目錄擋不住撞名，
	// 因為 Logseq 的頁名是 basename）。落地前先查目標存不存在、不無條件覆蓋（safeWriteCard）。
	cardRel := cardRelFor(absRoot, pageName)
	// 🔴 inkstone/Arcrun#180（2026-08-28）：**不准把萃取結果寫回原稿自己身上。**
	// 舊制的落點是 `system-dev/wiki/cards/arcrun-<頁名>.md`，而 `MarkName` 是冪等的
	// ⇒ 原稿本來就住在那裡、名字本來就帶前綴時（leo 的 9 張現成卡正是這一種），
	// 算出來的目的地**就是原稿自己**。真寫下去＝原稿被自己的摘要蓋掉（safeWriteCard
	// 會留一份 `.bak-*`，但下一輪內容又變了 ⇒ 每輪重萃、每輪燒一次額度）。
	// 這條路只在**舊雲端**（回 `card` 而不是 `output`）才走得到，所以平常撞不到；
	// #180 讓 `system-dev/` 收得到之後就撞得到了。誠實報錯，不要靜默略過。
	if cardRel == filepath.ToSlash(relPath) {
		return nil, fmt.Errorf("這份檔案本身就在卡片產物區、而且已經帶著我們的標記（%s）"+
			"——整理它會蓋掉它自己。請把它移到別的資料夾，或更新你的知識庫到新版", relPath)
	}
	dest := filepath.Join(absRoot, filepath.FromSlash(cardRel))
	if err := safeWriteCard(absRoot, dest, []byte(card)); err != nil {
		return nil, err
	}
	return []string{cardRel}, nil
}

// callWorkersAIExtract 對雲端 /portal/daemon/extract 打一發，回傳
// （新雲端的）模型原文 output 與（舊雲端的）legacy card——兩者至多一個非空。
// #121：這條路不經 postJSON，所以在這裡自己把結果記進路由退避。
// 抽成獨立函式是為了讓「一發」與「大檔分段各打一發」（extract_resume.go）
// 共用完全同一段連線／記帳／解析邏輯，不會有第二份漂移的實作。
// client 可傳入不同逾時的 *http.Client（分段大檔的逾時要跟段落大小一起設定，見 chunkCallTimeout）。
//
// 🔴 inkstone/Arcrun#299：請求不再帶 `prompt`（整段指示），改帶 `prompt_table`＋`kinds`＋`hints`——
// 指示住雲端那張表。撞到 #299 之前的舊雲端（不認得 prompt_table）時，它會走 legacy 路回 `card`，
// 下面照舊 fallback 落 legacy 卡（不斷炊）；請先更新雲端再發這版小幫手。
func callWorkersAIExtract(client *http.Client, url, apiKey, pageName, text string, tr extractTableRequest, retry bool) (output, legacyCard string, err error) {
	if _, old := oldCloudURLs.Load(url); old {
		return postWorkersAIExtract(client, url, apiKey, retry, map[string]any{
			"page_name": pageName, "text": text, "prompt": wikiExtractPrompt(pageName, text),
		})
	}
	output, legacyCard, err = postWorkersAIExtract(client, url, apiKey, retry, map[string]any{
		"page_name":    pageName,
		"text":         text,
		"prompt_table": extractPromptTable,
		"kinds":        tr.Kinds,
		"hints":        tr.Hints,
	})
	// 舊雲端不認得 prompt_table ⇒ 走 legacy 路回 card（沒有 output）。
	// 記下它是舊的，這一段改用 prompt 重打一次（舊雲端回 output，卡片形狀與 0.18.90 相同）。
	if err == nil && strings.TrimSpace(output) == "" && strings.TrimSpace(legacyCard) != "" {
		oldCloudURLs.Store(url, true)
		return postWorkersAIExtract(client, url, apiKey, retry, map[string]any{
			"page_name": pageName, "text": text, "prompt": wikiExtractPrompt(pageName, text),
		})
	}
	return output, legacyCard, err
}

func postWorkersAIExtract(client *http.Client, url, apiKey string, retry bool, payload map[string]any) (output, legacyCard string, err error) {
	reqBody, _ := json.Marshal(payload)

	req, err := http.NewRequest(http.MethodPost, url, bytes.NewReader(reqBody))
	if err != nil {
		return "", "", err
	}
	req.Header.Set("Content-Type", "application/json")
	SetCypherAuth(req, apiKey)

	// #458：唯一的上限是保險 syncWaitCap（context），不是「N 秒就放手」。
	// 連地端時連這道保險也不套（leo 2026-12-24：只要遇到地端，就不 apply 雲端的時間限制）。
	ctx, cancel := ctxForCloudCall(url, syncWaitCap)
	defer cancel()
	req = req.WithContext(ctx)
	started := time.Now()
	logName, _ := payload["page_name"].(string)

	resp, err := client.Do(req)
	local := cloudIsLocal(url)
	if err != nil {
		evLog("萃取請求「%s」：沒有拿到回應，等了 %s，原因：%s（連地端：%v）", logName, evSec(time.Since(started)), evErr(err), local)
		// 🔴 #458：等到逾時＝模型回得太慢，不是這條路壞了 ⇒ 不進路由退避的帳
		// （進了的話，連續 4 份慢檔就讓整條萃取路停手，畫面還會講「避免把雲端額度用光」）。
		if !isStallError(err) {
			// 等很久之後才被切斷＝雲端同步入口上限，不是這條路壞了，也不進退避的帳。
			if waited := time.Since(started); !local && waited >= cloudCutMinWait && !isLocalNetworkErr(err) {
				return "", "", &cloudCutErr{waited: waited, cause: err}
			}
			cloudRoutes.record(url, directNow(), 0, err, retry) // #121
		}
		return "", "", cloudCallErr(err)
	}
	defer resp.Body.Close()
	evLog("萃取請求「%s」：雲端回應 HTTP %d，等了 %s", logName, resp.StatusCode, evSec(time.Since(started)))
	if waited := time.Since(started); !local && waited >= cloudCutMinWait && isGatewayTimeoutStatus(resp.StatusCode) {
		return "", "", &cloudCutErr{waited: waited, cause: fmt.Errorf("HTTP %d", resp.StatusCode)}
	}
	cloudRoutes.record(url, directNow(), resp.StatusCode, nil, retry) // #121：5xx／429 記失敗，2xx 歸零
	bodyStarted := time.Now()
	body, rerr := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	evLog("萃取請求「%s」：回應內容讀完，%d 位元組，讀內容花了 %s（從送出算起共 %s），讀取錯誤：%s",
		logName, len(body), evSec(time.Since(bodyStarted)), evSec(time.Since(started)), evErr(rerr))

	if resp.StatusCode == http.StatusNotFound {
		// 舊實例還沒有這條 route ⇒ 講人話，別讓用戶看到裸 404
		return "", "", fmt.Errorf("你的知識庫還是舊版（沒有雲端萃取功能）⇒ 請到 portal 按「立即更新」重裝一次")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var e struct {
			Error         string `json:"error"`
			Code          string `json:"code"`           // 引擎的明確代碼：output_length＝模型把輸出額度用光（#506）
			ContextTokens int    `json:"context_tokens"` // 引擎讀到的模型實際 context（#526／#495）；沒有就是 0
			// #506 診斷：壞的種類、finish_reason、回答長度、輸出 token、錯誤位置前後各 200 字。
			// 只進本機 app.log（evLog），不進卡、不回傳給使用者畫面。
			Diag *struct {
				Kind         string `json:"kind"`
				FinishReason string `json:"finish_reason"`
				AnswerLength int    `json:"answer_length"`
				OutputTokens *int   `json:"output_tokens"`
				ErrorOffset  int    `json:"error_offset"`
				Snippet      string `json:"snippet"`
			} `json:"diag"`
		}
		_ = json.Unmarshal(body, &e)
		rememberExtractContext(url, e.ContextTokens)
		if e.Diag != nil {
			tok := "unknown"
			if e.Diag.OutputTokens != nil {
				tok = fmt.Sprintf("%d", *e.Diag.OutputTokens)
			}
			evLog("萃取診斷 kind=%s finish_reason=%s 回答長度=%d 輸出token=%s 錯誤位置=%d 前後200字=%q",
				e.Diag.Kind, e.Diag.FinishReason, e.Diag.AnswerLength, tok, e.Diag.ErrorOffset, e.Diag.Snippet)
		}
		if e.Error != "" {
			if e.Code != "" {
				return "", "", fmt.Errorf("雲端萃取失敗（HTTP %d）：%s [code=%s]", resp.StatusCode, e.Error, e.Code)
			}
			return "", "", fmt.Errorf("雲端萃取失敗（HTTP %d）：%s", resp.StatusCode, e.Error)
		}
		return "", "", fmt.Errorf("雲端萃取失敗（HTTP %d）：%.200s", resp.StatusCode, string(body))
	}

	var parsed struct {
		Success bool   `json:"success"`
		Card    string `json:"card"`
		Output  string `json:"output"` // #134：新雲端在 prompt 模式回模型原文
		Error   string `json:"error"`
		// #506：引擎修過 JSON 語法／模型停筆原因（舊引擎沒有這兩欄，忽略即可）
		JSONRepaired bool   `json:"json_repaired"`
		FinishReason string `json:"finish_reason"`
		// 引擎讀到的模型實際 context（#526／#495）：段長照它算；舊引擎不回，維持保守預設。
		ContextTokens int `json:"context_tokens"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return "", "", fmt.Errorf("雲端回應解析失敗：%w", err)
	}
	rememberExtractContext(url, parsed.ContextTokens)
	if parsed.JSONRepaired {
		evLog("萃取診斷 kind=json_repaired finish_reason=%s 回答長度=%d（引擎修好 JSON 語法後回成功）", parsed.FinishReason, len(parsed.Output))
	}
	if !parsed.Success || (strings.TrimSpace(parsed.Card) == "" && strings.TrimSpace(parsed.Output) == "") {
		if parsed.Error != "" {
			return "", "", fmt.Errorf("雲端萃取失敗：%s", parsed.Error)
		}
		return "", "", fmt.Errorf("雲端沒有回傳卡片內容")
	}
	return parsed.Output, parsed.Card, nil
}

// withPendingImagePages：圖片頁這輪沒讀完（名額用完）時，把「成功」改回 *extractInProgress——
// 這輪讀到的內容照樣落卡上雲，但檔案不算讀完（direct.go 不蓋「已送達」章、不記失敗），
// 下一輪 Scan 自然再補一發，從本機讀圖快取接著讀剩下的頁（inkstone/arcrun-rag#444）。
// 已經是 *extractInProgress（文字分段也沒讀完）就保留它，文字那邊本來就會再來一輪。
func withPendingImagePages(cards []string, err error, pending, total int) ([]string, error) {
	if pending <= 0 {
		return cards, err
	}
	if err != nil {
		return cards, err // 失敗或文字分段續讀中：本來就會再來，不改
	}
	done := total - pending
	pct := 0
	if total > 0 {
		pct = done * 100 / total
	}
	return cards, &extractInProgress{
		Cards: cards, Done: done, Total: total, Percent: pct,
		note: fmt.Sprintf("這份檔有 %d 頁圖片，這一輪讀了 %d 頁，剩下 %d 頁之後幾輪接著讀（已讀的不會重讀）", total, done, pending),
	}
}
