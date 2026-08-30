// Workday autofill timing — slider on Home tab (1 = slow, 5 = default, 10 = fast).
(() => {
  const KEY = "rr_wd_autofill_speed";
  const DEFAULT = 5;
  let speed = DEFAULT;

  function clamp(n) {
    return Math.min(10, Math.max(1, Math.round(+n || DEFAULT)));
  }

  // speed 1 → 1.5× delays, 5 → 1.0× (legacy default), 10 → 0.375×
  function multiplier() {
    return (13 - speed) / 8;
  }

  function wdDelay(ms) {
    return Math.max(25, Math.round(ms * multiplier()));
  }

  function labelFor(s) {
    if (s <= 2) return "Slow";
    if (s <= 4) return "Relaxed";
    if (s <= 6) return "Normal";
    if (s <= 8) return "Quick";
    return "Fast";
  }

  window.wdAutofillSpeed = () => speed;
  window.wdAutofillSpeedMult = multiplier;
  window.wdDelay = wdDelay;
  window.wdAutofillSpeedLabel = () => labelFor(speed);
  window.wdLoadAutofillSpeed = async () => {
    try {
      const r = await chrome.storage.local.get(KEY);
      if (typeof r[KEY] === "number") speed = clamp(r[KEY]);
    } catch (e) {}
    return speed;
  };
  window.wdSetAutofillSpeed = (v) => {
    speed = clamp(v);
    chrome.storage.local.set({ [KEY]: speed });
    return speed;
  };

  wdLoadAutofillSpeed();

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[KEY]) speed = clamp(changes[KEY].newValue);
  });
})();
