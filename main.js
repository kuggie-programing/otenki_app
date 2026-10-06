
/* ログイン処理は、通知・天気・オフライン準備の成功に依存しない。 */
let authEpoch = 0;
let authBusy = false;
let rememberLogin = false;
let pushBannerTimer = null;
const activeApiControllers = new Set();
let leafletLoadPromise = null;
const LEAFLET_CSS_URL = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css";
const LEAFLET_JS_URL = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js";
function ensureLeafletLoaded() {
    if (typeof L !== "undefined") return Promise.resolve(true);
    if (leafletLoadPromise) return leafletLoadPromise;
    leafletLoadPromise = new Promise(resolve => {
        if (!document.querySelector('link[data-app-leaflet="css"]')) {
            const link = document.createElement("link");
            link.rel = "stylesheet";
            link.href = LEAFLET_CSS_URL;
            link.crossOrigin = "";
            link.dataset.appLeaflet = "css";
            document.head.appendChild(link);
        }
        let script = document.querySelector('script[data-app-leaflet="js"]');
        if (!script) {
            script = document.createElement("script");
            script.src = LEAFLET_JS_URL;
            script.crossOrigin = "";
            script.dataset.appLeaflet = "js";
            document.head.appendChild(script);
        }
        const finish = ok => {
            if (!ok) {
                leafletLoadPromise = null;
                try { script.remove(); } catch {}
            }
            resolve(Boolean(ok && typeof L !== "undefined"));
        };
        if (typeof L !== "undefined") return finish(true);
        script.addEventListener("load", () => finish(true), { once:true });
        script.addEventListener("error", () => finish(false), { once:true });
    });
    return leafletLoadPromise;
}
function storageRead(key) { try { return localStorage.getItem(key); } catch { return null; } }
function storageWrite(key,value) { try { localStorage.setItem(key,value); return true; } catch { return false; } }
function storageDelete(key) { try { localStorage.removeItem(key); return true; } catch { return false; } }
function durableBackupKey(key) { return `${key}:backup`; }
function durableStorageWrite(key, value) {
    // 重要な端末データは本体と予備の2か所へ同期保存する。
    // ログアウト操作を保存トリガーにしない。
    const mainOK = storageWrite(key, value);
    const backupOK = storageWrite(durableBackupKey(key), value);
    return mainOK || backupOK;
}
function durableStorageDelete(key) {
    // 意図して消す時は本体と予備を同時に消し、古い下書きが復活しないようにする。
    const mainOK = storageDelete(key);
    const backupOK = storageDelete(durableBackupKey(key));
    return mainOK && backupOK;
}
function durableStorageRead(key) {
    const primary = storageRead(key);
    if (primary !== null) return { value: primary, fromBackup: false };
    const backup = storageRead(durableBackupKey(key));
    if (backup !== null) {
        storageWrite(key, backup);
        return { value: backup, fromBackup: true };
    }
    return { value: null, fromBackup: false };
}
function durableJsonRead(key, validate) {
    const candidates = [
        {value: storageRead(key), fromBackup:false},
        {value: storageRead(durableBackupKey(key)), fromBackup:true}
    ];
    let sawStoredValue = false;
    for (const candidate of candidates) {
        if (candidate.value === null) continue;
        sawStoredValue = true;
        try {
            const parsed = JSON.parse(candidate.value);
            if (!validate || validate(parsed)) {
                if (candidate.fromBackup) storageWrite(key, candidate.value);
                return { value: parsed, raw: candidate.value, fromBackup: candidate.fromBackup };
            }
        } catch {}
    }
    if (sawStoredValue) throw new Error("InvalidDurableStorage");
    return { value: null, raw: null, fromBackup: false };
}
function encodeSecurityKey(value) {
    return btoa(Array.from(new TextEncoder().encode(value), x=>String.fromCharCode(x)).join(""));
}
function normalizeSecurityKeyForClient(value) {
    // サーバー側 normalize_key と同じ考え方で前後の空白/BOMだけ除去する。
    // 大文字小文字・全角半角は勝手に変換しない。
    return String(value ?? "").trim().replace(/^\uFEFF+|\uFEFF+$/g, "").trim();
}
function safeAfterLogin(label, fn) {
    try { return fn(); }
    catch (error) {
        console.error(`ログイン後の${label}:`, error?.name || "Error");
        return undefined;
    }
}
async function verifyRegisteredLogin(securityKey, expectedUserId) {
    // 登録直後に、同じキーで本当にログインできることまで確認する。
    const loginResult = await apiRequest("/api/account/login", {
        method:"POST", skipAuth:true,
        body:JSON.stringify({security_key:securityKey})
    }, 20000);
    if (!loginResult.ok) return loginResult;
    const loginUser = loginResult.data?.user;
    if (!loginUser || typeof loginUser.id !== "string" || loginUser.id !== expectedUserId) {
        return {ok:false,error:"登録後のログイン確認でアカウント情報が一致しませんでした。キーは入力欄に残しています。"};
    }
    const meResult = await apiRequest("/api/account/me", {
        skipAuth:true,
        headers:{"X-Security-Key-Encoded":encodeSecurityKey(securityKey)}
    }, 10000);
    if (!meResult.ok) return meResult;
    if (meResult.data?.user?.id !== expectedUserId) {
        return {ok:false,error:"登録後の認証確認でアカウント情報が一致しませんでした。キーは入力欄に残しています。"};
    }
    return loginResult;
}
function promiseTimeout(promise, ms) {
    let timer;
    return Promise.race([promise,new Promise((_,reject)=>{ timer=setTimeout(()=>reject(new Error("Timeout")),ms); })])
        .finally(()=>clearTimeout(timer));
}
function invalidateRequests() {
    authEpoch += 1;
    activeApiControllers.forEach(c=>c.abort()); activeApiControllers.clear();
}
function resetAccountViews() {
    stopPolling();
    ["userName","securityKey","accountId"].forEach(k=>appState[k]="");
    ["friends","friendRequests","hazardPosts"].forEach(k=>appState[k]=[]);
    currentOfflineStorageKey = "";
    offlineProfile = createDefaultOfflineProfile();
    currentWeatherSnapshot = null;
    selectedPreparationItems = new Set();
    currentPreparationScenario = "auto"; activePreparationScenario = "mild";
    const prep = document.getElementById("preparationChoices");
    if (prep) delete prep.dataset.restored;
    resetTomorrowPlanState();
    closeFriendModal(); closeHazardPostModal(); closeFriendRequestModal(); closePushBanner();
}
function clearLoginSession() {
    invalidateRequests();
    authBusy = false;
    setLoginButtonsDisabled(false);
    resetAccountViews();
    storageDelete("otenkiAppState");
    try { sessionStorage.removeItem("otenkiAppState"); } catch {}
    document.getElementById("headerUserArea")?.classList.add("hidden");
}
function cancelLogin() {
    invalidateRequests(); authBusy=false;
    setLoginButtonsDisabled(false); showLoginError("接続を取り消しました。キーは入力欄に残っています。");
}
function toggleSecurityKeyVisibility() {
    const input=document.getElementById("loginSecurityKey"), button=document.getElementById("showSecurityKey");
    if (!input) return;
    input.type=input.type==="password"?"text":"password";
    if (button) { button.textContent=input.type==="text"?"隠す":"表示"; button.setAttribute("aria-pressed",String(input.type==="text")); }
}
function makeSecurityKey() {
    const bytes=crypto.getRandomValues(new Uint8Array(24));
    const key=btoa(Array.from(bytes,b=>String.fromCharCode(b)).join("")).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
    document.getElementById("loginSecurityKey").value=key;
    document.getElementById("loginSecurityKey").type="text";
    document.getElementById("showSecurityKey").textContent="隠す";
    document.getElementById("showSecurityKey").setAttribute("aria-pressed","true");
    showLoginError("新規登録用のキーを作りました。必ず自分で安全な場所に控えてから登録してください。以前のアカウントのキーは変わりません。");
}
async function checkConnection() {
    const el=document.getElementById("loginConnectionStatus");
    if (el) el.textContent="サーバーを確認しています…";
    const r=await apiRequest("/api/health",{skipAuth:true},6000);
    if (r.stale) return;
    if (el) el.textContent=r.ok && r.data.app==="otenki"
        ? `接続できました（${r.data.version||"バージョン不明"}）`
        : r.error || "防災アプリのサーバーか確認できませんでした。接続先を確認してください。";
}
async function restoreSavedLogin() {
    if (!appState.accountId || !appState.securityKey) { openScreen("login"); return false; }
    if (!navigator.onLine) { updateUserHeader(); openScreen("dashboard"); return true; }
    const epoch=authEpoch;
    const result=await apiRequest("/api/account/me",{},10000);
    if (epoch!==authEpoch) return false;
    if (result.ok) {
        if (result.data.user?.id===appState.accountId) {
            appState.userName=result.data.user.name;
            saveAppState(); updateUserHeader(); openScreen("dashboard"); startPolling(); return true;
        }
        // 認証自体は成功しても、保存していたアカウントIDと違う場合は別人として扱う。
        // キャッシュ画面を開かず、保存ログインだけを解除して再ログインしてもらう。
        clearLoginSession(); openScreen("login");
        showLoginError("保存していたアカウント情報と現在のログイン情報が一致しません。もう一度ログインしてください。端末の知恵・安心メモは消していません。");
        return false;
    }
    if (result.status===401) {
        clearLoginSession(); openScreen("login");
        showLoginError("保存したログイン情報の期限・キーを確認できませんでした。もう一度ログインしてください。端末の知恵・安心メモは消していません。");
        return false;
    }
    // 一時的な通信失敗では保存ログインを壊さない。キャッシュ画面へ戻して再試行できるようにする。
    updateUserHeader(); openScreen("dashboard");
    console.warn("保存ログインの再確認を完了できませんでした。通信回復後に再確認します。", result.error || "");
    return true;
}
function backToHome() {
    if (appState.accountId) openScreen("dashboard");
    else openScreen("login");
}



/* =====================================================
   API設定 & グローバル変数
===================================================== */
const API_BASE_URL = String(window.OTENKI_API_BASE_URL || (location.protocol.startsWith("http") ? location.origin : "")).replace(/\/+$/,"");
const AMAKUSA_LAT = 32.4547;
const AMAKUSA_LON = 130.1978;
const POLL_INTERVAL_MS = 15000;
let VAPID_PUBLIC_KEY = "";

let pollTimers = [];
let jstMonitorStarted = false;
let lastNotifiedKey = "";
let currentFriendRequest = null;
let pushServiceWorkerRegistration = null;
let deferredInstallPrompt = null;

let allQuizQuestions = [];
let quizQuestions = [];
let quizIndex = 0;
let quizAnswered = false;
let quizMode = "scenario";
let quizScore = { answered: 0, correct: 0 };
let randomSingleQuizMode = false;

let selectedHazardImage = "";
let selectedPlaceKind = "danger";
let hazardFilter = "all";
let hazardPickerMap = null;
let hazardPickerMarker = null;
let hazardSelectedLat = null;
let hazardSelectedLon = null;
let hazardOverviewMap = null;
let hazardOverviewLayer = null;

let currentWeatherSnapshot = null;
let currentPreparationScenario = "auto";
let activePreparationScenario = "mild";
let selectedPreparationItems = new Set();
let currentFamilyRuleScenario = "";
let familyRuleStep = 0;
let familyRuleDraft = { answers: [] };

let currentOfflineStorageKey = "";
let offlineProfile = createDefaultOfflineProfile();

const appState = {
    userName: "",
    securityKey: "",
    accountId: "",
    friends: [],
    friendRequests: [],
    hazardPosts: []
};

/* =====================================================
   API通信用ラッパー
===================================================== */
function isApiConfigured() {
    return /^https?:\/\//.test(API_BASE_URL);
}

async function apiRequest(path, options = {}, timeout = 15000) {
    if (!isApiConfigured()) return {ok:false,error:"アプリのサーバーに接続できません。設定した接続先を確認してください。"};
    if (!navigator.onLine) return {ok:false,offline:true,error:"オフラインです。送信はできません。保存した情報は確認できます。"};
    const {skipAuth = /^\/api\/(?:account\/(?:login|register)|health|weather(?:\/|$)|push\/public-key)/.test(path),
           headers: extraHeaders = {}, ...fetchOptions} = options;
    const epoch = authEpoch;
    const controller = new AbortController();
    activeApiControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
        const headers = {"Content-Type":"application/json", ...extraHeaders};
        if (!skipAuth && appState.securityKey) {
            // HTTPヘッダーは日本語を直接載せられないため、UTF-8→Base64で送信する。
            headers["X-Security-Key-Encoded"] = encodeSecurityKey(appState.securityKey);
        }
        const response = await fetch(API_BASE_URL + path, {
            ...fetchOptions, headers, signal:controller.signal, cache:"no-store",
            credentials:"omit", redirect:"error"
        });
        const raw = await response.text();
        let data;
        try { data = JSON.parse(raw); } catch { data = null; }
        if (epoch !== authEpoch) return {ok:false,stale:true,error:"操作が取り消されました。"};
        if (!data || typeof data !== "object" || Array.isArray(data)) {
            return {ok:false,status:response.status,error:"接続先からアプリ用の応答が返りません。アプリサーバーと api-config.js の接続先を確認してください。"};
        }
        if (!response.ok || data.ok === false) return {ok:false,status:response.status,code:data.code,error:data.error || `通信エラー（${response.status}）`};
        return {ok:true,status:response.status,data};
    } catch (error) {
        if (epoch !== authEpoch) return {ok:false,stale:true,error:"操作が取り消されました。"};
        return {ok:false,error:error?.name === "AbortError"
            ? "接続がタイムアウトしました。サーバーの起動と接続先を確認して、もう一度試してください。"
            : "サーバーに接続できません。通信状態・サーバーの起動・接続先を確認してください。"};
    } finally {
        clearTimeout(timer);
        activeApiControllers.delete(controller);
    }
}

/* =====================================================
   ローカル保存
===================================================== */
function saveAppState() {
    if (!appState.accountId || !appState.securityKey) return false;
    const data = {...appState, apiBase:API_BASE_URL, version:6};
    const value = JSON.stringify(data);
    // キーを含まない「最後に使っていたアカウント」情報は常時保存。
    // セッションが閉じても、端末データの所有者を見失わないために使う。
    storageWrite("otenkiLastAccountRef", JSON.stringify({
        accountId: appState.accountId, userName: appState.userName, apiBase: API_BASE_URL, savedAt: new Date().toISOString()
    }));
    try {
        sessionStorage.setItem("otenkiAppState", value);
        if (rememberLogin) storageWrite("otenkiAppState", value);
        else storageDelete("otenkiAppState");
        return true;
    } catch {
        if (rememberLogin) return storageWrite("otenkiAppState",value);
        return false;
    }
}

function loadAppState() {
    let raw = null;
    try { raw = sessionStorage.getItem("otenkiAppState"); } catch {}
    if (!raw) raw = storageRead("otenkiAppState");
    if (!raw) return;
    try {
        const data = JSON.parse(raw);
        if (!data || typeof data !== "object" || !data.accountId || !data.securityKey) {
            storageDelete("otenkiAppState");
            try { sessionStorage.removeItem("otenkiAppState"); } catch {}
            return;
        }
        if (data.apiBase && data.apiBase !== API_BASE_URL) {
            showLoginError("前回と接続先が違います。元の登録データがあるサーバーを確認してください。");
            return;
        }
        appState.userName = String(data.userName || "");
        appState.accountId = String(data.accountId || "");
        appState.securityKey = String(data.securityKey || "");
        ["friends","friendRequests","hazardPosts"].forEach(k => {
            appState[k] = Array.isArray(data[k]) ? data[k] : [];
        });
        rememberLogin = Boolean(storageRead("otenkiAppState"));
    } catch {
        storageDelete("otenkiAppState");
        try { sessionStorage.removeItem("otenkiAppState"); } catch {}
        showLoginError("保存したログイン情報を読み込めませんでした。ログイン情報だけ初期化しました。知恵や安心メモは消していません。");
    }
}

function createDefaultOfflineProfile() {
    return {
        version: 2,
        ownerId: "",
        ownerName: "",
        familyRules: [],
        familyPlan: {
            primaryMeeting: "",
            secondaryMeeting: "",
            contactName1: "",
            contactPhone1: "",
            contactName2: "",
            contactPhone2: "",
            noContactRule: "",
            notes: ""
        },
        weatherPreparation: null,
        lastWeather: null,
        cachedPlaces: [],
        lastSavedAt: ""
    };
}

function normalizeOfflineProfile(value) {
    const base = createDefaultOfflineProfile();
    const source = value && typeof value === "object" ? value : {};
    const plan = source.familyPlan && typeof source.familyPlan === "object"
        ? source.familyPlan
        : (source.emergencyPlan && typeof source.emergencyPlan === "object" ? source.emergencyPlan : {});

    const normalized = {
        ...base,
        ...source,
        familyRules: Array.isArray(source.familyRules) ? source.familyRules : [],
        familyPlan: {
            ...base.familyPlan,
            ...plan
        },
        cachedPlaces: Array.isArray(source.cachedPlaces) ? source.cachedPlaces : []
    };
    // 旧ローカル保存の emergencyPlan は読み込みだけ対応し、以後は familyPlan に統一する。
    delete normalized.emergencyPlan;
    return normalized;
}

function getOfflineStorageKey() {
    if (appState.accountId) {
        return `otenkiOfflineProfile:${appState.accountId}`;
    }
    return durableStorageRead("otenkiLastOfflineProfileKey").value || "otenkiOfflineProfile:guest";
}

function loadOfflineProfile(storageKey = "") {
    try {
        const key = storageKey || getOfflineStorageKey();
        const stored = durableJsonRead(key, value => value && typeof value === "object" && !Array.isArray(value));
        offlineProfile = normalizeOfflineProfile(stored.value);
        currentOfflineStorageKey = key;

        if (appState.accountId) {
            offlineProfile.ownerId = appState.accountId;
            offlineProfile.ownerName = appState.userName;
            currentOfflineStorageKey = `otenkiOfflineProfile:${appState.accountId}`;
            durableStorageWrite("otenkiLastOfflineProfileKey", currentOfflineStorageKey);
        }
    } catch (error) {
        console.error("オフライン情報の読み込みエラー:", error);
        offlineProfile = createDefaultOfflineProfile();
        currentOfflineStorageKey = getOfflineStorageKey();
    }

    updateOfflineEntryAvailability();
    return offlineProfile;
}

function hasOfflineProfileContent(profile = offlineProfile) {
    const plan = profile?.familyPlan || {};
    return Boolean(
        (Array.isArray(profile?.familyRules) && profile.familyRules.length > 0) ||
        (Array.isArray(profile?.cachedPlaces) && profile.cachedPlaces.length > 0) ||
        plan.primaryMeeting ||
        plan.secondaryMeeting ||
        plan.contactName1 ||
        plan.contactPhone1 ||
        plan.contactName2 ||
        plan.contactPhone2 ||
        plan.noContactRule ||
        plan.notes
    );
}

function saveOfflineProfile(touchSavedAt = true) {
    try {
        const key = appState.accountId
            ? `otenkiOfflineProfile:${appState.accountId}`
            : (currentOfflineStorageKey || getOfflineStorageKey());

        currentOfflineStorageKey = key;
        if (appState.accountId) {
            offlineProfile.ownerId = appState.accountId;
            offlineProfile.ownerName = appState.userName;
        }
        if (touchSavedAt) {
            offlineProfile.lastSavedAt = new Date().toISOString();
        }

        if (!durableStorageWrite(key, JSON.stringify(offlineProfile))) return false;
        if (hasOfflineProfileContent(offlineProfile) || appState.accountId) {
            durableStorageWrite("otenkiLastOfflineProfileKey", key);
        }
        updateOfflineEntryAvailability();
        updateOfflineSavedLabels();
        return true;
    } catch (error) {
        console.error("オフライン情報の保存エラー:", error);
        return false;
    }
}

function formatSavedTime(value) {
    if (!value) return "まだ保存されていません";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "保存日時不明";
    return date.toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
}

function updateOfflineEntryAvailability() {
    const button = document.getElementById("openSavedOfflineBtn");
    const hint = document.getElementById("offlineLoginHint");
    const lastKey = durableStorageRead("otenkiLastOfflineProfileKey").value;
    let exists = false;

    if (lastKey) {
        try {
            const stored = durableJsonRead(lastKey, value => value && typeof value === "object" && !Array.isArray(value));
            exists = hasOfflineProfileContent(normalizeOfflineProfile(stored.value));
        } catch {
            exists = false;
        }
    }

    button?.classList.toggle("hidden", !exists);
    hint?.classList.toggle("hidden", !exists);
}

function updateOfflineSavedLabels() {
    const label = document.getElementById("offlineLastSavedAt");
    if (label) {
        label.innerText = `最終保存：${formatSavedTime(offlineProfile.lastSavedAt)}`;
    }

    const prepLabel = document.getElementById("preparationSavedAt");
    if (prepLabel) {
        const savedAt = offlineProfile.weatherPreparation?.checkedAt;
        prepLabel.innerText = savedAt
            ? `前回考えた日時：${formatSavedTime(savedAt)}`
            : "選んだ内容は、この端末の安心メモに保存できます。";
    }
}

function getJSTNow() {
    return new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Tokyo" }));
}

/* =====================================================
   画面切替
===================================================== */
function openScreen(screenId) {
    const authLocked = screenId === "login" || !appState.accountId || !appState.securityKey;
    document.body?.classList.toggle("auth-locked", authLocked);
    document.body?.classList.toggle("map-screen-active", screenId === "hazard" && !authLocked);
    if (screenId === "login") {
        closeHazardPostModal();
        destroyHazardMaps();
    }
    document.querySelectorAll(".screen").forEach(el => el.classList.add("hidden"));
    const target = document.getElementById(`screen-${screenId}`);
    if (target) {
        target.classList.remove("hidden");
    }
    window.scrollTo(0, 0);

    if (screenId === "quiz") {
        loadQuizIfNeeded();
    }
    if (screenId === "weather") {
        initializePreparationUI();
        fetchRealWeatherWithJST();
    }
    if (screenId === "hazard") {
        if (navigator.onLine) {
            pollHazard();
            pollFriends();
            pollFriendRequests();
        } else {
            renderOfflineCachedHazardsInMainScreen();
            renderFriends();
            renderFriendRequests();
        }
        setTimeout(() => renderHazardOverviewMap(navigator.onLine ? appState.hazardPosts : (offlineProfile.cachedPlaces || [])), 80);
    }
    if (screenId === "family-rules") {
        renderFamilyRuleScenarioGrid();
        renderSavedFamilyRules();
    }
    if (screenId === "offline-kit") {
        hydrateOfflineForm();
        renderOfflineKit();
    }
    if (screenId === "tomorrow-plan") renderTomorrowPlan();
    if (screenId === "wisdom-bank") renderWisdomBank();
    if (screenId === "dashboard") {
        updateWisdomBankCount();
        renderHomeFamilyPlan();
        renderHomeWisdomPreview();
        renderHomeReflectionPrompt();
        renderHomeRecentPlace();
        fetchTomorrowDashboard();
        if (navigator.onLine) fetchHomePlaces();
    }
}

// 旧HTMLや保存済みボタンからの呼び出しにも対応。画面遷移の正式な入口は openScreen。
function switchScreen(screenId) { return openScreen(screenId); }

/* =====================================================
   ログインエラー制御
===================================================== */
function showLoginError(msg) {
    const el = document.getElementById("loginErrorMsg");
    if (!el) return;
    el.innerText = msg;
    el.classList.remove("hidden");
}

function hideLoginError() {
    const el = document.getElementById("loginErrorMsg");
    if (el) el.classList.add("hidden");
}

function setLoginButtonsDisabled(disabled) {
    ["loginRegisterBtn","loginLoginBtn"].forEach(id => {
        const button = document.getElementById(id);
        if (button) button.disabled = disabled;
    });
    document.getElementById("loginForm")?.setAttribute("aria-busy",String(disabled));
    const cancel = document.getElementById("cancelLoginButton");
    if (cancel) cancel.hidden = !disabled;
}

