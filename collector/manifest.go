// manifest.go — collector 本機 manifest 讀寫（SDD ingest-hash-trigger design §2）。
// manifest 只由 collector 寫入，雲端不得回寫（design §6-4）。
package collector

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// ManifestEntry 是單一檔案在 manifest 裡的狀態。
//   - mtime 只決定「要不要重算 hash」（fast-path），絕不作為內容變更判準。
//   - ingested_hash 與 content_hash 分開存＝可表達「已變更但尚未成功 ingest」；
//     上傳失敗不更新 ingested_hash，天然可重試。本階段（不接網路）永不寫 ingested_hash，
//     留給之後的上傳/webhook task 在成功後回寫。
type ManifestEntry struct {
	ContentHash  string `json:"content_hash"`
	Size         int64  `json:"size"`
	Mtime        int64  `json:"mtime"`
	IngestedHash string `json:"ingested_hash,omitempty"`
	// TripletRev＝蓋章當時，三元組「按卡各管各的」這套送法的世代（0＝改版前，arcrun-rag#255）。
	// 改版前走過續讀的大檔，概念卡的關係被後送的卡刪光；內容沒變 ⇒ 不重送 ⇒ 永遠補不回來。
	// 見 cardslice.go 的 requeueSharedSourceDocs。
	TripletRev int `json:"triplet_rev,omitempty"`
	// PassageRev＝這個檔的原稿段落補送到第幾版（0＝沒補過；inkstone/Arcrun#343）。見 passagepush.go。
	PassageRev int `json:"passage_rev,omitempty"`
	// ConceptRev＝概念卡補送到第幾版（0＝改版前只送了文件卡；inkstone/arcrun-rag#489）。見 conceptpush.go。
	ConceptRev int   `json:"concept_rev,omitempty"`
	IngestedAt int64 `json:"ingested_at,omitempty"`
	// ExtractedBy＝這張卡是誰萃的（"claude"／"gemma"／""＝無萃取器的直送路）。
	//
	// 為什麼要記（leo 2026-07-27 問「如果已經萃過了它知道嗎？」時發現的缺口）：
	// 原本 manifest 只記「萃過了」不記「誰萃的」。防重複本來就成立（hash 相同就跳過），
	// 但**換萃取器時無從分辨哪些卡是舊萃取器產的**——claude 萃的卡和 gemma 萃的卡
	// 品質不同卻混在同一個知識庫裡，想重萃也不知道該重萃哪些。
	//
	// 本欄位**不改變任何現有行為**（純記錄），但它是「換萃取器要不要重萃」這個決定的前提：
	// 沒有它，之後想分辨就永遠分辨不了（舊資料補不回來）。
	ExtractedBy string `json:"extracted_by,omitempty"`

	// ── 失敗退避（t195，2026-08-05）────────────────────────────────────────────
	// 病（leo 實撞）：`小果被AFTEE詐貸.pdf` 因雲端 401 失敗後，**manifest 完全不記失敗**
	// ⇒ 下一輪掃描又把它當「新檔」⇒ 無退避、無上限地重試。
	// 實測：**1387 輪、跨 11 小時**，每輪 3.2~3.8 秒全花在撞同一面牆上；
	// 而且它排在佇列前面 ⇒ **一個壞檔就把整個資料夾的同步拖住**。
	// leo：「不只推上去慢，原先萃檔案速度也快，現在也花了十幾分才萃完」——
	// **萃取根本沒變慢，慢的是重試**（log 的 `FOREACH 所有 5 項目均失敗` 證明卡早就萃好了）。
	//
	// 解：記下失敗次數與下次可重試時間，指數退避＋次數上限。
	// 這是**獨立於當次錯誤**的架構缺陷——401 修好了，下次換別的錯照樣卡死，所以要修這裡。
	FailCount  int   `json:"fail_count,omitempty"`   // 連續失敗次數（成功即歸零）
	LastFailAt int64 `json:"last_fail_at,omitempty"` // 最後一次失敗的 unix 秒
	NextRetry  int64 `json:"next_retry,omitempty"`   // 早於這個時間不重試（0＝可立即重試）
	// SlowTries＝連續幾次「模型回得太慢、等到逾時」（inkstone/arcrun-rag#458）。
	// 不是失敗次數：慢不算失敗、不進 8 次停工。只用來讓下一發等久一點
	// （slowmodel.go 的 slowScaledTimeout），成功即歸零。
	SlowTries int `json:"slow_tries,omitempty"`
	// LastTookSec＝最近一次萃取花了幾秒（#458 ④：回報要寫得出「成功，花了 N 秒」
	// 或「小幫手等了 N 秒，模型還沒回」）。成功與逾時都記，給畫面與診斷檔用。
	LastTookSec int `json:"last_took_sec,omitempty"`
	// LastError＝最後一次失敗的**真正原因**（原文，不改寫）。
	//
	// 🔴 leo 2026-08-06 立的原則：「**別人的錯誤一律要顯示給用戶看，
	//    不然就會變成我的錯誤，導致客服**」。
	//    先前退避一開始，畫面就只剩「上次失敗（第 4 次），58m 後重試」，
	//    真因（Cloudflare「當日免費額度用完」／「這份 PDF 沒有文字層」）**當場消失**
	//    ⇒ 使用者以為是我們壞掉。原因必須跟著 entry 存活到下次成功為止。
	LastError string `json:"last_error,omitempty"`
	// FailCloudVersion＝最後一次失敗時，這個帳號的雲端版本（/health 的 bundle_version；""＝當時不知道）。
	// 為什麼要記（inkstone/arcrun-rag#196）：「單次呼叫子請求太多」在 1.4.64 之前是雲端引擎的病，
	// 之後就是這張卡真的太大。只看錯誤原文分不出是哪一種——要知道**當時打的是哪一版雲端**，
	// 才能做到「舊雲端造成的暫停，雲端更新後自己再試一次；新雲端上還撞牆就照舊暫停，不反覆燒額度」。
	FailCloudVersion string `json:"fail_cloud_version,omitempty"`
	// FailDaemonVersion＝最後一次失敗時，小幫手自己的版本（""＝記下來之前的舊病歷）。
	// 巡邏（#256 c18940）：小幫手換版＝可能多了新武器（新的轉檔、新的解析容忍）⇒ 該版沒試過的失敗再試一次。
	FailDaemonVersion string `json:"fail_daemon_version,omitempty"`
	// FailLintRev＝最後一次失敗時，本機品質閘的規則版本（0＝記下來之前的舊版）。
	// 為什麼要記（inkstone/arcrun-rag#240 c18236）：品質閘的「疑似信用卡號」曾把頁碼誤判成卡號，
	// error_codes 91 份正常的卡因此連續失敗 8 次、停止自動重試。規則修好後，
	// 這些在舊規則下記的暫停要自己重排，不能靠使用者一份一份改檔。
	FailLintRev int `json:"fail_lint_rev,omitempty"`

	// ── 雲端對帳（`inkstone/arcrun-rag#140`，2026-08-26）──────────────────────
	// 病：上面那個 IngestedHash 的章**永遠不會過期**。雲端 08-14 被重裝／清空之後，
	// 檔案內容沒變 ⇒ 不產生事件 ⇒ 永遠不會重送，而且沒有任何地方會說話。
	// ⇒ 章的意思要從「我送過了」改成「我送過了**而且雲端現在還有**」，
	//   後半句只能去問雲端（見 cloud_audit.go）。這三個欄位是那個問答的記帳。
	//
	// CloudCheckedAt＝最後一次向雲端確認過這個檔的時間（unix 秒）。
	// 用途有二：①決定「太久沒對帳」該重問（cloudAuditRecheckInterval）；
	// ②讓候選排序把最久沒對的排前面 ⇒ 巨量資料夾也會被輪完，不會有人永遠排不到。
	CloudCheckedAt int64 `json:"cloud_checked_at,omitempty"`
	// CloudMissingAt＝最後一次「雲端查不到、章被拔掉」的時間（unix 秒，0＝從沒發生）。
	// 🔴 它同時是**防重送迴圈的閘**：雲端 ingest 非同步，剛送出去那幾秒查不到是正常的，
	//    沒有這個窗口，對帳下一輪又判它不在 ⇒ 每輪重送 ⇒ 把使用者的 AI 額度燒光
	//    ⇒ 那就是「把一個 bug 換成另一個」（#140 驗收條件 5 明文禁止）。
	CloudMissingAt int64 `json:"cloud_missing_at,omitempty"`
	// NoCloudCard＝這一次 ingest 蓋章時**沒有任何卡片被送上雲**
	//（萃取判定「無可萃取概念」，cards 為空 ⇒ direct.go 的送卡迴圈一圈都沒跑）。
	// 🔴 不記這一格的話，對帳每天都會查到「雲端沒有它」⇒ 每天重萃一次、永遠停不下來。
	//    舊的 manifest 沒有這一格＝當成「送過」，那正是本票要救的那批檔的處境。
	NoCloudCard bool `json:"no_cloud_card,omitempty"`
	// FormatDupOf＝同一個目錄下「同名不同格式」的另一份（優先序更高、真正進管線的那份）的相對路徑；
	// ""＝這份就是本尊。每輪掃描重算、不跨輪 carry。進度統計不把它算成一份獨立的原文件
	// （用戶的一份文件只算一次，#240 c18620）。
	FormatDupOf string `json:"format_dup_of,omitempty"`
	// TwinRoot／TwinPath＝這份檔的內容（hash）和「本尊」那份一模一樣，所以**沒有自己的卡**，
	// 只在本尊那張卡上多寫一行出處（inkstone/arcrun-rag#246 c18734：同內容的檔不論在哪兩個互不相關的
	// 路徑，只萃一張卡）。本尊＝另一個監看根（或同根另一路徑）的 manifest 條目。
	// 本尊消失／內容變了，下一輪由 sweepOrphanTwins 把這份放回佇列自己萃。
	TwinRoot string `json:"twin_root,omitempty"`
	TwinPath string `json:"twin_path,omitempty"`
	// TwinOriginPending＝這份雙胞胎已經記帳（章蓋了、指向本尊），但本尊那張卡的「### 出處」
	// 還沒把它這一行推上雲（inkstone/arcrun-rag#209 c10693）。
	// 為什麼不當場推：本尊那張卡在雲端是「整張刪掉重寫」（出處是卡的一部分，卡雜湊變了），
	// 一次要付一整張卡的寫入列。以前每份雙胞胎各推一次——同一份檔在三個新資料夾各有一份副本，
	// 舊資料夾那張**完全沒改過**的卡就被重寫三次，使用者看到的是「已經傳完的又在送」。
	// 現在雙胞胎先記帳，這一輪所有資料夾都處理完之後，每張本尊的卡只推一次（flushTwinOrigins）。
	// 推成功才清；失敗留著下一輪再試。
	TwinOriginPending bool `json:"twin_origin_pending,omitempty"`

	// ── 敘述類先進向量層（inkstone/arcrun-rag#296，見 passages.go）────────────
	// PassageMode＝這份檔走的是「切段進向量層」新路（沒有卡）。決定它改版／下架時怎麼清。
	// PassageCount＝上一次送上雲的段落數（段落 id 由路徑＋序號決定，下架／縮短時靠它知道要刪到哪）。
	// 🔴 跨輪要記住的欄位，scan.go 的 carry 必須帶上。
	PassageMode  bool `json:"passage_mode,omitempty"`
	PassageCount int  `json:"passage_count,omitempty"`
	// SrcPassageHash／SrcPassageCount＝「已經有卡的舊檔」另外由原檔切段補上原稿段落的記帳（#296 重開，見 passagepush.go
	// 的 backfillSourcePassages）。Hash＝補的是哪一版原稿（與 IngestedHash 相同＝這版補過了，冪等）；Count＝送了幾段（下架／縮短要刪）。
	// 與 PassageMode 分開：這種檔仍然有卡，改版時照卡片路重萃，之後 Hash 對不上再補一次。
	// 🔴 跨輪要記住的欄位，scan.go 的 carry 必須帶上。
	SrcPassageHash  string `json:"src_passage_hash,omitempty"`
	SrcPassageCount int    `json:"src_passage_count,omitempty"`
	// PassagesSentHash／PassagesSentCount＝0.18.147（arcrun-rag#487）：新檔「先送原文段落、接著萃卡」走到一半的記帳。
	// Hash＝原文段落已經送上去的是哪一版原稿（與目前原稿相同＝段落那一步不重做，只剩萃卡）；Count＝送了幾段（下架／縮短要刪）。
	// 卡片全部送完才蓋 IngestedHash 的章（有卡才算完成）；那一刻再把它轉成 SrcPassageHash／SrcPassageCount。
	// 🔴 跨輪要記住的欄位，scan.go 的 carry 必須帶上。
	PassagesSentHash  string `json:"passages_sent_hash,omitempty"`
	PassagesSentCount int    `json:"passages_sent_count,omitempty"`
	// PassagesImageUsed／PassagesImageTotal＝0.18.150（#487 第 98 則）：送原文段落當下，含大圖的頁讀了幾頁／共幾頁。
	// 讀圖每輪有名額，沒讀完的頁之後才讀到；Used<Total 表示段落是用不完整的文字切的，之後讀到更多頁要補送。
	PassagesImageUsed  int `json:"passages_image_used,omitempty"`
	PassagesImageTotal int `json:"passages_image_total,omitempty"`

	// SentSlices＝大卡「分段送」走到一半時，已經確定送達雲端的後面幾段（inkstone/arcrun-rag#399）。
	// 🔴 跨輪要記住的欄位，scan.go 的 carry 必須帶上。見 slicememo.go。
	SentSlices *SentSlices `json:"sent_slices,omitempty"`

	// ── 停工檔的「本地卡 vs 雲端卡」逐張對帳（inkstone/arcrun-rag#442，見 cardreconcile.go）────
	// ReconCheckedAt＝最後一次對過這份停工檔的時間（unix 秒），決定多久重對一次。
	// ReconMissing＝最後一次對帳時雲端缺的卡（頁名）；全到＝空。回報文字靠它說「缺哪張」。
	// 🔴 跨輪要記住的欄位，scan.go 的 carry 必須帶上（漏了＝每輪重對、缺卡說不出來）。
	ReconCheckedAt int64    `json:"recon_checked_at,omitempty"`
	ReconMissing   []string `json:"recon_missing,omitempty"`
}

