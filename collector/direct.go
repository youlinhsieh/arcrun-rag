// direct.go — daemon「直送萃取、無 R2」同步模式（SDD ingest-hash-trigger task 11）。
//
// 既有 sync 走 collector → R2 → rag_ingest（需 R2 bucket＝綁卡）。direct 模式繞開 R2/Gitea：
// 監看資料夾 → 偵測新增/改動檔（沿用 Scan 的 hash 差異偵測）→ 讀檔內容 inline POST 進實例的
// rag_ingest_direct workflow（LLM 萃卡 → 機械切塊 → 寫 kbdb，全在 Arcrun workflow 裡完成）。
// 刪檔 → 把 removed 事件（collector-trigger.v1）POST 進實例的 rag_ingest workflow removed 分支
// （只按 page_name 讀 kbdb blocks 並標 deprecated，不碰 R2）。
//
// dogfooding（D29 daemon 薄殼豁免）：本檔只做「監看／讀檔／算 hash／HTTP POST」——原生 Go。
// 萃取／切塊／RAG 一律在實例 workflow，daemon 內零 LLM/切塊邏輯。
//
// 用法：
//
//	collector direct --config <config.json> [--once] [--dry-run]
//
// --once：掃一輪就退出（測試/cron 用）；預設常駐輪詢（poll_interval_sec）。
// --dry-run：只列出會送出的動作，不 POST、不寫 manifest。
//
// 跨平台：純 stdlib、輪詢式偵測（不依賴 fsnotify）＝零 CGo，darwin/arm64、windows/amd64 直接交叉編譯。
package collector

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// AccountConfig 單一帳號的連線設定（t104 多帳號同時看守）。
// 每個帳號代表一個 Arcrun 知識庫實例；Extractor/Manifest 等機器層級設定住在 DirectConfig 頂層。
// t126：Extractor 支援帳號層覆蓋——帳號有值時優先，空值繼承機器層。
// 🔴 inkstone/arcrun-rag#58：帳號層的 gemini_api_key／llm_model 欄位已拔除（萃取一律走
// 自己雲端實例的 AI，不再有任何第三方 LLM 金鑰）；舊 config 裡殘留的明碼由
// LoadDirectConfig 讀到時抹掉並回寫檔案。
type AccountConfig struct {
	InstanceName string `json:"instance_name,omitempty"`
	Email        string `json:"email,omitempty"`
	CypherURL    string `json:"cypher_url"`
	Namespace    string `json:"namespace"`
	APIKey       string `json:"api_key,omitempty"`
	// KbdbKey＝打雲端要帶的 Bearer 憑證（inkstone/arcrun-rag#334）。連線精靈
	// `POST /portal/daemon/config` 回的 `config.kbdb_key`；舊版精靈連的帳號沒有這欄
	// （相容期內只帶租戶名照通，重新連線一次就補上）。見 cypherauth.go。
	KbdbKey      string            `json:"kbdb_key,omitempty"`
	WatchFolders []string          `json:"watch_folders,omitempty"` // 此帳號看守的資料夾（多根）
	Libraries    map[string]string `json:"libraries,omitempty"`     // 資料夾→庫對映（t52）
	// RetiringFolders＝使用者已經按下「移除並收回雲端資料」、但雲端還沒撤乾淨的資料夾
	// （arcrun-rag#46）。**App 是唯一寫入者**：它把路徑從 WatchFolders 搬到這裡；
	// collector 只讀，撤乾淨後在 status.json 把該根標成 done，由 App 負責清掉這一筆。
	// 一個寫入者＝不會有兩個行程互相蓋掉對方的設定。
	RetiringFolders []string `json:"retiring_folders,omitempty"`
	// t126：每帳號獨立的萃取設定（空值繼承 DirectConfig 頂層）
	Extractor string `json:"extractor,omitempty"`
}

// DirectConfig 是 direct 模式的設定檔（JSON）。設定只走檔案/環境，不落 code。
type DirectConfig struct {
	// t104：多帳號清單（新制）。有值時頂層連線欄位僅保留讀取相容——
	// 啟動時若無 Accounts 但有舊的頂層 CypherURL，LoadDirectConfig 自動包成 Accounts[0]。
	Accounts     []AccountConfig `json:"accounts,omitempty"`
	WatchFolder  string          `json:"watch_folder,omitempty"`  // 監看的知識資料夾（單數舊制；與 watch_folders 至少填一）
	WatchFolders []string        `json:"watch_folders,omitempty"` // 監看的知識資料夾清單（daemon-beta task 1 多資料夾）
	// RetiringFolders＝舊制（單帳號）的「移除並收回中」清單；新制走 Accounts[].RetiringFolders。
	RetiringFolders []string `json:"retiring_folders,omitempty"`
	Manifest        string   `json:"manifest"`                // manifest JSON 路徑（必填；多資料夾時為基底名，每根一份帶尾碼）
	CypherURL       string   `json:"cypher_url,omitempty"`    // 實例 cypher base（舊制；新制走 Accounts）
	Namespace       string   `json:"namespace,omitempty"`     // 租戶 namespace（舊制；新制走 Accounts）
	APIKey          string   `json:"api_key,omitempty"`       // X-Arcrun-API-Key（舊制）
	KbdbKey         string   `json:"kbdb_key,omitempty"`      // Bearer 憑證（舊制；新制走 Accounts[].KbdbKey）
	Email           string   `json:"email,omitempty"`         // 實例主身分（舊制）
	InstanceName    string   `json:"instance_name,omitempty"` // 暱稱（舊制）
	Library         string   `json:"library"`                 // 藏書地圖歸庫鍵（空＝kb；per-folder 未指定時的後備）
	// t52：每個看守資料夾對應自己的庫（key＝絕對路徑，value＝庫名）；新制走 AccountConfig.Libraries。
	Libraries map[string]string `json:"libraries,omitempty"`
	IngestWF  string            `json:"ingest_workflow"`  // 直送萃取 workflow 名（空＝rag_ingest_direct）
	RemovedWF string            `json:"removed_workflow"` // 下架 workflow 名（空＝rag_takedown_direct）
	// —— 四步定稿（daemon-beta t3/t4/t6）：本地萃卡模式 ——
	// 🔴 inkstone/arcrun-rag#58（leo 2026-10-01）：萃取 AI 一律在雲端
	// （CF 雲＝Workers AI、企業私有雲＝Ollama，同一條路），小幫手只轉發。
	// 唯一合法值＝"workers-ai"；舊值 gemma／claude 讀進來一律當 workers-ai 並回寫。
	Extractor string `json:"extractor,omitempty"`
	// ExtractorExplicit：舊版「使用者主動選過引擎」旗標。引擎不再可選，保留欄位只為讀得進舊 config。
	ExtractorExplicit bool   `json:"extractor_explicit,omitempty"`
	ClaudeBin         string `json:"claude_bin,omitempty"`           // claude 執行檔（空＝PATH 找 claude）
	CardIngestWF      string `json:"card_ingest_workflow,omitempty"` // 收卡 workflow（空＝rag_ingest_card）
	// inkstone/arcrun-rag#296：敘述類原稿先切段進向量層、不先萃成卡（見 passages.go）。
	// NarrativeRoute＝""或"cards"＝預設 LLM Wiki（每份都萃卡，原文段落也送）／"passages"＝問到才整理（只送原文段落，#487 第 84 則）。
	// CriticalFolders＝被管理者宣告為關鍵的資料夾（絕對路徑或相對監看根），照舊預先編譯。
	// PassageIngestWF＝收段落的 workflow 名（空＝rag_ingest_passages）。
	NarrativeRoute  string   `json:"narrative_route,omitempty"`
	CriticalFolders []string `json:"critical_folders,omitempty"`
	PassageIngestWF string   `json:"passage_ingest_workflow,omitempty"`
	PollSec         int      `json:"poll_interval_sec"`           // 輪詢間隔秒（空/0＝5）
	IdlePollMaxSec  int      `json:"idle_poll_max_sec,omitempty"` // 連續沒事做時輪詢間隔的上限秒（空/0＝60）
	MaxRemoved      float64  `json:"max_removed_ratio"`           // 大量刪除防呆門檻（空/0＝0.4）
	// MaxEventsPerRun（2026-08-07 pacing task）：單輪最多處理幾個 added/modified/renamed/
	// removed 事件，空/0＝DefaultMaxEventsPerRun。存在理由：巨量積壓（實據 27,164 檔）
	// 不該一輪湧完——搭配節流間隔＋新檔優先排序，讓積壓慢慢消化，不擋今天剛寫的新檔。
	MaxEventsPerRun int `json:"max_events_per_run,omitempty"`
	// FileConcurrency（inkstone/Arcrun#297）：同一個帳號、同一個資料夾內同時處理幾份檔，
	// 空/0＝defaultFileConcurrency（4），硬上限 hardMaxFileConcurrency（8）；省電模式固定 1。
	// 並行數會依雲端反應自動收斂，見 filelane.go。
	FileConcurrency int `json:"file_concurrency,omitempty"`

	// ForceSync＝這一輪是使用者按「立刻同步」觸發的（t195）。
	// 為真時忽略失敗退避與次數上限，一律重送——**人明確要求時不該被機器的退避擋住**。
	// 不寫進 config.json（`json:"-"`）：它是單次執行旗標，不是使用者設定。
	ForceSync bool `json:"-"`

	// SaverMode＝這個帳號的雲端電量進了省電（剩 10% 以下，雲端 battery.saver）——
	// 單輪少送、放慢節奏、延後補送（inkstone/arcrun-rag#240 c18058，見 battery.go）。
	// 單次執行旗標，每輪由 RunDirectOnce 依雲端電量重設；使用者按「立刻同步」時不省電。
	SaverMode bool `json:"-"`

	// CloudVersion＝這一輪這個帳號的雲端版本（/health 的 bundle_version，查不到時沿用上一輪）。
	// 單次執行資訊，不寫進 config.json。給逐檔退避判斷「舊雲端造成的暫停該不該再試」（#196）。
	CloudVersion string `json:"-"`

	// B2 萃取品質檢查（daemon 端 lint，草案 §3 第一層；分支 work/b2-quality-lint-0726 移入，
	// 2026-08-09 重新接到現行 direct.go——原分支落後 main 130 筆，不能硬併，見
	// wiki status.md:1570-1573）：extractor 模式萃完、POST 前跑。
	// LintStrict＝軟項也擋（測試/CI）；預設 false＝硬缺拒收、軟項照送標 quality:low。
	// CLI `--strict` 會覆蓋成 true。
	LintStrict bool `json:"lint_strict,omitempty"`

	// MachineLabel＝這台機器要在雲端顯示成什麼名字（`inkstone/mira#6`，leo 2026-08-18）。
	// 空＝用 machine.json 鑄好的可讀 ID（`youlinhsieh@Leo-MBA`）。
	// leo：「他再自己去改『教育部 Leo 的 Mac』」——改的是**這一格**，機器 ID 不動，
	// 所以改名不會讓庫裡憑空多出一台機器。
	MachineLabel string `json:"machine_label,omitempty"`

	// guard＝這一輪的「等待閘」（見 stallguard.go）。RunDirectOnce 每輪換一份新的；
	// makeAccountSubConfig 的 `sub := *c` 會把這個**指標**一起帶過去，所以同一輪的
	// 所有帳號、所有資料夾共用同一份紀錄——斷路器要跨得了資料夾才擋得住「一發卡住
	// 就整輪停擺」。不落 config 檔（它是這一次執行的狀態，不是使用者設定）。
	guard *roundGuard

	// machine＝解析好的機器身分快取（不落 config 檔：ID 的家是 machine.json，
	// 這裡只是這一輪的記憶體副本。makeAccountSubConfig 的 `sub := *c` 會一起複製，
	// 所以多帳號同一輪只解析一次、每個帳號送出的值必然一致）。
	machine *MachineIdentity
}

// machineIdentity 回這台機器的身分（第一次呼叫時解析並鑄檔，之後讀快取）。
//
// 身分檔跟著 manifest 放（實務上＝~/.arcrun-rag/）：那是本 daemon 既有的狀態目錄，
// 不另立第二個狀態位置。
func (c *DirectConfig) machineIdentity() MachineIdentity {
	if c.machine != nil {
		return *c.machine
	}
	stateDir := "" // 空＝不落檔（沒設 manifest 的臨時 config 不該把身分檔亂寫進工作目錄）
	if strings.TrimSpace(c.Manifest) != "" {
		stateDir = filepath.Dir(expandHome(c.Manifest))
	}
	id := ResolveMachine(stateDir, c.MachineLabel)
	c.machine = &id
	return id
}

// librarySlug 把資料夾名轉成合法庫名（A-Za-z0-9_-；中文等非 ASCII 轉為底線分段）。
// 空結果（如純中文名）回 ""，由 libraryFor 改生路徑穩定雜湊鍵（t89）。
func librarySlug(folder string) string {
	base := filepath.Base(strings.TrimRight(folder, string(filepath.Separator)))
	var b strings.Builder
	lastUnderscore := false
	for _, r := range base {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_':
			b.WriteRune(r)
			lastUnderscore = false
		case r >= 'A' && r <= 'Z':
			b.WriteRune(r + 32) // 統一小寫（庫名大小寫不敏感比對較不易出錯）
			lastUnderscore = false
		default:
			if !lastUnderscore && b.Len() > 0 {
				b.WriteRune('_')
				lastUnderscore = true
			}
		}
	}
	return strings.Trim(b.String(), "_")
}

// libraryFor 決定某個看守資料夾的資料該蓋哪個庫章（t52）。
// 優先序：config.Libraries 明列 > 資料夾名 slug > 路徑穩定雜湊鍵（t89）。
//
// t89（leo 2026-07-28 實測）：純中文資料夾名（如「官方總圖」）slug 後為空字串，
// 若退到 c.Library/"kb"，兩個不同純中文資料夾會塌縮進同一個庫（靜默混庫）。
// 後端庫名鍵限 A-Za-z0-9_-（Arcrun KBDB 約束），故改生 lib_+sha256(絕對路徑) 前 6 hex——
// 路徑穩定所以鍵穩定；兩個不同路徑必然不同鍵。
func (c *DirectConfig) libraryFor(absRoot string) string {
	if c.Libraries != nil {
		if lib, ok := c.Libraries[absRoot]; ok && strings.TrimSpace(lib) != "" {
			return strings.TrimSpace(lib)
		}
	}
	if slug := librarySlug(absRoot); slug != "" {
		return slug
	}
	sum := sha256.Sum256([]byte(absRoot))
	return "lib_" + hex.EncodeToString(sum[:3])
}

// expandHome 把開頭的 `~/`（或單獨的 `~`）展開成使用者家目錄的絕對路徑。
//
// t39（07-24 安裝器實案）：成功頁下載的 config.json 把 manifest 寫成 `~/.arcrun-rag/manifest.json`——
// 那是給人看的寫法，**Go 不會展開波浪號**，os.ReadFile 會去找一個字面上叫 "~" 的資料夾。
// 修在 daemon 端而不是前端：用戶自己手打 config、或把設定搬到別台機器時，`~/` 都該會動；
// 前端也拿不到用戶的家目錄。展開失敗（拿不到家目錄）就原樣返回，讓後續錯誤照常誠實浮現。
func expandHome(p string) string {
	if p != "~" && !strings.HasPrefix(p, "~/") {
		return p
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return p
	}
	if p == "~" {
		return home
	}
	return filepath.Join(home, strings.TrimPrefix(p, "~/"))
}

// LoadDirectConfig 讀設定檔並補預設值 + 基本驗證。
// t104 向後相容遷移：若無 Accounts 但有舊的頂層 CypherURL，自動包成 Accounts[0]（記憶體遷移；
// 磁碟回寫由呼叫端在合適時機（如 saveDirectConfig）完成）。
func LoadDirectConfig(path string) (*DirectConfig, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("讀 config 失敗：%w", err)
	}
	var c DirectConfig
	if err := json.Unmarshal(data, &c); err != nil {
		return nil, fmt.Errorf("config JSON 解析失敗：%w", err)
	}
	// t39：路徑欄位一律展開 `~/`（先展開才能正確計算 Folders()）
	c.Manifest = expandHome(c.Manifest)
	c.WatchFolder = expandHome(c.WatchFolder)
	for i, p := range c.WatchFolders {
		c.WatchFolders[i] = expandHome(p)
	}
	for i := range c.Accounts {
		for j, p := range c.Accounts[i].WatchFolders {
			c.Accounts[i].WatchFolders[j] = expandHome(p)
		}
		// arcrun-rag#46：待撤資料夾同樣要展開 `~/`——它與 WatchFolders 是同一種東西
		// （使用者選的路徑），漏掉這裡就會去找一個字面上叫 "~" 的資料夾（t39 那個病）。
		for j, p := range c.Accounts[i].RetiringFolders {
			c.Accounts[i].RetiringFolders[j] = expandHome(p)
		}
	}

	// t104：舊格式遷移——頂層 CypherURL → Accounts[0]（冪等：有 Accounts 就跳過）
	if len(c.Accounts) == 0 && c.CypherURL != "" {
		c.Accounts = []AccountConfig{{
			InstanceName: c.InstanceName,
			Email:        c.Email,
			CypherURL:    c.CypherURL,
			Namespace:    c.Namespace,
			APIKey:       c.APIKey,
			KbdbKey:      c.KbdbKey,
			Libraries:    c.Libraries,
			WatchFolders: c.Folders(), // 正規化後的監看清單
			// arcrun-rag#46：待撤清單也要一起遷過來。漏掉這裡＝舊制使用者的
			// retiring_folders 停在頂層、而 makeAccountSubConfig 會用帳號層覆蓋掉它
			// ⇒ 撤除永遠不會發生，而且**沒有任何錯誤訊息**（同 t149 的形狀）。
			RetiringFolders: c.RetiringRoots(),
		}}
	}

	// 🔴 inkstone/arcrun-rag#58（leo 2026-10-01：「現在 WorkersAI 如何做，未來企業 Ollama 走
	// 同一條路，員工不用想要怎麼設置，是公司的事」）：
	// 萃取 AI 一律在雲端，小幫手不再持有任何第三方 LLM 金鑰。
	// 舊 config 兩件事要抹掉並**回寫檔案**（只改記憶體不算——托盤是另一個行程，自己讀同一份檔，
	// 而明碼金鑰的問題正是「它躺在檔案裡」）：
	//	① 頂層與每個帳號的 gemini_api_key／llm_model（含 raw JSON 裡的未知欄位）
	//	② extractor 殘留 gemma／claude／其他舊值 ⇒ workers-ai
	// 冪等：抹完即與新版一致，重跑不再改動。
	migrated := scrubLegacyLLMFields(data)
	if normalizeExtractorValue(&c.Extractor) {
		migrated = true
	}
	for i := range c.Accounts {
		if normalizeExtractorValue(&c.Accounts[i].Extractor) {
			migrated = true
		}
	}
	if !c.ExtractorExplicit && strings.TrimSpace(c.Extractor) != "" && c.Extractor != "workers-ai" {
		c.Extractor = "workers-ai"
		migrated = true
	}

	// t126 遷移：頂層 extractor 複製到每個沒有值的帳號（冪等；帳號已有值不覆蓋）。
	for i := range c.Accounts {
		if strings.TrimSpace(c.Accounts[i].Extractor) == "" && strings.TrimSpace(c.Extractor) != "" {
			c.Accounts[i].Extractor = c.Extractor
		}
	}

	// 驗證
	var missing []string
	if c.Manifest == "" {
		missing = append(missing, "manifest")
	}
	if len(c.Accounts) == 0 {
		missing = append(missing, "accounts（或 cypher_url 連線設定）")
	}
	for i, acc := range c.Accounts {
		if acc.CypherURL == "" {
			missing = append(missing, fmt.Sprintf("accounts[%d] 缺 cypher_url", i))
		}
		if acc.Namespace == "" {
			missing = append(missing, fmt.Sprintf("accounts[%d] 缺 namespace", i))
		}
	}
	if len(missing) > 0 {
		return nil, fmt.Errorf("config 缺必填欄位：%s", strings.Join(missing, ", "))
	}

	// 🔴 t182：把抹除**寫回檔案**（leo：「新版裝上就要檢查……就要抹除改成用 Workers AI」）。
	// 只改記憶體不算抹除——托盤是**另一個行程**、自己讀同一份 config.json，
	// 不寫回去它就繼續念舊值，畫面與實際行為又脫鉤（t178 那個病）。
	// 放在驗證通過之後：確定這份 config 是好的才回寫，不把半殘結構蓋掉使用者的檔。
	// 寫失敗不擋啟動（唯讀目錄等）——記憶體裡已是 workers-ai，這輪行為仍正確。
	if migrated {
		if err := saveDirectConfig(path, &c); err != nil {
			fmt.Fprintf(os.Stderr, "⚠ 舊設定已改用雲端 AI，但寫回 config 失敗（不影響本次執行；"+
				"檔案裡的舊金鑰還在，請手動刪掉 gemini_api_key）：%v\n", err)
		}
	}

	// 🔴 inkstone/arcrun-rag#240（c18055）：某帳號的 api_key 若是「另一個帳號的 namespace」，
	// 就是串號（舊托盤 addOrUpdateAccount 換實例時只改 namespace、不改 api_key）。
	// 判準保守：只動「等於別的帳號 namespace」的，不碰自訂 key；修好要回寫檔案。
	if healAccountKeyCrossover(c.Accounts) {
		if err := saveDirectConfig(path, &c); err != nil {
			fmt.Fprintf(os.Stderr, "⚠ 偵測到帳號 api_key 串號並已在記憶體修正，但寫回 config 失敗：%v\n", err)
		}
	}

	// 補各帳號預設值
	for i := range c.Accounts {
		if c.Accounts[i].APIKey == "" {
			c.Accounts[i].APIKey = c.Accounts[i].Namespace
		}
		c.Accounts[i].CypherURL = strings.TrimSuffix(c.Accounts[i].CypherURL, "/")
	}
	// 頂層後備值（舊制相容或被 makeAccountSubConfig 繼承）
	if c.APIKey == "" {
		c.APIKey = c.Namespace
	}
	if c.Library == "" {
		c.Library = "kb"
	}
	if c.IngestWF == "" {
		c.IngestWF = "rag_ingest_direct"
	}
	if c.RemovedWF == "" {
		c.RemovedWF = "rag_takedown_direct"
	}
	if c.CardIngestWF == "" {
		c.CardIngestWF = "rag_ingest_card"
	}
	// gemma／claude 已在上面正規化成 workers-ai；走到這裡還不是合法值＝手寫錯字，誠實報錯。
	if c.Extractor != "" && c.Extractor != "workers-ai" {
		return nil, fmt.Errorf("extractor 只能是 workers-ai（或留空走預設），got %q", c.Extractor)
	}
	if c.PollSec <= 0 {
		c.PollSec = 5
	}
	if c.MaxRemoved <= 0 {
		c.MaxRemoved = DefaultMaxRemovedRatio
	}
	if c.CypherURL != "" {
		c.CypherURL = strings.TrimSuffix(c.CypherURL, "/")
	}
	registerAccountKeys(&c) // #334：打雲端帶 Bearer 憑證（見 cypherauth.go）
	return &c, nil
}

// Folders 回傳監看根清單（正規化：單數舊制併入、去重、保序）。
func (c *DirectConfig) Folders() []string {
	seen := map[string]bool{}
	var out []string
	add := func(p string) {
		if p == "" || seen[p] {
			return
		}
		seen[p] = true
		out = append(out, p)
	}
	add(c.WatchFolder)
	for _, p := range c.WatchFolders {
		add(p)
	}
	// t149（2026-07-29 leo 實測揪出）：**多帳號的看守資料夾在 Accounts[].WatchFolders**，
	// 先前只讀頂層 ⇒ 只在 accounts[] 設定的用戶，Folders() 回 nil ⇒ 掃描清單空 ⇒
	// 按「立刻同步」毫無反應、log 顯示 "folders": null、results: []（leo 就是這樣卡住的）。
	// 頂層是舊制（單帳號）；新制多帳號一律走 Accounts ⇒ 兩邊都要收。
	for _, a := range c.Accounts {
		for _, p := range a.WatchFolders {
			add(expandHome(p))
		}
	}
	return out
}

// RetiringRoots 回傳「已移除、雲端撤除進行中」的根清單（arcrun-rag#46）。
// 正規化方式與 Folders() 一致（頂層舊制＋Accounts 新制、去重、保序）——刻意照抄
// 而不是只讀 Accounts：t149 的病就是「只讀了其中一層」，一整個新制設定被靜默忽略。
func (c *DirectConfig) RetiringRoots() []string {
	seen := map[string]bool{}
	var out []string
	add := func(p string) {
		if p == "" || seen[p] {
			return
		}
		seen[p] = true
		out = append(out, p)
	}
	for _, p := range c.RetiringFolders {
		add(expandHome(p))
	}
	for _, a := range c.Accounts {
		for _, p := range a.RetiringFolders {
			add(expandHome(p))
		}
	}
	return out
}

// instanceHostOf extracts the host from a CypherURL to use as a per-instance
// distinguisher in manifest paths (t86b). Falls back to the full URL if parsing fails.
func instanceHostOf(cypherURL string) string {
	u, err := url.Parse(cypherURL)
	if err != nil || u.Host == "" {
		return cypherURL
	}
	return u.Host
}

// manifestPathFor 回傳某根的 manifest 路徑。
// t86b：雜湊改為 sha256(instanceHost + "\n" + absRoot)，讓每個（實例, 資料夾）組合對應
// 獨立帳本——換知識庫實例後同資料夾不再重用舊帳本，避免「全部視為已同步」靜默跳過。
// 舊格式遷移見 migrateManifestIfNeeded：啟動/掃描時若新名不存在但舊名存在則 rename 過來。
func (c *DirectConfig) manifestPathFor(absRoot string) string {
	host := instanceHostOf(c.CypherURL)
	sum := sha256.Sum256([]byte(host + "\n" + absRoot))
	ext := filepath.Ext(c.Manifest)
	return strings.TrimSuffix(c.Manifest, ext) + "-" + hex.EncodeToString(sum[:4]) + ext
}

// oldManifestPaths 回傳 t86b 之前版本對同一個 absRoot 會產生的 manifest 路徑，
// 供遷移時確認是否有舊帳本需要搬移。
// 優先序：①舊多根（只含路徑雜湊）→ ②舊單根（直用 cfg.Manifest）。
func (c *DirectConfig) oldManifestPaths(absRoot string) []string {
	ext := filepath.Ext(c.Manifest)
	base := strings.TrimSuffix(c.Manifest, ext)
	// 舊多根公式：sha256(absRoot only)
	sumPathOnly := sha256.Sum256([]byte(absRoot))
	pathOnlyPath := base + "-" + hex.EncodeToString(sumPathOnly[:4]) + ext
	// 舊單根公式：直用 cfg.Manifest
	return []string{pathOnlyPath, c.Manifest}
}

