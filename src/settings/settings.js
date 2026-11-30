/**
 * settings.js
 * タグ別保存先の管理画面ロジック
 *
 * 機能:
 *   - タグごとの保存先リストを表示（折りたたみ）
 *   - ラベルのインライン編集
 *   - 保存先の削除
 *   - ドラッグ＆ドロップによる並び替え（タグ内）
 *   - タグごとの一括削除
 *
 * セキュリティノート:
 *   このファイルで innerHTML に動的な値を代入している箇所はすべて、
 *   escHtml() によって HTML 特殊文字をエスケープ済みの文字列のみを使用しています。
 *   静的解析ツールは動的な値の安全性を検証できないため警告が表示されますが、
 *   XSS のリスクはありません。
 */

// ----------------------------------------------------------------
// ヘルパー
// ----------------------------------------------------------------
/** 旧フォーマット(author:string)と新フォーマット(authors:string[])の両方に対応 */
function getEntryAuthors(entry) {
  if (Array.isArray(entry.authors)) return entry.authors.filter(Boolean);
  if (entry.author) return [entry.author];
  return [];
}

// ----------------------------------------------------------------
// v1.45.2 GROUP-35-perf-A Phase C-1: saveHistory IDB shadow ミラーリング helper
// background.js / modal.js と同等の inline 定義（同一 IDB を共有書込）。
// 詳細は background.js の同名関数のコメント参照。
// ----------------------------------------------------------------
const _PHASE_C1_IDB_NAME    = "ImageSaverThumbDB";
const _PHASE_C1_IDB_VERSION = 3;
const _PHASE_C1_HISTORY_STORE = "saveHistory";
// GROUP-133 A（2026-06-14）：サムネを background IPC でなく同一 origin の IDB から in-process 直読みするため、
// settings 側 onupgradeneeded を background.js（openThumbDB）と同一スキーマに揃える。
// 理由：fresh-install で settings が background より先に DB を初回 open すると、従来は saveHistory のみ
// create され thumbnails / externalImportThumbs が欠落 → 直読みで NotFoundError＝サムネ全滅の異常系を防ぐ。
// version は 3 据置（background.js:1919 と一致、衝突なし）。
const _PHASE_C1_THUMB_STORE = "thumbnails";
const _PHASE_C1_EXT_STORE   = "externalImportThumbs";

async function _phaseC1OpenDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(_PHASE_C1_IDB_NAME, _PHASE_C1_IDB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(_PHASE_C1_HISTORY_STORE)) {
        const s = db.createObjectStore(_PHASE_C1_HISTORY_STORE, { keyPath: "id" });
        s.createIndex("savedAt", "savedAt", { unique: false });
      }
      // GROUP-133 A：background.js:1927-1939 と同一の thumbnails / externalImportThumbs を create。
      if (!db.objectStoreNames.contains(_PHASE_C1_THUMB_STORE)) {
        db.createObjectStore(_PHASE_C1_THUMB_STORE, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(_PHASE_C1_EXT_STORE)) {
        const ext = db.createObjectStore(_PHASE_C1_EXT_STORE, { keyPath: "filePath" });
        ext.createIndex("rootPath", "rootPath", { unique: false });
      }
    };
    req.onsuccess = (e) => resolve(e.target.result);
    req.onerror   = (e) => reject(e.target.error);
  });
}

// GROUP-133 A（2026-06-14）：サムネ Blob を IDB から直読み。注意：Firefox の IDB backend は Main プロセスにあり、
// store.get も Main への structured-clone IPC（in-process ではない）。本変更は GET_THUMB_BINARY 経由
// （settings⇄background ＋ background⇄Main＝大 payload 2 leg）を settings⇄Main の 1 leg に削減するもので、IPC 除去ではない
// （誤認訂正 2026-06-14・監査 we84mnyie。真の残存重さ＝saveHistory getAll は本変更の対象外）。
//  - tx 内は get のみ。Blob→ArrayBuffer 変換は呼び出し側で tx 外実行（tx 寿命ルール）。
//  - readonly 固定（書込/削除を構造的に拒否＝データ保護）。
//  - store 不在 / open 失敗（fresh-install 異常系の保険）時のみ従来 GET_THUMB_BINARY へ fallback。
//    record 不在（該当 thumbId なし）は fallback せず { ok:false }＝従来 handler の { ok:false } と等価。
//  - 接続は既存 _phaseC1OpenDB パターン踏襲（新規接続キャッシュは導入しない＝versionchange 管理増を回避）。
async function _getThumbBlob(thumbId) {
  if (!thumbId) return { ok: false };
  try {
    const db = await _phaseC1OpenDB();
    const rec = await new Promise((resolve, reject) => {
      const tx  = db.transaction(_PHASE_C1_THUMB_STORE, "readonly");
      const req = tx.objectStore(_PHASE_C1_THUMB_STORE).get(thumbId);
      req.onsuccess = (e) => resolve(e.target.result || null);
      req.onerror   = (e) => reject(e.target.error);
    });
    if (rec && rec.blob) return { ok: true, blob: rec.blob };
    return { ok: false };
  } catch (err) {
    // store 不在（NotFoundError）/ open 失敗 → 従来 IPC へ fallback（B1 保険）
    try {
      const r = await browser.runtime.sendMessage({ type: "GET_THUMB_BINARY", thumbId });
      if (r?.ok && r.buffer) return { ok: true, blob: new Blob([r.buffer], { type: r.mime || "image/jpeg" }) };
    } catch (_) {}
    return { ok: false };
  }
}

async function _mirrorSaveHistoryToIDB(history, options = {}) {
  if (!Array.isArray(history)) return;
  const db = await _phaseC1OpenDB();
  await new Promise((resolve, reject) => {
    const tx    = db.transaction(_PHASE_C1_HISTORY_STORE, "readwrite");
    const store = tx.objectStore(_PHASE_C1_HISTORY_STORE);
    // v1.46.37 GROUP-107 候補2 sanity guard：在庫が存在するのに空配列を書こうとした場合、
    // allowEmpty 明示が無ければ tx を abort して中断（保存履歴全消失の再発防止、07 §10 と同型）。
    // count → clear → put を同一 tx 内で同期発行（IDB tx 寿命ルール遵守、await 不挿入）。
    const countReq = store.count();
    countReq.onsuccess = (e) => {
      const currentCount = e.target.result || 0;
      if (history.length === 0 && currentCount > 0 && !options.allowEmpty) {
        try { tx.abort(); } catch (_) {}
        reject(new Error(`[mirror sanity guard] 在庫 ${currentCount} 件に対し空配列の書込を検出、allowEmpty 未指定のため中断`));
        return;
      }
      store.clear();
      for (const entry of history) {
        if (entry && entry.id) store.put(entry);
      }
    };
    countReq.onerror = (e) => reject(e.target.error);
    tx.oncomplete = () => resolve();
    tx.onerror    = (e) => reject(e.target.error);
    tx.onabort    = () => { /* reject は guard 側で実行済 */ };
  });
}

// 全置換書込（移送 / インポート 等、全件を入れ替える経路専用）。候補2 sanity guard 付き。
// 単一/少数 entry の更新・削除は _patchSaveHistory（差分更新）を使うこと（全件 read/clear+put を避ける）。
async function _setStorageWithHistoryMirror(setObj, options = {}) {
  if (!setObj || typeof setObj !== "object") return;
  // v1.45.5 Phase C-2: migration 状態に応じて write 経路を分岐
  // v1.46.37 GROUP-107：options.allowEmpty を mirror へ伝播（正当な空配列＝全件削除のみ true）
  const status = await browser.storage.local.get("saveHistoryMigrationStatus");
  const migrated = status.saveHistoryMigrationStatus === "migrated";
  if (migrated) {
    const { saveHistory, ...rest } = setObj;
    if (rest && Object.keys(rest).length > 0) {
      await browser.storage.local.set(rest);
    }
    if (Array.isArray(saveHistory)) {
      try { await _mirrorSaveHistoryToIDB(saveHistory, { allowEmpty: options.allowEmpty }); }
      catch (err) { console.error("[Phase C-2] saveHistory IDB write 失敗（mirror guard 含む、IDB は無変更）", err); }
    }
  } else {
    await browser.storage.local.set(setObj);
    if (Array.isArray(setObj.saveHistory)) {
      try { await _mirrorSaveHistoryToIDB(setObj.saveHistory, { allowEmpty: options.allowEmpty }); }
      catch (err) { console.error("[Phase C-1] saveHistory IDB mirror 失敗（mirror guard 含む、IDB は無変更）", err); }
    }
  }
  // v1.46.40 GROUP-118：全置換後は全件変化扱いで full 信号（受信側 smart reuse で追従）
  if (Array.isArray(setObj.saveHistory)) _emitSaveHistoryChange({});
}

// v1.46.40 GROUP-118：差分更新 helper。単一/少数 entry の更新・削除を、
// 全件 read（getAll）も clear+put 全件もせず、該当 record だけ put/delete する。
// clear しないため空上書きの危険がなく、二段防御（37 guard）を維持したまま全操作を軽量化できる。
// migration aware（migrated は IDB の該当 record、未移送は storage.local の patch）。
//   patch.put    : 追加/更新する entry オブジェクト配列
//   patch.delete : 削除する id 配列
async function _patchSaveHistory(patch = {}) {
  const putEntries = Array.isArray(patch.put) ? patch.put.filter(e => e && e.id) : [];
  const removeIds  = Array.isArray(patch.delete) ? patch.delete.filter(Boolean) : [];
  if (putEntries.length === 0 && removeIds.length === 0) return;
  // GROUP-142 音声残留対策：entry の「データ削除」を知る唯一の choke point で音声を葬る。
  // 単体削除・一括削除・期間削除・インポート取り消しの全ローカル削除がここを通る。
  // （DOM 破棄点＝_destroyGifSessionsInTree に置かないこと：フィルタ・ページ送りでも発火し、
  //   表示外の継続再生仕様と衝突する。データ削除点に置くのが正解）
  for (const id of removeIds) _releaseHistAudio(id);
  const status = await browser.storage.local.get("saveHistoryMigrationStatus");
  const migrated = status.saveHistoryMigrationStatus === "migrated";
  if (migrated) {
    const db = await _phaseC1OpenDB();
    await new Promise((resolve, reject) => {
      const tx    = db.transaction(_PHASE_C1_HISTORY_STORE, "readwrite");
      const store = tx.objectStore(_PHASE_C1_HISTORY_STORE);
      for (const e of putEntries) store.put(e);
      for (const id of removeIds) store.delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror    = (ev) => reject(ev.target.error);
    });
  } else {
    // 未移送（legacy 経路、稀）：storage.local の saveHistory に patch を適用
    const stored = await browser.storage.local.get("saveHistory");
    const arr = Array.isArray(stored.saveHistory) ? stored.saveHistory : [];
    const byId = new Map(arr.filter(e => e && e.id).map(e => [e.id, e]));
    for (const e of putEntries) byId.set(e.id, e);
    for (const id of removeIds) byId.delete(id);
    await browser.storage.local.set({ saveHistory: Array.from(byId.values()) });
  }
  _emitSaveHistoryChange({ changedIds: putEntries.map(e => e.id), removedIds: removeIds });
}

// v1.46.40 GROUP-118（旧 _emitSaveHistoryDiff を置換）：
// 全件 stringify による差分計算（履歴件数 N に比例した churn、Profiler 実測 3.2GB）を廃止。
// 呼出側が変更内容を渡し、その id だけ通知。型(ADDED/UPDATED/DELETED)は将来の増分描画用に温存。
//   options.changedIds : 内容更新/追加された id（UPDATED）
//   options.removedIds : 削除された id（DELETED）
//   いずれも未指定 → full=true 信号（受信側で smart reuse による追従、stale 防止）
const _phaseC3SenderId = (typeof crypto !== "undefined" && crypto.randomUUID) ? crypto.randomUUID() : `settings-${Date.now()}-${Math.random()}`;
function _emitSaveHistoryChange(options = {}) {
  try {
    const _send = (type, id, extra) => {
      try { browser.runtime.sendMessage(Object.assign({ type, id, senderId: _phaseC3SenderId }, extra || {})).catch(() => {}); } catch (_) {}
    };
    const changed = options.changedIds ? Array.from(options.changedIds).filter(Boolean) : [];
    const removed = options.removedIds ? Array.from(options.removedIds).filter(Boolean) : [];
    if (changed.length === 0 && removed.length === 0) {
      _send("HISTORY_ENTRY_UPDATED", null, { full: true });
      return;
    }
    for (const id of changed) _send("HISTORY_ENTRY_UPDATED", id);
    for (const id of removed) _send("HISTORY_ENTRY_DELETED", id);
  } catch (err) {
    console.warn("[Phase C-3] _emitSaveHistoryChange 失敗", err);
  }
}

// v1.46.14 Phase C-3：受信側 listener。HISTORY_ENTRY_ADDED/UPDATED/DELETED を受けて
// 保存履歴 DOM を debounced refresh（_historyData 再 read + renderHistoryGrid 全件再描画、
// 真の entry レベル DOM 部分更新は Phase C-3-opt で対応予定）。
// _historyData / renderHistoryGrid は本ファイル後段で定義されており、listener 発火時には参照可能。
let _phaseC3HistoryRefreshTimer = null;
let _phaseC3PendingUpsertIds = new Set();
let _phaseC3PendingRemoveIds = new Set();
let _phaseC3FullRefreshNeeded = false;
// v1.46.41 GROUP-118：cross-context refresh の差分化。旧実装は変更通知のたびに
// _readSaveHistory()（IDB 全件 getAll）+ renderHistoryGrid 全件再描画していた。
// 移送済では変更/追加 id のみ単一 entry を取得して _historyData を in-place patch
// （savedAt 降順ソートで全件 read と同一順序を保証）、削除 id は配列から除去する。
// full 信号（import/移送 bulk）と未移送は従来どおり全件 read にフォールバックする。
function _phaseC3ScheduleHistoryRefresh(targetId, kind) {
  if (kind === "full") {
    _phaseC3FullRefreshNeeded = true;
  } else if (kind === "delete") {
    if (targetId) _phaseC3PendingRemoveIds.add(targetId);
  } else {
    if (targetId) _phaseC3PendingUpsertIds.add(targetId);
  }
  if (_phaseC3HistoryRefreshTimer) return;
  _phaseC3HistoryRefreshTimer = setTimeout(async () => {
    _phaseC3HistoryRefreshTimer = null;
    const upsertIds = Array.from(_phaseC3PendingUpsertIds);
    const removeIds = Array.from(_phaseC3PendingRemoveIds);
    const fullNeeded = _phaseC3FullRefreshNeeded;
    _phaseC3PendingUpsertIds.clear();
    _phaseC3PendingRemoveIds.clear();
    _phaseC3FullRefreshNeeded = false;
    try {
      const status   = await browser.storage.local.get("saveHistoryMigrationStatus");
      const migrated = status.saveHistoryMigrationStatus === "migrated";
      // full 信号 or 未移送：全件 read（従来挙動）
      if (fullNeeded || !migrated) {
        const fresh = await _readSaveHistory();
        if (Array.isArray(fresh) && typeof _phaseC3SetHistoryData === "function") {
          _phaseC3SetHistoryData(fresh);
        }
        return;
      }
      // 移送済の差分 refresh：変更/追加 id は単一 entry 取得、削除 id は配列から除去
      const upsertEntries = [];
      for (const id of upsertIds) {
        const entry = await _getHistoryEntryById(id);
        if (entry) upsertEntries.push(entry);
      }
      _phaseC3PatchHistoryData(upsertEntries, removeIds);
    } catch (err) {
      console.warn("[Phase C-3] settings history refresh failed", err);
    }
  }, 200);
}
browser.runtime.onMessage.addListener((msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.senderId === _phaseC3SenderId) return; // 自 context emit は skip
  if (msg.type === "HISTORY_ENTRY_DELETED") {
    _phaseC3ScheduleHistoryRefresh(msg.id, "delete");
  } else if (msg.type === "HISTORY_ENTRY_UPDATED" || msg.type === "HISTORY_ENTRY_ADDED") {
    if (msg.full || !msg.id) _phaseC3ScheduleHistoryRefresh(null, "full");
    else _phaseC3ScheduleHistoryRefresh(msg.id, "upsert");
  }
});

// v1.45.5 Phase C-2: saveHistory 読込 helper（migration aware）
async function _readSaveHistory() {
  const status = await browser.storage.local.get("saveHistoryMigrationStatus");
  if (status.saveHistoryMigrationStatus === "migrated") {
    try {
      const db = await _phaseC1OpenDB();
      const entries = await new Promise((resolve, reject) => {
        const tx    = db.transaction(_PHASE_C1_HISTORY_STORE, "readonly");
        const store = tx.objectStore(_PHASE_C1_HISTORY_STORE);
        const req   = store.getAll();
        req.onsuccess = (e) => resolve(e.target.result || []);
        req.onerror   = (e) => reject(e.target.error);
      });
      entries.sort((a, b) => {
        const ta = a && a.savedAt ? new Date(a.savedAt).getTime() : 0;
        const tb = b && b.savedAt ? new Date(b.savedAt).getTime() : 0;
        return tb - ta;
      });
      return entries;
    } catch (err) {
      console.warn("[Phase C-2] saveHistory IDB read 失敗、storage.local 代替読込を試行", err);
      const stored = await browser.storage.local.get("saveHistory");
      if (Array.isArray(stored.saveHistory)) return stored.saveHistory;
      // v1.46.37 GROUP-107 候補1：migrated 状態で IDB read 失敗かつ storage.local 代替も不在。
      // ここで [] を返すと read-modify-write 経路が空配列を書戻し全消失するため、throw して中断する。
      throw new Error("[_readSaveHistory] IDB read 失敗かつ storage.local 代替不在。空配列 write-back による全消失を防ぐため中断");
    }
  }
  const stored = await browser.storage.local.get("saveHistory");
  return stored.saveHistory || [];
}

// v1.46.41 GROUP-118：単一 entry を migration aware に取得（cross-context 差分 refresh 用、
// 全件 getAll を避ける）。migrated は IDB の該当 record、未移送は storage.local から find。
async function _getHistoryEntryById(id) {
  if (!id) return null;
  const status = await browser.storage.local.get("saveHistoryMigrationStatus");
  if (status.saveHistoryMigrationStatus === "migrated") {
    const db = await _phaseC1OpenDB();
    return await new Promise((resolve, reject) => {
      const tx  = db.transaction(_PHASE_C1_HISTORY_STORE, "readonly");
      const req = tx.objectStore(_PHASE_C1_HISTORY_STORE).get(id);
      req.onsuccess = (e) => resolve(e.target.result || null);
      req.onerror   = (e) => reject(e.target.error);
    });
  }
  const stored = await browser.storage.local.get("saveHistory");
  return (Array.isArray(stored.saveHistory) ? stored.saveHistory : []).find(e => e && e.id === id) || null;
}

// v1.46.45 GROUP-116-B: 移送 UI（ボタン・状態表示・手動移送ロジック _runSaveHistoryMigration /
// _updateMigrationStatusUI）を撤去。移送は完了済みで、新規（空）環境は background 起動時の
// _autoMigrateEmptySaveHistory が移送済み状態へ自動設定する。migration-aware の読み書き分岐と
// _legacySaveHistory_v1（保全データ）はそのまま維持。

// ----------------------------------------------------------------
// 状態
// ----------------------------------------------------------------
// { "タグ名": [ { id, path, label }, ... ], ... }
let tagDestinations = {};
// [ { id, path, label }, ... ]
let bookmarks = [];
// 保存先関連付けなしを含む全タグ一覧
let globalTags = [];

// 作者
let globalAuthors      = [];
let authorDestinations = {};
// 保存履歴の作者フィルター
let _histAuthorFilter  = "";
// 保存履歴の取り込み元フィルター ("" | "external_import" | "normal")
let _histSourceFilter  = "";
// 保存履歴の GIF フィルター（v1.22.2）
// v1.32.2 GROUP-28 mvdl：GIF のみチェックボックスをプルダウン化、音声付きフィルタ追加
// "all" | "gif" | "audio"
let _histFormatFilter  = "all";
// v1.37.0 GROUP-36-fav-filter：お気に入りのみ表示トグル（独立フィルタ、他フィルタと AND 結合）
let _histFavFilter     = false;

// 開いているタグ行のセット（折りたたみ状態の管理）
const openTags = new Set();

// ---- 外部取り込み状態 ----
let _extScanResult    = null;   // SCAN_EXTERNAL_IMAGES のレスポンス
let _extFolderTagMap  = {};     // { relFolder: { mainTags: string[], subTags: string[], authTags: string[] } }
let _extManualTags    = [];     // 手動追加メインタグ
let _extManualSubTags = [];     // 手動追加サブタグ
let _extManualAuthors = [];     // 手動追加権利者
let _extTempExcludes  = [];     // 実行時のみ除外ワード
let _extImporting        = false;  // インポート中フラグ（beforeunload用）
let _extImportCancelled  = false;  // 中断フラグ
let _lastImportIds       = null;   // 直前インポートのエントリID配列（取り消し用）
let _extDragData         = null;   // チップD&D中の移動元情報 { folder, type, idx, tag }

// ---- v1.20.0: 1枚ずつ形式の状態 ----
let _extMode           = "batch";   // "batch" | "per_item"
let _extFromFilename   = false;     // extImportFromFilename（GROUP-114：ファイル名から情報取得モード）
let _extFolderList     = [];        // extImportFolderList
let _extSessions       = [];        // extImportSessions
let _extCompletedRoots = [];        // extImportCompletedRoots
let _extActiveSession  = null;      // 現在プレビュー中のセッション
let _extSubfolderCands = [];        // サブフォルダ選択候補
let _extFpStack        = [];        // フォルダピッカーの breadcrumb stack
let _extFpCurrent      = null;      // フォルダピッカーの現在パス
let _extFpSelectedPath = null;      // フォルダピッカーで選択中のパス

// ---- v1.22.0: 取り込み予定リスト共通化（一括取り込み・1枚ずつ取り込みのフィード）----
// 選択キー: single なら item.id、subfolders なら `${item.id}\0${sub.path}`
let _extFlSelectedKeys = new Set();
// ---- v1.27.0 GROUP-19 Phase A: タブ化状態 ----
// "single" or "root:<normalizedPath>" の形式で保持。起動時に storage.local.extImportFlActiveTab から復元
let _extFlActiveTab = "single";
// ---- v1.28.0 GROUP-19 Phase B/C: ソート状態・タブ順序・テーブル高さ ----
// { [tabId]: "insertion"|"path"|"status"|"count"|"progress"|"thumbsize" }
let _extFlSortModes = {};
// ルート別タブの表示順（normalized rootPath の配列）。単体タブは常に左端固定で管理外
let _extFlTabOrder = [];
// テーブル領域の高さ（px、リサイズ後の値を永続化）
let _extFlTableHeight = null;
// ---- v1.42.0 GROUP-20-tlsbl1: ステータス絞り込み（タブ別、複数選択 OR）----
// { [tabId]: { notstarted: bool, inprogress: bool, done: bool, empty: bool } }
// タブ未登録時のデフォルトは _extFlDefaultStatusFilter で「完了」OFF・他 ON
let _extFlStatusFilters = {};

// ---- v1.43.0 GROUP-19 Phase D: 完了ルートフォルダ履歴のタブ化（取込予定とは独立エリア）----
// 既存折りたたみ UI を廃止し、取込予定と同じタブ式（単体タブ＋ルート別タブ）に置換。
// 取込予定の `_extFl*` 変数群と並行運用するため、prefix `_extCompletedFl*` で分離する。
let _extCompletedFlActiveTab  = "single";   // extImportCompletedFlActiveTab
let _extCompletedFlSortModes  = {};         // extImportCompletedFlSortModes、{ [tabId]: mode }
let _extCompletedFlTabOrder   = [];         // extImportCompletedFlTabOrder、ルート別タブの並び順
let _extCompletedFlTableHeight = null;      // extImportCompletedFlTableHeight、テーブル領域高さ
// サブフォルダピッカー用: ドラッグ操作の状態
let _extPickerDrag     = null;
// { mode: "unify"|"invert", target: bool, lastIdx: number, processed: Set<number>, anchorIdx: number }
let _extPickerLastClickedIdx = -1;  // Shift+クリック範囲選択の起点

// ----------------------------------------------------------------
// 初期化
// ----------------------------------------------------------------
document.addEventListener("DOMContentLoaded", async () => {
  // v1.32.1 GROUP-29：settings 画面起動時に saveHistory の savedAt 降順ソートを保証（legacy のみ）。
  // 過去の import（v1.32.0 以前）や legacy の差分更新で順序が乱れたデータを自動修復する。
  // 既に降順なら何もしない（冪等）、何度実行しても安全。
  try {
    // v1.45.5 Phase C-2: migration aware read
    // GROUP-133-F（2026-06-14）：migrated は _readSaveHistory が読込時に savedAt 降順 sort 済（本ファイル :246-250）で
    //   本 scan は冗長な no-op。migrated は saveHistory=null で下の if を素通りさせ、毎起動の余分な IDB getAll＋
    //   O(N) 走査を skip して起動コストを削減（特に大規模履歴）。legacy（未移送）のみ起動時に修復する
    //   （legacy の storage.local 配列は _patchSaveHistory が新規 id を末尾追加し順序非保証のため）。
    const _mig = await browser.storage.local.get("saveHistoryMigrationStatus");
    const saveHistory = (_mig.saveHistoryMigrationStatus !== "migrated") ? await _readSaveHistory() : null;
    if (Array.isArray(saveHistory) && saveHistory.length >= 2) {
      let outOfOrder = false;
      for (let i = 0; i < saveHistory.length - 1; i++) {
        const ta = saveHistory[i]?.savedAt     ? new Date(saveHistory[i].savedAt).getTime()     : 0;
        const tb = saveHistory[i + 1]?.savedAt ? new Date(saveHistory[i + 1].savedAt).getTime() : 0;
        if (ta < tb) { outOfOrder = true; break; }
      }
      if (outOfOrder) {
        saveHistory.sort((a, b) => {  // v1.45.2 Phase C-1: ソート後の保存は下記 _setStorageWithHistoryMirror 経由
          const ta = a?.savedAt ? new Date(a.savedAt).getTime() : 0;
          const tb = b?.savedAt ? new Date(b.savedAt).getTime() : 0;
          return tb - ta;
        });
        await _setStorageWithHistoryMirror({ saveHistory });
        console.log(`[GROUP-29] saveHistory を savedAt 降順で再ソート（${saveHistory.length} 件）`);
      }
    }
  } catch (err) {
    console.warn("[GROUP-29] saveHistory 再ソート失敗", err);
  }

  // ---- タブスクロールインジケーター ----
  const _tabBar      = document.querySelector(".tab-bar");
  const _indLeft     = document.querySelector(".tab-scroll-left");
  const _indRight    = document.querySelector(".tab-scroll-right");
  function _updateTabIndicators() {
    if (!_tabBar || !_indLeft || !_indRight) return;
    const hasLeft  = _tabBar.scrollLeft > 1;
    const hasRight = _tabBar.scrollLeft < _tabBar.scrollWidth - _tabBar.clientWidth - 1;
    _indLeft.classList.toggle("visible",  hasLeft);
    _indRight.classList.toggle("visible", hasRight);
  }
  if (_tabBar) _tabBar.addEventListener("scroll", _updateTabIndicators);
  // 初期状態チェック（レイアウト確定後）
  requestAnimationFrame(_updateTabIndicators);

  // ---- タブ切り替え ----
  document.querySelectorAll(".tab-btn").forEach(btn => {
    btn.addEventListener("click", async () => {
      document.querySelectorAll(".tab-btn").forEach(b => b.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach(p => p.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById("tab-" + btn.dataset.tab).classList.add("active");
      // 選択タブがタブバーからはみ出している場合にスクロールして全体を表示
      btn.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
      // v1.25.0 GROUP-12-width: 外部取り込みタブ時のみ body に wide-tab クラスを付与し、
      // レスポンシブ max-width（720 / 960 / 1200 / 1480px）を有効化
      document.body.classList.toggle("wide-tab", btn.dataset.tab === "external-import");
      // 保存履歴タブに切り替えたら描画
      if (btn.dataset.tab === "history") renderHistoryTab();
      if (btn.dataset.tab === "authors") renderAuthorsTab();
      // GROUP-158-fix：外部取込タブの初期化（最古保存日ヒント含む）は初回クリックまで遅延する
      if (btn.dataset.tab === "external-import") {
        try { await _ensureExternalImportTabInitialized(); } catch (e) { console.error("[GROUP-158-fix] 外部取込タブ初期化失敗", e); }
      }
      // GROUP-143 α #1：タグ・保存先タブに切り替えたら最新読み直し（モーダル等の他コンテキスト追加分を反映）
      if (btn.dataset.tab === "tags") {
        try { await loadData(); renderAll(); } catch {}
      }
    });
  });
  // v1.25.0 GROUP-12-width: 初期表示時に現在アクティブタブが external-import なら wide-tab を適用
  {
    const activeInitial = document.querySelector(".tab-btn.active");
    if (activeInitial) {
      document.body.classList.toggle("wide-tab", activeInitial.dataset.tab === "external-import");
    }
  }

  // GROUP-33-T1 (v1.46.51)：変換ウィンドウの「動画設定タブを開く」から指定された初期タブを選択
  try {
    const { _settingsInitialTab } = await browser.storage.local.get("_settingsInitialTab");
    if (_settingsInitialTab) {
      await browser.storage.local.remove("_settingsInitialTab");
      const tb = document.querySelector('.tab-btn[data-tab="' + _settingsInitialTab + '"]');
      if (tb) tb.click();
    }
  } catch (_) {}

  await loadData();
  renderAll();
  setupBackup();
  setupRootPath();
  setupInstantSave();
  setupMinimizeAfterSave();
  setupFilenameSettings();
  setupDiffExport();
  setupExportThumbsOption();
  // GROUP-158-fix：外部取込タブの初期化は無条件実行を撤去、初回クリック時に遅延実行する
  // （_ensureExternalImportTabInitialized 経由、タブ切替ハンドラおよび _settingsInitialTab の tb.click() から呼ばれる）
  setupBookmarks();
  setupLogs();
  setupHistoryTab();
  setupHistoryDisplayMode();
  setupVideoTab(); // GROUP-33-T1 (v1.46.51)：動画タブ（録画上限・自動遷移）
  setupAuthorsTab();
  setupDisplayCounts();

  // 削除処理有効化チェックボックス（開いた直後は必ずOFF）
  const chkDeleteMode = document.getElementById("chk-delete-mode");
  chkDeleteMode.checked = false; // 起動時は常にOFF
  chkDeleteMode.addEventListener("change", () => {
    document.body.classList.toggle("delete-mode", chkDeleteMode.checked);
  });

  // バージョン表示
  try {
    const manifest = browser.runtime.getManifest();
    const verEl = document.getElementById("app-version");
    if (verEl) verEl.textContent = `v${manifest.version}`;
  } catch {}

  // v1.46.45 GROUP-116-B: 移送ボタンの配線を撤去（UI 自体を settings.html から削除済み）

  // ---- タグ並び順セレクター ----
  const tagSortSelect = document.getElementById("tag-sort-select");
  if (tagSortSelect) {
    // 保存済みの並び順を復元
    const { tagSortOrder } = await browser.storage.local.get("tagSortOrder");
    if (tagSortOrder) tagSortSelect.value = tagSortOrder;
    tagSortSelect.addEventListener("change", async () => {
      await browser.storage.local.set({ tagSortOrder: tagSortSelect.value });
      renderAll();
    });
  }

  // ---- 一時的なアドオン判定（正規インストール時は注意書きを非表示） ----
  let isTemporary = false;
  try {
    const selfInfo = await browser.management.getSelf();
    const note = document.getElementById("tmp-addon-note");
    // about:debugging 経由の一時インストールは "temporary" または "development" を返す
    if (selfInfo.installType === "temporary" || selfInfo.installType === "development") {
      isTemporary = true;
      if (note) note.style.display = "";
    }
  } catch {
    isTemporary = true;
    const note = document.getElementById("tmp-addon-note");
    if (note) note.style.display = "";
  }

});

async function loadData() {
  const [destRes, bmRes, tagsRes, authorsRes, authorDestsRes] = await Promise.all([
    browser.runtime.sendMessage({ type: "GET_TAG_DESTINATIONS" }),
    browser.runtime.sendMessage({ type: "GET_BOOKMARKS" }),
    browser.runtime.sendMessage({ type: "GET_ALL_TAGS" }),
    browser.runtime.sendMessage({ type: "GET_GLOBAL_AUTHORS" }),
    browser.runtime.sendMessage({ type: "GET_AUTHOR_DESTINATIONS" }),
  ]);
  tagDestinations    = destRes.tagDestinations               || {};
  bookmarks          = bmRes.bookmarks                       || [];
  globalTags         = tagsRes.tags                          || [];
  globalAuthors      = authorsRes.authors                    || [];
  authorDestinations = authorDestsRes.authorDestinations     || {};
}

// GROUP-143 α #2：編集直前の最新読み直し＋ merge で stale-cache 上書きによるデータ消失を予防。
// 報告された方向（モーダル追加分が設定画面側の操作で消える）のみ解消。
// 逆方向（モーダル削除分が設定画面側の操作で復活）は本 merge ロジック上残存（GROUP-145 で別途追跡）。
// 改名・削除など意図的に key を消す呼出元は deletedKeys に旧 key を渡す。
// 注意：merge は key 単位で、同一タグ内の dests array は cache で完全上書き。
//       同一タグへの他コンテキスト追加 dest は α 範囲外で保護されない（GROUP-145 と同型）。
async function saveData({ deletedKeys = [] } = {}) {
  const res = await browser.runtime.sendMessage({ type: "GET_TAG_DESTINATIONS" });
  const remote = res?.tagDestinations || {};
  // remote をベースに cache の編集内容を上書き：cache に無い key（他コンテキストの追加分）は remote から保持。
  const merged = { ...remote, ...tagDestinations };
  for (const k of deletedKeys) delete merged[k];
  // ローカル cache も merge 結果で同期して、次の操作で stale にならないようにする。
  tagDestinations = merged;
  await browser.runtime.sendMessage({
    type: "SET_TAG_DESTINATIONS",
    data: merged,
  });
  showStatus("保存しました ✔");
}

// ----------------------------------------------------------------
// 全体描画
// ----------------------------------------------------------------
function renderAll() {
  const list = document.getElementById("tag-list");
  list["innerHTML"] = "";

  // tagDestinations のキーと globalTags をマージ（サブタグ含む全タグを表示）
  // GROUP-146: globalTags（登録順を保持する配列）を並びの正とし、globalTags に無い
  // tagDestinations キーのみのタグ（レガシー／未保存タグ）は先頭＝最古扱いに置く。
  // これにより「登録が新しい順」（reverse）で最新登録タグが最上位に来る。
  const globalTagsSet = new Set(globalTags);
  let tags = [...new Set([
    ...Object.keys(tagDestinations).filter(t => !globalTagsSet.has(t)),
    ...globalTags,
  ])];

  if (tags.length === 0) {
    list["innerHTML"] = `
      <div class="empty-state">
        <span class="emoji">🏷️</span>
        まだ保存先が記録されていません。<br>
        タグを付けて画像を保存すると<br>ここに自動的に表示されます。
      </div>`;
    return;
  }

  // 並び順を適用
  const sortSelect = document.getElementById("tag-sort-select");
  const sortOrder  = sortSelect ? sortSelect.value : "registered";
  switch (sortOrder) {
    case "name":
      tags = [...tags].sort((a, b) => a.localeCompare(b, "ja"));
      break;
    case "name-desc":
      tags = [...tags].sort((a, b) => b.localeCompare(a, "ja"));
      break;
    case "count-desc":
      tags = [...tags].sort((a, b) => (tagDestinations[b]?.length || 0) - (tagDestinations[a]?.length || 0));
      break;
    case "count-asc":
      tags = [...tags].sort((a, b) => (tagDestinations[a]?.length || 0) - (tagDestinations[b]?.length || 0));
      break;
    case "registered-desc":
      tags = [...tags].reverse();
      break;
    // "registered" はそのまま（Object.keys の挿入順）
  }

  // ---- 新しいタグを追加ボタン ----
  const addTagBtn = document.createElement("button");
  addTagBtn.className = "tag-add-btn";
  addTagBtn.textContent = "＋ 新しいタグを追加";
  addTagBtn.addEventListener("click", async () => {
    if (list.querySelector(".tag-add-form")) return; // 既に表示中
    // GROUP-143 α #1：form 表示直前に最新読み直し（モーダル追加分を反映してから入力させる）
    try { await loadData(); } catch {}
    const form = document.createElement("div");
    form.className = "tag-add-form";
    form.innerHTML = `
      <input type="text" class="tag-add-name" placeholder="タグ名" />
      <input type="text" class="tag-add-path" placeholder="保存先フォルダパス" />
      <div class="tag-add-actions">
        <button class="tag-add-confirm">追加</button>
        <button class="tag-add-cancel">キャンセル</button>
      </div>`;
    list.insertBefore(form, list.firstChild);
    const nameInput = form.querySelector(".tag-add-name");
    const pathInput = form.querySelector(".tag-add-path");
    nameInput.focus();
    const doAdd = () => {
      const tagName = nameInput.value.trim();
      const path    = pathInput.value.trim();
      if (!tagName) { showStatus("⚠️ タグ名を入力してください"); return; }
      if (!path)    { showStatus("⚠️ 保存先パスを入力してください"); return; }
      if (!tagDestinations[tagName]) tagDestinations[tagName] = [];
      const normalized = path.replace(/\\+$/, "");
      if (tagDestinations[tagName].some(d => d.path.replace(/\\+$/, "") === normalized)) {
        showStatus("⚠️ この保存先は既に登録されています");
        form.remove();
        return;
      }
      tagDestinations[tagName].push({ id: crypto.randomUUID(), path, label: "" });
      // globalTags にも追加
      browser.storage.local.get("globalTags").then(stored => {
        const gt = stored.globalTags || [];
        if (!gt.includes(tagName)) {
          gt.push(tagName);
          browser.storage.local.set({ globalTags: gt });
        }
      });
      // GROUP-146: renderAll が globalTags を並びの正とするため in-memory も即時同期
      // （storage 書込は上の非同期 .then のままで可。同期しないと直後の renderAll で新タグが最古扱いに沈む）
      if (!globalTags.includes(tagName)) globalTags.push(tagName);
      openTags.add(tagName);
      saveData();
      renderAll();
    };
    form.querySelector(".tag-add-confirm").addEventListener("click", doAdd);
    form.querySelector(".tag-add-cancel").addEventListener("click", () => form.remove());
    pathInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); doAdd(); }
      if (e.key === "Escape") form.remove();
    });
    nameInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); pathInput.focus(); }
      if (e.key === "Escape") form.remove();
    });
  });
  list.appendChild(addTagBtn);

  for (const tag of tags) {
    list.appendChild(buildTagRow(tag));
  }
}


// タグ行の構築
// ----------------------------------------------------------------
function buildTagRow(tag) {
  const dests = tagDestinations[tag] || [];
  const isOpen = openTags.has(tag);

  const row = document.createElement("div");
  row.className = "tag-row";
  row.dataset.tag = tag;

  // ---- ヘッダー ----
  const header = document.createElement("div");
  header.className = "tag-row-header";
  header["innerHTML"] = `
    <span class="tag-row-toggle ${isOpen ? "open" : ""}">▶</span>
    <span class="tag-row-name"># ${escHtml(tag)}</span>
    <span class="tag-row-count">${dests.length} 件</span>
    <button class="tag-row-edit" title="タグ名を変更">✏ 名前を変更</button>
    <button class="tag-row-del delete-guarded" title="このタグを削除">🗑</button>`;

  // タグ名変更ボタン
  header.querySelector(".tag-row-edit").addEventListener("click", async (e) => {
    e.stopPropagation();
    const newName = prompt(`タグ名を変更\n現在: ${tag}`, tag);
    if (!newName || newName.trim() === tag) return;
    const trimmed = newName.trim();
    if (!trimmed) return;

    // tagDestinationsのキーを変更（変更先が既存タグの場合は保存先候補をマージ）
    if (tagDestinations[tag]) {
      if (tagDestinations[trimmed]) {
        // 既存の変更先タグの保存先候補とマージ（パス重複除去）
        const existingPaths = new Set(tagDestinations[trimmed].map(d => d.path));
        const toAdd = tagDestinations[tag].filter(d => !existingPaths.has(d.path));
        tagDestinations[trimmed] = [...tagDestinations[trimmed], ...toAdd];
      } else {
        tagDestinations[trimmed] = tagDestinations[tag];
      }
      delete tagDestinations[tag];
    }

    // globalTagsのタグ名を変更
    try {
      const stored = await browser.storage.local.get("globalTags");
      const tags = stored.globalTags || [];
      const idx = tags.indexOf(tag);
      if (idx !== -1) tags[idx] = trimmed;
      else if (!tags.includes(trimmed)) tags.push(trimmed);
      await browser.storage.local.set({ globalTags: tags });
      globalTags = tags; // GROUP-146: in-memory 同期（旧名の phantom 行と新名の最古扱い沈みを防ぐ）
    } catch {}

    // saveHistoryのtags内のタグ名を変更
    try {
      // v1.46.40 GROUP-118：全件 read/clear+put をやめ、タグを含む entry のみ更新して差分 put。
      // GROUP-147(O-1)：走査元を表示キャッシュ _historyData から fresh 全読みへ変更。
      // 履歴タブ未表示だと _historyData が空で追従が silent no-op になる穴の解消（権利者改名 M-1 と同穴）。
      const all = await _readSaveHistory();
      const changedEntries = [];
      for (const entry of (all || [])) {
        if (entry && Array.isArray(entry.tags) && entry.tags.includes(tag)) {
          entry.tags = entry.tags.map(t => t === tag ? trimmed : t);
          changedEntries.push(entry);
        }
      }
      if (changedEntries.length > 0) {
        await _patchSaveHistory({ put: changedEntries });
        // 履歴タブ表示済みなら表示キャッシュにも同 id の entry を差し替えて反映
        if (Array.isArray(_historyData) && _historyData.length > 0) {
          const byId = new Map(changedEntries.map(en => [en.id, en]));
          _historyData = _historyData.map(en => (en && byId.has(en.id)) ? byId.get(en.id) : en);
        }
      }
    } catch {}

    openTags.delete(tag);
    openTags.add(trimmed);
    // GROUP-143 α：改名は旧 key を deletedKeys で渡す（merge 後の merged から旧 key を除外）。
    saveData({ deletedKeys: [tag] });
    renderAll();
    showStatus(`タグ名を「${tag}」→「${trimmed}」に変更しました ✔`);
  });

  header.querySelector(".tag-row-del").addEventListener("click", async (e) => {
    e.stopPropagation();
    if (!confirm(`タグ「${tag}」を削除しますか？\n関連付けられた保存先情報もすべて削除されます。`)) return;
    delete tagDestinations[tag];
    openTags.delete(tag);
    // globalTags からも削除
    try {
      const stored = await browser.storage.local.get("globalTags");
      const updated = (stored.globalTags || []).filter(t => t !== tag);
      await browser.storage.local.set({ globalTags: updated });
      globalTags = updated; // GROUP-146: in-memory 同期（削除タグの phantom 行を防ぐ）
    } catch {}
    // GROUP-143 α：削除は対象 key を deletedKeys で渡す（merge 後の merged から削除対象 key を除外）。
    saveData({ deletedKeys: [tag] });
    renderAll();
  });

  header.addEventListener("click", () => {
    if (openTags.has(tag)) {
      openTags.delete(tag);
    } else {
      openTags.add(tag);
    }
    renderAll();
  });

  // ---- 保存先リスト ----
  const destList = document.createElement("div");
  destList.className = "dest-list" + (isOpen ? " open" : "");

  for (let i = 0; i < dests.length; i++) {
    destList.appendChild(buildDestItem(tag, dests[i], i));
  }

  // ---- 保存先を追加ボタン ----
  const addBtn = document.createElement("button");
  addBtn.className = "dest-add-btn";
  addBtn.textContent = "＋ 保存先を追加";
  addBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (destList.querySelector(".dest-add-form")) return; // 既に表示中
    // GROUP-143 α #1：form 表示直前に最新読み直し（モーダル追加分を反映してから入力させる）
    try { await loadData(); } catch {}
    const form = document.createElement("div");
    form.className = "dest-add-form";
    form.innerHTML = `
      <input type="text" class="dest-add-input" placeholder="フォルダパスを入力" />
      <button class="dest-add-confirm">追加</button>
      <button class="dest-add-cancel">キャンセル</button>`;
    destList.appendChild(form);
    const input = form.querySelector(".dest-add-input");
    input.focus();
    const doAdd = () => {
      const path = input.value.trim();
      if (!path) { form.remove(); return; }
      if (!tagDestinations[tag]) tagDestinations[tag] = [];
      const normalized = path.replace(/\\+$/, "");
      if (tagDestinations[tag].some(d => d.path.replace(/\\+$/, "") === normalized)) {
        showStatus("⚠️ この保存先は既に登録されています");
        form.remove();
        return;
      }
      tagDestinations[tag].push({ id: crypto.randomUUID(), path, label: "" });
      saveData();
      openTags.add(tag);
      renderAll();
    };
    form.querySelector(".dest-add-confirm").addEventListener("click", doAdd);
    form.querySelector(".dest-add-cancel").addEventListener("click", () => form.remove());
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); doAdd(); }
      if (e.key === "Escape") form.remove();
    });
  });
  destList.appendChild(addBtn);

  row.appendChild(header);
  row.appendChild(destList);
  return row;
}

// ----------------------------------------------------------------
// 保存先アイテムの構築
// ----------------------------------------------------------------
function buildDestItem(tag, dest, index) {
  const item = document.createElement("div");
  item.className = "dest-item";
  item.dataset.id = dest.id;
  item.draggable = true;

  const labelDisplay = dest.label || dest.path.split("\\").pop();

  item["innerHTML"] = `
    <span class="dest-item-drag" title="ドラッグで並び替え">⠿</span>
    <span class="dest-item-icon">📁</span>
    <div class="dest-item-body">
      <div class="dest-item-label-wrap">
        <span class="dest-item-label" title="${escHtml(dest.label || "")}">${escHtml(labelDisplay)}</span>
      </div>
      <div class="dest-item-path" title="${escHtml(dest.path)}">${escHtml(dest.path)}</div>
    </div>
    <div class="dest-item-actions">
      <button class="dest-item-btn open-exp" title="エクスプローラーで開く">📂</button>
      <button class="dest-item-btn edit" title="ラベルを編集">✏️</button>
      <button class="dest-item-btn del delete-guarded"  title="削除">🗑</button>
    </div>`;

  // ---- ラベル編集 ----
  item.querySelector(".edit").addEventListener("click", (e) => {
    e.stopPropagation();
    startLabelEdit(item, tag, dest);
  });

  // ---- エクスプローラーで開く ----
  item.querySelector(".open-exp").addEventListener("click", (e) => {
    e.stopPropagation();
    browser.runtime.sendMessage({ type: "OPEN_EXPLORER", path: dest.path });
  });

  // ---- 削除 ----
  item.querySelector(".del").addEventListener("click", (e) => {
    e.stopPropagation();
    tagDestinations[tag] = tagDestinations[tag].filter((d) => d.id !== dest.id);
    // 保存先が0件になってもタグ自体は残す（空配列で保持）
    saveData();
    renderAll();
  });

  // ---- ドラッグ＆ドロップ（タグ内の並び替え） ----
  item.addEventListener("dragstart", (e) => {
    e.dataTransfer.setData("text/plain", JSON.stringify({ tag, id: dest.id }));
    item.classList.add("dragging");
  });
  item.addEventListener("dragend", () => item.classList.remove("dragging"));

  item.addEventListener("dragover", (e) => {
    e.preventDefault();
    item.classList.add("drag-over");
  });
  item.addEventListener("dragleave", () => item.classList.remove("drag-over"));

  item.addEventListener("drop", (e) => {
    e.preventDefault();
    item.classList.remove("drag-over");

    let payload;
    try { payload = JSON.parse(e.dataTransfer.getData("text/plain")); }
    catch { return; }

    // 同タグ内のみ並び替えを許可
    if (payload.tag !== tag) return;

    const dests = tagDestinations[tag];
    const fromIdx = dests.findIndex((d) => d.id === payload.id);
    const toIdx   = dests.findIndex((d) => d.id === dest.id);
    if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return;

    // 並び替え
    const [moved] = dests.splice(fromIdx, 1);
    dests.splice(toIdx, 0, moved);

    saveData();
    renderAll();
  });

  return item;
}

// ----------------------------------------------------------------
// ラベルのインライン編集
// ----------------------------------------------------------------
function startLabelEdit(item, tag, dest) {
  const labelWrap = item.querySelector(".dest-item-label-wrap");
  const currentLabel = dest.label || "";

  // ラベル表示をインプットに差し替え
  labelWrap["innerHTML"] = `
    <input class="dest-item-label-input" type="text"
      value="${escHtml(currentLabel)}"
      placeholder="ラベルを入力（省略可）" />`;

  const input = labelWrap.querySelector("input");
  input.focus();
  input.select();

  function commit() {
    const newLabel = input.value.trim();
    // データを更新
    const d = (tagDestinations[tag] || []).find((x) => x.id === dest.id);
    if (d) d.label = newLabel;
    saveData();
    renderAll();
  }

  input.addEventListener("blur", commit);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter")  { e.preventDefault(); commit(); }
    if (e.key === "Escape") { renderAll(); } // 変更を破棄
  });
}

// ----------------------------------------------------------------
// バックアップ・復元
// ----------------------------------------------------------------

async function setupBackup() {
  // エクスポート先設定の初期ロード
  const { exportPath, exportAutoSave } = await browser.storage.local.get(["exportPath", "exportAutoSave"]);
  const pathInput  = document.getElementById("export-path-input");
  const autoCheck  = document.getElementById("export-auto-save");
  const exportSaveBtn = document.getElementById("export-path-save");
  if (pathInput) pathInput.value = exportPath || "";
  if (autoCheck) autoCheck.checked = !!exportAutoSave;

  // 未変更なら「設定」ボタンを非活性
  function updateExportSaveBtn() {
    exportSaveBtn.disabled = pathInput.value.trim() === (exportPath || "");
  }
  updateExportSaveBtn();
  pathInput.addEventListener("input", updateExportSaveBtn);

  const exportOpenBtn = document.getElementById("export-path-open");
  function updateExportOpenBtn() {
    exportOpenBtn.disabled = !pathInput.value.trim();
  }
  updateExportOpenBtn();
  exportOpenBtn.addEventListener("click", () => {
    const p = pathInput.value.trim();
    if (p) browser.runtime.sendMessage({ type: "OPEN_EXPLORER", path: p });
  });

  document.getElementById("export-path-save").addEventListener("click", async () => {
    const val = pathInput.value.trim();
    await browser.storage.local.set({ exportPath: val });
    exportSaveBtn.disabled = true;
    updateExportOpenBtn();
    showStatus("エクスポート先を設定しました");
  });
  document.getElementById("export-path-clear").addEventListener("click", async () => {
    pathInput.value = "";
    await browser.storage.local.set({ exportPath: "" });
    showStatus("エクスポート先をクリアしました");
  });
  autoCheck.addEventListener("change", async () => {
    await browser.storage.local.set({ exportAutoSave: autoCheck.checked });
  });

  document.getElementById("btn-export").addEventListener("click", exportData);
  document.getElementById("input-import").addEventListener("change", importData);

}

/**
 * storage.local の全データ（＋ サムネイル画像）を ZIP ファイルとしてダウンロードする。
 * exportPath が設定されていて exportAutoSave が ON の場合は Native 経由で保存。
 * diffExportEnabled が ON の場合は前回エクスポート以降の差分エントリのみを対象にする。
 */
async function exportData() {
  // ---- 進捗表示ヘルパー ----
  const resultEl = document.getElementById("export-result");
  const logLines = [];
  function log(msg) {
    logLines.push(msg);
    resultEl.className = "import-result success";
    resultEl.style.display = "block";
    resultEl["innerHTML"] = logLines.map(l => escHtml(l)).join("<br>");
  }
  function logError(msg) {
    logLines.push("❌ " + msg);
    resultEl.className = "import-result error";
    resultEl.style.display = "block";
    resultEl["innerHTML"] = logLines.map(l => escHtml(l)).join("<br>");
  }

  log("⏳ エクスポート準備中...");

  // storage.local のバックアップ対象キー
  // GROUP-26-mem (v1.29.2): const → let、json 作成後に null 化で V8 allocation 余地確保
  // v1.41.6:tagRecords をエクスポート対象から除外（write-only 監査記録、機能経路ゼロ、saveHistory に冗長）
  // v1.45.5 Phase C-2: saveHistory は migration aware（IDB 主・shadow 経由）
  const _hist = await _readSaveHistory();
  let stored = { saveHistory: _hist, ...(await browser.storage.local.get([
    "tagDestinations",
    "globalTags",
    "lastSaveDir",
    "folderBookmarks",
    "explorerRootPath",
    "explorerViewMode",
    "explorerStartPriority",
    "explorerFolderSort",
    "recentTags",
    "modalSize",
    "exportPath",
    "exportAutoSave",
    "historyDisplayMode",
    "groupReadDirection",
    "instantSaveEnabled",
    "minimizeAfterSave",
    "hoverButtonsTempHidden",
    "tagSortOrder",
    "globalAuthors",
    "authorDestinations",
    "filenameIncludeTag",
    "filenameIncludeSubtag",
    "filenameIncludeAuthor",
    "settingsHistoryPageSize",
    "recentTagDisplayCount",
    "bookmarkDisplayCount",
    "diffExportEnabled",
    "exportThumbsEnabled",
    "lastExportedAt",
  ])) };
  log("📦 設定データ取得完了");

  // GROUP-26-mem-2 (v1.31.0 Phase A'): 全サムネ一括取得（EXPORT_IDB_THUMBS, 〜350MB）を廃止、
  // history chunk ごとに GET_IDB_THUMBS_BY_IDS で都度取得して実行中ピークを削減。
  // サムネ埋込 OFF のときは thumb 取得自体をスキップ（既存挙動と一致）。
  const exportThumbsEnabled = stored.exportThumbsEnabled !== false; // デフォルト ON（既存挙動維持）
  if (exportThumbsEnabled) {
    log("🖼 サムネイル埋込 ON（chunk 単位で IDB から都度取得、ピーク削減）");
  } else {
    log("🖼 サムネイル埋込は OFF（_idbThumbs=[] で JSON サイズを大幅削減、thumbId 参照は保持）");
  }

  // ---- 差分エクスポート処理 ----
  const isDiff = !!stored.diffExportEnabled && !!stored.lastExportedAt;
  let exportHistory = stored.saveHistory || [];

  if (isDiff) {
    const lastAt = new Date(stored.lastExportedAt);
    const fullCount = exportHistory.length;
    exportHistory = exportHistory.filter(entry => entry.savedAt && new Date(entry.savedAt) > lastAt);
    log(`🔍 差分: ${exportHistory.length} 件 / 全 ${fullCount} 件（前回エクスポート: ${stored.lastExportedAt.slice(0, 19).replace("T", " ")}）`);
    if (exportHistory.length === 0) {
      log("ℹ️ 差分なし（前回エクスポート以降の新規エントリはありません）");
      return;
    }
  }

  // ---- ファイル名生成（GROUP-26-split / v1.30.0: ローカル時刻化で UTC ずれ解消） ----
  const exportedAt = new Date().toISOString(); // JSON meta 用は UTC 維持
  const now = new Date();
  const pad = n => String(n).padStart(2, "0");
  const ts = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
  const prefix = isDiff ? "borgestag-diff" : "borgestag-export";
  const zipName = `${prefix}-${ts}.zip`;

  // ---- AutoSave 判定（stored null 化前にスナップショット） ----
  const useAutoSave = !!(stored.exportPath && stored.exportAutoSave);
  const exportPathSnapshot = stored.exportPath || "";
  const diffBase = isDiff ? stored.lastExportedAt : null;

  // ---- 一時ディレクトリ作成（GROUP-26-split） ----
  // v1.30.10 GROUP-26-cleanup-2: AutoSave でも常に %TEMP% 配下に chunk を作成。
  // 従来は AutoSave ON で exportPath（OneDrive 等）配下に chunk を置いていたが、
  // OneDrive の同期ロックで _retry_rmtree（5 回 × 500ms）が間に合わず空フォルダが残留していた。
  // %TEMP% はローカル・同期対象外のため確実に削除でき、zip 最終出力はそのまま exportPath に書ける。
  const mkRes = await browser.runtime.sendMessage({
    type: "MKDIR_EXPORT_TMP",
    parentPath: null, // 常に %TEMP%\\borgestag_chunk_cache\\ 配下
  });
  if (!mkRes?.ok) {
    logError(`一時ディレクトリ作成失敗: ${mkRes?.error || "不明"}`);
    return;
  }
  const tempDir = mkRes.tempDir;
  log(`📁 一時ディレクトリ: ${tempDir}`);

  // ---- 分割書出（settings / history-NNN / thumbs-NNN / manifest） ----
  const CHUNK_SIZE = 500;
  const files = [];

  // settings.json（設定キー群のみ、saveHistory 除外）
  const settingsOnly = { ...stored };
  delete settingsOnly.saveHistory;
  const settingsName = "settings.json";
  const settingsRes = await browser.runtime.sendMessage({
    type: "WRITE_FILE",
    path: `${tempDir}\\${settingsName}`,
    content: JSON.stringify(settingsOnly, null, 2),
  });
  if (!settingsRes?.ok) {
    logError(`settings.json 書込失敗: ${settingsRes?.error || ""}`);
    return;
  }
  files.push({ category: "settings", path: settingsName });
  stored = null; // GROUP-26-mem: settings 書出後は不要

  // GROUP-26-mem-2 (v1.31.0 Phase A'): history と thumbs のループを統合し、
  // chunk ごとに per-iteration で書き出す。1 iteration の寿命は const スコープで完結、
  // 次反復前に旧 chunk は GC 対象になるため実行中ピークが大幅削減される。
  const historyTotal = exportHistory.length;
  let thumbsTotalWritten = 0;
  for (let i = 0, n = 1; i < historyTotal; i += CHUNK_SIZE, n++) {
    const batch = exportHistory.slice(i, i + CHUNK_SIZE);

    // history-NNN.json 書出
    const histName = `history-${String(n).padStart(3, "0")}.json`;
    const histRes = await browser.runtime.sendMessage({
      type: "WRITE_FILE",
      path: `${tempDir}\\${histName}`,
      content: JSON.stringify(batch, null, 2),
    });
    if (!histRes?.ok) {
      logError(`${histName} 書込失敗: ${histRes?.error || ""}`);
      return;
    }
    files.push({ category: "history", path: histName, entries: batch.length });
    log(`✏️ ${histName} 書込（${Math.min(i + CHUNK_SIZE, historyTotal)}/${historyTotal}）`);

    // GROUP-135 fix A（formatVersion 3）：サムネを生バイナリで個別ファイル（thumbs/<id>.<ext>）化。
    // 1 枚ずつ取得→書込で巨大 JSON 連結（旧 thumbs-NNN.json）を廃し、実行中 peak を 1 枚分に抑える
    // （thumbs-001 の allocation size overflow＝500 件 base64 を 1 文字列に連結→Main への巨大 IPC の構造対策）。
    if (exportThumbsEnabled) {
      // GROUP-135 fix B（v1.46.61）：per-thumb の WRITE_FILE_BINARY（呼出毎に connectNative＝Python spawn）を
      // byte-aware batch（≤約24MB・≤50 件）にまとめ WRITE_FILES_BINARY で 1 往復に。Native spawn を約 50 分の 1 に。
      // GET は per-thumb のまま（500 件一括 base64 連結＝旧 thumbs-NNN.json overflow を再発させない）。
      const THUMB_FLUSH_BYTES = 24 * 1024 * 1024;
      const THUMB_FLUSH_COUNT = 50;
      let pend = [];
      let pendBytes = 0;
      const flushThumbs = async () => {
        if (pend.length === 0) return true;
        const fr = await browser.runtime.sendMessage({ type: "WRITE_FILES_BINARY", files: pend });
        pend = [];          // 送信後に解放（GROUP-26 巨大 payload 残留対策）
        pendBytes = 0;
        if (!fr?.ok) { logError(`thumbs 一括書込失敗: ${fr?.error || ""}`); return false; }
        return true;
      };
      for (const e of batch) {
        if (!e.thumbId) continue;
        const r = await browser.runtime.sendMessage({ type: "GET_IDB_THUMBS_BY_IDS", ids: [e.thumbId] });
        if (!r?.ok) { logError(`thumb 取得失敗（${e.thumbId}）: ${r?.error || ""}`); return; }
        const t = r.thumbs && r.thumbs[0];
        if (!t || !t.dataUrl) continue; // record 不在は skip（旧 {ok:false} と等価）
        const ci = t.dataUrl.indexOf(",");
        const semi = t.dataUrl.indexOf(";");
        const mime = (semi > 5 ? t.dataUrl.slice(5, semi) : "") || "image/jpeg";
        const ext = mime === "image/gif" ? "gif" : mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
        const relPath = `thumbs/${e.thumbId}.${ext}`;
        const b64 = ci >= 0 ? t.dataUrl.slice(ci + 1) : "";
        pend.push({ path: `${tempDir}\\thumbs\\${e.thumbId}.${ext}`, contentB64: b64 });
        pendBytes += b64.length;
        files.push({ category: "thumbbin", path: relPath, id: e.thumbId, mime });
        thumbsTotalWritten++;
        if (pend.length >= THUMB_FLUSH_COUNT || pendBytes >= THUMB_FLUSH_BYTES) {
          if (!(await flushThumbs())) return;
        }
      }
      if (!(await flushThumbs())) return;
      log(`✏️ thumbs 書込（chunk ${n}：累計 ${thumbsTotalWritten} 枚・batch 一括書込）`);
    }
  }
  exportHistory = null;
  const thumbsTotal = thumbsTotalWritten;

  // manifest.json 書出
  // v1.46.14 Phase C-3：formatVersion 2（saveHistory 読込元が migration aware）。
  // v1.46.59 GROUP-135 fix A：formatVersion 3 へ bump。thumbs を base64 JSON（旧 thumbs-NNN.json）でなく
  //   生バイナリ個別ファイル（thumbs/<id>.<ext>、category:"thumbbin"）で格納＝export の allocation size overflow 対策。
  //   import は 1/2（旧 base64 JSON）と 3（binary）を両方 accept。
  const manifestData = {
    formatVersion: 3,
    borgestagVersion: "1.46.59",
    app: "image-saver-tags",
    exportedAt,
    isDiff,
    diffBase,
    chunkSize: CHUNK_SIZE,
    thumbnailsIncluded: exportThumbsEnabled,
    files,
    totalEntries: { history: historyTotal, thumbs: thumbsTotal },
  };
  const manifestRes = await browser.runtime.sendMessage({
    type: "WRITE_FILE",
    path: `${tempDir}\\manifest.json`,
    content: JSON.stringify(manifestData, null, 2),
  });
  if (!manifestRes?.ok) {
    logError(`manifest.json 書込失敗: ${manifestRes?.error || ""}`);
    return;
  }

  // ---- zip 化（Native 側 ZIP_DEFLATED、deleteSrc=true で一時 dir 削除） ----
  log("🗜 zip 化中...");
  const zipPath = useAutoSave
    ? `${exportPathSnapshot.replace(/[\\/]+$/, "")}\\${zipName}`
    : `${tempDir}_tmp_${ts}.zip`; // OFF 経路：tempDir と同階層の一時 zip
  const zipRes = await browser.runtime.sendMessage({
    type: "ZIP_DIRECTORY",
    srcDir: tempDir,
    dstZipPath: zipPath,
    deleteSrc: true,
  });
  if (!zipRes?.ok) {
    logError(`zip 生成失敗: ${zipRes?.error || ""}`);
    return;
  }
  const actualZipPath = zipRes.zipPath;
  const zipSizeMB = (zipRes.zipSize / 1024 / 1024).toFixed(2);
  log(`🗜 zip 生成完了（${zipRes.fileCount} ファイル、${zipSizeMB} MB）`);

  // GROUP-26-cleanup (v1.30.1): Native 側で一時 dir 削除に失敗した場合の明示通知
  // OneDrive / アンチウイルスのファイル監視でロックされているケース（Native 側は 5 回 retry 済）
  if (zipRes.cleanupWarning) {
    logError(`⚠️ ${zipRes.cleanupWarning}`);
    if (zipRes.tempDirPath) {
      log(`📂 手動削除してください: ${zipRes.tempDirPath}`);
    }
  }

  if (useAutoSave) {
    if (isDiff) await browser.storage.local.set({ lastExportedAt: exportedAt });
    log(`✅ エクスポート完了: ${actualZipPath}`);
    showCenterToast(`✅ エクスポートしました\n${actualZipPath}\n（${zipSizeMB} MB）`);
    return;
  }

  // ---- AutoSave OFF: zip を chunk で読み込み → Blob DL → 一時 zip 削除 ----
  log("💾 ダウンロード準備中...");
  // GROUP-135 fix B（v1.46.61）：データ消失修正で zip がサムネ込みの実サイズになる。AutoSave OFF の
  // 読戻し（READ_FILE_CHUNKS_B64→Blob 組立）は zip 全体を base64 で 1 応答に載せ、大容量で overflow する。
  // 大サイズ時は読戻しを避け、設定の「保存先フォルダ」指定（AutoSave ON＝任意フォルダ直接保存）を促す。
  const OFF_DOWNLOAD_MAX = 200 * 1024 * 1024;
  if (zipRes.zipSize > OFF_DOWNLOAD_MAX) {
    logError(`zip が大きく（${zipSizeMB} MB）ブラウザダウンロードの上限を超えます。設定の「保存先フォルダ」を指定して再実行すると任意フォルダへ直接保存できます。一時ファイル: ${actualZipPath}`);
    showCenterToast(`⚠️ サイズ超過のため保存先フォルダ指定での再実行を推奨\n（${zipSizeMB} MB）`);
    browser.runtime.sendMessage({ type: "DELETE_CHUNK_FILE", path: actualZipPath }).catch(() => {});
    return;
  }
  const chunkReadRes = await browser.runtime.sendMessage({
    type: "READ_FILE_CHUNKS_B64",
    path: actualZipPath,
  });
  if (!chunkReadRes?.ok) {
    logError(`zip 読込失敗: ${chunkReadRes?.error || ""}`);
    return;
  }
  const blob = _assembleBlobFromB64Chunks(chunkReadRes.chunksB64, "application/zip");
  browser.runtime.sendMessage({ type: "DELETE_CHUNK_FILE", path: actualZipPath }).catch(() => {});
  _downloadBlob(blob, zipName);

  if (isDiff) await browser.storage.local.set({ lastExportedAt: exportedAt });
  log(`✅ ダウンロード開始: ${zipName}（${zipSizeMB} MB）`);
}

// GROUP-26-split (v1.30.0): Base64 chunk 配列から Blob を組み立てる
function _assembleBlobFromB64Chunks(chunksB64, mime) {
  const arrays = [];
  for (const b64 of chunksB64) {
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    arrays.push(arr);
  }
  return new Blob(arrays, { type: mime || "application/octet-stream" });
}

// GROUP-26-split (v1.30.0): Blob をブラウザダウンロード
function _downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// v1.52.2：zip の展開を JSZip から zip.js へ替えた。JSZip は 2GB を超える ZIP64 の zip で位置を
// 負の数として読み「Corrupted zip ?」で失敗するため。zip.js は zip 全体をメモリに読まず、
// Blob.slice で必要な所だけ読む。後続の処理を変えずに済むよう、JSZip と同じ
// file(path) → async("string" | "uint8array") の形で返す薄い包みを作る。
async function _openZipForImport(file) {
  const ZJ = globalThis.zip;
  ZJ.configure({ useWebWorkers: false }); // 拡張機能の CSP に合わせ、Worker を使わず同じ画面で展開する
  const reader = new ZJ.ZipReader(new ZJ.BlobReader(file));
  const entries = await reader.getEntries();
  const byName = new Map();
  for (const e of entries) {
    if (!e.directory) byName.set(e.filename, e);
  }
  return {
    file(path) {
      const entry = byName.get(path);
      if (!entry) return null;
      return {
        async async(type) {
          if (type === "string") return entry.getData(new ZJ.TextWriter());
          if (type === "uint8array") return entry.getData(new ZJ.Uint8ArrayWriter());
          throw new Error(`未対応の読み出し形式: ${type}`);
        },
      };
    },
  };
}

// v1.30.0〜: .zip ファイルを展開し、旧 JSON 形式と同構造の payload を組立てる
// 既存 importData の後続ロジック（_meta チェック／storage マージ／IDB サムネ復元）をそのまま流用可能にする
async function _parseZipImport(file, log, logError) {
  if (typeof globalThis.zip?.ZipReader !== "function") {
    logError("zip.js 未ロード（vendor/zip-native.min.js 読み込み失敗）");
    return null;
  }
  log("🗜 zip 展開中...");
  let zip;
  try {
    zip = await _openZipForImport(file);
  } catch (err) {
    logError(`zip 読込失敗: ${err?.message || String(err)}`);
    return null;
  }

  const manifestFile = zip.file("manifest.json");
  if (!manifestFile) {
    logError("manifest.json が zip 内に見つかりません（非対応 zip 形式）");
    return null;
  }
  let manifest;
  try {
    manifest = JSON.parse(await manifestFile.async("string"));
  } catch (err) {
    logError(`manifest.json 解析失敗: ${err?.message || String(err)}`);
    return null;
  }
  log(`📋 manifest: formatVersion=${manifest.formatVersion} / ${manifest.files?.length || 0} ファイル`);

  // V1/V2（base64 JSON thumbs）と V3（GROUP-135 fix A：生バイナリ個別ファイル thumbs）を accept
  if (![1, 2, 3].includes(manifest.formatVersion)) {
    logError(`未対応フォーマット: formatVersion=${manifest.formatVersion}（対応 V1 / V2 / V3）`);
    return null;
  }

  // settings.json
  let settings = {};
  const settingsFile = zip.file("settings.json");
  if (settingsFile) {
    try {
      settings = JSON.parse(await settingsFile.async("string"));
      log(`✅ settings.json 読込`);
    } catch (err) {
      logError(`settings.json 解析失敗: ${err?.message || String(err)}`);
      return null;
    }
  }

  // history-NNN.json を順次連結（manifest.files の順序を維持）
  const allHistory = [];
  const historyFiles = (manifest.files || []).filter(f => f.category === "history");
  for (const f of historyFiles) {
    const hf = zip.file(f.path);
    if (!hf) { log(`⚠️ ${f.path} が zip 内に見つかりません（スキップ）`); continue; }
    try {
      const items = JSON.parse(await hf.async("string"));
      if (Array.isArray(items)) allHistory.push(...items);
      log(`✏️ ${f.path} 読込（${items.length} 件）`);
    } catch (err) {
      logError(`${f.path} 解析失敗: ${err?.message || String(err)}`);
      return null;
    }
  }

  // thumbs（V1/V2）：thumbs-NNN.json（base64 JSON）を順次連結
  const allThumbs = []; // V3 では空のまま（下で streaming import 済）
  const thumbsFiles = (manifest.files || []).filter(f => f.category === "thumbs");
  for (const f of thumbsFiles) {
    const tf = zip.file(f.path);
    if (!tf) { log(`⚠️ ${f.path} が zip 内に見つかりません（スキップ）`); continue; }
    try {
      const items = JSON.parse(await tf.async("string"));
      if (Array.isArray(items)) allThumbs.push(...items);
      log(`✏️ ${f.path} 読込（${items.length} 件）`);
    } catch (err) {
      logError(`${f.path} 解析失敗: ${err?.message || String(err)}`);
      return null;
    }
  }
  // thumbs（V3 = GROUP-135 fix A）：thumbbin（生バイナリ個別ファイル）を小バッチで streaming import。
  // 全件を 1 配列に積まず IMPORT_IDB_THUMBS をバッチ送信＝import 側の peak も抑える（M1/M2）。
  const thumbBinFiles = (manifest.files || []).filter(f => f.category === "thumbbin");
  if (thumbBinFiles.length > 0) {
    const BATCH = 50;
    let addedTotal = 0;
    for (let i = 0; i < thumbBinFiles.length; i += BATCH) {
      const slice = thumbBinFiles.slice(i, i + BATCH);
      const batch = [];
      for (const f of slice) {
        const bf = zip.file(f.path);
        if (!bf) { log(`⚠️ ${f.path} が zip 内に見つかりません（スキップ）`); continue; }
        try {
          const u8 = await bf.async("uint8array");
          const blob = new Blob([u8], { type: f.mime || "image/jpeg" });
          const dataUrl = await new Promise((res, rej) => {
            const fr = new FileReader();
            fr.onload = () => res(fr.result);
            fr.onerror = () => rej(fr.error || new Error("FileReader error"));
            fr.readAsDataURL(blob);
          });
          batch.push({ id: f.id, dataUrl });
        } catch (err) {
          log(`⚠️ ${f.path} 読込失敗（スキップ）: ${err?.message || String(err)}`);
        }
      }
      if (batch.length > 0) {
        const ir = await browser.runtime.sendMessage({ type: "IMPORT_IDB_THUMBS", thumbs: batch });
        if (ir?.ok) addedTotal += (ir.added || 0);
        else log(`⚠️ thumbbin import 失敗（batch ${Math.floor(i / BATCH)}）: ${ir?.error || "不明"}`);
      }
    }
    log(`✏️ thumbs（V3 binary）streaming import 完了（${addedTotal} 件追加 / ${thumbBinFiles.length} ファイル）`);
  }

  // 旧 JSON 形式と同構造の擬似 payload を組立てる
  const pseudoPayload = {
    _meta: {
      exportedAt: manifest.exportedAt,
      version:    manifest.borgestagVersion || "1.30.0",
      app:        manifest.app || "image-saver-tags",
      isDiff:     !!manifest.isDiff,
      diffBase:   manifest.diffBase || null,
    },
    ...settings,
    saveHistory: allHistory,
    _idbThumbs:  allThumbs,
  };
  log(`✅ zip 展開完了（history ${allHistory.length} 件、thumbs ${allThumbs.length} 件）`);
  return pseudoPayload;
}

// GROUP-26-split (v1.30.0): 旧 v1.29.2 までの単一 JSON エクスポート経路は廃止、
// 本ファイルの exportData は zip 形式のみを出力する。_downloadJson は旧 JSON のインポート互換
// （importData 経由）とは無関係なので削除可能。残したままでも呼び出し側がなく dead code。
// 互換性のため当面は関数のみ残す（next minor で削除検討）。
function _downloadJson(json, name, thumbCount) {
  const blob = new Blob([json], { type: "application/json" });
  const url  = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href     = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
  showCenterToast(`✅ エクスポートしました
${name}
（サムネイル ${thumbCount} 件含む）`);
}

/**
 * ZIP ファイル（または旧バージョンの JSON ファイル）を読み込み、既存データとマージして storage.local に保存する。
 * 上書きではなく追記マージなので、既存データは失われない。
 */
async function importData(e) {
  const file = e.target.files[0];
  if (!file) return;

  // 同じファイルを再選択できるようにリセット
  e.target.value = "";

  const resultEl = document.getElementById("import-result");
  resultEl.className = "import-result";
  resultEl.textContent = "";

  // ---- デバッグログ表示ヘルパー ----
  const logLines = [];
  function log(msg) {
    logLines.push(msg);
    // リアルタイムで表示更新
    resultEl.className = "import-result success";
    resultEl.style.display = "block";
    resultEl["innerHTML"] = logLines.map(l => escHtml(l)).join("<br>");
  }
  function logError(msg) {
    logLines.push("❌ " + msg);
    resultEl.className = "import-result error";
    resultEl.style.display = "block";
    resultEl["innerHTML"] = logLines.map(l => escHtml(l)).join("<br>");
  }

  log(`📂 ファイル読み込み中: ${file.name} (${(file.size / 1024).toFixed(1)} KB)`);

  let parsed;
  try {
    // v1.30.0〜: .zip は分割形式として展開（v1.52.2 から zip.js）、.json は従来の単一 JSON
    if (file.name.toLowerCase().endsWith(".zip")) {
      parsed = await _parseZipImport(file, log, logError);
      if (!parsed) return; // エラーは helper 内で log 済
    } else {
      const text = await file.text();
      parsed = JSON.parse(text);
      log(`✅ JSON 解析成功`);
    }
  } catch (err) {
    logError(`解析失敗: ${err.message}`);
    return;
  }

  // アプリ識別チェック
  if (parsed._meta) {
    log(`📋 バックアップ情報: v${parsed._meta.version} / ${parsed._meta.exportedAt}`);
    if (parsed._meta.app && parsed._meta.app !== "image-saver-tags") {
      logError(`別アプリのバックアップです: ${parsed._meta.app}`);
      return;
    }
  } else {
    log(`⚠️ _meta フィールドなし（旧形式の可能性）`);
  }

  // 現在のデータを取得
  let current;
  try {
    // v1.41.6:tagRecords を取得対象から除外（インポート時のマージも廃止）
    // v1.45.6 hotfix：saveHistory は migration aware（移送後は IDB 主、storage.local には無い）
    const _hist = await _readSaveHistory();
    current = { saveHistory: _hist, ...(await browser.storage.local.get([
      "tagDestinations", "globalTags", "lastSaveDir",
      "folderBookmarks", "explorerRootPath", "explorerViewMode",
      "explorerStartPriority", "recentTags", "modalSize",
      "globalAuthors", "authorDestinations",
    ])) };
    log(`✅ 現在の storage.local + IDB 取得成功（既存 saveHistory ${_hist.length} 件）`);
  } catch (err) {
    logError(`storage.local の取得に失敗: ${err.message}`);
    return;
  }

  let addedDests = 0;
  let addedTags  = 0;

  // ---- tagDestinations ----
  if (parsed.tagDestinations && typeof parsed.tagDestinations === "object") {
    const tagCount = Object.keys(parsed.tagDestinations).length;
    log(`🏷 tagDestinations: ${tagCount} タグを処理中…`);
    try {
      const merged = current.tagDestinations || {};
      for (const [tag, dests] of Object.entries(parsed.tagDestinations)) {
        if (!Array.isArray(dests)) continue;
        if (!merged[tag]) merged[tag] = [];
        for (const d of dests) {
          if (!d.path) continue;
          const exists = merged[tag].some((x) => x.path === d.path);
          if (!exists) {
            merged[tag].push({ ...d, id: crypto.randomUUID() });
            addedDests++;
          }
        }
      }
      await browser.storage.local.set({ tagDestinations: merged });
      tagDestinations = merged;
      log(`  → ${addedDests} 件の保存先を追加`);
    } catch (err) {
      logError(`tagDestinations の保存に失敗: ${err.message}`);
      return;
    }
  } else {
    log(`⚠️ tagDestinations なし（スキップ）`);
  }

  // ---- authorDestinations ----
  if (parsed.authorDestinations && typeof parsed.authorDestinations === "object") {
    const authorDestCount = Object.keys(parsed.authorDestinations).length;
    log(`👤 authorDestinations: ${authorDestCount} 権利者を処理中…`);
    try {
      const merged = current.authorDestinations || {};
      let addedAuthorDests = 0;
      for (const [author, dests] of Object.entries(parsed.authorDestinations)) {
        if (!Array.isArray(dests)) continue;
        if (!merged[author]) merged[author] = [];
        for (const d of dests) {
          if (!d.path) continue;
          const exists = merged[author].some((x) => x.path === d.path);
          if (!exists) {
            merged[author].push({ ...d, id: crypto.randomUUID() });
            addedAuthorDests++;
          }
        }
      }
      await browser.storage.local.set({ authorDestinations: merged });
      log(`  → ${addedAuthorDests} 件の権利者保存先を追加`);
    } catch (err) {
      logError(`authorDestinations の保存に失敗: ${err.message}`);
      return;
    }
  } else {
    log(`⚠️ authorDestinations なし（スキップ）`);
  }

  // ---- globalTags ----
  if (Array.isArray(parsed.globalTags)) {
    try {
      const existing = new Set(current.globalTags || []);
      for (const t of parsed.globalTags) {
        if (!existing.has(t)) { existing.add(t); addedTags++; }
      }
      await browser.storage.local.set({ globalTags: Array.from(existing) });
      log(`🏷 globalTags: ${addedTags} 件追加（合計 ${existing.size} 件）`);
    } catch (err) {
      logError(`globalTags の保存に失敗: ${err.message}`);
      return;
    }
  }

  // ---- globalAuthors ----
  if (Array.isArray(parsed.globalAuthors)) {
    try {
      const existing = new Set(current.globalAuthors || []);
      let addedAuthors = 0;
      for (const a of parsed.globalAuthors) {
        if (!existing.has(a)) { existing.add(a); addedAuthors++; }
      }
      await browser.storage.local.set({ globalAuthors: Array.from(existing) });
      log(`👤 globalAuthors: ${addedAuthors} 件追加（合計 ${existing.size} 件）`);
    } catch (err) {
      logError(`globalAuthors の保存に失敗: ${err.message}`);
      return;
    }
  }

  // ---- lastSaveDir ----
  if (parsed.lastSaveDir) {
    try {
      await browser.storage.local.set({ lastSaveDir: parsed.lastSaveDir });
      log(`📁 lastSaveDir: ${parsed.lastSaveDir}`);
    } catch (err) { logError(`lastSaveDir の保存に失敗: ${err.message}`); return; }
  }

  // ---- explorerRootPath ----
  if (parsed.explorerRootPath) {
    try {
      await browser.storage.local.set({ explorerRootPath: parsed.explorerRootPath });
      log(`📁 explorerRootPath: ${parsed.explorerRootPath}`);
    } catch (err) { logError(`explorerRootPath の保存に失敗: ${err.message}`); return; }
  }

  // ---- explorerViewMode ----
  if (parsed.explorerViewMode) {
    try {
      await browser.storage.local.set({ explorerViewMode: parsed.explorerViewMode });
      log(`🖼 explorerViewMode: ${parsed.explorerViewMode}`);
    } catch (err) { logError(`explorerViewMode の保存に失敗: ${err.message}`); return; }
  }

  // ---- explorerStartPriority ----
  if (parsed.explorerStartPriority) {
    try {
      await browser.storage.local.set({ explorerStartPriority: parsed.explorerStartPriority });
      log(`🔢 explorerStartPriority: ${parsed.explorerStartPriority}`);
    } catch (err) { logError(`explorerStartPriority の保存に失敗: ${err.message}`); return; }
  }

  // ---- explorerFolderSort ----
  if (parsed.explorerFolderSort) {
    try {
      await browser.storage.local.set({ explorerFolderSort: parsed.explorerFolderSort });
      log(`🔤 explorerFolderSort: ${parsed.explorerFolderSort}`);
    } catch (err) { logError(`explorerFolderSort の保存に失敗: ${err.message}`); return; }
  }

  // ---- tagSortOrder ----
  if (parsed.tagSortOrder) {
    try {
      await browser.storage.local.set({ tagSortOrder: parsed.tagSortOrder });
      log(`🔤 tagSortOrder: ${parsed.tagSortOrder}`);
    } catch (err) { logError(`tagSortOrder の保存に失敗: ${err.message}`); return; }
  }

  // ---- exportPath / exportAutoSave ----
  if (parsed.exportPath !== undefined) {
    try {
      await browser.storage.local.set({ exportPath: parsed.exportPath });
      log(`📤 exportPath: ${parsed.exportPath || "（未設定）"}`);
    } catch (err) { logError(`exportPath の保存に失敗: ${err.message}`); return; }
  }
  if (parsed.exportAutoSave !== undefined) {
    try {
      await browser.storage.local.set({ exportAutoSave: parsed.exportAutoSave });
      log(`📤 exportAutoSave: ${parsed.exportAutoSave}`);
    } catch (err) { logError(`exportAutoSave の保存に失敗: ${err.message}`); return; }
  }

  // ---- settingsHistoryPageSize (旧キー historyPageSize にも対応) ----
  const importedPageSize = parsed.settingsHistoryPageSize ?? parsed.historyPageSize;
  if (importedPageSize !== undefined) {
    try {
      await browser.storage.local.set({ settingsHistoryPageSize: importedPageSize });
      log(`📄 settingsHistoryPageSize: ${importedPageSize}`);
    } catch (err) { logError(`settingsHistoryPageSize の保存に失敗: ${err.message}`); return; }
  }

  // ---- recentTagDisplayCount / bookmarkDisplayCount ----
  for (const key of ["recentTagDisplayCount", "bookmarkDisplayCount"]) {
    if (parsed[key] !== undefined) {
      try {
        await browser.storage.local.set({ [key]: parsed[key] });
        log(`📄 ${key}: ${parsed[key]}`);
      } catch (err) { logError(`${key} の保存に失敗: ${err.message}`); return; }
    }
  }

  // ---- historyDisplayMode / groupReadDirection ----
  if (parsed.historyDisplayMode) {
    try {
      await browser.storage.local.set({ historyDisplayMode: parsed.historyDisplayMode });
      log(`🖼 historyDisplayMode: ${parsed.historyDisplayMode}`);
    } catch (err) { logError(`historyDisplayMode の保存に失敗: ${err.message}`); return; }
  }
  if (parsed.groupReadDirection) {
    try {
      await browser.storage.local.set({ groupReadDirection: parsed.groupReadDirection });
      log(`↔️ groupReadDirection: ${parsed.groupReadDirection}`);
    } catch (err) { logError(`groupReadDirection の保存に失敗: ${err.message}`); return; }
  }

  // ---- instantSaveEnabled ----
  if (parsed.instantSaveEnabled !== undefined) {
    try {
      await browser.storage.local.set({ instantSaveEnabled: parsed.instantSaveEnabled });
      log(`⚡ instantSaveEnabled: ${parsed.instantSaveEnabled}`);
    } catch (err) { logError(`instantSaveEnabled の保存に失敗: ${err.message}`); return; }
  }
  // ---- minimizeAfterSave ----
  if (parsed.minimizeAfterSave !== undefined) {
    try {
      await browser.storage.local.set({ minimizeAfterSave: parsed.minimizeAfterSave });
      log(`🗕 minimizeAfterSave: ${parsed.minimizeAfterSave}`);
    } catch (err) { logError(`minimizeAfterSave の保存に失敗: ${err.message}`); return; }
  }
  // ---- hoverButtonsTempHidden ----（GROUP-2-a / v1.29.0）
  if (parsed.hoverButtonsTempHidden !== undefined) {
    try {
      await browser.storage.local.set({ hoverButtonsTempHidden: !!parsed.hoverButtonsTempHidden });
      log(`🙈 hoverButtonsTempHidden: ${!!parsed.hoverButtonsTempHidden}`);
    } catch (err) { logError(`hoverButtonsTempHidden の保存に失敗: ${err.message}`); return; }
  }

  // ---- filenameIncludeTag ----
  if (parsed.filenameIncludeTag !== undefined) {
    try {
      await browser.storage.local.set({ filenameIncludeTag: parsed.filenameIncludeTag });
      log(`📝 filenameIncludeTag: ${parsed.filenameIncludeTag}`);
    } catch (err) { logError(`filenameIncludeTag の保存に失敗: ${err.message}`); return; }
  }
  // ---- filenameIncludeSubtag ----
  if (parsed.filenameIncludeSubtag !== undefined) {
    try {
      await browser.storage.local.set({ filenameIncludeSubtag: parsed.filenameIncludeSubtag });
      log(`📝 filenameIncludeSubtag: ${parsed.filenameIncludeSubtag}`);
    } catch (err) { logError(`filenameIncludeSubtag の保存に失敗: ${err.message}`); return; }
  }
  // ---- filenameIncludeAuthor ----
  if (parsed.filenameIncludeAuthor !== undefined) {
    try {
      await browser.storage.local.set({ filenameIncludeAuthor: parsed.filenameIncludeAuthor });
      log(`📝 filenameIncludeAuthor: ${parsed.filenameIncludeAuthor}`);
    } catch (err) { logError(`filenameIncludeAuthor の保存に失敗: ${err.message}`); return; }
  }

  // ---- diffExportEnabled ----
  if (parsed.diffExportEnabled !== undefined) {
    try {
      await browser.storage.local.set({ diffExportEnabled: parsed.diffExportEnabled });
      log(`🔀 diffExportEnabled: ${parsed.diffExportEnabled}`);
    } catch (err) { logError(`diffExportEnabled の保存に失敗: ${err.message}`); return; }
  }
  // ---- exportThumbsEnabled ----（GROUP-26-III / v1.29.1）
  if (parsed.exportThumbsEnabled !== undefined) {
    try {
      await browser.storage.local.set({ exportThumbsEnabled: !!parsed.exportThumbsEnabled });
      log(`🖼 exportThumbsEnabled: ${!!parsed.exportThumbsEnabled}`);
    } catch (err) { logError(`exportThumbsEnabled の保存に失敗: ${err.message}`); return; }
  }
  // ---- lastExportedAt ----
  if (parsed.lastExportedAt !== undefined) {
    try {
      await browser.storage.local.set({ lastExportedAt: parsed.lastExportedAt });
      log(`🕐 lastExportedAt: ${parsed.lastExportedAt}`);
    } catch (err) { logError(`lastExportedAt の保存に失敗: ${err.message}`); return; }
  }

  // ---- recentTags ----
  if (Array.isArray(parsed.recentTags)) {
    try {
      const existingRecent = current.recentTags || [];
      const mergedRecent = [
        ...parsed.recentTags,
        ...existingRecent.filter((t) => !parsed.recentTags.includes(t)),
      ].slice(0, 20);
      await browser.storage.local.set({ recentTags: mergedRecent });
      log(`🕘 recentTags: ${mergedRecent.length} 件`);
    } catch (err) { logError(`recentTags の保存に失敗: ${err.message}`); return; }
  }

  // ---- modalSize ----
  if (parsed.modalSize) {
    try {
      await browser.storage.local.set({ modalSize: parsed.modalSize });
      log(`📐 modalSize: ${parsed.modalSize.width}×${parsed.modalSize.height}`);
    } catch (err) { logError(`modalSize の保存に失敗: ${err.message}`); return; }
  }

  // ---- saveHistory のマージ（id重複除去・savedAt 降順ソート） ----
  // v1.32.1 GROUP-29：従来は `[...newItems, ...existing]` で imported を先頭に置いていた
  // ため、手元に新しい履歴があり古い履歴を import すると古い方が前に来ていた。
  // savedAt 降順でソートして常に「新しい順＝先頭」に統一する。
  if (Array.isArray(parsed.saveHistory)) {
    try {
      const existing = current.saveHistory || [];
      const existingIds = new Set(existing.map((h) => h.id));
      const newItems = parsed.saveHistory.filter((h) => h.id && !existingIds.has(h.id));
      // 旧バックアップに subTags フィールドが残存する場合は tags に統合
      newItems.forEach(h => {
        if (h.subTags?.length) {
          h.tags = [...new Set([...(h.tags || []), ...h.subTags])];
          delete h.subTags;
        }
      });
      const merged = [...newItems, ...existing];
      // v1.32.1：savedAt 降順で並べ替え（新しい順＝先頭、savedAt なしは末尾）
      merged.sort((a, b) => {
        const ta = a && a.savedAt ? new Date(a.savedAt).getTime() : 0;
        const tb = b && b.savedAt ? new Date(b.savedAt).getTime() : 0;
        return tb - ta;
      });
      await _setStorageWithHistoryMirror({ saveHistory: merged });
      log(`🗂 saveHistory: ${newItems.length} 件追加（合計 ${merged.length} 件、savedAt 降順でソート）`);
    } catch (err) { logError(`saveHistory の保存に失敗: ${err.message}`); return; }
  }

  // v1.41.6:tagRecords は廃止（write-only 監査記録、saveHistory に冗長）。
  // 旧版でエクスポートされた JSON に tagRecords が含まれていても無視（ログのみ記録、storage には保存しない）。
  if (parsed.tagRecords && typeof parsed.tagRecords === "object") {
    log(`ℹ️ tagRecords (${Object.keys(parsed.tagRecords).length} 件) は v1.41.6 で廃止されたため取込対象外`);
  }

  // ---- folderBookmarks ----
  if (Array.isArray(parsed.folderBookmarks)) {
    try {
      const existing = current.folderBookmarks || [];
      const existingPaths = new Set(existing.map((b) => b.path));
      const newBms = parsed.folderBookmarks
        .filter((b) => b.path && !existingPaths.has(b.path))
        .map((b) => ({ ...b, id: crypto.randomUUID() }));
      const mergedBms = [...existing, ...newBms];
      await browser.storage.local.set({ folderBookmarks: mergedBms });
      bookmarks = mergedBms;
      log(`⭐ folderBookmarks: ${newBms.length} 件追加（合計 ${mergedBms.length} 件）`);
    } catch (err) { logError(`folderBookmarks の保存に失敗: ${err.message}`); return; }
  }

  // ---- _idbThumbs：IndexedDB サムネイルの差分追加 ----
  if (Array.isArray(parsed._idbThumbs) && parsed._idbThumbs.length > 0) {
    try {
      const res = await browser.runtime.sendMessage({
        type: "IMPORT_IDB_THUMBS",
        thumbs: parsed._idbThumbs,
      });
      if (res?.ok) {
        log(`🖼 IndexedDB サムネイル: ${res.added} 件追加（全 ${parsed._idbThumbs.length} 件中）`);
      } else {
        log(`⚠️ IndexedDB サムネイル復元失敗: ${res?.error || "不明"}`);
      }
    } catch (err) { log(`⚠️ IndexedDB サムネイル復元エラー: ${err.message}`); }
  }

  // 画面を更新
  renderAll();

  const exportedAt = parsed._meta?.exportedAt
    ? new Date(parsed._meta.exportedAt).toLocaleString("ja-JP")
    : "不明";

  log(`✅ インポート完了（バックアップ日時: ${exportedAt}）`);
  log(`   保存先 ${addedDests} 件・タグ ${addedTags} 件を追加しました`);

  // 全般タブの表示をリフレッシュ
  await loadData();
  renderAll();
  setupRootPath();
  setupInstantSave();
  setupFilenameSettings();
  setupDiffExport();
  setupExportThumbsOption();
  // エクスポートパス
  const { exportPath, exportAutoSave } = await browser.storage.local.get(["exportPath", "exportAutoSave"]);
  const pathInput = document.getElementById("export-path-input");
  const autoCheck = document.getElementById("export-auto-save");
  if (pathInput) pathInput.value = exportPath || "";
  if (autoCheck) autoCheck.checked = !!exportAutoSave;
  showStatus("インポートが完了しました ✔");
}

// ----------------------------------------------------------------
// ステータスバー
// ----------------------------------------------------------------
let statusTimer = null;

function showStatus(msg, isError = false) {
  const bar = document.getElementById("status-bar");
  bar.textContent = msg;
  bar.style.color = isError ? "#e74c3c" : "#27ae60";
  bar.classList.remove("hidden");
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => { bar.classList.add("hidden"); bar.style.color = ""; }, isError ? 4000 : 2000);
}

/** 画面中央に大きめのトーストを表示する（エクスポート完了通知用） */
function showCenterToast(msg, isError = false) {
  const existing = document.querySelector(".center-toast");
  if (existing) existing.remove();

  const toast = document.createElement("div");
  toast.className = "center-toast";
  toast.style.cssText = `
    position:fixed; top:50%; left:50%; transform:translate(-50%,-50%);
    background:${isError ? "#e74c3c" : "#2c3e50"};
    color:#fff; padding:18px 32px; border-radius:12px;
    font-size:14px; font-weight:600; line-height:1.6;
    box-shadow:0 8px 32px rgba(0,0,0,.3);
    z-index:99999; text-align:center; max-width:80vw;
    animation:centerToastIn .2s ease;
  `;
  toast.textContent = msg;
  document.body.appendChild(toast);

  // アニメーション用CSS（初回のみ追加）
  if (!document.getElementById("center-toast-style")) {
    const style = document.createElement("style");
    style.id = "center-toast-style";
    style.textContent = `
      @keyframes centerToastIn {
        from { opacity:0; transform:translate(-50%,-55%); }
        to   { opacity:1; transform:translate(-50%,-50%); }
      }
    `;
    document.head.appendChild(style);
  }

  setTimeout(() => {
    toast.style.transition = "opacity .3s";
    toast.style.opacity = "0";
    setTimeout(() => toast.remove(), 320);
  }, 2800);
}

// ----------------------------------------------------------------
// 即保存ボタン設定
// ----------------------------------------------------------------
async function setupInstantSave() {
  const chk = document.getElementById("chk-instant-save");
  if (!chk) return;
  const { instantSaveEnabled } = await browser.storage.local.get("instantSaveEnabled");
  chk.checked = instantSaveEnabled !== false; // デフォルトON
  chk.addEventListener("change", async () => {
    await browser.storage.local.set({ instantSaveEnabled: chk.checked });
  });
}

async function setupMinimizeAfterSave() {
  const chk = document.getElementById("chk-minimize-after-save");
  if (!chk) return;
  const { minimizeAfterSave } = await browser.storage.local.get("minimizeAfterSave");
  chk.checked = !!minimizeAfterSave; // デフォルトOFF
  chk.addEventListener("change", async () => {
    await browser.storage.local.set({ minimizeAfterSave: chk.checked });
  });
}

// GROUP-33-T1 (v1.46.51)：動画タブ。録画上限秒（既定 20・最小 1・上限なし・0.1 刻み・自動クランプ）
// と「変換後に自動で保存ウィンドウを開く」（既定 ON）を storage.local（videoMaxRecSec /
// videoAutoOpenModal）へ保存。content.js / video_convert.js が同キーを読んで挙動を共有する。
async function setupVideoTab() {
  const sec = document.getElementById("video-max-rec-sec");
  const auto = document.getElementById("video-auto-open-modal");
  if (!sec || !auto) return;
  const r = await browser.storage.local.get(["videoMaxRecSec", "videoAutoOpenModal"]);
  sec.value = (typeof r.videoMaxRecSec === "number" && r.videoMaxRecSec >= 1) ? r.videoMaxRecSec : 20;
  auto.checked = r.videoAutoOpenModal !== false; // 既定 ON
  const saveSec = async () => {
    // 自動クランプ：空は既定 20、最小 1（負/0/不正も 1）、0.1 刻みに丸め。エラーにしない
    let n = parseFloat(sec.value);
    if (sec.value.trim() === "") n = 20;
    else if (!Number.isFinite(n) || n < 1) n = 1;
    n = Math.round(n * 10) / 10;
    sec.value = n;
    await browser.storage.local.set({ videoMaxRecSec: n });
  };
  sec.addEventListener("change", saveSec);
  sec.addEventListener("blur", saveSec);
  auto.addEventListener("change", async () => {
    await browser.storage.local.set({ videoAutoOpenModal: auto.checked });
  });
}

// ----------------------------------------------------------------
// 差分エクスポート設定
// ----------------------------------------------------------------
async function setupDiffExport() {
  const chk = document.getElementById("chk-diff-export");
  if (!chk) return;
  const { diffExportEnabled } = await browser.storage.local.get("diffExportEnabled");
  chk.checked = !!diffExportEnabled; // デフォルトOFF
  chk.addEventListener("change", async () => {
    await browser.storage.local.set({ diffExportEnabled: chk.checked });
  });
}

// ----------------------------------------------------------------
// GROUP-26-III (v1.29.1): サムネ埋込オプション設定
// チェックボックス初期化＋ onChange 永続化＋ OFF で削減されるサイズ推定表示
// GROUP-158-fix：見積りをオプトイン化（無条件 setTimeout 発火を撤去）。
// 旧実装は設定画面を開くたび EXPORT_IDB_THUMBS（全サムネ Base64 化、〜350MB）を
// 無条件で発火しておりタブクラッシュの原因になっていたため、ボタン押下時のみ実行する。
// ----------------------------------------------------------------
async function setupExportThumbsOption() {
  const chk  = document.getElementById("chk-export-thumbs");
  const hint = document.getElementById("export-thumbs-size-hint");
  const btn  = document.getElementById("btn-export-thumbs-estimate");
  if (!chk) return;

  const { exportThumbsEnabled } = await browser.storage.local.get("exportThumbsEnabled");
  chk.checked = exportThumbsEnabled !== false; // デフォルト ON（既存挙動維持）
  // importData() 完了後リフレッシュ（:1962 相当）からも本関数が再度呼ばれるため、
  // change リスナーも dataset フラグで二重登録を防止する
  if (chk.dataset.wired !== "1") {
    chk.dataset.wired = "1";
    chk.addEventListener("change", async () => {
      await browser.storage.local.set({ exportThumbsEnabled: chk.checked });
    });
  }

  // importData() 完了後リフレッシュ（:1962 相当）からも本関数が再度呼ばれるため、
  // ボタンの click リスナーは dataset フラグで二重登録を防止する
  if (btn && hint && btn.dataset.wired !== "1") {
    btn.dataset.wired = "1";
    btn.addEventListener("click", () => _runExportThumbsEstimate(btn, hint));
  }
}

// GROUP-158-fix：見積り本体。ボタン押下時のみ実行（無条件 setTimeout を撤去）。
// バックエンドも全件 Base64 化（EXPORT_IDB_THUMBS）ではなく件数・サイズのみの軽量集計（GET_IDB_THUMBS_STATS）に変更。
async function _runExportThumbsEstimate(btn, hint) {
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = "見積り中…";
  hint.textContent = "";
  try {
    const res = await browser.runtime.sendMessage({ type: "GET_IDB_THUMBS_STATS" });
    if (res?.ok && res.count > 0) {
      const approxBytes = res.totalBytes * 4 / 3; // Base64 化での膨張分を概算加算
      const mb = (approxBytes / 1024 / 1024).toFixed(1);
      hint.textContent = `（${res.count} 件、OFF で約 ${mb} MB 削減 ※概算）`;
    } else if (res?.ok) {
      hint.textContent = "（サムネイルはありません）";
    } else {
      hint.textContent = "（見積りに失敗しました）";
    }
  } catch (_) {
    hint.textContent = "（見積りに失敗しました）";
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}

// ----------------------------------------------------------------
// ファイル名設定
// ----------------------------------------------------------------
async function setupFilenameSettings() {
  const chkTag    = document.getElementById("chk-filename-include-tag");
  const chkSubtag = document.getElementById("chk-filename-include-subtag");
  const chkAuthor = document.getElementById("chk-filename-include-author");
  if (!chkTag || !chkSubtag || !chkAuthor) return;

  const { filenameIncludeTag, filenameIncludeSubtag, filenameIncludeAuthor } =
    await browser.storage.local.get(["filenameIncludeTag", "filenameIncludeSubtag", "filenameIncludeAuthor"]);
  chkTag.checked    = !!filenameIncludeTag;    // デフォルトOFF
  chkSubtag.checked = !!filenameIncludeSubtag; // デフォルトOFF
  chkAuthor.checked = !!filenameIncludeAuthor; // デフォルトOFF

  chkTag.addEventListener("change",    async () => { await browser.storage.local.set({ filenameIncludeTag:    chkTag.checked    }); });
  chkSubtag.addEventListener("change", async () => { await browser.storage.local.set({ filenameIncludeSubtag: chkSubtag.checked }); });
  chkAuthor.addEventListener("change", async () => { await browser.storage.local.set({ filenameIncludeAuthor: chkAuthor.checked }); });
}

// ----------------------------------------------------------------
// ③ 初期フォルダ設定
// ----------------------------------------------------------------
async function setupRootPath() {
  const stored = await browser.storage.local.get(["explorerRootPath", "explorerStartPriority"]);
  const input = document.getElementById("root-path-input");
  const rootSaveBtn = document.getElementById("root-path-save");
  input.value = stored.explorerRootPath || "";

  // 未変更なら「設定」ボタンを非活性
  function updateRootSaveBtn() {
    rootSaveBtn.disabled = input.value.trim() === (stored.explorerRootPath || "");
  }
  updateRootSaveBtn();
  input.addEventListener("input", updateRootSaveBtn);

  // 優先度ラジオの初期状態
  const priority = stored.explorerStartPriority || "lastSave";
  const radio = document.querySelector(`input[name="start-priority"][value="${priority}"]`);
  if (radio) radio.checked = true;

  // 優先度変更
  document.querySelectorAll("input[name='start-priority']").forEach((r) => {
    r.addEventListener("change", async () => {
      await browser.runtime.sendMessage({
        type: "SET_EXPLORER_START_PRIORITY",
        priority: r.value,
      });
      showStatus(`開始フォルダの優先順位を変更しました: ${r.value === "lastSave" ? "前回の保存先を優先" : "初期フォルダを優先"}`);
    });
  });

  const rootOpenBtn = document.getElementById("root-path-open");
  function updateRootOpenBtn() {
    rootOpenBtn.disabled = !input.value.trim();
  }
  updateRootOpenBtn();
  rootOpenBtn.addEventListener("click", () => {
    const p = input.value.trim();
    if (p) browser.runtime.sendMessage({ type: "OPEN_EXPLORER", path: p });
  });

  document.getElementById("root-path-save").addEventListener("click", async () => {
    const val = input.value.trim();
    await browser.storage.local.set({ explorerRootPath: val || null });
    rootSaveBtn.disabled = true;
    updateRootOpenBtn();
    showStatus(val ? `初期フォルダを設定しました: ${val}` : "初期フォルダをクリアしました");
  });

  document.getElementById("root-path-clear").addEventListener("click", async () => {
    input.value = "";
    await browser.storage.local.set({ explorerRootPath: null });
    showStatus("初期フォルダをクリアしました");
  });

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") document.getElementById("root-path-save").click();
  });
}

// ----------------------------------------------------------------
// ⑤ ブックマーク管理
// ----------------------------------------------------------------
async function setupBookmarks() {
  renderBookmarks();

  // ---- 追加 ----
  const addPathInput = document.getElementById("bm-add-path");
  document.getElementById("bm-add-btn").addEventListener("click", () => addBookmark());
  addPathInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") addBookmark();
  });
}

function addBookmark() {
  const path = document.getElementById("bm-add-path").value.trim();
  if (!path) return;

  // 重複チェック
  if (bookmarks.some((b) => b.path === path)) {
    showStatus("そのパスはすでにブックマーク済みです");
    return;
  }

  bookmarks.push({
    id:    crypto.randomUUID(),
    path,
    label: "", // ラベルは後からインライン編集
  });

  document.getElementById("bm-add-path").value = "";
  saveBookmarks();
  renderBookmarks();
}

function renderBookmarks() {
  const list = document.getElementById("bm-list");
  list["innerHTML"] = "";

  if (bookmarks.length === 0) {
    list["innerHTML"] = `
      <div class="empty-state" style="padding:16px">
        <span class="emoji" style="font-size:20px">⭐</span>
        まだブックマークがありません。<br>よく使うフォルダを追加してください。
      </div>`;
    return;
  }

  for (let i = 0; i < bookmarks.length; i++) {
    list.appendChild(buildBookmarkItem(bookmarks[i], i));
  }
}

function buildBookmarkItem(bm, index) {
  const item = document.createElement("div");
  item.className = "bm-item";
  item.dataset.id = bm.id;
  item.draggable = true;

  const labelDisplay = bm.label || bm.path.split("\\").pop();

  item["innerHTML"] = `
    <span class="bm-item-drag" title="ドラッグで並び替え">⠿</span>
    <span class="bm-item-icon">⭐</span>
    <div class="bm-item-body">
      <div class="bm-item-label-wrap">
        <span class="bm-item-label"
          title="${escHtml(bm.label || "")}">${escHtml(labelDisplay)}</span>
      </div>
      <div class="bm-item-path" title="${escHtml(bm.path)}">${escHtml(bm.path)}</div>
    </div>
    <div class="bm-item-actions">
      <button class="bm-item-btn edit" title="ラベルを編集">✏️</button>
      <button class="bm-item-btn del delete-guarded"  title="削除">🗑</button>
    </div>`;

  // ---- ラベル編集 ----
  item.querySelector(".edit").addEventListener("click", (e) => {
    e.stopPropagation();
    startBmLabelEdit(item, bm);
  });

  // ---- 削除 ----
  item.querySelector(".del").addEventListener("click", (e) => {
    e.stopPropagation();
    bookmarks = bookmarks.filter((b) => b.id !== bm.id);
    saveBookmarks();
    renderBookmarks();
  });

  // ---- ドラッグ＆ドロップ ----
  item.addEventListener("dragstart", (e) => {
    e.dataTransfer.setData("text/plain", bm.id);
    item.classList.add("dragging");
  });
  item.addEventListener("dragend", () => item.classList.remove("dragging"));
  item.addEventListener("dragover", (e) => {
    e.preventDefault();
    item.classList.add("drag-over");
  });
  item.addEventListener("dragleave", () => item.classList.remove("drag-over"));
  item.addEventListener("drop", (e) => {
    e.preventDefault();
    item.classList.remove("drag-over");
    const fromId = e.dataTransfer.getData("text/plain");
    const fromIdx = bookmarks.findIndex((b) => b.id === fromId);
    const toIdx   = bookmarks.findIndex((b) => b.id === bm.id);
    if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return;
    const [moved] = bookmarks.splice(fromIdx, 1);
    bookmarks.splice(toIdx, 0, moved);
    saveBookmarks();
    renderBookmarks();
  });

  return item;
}

function startBmLabelEdit(item, bm) {
  const wrap = item.querySelector(".bm-item-label-wrap");
  wrap["innerHTML"] = `
    <input class="bm-item-label-input" type="text"
      value="${escHtml(bm.label || "")}"
      placeholder="ラベルを入力（省略可）" />`;
  const input = wrap.querySelector("input");
  input.focus(); input.select();

  function commit() {
    const b = bookmarks.find((x) => x.id === bm.id);
    if (b) b.label = input.value.trim();
    saveBookmarks();
    renderBookmarks();
  }
  input.addEventListener("blur", commit);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter")  { e.preventDefault(); commit(); }
    if (e.key === "Escape") { renderBookmarks(); }
  });
}

async function saveBookmarks() {
  await browser.runtime.sendMessage({ type: "SET_BOOKMARKS", data: bookmarks });
  showStatus("ブックマークを保存しました ✔");
}

// ----------------------------------------------------------------
// 動作ログ
// GROUP-173：「簡易」「詳細」のタブ。簡易は simple: true の行だけ、詳細は全部の行を出す。
//   設定画面を開いたときは毎回「簡易」から始め、選んだタブは覚えない（設計書類 16 §5）。
// ----------------------------------------------------------------
let _logTab = "simple";                              // "simple" | "detail"
let _logRenderGen = 0;                               // 読み直しが重なったとき、古い結果で描かないための番号
const LOG_TAB_MAX = { simple: 200, detail: 400 };    // background.js の LOG_MAX（それぞれ 200 件）に合わせる

async function setupLogs() {
  for (const btn of document.querySelectorAll(".log-tab[data-log-tab]")) {
    btn.addEventListener("click", () => {
      if (_logTab === btn.dataset.logTab) return;
      _logTab = btn.dataset.logTab;
      renderLogs();
    });
  }

  await renderLogs();

  document.getElementById("btn-log-refresh").addEventListener("click", renderLogs);

  document.getElementById("btn-log-clear").addEventListener("click", async () => {
    if (!confirm("動作ログ（簡易と詳細の両方）をすべて削除しますか？")) return;
    await browser.runtime.sendMessage({ type: "CLEAR_LOGS" });
    await renderLogs();
    showStatus("ログをクリアしました");
  });
}

async function renderLogs() {
  const gen = ++_logRenderGen;
  const tab = _logTab;
  for (const btn of document.querySelectorAll(".log-tab[data-log-tab]")) {
    const on = btn.dataset.logTab === tab;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-selected", on ? "true" : "false");
  }

  const { logs } = await browser.runtime.sendMessage({ type: "GET_LOGS" });
  if (gen !== _logRenderGen) return;   // 待つ間にタブの切り替えや読み直しがあった

  const list = document.getElementById("log-list");
  list["innerHTML"] = "";
  const all = Array.isArray(logs) ? logs : [];
  const shown = tab === "simple" ? all.filter((e) => e && e.simple === true) : all;
  const title = document.getElementById("log-toolbar-title");
  if (title) title.textContent = `🗒 ${shown.length} 件を表示（最大 ${LOG_TAB_MAX[tab]} 件）`;

  if (shown.length === 0) {
    let msg = "ログがありません";
    if (tab === "simple" && all.length > 0) {
      // この版より前に書いた行には simple が無い（この版に上げた直後は、簡易のタブが空になる）
      msg = all.some((e) => e && !("simple" in e))
        ? "簡易に出す行はまだありません（前の版の行は「詳細」にあります）"
        : "簡易に出す行はまだありません";
    }
    list["innerHTML"] = `<div class="log-empty">${escHtml(msg)}</div>`;
    return;
  }

  for (const entry of shown) {
    const div = document.createElement("div");
    div.className = "log-entry";

    // 時刻を短縮表示（日本時間）
    const t = new Date(entry.time).toLocaleTimeString("ja-JP", {
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    const date = new Date(entry.time).toLocaleDateString("ja-JP", {
      month: "2-digit", day: "2-digit",
    });

    div["innerHTML"] = `
      <span class="log-time">${escHtml(date)} ${escHtml(t)}</span>
      <span class="log-level ${escHtml(entry.level)}">${escHtml(entry.level)}</span>
      <span class="log-msg">${escHtml(entry.message)}${
        entry.detail ? `<br><span class="log-detail">${escHtml(String(entry.detail))}</span>` : ""
      }</span>`;

    list.appendChild(div);
  }
}

// ----------------------------------------------------------------
// ユーティリティ
// ----------------------------------------------------------------
function escHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ----------------------------------------------------------------
// 保存履歴タブ
// ----------------------------------------------------------------
let _historyData = [];

// v1.46.14 Phase C-3：HISTORY_ENTRY_* listener から呼ばれる setter。
// 別 context（modal 等）が saveHistory を変更したときに、受信側 settings.js の
// _historyData を fresh に置換し、renderHistoryGrid で全件再描画。
// 真の entry レベル DOM 部分更新は Phase C-3-opt で対応予定。
function _phaseC3SetHistoryData(fresh) {
  _historyData = fresh;
  _currentFilteredHistory = null; // 絞り込み再適用は renderHistoryGrid 側で
  if (typeof renderHistoryGrid === "function") {
    try { renderHistoryGrid(); } catch (err) { console.warn("[Phase C-3] renderHistoryGrid 失敗", err); }
  }
}
// v1.46.41 GROUP-118：cross-context 差分 refresh。upsertEntries を Map upsert、removeIds を除去し、
// savedAt 降順ソート（_readSaveHistory 移送済と同順）で全件 read と同一順序の _historyData に再構成。
// これにより renderHistoryGrid 挙動は全件 read と不変。
function _phaseC3PatchHistoryData(upsertEntries, removeIds) {
  const byId = new Map((_historyData || []).filter(e => e && e.id).map(e => [e.id, e]));
  for (const e of (upsertEntries || [])) if (e && e.id) byId.set(e.id, e);
  // GROUP-142 音声残留対策：クロスコンテキスト削除（別画面で削除→本画面へ通知）は
  // _patchSaveHistory を通らずここへ来る。データ削除のもう一つの choke point として音声を葬る
  for (const id of (removeIds || [])) _releaseHistAudio(id);
  for (const id of (removeIds || [])) byId.delete(id);
  const arr = Array.from(byId.values());
  arr.sort((a, b) => {
    const ta = a && a.savedAt ? new Date(a.savedAt).getTime() : 0;
    const tb = b && b.savedAt ? new Date(b.savedAt).getTime() : 0;
    return tb - ta;
  });
  _historyData = arr;
  _currentFilteredHistory = null;
  if (typeof renderHistoryGrid === "function") {
    try { renderHistoryGrid(); } catch (err) { console.warn("[Phase C-3] renderHistoryGrid 失敗", err); }
  }
}
let _currentFilteredHistory = null; // 絞り込み中はフィルター後配列、なしは null
// 絞り込みチップ（v1.21.1 でチップ化）
// - 正規化方針：タグ・権利者ともに chips は lower-case 済みで保持
// - `_histFilterTag` / `_histAuthorFilter` は既存呼び出しコード向けの shadow（join 表示用）
// ※権利者名にスペースを含むケースがあり join で壊れるため、フィルタ判定は必ず chips 配列側を参照する
let _histFilterTagChips    = [];
let _histFilterAuthorChips = [];
let _histFilterTag = "";
let _histFilterMode = "or"; // "or" | "and"
// v1.46.10 GROUP-21-a：ファイル名絞り込み（部分一致、case insensitive）
let _histFilenameFilter = "";
let _histScrollPos = 0; // 絞り込みなし時のスクロール位置
let _histPage     = 0;   // 現在ページ（0始まり）
let _histPageSize = 100; // 1ページの表示件数
let _histSelected  = new Set();

/** 保存履歴表示モードの設定 */
async function setupDisplayCounts() {
  const { recentTagDisplayCount, bookmarkDisplayCount } = await browser.storage.local.get(["recentTagDisplayCount", "bookmarkDisplayCount"]);
  const rcSel = document.getElementById("recent-tag-count-select");
  const bmSel = document.getElementById("bookmark-count-select");
  if (rcSel) {
    rcSel.value = String(recentTagDisplayCount || 20);
    rcSel.addEventListener("change", () => {
      browser.storage.local.set({ recentTagDisplayCount: Number(rcSel.value) });
    });
  }
  if (bmSel) {
    bmSel.value = String(bookmarkDisplayCount || 20);
    bmSel.addEventListener("change", () => {
      browser.storage.local.set({ bookmarkDisplayCount: Number(bmSel.value) });
    });
  }
}

async function setupHistoryDisplayMode() {
  const { historyDisplayMode } = await browser.storage.local.get("historyDisplayMode");
  const mode = historyDisplayMode || "normal";
  const radio = document.querySelector(`input[name="history-display-mode"][value="${mode}"]`);
  if (radio) radio.checked = true;

  document.querySelectorAll('input[name="history-display-mode"]').forEach(r => {
    r.addEventListener("change", async () => {
      await browser.storage.local.set({ historyDisplayMode: r.value });
      renderHistoryGrid();
    });
  });

  // 読み進める方向（デフォルト: rtl）
  const { groupReadDirection } = await browser.storage.local.get("groupReadDirection");
  const dir = groupReadDirection || "rtl";
  const dirRadio = document.querySelector(`input[name="group-read-direction"][value="${dir}"]`);
  if (dirRadio) dirRadio.checked = true;

  document.querySelectorAll('input[name="group-read-direction"]').forEach(r => {
    r.addEventListener("change", async () => {
      await browser.storage.local.set({ groupReadDirection: r.value });
    });
  });
}

/**
 * 文字列正規化（v1.21.3）
 * サジェストのマッチで使用：
 * - NFKC で半角カナ→全角カナ・全角英数→半角英数を統一
 * - カタカナ → ひらがな（U+30A1〜U+30F6 を -0x60 シフト）
 * - 小文字化
 * これにより「アサ」「あさ」「ｱｻ」「Asa」「ＡＳＡ」が同一視される。
 */
function _normalizeForMatch(s) {
  if (!s) return "";
  let t = String(s).normalize("NFKC").toLowerCase();
  let out = "";
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    // カタカナ U+30A1..U+30F6 → ひらがな U+3041..U+3096
    if (c >= 0x30a1 && c <= 0x30f6) {
      out += String.fromCharCode(c - 0x60);
    } else {
      out += t[i];
    }
  }
  return out;
}

/**
 * v1.46.27 GROUP-100：サジェスト用 ArrowUp / ArrowDown 共通ヘルパ
 * - サジェスト表示中に上下キーで active 項目を移動（wrap あり）
 * - pickActive() で確定対象を取得（Enter 処理は各 site が既存ロジックで実施、active あれば優先）
 * - reset() でハイライト解除（hide 時に呼ぶ）
 * @param {Object} opt
 * @param {HTMLElement} opt.input - キー入力を受ける input 要素
 * @param {Function} opt.getItems - サジェスト項目の NodeList/配列を返す関数
 * @param {Function} opt.isVisible - サジェストが表示中か返す関数（bool）
 * @param {string} [opt.activeClass="active"] - active 項目に付与する class 名
 * @returns {{pickActive: Function, reset: Function, setActive: Function}}
 */
function _setupSuggestKbdNav({ input, getItems, isVisible, activeClass = "active" }) {
  let activeIdx = -1;
  function clearActive() {
    const items = getItems();
    if (!items) return;
    for (const el of items) el.classList.remove(activeClass);
  }
  function setActive(idx) {
    const items = getItems();
    if (!items || !items.length) { activeIdx = -1; return; }
    const n = items.length;
    if (idx < 0) idx = n - 1;
    if (idx >= n) idx = 0;
    clearActive();
    items[idx].classList.add(activeClass);
    activeIdx = idx;
    if (items[idx].scrollIntoView) items[idx].scrollIntoView({ block: "nearest" });
  }
  function pickActive() {
    const items = getItems();
    if (!items || activeIdx < 0 || activeIdx >= items.length) return null;
    return items[activeIdx];
  }
  function reset() {
    clearActive();
    activeIdx = -1;
  }
  input.addEventListener("keydown", (e) => {
    if (!isVisible()) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      setActive(activeIdx + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      setActive(activeIdx - 1);
    }
  });
  return { pickActive, reset, setActive };
}

/**
 * 履歴絞り込みチップ入力コントローラ（v1.21.1）
 * タグ絞り込み / 権利者絞り込みで共通利用。
 *
 * 挙動：
 * - Enter / カンマでチップ確定（スペース確定は commitOnSpace=true のときのみ有効）
 * - 入力欄フォーカス時・入力時に候補サジェストを表示（1文字目から発火、上限8件）
 * - サジェスト項目のクリックで即チップ化し、続けて選べるよう再表示
 * - ✕ボタン / Backspace（入力空のとき）でチップ削除
 * - クリアボタンで全チップ一括削除
 */
function _setupHistChipInput({
  wrapId, inputId, suggestId, clearBtnId,
  chipClass,        // "" or "author"
  commitOnSpace,    // bool
  getSuggestions,   // async () => string[]
  getChips,         // () => string[]
  setChips,         // (string[]) => void
}) {
  const wrap    = document.getElementById(wrapId);
  const input   = document.getElementById(inputId);
  const suggest = document.getElementById(suggestId);
  const clear   = document.getElementById(clearBtnId);
  if (!wrap || !input || !suggest) return;

  function renderChips() {
    Array.from(wrap.querySelectorAll(".hist-chip")).forEach(c => c.remove());
    const chips = getChips();
    chips.forEach(chip => {
      const span = document.createElement("span");
      span.className = "hist-chip" + (chipClass ? " " + chipClass : "");
      span.textContent = chip;
      const btn = document.createElement("button");
      btn.textContent = "×";
      btn.title = "削除";
      btn.tabIndex = -1; // v1.46.10 GROUP-22-tab：Tab で chip × を skip して次の入力欄へ
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        setChips(getChips().filter(c => c !== chip));
        renderChips();
      });
      span.appendChild(btn);
      wrap.insertBefore(span, input);
    });
    if (clear) clear.style.display = chips.length ? "" : "none";
  }

  function commitInput() {
    const raw = input.value.trim();
    if (!raw) return false;
    const normalized = raw.toLowerCase();
    const chips = getChips();
    if (!chips.includes(normalized)) {
      setChips([...chips, normalized]);
      renderChips();
    }
    input.value = "";
    hideSuggest();
    return true;
  }

  async function showSuggest() {
    const qRaw = input.value.trim();
    // v1.21.2: 未入力時はサジェスト非表示（従来は全件古い順 8 件を固定表示していたが意味が薄い）
    if (!qRaw) { hideSuggest(); return; }
    // v1.21.3: かな/カナ・半角/全角を無視して比較
    const qNorm = _normalizeForMatch(qRaw);
    const src = (await getSuggestions()) || [];
    const chips = getChips();
    // v1.21.2: 前方一致（startsWith）に変更。部分一致だと候補が広くなりすぎるため
    // v1.21.3: 比較は _normalizeForMatch を介して行う
    const matches = src
      .filter(v => _normalizeForMatch(v).startsWith(qNorm))
      .filter(v => !chips.includes(v.toLowerCase()))
      .slice(0, 8);
    if (!matches.length) { hideSuggest(); return; }
    suggest.innerHTML = matches.map(v =>
      `<div class="hist-sug-item" data-val="${escHtml(v)}">${escHtml(v)}</div>`
    ).join("");
    suggest.classList.add("visible");
    suggest.querySelectorAll(".hist-sug-item").forEach(el => {
      el.addEventListener("mousedown", (e) => {
        e.preventDefault();
        input.value = el.dataset.val;
        commitInput();
        input.focus();
        showSuggest();  // 続けて選択できるよう再表示
      });
    });
  }

  function hideSuggest() {
    suggest.classList.remove("visible");
    suggest.innerHTML = "";
  }

  input.addEventListener("input", () => showSuggest());
  input.addEventListener("focus", () => {
    wrap.classList.add("focused");
    showSuggest();
  });
  input.addEventListener("blur", () => {
    wrap.classList.remove("focused");
    setTimeout(hideSuggest, 150);
  });
  // v1.46.27 GROUP-100：上下キー active 移動
  const _nav = _setupSuggestKbdNav({
    input,
    getItems: () => suggest.querySelectorAll(".hist-sug-item"),
    isVisible: () => suggest.classList.contains("visible"),
  });
  function commitFromActive() {
    const active = _nav.pickActive();
    if (!active || !suggest.classList.contains("visible")) return false;
    const val = active.dataset.val;
    if (!val) return false;
    const chips = getChips();
    const normalized = val.toLowerCase();
    if (!chips.includes(normalized)) {
      setChips([...chips, normalized]);
      renderChips();
    }
    input.value = "";
    _nav.reset();
    hideSuggest();
    return true;
  }
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === ",") {
      // v1.46.27 GROUP-100：active があれば優先
      if (commitFromActive()) { e.preventDefault(); return; }
      if (input.value.trim()) {
        e.preventDefault();
        commitInput();
      }
    } else if (e.key === " " && commitOnSpace) {
      if (commitFromActive()) { e.preventDefault(); return; }
      if (input.value.trim()) {
        e.preventDefault();
        commitInput();
      }
    } else if (e.key === "Backspace" && !input.value) {
      const chips = getChips();
      if (chips.length) {
        setChips(chips.slice(0, -1));
        renderChips();
      }
    } else if (e.key === "Escape") {
      hideSuggest();
      _nav.reset();
      input.blur();
    }
  });

  if (clear) {
    clear.addEventListener("click", () => {
      setChips([]);
      renderChips();
      input.focus();
    });
  }

  wrap.addEventListener("click", (e) => {
    if (e.target.closest(".hist-chip") || e.target.closest(".hist-chip-suggest")) return;
    input.focus();
  });

  // 初期描画
  renderChips();
}

// @spec 設計書類/画面別/01_設定画面_保存履歴タブ_詳細.md
function setupHistoryTab() {
  // 絞り込み入力（v1.21.1 でチップ化）
  const filterInput = document.getElementById("hist-filter");
  const filterClear = document.getElementById("hist-filter-clear");
  const selectAllBtn = document.getElementById("hist-select-all");

  function updateSelectAllBtn() {
    // 何らかの絞り込みが有効な場合のみ活性化
    selectAllBtn.disabled =
      _histFilterTagChips.length === 0 &&
      _histFilterAuthorChips.length === 0 &&
      !_histSourceFilter &&
      _histFormatFilter === "all" &&
      !_histFavFilter && // v1.37.0 GROUP-36-fav-filter
      !_histFilenameFilter; // v1.46.10 GROUP-21-a
  }
  _updateSelectAllBtn = updateSelectAllBtn; // グローバル参照を更新

  const filterModeSelect = document.getElementById("hist-filter-mode");
  if (filterModeSelect) {
    filterModeSelect.addEventListener("change", () => {
      _histFilterMode = filterModeSelect.value;
      // v1.46.8 GROUP-67：永続化（次回起動時に bfcache でなく storage 由来の値を反映）
      browser.storage.local.set({ histFilterMode: _histFilterMode }).catch(() => {});
      _histPage = 0;
      if (_histFilterTagChips.length || _histFilterAuthorChips.length) renderHistoryGrid();
    });
  }

  // v1.46.10 GROUP-21-a：ファイル名絞り込み input の input event + clear button
  const filenameFilterInput = document.getElementById("hist-filename-filter");
  const filenameFilterClear = document.getElementById("hist-filename-filter-clear");
  if (filenameFilterInput) {
    filenameFilterInput.addEventListener("input", () => {
      _histFilenameFilter = filenameFilterInput.value || "";
      browser.storage.local.set({ histFilenameFilter: _histFilenameFilter }).catch(() => {});
      if (filenameFilterClear) filenameFilterClear.style.display = _histFilenameFilter ? "" : "none";
      _histPage = 0;
      updateSelectAllBtn();
      renderHistoryGrid();
    });
  }
  if (filenameFilterClear) {
    filenameFilterClear.addEventListener("click", () => {
      _histFilenameFilter = "";
      if (filenameFilterInput) filenameFilterInput.value = "";
      browser.storage.local.set({ histFilenameFilter: "" }).catch(() => {});
      filenameFilterClear.style.display = "none";
      _histPage = 0;
      updateSelectAllBtn();
      renderHistoryGrid();
    });
  }

  // タグ絞り込みチップ
  _setupHistChipInput({
    wrapId: "hist-filter-wrap",
    inputId: "hist-filter",
    suggestId: "hist-filter-suggest",
    clearBtnId: "hist-filter-clear",
    chipClass: "",
    commitOnSpace: true, // スペース区切りで即チップ化（v1.19.1 以前の仕様を踏襲）
    getSuggestions: async () => {
      const { globalTags } = await browser.storage.local.get("globalTags");
      return globalTags || [];
    },
    getChips: () => _histFilterTagChips,
    setChips: (chips) => {
      const prevLen = _histFilterTagChips.length;
      _histFilterTagChips = chips;
      _histFilterTag = chips.join(" "); // shadow（表示互換のため保持、判定には使わない）
      _histPage = 0;
      updateSelectAllBtn();
      if (prevLen === 0 && chips.length > 0) {
        const grid = document.getElementById("hist-grid");
        _histScrollPos = grid?.scrollTop ?? 0;
      }
      renderHistoryGrid();
    },
  });

  // 権利者絞り込みチップ
  _setupHistChipInput({
    wrapId: "hist-author-filter-wrap",
    inputId: "hist-author-filter",
    suggestId: "hist-author-filter-suggest",
    clearBtnId: "hist-author-filter-clear",
    chipClass: "author",
    commitOnSpace: false, // 権利者名はスペースを含むことがあるため、スペース確定を無効化
    getSuggestions: async () => {
      const { globalAuthors } = await browser.storage.local.get("globalAuthors");
      return globalAuthors || [];
    },
    getChips: () => _histFilterAuthorChips,
    setChips: (chips) => {
      _histFilterAuthorChips = chips;
      _histAuthorFilter = chips.join(" "); // shadow（表示互換のため保持）
      _histPage = 0;
      updateSelectAllBtn();
      renderHistoryGrid();
    },
  });

  // 互換：既存の filterClear は setupHistChipInput 側でバインド済み
  void filterInput; void filterClear;

  // 件数セレクト
  const pageSizeSelect = document.getElementById("hist-page-size-select");
  if (pageSizeSelect) {
    pageSizeSelect.addEventListener("change", () => {
      _histPageSize = parseInt(pageSizeSelect.value);
      _histPage = 0;
      browser.storage.local.set({ settingsHistoryPageSize: _histPageSize }).catch(() => {});
      renderHistoryGrid();
    });
  }

  // 全選択（絞り込み中の全件）
  selectAllBtn.addEventListener("click", () => {
    // v1.33.2：updateSelectAllBtn の 4 種フィルタ判定と条件を揃える（形式フィルタ漏れを修正）
    // v1.46.10 GROUP-21-a：filename filter も判定対象に追加
    if (
      _histFilterTagChips.length === 0 &&
      _histFilterAuthorChips.length === 0 &&
      !_histSourceFilter &&
      _histFormatFilter === "all" &&
      !_histFavFilter &&
      !_histFilenameFilter
    ) return;
    const filtered = _historyData.filter(e => _entryMatchesCurrentFilter(e));
    filtered.forEach(e => _histSelected.add(e.id));
    document.getElementById("hist-deselect-all").disabled = _histSelected.size === 0;
    document.getElementById("hist-delete-selected").disabled = _histSelected.size === 0;
    document.getElementById("hist-add-tag-selected").disabled = _histSelected.size === 0;
    document.getElementById("hist-add-author-selected").disabled = _histSelected.size === 0;
    document.getElementById("hist-replace-selected").disabled = _histSelected.size === 0;
    document.getElementById("hist-remove-selected").disabled = _histSelected.size === 0;
    document.getElementById("hist-group-selected").disabled = _histSelected.size < 2;
    document.getElementById("hist-ungroup-selected").disabled = _histSelected.size === 0;
    document.getElementById("hist-sync-global-tags").disabled = _histSelected.size === 0;
    _updateAudioToggleSelectedBtn();
    _updateFavBulkButtons();
    renderHistoryGrid();
  });

  // v1.37.0 GROUP-38：処理中モーダル（一括操作中の二重押下防止＋進行表示）
  // v1.38.0：お気に入り画像プレビュー＋完了状態対応（）
  // v1.38.1：完了時の auto-close を削除（閉じる操作は明示操作専用）
  // // ライフサイクル：
  // showBusyModal(msg, sub)  → 表示開始（spinner＋お気に入りプレビュー）
  // completeBusyModal(doneMsg) → 「✅ 完了」へ遷移、閉じるボタン表示。**閉じるのは明示操作専用**
  // hideBusyModal()           → 完了状態なら no-op、それ以外は即時非表示（エラー経路向け）
  // // 標準パターン（処理ハンドラ）：
  // showBusyModal("処理中…", `${n} 件`);
  // try {
  // // ... 重い処理
  // completeBusyModal("完了");
  // } finally { hideBusyModal(); }   // 完了済なら no-op、エラーなら即閉じ
  let _busyState = "hidden"; // hidden / busy / done
  let _busyPreviewToken = 0; // 古いプレビュー fetch を破棄するためのトークン

  // v1.38.0：お気に入りからランダム 1 件選び、なければ全保存履歴からランダム。サムネ取得＋プレビュー表示
  // v1.39.0 GROUP-40-caption：表示画像のソース（favorite or 全保存履歴）に応じてキャプションも切替
  async function _loadBusyPreview(token) {
    try {
      const list = (_historyData || []).filter(e => e?.thumbId);
      if (list.length === 0) return;
      const favs = list.filter(e => !!e.favorite);
      const isFavSource = favs.length > 0;
      const pool = isFavSource ? favs : list;
      const pick = pool[Math.floor(Math.random() * pool.length)];
      const r = await browser.runtime.sendMessage({ type: "GET_THUMB_DATA_URL", thumbId: pick.thumbId });
      // この間に showBusyModal が再度呼ばれていれば、古いトークンは破棄
      if (token !== _busyPreviewToken) return;
      if (_busyState !== "busy" && _busyState !== "done") return;
      if (r?.dataUrl) {
        const img = document.getElementById("busy-modal-preview");
        const caption = document.getElementById("busy-modal-caption");
        if (img) {
          img.src = r.dataUrl;
          img.style.display = "block";
        }
        if (caption) {
          caption.textContent = isFavSource
            ? "処理待ちの間お気に入りからランダムに表示しています"
            : "処理待ちの間ランダムな画像を表示しています";
          caption.style.display = "block";
        }
      }
    } catch (_) { /* プレビュー失敗は致命的ではないので握りつぶす */ }
  }

  function showBusyModal(message, sub) {
    const overlay = document.getElementById("busy-modal-overlay");
    if (!overlay) return;
    // v1.38.1：完了状態が残っているなら強制クリア（連続発火時に古いモーダルが居座らないよう）
    _busyForceHide();
    _busyState = "busy";
    const token = ++_busyPreviewToken;
    // 各要素の状態リセット
    const msg = document.getElementById("busy-modal-message");
    const subEl = document.getElementById("busy-modal-sub");
    const spinner = document.getElementById("busy-modal-spinner");
    const icon = document.getElementById("busy-modal-icon");
    const closeBtn = document.getElementById("busy-modal-close");
    const preview = document.getElementById("busy-modal-preview");
    const caption = document.getElementById("busy-modal-caption");
    if (msg) msg.textContent = message || "処理中…";
    if (subEl) subEl.textContent = sub || "";
    // v1.39.0 GROUP-40-spinner-inline：スピナーは flex item として inline 表示
    if (spinner) spinner.style.display = "block";
    if (icon) icon.style.display = "none";
    if (closeBtn) closeBtn.style.display = "none";
    if (preview) { preview.style.display = "none"; preview.removeAttribute("src"); }
    if (caption) { caption.style.display = "none"; caption.textContent = ""; }
    overlay.dataset.shown = "1";
    overlay.style.display = "flex";
    // プレビュー画像取得は非同期で進行
    _loadBusyPreview(token);
  }

  // v1.38.1：完了時はプレビュー画像を眺める時間を確保するため auto-close せず、
  // 閉じるボタン押下まで残す（明示操作専用）
  // v1.39.0 GROUP-40：スピナーが居た位置で ✅ アイコンに置換、閉じるボタンは同じ行の右へ。
  // doneMessage には ✅ を含めない（インライン icon と二重になるため）
  function completeBusyModal(doneMessage) {
    if (_busyState === "hidden") return; // showBusyModal なしで呼ばれた場合は無視
    _busyState = "done";
    const msg = document.getElementById("busy-modal-message");
    const subEl = document.getElementById("busy-modal-sub");
    const spinner = document.getElementById("busy-modal-spinner");
    const icon = document.getElementById("busy-modal-icon");
    const closeBtn = document.getElementById("busy-modal-close");
    if (spinner) spinner.style.display = "none";
    if (icon) icon.style.display = "block";
    if (msg) msg.textContent = doneMessage || "完了";
    if (subEl) subEl.textContent = "";
    if (closeBtn) {
      closeBtn.style.display = "inline-block";
      closeBtn.onclick = () => { _busyForceHide(); };
    }
  }

  function _busyForceHide() {
    const overlay = document.getElementById("busy-modal-overlay");
    if (!overlay) return;
    _busyState = "hidden";
    overlay.dataset.shown = "0";
    overlay.style.display = "none";
  }

  function hideBusyModal() {
    // 完了状態なら閉じる責務を auto-close / 閉じるボタンに委譲（no-op）
    if (_busyState === "done") return;
    _busyForceHide();
  }

  // v1.46.7 GROUP-54-bulk-audio-busy fix：
  // setupHistoryTab スコープ外の top-level 関数（例：_toggleAudioSelected at line 4612）から
  // 呼ばれた際に ReferenceError にならないよう、showBusyModal / completeBusyModal /
  // hideBusyModal を window 経由で exposure。setupHistoryTab 内では従来通り local scope で解決。
  window.showBusyModal     = showBusyModal;
  window.completeBusyModal = completeBusyModal;
  window.hideBusyModal     = hideBusyModal;

  // v1.35.0 GROUP-35-perf-B：選択クリア＋一括ボタン無効化を一箇所に集約。
  // グループ化／解除でも再利用、renderHistoryGrid を経由しない軽量経路を提供。
  function _clearSelectionAndDisableBulkButtons() {
    document.querySelectorAll(".hist-card.selected").forEach(card => {
      card.classList.remove("selected");
      const cb = card.querySelector(".hist-select-box");
      if (cb) cb.checked = false;
    });
    const ids = [
      "hist-deselect-all", "hist-add-tag-selected", "hist-add-author-selected",
      "hist-replace-selected", "hist-remove-selected", "hist-sync-global-tags",
      "hist-group-selected", "hist-ungroup-selected", "hist-delete-selected",
      "hist-fav-add-selected", "hist-fav-remove-selected",
    ];
    for (const id of ids) {
      const el = document.getElementById(id);
      if (el) el.disabled = true;
    }
    _updateAudioToggleSelectedBtn();
  }

  // 選択削除
  document.getElementById("hist-deselect-all").addEventListener("click", () => {
    _histSelected.clear();
    _clearSelectionAndDisableBulkButtons();
    // 選択チェックボックスのみ整合させればよく、カード DOM 再生成は不要
  });

  // v1.33.0 GROUP-32-b：選択した履歴の音声を一括 ON/OFF
  document.getElementById("hist-audio-toggle-selected").addEventListener("click", async () => {
    await _toggleAudioSelected();
  });

  // v1.37.0 GROUP-36-fav-bulk：選択した履歴を一括でお気に入り追加
  document.getElementById("hist-fav-add-selected").addEventListener("click", async () => {
    if (!_histSelected.size) return;
    const ids = [..._histSelected];
    showBusyModal("お気に入り追加中…", `${ids.length} 件`);
    try {
      const changed = await _setBulkFavorite(ids, true);
      showStatus(`${changed} 件をお気に入りに追加しました`);
      completeBusyModal(`${changed} 件をお気に入りに追加しました`);
    } finally { hideBusyModal(); }
  });

  // v1.37.0 GROUP-36-fav-bulk：選択した履歴のお気に入りを一括解除
  document.getElementById("hist-fav-remove-selected").addEventListener("click", async () => {
    if (!_histSelected.size) return;
    const ids = [..._histSelected];
    showBusyModal("お気に入り解除中…", `${ids.length} 件`);
    try {
      const changed = await _setBulkFavorite(ids, false);
      showStatus(`${changed} 件のお気に入りを解除しました`);
      completeBusyModal(`${changed} 件のお気に入りを解除しました`);
    } finally { hideBusyModal(); }
  });

  document.getElementById("hist-delete-selected").addEventListener("click", async () => {
    if (!_histSelected.size) return;
    const n = _histSelected.size;
    if (!confirm(`選択した ${n} 件を削除しますか？`)) return;
    showBusyModal("削除中…", `${n} 件`);
    try {
      // v1.46.40 GROUP-118：全件 read/clear+put をやめ、選択 id のみ差分削除（store.delete）。
      const removedIds = [..._histSelected];
      await _patchSaveHistory({ delete: removedIds });
      if (Array.isArray(_historyData)) _historyData = _historyData.filter(e => !_histSelected.has(e.id));
      _histSelected.clear();
      await renderHistoryTab();
      completeBusyModal(`${n} 件削除しました`);
    } finally { hideBusyModal(); }
  });

  // 全件削除
  // 連続保存グループ化
  // v1.35.0 GROUP-35-perf-B：表示モード判定のヘルパー
  function _isHistoryGroupMode() {
    const r = document.querySelector('input[name="history-display-mode"]:checked');
    return r ? r.value === "group" : false;
  }

  document.getElementById("hist-ungroup-selected").addEventListener("click", async () => {
    if (_histSelected.size < 1) return;
    const ids = [..._histSelected];
    // v1.37.0 GROUP-38：処理中モーダル＋先行で選択を視覚クリア
    showBusyModal("グループ解除中…", `${ids.length} 件`);
    try {
      // v1.46.40 GROUP-118：全件 read/clear+put をやめ、in-memory _historyData の対象 entry を更新して差分 put。
      const targets = (_historyData || []).filter(e => ids.includes(e.id) && e.sessionId);
      if (targets.length === 0) { showStatus("グループに属する履歴が選択されていません", true); return; }

      // v1.36.0 GROUP-35-perf-B-2：差分更新で参照する旧 sessionId を取得（更新前に確保）
      const prevSessionIds = targets.map(e => e.sessionId);
      const targetIds = targets.map(e => e.id);

      targets.forEach(entry => {
        entry.sessionId    = null;
        entry.sessionIndex = null;
      });

      await _patchSaveHistory({ put: targets });
      _histSelected.clear();
      // v1.35.0 GROUP-35-perf-B：通常表示モードはカード描画に影響しないので軽量更新
      // v1.36.0 GROUP-35-perf-B-2：グループ表示モードでも差分更新で再構築範囲を限定
      if (_isHistoryGroupMode()) {
        _partialRefreshGroupedDom(targetIds, prevSessionIds);
        _clearSelectionAndDisableBulkButtons();
      } else {
        _clearSelectionAndDisableBulkButtons();
      }
      showStatus(`${targets.length} 件をグループから解除しました`);
      completeBusyModal(`${targets.length} 件解除しました`);
    } finally {
      hideBusyModal();
    }
  });


  document.getElementById("hist-group-selected").addEventListener("click", async () => {
    if (_histSelected.size < 2) return;
    const ids = [..._histSelected];
    if (!confirm(`選択した ${ids.length} 件を連続保存グループにまとめますか？\n新しいセッションIDが付与されます。`)) return;

    // v1.37.0 GROUP-38：処理中モーダル
    showBusyModal("グループ化中…", `${ids.length} 件`);
    try {
      // v1.46.40 GROUP-118：全件 read/clear+put をやめ、in-memory _historyData の対象 entry を更新して差分 put。
      const newSessionId = crypto.randomUUID();

      const targets = (_historyData || [])
        .filter(e => ids.includes(e.id))
        .sort((a, b) => new Date(a.savedAt) - new Date(b.savedAt));

      // v1.36.0 GROUP-35-perf-B-2：差分更新で参照する旧 sessionId を取得（更新前に確保）
      const prevSessionIds = targets.map(e => e.sessionId).filter(Boolean);
      const targetIds = targets.map(e => e.id);

      targets.forEach((entry, i) => {
        entry.sessionId    = newSessionId;
        entry.sessionIndex = i + 1;
      });

      await _patchSaveHistory({ put: targets });
      _histSelected.clear();
      // v1.35.0 GROUP-35-perf-B：通常表示モードはカード描画に影響しないので軽量更新
      // v1.36.0 GROUP-35-perf-B-2：グループ表示モードでも差分更新で再構築範囲を限定
      if (_isHistoryGroupMode()) {
        _partialRefreshGroupedDom(targetIds, prevSessionIds);
        _clearSelectionAndDisableBulkButtons();
      } else {
        _clearSelectionAndDisableBulkButtons();
      }
      showStatus(`${targets.length} 件をグループ化しました`);
      completeBusyModal(`${targets.length} 件グループ化しました`);
    } finally {
      hideBusyModal();
    }
  });

  // 一括タグ追加
  document.getElementById("hist-add-tag-selected").addEventListener("click", () => {
    if (!_histSelected.size) return;
    const ids = [..._histSelected];
    // 選択エントリの共通タグをデフォルト表示（最初のエントリのタグを参考に）
    const firstEntry = _historyData.find(e => _histSelected.has(e.id));
    showAddTagDialog(ids, firstEntry?.tags || []);
  });

  // 一括権利者追加
  document.getElementById("hist-add-author-selected").addEventListener("click", () => {
    if (!_histSelected.size) return;
    showAddAuthorDialog([..._histSelected]);
  });

  // v1.34.0 GROUP-3-b：一括置換
  document.getElementById("hist-replace-selected").addEventListener("click", () => {
    if (!_histSelected.size) return;
    showReplaceRemoveDialog([..._histSelected], "replace");
  });

  // v1.34.0 GROUP-3-b：一括除去
  document.getElementById("hist-remove-selected").addEventListener("click", () => {
    if (!_histSelected.size) return;
    showReplaceRemoveDialog([..._histSelected], "remove");
  });

  /**
   * タグ追加ダイアログ
   * @param {string[]} targetIds 対象エントリのID配列
   * @param {string[]} existingTags 既存タグ（サジェスト用）
   */
  function showAddTagDialog(targetIds, existingTags) {
    const existing = document.querySelector(".add-tag-dialog-overlay");
    if (existing) existing.remove();

    const isBulk = targetIds.length > 1;
    const overlay = document.createElement("div");
    overlay.className = "add-tag-dialog-overlay period-dialog-overlay";
    overlay.innerHTML = `
      <div class="period-dialog" style="max-width:380px">
        <h3>🏷 タグを追加${isBulk ? `（${targetIds.length}件）` : ""}</h3>
        ${isBulk ? `<div style="font-size:12px;color:#888;margin-bottom:10px">選択した全履歴に同じタグを追加します</div>` : ""}
        <div style="margin-bottom:14px">
          <div style="font-size:12px;color:#555;margin-bottom:6px">追加するタグ（カンマ・スペース・Enterで区切り）</div>
          <div style="border:1px solid #ccc;border-radius:6px;padding:6px 8px;min-height:36px;
            display:flex;flex-wrap:wrap;gap:4px;align-items:center;cursor:text" id="atd-chip-area">
            <input id="atd-input" type="text" autocomplete="off"
              style="border:none;outline:none;font-size:13px;min-width:80px;flex:1;font-family:inherit"
              placeholder="タグを入力（Enter でチップ化）…" />
          </div>
          <div id="atd-suggestions" style="border:1px solid #e0e0e0;border-radius:6px;background:#fff;
            max-height:100px;overflow-y:auto;box-shadow:0 4px 12px rgba(0,0,0,.1);display:none;margin-top:2px"></div>
        </div>
        <div class="pd-footer">
          <button class="pd-cancel">キャンセル</button>
          <button class="atd-ok pd-ok" style="background:#4a90e2" disabled>追加する</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    const chipArea   = overlay.querySelector("#atd-chip-area");
    const input      = overlay.querySelector("#atd-input");
    const suggestBox = overlay.querySelector("#atd-suggestions");
    const okBtn      = overlay.querySelector(".atd-ok");
    const pendingTags = new Set();

    // globalTagsを取得してサジェストに使用
    browser.storage.local.get("globalTags").then(({ globalTags }) => {
      const allTags = globalTags || [];

      function updateSuggest(q) {
        const matches = allTags.filter(t =>
          t.toLowerCase().includes(q.toLowerCase()) && !pendingTags.has(t)
        );
        // 1文字入力でもサジェストを表示する（以前は 2 文字以上で発火）
        if (!matches.length) { suggestBox.style.display = "none"; return; }
        suggestBox.innerHTML = matches.slice(0, 8)
          .map(t => `<div class="atd-sug" style="padding:6px 10px;cursor:pointer;font-size:13px"
            data-tag="${escHtml(t)}">${escHtml(t)}</div>`).join("");
        suggestBox.style.display = "";
        suggestBox.querySelectorAll(".atd-sug").forEach(el => {
          el.addEventListener("mousedown", (e) => { e.preventDefault(); addChip(el.dataset.tag); });
          el.addEventListener("mouseover", () => el.style.background = "#f0f4ff");
          el.addEventListener("mouseout",  () => el.style.background = "");
        });
      }

      function addChip(tag) {
        tag = tag.trim();
        if (!tag || pendingTags.has(tag)) return;
        pendingTags.add(tag);
        const chip = document.createElement("span");
        chip.style.cssText = "background:#ddeaff;border:1px solid #4a90e2;border-radius:12px;padding:2px 8px;font-size:12px;display:flex;align-items:center;gap:4px;";
        chip.innerHTML = `${escHtml(tag)}<button style="background:none;border:none;cursor:pointer;color:#4a90e2;font-size:13px;padding:0;line-height:1">×</button>`;
        chip.querySelector("button").addEventListener("click", () => { chip.remove(); pendingTags.delete(tag); okBtn.disabled = pendingTags.size === 0; });
        chipArea.insertBefore(chip, input);
        input.value = "";
        suggestBox.style.display = "none";
        okBtn.disabled = false;
      }

      input.addEventListener("input", () => updateSuggest(input.value));
      // v1.46.27 GROUP-100：上下キー active 移動
      const _atdNav = _setupSuggestKbdNav({
        input,
        getItems: () => suggestBox.querySelectorAll(".atd-sug"),
        isVisible: () => suggestBox.style.display !== "none" && suggestBox.children.length > 0,
      });
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === "," || e.key === " ") {
          // v1.46.27 GROUP-100：active があれば優先
          const active = _atdNav.pickActive();
          if (active && suggestBox.style.display !== "none") {
            e.preventDefault();
            addChip(active.dataset.tag);
            _atdNav.reset();
            return;
          }
          e.preventDefault();
          if (input.value.trim()) addChip(input.value);
        } else if (e.key === "Backspace" && !input.value) {
          const chips = chipArea.querySelectorAll("span");
          if (chips.length) chips[chips.length - 1].querySelector("button").click();
        }
      });
      input.addEventListener("blur", () => setTimeout(() => { suggestBox.style.display = "none"; _atdNav.reset(); }, 150));
      chipArea.addEventListener("click", () => input.focus());
    });

    okBtn.addEventListener("click", async () => {
      if (!pendingTags.size) return;
      overlay.remove();

      // v1.37.0 GROUP-38：処理中モーダル
      showBusyModal("タグ追加中…", `${targetIds.length} 件`);
      try {
        // v1.46.40 GROUP-118：全件 read/clear+put をやめ、in-memory _historyData の対象 entry を更新して差分 put。
        const idSet = new Set(targetIds);
        const changedEntries = [];
        for (const entry of (_historyData || [])) {
          if (!entry || !idSet.has(entry.id)) continue;
          const current = new Set(entry.tags || []);
          let entryChanged = false;
          for (const t of pendingTags) {
            if (!current.has(t)) { current.add(t); entryChanged = true; }
          }
          if (entryChanged) { entry.tags = [...current]; changedEntries.push(entry); }
        }
        if (changedEntries.length > 0) {
          // globalTagsにも追加
          const { globalTags } = await browser.storage.local.get("globalTags");
          const gSet = new Set(globalTags || []);
          for (const t of pendingTags) gSet.add(t);
          await browser.storage.local.set({ globalTags: [...gSet] });
          await _patchSaveHistory({ put: changedEntries });
          for (const id of targetIds) _refreshHistCardByEntryId(id);
          _updateHistCount();
          showStatus(`タグを ${pendingTags.size} 件追加しました`);
        }
        completeBusyModal(`タグ ${pendingTags.size} 件追加しました`);
      } finally {
        hideBusyModal();
      }
    });

    overlay.querySelector(".pd-cancel").addEventListener("click", () => overlay.remove());
    overlay.addEventListener("click", e => { if (e.target === overlay) overlay.remove(); });
    setTimeout(() => input.focus(), 50);
  }

  /**
   * 権利者追加ダイアログ
   * @param {string[]} targetIds 対象エントリのID配列
   */
  function showAddAuthorDialog(targetIds) {
    const existing = document.querySelector(".add-author-dialog-overlay");
    if (existing) existing.remove();

    const isBulk = targetIds.length > 1;
    const overlay = document.createElement("div");
    overlay.className = "add-author-dialog-overlay period-dialog-overlay";
    overlay.innerHTML = `
      <div class="period-dialog" style="max-width:380px">
        <h3>✏️ 権利者を追加${isBulk ? `（${targetIds.length}件）` : ""}</h3>
        ${isBulk ? `<div style="font-size:12px;color:#888;margin-bottom:10px">選択した全履歴に同じ権利者を追加します</div>` : ""}
        <div style="margin-bottom:14px">
          <div style="font-size:12px;color:#555;margin-bottom:6px">追加する権利者名（カンマ・Enterで区切り）</div>
          <div style="border:1px solid #ccc;border-radius:6px;padding:6px 8px;min-height:36px;
            display:flex;flex-wrap:wrap;gap:4px;align-items:center;cursor:text" id="aad-chip-area">
            <input id="aad-input" type="text" autocomplete="off"
              style="border:none;outline:none;font-size:13px;min-width:80px;flex:1;font-family:inherit"
              placeholder="権利者名を入力（Enter でチップ化）…" />
          </div>
          <div id="aad-suggestions" style="border:1px solid #e0e0e0;border-radius:6px;background:#fff;
            max-height:100px;overflow-y:auto;box-shadow:0 4px 12px rgba(0,0,0,.1);display:none;margin-top:2px"></div>
        </div>
        <div class="pd-footer">
          <button class="pd-cancel">キャンセル</button>
          <button class="aad-ok pd-ok" style="background:#4a90e2" disabled>追加する</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    const chipArea   = overlay.querySelector("#aad-chip-area");
    const input      = overlay.querySelector("#aad-input");
    const suggestBox = overlay.querySelector("#aad-suggestions");
    const okBtn      = overlay.querySelector(".aad-ok");
    const pendingAuthors = new Set();

    // globalAuthorsを取得してサジェストに使用
    browser.storage.local.get("globalAuthors").then(({ globalAuthors }) => {
      const allAuthors = globalAuthors || [];

      function updateSuggest(q) {
        const matches = allAuthors.filter(a =>
          a.toLowerCase().includes(q.toLowerCase()) && !pendingAuthors.has(a)
        );
        // 1文字入力でもサジェストを表示する（以前は 2 文字以上で発火）
        if (!matches.length) { suggestBox.style.display = "none"; return; }
        suggestBox.innerHTML = matches.slice(0, 8)
          .map(a => `<div class="aad-sug" style="padding:6px 10px;cursor:pointer;font-size:13px"
            data-author="${escHtml(a)}">${escHtml(a)}</div>`).join("");
        suggestBox.style.display = "";
        suggestBox.querySelectorAll(".aad-sug").forEach(el => {
          el.addEventListener("mousedown", (e) => { e.preventDefault(); addChip(el.dataset.author); });
          el.addEventListener("mouseover", () => el.style.background = "#f0f4ff");
          el.addEventListener("mouseout",  () => el.style.background = "");
        });
      }

      function addChip(author) {
        author = author.trim();
        if (!author || pendingAuthors.has(author)) return;
        pendingAuthors.add(author);
        const chip = document.createElement("span");
        chip.style.cssText = "background:#e8f5e9;border:1px solid #4caf50;border-radius:12px;padding:2px 8px;font-size:12px;display:flex;align-items:center;gap:4px;";
        chip.innerHTML = `${escHtml(author)}<button style="background:none;border:none;cursor:pointer;color:#4caf50;font-size:13px;padding:0;line-height:1">×</button>`;
        chip.querySelector("button").addEventListener("click", () => { chip.remove(); pendingAuthors.delete(author); okBtn.disabled = pendingAuthors.size === 0; });
        chipArea.insertBefore(chip, input);
        input.value = "";
        suggestBox.style.display = "none";
        okBtn.disabled = false;
      }

      input.addEventListener("input", () => updateSuggest(input.value));
      // v1.46.27 GROUP-100：上下キー active 移動
      const _aadNav = _setupSuggestKbdNav({
        input,
        getItems: () => suggestBox.querySelectorAll(".aad-sug"),
        isVisible: () => suggestBox.style.display !== "none" && suggestBox.children.length > 0,
      });
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === ",") {
          // v1.46.27 GROUP-100：active があれば優先
          const active = _aadNav.pickActive();
          if (active && suggestBox.style.display !== "none") {
            e.preventDefault();
            addChip(active.dataset.author);
            _aadNav.reset();
            return;
          }
          e.preventDefault();
          if (input.value.trim()) addChip(input.value);
        } else if (e.key === "Backspace" && !input.value) {
          const chips = chipArea.querySelectorAll("span");
          if (chips.length) chips[chips.length - 1].querySelector("button").click();
        }
      });
      input.addEventListener("blur", () => setTimeout(() => { suggestBox.style.display = "none"; _aadNav.reset(); }, 150));
      chipArea.addEventListener("click", () => input.focus());
    });

    okBtn.addEventListener("click", async () => {
      if (!pendingAuthors.size) return;
      overlay.remove();

      // v1.37.0 GROUP-38：処理中モーダル
      showBusyModal("権利者追加中…", `${targetIds.length} 件`);
      try {
        // v1.46.40 GROUP-118：全件 read/clear+put をやめ、in-memory _historyData の対象 entry を更新して差分 put。
        const idSet = new Set(targetIds);
        const changedEntries = [];
        for (const entry of (_historyData || [])) {
          if (!entry || !idSet.has(entry.id)) continue;
          const current = new Set(getEntryAuthors(entry));
          let entryChanged = false;
          for (const a of pendingAuthors) {
            if (!current.has(a)) { current.add(a); entryChanged = true; }
          }
          if (entryChanged) { entry.authors = [...current]; delete entry.author; changedEntries.push(entry); }
        }
        if (changedEntries.length > 0) {
          // globalAuthorsにも追加
          const { globalAuthors } = await browser.storage.local.get("globalAuthors");
          const gSet = new Set(globalAuthors || []);
          for (const a of pendingAuthors) gSet.add(a);
          await browser.storage.local.set({ globalAuthors: [...gSet] });
          await _patchSaveHistory({ put: changedEntries });
          for (const id of targetIds) _refreshHistCardByEntryId(id);
          _updateHistCount();
          showStatus(`権利者を ${pendingAuthors.size} 件追加しました`);
        }
        completeBusyModal(`権利者 ${pendingAuthors.size} 件追加しました`);
      } finally {
        hideBusyModal();
      }
    });

    overlay.querySelector(".pd-cancel").addEventListener("click", () => overlay.remove());
    overlay.addEventListener("click", e => { if (e.target === overlay) overlay.remove(); });
    setTimeout(() => input.focus(), 50);
  }

  /**
   * v1.34.0 GROUP-3-b：置換／除去共用モーダル
   * @param {string[]} targetIds 対象エントリのID配列
   * @param {"replace"|"remove"} mode
   */
  function showReplaceRemoveDialog(targetIds, mode) {
    const existing = document.querySelector(".replace-remove-dialog-overlay");
    if (existing) existing.remove();

    // 選択エントリの tags ∪ authors を収集（実在値のみ）
    const targetSet = new Set(targetIds);
    const entries = _historyData.filter(e => targetSet.has(e.id));
    const tagSet = new Set();
    const authorSet = new Set();
    for (const e of entries) {
      for (const t of e.tags || []) tagSet.add(t);
      for (const a of getEntryAuthors(e)) authorSet.add(a);
    }
    // "kind:value" 形式で一意化（同じ値がタグ・権利者双方に実在しても両方見せる）
    const options = [];
    for (const t of [...tagSet].sort((a, b) => a.localeCompare(b))) options.push({ kind: "tag", value: t });
    for (const a of [...authorSet].sort((a, b) => a.localeCompare(b))) options.push({ kind: "author", value: a });

    const isReplace = mode === "replace";
    const title = isReplace ? "🔁 置換" : "➖ 除去";
    const action = isReplace ? "置換する" : "除去する";
    const overlay = document.createElement("div");
    overlay.className = "replace-remove-dialog-overlay period-dialog-overlay";
    overlay.innerHTML = `
      <div class="period-dialog" style="max-width:440px">
        <h3>${title}${targetIds.length > 1 ? `（${targetIds.length} 件）` : ""}</h3>
        <div style="font-size:12px;color:#888;margin-bottom:10px">
          選択エントリに実在するタグ・権利者から対象値を選んでください（完全一致で${isReplace ? "置換" : "除去"}）。
        </div>
        <div style="margin-bottom:14px">
          <div style="font-size:12px;color:#555;margin-bottom:6px">対象値</div>
          <select id="rrd-source" style="width:100%;padding:6px 8px;font-size:13px;border:1px solid #ccc;border-radius:6px;font-family:inherit">
            <option value="">（選択してください）</option>
            ${options.map((o, i) => {
              const label = `${o.kind === "tag" ? "🏷" : "✏️"} ${escHtml(o.value)}`;
              // v1.34.1 hotfix：HTML 属性値の NUL は parser で U+FFFD に置換される仕様のため、
              // 従来の kind\0value 形式では分離不能だった。index 参照方式に変更（options 配列をクロージャ経由で参照）。
              return `<option value="${i}">${label}</option>`;
            }).join("")}
          </select>
          ${options.length === 0 ? `<div style="font-size:12px;color:#c0392b;margin-top:6px">選択エントリにタグ・権利者がありません。</div>` : ""}
        </div>
        ${isReplace ? `
        <div style="margin-bottom:14px">
          <div style="font-size:12px;color:#555;margin-bottom:6px">置換後の値</div>
          <input id="rrd-target" type="text" autocomplete="off" placeholder="置換後の値を入力…"
            style="width:100%;padding:6px 8px;font-size:13px;border:1px solid #ccc;border-radius:6px;outline:none;font-family:inherit" />
        </div>` : ""}
        <div class="pd-footer">
          <button class="pd-cancel">キャンセル</button>
          <button class="rrd-ok pd-ok" style="background:${isReplace ? "#4a90e2" : "#c0392b"}" disabled>${action}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    const sourceSel = overlay.querySelector("#rrd-source");
    const targetInput = overlay.querySelector("#rrd-target");
    const okBtn = overlay.querySelector(".rrd-ok");

    function updateOkState() {
      const hasSource = !!sourceSel.value;
      if (!isReplace) { okBtn.disabled = !hasSource; return; }
      const newVal = (targetInput?.value || "").trim();
      okBtn.disabled = !(hasSource && newVal);
    }
    sourceSel.addEventListener("change", updateOkState);
    if (targetInput) targetInput.addEventListener("input", updateOkState);

    okBtn.addEventListener("click", async () => {
      const raw = sourceSel.value;
      if (!raw) return;
      const idx = parseInt(raw, 10);
      const selected = options[idx];
      if (!selected) return;
      const kind = selected.kind;
      const oldVal = selected.value;
      const newValRaw = isReplace ? (targetInput.value || "").trim() : "";
      if (isReplace && !newValRaw) return;

      // 除去時：全タグ／全権利者が空になるエントリがあるか事前チェック
      if (!isReplace) {
        const wouldEmpty = [];
        for (const e of entries) {
          if (kind === "tag") {
            const curTags = (e.tags || []).filter(t => t !== oldVal);
            if ((e.tags || []).includes(oldVal) && curTags.length === 0) wouldEmpty.push(e);
          } else {
            const curAuthors = getEntryAuthors(e).filter(a => a !== oldVal);
            if (getEntryAuthors(e).includes(oldVal) && curAuthors.length === 0) wouldEmpty.push(e);
          }
        }
        if (wouldEmpty.length > 0) {
          const label = kind === "tag" ? "タグ" : "権利者";
          const ok = confirm(`除去すると ${wouldEmpty.length} 件のエントリで${label}が空になります。続行しますか？`);
          if (!ok) return;
        }
      }

      overlay.remove();

      // v1.37.0 GROUP-38：処理中モーダル
      const verbLabel = isReplace ? "置換" : "除去";
      showBusyModal(`${verbLabel}中…`, `${targetIds.length} 件`);
      try {
        // v1.46.40 GROUP-118：全件 read/clear+put をやめ、in-memory _historyData の対象 entry を更新して差分 put。
        const changedEntries = [];
        for (const entry of (_historyData || [])) {
          if (!entry || !targetSet.has(entry.id)) continue;
          if (kind === "tag") {
            const tags = entry.tags || [];
            if (!tags.includes(oldVal)) continue;
            if (isReplace) {
              const set = new Set(tags.map(t => (t === oldVal ? newValRaw : t)));
              entry.tags = [...set];
            } else {
              entry.tags = tags.filter(t => t !== oldVal);
            }
            changedEntries.push(entry);
          } else {
            const authors = getEntryAuthors(entry);
            if (!authors.includes(oldVal)) continue;
            if (isReplace) {
              const set = new Set(authors.map(a => (a === oldVal ? newValRaw : a)));
              entry.authors = [...set];
            } else {
              entry.authors = authors.filter(a => a !== oldVal);
            }
            delete entry.author;
            changedEntries.push(entry);
          }
        }

        const processed = changedEntries.length;
        if (processed > 0) {
          await _patchSaveHistory({ put: changedEntries });
          // グローバルカタログにも反映（置換時のみ、新値を追加）
          if (isReplace) {
            const key = kind === "tag" ? "globalTags" : "globalAuthors";
            const { [key]: g } = await browser.storage.local.get(key);
            const gSet = new Set(g || []);
            gSet.add(newValRaw);
            await browser.storage.local.set({ [key]: [...gSet] });
          }
          _historyData = history;
          for (const id of targetIds) _refreshHistCardByEntryId(id);
          _updateHistCount();
        }
        const label = kind === "tag" ? "タグ" : "権利者";
        showStatus(`${processed} 件の${label}を${verbLabel}しました`);
        completeBusyModal(`${processed} 件の${label}を${verbLabel}しました`);
      } finally {
        hideBusyModal();
      }
    });

    overlay.querySelector(".pd-cancel").addEventListener("click", () => overlay.remove());
    overlay.addEventListener("click", e => { if (e.target === overlay) overlay.remove(); });
    setTimeout(() => sourceSel.focus(), 50);
  }

  document.getElementById("hist-delete-period").addEventListener("click", () => {
    showPeriodDeleteDialog();
  });

  // v1.46.43 GROUP-118：巨大データ整理（imageUrl の dataURL 除去）
  document.getElementById("hist-cleanup-dataurl").addEventListener("click", () => {
    showDataUrlCleanupDialog();
  });

  document.getElementById("hist-gen-thumbs").addEventListener("click", async () => {
    const selectedEntries = _historyData.filter(e => _histSelected.has(e.id));
    if (selectedEntries.length === 0) {
      showStatus("⚠️ 先に対象の履歴を選択してください", true);
      return;
    }

    const noThumbCount  = selectedEntries.filter(e => !e.thumbId).length;
    const hasThumbCount = selectedEntries.filter(e =>  e.thumbId).length;

    // 確認ダイアログで実行モードを選択
    const mode = await showThumbGenConfirmDialog(selectedEntries.length, noThumbCount, hasThumbCount);
    if (!mode) return; // キャンセル

    const overwrite = mode === "overwrite";
    // overwrite=true なら全選択対象、false ならサムネイルなしのみ
    const targetEntries = overwrite
      ? selectedEntries
      : selectedEntries.filter(e => !e.thumbId);

    if (targetEntries.length === 0) {
      showStatus("生成対象がありません");
      return;
    }

    const btn = document.getElementById("hist-gen-thumbs");
    btn.disabled = true;
    btn.textContent = "🖼 生成中…";

    // v1.41.4 GROUP-44：処理中モーダル（プレビュー画像つき）。
    // 結果は専用ダイアログ showThumbGenResultDialog で表示するため completeBusyModal は使わない。
    showBusyModal("サムネイル生成中…", `${targetEntries.length} 件`);
    let res;
    try {
      res = await browser.runtime.sendMessage({
        type: "GENERATE_MISSING_THUMBS",
        targetIds: targetEntries.map(e => e.id),
        overwrite,
      });
      if (res?.ok && res.generated > 0) {
        // v1.45.5 Phase C-2: saveHistory は migration aware
        _historyData = await _readSaveHistory();
        renderHistoryGrid();
      }
    } finally {
      btn.disabled = false;
      btn.textContent = "🖼 サムネイル生成";
      hideBusyModal();
    }

    showThumbGenResultDialog(res, targetEntries.length);
  });

  /** サムネイル生成 確認ダイアログ。"normal" / "overwrite" / null(キャンセル) を返す */
  function showThumbGenConfirmDialog(total, noThumb, hasThumb) {
    return new Promise((resolve) => {
      const existing = document.querySelector(".thumb-confirm-overlay");
      if (existing) existing.remove();

      const overlay = document.createElement("div");
      overlay.className = "thumb-confirm-overlay period-dialog-overlay";
      overlay.innerHTML = `
        <div class="period-dialog" style="max-width:380px">
          <h3>🖼 サムネイル生成</h3>
          <div style="font-size:13px;color:#444;line-height:1.8;margin-bottom:14px">
            選択中：<b>${total} 件</b>
            （サムネイルなし <b>${noThumb} 件</b> / あり <b>${hasThumb} 件</b>）
          </div>
          <div class="pd-footer" style="gap:6px;flex-wrap:wrap;justify-content:flex-end">
            <button class="pd-cancel">キャンセル</button>
            <button class="btn-normal pd-ok" style="background:#4a90e2"
              ${noThumb === 0 ? "disabled" : ""}>サムネイルなしのみ生成（${noThumb}件）</button>
            <button class="btn-overwrite pd-ok" style="background:#e67e22">すべて上書き生成（${total}件）</button>
          </div>
        </div>`;
      document.body.appendChild(overlay);

      overlay.querySelector(".btn-normal").addEventListener("click", () => { overlay.remove(); resolve("normal"); });
      overlay.querySelector(".btn-overwrite").addEventListener("click", () => { overlay.remove(); resolve("overwrite"); });
      overlay.querySelector(".pd-cancel").addEventListener("click", () => { overlay.remove(); resolve(null); });
      overlay.addEventListener("click", e => { if (e.target === overlay) { overlay.remove(); resolve(null); } });
    });
  }

  /** サムネイル生成結果ダイアログ */
  function showThumbGenResultDialog(res, total) {
    const existing = document.querySelector(".thumb-result-overlay");
    if (existing) existing.remove();

    const overlay = document.createElement("div");
    overlay.className = "thumb-result-overlay period-dialog-overlay";
    overlay.innerHTML = `
      <div class="period-dialog" style="max-width:360px">
        <h3>🖼 サムネイル生成結果</h3>
        <div style="font-size:13px;color:#444;line-height:1.9;margin-bottom:14px">
          <div>対象件数：<b>${total} 件</b></div>
          <div style="color:#27ae60">✅ 成功：<b>${res?.generated ?? 0} 件</b></div>
          ${(res?.failed  ?? 0) > 0 ? `<div style="color:#e74c3c">❌ 失敗：<b>${res.failed} 件</b>（ファイルが見つからない等）</div>` : ""}
          ${(res?.skipped ?? 0) > 0 ? `<div style="color:#888">⏭ スキップ：<b>${res.skipped} 件</b>（パス情報なし）</div>` : ""}
        </div>
        <div class="pd-footer">
          <button class="pd-ok" style="background:#4a90e2">閉じる</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    overlay.querySelector(".pd-ok").addEventListener("click", () => overlay.remove());
    overlay.addEventListener("click", e => { if (e.target === overlay) overlay.remove(); });
  }

  /** 期間指定削除ダイアログを表示 */
  function showPeriodDeleteDialog() {
    const existing = document.querySelector(".period-dialog-overlay");
    if (existing) existing.remove();

    const overlay = document.createElement("div");
    overlay.className = "period-dialog-overlay";

    // デフォルト：今日の日付
    const todayStr = new Date().toISOString().slice(0, 10);

    overlay.innerHTML = `
      <div class="period-dialog">
        <h3>🗑 期間指定で履歴を削除</h3>
        <div class="pd-row">
          <label>開始日</label>
          <input type="date" id="pd-from" value="" />
        </div>
        <div class="pd-row">
          <label>終了日</label>
          <input type="date" id="pd-to" value="${todayStr}" />
        </div>
        <div class="pd-preview" id="pd-preview">　</div>
        <div class="pd-footer">
          <button class="pd-cancel">キャンセル</button>
          <button class="pd-ok" disabled>削除</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    const fromInput = overlay.querySelector("#pd-from");
    const toInput   = overlay.querySelector("#pd-to");
    const preview   = overlay.querySelector("#pd-preview");
    const okBtn     = overlay.querySelector(".pd-ok");

    function updatePreview() {
      const from = fromInput.value ? new Date(fromInput.value + "T00:00:00") : null;
      const to   = toInput.value   ? new Date(toInput.value   + "T23:59:59") : null;
      const targets = _historyData.filter(e => {
        const d = new Date(e.savedAt);
        if (from && d < from) return false;
        if (to   && d > to)   return false;
        return true;
      });
      if (!from && !to) {
        preview.textContent = "期間を指定してください";
        okBtn.disabled = true;
      } else if (targets.length === 0) {
        preview.textContent = "該当する履歴がありません";
        okBtn.disabled = true;
      } else {
        preview.textContent = `${targets.length} 件が削除対象です`;
        okBtn.disabled = false;
      }
    }

    fromInput.addEventListener("change", updatePreview);
    toInput.addEventListener("change", updatePreview);

    overlay.querySelector(".pd-cancel").addEventListener("click", () => overlay.remove());
    overlay.addEventListener("click", (e) => { if (e.target === overlay) overlay.remove(); });

    okBtn.addEventListener("click", async () => {
      const from = fromInput.value ? new Date(fromInput.value + "T00:00:00") : null;
      const to   = toInput.value   ? new Date(toInput.value   + "T23:59:59") : null;
      const targets = _historyData.filter(e => {
        const d = new Date(e.savedAt);
        if (from && d < from) return false;
        if (to   && d > to)   return false;
        return true;
      });
      if (targets.length === 0) return;
      if (!confirm(`${targets.length} 件の履歴を削除しますか？\n（サムネイルも削除されます）`)) return;

      // v1.41.4 GROUP-44：処理中モーダル（DELETE_THUMB 順次＋ storage 書込のため件数次第で時間がかかる）
      showBusyModal("期間削除中…", `${targets.length} 件`);
      try {
        for (const e of targets) {
          if (e.thumbId) {
            await browser.runtime.sendMessage({ type: "DELETE_THUMB", thumbId: e.thumbId });
          }
        }
        const targetIds = new Set(targets.map(e => e.id));
        _historyData = _historyData.filter(e => !targetIds.has(e.id));
        _histSelected.clear();
        // v1.46.40 GROUP-118：全件 clear+put をやめ、対象 id のみ差分削除。
        await _patchSaveHistory({ delete: [...targetIds] });
        overlay.remove();
        renderHistoryGrid();
        completeBusyModal(`${targets.length} 件の履歴を削除しました`);
      } finally { hideBusyModal(); }
      showStatus(`${targets.length} 件の履歴を削除しました`);
    });
  }

  // 作者フィルター（v1.21.1 でチップ化。バインドは _setupHistChipInput 側）

  // 取り込み元フィルター
  const sourceFilterSelect = document.getElementById("hist-source-filter");
  if (sourceFilterSelect) {
    sourceFilterSelect.addEventListener("change", () => {
      _histSourceFilter = sourceFilterSelect.value;
      // v1.46.8 GROUP-67：永続化
      browser.storage.local.set({ histSourceFilter: _histSourceFilter }).catch(() => {});
      _histPage = 0;
      updateSelectAllBtn();
      renderHistoryGrid();
    });
  }

  // v1.32.2：形式フィルター（GIF のみ → プルダウン化、音声付き追加）
  document.getElementById("hist-format-filter")?.addEventListener("change", (e) => {
    _histFormatFilter = e.target.value || "all";
    // v1.46.8 GROUP-67：永続化
    browser.storage.local.set({ histFormatFilter: _histFormatFilter }).catch(() => {});
    _histPage = 0;
    updateSelectAllBtn();
    renderHistoryGrid();
  });

  // v1.37.0 GROUP-36-fav-filter：お気に入りのみ表示する独立トグル
  document.getElementById("hist-fav-filter-toggle")?.addEventListener("click", (e) => {
    _histFavFilter = !_histFavFilter;
    // v1.46.8 GROUP-67：永続化
    browser.storage.local.set({ histFavFilter: _histFavFilter }).catch(() => {});
    const btn = e.currentTarget;
    btn.setAttribute("aria-pressed", _histFavFilter ? "true" : "false");
    btn.textContent = _histFavFilter ? "❤️ お気に入りのみ" : "🤍 お気に入りのみ";
    btn.style.background = _histFavFilter ? "rgba(220,40,80,0.85)" : "#fff";
    btn.style.color      = _histFavFilter ? "#fff" : "#444";
    btn.style.borderColor = _histFavFilter ? "rgba(220,40,80,0.85)" : "#dde";
    _histPage = 0;
    updateSelectAllBtn();
    renderHistoryGrid();
  });

  // タグ・保存先反映ボタン
  // - タグ・サブタグを globalTags に追加
  // - メインタグの保存先を tagDestinations に追記（サブタグは除外）
  document.getElementById("hist-sync-global-tags").addEventListener("click", async () => {
    if (!_histSelected.size) return;
    showBusyModal("タグ・保存先 反映中…", `${_histSelected.size} 件`);
    try {
      const selectedEntries = _historyData.filter(e => _histSelected.has(e.id));

      // globalTags 更新（メイン + サブ）
      const allTagsFlat = selectedEntries.flatMap(e => e.tags || []);
      const currentGlobalSet = new Set(globalTags);
      const newGlobalTagsList = [...new Set(allTagsFlat)].filter(t => !currentGlobalSet.has(t));
      const newGlobalTags = [...globalTags, ...newGlobalTagsList];

      // tagDestinations 更新（メインタグのみ・サブタグは除外）
      let destAddCount = 0;
      for (const entry of selectedEntries) {
        const path = Array.isArray(entry.savePaths) ? (entry.savePaths[0] || "") : (entry.savePath || "");
        if (!path) continue;
        for (const tag of (entry.tags || [])) {
          if (!tagDestinations[tag]) tagDestinations[tag] = [];
          if (!tagDestinations[tag].some(d => d.path === path)) {
            tagDestinations[tag].push({ id: crypto.randomUUID(), path, label: "" });
            destAddCount++;
          }
        }
      }

      if (newGlobalTagsList.length === 0 && destAddCount === 0) {
        showStatus("すべて反映済みです（新規追加なし）");
        completeBusyModal("反映済み（新規追加なし）");
        return;
      }

      await browser.storage.local.set({ globalTags: newGlobalTags, tagDestinations });
      globalTags = newGlobalTags;

      const parts = [];
      if (newGlobalTagsList.length > 0) parts.push(`新規タグ: ${newGlobalTagsList.length} 件`);
      if (destAddCount > 0) parts.push(`保存先: ${destAddCount} 件`);
      showStatus(`✅ 反映しました（${parts.join("、")}）`);
      renderAll();
      completeBusyModal(`反映完了（${parts.join("、")}）`);
    } finally {
      hideBusyModal();
    }
  });
}

// ----------------------------------------------------------------
// v1.46.43 GROUP-118：巨大データ整理（imageUrl の dataURL 除去）
// 動画→GIF 変換経由の保存で imageUrl に dataURL（数十 MB 級）が入った既存 entry を一覧し、
// ユーザー操作で imageUrl のみ空文字化する。entry 本体・サムネ（thumbId）・ディスク上の
// 保存ファイル（savePaths）は変更しない。対象は「imageUrl が data: で始まる entry」を
// 動的列挙（旧 export の import で再流入しても同じボタンで再除去できる）。
// 書込は _patchSaveHistory（差分 put、clear なし）経由のみ。
// ----------------------------------------------------------------
function _histDataUrlTargets() {
  return (_historyData || []).filter(h => typeof h.imageUrl === "string" && h.imageUrl.startsWith("data:"));
}

function _updateHistCleanupDataUrlBtn() {
  const btn = document.getElementById("hist-cleanup-dataurl");
  if (!btn) return;
  const targets = _histDataUrlTargets();
  if (targets.length === 0) { btn.style.display = "none"; return; }
  const totalMB = (targets.reduce((s, h) => s + h.imageUrl.length, 0) / 1048576).toFixed(1);
  btn.style.display = "";
  btn.textContent = `⚠ 巨大データ整理（${targets.length} 件・約 ${totalMB}MB）`;
}

function showDataUrlCleanupDialog() {
  const existing = document.querySelector(".period-dialog-overlay");
  if (existing) existing.remove();
  const targets = _histDataUrlTargets();
  if (targets.length === 0) {
    showStatus("対象の履歴はありません（imageUrl が dataURL の entry は 0 件）");
    _updateHistCleanupDataUrlBtn();
    return;
  }
  const totalMB = (targets.reduce((s, h) => s + h.imageUrl.length, 0) / 1048576).toFixed(1);
  const rows = targets.map(h => {
    const date = h.savedAt ? new Date(h.savedAt).toLocaleString("ja-JP") : "（日時なし）";
    const mb = (h.imageUrl.length / 1048576).toFixed(1);
    return `<div class="pd-row" style="justify-content:space-between;gap:12px">`
      + `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escHtml(h.filename || "")}">${escHtml(h.filename || "（ファイル名なし）")}</span>`
      + `<span style="flex-shrink:0;color:#888">${escHtml(date)}・${mb}MB</span></div>`;
  }).join("");
  const overlay = document.createElement("div");
  overlay.className = "period-dialog-overlay";
  overlay.innerHTML = `
    <div class="period-dialog" style="width:440px">
      <h3>⚠ 巨大データ整理（imageUrl の dataURL 除去）</h3>
      <div style="font-size:12px;color:#555;margin-bottom:10px">
        以下 ${targets.length} 件の履歴の imageUrl に巨大な dataURL（計 約 ${totalMB}MB）が含まれています。<br>
        imageUrl のみ空にします。<b>履歴・サムネイル・保存済みファイルはそのまま残ります</b>（取り消しは事前エクスポートからの復元のみ）。
      </div>
      <div style="max-height:220px;overflow-y:auto;border:1px solid #eee;border-radius:6px;padding:6px 10px;margin-bottom:12px">${rows}</div>
      <div class="pd-footer">
        <button class="pd-cancel">キャンセル</button>
        <button class="pd-ok" style="background:#e67e22">imageUrl を空にする（${targets.length} 件）</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  overlay.querySelector(".pd-cancel").addEventListener("click", () => overlay.remove());
  overlay.addEventListener("click", e => { if (e.target === overlay) overlay.remove(); });
  overlay.querySelector(".pd-ok").addEventListener("click", async () => {
    const okBtn = overlay.querySelector(".pd-ok");
    okBtn.disabled = true;
    // 書込失敗時に in-memory を巻き戻すため旧値を退避
    const prev = new Map(targets.map(h => [h.id, h.imageUrl]));
    try {
      targets.forEach(h => { h.imageUrl = ""; });
      await _patchSaveHistory({ put: targets });
      overlay.remove();
      _updateHistCleanupDataUrlBtn();
      browser.runtime.sendMessage({ type: "GET_STORAGE_SIZE" }).then(r => {
        if (r) document.getElementById("hist-storage").textContent = `保存履歴情報: ${r.storageSizeStr}`;
      }).catch(() => {});
      showStatus(`✅ ${targets.length} 件の imageUrl を空にしました（約 ${totalMB}MB 削減）`);
    } catch (err) {
      targets.forEach(h => { const p = prev.get(h.id); if (typeof p === "string") h.imageUrl = p; });
      okBtn.disabled = false;
      showStatus(`❌ 整理に失敗しました: ${err?.message || err}`, true);
    }
  });
}

// @spec 設計書類/画面別/01_設定画面_保存履歴タブ_詳細.md
async function renderHistoryTab() {
  // v1.45.5 Phase C-2: saveHistory は migration aware
  // v1.46.37 GROUP-107 候補1 対応：read 失敗（IDB read 失敗かつ代替不在で throw）時は
  // 空表示せず明示エラーを出して中断する（誤った「全消失」表示でユーザーを動揺させない）。
  let _hist;
  try {
    _hist = await _readSaveHistory();
  } catch (err) {
    console.error("[GROUP-107] renderHistoryTab: saveHistory 読込失敗、空表示を回避して中断", err);
    try { showStatus("保存履歴の読込に失敗しました。ページを再読込してください（データは保持されています）", true); } catch (_) {}
    return;
  }
  const stored = { saveHistory: _hist, ...(await browser.storage.local.get([
    "settingsHistoryPageSize",
    // v1.46.8 GROUP-67：保存履歴フィルター 4 要素の永続値も同時取得
    "histFilterMode", "histFormatFilter", "histSourceFilter", "histFavFilter",
    // v1.46.10 GROUP-21-a：ファイル名絞り込みも永続化
    "histFilenameFilter",
    // v1.46.19 GROUP-75-grid-resizable：保存履歴 grid 幅の永続値
    "settingsHistGridWidth",
  ])) };
  _historyData  = stored.saveHistory              || [];
  _histPageSize = stored.settingsHistoryPageSize  || 100;
  // セレクトの値も同期
  const sel = document.getElementById("hist-page-size-select");
  if (sel) sel.value = String(_histPageSize);

  // v1.46.8 GROUP-67：保存履歴フィルター 4 要素の永続値を JS state ＋ DOM へ反映
  // Firefox bfcache が <select> visual value を session 跨ぎで保持する一方、JS 側 default で
  // 起動するため visual と機能の乖離が発生していた問題を解消。
  if (typeof stored.histFilterMode === "string") _histFilterMode = stored.histFilterMode;
  if (typeof stored.histFormatFilter === "string") _histFormatFilter = stored.histFormatFilter;
  if (typeof stored.histSourceFilter === "string") _histSourceFilter = stored.histSourceFilter;
  if (typeof stored.histFavFilter === "boolean") _histFavFilter = stored.histFavFilter;
  // v1.46.10 GROUP-21-a：histFilenameFilter 反映
  if (typeof stored.histFilenameFilter === "string") _histFilenameFilter = stored.histFilenameFilter;
  const filterModeSelEl = document.getElementById("hist-filter-mode");
  if (filterModeSelEl) filterModeSelEl.value = _histFilterMode;
  const formatFilterSelEl = document.getElementById("hist-format-filter");
  if (formatFilterSelEl) formatFilterSelEl.value = _histFormatFilter;
  const sourceFilterSelEl = document.getElementById("hist-source-filter");
  if (sourceFilterSelEl) sourceFilterSelEl.value = _histSourceFilter;
  // v1.46.10 GROUP-21-a：filename filter input + clear button の初期表示反映
  const filenameFilterInputEl = document.getElementById("hist-filename-filter");
  if (filenameFilterInputEl) filenameFilterInputEl.value = _histFilenameFilter;
  const filenameFilterClearEl = document.getElementById("hist-filename-filter-clear");
  if (filenameFilterClearEl) filenameFilterClearEl.style.display = _histFilenameFilter ? "" : "none";
  const favFilterBtnEl = document.getElementById("hist-fav-filter-toggle");
  if (favFilterBtnEl) {
    favFilterBtnEl.setAttribute("aria-pressed", _histFavFilter ? "true" : "false");
    favFilterBtnEl.textContent = _histFavFilter ? "❤️ お気に入りのみ" : "🤍 お気に入りのみ";
    favFilterBtnEl.style.background  = _histFavFilter ? "rgba(220,40,80,0.85)" : "#fff";
    favFilterBtnEl.style.color       = _histFavFilter ? "#fff" : "#444";
    favFilterBtnEl.style.borderColor = _histFavFilter ? "rgba(220,40,80,0.85)" : "#dde";
  }

  _histSelected.clear();

  // 容量表示
  browser.runtime.sendMessage({ type: "GET_STORAGE_SIZE" }).then(r => {
    if (r) {
      document.getElementById("hist-storage").textContent = `保存履歴情報: ${r.storageSizeStr}`;
      document.getElementById("hist-idb").textContent     = `保存サムネイル: ${r.idbSizeStr}`;
    }
  }).catch(() => {});

  // v1.46.43 GROUP-118：巨大データ整理ボタンの表示更新（imageUrl が dataURL の entry の有無で切替）
  _updateHistCleanupDataUrlBtn();

  // v1.46.19 GROUP-75-grid-resizable：保存履歴 grid の横リサイズと幅の永続化を初期化
  // 永続値を取得済（stored.settingsHistGridWidth）→ 初期 width に設定 → ResizeObserver で変更検知して保存
  _setupHistGridResize(typeof stored.settingsHistGridWidth === "number" ? stored.settingsHistGridWidth : null);

  renderHistoryGrid();
}

// v1.46.19 GROUP-75-grid-resizable → v1.46.20 GROUP-78 改修：
// v1.46.19 では CSS `resize: horizontal`（右下角のみハンドル）＋ ResizeObserver 永続化 のシンプル構成。
// v1.46.20 で「左右 edge にカスタム drag handle 配置」「親エリア超過拡大」のため、
// 標準 resize を撤去し _bindEdgeDrag による mousedown/mousemove/mouseup 制御へ刷新。
// 永続化は ResizeObserver ではなく drag 終了時（mouseup）に直接保存する方式に変更。
// _extB1SetupResizer / modal 側 column resizer と同パターン。
function _setupHistGridResize(savedWidth) {
  const grid = document.getElementById("hist-grid");
  if (!grid) return;
  // 保存済み width を復元（min/max は CSS 側で制限されるため範囲外は CSS で吸収）
  if (typeof savedWidth === "number" && savedWidth > 0) {
    grid.style.width = savedWidth + "px";
  }
  if (grid.dataset.resizeBound) return; // 多重 bind 防止
  grid.dataset.resizeBound = "1";

  // 左右 edge handle DOM を grid 内へ注入
  const hL = _injectHistGridHandle(grid, "left");
  const hR = _injectHistGridHandle(grid, "right");

  const minW = 480; // 2 列維持の最小（CSS と整合）
  const maxW = () => Math.max(minW, window.innerWidth - 40); // viewport - 左右 20px 余白

  const persistWidth = () => {
    const w = Math.round(grid.offsetWidth);
    if (w > 0) {
      browser.storage.local.set({ settingsHistGridWidth: w }).catch(() => {});
    }
  };

  if (hL) _bindHistGridEdgeDrag(hL, "left",  grid, minW, maxW, persistWidth);
  if (hR) _bindHistGridEdgeDrag(hR, "right", grid, minW, maxW, persistWidth);
}

// GROUP-78 v1.46.20：左右 edge ハンドル DOM 注入（既存があれば再利用）
function _injectHistGridHandle(grid, side) {
  const cls = side === "left" ? "history-grid-handle-left" : "history-grid-handle-right";
  let h = grid.querySelector(":scope > ." + cls);
  if (!h) {
    h = document.createElement("div");
    h.className = cls;
    grid.appendChild(h);
  }
  return h;
}

// GROUP-78 v1.46.20：edge handle の mousedown/move/up ドラッグ制御。
// _extB1SetupResizer の pattern を踏襲（settings.js line 9234-9259）。
function _bindHistGridEdgeDrag(handle, side, grid, minW, maxWFn, persistFn) {
  if (handle.dataset.dragBound) return;
  handle.dataset.dragBound = "1";
  handle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = grid.offsetWidth;
    document.body.style.cursor = "col-resize";
    handle.classList.add("dragging");
    const onMove = (ev) => {
      const dx = ev.clientX - startX;
      // 左 handle はドラッグ方向と幅増減が逆（左に引くと幅増）
      const delta = side === "left" ? -dx : dx;
      const newW = Math.max(minW, Math.min(maxWFn(), startW + delta));
      grid.style.width = newW + "px";
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      handle.classList.remove("dragging");
      persistFn();
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });
}

// @spec 設計書類/画面別/01_設定画面_保存履歴タブ_詳細.md
function renderHistoryGrid() {
  const grid = document.getElementById("hist-grid");

  const hasTagFilter    = _histFilterTagChips.length > 0;
  const hasAuthorFilter = _histFilterAuthorChips.length > 0;
  const hasSourceFilter = !!_histSourceFilter;
  const hasFormatFilter = _histFormatFilter !== "all";
  const hasFavFilter    = _histFavFilter; // v1.37.0 GROUP-36-fav-filter
  const hasFilenameFilter = !!_histFilenameFilter; // v1.46.10 GROUP-21-a

  const anyFilter = hasTagFilter || hasAuthorFilter || hasSourceFilter || hasFormatFilter || hasFavFilter || hasFilenameFilter;
  const filtered = anyFilter
    ? _historyData.filter(e => _entryMatchesCurrentFilter(e))
    : _historyData;

  // 絞り込み結果をライトボックスのグローバルナビ用に保持
  _currentFilteredHistory = anyFilter ? filtered : null;

  const isFiltering = anyFilter;
  const totalFiltered = filtered.length;

  // ページ範囲補正
  const totalPages = Math.max(1, Math.ceil(totalFiltered / _histPageSize));
  if (_histPage >= totalPages) _histPage = totalPages - 1;
  const pageSlice = filtered.slice(_histPage * _histPageSize, (_histPage + 1) * _histPageSize);
  _thumbFetchN = _histPageSize; // GROUP-133 B：lazy thumb の throttle N を render 開始時の表示件数で capture（Q-133-9）

  const countEl = document.getElementById("hist-count");
  if (countEl) {
    const suffix = isFiltering ? "（絞り込み中）" : "";
    if (totalFiltered <= _histPageSize) {
      countEl.textContent = `${totalFiltered} 件${suffix}`;
    } else {
      countEl.textContent = `${_histPage + 1}/${totalPages} ページ（全 ${totalFiltered} 件${suffix ? "・絞り込み中" : ""}）`;
    }
  }

  if (filtered.length === 0) {
    // v1.41.1 GROUP-43 Phase 2-reuse：空状態は全タイル破棄
    _destroyGifSessionsInTree(grid);
    grid.innerHTML = `<div class="hist-empty">${
      isFiltering ? "絞り込み条件に一致する履歴がありません" : "保存履歴がありません"
    }</div>`;
    renderHistoryPager(0);
    return;
  }

  renderHistoryPager(totalFiltered);

  // 表示モード判定
  const modeRadio = document.querySelector('input[name="history-display-mode"]:checked');
  const displayMode = modeRadio ? modeRadio.value : "normal";

  if (displayMode === "group") {
    // v1.41.1：グループ表示モードは従来通り全破棄＋全描画
    // （Phase 3+ で再利用化検討。タブ切替直後の空白点滅は通常モードに比べ頻度低）
    // GROUP-95 v1.46.23：handle は保持して他要素のみ削除（innerHTML="" だと handle も消える）
    _destroyGifSessionsInTree(grid);
    for (const el of Array.from(grid.children)) {
      if (el.classList && (el.classList.contains("history-grid-handle-left") || el.classList.contains("history-grid-handle-right"))) continue;
      el.remove();
    }
    renderHistoryGridGrouped(grid, pageSlice);
    document.getElementById("hist-delete-selected").disabled = _histSelected.size === 0;
    document.getElementById("hist-deselect-all").disabled = _histSelected.size === 0;
    document.getElementById("hist-add-tag-selected").disabled = _histSelected.size === 0;
    document.getElementById("hist-add-author-selected").disabled = _histSelected.size === 0;
    document.getElementById("hist-replace-selected").disabled = _histSelected.size === 0;
    document.getElementById("hist-remove-selected").disabled = _histSelected.size === 0;
    document.getElementById("hist-sync-global-tags").disabled = _histSelected.size === 0;
    document.getElementById("hist-group-selected").disabled = _histSelected.size < 2;
    document.getElementById("hist-ungroup-selected").disabled = _histSelected.size === 0;
    _updateAudioToggleSelectedBtn();
    _updateFavBulkButtons();
    return;
  }

  // v1.41.1 GROUP-43 Phase 2-reuse：通常モードは既存タイル再利用で再描画
  // （絞り込み変更・タブ復帰時に GIF Worker を再 INIT させない／空白点滅を抑制）
  _renderHistoryGridNormalReuse(grid, pageSlice);

  document.getElementById("hist-delete-selected").disabled = _histSelected.size === 0;
  document.getElementById("hist-deselect-all").disabled = _histSelected.size === 0;
  document.getElementById("hist-add-tag-selected").disabled = _histSelected.size === 0;
  document.getElementById("hist-replace-selected").disabled = _histSelected.size === 0;
  document.getElementById("hist-remove-selected").disabled = _histSelected.size === 0;
  document.getElementById("hist-sync-global-tags").disabled = _histSelected.size === 0;
  document.getElementById("hist-group-selected").disabled = _histSelected.size < 2;
  document.getElementById("hist-ungroup-selected").disabled = _histSelected.size === 0;
  _updateAudioToggleSelectedBtn();
  _updateFavBulkButtons();
}

// v1.41.1 GROUP-43 Phase 2-reuse：通常モードの既存タイル再利用描画
// - entry.id 一致 ＋ dataset.thumbId 一致のカードはそのまま再配置（GIF Worker セッション維持）
// - 不一致 or 不在は新規生成
// - 不要になった既存カードは GIF セッションを破棄して DOM から除去
// 参考：_partialRefreshGroupedDom 同様のパターン
function _renderHistoryGridNormalReuse(grid, pageSlice) {
  // 既存カードを entryId でインデックス化
  const existing = new Map();
  for (const el of Array.from(grid.children)) {
    if (el.classList && el.classList.contains("hist-card") && el.dataset && el.dataset.entryId) {
      existing.set(el.dataset.entryId, el);
    }
  }
  // hist-empty / hist-group-wrapper など hist-card 以外は破棄対象に回す
  // GROUP-95 v1.46.23：handle（左右 edge drag handle）は再描画で消失すると以降表示されなくなるため保持
  const others = Array.from(grid.children).filter(el => {
    if (el.classList && el.classList.contains("hist-card") && el.dataset && el.dataset.entryId) return false;
    if (el.classList && (el.classList.contains("history-grid-handle-left") || el.classList.contains("history-grid-handle-right"))) return false;
    return true;
  });
  for (const el of others) {
    _destroyGifSessionsInTree(el);
    el.remove();
  }

  // pageSlice 順に再配置
  let prev = null;
  for (const entry of pageSlice) {
    const ex = existing.get(entry.id);
    const sameThumb = ex && (ex.dataset.thumbId || "") === (entry.thumbId || "");
    if (ex && sameThumb) {
      // 既存カード再利用：選択状態・チェックボックスのみ同期
      const isSel = _histSelected.has(entry.id);
      ex.classList.toggle("selected", isSel);
      const cb = ex.querySelector(".hist-select-box");
      if (cb) cb.checked = isSel;
      // 順序を pageSlice に合わせる
      if (prev) {
        if (prev.nextSibling !== ex) grid.insertBefore(ex, prev.nextSibling);
      } else {
        if (grid.firstChild !== ex) grid.insertBefore(ex, grid.firstChild);
      }
      prev = ex;
      existing.delete(entry.id);
    } else {
      // 新規 or thumbId 不一致：作り直し
      if (ex) {
        _destroyGifSessionsInTree(ex);
        ex.remove();
        existing.delete(entry.id);
      }
      const card = document.createElement("div");
      card.className = "hist-card" + (_histSelected.has(entry.id) ? " selected" : "");
      _buildHistCardInner(card, entry);
      if (prev) {
        grid.insertBefore(card, prev.nextSibling);
      } else {
        grid.insertBefore(card, grid.firstChild);
      }
      prev = card;
    }
  }
  // 余った既存カードはセッション破棄＋ DOM 除去
  for (const orphan of existing.values()) {
    _destroyGifSessionsInTree(orphan);
    orphan.remove();
  }
}

function renderHistoryPager(total) {
  const totalPages = Math.max(1, Math.ceil(total / _histPageSize));

  function buildPager() {
    const frag = document.createDocumentFragment();
    if (total <= _histPageSize) return frag;

    const makeBtn = (p) => {
      const btn = document.createElement("button");
      btn.className = "hist-pager-btn" + (p === _histPage ? " current" : "");
      btn.textContent = String(p + 1);
      btn.disabled = (p === _histPage);
      btn.addEventListener("click", () => { _histPage = p; renderHistoryGrid(); });
      return btn;
    };
    const makeDots = () => {
      const s = document.createElement("span");
      s.className = "hist-pager-dots";
      s.textContent = "…";
      return s;
    };

    if (totalPages <= 5) {
      for (let p = 0; p < totalPages; p++) frag.appendChild(makeBtn(p));
    } else {
      frag.appendChild(makeBtn(0));
      const rStart = Math.max(1, _histPage - 2);
      const rEnd   = Math.min(totalPages - 2, _histPage + 2);
      if (rStart > 1) frag.appendChild(makeDots());
      for (let p = rStart; p <= rEnd; p++) frag.appendChild(makeBtn(p));
      if (rEnd < totalPages - 2) frag.appendChild(makeDots());
      frag.appendChild(makeBtn(totalPages - 1));
    }
    return frag;
  }

  ["hist-pager-top", "hist-pager-bottom"].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.innerHTML = "";
    el.appendChild(buildPager());
  });
}

/** グループ表示モード：同一 sessionId をまとめて1タイルに表示 */
// v1.36.0 GROUP-35-perf-B-2：page slice からグループを計算する純粋関数
function _computeHistoryGroups(entries) {
  const groups = [];
  const groupMap = new Map(); // sessionId → group index
  for (const entry of entries) {
    if (entry.sessionId) {
      if (groupMap.has(entry.sessionId)) {
        groups[groupMap.get(entry.sessionId)].items.push(entry);
      } else {
        groupMap.set(entry.sessionId, groups.length);
        groups.push({ sessionId: entry.sessionId, items: [entry] });
      }
    } else {
      groups.push({ sessionId: null, items: [entry] });
    }
  }
  return groups;
}

// v1.36.0 GROUP-35-perf-B-2：単独カードを生成（renderHistoryGrid 通常モード／グループ表示の単独カード共通）
function _buildSingleHistCard(entry) {
  const card = document.createElement("div");
  card.className = "hist-card" + (_histSelected.has(entry.id) ? " selected" : "");
  _buildHistCardInner(card, entry);
  return card;
}

function renderHistoryGridGrouped(grid, entries) {
  const groups = _computeHistoryGroups(entries);

  for (const group of groups) {
    if (!group.sessionId || group.items.length === 1) {
      // 通常カード（セッションなし or 1件のみ）
      grid.appendChild(_buildSingleHistCard(group.items[0]));
    } else {
      // グループカード
      grid.appendChild(_buildGroupWrapperElement(group));
    }
  }
}

// v1.36.0 GROUP-35-perf-B-2：グループ wrapper を独立 helper として抽出
// （差分更新 _partialRefreshGroupedDom から再利用するため）
function _buildGroupWrapperElement(group) {
  const first = group.items.at(-1); // 最初に保存した画像（unshiftで末尾が古い）
  const paths = Array.isArray(first.savePaths) ? first.savePaths : (first.savePath ? [first.savePath] : []);
  const primary = paths[0] ?? "";
  const date  = new Date(first.savedAt).toLocaleString("ja-JP");
  const tagHtml = (first.tags || [])
    .map(t => `<span class="hist-card-tag" data-tag="${escHtml(t)}">${escHtml(t)}</span>`).join("");

  // ラッパー（overflow: visible で展開エリアを外に出す）
  const wrapper = document.createElement("div");
  wrapper.className = "hist-group-wrapper";
  wrapper.dataset.sessionId = group.sessionId;
  wrapper.dataset.groupEntryIds = "|" + group.items.map(i => i.id).join("|") + "|";
  wrapper.style.cssText = "display:flex;flex-direction:column;gap:0;flex-shrink:0;width:220px;align-self:flex-start;";

  // 先頭カード（通常カードと同サイズ）
  const card = document.createElement("div");
  card.className = "hist-card hist-card-group";
  card.dataset.representativeId = first.id;
  card.style.cssText = "border-color:#e67e22;position:relative;width:220px;height:360px;";

  // 枚数バッジ
  const badge = document.createElement("div");
  badge.className = "hist-group-badge";
  badge.style.cssText = "position:absolute;top:4px;right:6px;z-index:2;font-size:10px;font-weight:700;" +
    "background:#e67e22;color:#fff;padding:1px 6px;border-radius:10px;pointer-events:none;";
  badge.textContent = `${group.items.length}枚`;

  // プレースホルダー
  const placeholder = document.createElement("div");
  placeholder.className = "hist-card-thumb-placeholder";

  // オーバーレイ（情報エリア）
  const overlay = document.createElement("div");
  overlay.className = "hist-card-overlay";
  overlay.innerHTML = `
    <div class="hist-card-body">
      <div class="hist-card-filename" title="${escHtml(first.filename)}">${escHtml(first.filename)} 他</div>
      <div class="hist-card-path" title="${escHtml(primary)}">${escHtml(primary || "（パスなし）")}</div>
      <div class="hist-card-tags">${tagHtml}</div>
      <div class="hist-card-date">${escHtml(date)}</div>
    </div>`;

  // 展開エリア（スクロール可能な横並び、後続クリック時に内容を構築）
  const expandArea = document.createElement("div");
  expandArea.className = "hist-group-expand-area";
  expandArea.style.cssText = "display:none;flex-direction:row;flex-wrap:wrap;gap:6px;" +
    "padding:8px;border:1px solid #e67e22;border-top:none;background:#fff8f0;" +
    "border-radius:0 0 8px 8px;max-height:600px;overflow-y:auto;";

  // グループ選択チェックボックス
  const groupChk = document.createElement("input");
  groupChk.type = "checkbox";
  groupChk.className = "hist-select-box hist-group-select-box";
  // 全アイテムが選択済みならチェック状態にする
  const allSelected = group.items.every(it => _histSelected.has(it.id));
  groupChk.checked = allSelected;
  groupChk.title = "グループ内を一括選択";
  groupChk.addEventListener("change", (e) => {
    for (const it of group.items) {
      if (e.target.checked) _histSelected.add(it.id);
      else                  _histSelected.delete(it.id);
    }
    // 展開エリア内の個別チェックボックスも同期
    expandArea.querySelectorAll(".hist-select-box").forEach(cb => {
      cb.checked = e.target.checked;
      cb.closest(".hist-card")?.classList.toggle("selected", e.target.checked);
    });
    document.getElementById("hist-delete-selected").disabled = _histSelected.size === 0;
    document.getElementById("hist-deselect-all").disabled = _histSelected.size === 0;
    document.getElementById("hist-add-tag-selected").disabled = _histSelected.size === 0;
    document.getElementById("hist-add-author-selected").disabled = _histSelected.size === 0;
    document.getElementById("hist-replace-selected").disabled = _histSelected.size === 0;
    document.getElementById("hist-remove-selected").disabled = _histSelected.size === 0;
    document.getElementById("hist-sync-global-tags").disabled = _histSelected.size === 0;
    document.getElementById("hist-group-selected").disabled = _histSelected.size < 2;
    document.getElementById("hist-ungroup-selected").disabled = _histSelected.size === 0;
    _updateAudioToggleSelectedBtn();
    _updateFavBulkButtons();
  });

  card.appendChild(badge);
  card.appendChild(groupChk);
  card.appendChild(placeholder);
  card.appendChild(overlay);

  // 展開ボタン（カードの下に分離）
  const expandBtn = document.createElement("button");
  expandBtn.className = "hist-card-btn hist-group-expand-btn";
  expandBtn.style.cssText = "width:100%;border-radius:0 0 8px 8px;border:1px solid #e67e22;border-top:2px solid #e67e22;" +
    "padding:4px;font-size:10px;cursor:pointer;background:#fff8f0;color:#c0622a;font-family:inherit;text-align:center;";
  expandBtn.textContent = `▶ 展開（${group.items.length}枚）`;

  wrapper.appendChild(card);
  wrapper.appendChild(expandBtn);
  wrapper.appendChild(expandArea);

  // 1枚目サムネイル
  const orderedItemsForLb = [...group.items].reverse();
  const allDataUrls = new Array(orderedItemsForLb.length).fill(null);
  if (first.thumbId) {
    if (_isGifEntry(first)) {
      // v1.40.0 GROUP-43 Phase 2：GIF 代表サムネは <canvas> + Worker
      const canvas = document.createElement("canvas");
      canvas.className = "hist-card-thumb";
      canvas.style.cursor = "zoom-in";
      canvas.addEventListener("click", async () => {
        if (!allDataUrls[0]) {
          try {
            const r = await browser.runtime.sendMessage({ type: "GET_THUMB_DATA_URL", thumbId: first.thumbId });
            if (r?.dataUrl) allDataUrls[0] = r.dataUrl;
          } catch (_) { /* ignore */ }
        }
        const _navData = _currentFilteredHistory ?? _historyData;
        const gIdx = _navData.findIndex(h => h.id === first.id);
        showGroupLightbox(allDataUrls, 0, orderedItemsForLb, { startEntryIndex: gIdx });
      });
      placeholder.replaceWith(canvas);
      // GROUP-142 Stage 3：INIT 失敗は onFallback で dataUrl 経路へ（代表サムネの fallback）。
      _initGifTile(canvas, first, () => _fallbackCanvasToImg(canvas, first, null))
        .catch(() => _fallbackCanvasToImg(canvas, first, null));
    } else {
      // GROUP-133 B：非GIF 代表サムネを binary（Blob URL）化。lightbox は allDataUrls[0]=null（初期値）
      // のままにして updateView が都度 GET_THUMB_DATA_URL で取り直す（card 用 Blob URL は load 後 revoke）。
      const _attachImgFromBlob = (blob) => {
        const url = URL.createObjectURL(blob);
        const img = document.createElement("img");
        img.className = "hist-card-thumb";
        img.style.cursor = "zoom-in";
        const _rv = () => { try { URL.revokeObjectURL(url); } catch (_) {} };
        img.addEventListener("load", _rv, { once: true });
        img.addEventListener("error", _rv, { once: true });
        img.addEventListener("click", () => {
          const _navData = _currentFilteredHistory ?? _historyData;
          const gIdx = _navData.findIndex(h => h.id === first.id);
          showGroupLightbox(allDataUrls, 0, orderedItemsForLb, { startEntryIndex: gIdx });
        });
        img.src = url;
        placeholder.replaceWith(img);
      };
      const cached = _frontCacheGet(first.thumbId);
      if (cached) {
        _attachImgFromBlob(cached);
      } else {
        // GROUP-133 A：background IPC でなく IDB 直読み（_getThumbBlob）。
        _getThumbBlob(first.thumbId)
          .then(r => {
            if (r.ok && r.blob) {
              _frontCachePut(first.thumbId, r.blob);
              _attachImgFromBlob(r.blob);
            }
          }).catch(() => {});
      }
    }
  }

  // タグクリック絞り込み
  overlay.querySelectorAll(".hist-card-tag").forEach(el => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      _applyTagFilter(el.dataset.tag.toLowerCase());
    });
  });

  // 展開ボタンイベント
  let expanded = false;
  expandBtn.addEventListener("click", () => {
    expanded = !expanded;
    expandArea.style.display = expanded ? "flex" : "none";
    expandBtn.textContent = expanded ? `▼ 折りたたむ` : `▶ 展開（${group.items.length}枚）`;
    expandBtn.style.borderRadius = expanded ? "0" : "0 0 8px 8px";
    if (expanded && expandArea.childElementCount === 0) {
      orderedItemsForLb.forEach((item, idx) => {
        const sub = document.createElement("div");
        sub.className = "hist-card";
        sub.style.cssText = "width:220px;height:360px;flex-shrink:0;";
        _buildHistCardInner(sub, item, (dataUrl) => {
          allDataUrls[idx] = dataUrl;
          const _navData = _currentFilteredHistory ?? _historyData;
          const gIdx = _navData.findIndex(h => h.id === item.id);
          showGroupLightbox(allDataUrls, idx, orderedItemsForLb, { startEntryIndex: gIdx });
        });
        expandArea.appendChild(sub);
      });
    }
  });

  return wrapper;
}

// v1.36.0 GROUP-35-perf-B-2：グループ表示モード時のグループ化／解除を差分更新する。
// 影響を受けない既存 wrapper / 単独カードはそのまま再 attach し、影響範囲のみ DOM を作り直す。
// renderHistoryGrid 全件再描画と比べ、_buildHistCardInner / btoa / structured clone deserialize を
// 影響範囲内のエントリ数に絞り込める。
//
// 引数 prevSessionIds：操作前に targets が属していた sessionId 集合
// group 化前：targets が前に持っていた sessionId（null は除外、変化判定用）
// ungroup 前：targets が解除前に属していた sessionId
// @spec 設計書類/画面別/01_設定画面_保存履歴タブ_詳細.md
function _partialRefreshGroupedDom(targetIds, prevSessionIds) {
  const grid = document.getElementById("hist-grid");
  if (!grid) return;

  // page slice を再計算（renderHistoryGrid と同じロジック）
  const hasTagFilter    = _histFilterTagChips.length > 0;
  const hasAuthorFilter = _histFilterAuthorChips.length > 0;
  const hasSourceFilter = !!_histSourceFilter;
  const hasFormatFilter = _histFormatFilter !== "all";
  const hasFavFilter    = _histFavFilter;
  const hasFilenameFilter = !!_histFilenameFilter; // v1.46.10 GROUP-21-a
  const isFiltering = hasTagFilter || hasAuthorFilter || hasSourceFilter || hasFormatFilter || hasFavFilter || hasFilenameFilter;
  const filtered = isFiltering
    ? _historyData.filter(e => _entryMatchesCurrentFilter(e))
    : _historyData;
  const totalFiltered = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalFiltered / _histPageSize));
  if (_histPage >= totalPages) _histPage = totalPages - 1;
  const pageSlice = filtered.slice(_histPage * _histPageSize, (_histPage + 1) * _histPageSize);

  const targetSet = new Set(targetIds);
  const affectedOldSids = new Set((prevSessionIds || []).filter(Boolean));

  // 既存 DOM を session/entry でインデックス化（影響を受けない要素は再 attach する）
  const existingWrappers = new Map(); // sessionId → wrapper element
  const existingCards    = new Map(); // entry.id → card element
  for (const el of grid.children) {
    if (el.classList.contains("hist-group-wrapper")) {
      const sid = el.dataset.sessionId;
      if (sid) existingWrappers.set(sid, el);
    } else if (el.classList.contains("hist-card") && el.dataset.entryId) {
      existingCards.set(el.dataset.entryId, el);
    }
  }

  // 新グルーピング計算
  const newGroups = _computeHistoryGroups(pageSlice);

  // 新グループのうち、targets を含む or 旧 sessionId が含まれていたものは「影響あり」として再構築
  // それ以外は既存 DOM を再 attach（DOM 操作なし）
  const newSidsAffected = new Set();
  for (const g of newGroups) {
    if (g.items.some(e => targetSet.has(e.id))) {
      if (g.sessionId) newSidsAffected.add(g.sessionId);
    }
  }

  // 一旦すべての子を detach（順序を再構築するため）
  while (grid.firstChild) grid.removeChild(grid.firstChild);

  // 新グルーピング順に DOM を再追加
  for (const group of newGroups) {
    const isAffectedSid = group.sessionId && (
      affectedOldSids.has(group.sessionId) || newSidsAffected.has(group.sessionId)
    );
    const containsTarget = group.items.some(e => targetSet.has(e.id));
    const isAffected = isAffectedSid || containsTarget;

    if (!group.sessionId || group.items.length === 1) {
      // 単独カード
      const entry = group.items[0];
      const existing = existingCards.get(entry.id);
      const sid = entry.sessionId || "";
      // 既存の単独カードをそのまま使える条件：
      // (1) DOM に存在する（過去ページ表示時に作られたもの）
      // (2) target でない
      // (3) 旧 sessionId（affectedOldSids）に該当しない（旧グループの残メンバー化ケースを除外）
      // (4) 新 sessionId（newSidsAffected）にも該当しない
      const canReuse = existing
        && !targetSet.has(entry.id)
        && !affectedOldSids.has(sid)
        && !newSidsAffected.has(sid);
      if (canReuse) {
        // 念のため selected クラス整合
        existing.classList.toggle("selected", _histSelected.has(entry.id));
        const cb = existing.querySelector(".hist-select-box");
        if (cb) cb.checked = _histSelected.has(entry.id);
        grid.appendChild(existing);
      } else {
        // 影響を受ける entry：新規構築（targets が単独化したケースなど）
        grid.appendChild(_buildSingleHistCard(entry));
      }
    } else {
      // グループ wrapper
      const existing = existingWrappers.get(group.sessionId);
      if (existing && !isAffected) {
        // 影響を受けない既存グループ：そのまま再 attach
        grid.appendChild(existing);
      } else {
        // 影響を受ける（新規グループ・メンバー変更）：新規構築
        grid.appendChild(_buildGroupWrapperElement(group));
      }
    }
  }

  // v1.40.0 GROUP-43 Phase 2：再 attach されなかった旧 DOM 要素は
  // 棄てられるため、それらに含まれる GIF Worker セッションをクリーンアップ
  for (const el of existingWrappers.values()) {
    if (el && !el.parentNode) _destroyGifSessionsInTree(el);
  }
  for (const el of existingCards.values()) {
    if (el && !el.parentNode) _destroyGifSessionsInTree(el);
  }
}

/**
 * hist-card の内部HTML・イベントを構築する共通関数
 * renderHistoryGrid と renderHistoryGridGrouped の両方から使用
 */
// setupHistoryTab内で代入される（スコープ外から参照するため）
let _updateSelectAllBtn = () => {};

/** タグチップクリックで絞り込みを切り替える共通処理 */
function _applyTagFilter(tag) {
  const prevLen = _histFilterTagChips.length;
  const t = (tag || "").trim().toLowerCase();
  if (!t) return;
  const chips = [..._histFilterTagChips];
  const idx = chips.indexOf(t);
  if (idx !== -1) chips.splice(idx, 1);
  else chips.push(t);
  _histFilterTagChips = chips;
  _histFilterTag = chips.join(" "); // shadow
  _histPage = 0;
  // 表示同期（チップ UI 側を直接再描画させる）
  const wrap = document.getElementById("hist-filter-wrap");
  if (wrap) {
    Array.from(wrap.querySelectorAll(".hist-chip")).forEach(c => c.remove());
    const input = document.getElementById("hist-filter");
    chips.forEach(chip => {
      const span = document.createElement("span");
      span.className = "hist-chip";
      span.textContent = chip;
      const btn = document.createElement("button");
      btn.textContent = "×"; btn.title = "削除";
      btn.addEventListener("click", (e) => { e.stopPropagation(); e.preventDefault(); _applyTagFilter(chip); });
      span.appendChild(btn);
      if (input) wrap.insertBefore(span, input);
    });
  }
  document.getElementById("hist-filter-clear").style.display = chips.length ? "" : "none";
  _updateSelectAllBtn();
  if (prevLen === 0 && chips.length > 0) {
    // 絞り込み開始：スクロール位置を記憶
    const grid = document.getElementById("hist-grid");
    _histScrollPos = grid?.scrollTop ?? 0;
  }
  renderHistoryGrid();
}

function _applyAuthorFilter(author) {
  const a = (author || "").trim().toLowerCase();
  const chips = a ? [a] : [];
  _histFilterAuthorChips = chips;
  _histAuthorFilter = chips.join(" "); // shadow
  _histPage = 0;
  const wrap = document.getElementById("hist-author-filter-wrap");
  const input = document.getElementById("hist-author-filter");
  const clear = document.getElementById("hist-author-filter-clear");
  if (wrap) {
    Array.from(wrap.querySelectorAll(".hist-chip")).forEach(c => c.remove());
    chips.forEach(chip => {
      const span = document.createElement("span");
      span.className = "hist-chip author";
      span.textContent = chip;
      const btn = document.createElement("button");
      btn.textContent = "×"; btn.title = "削除";
      btn.addEventListener("click", (e) => { e.stopPropagation(); e.preventDefault(); _applyAuthorFilter(""); });
      span.appendChild(btn);
      if (input) wrap.insertBefore(span, input);
    });
  }
  if (clear) clear.style.display = chips.length ? "" : "none";
  _updateSelectAllBtn();
  renderHistoryGrid();
}

/**
 * 現在の絞り込み条件にエントリが合致するか判定
 * タイル差分更新時に、編集結果が絞り込み条件から外れたか判定するために使用。
 * v1.21.1 以降、タグ・権利者ともチップ配列を参照する。
 * - タグ：チップごと完全一致（v1.19.1 仕様踏襲）、AND/OR は `_histFilterMode`
 * - 権利者：チップごと部分一致（従来の substring 挙動を踏襲）、AND/OR は `_histFilterMode`
 * - タグ・権利者の両方が有効なときの組合せも `_histFilterMode` に従う
 */
function _entryMatchesCurrentFilter(entry) {
  const hasTagFilter    = _histFilterTagChips.length > 0;
  const hasAuthorFilter = _histFilterAuthorChips.length > 0;
  const hasSourceFilter = !!_histSourceFilter;
  const hasFormatFilter = _histFormatFilter !== "all";
  const hasFavFilter    = _histFavFilter; // v1.37.0 GROUP-36-fav-filter
  // v1.46.10 GROUP-21-a：ファイル名絞り込み（部分一致、case insensitive）
  const hasFilenameFilter = !!_histFilenameFilter;
  if (!hasTagFilter && !hasAuthorFilter && !hasSourceFilter && !hasFormatFilter && !hasFavFilter && !hasFilenameFilter) return true;

  // v1.37.0 GROUP-36-fav-filter：お気に入りフィルタ（AND 結合）
  if (hasFavFilter && !entry.favorite) return false;

  // v1.32.2 GROUP-28 mvdl：形式フィルター
  if (_histFormatFilter === "gif" && !/\.gif$/i.test(entry.filename || "")) return false;
  if (_histFormatFilter === "audio" && !entry.audioFilename) return false;

  // v1.46.10 GROUP-21-a：filename 部分一致（AND 結合、他フィルタと並列）
  if (hasFilenameFilter) {
    const fname = (entry.filename || "").toLowerCase();
    if (!fname.includes(_histFilenameFilter.toLowerCase())) return false;
  }

  const entryTags = (entry.tags || []).map(t => t.toLowerCase());
  const tagMatch = !hasTagFilter || (
    _histFilterMode === "and"
      ? _histFilterTagChips.every(chip => entryTags.some(t => t === chip))
      : _histFilterTagChips.some(chip => entryTags.some(t => t === chip))
  );
  const eAuthors = getEntryAuthors(entry).map(a => a.toLowerCase());
  const authorMatch = !hasAuthorFilter || (
    _histFilterMode === "and"
      ? _histFilterAuthorChips.every(chip => eAuthors.some(a => a.includes(chip)))
      : _histFilterAuthorChips.some(chip => eAuthors.some(a => a.includes(chip)))
  );
  const sourceMatch = !hasSourceFilter || (
    _histSourceFilter === "external_import" ? entry.source === "external_import"
    : entry.source !== "external_import"
  );
  let tagAuthorMatch;
  if (hasTagFilter && hasAuthorFilter) {
    tagAuthorMatch = _histFilterMode === "and" ? (tagMatch && authorMatch) : (tagMatch || authorMatch);
  } else {
    tagAuthorMatch = tagMatch && authorMatch;
  }
  return tagAuthorMatch && sourceMatch;
}

/**
 * 指定エントリに対応するタイルDOM要素群を返す
 * - 通常カード: 直接の hist-card
 * - グループカード: グループ内のアイテムなら、グループのラッパー親要素と、展開エリア内の個別カードも含める
 * 戻り値: { individualCards: NodeList相当の配列, groupWrappers: 該当する場合のグループwrapper配列 }
 */
function _findHistCardsByEntryId(entryId) {
  const grid = document.getElementById("hist-grid");
  if (!grid) return { individualCards: [], groupWrappers: [] };
  // grid 直下の通常カードのみ（グループwrapper内の子カードは除外）
  const individualCards = [...grid.querySelectorAll(`:scope > .hist-card[data-entry-id="${entryId}"]`)];
  const groupWrappers = [...grid.querySelectorAll(`.hist-group-wrapper[data-group-entry-ids*="|${entryId}|"]`)];
  return { individualCards, groupWrappers };
}

/**
 * エントリ1件分のタイルを差分更新する
 * - 絞り込み条件に合致しなければタイルを非表示（削除）
 * - 合致すれば _buildHistCardInner で再構築
 * - グループ表示中で該当エントリがグループ先頭なら、グループカードの代表表示も更新
 * - グループ件数が変動した場合はバッジも更新
 */
// v1.39.1 GROUP-42-b：単一エントリの保存履歴カードを部分更新（GIF 再デコード回避）
//
// ## 役割
// - 既存の hist-card 要素を保持したまま、変更があったフィールドだけ DOM 更新
// - thumb-wrap（GIF/サムネ <img>・音声アイコン・お気に入りハート）には触らない → GIF アニメ再デコード起こらない
// - 新フィールドや handler を追加した時は本関数も更新する（再登録漏れ対策）
//
// ## 更新対象フィールド
// 1. tags（.hist-card-tags 内）：innerHTML 更新＋ click handler 再登録
// 2. authors（.hist-card-author-row）：0↔1+ の追加削除も対応＋ click handler 再登録
// 3. primary path（.hist-card-path text + open-folder/open-file 各 btn の title）
//
// ## 再登録が必要な handler（要・部分更新後に必ず attach）
// - .hist-card-tag click → _applyTagFilter
// - .hist-tag-del-btn click → タグ削除ロジック
// - .hist-card-author click → _applyAuthorFilter
//
// ## 触らないため再登録不要な handler
// - .hist-select-box / .hist-card-thumb-wrap 配下（img / audio-icon / fav-btn）
// - .hist-card-pageurl / .hist-card-btn.* （open-folder / open-file / del / info-edit）
// - .hist-info-editor 内部要素（パネル全体）
//
// 詳細は 設計書類\11_部分更新_ハンドラ再登録ポリシー.md
function _updateHistCardFields(card, entry) {
  // (1) tags
  const tagsEl = card.querySelector(".hist-card-tags");
  if (tagsEl) {
    tagsEl.innerHTML = (entry.tags || [])
      .map(t => `<span class="hist-card-tag" data-tag="${escHtml(t)}">${escHtml(t)}<button class="hist-tag-del-btn delete-guarded" data-tag="${escHtml(t)}" title="${escHtml(t)}を削除" tabindex="-1">×</button></span>`)
      .join("");
    tagsEl.querySelectorAll(".hist-card-tag").forEach(el => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        _applyTagFilter(el.dataset.tag.toLowerCase());
      });
    });
    tagsEl.querySelectorAll(".hist-tag-del-btn").forEach(btn => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const tag = btn.dataset.tag;
        if (!confirm(`「${tag}」をこの履歴から削除しますか？`)) return;
        // v1.46.40 GROUP-118：全件 read/clear+put をやめ、in-memory の該当 entry を更新して差分 put。
        const target = (_historyData || []).find(h => h.id === entry.id);
        if (target) {
          target.tags = (target.tags || []).filter(t => t !== tag);
          await _patchSaveHistory({ put: [target] });
          _refreshHistCardByEntryId(entry.id);
          _updateHistCount();
        }
      });
    });
  }

  // (2) authors（無→有・有→無の追加削除も対応）
  const entryAuthors = getEntryAuthors(entry);
  const authorHtml = entryAuthors
    .map(a => `<span class="hist-card-author" data-author="${escHtml(a)}">✏️ ${escHtml(a)}</span>`)
    .join("");
  let authorRow = card.querySelector(".hist-card-author-row");
  if (entryAuthors.length > 0) {
    if (!authorRow) {
      authorRow = document.createElement("div");
      authorRow.className = "hist-card-author-row";
      const tagsRow = card.querySelector(".hist-card-tags");
      if (tagsRow?.parentNode) tagsRow.parentNode.insertBefore(authorRow, tagsRow);
    }
    authorRow.innerHTML = authorHtml;
    authorRow.querySelectorAll(".hist-card-author").forEach(el => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        _applyAuthorFilter(el.dataset.author.toLowerCase());
      });
    });
  } else if (authorRow) {
    authorRow.remove();
  }

  // (3) primary path（表示テキスト＋ボタン title 同期）
  const paths = Array.isArray(entry.savePaths) ? entry.savePaths : (entry.savePath ? [entry.savePath] : []);
  const primary = paths[0] ?? "";
  const pathEl = card.querySelector(".hist-card-path");
  if (pathEl) {
    pathEl.title = primary;
    pathEl.textContent = primary || "（パスなし）";
  }
  const openFolderBtn = card.querySelector(".hist-card-btn.open-folder");
  if (openFolderBtn) openFolderBtn.title = primary;
  const openFileBtn = card.querySelector(".hist-card-btn.open-file");
  if (openFileBtn) openFileBtn.title = primary && entry.filename ? `${primary}\\${entry.filename}` : "";
}

function _refreshHistCardByEntryId(entryId) {
  const entry = _historyData.find(h => h.id === entryId);
  const { individualCards, groupWrappers } = _findHistCardsByEntryId(entryId);

  // エントリが削除されている、または絞り込み合致しない場合は非表示
  const shouldHide = !entry || !_entryMatchesCurrentFilter(entry);

  // 通常カード側
  for (const card of individualCards) {
    if (shouldHide) {
      // v1.40.0 GROUP-43 Phase 2：除去前に GIF Worker セッションを片付ける
      _destroyGifSessionsInTree(card);
      card.remove();
      continue;
    }
    // v1.39.1 GROUP-42-b：thumb-wrap を含む既存 DOM を保持し、変更フィールドのみ部分更新
    _updateHistCardFields(card, entry);
    card.className = "hist-card" + (_histSelected.has(entry.id) ? " selected" : "");
  }

  // グループカード側（グループ表示モード）
  for (const wrapper of groupWrappers) {
    _refreshGroupWrapper(wrapper, entryId, shouldHide ? null : entry);
  }
}

/**
 * グループwrapperの中の指定エントリを更新・削除する
 * - 展開エリア内の該当子カードを再構築 or 削除
 * - グループ先頭（代表表示）に影響する場合は代表カードも更新
 * - バッジの枚数も更新
 * - グループが空 or 1件になった場合は wrapper ごと削除（次回描画で通常カードに戻る）
 */
function _refreshGroupWrapper(wrapper, entryId, entryOrNull) {
  const sessionId = wrapper.dataset.sessionId;
  if (!sessionId) return;
  // 現在の _historyData からグループを再構築
  const items = _historyData.filter(h => h.sessionId === sessionId && _entryMatchesCurrentFilter(h));
  if (items.length <= 1) {
    // グループ解体（0件 or 1件になった）→ 順序維持のため全体再描画にフォールバック
    renderHistoryGrid();
    return;
  }

  // データ属性 data-group-entry-ids を更新
  wrapper.dataset.groupEntryIds = "|" + items.map(i => i.id).join("|") + "|";

  // 展開エリア内の該当子カードを更新・削除
  const expandArea = wrapper.querySelector(".hist-group-expand-area");
  if (expandArea) {
    const childCards = [...expandArea.querySelectorAll(`.hist-card[data-entry-id="${entryId}"]`)];
    for (const child of childCards) {
      if (!entryOrNull) {
        // v1.40.0 GROUP-43 Phase 2：除去前に GIF Worker セッションを片付け
        _destroyGifSessionsInTree(child);
        child.remove();
      } else {
        // v1.39.1 GROUP-42-b：thumb-wrap を含む既存 DOM を保持し、変更フィールドのみ部分更新
        _updateHistCardFields(child, entryOrNull);
        child.className = "hist-card" + (_histSelected.has(entryOrNull.id) ? " selected" : "");
      }
    }
  }

  // バッジ更新
  const badge = wrapper.querySelector(".hist-group-badge");
  if (badge) badge.textContent = `${items.length}枚`;
  // 展開ボタンのラベル更新
  const expandBtn = wrapper.querySelector(".hist-group-expand-btn");
  if (expandBtn) {
    const expanded = expandArea && expandArea.style.display !== "none";
    expandBtn.textContent = expanded ? `▼ 折りたたむ` : `▶ 展開（${items.length}枚）`;
  }
  // グループチェックボックス状態更新
  const groupChk = wrapper.querySelector(".hist-group-select-box");
  if (groupChk) {
    groupChk.checked = items.every(it => _histSelected.has(it.id));
  }

  // 代表カード（グループ先頭）の表示を更新
  // グループ先頭は items.at(-1)（古いものが代表）
  const representative = items.at(-1);
  const representativeCard = wrapper.querySelector(":scope > .hist-card.hist-card-group");
  if (representativeCard && representative) {
    // data-entry-id と data-representative-id を更新
    representativeCard.dataset.representativeId = representative.id;
    const overlay = representativeCard.querySelector(".hist-card-overlay");
    if (overlay) {
      const paths = Array.isArray(representative.savePaths) ? representative.savePaths : (representative.savePath ? [representative.savePath] : []);
      const primary = paths[0] ?? "";
      const date = new Date(representative.savedAt).toLocaleString("ja-JP");
      const tagHtml = (representative.tags || [])
        .map(t => `<span class="hist-card-tag" data-tag="${escHtml(t)}">${escHtml(t)}</span>`).join("");
      overlay.innerHTML = `
        <div class="hist-card-body">
          <div class="hist-card-filename" title="${escHtml(representative.filename)}">${escHtml(representative.filename)} 他</div>
          <div class="hist-card-path" title="${escHtml(primary)}">${escHtml(primary || "（パスなし）")}</div>
          <div class="hist-card-tags">${tagHtml}</div>
          <div class="hist-card-date">${escHtml(date)}</div>
        </div>`;
      // タグクリック配線
      overlay.querySelectorAll(".hist-card-tag").forEach(el => {
        el.addEventListener("click", (e) => {
          e.stopPropagation();
          _applyTagFilter(el.dataset.tag.toLowerCase());
        });
      });
    }
  }
}

/**
 * エントリ1件をDOMから削除（個別タイル削除ボタン用）
 * - 通常カードなら要素ごと削除
 * - グループカード内なら展開エリア内の該当子カード削除 + バッジ更新
 */
function _removeHistCardByEntryId(entryId) {
  _refreshHistCardByEntryId(entryId);
}

/** 保存履歴タブのツールバーボタンの disabled 状態を現在の選択数に応じて更新 */
function _updateHistToolbarButtons() {
  const n = _histSelected.size;
  const set = (id, disabled) => { const el = document.getElementById(id); if (el) el.disabled = disabled; };
  set("hist-delete-selected", n === 0);
  set("hist-deselect-all", n === 0);
  set("hist-add-tag-selected", n === 0);
  set("hist-add-author-selected", n === 0);
  set("hist-sync-global-tags", n === 0);
  set("hist-group-selected", n < 2);
  set("hist-ungroup-selected", n === 0);
  // v1.37.0 GROUP-36-fav-bulk
  set("hist-fav-add-selected", n === 0);
  set("hist-fav-remove-selected", n === 0);
}

/** 件数表示を現在の絞り込み状態に応じて更新 */
function _updateHistCount() {
  const countEl = document.getElementById("hist-count");
  if (!countEl) return;
  const hasTagFilter    = _histFilterTagChips.length > 0;
  const hasAuthorFilter = _histFilterAuthorChips.length > 0;
  const hasSourceFilter = !!_histSourceFilter;
  const hasFormatFilter = _histFormatFilter !== "all";
  const hasFavFilter    = _histFavFilter;
  const isFiltering = hasTagFilter || hasAuthorFilter || hasSourceFilter || hasFormatFilter || hasFavFilter;
  const filtered = isFiltering
    ? _historyData.filter(_entryMatchesCurrentFilter)
    : _historyData;
  const totalFiltered = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalFiltered / _histPageSize));
  const suffix = isFiltering ? "（絞り込み中）" : "";
  if (totalFiltered <= _histPageSize) {
    countEl.textContent = `${totalFiltered} 件${suffix}`;
  } else {
    countEl.textContent = `${_histPage + 1}/${totalPages} ページ（全 ${totalFiltered} 件${suffix ? "・絞り込み中" : ""}）`;
  }
  _currentFilteredHistory = isFiltering ? filtered : null;
}

// ================================================================
// v1.31.4 GROUP-28 mvdl：保存履歴カードの音声再生制御
// v1.32.0 GROUP-28 mvdl Phase 2：複数エントリ同時再生＋Lightbox / viewer 対応
// ================================================================
// - entry.id をキーに <audio> / Blob URL をキャッシュ（複数回再生の高速化）
// - v1.32.0：**複数エントリを同時再生可能**（以前の単一制限を撤廃）
// - クリックで toggle（停止中 → 再生、再生中 → 停止）
// - アイコン状態は data-muted 属性で切替（CSS 側で背景色変更）
// - Lightbox / viewer からも同じ API を呼出可能に _toggleEntryAudio として公開
// ================================================================
const _histAudioCache = new Map();   // entry.id → {audio: HTMLAudioElement, blobUrl: string}
const _histAudioPlayingIds = new Set(); // 現在再生中の entry.id の集合（複数同時 OK）

// GROUP-142 音声残留対策（v1.50.2）：entry の「データ削除」時に音声資源を完全に葬る一元ヘルパー。
// 呼出点＝_patchSaveHistory（ローカル削除の choke point）と _phaseC3PatchHistoryData（クロス
// コンテキスト削除）。音声残留 2 回目の再発（削除後も鳴り続ける）を受けた全数調査で、削除系
// 6 経路すべてが音声 4 要素（pause / cache / blobUrl / playingIds）を放置していたことが判明。
// 表示から消えただけ（フィルタ・ページ送り）は従来仕様どおり継続再生＝ここでは呼ばない。
function _releaseHistAudio(entryId) {
  if (!entryId) return;
  const cached = _histAudioCache.get(entryId);
  if (cached) {
    try { cached.audio.pause(); cached.audio.currentTime = 0; } catch (_) {}
    try { if (cached.blobUrl) URL.revokeObjectURL(cached.blobUrl); } catch (_) {}
    _histAudioCache.delete(entryId);
  }
  _histAudioPlayingIds.delete(entryId);
  // コアの追従は pause 検知で自己停止するが、明示解除で確実化（rAF を即座に畳む）。
  // token=entryId 指定で「この entry が駆動中の時だけ」解除（同一サムネ共有タイルで別 entry が
  // 後勝ち駆動中の場合、生存側の追従を誤って止めない。レビュー P2 対応）
  for (const tile of _gifSessions.values()) {
    if (tile.entryId === entryId && tile.player && tile.player.unfollow) {
      try { tile.player.unfollow(entryId); } catch (_) {}
    }
  }
  // クロスコンテキスト削除では DOM 除去が別経路のため、残存ボタンの表示も戻す
  _updateAudioButtonsForEntry(entryId, false);
}

function _updateAudioButtonsForEntry(entryId, playing) {
  // DOM 上の該当エントリの🔇/🔊ボタン（複数箇所：hist-card / Lightbox）を一括更新
  document.querySelectorAll(`.hist-card-audio-icon[data-audio-entry-id="${entryId}"]`).forEach(btn => {
    btn.dataset.muted = playing ? "0" : "1";
    btn.textContent = playing ? "🔊" : "🔇";
  });
}

async function _toggleHistAudio(entry, btn) {
  // 既にこのエントリが再生中なら停止。
  // GROUP-142 Stage 3 追補（P1-B）：協調ループの GIF master 待機フェーズは audio.paused && ended の
  // まま追従が生きている＝「再生中」。!paused だけで判定すると待機中に停止できず再生し直してしまう。
  const existing = _histAudioCache.get(entry.id);
  const _gtile0 = entry.thumbId ? _gifSessionsByThumbId.get(entry.thumbId) : null;
  const _following0 = !!(_gtile0 && _gtile0.player && _gtile0.player.isFollowing && _gtile0.player.isFollowing());
  if ((existing && existing.audio && !existing.audio.paused) || _following0) {
    try { existing.audio.pause(); existing.audio.currentTime = 0; } catch (_) {}
    if (_gtile0 && _gtile0.player && _gtile0.player.unfollow) _gtile0.player.unfollow();
    _histAudioPlayingIds.delete(entry.id);
    _updateAudioButtonsForEntry(entry.id, false);
    return;
  }

  // GROUP-28：音声は GIF タイルのアニメ準備（ready）前には開始しない（読込前に押すと、
  // 後から始まる GIF アニメと音声がズレる report 由来）。ready 前のアニメセッションがある
  // 時だけブロックし、静止画 fallback（セッション無し）・非 GIF は素通りさせる（永久ブロック防止）。
  {
    const gtile = entry.thumbId ? _gifSessionsByThumbId.get(entry.thumbId) : null;
    if (gtile && gtile.player && !gtile.player.isReady()) {
      const t0 = btn.textContent;
      btn.textContent = "⏳";
      setTimeout(() => { try { btn.textContent = t0; } catch (_) {} }, 900);
      return;
    }
  }

  // v1.32.0：他エントリは停止しない（複数同時再生）

  // 必要データ
  const paths = Array.isArray(entry.savePaths) ? entry.savePaths : (entry.savePath ? [entry.savePath] : []);
  const primary = paths[0];
  if (!primary || !entry.audioFilename) {
    console.warn(`[hist-audio] パス情報がありません`, { entry });
    return;
  }
  const audioPath = `${primary.replace(/[\\/]+$/, "")}\\${entry.audioFilename}`;

  btn.disabled = true;
  const originalText = btn.textContent;
  btn.textContent = "⏳";

  try {
    let cached = _histAudioCache.get(entry.id);
    if (!cached) {
      // v1.31.9：FETCH_FILE_AS_DATAURL は内部で Python の READ_FILE_BASE64 を呼び出し
      // 非 GIF ファイルは PIL で画像として開こうとして UnidentifiedImageError になる。
      // 音声 (.webm / .mp3 等) は READ_FILE_CHUNKS_B64 を直接使って PIL を迂回する。
      // 共有部品化 Stage 1：READ_FILE_CHUNKS_B64 → Blob の組立を BTFiles に一本化（挙動不変）
      const blob = await BTFiles.readFileChunksBlob(audioPath, entry.audioMimeType || "audio/webm");
      if (!blob) {
        console.warn(`[hist-audio] 音声読込失敗`, { path: audioPath });
        btn.disabled = false;
        btn.textContent = originalText;
        return;
      }
      const blobUrl = URL.createObjectURL(blob);
      const audio = new Audio(blobUrl);
      audio.loop = true; // GIF は自動ループなのでそれに合わせる
      cached = { audio, blobUrl };
      _histAudioCache.set(entry.id, cached);
    }

    await cached.audio.play();
    // GROUP-142 案 B：GIF タイル（ready・delay 表あり）があれば音声追従駆動へ切替。
    // 対象外（非 GIF・静止画 fallback 等）は何も起きず従来どおり独立再生。
    _gifAudioFollowStart(entry, cached.audio);
    // v1.32.0：再生終了時（何らかで pause 状態に）も UI を戻す。
    // GROUP-142 Stage 3：協調ループは GIF>音声のとき audio.loop=false にして音声を
    // 毎サイクル鳴り切らせ audio.play() で再起動する。この「自然 end の pause」を停止と誤認すると
    // _histAudioPlayingIds から entry が抜けボタンが🔇化する（F1）。追従駆動中は停止扱いにしない。
    cached.audio.onpause = () => {
      const t = entry.thumbId ? _gifSessionsByThumbId.get(entry.thumbId) : null;
      if (t && t.player && t.player.isFollowing && t.player.isFollowing()) return;
      if (cached.audio.ended || cached.audio.currentTime === 0) {
        _histAudioPlayingIds.delete(entry.id);
        _updateAudioButtonsForEntry(entry.id, false);
      }
    };
    _histAudioPlayingIds.add(entry.id);
    _updateAudioButtonsForEntry(entry.id, true);
    btn.dataset.muted = "0";
    btn.textContent = "🔊";
  } catch (err) {
    console.warn(`[hist-audio] 音声再生エラー`, err);
    btn.textContent = originalText;
  } finally {
    btn.disabled = false;
  }
}

// v1.33.0 GROUP-32-b：選択した保存履歴の音声を一括でトグル（全停止 or 全再生）
// - 選択エントリのうち少なくとも 1 件が再生中なら全停止
// - 全て停止中なら音声ありエントリ全てを再生
function _hasPlayingAudioInSelection() {
  for (const id of _histSelected) {
    if (_histAudioPlayingIds.has(id)) return true;
  }
  return false;
}

function _selectedEntriesWithAudio() {
  return _historyData.filter(e => _histSelected.has(e.id) && e.audioFilename);
}

function _updateAudioToggleSelectedBtn() {
  const btn = document.getElementById("hist-audio-toggle-selected");
  if (!btn) return;
  const hasAudio = _selectedEntriesWithAudio().length > 0;
  btn.disabled = !hasAudio;
  if (hasAudio) {
    btn.textContent = _hasPlayingAudioInSelection() ? "🔇 音声 OFF" : "🔊 音声 ON";
  } else {
    btn.textContent = "🔊 音声 ON/OFF";
  }
}

// v1.37.0 GROUP-36-fav-bulk：選択中のお気に入り追加/解除ボタンの活性状態を更新
// - 追加：選択件数 > 0 で活性
// - 解除：選択件数 > 0 で活性（個別判定はせず、単純に選択時のみ押下可能）
function _updateFavBulkButtons() {
  const n = _histSelected.size;
  const addBtn    = document.getElementById("hist-fav-add-selected");
  const removeBtn = document.getElementById("hist-fav-remove-selected");
  if (addBtn)    addBtn.disabled    = n === 0;
  if (removeBtn) removeBtn.disabled = n === 0;
}

async function _toggleAudioSelected() {
  const targets = _selectedEntriesWithAudio();
  if (targets.length === 0) return;
  const shouldStop = _hasPlayingAudioInSelection();
  // v1.41.4 GROUP-44：処理中モーダル
  showBusyModal(shouldStop ? "音声停止中…" : "音声再生開始中…", `${targets.length} 件`);
  try {
    if (shouldStop) {
      // 再生中のものを一括停止。
      // GROUP-142 Stage 3 追補（P1-B）：協調ループの GIF master 待機フェーズ（paused && ended・追従中）
      // も停止対象にする（!paused だけだとスキップされ停止できない）
      for (const entry of targets) {
        const cached = _histAudioCache.get(entry.id);
        const gtile = entry.thumbId ? _gifSessionsByThumbId.get(entry.thumbId) : null;
        const following = !!(gtile && gtile.player && gtile.player.isFollowing && gtile.player.isFollowing());
        if ((cached && cached.audio && !cached.audio.paused) || following) {
          try { cached.audio.pause(); cached.audio.currentTime = 0; } catch (_) {}
          if (gtile && gtile.player && gtile.player.unfollow) gtile.player.unfollow();
          _histAudioPlayingIds.delete(entry.id);
          _updateAudioButtonsForEntry(entry.id, false);
        }
      }
    } else {
      // 停止中のものを一括再生（_toggleHistAudio は再生中なら停止する挙動なので、停止中のみ直接呼ぶ）
      for (const entry of targets) {
        if (_histAudioPlayingIds.has(entry.id)) continue;
        // ダミー btn を用意して _toggleHistAudio を再利用
        const iconBtn = document.querySelector(`.hist-card-audio-icon[data-audio-entry-id="${entry.id}"]`);
        if (iconBtn) {
          await _toggleHistAudio(entry, iconBtn);
        } else {
          // DOM にボタンがない（別ページ等）場合はダミー element で呼出
          const dummy = document.createElement("button");
          await _toggleHistAudio(entry, dummy);
        }
      }
    }
    completeBusyModal(shouldStop ? `${targets.length} 件停止しました` : `${targets.length} 件再生開始しました`);
  } finally { hideBusyModal(); }
  _updateAudioToggleSelectedBtn();
}

// v1.37.0 GROUP-36-fav → v1.38.0：単一エントリのお気に入りトグル（オプティミスティック更新）
// - クリック直後に DOM／メモリを即時反映（体感即時）
// - storage.local.set は裏で実行、失敗時は DOM／メモリを元に戻してエラー表示
// - 別タブ／modal 側の表示は次回開いたタイミングで反映される
async function _toggleEntryFavorite(entryId) {
  // 現在値の確定（メモリ優先、なければ storage 同期前の保険として false）
  const memEntry = (_historyData || []).find(e => e.id === entryId);
  const prev = !!memEntry?.favorite;
  const next = !prev;

  // ① 即時 UI 反映：メモリ＋ DOM＋（必要なら）当該タイルのみ除去
  if (memEntry) memEntry.favorite = next;
  _updateFavButtonsForEntry(entryId, next);
  let removedFromFilter = false;
  if (_histFavFilter && !next) {
    // v1.39.1 GROUP-42-b：fav-filter ON で当該エントリが外れる時、全体再描画ではなく
    // 該当タイルだけ DOM 除去（他の GIF タイルの再デコードを避ける）
    _histSelected.delete(entryId);
    const { individualCards, groupWrappers } = _findHistCardsByEntryId(entryId);
    for (const card of individualCards) {
      _destroyGifSessionsInTree(card); // v1.40.0 GROUP-43 Phase 2
      card.remove();
    }
    for (const wrapper of groupWrappers) {
      _refreshGroupWrapper(wrapper, entryId, null);
    }
    _updateHistCount();
    removedFromFilter = true;
  }

  // ② 裏で永続化、失敗時はロールバック
  try {
    // v1.46.40 GROUP-118：全件 read（getAll）＋全件 clear+put をやめ、該当 entry のみ差分更新。
    // memEntry は _historyData 上の表示中エントリで、favorite は ① で next 済。これを put するだけ。
    if (!memEntry) throw new Error("saveHistory にエントリが見つかりません");
    await _patchSaveHistory({ put: [memEntry] });
  } catch (err) {
    // ロールバック：DOM／メモリを元に戻す
    if (memEntry) memEntry.favorite = prev;
    _updateFavButtonsForEntry(entryId, prev);
    if (removedFromFilter) {
      // フィルタ ON で除去したタイルを取り戻すため、全体再描画にフォールバック
      // （ロールバック経路は稀なので GIF 再デコードコストは許容）
      renderHistoryGrid();
    }
    console.warn("[fav] お気に入りトグル失敗、ロールバック", err);
    showStatus(`⚠️ お気に入りの保存に失敗しました（${err.message || err}）`, true);
  }
}

// v1.37.0 GROUP-36-fav：選択した複数エントリへ favorite を一括で代入
// v1.39.1 GROUP-42-b：fav-filter ON で外れた場合、全体再描画ではなく該当タイルのみ除去
async function _setBulkFavorite(targetIds, value) {
  if (!targetIds || targetIds.length === 0) return 0;
  // v1.46.40 GROUP-118：全件 read/clear+put をやめ、in-memory _historyData の該当 entry を更新して差分 put。
  const idSet = new Set(targetIds);
  const changedEntries = [];
  for (const e of (_historyData || [])) {
    if (e && idSet.has(e.id) && !!e.favorite !== !!value) {
      e.favorite = !!value;
      changedEntries.push(e);
    }
  }
  const changed = changedEntries.length;
  if (changed > 0) {
    await _patchSaveHistory({ put: changedEntries });
    for (const id of targetIds) _updateFavButtonsForEntry(id, value);
  }
  // フィルタ ON で解除した場合、該当タイルのみ DOM 除去（GIF 再デコード回避）
  if (_histFavFilter && !value) {
    for (const id of targetIds) {
      _histSelected.delete(id);
      const { individualCards, groupWrappers } = _findHistCardsByEntryId(id);
      for (const card of individualCards) {
        _destroyGifSessionsInTree(card); // v1.40.0 GROUP-43 Phase 2
        card.remove();
      }
      for (const wrapper of groupWrappers) {
        _refreshGroupWrapper(wrapper, id, null);
      }
    }
    _updateHistCount();
  }
  return changed;
}

// v1.37.0 GROUP-36-fav：DOM 上の該当エントリのハートボタン（複数箇所：hist-card / Lightbox / modal）を一括更新
function _updateFavButtonsForEntry(entryId, isFav) {
  document.querySelectorAll(`.hist-card-fav-btn[data-fav-entry-id="${entryId}"]`).forEach(btn => {
    btn.dataset.fav = isFav ? "1" : "0";
    btn.textContent = isFav ? "❤️" : "🤍";
    btn.title = isFav ? "お気に入り解除" : "お気に入り登録";
    btn.setAttribute("aria-pressed", isFav ? "true" : "false");
  });
}

// =============================================================================
// v1.41.2 GROUP-43 Phase 2-cache：frontend dataUrl LRU cache
// =============================================================================
// background.js 側にも _thumbCache はあるが、sendMessage の往復だけでも
// renderHistoryGrid 新規生成時に async Promise 待ちが発生し空白が出る。
// settings.js プロセス内に dataUrl Map を持ち、cache hit なら同期で
// _attachThumbImgFromDataUrl して空白期間を消す。
// =============================================================================
// GROUP-133 B（2026-06-14）：front cache を dataUrl 文字列 → Blob 本体保持へ。
// GROUP-133 A（2026-06-14）：Blob の供給元を GET_THUMB_BINARY → IDB 直読み（_getThumbBlob）へ。
// 注意：IDB backend は Main プロセス＝直読みも Main への structured-clone IPC（in-process ではない・誤認訂正 2026-06-14）。
// 効果は大 payload の IPC leg を 2→1 に削減（除去ではない）。URL は attach 毎に
// createObjectURL し load 後 revoke＝同一 thumbId を複数カードが共有しても multi-reference revoke 事故にならない。
const _frontThumbBlobCache = new Map(); // thumbId → Blob
let _frontThumbCacheBytes = 0;
const FRONT_THUMB_CACHE_MAX_ENTRIES = 300;
const FRONT_THUMB_CACHE_MAX_BYTES   = 100 * 1024 * 1024; // 100 MB

function _frontCacheGet(thumbId) {
  if (!thumbId || !_frontThumbBlobCache.has(thumbId)) return null;
  const v = _frontThumbBlobCache.get(thumbId);
  _frontThumbBlobCache.delete(thumbId); _frontThumbBlobCache.set(thumbId, v); // LRU
  return v;
}

function _frontCachePut(thumbId, blob) {
  if (!thumbId || !blob || typeof blob.size !== "number") return;
  // GROUP-56 踏襲（mime 判定化）：GIF は Worker session pool で別管理＝cache 対象外。
  if (blob.type === "image/gif") return;
  if (_frontThumbBlobCache.has(thumbId)) {
    _frontThumbCacheBytes -= _frontThumbBlobCache.get(thumbId).size;
    _frontThumbBlobCache.delete(thumbId);
  }
  _frontThumbBlobCache.set(thumbId, blob);
  _frontThumbCacheBytes += blob.size;
  while (
    _frontThumbBlobCache.size > FRONT_THUMB_CACHE_MAX_ENTRIES ||
    _frontThumbCacheBytes > FRONT_THUMB_CACHE_MAX_BYTES
  ) {
    const firstKey = _frontThumbBlobCache.keys().next().value;
    if (firstKey === undefined) break;
    _frontThumbCacheBytes -= _frontThumbBlobCache.get(firstKey).size;
    _frontThumbBlobCache.delete(firstKey);
  }
}

// Blob → <img>（createObjectURL、load/error once で revoke＝URL 使い捨て）。
// click は Lightbox を dataUrl 経路へ委譲（null 渡し→updateView が都度 GET_THUMB_DATA_URL 取得）。
function _attachThumbImgFromBlob(placeholder, entry, blob, onThumbClick) {
  if (!placeholder || !placeholder.isConnected) return;
  const url = URL.createObjectURL(blob);
  const img = document.createElement("img");
  img.className = "hist-card-thumb";
  img.title = "クリックで拡大";
  img.style.cursor = "zoom-in";
  const _revoke = () => { try { URL.revokeObjectURL(url); } catch (_) {} };
  img.addEventListener("load", _revoke, { once: true });
  img.addEventListener("error", _revoke, { once: true });
  img.addEventListener("click", (e) => {
    e.stopPropagation();
    if (onThumbClick) {
      onThumbClick(null, img);
    } else {
      const _navData = _currentFilteredHistory ?? _historyData;
      const gIdx = _navData.findIndex(h => h.id === entry.id);
      showGroupLightbox([null], 0, [entry], { startEntryIndex: gIdx });
    }
  });
  img.src = url;
  placeholder.replaceWith(img);
}

// =============================================================================
// GROUP-133 B（lazy-load、2026-06-14）：非 GIF サムネを「可視化時に binary で都度取得」。
//  - build 時の一斉 fetch を廃止し、placeholder を IntersectionObserver で監視（grid 挿入後に observe）。
//  - 可視化→throttle キュー（同時上限 N＝render 開始時の _histPageSize を capture）→ IDB 直読み（_getThumbBlob、GROUP-133 A）。
//  - 完了時 placeholder.isConnected かつ dataset.thumbId 一致なら attach（reuse/orphan を自然吸収＝
//    再利用カードの in-flight も DOM 同一なら反映され「永久 placeholder」を回避）。
// =============================================================================
const _thumbLazyMeta = new WeakMap();   // placeholder → { entry, onThumbClick }
const _thumbFetchQueue = [];            // 取得待ち placeholder
let   _thumbInFlight = 0;
let   _thumbFetchN = 100;               // render 開始時に _histPageSize を capture（Q-133-9）
let   _thumbPumping = false;            // 再入ガード（cache hit 同期完了の深い再帰を防ぎ反復処理に）

let _thumbLazyObserver = null;
function _getThumbLazyObserver() {
  if (_thumbLazyObserver || typeof IntersectionObserver === "undefined") return _thumbLazyObserver;
  _thumbLazyObserver = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const ph = e.target;
      if (ph.dataset.thumbQueued === "1") continue; // 二重 enqueue 防止
      ph.dataset.thumbQueued = "1";
      _thumbFetchQueue.push(ph);
    }
    _pumpThumbQueue();
  }, { root: null, rootMargin: "150px" }); // 150px 先読み（GIF observer と同値）
  return _thumbLazyObserver;
}

// grid 挿入後に observe する（detached subtree 観測による初回発火漏れ回避＝microtask で遅延）。
function _observeThumbPlaceholderDeferred(card, entry, onThumbClick) {
  const ph = card.querySelector(".hist-card-thumb-placeholder");
  if (!ph) return;
  _thumbLazyMeta.set(ph, { entry, onThumbClick });
  ph.dataset.thumbId = entry.thumbId || "";
  const io = _getThumbLazyObserver();
  if (!io) { _setupNonGifThumbInPlaceholder(card, entry, onThumbClick); return; } // 非対応環境は即時
  queueMicrotask(() => { if (ph.isConnected) { try { io.observe(ph); } catch (_) {} } });
}

function _pumpThumbQueue() {
  if (_thumbPumping) return; // 再入（同期 cache hit の done→pump）はガードして外側 while に委ねる
  _thumbPumping = true;
  try {
    while (_thumbInFlight < _thumbFetchN && _thumbFetchQueue.length > 0) {
      const ph = _thumbFetchQueue.shift();
      if (!ph || !ph.isConnected) continue; // orphan は捨てる
      const meta = _thumbLazyMeta.get(ph);
      if (!meta) continue;
      if (_thumbLazyObserver) { try { _thumbLazyObserver.unobserve(ph); } catch (_) {} }
      _thumbInFlight++;
      _fetchThumbForPlaceholder(ph, meta.entry, meta.onThumbClick, () => { _thumbInFlight--; _pumpThumbQueue(); });
    }
  } finally { _thumbPumping = false; }
}

// placeholder へ binary 取得 → Blob → attach。done は throttle 経由時のみ渡す（即時 fallback は省略）。
function _fetchThumbForPlaceholder(ph, entry, onThumbClick, done) {
  const _done = done || (() => {});
  const cached = _frontCacheGet(entry.thumbId);
  if (cached) { _attachThumbImgFromBlob(ph, entry, cached, onThumbClick); _done(); return; }
  // GROUP-133 A：background IPC でなく IDB 直読み（_getThumbBlob）。
  _getThumbBlob(entry.thumbId)
    .then(r => {
      if (r.ok && r.blob) {
        _frontCachePut(entry.thumbId, r.blob);
        if (ph.isConnected && ph.dataset.thumbId === (entry.thumbId || "")) {
          _attachThumbImgFromBlob(ph, entry, r.blob, onThumbClick);
        }
      }
    }).catch(() => {}).finally(_done);
}

// 即時取得（IntersectionObserver 非対応の fallback ＋ 再利用カードの未 load placeholder 救済）。
function _setupNonGifThumbInPlaceholder(card, entry, onThumbClick) {
  const ph = (card && card.classList && card.classList.contains("hist-card-thumb-placeholder"))
    ? card : (card && card.querySelector ? card.querySelector(".hist-card-thumb-placeholder") : null);
  if (!ph) return;
  _fetchThumbForPlaceholder(ph, entry, onThumbClick);
}

// カード破棄/再描画時に未 load placeholder の observe を解除（leak 防止、_destroyGifSessionsInTree と対）。
function _unobserveThumbsInTree(rootEl) {
  if (!_thumbLazyObserver || !rootEl || !rootEl.querySelectorAll) return;
  for (const ph of rootEl.querySelectorAll(".hist-card-thumb-placeholder")) {
    try { _thumbLazyObserver.unobserve(ph); } catch (_) {}
  }
}

// =============================================================================
// v1.40.0 GROUP-43 Phase 2：GIF を <canvas> ＋ Worker パイプラインで再生
// =============================================================================
// - Module Worker（src/decoders/gif-decoder.worker.js）を単一共有で起動
// - タイル毎に sessionId を発行、Worker 内で独立に decode
// - 失敗時は <img> + dataUrl にフォールバック（既存経路保持）
// - tile DOM 削除前に _destroyGifSession でクリーンアップ
// =============================================================================
// GROUP-142 派生・共有部品化 Stage 3：再生（Worker/INIT/READY/FRAME 描画・自走・追従・協調ループ）は
// 共有コア window.BTGifAudio に委譲し、settings は「タイル record（DOM canvas・可視域 visible・lb 連動
// lbSuspended・entry/thumb 対応）＋プール LRU＋IntersectionObserver＋ライトボックス連動」だけを残す。
// tile = { id, player(コア handle), canvas, entryId, thumbId, visible, lbSuspended }
let _gifSessionSeq = 0;
const _gifSessions = new Map();

// v1.46.42 GROUP-118：GIF タイルの viewport gate。画面外のタイルは再生を止め、
// 表示中のタイルだけ再生して継続 churn（RefreshDriver/Paint/decode）を削減する。
// pool の dormant(canvas=null)/rebind/eviction には干渉せず、再生スケジュールのみを gate。
function _gifResumeIfNeeded(tile) {
  // 再生可否（ready/canvas/hidden/可視域/lb/追従中）の判定はコアの resume() に委譲。
  // settings の可視域 visible・lb 連動 lbSuspended はコア生成時の isDrawable クロージャが読む。
  if (tile && tile.player) tile.player.resume();
}
let _gifVisibilityObserver = null;
function _getGifVisibilityObserver() {
  if (_gifVisibilityObserver || typeof IntersectionObserver === "undefined") return _gifVisibilityObserver;
  _gifVisibilityObserver = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const sid = e.target && e.target.dataset ? e.target.dataset.gifSessionId : null;
      if (!sid) continue;
      const tile = _gifSessions.get(Number(sid));
      if (!tile) continue;
      tile.visible = !!e.isIntersecting;
      if (tile.visible) _gifResumeIfNeeded(tile);
    }
  }, { root: null, rootMargin: "150px" });
  return _gifVisibilityObserver;
}
function _observeGifCanvas(canvas) {
  const io = _getGifVisibilityObserver();
  if (io && canvas) { try { io.observe(canvas); } catch (_) {} }
}
function _unobserveGifCanvas(canvas) {
  if (_gifVisibilityObserver && canvas) { try { _gifVisibilityObserver.unobserve(canvas); } catch (_) {} }
}
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    for (const tile of _gifSessions.values()) _gifResumeIfNeeded(tile);
  });
}
// session = { id, canvas, ctx, ready, frameCount, dims, currentIndex, timerId, entryId, thumbId }
// v1.41.3 GROUP-43 Phase 2-pool：thumbId → session の secondary index（LRU 順）
// DOM 除去時に Worker session を destroy せず dormant 保持し、同 thumbId 再表示時に
// canvas を rebind して frame 描画継続することで Worker INIT を skip する。
// LRU eviction：dormant 状態のものを古い順に destroy。active（canvas != null）は対象外。
const _gifSessionsByThumbId = new Map();
const GIF_SESSION_LRU_MAX_ENTRIES = 30;

function _gifThumbCacheGet(thumbId) {
  if (!thumbId) return null;
  const sess = _gifSessionsByThumbId.get(thumbId);
  if (!sess) return null;
  // LRU 末尾移動
  _gifSessionsByThumbId.delete(thumbId);
  _gifSessionsByThumbId.set(thumbId, sess);
  return sess;
}

function _gifThumbCachePut(thumbId, sess) {
  if (!thumbId) return;
  if (_gifSessionsByThumbId.has(thumbId)) {
    _gifSessionsByThumbId.delete(thumbId);
  }
  _gifSessionsByThumbId.set(thumbId, sess);
  _gifThumbCacheEvict();
}

function _gifThumbCacheEvict() {
  if (_gifSessionsByThumbId.size <= GIF_SESSION_LRU_MAX_ENTRIES) return;
  const overflow = _gifSessionsByThumbId.size - GIF_SESSION_LRU_MAX_ENTRIES;
  let evicted = 0;
  for (const [thumbId, sess] of Array.from(_gifSessionsByThumbId)) {
    if (evicted >= overflow) break;
    if (sess.canvas == null) {
      // dormant のみ destroy（active タイルは DOM 上で表示中なので残す）
      _destroyGifSession(sess.id);
      evicted++;
    }
  }
  // active のみで上限超過の場合は何もしない（DOM タイル数依存・通常起こらない）
}

// @spec 設計書類/画面別/01_設定画面_保存履歴タブ_詳細.md
// GROUP-142 派生・共有部品化 Stage 3：再生はコア(BTGifAudio)へ委譲。settings はタイル record と
// プール/可視域/lb 連動だけを持つ。onFallback は INIT 失敗時に呼び出し側の img fallback を起動する。
async function _initGifTile(canvas, entry, onFallback) {
  // v1.41.3 GROUP-43 Phase 2-pool：thumbId pool check
  // 既存 tile が dormant or active のいずれでも canvas を rebind して再開（Worker INIT を skip）
  const cached = _gifThumbCacheGet(entry.thumbId);
  if (cached) {
    cached.canvas = canvas;
    cached.entryId = entry.id; // entry id は変わる可能性あり（同じ thumbId を別 entry が参照）
    canvas.dataset.gifSessionId = String(cached.id);
    // v1.46.42 GROUP-118：再表示時は再生可能状態に戻し、新 canvas を viewport 監視へ登録
    cached.visible = true; cached.lbSuspended = false;
    _observeGifCanvas(canvas);
    if (cached.player) cached.player.rebind(canvas);
    // GROUP-142(M2)：音声再生継続中の dormant→rebind（ページ送り→戻る等）でも追従を自動再接続
    if (cached.player && cached.player.isReady() && _histAudioPlayingIds.has(entry.id)) {
      const c = _histAudioCache.get(entry.id);
      // 再接続条件：鳴っている or 協調ループの待機フェーズ（paused && ended）。ユーザー停止は
      // currentTime=0 で ended が解除されるため誤接続しない
      if (c && c.audio && (!c.audio.paused || c.audio.ended)) cached.player.followAudio(c.audio, entry.id);
    }
    return cached.id;
  }
  // GROUP-133 A：GIF binary は IDB 直読み。Blob→ArrayBuffer は tx 外で変換（tx 寿命ルール）。
  // 取得失敗はここで null 返し＝呼び出し側の img fallback（従来の .then(sessId) 経路の等価）。
  let gifBuffer;
  try {
    const r = await _getThumbBlob(entry.thumbId);
    if (!r.ok || !r.blob) { if (onFallback) onFallback(); return null; }
    gifBuffer = await r.blob.arrayBuffer();
  } catch (_) {
    if (onFallback) onFallback();
    return null;
  }
  // 新規 tile ＋ コア player。isDrawable にタイルの可視域/lb 状態を注入（コアはそれらを知らない）。
  const id = ++_gifSessionSeq;
  const tile = { id, player: null, canvas, entryId: entry.id, thumbId: entry.thumbId, visible: true, lbSuspended: false };
  _gifSessions.set(id, tile);
  _gifThumbCachePut(entry.thumbId, tile);
  canvas.dataset.gifSessionId = String(id);
  _observeGifCanvas(canvas); // v1.46.42 GROUP-118：viewport 監視へ登録
  tile.player = BTGifAudio.createGifPlayer({
    canvas,
    getBuffer: async () => gifBuffer, // 事前取得済（transfer は一度きり）
    isDrawable: () => tile.visible !== false && !tile.lbSuspended,
    onReady: () => {
      // GROUP-142(M2)：READY 時点で音声再生中なら追従を自動再接続（従来は無音で自走に戻っていた）
      if (tile.entryId && _histAudioPlayingIds.has(tile.entryId)) {
        const c = _histAudioCache.get(tile.entryId);
        if (c && c.audio && (!c.audio.paused || c.audio.ended)) tile.player.followAudio(c.audio, tile.entryId);
      }
    },
    onError: () => { _destroyGifSession(id); if (onFallback) onFallback(); },
  });
  return id;
}

// =============================================================================
// GROUP-142 案 B：音声追従駆動（追従再生）
// GIF の表示フレームを audio.currentTime から逆算して駆動する。時間源が音声そのもの
// なので自走（setTimeout）と違いズレが蓄積せず、ループも剰余で非累積に追従する。
// - 開始条件：GIF セッションが ready かつ delay 表（READY の delays）を保持していること。
//   満たさない場合（非 GIF・静止画 fallback・総尺 0）は何もしない＝従来の自走のまま。
// - 停止検知：追従ループが毎 tick で audio.paused / ended を見る（個別停止・一括停止・
//   システム起因 pause のすべてを一元検知）。検知したら自走へ復帰。
// - dormant（canvas=null）・画面外・タブ非表示：フレーム要求だけ skip して継続（音声は
//   鳴り続ける既存仕様に合わせる）。再表示時は次 tick で正位置から自然復帰。
// - 後勝ち規約：同じサムネを共有する別 entry の音声が駆動中でも、新しい再生が駆動権を取る。
// =============================================================================
// 追従開始はコアへ委譲。token=entry.id（後勝ち：同サムネ共有の別 entry が再生を始めると駆動権が移る）。
// 逆算・協調ループ・可視域 gate はコアが担う。
function _gifAudioFollowStart(entry, audio) {
  const tile = entry.thumbId ? _gifSessionsByThumbId.get(entry.thumbId) : null;
  if (tile && tile.player) tile.player.followAudio(audio, entry.id);
}

// =============================================================================
// GROUP-15 ライトボックス連動：表示中は「今見ている entry」の元タイルの
// GIF アニメ＋音声を一時停止し、entry 切替・クローズで再開する
// （プレビューと背景タイルの二重再生を避ける。lbSuspended は visible/paused と独立の gate）。
// =============================================================================
let _lbSuspendedTile = null; // { entryId, thumbId, audioWasPlaying }

function _lbSuspendEntryTile(entry) {
  _lbResumeEntryTile(); // 直前の entry 分を先に再開（グループ内・全体ナビの切替に対応）
  if (!entry) return;
  const st = { entryId: entry.id, thumbId: entry.thumbId || null, audioWasPlaying: false };
  // 音声：再生中なら一時停止（再生位置は維持、閉じたら再開）。pause により GROUP-142 の
  // 追従ループは次 tick で自走復帰するが、直後の GIF suspend で自走側も止める。
  const cached = _histAudioCache.get(entry.id);
  if (cached && cached.audio && !cached.audio.paused) {
    st.audioWasPlaying = true;
    try { cached.audio.pause(); } catch (_) {}
  }
  const tile = entry.thumbId ? _gifSessionsByThumbId.get(entry.thumbId) : null;
  if (tile) {
    tile.lbSuspended = true;
    if (tile.player) tile.player.pause(); // 追従/自走とも停止（lbSuspended は isDrawable でも効く）
  }
  _lbSuspendedTile = st;
}

function _lbResumeEntryTile() {
  const st = _lbSuspendedTile;
  if (!st) return;
  _lbSuspendedTile = null;
  const tile = st.thumbId ? _gifSessionsByThumbId.get(st.thumbId) : null;
  if (tile) {
    tile.lbSuspended = false;
    if (tile.player) tile.player.resume(); // 自走再開（ready/canvas/visible/hidden はコアが判定）
  }
  // レビュー指摘(B-3)：suspend 中にユーザーが Lightbox の音声ボタンで明示停止した場合は
  // 再開しない（明示停止は _histAudioPlayingIds から外れるため、Set 残存＝一時停止のみ再開）
  if (st.audioWasPlaying && _histAudioPlayingIds.has(st.entryId)) {
    const cached = _histAudioCache.get(st.entryId);
    if (cached && cached.audio && cached.audio.paused) {
      cached.audio.play().then(() => {
        // GROUP-142：音声再開に合わせて追従駆動も再開
        _gifAudioFollowStart({ id: st.entryId, thumbId: st.thumbId }, cached.audio);
      }).catch(() => {});
    }
  }
}

// 追従停止はコアが担う（追従 tick 内で audio.paused を検知して self 復帰）。settings 側の停止関数は撤去。

function _destroyGifSession(id) {
  const tile = _gifSessions.get(id);
  if (!tile) return;
  if (tile.canvas) _unobserveGifCanvas(tile.canvas); // v1.46.42 GROUP-118：viewport 監視解除
  if (tile.player) tile.player.destroy();            // コアが timer/RAF/Worker DESTROY を解放
  _gifSessions.delete(id);
  // v1.41.3：thumbId secondary index からも削除
  if (tile.thumbId && _gifSessionsByThumbId.get(tile.thumbId) === tile) {
    _gifSessionsByThumbId.delete(tile.thumbId);
  }
  if (tile.canvas) {
    try { delete tile.canvas.dataset.gifSessionId; } catch (_) {}
  }
}

/**
 * v1.41.3 GROUP-43 Phase 2-pool：DOM ツリー内の GIF canvas タイルを「dormant 化」する
 * （Worker session は destroy せず保持。同 thumbId 再表示時に _initGifTile cache hit で
 * canvas を rebind して frame 描画継続。実 destroy は LRU eviction でのみ実行）
 *
 * 旧実装（v1.40.0〜v1.41.2）は session 自体を destroy していたため、
 * 再表示時に必ず Worker INIT（parseGIF + decompressFrames）が走り空白期間が発生していた。
 */
// @spec 設計書類/画面別/01_設定画面_保存履歴タブ_詳細.md
function _destroyGifSessionsInTree(rootEl) {
  if (!rootEl) return;
  _unobserveThumbsInTree(rootEl); // GROUP-133 B：未 load の非GIF placeholder の observe も解除（leak 防止）
  const canvases = rootEl.matches?.("canvas[data-gif-session-id]")
    ? [rootEl]
    : Array.from(rootEl.querySelectorAll?.("canvas[data-gif-session-id]") || []);
  for (const cv of canvases) {
    const id = parseInt(cv.dataset.gifSessionId, 10);
    if (!id) continue;
    const tile = _gifSessions.get(id);
    if (!tile) continue;
    // v1.45.3 GROUP-49 fix：別 canvas に rebind 済みなら dormant 化 skip（07 §9 代表サムネ欠落の防壁）。
    // partial refresh で _initGifTile が rebind した後に本関数が走ると、走査中の旧 canvas を基準に
    // unbind して代表サムネが描画されなくなる。コアの getCanvas()（＝現在の binding）が cv と一致する
    // 時のみ unbind する（従来 sess.canvas === cv だった判定を player.getCanvas() へ置換・ロジック不変）。
    if (!tile.player || tile.player.getCanvas() !== cv) {
      try { delete cv.dataset.gifSessionId; } catch (_) {}
      continue;
    }
    _unobserveGifCanvas(cv); // v1.46.42 GROUP-118：dormant 化する旧 canvas を viewport 監視から外す
    tile.player.unbind();    // コアで canvas=null・自走停止（Worker session は保持＝再表示で rebind）
    tile.canvas = null;
    tile.visible = false;    // dormant 中（rebind 時に visible/lbSuspended をリセット）
    try { delete cv.dataset.gifSessionId; } catch (_) {}
  }
}

/** GIF タイルかどうか判定 */
function _isGifEntry(entry) {
  return /\.gif$/i.test(entry?.filename || "");
}

/** GIF placeholder を canvas で置換し Worker セッション開始（失敗時は <img> にフォールバック） */
function _setupGifCanvasInPlaceholder(card, entry, onThumbClick, opts) {
  const placeholder = card.querySelector(".hist-card-thumb-placeholder");
  if (!placeholder) return;
  const canvas = document.createElement("canvas");
  canvas.className = "hist-card-thumb";
  canvas.title = "クリックで拡大";
  canvas.style.cursor = "zoom-in";
  canvas.addEventListener("click", async (e) => {
    e.stopPropagation();
    // Click 時に dataUrl を取得して Lightbox へ。Phase 4 で Lightbox も canvas 化予定
    // GROUP-137：front cache は Blob 専用（GROUP-133 B、settings.js:5507）で GIF は
    // 明示除外（settings.js:5522）のため常時 no-op だった dead path。除去し常時 fetch にする。
    let dataUrl;
    try {
      const r = await browser.runtime.sendMessage({ type: "GET_THUMB_DATA_URL", thumbId: entry.thumbId });
      dataUrl = r?.dataUrl;
    } catch (_) { /* ignore */ }
    if (!dataUrl) return;
    if (onThumbClick) {
      onThumbClick(dataUrl, canvas);
    } else {
      const _navData = _currentFilteredHistory ?? _historyData;
      const gIdx = _navData.findIndex(h => h.id === entry.id);
      showGroupLightbox([dataUrl], 0, [entry], { startEntryIndex: gIdx });
    }
  });
  placeholder.replaceWith(canvas);
  // GROUP-142 Stage 3：INIT 失敗（buffer 取得不可・decode error）は onFallback で img + dataUrl 経路へ。
  _initGifTile(canvas, entry, () => _fallbackCanvasToImg(canvas, entry, onThumbClick))
    .catch(() => _fallbackCanvasToImg(canvas, entry, onThumbClick));
}

function _fallbackCanvasToImg(canvas, entry, onThumbClick) {
  if (!canvas?.parentNode) return;
  // GROUP-137：front cache は Blob 専用（GROUP-133 B、settings.js:5507）で GIF は
  // 明示除外（settings.js:5522）のため常時 no-op だった dead path。除去し常時 fetch にする。
  const _attach = (dataUrl) => {
    if (!canvas?.parentNode) return;
    const img = document.createElement("img");
    img.className = "hist-card-thumb";
    img.src = dataUrl;
    img.title = "クリックで拡大";
    img.style.cursor = "zoom-in";
    img.addEventListener("click", (e) => {
      e.stopPropagation();
      if (onThumbClick) {
        onThumbClick(dataUrl, img);
      } else {
        const _navData = _currentFilteredHistory ?? _historyData;
        const gIdx = _navData.findIndex(h => h.id === entry.id);
        showGroupLightbox([dataUrl], 0, [entry], { startEntryIndex: gIdx });
      }
    });
    canvas.replaceWith(img);
  };
  browser.runtime.sendMessage({ type: "GET_THUMB_DATA_URL", thumbId: entry.thumbId })
    .then(r => {
      if (!r?.dataUrl) return;
      _attach(r.dataUrl);
    }).catch(() => {});
}

// =============================================================================
// /v1.40.0 GROUP-43 Phase 2
// =============================================================================

// v1.44.0 GROUP-16-a2：ID 貼付確認ダイアログ
// 引数 src：貼付された ID で saveHistory から find した元エントリ
// 戻り値 Promise：
// - キャンセル時：null
// - 反映時：{ tags: [...], mainTag: "...", authors: [...], applyPageUrl: bool }
function _showIdPasteConfirmDialog(src) {
  return new Promise((resolve) => {
    const existing = document.getElementById("id-paste-confirm-overlay");
    if (existing) existing.remove();
    const overlay = document.createElement("div");
    overlay.id = "id-paste-confirm-overlay";
    overlay.style.cssText = `
      position: fixed; inset: 0; background: rgba(0,0,0,0.45);
      display: flex; align-items: center; justify-content: center;
      z-index: 99999; font-family: -apple-system, "Segoe UI", "Hiragino Sans", "Yu Gothic", sans-serif;
    `;
    const card = document.createElement("div");
    card.style.cssText = `
      background: #fff; border-radius: 10px; padding: 18px 22px;
      min-width: 420px; max-width: 80vw; max-height: 80vh; overflow: auto;
      box-shadow: 0 8px 28px rgba(0,0,0,0.25); font-size: 13px; color: #333;
    `;
    const tags = Array.isArray(src.tags) ? src.tags : [];
    const authors = Array.isArray(src.authors) ? src.authors.filter(Boolean) : [];
    const hasPageUrl = !!src.pageUrl;
    let html = `
      <div style="font-size:15px;font-weight:700;color:#2c3e50;margin-bottom:8px;">📥 反映対象を選択</div>
      <div style="font-size:11px;color:#888;margin-bottom:12px;word-break:break-all;">元エントリ: ${escHtml(src.filename || "(無名)")}<br>識別情報: <code>${escHtml(src.id)}</code></div>
    `;
    if (tags.length === 0 && authors.length === 0 && !hasPageUrl) {
      html += `<div style="color:#c53030;margin:8px 0;">この保存履歴にはコピー可能なフィールドがありません（タグ・権利者・ページ URL 全て空）。</div>`;
      html += `<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;"><button id="id-paste-cancel" style="padding:6px 14px;font-size:13px;border:1px solid #999;background:#fff;color:#444;border-radius:6px;cursor:pointer;font-family:inherit;">閉じる</button></div>`;
      card.innerHTML = html;
      overlay.appendChild(card);
      document.body.appendChild(overlay);
      const close = () => { overlay.remove(); resolve(null); };
      card.querySelector("#id-paste-cancel").addEventListener("click", close);
      overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
      return;
    }
    if (tags.length > 0) {
      html += `<div style="font-weight:600;margin:10px 0 4px;">🏷️ タグ（チェックで反映、ラジオでメインタグ指定）</div>`;
      html += tags.map((t, i) => `
        <div style="display:flex;align-items:center;gap:8px;padding:2px 0;">
          <input type="checkbox" class="id-paste-tag-cb" data-tag="${escHtml(t)}" checked />
          <input type="radio" name="id-paste-main-tag" class="id-paste-tag-radio" value="${escHtml(t)}" ${i === 0 ? "checked" : ""} title="メインタグに指定" />
          <span>${escHtml(t)}</span>
        </div>`).join("");
    }
    if (authors.length > 0) {
      html += `<div style="font-weight:600;margin:12px 0 4px;">✏️ 権利者</div>`;
      html += authors.map((a) => `
        <div style="display:flex;align-items:center;gap:8px;padding:2px 0;">
          <input type="checkbox" class="id-paste-author-cb" data-author="${escHtml(a)}" checked />
          <span>${escHtml(a)}</span>
        </div>`).join("");
    }
    if (hasPageUrl) {
      html += `<div style="font-weight:600;margin:12px 0 4px;">🔗 ページ URL</div>`;
      html += `<div style="display:flex;align-items:center;gap:8px;padding:2px 0;">
        <input type="checkbox" id="id-paste-pageurl-cb" />
        <span style="word-break:break-all;font-size:11px;color:#555;">${escHtml(src.pageUrl)}</span>
      </div>`;
    }
    html += `
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:18px;border-top:1px solid #eee;padding-top:12px;">
        <button id="id-paste-cancel" style="padding:6px 14px;font-size:13px;border:1px solid #999;background:#fff;color:#444;border-radius:6px;cursor:pointer;font-family:inherit;">キャンセル</button>
        <button id="id-paste-apply" style="padding:6px 14px;font-size:13px;border:1px solid #4a90e2;background:#4a90e2;color:#fff;border-radius:6px;cursor:pointer;font-family:inherit;font-weight:600;">📥 反映</button>
      </div>
    `;
    card.innerHTML = html;
    overlay.appendChild(card);
    document.body.appendChild(overlay);

    const cancel = () => { overlay.remove(); resolve(null); };
    card.querySelector("#id-paste-cancel").addEventListener("click", cancel);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) cancel(); });
    card.querySelector("#id-paste-apply").addEventListener("click", () => {
      const selectedTags = [...card.querySelectorAll(".id-paste-tag-cb")]
        .filter(cb => cb.checked).map(cb => cb.dataset.tag);
      const mainTagRadio = card.querySelector(".id-paste-tag-radio:checked");
      const mainTag = mainTagRadio ? mainTagRadio.value : (selectedTags[0] || null);
      // メインタグがチェック解除されている場合、選択中の先頭をメインに
      const finalMain = (mainTag && selectedTags.includes(mainTag)) ? mainTag : (selectedTags[0] || null);
      const selectedAuthors = [...card.querySelectorAll(".id-paste-author-cb")]
        .filter(cb => cb.checked).map(cb => cb.dataset.author);
      const pageUrlCb = card.querySelector("#id-paste-pageurl-cb");
      const applyPageUrl = !!(pageUrlCb && pageUrlCb.checked);
      overlay.remove();
      resolve({
        tags: selectedTags,
        mainTag: finalMain,
        authors: selectedAuthors,
        applyPageUrl,
      });
    });
  });
}

// @spec 設計書類/画面別/01_設定画面_保存履歴タブ_詳細.md
function _buildHistCardInner(card, entry, onThumbClick) {
  card.dataset.entryId = entry.id;
  // v1.41.1 GROUP-43 Phase 2-reuse：renderHistoryGrid の既存タイル再利用判定で
  // thumbId 一致を確認するため、thumbId を dataset に保持する
  card.dataset.thumbId = entry.thumbId || "";
  const paths   = Array.isArray(entry.savePaths) ? entry.savePaths : (entry.savePath ? [entry.savePath] : []);
  const primary = paths[0] ?? "";
  const date    = new Date(entry.savedAt).toLocaleString("ja-JP");
  const tagHtml = (entry.tags || [])
    .map(t => `<span class="hist-card-tag" data-tag="${escHtml(t)}">${escHtml(t)}<button class="hist-tag-del-btn delete-guarded" data-tag="${escHtml(t)}" title="${escHtml(t)}を削除" tabindex="-1">×</button></span>`).join("");
  const entryAuthors = getEntryAuthors(entry);
  const authorHtml = entryAuthors.map(a =>
    `<span class="hist-card-author" data-author="${escHtml(a)}">✏️ ${escHtml(a)}</span>`
  ).join("");

  // v1.31.4 GROUP-28 mvdl：関連音声あり時は wrap 内にスピーカーアイコンを重ねる
  // v1.32.0：data-audio-entry-id 追加、Lightbox / viewer 等外部からも状態同期できるように
  const audioIconHtml = entry.audioFilename
    ? `<button class="hist-card-audio-icon" data-muted="${_histAudioPlayingIds.has(entry.id) ? "0" : "1"}" data-audio-entry-id="${entry.id}" title="音声再生: ${escHtml(entry.audioFilename)}">${_histAudioPlayingIds.has(entry.id) ? "🔊" : "🔇"}</button>`
    : "";
  // v1.37.0 GROUP-36-fav-tile：右上にお気に入りハートボタン
  const isFav = !!entry.favorite;
  const favBtnHtml = `<button class="hist-card-fav-btn" data-fav-entry-id="${entry.id}" data-fav="${isFav ? "1" : "0"}" title="${isFav ? "お気に入り解除" : "お気に入り登録"}" aria-pressed="${isFav}">${isFav ? "❤️" : "🤍"}</button>`;
  let thumbHtml = `
    <div class="hist-card-thumb-wrap">
      <div class="hist-card-thumb-placeholder">🖼</div>
      ${audioIconHtml}
      ${favBtnHtml}
    </div>
  `;
  // v1.41.0 GROUP-43 Phase 2 §5 案 A：サムネ読込ブロックは card.innerHTML
  // 設定の後に実行する（placeholder element が DOM に存在することを保証）。
  // 元コードは GIF 経路（同期 querySelector）でこのブロックを innerHTML 設定前に
  // 実行していたため placeholder=null でフォールバックも発火せず、🖼 が表示されたまま
  // になる v1.40.0 のバグがあった。本実装では innerHTML 設定後に呼び出す。
  // v1.31.4 GROUP-28 mvdl：音声アイコンのクリックハンドラ
  if (entry.audioFilename) {
    setTimeout(() => {
      const audioBtn = card.querySelector(".hist-card-audio-icon");
      if (audioBtn && !audioBtn.dataset.handlerAttached) {
        audioBtn.dataset.handlerAttached = "1";
        audioBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          _toggleHistAudio(entry, audioBtn);
        });
      }
    }, 0);
  }
  // v1.37.0 GROUP-36-fav-tile：お気に入りハートボタンのクリックハンドラ
  setTimeout(() => {
    const favBtn = card.querySelector(".hist-card-fav-btn");
    if (favBtn && !favBtn.dataset.handlerAttached) {
      favBtn.dataset.handlerAttached = "1";
      favBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        await _toggleEntryFavorite(entry.id);
      });
    }
  }, 0);

  const pageUrlHtml = entry.pageUrl
    ? `<a class="hist-card-pageurl" href="${escHtml(entry.pageUrl)}" target="_blank" rel="noopener noreferrer" title="${escHtml(entry.pageUrl)}">${escHtml(entry.pageUrl)}</a>`
    : "";

  // v1.45.0 GROUP-46：右上アイコンクラスタ（hover 時のみ表示、card :hover で opacity 制御）
  // コピー SVG: 2 ドキュメント横並び + 下部曲線矢印 + 三角矢じり
  const iconClusterHtml = `
    <div class="hist-card-icon-cluster">
      <button class="hist-card-icon-btn hist-id-copy" title="識別情報をクリップボードにコピー。別エントリの『📥 識別情報から反映』に貼付して情報を流用できます" data-copy-id="${escHtml(entry.id)}">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M 2,3 L 2,13 L 9,13 L 9,5 L 7,3 Z M 7,3 L 7,5 L 9,5" />
          <line x1="3.5" y1="6.5" x2="7.5" y2="6.5" />
          <line x1="3.5" y1="8.5" x2="7.5" y2="8.5" />
          <line x1="3.5" y1="10.5" x2="7.5" y2="10.5" />
          <path d="M 13,3 L 13,13 L 20,13 L 20,5 L 18,3 Z M 18,3 L 18,5 L 20,5" />
          <line x1="14.5" y1="6.5" x2="18.5" y2="6.5" />
          <line x1="14.5" y1="8.5" x2="18.5" y2="8.5" />
          <line x1="14.5" y1="10.5" x2="18.5" y2="10.5" />
          <path d="M 5,17 Q 12,22 19,17" />
          <polyline points="16,16 19,17 18,20" />
        </svg>
      </button>
      <button class="hist-card-icon-btn info-edit" title="情報を編集">✏️</button>
    </div>`;

  // v1.45.0 GROUP-46：音声付エントリは下部ボタン行に padding-left:32px
  const actionsClass = entry.audioFilename ? "hist-card-actions has-audio" : "hist-card-actions";

  card.innerHTML = `
    <input type="checkbox" class="hist-select-box" ${_histSelected.has(entry.id) ? "checked" : ""} />
    ${thumbHtml}
    <div class="hist-card-overlay">
      ${iconClusterHtml}
      <div class="hist-card-body">
        <div class="hist-card-filename" title="${escHtml(entry.filename)}">${entry.source === "external_import" ? '<span class="hist-source-badge" title="外部取り込み">📥</span>' : ""}${escHtml(entry.filename)}</div>
        <div class="hist-card-path" title="${escHtml(primary)}">${escHtml(primary || "（パスなし）")}</div>
        ${authorHtml ? `<div class="hist-card-author-row">${authorHtml}</div>` : ""}
        <div class="hist-card-tags">${tagHtml}</div>
        <div class="hist-card-date">${escHtml(date)}</div>
        ${pageUrlHtml}
      </div>
      <div class="${actionsClass}">
        <button class="hist-card-btn open-folder" title="${escHtml(primary)}">保存先</button>
        <button class="hist-card-btn open-file" title="${escHtml(primary ? primary + '\\\\' + entry.filename : '')}">原寸</button>
        <button class="hist-card-btn del delete-guarded" title="削除">削除</button>
      </div>
      <div class="hist-info-editor">
        <div class="hist-info-editor-inner">
          <div class="hist-info-editor-title">✏️ 情報を編集</div>
          <div class="hist-info-editor-preview">
            <img class="hist-info-thumb" src="" alt="" style="display:none;" />
          </div>
          <div class="hist-info-field-group">
            <div class="hist-info-field-label">🏷️ タグ</div>
            <!-- v1.46.10 GROUP-22-author + box-grow：chips + input を統合 box 化、max-width 500px、flex-wrap で chip 数に応じ折返し -->
            <div class="hist-tag-editor-box" style="display:flex;flex-wrap:wrap;gap:3px;align-items:center;padding:3px 5px;border:1px solid rgba(255,255,255,0.4);border-radius:4px;background:rgba(255,255,255,0.1);max-width:500px;position:relative;">
              <div class="hist-tag-editor-chips" style="display:contents;"></div>
              <input type="text" class="hist-tag-editor-input" placeholder="タグを入力..." autocomplete="off" style="flex:1;min-width:80px;border:none;background:transparent;color:#fff;font-size:11px;padding:1px 4px;outline:none;font-family:inherit;" />
              <div class="hist-tag-editor-suggestions"></div>
            </div>
          </div>
          <div class="hist-info-field-group">
            <div class="hist-info-field-label">✏️ 権利者</div>
            <!-- v1.46.10 GROUP-22-author + box-grow：chips + input を統合 box 化、max-width 500px、flex-wrap で chip 数に応じ折返し -->
            <div class="hist-author-box" style="display:flex;flex-wrap:wrap;gap:3px;align-items:center;padding:3px 5px;border:1px solid rgba(255,255,255,0.3);border-radius:4px;background:rgba(255,255,255,0.08);max-width:500px;position:relative;">
              <div class="hist-author-chips" style="display:contents;"></div>
              <input type="text" class="hist-author-input" placeholder="追加(Enter)..." autocomplete="off" style="flex:1;min-width:80px;border:none;background:transparent;color:#fff;font-size:10px;padding:1px 4px;outline:none;font-family:inherit;" />
              <div class="hist-author-suggestions"></div>
            </div>
          </div>
          <div class="hist-info-field-group">
            <div class="hist-info-field-label">📁 保存先情報</div>
            <input type="text" class="hist-path-input" placeholder="保存先パス" />
          </div>
          <!-- v1.44.0 GROUP-16-a2: 識別情報を貼付して情報流用（v1.44.1 文言統一）
               v1.46.3 GROUP-59-info-edit-button revise: 識別情報ブロックをアクション行と同じ最下段に統合。
               左側に識別情報（コンパクト幅、入力欄上＋ボタン下）、右側に保存／閉じる／アンドゥを配置。
               全幅使用を避け、視線移動を圧縮（v1.46.2 で全幅化していた問題の修正）。 -->
          <div class="hist-info-bottom-row" style="display:flex;justify-content:space-between;align-items:flex-end;gap:12px;margin-top:6px;">
            <div class="hist-info-id-paste-group" style="flex:0 1 auto;min-width:0;max-width:60%;">
              <div class="hist-info-field-label" style="margin-bottom:2px;">📥 識別情報から反映</div>
              <input type="text" class="hist-id-paste-input" placeholder="他エントリの識別情報を貼付" autocomplete="off" style="width:200px;max-width:100%;box-sizing:border-box;font-size:11px;font-family:Consolas,monospace;" />
              <button class="hist-id-paste-apply" type="button" title="貼付した識別情報から情報を読み取り、反映対象を選択するダイアログを開く" style="display:block;margin-top:4px;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.3);border-radius:4px;cursor:pointer;color:#fff;font-size:10px;padding:2px 8px;font-family:inherit;width:200px;max-width:100%;">識別情報反映</button>
            </div>
            <!-- v1.46.3 GROUP-59-info-edit-button: bottom-row 統合のみ、ボタン順序は v1.46.2 のまま維持
                 -->
            <div class="hist-info-editor-actions" style="margin-top:0;flex:0 0 auto;">
              <button class="hist-info-editor-save">💾 保存</button>
              <button class="hist-info-editor-cancel">✕ 閉じる</button>
              <button class="hist-info-editor-undo" disabled>↩ アンドゥ</button>
            </div>
          </div>
        </div>
      </div>
    </div>`;

  // v1.41.0 GROUP-43 Phase 2 §5 案 A：thumbHtml が DOM に組み込まれた後に
  // サムネ読込を開始（GIF は canvas + Worker、非 GIF は <img> + dataUrl）
  // v1.41.2 GROUP-43 Phase 2-cache：非 GIF は frontend cache hit なら同期描画
  if (entry.thumbId) {
    if (_isGifEntry(entry)) {
      _setupGifCanvasInPlaceholder(card, entry, onThumbClick);
    } else {
      // GROUP-133 B：可視化時に lazy 取得（build 一斉 fetch を廃止）。observe は grid 挿入後（microtask 遅延）。
      _observeThumbPlaceholderDeferred(card, entry, onThumbClick);
    }
  }

  card.querySelector(".hist-select-box").addEventListener("change", (e) => {
    if (e.target.checked) _histSelected.add(entry.id);
    else                  _histSelected.delete(entry.id);
    card.classList.toggle("selected", e.target.checked);
    document.getElementById("hist-delete-selected").disabled = _histSelected.size === 0;
    document.getElementById("hist-deselect-all").disabled = _histSelected.size === 0;
    document.getElementById("hist-add-tag-selected").disabled = _histSelected.size === 0;
    document.getElementById("hist-add-author-selected").disabled = _histSelected.size === 0;
    document.getElementById("hist-replace-selected").disabled = _histSelected.size === 0;
    document.getElementById("hist-remove-selected").disabled = _histSelected.size === 0;
    document.getElementById("hist-sync-global-tags").disabled = _histSelected.size === 0;
    document.getElementById("hist-group-selected").disabled = _histSelected.size < 2;
    document.getElementById("hist-ungroup-selected").disabled = _histSelected.size === 0;
    _updateAudioToggleSelectedBtn();
    _updateFavBulkButtons();
  });

  card.querySelectorAll(".hist-card-tag").forEach(el => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      _applyTagFilter(el.dataset.tag.toLowerCase());
    });
  });

  // 作者チップクリックで絞り込み
  const authorChip = card.querySelector(".hist-card-author");
  if (authorChip) {
    authorChip.addEventListener("click", (e) => {
      e.stopPropagation();
      _applyAuthorFilter(authorChip.dataset.author.toLowerCase());
    });
  }

  // ── v1.44.0 GROUP-16-a1：識別情報（UUID）コピー ──────────────────────
  const idCopyBtn = card.querySelector(".hist-id-copy");
  if (idCopyBtn) {
    idCopyBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(idCopyBtn.dataset.copyId || entry.id);
        showStatus("📋 識別情報をコピーしました");
      } catch (err) {
        showStatus(`❌ クリップボードにコピーできませんでした: ${err?.message || err}`, true);
      }
    });
  }

  // ── 情報を編集 パネル ──────────────────────────────────────────
  // v1.45.0 GROUP-46：情報を編集ボタンは右上アイコンクラスタ内 (.hist-card-icon-btn.info-edit) へ移動
  const infoEditBtn     = card.querySelector(".info-edit");
  const infoEditor      = card.querySelector(".hist-info-editor");
  const infoThumb       = card.querySelector(".hist-info-thumb");
  const editorChips     = card.querySelector(".hist-tag-editor-chips");
  const editorInput     = card.querySelector(".hist-tag-editor-input");
  const editorSuggestions = card.querySelector(".hist-tag-editor-suggestions");
  const authorChipsEl   = card.querySelector(".hist-author-chips");
  const authorInput     = card.querySelector(".hist-author-input");
  const authorSugEl     = card.querySelector(".hist-author-suggestions");
  const pathInput       = card.querySelector(".hist-path-input");
  const undoBtn         = card.querySelector(".hist-info-editor-undo");
  const infoSaveBtn     = card.querySelector(".hist-info-editor-save");
  const infoCancelBtn   = card.querySelector(".hist-info-editor-cancel");
  const idPasteInput    = card.querySelector(".hist-id-paste-input");
  const idPasteApplyBtn = card.querySelector(".hist-id-paste-apply");

  let pendingTags    = new Set(entry.tags    || []);
  let pendingAuthors = [...getEntryAuthors(entry)];
  let _undoStack     = [];  // { type, tag/author/oldPath/newPath }
  let _prevPath      = "";

  // ---- タグチップ描画（メインタグ + サブタグを同一エリアに混在表示）----
  function renderEditorChips() {
    editorChips.innerHTML = "";
    // メインタグ（新規入力で追加されるのもこちら）
    pendingTags.forEach(t => {
      const chip = document.createElement("span");
      chip.className = "hist-tag-editor-chip";
      chip.dataset.type = "main";
      chip.textContent = t;
      const del = document.createElement("button");
      del.textContent = "×";
      del.tabIndex = -1; // v1.46.10 GROUP-22-tab：Tab で chip × を skip して次の input へ
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        _undoStack.push({ type: "deleteTag", tag: t });
        pendingTags.delete(t);
        renderEditorChips();
        saveEntryNow();
        updateUndoBtn();
      });
      chip.appendChild(del);
      editorChips.appendChild(chip);
    });
  }

  // GROUP-161：表示切替は .visible クラス方式（settings.html の .hist-tag-editor-suggestions.visible と整合）。
  // 旧実装の style.display = "" はクラス側の display:none を打ち消せず、候補が一度も表示されなかった。
  function showTagSuggestions(query) {
    editorSuggestions.innerHTML = "";
    if (!query) { editorSuggestions.classList.remove("visible"); return; }
    const q = query.toLowerCase();
    const matches = globalTags.filter(t => t.toLowerCase().includes(q) && !pendingTags.has(t)).slice(0, 8);
    if (!matches.length) { editorSuggestions.classList.remove("visible"); return; }
    matches.forEach(t => {
      const item = document.createElement("div");
      item.className = "suggestion-item";
      item.textContent = t;
      item.addEventListener("mousedown", (e) => {
        e.preventDefault();
        _undoStack.push({ type: "addTag", tag: t });
        pendingTags.add(t);
        editorInput.value = "";
        editorSuggestions.classList.remove("visible");
        renderEditorChips();
        saveEntryNow();
        updateUndoBtn();
      });
      editorSuggestions.appendChild(item);
    });
    editorSuggestions.classList.add("visible");
  }

  // ---- 作者チップ描画 ----
  function renderAuthorEditorChips() {
    authorChipsEl.innerHTML = "";
    pendingAuthors.forEach(a => {
      const chip = document.createElement("span");
      chip.className = "hist-author-chip";
      chip.textContent = a;
      const del = document.createElement("button");
      del.textContent = "×";
      del.tabIndex = -1; // v1.46.10 GROUP-22-tab：Tab で chip × を skip して次の input へ
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        _undoStack.push({ type: "deleteAuthor", author: a });
        pendingAuthors = pendingAuthors.filter(x => x !== a);
        renderAuthorEditorChips();
        saveEntryNow();
        updateUndoBtn();
      });
      chip.appendChild(del);
      authorChipsEl.appendChild(chip);
    });
  }

  function showAuthorEditorSuggestions(q) {
    authorSugEl.innerHTML = "";
    const matches = (q
      ? globalAuthors.filter(a => a.toLowerCase().includes(q.toLowerCase()))
      : globalAuthors
    ).filter(a => !pendingAuthors.includes(a)).slice(0, 8);
    // GROUP-161：表示切替は .visible クラス方式（settings.html の .hist-author-suggestions.visible と整合）
    if (!matches.length) { authorSugEl.classList.remove("visible"); return; }
    matches.forEach(a => {
      const item = document.createElement("div");
      item.className = "suggestion-item";
      item.textContent = a;
      item.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        if (!pendingAuthors.includes(a)) {
          _undoStack.push({ type: "addAuthor", author: a });
          pendingAuthors.push(a);
          renderAuthorEditorChips();
          saveEntryNow();
          updateUndoBtn();
        }
        authorInput.value = "";
        authorSugEl.classList.remove("visible");
      });
      authorSugEl.appendChild(item);
    });
    authorSugEl.classList.add("visible");
  }

  // ---- リアルタイム保存 ----
  async function saveEntryNow() {
    // v1.45.5 Phase C-2: saveHistory は migration aware
    const stored = await browser.storage.local.get(["globalTags", "globalAuthors"]);
    // v1.46.40 GROUP-118：全件 read/clear+put をやめ、in-memory の該当 entry を更新して差分 put。globalTags/Authors は storage.local。
    const target  = (_historyData || []).find(h => h.id === entry.id);
    if (!target) return;
    target.tags    = [...pendingTags];
    target.authors = [...pendingAuthors];
    delete target.author;
    const newPath = pathInput.value.trim();
    if (newPath) target.savePaths = [newPath];
    const gTagSet    = new Set([...(stored.globalTags    || []), ...pendingTags]);
    const gAuthorSet = new Set([...(stored.globalAuthors || []), ...pendingAuthors]);
    await browser.storage.local.set({ globalTags: [...gTagSet], globalAuthors: [...gAuthorSet] });
    await _patchSaveHistory({ put: [target] });
    globalTags    = [...gTagSet];
    globalAuthors = [...gAuthorSet];
    showStatus("自動保存しました ✔");
  }

  function updateUndoBtn() {
    if (undoBtn) undoBtn.disabled = _undoStack.length === 0;
  }

  // ---- パネル開閉 ----
  infoEditBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const isOpen = infoEditor.classList.contains("open");
    if (isOpen) { closeInfoEditor(); return; }
    // 現在値でリセット
    pendingTags    = new Set(entry.tags    || []);
    pendingAuthors = [...getEntryAuthors(entry)];
    pathInput.value = primary || "";
    _prevPath      = pathInput.value;
    _undoStack     = [];
    renderEditorChips();
    renderAuthorEditorChips();
    updateUndoBtn();
    editorInput.value = "";
    editorSuggestions.classList.remove("visible");
    authorInput.value = "";
    authorSugEl.classList.remove("visible");
    // サムネイル取得→インライン表示
    // GROUP-133 B：card の img.src は revoke 済 Blob URL になり得る（コピー不可）。常に thumbId から取得。
    if (entry.thumbId) {
      browser.runtime.sendMessage({ type: "GET_THUMB_DATA_URL", thumbId: entry.thumbId })
        .then(r => { if (r?.dataUrl) { infoThumb.src = r.dataUrl; infoThumb.style.display = ""; } })
        .catch(() => {});
    }
    infoEditor.classList.add("open");
    editorInput.focus();
  });

  // パネルを閉じる際の共通処理：タイル差分更新・絞り込み非合致なら非表示
  function closeInfoEditor() {
    infoEditor.classList.remove("open");
    _refreshHistCardByEntryId(entry.id);
    _updateHistCount();
  }

  // 明示的な保存ボタン（リアルタイム保存と併用）
  infoSaveBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    await saveEntryNow();
    showStatus("保存しました ✔");
    // ボタンに視覚フィードバック
    infoSaveBtn.textContent = "✔ 保存済み";
    infoSaveBtn.disabled = true;
    setTimeout(() => { infoSaveBtn.textContent = "💾 保存"; infoSaveBtn.disabled = false; }, 1200);
  });

  infoCancelBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    closeInfoEditor();
  });

  // ── v1.44.0 GROUP-16-a2：ID 貼付して情報流用（確認ダイアログで個別 ON/OFF）──
  if (idPasteApplyBtn && idPasteInput) {
    idPasteApplyBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const pastedId = (idPasteInput.value || "").trim();
      if (!pastedId) {
        showStatus("⚠️ 識別情報を貼付してください", true);
        return;
      }
      const src = (_historyData || []).find(h => h.id === pastedId);
      if (!src) {
        showStatus(`❌ 該当する保存履歴が見つかりません: ${pastedId.slice(0, 12)}…`, true);
        return;
      }
      // 確認ダイアログを表示し、選択結果を受け取って pendingTags / pendingAuthors / pathInput に反映
      const result = await _showIdPasteConfirmDialog(src);
      if (!result) return; // キャンセル
      // pendingTags：mainTag を先頭にして merge（既存タグは保持＋ src の選択タグを追加）
      if (result.tags && result.tags.length > 0) {
        const merged = [];
        if (result.mainTag) merged.push(result.mainTag);
        for (const t of result.tags) if (!merged.includes(t)) merged.push(t);
        for (const t of pendingTags) if (!merged.includes(t)) merged.push(t);
        pendingTags = new Set(merged);
        renderEditorChips();
      }
      // pendingAuthors：merge（既存＋ src 選択）
      if (result.authors && result.authors.length > 0) {
        for (const a of result.authors) {
          if (!pendingAuthors.includes(a)) pendingAuthors.push(a);
        }
        renderAuthorEditorChips();
      }
      // pageUrl：editor 内に専用 input が無いので、保存時に entry.pageUrl を上書きする pendingPageUrl を仕掛ける
      if (result.applyPageUrl && src.pageUrl) {
        // 保存ハンドラが entry.pageUrl を更新する経路がない場合、entry を直接書き換えて保存時に saveHistory に反映
        entry.pageUrl = src.pageUrl;
        showStatus(`📥 反映：tags ${result.tags.length} 件 / authors ${result.authors.length} 件 / pageUrl 上書き`);
      } else {
        showStatus(`📥 反映：tags ${result.tags.length} 件 / authors ${result.authors.length} 件`);
      }
      idPasteInput.value = "";
    });
    idPasteInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        idPasteApplyBtn.click();
      }
    });
  }

  // オーバーレイ背景クリックで閉じる
  infoEditor.addEventListener("click", (e) => {
    if (e.target === infoEditor) {
      closeInfoEditor();
    }
  });

  // ---- タグ入力配線 ----
  editorInput.addEventListener("input", () => showTagSuggestions(editorInput.value.trim()));
  // GROUP-161：以下の表示判定・表示切替も .visible クラス方式へ統一
  editorInput.addEventListener("blur", () => { setTimeout(() => { editorSuggestions.classList.remove("visible"); }, 150); });
  // v1.46.27 GROUP-100：上下キー active 移動
  const _editorTagNav = _setupSuggestKbdNav({
    input: editorInput,
    getItems: () => editorSuggestions.querySelectorAll(".suggestion-item"),
    isVisible: () => editorSuggestions.classList.contains("visible") && editorSuggestions.children.length > 0,
  });
  editorInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      // v1.46.27 GROUP-100：active があれば優先
      const active = _editorTagNav.pickActive();
      if (active && editorSuggestions.classList.contains("visible")) {
        e.preventDefault();
        const val = active.textContent;
        if (val && !pendingTags.has(val)) {
          _undoStack.push({ type: "addTag", tag: val });
          pendingTags.add(val);
          editorInput.value = "";
          editorSuggestions.classList.remove("visible");
          renderEditorChips();
          saveEntryNow();
          updateUndoBtn();
        }
        _editorTagNav.reset();
        return;
      }
      e.preventDefault();
      const val = editorInput.value.trim();
      if (val) {
        _undoStack.push({ type: "addTag", tag: val });
        pendingTags.add(val);
        editorInput.value = "";
        editorSuggestions.classList.remove("visible");
        renderEditorChips();
        saveEntryNow();
        updateUndoBtn();
      }
    } else if (e.key === "Escape") {
      closeInfoEditor();
    } else if (e.key === "Backspace" && !editorInput.value && pendingTags.size > 0) {
      // GROUP-162：入力欄が空の状態で Backspace → 直前に追加したタグを削除（隣接する✕ボタン=6349-6351と同仕様）
      const last = [...pendingTags].at(-1);
      _undoStack.push({ type: "deleteTag", tag: last });
      pendingTags.delete(last);
      renderEditorChips();
      saveEntryNow();
      updateUndoBtn();
    }
  });

  // ---- 作者入力配線 ----
  authorInput.addEventListener("input", () => showAuthorEditorSuggestions(authorInput.value.trim()));
  // GROUP-161：以下の表示判定・表示切替も .visible クラス方式へ統一
  authorInput.addEventListener("blur", () => { setTimeout(() => { authorSugEl.classList.remove("visible"); }, 150); });
  // v1.46.27 GROUP-100：上下キー active 移動
  const _editorAuthorNav = _setupSuggestKbdNav({
    input: authorInput,
    getItems: () => authorSugEl.querySelectorAll(".suggestion-item"),
    isVisible: () => authorSugEl.classList.contains("visible") && authorSugEl.children.length > 0,
  });
  authorInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      // v1.46.27 GROUP-100：active があれば優先
      const active = _editorAuthorNav.pickActive();
      if (active && authorSugEl.classList.contains("visible")) {
        e.preventDefault();
        const val = active.textContent;
        if (val && !pendingAuthors.includes(val)) {
          _undoStack.push({ type: "addAuthor", author: val });
          pendingAuthors.push(val);
          renderAuthorEditorChips();
          saveEntryNow();
          updateUndoBtn();
        }
        authorInput.value = "";
        authorSugEl.classList.remove("visible");
        _editorAuthorNav.reset();
        return;
      }
      e.preventDefault();
      const val = authorInput.value.trim();
      if (val && !pendingAuthors.includes(val)) {
        _undoStack.push({ type: "addAuthor", author: val });
        pendingAuthors.push(val);
        renderAuthorEditorChips();
        saveEntryNow();
        updateUndoBtn();
      }
      authorInput.value = "";
      authorSugEl.classList.remove("visible");
    } else if (e.key === "Backspace" && !authorInput.value && pendingAuthors.length > 0) {
      // GROUP-162：入力欄が空の状態で Backspace → 直前に追加した権利者を削除（隣接する✕ボタン=6397-6399と同仕様）
      const last = pendingAuthors.at(-1);
      _undoStack.push({ type: "deleteAuthor", author: last });
      pendingAuthors = pendingAuthors.filter(x => x !== last);
      renderAuthorEditorChips();
      saveEntryNow();
      updateUndoBtn();
    }
  });

  // ---- パス入力 blur で自動保存 ----
  async function commitPathChange() {
    const newPath = pathInput.value.trim();
    if (newPath !== _prevPath) {
      _undoStack.push({ type: "changePath", oldPath: _prevPath, newPath });
      _prevPath = newPath;
      await saveEntryNow();
      updateUndoBtn();
    }
  }
  pathInput.addEventListener("blur", commitPathChange);
  pathInput.addEventListener("keydown", async (e) => {
    if (e.key === "Enter") { e.preventDefault(); await commitPathChange(); }
  });

  // ---- アンドゥ ----
  if (undoBtn) {
    undoBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (!_undoStack.length) return;
      const op = _undoStack.pop();
      if      (op.type === "addTag")         pendingTags.delete(op.tag);
      else if (op.type === "deleteTag")      pendingTags.add(op.tag);
      else if (op.type === "addAuthor")      pendingAuthors = pendingAuthors.filter(a => a !== op.author);
      else if (op.type === "deleteAuthor")   pendingAuthors.push(op.author);
      else if (op.type === "changePath")     { pathInput.value = op.oldPath; _prevPath = op.oldPath; }
      renderEditorChips();
      renderAuthorEditorChips();
      await saveEntryNow();
      updateUndoBtn();
    });
  }

  // タグ削除ボタン（削除モード時のみ表示）
  card.querySelectorAll(".hist-tag-del-btn").forEach(btn => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const tag = btn.dataset.tag;
      if (!confirm(`「${tag}」をこの履歴から削除しますか？`)) return;
      // v1.46.40 GROUP-118：全件 read/clear+put をやめ、in-memory の該当 entry を更新して差分 put。
      const target = (_historyData || []).find(h => h.id === entry.id);
      if (target) {
        target.tags = (target.tags || []).filter(t => t !== tag);
        await _patchSaveHistory({ put: [target] });
        _refreshHistCardByEntryId(entry.id);
        _updateHistCount();
      }
    });
  });

  card.querySelector(".hist-card-btn.open-folder").addEventListener("click", (e) => {
    e.stopPropagation();
    if (primary) browser.runtime.sendMessage({ type: "OPEN_EXPLORER", path: primary });
  });

  card.querySelector(".hist-card-btn.open-file").addEventListener("click", async (e) => {
    e.stopPropagation();
    if (!primary || !entry.filename) { showStatus("⚠️ 保存先情報が取得できません", true); return; }
    const filePath = primary.replace(/[\\/]+$/, "") + "\\" + entry.filename;
    // v1.22.9: 拡張ページ viewer.html を開き、大容量 GIF も含めてそこで描画する。
    // viewer.js 側で FETCH_FILE_AS_DATAURL を叩いて dataUrl / chunksB64 を処理する。
    // v1.32.0 GROUP-28 mvdl Phase 2：関連音声があれば audioPath / audioMime も query 経由で viewer へ。
    let viewerUrl = browser.runtime.getURL("src/viewer/viewer.html") + "?path=" + encodeURIComponent(filePath);
    if (entry.audioFilename) {
      const audioFilePath = primary.replace(/[\\/]+$/, "") + "\\" + entry.audioFilename;
      viewerUrl += "&audioPath=" + encodeURIComponent(audioFilePath);
      viewerUrl += "&audioMime=" + encodeURIComponent(entry.audioMimeType || "audio/webm");
    }
    window.open(viewerUrl, "_blank");
  });

  card.querySelector(".hist-card-btn.del").addEventListener("click", async (e) => {
    e.stopPropagation();
    if (!confirm(`「${entry.filename}」を履歴から削除しますか？`)) return;
    if (entry.thumbId) {
      await browser.runtime.sendMessage({ type: "DELETE_THUMB", thumbId: entry.thumbId });
    }
    _historyData = _historyData.filter(h => h.id !== entry.id);
    // v1.46.40 GROUP-118：全件 clear+put をやめ、当該 id のみ差分削除。
    await _patchSaveHistory({ delete: [entry.id] });
    _histSelected.delete(entry.id);
    _refreshHistCardByEntryId(entry.id);
    _updateHistToolbarButtons();
    _updateHistCount();
    showStatus("削除しました");
  });
}

/** ⑤ ライトボックス表示 */
function showLightbox(dataUrl, filename) {
  const existing = document.querySelector(".lightbox-overlay");
  if (existing) existing.remove();

  const overlay = document.createElement("div");
  overlay.className = "lightbox-overlay";
  overlay.innerHTML = `
    <button class="lb-close" title="閉じる">✕</button>
    <img src="${dataUrl}" alt="${escHtml(filename)}" />
    <div class="lb-info">${escHtml(filename)}</div>
  `;

  // オーバーレイ背景クリックで閉じる
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) overlay.remove();
  });
  overlay.querySelector(".lb-close").addEventListener("click", () => overlay.remove());

  // Escape キーで閉じる
  const onKey = (e) => { if (e.key === "Escape") { overlay.remove(); document.removeEventListener("keydown", onKey); } };
  document.addEventListener("keydown", onKey);

  document.body.appendChild(overlay);
}

/** グループ内ナビゲーション付きライトボックス */
function showGroupLightbox(dataUrls, startIndex, items, globalCtx) {
  // globalCtx: { startEntryIndex } — _historyDataの何番目かを指定（省略可）
  const existing = document.querySelector(".lightbox-overlay");
  if (existing) existing.remove();

  let currentIdx = startIndex;
  let total = dataUrls.length; // 全体ナビで単独 entry 表示に切替えた際は 1 に更新（updateView が counter/nav に使用）

  // 読み進める方向設定を取得（デフォルト: rtl = 右→左 = ◀で次ページ）
  browser.storage.local.get("groupReadDirection").then(({ groupReadDirection }) => {
    const rtl = (groupReadDirection || "rtl") === "rtl";

    const overlay = document.createElement("div");
    overlay.className = "lightbox-overlay";
    overlay.innerHTML = `
      <button class="lb-close" title="閉じる">✕</button>
      <button class="lb-nav lb-left" title="${rtl ? "次の画像(グループ内)" : "前の画像(グループ内)"}" style="
        position:fixed;
        background:rgba(255,255,255,.2);border:none;color:#fff;font-size:36px;
        width:52px;height:52px;border-radius:50%;cursor:pointer;display:flex;
        align-items:center;justify-content:center;transition:background .15s;
        left:20px;top:50%;">&#8249;</button>
      <button class="lb-nav lb-right" title="${rtl ? "前の画像(グループ内)" : "次の画像(グループ内)"}" style="
        position:fixed;
        background:rgba(255,255,255,.2);border:none;color:#fff;font-size:36px;
        width:52px;height:52px;border-radius:50%;cursor:pointer;display:flex;
        align-items:center;justify-content:center;transition:background .15s;
        right:20px;top:50%;">&#8250;</button>
      <button class="lb-nav lb-up" title="前の履歴（全体）" style="
        position:fixed;left:50%;
        background:rgba(255,255,255,.2);border:none;color:#fff;font-size:28px;
        width:52px;height:52px;border-radius:50%;cursor:pointer;display:flex;
        align-items:center;justify-content:center;transition:background .15s;
        top:20px;">&#8963;</button>
      <button class="lb-nav lb-down" title="次の履歴（全体）" style="
        position:fixed;left:50%;
        background:rgba(255,255,255,.2);border:none;color:#fff;font-size:28px;
        width:52px;height:52px;border-radius:50%;cursor:pointer;display:flex;
        align-items:center;justify-content:center;transition:background .15s;
        bottom:60px;">&#8964;</button>
      <img class="lb-img" src="" alt="" />
      <canvas class="lb-canvas" style="display:none;"></canvas>
      <div class="lb-info" style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;justify-content:center;">
        <span class="lb-label-group" style="font-size:10px;color:rgba(255,255,255,.6);white-space:nowrap;">グループ内</span>
        <span class="lb-counter"></span>
        <span class="lb-label-all" style="font-size:10px;color:rgba(255,255,255,.6);white-space:nowrap;"></span>
        <span class="lb-filename"></span>
        <button class="lb-audio hist-card-audio-icon" data-muted="1" title="音声再生" style="display:none; position:relative; left:auto; bottom:auto;">🔇</button>
      </div>
    `;

    const img = overlay.querySelector(".lb-img");
    const lbCanvas = overlay.querySelector(".lb-canvas");
    // GROUP-142 Stage 5：ライトボックスの GIF はコアの canvas 描画＋追従。
    // 音声は LB 専用インスタンス（背景タイルの _histAudioCache・ボタン状態とは独立＝押下が背景側の
    // ボタンへ伝播しない）。entry 切替・クローズで player/音声とも破棄する。
    let lbPlayer = null;
    let lbAudio = null; // { audio, blobUrl, entryId }
    let lbGen = 0;      // 表示世代（entry 切替・クローズ後に届く stale 応答を無害化）
    let lbClosed = false; // closeLb 済みフラグ（音声読込 await 中に閉じた場合の孤児再生防止）
    function _lbDestroyPlayer() {
      if (lbPlayer) { try { lbPlayer.destroy(); } catch (_) {} lbPlayer = null; }
    }
    function _lbAudioStop() {
      if (lbAudio) {
        try { lbAudio.audio.pause(); } catch (_) {}
        try { URL.revokeObjectURL(lbAudio.blobUrl); } catch (_) {}
        lbAudio = null;
      }
    }
    const counter = overlay.querySelector(".lb-counter");
    const filenameEl = overlay.querySelector(".lb-filename");
    const labelAll   = overlay.querySelector(".lb-label-all");
    const leftBtn  = overlay.querySelector(".lb-left");
    const rightBtn = overlay.querySelector(".lb-right");

    // グループが1枚のみの場合は左右ナビを非表示
    if (total <= 1) {
      leftBtn.style.display  = "none";
      rightBtn.style.display = "none";
    }
    const upBtn    = overlay.querySelector(".lb-up");
    const downBtn  = overlay.querySelector(".lb-down");

    // 全体ナビ用：現在表示中のインデックス（絞り込み中は絞り込み結果内）
    const _globalData = _currentFilteredHistory ?? _historyData;
    let globalIdx = globalCtx?.startEntryIndex ?? -1;
    const totalGlobal = _globalData.length;

    function updateGlobalLabel() {
      if (globalIdx < 0) { labelAll.textContent = ""; return; }
      const label = _currentFilteredHistory ? "絞り込み結果" : "全体";
      labelAll.textContent = `${label} ${totalGlobal - globalIdx} / ${totalGlobal}`;
      upBtn.style.opacity   = globalIdx > 0 ? "1" : "0.3";
      downBtn.style.opacity = globalIdx < totalGlobal - 1 ? "1" : "0.3";
    }

    function goGlobalPrev() {
      // 全体の新しい方（インデックス小＝新しい）
      if (globalIdx <= 0) return;
      globalIdx--;
      openGlobalEntry(globalIdx);
    }
    function goGlobalNext() {
      // 全体の古い方（インデックス大＝古い）
      if (globalIdx >= totalGlobal - 1) return;
      globalIdx++;
      openGlobalEntry(globalIdx);
    }

    function openGlobalEntry(gIdx) {
      const entry = _globalData[gIdx];
      if (!entry) return;
      // v1.50.0 UAT NG 対応：従来は img 直更新のみで updateView を迂回していたため、
      // ①旧 LB player / LB 音声が破棄されず（音声が鳴り続ける）②GIF の canvas 表示に切替わらず
      // ③items 未差替でナビ後の音声ボタンが別 entry の音声を鳴らす、の 3 点が壊れていた。
      // items/dataUrls を単独 entry（1/1 表示）に差し替えて updateView へ一元化する
      // （破棄・GIF canvas 化・音声ボタン更新・suspend 差し替えはすべて updateView 内で行われる）。
      // 呼出元の配列を汚さないよう再代入（updateView は closure 変数経由で参照するため追従する）。
      items = [entry];
      dataUrls = [null];
      total = 1;
      updateView(0);
    }

    upBtn.addEventListener("click", (e) => { e.stopPropagation(); goGlobalPrev(); });
    downBtn.addEventListener("click", (e) => { e.stopPropagation(); goGlobalNext(); });

    // 上下ボタンの位置：画面上下端と画像の中間
    // rtl: ◀(left)=次(idx+1)、▶(right)=前(idx-1)
    // ltr: ◀(left)=前(idx-1)、▶(right)=次(idx+1)
    function goPrev() { if (currentIdx < total - 1) updateView(currentIdx + 1); }
    function goNext() { if (currentIdx > 0) updateView(currentIdx - 1); }

    /** ナビゲーションボタンを固定位置に設定（画面中央基準・画像に依存しない） */
    function setFixedNavPositions() {
      const cx  = window.innerWidth  / 2;
      const cy  = window.innerHeight / 2;
      const btn = 52;

      // ◀：画面の左1/4、縦中央
      leftBtn.style.cssText  += `;left:${Math.round(cx / 2 - btn / 2)}px;top:${Math.round(cy - btn / 2)}px;right:auto;`;
      // ▶：画面の右1/4、縦中央
      rightBtn.style.cssText += `;left:${Math.round(cx + cx / 2 - btn / 2)}px;top:${Math.round(cy - btn / 2)}px;right:auto;`;
      // ▲：画面の上1/4、横中央
      upBtn.style.cssText    += `;top:${Math.round(cy / 2 - btn / 2)}px;left:${Math.round(cx - btn / 2)}px;bottom:auto;`;
      // ▼：画面の下1/4、横中央
      downBtn.style.cssText  += `;top:${Math.round(cy + cy / 2 - btn / 2)}px;left:${Math.round(cx - btn / 2)}px;bottom:auto;`;
    }

    // v1.32.0 GROUP-28 mvdl Phase 2：Lightbox の音声ボタン
    const audioBtn = overlay.querySelector(".lb-audio");

    function updateView(idx) {
      currentIdx = idx;
      const entry = items[idx];
      const url = dataUrls[idx];
      // GROUP-142 Stage 5：entry 切替時は前の LB player / LB 音声を破棄（表示中の 1 枚だけが再生される）
      const gen = ++lbGen;
      _lbDestroyPlayer();
      _lbAudioStop();
      // 従来の img + dataUrl 経路（非 GIF、および GIF の decode 失敗 fallback）
      const showAsImg = () => {
        lbCanvas.style.display = "none";
        img.style.display = "";
        const u = dataUrls[idx];
        if (u) {
          img.src = u;
        } else if (entry?.thumbId) {
          img.src = "";
          browser.runtime.sendMessage({ type: "GET_THUMB_DATA_URL", thumbId: entry.thumbId })
            .then(r => { if (r?.dataUrl && gen === lbGen) { img.src = r.dataUrl; dataUrls[idx] = r.dataUrl; } })
            .catch(() => {});
        } else {
          img.src = ""; // dataUrl もサムネも無い entry：前の画像を残さない（全体ナビの旧挙動と同じ明示クリア）
        }
      };
      if (entry && entry.thumbId && _isGifEntry(entry) && window.BTGifAudio) {
        // GIF：コアの canvas 描画（音声なしでも自走。音声再生時は追従＝ずれ非累積・協調ループ）
        img.style.display = "none";
        lbCanvas.style.display = "";
        lbPlayer = BTGifAudio.createGifPlayer({
          canvas: lbCanvas,
          getBuffer: async () => {
            const r = await _getThumbBlob(entry.thumbId);
            if (!r.ok || !r.blob) return null;
            return await r.blob.arrayBuffer();
          },
          onError: () => {
            if (gen !== lbGen) return; // 既に別 entry へ切替済み（stale）
            lbPlayer = null;
            showAsImg();
          },
        });
      } else {
        showAsImg();
      }
      img.alt = entry?.filename || "";
      // 表示番号は UI 表示用：rtlなら「新しい順 (total-idx)」、ltrなら「古い順 (idx+1)」
      const displayNum = rtl ? (total - idx) : (idx + 1);
      counter.textContent = `${displayNum} / ${total}`;
      filenameEl.textContent = entry?.filename || "";
      leftBtn.style.opacity  = rtl ? (idx < total - 1 ? "1" : "0.3") : (idx > 0 ? "1" : "0.3");
      rightBtn.style.opacity = rtl ? (idx > 0 ? "1" : "0.3")         : (idx < total - 1 ? "1" : "0.3");
      updateGlobalLabel();
      setFixedNavPositions();

      // v1.32.0：現在エントリに音声ファイルがあれば Lightbox の音声ボタンを表示
      // GROUP-142 Stage 5：ボタン状態は LB ローカル。data-audio-entry-id を付けない
      //（付けると _updateAudioButtonsForEntry の一括更新に巻き込まれ、背景タイルのボタンと相互反応する）。
      // entry 切替直後は必ず停止状態（上で _lbAudioStop 済み）。
      if (entry && entry.audioFilename) {
        audioBtn.style.display = "";
        audioBtn.dataset.muted = "1";
        audioBtn.textContent = "🔇";
        // 読込 await 中に切替えると handler 側の disabled=false がスキップされるため、ここで確実に解除
        //（解除しないと切替先のボタンが disabled のまま固着しクリック不能になる）
        audioBtn.disabled = false;
        audioBtn.title = `音声再生: ${entry.audioFilename}`;
      } else {
        audioBtn.style.display = "none";
      }
      // GROUP-15 ライトボックス連動：今見ている entry の元タイル（GIF アニメ＋音声）を一時停止
      // （前の entry 分はヘルパー内で先に再開される。クローズ時は _lbResumeEntryTile）
      _lbSuspendEntryTile(entry);
    }

    audioBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const entry = items[currentIdx];
      if (!entry || !entry.audioFilename) return;
      // GROUP-142 Stage 5：LB 専用の音声インスタンスで再生/停止。
      // 背景タイルの _histAudioCache・_histAudioPlayingIds・ボタン状態には一切触れない。
      const playing = lbPlayer ? (lbPlayer.isFollowing && lbPlayer.isFollowing())
                               : (lbAudio && !lbAudio.audio.paused);
      if (playing) {
        try { lbAudio.audio.pause(); lbAudio.audio.currentTime = 0; } catch (_) {}
        if (lbPlayer) lbPlayer.unfollow();
        audioBtn.dataset.muted = "1";
        audioBtn.textContent = "🔇";
        return;
      }
      // GROUP-28：GIF のアニメ準備（ready）前は音声を開始しない（後から始まる GIF とのズレ防止）
      if (lbPlayer && !lbPlayer.isReady()) {
        const t0 = audioBtn.textContent;
        audioBtn.textContent = "⏳";
        setTimeout(() => { try { audioBtn.textContent = t0; } catch (_) {} }, 900);
        return;
      }
      // 音声読込〜再生は await を跨ぐ。この間に閉じる/entry 切替が起きると、閉じた後にロード完了→
      // 再生開始して止める手段がなくなる（v1.50.0 UAT NG：閉じてもプレビュー音声が鳴り続ける）。
      // 世代を取り、各 await 後に「閉じていない・同じ表示のまま」を確認してから進める。
      const gen0 = lbGen;
      const aborted = () => lbClosed || gen0 !== lbGen;
      if (!lbAudio || lbAudio.entryId !== entry.id) {
        _lbAudioStop();
        audioBtn.disabled = true;
        const t0 = audioBtn.textContent;
        audioBtn.textContent = "⏳";
        const paths = Array.isArray(entry.savePaths) ? entry.savePaths : (entry.savePath ? [entry.savePath] : []);
        const primary = paths[0];
        if (!primary) {
          console.warn("[lb-audio] パス情報がありません", { entry });
          audioBtn.textContent = t0; audioBtn.disabled = false;
          return;
        }
        const audioFilePath = primary.replace(/[\\/]+$/, "") + "\\" + entry.audioFilename;
        const blob = await BTFiles.readFileChunksBlob(audioFilePath, entry.audioMimeType || "audio/webm");
        if (aborted()) return; // 読込中に閉じた/切替えた＝音声を作らない（孤児再生防止）
        if (!blob) {
          console.warn("[lb-audio] 音声読込失敗", { path: audioFilePath });
          audioBtn.textContent = t0; audioBtn.disabled = false;
          return;
        }
        const blobUrl = URL.createObjectURL(blob);
        const audio = new Audio(blobUrl);
        audio.loop = true; // 非 GIF 用既定。GIF 追従時はコアが協調制御で上書き
        lbAudio = { audio, blobUrl, entryId: entry.id };
        audioBtn.textContent = t0;
        audioBtn.disabled = false;
      }
      try {
        // play 解決前に閉じた/切替えた場合に止めるのは「この呼び出しが再生した音声」だけにする
        //（極端な順序で後続クリックの新音声を誤停止しないよう、await 前に自分の対象を捕まえる）
        const myAudio = lbAudio;
        await myAudio.audio.play();
        if (aborted()) { try { myAudio.audio.pause(); } catch (_) {} return; }
        // GIF なら追従駆動へ（逆算・協調ループ・停止検知はコアが担う）
        if (lbPlayer) lbPlayer.followAudio(myAudio.audio, "lb-" + entry.id);
        audioBtn.dataset.muted = "0";
        audioBtn.textContent = "🔊";
      } catch (err) {
        console.warn("[lb-audio] 再生エラー", err);
      }
    });

    if (rtl) {
      leftBtn.addEventListener("click", goPrev);
      rightBtn.addEventListener("click", goNext);
    } else {
      leftBtn.addEventListener("click", goNext);
      rightBtn.addEventListener("click", goPrev);
    }

    const onResize = () => setFixedNavPositions();
    window.addEventListener("resize", onResize);

    // GROUP-15 ライトボックス連動：クローズ 3 経路（背景クリック／✕／Escape）で元タイルを再開。
    // レビュー指摘(B-1)：背景クリック・✕ でも keydown リスナを解除（未解除だとクローズ後の
    // 矢印キーで updateView→suspend が発火し、タイルが停止されたまま復帰不能になる）
    // GROUP-142 Stage 5：LB player / LB 音声もクローズで必ず破棄（Worker session・Blob URL の leak 防止）
    const closeLb = () => {
      lbClosed = true; // 音声読込 await 中に閉じた場合、読込完了側が再生を開始しない（孤児再生防止）
      lbGen++;
      overlay.remove();
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
      _lbDestroyPlayer();
      _lbAudioStop();
      _lbResumeEntryTile();
    };
    overlay.addEventListener("click", (e) => { if (e.target === overlay) closeLb(); });
    overlay.querySelector(".lb-close").addEventListener("click", closeLb);

    const onKey = (e) => {
      if (["Escape","ArrowLeft","ArrowRight","ArrowUp","ArrowDown"].includes(e.key)) e.preventDefault();
      if (e.key === "Escape") { closeLb(); }
      else if (e.key === "ArrowLeft")  { rtl ? goPrev() : goNext(); }
      else if (e.key === "ArrowRight") { rtl ? goNext() : goPrev(); }
      else if (e.key === "ArrowUp")    { goGlobalPrev(); }
      else if (e.key === "ArrowDown")  { goGlobalNext(); }
    };
    document.addEventListener("keydown", onKey);

    document.body.appendChild(overlay);
    setFixedNavPositions();
    updateView(currentIdx);
  });
}

// ----------------------------------------------------------------
// 作者タブ
// ----------------------------------------------------------------
function setupAuthorsTab() {
  const sortSel = document.getElementById("author-sort-select");
  if (sortSel) {
    sortSel.addEventListener("change", () => _renderAuthorList());
  }
}

async function renderAuthorsTab() {
  const list = document.getElementById("author-list");
  if (!list) return;

  // 最新データを取得
  const [authorsRes, destsRes] = await Promise.all([
    browser.runtime.sendMessage({ type: "GET_GLOBAL_AUTHORS" }),
    browser.runtime.sendMessage({ type: "GET_AUTHOR_DESTINATIONS" }),
  ]);
  globalAuthors      = authorsRes.authors          || [];
  authorDestinations = destsRes.authorDestinations || {};

  _renderAuthorList();
}

function _renderAuthorList() {
  const list       = document.getElementById("author-list");
  const countLabel = document.getElementById("author-count-label");
  const sortSel    = document.getElementById("author-sort-select");
  if (!list) return;

  list.innerHTML = "";

  if (countLabel) countLabel.textContent = `${globalAuthors.length} 件`;

  if (globalAuthors.length === 0) {
    list.innerHTML = `<div style="color:#888;font-size:13px;padding:8px">権利者がまだ登録されていません。保存ダイアログで権利者名を入力すると自動的に登録されます。</div>`;
    return;
  }

  const sortVal = sortSel?.value || "registered";
  const sorted  = [...globalAuthors].sort((a, b) => {
    switch (sortVal) {
      case "registered":      return globalAuthors.indexOf(a) - globalAuthors.indexOf(b);
      case "registered-desc": return globalAuthors.indexOf(b) - globalAuthors.indexOf(a);
      case "name":            return a.localeCompare(b, "ja");
      case "name-desc":       return b.localeCompare(a, "ja");
      case "count-desc":      return (authorDestinations[b]?.length || 0) - (authorDestinations[a]?.length || 0);
      case "count-asc":       return (authorDestinations[a]?.length || 0) - (authorDestinations[b]?.length || 0);
      default:                return 0;
    }
  });

  sorted.forEach(author => {
    const row = _buildAuthorRow(author);
    list.appendChild(row);
  });
}

function _buildAuthorRow(author) {
  const dests = authorDestinations[author] || [];
  const hasLink = dests.length > 0;

  const row = document.createElement("div");
  row.className = "author-row";
  row.dataset.author = author;

  const header = document.createElement("div");
  header.className = "author-header";

  const nameEl = document.createElement("span");
  nameEl.className = "author-name";
  nameEl.textContent = author;

  // インラインリネームUI
  const renameInput = document.createElement("input");
  renameInput.type = "text";
  renameInput.value = author;
  renameInput.style.cssText = "display:none;font-size:13px;border:1px solid #a0b0e0;border-radius:4px;" +
    "padding:1px 6px;font-family:inherit;width:160px;";
  const renameConfirm = document.createElement("button");
  renameConfirm.textContent = "✔";
  renameConfirm.title = "変更を確定";
  renameConfirm.style.cssText = "display:none;font-size:12px;padding:2px 6px;border:1px solid #a0d0a0;" +
    "border-radius:4px;background:#e8f8e8;cursor:pointer;";
  const renameCancel = document.createElement("button");
  renameCancel.textContent = "✕";
  renameCancel.title = "キャンセル";
  renameCancel.style.cssText = "display:none;font-size:12px;padding:2px 6px;border:1px solid #d0d0d0;" +
    "border-radius:4px;background:#f5f5f5;cursor:pointer;";
  const editBtn = document.createElement("button");
  editBtn.textContent = "✏";
  editBtn.title = "名前を変更";
  editBtn.style.cssText = "font-size:12px;padding:2px 6px;border:1px solid #d0d8f0;border-radius:4px;" +
    "background:#f0f4ff;cursor:pointer;";

  function startRename() {
    nameEl.style.display = "none";
    editBtn.style.display = "none";
    renameInput.style.display = "";
    renameConfirm.style.display = "";
    renameCancel.style.display = "";
    // GROUP-147 P1(M-2)：再改名時に closure 旧名でなく最新名を初期値にする
    renameInput.value = row.dataset.author || author;
    renameInput.focus();
    renameInput.select();
  }
  function cancelRename() {
    nameEl.style.display = "";
    editBtn.style.display = "";
    renameInput.style.display = "none";
    renameConfirm.style.display = "none";
    renameCancel.style.display = "none";
  }
  editBtn.addEventListener("click", (e) => { e.stopPropagation(); startRename(); });
  renameCancel.addEventListener("click", (e) => { e.stopPropagation(); cancelRename(); });
  renameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") renameConfirm.click();
    else if (e.key === "Escape") cancelRename();
  });
  renameConfirm.addEventListener("click", async (e) => {
    e.stopPropagation();
    // GROUP-147 P1(M-2)：同一行の再改名（A→B→C）で closure 旧名 author を参照すると
    // B が残置・追従不能になるため、常に最新名 curName（row.dataset.author）基準で処理する
    const curName = row.dataset.author || author;
    const newName = renameInput.value.trim();
    if (!newName || newName === curName) { cancelRename(); return; }
    if (globalAuthors.includes(newName)) { alert(`「${newName}」は既に存在します`); return; }
    // GROUP-147 P1：globalAuthors は保存経路の producer が自動追記するため、stale cache の
    // 全置換を避け、書込直前に fresh 読取＋改名適用（v1.46.62 saveData の fresh merge と同型）。
    let freshAuthors;
    try {
      const stored = await browser.storage.local.get("globalAuthors");
      freshAuthors = stored.globalAuthors || [];
    } catch (_) { freshAuthors = [...globalAuthors]; } // 読取失敗時は従来挙動（cache 基準）へ縮退
    const fIdx = freshAuthors.indexOf(curName);
    if (freshAuthors.includes(newName)) {
      // 改名先が fresh 側に既存（並行追加等）：旧名の除去のみで重複追加を避ける
      if (fIdx !== -1) freshAuthors.splice(fIdx, 1);
    } else if (fIdx !== -1) {
      freshAuthors[fIdx] = newName;
    } else {
      freshAuthors.push(newName);
    }
    globalAuthors = freshAuthors; // in-memory 同期
    // authorDestinations のキー変更（producer 不在で display-only 分類＝従来どおり cache 基準）
    if (authorDestinations[curName]) {
      authorDestinations[newName] = authorDestinations[curName];
      delete authorDestinations[curName];
    }
    await Promise.all([
      browser.storage.local.set({ globalAuthors: freshAuthors }),
      browser.runtime.sendMessage({ type: "SET_AUTHOR_DESTINATIONS", data: authorDestinations }),
    ]);
    // GROUP-147 P1(M-1)：saveHistory の authors 内の権利者名も追従。
    // 表示キャッシュ _historyData は履歴タブ未表示だと空のため走査元にせず、
    // fresh 全読み（改名は稀な操作なので許容）で旧名を含む entry を確実に拾う。
    try {
      const all = await _readSaveHistory();
      const changedEntries = [];
      for (const entry of (all || [])) {
        if (entry && Array.isArray(entry.authors) && entry.authors.includes(curName)) {
          entry.authors = entry.authors.map(a => a === curName ? newName : a);
          changedEntries.push(entry);
        }
      }
      if (changedEntries.length > 0) {
        await _patchSaveHistory({ put: changedEntries });
        // 履歴タブ表示済みなら表示キャッシュにも同 id の entry を差し替えて反映
        if (Array.isArray(_historyData) && _historyData.length > 0) {
          const byId = new Map(changedEntries.map(en => [en.id, en]));
          _historyData = _historyData.map(en => (en && byId.has(en.id)) ? byId.get(en.id) : en);
        }
      }
    } catch {}
    nameEl.textContent = newName;
    // author 変数を更新（クロージャの参照を更新するため row.dataset を使用）
    row.dataset.author = newName;
    cancelRename();
    showStatus("権利者名を変更しました");
  });

  const toggleBtn = document.createElement("button");
  toggleBtn.className = "author-dest-toggle";
  toggleBtn.textContent = hasLink ? `📁 保存先 ${dests.length} 件` : "📁 保存先を追加";
  toggleBtn.title = "保存先の関連付けを管理";

  const delBtn = document.createElement("button");
  delBtn.className = "hist-card-btn del delete-guarded";
  delBtn.style.cssText = "font-size:11px;padding:2px 7px;margin-left:auto;width:auto;flex-shrink:0;";
  delBtn.textContent = "削除";

  header.appendChild(nameEl);
  header.appendChild(renameInput);
  header.appendChild(renameConfirm);
  header.appendChild(renameCancel);
  header.appendChild(editBtn);
  header.appendChild(toggleBtn);
  header.appendChild(delBtn);

  const destList = document.createElement("div");
  destList.className = "author-dest-list";
  destList.style.display = "none";

  function renderDestList() {
    const curAuthor = row.dataset.author || author; // リネーム後も最新名を参照
    destList.innerHTML = "";
    const currentDests = authorDestinations[curAuthor] || [];

    if (currentDests.length === 0) {
      const empty = document.createElement("div");
      empty.style.cssText = "color:#aaa;font-size:11px;padding:4px 0";
      empty.textContent = "保存先が未登録です";
      destList.appendChild(empty);
    } else {
      currentDests.forEach((dest, idx) => {
        const item = document.createElement("div");
        item.className = "author-dest-item";
        item.innerHTML = `
          <span class="author-dest-label" title="${escHtml(dest.path)}">${escHtml(dest.label || dest.path)}</span>
          <span class="author-dest-path">${escHtml(dest.path)}</span>
          <button class="author-dest-del delete-guarded" data-idx="${idx}" title="削除">×</button>`;
        destList.appendChild(item);
      });
    }

    // 追加行
    const addRow = document.createElement("div");
    addRow.className = "author-add-dest-row";
    addRow.innerHTML = `
      <select class="author-dest-select">
        <option value="">-- 保存先を選択 --</option>
        ${Object.entries(tagDestinations).flatMap(([, arr]) => arr).map(d =>
          `<option value="${escHtml(d.id)}" data-path="${escHtml(d.path)}" data-label="${escHtml(d.label || d.path)}">${escHtml(d.label || d.path)}</option>`
        ).join("")}
      </select>
      <button class="author-dest-add-btn">追加</button>`;
    destList.appendChild(addRow);

    // イベント
    destList.querySelectorAll(".author-dest-del").forEach(btn => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const n = row.dataset.author || author;
        const i = parseInt(btn.dataset.idx);
        authorDestinations[n] = (authorDestinations[n] || []).filter((_, j) => j !== i);
        await browser.runtime.sendMessage({ type: "SET_AUTHOR_DESTINATIONS", data: authorDestinations });
        renderDestList();
        toggleBtn.textContent = `📁 保存先 ${(authorDestinations[n] || []).length} 件`;
      });
    });

    const addBtn = addRow.querySelector(".author-dest-add-btn");
    const sel    = addRow.querySelector(".author-dest-select");
    addBtn.addEventListener("click", async () => {
      const n = row.dataset.author || author;
      const opt = sel.options[sel.selectedIndex];
      if (!opt?.value) return;
      const newDest = { id: opt.value, path: opt.dataset.path, label: opt.dataset.label };
      if (!authorDestinations[n]) authorDestinations[n] = [];
      if (!authorDestinations[n].some(d => d.id === newDest.id)) {
        // GROUP-147 P1：改名後は closure の旧名 author が authorDestinations に存在せず
        // TypeError になるため、最新名 n（row.dataset.author）へ push する
        authorDestinations[n].push(newDest);
        await browser.runtime.sendMessage({ type: "SET_AUTHOR_DESTINATIONS", data: authorDestinations });
        renderDestList();
        const n2 = row.dataset.author || author;
        toggleBtn.textContent = `📁 保存先 ${(authorDestinations[n2] || []).length} 件`;
      }
    });
  }

  toggleBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const isOpen = destList.style.display !== "none";
    destList.style.display = isOpen ? "none" : "";
    if (!isOpen) renderDestList();
  });

  delBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    const currentName = row.dataset.author || author;
    if (!confirm(`「${currentName}」を権利者一覧から削除しますか？`)) return;
    // GROUP-147 P1：fresh 読取＋filter（stale cache 全置換で、保存が自動追記した
    // 新権利者まで消えるのを防止。v1.46.62 saveData の fresh merge と同型）
    let freshAuthors;
    try {
      const stored = await browser.storage.local.get("globalAuthors");
      freshAuthors = stored.globalAuthors || [];
    } catch (_) { freshAuthors = [...globalAuthors]; } // 読取失敗時は従来挙動へ縮退
    freshAuthors = freshAuthors.filter(a => a !== currentName);
    globalAuthors = freshAuthors; // in-memory 同期
    delete authorDestinations[currentName];
    await Promise.all([
      browser.runtime.sendMessage({ type: "SET_AUTHOR_DESTINATIONS", data: authorDestinations }),
      browser.storage.local.set({ globalAuthors: freshAuthors }),
    ]);
    row.remove();
    showStatus("権利者を削除しました");
  });

  row.appendChild(header);
  row.appendChild(destList);
  return row;
}

// ================================================================
// 外部取り込みタブ
// ================================================================

const EXT_IMPORT_DEFAULT_EXCLUDES = [
  "C:", "D:", "E:", "F:", "G:", "H:",
  "Users", "Desktop", "Downloads", "Pictures", "Documents", "OneDrive",
  "ダウンロード", "ピクチャ", "デスクトップ", "ドキュメント", "画像",
];

/** チップ要素を生成する */
function _extMakeChip(label, onRemove) {
  const chip = document.createElement("span");
  chip.style.cssText =
    "display:inline-flex;align-items:center;gap:3px;background:#e8f0fe;" +
    "border:1px solid #b0c8f0;border-radius:10px;padding:1px 7px;" +
    "font-size:11px;color:#1a4db0;";
  chip.textContent = label;
  const del = document.createElement("button");
  del.textContent = "✕";
  del.title = "削除";
  del.style.cssText =
    "background:none;border:none;cursor:pointer;color:#aaa;font-size:10px;" +
    "padding:0 0 0 3px;line-height:1;";
  del.addEventListener("click", () => { chip.remove(); onRemove(); });
  chip.appendChild(del);
  return chip;
}

/** 除外ワードチップを再描画 */
function _extRenderExcludeChips(excludes, container, onUpdate) {
  container.innerHTML = "";
  // インデックスのスナップショットを使ってクロージャを正しく生成
  [...excludes].forEach((w, i) => {
    const chip = _extMakeChip(w, () => {
      excludes.splice(excludes.indexOf(w), 1);
      _extRenderExcludeChips(excludes, container, onUpdate);
      onUpdate();
    });
    container.appendChild(chip);
  });
}

/** 汎用チップ配列を再描画 */
function _extRenderChips(arr, container, onUpdate) {
  container.innerHTML = "";
  [...arr].forEach(item => {
    const chip = _extMakeChip(item, () => {
      const idx = arr.indexOf(item);
      if (idx !== -1) arr.splice(idx, 1);
      _extRenderChips(arr, container, onUpdate);
      onUpdate();
    });
    container.appendChild(chip);
  });
}

// GROUP-158-fix：外部取込タブの初期化は初回クリックまで遅延する
// （設定画面を開くたび無条件で走っていたのを撤去、タブクラッシュ対策）
let _extImportTabInitialized = false;

async function _ensureExternalImportTabInitialized() {
  if (_extImportTabInitialized) return;
  _extImportTabInitialized = true; // 連続クリックでの二重発火を先にブロックしてから実行
  try {
    await setupExternalImportTab();
  } catch (e) {
    _extImportTabInitialized = false; // 失敗時は次回クリックで再試行できるようにする
    throw e;
  }
}

/**
 * GROUP-158-fix：外部取込タブの「最古保存日ヒント」用の軽量集計。
 * _readSaveHistory() の全件 getAll＋sort（256 MiB IPC 上限のリスク経路）を避け、
 * savedAt 索引の昇順 cursor で source !== "external_import" な最初の1件だけを取得する。
 */
async function _findOldestNonExternalImportEntry() {
  const status = await browser.storage.local.get("saveHistoryMigrationStatus");
  if (status.saveHistoryMigrationStatus === "migrated") {
    try {
      const db = await _phaseC1OpenDB();
      const found = await new Promise((resolve, reject) => {
        const tx    = db.transaction(_PHASE_C1_HISTORY_STORE, "readonly");
        const store = tx.objectStore(_PHASE_C1_HISTORY_STORE);
        const idx   = store.index("savedAt");
        const req   = idx.openCursor(null, "next"); // savedAt 昇順
        req.onsuccess = (e) => {
          const cursor = e.target.result;
          if (!cursor) { resolve(null); return; }
          const v = cursor.value;
          // GROUP-158-fix：savedAt が壊れたレコード（importData/zipインポートの無検証経路から
          // 混入しうる。GROUP-160 で根本対応予定）を検知してスキップする。
          // IDB のキー型優先順位（Number<Date<String<Array、W3C仕様/Firefox実装で確認済み）により
          // 数値型等が誤って「最古」に選出される事故を防ぐ。
          const validSavedAt = typeof v?.savedAt === "string" && !isNaN(new Date(v.savedAt).getTime());
          if (validSavedAt && v?.source !== "external_import") { resolve(v); return; }
          cursor.continue();
        };
        req.onerror = (e) => reject(e.target.error);
      });
      if (found !== null) return found;
      // cursor 走査が完了したが有効な候補が1件もなかった場合もフォールバックへ
    } catch (err) {
      console.warn("[GROUP-158-fix] 最古保存日カーソル取得失敗、全件読込へフォールバック", err);
    }
  }
  // legacy（未移送）、または migrated でカーソル失敗時／有効候補なしのフォールバック
  try {
    const hist = await _readSaveHistory();
    const normalEntries = (hist || []).filter(e => e.source !== "external_import" && typeof e?.savedAt === "string" && !isNaN(new Date(e.savedAt).getTime()));
    if (!normalEntries.length) return null;
    return normalEntries.reduce((a, b) => new Date(a.savedAt) < new Date(b.savedAt) ? a : b);
  } catch (err) {
    console.warn("[GROUP-158-fix] _readSaveHistory フォールバックも失敗、最古保存日ヒントは表示しない", err);
    return null;
  }
}

/** 外部取り込みタブの初期化 */
async function setupExternalImportTab() {
  const stored = await browser.storage.local.get(["extImportExcludes", "extImportCutoffDate", "extImportFromDate", "extImportFromFilename"]);
  let savedExcludes = stored.extImportExcludes || [...EXT_IMPORT_DEFAULT_EXCLUDES];

  // BorgesTag 最古保存日ヒント（GROUP-158-fix：全件読込せず索引 cursor で1件だけ取得）
  const hintEl = document.getElementById("ext-cutoff-hint");
  if (hintEl) {
    try {
      const oldest = await _findOldestNonExternalImportEntry();
      if (oldest) hintEl.textContent = `（BorgesTag 最古保存日: ${oldest.savedAt.slice(0, 10)}）`;
    } catch (_) { /* ヒント表示失敗は非致命 */ }
  }

  // 基準日時を復元
  if (stored.extImportCutoffDate) {
    const cdEl = document.getElementById("ext-cutoff-date");
    if (cdEl) cdEl.value = stored.extImportCutoffDate;
  }
  // GROUP-107：開始日時（下限）を復元
  if (stored.extImportFromDate) {
    const fdEl = document.getElementById("ext-from-date");
    if (fdEl) fdEl.value = stored.extImportFromDate;
  }
  // GROUP-114：ファイル名から情報を取得モードの復元 + onchange 永続化
  _extFromFilename = !!stored.extImportFromFilename;
  const fnModeEl = document.getElementById("ext-from-filename");
  if (fnModeEl) {
    fnModeEl.checked = _extFromFilename;
    fnModeEl.addEventListener("change", async () => {
      _extFromFilename = !!fnModeEl.checked;
      await browser.storage.local.set({ extImportFromFilename: _extFromFilename });
      _extApplyFromFilenameUI();  // GROUP-114 Q-114-1：タグ設定 UI の非活性化/折りたたみを即反映
    });
  }
  _extApplyFromFilenameUI();  // GROUP-114 Q-114-1：初期表示に反映

  // 保存済み除外ワードチップ
  const excludeChipsEl = document.getElementById("ext-exclude-chips");
  const saveExcludes   = async () => {
    await browser.storage.local.set({ extImportExcludes: savedExcludes });
  };
  _extRenderExcludeChips(savedExcludes, excludeChipsEl, saveExcludes);

  const excludeInput = document.getElementById("ext-exclude-input");
  const addExclude   = async () => {
    const w = excludeInput.value.trim();
    if (!w || savedExcludes.some(e => e.normalize("NFKC").toLowerCase() === w.normalize("NFKC").toLowerCase())) {
      excludeInput.value = "";
      return;
    }
    savedExcludes.push(w);
    excludeInput.value = "";
    _extRenderExcludeChips(savedExcludes, excludeChipsEl, saveExcludes);
    await saveExcludes();
  };
  document.getElementById("ext-exclude-add").addEventListener("click", addExclude);
  excludeInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addExclude(); } });

  document.getElementById("ext-exclude-reset").addEventListener("click", async () => {
    savedExcludes.length = 0;
    EXT_IMPORT_DEFAULT_EXCLUDES.forEach(w => savedExcludes.push(w));
    _extRenderExcludeChips(savedExcludes, excludeChipsEl, saveExcludes);
    await saveExcludes();
  });

  // 実行時のみ除外ワード
  const tempChipsEl = document.getElementById("ext-temp-exclude-chips");
  const tempInput   = document.getElementById("ext-temp-exclude-input");
  const renderTempChips = () => {
    _extRenderExcludeChips(_extTempExcludes, tempChipsEl, renderTempChips);
  };
  const addTemp = () => {
    const w = tempInput.value.trim();
    if (!w) return;
    _extTempExcludes.push(w);
    tempInput.value = "";
    renderTempChips();
  };
  document.getElementById("ext-temp-exclude-add").addEventListener("click", addTemp);
  tempInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addTemp(); } });
  document.getElementById("ext-temp-exclude-clear").addEventListener("click", () => {
    _extTempExcludes.length = 0;
    renderTempChips();
  });

  // スキャン実行
  document.getElementById("btn-ext-scan").addEventListener("click", () => scanExternal(savedExcludes));

  // インポート実行
  document.getElementById("btn-ext-import").addEventListener("click", executeExternalImport);

  // サムネイル生成チェック → 警告表示切り替え
  document.getElementById("ext-gen-thumb").addEventListener("change", (e) => {
    const warn = document.getElementById("ext-thumb-warning");
    if (warn) warn.style.display = e.target.checked ? "" : "none";
  });

  // 権利者入力 + サジェスト
  const authorInput = document.getElementById("ext-author-input");
  const authorSugg  = document.getElementById("ext-author-suggestions");
  const authorChips = document.getElementById("ext-author-chips");

  const renderAuthorChips = () => {
    _extRenderChips(_extManualAuthors, authorChips, renderAuthorChips);
  };
  const addAuthor = (val) => {
    const v = val !== undefined ? val : authorInput.value.trim();
    if (!v || _extManualAuthors.includes(v)) { authorInput.value = ""; if (authorSugg) authorSugg.style.display = "none"; return; }
    _extManualAuthors.push(v);
    authorInput.value = "";
    if (authorSugg) authorSugg.style.display = "none";
    renderAuthorChips();
  };
  document.getElementById("ext-author-add").addEventListener("click", () => addAuthor());
  // v1.46.27 GROUP-100：上下キー active 移動
  const _extAuthorNav = authorSugg ? _setupSuggestKbdNav({
    input: authorInput,
    getItems: () => authorSugg.querySelectorAll(".ext-sug-item"),
    isVisible: () => authorSugg.style.display !== "none" && authorSugg.children.length > 0,
  }) : null;
  authorInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      // v1.46.27 GROUP-100：active があれば優先
      if (_extAuthorNav) {
        const active = _extAuthorNav.pickActive();
        if (active && authorSugg.style.display !== "none") {
          e.preventDefault();
          addAuthor(active.dataset.val);
          _extAuthorNav.reset();
          return;
        }
      }
      e.preventDefault();
      addAuthor();
    }
  });
  authorInput.addEventListener("input", () => {
    if (!authorSugg) return;
    const q = authorInput.value.trim().toLowerCase();
    if (!q) { authorSugg.style.display = "none"; return; }
    const matches = globalAuthors.filter(a => a.toLowerCase().includes(q));
    if (!matches.length) { authorSugg.style.display = "none"; return; }
    authorSugg.innerHTML = "";
    matches.slice(0, 8).forEach(a => {
      const item = document.createElement("div");
      item.className = "ext-sug-item";  // v1.46.27 GROUP-100：nav 用 class
      item.dataset.val = a;
      item.textContent = a;
      item.style.cssText = "padding:5px 10px;cursor:pointer;";
      item.addEventListener("mousedown", (e) => { e.preventDefault(); addAuthor(a); });
      item.addEventListener("mouseover", () => { item.style.background = "#f0f5ff"; });
      item.addEventListener("mouseout",  () => { item.style.background = ""; });
      authorSugg.appendChild(item);
    });
    authorSugg.style.display = "";
  });
  authorInput.addEventListener("blur", () => {
    setTimeout(() => { if (authorSugg) { authorSugg.style.display = "none"; if (_extAuthorNav) _extAuthorNav.reset(); } }, 150);
  });

  // 手動メインタグ（v1.46.27 GROUP-100：サジェスト追加）
  const manualTagInput = document.getElementById("ext-manual-tag-input");
  const manualTagChips = document.getElementById("ext-manual-tag-chips");
  const manualTagSugg  = document.getElementById("ext-manual-tag-sugg");
  const renderManualTagChips = () => {
    _extRenderChips(_extManualTags, manualTagChips, renderManualTagChips);
  };
  const addManualTag = (val) => {
    const v = val !== undefined ? val : manualTagInput.value.trim();
    if (!v || _extManualTags.includes(v)) { manualTagInput.value = ""; if (manualTagSugg) manualTagSugg.style.display = "none"; return; }
    _extManualTags.push(v);
    manualTagInput.value = "";
    if (manualTagSugg) manualTagSugg.style.display = "none";
    renderManualTagChips();
  };
  document.getElementById("ext-manual-tag-add").addEventListener("click", () => addManualTag());
  const _manualTagNav = manualTagSugg ? _setupSuggestKbdNav({
    input: manualTagInput,
    getItems: () => manualTagSugg.querySelectorAll(".ext-sug-item"),
    isVisible: () => manualTagSugg.style.display !== "none" && manualTagSugg.children.length > 0,
  }) : null;
  manualTagInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      if (_manualTagNav) {
        const active = _manualTagNav.pickActive();
        if (active && manualTagSugg.style.display !== "none") {
          e.preventDefault();
          addManualTag(active.dataset.val);
          _manualTagNav.reset();
          return;
        }
      }
      e.preventDefault();
      addManualTag();
    }
  });
  manualTagInput.addEventListener("input", () => {
    if (!manualTagSugg) return;
    const q = manualTagInput.value.trim().toLowerCase();
    if (!q) { manualTagSugg.style.display = "none"; return; }
    const matches = globalTags.filter(t => t.toLowerCase().includes(q) && !_extManualTags.includes(t)).slice(0, 8);
    if (!matches.length) { manualTagSugg.style.display = "none"; return; }
    manualTagSugg.innerHTML = "";
    matches.forEach(t => {
      const item = document.createElement("div");
      item.className = "ext-sug-item";
      item.dataset.val = t;
      item.textContent = t;
      item.style.cssText = "padding:5px 10px;cursor:pointer;";
      item.addEventListener("mousedown", (ev) => { ev.preventDefault(); addManualTag(t); });
      item.addEventListener("mouseover", () => { item.style.background = "#f0f5ff"; });
      item.addEventListener("mouseout",  () => { item.style.background = ""; });
      manualTagSugg.appendChild(item);
    });
    manualTagSugg.style.display = "";
  });
  manualTagInput.addEventListener("blur", () => {
    setTimeout(() => { if (manualTagSugg) { manualTagSugg.style.display = "none"; if (_manualTagNav) _manualTagNav.reset(); } }, 150);
  });

  // 手動サブタグ（v1.46.27 GROUP-100：サジェスト追加）
  const manualSubTagInput = document.getElementById("ext-manual-subtag-input");
  const manualSubTagChips = document.getElementById("ext-manual-subtag-chips");
  const manualSubTagSugg  = document.getElementById("ext-manual-subtag-sugg");
  const renderManualSubTagChips = () => {
    _extRenderChips(_extManualSubTags, manualSubTagChips, renderManualSubTagChips);
  };
  const addManualSubTag = (val) => {
    const v = val !== undefined ? val : manualSubTagInput.value.trim();
    if (!v || _extManualSubTags.includes(v)) { manualSubTagInput.value = ""; if (manualSubTagSugg) manualSubTagSugg.style.display = "none"; return; }
    _extManualSubTags.push(v);
    manualSubTagInput.value = "";
    if (manualSubTagSugg) manualSubTagSugg.style.display = "none";
    renderManualSubTagChips();
  };
  document.getElementById("ext-manual-subtag-add").addEventListener("click", () => addManualSubTag());
  const _manualSubTagNav = manualSubTagSugg ? _setupSuggestKbdNav({
    input: manualSubTagInput,
    getItems: () => manualSubTagSugg.querySelectorAll(".ext-sug-item"),
    isVisible: () => manualSubTagSugg.style.display !== "none" && manualSubTagSugg.children.length > 0,
  }) : null;
  manualSubTagInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      if (_manualSubTagNav) {
        const active = _manualSubTagNav.pickActive();
        if (active && manualSubTagSugg.style.display !== "none") {
          e.preventDefault();
          addManualSubTag(active.dataset.val);
          _manualSubTagNav.reset();
          return;
        }
      }
      e.preventDefault();
      addManualSubTag();
    }
  });
  manualSubTagInput.addEventListener("input", () => {
    if (!manualSubTagSugg) return;
    const q = manualSubTagInput.value.trim().toLowerCase();
    if (!q) { manualSubTagSugg.style.display = "none"; return; }
    const matches = globalTags.filter(t => t.toLowerCase().includes(q) && !_extManualSubTags.includes(t)).slice(0, 8);
    if (!matches.length) { manualSubTagSugg.style.display = "none"; return; }
    manualSubTagSugg.innerHTML = "";
    matches.forEach(t => {
      const item = document.createElement("div");
      item.className = "ext-sug-item";
      item.dataset.val = t;
      item.textContent = t;
      item.style.cssText = "padding:5px 10px;cursor:pointer;";
      item.addEventListener("mousedown", (ev) => { ev.preventDefault(); addManualSubTag(t); });
      item.addEventListener("mouseover", () => { item.style.background = "#f0f5ff"; });
      item.addEventListener("mouseout",  () => { item.style.background = ""; });
      manualSubTagSugg.appendChild(item);
    });
    manualSubTagSugg.style.display = "";
  });
  manualSubTagInput.addEventListener("blur", () => {
    setTimeout(() => { if (manualSubTagSugg) { manualSubTagSugg.style.display = "none"; if (_manualSubTagNav) _manualSubTagNav.reset(); } }, 150);
  });

  // 離脱警告
  window.addEventListener("beforeunload", (e) => {
    if (_extImporting) {
      e.preventDefault();
      e.returnValue = "";
    }
  });

  // v1.20.0: 1枚ずつ形式の初期化（形式切替ラジオ・c1/c2・セッション一覧・b1 画面）
  try {
    await _setupExtPerItemMode();
  } catch (e) {
    console.error("[ext per-item] setup failed:", e);
  }
}

/** スキャン実行 */
// GROUP-109：取込の日付フィルタ（ext-cutoff-date=上限 / ext-from-date=下限）を DOM から読み、
// storage 永続化して ISO 文字列を返す。一括・1枚ずつ・スキャンの全取込経路で共通利用する。
async function _extReadDateFilter() {
  const cutoffVal = document.getElementById("ext-cutoff-date")?.value || "";
  const fromVal   = document.getElementById("ext-from-date")?.value || "";
  // GROUP-112（2026-05-29）：datetime-local の生値（naive local、例 "2026-05-19T21:33"）を
  // そのまま渡す。旧実装は new Date(v).toISOString() で UTC「Z」付きにしていたが、Native の
  // datetime.fromisoformat が timezone-aware として解釈し、naive な mtime との比較で TypeError
  // → process_file の except で握りつぶされ全ファイルが対象に混入（日付フィルタ無効化）していた。
  const cutoffIso = cutoffVal || "";
  const fromIso   = fromVal || "";
  const toStore = {};
  if (cutoffVal) toStore.extImportCutoffDate = cutoffVal;
  if (fromVal)   toStore.extImportFromDate = fromVal;
  if (Object.keys(toStore).length) {
    try { await browser.storage.local.set(toStore); } catch (_) {}
  }
  return { cutoffVal, fromVal, cutoffIso, fromIso };
}

// GROUP-114（2026-05-29）：保存ファイル名に埋め込まれたタグ・権利者を逆解析する。
// 保存時 buildFilenameWithMeta は `{stem}-{tags}-{subtags}-{authors}{ext}` 形式で連結するため、
// stem を "-" 分割し各パートを globalTags / globalAuthors と照合してタグ・権利者を復元する。
// 保存履歴は tags をメイン+サブ統合で持つためメイン/サブ区別は不要。"-" を含むタグは
// 分割で取りこぼす（heuristic）。外部取込で folder 設定タグに加えて適用する。
function _extParseMetaFromFilename(fileName) {
  const tags = [], authors = [];
  if (!fileName || typeof fileName !== "string") return { tags, authors };
  const dot  = fileName.lastIndexOf(".");
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const parts = stem.split("-").map(p => p.trim()).filter(Boolean);
  if (parts.length < 2) return { tags, authors };  // 区切りなし＝タグ埋め込みなし
  const norm    = s => s.normalize("NFKC").toLowerCase();
  const tagMap  = new Map((globalTags    || []).map(t => [norm(t), t]));
  const authMap = new Map((globalAuthors || []).map(a => [norm(a), a]));
  for (const p of parts) {
    const np = norm(p);
    if (authMap.has(np))     authors.push(authMap.get(np));
    else if (tagMap.has(np)) tags.push(tagMap.get(np));
  }
  return { tags: [...new Set(tags)], authors: [...new Set(authors)] };
}

// GROUP-114（Q-114-1, 2026-05-29）：「ファイル名からタグ・権利者を取得する」ON 時、
// 取込時に無視されるタグ設定 UI を非活性化（グレーアウト）＋折りたたみ、注記を表示する。
// 対象：一括＝フォルダ別タグ設定セクション（ext-tag-section）、1枚ずつ＝タグ編集エリア（ext-b1-tag-edit-area）。
function _extApplyFromFilenameUI() {
  const on = _extFromFilename;

  // 一括：ON 時に無視されるセクション（フォルダ別タグ設定・除外ワード設定）を
  // 非活性化（グレーアウト）＋折りたたみ＋注記。除外ワードはフォルダトークン抽出にのみ
  // 使われ、フォルダタグを無視する本モードでは機能的にも無効になるため対象に含める。
  const _foldSections = [
    {
      secId:    "ext-tag-section",
      noticeId: "ext-tag-section-fromfilename-notice",
      msg:      "「ファイル名からタグ・権利者を取得する」が ON のため、フォルダ別タグ設定・手動タグは無視され、折りたたまれています（取込時はファイル名由来のタグ・権利者のみ付与）。",
    },
    {
      secId:    "ext-exclude-section",
      noticeId: "ext-exclude-section-fromfilename-notice",
      msg:      "「ファイル名からタグ・権利者を取得する」が ON のため、除外ワード設定（フォルダ名からタグを抽出する際の除外語）は無視され、折りたたまれています。",
    },
  ];
  for (const { secId, noticeId, msg } of _foldSections) {
    const sec = document.getElementById(secId);
    if (!sec) continue;
    const body = sec.querySelector(".backup-section");
    if (body) body.style.display = on ? "none" : "";
    sec.querySelectorAll("input, button").forEach(el => { el.disabled = on; });
    let notice = document.getElementById(noticeId);
    if (on) {
      if (!notice) {
        notice = document.createElement("div");
        notice.id = noticeId;
        notice.style.cssText = "font-size:12px;color:#888;background:#fafcff;border:1px solid #e0e8f0;border-radius:5px;padding:6px 8px;margin:4px 0;";
        const title = sec.querySelector(".section-title");
        if (title) title.insertAdjacentElement("afterend", notice);
        else sec.prepend(notice);
      }
      notice.textContent = msg;
      notice.style.display = "";
    } else if (notice) {
      notice.style.display = "none";
    }
  }

  // 1枚ずつ：タグ編集エリア
  const b1Area = document.getElementById("ext-b1-tag-edit-area");
  if (b1Area) {
    b1Area.style.display = on ? "none" : "";
    b1Area.querySelectorAll("input, button").forEach(el => { el.disabled = on; });
  }
  const b1Notice = document.getElementById("ext-b1-fromfilename-notice");
  if (b1Notice) {
    if (on) {
      b1Notice.textContent = "「ファイル名からタグ・権利者を取得する」が ON のため、入力したタグ・権利者は無視され、ファイル名由来のタグ・権利者のみが保存履歴へ付与されます。";
      b1Notice.style.display = "";
    } else {
      b1Notice.style.display = "none";
    }
  }
}

async function scanExternal(savedExcludes) {
  const path     = document.getElementById("ext-scan-path").value.trim();
  const resultEl = document.getElementById("ext-scan-result");
  resultEl.innerHTML = "";
  resultEl.className = "import-result";
  resultEl.style.display = "block";

  if (!path) {
    resultEl.innerHTML = "❌ パスを入力してください";
    resultEl.className = "import-result error";
    return;
  }

  const log = (msg) => { resultEl.innerHTML += escHtml(msg) + "\n"; };
  log("⏳ スキャン中...");

  const allExcludes  = [...savedExcludes, ..._extTempExcludes];
  const excludesNorm = allExcludes.map(s => s.normalize("NFKC").toLowerCase());
  // GROUP-107/109：取込の日付フィルタ（上部リスト共通入力）を読み storage 永続化
  const { cutoffIso, fromIso } = await _extReadDateFilter();

  let res;
  try {
    res = await browser.runtime.sendMessage({
      type:       "SCAN_EXTERNAL_IMAGES",
      path,
      cutoffDate: cutoffIso,
      fromDate:   fromIso,
      excludes:   excludesNorm,
    });
  } catch (e) {
    resultEl.innerHTML = "";
    log(`❌ ${e.message}`);
    resultEl.className = "import-result error";
    return;
  }

  if (!res?.ok) {
    resultEl.innerHTML = "";
    log(`❌ ${res?.error || "不明なエラー"}`);
    resultEl.className = "import-result error";
    return;
  }

  // 重複チェック（savePaths 配列・savePath 単数の両形式に対応）
  // v1.45.5 Phase C-2: migration aware
  const saveHistory = await _readSaveHistory();
  const existingKeys = new Set(
    (saveHistory || []).map(e => {
      const p = Array.isArray(e.savePaths) ? (e.savePaths[0] || "") : (e.savePath || "");
      return `${p}\0${e.filename || e.fileName || ""}`;
    })
  );
  // v1.22.0: 各エントリに sourceRoot / completionRoot を付与（複数ルート対応の基礎）
  const deduped = res.entries
    .filter(e => !existingKeys.has(`${e.savePath}\0${e.fileName}`))
    .map(e => ({ ...e, sourceRoot: path, completionRoot: path }));
  const skipped = res.entries.length - deduped.length;

  _extScanResult = {
    ...res,
    entries: deduped,
    roots: [{
      rootPath:     path,
      scanPath:     path,
      displayRoot:  path,
      allFolders:   res.allFolders || [],
      folderTokens: res.folderTokens || {},
    }],
  };

  resultEl.innerHTML = "";
  log(`✅ スキャン完了: ${res.scanned} 件スキャン`);
  log(`📋 対象: ${deduped.length} 件（重複スキップ: ${skipped} 件）`);
  if (!res.allFolders?.length) log("ℹ️ 対象フォルダが見つかりませんでした");
  resultEl.className = "import-result success";

  const scanPath = document.getElementById("ext-scan-path").value.trim();
  await renderFolderTable(res.allFolders || [], res.folderTokens || {}, scanPath);
  document.getElementById("ext-tag-section").style.display    = "";
  document.getElementById("ext-import-section").style.display = "";
  const countEl = document.getElementById("ext-entry-count");
  if (countEl) countEl.textContent = deduped.length;
  const warnEl  = document.getElementById("ext-thumb-warning");
  if (warnEl) warnEl.style.display = document.getElementById("ext-gen-thumb").checked ? "" : "none";
  _extApplyFromFilenameUI();  // GROUP-114 Q-114-1：スキャン後に表示されるタグ設定 UI へ反映
}

/** v1.22.0: ルートパス+相対フォルダから _extFolderTagMap のキーを生成 */
function _extTagKey(rootPath, relFolder) {
  return `${rootPath || ""}\0${relFolder || ""}`;
}

/** フォルダ別タグ設定テーブル描画
 *  - v1.22.0 より複数ルート対応（rootsInfo 優先）。_extFolderTagMap はルート修飾キーで統一。
 *  - 後方互換: rootsInfo を省略した場合は folders/folderTokens/scanPath から単一ルートとして扱う。
 *
 *  folders:       Python の allFolders（"." = ルート直下、"sub" や "sub\\child" = サブフォルダ）
 *  folderTokens:  Python の folderTokens（{ relFolder: [token, ...] }）
 *  scanPath:      スキャン対象パス（ルートフォルダ名の表示に使用）
 *  rootsInfo:     [{rootPath, scanPath, displayRoot, allFolders, folderTokens}, ...]
 */
async function renderFolderTable(folders, folderTokens, scanPath, rootsInfo = null) {
  const tbody = document.getElementById("ext-folder-tbody");
  tbody.innerHTML = "";
  _extFolderTagMap = {};

  if (!rootsInfo) {
    rootsInfo = [{
      rootPath:     scanPath,
      scanPath:     scanPath,
      displayRoot:  scanPath,
      allFolders:   folders || [],
      folderTokens: folderTokens || {},
    }];
  }

  const totalFolders = rootsInfo.reduce((n, r) => n + (r.allFolders?.length || 0), 0);
  if (totalFolders === 0) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td colspan="2" style="padding:8px;color:#aaa;font-size:12px;border:1px solid #e0e0e0;">
      フォルダが見つかりませんでした</td>`;
    tbody.appendChild(tr);
    return;
  }

  // チップの背景色・ボーダー色をタイプ別に定義
  const chipStyle = {
    main: "background:#e8f5e9;border:1px solid #a5d6a7;",
    sub:  "background:#e3f2fd;border:1px solid #90caf9;",
    auth: "background:#fff3e0;border:1px solid #ffcc80;",
  };

  const multiRoot = rootsInfo.length > 1;

  for (const ri of rootsInfo) {
    const rootPath    = ri.rootPath;
    const rootDisplay = ri.displayRoot || ri.scanPath || ri.rootPath || "";
    // スキャンルートの最後のフォルダ名を取得（"."セル表示用）
    const rootName = (rootDisplay || "").replace(/[/\\]+$/, "").split(/[/\\]/).filter(Boolean).pop() || rootDisplay;

  for (const folder of (ri.allFolders || [])) {
    const tagKey = _extTagKey(rootPath, folder);
    // 初期メインタグ: Python から受け取った絶対パストークン（除外ワード適用済み）
    const initialMainTags = (ri.folderTokens || {})[folder] || [];
    _extFolderTagMap[tagKey] = { mainTags: [...initialMainTags], subTags: [], authTags: [] };

    // フォルダ表示: 複数ルートなら X-3（薄字ルート + 太字相対パス）
    let displayName;
    if (multiRoot) {
      const rootLine = `<div style="font-size:10px;color:#888;font-weight:400;word-break:break-all;line-height:1.3;">${escHtml(rootDisplay)}</div>`;
      const relLine  = folder === "."
        ? `<div style="font-size:11px;font-weight:600;color:#2c3e50;line-height:1.3;">${escHtml(rootName)} <span style="font-size:10px;color:#888;font-weight:400;">（ルート直下）</span></div>`
        : `<div style="font-size:11px;font-weight:600;color:#2c3e50;word-break:break-all;line-height:1.3;">${escHtml(folder)}</div>`;
      displayName = rootLine + relLine;
    } else {
      displayName = folder === "."
        ? `${escHtml(rootName)} <span style="font-size:10px;color:#888;">（ルート）</span>`
        : escHtml(folder);
    }

    const tr = document.createElement("tr");
    // v1.46.27 GROUP-100：各行 input の position を relative にして suggest container を absolute 配置
    const _sugStyle = "display:none;position:absolute;top:100%;right:0;z-index:100;background:#fff;border:1px solid #d0d0d0;border-radius:3px;width:200px;max-height:200px;overflow-y:auto;box-shadow:0 2px 8px rgba(0,0,0,.1);font-size:11px;";
    tr.innerHTML = `
      <td style="padding:4px 8px;border:1px solid #e0e0e0;${multiRoot ? "" : "white-space:nowrap;"}font-size:11px;
        ${multiRoot ? "" : "font-weight:600;"}color:#2c3e50;vertical-align:top;">${displayName}</td>
      <td style="padding:4px 8px;border:1px solid #e0e0e0;">
        <div class="ext-frow" style="display:flex;align-items:flex-start;gap:6px;padding:3px 0;position:relative;">
          <span style="font-size:10px;color:#888;white-space:nowrap;padding-top:4px;min-width:44px;">メイン:</span>
          <div class="ext-ftag-main-chips" style="display:flex;flex-wrap:wrap;gap:3px;flex:1;min-height:22px;"></div>
          <input type="text" class="ext-ftag-main-input" placeholder="Enter で追加" autocomplete="off"
            style="font-size:11px;padding:2px 5px;border:1px solid #d0d0d0;border-radius:3px;width:110px;font-family:inherit;" />
          <div class="ext-ftag-main-sugg" style="${_sugStyle}"></div>
        </div>
        <div class="ext-frow" style="display:flex;align-items:flex-start;gap:6px;padding:3px 0;border-top:1px dashed #f0f0f0;position:relative;">
          <span style="font-size:10px;color:#888;white-space:nowrap;padding-top:4px;min-width:44px;">サブ:</span>
          <div class="ext-ftag-sub-chips" style="display:flex;flex-wrap:wrap;gap:3px;flex:1;min-height:22px;"></div>
          <input type="text" class="ext-ftag-sub-input" placeholder="Enter で追加" autocomplete="off"
            style="font-size:11px;padding:2px 5px;border:1px solid #d0d0d0;border-radius:3px;width:110px;font-family:inherit;" />
          <div class="ext-ftag-sub-sugg" style="${_sugStyle}"></div>
        </div>
        <div class="ext-frow" style="display:flex;align-items:flex-start;gap:6px;padding:3px 0;border-top:1px dashed #f0f0f0;position:relative;">
          <span style="font-size:10px;color:#888;white-space:nowrap;padding-top:4px;min-width:44px;">権利者:</span>
          <div class="ext-ftag-auth-chips" style="display:flex;flex-wrap:wrap;gap:3px;flex:1;min-height:22px;"></div>
          <input type="text" class="ext-ftag-auth-input" placeholder="Enter で追加" autocomplete="off"
            style="font-size:11px;padding:2px 5px;border:1px solid #d0d0d0;border-radius:3px;width:110px;font-family:inherit;" />
          <div class="ext-ftag-auth-sugg" style="${_sugStyle}"></div>
        </div>
      </td>
    `;
    tbody.appendChild(tr);

    const chipsEls = {
      main: tr.querySelector(".ext-ftag-main-chips"),
      sub:  tr.querySelector(".ext-ftag-sub-chips"),
      auth: tr.querySelector(".ext-ftag-auth-chips"),
    };
    const inputs = {
      main: tr.querySelector(".ext-ftag-main-input"),
      sub:  tr.querySelector(".ext-ftag-sub-input"),
      auth: tr.querySelector(".ext-ftag-auth-input"),
    };

    const renderChips = (type) => {
      const arr = _extFolderTagMap[tagKey][type + "Tags"];
      const el  = chipsEls[type];
      el.innerHTML = "";
      arr.forEach((tag, i) => {
        const chip = document.createElement("span");
        chip.draggable = true;
        chip.style.cssText = `${chipStyle[type]}border-radius:10px;padding:1px 8px;font-size:11px;display:inline-flex;align-items:center;gap:3px;cursor:grab;`;
        chip.innerHTML = `${escHtml(tag)}<span data-idx="${i}" style="cursor:pointer;color:#999;font-size:10px;line-height:1;padding-left:2px;">✕</span>`;
        chip.querySelector("span").addEventListener("click", (ev) => {
          _extFolderTagMap[tagKey][type + "Tags"].splice(Number(ev.target.dataset.idx), 1);
          renderChips(type);
        });
        // ドラッグ開始: 移動元情報を記録・同行チップの pointer-events を無効化
        chip.addEventListener("dragstart", (e) => {
          _extDragData = { folder: tagKey, type, idx: i, tag };
          e.dataTransfer.effectAllowed = "move";
          chip.style.opacity = "0.4";
          // ドラッグ中は全チップの pointer-events を無効化（ドロップゾーンの邪魔をしないよう）
          tr.querySelectorAll("span[draggable='true']").forEach(c => {
            c.style.pointerEvents = "none";
          });
        });
        chip.addEventListener("dragend", () => {
          chip.style.opacity = "";
          _extDragData = null;
          // pointer-events を元に戻す
          tr.querySelectorAll("span[draggable='true']").forEach(c => {
            c.style.pointerEvents = "";
          });
        });
        el.appendChild(chip);
      });
    };

    // ドロップゾーン設定（同フォルダ内の別種別チップコンテナへの移動）
    ["main", "sub", "auth"].forEach(targetType => {
      const dropEl = chipsEls[targetType];
      dropEl.addEventListener("dragover", (e) => {
        if (!_extDragData || _extDragData.folder !== tagKey) return;
        if (_extDragData.type === targetType) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        dropEl.style.outline = "2px dashed #4a90e2";
        dropEl.style.borderRadius = "3px";
      });
      dropEl.addEventListener("dragleave", () => {
        dropEl.style.outline = "";
      });
      dropEl.addEventListener("drop", (e) => {
        e.preventDefault();
        dropEl.style.outline = "";
        if (!_extDragData || _extDragData.folder !== tagKey) return;
        const { type: srcType, idx: srcIdx, tag } = _extDragData;
        if (srcType === targetType) return;
        // ソースから削除、ターゲットに追加（重複なし）
        _extFolderTagMap[tagKey][srcType + "Tags"].splice(srcIdx, 1);
        const targetArr = _extFolderTagMap[tagKey][targetType + "Tags"];
        if (!targetArr.includes(tag)) targetArr.push(tag);
        renderChips(srcType);
        renderChips(targetType);
        _extDragData = null;
      });
    });

    const addTag = (input, type, val) => {
      const v = val !== undefined ? val : input.value.trim();
      if (!v) return;
      const arr = _extFolderTagMap[tagKey][type + "Tags"];
      if (!arr.includes(v)) { arr.push(v); renderChips(type); }
      input.value = "";
    };

    // v1.46.27 GROUP-100：suggest containers
    const suggs = {
      main: tr.querySelector(".ext-ftag-main-sugg"),
      sub:  tr.querySelector(".ext-ftag-sub-sugg"),
      auth: tr.querySelector(".ext-ftag-auth-sugg"),
    };

    ["main", "sub", "auth"].forEach(type => {
      const input = inputs[type];
      const sugg  = suggs[type];
      // v1.46.27 GROUP-100：上下キー active 移動
      const _nav = sugg ? _setupSuggestKbdNav({
        input,
        getItems: () => sugg.querySelectorAll(".ext-sug-item"),
        isVisible: () => sugg.style.display !== "none" && sugg.children.length > 0,
      }) : null;
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          if (_nav) {
            const active = _nav.pickActive();
            if (active && sugg.style.display !== "none") {
              e.preventDefault();
              addTag(input, type, active.dataset.val);
              if (sugg) sugg.style.display = "none";
              _nav.reset();
              return;
            }
          }
          e.preventDefault();
          addTag(input, type);
          if (sugg) sugg.style.display = "none";
        }
      });
      // v1.46.27 GROUP-100：suggest 表示（フォルダ別タグマップ）
      input.addEventListener("input", () => {
        if (!sugg) return;
        const q = input.value.trim().toLowerCase();
        if (!q) { sugg.style.display = "none"; return; }
        const source = (type === "auth") ? globalAuthors : globalTags;
        const existing = _extFolderTagMap[tagKey][type + "Tags"];
        const matches = (source || []).filter(s =>
          s.toLowerCase().includes(q) && !existing.includes(s)).slice(0, 8);
        if (!matches.length) { sugg.style.display = "none"; return; }
        sugg.innerHTML = "";
        matches.forEach(s => {
          const item = document.createElement("div");
          item.className = "ext-sug-item";
          item.dataset.val = s;
          item.textContent = s;
          item.style.cssText = "padding:4px 8px;cursor:pointer;";
          item.addEventListener("mousedown", (ev) => { ev.preventDefault(); addTag(input, type, s); sugg.style.display = "none"; });
          item.addEventListener("mouseover", () => { item.style.background = "#f0f5ff"; });
          item.addEventListener("mouseout",  () => { item.style.background = ""; });
          sugg.appendChild(item);
        });
        sugg.style.display = "";
      });
      input.addEventListener("blur", () => {
        setTimeout(() => { if (sugg) { sugg.style.display = "none"; if (_nav) _nav.reset(); } }, 150);
      });
    });

    // 初期チップ描画（メインタグのみ初期値あり）
    renderChips("main");
  }
  } // end for rootsInfo
}

/** インポート実行 */
async function executeExternalImport() {
  if (!_extScanResult?.entries?.length) {
    showStatus("⚠️ スキャン結果がありません", true);
    return;
  }
  _extImporting        = true;
  _extImportCancelled  = false;
  _lastImportIds       = null;

  const resultEl  = document.getElementById("ext-import-result");
  const actionsEl = document.getElementById("ext-import-actions");
  resultEl.innerHTML = "";
  resultEl.className = "import-result";
  resultEl.style.display = "block";
  actionsEl.innerHTML = "";
  actionsEl.style.display = "none";
  const log = (msg) => { resultEl.innerHTML += escHtml(msg) + "\n"; };

  const genThumb = document.getElementById("ext-gen-thumb").checked;
  const entries  = _extScanResult.entries;
  log(`⏳ インポート準備中... (${entries.length} 件)`);

  // エントリごとに tags/subTags/authors をフォルダ別設定から決定
  // v1.22.0: ルート修飾キー（${sourceRoot}\0${relFolder}）で _extFolderTagMap を参照。
  // 後方互換として relFolder 単独キーへのフォールバックも保持。
  const pendingEntries = entries.map(e => {
    const tagKey = e.sourceRoot ? _extTagKey(e.sourceRoot, e.relFolder) : e.relFolder;
    const fm = _extFolderTagMap[tagKey]
            || _extFolderTagMap[e.relFolder]
            || { mainTags: [], subTags: [], authTags: [] };
    // GROUP-114：「ファイル名から情報を取得」モード時はファイル名の埋め込みタグ・権利者を復元
    const fnMeta = _extFromFilename ? _extParseMetaFromFilename(e.fileName) : { tags: [], authors: [] };
    // GROUP-114（Q-114-1, 2026-05-29）：モード ON 時はフォルダ別タグ・手動タグを無視し、
    // ファイル名由来のみを付与（二重付与＝余分なタグ混入の回避）。OFF 時は従来どおり統合。
    const entryTags = _extFromFilename
      ? [...new Set(fnMeta.tags)]
      : [...new Set([...fm.mainTags, ...fm.subTags, ..._extManualTags, ..._extManualSubTags])];
    const entryAuthors = _extFromFilename
      ? [...new Set(fnMeta.authors)]
      : [...new Set([...fm.authTags, ..._extManualAuthors])];
    return {
      id:       crypto.randomUUID(),
      savedAt:  e.savedAt,
      imageUrl: "",
      pageUrl:  "",
      savePaths: [e.savePath],
      filename: e.fileName,
      tags:     entryTags,
      authors:  entryAuthors,
      thumbId:  null,
      source:   "external_import",
      // 完了履歴の集計用に保持（saveHistory には載せない方が良いが、軽量なので残す）
      _completionRoot: e.completionRoot || e.sourceRoot || null,
    };
  });

  // サムネイル生成（1件ずつ処理 — Native Messaging 1MB 上限対策）
  if (genThumb) {
    // 中断ボタンを表示
    const cancelBtn = document.createElement("button");
    cancelBtn.className = "backup-btn";
    cancelBtn.textContent = "🛑 中断";
    cancelBtn.style.cssText = "padding:3px 10px;font-size:12px;";
    cancelBtn.addEventListener("click", () => {
      _extImportCancelled = true;
      cancelBtn.disabled  = true;
      cancelBtn.textContent = "⛔ 中断中...";
    });
    actionsEl.appendChild(cancelBtn);
    actionsEl.style.display = "";

    log(`🖼 サムネイル生成中... (0 / ${entries.length} 件)`);
    for (let i = 0; i < entries.length; i++) {
      if (_extImportCancelled) break;
      const entry = entries[i];
      let thumbRes;
      try {
        thumbRes = await browser.runtime.sendMessage({
          type:  "GENERATE_THUMBS_BATCH",
          paths: [entry.filePath],
        });
      } catch (_) { /* 失敗スキップ */ }

      if (thumbRes?.ok) {
        const b64 = thumbRes.thumbs?.[entry.filePath];
        if (b64) {
          const pending   = pendingEntries[i];
          pending.thumbId = pending.id;
          const mime = thumbRes.thumbMimes?.[entry.filePath] || "image/jpeg";
          await browser.runtime.sendMessage({
            type:   "IMPORT_IDB_THUMBS",
            thumbs: [{ id: pending.id, dataUrl: `data:${mime};base64,${b64}` }],
          });
        }
      }

      resultEl.innerHTML = "";
      log(`🖼 サムネイル生成中... (${i + 1} / ${entries.length} 件)`);
    }

    // 中断ボタンを除去
    actionsEl.innerHTML  = "";
    actionsEl.style.display = "none";

    if (_extImportCancelled) {
      resultEl.innerHTML = "";
      log("⛔ 中断しました（インポートはキャンセルされました）");
      _extImporting = false;
      return;
    }

    resultEl.innerHTML = "";
    log(`🖼 サムネイル生成完了`);
  }

  // saveHistory にマージ（savedAt 降順でソートして時系列の正しい位置に挿入）
  // v1.45.5 Phase C-2: saveHistory は migration aware
  const _hist = await _readSaveHistory();
  const stored = { saveHistory: _hist, ...(await browser.storage.local.get(["globalTags", "globalAuthors"])) };
  const existing = stored.saveHistory || [];
  const merged   = [...pendingEntries, ...existing]
    .sort((a, b) => new Date(b.savedAt) - new Date(a.savedAt));

  // インポートしたタグ・サブタグ・権利者を globalTags / globalAuthors に追加
  const importedTags    = pendingEntries.flatMap(e => e.tags || []);
  const importedAuthors = pendingEntries.flatMap(e => e.authors || []);
  const gTagSet    = new Set([...(stored.globalTags    || []), ...importedTags]);
  const gAuthorSet = new Set([...(stored.globalAuthors || []), ...importedAuthors]);

  // tagDestinations 更新（メインタグのみ・サブタグは保存先に関連付けない）
  // GROUP-114（Q-114-1）：モード ON（復旧）時は、復元タグを大元フォルダに保存先関連付けしない
  // （大元は復旧の読取元であって保存先ではないため、tagDestinations を汚染しない）
  if (!_extFromFilename) {
    for (const pe of pendingEntries) {
      const path = Array.isArray(pe.savePaths) ? (pe.savePaths[0] || "") : (pe.savePath || "");
      if (!path) continue;
      for (const tag of (pe.tags || [])) {
        if (!tagDestinations[tag]) tagDestinations[tag] = [];
        if (!tagDestinations[tag].some(d => d.path === path)) {
          tagDestinations[tag].push({ id: crypto.randomUUID(), path, label: "" });
        }
      }
    }
  }

  await _setStorageWithHistoryMirror({
    saveHistory:   merged,
    globalTags:    [...gTagSet],
    globalAuthors: [...gAuthorSet],
    tagDestinations,
  });
  _historyData  = merged;
  globalTags    = [...gTagSet];
  globalAuthors = [...gAuthorSet];

  _extImporting  = false;
  _lastImportIds = pendingEntries.map(e => e.id);

  // v1.22.0: 一括取り込みの完了履歴を記録（ルートパスごとに集計）
  const rootCounts = new Map(); // rootPath → { doneCount, total }
  for (const pe of pendingEntries) {
    const rp = pe._completionRoot;
    if (!rp) continue;
    if (!rootCounts.has(rp)) rootCounts.set(rp, { doneCount: 0, total: 0 });
    const c = rootCounts.get(rp);
    c.doneCount++;
    c.total++;
  }
  if (rootCounts.size > 0) {
    for (const [rp, c] of rootCounts) {
      _extCompletedRoots = _extCompletedRoots.filter(r =>
        (r.rootPath || "").toLowerCase() !== rp.toLowerCase());
      _extCompletedRoots.unshift({
        rootPath:     rp,
        completedAt:  new Date().toISOString(),
        totalCount:   c.total,
        doneCount:    c.doneCount,
        skippedCount: 0,
        source:       "batch",
        mode:         "single", // v1.43.0 GROUP-19 Phase D：batch モードは rootPath 直下取り込みなので single 扱い
      });
    }
    await browser.storage.local.set({ extImportCompletedRoots: _extCompletedRoots });
    _extRenderCompletedRoots();
  }

  // v1.25.4 IMPROVE-ext-bulk-refresh: 一括取込完了後に統合テーブル（状態バッジ・進捗・サムネ統計）を再描画
  // ページ全体リロード不要で完了状態を即反映
  _extRenderFolderList();

  resultEl.className = "import-result success";
  resultEl.innerHTML = "";
  log(`✅ ${pendingEntries.length} 件をインポートしました`);
  showStatus(`✅ ${pendingEntries.length} 件のインポートが完了しました`);

  // 取り消しボタンを表示
  const undoBtn = document.createElement("button");
  undoBtn.className   = "backup-btn";
  undoBtn.textContent = "↩ 取り消し";
  undoBtn.style.cssText = "padding:3px 10px;font-size:12px;";
  undoBtn.addEventListener("click", async () => {
    if (!_lastImportIds?.length) return;
    undoBtn.disabled    = true;
    undoBtn.textContent = "⏳ 取り消し中...";

    // サムネイル削除（thumbId を持つエントリのみ）
    for (const id of _lastImportIds) {
      const e = _historyData.find(h => h.id === id);
      if (e?.thumbId) {
        try { await browser.runtime.sendMessage({ type: "DELETE_THUMB", id: e.thumbId }); } catch (_) {}
      }
    }

    // saveHistory から取り消し対象を除去
    // v1.46.40 GROUP-118：全件 read/clear+put をやめ、取消対象 id のみ差分削除。
    const idSet = new Set(_lastImportIds);
    await _patchSaveHistory({ delete: _lastImportIds });
    _historyData   = (_historyData || []).filter(e => !idSet.has(e.id));
    _lastImportIds = null;

    actionsEl.innerHTML  = "";
    actionsEl.style.display = "none";
    resultEl.className   = "import-result";
    resultEl.innerHTML   = escHtml("↩ インポートを取り消しました") + "\n";
    showStatus("↩ インポートを取り消しました");
    renderAll();
    // v1.25.4 IMPROVE-ext-bulk-refresh: undo 後も統合テーブルを再描画（取消で「完了」が巻き戻った状態を反映）
    _extRenderFolderList();
  });
  actionsEl.appendChild(undoBtn);
  actionsEl.style.display = "";
}

// ================================================================
// v1.20.0: 外部取り込み 1枚ずつ形式（b1/b2/b3/c1/c2 + 完了履歴）
// ================================================================

/** 外部取り込みタブ setup の末尾で呼ばれる初期化 */
async function _setupExtPerItemMode() {
  const stored = await browser.storage.local.get([
    "extImportMode", "extImportSessions", "extImportFolderList", "extImportCompletedRoots",
    // v1.23.0: GROUP-1-a2 / GROUP-1-b 設定
    "extImportCarryover", "extImportCopyToDest",
    // v1.27.0 GROUP-19: アクティブタブの永続化
    "extImportFlActiveTab",
    // v1.28.0 GROUP-19 Phase B/C: ソート・タブ順序・テーブル高さ
    "extImportFlSortModes", "extImportFlTabOrder", "extImportFlTableHeight",
    // v1.42.0 GROUP-20-tlsbl1: ステータス絞り込み（タブ別）
    "extImportFlStatusFilters",
    // v1.43.0 GROUP-19 Phase D: 完了ルートフォルダ履歴のタブ化
    "extImportCompletedFlActiveTab", "extImportCompletedFlSortModes",
    "extImportCompletedFlTabOrder", "extImportCompletedFlTableHeight",
  ]);
  _extMode           = stored.extImportMode       || "batch";
  _extSessions       = stored.extImportSessions   || [];
  _extFolderList     = stored.extImportFolderList || [];
  _extCompletedRoots = stored.extImportCompletedRoots || [];
  _extFlActiveTab    = stored.extImportFlActiveTab || "single";
  _extFlSortModes    = stored.extImportFlSortModes || {};
  _extFlTabOrder     = stored.extImportFlTabOrder || [];
  _extFlTableHeight  = stored.extImportFlTableHeight || null;
  _extFlStatusFilters = stored.extImportFlStatusFilters || {}; // v1.42.0 GROUP-20-tlsbl1
  // v1.43.0 GROUP-19 Phase D
  _extCompletedFlActiveTab  = stored.extImportCompletedFlActiveTab  || "single";
  _extCompletedFlSortModes  = stored.extImportCompletedFlSortModes  || {};
  _extCompletedFlTabOrder   = stored.extImportCompletedFlTabOrder   || [];
  _extCompletedFlTableHeight = stored.extImportCompletedFlTableHeight || null;
  // v1.23.0
  _extCarryover = Object.assign(
    { tags: false, subtags: false, authors: false, savepath: false },
    stored.extImportCarryover || {}
  );
  _extB1CopyToDest = !!stored.extImportCopyToDest;

  // モード切替の初期反映
  const rBatch = document.getElementById("ext-mode-batch");
  const rPer   = document.getElementById("ext-mode-per-item");
  if (_extMode === "per_item" && rPer) rPer.checked = true;
  else if (rBatch) rBatch.checked = true;
  _applyExtModeUI();

  // モード切替イベント
  rBatch?.addEventListener("change", async () => {
    if (rBatch.checked) {
      _extMode = "batch";
      await browser.storage.local.set({ extImportMode: "batch" });
      _applyExtModeUI();
    }
  });
  rPer?.addEventListener("change", async () => {
    if (rPer.checked) {
      _extMode = "per_item";
      await browser.storage.local.set({ extImportMode: "per_item" });
      _applyExtModeUI();
    }
  });

  // c1 フォルダリスト操作（v1.22.0 で per-item 専用→共通化）
  document.getElementById("ext-fl-add-single")?.addEventListener("click", _extFlAddSingle);
  document.getElementById("ext-fl-add-subfolders")?.addEventListener("click", _extFlOpenSubfolderPicker);
  document.getElementById("ext-fl-picker-ok")?.addEventListener("click", _extFlApplySubfolders);
  document.getElementById("ext-fl-picker-cancel")?.addEventListener("click", () => {
    document.getElementById("ext-fl-subfolder-picker").style.display = "none";
    _extSubfolderCands = [];
  });
  // v1.22.0: ピッカーヘッダー一括ボタン
  document.getElementById("ext-fl-picker-all")?.addEventListener("click", () => _extPickerSetAll(true));
  document.getElementById("ext-fl-picker-none")?.addEventListener("click", () => _extPickerSetAll(false));
  document.getElementById("ext-fl-picker-invert")?.addEventListener("click", () => _extPickerInvertAll());

  // v1.22.0: フォルダリスト一括操作バー
  document.getElementById("ext-fl-bulk-all")?.addEventListener("click",     () => _extFlSelectAll(true));
  document.getElementById("ext-fl-bulk-none")?.addEventListener("click",    () => _extFlSelectAll(false));
  document.getElementById("ext-fl-bulk-invert")?.addEventListener("click",  () => _extFlSelectInvert());
  document.getElementById("ext-fl-bulk-batch")?.addEventListener("click",   () => _extFlBulkImport("batch"));
  document.getElementById("ext-fl-bulk-peritem")?.addEventListener("click", () => _extFlBulkImport("per_item"));
  document.getElementById("ext-fl-bulk-delete")?.addEventListener("click",  () => _extFlBulkDelete());

  // v1.43.0 GROUP-19 Phase D：完了履歴は折りたたみ廃止 → タブ式独立エリア化済（ext-completed-toggle / ext-completed-panel 削除）
  // タブ／ソート／リサイズ／D&D の初期化は _extRenderCompletedRoots 内で行う

  // v1.23.4: GROUP-11-carryover-move
  // 引き継ぎチェックの UI は 1枚ずつ取り込みモーダル内の各項目ラベル横へ移設済み。
  // イベント配線は _extB1SetupEvents() 内の _wireCarry で行う。

  // b1 オーバーレイのイベント設定
  _extB1SetupEvents();

  // 初期レンダリング
  _extRenderFolderList();
  _extRenderSessionsList();
  _extRenderCompletedRoots();
}

function _applyExtModeUI() {
  const batchEl = document.getElementById("ext-batch-mode");
  const perEl   = document.getElementById("ext-per-item-mode");
  const hintEl  = document.getElementById("ext-mode-hint");
  // v1.23.4: 引き継ぎ設定ボックスはモーダル内へ移設したため、ここでの表示切替は不要
  if (!batchEl || !perEl) return;
  if (_extMode === "per_item") {
    batchEl.style.display = "none";
    perEl.style.display   = "";
    if (hintEl) hintEl.textContent = "1枚ずつプレビュー表示しながら取り込みます。中断・再開、複数セッション並行可。";
  } else {
    batchEl.style.display = "";
    perEl.style.display   = "none";
    if (hintEl) hintEl.textContent = "従来の一括取り込み形式です。";
  }
}

// ---------- c1/c2: 取り込み予定フォルダリスト ----------

// GROUP-113（2026-05-29）：取り込み予定フォルダ行が消えた際、その行に紐づく 1枚ずつ
// セッション（folderListRef）が _extSessions に残り続ける不具合の構造的予防。
// 親フォルダ（folderListId）が _extFolderList に存在しない、または subfolders モードで
// 該当 subfolderPath が消えたセッションを orphan として除去する。_extFlSave 経由で
// 全削除箇所（一括削除・行個別削除）を 1 関数でカバーする。
function _extCleanupOrphanSessions() {
  const before = _extSessions.length;
  _extSessions = _extSessions.filter(s => {
    const ref = s && s.folderListRef;
    if (!ref || !ref.folderListId) return true;  // folderListRef なし（手動 path 等）は保持
    const fl = _extFolderList.find(f => f.id === ref.folderListId);
    if (!fl) return false;                        // 親フォルダ行が消滅 → orphan
    if (ref.subfolderPath && fl.mode === "subfolders") {
      const subs = fl.subfolders || [];
      if (!subs.some(sf => sf.path === ref.subfolderPath)) return false;  // 該当 sub 消滅 → orphan
    }
    return true;
  });
  return before - _extSessions.length;
}

async function _extFlSave() {
  await browser.storage.local.set({ extImportFolderList: _extFolderList });
  // GROUP-113：フォルダ行削除に伴い orphan 化したセッションも除去（残留防止）
  const purged = _extCleanupOrphanSessions();
  if (purged > 0) {
    await browser.storage.local.set({ extImportSessions: _extSessions });
    if (typeof _extRenderSessionsList === "function") _extRenderSessionsList();
  }
}

/**
 * v1.26.4 (BUG-tyfl-dup-import): フォルダパスの正規化共通関数。
 * Windows パス差異（末尾 `\` の有無、`\\` 連続、`/` 混在、大小文字）を吸収する。
 * 既存 `_extFlIsCompleted` 内のインライン `n` 関数と同じ仕様を共通化した。
 */
function _normalizeExtPath(p) {
  return (p || "").replace(/[\\/]+/g, "/").replace(/\/$/, "").toLowerCase();
}

function _extFlIsCompleted(rootPath) {
  return _extCompletedRoots.some(r => _normalizeExtPath(r.rootPath) === _normalizeExtPath(rootPath));
}

async function _extFlAddSingle() {
  const inputEl = document.getElementById("ext-fl-path");
  const path    = (inputEl?.value || "").trim();
  if (!path) { showStatus("⚠️ フォルダパスを入力してください", true); return; }
  // v1.26.4: 正規化比較＋子パスも走査。v1.26.5: ハード拒否 → 確認ダイアログに変更
  const np = _normalizeExtPath(path);
  const conflicts = _extFolderList.filter(f =>
    _normalizeExtPath(f.rootPath) === np ||
    (f.mode === "subfolders" && (f.subfolders || []).some(sub => _normalizeExtPath(sub.path) === np))
  );
  if (conflicts.length > 0) {
    if (!confirm(`⚠️ 「${path}」は既に登録されています。\n既存のエントリを削除して登録し直しますか？`)) return;
    // 既存を削除。subfolders エントリは該当子パスのみ除去（他の子は保持）
    for (const f of conflicts) {
      if (f.mode === "subfolders") {
        f.subfolders = (f.subfolders || []).filter(sub => _normalizeExtPath(sub.path) !== np);
        if (f.subfolders.length === 0) {
          _extFolderList = _extFolderList.filter(x => x.id !== f.id);
        }
      } else {
        _extFolderList = _extFolderList.filter(x => x.id !== f.id);
      }
    }
  }
  _extFolderList.push({
    id: crypto.randomUUID(),
    rootPath: path,
    mode: "single",
    subfolders: [],
    done: false,
    createdAt: new Date().toISOString(),
  });
  await _extFlSave();
  _extRenderFolderList();
  if (inputEl) inputEl.value = "";
  showStatus("✅ フォルダを登録しました");
}

async function _extFlOpenSubfolderPicker() {
  const inputEl = document.getElementById("ext-fl-path");
  const parent  = (inputEl?.value || "").trim();
  if (!parent) { showStatus("⚠️ 親フォルダパスを入力してください", true); return; }

  const pickerEl = document.getElementById("ext-fl-subfolder-picker");
  const parentEl = document.getElementById("ext-fl-picker-parent");
  const listEl   = document.getElementById("ext-fl-picker-list");
  if (parentEl) parentEl.textContent = parent;
  if (listEl)   listEl.innerHTML = "⏳ サブフォルダを取得中...";
  pickerEl.style.display = "";

  let res;
  try {
    res = await browser.runtime.sendMessage({ type: "LIST_SUBFOLDERS", path: parent });
  } catch (e) {
    listEl.innerHTML = `<div style="color:#c0392b;">エラー: ${escHtml(e.message || "")}</div>`;
    return;
  }
  if (!res?.ok) {
    listEl.innerHTML = `<div style="color:#c0392b;">取得失敗: ${escHtml(res?.error || "")}</div>`;
    return;
  }

  _extSubfolderCands = (res.subfolders || []).map(s => ({
    path: s.path, name: s.name, checked: false,
  }));
  _extPickerLastClickedIdx = -1;
  _extPickerDrag           = null;

  if (_extSubfolderCands.length === 0) {
    listEl.innerHTML = `<div style="color:#888;">直下にサブフォルダがありません。</div>`;
    _extPickerUpdateCount();
    return;
  }

  listEl.innerHTML = "";
  _extSubfolderCands.forEach((s, idx) => {
    // v1.22.0: <label> → <div> に変更。cb のデフォルト toggle を使わず mousedown で制御
    const row = document.createElement("div");
    row.dataset.idx = String(idx);
    row.style.cssText = "display:flex;align-items:center;gap:6px;padding:3px 4px;cursor:pointer;border-radius:3px;";
    row.onmouseover = () => { if (!_extPickerDrag) row.style.background = "#f0f6ff"; };
    row.onmouseout  = () => { row.style.background = ""; };

    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.dataset.idx = String(idx);
    cb.checked = s.checked;
    // cb 自身のクリックでのデフォルト toggle を殺す（mousedown で一元管理するため）
    cb.addEventListener("click", (ev) => { ev.preventDefault(); });

    const label = document.createElement("span");
    label.style.cssText = "font-size:12px;color:#2c3e50;pointer-events:none;user-select:none;";
    label.textContent = s.name;
    if (_extFlIsCompleted(s.path)) {
      const sp = document.createElement("span");
      sp.innerHTML = ' <span style="font-size:10px;color:#e67e22;">（過去に完了）</span>';
      label.appendChild(sp);
    }

    row.appendChild(cb);
    row.appendChild(label);

    row.addEventListener("mousedown", (ev) => {
      // クリック／ドラッグ開始を拾う
      if (ev.button !== 0) return;  // 左クリック以外は無視
      ev.preventDefault();          // テキスト選択・デフォルト toggle 抑止
      const i = idx;

      // Shift 押下: 範囲選択（起点～現在）
      if (ev.shiftKey && _extPickerLastClickedIdx >= 0) {
        const from = Math.min(_extPickerLastClickedIdx, i);
        const to   = Math.max(_extPickerLastClickedIdx, i);
        if (ev.altKey) {
          // Alt+Shift: 範囲反転
          for (let j = from; j <= to; j++) {
            _extSubfolderCands[j].checked = !_extSubfolderCands[j].checked;
          }
        } else {
          // 通常 Shift: 範囲を「現在行の反転後状態」に揃える
          const newState = !_extSubfolderCands[i].checked;
          for (let j = from; j <= to; j++) {
            _extSubfolderCands[j].checked = newState;
          }
        }
        _extPickerLastClickedIdx = i;
        _extPickerDrag = null;  // Shift 時はドラッグ追従しない
        _extPickerSyncDOM();
        return;
      }

      // 通常クリック/ドラッグ開始
      const isInvert = !!ev.altKey;
      if (isInvert) {
        _extSubfolderCands[i].checked = !_extSubfolderCands[i].checked;
      } else {
        _extSubfolderCands[i].checked = !_extSubfolderCands[i].checked;
      }
      _extPickerLastClickedIdx = i;
      _extPickerDrag = {
        mode:      isInvert ? "invert" : "unify",
        target:    _extSubfolderCands[i].checked,   // unify 用
        processed: new Set([i]),
      };
      _extPickerSyncDOM();
    });

    row.addEventListener("mouseenter", () => {
      if (!_extPickerDrag) return;
      const i = idx;
      if (_extPickerDrag.processed.has(i)) return;
      _extPickerDrag.processed.add(i);
      if (_extPickerDrag.mode === "invert") {
        _extSubfolderCands[i].checked = !_extSubfolderCands[i].checked;
      } else {
        _extSubfolderCands[i].checked = _extPickerDrag.target;
      }
      _extPickerSyncDOM();
    });

    listEl.appendChild(row);
  });

  // ドラッグ終了のグローバルハンドラ（重複登録を避けつつ必ずクリアできるように）
  document.removeEventListener("mouseup", _extPickerMouseUp);
  document.addEventListener("mouseup",    _extPickerMouseUp);

  _extPickerSyncDOM();
}

/** v1.22.0: ピッカー側の DOM チェックボックスを _extSubfolderCands に同期＋件数表示更新 */
function _extPickerSyncDOM() {
  const listEl = document.getElementById("ext-fl-picker-list");
  if (listEl) {
    listEl.querySelectorAll("input[type='checkbox'][data-idx]").forEach(cb => {
      const i = Number(cb.dataset.idx);
      if (!Number.isFinite(i) || !_extSubfolderCands[i]) return;
      cb.checked = !!_extSubfolderCands[i].checked;
    });
  }
  _extPickerUpdateCount();
}

/** v1.22.0: ピッカー上部の件数表示 */
function _extPickerUpdateCount() {
  const el = document.getElementById("ext-fl-picker-count");
  if (!el) return;
  const total = _extSubfolderCands.length;
  const n     = _extSubfolderCands.filter(s => s.checked).length;
  el.textContent = total > 0 ? `${n} / ${total} 件選択中` : "";
}

/** v1.22.0: ピッカー全選択/全解除 */
function _extPickerSetAll(state) {
  _extSubfolderCands.forEach(s => { s.checked = !!state; });
  _extPickerSyncDOM();
}

/** v1.22.0: ピッカー反転 */
function _extPickerInvertAll() {
  _extSubfolderCands.forEach(s => { s.checked = !s.checked; });
  _extPickerSyncDOM();
}

/** v1.22.0: mouseup でドラッグ状態をクリア（document レベル） */
function _extPickerMouseUp() {
  _extPickerDrag = null;
}

async function _extFlApplySubfolders() {
  const selected = _extSubfolderCands.filter(s => s.checked);
  if (selected.length === 0) {
    showStatus("⚠️ サブフォルダを1つ以上選択してください", true);
    return;
  }
  const parent = document.getElementById("ext-fl-picker-parent")?.textContent || "";
  const nparent = _normalizeExtPath(parent);
  // v1.26.5: 親重複 → 確認ダイアログ（置き換え / キャンセル）
  const parentConflict = _extFolderList.find(f => _normalizeExtPath(f.rootPath) === nparent);
  if (parentConflict) {
    if (!confirm(`⚠️ 親フォルダ「${parent}」は既に登録されています。\n既存エントリを削除して再登録しますか？`)) return;
    _extFolderList = _extFolderList.filter(f => f.id !== parentConflict.id);
  }
  // v1.26.5: 子パス重複 → 3 択ダイアログ（スキップ / 置き換え / キャンセル）
  // childConflicts: { selectedPath, entry, type: "single"|"subfolder", subPath? } の配列
  const childConflicts = [];
  for (const sel of selected) {
    const sp = _normalizeExtPath(sel.path);
    for (const f of _extFolderList) {
      if (f.mode === "single" && _normalizeExtPath(f.rootPath) === sp) {
        childConflicts.push({ selectedPath: sel.path, entry: f, type: "single" });
      } else if (f.mode === "subfolders") {
        for (const sub of (f.subfolders || [])) {
          if (_normalizeExtPath(sub.path) === sp) {
            childConflicts.push({ selectedPath: sel.path, entry: f, subPath: sub.path, type: "subfolder" });
          }
        }
      }
    }
  }
  let finalSelected = selected;
  if (childConflicts.length > 0) {
    const action = await _showBulkConflictDialog(selected.length, childConflicts);
    if (action === "cancel") return;
    if (action === "skip") {
      const conflictSet = new Set(childConflicts.map(c => _normalizeExtPath(c.selectedPath)));
      finalSelected = selected.filter(s => !conflictSet.has(_normalizeExtPath(s.path)));
      if (finalSelected.length === 0) {
        showStatus("⚠️ 登録可能なサブフォルダがありません（すべて重複）", true);
        return;
      }
    } else if (action === "replace") {
      // 重複分を既存側から除去。subfolders エントリの子は該当 path のみ除去
      for (const c of childConflicts) {
        if (c.type === "single") {
          _extFolderList = _extFolderList.filter(f => f.id !== c.entry.id);
        } else if (c.type === "subfolder") {
          c.entry.subfolders = (c.entry.subfolders || []).filter(
            sub => _normalizeExtPath(sub.path) !== _normalizeExtPath(c.subPath)
          );
          if (c.entry.subfolders.length === 0) {
            _extFolderList = _extFolderList.filter(f => f.id !== c.entry.id);
          }
        }
      }
    }
  }
  _extFolderList.push({
    id: crypto.randomUUID(),
    rootPath: parent,
    mode: "subfolders",
    subfolders: finalSelected.map(s => ({ path: s.path, done: false })),
    done: false,
    createdAt: new Date().toISOString(),
  });
  await _extFlSave();
  document.getElementById("ext-fl-subfolder-picker").style.display = "none";
  _extSubfolderCands = [];
  _extRenderFolderList();
  showStatus(`✅ ${finalSelected.length} 件のサブフォルダを登録しました`);
}

/**
 * v1.26.5 (BUG-tyfl-dup-import UX): 一括サブフォルダ登録時に子パス重複が検出された場合のダイアログ。
 * Promise<"skip" | "replace" | "cancel"> を返す。
 * childConflicts: { selectedPath, entry, type: "single"|"subfolder", subPath? }[]
 */
function _showBulkConflictDialog(totalSelected, childConflicts) {
  return new Promise((resolve) => {
    const existing = document.querySelector(".bulk-conflict-overlay");
    if (existing) existing.remove();

    // 重複パス一覧（表示用、重複除去）
    const uniquePaths = [...new Set(childConflicts.map(c => c.selectedPath))];
    const sample = uniquePaths.slice(0, 5);
    const more = uniquePaths.length - sample.length;
    const sampleHtml = sample.map(p => `<li style="font-family:monospace;font-size:11px;word-break:break-all;">${escHtml(p)}</li>`).join("");
    const moreHtml = more > 0 ? `<li style="color:#888;font-size:11px;">…他 ${more} 件</li>` : "";

    const canRegisterAfterSkip = totalSelected - uniquePaths.length;

    const overlay = document.createElement("div");
    overlay.className = "bulk-conflict-overlay period-dialog-overlay";
    overlay.innerHTML = `
      <div class="period-dialog" style="max-width:520px">
        <h3>⚠️ サブフォルダの一部が既に登録されています</h3>
        <div style="font-size:13px;color:#444;line-height:1.7;margin-bottom:10px">
          選択中 <b>${totalSelected} 件</b> のうち <b>${uniquePaths.length} 件</b> が既存エントリ（単体登録 or 他のサブフォルダグループ）と重複しています：
        </div>
        <ul style="margin:0 0 14px 16px;padding:0;max-height:180px;overflow:auto;border:1px solid #eee;padding:6px 12px;border-radius:4px;">
          ${sampleHtml}${moreHtml}
        </ul>
        <div class="pd-footer" style="gap:6px;flex-wrap:wrap;justify-content:flex-end">
          <button class="pd-cancel">キャンセル</button>
          <button class="btn-skip pd-ok" style="background:#3498db"
            ${canRegisterAfterSkip === 0 ? "disabled" : ""}>重複をスキップして ${canRegisterAfterSkip} 件登録</button>
          <button class="btn-replace pd-ok" style="background:#e67e22">重複を置き換えて ${totalSelected} 件登録</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    overlay.querySelector(".btn-skip").addEventListener("click", () => { overlay.remove(); resolve("skip"); });
    overlay.querySelector(".btn-replace").addEventListener("click", () => { overlay.remove(); resolve("replace"); });
    overlay.querySelector(".pd-cancel").addEventListener("click", () => { overlay.remove(); resolve("cancel"); });
    overlay.addEventListener("click", e => { if (e.target === overlay) { overlay.remove(); resolve("cancel"); } });
  });
}

/**
 * v1.22.0: 取り込み予定リストの行キー生成
 *   - single   行: item.id 単独
 *   - subfolders 行: `${item.id}\0${sub.path}`（グループヘッダ行は選択対象外）
 */
function _extFlRowKey(itemId, subPath) {
  return subPath ? `${itemId}\0${subPath}` : itemId;
}

/**
 * v1.22.0: 選択中の論理エントリ一覧を返す
 *   返り値: [{ folderListItem, rootPath, subfolderPath|null }, ...]
 *   - subfolderPath が null の場合: rootPath をそのまま取り込み対象とする
 *   - subfolderPath があれば、その物理パスが取り込み対象（rootPath は親）
 */
function _extFlGetSelectedEntries() {
  // v1.27.0 GROUP-19 Phase A: 現在アクティブなタブ内のエントリに限定
  // 他タブの選択状態は保持するが、一括操作や件数表示の対象外とする
  const source = (typeof _extFlActiveTab !== "undefined") ? _extFlFilterByTab(_extFlActiveTab) : _extFolderList;
  const out = [];
  for (const item of source) {
    if (item.mode === "single") {
      if (_extFlSelectedKeys.has(_extFlRowKey(item.id, null))) {
        out.push({ folderListItem: item, rootPath: item.rootPath, subfolderPath: null });
      }
    } else if (item.mode === "subfolders") {
      for (const sub of (item.subfolders || [])) {
        if (_extFlSelectedKeys.has(_extFlRowKey(item.id, sub.path))) {
          out.push({ folderListItem: item, rootPath: item.rootPath, subfolderPath: sub.path });
        }
      }
    }
  }
  return out;
}

/** v1.27.0 GROUP-19 Phase A: 現在タブ内の全行 key 集合を返す（全選択／反転で使用） */
function _extFlKeysInTab(tabId) {
  const items = _extFlFilterByTab(tabId);
  const keys = new Set();
  for (const item of items) {
    if (item.mode === "single") {
      keys.add(_extFlRowKey(item.id, null));
    } else if (item.mode === "subfolders") {
      for (const sub of (item.subfolders || [])) {
        keys.add(_extFlRowKey(item.id, sub.path));
      }
    }
  }
  return keys;
}

/** v1.22.0: 一括バー右端の選択件数表示更新 */
function _extFlUpdateBulkCount() {
  const el = document.getElementById("ext-fl-bulk-count");
  if (!el) return;
  const n = _extFlGetSelectedEntries().length;
  el.textContent = n > 0 ? `${n} 件選択中` : "（未選択）";
}

/** v1.22.0: ☑ 一括選択／全解除
 *  v1.27.0 GROUP-19 Phase A: 現在アクティブなタブ内のエントリのみに操作を限定。
 *  他タブのチェック状態は保持する（Qu-Z1=A、Qu-19-10=A）。 */
function _extFlSelectAll(state) {
  const tabKeys = _extFlKeysInTab(_extFlActiveTab);
  if (state) {
    for (const k of tabKeys) _extFlSelectedKeys.add(k);
  } else {
    for (const k of tabKeys) _extFlSelectedKeys.delete(k);
  }
  _extRenderFolderList();
}

/** v1.22.0: ☑ 反転
 *  v1.27.0 GROUP-19 Phase A: 現在アクティブなタブ内のエントリのみを反転。他タブは影響なし。 */
function _extFlSelectInvert() {
  const tabKeys = _extFlKeysInTab(_extFlActiveTab);
  for (const k of tabKeys) {
    if (_extFlSelectedKeys.has(k)) _extFlSelectedKeys.delete(k);
    else _extFlSelectedKeys.add(k);
  }
  _extRenderFolderList();
}

/** v1.22.0: 選択行を一括削除 */
async function _extFlBulkDelete() {
  const sel = _extFlGetSelectedEntries();
  if (sel.length === 0) { showStatus("⚠️ 選択行がありません", true); return; }
  if (!confirm(`選択した ${sel.length} 件を取り込み予定リストから削除しますか？\n（紐づく取り込みセッションがあれば併せて削除されます。保存済みの履歴は削除されません）`)) return;
  // single 行: そのまま除外。subfolders 行: 該当 sub を抜き、空になったらグループも削除
  const removeKeys = _extFlSelectedKeys;
  _extFolderList = _extFolderList
    .map(item => {
      if (item.mode === "single") {
        return removeKeys.has(_extFlRowKey(item.id, null)) ? null : item;
      } else if (item.mode === "subfolders") {
        const remaining = (item.subfolders || []).filter(s =>
          !removeKeys.has(_extFlRowKey(item.id, s.path))
        );
        if (remaining.length === 0) return null;
        return { ...item, subfolders: remaining };
      }
      return item;
    })
    .filter(Boolean);
  _extFlSelectedKeys.clear();
  await _extFlSave();
  _extRenderFolderList();
  showStatus(`✅ ${sel.length} 件を削除しました`);
}

/** v1.22.0: 選択行を一括 / 1枚ずつ取り込みに渡す */
async function _extFlBulkImport(mode /* "batch" | "per_item" */) {
  const sel = _extFlGetSelectedEntries();
  if (sel.length === 0) { showStatus("⚠️ 選択行がありません", true); return; }
  if (mode === "per_item") {
    // 1枚ずつ：選択行ごとに既存のセッション開始フローを呼ぶ
    if (!confirm(`選択した ${sel.length} 件を 1枚ずつ取り込みのセッションとして開始しますか？`)) return;
    // モードを 1枚ずつ形式に切替（即時に表示反映）
    const rPer = document.getElementById("ext-mode-per-item");
    if (rPer && !rPer.checked) { rPer.checked = true; rPer.dispatchEvent(new Event("change")); }
    for (const e of sel) {
      try {
        await _extStartSessionFromFolderList(
          e.folderListItem,
          e.subfolderPath || e.rootPath,
          e.subfolderPath || null
        );
      } catch (err) {
        console.error("[ext] start session failed", err);
      }
    }
    showStatus(`📥 ${sel.length} 件のセッションを作成しました`);
  } else {
    // 一括取り込み：複数ルートを順次スキャンして 1 つのタグ設定テーブルへ統合
    if (!confirm(`選択した ${sel.length} 件を一括スキャンして、フォルダ別タグ設定画面を開きますか？`)) return;
    // モードを一括形式に切替（即時に表示反映）
    const rBatch = document.getElementById("ext-mode-batch");
    if (rBatch && !rBatch.checked) { rBatch.checked = true; rBatch.dispatchEvent(new Event("change")); }
    await _extScanMultiRootForBatch(sel);
  }
}

/**
 * v1.22.0: β動線 — 選択エントリ（複数ルート可）を順次スキャンし、
 *  1 つのフォルダ別タグ設定テーブルへ統合してインポート準備状態にする。
 *
 *  selEntries: [{ folderListItem, rootPath, subfolderPath }, ...]
 *  - subfolderPath が null なら rootPath でスキャン
 *  - subfolderPath があればその物理パスでスキャン（ルート修飾キーには rootPath を使用）
 */
async function _extScanMultiRootForBatch(selEntries) {
  if (!selEntries || selEntries.length === 0) {
    showStatus("⚠️ 取り込み対象が選択されていません", true);
    return;
  }

  // UI 上のスキャン結果エリアをリセット
  const resultEl = document.getElementById("ext-scan-result");
  if (resultEl) {
    resultEl.innerHTML = "";
    resultEl.className = "import-result";
    resultEl.style.display = "block";
  }
  const log = (msg) => { if (resultEl) resultEl.innerHTML += escHtml(msg) + "\n"; };

  // 除外ワードを収集
  // v1.45.5 Phase C-2: saveHistory は migration aware
  const _hist = await _readSaveHistory();
  const stored = { saveHistory: _hist, ...(await browser.storage.local.get(["extImportExcludes"])) };
  const savedExcludes  = stored.extImportExcludes || [];
  const allExcludes    = [...savedExcludes, ..._extTempExcludes];
  const excludesNorm   = allExcludes.map(s => s.normalize("NFKC").toLowerCase());
  // GROUP-107/109：取込の日付フィルタ（上部リスト共通入力）を DOM から読み storage 永続化
  const { cutoffIso, fromIso } = await _extReadDateFilter();

  // 既存 saveHistory から重複チェック用 Set を準備
  const existingKeys = new Set(
    (stored.saveHistory || []).map(e => {
      const p = Array.isArray(e.savePaths) ? (e.savePaths[0] || "") : (e.savePath || "");
      return `${p}\0${e.filename || e.fileName || ""}`;
    })
  );

  let totalScanned = 0;
  let totalDeduped = 0;
  let totalSkipped = 0;
  const allEntries  = [];
  const rootsInfo   = [];

  log(`⏳ ${selEntries.length} 件のフォルダをスキャン中...`);

  for (const sel of selEntries) {
    const scanTarget = sel.subfolderPath || sel.rootPath;
    // rootPath: _extFolderTagMap のキー上位部分（完了履歴キー兼）
    const rootPath   = sel.rootPath;

    let res;
    try {
      res = await browser.runtime.sendMessage({
        type:       "SCAN_EXTERNAL_IMAGES",
        path:       scanTarget,
        cutoffDate: cutoffIso,
        fromDate:   fromIso,
        excludes:   excludesNorm,
      });
    } catch (e) {
      log(`❌ スキャン失敗 (${scanTarget}): ${e.message || ""}`);
      continue;
    }
    if (!res?.ok) {
      log(`❌ スキャン失敗 (${scanTarget}): ${res?.error || "不明なエラー"}`);
      continue;
    }

    const deduped = (res.entries || [])
      .filter(e => !existingKeys.has(`${e.savePath}\0${e.fileName}`))
      .map(e => ({
        ...e,
        sourceRoot:      rootPath,
        completionRoot:  rootPath,
      }));

    totalScanned += res.scanned || 0;
    totalDeduped += deduped.length;
    totalSkipped += (res.entries?.length || 0) - deduped.length;

    allEntries.push(...deduped);

    rootsInfo.push({
      rootPath,
      scanPath:    rootPath,
      displayRoot: rootPath,
      allFolders:   res.allFolders   || [],
      folderTokens: res.folderTokens || {},
    });

    log(`  ✓ ${scanTarget}: ${res.scanned} 件スキャン / ${deduped.length} 件対象`);
  }

  if (allEntries.length === 0) {
    log(`📋 対象エントリが 0 件でした（スキャン: ${totalScanned} 件）`);
    if (resultEl) resultEl.className = "import-result success";
    return;
  }

  // _extScanResult をβ動線の形式で更新
  _extScanResult = {
    ok:      true,
    entries: allEntries,
    roots:   rootsInfo,
  };

  // タグ設定テーブルを多ルート形式で描画
  await renderFolderTable([], {}, "", rootsInfo);

  // タグ設定・インポート実行セクションを表示
  document.getElementById("ext-tag-section").style.display    = "";
  document.getElementById("ext-import-section").style.display = "";
  const countEl = document.getElementById("ext-entry-count");
  if (countEl) countEl.textContent = allEntries.length;
  const warnEl = document.getElementById("ext-thumb-warning");
  if (warnEl) warnEl.style.display = document.getElementById("ext-gen-thumb").checked ? "" : "none";

  if (resultEl) {
    resultEl.className = "import-result success";
    resultEl.innerHTML = "";
    log(`✅ スキャン完了: 合計 ${totalScanned} 件スキャン`);
    log(`📋 対象: ${totalDeduped} 件（重複スキップ: ${totalSkipped} 件）`);
  }
}

// v1.25.0 GROUP-12-merge / GROUP-7-b-ui: 外部取り込み統合テーブル用ヘルパー群
// ----------------------------------------------------------------
// サムネ統計キャッシュ（background.js の externalImportThumbStats を反映）
let _extThumbStatsCache = {};

// ステータスバッジ色（進行中=青、未開始=グレー、完了=緑、空=オレンジ）
const _EXT_STATUS_BADGE_COLOR = {
  notstarted: "#95a5a6",
  inprogress: "#3498db",
  done:       "#2ecc71",
  empty:      "#e67e22",
};

function _extBuildStatusBadge(kind, label) {
  const color = _EXT_STATUS_BADGE_COLOR[kind] || "#95a5a6";
  const span = document.createElement("span");
  span.style.cssText = `display:inline-block;font-size:10px;color:#fff;background:${color};padding:2px 7px;border-radius:8px;font-weight:600;white-space:nowrap;`;
  span.textContent = label;
  return span;
}

/** 対象パスに対応する最新セッションを返す（Q4=A: UI 側で 1:1 フィルタ） */
function _extFindLatestSession(targetPath) {
  if (!targetPath) return null;
  const norm = (p) => (p || "").toLowerCase();
  const t = norm(targetPath);
  let latest = null;
  for (const s of _extSessions) {
    // session.name（1 枚ずつ形式の画面上の表示名。subfolderPath または rootPath）と
    // session.rootPath の両方で一致を試みる
    if (norm(s.name) !== t && norm(s.rootPath) !== t) continue;
    if (!latest || new Date(s.updatedAt || s.createdAt || 0) > new Date(latest.updatedAt || latest.createdAt || 0)) {
      latest = s;
    }
  }
  return latest;
}

/** 行の状態を判定：未開始 / 進行中 / 完了 / 空 */
function _extDetermineStatus(targetPath) {
  const session = _extFindLatestSession(targetPath);
  if (session) {
    const queue = session.queue || [];
    if (queue.length === 0) return { kind: "empty", label: "空", session };
    const pending = queue.filter(q => q.status === "pending").length;
    if (pending > 0) return { kind: "inprogress", label: "進行中", session };
    return { kind: "done", label: "完了", session };
  }
  if (_extFlIsCompleted(targetPath)) return { kind: "done", label: "完了", session: null };
  return { kind: "notstarted", label: "未開始", session: null };
}

/** 進捗セル（縦積み：数値/% → バー → 完/skip/残） */
function _extBuildProgressCell(session) {
  const wrap = document.createElement("div");
  wrap.style.cssText = "display:flex;flex-direction:column;gap:2px;";
  if (!session) {
    const dash = document.createElement("span");
    dash.style.cssText = "color:#aaa;font-size:11px;";
    dash.textContent = "—";
    wrap.appendChild(dash);
    return wrap;
  }
  const queue = session.queue || [];
  const total = queue.length;
  const done = queue.filter(q => q.status === "done").length;
  const skipped = queue.filter(q => q.status === "skipped").length;
  const pending = queue.filter(q => q.status === "pending").length;
  const pct = total > 0 ? ((done + skipped) / total * 100).toFixed(1) : "0.0";

  const line1 = document.createElement("div");
  line1.style.cssText = "font-size:11px;color:#2c3e50;";
  line1.textContent = `${done + skipped} / ${total}（${pct}%）`;
  wrap.appendChild(line1);

  const barBg = document.createElement("div");
  barBg.style.cssText = "position:relative;max-width:180px;height:6px;background:#e0e0e0;border-radius:3px;overflow:hidden;";
  if (total > 0) {
    const donePct = (done / total * 100);
    const skipPct = (skipped / total * 100);
    const doneBar = document.createElement("div");
    doneBar.style.cssText = `position:absolute;left:0;top:0;height:100%;width:${donePct}%;background:#2ecc71;`;
    const skipBar = document.createElement("div");
    skipBar.style.cssText = `position:absolute;left:${donePct}%;top:0;height:100%;width:${skipPct}%;background:#e67e22;`;
    barBg.appendChild(doneBar);
    barBg.appendChild(skipBar);
  }
  wrap.appendChild(barBg);

  const line3 = document.createElement("div");
  line3.style.cssText = "font-size:10px;color:#666;";
  line3.innerHTML = `<span style="color:#2ecc71;">完 ${done}</span>・<span style="color:#e67e22;">skip ${skipped}</span>・<span style="color:#888;">残 ${pending}</span>`;
  wrap.appendChild(line3);
  return wrap;
}

/** サムネ統計セル（GROUP-7-b-ui）：件数 / サイズ ＋ 🗑 削除 */
function _extBuildThumbCell(rootPath) {
  const wrap = document.createElement("div");
  wrap.style.cssText = "display:flex;flex-direction:column;gap:3px;font-size:11px;";
  const s = _extThumbStatsCache[rootPath];
  if (!s || !s.count) {
    const dash = document.createElement("span");
    dash.style.cssText = "color:#aaa;";
    dash.textContent = "—";
    wrap.appendChild(dash);
    return wrap;
  }
  const mb = (s.bytes || 0) / (1024 * 1024);
  const sizeLabel = mb >= 1
    ? `${mb.toFixed(1)} MB`
    : `${Math.max(1, Math.round((s.bytes || 0) / 1024))} KB`;
  const line1 = document.createElement("div");
  line1.style.cssText = "color:#2c3e50;";
  line1.textContent = `${s.count} 件 / ${sizeLabel}`;
  wrap.appendChild(line1);

  const btnDel = document.createElement("button");
  btnDel.className = "backup-btn";
  btnDel.style.cssText = "padding:1px 6px;font-size:10px;align-self:flex-start;";
  btnDel.textContent = "🗑 サムネ削除";
  btnDel.title = "このルートフォルダの取込用サムネを一括削除";
  btnDel.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (!confirm(`「${rootPath}」配下の取込用サムネ ${s.count} 件（${sizeLabel}）を削除しますか？`)) return;
    try {
      await browser.runtime.sendMessage({ type: "DELETE_EXT_THUMBS_BY_ROOT", rootPath });
      await _extRenderFolderList();  // 統計キャッシュを再ロードして再描画
    } catch (err) {
      showStatus(`❌ サムネ削除失敗: ${err.message || ""}`, true);
    }
  });
  wrap.appendChild(btnDel);
  return wrap;
}

/** 行の操作ボタン（ステータス別に切替） */
function _extBuildRowActions(item, targetPath, subfolderPath, statusInfo) {
  const wrap = document.createElement("div");
  wrap.style.cssText = "display:flex;gap:3px;flex-wrap:wrap;";
  const { kind, session } = statusInfo;

  // 完了行のみ：👁 閲覧
  if (kind === "done" && session) {
    const btnView = document.createElement("button");
    btnView.className = "backup-btn";
    btnView.style.cssText = "padding:2px 6px;font-size:10px;background:#e8f5e9;border-color:#a5d6a7;";
    btnView.title = "完了セッションを閲覧モードで開く";
    btnView.textContent = "👁 閲覧";
    btnView.addEventListener("click", () => {
      // v1.25.2 BUG-ext-view-autoclose:
      // 完了セッションは cursor が queue 末尾にあり cur=undefined かつ pendingRemain=0 で
      // _extB1LoadCurrent が _extB1FinishSessionIfDone() を呼んでオーバーレイ自動クローズする。
      // 閲覧モードではまず cursor を先頭にリセットし、フィルタを全種 ON にして
      // cur が有効な queue[0] を指すようにする（自動 Finish を回避）。
      session.cursor = 0;
      session.uiFilter = { done: true, skipped: true, pending: true };
      _extOpenB1(session);
    });
    wrap.appendChild(btnView);
  }

  // 🖼 1枚ずつ（進行中は再開、完了は再取込、未開始は ▶ 開始）
  const btnPer = document.createElement("button");
  btnPer.className = "backup-btn";
  btnPer.style.cssText = "padding:2px 6px;font-size:10px;background:#e3f2fd;border-color:#90caf9;";
  if (kind === "notstarted") {
    btnPer.textContent = "▶ 開始";
    btnPer.title = "このフォルダで 1 枚ずつ取り込みを開始";
  } else if (kind === "inprogress") {
    btnPer.textContent = "🖼 1枚ずつ";
    btnPer.title = "進行中セッションを再開";
  } else {
    btnPer.textContent = "🖼 1枚ずつ";
    btnPer.title = "このフォルダで 1 枚ずつ取り込み（再取込）";
  }
  btnPer.addEventListener("click", () => {
    const rPer = document.getElementById("ext-mode-per-item");
    if (rPer && !rPer.checked) { rPer.checked = true; rPer.dispatchEvent(new Event("change")); }
    if (kind === "inprogress" && session) {
      _extOpenB1(session);
    } else {
      _extStartSessionFromFolderList(item, targetPath, subfolderPath);
    }
  });
  wrap.appendChild(btnPer);

  // 🗑 リストから削除
  const btnDel = document.createElement("button");
  btnDel.className = "backup-btn";
  btnDel.style.cssText = "padding:2px 6px;font-size:10px;";
  btnDel.title = "リストから削除";
  btnDel.textContent = "🗑";
  btnDel.addEventListener("click", async () => {
    const label = subfolderPath || item.rootPath;
    if (!confirm(`「${label}」をリストから削除しますか？\n（紐づく取り込みセッションがあれば併せて削除されます。保存済みの履歴は削除されません）`)) return;
    if (item.mode === "single") {
      _extFolderList = _extFolderList.filter(f => f.id !== item.id);
      _extFlSelectedKeys.delete(_extFlRowKey(item.id, null));
    } else if (item.mode === "subfolders") {
      item.subfolders = (item.subfolders || []).filter(s => s.path !== subfolderPath);
      _extFlSelectedKeys.delete(_extFlRowKey(item.id, subfolderPath));
      if (item.subfolders.length === 0) {
        _extFolderList = _extFolderList.filter(f => f.id !== item.id);
      }
    }
    await _extFlSave();
    await _extRenderFolderList();
  });
  wrap.appendChild(btnDel);
  return wrap;
}

// ================================================================
// v1.27.0 GROUP-19 Phase A: タブ化ヘルパー
// ================================================================

/** 現在の _extFolderList からタブ一覧を計算
 *  - 単体タブ（"single"、固定、左端）
 *  - 各 subfolders エントリのルートごとに 1 タブ（"root:<normalizedPath>"、追加順）
 *  v1.28.0 Phase C: _extFlTabOrder に保存された順序を優先反映（D&D 並び替え結果）
 */
function _extFlGetTabs() {
  const tabs = [{ id: "single", label: "単体", fullPath: null }];
  // rootPath 集合を normalized で蓄積
  const rootMap = new Map(); // normRoot → { label, fullPath }
  for (const item of _extFolderList) {
    if (item.mode !== "subfolders") continue;
    const normRoot = _normalizeExtPath(item.rootPath);
    if (rootMap.has(normRoot)) continue;
    const parts = (item.rootPath || "").split(/[\\/]+/).filter(Boolean);
    const label = parts[parts.length - 1] || item.rootPath || "(root)";
    rootMap.set(normRoot, { label, fullPath: item.rootPath });
  }
  // 保存済み順序（_extFlTabOrder）に従って配置、未登録は末尾
  const orderedKeys = [
    ..._extFlTabOrder.filter(k => rootMap.has(k)),
    ...Array.from(rootMap.keys()).filter(k => !_extFlTabOrder.includes(k)),
  ];
  for (const normRoot of orderedKeys) {
    const info = rootMap.get(normRoot);
    tabs.push({ id: `root:${normRoot}`, label: info.label, fullPath: info.fullPath });
  }
  return tabs;
}

// ================================================================
// v1.28.0 GROUP-19 Phase B: ソート
// ================================================================

/** ステータス順序マップ（ステータス別ソート用） */
function _extFlStatusOrder(kind) {
  return ({ notstarted: 0, inprogress: 1, done: 2, empty: 3 })[kind] ?? 99;
}

/** エントリ／サブフォルダの targetPath からソート用メトリクスを抽出 */
function _extFlGetSortMetric(targetPath, mode) {
  if (mode === "path") return targetPath || "";
  if (mode === "status") {
    const s = _extDetermineStatus(targetPath);
    return _extFlStatusOrder(s.kind);
  }
  if (mode === "count") {
    const s = _extDetermineStatus(targetPath).session;
    return s?.queue?.length ?? -1;
  }
  if (mode === "progress") {
    const s = _extDetermineStatus(targetPath).session;
    if (!s?.queue?.length) return -1;
    const q = s.queue;
    const doneOrSkip = q.filter(x => x.status === "done" || x.status === "skipped").length;
    return doneOrSkip / q.length;
  }
  if (mode === "thumbsize") {
    return _extThumbStatsCache[targetPath]?.sizeBytes ?? -1;
  }
  return 0;
}

/** 単体タブのエントリ配列をソート */
function _extFlSortSingleEntries(items, mode) {
  if (!mode || mode === "insertion") return items;
  const metric = (item) => _extFlGetSortMetric(item.rootPath, mode);
  const cmp = mode === "path"
    ? (a, b) => String(metric(a)).localeCompare(String(metric(b)))
    : (a, b) => (metric(a) || 0) - (metric(b) || 0);
  return [...items].sort(cmp);
}

/** ルート別タブのサブフォルダ配列をソート */
function _extFlSortSubfolders(subfolders, mode) {
  if (!mode || mode === "insertion") return subfolders;
  const metric = (sub) => _extFlGetSortMetric(sub.path, mode);
  const cmp = mode === "path"
    ? (a, b) => String(metric(a)).localeCompare(String(metric(b)))
    : (a, b) => (metric(a) || 0) - (metric(b) || 0);
  return [...subfolders].sort(cmp);
}

/** アクティブタブに該当する _extFolderList 項目を返す
 *  - "single": mode === "single" の全項目
 *  - "root:<normPath>": rootPath が一致する subfolders 項目（通常 1 件）
 */
function _extFlFilterByTab(tabId) {
  if (tabId === "single") {
    return _extFolderList.filter(f => f.mode === "single");
  }
  if (tabId.startsWith("root:")) {
    const target = tabId.slice(5);
    return _extFolderList.filter(f =>
      f.mode === "subfolders" && _normalizeExtPath(f.rootPath) === target
    );
  }
  return [];
}

/** タブバー描画。タブ切替時は storage.local.extImportFlActiveTab に保存＋再描画
 *  v1.28.0 Phase C: ルート別タブのみ D&D で並び替え可能（単体タブは左端固定） */
function _extFlRenderTabs() {
  const bar = document.getElementById("ext-fl-tabbar");
  if (!bar) return;
  bar.innerHTML = "";
  const tabs = _extFlGetTabs();

  // アクティブタブが消滅した場合（ルート削除など）は "single" フォールバック
  if (!tabs.some(t => t.id === _extFlActiveTab)) {
    _extFlActiveTab = "single";
    browser.storage.local.set({ extImportFlActiveTab: _extFlActiveTab }).catch(() => {});
  }

  for (const tab of tabs) {
    const btn = document.createElement("button");
    btn.className = "ext-fl-tab" + (tab.id === _extFlActiveTab ? " active" : "");
    btn.textContent = tab.label;
    if (tab.fullPath) btn.title = tab.fullPath;
    btn.dataset.tabId = tab.id;
    // 単体タブは D&D 不可。ルート別タブのみドラッグ可
    if (tab.id !== "single") {
      btn.draggable = true;
      btn.addEventListener("dragstart", (e) => {
        btn.classList.add("dragging");
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", tab.id);
      });
      btn.addEventListener("dragend", () => {
        btn.classList.remove("dragging");
        bar.querySelectorAll(".ext-fl-tab.drag-over").forEach(el => el.classList.remove("drag-over"));
      });
      btn.addEventListener("dragover", (e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        btn.classList.add("drag-over");
      });
      btn.addEventListener("dragleave", () => btn.classList.remove("drag-over"));
      btn.addEventListener("drop", async (e) => {
        e.preventDefault();
        btn.classList.remove("drag-over");
        const srcTabId = e.dataTransfer.getData("text/plain");
        if (!srcTabId || srcTabId === tab.id || !srcTabId.startsWith("root:") || !tab.id.startsWith("root:")) return;
        const srcKey = srcTabId.slice(5);
        const dstKey = tab.id.slice(5);
        // 現在の orderedKeys を再構築して srcKey を dstKey の前に差し込む
        const tabsNow = _extFlGetTabs().filter(t => t.id !== "single").map(t => t.id.slice(5));
        const without = tabsNow.filter(k => k !== srcKey);
        const dstIdx = without.indexOf(dstKey);
        without.splice(dstIdx, 0, srcKey);
        _extFlTabOrder = without;
        await browser.storage.local.set({ extImportFlTabOrder: _extFlTabOrder });
        _extFlRenderTabs();
      });
    }
    btn.addEventListener("click", () => {
      if (_extFlActiveTab === tab.id) return;
      _extFlActiveTab = tab.id;
      browser.storage.local.set({ extImportFlActiveTab: _extFlActiveTab }).catch(() => {});
      _extFlRenderTabs();
      _extFlSyncSortSelect();
      _extRenderFolderList();
    });
    bar.appendChild(btn);
  }
}

/** v1.28.0 Phase B: ソートセレクトを現在アクティブタブの保存値に同期 */
function _extFlSyncSortSelect() {
  const sel = document.getElementById("ext-fl-sort-select");
  if (!sel) return;
  sel.value = _extFlSortModes[_extFlActiveTab] || "insertion";
}

/** v1.28.0 Phase B: ソートセレクタのイベントリスナ登録（外部取込タブ初期化時に呼ぶ） */
function _extFlSetupSortUI() {
  const sel = document.getElementById("ext-fl-sort-select");
  if (!sel || sel.dataset.bound) return;
  sel.dataset.bound = "1";
  sel.addEventListener("change", () => {
    const mode = sel.value;
    _extFlSortModes = { ..._extFlSortModes, [_extFlActiveTab]: mode };
    browser.storage.local.set({ extImportFlSortModes: _extFlSortModes }).catch(() => {});
    _extRenderFolderList();
  });
}

// ---- v1.42.0 GROUP-20-tlsbl1: ステータス絞り込み helpers ----
/** タブ未登録時のデフォルト：未開始・進行中・空 ON、完了 OFF */
function _extFlDefaultStatusFilter() {
  return { notstarted: true, inprogress: true, done: false, empty: true };
}
/** 該当タブの絞り込み状態を取得（未登録ならデフォルト返却、保存はしない） */
function _extFlGetStatusFilter(tabId) {
  return Object.assign(_extFlDefaultStatusFilter(), _extFlStatusFilters[tabId] || {});
}
/** トグルボタンの見た目を現在の状態に合わせる（active = 着色塗り、inactive = 枠のみ） */
function _extFlSyncStatusFilterUI() {
  const filter = _extFlGetStatusFilter(_extFlActiveTab);
  const colors = _EXT_STATUS_BADGE_COLOR;
  document.querySelectorAll(".ext-fl-status-btn").forEach((btn) => {
    const k = btn.dataset.status;
    const on = !!filter[k];
    const color = colors[k] || "#888";
    if (on) {
      btn.style.background = color;
      btn.style.color = "#fff";
      btn.setAttribute("aria-pressed", "true");
    } else {
      btn.style.background = "#fff";
      btn.style.color = color;
      btn.setAttribute("aria-pressed", "false");
    }
  });
}
/** 4 トグルボタンの click ハンドラ登録（外部取込タブ初期化時に呼ぶ） */
function _extFlSetupStatusFilterUI() {
  const buttons = document.querySelectorAll(".ext-fl-status-btn");
  buttons.forEach((btn) => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => {
      const kind = btn.dataset.status;
      if (!kind) return;
      const cur = _extFlGetStatusFilter(_extFlActiveTab);
      cur[kind] = !cur[kind];
      _extFlStatusFilters = { ..._extFlStatusFilters, [_extFlActiveTab]: cur };
      browser.storage.local.set({ extImportFlStatusFilters: _extFlStatusFilters }).catch(() => {});
      _extFlSyncStatusFilterUI();
      _extRenderFolderList();
    });
  });
}
/** 行ステータスを判定し、現在のタブの絞り込み状態を満たすか返す */
function _extFlPassStatusFilter(targetPath) {
  const filter = _extFlGetStatusFilter(_extFlActiveTab);
  const kind = _extDetermineStatus(targetPath).kind;
  return !!filter[kind];
}

/** v1.28.0 Phase C: テーブル高さリサイズ永続化のセットアップ */
function _extFlSetupTableResize() {
  const cont = document.getElementById("ext-fl-table-container");
  if (!cont || cont.dataset.bound) return;
  cont.dataset.bound = "1";
  // 保存済み高さを復元
  if (_extFlTableHeight) cont.style.height = _extFlTableHeight + "px";
  // ResizeObserver で変化検知、debounce 500ms で保存
  let saveTimer = null;
  const ro = new ResizeObserver(() => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      _extFlTableHeight = Math.round(cont.offsetHeight);
      browser.storage.local.set({ extImportFlTableHeight: _extFlTableHeight }).catch(() => {});
    }, 500);
  });
  ro.observe(cont);
}

/**
 * v1.22.0 のフォルダリスト描画を v1.25.0 GROUP-12-merge 向けに書き換え：
 * ☐ / 状態 / フォルダパス / 操作 / 進捗 / サムネ の 6 列で、セッション進捗と
 * 外部取り込みサムネ統計を同一行に統合表示する。
 */
async function _extRenderFolderList() {
  const tbody  = document.getElementById("ext-fl-tbody");
  const emptyEl = document.getElementById("ext-fl-empty");
  if (!tbody) return;

  // 描画前にサムネ統計キャッシュを最新化（単一 storage.local.get、コスト軽微）
  try {
    const r = await browser.storage.local.get("externalImportThumbStats");
    _extThumbStatsCache = r.externalImportThumbStats || {};
  } catch { _extThumbStatsCache = {}; }

  // v1.27.0 GROUP-19 Phase A: タブバー再描画＋アクティブタブで _extFolderList をフィルタ
  _extFlRenderTabs();
  // v1.28.0 Phase B/C: ソート UI・リサイズ UI の初期化（初回のみ有効）
  _extFlSetupSortUI();
  _extFlSetupTableResize();
  _extFlSyncSortSelect();
  // v1.42.0 GROUP-20-tlsbl1: ステータス絞り込み UI の初期化＋現在タブの状態反映
  _extFlSetupStatusFilterUI();
  _extFlSyncStatusFilterUI();
  const rawFiltered = _extFlFilterByTab(_extFlActiveTab);
  // v1.28.0 Phase B: アクティブタブのソートモードを適用
  const sortMode = _extFlSortModes[_extFlActiveTab] || "insertion";
  const filtered = _extFlActiveTab === "single"
    ? _extFlSortSingleEntries(rawFiltered, sortMode)
    : rawFiltered.map(item =>
        item.mode === "subfolders"
          ? { ...item, subfolders: _extFlSortSubfolders(item.subfolders || [], sortMode) }
          : item);

  tbody.innerHTML = "";
  if (filtered.length === 0) {
    if (emptyEl) {
      emptyEl.style.display = "";
      // タブ別にメッセージを差し替え
      emptyEl.textContent = _extFolderList.length === 0
        ? "登録されたフォルダはありません。"
        : (_extFlActiveTab === "single"
            ? "単体登録されたフォルダはありません。"
            : "このルートに属するサブフォルダ登録はありません。");
    }
    _extFlUpdateBulkCount();
    return;
  }
  if (emptyEl) emptyEl.style.display = "none";

  // 選択チェック
  const makeSelectCb = (key) => {
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = _extFlSelectedKeys.has(key);
    cb.addEventListener("change", () => {
      if (cb.checked) _extFlSelectedKeys.add(key);
      else _extFlSelectedKeys.delete(key);
      _extFlUpdateBulkCount();
    });
    return cb;
  };

  // 6 列行ビルダー（single / subfolder 個別行共用）
  const buildRow = (item, targetPath, subfolderPath, opts = {}) => {
    const key = subfolderPath ? _extFlRowKey(item.id, subfolderPath) : _extFlRowKey(item.id, null);
    const tr = document.createElement("tr");

    const td0 = document.createElement("td");
    td0.style.cssText = "padding:5px 4px;border:1px solid #e0e0e0;text-align:center;vertical-align:top;";
    td0.appendChild(makeSelectCb(key));
    tr.appendChild(td0);

    const statusInfo = _extDetermineStatus(targetPath);

    const td1 = document.createElement("td");
    td1.style.cssText = "padding:5px 6px;border:1px solid #e0e0e0;text-align:center;vertical-align:top;";
    td1.appendChild(_extBuildStatusBadge(statusInfo.kind, statusInfo.label));
    tr.appendChild(td1);

    const td2 = document.createElement("td");
    td2.style.cssText = `padding:5px 8px;border:1px solid #e0e0e0;word-break:break-all;vertical-align:top;${opts.indent ? "padding-left:24px;" : ""}`;
    td2.textContent = targetPath;
    if (_extFlIsCompleted(targetPath) && statusInfo.kind !== "done") {
      // 現在「完了」扱いでない（セッション途中 or 未開始）で、過去完了履歴に当たる場合のみ追記
      const badge = document.createElement("span");
      badge.style.cssText = "margin-left:6px;font-size:10px;color:#fff;background:#e67e22;padding:1px 6px;border-radius:8px;";
      badge.textContent = "過去に完了";
      td2.appendChild(badge);
    }
    tr.appendChild(td2);

    const td3 = document.createElement("td");
    td3.style.cssText = "padding:5px 6px;border:1px solid #e0e0e0;vertical-align:top;";
    td3.appendChild(_extBuildRowActions(item, targetPath, subfolderPath, statusInfo));
    tr.appendChild(td3);

    const td4 = document.createElement("td");
    td4.style.cssText = "padding:5px 6px;border:1px solid #e0e0e0;vertical-align:top;";
    td4.appendChild(_extBuildProgressCell(statusInfo.session));
    tr.appendChild(td4);

    const td5 = document.createElement("td");
    td5.style.cssText = "padding:5px 6px;border:1px solid #e0e0e0;vertical-align:top;";
    td5.appendChild(_extBuildThumbCell(targetPath));
    tr.appendChild(td5);

    return tr;
  };

  // v1.27.0: filtered（タブ適用後）を回す
  // v1.42.0 GROUP-20-tlsbl1: ステータス絞り込み適用
  // - single：行ステータスがフィルタ通過なら表示、そうでなければ skip
  // - subfolders：通過する sub のみ表示。全 sub が skip ならグループヘッダ自体も出さない
  for (const item of filtered) {
    if (item.mode === "single") {
      if (!_extFlPassStatusFilter(item.rootPath)) continue;
      tbody.appendChild(buildRow(item, item.rootPath, null));
    } else if (item.mode === "subfolders") {
      const visibleSubs = (item.subfolders || []).filter((s) => _extFlPassStatusFilter(s.path));
      if (visibleSubs.length === 0) continue;

      // グループヘッダ（6 列 colspan）
      const trH = document.createElement("tr");
      trH.style.background = "#f9fbfd";
      const tdH = document.createElement("td");
      tdH.colSpan = 6;
      tdH.style.cssText = "padding:5px 8px;border:1px solid #e0e0e0;word-break:break-all;color:#2c3e50;font-weight:600;";
      const row = document.createElement("div");
      row.style.cssText = "display:flex;align-items:center;gap:8px;";
      const label = document.createElement("span");
      label.textContent = item.rootPath + " （サブフォルダ別）";
      label.style.flex = "1";
      row.appendChild(label);
      const btnDelH = document.createElement("button");
      btnDelH.className = "backup-btn";
      btnDelH.style.cssText = "padding:2px 8px;font-size:11px;";
      btnDelH.textContent = "🗑 グループ削除";
      btnDelH.addEventListener("click", async () => {
        if (!confirm("このサブフォルダグループを削除しますか？")) return;
        for (const s of (item.subfolders || [])) {
          _extFlSelectedKeys.delete(_extFlRowKey(item.id, s.path));
        }
        _extFolderList = _extFolderList.filter(f => f.id !== item.id);
        await _extFlSave();
        await _extRenderFolderList();
      });
      row.appendChild(btnDelH);
      tdH.appendChild(row);
      trH.appendChild(tdH);
      tbody.appendChild(trH);

      for (const sub of visibleSubs) {
        tbody.appendChild(buildRow(item, sub.path, sub.path, { indent: true }));
      }
    }
  }
  _extFlUpdateBulkCount();
}

// ---------- セッション開始 ----------

async function _extStartSessionFromFolderList(folderListItem, rootPath, subfolderPath) {
  // 過去完了の注意喚起
  if (_extFlIsCompleted(rootPath)) {
    const entry = _extCompletedRoots.find(r => (r.rootPath || "").toLowerCase() === rootPath.toLowerCase());
    const msg = `このフォルダは過去に取り込みが完了しています。\n\n` +
      `パス: ${rootPath}\n` +
      `完了日時: ${entry?.completedAt?.slice(0, 10) || "―"}\n` +
      `取込: ${entry?.doneCount ?? "?"} 件 / スキップ: ${entry?.skippedCount ?? "?"} 件\n\n` +
      `再度取り込みますか？`;
    if (!confirm(msg)) return;
  }

  showStatus("⏳ スキャン中...");
  // v1.45.5 Phase C-2: saveHistory は migration aware
  const _hist = await _readSaveHistory();
  const stored = { saveHistory: _hist, ...(await browser.storage.local.get(["extImportExcludes"])) };
  const excludes = stored.extImportExcludes || [];
  // GROUP-109：取込の日付フィルタ（上部リストの共通入力）を 1枚ずつ取込にも適用
  const { cutoffIso: _cutoffIso, fromIso: _fromIso } = await _extReadDateFilter();
  let scanRes;
  try {
    scanRes = await browser.runtime.sendMessage({
      type:       "SCAN_EXTERNAL_IMAGES",
      path:       rootPath,
      cutoffDate: _cutoffIso,
      fromDate:   _fromIso,
      excludes:   excludes,
    });
  } catch (e) {
    showStatus(`❌ スキャン失敗: ${e.message || ""}`, true);
    return;
  }
  if (!scanRes?.ok) {
    showStatus(`❌ スキャン失敗: ${scanRes?.error || ""}`, true);
    return;
  }

  const existingSet = new Set((stored.saveHistory || []).map(h => (h.savePaths || [])[0]).filter(Boolean));
  const entries = (scanRes.entries || []).filter(e => !existingSet.has(e.filePath || e.savePath));

  if (entries.length === 0) {
    showStatus("⚠️ 対象ファイルが見つかりませんでした（既存の履歴を除外済み）", true);
    return;
  }

  // セッション生成
  const session = {
    id: crypto.randomUUID(),
    name: subfolderPath || rootPath,
    rootPath: rootPath,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    cursor: 0,
    queue: entries.map(e => ({
      filePath: e.filePath || e.savePath,
      fileName: e.fileName,
      mtime: e.savedAt,
      status: "pending",
      entryId: null,
      // v1.25.2 BUG-ext-thumb-cache-miss: サムネ一覧モーダルで Native fetch 成功後に
      // SAVE_EXT_THUMB へ渡すルートパス。v1.25.0 までは未付与で ext-persist 永続化が
      // 空振りしていたため、1 枚ずつ形式の queue 作成時点で付与する
      sourceRoot: e.sourceRoot || rootPath,
    })),
    folderListRef: folderListItem ? {
      folderListId: folderListItem.id,
      subfolderPath: subfolderPath,
    } : null,
  };
  _extSessions.unshift(session);
  await browser.storage.local.set({ extImportSessions: _extSessions });
  _extRenderSessionsList();
  _extOpenB1(session);
}

// ---------- セッション一覧 ----------

function _extRenderSessionsList() {
  const listEl  = document.getElementById("ext-sessions-list");
  const emptyEl = document.getElementById("ext-sessions-empty");
  if (!listEl) return;
  listEl.innerHTML = "";
  if (_extSessions.length === 0) {
    if (emptyEl) emptyEl.style.display = "";
    return;
  }
  if (emptyEl) emptyEl.style.display = "none";

  for (const s of _extSessions) {
    const pending = s.queue.filter(q => q.status === "pending").length;
    const done    = s.queue.filter(q => q.status === "done").length;
    const skipped = s.queue.filter(q => q.status === "skipped").length;
    const total   = s.queue.length;

    const card = document.createElement("div");
    card.style.cssText = "border:1px solid #d0dae5;border-radius:6px;padding:8px 10px;margin-bottom:6px;background:#fafcff;";

    const header = document.createElement("div");
    header.style.cssText = "display:flex;align-items:center;gap:8px;flex-wrap:wrap;";
    const title = document.createElement("div");
    title.style.cssText = "font-size:12px;font-weight:600;color:#2c3e50;flex:1;word-break:break-all;min-width:200px;";
    title.textContent = s.name || s.rootPath;
    header.appendChild(title);

    const stat = document.createElement("div");
    stat.style.cssText = "font-size:11px;color:#555;";
    stat.innerHTML = `完了 <b style="color:#1abc9c;">${done}</b> / スキップ <b style="color:#e67e22;">${skipped}</b> / 残り <b>${pending}</b> / 合計 ${total}`;
    header.appendChild(stat);
    card.appendChild(header);

    const meta = document.createElement("div");
    meta.style.cssText = "font-size:11px;color:#888;margin-top:3px;";
    meta.textContent = `更新: ${s.updatedAt?.slice(0, 16).replace("T", " ") || "―"}`;
    card.appendChild(meta);

    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;gap:6px;margin-top:6px;flex-wrap:wrap;";

    if (pending > 0) {
      const btn = document.createElement("button");
      btn.className = "backup-btn";
      btn.style.cssText = "padding:2px 10px;font-size:11px;";
      btn.textContent = "▶ 再開";
      btn.addEventListener("click", () => _extOpenB1(s));
      actions.appendChild(btn);
    }
    if (skipped > 0) {
      const btn = document.createElement("button");
      btn.className = "backup-btn";
      btn.style.cssText = "padding:2px 10px;font-size:11px;";
      btn.textContent = "⏭ スキップ分再処理";
      btn.addEventListener("click", () => _extResumeSkipped(s));
      actions.appendChild(btn);
    }
    const btnDel = document.createElement("button");
    btnDel.className = "backup-btn";
    btnDel.style.cssText = "padding:2px 10px;font-size:11px;";
    btnDel.textContent = "🗑 削除";
    btnDel.addEventListener("click", async () => {
      if (!confirm("このセッションを削除しますか？\n（保存済みの履歴エントリは削除されません）")) return;
      _extSessions = _extSessions.filter(x => x.id !== s.id);
      await browser.storage.local.set({ extImportSessions: _extSessions });
      _extRenderSessionsList();
    });
    actions.appendChild(btnDel);

    card.appendChild(actions);
    listEl.appendChild(card);
  }
}

async function _extResumeSkipped(session) {
  // スキップ分の最初のインデックスへ cursor を戻し、skipped を pending に戻す
  for (const q of session.queue) {
    if (q.status === "skipped") q.status = "pending";
  }
  session.cursor = session.queue.findIndex(q => q.status === "pending");
  if (session.cursor < 0) session.cursor = 0;
  session.updatedAt = new Date().toISOString();
  await browser.storage.local.set({ extImportSessions: _extSessions });
  _extOpenB1(session);
}

// ---------- 完了ルートフォルダ履歴 ----------
// v1.43.0 GROUP-19 Phase D：折りたたみ UI を廃止し、取込予定と同じタブ式独立エリアに置換。
// データは _extCompletedRoots で、新規記録は { mode, subfolders } を保持（既存記録は undefined → 「不明／内訳なし」表示）。
// タブ構成：単体タブ（mode === "single" / undefined）＋ ルート別タブ（mode === "subfolders" の各 rootPath）

/** タブ一覧を返す（"single" + ルート別 normalized rootPath 配列、_extCompletedFlTabOrder 順） */
function _extCompletedFlGetTabs() {
  const rootSet = new Set();
  for (const r of _extCompletedRoots) {
    if (r.mode === "subfolders" && r.rootPath) {
      rootSet.add(_normalizeExtPath(r.rootPath));
    }
  }
  const ordered = [
    ..._extCompletedFlTabOrder.filter(k => rootSet.has(k)),
    ...Array.from(rootSet).filter(k => !_extCompletedFlTabOrder.includes(k)),
  ];
  return ["single", ...ordered];
}

/** 該当タブの完了記録を返す（single タブは subfolders 以外の record） */
function _extCompletedFlFilterByTab(tabId) {
  if (tabId === "single") {
    return _extCompletedRoots.filter(r => r.mode !== "subfolders");
  }
  return _extCompletedRoots.filter(r =>
    r.mode === "subfolders" && _normalizeExtPath(r.rootPath) === tabId
  );
}

/** タブバーを描画（取込予定の _extFlRenderTabs と同パターン、D&D 含む） */
function _extCompletedFlRenderTabs() {
  const bar = document.getElementById("ext-completed-tabbar");
  if (!bar) return;
  bar.innerHTML = "";
  const tabs = _extCompletedFlGetTabs();
  // active が消失した場合は単体に戻す
  if (!tabs.includes(_extCompletedFlActiveTab)) _extCompletedFlActiveTab = "single";

  for (const tabId of tabs) {
    const isSingle = tabId === "single";
    const cnt = _extCompletedFlFilterByTab(tabId).length;
    const tab = document.createElement("div");
    tab.className = "ext-completed-tab";
    tab.dataset.tabId = tabId;
    tab.style.cssText = `padding:5px 12px;font-size:11px;background:${tabId === _extCompletedFlActiveTab ? "#e8f4fd" : "#f5f5f5"};border:1px solid #c0cee0;border-bottom:none;border-radius:4px 4px 0 0;cursor:pointer;color:${tabId === _extCompletedFlActiveTab ? "#2c3e50" : "#666"};font-weight:${tabId === _extCompletedFlActiveTab ? "600" : "400"};`;
    if (isSingle) {
      tab.textContent = `単体 (${cnt})`;
      tab.title = "ルート単独の完了記録";
    } else {
      const last = tabId.split(/[\\/]/).filter(Boolean).pop() || tabId;
      tab.textContent = `${last} (${cnt})`;
      tab.title = tabId;
      tab.draggable = true;
      tab.addEventListener("dragstart", (e) => { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", tabId); });
      tab.addEventListener("dragover",  (e) => { e.preventDefault(); e.dataTransfer.dropEffect = "move"; });
      tab.addEventListener("drop",      async (e) => {
        e.preventDefault();
        const src = e.dataTransfer.getData("text/plain");
        if (!src || src === tabId) return;
        const without = _extCompletedFlTabOrder.filter(k => k !== src);
        const idx = without.indexOf(tabId);
        without.splice(idx >= 0 ? idx : without.length, 0, src);
        // タブ順序未登録のルートも吸収する
        const allRoots = _extCompletedFlGetTabs().filter(t => t !== "single");
        for (const k of allRoots) if (!without.includes(k)) without.push(k);
        _extCompletedFlTabOrder = without;
        await browser.storage.local.set({ extImportCompletedFlTabOrder: _extCompletedFlTabOrder });
        _extCompletedFlRenderTabs();
      });
    }
    tab.addEventListener("click", async () => {
      if (_extCompletedFlActiveTab === tabId) return;
      _extCompletedFlActiveTab = tabId;
      await browser.storage.local.set({ extImportCompletedFlActiveTab: tabId });
      _extRenderCompletedRoots();
    });
    bar.appendChild(tab);
  }
}

/** ソートキー（Qu-Y3：進捗率→キャンセル数置換、6 種） */
function _extCompletedFlGetSortMetric(record, mode) {
  switch (mode) {
    case "path":      return (record.rootPath || "").toLowerCase();
    case "status":    return _extFlStatusOrder("done"); // 完了履歴は全て「完了」前提なので同値
    case "count":     return -(record.totalCount ?? 0); // 多い順
    case "cancelled": return -(record.skippedCount ?? 0); // 多い順
    case "thumbsize": {
      // サムネ容量は externalImportThumbStats 経由で参照（mode が subfolders なら subs 合計、single はそのまま）
      let total = 0;
      if (record.mode === "subfolders" && Array.isArray(record.subfolders)) {
        for (const s of record.subfolders) {
          total += (_extThumbStatsCache[_normalizeExtPath(s.path || "")]?.totalSize) || 0;
        }
      } else {
        total = (_extThumbStatsCache[_normalizeExtPath(record.rootPath || "")]?.totalSize) || 0;
      }
      return -total; // 大きい順
    }
    case "insertion":
    default:
      return -new Date(record.completedAt || 0).getTime(); // 新しい順
  }
}

function _extCompletedFlSortRecords(records, mode) {
  const arr = [...records];
  arr.sort((a, b) => {
    const ka = _extCompletedFlGetSortMetric(a, mode);
    const kb = _extCompletedFlGetSortMetric(b, mode);
    if (ka < kb) return -1;
    if (ka > kb) return 1;
    return 0;
  });
  return arr;
}

function _extCompletedFlSyncSortSelect() {
  const sel = document.getElementById("ext-completed-sort-select");
  if (!sel) return;
  sel.value = _extCompletedFlSortModes[_extCompletedFlActiveTab] || "insertion";
}

function _extCompletedFlSetupSortUI() {
  const sel = document.getElementById("ext-completed-sort-select");
  if (!sel || sel.dataset.bound) return;
  sel.dataset.bound = "1";
  sel.addEventListener("change", () => {
    _extCompletedFlSortModes = { ..._extCompletedFlSortModes, [_extCompletedFlActiveTab]: sel.value };
    browser.storage.local.set({ extImportCompletedFlSortModes: _extCompletedFlSortModes }).catch(() => {});
    _extRenderCompletedRoots();
  });
}

function _extCompletedFlSetupTableResize() {
  const cont = document.getElementById("ext-completed-container");
  if (!cont || cont.dataset.bound) return;
  cont.dataset.bound = "1";
  if (_extCompletedFlTableHeight) cont.style.height = _extCompletedFlTableHeight + "px";
  let saveTimer = null;
  const ro = new ResizeObserver(() => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      _extCompletedFlTableHeight = Math.round(cont.offsetHeight);
      browser.storage.local.set({ extImportCompletedFlTableHeight: _extCompletedFlTableHeight }).catch(() => {});
    }, 500);
  });
  ro.observe(cont);
}

function _extRenderCompletedRoots() {
  const tbody  = document.getElementById("ext-completed-tbody");
  const emptyEl = document.getElementById("ext-completed-empty");
  const cntEl   = document.getElementById("ext-completed-count");
  if (!tbody) return;
  if (cntEl) cntEl.textContent = `(${_extCompletedRoots.length} 件)`;

  // タブ／ソート／リサイズ UI 初期化（初回のみ有効）
  _extCompletedFlRenderTabs();
  _extCompletedFlSetupSortUI();
  _extCompletedFlSetupTableResize();
  _extCompletedFlSyncSortSelect();

  tbody.innerHTML = "";

  if (_extCompletedRoots.length === 0) {
    if (emptyEl) {
      emptyEl.style.display = "";
      emptyEl.textContent = "履歴はありません。";
    }
    return;
  }

  const sortMode = _extCompletedFlSortModes[_extCompletedFlActiveTab] || "insertion";
  const filtered = _extCompletedFlSortRecords(_extCompletedFlFilterByTab(_extCompletedFlActiveTab), sortMode);

  if (filtered.length === 0) {
    if (emptyEl) {
      emptyEl.style.display = "";
      emptyEl.textContent = _extCompletedFlActiveTab === "single"
        ? "単体取り込みの完了履歴はありません。"
        : "このルートに属するサブフォルダ完了履歴はありません。";
    }
    return;
  }
  if (emptyEl) emptyEl.style.display = "none";

  // 行ビルダー：single record と subfolders 内 sub の共通 builder
  const buildRow = (record, displayPath, isSubChild = false) => {
    const tr = document.createElement("tr");
    const td0 = document.createElement("td");
    td0.style.cssText = `padding:5px 8px;border:1px solid #e0e0e0;word-break:break-all;${isSubChild ? "padding-left:24px;" : ""}`;
    td0.textContent = displayPath;
    if (record.mode !== "subfolders" && record.mode !== "single" && !isSubChild) {
      // 既存記録（mode 不在）には「不明」バッジ
      const badge = document.createElement("span");
      badge.style.cssText = "margin-left:6px;font-size:10px;color:#fff;background:#888;padding:1px 6px;border-radius:8px;";
      badge.textContent = "不明";
      td0.appendChild(badge);
    }
    tr.appendChild(td0);

    const td1 = document.createElement("td");
    td1.style.cssText = "padding:5px 8px;border:1px solid #e0e0e0;font-size:11px;color:#666;";
    td1.textContent = (record.completedAt || "").slice(0, 10);
    tr.appendChild(td1);

    const td2 = document.createElement("td");
    td2.style.cssText = "padding:5px 8px;border:1px solid #e0e0e0;text-align:right;font-size:11px;color:#555;";
    td2.textContent = isSubChild ? "" : `✓${record.doneCount ?? 0} / 計${record.totalCount ?? 0}`;
    tr.appendChild(td2);

    const td3 = document.createElement("td");
    td3.style.cssText = "padding:5px 8px;border:1px solid #e0e0e0;text-align:right;font-size:11px;color:#555;";
    td3.textContent = isSubChild ? "" : `⏭${record.skippedCount ?? 0}`;
    tr.appendChild(td3);

    const td4 = document.createElement("td");
    td4.style.cssText = "padding:5px 8px;border:1px solid #e0e0e0;";
    if (!isSubChild) {
      const btn = document.createElement("button");
      btn.className = "backup-btn";
      btn.style.cssText = "padding:2px 8px;font-size:11px;";
      btn.textContent = "🗑";
      btn.addEventListener("click", async () => {
        if (!confirm("履歴から削除しますか？")) return;
        _extCompletedRoots = _extCompletedRoots.filter(x =>
          (x.rootPath || "").toLowerCase() !== (record.rootPath || "").toLowerCase());
        await browser.storage.local.set({ extImportCompletedRoots: _extCompletedRoots });
        _extRenderCompletedRoots();
        _extRenderFolderList();
      });
      td4.appendChild(btn);
    }
    tr.appendChild(td4);
    return tr;
  };

  for (const record of filtered) {
    if (record.mode === "subfolders" && Array.isArray(record.subfolders) && record.subfolders.length > 0) {
      // ルートヘッダ
      tbody.appendChild(buildRow(record, record.rootPath + " （サブフォルダ別）", false));
      // 子 sub 行
      for (const sub of record.subfolders) {
        tbody.appendChild(buildRow(record, sub.path || "", true));
      }
    } else {
      // single（または mode 不在の旧 record＝「不明」）は 1 行表示。subfolders が空配列の場合も同様
      tbody.appendChild(buildRow(record, record.rootPath, false));
    }
  }
}

// ---------- b1: プレビュー + 入力画面 ----------

function _extB1SetupEvents() {
  document.getElementById("ext-b1-save-next")?.addEventListener("click", _extB1SaveAndNext);
  document.getElementById("ext-b1-skip")?.addEventListener("click", _extB1Skip);
  document.getElementById("ext-b1-close")?.addEventListener("click", _extB1Close);
  document.getElementById("ext-b1-pick-folder")?.addEventListener("click", _extB1OpenFolderPicker);

  // v1.23.0: GROUP-1-a1 ナビゲーションボタン群
  document.getElementById("ext-b1-nav-prev")?.addEventListener("click",   () => _extB1NavMove(-1));
  document.getElementById("ext-b1-nav-next")?.addEventListener("click",   () => _extB1NavMove(+1));
  document.getElementById("ext-b1-nav-jump")?.addEventListener("click",   _extB1NavJump);
  document.getElementById("ext-b1-nav-thumbs")?.addEventListener("click", _extB1OpenThumbsModal);
  document.getElementById("ext-b1-thumbs-close")?.addEventListener("click", () => {
    document.getElementById("ext-b1-thumbs-modal").style.display = "none";
  });
  // v1.25.4 BUG-ext-thumbs-scroll-paging (真因対応):
  // サムネ一覧モーダル内では水平方向の wheel/scroll イベントでブラウザが
  // 横スクロールや戻る/進むジェスチャを発火し、一部環境で OS 側が矢印キー化して
  // ページ送りが発生する報告があった。モーダル表示中の水平 wheel は preventDefault で
  // 抑制する（垂直スクロールは通常のコンテンツ閲覧に必要なので残す）
  document.getElementById("ext-b1-thumbs-modal")?.addEventListener("wheel", (e) => {
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      e.preventDefault();
    }
  }, { passive: false });
  // v1.23.2: GROUP-7-a ページング前後ボタン
  // v1.25.3: ループ構造化（最終ページから「次」で先頭、先頭から「前」で最終ページへ）
  document.getElementById("ext-b1-thumbs-prev")?.addEventListener("click", () => {
    if (!_extActiveSession) return;
    const filtered = _extB1GetFilteredIndices(_extActiveSession);
    const totalPages = Math.max(1, Math.ceil(filtered.length / _EXT_B1_THUMB_PAGE_SIZE));
    _extB1ThumbsPage = (_extB1ThumbsPage - 1 + totalPages) % totalPages;
    _extB1RenderThumbsPage(_extActiveSession, filtered);
  });
  document.getElementById("ext-b1-thumbs-next")?.addEventListener("click", () => {
    if (!_extActiveSession) return;
    const filtered = _extB1GetFilteredIndices(_extActiveSession);
    const totalPages = Math.max(1, Math.ceil(filtered.length / _EXT_B1_THUMB_PAGE_SIZE));
    _extB1ThumbsPage = (_extB1ThumbsPage + 1) % totalPages;
    _extB1RenderThumbsPage(_extActiveSession, filtered);
  });

  // v1.23.3: GROUP-8-kbd ← / → キーナビゲーション
  // - 1 枚ずつオーバーレイ表示中：前後画像へ移動
  // - サムネ一覧モーダル表示中：前後ページへ送り（キーリピート負荷回避のため 250ms スロットル）
  // - 無効条件：IME 変換中／入力要素フォーカス中／フォルダピッカー開放中／セッション無し
  document.addEventListener("keydown", _extB1HandleArrowKey);

  // v1.23.0: GROUP-4 絞り込みチェックボックス
  ["done", "skipped", "pending"].forEach((k) => {
    document.getElementById(`ext-b1-flt-${k}`)?.addEventListener("change", async () => {
      if (!_extActiveSession) return;
      _extActiveSession.uiFilter = _extB1ReadFilterFromUI();
      await browser.storage.local.set({ extImportSessions: _extSessions });
      // フィルタ変更でカーソルが範囲外になったら最も近い該当項目に寄せる
      _extB1AdjustCursorToFilter(_extActiveSession);
      await _extB1LoadCurrent();
    });
  });

  // v1.23.0: GROUP-1-b コピー作成トグル
  const copyEl = document.getElementById("ext-b1-copy-file");
  if (copyEl) {
    copyEl.checked = !!_extB1CopyToDest;
    copyEl.addEventListener("change", async () => {
      _extB1CopyToDest = !!copyEl.checked;
      await browser.storage.local.set({ extImportCopyToDest: _extB1CopyToDest });
    });
  }

  // v1.23.4: GROUP-11-carryover-move 引き継ぎチェック（モーダル内・各項目ラベル横）
  // 設定画面側の一括ボックスは廃止し、各項目の入力欄直上にチェックを配置。
  // ストレージキー extImportCarryover は据え置き（挙動・互換性維持）。
  const _wireB1Carry = (id, key) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener("change", async () => {
      _extCarryover[key] = !!el.checked;
      await browser.storage.local.set({ extImportCarryover: _extCarryover });
      // 引き継ぎ OFF にしたら蓄積値も破棄（意図しない残留を防ぐ）
      if (!el.checked) {
        if (key === "tags")     _extB1LastCarryValues.tags     = [];
        if (key === "subtags")  _extB1LastCarryValues.subtags  = [];
        if (key === "authors")  _extB1LastCarryValues.authors  = [];
        if (key === "savepath") _extB1LastCarryValues.savepath = "";
      }
    });
  };
  _wireB1Carry("ext-b1-carry-tags",     "tags");
  _wireB1Carry("ext-b1-carry-subtags",  "subtags");
  _wireB1Carry("ext-b1-carry-authors",  "authors");
  _wireB1Carry("ext-b1-carry-savepath", "savepath");

  // チップ入力（タグ・サブタグ・権利者）
  _extB1SetupChipInput("tag");
  _extB1SetupChipInput("subtag");
  _extB1SetupChipInput("author");

  // フォルダピッカー
  document.getElementById("ext-b1-fp-close")?.addEventListener("click", () => {
    document.getElementById("ext-b1-folder-picker").style.display = "none";
  });
  document.getElementById("ext-b1-fp-apply")?.addEventListener("click", () => {
    if (_extFpSelectedPath) {
      const inp = document.getElementById("ext-b1-savepath");
      if (inp) inp.value = _extFpSelectedPath;
      document.getElementById("ext-b1-folder-picker").style.display = "none";
    } else {
      showStatus("⚠️ フォルダを選択してください", true);
    }
  });
  document.getElementById("ext-b1-fp-mkdir")?.addEventListener("click", _extFpMakeDir);
  document.getElementById("ext-b1-fp-tagdir")?.addEventListener("click", _extFpMakeTagDir);

  // リサイザ
  _extB1SetupResizer();
}

function _extB1SetupResizer() {
  const resizer = document.getElementById("ext-b1-resizer");
  const left    = document.getElementById("ext-b1-left");
  const right   = document.getElementById("ext-b1-right");
  if (!resizer || !left || !right) return;
  let startX = 0, startLeftW = 0, startRightW = 0;
  resizer.addEventListener("mousedown", (e) => {
    startX = e.clientX;
    startLeftW  = left.getBoundingClientRect().width;
    startRightW = right.getBoundingClientRect().width;
    document.body.style.cursor = "col-resize";
    const onMove = (ev) => {
      const dx = ev.clientX - startX;
      const newL = Math.max(280, startLeftW + dx);
      const newR = Math.max(320, startRightW - dx);
      left.style.flex  = `0 0 ${newL}px`;
      right.style.flex = `0 0 ${newR}px`;
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });
}

// 現在の b1 画面の入力状態
let _extB1MainTags = [];
let _extB1SubTags  = [];
let _extB1Authors  = [];
// v1.23.0: GROUP-1-a2 項目別引き継ぎ設定（storage: extImportCarryover）
let _extCarryover = { tags: false, subtags: false, authors: false, savepath: false };
// v1.23.0: GROUP-1-a2 直前保存値（次画像に引き継ぐ値）
let _extB1LastCarryValues = { tags: [], subtags: [], authors: [], savepath: "" };
// v1.23.0: GROUP-1-b コピー作成トグル（storage: extImportCopyToDest）
let _extB1CopyToDest = false;
// v1.23.0: GROUP-4 絞り込み状態（セッション開始直後は「残り」のみ ON）
// session.uiFilter として保持するが、初期値として使用
// v1.46.28 GROUP-51-b1-optimistic（Q-51-1 = d）：filter 自体の構造は変えず、pending フィルタを
// 「未保存系の全状態（pending + saving + save-failed）」を表示する semantics に拡張（_extB1MatchesFilter で対応）
const _EXT_B1_FILTER_DEFAULT = { done: false, skipped: false, pending: true };
// v1.23.0: GROUP-4 ステータス色（パターン 2）
// v1.46.28 GROUP-51-b1-optimistic：「保存中」（青グレー）/「保存失敗」（赤）を追加。saving / save-failed 共に
// filter UI 上は「未保存」（pending と同列）に集約、絞り込みチェックは pending 1 つで全てカバー
const _EXT_STATUS_COLOR = {
  done:          "#2ecc71",
  skipped:       "#e67e22",
  pending:       "#3498db",
  saving:        "#7f8c8d",  // 保存処理中（背後実行中）
  "save-failed": "#e74c3c",  // 保存失敗
};

function _extB1SetupChipInput(kind) {
  const input   = document.getElementById(`ext-b1-${kind === "tag" ? "tag" : kind === "subtag" ? "subtag" : "author"}-input`);
  const sugg    = document.getElementById(`ext-b1-${kind === "tag" ? "tag" : kind === "subtag" ? "subtag" : "author"}-sugg`);
  if (!input) return;
  // v1.46.27 GROUP-100：上下キー active 移動
  const _b1Nav = sugg ? _setupSuggestKbdNav({
    input,
    getItems: () => sugg.querySelectorAll(".ext-b1-sug-item"),
    isVisible: () => sugg.style.display !== "none" && sugg.children.length > 0,
  }) : null;
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      // v1.46.27 GROUP-100：active があれば優先
      if (_b1Nav) {
        const active = _b1Nav.pickActive();
        if (active && sugg.style.display !== "none") {
          ev.preventDefault();
          _extB1AddChip(kind, active.dataset.val);
          input.value = "";
          sugg.style.display = "none";
          _b1Nav.reset();
          return;
        }
      }
      ev.preventDefault();
      const v = input.value.trim();
      if (!v) return;
      _extB1AddChip(kind, v);
      input.value = "";
      if (sugg) sugg.style.display = "none";
    }
  });
  input.addEventListener("input", () => _extB1UpdateSugg(kind));
  input.addEventListener("blur", () => setTimeout(() => { if (sugg) { sugg.style.display = "none"; if (_b1Nav) _b1Nav.reset(); } }, 150));
}

function _extB1UpdateSugg(kind) {
  const input = document.getElementById(`ext-b1-${kind === "tag" ? "tag" : kind === "subtag" ? "subtag" : "author"}-input`);
  const sugg  = document.getElementById(`ext-b1-${kind === "tag" ? "tag" : kind === "subtag" ? "subtag" : "author"}-sugg`);
  if (!input || !sugg) return;
  const q = input.value.trim().toLowerCase();
  if (!q) { sugg.style.display = "none"; return; }
  const source = (kind === "author") ? globalAuthors : globalTags;
  const existing = (kind === "tag") ? _extB1MainTags
                  : (kind === "subtag") ? _extB1SubTags
                  : _extB1Authors;
  const cands = (source || []).filter(s =>
    s.toLowerCase().includes(q) && !existing.includes(s)).slice(0, 10);
  if (cands.length === 0) { sugg.style.display = "none"; return; }
  sugg.innerHTML = "";
  for (const c of cands) {
    const item = document.createElement("div");
    item.className = "ext-b1-sug-item";  // v1.46.27 GROUP-100：nav 用 class
    item.dataset.val = c;
    item.style.cssText = "padding:4px 8px;cursor:pointer;";
    item.textContent = c;
    item.onmouseover = () => item.style.background = "#f0f6ff";
    item.onmouseout  = () => item.style.background = "";
    item.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      _extB1AddChip(kind, c);
      input.value = "";
      sugg.style.display = "none";
    });
    sugg.appendChild(item);
  }
  sugg.style.display = "";
}

function _extB1AddChip(kind, value) {
  const arr = (kind === "tag") ? _extB1MainTags
              : (kind === "subtag") ? _extB1SubTags
              : _extB1Authors;
  if (arr.includes(value)) return;
  arr.push(value);
  _extB1RenderChips(kind);
  if (kind === "tag") _extB1RenderSavepathSugg();
}

function _extB1RenderChips(kind) {
  const el  = document.getElementById(`ext-b1-${kind === "tag" ? "tag" : kind === "subtag" ? "subtag" : "author"}-chips`);
  if (!el) return;
  const arr = (kind === "tag") ? _extB1MainTags
              : (kind === "subtag") ? _extB1SubTags
              : _extB1Authors;
  el.innerHTML = "";
  arr.forEach((v, idx) => {
    const chip = document.createElement("span");
    const color = (kind === "tag") ? "#1abc9c" : (kind === "subtag") ? "#3498db" : "#9b59b6";
    chip.style.cssText = `display:inline-flex;align-items:center;gap:4px;background:${color};color:#fff;border-radius:10px;padding:1px 8px;font-size:11px;`;
    chip.textContent = v;
    const x = document.createElement("span");
    x.style.cssText = "cursor:pointer;opacity:.8;";
    x.textContent = "×";
    x.addEventListener("click", () => {
      arr.splice(idx, 1);
      _extB1RenderChips(kind);
      if (kind === "tag") _extB1RenderSavepathSugg();
    });
    chip.appendChild(x);
    el.appendChild(chip);
  });
}

function _extB1RenderSavepathSugg() {
  const el = document.getElementById("ext-b1-savepath-sugg");
  if (!el) return;
  el.innerHTML = "";
  const cands = new Set();
  for (const t of _extB1MainTags) {
    const dests = tagDestinations[t] || [];
    for (const d of dests) if (d.path) cands.add(d.path);
  }
  if (cands.size === 0) return;
  const note = document.createElement("span");
  note.style.cssText = "font-size:10px;color:#888;margin-right:4px;";
  note.textContent = "タグに対応する保存先:";
  el.appendChild(note);
  for (const path of cands) {
    const btn = document.createElement("button");
    btn.className = "backup-btn";
    btn.style.cssText = "padding:1px 8px;font-size:10px;";
    btn.textContent = path;
    btn.title = path;
    btn.addEventListener("click", () => {
      const inp = document.getElementById("ext-b1-savepath");
      if (inp) inp.value = path;
    });
    el.appendChild(btn);
  }
}

async function _extOpenB1(session) {
  _extActiveSession = session;
  // v1.23.0: 絞り込み設定（なければ初期値）。GROUP-1-a2 引き継ぎキャッシュ初期化
  if (!session.uiFilter) session.uiFilter = { ..._EXT_B1_FILTER_DEFAULT };
  _extB1LastCarryValues = { tags: [], subtags: [], authors: [], savepath: "" };
  // cursor を pending の先頭に合わせる（絞り込み内で）
  if (session.queue[session.cursor]?.status !== "pending") {
    const nextIdx = session.queue.findIndex(q => q.status === "pending");
    session.cursor = nextIdx >= 0 ? nextIdx : session.queue.length;
  }
  _extB1AdjustCursorToFilter(session);
  _extB1ApplyFilterToUI(session.uiFilter);
  // GROUP-1-b コピートグルを反映
  const copyEl = document.getElementById("ext-b1-copy-file");
  if (copyEl) copyEl.checked = !!_extB1CopyToDest;
  // v1.23.4: GROUP-11-carryover-move 引き継ぎチェック状態をモーダル内 UI に反映
  const _cb = (id, v) => { const el = document.getElementById(id); if (el) el.checked = !!v; };
  _cb("ext-b1-carry-tags",     _extCarryover.tags);
  _cb("ext-b1-carry-subtags",  _extCarryover.subtags);
  _cb("ext-b1-carry-authors",  _extCarryover.authors);
  _cb("ext-b1-carry-savepath", _extCarryover.savepath);
  document.getElementById("ext-b1-overlay").style.display = "flex";
  document.getElementById("ext-b1-session-name").textContent = session.name || session.rootPath;
  await _extB1LoadCurrent();
  _extApplyFromFilenameUI();  // GROUP-114 Q-114-1：1枚ずつのタグ編集エリアの非活性化/折りたたみを反映
}

// v1.24.0 GROUP-10-a: メイン画像プレビューの世代カウンタ
// `_extB1LoadCurrent` 発火時にインクリメントし、クロージャで保存した世代 ID と
// レスポンス受領時の世代 ID を照合。古ければ `imgEl.src` に書き込まない。
// サムネ一覧モーダル側は GROUP-10-a B-1(ア) の DOM 保持（Map<qIdx, cardElement>）で
// 遅延レスポンスの視覚的実害が消えるため、世代カウンタは不要。
let _extB1PreviewGen = 0;

// v1.24.0 GROUP-10-c: サムネ一覧モーダル用セマフォ（同時 5 件まで）
// L6542 / L6551 の async IIFE で取得・解放。他経路（b1 保存時のサムネ生成・メイン画像・
// 一括インポート）はすでに単発 or 逐次のため対象外。
const _EXT_B1_SEMAPHORE_LIMIT = 5;
let _extB1SemaActive = 0;
const _extB1SemaQueue = [];
function _extB1SemaAcquire() {
  return new Promise((resolve) => {
    if (_extB1SemaActive < _EXT_B1_SEMAPHORE_LIMIT) {
      _extB1SemaActive++;
      resolve();
    } else {
      _extB1SemaQueue.push(resolve);
    }
  });
}
function _extB1SemaRelease() {
  if (_extB1SemaQueue.length > 0) {
    const next = _extB1SemaQueue.shift();
    next(); // スロット維持のまま次に転送
  } else {
    _extB1SemaActive--;
  }
}

// v1.24.0 GROUP-10-a: サムネ一覧モーダル内の DOM キャッシュ（B-1(ア) 採用）
// キー: qIdx、値: cardElement。ページ送り時は `innerHTML=""` を廃止し、display 切替で表示制御
// セッション切替時にクリア（qIdx がセッションローカルのため）
const _extB1ThumbsCardCache = new Map();
let _extB1ThumbsCacheSessionKey = null;

async function _extB1LoadCurrent() {
  const session = _extActiveSession;
  if (!session) return;

  // v1.23.0: 絞り込み反映・進捗表示更新
  _extB1RenderNavAndProgress(session);

  const cur = session.queue[session.cursor];

  // v1.23.0: 全 pending が完了していれば従来通りセッション完了。
  // 絞り込みで現在アイテムが非該当の場合は「絞り込み結果内に移動」するが、
  // pending が残っていれば完了処理にはしない（フィルタ変更で再開できるよう）
  const pendingRemain = session.queue.filter(q => q.status === "pending").length;
  if (!cur) {
    if (pendingRemain === 0) await _extB1FinishSessionIfDone();
    return;
  }

  // 絞り込みに現在インデックスが該当しない場合は、該当する位置にカーソル移動
  const filtered = _extB1GetFilteredIndices(session);
  if (filtered.length === 0) {
    // 絞り込みが全 OFF 等で該当なし → プレビュー空表示で待機
    _extB1RenderEmptyPreview("⚠️ 絞り込み結果が空です。上部のフィルタを変更してください。");
    return;
  }
  if (!filtered.includes(session.cursor)) {
    _extB1AdjustCursorToFilter(session);
    await browser.storage.local.set({ extImportSessions: _extSessions });
    _extB1RenderNavAndProgress(session);
  }
  const cur2 = session.queue[session.cursor];

  // pending 以外（完了済・スキップ・保存中）の項目でも閲覧可能。編集は pending と save-failed（再保存）のみ
  // v1.46.28 GROUP-51-b1-optimistic：save-failed も pending と同じく編集可能・引き継ぎ値適用
  const isPending = cur2 && (cur2.status === "pending" || cur2.status === "save-failed");

  // 初期値セット（v1.23.0: GROUP-1-a2 引き継ぎに応じて前回値を復元）
  if (isPending && _extCarryover.tags)    _extB1MainTags = [..._extB1LastCarryValues.tags];
  else                                    _extB1MainTags = [];
  if (isPending && _extCarryover.subtags) _extB1SubTags  = [..._extB1LastCarryValues.subtags];
  else                                    _extB1SubTags  = [];
  if (isPending && _extCarryover.authors) _extB1Authors  = [..._extB1LastCarryValues.authors];
  else                                    _extB1Authors  = [];
  // 完了済み表示の場合は保存済みエントリから値を復元
  if (!isPending && cur2?.entryId) {
    try {
      // v1.45.5 Phase C-2: saveHistory は migration aware
      const _hist = await _readSaveHistory();
      const hist = _hist.find(e => e.id === cur2.entryId);
      if (hist) {
        _extB1MainTags = [...(hist.tags || [])];
        _extB1Authors  = [...(hist.authors || [])];
        _extB1SubTags  = [];
      }
    } catch (_) {}
  }

  _extB1RenderChips("tag");
  _extB1RenderChips("subtag");
  _extB1RenderChips("author");
  _extB1RenderSavepathSugg();

  const fnameEl = document.getElementById("ext-b1-filename");
  const pathEl  = document.getElementById("ext-b1-filepath");
  const mtimeEl = document.getElementById("ext-b1-mtime");
  const saveEl  = document.getElementById("ext-b1-savepath");
  if (fnameEl) fnameEl.textContent = cur2.fileName || "";
  if (pathEl)  { pathEl.textContent  = cur2.filePath || ""; pathEl.title = cur2.filePath || ""; }
  if (mtimeEl) mtimeEl.textContent = (cur2.mtime || "").replace("T", " ").slice(0, 19);
  // デフォルト保存先: 引き継ぎ ON なら前回値、OFF なら元ファイルの場所
  let defaultDir;
  if (isPending && _extCarryover.savepath && _extB1LastCarryValues.savepath) {
    defaultDir = _extB1LastCarryValues.savepath;
  } else {
    defaultDir = _extDirname(cur2.filePath || "");
  }
  if (saveEl) saveEl.value = defaultDir;

  // v1.23.0: 非 pending は保存・スキップボタンを無効化（閲覧専用）
  _extB1ApplyStatusReadonly(cur2?.status);

  // プレビュー取得
  const imgEl  = document.getElementById("ext-b1-preview-img");
  const infoEl = document.getElementById("ext-b1-preview-info");
  if (imgEl)  imgEl.src = "";
  if (infoEl) infoEl.textContent = "⏳ プレビュー読み込み中...";

  // v1.24.0 GROUP-10-a: 世代カウンタを前進し、このフェッチに対応する世代 ID をクロージャ保存。
  // 連打で `_extB1LoadCurrent` が重なって発火した場合でも、古いレスポンスが後から届いた際に
  // `imgEl.src` を上書きしないよう、DOM 書き込み直前に世代照合する。
  _extB1PreviewGen++;
  const _myPreviewGen = _extB1PreviewGen;

  try {
    const res = await browser.runtime.sendMessage({
      type: "READ_LOCAL_IMAGE_BASE64",
      path: cur2.filePath,
      maxSize: 1600,
    });
    // v1.24.0 GROUP-10-a: 世代照合。古いレスポンスは破棄（DOM 反映しない）
    if (_myPreviewGen !== _extB1PreviewGen) return;
    if (res?.ok && res.dataUrl) {
      if (imgEl) imgEl.src = res.dataUrl;
      if (infoEl) infoEl.textContent = `${res.width}×${res.height}` + (res.resized ? "（縮小表示）" : "");
    } else if (res?.ok && Array.isArray(res.chunksB64)) {
      // v1.22.9: GIF は base64 チャンクで返るので Blob URL に組み立てる
      try {
        const arrays = [];
        for (const b64 of res.chunksB64) {
          const bin = atob(b64);
          const arr = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
          arrays.push(arr);
        }
        const blob = new Blob(arrays, { type: res.mime || "image/gif" });
        if (imgEl) {
          // 前の Blob URL があれば解放
          if (imgEl.dataset.blobUrl) {
            try { URL.revokeObjectURL(imgEl.dataset.blobUrl); } catch (_) {}
          }
          const blobUrl = URL.createObjectURL(blob);
          imgEl.dataset.blobUrl = blobUrl;
          imgEl.src = blobUrl;
        }
        if (infoEl) {
          const wh = (res.width && res.height) ? `${res.width}×${res.height}` : "GIF";
          infoEl.textContent = `${wh}（アニメーション）`;
        }
      } catch (err) {
        if (infoEl) infoEl.textContent = `⚠ プレビュー組み立て失敗: ${err?.message || err}`;
      }
    } else {
      if (infoEl) infoEl.textContent = `⚠ プレビュー取得失敗: ${res?.error || "unknown"}`;
    }
  } catch (e) {
    // v1.24.0 GROUP-10-a: エラー表示も古い世代なら出さない（新しい世代が処理中 or 成功済みの可能性）
    if (_myPreviewGen !== _extB1PreviewGen) return;
    if (infoEl) infoEl.textContent = `⚠ プレビュー取得エラー: ${e.message || ""}`;
  }
}

function _extDirname(p) {
  if (!p) return "";
  const n = p.replace(/\\/g, "/");
  const idx = n.lastIndexOf("/");
  if (idx < 0) return "";
  return p.slice(0, idx);
}

async function _extB1Skip() {
  const session = _extActiveSession;
  if (!session) return;
  const cur = session.queue[session.cursor];
  if (cur && cur.status === "pending") {
    cur.status = "skipped";
    // v1.23.0: 絞り込み結果内で次の pending / 該当アイテムへ進む
    _extB1AdvanceCursorInFiltered(session);
    session.updatedAt = new Date().toISOString();
    await browser.storage.local.set({ extImportSessions: _extSessions });
  }
  await _extB1LoadCurrent();
  _extRenderSessionsList();
}

async function _extB1Close() {
  const session = _extActiveSession;
  if (session) {
    session.updatedAt = new Date().toISOString();
    await browser.storage.local.set({ extImportSessions: _extSessions });
  }
  _extActiveSession = null;
  document.getElementById("ext-b1-overlay").style.display = "none";
  _extRenderSessionsList();
  // v1.25.3: 閉鎖時に統合テーブルのステータス・進捗・サムネ統計を再描画（ページ全体リロード不要）
  _extRenderFolderList();
}

// v1.24.0 GROUP-5-A: メタ付与ファイル名生成（background.js L460 `buildFilenameWithMeta` と仕様を一致させること）
// 片側だけ更新して不整合を起こさないよう、仕様変更時は両方同時に修正する
function _extB1BuildFilenameWithMeta(filename, tags, subTags, authors, settings) {
  const { filenameIncludeTag, filenameIncludeSubtag, filenameIncludeAuthor } = settings;
  if (!filenameIncludeTag && !filenameIncludeSubtag && !filenameIncludeAuthor) return filename;
  const dotIdx = filename.lastIndexOf(".");
  const stem = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
  const ext  = dotIdx > 0 ? filename.slice(dotIdx) : "";
  // GROUP-168：変換規則は src/io/safe-name.js に一本化（background.js と共通）
  const sanitize = (s) => BTSafeName.toSafeName(s);
  const parts = [];
  if (filenameIncludeTag    && tags?.length)    parts.push(...tags.map(sanitize).filter(Boolean));
  if (filenameIncludeSubtag && subTags?.length) parts.push(...subTags.map(sanitize).filter(Boolean));
  if (filenameIncludeAuthor && authors?.length) parts.push(...authors.map(sanitize).filter(Boolean));
  if (parts.length === 0) return filename;
  return `${stem}-${parts.join("-")}${ext}`;
}

// v1.24.0 GROUP-5-A: 同一フォルダ判定（background.js COPY_LOCAL_FILE ハンドラの判定と揃える）
// 大文字小文字無視、区切り正規化、末尾スラッシュ除去
function _extB1IsSameFolder(dirA, dirB) {
  const norm = (p) => (p || "").replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
  return norm(dirA) === norm(dirB);
}

// @spec 設計書類/画面別/12_設定画面_外部取り込みタブ_詳細.md
// v1.46.28 GROUP-51-b1-optimistic（Q-51-1 = d）：保存ボタン押下時の即遷移化
// - 押下時：cur.status を即「saving」に設定 → 次画像へ即遷移
// - 背後で：リネーム → サムネ生成 → 保存履歴書込 → ファイルコピー
// - 成功時：cur.status = "done"、失敗時：cur.status = "save-failed" + 通知メッセージ
// - 失敗 entry は絞り込み「未保存」表示時に再保存可能（保存ボタンは pending / save-failed 両方を受付）
// GROUP-147 P2：1 枚ずつ保存の背後処理を直列化するチェーン。
// 従来は fire-and-forget の自己並走で「履歴の全読み→書込」が交錯し、
// 連続保存で直前 entry が消える lost update が成立していた。UI の即遷移は維持する。
let _extB1SaveChain = Promise.resolve();

async function _extB1SaveAndNext() {
  const session = _extActiveSession;
  if (!session) return;
  const cur = session.queue[session.cursor];
  if (!cur) return;
  // pending（未保存）/ save-failed（再保存）の両方を受付
  if (cur.status !== "pending" && cur.status !== "save-failed") {
    showStatus("⚠️ 完了済み／スキップ済み／保存中のため保存できません", true);
    return;
  }

  // 即時 race-gate：以降の await race / 連打を排除するため status を最初に同期で更新
  cur.status = "saving";
  delete cur.lastError;

  // sync 値キャプチャ（後続の await や cursor 進行に影響されないよう全て先に確保）
  const savePathInput = document.getElementById("ext-b1-savepath");
  const savePath = (savePathInput?.value || "").trim() || _extDirname(cur.filePath);

  const tags    = [..._extB1MainTags];
  const subTags = [..._extB1SubTags];
  const authors = [..._extB1Authors];
  // GROUP-114：「ファイル名から情報を取得」モード ON 時、元ファイル名（cur.fileName）の埋め込み
  // タグ・権利者を復元。Q-114-1（2026-05-29）：ON 時は入力タグ（tags/subTags/authors）を無視し
  // ファイル名由来のみを保存履歴へ付与（二重付与回避）。OFF 時は従来どおり入力タグを統合。
  // 注：tags/subTags/authors は carry-over・effectiveFilename（OFF 時）用に元のまま保持する。
  const _fnMeta = _extFromFilename ? _extParseMetaFromFilename(cur.fileName) : { tags: [], authors: [] };
  const allTags = _extFromFilename
    ? [...new Set(_fnMeta.tags)]
    : [...new Set([...tags, ...subTags])];
  const allAuthors = _extFromFilename
    ? [...new Set(_fnMeta.authors)]
    : [...new Set([...authors])];

  // v1.23.0: GROUP-1-a2 引き継ぎ値を更新
  _extB1LastCarryValues.tags     = [...tags];
  _extB1LastCarryValues.subtags  = [...subTags];
  _extB1LastCarryValues.authors  = [...authors];
  _extB1LastCarryValues.savepath = savePath;

  // v1.24.0 GROUP-5-A: メタ付与名を一本化（saveHistory と物理操作の両方で同じ値を使う）
  // GROUP-114：「ファイル名から情報を取得」モード ON 時は、元ファイル名に既にメタが
  // 埋め込まれている前提のため通常のメタ付与をスキップ（二重付与の回避）。元名のまま使う。
  const fnameSettings = await browser.storage.local.get(["filenameIncludeTag", "filenameIncludeSubtag", "filenameIncludeAuthor"]);
  const effectiveFilename = _extFromFilename
    ? cur.fileName
    : _extB1BuildFilenameWithMeta(cur.fileName, tags, subTags, authors, {
        filenameIncludeTag:    !!fnameSettings.filenameIncludeTag,
        filenameIncludeSubtag: !!fnameSettings.filenameIncludeSubtag,
        filenameIncludeAuthor: !!fnameSettings.filenameIncludeAuthor,
      });
  const metaChanged = (effectiveFilename !== cur.fileName);

  // v1.24.0 GROUP-5-A: 物理的同一フォルダ判定
  const srcDir = _extDirname(cur.filePath);
  const physicallySameFolder = !_extB1CopyToDest || _extB1IsSameFolder(srcDir, savePath);

  // 状態反映 + 次画像へ即遷移（user 体感最大化）
  session.updatedAt = new Date().toISOString();
  _extRenderSessionsList();
  _extB1AdvanceCursorInFiltered(session);
  await _extB1LoadCurrent();

  // 背後で保存処理（await しない＝UI は即遷移。GROUP-147 P2：チェーンへ直列投入し自己並走を排除）
  // closure で cur 参照を保持（cursor 進行後も targetCur は元 entry を指し続ける）
  _extB1SaveChain = _extB1SaveChain.then(async () => {
    const targetCur = cur;
    const _failWith = async (msg) => {
      targetCur.status = "save-failed";
      targetCur.lastError = msg;
      showStatus(`⚠️ 「${targetCur.fileName}」${msg}`, true);
      _extRenderSessionsList();
      try { await browser.storage.local.set({ extImportSessions: _extSessions }); } catch (_) { /* 失敗時の保存失敗は無視 */ }
    };

    // 1. リネーム（同一フォルダ × メタ付与 ON のみ）— 失敗時は save-failed
    if (physicallySameFolder && metaChanged) {
      const newPath = `${srcDir}\\${effectiveFilename}`;
      let renameRes;
      try {
        renameRes = await browser.runtime.sendMessage({
          type:    "RENAME_FILE",
          srcPath: targetCur.filePath,
          dstPath: newPath,
        });
      } catch (e) {
        await _failWith(`リネーム送信エラー: ${e.message || ""}`);
        return;
      }
      if (!renameRes?.ok) {
        await _failWith(`リネーム失敗: ${renameRes?.error || "不明"}`);
        return;
      }
      targetCur.filePath = renameRes.savedPath || newPath;
      targetCur.fileName = effectiveFilename;
    }

    // 2. サムネ生成 + IDB 書込（失敗は既存通り無視、thumbId は null のまま続行）
    let thumbId = null;
    try {
      const res = await browser.runtime.sendMessage({
        type:  "GENERATE_THUMBS_BATCH",
        paths: [targetCur.filePath],
      });
      const b64 = res?.thumbs?.[targetCur.filePath];
      if (b64) {
        thumbId = crypto.randomUUID();
        const mime = res?.thumbMimes?.[targetCur.filePath] || "image/jpeg";
        await browser.runtime.sendMessage({
          type:   "IMPORT_IDB_THUMBS",
          thumbs: [{ id: thumbId, dataUrl: `data:${mime};base64,${b64}` }],
        });
      }
    } catch (_) { /* サムネ失敗は無視 */ }

    // 3. saveHistory + globalTags/Authors + recent + tagDestinations 更新
    const entry = {
      id:         crypto.randomUUID(),
      savedAt:    targetCur.mtime || new Date().toISOString(),
      imageUrl:   "",
      pageUrl:    "",
      savePaths:  [savePath],
      filename:   effectiveFilename,
      tags:       allTags,
      authors:    allAuthors,
      thumbId:    thumbId,
      source:     "external_import",
    };

    try {
      // GROUP-147 P2：saveHistory の全読み→全置換をやめ差分 put 化（下記）。全読みも不要になった。
      const stored = await browser.storage.local.get(["globalTags", "globalAuthors", "recentTags", "recentSubTags", "recentAuthors"]);
      const gTagSet    = new Set([...(stored.globalTags    || []), ...allTags]);
      const gAuthorSet = new Set([...(stored.globalAuthors || []), ...allAuthors]);

      // GROUP-114（Q-114-1）：ON 時は入力タグを無視するため、recent も実際に付与した値（ファイル名由来）で更新
      const _recentMain = _extFromFilename ? allTags    : tags;
      const _recentSub  = _extFromFilename ? []         : subTags;
      const _recentAuth = _extFromFilename ? allAuthors : authors;
      const recentTags    = [..._recentMain, ...(stored.recentTags    || [])].filter((v, i, a) => a.indexOf(v) === i).slice(0, 100);
      const recentSubTags = [..._recentSub,  ...(stored.recentSubTags || [])].filter((v, i, a) => a.indexOf(v) === i).slice(0, 20);
      const recentAuthors = [..._recentAuth, ...(stored.recentAuthors || [])].filter((v, i, a) => a.indexOf(v) === i).slice(0, 20);

      // GROUP-114（Q-114-1）：モード ON（復旧）時は、復元タグを大元フォルダに保存先関連付けしない
      if (!_extFromFilename) {
        for (const t of tags) {
          if (!tagDestinations[t]) tagDestinations[t] = [];
          if (!tagDestinations[t].some(d => d.path === savePath)) {
            tagDestinations[t].push({ id: crypto.randomUUID(), path: savePath, label: "" });
          }
        }
      }

      // GROUP-147 P2：saveHistory は entry 単位の差分 put（clear+putAll の全置換をやめる。
      // 並行して走る保存があっても他 entry を巻き込んで消さない）
      await _patchSaveHistory({ put: [entry] });
      await browser.storage.local.set({
        globalTags:    [...gTagSet],
        globalAuthors: [...gAuthorSet],
        recentTags, recentSubTags, recentAuthors,
        tagDestinations,
      });
      _historyData  = [...(_historyData || []), entry]
        .sort((a, b) => new Date(b.savedAt) - new Date(a.savedAt));
      globalTags    = [...gTagSet];
      globalAuthors = [...gAuthorSet];
    } catch (e) {
      await _failWith(`保存履歴 書込失敗: ${e.message || ""}`);
      return;
    }

    // 4. queue を更新（saveHistory 書込成功で done 確定）
    targetCur.status  = "done";
    targetCur.entryId = entry.id;
    targetCur.thumbId = thumbId;
    delete targetCur.lastError;
    session.updatedAt = new Date().toISOString();
    try { await browser.storage.local.set({ extImportSessions: _extSessions }); } catch (_) { /* 既存と同様、失敗は無視 */ }
    _extRenderSessionsList();

    // 5. ファイルコピー（別フォルダのみ、既存仕様：失敗時は警告のみ、saveHistory は維持）
    if (_extB1CopyToDest && !physicallySameFolder) {
      try {
        const copyRes = await browser.runtime.sendMessage({
          type:    "COPY_LOCAL_FILE",
          srcPath: targetCur.filePath,
          dstDir:  savePath,
          filename: effectiveFilename,
          tags, subTags, authors,
        });
        if (!copyRes?.ok) {
          showStatus(`⚠️ 「${targetCur.fileName}」保存は成功、コピー失敗: ${copyRes?.error || "不明"}`, true);
        }
      } catch (e) {
        showStatus(`⚠️ 「${targetCur.fileName}」保存は成功、コピー送信エラー: ${e.message || ""}`, true);
      }
    }
  }).catch((e) => {
    // GROUP-147 P2：想定外例外でチェーンが切れて以後の保存が滞留しないための保険
    // （本体のエラーは _failWith で処理済み、ここに来るのは想定外のみ）
    console.error("[外部取込 1枚ずつ] 保存チェーン想定外例外", e);
  });
}

// ---------- v1.23.0: GROUP-4 絞り込み / GROUP-1-a1 ナビ ヘルパー ----------

/** 絞り込み UI の現在値を読み取る */
function _extB1ReadFilterFromUI() {
  const rd = (id) => !!document.getElementById(id)?.checked;
  return {
    done:    rd("ext-b1-flt-done"),
    skipped: rd("ext-b1-flt-skipped"),
    pending: rd("ext-b1-flt-pending"),
  };
}

/** セッションの絞り込み設定を UI に反映（チェック状態） */
function _extB1ApplyFilterToUI(filter) {
  const f = filter || _EXT_B1_FILTER_DEFAULT;
  const setChk = (id, on) => { const el = document.getElementById(id); if (el) el.checked = !!on; };
  setChk("ext-b1-flt-done",    f.done);
  setChk("ext-b1-flt-skipped", f.skipped);
  setChk("ext-b1-flt-pending", f.pending);
  // 「選択中」であることを背景色で強調
  const decorate = (id, color, on) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.style.background = on ? _hexToTint(color) : "";
  };
  decorate("ext-b1-flt-done-lbl",    _EXT_STATUS_COLOR.done,    f.done);
  decorate("ext-b1-flt-skipped-lbl", _EXT_STATUS_COLOR.skipped, f.skipped);
  decorate("ext-b1-flt-pending-lbl", _EXT_STATUS_COLOR.pending, f.pending);
}

/** ステータス色を淡い背景色に変換（簡易: 15% 透過相当） */
function _hexToTint(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  if (!m) return "";
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 0xff, g = (n >> 8) & 0xff, b = n & 0xff;
  // 15% の色 + 85% の白
  const mix = (c) => Math.round(c * 0.15 + 255 * 0.85);
  return `rgb(${mix(r)}, ${mix(g)}, ${mix(b)})`;
}

/** セッションの絞り込み設定を取得（未設定なら初期値） */
function _extB1GetFilter(session) {
  if (!session) return { ..._EXT_B1_FILTER_DEFAULT };
  if (!session.uiFilter) session.uiFilter = { ..._EXT_B1_FILTER_DEFAULT };
  return session.uiFilter;
}

/** queue の中で絞り込み条件に合致するインデックス配列を返す
 *  v1.46.28 GROUP-51-b1-optimistic（Q-51-1 = d）：pending フィルタは「未保存系」
 *  （pending / saving / save-failed）を全て表示する semantics に拡張
 */
function _extB1GetFilteredIndices(session) {
  if (!session) return [];
  const f = _extB1GetFilter(session);
  const out = [];
  session.queue.forEach((q, i) => {
    if (q.status === "done"    && f.done)    out.push(i);
    if (q.status === "skipped" && f.skipped) out.push(i);
    // pending フィルタは pending / saving / save-failed を全て含む（即遷移後の作業中も表示）
    if (f.pending && (q.status === "pending" || q.status === "saving" || q.status === "save-failed")) out.push(i);
  });
  return out;
}

/** cursor を絞り込み結果内に寄せる（範囲外なら最も近い後方、なければ前方） */
function _extB1AdjustCursorToFilter(session) {
  if (!session) return;
  const filtered = _extB1GetFilteredIndices(session);
  if (filtered.length === 0) return;
  if (filtered.includes(session.cursor)) return;
  // cursor 以上で最小の該当、それがなければ cursor 未満で最大の該当
  const next = filtered.find(i => i >= session.cursor);
  const prev = [...filtered].reverse().find(i => i < session.cursor);
  session.cursor = (next !== undefined) ? next : (prev !== undefined ? prev : filtered[0]);
}

/** ナビ: 絞り込み結果内で delta 分移動 */
async function _extB1NavMove(delta) {
  const session = _extActiveSession;
  if (!session) return;
  const filtered = _extB1GetFilteredIndices(session);
  if (filtered.length === 0) return;
  const len = filtered.length;
  const pos = filtered.indexOf(session.cursor);
  // v1.25.4: 前後ナビもループ構造（最後の次 → 先頭、先頭の前 → 最後）
  // 範囲外 cursor は、前進なら最後の次＝先頭、後退なら先頭の前＝最後 となるよう基準位置を選ぶ
  const basePos = pos >= 0 ? pos : (delta > 0 ? len - 1 : 0);
  const newPos = ((basePos + delta) % len + len) % len;
  session.cursor = filtered[newPos];
  session.updatedAt = new Date().toISOString();
  await browser.storage.local.set({ extImportSessions: _extSessions });
  await _extB1LoadCurrent();
}

/** ナビ: 番号ジャンプ（絞り込み結果内 1 オリジン） */
async function _extB1NavJump() {
  const session = _extActiveSession;
  if (!session) return;
  const filtered = _extB1GetFilteredIndices(session);
  if (filtered.length === 0) {
    showStatus("⚠️ 絞り込み結果が空です", true);
    return;
  }
  const cur = filtered.indexOf(session.cursor);
  const curPos = cur >= 0 ? (cur + 1) : 1;
  const input = prompt(`何枚目へジャンプ？（1 – ${filtered.length}、現在 ${curPos}）`, String(curPos));
  if (input === null) return;
  const n = parseInt(input, 10);
  if (!Number.isFinite(n) || n < 1 || n > filtered.length) {
    showStatus(`⚠️ 1 – ${filtered.length} の範囲で入力してください`, true);
    return;
  }
  session.cursor = filtered[n - 1];
  session.updatedAt = new Date().toISOString();
  await browser.storage.local.set({ extImportSessions: _extSessions });
  await _extB1LoadCurrent();
}

// v1.23.2: GROUP-7-a サムネ一覧ページング状態（1 ページ 100 件固定）
const _EXT_B1_THUMB_PAGE_SIZE = 100;
let _extB1ThumbsPage = 0;

/** サムネ一覧モーダルを開く（カーソルを含むページへ自動ジャンプ） */
async function _extB1OpenThumbsModal() {
  const session = _extActiveSession;
  if (!session) return;
  const filtered = _extB1GetFilteredIndices(session);
  const modal = document.getElementById("ext-b1-thumbs-modal");
  const grid  = document.getElementById("ext-b1-thumbs-grid");
  if (!modal || !grid) return;
  modal.style.display = "flex";

  // v1.24.0 GROUP-10-a: B-1(ア) DOM キャッシュのセッション整合チェック
  // セッションが切り替わっていれば qIdx が別物を指すためキャッシュクリア
  // 同一セッション内のモーダル再オープン時はキャッシュ維持で再フェッチを避ける
  const sessionKey = session.id || session.createdAt || "default";
  if (_extB1ThumbsCacheSessionKey !== sessionKey) {
    _extB1ThumbsCardCache.clear();
    grid.innerHTML = "";
    _extB1ThumbsCacheSessionKey = sessionKey;
  }

  // v1.23.2: カーソル（現在表示中の画像）が含まれるページへ初期フォーカス
  const cursorPos = filtered.indexOf(session.cursor);
  _extB1ThumbsPage = (cursorPos >= 0)
    ? Math.floor(cursorPos / _EXT_B1_THUMB_PAGE_SIZE)
    : 0;

  _extB1RenderThumbsPage(session, filtered);
}

/** v1.23.2: GROUP-7-a サムネ一覧の 1 ページ分を描画
 *  v1.24.0 GROUP-10-a: B-1(ア) 採用 — `innerHTML=""` を廃止し、`_extB1ThumbsCardCache` で
 *    qIdx → cardElement の DOM を保持。ページ送り時は display の切替のみ。
 *    遅延レスポンスが正しいカードの `img` に書き込まれるため、世代カウンタ不要。
 */
function _extB1RenderThumbsPage(session, filtered) {
  const grid    = document.getElementById("ext-b1-thumbs-grid");
  const cnt     = document.getElementById("ext-b1-thumbs-count");
  const info    = document.getElementById("ext-b1-thumbs-pageinfo");
  const btnPrev = document.getElementById("ext-b1-thumbs-prev");
  const btnNext = document.getElementById("ext-b1-thumbs-next");
  if (!grid) return;

  const total      = filtered.length;
  const pageSize   = _EXT_B1_THUMB_PAGE_SIZE;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  if (_extB1ThumbsPage >= totalPages) _extB1ThumbsPage = totalPages - 1;
  if (_extB1ThumbsPage < 0) _extB1ThumbsPage = 0;

  const page = _extB1ThumbsPage;
  const from = page * pageSize;
  const to   = Math.min(total, from + pageSize);

  if (cnt)  cnt.textContent  = `${total} / ${session.queue.length} 件 ｜ 表示 ${total === 0 ? 0 : from + 1}-${to}`;
  if (info) info.textContent = `${page + 1} / ${totalPages} ページ`;
  // v1.25.3: ページャーをループ構造化したため境界での disabled は無効化（0 件時のみ disabled）
  if (btnPrev) btnPrev.disabled = (totalPages <= 1);
  if (btnNext) btnNext.disabled = (totalPages <= 1);

  // v1.24.0 GROUP-10-a: 既存カードをすべて display:none（破棄せず保持）
  for (const card of _extB1ThumbsCardCache.values()) {
    card.style.display = "none";
  }
  // 空表示メッセージがあれば除去（残り続けるのを防ぐ）
  const emptyMsg = grid.querySelector(".ext-thumbs-empty");
  if (emptyMsg) emptyMsg.remove();

  if (total === 0) {
    const msg = document.createElement("div");
    msg.className = "ext-thumbs-empty";
    msg.style.cssText = "grid-column:1/-1;padding:30px;text-align:center;color:#888;";
    msg.textContent = "絞り込み結果が空です";
    grid.appendChild(msg);
    return;
  }

  // v1.24.0 GROUP-10-a: 当ページのカードを表示。キャッシュになければ生成して追加。
  // ステータス（完了/スキップ/残り）・カーソル枠・ファイル名は表示前に最新化する
  // （セッション中に保存されて status が変化、GROUP-5-A で filename が変わる等に対応）
  const pageItems = filtered.slice(from, to).map((qIdx) => ({ qIdx, q: session.queue[qIdx] }));
  pageItems.forEach(({ qIdx, q }) => {
    let card = _extB1ThumbsCardCache.get(qIdx);
    if (!card) {
      card = _extB1CreateThumbCard(session, qIdx, q);
      _extB1ThumbsCardCache.set(qIdx, card);
      grid.appendChild(card);
    } else {
      card.style.display = "";
      _extB1RefreshThumbCardStatus(card, session, qIdx, q);
    }
  });
}

/** v1.24.0 GROUP-10-a: サムネカード新規生成
 *  フェッチは `_extB1FireThumbFetch` 経由でセマフォ越し（GROUP-10-c、同時 5 件制限）
 */
function _extB1CreateThumbCard(session, qIdx, q) {
  const card = document.createElement("div");
  // ベースのレイアウト（枠色・カーソル枠は _extB1RefreshThumbCardStatus で上書き）
  card.style.cssText = "border:3px solid #ccc;border-radius:4px;padding:4px;cursor:pointer;background:#fff;display:flex;flex-direction:column;gap:3px;min-width:0;";

  const thumbWrap = document.createElement("div");
  thumbWrap.style.cssText = "width:100%;aspect-ratio:1/1;background:#222;border-radius:3px;overflow:hidden;display:flex;align-items:center;justify-content:center;position:relative;";
  const img = document.createElement("img");
  img.style.cssText = "max-width:100%;max-height:100%;object-fit:contain;";
  img.alt = q.fileName || "";
  thumbWrap.appendChild(img);

  // インデックスバッジ（固定）
  const idxBadge = document.createElement("div");
  idxBadge.style.cssText = "position:absolute;top:2px;left:2px;background:rgba(0,0,0,.6);color:#fff;font-size:10px;padding:1px 5px;border-radius:2px;";
  idxBadge.textContent = `#${qIdx + 1}`;
  thumbWrap.appendChild(idxBadge);

  // ステータスバッジ（色・文言は _extB1RefreshThumbCardStatus で更新）
  const statBadge = document.createElement("div");
  statBadge.className = "ext-thumb-stat";
  thumbWrap.appendChild(statBadge);

  card.appendChild(thumbWrap);

  const name = document.createElement("div");
  name.className = "ext-thumb-name";
  name.style.cssText = "font-size:10px;color:#333;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
  name.textContent = q.fileName || "";
  name.title = q.fileName || "";
  card.appendChild(name);

  card.addEventListener("click", async () => {
    document.getElementById("ext-b1-thumbs-modal").style.display = "none";
    session.cursor = qIdx;
    session.updatedAt = new Date().toISOString();
    await browser.storage.local.set({ extImportSessions: _extSessions });
    await _extB1LoadCurrent();
  });

  // 初期スタイル適用（ステータスバッジ・枠色・カーソル枠）
  _extB1RefreshThumbCardStatus(card, session, qIdx, q);

  // v1.23.2: GROUP-7-c GIF はアニメ付きサムネを使う
  // GENERATE_THUMBS_BATCH は background.js で
  // thumbChunkPaths（Python 一時ファイル）→ Base64 変換まで
  // 面倒を見る既存経路を流用。保存時サムネと同品質（600px アニメ GIF / quality=85 JPEG）。
  // v1.24.0 GROUP-10-c: セマフォで同時発射数を 5 に制限
  _extB1FireThumbFetch(img, q);

  return card;
}

/** v1.24.0 GROUP-10-a: カードのステータスバッジ色／枠色／カーソル枠／ファイル名を最新化
 *  キャッシュされたカード再表示時と、フェッチ未完了／失敗時の再発射に使う
 */
function _extB1RefreshThumbCardStatus(card, session, qIdx, q) {
  const color = _EXT_STATUS_COLOR[q.status] || _EXT_STATUS_COLOR.pending;
  card.style.borderColor = color;
  if (qIdx === session.cursor) {
    card.style.outline = "2px dashed #2c3e50";
    card.style.outlineOffset = "2px";
  } else {
    card.style.outline = "";
    card.style.outlineOffset = "";
  }
  const statBadge = card.querySelector(".ext-thumb-stat");
  if (statBadge) {
    statBadge.style.cssText = `position:absolute;bottom:2px;right:2px;background:${color};color:#fff;font-size:10px;padding:1px 5px;border-radius:2px;font-weight:600;`;
    // v1.46.28 GROUP-51-b1-optimistic：saving / save-failed のラベルを追加
    let _label = "残り";
    if (q.status === "done") _label = "完了";
    else if (q.status === "skipped") _label = "スキップ";
    else if (q.status === "saving") _label = "保存中";
    else if (q.status === "save-failed") _label = "保存失敗";
    statBadge.textContent = _label;
  }
  const nameEl = card.querySelector(".ext-thumb-name");
  if (nameEl) {
    // GROUP-5-A で RENAME 後に queue[i].fileName が更新されるためここで反映
    nameEl.textContent = q.fileName || "";
    nameEl.title = q.fileName || "";
  }
  // フェッチ未完了 or 失敗で img.src が空なら再発射（モーダル再オープン時のリカバリ）
  const img = card.querySelector("img");
  if (img && !img.src && !img.dataset.fetching) {
    _extB1FireThumbFetch(img, q);
  }
}

/** v1.24.0 GROUP-10-a / GROUP-10-c / v1.25.0 GROUP-7-b-save-reuse + b-modal-cache:
 *  サムネフェッチ発射（多段フォールバック + セマフォ越し）
 *
 *  呼び出し側は「カード img の src を埋める」という目的だけ持ち、どのソースから
 *  取得したかを意識しない（v1.25.0 の「一本化」方針。dataUrl キャッシュ Map は追加せず、
 *  v1.24.0 の DOM キャッシュ + 本関数の多段フォールバックで事足りる）。
 *
 *  フォールバック順：
 *    ① save-reuse：保存済みアイテム（`q.thumbId` あり）は既存 `thumbnails` IDB から取得
 *    ② ext-persist：外部取り込み用 `externalImportThumbs` IDB に過去取得済のサムネがあれば流用
 *    ③ Native fetch：①②いずれもヒットしなければ GENERATE_THUMBS_BATCH / READ_LOCAL_IMAGE_BASE64
 *      （セマフォで同時 5 件に制限、GROUP-10-c）
 *    ④ Native fetch 成功後 → ext-persist に put（Q3=A：モーダル閲覧時のみ蓄積）
 *
 *  img.dataset.fetching で多重発射防止（再発射経路での重複防止、GROUP-10-a）
 */
async function _extB1FireThumbFetch(img, q) {
  if (!img || img.dataset.fetching) return;
  img.dataset.fetching = "1";
  try {
    // ① save-reuse（GROUP-7-b-save-reuse）：q.thumbId あれば saveHistory 用 IDB から取得
    if (q.thumbId) {
      try {
        const r = await browser.runtime.sendMessage({
          type:    "GET_THUMB_DATA_URL",
          thumbId: q.thumbId,
        });
        if (r?.dataUrl) { img.src = r.dataUrl; return; }
      } catch (_) { /* 取得失敗時は次段へ */ }
    }

    // ② ext-persist（GROUP-7-b-ext-persist）：filePath キーで外部取り込み用 IDB を引く
    try {
      const r = await browser.runtime.sendMessage({
        type:     "GET_EXT_THUMB",
        filePath: q.filePath,
      });
      if (r?.ok && r.dataUrl) { img.src = r.dataUrl; return; }
    } catch (_) { /* 次段へ */ }

    // ③ Native fetch（セマフォ越し）：GIF は GENERATE_THUMBS_BATCH、非 GIF は READ_LOCAL_IMAGE_BASE64
    await _extB1SemaAcquire();
    let dataUrl = null;
    try {
      const lc = (q.filePath || "").toLowerCase();
      if (lc.endsWith(".gif")) {
        const r = await browser.runtime.sendMessage({
          type:  "GENERATE_THUMBS_BATCH",
          paths: [q.filePath],
        });
        const b64  = r?.thumbs?.[q.filePath];
        const mime = r?.thumbMimes?.[q.filePath] || "image/gif";
        if (b64) dataUrl = `data:${mime};base64,${b64}`;
      } else {
        const r = await browser.runtime.sendMessage({
          type:    "READ_LOCAL_IMAGE_BASE64",
          path:    q.filePath,
          maxSize: 180,
        });
        if (r?.ok && r.dataUrl) dataUrl = r.dataUrl;
      }
    } finally {
      _extB1SemaRelease();
    }

    if (!dataUrl) return;
    img.src = dataUrl;

    // ④ Q3=A: モーダル閲覧時の Native fetch 成功時のみ ext-persist に put
    // rootPath はキュー項目の sourceRoot（v1.22.0 以降、スキャン結果に付与）から解決。
    // v1.25.2: 1 枚ずつ形式の既存セッション（sourceRoot 未付与）は _extActiveSession.rootPath で
    // フォールバックし、ext-persist 永続化が空振りする問題を回避
    const rootPath = q.sourceRoot || (_extActiveSession && _extActiveSession.rootPath) || "";
    if (rootPath) {
      browser.runtime.sendMessage({
        type:     "SAVE_EXT_THUMB",
        filePath: q.filePath,
        dataUrl,
        rootPath,
      }).catch(() => { /* put 失敗は無視（描画は既に完了している） */ });
    }
  } catch (_) { /* 無視 */ }
  finally {
    delete img.dataset.fetching;
  }
}

// v1.23.3: GROUP-8-kbd ← / → キーナビゲーション用スロットル時刻（サムネ一覧モーダル時のみ適用）
let _extB1ThumbsKbdLastAt = 0;
const _EXT_B1_THUMBS_KBD_THROTTLE_MS = 250;

/**
 * v1.23.3: GROUP-8-kbd ← / → キーハンドラ
 *   - 1 枚ずつオーバーレイ表示中：_extB1NavMove(-1/+1) で前後画像
 *   - サムネ一覧モーダル表示中：250ms スロットルで前後ページ
 *   - IME 変換中／入力要素フォーカス中／フォルダピッカー開放中／セッション無しは無効
 */
function _extB1HandleArrowKey(event) {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  if (event.isComposing) return;
  if (!_extActiveSession) return;

  // オーバーレイ自体が表示されていなければ無効（他タブ表示中の誤爆防止）
  const overlay = document.getElementById("ext-b1-overlay");
  if (!overlay || overlay.style.display !== "flex") return;

  // フォルダピッカーが開いている間は無効
  const fp = document.getElementById("ext-b1-folder-picker");
  if (fp && fp.style.display === "flex") return;

  // 入力系要素にフォーカスがある場合は無効（チップ入力・検索欄など）
  const t = event.target;
  if (t && t instanceof HTMLElement) {
    const tag = (t.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (t.isContentEditable) return;
  }

  const delta = (event.key === "ArrowLeft") ? -1 : +1;

  // サムネ一覧モーダル表示中：前後ページ送り（スロットル 250ms）
  const thumbsModal = document.getElementById("ext-b1-thumbs-modal");
  if (thumbsModal && thumbsModal.style.display === "flex") {
    const now = Date.now();
    if (now - _extB1ThumbsKbdLastAt < _EXT_B1_THUMBS_KBD_THROTTLE_MS) {
      event.preventDefault();
      return;
    }
    _extB1ThumbsKbdLastAt = now;
    event.preventDefault();
    // v1.25.4: v1.23.3 の挙動に戻し、サムネ一覧モーダル中の ← / → でページ送りを行う
    // （v1.25.3 で誤って全面無効化していた。本来はスクロールイベント側のみ抑制）
    // ページャーはループ構造（v1.25.3 で実装済）と整合
    const filtered = _extB1GetFilteredIndices(_extActiveSession);
    const totalPages = Math.max(1, Math.ceil(filtered.length / _EXT_B1_THUMB_PAGE_SIZE));
    _extB1ThumbsPage = (_extB1ThumbsPage + delta + totalPages) % totalPages;
    _extB1RenderThumbsPage(_extActiveSession, filtered);
    return;
  }

  // 1 枚ずつオーバーレイ表示中：前後画像へ移動
  // （オーバーレイが閉じている間は `_extActiveSession === null` となるため、
  // セッション有＆他モーダル無しで到達した時点でオーバーレイ表示中と判定できる）
  event.preventDefault();
  _extB1NavMove(delta);
}

/** 進捗カウンタ・ナビ表示を更新（ステータス色統一） */
function _extB1RenderNavAndProgress(session) {
  if (!session) return;
  const total   = session.queue.length;
  const done    = session.queue.filter(q => q.status === "done").length;
  const skipped = session.queue.filter(q => q.status === "skipped").length;
  const pending = session.queue.filter(q => q.status === "pending").length;

  const prog = document.getElementById("ext-b1-progress");
  if (prog) {
    prog.innerHTML = "";
    const mk = (label, n, color) => {
      const span = document.createElement("span");
      span.innerHTML = `${label} <b style="color:${color};">${n}</b>`;
      span.style.color = "#555";
      return span;
    };
    prog.appendChild(mk("完了",    done,    _EXT_STATUS_COLOR.done));
    prog.appendChild(mk("スキップ", skipped, _EXT_STATUS_COLOR.skipped));
    prog.appendChild(mk("残り",    pending, _EXT_STATUS_COLOR.pending));
    const tot = document.createElement("span");
    tot.style.color = "#888";
    tot.textContent = `合計 ${total}`;
    prog.appendChild(tot);
  }

  // 絞り込み内での位置表示
  const filtered = _extB1GetFilteredIndices(session);
  const pos = filtered.indexOf(session.cursor);
  const posEl = document.getElementById("ext-b1-nav-pos");
  if (posEl) {
    if (filtered.length === 0) {
      posEl.textContent = "– / –";
      posEl.style.color = "#999";
    } else if (pos < 0) {
      posEl.textContent = `– / ${filtered.length}`;
      posEl.style.color = "#999";
    } else {
      posEl.textContent = `${pos + 1} / ${filtered.length}`;
      posEl.style.color = "#2c3e50";
    }
  }

  // ◀/▶ ボタンの有効化
  const prevBtn = document.getElementById("ext-b1-nav-prev");
  const nextBtn = document.getElementById("ext-b1-nav-next");
  if (prevBtn) prevBtn.disabled = filtered.length === 0 || (pos <= 0 && pos !== -1);
  if (nextBtn) nextBtn.disabled = filtered.length === 0 || (pos >= filtered.length - 1 && pos !== -1);
}

/** 絞り込み結果が空 / 非 pending 時の空表示 */
function _extB1RenderEmptyPreview(msg) {
  const imgEl  = document.getElementById("ext-b1-preview-img");
  const infoEl = document.getElementById("ext-b1-preview-info");
  if (imgEl)  imgEl.src = "";
  if (infoEl) infoEl.textContent = msg || "";
  ["ext-b1-filename", "ext-b1-filepath", "ext-b1-mtime"].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.textContent = "";
  });
}

/** ステータスに応じて「保存して次へ」「スキップ」を有効/無効化 */
function _extB1ApplyStatusReadonly(status) {
  const saveBtn = document.getElementById("ext-b1-save-next");
  const skipBtn = document.getElementById("ext-b1-skip");
  // v1.46.28 GROUP-51-b1-optimistic：
  //  - done / skipped / saving は readonly（saving は背後処理中、user 操作不可）
  //  - save-failed は再保存可能（editable）、pending と同等
  const readonly = (status === "done" || status === "skipped" || status === "saving");
  const _why = status === "done" ? "完了済み"
             : status === "skipped" ? "スキップ済み"
             : status === "saving" ? "保存処理中"
             : "";
  if (saveBtn) {
    saveBtn.disabled = readonly;
    saveBtn.title = readonly ? `${_why}のため保存できません` : (status === "save-failed" ? "前回の保存が失敗しました。再保存できます" : "");
  }
  if (skipBtn) {
    skipBtn.disabled = readonly;
    skipBtn.title = readonly ? `${_why}のため操作できません` : "";
  }
}

/** 次の絞り込み該当位置へカーソルを進める（cursor 後にいなければ先頭へ巻き戻し。すべて処理済みで終了判定は呼び出し元で） */
function _extB1AdvanceCursorInFiltered(session) {
  const filtered = _extB1GetFilteredIndices(session);
  if (filtered.length === 0) {
    session.cursor = session.queue.length;
    return;
  }
  // 現在 cursor より大きい最小の該当インデックスへ
  const next = filtered.find(i => i > session.cursor);
  if (next !== undefined) {
    session.cursor = next;
  } else {
    // 後方に該当なし → 先頭の該当へ巻き戻し（飛ばした pending を拾えるように）
    session.cursor = filtered[0];
  }
}

async function _extB1FinishSessionIfDone() {
  const session = _extActiveSession;
  if (!session) return;
  // v1.46.28 GROUP-51-b1-optimistic：pending / saving / save-failed のいずれかが残っていれば session-end しない
  // saving は背後処理中（待つべき）、save-failed は user の手動再保存またはスキップ待ち
  const _unfinished = session.queue.filter(q =>
    q.status === "pending" || q.status === "saving" || q.status === "save-failed"
  ).length;
  if (_unfinished > 0) return;

  const done    = session.queue.filter(q => q.status === "done").length;
  const skipped = session.queue.filter(q => q.status === "skipped").length;
  const total   = session.queue.length;

  // 完了ルートフォルダ履歴に追加（既存は上書き）
  // v1.43.0 GROUP-19 Phase D：folderListRef から mode / subfolders を引き継ぎ（Qu-Y5=A / Qu-Y6=A）
  const rootPathKey = session.rootPath;
  const _flRef = session.folderListRef;
  const _fl = _flRef ? _extFolderList.find(f => f.id === _flRef.folderListId) : null;
  const _recMode = _fl?.mode || "single";
  const _recSubfolders = _fl?.mode === "subfolders"
    ? (_fl.subfolders || []).map(s => ({ path: s.path }))
    : undefined;
  _extCompletedRoots = _extCompletedRoots.filter(r =>
    (r.rootPath || "").toLowerCase() !== rootPathKey.toLowerCase());
  _extCompletedRoots.unshift({
    rootPath:     rootPathKey,
    completedAt:  new Date().toISOString(),
    totalCount:   total,
    doneCount:    done,
    skippedCount: skipped,
    mode:         _recMode,
    ...(_recSubfolders ? { subfolders: _recSubfolders } : {}),
  });
  await browser.storage.local.set({ extImportCompletedRoots: _extCompletedRoots });

  // folderListRef があれば対応フォルダを done にマーク
  if (session.folderListRef?.folderListId) {
    const fl = _extFolderList.find(f => f.id === session.folderListRef.folderListId);
    if (fl) {
      if (fl.mode === "single") {
        fl.done = true;
      } else if (fl.mode === "subfolders" && session.folderListRef.subfolderPath) {
        const sub = fl.subfolders.find(s => s.path === session.folderListRef.subfolderPath);
        if (sub) sub.done = true;
        fl.done = fl.subfolders.every(s => s.done);
      }
      await _extFlSave();
    }
  }

  // オーバーレイを閉じる
  _extActiveSession = null;
  document.getElementById("ext-b1-overlay").style.display = "none";

  _extRenderSessionsList();
  _extRenderFolderList();
  _extRenderCompletedRoots();

  const msg = skipped > 0
    ? `✅ セッション完了: 取込 ${done} / スキップ ${skipped}（スキップ分はセッション一覧から再処理できます）`
    : `✅ セッション完了: ${done} 件を取り込みました`;
  showStatus(msg);
}

// ---------- b1 フォルダピッカー（簡易 tree-view） ----------

async function _extB1OpenFolderPicker() {
  const inp = document.getElementById("ext-b1-savepath");
  const cur = (inp?.value || "").trim();
  _extFpSelectedPath = cur || null;
  document.getElementById("ext-b1-folder-picker").style.display = "flex";
  await _extFpNavigate(cur || null);
}

async function _extFpNavigate(path) {
  _extFpCurrent = path;
  _extFpSelectedPath = path;
  const bc = document.getElementById("ext-b1-fp-breadcrumb");
  if (bc) bc.textContent = path || "（ドライブ一覧）";
  const listEl = document.getElementById("ext-b1-fp-list");
  if (listEl) listEl.innerHTML = "⏳ 取得中...";

  let res;
  try {
    res = await browser.runtime.sendMessage({ type: "LIST_DIR", path: path ?? null });
  } catch (e) {
    listEl.innerHTML = `<div style="color:#c0392b;">エラー: ${escHtml(e.message || "")}</div>`;
    return;
  }
  if (!res?.ok) {
    listEl.innerHTML = `<div style="color:#c0392b;">取得失敗: ${escHtml(res?.error || "")}</div>`;
    return;
  }
  listEl.innerHTML = "";

  // 親へ戻る
  if (path) {
    const up = document.createElement("div");
    up.style.cssText = "padding:5px 8px;cursor:pointer;border-radius:3px;font-size:12px;color:#555;";
    up.textContent = "↑ 親フォルダへ";
    up.onmouseover = () => up.style.background = "#f0f6ff";
    up.onmouseout  = () => up.style.background = "";
    up.addEventListener("click", () => {
      const parentPath = _extDirname(path);
      _extFpNavigate(parentPath || null);
    });
    listEl.appendChild(up);
  }

  const dirs = (res.entries || []).filter(e => e.isDir);
  for (const d of dirs) {
    const row = document.createElement("div");
    row.style.cssText = "padding:5px 8px;cursor:pointer;border-radius:3px;font-size:12px;color:#2c3e50;display:flex;align-items:center;gap:6px;";
    row.innerHTML = `<span>📁</span><span></span>`;
    row.children[1].textContent = d.name;
    row.onmouseover = () => row.style.background = "#f0f6ff";
    row.onmouseout  = () => row.style.background = "";
    row.addEventListener("click", () => {
      const sep = path && !path.endsWith("\\") && !path.endsWith("/") ? "\\" : "";
      const child = path ? (path + sep + d.name) : (d.name.endsWith(":") ? d.name + "\\" : d.name);
      _extFpNavigate(child);
    });
    listEl.appendChild(row);
  }

  if (dirs.length === 0) {
    const empty = document.createElement("div");
    empty.style.cssText = "padding:8px;color:#888;font-size:12px;";
    empty.textContent = "サブフォルダはありません。";
    listEl.appendChild(empty);
  }
}

async function _extFpMakeDir() {
  if (!_extFpCurrent) {
    showStatus("⚠️ ドライブ一覧では新規フォルダを作成できません", true);
    return;
  }
  const name = prompt("新規フォルダ名を入力してください");
  if (!name) return;
  const sep = _extFpCurrent && !_extFpCurrent.endsWith("\\") && !_extFpCurrent.endsWith("/") ? "\\" : "";
  const newPath = _extFpCurrent + sep + name;
  let res;
  try {
    res = await browser.runtime.sendMessage({
      type: "MKDIR", path: newPath, contextPath: _extFpCurrent,
    });
  } catch (e) {
    showStatus(`❌ 作成失敗: ${e.message || ""}`, true);
    return;
  }
  if (!res?.ok) {
    showStatus(`❌ 作成失敗: ${res?.error || ""}`, true);
    return;
  }
  showStatus(`✅ 作成しました: ${newPath}`);
  await _extFpNavigate(_extFpCurrent);
}

async function _extFpMakeTagDir() {
  if (!_extFpCurrent) {
    showStatus("⚠️ ドライブ一覧ではフォルダを作成できません", true);
    return;
  }
  if (_extB1MainTags.length === 0) {
    showStatus("⚠️ メインタグが入力されていません", true);
    return;
  }
  // GROUP-168：タグ名の禁止文字（/ \ 等）がパス区切りとして扱われないよう全角へ置換
  const name = BTSafeName.toSafeName(_extB1MainTags[0]);
  if (!name) {
    showStatus("⚠️ このタグ名ではフォルダを作成できません", true);
    return;
  }
  const sep = _extFpCurrent && !_extFpCurrent.endsWith("\\") && !_extFpCurrent.endsWith("/") ? "\\" : "";
  const newPath = _extFpCurrent + sep + name;
  let res;
  try {
    res = await browser.runtime.sendMessage({
      type: "MKDIR", path: newPath, contextPath: _extFpCurrent,
    });
  } catch (e) {
    showStatus(`❌ 作成失敗: ${e.message || ""}`, true);
    return;
  }
  if (!res?.ok) {
    showStatus(`❌ 作成失敗: ${res?.error || ""}`, true);
    return;
  }
  showStatus(`✅ 作成しました: ${newPath}`);
  await _extFpNavigate(_extFpCurrent);
}