// IndexCardFail＝一張目錄卡送失敗的病歷。
type IndexCardFail struct {
	Hash      string `json:"hash"` // 失敗時那版內容的雜湊（內容變了視同新卡，立即可再試）
	Count     int    `json:"count"`
	LastError string `json:"last_error"`
	LastFail  int64  `json:"last_fail_at"`
	NextRetry int64  `json:"next_retry"`
}

// retryBackoff 退避階梯：1m → 5m → 15m → 1h → 6h，之後每次 6h。
var retryBackoff = []time.Duration{
	1 * time.Minute, 5 * time.Minute, 15 * time.Minute, 1 * time.Hour, 6 * time.Hour,
}

// MaxFailBeforeSkip 連續失敗達此次數 → 該檔暫停自動重試，不再拖住佇列。
// 使用者改檔（content hash 變）或按「立刻同步」時仍會重試（見 MarkFailed／ShouldRetry）。
const MaxFailBeforeSkip = 8

// Manifest 對應一個被勾選的資料夾。
type Manifest struct {
	FolderID string `json:"folder_id"`
	// CloudVersion＝這一輪這個帳號的雲端版本（執行期由呼叫端填，不寫進檔案）。
	// MarkFailed 把它記進病歷、ShouldRetry 拿它判斷「雲端是不是已經修好那面牆」（#196）。
	CloudVersion string `json:"-"`
	// DaemonVersion＝這一輪小幫手自己的版本（執行期填，不寫進檔案）；""／dev＝不知道。
	DaemonVersion string `json:"-"`
	// FolderCardHashes＝每個子資料夾索引卡的內容雜湊（鍵＝相對監看根的目錄路徑）。
	// 冪等用：內容沒變就不重送（同 InventoryHash 的角色，只是一層變多層）。
	// 資料夾消失時由 syncFolderCards 清掉對應的鍵，不讓這張表無限長大。
	// （`inkstone/Arcrun#146` 碎形目錄索引）
	FolderCardHashes map[string]string `json:"folder_card_hashes,omitempty"`
	// WikiIndexHashes／WikiIndexFails＝雲端「目錄卡」（00-INDEX 與它的分層子卡）的送達記帳（#264）。
	// 鍵＝雲端卡名。Hashes＝最後一次成功送達的內容雜湊；Fails＝送失敗的病歷（有病歷＝畫面上算一筆「!」，
	// 退避到點自動重送，永不暫停——目錄卡沒上雲，AI 就走不到任何一張卡，不能安靜放著）。
	WikiIndexHashes map[string]string         `json:"wiki_index_hashes,omitempty"`
	WikiIndexFails  map[string]*IndexCardFail `json:"wiki_index_fails,omitempty"`
	Root            string                    `json:"root"`
	Entries         map[string]*ManifestEntry `json:"entries"`
	// InventoryHash＝最後一次**成功送達雲端**的資料夾總覽卡內容雜湊（結構先行，
	// InkStoneCo#43，見 inventory.go）。與 entries 的跨輪 carry 陷阱無關——這是
	// Manifest 層欄位，Scan() 的 rebuild 只重建 Entries，不會碰它，天然跨輪存活。
	InventoryHash string `json:"inventory_hash,omitempty"`
	// InventoryFailHash／InventoryNextRetry＝總覽卡上一次送失敗的內容雜湊與下次可重試
	// 時間（unix）。存在理由＝t195 同款：積壓卡住時每輪都有事件，沒有這道退避，
	// 雲端一壞就是每 5 秒撞一次。內容變了（雜湊不同）視同新卡，立即可再試。
	InventoryFailHash  string `json:"inventory_fail_hash,omitempty"`
	InventoryNextRetry int64  `json:"inventory_next_retry,omitempty"`
	// SourceOriginRepairedAt＝這個監看根的「### 出處」已全部改成
	// 「機器 › 知識庫 › 庫內路徑」的時間（unix 秒，0＝還沒修過）。
	// 🔴 `inkstone/Arcrun#167`：舊卡寫的是 `../<檔名>`（daemon 的內部目錄結構），
	//    AI 照著答，使用者走不到那個檔。修產生端只治得了新卡，既有的要就地重推
	//    （見 sourcerepair.go）。這一格的存在是為了**修完就不再每輪掃全庫**——
	//    沒有它，這個修復會變成一個永遠在跑的背景工作。
	SourceOriginRepairedAt int64 `json:"source_origin_repaired_at,omitempty"`
	// SecretRedactRev＝這個監看根的既有卡片，最後一次用哪一版機敏值遮蔽規則重掃過（0＝沒掃過；#294）。
	// 低於 secretRedactRevision ⇒ 下一輪就地重掃（見 secretrescan.go）。Manifest 層欄位，Scan() 不會重建它。
	SecretRedactRev int `json:"secret_redact_rev,omitempty"`

	// PendingTakedowns＝改名／搬移後「舊路徑」在雲端知識庫裡還沒下架成功的待辦清單
	// （key=舊相對路徑，value=該路徑當時導出的頁名）。InkStoneCo#44 ⑩：
	//
	// direct 模式把 renamed 事件當 added 處理（用新路徑重送一次萃取），但從未告訴
	// 雲端「舊頁名／舊路徑那份已經死了」——純改檔名時舊頁名的舊卡永久留著；搬到
	// 別的資料夾時（basename 不變 ⇒ 新舊頁名相同）舊的不刪、新的照寫，kbdb 裡同一份
	// 文件變兩套，其中一套指向已不存在的路徑，而且沒有任何機制會回頭發現它。
	//
	// 為什麼要持久化而不是「失敗了下一輪自然重試」（removed 事件的作法）：removed
	// 事件靠「檔案仍然不在」讓 Scan() 每輪重新偵測、重新補發；但 renamed 的配對
	// （removed×added 以 content_hash 配對）只在偵測到的那一輪出現一次，舊路徑已經
	// 不在任何一邊的掃描結果裡，下一輪不會再有 renamed 事件把它帶出來。不記住它，
	// 一次下架失敗（雲端剛好那幾秒掛掉）就永久遺失，舊卡從此不會再被清。
	PendingTakedowns map[string]string `json:"pending_takedowns,omitempty"`
	// PendingPassageTrims＝待下架路徑裡「走過向量層新路」的那幾份各有幾段（key＝路徑，value＝段數；#296）。
	// 與 PendingTakedowns 一起排、一起清；卡片那條撤除路對它們是零命中的空打，段落要另外刪。
	PendingPassageTrims map[string]int `json:"pending_passage_trims,omitempty"`
	// StaleCards＝重新萃取後換了名字、雲端還留著的舊概念卡（key＝原稿路徑；#493，見 cardtakedown.go）。
	StaleCards map[string][]takedownCall `json:"stale_cards,omitempty"`

	// CloudAuditAt＝這個資料夾最後一次跑雲端對帳批次的時間（unix 秒）。
	// 純節流用（cloudAuditFolderInterval）：daemon 預設 5 秒一輪，沒有這道閘
	// 就是每 5 秒對雲端發 20 個請求。與 InventoryHash 同為 Manifest 層欄位，
	// Scan() 的 rebuild 只重建 Entries，天然跨輪存活。
	CloudAuditAt int64 `json:"cloud_audit_at,omitempty"`
	// ── InkStoneCo#44 線 A：資料夾樹的冪等記帳（見 foldertree.go）───────────────
	// FolderTreeHash＝最後一次**成功送達雲端**的整棵樹內容雜湊；
	// FolderTreeFailHash／FolderTreeNextRetry＝上一次送失敗的內容與退避到期時間。
	// 存在理由與上面 InventoryHash 那三個完全同款（t195：沒有退避，雲端一壞就是每 5 秒撞一次）。
	// 同屬 Manifest 層欄位 ⇒ Scan() 的 rebuild 只重建 Entries，天然跨輪存活。
	// FolderTreeNextSend＝**成功送出後**的最小間隔到期時間（folderTreeMinInterval）。
	// 與上面兩個 *Retry 欄位是不同的東西：那兩個是「失敗退避」（t195 的慣例），
	// 這個是「成功也要節流」。需要它的原因是這棵樹沒有「本輪無事件就不送」那道閘
	//（空資料夾一個事件都沒有）⇒ 初次同步時內容雜湊每輪都變，沒有它就是每 5 秒
	// 一次雲端 KV 寫入，一小時燒光當天額度。
	FolderTreeHash      string `json:"folder_tree_hash,omitempty"`
	FolderTreeFailHash  string `json:"folder_tree_fail_hash,omitempty"`
	FolderTreeNextRetry int64  `json:"folder_tree_next_retry,omitempty"`
	FolderTreeNextSend  int64  `json:"folder_tree_next_send,omitempty"`

	// FolderTreeNextHeartbeat＝**內容沒變也要**強制重送的到期時間
	// （`folderTreeHeartbeatInterval`，見 foldertree.go 該常數的說明；
	// `inkstone/arcrun-rag#232`）。與上面三個欄位不同：那三個管「內容有變時」
	// 怎麼節流／退避，這一個管「內容沒變」時要不要照樣送一次去刷新雲端的
	// 存活判準（`daemon_active_libs` 48h TTL）——沒有它，靜止的資料夾會被
	// ①那道雜湊閘永遠擋住，48h 後 portal 就會誤判小幫手斷線。
	FolderTreeNextHeartbeat int64 `json:"folder_tree_next_heartbeat,omitempty"`
	// FolderTreeDaemonVersion＝最後一次**成功送達雲端**的那份資料夾樹，帶的小幫手版號
	// （`inkstone/arcrun-collector#1`）。與雲端「看得到哪一版」同一個來源：
	// 它不等於現在的版號 ⇒ 版號還沒報上去，要在這一輪最前面先報（syncVersionBeacon），
	// 不必等排在前面的大檔萃取跑完。
	FolderTreeDaemonVersion string `json:"folder_tree_daemon_version,omitempty"`
	// LedgerSig／LedgerNextRepeat＝最後一次成功送達的送件對帳摘要的簽章，與「還有沒送達的、下次該再報一次」的時間
	//（ledger.go；inkstone/Arcrun#330）。簽章變了＝摘要有實質變動，要送；差的件數不為 0 時
	// 每 ledgerRepeatInterval 重報一次，雲端才收得到「第二輪還是差這幾件」。
	LedgerSig        string `json:"ledger_sig,omitempty"`
	LedgerNextRepeat int64  `json:"ledger_next_repeat,omitempty"`
}

