/**
 * ==============================================================================
 * 檔案名稱：app.js
 * 專案名稱：就學貸款 PDF 線上預檢與送件系統（方案 A - GitHub Pages 前端）
 * 說明：
 *    1. Google Identity Services 限定 @stust.edu.tw 網域登入與「系統開關」自動檢查。
 *    2. 瀏覽器本地呼叫 LoanPdfParser（PDF.js + 繁體中文 CMap）即時解析 3 份 PDF 與七大規則：
 *       - 不通過：當場詳列錯誤原因，並僅送 ~1 KB 純文字失敗摘要給 GAS 寫入「審查結果」分頁。
 *       - 全通過：始開放「確認正式送出」，向 GAS 領 5 分鐘 HMAC 票證後一次直傳 NAS 複驗。
 *    3. 高併發防錯：送出鈕防連點、Idempotency-Key、遇 NAS HTTP 429 採指數退避＋隨機抖動自動重試。
 *    4. 全程純 DOM API（createElement + textContent），零 .innerHTML 賦值防 XSS。
 * ==============================================================================
 */

// ==============================================================================
// 【部署前必填設定】請依 DEPLOYMENT_GUIDE.md 替換為實際環境網址與 Client ID
// ==============================================================================

/** @constant {string} GOOGLE_CLIENT_ID - Google Cloud OAuth 2.0 用戶端 ID */
const GOOGLE_CLIENT_ID = "419316334750-vtci353iutgd271057cqbi45d48v5ej6.apps.googleusercontent.com";

/** @constant {string} ALLOWED_DOMAIN - 僅允許登入之學校 Google Workspace 網域 */
const ALLOWED_DOMAIN = "stust.edu.tw";

/** @constant {string} GAS_WEB_APP_URL - 就貸自動化系統 GAS Web App 發布網址 (/exec) */
const GAS_WEB_APP_URL = "https://script.google.com/macros/s/AKfycbxca-L0Nwdb5IrfiJrU1PQ1MSZvoAHcJvxXNWNf1SQ350U_KJ8ZaEsgQKwmxCXcuTWPRg/exec";

/** @constant {string} NAS_SUBMIT_URL - NAS 方案 A 複驗與歸檔端點（經 Tailscale /api → Apache81 55080 → Gunicorn 55000） */
const NAS_SUBMIT_URL = "https://l101-nas.tailbf5fb.ts.net/api/submit_loan_verified";

/** @constant {number} MAX_FILE_SIZE_BYTES - 單一 PDF 檔案大小上限（10 MB） */
const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;

// 設定本機同源 PDF.js Worker 與繁體中文 CMap 路徑
if (window.pdfjsLib && window.pdfjsLib.GlobalWorkerOptions) {
  window.pdfjsLib.GlobalWorkerOptions.workerSrc = "vendor/pdfjs/pdf.worker.min.js";
}

const PDFJS_LOAD_OPTIONS = {
  cMapUrl: "vendor/pdfjs/cmaps/",
  cMapPacked: true,
  standardFontDataUrl: "vendor/pdfjs/standard_fonts/",
  disableFontFace: true
};

// ==============================================================================
// 記憶體執行狀態（不存 localStorage，避免共用電腦殘留個資）
// ==============================================================================
let currentIdToken = "";
let currentEmail = "";
let currentAccount = "";
let currentValidYear = "";
let currentValidSem = "";
let isSystemOpen = true;
let isLockedApproved = false;
let googleInitDone = false;
let precheckPassedSnapshot = null; // 儲存通過預檢之當次檔案與表單快照（選檔或欄位變更即作廢）
let isSubmitting = false;
let toastTimer = null;

const AMOUNT_DISPLAY_ITEMS = [
  "學雜費",
  "電腦及網路通訊使用費",
  "團體保險費",
  "書籍費",
  "實習費",
  "住宿費",
  "海外研修費",
  "生活費",
  "已享有學雜費減免",
  "行政院減免學雜費",
  "行政院補貼校內住宿費",
  "本學期撥款金額"
];


/**
 * 函式名稱：computeLocalValidSemester
 * 用途說明：依瀏覽器本地日期試算有效學年度與學期（僅供登入瞬間先行顯示，正式以 GAS 為準）。
 * 參數 (Parameters)：
 *    無
 * 回傳值 (Returns)：
 *    @returns {{year: string, sem: string, code: string}}
 */
