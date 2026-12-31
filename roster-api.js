/*!
 * register 跨系統唯讀名冊 SDK (roster-api.js) v1.0.0
 * 部署位置：https://sysop-coder.github.io/register/roster-api.js
 *
 * 雙層分流架構（方案 B）：
 *   第 1 層（免登入公開統計摘要）：原生 fetch() 讀取 /public_roster_summary.json（僅含當前學期各班人數，零 Firebase SDK 相依）
 *   第 2 層（授權含姓名名冊）：啟動獨立具名 Firebase App（registerReader）執行 Google 登入與白名單唯讀
 *     - 允許角色：admin / operator / reader
 *     - 最小權限範圍：僅讀取 /attendance/settings/{schoolName,activeSemesterId,semesters} 與 /attendance/rosters
 *     - 與宿主頁面自身的 Firebase 專案（如 ispace）完全隔離，不互相覆蓋
 */
(function (global) {
  'use strict';

  const REGISTER_CONFIG = {
    apiKey: 'AIzaSyAfJMfUMYTDEKsYHuTzehBzPsHzLw0W4zo',
    authDomain: 'register-e1c53.firebaseapp.com',
    databaseURL: 'https://register-e1c53-default-rtdb.asia-southeast1.firebasedatabase.app',
    projectId: 'register-e1c53',
    storageBucket: 'register-e1c53.firebasestorage.app',
    messagingSenderId: '899707870449',
    appId: '1:899707870449:web:382bc79aff807abedd1d50'
  };

  // 與 database.rules.json 保持一致
  const SUPER_ADMIN_EMAILS = [
    'sysop@mail.ftjh.tc.edu.tw',
    'cjh123@gmail.com'
  ];

  const ALLOWED_ROLES = ['admin', 'operator', 'reader'];
  const CACHE_PREFIX_PUBLIC = 'register_api_v1_pub_';
  const CACHE_PREFIX_PRIVATE = 'register_api_v1_priv_';

  const runtime = {
    appName: 'registerReader',
    sdkVersion: '10.12.2',
    cacheTtlMs: 5 * 60 * 1000, // 預設快取 5 分鐘
    app: null,
    auth: null,
    db: null,
    initPromise: null,
    authReadyPromise: null,
    redirectHandled: false,
    lastUid: undefined,
    scriptPromises: {},
    memCache: {}
  };

  // ---------------------------------------------------------------------------
  // 內部工具函式
  // ---------------------------------------------------------------------------
  function isSuperAdmin(email) {
    return SUPER_ADMIN_EMAILS.includes(String(email || '').trim().toLowerCase());
  }

  function emailToKey(email) {
    return String(email || '').trim().toLowerCase().replace(/\./g, ',');
  }

  function makeClassKey(grade, cls) {
    const g = Number(grade);
    const c = Number(cls);
    const gStr = Number.isFinite(g) && g > 0 ? String(g) : String(grade || '').trim();
    const cStr = Number.isFinite(c) && c > 0 ? String(c).padStart(2, '0') : String(cls || '').trim();
    return `${gStr}_${cStr}`;
  }

  function parseOptions(raw) {
    if (raw === true) return { forceRefresh: true };
    if (raw && typeof raw === 'object') return { ...raw };
    return {};
  }

  function parseSemAndOptions(semIdOrOpts, maybeOpts) {
    if (semIdOrOpts && typeof semIdOrOpts === 'object') {
      return { semId: null, options: { ...semIdOrOpts } };
    }
    if (typeof semIdOrOpts === 'boolean') {
      return { semId: null, options: { forceRefresh: semIdOrOpts } };
    }
    return {
      semId: semIdOrOpts ? String(semIdOrOpts).trim() : null,
      options: parseOptions(maybeOpts)
    };
  }

  function cloneData(val) {
    if (val == null) return val;
    try {
      return JSON.parse(JSON.stringify(val));
    } catch {
      return val;
    }
  }

  function makeError(code, message, cause) {
    const err = new Error(message);
    err.code = code;
    if (cause) err.cause = cause;
    return err;
  }

  // ---------------------------------------------------------------------------
  // 快取層（記憶體 ＋ sessionStorage，失敗時自動降級）
  // ---------------------------------------------------------------------------
  function readCache(key, ttlMs) {
    const effectiveTtl = Number.isFinite(ttlMs) ? ttlMs : runtime.cacheTtlMs;
    const now = Date.now();

    const mem = runtime.memCache[key];
    if (mem && (now - mem.savedAt) < effectiveTtl) {
      return cloneData(mem.data);
    }

    try {
      const raw = global.sessionStorage && global.sessionStorage.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && (now - parsed.savedAt) < effectiveTtl) {
        runtime.memCache[key] = parsed;
        return cloneData(parsed.data);
      }
    } catch {
      // 忽略受限沙盒或停用 storage 環境
    }
    return null;
  }

  function writeCache(key, data) {
    const record = { savedAt: Date.now(), data: cloneData(data) };
    runtime.memCache[key] = record;
    try {
      if (global.sessionStorage) {
        global.sessionStorage.setItem(key, JSON.stringify(record));
      }
    } catch {
      // 容量不足或沙盒環境略過持久化
    }
  }

  function clearCacheByPrefix(prefix) {
    Object.keys(runtime.memCache).forEach(k => {
      if (!prefix || k.startsWith(prefix)) delete runtime.memCache[k];
    });
    try {
      if (!global.sessionStorage) return;
      const toRemove = [];
      for (let i = 0; i < global.sessionStorage.length; i++) {
        const k = global.sessionStorage.key(i);
        if (k && (!prefix || k.startsWith(prefix))) toRemove.push(k);
      }
      toRemove.forEach(k => global.sessionStorage.removeItem(k));
    } catch {
      // 忽略 storage 存取錯誤
    }
  }

  function clearPrivateCache() {
    clearCacheByPrefix(CACHE_PREFIX_PRIVATE);
  }

  function clearAllCache() {
    clearCacheByPrefix(CACHE_PREFIX_PUBLIC);
    clearCacheByPrefix(CACHE_PREFIX_PRIVATE);
  }

  // ---------------------------------------------------------------------------
  // 動態載入 Firebase compat SDK（僅於第 2 層授權讀取時觸發）
  // ---------------------------------------------------------------------------
  function hasFirebaseApp() {
    return !!(global.firebase && typeof global.firebase.initializeApp === 'function');
  }

  function hasFirebaseAuth() {
    return !!(hasFirebaseApp() && typeof global.firebase.auth === 'function');
  }

  function hasFirebaseDatabase() {
    return !!(hasFirebaseApp() && typeof global.firebase.database === 'function');
  }

  function loadScript(url, checkReady) {
    if (checkReady()) return Promise.resolve();
    if (runtime.scriptPromises[url]) return runtime.scriptPromises[url];

    runtime.scriptPromises[url] = new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[src="${url}"]`);
      if (existing) {
        const start = Date.now();
        const timer = setInterval(() => {
          if (checkReady()) {
            clearInterval(timer);
            resolve();
          } else if (Date.now() - start > 10000) {
            clearInterval(timer);
            delete runtime.scriptPromises[url];
            reject(makeError('sdk/timeout', `載入 ${url} 逾時`));
          }
        }, 80);
        return;
      }

      const sc = document.createElement('script');
      sc.src = url;
      sc.async = true;
      sc.crossOrigin = 'anonymous';
      sc.onload = () => {
        if (checkReady()) {
          resolve();
        } else {
          // 少數瀏覽器需等下一 microtask 掛載完成
          setTimeout(() => {
            if (checkReady()) resolve();
            else {
              delete runtime.scriptPromises[url];
              reject(makeError('sdk/invalid', `載入完成但未偵測到預期物件：${url}`));
            }
          }, 30);
        }
      };
      sc.onerror = () => {
        delete runtime.scriptPromises[url];
        reject(makeError('sdk/load-failed', `無法載入 Firebase SDK：${url}`));
      };
      document.head.appendChild(sc);
    });

    return runtime.scriptPromises[url];
  }

  async function ensureFirebaseApp() {
    if (runtime.initPromise) return runtime.initPromise;

    runtime.initPromise = (async () => {
      const base = `https://www.gstatic.com/firebasejs/${runtime.sdkVersion}`;
      await loadScript(`${base}/firebase-app-compat.js`, hasFirebaseApp);
      await Promise.all([
        loadScript(`${base}/firebase-auth-compat.js`, hasFirebaseAuth),
        loadScript(`${base}/firebase-database-compat.js`, hasFirebaseDatabase)
      ]);

      const apps = global.firebase.apps || [];
      let app = apps.find(a => a && a.name === runtime.appName);
      if (!app) {
        app = global.firebase.initializeApp(REGISTER_CONFIG, runtime.appName);
      }
      const auth = global.firebase.auth(app);
      const db = global.firebase.database(app);

      runtime.app = app;
      runtime.auth = auth;
      runtime.db = db;

      // 切換或登出帳號時，立刻清除私人名冊快取
      auth.onAuthStateChanged((user) => {
        const nextUid = user ? user.uid : null;
        if (runtime.lastUid !== undefined && runtime.lastUid !== nextUid) {
          clearPrivateCache();
        }
        runtime.lastUid = nextUid;
      });

      // 等待首次登入態恢復（避免頁面剛開時誤判為未登入）
      if (!runtime.authReadyPromise) {
        runtime.authReadyPromise = new Promise((resolve) => {
          const unsub = auth.onAuthStateChanged((user) => {
            unsub();
            resolve(user || null);
          });
        });
      }

      if (!runtime.redirectHandled) {
        runtime.redirectHandled = true;
        auth.getRedirectResult().catch(() => {});
      }

      return { app, auth, db };
    })().catch((err) => {
      runtime.initPromise = null;
      throw err;
    });

    return runtime.initPromise;
  }

  // ---------------------------------------------------------------------------
  // 驗證登入者角色與授權資訊
  // ---------------------------------------------------------------------------
  async function resolveAccessInfo(user, options) {
    const opts = parseOptions(options);
    if (!user) {
      return {
        authorized: false,
        role: null,
        enabled: false,
        email: null,
        uid: null,
        reason: 'signed_out'
      };
    }

    const email = String(user.email || '').trim().toLowerCase();
    if (!user.emailVerified) {
      return {
        authorized: false,
        role: null,
        enabled: false,
        email,
        uid: user.uid,
        reason: 'unverified'
      };
    }

    if (isSuperAdmin(email)) {
      return {
        authorized: true,
        role: 'admin',
        enabled: true,
        email,
        uid: user.uid,
        reason: 'ok'
      };
    }

    const cacheKey = `${CACHE_PREFIX_PRIVATE}access_${user.uid}`;
    if (!opts.forceRefresh) {
      const cached = readCache(cacheKey, Math.min(runtime.cacheTtlMs, 2 * 60 * 1000));
      if (cached) return cached;
    }

    try {
      const { db } = await ensureFirebaseApp();
      const snap = await db.ref(`attendance/whitelist/${emailToKey(email)}`).once('value');
      const row = snap.val();
      let result;
      if (!row) {
        result = { authorized: false, role: null, enabled: false, email, uid: user.uid, reason: 'not_in_whitelist' };
      } else if (row.enabled !== true) {
        result = { authorized: false, role: row.role || null, enabled: false, email, uid: user.uid, reason: 'disabled' };
      } else if (!ALLOWED_ROLES.includes(row.role)) {
        result = { authorized: false, role: row.role || null, enabled: true, email, uid: user.uid, reason: 'invalid_role' };
      } else {
        result = { authorized: true, role: row.role, enabled: true, email, uid: user.uid, reason: 'ok' };
      }
      writeCache(cacheKey, result);
      return result;
    } catch (err) {
      return {
        authorized: false,
        role: null,
        enabled: false,
        email,
        uid: user.uid,
        reason: 'error',
        error: err
      };
    }
  }

  async function requireAuthorized(options) {
    const { auth } = await ensureFirebaseApp();
    await runtime.authReadyPromise;
    const user = auth.currentUser;
    const access = await resolveAccessInfo(user, options);
    if (!access.authorized) {
      const msgMap = {
        signed_out: '請先呼叫 RosterAPI.signIn() 登入 Google 帳號',
        unverified: '此 Google 帳號的 Email 尚未完成驗證',
        not_in_whitelist: `帳號 ${access.email} 尚未加入 register 白名單`,
        disabled: `帳號 ${access.email} 已在白名單中停用`,
        invalid_role: `帳號 ${access.email} 的角色權限設定無效`,
        error: '檢查白名單權限失敗，請確認網路與 Firebase 安全規則設定'
      };
      throw makeError(`auth/${access.reason}`, msgMap[access.reason] || '無存取權限', access.error);
    }
    return { user, access };
  }

  // ---------------------------------------------------------------------------
  // 第 1 層：免登入公開統計摘要（僅含當前學期，不含姓名與具體空號）
  // ---------------------------------------------------------------------------
  async function getSummary(options) {
    const opts = parseOptions(options);
    const cacheKey = `${CACHE_PREFIX_PUBLIC}summary`;
    if (!opts.forceRefresh) {
      const cached = readCache(cacheKey, opts.cacheTtlMs);
      if (cached) return cached;
    }

    const url = `${REGISTER_CONFIG.databaseURL}/public_roster_summary.json`;
    let res;
    try {
      res = await fetch(url, { method: 'GET', cache: opts.forceRefresh ? 'no-store' : 'default' });
    } catch (err) {
      throw makeError('network/fetch-failed', '無法連線至 register 公開統計摘要（請檢查網路連線）', err);
    }

    if (res.status === 401 || res.status === 403) {
      throw makeError('summary/permission-denied', '無法讀取公開統計摘要：請確認 Firebase 安全規則已開放 /public_roster_summary 匿名唯讀');
    }
    if (!res.ok) {
      throw makeError('summary/http-error', `讀取公開統計摘要失敗（HTTP ${res.status}）`);
    }

    const raw = await res.json();
    if (!raw || typeof raw !== 'object') {
      throw makeError('summary/empty', '尚未發布公開統計摘要（請管理員至 register 系統設定點擊「重新發布公開統計摘要」）');
    }

    const summary = {
      schoolName: String(raw.schoolName || ''),
      semesterId: String(raw.semesterId || ''),
      year: Number(raw.year) || 0,
      term: Number(raw.term) || 0,
      startDate: raw.startDate ? String(raw.startDate) : '',
      totalClasses: Number(raw.totalClasses) || 0,
      totalStudents: Number(raw.totalStudents) || 0,
      updatedAt: Number(raw.updatedAt) || 0,
      grades: (raw.grades && typeof raw.grades === 'object') ? raw.grades : {},
      classes: (raw.classes && typeof raw.classes === 'object') ? raw.classes : {}
    };

    writeCache(cacheKey, summary);
    return cloneData(summary);
  }

  async function getPublicClasses(options) {
    const summary = await getSummary(options);
    return Object.entries(summary.classes || {})
      .filter(([, c]) => c && c.grade != null && c.cls != null)
      .map(([classKey, c]) => ({
        classKey,
        grade: Number(c.grade),
        cls: Number(c.cls),
        label: `${Number(c.grade)}年${Number(c.cls)}班`,
        studentCount: Number(c.studentCount) || 0,
        maxSeat: Number(c.maxSeat) || 0,
        emptyCount: Number(c.emptyCount) || 0
      }))
      .sort((a, b) => (a.grade - b.grade) || (a.cls - b.cls));
  }

  async function getPublicGradeSummary(options) {
    const summary = await getSummary(options);
    return Object.values(summary.grades || {})
      .filter(g => g && g.grade != null)
      .map(g => ({
        grade: Number(g.grade),
        classCount: Number(g.classCount) || 0,
        studentCount: Number(g.studentCount) || 0
      }))
      .sort((a, b) => a.grade - b.grade);
  }

  // ---------------------------------------------------------------------------
  // 第 2 層：驗證與最小權限設定／名冊讀取
  // ---------------------------------------------------------------------------
  async function signIn() {
    const { auth } = await ensureFirebaseApp();
    const provider = new global.firebase.auth.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });

    try {
      const cred = await auth.signInWithPopup(provider);
      const access = await resolveAccessInfo(cred.user, { forceRefresh: true });
      return { user: cred.user, access };
    } catch (err) {
      const code = err && err.code;
      if (code === 'auth/popup-blocked') {
        await auth.signInWithRedirect(provider);
        return { user: null, access: null, redirecting: true };
      }
      if (code === 'auth/operation-not-supported-in-this-environment') {
        throw makeError(code, '目前環境不支援 Google 登入（請透過 https://sysop-coder.github.io/ 或 http://localhost 開啟，勿使用 file:/// 或受限預覽視窗）', err);
      }
      if (code === 'auth/admin-restricted-operation') {
        throw makeError(code, '此 Firebase 專案目前禁止首次建立新帳號，請聯絡管理員開啟 Enable create (sign-up) 或預建帳號', err);
      }
      throw err;
    }
  }

  async function signOut() {
    clearPrivateCache();
    if (!runtime.auth) {
      // 尚未初始化時仍確保清除本地快取
      return;
    }
    await runtime.auth.signOut();
  }

  async function getUser() {
    const { auth } = await ensureFirebaseApp();
    await runtime.authReadyPromise;
    return auth.currentUser || null;
  }

  async function getAccessInfo(options) {
    const user = await getUser();
    return resolveAccessInfo(user, options);
  }

  function onAuthStateChanged(callback) {
    if (typeof callback !== 'function') {
      throw makeError('args/invalid', 'onAuthStateChanged 需要傳入回呼函式');
    }
    let cancelled = false;
    let firebaseUnsub = null;

    ensureFirebaseApp()
      .then(({ auth }) => {
        if (cancelled) return;
        firebaseUnsub = auth.onAuthStateChanged(async (user) => {
          if (cancelled) return;
          const access = await resolveAccessInfo(user);
          if (!cancelled) callback(user || null, access);
        });
      })
      .catch((err) => {
        if (!cancelled) {
          callback(null, { authorized: false, role: null, enabled: false, email: null, uid: null, reason: 'error', error: err });
        }
      });

    return function unsubscribe() {
      cancelled = true;
      if (typeof firebaseUnsub === 'function') firebaseUnsub();
    };
  }

  // 僅讀取 reader 被授權的 3 個設定子節點（schoolName, activeSemesterId, semesters）
  async function getSettings(options) {
    const opts = parseOptions(options);
    const { user } = await requireAuthorized();
    const cacheKey = `${CACHE_PREFIX_PRIVATE}settings_${user.uid}`;
    if (!opts.forceRefresh) {
      const cached = readCache(cacheKey, opts.cacheTtlMs);
      if (cached) return cached;
    }

    const { db } = await ensureFirebaseApp();
    const [schoolSnap, activeSnap, semsSnap] = await Promise.all([
      db.ref('attendance/settings/schoolName').once('value'),
      db.ref('attendance/settings/activeSemesterId').once('value'),
      db.ref('attendance/settings/semesters').once('value')
    ]);

    const settings = {
      schoolName: schoolSnap.val() || '',
      activeSemesterId: activeSnap.val() || '',
      semesters: semsSnap.val() || {}
    };

    writeCache(cacheKey, settings);
    return cloneData(settings);
  }

  async function getActiveSemesterId(options) {
    const settings = await getSettings(options);
    return settings.activeSemesterId;
  }

  async function getSemesters(options) {
    const settings = await getSettings(options);
    const activeId = settings.activeSemesterId;
    return Object.values(settings.semesters || {})
      .filter(s => s && s.id)
      .map(s => ({
        id: String(s.id),
        year: Number(s.year) || 0,
        term: Number(s.term) || 0,
        startDate: s.startDate ? String(s.startDate) : '',
        archived: s.archived === true,
        isActive: String(s.id) === activeId,
        label: `${Number(s.year)} 學年度第 ${Number(s.term)} 學期`
      }))
      .sort((a, b) => (b.year - a.year) || (b.term - a.term));
  }

  function normalizeClassObject(classKey, rawCls) {
    const grade = Number(rawCls.grade);
    const cls = Number(rawCls.cls);
    const rawSeats = rawCls.seats && typeof rawCls.seats === 'object' ? rawCls.seats : {};
    const students = [];
    const seatsMap = {};
    let maxSeat = 0;

    Object.entries(rawSeats).forEach(([seatStr, stu]) => {
      if (!stu || String(stu.name || '').trim() === '') return;
      const seat = Number(seatStr);
      if (!Number.isFinite(seat) || seat <= 0) return;
      const name = String(stu.name).trim();
      const displayName = String(stu.displayName || '').trim();
      const item = {
        seat,
        name,
        displayName,
        printName: displayName || name
      };
      students.push(item);
      seatsMap[String(seat)] = item;
      if (seat > maxSeat) maxSeat = seat;
    });

    students.sort((a, b) => a.seat - b.seat);

    const emptySeats = [];
    for (let s = 1; s <= maxSeat; s++) {
      if (!seatsMap[String(s)]) emptySeats.push(s);
    }

    return {
      classKey,
      grade,
      cls,
      label: `${grade}年${cls}班`,
      studentCount: students.length,
      maxSeat,
      emptyCount: emptySeats.length,
      emptySeats,
      students,
      seatsMap
    };
  }

  async function getAllRosters(semIdOrOpts, maybeOpts) {
    const { semId, options } = parseSemAndOptions(semIdOrOpts, maybeOpts);
    const { user } = await requireAuthorized();
    const targetSemId = semId || await getActiveSemesterId(options);
    if (!targetSemId) {
      throw makeError('roster/no-semester', '找不到目前使用中的學期代碼');
    }

    const cacheKey = `${CACHE_PREFIX_PRIVATE}rosters_${user.uid}_${targetSemId}`;
    if (!options.forceRefresh) {
      const cached = readCache(cacheKey, options.cacheTtlMs);
      if (cached) return cached;
    }

    const { db } = await ensureFirebaseApp();
    const snap = await db.ref(`attendance/rosters/${targetSemId}`).once('value');
    const raw = snap.val() || {};

    const classes = {};
    let totalClasses = 0;
    let totalStudents = 0;

    Object.entries(raw).forEach(([classKey, rawCls]) => {
      if (!rawCls || rawCls.grade == null || rawCls.cls == null) return;
      const normalized = normalizeClassObject(classKey, rawCls);
      classes[classKey] = normalized;
      totalClasses++;
      totalStudents += normalized.studentCount;
    });

    const result = {
      semesterId: targetSemId,
      totalClasses,
      totalStudents,
      fetchedAt: Date.now(),
      classes
    };

    writeCache(cacheKey, result);
    return cloneData(result);
  }

  async function getClasses(semIdOrOpts, maybeOpts) {
    const data = await getAllRosters(semIdOrOpts, maybeOpts);
    return Object.values(data.classes || {})
      .map(c => ({
        semesterId: data.semesterId,
        classKey: c.classKey,
        grade: c.grade,
        cls: c.cls,
        label: c.label,
        studentCount: c.studentCount,
        maxSeat: c.maxSeat,
        emptyCount: c.emptyCount,
        emptySeats: c.emptySeats
      }))
      .sort((a, b) => (a.grade - b.grade) || (a.cls - b.cls));
  }

  async function getClassRosterByKey(classKey, semIdOrOpts, maybeOpts) {
    const ck = String(classKey || '').trim();
    if (!ck) throw makeError('args/invalid', '請提供有效的 classKey（如 "7_01"）');
    const { semId, options } = parseSemAndOptions(semIdOrOpts, maybeOpts);

    if (options.singleOnly) {
      await requireAuthorized();
      const targetSemId = semId || await getActiveSemesterId(options);
      const { db } = await ensureFirebaseApp();
      const snap = await db.ref(`attendance/rosters/${targetSemId}/${ck}`).once('value');
      const rawCls = snap.val();
      if (!rawCls || rawCls.grade == null || rawCls.cls == null) return null;
      return { semesterId: targetSemId, ...normalizeClassObject(ck, rawCls) };
    }

    const all = await getAllRosters(semId, options);
    const cls = all.classes[ck];
    if (!cls) return null;
    return { semesterId: all.semesterId, ...cls };
  }

  async function getClassRoster(grade, cls, semIdOrOpts, maybeOpts) {
    const ck = makeClassKey(grade, cls);
    return getClassRosterByKey(ck, semIdOrOpts, maybeOpts);
  }

  async function getStudent(grade, cls, seat, semIdOrOpts, maybeOpts) {
    const seatNum = Number(seat);
    if (!Number.isFinite(seatNum) || seatNum <= 0) return null;
    const roster = await getClassRoster(grade, cls, semIdOrOpts, maybeOpts);
    if (!roster) return null;
    const stu = roster.seatsMap[String(seatNum)];
    if (!stu) return null;
    return {
      semesterId: roster.semesterId,
      classKey: roster.classKey,
      grade: roster.grade,
      cls: roster.cls,
      label: roster.label,
      ...stu
    };
  }

  async function searchStudents(keyword, semIdOrOpts, maybeOpts) {
    const kw = String(keyword || '').trim().toLowerCase();
    if (!kw) return [];
    const data = await getAllRosters(semIdOrOpts, maybeOpts);
    const hits = [];

    Object.values(data.classes || {})
      .sort((a, b) => (a.grade - b.grade) || (a.cls - b.cls))
      .forEach(c => {
        c.students.forEach(stu => {
          if (
            stu.name.toLowerCase().includes(kw) ||
            stu.displayName.toLowerCase().includes(kw)
          ) {
            hits.push({
              semesterId: data.semesterId,
              classKey: c.classKey,
              grade: c.grade,
              cls: c.cls,
              label: c.label,
              ...stu
            });
          }
        });
      });

    return hits;
  }

  function configure(opts) {
    if (!opts || typeof opts !== 'object') return;
    if (Number.isFinite(opts.cacheTtlMs) && opts.cacheTtlMs >= 0) {
      runtime.cacheTtlMs = opts.cacheTtlMs;
    }
    if (typeof opts.sdkVersion === 'string' && opts.sdkVersion.trim()) {
      runtime.sdkVersion = opts.sdkVersion.trim();
    }
    if (!runtime.app && typeof opts.appName === 'string' && opts.appName.trim()) {
      runtime.appName = opts.appName.trim();
    }
  }

  // ---------------------------------------------------------------------------
  // 對外介面
  // ---------------------------------------------------------------------------
  const RosterAPI = {
    version: '1.0.0',
    projectId: REGISTER_CONFIG.projectId,
    databaseURL: REGISTER_CONFIG.databaseURL,
    summaryURL: `${REGISTER_CONFIG.databaseURL}/public_roster_summary.json`,
    configure,
    makeClassKey,
    clearCache: clearAllCache,

    // 第 1 層：免登入公開摘要（僅當前學期，不含姓名與空號清單）
    getSummary,
    getPublicClasses,
    getPublicGradeSummary,

    // 第 2 層：Google 登入與授權驗證
    signIn,
    signOut,
    getUser,
    getAccessInfo,
    onAuthStateChanged,

    // 第 2 層：授權唯讀設定與含姓名名冊
    getSettings,
    getActiveSemesterId,
    getSemesters,
    getAllRosters,
    getClasses,
    getClassRoster,
    getClassRosterByKey,
    getStudent,
    searchStudents
  };

  global.RosterAPI = RosterAPI;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = RosterAPI;
  }
})(typeof window !== 'undefined' ? window : globalThis);