// QueueTakedown 記一筆「這個舊路徑（連同當時的頁名）還沒在雲端下架」的待辦。
// 冪等：同一路徑重複呼叫只覆蓋頁名（理論上不會變，但不假設呼叫端不會重複觸發）。
func (m *Manifest) QueueTakedown(oldPath, pageName string) {
	if m.PendingTakedowns == nil {
		m.PendingTakedowns = map[string]string{}
	}
	m.PendingTakedowns[oldPath] = pageName
}

// ClearTakedown 下架成功後從待辦清單移除。
func (m *Manifest) ClearTakedown(oldPath string) {
	delete(m.PendingTakedowns, oldPath)
	delete(m.PendingPassageTrims, oldPath)
}

// QueueTakedownOf＝QueueTakedown ＋ 若那份檔走過向量層，另記它的段數（#296）。e 可為 nil。
func (m *Manifest) QueueTakedownOf(oldPath, pageName string, e *ManifestEntry) {
	m.QueueTakedown(oldPath, pageName)
	if e != nil {
		n := e.SrcPassageCount
		if e.PassageMode {
			n = e.PassageCount
		}
		if e.PassagesSentCount > n { // #487：原文段落送了、卡還沒好
			n = e.PassagesSentCount
		}
		if n > 0 {
			if m.PendingPassageTrims == nil {
				m.PendingPassageTrims = map[string]int{}
			}
			m.PendingPassageTrims[oldPath] = n
		}
	}
}