function computeLocalValidSemester() {
  const now = new Date();
  const roc = now.getFullYear() - 1911;
  const m = now.getMonth() + 1;
  const d = now.getDate();
  if (m >= 8) return { year: String(roc), sem: "1", code: roc + "-1" };
  if (m === 1 && d <= 14) return { year: String(roc - 1), sem: "1", code: (roc - 1) + "-1" };
  return { year: String(roc - 1), sem: "2", code: (roc - 1) + "-2" };
}


/**
 * 函式名稱：callGasPost
 * 用途說明：以 text/plain POST JSON 呼叫 GAS doPost API（避開 CORS 預檢失敗）。
 * 參數 (Parameters)：
 *    @param {string} action - 動作名稱。
 *    @param {Object} [payload={}] - 附加參數物件。
 *    @param {boolean} [includeToken=true] - 是否附帶 id_token。
 * 回傳值 (Returns)：
 *    @returns {Promise<Object>} 解析後之 JSON 回應物件。
 */
async function callGasPost(action, payload, includeToken) {
  const body = Object.assign({ action: action }, payload || {});
  if (includeToken !== false) {
    body.id_token = currentIdToken;
  }
  const res = await fetch(GAS_WEB_APP_URL, {
    method: "POST",
    mode: "cors",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify(body)
  });
  if (!res.ok) throw new Error("GAS 伺服器連線失敗 (HTTP " + res.status + ")");
  const json = await res.json();
  if (json.status !== "ok") throw new Error(json.message || "後端回傳錯誤");
  return json;
}


/**
 * 函式名稱：formatPeriodHint
 * 用途說明：將系統開關之開放/關閉日期組成單行提示文字。
 * 參數 (Parameters)：
 *    @param {Object} sw - system_switch 物件。
 * 回傳值 (Returns)：
 *    @returns {string}
 */
function formatPeriodHint(sw) {
  if (!sw) return "";
  if (sw.open_date && sw.close_date) return "開放期間：" + sw.open_date + " ～ " + sw.close_date;
  if (sw.open_date) return "開放起始日：" + sw.open_date;
  if (sw.close_date) return "截止日期：" + sw.close_date;
  return "";
}


/**
 * 函式名稱：renderClosedView
 * 用途說明：當試算表「系統開關」分頁關閉時隱藏登入與主操作區並顯示公告訊息。
 * 參數 (Parameters)：
 *    @param {Object} sw - system_switch 物件。
 * 回傳值 (Returns)：
 *    @returns {void}
 */
function renderClosedView(sw) {
  isSystemOpen = false;
  document.getElementById("loginSection").style.display = "none";
  document.getElementById("appSection").style.display = "none";
  document.getElementById("systemClosedSection").style.display = "block";
  document.getElementById("closedMessageBox").textContent =
    (sw && sw.message) ? String(sw.message) : "目前非就學貸款線上送件開放期間。";

  const periodEl = document.getElementById("closedPeriodLabel");
  const pText = formatPeriodHint(sw);
  periodEl.textContent = pText;
  periodEl.style.display = pText ? "inline-block" : "none";
}


/**
 * 函式名稱：checkSystemSwitchStatus
 * 用途說明：頁面載入時免登入查詢系統開放狀態與當前有效學期。
 * 參數 (Parameters)：
 *    無
 * 回傳值 (Returns)：
 *    @returns {Promise<void>}
 */