// migrateManifestIfNeeded 在 newPath 不存在時，把最先找到的舊格式 manifest rename 過來。
// 一次性、冪等：newPath 已存在時直接 return；rename 失敗靜默忽略（最多這一輪重傳，不影響正確性）。
func (c *DirectConfig) migrateManifestIfNeeded(absRoot, newPath string) {
	if _, err := os.Stat(newPath); err == nil {
		return // 新路徑已存在，無需遷移
	}
	for _, oldPath := range c.oldManifestPaths(absRoot) {
		if oldPath == newPath {
			continue
		}
		if _, err := os.Stat(oldPath); err == nil {
			_ = os.Rename(oldPath, newPath)
			return
		}
	}
}

// directHTTP 是 direct 模式共用的 HTTP client。
//
// 🔴 這把 Timeout 是**最後一道**保險，不是每一發的上限（`inkstone/arcrun-rag#153`）：
// 真正生效的上限由呼叫端的 callStep 帶進 context（見 stallguard.go），因為
// 「送一份筆記」跟「請雲端同步跑完 AI 萃取」本來就不該共用同一個數字。
var directHTTP = &http.Client{Timeout: 300 * time.Second}

// triggerURL 組出 named-webhook 觸發完整 URL。
func (c *DirectConfig) triggerURL(workflow string) string {
	return fmt.Sprintf("%s/webhooks/named/%s/%s/trigger", c.CypherURL, c.Namespace, workflow)
}

// folderTreeURL 組出「回報資料夾樹」的端點（InkStoneCo#44 線 A）。
//
// 🔴 為什麼不是 named-webhook（也就是不做成一條 workflow）：這件事是**登記**，
// 不是知識萃取——它寫的是 portal 的登記簿（庫目錄＋資料夾節點），與
// `/portal/daemon/extract`（extract_workersai.go:86）、`/portal/daemon/libraries`
// 同一族、同一把 `X-Arcrun-API-Key`。做成 workflow 會為了「把結構化資料寫進登記簿」
// 在 workflow 裡塞一串 code 節點，那正是「表面走 Arcrun、實際整段寫 JS」的腹語術。
func (c *DirectConfig) folderTreeURL() string {
	return c.CypherURL + "/portal/daemon/folder-tree"
}

// countsAsDocument 回答「這筆結果算不算**使用者的一份文件**」——
// 也就是該不該進 status.json 的 `extracted_ok` / `extract_failed`（＝托盤上那句
// 「已整理 N 份 / ⚠ N 份失敗」）。
//
// 🔴 `folder_tree` 不算。它送的是**畫面用的資料夾結構**，不是知識、不是使用者的檔案：
// 收端只寫一把 KV，一份文件都沒有經手。
//
// 📌 這是本分支自己踩到的（InkStoneCo#44）：漏掉這道閘的症狀是**空資料夾**——
// 一個檔都沒有，樹卻照樣要送（那正是 arcrun-rag#106 要的），一旦雲端連不上，
// 使用者的托盤就會顯示「⚠ 1 份失敗」而他根本沒有半份檔案。
// 「講一個假的 1」跟「安靜地少講」對使用者是同一件事（同 #104 那條紅線）。
//
// `inventory`（資料夾總覽卡）刻意**仍然算**：它是真的被寫進知識庫的一張卡，
// 使用者在雲端查得到它——與這裡的樹不是同一種東西。
func countsAsDocument(r DirectResult) bool {
	// 目錄卡（#264）成功送達不算「一份文件」；失敗的要算進去，才看得到。
	return r.Type != "folder_tree" && !(r.Type == "index" && r.Status != "failed")
}

// postJSON POST 一個 JSON body 到 url，回傳 HTTP 狀態碼與回應片段。非 2xx 視為錯誤。
//
// step 講的是「這一發在做什麼」（`inkstone/arcrun-rag#153`）：它決定這一發自己的
// 上限，也決定卡住時畫面與日誌上那句話怎麼寫。同一個網址在不同地方是不同的事
// （收卡那條路，可能是使用者剛存的新檔，也可能是在補修舊筆記的出處）——
// 所以 step 由呼叫端給，不從網址反推，反推出來的名字會說謊。
func (c *DirectConfig) postJSON(step callStep, url string, body any) (int, string, error) {
	return c.postJSONAs(step, url, body, false)
}

// postJSONAs＝postJSON，多帶一個 retry：這份內容先前就失敗過。
// 它只影響「這一發失敗算不算這條路壞了」（`inkstone/arcrun-rag#121`，見 routebackoff.go 檔頭）。
func (c *DirectConfig) postJSONAs(step callStep, url string, body any, retry bool) (int, string, error) {
	status, text, err := c.postJSONWide(step, url, body, retry)
	if len(text) > 1024 {
		text = text[:1024]
	}
	return status, text, err
}

// postJSONWide＝postJSONAs 但成功（2xx）時回**完整**回應（最多 64KB），不截成 1KB。
// 🔴 arcrun-rag#492：撤除要從回應裡讀「雲端收掉幾張」，那個數字在 1KB 之後就讀不到、
// 被當成「雲端沒講」，「0 張」的提醒因此失效。其他呼叫端仍走 postJSONAs（1KB）。
func (c *DirectConfig) postJSONWide(step callStep, url string, body any, retry bool) (int, string, error) {
	data, err := json.Marshal(body)
	if err != nil {
		return 0, "", err
	}
	// 🔴 `inkstone/arcrun-rag#121`：這條路正在退避 ⇒ 連打都不打（見 routebackoff.go）。
	// 放在這裡而不是各呼叫端：所有寫雲端的路都經過這一個函式，「忘了接」不該存在。
	if note := c.routeNote(url); note != "" {
		return 0, "", &routeBackoffError{note: note}
	}
	gate := c.openGate(step)
	defer gate.release() // context 要活到下面讀完回應為止，所以是 defer 不是就地釋放
	// 這一輪已經判定這個帳號沒有回應 ⇒ 連打都不打，立刻回頭讓其他資料夾繼續。
	if note := gate.blocked(); note != "" {
		return 0, "", errors.New(note)
	}
	req, err := http.NewRequestWithContext(gate.ctx, http.MethodPost, url, bytes.NewReader(data))
	if err != nil {
		return 0, "", err
	}
	req.Header.Set("Content-Type", "application/json")
	SetCypherAuth(req, c.APIKey)
	resp, err := directHTTPFor(url).Do(req)
	if err != nil {
		// 公眾 Wi-Fi 的登入頁攔 HTTPS 時憑證對不上 ⇒ 講成人話（captiveportal.go），且不算雲端的錯。
		if cp := captivePortalFromTransport(err); cp != nil {
			return 0, "", cp
		}
		cloudRoutes.record(url, directNow(), 0, err, retry) // #121：連不上／逾時也算這條路失敗
		return 0, "", gate.record(err)
	}
	gate.ok() // #153：回來了就把「連續逾時」的計數歸零——否則「連續」兩個字是假的
	defer resp.Body.Close()
	// 🔴 讀 64KB 而不是 1KB：觸發端點的回應是一層外殼包著工作流的輸出，
	// 而**失敗的證據住在殼裡面**（見 triggeroutcome.go）。1KB 會把 JSON 切斷 ⇒
	// 永遠解析不了 ⇒ 每一次失敗都被讀成「看不出來」⇒ 下面那道閘等於不存在。
	full, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	// 這一發是被登入頁攔下的（回應是網頁／被導去別的網址／511）：沒到雲端，
	// 不記進斷路器（既不算失敗也不算通）。在讀完 body 之後判斷，因為「2xx 卻是 HTML」要看內容。
	if cp := captivePortalFromResponse(instanceHostOf(url), resp, full); cp != nil {
		return resp.StatusCode, "", cp
	}
	cloudRoutes.record(url, directNow(), resp.StatusCode, nil, retry) // #121：5xx／429 記一次失敗，2xx 歸零
	snippet := full
	if len(snippet) > 1024 {
		snippet = snippet[:1024]
	}
	// arcrun-rag#197：雲端把 D1 額度用完的原文傳回來了（新舊雲端不一定都會）⇒ 記下，
	// 下一發起整個帳號停打，不必等下一分鐘的 /health。
	//
	// 🔴 `inkstone/InkStoneCo#140` 條件③：這一段原本只在**非 2xx** 的分支裡跑，
	// 而那正好漏掉寫入撞頂真正會走的那條路——named-webhook 觸發成功一律回 **200**，
	// 工作流內部的失敗住在 body 裡（triggeroutcome.go 檔頭那筆實錄）。
	// ⇒ 讀取撞頂 `/health` 探得到（它自己就是讀），**寫入撞頂只會從這一發回來**，
	// 而它回的是 200 ⇒ 舊位置等於「寫入側永遠認不出來」。
	// 放在狀態碼分支之前，兩種形狀都收得到。
	cloudRoutes.refineCause(url, string(full)) // #240：額度剎車講成人話，不是「內部錯誤」
	if k := d1QuotaKind(string(full)); k != "" {
		noteD1Quota(c.CypherURL, k, directNow())
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		// 🔴 `inkstone/arcrun-rag#179` c6867：非 2xx 的 body 裡也住著工作流自己講的失敗原因，
		//    而那串原文會帶著上游寫死的「修復: 編輯 credentials.yaml…」一起印到使用者畫面上
		//    ——一句叫他去修一個沒壞的東西的指示。認得出來就換成人話（見 triggeroutcome.go）；
		//    認不出來才保留原本的技術字串（額度／401 那些路徑另有判準在讀它）。
		if msg := memberACLSentence(resp.StatusCode, string(full)); msg != "" { // #390：庫歸屬／權限擋下
			return resp.StatusCode, string(snippet), &triggerFailure{
				sentence: msg,
				raw:      fmt.Sprintf("HTTP %d：%s", resp.StatusCode, strings.TrimSpace(string(snippet))),
			}
		}
		if msg := triggerRejectedSentence(string(full), c.credentialDirectoryProbe()); msg != "" {
			return resp.StatusCode, string(snippet), &triggerFailure{
				sentence: msg,
				raw:      fmt.Sprintf("HTTP %d：%s%s", resp.StatusCode, failedNodePrefix(string(full)), strings.TrimSpace(string(snippet))),
			}
		}
		return resp.StatusCode, string(snippet), fmt.Errorf("HTTP %d：%s", resp.StatusCode, strings.TrimSpace(string(snippet)))
	}
	// 🔴 2xx 只證明「請求送到了」，不證明「東西寫進知識庫了」。
	// named-webhook 觸發成功一律回 200，工作流內部失敗藏在 body 裡
	//（2026-08-26 實測 `InkStoneCo`：26 份蓋了「已送達」章，雲端只有 4 份）。
	// 判斷放在這裡而不是各呼叫端：**「忘了接」這個失敗模式不該存在**
	//（同 ingestplan.go 把兩張排除表收成一張的理由）。
	if msg := webhookFailure(string(full), c.credentialDirectoryProbe()); msg != "" {
		// 人話給使用者、原文留給檢修孔——兩張臉，見 triggeroutcome.go 的 triggerFailure。
		return resp.StatusCode, string(snippet), &triggerFailure{
			sentence: msg,
			raw:      fmt.Sprintf("HTTP %d（工作流自己回報失敗）：%s", resp.StatusCode, strings.TrimSpace(string(snippet))),
		}
	}
	return resp.StatusCode, string(full), nil
}

// pageNameOf 從相對路徑導出頁名（basename 去副檔名），與 rag_ingest collect_changed 的 pageOf 同語意。
func pageNameOf(relPath string) string {
	base := relPath
	if i := strings.LastIndex(base, "/"); i >= 0 {
		base = base[i+1:]
	}
	return strings.TrimSuffix(base, filepath.Ext(base))
}

// DirectResult 是單一事件的直送結果（隨每輪 log 輸出）。
type DirectResult struct {
	Account    string `json:"account,omitempty"` // t104: cypher_url host（多帳號標的）
	Root       string `json:"root,omitempty"`    // 多資料夾時標明事件屬於哪個根
	Type       string `json:"type"`
	Path       string `json:"path"`
	Status     string `json:"status"` // ingested | removed | planned | failed | skipped
	HTTPStatus int    `json:"http_status,omitempty"`
	Error      string `json:"error,omitempty"`
	// At＝這一筆結果產生的時間（`inkstone/arcrun-rag#201`，leo 09-16：「應該加上時間」）。
	// 每輪 results 會把還沒解決的舊錯誤再印一次；沒有時間就分不出哪一筆是剛剛發生的。
	At string `json:"at,omitempty"`
	// LastFailAt＝「這一筆是在講以前的失敗」時，那次失敗真正發生的時間（被退避擋下的檔）。
	LastFailAt string `json:"last_fail_at,omitempty"`
	// Detail＝上游原文（`inkstone/arcrun-rag#179` c6867）。
	// 🔴 `Error` 是**使用者讀的那句**，從這一版起不再夾帶上游 JSON；
	//    證據改放這裡給檢修孔／log 用，**不畫在使用者畫面上**。
	//    少了它，「不嚇人」就會變成「查不到出了什麼事」——leo 2026-09-10 抱怨的正是後者。
	Detail string `json:"detail,omitempty"`
	// Hits＝撤除那一發，雲端自己回報「收掉了幾張卡」（arcrun-rag#492）。nil＝雲端沒講或看不懂。
	// 🔴 Arcrun#180 的老病：雲端回 success:true、count:0，小幫手把它當成功。
	//    現在 0 也照實記下來，收回結束時拿來對帳，不再靜默。
	Hits *int `json:"cloud_hits,omitempty"`
}

// emptyProbeMaxBytes＝多大以下的檔才去讀內容判斷「是不是空白」（#201）。
// 只有空白字元的檔不會大；上限讓這道判斷不必每輪去讀大檔。
const emptyProbeMaxBytes = 4096

// networkDownNote＝「這台電腦現在連不上網路」的白話（#201）。
// 🔴 結尾「後重試」是 explainsWhySkipped 的識別字：畫面要講得出這份為什麼沒送。
func networkDownNote(cfg *DirectConfig, err error) string {
	who := strings.TrimSpace(cfg.InstanceName)
	if who == "" {
		who = instanceHostOf(cfg.CypherURL)
	}
	if isCaptivePortalErr(err) {
		return captivePortalSentence // 不是「網路沒通」，是「要先登入」——使用者要做的事不同
	}
	return fmt.Sprintf("這台電腦現在連不上知識庫「%s」（網路沒通或找不到網址），這份還沒送出，不算失敗；1 分鐘後重試｜原因：%s",
		who, err.Error())
}

// stampResults 給還沒有時間的結果補上「現在」（#201）。
// 逐檔處理的那兩處在建立結果時就蓋了章；這裡是保底，讓 log 裡**每一筆**都帶時間。
func stampResults(r []DirectResult) {
	now := directNow().Format(time.RFC3339)
	for i := range r {
		if r[i].At == "" {
			r[i].At = now
		}
	}
}

// makeAccountSubConfig 從帳號設定建出單帳號用的 DirectConfig，繼承機器層級欄位（t104）。
// 用於 RunDirectOnce 逐帳號掃描，每帳號得到獨立的 CypherURL/Namespace/WatchFolders 等。
// t126：帳號層 Extractor 有值時優先覆蓋機器層（空字串不算「有值」）。
func (c *DirectConfig) makeAccountSubConfig(acc AccountConfig) *DirectConfig {
	sub := *c // 複製機器層級欄位
	sub.Accounts = nil
	sub.CypherURL = strings.TrimSuffix(acc.CypherURL, "/")
	sub.Namespace = acc.Namespace
	sub.APIKey = acc.APIKey
	if sub.APIKey == "" {
		sub.APIKey = sub.Namespace
	}
	sub.KbdbKey = acc.KbdbKey
	sub.Email = acc.Email
	sub.InstanceName = acc.InstanceName
	sub.WatchFolder = ""
	sub.WatchFolders = acc.WatchFolders
	// arcrun-rag#46：撤除中的資料夾同樣逐帳號隔離——撤除要打的是**這個帳號**的雲端實例，
	// 沿用頂層清單會把 A 帳號的待撤資料夾拿去 B 帳號打（同 WatchFolders 的道理）。
	sub.RetiringFolders = acc.RetiringFolders
	sub.Libraries = acc.Libraries
	if sub.Library == "" {
		sub.Library = "kb"
	}
	// t126：帳號層有值時優先（空字串繼承機器層，已由 sub := *c 複製）
	if strings.TrimSpace(acc.Extractor) != "" {
		sub.Extractor = acc.Extractor
	}
	return &sub
}

// directNow＝一輪的「現在」。正式執行就是 time.Now；
// 測試要模擬「雲端持續失敗 N 分鐘」時換成假時鐘（`inkstone/arcrun-rag#121` 的量測），
// 否則所有退避窗口都得真的等上幾分鐘才看得到效果。
var directNow = time.Now

// maxParallelAccounts＝同時跑幾個帳號（#240 c18413）。帳號各自一台雲端，互不拖累；上限只為保護這台電腦。
const maxParallelAccounts = 4

// accountRunHook 只給測試：每個帳號開跑時呼叫（證明帳號是同時前進的）。
var accountRunHook func(host string)

