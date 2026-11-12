<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/cueline-banner-dark.svg">
  <img alt="CueLine — ChatGPT 下指令，你的機器執行。" src="docs/assets/cueline-banner-light.svg" width="100%">
</picture>

<p align="center">
  <a href="https://github.com/Seraphim0916/cueline/actions/workflows/ci.yml"><img alt="ci" src="https://github.com/Seraphim0916/cueline/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/cueline"><img alt="npm" src="https://img.shields.io/npm/v/cueline"></a>
  <a href="package.json"><img alt="node" src="https://img.shields.io/node/v/cueline"></a>
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/npm/l/cueline"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <b>繁體中文</b> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a>
</p>

CueLine 讓一個使用 Pro 模型的 ChatGPT 網頁對話決定下一步，再由本機 Codex 或 Claude Code 執行已明確認領的工作。
它適合想借重網頁模型判斷、又不想把本機工具交給網頁端的開發者。
每場執行都可接續、可稽核；證據不清楚時，CueLine 會停下來而不是猜測。

<img alt="CueLine 架構：ChatGPT 網頁對話每輪發出一道文字指令，CueLine 驗證並記錄，目前的 Codex 執行獲准的本機工作。" src="docs/assets/cueline-architecture-zh-TW.svg" width="100%">

CueLine 是獨立實作，**沒有任何 runtime npm 相依套件**，也不是 Omnilane 的包裝層。

## CueLine 遇到不確定就停下來

CueLine 採用失敗關閉（fail-closed）設計。送出結果不明、回覆中的 run／round／request 身分不符，或目前的 ChatGPT 分頁無法確定時，CueLine 會凍結該場執行，要求你明確執行 `reconcile`。它不會猜，也不會自行重送。

這個界線很重要：ChatGPT 沒有本機工具，主控端只回傳文字指令；本機 Codex 或 Claude Code 負責提供儲存庫證據、明確認領工作，並決定哪些動作可在本機執行。

## 最新版本：0.7.9

- 維護版本，收錄 0.7.8 之後審查輪次的 32 個修正：格式錯誤的輸入（稀疏陣列、路由參數裡的 NUL、超過大小上限或字串沒結束的控制信封）會以具名錯誤拒絕，等待也不會睡過期限。
- 橋接與通道狀態在並行時更安全：同一路徑的橋接寫入會排隊，通道鎖讀取錯誤會往上傳，清理不會動到仍有工作中執行者的執行。沒有新功能，JSON Schema 沒有變更。