/* =====================================================
   認証・ログイン処理
===================================================== */
async function handleAuth(type) {
    if (authBusy) return;
    hideLoginError();
    const keyInput = document.getElementById("loginSecurityKey");
    const name = document.getElementById("loginName")?.value.trim() || "";
    const enteredKey = normalizeSecurityKeyForClient(keyInput?.value || "");
    const register = type === "register";
    if (!enteredKey) { showLoginError("セキュリティキーを入力してください。"); keyInput?.focus(); return; }
    if ([...enteredKey].length > 256 || /[\x00-\x1f\x7f]/.test(enteredKey)) {
        showLoginError("キーは256文字以内、改行なしで入力してください。"); return;
    }
    if (register && !name) {
        showLoginError("アカウント作成には表示名も必要です。ログインだけなら表示名は不要です。");
        document.getElementById("loginName")?.focus(); return;
    }

    invalidateRequests();
    const epoch = authEpoch;
    authBusy = true;
    setLoginButtonsDisabled(true);
    showLoginError(register ? "アカウントを作成して、ログインできるか確認しています…" : "キーを確認しています…");

    try {
        // ログインと新規登録は明確に分離する。
        // 「ログイン」を押した場合は /api/account/login 以外を絶対に呼ばず、
        // 認証失敗を理由に新規登録へ自動で切り替えない。
        let result;
        if (register) {
            result = await apiRequest("/api/account/register", {
                method:"POST", skipAuth:true,
                body:JSON.stringify({name,security_key:enteredKey})
            }, 20000);
        } else {
            result = await apiRequest("/api/account/login", {
                method:"POST", skipAuth:true,
                body:JSON.stringify({security_key:enteredKey})
            }, 20000);
        }
        if (epoch !== authEpoch) return;

        // 同じキーがすでに登録済みなら、新規登録を繰り返さずそのキーでログインを試す。
        // 「登録はできたのに画面遷移だけ失敗した」場合の復旧にもなる。
        let newlyRegistered = register;
        if (!result.ok && register && result.code === "KEY_ALREADY_REGISTERED") {
            showLoginError("このキーは登録済みです。同じキーでログインを確認しています…");
            result = await apiRequest("/api/account/login", {
                method:"POST", skipAuth:true,
                body:JSON.stringify({security_key:enteredKey})
            }, 20000);
            newlyRegistered = false;
            if (epoch !== authEpoch) return;
        }
        if (!result.ok) {
            if (!result.stale) showLoginError(result.error);
            return;
        }

        // 新規登録時はサーバーが返した正規化済みキーを正として、即時ログイン＋認証APIまで検証する。
        let securityKey = enteredKey;
        if (newlyRegistered) {
            const serverKey = normalizeSecurityKeyForClient(result.data?.security_key || "");
            if (!serverKey) {
                showLoginError("登録結果からログインキーを確認できませんでした。入力したキーは消していません。もう一度登録せず、接続先を確認してください。");
                return;
            }
            securityKey = serverKey;
            if (keyInput) {
                keyInput.value = securityKey;
                keyInput.type = "text";
            }
            const registeredUser = result.data?.user;
            if (!registeredUser || typeof registeredUser.id !== "string" || !registeredUser.id) {
                showLoginError("登録結果を確認できませんでした。入力したキーは消していません。");
                return;
            }
            const verified = await verifyRegisteredLogin(securityKey, registeredUser.id);
            if (epoch !== authEpoch) return;
            if (!verified.ok) {
                showLoginError(`登録データは送信されましたが、直後のログイン確認に失敗しました。${verified.error || "接続先と保存先を確認してください。"}`);
                return;
            }
            result = verified;
        }

        const user = result.data?.user;
        if (!user || typeof user.id !== "string" || !user.id || typeof user.name !== "string") {
            showLoginError("ログイン結果を確認できません。サーバーと接続先を確認してください。"); return;
        }

        // ここから先は「認証成功後の画面準備」。補助機能の失敗でログイン自体を失敗扱いにしない。
        safeAfterLogin("前アカウント表示の初期化", resetAccountViews);
        appState.userName = user.name;
        appState.accountId = user.id;
        appState.securityKey = securityKey;
        appState.friends = Array.isArray(result.data.friends) ? result.data.friends : [];
        rememberLogin = Boolean(document.getElementById("rememberLogin")?.checked);
        storageWrite("otenkiLastLoginName", user.name);
        const saved = saveAppState();
        safeAfterLogin("オフライン情報の読込", loadOfflineProfile);

        hideLoginError();
        if (keyInput) { keyInput.value = ""; keyInput.type = "password"; }
        const keyToggle = document.getElementById("showSecurityKey");
        if (keyToggle) { keyToggle.textContent = "表示"; keyToggle.setAttribute("aria-pressed","false"); }
        safeAfterLogin("ユーザー表示", updateUserHeader);
        safeAfterLogin("家族一覧表示", renderFriends);
        safeAfterLogin("家族申請表示", renderFriendRequests);
        safeAfterLogin("ホーム表示", () => openScreen("dashboard"));
        safeAfterLogin("背景モニター開始", initJSTBackgroundMonitors);
        safeAfterLogin("家族共有更新", startPolling);
        void Promise.resolve().then(() => updatePushPermissionStatus()).catch(() => {});

        if (newlyRegistered && !saved && rememberLogin) {
            console.warn("登録とログインは成功しましたが、この端末へのログイン保存はできませんでした。");
        }
    } catch (error) {
        if (epoch === authEpoch) {
            showLoginError(register
                ? "登録または登録直後のログイン確認でエラーが起きました。入力したキーは消していません。通信状態とサーバーを確認して、同じキーで「ログイン」を試してください。"
                : "ログイン処理でエラーが起きました。キーは入力欄に残しています。もう一度試してください。");
        }
        console.error("認証処理:", error?.name || "Error");
    } finally {
        if (epoch === authEpoch) { authBusy = false; setLoginButtonsDisabled(false); }
    }
}

function updateUserHeader() {
    const welcome = document.getElementById("welcomeUserName");
    if (welcome) welcome.innerText = appState.userName;

    const label = document.getElementById("currentUserLabel");
    if (label) label.innerText = `ログイン中: ${appState.userName}`;

    document.getElementById("headerUserArea")?.classList.remove("hidden");
}

function handleLogout() {
    if (!confirm("ログアウトしますか？ 保存した知恵や安心メモは消えません。")) return;
    const previousName = appState.userName;
    clearLoginSession();
    storageWrite("otenkiLastLoginName",previousName);
    const nameInput = document.getElementById("loginName");
    const keyInput = document.getElementById("loginSecurityKey");
    if (nameInput) nameInput.value = previousName;
    if (keyInput) { keyInput.value = ""; keyInput.type = "password"; }
    const keyToggle = document.getElementById("showSecurityKey");
    if (keyToggle) { keyToggle.textContent = "表示"; keyToggle.setAttribute("aria-pressed","false"); }
    hideLoginError();
    openScreen("login");
    updateOfflineEntryAvailability();
    keyInput?.focus();
}

/* =====================================================
   Web Push / 通知関連処理 (main.js 統合)
===================================================== */
async function ensureVapidPublicKey() {
    if (VAPID_PUBLIC_KEY) {
        return true;
    }

    try {
        const result = await apiRequest("/api/push/public-key", {
            method: "GET"
        }, 15000);

        const publicKey = String(result?.data?.public_key || "").trim();

        if (!result.ok || !publicKey) {
            console.warn(
                "VAPID公開キーを取得できませんでした:",
                result?.error || "公開キーが空です。"
            );
            return false;
        }

        VAPID_PUBLIC_KEY = publicKey;
        return true;
    } catch (error) {
        console.error("VAPID公開キー取得エラー:", error);
        return false;
    }
}

function urlBase64ToUint8Array(base64String) {
    const padding = "=".repeat((4 - base64String.length % 4) % 4);
    const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
    const rawData = window.atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; ++i) {
        outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
}

async function registerPushServiceWorker() {
    if (!("serviceWorker" in navigator) || !window.isSecureContext) return null;
    try {
        const registration = await promiseTimeout(navigator.serviceWorker.register("/sw.js", {
            scope:"/", updateViaCache:"none"
        }), 5000);
        pushServiceWorkerRegistration = registration;
        // ready が永久に完了しなくても、ログイン・画面表示は待たせない。
        if (registration.active) return registration;
        return await promiseTimeout(navigator.serviceWorker.ready,5000);
    } catch {
        console.warn("オフライン機能の準備を完了できませんでした。ログインは続けられます。");
        return null;
    }
}

async function requestNotificationPermission() {
    if (!("Notification" in window)) {
        alert("このブラウザは通知に対応していません。");
        return false;
    }
    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
        console.warn("通知が許可されませんでした。");
        return false;
    }
    return true;
}

async function subscribeToRealPush() {
    if (!appState.accountId || !navigator.onLine || !("PushManager" in window) || !window.isSecureContext) return false;
    try {
        // ユーザーが通知ONを押した直後に許可を確認。
        const permitted = Notification.permission === "granted" || await requestNotificationPermission();
        if (!permitted) return false;
        if (!(await ensureVapidPublicKey())) return false;
        const reg = await registerPushServiceWorker();
        if (!reg?.active) return false;
        let sub = await promiseTimeout(reg.pushManager.getSubscription(),5000);
        if (sub) {
            const configured = urlBase64ToUint8Array(VAPID_PUBLIC_KEY);
            const existing = sub.options?.applicationServerKey;
            if (existing && Array.from(new Uint8Array(existing)).join(",") !== Array.from(configured).join(",")) {
                await sub.unsubscribe(); sub = null;
            }
        }
        if (!sub) sub = await promiseTimeout(reg.pushManager.subscribe({
            userVisibleOnly:true, applicationServerKey:urlBase64ToUint8Array(VAPID_PUBLIC_KEY)
        }),12000);
        const response = await apiRequest("/api/push/subscribe",{
            method:"POST",body:JSON.stringify({subscription:sub.toJSON()})
        });
        return response.ok;
    } catch { return false; }
}

async function unsubscribeFromRealPush() {
    if (!("serviceWorker" in navigator)) return true;
    try {
        const reg = await promiseTimeout(navigator.serviceWorker.getRegistration("/"),3000);
        const sub = reg?.pushManager ? await promiseTimeout(reg.pushManager.getSubscription(),3000) : null;
        if (!sub) return true;
        if (appState.accountId && navigator.onLine) await apiRequest("/api/push/unsubscribe",{
            method:"POST",body:JSON.stringify({endpoint:sub.endpoint})
        });
        await promiseTimeout(sub.unsubscribe(),5000);
        return true;
    } catch { return false; }
}

async function enableRealPushNotifications() {
    const button = document.getElementById("enablePushButton");
    const status = document.getElementById("pushPermissionStatus");
    if (button?.disabled) return;
    if (button) button.disabled = true;
    if (status) status.textContent = "通知を設定中…";
    try {
        const ok = await subscribeToRealPush();
        if (status) status.textContent = ok ? "通知：登録済み" : "通知：設定できません。HTTPS・通知許可・サーバーのVAPID設定を確認してください。";
        return ok;
    } finally { if (button) button.disabled = false; }
}

async function disableRealPushNotifications() {
    const success = await unsubscribeFromRealPush();
    const statusEl = document.getElementById("pushPermissionStatus");
    if (success && statusEl) statusEl.innerText = "通知：無効";
}

async function updatePushPermissionStatus() {
    const el = document.getElementById("pushPermissionStatus");
    if (!el) return;
    if (!("Notification" in window) || !("serviceWorker" in navigator)) { el.textContent="通知：非対応"; return; }
    if (Notification.permission !== "granted") {
        el.textContent = Notification.permission === "denied" ? "通知：ブラウザでブロック中" : "通知：未設定";
        return;
    }
    try {
        const reg = await promiseTimeout(navigator.serviceWorker.getRegistration("/"),2000);
        const sub = reg?.active && reg.pushManager ? await promiseTimeout(reg.pushManager.getSubscription(),2000) : null;
        el.textContent = sub ? "通知：端末の購読あり" : "通知：未登録（通知ONで設定）";
    } catch { el.textContent="通知：確認できません（アプリは使えます）"; }
}

function triggerPushNotification(title, msg) {
    const banner = document.getElementById("pushNotificationBanner");
    if (!banner) return;
    document.getElementById("pushNotificationTitle").textContent = title;
    document.getElementById("pushNotificationText").textContent = msg;
    banner.hidden = false;
    banner.classList.remove("translate-x-full");
    clearTimeout(pushBannerTimer);
    pushBannerTimer = setTimeout(closePushBanner,6000);
    // 画面内の操作結果をOS通知に重複配信しない。実際のPushはsw.jsが表示する。
}

function closePushBanner() {
    const banner = document.getElementById("pushNotificationBanner");
    if (banner) { banner.classList.add("translate-x-full"); banner.hidden = true; }
}

/* =====================================================
   フレンド・リクエスト関連
===================================================== */
let friendSearchTimer = null;
let friendSearchSerial = 0;

function openFriendModal() {
    const modal = document.getElementById("friendModal");
    if (!modal) return;

    const input = document.getElementById("friendSearchInput");
    if (input) input.value = "";

    document.getElementById("friendSearchResults")?.replaceChildren();
    document.getElementById("friendModalError")?.classList.add("hidden");

    const hint = document.getElementById("friendSearchHint");
    if (hint) {
        hint.innerText = "1文字以上入力すると候補が表示されます。";
        hint.classList.remove("hidden");
    }

    modal.classList.remove("hidden");
    setTimeout(() => input?.focus(), 100);
}

function closeFriendModal() {
    if (friendSearchTimer) {
        clearTimeout(friendSearchTimer);
        friendSearchTimer = null;
    }
    friendSearchSerial += 1;
    document.getElementById("friendModal")?.classList.add("hidden");
}

function handleFriendSearchInput() {
    const input = document.getElementById("friendSearchInput");
    const query = input?.value.trim() || "";
    const resultsEl = document.getElementById("friendSearchResults");
    const errorEl = document.getElementById("friendModalError");
    const hint = document.getElementById("friendSearchHint");

    if (errorEl) errorEl.classList.add("hidden");
    if (friendSearchTimer) clearTimeout(friendSearchTimer);

    if (!query) {
        friendSearchSerial += 1;
        if (resultsEl) resultsEl.innerHTML = "";
        if (hint) {
            hint.innerText = "1文字以上入力すると候補が表示されます。";
            hint.classList.remove("hidden");
        }
        return;
    }

    if (hint) {
        hint.innerText = "入力した文字から始まるユーザーを検索します。";
        hint.classList.remove("hidden");
    }

    friendSearchTimer = setTimeout(() => searchFriendUsers(query), 250);
}

async function searchFriendUsers(query) {
    if (!appState.accountId || !appState.securityKey) {
        showFriendSearchError("ログインしてください。");
        return;
    }

    const serial = ++friendSearchSerial;
    const spinner = document.getElementById("friendSearchSpinner");
    const resultsEl = document.getElementById("friendSearchResults");
    const hint = document.getElementById("friendSearchHint");

    spinner?.classList.remove("hidden");

    const result = await apiRequest(`/api/users/search?q=${encodeURIComponent(query)}`, {
        method: "GET"
    }, 10000);

    if (serial !== friendSearchSerial) return;
    spinner?.classList.add("hidden");

    if (!result.ok) {
        if (resultsEl) resultsEl.innerHTML = "";
        showFriendSearchError(result.error || "ユーザー検索に失敗しました。");
        return;
    }

    const users = Array.isArray(result.data.users) ? result.data.users : [];
    renderFriendSearchResults(users);

    if (hint) {
        hint.innerText = users.length
            ? `${users.length}人見つかりました。追加したい人を選んでください。`
            : "一致するユーザーが見つかりませんでした。";
        hint.classList.remove("hidden");
    }
}

function renderFriendSearchResults(users) {
    const container = document.getElementById("friendSearchResults");
    if (!container) return;
    container.innerHTML = "";

    users.forEach(user => {
        const id = String(user.id || "");
        const name = String(user.name || "");
        if (!id || !name) return;

        const row = document.createElement("button");
        row.type = "button";
        row.className = "w-full text-left bg-slate-50 hover:bg-purple-50 border border-slate-200 hover:border-purple-200 rounded-2xl p-3 flex items-center justify-between gap-3";

        const left = document.createElement("div");
        left.className = "flex items-center gap-3 min-w-0";
        left.innerHTML = `
            <div class="w-10 h-10 shrink-0 rounded-full bg-purple-100 flex items-center justify-center text-xl">👤</div>
            <div class="min-w-0">
                <div class="text-sm font-black text-slate-800 truncate">${escapeHtml(name)}</div>
                <div class="text-[10px] text-slate-400 truncate">ユーザーID: ${escapeHtml(id.slice(0, 12))}</div>
            </div>
        `;

        const action = document.createElement("span");
        action.className = "shrink-0 bg-purple-500 text-white rounded-xl px-3 py-2 text-[11px] font-black";
        action.innerText = "追加";

        row.appendChild(left);
        row.appendChild(action);
        row.addEventListener("click", () => sendFriendRequestToUser(id, name, row));
        container.appendChild(row);
    });
}

function showFriendSearchError(message) {
    const errorEl = document.getElementById("friendModalError");
    if (!errorEl) return;
    errorEl.innerText = message;
    errorEl.classList.remove("hidden");
}

async function sendFriendRequestToUser(targetUserId, targetName, rowButton) {
    if (!targetUserId) return;

    const errorEl = document.getElementById("friendModalError");
    errorEl?.classList.add("hidden");

    const previousHtml = rowButton?.innerHTML;
    if (rowButton) {
        rowButton.disabled = true;
        rowButton.innerHTML = '<div class="w-full text-center text-xs font-bold text-slate-500 py-2">送信中...</div>';
    }

    const result = await apiRequest("/api/friends/request", {
        method: "POST",
        body: JSON.stringify({ user_id: targetUserId })
    }, 20000);

    if (!result.ok) {
        if (rowButton) {
            rowButton.disabled = false;
            rowButton.innerHTML = previousHtml;
        }
        showFriendSearchError(result.error || "リクエストの送信に失敗しました。");
        return;
    }

    closeFriendModal();
    triggerPushNotification("家族共有リクエスト", `${targetName}さんへリクエストを送信しました。`);
    alert(`${targetName}さんへ家族共有リクエストを送信しました。`);
    await pollFriendRequests();
}

async function pollFriends() {
    if (!appState.accountId) return;
    const result = await apiRequest("/api/friends", { method: "GET" }, 10000);
    if (!result.ok) return;
    appState.friends = result.data.friends || [];
    saveAppState();
    renderFriends();
}

function renderFriends() {
    const container = document.getElementById("friendsList");
    if (!container) return;
    container.innerHTML = "";

    if (!appState.friends || appState.friends.length === 0) {
        container.innerHTML = `
            <div class="text-center py-8 bg-white/60 rounded-2xl border border-dashed border-slate-300">
                <div class="text-3xl mb-2">👥</div>
                <p class="text-xs text-slate-400">まだ共有する家族が登録されていません。</p>
                <button onclick="openFriendModal()" class="mt-3 bg-purple-500 text-white rounded-xl px-4 py-2 text-xs font-black">家族を追加</button>
            </div>
        `;
        return;
    }

    appState.friends.forEach(friend => {
        const name = typeof friend === "string" ? friend : friend.name || "";
        const friendId = typeof friend === "object" ? friend.id || "" : "";
        const status = typeof friend === "object" ? friend.status || "connected" : "connected";
        const row = document.createElement("div");
        row.className = "bg-white border border-slate-200 rounded-2xl p-3 flex items-center justify-between";
        const statusText = status === "connected" ? "接続中" : status;

        row.innerHTML = `
            <div class="flex items-center gap-3">
                <div class="w-10 h-10 rounded-full bg-purple-100 flex items-center justify-center text-xl">👤</div>
                <div>
                    <p class="text-xs font-black text-slate-800">${escapeHtml(name)}</p>
                    <p class="text-[10px] text-emerald-600 mt-1"><span class="status-dot bg-emerald-500"></span>${escapeHtml(statusText)}</p>
                </div>
            </div>
            <button class="text-[10px] text-slate-400 hover:text-rose-500 font-bold" onclick="removeFriend('${escapeJs(friendId)}', '${escapeJs(name)}')">接続解除</button>
        `;
        container.appendChild(row);
    });
}

async function removeFriend(friendId, name) {
    if (!friendId) {
        alert("相手のユーザーIDを取得できませんでした。画面を更新してもう一度お試しください。");
        return;
    }
    if (!confirm(`${name}さんとの家族共有を解除しますか？`)) return;
    const result = await apiRequest(`/api/friends/${encodeURIComponent(friendId)}`, { method: "DELETE" });
    if (!result.ok) {
        alert(`接続解除に失敗しました：${result.error}`);
        return;
    }
    await pollFriends();
}

async function pollFriendRequests() {
    if (!appState.accountId) return;
    const result = await apiRequest("/api/friends/requests", { method: "GET" }, 10000);
    if (!result.ok) return;

    const newRequests = (result.data.received || []).filter(request => request.status === "pending");
    const oldIds = new Set(appState.friendRequests.map(r => String(r.id || "")));

    newRequests.forEach(request => {
        const id = String(request.id || "");
        if (id && !oldIds.has(id)) {
            triggerPushNotification("家族共有リクエスト", `${request.from?.name || "誰か"}さんからリクエストが届きました。`);
        }
    });

    appState.friendRequests = newRequests;
    saveAppState();
    renderFriendRequests();
}

function renderFriendRequests() {
    const container = document.getElementById("friendRequestsList");
    const badge = document.getElementById("requestCountBadge");
    if (!container) return;
    container.innerHTML = "";

    const requests = appState.friendRequests || [];
    if (badge) {
        if (requests.length > 0) {
            badge.innerText = String(requests.length);
            badge.classList.remove("hidden");
        } else {
            badge.classList.add("hidden");
        }
    }

    if (requests.length === 0) {
        container.innerHTML = `<p class="text-[11px] text-slate-400 text-center py-5">新しいリクエストはありません。</p>`;
        return;
    }

    requests.forEach(request => {
        const fromName = request.from?.name || request.from_name || request.name || "不明なユーザー";
        const row = document.createElement("div");
        row.className = "bg-white border border-slate-200 rounded-2xl p-4";
        row.innerHTML = `
            <div class="flex items-center gap-3">
                <div class="w-10 h-10 rounded-full bg-sky-100 flex items-center justify-center text-xl">👋</div>
                <div class="flex-1">
                    <p class="text-sm font-black text-slate-800">${escapeHtml(fromName)}</p>
                    <p class="text-[10px] text-slate-500 mt-1">マップを家族として共有したいというリクエストです。</p>
                </div>
            </div>
            <div class="grid grid-cols-2 gap-2 mt-3">
                <button class="bg-slate-100 hover:bg-slate-200 rounded-xl py-2 text-xs font-bold text-slate-700" onclick="rejectFriendRequest('${escapeJs(request.id)}')">拒否</button>
                <button class="bg-emerald-500 hover:bg-emerald-600 rounded-xl py-2 text-xs font-black text-white" onclick="acceptFriendRequest('${escapeJs(request.id)}')">許可</button>
            </div>
        `;
        container.appendChild(row);
    });
}

async function acceptFriendRequest(requestId) {
    const result = await apiRequest(`/api/friends/requests/${encodeURIComponent(requestId)}/accept`, {
        method: "POST",
        body: JSON.stringify({ account_id: appState.accountId })
    });
    if (!result.ok) {
        alert(`リクエストの許可に失敗しました：${result.error}`);
        return;
    }
    appState.friendRequests = appState.friendRequests.filter(req => String(req.id) !== String(requestId));
    saveAppState();
    await pollFriends();
    renderFriendRequests();
    triggerPushNotification("家族共有完了", "家族として接続されました。");
}

async function rejectFriendRequest(requestId) {
    const result = await apiRequest(`/api/friends/requests/${encodeURIComponent(requestId)}/reject`, {
        method: "POST",
        body: JSON.stringify({ account_id: appState.accountId })
    });
    if (!result.ok) {
        alert(`リクエストの拒否に失敗しました：${result.error}`);
        return;
    }
    appState.friendRequests = appState.friendRequests.filter(req => String(req.id) !== String(requestId));
    saveAppState();
    renderFriendRequests();
}

/* =====================================================
   ポーリング & サーバ接続状態
===================================================== */
function startPolling() {
    stopPolling();
    if (!navigator.onLine || !appState.accountId) return;
    pollFriends();
    pollFriendRequests();
    pollHazard();

    pollTimers.push(setInterval(pollFriends, POLL_INTERVAL_MS));
    pollTimers.push(setInterval(pollFriendRequests, POLL_INTERVAL_MS));
    pollTimers.push(setInterval(pollHazard, POLL_INTERVAL_MS));
}

function stopPolling() {
    pollTimers.forEach(timer => clearInterval(timer));
    pollTimers = [];
}

function setServerConnStatus(ok) {
    const elements = document.querySelectorAll("#hazardSyncStatus, #globalConnectionStatus");
    const isOffline = !navigator.onLine;
    elements.forEach(el => {
        if (!el.dataset.customStatus) {
            el.innerText = isOffline
                ? "オフライン（保存情報を利用できます）"
                : (ok ? "サーバー接続中" : "サーバー接続エラー");
        }
    });
}

/* =====================================================
   まちの安全情報（危ない場所 / 助けを求められる場所）
===================================================== */
const PLACE_CATEGORY_OPTIONS = {
    danger: [
        ["road", "道路・交差点"], ["flood", "水がたまりやすい・冠水"], ["river", "川・用水路"],
        ["cliff", "崖・斜面"], ["dark", "暗い道・見えにくい場所"], ["traffic", "車や自転車が多い場所"],
        ["damage", "壊れた物・倒れそうな物"], ["other", "その他の危ない場所"]
    ],
    safe: [
        ["police", "交番・警察署"], ["school", "学校・保育施設"], ["shelter", "避難所"],
        ["store", "コンビニ・お店"], ["public", "公民館・公共施設"], ["trusted", "家族が決めた頼れる場所"],
        ["other", "その他の安全な場所"]
    ],
    child110: [["child110", "子ども110番の家"]]
};

