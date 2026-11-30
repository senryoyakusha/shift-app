(function () {
  "use strict";

  const stamps = [
    { type: "assistant_salon_work", label: "サロンワーク", hours: 9, color: "#365b9a" },
    { type: "assistant_studio_lesson", label: "スタジオレッスン", hours: 6, color: "#704292" },
    { type: "assistant_salon_lesson", label: "サロンレッスン", hours: 8, color: "#7d5724" }
  ];

  window.ShiftAssistant = {
    stamps,
    byType: type => stamps.find(stamp => stamp.type === type),
    byLabel: label => stamps.find(stamp => stamp.label === label),
    requiredHours: days => ({ 28: 160, 29: 165, 30: 171, 31: 177 })[days]
  };
})();