// RunDirectOnce 對每個帳號的每個監看根掃一輪並彙總結果（t104 多帳號同時看守）。
// 單帳號行為與舊制完全相同（含 manifest 路徑）。回傳彙總結果與退出碼建議（任一根失敗＝1）。
// 額外：
//   - 預檢 extractor 可用性（t92-②），有 fallback 時更新 cfg.ClaudeBin（in-memory，呼叫端存檔）。
//   - 每輪結束寫 ~/.arcrun-rag/status.json（t91 狀態可見性，含 per-account 雲端版本）。
//   - 一個帳號失敗不擋其他帳號繼續同步（t104 隔離）。
func RunDirectOnce(cfg *DirectConfig, dryRun bool) ([]DirectResult, int, *TriggerPayload) {
	results := []DirectResult{}
	exit := 0
	var lastPayload *TriggerPayload
	now := directNow() // 2026-08-07 pacing task：整輪共用同一個時間點（排序/冷卻判斷一致、好測試）

	// 🔴 `inkstone/arcrun-rag#153`：這一輪的「等待閘」。每輪換一份新的——斷路器只管
	// 這一輪，下一輪一律從零開始重新試（同步是 level-triggered 的，沒有什麼要記住）。
	// 指標會隨 makeAccountSubConfig 的 `sub := *c` 傳給每個帳號、每個資料夾，
	// 所以「這個帳號沒有回應」這件事跨得了資料夾——那正是本票要修的那條線。
	cfg.guard = newRoundGuard()

	// 2026-08-07：提早載入上一輪 status（原本只在函式尾端載入做 CarryForwardActivity）。
	// 額度冷卻與「今天已萃幾份」是**跨輪持續的狀態**（quotaState 見 quota.go），
	// 要在處理帳號之前就知道上一輪冷卻到什麼時候、今天已經算到幾份。
	var prevStatus SyncStatus
	if cfg.Manifest != "" {
		prevStatus, _ = LoadSyncStatus(StatusFilePath(cfg.Manifest)) // 讀不到＝零值，等同「沒有上一輪」
	}
	// 🔴 `inkstone/arcrun-rag#200`：一輪開始就寫一筆「正在跑」，之後每件事發生的當下更新
	// （見 live_status.go）。放在載入 prevStatus **之後**：途中寫入不該影響這一輪讀到的上一輪。
	if !dryRun && cfg.Manifest != "" {
		cfg.guard.beginRound(StatusFilePath(cfg.Manifest), now)
	}

	// t92-②：預檢 extractor（機器層級），有 fallback 路徑時就地更新 cfg.ClaudeBin。
	extractorOK := true
	extractorError := ""
	// 🔴 inkstone/arcrun-rag#58：萃取一律走雲端（workers-ai 路）。舊 config 殘留的 gemma／claude
	// （含帳號層）一律當 workers-ai——LoadDirectConfig 已回寫，這裡再正規化一次是因為
	// 呼叫端也可能直接組 DirectConfig 傳進來（不經載入）。
	normalizeExtractorValue(&cfg.Extractor)
	for i := range cfg.Accounts {
		normalizeExtractorValue(&cfg.Accounts[i].Extractor)
	}
	if !cfg.ExtractorExplicit {
		cfg.Extractor = "workers-ai"
		for i := range cfg.Accounts {
			cfg.Accounts[i].Extractor = "workers-ai"
		}
	}
	if cfg.Extractor == "workers-ai" {
		// 這條路要的不是金鑰，是「連得上自己的知識庫」——沒連線才是真的沒法做事。
		//
		// 🔴 2026-08-06 leo Windows 實測：畫面說「還沒連上知識庫」，但**明明連上了**
		//    （側邊欄有 geek6688、庫目錄管理也看得到它的庫）。
		//    真兇：這裡只看**根層**的 cypher_url/api_key，而多帳號設定（現在的常態）
		//    根層是空的 ⇒ 恆判成沒連線。
		//    為什麼 Mac 沒事：leo 的 Mac config 帶著單帳號時代留下的根層欄位
		//    ——**今天第三次「我這台好好的」**（另兩次：config 缺 manifest、log 印錯網址）。
		//    ⇒ 判準改成「**根層有 或 任一帳號有**」。
		if !accountsConnected(cfg) {
			extractorOK = false
			// 🔴 入口寫錯會讓人找不到：托盤選單早就沒有「＋ 新增帳號…」了
			//    （t194 起托盤只剩「結束 Arcrun」，所有設定都在視窗裡）。
			extractorError = "還沒連上知識庫 ⇒ 按左邊「知識庫」下方的「新增知識庫帳號」，輸入網址與帳密"
		}
	}
	// t104：解出有效帳號清單（向後相容：無 Accounts 但有頂層 CypherURL 時視為單帳號）
	accounts := cfg.Accounts
	if len(accounts) == 0 && cfg.CypherURL != "" {
		accounts = []AccountConfig{{
			InstanceName: cfg.InstanceName,
			Email:        cfg.Email,
			CypherURL:    cfg.CypherURL,
			Namespace:    cfg.Namespace,
			APIKey:       cfg.APIKey,
			KbdbKey:      cfg.KbdbKey,
			Libraries:    cfg.Libraries,
			WatchFolders: cfg.Folders(),
			// arcrun-rag#46：舊制（單帳號、頂層欄位）的待撤資料夾也要帶進來，
			// 否則只有新制 accounts[] 的人撤得掉——t149 那個「只讀了其中一層」的病。
			RetiringFolders: cfg.RetiringRoots(),
		}}
	}

	// G-6.2：跨帳號、跨監看根累積「被略過的檔案」。
	// 用 map 去重——同一個資料夾可能被兩個帳號同時看守（t104 多帳號），
	// 使用者不該因為我們的內部結構而看到同一個檔名列兩次。
	skippedSeen := map[string]SkippedFile{}
	skippedOther := 0
	var skippedOtherNames []string

	// arcrun-rag#104：每個看守資料夾這一輪的收檔策略與「少收了什麼」。
	// key＝資料夾路徑（同一個根被多帳號看守時後寫覆蓋——策略只看資料夾，與帳號無關）。
	folderPlans := map[string]FolderPlanStatus{}

	// `inkstone/InkStoneCo#44`（桌面小幫手那半）：每個看守資料夾這一輪的樹。
	// 與 folderPlans 同一套 key 與同一套覆蓋語意。knownRoots 記「這一輪打算處理哪些根」
	// ——合併時要靠它把已經不看守的根從快照裡刪掉（見 MergeFolderTreeStore ③）。
	folderTrees := map[string]FolderTree{}
	var knownRoots []string

	// `inkstone/arcrun-rag#159`：每個看守資料夾這一輪的同步現況（key＝資料夾路徑）。
	// 值是 (*Manifest).Progress() 的原件——與 totalProgress 同一個來源，只是沒有累加。
	folderProgress := map[string]SyncProgress{}

	// t210：跨帳號、跨資料夾累加的總量進度（見 rootProgress 註解）。
	var totalProgress SyncProgress
	// #209：同一批東西換算成「張卡」。用量表的分子分母都從這裡來——
	// 卡才是吃 D1 寫入額度的單位，份檔不是（見 quotameter.go CardCount）。
	var totalCards, totalPendingCards CardCount
	var stuckReasons []string
	var fileTimings []FileTiming // #458 ④

	// arcrun-rag#46：這一輪各個「移除並收回中」資料夾的進度（key＝資料夾路徑）。
	// 每輪重建、照現況重報（level-triggered），App 看到 done 才把設定裡那一筆清掉。
	var retiring map[string]RetiringStatus

	// `inkstone/arcrun-rag#140`：這一輪各個資料夾的「雲端補送」現況（key＝資料夾路徑）。
	// 同 retiring 的 level-triggered 語意：每輪照 manifest 現況重報，補完自然消失。
	var resync map[string]ResyncStatus

	// t215：全域「雲端最新版」只抓一次（自帶節流，見 cloud_latest.go）——
	// 這是所有帳號共用的同一把尺，不是逐帳號各打一次。
	latestRelease, latestOK := FetchLatestCloudRelease()

	// 🔴 各帳號各自前進（inkstone/arcrun-rag#240 c18413，leo：geek 9000+ 檔、速度很重要）：
	// 以前一次只服務一個帳號，leo21c 每張卡要等 30–60 秒，排在後面的 geek 整整 15 分鐘一張都送不出去。
	// 每個帳號各跑一條 goroutine（帳號之間沒有共用的雲端，也各有各的 manifest）；
	// 同一個帳號底下的資料夾仍然照順序（同一台雲端不要被自己打爆）。
	// 每條只動自己的區域變數，跑完再按帳號原本的順序併回去——結果與舊制逐筆相同。
	type accountRunOut struct {
		results           []DirectResult
		exit              int
		lastPayload       *TriggerPayload
		skippedSeen       map[string]SkippedFile
		skippedOther      int
		skippedOtherNames []string
		folderPlans       map[string]FolderPlanStatus
		folderTrees       map[string]FolderTree
		knownRoots        []string
		folderProgress    map[string]SyncProgress
		totalProgress     SyncProgress
		totalCards        CardCount
		totalPendingCards CardCount
		stuckReasons      []string
		fileTimings       []FileTiming // #458 ④
		retiring          map[string]RetiringStatus
		resync            map[string]ResyncStatus
		extractorOK       bool
		extractorError    string
		accountDetails    map[string]AccountSyncStatus
	}
	runAccount := func(acc AccountConfig) *accountRunOut {
		// 以下同名區域變數**遮蔽**外層的彙總變數：函式本體照舊寫，只是各帳號各用各的，最後才併回。
		results := []DirectResult{}
		exit := 0
		var lastPayload *TriggerPayload
		skippedSeen := map[string]SkippedFile{}
		skippedOther := 0
		var skippedOtherNames []string
		folderPlans := map[string]FolderPlanStatus{}
		folderTrees := map[string]FolderTree{}
		var knownRoots []string
		folderProgress := map[string]SyncProgress{}
		var totalProgress SyncProgress
		var totalCards, totalPendingCards CardCount
		var stuckReasons []string
		var fileTimings []FileTiming // #458 ④
		var retiring map[string]RetiringStatus
		var resync map[string]ResyncStatus
		extractorOK := true
		extractorError := ""
		accountDetails := map[string]AccountSyncStatus{}
		if accountRunHook != nil {
			accountRunHook(instanceHostOf(acc.CypherURL))
		}
		if acc.CypherURL == "" || acc.Namespace == "" {
			return nil // 跳過設定不完整的帳號
		}
		accCfg := cfg.makeAccountSubConfig(acc)
		accHost := instanceHostOf(acc.CypherURL)
		cfg.guard.enterFolder(accHost, "") // #200：帳號層的事（探測雲端 AI、查版本）也要講得出在誰身上

		// 🔴 `inkstone/arcrun-collector#1`：版號先報，排在所有資料夾的萃取之前（見 syncVersionBeacon）。
		// 失敗不擋後面的同步；登入頁攔下（公眾 Wi-Fi）會把人話寫進結果，使用者看得到該做什麼。
		if !dryRun {
			for _, root := range accCfg.Folders() {
				cfg.guard.enterFolder(accHost, root)
				if br := syncVersionBeacon(accCfg, root, now); br != nil {
					br.Account = accHost
					br.Root = root
					one := []DirectResult{*br}
					stampResults(one)
					results = append(results, one...)
				}
			}
		}

		// t103：per-account 雲端版本偵測
		cloudVer, cloudOK := cloudVersionThrottled(accCfg.CypherURL, cfg.ForceSync) // #121：一分鐘問一次，見 cloudcheck.go
		if cloudOK {
			// #236：/health 通了 ⇒ 退避中的路有機會提早試一發（雲端修好不必等階梯走完；見 routebackoff.go）。
			cloudRoutes.noteCloudHealthy(instanceHostOf(accCfg.CypherURL), cloudVer, directNow())
		}
		// 🔴 `inkstone/arcrun-rag#159`：**一次探測失敗 ≠ 這台知識庫連不上。**
		//
		// leo 2026-08-28 的畫面上，`youlin.hsieh.dev` 那行紅字寫「目前連不上這個
		// 知識庫，查不到版本」——而同一台機器上 curl 打同一支 /health 是 HTTP 200
		// 亞秒回應。實查當下 status.json：**三個帳號全部** `cloud_check_ok=false`、
		// 錯誤都是 `dial tcp: ... no such host`，而剛開的 Go 行程（cgo 與純 Go
		// 兩種 resolver 都試過）解得出來、GET 也 200。
		// ⇒ 那是這台機器當下的 DNS 抽風，不是知識庫掛了。
		//
		// 舊寫法把「這一輪沒查到」直接呈現成「查不到版本」，於是**一次抽風就抹掉
		// 我們早就知道的事實**。改成：查不到就沿用上一輪查到的版本
		//（同 CarryForwardActivity 的理由），只有**從來沒查到過**才是真的不知道。
		// CloudCheckOK 仍照實記這一輪的可達性——那是另一件事，不混在一起。
		if strings.TrimSpace(cloudVer) == "" {
			if prevAcc, ok := prevStatus.AccountDetails[accHost]; ok {
				cloudVer = prevAcc.CloudVersion
			}
		}
		// t215：這個帳號要不要更新——與 portal 版本卡同一套判準（見檔頭）。
		// 第二個參數傳「我們知不知道它的版本」而不是「這一輪連不連得上」：
		// 版本是**事實**，可達性是**當下狀態**，兩者不是同一個問題。
		accCfg.CloudVersion = cloudVer // #196：逐檔退避要知道雲端是不是已經修好子請求那面牆
		cloudUpd := EvalCloudUpdate(cloudVer, strings.TrimSpace(cloudVer) != "", latestRelease, latestOK)
		accSt := AccountSyncStatus{
			LastSync:         time.Now().Format(time.RFC3339),
			CloudVersion:     cloudVer,
			CloudCheckOK:     cloudOK,
			CloudUpdateKnown: cloudUpd.Known,
			CloudUpdateStale: cloudUpd.NeedsUpdate,
			CloudLatest:      cloudUpd.Latest,
		}
		// 電池模型（#240 c18058）：這一台雲端自己的電量；雲端交來什麼就是什麼，不重算。
		// 使用者按「立刻同步」＝他要的就是現在，不省電（同 ForceSync 對退避的態度）。
		accSt.Battery = batteryFor(accCfg.CypherURL, accCfg.APIKey, accHost, cfg.ForceSync)
		accCfg.SaverMode = accSt.Battery.SavesPower() && !cfg.ForceSync

		// 🔴 t182（leo 08-04）：「會去**掃一次**看雲端是否裝好，**沒裝好就顯示 workers AI
		// 還沒通，一旦通了就顯示可用**」。
		// 每個帳號各掃各的——雲端實例是**逐帳號**各自更新的（leo 自己就有兩個帳號、
		// 更新進度不同步），一個帳號通了不代表另一個也通。
		// 只在走 workers-ai 這條路時掃（現在是唯一的一條）。
		if accCfg.Extractor == "workers-ai" {
			state := accCfg.probeWorkersAI()
			accSt.CloudAIReady = state.Ready
			accSt.CloudAINote = state.Note
			if !state.Ready && state.Note != "" {
				// 浮到頂層讓托盤「狀態：」那行直接看得到，不必展開帳號才發現。
				extractorOK = false
				extractorError = state.Note
			}
		}

		// 2026-08-07：從上一輪 status 復原這個帳號的額度冷卻／今天已萃份數——
		// 這兩件事是**帳號層級、跨輪持續**的狀態，不是單一資料夾的（額度是雲端
		// 實例/Cloudflare 帳號共用的，一個根撞到，同帳號其他根不該還繼續撞牆）。
		qs := &quotaState{}
		// #209：今天送了幾張卡也是帳號層、跨輪持續的——同一條 UTC 日界線（與額度重置同一條）。
		// 跨日就從 0 開始：昨天的卡不佔今天的額度。
		cardsToday := 0
		if prevAcc, ok := prevStatus.AccountDetails[accHost]; ok && prevAcc.CardsSentDate == todayUTC(now) {
			cardsToday = prevAcc.CardsSentCount
		}
		if prevAcc, ok := prevStatus.AccountDetails[accHost]; ok {
			if prevAcc.DailyIngestedDate == todayUTC(now) {
				qs.DailyCount = prevAcc.DailyIngestedCount
			}
			if prevAcc.QuotaCooldownUntil != "" {
				if t, perr := time.Parse(time.RFC3339, prevAcc.QuotaCooldownUntil); perr == nil {
					qs.CooldownUntil = t
				}
			}
		}

		multi := len(accCfg.Folders()) > 1
		for _, root := range accCfg.Folders() {
			cfg.guard.enterFolder(accHost, root) // #200
			r, e, p, rp := runDirectOnceRoot(accCfg, root, dryRun, qs, now)
			totalProgress = totalProgress.Add(rp.Progress)
			totalCards = totalCards.Add(rp.Cards)                      // #209
			totalPendingCards = totalPendingCards.Add(rp.PendingCards) // #209
			stuckReasons = append(stuckReasons, rp.StuckReasons...)
			fileTimings = append(fileTimings, rp.FileTimings...) // #458 ④
			// #44：這一根的樹。**掃壞了（Nodes 空）就不要覆蓋上一輪的好資料**——
			// 合併時沿用舊的（MergeFolderTreeStore ②），畫面不會突然變成「還沒回報」。
			knownRoots = append(knownRoots, root)
			if len(rp.Tree.Nodes) > 0 {
				folderTrees[root] = rp.Tree
			}
			// #140：有話要說才佔畫面（零值＝這個資料夾沒有補送中的事）。
			if rp.Resync.Pending > 0 || rp.Resync.Repaired > 0 || rp.Resync.LastError != "" {
				if resync == nil {
					resync = map[string]ResyncStatus{}
				}
				resync[root] = rp.Resync
			}
			if multi {
				for i := range r {
					r[i].Root = root
				}
			}
			stampResults(r)
			for i := range r {
				r[i].Account = accHost // t104: 標明所屬帳號
				// #209：這一輪真的送出去幾張卡。**數的是結果，不是意圖**——
				// 失敗、被退避擋下、dry-run 的都不算，因為它們沒有寫進雲端、沒吃到額度。
				// `folder_tree` 排除在外：那是送給 portal 的結構化資料，不是知識卡
				//（countsAsDocument 本來就是那條界線，這裡借同一把尺，不另造判準）。
				if r[i].Status == "ingested" && countsAsDocument(r[i]) {
					cardsToday++
				}
				if cfg.Extractor != "" && countsAsDocument(r[i]) {
					switch r[i].Status {
					case "ingested":
						accSt.ExtractedOK++
					case "failed":
						accSt.ExtractFailed++
					}
				}
			}
			results = append(results, r...)
			if e != 0 {
				exit = e // 任一帳號任一根失敗＝整體 exit 1，但不停其他帳號
			}
			if p != nil {
				lastPayload = p
				// G-6.2：這一根掃出來的「讀不了的檔」收進總表。
				// 要在**每一根**都收，不能像 lastPayload 那樣只留最後一根——
				// 多資料夾時前面幾根的檔案會整批消失（t149 那類「只有最後一個生效」的病）。
				for _, sf := range p.Skipped {
					skippedSeen[sf.Path] = sf
				}
				skippedOther += p.SkippedOther
				// 同理，每一根的檔名都要收（上限在寫進 status 時才裁）。
				skippedOtherNames = append(skippedOtherNames, p.SkippedOtherNames...)
				// #104：這一根用了什麼策略、少收了什麼 —— 以前到這裡就被丟掉了
				// （只有 CLI 的 stderr 講得出來，App 走的這條路一個字都不說）。
				// #159：這一根的同步現況。與 folderPlans 同一個「掃成了才記」的閘——
				// 掃壞的那輪 rootProgress 是零值，記下去畫面會把它讀成「0 份、已同步」
				// ＝拿我們自己編的答案打勾。沒記的根由下面的沿用機制補上一輪的。
				folderProgress[root] = rp.Progress
				folderPlans[root] = FolderPlanStatus{
					Mode:             string(p.Plan.Mode),
					Reason:           p.Plan.Reason,
					ExcludedFiles:    p.ExcludedByPlan,
					ExcludedDirs:     p.ExcludedDirs,
					ExcludedDirCount: p.ExcludedDirCount,
					OtherWikiDirs:    p.Plan.OtherWikiDirs,
				}
			}
		}

		// 🔴 #209 c10693：雙胞胎記了帳、本尊那張卡的「### 出處」還沒推的，在所有資料夾都處理完之後
		// 每張本尊只推一次（見 contenttwin.go flushTwinOrigins）。省電時延後、額度冷卻中不推——
		// 這是「加一行出處」的裝飾性寫入，不該跟真正的上傳搶當天的寫入額度。
		// 排在真正的上傳後面：還有「輪到了卻沒送」的檔（Waiting＝排隊中且沒失敗過）就先不補出處行——
		// 失敗中／已暫停的不算（否則一個壞檔就讓出處行永遠補不上）。
		if !dryRun && accCfg.Extractor != "" && !accCfg.SaverMode && !qs.inCooldown(now) && totalProgress.Waiting() == 0 {
			if _, ferr := accCfg.flushTwinOrigins(); ferr != nil {
				results = append(results, DirectResult{Type: "resync", Path: accHost, Status: "noticed",
					Account: accHost, Error: "更新合併卡的出處時有一張沒成功（不影響同步，稍後自動再試）：" + ferr.Error()})
			}
		}

		// arcrun-rag#46：把「使用者按了移除並收回」的資料夾撤乾淨。
		// 放在看守資料夾之後：正在用的資料夾優先，收回是善後。
		for _, root := range accCfg.RetiringRoots() {
			cfg.guard.enterFolder(accHost, root) // #200
			evLog("收到刪庫／收回資料夾待辦 %s，現在開始處理（雲端撤除）", root)
			retireStarted := time.Now()
			r, e, remaining, done := retireRootOnce(accCfg, root, dryRun)
			evLog("資料夾 %s 收回處理完：用了 %s，剩 %d 筆待撤，是否全部完成＝%v，%s", root, evSec(time.Since(retireStarted)), remaining, done, summarizeResults(r))
			stampResults(r)
			for i := range r {
				r[i].Root = root
				r[i].Account = accHost
			}
			results = append(results, r...)
			if e != 0 {
				exit = e
			}
			rs := RetiringStatus{Remaining: remaining, Done: done, Warning: retireWarning(r, done)}
			if rs.Warning != "" {
				evLog("資料夾 %s 收回對帳提醒：%s", root, rs.Warning)
			}
			for _, x := range r {
				if x.Status == "failed" && x.Error != "" {
					rs.LastError = shortError(x.Error) // 最後一筆失敗的真因——不然畫面只會說「還在收回」
				}
			}
			if retiring == nil {
				retiring = map[string]RetiringStatus{}
			}
			retiring[root] = rs
		}

		// 2026-08-07：把這輪（可能剛更新過的）額度冷卻／今天已萃份數寫回，
		// 供下一輪 RunDirectOnce（甚至下一次程序啟動——status.json 落地磁碟）復原。
		accSt.DailyIngestedDate = todayUTC(now)
		accSt.DailyIngestedCount = qs.DailyCount
		// #209：今天送了幾張卡，以及這台雲端親口講的每卡成本。
		// WriteCost 沒問到就留 nil——畫面會說「算不出來」，不拿別台的數字頂替。
		accSt.CardsSentDate = todayUTC(now)
		accSt.CardsSentCount = cardsToday
		accSt.WriteCost = knownWriteCost(accCfg.CypherURL)
		if qs.inCooldown(now) {
			accSt.QuotaCooldownUntil = qs.CooldownUntil.Format(time.RFC3339)
			notice := qs.noticeNow(now)
			// inkstone/arcrun-rag#207：原地標明是哪一台雲端撞的，多帳號時前端才分得出
			// 「爆的是這一台」還是別台（不然使用者會以為自己正在看的那台爆了）。
			notice.Account = accHost
			accSt.QuotaMessage = &notice
			// 冷卻中一定代表萃取沒就緒——浮到頂層讓托盤「狀態：」直接看得到，
			// 不必展開帳號才發現「為什麼今天都沒有動靜」。
			extractorOK = false
			extractorError = notice.Combined()
		}
		// 冷卻已過且本輪沒有新命中 ⇒ QuotaCooldownUntil/QuotaMessage 維持零值，
		// 自然清除舊訊息（accSt 每輪重建，不會殘留上一輪的冷卻通知）。

		// arcrun-rag#197：雲端資料庫額度用完**蓋過** AI 額度那張卡——資料庫讀不到時，
		// 萃取、收卡、下架全部做不成，講 AI 額度只會讓用戶以為換個模型就好。
		// 不寫 QuotaCooldownUntil：那一格是 Workers AI 冷卻的跨輪紀錄，混用會讓 D1 恢復後
		// 萃取還被多擋一段；D1 的狀態每分鐘由 /health 重新確認（cloudquota.go）。
		if st, ok := activeD1Quota(accCfg.CypherURL, now); ok {
			notice := buildD1QuotaNotice(st.kind, now, st.until)
			// inkstone/arcrun-rag#207：同上，D1 額度用完那張卡也要標明是哪一台雲端。
			notice.Account = accHost
			accSt.QuotaMessage = &notice
			extractorOK = false
			extractorError = notice.Headline + "。" + notice.Guarantee
		}

		accountDetails[accHost] = accSt
		return &accountRunOut{results: results, exit: exit, lastPayload: lastPayload, skippedSeen: skippedSeen,
			skippedOther: skippedOther, skippedOtherNames: skippedOtherNames, folderPlans: folderPlans,
			folderTrees: folderTrees, knownRoots: knownRoots, folderProgress: folderProgress,
			totalProgress: totalProgress, totalCards: totalCards, totalPendingCards: totalPendingCards,
			stuckReasons: stuckReasons, fileTimings: fileTimings, retiring: retiring, resync: resync, extractorOK: extractorOK,
			extractorError: extractorError, accountDetails: accountDetails}
	}

	outs := make([]*accountRunOut, len(accounts))
	var wg sync.WaitGroup
	sem := make(chan struct{}, maxParallelAccounts)
	for i, acc := range accounts {
		wg.Add(1)
		sem <- struct{}{}
		go func(i int, acc AccountConfig) {
			defer wg.Done()
			defer func() { <-sem }()
			outs[i] = runAccount(acc)
		}(i, acc)
	}
	wg.Wait()

	accountDetails := map[string]AccountSyncStatus{}
	for _, o := range outs {
		if o == nil {
			continue
		}
		results = append(results, o.results...)
		if o.exit != 0 {
			exit = o.exit // 任一帳號任一根失敗＝整體 exit 1，但不停其他帳號
		}
		if o.lastPayload != nil {
			lastPayload = o.lastPayload
		}
		for k, v := range o.skippedSeen {
			skippedSeen[k] = v
		}
		skippedOther += o.skippedOther
		skippedOtherNames = append(skippedOtherNames, o.skippedOtherNames...)
		for k, v := range o.folderPlans {
			folderPlans[k] = v
		}
		for k, v := range o.folderTrees {
			folderTrees[k] = v
		}
		knownRoots = append(knownRoots, o.knownRoots...)
		for k, v := range o.folderProgress {
			folderProgress[k] = v
		}
		totalProgress = totalProgress.Add(o.totalProgress)
		totalCards = totalCards.Add(o.totalCards)
		totalPendingCards = totalPendingCards.Add(o.totalPendingCards)
		stuckReasons = append(stuckReasons, o.stuckReasons...)
		fileTimings = append(fileTimings, o.fileTimings...) // #458 ④
		for k, v := range o.retiring {
			if retiring == nil {
				retiring = map[string]RetiringStatus{}
			}
			retiring[k] = v
		}
		for k, v := range o.resync {
			if resync == nil {
				resync = map[string]ResyncStatus{}
			}
			resync[k] = v
		}
		if !o.extractorOK {
			extractorOK = false
			extractorError = o.extractorError
		}
		for k, v := range o.accountDetails {
			accountDetails[k] = v
		}
	}

	// t91：每輪寫狀態檔（含 per-account 雲端版本與萃取計數）。
	if !dryRun && cfg.Manifest != "" {
		// #200：先封口再寫——晚到的「還在等」不准把收工這份蓋回「同步中」（見 finishRound）。
		cfg.guard.finishRound()
		st := SyncStatus{
			LastSync:       time.Now().Format(time.RFC3339),
			ExtractorOK:    extractorOK,
			ExtractorError: extractorError,
			AccountDetails: accountDetails,
			Retiring:       retiring, // arcrun-rag#46：移除並收回中的資料夾進度
			Resync:         resync,   // arcrun-rag#140：雲端上找不到、正在自動補送的資料夾
			// #153：這一輪等太久的事。空＝沒有人在等，畫面上不佔位置。
			Stalls: cfg.guard.Stalls(),
		}
		// G-6.2：把「讀不了的檔」寫進狀態檔，App 首頁才有東西可以講。
		// 排序＝畫面每輪穩定（map 迭代順序隨機，不排的話清單會自己跳動）。
		st.SkippedOtherCount = skippedOther
		// 少量時點名（maxOtherNames 個以內）——leo 08-06 封測：只報「1 個」等於沒說。
		// 🔴 leo 2026-08-06 截圖：「有 2 個檔案沒有被整理」底下同一個檔名出現**兩次**。
		//    真兇：多帳號時同一個資料夾會被掃很多輪，每輪都把檔名 append 進來。
		//    ⇒ 去重（順帶讓總數與清單一致，不然使用者會覺得我們在亂數）。
		seen := map[string]bool{}
		uniq := skippedOtherNames[:0]
		for _, n := range skippedOtherNames {
			if !seen[n] {
				seen[n] = true
				uniq = append(uniq, n)
			}
		}
		skippedOtherNames = uniq
		sort.Strings(skippedOtherNames)
		if len(skippedOtherNames) > maxOtherNames {
			skippedOtherNames = skippedOtherNames[:maxOtherNames]
		}
		st.SkippedOtherNames = skippedOtherNames
		// #104：收檔策略與被排除的東西 —— 使用者要知道「有幾千個檔沒被收、為什麼」。
		if len(folderPlans) > 0 {
			st.FolderPlans = folderPlans
		}
		// #159：逐資料夾的同步現況。這一輪沒掃成的根**沿用上一輪**
		// （同 MergeFolderTreeStore ② 的理由：畫面不該因為一輪掃壞就說「沒有狀態」）；
		// 已經不在看守清單上的根自然消失——folderProgress 的 key 只可能來自本輪的
		// knownRoots，移除掉的資料夾不會被沿用回來。
		for _, root := range knownRoots {
			if _, ok := folderProgress[root]; ok {
				continue
			}
			if prev, ok := prevStatus.FolderProgress[root]; ok {
				folderProgress[root] = prev
			}
		}
		if len(folderProgress) > 0 {
			st.FolderProgress = folderProgress
		}
		st.SkippedDocCount = len(skippedSeen)
		for _, sf := range skippedSeen {
			st.SkippedDocs = append(st.SkippedDocs, sf)
		}
		sort.Slice(st.SkippedDocs, func(i, j int) bool { return st.SkippedDocs[i].Path < st.SkippedDocs[j].Path })
		if len(st.SkippedDocs) > MaxSkippedListed {
			st.SkippedDocs = st.SkippedDocs[:MaxSkippedListed] // 總數仍在 SkippedDocCount，UI 說「等 N 個」
		}

		// t210：Unreadable 由呼叫端補進來（progress.go 的欄位註解）——G-6.2 的「讀不了的檔」
		// 根本沒進過 manifest，Progress() 算不到它們。併進 Total 才守得住 leo 08-08 驗法①
		// 「四個數字相加等於總數」（不變式：Total == Done+Pending+Stuck+Unreadable）。
		st.Progress = totalProgress
		st.Progress.Unreadable = st.SkippedDocCount
		st.Progress.Total += st.Progress.Unreadable
		// 「送不上去」＝Stuck＋Unreadable 的分類統計——Stuck 那些的真因已在 stuckReasons，
		// Unreadable 那些**本來就是**格式不支援（G-6.2 掃描白名單擋下的），直接重用
		// convert.go 的 ErrUnsupported 原文過同一個 ClassifyFailure 入口，不在這裡另造
		// 分類字串（t214 之後要把分類改成資料驅動，也只需要動 ClassifyFailure 一個接縫）。
		failReasons := append([]string{}, stuckReasons...)
		for i := 0; i < st.Progress.Unreadable; i++ {
			failReasons = append(failReasons, ErrUnsupported.Error())
		}
		st.FailureBreakdown = BuildFailureBreakdown(failReasons)
		st.FileTimings = trimFileTimings(fileTimings) // #458 ④

		// #209：常駐用量表。**放在 Progress 之後**是因為它用的是同一批現況數字，
		// 只是換算成「張卡」——同一組數字被切開，不是第二份實作（同 FolderProgress 的理由）。
		// 讀不了的檔不算卡：它們根本沒送上去，也就沒吃額度。
		st.Cards = totalCards
		st.PendingCards = totalPendingCards
		st.QuotaMeter = pickQuotaMeter(accountDetails, st.Cards, st.PendingCards, now)

		// 頂層彙總（向後相容：單帳號時填頂層欄位讓舊版 tray 仍能讀）
		if cfg.Extractor != "" {
			for _, r := range results {
				if !countsAsDocument(r) {
					continue
				}
				switch r.Status {
				case "ingested":
					st.ExtractedOK++
				case "failed":
					st.ExtractFailed++
					st.Failures = append(st.Failures, ExtractFail{
						Path:    r.Path,
						Error:   shortError(r.Error),
						Account: r.Account,
					})
				case "skipped":
					// 🔴 leo 2026-08-06：退避期間這個檔**不會**再產生 "failed"，
					//    於是 status.failures 是空的 ⇒ 畫面只剩「⚠ N 份失敗」沒有原因。
					//    退避訊息裡已經帶了上游真因（retrySkipReason），一併收進來，
					//    使用者才看得到「為什麼」而不只是「幾份」。
					// 2026-08-07：額度冷卻的 skip 訊息（quotaState.noticeNow().Combined()）
					// 用「會自動恢復」當識別字——同樣要讓使用者看得到原因，不是只看到「幾份」。
					if explainsWhySkipped(r.Error) {
						st.Failures = append(st.Failures, ExtractFail{
							Path:    r.Path,
							Error:   shortError(r.Error),
							Account: r.Account,
						})
					}
				}
			}
		}
		// 2026-08-07：巨量積壓場景（實據 27,164 檔）下 Failures 可能暴增到數千筆，
		// status.json 不該被撐成幾 MB 的清單——裁到跟 SkippedDocs 一樣的上限，
		// 總數仍在 ExtractFailed，UI 可以說「…等 N 個」（同 MaxSkippedListed 的做法）。
		if len(st.Failures) > MaxSkippedListed {
			st.Failures = st.Failures[:MaxSkippedListed]
		}
		// 頂層 cloud version／cloud_check_ok 給「只認得到一份版本號」的舊消費端
		// （向後相容；t103 時代單帳號才有這兩個頂層欄位）。
		//
		// 🔴 arcrun-rag#59 相關實查（2026-08-10，總管／leo 對照 curl，三台 /health 全部 200；
		// 詳見頂層 wiki `system-dev/wiki/status.md`「畫面在說謊」段）：以前這裡**只有剛好
		// 一個帳號**才填，2+ 帳號（leo 自己的常態）時 `st.CloudCheckOK` 停在 Go 零值
		// `false` 沒人填過 ⇒ 讀這個頂層欄位的地方會看到「沒連上雲端」，**即使每一個
		// 帳號都連得上**。改成：不論帳號數，只要**任一**帳號連得上就算連得上；
		// `CloudVersion` 取第一個非空版本代表（按 key 排序，同一份輸入永遠同一個輸出），
		// 不是宣稱所有帳號版本一致——**多帳號時真正該看的是各帳號自己的
		// AccountDetails，這裡只是不讓頂層欄位繼續說反話**。
		if len(accountDetails) > 0 {
			hosts := make([]string, 0, len(accountDetails))
			for h := range accountDetails {
				hosts = append(hosts, h)
			}
			sort.Strings(hosts)
			for _, h := range hosts {
				v := accountDetails[h]
				if v.CloudCheckOK {
					st.CloudCheckOK = true
				}
				if st.CloudVersion == "" && v.CloudVersion != "" {
					st.CloudVersion = v.CloudVersion
				}
			}
		}
		// 🔴 2026-08-05（leo：「自始至終都顯示『等待中』…實際上已經做完了，這個 status 是壞的」）：
		// 本輪有產出就記成「最近一次有做事」；本輪沒事做則把上一輪的原樣帶下來，
		// 不要讓「剛整理完 N 份」這個唯一的完成證據在 15 秒後被歸零抹掉。
		statusPath := StatusFilePath(cfg.Manifest)
		CarryForwardActivity(prevStatus, &st) // 2026-08-07：沿用函式開頭已載入的 prevStatus，不重讀一次
		if serr := SaveSyncStatus(statusPath, st); serr != nil {
			fmt.Fprintf(os.Stderr, "status 寫入失敗（不擋看守）：%v\n", serr)
		}

		// `inkstone/InkStoneCo#44`：本機那份樹快照。
		// 🔴 **刻意不放進 status.json**：桌面小幫手每秒讀一次 status.json（tick），
		//    而一棵樹上限 300 個節點、一台機器可能看守好幾個資料夾
		//    ⇒ 併進去等於讓每一秒都去解析幾百 KB 只有「使用者按開樹」那一刻才要用的資料。
		//    分成兩個檔，讀的人各取所需（小幫手只在展開時才讀這一份）。
		treePath := FolderTreeStorePath(cfg.Manifest)
		prevTrees, _ := LoadFolderTreeStore(treePath) // 讀不到＝沒有上一輪，零值可用
		if terr := SaveFolderTreeStore(treePath, MergeFolderTreeStore(prevTrees, folderTrees, knownRoots, now)); terr != nil {
			fmt.Fprintf(os.Stderr, "資料夾結構寫入失敗（不擋看守）：%v\n", terr)
		}
	}

	return results, exit, lastPayload
}

