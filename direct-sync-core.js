(function () {
  "use strict";

  var CONFIG_URL = "https://os.senryoyakusha.com/api/shifts/line/config";
  var OPERATIONS_URL = "https://os.senryoyakusha.com/api/shifts/line/operations/bound-v1";
  // The legacy IndexedDB queue has no owner field. Leave it intact and use the
  // authenticated journal for recovery instead of assigning old rows to a viewer.
  var DB_NAME = "senryoyakusha-shift-v2-verified";
  var DB_VERSION = 1;
  var STORE_NAME = "lineOperations";
  var MAX_BATCH = 30;
  var RETRY_DELAY_MS = 2500;
  var ADAPTER_VERSION = "2026-12-30.1";

  var state = {
    config: null,
    configOwner: null,
    configToken: null,
    directRunning: false,
    directTimer: null,
    configLoading: null,
    pendingStampClick: null
  };

  function safeGlobal(name) {
    try {
      return Function("return typeof " + name + " !== 'undefined' ? " + name + " : undefined")();
    } catch (_) {
      return undefined;
    }
  }

  function recordDebug(eventName, detail) {
    try {
      localStorage.setItem("shift_v2_direct_debug", JSON.stringify({
        version: ADAPTER_VERSION,
        event: eventName,
        detail: detail || null,
        at: new Date().toISOString()
      }));
    } catch (_) {}
  }

  function newOperationId() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID();
    }
    if (!window.crypto || typeof window.crypto.getRandomValues !== "function") {
      throw new Error("Secure random UUID is unavailable.");
    }
    var bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    var hex = Array.prototype.map.call(bytes, function (value) {
      return value.toString(16).padStart(2, "0");
    }).join("");
    return [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20)
    ].join("-");
  }

  function getAccessToken() {
    try {
      return window.liff && liff.isLoggedIn() ? liff.getAccessToken() : null;
    } catch (_) {
      return null;
    }
  }

  function isDirectDate(date) {
    var config = currentConfig();
    if (!config || config.enabled !== true) return false;
    if (config.allowedFrom && date < config.allowedFrom) return false;
    if (config.allowedTo && date > config.allowedTo) return false;
    return true;
  }

  function knownVersionForDate(date) {
    return window.ShiftLiveSession?.version(date) ?? null;
  }

  function openDb() {
    return new Promise(function (resolve, reject) {
      var request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = function () {
        var db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          var store = db.createObjectStore(STORE_NAME, { keyPath: "operationId" });
          store.createIndex("shiftKey", "shiftKey", { unique: false });
          store.createIndex("clientCreatedAt", "clientCreatedAt", { unique: false });
        }
      };
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error || new Error("IndexedDB open failed")); };
    });
  }

  async function withStore(mode, callback) {
    var db = await openDb();
    try {
      return await new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE_NAME, mode);
        var store = tx.objectStore(STORE_NAME);
        var result;
        try { result = callback(store, tx); } catch (error) { reject(error); return; }
        tx.oncomplete = function () { resolve(result); };
        tx.onerror = function () { reject(tx.error || new Error("IndexedDB transaction failed")); };
        tx.onabort = function () { reject(tx.error || new Error("IndexedDB transaction aborted")); };
      });
    } finally {
      db.close();
    }
  }

  async function putLatest(operation) {
    var db = await openDb();
    try {
      await new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE_NAME, "readwrite");
        var store = tx.objectStore(STORE_NAME);
        var index = store.index("shiftKey");
        var cursorRequest = index.openCursor(IDBKeyRange.only(operation.shiftKey));
        cursorRequest.onsuccess = function () {
          var cursor = cursorRequest.result;
          if (cursor) {
            if (cursor.value.ownerKey === operation.ownerKey) cursor.delete();
            cursor.continue();
          } else {
            store.put(operation);
          }
        };
        cursorRequest.onerror = function () { reject(cursorRequest.error); };
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error); };
      });
    } finally {
      db.close();
    }
  }

  async function takeBatch(limit, ownerKey) {
    var db = await openDb();
    try {
      return await new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE_NAME, "readonly");
        var store = tx.objectStore(STORE_NAME);
        var request = store.getAll();
        request.onsuccess = function () {
          var rows = (request.result || []).filter(function (operation) {
            return operation.ownerKey === ownerKey && isDirectDate(operation.date);
          });
          rows.sort(function (a, b) {
            return String(a.clientCreatedAt).localeCompare(String(b.clientCreatedAt));
          });
          resolve(rows.slice(0, limit));
        };
        request.onerror = function () { reject(request.error); };
      });
    } finally {
      db.close();
    }
  }

  async function removeOperations(operationIds) {
    if (!operationIds.length) return;
    await withStore("readwrite", function (store) {
      operationIds.forEach(function (id) { store.delete(id); });
    });
  }

  async function markRetry(operationIds) {
    if (!operationIds.length) return;
    var db = await openDb();
    try {
      await new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE_NAME, "readwrite");
        var store = tx.objectStore(STORE_NAME);
        operationIds.forEach(function (id) {
          var request = store.get(id);
          request.onsuccess = function () {
            if (!request.result) return;
            var next = request.result;
            next.retryCount = Number(next.retryCount || 0) + 1;
            store.put(next);
          };
        });
        tx.oncomplete = resolve;
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error); };
      });
    } finally {
      db.close();
    }
  }

  function directOperationFromStamp(date, label, store, exactWorkHours) {
    var now = new Date().toISOString();
    var base = {
      operationId: newOperationId(),
      shiftKey: date + ":1",
      date: date,
      baseVersion: knownVersionForDate(date),
      clientCreatedAt: now,
      retryCount: 0
    };

    if (!label) {
      return Object.assign(base, { operationKind: "cancel" });
    }

    var assistantStamp = window.ShiftAssistant?.byLabel(label);
    if (assistantStamp) {
      return Object.assign(base, {
        operationKind: "upsert",
        storeKey: "common",
        shiftType: assistantStamp.type,
        startTime: null,
        endTime: null,
        workHours: assistantStamp.hours
      });
    }

    var commonTypes = {
      "休み": "off",
      "希望休": "requested_off",
      "調整休み": "adjustment_off",
      "作業日": "workday"
    };
    if (commonTypes[label]) {
      return Object.assign(base, {
        operationKind: "upsert",
        storeKey: "common",
        shiftType: commonTypes[label],
        startTime: null,
        endTime: null,
        workHours: Number.isFinite(Number(exactWorkHours)) ? Number(exactWorkHours) : 0
      });
    }

    var span = window.ShiftTime.parseStamp(label, store);
    if (!span || span.hours < 0) return null;
    var workHours = span.hours;
    if (Number.isFinite(Number(exactWorkHours)) && Number(exactWorkHours) >= 0) {
      workHours = Number(exactWorkHours);
    } else {
      try {
        var calc = safeGlobal("calcShiftData");
        if (typeof calc === "function") {
          var calculated = Number(calc(label, store));
          if (Number.isFinite(calculated) && calculated >= 0) workHours = calculated;
        }
      } catch (_) {}
    }

    return Object.assign(base, {
      operationKind: "upsert",
      storeKey: store,
      shiftType: "work",
      startTime: span.start.text,
      endTime: span.end.text,
      workHours: workHours
    });
  }

  function currentOwner() {
    return window.ShiftLiveSession?.current()?.key ?? null;
  }

  function currentConfig() {
    var owner = currentOwner();
    return owner && owner === state.configOwner && getAccessToken() === state.configToken ? state.config : null;
  }

  function activeDateFromDom() {
    var active = document.querySelector(".day.active-focus[data-date]");
    if (active && active.getAttribute("data-date")) return active.getAttribute("data-date");
    var fallback = safeGlobal("activeDateString");
    return typeof fallback === "string" && fallback ? fallback : null;
  }

  function readCachedRow(date) {
    return window.ShiftLiveSession?.row(date) ?? null;
  }

  async function captureCommittedStamp(intent) {
    if (!intent?.ownerKey || intent.ownerKey !== currentOwner() || !intent.date) return;
    var after = readCachedRow(intent.date);
    var afterSerialized = JSON.stringify(after || null);
    if (afterSerialized === intent.beforeSerialized) {
      recordDebug("stamp_no_change", { date: intent.date });
      return;
    }

    if (!currentConfig()) await loadConfig();
    if (intent.ownerKey !== currentOwner()) return;
    if (!isDirectDate(intent.date)) {
      recordDebug("stamp_outside_rollout", { date: intent.date });
      return;
    }

    var operation;
    try {
      operation = after
        ? directOperationFromStamp(
            intent.date,
            after.shift_label || "",
            after.store || "",
            Number(after.work_hours)
          )
        : directOperationFromStamp(intent.date, "", "", null);
    } catch (error) {
      recordDebug("stamp_operation_error", {
        date: intent.date,
        message: error && error.message ? error.message : String(error)
      });
      console.warn("Shift v2 could not construct direct operation", error);
      return;
    }

    if (!operation) {
      recordDebug("stamp_unrecognized", { date: intent.date });
      return;
    }

    try {
      var recovery = window.ShiftV2DirectRecovery;
      if (recovery && typeof recovery.coalesceOperation === "function") {
        operation = recovery.coalesceOperation(operation);
      }
      await putLatest({ ...operation, ownerKey: intent.ownerKey });
      recordDebug("stamp_queued", {
        date: intent.date,
        operationId: operation.operationId,
        operationKind: operation.operationKind,
        shiftType: operation.shiftType || null,
        storeKey: operation.storeKey || null
      });
      scheduleDrain(50);
    } catch (error) {
      recordDebug("stamp_queue_error", {
        date: intent.date,
        message: error && error.message ? error.message : String(error)
      });
      console.warn("Shift v2 could not persist direct operation", error);
    }
  }

  function installStampCapture() {
    document.addEventListener("click", function (event) {
      var target = event.target;
      if (!target || typeof target.closest !== "function") return;
      var button = target.closest("button.stamp");
      if (!button) return;
      var palette = document.getElementById("paletteOverlay");
      if (!palette || !palette.contains(button)) return;

      var date = activeDateFromDom();
      var ownerKey = currentOwner();
      if (!date || !ownerKey) return;
      var before = readCachedRow(date);
      state.pendingStampClick = {
        button: button,
        ownerKey: ownerKey,
        date: date,
        beforeSerialized: JSON.stringify(before || null),
        startedAt: Date.now()
      };
    }, true);

    document.addEventListener("click", function (event) {
      var intent = state.pendingStampClick;
      if (!intent) return;
      var target = event.target;
      if (!target || typeof target.closest !== "function") return;
      var button = target.closest("button.stamp");
      if (!button || button !== intent.button) return;

      state.pendingStampClick = null;
      Promise.resolve().then(function () {
        return captureCommittedStamp(intent);
      }).catch(function (error) {
        console.warn("Shift v2 stamp capture failed", error);
      });
    }, false);
  }

  async function loadConfig() {
    var viewer = window.ShiftLiveSession?.current();
    var ownerKey = viewer?.key;
    var accessToken = getAccessToken();
    if (!ownerKey || !accessToken) return null;
    if (state.configLoading?.ownerKey === ownerKey && state.configLoading.accessToken === accessToken) return currentConfig();
    var request = { ownerKey: ownerKey, accessToken: accessToken };
    state.configLoading = request;
    try {
      var response = await fetch(CONFIG_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accessToken: accessToken, expectedStaffId: viewer.staffId })
      });
      var payload = await response.json().catch(() => ({}));
      if (ownerKey !== currentOwner() || accessToken !== getAccessToken()) return null;
      if (payload?.error === "line_staff_binding_changed" || response.status === 401) {
        window.ShiftLiveSession?.rejectViewer(viewer);
        return null;
      }
      if (!response.ok || payload?.boundStaffId !== viewer.staffId) {
        state.config = null;
        throw new Error("Shift direct config could not confirm Staff: " + response.status);
      }
      state.config = payload && payload.config
        ? payload.config
        : { enabled: false, writeMode: "direct_only" };
      state.configOwner = ownerKey;
      state.configToken = accessToken;
      recordDebug("config_loaded", {
        enabled: state.config.enabled === true,
        allowedFrom: state.config.allowedFrom || null,
        allowedTo: state.config.allowedTo || null,
        writeMode: state.config.writeMode || "direct_only"
      });
      scheduleDrain(0);
      window.ShiftV2DirectRecovery?.recoverNow();
      return currentConfig();
    } catch (error) {
      console.warn("Shift v2 direct config unavailable; queued writes stay local until retry", error);
      recordDebug("config_error", {
        message: error && error.message ? error.message : String(error)
      });
      return state.config;
    } finally {
      if (state.configLoading === request) state.configLoading = null;
    }
  }

  function scheduleDrain(delay) {
    clearTimeout(state.directTimer);
    state.directTimer = setTimeout(function () {
      drainDirectQueue();
    }, delay == null ? 800 : delay);
  }

  async function drainDirectQueue() {
    if (state.directRunning || !navigator.onLine) return;
    var viewer = window.ShiftLiveSession?.current();
    var ownerKey = viewer?.key;
    if (!ownerKey) return;
    if (!currentConfig()) {
      await loadConfig();
    }
    if (ownerKey !== currentOwner() || currentConfig()?.enabled !== true || state.directRunning) return;

    var accessToken = getAccessToken();
    if (!accessToken) return;
    state.directRunning = true;
    try {
      while (navigator.onLine) {
        var batch = await takeBatch(MAX_BATCH, ownerKey);
        if (!batch.length) break;
        if (ownerKey !== currentOwner() || accessToken !== getAccessToken()) break;

        var response;
        try {
          response = await fetch(OPERATIONS_URL, {
            method: "POST",
            redirect: "error",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              accessToken: accessToken,
              expectedStaffId: viewer.staffId,
              operations: batch.map(function (op) {
                var copy = Object.assign({}, op);
                delete copy.shiftKey;
                delete copy.retryCount;
                delete copy.ownerKey;
                return copy;
              })
            })
          });
        } catch (error) {
          await markRetry(batch.map(function (op) { return op.operationId; }));
          recordDebug("direct_network_retry", {
            count: batch.length,
            message: error && error.message ? error.message : String(error)
          });
          console.warn("Shift v2 direct network retry", error);
          setTimeout(function () { scheduleDrain(0); }, RETRY_DELAY_MS);
          break;
        }

        var payload = await response.json().catch(function () { return {}; });
        if (!response.ok) {
          await markRetry(batch.map(function (op) { return op.operationId; }));
          recordDebug("direct_rejected", {
            count: batch.length,
            status: response.status,
            error: payload && payload.error ? payload.error : null
          });
          console.warn("Shift v2 direct save rejected", response.status, payload);
          if (payload?.error === "line_staff_binding_changed" || response.status === 401) {
            window.ShiftLiveSession?.rejectViewer(viewer);
            break;
          }
          if (response.status >= 500 || response.status === 429) {
            setTimeout(function () { scheduleDrain(0); }, RETRY_DELAY_MS);
          }
          break;
        }

        var result = payload && payload.result ? payload.result : {};
        if (result.staffId !== viewer.staffId) {
          window.ShiftLiveSession?.rejectViewer(viewer);
          break;
        }
        var sentIds = new Set(batch.map(op => op.operationId));
        var acknowledged = Array.isArray(result.acknowledgedOperationIds)
          ? result.acknowledgedOperationIds.filter(id => sentIds.has(id))
          : [];
        if (!acknowledged.length) {
          await markRetry(batch.map(function (op) { return op.operationId; }));
          recordDebug("direct_no_ack", { count: batch.length });
          break;
        }

        await removeOperations(acknowledged);

        for (var row of result.results || []) {
          if (row?.shift?.date) window.ShiftLiveSession?.rememberVersion(ownerKey, row.shift.date, row.shift.version);
        }

        recordDebug("direct_ack", {
          sent: batch.length,
          acknowledged: acknowledged.length
        });
      }
    } finally {
      state.directRunning = false;
      if (currentOwner() && currentOwner() !== ownerKey) scheduleDrain(0);
    }
  }

  function waitForLiff() {
    var attempts = 0;
    var timer = setInterval(function () {
      attempts += 1;
      var token = getAccessToken();
      if (token) {
        clearInterval(timer);
        loadConfig();
        scheduleDrain(0);
      } else if (attempts > 80) {
        clearInterval(timer);
      }
    }, 250);
  }

  installStampCapture();
  waitForLiff();

  window.addEventListener("online", function () {
    loadConfig();
    scheduleDrain(0);
  });

  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) {
      loadConfig();
      scheduleDrain(0);
    }
  });

  window.ShiftV2DirectSync = {
    version: ADAPTER_VERSION,
    reloadConfig: loadConfig,
    currentConfig: currentConfig,
    drain: drainDirectQueue,
    isDirectDate: isDirectDate,
    debug: function () {
      try {
        return JSON.parse(localStorage.getItem("shift_v2_direct_debug") || "null");
      } catch (_) {
        return null;
      }
    }
  };
})();