// MarkPassagesIngested＝切段送上雲成功後的回寫：蓋章、記段數、標成「沒有卡」（雲端對帳別為它重萃）。
func (m *Manifest) MarkPassagesIngested(path, sourceHash string, at int64, count int) bool {
	if !m.MarkIngestedBy(path, sourceHash, at, "passages") {
		return false
	}
	e := m.Entries[path]
	e.PassageMode, e.PassageCount = true, count
	e.NoCloudCard = true
	return true
}

// MarkPassagesSent＝原文段落送上雲成功、但卡還沒好時的回寫（#487）。不蓋 IngestedHash 的章，
// 所以掃描會再給這份檔事件、萃卡路接著做；卡全部送完才算完成（見 SettlePassagesSent）。
func (m *Manifest) MarkPassagesSent(path, sourceHash string, count int) bool {
	e, ok := m.Entries[path]
	if !ok {
		return false
	}
	e.PassagesSentHash, e.PassagesSentCount = sourceHash, count
	return true
}

// MarkPassagesImages 記下送段落當下圖頁讀了幾頁／共幾頁（total＝0 表示這份檔沒有圖頁）。
func (m *Manifest) MarkPassagesImages(path string, used, total int) {
	if e, ok := m.Entries[path]; ok {
		e.PassagesImageUsed, e.PassagesImageTotal = used, total
	}
}