// shortError 把錯誤字串截為一句話（供 UI 顯示，不要超過 120 字）。
// shortError 限制錯誤訊息長度。
//
// 🔴 2026-08-06 放寬到 240：訊息現在會**帶上游真因**
//
//	（「上次失敗（第 4 次），58m 後重試｜原因：…Workers AI…4006: you have used up
//	  your daily free allocation of 10,000 neurons…」），
//	而真因在**後半段**——砍 120 會把它整段切掉，等於又回到「只說失敗不說原因」。
//	（leo 原則：別人的錯誤一律要顯示給用戶看。）
func shortError(msg string) string {
	const max = 240
	if len([]rune(msg)) <= max {
		return msg
	}
	runes := []rune(msg)
	return string(runes[:max]) + "…"
}

// CheckExtractor 預檢萃取器是否可用（不執行萃取、不打 API）。
// 🔴 inkstone/arcrun-rag#58：萃取一律走自己的雲端實例，不再有本機金鑰可檢；
// 「連不連得上知識庫」由 RunDirectOnce 的 accountsConnected 判斷。恆回 (true, "")，
// 保留函式只為不破壞呼叫端。
func CheckExtractor(cfg *DirectConfig) (ok bool, errMsg string) {
	return true, ""
}

// normalizeExtractorValue 把舊版的 gemma／claude 改成 workers-ai（inkstone/arcrun-rag#58）。
// 回傳是否有改動（給呼叫端決定要不要回寫檔案）。空字串與已是 workers-ai 的不動。
func normalizeExtractorValue(v *string) bool {
	switch strings.TrimSpace(*v) {
	case "gemma", "claude":
		*v = "workers-ai"
		return true
	}
	return false
}

// legacyLLMKeys＝已拔除、讀到就要從檔案裡抹掉的欄位。
var legacyLLMKeys = []string{"gemini_api_key", "llm_model"}

// scrubLegacyLLMFields 回報 config 原文裡（頂層與 accounts[] 內）是否還留著
// gemini_api_key／llm_model。這兩個欄位已不在 struct 上——重新 marshal 寫回即自然抹除；
// 本函式只負責「讀原文判斷要不要回寫」。無法解析的 JSON 回 false（解析錯誤由呼叫端處理）。
func scrubLegacyLLMFields(raw []byte) bool {
	var top map[string]json.RawMessage
	if json.Unmarshal(raw, &top) != nil {
		return false
	}
	has := func(m map[string]json.RawMessage) bool {
		for _, k := range legacyLLMKeys {
			if _, ok := m[k]; ok {
				return true
			}
		}
		return false
	}
	if has(top) {
		return true
	}
	var accs []map[string]json.RawMessage
	if json.Unmarshal(top["accounts"], &accs) == nil {
		for _, a := range accs {
			if has(a) {
				return true
			}
		}
	}
	return false
}

// saveDirectConfig 把 DirectConfig 回寫到 configPath（t92：找到 claude fallback 路徑後持久化）。
// 只寫 claude_bin 等萃取相關欄位不會影響用戶的其他設定（JSON 完整覆蓋整個 config）。
func saveDirectConfig(configPath string, cfg *DirectConfig) error {
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(configPath, data, 0o600)
}

// drainPendingTakedowns 把 manifest 的「待下架」清單逐筆送去雲端撤除，成功一筆清一筆。
//
// 為什麼抽成共用函式（arcrun-rag#46）：撤除的能力本來就存在且驗過（改名／搬移的舊路徑、
// 被監看資料夾裡被刪掉的檔都走它），缺的只是**「整個資料夾被移除」這條路沒有呼叫它**。
// 修法是把既有那條路叫起來，不是在別的地方再寫一份撤除邏輯——同一件事有兩份實作，
// 就會像 2026-07-24 的 source_uri 鍵那樣各自漂移，而且只有真機 e2e 才抓得到。
//
// 🔴 payload 帶 library（arcrun-rag#46 邊界）：撤除的比對鍵是 (page_name, path)，而 path 是
// **相對於根**的路徑。兩個被監看的資料夾各自有 `notes.md` 時，兩邊的 (page_name, path) 完全
// 相同 ⇒ 撤除其中一個會連坐另一個。library 是逐根導出的（libraryFor），把它一起送上去，
// 雲端才有辦法只殺對的那一份。這與 ingest 送的 library 是**同一個函式**算出來的，
// 守 2026-07-24 那條教訓：成對操作（上架/下架）要用同一把鍵。
//
// maxPerRun（arcrun-rag#104 comment 6309）：單輪最多撤幾筆，0＝不限。
// 以前這份清單只裝改名留下的舊頁（一輪一兩筆），撤完為止沒問題；現在資料夾卡
// 消失也排進來（leo21c 的 KB 光 `logseq/bak/` 底下就是上千個資料夾），
// 一輪全撤會撞單輪等待上限（stallguard）與雲端 subrequest 額度。
// 排隊的照 removed 事件同一個單輪上限走，沒撤到的下一輪接著撤——清單本來就是持久的。
func drainPendingTakedowns(
	cfg *DirectConfig, m *Manifest, absRoot, resultType, failPrefix string,
	pace func(), dryRun bool, saveManifest func(), maxPerRun int,
) ([]DirectResult, int) {
	var results []DirectResult
	exit := 0
	if len(m.PendingTakedowns) == 0 {
		return results, exit
	}
	// 固定順序：map 走訪是隨機的，套上限之後若不排序，同一批會隨機輪流被跳過。
	pending := make([]string, 0, len(m.PendingTakedowns))
	for oldPath := range m.PendingTakedowns {
		pending = append(pending, oldPath)
	}
	sort.Strings(pending)
	deferred := 0
	if maxPerRun > 0 && len(pending) > maxPerRun {
		deferred = len(pending) - maxPerRun
		pending = pending[:maxPerRun]
	}
	if dryRun {
		for _, oldPath := range pending {
			results = append(results, DirectResult{Type: resultType, Path: oldPath, Status: "planned"})
		}
		if deferred > 0 {
			results = append(results, DirectResult{Type: "info", Status: "skipped",
				Error: fmt.Sprintf("還有 %d 筆待撤，下一輪接著撤", deferred)})
		}
		return results, exit
	}
	// #153：同一條撤除路徑服務兩件事，而使用者眼中它們不是同一件——
	// 「我刪了一個檔」跟「我把整個資料夾收回來」卡住時該說的話不一樣。
	step := stepTakedown
	if resultType == "folder_takedown" {
		step = stepRetire
	}
	for _, key := range pending {
		// 🔴 arcrun-rag#492：同一個 path 可以掛好幾張卡（文件卡＋它的概念卡共用原稿路徑，頁名不同），
		// 待撤清單的鍵因此可能是「路徑＋頁名」（見 takedownKeyFor）；一般的鍵就是路徑本身。
		oldPath, _ := splitTakedownKey(key)
		// #121：下架那條路正在退避 ⇒ 整批停手（清單是持久的，下一輪接著撤）。
		if note := cfg.routeNote(cfg.triggerURL(cfg.RemovedWF)); note != "" {
			results = append(results, DirectResult{Type: "info", Status: "skipped", Error: note})
			break
		}
		pageName := m.PendingTakedowns[key]
		paceFor(cfg)
		res := DirectResult{Type: resultType, Path: oldPath}
		mach := cfg.machineIdentity()
		status, snip, perr := cfg.postJSONWide(step, cfg.triggerURL(cfg.RemovedWF), map[string]any{
			"page_name":     pageName,
			"path":          oldPath,
			"library":       cfg.libraryFor(absRoot),
			"machine":       mach.ID,
			"machine_label": mach.Label,
		}, false)
		res.HTTPStatus = status
		if perr == nil {
			res.Hits = cloudHitsOf(snip)
			evLog("撤除 %s：雲端回 HTTP %d，雲端回報收掉 %s", oldPath, status, evHits(res.Hits))
		} else {
			evLog("撤除 %s 失敗：%s", oldPath, evErr(perr))
		}
		if perr == nil {
			// #296：走過向量層新路的檔，段落另外刪（卡片那條撤除對它們是零命中）。
			if n := m.PendingPassageTrims[key]; n > 0 {
				perr = cfg.trimPassages(cfg.passagePoster(step, oldPath, false), oldPath, pageName, cfg.libraryFor(absRoot), mach.ID, mach.Label, n)
			}
		}
		if perr == nil {
			// #493：概念卡各有自己的頁名，要逐張收；有一張沒收成就整筆留在清單，下一輪重來（重複收無害）。
			_, perr = cfg.takedownCards(step, cfg.libraryFor(absRoot), oldPath,
				append(planTakedownCalls(absRoot, oldPath, true), m.StaleCards[oldPath]...))
		}
		if perr != nil {
			res.Status, res.Error = "failed", failPrefix+perr.Error()
			exit = 1
		} else {
			res.Status = "removed"
			m.ClearTakedown(key)
			delete(m.StaleCards, oldPath)
			// 同步清掉本地舊卡（若還存在)——與「removed」分支同一套清理。
			if cfg.Extractor != "" {
				cardAbs := filepath.Join(absRoot, filepath.FromSlash(cardRelFor(absRoot, pageName)))
				if _, serr := os.Stat(cardAbs); serr == nil {
					_ = os.Remove(cardAbs)
				}
				if werr := RemoveWikiDoc(absRoot, oldPath); werr != nil {
					results = append(results, DirectResult{
						Type: "warning", Path: oldPath, Status: "skipped",
						Error: "wiki 卡收走失敗（不擋下架）：" + werr.Error(),
					})
				}
			}
		}
		saveManifest()
		results = append(results, res)
	}
	if deferred > 0 {
		results = append(results, DirectResult{Type: "info", Status: "skipped",
			Error: fmt.Sprintf("還有 %d 筆待撤，下一輪接著撤", deferred)})
	}
	return results, exit
}

// takedownKeyFor＝待撤清單的鍵。頁名跟路徑對得上（一檔一卡）就直接用路徑；
// 同一路徑上另有別的頁名（概念卡）才用「路徑\x1f頁名」，鍵才不撞。
func takedownKeyFor(oldPath, pageName string) string {
	if pageName == "" || pageName == pageNameOf(oldPath) {
		return oldPath
	}
	return oldPath + "\x1f" + pageName
}

func splitTakedownKey(key string) (oldPath, pageName string) {
	if i := strings.Index(key, "\x1f"); i >= 0 {
		return key[:i], key[i+1:]
	}
	return key, ""
}

// queueRetireExtras 把「小幫手自己另外送上雲端、不在逐檔帳本裡」的卡也排進撤除（arcrun-rag#492）：
// 資料夾總覽卡、子資料夾卡、雲端目錄卡，以及每份文件的概念卡。這些只有 manifest／wiki 帳本記得。
// 沒送過的不排（InventoryHash／FolderCardHashes／WikiIndexHashes 為空就是沒送過）。
func queueRetireExtras(cfg *DirectConfig, absRoot string, m *Manifest) int {
	lib := cfg.libraryFor(absRoot)
	n := 0
	if m.InventoryHash != "" || m.InventoryFailHash != "" {
		m.QueueTakedown(inventoryCardPath(lib), inventoryPageName(absRoot))
		n++
	}
	for rel := range m.FolderCardHashes {
		m.QueueTakedown(folderCardPath(lib, rel), folderCardPageName(absRoot, rel))
		n++
	}
	for name := range m.WikiIndexHashes {
		m.QueueTakedown(cloudIndexCardPath(lib, name), name)
		n++
	}
	wm := loadWikiManifest(absRoot)
	for _, d := range wm.Docs {
		if len(d.Cards) < 2 {
			continue
		}
		libPath := path.Join(nodeFromKey(d.Node), filepath.ToSlash(d.Path))
		for ci, c := range d.Cards {
			if ci == 0 {
				continue // 第一張是文件卡，逐檔那條已經排了
			}
			pn := pageNameOf(c)
			m.QueueTakedown(takedownKeyFor(libPath, pn), pn)
			n++
		}
	}
	return n
}

// retireNoLedgerNote＝收回時本機沒有帳本的那句白話（只進結果與 status.json 的 warning，不另畫畫面）。
const retireNoLedgerNote = "本機找不到這個資料夾的同步紀錄，所以沒有送出任何收回；雲端若還留著它的資料，需要另外確認"

// triedToUpload＝這一筆「曾經試著送上雲端、但沒蓋章」（失敗過／逾時過／慢模型等待過）。
func triedToUpload(e *ManifestEntry) bool {
	return e != nil && (e.FailCount > 0 || e.SlowTries > 0 || strings.TrimSpace(e.LastError) != "")
}

// cloudHitsOf 從撤除回應挖出「雲端說它收掉幾張卡」。認 count／dead_count，外層或 data 內層皆可。
// 看不懂（不是 JSON、沒有這兩個欄位）回 nil——不猜。
func cloudHitsOf(body string) *int {
	var env map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(body)), &env); err != nil {
		return nil
	}
	pick := func(m map[string]any) *int {
		for _, k := range []string{"dead_count", "count"} {
			if v, ok := m[k].(float64); ok {
				n := int(v)
				return &n
			}
		}
		return nil
	}
	if n := pick(env); n != nil {
		return n
	}
	if d, ok := env["data"].(map[string]any); ok {
		return pick(d)
	}
	return nil
}

func evHits(h *int) string {
	if h == nil {
		return "（雲端沒講）"
	}
	return fmt.Sprintf("%d 張", *h)
}

// retireWarning 收回一輪結束後的對帳：只講事實，不改畫面文案（arcrun-rag#492）。
// 回空字串＝沒有要提醒的。
func retireWarning(r []DirectResult, done bool) string {
	removed, zero, known := 0, 0, 0
	for _, x := range r {
		if x.Type == "folder_takedown" && x.Status == "skipped" && x.Error == retireNoLedgerNote {
			return retireNoLedgerNote
		}
		if x.Type == "folder_takedown" && x.Status == "removed" {
			removed++
			if x.Hits != nil {
				known++
				if *x.Hits == 0 {
					zero++
				}
			}
		}
	}
	if done && removed > 0 && known == removed && zero == removed {
		return fmt.Sprintf("雲端回報這 %d 筆一張卡都沒找到（可能本來就沒有，也可能對不上）；請到雲端確認這個資料夾是否已不在", removed)
	}
	return ""
}

// retireRootOnce 對「使用者已經按下移除並收回、但雲端還沒撤乾淨」的資料夾跑一輪撤除
// （arcrun-rag#46）。回傳結果、exit 建議、還剩幾筆沒撤成功、以及這個根是不是已經收乾淨。
//
// 為什麼不在 App 按下按鈕的當下同步做完：
//   - 一個資料夾可能有上萬筆（實據 27,164 檔），同步做＝畫面凍住；
//   - 雲端剛好掛掉／額度用完時，一次性的動作會**永久遺失**這些待辦——
//     這正是 PendingTakedowns 當初存在的理由（見 manifest.go 該欄位註解）。
//
// ⇒ App 只負責把資料夾搬進 `retiring_folders`（設定檔，App 是唯一寫入者），
// collector 每輪把它排進 manifest 的待辦清單、照既有那條撤除路慢慢送、失敗自動下輪重試。
// 收乾淨了就刪掉該根的 manifest 檔，並在 status.json 把這個根標成 done——
// **level-triggered**（每輪照現況重報，不是只報一次的事件），App 漏看一輪也不會卡住。
func retireRootOnce(cfg *DirectConfig, root string, dryRun bool) (
	results []DirectResult, exit int, remaining int, done bool,
) {
	absRoot, err := filepath.Abs(expandHome(root))
	if err != nil {
		return []DirectResult{{Type: "folder_takedown", Path: root, Status: "failed",
			Error: "解析資料夾路徑失敗：" + err.Error()}}, 1, 0, false
	}
	absManifest, err := filepath.Abs(cfg.manifestPathFor(absRoot))
	if err != nil {
		return []DirectResult{{Type: "folder_takedown", Path: root, Status: "failed",
			Error: "解析帳本路徑失敗：" + err.Error()}}, 1, 0, false
	}
	cfg.migrateManifestIfNeeded(absRoot, absManifest)

	// 沒有帳本＝這個根從來沒同步過（或已經收乾淨了）⇒ 雲端沒有它的東西，直接算完成。
	if _, serr := os.Stat(absManifest); errors.Is(serr, os.ErrNotExist) {
		// 🔴 arcrun-rag#492：「算完成」不等於「雲端沒東西」——帳本不見（換版／搬路徑／重裝清掉）
		//    時我們根本不知道雲端有什麼，卻一發都沒送就宣告收乾淨，畫面與 log 都沒有一句話。
		//    照舊算完成（沒有清單就撤不了），但要明講「沒送」，讓人知道該去雲端確認。
		evLog("資料夾 %s 收回：本機找不到它的同步帳本（%s），沒有任何檔案清單可撤，一發都沒送給雲端", absRoot, filepath.Base(absManifest))
		return []DirectResult{{Type: "folder_takedown", Path: root, Status: "skipped",
			Error: retireNoLedgerNote}}, 0, 0, true
	}
	m, err := LoadManifest(absManifest, absRoot)
	if err != nil {
		return []DirectResult{{Type: "folder_takedown", Path: root, Status: "failed",
			Error: "讀不了這個資料夾的帳本，暫不撤除（下輪重試）：" + err.Error()}}, 1, 0, false
	}

	// 第一輪：把帳本裡「真的送上去過」的檔案排進待辦，然後清空 entries。
	//
	// 🔴 只排 IngestedHash 非空的：沒成功送上去過的檔案，雲端根本沒有它——為它送一次
	// 撤除是零命中的空打。一個兩萬檔的資料夾裡若只有一百檔真的上去過，差別是 200 倍的
	// 雲端呼叫（而且會跟正常同步搶同一個節流器）。
	//
	// 清空 entries 讓這一步天然冪等：下一輪回來時 entries 已空、只剩沒送成功的待辦，
	// 不會把已經撤掉的又排一次。
	if len(m.Entries) > 0 && !dryRun {
		queued, maybe, never := 0, 0, 0
		for path, e := range m.Entries {
			if e == nil {
				continue
			}
			switch {
			case strings.TrimSpace(e.IngestedHash) != "":
				m.QueueTakedownOf(path, pageNameOf(path), e)
				queued++
			case triedToUpload(e):
				// 🔴 arcrun-rag#492：送過、沒蓋章（逾時／慢模型／失敗退避）≠ 雲端沒有。
				//    雲端可能在小幫手放棄等待之後才把卡寫完（leo 的 slow-llm-test 就是慢模型逾時），
				//    只撤「蓋過章」的會把這些孤兒永遠留在雲端。多撤一發的代價是一次零命中，
				//    少撤的代價是用戶以為收回了、雲端卻還在。
				m.QueueTakedownOf(path, pageNameOf(path), e)
				maybe++
			default:
				never++
			}
		}
		evLog("資料夾 %s 收回：帳本共 %d 筆，排進撤除 %d 筆（蓋過章 %d、送過但沒蓋章 %d），沒送過所以不撤 %d 筆",
			absRoot, len(m.Entries), queued+maybe, queued, maybe, never)
		extras := queueRetireExtras(cfg, absRoot, m)
		evLog("資料夾 %s 收回：另排進小幫手自己送的總覽卡／資料夾卡／目錄卡／概念卡 %d 張", absRoot, extras)
		m.Entries = map[string]*ManifestEntry{}
		if serr := m.Save(absManifest); serr != nil {
			return []DirectResult{{Type: "folder_takedown", Path: root, Status: "failed",
				Error: "撤除待辦存檔失敗（下輪重試）：" + serr.Error()}}, 1, len(m.PendingTakedowns), false
		}
	} else if dryRun {
		for path, e := range m.Entries {
			if e != nil && (strings.TrimSpace(e.IngestedHash) != "" || triedToUpload(e)) {
				m.QueueTakedownOf(path, pageNameOf(path), e)
			}
		}
	}

	saveManifest := func() {
		if dryRun {
			return
		}
		if serr := m.Save(absManifest); serr != nil {
			results = append(results, DirectResult{Type: "folder_takedown", Path: root,
				Status: "failed", Error: "撤除待辦存檔失敗：" + serr.Error()})
		}
	}
	dr, de := drainPendingTakedowns(cfg, m, absRoot, "folder_takedown",
		"移除資料夾後的雲端撤除失敗（下輪重試）：", pace, dryRun, saveManifest, 0)
	results = append(results, dr...)
	exit = de

	remaining = len(m.PendingTakedowns)
	if remaining == 0 && !dryRun {
		// 全部撤乾淨 ⇒ 帳本沒有存在的理由了。刪不掉不算失敗（下輪再刪；帳本已空，
		// 就算留著也只是個空檔，不會讓資料復活）。
		_ = os.Remove(absManifest)
		done = true
		// Arcrun#778：卡都收光了，順手請雲端把庫在 Portal 的登記也拿掉；任何結果都不影響收回。
		evLog("資料夾 %s 收回：%s", absRoot, cfg.unregisterLibrary(cfg.libraryFor(absRoot)))
	}
	return results, exit, remaining, done
}

// runDirectOnceRoot 對單一根掃一輪、直送 added/modified/renamed、下架 removed，2xx 後回寫該根 manifest。
// retrySkipReason 產生「為什麼這輪跳過」的人話（t195）。
// 靜默跳過會讓使用者以為檔案被忽略了——狀態要說得出理由（t195 燈號誠實原則同源）。
func retrySkipReason(m *Manifest, path string, now int64) string {
	e, ok := m.Entries[path]
	if !ok {
		return "暫時跳過"
	}
	if isLocalNetworkText(e.LastError) {
		wait := e.NextRetry - now
		if wait < 0 {
			wait = 0
		}
		// 🔴「後重試」是 explainsWhySkipped 的識別字，不要改掉。
		return fmt.Sprintf("上次這台電腦沒連上網路（不算這份檔案的失敗），%s 後重試｜原因：%s",
			(time.Duration(wait) * time.Second).String(), e.LastError)
	}
	if e.FailCount >= MaxFailBeforeSkip {
		msg := fmt.Sprintf("連續失敗 %d 次，已暫停自動重試（改檔或按「立刻同步」會再試）", e.FailCount)
		if e.LastError != "" {
			msg += "｜原因：" + e.LastError
		}
		return msg
	}
	wait := e.NextRetry - now
	if wait < 0 {
		wait = 0
	}
	msg := fmt.Sprintf("上次失敗（第 %d 次），%s 後重試", e.FailCount, (time.Duration(wait) * time.Second).String())
	// 🔴 leo 2026-08-06：「別人的錯誤一律要顯示給用戶看，不然就會變成我的錯誤，導致客服」。
	//    只講「幾分鐘後重試」等於把上游的錯（Cloudflare 額度用完、檔案本身沒文字）
	//    藏起來 ⇒ 使用者只看得到我們在失敗。真因要一路帶到畫面上。
	if e.LastError != "" {
		msg += "｜原因：" + e.LastError
	}
	return msg
}

// accountsConnected 回答「這份設定連得上知識庫嗎」——**根層有 或 任一帳號有**。
// 抽成函式是為了測得到（見 multiaccount_connected_test.go）。
func accountsConnected(cfg *DirectConfig) bool {
	if strings.TrimSpace(cfg.CypherURL) != "" && strings.TrimSpace(cfg.APIKey) != "" {
		return true
	}
	for _, a := range cfg.Accounts {
		if strings.TrimSpace(a.CypherURL) != "" && strings.TrimSpace(a.APIKey) != "" {
			return true
		}
	}
	return false
}

// rootProgress＝單一資料夾（一份 manifest）算出來的 t210 統計素材。
//
// 為什麼跟 Progress 綁在一起回傳：兩者都是同一份 Manifest 快照的產物，
// 呼叫端（RunDirectOnce）要跨帳號、跨資料夾把它們累加成總量，缺一不可
// ——Progress 少了 StuckReasons 就湊不出「送不上去」展開後的分類統計。
type rootProgress struct {
	Progress     SyncProgress // 這一根的 Total/Done/Pending/Stuck（Unreadable 由呼叫端補，見 progress.go）
	StuckReasons []string     // 已放棄自動重試那些條目的 LastError 原文，交給 ClassifyFailure 分類
	FileTimings  []FileTiming // #458 ④：每份檔最近一次萃取花了多久（成功或模型還沒回）
	// Resync＝這一根的「雲端補送」現況（#140）。**從 manifest 現況重算**，不是本輪計數
	// ——後者在沒事做的那輪會歸零，那正是 2026-08-05 leo 實撞的「明明做完了畫面卻寫等待中」。
	// 沒事＝零值，呼叫端不寫進 status.json（不製造常駐噪音）。
	Resync ResyncStatus
	// Tree＝這一根這一輪算出來的資料夾樹（`inkstone/InkStoneCo#44`，桌面小幫手那半）。
	// 🔴 **就是送上雲端的那一棵**（BuildFolderTree 的產物原件），不是為了畫面另算一份。
	//    呼叫端把它落地成 folder-trees.json，小幫手離線也攤得開（理由見 foldertree.go 檔尾）。
	Tree FolderTree
	// Cards／PendingCards＝這一根換算成「張卡」是多少（`inkstone/arcrun-rag#209`）。
	// 與 Progress 同一個「原地數現況」的做法，不另外維護計數器（計數器會漂）。
	Cards        CardCount
	PendingCards CardCount
}

