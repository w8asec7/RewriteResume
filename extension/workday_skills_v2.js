// Workday skills — three fill methods, auto-picked per tenant host:
//   tab   = job_app_filler React Tab trick (fast, no debugger banner)
//   react = type + strict list-match click (no banner)
//   cdp   = trusted keystrokes + strict list-match click (debugger banner)
// Remembers which method worked for each Workday hostname and reuses it next time.
(() => {
  const WD_HOSTS = /(^|\.)(myworkdayjobs|myworkdaysite|myworkday|workday)\.com$/i;
  const MODE_KEY = "rr_wd_skills_engine";
  const HOST_ENGINE_KEY = "rr_wd_skills_by_host";
  const ENGINE_LABELS = { tab: "Tab", react: "list-match", cdp: "trusted typing", freetext: "free text" };
  const FIND_SKILLS_INPUT = `const SELS=['[data-automation-id="formField-skills"] input','[data-automation-id="skillsSection"] input'];
    const vis=(el)=>{if(!el)return false;const s=getComputedStyle(el);if(s.display==='none'||s.visibility==='hidden')return false;const r=el.getBoundingClientRect();return r.width>1&&r.height>1;};
    let input=null;for(const sel of SELS){input=[...document.querySelectorAll(sel)].find(vis);if(input)break;}
    if(!input){const w=document.querySelector('[data-automation-id="formField-skills"],[data-automation-id="skillsSection"]');if(w)input=[...w.querySelectorAll('input')].find(vis);}`;
  const sleep = (ms) => new Promise((r) => setTimeout(r,
    typeof window.wdDelay === "function" ? window.wdDelay(ms) : ms));
  let fillSpeedMult = 1;
  async function refreshFillSpeed() {
    await window.wdLoadAutofillSpeed?.();
    fillSpeedMult = window.wdAutofillSpeedMult?.() ?? 1;
  }

  let stopRequested = false;    // panel-side stop flag, checked between skills

  // Fill mechanism — which one works depends on the tenant's React build:
  //   "auto"     = use remembered host method, else probe tab → react → cdp
  //   "tab"      = job_app_filler Tab trick only (Trial 1)
  //   "react"    = onChange search + strict list-match click
  //   "cdp"      = trusted keystrokes + strict list-match click
  //   "freetext" = type + Enter (no taxonomy matching)
  const DEFAULT_ENGINE = "auto";
  const BETWEEN_SKILLS_MS = 550;

  // Workday autofill ONLY — not the résumé, not skills_verified.yaml. Canonical labels Workday
  // expects; edit here when tuning fills without touching your resume skills.
  const WD_FILL_SKILLS = [
    "Python (Programming Language)",
    "Java (Programming Language)",
    "JavaScript",
    "C Sharp (Programming Language)",
    "React",
    "React.js",
    "Unity",
    "React Native",
    "Python",
    "Data Science",
    "Generative AI",
    "Large Language Models",
    "Retrieval-Augmented Generation",
    "Artificial Intelligence",
    "Google Firebase",
    "SQLite",
    "Git",
    "GitHub",
    "Geographic Information Systems",
    "Browser Extensions",
    "Google Chrome Extensions",
    "Hypertext Transfer Protocol (HTTP)",
  ];

  // JS run in the page to find + scroll the skills box and return its viewport-center
  // coordinates, re-read fresh each cycle (chips shift the layout).
  const RECT_EXPR = `(() => { ${FIND_SKILLS_INPUT}
    if (!input) return { ok:false };
    input.scrollIntoView({ block:'center' });
    const r = input.getBoundingClientRect();
    return { ok:true, x: r.left + r.width/2, y: r.top + r.height/2 };
  })()`;

  // Return the visible option ROWS with their text and click coordinates, scoped to the skills
  // widget the same way the React path scopes: prefer the listbox the input owns, otherwise ignore
  // rows belonging to a different formField (the education pickers use identical markup). Workday's
  // "No Items." empty state is dropped so it can never be chosen.
  const OPTIONS_LIST_EXPR = `(() => {
    ${FIND_SKILLS_INPUT}
    const OPT='[data-automation-id="promptOption"],[data-automation-id="menuItem"],[role="option"],li[role="option"]';
    const EMPTY=/^(no items|no results|no matches|nothing found|loading)\\b/i;
    if(!input) return [];
    const container=input.closest('[data-automation-id="formField-skills"],[data-automation-id="skillsSection"]')||input.parentElement||document;
    const ownId=input.getAttribute('aria-controls')||input.getAttribute('aria-owns');
    const own=ownId?document.getElementById(ownId):null;
    const root=own||document;
    const out=[];
    for(const o of root.querySelectorAll(OPT)){
      const r=o.getBoundingClientRect();
      if(!(r.width>1&&r.height>1)) continue;
      const txt=(o.textContent||'').replace(/\\s+/g,' ').trim();
      if(!txt||EMPTY.test(txt)) continue;
      if(!own){ const ff=o.closest('[data-automation-id^="formField-"]'); if(ff&&ff!==container) continue; }
      out.push({text:txt, x:r.left+r.width/2, y:r.top+r.height/2});
    }
    return out;
  })()`;

  // How many skill chips the skills widget itself holds (NOT page-wide — other widgets have chips).
  const CHIPS_EXPR = `(() => {
    ${FIND_SKILLS_INPUT}
    if(!input) return 0;
    const c=input.closest('[data-automation-id="formField-skills"],[data-automation-id="skillsSection"]')||input.parentElement||document;
    return c.querySelectorAll('ul[data-automation-id="selectedItemList"] li,[data-automation-id="selectedItem"],[data-automation-id="DELETE_charm"]').length;
  })()`;


  // ===================== skill ↔ option matching =====================================
  // Workday's picker lists near-misses next to the real thing: searching "React" offers
  // "React Native", "Git" offers "GitHub", "Python" offers "PyTorch" and "Python Django". Pressing
  // Enter takes whichever row is highlighted — almost always the first — so the box fills with
  // skills the user never claimed. Everything below exists to pick the RIGHT row or none at all.
  //
  // The rule is equality, never "contains": an option is accepted only when its core term equals
  // the term we searched for. The core is the option text minus the qualifier Workday appends —
  // "Python (Programming Language)" and "Python — Language" both reduce to "python", while
  // "React Native" stays "react native" and is therefore correctly rejected for "React".

  // Trailing qualifiers Workday adds. Parenthesised/bracketed forms are stripped generically;
  // these are the bare-word versions that appear without punctuation.
  const QUALIFIER_RX = new RegExp(
    "\\s+(programming\\s+language|coding\\s+language|scripting\\s+language|language|" +
    "software|application|framework|library|platform|database|db|tool|technology|" +
    "version\\s+control(\\s+system)?|skill|general)$", "i");

  // Terms whose written forms differ but mean the same skill.
  const ALIASES = [
    ["c#", "c sharp", "csharp"],
    ["c++", "c plus plus", "cpp"],
    ["javascript", "java script", "js", "ecmascript"],
    ["typescript", "type script", "ts"],
    ["node.js", "nodejs", "node"],
    ["react", "react.js", "reactjs"],
    ["postgresql", "postgres"],
    ["github", "git hub"],
    ["numpy", "num py"],
    ["fastapi", "fast api"],
    ["sqlite", "sql lite"],
    ["rag", "retrieval augmented generation"],
    ["llm", "llms", "large language model", "large language models"],
  ];

  const squash = (s) => s.replace(/[\s.]+/g, "");     // "node.js"/"node js" -> "nodejs"

  // Reduce an option's label (or a skill) to its comparable core term.
  function coreTerm(text) {
    let t = (text || "").toLowerCase().trim();
    t = t.replace(/\s*\([^)]*\)\s*$/, "");            // "Python (Programming Language)"
    t = t.replace(/\s*\[[^\]]*\]\s*$/, "");           // "Python [Language]"
    t = t.replace(/\s*[-–—:]\s+.*$/, "");              // "Python - Programming Language"
    t = t.replace(QUALIFIER_RX, "");                   // "Python Programming Language"
    t = t.replace(/[^a-z0-9+#.\s]+/g, " ").replace(/\s+/g, " ").trim();
    return t;
  }

  // Every spelling that should count as the same term.
  function variants(term) {
    const c = coreTerm(term);
    const out = new Set([c, squash(c)]);
    for (const group of ALIASES) {
      if (group.some((g) => g === c || squash(g) === squash(c))) {
        group.forEach((g) => { out.add(g); out.add(squash(g)); });
      }
    }
    return out;
  }

  function sameSkill(query, optionText) {
    const a = variants(query), b = variants(optionText);
    for (const v of a) if (v && b.has(v)) return true;
    return false;
  }

  // Walk the WHOLE list and return the row that genuinely is this skill, or null. Never falls back
  // to "the first one" — a wrong skill on an application is worse than a missing one.
  function pickSkillOption(query, options) {
    const scored = [];
    options.forEach((o, i) => {
      const text = (o.text !== undefined ? o.text : o) || "";
      if (!text.trim()) return;
      const core = coreTerm(text);
      const q = coreTerm(query);
      let tier = -1;
      if (core === q) tier = 0;                       // "Python" / "Python (Programming Language)"
      else if (sameSkill(query, text)) tier = 1;      // "C#" vs "C Sharp"
      if (tier < 0) return;
      // Prefer the plainest label at the same tier: "Python" over "Python (Programming Language)".
      scored.push({ i, text, tier, len: text.length });
    });
    if (!scored.length) return null;
    scored.sort((a, b) => a.tier - b.tier || a.len - b.len || a.i - b.i);
    return scored[0];
  }

  // Search terms to try, in order. Workday's list is a controlled taxonomy, so a résumé label like
  // "Local LLMs (Ollama)" has to be probed by its parts — including what's INSIDE the parentheses,
  // which is often the actual searchable product name.
  function skillQueries(skill) {
    const out = [skill];
    const add = (t) => { const v = (t || "").trim(); if (v && !out.includes(v)) out.push(v); };
    const paren = skill.match(/\(([^)]*)\)/);
    const noParen = skill.replace(/\s*\([^)]*\)/g, "").trim();
    add(noParen);
    if (paren) add(paren[1]);                          // "Local LLMs (Ollama)" -> "Ollama"
    for (const part of noParen.split(/[\/,]|\s+&\s+|\s+and\s+/)) add(part);
    return out.filter(Boolean);
  }

  // Filled from POST /skills/workday-resolve before each run (ESCO + learned + hints).
  let skillQueryMap = {};
  let fillHost = "";

  async function loadResolvedQueries(skills, host) {
    skillQueryMap = {};
    try {
      const r = await fetch(`${API}/skills/workday-resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ skills, host }),
      });
      if (r.ok) {
        const j = await r.json();
        skillQueryMap = j.queries || {};
      }
    } catch (e) {}
  }

  function queriesForSkill(skill) {
    const q = skillQueryMap[skill];
    return (q && q.length) ? q : skillQueries(skill);
  }

  async function rememberWorkdayLabel(skill, label, host) {
    if (!label || coreTerm(skill) === coreTerm(label)) return;
    try {
      await fetch(`${API}/skills/workday-learn`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ skill, workday_label: label, host }),
      });
    } catch (e) {}
  }

  // ---- CDP-driven SKILLS fill (trusted input) ----
  async function fillViaDebugger(tab, skills, onProgress, freeText) {
    const target = { tabId: tab.id };
    const acq = await rrCdpAcquire(tab.id);
    if (!acq.ok) return { error: "Couldn't attach. " + acq.error };
    const cmd = (method, params) => chrome.debugger.sendCommand(target, method, params || {});

    async function rect() {
      const res = await cmd("Runtime.evaluate", { expression: RECT_EXPR, returnByValue: true });
      return res && res.result && res.result.value;
    }
    async function click(x, y) {
      await cmd("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
      await cmd("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
    }
    async function keyPress({ key, code, vk, modifiers = 0, text }) {
      const down = { type: text ? "keyDown" : "rawKeyDown", key, code,
        windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
      if (text) down.text = text;
      await cmd("Input.dispatchKeyEvent", down);
      await cmd("Input.dispatchKeyEvent", { type: "keyUp", key, code,
        windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
    }
    async function boxValue() {
      try {
        const res = await cmd("Runtime.evaluate", {
          expression: `(()=>{${FIND_SKILLS_INPUT} return (input&&input.value)||"";})()`, returnByValue: true });
        return (res && res.result && res.result.value) || "";
      } catch (e) { return ""; }
    }
    // Empty the combobox input (assumes it's focused). We delete ONE char at a time and RE-READ the
    // value after each Backspace, with a small settle between — Workday's React input drops
    // back-to-back key events fired with no delay, which left leftover text so the next skill got
    // typed onto the end ("PythonJava" in one box). Re-reading also means we stop the instant it's
    // empty, so we never Backspace into (and delete) an already-committed skill chip. Returns true
    // if the box ended up empty.
    async function clearBox() {
      if (!(await boxValue())) return true;
      await keyPress({ key: "End", code: "End", vk: 35 });   // cursor to end (click may land mid-text)
      for (let i = 0; i < 100; i++) {
        if (!(await boxValue())) return true;
        await keyPress({ key: "Backspace", code: "Backspace", vk: 8 });
        await sleep(35);                                     // let React apply the deletion
      }
      return !(await boxValue());
    }


    // Read the dropdown rows (text + coordinates), scoped to the skills widget.
    async function optionRows() {
      try {
        const res = await cmd("Runtime.evaluate", { expression: OPTIONS_LIST_EXPR, returnByValue: true });
        return (res && res.result && res.result.value) || [];
      } catch (e) { return []; }
    }
    async function chipCount() {
      try {
        const res = await cmd("Runtime.evaluate", { expression: CHIPS_EXPR, returnByValue: true });
        return (res && res.result && res.result.value) || 0;
      } catch (e) { return 0; }
    }
    // Wait for rows to render for what we just typed. Returns the rows (possibly empty).
    async function waitForRows(maxMs) {
      const t0 = Date.now();
      let rows = [];
      while (Date.now() - t0 < maxMs) {
        rows = await optionRows();
        if (rows.length) return rows;
        await sleep(200);
      }
      return rows;
    }

    const FOCUS_SETTLE = 250,   // after the focus click, before we touch the box
          TYPE_SETTLE = 450,    // after typing, before we start looking for the dropdown
          LOAD_WAIT = 3000,     // max time to let the suggestion list load
          SETTLE = 250,         // let the list stop repainting before we read it
          AFTER_COMMIT = 550;   // after a skill commits, before the next one

    // FREE-TEXT runs on its own, slower clock. That path has no taxonomy to match against, so
    // there is no dropdown row to confirm against either — the only evidence a skill landed is a
    // chip appearing, and Workday's React input needs noticeably longer to catch up before it will
    // turn typed text into one. Rushing it produced the failures this mode is known for: an Enter
    // arriving before the text registered (nothing committed), or the next skill typed onto the
    // tail of one that never cleared. Deliberately unhurried; reliability over speed.
    const FT_FOCUS_SETTLE = 900,   // after focusing, before typing
          FT_AFTER_TYPE = 1500,    // after the text lands, before Enter
          FT_AFTER_ENTER = 2200,   // after Enter, before we look for the chip
          FT_BETWEEN = 1100,       // after one skill commits, before the next is typed
          FT_VALUE_WAIT = 4000;    // max wait for typed text to appear in the box

    async function focusBox() {
      const r = await rect();
      if (!r || !r.ok) return false;
      await click(r.x, r.y);
      await sleep(FOCUS_SETTLE);
      return true;
    }

    // Type one query and return the rows Workday offered for it.
    //
    // The text is READ BACK after typing. Input.insertText goes to whatever has focus, and the
    // focus click is aimed at coordinates taken right after a scrollIntoView — if layout shifts,
    // the click misses, the box never focuses, and the characters go nowhere. That failure is
    // silent and looks exactly like "the search isn't working", so it's checked and retried here.
    async function typeQuery(text) {
      await cmd("Input.insertText", { text });
      await sleep(TYPE_SETTLE);
      const got = await boxValue();
      return got.trim().toLowerCase() === text.trim().toLowerCase();
    }

    async function search(text) {
      if (!(await focusBox())) return null;
      let clean = await clearBox();
      if (!clean) { if (await focusBox()) clean = await clearBox(); }

      let typed = await typeQuery(text);
      if (!typed) {                                  // click missed the box — re-aim and retry once
        if (!(await focusBox())) return null;
        await clearBox();
        typed = await typeQuery(text);
        if (!typed) return { typeFailed: true, rows: [] };
      }
      await waitForRows(LOAD_WAIT);
      await sleep(SETTLE);
      return await optionRows();      // re-read after the settle, in case it repainted
    }

    // Add ONE skill: try each query form, and for each, pick the row that genuinely IS the skill.
    // Nothing is committed unless a row matches — pressing Enter on the highlighted row is exactly
    // how the wrong skill used to get added.
    async function addSkill(skill) {
      const before = await chipCount();
      let sawRows = 0;
      for (const q of queriesForSkill(skill)) {
        if (stopRequested) return { added: false, stopped: true };
        const res = await search(q);
        if (res === null) return { added: false, noField: true };
        if (res.typeFailed) return { added: false, typeFailed: true };
        const rows = res;
        sawRows = Math.max(sawRows, rows.length);
        if (!rows.length) continue;                       // nothing offered for this wording
        const hit = pickSkillOption(q, rows);
        if (!hit) continue;                               // offered only near-misses — try next form
        await click(rows[hit.i].x, rows[hit.i].y);        // trusted click on the RIGHT row
        await sleep(AFTER_COMMIT);
        if (await chipCount() > before) {
          const sub = coreTerm(hit.text) !== coreTerm(skill)
            ? { from: skill, to: hit.text, via: q } : null;
          await focusBox(); await clearBox();
          return { added: true, substituted: sub };
        }
      }
      await focusBox(); await clearBox();                 // leave the box empty for the next skill
      return { added: false, sawRows };
    }

    // FREE-TEXT mode: the field accepts anything you type — no taxonomy to match against, so the
    // old type-then-Enter cycle is exactly right here and picking-from-a-list would be wrong.
    // This is the behaviour that worked before the strict matcher went in; it is kept as its own
    // mode rather than replaced, because which one is correct depends entirely on the form.
    // Wait until the box actually CONTAINS what we typed. This replaces the old fixed sleep: a
    // sleep either waits too long on a fast tenant or not long enough on a slow one, and the
    // failure mode of "not long enough" is silent — Enter fires against an empty box and the skill
    // is quietly lost. Polling turns that into something we can see and retry.
    async function waitForBoxValue(want, timeout) {
      const target = want.trim().toLowerCase();
      const deadline = Date.now() + timeout;
      let seen = "";
      while (Date.now() < deadline) {
        seen = (await boxValue()).trim().toLowerCase();
        if (seen === target) return { ok: true, value: seen };
        await sleep(120);
      }
      return { ok: false, value: seen };
    }

    async function addFreeText(skill) {
      const before = await chipCount();
      if (!(await focusBox())) return { added: false, noField: true };
      await sleep(FT_FOCUS_SETTLE);
      let clean = await clearBox();
      if (!clean) { if (await focusBox()) clean = await clearBox(); }

      // Type, then CONFIRM the text is in the box before doing anything else. One retry, because
      // a dropped insert is the single most common free-text failure and re-typing fixes it.
      await cmd("Input.insertText", { text: skill });
      let landed = await waitForBoxValue(skill, FT_VALUE_WAIT);
      if (!landed.ok) {
        await focusBox();
        await sleep(FT_FOCUS_SETTLE);
        await clearBox();
        await cmd("Input.insertText", { text: skill });
        landed = await waitForBoxValue(skill, FT_VALUE_WAIT);
      }
      if (!landed.ok) {
        await focusBox(); await clearBox();
        return { added: false, typeFailed: true };   // never Enter on text that isn't there
      }

      await sleep(FT_AFTER_TYPE);
      await waitForRows(2500);                       // a list MAY appear; give it more time
      await sleep(SETTLE + 200);
      await keyPress({ key: "Enter", code: "Enter", vk: 13, text: "\r" });
      await sleep(FT_AFTER_ENTER);
      let now = await chipCount();
      if (now <= before) {                           // some tenants need a confirming second Enter
        await keyPress({ key: "Enter", code: "Enter", vk: 13, text: "\r" });
        await sleep(FT_AFTER_ENTER);
        now = await chipCount();
      }
      // Free-text tenants sometimes show a "Create …" / exact-match row — click it if Enter failed.
      if (now <= before) {
        const rows = await optionRows();
        const want = skill.trim().toLowerCase();
        let idx = rows.findIndex((r) => (r.text || "").trim().toLowerCase() === want);
        if (idx < 0) idx = rows.findIndex((r) => want && (r.text || "").toLowerCase().includes(want));
        if (idx >= 0) {
          await click(rows[idx].x, rows[idx].y);
          await sleep(FT_AFTER_ENTER);
          now = await chipCount();
        }
      }
      // If the field keeps no chips at all, we can't verify — treat a cleared box as committed.
      const box = await boxValue();
      const ok = now > before || (now === 0 && before === 0 && !box);
      if (!ok) { await focusBox(); await clearBox(); }
      await sleep(FT_BETWEEN);                       // let the widget settle before the next skill
      return { added: ok };
    }

    let added = 0, stopped = false, found = false, sawNoRows = 0, typeFailures = 0;
    const missed = [], substituted = [];
    try {
      const r0 = await rect();
      if (!r0 || !r0.ok) return { found: false, added: 0, total: skills.length };
      found = true;
      await focusBox();                               // prime the widget once, as the old flow did
      await clearBox();
      for (const skill of skills) {
        if (stopRequested) { stopped = true; break; }
        let res = { added: false };
        try { res = freeText ? await addFreeText(skill) : await addSkill(skill); } catch (e) {
          res = { added: false, error: String(e).slice(0, 60) };
        }
        if (res.stopped) { stopped = true; break; }
        if (res.noField) { missed.push(skill); break; }
        if (res.typeFailed) { missed.push(skill); typeFailures++; }
        if (res.added) {
          added++;
          if (res.substituted) {
            substituted.push(res.substituted);
            rememberWorkdayLabel(res.substituted.from, res.substituted.to, fillHost);
          }
        }
        else { missed.push(skill); if (res.sawRows === 0) sawNoRows++; }
        if (onProgress) onProgress(added, skill, res);
        await sleep(BETWEEN_SKILLS_MS);
      }
      try { if (await focusBox()) await clearBox(); } catch (e) {}
    } finally {
      await rrCdpRelease(tab.id);
    }
    return { found, added, missed, substituted, sawNoRows, typeFailures,
             total: skills.length, stopped };
  }

  // ================= Tab-key SKILLS fill (Trial 1 — job_app_filler, no debugger) =================
  // One injected function per skill: React onKeyDown({ key:'Tab', target:{ value } }). Fast on tenants
  // where that alone commits; falls back to clicking a same-skill row in the open dropdown.
  async function wdFillOneSkill(skill, speedMult = 1) {
    const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(25, Math.round(ms * speedMult))));
    const coreTerm = (text) => {
      let t = (text || "").toLowerCase().trim();
      t = t.replace(/\s*\([^)]*\)\s*$/, "");
      t = t.replace(/\s*\[[^\]]*\]\s*$/, "");
      t = t.replace(/\s*[-–—:]\s+.*$/, "");
      return t.replace(/[^a-z0-9+#.\s]+/g, " ").replace(/\s+/g, " ").trim();
    };
    const sameSkill = (a, b) => {
      const x = coreTerm(a), y = coreTerm(b);
      return !!(x && y && (x === y || x.replace(/[\s.]+/g, "") === y.replace(/[\s.]+/g, "")));
    };
    const reactProps = (el) => {
      for (const k in el) {
        if (k.startsWith("__reactProps") || k.startsWith("__reactEventHandlers")) return el[k];
      }
      return null;
    };
    const vis = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 1 && r.height > 1;
    };
    const SELS = ['[data-automation-id="formField-skills"] input', '[data-automation-id="skillsSection"] input'];
    let input = null;
    for (const sel of SELS) { input = [...document.querySelectorAll(sel)].find(vis); if (input) break; }
    if (!input) {
      const w = document.querySelector('[data-automation-id="formField-skills"],[data-automation-id="skillsSection"]');
      if (w) input = [...w.querySelectorAll("input")].find(vis);
    }
    if (!input) return { found: false };

    const field = input.closest('[data-automation-id="formField-skills"],[data-automation-id="skillsSection"]') || input.parentElement;
    const chipTexts = () =>
      [...field.querySelectorAll(
        'ul[data-automation-id="selectedItemList"] li, [data-automation-id="selectedItem"]',
      )].map((el) => (el.textContent || "").replace(/\s+/g, " ").trim()).filter(Boolean);

    const chipsBefore = chipTexts();
    if (chipsBefore.some((t) => sameSkill(t, skill))) {
      return { found: true, already: true, skill };
    }

    const multi = field.querySelector('[data-automation-id="multiSelectContainer"]');
    const dropdownId = multi && multi.getAttribute("id");
    const dropdownEl = () => {
      if (!dropdownId) return null;
      const pops = [...document.querySelectorAll('[data-automation-widget="wd-popup"]')].filter(vis);
      return pops.find((p) => p.querySelector(`[data-associated-widget="${dropdownId}"]`)) || null;
    };
    const optionNodes = (root) =>
      [...(root || document).querySelectorAll(
        '[data-automation-id="promptOption"], [data-automation-id="menuItem"], [role="option"]',
      )].filter((o) => {
        const r = o.getBoundingClientRect();
        if (!(r.width > 1 && r.height > 1)) return false;
        const t = (o.textContent || "").replace(/\s+/g, " ").trim();
        return t && !/^(no items|no results|no matches|nothing found|loading)\b/i.test(t);
      });
    const pickOption = (nodes) => {
      let best = null;
      for (const o of nodes) {
        const text = (o.textContent || "").replace(/\s+/g, " ").trim();
        if (!sameSkill(skill, text)) continue;
        if (!best || text.length < best.text.length) best = { el: o, text };
      }
      return best;
    };
    const waitForChip = async (ms = 900) => {
      const start = chipTexts().length;
      for (let t = 0; t < ms; t += 100) {
        await sleep(100);
        const now = chipTexts();
        if (now.length > start) {
          const hit = now.find((x) => sameSkill(x, skill));
          return { added: true, matched: hit || now[now.length - 1] };
        }
        if (now.some((x) => sameSkill(x, skill))) return { added: true, matched: skill };
      }
      return null;
    };
    const closeDropdown = () => {
      const pop = dropdownEl();
      if (pop && pop.parentElement) pop.parentElement.remove();
    };
    const clearInput = () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      if (setter) setter.call(input, "");
      else input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const p = reactProps(input);
      try {
        if (p && p.onChange) {
          p.onChange({ target: input, currentTarget: input, preventDefault() {}, stopPropagation() {} });
        }
      } catch (e) {}
    };
    const prepAfterAdd = async () => {
      clearInput();
      closeDropdown();
      await sleep(350);
    };

    input.scrollIntoView({ block: "center", behavior: "instant" });
    try { input.focus(); input.click(); } catch (e) {}
    await sleep(150);

    const props = reactProps(input);
    if (!props || typeof props.onKeyDown !== "function") {
      return { found: true, missed: true, skill, reason: "no-react-handlers" };
    }

    props.onKeyDown({
      key: "Tab",
      target: { value: skill },
      currentTarget: input,
      preventDefault() {},
      stopPropagation() {},
    });

    let chip = await waitForChip(1000);
    if (chip) {
      await prepAfterAdd();
      return { found: true, added: true, skill, matched: chip.matched };
    }

    // Tab alone didn't commit — type the query so Workday runs its search, then click the row.
    clearInput();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (setter) setter.call(input, skill);
    else input.value = skill;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    try {
      if (props.onChange) props.onChange({ target: input, currentTarget: input, preventDefault() {}, stopPropagation() {} });
    } catch (e) {}
    await sleep(500);

    let pop = dropdownEl();
    let opts = optionNodes(pop);
    if (!opts.length) {
      await sleep(600);
      pop = dropdownEl();
      opts = optionNodes(pop);
    }
    const pick = pickOption(opts);
    if (pick) {
      const clickEl = pick.el.querySelector('input[type="checkbox"],[role="checkbox"],[data-automation-id="checkbox"]') || pick.el;
      clickEl.click();
      chip = await waitForChip(900);
      await prepAfterAdd();
      if (chip) return { found: true, added: true, skill, matched: pick.text };
    }

    await prepAfterAdd();
    return { found: true, missed: true, skill, reason: "no-match" };
  }

  async function fillSkillsTab(tab, skills, onProgress) {
    let added = 0, already = 0;
    const missed = [];
    let found = false;

    for (let i = 0; i < skills.length; i++) {
      if (stopRequested) break;
      const skill = skills[i];
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        world: "MAIN",
        func: wdFillOneSkill,
        args: [skill, fillSpeedMult],
      });
      const hits = (results || []).map((r) => r && r.result).filter((r) => r && r.found);
      const r = hits.find((x) => x.added || x.already)
        || hits.find((x) => x.missed && !x.reason)
        || hits.find((x) => x.missed)
        || hits[0];
      if (!r) continue;
      found = true;
      if (r.already) already++;
      else if (r.added) added++;
      else missed.push(skill);
      if (r.added && r.matched) rememberWorkdayLabel(skill, r.matched, fillHost);
      if (onProgress) onProgress(i + 1, skill, r);
      await sleep(BETWEEN_SKILLS_MS);
    }

    return { found, added, already, missed, total: skills.length, stopped: stopRequested };
  }

  // ================= React-props SKILLS fill (no debugger, page/MAIN world) =================
  // This function is INJECTED into the page (MAIN world) via chrome.scripting, so it can read
  // Workday's own React handlers off the DOM (the __reactProps$ key) and drive the field the way
  // Workday expects: set the value + fire React's onChange to run the async option search, then
  // CLICK the matching option. Because nothing is typed as keystrokes, there's no text to clear,
  // nothing gets dropped, and two skills can't merge into one box. Self-contained (no outer refs).
  // Fill ONE skill, the way berellevy/job_app_filler (the open-source Simplify clone) drives a
  // Workday searchable multi-select. The previous version got the shape right but missed the two
  // details that make it actually commit:
  //
  //   1. React keeps a private "value tracker" on every controlled input. Assigning `el.value = x`
  //      updates that tracker too, so React compares new-vs-tracked, sees no change, and drops the
  //      onChange — the async option search never fires. You have to write through the NATIVE
  //      prototype setter, which bypasses the tracker and leaves React seeing a real change.
  //   2. The widget only opens its dropdown once it has been focused/clicked. Typing into a cold
  //      input searches nothing.
  //
  // Everything else is verification: Workday reports success by adding a CHIP, so that — not the
  // absence of an error — is what we wait for.
  // React path, split in two so the SAME matcher decides for both engines: the page reports what
  // Workday offered, the panel picks the right row, the page clicks that exact row. Nothing is
  // committed on the page's own judgement.
  //
  // The native value setter is what makes React register the change at all: assigning el.value
  // updates React's private value tracker too, so React sees new === tracked and drops onChange.
  const WD_PAGE_CONST = {
    INPUT_SELS: ['[data-automation-id="formField-skills"] input',
                 '[data-automation-id="skillsSection"] input',
                 '[data-automation-id="formField-skills"] [data-automation-id="multiSelectContainer"] input',
                 '[data-automation-id="skillsSection"] [data-automation-id="multiSelectContainer"] input'],
    OPT_SEL: '[data-automation-id="promptOption"],[data-automation-id="menuItem"],' +
             '[role="option"],li[role="option"]',
    CHIP_SEL: 'ul[data-automation-id="selectedItemList"] li,' +
              '[data-automation-id="selectedItem"],[data-automation-id="DELETE_charm"]',
    EMPTY: "^(no items|no results|no matches|nothing found|loading)\\b",
  };

  // Shared page-side helpers, injected as a string because chrome.scripting serialises `func`
  // without its closure.
  function wdPageHelpers(K) {
    const EMPTY_RX = new RegExp(K.EMPTY, "i");
    const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
    const props = (el) => {
      for (const k in el) {
        if (k.startsWith("__reactProps") || k.startsWith("__reactEventHandlers")) return el[k];
      }
      for (const k in el) {
        if (k.startsWith("__reactFiber") || k.startsWith("__reactInternalInstance")) {
          const f = el[k];
          if (f && f.memoizedProps) return f.memoizedProps;
          if (f && f.return && f.return.memoizedProps) return f.return.memoizedProps;
        }
      }
      return null;
    };
    let input = null;
    for (const sel of K.INPUT_SELS) { input = [...document.querySelectorAll(sel)].find(vis); if (input) break; }
    if (!input) return null;
    const container = input.closest('[data-automation-id="formField-skills"]')
                   || input.closest('[data-automation-id="multiSelectContainer"]')
                   || input.parentElement || document;
    const ownedList = () => {
      const id = input.getAttribute("aria-controls") || input.getAttribute("aria-owns");
      return id ? document.getElementById(id) : null;
    };
    // Scoped + empty-state-filtered. Other Workday pickers (education) use identical markup, so a
    // page-wide query reads the wrong widget entirely.
    const optionNodes = () => {
      const own = ownedList(), root = own || document;
      return [...root.querySelectorAll(K.OPT_SEL)].filter((o) => {
        if (!vis(o)) return false;
        if (EMPTY_RX.test((o.textContent || "").trim())) return false;
        if (own) return true;
        const ff = o.closest('[data-automation-id^="formField-"]');
        return !ff || ff === container;
      });
    };
    const chips = () => container.querySelectorAll(K.CHIP_SEL).length;
    const evt = () => ({ target: input, currentTarget: input, preventDefault() {}, stopPropagation() {} });
    const typeInto = (v) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter ? setter.call(input, v) : (input.value = v);
      const p = props(input);
      try { p && p.onChange && p.onChange(evt()); } catch (e) {}
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    return { input, container, optionNodes, chips, typeInto, props, vis };
  }

  // Type a query and report what Workday offered. No decisions taken here.
  async function pageSearchSkill(K, query, helpersSrc) {
    const H = new Function("K", "return (" + helpersSrc + ")(K)")(K);
    if (!H) return { found: false };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    H.input.scrollIntoView({ block: "center" });
    try { H.input.focus(); H.input.click(); } catch (e) {}
    await sleep(150);
    H.typeInto("");
    await sleep(200);
    const chipsBefore = H.chips();
    H.typeInto(query);
    let rows = [];
    for (let t = 0; t < 30; t++) {
      rows = H.optionNodes();
      if (rows.length) break;
      await sleep(100);
    }
    await sleep(200);
    rows = H.optionNodes();
    return { found: true, chipsBefore,
             rows: rows.map((o) => ({ text: (o.textContent || "").replace(/\s+/g, " ").trim() })) };
  }

  // Click the row the PANEL chose, then confirm a chip actually appeared.
  async function pageClickSkillOption(K, index, chipsBefore, helpersSrc) {
    const H = new Function("K", "return (" + helpersSrc + ")(K)")(K);
    if (!H) return { added: false };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const rows = H.optionNodes();
    const node = rows[index];
    if (!node) { H.typeInto(""); return { added: false, note: "row disappeared" }; }
    const target = node.closest('[data-automation-id="promptOption"],[role="option"]') || node;
    const clickEl = target.querySelector('input[type="checkbox"],[role="checkbox"],[data-automation-id="checkbox"]') || target;
    clickEl.scrollIntoView({ block: "center" });
    try { clickEl.click(); } catch (e) {}
    const p = H.props(clickEl) || H.props(target);
    try { p && p.onClick && p.onClick({ target: clickEl, currentTarget: clickEl, preventDefault() {}, stopPropagation() {} }); } catch (e) {}
    for (let t = 0; t < 25; t++) {
      if (H.chips() > chipsBefore) {
        H.typeInto("");
        await sleep(400);
        return { added: true };
      }
      await sleep(100);
    }
    H.typeInto("");
    return { added: false, note: "clicked but no chip appeared" };
  }

  // Search + click in ONE page turn — the dropdown closes if these are split across injects.
  async function pageTryAddSkill(K, queries, wantSkill, helpersSrc, speedMult = 1) {
    const H = new Function("K", "return (" + helpersSrc + ")(K)")(K);
    if (!H) return { found: false };
    const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(25, Math.round(ms * speedMult))));
    const coreTerm = (text) => {
      let t = (text || "").toLowerCase().trim();
      t = t.replace(/\s*\([^)]*\)\s*$/, "").replace(/\s*\[[^\]]*\]\s*$/, "");
      t = t.replace(/\s*[-–—:]\s+.*$/, "");
      return t.replace(/[^a-z0-9+#.\s]+/g, " ").replace(/\s+/g, " ").trim();
    };
    const squash = (s) => s.replace(/[\s.]+/g, "");
    const sameSkill = (query, optionText) => {
      const a = coreTerm(query), b = coreTerm(optionText);
      return !!(a && b && (a === b || squash(a) === squash(b)));
    };
    const pickRow = (nodes) => {
      const tryQ = (query) => {
        const scored = [];
        nodes.forEach((o, i) => {
          const text = (o.textContent || "").replace(/\s+/g, " ").trim();
          if (!text) return;
          const core = coreTerm(text), q = coreTerm(query);
          let tier = -1;
          if (core === q) tier = 0;
          else if (sameSkill(query, text)) tier = 1;
          if (tier < 0) return;
          scored.push({ i, text, tier, len: text.length });
        });
        if (!scored.length) return null;
        scored.sort((a, b) => a.tier - b.tier || a.len - b.len || a.i - b.i);
        return scored[0];
      };
      for (const query of [wantSkill, ...queries]) {
        const hit = tryQ(query);
        if (hit) return hit;
      }
      return null;
    };

    H.input.scrollIntoView({ block: "center" });
    try { H.input.focus(); H.input.click(); } catch (e) {}
    await sleep(120);

    const chipsBefore = H.chips();
    for (const q of queries) {
      H.typeInto("");
      await sleep(180);
      H.typeInto(q);
      let rows = [];
      for (let t = 0; t < 28; t++) {
        rows = H.optionNodes();
        if (rows.length) break;
        await sleep(80);
      }
      await sleep(180);
      rows = H.optionNodes();
      const hit = pickRow(rows);
      if (!hit) continue;
      const node = rows[hit.i];
      const target = node.closest('[data-automation-id="promptOption"],[role="option"]') || node;
      const clickEl = target.querySelector('input[type="checkbox"],[role="checkbox"],[data-automation-id="checkbox"]') || target;
      clickEl.scrollIntoView({ block: "center" });
      try { clickEl.click(); } catch (e) {}
      const p = H.props(clickEl) || H.props(target);
      try { p && p.onClick && p.onClick({ target: clickEl, currentTarget: clickEl, preventDefault() {}, stopPropagation() {} }); } catch (e) {}
      for (let t = 0; t < 22; t++) {
        if (H.chips() > chipsBefore) {
          H.typeInto("");
          await sleep(300);
          return { found: true, added: true, matched: hit.text, query: q, want: wantSkill };
        }
        await sleep(80);
      }
    }
    H.typeInto("");
    await sleep(200);
    return { found: true, added: false, missed: true, want: wantSkill };
  }

  // Runs ONE skill and reports what happened at each stage, so a failure names its cause instead
  // of just saying "0 added". This is the fastest way to tell a missing field from a React-version
  // mismatch from Workday simply not offering the skill.
  async function pageDiagnoseSkill(skill) {
    const INPUT_SELS = [
      '[data-automation-id="formField-skills"] input',
      '[data-automation-id="skillsSection"] input',
      '[data-automation-id="multiSelectContainer"] input',
    ];
    const OPT_SEL = '[data-automation-id="promptOption"],[data-automation-id="menuItem"],' +
                    '[role="option"],li[role="option"]';
    const CHIP_SEL = 'ul[data-automation-id="selectedItemList"] li,' +
                     '[data-automation-id="selectedItem"],[data-automation-id="DELETE_charm"]';
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
    const out = { url: location.href.slice(0, 120), frame: window === window.top ? "top" : "iframe" };

    let input = null, usedSel = "";
    for (const sel of INPUT_SELS) {
      input = [...document.querySelectorAll(sel)].find(vis);
      if (input) { usedSel = sel; break; }
    }
    // Any input at all inside a skills-ish container? Tells us "wrong selector" vs "wrong page".
    out.anyFileFieldish = document.querySelectorAll('[data-automation-id*="kill"]').length;
    if (!input) { out.stage = "no-skills-input"; return out; }
    out.stage = "input-found"; out.selector = usedSel;

    // which React key does this build expose?
    const keys = [];
    for (const k in input) {
      if (k.startsWith("__react")) keys.push(k.split("$")[0]);
    }
    out.reactKeys = [...new Set(keys)];
    out.hasHandlers = false;
    for (const k in input) {
      if (k.startsWith("__reactProps") || k.startsWith("__reactEventHandlers")) {
        const v = input[k];
        out.hasHandlers = !!(v && (v.onChange || v.onInput));
        break;
      }
    }
    // Scope exactly like the filler does, so the diagnosis reflects what the filler will see.
    const container = input.closest('[data-automation-id="formField-skills"]')
                   || input.closest('[data-automation-id="multiSelectContainer"]')
                   || input.parentElement || document;
    const ownedList = () => {
      const id = input.getAttribute("aria-controls") || input.getAttribute("aria-owns");
      return id ? document.getElementById(id) : null;
    };
    const EMPTY_RX = /^(no items|no results|no matches|nothing found|loading)\b/i;
    const optionNodes = (keepEmpty) => {
      const own = ownedList();
      const root = own || document;
      return [...root.querySelectorAll(OPT_SEL)].filter((o) => {
        if (!vis(o)) return false;
        if (!keepEmpty && EMPTY_RX.test((o.textContent || "").trim())) return false;
        if (own) return true;
        const ff = o.closest('[data-automation-id^="formField-"]');
        return !ff || ff === container;
      });
    };
    out.chipsBefore = container.querySelectorAll(CHIP_SEL).length;
    out.chipsPageWide = document.querySelectorAll(CHIP_SEL).length;
    out.ariaControls = input.getAttribute("aria-controls") || input.getAttribute("aria-owns") || "(none)";
    const baseline = new Set(optionNodes(true));
    out.optionsBefore = baseline.size;

    // type through the native setter and see whether the async search actually fires
    try { input.focus(); input.click(); } catch (e) {}
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter ? setter.call(input, skill) : (input.value = skill);
    for (const k in input) {
      if (k.startsWith("__reactProps") || k.startsWith("__reactEventHandlers")) {
        try { input[k].onChange && input[k].onChange({ target: input, currentTarget: input, preventDefault() {}, stopPropagation() {} }); } catch (e) { out.onChangeThrew = String(e).slice(0, 60); }
        break;
      }
    }
    input.dispatchEvent(new Event("input", { bubbles: true }));

    let opts = [], shown = [];
    for (let t = 0; t < 30; t++) {
      shown = optionNodes(true).filter((o) => !baseline.has(o));    // everything the box drew
      opts = shown.filter((o) => !EMPTY_RX.test((o.textContent || "").trim()));  // real matches
      if (opts.length) break;
      if (shown.length && t > 12) break;                            // it answered: empty state
      await sleep(100);
    }
    out.optionsAppeared = opts.length;
    out.emptyState = shown.length > 0 && opts.length === 0;
    out.optionSample = shown.slice(0, 5).map((o) => (o.textContent || "").trim().slice(0, 40));
    out.stage = opts.length ? "options-rendered" : (out.emptyState ? "empty-state" : "no-options");
    // leave the box as we found it — this is a probe, not a fill
    setter ? setter.call(input, "") : (input.value = "");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return out;
  }

  async function diagnose(btn) {
    const oldTxt = btn.textContent; btn.disabled = true; btn.textContent = "Probing…";
    try {
      const tab = await activeTab();
      const host = hostOf(tab && tab.url);
      if (!WD_HOSTS.test(host)) { setSt(`Not a Workday page (${host || "no tab"}).`, "err"); return; }
      const { skills } = await skillsForActiveJob(host);
      const probe = skills[0] || "Python";
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true }, world: "MAIN",
        func: pageDiagnoseSkill, args: [probe],
      });
      const all = (results || []).map((r) => r && r.result).filter(Boolean);
      const r = all.find((x) => x.stage !== "no-skills-input") || all[0];
      if (!r) { setSt("Couldn't inject into the page at all.", "err"); return; }

      const lines = [
        `probe skill: "${probe}"`,
        `frame: ${r.frame} · ${r.url}`,
        `skills input: ${r.stage === "no-skills-input" ? "NOT FOUND" : "found (" + r.selector + ")"}`,
        `elements with a skills-ish automation-id: ${r.anyFileFieldish}`,
        `React keys on the input: ${(r.reactKeys || []).join(", ") || "NONE"}`,
        `React onChange handler reachable: ${r.hasHandlers ? "yes" : "NO"}`,
        `listbox the input points at: ${r.ariaControls}`,
        `options on screen BEFORE typing (ignored): ${r.optionsBefore}`,
        `NEW options after typing: ${r.optionsAppeared}`,
        r.optionSample && r.optionSample.length ? `  → ${r.optionSample.join(" | ")}` : "",
        r.onChangeThrew ? `onChange threw: ${r.onChangeThrew}` : "",
        `skills chips in this widget: ${r.chipsBefore}  (page-wide, all widgets: ${r.chipsPageWide})`,
      ].filter(Boolean);

      const verdict = r.stage === "no-skills-input"
        ? "The Skills field isn't on this page (or is in a frame we can't see). Scroll it into view first."
        : !r.hasHandlers
          ? "React handlers aren't reachable on this build — switch the dropdown to “Trusted typing” and retry."
          : r.emptyState
            ? "The dropdown OPENED but Workday searched nothing — it returned its “No Items.” empty "
              + "state. This tenant runs its skill search off real keystrokes, which React-props "
              + "injection can't produce. Use “Trusted typing”, or leave the dropdown on Auto and "
              + "it will switch by itself."
            : r.optionsAppeared === 0
              ? "Typing fired but the skills box returned nothing at all — switch the dropdown to “Trusted typing” and retry."
              : "The skills widget responds correctly here; the React engine should work.";

      const box = $(wdUi.review || "");
      setSt(verdict, r.stage === "options-rendered" ? "ok" : "err");
      const host2 = box || null;
      const card = el("div", { class: "card" },
        el("div", { class: "k" }, "🔍 Workday skills diagnosis"),
        ...lines.map((t) => el("div", { style: "font-size:11.5px;margin-top:2px;white-space:pre-wrap" }, t)));
      if (host2) { host2.innerHTML = ""; host2.append(card); }
    } catch (e) {
      setSt("Diagnose failed: " + e.message, "err");
    } finally { btn.disabled = false; btn.textContent = oldTxt; }
  }

  function bestFrameResult(results, prefer) {
    const all = (results || []).map((r) => r && r.result).filter(Boolean);
    if (!all.length) return null;
    return all.find(prefer) || all.find((x) => x.found) || all[0];
  }

  // Panel-side driver. Per skill: search each query form, let pickSkillOption choose the row, then
  // click that exact row. Runs in all frames (Workday is sometimes iframed) and uses whichever
  // frame actually has the field. Stop is honoured between every step.
  async function fillSkillsReact(tab, skills, onProgress) {
    const helpersSrc = wdPageHelpers.toString();
    const K = WD_PAGE_CONST;

    const inject = async (func, args) => {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true }, world: "MAIN", func, args,
      });
      return (results || []).map((r) => r && r.result).filter(Boolean);
    };

    let present = false;
    try {
      const probe = await inject(
        (K2, src) => !!new Function("K", "return (" + src + ")(K)")(K2), [K, helpersSrc]);
      present = probe.some(Boolean);
    } catch (e) { return { error: "Couldn't inject into the page (" + e.message + ")." }; }
    if (!present) return { found: false, added: 0, total: skills.length };

    let added = 0, already = 0, stopped = false;
    const missed = [], substituted = [];

    for (const skill of skills) {
      if (stopRequested) { stopped = true; break; }
      let tries = [];
      try {
        tries = await inject(pageTryAddSkill,
          [K, queriesForSkill(skill), skill, helpersSrc, fillSpeedMult]);
      } catch (e) {}
      const r = bestFrameResult(tries, (x) => x && x.added)
        || bestFrameResult(tries, (x) => x && x.found);
      if (r && r.added) {
        added++;
        if (r.matched && coreTerm(r.matched) !== coreTerm(skill)) {
          substituted.push({ from: skill, to: r.matched, via: r.query || skill });
        }
        rememberWorkdayLabel(skill, r.matched, fillHost);
      } else if (!stopped) {
        missed.push(skill);
      }
      if (onProgress) onProgress(added);
      await sleep(BETWEEN_SKILLS_MS);
    }
    return { found: true, added, already, missed, substituted, total: skills.length, stopped };
  }

  // ---- panel side: gather skills, confirm it's Workday, run ----
  async function activeTab() {
    const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
    return t;
  }
  function hostOf(url) { try { return new URL(url).hostname; } catch (e) { return ""; } }

  // Which tracked application does this Workday tab belong to? Exact URL match → same tenant host
  // (most recent) → most recently generated résumé overall. So a tab whose JD was never read still
  // gets the latest résumé's skills/work (never the un-ordered profile dump).
  async function appForActiveTab(host) {
    let jobs = {};
    try { jobs = await getJobs(); } catch (e) { return null; }
    const withResume = Object.values(jobs).filter((j) => j.resume_id);
    if (typeof currentJobId !== "undefined" && currentJobId
        && jobs[currentJobId] && jobs[currentJobId].resume_id) return jobs[currentJobId].resume_id;
    const byHost = withResume
      .filter((j) => j.host && host && j.host === host)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    if (byHost.length) return byHost[0].resume_id;
    const recent = withResume.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return recent.length ? recent[0].resume_id : null;
  }

  // Workday fill uses WD_FILL_SKILLS above — intentionally separate from the résumé list.
  async function skillsForActiveJob(_host) {
    return { skills: WD_FILL_SKILLS.slice(), label: "Workday fill list" };
  }

  // These fills are offered from BOTH the My Info card and the Ask card, so the status lines,
  // the mode dropdown and the Stop button all have to resolve to whichever card started the run.
  const WD_UIS = {
    home: { skills: "homeStatus", stop: null },
    myinfo: { skills: "wdSkillsStatus", stop: "wdSkillsStopBtn" },
    ask: { skills: "askWdSkillsStatus", stop: "askWdSkillsStopBtn" },
  };
  let wdUi = WD_UIS.myinfo;

  function setSt(msg, cls = "") {
    const s = $(wdUi.skills); if (!s) return;
    s.textContent = msg;
    s.className = (wdUi.skills === "homeStatus" ? "home-status " : "status ") + cls;
  }

  // Clear any leftover armed session before filling (legacy; arming is retired).
  async function disarmBeforeFill(tab) {
    try {
      const st = await chrome.runtime.sendMessage({ type: "pickerState", tabId: tab.id });
      if (!(st && st.armed)) return false;
      await chrome.runtime.sendMessage({ type: "disarmPicker", tabId: tab.id });
      await sleep(250);
      return true;
    } catch (e) { return false; }
  }

  async function getRememberedEngine(host) {
    try {
      const r = await chrome.storage.local.get(HOST_ENGINE_KEY);
      return (r[HOST_ENGINE_KEY] || {})[host] || null;
    } catch (e) { return null; }
  }

  async function rememberEngine(host, engine) {
    if (!host || !engine) return;
    try {
      const r = await chrome.storage.local.get(HOST_ENGINE_KEY);
      const map = r[HOST_ENGINE_KEY] || {};
      map[host] = engine;
      await chrome.storage.local.set({ [HOST_ENGINE_KEY]: map });
    } catch (e) {}
  }

  async function forgetEngine(host) {
    try {
      const r = await chrome.storage.local.get(HOST_ENGINE_KEY);
      const map = r[HOST_ENGINE_KEY] || {};
      delete map[host];
      await chrome.storage.local.set({ [HOST_ENGINE_KEY]: map });
    } catch (e) {}
  }

  function probeOk(r) {
    return !!(r && r.found && !r.error && (r.added > 0 || r.already > 0));
  }

  function mergeSkillRuns(first, rest, total) {
    return {
      found: !!(first.found || rest.found),
      added: (first.added || 0) + (rest.added || 0),
      already: (first.already || 0) + (rest.already || 0),
      missed: [...(first.missed || []), ...(rest.missed || [])],
      substituted: [...(first.substituted || []), ...(rest.substituted || [])],
      sawNoRows: (first.sawNoRows || 0) + (rest.sawNoRows || 0),
      typeFailures: (first.typeFailures || 0) + (rest.typeFailures || 0),
      total,
      stopped: !!(first.stopped || rest.stopped),
    };
  }

  async function runWithEngine(engine, tab, skills, onProgress, freeText) {
    if (engine === "tab") return fillSkillsTab(tab, skills, onProgress);
    if (engine === "react") return fillSkillsReact(tab, skills, onProgress);
    if (engine === "freetext") return fillViaDebugger(tab, skills, onProgress, true);
    return fillViaDebugger(tab, skills, onProgress, !!freeText);
  }

  async function autoFillSkills(tab, skills, onProgress, host) {
    const remembered = await getRememberedEngine(host);
    if (remembered && ENGINE_LABELS[remembered]) {
      setSt(`Using remembered “${ENGINE_LABELS[remembered]}” method for ${host}…`);
      const r = await runWithEngine(remembered, tab, skills, onProgress);
      if (probeOk(r) || (r.added || 0) + (r.already || 0) > 0) {
        r.usedEngine = remembered;
        r.remembered = true;
        return r;
      }
      await forgetEngine(host);
      setSt(`Remembered method didn't work on this page — trying others…`);
    }

    const tryOrder = ["tab", "react", "cdp"];
    for (const eng of tryOrder) {
      if (stopRequested) break;
      setSt(`Trying “${ENGINE_LABELS[eng]}” on “${skills[0]}”…`);
      const probe = await runWithEngine(eng, tab, skills.slice(0, 1), () => {});
      if (!probeOk(probe)) continue;
      await rememberEngine(host, eng);
      if (skills.length === 1) {
        return { ...probe, usedEngine: eng, viaFallback: eng !== "tab", total: 1 };
      }
      await sleep(BETWEEN_SKILLS_MS);
      const base = (probe.added || 0) + (probe.already || 0);
      let rest;
      if (eng === "react") {
        rest = await fillSkillsReact(tab, skills.slice(1), (a) => onProgress(base + a));
      } else if (eng === "tab") {
        rest = await fillSkillsTab(tab, skills.slice(1), (n, skill, res) => onProgress(n + base, skill, res));
      } else {
        rest = await fillViaDebugger(tab, skills.slice(1), (a, skill, res) => onProgress(a + base, skill, res), false);
      }
      const r = mergeSkillRuns(probe, rest, skills.length);
      r.usedEngine = eng;
      r.viaFallback = eng !== "tab";
      return r;
    }
    return { found: false, added: 0, already: 0, missed: skills, total: skills.length };
  }

  async function run(btn, from) {
    if (from) wdUi = WD_UIS[from] || wdUi;
    stopRequested = false;
    btn.disabled = true;
    const stopBtn = $(wdUi.stop);
    if (stopBtn) stopBtn.disabled = false;
    setSt("Starting skills fill…");

    const tab = await activeTab();
    const host = hostOf(tab && tab.url);
    if (!WD_HOSTS.test(host)) {
      setSt(`This isn't a Workday page (${host || "no tab"}). Open the Workday application first.`, "err");
      btn.disabled = false;
      if (stopBtn) stopBtn.disabled = true;
      return;
    }

    const [, , job] = await Promise.all([
      disarmBeforeFill(tab),
      refreshFillSpeed(),
      skillsForActiveJob(host),
    ]);
    const { skills, label } = job;
    if (!skills.length) {
      setSt("Workday fill list is empty — edit WD_FILL_SKILLS in workday_skills_v2.js.", "err");
      btn.disabled = false;
      if (stopBtn) stopBtn.disabled = true;
      return;
    }
    fillHost = host;
    // Hints help search matching but aren't required to start — local fallbacks exist.
    const resolveP = loadResolvedQueries(skills, host);
    const modeSel = $(wdUi.mode);
    const engine = (modeSel && modeSel.value) || DEFAULT_ENGINE;
    const needsBanner = engine === "cdp" || engine === "freetext";
    const banner = needsBanner ? ' Chrome will show a "debugging" banner while it types.' : "";
    setSt(`Filling ${skills.length} skills (${label})… leave this tab in front.${banner}`);
    try {
      await Promise.race([resolveP, sleep(50)]);
      const prog = (n, skill, res) => {
        const detail = skill
          ? ` — last: ${skill}${res && res.added ? " ✓" : res && res.already ? " (already)" : res && res.sawRows === 0 ? " (no options)" : " ✗"}`
          : "";
        setSt(`Filling skills… (${n}/${skills.length}) ${label}${detail}`);
      };
      let r;
      if (engine === "auto") {
        r = await autoFillSkills(tab, skills, prog, host);
      } else {
        r = await runWithEngine(engine, tab, skills, prog, engine === "freetext");
        if (probeOk(r) || (r.added || 0) + (r.already || 0) > 0) {
          await rememberEngine(host, engine);
          r.usedEngine = engine;
        }
      }
      if (r.error) setSt(r.error, "err");
      else if (!r.found) setSt("Couldn't find the Workday Skills field on this page. Scroll to it, then retry.", "err");
      else if (r.stopped) setSt(`Stopped — added ${r.added} of ${r.total}. Add the rest by hand or run again.`, "");
      else {
        const dup = r.already ? `, ${r.already} already there` : "";
        const engNote = r.usedEngine
          ? (r.remembered ? ` (${ENGINE_LABELS[r.usedEngine]}, remembered for ${host})`
            : r.viaFallback ? ` (switched to ${ENGINE_LABELS[r.usedEngine]}; saved for ${host})`
            : ` (${ENGINE_LABELS[r.usedEngine]}; saved for ${host})`)
          : "";
        const subs = (r.substituted || []).length
          ? " Matched under a different name: " +
            r.substituted.map((x) => `${x.from} → ${x.to}`).slice(0, 4).join(", ") + "."
          : "";
        const miss = (r.missed || []).length
          ? ` Not in Workday's skill list, so left out: ${r.missed.slice(0, 6).join(", ")}` +
            ((r.missed.length > 6) ? ` +${r.missed.length - 6} more.` : ".")
          : "";
        if (r.typeFailures) {
          setSt(`Couldn't type into the skills box (${r.typeFailures} attempts). Scroll the Skills `
                + `field fully into view, click it once yourself, then run again.`, "err");
          return;
        }
        const hint = (r.sawNoRows && r.sawNoRows >= Math.max(2, r.total - r.added))
          ? " This field never returned a list — the tenant may need free-text mode."
          : "";
        setSt(`Added ${r.added}/${r.total} skills${dup}.${engNote}${subs}${miss}${hint}`,
              (r.missed || []).length ? "" : "ok");
      }
    } catch (e) {
      setSt("Fill failed: " + e.message, "err");
    } finally { btn.disabled = false; if (stopBtn) stopBtn.disabled = true; }
  }

  function stop() {
    stopRequested = true;
    setSt("Stopping after the current skill…");
  }

  const WD_CARDS = [
    { from: "home", skills: "homeWdSkillsBtn", stop: null },
    { from: "myinfo", skills: "wdSkillsBtn", stop: "wdSkillsStopBtn" },
    { from: "ask", skills: "askWdSkillsBtn", stop: "askWdSkillsStopBtn" },
  ];

  function wire() {
    for (const c of WD_CARDS) {
      const btn = $(c.skills);
      if (!btn || btn.dataset.wdSkillsWired) continue;
      btn.dataset.wdSkillsWired = "1";
      btn.addEventListener("click", () => run(btn, c.from));
      const stopBtn = $(c.stop);
      if (stopBtn && !stopBtn.dataset.wdSkillsWired) {
        stopBtn.dataset.wdSkillsWired = "1";
        stopBtn.addEventListener("click", stop);
      }
    }
  }

  document.addEventListener("rr-tab-shown", (e) => {
    if (e.detail.tab === "home" || e.detail.tab === "myinfo" || e.detail.tab === "ask") wire();
  });
  wire();
})();