async function checkSystemSwitchStatus() {
  const btn = document.getElementById("recheckSystemBtn");
  if (btn) btn.disabled = true;
  try {
    const json = await callGasPost("get_system_status", {}, false);
    currentValidYear = String(json.valid_year || "");
    currentValidSem = String(json.valid_semester || "");
    const sw = json.system_switch;
    if (sw && !sw.is_open) {
      renderClosedView(sw);
      return;
    }
    isSystemOpen = true;
    document.getElementById("systemClosedSection").style.display = "none";
    const openBanner = document.getElementById("openPeriodBanner");
    const pText = formatPeriodHint(sw);
    openBanner.textContent = pText;
    openBanner.style.display = pText ? "inline-block" : "none";
    if (!currentIdToken) {
      document.getElementById("loginSection").style.display = "block";
      initGoogleSignIn();
    }
  } catch (err) {
    showToast("無法確認系統開放狀態：" + err.message, "info");
    if (!currentIdToken) {
      document.getElementById("systemClosedSection").style.display = "none";
      document.getElementById("loginSection").style.display = "block";
      initGoogleSignIn();
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}


/**
 * 函式名稱：initGoogleSignIn
 * 用途說明：初始化 Google Identity Services (GIS) 按鈕。
 * 參數 (Parameters)：
 *    無
 * 回傳值 (Returns)：
 *    @returns {void}
 */
function initGoogleSignIn() {
  if (!isSystemOpen) return;
  if (!window.google || !window.google.accounts || !window.google.accounts.id) {
    setTimeout(initGoogleSignIn, 200);
    return;
  }
  if (!googleInitDone) {
    window.google.accounts.id.initialize({
      client_id: GOOGLE_CLIENT_ID,
      callback: handleCredentialResponse,
      hosted_domain: ALLOWED_DOMAIN,
      auto_select: false
    });
    googleInitDone = true;
  }
  const wrap = document.getElementById("googleBtnContainer");
  wrap.textContent = "";
  window.google.accounts.id.renderButton(wrap, {
    theme: "outline",
    size: "large",
    text: "signin_with",
    locale: "zh_TW",
    width: 280
  });
}


/**
 * 函式名稱：handleCredentialResponse
 * 用途說明：處理 Google 登入回傳之 ID Token，立即帶入學號與學期並向 GAS 讀取狀態。
 * 參數 (Parameters)：
 *    @param {Object} response - GIS 回調物件。
 * 回傳值 (Returns)：
 *    @returns {Promise<void>}
 */
async function handleCredentialResponse(response) {
  const errBox = document.getElementById("loginErrorBox");
  errBox.style.display = "none";
  try {
    const idToken = response && response.credential ? response.credential : "";
    if (!idToken) throw new Error("未取得 Google 登入憑證。");
    const payloadPart = idToken.split(".")[1] || "";
    const claims = JSON.parse(decodeURIComponent(escape(atob(payloadPart.replace(/-/g, "+").replace(/_/g, "/")))));
    const email = String(claims.email || "").toLowerCase();
    const hd = String(claims.hd || "").toLowerCase();
    if (hd !== ALLOWED_DOMAIN || !email.endsWith("@" + ALLOWED_DOMAIN)) {
      throw new Error("僅開放南臺科技大學 @stust.edu.tw 網域帳號登入。");
    }

    currentIdToken = idToken;
    currentEmail = email;
    currentAccount = email.split("@")[0].toUpperCase();

    const localSem = computeLocalValidSemester();
    currentValidYear = currentValidYear || localSem.year;
    currentValidSem = currentValidSem || localSem.sem;

    document.getElementById("loginSection").style.display = "none";
    document.getElementById("appSection").style.display = "block";
    document.getElementById("userEmailLabel").textContent = currentEmail;
    document.getElementById("studentId").value = currentAccount;
    document.getElementById("semesterBadge").textContent = localSem.code + " 學期";

    await loadStudentStatus();
  } catch (err) {
    currentIdToken = "";
    errBox.textContent = err.message || "登入失敗，請重試。";
    errBox.style.display = "block";
  }
}


/**
 * 函式名稱：loadStudentStatus
 * 用途說明：向 GAS 取得本學期審查狀態、是否已通過鎖定與歷史基本資料。
 * 參數 (Parameters)：
 *    無
 * 回傳值 (Returns)：
 *    @returns {Promise<void>}
 */
async function loadStudentStatus() {
  if (!currentIdToken) return;
  try {
    const data = await callGasPost("get_student_status");
    if (data.system_switch && !data.system_switch.is_open) {
      renderClosedView(data.system_switch);
      return;
    }
    currentValidYear = String(data.valid_year || currentValidYear);
    currentValidSem = String(data.valid_semester || currentValidSem);
    document.getElementById("semesterBadge").textContent = currentValidYear + "-" + currentValidSem + " 學期";
    document.getElementById("studentId").value = data.account || currentAccount;

    const lp = data.latest_profile || {};
    if (lp.system && !document.getElementById("educationSystem").value) {
      document.getElementById("educationSystem").value = lp.system;
    }
    if (lp.student_class && !document.getElementById("studentClass").value) {
      document.getElementById("studentClass").value = lp.student_class;
    }
    if (lp.name && !document.getElementById("studentName").value) {
      document.getElementById("studentName").value = lp.name;
    } else if (data.google_name && !document.getElementById("studentName").value) {
      document.getElementById("studentName").value = data.google_name;
    }
    // 自動帶入先前填寫且驗證通過之本人身分證號（避免重複輸入）
    if (lp.id_card && !document.getElementById("idCard").value) {
      document.getElementById("idCard").value = lp.id_card;
    }

    isLockedApproved = Boolean(data.is_locked);
    renderLatestStatus(data.current_term_result);
    applyLockState(isLockedApproved);
  } catch (err) {
    showToast("讀取本學期狀態失敗：" + err.message, "error");
  }
}


/**
 * 函式名稱：renderLatestStatus
 * 用途說明：安全顯示本學期最新審查紀錄與徽章。
 * 參數 (Parameters)：
 *    @param {Object|null} rec - current_term_result 物件。
 * 回傳值 (Returns)：
 *    @returns {void}
 */
function renderLatestStatus(rec) {
  const badge = document.getElementById("statusBadge");
  const meta = document.getElementById("lastReviewMeta");
  const box = document.getElementById("latestResultBox");
  if (!rec) {
    badge.textContent = "尚未送件";
    badge.className = "status-badge unsubmitted";
    meta.textContent = "尚無本學期送件紀錄";
    box.style.display = "none";
    return;
  }
  meta.textContent = "最新審核時間：" + (rec.review_time || "-") + "｜序號：" + (rec.serial_no || "-");
  if (rec.is_passed) {
    badge.textContent = "審查通過";
    badge.className = "status-badge pass";
  } else {
    badge.textContent = "未通過 / 待補正";
    badge.className = "status-badge fail";
  }
  box.textContent = rec.review_result || "";
  box.style.display = rec.review_result ? "block" : "none";
}


/**
 * 函式名稱：applyLockState
 * 用途說明：若本學期已審查通過，鎖定表單、選檔與操作按鈕防止誤重傳。
 * 參數 (Parameters)：
 *    @param {boolean} locked - true 代表鎖定。
 * 回傳值 (Returns)：
 *    @returns {void}
 */
function applyLockState(locked) {
  document.getElementById("lockedBanner").style.display = locked ? "block" : "none";
  const els = document.querySelectorAll("#loanForm input:not(#studentId), #loanForm select, #bankPdfInput, #confirmPdfInput, #maxLoanPdfInput, #runPrecheckBtn");
  els.forEach((el) => { el.disabled = locked; });
  if (locked) {
    document.getElementById("submitVerifiedBtn").disabled = true;
  }
}


/**
 * 函式名稱：signOut
 * 用途說明：清空記憶體憑證與表單並返回登入畫面。
 * 參數 (Parameters)：
 *    無
 * 回傳值 (Returns)：
 *    @returns {void}
 */
function signOut() {
  if (window.google && window.google.accounts && window.google.accounts.id) {
    window.google.accounts.id.disableAutoSelect();
  }
  currentIdToken = "";
  currentEmail = "";
  currentAccount = "";
  isLockedApproved = false;
  precheckPassedSnapshot = null;
  document.getElementById("loanForm").reset();
  document.getElementById("bankPdfInput").value = "";
  document.getElementById("confirmPdfInput").value = "";
  document.getElementById("maxLoanPdfInput").value = "";
  document.getElementById("precheckResultCard").style.display = "none";
  document.getElementById("finalSuccessCard").style.display = "none";
  document.getElementById("submitVerifiedBtn").disabled = true;
  document.getElementById("appSection").style.display = "none";
  if (isSystemOpen) {
    document.getElementById("loginSection").style.display = "block";
    initGoogleSignIn();
  } else {
    document.getElementById("systemClosedSection").style.display = "block";
  }
}


/**
 * 函式名稱：toggleIdCardVisibility
 * 用途說明：切換身分證號輸入欄顯示或隱藏遮罩。
 * 參數 (Parameters)：
 *    無
 * 回傳值 (Returns)：
 *    @returns {void}
 */
function toggleIdCardVisibility() {
  const inp = document.getElementById("idCard");
  const btn = document.querySelector(".btn-toggle-eye");
  if (inp.type === "password") {
    inp.type = "text";
    if (btn) btn.textContent = "隱藏";
  } else {
    inp.type = "password";
    if (btn) btn.textContent = "顯示";
  }
}


/**
 * 函式名稱：onPdfSelectionChanged
 * 用途說明：當學生更換任一份 PDF 檔案時，立即作廢前次預檢結果並鎖住「正式送出」按鈕，確保送出檔案與預檢一致。
 * 參數 (Parameters)：
 *    無
 * 回傳值 (Returns)：
 *    @returns {void}
 */
function onPdfSelectionChanged() {
  precheckPassedSnapshot = null;
  document.getElementById("submitVerifiedBtn").disabled = true;
  document.getElementById("finalSuccessCard").style.display = "none";
  const pairs = [
    ["bankPdfInput", "bankFileMeta"],
    ["confirmPdfInput", "confirmFileMeta"],
    ["maxLoanPdfInput", "maxLoanFileMeta"]
  ];
  pairs.forEach(([inpId, metaId]) => {
    const inp = document.getElementById(inpId);
    const meta = document.getElementById(metaId);
    if (inp.files && inp.files.length > 0) {
      const f = inp.files[0];
      const kb = (f.size / 1024).toFixed(1);
      meta.textContent = "已選取：" + f.name + "（" + kb + " KB）";
    } else {
      meta.textContent = "尚未選取檔案";
    }
  });
}


/**
 * 函式名稱：readFileAsUint8Array
 * 用途說明：將瀏覽器 File 物件讀入記憶體 Uint8Array 供 PDF.js 解析。
 * 參數 (Parameters)：
 *    @param {File} file - 使用者選取之 PDF 檔案。
 * 回傳值 (Returns)：
 *    @returns {Promise<Uint8Array>}
 */
async function readFileAsUint8Array(file) {
  const buf = await file.arrayBuffer();
  return new Uint8Array(buf);
}


/**
 * 函式名稱：handleLocalPrecheck
 * 用途說明：
 *    方案 A 核心：於瀏覽器本地端執行 PDF.js 解密、浮水印/核章防偽與七大規則檢查。
 *    - 若不通過：立即紅字顯示逐條錯誤，並於背景僅傳送 ~1 KB 純文字摘要給 GAS 記錄供承辦人追蹤（不傳 PDF）。
 *    - 若全數通過：解鎖「確認正式送出並歸檔」按鈕並保存快照。
 * 參數 (Parameters)：
 *    無
 * 回傳值 (Returns)：
 *    @returns {Promise<void>}
 */
async function handleLocalPrecheck() {
  if (isLockedApproved) {
    showToast("本學期已審查通過並鎖定。", "info");
    return;
  }
  if (!window.pdfjsLib || !window.LoanPdfParser) {
    showToast("PDF.js 元件尚未載入完成，請確認 vendor/pdfjs/ 已正確部署。", "error");
    return;
  }

  const formData = {
    system: document.getElementById("educationSystem").value.trim(),
    class: document.getElementById("studentClass").value.trim(),
    student_id: document.getElementById("studentId").value.trim().toUpperCase(),
    name: document.getElementById("studentName").value.trim(),
    id_card: document.getElementById("idCard").value.trim().toUpperCase(),
    phone: document.getElementById("phone").value.trim()
  };
  if (!formData.system || !formData.class || !formData.name || !formData.id_card || !formData.phone) {
    showToast("請先完整填寫步驟一所有基本資料欄位。", "error");
    return;
  }

  const bankFile = document.getElementById("bankPdfInput").files[0];
  const confirmFile = document.getElementById("confirmPdfInput").files[0];
  const maxFile = document.getElementById("maxLoanPdfInput").files[0];
  if (!bankFile || !confirmFile || !maxFile) {
    showToast("請選取全部 3 份 PDF 檔案後再執行預檢。", "error");
    return;
  }
  for (const [label, f] of [["臺銀對保單", bankFile], ["登錄確認單", confirmFile], ["可貸金額明細表", maxFile]]) {
    if (f.size === 0 || f.size > MAX_FILE_SIZE_BYTES) {
      showToast(label + " 檔案大小無效或超過 10 MB 上限。", "error");
      return;
    }
  }

  const btn = document.getElementById("runPrecheckBtn");
  const submitBtn = document.getElementById("submitVerifiedBtn");
  btn.disabled = true;
  btn.textContent = "本機解析檢查中...";
  submitBtn.disabled = true;
  precheckPassedSnapshot = null;

  try {
    const [bBytes, cBytes, mBytes] = await Promise.all([
      readFileAsUint8Array(bankFile),
      readFileAsUint8Array(confirmFile),
      readFileAsUint8Array(maxFile)
    ]);

    const [resBank, resConfirm, resMax] = await Promise.all([
      window.LoanPdfParser.parseLoanPdfBuffer(window.pdfjsLib, bBytes, "臺銀對保單", formData.id_card, PDFJS_LOAD_OPTIONS),
      window.LoanPdfParser.parseLoanPdfBuffer(window.pdfjsLib, cBytes, "已登錄確認單", formData.id_card, PDFJS_LOAD_OPTIONS),
      window.LoanPdfParser.parseLoanPdfBuffer(window.pdfjsLib, mBytes, "可貸金額明細表", formData.id_card, PDFJS_LOAD_OPTIONS)
    ]);

    const wmNote = resBank.watermark_note || "";
    const parseErrors = [];
    if (resBank.status !== "ok") parseErrors.push("【臺銀對保單】" + resBank.error);
    if (resConfirm.status !== "ok") parseErrors.push("【登錄確認單】" + resConfirm.error);
    if (resMax.status !== "ok") parseErrors.push("【可貸金額明細表】" + resMax.error);

    if (parseErrors.length > 0) {
      renderPrecheckFailure(parseErrors, null, resBank, resConfirm, resMax);
      reportPrecheckFailureToGas(formData, parseErrors, wmNote);
      showToast("本機預檢未通過，請依紅字提示更換正確檔案（本次未上傳 PDF）。", "error");
      return;
    }

    const ruleRes = window.LoanPdfParser.validateSevenRules(
      formData,
      resBank.extracted_data,
      resConfirm.extracted_data,
      resMax.extracted_data,
      currentValidYear,
      currentValidSem
    );

    renderPrecheckResult(ruleRes, resBank.extracted_data, resConfirm.extracted_data, resMax.extracted_data);

    if (!ruleRes.isPassed) {
      reportPrecheckFailureToGas(formData, ruleRes.errors, wmNote);
      showToast("本機預檢攔截 " + ruleRes.errors.length + " 項不符，請修正後再重新預檢。", "error");
      return;
    }

    precheckPassedSnapshot = {
      formData: formData,
      bankFile: bankFile,
      confirmFile: confirmFile,
      maxFile: maxFile
    };
    submitBtn.disabled = false;
    showToast("七大規則本機預檢全數通過！請點擊「確認正式送出並歸檔」。", "success");
  } catch (err) {
    showToast("本機解析異常：" + err.message, "error");
  } finally {
    btn.disabled = isLockedApproved;
    btn.textContent = "🔍 立即本機預檢（檢查七大規則）";
  }
}


/**
 * 函式名稱：reportPrecheckFailureToGas
 * 用途說明：
 *    當本機預檢失敗時，非同步傳送約 1 KB 純文字錯誤摘要給 GAS 記錄於「審查結果」分頁，
 *    完全不傳送 PDF 檔案，兼顧極省頻寬與承辦人員追蹤需求。
 * 參數 (Parameters)：
 *    @param {Object} formData - 基本資料物件。
 *    @param {Array<string>} errors - 錯誤訊息陣列。
 *    @param {string} [watermarkNote=""] - 浮水印介於 7~9 次時需於 Google Sheets 標註之提醒字串。
 * 回傳值 (Returns)：
 *    @returns {void}
 */
function reportPrecheckFailureToGas(formData, errors, watermarkNote) {
  callGasPost("log_client_precheck_failure", {
    system: formData.system,
    student_class: formData.class,
    student_name: formData.name,
    id_card: formData.id_card,
    errors: errors,
    watermark_note: watermarkNote || ""
  }).catch(function () {
    // 失敗紀錄屬輔助追蹤，若網路抖動不中斷學生修正體驗
  });
}


/**
 * 函式名稱：renderPrecheckFailure
 * 用途說明：渲染單據解析失敗（如密碼錯誤、浮水印不足、缺核章）明細（零 .innerHTML）。
 * 參數 (Parameters)：
 *    @param {Array<string>} parseErrors - 失敗說明陣列。
 *回傳值 (Returns)：
 *    @returns {void}
 */
function renderPrecheckFailure(parseErrors) {
  const card = document.getElementById("precheckResultCard");
  const badge = document.getElementById("precheckBadge");
  const headline = document.getElementById("precheckHeadline");
  const list = document.getElementById("ruleChecklist");
  document.getElementById("amountCompareWrap").style.display = "none";

  card.style.display = "block";
  headline.textContent = "本機檔案檢查未通過（尚未上傳至 NAS）";
  badge.textContent = "檔案異常";
  badge.className = "status-badge fail";
  list.textContent = "";

  const box = document.createElement("div");
  box.className = "rule-item fail";
  const title = document.createElement("strong");
  title.textContent = "✕ PDF 檔案防偽或解密檢查失敗";
  const ul = document.createElement("ul");
  ul.className = "rule-err-list";
  parseErrors.forEach((msg) => {
    const li = document.createElement("li");
    li.textContent = msg;
    ul.appendChild(li);
  });
  box.appendChild(title);
  box.appendChild(ul);
  list.appendChild(box);
}


/**
 * 函式名稱：renderPrecheckResult
 * 用途說明：渲染七大規則逐條綠燈/紅燈清單及三份單據金額對照表（純 DOM API）。
 * 參數 (Parameters)：
 *    @param {Object} ruleRes - validateSevenRules 回傳物件。
 *    @param {Object} dBank - 對保單欄位物件。
 *    @param {Object} dConfirm - 確認單欄位物件。
 *    @param {Object} dMax - 明細表欄位物件。
 * 回傳值 (Returns)：
 *    @returns {void}
 */
function renderPrecheckResult(ruleRes, dBank, dConfirm, dMax) {
  const card = document.getElementById("precheckResultCard");
  const badge = document.getElementById("precheckBadge");
  const headline = document.getElementById("precheckHeadline");
  const list = document.getElementById("ruleChecklist");

  card.style.display = "block";
  if (ruleRes.isPassed) {
    headline.textContent = "本機七大規則預檢全數通過！";
    badge.textContent = "預檢通過";
    badge.className = "status-badge pass";
  } else {
    headline.textContent = "本機七大規則預檢未通過（已攔截，未上傳 PDF）";
    badge.textContent = "未通過 (" + ruleRes.errors.length + " 項)";
    badge.className = "status-badge fail";
  }

  list.textContent = "";
  (ruleRes.ruleDetails || []).forEach((rd) => {
    const div = document.createElement("div");
    div.className = "rule-item " + (rd.ok ? "ok" : "fail");
    const strong = document.createElement("strong");
    strong.textContent = (rd.ok ? "✓ " : "✕ ") + "規則 " + rd.no + "：" + rd.title;
    div.appendChild(strong);
    if (!rd.ok && rd.errors.length > 0) {
      const ul = document.createElement("ul");
      ul.className = "rule-err-list";
      rd.errors.forEach((e) => {
        const li = document.createElement("li");
        li.textContent = e;
        ul.appendChild(li);
      });
      div.appendChild(ul);
    }
    list.appendChild(div);
  });

  // 渲染三份單據金額對照表
  const tbody = document.getElementById("amountCompareBody");
  tbody.textContent = "";
  AMOUNT_DISPLAY_ITEMS.forEach((item) => {
    const bVal = window.LoanPdfParser.parseAmount(dBank[item]);
    const cVal = window.LoanPdfParser.parseAmount(dConfirm[item]);
    const mVal = (item === "生活費" || item === "本學期撥款金額") ? null : window.LoanPdfParser.parseAmount(dMax[item]);
    const tr = document.createElement("tr");
    const hasMismatch = (bVal !== cVal) || (mVal !== null && item.indexOf("減免") === -1 && item.indexOf("補貼") === -1 && bVal > mVal) || (mVal !== null && (item.indexOf("減免") !== -1 || item.indexOf("補貼") !== -1) && bVal !== mVal);
    if (hasMismatch) tr.className = "row-mismatch";

    const tdName = document.createElement("td");
    tdName.textContent = item;
    const tdB = document.createElement("td");
    tdB.textContent = bVal.toLocaleString("zh-TW");
    const tdC = document.createElement("td");
    tdC.textContent = cVal.toLocaleString("zh-TW");
    const tdM = document.createElement("td");
    tdM.textContent = mVal === null ? "—" : mVal.toLocaleString("zh-TW");

    tr.appendChild(tdName);
    tr.appendChild(tdB);
    tr.appendChild(tdC);
    tr.appendChild(tdM);
    tbody.appendChild(tr);
  });
  document.getElementById("amountCompareWrap").style.display = "block";
}


/**
 * 函式名稱：sleepMs
 * 用途說明：非同步延遲指定毫秒（供 HTTP 429 排隊退避重試使用）。
 * 參數 (Parameters)：
 *    @param {number} ms - 延遲毫秒數。
 * 回傳值 (Returns)：
 *    @returns {Promise<void>}
 */
function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}


/**
 * 函式名稱：handleVerifiedSubmit
 * 用途說明：
 *    當本地預檢全數通過後，執行兩段式正式送件：
 *    1. 向 GAS 申請 5 分鐘效期之 HMAC-SHA256 上傳票證。
 *    2. 以 multipart/form-data 一次送出 3 份 PDF 至 NAS /api/submit_loan_verified 複驗與歸檔。
 *    3. 若遇 HTTP 429（尖峰併發額滿），自動採用指數退避＋隨機抖動重試最多 3 次。
 * 參數 (Parameters)：
 *    無
 * 回傳值 (Returns)：
 *    @returns {Promise<void>}
 */
async function handleVerifiedSubmit() {
  if (isSubmitting || isLockedApproved) return;
  if (!precheckPassedSnapshot) {
    showToast("請先完成本機預檢且七大規則全數通過。", "error");
    return;
  }

  const submitBtn = document.getElementById("submitVerifiedBtn");
  const queueBanner = document.getElementById("submitQueueBanner");
  const snap = precheckPassedSnapshot;
  isSubmitting = true;
  submitBtn.disabled = true;
  submitBtn.textContent = "驗證並上傳 NAS 中...";
  queueBanner.style.display = "none";

  try {
    const ticketRes = await callGasPost("issue_loan_upload_ticket", {
      student_name: snap.formData.name
    });

    const idempotencyKey = currentAccount + "-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
    let finalJson = null;
    let finalOk = false;

    for (let attempt = 0; attempt <= 3; attempt++) {
      const fd = new FormData();
      fd.append("ticket_b64", ticketRes.ticket_b64);
      fd.append("signature", ticketRes.signature);
      fd.append("system", snap.formData.system);
      fd.append("student_class", snap.formData.class);
      fd.append("student_name", snap.formData.name);
      fd.append("id_card", snap.formData.id_card);
      fd.append("phone", snap.formData.phone);
      fd.append("bank_pdf", snap.bankFile);
      fd.append("confirm_pdf", snap.confirmFile);
      fd.append("max_loan_pdf", snap.maxFile);

      const res = await fetch(NAS_SUBMIT_URL, {
        method: "POST",
        mode: "cors",
        headers: { "Idempotency-Key": idempotencyKey },
        body: fd
      });

      if (res.status === 429 && attempt < 3) {
        const retryAfterSec = parseInt(res.headers.get("Retry-After") || "3", 10) || 3;
        const waitMs = Math.round((retryAfterSec * Math.pow(1.6, attempt) + Math.random() * 1.5) * 1000);
        queueBanner.textContent = "⏳ 目前同時送件人數較多，系統將於 " + (waitMs / 1000).toFixed(1) + " 秒後自動排隊重試（第 " + (attempt + 1) + "/3 次）...";
        queueBanner.style.display = "block";
        await sleepMs(waitMs);
        continue;
      }

      finalJson = await res.json();
      finalOk = res.ok && finalJson && finalJson.status === "success";
      break;
    }

    queueBanner.style.display = "none";
    if (!finalOk) {
      throw new Error((finalJson && finalJson.message) || "NAS 複驗或歸檔失敗，請稍後再試。");
    }

    const successCard = document.getElementById("finalSuccessCard");
    document.getElementById("finalSuccessDetail").textContent =
      "審核序號：" + (finalJson.serial_no || "已完成歸檔") + "\n" +
      "歸檔學期：" + (finalJson.semester_folder || "-") + "\n" +
      "歸檔檔案：" + (finalJson.saved_filename || "臺銀對保單") + "\n" +
      "統一班級：" + (finalJson.unified_class || snap.formData.class) + "\n\n" +
      (finalJson.message || "各項文件金額與身分資料核對無誤，後續如有問題會發 E-Mail 通知，請勿重複繳交紙本。");
    successCard.style.display = "block";
    showToast("就學貸款資料已正式複驗通過並歸檔！", "success");
    precheckPassedSnapshot = null;
    await loadStudentStatus();
  } catch (err) {
    queueBanner.style.display = "none";
    showToast("送出失敗：" + err.message, "error");
    submitBtn.disabled = !precheckPassedSnapshot || isLockedApproved;
  } finally {
    isSubmitting = false;
    submitBtn.textContent = "🚀 確認正式送出並歸檔";
  }
}


/**
 * 函式名稱：showToast
 * 用途說明：顯示暫時性浮動狀態通知。
 * 參數 (Parameters)：
 *    @param {string} msg - 訊息文字。
 *    @param {"success"|"error"|"info"} [type="info"] - 樣式類型。
 * 回傳值 (Returns)：
 *    @returns {void}
 */
function showToast(msg, type) {
  const toast = document.getElementById("toast");
  toast.textContent = msg;
  toast.className = "toast show " + (type || "info");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 4200);
}


// 基本資料任一欄變動時亦作廢前次預檢快照，避免預檢後修改欄位卻直接送出
window.addEventListener("DOMContentLoaded", () => {
  checkSystemSwitchStatus();
  document.querySelectorAll("#loanForm input, #loanForm select").forEach((el) => {
    el.addEventListener("input", () => {
      if (precheckPassedSnapshot) {
        precheckPassedSnapshot = null;
        document.getElementById("submitVerifiedBtn").disabled = true;
      }
    });
  });
});
