(function () {
  "use strict";

  var FULL_READ_URL = "https://os.senryoyakusha.com/api/shifts/line/read-full";
  var READ_VERSION = "2026-12-30.2";

  function recordDebug(eventName, detail) {
    try {
      localStorage.setItem("shift_v2_canonical_read_debug", JSON.stringify({
        version: READ_VERSION,
        event: eventName,
        detail: detail || null,
        at: new Date().toISOString()
      }));
    } catch (_) {}
  }

  function getAccessToken() {
    try {
      return window.liff && liff.isLoggedIn() ? liff.getAccessToken() : null;
    } catch (_) {
      return null;
    }
  }

  function canonicalShiftLabel(shift) {
    var shiftType = String(shift && shift.shiftType || "");
    var assistantStamp = window.ShiftAssistant?.byType(shiftType);
    if (assistantStamp) return assistantStamp.label;
    if (shiftType === "off") return "休み";
    if (shiftType === "requested_off") return "希望休";
    if (shiftType === "adjustment_off") return "調整休み";
    if (shiftType === "workday") return "作業日";
    if (shiftType !== "work") return "";

    var storeName = String(shift.storeName || "");
    var code = window.ShiftTime.codeForTimes(shift.startTime, shift.endTime);
    return storeName && code ? storeName + code : "";
  }

  function canonicalShiftColor(shift) {
    if (!shift) return "var(--common-color)";
    var shiftType = String(shift.shiftType || "");
    var assistantStamp = window.ShiftAssistant?.byType(shiftType);
    if (assistantStamp) return assistantStamp.color;
    if (shiftType === "off") return "#ff5e99";
    if (shiftType === "requested_off") return "#e63946";
    if (shiftType === "adjustment_off") return "#9381ff";
    if (shiftType === "workday") return "#2a9d8f";
    if (shiftType !== "work") return "var(--common-color)";

    var storeName = String(shift.storeName || "");
    var longShift = Number(shift.workHours || 0) >= 5.5;
    if (storeName === "annee") return longShift ? "var(--annee-g1)" : "var(--annee-g2)";
    if (storeName === "yoki.") return longShift ? "var(--yoki-g1)" : "var(--yoki-g2)";
    if (storeName === "aulne") return longShift ? "var(--aulne-g1)" : "var(--aulne-g2)";
    return "var(--common-color)";
  }

  function canonicalToLegacyShape(shift) {
    var label = canonicalShiftLabel(shift);
    var lineUserId = String(shift && shift.lineUserId || "");
    if (!label || !lineUserId) return null;

    var store = shift.shiftType === "work" ? String(shift.storeName || "") : "common";
    var assistantStamp = window.ShiftAssistant?.byType(shift.shiftType);
    var workHours = assistantStamp?.hours ?? Number(shift.workHours || 0);
    return {
      user_id: lineUserId,
      user_name: String(shift.staffName || ""),
      date: String(shift.date || ""),
      shift_label: label,
      color: canonicalShiftColor(shift),
      store: store,
      work_hours: workHours,
      attendance_score: assistantStamp ? 1 : shift.shiftType === "work"
        ? (workHours >= 5.5 ? 1 : workHours > 0 ? 0.5 : 0)
        : 0
    };
  }

  function previewOperation(operation, viewer) {
    if (operation?.operationKind !== "upsert") return null;
    return canonicalToLegacyShape({
      lineUserId: viewer.id,
      staffName: viewer.name,
      date: operation.date,
      shiftType: operation.shiftType,
      storeName: operation.storeKey,
      startTime: operation.startTime,
      endTime: operation.endTime,
      workHours: operation.workHours,
    });
  }

  function userToLegacyShape(user) {
    var lineUserId = String(user && user.lineUserId || "");
    if (!lineUserId) return null;
    return {
      id: lineUserId,
      ...(user.staffId ? { staff_id: String(user.staffId) } : {}),
      name: String(user.name || ""),
      stores: Array.isArray(user.stores) ? user.stores.map(String) : [],
      storeMemberships: Array.isArray(user.storeMemberships) ? user.storeMemberships : [],
      ...(user.isAssistant === true ? { is_assistant: true } : {}),
      ...(Number.isInteger(user.sharedOrder) ? { shared_order: user.sharedOrder } : {}),
      is_boss: user.isBoss === true,
      is_core: user.isCore === true
    };
  }

  function buildBody(payload) {
    var from = payload?.scope?.allowedFrom;
    var to = payload?.scope?.allowedTo;
    var lineUserId = payload?.staff?.lineUserId;
    var staffId = payload?.staff?.staffId;
    var isDate = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
    if (payload?.ok !== true || payload.readMode !== "full_pure" || !isDate(from) || !isDate(to) || to < from ||
        typeof lineUserId !== "string" || !lineUserId || typeof staffId !== "string" || !staffId ||
        !Array.isArray(payload.users) || !Array.isArray(payload.shifts)) {
      throw new Error("Shift canonical read contract mismatch");
    }

    var users = (Array.isArray(payload.users) ? payload.users : [])
      .map(userToLegacyShape)
      .filter(Boolean);
    var matchingUsers = users.filter(user => user.id === lineUserId);
    if (matchingUsers.length !== 1 || matchingUsers[0].staff_id !== staffId) {
      throw new Error("Shift canonical read returned mismatched staff");
    }
    var currentUser = matchingUsers[0];
    var canonicalShifts = payload.shifts.filter(shift => isDate(shift?.date) && shift.date >= from && shift.date <= to);
    var shifts = canonicalShifts
      .map(canonicalToLegacyShape)
      .filter(Boolean);

    // Keep seat attribution in the shared roster cache. The shift cache is also
    // used to compare stamps when deciding whether an operation must be queued.
    var usersByLineId = new Map(users.map(user => [user.id, user]));
    var salonWorkStoresByStaff = new Map();
    for (var user of users) {
      var staffKey = user.staff_id || user.id;
      if (!salonWorkStoresByStaff.has(staffKey)) {
        salonWorkStoresByStaff.set(staffKey, Object.create(null));
      }
      user.salon_work_stores = salonWorkStoresByStaff.get(staffKey);
    }
    for (var shift of canonicalShifts) {
      if (shift?.shiftType !== "assistant_salon_work" || !shift.date || Number(shift.segmentNo ?? 1) !== 1) continue;
      var stores = usersByLineId.get(shift.lineUserId)?.salon_work_stores;
      if (!stores) continue;
      var storeId = String(shift.storeId || "").trim() || null;
      var priorStore = stores[shift.date];
      stores[shift.date] = priorStore === undefined || priorStore === storeId ? storeId : null;
    }
    if (typeof payload.staff.isRegularEmployee === "boolean") {
      currentUser.is_regular_employee = payload.staff.isRegularEmployee;
    }
    var versions = new Map();
    for (var shift of canonicalShifts) {
      if (shift.lineUserId === lineUserId && Number(shift.segmentNo ?? 1) === 1 && Number.isInteger(Number(shift.version))) {
        versions.set(shift.date, Number(shift.version));
      }
    }
    return { shifts: shifts, users: users, currentUser: currentUser, scope: { from: from, to: to }, versions: versions };
  }

  async function readFull({ accessToken = getAccessToken(), expectedStaffId, signal } = {}) {
    if (!accessToken) throw new Error("LINE access token is unavailable");

    var response = await fetch(FULL_READ_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accessToken: accessToken, expectedStaffId: expectedStaffId }),
      signal: signal,
      cache: "no-store"
    });

    if (!response.ok) {
      recordDebug("canonical_read_rejected", { status: response.status });
      var error = new Error("Shift canonical read HTTP " + response.status);
      error.status = response.status;
      throw error;
    }

    var payload = await response.json();
    var body = buildBody(payload);
    if (expectedStaffId && body.currentUser.staff_id !== expectedStaffId) {
      var error = new Error("Shift canonical Staff binding changed");
      error.status = 409;
      throw error;
    }
    recordDebug("canonical_read_ok", {
      userCount: body.users.length,
      shiftCount: body.shifts.length
    });
    return body;
  }

  window.ShiftV2CanonicalRead = {
    version: READ_VERSION,
    readFull: readFull,
    previewOperation: previewOperation
  };
})();