// qs：這個帳號本輪共用的額度冷卻狀態（跨同帳號的多個監看根，見 quota.go）。
// runNow：整輪 RunDirectOnce 共用的時間點（排序/冷卻判斷一致、好測試）。
func runDirectOnceRoot(cfg *DirectConfig, root string, dryRun bool, qs *quotaState, runNow time.Time) ([]DirectResult, int, *TriggerPayload, rootProgress) {
	results := []DirectResult{}
	exit := 0

	absRoot, err := filepath.Abs(root)
	if err != nil {
		return append(results, DirectResult{Status: "failed", Error: err.Error()}), 1, nil, rootProgress{}
	}
	absManifest, err := filepath.Abs(cfg.manifestPathFor(absRoot))
	if err != nil {
		return append(results, DirectResult{Status: "failed", Error: err.Error()}), 1, nil, rootProgress{}
	}
	cfg.migrateManifestIfNeeded(absRoot, absManifest) // t86b：一次性遷移舊格式帳本
	// arcrun-rag#60：把上一版 daemon 落下的舊卡歸位——沒帶 arcrun- 標記的改名，
	// 位置不對的（第三輪：監看根在筆記庫裡，卡卻落在看得見的 system-dev/wiki/cards/）搬進隱藏目錄。
	// 自動跑而不是叫人下指令——leo 的紅線：「他不該為了保護自己的筆記去學新選項」。
	// 目標已存在就跳過、永不刪檔，見 tidy.go。
	// template 殘留不在這裡處理：那要人確認「這是不是你自己的 repo」，走 `collector tidy`。
	//
	// 🔴 arcrun-rag#105：監看根在版控裡時**一個檔都不動**（MigrateCardNames 自己擋），
	// 這裡負責把「沒動、以及為什麼沒動」講出來——靜默跳過等於讓使用者猜。
	if !dryRun {
		// daemon 自己的工作區先自我忽略，之後落卡/收容/身分標記檔才不會弄髒使用者的
		// git status（#105 驗收條件就是「跑一輪 git status 必須乾淨」）。
		EnsureWorkspaceIgnored(absRoot)
		// inkstone/arcrun-rag#193：升級前長出來的每一層 .wiki 也要對 Windows 檔案總管隱形，
		// 照 wiki 帳本點名補屬性（非 Windows 直接 return，零成本）。新建的由 ensureWikiIgnored 順手掛。
		hideKnownWikiDirs(absRoot)
		mig := MigrateCardNames(absRoot)
		if mig.Moved > 0 {
			results = append(results, DirectResult{
				Type: "warning", Path: absRoot, Status: "skipped",
				Error: fmt.Sprintf("已把 %d 張舊卡片歸位（加上 arcrun- 前綴／搬離筆記軟體看得到的位置）", mig.Moved),
			})
		}
		if mig.Blocked > 0 {
			results = append(results, DirectResult{
				Type: "warning", Path: absRoot, Status: "skipped",
				Error: fmt.Sprintf(
					"這個資料夾在版本控制裡（%s），所以有 %d 個舊卡片我沒有自動整理"+
						"——改名搬移會變成你 git status 上的刪除。要整理請自己跑："+
						"collector tidy --folder %s（先看清單，確認後再加 --apply）",
					mig.RepoRoot, mig.Blocked, absRoot),
			})
		}
	}
	m, err := LoadManifest(absManifest, absRoot)
	if err != nil {
		return append(results, DirectResult{Status: "failed", Error: err.Error()}), 1, nil, rootProgress{}
	}
	m.CloudVersion = cfg.CloudVersion // #196
	m.DaemonVersion = version         // #256：巡邏要比對小幫手自己的版本
	// 2026-08-07 task 3（斷點續傳）：每個事件處理完就立刻存檔，不要等整輪跑完。
	// 舊行為＝整個 for 迴圈跑完才 Save 一次——process 在跑到一半被殺掉（重開機、
	// 換版、當機）時，**已經成功的那些也會遺失**，下次重開等於從頭來過，
	// 且已經花掉的額度/請求全部白費（正是 leo 要求「不從頭來」要防的事）。
	// 改成每個事件收工就存一次：kill 在任何一刻，磁碟上的 manifest 都反映
	// 「這一刻之前已確定成功的事」，下一輪只會處理真正還沒做完的。
	//
	// （#140：定義位置從「Scan() 之後」往上搬到這裡，因為雲端對帳跑在 Scan() 之前
	//  也要落盤——拔掉的章沒存進磁碟，process 被殺掉就等於沒對過帳。內容一字未動。）
	saveManifest := func() {
		if dryRun {
			return
		}
		if serr := m.Save(absManifest); serr != nil {
			results = append(results, DirectResult{Status: "failed", Error: "manifest 存檔失敗（斷點續傳可能失效）：" + serr.Error()})
			exit = 1
		}
	}

	// 🔴 雲端對帳（`inkstone/arcrun-rag#140`，2026-08-26）——**必須在 Scan() 之前**。
	// 它做的唯一一件事是把「雲端已經沒有了」的 ingested 章拔掉；拔完之後
	// 下面那個 Scan() 就會因為 `orig[p].IngestedHash == ""` 自然補一發 added 事件
	// （scan.go 步驟 4 的既有語意「上輪偵測過但 ingest 未成功 → 重試」）
	// ⇒ 補送走的是**既有的**萃取路，既有的單輪上限／失敗退避／額度冷卻全部照舊生效。
	// 放在 Scan() 之後就得再等一輪才會動，且要另外發明一條送件路。見 cloud_audit.go。
	auditErr := ""
	// 🔴 0.18.147（#487）：0.18.144～146 只送了原文段落就記完成、沒有卡的檔，補萃一次（不用重放檔案）。
	if !dryRun && cfg.Extractor != "" && !cfg.passagesOnly() {
		if nu := m.UpgradePassageOnly(func(p string, e *ManifestEntry) bool {
			ok, _ := cfg.passageRouteFor(absRoot, p, e)
			return ok
		}); nu > 0 {
			saveManifest()
			evLog("資料夾 %s：%d 份先前只有原文段落、沒有知識卡的檔，已排進佇列補萃卡", absRoot, nu)
		}
	}
	// arcrun-rag#255：改版前被共用 source_uri 刪光關係的概念卡，內容沒變不會自己重送——升級後排回佇列一次。
	if !dryRun {
		if nq := requeueSharedSourceDocs(cfg, absRoot, m); nq > 0 {
			saveManifest()
			results = append(results, DirectResult{
				Type: "resync", Path: absRoot, Status: "noticed",
				Error: fmt.Sprintf("%d 份大檔先前的關係被誤刪過，已排進佇列重送一次（不再使用 AI）", nq),
			})
		}
	}
	// 省電時延後補送：對帳會把「雲端找不到」的章拔掉、引出一批補送，正是額度吃緊時最不該開的門。
	if ar := auditCloudLedgerUnlessSaving(cfg, absRoot, m, dryRun, runNow); ar != nil {
		auditErr = ar.Err
		if ar.Voided > 0 {
			results = append(results, DirectResult{
				Type: "resync", Path: absRoot, Status: "noticed",
				Error: fmt.Sprintf("雲端上找不到 %d 份先前送過的檔案（對帳了 %d 份，知識庫可能重裝過），已排進佇列自動補送", ar.Voided, ar.Checked),
			})
		}
		if ar.Err != "" {
			// 上游錯誤原文照顯示（leo 2026-08-06：「別人的錯誤一律要顯示給用戶看，
			// 不然就會變成我的錯誤」）。對帳失敗**不設 exit**：它是保險絲不是主流程，
			// 連不上雲端時檔案同步照常走。
			results = append(results, DirectResult{
				Type: "resync", Path: absRoot, Status: "noticed",
				Error: "無法跟雲端核對哪些檔案還在（不影響同步，稍後自動再試）：" + ar.Err,
			})
		}
		saveManifest() // 拔掉的章與對帳時間當下就落盤（斷點續傳同款）
	}

	// #442：停工的檔先逐張對「本地卡 vs 雲端卡」。雲端其實全到＝這不是停工（蓋章、不報）；缺＝記缺哪張並續送。
	// 同樣是保險絲不是主流程：省電時略過、連不上雲端不設 exit。
	if !cfg.SaverMode {
		if rr := reconcileStalledCards(cfg, absRoot, m, dryRun, runNow); rr != nil {
			if rr.Complete > 0 {
				results = append(results, DirectResult{
					Type: "resync", Path: absRoot, Status: "noticed",
					Error: fmt.Sprintf("%d 份先前記成失敗的檔案，逐張對過雲端的卡其實都到了，已改成完成", rr.Complete),
				})
			}
			if rr.Missing > 0 {
				results = append(results, DirectResult{
					Type: "resync", Path: absRoot, Status: "noticed",
					Error: fmt.Sprintf("%d 份停工的檔案雲端缺卡，已排進佇列續送", rr.Missing),
				})
			}
			saveManifest()
		}
	}

	// 🔴 既有卡片的「### 出處」就地修正（`inkstone/Arcrun#167`）——一次性、修完蓋章。
	// 舊卡的出處寫的是 `../<檔名>`（daemon 自己的目錄結構），AI 照著答、使用者走不到。
	// 修產生端只治得了新卡，票上寫死「不能只修新的」⇒ 這裡把本機既有的卡重畫那一塊
	// 並原樣重推（零 LLM，workflow 進門先刪同名舊 blocks ⇒ 取代不疊加）。見 sourcerepair.go。
	if sr := repairSourceBlocksUnlessSaving(cfg, absRoot, m, dryRun, runNow); sr != nil {
		if sr.Repushed > 0 {
			results = append(results, DirectResult{
				Type: "resync", Path: absRoot, Status: "noticed",
				Error: fmt.Sprintf("已修好 %d 份筆記的「原文位置」寫法（從前寫的是程式內部路徑，現在會告訴你在哪台機器、哪個知識庫、庫內哪一個檔）", sr.Repushed),
			})
		}
		if sr.Err != "" {
			results = append(results, DirectResult{
				Type: "resync", Path: absRoot, Status: "noticed",
				Error: "更新「原文位置」時有一份沒成功（不影響同步，稍後自動再試）：" + sr.Err,
			})
		}
		saveManifest()
	}

	// 🔴 遮蔽規則升版 ⇒ 既有卡片就地重掃（inkstone/arcrun-rag#294）——升版才跑、掃完蓋章、零 LLM。
	// 原檔內容沒變小幫手不會重萃，舊規則放過去的卡就永遠帶著原值；見 secretrescan.go。
	if rr := rescanSecretsUnlessSaving(cfg, absRoot, m, dryRun, runNow); rr != nil {
		if rr.Redacted > 0 {
			results = append(results, DirectResult{
				Type: "resync", Path: absRoot, Status: "noticed",
				Error: fmt.Sprintf("已把 %d 份筆記裡的機敏值（%d 處，%s）換成指標，雲端也已更新；要看原值請開原檔", rr.Redacted, rr.Count, strings.Join(rr.Labels, "、")),
			})
		}
		if rr.Err != "" {
			results = append(results, DirectResult{
				Type: "resync", Path: absRoot, Status: "noticed",
				Error: "遮蔽舊筆記裡的機敏值時有一份沒成功（不影響同步，稍後自動再試）：" + rr.Err,
			})
		}
		saveManifest()
	}

	// 🔴 已上雲的舊檔 ⇒ 直接由原檔轉出的文字切段補上（inkstone/arcrun-rag#296 重開）：不經卡、不受卡的字數上限。
	if sr := backfillSourcePassages(cfg, absRoot, m, dryRun, runNow); sr != nil {
		if sr.Done > 0 {
			results = append(results, DirectResult{
				Type: "resync", Path: absRoot, Status: "noticed",
				Error: fmt.Sprintf("已替 %d 份先前整理好的文件，從原檔補上完整的原稿段落（不使用 AI、不改動卡片）", sr.Done),
			})
		}
		if sr.Err != "" {
			results = append(results, DirectResult{
				Type: "resync", Path: absRoot, Status: "noticed",
				Error: "補原稿段落時有一份沒成功（不影響同步，稍後自動再試）：" + sr.Err,
			})
		}
		saveManifest()
	}

	// 🔴 已萃過、但沒送過原稿段落的檔 ⇒ 補送一次（inkstone/Arcrun#343）——每個檔只補一次、零 LLM；見 passagepush.go。
	if pr := repushCardPassages(cfg, absRoot, m, dryRun, runNow); pr != nil {
		if pr.Repushed > 0 {
			results = append(results, DirectResult{
				Type: "resync", Path: absRoot, Status: "noticed",
				Error: fmt.Sprintf("已替 %d 份先前整理好的筆記補上原稿段落（不再使用 AI），之後 AI 回答時可以回原稿查證", pr.Repushed),
			})
		}
		if pr.Err != "" {
			results = append(results, DirectResult{
				Type: "resync", Path: absRoot, Status: "noticed",
				Error: "補原稿段落時有一份沒成功（不影響同步，稍後自動再試）：" + pr.Err,
			})
		}
		saveManifest()
	}

	// 🔴 arcrun-rag#489：以前只上了文件卡的舊檔 ⇒ 把本機已有的概念卡補送上雲（零 AI、page_name upsert 不重複）。
	if cr := repushConceptCards(cfg, absRoot, m, dryRun); cr != nil {
		if cr.Repushed > 0 {
			results = append(results, DirectResult{
				Type: "resync", Path: absRoot, Status: "noticed",
				Error: fmt.Sprintf("已替 %d 份先前整理好的文件補上 %d 張概念卡到雲端（不使用 AI、不改動卡片）", cr.Repushed, cr.Cards),
			})
		}
		if cr.Err != "" {
			results = append(results, DirectResult{
				Type: "resync", Path: absRoot, Status: "noticed",
				Error: "補送概念卡時有一份沒成功（不影響同步，稍後自動再試）：" + cr.Err,
			})
		}
		saveManifest()
	}

	// 2026-08-07 task 3：Scan() 會把 removed 的路徑從 m.Entries 整批拿掉（rebuild 語意，
	// 見 scan.go 步驟 7）——但那只是「偵測到不見了」，不代表下架 POST 已經成功。
	// 沒有這份快照的話，本輪只要有任何一個 added/modified 事件先觸發了下面的
	// incremental saveManifest()，就會把「還沒確認下架成功」的路徑一併存進磁碟，
	// 下一輪 Scan() 兩邊都找不到它 ⇒ 永遠不會再補發 removed 事件、下架永遠不會重試。
	// 先存一份，Scan() 後把這些路徑「暫時放回去」，直到對應的 removed 事件真的成功。
	// 🔴 #246 c18734：同內容併卡的雙胞胎，本尊不在了（刪了／內容變了／資料夾不再監看）⇒ 放回佇列自己萃。
	// 必須在 Scan() 之前：清掉章之後，掃描才會把它當成「曾偵測但從未成功 ingest」補一發 added。
	if !dryRun && cfg.Extractor != "" {
		if n := cfg.sweepOrphanTwins(absRoot, m); n > 0 {
			saveManifest()
		}
	}
	preScanEntries := make(map[string]*ManifestEntry, len(m.Entries))
	for k, v := range m.Entries {
		preScanEntries[k] = v
	}
	// arcrun-rag#104：走訪之前先問「這個資料夾是什麼」——是開發專案就只讀它整理好的
	// wiki（沒有 wiki 才退到文件區），是一般資料夾／筆記庫才全收。見 ingestplan.go。
	plan := PlanIngest(absRoot)

	// #136 驗收 5／6／7：掛上使用者手動開的逃生口。**記得住**就是靠這裡——
	// 這份清單住在磁碟（folder-includes.json），每一輪掃描都重新讀，所以使用者按過的
	// 「收進來」下一輪照樣生效。空清單＝什麼都沒開＝行為與從前完全相同（守「不改預設判準」）。
	plan.ForceIncludeDirs = LoadForceIncludeStore(ForceIncludeStorePath(cfg.Manifest)).For(absRoot)

	// 🔴 2026-08-16：這裡以前還手捏了**第二張**排除表
	//（`skipDirNames := {"system-dev": true}`，daemon-beta task 2 的 template 產物區保護），
	// 而 #104 的排除清單住在 ingestplan.go。**兩張表分居兩處** ⇒ 2026-08-16 讀源碼的人
	// 只看到這一張，就把「排除清單根本沒接上」寫成了真兇——實際上兩張都接上了
	//（下面那行 `Plan: plan` 就是）。誤判本身正是「同一件事有兩個地方管」的代價。
	// ⇒ 那條保護已搬進 IngestPlan（templateOwnedDirNames），連同「curated-wiki 模式
	//   要收的正是 system-dev/wiki」這個例外一起 ⇒ **判準只剩一個地方，沒有第二張表可漏看。**
	payload, err := Scan(absRoot, m, ScanOptions{
		MaxRemovedRatio: cfg.MaxRemoved,
		SkipPaths: map[string]bool{
			absManifest: true,
			// template 代裝的根層 CLAUDE.md 是 CC 設定檔，永遠不是用戶知識（task 2）
			filepath.Join(absRoot, "CLAUDE.md"): true,
		},
		Plan: plan,
	})
	if err != nil {
		return append(results, DirectResult{Status: "failed", Error: err.Error()}), 1, nil, rootProgress{}
	}

	now := runNow.Unix()

	logScanSummary(absRoot, cfg.libraryFor(absRoot), payload)

	// 🔴 `inkstone/arcrun-rag#153` 第二輪：**樹算出來就立刻落地本機，排在所有雲端呼叫之前。**
	//
	// 為什麼非搬到這裡不可（2026-08-28 用 `ARCRUN_TRACE=1` 量出來的，不是推測）：
	// 對一個**健康**的雲端實例，每一發呼叫實測 24〜33 秒
	//（資料夾總覽 26.3s／目錄索引 24.0・24.1・23.5s／送出一份筆記 33.2・44.6s）。
	// 一個 12 層、10 個檔的資料夾，一輪就是十幾分鐘；leo 真正的設定是三個帳號、
	// 好幾千個檔，一輪是好幾小時。**沒有任何一發超過 300 秒，所以逾時與斷路器都不會動**
	// ——這不是卡住，是這一輪還沒輪到寫它。
	//
	// 而這棵樹是**純本機、秒級**算出來的（就在上面那次 Scan 的產物上），
	// 它沒有理由排在十幾分鐘的雲端佇列後面。搬到這裡之後，使用者的資料夾結構
	// 在開跑幾秒內就是對的，即使這一輪還要再跑一小時。
	//
	// 內容一個位元都沒變：BuildFolderTree 吃的是 payload.DirStats／m.Entries／
	// payload.AllExcludedDirs／plan，而從 Scan() 到這裡之間**沒有任何東西動過 m.Entries**
	//（動它的是下面「removed 暫時放回」那段，本來就在原位置之後）。
	// 送上雲端那一發（syncFolderTree）**維持在原來的位置**，用的就是這一棵。
	//
	// StampMachine（`inkstone/Arcrun#180`）：蓋上「這棵樹是哪一台機器算的」。蓋在這裡
	// ——build 之後、Publish 與 sync 之前——所以**本機快照與上雲酬載必然是同一份身分**。
	// 卡片那條路（folderindex／inventory／sourcerepair）用的是同一個 cfg.machineIdentity()，
	// 同一輪只解析一次，兩條路送上去的值必然相同。
	tree := cfg.stampLedger(BuildFolderTree(absRoot, cfg.libraryFor(absRoot), payload.DirStats, m.Entries,
		payload.AllExcludedDirs, plan, runNow).StampMachine(cfg.machineIdentity()).StampDaemonVersion(daemonVersion()), m.Entries, runNow)
	if !dryRun {
		PublishFolderTreeNow(cfg.Manifest, root, tree, runNow)
	}

	// 🔴 `inkstone/arcrun-rag#200`：上面那棵樹是**開始送之前**算的，分子必然停在開工前。
	// 以前它就是本機唯一的一棵——收工合併時用的也是它 ⇒ 2026-09-13 ISEP 送上去 11 份，
	// 畫面每一層照樣 0 / N。
	//
	// ⇒ 每處理完一份檔，就用**同一個函式、同一組分母**、manifest 此刻的分子重算一棵，
	//   立刻落地本機，並把這個資料夾的進度寫進 status.json（live_status.go）。
	//   分母沿用這一輪掃描的結果：一輪途中使用者新丟的檔，本來就要下一輪才算得到。
	//
	// 「removed 暫時放回」的那幾筆不算進樹：它們只是下架重試的記帳，檔案已經不在了
	//（同開工那棵的判準——那棵算的時候它們還沒被放回去）。
	//
	// 🔴 送上 portal 的那棵（syncFolderTree）**不在這裡重送**：每份檔多打一發雲端，
	// 在一發 24〜57 秒的實例上等於把一輪拉長一倍。portal 下一輪掃描就會拿到新的。
	latestTree := tree
	removedNow := map[string]bool{}
	for _, ev := range payload.Events {
		if ev.Type == "removed" {
			removedNow[ev.Path] = true
		}
	}
	liveReport := func(outcome string) {
		if dryRun {
			return
		}
		entries := m.Entries
		if len(removedNow) > 0 {
			entries = make(map[string]*ManifestEntry, len(m.Entries))
			for k, v := range m.Entries {
				if !removedNow[k] {
					entries[k] = v
				}
			}
		}
		latestTree = cfg.stampLedger(BuildFolderTree(absRoot, cfg.libraryFor(absRoot), payload.DirStats, entries,
			payload.AllExcludedDirs, plan, runNow).StampMachine(cfg.machineIdentity()).StampDaemonVersion(daemonVersion()), entries, runNow)
		PublishFolderTreeNow(cfg.Manifest, root, latestTree, runNow)
		cfg.guard.fileFinished(root, outcome, m.Progress())
	}

	// 結構先行（InkStoneCo#43，2026-08-15）：掃描一結束（純本機、免費、秒級）就先把
	// 「這個資料夾有哪些檔案／最近改了什麼」送上知識庫，**不等 LLM 萃取、不受額度影響**
	// ——走 rag_ingest_card（零 LLM 的機械收口），所以刻意放在：
	//   ① 逐檔萃取迴圈之前——萃取可能要跑幾小時（積壓）甚至幾天（等額度），
	//     結構性問題不該跟它排同一條隊；
	//   ② qs.inCooldown 的閘之外——額度撞牆期間這正是使用者唯一還能問的東西；
	//   ③ 「removed 暫時放回」之前——總覽反映檔案系統**現況**，剛刪掉的檔
	//     不該還列在清單上（放回只是下架重試的記帳，不是現況）。
	// 冪等與失敗處理見 syncInventory 註解；失敗不設 exit（加值層壞了不擋檔案同步）。
	if invRes := syncInventory(cfg, absRoot, m, len(payload.Events) > 0, dryRun, runNow); invRes != nil {
		results = append(results, *invRes)
		if invRes.Status != "planned" {
			saveManifest() // 記住 inventory_hash／失敗退避（斷點續傳同款：當下就落盤）
		}
	}

	// 碎形目錄索引（`inkstone/Arcrun#146`，leo 2026-08-19「每個巢狀資料夾都要有 index，
	// 且每一層指向子層次目錄」）：接在總覽卡後面，同一個理由放在萃取迴圈之前——
	// 目錄結構是本機掃一遍就有的答案，不該跟 LLM 排同一條隊、不該被額度牆擋住。
	// 一卡一關聯（見 folderindex.go 檔頭）⇒ 單一請求恆定 1 條 rel，不受資料夾數量影響。
	if fcRes := syncFolderCards(cfg, absRoot, m, len(payload.Events) > 0, dryRun, runNow); len(fcRes) > 0 {
		results = append(results, fcRes...)
		if fcRes[0].Status != "planned" {
			saveManifest() // 同上：folder_card_hashes 當下就落盤，斷點續傳才接得上
		}
	}

	// InkStoneCo#44 線 A（leo 2026-08-17）：把「這個資料夾長什麼樣、每一層同步了幾份／
	// 總共幾份」送上 portal。與上面的總覽卡刻意分開——那張是給檢索用的 markdown 卡，
	// 這棵是給畫面用的結構化資料，消費者不同（理由全文見 foldertree.go 檔頭）。
	//
	// 位置與總覽卡同一段的三個理由完全通用（不等 LLM／在額度閘之外／反映現況），
	// 再加第四個**只屬於它**的：**空資料夾一個事件都不會有**（arcrun-rag#106 的情境本身），
	// 所以它不能被任何「有事件才做」的閘擋住——分子分母都由現況算出，靜止時
	// 內容雜湊自然擋住重送，不需要事件當第二道閘。
	treeSendFailed := false
	if treeRes := syncFolderTree(cfg, absRoot, m, tree, dryRun, runNow); treeRes != nil {
		treeSendFailed = treeRes.Status == "failed"
		results = append(results, *treeRes)
		if treeRes.Status != "planned" {
			saveManifest() // 記住 folder_tree_hash／失敗退避
		}
	}

	// 承上：把本輪偵測到的 removed 路徑暫時放回 m.Entries，直到迴圈裡真的處理到它、
	// POST 成功才由「removed」分支明確刪除。失敗或本輪還沒輪到（單輪上限）都維持放回的狀態，
	// 下一輪自然重新偵測、重新嘗試下架——不會因為別的事件先存檔而被誤永久跳過。
	for _, ev := range payload.Events {
		if ev.Type == "removed" {
			if e, ok := preScanEntries[ev.Path]; ok {
				m.Entries[ev.Path] = e
			}
		}
	}

	// InkStoneCo#44 ⑩：改名／搬移後,舊路徑在雲端知識庫裡要跟著下架,否則舊卡永久留著
	// （純改檔名）或同一份文件在庫裡變兩套（搬到別的資料夾,新舊頁名相同）。
	// renamed 事件只在 removed×added 配對到的那一輪出現一次（見 scan.go 步驟 3),
	// 下一輪不會再有機會補發——所以「這個舊路徑要下架」必須在偵測到的當下就
	// 寫進 manifest（QueueTakedown,持久化),不能只靠事件迴圈處理到才記,否則單輪
	// 上限（perRunCap）把它排除在外、或這輪下架失敗時就會永久遺失這個待辦。
	for _, ev := range payload.Events {
		if ev.Type == "renamed" && ev.OldPath != "" {
			m.QueueTakedownOf(ev.OldPath, pageNameOf(ev.OldPath), preScanEntries[ev.OldPath])
		}
	}
	if len(m.PendingTakedowns) > 0 && !dryRun {
		saveManifest()
	}

	// 2026-08-07 pacing task 1：新改的檔優先＋單輪上限。
	//   - 排序：把 payload.Events 依檔案 mtime 由新到舊重排（不動送雲端的 payload 本身，
	//     只重排這裡的本機處理佇列——見 sortEventsNewestFirst 註解）。
	//   - 上限：巨量積壓（實據 27,164 檔）不該一輪湧完；超過上限的事件本輪不碰，
	//     manifest 未標 ingested ⇒ 下一輪 Scan() 自然重新出現（且若使用者這期間
	//     寫了新檔，新檔的 mtime 更新，下一輪排序會插到最前面，不會被積壓卡住）。
	//
	// 🔴 arcrun-rag#104 comment 4480（t217，2026-08-27）：cap 過去套在「排序後的原始
	// 清單」上，而不是套在「這輪真的會被嘗試」的事件上。退避中／已達重試上限的檔案
	// 不會因為正在退避就往後排（mtime 沒變、排序不變）⇒ 只要前 perRunCap 名一直是
	// 同一批持續失敗的檔案，它們就會**永久佔滿名額**，排在後面的事件不管跑幾輪都
	// 排不到——這正是 leo 實測到的「1691→1880→1936 筆從不減少」，佇列本身就是問題。
	// 修法：cap 改套在 partitionRetryEligible 分出來的 ready（會真的嘗試）事件上；
	// 退避中的事件（waiting）不佔嘗試名額，讓排在它們後面、真正還沒被嘗試過的事件
	// 有機會遞補上來。waiting 仍要展示（診斷用、不是安靜消失），但同樣設一個上限，
	// 避免巨量積壓（實據 KB 資料夾 ~1900 筆退避中）把單輪結果與 status.json 灌爆。
	orderedEvents := sortEventsNewestFirst(absRoot, payload.Events)
	perRunCap := cfg.effectiveMaxEventsPerRun()
	if cfg.SaverMode && perRunCap > saverMaxEventsPerRun {
		perRunCap = saverMaxEventsPerRun // 省電：單輪少送，剩下的排到下一輪（#240 c18058）
	}
	readyEvents, waitingEvents := partitionRetryEligible(m, orderedEvents, now, cfg.ForceSync, qs.inCooldown(runNow))

	deferredCount := 0
	if len(readyEvents) > perRunCap {
		deferredCount = len(readyEvents) - perRunCap
		readyEvents = readyEvents[:perRunCap]
	}
	visibleWaiting := waitingEvents
	if len(visibleWaiting) > perRunCap {
		deferredCount += len(visibleWaiting) - perRunCap
		visibleWaiting = visibleWaiting[:perRunCap]
	}
	orderedEvents = append(readyEvents, visibleWaiting...)

	// 🔴 inkstone/Arcrun#297（leo 2026-10-10「先搞定整個萃到上傳流程」）：同一個帳號、同一個資料夾內
	// 多份檔**同時**處理。以前一份檔做完才換下一份（萃取一發＋收卡一發，每份 30～60 秒），
	// geek 9,000+ 檔實測穩定在每小時約 100 張，D1 已不是瓶頸（c18564）；瓶頸是這裡逐檔等。
	//
	// 做法：只有「等雲端」的那幾發（萃取、送出收卡、直送）放掉狀態鎖在途；其餘所有碰
	// manifest／額度狀態／結果清單／畫面進度的事都在 stateMu 底下，所以
	// ① 每份檔的判斷順序與舊制逐行相同（額度冷卻、帳號沒回應、路在退避、逐檔退避……一道不少）；
	// ② 這些閘看的是共用狀態——前一份檔撞牆，後面排隊的檔進門時就會看到（不會一起去撞）；
	// ③ 同時在途的份數有上限，並由 fileLane 依雲端反應自動收斂（見 filelane.go）。
	// 每份檔把自己的結果放進 perEvent[idx]，最後按原本的事件順序併回 results（輸出順序不隨並行改變）。
	var stateMu sync.Mutex // 守：m、qs、results、exit、saveManifest、liveReport
	var paceGate sync.Mutex
	laneMax := cfg.effectiveFileConcurrency(dryRun)
	laneHost := instanceHostOf(cfg.CypherURL)
	lane := newFileLane(laneMax, laneStartFor(laneHost, laneMax, directNow()))
	registerLane(lane) // #487：按了「立即同步」時叫醒排隊的檔
	defer unregisterLane(lane)
	perEvent := make([][]DirectResult, len(orderedEvents))

	// #246 c18734：同內容併卡的索引（用到才建；在 stateMu 底下呼叫）。
	var twinsIx *twinIndex
	getTwins := func() *twinIndex {
		if twinsIx == nil {
			twinsIx = cfg.buildTwinIndex(absRoot, m)
		}
		return twinsIx
	}

	handleContent := func(idx int, ev Event) {
		stateMu.Lock()
		defer stateMu.Unlock()
		var out []DirectResult
		handleStarted := time.Now()
		evLog("檔 %s：開始處理（%s，第 %d/%d 件，資料夾 %s）", ev.Path, ev.Type, idx+1, len(orderedEvents), filepath.Base(absRoot))
		defer func() {
			perEvent[idx] = out
			logFileOutcome(ev.Path, out, time.Since(handleStarted))
		}()

		// renamed 在 direct 模式視同 added：內容未變但為求 kbdb 有這頁名的卡，重送一次萃取
		//（頁名可能改變＝要新頁名的卡）。新路徑這邊的冪等由 kbdb 端承擔（同頁名覆蓋語意）；
		// 舊路徑那邊不會自動消失——上面已經把 ev.OldPath 排進 m.PendingTakedowns，
		// 這裡送完新卡之後、本函式結尾會補打下架（InkStoneCo#44 ⑩）。
		res := DirectResult{Type: ev.Type, Path: ev.Path, At: directNow().Format(time.RFC3339)}
		// 2026-08-07 pacing task 2：帳號還在額度冷卻中 → 這輪連試都不試。
		// 這不是這個檔的問題（不記 FailCount/退避——那是「這個檔」的病歷，
		// 額度用完是「整個帳號」的狀態，混在一起會讓退避階梯失真）。
		// 放在 ShouldRetry 之前：冷卻是更高層級的條件，沒必要先算退避訊息又蓋掉。
		if qs.inCooldown(runNow) {
			res.Status = "skipped"
			res.Error = qs.noticeNow(runNow).Combined()
			out = append(out, res)
			return
		}
		// 🔴 #153：這個**帳號**這一輪已經被判定沒有回應 ⇒ 連試都不試。
		// 與上面的額度冷卻同一層、同一個理由：這不是這個檔的問題，
		// 記進它的病歷（FailCount／退避階梯）會讓一次雲端沒回應，
		// 變成一整批檔案「已放棄自動重試」——那是把別人的停機算在使用者頭上。
		// 沒有這道閘的話，一個沒有回應的帳號會讓這一輪繼續逐檔去撞，
		// 每撞一次就是一個 Budget，25 個檔就是幾十分鐘。
		if note := cfg.unreachableNote(); note != "" {
			res.Status = "skipped"
			res.Error = note
			out = append(out, res)
			return
		}
		// 🔴 `inkstone/arcrun-rag#121`：這個檔要送去的那條雲端路正在退避 ⇒ 連萃取都不做。
		// 與上面兩道閘同一層、同一個理由：路壞了不是這個檔的錯，不記 FailCount；
		// 而且先擋在萃取之前——送不出去的卡，萃了只是白燒一份 AI 額度。
		{
			routeURL := cfg.triggerURL(cfg.IngestWF)
			if cfg.Extractor != "" {
				routeURL = cfg.triggerURL(cfg.CardIngestWF)
			}
			if note := cfg.routeNote(routeURL); note != "" {
				res.Status = "skipped"
				res.Error = note
				out = append(out, res)
				return
			}
			// 萃取本身也是一條路（workers-ai 打的正是這台知識庫的 /portal/daemon/extract），
			// 2026-09-13 真機上打最多的就是它——同一道閘。
			if cfg.Extractor == "workers-ai" {
				if note := cfg.routeNote(workersAIExtractURL(cfg.CypherURL)); note != "" {
					res.Status = "skipped"
					res.Error = note
					out = append(out, res)
					return
				}
			}
		}
		// 🔴 #201：從沒送上去過的**空白**純文字檔（Logseq 自動開的空日記最常見）⇒ 不送。
		// 舊版照送，雲端回 400「page_name 與 text 必填」，這個檔被記成失敗、記滿 8 次永久暫停，
		// 資料夾於是永遠掛著一個 ⚠。leo 的 KB 有 12 份就是這樣（全是 0 位元組的日記）。
		// 記成「已處理、沒有卡上雲」：之後寫了內容，雜湊一變就會照常送。
		// 🔴 放在逐檔退避（ShouldRetry）**之前**：那批已經被舊版記滿 8 次的空檔，
		//   也要在這裡被重新判成「空白略過」，不然它們會永遠掛著舊的暫停紀錄
		//   （0.18.54 在 leo 的 Mac 上第一輪實撞：6 份還顯示「連續失敗 8 次｜HTTP 400」）。
		// 已經送上去過、後來才被清空的檔不走這裡（那是「要不要下架」的題目，不在這一刀）。
		if !dryRun && cfg.Extractor != "" && IsPlainText(ev.Path) {
			if e := m.Entries[ev.Path]; e != nil && e.IngestedHash == "" && e.Size <= emptyProbeMaxBytes {
				if raw, rerr := os.ReadFile(filepath.Join(absRoot, filepath.FromSlash(ev.Path))); rerr == nil && strings.TrimSpace(string(raw)) == "" {
					m.MarkIngestedBy(ev.Path, ev.SourceHash, now, cfg.Extractor)
					m.MarkNoCloudCard(ev.Path)
					saveManifest()
					res.Status = "skipped"
					res.Error = "空白檔案，沒有內容可以整理（寫了內容之後會自動送）"
					out = append(out, res)
					return
				}
			}
		}
		// 🔴 t195 止血點：這個檔剛失敗過且還在退避窗口內 → 這輪跳過。
		//   沒有這道閘時的實測災情：`小果被AFTEE詐貸.pdf` 因雲端 401 失敗，
		//   每輪重掃又被當成新檔 ⇒ **1387 輪、跨 11 小時**，且它排在佇列前面，
		//   **整個資料夾的同步被一個壞檔拖住**（leo：「原先萃檔案速度也快，
		//   現在也花了十幾分才萃完」——萃取沒變慢，慢的是重試）。
		//   退避階梯 1m→5m→15m→1h→6h；連續失敗 8 次後暫停自動重試。
		//   使用者改檔（hash 變）或按「立刻同步」時仍會重試，不會永久卡死。
		if !m.ShouldRetry(ev.Path, now, cfg.ForceSync || lane.syncNowPressed()) {
			res.Status = "skipped"
			res.Error = retrySkipReason(m, ev.Path, now)
			if e := m.Entries[ev.Path]; e != nil && e.LastFailAt > 0 {
				res.LastFailAt = time.Unix(e.LastFailAt, 0).Format(time.RFC3339) // #201：那次失敗真正的時間
			}
			out = append(out, res)
			return
		}
		full := filepath.Join(absRoot, filepath.FromSlash(ev.Path))
		content, rerr := os.ReadFile(full)
		if rerr != nil {
			res.Status, res.Error = "failed", "讀檔失敗："+rerr.Error()
			m.MarkFailed(ev.Path, now, res.Error) // t195：讀不到的檔也退避（權限／被鎖／壞掉的外接碟）
			saveManifest()
			liveReport("failed") // #200
			out = append(out, res)
			exit = 1
			return
		}
		if dryRun {
			res.Status = "planned"
			out = append(out, res)
			return
		}
		// 🔴 inkstone/arcrun-rag#296：敘述類的新檔先切段進向量層、不萃卡（passages.go）。
		// 放在「同內容併卡」之前：走新路的檔沒有卡，不參與 twin 的本尊／雙胞胎記帳。
		if cfg.Extractor != "" {
			if ok, _ := cfg.passageRouteFor(absRoot, ev.Path, m.Entries[ev.Path]); ok {
				if handled := func() bool {
					// 🔴 0.18.147（inkstone/arcrun-rag#487，leo 12-23「Mac 也不產生 Wiki，根本壞了」）：
					// 原文段落送完**不再直接記完成**——接著走下面既有的萃卡路，卡片送完才蓋章。
					// 段落上次已經送完（同一版原稿）⇒ 這輪只做萃卡，不重送段落。
					prevImgUsed := -1
					if e := m.Entries[ev.Path]; e != nil && e.PassagesSentHash != "" && e.PassagesSentHash == ev.SourceHash {
						if !e.PassagesImagesPending() {
							evLog("檔 %s：原文段落上次已送完（%d 段），這輪只做萃卡", ev.Path, e.PassagesSentCount)
							return false
						}
						// 0.18.150（#487 第 98 則）：上次送段落時，含大圖的頁還有沒讀到的 ⇒ 這輪再讀、讀到更多就補送。
						prevImgUsed = e.PassagesImageUsed
						evLog("檔 %s：原文段落上次是用 %d/%d 頁圖片的文字切的，這輪再檢查有沒有讀到更多頁", ev.Path, e.PassagesImageUsed, e.PassagesImageTotal)
					}
					ownFail := m.HasOwnFailure(ev.Path)
					prevCount := 0
					if e := m.Entries[ev.Path]; e != nil {
						if e.PassageMode {
							prevCount = e.PassageCount
						}
						if e.PassagesSentCount > prevCount {
							prevCount = e.PassagesSentCount
						}
					}
					stateMu.Unlock()
					paceGate.Lock()
					paceFor(cfg)
					paceGate.Unlock()
					evLog("檔 %s：走原文切段路（不萃知識卡），開始轉文字並送上知識庫", ev.Path)
					passageStarted := time.Now()
					n, kind, imgUsed, imgTotal, imgSkipped, perr := cfg.ingestPassagesOfImg(stepIngestPassages.on(ev.Path), absRoot, ev.Path, content, ev.SourceHash, prevCount, ownFail, prevImgUsed)
					evLog("檔 %s：原文切段路結束，花 %s，切成 %d 段，圖頁 %d/%d，%s，結果：%s", ev.Path, evSec(time.Since(passageStarted)), n, imgUsed, imgTotal,
						map[bool]string{true: "沒有讀到更多頁、不重送", false: "已送出"}[imgSkipped], evErr(perr))
					stateMu.Lock()
					if kind == docKindTable {
						return false // 內文大半是表格：回到舊路，照舊預先編譯
					}
					if perr != nil && !cfg.passagesOnly() && kind != docKindTable && !isLocalNetworkErr(perr) && !isRouteBackoff(perr) {
						// 預設模式（LLM Wiki）：段落送失敗不擋完成，照樣接著萃卡；段落由背景補送（backfillSourcePassages）。
						evLog("檔 %s：原文段落沒送成（%s），不擋知識卡，之後背景補送", ev.Path, evErr(perr))
						return false
					}
					if perr != nil {
						if isQuotaExhausted(perr.Error()) || isStallError(perr) || strings.Contains(perr.Error(), "429") {
							lane.pressure()
						}
						if isRouteBackoff(perr) || isLocalNetworkErr(perr) {
							res.Status = "skipped"
							res.Error = perr.Error()
							if isLocalNetworkErr(perr) {
								res.Error = networkDownNote(cfg, perr)
								m.MarkNetworkUnavailable(ev.Path, now, perr.Error())
							}
						} else {
							res.Status, res.Error = "failed", perr.Error()
							res.Detail = upstreamDetail(perr)
							m.MarkFailed(ev.Path, now, failureWithUpstream(res.Error, res.Detail))
							exit = 1
						}
						saveManifest()
						liveReport(res.Status)
						out = append(out, res)
						return true
					}
					if cfg.passagesOnly() {
						// 「問到才整理」：段落送完就是完成，不萃卡。
						lane.good()
						res.Status = "ingested"
						m.MarkPassagesIngested(ev.Path, ev.SourceHash, now, n)
						qs.DailyCount++
						saveManifest()
						liveReport(res.Status)
						out = append(out, res)
						return true
					}
					// 段落送上去了，但還沒有卡 ⇒ **還不是完成**：只記「段落已送」，不蓋 IngestedHash 的章，
					// 讓下面的萃卡路接著做；萃卡失敗時下一輪只重做萃卡（上面那道短路）。
					lane.good()
					if !imgSkipped {
						m.MarkPassagesSent(ev.Path, ev.SourceHash, n)
						m.MarkPassagesImages(ev.Path, imgUsed, imgTotal)
					}
					saveManifest()
					evLog("檔 %s：原文段落已送上知識庫（%d 段），接著萃知識卡，卡送完才算完成", ev.Path, n)
					return false
				}(); handled {
					return
				}
			}
		}
		// 🔴 同內容的檔只萃一張卡（inkstone/arcrun-rag#246 c18722／c18734，細節見 contenttwin.go）：
		// 內容（hash）和別份已上雲的檔一模一樣 ⇒ 不萃、不上雲，只在那張卡的「### 出處」多寫一行。
		// 撞名不是用戶的錯，也不是錯誤：hash 一樣擇一並指向它，hash 不一樣就各自一張卡（wikishape 消歧）。
		var tw *twinIndex
		if cfg.Extractor != "" && ev.SourceHash != "" {
			tw = getTwins()
			canon, found := tw.find(ev.SourceHash, absRoot, ev.Path)
			if e := m.Entries[ev.Path]; e != nil && e.TwinPath != "" {
				prev := twinRef{e.TwinRoot, e.TwinPath}
				if !found || canon != prev || e.IngestedHash != ev.SourceHash {
					// 內容變了或改指別的本尊：先從舊本尊的卡上拿掉自己這一行（盡力而為，不擋這份檔）。
					e.TwinRoot, e.TwinPath = "", ""
					e.TwinOriginPending = false
					origins := cfg.twinOrigins(prev, absRoot, m, nil, nil)
					stateMu.Unlock()
					paceGate.Lock()
					paceFor(cfg)
					paceGate.Unlock()
					_ = cfg.refreshCanonCard(prev, origins)
					stateMu.Lock()
				}
			}
			if found {
				evLog("檔 %s：內容和 %s 一模一樣（雙胞胎）⇒ 不萃取、不送模型、不產卡，直接記為完成並指向它", ev.Path, canon.Path)
				// 🔴 #209 c10693：雙胞胎只記帳，**不在這裡推本尊的卡**。
				// 本尊的卡在雲端是整張刪掉重寫（出處變了＝卡雜湊變了），一次一整張卡的寫入列。
				// 以前這裡每份雙胞胎各推一次：使用者新加三個資料夾、裡面有已傳完的檔的副本，
				// 舊資料夾那些**完全沒改過**的卡就各被重寫三次——「昨天傳完的，按立刻同步又在送」。
				// 現在先蓋章＋標記待補，這一輪所有資料夾處理完之後由 flushTwinOrigins
				// 每張本尊的卡只推一次（而且省電／額度冷卻時不推）。
				m.MarkIngestedBy(ev.Path, ev.SourceHash, now, cfg.Extractor)
				m.SettlePassagesSent(ev.Path)
				m.MarkNoCloudCard(ev.Path) // 它自己沒有卡上雲：雲端對帳不要為它重萃
				if e := m.Entries[ev.Path]; e != nil {
					e.TwinRoot, e.TwinPath = canon.Root, canon.Path
					e.TwinOriginPending = true
				}
				res.Status = "ingested"
				res.Error = twinNote(canon)
				saveManifest()
				liveReport(res.Status)
				out = append(out, res)
				return
			}
			if !tw.claim(ev.SourceHash, absRoot, ev.Path) {
				// 同內容的另一份正在萃：這輪先不動，等它落地後下一輪併成同一張卡（不記失敗、不燒額度）。
				res.Status = "skipped"
				res.Error = "有一份內容一模一樣的檔正在整理，整理好後會併成同一張卡"
				out = append(out, res)
				return
			}
			defer tw.release(ev.SourceHash, absRoot, ev.Path)
		}
		// 2026-08-07：每次要觸發雲端（萃取／POST）之前先節流一下。
		// 🔴 inkstone/Arcrun#297：多份檔同時處理時，節流改成「啟動間隔」——
		// 一次只放一份檔通過這道閘睡完間隔，所以兩份檔的啟動之間至少隔 directPaceInterval，
		// 與舊制逐檔睡一次的總請求節奏相同；睡的時候不握狀態鎖（別份檔的收尾不被它擋住）。
		stateMu.Unlock()
		paceGate.Lock()
		paceFor(cfg)
		paceGate.Unlock()
		stateMu.Lock()
		if cfg.Extractor != "" {
			// 四步定稿：本地萃卡 → 每張卡 POST rag_ingest_card（原文不出機）
			// 🔴 `inkstone/Arcrun#167`：卡片的「### 出處」要寫得出「哪台機器 ／
			//    哪個庫 ／ 庫內什麼路徑」，所以萃卡前先把這三件備好交給塑形層。
			//    三件與下面 cardBody 送雲端的 machine/library/path 是**同一組值**
			//    ——卡上寫的與雲端存的從此對得起來（不再各說各話）。
			cardOrigin := SourceOrigin{
				MachineLabel: cfg.machineIdentity().Label,
				Library:      cfg.libraryFor(absRoot),
				LibraryPath:  ev.Path,
			}
			var cards []string
			var xerr error
			// #493：重新萃取會覆寫本機的卡名單 ⇒ 先記下雲端現在有哪幾張概念卡，換了名字的才收得到。
			cardsBefore := planTakedownCalls(absRoot, ev.Path, true)
			extractSlow := false // #458：這一發等到逾時（模型回得太慢）
			extractTookSec := 0  // #458：這一發花了幾秒（成功或逾時都記）
			switch cfg.Extractor {
			case "workers-ai":
				// t181（leo 08-04 最優先）：走自己雲端實例的 Workers AI ⇒ **免金鑰**。
				// 用戶不必去 Google 申請、也不受 Google 帳號被 flag 影響。
				// 🔴 t182：雲端還沒更新時**不在這裡默默退回別條路**。
				// leo 08-04 指定的設計是「掃一次、把狀態講出來」：
				//   「沒裝好就顯示 workers AI 還沒通，一旦通了就顯示可用」
				// ⇒ 探測在 RunDirectOnce（ProbeWorkersAI），結果寫進 status.json，
				//   托盤那行「狀態：」直接告訴用戶該做什麼。
				// 靜默退回會讓用戶**永遠不知道自己的雲端還沒更新**——正是要避免的黑箱。
				// #153：萃取也是一發會等很久的網路呼叫，而 workers-ai 打的正是
				// **使用者自己的那台雲端實例**——跟上面那些收口是同一台。
				// 它有自己的 client timeout，但沒有人在數「這個帳號已經連續幾發
				// 等不到回覆」⇒ 漏掉這一格的話，單輪上限 25 個檔會變成 25 次
				// 各自的等待，同一輪照樣走不完。
				//
				xgate := cfg.openGate(stepExtractDoc.on(ev.Path))
				// #121：先前失敗過的檔再失敗，不算「路壞了」；#201：斷網那種不算前科
				ownFail := m.HasOwnFailure(ev.Path) // 先讀（要握鎖），再放鎖去等雲端
				slowTries := 0                      // #458：這份檔先前已經「模型回得太慢」幾次 ⇒ 這一發等久一點
				if e := m.Entries[ev.Path]; e != nil {
					slowTries = e.SlowTries
				}
				stateMu.Unlock() // 🔴 #297：等雲端（秒到分鐘級）時不握鎖，別份檔才能同時在途
				lane.modelEnter() // #487：按了立即同步後，排隊的檔放行，但叫模型仍受上限管
				extractStarted := time.Now()
				evLog("檔 %s：送出萃取（先前慢過 %d 次）", ev.Path, slowTries)
				extractsInFlight.Add(1)
				cards, xerr = extractWithWorkersAIWait(cfg.CypherURL, cfg.APIKey, absRoot, ev.Path, cardOrigin,
					ownFail, slowTries)
				extractsInFlight.Add(-1)
				lane.modelLeave()
				extractTookSec = int(math.Ceil(time.Since(extractStarted).Seconds())) // 不足 1 秒記 1 秒（0＝沒有時間帳）
				evLog("檔 %s：萃取回來，等了 %s，解析出 %d 張卡，結果：%s", ev.Path, evSec(time.Since(extractStarted)), len(cards), evErr(xerr))
				stateMu.Lock()
				xgate.release()
				if xerr == nil {
					xgate.ok()
				}
				// 🔴 #458：萃取等到逾時＝模型回得太慢，**不是**這個知識庫沒有回應 ⇒ 不進斷路器的帳
				// （進了的話，連續兩份慢檔就讓整個帳號這一輪被跳過，其他檔也跟著等）。
				// 這台到底活不活著，每輪開頭的 stepProbeAI 已經問過了。
				if isStallError(xerr) {
					extractSlow = true
				} else {
					xerr = xgate.record(xerr) // 其餘錯誤原樣往下走
				}
			default:
				// RunDirectOnce 開頭已把舊值正規化成 workers-ai；走到這裡代表 config 有沒見過的值
				// ——誠實報錯，不要靜默跳過（禁假綠）。
				xerr = fmt.Errorf("不支援的萃取方式 %q（支援：workers-ai）", cfg.Extractor)
			}
			// arcrun-rag#213：續讀機制的「還沒讀完」不是失敗——是有進度的成功。
			// 從 xerr 認出這個訊號，改走下面的上傳＋partial 收尾，
			// 不進入失敗／斷網那兩條會記退避或蓋錯章的路。
			var inProgress *extractInProgress
			if xerr != nil {
				if pe, isPartial := asExtractInProgress(xerr); isPartial {
					inProgress = pe
					cards = pe.Cards
					xerr = nil
				}
			}
			if xerr != nil && extractSlow {
				// 🔴 inkstone/arcrun-rag#458：模型回得太慢不是失敗（客戶用什麼模型、跑在什麼硬體上，
				// 我們沒辦法限制）。不記失敗、不排退避、不進 8 次停工；這份檔是「處理中」，
				// 下一輪接著整理、而且等得更久（MarkSlow 加 SlowTries ⇒ slowScaledTimeout）。
				// 狀態沿用 #213 的 partial（有進度、不算失敗、不進失敗清單）。
				lane.pressure() // 慢 ⇒ 並行數減半，別再同時壓好幾份給同一個模型
				m.MarkSlow(ev.Path, now, extractTookSec)
				res.Status = "partial"
				if e := m.Entries[ev.Path]; e != nil {
					res.Error = e.LastError
				} else {
					res.Error = slowModelErr(extractTookSec)
				}
				saveManifest()
				liveReport("partial")
				out = append(out, res)
				return
			}
			if xerr != nil && isLocalNetworkErr(xerr) {
				// 🔴 #201：這台電腦根本沒連出去（DNS 查不到／網路不通）⇒ 不是這個檔的失敗。
				// 舊版照樣 MarkFailed ⇒ Mac 睡醒那幾秒就能把一批檔記滿 8 次、永久暫停。
				res.Status = "skipped"
				res.Error = networkDownNote(cfg, xerr)
				m.MarkNetworkUnavailable(ev.Path, now, "本地萃取失敗："+xerr.Error())
				saveManifest()
				out = append(out, res)
				return
			}
			if xerr != nil && (isQuotaExhausted(xerr.Error()) || isStallError(xerr) || strings.Contains(xerr.Error(), "429")) {
				lane.pressure() // #297：撞額度／等到超時／被限速 ⇒ 並行數減半（撞限就退，不打爆）
			}
			if xerr != nil {
				// 2026-08-07 task 2：Workers AI 每日免費額度用完是**已知的上游狀況**
				// （wiki mistakes.md 2026-08-06），不是 bug——不能讓使用者看到裸露的
				// 「4006」「HTTP 502」，要換成三句話（成就／出口／保證），且不能再
				// 每輪繼續撞同一面牆（qs.markHit 設定帳號層級的冷卻，下一個事件、
				// 下一輪都會被上面的 qs.inCooldown 擋下，不再嘗試萃取）。
				if isQuotaExhausted(xerr.Error()) {
					qs.markHit(runNow, xerr.Error())
					res.Status, res.Error = "failed", qs.noticeNow(runNow).Combined()
				} else {
					res.Status, res.Error = "failed", "本地萃取失敗："+xerr.Error()
				}
				// t195：萃取階段失敗同樣要記退避。**這條路徑比上傳更早**，
				// 漏記的話（連不上知識庫、金鑰壞、模型錯）照樣每輪重撞。
				m.MarkFailed(ev.Path, now, res.Error)
				saveManifest()
				liveReport("failed") // #200
				out = append(out, res)
				exit = 1
				return
			}
			// 🔴 0.18.147（#487）：走「先送原文段落、再萃卡」的檔，萃卡回來一張卡都沒有、
			//   而原文其實有一大段字 ⇒ 不當成完成（那是模型沒給出可用的卡，不是這份檔真的沒概念）。
			//   記失敗、照退避重試；段落已經上去了，不會重送。字很少的檔（收據、空白頁）照舊算合法的空結果。
			if xerr == nil && inProgress == nil && len(cards) == 0 {
				if e := m.Entries[ev.Path]; e != nil && e.PassagesSentHash != "" && e.PassagesSentHash == ev.SourceHash {
					if n := utf8.RuneCountInString(lintSourceText(absRoot, ev.Path, content)); n >= emptyCardsSuspectRunes {
						evLog("檔 %s：萃卡回來 0 張卡，但原文有 %d 字 ⇒ 不記完成，排退避重試", ev.Path, n)
						res.Status, res.Error = "failed", "本地萃取失敗：模型沒有回傳可用的知識卡"
						m.MarkFailed(ev.Path, now, res.Error)
						saveManifest()
						liveReport("failed")
						out = append(out, res)
						exit = 1
						return
					}
				}
			}
			if inProgress == nil {
				m.QueueStaleCards(ev.Path, staleTakedowns(cardsBefore, ev.Path, cards), cards)
				saveManifest()
			}
			ok := true
			routeSkipped := false // #121：卡是被「路在退避」擋下的（沒打出去）
			// InkStoneCo#44 ④（2026-08-15）：一份文件產「文件卡＋N 張概念卡」
			// （cards[0]＝文件卡）。雲端 rag_ingest_card 以 page_name upsert，
			// 所以概念卡各自用自己的 page_name（跟卡片檔名走，不是原稿檔名），
			// 彼此不會互相蓋寫。
			//
			// 🔴 arcrun-rag#489（leo 2026-12-23「全部都要上雲端」）：**每一張卡都送**，
			// 不分文件種類、不分有沒有走過續讀。以前只送文件卡、概念卡落本機等「第⑤環」，
			// 那個前置其實不存在（page_name 互蓋早由 #213 的自用頁名解掉）。
			// 任何一張沒送成 ⇒ ok=false ⇒ 這個檔不蓋章、記失敗，下一輪整份重送
			// （page_name upsert，不會重複）。下架時（見本函式的 "removed" 分支）
			// 要照樣逐一下架，不能只下架 hub。
			// cards 為空＝該檔被判「無可萃取概念」（00-INDEX 已標「空」），不送雲端。
			for cardIdx, cardRel := range cards {
				cardData, cerr := os.ReadFile(filepath.Join(absRoot, filepath.FromSlash(cardRel)))
				if cerr != nil {
					res.Status, res.Error = "failed", "讀卡片失敗："+cerr.Error()
					ok = false
					break
				}
				// B2 品質檢查（草案 §3 第一層）：萃完、POST 前跑。原稿在手＝H6 可做。
				// 硬缺（H1/H2/H5）＝拒收、不 POST、標 failed（manifest 不回寫＝下輪重萃自癒）；
				// 軟項（H3/H4/H6）＝照送但帶 quality:low＋quality_warnings（裁決 T4-C）。
				// #251 c18987：個人證號（身分證／卡號）機器自己改寫成描述，不當成失敗；金鑰類照舊硬擋。
				// #294：卡上若還帶機敏值（逐字表、讀圖原文、模型回聲），換成指標、不擋；原值不寫回、不記錄。
				if red, srep := redactSecretText(string(cardData), false); srep.Count > 0 {
					if werr := os.WriteFile(filepath.Join(absRoot, filepath.FromSlash(cardRel)), []byte(red), 0o644); werr == nil {
						cardData = []byte(red)
					}
					cardData = []byte(red) // 寫回失敗也只送遮過的版本
				}
				if red, nred := redactPersonalIDs(string(cardData)); nred > 0 {
					if werr := os.WriteFile(filepath.Join(absRoot, filepath.FromSlash(cardRel)), []byte(red), 0o644); werr == nil {
						cardData = []byte(red)
					}
				}
				// 比對用的原文＝萃取時看到的文字（轉檔文字＋讀圖結果），不是檔案位元組。
				lr := LintCard(string(cardData), LintOptions{Source: lintSourceText(absRoot, ev.Path, content)})
				if lr.Blocks(cfg.LintStrict) {
					res.Status = "rejected"
					res.Error = "品質未過（不送）：" + strings.Join(append(lr.HardMessages(), lr.SoftMessages()...), "；")
					ok = false
					break
				}
				// path 帶「原檔路徑」不是卡片路徑（07-24 真機第五枚坑）：
				// source_uri=kb://<path> 是 takedown 的比對鍵，也是 B4 溯源該指的原文——
				// 帶卡片路徑會讓「刪原檔→下架」永遠 0 命中。
				// 🔴 arcrun-rag#60 第二輪：page_name 必須跟著**原稿**走，不是跟著卡片檔名走。
				//   卡片檔名這一輪加了 `arcrun-` 前綴（machinemark.go），若這裡繼續用
				//   pageNameOf(cardRel)，雲端頁名會變成 `arcrun-<原頁名>`，而下架分支用的是
				//   pageNameOf(ev.Path)（原稿頁名，不帶前綴）⇒ 兩邊從此對不上，
				//   「刪原檔→下架」永遠 0 命中，跟 07-24 那枚 source_uri 的坑同一個形狀。
				//   改成原稿頁名後，**雲端看到的頁名與改版前完全相同**（本次只動本機檔名）。
				// machine／machine_label（`inkstone/mira#6`）：與 library 同一個位置、
				// 同一個理由——library 分得開「同一台機器的兩個資料夾」，machine 分得開
				// 「兩台機器的同一個相對路徑」。少送這一維，雲端就只能把兩台的同名檔
				// 當成同一份（先到的被後到的蓋掉，而且是無聲的）。
				mach := cfg.machineIdentity()
				// pageName：hub（cardIdx==0）跟著原稿走，跟改版前完全相同；
				// 續讀機制的概念卡（cardIdx>0）各自用自己的卡名，不能共用 hub 的
				// page_name（會互相蓋寫同一頁，見上面「每一張卡都送」的說明）。
				pageName := pageNameOf(ev.Path)
				if cardIdx > 0 {
					pageName = pageNameOf(cardRel)
				}
				cardBody := map[string]any{
					"page_name":     pageName,
					"path":          ev.Path,
					"card_content":  string(cardData),
					"library":       cfg.libraryFor(absRoot),
					"machine":       mach.ID,
					"machine_label": mach.Label,
				}
				if warns := lr.SoftMessages(); len(warns) > 0 {
					cardBody["quality"] = "low"
					cardBody["quality_warnings"] = warns
				}
				// #121：這個檔先前失敗過 ⇒ 這一發再失敗不算「路壞了」（見 routebackoff.go 檔頭）。
				ownFailPost := m.HasOwnFailure(ev.Path)
				// arcrun-rag#255：一張卡的三元組有自己的名字、關係多的卡切段送，一次呼叫的雲端工作量有上限
				// （細節與量測見 cardslice.go）。一段一發，**最後一段先送、第一段最後送**。
				var status int
				var perr error
				slices := planCardSlices(string(cardData), cardIdx, pageName, cloudHasSlicedNotes(cfg.CloudVersion))
				if cfg.ForceSync {
					m.ClearSentSlices(ev.Path) // #399：人按了「立刻同步」＝全部重來
				}
				for si, sl := range slices {
					body := sl.body(cardBody)
					// #399：上一輪已確定送達的後面幾段不再重寫（第一段永遠送，它是提交標記）。
					memoKey := ""
					if len(slices) > 1 && !sliceMemoDisabled {
						memoKey = sliceMemoKey(cardBody, sl)
						if m.SliceSent(ev.Path, memoKey, sl.Offset, now) {
							evLog("檔 %s：第 %d/%d 段上一輪已送達，這輪略過", ev.Path, si+1, len(slices))
							continue
						}
					}
					stateMu.Unlock() // #297：同上，等雲端時不握鎖
					sliceStarted := time.Now()
					status, _, perr = cfg.postJSONAs(stepIngestCard.on(ev.Path), cfg.triggerURL(cfg.CardIngestWF), body,
						ownFailPost)
					stateMu.Lock()
					evLog("檔 %s：第 %d 張卡（%s）第 %d/%d 段送上知識庫，等了 %s，HTTP %d，結果：%s",
						ev.Path, cardIdx+1, pageName, si+1, len(slices), evSec(time.Since(sliceStarted)), status, evErr(perr))
					if perr != nil {
						// #293：哪一段失敗要看得到。第一段（offset 0）連 block 都在它身上，
						// 它是不是那個「每次都超時」的段，只有帳本上寫出來才分辨得開。
						perr = sliceTagged(perr, si+1, len(slices), sl)
						break
					}
					if memoKey != "" && sl.Offset > 0 {
						m.MarkSliceSent(ev.Path, memoKey, now) // #399：這一段確定送達了，下一輪不用再寫
					}
				}
				res.HTTPStatus = status
				if status == http.StatusTooManyRequests || (perr != nil && (isRouteBackoff(perr) || isStallError(perr))) {
					lane.pressure() // #297：雲端喊慢／路在退避／等到超時 ⇒ 並行數減半
				}
				if perr != nil {
					res.Status, res.Error = "failed", perr.Error()
					res.Detail = upstreamDetail(perr) // 證據留給檢修孔，不畫給使用者（#179 c6867）
					if isRouteBackoff(perr) {
						res.Status = "skipped" // #121：沒打出去，不是這個檔的失敗
						routeSkipped = true
					} else if isLocalNetworkErr(perr) {
						res.Status = "skipped" // #201：這台電腦沒連出去，不是這個檔的失敗
						res.Error = networkDownNote(cfg, perr)
						m.MarkNetworkUnavailable(ev.Path, now, perr.Error())
						routeSkipped = true
					}
					ok = false
					break
				}
			}
			if ok && inProgress != nil {
				// arcrun-rag#213：這一輪的卡（含這一輪之前累積的）已經送上雲了，
				// 但這份大檔還沒讀完。**不蓋 IngestedHash 的章**——manifest.go
				// 檔頭那句「IngestedHash == "" 自然補一發 added 事件」就是這裡
				// 要靠的續傳機制：下一輪 Scan() 對這個檔的內容雜湊沒變、章也還沒蓋，
				// 自然會再產生一次事件，接著從書籤記的地方讀下去。也**不算失敗**：
				// 不記退避、不進 8 次暫停的病歷（那正是 #195 要救的那種災情，
				// 讀不完是已知的量體問題，不是壞掉）。
				res.Status = "partial"
				res.Error = inProgress.Error()
				if inProgress.QuotaHit {
					lane.pressure() // #297
					// 帳號層級冷卻照舊觸發：這輪撞了額度，其他檔這輪也別再撞。
					qs.markHit(runNow, inProgress.RawQuotaErr)
				}
			} else if ok {
				res.Status = "ingested"
				if extractTookSec >= slowSyncSec {
					lane.slow() // #458：這份等了很久才回 ⇒ 一次只送一份，不讓後面的在模型那排隊
				} else {
					lane.fast() // #297：連續成功 ⇒ 並行數慢慢爬回上限
				}
				// 記下是誰萃的（t73/leo 07-27）：換萃取器時才分辨得出哪些卡是舊的。
				m.MarkIngestedBy(ev.Path, ev.SourceHash, now, cfg.Extractor)
				m.SettlePassagesSent(ev.Path) // #487：卡送完了 ⇒ 先前送的原文段落轉成「原稿段落」記帳（下架／縮短才刪得到）
				if e := m.Entries[ev.Path]; e != nil && extractTookSec > 0 {
					e.LastTookSec = extractTookSec // #458 ④：「成功，花了 N 秒」
				}
				if e := m.Entries[ev.Path]; e != nil && !cloudHasSlicedNotes(cfg.CloudVersion) {
					e.TripletRev = 0 // 舊版雲端還在共用 source_uri：這一發不算新送法，升級後要再送一次
				}
				if e := m.Entries[ev.Path]; e != nil && cloudHasPassagePageFix(cfg.CloudVersion) {
					e.PassageRev = passageRevision // 新雲端收卡時已產生段落，不必再補送（Arcrun#343）
				}
				if tw != nil {
					tw.add(ev.SourceHash, absRoot, ev.Path) // #246 c18734：從此它是這份內容的本尊
				}
				// 🔴 #140：`cards` 為空＝該檔被判「無可萃取概念」，這一輪**一張卡都沒上雲**。
				//   不記下來的話，雲端對帳每天都會查到「雲端沒有它」⇒ 每天重萃一次、
				//   永遠停不下來，而且每次都燒一份 AI 額度。
				if len(cards) == 0 {
					m.MarkNoCloudCard(ev.Path)
				}
				qs.DailyCount++ // 2026-08-07：今天的成就數（額度訊息「今天已經幫你整理了 N 份」用）
			} else if routeSkipped {
				// #121：這一發根本沒打出去 ⇒ 不記病歷（同額度冷卻／帳號沒回應的處理）。
			} else {
				// t195：記下失敗並排定退避，否則下輪又把它當新檔重試
				//（實撞：1387 輪 × 11 小時全在撞同一面 401 的牆，還拖住整個佇列）。
				m.MarkFailed(ev.Path, now, failureWithUpstream(res.Error, res.Detail))
				exit = 1
			}
			saveManifest()
			liveReport(res.Status) // #200：送上去的那一刻，畫面上的分子就要跟著動
			out = append(out, res)
			return
		}
		// t108 防禦閘：extractor 未設定時，非 .md/.txt 檔禁止直送原文（原文外洩保險絲）。
		// 讓同類 bug 永遠不再變成內容外洩，而是明確的 failed 狀態。
		if ext := strings.ToLower(filepath.Ext(ev.Path)); ext != ".md" && ext != ".txt" {
			res.Status = "failed"
			res.Error = "萃取器未設定，已跳過（不直送原文）"
			out = append(out, res)
			exit = 1
			return
		}
		// 舊的「原文直送雲端萃取」路（rag_ingest_direct）。它與收卡路送同一組欄位，
		// 免得日後有人比對兩條路時看到「一條有 machine 一條沒有」而以為是 bug。
		// ⚠️ 雲端這支 workflow 本輪**沒有跟著改**（youlin stage 上根本沒部署它，
		// 現役是 rag_ingest_card）——它會忽略這兩個欄位，行為與從前一字不差。
		machDirect := cfg.machineIdentity()
		stateMu.Unlock() // #297：等雲端時不握鎖
		status, _, perr := cfg.postJSON(stepIngestDoc.on(ev.Path), cfg.triggerURL(cfg.IngestWF), map[string]any{
			"page_name":     pageNameOf(ev.Path),
			"path":          ev.Path,
			"content":       string(content),
			"library":       cfg.libraryFor(absRoot),
			"machine":       machDirect.ID,
			"machine_label": machDirect.Label,
		})
		stateMu.Lock()
		res.HTTPStatus = status
		if perr != nil {
			res.Status, res.Error = "failed", perr.Error()
			res.Detail = upstreamDetail(perr) // 證據留給檢修孔，不畫給使用者（#179 c6867）
			exit = 1
		} else {
			res.Status = "ingested"
			m.MarkIngested(ev.Path, ev.SourceHash, now) // 2xx 才回寫（下輪不重送）
			qs.DailyCount++
		}
		saveManifest()
		liveReport(res.Status) // #200
		out = append(out, res)

	}

	handleRemoved := func(idx int, ev Event) {
		var out []DirectResult
		defer func() { perEvent[idx] = out }()

		res := DirectResult{Type: ev.Type, Path: ev.Path}
		if dryRun {
			res.Status = "planned"
			out = append(out, res)
			return
		}
		// #296：走過向量層新路的檔——沒有卡，下架＝把它的段落刪掉。
		if e := m.Entries[ev.Path]; e != nil && e.PassageMode {
			if note := cfg.routeNote(cfg.triggerURL(cfg.passageWF())); note != "" {
				res.Status, res.Error = "skipped", note
				out = append(out, res)
				return
			}
			paceFor(cfg)
			mach := cfg.machineIdentity()
			if perr := cfg.trimPassages(cfg.passagePoster(stepTakedown, ev.Path, false), ev.Path, pageNameOf(ev.Path),
				cfg.libraryFor(absRoot), mach.ID, mach.Label, e.PassageCount); perr != nil {
				res.Status, res.Error = "failed", perr.Error()
				exit = 1
				out = append(out, res)
				return
			}
			res.Status = "removed"
			delete(m.Entries, ev.Path)
			saveManifest()
			liveReport("removed")
			out = append(out, res)
			return
		}
		// #246 c18734：雙胞胎自己沒有卡可下架——只要從本尊那張卡的「### 出處」拿掉這一行。
		// 拿不掉（雲端沒回）就維持「暫時放回」，下一輪自然重試。
		if e := m.Entries[ev.Path]; e != nil && e.TwinPath != "" && cfg.Extractor != "" {
			canon := twinRef{e.TwinRoot, e.TwinPath}
			self := twinRef{absRoot, ev.Path}
			if note := cfg.routeNote(cfg.triggerURL(cfg.CardIngestWF)); note != "" {
				res.Status, res.Error = "skipped", note
				out = append(out, res)
				return
			}
			origins := cfg.twinOrigins(canon, absRoot, m, nil, &self)
			paceFor(cfg)
			if rerr := cfg.refreshCanonCard(canon, origins); rerr != nil {
				res.Status, res.Error = "failed", "更新合併卡的出處失敗："+rerr.Error()
				exit = 1
				out = append(out, res)
				return
			}
			if e1 := m.Entries[ev.Path]; e1 != nil && e1.PassagesSentCount > 0 { // #487：它自己送過原文段落，下架要一起刪
				mach1 := cfg.machineIdentity()
				if perr := cfg.trimPassages(cfg.passagePoster(stepTakedown, ev.Path, false), ev.Path, pageNameOf(ev.Path),
					cfg.libraryFor(absRoot), mach1.ID, mach1.Label, e1.PassagesSentCount); perr != nil {
					res.Status, res.Error = "failed", perr.Error()
					exit = 1
					out = append(out, res)
					return
				}
			}
			res.Status = "removed"
			delete(m.Entries, ev.Path)
			saveManifest()
			liveReport("removed")
			out = append(out, res)
			return
		}
		// #121：下架那條路正在退避 ⇒ 這輪不打，維持「暫時放回」，下一輪自然重試。
		if note := cfg.routeNote(cfg.triggerURL(cfg.RemovedWF)); note != "" {
			res.Status, res.Error = "skipped", note
			out = append(out, res)
			return
		}
		paceFor(cfg) // 2026-08-07：下架一樣是觸發雲端 workflow，同樣節流
		// arcrun-rag#213：走過續讀機制的大檔，概念卡各自有自己的 page_name
		// 上雲（見上面 ingest 分支「每一張卡都送」）——下架也要逐一補上，不然
		// hub 沒了、概念卡卻永遠留在雲端（孤兒）。**要在 RemoveWikiDoc 清掉
		// manifest 紀錄之前**先問到卡名單，晚了就問不到了。
		// arcrun-rag#255：概念卡的三元組有自己的名字、關係多的卡被切過段 ⇒ 每一批各補一發
		//（頁名＋triplet_scope；細節見 cardslice.go 的 planTakedownCalls）。
		extraTakedowns := planTakedownCalls(absRoot, ev.Path, true)
		// 下架＝POST {page_name, path} 進 rag_takedown_direct（按 page_name 讀 kbdb blocks
		// 標 deprecated，不碰 R2；獨立於 rag_ingest 的 __CARDS_PREFIX__ 閘——direct 模式檔在
		// 資料夾根，會被 rag_ingest 的前綴閘擋掉，故自帶不含前綴閘的下架 workflow）。
		// machine（`inkstone/mira#6`）：這條分支歷來只送 {page_name, path}
		// （library 是 arcrun-rag#46 只補在 drainPendingTakedowns 那條路上的）。
		// 這裡只補 machine、**不順手補 library**：machine 已足以擋住「A 機器刪檔
		// 連坐殺掉 B 機器同名檔」，而多補一維會改變既有的撤除命中範圍——
		// 那是另一件事，要另外驗（本輪不驗的不做）。
		machRm := cfg.machineIdentity()
		srcTrim := 0 // #296：卡片模式的檔若另外補過原稿段落，下架時段落也要刪
		if e0 := m.Entries[ev.Path]; e0 != nil && !e0.PassageMode {
			srcTrim = e0.SrcPassageCount
			if e0.PassagesSentCount > srcTrim {
				srcTrim = e0.PassagesSentCount // #487：段落送了、卡還沒好就被刪
			}
		}
		status, _, perr := cfg.postJSON(stepTakedown, cfg.triggerURL(cfg.RemovedWF), map[string]any{
			"page_name":     pageNameOf(ev.Path),
			"path":          ev.Path,
			"machine":       machRm.ID,
			"machine_label": machRm.Label,
		})
		res.HTTPStatus = status
		if perr == nil && srcTrim > 0 {
			perr = cfg.trimPassages(cfg.passagePoster(stepTakedown, ev.Path, false), ev.Path, pageNameOf(ev.Path),
				cfg.libraryFor(absRoot), machRm.ID, machRm.Label, srcTrim)
		}
		if perr != nil {
			res.Status, res.Error = "failed", perr.Error()
			res.Detail = upstreamDetail(perr) // 證據留給檢修孔，不畫給使用者（#179 c6867）
			exit = 1
			// 2026-08-07：下架失敗——保持上面「暫時放回」的狀態，不刪、不存檔。
			// 下一輪 Scan() 會重新偵測到這個檔仍然不見了，自然重新補發 removed 事件。
		} else {
			res.Status = "removed"
			// 2026-08-07 task 3：下架真的成功了，這時才正式從 manifest 拿掉並存檔
			// （不是 Scan() rebuild 時就拿掉——那時只是「偵測到不見了」，不是「已下架」）。
			delete(m.Entries, ev.Path)
			saveManifest()
			liveReport("removed") // #200
			// t15：extractor 模式雲端下架成功後，同步清掉本地萃出的卡，保持本地與雲端一致。
			// arcrun-rag#60：清除路徑必須跟落卡路徑**同一個函式**算出來（cardRelFor）——
			// 目錄或檔名任一邊不同步就清不到卡、留下孤兒檔。第一輪對齊了目錄，
			// 第二輪加了檔名前綴，所以連「拼檔名」這件事也一起收進 cardRelFor。
			// 存在才刪；刪失敗只記 warning 不擋（下架本體已成功）。
			if cfg.Extractor != "" {
				cardAbs := filepath.Join(absRoot, filepath.FromSlash(cardRelFor(absRoot, pageNameOf(ev.Path))))
				if _, serr := os.Stat(cardAbs); serr == nil {
					if rerr := os.Remove(cardAbs); rerr != nil {
						out = append(out, DirectResult{
							Type: "warning", Path: cardAbs, Status: "skipped",
							Error: "本地卡刪除失敗（不擋下架）：" + rerr.Error(),
						})
					}
				}
				// InkStoneCo#44 ④：新制 `.wiki/` 的卡（文件卡＋概念卡）＋索引＋manifest
				// 一起收走——鍵同樣是原稿路徑，與上面的舊制清理並存（過渡期兩制都可能有卡）。
				if werr := RemoveWikiDoc(absRoot, ev.Path); werr != nil {
					out = append(out, DirectResult{
						Type: "warning", Path: ev.Path, Status: "skipped",
						Error: "wiki 卡收走失敗（不擋下架）：" + werr.Error(),
					})
				}
				// arcrun-rag#213：續讀機制的書籤（走過哪一版、讀到第幾段）也要
				// 跟著收——原稿都不見了，書籤留著只會誤導下次判斷。
				ClearExtractProgress(absRoot, ev.Path)
				// 逐一下架續讀機制產出的概念卡（上面湊出來的 page_name 清單）。
				// 最佳努力：任何一張失敗都只記 warning，不擋 hub 已經成功的下架。
				for _, tc := range extraTakedowns {
					paceFor(cfg)
					pn := tc.PageName
					tdBody := map[string]any{
						"page_name":     pn,
						"path":          ev.Path,
						"machine":       machRm.ID,
						"machine_label": machRm.Label,
					}
					if tc.Scope != "" {
						tdBody["triplet_scope"] = tc.Scope
					}
					_, _, perr := cfg.postJSON(stepTakedown, cfg.triggerURL(cfg.RemovedWF), tdBody)
					if perr != nil {
						out = append(out, DirectResult{
							Type: "warning", Path: pn, Status: "skipped",
							Error: "概念卡下架失敗（不擋 hub 下架）：" + perr.Error(),
						})
					}
				}
			}
		}
		out = append(out, res)
	}

	// 內容事件：丟給工人池並行；下架事件：等內容事件都收工後逐一處理（下架不急，見 sortEventsNewestFirst）。
	jobs := make(chan int)
	var wg sync.WaitGroup
	for w := 0; w < lane.max; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for idx := range jobs {
				lane.enter()
				handleContent(idx, orderedEvents[idx])
				lane.leave()
			}
		}()
	}
	for idx, ev := range orderedEvents {
		switch ev.Type {
		case "added", "modified", "renamed":
			jobs <- idx
		}
	}
	close(jobs)
	wg.Wait()
	for idx, ev := range orderedEvents {
		if ev.Type == "removed" {
			handleRemoved(idx, ev)
		}
	}
	if !dryRun && laneMax > 1 {
		rememberLane(laneHost, lane.current(), directNow())
	}
	for _, o := range perEvent {
		results = append(results, o...)
	}

	// InkStoneCo#44 ⑩：補打「改名／搬移後還沒下架成功」的舊路徑——包含本輪剛
	// 上面排進去的，以及之前輪次失敗留下的（同一個待辦清單,一次處理完)。
	// 與 orderedEvents 共用同一個節流器（pace）,避免一輪多筆改名瞬間打爆雲端。
	dr, de := drainPendingTakedowns(cfg, m, absRoot, "renamed_takedown",
		"改名/搬移後舊頁下架失敗（下輪重試）：", pace, dryRun, saveManifest, perRunCap)
	results = append(results, dr...)
	if de != 0 {
		exit = de
	}
	if !dryRun {
		results = append(results, drainStaleCards(cfg, m, absRoot, saveManifest)...) // #493
	}

	// 防呆警告輪：Scan 已壓下 removed 事件，這裡只回報警告不下架。
	for _, w := range payload.Warnings {
		results = append(results, DirectResult{Type: "warning", Status: "skipped", Error: w.Code + ": " + w.Message})
	}

	// 2026-08-07 pacing task 1：本輪因單輪上限被延後的事件——不是失敗，是刻意排隊，
	// 不佔用 exit（不該讓「積壓還很多」看起來像出錯了）。
	if deferredCount > 0 {
		results = append(results, DirectResult{Type: "info", Status: "skipped", Error: resumeAfterCapMessage(deferredCount)})
	}

	// 分層目錄卡（inkstone/arcrun-rag#264）：`.wiki` 的 00-INDEX 樹（雲端版連結）送上雲端。
	// 放在萃取迴圈**之後**：目錄只列「已經上雲的文件」，這輪剛送的卡要同一輪就進目錄。
	// 失敗記進 manifest.wiki_index_fails（畫面 !N、退避到點自動重送），不安靜跳過；
	// 不受「有事件才做」的閘限制——靜止時雜湊擋重送，失敗的卡靠這裡到點重試。
	// 讀者欄收件匣（wikireader.go）：先併進帳本，這一輪的目錄卡就帶上讀者欄。
	if !dryRun {
		if rep, err := mergeReaderInbox(absRoot); err != nil {
			results = append(results, DirectResult{Type: "reader", Status: "failed", Error: "讀者欄併入帳本失敗（收件匣的檔留著，下一輪重試）：" + err.Error()})
		} else if rep != nil {
			st := "ingested"
			if len(rep.Errors) > 0 {
				st = "failed"
			}
			results = append(results, DirectResult{Type: "reader", Status: st, Error: fmt.Sprintf(
				"讀者欄：併入 %d、未變 %d、原稿已改丟棄 %d、帳本沒有 %d、格式壞 %d%s",
				rep.Merged, rep.Unchanged, rep.Stale, rep.Missing, rep.Bad, strings.Join(append([]string{""}, rep.Errors...), "；"))})
		}
	}
	if ixRes := syncWikiIndexCards(cfg, absRoot, m, dryRun, runNow); len(ixRes) > 0 {
		results = append(results, ixRes...)
	}

	// 🔴 每輪**結束**時再報一次送件帳（inkstone/arcrun-collector#1／Arcrun#330）：
	// 開頭那一發送的是萃取之前的帳，這一輪送成幾份、失敗幾份，要等這裡才是最終數字。
	// 走同一個 syncFolderTree，雜湊閘／最小間隔／退避照舊——沒變就不送；
	// 開頭那一發才剛失敗（斷網、登入頁）就不再撞第二次。
	if !dryRun && !treeSendFailed {
		if endRes := syncFolderTree(cfg, absRoot, m, latestTree, false, directNow()); endRes != nil {
			results = append(results, *endRes)
		}
	}

	if !dryRun {
		// 2026-08-07：每個事件處理完都已個別呼叫 m.Save（見下方迴圈內），這裡是最後的
		// 安全網——涵蓋防呆警告輪等不對應單一事件的狀態變化，多存一次無害（原子寫入）。
		if err := m.Save(absManifest); err != nil {
			results = append(results, DirectResult{Status: "failed", Error: "manifest 存檔失敗：" + err.Error()})
			exit = 1
		}
	}

	// t210：manifest 走到這裡已經是本輪最終狀態（每個事件處理完就地更新），
	// 原地數一次就是對的（同 SkippedDocCount 那套「現況快照」邏輯，不必另外維護計數器）。
	// #200：Tree 用**最後重算的那一棵**（沒處理任何檔時就是開工那棵）。
	// 以前這裡是開工前那棵 ⇒ 收工合併進 folder-trees.json 的分子永遠是開工前的數字。
	rp := rootProgress{Progress: m.Progress(), Tree: latestTree}
	// #209：同一份 manifest 換算成「張卡」。**一份檔不等於一張卡**——
	// 每一層資料夾各一張（BuildFolderCards ⇔ dirsFromEntries，逐一對應），
	// 再加這個監看根的一張總覽卡（inventory.go）。端到端實測：1 資料夾＋3 檔 ⇒ 4 張。
	// 這裡數的是 dirs 不是重建卡片內容——BuildFolderCards 的 `cards` 與 `dirs`
	// 長度恆等（它就是 `for _, rel := range dirs` 一圈），而重建內容會在大樹上白白吃記憶體。
	folderCardsTotal := len(dirsFromEntries(m.Entries))
	folderCardsSent := len(m.FolderCardHashes)
	if folderCardsSent > folderCardsTotal {
		folderCardsSent = folderCardsTotal // 資料夾消失後記帳還沒清乾淨的那一瞬間，別讓待送變負數
	}
	rp.Cards = CardCount{Files: rp.Progress.Total, Folders: folderCardsTotal, Roots: 1}
	rp.PendingCards = CardCount{Files: rp.Progress.Pending, Folders: folderCardsTotal - folderCardsSent}
	for _, e := range m.Entries {
		if e != nil && e.FailCount >= MaxFailBeforeSkip && !isLegacyTooBigText(e.LastError) && !isNoTextText(e.LastError) {
			// LastError 原文交給呼叫端彙總後過 ClassifyFailure——分類判斷只住那一個接縫，
			// 這裡不判斷任何識別字，即使 LastError 是空字串也照樣送（ClassifyFailure("") 落「其他」，
			// 不會漏算份數）。
			rp.StuckReasons = append(rp.StuckReasons, e.LastError)
		}
	}
	rp.FileTimings = fileTimingsOf(m) // #458 ④
	// #140：同一套「現況快照」邏輯——補送進度也是原地數出來的，不是本輪計數器。
	if pending, repaired := ResyncSummary(m, runNow); pending > 0 || repaired > 0 || auditErr != "" {
		rp.Resync = ResyncStatus{
			Pending:   pending,
			Repaired:  repaired,
			LastError: auditErr, // 真因原文，不改寫（leo 2026-08-06）
			Note:      resyncNote(pending, repaired, auditErr),
		}
		if m.CloudAuditAt > 0 {
			rp.Resync.CheckedAt = time.Unix(m.CloudAuditAt, 0).UTC().Format(time.RFC3339)
		}
	}
	return results, exit, payload, rp
}