// PassagesImagesPending：段落是用不完整的圖頁文字切的（還有頁沒讀）。
func (e *ManifestEntry) PassagesImagesPending() bool {
	return e != nil && e.PassagesImageTotal > 0 && e.PassagesImageUsed < e.PassagesImageTotal
}

// SettlePassagesSent＝卡全部送完、蓋了 IngestedHash 的章之後呼叫：段落是同一版原稿的話，
// 把「段落已送」轉成既有的「原稿段落」記帳（SrcPassageHash／Count）——補段落的巡邏不會重補、下架／縮短刪得到。
func (m *Manifest) SettlePassagesSent(path string) {
	e, ok := m.Entries[path]
	if !ok || e.PassagesSentHash == "" || e.PassagesSentHash != e.IngestedHash {
		return
	}
	e.SrcPassageHash, e.SrcPassageCount = e.IngestedHash, e.PassagesSentCount
	e.PassageMode, e.PassageCount = false, 0
}

// UpgradePassageOnly＝0.18.147（#487）：0.18.144～146 把新檔切段送完就記完成、從沒萃過卡。
// 這些「只有原文段落、沒有卡」的檔（PassageMode）改記成「段落已送、卡還沒好」，拔掉完成章，
// 掃描下一輪會自己補一發事件，萃卡路接著做；使用者不用重放檔案。eligible 回 false 的（表格、關鍵資料夾…）不動。
// 回傳轉了幾份。
func (m *Manifest) UpgradePassageOnly(eligible func(path string, e *ManifestEntry) bool) int {
	n := 0
	for p, e := range m.Entries {
		if e == nil || !e.PassageMode || strings.TrimSpace(e.IngestedHash) == "" {
			continue
		}
		if eligible != nil && !eligible(p, e) {
			continue
		}
		e.PassagesSentHash, e.PassagesSentCount = e.IngestedHash, e.PassageCount
		e.PassageMode, e.PassageCount = false, 0
		e.IngestedHash, e.IngestedAt, e.ExtractedBy = "", 0, ""
		e.NoCloudCard = false
		n++
	}
	return n
}

// newUUID 產生 RFC 4122 v4 UUID（純 stdlib）。
func newUUID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = (b[6] & 0x0f) | 0x40 // version 4
	b[8] = (b[8] & 0x3f) | 0x80 // variant 10
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16]), nil
}

// LoadManifest 讀 manifest 檔；不存在＝新資料夾，生成 folder_id。
func LoadManifest(path, root string) (*Manifest, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			id, uerr := newUUID()
			if uerr != nil {
				return nil, uerr
			}
			return &Manifest{FolderID: id, Root: root, Entries: map[string]*ManifestEntry{}}, nil
		}
		return nil, err
	}
	var m Manifest
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, fmt.Errorf("manifest %s 解析失敗（不覆寫、直接報錯）: %w", path, err)
	}
	if m.Entries == nil {
		m.Entries = map[string]*ManifestEntry{}
	}
	if m.FolderID == "" {
		id, uerr := newUUID()
		if uerr != nil {
			return nil, uerr
		}
		m.FolderID = id
	}
	if root != "" {
		m.Root = root
	}
	return &m, nil
}

// MarkIngested 是「整條 ingest 鏈成功」後的回寫鉤子（design §2）：把該路徑的
// ingested_hash 接上當時送出的 source_hash。**R2 上傳成功不呼叫它**——上傳只是鏈的
// 第一環，要等 task 4（named-webhook → ingest workflow）確認成功才回寫；在那之前
// 同檔每輪重發 added/modified＝設計內重試，R2 端靠 HEAD no-op 天然冪等、零浪費。
// 回傳 false＝路徑已不在 manifest（例如回報前檔案又被改名/刪除），呼叫端自行決定忽略或告警。
func (m *Manifest) MarkIngested(path, sourceHash string, at int64) bool {
	return m.MarkIngestedBy(path, sourceHash, at, "")
}

