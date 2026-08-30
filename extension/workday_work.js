// Workday work-experience filler (CDP trusted input). Skills live in workday_skills_v2.js.
(() => {
  const WD_HOSTS = /(^|\.)(myworkdayjobs|myworkdaysite|myworkday|workday)\.com$/i;
  const sleep = (ms) => new Promise((r) => setTimeout(r,
    typeof window.wdDelay === "function" ? window.wdDelay(ms) : ms));

  const WD_UIS = {
    home: { work: "homeStatus", dates: null },
    myinfo: { work: "wdWorkStatus", dates: "wdDateBox" },
    ask: { work: "askWdWorkStatus", dates: "askWdDateBox" },
  };
  let wdUi = WD_UIS.myinfo;

  async function activeTab() {
    const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
    return t;
  }
  function hostOf(url) { try { return new URL(url).hostname; } catch (e) { return ""; } }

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

  async function disarmBeforeFill(tab) {
    try {
      const st = await chrome.runtime.sendMessage({ type: "pickerState", tabId: tab.id });
      if (!(st && st.armed)) return false;
      await chrome.runtime.sendMessage({ type: "disarmPicker", tabId: tab.id });
      await sleep(250);
      return true;
    } catch (e) { return false; }
  }

// ==================== Workday WORK EXPERIENCE filler (trusted CDP input) ====================
const WD_MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function parseMonthYear(str) {
  if (!str) return { month: "", year: "" };
  const s = String(str).toLowerCase();
  let month = "", year = "";
  const yr = s.match(/(?:19|20)\d{2}/); if (yr) year = yr[0];
  for (const k in WD_MONTHS) { if (s.includes(k)) { month = String(WD_MONTHS[k]).padStart(2, "0"); break; } }
  const mm = s.match(/\b(\d{1,2})[\/\-](\d{4})\b/); if (mm) { month = String(+mm[1]).padStart(2, "0"); year = mm[2]; }
  return { month, year };
}

// Helpers injected into every Runtime.evaluate: visibility test + work-card roots.
const WORK_HELPERS = `
  const vis = (el) => { if(!el||el.disabled||el.readOnly)return false; const s=getComputedStyle(el); if(s.display==='none'||s.visibility==='hidden'||s.opacity==='0')return false; const r=el.getBoundingClientRect(); return r.width>1&&r.height>1; };
  const cardRoots = () => { const roots=[],seen=new Set(); for(const t of document.querySelectorAll('[data-automation-id="formField-jobTitle"]')){ if(!vis(t))continue; let best=t; for(let node=t.parentElement,d=0;node&&d<14;d++,node=node.parentElement){ const ts=[...node.querySelectorAll('[data-automation-id="formField-jobTitle"]')].filter(vis); if(ts.length===1)best=node;} if(!seen.has(best)){seen.add(best);roots.push(best);} } return roots; };

  // ---- date segments ------------------------------------------------------------------
  // Workday renders From/To as a row of role="spinbutton" inputs (Month / Day / Year), NOT as
  // ordinary text inputs. They are found by aria-label, the way berellevy/job_app_filler finds
  // them, with the data-automation-id form kept as a fallback for older tenants.
  const RP = (el) => { for (const k in el) { if (k.indexOf('__reactProps')===0 || k.indexOf('__reactEventHandlers')===0) return el[k]; } return null; };
  const ARROW = { ArrowUp: 38, ArrowDown: 40 };
  const arrowKey = (el, name) => el.dispatchEvent(new KeyboardEvent('keydown',
    { key: name, code: name, keyCode: ARROW[name], which: ARROW[name], bubbles: true, cancelable: true }));

  // Every date form-field in a card (a formField-* that owns a Year segment), innermost only.
  const dateFieldsIn = (card) => {
    const all = [...card.querySelectorAll('[data-automation-id^="formField-"]')].filter((f) =>
      f.querySelector('input[aria-label="Year"],[data-automation-id="dateSectionYear-input"]'));
    return all.filter((f) => !all.some((g) => g !== f && f.contains(g)));
  };
  // start vs end, from the automation-id first, then the visible label ("From" / "To").
  const dateKind = (f) => {
    const id = (f.getAttribute('data-automation-id') || '').toLowerCase();
    if (/start|from/.test(id)) return 'start';
    if (/end|thru|through|\\bto\\b/.test(id)) return 'end';
    const lb = f.querySelector('label,legend,[id$="-label"]');
    const l = ((f.getAttribute('aria-label') || '') + ' ' + ((lb && lb.textContent) || '')).toLowerCase();
    if (/start|from/.test(l)) return 'start';
    if (/end|thru|through|present|\\bto\\b/.test(l)) return 'end';
    return '';
  };
  // Labelled match wins; otherwise fall back to DOM order (From comes before To).
  const pickDate = (card, kind) => {
    const fs = dateFieldsIn(card);
    return fs.find((f) => dateKind(f) === kind) || (kind === 'start' ? fs[0] : fs[1]) || null;
  };
  const seg = (f, label) => (f ? f.querySelector('input[aria-label="' + label + '"]')
    || f.querySelector('[data-automation-id="dateSection' + label + '-input"]') : null);

  // One attempt at putting the wanted number into one segment. Strategies are tried by the PANEL, one per
  // call, so React has a real turn of the event loop to commit before we re-read the value.
  //
  //   arrowUp / arrowDown — seed the raw value one step off the target and let Workday's OWN
  //     spinbutton handler do the step. That handler is what runs React's state update, so the
  //     value sticks; writing the number in directly does not. (job_app_filler's trick.)
  //   reactKeyDown — call the input's React onKeyDown by hand, for builds that don't listen to
  //     dispatched keyboard events at all.
  //   nativeSetter — last DOM resort: native value setter (bypasses React's value tracker) plus
  //     input/change/blur.
  const segAction = (inp, want, strat) => {
    const n = parseInt(want, 10);
    const cur = () => { const v = parseInt(inp.value, 10); return isNaN(v) ? null : v; };
    const done = (s) => ({ value: inp.value, match: cur() === n, strat: s });
    if (strat === 'read' || cur() === n) return done(strat);
    inp.scrollIntoView({ block: 'center' });
    try { inp.focus(); } catch (e) {}
    if (strat === 'arrowUp' || strat === 'arrowDown') {
      const up = strat === 'arrowUp';
      inp.value = String(up ? n - 1 : n + 1);
      arrowKey(inp, up ? 'ArrowUp' : 'ArrowDown');
      try { inp.click(); } catch (e) {}
      return done(strat);
    }
    const p = RP(inp);
    if (strat === 'reactKeyDown') {
      if (!p || typeof p.onKeyDown !== 'function') return { value: inp.value, match: false, skipped: true };
      const stub = { value: String(n - 1), setSelectionRange: () => {} };
      try {
        p.onKeyDown({ nativeEvent: { key: 'Up', setSelectionRange: () => {} },
          preventDefault: () => {}, stopPropagation: () => {}, currentTarget: stub, target: stub });
        inp.click();
      } catch (e) { return { value: inp.value, match: false, threw: String(e).slice(0, 60) }; }
      return done(strat);
    }
    if (strat === 'nativeSetter') {
      const S = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      S.call(inp, String(n));
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      for (const h of ['onChange', 'onBlur']) {
        if (p && typeof p[h] === 'function') { try { p[h]({ target: inp, currentTarget: inp }); } catch (e) {} }
      }
      return done(strat);
    }
    return done(strat);
  };
`;

async function fillWorkViaDebugger(tab, entries) {
  const target = { tabId: tab.id };
  const acq = await rrCdpAcquire(tab.id);
  if (!acq.ok) return { error: "Couldn't attach. " + acq.error };
  const cmd = (m, p) => chrome.debugger.sendCommand(target, m, p || {});
  const evalV = async (body) => {
    const res = await cmd("Runtime.evaluate", { expression: `(()=>{${WORK_HELPERS}${body}})()`, returnByValue: true });
    return res && res.result && res.result.value;
  };
  const clickXY = async (x, y) => {
    await cmd("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
    await cmd("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
  };
  // center coords of a field within card i (scrolls it into view); {ok:false} if missing
  const rectOf = (i, sel) => evalV(`const c=cardRoots()[${i}]; if(!c)return{ok:false}; const el=c.querySelector(${JSON.stringify(sel)}); if(!el||!vis(el))return{ok:false}; el.scrollIntoView({block:'center'}); const r=el.getBoundingClientRect(); return {ok:true,x:r.left+r.width/2,y:r.top+r.height/2};`);
  const typeInto = async (i, sel, value) => {
    if (value === undefined || value === null || value === "") return;
    const r = await rectOf(i, sel);
    if (!r || !r.ok) return;
    await clickXY(r.x, r.y); await sleep(90);
    await cmd("Input.insertText", { text: String(value) });
    await sleep(70);
  };
  // Workday date segments are role="spinbutton" inputs — they IGNORE Input.insertText and only
  // update on real digit key events, so type them one digit at a time.
  const keyChar = async (ch) => {
    const vk = ch.charCodeAt(0);            // "0".."9" → 48..57, the right virtual key code
    const code = "Digit" + ch;
    await cmd("Input.dispatchKeyEvent", { type: "keyDown", key: ch, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, text: ch });
    await cmd("Input.dispatchKeyEvent", { type: "keyUp", key: ch, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, text: ch });
  };
  const typeDigits = async (i, sel, digits) => {
    if (!digits) return;
    const r = await rectOf(i, sel);
    if (!r || !r.ok) return;
    await clickXY(r.x, r.y); await sleep(90);
    for (const ch of String(digits)) { await keyChar(ch); await sleep(70); }
  };

  // ---- dates ---------------------------------------------------------------------------
  // Every strategy is verified by reading the segment back, because the failure mode here is
  // silent: Workday's spinbuttons swallow input they don't like and just keep showing MM/YYYY.
  // Strategies run one per round trip so React gets to commit before we check.
  const DATE_STRATS = ["arrowUp", "arrowDown", "reactKeyDown", "nativeSetter"];
  const segExpr = (i, kind, label, want, strat) =>
    `const c=cardRoots()[${i}]; if(!c)return{missing:'card'};`
    + `const f=pickDate(c,${JSON.stringify(kind)}); if(!f)return{missing:'field'};`
    + `const inp=seg(f,${JSON.stringify(label)}); if(!inp)return{missing:'segment'};`
    + `return segAction(inp,${JSON.stringify(String(want))},${JSON.stringify(strat)});`;

  // Fill ONE segment (Month / Day / Year) of one date. Returns "ok" | "missing" | "stuck".
  const fillSeg = async (i, kind, label, want) => {
    if (!want) return "skip";
    const first = await evalV(segExpr(i, kind, label, want, "read"));
    if (!first) return "missing";
    if (first.missing) return "missing";
    if (first.match) return "ok";
    for (const strat of DATE_STRATS) {
      const r = await evalV(segExpr(i, kind, label, want, strat));
      if (r && r.missing) return "missing";
      await sleep(170);
      const v = await evalV(segExpr(i, kind, label, want, "read"));
      if (v && v.match) return "ok";
    }
    // Last resort: trusted keystrokes through the debugger, aimed at the same segment.
    const rect = await evalV(
      `const c=cardRoots()[${i}]; if(!c)return{ok:false};`
      + `const f=pickDate(c,${JSON.stringify(kind)}); if(!f)return{ok:false};`
      + `const inp=seg(f,${JSON.stringify(label)}); if(!inp)return{ok:false};`
      + `inp.scrollIntoView({block:'center'}); const r=inp.getBoundingClientRect();`
      + `return {ok:r.width>0&&r.height>0,x:r.left+r.width/2,y:r.top+r.height/2};`);
    if (rect && rect.ok) {
      await clickXY(rect.x, rect.y); await sleep(120);
      for (const ch of String(want)) { await keyChar(ch); await sleep(80); }
      await sleep(200);
      const v = await evalV(segExpr(i, kind, label, want, "read"));
      if (v && v.match) return "ok";
    }
    return "stuck";
  };

  // Fill a whole From/To date. Day is only filled when the tenant asks for one: 1st for a start
  // date, last of the month for an end date, so the range still reads as the right months.
  const lastDay = (m, y) => new Date(+y, +m, 0).getDate();
  const fillDate = async (i, kind, my) => {
    const notes = [];
    if (!my.month && !my.year) return { ok: 0, tried: 0, notes: [`${kind}: no date on file`] };
    const hasDay = await evalV(
      `const c=cardRoots()[${i}]; if(!c)return false;`
      + `const f=pickDate(c,${JSON.stringify(kind)}); return !!seg(f,'Day');`);
    const parts = [["Month", my.month]];
    if (hasDay && my.month && my.year) {
      parts.push(["Day", kind === "end" ? lastDay(my.month, my.year) : 1]);
    }
    parts.push(["Year", my.year]);
    let ok = 0, tried = 0;
    for (const [label, want] of parts) {
      if (!want) { notes.push(`${kind} ${label.toLowerCase()}: nothing to fill`); continue; }
      tried++;
      const r = await fillSeg(i, kind, label, want);
      if (r === "ok") ok++;
      else notes.push(`${kind} ${label.toLowerCase()}: ${r === "missing" ? "field not on the form" : "wouldn't take " + want}`);
    }
    return { ok, tried, notes };
  };

  // What the date widgets actually look like on THIS tenant — only read when a fill fails, so
  // there is something concrete to go on instead of "it didn't work".
  const probeDates = (i) => evalV(
    `const c=cardRoots()[${i}]; if(!c)return{cards:0};`
    + `const fs=dateFieldsIn(c);`
    + `return {n:fs.length, fields: fs.map((f)=>({`
    + `  id: f.getAttribute('data-automation-id')||'', kind: dateKind(f),`
    + `  label: ((f.querySelector('label,legend,[id$="-label"]')||{}).textContent||'').trim().slice(0,40),`
    + `  segs: [...f.querySelectorAll('input')].map((x)=>({`
    + `    aria: x.getAttribute('aria-label')||'', aid: x.getAttribute('data-automation-id')||'',`
    + `    role: x.getAttribute('role')||'', value: x.value, ro: !!(x.readOnly||x.disabled),`
    + `    w: Math.round(x.getBoundingClientRect().width)}))})),`
    + ` sample: (fs[0]?fs[0].outerHTML:'').slice(0,700)};`);

  let added = 0, found = false;
  try {
    // STEP 1 — add cards until there are enough (start count varies per tenant)
    let have = await evalV("return cardRoots().length;");
    for (let g = 0; have < entries.length && g < entries.length + 3; g++) {
      const b = await evalV(`const btns=[...document.querySelectorAll('[data-automation-id="add-button"]')].filter(vis); let btn=null; if(btns.length<=1)btn=btns[0]||null; else { const heads=[...document.querySelectorAll('h1,h2,h3,h4,h5,h6,[role=heading]')].filter(h=>(h.innerText||'').trim()); const sec=(el)=>{let l='';for(const h of heads){if(el.compareDocumentPosition(h)&Node.DOCUMENT_POSITION_PRECEDING)l=(h.innerText||'').trim();}return l;}; const W=/work experience|work history|employment|professional experience|^experience|positions?/i, NW=/education|school|academic|skills?|certificat|licen|language|referenc|website|social|address|legal name|phone|email/i; for(const b of btns){const s=sec(b);if(W.test(s)&&!NW.test(s)){btn=b;break;}} if(!btn)for(const b of btns){if(!NW.test(sec(b))){btn=b;break;}} if(!btn)btn=btns[0]; } if(!btn)return{ok:false}; btn.scrollIntoView({block:'center'}); const r=btn.getBoundingClientRect(); return {ok:true,x:r.left+r.width/2,y:r.top+r.height/2};`);
      if (!b || !b.ok) break;
      await clickXY(b.x, b.y); await sleep(1000);
      const now = await evalV("return cardRoots().length;");
      if (now <= have) break;
      have = now;
    }
    const cardsN = await evalV("return cardRoots().length;");
    if (!cardsN) return { found: false, filled: 0, total: entries.length };
    found = true;

    const n = Math.min(entries.length, cardsN);
    let filled = 0, dateOk = 0, dateTried = 0;
    const dateNotes = [];
    for (let i = 0; i < n; i++) {
      const e = entries[i];
      await typeInto(i, '[data-automation-id="formField-jobTitle"] input', e.title);
      await typeInto(i, '[data-automation-id="formField-companyName"] input', e.company);
      if (e.location) await typeInto(i, '[data-automation-id="formField-location"] input', e.location);
      // "I currently work here" checkbox — trusted click if not already checked
      if (e.current) {
        const cb = await evalV(`const c=cardRoots()[${i}]; if(!c)return{ok:false}; const f=c.querySelector('[data-automation-id="formField-currentlyWorkHere"],[data-automation-id="formField-iCurrentlyWorkHere"],[data-automation-id*="currentlyWorkHere" i]'); if(!f)return{ok:false}; const inp=f.querySelector('input[type=checkbox]'); const rc=f.querySelector('[role=checkbox]'); const already=inp?inp.checked:(rc?rc.getAttribute('aria-checked')==='true':false); const t=f.querySelector('[data-automation-id="checkbox"],[role=checkbox],label,input[type=checkbox]')||f; t.scrollIntoView({block:'center'}); const r=t.getBoundingClientRect(); return {ok:true,already,x:r.left+r.width/2,y:r.top+r.height/2};`);
        if (cb && cb.ok && !cb.already) { await clickXY(cb.x, cb.y); await sleep(400); }
      }
      // dates — spinbuttons, driven by Workday's own step handler and verified segment by
      // segment (see fillDate). A role is only counted as filled if its dates landed.
      const sr = await fillDate(i, "start", parseMonthYear(e.start_date));
      dateOk += sr.ok; dateTried += sr.tried;
      dateNotes.push(...sr.notes.map((n) => `role ${i + 1} — ${n}`));
      if (!e.current) {
        const er = await fillDate(i, "end", parseMonthYear(e.end_date));
        dateOk += er.ok; dateTried += er.tried;
        dateNotes.push(...er.notes.map((n) => `role ${i + 1} — ${n}`));
      }
      // role description (textarea) — tailored bullets
      await typeInto(i, '[data-automation-id="formField-roleDescription"] textarea', e.description);
      filled++;
    }
    // Only pay for the DOM dump when something actually refused to fill.
    const dateProbe = dateTried && dateOk < dateTried ? await probeDates(0) : null;
    return { found: true, filled, total: entries.length, cards: cardsN,
             dateOk, dateTried, dateNotes, dateProbe };
  } finally {
    await rrCdpRelease(tab.id);
  }
}

async function workForActiveJob(host) {
  const tid = await appForActiveTab(host);
  if (!tid) return { entries: [], label: "" };
  try {
    const r = await fetch(`${API}/tracker/${tid}/work-experience`);
    if (r.ok) {
      const j = await r.json();
      const named = [j.company, j.role].filter(Boolean).join(" — ");
      return { entries: j.entries || [], label: named ? `from your ${named} résumé` : "from this job's résumé" };
    }
  } catch (e) {}
  return { entries: [], label: "" };
}

function setWorkSt(msg, cls = "") {
  const s = $(wdUi.work); if (!s) return;
  s.textContent = msg;
  s.className = (wdUi.work === "homeStatus" ? "home-status " : "status ") + cls;
}

// When a date refuses to fill, print what the widget actually looks like on this tenant. The
// selectors are the whole game here, and this is the only way to see them without the page.
function showDateDiag(r) {
  const box = $(wdUi.dates || "");
  if (!box) return;
  if (!r.dateNotes || !r.dateNotes.length) { box.innerHTML = ""; return; }
  const lines = [...r.dateNotes];
  const p = r.dateProbe;
  if (p) {
    lines.push(`date fields found in role 1: ${p.n}`);
    for (const f of p.fields || []) {
      lines.push(`  ${f.id || "(no automation-id)"} · read as "${f.kind || "?"}" · label "${f.label}"`);
      for (const sg of f.segs || []) {
        lines.push(`      aria="${sg.aria}" aid="${sg.aid}" role="${sg.role}" `
          + `value="${sg.value}" ${sg.ro ? "READONLY " : ""}w=${sg.w}`);
      }
    }
    if (p.sample) lines.push("markup: " + p.sample);
  }
  box.innerHTML = "";
  box.append(el("div", { class: "card" },
    el("div", { class: "k" }, "📅 Workday date diagnosis"),
    ...lines.map((t) => el("div",
      { style: "font-size:11.5px;margin-top:2px;white-space:pre-wrap;word-break:break-all" }, t))));
}

async function runWork(btn, from) {
  if (from) wdUi = WD_UIS[from] || wdUi;
  const tab = await activeTab();
  const host = hostOf(tab && tab.url);
  if (!WD_HOSTS.test(host)) {
    setWorkSt(`This isn't a Workday page (${host || "no tab"}). Open the Workday application first.`, "err");
    return;
  }
  await disarmBeforeFill(tab);
  await window.wdLoadAutofillSpeed?.();
  const { entries, label } = await workForActiveJob(host);
  if (!entries.length) { setWorkSt("No work experience — generate a résumé for this job first.", "err"); return; }
  btn.disabled = true;
  setWorkSt(`Filling ${entries.length} work experience(s) ${label}… leave this tab in front; `
    + `Chrome shows a "debugging" banner while it types.`);
  try {
    const r = await fillWorkViaDebugger(tab, entries);
    if (r.error) setWorkSt(r.error, "err");
    else if (!r.found) setWorkSt("Couldn't find the Workday work-experience cards. Scroll to that section, then retry.", "err");
    else {
      const dates = !r.dateTried ? ""
        : r.dateOk === r.dateTried ? ` All ${r.dateOk} date field(s) set.`
        : ` Dates: ${r.dateOk} of ${r.dateTried} set — check the rest by hand.`;
      setWorkSt(`Filled ${r.filled} of ${r.total} role(s).${dates} Check the descriptions, then continue.`
        + (r.total > r.cards ? " (couldn't add enough cards for all)" : ""),
        r.dateTried && r.dateOk < r.dateTried ? "" : "ok");
      showDateDiag(r);
    }
  } catch (e) {
    setWorkSt("Fill failed: " + e.message, "err");
  } finally { btn.disabled = false; }
}


  const WORK_CARDS = [
    { from: "home", work: "homeWdWorkBtn" },
    { from: "myinfo", work: "wdWorkBtn" },
    { from: "ask", work: "askWdWorkBtn" },
  ];

  function wire() {
    for (const c of WORK_CARDS) {
      const btn = $(c.work);
      if (!btn || btn.dataset.wdWork) continue;
      btn.dataset.wdWork = "1";
      btn.addEventListener("click", () => runWork(btn, c.from));
    }
  }

  document.addEventListener("rr-tab-shown", (e) => {
    if (e.detail.tab === "home" || e.detail.tab === "myinfo" || e.detail.tab === "ask") wire();
  });
  wire();
})();