function normalizePlaceKind(post = {}) {
    const explicitKind = String(post.kind || "").trim().toLowerCase();
    if (explicitKind === "help" || explicitKind === "danger") return explicitKind;
    const explicitPlaceType = String(post.place_type || "").trim().toLowerCase();
    if (explicitPlaceType === "help" || explicitPlaceType === "danger") return explicitPlaceType;
    const category = String(post.category || "").trim();
    return ["child110","police","school","shelter","store","public","trusted"].includes(category) ? "help" : "danger";
}

function getPlaceCategoryLabel(kind, category) {
    const displayKind = kind === "help" ? (category === "child110" ? "child110" : "safe") : kind;
    const list = PLACE_CATEGORY_OPTIONS[displayKind] || PLACE_CATEGORY_OPTIONS.danger;
    const found = list.find(item => item[0] === category);
    if (found) return found[1];
    if (displayKind === "child110") return "子ども110番の家";
    if (displayKind === "safe") return "安全な場所";
    return category || "危ない場所";
}

function renderHazardCategoryOptions() {
    const select = document.getElementById("hazardCategory");
    if (!select) return;
    const options = PLACE_CATEGORY_OPTIONS[selectedPlaceKind] || PLACE_CATEGORY_OPTIONS.danger;
    select.innerHTML = "";
    options.forEach(([value,label]) => {
        const option = document.createElement("option"); option.value=value; option.innerText=label; select.appendChild(option);
    });
}

function setPlaceKind(kind) {
    selectedPlaceKind = ["danger","safe","child110"].includes(kind) ? kind : "danger";
    const kindInput=document.getElementById("hazardPlaceKindValue"); if(kindInput) kindInput.value=selectedPlaceKind;
    [["hazardKindDanger","danger"],["hazardKindSafe","safe"],["hazardKindChild110","child110"]].forEach(([id,value])=>{
        const b=document.getElementById(id); if(!b)return; const active=selectedPlaceKind===value;
        const colors=value==="danger"?"background:#fff1ea;border-color:#fdba93;color:#c2410c":value==="safe"?"background:#ecfdf3;border-color:#a7f3d0;color:#047857":"background:#eff6ff;border-color:#bfdbfe;color:#1d4ed8";
        b.setAttribute("style", active ? colors+";box-shadow:0 0 0 2px currentColor inset" : colors);
    });
    const isDanger=selectedPlaceKind==="danger", is110=selectedPlaceKind==="child110";
    const title=document.getElementById("hazardModalTitle"), subtitle=document.getElementById("hazardModalSubtitle"), placeNameLabel=document.getElementById("hazardPlaceNameLabel"), placeName=document.getElementById("hazardPlaceName"), textLabel=document.getElementById("hazardTextLabel"), textInput=document.getElementById("hazardTextInput");
    if(title) title.innerText=isDanger?"⚠️ 危ない場所を記録":is110?"🛡️ 子ども110番の家を記録":"🏠 安全な場所を記録";
    if(subtitle) subtitle.innerText="危険な場所へ行かず、安全な場所からあとで記録しよう。";
    if(placeNameLabel) placeNameLabel.innerText=isDanger?"場所の名前（任意）":"場所の名前（できれば入力）";
    if(placeName) placeName.placeholder=isDanger?"例：○○交差点":is110?"例：○○さんの子ども110番の家":"例：○○交番、△△公民館";
    if(textLabel) textLabel.innerText=isDanger?"どんなところが気になった？":"どんな時に頼れそう？";
    if(textInput) textInput.placeholder=isDanger?"例：雨の日に水がたまりやすかった":"例：困った時に大人へ助けを求められる";
    renderHazardCategoryOptions();
}

function fileToDataUrl(file) {
    return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result||""));reader.onerror=reject;reader.readAsDataURL(file);});
}

function triggerImageUpload(){document.getElementById("hazardImageInput")?.click();}
function chooseNoHazardImage(){clearHazardImage();const s=document.getElementById("hazardPhotoChoiceStatus");if(s)s.innerText="写真なしで記録します。";}
function clearHazardImage(){selectedHazardImage="";const input=document.getElementById("hazardImageInput");if(input)input.value="";document.getElementById("hazardImagePreviewWrap")?.classList.add("hidden");}
async function previewHazardImage(event){const file=event?.target?.files?.[0];if(!file)return;const err=document.getElementById("hazardPostError");try{if(!file.type.startsWith("image/"))throw new Error("画像ファイルを選んでください。");if(file.size>5*1024*1024)throw new Error("写真は5MB以下にしてください。");selectedHazardImage=await fileToDataUrl(file);const img=document.getElementById("hazardImagePreview");if(img)img.src=selectedHazardImage;document.getElementById("hazardImagePreviewWrap")?.classList.remove("hidden");const s=document.getElementById("hazardPhotoChoiceStatus");if(s)s.innerText="選んだ写真を使います。";err?.classList.add("hidden");}catch(e){clearHazardImage();if(err){err.innerText=e.message||"写真を読み込めませんでした。";err.classList.remove("hidden");}}}

function openHazardPostModal(kind="danger") {
    setPlaceKind(kind); clearHazardImage(); hazardSelectedLat=null; hazardSelectedLon=null;
    if (hazardPickerMarker && hazardPickerMap && typeof hazardPickerMap.removeLayer === "function") {
        hazardPickerMap.removeLayer(hazardPickerMarker);
    }
    hazardPickerMarker = null;
    const mapLabel=document.getElementById("hazardMapSelectionLabel"); if(mapLabel)mapLabel.textContent="まだ場所を選んでいません。";
    const mode=document.getElementById("hazardLocationMode"); if(mode)mode.value="area";
    const n=document.getElementById("hazardPlaceName"); if(n)n.value=""; const t=document.getElementById("hazardTextInput"); if(t)t.value="";
    document.getElementById("hazardPostError")?.classList.add("hidden");
    document.body?.classList.add("hazard-modal-open");
    const modal=document.getElementById("hazardPostModal");
    modal?.classList.remove("hidden");
    if(modal) modal.scrollTop=0;
    updateHazardLocationMode();
}
function closeHazardPostModal(){
    document.getElementById("hazardPostModal")?.classList.add("hidden");
    document.body?.classList.remove("hazard-modal-open");
}
function destroyHazardMaps(){
    try { if (hazardPickerMap && typeof hazardPickerMap.remove === "function") hazardPickerMap.remove(); } catch {}
    try { if (hazardOverviewMap && typeof hazardOverviewMap.remove === "function") hazardOverviewMap.remove(); } catch {}
    hazardPickerMap = null;
    hazardPickerMarker = null;
    hazardOverviewMap = null;
    hazardOverviewLayer = null;
    hazardSelectedLat = null;
    hazardSelectedLon = null;
    const picker = document.getElementById("hazardMapPicker");
    const overview = document.getElementById("hazardOverviewMap");
    if (picker) picker.replaceChildren();
    if (overview) overview.replaceChildren();
}

function updateHazardLocationMode(){
    const mode=document.getElementById("hazardLocationMode")?.value||"area";
    const areaWrap=document.getElementById("hazardAreaSelectWrap");
    const mapWrap=document.getElementById("hazardMapSelectWrap");
    areaWrap?.classList.toggle("hidden",mode!=="area");
    if(areaWrap) areaWrap.hidden = mode!=="area";
    mapWrap?.classList.toggle("hidden",mode!=="map");
    if(mapWrap) mapWrap.hidden = mode!=="map";
    if(mode==="map") setTimeout(initHazardMapPicker,80);
}

async function initHazardMapPicker(){
    const el=document.getElementById("hazardMapPicker"); if(!el)return;
    if (document.body?.classList.contains("auth-locked")) return;
    const loaded = await ensureLeafletLoaded();
    if(!loaded || typeof L==="undefined"){el.innerHTML='<div class="p-5 text-xs text-slate-500">地図を読み込めませんでした。地区から選ぶ方法を使ってください。</div>';return;}
    if(!hazardPickerMap){
        hazardPickerMap=L.map(el,{zoomControl:true}).setView([AMAKUSA_LAT,AMAKUSA_LON],15);
        L.tileLayer('https://tile.openstreetmap.jp/{z}/{x}/{y}.png',{maxZoom:19,attribution:'© OpenStreetMap contributors / OSMFJ'}).addTo(hazardPickerMap);
        hazardPickerMap.on('click',e=>{
            hazardSelectedLat=Number(e.latlng.lat.toFixed(6)); hazardSelectedLon=Number(e.latlng.lng.toFixed(6));
            if(hazardPickerMarker)hazardPickerMarker.setLatLng(e.latlng);else hazardPickerMarker=L.marker(e.latlng).addTo(hazardPickerMap);
            const label=document.getElementById("hazardMapSelectionLabel"); if(label)label.textContent="この辺を記録します。必要ならもう一度タップして選び直せます。";
        });
    }
    hazardPickerMap.invalidateSize();
}

async function submitHazardPost(){
    const textValue=document.getElementById("hazardTextInput")?.value.trim()||"";
    const placeName=document.getElementById("hazardPlaceName")?.value.trim()||"";
    const mode=document.getElementById("hazardLocationMode")?.value||"area";
    const errorEl=document.getElementById("hazardPostError"), button=document.getElementById("hazardSubmitBtn");
    const displayType=["danger","safe","child110"].includes(selectedPlaceKind)?selectedPlaceKind:"danger";
    const backendKind=displayType==="danger"?"danger":"help";
    const valid=(PLACE_CATEGORY_OPTIONS[displayType]||[]).map(x=>x[0]);
    let category=document.getElementById("hazardCategory")?.value||"other"; if(!valid.includes(category))category=valid[0]||"other";
    if(!textValue){if(errorEl){errorEl.innerText="気づいたことを一言入力してください。";errorEl.classList.remove("hidden");}return;}
    if(!navigator.onLine){if(errorEl){errorEl.innerText="新しい記録の家族共有には通信が必要です。";errorEl.classList.remove("hidden");}return;}
    let latitude=null,longitude=null,locationLabel="";
    if(mode==="area") {
        locationLabel=normalizeLocationLabel(document.getElementById("hazardAreaSelect")?.value);
        if(!locationLabel){if(errorEl){errorEl.innerText="地区を選んでください。";errorEl.classList.remove("hidden");}return;}
    }
    if(mode==="map"){
        if(!Number.isFinite(hazardSelectedLat)||!Number.isFinite(hazardSelectedLon)){if(errorEl){errorEl.innerText="地図をタップして、覚えている場所を選んでください。";errorEl.classList.remove("hidden");}return;}
        latitude=hazardSelectedLat; longitude=hazardSelectedLon; locationLabel="地図で選んだ場所";
    }
    if(button){button.disabled=true;button.innerText="記録中...";} errorEl?.classList.add("hidden");
    const result=await apiRequest("/api/hazards",{method:"POST",body:JSON.stringify({kind:backendKind,place_type:backendKind,category,place_name:placeName,image:selectedHazardImage||"",text:textValue,latitude,longitude,location_label:locationLabel})},60000);
    if(button){button.disabled=false;button.innerText="記録する";}
    if(!result.ok){if(errorEl){errorEl.innerText=result.error||"記録に失敗しました。";errorEl.classList.remove("hidden");}return;}
    clearHazardImage(); closeHazardPostModal(); triggerPushNotification("まちの記録を追加しました","家族の共有マップに反映しました。"); await pollHazard();
}

function normalizeLocationLabel(value) {
    const text=String(value ?? "").trim();
    if(!text)return "";
    if(["null","undefined","none","nan","(null)","<null>"].includes(text.toLowerCase()))return "";
    return text;
}
function parseCoordinate(value,min,max) {
    if(value===null||value===undefined||value==="")return null;
    const n=Number(value);
    return Number.isFinite(n)&&n>=min&&n<=max?n:null;
}

function makeOfflinePlaceRecord(post) {
    const lat = parseCoordinate(post.latitude ?? post.lat,-90,90);
    const lon = parseCoordinate(post.longitude ?? post.lon,-180,180);
    return {
        id: String(post.id || ""),
        kind: normalizePlaceKind(post),
        category: String(post.category || ""),
        place_name: String(post.place_name || ""),
        text: String(post.text || ""),
        author: String(post.author || ""),
        latitude: lat,
        longitude: lon,
        location_label: normalizeLocationLabel(post.location_label),
        created_at: String(post.created_at || ""),
        cached_offline: true
    };
}

function cachePlacesForOffline(posts) {
    const nextPlaces = (Array.isArray(posts) ? posts : [])
        .slice(0, 100)
        .map(makeOfflinePlaceRecord);
    const before = JSON.stringify(offlineProfile.cachedPlaces || []);
    const after = JSON.stringify(nextPlaces);
    if (before === after) return;

    offlineProfile.cachedPlaces = nextPlaces;
    offlineProfile.placesCachedAt = new Date().toISOString();
    saveOfflineProfile(false);
}

async function pollHazard() {
    if (!appState.accountId) return;
    const syncEl = document.getElementById("hazardSyncStatus");
    const result = await apiRequest("/api/hazards", { method: "GET" }, 10000);
    setServerConnStatus(result.ok);

    if (!result.ok) {
        if (syncEl) {
            syncEl.innerText = result.offline
                ? `オフライン表示：${formatSavedTime(offlineProfile.placesCachedAt)}`
                : "同期エラー（保存情報があれば表示します）";
        }
        renderOfflineCachedHazardsInMainScreen();
        return;
    }

    if (syncEl) syncEl.innerText = `最終同期: ${getJSTNow().toLocaleTimeString("ja-JP")}`;
    appState.hazardPosts = result.data.posts || [];
    saveAppState();
    cachePlacesForOffline(appState.hazardPosts);
    renderHazardPosts(appState.hazardPosts);
}

function renderOfflineCachedHazardsInMainScreen() {
    const cached = Array.isArray(offlineProfile.cachedPlaces) ? offlineProfile.cachedPlaces : [];
    renderHazardPosts(cached);
    const syncEl = document.getElementById("hazardSyncStatus");
    if (syncEl && !navigator.onLine) {
        syncEl.innerText = cached.length
            ? `オフライン：${formatSavedTime(offlineProfile.placesCachedAt)}の保存情報`
            : "オフライン：保存された場所はありません";
    }
}

function hazardMatchesFilter(post, filter=hazardFilter){
    if(filter==="all")return true;
    return placeDisplayType(post)===filter;
}

function setHazardFilter(filter){
    hazardFilter=["all","danger","safe","child110"].includes(filter)?filter:"all";
    const defs=[["hazardFilterAll","all"],["hazardFilterDanger","danger"],["hazardFilterSafe","safe"],["hazardFilterChild110","child110"]];
    defs.forEach(([id,value])=>{const b=document.getElementById(id);if(!b)return;const active=hazardFilter===value;b.style.boxShadow=active?"0 0 0 2px #2563eb inset":"none";b.style.background=active?"#eff6ff":"#fff";b.style.color=active?"#1d4ed8":"#475569";});
    const source=navigator.onLine&&appState.hazardPosts.length?appState.hazardPosts:(offlineProfile.cachedPlaces||[]);
    renderHazardPosts(source);
}

function mapMarkerIcon(type){
    const emoji=type==="danger"?"⚠️":type==="child110"?"🛡️":"🏠";
    return L.divIcon({className:"",html:`<div class="map-emoji-marker ${type}">${emoji}</div>`,iconSize:[34,34],iconAnchor:[17,17]});
}

async function renderHazardOverviewMap(posts=[]){
    const el=document.getElementById("hazardOverviewMap"); if(!el)return;
    if (document.body?.classList.contains("auth-locked") || document.getElementById("screen-hazard")?.classList.contains("hidden")) return;
    const loaded = await ensureLeafletLoaded();
    if(!loaded || typeof L==="undefined"){
        el.innerHTML='<div class="h-full flex items-center justify-center p-5 text-center text-xs text-slate-500">地図を読み込めませんでした。記録一覧と「地区から選ぶ」はそのまま使えます。</div>';
        return;
    }
    if(!hazardOverviewMap){hazardOverviewMap=L.map(el,{zoomControl:true}).setView([AMAKUSA_LAT,AMAKUSA_LON],14);L.tileLayer('https://tile.openstreetmap.jp/{z}/{x}/{y}.png',{maxZoom:19,attribution:'© OpenStreetMap contributors / OSMFJ'}).addTo(hazardOverviewMap);hazardOverviewLayer=L.layerGroup().addTo(hazardOverviewMap);}
    hazardOverviewLayer.clearLayers();
    const points=[];
    (Array.isArray(posts)?posts:[]).filter(p=>hazardMatchesFilter(p)).forEach(post=>{
        const lat=parseCoordinate(post.latitude,-90,90),lon=parseCoordinate(post.longitude,-180,180);if(lat===null||lon===null)return;
        const type=placeDisplayType(post),meta=placeDisplayMeta(post),title=String(post.place_name||getPlaceCategoryLabel(type,post.category||""));
        const marker=L.marker([lat,lon],{icon:mapMarkerIcon(type)}).bindPopup(`<b>${escapeHtml(meta.label)}</b><br>${escapeHtml(title)}${post.text?`<br><span>${escapeHtml(String(post.text))}</span>`:""}`);marker.addTo(hazardOverviewLayer);points.push([lat,lon]);
    });
    if(points.length===1)hazardOverviewMap.setView(points[0],16);else if(points.length>1)hazardOverviewMap.fitBounds(points,{padding:[28,28],maxZoom:16});else hazardOverviewMap.setView([AMAKUSA_LAT,AMAKUSA_LON],14);
    setTimeout(()=>hazardOverviewMap.invalidateSize(),50);
}

function renderHazardPosts(posts=appState.hazardPosts){
    const container=document.getElementById("hazardPostList");if(!container)return;
    const normalized=(Array.isArray(posts)?posts:[]).map(post=>({...post,kind:normalizePlaceKind(post),place_type:normalizePlaceKind(post)}));
    const counts={all:normalized.length,danger:0,safe:0,child110:0};normalized.forEach(p=>counts[placeDisplayType(p)]++);
    [["hazardCountAll","all"],["hazardCountDanger","danger"],["hazardCountSafe","safe"],["hazardCountChild110","child110"]].forEach(([id,key])=>{const el=document.getElementById(id);if(el)el.textContent=String(counts[key]||0);});
    const filtered=normalized.filter(p=>hazardMatchesFilter(p));
    if(!filtered.length){container.innerHTML='<div class="text-center py-10 text-xs text-slate-400 bg-slate-50 rounded-2xl border border-dashed border-slate-300">まだこの種類の記録はありません。<br>普段の生活で気づいたら、安全な場所からあとで残してみよう。</div>';renderHazardOverviewMap(normalized);return;}
    container.innerHTML="";
    filtered.forEach(post=>{
        const type=placeDisplayType(post),meta=placeDisplayMeta(post),category=getPlaceCategoryLabel(type,String(post.category||"")),title=String(post.place_name||"").trim()||category;
        const lat=parseCoordinate(post.latitude,-90,90),lon=parseCoordinate(post.longitude,-180,180),hasLocation=lat!==null&&lon!==null,mapUrl=hasLocation?`https://www.google.com/maps?q=${encodeURIComponent(`${lat},${lon}`)}`:"";
        const date=post.created_at?new Date(post.created_at).toLocaleDateString("ja-JP",{timeZone:"Asia/Tokyo"}):"";
        const card=document.createElement("article");card.className="bg-white border border-slate-200 rounded-2xl p-4 shadow-sm";
        const safeImage=String(post.image||"").startsWith("data:image/")?post.image:"";
        card.innerHTML=`<div class="flex items-start justify-between gap-3"><div><span class="inline-flex rounded-full px-2.5 py-1 text-[10px] font-black ${type==="danger"?"bg-orange-100 text-orange-800":type==="child110"?"bg-blue-100 text-blue-800":"bg-emerald-100 text-emerald-800"}">${meta.icon} ${meta.label}</span><h4 class="font-black text-slate-800 mt-2">${escapeHtml(title)}</h4><p class="text-[10px] text-slate-400 mt-1">${escapeHtml(category)}</p></div><span class="text-[10px] text-slate-400">${escapeHtml(date)}</span></div>${safeImage?`<img src="${escapeHtml(safeImage)}" class="w-full h-36 object-cover rounded-xl mt-3" alt="記録した場所の写真">`:""}<p class="text-xs text-slate-700 leading-relaxed mt-3">${escapeHtml(String(post.text||""))}</p><div class="mt-3 flex flex-wrap items-center gap-2">${normalizeLocationLabel(post.location_label)?`<span class="text-[10px] bg-slate-50 border border-slate-200 rounded-full px-2 py-1">📍 ${escapeHtml(normalizeLocationLabel(post.location_label))}</span>`:""}${mapUrl?`<a href="${mapUrl}" target="_blank" rel="noopener noreferrer" class="text-[10px] text-sky-700 font-black underline">地図で確認</a>`:""}</div>`;
        container.appendChild(card);
    });
    renderHazardOverviewMap(normalized);
    renderHomeRecentPlace();
}

/* =====================================================
   防災・天気クイズ
===================================================== */
async function openQuizScreen() {
    randomSingleQuizMode = false;
    openScreen("quiz");
}
function openRandomQuizScreen() {
    randomSingleQuizMode = true;
    openScreen("quiz");
}

function updateQuizModeButtons() {
    const definitions = [
        ["quizModeScenario", "scenario"],
        ["quizModeKnowledge", "knowledge"],
        ["quizModeMixed", "mixed"]
    ];
    definitions.forEach(([id, mode]) => {
        const button = document.getElementById(id);
        if (!button) return;
        const active = quizMode === mode;
        button.className = active
            ? "bg-amber-500 text-white border border-amber-500 rounded-xl py-2 text-[11px] font-black"
            : "bg-white text-slate-600 border border-slate-200 rounded-xl py-2 text-[11px] font-black";
    });

    const description = document.getElementById("quizModeDescription");
    if (description) {
        description.innerText = quizMode === "scenario"
            ? "場所や天気を見て、「今ならどうする？」を考えます。"
            : quizMode === "knowledge"
                ? "天気や防災について知っていることを確かめます。"
                : "考える問題と知識問題の両方にチャレンジします。";
    }
}

function shuffleQuizItems(items) {
    const copied = [...items];
    for (let i = copied.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [copied[i], copied[j]] = [copied[j], copied[i]];
    }
    return copied;
}

function applyQuizMode() {
    const scenarioItems = allQuizQuestions.filter(item => item.type === "scenario");
    const knowledgeItems = allQuizQuestions.filter(item => item.type !== "scenario");

    if (randomSingleQuizMode) {
        quizQuestions = shuffleQuizItems(allQuizQuestions).slice(0, 1);
    } else if (quizMode === "scenario") {
        quizQuestions = scenarioItems.length ? shuffleQuizItems(scenarioItems) : shuffleQuizItems(allQuizQuestions);
    } else if (quizMode === "knowledge") {
        quizQuestions = knowledgeItems.length ? shuffleQuizItems(knowledgeItems) : shuffleQuizItems(allQuizQuestions);
    } else {
        quizQuestions = shuffleQuizItems(allQuizQuestions);
    }

    quizIndex = 0;
    quizAnswered = false;
    quizScore = { answered: 0, correct: 0 };
    updateQuizModeButtons();
    updateQuizScore();
    renderQuizQuestion();
}

function setQuizMode(mode) {
    quizMode = ["scenario", "knowledge", "mixed"].includes(mode) ? mode : "scenario";
    updateQuizModeButtons();
    if (allQuizQuestions.length > 0) {
        applyQuizMode();
    }
}

