(function () {
  "use strict";

  function parseClock(value) {
    const match = /^(\d{2}):(\d{2})(?::00)?$/.exec(value);
    if (!match) return null;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour > 24 || minute >= 60 || (hour === 24 && minute !== 0)) return null;
    return { text: match[1] + ":" + match[2], minutes: hour * 60 + minute };
  }

  function parseStamp(label, store) {
    const text = String(label || "");
    const prefix = String(store || "");
    if (!text.startsWith(prefix)) return null;
    const code = text.slice(prefix.length);
    if (!/^(?:\d{8}|\d{4})$/.test(code)) return null;
    const clocks = code.length === 4
      ? [code.slice(0, 2) + ":00", code.slice(2) + ":00"]
      : [code.slice(0, 2) + ":" + code.slice(2, 4), code.slice(4, 6) + ":" + code.slice(6)];
    const start = parseClock(clocks[0]);
    const end = parseClock(clocks[1]);
    if (!start || !end) return null;
    return { code, start, end, hours: (end.minutes - start.minutes) / 60 };
  }

  function parseCustom(value) {
    const code = value.length === 3 ? "0" + value : value;
    if (!/^(?:\d{4}|\d{8})$/.test(code)) return null;
    const shift = parseStamp(code, "");
    return shift && shift.hours > 0 && shift.end.minutes < 1440
      && shift.start.minutes % 30 === 0 && shift.end.minutes % 30 === 0 ? shift : null;
  }

  window.ShiftTime = {
    parseStamp,
    parseCustom,
    codeForTimes(startTime, endTime) {
      const start = parseClock(startTime);
      const end = parseClock(endTime);
      if (!start || !end) return "";
      if (start.minutes % 60 === 0 && end.minutes % 60 === 0) {
        return start.text.slice(0, 2) + end.text.slice(0, 2);
      }
      return start.text.replace(":", "") + end.text.replace(":", "");
    },
    displayCode(code) {
      return code.length === 8 ? code.slice(0, 4) + "<br>" + code.slice(4) : code;
    },
    promptCustom() {
      const input = prompt("開始と終了を入力してください（30分刻み）\n10:00〜21:00なら「1021」\n10:30〜21:30なら「10302130」");
      if (!input) return null;
      const shift = parseCustom(input.trim());
      if (!shift) alert("開始・終了を30分刻みで正しく入力してください（例：10302130）。");
      return shift;
    }
  };
})();
