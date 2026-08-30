// Tab shell: toggles pages, remembers last one, fires rr-tab-shown for lazy tabs.
const TAB_STORE = "rr_active_tab";

function showTab(name) {
  document.querySelectorAll("#tabbar button").forEach((b) =>
    b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll(".tab-page").forEach((p) =>
    p.classList.toggle("hidden", p.id !== "tab-" + name));
  chrome.storage.local.set({ [TAB_STORE]: name });
  document.dispatchEvent(new CustomEvent("rr-tab-shown", { detail: { tab: name } }));
}

document.querySelectorAll("#tabbar button").forEach((b) =>
  b.addEventListener("click", () => showTab(b.dataset.tab)));

// Default to Home — deferred so later scripts can register rr-tab-shown listeners first.
setTimeout(() => showTab("home"), 0);
