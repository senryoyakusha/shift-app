(function () {
  "use strict";

  var OPERATIONS_URL = "https://os.senryoyakusha.com/api/shifts/line/operations";
  var JOURNAL_KEY = "shift_v2_direct_journal_v1";
  var RECOVERY_VERSION = "2026-12-30.1";
  var RECOVERY_DELAY_MS = 5000;
  var RETRY_DELAY_MS = 2500;
  var MAX_BATCH = 30;

  var state = {
    pendingStampClick: null,
    recoveryRunning: false,
    recoveryTimer: null,
    identityTimer: null
  };

  function safeGlobal(name) {
    try {
      return Function("return typeof " + name + " !== 'undefined' ? " + name + " : undefined")();
    } catch (_) {
      return undefined;
    }
  }

  function getAccessToken() {
    try {
      return window.liff && liff.isLoggedIn() ? liff.getAccessToken() : null;
    } catch (_) {
      return null;
    }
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
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
  }

  function knownVersionForDate(date) {
    return window.ShiftLiveSession?.version(date) ?? null;
  }

  function readCachedRow(date) {
    return window.ShiftLiveSession?.row(date) ?? null;
  }

  function activeDateFromDom() {
    var active = document.querySelector(".day.active-focus[data-date]");
    if (active && active.getAttribute("data-date")) return active.getAttribute("data-date");
    var fallback = safeGlobal("activeDateString");
    return typeof fallback === "string" && fallback ? fallback : null;
  }

  function directOperationFromRow(date, row) {
    var base = {
      operationId: newOperationId(),
      shiftKey: date + ":1",
      date: date,
      baseVersion: knownVersionForDate(date),
      clientCreatedAt: new Date().toISOString(),
      retryCount: 0
    };

    if (!row || !row.shift_label) return Object.assign(base, { operationKind: "cancel" });

    var label = String(row.shift_label);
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
        workHours: 0
      });
    }

    var span = window.ShiftTime.parseStamp(label, row.store);
    if (!span || span.hours < 0) return null;

    var workHours = Number(row.work_hours);
    if (!Number.isFinite(workHours) || workHours < 0) workHours = span.hours;

    return Object.assign(base, {
      operationKind: "upsert",
      storeKey: String(row.store || ""),
      shiftType: "work",
      startTime: span.start.text,
      endTime: span.end.text,
      workHours: workHours
    });
  }

  function sameDesiredState(left, right) {
    if (!left || !right) return false;
    if (String(left.date || "") !== String(right.date || "")) return false;
    if (String(left.operationKind || "") !== String(right.operationKind || "")) return false;
    if (left.operationKind === "cancel") return true;
    return String(left.storeKey || "") === String(right.storeKey || "")
      && String(left.shiftType || "") === String(right.shiftType || "")
      && String(left.startTime || "") === String(right.startTime || "")
      && String(left.endTime || "") === String(right.endTime || "")
      && Number(left.workHours || 0) === Number(right.workHours || 0);
  }

  function readJournalRoot() {
    try {
      var parsed = JSON.parse(localStorage.getItem(JOURNAL_KEY) || "null");
      if (parsed && parsed.version === 1 && parsed.users && typeof parsed.users === "object") {
        if (!parsed.owners || typeof parsed.owners !== "object") parsed.owners = {};
        return parsed;
      }
    } catch (_) {}
    return { version: 1, users: {}, owners: {} };
  }

  function saveJournalRoot(root) {
    localStorage.setItem(JOURNAL_KEY, JSON.stringify(root));
  }

  function persistJournal(viewer, operation) {
    var root = readJournalRoot();
    var entries = root.owners[viewer.key] ??= {};
    entries[operation.shiftKey] = operation;
    const legacy = root.users[viewer.lineUserId];
    const superseded = legacy?.[operation.shiftKey];
    if (superseded && (!superseded.ownerKey || superseded.ownerKey === viewer.key)) {
      delete legacy[operation.shiftKey];
      if (!Object.keys(legacy).length) delete root.users[viewer.lineUserId];
    }
    saveJournalRoot(root);
  }

  function journalCount() {
    return pendingOperations().length;
  }

  function pendingOperations() {
    var viewer = window.ShiftLiveSession?.current();
    if (!viewer) return [];
    var root = readJournalRoot();
    var scoped = root.owners[viewer.key] ?? {};
    var legacy = Object.values(root.users[viewer.lineUserId] ?? {}).filter(operation =>
      operation && (!operation.ownerKey || operation.ownerKey === viewer.key) && !scoped[operation.shiftKey],
    );
    return [...legacy, ...Object.values(scoped)];
  }

  function cachedWriteConfig() {
    return window.ShiftV2DirectSync?.currentConfig() ?? null;
  }

  function writeEnabled(config) {
    return Boolean(config && (typeof config.writeEnabled === "boolean" ? config.writeEnabled : config.enabled));
  }

  function writeFrom(config) {
    return config && typeof config.writeAllowedFrom === "string"
      ? config.writeAllowedFrom
      : (config && typeof config.allowedFrom === "string" ? config.allowedFrom : null);
  }

  function writeTo(config) {
    return config && typeof config.writeAllowedTo === "string"
      ? config.writeAllowedTo
      : (config && typeof config.allowedTo === "string" ? config.allowedTo : null);
  }

  function isWriteDate(config, date) {
    if (!writeEnabled(config)) return false;
    var from = writeFrom(config);
    var to = writeTo(config);
    if (from && date < from) return false;
    if (to && date > to) return false;
    return true;
  }

  function requestUrl(input) {
    if (typeof input === "string") return input;
    if (input && typeof input.url === "string") return input.url;
    return "";
  }

  function clearAcknowledgedJournal(viewer, requestOperations, acknowledgedIds) {
    if (!viewer || !Array.isArray(acknowledgedIds) || !acknowledgedIds.length) return;
    var root = readJournalRoot();
    var scoped = root.owners[viewer.key];
    var legacy = root.users[viewer.lineUserId];
    acknowledgedIds.forEach(function (operationId) {
      var requestOperation = (requestOperations || []).find(function (operation) {
        return operation && operation.operationId === operationId;
      });
      if (!requestOperation || !requestOperation.date) return;
      var key = requestOperation.date + ":1";
      for (const entries of [scoped, legacy]) {
        const journalOperation = entries?.[key];
        if (!journalOperation || (journalOperation.ownerKey && journalOperation.ownerKey !== viewer.key)) continue;
        const requestIsNewer = Date.parse(requestOperation.clientCreatedAt) > Date.parse(journalOperation.clientCreatedAt);
        if (journalOperation.operationId === operationId || (requestIsNewer && sameDesiredState(journalOperation, requestOperation))) {
          delete entries[key];
        }
      }
    });

    if (scoped && !Object.keys(scoped).length) delete root.owners[viewer.key];
    if (legacy && !Object.keys(legacy).length) delete root.users[viewer.lineUserId];
    saveJournalRoot(root);
  }

  function installOperationAckBridge() {
    if (!window.fetch || window.fetch.__shiftV2RecoveryWrapped) return;
    var previousFetch = window.fetch.bind(window);
    var wrappedFetch = function (input, init) {
      var url = requestUrl(input);
      var method = String((init && init.method) || (input && input.method) || "GET").toUpperCase();
      var requestOperations = [];
      var viewer = window.ShiftLiveSession?.current();
      if (url === OPERATIONS_URL && method === "POST") {
        try {
          var requestBody = JSON.parse((init && init.body) || "{}");
          requestOperations = Array.isArray(requestBody.operations) ? requestBody.operations : [];
        } catch (_) {}
      }

      return previousFetch(input, init).then(function (response) {
        if (url === OPERATIONS_URL && method === "POST" && response && typeof response.clone === "function") {
          response.clone().json().then(function (payload) {
            var result = payload && payload.result ? payload.result : {};
            clearAcknowledgedJournal(
              viewer,
              requestOperations,
              Array.isArray(result.acknowledgedOperationIds) ? result.acknowledgedOperationIds : []
            );
          }).catch(function () {});
        }
        return response;
      });
    };
    wrappedFetch.__shiftV2RecoveryWrapped = true;
    window.fetch = wrappedFetch;
  }

  async function sendJournalBatch(viewer, accessToken, operations) {
    var response = await fetch(OPERATIONS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accessToken: accessToken, operations: operations.map(({ ownerKey: _ownerKey, ...operation }) => operation) })
    });
    if (!response.ok) throw new Error("Shift recovery HTTP " + response.status);
    var payload = await response.json();
    var result = payload && payload.result ? payload.result : {};
    clearAcknowledgedJournal(
      viewer,
      operations,
      Array.isArray(result.acknowledgedOperationIds) ? result.acknowledgedOperationIds : []
    );
  }

  async function recoverJournal() {
    if (state.recoveryRunning || !navigator.onLine) return;
    var viewer = window.ShiftLiveSession?.current();
    var accessToken = getAccessToken();
    if (!viewer || !accessToken) return;

    var config = cachedWriteConfig();
    if (!config) {
      scheduleRecovery(RETRY_DELAY_MS);
      return;
    }

    state.recoveryRunning = true;
    try {
      var eligible = pendingOperations().filter(operation => operation.date && isWriteDate(config, operation.date));

      eligible.sort(function (a, b) {
        return String(a.clientCreatedAt).localeCompare(String(b.clientCreatedAt));
      });
      for (var offset = 0; offset < eligible.length; offset += MAX_BATCH) {
        if (window.ShiftLiveSession?.current()?.key !== viewer.key || getAccessToken() !== accessToken) break;
        await sendJournalBatch(viewer, accessToken, eligible.slice(offset, offset + MAX_BATCH));
      }
    } catch (error) {
      console.warn("Shift v2 recovery journal send failed", error);
      scheduleRecovery(RETRY_DELAY_MS);
    } finally {
      state.recoveryRunning = false;
      if (window.ShiftLiveSession?.current()?.key !== viewer.key) scheduleRecovery(RECOVERY_DELAY_MS);
    }
  }

  function scheduleRecovery(delay) {
    clearTimeout(state.recoveryTimer);
    state.recoveryTimer = setTimeout(function () {
      recoverJournal();
    }, delay == null ? RECOVERY_DELAY_MS : delay);
  }

  function coalesceOperation(operation) {
    if (!operation || !operation.shiftKey) return operation;
    var journalOperation = pendingOperations().find(entry => entry.shiftKey === operation.shiftKey);
    if (!journalOperation || !sameDesiredState(journalOperation, operation)) return operation;

    return Object.assign({}, operation, {
      operationId: journalOperation.operationId,
      baseVersion: journalOperation.baseVersion,
      clientCreatedAt: journalOperation.clientCreatedAt,
      retryCount: Number(journalOperation.retryCount || 0)
    });
  }

  function installStampJournalCapture() {
    document.addEventListener("click", function (event) {
      var target = event.target;
      if (!target || typeof target.closest !== "function") return;
      var button = target.closest("button.stamp");
      if (!button) return;
      var palette = document.getElementById("paletteOverlay");
      if (!palette || !palette.contains(button)) return;
      var date = activeDateFromDom();
      var viewer = window.ShiftLiveSession?.current();
      if (!date || !viewer) return;
      state.pendingStampClick = {
        button: button,
        ownerKey: viewer.key,
        date: date,
        beforeSerialized: JSON.stringify(readCachedRow(date) || null)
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

      try {
        var after = readCachedRow(intent.date);
        if (JSON.stringify(after || null) === intent.beforeSerialized) return;
        var viewer = window.ShiftLiveSession?.current();
        if (!viewer || viewer.key !== intent.ownerKey) return;
        var operation = directOperationFromRow(intent.date, after);
        if (!operation) return;

        // Intentionally synchronous inside the click task: the journal commit
        // completes before control returns to the LIFF/WebView host.
        persistJournal(viewer, { ...operation, ownerKey: viewer.key });
        scheduleRecovery(RECOVERY_DELAY_MS);
      } catch (error) {
        console.warn("Shift v2 recovery journal capture failed", error);
      }
    }, false);
  }

  function waitForIdentityAndRecover() {
    var attempts = 0;
    clearInterval(state.identityTimer);
    state.identityTimer = setInterval(function () {
      attempts += 1;
      if (window.ShiftLiveSession?.current() && getAccessToken()) {
        clearInterval(state.identityTimer);
        state.identityTimer = null;
        scheduleRecovery(RECOVERY_DELAY_MS);
      } else if (attempts > 80) {
        clearInterval(state.identityTimer);
        state.identityTimer = null;
      }
    }, 250);
  }

  installOperationAckBridge();
  installStampJournalCapture();
  waitForIdentityAndRecover();

  window.addEventListener("online", function () {
    scheduleRecovery(RECOVERY_DELAY_MS);
  });

  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) scheduleRecovery(RECOVERY_DELAY_MS);
  });

  window.ShiftV2DirectRecovery = {
    version: RECOVERY_VERSION,
    recoverNow: recoverJournal,
    journalCount: journalCount,
    pendingOperations: pendingOperations,
    coalesceOperation: coalesceOperation
  };
})();