// runDirect 是 `collector direct` 子命令主體。
func runDirect(args []string) int {
	fs := newFlagSet()
	configPath := fs.String("config", "", "direct 模式設定檔（JSON）路徑（必填）")
	once := fs.Bool("once", false, "掃一輪即退出（測試/cron；預設常駐輪詢）")
	dryRun := fs.Bool("dry-run", false, "只列出會送出的動作，不 POST、不寫 manifest")
	strict := fs.Bool("strict", false, "B2 品質檢查嚴格模式：軟項（H3/H4/H6）也擋，不只硬缺")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *configPath == "" {
		fmt.Fprintln(os.Stderr, "錯誤：--config 為必填")
		return 2
	}
	cfg, err := LoadDirectConfig(*configPath)
	if err != nil {
		fmt.Fprintln(os.Stderr, "collector direct:", err)
		return 2
	}
	if *strict {
		cfg.LintStrict = true // CLI 旗標覆蓋 config
	}
	// #402：舊的整台租戶金鑰（管理員、#390 之前的同仁）背景換成綁本人的 dk1，用戶不用重新連線。
	UpgradeLegacyKeys(cfg, *configPath)
	// #201：每一次被算進斷路器的失敗，當下就印一行帶時間的紀錄進 collector.log。
	routeFailureLog = announceRouteFailure

	// t176：t92 的 claude_bin 回寫已隨 claude 萃取路一併退役——RunDirectOnce 不再解析
	// claude 執行檔，cfg.ClaudeBin 不會被改寫，故沒有東西需要回寫。
	// （留著空轉的回寫邏輯會讓未來的人以為 claude 路還活著＝錯誤的環境信號。）

	lastRoundBusy := true
	roundNo := 0
	evLog("小幫手引擎啟動：看守 %s，每 %d 秒一輪，版本 %s", strings.Join(cfg.Folders(), "、"), cfg.PollSec, daemonVersion())
	runOne := func(force bool) int {
		// 🔴 t191（leo 08-04，issue #17）：「按『立刻同步』後**很快就回到「看守中」**，
		//    看起來好像就做完了，這時使用者一看沒做完啊，就覺得是 bug」。
		//
		//    真兇：舊版**只在一輪跑完後**才印 JSON ⇒ 托盤無從得知「正在跑」，
		//    整段工作時間對用戶是隱形的，只看得到前後都是「看守中」。
		//    ⇒ 開工前先印一筆 `phase:"start"`，托盤收到就顯示「同步中…」，
		//      收到 `phase:"done"` 再切回「看守中」。
		//    形狀相容：兩筆都有 `at`，舊版托盤只會多算一次 round，不會壞掉。
		//
		// 🔴 #153：這兩筆改走 printJSONLine——「還在等」的播報跑在另一條 goroutine 上，
		// 而 done 那筆可能有幾十 KB。共用同一把鎖，兩邊才不會把彼此的 JSON 切成兩半
		//（切壞一次，supervisor 的 decoder 就再也讀不到這個行程的任何一筆，見 stallguard.go）。
		printJSONLine(struct {
			At    string `json:"at"`
			Phase string `json:"phase"`
		}{time.Now().Format(time.RFC3339), "start"})

		roundNo++
		roundStarted := time.Now()
		evLog("有效設定：narrative_route=%q（空白＝預設：先送原文段落、再萃知識卡；cards＝只萃卡；passages＝只送段落）", cfg.NarrativeRoute)
		evLog("第 %d 輪開始（%s；看守 %d 個資料夾）", roundNo, map[bool]string{true: "按了立即同步", false: "定時／偵測到變動"}[force], len(cfg.Folders()))
		results, exit, _ := RunDirectOnce(roundConfig(cfg, force), *dryRun)
		evLog("第 %d 輪結束，用了 %s，%s", roundNo, evSec(time.Since(roundStarted)), summarizeResults(results))
		lastRoundBusy = roundDidWork(results)
		printJSONLine(struct {
			At      string         `json:"at"`
			Phase   string         `json:"phase"`
			Folders []string       `json:"folders"`
			Results []DirectResult `json:"results"`
		}{time.Now().Format(time.RFC3339), "done", cfg.Folders(), results})
		return exit
	}

	// 🔴 2026-08-06 leo 拍板：**「拿來開發一般人用不到的根本別安裝」**
	//
	//	原本 daemon 會把 system-dev template（`CLAUDE.md`／`scripts/`／`system-dev/`
	//	共 37 檔）代裝進**使用者的文件資料夾**。那是給開發者寫 SDD/wiki 用的東西，
	//	RAG 的一般使用者完全用不到，而且兩層傷害：
	//	  ① 把人家的資料夾弄亂（leo：「他原本的資料夾就不會看起來亂掉」）
	//	  ② 那些檔案會被當成知識吃進去 ⇒ 知識庫長出 `kb`／`t195-watch` 這種
	//	     不是使用者內容的庫（leo 實撞，見庫目錄管理截圖）
	//	⇒ **看守資料夾一律不代裝**。要裝的人自己跑 `collector template-install`
	//	  （子命令仍在，開發者情境不受影響）。
	//
	//	另外還要把「已經被鋪進去的」擋在知識之外——那不是靠隱藏檔判斷，
	//	因為 leo 自己的 repo 裡 template 本來就不是隱藏的。判準是**路徑身分**，見 scan.go。

	if *once {
		return runOne(false)
	}
	// 常駐輪詢：純 stdlib，跨平台。首輪立即跑。
	// t98：每 1 秒檢查一次訊號檔（SyncNowSignalPath），命中即立刻跑一輪並刪檔；
	// 否則依 PollSec 間隔照舊定時跑。這讓 tray「立刻同步」按鈕能即時觸發，
	// 不需引入 IPC/socket 等平台依賴。
	// 🔴 2026-08-06：這裡以前印 `cfg.triggerURL(...)`，但那是用**根層**的
	//    cypher_url/namespace 組出來的——多帳號設定（現在的常態）根層是空的
	//    ⇒ log 印出 `→ /webhooks/named//rag_ingest/trigger`（沒有網域、雙斜線），
	//    看起來像設定壞了，其實實際工作走的是**每個帳號各自的網址**，功能是好的。
	//    誤導性的 log 比沒有 log 更貴——會害人往錯的方向查（今天就繞了一輪）。
	//    ⇒ 改印真正會用到的：有幾個帳號、各自的目的地。
	dests := make([]string, 0, len(cfg.Accounts))
	for _, a := range cfg.Accounts {
		dests = append(dests, fmt.Sprintf("%s/webhooks/named/%s/%s/trigger",
			a.CypherURL, a.Namespace, cfg.IngestWF))
	}
	if len(dests) == 0 {
		dests = append(dests, cfg.triggerURL(cfg.IngestWF))
	}
	fmt.Fprintf(os.Stderr, "collector direct daemon 啟動：監看 %s → %s（每 %ds 掃一輪）\n",
		strings.Join(cfg.Folders(), "、"), strings.Join(dests, "、"), cfg.PollSec)
	signalPath := SyncNowSignalPath(cfg.Manifest)
	// #487：首輪也要能被「立即同步」叫到，看門 goroutine 在首輪開跑前就啟動。
	syncNowCh, stopWatch := startSyncNowWatcher(signalPath)
	defer stopWatch()
	runOne(false)

	basePoll := time.Duration(cfg.PollSec) * time.Second
	// 🔴 inkstone/arcrun-rag（閒置吃滿 CPU，leo 2026-11-17 實測 0.18.119 連跑 7 天 CPU 87%）：
	//    每一輪＝每個帳號各自把每個看守資料夾整棵走一遍（逐檔 stat＋.gitignore 比對＋讀寫帳本 JSON），
	//    成本＝檔案數 × 帳號數。以前不管有沒有事，**固定每 5 秒**做一次 ⇒ 檔多、帳號多的機器上
	//    「沒事做」也一直在燒 CPU。
	//    ⇒ 改成「有事做就維持 5 秒，連續沒事就把間隔拉長（每次加倍，上限 idleMaxPoll）」。
	//      一有變動（送出、刪除、失敗重試）立刻回到 5 秒；「立刻同步」照舊每秒檢查、隨按隨跑。
	pollInterval := basePoll
	lastRun := time.Now()
	const checkInterval = time.Second
	// inkstone/arcrun-rag#428：退避到最長 60 秒之後，改了檔要等很久才有動靜。
	// 輕量探針（只比對檔數／大小／修改時間，見 changeprobe.go）發現變更就提前開一輪，
	// 並把間隔拉回基本值；沒變更時什麼都不做，所以閒置 CPU 不增加。
	probe := &changeProbe{roots: func() []string { return cfg.Folders() }}
	probe.Rebase(time.Now())
	// 🔴 #487 第 92 則：加資料夾不可以中斷正在跑的檔。以前 App 一存設定就把整個引擎重啟，
	// 進行中的萃取（等雲端回應的那一份）就這樣被丟掉。現在引擎自己在**兩輪之間**重讀設定，
	// 內容真的變了才套用；進行中的那一輪照樣跑完。
	cfgStamp := configFileStamp(*configPath)
	reloadCfgIfChanged := func() {
		st := configFileStamp(*configPath)
		if st == cfgStamp || st == "" {
			return
		}
		nc, lerr := LoadDirectConfig(*configPath)
		if lerr != nil {
			evLog("設定檔有變動但讀不進來，沿用原本的設定：%s", evErr(lerr))
			cfgStamp = st
			return
		}
		if *strict {
			nc.LintStrict = true
		}
		UpgradeLegacyKeys(nc, *configPath)
		before := strings.Join(cfg.Folders(), "、")
		cfg = nc
		cfgStamp = configFileStamp(*configPath)
		basePoll = time.Duration(cfg.PollSec) * time.Second
		evLog("設定檔有變動，已在兩輪之間套用（沒有中斷進行中的檔）：看守 %s（原本 %s）", strings.Join(cfg.Folders(), "、"), before)
		probe.Rebase(time.Now())
		lastRun = time.Time{} // 馬上開一輪，新資料夾不用等
	}
	for {
		reloadCfgIfChanged()
		pressed := false
		select {
		case <-syncNowCh:
			pressed = true
		case <-time.After(checkInterval):
		case <-directLoopStopForTest:
			return 0
		}
		if pressed {
			probe.Rebase(time.Now())
			runOne(true) // #256：按「立刻同步」＝這一輪忽略退避與次數上限（以前沒人把 ForceSync 設成 true）
			lastRun = time.Now()
			pollInterval = nextPollInterval(pollInterval, basePoll, cfg.idleMaxPoll(), true)
			continue
		}
		if time.Since(lastRun) >= pollInterval || probe.Check(time.Now()) {
			evLog("開一輪：%s", map[bool]string{true: "到了輪詢時間", false: "偵測到資料夾有變動"}[time.Since(lastRun) >= pollInterval])
			probe.Rebase(time.Now())
			runOne(false)
			lastRun = time.Now()
			pollInterval = nextPollInterval(pollInterval, basePoll, cfg.idleMaxPoll(), lastRoundBusy)
		}
	}
}