// MarkIngestedBy 同 MarkIngested，另記「這輪是誰萃的」（extractor＝"claude"／"gemma"／""）。
//
// 為什麼另開一支而不是改 MarkIngested 的簽名：MarkIngested 有多個呼叫點
// （direct 兩處＋trigger.go 的 MarkIngestedEvents＋測試），改簽名會擴散破壞。
// 走無萃取器路徑（sync／直送）的呼叫端不必知道這個欄位，維持原簽名最小侵入。
func (m *Manifest) MarkIngestedBy(path, sourceHash string, at int64, extractor string) bool {
	e, ok := m.Entries[path]
	if !ok {
		return false
	}
	e.IngestedHash = sourceHash
	e.IngestedAt = at
	e.ExtractedBy = extractor
	e.TripletRev = currentTripletRev
	e.ConceptRev = conceptRevision // #489：整份（含每張概念卡）都送完才會走到這裡
	e.SentSlices = nil             // #399：整份送完（含最後送的第一段＝提交標記），分段記帳完成使命
	// 成功即清掉失敗狀態（t195）：下次再壞會從第一階退避重新算起。
	e.FailCount, e.LastFailAt, e.NextRetry = 0, 0, 0
	e.SlowTries = 0 // #458
	e.LastError = ""
	e.FailCloudVersion = ""
	e.FailLintRev = 0
	// #140：預設「這次有送卡上雲」；真的一張卡都沒送的那條路由呼叫端補打
	// MarkNoCloudCard（見 direct.go 的 cards 為空分支）。預設值放這裡而不是
	// 讓呼叫端每次都設，是因為漏設的方向要落在**安全的那一邊**：
	// 誤標 false ⇒ 頂多多對一次帳（一個唯讀請求）；誤標 true ⇒ 這個檔從此
	// 不再被對帳，雲端掉了也沒人發現——那正是本票在修的病。
	e.NoCloudCard = false
	e.TwinRoot, e.TwinPath = "", "" // 自己萃過卡＝不再是別人的雙胞胎（#246 c18734）
	e.TwinOriginPending = false
	// 🔴 CloudCheckedAt／CloudMissingAt **刻意不清**：
	//    前者是輪值排序的依據，後者是防重送迴圈的 grace 窗口與「補送過」的證據
	//    （ResyncSummary 靠 IngestedAt >= CloudMissingAt 判斷這份是不是剛補回來的）。
	//    清掉等於把剛補送成功的那批檔立刻放回可再拔章的池子。
	return true
}

// MarkNoCloudCard 標記「這次 ingest 沒有任何卡片被送上雲端」。
// 只有萃取判定「無可萃取概念」（cards 為空）的那條路會呼叫。見 NoCloudCard 欄位註解。
func (m *Manifest) MarkNoCloudCard(path string) bool {
	e, ok := m.Entries[path]
	if !ok {
		return false
	}
	e.NoCloudCard = true
	return true
}

// MarkFailed 記錄一次失敗並排定下次可重試時間（t195 指數退避）。
//
// 為什麼要記在 manifest 而不是記憶體：collector 每輪是獨立 process
// （`direct --once` 由看守器反覆拉起），記憶體狀態一輪就沒了——
// 這正是原本「1387 輪重試同一個檔」的原因：每輪都以為自己是第一次。
func (m *Manifest) MarkFailed(path string, at int64, reason string) bool {
	e, ok := m.Entries[path]
	if !ok {
		return false
	}
	// #201：上一筆病歷是「這台電腦沒連上網路」⇒ 那幾次不是這個檔的失敗，重新算起。
	// （更新前的舊版會把斷網也記成失敗，一個檔就這樣被記滿 8 次永久暫停。）
	if isLocalNetworkText(e.LastError) {
		e.FailCount = 0
	}
	e.FailCount++
	e.LastFailAt = at
	e.FailCloudVersion = m.CloudVersion   // #196：記下這次撞的是哪一版雲端
	e.FailDaemonVersion = m.DaemonVersion // #256：記下這次是哪一版小幫手試的
	e.FailLintRev = lintGateRevision      // #240：記下這次是哪一版品質閘判的
	if strings.TrimSpace(reason) != "" {
		e.LastError = reason // 存真因；退避訊息由呼叫端另外組，不覆蓋這裡
	}
	idx := e.FailCount - 1
	if idx >= len(retryBackoff) {
		idx = len(retryBackoff) - 1
	}
	e.NextRetry = at + int64(retryBackoff[idx].Seconds())
	return true
}

// MarkSlow 記下「這一發模型回得太慢、等到逾時」（inkstone/arcrun-rag#458）。
//
// 🔴 慢不是失敗：客戶用什麼模型、跑在什麼硬體上，我們沒辦法限制（leo 12-17）。
// 所以這裡**不加 FailCount、不排退避、不進 8 次停工**，只把 SlowTries 加一，
// 讓下一發等久一點；畫面上這份檔是「處理中」（Progress 數進 Pending）。
// 先前若已經因為同一件事被記成失敗（舊版把逾時記成失敗、還講成額度用完），
// 那些次數也一併清掉——它們本來就不是這份檔的病。
func (m *Manifest) MarkSlow(path string, at int64, waitedSec int) bool {
	e, ok := m.Entries[path]
	if !ok {
		return false
	}
	if e.FailCount > 0 && (isCloudSlowText(e.LastError) || isSlowModelText(e.LastError) || isLocalNetworkText(e.LastError)) {
		e.FailCount = 0
	}
	e.SlowTries++
	e.LastFailAt = at
	// #458：保險上限到了、我們放手，前一發可能還佔著模型（引擎不會取消上游）⇒ 暫不重送，免得疊上去。
	e.NextRetry = at + int64(slowRetryHold.Seconds())
	e.LastTookSec = waitedSec
	e.LastError = slowModelErr(waitedSec)
	return true
}

// networkRetryAfter＝這台電腦連不上網路時，多久之後再試同一個檔。
// 不是 0：斷網期間每 5 秒一輪，每輪都把大 PDF 重新轉一次文字是白燒 CPU；
// 也不長：網路一恢復，一分鐘內就要自己接上（#201 驗收：不用人按「立刻同步」）。
const networkRetryAfter = 60 // 秒