async function loadQuizIfNeeded() {
    updateQuizModeButtons();
    if (allQuizQuestions.length > 0) {
        if (!quizQuestions.length) applyQuizMode();
        else renderQuizQuestion();
        return;
    }

    const loading = document.getElementById("quizLoading");
    const area = document.getElementById("quizArea");
    if (loading) {
        loading.innerText = "問題を読み込んでいます...";
        loading.classList.remove("hidden");
    }

    try {
        const response = await fetch("/quiz.json", { cache: "no-cache" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const parsed = await response.json();
        allQuizQuestions = Array.isArray(parsed)
            ? parsed.filter(item => item && item.q && item.a)
            : [];
        if (allQuizQuestions.length === 0) throw new Error("問題がありません");
        if (loading) loading.classList.add("hidden");
        if (area) area.classList.remove("hidden");
        applyQuizMode();
    } catch (error) {
        console.error("クイズ読み込みエラー:", error);
        if (loading) {
            loading.innerText = "クイズを読み込めませんでした。オフライン保存がまだ終わっていない場合は、一度通信できる時に開いてください。";
        }
    }
}

function parseQuizQuestion(item) {
    const lines = String(item.q || "").split("\n").map(line => line.trim()).filter(Boolean);
    const questionLines = [];
    const choices = [];
    for (const line of lines) {
        const match = line.match(/^(\d+)\.\s*(.+)$/);
        if (match) choices.push({ number: match[1], text: match[2] });
        else questionLines.push(line.replace(/^問題：/, ""));
    }
    const answerMatch = String(item.a || "").match(/正解：\s*(\d+)\./);
    return {
        question: questionLines.join("\n"),
        choices,
        correctNumber: answerMatch ? answerMatch[1] : "",
        explanation: String(item.a || ""),
        type: item.type === "scenario" ? "scenario" : "knowledge",
        topic: String(item.topic || (item.type === "scenario" ? "状況を考える" : "知識を確かめる"))
    };
}

function updateQuizScore() {
    const score = document.getElementById("quizScore");
    if (!score) return;
    score.innerText = quizScore.answered > 0
        ? `${quizScore.answered}問チャレンジ・${quizScore.correct}回よく考えられた`
        : "0問チャレンジ";
}

function renderQuizQuestion() {
    if (!quizQuestions.length) return;
    quizAnswered = false;
    const item = quizQuestions[quizIndex % quizQuestions.length];
    const parsed = parseQuizQuestion(item);

    const progress = document.getElementById("quizProgress");
    const question = document.getElementById("quizQuestion");
    const topic = document.getElementById("quizTopic");
    if (progress) progress.innerText = randomSingleQuizMode ? "今日の1問" : `${quizIndex + 1} / ${quizQuestions.length}`;
    if (question) question.innerText = parsed.question;
    if (topic) topic.innerText = parsed.type === "scenario" ? `💭 ${parsed.topic}` : `📘 ${parsed.topic}`;

    const choicesEl = document.getElementById("quizChoices");
    if (!choicesEl) return;
    choicesEl.innerHTML = "";

    parsed.choices.forEach(choice => {
        const button = document.createElement("button");
        button.className = "w-full text-left bg-slate-50 hover:bg-amber-50 border border-slate-200 rounded-2xl px-4 py-3 text-sm font-bold";
        button.innerText = `${choice.number}. ${choice.text}`;
        button.dataset.choiceNumber = choice.number;
        button.onclick = () => answerQuiz(choice.number, parsed.correctNumber, parsed.explanation, button, parsed.type);
        choicesEl.appendChild(button);
    });

    if (parsed.choices.length === 0) {
        choicesEl.innerHTML = '<div class="bg-rose-50 border border-rose-200 text-rose-700 rounded-2xl p-4 text-xs">この問題の選択肢を読み取れませんでした。</div>';
    }

    const answerBox = document.getElementById("quizAnswerBox");
    answerBox?.classList.add("hidden");
    document.getElementById("quizNextBtn")?.classList.add("hidden");
}

function answerQuiz(selected, correct, explanation, clickedButton, type = "knowledge") {
    if (quizAnswered) return;
    quizAnswered = true;
    const isCorrect = String(selected) === String(correct);
    quizScore.answered += 1;
    if (isCorrect) quizScore.correct += 1;
    updateQuizScore();

    const answerBox = document.getElementById("quizAnswerBox");
    const encouragement = isCorrect
        ? (type === "scenario"
            ? "🌟 いい考え方だね。状況を見て、安全につながる選び方ができたよ。"
            : "🎉 よく分かったね！")
        : (type === "scenario"
            ? "💡 その選び方を考えた理由も大事だよ。ここでは、もう一つ安全な見方を確かめよう。"
            : "💡 おしい！理由を知れば、次は自信を持って選べるよ。");

    if (answerBox) {
        answerBox.innerText = `${encouragement}\n\n${explanation}`;
        answerBox.className = `mt-5 rounded-2xl p-4 text-sm whitespace-pre-line leading-relaxed border ${isCorrect ? "bg-emerald-50 border-emerald-200 text-emerald-900" : "bg-amber-50 border-amber-200 text-amber-900"}`;
    }

    document.querySelectorAll("#quizChoices button").forEach(button => {
        button.disabled = true;
        if (String(button.dataset.choiceNumber) === String(correct)) {
            button.className = "w-full text-left bg-emerald-50 border-2 border-emerald-400 rounded-2xl px-4 py-3 text-sm font-bold text-emerald-900";
        }
    });
    if (clickedButton && !isCorrect) {
        clickedButton.className = "w-full text-left bg-amber-50 border-2 border-amber-300 rounded-2xl px-4 py-3 text-sm font-bold text-amber-900";
    }
    document.getElementById("quizNextBtn")?.classList.remove("hidden");
}

function nextQuizQuestion() {
    if (randomSingleQuizMode && allQuizQuestions.length) {
        quizQuestions = shuffleQuizItems(allQuizQuestions).slice(0, 1);
        quizIndex = 0;
        renderQuizQuestion();
        return;
    }
    if (!quizQuestions.length) return;
    quizIndex = (quizIndex + 1) % quizQuestions.length;
    renderQuizQuestion();
}

/* =====================================================
   ダッシュボード：明日のそなえ
===================================================== */
function getWisdomBankEntries() {
    const own = readSavedArray(accountStorageKey("wisdom"));
    const legacy = readSavedArray("otenkiWisdomBank").map((e,i)=>({...e,id:`legacy-${i}`,legacy:true}));
    return [...own,...legacy];
}

function isReflectionPlanEntry(entry) {
    return !!(entry && entry.type === "tomorrowPlan" && entry.targetDate);
}
function isWisdomComplete(entry) {
    // 旧版の知恵には targetDate がないため、これまで通り完成済みとして扱う。
    return !isReflectionPlanEntry(entry) || !!entry.reflection || entry.status === "reflected";
}
function currentJSTHour() {
    const hour=new Intl.DateTimeFormat("en-US",{timeZone:"Asia/Tokyo",hour:"2-digit",hourCycle:"h23"}).format(new Date());
    return Number(hour);
}
function reflectionIsDue(entry) {
    if(!isReflectionPlanEntry(entry)||isWisdomComplete(entry))return false;
    const target=String(entry.targetDate||""),today=todayDate();
    return target<today || (target===today && currentJSTHour()>=15);
}
function reflectionWaitLabel(entry) {
    const target=String(entry?.targetDate||""),today=todayDate();
    if(target===today)return "今日、実際にやってみたあとに振り返ろう";
    return `${formatPlanTargetDate(target)}になったら振り返ろう`;
}
function getPendingReflectionEntries() {
    return getWisdomBankEntries()
        .filter(reflectionIsDue)
        .sort((a,b)=>String(a.targetDate||a.savedAt||"").localeCompare(String(b.targetDate||b.savedAt||"")));
}
function updateWisdomBankCount() {
    const el = document.getElementById("wisdomBankCount");
    if (el) {
        try { el.innerText = String(getWisdomBankEntries().filter(isWisdomComplete).length); }
        catch { el.innerText = "読込エラー"; }
    }
}

function saveWisdomBankEntry(entry) {
    try {
        const key = accountStorageKey("wisdom"), list = readSavedArray(key);
        const record = {...entry,id:entry.id || newLocalId(),ownerId:appState.accountId,
            savedAt:entry.savedAt || new Date().toISOString()};
        const found = list.findIndex(e=>e.id===record.id);
        if (found>=0) list[found]=record; else list.push(record);
        if (!durableStorageWrite(key,JSON.stringify(list))) throw new Error("StorageUnavailable");
        updateWisdomBankCount();
        return true;
    } catch {
        planMessage("保存できませんでした。ブラウザの保存容量・保存の許可を確認してください。入力内容はそのまま残しています。",false);
        return false;
    }
}


const TOMORROW_PLAN_DRAFT_KEY = "otenkiTomorrowPlanDraft";
let tomorrowPlanState = { step:1, weather:null, items:[], customItems:[], leaveChoice:"", leaveNote:"", cautions:[], cautionNote:"", consultChoice:"", familyDecision:"" };
const TOMORROW_ITEM_LIBRARY = [
 {id:"umbrella",icon:"☂️",label:"傘"},
 {id:"raincoat",icon:"🧥",label:"レインコート"},
 {id:"towel",icon:"🟦",label:"タオル"},
 {id:"water",icon:"🥤",label:"水筒"},
 {id:"hat",icon:"🧢",label:"帽子"},
 {id:"light",icon:"🔦",label:"ライト"},
 {id:"warm",icon:"🧣",label:"防寒具"},
 {id:"boots",icon:"🥾",label:"長ぐつ"},
 {id:"socks",icon:"🧦",label:"替えの靴下"},
 {id:"tissue",icon:"🧻",label:"ハンカチ・ティッシュ"},
 {id:"sunscreen",icon:"🧴",label:"日焼け対策"},
 {id:"gloves",icon:"🧤",label:"手袋"},
 {id:"none",icon:"👌",label:"特になし"},
 {id:"unknown",icon:"❓",label:"まだ分からない"}
];
const TOMORROW_TIME_OPTIONS = [["usual","いつも通り","学校や家族の決まりどおり"],["early5","5分くらい早く","少し余裕を持つ"],["early10","10分くらい早く","雨や風が強い時に余裕を持つ"],["family","家族と相談して決める","送迎や予定変更も相談"],["unknown","まだ分からない","今は決めず相談する"]];
function resetTomorrowPlanState() {
    tomorrowPlanState = {id:newLocalId(),step:1,weather:null,items:[],customItems:[],leaveChoice:"",leaveNote:"",
        cautions:[],cautionNote:"",consultChoice:"",familyDecision:"",saved:false,forecastDate:tomorrowDate()};
}
function saveTomorrowPlanDraft(capture = true) {
    if (tomorrowPlanState.saved) return true;
    if (capture !== false) {
        [["tomorrowPlanTimeNote","leaveNote"],["tomorrowPlanCautionNote","cautionNote"],["tomorrowPlanFamilyDecision","familyDecision"]].forEach(([id,key])=>{
            const el=document.getElementById(id);
            if (el) tomorrowPlanState[key]=el.value.trim();
        });
    }
    const ok=durableStorageWrite(accountStorageKey("draft"),JSON.stringify({...tomorrowPlanState,ownerId:appState.accountId}));
    const status=document.getElementById("tomorrowDraftStatus");
    if(status)status.textContent=ok?"下書きをこの端末に保存しました":"下書きを保存できません。この画面を閉じずに保存設定を確認してください。";
    return ok;
}
function loadTomorrowPlanDraft() {
    const key = accountStorageKey("draft");
    try {
        const stored = durableJsonRead(key, value => value && typeof value === "object" && !Array.isArray(value));
        const p = stored.value;
        if (!p) return;
        if (!p || typeof p!=="object" || (p.ownerId && p.ownerId!==appState.accountId)) return;
        tomorrowPlanState={...tomorrowPlanState,...p,
            step:Math.min(5,Math.max(1,Number(p.step)||1)),
            items:Array.isArray(p.items)?p.items:[],customItems:Array.isArray(p.customItems)?p.customItems.filter(x=>x&&typeof x.id==="string"&&typeof x.label==="string"):[],cautions:Array.isArray(p.cautions)?p.cautions:[]};
        if (p.forecastDate !== tomorrowDate()) {
            tomorrowPlanState.step=1;
            tomorrowPlanState.weather=null;
            tomorrowPlanState.consultChoice="pending";
            tomorrowPlanState.saved=false;
            tomorrowPlanState.forecastDate=tomorrowDate();
        }
    } catch { planMessage("下書きを読み込めませんでした。元の保存データは消していません。",false); }
}
function loadExistingTomorrowPlanForDate() {
    try {
        const date=tomorrowDate();
        const own=readSavedArray(accountStorageKey("wisdom"));
        const entry=[...own].reverse().find(e=>e?.type==="tomorrowPlan"&&e.targetDate===date&&!e.reflection);
        if(!entry)return false;
        tomorrowPlanState={...tomorrowPlanState,id:entry.id||newLocalId(),step:1,weather:entry.weather||null,
            items:Array.isArray(entry.selectedItems)?[...entry.selectedItems]:[],customItems:Array.isArray(entry.customItems)?entry.customItems.filter(x=>x&&typeof x.id==="string"&&typeof x.label==="string"):[],leaveChoice:entry.leaveChoice||"",leaveNote:entry.leaveNote||"",
            cautions:Array.isArray(entry.cautions)?[...entry.cautions]:[],cautionNote:entry.cautionNote||"",
            consultChoice:entry.familyDecision?"decided":"pending",familyDecision:entry.familyDecision||"",saved:false,forecastDate:date};
        return true;
    } catch { return false; }
}
function openTomorrowPlan() {
    resetTomorrowPlanState();
    const draftKey=accountStorageKey("draft");
    const hasDraft=durableStorageRead(draftKey).value!==null;
    if(hasDraft) loadTomorrowPlanDraft(); else loadExistingTomorrowPlanForDate();
    document.getElementById("tomorrowPlanSaveMessage")?.classList.add("hidden");
    openScreen("tomorrow-plan");
    void fetchTomorrowForPlan();
}
function renderTomorrowPlan() {
    const step=+tomorrowPlanState.step||1;
    document.querySelectorAll("[data-tomorrow-step]").forEach(el=>el.classList.toggle("hidden",+el.dataset.tomorrowStep!==step));
    document.querySelectorAll("[data-tomorrow-step-dot]").forEach(el=>el.className=`h-2 rounded-full ${+el.dataset.tomorrowStepDot<=step?"bg-white":"bg-white/30"}`);
    [["tomorrowPlanTimeNote","leaveNote"],["tomorrowPlanCautionNote","cautionNote"],["tomorrowPlanFamilyDecision","familyDecision"]].forEach(([id,key])=>{
        const el=document.getElementById(id); if(el)el.value=tomorrowPlanState[key]||"";
    });
    renderTomorrowWeatherCard(); renderTomorrowItemChoices(); renderTomorrowTimeChoices();
    renderTomorrowCautionChoices(); renderTomorrowConsultChoices(); renderTomorrowPlanSummary();
}
async function fetchTomorrowForPlan() {
    const epoch=authEpoch, draftId=tomorrowPlanState.id;
    const forecast=await getTomorrowForecast();
    if (epoch!==authEpoch || draftId!==tomorrowPlanState.id) return;
    tomorrowPlanState.weather=forecast;
    renderTomorrowWeatherCard(); renderTomorrowItemChoices(); renderTomorrowCautionChoices();
    saveTomorrowPlanDraft(false);
}
function tomorrowWeatherFlags() {
    const w=tomorrowPlanState.weather||{},d=String(w.description||"");
    const p=numberOrNaN(w.pop),v=numberOrNaN(w.wind??w.windSpeed),t=numberOrNaN(w.tempMax??w.temperature);
    return {rain:/雨|降水/.test(d)||(Number.isFinite(p)&&p>=.4),thunder:/雷/.test(d),
        snow:/雪/.test(d),windy:Number.isFinite(v)&&v>=7,hot:Number.isFinite(t)&&t>=30,veryHot:Number.isFinite(t)&&t>=33};
}
function renderTomorrowWeatherCard() {
    const w=tomorrowPlanState.weather, q=id=>document.getElementById(id);
    const show=(id,text)=>{if(q(id))q(id).textContent=text;};
    if(!w) {
        show("tomorrowPlanWeather","明日の予報はまだ確認できていません");
        show("tomorrowPlanTemp","--℃ / --℃");show("tomorrowPlanRain","降水確率 --%");show("tomorrowPlanWind","風 --m/s");
        show("tomorrowPlanWeatherAdvice","通信できる時に更新してください。今の天気を明日の予報の代わりには使いません。");return;
    }
    show("tomorrowPlanWeather",w.description);
    const fmt=(n,round=true)=>Number.isFinite(numberOrNaN(n))?(round?Math.round(n):Number(n).toFixed(1)):"--";
    show("tomorrowPlanTemp",`${fmt(w.tempMax)}℃ / ${fmt(w.tempMin)}℃`);
    show("tomorrowPlanRain",`予報時間帯の最大降水確率 ${Number.isFinite(numberOrNaN(w.pop))?Math.round(w.pop*100):"--"}%`);
    show("tomorrowPlanWind",`風 ${fmt(w.wind,false)}m/s`);
    show("tomorrowPlanWeatherAdvice",`${w.forecastDate} の予報・${w.cached?"保存済み":"取得"} ${formatSavedTime(w.fetchedAt)}。予報は変わるので、出かける前にも家族と確認しよう。`);
}
function recommendedTomorrowItems(){const f=tomorrowWeatherFlags(),x=[];if(f.rain)x.push("umbrella","towel","boots","socks");if(f.rain&&f.windy)x.push("raincoat");if(f.hot)x.push("water","hat","sunscreen");if(f.snow)x.push("warm","gloves");return[...new Set(x)]}
function toggleTomorrowItem(id) {
    let set=new Set(tomorrowPlanState.items);
    if(["none","unknown"].includes(id))set=new Set(set.has(id)?[]:[id]);
    else {set.delete("none");set.delete("unknown");set.has(id)?set.delete(id):set.add(id);}
    tomorrowPlanState.items=[...set];saveTomorrowPlanDraft();renderTomorrowItemChoices();
}
function addTomorrowCustomItem() {
    const input=document.getElementById("tomorrowCustomItemInput");
    const label=String(input?.value||"").trim().replace(/\s+/g," ").slice(0,30);
    if(!label){ input?.focus(); return; }
    const existing=[...TOMORROW_ITEM_LIBRARY,...(tomorrowPlanState.customItems||[])].some(x=>String(x.label||"").toLocaleLowerCase("ja")===label.toLocaleLowerCase("ja"));
    if(existing){
        const hint=document.getElementById("tomorrowCustomItemHint");
        if(hint)hint.textContent="同じ名前の持ち物があります。上のボタンから選んでね。";
        input?.focus(); return;
    }
    if((tomorrowPlanState.customItems||[]).length>=10){
        const hint=document.getElementById("tomorrowCustomItemHint");
        if(hint)hint.textContent="自分で追加できる持ち物は10個までです。";
        return;
    }
    const item={id:`custom_${newLocalId().replace(/[^a-zA-Z0-9_-]/g,"")}`,label};
    tomorrowPlanState.customItems=[...(tomorrowPlanState.customItems||[]),item];
    tomorrowPlanState.items=[...new Set([...(tomorrowPlanState.items||[]).filter(x=>!["none","unknown"].includes(x)),item.id])];
    if(input)input.value="";
    const hint=document.getElementById("tomorrowCustomItemHint");
    if(hint)hint.textContent="追加した持ち物も下書きと『明日のそなえ』に保存されます。";
    saveTomorrowPlanDraft(); renderTomorrowItemChoices(); input?.focus();
}
function removeTomorrowCustomItem(id) {
    tomorrowPlanState.customItems=(tomorrowPlanState.customItems||[]).filter(x=>x.id!==id);
    tomorrowPlanState.items=(tomorrowPlanState.items||[]).filter(x=>x!==id);
    saveTomorrowPlanDraft(); renderTomorrowItemChoices();
}
function renderTomorrowItemChoices(){
    const c=document.getElementById("tomorrowPlanItemChoices");if(!c)return;
    const selected=new Set(tomorrowPlanState.items||[]),recommended=new Set(recommendedTomorrowItems());
    const base=TOMORROW_ITEM_LIBRARY.map(i=>`<button type="button" onclick="toggleTomorrowItem('${i.id}')" class="tomorrow-choice-card relative rounded-2xl border p-4 sm:p-5 text-left ${selected.has(i.id)?"choice-selected":"border-slate-200 bg-white"}" aria-pressed="${selected.has(i.id)}">${recommended.has(i.id)?'<span class="absolute right-2 top-2 text-[9px] bg-amber-100 text-amber-800 rounded-full px-2 py-0.5 font-black">天気から候補</span>':""}<div class="text-2xl">${i.id==="towel"?PREPARATION_ITEMS.towel.iconHtml:i.icon}</div><p class="text-sm font-black mt-2">${escapeHtml(i.label)}</p></button>`).join("");
    const custom=(tomorrowPlanState.customItems||[]).map(i=>`<div class="relative"><button type="button" onclick="toggleTomorrowItem('${i.id}')" class="tomorrow-choice-card w-full rounded-2xl border p-4 sm:p-5 pr-10 text-left ${selected.has(i.id)?"choice-selected":"border-slate-200 bg-white"}" aria-pressed="${selected.has(i.id)}"><div class="text-2xl">🎒</div><p class="text-sm font-black mt-2">${escapeHtml(i.label)}</p></button><button type="button" onclick="event.stopPropagation();removeTomorrowCustomItem('${i.id}')" class="absolute top-2 right-2 w-7 h-7 rounded-full bg-slate-100 text-slate-500 text-xs font-black" aria-label="${escapeHtml(i.label)}を削除">×</button></div>`).join("");
    c.innerHTML=base+custom;
}
function chooseTomorrowTime(id){tomorrowPlanState.leaveChoice=id;saveTomorrowPlanDraft();renderTomorrowTimeChoices();}
function renderTomorrowTimeChoices(){const c=document.getElementById("tomorrowPlanTimeChoices");if(!c)return;c.innerHTML=TOMORROW_TIME_OPTIONS.map(([id,l,n])=>`<button onclick="chooseTomorrowTime('${id}')" class="tomorrow-choice-card rounded-2xl border p-4 sm:p-5 text-left ${tomorrowPlanState.leaveChoice===id?"choice-selected":"border-slate-200 bg-white"}" aria-pressed="${tomorrowPlanState.leaveChoice===id}"><p class="font-black">${escapeHtml(l)}</p><p class="text-[11px] text-slate-500 mt-1">${escapeHtml(n)}</p></button>`).join("");}
function cautionLibraryForTomorrow(){const f=tomorrowWeatherFlags(),x=[["unknown","❓","まだ分からないので家族と相談する"],["route","👀","いつもの通学路の注意点を家族と確認"],["traffic","🚗","車・自転車・見通しに気をつける"],["adult","🧑","困ったら家族・先生・頼れる大人に相談"]];if(f.rain)x.unshift(["wet","☔","すべりやすい所・水たまりに注意"]);if(f.windy)x.unshift(["wind","💨","看板・木の枝・飛ばされる物から離れる"]);if(f.thunder)x.unshift(["thunder","⛈️","雷が近づいたら丈夫な建物へ移る"]);if(f.hot)x.unshift(["heat","🥵","水分をとって、無理せず休む"]);return x;}
function toggleTomorrowCaution(id){const s=new Set(tomorrowPlanState.cautions||[]);s.has(id)?s.delete(id):s.add(id);tomorrowPlanState.cautions=[...s];saveTomorrowPlanDraft();renderTomorrowCautionChoices();}
function renderTomorrowCautionChoices(){const c=document.getElementById("tomorrowPlanCautionChoices");if(!c)return;const s=new Set(tomorrowPlanState.cautions||[]);c.innerHTML=cautionLibraryForTomorrow().map(([id,ic,l])=>`<button onclick="toggleTomorrowCaution('${id}')" class="tomorrow-choice-card rounded-2xl border p-4 sm:p-5 text-left flex gap-3 items-center ${s.has(id)?"choice-selected":"border-slate-200 bg-white"}" aria-pressed="${s.has(id)}"><span class="text-2xl">${ic}</span><span class="text-sm font-black">${escapeHtml(l)}</span></button>`).join("");}
function chooseTomorrowConsult(id){tomorrowPlanState.consultChoice=id;saveTomorrowPlanDraft();renderTomorrowConsultChoices();renderTomorrowPlanSummary();}
function renderTomorrowConsultChoices(){const c=document.getElementById("tomorrowPlanConsultChoices");if(!c)return;const o=[["decided","✅ 自分で考えて、家族とも確認できた"],["consult","👨‍👩‍👧‍👦 家族と相談中（下書き保存）"],["pending","❓ まだ決めない・相談待ち"]];c.innerHTML=o.map(([id,l])=>`<button onclick="chooseTomorrowConsult('${id}')" class="tomorrow-choice-card rounded-2xl border p-4 sm:p-5 text-left font-black ${tomorrowPlanState.consultChoice===id?"rule-choice-selected":"border-slate-200 bg-white"}" aria-pressed="${tomorrowPlanState.consultChoice===id}">${l}</button>`).join("");document.getElementById("tomorrowPlanConsultBox")?.classList.toggle("hidden",!["consult","decided"].includes(tomorrowPlanState.consultChoice));}
function tomorrowItemLabels(ids) {
    const all=[...TOMORROW_ITEM_LIBRARY,...(tomorrowPlanState.customItems||[])];
    const map=Object.fromEntries(all.map(x=>[x.id,x.label]));
    return(ids||[]).map(id=>map[id]||PREPARATION_ITEMS[id]?.label||id);
}
function tomorrowTimeLabel(id){const m=TOMORROW_TIME_OPTIONS.find(x=>x[0]===id);return m?m[1]:"まだ決めていない"}
function tomorrowCautionLabels(ids) {
    const names={route:"いつもの通学路の注意点を家族と確認",traffic:"車・自転車・見通しに注意",
        adult:"困ったら家族・先生・頼れる大人に相談",wet:"すべりやすい所・水たまりに注意",
        wind:"看板・木の枝・飛ばされる物から離れる",thunder:"雷が近づいたら丈夫な建物へ",
        heat:"水分をとり、無理せず休む",unknown:"まだ分からないので相談する"};
    return (ids||[]).map(id=>names[id]||id);
}
function renderTomorrowPlanSummary() {
    const el=document.getElementById("tomorrowPlanSummary");if(!el)return;
    const p=tomorrowPlanState;
    el.innerHTML=`<p class="text-xs font-black text-slate-500">明日のそなえメモ</p>
        <div class="mt-3 space-y-2 text-sm">
        <p><b>天気：</b>${escapeHtml(p.weather?.description||"未取得")}</p>
        <p><b>持ち物：</b>${escapeHtml(tomorrowItemLabels(p.items).join("・")||"未選択")}</p>
        <p><b>出る時間：</b>${escapeHtml(p.leaveNote||tomorrowTimeLabel(p.leaveChoice))}</p>
        <p><b>気をつけること：</b>${escapeHtml([...tomorrowCautionLabels(p.cautions),p.cautionNote].filter(Boolean).join("・")||"未選択")}</p>
        <p><b>家族と決めたこと：</b>${escapeHtml(p.familyDecision||"まだ相談・確認していない")}</p></div>`;
}
function goTomorrowPlanStep(step) {
    saveTomorrowPlanDraft();
    tomorrowPlanState.step=Math.max(1,Math.min(5,Number(step)||1));
    saveTomorrowPlanDraft(false);renderTomorrowPlan();
    window.scrollTo({top:0,behavior:"auto"});
}
function saveTomorrowPlan() {
    if(tomorrowPlanState.saved) {planMessage("この明日のそなえは保存済みです。実際にやったあとで振り返ろう。",true);return;}
    const draftOK=saveTomorrowPlanDraft();
    const p=tomorrowPlanState;
    if(!draftOK) {planMessage("保存できませんでした。入力内容は消していません。",false);return;}
    if(p.consultChoice!=="decided") {
        planMessage("相談待ちの下書きとして保存しました。次に「明日のそなえ」を開くと続きを確認できます。決まったら「家族とも確認できた」を選んでください。",false);
        return;
    }
    if(!p.familyDecision.trim()) {planMessage("家族と確認して決めたことを、一言書いてから保存しよう。",false);return;}
    const flags=tomorrowWeatherFlags(),category=flags.thunder?"雷":flags.snow?"雪":flags.rain&&flags.windy?"雨と強風":flags.rain?"雨":flags.hot?"暑い日":flags.windy?"強風":"ふだん";
    const ok=saveWisdomBankEntry({id:p.id,type:"tomorrowPlan",status:"planned",targetDate:p.forecastDate||tomorrowDate(),category,weather:p.weather,
        selectedItems:[...p.items],customItems:[...(p.customItems||[])],leaveChoice:p.leaveChoice,leaveNote:p.leaveNote,
        cautions:[...p.cautions],cautionNote:p.cautionNote,familyDecision:p.familyDecision,
        summary:{items:tomorrowItemLabels(p.items),time:p.leaveNote||tomorrowTimeLabel(p.leaveChoice),
        cautions:[...tomorrowCautionLabels(p.cautions),p.cautionNote].filter(Boolean)}});
    if(!ok)return;
    p.saved=true;durableStorageDelete(accountStorageKey("draft"));
    updateWisdomBankCount();
    planMessage("明日のそなえを保存しました。明日、実際どうだったか振り返ると『知恵』になります。",true);
}
let wisdomBankFilter="all";
let reflectionState={entryId:"",result:"",learned:"",next:""};
function openWisdomBank(){wisdomBankFilter="all";openScreen("wisdom-bank")}
function wisdomEntryCategory(e){if(e.category)return e.category;if(e.type==="weatherPreparation"){const m={rain:"雨",rainWind:"雨と強風",veryHot:"暑い日",thunder:"雷",heavyRain:"大雨",snow:"雪",auto:"天気"};return m[e.scenario]||"天気"}return"その他"}
function setWisdomBankFilter(f){wisdomBankFilter=f;renderWisdomBank()}
function reflectionResultLabel(value) {
    return {as_planned:"だいたい思った通り",different:"少し違った",surprised:"思っていなかった発見があった"}[value] || "";
}
function openReflection(id) {
    const entry=getWisdomBankEntries().find(e=>e.id===id||e.savedAt===id);
    if(!entry)return;
    if(!isReflectionPlanEntry(entry)){alert("この記録は以前の知恵として保存されています。");return;}
    if(!reflectionIsDue(entry)) {alert(reflectionWaitLabel(entry));return;}
    const r=entry.reflection||{};
    reflectionState={entryId:entry.id,result:r.result||"",learned:r.learned||"",next:r.next||""};
    openScreen("reflection");
    renderReflectionScreen();
}
function renderReflectionScreen() {
    const entry=getWisdomBankEntries().find(e=>e.id===reflectionState.entryId);
    if(!entry){backToHome();return;}
    const summary=entry.summary||{};
    const items=Array.isArray(summary.items)?summary.items:tomorrowItemLabels(entry.selectedItems||[]);
    const cautions=Array.isArray(summary.cautions)?summary.cautions:tomorrowCautionLabels(entry.cautions||[]);
    const box=document.getElementById("reflectionPlanSummary");
    if(box) box.innerHTML=`<p class="text-xs font-black text-sky-600">${escapeHtml(formatPlanTargetDate(entry.targetDate))}に考えたこと</p>
        <h3 class="text-lg font-black text-slate-900 mt-2">${escapeHtml(entry.familyDecision||"家族と決めた明日のそなえ")}</h3>
        <div class="mt-3 grid gap-1.5 text-xs text-slate-700">
            <p><b>持ち物：</b>${escapeHtml(items.join("・")||"記録なし")}</p>
            <p><b>出る時間：</b>${escapeHtml(summary.time||entry.leaveNote||tomorrowTimeLabel(entry.leaveChoice))}</p>
            <p><b>気をつけること：</b>${escapeHtml(cautions.join("・")||"記録なし")}</p>
        </div>`;
    const learned=document.getElementById("reflectionLearned");if(learned)learned.value=reflectionState.learned||"";
    const next=document.getElementById("reflectionNext");if(next)next.value=reflectionState.next||"";
    document.querySelectorAll("[data-reflection-result]").forEach(button=>{
        button.classList.toggle("reflection-selected",button.dataset.reflectionResult===reflectionState.result);
        button.setAttribute("aria-pressed",String(button.dataset.reflectionResult===reflectionState.result));
    });
    document.getElementById("reflectionSaveMessage")?.classList.add("hidden");
}
function chooseReflectionResult(value) {
    if(!["as_planned","different","surprised"].includes(value))return;
    reflectionState.result=value;
    document.querySelectorAll("[data-reflection-result]").forEach(button=>{
        const selected=button.dataset.reflectionResult===value;
        button.classList.toggle("reflection-selected",selected);
        button.setAttribute("aria-pressed",String(selected));
    });
}
function reflectionMessage(message,ok) {
    const el=document.getElementById("reflectionSaveMessage");if(!el)return;
    el.className=`mt-4 rounded-2xl p-3 text-sm border ${ok?"bg-emerald-50 border-emerald-200 text-emerald-900":"bg-amber-50 border-amber-200 text-amber-900"}`;
    el.textContent=message;
}
function saveReflection() {
    const entry=getWisdomBankEntries().find(e=>e.id===reflectionState.entryId);
    if(!entry){reflectionMessage("元のそなえを見つけられませんでした。保存データは変更していません。",false);return;}
    if(!reflectionIsDue(entry)){reflectionMessage(reflectionWaitLabel(entry),false);return;}
    const learned=document.getElementById("reflectionLearned")?.value.trim()||"";
    const next=document.getElementById("reflectionNext")?.value.trim()||"";
    if(!reflectionState.result){reflectionMessage("まず『思っていたのと比べてどうだった？』を選んでね。",false);return;}
    if(!learned){reflectionMessage("やってみて分かったことを、一言でも書いてみよう。",false);return;}
    if(!next){reflectionMessage("次に似た日がきたらどうしたいか、一言書いてみよう。",false);return;}
    const reflectedAt=new Date().toISOString();
    const ok=saveWisdomBankEntry({...entry,status:"reflected",reflection:{result:reflectionState.result,learned,next,reflectedAt}});
    if(!ok){reflectionMessage("保存できませんでした。入力内容は消していません。",false);return;}
    reflectionState={entryId:entry.id,result:reflectionState.result,learned,next};
    updateWisdomBankCount();renderHomeWisdomPreview();renderHomeReflectionPrompt();
    reflectionMessage("知恵貯金に入りました。次に似た日がきたら、この知恵をヒントにまた考えよう。",true);
    setTimeout(()=>openWisdomBank(),450);
}
function renderWisdomBank() {
    let entries;
    try {entries=getWisdomBankEntries().slice().reverse();}
    catch {document.getElementById("wisdomBankList").textContent="保存データを読み込めません。元のデータは変更していません。";return;}
    const completedCount=entries.filter(isWisdomComplete).length;
    const total=document.getElementById("wisdomBankTotal");if(total)total.textContent=String(completedCount);
    const filters=["all",...new Set(entries.map(wisdomEntryCategory))], box=document.getElementById("wisdomBankFilters");
    if(box) {
        box.replaceChildren();
        filters.forEach(filter=>{
            const b=document.createElement("button");b.type="button";
            b.className="rounded-full px-3 py-2 text-xs font-black border "+(wisdomBankFilter===filter?"bg-amber-500 text-white":"bg-white border-amber-200 text-amber-800");
            b.textContent=filter==="all"?"すべて":filter;b.onclick=()=>setWisdomBankFilter(filter);box.append(b);
        });
    }
    const list=document.getElementById("wisdomBankList");if(!list)return;
    const visible=wisdomBankFilter==="all"?entries:entries.filter(e=>wisdomEntryCategory(e)===wisdomBankFilter);
    list.replaceChildren();
    if(!visible.length) {
        list.innerHTML='<p class="p-5">まだ知恵がありません。「あした、どうする？」で考えて、実際にやったあと振り返ってみよう。</p>';return;
    }
    visible.forEach(entry=>{
        const summary=entry.summary||{}, items=Array.isArray(summary.items)?summary.items:tomorrowItemLabels(entry.selectedItems||[]);
        const cautions=Array.isArray(summary.cautions)?summary.cautions:tomorrowCautionLabels(entry.cautions||[]);
        const pending=isReflectionPlanEntry(entry)&&!isWisdomComplete(entry);
        const due=reflectionIsDue(entry);
        const card=document.createElement("article");card.className="wisdom-entry-card rounded-3xl border border-amber-200 bg-white p-5 shadow-sm";
        const title=entry.familyDecision||items.join("・")||"以前に考えたこと";
        const category=wisdomEntryCategory(entry);
        const savedDate=formatSavedTime(entry.savedAt);
        const reflection=entry.reflection||{};
        card.innerHTML=`<div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex flex-wrap gap-2 items-center"><span class="inline-flex items-center rounded-full bg-amber-100 text-amber-800 px-3 py-1 text-[10px] font-black">${escapeHtml(category)}</span>
                ${pending?'<span class="inline-flex items-center rounded-full bg-emerald-100 text-emerald-800 px-3 py-1 text-[10px] font-black">🌱 知恵のタネ</span>':'<span class="inline-flex items-center rounded-full bg-yellow-100 text-yellow-800 px-3 py-1 text-[10px] font-black">🐷 知恵</span>'}</div>
                <time class="text-[10px] text-slate-400 font-bold">${escapeHtml(savedDate)}</time>
            </div>
            ${entry.legacy?'<p class="text-xs text-slate-500 mt-2">以前の端末共通の記録（作成者は特定できません）</p>':""}
            ${pending&&entry.targetDate?`<p class="text-xs text-emerald-700 font-bold mt-2">${escapeHtml(formatPlanTargetDate(entry.targetDate))}に実際どうだったか振り返ると、知恵になります。</p>`:""}
            <h3 class="text-lg font-black text-slate-900 mt-3">${escapeHtml(title)}</h3>
            <div class="mt-3 grid gap-2 text-sm text-slate-700">
                <p><b>持ち物：</b>${escapeHtml(items.join("・")||"記録なし")}</p>
                <p><b>時間：</b>${escapeHtml(summary.time||entry.leaveNote||tomorrowTimeLabel(entry.leaveChoice))}</p>
                <p><b>気をつけること：</b>${escapeHtml(cautions.join("・")||"記録なし")}</p>
            </div>
            ${reflection.learned?`<div class="mt-4 rounded-2xl bg-amber-50 border border-amber-100 p-4 text-sm"><p class="text-[10px] font-black text-amber-700">やってみて分かったこと</p><p class="font-bold mt-1">${escapeHtml(reflection.learned)}</p>${reflection.next?`<p class="text-[10px] font-black text-amber-700 mt-3">次はどうする？</p><p class="font-bold mt-1">${escapeHtml(reflection.next)}</p>`:""}</div>`:""}`;
        const button=document.createElement("button");button.type="button";button.className="mt-4 w-full rounded-2xl py-3.5 text-sm font-black shadow-sm";
        if(pending) {
            if(due){button.className+=" bg-emerald-600 hover:bg-emerald-700 text-white";button.textContent="🌱 やってみて、どうだった？";button.onclick=()=>openReflection(entry.id);}
            else {button.className+=" bg-slate-100 text-slate-500 cursor-not-allowed";button.disabled=true;button.textContent=reflectionWaitLabel(entry);}
        } else {
            button.className+=" bg-sky-600 hover:bg-sky-700 text-white";button.textContent="🔁 この知恵を使って、もう一度考える";button.onclick=()=>reuseWisdomEntry(entry.id||entry.savedAt);
        }
        card.append(button);list.append(card);
    });
}
function reuseWisdomEntry(id) {
    const entry=getWisdomBankEntries().find(e=>e.id===id||e.savedAt===id);
    if(!entry)return;
    resetTomorrowPlanState();
    tomorrowPlanState.items=(entry.selectedItems||[]).map(x=>({flashlight:"light",warmClothes:"warm"}[x]||x));
    tomorrowPlanState.customItems=Array.isArray(entry.customItems)?entry.customItems.filter(x=>x&&typeof x.id==="string"&&typeof x.label==="string"):[];
    tomorrowPlanState.leaveChoice=entry.leaveChoice||"";tomorrowPlanState.leaveNote=entry.leaveNote||"";
    tomorrowPlanState.cautions=Array.isArray(entry.cautions)?[...entry.cautions]:[];
    tomorrowPlanState.cautionNote=entry.cautionNote||"";
    // 過去の家族確認や天気を「今回も確認済み」として引き継がない。
    openScreen("tomorrow-plan");saveTomorrowPlanDraft(false);void fetchTomorrowForPlan();
}
async function openTomorrowPreparation() {
    openTomorrowPlan();
}

async function fetchTomorrowDashboard() {
    const epoch=authEpoch;
    const data=await getTomorrowForecast();
    if(epoch!==authEpoch)return;
    const set=(id,text)=>{const el=document.getElementById(id);if(el)el.textContent=text;};
    if(!data) {
        set("dashboardTomorrowWeather","明日の予報を取得できません");
        set("dashboardTomorrowTemp","--℃ / --℃");set("dashboardTomorrowRain","未取得");
        set("tomorrowMascotMessage","明日の予定から考えてみよう。天気は通信できる時に確認してね。");return;
    }
    set("dashboardTomorrowWeather",`${data.description}${data.cached?"（保存済み予報）":""}`);
    const fmt=n=>Number.isFinite(numberOrNaN(n))?Math.round(n):"--";
    set("dashboardTomorrowTemp",`${fmt(data.tempMax)}℃ / ${fmt(data.tempMin)}℃`);
    set("dashboardTomorrowRain",`予報の最大降水確率 ${Number.isFinite(numberOrNaN(data.pop))?Math.round(data.pop*100):"--"}%`);
    set("tomorrowMascotMessage",`${data.forecastDate} の天気から、持ち物や気をつけたいことを考えよう。`);
}


function renderHomeFamilyPlan() {
    loadOfflineProfile();
    const plan = offlineProfile.familyPlan || {};
    const meeting = document.getElementById("homeMeetingPlace");
    const noContact = document.getElementById("homeNoContactPlan");
    if (meeting) meeting.textContent = plan.primaryMeeting || "まだ決めていません";
    if (noContact) noContact.textContent = plan.noContactRule || "まだ決めていません";
}

function renderHomeWisdomPreview() {
    const el = document.getElementById("homeWisdomPreview");
    if (!el) return;
    try {
        const entries = getWisdomBankEntries().filter(isWisdomComplete);
        const last = entries[entries.length - 1];
        if (!last) {
            el.textContent = "実際にやって振り返ったことが、次の『どうする？』のヒントになるよ。";
            return;
        }
        const reflection = last.reflection || {};
        const summary = last.summary || {};
        const pieces = [reflection.next, reflection.learned, last.familyDecision, ...(summary.cautions || []), ...(summary.items || [])].filter(Boolean);
        el.textContent = pieces[0] || "前に考えたことが、次の判断のヒントになるよ。";
    } catch {
        el.textContent = "知恵貯金はこの端末にそのまま保存されています。";
    }
}

function formatPlanTargetDate(value) {
    const text=String(value||"");
    const match=text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return match ? `${Number(match[2])}月${Number(match[3])}日` : text;
}
function renderHomeReflectionPrompt() {
    const card=document.getElementById("homeReflectionCard");
    if(!card)return;
    try {
        const entry=getPendingReflectionEntries()[0];
        if(!entry){card.classList.add("hidden");return;}
        card.dataset.entryId=entry.id||"";
        const preview=document.getElementById("homeReflectionPreview");
        const date=document.getElementById("homeReflectionDate");
        const title=document.getElementById("homeReflectionTitle");
        if(title) title.textContent=entry.targetDate===todayDate()?"きょうのこと、ふりかえってみる？":`${formatPlanTargetDate(entry.targetDate)}のこと、ふりかえってみる？`;
        if(preview) preview.textContent=entry.familyDecision || "前に考えたそなえを、実際どうだったか振り返ろう。";
        if(date) date.textContent=`${formatPlanTargetDate(entry.targetDate)}のそなえ`;
        card.classList.remove("hidden");
    } catch { card.classList.add("hidden"); }
}
function openPendingReflection() {
    const entry=getPendingReflectionEntries()[0];
    if(!entry){alert("今、振り返り待ちのそなえはありません。");return;}
    openReflection(entry.id);
}

function placeDisplayType(post = {}) {
    const kind = normalizePlaceKind(post);
    if (kind === "danger") return "danger";
    return String(post.category || "") === "child110" ? "child110" : "safe";
}

function placeDisplayMeta(post = {}) {
    const type = placeDisplayType(post);
    if (type === "danger") return { icon:"⚠️", label:"危ない場所", cls:"danger" };
    if (type === "child110") return { icon:"🛡️", label:"子ども110番の家", cls:"child110" };
    return { icon:"🏠", label:"安全な場所", cls:"safe" };
}

function renderHomeRecentPlace() {
    const box = document.getElementById("homeRecentPlace");
    if (!box) return;
    const source = (appState.hazardPosts && appState.hazardPosts.length) ? appState.hazardPosts : (offlineProfile.cachedPlaces || []);
    const post = source[0];
    if (!post) {
        box.innerHTML = '<div class="home-map-placeholder">📍</div><div><b>まだ記録はありません</b><p>危ない場所も、安心できる場所も、あとから記録できます。</p></div>';
        return;
    }
    const meta = placeDisplayMeta(post);
    const title = String(post.place_name || normalizeLocationLabel(post.location_label) || getPlaceCategoryLabel(placeDisplayType(post), post.category || "") || "まちの記録");
    const text = String(post.text || "");
    box.innerHTML = `<div class="home-map-placeholder">${meta.icon}</div><div><b>${escapeHtml(title)}</b><p><span>${meta.label}</span>${text ? ` ・ ${escapeHtml(text)}` : ""}</p></div>`;
}

async function fetchHomePlaces() {
    if (!appState.accountId) return;
    const result = await apiRequest("/api/hazards", { method:"GET" }, 10000);
    if (!result.ok) return;
    appState.hazardPosts = result.data.posts || [];
    saveAppState();
    cachePlacesForOffline(appState.hazardPosts);
    renderHomeRecentPlace();
}

/* =====================================================
   天気情報取得
===================================================== */
async function fetchRealWeatherWithJST() {
    const descEl = document.getElementById("liveWeatherDesc");
    if (!descEl) return;

    if (!navigator.onLine) {
        renderCachedWeatherOrUnavailable();
        return;
    }

    descEl.innerText = "JST基準で気象データを取得中...";

    try {
        const result = await apiRequest("/api/weather", { method: "GET" }, 15000);
        if (!result.ok) {
            throw new Error(result.error || "天気情報を取得できませんでした。");
        }

        const data = result.data;
        const snapshot = {
            description: String(data.description || data.weather || "天候不明"),
            temperature: Number(data.temperature),
            feelsLike: Number(data.feels_like),
            humidity: Number(data.humidity),
            windSpeed: Number(data.wind_speed),
            fetchedAt: String(data.fetched_at || new Date().toISOString()),
            cachedAt: new Date().toISOString()
        };

        currentWeatherSnapshot = snapshot;
        offlineProfile.lastWeather = snapshot;
        offlineProfile.weatherCachedAt = snapshot.cachedAt;
        saveOfflineProfile(false);
        renderWeatherSnapshot(snapshot, false);
        evaluateJSTWeatherAndAdvice(
            snapshot.description,
            snapshot.windSpeed,
            [],
            snapshot.temperature,
            snapshot.feelsLike,
            false
        );
        updateAutoPreparationFromWeather(snapshot);
    } catch (error) {
        console.error("天気取得エラー:", error);
        if (offlineProfile.lastWeather) {
            renderWeatherSnapshot(offlineProfile.lastWeather, true);
            evaluateJSTWeatherAndAdvice(
                offlineProfile.lastWeather.description,
                offlineProfile.lastWeather.windSpeed,
                [],
                offlineProfile.lastWeather.temperature,
                offlineProfile.lastWeather.feelsLike,
                true
            );
            updateAutoPreparationFromWeather(offlineProfile.lastWeather);
        } else {
            descEl.innerText = `天気情報の取得に失敗しました。${error.message || ""}`;
            const recommendationEl = document.getElementById("lifestyleRecommendation");
            if (recommendationEl) {
                recommendationEl.innerText = "最新の天気は表示できません。下の『今日、何を準備する？』では、雨・強風・暑さなどの場面を自分で選べます。";
            }
            initializePreparationUI();
        }
    }
}

function renderWeatherSnapshot(snapshot, cached = false) {
    const description = String(snapshot?.description || "天候不明");
    const temperature = numberOrNaN(snapshot?.temperature);
    const feelsLike = numberOrNaN(snapshot?.feelsLike);
    const humidity = numberOrNaN(snapshot?.humidity);
    const windSpeed = numberOrNaN(snapshot?.windSpeed);
    const savedTime = snapshot?.cachedAt || snapshot?.fetchedAt || offlineProfile.weatherCachedAt;

    const descEl = document.getElementById("liveWeatherDesc");
    if (descEl) {
        descEl.innerText = cached
            ? `保存した天気：${description} / ${Number.isFinite(temperature) ? temperature.toFixed(1) : "--"}℃ / 風速 ${Number.isFinite(windSpeed) ? windSpeed.toFixed(1) : "--"} m/s（${formatSavedTime(savedTime)}）`
            : `天草市：${description} / 気温: ${Number.isFinite(temperature) ? temperature.toFixed(1) : "--"}℃ / 風速: ${Number.isFinite(windSpeed) ? windSpeed.toFixed(1) : "--"} m/s (JST)`;
    }

    const temperatureEl = document.getElementById("weatherTemperature");
    const feelsLikeEl = document.getElementById("weatherFeelsLike");
    const humidityEl = document.getElementById("weatherHumidity");
    const windEl = document.getElementById("weatherWind");
    if (temperatureEl) temperatureEl.innerText = Number.isFinite(temperature) ? `${temperature.toFixed(1)}℃` : "--";
    if (feelsLikeEl) feelsLikeEl.innerText = Number.isFinite(feelsLike) ? `${feelsLike.toFixed(1)}℃` : "--";
    if (humidityEl) humidityEl.innerText = Number.isFinite(humidity) ? `${humidity}%` : "--";
    if (windEl) windEl.innerText = Number.isFinite(windSpeed) ? `${windSpeed.toFixed(1)} m/s` : "--";

    const sourceNote = document.getElementById("preparationSourceNote");
    if (sourceNote) {
        sourceNote.innerText = cached
            ? `現在は最新情報を取得できないため、${formatSavedTime(savedTime)}に保存した天気を使っています。状況が変わっていないか周りも確認してね。`
            : `最新の天気を使って場面を選びました。自分で別の場面へ切り替えることもできます。`;
    }
}

function renderCachedWeatherOrUnavailable() {
    if (offlineProfile.lastWeather) {
        currentWeatherSnapshot = offlineProfile.lastWeather;
        renderWeatherSnapshot(offlineProfile.lastWeather, true);
        evaluateJSTWeatherAndAdvice(
            offlineProfile.lastWeather.description,
            offlineProfile.lastWeather.windSpeed,
            [],
            offlineProfile.lastWeather.temperature,
            offlineProfile.lastWeather.feelsLike,
            true
        );
        updateAutoPreparationFromWeather(offlineProfile.lastWeather);
        return;
    }

    const descEl = document.getElementById("liveWeatherDesc");
    if (descEl) descEl.innerText = "オフラインです。まだ保存した天気情報がありません。";
    const recommendationEl = document.getElementById("lifestyleRecommendation");
    if (recommendationEl) {
        recommendationEl.innerText = "天気・警報などの最新情報には通信が必要です。準備物の場面は手動で選べます。";
    }
    initializePreparationUI();
}

function evaluateJSTWeatherAndAdvice(desc, windSpeed, forecastList, temperature = NaN, feelsLike = NaN, cached = false) {
    const jst = getJSTNow();
    const hour = jst.getHours();
    const hourMinuteStr = `${String(hour).padStart(2, "0")}:${String(jst.getMinutes()).padStart(2, "0")}`;
    const recommendations = [];
    const description = String(desc || "");
    const wind = Number(windSpeed);
    const temp = Number(temperature);
    const feel = Number(feelsLike);
    const rainFlag = /雨|降水|雷|雪/.test(description);
    const thunderFlag = /雷/.test(description);
    const heavyRainFlag = /大雨|豪雨|猛烈|激しい雨/.test(description);
    const hotFlag = (Number.isFinite(feel) && feel >= 33) || (Number.isFinite(temp) && temp >= 33);
    let timeGreeting = "";

    if (cached) {
        timeGreeting = "保存した天気情報を表示しています。最新の状況ではない可能性があります。";
    } else if (hour < 12) {
        timeGreeting = `おはようございます。日本標準時 ${hourMinuteStr}、天草市の気象情報をお届けします。`;
    } else {
        timeGreeting = `日本標準時 ${hourMinuteStr}、天草市の気象情報です。`;
    }

    if (thunderFlag) {
        recommendations.push("雷が聞こえたり空が急に暗くなったりしたら、丈夫な建物など安全な場所へ移ることを考えましょう。");
    } else if (heavyRainFlag) {
        recommendations.push("大雨の時は、川・用水路・水がたまった場所へ近づかないようにしましょう。");
    } else if (rainFlag) {
        recommendations.push(Number.isFinite(wind) && wind >= 7
            ? "雨と強い風が予想されます。傘だけに頼らず、レインコートなども考えましょう。"
            : "雨具を準備し、足元や見えにくさにも気をつけましょう。");
    } else {
        recommendations.push("現在の天候を確認しながら、安全にお過ごしください。");
    }

    if (Number.isFinite(wind) && wind >= 10) {
        recommendations.push("風が強いため、飛ばされやすい物、看板、木の枝など周りの様子にも注意してください。");
    }
    if (hotFlag) {
        recommendations.push("暑さが厳しい時は、水分・帽子・休憩を忘れず、無理をしないようにしましょう。");
    }

    const titleEl = document.getElementById("jstReportTitle");
    const recommendationEl = document.getElementById("lifestyleRecommendation");
    if (titleEl) titleEl.innerText = cached
        ? "📴 保存した天草市の気象情報"
        : `🌤️ 天草市 JST気象情報 (${hourMinuteStr})`;
    if (!recommendationEl) return;

    let htmlOutput = `<div class="font-bold text-emerald-900 mb-1">${escapeHtml(timeGreeting)}</div><ul class="list-disc pl-4 space-y-1">`;
    recommendations.forEach(rec => {
        htmlOutput += `<li>${escapeHtml(rec)}</li>`;
    });
    htmlOutput += "</ul>";
    recommendationEl.innerHTML = htmlOutput;
}

/* =====================================================
   天気に合わせて準備物を考える
===================================================== */
const PREPARATION_ITEMS = {
    umbrella: { emoji: "☂️", label: "傘" },
    raincoat: { emoji: "🧥", label: "レインコート" },
    boots: { emoji: "🥾", label: "長靴" },
    towel: {
        emoji: "",
        label: "タオル",
        iconHtml: `<svg viewBox="0 0 48 48" class="w-8 h-8" aria-hidden="true"><rect x="7" y="11" width="34" height="27" rx="6" fill="#7dd3fc"/><path d="M13 18h22M13 24h22" stroke="#e0f2fe" stroke-width="3" stroke-linecap="round"/><path d="M13 32h22" stroke="#0284c7" stroke-width="2.5" stroke-linecap="round"/><path d="M33 30v8" stroke="#0369a1" stroke-width="2" stroke-linecap="round"/></svg>`
    },
    hat: { emoji: "🧢", label: "帽子" },
    water: { emoji: "🥤", label: "水筒・飲み物" },
    coolTowel: { emoji: "🧊", label: "冷たいタオル" },
    warmClothes: { emoji: "🧣", label: "防寒着" },
    gloves: { emoji: "🧤", label: "手袋" },
    nonSlipShoes: { emoji: "👟", label: "滑りにくい靴" },
    flashlight: { emoji: "🔦", label: "ライト" },
    battery: { emoji: "🔋", label: "モバイルバッテリー" },
    delay: { emoji: "⏰", label: "出かける時間をずらす" },
    safeBuilding: { emoji: "🏢", label: "安全な建物へ移る" },
    checkRoute: { emoji: "🗺️", label: "通学路の危ない場所を確認" },
    sandals: { emoji: "🩴", label: "サンダル" }
};

const PREPARATION_SCENARIOS = {
    mild: {
        icon: "🌤️",
        title: "おだやかな天気",
        situation: "大きな雨や風の心配は少なそうです。普段の外出に必要な物を考えよう。",
        choices: ["water", "hat", "towel", "battery", "umbrella", "raincoat", "warmClothes", "sandals"],
        recommended: ["water"],
        reasons: {
            water: "天気が穏やかでも、水分を持っておくと安心だから。"
        },
        cautions: {},
        action: "出かける前に空の様子をもう一度見て、予定に合う持ち物を足してね。"
    },
    rain: {
        icon: "☔",
        title: "雨",
        situation: "雨が降りそうです。ぬれにくく、歩きやすくする物を考えよう。",
        choices: ["umbrella", "raincoat", "boots", "towel", "water", "hat", "sandals", "delay"],
        recommended: ["umbrella", "towel"],
        reasons: {
            umbrella: "風が弱い普通の雨なら、傘で雨をよけやすいから。",
            towel: "服や持ち物がぬれた時にすぐ拭けるから。"
        },
        cautions: {
            sandals: "サンダルは足がぬれやすく、場所によっては滑りやすいよ。道の様子も確かめよう。"
        },
        action: "雨が強くなったり風が出たりしたら、傘だけでなくレインコートや外出時間の変更も考えよう。"
    },
    rainWind: {
        icon: "🌧️",
        title: "雨と強い風",
        situation: "雨に加えて風も強そうです。傘があおられる場合も考えて選ぼう。",
        choices: ["umbrella", "raincoat", "boots", "towel", "delay", "safeBuilding", "checkRoute", "sandals"],
        recommended: ["raincoat", "delay", "checkRoute"],
        reasons: {
            raincoat: "両手を使いやすく、強い風で傘があおられる心配を減らせるから。",
            delay: "雨風が強い時間を避けることも、自分を守る立派な準備だから。",
            checkRoute: "いつもの通学路で、海・川・倒れそうな物など天気で危険が増す場所に気づけるから。危ない時は一人で道を変えず、家族や学校と相談しよう。"
        },
        cautions: {
            umbrella: "傘を選んだ理由も分かるよ。ただ、風が強い時はあおられて危ないことがあるので、傘だけに頼らない方法も考えよう。",
            sandals: "強い雨風の日は、サンダルだと滑ったり脱げたりしやすいことがあるよ。"
        },
        action: "雨風がとても強い時は、準備物より先に『今は出かけない』という選び方も大切です。"
    },
    hot: {
        icon: "☀️",
        title: "暑い日",
        situation: "気温が高くなりそうです。体に熱がたまりすぎない準備を考えよう。",
        choices: ["water", "hat", "coolTowel", "towel", "delay", "umbrella", "warmClothes", "sandals"],
        recommended: ["water", "hat"],
        reasons: {
            water: "のどが渇く前から少しずつ水分をとる準備になるから。",
            hat: "外で頭に強い日差しが当たり続けるのを減らせるから。"
        },
        cautions: {
            warmClothes: "冷房対策に役立つこともあるけれど、外では暑くなりすぎない服装か確かめよう。"
        },
        action: "日陰や涼しい場所で休む時間も、持ち物と同じくらい大切だよ。"
    },
    veryHot: {
        icon: "🥵",
        title: "とても暑い日",
        situation: "かなり暑くなりそうです。持ち物だけでなく、時間や休み方も考えよう。",
        choices: ["water", "hat", "coolTowel", "delay", "safeBuilding", "umbrella", "warmClothes", "sandals"],
        recommended: ["water", "hat", "delay"],
        reasons: {
            water: "体の水分が不足しないように、すぐ飲める物が必要だから。",
            hat: "直射日光を受け続けるのを減らせるから。",
            delay: "特に暑い時間を避けることが、無理をしない行動につながるから。"
        },
        cautions: {
            warmClothes: "室内の冷房対策には使えるけれど、屋外では熱がこもらないようにしよう。"
        },
        action: "具合が悪い時は我慢せず、涼しい場所へ移って近くの大人に伝えよう。"
    },
    thunder: {
        icon: "⛈️",
        title: "雷",
        situation: "雷が起こる可能性があります。外にいる時の安全な動きも選ぼう。",
        choices: ["safeBuilding", "delay", "umbrella", "raincoat", "checkRoute", "water", "hat", "sandals"],
        recommended: ["safeBuilding", "delay"],
        reasons: {
            safeBuilding: "雷の音や急な空の変化に気づいた時、丈夫な建物へ移ることが安全につながるから。",
            delay: "雷が近い時に外へ出ない選び方もできるから。"
        },
        cautions: {
            umbrella: "雨よけにはなるけれど、雷から身を守る道具ではないよ。まず安全な場所を考えよう。"
        },
        action: "雷が鳴っている時は、木のすぐ下や開けた場所にとどまらず、周りの大人や施設の案内も聞こう。"
    },
    heavyRain: {
        icon: "🌊",
        title: "大雨",
        situation: "雨がとても強い場面です。何を持つかより、どこを通るか・出かけるかも考えよう。",
        choices: ["delay", "checkRoute", "raincoat", "boots", "flashlight", "battery", "umbrella", "sandals"],
        recommended: ["delay", "checkRoute", "battery"],
        reasons: {
            delay: "危険が高い時間に無理に移動しないことが、自分を守る準備になるから。",
            checkRoute: "いつもの通学路に川・用水路・低い場所などがないか先に確認できるから。危険がありそうなら家族や学校と相談しよう。",
            battery: "通信できる時に情報や家族の連絡を確認しやすくするから。"
        },
        cautions: {
            umbrella: "傘を持つだけでは、深い水や強い流れからは身を守れないよ。移動しない判断や安全な道の確認を先にしよう。",
            sandals: "足元が見えにくい大雨では、脱げやすい履物は危険が増えることがあるよ。"
        },
        action: "川や用水路、水がたまった道の様子を見に行かないで、早めに安全な場所で情報を確かめよう。"
    },
    snow: {
        icon: "❄️",
        title: "雪・路面の凍結",
        situation: "雪や凍った道を考えた準備が必要です。暖かさと歩きやすさを選ぼう。",
        choices: ["warmClothes", "gloves", "nonSlipShoes", "boots", "water", "delay", "sandals", "umbrella"],
        recommended: ["warmClothes", "gloves", "nonSlipShoes"],
        reasons: {
            warmClothes: "体が冷えすぎないように調整できるから。",
            gloves: "手を冷えから守り、転んだ時にも手を守りやすいから。",
            nonSlipShoes: "雪や凍った場所で滑りにくくするため。"
        },
        cautions: {
            sandals: "雪や凍った道では足が冷えやすく、滑りやすいので別の靴を考えよう。"
        },
        action: "歩幅を小さくして急がず、道路や交通の情報も確かめよう。"
    },
    cold: {
        icon: "🥶",
        title: "寒い日",
        situation: "気温が低くなりそうです。体温を保ちながら動ける準備を考えよう。",
        choices: ["warmClothes", "gloves", "water", "nonSlipShoes", "hat", "umbrella", "sandals", "towel"],
        recommended: ["warmClothes", "gloves"],
        reasons: {
            warmClothes: "暑くなった時は脱ぐなど、体温を調整できるから。",
            gloves: "手先の冷えを防ぎやすいから。"
        },
        cautions: {
            sandals: "寒い日は足が冷えやすいので、天気と道に合う靴を考えよう。"
        },
        action: "雨や雪もある時は、濡れたままにしない準備も足してね。"
    },
    strongWind: {
        icon: "💨",
        title: "強い風",
        situation: "風が強そうです。飛ばされる物や歩きにくさも考えて選ぼう。",
        choices: ["delay", "checkRoute", "raincoat", "umbrella", "hat", "safeBuilding", "water", "battery"],
        recommended: ["delay", "checkRoute"],
        reasons: {
            delay: "風が弱まるまで移動を待つことも安全な選び方だから。",
            checkRoute: "いつもの通学路で、看板・木の枝・海沿いなど強風で危険が増す場所を先に確認できるから。"
        },
        cautions: {
            umbrella: "雨があっても、強風では傘があおられることがあるよ。レインコートや時間変更も考えよう。",
            hat: "帽子は日差し対策になるけれど、風で飛ばされない工夫も必要だよ。"
        },
        action: "外に出る必要があるかを大人と確認し、飛んでくる物や転倒にも注意しよう。"
    }
};

function detectPreparationScenario(snapshot) {
    const description = String(snapshot?.description || "");
    const temperature = numberOrNaN(snapshot?.temperature);
    const feelsLike = numberOrNaN(snapshot?.feelsLike);
    const windSpeed = numberOrNaN(snapshot?.windSpeed);

    if (/雷/.test(description)) return "thunder";
    if (/雪|みぞれ|霰/.test(description)) return "snow";
    if (/大雨|豪雨|猛烈|激しい雨/.test(description)) return "heavyRain";
    if (/雨|降水/.test(description) && Number.isFinite(windSpeed) && windSpeed >= 7) return "rainWind";
    if ((Number.isFinite(feelsLike) && feelsLike >= 35) || (Number.isFinite(temperature) && temperature >= 35)) return "veryHot";
    if ((Number.isFinite(feelsLike) && feelsLike >= 28) || (Number.isFinite(temperature) && temperature >= 28)) return "hot";
    if (/雨|降水/.test(description)) return "rain";
    if (Number.isFinite(windSpeed) && windSpeed >= 10) return "strongWind";
    if (Number.isFinite(temperature) && temperature <= 7) return "cold";
    return "mild";
}

function initializePreparationUI() {
    const saved = offlineProfile.weatherPreparation;
    if (!document.getElementById("preparationChoices")) return;

    if (saved && !document.getElementById("preparationChoices").dataset.restored) {
        currentPreparationScenario = saved.requestedScenario || "auto";
        activePreparationScenario = saved.resolvedScenario || "mild";
        selectedPreparationItems = new Set(Array.isArray(saved.selectedItems) ? saved.selectedItems : []);
        document.getElementById("preparationChoices").dataset.restored = "true";
    }

    setPreparationScenario(currentPreparationScenario, true);
    updateOfflineSavedLabels();
}

function updateAutoPreparationFromWeather(snapshot) {
    currentWeatherSnapshot = snapshot || currentWeatherSnapshot;
    if (currentPreparationScenario === "auto") {
        setPreparationScenario("auto", true);
    }
}

function setPreparationScenario(requestedScenario, preserveSelections = false) {
    const requested = PREPARATION_SCENARIOS[requestedScenario] ? requestedScenario : "auto";
    const resolved = requested === "auto"
        ? detectPreparationScenario(currentWeatherSnapshot || offlineProfile.lastWeather)
        : requested;
    const changed = activePreparationScenario !== resolved || currentPreparationScenario !== requested;

    currentPreparationScenario = requested;
    activePreparationScenario = PREPARATION_SCENARIOS[resolved] ? resolved : "mild";
    if (changed && !preserveSelections) {
        selectedPreparationItems.clear();
    }

    document.querySelectorAll("[data-prep-scenario]").forEach(button => {
        const active = button.dataset.prepScenario === currentPreparationScenario;
        button.className = active
            ? "shrink-0 bg-sky-600 text-white border border-sky-600 rounded-xl px-3 py-2 text-xs font-black"
            : "shrink-0 bg-white text-slate-700 border border-slate-200 rounded-xl px-3 py-2 text-xs font-bold";
    });

    const config = PREPARATION_SCENARIOS[activePreparationScenario];
    const situation = document.getElementById("preparationSituation");
    if (situation) situation.innerText = `${config.icon} ${config.title}：${config.situation}`;

    const sourceNote = document.getElementById("preparationSourceNote");
    if (sourceNote && requested !== "auto") {
        sourceNote.innerText = "自分で選んだ場面です。実際に出かける時は、最新の天気や周りの様子も確かめてね。";
    }

    renderPreparationChoices();
    document.getElementById("preparationFeedback")?.classList.add("hidden");
}

function renderPreparationChoices() {
    const container = document.getElementById("preparationChoices");
    if (!container) return;
    const config = PREPARATION_SCENARIOS[activePreparationScenario] || PREPARATION_SCENARIOS.mild;
    container.innerHTML = "";

    config.choices.forEach(itemId => {
        const item = PREPARATION_ITEMS[itemId];
        if (!item) return;
        const selected = selectedPreparationItems.has(itemId);
        const button = document.createElement("button");
        button.type = "button";
        button.className = `tap-card min-h-24 rounded-2xl border p-3 text-left ${selected ? "choice-selected" : "bg-white border-slate-200 hover:bg-sky-50"}`;
        button.setAttribute("aria-pressed", selected ? "true" : "false");
        const iconMarkup = item.iconHtml
            ? `<span class="block">${item.iconHtml}</span>`
            : `<span class="block text-2xl">${escapeHtml(item.emoji || "")}</span>`;
        button.innerHTML = `${iconMarkup}<span class="block text-xs font-black text-slate-800 mt-2">${escapeHtml(item.label)}</span><span class="block text-[10px] mt-1 ${selected ? "text-sky-700" : "text-slate-400"}">${selected ? "選んだよ ✓" : "タップして選ぶ"}</span>`;
        button.onclick = () => togglePreparationItem(itemId);
        container.appendChild(button);
    });
}

function togglePreparationItem(itemId) {
    if (selectedPreparationItems.has(itemId)) {
        selectedPreparationItems.delete(itemId);
    } else {
        selectedPreparationItems.add(itemId);
    }
    renderPreparationChoices();
    document.getElementById("preparationFeedback")?.classList.add("hidden");
}

function preparationItemNames(ids) {
    return ids
        .map(id => PREPARATION_ITEMS[id]?.label)
        .filter(Boolean)
        .join("・");
}

function checkPreparationChoices() {
    const feedback = document.getElementById("preparationFeedback");
    if (!feedback) return;
    const config = PREPARATION_SCENARIOS[activePreparationScenario] || PREPARATION_SCENARIOS.mild;
    const selected = [...selectedPreparationItems];

    if (selected.length === 0) {
        feedback.className = "mt-4 rounded-2xl border border-amber-200 bg-amber-50 text-amber-900 p-4 text-sm leading-relaxed";
        feedback.innerHTML = "<b>まずは一つ選んでみよう。</b><br>完璧に当てるクイズではないよ。『自分ならこれが必要かも』と思うものから選んで大丈夫。";
        return;
    }

    const matched = config.recommended.filter(id => selectedPreparationItems.has(id));
    const missing = config.recommended.filter(id => !selectedPreparationItems.has(id));
    const cautionMessages = selected
        .map(id => config.cautions?.[id])
        .filter(Boolean);
    const reasonMessages = matched
        .map(id => config.reasons?.[id])
        .filter(Boolean);

    const parts = [];
    if (matched.length > 0) {
        parts.push(`<b>いい考えだね！</b> ${escapeHtml(preparationItemNames(matched))}を選んだことが、安全や過ごしやすさにつながるよ。`);
        reasonMessages.forEach(message => parts.push(`✅ ${escapeHtml(message)}`));
    } else {
        parts.push("<b>自分で考えて選べたね。</b> 選んだ物にも役立つ場面があります。ここから、今の天気に特に合う物も一緒に確かめよう。");
    }

    if (missing.length > 0) {
        const suggestions = missing.slice(0, 2);
        parts.push(`💡 もう一つ考えるなら、<b>${escapeHtml(preparationItemNames(suggestions))}</b>も候補だよ。`);
        suggestions.forEach(id => {
            if (config.reasons?.[id]) parts.push(`・${escapeHtml(config.reasons[id])}`);
        });
    }

    cautionMessages.forEach(message => parts.push(`🔎 ${escapeHtml(message)}`));
    parts.push(`🧭 ${escapeHtml(config.action)}`);

    feedback.className = `mt-4 rounded-2xl border p-4 text-sm leading-relaxed ${matched.length ? "border-emerald-200 bg-emerald-50 text-emerald-900" : "border-amber-200 bg-amber-50 text-amber-900"}`;
    feedback.innerHTML = parts.map(part => `<p class="mt-2 first:mt-0">${part}</p>`).join("");

    offlineProfile.weatherPreparation = {
        requestedScenario: currentPreparationScenario,
        resolvedScenario: activePreparationScenario,
        selectedItems: selected,
        checkedAt: new Date().toISOString(),
        weatherSnapshot: currentWeatherSnapshot || offlineProfile.lastWeather || null
    };
    saveOfflineProfile(true);
    saveWisdomBankEntry({
        type: "weatherPreparation",
        scenario: activePreparationScenario,
        selectedItems: selected
    });
    updateOfflineSavedLabels();
}

/* =====================================================
   家族の行動ルール
===================================================== */
function makeRuleOption(id, label, feedback, tone = "good") {
    return { id, label, feedback, tone };
}

const FAMILY_RULE_SCENARIOS = {
    school: {
        icon: "🏫",
        title: "学校にいる時",
        subtitle: "先生や学校の決まりを手がかりに考える",
        questions: [
            {
                key: "first",
                icon: "1️⃣",
                question: "揺れなどがおさまったあと、まずどうする？",
                options: [
                    makeRuleOption("listen_teacher", "先生の話を聞く", "いい考えだね。学校では先生や学校の人が周りの安全を確かめています。ひとりで動く前に、近くの先生へ相談すると安心につながるよ。"),
                    makeRuleOption("go_home_fast", "急いで家へ帰る", "家族に会いたくなるよね。でも道の安全が分からなかったり、迎えに来た家族とすれ違ったりすることがあります。まず先生と、家族で決めたルールを確かめよう。", "think"),
                    makeRuleOption("keep_calling", "家族へ何度も電話する", "声を聞きたいと思うのは自然だよ。ただ、電話が混み合う時もあります。短い連絡を試したあと、学校の指示や決めたルールで動けるようにしておくと安心だね。", "think")
                ]
            },
            {
                key: "place",
                icon: "2️⃣",
                question: "どこで待つのがよさそう？",
                options: [
                    makeRuleOption("school_safe_area", "学校が決めた安全な場所", "いいね。校庭や教室など、学校が安全を確認した場所で待つと、先生も家族も見つけやすくなるよ。"),
                    makeRuleOption("walk_route", "ひとりで通学路を歩く", "いつもの道でも、災害のあとはブロック塀や電線、道路などの様子が変わることがあります。ひとりで出る前に先生へ確認しよう。", "think"),
                    makeRuleOption("near_damage", "壊れた物の近くで待つ", "分かりやすい場所にいたいと思ったのかな。けれど、倒れたり落ちたりする物の近くは避けて、先生が案内する場所へ移ろう。", "think")
                ]
            },
            {
                key: "helper",
                icon: "3️⃣",
                question: "困った時、だれに助けを求める？",
                options: [
                    makeRuleOption("teacher_staff", "先生・学校の人", "いい考えだね。学校の中では、まず先生や学校の人へ伝えると、家族への連絡や安全確認につなげてもらえるよ。"),
                    makeRuleOption("friends_only", "友達だけで決める", "友達と助け合うのは大切だね。そのうえで、子どもだけで決めず先生にも伝えると、もっと安全な方法を選びやすいよ。", "think"),
                    makeRuleOption("tell_no_one", "だれにも言わず我慢する", "心配をかけたくないと思うこともあるね。でも困ったことやけがは、早めに先生へ伝えて大丈夫。助けを求めるのも大切な力だよ。", "think")
                ]
            },
            {
                key: "no_contact",
                icon: "4️⃣",
                question: "家族と連絡できなかったら？",
                options: [
                    makeRuleOption("school_handover", "学校と家族で決めた引き渡しルールで待つ", "とても大事な考え方だね。電話が通じなくても、家族と学校が同じルールを知っていれば、別々に探し回る心配を減らせるよ。"),
                    makeRuleOption("leave_alone", "だれにも言わず学校を出る", "自分で動かなきゃと思ったのかもしれないね。でも家族や先生が探せなくなることがあります。移動する時は先生へ伝えよう。", "think"),
                    makeRuleOption("search_far", "家族を探して遠くまで歩く", "家族を心配する気持ちは大切だよ。でも危ない場所を通るかもしれません。まず安全な場所にいて、決めた集合方法を使おう。", "think")
                ]
            },
            {
                key: "meeting",
                icon: "5️⃣",
                question: "最後に、家族とどこで会う？",
                options: [
                    makeRuleOption("primary_meeting", "{primaryMeeting}", "家族で同じ場所を知っておくのはいいね。学校の引き渡し方法と合っているかも、いっしょに確認しよう。"),
                    makeRuleOption("school_pickup", "学校で家族の迎えを待つ", "学校と家族がこの方法を決めているなら、分かりやすいルールになるね。だれが迎えに来るかまで決めると、さらに安心だよ。"),
                    makeRuleOption("not_decided", "まだ決めていないので家族と相談する", "『まだ決めていない』と気づけたのも大切だよ。今日、学校の決まりも確認しながら家族で一つ決めよう。", "think")
                ]
            }
        ]
    },
    home: {
        icon: "🏠",
        title: "家にひとりの時",
        subtitle: "自分の身を守り、頼れる人につなぐ",
        questions: [
            {
                key: "first",
                icon: "1️⃣",
                question: "大きく揺れたら、まずどうする？",
                options: [
                    makeRuleOption("protect_head", "頭を守り、安全な場所で揺れがおさまるのを待つ", "いい考えだね。丈夫な机の下など、その場で頭を守れる場所を使い、あわてて走らないことが最初の安全につながるよ。"),
                    makeRuleOption("rush_out", "すぐ外へ飛び出す", "外へ出たくなるよね。でも、落ちてくる物や割れた物があるかもしれません。まず頭を守り、揺れがおさまってから周りを確かめよう。", "think"),
                    makeRuleOption("find_phone_first", "最初にスマホを探す", "連絡は大事だね。ただ、揺れている間は物が落ちることがあります。まず身を守り、そのあと安全を確かめて連絡しよう。", "think")
                ]
            },
            {
                key: "place",
                icon: "2️⃣",
                question: "揺れがおさまったら、どこにいる？",
                options: [
                    makeRuleOption("safe_room", "窓や倒れそうな家具から離れた安全な場所", "よく周りを見られているね。割れたガラスや倒れそうな物を避け、出口も確かめられる場所が安心だよ。"),
                    makeRuleOption("balcony", "ベランダへ出る", "外の様子を見たい気持ちは分かるよ。でも落下物や転落の危険があります。まず室内の安全な場所で状況を確かめよう。", "think"),
                    makeRuleOption("near_tall_furniture", "背の高い家具のそば", "家具の近くならつかまれると思ったのかな。倒れる可能性がある物からは離れて、安全な場所を選ぼう。", "think")
                ]
            },
            {
                key: "helper",
                icon: "3️⃣",
                question: "ひとりで不安な時、だれを頼る？",
                options: [
                    makeRuleOption("trusted_neighbor", "家族と決めた近所の大人・助けの場所", "いいね。ふだんから顔と場所を知っている、家族が決めた相手なら、ひとりで抱え込まず助けを求められるよ。"),
                    makeRuleOption("any_online_person", "ネットで見つけた知らない人", "だれかに話したいよね。でも知らない人へ住所などを伝えるのは避けよう。家族と決めた大人、交番、店、子ども110番の家などを頼ろう。", "think"),
                    makeRuleOption("stay_silent", "怖くてもだれにも言わない", "怖い時に声が出にくいこともあるよ。短く『助けてください』『家にひとりです』と伝える練習を家族としておくといいね。", "think")
                ]
            },
            {
                key: "no_contact",
                icon: "4️⃣",
                question: "電話がつながらなかったら？",
                options: [
                    makeRuleOption("message_then_rule", "短いメッセージを残し、家族ルールで動く", "とても実用的だね。『無事・今いる場所・これからどうする』を短く残し、つながらなくても決めた行動へ移れると安心だよ。"),
                    makeRuleOption("call_forever", "つながるまでずっと電話する", "声を聞きたいよね。でも電話が混んでいたり電池が減ったりします。何度か試したら、メッセージや決めた連絡方法・行動ルールも使おう。", "think"),
                    makeRuleOption("leave_no_note", "何も知らせず遠くへ行く", "安全な場所へ移る必要がある時もあるね。その場合も、できれば行き先をメモやメッセージで残すと家族が探しやすいよ。", "think")
                ]
            },
            {
                key: "meeting",
                icon: "5️⃣",
                question: "家にいられない時、どこで家族と会う？",
                options: [
                    makeRuleOption("primary_meeting", "{primaryMeeting}", "第一集合場所を家族みんなが覚えていると、連絡できない時の手がかりになるね。そこまでの道も家族と確認しよう。"),
                    makeRuleOption("secondary_meeting", "{secondaryMeeting}", "第二集合場所まで決めておくと、第一集合場所へ行けない時にも別の選び方ができます。順番も決めよう。"),
                    makeRuleOption("not_decided", "まだ決めていないので家族と相談する", "大切な空白に気づけたね。安全な道で行ける場所を、第一・第二の二つ決めてみよう。", "think")
                ]
            }
        ]
    },
    lesson: {
        icon: "🎒",
        title: "習い事・施設にいる時",
        subtitle: "その場所の大人と家族の約束をつなぐ",
        questions: [
            {
                key: "first",
                icon: "1️⃣",
                question: "まずどうする？",
                options: [
                    makeRuleOption("follow_staff", "先生・施設の人の案内を聞く", "いい考えだね。その場所の出口や安全な場所を知っている大人の案内を聞くと、ひとりで判断しなくてよくなるよ。"),
                    makeRuleOption("leave_quietly", "何も言わず外へ出る", "家族のところへ行きたいよね。でも施設の人や家族が見つけられなくなることがあります。移動する前に必ず伝えよう。", "think"),
                    makeRuleOption("hide_unknown", "ひとりで知らない部屋に隠れる", "静かな場所へ行きたい気持ちは分かるよ。ただ、見つけてもらいにくくなります。施設の人が案内する安全な場所へ行こう。", "think")
                ]
            },
            {
                key: "place",
                icon: "2️⃣",
                question: "どこで待つ？",
                options: [
                    makeRuleOption("facility_safe", "施設が決めた安全な場所", "いいね。施設と家族が同じ待ち場所を知っていれば、迎えの時にも分かりやすいよ。"),
                    makeRuleOption("outside_gate", "ひとりで外の門や道路へ出る", "目立つ場所で待ちたいのかな。でも道路や落下物の危険があります。施設の人と安全を確かめてからにしよう。", "think"),
                    makeRuleOption("go_home_route", "いつもの道をひとりで帰る", "いつもの道でも、災害のあとは変わっていることがあります。家族と施設の人が決めた方法を優先しよう。", "think")
                ]
            },
            {
                key: "helper",
                icon: "3️⃣",
                question: "だれに助けを求める？",
                options: [
                    makeRuleOption("lesson_teacher", "習い事の先生・施設の人", "その場所をよく知る大人へ伝えるのはいい考えだね。名前や家族の連絡先も、必要な範囲で伝えられるといいよ。"),
                    makeRuleOption("other_children", "子どもだけで決める", "友達と一緒にいると心強いね。さらに施設の大人へ知らせると、安全確認や家族への連絡につながるよ。", "think"),
                    makeRuleOption("random_car", "知らない人の車に乗る", "早く帰りたい時でも、家族や施設が確認していない人の車には乗らないようにしよう。信頼できる大人へ助けを求めてね。", "think")
                ]
            },
            {
                key: "no_contact",
                icon: "4️⃣",
                question: "家族へ連絡できなかったら？",
                options: [
                    makeRuleOption("facility_rule", "施設で待ち、家族と決めた迎えのルールを使う", "いいね。『だれが迎えに来るか』『何時まで待つか』まで決めておくと、連絡できなくても動きやすいよ。"),
                    makeRuleOption("walk_search", "家族を探して歩く", "家族を心配しているんだね。でもすれ違いや危ない道の心配があります。まず施設の安全な場所にいて、決めたルールを使おう。", "think"),
                    makeRuleOption("phone_only", "電話だけを何度も試す", "電話を試すのは大切だね。つながらない時のために、短いメッセージと待つ場所も決めておくと安心だよ。", "think")
                ]
            },
            {
                key: "meeting",
                icon: "5️⃣",
                question: "最後にどこで会う？",
                options: [
                    makeRuleOption("facility_pickup", "習い事・施設で迎えを待つ", "施設と家族が確認した方法なら分かりやすいね。迎えに来てよい人も決めておこう。"),
                    makeRuleOption("primary_meeting", "{primaryMeeting}", "集合場所を使う場合は、施設の人へ伝えてから移動することと、安全な道を家族で確かめよう。"),
                    makeRuleOption("not_decided", "まだ決めていないので家族と相談する", "今決める必要があることに気づけたね。次の習い事までに、施設の決まりも聞いて家族で決めよう。", "think")
                ]
            }
        ]
    },
    outside: {
        icon: "🚶",
        title: "外出中・通学中",
        subtitle: "周りを見て、安全な場所と頼れる人を探す",
        questions: [
            {
                key: "first",
                icon: "1️⃣",
                question: "外で大きな揺れを感じたら、まずどうする？",
                options: [
                    makeRuleOption("protect_move_away", "頭を守り、塀・看板・ガラスなどから離れる", "よく周りを見ているね。落ちたり倒れたりしそうな物から離れ、揺れがおさまるまで頭を守ろう。"),
                    makeRuleOption("run_without_looking", "周りを見ずに走る", "早く逃げたいよね。でも車や落下物に気づきにくくなります。まず周りを見て、安全な方向へ落ち着いて動こう。", "think"),
                    makeRuleOption("stand_wall", "ブロック塀のそばに立つ", "体を支えたいと思ったのかな。でも塀が倒れることがあります。塀や古い建物から離れよう。", "think")
                ]
            },
            {
                key: "place",
                icon: "2️⃣",
                question: "揺れがおさまったら、どこへ行く？",
                options: [
                    makeRuleOption("near_safe_place", "近くの安全な広い場所・丈夫な建物", "いい考えだね。今いる場所に応じて、落下物が少ない場所や、案内のある丈夫な建物を選ぼう。"),
                    makeRuleOption("river_check", "川や海の様子を見に行く", "どうなったか気になるよね。でも地震や大雨のあとは危険が増えることがあります。水辺へ近づかず、情報を確認しよう。", "think"),
                    makeRuleOption("damaged_shortcut", "壊れた物がある近道を通る", "早く着きたい気持ちは分かるよ。けれど、近道より安全な道を選ぶことが大切。通れない時の別ルートも考えよう。", "think")
                ]
            },
            {
                key: "helper",
                icon: "3️⃣",
                question: "困った時、どこで助けを求める？",
                options: [
                    makeRuleOption("help_place", "交番・店・学校・子ども110番の家など", "いいね。助けを求められる場所を普段から知っておくと、ひとりでも次の行動を相談できます。"),
                    makeRuleOption("unknown_person", "だれでもいいのでついて行く", "助けを求めることは大切。でも知らない人について行かず、人のいる店・交番・学校など場所を選んで相談しよう。", "think"),
                    makeRuleOption("hide_problem", "困っていても隠す", "迷ったり怖かったりしたら、助けを求めて大丈夫。『家族と連絡できません』と短く伝えてみよう。", "think")
                ]
            },
            {
                key: "no_contact",
                icon: "4️⃣",
                question: "家族と連絡できなかったら？",
                options: [
                    makeRuleOption("stay_and_rule", "安全な場所にいて、家族ルールを確認する", "とても大切だね。むやみに動かず、今いる場所を伝えられる時に短く残し、決めた集合方法を使おう。"),
                    makeRuleOption("wander", "家族を探して歩き回る", "会いたい気持ちは自然だよ。でもすれ違いや危ない場所を通る心配があります。安全な場所と決めたルールを手がかりにしよう。", "think"),
                    makeRuleOption("battery_calls", "電池がなくなるまで電話する", "何度か試すのはいいね。そのあとに備え、電池を残しながらメッセージや助けの場所も使おう。", "think")
                ]
            },
            {
                key: "meeting",
                icon: "5️⃣",
                question: "安全を確認できたら、どこで会う？",
                options: [
                    makeRuleOption("primary_meeting", "{primaryMeeting}", "家族で同じ場所と行き方を知っておくのはいいね。道が危ない時は無理に向かわない、という条件も決めよう。"),
                    makeRuleOption("secondary_meeting", "{secondaryMeeting}", "第一集合場所へ行けない時の第二候補があると、状況に合わせて考えられるね。使う順番も確認しよう。"),
                    makeRuleOption("not_decided", "まだ決めていないので家族と相談する", "空白に気づけたのは前進だよ。学校・家・よく行く場所から安全に向かえる所を家族で考えよう。", "think")
                ]
            }
        ]
    },
    separated: {
        icon: "👨‍👩‍👧‍👦",
        title: "家族が別々の場所にいる時",
        subtitle: "連絡できなくても、同じ考え方で動けるようにする",
        questions: [
            {
                key: "first",
                icon: "1️⃣",
                question: "家族と離れている時、最初に大切なのは？",
                options: [
                    makeRuleOption("own_safety_first", "まず自分のいる場所で身を守る", "その通り。家族を心配しても、まず一人ひとりが今いる場所で安全を確かめることが、あとで会うための第一歩になるよ。"),
                    makeRuleOption("go_search", "すぐ家族を探しに行く", "家族のところへ行きたいよね。でも道路や建物が危ないかもしれません。まず自分の安全と、その場所の指示を確かめよう。", "think"),
                    makeRuleOption("panic_calls", "何も考えず電話をかけ続ける", "不安な時に電話したくなるよね。短い連絡を試したら、電池を残して、決めた行動ルールも使おう。", "think")
                ]
            },
            {
                key: "place",
                icon: "2️⃣",
                question: "それぞれ、どこにいる？",
                options: [
                    makeRuleOption("stay_safe_current", "今いる学校・職場・施設などの安全な場所", "いい考えだね。急いで全員が移動するより、それぞれが安全な場所で案内を聞く方が、すれ違いを減らせる場合があります。"),
                    makeRuleOption("all_home", "必ずすぐ家に戻る", "家は安心に感じるよね。でも家までの道や家自体が安全とは限りません。『安全を確認できた時だけ』など条件も決めよう。", "think"),
                    makeRuleOption("unknown_meeting", "その時に思いついた場所", "柔軟に考えることは大切だね。ただ、連絡できない時は家族に伝わりません。前もって第一・第二の場所を決めよう。", "think")
                ]
            },
            {
                key: "helper",
                icon: "3️⃣",
                question: "ひとりになった家族は、だれを頼る？",
                options: [
                    makeRuleOption("trusted_adults_places", "先生・施設の人・家族が決めた頼れる人や場所", "いいね。家族以外にも頼れる相手を決めておくと、電話がつながらない時の安心が増えるよ。"),
                    makeRuleOption("family_only", "家族以外には絶対に頼らない", "家族を待ちたい気持ちは分かるよ。でもけがや危険がある時は、先生・交番・店など信頼できる大人へ助けを求めて大丈夫。", "think"),
                    makeRuleOption("social_post", "住所や居場所を誰でも見られる所へ投稿する", "見つけてもらいたいよね。ただ、住所や細かい居場所を広く公開するのは避け、家族が決めた連絡相手や公的な場所を使おう。", "think")
                ]
            },
            {
                key: "no_contact",
                icon: "4️⃣",
                question: "電話が通じない時、どう連絡する？",
                options: [
                    makeRuleOption("multiple_methods", "短いメッセージ・伝言サービス・決めた連絡先を使う", "いい考えだね。一つにつながらなくても別の方法があるように、家族で使う順番を練習しておこう。"),
                    makeRuleOption("voice_calls_only", "通話だけを何度も続ける", "声を聞ける通話は安心だよ。でも混み合う時があります。短いメッセージや伝言サービスも家族で試しておこう。", "think"),
                    makeRuleOption("no_plan", "連絡できるまで何も決めない", "待つことが安全な場合もあるね。だからこそ『どこで待つ』『何時間後にどうする』を前もって決めると不安を減らせるよ。", "think")
                ]
            },
            {
                key: "meeting",
                icon: "5️⃣",
                question: "連絡できなくても分かる集合場所は？",
                options: [
                    makeRuleOption("primary_meeting", "{primaryMeeting}", "家族みんなが第一集合場所を知っていれば、大きな手がかりになるね。行けない時の条件も一緒に決めよう。"),
                    makeRuleOption("secondary_meeting", "{secondaryMeeting}", "第二集合場所まであると応用がきくね。第一へ行けない時だけ使うなど、順番をそろえよう。"),
                    makeRuleOption("not_decided", "まだ決めていないので家族と相談する", "今ここで気づけたのが大切だよ。家族全員が知っていて、安全な道で行ける場所を二つ考えてみよう。", "think")
                ]
            }
        ]
    }
};

function substituteFamilyRuleLabel(label) {
    const plan = offlineProfile.familyPlan || {};
    const primary = plan.primaryMeeting
        ? `第一集合場所：${plan.primaryMeeting}`
        : "家族で決めた第一集合場所";
    const secondary = plan.secondaryMeeting
        ? `第二集合場所：${plan.secondaryMeeting}`
        : "家族で決めた第二集合場所";
    return String(label)
        .replace("{primaryMeeting}", primary)
        .replace("{secondaryMeeting}", secondary);
}

function getFamilyRuleScenario(scenarioId) {
    return FAMILY_RULE_SCENARIOS[scenarioId] || null;
}

function renderFamilyRuleScenarioGrid() {
    const container = document.getElementById("familyRuleScenarioGrid");
    if (!container) return;
    container.innerHTML = "";

    Object.entries(FAMILY_RULE_SCENARIOS).forEach(([id, scenario]) => {
        const saved = (offlineProfile.familyRules || []).find(rule => rule.scenarioId === id);
        const button = document.createElement("button");
        button.type = "button";
        button.className = "tap-card bg-white hover:bg-violet-50 border border-violet-200 rounded-2xl p-4 text-left";
        button.innerHTML = `
            <div class="flex items-start gap-3">
                <span class="text-3xl">${scenario.icon}</span>
                <div class="flex-1">
                    <h4 class="font-black text-slate-800">${escapeHtml(scenario.title)}</h4>
                    <p class="text-[10px] text-slate-500 mt-1">${escapeHtml(scenario.subtitle)}</p>
                    <span class="inline-block mt-2 text-[10px] rounded-full px-2 py-1 font-bold ${saved ? (saved.confirmed ? "bg-emerald-100 text-emerald-700" : "bg-amber-100 text-amber-700") : "bg-slate-100 text-slate-500"}">${saved ? (saved.confirmed ? "家族と確認済み" : "保存済み・家族と相談中") : "まだ作っていない"}</span>
                </div>
            </div>`;
        button.onclick = () => startFamilyRuleScenario(id);
        container.appendChild(button);
    });
}

function startFamilyRuleScenario(scenarioId) {
    const scenario = getFamilyRuleScenario(scenarioId);
    if (!scenario) return;
    currentFamilyRuleScenario = scenarioId;
    familyRuleStep = 0;
    familyRuleDraft = { scenarioId, answers: [] };
    document.getElementById("familyRuleScenarioArea")?.classList.add("hidden");
    document.getElementById("familyRuleSummary")?.classList.add("hidden");
    document.getElementById("familyRuleWizard")?.classList.remove("hidden");
    renderFamilyRuleStep();
    window.scrollTo({ top: 0, behavior: "smooth" });
}

function renderFamilyRuleStep() {
    const scenario = getFamilyRuleScenario(currentFamilyRuleScenario);
    if (!scenario) return;
    const question = scenario.questions[familyRuleStep];
    if (!question) {
        showFamilyRuleSummary();
        return;
    }

    const title = document.getElementById("familyRuleScenarioTitle");
    const progress = document.getElementById("familyRuleProgress");
    const questionEl = document.getElementById("familyRuleQuestion");
    const choices = document.getElementById("familyRuleChoices");
    const custom = document.getElementById("familyRuleCustomInput");
    const feedback = document.getElementById("familyRuleFeedback");
    const nextButton = document.getElementById("familyRuleNextBtn");

    if (title) title.innerText = `${scenario.icon} ${scenario.title}`;
    if (progress) progress.innerText = `${familyRuleStep + 1} / ${scenario.questions.length}`;
    if (questionEl) questionEl.innerText = `${question.icon} ${question.question}`;
    if (custom) custom.value = "";
    feedback?.classList.add("hidden");
    if (nextButton) {
        nextButton.disabled = true;
        nextButton.innerText = familyRuleStep === scenario.questions.length - 1 ? "ルールを見る →" : "次へ →";
    }

    if (!choices) return;
    choices.innerHTML = "";
    question.options.forEach(option => {
        const displayLabel = substituteFamilyRuleLabel(option.label);
        const button = document.createElement("button");
        button.type = "button";
        button.className = "tap-card family-rule-choice bg-white hover:bg-violet-50 border border-violet-200 rounded-2xl px-4 py-4 sm:py-5 text-left text-sm font-black text-slate-800";
        button.innerText = displayLabel;
        button.onclick = () => chooseFamilyRuleAnswer(option, displayLabel, button);
        choices.appendChild(button);
    });
}

function chooseFamilyRuleAnswer(option, displayLabel, clickedButton) {
    const scenario = getFamilyRuleScenario(currentFamilyRuleScenario);
    const question = scenario?.questions?.[familyRuleStep];
    if (!scenario || !question) return;

    familyRuleDraft.answers[familyRuleStep] = {
        key: question.key,
        question: question.question,
        answerId: option.id,
        answer: displayLabel,
        feedback: option.feedback,
        tone: option.tone || "good"
    };

    document.querySelectorAll("#familyRuleChoices button").forEach(button => {
        button.disabled = true;
        button.classList.remove("rule-choice-selected");
    });
    clickedButton?.classList.add("rule-choice-selected");
    showFamilyRuleFeedback(option.feedback, option.tone || "good");
    const nextButton = document.getElementById("familyRuleNextBtn");
    if (nextButton) nextButton.disabled = false;
}

function saveFamilyRuleCustomAnswer() {
    const input = document.getElementById("familyRuleCustomInput");
    const value = input?.value.trim() || "";
    if (!value) {
        input?.focus();
        return;
    }

    const scenario = getFamilyRuleScenario(currentFamilyRuleScenario);
    const question = scenario?.questions?.[familyRuleStep];
    if (!scenario || !question) return;

    familyRuleDraft.answers[familyRuleStep] = {
        key: question.key,
        question: question.question,
        answerId: "custom",
        answer: value,
        feedback: "家族で決めた言葉を自分で書けたね。実際にその行動ができるか、場所・道・頼る人まで家族と確かめると、もっと自信を持てるよ。",
        tone: "good"
    };

    document.querySelectorAll("#familyRuleChoices button").forEach(button => {
        button.disabled = true;
        button.classList.remove("rule-choice-selected");
    });
    showFamilyRuleFeedback(familyRuleDraft.answers[familyRuleStep].feedback, "good");
    const nextButton = document.getElementById("familyRuleNextBtn");
    if (nextButton) nextButton.disabled = false;
}

function showFamilyRuleFeedback(message, tone = "good") {
    const feedback = document.getElementById("familyRuleFeedback");
    if (!feedback) return;
    const good = tone !== "think";
    feedback.className = `mt-4 rounded-2xl border p-4 text-sm leading-relaxed ${good ? "bg-emerald-50 border-emerald-200 text-emerald-900" : "bg-amber-50 border-amber-200 text-amber-900"}`;
    feedback.innerHTML = `<b>${good ? "その考えに自信を持っていいね。" : "そう考えた気持ちも大事だよ。"}</b><br><span class="inline-block mt-2">${escapeHtml(message)}</span>`;
}

function nextFamilyRuleStep() {
    const scenario = getFamilyRuleScenario(currentFamilyRuleScenario);
    if (!scenario || !familyRuleDraft.answers[familyRuleStep]) return;
    if (familyRuleStep >= scenario.questions.length - 1) {
        showFamilyRuleSummary();
        return;
    }
    familyRuleStep += 1;
    renderFamilyRuleStep();
}

function showFamilyRuleSummary() {
    const scenario = getFamilyRuleScenario(currentFamilyRuleScenario);
    const summary = document.getElementById("familyRuleSummaryContent");
    if (!scenario || !summary) return;

    document.getElementById("familyRuleWizard")?.classList.add("hidden");
    document.getElementById("familyRuleScenarioArea")?.classList.add("hidden");
    document.getElementById("familyRuleSummary")?.classList.remove("hidden");
    summary.innerHTML = `
        <div class="bg-white rounded-2xl border border-emerald-200 p-4">
            <h4 class="font-black text-slate-800">${scenario.icon} ${escapeHtml(scenario.title)}</h4>
        </div>
        ${familyRuleDraft.answers.map((answer, index) => `
            <div class="bg-white rounded-2xl border border-slate-200 p-4">
                <p class="text-[10px] text-slate-400 font-bold">${index + 1}. ${escapeHtml(answer.question)}</p>
                <p class="text-sm font-black text-slate-800 mt-1">${escapeHtml(answer.answer)}</p>
            </div>
        `).join("")}`;
    window.scrollTo({ top: 0, behavior: "smooth" });
}

function restartCurrentFamilyRule() {
    if (!currentFamilyRuleScenario) return;
    startFamilyRuleScenario(currentFamilyRuleScenario);
}

function cancelFamilyRuleWizard() {
    currentFamilyRuleScenario = "";
    familyRuleStep = 0;
    familyRuleDraft = { answers: [] };
    document.getElementById("familyRuleWizard")?.classList.add("hidden");
    document.getElementById("familyRuleSummary")?.classList.add("hidden");
    document.getElementById("familyRuleScenarioArea")?.classList.remove("hidden");
    renderFamilyRuleScenarioGrid();
}

function saveCurrentFamilyRule() {
    const scenario = getFamilyRuleScenario(currentFamilyRuleScenario);
    if (!scenario || familyRuleDraft.answers.length !== scenario.questions.length) return;

    const now = new Date().toISOString();
    const existingIndex = (offlineProfile.familyRules || []).findIndex(rule => rule.scenarioId === currentFamilyRuleScenario);
    const existing = existingIndex >= 0 ? offlineProfile.familyRules[existingIndex] : null;
    const record = {
        id: existing?.id || `${Date.now()}-${Math.random().toString(16).slice(2)}`,
        scenarioId: currentFamilyRuleScenario,
        scenarioTitle: scenario.title,
        scenarioIcon: scenario.icon,
        answers: familyRuleDraft.answers.map(answer => ({
            key: answer.key,
            question: answer.question,
            answer: answer.answer
        })),
        confirmed: false,
        confirmedAt: "",
        createdAt: existing?.createdAt || now,
        updatedAt: now
    };

    if (!Array.isArray(offlineProfile.familyRules)) offlineProfile.familyRules = [];
    if (existingIndex >= 0) offlineProfile.familyRules.splice(existingIndex, 1, record);
    else offlineProfile.familyRules.push(record);

    if (!saveOfflineProfile(true)) {
        alert("端末への保存に失敗しました。ブラウザの保存容量を確認してください。");
        return;
    }

    triggerPushNotification("家族ルールを保存しました", "家族と確認できたら『確認済み』にしてね。");
    cancelFamilyRuleWizard();
    renderSavedFamilyRules();
    renderFamilyRuleScenarioGrid();
}

function toggleFamilyRuleConfirmed(ruleId) {
    const rule = (offlineProfile.familyRules || []).find(item => item.id === ruleId);
    if (!rule) return;
    rule.confirmed = !rule.confirmed;
    rule.confirmedAt = rule.confirmed ? new Date().toISOString() : "";
    rule.updatedAt = new Date().toISOString();
    saveOfflineProfile(true);
    renderSavedFamilyRules();
    renderFamilyRuleScenarioGrid();
    renderOfflineKit();
    renderHomeFamilyPlan();
}

function rebuildFamilyRule(scenarioId) {
    startFamilyRuleScenario(scenarioId);
}

function deleteFamilyRule(ruleId) {
    const rule = (offlineProfile.familyRules || []).find(item => item.id === ruleId);
    if (!rule) return;
    if (!confirm(`「${rule.scenarioTitle}」のルールを削除しますか？`)) return;
    offlineProfile.familyRules = offlineProfile.familyRules.filter(item => item.id !== ruleId);
    saveOfflineProfile(true);
    renderSavedFamilyRules();
    renderFamilyRuleScenarioGrid();
    renderOfflineKit();
}

function familyRuleCardHtml(rule, compact = false) {
    const answers = Array.isArray(rule.answers) ? rule.answers : [];
    const statusClass = rule.confirmed
        ? "bg-emerald-100 text-emerald-700"
        : "bg-amber-100 text-amber-700";
    const statusText = rule.confirmed ? "家族と確認済み" : "家族と相談中";
    const answerHtml = answers.map((answer, index) => `
        <div class="${compact ? "py-1" : "bg-slate-50 rounded-xl p-3"}">
            <p class="text-[10px] text-slate-400">${index + 1}. ${escapeHtml(answer.question || "")}</p>
            <p class="text-xs font-black text-slate-700 mt-1">${escapeHtml(answer.answer || "")}</p>
        </div>`).join("");

    return `
        <div class="bg-white border border-violet-200 rounded-2xl p-4">
            <div class="flex justify-between items-start gap-3">
                <div>
                    <h4 class="font-black text-slate-800">${escapeHtml(rule.scenarioIcon || "🏠")} ${escapeHtml(rule.scenarioTitle || "家族ルール")}</h4>
                    <span class="inline-block mt-2 text-[10px] rounded-full px-2 py-1 font-black ${statusClass}">${statusText}</span>
                </div>
                <span class="text-[10px] text-slate-400">更新 ${escapeHtml(formatSavedTime(rule.updatedAt))}</span>
            </div>
            <div class="space-y-2 mt-3">${answerHtml}</div>
            ${compact ? "" : `
                <div class="grid grid-cols-3 gap-2 mt-4">
                    <button onclick="toggleFamilyRuleConfirmed('${escapeJs(rule.id)}')" class="bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-800 rounded-xl py-2 text-[10px] font-black">${rule.confirmed ? "相談中へ戻す" : "家族と確認した"}</button>
                    <button onclick="rebuildFamilyRule('${escapeJs(rule.scenarioId)}')" class="bg-violet-50 hover:bg-violet-100 border border-violet-200 text-violet-800 rounded-xl py-2 text-[10px] font-black">作り直す</button>
                    <button onclick="deleteFamilyRule('${escapeJs(rule.id)}')" class="bg-slate-50 hover:bg-rose-50 border border-slate-200 text-slate-600 rounded-xl py-2 text-[10px] font-black">削除</button>
                </div>`}
        </div>`;
}

function renderSavedFamilyRules() {
    const container = document.getElementById("savedFamilyRulesList");
    const count = document.getElementById("familyRuleSavedCount");
    const rules = Array.isArray(offlineProfile.familyRules) ? offlineProfile.familyRules : [];
    if (count) count.innerText = String(rules.length);
    if (!container) return;

    if (rules.length === 0) {
        container.innerHTML = '<div class="text-center py-8 text-xs text-slate-400 bg-slate-50 rounded-2xl border border-dashed border-slate-300">まだ保存したルールはありません。<br>上の場面を選んで作ってみよう。</div>';
        return;
    }

    container.innerHTML = rules
        .slice()
        .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
        .map(rule => familyRuleCardHtml(rule, false))
        .join("");
}

/* =====================================================
   オフライン安心メモ
===================================================== */
function setInputValue(id, value) {
    const input = document.getElementById(id);
    if (input) input.value = value || "";
}

function getInputValue(id) {
    return document.getElementById(id)?.value.trim() || "";
}

function hydrateOfflineForm() {
    const plan = offlineProfile.familyPlan || {};
    setInputValue("offlinePrimaryMeeting", plan.primaryMeeting);
    setInputValue("offlineSecondaryMeeting", plan.secondaryMeeting);
    setInputValue("offlineContactName1", plan.contactName1);
    setInputValue("offlineContactPhone1", plan.contactPhone1);
    setInputValue("offlineContactName2", plan.contactName2);
    setInputValue("offlineContactPhone2", plan.contactPhone2);
    setInputValue("offlineNoContactRule", plan.noContactRule);
    setInputValue("offlineNotes", plan.notes);
}

function saveOfflinePlan() {
    offlineProfile.familyPlan = {
        primaryMeeting: getInputValue("offlinePrimaryMeeting"),
        secondaryMeeting: getInputValue("offlineSecondaryMeeting"),
        contactName1: getInputValue("offlineContactName1"),
        contactPhone1: getInputValue("offlineContactPhone1"),
        contactName2: getInputValue("offlineContactName2"),
        contactPhone2: getInputValue("offlineContactPhone2"),
        noContactRule: getInputValue("offlineNoContactRule"),
        notes: getInputValue("offlineNotes")
    };

    const message = document.getElementById("offlineSaveMessage");
    if (!saveOfflineProfile(true)) {
        if (message) {
            message.innerText = "保存できませんでした。ブラウザの保存容量や設定を確認してください。";
            message.className = "mt-3 rounded-2xl bg-rose-50 border border-rose-200 text-rose-800 p-3 text-xs font-bold";
        }
        return;
    }

    if (message) {
        message.innerText = "✅ この端末に保存しました。通信がない時も、この画面から確認できます。";
        message.className = "mt-3 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-800 p-3 text-xs font-bold";
        setTimeout(() => message.classList.add("hidden"), 6000);
    }
    renderFamilyRuleScenarioGrid();
    renderOfflineKit();
}

function safeTelephoneValue(value) {
    return String(value || "").replace(/[^0-9+*#]/g, "");
}

function offlinePlaceCardHtml(place) {
    const isHelp = place.kind === "help";
    const category = getPlaceCategoryLabel(isHelp ? "help" : "danger", String(place.category || ""));
    const title = String(place.place_name || "").trim() || category;
    const lat = parseCoordinate(place.latitude,-90,90);
    const lon = parseCoordinate(place.longitude,-180,180);
    const hasCoordinates = lat !== null && lon !== null;
    const mapUrl = hasCoordinates ? `https://www.google.com/maps?q=${encodeURIComponent(`${lat},${lon}`)}` : "";
    const location = normalizeLocationLabel(place.location_label);

    return `
        <div class="bg-white border ${isHelp ? "border-emerald-200" : "border-orange-200"} rounded-2xl p-3">
            <div class="flex justify-between items-start gap-2">
                <div>
                    <span class="text-[10px] font-black ${isHelp ? "text-emerald-700" : "text-orange-700"}">${isHelp ? "🆘 助け" : "⚠️ 危険"}</span>
                    <h4 class="text-xs font-black text-slate-800 mt-1">${escapeHtml(title)}</h4>
                    <p class="text-[10px] text-slate-400 mt-1">${escapeHtml(category)}</p>
                </div>
                <span class="text-[10px] text-slate-400">${escapeHtml(location || "場所指定なし")}</span>
            </div>
            <p class="text-xs text-slate-600 mt-2 leading-relaxed">${escapeHtml(place.text || "")}</p>
            ${mapUrl && navigator.onLine
                ? `<a href="${mapUrl}" target="_blank" rel="noopener noreferrer" class="inline-block mt-2 text-[10px] text-sky-600 underline font-bold">地図を開く</a>`
                : hasCoordinates
                    ? `<p class="mt-2 text-[10px] text-cyan-700">📴 緯度 ${lat.toFixed(5)} / 経度 ${lon.toFixed(5)}（地図を開くには通信が必要）</p>`
                    : ""}
        </div>`;
}

function renderOfflineKit() {
    const owner = document.getElementById("offlineOwnerLabel");
    if (owner) {
        const name = offlineProfile.ownerName || appState.userName || "この端末の利用者";
        owner.innerText = `${name}さんの保存情報`;
    }

    const badge = document.getElementById("offlineKitNetworkBadge");
    if (badge) {
        badge.innerText = navigator.onLine ? "オンライン" : "オフライン";
        badge.className = navigator.onLine
            ? "text-[10px] rounded-full px-3 py-1 font-black bg-emerald-100 text-emerald-700"
            : "text-[10px] rounded-full px-3 py-1 font-black bg-slate-800 text-white";
    }

    updateOfflineSavedLabels();

    const rulesContainer = document.getElementById("offlineRulesList");
    const rules = Array.isArray(offlineProfile.familyRules) ? offlineProfile.familyRules : [];
    if (rulesContainer) {
        rulesContainer.innerHTML = rules.length
            ? rules
                .slice()
                .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
                .map(rule => familyRuleCardHtml(rule, true))
                .join("")
            : '<div class="text-xs text-slate-400 bg-slate-50 border border-dashed border-slate-300 rounded-2xl p-4 text-center">まだ家族ルールがありません。</div>';
    }

    const places = Array.isArray(offlineProfile.cachedPlaces) ? offlineProfile.cachedPlaces : [];
    const helpPlaces = places.filter(place => place.kind === "help");
    const dangerPlaces = places.filter(place => place.kind !== "help");
    const helpContainer = document.getElementById("offlineHelpPlacesList");
    const dangerContainer = document.getElementById("offlineDangerPlacesList");

    if (helpContainer) {
        helpContainer.innerHTML = helpPlaces.length
            ? helpPlaces.slice(0, 30).map(offlinePlaceCardHtml).join("")
            : '<div class="text-xs text-slate-400 bg-slate-50 border border-dashed border-slate-300 rounded-2xl p-4 text-center">まだ保存された助けの場所はありません。通信できる時に「まちの安全情報」を開くと保存されます。</div>';
    }
    if (dangerContainer) {
        dangerContainer.innerHTML = dangerPlaces.length
            ? dangerPlaces.slice(0, 30).map(offlinePlaceCardHtml).join("")
            : '<div class="text-xs text-slate-400 bg-slate-50 border border-dashed border-slate-300 rounded-2xl p-4 text-center">まだ保存された危ない場所はありません。</div>';
    }
}

function openLastSavedOfflineInfo() {
    const key = durableStorageRead("otenkiLastOfflineProfileKey").value;
    if (!key || !storageRead(key)) {
        alert("この端末には、まだ安心メモが保存されていません。");
        return;
    }
    loadOfflineProfile(key);
    openScreen("offline-kit");
}

function backFromOfflineKit() {
    if (appState.userName && appState.accountId && appState.securityKey) {
        openScreen("dashboard");
    } else {
        openScreen("login");
    }
}

/* =====================================================
   ネット接続表示・PWAインストール
===================================================== */
function updateNetworkState() {
    const online = navigator.onLine;
    const banner = document.getElementById("networkBanner");
    const status = document.getElementById("networkStatusText");
    const globalStatus = document.getElementById("globalConnectionStatus");

    banner?.classList.toggle("hidden", online);
    if (status) {
        status.innerText = online
            ? "🟢 オンライン：最新情報を取得できます。"
            : "⚫ オフライン：保存した家族ルール・安心メモを利用できます。";
    }
    if (globalStatus && !online) {
        globalStatus.innerText = "オフライン";
    }

    if (online) {
        if (appState.accountId) startPolling();
    } else {
        stopPolling();
    }
    renderOfflineKit();
}

async function installPwaApp() {
    if (!deferredInstallPrompt) {
        alert("このブラウザでは自動の追加画面を出せません。ブラウザのメニューから『ホーム画面に追加』または『アプリをインストール』を選んでください。");
        return;
    }

    deferredInstallPrompt.prompt();
    try {
        await deferredInstallPrompt.userChoice;
    } finally {
        deferredInstallPrompt = null;
        document.getElementById("installAppButton")?.classList.add("hidden");
    }
}

function handlePwaInstallPrompt(event) {
    event.preventDefault();
    deferredInstallPrompt = event;
    document.getElementById("installAppButton")?.classList.remove("hidden");
}

function handlePwaInstalled() {
    deferredInstallPrompt = null;
    document.getElementById("installAppButton")?.classList.add("hidden");
    triggerPushNotification("アプリを追加しました", "ホーム画面からすぐ開けます。大切な安心メモは端末にも保存されます。");
}

function initJSTBackgroundMonitors() {
    if (jstMonitorStarted) return;
    jstMonitorStarted = true;

    setInterval(() => {
        if (!appState.userName) return;
        const jst = getJSTNow();
        const h = jst.getHours();
        const m = jst.getMinutes();
        const dateKey = `${jst.toDateString()}-${h}-${m}`;

        if (h === 6 && m === 0 && lastNotifiedKey !== dateKey) {
            lastNotifiedKey = dateKey;
            triggerPushNotification("朝6:00 定時お天気レポート", "【JST】本日の天気予報と生活アドバイスをお届けします。");
        } else if (h === 18 && m === 30 && lastNotifiedKey !== dateKey) {
            lastNotifiedKey = dateKey;
            triggerPushNotification("夜18:30 翌日お天気レポート", "【JST】明日の天気予報と夜間見守りのお知らせをお届けします。");
        }
    }, 30000);
}

/* =====================================================
   文字列エスケープ
===================================================== */
function escapeHtml(value) {
    return String(value).replace(/[&<>'"]/g, ch => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;"
    }[ch]));
}

function escapeJs(value) {
    // onclick属性にも安全に埋め込めるよう、文字列とHTML属性の両方をエスケープ。
    return escapeHtml(String(value).replace(/\\/g,"\\\\").replace(/'/g,"\\'").replace(/\r/g,"\\r").replace(/\n/g,"\\n"));
}

/* =====================================================
   イベントリスナー・初期化
===================================================== */
function closeFriendRequestModal() {
    currentFriendRequest = null;
    document.getElementById("friendRequestModal")?.classList.add("hidden");
}

function acceptCurrentFriendRequest() {
    if (!currentFriendRequest?.id) {
        closeFriendRequestModal();
        return;
    }
    acceptFriendRequest(currentFriendRequest.id);
    closeFriendRequestModal();
}

function rejectCurrentFriendRequest() {
    if (!currentFriendRequest?.id) {
        closeFriendRequestModal();
        return;
    }
    rejectFriendRequest(currentFriendRequest.id);
    closeFriendRequestModal();
}

window.addEventListener("online", updateNetworkState);
window.addEventListener("offline", updateNetworkState);
window.addEventListener("beforeinstallprompt", handlePwaInstallPrompt);
window.addEventListener("appinstalled", handlePwaInstalled);

window.addEventListener("storage", event => {
    if (!event.key) return;
    if (event.key === currentOfflineStorageKey || event.key === "otenkiLastOfflineProfileKey") {
        loadOfflineProfile(currentOfflineStorageKey || undefined);
        renderFamilyRuleScenarioGrid();
        renderSavedFamilyRules();
        hydrateOfflineForm();
        renderOfflineKit();
    }
});

document.addEventListener("keydown", event => {
    if (event.key === "Escape") {
        closeFriendModal();
        closeFriendRequestModal();
        closeHazardPostModal();
    }
    if (event.key === "Enter" && event.target?.id === "familyRuleCustomInput") {
        event.preventDefault();
        saveFamilyRuleCustomAnswer();
    }
});

document.addEventListener("click", event => {
    const friendModal = document.getElementById("friendModal");
    if (friendModal && event.target === friendModal) closeFriendModal();

    const requestModal = document.getElementById("friendRequestModal");
    if (requestModal && event.target === requestModal) closeFriendRequestModal();

    const hazardModal = document.getElementById("hazardPostModal");
    if (hazardModal && event.target === hazardModal) closeHazardPostModal();

    const enableButton = event.target.closest("#enablePushButton");
    if (enableButton) enableRealPushNotifications();

    const disableButton = event.target.closest("#disablePushButton");
    if (disableButton) disableRealPushNotifications();
});

document.addEventListener("DOMContentLoaded", () => {
    document.getElementById("loginForm")?.addEventListener("submit", event => {
        event.preventDefault();
        if (!event.isComposing) void handleAuth("login");
    });
    document.getElementById("loginSecurityKey")?.addEventListener("keydown", event => {
        const caps = document.getElementById("capsLockHint");
        if (caps) caps.hidden = !event.getModifierState?.("CapsLock");
        if (event.isComposing && event.key==="Enter") event.preventDefault();
    });
    document.getElementById("loginApiTarget").textContent = API_BASE_URL || "未設定：HTMLを直接開かないでください";
    const previous=storageRead("otenkiLastLoginName");
    if (previous) document.getElementById("loginName").value=previous;
    closePushBanner();
    loadAppState(); loadOfflineProfile(); updateOfflineEntryAvailability();
    setPlaceKind("danger"); updateQuizModeButtons();
    renderFamilyRuleScenarioGrid(); renderSavedFamilyRules(); hydrateOfflineForm(); renderOfflineKit();
    if (appState.accountId && appState.securityKey) {
        updateUserHeader(); renderFriends(); renderFriendRequests();
        if (navigator.onLine) {
            openScreen("login");
            setLoginButtonsDisabled(true);
            showLoginError("保存したログイン情報を確認しています…");
            void restoreSavedLogin().finally(()=>{
                setLoginButtonsDisabled(false);
                if(appState.accountId) hideLoginError();
            });
        } else {
            openScreen("dashboard");
        }
        initJSTBackgroundMonitors();
    } else openScreen("login");
    // 必ず画面・入力イベントを先に準備。以降の通信は失敗してもログインを妨げない。
    void registerPushServiceWorker();
    void updatePushPermissionStatus();
    updateNetworkState();
    ["tomorrowPlanTimeNote","tomorrowPlanCautionNote","tomorrowPlanFamilyDecision"].forEach(id=>{
        document.getElementById(id)?.addEventListener("input",saveTomorrowPlanDraft);
    });
    document.getElementById("tomorrowCustomItemInput")?.addEventListener("keydown",event=>{
        if(event.key==="Enter"&&!event.isComposing){event.preventDefault();addTomorrowCustomItem();}
    });
});

function persistBeforeSuspend() {
    // ブラウザ/PWAをログアウトせず閉じても、現在のアカウントと下書きを先に同期する。
    // すべて同期保存なので、終了直前でもネット通信を待たない。
    if (!appState.accountId || !appState.securityKey) return;
    try { saveAppState(); } catch {}
    try { if (!tomorrowPlanState.saved) saveTomorrowPlanDraft(true); } catch {}
}

document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") persistBeforeSuspend();
});
window.addEventListener("pagehide", persistBeforeSuspend);

window.addEventListener("pageshow", event => {
    if (event.persisted && appState.accountId && appState.securityKey) {
        void restoreSavedLogin();
    }
});


function accountStorageKey(kind) {
    const id=appState.accountId || offlineProfile.ownerId || "guest";
    return `otenki:${API_BASE_URL}:${id}:${kind}`;
}
function readSavedArray(key) {
    // アカウント別データは本体が欠落・破損しても予備から復元する。
    // 旧共有キーは従来どおり読める。
    if (key === "otenkiWisdomBank") {
        const raw=storageRead(key);
        if(!raw)return[];
        const value=JSON.parse(raw);
        if(!Array.isArray(value))throw new Error("InvalidSavedArray");
        return value;
    }
    const stored = durableJsonRead(key, Array.isArray);
    return stored.value || [];
}
function todayDate() {
    return new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Tokyo"}).format(new Date());
}
function tomorrowDate() {
    return new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Tokyo"}).format(new Date(Date.now()+86400000));
}
function numberOrNaN(value) { return value===null || value===undefined || value==="" ? NaN : Number(value); }
function planMessage(message,ok) {
    const el=document.getElementById("tomorrowPlanSaveMessage");if(!el)return;
    el.className=`mt-3 rounded-2xl p-3 text-sm border ${ok?"bg-emerald-50 border-emerald-200 text-emerald-900":"bg-amber-50 border-amber-200 text-amber-900"}`;
    el.textContent=message;
}
let tomorrowForecastRequest = null;
async function getTomorrowForecast() {
    const key=accountStorageKey("forecast"), date=tomorrowDate();
    let cached=null;
    try {cached=JSON.parse(storageRead(key)||"null");}catch{}
    const usable=cached?.forecastDate===date;
    if(!navigator.onLine) return usable?{...cached,cached:true}:null;
    if(usable && Date.now()-Date.parse(cached.fetchedAt)<300000)return cached;
    if(!tomorrowForecastRequest) {
        tomorrowForecastRequest=apiRequest("/api/weather/tomorrow",{skipAuth:true},12000)
            .finally(()=>{tomorrowForecastRequest=null;});
    }
    const result=await tomorrowForecastRequest;
    if(!result.ok)return usable?{...cached,cached:true}:null;
    const data=result.data;
    if(data.date!==date)return null;
    const forecast={description:String(data.description||"天候不明"),tempMax:finiteOrNull(data.temp_max),
        tempMin:finiteOrNull(data.temp_min),pop:finiteOrNull(data.pop),wind:finiteOrNull(data.wind_speed_max),
        forecastDate:date,fetchedAt:String(data.fetched_at||new Date().toISOString()),cached:false};
    storageWrite(key,JSON.stringify(forecast));
    return forecast;
}
function finiteOrNull(value) { const n=numberOrNaN(value);return Number.isFinite(n)?n:null; }
function loadLegacyTomorrowDraft() {
    const raw=storageRead(TOMORROW_PLAN_DRAFT_KEY);
    if(!raw){alert("旧版の下書きはありません。");return;}
    if(!confirm("この端末で以前に作った共通の下書きです。内容を自分の下書きとして読み込みますか？"))return;
    try{
        const old=JSON.parse(raw);
        resetTomorrowPlanState();
        tomorrowPlanState={...tomorrowPlanState,...old,id:newLocalId(),saved:false,weather:null,
            step:1,items:Array.isArray(old.items)?old.items:[],cautions:Array.isArray(old.cautions)?old.cautions:[],
            consultChoice:"pending",forecastDate:tomorrowDate()};
        renderTomorrowPlan();saveTomorrowPlanDraft(false);void fetchTomorrowForPlan();
    }catch{alert("旧版の下書きを読み込めません。元データは変更していません。");}
}

function newLocalId() {
    // randomUUIDはHTTPS/localhost以外で使えない場合があるため、記録IDには代替を用意。
    if (typeof crypto.randomUUID==="function") return crypto.randomUUID();
    const b=crypto.getRandomValues(new Uint8Array(16));
    return Array.from(b,v=>v.toString(16).padStart(2,"0")).join("");
}
