(function () {
  "use strict";

  var FULL_READ_URL = "https://os.senryoyakusha.com/api/shifts/line/read-full";
  var READ_VERSION = "2026-12-18.1";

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

  function rememberVersions(shifts, lineUserId) {
    if (!lineUserId) return;
    try {
      var versions = JSON.parse(localStorage.getItem("shift_v2_versions") || "{}");
      (Array.isArray(shifts) ? shifts : []).forEach(function (shift) {
        if (
          shift
          && String(shift.lineUserId || "") === String(lineUserId)
          && shift.date
          && Number.isInteger(Number(shift.version))
        ) {
          versions[shift.date] = Number(shift.version);
        }
      });
      localStorage.setItem("shift_v2_versions", JSON.stringify(versions));
    } catch (_) {}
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
    if (!payload || payload.readMode !== "full_pure") {
      throw new Error("Shift canonical read contract mismatch");
    }

    var users = (Array.isArray(payload.users) ? payload.users : [])
      .map(userToLegacyShape)
      .filter(Boolean);
    var canonicalShifts = Array.isArray(payload.shifts) ? payload.shifts : [];
    var shifts = canonicalShifts
      .map(canonicalToLegacyShape)
      .filter(Boolean);

    if (!users.length) throw new Error("Shift canonical read returned no users");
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
    var currentLineUserId = payload.staff && payload.staff.lineUserId
      ? String(payload.staff.lineUserId)
      : "";
    var currentUser = users.find(user => user.id === currentLineUserId);
    if (currentUser && typeof payload.staff.isRegularEmployee === "boolean") {
      currentUser.is_regular_employee = payload.staff.isRegularEmployee;
    }
    rememberVersions(canonicalShifts, currentLineUserId);

    return { shifts: shifts, users: users };
  }

  async function readFull() {
    var accessToken = getAccessToken();
    if (!accessToken) throw new Error("LINE access token is unavailable");

    var response = await fetch(FULL_READ_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accessToken: accessToken })
    });

    if (!response.ok) {
      recordDebug("canonical_read_rejected", { status: response.status });
      throw new Error("Shift canonical read HTTP " + response.status);
    }

    var payload = await response.json();
    var body = buildBody(payload);
    recordDebug("canonical_read_ok", {
      userCount: body.users.length,
      shiftCount: body.shifts.length
    });
    return body;
  }

  window.ShiftV2CanonicalRead = {
    version: READ_VERSION,
    readFull: readFull
  };
})();