// directLoopStopForTest＝只給測試用：關掉它，常駐迴圈就結束（正式行程裡永遠是 nil，不會有動靜）。
var directLoopStopForTest <-chan struct{}

// configFileStamp＝設定檔內容的指紋（讀不到回空字串）。用內容不用修改時間：
// App 每次存檔都會動到修改時間，內容沒變就不該重載。
func configFileStamp(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// defaultIdleMaxPollSec＝連續沒事做時，兩輪之間最長隔多久（秒）。
// 新檔最晚這麼久會被看到；要馬上收就按「立刻同步」。
const defaultIdleMaxPollSec = 60

// idleMaxPoll＝閒置時輪詢間隔的上限。設定檔 idle_poll_max_sec 可調；
// 小於基本間隔（PollSec）時以基本間隔為準＝等同關掉退避。
func (c *DirectConfig) idleMaxPoll() time.Duration {
	sec := c.IdlePollMaxSec
	if sec <= 0 {
		sec = defaultIdleMaxPollSec
	}
	if sec < c.PollSec {
		sec = c.PollSec
	}
	return time.Duration(sec) * time.Second
}

// nextPollInterval＝下一輪要隔多久。這一輪有做事 ⇒ 回到基本間隔；
// 沒做事 ⇒ 加倍，最多到 max。
func nextPollInterval(cur, base, max time.Duration, busy bool) time.Duration {
	if busy || cur < base {
		return base
	}
	next := cur * 2
	if next > max {
		next = max
	}
	if next < base {
		next = base
	}
	return next
}

// roundDidWork＝這一輪是不是真的有做事（送出／刪除／排了動作／嘗試失敗）。
// 只有「略過」（退避中、已是最新、資訊提示）的輪次算閒置。
// 🔴 失敗算有做事：失敗代表這輪真的打出去了，下一輪要照常快速重試／讓退避機制自己決定。
func roundDidWork(results []DirectResult) bool {
	for _, r := range results {
		if r.Type == "folder_tree" {
			continue // 資料夾樹會定期重送一次（心跳性質），不代表使用者的檔有變
		}
		switch r.Status {
		case "ingested", "removed", "planned", "failed":
			return true
		}
	}
	return false
}

// roundConfig 回傳這一輪用的設定副本：使用者按「立刻同步」的那一輪 ForceSync=true，其餘輪為 false。
// 不改動常駐的 cfg，避免「按過一次之後每輪都強制重送」。（inkstone/arcrun-rag#256 c18935）
func roundConfig(cfg *DirectConfig, force bool) *DirectConfig {
	c := *cfg
	c.ForceSync = force
	return &c
}

// consumeSyncNowSignal 檢查訊號檔是否存在：存在則刪除並回 true（呼叫端立刻跑一輪同步）；
// 不存在回 false。刪除失敗也回 true——確保本輪至少跑一次，下次若殘留再刪。
func consumeSyncNowSignal(path string) bool {
	if _, err := os.Stat(path); err != nil {
		return false
	}
	_ = os.Remove(path)
	return true
}

// healAccountKeyCrossover 把「api_key 等於另一個帳號 namespace」的帳號改回自己的 namespace，
// 回報有沒有改過（inkstone/arcrun-rag#240）。每改一個都在 stderr 留一行，說清楚誰被改。
func healAccountKeyCrossover(accs []AccountConfig) bool {
	changed := false
	for i := range accs {
		k := strings.TrimSpace(accs[i].APIKey)
		own := strings.TrimSpace(accs[i].Namespace)
		if k == "" || own == "" || k == own {
			continue
		}
		for j := range accs {
			if j != i && strings.TrimSpace(accs[j].Namespace) == k {
				fmt.Fprintf(os.Stderr, "⚠ 帳號 %q 的 api_key 是另一個帳號（%q）的 namespace——串號，已改回自己的 namespace\n",
					accs[i].InstanceName, accs[j].InstanceName)
				accs[i].APIKey = own
				changed = true
				break
			}
		}
	}
	return changed
}

// sliceErr＝在原錯誤後面補上「第幾發／共幾發、從第幾條關係起」。
// 刻意附在**後面**並保留 Unwrap：既有的錯誤分類（isStallError／isLocalNetworkErr／
// 以訊息開頭比對的那些）都照舊認得，只是帳本上多一截線索（inkstone/arcrun-rag#293）。
type sliceErr struct {
	err      error
	n, total int
	offset   int
	scope    string
}

func (e *sliceErr) Error() string {
	return fmt.Sprintf("%s｜送卡第 %d／%d 發（關係從第 %d 條起，scope=%q）", e.err.Error(), e.n, e.total, e.offset, e.scope)
}
func (e *sliceErr) Unwrap() error { return e.err }

func sliceTagged(err error, n, total int, sl cardSlice) error {
	if err == nil || total <= 1 {
		return err
	}
	return &sliceErr{err: err, n: n, total: total, offset: sl.Offset, scope: sl.Scope}
}

// logScanSummary 把「這一輪掃到什麼」寫進 app.log：事件數、哪些檔沒收與原因（含 .gitignore 剪掉的目錄）。
// 與上一輪相同就不重複寫（閒置輪每 5～60 秒掃一次）。只記檔名與計數，不記內容。
func logScanSummary(absRoot, library string, payload *TriggerPayload) {
	if payload == nil {
		return
	}
	var evs []string
	byType := map[string]int{}
	for _, ev := range payload.Events {
		byType[ev.Type]++
		if len(evs) < 40 {
			evs = append(evs, ev.Type+":"+ev.Path)
		}
	}
	var dirs []string
	for i, d := range payload.AllExcludedDirs {
		if i >= 40 {
			break
		}
		dirs = append(dirs, d.Path+"（"+d.Reason+"）")
	}
	sig := fmt.Sprintf("%v|%v|%v|%v|%d|%d", evs, payload.ScanNotes, dirs, byType, payload.ScanNotesMore, payload.ExcludedByPlan)
	if !evScanChanged(absRoot, sig) {
		return
	}
	evLog("掃描 %s（庫 %s）：待處理 %d 件 %v；收檔策略擋掉 %d 個檔、剪掉 %d 個目錄；點名略過的檔 %d 個%s",
		absRoot, library, len(payload.Events), byType, payload.ExcludedByPlan, payload.ExcludedDirCount,
		len(payload.ScanNotes)+payload.ScanNotesMore, map[bool]string{true: "（下列只列前幾個）", false: ""}[payload.ScanNotesMore > 0])
	if len(evs) > 0 {
		evLog("掃描 %s：待處理的檔 %s", absRoot, strings.Join(evs, "；"))
	}
	if len(dirs) > 0 {
		evLog("掃描 %s：整個目錄不收 %s", absRoot, strings.Join(dirs, "；"))
	}
	if len(payload.ScanNotes) > 0 {
		evLog("掃描 %s：沒收的檔 %s", absRoot, strings.Join(payload.ScanNotes, "；"))
	}
}

// logFileOutcome 記一份檔這次處理的結局：狀態、理由（雙胞胎／空結果／失敗各自寫明）、花了多久。
func logFileOutcome(path string, out []DirectResult, took time.Duration) {
	if len(out) == 0 {
		evLog("檔 %s：這次處理沒有產生結果（%s）", path, evSec(took))
		return
	}
	for _, r := range out {
		why := r.Error
		switch {
		case r.Status == "ingested" && strings.HasPrefix(why, "內容和「"):
			why = "雙胞胎：" + why + "（沒有另外萃取、沒有送模型、雲端不會多出這份的卡）"
		case r.Status == "ingested" && why == "":
			why = "已送上知識庫並記為完成"
		}
		evLog("檔 %s：結局 %s%s，HTTP %d，共 %s。%s", path, r.Status, map[bool]string{true: "（" + r.Type + "）", false: ""}[r.Type != ""], r.HTTPStatus, evSec(took), evOneLine(why, 280))
	}
}

// summarizeResults 把一輪的結果數成一句（各狀態幾件）。
func summarizeResults(results []DirectResult) string {
	by := map[string]int{}
	for _, r := range results {
		switch r.Type {
		case "added", "modified", "changed", "renamed", "removed", "folder_takedown":
			by[r.Status]++ // 只數「檔」的結果；資料夾總覽等機械卡不混進來
		}
	}
	if len(by) == 0 {
		return "沒有檔案需要處理"
	}
	return fmt.Sprintf("各狀態件數 %v", by)
}
