// Home tab — compact dashboard (default panel). Copy creds, docs, Workday fills, batch, find+open.
(() => {
  const creds = { email: "", password: "", address: "" };

  async function copyText(v) {
    try { await navigator.clipboard.writeText(v); return true; }
    catch (e) {
      const ta = document.createElement("textarea");
      ta.value = v; document.body.append(ta); ta.select();
      const ok = document.execCommand("copy");
      ta.remove(); return ok;
    }
  }

  function setHome(msg, cls = "") {
    const s = $("homeStatus");
    if (!s) return;
    s.textContent = msg || "";
    s.className = "home-status " + cls;
  }

  function flashCopy(btn, value) {
    if (!btn || !value) return;
    copyText(value).then(async () => {
      const armed = await armPaste(value);
      const old = btn.textContent;
      btn.textContent = armed ? "✓ click field" : "✓ copied";
      btn.classList.add("copied");
      setTimeout(() => { btn.textContent = old; btn.classList.remove("copied"); }, 1800);
    });
  }

  function refreshCredButtons() {
    const map = [
      ["homeEmailBtn", creds.email, "Email"],
      ["homePasswordBtn", creds.password, "Job-site password"],
      ["homeAddressBtn", creds.address, "Street address"],
    ];
    for (const [id, val, missing] of map) {
      const btn = $(id);
      if (!btn) continue;
      const v = (val || "").trim();
      btn.disabled = !v;
      btn.title = v || `Not set — ${missing}`;
    }
  }

  function wireCredButtons() {
    const map = [
      ["homeEmailBtn", () => creds.email],
      ["homePasswordBtn", () => creds.password],
      ["homeAddressBtn", () => creds.address],
    ];
    for (const [id, getVal] of map) {
      const btn = $(id);
      if (!btn || btn.dataset.wired) continue;
      btn.dataset.wired = "1";
      btn.addEventListener("click", () => flashCopy(btn, (getVal() || "").trim()));
    }
  }

  let credLoadGen = 0;
  async function loadCreds() {
    const gen = ++credLoadGen;
    creds.password = "";
    try {
      const [pr, lr] = await Promise.all([
        fetch(`${API}/profile`),
        fetch(`${API}/profile/login`),
      ]);
      if (gen !== credLoadGen) return;
      if (pr.ok) {
        const p = await pr.json();
        const id = p.identity || {};
        const addr = id.address || {};
        creds.email = (id.email || "").trim();
        creds.address = (id.street_address || "").trim()
          || [addr.line1, addr.line2].filter(Boolean).join(", ").trim()
          || (addr.street || addr.full || "").trim();
      }
      if (lr.ok) {
        const login = await lr.json();
        creds.password = (login.password || "").trim();
        if (!creds.email) creds.email = (login.email || "").trim();
      }
    } catch (e) {
      if (gen !== credLoadGen) return;
    }
    if (gen !== credLoadGen) return;
    refreshCredButtons();
  }

  document.addEventListener("rr-tab-shown", (e) => {
    if (e.detail.tab !== "home") return;
    loadCreds();
    setHome("");
  });

  wireCredButtons();
  loadCreds();
})();