// MarkNetworkUnavailable 記下「這一發沒送出去，因為這台電腦連不上網路」（#201）。
//
// 🔴 **不動 FailCount**：請求沒離開這台電腦，不是這個檔壞了，也不該讓它往
// 「連續失敗 8 次、暫停自動重試」走。只留一個短短的等待，讓斷網期間不要每輪空轉。
func (m *Manifest) MarkNetworkUnavailable(path string, at int64, reason string) bool {
	e, ok := m.Entries[path]
	if !ok {
		return false
	}
	e.LastFailAt = at
	if strings.TrimSpace(reason) != "" {
		e.LastError = reason
	}
	e.NextRetry = at + networkRetryAfter
	return true
}

// HasOwnFailure＝這個檔**自己**失敗過（不含「當時這台電腦沒網路」那種）。
// 給斷路器判斷「這一發算不算第一次送」用（#121／#201）。
func (m *Manifest) HasOwnFailure(path string) bool {
	e, ok := m.Entries[path]
	return ok && e != nil && e.FailCount > 0 && !isLocalNetworkText(e.LastError)
}

// ShouldRetry 回報「這個檔現在該不該送」。
//
//   - 從沒失敗過 → true（行為與 t195 前一字不變）
//   - 還在退避窗口內 → false（**這是止血點：壞檔不再每 4 秒撞一次牆拖住整個佇列**）
//   - 連續失敗 ≥ MaxFailBeforeSkip → false（暫停自動重試）
//
// force＝使用者按「立刻同步」：忽略退避與上限一律重送
// （人明確要求時不該被機器的退避擋住）。
// 另：使用者改檔會讓 content hash 變 → 走的是「內容變更」路徑，本函式不介入。
func (m *Manifest) ShouldRetry(path string, now int64, force bool) bool {
	e, ok := m.Entries[path]
	if !ok {
		return true
	}
	if force {
		return true
	}
	// #201：最近一次是「這台電腦沒連上網路」⇒ 不管記了幾次（包括 0 次），等短暫的窗口過了就再試。
	// 舊版把斷網記成這個檔的失敗，leo 的 KB 有 17 份就這樣被永久暫停（最早 08-14）。
	// 要放在 FailCount==0 之前：MarkNetworkUnavailable 不加次數，放後面等於那 60 秒不存在。
	if isLocalNetworkText(e.LastError) {
		return now >= e.NextRetry
	}
	// #458：上次是模型回得太慢 ⇒ 不是失敗，下一輪就接著整理（下一發會等得更久，見 MarkSlow）。
	if isSlowModelText(e.LastError) {
		return now >= e.NextRetry
	}
	// #246 c18745：舊版「檔太大、沒收」的病歷——現行程式會分次讀＋書籤續讀，立刻重排一次
	// （重撞會記成新的 LastError，不會無限重排）。
	if isLegacyTooBigText(e.LastError) {
		return true
	}
	if e.FailCount == 0 {
		return true
	}
	// #256 c18930／c18940 巡邏：每筆失敗都記得「當時是哪一版雲端、哪一版小幫手試的」。
	// 現在的版本跟當時不同，而這類失敗有可能被新版補上缺的能力 ⇒ 不等退避、不等按鈕，下一輪就再試一次。
	// 再失敗時 MarkFailed 會記下新版本，之後照退避（版本沒變＝能力沒變＝不燒額度）。
	if m.patrolRetryDue(e) {
		return true
	}
	if e.FailCount >= MaxFailBeforeSkip {
		// #201：「雲端當時還是舊版、沒有 AI」不是這個檔的病——雲端更新之後要自己再試。
		// 退避窗口照舊（最長 6 小時一次），雲端還沒更新的話頂多每 6 小時白問一發。
		// #196：同理，「單次呼叫子請求太多」在雲端 1.4.64 之前是引擎的病（每個節點多打 3 發附帶呼叫）。
		// 病歷是在舊雲端上記的、而現在的雲端已經修好 ⇒ 再試。
		// 在已修好的雲端上又撞 ⇒ 這次 MarkFailed 會記下新版本號 ⇒ 不再自動重試（卡真的太大，重撞只是燒額度）。
		// #240 c18241：暫時性的失敗（雲端 AI 內部錯誤、連線中途被重設）不是這個檔的病，
		// 不該因為撞滿 8 次就永遠停掉；照 6 小時的退避窗口繼續試，等對面好了自然會過。
		// 雲端資料庫每日額度用完同理：隔天重置就會過；額度還沒重置時，送出前會被額度剎車擋下，不會白打。
		if (isTransientCloudText(e.LastError) || isD1QuotaText(e.LastError)) && now >= e.NextRetry {
			return true
		}
		if isNoTextText(e.LastError) && now >= e.NextRetry {
			return true // #251：掃描檔病歷是在沒有讀圖的版本／雲端上記的；雲端更新後照退避窗口再試（舊雲端會在第一發 404 就回原病歷）
		}
		if isCardCollisionText(e.LastError) && now >= e.NextRetry {
			return true // #246 c18722：舊版把撞名當成死路；現在機器自己消歧，病歷照退避窗口重排
		}
		if cardNumberRuleFixedSince(e) {
			return true // #240：舊規則誤判的暫停，規則修好後一次性重排（再失敗會記新規則版號，不會再自動重排）
		}
		return (isOldCloudText(e.LastError) || m.subrequestWallFixedSince(e)) && now >= e.NextRetry
	}
	return now >= e.NextRetry
}

// patrolRetryDue＝這筆失敗當時缺的能力，可能已被「換版」補上（巡邏的判準，版本不明一律不放行）。
//
//	失敗種類              可能補上它的變化
//	雲端端（回應太大、雲端沒寫進、暫時性、額度、舊雲端） 雲端版本
//	沒有文字層（讀圖）、舊的「太大了」                  雲端版本或小幫手版本
//	萃取 JSON 解析失敗、轉檔失敗                        小幫手版本
//
// 不含：子請求牆（#196 自有判準）、品質閘（lint 規則版號）、撞名（機器自己消歧）。
func (m *Manifest) patrolRetryDue(e *ManifestEntry) bool {
	cloudChanged := m.CloudVersion != "" && e.FailCloudVersion != m.CloudVersion
	daemonChanged := m.DaemonVersion != "" && m.DaemonVersion != "dev" && e.FailDaemonVersion != m.DaemonVersion
	msg := e.LastError
	switch {
	case msg == "":
		return false
	case isCloudSideFailureText(msg):
		return cloudChanged
	case isNoTextText(msg) || isLegacyTooBigText(msg):
		return cloudChanged || daemonChanged
	case strings.Contains(msg, "萃取 JSON 解析失敗") || strings.Contains(msg, "轉檔失敗"):
		return daemonChanged
	}
	return false
}