完整內容請看 [0.7.9 changelog](CHANGELOG.md#079---2026-11-12)。

### 保留的 0.7.8 變更

- 執行目錄被刪掉之後再釋放執行租約，現在會以 `RUN_NOT_FOUND` 失敗，不會無限重試、讓行程一直不結束。
- 租約心跳正占用執行租約時送出呼叫端工作結果，會等最多 10 秒，不再立刻以 `RUN_ALREADY_ACTIVE` 失敗。

完整內容請看 [changelog](CHANGELOG.md#078---2026-10-03) 或版本化的 [v0.7.8 release](https://github.com/Seraphim0916/cueline/releases/tag/v0.7.8)。

## 一次執行實際上怎麼跑

<img alt="Caller-first CueLine 執行：ChatGPT 下文字命令，目前的 Codex 做本機唯讀查驗，CueLine 回送有界證據直到 complete。" src="docs/assets/cueline-loop-zh-TW.svg" width="100%">

每一輪：CueLine 先把自己「即將問什麼」寫進紀錄，送出一份觀測（observation）到對話裡，之後再讀回**恰好一個** `<CueLineControl>` 封包。主控端從五個動作裡挑一個——`dispatch`、`wait`、`inspect`、`complete`、`blocked`——封包以外的任何文字都不會被執行。指令若寫錯 run、寫錯輪次，或工作定義有問題，會被退回去做有次數上限的修正，而不是靠猜。迴圈會在單次可靠送出後以 `awaiting_controller` 暫停，也會停在 caller 交接、`complete`、`blocked`，或連續停滯達到保險絲門檻時。

主控指令另有 fail-closed 資源上限：每個封包 131,072 字元、每次 dispatch 最多 64 個工作、每次 wait 或 inspect 最多 256 個明確 job ID。這些檢查發生在註冊工作或啟動行程之前。

主控輪數預設無上限。傳入正整數 `maxRounds` 才會替 run 選用一個跨所有無 owner 暫停的持久總輪數上限；之後續跑通常省略它並沿用既有值，傳入不同數字會被拒絕。預設煞車是持久的 12 輪停滯保險絲：CueLine 會把去除身分欄位的結構化主控命令，連同該輪實際觀測到的工作證據算成指紋；任一項有變化就歸零，連續 12 次沒有變化則以 `stagnation_detected` 關閉 run。

`startCueLineRun` 與 `runCueLine` 都預設使用 `caller` executor。使用內建瀏覽器時，CueLine 只送一次、保存精確對話 URL，然後回傳 `awaiting_controller` 並釋放 runtime lease，不會讓單一工具呼叫卡著等 Pro 思考。之後的 `continueCueLineRun` 只做一次唯讀觀測；若仍未完成，就再次回傳 `awaiting_controller`，絕不重送。`advise` 派工回傳 `awaiting_caller`，沒有副作用 claim，需協調單一 session。`work` 派工回傳 `awaiting_caller_work`，在目前 Codex 呼叫 `claimCueLineCallerJob` 與 `startCueLineCallerWorkLease` 前，絕對尚未開始本機修改。claim 綁定 run、job、task hash、絕對 workdir、canonical 目錄身分、caller identity 與 fencing token；本機工作只能使用它回傳的 `resolvedWorkdir`。heartbeat 只證明 executor 還持有工作；另有持久進度 checkpoint 證明工具、落盤或驗證確實完成。已開始的工作不會自動重試；claim 逾期、連續一小時沒有新進度，或到達 24 小時絕對上限，都會成為 `ambiguous`，必須由 Pro 重新派出一份新工作後才能再修改。Pro 只提出與審查文字指令，沒有親自使用本機工具。

Process 模式必須同時指定 `executor: "process"` 與 `allowProcessExecution: true`，非終態續跑也要再次傳入第二道授權。內建 route 另加 `--ignore-user-config`，不讓隱藏 worker 載入使用者設定的 MCP server 或其命令參數。通道（lane）必須啟用、候選項必須在任何程序啟動**之前**就確認可用、`argv[0]` 必須早已由路由設定註冊。沒有任何東西會經過 shell。唯讀工作預設全域與每 lane 最多同時 2 個；只要批次包含 `work` 就維持串行。狀態會顯示解析後 runner、PID、phase、最後進度時間，以及安全辨識到的 model/provider。

主控協定刻意區分路由層級：`lane` 填的是通道名稱 `default`；`codex-default` 是該通道內的候選執行器，不是通道。CueLine 會在註冊任何工作前先驗證整份 `dispatch`；只要包含無效通道或執行器，整份派工就會被退回修正，不會先執行其中一部分。

這是允許清單（allow-list），不是沙箱。已註冊的工作行程擁有跟 CueLine 行程本身相同的權限；`advise` 對應 Codex 的唯讀沙箱、`work` 對應 `workspace-write`，但你註冊了什麼，就等於你授權了什麼。

## 執行狀態

每場執行都會儲存在 `~/.cueline/runs`，並保留完整的 append-only 事件時間軸。斷線、當機或更換本機 session 都不會抹掉該場執行；可用持久化的 `runId` 接續。

<img alt="CueLine 執行狀態：ready、awaiting_controller、awaiting_caller、awaiting_caller_work、complete、blocked、cancelled，以及每個狀態的意義。" src="docs/assets/cueline-states-zh-TW.svg" width="100%">

`cueline run status <run-id> --json` 回報持久狀態與 `safeNextAction`；`cueline run doctor <run-id> --json` 把同一份快照轉成穩定的 finding 代碼與一個安全的下一步。任何含糊情境——可能已送出的點擊、逾期的已啟動 claim、人工附件送出——CueLine 都會停下來要求明確 reconcile，而不是重送。完整恢復契約見 [state and recovery](docs/state-and-recovery.md)。

## 主控端必須是 Pro 模型

除非輸入框的模型選單顯示 `Pro`，否則 CueLine 拒絕送出。怎麼到 `Pro` 要看 ChatGPT 的介面。舊的模型選單上，CueLine 會先把輸入框切成 `Pro`——這是它唯一被允許做的模型切換；在一次已驗證的實機執行中，它把 Instant 切成 Pro，回應回來的是 `gpt-5-6-pro`。新介面把 Pro 放在「推理強度」滑桿的最右一段，CueLine 不會拖動滑桿：操作者要在執行前自己拖到 `Pro`；其他任何值（包括只是以 Pro 開頭的名稱）都會在輸入或送出之前以 `PRO_MODEL_UNAVAILABLE` 明確失敗。

選了不等於證明了。每次回應之後，CueLine 會讀取該則已完成助理訊息的模型 slug，並要求它是 Pro 的 slug；送出與回覆之間若被降級，會被抓出來，而不是被信任。失敗會以 `MODEL_SELECTOR_MISSING`、`PRO_MODEL_UNAVAILABLE`、`PRO_MODEL_SELECTION_FAILED` 或 `PRO_MODEL_MISMATCH` 浮現——絕不會變成一個被接受的答案。

ChatGPT Pro 訂閱方案與「選定的 Pro 模型」是兩回事。帳號或個人資料標籤上出現 `Pro`，只是訂閱方案的證據，永遠不算模型證據；只有回應的模型 slug 才算。每一輪實機回合都會保存 `controller_response_received`，帶著 `selected_model_label`、`response_model_slug` 與 `model_evidence_source`，因此「是哪一種證據證明了模型」事後仍可稽核。

## 五分鐘上手

### Codex

下列指令使用預設安裝方式，會同時接好 Codex 與 Claude Code。若只要安裝 Codex，請改用 `cueline install --codex-only`。

你需要 Node.js 22 以上、帶內建瀏覽器的 Codex，以及——若要用內建的預設通道——`PATH` 上有 `codex` CLI。

從 npm registry 安裝：

```bash
npm install -g cueline@0.7.9
cueline install
cueline doctor
```

0.7.9 的 GitHub 套件發布後，也可安裝版本化 tarball，並核對隨附的 `.sha256` checksum：

```bash
npm install -g https://github.com/Seraphim0916/cueline/releases/download/v0.7.9/cueline-0.7.9.tgz
cueline install
cueline doctor
```

`cueline install` 會建立五條受管理的符號連結，預設同時接好 Codex 與 Claude Code。可用 `--codex-only` 或 `--claude-only` 限定範圍；`--uninstall` 模式只移除 CueLine 自己建立的連結，遇到外來路徑會拒絕取代或移除。

### Claude Code

```bash
npm install -g cueline@0.7.9
cueline install --claude-only
cueline doctor
export CUELINE_HOST_BRIDGE="/absolute/path/to/host-bridge"
cueline-claude-desktop-lane status
cueline-claude-desktop-lane daemon "<task>"
```

依下節設定 MCP server，再從 Claude Code Desktop 的 shell 工具以 **Run in background** 模式執行 daemon。不要加上 `&`、`nohup` 或 `disown`。保存回傳的 `runId`，供狀態查詢、復原與接續執行使用；要接續已儲存的執行，請用 `cueline-claude-desktop-lane daemon --resume <runId>`。

預設安裝指令是 `cueline install`，會同時接好兩個平台。由模型逐回合驅動瀏覽器的宿主可能需要放寬時窗；請依「設定」一節使用 `CUELINE_COMPOSER_READY_TIMEOUT_MS` 或 `CUELINE_BROWSER_OPERATION_TIMEOUT_MS`。

### MCP server

設定 MCP client 以換行分隔的 stdio 啟動 CueLine：

```json
{
  "mcpServers": {
    "cueline": {
      "command": "cueline",
      "args": ["mcp", "serve"]
    }
  }
}
```

這個零執行期相依的 server 實作 MCP `2025-11-25`，提供 start、continue、去敏感化的 status/doctor/list，以及有圍欄的 caller claim/start/heartbeat/progress/result 工具，另有由 executor 持有的 work-lease 工具 `cueline_start_caller_work_lease`、`cueline_caller_work_lease_status` 與 `cueline_end_caller_work_lease`。它絕不回傳原始逐字稿。除非該次工具呼叫同時設定 `executor: "process"` 與 `allowProcessExecution: true`，否則行程執行保持關閉；第一次成功的 caller 工具呼叫會把這條 stdio session 綁定到一個穩定且明確的 `callerId`，之後每次都要帶精確的 claim ID 與圍欄 token。會推進瀏覽器的呼叫需要 server 宿主注入 CueLine 內建的 Browser binding；沒有它的單純子行程會回傳 `IAB_BROWSER_MISSING`，但持久化的 start/status/doctor/list 與 caller 圍欄仍然可用。只有 JSON-safe 的 API 選項會跨越協定；Browser、環境、時鐘與中止 binding 一律由宿主注入。

### 從原始碼安裝

```bash
git clone https://github.com/Seraphim0916/cueline.git
cd cueline
npm ci
npm run build
./install.sh      # 為 Codex 與 Claude Code 建立五個符號連結
cueline doctor
```

`install.sh` 只建立五個符號連結，不做別的：`~/.codex/skills/cueline`、`~/.claude/skills/cueline-host`（設定 `CLAUDE_CONFIG_DIR` 時改用該目錄下的 `skills/cueline-host`），以及 `~/.local/bin/cueline`、`~/.local/bin/cueline-claude-desktop-lane`、`~/.local/bin/cueline-claude-desktop-mailbox`。預設同時安裝兩個平台；使用 `--codex-only` 或 `--claude-only` 可限制範圍。它拒絕覆寫不屬於自己的路徑，而 `./install.sh --uninstall` 也只會在選定範圍移除自己建立的連結。

接著，在 Codex 裡：

1. 用 Codex 的內建瀏覽器開啟 `https://chatgpt.com` 並登入。
2. 讓你要當主控的那個對話保持選取狀態——該頁面就是主控端。若沒有已選取的分頁、且同時有多個相符的 ChatGPT 分頁，CueLine 會回傳 `IAB_CHATGPT_TAB_AMBIGUOUS`，而不是擅自挑第一個。它的輸入框必須停在 `Pro`：舊的模型選單上，CueLine 會替你選成 `Pro`；新的「推理強度」滑桿要你先自己拖到 `Pro`。不是 `Pro` 就拒絕送出。
3. 請 Codex 用 CueLine 處理這件事：*「用 CueLine，讓那個開著的 ChatGPT Pro 對話來指揮這項任務。」*
4. 留著回傳的 `runId`。中斷的執行要續跑，就靠它。

內建的 `cueline` skill 是從 Codex 自己的 Node runtime 驅動這個套件的——內建瀏覽器的物件就活在那裡。另外開一個單獨的 `node` 行程並不會繼承它。

Claude Code Desktop 可透過套件內附的檔案信箱指令驅動同一套主控核心。操作方式見[用 Claude Code Desktop 驅動 CueLine](docs/claude-desktop-host.md)。

### Claude Code Desktop host

npm 套件內含 `cueline-host` skill 與兩個指令：

```bash
export CUELINE_HOST_BRIDGE="/absolute/path/to/host-bridge"
cueline-claude-desktop-lane status
cueline-claude-desktop-lane daemon "<task>"
```

先依上方範例設定 CueLine MCP server，再用 Claude Code Desktop shell 工具的
**Run in background** 模式啟動 daemon。不要自行加 `&`、`nohup` 或 `disown`；
背景工作由 Desktop harness 管理。host skill 每次只認領一個信箱請求、執行一個
瀏覽器動作，再用 `cueline-claude-desktop-mailbox` 原樣發布結果。若狀態顯示動作
結果不明，先查持久化 lane 證據，不要直接重試動作。

完整安裝、請求方法、階段協定與復原規則：
[用 Claude Code Desktop 驅動 CueLine](docs/claude-desktop-host.md)。

## 從程式碼驅動

```js
import {
  claimCueLineCallerJob,
  continueCueLineRun,
  createCodexIabAdapter,
  runCueLine,
  startCueLineCallerWorkLease,
  submitCueLineCallerJobResult,
} from "cueline";

let result = await runCueLine({
  request: "Inspect the repository, delegate an implementation plan, and report the evidence.",
  browser: createCodexIabAdapter({ browser: globalThis.browser }),
  // 選填並明確啟用：archiveControllerConversationOnComplete: true,
  // 選填：conversationUrl、routingConfig / routingConfigPath、home、cwd、
  // runTimeoutMs、signal，以及各工作／預設期限。
}); // 預設 executor: "caller"

while (["awaiting_controller", "awaiting_caller", "awaiting_caller_work"].includes(result.status)) {
  if (result.status === "awaiting_controller") {
    await waitBeforeNextObservation(); // 有界退避；絕不重送
  } else if (result.status === "awaiting_caller") {
    for (const job of result.pendingJobs ?? []) {
      const stdout = await executeExactLocalAdvice(job.spec.task);
      await submitCueLineCallerJobResult(result.runId, job.jobId, {
        status: "succeeded",
        stdout,
      });
    }
  } else {
    for (const job of result.pendingJobs ?? []) {
      if (job.spec.mode !== "work") continue;
      const claim = await claimCueLineCallerJob(result.runId, job.jobId, {
        callerId: "stable-codex-task-identity",
      });
      const proof = {
        claimId: claim.claimId,
        callerId: claim.callerId,
        fencingToken: claim.fencingToken,
      };
      const lease = await startCueLineCallerWorkLease(claim);
      let stdout;
      try {
        stdout = await executeExactLocalWork(job.spec.task, claim.resolvedWorkdir, {
          signal: lease.signal,
          // 只能在 executor 觀察到工具、checkpoint 或驗證確實完成後呼叫。
          onCompletedProgress: (progress) => lease.recordProgress(progress),
        });
        lease.assertHealthy();
        await submitCueLineCallerJobResult(
          result.runId,
          job.jobId,
          { status: "succeeded", stdout },
          { claim: proof },
        );
      } finally {
        await lease.stop();
      }
    }
  }
  result = await continueCueLineRun({ runId: result.runId });
}

if (result.status === "complete") {
  console.log(result.finalDeliveryText);
}
```

直接呼叫程式庫 API 時，`startCueLineCallerWorkLease` 的續租 timer 位於 executor client（呼叫它的那個行程），不在 MCP server，也不由 LLM 逐次決定；透過 MCP 工具時，這個 executor 就是常駐的 MCP server。預設每 60 秒 heartbeat，預設 claim TTL 是五分鐘；heartbeat 只表示「executor 還持有這份工作」。另一個一小時進度期限，只會在 `recordProgress` 持久接受一個新的小寫 SHA-256 證據雜湊，而且種類是 `tool_completed`、`checkpoint_persisted` 或 `verification_completed` 時重算；同一 claim 以前用過的雜湊不能反覆延命。首次持久 start、最新持久進度時間與完整已接受雜湊紀錄都會跨 executor 重啟保留，因此重建 lease 不能把一小時或 24 小時重新歸零。若一小時沒有新進度，lease 會先嘗試寫入 `caller_work_review_required`、把舊 job 標成 `ambiguous`，再中止 `lease.signal`；若連這筆持久寫入也失敗，heartbeat 仍會停止，之後由原本的 claim 逾期機制安全收斂成 `ambiguous`。舊 claim 不會復活：請續跑同一個 CueLine run，讓 Pro 看證據後明確派出新 job。無論有沒有進度，24 小時都是絕對上限，也走同一條重新審查路徑。

長時間工作可在 `cueline_claim_caller_job` 傳入較大的 `ttlMs`（預設 300,000 毫秒，整數範圍 1,000–86,400,000 毫秒）；MCP 伺服器重啟後若出現 `MCP_CALLER_WORK_CLAIM_NOT_IN_SESSION`，須在認領到期前用相同 `callerId` 重新認領，再呼叫 `cueline_start_caller_work_lease`，換身分會得到 `CALLER_WORK_ALREADY_CLAIMED`，已開始但逾期的工作則變成 `ambiguous`，不能恢復或自動重做。

`archiveControllerConversationOnComplete` 預設為 `false`，並在建立 run 時固定。啟用後，CueLine 會先把 `complete` 寫進持久紀錄，再於 Pro 未回答時封存那一個精確對話。點擊 fence 前能證明尚未點擊的失敗可以重試；fence 後只要逾時、重開、換頁或缺少完成證據，就標成 `ambiguous` 且永不再點。`blocked` 與 `cancelled` 一律保留原對話。

若回傳 `awaiting_controller`，代表同一個精確 request 已送出、但 Pro 回覆尚未被觀測；稍後續跑只會唯讀觀測，不會重送。`awaiting_caller` 交接 `advise`；`awaiting_caller_work` 則必須依序 claim、start、執行、heartbeat 與帶 claim proof 提交結果。Pro 網頁從未直接使用本機工具。

`listCueLineRuns()` 是唯讀且已去敏感資訊的 run 清單，可用來找回持久化的 run ID；它不包含主控文字、對話網址、工作內容或 worker 輸出。

`verifyCueLineRun(runId)` 是唯讀完整性檢查，會核對建立 marker、event replay 與 authority fence、選用 snapshot、runtime lease 和 job status 證據；只回傳穩定 finding，不回傳持久 run 內容。

`confirmManualControllerSubmission(runId, …)` 與 `confirmControllerTurnNotSent(runId, …)` 是兩種 reconcile 確認的程式介面。兩者都只追加事件、可重複執行（冪等），也都不驅動瀏覽器、不重送任何東西。

ChatGPT 顯示精確的 `Message delivery timed out. Please try again.` assistant 狀態時，屬於另一種恢復情境：user turn 已存在，所以 CueLine 保留同一個 round 與 request，永久記錄去敏感 DOM 證據，而且絕不自動重試。`run status --json` 會回報 `controller_delivery_failed` 與證據雜湊。只有 `run authorize-delivery-retry ... --evidence-hash SHA256` 能授權一次重試；下一次續跑會先重新核對相同身分與空 composer，在點擊前消耗授權，接著在同一個同步頁面任務內重新核對完整 DOM 防護與先前辨識的 scoped target，最後才可能只觸發原 assistant turn 的 `Retry`。它不會填寫 composer，也不會重複附件。若回覆已出現、開始產生或 target 已改變，CueLine 會永久記錄跳過 Retry，優先唯讀接回，完全不點擊。

在 Codex 的 runtime 裡，import `cueline api path` 印出的那個絕對路徑模組——那就是你安裝的那份套件建置出來的 API。

`startCueLineRun` 只建立持久 run 並回傳 `ready`；`runCueLine` 會建立並推進到持久 controller 觀測暫停、caller 交接或終態。續跑前先執行 `cueline run status <run-id> --json`。單一正常送出、非人工、具精確 URL、無 job／pending command／取消的 stale caller observer 可被 fencing 後唯讀恢復；其他 stale 狀態仍須正式接管。`caller_work_pending`、`caller_work_claimed`、`caller_work_running` 分別只允許 `claim_caller_work`、`start_caller_work`、`continue_caller_work`，主控的 `dispatch` 本身不代表本機工作已開始。CLI 的 `run status` 只輸出交接所需 metadata，不包含 task 內文、caller 身分、task hash、workdir 或 runtime owner ID；完成正式 claim 後，API 才會把精確 task 與 workdir 交給獲授權的 caller。

### 釘選的 ChatGPT 主控對話

當某場 run 的 ChatGPT Pro 主控對話以 `/c/<conversation-id>` URL 持久綁定後，CueLine 會自動確保該對話出現在網頁側邊欄的 Pinned 區。這個操作是冪等的：側邊欄選單已有 `Unpin chat` 項目即證明對話已釘選，新的 Pin 點擊也必須產生同樣的證明。釘選狀態以 run 為單位，平行的 run 會各自獨立釘選自己的對話。CueLine 不會自動解除已完成對話的釘選，也不會動到手動釘選的聊天。

### 對話脈絡耗盡時輪替

CueLine 不會猜 90K／400K 軟門檻，也不會把 API context window 當成 ChatGPT 網頁版證據。只有精確綁定的網頁對話已停止回答，而且操作端確認看見脈絡耗盡專屬提示時，才用 `rotateControllerConversation: { trigger: "operator_confirmed_context_exhausted", evidence: "..." }` 繼續同一個 run。CueLine 會要求恰好一個已持久提交、仍待回覆的 controller turn，先記錄輪替意圖，再開專用新對話、封鎖舊 turn，並在同一個 run 與 round 只提交一次新的觀察。新對話有自己的精確 URL 與 Pin；舊對話和其他並行 run 的 Pin 都保留。一般 timeout、用量／速率限制、政策拒絕、驗證失敗、服務／模型錯誤、selector 遺失或 `Something went wrong` 都不是輪替觸發條件。給 LLM 看的完整呼叫契約在 `skills/cueline/SKILL.md`。

## CLI

核心指令包括 `cueline run status`、`run doctor`、`run timeline`、`run verify`、`run export`、`run reconcile`、`run takeover` 與 `run cancel`。使用 `cueline runs sweep` 清理孤兒 run、`cueline protocol lint` 離線驗證主控信封，或用 `cueline mcp serve` 透過 stdio 提供有界工具。

CLI 不驅動瀏覽器。執行寫入狀態的命令前，先用 `cueline help` 核對完整參數。

| 分組 | 命令 | 效果 |
| --- | --- | --- |
| 檢視 | `doctor` · `routing` · `routing explain` · `jobs` · `runs` · `run status` · `run status-at` · `run diff` · `run doctor` · `run watch` · `run timeline` · `run graph` · `run verify` · `run handoff` · `protocol lint` · `api path` · `config path` | 唯讀 |
| 安裝 | `install` · `uninstall` | 只建立或移除套件擁有的 skill 連結（預設 Codex 與 Claude Code 各一條；`--codex-only` 或 `--claude-only` 只處理一條） |
| 恢復 | `run reconcile` · `run authorize-delivery-retry` · `run authorize-response-retry` · `run takeover` · `run reconcile-runtime` · `run cancel` / `run stop` · `job cancel` | 追加稽核證據或修改持久 run/job 狀態 |

```console
$ cueline doctor
CueLine 0.7.9
status	ok
node	22.14.0	ok
config	/usr/local/lib/node_modules/cueline/config/routing.default.json	valid
home	/Users/you/.cueline
caller_ready	yes
caller_lanes	1
process_available_lanes	1

$ cueline routing
default	codex-default	available

$ cueline run status run_... --json
{"status":"running","executor":"caller","phase":"caller_jobs_pending","runtime":{"ownership":"missing"},...}

$ cueline run doctor run_... --json
{"outcome":"action_required","phase":"caller_jobs_pending","nextAction":"execute_caller_jobs",...}

$ cueline run reconcile run_... --request-id msg_... --manual-send-confirmed --conversation-url https://chatgpt.com/c/...
run_...\tmsg_...\tconfirmed

$ cueline run cancel run_...
run_...	requested	affected_jobs=0
```

Node 版本太舊、或沒有任何已啟用的 caller 通道時，`cueline doctor` 會以非零狀態結束。`process_available_lanes` 可以是 0 而不影響 caller 模式；只有明確選用 process executor 前才需要用 `cueline routing` 檢查 process 可用性。`cueline api path` 印出的就是 skill 會 import 的模組，所以用打包安裝時完全不需要 clone 原始碼。`cueline help` 會列出每個命令的精確語法，包括 `--json` 與人工 reconcile 的必要確認參數。

0.2.0 新增的四個可觀測性命令全部嚴格唯讀：`run status-at` 依單一精確事件序號重建去敏感的 run 狀態——「那個當下 CueLine 知道什麼」；`run diff` 逐欄比較兩份去敏感的 run 摘要，絕不含原始 prompt 或輸出；`run graph` 把去敏感的 timeline 條目畫成有界的 Mermaid 控制流程圖；`routing explain` 則在任何行程啟動前解釋通道選擇、可用性與淘汰原因，不洩漏 runner 參數（見 [multi-model routing](docs/multi-model-routing.md)）。

實驗性的診斷命令各有專屬文件：

| 命令 | 用途 | 文件 |
| --- | --- | --- |
| `run doctor` | 把 run 快照轉成穩定 finding 代碼、有界證據與一個安全下一步，不寫入任何狀態 | [run-doctor](docs/experiments/run-doctor.md) |
| `run watch` | 以持久事件序號為游標，做有界、不佔 lease 的觀察 | [run-watch](docs/experiments/run-watch.md) |
| `protocol lint` | 離線驗證 Pro 封包，一次回報所有已知的契約修正 | [protocol-lint](docs/experiments/protocol-lint.md) |
| `run handoff` | 產出帶精確身分與絕對路徑的安全重啟包 | [run-handoff](docs/experiments/run-handoff.md) |
| `run timeline` | 去敏感、游標分頁的稽核視圖，不含原始事件內容 | [run-timeline](docs/experiments/run-timeline.md) |

只有 `run status` 明確顯示 stale owner 時才能用 `run takeover`。新鮮的 active heartbeat 會被拒絕；命令回傳 `next: continue` 或 `next: reconcile_runtime`，請照該值行動，不要自行猜測。

## 設定

Claude Code 宿主車道可用 `CUELINE_COMPOSER_READY_TIMEOUT_MS` 與 `CUELINE_BROWSER_OPERATION_TIMEOUT_MS` 覆寫 120000 與 180000 毫秒的預設值。兩者都必須是 1000–3600000 的整數；非法值會擲出具名錯誤，不會靜默採用預設值。

`CUELINE_CONFIG` 用來指定路由設定檔；`CUELINE_HOME` 用來搬動本機狀態（預設 `~/.cueline`）。

Caller 模式不會啟動路由行程。只有同時選擇 `executor: "process"` 與 `allowProcessExecution: true` 時，內建的 `default` 通道才會以 `codex-default` 執行隔離的 `codex exec --ignore-user-config`；`advise` 用 `read-only`、`work` 用 `workspace-write`。要註冊不同的 process worker，複製 [`config/routing.default.json`](config/routing.default.json)、加入你的候選項，再把 `CUELINE_CONFIG` 指過去。

要註冊多個對應不同模型的候選項，以及 advise 專用 wrapper 的範例，見 [multi-model routing](docs/multi-model-routing.md)。

狀態放在 `CUELINE_HOME` 底下：

```text
runs/<run-id>/events.jsonl + events.jsonl.segments/   只追加、具權威性
runs/<run-id>/runtime.json.fence + runtime.json.epochs/   有世代隔離的活 owner heartbeat 證據
runs/<run-id>/runtime.json.retired-owners/   不可變的舊 owner 事件截止點
runs/<run-id>/runtime.json.takeover-intents/   不可變的精確 takeover 嘗試紀錄
runs/<run-id>/cancel.json    存在時代表持久取消要求
runs/<run-id>/snapshot.json   重播的最佳化產物，可丟棄
jobs/<job-id>.json            每個工作的執行證據
```

事件日誌才是紀錄本身：主控端的這一輪在送出之前就先寫下、工作在行程啟動之前就先註冊，所以「意圖」與「副作用」之間若被中斷，會留下痕跡。壞掉的快照會被忽略、從第 1 號事件重建，而不是硬信它。

續跑只會接回完全相同的對話網址。ChatGPT 把長文字自動轉成附件時，CueLine 會辨識 `attachment_ready`，且最多只點一次；模糊點擊一律記為 `possibly_sent`，絕不補點或重送。只有實際可見、啟用且可操作的 Stop 按鈕才表示 Pro 仍在回答；隱藏殘留按鈕不會擋住完成回覆。若操作者手動送出附件，用 `cueline run reconcile RUN_ID --request-id REQUEST_ID --manual-send-confirmed` 寫入正式確認；之後仍須通過完全相同的 conversation、Pro 證據與 protocol/run/round/request identity 才能唯讀接回。

相反方向的確認則處理「點擊確定沒送達」的情境：操作者親自檢視那個精確對話、確認訊息不存在後，用 `cueline run reconcile ... --not-sent-confirmed --conversation-url URL` 以只追加的方式放棄舊的 request 身分，並授權恰好一次同 prompt 重試（使用新的確定性 request ID）。兩個旗標互斥；若被放棄的訊息或其回應事後仍然出現，CueLine 會凍結該 run 交人工裁決，絕不接受或重送。

Pro 回答時絕不要打斷它，也不要用 `Answer now`、`Respond now`、`Stop` 或任何等效的加速控制。Pro 沒有本機工具，也不預設知道 repository 佈局或本機路徑。Caller 證據必須包含精確的代碼／錯誤識別字、相關程式碼摘錄與絕對本機路徑，並明確詢問 Pro 是否還需要更多本機證據。

送給主控的工作證據優先採用成功且非空的 stdout，全體共用 12,000 字元上限；完整 stdout/stderr 仍保留在本機 job status。若 Pro 接受 `inspect(job_ids)`，下一輪會先替指定 job 保留證據預算，再處理無關工作。

## 驗證

```bash
npm ci
npm run typecheck
npm test
npm run smoke:fake
bash test/shell/install.test.sh
npm pack --dry-run
```

`npm run smoke:fake` 會用假的瀏覽器與假的 runner，離線跑完整個主控迴圈。它證明的是迴圈，不是線上頁面——只有真正透過內建瀏覽器完成一輪，才能證明後者。

## 0.7.9 的已知限制

只支援文字控制命令。一次執行只對應一個對話。選成 `Pro` 是 CueLine 唯一會做的模型切換，而且只在舊的模型選單上做；它從不拖動推理強度滑桿。新的推理強度介面目前只支援繁體中文（zh-TW），這是唯一取得頁面證據的語系；該介面的其他語系會以 `MODEL_SELECTOR_MISSING` 拒絕，不會送出。支援 ChatGPT 自動把長文字轉成附件，但不支援主動上傳檔案、圖片、Deep Research、Projects 或 Apps。Caller `work` 必須經過明確 claim/start；長工作需要 executor heartbeat 與 executor 回報的已完成進度 checkpoint，CueLine 不會把 LLM 文字當成進度。process 執行則要雙重明確授權。任何模糊送出或已啟動工作都不會被自動重試。macOS 是主要桌面目標、Linux 是 CI 目標；Windows 未驗證。adapter 依賴目前的 ChatGPT 網頁 UI，UI 改版會被明確浮現，絕不變成捏造的答案。

完整矩陣見 [compatibility](docs/compatibility.md)。

## 文件

| 文件 | 內容 |
| --- | --- |
| [architecture](docs/architecture.md) | 各元件如何組合、信任邊界在哪裡 |
| [controller protocol](docs/controller-protocol.md) | `<CueLineControl>` 封包、五個動作與修正規則 |
| [runner contract](docs/runner-contract.md) | 已註冊的 process worker 必須做與不得做的事 |
| [state and recovery](docs/state-and-recovery.md) | 持久狀態佈局、ownership 與每一條恢復路徑 |
| [multi-model routing](docs/multi-model-routing.md) | 如何註冊額外的 process worker，以及主控端實際看得到什麼 |
| [compatibility](docs/compatibility.md) | 支援的平台、runtime 與 UI 假設 |
| [provenance](docs/provenance.md) | 設計從哪裡來、它不是什麼 |

（以上皆為英文）

## 開發

TypeScript、ESM，只用 Node 內建模組。`npm run build` 會編譯到 `dist/`；測試以 `node --test` 跑編譯後的產物。CI 涵蓋 Ubuntu 與 macOS 上的 Node 22、24、26。

CueLine 是獨立專案，與 OpenAI 或任何其他公司皆無隸屬關係，亦未獲其背書或贊助。見 [provenance](docs/provenance.md) 與 [third-party notices](THIRD_PARTY_NOTICES.md)。

## 授權

MIT。見 [LICENSE](LICENSE)。