// isCloudSideFailureText＝病歷出在雲端那一側（升級雲端有機會修好），不是這個檔本身或本機規則的病。
// 不含：子請求牆（有自己的 1.4.64 判準 subrequestWallFixedSince）、品質閘、轉檔、沒有可抽取、卡片撞名這類「換雲端也一樣」的。
func isCloudSideFailureText(msg string) bool {
	if msg == "" || isSubrequestLimitText(msg) {
		return false
	}
	if isTransientCloudText(msg) || isD1QuotaText(msg) || isOldCloudText(msg) {
		return true
	}
	for _, mark := range []string{"回應太大", "雲端沒有把這一份寫進", "雲端收下了，但", "雲端萃取失敗", "HTTP 5"} {
		if strings.Contains(msg, mark) {
			return true
		}
	}
	return false
}

// subrequestFixedRelease＝雲端第一個帶「每次呼叫附帶子請求改成常數」修正的版本
// （Arcrun 1eb26c9，首次出貨＝1.4.64，inkstone/arcrun-rag#196）。
const subrequestFixedRelease = "1.4.64"

// isSubrequestLimitText＝病歷是 Cloudflare「單次 Worker 呼叫子請求太多」。
func isSubrequestLimitText(msg string) bool {
	return strings.Contains(msg, "Too many subrequests")
}

// cloudHasSubrequestFix＝這個雲端版本已經帶子請求修正（""、舊日期格式、比 1.4.64 舊 ⇒ false）。
func cloudHasSubrequestFix(version string) bool {
	head := strings.TrimSpace(strings.SplitN(version, "+", 2)[0])
	return isSemverLike(head) && compareSemver(head, subrequestFixedRelease) >= 0
}

// subrequestWallFixedSince＝這筆暫停是舊雲端的子請求牆造成的，而這一輪的雲端已經修好。
func (m *Manifest) subrequestWallFixedSince(e *ManifestEntry) bool {
	return isSubrequestLimitText(e.LastError) &&
		cloudHasSubrequestFix(m.CloudVersion) &&
		!cloudHasSubrequestFix(e.FailCloudVersion)
}

// lintGateRevision＝品質閘規則版本。2＝信用卡號改成「形狀＋發卡組織前綴＋Luhn 校驗」（修頁碼誤判）。
// 改了會讓舊規則下的暫停失效的規則時才 +1，並在下面補一個 …FixedSince 判斷。
const lintGateRevision = 2

// cardNumberRuleFixedSince＝這筆暫停是舊規則的「疑似信用卡號」誤判造成的（規則版本 < 2）。
func cardNumberRuleFixedSince(e *ManifestEntry) bool {
	return e.FailLintRev < 2 &&
		strings.Contains(e.LastError, "品質未過") &&
		strings.Contains(e.LastError, "疑似信用卡號")
}

// isTransientCloudText＝病歷是「暫時性」的：雲端 AI 自己內部出錯／路由不到模型（Workers AI 4007、4002）、
// 雲端閘道 502／503／504、連線中途被對方重設或讀到一半斷線。
// 判準是「同一份檔、同樣內容，下一次大概就過了」。**不含**額度用完（429／daily_write_budget，等隔天）、
// 品質閘、JSON 解析、卡片撞名——那些重試只是重撞。
func isTransientCloudText(msg string) bool {
	if msg == "" {
		return false
	}
	for _, mark := range []string{
		"4007:", "4002:", "An internal server error occured", "could not route request",
		"雲端萃取失敗（HTTP 502）", "雲端萃取失敗（HTTP 503）", "雲端萃取失敗（HTTP 504）",
		"connection reset by peer", "unexpected EOF", "i/o timeout", "TLS handshake timeout", "broken pipe",
		// #256 c19045：雲端那一側回得太慢／沒回（stallguard 的措辭）。畫面對用戶說「稍後會自動恢復」，
		// 這句就得是真的：算雲端端暫時性失敗——換版即重送，撞滿 8 次後照退避窗口繼續試。
		"回得太慢", "沒有回應；稍後會自動恢復",
		"連線在中途被切斷", // #330：cloudcallerr.go 對「被中途切斷」的說法
	} {
		if strings.Contains(msg, mark) {
			return true
		}
	}
	return false
}

// isCardCollisionText＝舊版「卡片位置被佔用」的病歷（現在由消歧處理，不再是錯誤）。
func isCardCollisionText(msg string) bool {
	return strings.Contains(msg, "卡片位置被佔用")
}

// isLegacyTooBigText＝舊版（#213 之前）「這份檔太大了…所以這次沒有收它」的病歷。
// 現行程式碼已經沒有這句：大檔走分次讀＋書籤續讀，不再拒收，所以它不是「用戶自己要修」的錯，
// 而是舊版留下的紀錄——要重新排隊，走續讀那條路。
func isLegacyTooBigText(msg string) bool {
	return strings.Contains(msg, "太大了")
}

// isNoTextText＝掃描成圖片、沒有文字層的檔（ErrNoText）。#246 c18750：歸「不支援」那一類——
// 不算可讀檔、不進 !N、不叫用戶動手；檔不動不刪，之後文字辨識（#251）做了再回到可讀檔。
func isNoTextText(msg string) bool {
	return strings.Contains(msg, "沒有可抽取的文字")
}

// isOldCloudText＝病歷上寫的是「雲端還沒有這個功能」（舊版雲端），不是檔案本身的問題。
func isOldCloudText(msg string) bool {
	return strings.Contains(msg, "沒有綁定 Workers AI") || strings.Contains(msg, "沒有雲端萃取功能")
}

// Save 原子寫入（temp + rename），避免掃描中斷留半個 JSON。
func (m *Manifest) Save(path string) error {
	data, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".manifest-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(append(data, '\n')); err != nil {
		tmp.Close()
		os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmpName)
		return err
	}
	return os.Rename(tmpName, path)
}
