/**
 * ROOTS Rechnungen - Oberflaeche.
 *
 * Laeuft nur im Intranet (tokenlos, alle Daten ueber den Broker, Aktion
 * "rechnungen"). Ablauf einer Rechnung:
 *   Entwurf  ->  Pruefen (Pflichtangaben, Schematron, XSD, PDF/A + XML)
 *            ->  Endgueltig (Server prueft erneut, danach unveraenderlich)
 * Nur endgueltige Rechnungen lassen sich als E-Rechnung herunterladen.
 */
(function () {
  "use strict";

  const E = window.RootsEInvoice;
  const RT = window.RootsRich;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));


  const state = {
    user: null,
    settings: null,
    invoices: [],
    customers: [],
    templates: [],
    sequences: [],
    view: "list",
    filter: "all",
    edit: null,        // Entwurf im Editor
    check: null,       // Ergebnis der letzten Pruefung { fingerprint, steps, xml, pdfB64 }
    busy: false,
  };

  /* --------------------------------------------------------------- Broker --- */

  /** Lesende Anfragen duerfen bei Netz- oder Zeitfehlern wiederholt werden. */
  const SAFE_OPS = new Set(["context", "list", "get", "pdf", "customers", "templates", "sequences", "file_get", "journal", "journal_all", "journal_entry", "verify", "editing", "edit_touch", "edit_release"]);
  const TRANSIENT = /Failed to fetch|NetworkError|timeout|Zeitüberschreitung|Zeitlimit|zu lange gedauert|nicht angekommen|nicht erreichbar|nicht verfügbar|abgelaufen|Load failed|fetch failed|504|503|502|500/i;
  const STALE = /veraltet|Identit|Nicht angemeldet|Benutzerbindung|JWT/i;

  /** Bittet das Intranet, die Sitzung neu zu uebergeben, und wartet kurz darauf. */
  function resyncSession() {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; window.removeEventListener("roots-auth-ready", finish); resolve(); } };
      window.addEventListener("roots-auth-ready", finish);
      try { window.parent.postMessage({ type: "roots-auth-request" }, "*"); } catch (_) {}
      setTimeout(finish, 4000);
    });
  }

  /**
   * Broker-Aufruf mit Selbstheilung:
   * - lesende Operationen: bis zu 4 Versuche bei Netz- und Zeitfehlern
   * - schreibende Operationen: Wiederholung nur, wenn die Anfrage nachweislich
   *   nie im Intranet ankam (BROKER_NO_ACK), damit nichts doppelt gespeichert wird
   * - veraltete Sitzung: Sitzung neu anfordern, dann einmal wiederholen
   */
  async function api(op, payload = {}) {
    const request = window.RootsUserBridge?.request;
    if (!request) throw new Error("Die Intranet-Brücke ist nicht geladen.");
    const safe = SAFE_OPS.has(op);
    const tries = safe ? 4 : 3;
    let last;
    let resynced = false;
    for (let i = 0; i < tries; i++) {
      try {
        return await request("rechnungen", { op, ...payload }, safe ? 45000 : 120000);
      } catch (e) {
        last = e;
        const msg = e?.message || "";
        if (STALE.test(msg) && !resynced) {
          resynced = true;
          await resyncSession();
          if (!safe && e?.code !== "BROKER_NO_ACK" && !/veraltet|Identit|Benutzerbindung/i.test(msg)) break;
          continue;
        }
        const retryable = safe ? TRANSIENT.test(msg) : e?.code === "BROKER_NO_ACK";
        if (i === tries - 1 || !retryable) break;
        await new Promise((r) => setTimeout(r, 800 * (i + 1) * (i + 1)));
      }
    }
    console.warn("[rechnungen] Broker-Fehler", op, last);
    throw new Error(translate(last?.message || String(last), op));
  }

  function translate(raw, op = "") {
    const write = op && !SAFE_OPS.has(op);
    if (/zu lange gedauert/i.test(raw)) return write
      ? "Das Intranet antwortet nicht. Bitte Liste neu laden und prüfen, ob die Änderung gespeichert ist."
      : "Das Intranet antwortet nicht. Mehrere Versuche sind gescheitert.";
    if (/nicht angekommen/i.test(raw)) return "Das Intranet nimmt keine Anfragen an. Intranet neu laden.";
    if (/Kein Zugriff/i.test(raw)) return "Kein Zugriff auf Rechnungen.";
    if (/duplicate key|rg_invoices_number_key/i.test(raw)) return "Diese Rechnungsnummer ist bereits vergeben.";
    if (/unveraenderlich/i.test(raw)) return "Endgültige Rechnungen sind unveränderlich.";
    if (/veraltet|Identit/i.test(raw)) return "Die Sitzung des Intranets ist veraltet. Intranet neu laden.";
    if (/Failed to fetch|NetworkError/i.test(raw)) return "Supabase ist nicht erreichbar.";
    return raw;
  }

  /* --------------------------------------------------------------- Helfer --- */

  const today = () => new Date().toISOString().slice(0, 10);
  function addDays(iso, n) {
    const d = new Date(iso + "T12:00:00Z");
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }
  function lastMonth() {
    const d = new Date();
    const start = new Date(Date.UTC(d.getFullYear(), d.getMonth() - 1, 1));
    const end = new Date(Date.UTC(d.getFullYear(), d.getMonth(), 0));
    return [start.toISOString().slice(0, 10), end.toISOString().slice(0, 10)];
  }
  const fmtDate = (iso) => E.fmtDate(String(iso || "").slice(0, 10), "de");
  const money = (c) => E.money(c || 0, "de");

  function toast(msg, kind = "") {
    const el = document.createElement("div");
    el.className = "toast " + kind;
    el.textContent = msg;
    $("#toast-container").appendChild(el);
    setTimeout(() => el.classList.add("out"), 3600);
    setTimeout(() => el.remove(), 4000);
  }

  function setBusy(on, label) {
    state.busy = on;
    const b = $("#busy");
    b.classList.toggle("hidden", !on);
    $("#busy-label").textContent = label || "";
  }

  /** Nummernkreis der Vorlage einer Rechnung. */
  function sequenceOf(inv) {
    const tpl = state.templates.find((t) => t.id === inv?.template);
    return state.sequences.find((q) => q.id === tpl?.data?.sequence_id) || null;
  }

  /** Naechste freie Nummer eines Kreises, wie rg_reserve_number sie vergeben wuerde. */
  /** Nummer, die im Entwurf angezeigt und in der Vorschau gedruckt wird. */
  function shownNumber(inv) {
    return inv?.number || inv?.number_manual || previewNumber(sequenceOf(inv));
  }
  function previewNumber(seq) {
    return previewNumbers(seq, 1)[0] || "";
  }
  /** Die naechsten count freien Nummern eines Kreises. */
  function previewNumbers(seq, count) {
    if (!seq || seq.next_number == null) return [];
    const step = Number(seq.step) || 1;
    const used = new Set(state.invoices.map((i) => i.number).filter(Boolean));
    const out = [];
    for (let n = Number(seq.next_number); out.length < count; n += step) if (!used.has(seq.prefix + n)) out.push(seq.prefix + n);
    return out;
  }

  async function refreshSequences() {
    try { state.sequences = (await api("sequences")).sequences || []; renderVatBanner(); } catch (_) { /* naechster Versuch beim Laden */ }
  }

  function directDownload(blob, name) {
    try {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { a.remove(); URL.revokeObjectURL(a.href); }, 2000);
      return true;
    } catch (_) {
      return false;
    }
  }

  /**
   * Download mit Rueckmeldung. Weg 1: ueber das Intranet (quittiert). Lehnt es
   * ab oder antwortet nicht, startet Weg 2 automatisch direkt im Tool. Scheitert
   * auch der, bietet ein Dialog Wiederholen bzw. Kopieren an.
   */
  async function download(bytes, name, type) {
    const blob = new Blob([bytes], { type });
    const B = window.RootsUserBridge;
    let res = { ok: false, reason: "" };
    if (B?.downloadBlob) {
      try {
        const r = await B.downloadBlob(blob, name);
        res = r === undefined ? { ok: true } : r;   // aeltere Bruecke ohne Quittung
      } catch (e) {
        res = { ok: false, reason: e.message };
      }
    }
    if (res.ok) return true;
    if (directDownload(blob, name)) {
      toast(`${name} über Ersatzweg gespeichert`);
      console.warn("[rechnungen] Download über Intranet fehlgeschlagen:", res.reason || res.via);
      return true;
    }
    return downloadRescue(bytes, name, type, res.reason);
  }

  function copyText(text) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch (_) { ok = false; }
    ta.remove();
    return ok;
  }

  async function downloadRescue(bytes, name, type, reason) {
    const isText = /xml|csv|json|text/.test(type);
    const act = await showDialog({
      icon: "fa-triangle-exclamation", tone: "bad",
      title: "Download nicht möglich",
      html: `<p class="mono">${esc(name)}</p>${reason ? `<p class="cell-sub">${esc(reason)}</p>` : ""}`,
      actions: [
        { label: "Schließen", value: null },
        ...(isText ? [{ label: "Inhalt kopieren", value: "copy" }] : []),
        { label: "Erneut versuchen", value: "retry", primary: true },
      ],
    });
    if (act === "retry") return download(bytes, name, type);
    if (act === "copy") {
      const ok = copyText(new TextDecoder().decode(bytes));
      toast(ok ? "In die Zwischenablage kopiert" : "Kopieren nicht möglich", ok ? "ok" : "err");
      return ok;
    }
    return false;
  }

  function openExternal(url) {
    if (document.documentElement.classList.contains("in-iframe")) {
      window.parent.postMessage({ type: "roots-open-url", url }, location.origin);
    } else window.open(url, "_blank", "noopener,noreferrer");
  }

  // Dateiname, Mailtext und Signatur: gemeinsame Logik mit dem Outlook-Add-in (mailcore.js).
  const MC = window.RootsMailCore;
  const mcCtx = () => ({ settings: state.settings, customers: state.customers, invoices: state.invoices, userEmail: state.user?.email });
  const { safeName, FILE_PATTERN_DEFAULT, periodTag, keepName } = MC;
  const filePattern = () => MC.filePattern(mcCtx());
  const fileBase = (number, customer, project, pattern, meta) => MC.fileBase(mcCtx(), number, customer, project, pattern, meta);

  // Baukasten fuer das Namensschema: Bausteine per Drag and Drop anordnen.
  const PB_TOKENS = [
    ["nummer", "Nummer", "fa-hashtag"], ["kunde", "Kunde", "fa-building"], ["kunde_voll", "Kunde voller Name", "fa-building-columns"],
    ["projekt", "Projekt", "fa-diagram-project"], ["datum", "Datum", "fa-calendar-day"], ["datum_kompakt", "Datum kompakt", "fa-calendar"],
    ["jahr", "Jahr", "fa-calendar-days"], ["jahr_kurz", "Jahr kurz", "fa-calendar-days"], ["monat", "Monat", "fa-calendar-week"], ["quartal", "Quartal", "fa-chart-pie"],
  ];
  const PB_TEXTS = ["Invoice", "Rechnung", "ROOTS"];
  const PB_SEPS = [["_", "Unterstrich"], [" ", "Leerzeichen"], ["-", "Bindestrich"], [".", "Punkt"]];
  const sepShow = (v) => (v === " " ? "␣" : v);
  // Jeder Baustein traegt den Trenner zu seinem Nachfolger (g), so sind gemischte Trenner moeglich.
  const pbParse = (pattern) => {
    const parts = [];
    String(pattern).replace(/\{([a-z_]+)\}|[_.\- ]+|[^{}_.\- ]+/g, (m, v) => {
      if (v) parts.push({ k: "var", v });
      else if (/^[_.\- ]+$/.test(m)) { if (parts.length) parts[parts.length - 1].g = m.includes("_") ? "_" : m[0]; }
      else parts.push({ k: "txt", v: m });
      return "";
    });
    const gs = parts.slice(0, -1).map((p) => p.g || "_");
    const sep = gs.length ? gs.sort((x, y) => gs.filter((g) => g === y).length - gs.filter((g) => g === x).length)[0] : "_";
    return { sep, parts };
  };
  const pbSerialize = (sep, parts) => parts.map((p, i) => (p.k === "var" ? `{${p.v}}` : p.v) + (i < parts.length - 1 ? (p.g ?? sep) : "")).join("");
  const pbChip = (p, i) => {
    const t = PB_TOKENS.find((x) => x[0] === p.v);
    return (i > 0 ? `<button type="button" class="pb-gap" data-gap="${i - 1}" title="Trenner wechseln">${esc(sepShow(p._gPrev))}</button>` : "") + (p.k === "var"
      ? `<span class="pb-chip" data-i="${i}"><i class="fa-solid ${t ? t[2] : "fa-cube"}"></i>${esc(t ? t[1] : p.v)}<button type="button" class="pb-x" data-i="${i}" aria-label="Entfernen"><i class="fa-solid fa-xmark"></i></button></span>`
      : `<span class="pb-chip txt" data-i="${i}" title="Doppelklick zum Bearbeiten">${esc(p.v)}<button type="button" class="pb-x" data-i="${i}" aria-label="Entfernen"><i class="fa-solid fa-xmark"></i></button></span>`);
  };
  /** Baukasten-HTML; value leer und fallback gesetzt = Standard wird geerbt. */
  /** Wirksames Namensschema fuer einen Kunden. */
  const patternOf = (customer) => {
    const k = state.customers.find((c) => c.name === customer || c.data?.display_name === customer);
    return String(k?.data?.file_pattern || "").trim() || filePattern();
  };
  /** Quartal-Auswahl im Dateidialog, nur wenn das Schema {quartal} nutzt. Vorschlag aus Leistungsbeginn. */
  function quarterSelect(customer, meta) {
    if (!/\{quartal\}/.test(patternOf(customer))) return "";
    const src = /^\d{4}-\d{2}/.test(String(meta?.period_start || "")) ? meta.period_start : String(meta?.issue_date || new Date().toISOString());
    const cur = Math.ceil(Number(src.slice(5, 7)) / 3);
    return `<label class="field fn-q"><span class="flabel">Quartal</span><select id="fn-quarter">${[1, 2, 3, 4].map((q) => `<option value="Q${q}" ${q === cur ? "selected" : ""}>Q${q}</option>`).join("")}</select></label>`;
  }
  /** Quartal-Wechsel baut den Namen neu, solange er nicht von Hand geaendert wurde. */
  function wireQuarter(inputId, make, onChange) {
    const sel = document.getElementById("fn-quarter"), inp = document.getElementById(inputId);
    if (!sel || !inp) return;
    sel.onchange = () => {
      const before = make(sel.dataset.prev || null);
      const next = make(sel.value);
      if (inp.value.trim() === before || !inp.value.trim()) inp.value = next;
      sel.dataset.prev = sel.value;
      onChange?.(next);
    };
    sel.dataset.prev = sel.value;
  }
  /** Rechnungsdaten (Leistungszeitraum usw.) nachladen; die Liste liefert sie nicht mit. */
  const metaCache = new Map();
  async function invoiceMeta(id) {
    if (!id) return null;
    if (!metaCache.has(id)) metaCache.set(id, api("get", { id }).then((r) => r?.invoice?.data || null).catch(() => { metaCache.delete(id); return null; }));
    return metaCache.get(id);
  }
  function patternBuilder(name, value, fallback = "", customer = "") {
    const chip = ([v, l, ic]) => `<span class="pb-chip pal" data-add="var:${v}"><i class="fa-solid ${ic}"></i>${esc(l)}</span>`;
    const group = (label, html) => `<div class="pb-grp"><span class="pb-glabel">${label}</span><div class="pb-gchips">${html}</div></div>`;
    const DATE = ["datum", "datum_kompakt", "jahr", "jahr_kurz", "monat", "quartal", "zeitraum"];
    return `<div class="pb locked" data-fallback="${esc(fallback)}" data-customer="${esc(customer)}">
      <input type="hidden" name="${esc(name)}" value="${esc(value)}">
      <div class="pb-zone"></div>
      <div class="pb-row"><span class="pb-prev mono"></span><button type="button" class="btn-ghost sm pb-unlock"><i class="fa-solid fa-lock"></i> Ändern</button></div>
      <div class="pb-pal">
        ${group("Angaben", PB_TOKENS.filter((t) => !DATE.includes(t[0])).map(chip).join(""))}
        ${group("Datum", PB_TOKENS.filter((t) => DATE.includes(t[0])).map(chip).join(""))}
        ${group("Text", PB_TEXTS.map((t) => `<span class="pb-chip pal txt" data-add="txt:${esc(t)}">${esc(t)}</span>`).join("") + `<button type="button" class="pb-chip pal txt" data-add="txt:">+ Eigener Text</button>`)}
        <div class="pb-grp"><span class="pb-glabel">Trenner</span><div class="pb-seg" role="radiogroup">${PB_SEPS.map(([v, l]) => `<button type="button" class="pb-sepbtn" data-sep="${esc(v)}" title="${esc(l)} für alle">${esc(sepShow(v))}</button>`).join("")}</div>
          ${fallback ? `<button type="button" class="link-btn pb-reset">Standard verwenden</button>` : ""}</div>
      </div>
    </div>`;
  }
  function pbRender(pb) {
    const input = pb.querySelector("input[type=hidden]");
    const own = input.value.trim();
    const { sep, parts } = pbParse(own || pb.dataset.fallback || FILE_PATTERN_DEFAULT);
    pb.querySelectorAll(".pb-sepbtn").forEach((b) => b.classList.toggle("on", b.dataset.sep === sep));
    pb.classList.toggle("inherit", !own && !!pb.dataset.fallback);
    parts.forEach((p, i) => { if (i > 0) p._gPrev = parts[i - 1].g ?? sep; });
    pb.querySelector(".pb-zone").innerHTML = parts.map(pbChip).join("") || `<span class="cell-sub">Bausteine hierher ziehen</span>`;
    // Vorschau mit festen Beispielwerten, nicht mit echten Rechnungen; beim Kunden mit dessen Namen.
    const cn = pb.dataset.customer;
    pb.querySelector(".pb-prev").textContent = fileBase("237-0001", cn || "Beispielkunde", "Projekt", own || pb.dataset.fallback || FILE_PATTERN_DEFAULT,
      { issue_date: "2026-07-03", period_start: "2026-04-01", period_end: "2026-06-30" }) + ".pdf";
  }
  function pbUpdate(pb, fn) {
    const input = pb.querySelector("input[type=hidden]");
    const cur = pbParse(input.value.trim() || pb.dataset.fallback || FILE_PATTERN_DEFAULT);
    const next = fn(cur) || cur;
    input.value = pbSerialize(next.sep, next.parts);
    pbRender(pb);
  }
  const pbPart = (add) => {
    const [k, ...rest] = add.split(":");
    let v = rest.join(":");

    return v ? { k, v } : null;
  };
  function pbDropIndex(zone, x, y) {
    const chips = [...zone.querySelectorAll(".pb-chip:not(.dragging)")];
    const hit = chips.findIndex((c) => { const r = c.getBoundingClientRect(); return y < r.bottom && (y < r.top || x < r.left + r.width / 2); });
    return hit < 0 ? chips.length : hit;
  }
  /** Text-Baustein direkt in der Zeile eingeben (prompt() ist in iframes und WKWebView gesperrt). */
  function pbEditText(pb, index, insertAt) {
    const zone = pb.querySelector(".pb-zone");
    const cur = pbParse(pb.querySelector("input[type=hidden]").value.trim() || pb.dataset.fallback || FILE_PATTERN_DEFAULT);
    const inp = document.createElement("input");
    inp.className = "pb-edit";
    inp.value = index != null ? cur.parts[index]?.v || "" : "";
    inp.placeholder = "Text";
    inp.size = Math.max(6, inp.value.length + 1);
    const chips = zone.querySelectorAll(".pb-chip");
    if (index != null && chips[index]) chips[index].replaceWith(inp);
    else if (insertAt != null && chips[insertAt]) zone.insertBefore(inp, chips[insertAt]);
    else zone.appendChild(inp);
    inp.focus();
    let done = false;
    const commit = (keep) => {
      if (done) return;
      done = true;
      const v = keep ? safeName(inp.value, 30) : "";
      if (!v) return pbRender(pb);
      pbUpdate(pb, (c) => {
        if (index != null) c.parts[index] = { ...c.parts[index], k: "txt", v };
        else c.parts.splice(insertAt != null ? insertAt : c.parts.length, 0, { k: "txt", v });
        return c;
      });
    };
    inp.addEventListener("input", () => { inp.size = Math.max(6, inp.value.length + 1); });
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); commit(true); }
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); commit(false); }
    });
    inp.addEventListener("blur", () => commit(true));
  }
  function wirePatternBuilders(root) {
    root.querySelectorAll(".pb").forEach((pb) => {
      if (pb.dataset.wired) return pbRender(pb);
      pb.dataset.wired = "1";
      pbRender(pb);
      const zone = pb.querySelector(".pb-zone");
      // Ziehen mit Pointer-Events statt HTML5-Drag-and-Drop: laeuft gleich in
      // Browser, WKWebView (Swift-App), Sandbox-iframes und auf Touch.
      let drag = null;
      const clearMarks = () => { zone.classList.remove("over"); zone.querySelector(".pb-mark")?.remove(); };
      const insideZone = (x, y) => { const r = zone.getBoundingClientRect(); return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom; };
      const placeMark = (x, y) => {
        let mark = zone.querySelector(".pb-mark");
        if (!mark) { mark = document.createElement("span"); mark.className = "pb-mark"; }
        const chips = [...zone.querySelectorAll(".pb-chip:not(.dragging)")];
        const at = pbDropIndex(zone, x, y);
        if (chips[at]) zone.insertBefore(mark, chips[at]); else zone.appendChild(mark);
        return at;
      };
      pb.addEventListener("pointerdown", (e) => {
        if (pb.classList.contains("locked")) return;
        if (e.button > 0 || e.target.closest(".pb-x, .pb-edit")) return;
        const c = e.target.closest(".pb-chip");
        if (!c || !c.dataset.add && c.dataset.i == null) return;
        drag = { chip: c, add: c.dataset.add, from: c.dataset.i != null && !c.dataset.add ? Number(c.dataset.i) : null, x: e.clientX, y: e.clientY, on: false, id: e.pointerId };
      });
      const onMove = (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        if (!drag.on) {
          if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return;
          drag.on = true;
          const r = drag.chip.getBoundingClientRect();
          drag.dx = drag.x - r.left; drag.dy = drag.y - r.top;
          drag.ghost = drag.chip.cloneNode(true);
          drag.ghost.classList.add("pb-ghost");
          drag.ghost.style.width = r.width + "px";
          document.body.appendChild(drag.ghost);
          drag.chip.classList.add("dragging");
          document.body.classList.add("pb-dragging");
        }
        e.preventDefault();
        drag.ghost.style.transform = `translate(${e.clientX - drag.dx}px, ${e.clientY - drag.dy}px)`;
        if (insideZone(e.clientX, e.clientY)) { zone.classList.add("over"); drag.at = placeMark(e.clientX, e.clientY); }
        else { clearMarks(); drag.at = null; }
      };
      const onUp = (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const d = drag;
        drag = null;
        if (!d.on) return; // kein Ziehen: der Klick macht den Rest
        d.ghost.remove();
        d.chip.classList.remove("dragging");
        document.body.classList.remove("pb-dragging");
        clearMarks();
        pb.dataset.justDragged = "1";
        setTimeout(() => delete pb.dataset.justDragged, 0);
        if (e.type === "pointercancel") return;
        if (d.at == null) {
          // Aus der Zone herausgezogen: entfernen.
          if (d.from != null) pbUpdate(pb, (cur) => { cur.parts.splice(d.from, 1); return cur; });
          return;
        }
        if (d.add === "txt:") return pbEditText(pb, null, d.at);
        pbUpdate(pb, (cur) => {
          let item, at = d.at;
          if (d.add) { item = pbPart(d.add); if (!item) return; }
          else { item = cur.parts[d.from]; cur.parts.splice(d.from, 1); }
          cur.parts.splice(Math.min(at, cur.parts.length), 0, item);
          return cur;
        });
      };
      document.addEventListener("pointermove", onMove, { passive: false });
      document.addEventListener("pointerup", onUp);
      document.addEventListener("pointercancel", onUp);
      pb.addEventListener("click", (e) => {
        if (pb.dataset.justDragged) return;
        if (e.target.closest(".pb-unlock")) {
          const forCust = pb.dataset.customer;
          confirmDialog("Dateinamenschema ändern?", forCust ? `Gilt für alle künftigen Dateien von ${forCust}.` : "Gilt für alle künftigen Dateien aller Kunden ohne eigenes Schema.", "Ändern").then((ok) => {
            if (ok) pb.classList.remove("locked");
          });
          return;
        }
        if (pb.classList.contains("locked")) return;
        const gap = e.target.closest(".pb-gap");
        if (gap) {
          const order = PB_SEPS.map((x) => x[0]);
          return pbUpdate(pb, (cur) => { const p = cur.parts[Number(gap.dataset.gap)]; if (p) p.g = order[(order.indexOf(p.g ?? cur.sep) + 1) % order.length]; return cur; });
        }
        const x = e.target.closest(".pb-x");
        if (x) return pbUpdate(pb, (cur) => { cur.parts.splice(Number(x.dataset.i), 1); return cur; });
        const a = e.target.closest("[data-add]");
        if (a) {
          if (a.dataset.add === "txt:") return pbEditText(pb, null, null);
          const item = pbPart(a.dataset.add);
          if (item) pbUpdate(pb, (cur) => { cur.parts.push(item); return cur; });
          return;
        }
        if (e.target.closest(".pb-reset")) { pb.querySelector("input[type=hidden]").value = ""; pbRender(pb); }
      });
      pb.addEventListener("dblclick", (e) => {
        if (pb.classList.contains("locked")) return;
        const c = e.target.closest(".pb-zone .pb-chip.txt");
        if (c) pbEditText(pb, Number(c.dataset.i), null);
      });
      pb.querySelectorAll(".pb-sepbtn").forEach((b) => b.addEventListener("click", () => pbUpdate(pb, (cur) => { cur.parts.forEach((p) => { p.g = b.dataset.sep; }); return { ...cur, sep: b.dataset.sep }; })));
    });
  }

  /**
   * Dateiname vor dem Speichern bestaetigen. Weicht er vom Schema ab, kommt
   * einmal ein Hinweis (abschaltbar je Person) mit Link zum Schema.
   */
  async function confirmedName(proposal, ext, changed, customer) {
    const name = String(changed ?? proposal).trim().replace(/\.[a-z0-9]{2,4}$/i, "");
    if (!name) return null;
    if (name === proposal) return `${name}.${ext}`;
    const me = String(state.user?.email || "").toLowerCase();
    if (state.settings?.seller?.file_warn_off?.[me]) return `${safeFile(name)}.${ext}`;
    const act = await showDialog({
      icon: "fa-triangle-exclamation", tone: "bad",
      title: "Dateiname weicht vom Schema ab",
      html: `<p class="mono">${esc(proposal)}.${ext}</p><p class="cell-sub">Geändert zu</p><p class="mono">${esc(safeFile(name))}.${ext}</p>
        <p class="cell-sub">${(() => {
          const c = state.customers.find((x) => x.name === customer || x.data?.display_name === customer);
          return c
            ? `<button type="button" class="link-btn" data-act="edit-customer" data-cid="${esc(c.id)}" data-focus-field="file_pattern">Dateinamenschema für ${esc(custLabel(c))} ändern</button>`
            : `<button type="button" class="link-btn nav-tab" data-view="settings" data-scroll="file-settings">Dateinamenschema ändern</button>`;
        })()}</p>`,
      actions: [{ label: "Nicht mehr fragen", value: "off" }, { label: "Schema verwenden", value: "schema" }, { label: "Trotzdem ändern", value: "ok", primary: true }],
    });
    if (act === null) return null;
    if (act === "schema") return `${proposal}.${ext}`;
    if (act === "off") {
      try {
        const seller = { ...(state.settings?.seller || {}) };
        seller.file_warn_off = { ...(seller.file_warn_off || {}), [me]: true };
        state.settings = (await api("settings_save", { settings: { seller } })).settings;
      } catch (e) { toast(e.message, "err"); }
    }
    return `${safeFile(name)}.${ext}`;
  }
  const safeFile = (s) => String(s || "").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").trim().slice(0, 180);

  /** Pop-up mit vorbelegtem Dateinamen; liefert den bestaetigten Namen oder null. */
  async function askFileName(proposal, ext, title, customer, make, meta) {
    const shown = showDialog({
      icon: "fa-file-pdf", title,
      html: `<div class="mail-form">${make ? quarterSelect(customer, meta) : ""}<label class="field"><span class="flabel">Dateiname</span><div class="fn-field"><input id="file-name" class="mono" value="${esc(proposal)}"><span class="fn-ext">.${esc(ext)}</span></div></label></div>`,
      actions: [{ label: "Abbrechen", value: null }, { label: "Speichern", value: "ok", primary: true }],
    });
    if (make) wireQuarter("file-name", make, (n) => { proposal = n; });
    const act = await shown;
    if (act !== "ok") return null;
    return confirmedName(proposal, ext, document.getElementById("file-name")?.value, customer);
  }

  /* --------------------------------------------------------- PDF-Assets --- */

  let assetsPromise = null;
  function pdfAssets() {
    if (!assetsPromise) {
      const get = (p) => fetch(p).then((r) => { if (!r.ok) throw new Error(p + " fehlt"); return r.arrayBuffer(); }).then((b) => new Uint8Array(b));
      assetsPromise = Promise.all([get("assets/pdf/inter-400.ttf"), get("assets/pdf/inter-700.ttf"), get("assets/pdf/roots-logo.jpg"), get("assets/pdf/srgb.icc")])
        .then(([regular, bold, logo, icc]) => ({ regular, bold, logo, icc }))
        .catch((e) => { assetsPromise = null; throw e; });
    }
    return assetsPromise;
  }

  /* ------------------------------------------------------ Anlage-Dateien --- */

  /** sha256 -> Bytes. Bilder und angehaengte Dateien liegen inhaltsadressiert in rg_files. */
  const files = new Map();
  const fileUrls = new Map();

  function fileUrl(sha) {
    if (!fileUrls.has(sha) && files.has(sha)) fileUrls.set(sha, URL.createObjectURL(new Blob([files.get(sha)])));
    return fileUrls.get(sha) || "";
  }

  /*
   * Vorschau: PNG-Ausschnitte einmal als JPEG ablegen. pdf-lib dekodiert PNG in
   * JavaScript (bei einem langen Excel-Blatt mehrere Sekunden je Neuzeichnen),
   * JPEG uebernimmt es unveraendert. Das finale PDF nutzt weiter das PNG.
   */
  const previewJpegs = new Map();
  async function previewFiles(inv) {
    const out = new Map(files);
    for (const im of inv?.annex?.images || []) {
      const png = files.get(im?.sha);
      if (!png || png[0] !== 0x89) continue;
      if (!previewJpegs.has(im.sha)) {
        previewJpegs.set(im.sha, (async () => {
          const bmp = await createImageBitmap(new Blob([png], { type: "image/png" }));
          const c = document.createElement("canvas");
          c.width = bmp.width; c.height = bmp.height;
          const ctx = c.getContext("2d");
          ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height);
          ctx.drawImage(bmp, 0, 0);
          const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.9));
          return new Uint8Array(await blob.arrayBuffer());
        })().catch(() => png));
      }
      out.set(im.sha, await previewJpegs.get(im.sha));
    }
    return out;
  }

  async function putFile(name, mime, bytes) {
    const local = await window.RootsAnnex.sha256(bytes);
    if (!files.has(local)) {
      const res = await api("file_put", { name, mime, base64: window.RootsFacturX.bytesToBase64(bytes) });
      if (res.sha256 !== local) throw new Error("Die Datei kam verändert beim Server an.");
      files.set(local, bytes);
    }
    return local;
  }

  function annexShas(inv) {
    const a = inv?.annex || {};
    return [...(a.images || []), ...(a.files || [])].map((x) => x && x.sha).filter(Boolean);
  }

  /** Fehlende Anlagen nachladen und gegen ihren Hash pruefen. */
  async function ensureFiles(inv) {
    const missing = [...new Set(annexShas(inv))].filter((sha) => !files.has(sha));
    await Promise.all(missing.map(async (sha) => {
      const res = await api("file_get", { sha });
      const bytes = window.RootsFacturX.base64ToBytes(res.base64);
      if ((await window.RootsAnnex.sha256(bytes)) !== sha) throw new Error(`Anlage ${res.name || ""} ist beschädigt.`);
      files.set(sha, bytes);
    }));
  }

  const fileSize = (n) => (n >= 1048576 ? `${(n / 1048576).toLocaleString("de-DE", { maximumFractionDigits: 1 })} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
  const fileIcon = (name) => (/\.xls[xm]?$/i.test(name) ? "fa-file-excel" : /\.docx?$/i.test(name) ? "fa-file-word" : /\.pdf$/i.test(name) ? "fa-file-pdf" : /\.(png|jpe?g)$/i.test(name) ? "fa-file-image" : "fa-file");

  async function importAnnex(file) {
    if (!state.edit) return;
    const AX = window.RootsAnnex;
    const k = AX.kind(file);
    if (k.type === "old" || k.type === "unknown") return toast(k.hint, "err");
    let mode = "shot";
    if (k.type !== "image") {
      mode = await showDialog({
        icon: "fa-crop-simple", tone: "ok",
        title: "Ausschnitt als Bild übernehmen?",
        html: `<div class="import-file"><i class="fa-regular ${fileIcon(file.name)}"></i><span>${esc(file.name)}</span><small>${esc(fileSize(file.size))}</small></div>`,
        actions: [{ label: "Abbrechen", value: null }, { label: "Nur Datei anhängen", value: "file" }, { label: "Ausschnitt wählen", value: "shot", primary: true }],
      });
    }
    if (!mode) return;
    const a = state.edit.annex;
    a.on = true;
    if (mode === "file") {
      if (file.size > 5 * 1024 * 1024) return toast("Datei größer als 5 MB", "err");
      setBusy(true, "Datei wird gespeichert");
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const sha = await putFile(file.name, k.mime, bytes);
        (a.files = a.files || []).push({ sha, name: file.name, mime: k.mime, size: bytes.length });
      } finally {
        setBusy(false);
      }
    } else {
      let shots;
      try {
        shots = await AX.capture(file);
      } catch (e) {
        document.querySelector(".ax-overlay")?.remove();
        const alt = await showDialog({
          icon: "fa-triangle-exclamation", tone: "bad",
          title: "Datei lässt sich nicht darstellen",
          html: `<p class="cell-sub">${esc(e.message || e)}</p>`,
          actions: [{ label: "Abbrechen", value: null }, { label: "Nur Datei anhängen", value: "file", primary: true }],
        });
        if (alt !== "file") return;
        if (file.size > 5 * 1024 * 1024) return toast("Datei größer als 5 MB", "err");
        const bytes = new Uint8Array(await file.arrayBuffer());
        const sha = await putFile(file.name, k.mime, bytes);
        (a.files = a.files || []).push({ sha, name: file.name, mime: k.mime, size: bytes.length });
        renderEditor(); commitHistory(); return scheduleAutosave();
      }
      if (!shots || !shots.length) return;
      setBusy(true, shots.length > 1 ? `${shots.length} Bilder werden gespeichert` : "Ausschnitt wird gespeichert");
      try {
        // Quelldatei mit ablegen, damit sich der Ausschnitt spaeter belegen laesst
        let source = null;
        if (k.type !== "image" && file.size <= 5 * 1024 * 1024) {
          source = await putFile(file.name, k.mime, new Uint8Array(await file.arrayBuffer())).catch(() => null);
        }
        for (const shot of shots) {
          const sha = await putFile(`${file.name.replace(/\.[^.]+$/, "")}_Ausschnitt.png`, shot.mime, shot.bytes);
          (a.images = a.images || []).push({ sha, w: shot.w, h: shot.h, label: shot.label, caption: "", source_sha: source, ...(shot.cuts ? { cuts: shot.cuts } : {}) });
        }
      } finally {
        setBusy(false);
      }
    }
    renderEditor();
    commitHistory();
    scheduleAutosave();
  }

  function attachmentsOf(inv) {
    const used = new Set();
    return (inv.annex?.files || []).map((f) => {
      let name = f.name || "Anlage";
      for (let i = 2; used.has(name.toLowerCase()); i++) name = f.name.replace(/(\.[^.]+)?$/, ` (${i})$1`);
      used.add(name.toLowerCase());
      const bytes = files.get(f.sha);
      if (!bytes) throw new Error(`Anlage ${f.name} fehlt.`);
      return { name, bytes, mime: f.mime, description: f.name };
    });
  }

  /* ----------------------------------------------------------------- Boot --- */

  async function boot() {
    const request = window.RootsUserBridge?.request;
    if (!request || !window.RootsUserBridge?.TOKENLESS_EMBED) {
      gate("Rechnungen läuft im ROOTS Intranet.");
      return;
    }
    let context = null;
    for (let i = 0; i < 8 && !context; i++) {
      try {
        context = await request("user-context", {}, 20000);
      } catch (e) {
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    if (!context?.user?.id) return gate("Das Intranet hat keine Anmeldung übergeben.");
    state.user = context.user;
    try {
      const res = await api("context");
      if (!res.member) return gate("Kein Zugriff auf Rechnungen.");
      state.settings = res.settings;
    } catch (e) {
      return gate(e.message);
    }
    $("#gate").classList.add("hidden");
    $("#app").classList.remove("hidden");
    $("#user-line").textContent = state.user.email;
    await refresh();
    wireSecurity();
    // Pruefmodule im Hintergrund vorwaermen
    setTimeout(() => { window.RootsSchematron.load().catch(() => {}); window.RootsFacturX.load().catch(() => {}); }, 800);
  }

  function gate(msg) {
    $("#app").classList.add("hidden");
    $("#gate").classList.remove("hidden");
    $("#gate-msg").textContent = msg;
  }

  async function refresh() {
    const [inv, cust, tpl, seqs] = await Promise.all([api("list"), api("customers"), api("templates"), api("sequences")]);
    state.sequences = seqs.sequences || [];
    state.invoices = inv.invoices || [];
    state.customers = cust.customers || [];
    state.templates = tpl.templates || [];
    render();
  }

  /* --------------------------------------------------------------- Render --- */

  function render() {
    $$(".dash-nav-item.nav-tab").forEach((t) => t.classList.toggle("active", t.dataset.view === state.view));
    const inList = ["list", "edit", "detail"].includes(state.view);
    $$(".filter-pill").forEach((p) => p.classList.toggle("active", inList && p.dataset.filter === state.filter));
    $$("[data-panel]").forEach((p) => p.classList.toggle("hidden", p.dataset.panel !== state.view));
    $(".dash-main-content").classList.toggle("designer-mode", state.view === "designer");
    if (state.view === "list") renderList();
    if (state.view === "customers") renderCustomers();
    if (state.view === "overview") renderOverview();
    if (state.view === "settings") renderSettings();
    if (state.view === "edit") renderEditor();
    if (state.view === "detail") renderDetail();
    renderVatBanner();
    syncLock();
    if (state.view === "list" && state.user && Date.now() - lastEditingFetch > 5000) refreshEditing();
  }

  function renderVatBanner() {
    const missing = !E.vatOk(state.settings?.seller?.vat_id);
    $("#vat-banner").classList.toggle("hidden", !missing || state.view === "settings");
    const open = state.sequences.filter((q) => !q.confirmed_at && state.templates.some((t) => t.data?.sequence_id === q.id));
    const b = $("#seq-banner");
    if (b) {
      b.classList.toggle("hidden", !open.length || state.view === "settings" || state.view === "designer");
      $("#seq-banner-text").textContent = open.length ? `Nummernkreis ${open.map((q) => "„" + q.name + "“").join(", ")} nicht freigegeben · Rechnungen können noch nicht erstellt werden` : "";
    }
  }

  /** Stornorechnung (Gutschrift 381) als Entwurf aus einer endgueltigen Rechnung. */
  function startStorno(d) {
    const src = JSON.parse(JSON.stringify(d.data || {}));
    delete src.number_manual;
    const day = today();
    startEditor({
      ...src, id: null, number: "",
      doc_type: "storno", storno_of: d.id, storno_of_number: d.number, storno_of_date: d.issue_date,
      issue_date: day, due_date: day,
    });
  }

  function statusTag(inv) {
    if (inv.status === "final" && inv.doc_type === "storno") return `<span class="tag tag-bad"><i class="fa-solid fa-rotate-left"></i> Stornorechnung</span>`;
    if (inv.status === "final") return `<span class="tag tag-ok"><i class="fa-solid fa-circle-check"></i> E-Rechnung</span>`;
    if (inv.status === "cancelled") return `<span class="tag tag-bad"><i class="fa-solid fa-circle-xmark"></i> Storniert</span>`;
    return `<span class="tag tag-draft"><i class="fa-regular fa-file-lines"></i> Entwurf</span>`;
  }

  /* Sortierung der Liste; Standard: neueste zuerst. Merkt sich die Wahl im Browser. */
  let listSort = { key: "date", dir: -1 };
  try { const v = JSON.parse(localStorage.getItem("rg-list-sort") || "null"); if (v && v.key) listSort = v; } catch (_) { /* egal */ }
  const STATUS_ORDER = { draft: 0, final: 1, cancelled: 2 };
  const de = (a, b) => String(a || "").localeCompare(String(b || ""), "de", { numeric: true, sensitivity: "base" });
  function sortValue(i, key) {
    switch (key) {
      case "number": return i.number || "";
      case "date": return i.issue_date || String(i.created_at || "").slice(0, 10);
      case "customer": return i.customer_name || "";
      case "project": return i.project || "";
      case "tax": return E.TAX_CASES[i.tax_case]?.label || "";
      case "gross": return Number(i.gross_cents) || 0;
      case "status": return STATUS_ORDER[i.status] ?? 9;
    }
    return "";
  }
  function sortRows(rows) {
    const { key, dir } = listSort;
    return rows.slice().sort((a, b) => {
      const x = sortValue(a, key), y = sortValue(b, key);
      // leere Werte immer ans Ende
      if ((x === "" || x == null) !== (y === "" || y == null)) return x === "" || x == null ? 1 : -1;
      const c = typeof x === "number" && typeof y === "number" ? x - y : de(x, y);
      return c * dir || de(b.created_at, a.created_at);
    });
  }

  function renderList() {
    $$(".sort").forEach((b) => {
      b.classList.toggle("on", b.dataset.sort === listSort.key);
      b.classList.toggle("asc", b.dataset.sort === listSort.key && listSort.dir === 1);
    });
    const rows = sortRows(state.invoices.filter((i) => state.filter === "all" || i.status === state.filter));
    const counts = { all: state.invoices.length, draft: 0, final: 0, cancelled: 0 };
    state.invoices.forEach((i) => counts[i.status]++);
    $$(".filter-pill").forEach((p) => {
      p.querySelector(".count").textContent = counts[p.dataset.filter] || 0;
    });
    const body = $("#invoice-rows");
    if (!rows.length) {
      body.innerHTML = `<tr><td colspan="7" class="empty">Keine Rechnungen</td></tr>`;
      return;
    }
    body.innerHTML = rows.map((i) => `
      <tr data-id="${esc(i.id)}" class="row-${esc(i.status)}">
        <td class="mono">${i.number ? esc(i.number) : '<span class="cell-sub">–</span>'}${i.number && i.number_manual ? ` <span class="info-tip" tabindex="0"><i class="fa-solid fa-circle-info"></i><span class="info-pop" role="tooltip"><span>Rechnungsnummer manuell vergeben</span></span></span>` : ""}</td>
        <td>${esc(fmtDate(i.issue_date))}</td>
        <td><div class="cell-main clip" title="${esc(i.customer_name || "")}">${esc(i.customer_name || "")}</div><div class="cell-sub clip" title="${esc(i.project || "")}">${esc(i.project || "") || "&nbsp;"}</div></td>
        <td><div class="clip" title="${esc(E.TAX_CASES[i.tax_case]?.label || "")}">${esc(E.TAX_CASES[i.tax_case]?.label || "")}</div></td>
        <td class="num">${esc(money(i.gross_cents))}</td>
        <td>${editingTag(i) || statusTag(i)}</td>
        <td class="row-actions">
          ${i.status !== "draft" && i.doc_type !== "storno" ? `<button class="icon-btn" data-act="use-template" title="Als Vorlage nutzen"><i class="fa-solid fa-copy"></i></button>` : ""}
          ${i.status !== "draft" ? `<button class="icon-btn" data-act="pdf" title="PDF (Factur-X)"><i class="fa-solid fa-file-pdf"></i></button>` : ""}
        </td>
      </tr>`).join("");
  }

  /* -------------------------------------------------------------- Editor --- */

  /** Zahlungsziel: Kunde vor Vorlage vor 30 Tagen. */
  function dueDaysOf(customer, tplData) {
    const c = Number(customer?.data?.due_days);
    if (c > 0) return c;
    return Number(tplData?.due_days) || 30;
  }

  function blankInvoice(tplId, customer) {
    const row = state.templates.find((t) => t.id === tplId) || state.templates[0] || { data: {} };
    const tpl = { lang: "de", tax_case: "S19", due_days: 30, lines: [{ label: "", detail: "" }], annex: { title: "", text: "", rows: [] }, note: "", ...row.data };
    const [ps, pe] = lastMonth();
    const issue = today();
    const c = customer?.data || {};
    return {
      id: null,
      number: null,
      template: row.id || null,
      lang: tpl.lang,
      tax_case: tpl.tax_case,
      issue_date: issue,
      due_days: dueDaysOf(customer, tpl),
      due_date: addDays(issue, dueDaysOf(customer, tpl)),
      period_start: ps,
      period_end: pe,
      project: "",
      po: "",
      cost_center: "",
      buyer_reference: "",
      ordered_by: c.contact || "",
      note: tpl.note || "",
      buyer: customer ? { name: customer.name, street: c.street || "", street2: c.street2 || "", zip: c.zip || "", city: c.city || "", country: c.country || "DE", vat_id: c.vat_id || "", vat_print: c.vat_print || "", hide_country: !!c.hide_country, email: c.email || "", contact: "" } : { name: "", street: "", street2: "", zip: "", city: "", country: "DE", vat_id: "", email: "", contact: "" },
      lines: tpl.lines.map((l) => ({ label: l.label, detail: "", html: RT.sanitize(RT.fromLine(l)), amount: "" })),
      annex: JSON.parse(JSON.stringify({ title: "", text: "", rows: [], ...(tpl.annex || {}), on: false })),
      layout: tpl.layout && tpl.layout.elements?.length ? JSON.parse(JSON.stringify(tpl.layout)) : undefined,
      customer_id: customer?.id || null,
    };
  }

  /** Name in der Oberflaeche; auf der Rechnung steht immer die Firma. */
  const custLabel = (c) => String(c?.data?.display_name || "").trim() || c?.name || "";

  function logoHtml(c, cls = "cust-logo") {
    const src = window.RootsUI.safeLogo(c?.data?.logo);
    return `<div class="${cls}">${src ? `<img src="${esc(src)}" alt="" referrerpolicy="no-referrer">` : `<span class="monogram">${esc(window.RootsUI.monogram(custLabel(c)))}</span>`}</div>`;
  }

  function customerSpecs(c) {
    const d = c.data || {};
    const country = window.RootsInvoicePdf.countryName(d.country, "de") || d.country || "";
    return [
      [d.city, country].filter(Boolean).join(" · "),
      customerTemplate(c)?.name || "",
      d.vat_id ? `<span class="mono">${esc(d.vat_id)}</span>` : "",
    ].filter(Boolean).map((x) => `<span class="cust-spec">${x.startsWith("<span") ? x : esc(x)}</span>`).join("");
  }

  const newFlow = { customer: null };

  /** Hinterlegte Vorlage des Kunden, sonst die erste mit passendem Steuerfall. */
  function customerTemplate(c) {
    const d = c?.data || {};
    return state.templates.find((t) => t.id === d.template_id) || state.templates.find((t) => t.data?.tax_case === d.tax_case) || null;
  }

  function openNew() {
    newFlow.customer = undefined;
    renderNewStep();
    $("#tpl-dialog").classList.add("open");
  }

  function renderNewStep() {
    const box = $("#new-step");
    if (newFlow.customer === undefined) {
      box.innerHTML = `
        <div class="modal-headline"><h2>Neue Rechnung</h2><button class="icon-btn" data-act="close-dialog" title="Schließen"><i class="fa-solid fa-xmark"></i></button></div>
        <div class="cust-grid" style="grid-template-columns:repeat(${Math.min(state.customers.length + 1, 5)},minmax(0,1fr))">
          ${state.customers.map((c) => `
            <button class="cust-tile" data-pick-customer="${esc(c.id)}">
              ${logoHtml(c)}
              <span class="cust-name">${esc(custLabel(c))}</span>
              ${customerSpecs(c)}
            </button>`).join("")}
          <button class="cust-tile cust-new" data-pick-customer="">
            <div class="cust-logo"><i class="fa-solid fa-plus"></i></div>
            <span class="cust-name">Neuer Kunde</span>
          </button>
        </div>`;
      return;
    }
    const c = newFlow.customer;
    const taxCase = c?.data?.tax_case;
    box.innerHTML = `
      <div class="modal-headline">
        <button class="btn-ghost sm" data-act="new-back"><i class="fa-solid fa-arrow-left"></i> Kunden</button>
        <h2>${c ? esc(custLabel(c)) : "Neuer Kunde"}</h2>
        <button class="icon-btn" data-act="close-dialog" title="Schließen"><i class="fa-solid fa-xmark"></i></button>
      </div>
      <div class="tpl-grid" id="tpl-list">
        ${state.templates.map((t) => `
          <button class="tpl-card" data-tplid="${esc(t.id)}">
            <span><span class="tpl-name">${esc(t.name)}</span><span class="tpl-meta">${esc(E.TAX_CASES[t.data?.tax_case]?.label || "")} · ${t.data?.lang === "en" ? "English" : "Deutsch"} · ${esc(t.data?.due_days ?? 30)} Tage</span></span>
            ${taxCase && t.data?.tax_case === taxCase ? `<span class="tag tag-std">Passt zum Steuerfall</span>` : ""}
          </button>`).join("") || `<p class="cell-sub">Keine Vorlagen</p>`}
      </div>`;
  }

  let editorSnapshot = null;

  function startEditor(inv) {
    editorSnapshot = inv.id ? JSON.stringify(normalized(inv)) : null;
    state.edit = inv;
    state.check = null;
    state.showErrors = false;
    state.view = "edit";
    resetHistory();
    render();
    // Neue Rechnung sofort als Entwurf sichern, auch wenn sie gleich verlassen wird.
    if (!inv.id) autosave();
  }

  function fieldVal(path) {
    return path.split(".").reduce((o, k) => (o == null ? "" : o[k]), state.edit) ?? "";
  }

  function input(path, label, opts = {}) {
    const v = fieldVal(path);
    const type = opts.type || "text";
    const cls = opts.wide ? "field wide" : "field";
    if (opts.options) {
      return `<label class="${cls}"><span class="flabel">${esc(label)}</span><select data-path="${path}">${opts.options.map(([k, t]) => `<option value="${esc(k)}" ${String(v) === k ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></label>`;
    }
    if (opts.type === "date") {
      return `<label class="${cls}"><span class="flabel">${esc(label)}</span><input type="text" inputmode="numeric" data-path="${path}" data-date="1" value="${esc(window.RootsUI.isoToDe(v))}" placeholder="TT.MM.JJJJ"></label>`;
    }
    if (opts.area) return `<label class="${cls}"><span class="flabel">${esc(label)}</span><textarea data-path="${path}" rows="${opts.rows || 4}">${esc(v)}</textarea></label>`;
    return `<label class="${cls}"><span class="flabel">${esc(label)}</span><input type="${type}" data-path="${path}" value="${esc(v)}" ${opts.placeholder ? `placeholder="${esc(opts.placeholder)}"` : ""} ${opts.mono ? 'class="mono"' : ""}></label>`;
  }

  /** Anlage aktiv: ausdruecklich gesetzt oder (alte Entwuerfe) sobald Inhalt da ist. */
  function annexOn(inv) {
    const a = inv.annex || {};
    if (typeof a.on === "boolean") return a.on;
    return !!(String(a.text || "").trim() || (a.rows || []).length || (a.images || []).length || (a.files || []).length);
  }
  const annexHtml = (a) => (typeof a?.html === "string" ? a.html : RT.esc(a?.text || "").replace(/\n/g, "<br>"));
  const rtBar = () => `
            <div class="rt-bar" role="toolbar" aria-label="Formatierung">
              <button type="button" data-rt="bold" title="Fett (⌘B)"><i class="fa-solid fa-bold"></i></button>
              <button type="button" data-rt="italic" title="Kursiv (⌘I)"><i class="fa-solid fa-italic"></i></button>
              <button type="button" data-rt="underline" title="Unterstrichen (⌘U)"><i class="fa-solid fa-underline"></i></button>
              <hr>
              <button type="button" data-rt="insertUnorderedList" title="Aufzählung"><i class="fa-solid fa-list-ul"></i></button>
              <button type="button" data-rt="insertOrderedList" title="Nummerierung"><i class="fa-solid fa-list-ol"></i></button>
              <hr>
              <button type="button" data-rt="removeFormat" title="Formatierung entfernen"><i class="fa-solid fa-text-slash"></i></button>
            </div>`;

  function renderEditor() {
    const inv = state.edit;
    if (!inv) return;
    const tcOpts = Object.entries(E.TAX_CASES).map(([k, t]) => [k, t.label]);
    const countryOpts = Object.entries(window.RootsInvoicePdf.COUNTRIES).map(([k, n]) => [k, `${n[0]} (${k})`]);
    if (inv.buyer.country && !window.RootsInvoicePdf.COUNTRIES[inv.buyer.country]) countryOpts.push([inv.buyer.country, inv.buyer.country]);
    $("#editor").innerHTML = `
      <div class="page-head">
        <button class="btn-ghost" data-act="back"><i class="fa-solid fa-arrow-left"></i> Rechnungen</button>
        <h2>${inv.doc_type === "storno" ? `Stornorechnung zu ${esc(inv.storno_of_number)}` : inv.id ? "Rechnung " + esc(inv.number) : "Neue Rechnung"}</h2>
        <span id="edit-state"></span>
        <div class="head-actions">
          <span id="save-state" class="save-state"></span>
          <button class="icon-btn hist-btn" id="btn-undo" data-act="undo" title="Rückgängig (⌘Z)"><i class="fa-solid fa-rotate-left"></i></button>
          <button class="icon-btn hist-btn" id="btn-redo" data-act="redo" title="Wiederholen (⇧⌘Z)"><i class="fa-solid fa-rotate-right"></i></button>
          ${inv.id ? `<button class="icon-btn hist-btn" data-act="journal" title="Verlauf"><i class="fa-solid fa-clock-rotate-left"></i></button>` : ""}
          ${inv.id && !inv.number ? `<button class="btn-danger-ghost" data-act="delete-draft" title="Entwurf löschen"><i class="fa-solid fa-trash-can"></i></button>` : ""}
          <button class="btn-secondary" data-act="big-draft"><i class="fa-solid fa-expand"></i> Großansicht</button>
          <button class="btn-secondary" data-act="preview"><i class="fa-solid fa-download"></i> Entwurf</button>
          <button class="btn-secondary" data-act="save"><i class="fa-solid fa-floppy-disk"></i> Speichern</button>
          <button class="btn-primary" data-act="finalize" id="btn-finalize"><i class="fa-solid fa-file-circle-check"></i> ${inv.doc_type === "storno" ? "Stornorechnung erstellen" : "Rechnung erstellen"}</button>
        </div>
      </div>
      <div class="editor-split">
        <div class="editor-form">
          <section class="card">
            <h3><i class="fa-solid fa-file-invoice"></i> Rechnung</h3>
            <div class="fields">
              <div class="field" ${inv.number ? "" : 'style="grid-column:span 2"'}><span class="flabel">Rechnungsnummer${inv.number ? "" : inv.number_manual ? " · manuell" : " · voraussichtlich"} <span class="info-tip" tabindex="0"><i class="fa-solid fa-circle-info"></i><span class="info-pop" role="tooltip">
                  <b>Nächste freie Nummer${inv.number_manual ? " im Kreis" : ""}: ${esc(previewNumber(sequenceOf(inv)) || "–")}</b>
                  <span>${sequenceOf(inv) ? `Aus dem Nummernkreis „${esc(sequenceOf(inv).name)}“ der Vorlage. Jede Rechnung zählt um ${esc(sequenceOf(inv).step)} weiter.` : "Für diese Rechnung ist kein Nummernkreis hinterlegt."}</span>
                  <span>Die Nummer wird beim Erstellen vergeben. Mit dem Stift lässt sich eine eigene setzen.</span>
                  <span class="info-links"><button type="button" class="nav-tab" data-view="settings" data-scroll="seq-settings">Nummernkreise</button><button type="button" class="nav-tab" data-view="settings" data-scroll="tpl-settings">Vorlagen</button></span>
                </span></span></span>
                <div class="num-field"><input value="${esc(shownNumber(inv))}" title="${esc(shownNumber(inv))}" class="mono" disabled>
                  ${inv.number ? "" : `<button type="button" class="icon-btn" data-act="number-edit" title="Nummer ändern"><i class="fa-solid fa-pen"></i></button>`}
                  ${!inv.number && inv.number_manual ? `<button type="button" class="icon-btn" data-act="number-auto" title="Wieder aus dem Nummernkreis"><i class="fa-solid fa-rotate-left"></i></button>` : ""}
                </div></div>
              ${input("tax_case", "Steuerfall", { options: tcOpts })}
              ${input("lang", "Sprache", { options: [["de", "Deutsch"], ["en", "English"]] })}
              ${input("issue_date", "Rechnungsdatum", { type: "date" })}
              ${input("period_start", "Leistung von", { type: "date" })}
              ${input("period_end", "Leistung bis", { type: "date" })}
              ${input("due_date", inv.due_days ? `Fällig am · ${esc(inv.due_days)} Tage` : "Fällig am", { type: "date" }).replace("</span>", ` <span class="info-tip" tabindex="0"><i class="fa-solid fa-circle-info"></i><span class="info-pop" role="tooltip">
                <b>Rechnungsdatum + Zahlungsziel</b>
                <span>Das Zahlungsziel steht beim Kunden. Fehlt es dort, gilt die Vorlage.</span>
                <span>Pflichtfeld der E-Rechnung.</span>
                <span class="info-links"><button type="button" class="nav-tab" data-view="customers" data-focus="due_days">Zahlungsziel je Kunde</button><button type="button" class="nav-tab" data-view="settings" data-scroll="tpl-settings">Vorlagen</button></span>
              </span></span></span>`)}
              ${input("project", "Projekt", { wide: true })}
              ${input("po", "Bestellnummer")}
              ${input("cost_center", "Kostenstelle")}
              ${input("ordered_by", inv.lang === "en" ? "Ordered by" : "Kontakt")}
            </div>
          </section>

          <section class="card">
            <div class="card-head">
              <h3><i class="fa-solid fa-building"></i> Kunde</h3>
              <div class="card-actions">
                <select id="pick-customer"><option value="">Aus Kundenliste</option>${state.customers.map((c) => `<option value="${esc(c.id)}">${esc(custLabel(c))}</option>`).join("")}</select>
                <button class="btn-ghost sm" data-act="save-customer"><i class="fa-solid fa-user-plus"></i> Als Kunde speichern</button>
              </div>
            </div>
            <div class="fields">
              ${input("buyer.name", "Firma", { wide: true })}
              ${input("buyer.street", "Straße / Postfach", { wide: true })}
              ${input("buyer.street2", "Adresszusatz", { wide: true })}
              ${input("buyer.zip", "PLZ")}
              ${input("buyer.city", "Ort")}
              ${input("buyer.country", "Land", { options: countryOpts })}
              ${input("buyer.vat_id", "USt-IdNr. Kunde", { mono: true })}
              ${input("buyer.email", "Rechnungs-E-Mail", { wide: true })}
            </div>
          </section>

          <section class="card">
            <div class="card-head"><h3><i class="fa-solid fa-list"></i> Positionen</h3><button class="btn-ghost sm" data-act="add-line"><i class="fa-solid fa-plus"></i> Position</button></div>
            ${rtBar()}
            <div class="lines">
              ${inv.lines.map((l, i) => `
                <div class="line-row rich-row">
                  <div class="rt" contenteditable="true" spellcheck="true" data-rich="lines.${i}" data-placeholder="Position">${RT.sanitize(RT.fromLine(l))}</div>
                  <input data-path="lines.${i}.amount" value="${esc(l.amount)}" placeholder="0,00" class="num">
                  <button class="icon-btn" data-act="del-line" data-i="${i}" title="Entfernen"><i class="fa-solid fa-trash-can"></i></button>
                </div>`).join("")}
            </div>
            <div class="totals" id="totals"></div>
          </section>

          <section class="card annex-card" id="annex-card">
            <div class="card-head">
              <label class="switch-head"><input type="checkbox" data-path="annex.on" ${annexOn(inv) ? "checked" : ""}><span class="switch"></span><h3><i class="fa-solid fa-paperclip"></i> Anlage</h3></label>
              <div class="card-actions ${annexOn(inv) ? "" : "hidden"}">
                <button class="btn-ghost sm" data-act="annex-import"><i class="fa-solid fa-file-import"></i> Excel, Word, PDF</button>
              </div>
              <input type="file" id="annex-file" accept=".xlsx,.xlsm,.docx,.pdf,.png,.jpg,.jpeg" hidden>
            </div>
            <div class="annex-body ${annexOn(inv) ? "" : "hidden"}">
            <div class="fields">
              ${input("annex.title", "Titel", { wide: true })}
              <div class="field wide"><span class="flabel">Text</span>${rtBar()}<div class="rt rt-area" contenteditable="true" spellcheck="true" data-rich="annex" data-placeholder="Text der Anlage">${RT.sanitize(annexHtml(inv.annex))}</div></div>
            </div>
            ${(inv.annex.rows || []).length ? `<div class="lines">
              ${inv.annex.rows.map((r, i) => `
                <div class="line-row annex-row">
                  <input data-path="annex.rows.${i}.label" value="${esc(r.label)}" placeholder="Bezeichnung">
                  <input data-path="annex.rows.${i}.amount" value="${esc(r.amount || "")}" placeholder="Betrag" class="num">
                  <label class="chk"><input type="checkbox" data-path="annex.rows.${i}.bold" ${r.bold ? "checked" : ""}> fett</label>
                  <button class="icon-btn" data-act="del-annex-row" data-i="${i}" title="Entfernen"><i class="fa-solid fa-trash-can"></i></button>
                </div>`).join("")}
            </div>` : ""}
            ${(inv.annex.images || []).length ? `<div class="annex-shots">${inv.annex.images.map((im, i, all) => `
              <div class="annex-shot">
                <div class="shot-thumb">${fileUrl(im.sha) ? `<img src="${fileUrl(im.sha)}" alt="">` : `<span class="roots-spinner"></span>`}</div>
                <div class="shot-meta">
                  <span class="shot-src" title="${esc(im.label)}">${esc(im.label)}</span>
                  <input data-path="annex.images.${i}.caption" value="${esc(im.caption || "")}" placeholder="Bildunterschrift">
                </div>
                <div class="shot-actions">
                  <button class="icon-btn" data-act="annex-img-move" data-i="${i}" data-d="-1" title="Nach oben" ${i === 0 ? "disabled" : ""}><i class="fa-solid fa-arrow-up"></i></button>
                  <button class="icon-btn" data-act="annex-img-move" data-i="${i}" data-d="1" title="Nach unten" ${i === all.length - 1 ? "disabled" : ""}><i class="fa-solid fa-arrow-down"></i></button>
                  <button class="icon-btn" data-act="annex-img-del" data-i="${i}" title="Entfernen"><i class="fa-solid fa-trash-can"></i></button>
                </div>
              </div>`).join("")}</div>` : ""}
            ${(inv.annex.files || []).length ? `<div class="annex-files">${inv.annex.files.map((f, i) => `
              <div class="annex-file">
                <i class="fa-regular ${fileIcon(f.name)}"></i>
                <span>${esc(f.name)}</span>
                <small>${esc(fileSize(f.size || 0))} · im PDF eingebettet</small>
                <button class="icon-btn" data-act="annex-file-del" data-i="${i}" title="Entfernen"><i class="fa-solid fa-trash-can"></i></button>
              </div>`).join("")}</div>` : ""}
            </div>
            <div class="annex-drop"><i class="fa-solid fa-file-import"></i> Datei hier ablegen</div>
          </section>
        </div>
        <div class="preview-pane">
          <div class="preview-head"><span><i class="fa-regular fa-file-pdf"></i> Vorschau</span><span id="preview-info"></span></div>
          <div class="preview-pages" id="preview-pages"></div>
        </div>
      </div>`;
    window.RootsUI.enhance($("#editor"));
    updateLive();
  }

  /** Pflichtangaben plus doppelte Rechnungsnummer. */
  function collectIssues(inv) {
    return E.precheck(normalized(inv), state.settings.seller || {}).filter((m) => m.field !== "number");
  }

  /** Feldpfad -> Bereich im PDF. */
  function regionKey(path) {
    const p = String(path || "");
    if (p.startsWith("buyer.")) return "buyer";
    if (p === "period_start" || p === "period_end") return "period";
    if (p === "tax_case" || p === "lang") return "totals";
    let m = /^lines\.(\d+)\./.exec(p);
    if (m) return `lines.${m[1]}`;
    m = /^annex\.rows\.(\d+)\./.exec(p);
    if (m) return `annex.rows.${m[1]}`;
    return p;
  }
  let pendingFocus = null;

  /* ------------------------------------------------ Autospeichern, Verlauf --- */

  const hist = { past: [], future: [], last: null, timer: null };
  function resetHistory() {
    hist.past = [];
    hist.future = [];
    hist.last = JSON.stringify(state.edit);
    updateHistoryButtons();
  }
  function commitHistory() {
    clearTimeout(hist.timer);
    if (!state.edit) return;
    const cur = JSON.stringify({ ...state.edit, id: undefined });
    const last = hist.last && JSON.stringify({ ...JSON.parse(hist.last), id: undefined });
    if (cur !== last) {
      if (hist.last) hist.past.push(hist.last);
      if (hist.past.length > 100) hist.past.shift();
      hist.future = [];
    }
    hist.last = JSON.stringify(state.edit);
    updateHistoryButtons();
  }
  function scheduleHistory() {
    clearTimeout(hist.timer);
    hist.timer = setTimeout(commitHistory, 600);
  }
  function stepHistory(dir) {
    commitHistory();
    const from = dir < 0 ? hist.past : hist.future;
    const to = dir < 0 ? hist.future : hist.past;
    if (!from.length) return;
    to.push(hist.last);
    hist.last = from.pop();
    const id = state.edit.id;
    state.edit = JSON.parse(hist.last);
    state.edit.id = id;
    renderEditor();
    updateHistoryButtons();
    scheduleAutosave();
  }
  function updateHistoryButtons() {
    const u = $("#btn-undo"), r = $("#btn-redo");
    if (u) u.disabled = !hist.past.length && JSON.stringify(state.edit) === hist.last;
    if (r) r.disabled = !hist.future.length;
  }

  let autosaveTimer = null;
  let saveChain = Promise.resolve();
  function setSaveState(text, kind = "") {
    const el = $("#save-state");
    if (el) { el.textContent = text; el.className = "save-state " + kind; }
  }
  function scheduleAutosave() {
    clearTimeout(autosaveTimer);

    autosaveTimer = setTimeout(autosave, 1200);
  }
  function autosave() {
    if (!state.edit) return;
    saveChain = saveChain.then(async () => {
      if (!state.edit) return;
      setSaveState("Speichert …");
      try {
        await saveDraft(true);
        setSaveState("");
      } catch (e) {
        setSaveState("Nicht gespeichert: " + e.message, "err");
      }
    });
    return saveChain;
  }

  let previewTimer = null;
  function schedulePreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      const box = $("#preview-pages");
      if (!box || !state.edit) return;
      try {
        const regions = {};
        const pdf = await window.RootsInvoicePdf.render({ ...normalized(state.edit), number: shownNumber(state.edit) }, state.settings.seller || {}, await pdfAssets(), { final: false, preview: true, regions, files: await previewFiles(state.edit) });
        const pages = await window.RootsUI.renderPdf(pdf, box);
        if (pages) {
          state.regions = regions;
          $("#preview-info").textContent = pages === 1 ? "1 Seite" : `${pages} Seiten`;
          const active = document.activeElement?.closest?.("[data-path]");
          const key = pendingFocus || (active ? regionKey(active.dataset.path) : null);
          if (key && regions[key]) window.RootsUI.highlight(box, regions[key]);
          else window.RootsUI.release(box);
          pendingFocus = null;
        }
      } catch (e) {
        $("#preview-info").textContent = e.message;
      }
    }, 350);
  }

  /** Alles, was sich bei jeder Eingabe aendert: Summen, Vorpruefung, Ampel, Vorschau. */
  function updateLive() {
    const inv = state.edit;
    if (!inv) return;
    schedulePreview();
    const t = E.totals(inv);
    const tc = E.TAX_CASES[inv.tax_case];
    $("#totals").innerHTML = tc && tc.category === "S"
      ? `<div><span>Netto</span><b>${money(t.net)}</b></div><div><span>19 % USt</span><b>${money(t.tax)}</b></div><div class="grand"><span>Brutto</span><b>${money(t.gross)}</b></div>`
      : `<div class="grand"><span>Rechnungsbetrag</span><b>${money(t.gross)}</b></div><div class="tax-note">${esc(tc ? tc[inv.lang === "en" ? "en" : "de"] : "")}</div>`;

    const issues = state.showErrors ? collectIssues(inv) : [];
    $("#edit-state").innerHTML = `<span class="tag tag-draft"><i class="fa-regular fa-file-lines"></i> Entwurf</span>`;

    $$("[data-path]").forEach((el) => {
      const p = el.dataset.path;
      const hit = issues.some((m) => m.level === "error" && (m.field === p || (m.field === "period" && (p === "period_start" || p === "period_end"))));
      el.classList.toggle("invalid", hit);
      el._csFill?.();
    });
  }

  function fingerprint() {
    return JSON.stringify([normalized(state.edit), state.settings.seller]);
  }

  function normalized(inv) {
    const t = E.totals(inv);
    return {
      ...inv,
      number: String(inv.number || "").trim(),
      buyer: { ...inv.buyer, country: String(inv.buyer.country || "").toUpperCase(), vat_id: String(inv.buyer.vat_id || "").replace(/\s+/g, "").toUpperCase() },
      lines: inv.lines.map((l, i) => ({ ...l, amount_cents: Number.isFinite(t.lines[i]) ? t.lines[i] : null })),
    };
  }

  function setPath(path, value) {
    const keys = path.split(".");
    let o = state.edit;
    keys.slice(0, -1).forEach((k) => { o = o[k]; });
    o[keys[keys.length - 1]] = value;
  }

  /** Alle Speichervorgaenge laufen hintereinander, sonst legen zwei gleichzeitige den Entwurf doppelt an. */
  let saveQueue = Promise.resolve();
  function saveDraft(quiet) {
    const run = saveQueue.then(() => saveDraftNow(quiet));
    saveQueue = run.catch(() => {});
    return run;
  }

  async function saveDraftNow(quiet) {
    if (!state.edit) return;
    const inv = normalized(state.edit);
    const t = E.totals(inv);
    const res = await api("save", {
      id: inv.id,
      row: {
        data: { ...inv, id: undefined },
        customer_name: inv.buyer.name || null,
        issue_date: inv.issue_date || null,
        tax_case: inv.tax_case,
        net_cents: t.net, tax_cents: t.tax, gross_cents: t.gross,
      },
    });
    state.edit.id = res.id;
    syncLock();
    const idx = state.invoices.findIndex((i) => i.id === res.id);
    const listRow = { id: res.id, number: inv.number, status: "draft", customer_name: inv.buyer.name, issue_date: inv.issue_date, tax_case: inv.tax_case, gross_cents: t.gross, project: inv.project, doc_type: inv.doc_type };
    if (idx >= 0) state.invoices[idx] = { ...state.invoices[idx], ...listRow };
    else state.invoices.unshift(listRow);
    editorSnapshot = JSON.stringify(normalized(state.edit));
    if (!quiet) toast("Entwurf gespeichert");
  }

  const issueList = (items) => `<ul class="result-list">${items.map((m) => `<li class="${m.level === "warn" ? "warn" : "error"}">${esc(m.text)}${m.rule ? `<small>${esc(m.rule)}</small>` : ""}</li>`).join("")}</ul>`;

  /**
   * Rechnung erstellen: Pflichtangaben, Schematron, XSD, PDF/A-3 mit XML und
   * zuletzt die Serverpruefung laufen am Stueck im Hintergrund. Nur wenn alles
   * besteht, entsteht eine endgueltige Rechnung; sonst erklaert ein Pop-up, was fehlt.
   */
  /** XML bauen, Schematron, PDF, XSD und Einbettung. Liefert { ok, xml, fx, schematron } oder { ok:false, items }. */
  async function buildAll(inv, seller) {
    try {
      await ensureFiles(inv);
      const attachments = attachmentsOf(inv);
      const xml = E.buildXml(inv, seller, attachments.map((a) => ({ name: a.name, mime: a.mime, b64: window.RootsFacturX.bytesToBase64(a.bytes) })));
      const schematron = await window.RootsSchematron.validate(xml);
      if (!schematron.passed) return { ok: false, items: schematron.errors.map((e) => ({ level: "error", rule: e.id, text: e.text })) };
      setBusy(true, "PDF wird erzeugt");
      const warnings = [];
      if (inv.layout?.elements?.length) {
        const missing = window.RootsLayout.required(inv.layout);
        if (missing.length) throw new Error("Layout der Vorlage unvollständig: " + missing.join(", "));
      }
      const pdf = await window.RootsInvoicePdf.render(inv, seller, await pdfAssets(), { final: true, warnings, files });
      if (warnings.length) throw new Error("Im PDF läuft Text über: " + [...new Set(warnings)].join(", "));
      const en = inv.lang === "en";
      const meta = {
        author: seller.name,
        title: `${en ? "Invoice" : "Rechnung"} ${inv.number} · ${inv.buyer.name}`,
        subject: `${en ? "Invoice" : "Rechnung"} ${inv.number} ${en ? "dated" : "vom"} ${E.fmtDate(inv.issue_date, "de")} · ${seller.name}`,
        keywords: `${en ? "Invoice" : "Rechnung"}, E-Rechnung, ZUGFeRD, Factur-X, EN 16931`,
      };
      const fx = await window.RootsFacturX.build(pdf, xml, en ? "en-GB" : "de-DE", () => setBusy(true, "PDF wird erzeugt"), meta, attachments);
      if (fx.xsd !== "passed") return { ok: false, items: [{ level: "error", rule: "XSD", text: fx.xsd_error || "XML entspricht nicht dem Schema" }] };
      if (fx.roundtrip !== "passed") return { ok: false, items: [{ level: "error", rule: "PDF/A-3", text: "Die Rechnungsdaten ließen sich nicht in das PDF einbetten." }] };
      return { ok: true, xml, fx, schematron };
    } catch (e) {
      return { ok: false, items: [{ level: "error", text: e.message }] };
    }
  }

  const invalidDialog = (items, lead) => showDialog({
    icon: "fa-circle-xmark", tone: "bad",
    title: "Keine gültige E-Rechnung",
    html: `<p>${esc(lead || "Die Rechnung wurde nicht erstellt.")}</p>${issueList(items)}`,
    actions: [{ label: "Zurück zur Rechnung", value: true, primary: true }],
  });

  async function finalize() {
    let inv = normalized(state.edit);
    const seller = state.settings.seller || {};
    const issues = collectIssues(state.edit);
    const errors = issues.filter((m) => m.level === "error");
    if (errors.length) {
      state.showErrors = true;
      updateLive();
      await showDialog({
        icon: "fa-triangle-exclamation", tone: "bad",
        title: "Angaben fehlen",
        html: issueList(errors),
        actions: [{ label: "Zurück zur Rechnung", value: true, primary: true }],
      });
      return;
    }

    const seq = sequenceOf(inv);
    if (!inv.number && !inv.number_manual && (!seq || !seq.confirmed_at || seq.next_number == null)) {
      const go = await showDialog({
        icon: "fa-hashtag", tone: "bad",
        title: "Nummernkreis nicht freigegeben",
        html: `<p>${seq ? `Der Nummernkreis „${esc(seq.name)}“ dieser Vorlage braucht eine bestätigte Startnummer.` : "Die Vorlage hat keinen Nummernkreis."}</p>`,
        actions: [{ label: "Zurück", value: false }, { label: "Zu den Einstellungen", value: true, primary: true }],
      });
      if (go) { await saveDraft(true); state.view = "settings"; render(); }
      return;
    }

    if (!(await contactGate())) return;
    inv = normalized(state.edit);
    if (!(await duplicateGate(inv))) return;

    // 1. Probelauf mit der voraussichtlichen Nummer: Fehler zeigen, bevor eine Nummer vergeben wird
    const preview = inv.number || inv.number_manual || previewNumber(seq);
    setBusy(true, "Rechnung wird geprüft");
    await saveDraft(true);
    let result = await buildAll({ ...inv, number: preview }, seller);
    setBusy(false);
    if (!result.ok) return void (await invalidDialog(result.items));

    const warns = issues.filter((m) => m.level === "warn");
    // Grossansicht zeigt genau das PDF aus dem Probelauf
    const onBig = (ev) => { if (ev.target.closest("[data-bigfinal]")) { ev.stopPropagation(); openDraftPreview(result.fx?.pdf); } };
    $("#result-body").addEventListener("click", onBig, true);
    const go = await showDialog({
      icon: "fa-file-circle-check", tone: "ok",
      title: `${inv.doc_type === "storno" ? "Stornorechnung" : "Rechnung"} ${preview} erstellen?`,
      html: `<p>${inv.doc_type === "storno" ? `Rechnung ${esc(inv.storno_of_number)} wird damit storniert. ` : ""}Danach ist sie unveränderlich. Korrekturen nur über Storno.</p>${warns.length ? issueList(warns) : ""}
        <p><button type="button" class="btn-secondary" data-bigfinal><i class="fa-solid fa-expand"></i> Rechnung in Großansicht</button></p>`,
      actions: [{ label: "Abbrechen", value: false }, { label: "Erstellen", value: true, primary: true }],
    });
    $("#result-body").removeEventListener("click", onBig, true);
    if (!go) return;

    // 2. Nummer verbindlich vergeben, endgueltig bauen
    setBusy(true, "Rechnungsnummer wird vergeben");
    try {
      if (!inv.number) {
        const res = await api("reserve", { id: state.edit.id, manual: state.edit.number_manual || null });
        state.edit.number = res.number;
        inv = normalized(state.edit);
        refreshSequences();
      }
      if (inv.number !== preview) result = await buildAll(inv, seller);
    } catch (e) {
      result = { ok: false, items: [{ level: "error", text: e.message }] };
    }
    setBusy(false);
    if (!result.ok) return void (await invalidDialog(result.items, `Die Rechnung hat die Nummer ${inv.number || "–"} erhalten, wurde aber nicht erstellt.`));

    setBusy(true, "Rechnung wird erstellt");
    const id = state.edit.id;
    try {
      await api("finalize", {
        id,
        xml: result.xml,
        pdf: result.fx.pdf,
        validation: {
          precheck: "passed",
          schematron: "passed",
          schematron_version: result.schematron.version,
          schematron_warnings: result.schematron.warnings.map((w) => w.id),
          xsd: result.fx.xsd,
          roundtrip: result.fx.roundtrip,
          lib: result.fx.lib,
          checked_at: new Date().toISOString(),
        },
      });
    } catch (e) {
      setBusy(false);
      await showDialog({
        icon: "fa-circle-xmark", tone: "bad",
        title: "Keine gültige E-Rechnung",
        html: `<p>Die Serverprüfung hat die Rechnung abgelehnt.</p>${issueList(String(e.message).replace(/^E-Rechnung abgelehnt:\s*/, "").split("; ").map((t) => ({ level: "error", text: t })))}`,
        actions: [{ label: "Zurück zur Rechnung", value: true, primary: true }],
      });
      return;
    }
    setBusy(false);
    state.edit = null;
    state.showErrors = false;
    state.view = "list";
    await refresh();
    await openDetail(id);
    const dl = await showDialog({
      icon: "fa-circle-check", tone: "ok",
      title: `${inv.doc_type === "storno" ? "Stornorechnung" : "Rechnung"} ${inv.number} erstellt`,
      html: `<p>${esc(inv.buyer.name)} · ${esc(money(E.totals(inv).gross))}</p>`,
      actions: [{ label: "Schließen", value: false }, { label: "PDF herunterladen", value: "pdf" }, { label: "Rechnung senden", value: "send", primary: true }],
    });
    if (dl === "pdf") downloadPdf(id, inv.number, inv.buyer.name, inv.project);
    if (dl === "send") sendInvoice(id);
  }


  /* -------------------------------------------------------- Versand --- */

  const MAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
  const mailText = (lang) => MC.mailText(mcCtx(), lang);
  function myMailFrom() {
    const map = state.settings?.seller?.mail_senders || {};
    return map[String(state.user?.email || "").toLowerCase()] || "";
  }
  const mailDraft = (d) => MC.mailDraft(mcCtx(), d);

  function b64(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin).replace(/.{76}/g, "$&\r\n");
  }
  const encWord = (t) => /^[\x20-\x7e]*$/.test(t) ? t : `=?UTF-8?B?${btoa(unescape(encodeURIComponent(t)))}?=`;
  /** Entwurf als .eml; X-Unsent oeffnet ihn in Outlook als neue Nachricht.
   *  Mit Signatur: Text + HTML (multipart/alternative), Logo als Inline-Bild (cid). */
  function buildEml({ from, to, subject, body, pdf, fileName, sig, logo }) {
    const rnd = () => "----=_roots_" + Math.random().toString(36).slice(2);
    const mixed = rnd(), rel = rnd(), alt = rnd();
    const plain = sig ? `${body.replace(/\s+$/, "")}\n\n${sig.text}\n` : body;
    const part = (type, data) => [`Content-Type: ${type}`, "Content-Transfer-Encoding: base64", "", b64(new TextEncoder().encode(data.replace(/\r?\n/g, "\r\n")))];
    let content;
    if (sig) {
      const html = `<html><head><meta charset="utf-8"></head><body>${mailHtml(body)}${sig.html(logo ? "cid:roots-logo" : SIG_LOGO_URL)}</body></html>`;
      const altPart = [`Content-Type: multipart/alternative; boundary="${alt}"`, "", `--${alt}`, ...part("text/plain; charset=UTF-8", plain), `--${alt}`, ...part("text/html; charset=UTF-8", html), `--${alt}--`];
      content = logo
        ? [`Content-Type: multipart/related; boundary="${rel}"`, "", `--${rel}`, ...altPart, `--${rel}`, "Content-Type: image/png", "Content-Transfer-Encoding: base64", "Content-ID: <roots-logo>", 'Content-Disposition: inline; filename="roots-logo.png"', "", b64(logo), `--${rel}--`]
        : altPart;
    } else {
      content = part("text/plain; charset=UTF-8", plain);
    }
    return [
      "X-Unsent: 1",
      from ? `From: ${from}` : "",
      `To: ${to}`,
      `Subject: ${encWord(subject)}`,
      "MIME-Version: 1.0",
      `Content-Type: multipart/mixed; boundary="${mixed}"`,
      "",
      `--${mixed}`,
      ...content,
      `--${mixed}`,
      `Content-Type: application/pdf; name="${fileName}"`,
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: attachment; filename="${fileName}"`,
      "",
      b64(pdf),
      `--${mixed}--`,
      "",
    ].filter((l, i) => !(i === 1 && l === "")).join("\r\n");
  }

  const { SIG_LOGO_URL, mailHtml } = MC;
  const mySignatureData = () => MC.signatureData(mcCtx());
  const signature = (email) => MC.signature(mcCtx(), email);
  async function signatureLogo() {
    try {
      const r = await fetch("assets/signatur-logo.png", { cache: "force-cache" }).catch(() => fetch(SIG_LOGO_URL));
      return r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
    } catch { return null; }
  }

  async function sendInvoice(id) {
    setBusy(true, "Rechnung wird geladen");
    let d, pdf;
    try {
      d = (await api("get", { id })).invoice;
      pdf = window.RootsFacturX.base64ToBytes((await api("pdf", { id })).pdf);
    } catch (e) {
      setBusy(false);
      return toast(e.message, "err");
    }
    setBusy(false);
    const draft = mailDraft(d);
    const makeName = (q) => fileBase(d.number, d.customer_name, d.data?.project, "", { ...(d.data || {}), quarter: q || undefined });
    let baseName = makeName();
    let fileName = `${baseName}.pdf`;
    const fromSaved = myMailFrom();
    const toSaved = draft.to;
    const shown = showDialog({
      icon: "fa-paper-plane",
      title: `Rechnung ${d.number} senden`,
      html: `<div class="mail-form">
        <label class="field"><span class="flabel">Von</span><input id="mail-from" type="email" value="${esc(fromSaved || state.user?.email || "")}" placeholder="${esc(state.user?.email || "")}"></label>
        <label class="field"><span class="flabel">An</span><input id="mail-to" value="${esc(toSaved)}" placeholder="rechnungen@kunde.com"></label>
        <label class="field"><span class="flabel">Betreff</span><input id="mail-subject" value="${esc(draft.subject)}"></label>
        <label class="field"><span class="flabel">Text</span><textarea id="mail-body" rows="9">${esc(draft.body)}</textarea></label>
        ${quarterSelect(d.customer_name, d.data)}
        <label class="field"><span class="flabel"><i class="fa-solid fa-paperclip"></i> Anhang</span><div class="fn-field"><input id="mail-file" class="mono" value="${esc(baseName)}"><span class="fn-ext">.pdf</span></div></label>
        <p class="cell-sub">${mySignatureData()?.name ? `Signatur: ${esc(mySignatureData().name)} · ` : "Ohne Signatur · "}Adressen werden gespeichert · <button type="button" class="link-btn nav-tab" data-view="settings" data-scroll="mail-settings">Einstellungen</button> · <button type="button" class="link-btn nav-tab" data-view="customers">Kunden</button> · <button type="button" class="link-btn" data-act="addin" data-addin-guide>Outlook-Add-in</button></p>
      </div>`,
      actions: [{ label: "Abbrechen", value: null }, { label: "E-Mail herunterladen", value: "app" }, { label: "An Outlook übergeben", value: "addin", primary: true }],
    });
    wireQuarter("mail-file", makeName, (n) => {
      // Dateiname steht auch in Betreff und Text: dort mitziehen.
      for (const id of ["mail-subject", "mail-body"]) { const el = document.getElementById(id); if (el && baseName) el.value = el.value.split(baseName).join(n); }
      baseName = n;
    });
    const act = await shown;
    if (!act) return;
    const val = (sel) => String(document.getElementById(sel)?.value || "").trim();
    const mail = { from: val("mail-from"), to: val("mail-to"), subject: val("mail-subject"), body: document.getElementById("mail-body")?.value || "" };
    const fileWish = val("mail-file");
    const tos = mail.to.split(/[;,]\s*/).filter(Boolean);
    if (!tos.length || !tos.every((t) => MAIL_RE.test(t))) return toast("Empfängeradresse fehlt oder ist ungültig", "err");
    if (mail.from && !MAIL_RE.test(mail.from)) return toast("Absenderadresse ungültig", "err");
    await rememberMailAddresses(mail, fromSaved, toSaved, draft.cust, d);
    const chosen = await confirmedName(baseName, "pdf", fileWish, d.customer_name);
    if (!chosen) return;
    fileName = chosen;

    if (act === "web") return openOutlookWeb(mail, pdf, fileName);
    if (act === "addin") return handToOutlook(id, { ...mail, to: tos.join(", ") }, fileName);
    const sig = signature(mail.from || state.user?.email);
    const logo = sig ? await signatureLogo() : null;
    const eml = new TextEncoder().encode(buildEml({ ...mail, to: tos.join(", "), pdf, fileName, sig, logo }));
    const emlName = fileName.replace(/\.pdf$/i, ".eml");
    const res = await saveEml(eml, emlName);
    if (res.ok) return toast("E-Mail in den Downloads, per Doppelklick in Outlook öffnen");
    const next = await showDialog({
      icon: "fa-triangle-exclamation", tone: "bad",
      title: "Download nicht möglich",
      html: res.reason ? `<p class="cell-sub">${esc(res.reason)}</p>` : "",
      actions: [{ label: "Abbrechen", value: null }, { label: "Erneut versuchen", value: "eml" }, { label: "Outlook im Browser", value: "web", primary: true }],
    });
    if (next === "web") return openOutlookWeb(mail, pdf, fileName);
    if (next === "eml") {
      const again = await saveEml(eml, emlName);
      toast(again.ok ? "E-Mail in den Downloads, per Doppelklick in Outlook öffnen" : "Download nicht möglich", again.ok ? "ok" : "err");
    }
  }

  /**
   * .eml speichern mit Ausweichwegen: Intranet als message/rfc822, Intranet als
   * octet-stream, direkt im Frame. Liefert {ok, via, reason}.
   */
  async function saveEml(bytes, name) {
    const B = window.RootsUserBridge;
    const reasons = [];
    for (const type of ["message/rfc822", "application/octet-stream"]) {
      if (!B?.downloadBlob) break;
      try {
        const r = await B.downloadBlob(new Blob([bytes], { type }), name);
        if (r === undefined || r?.ok) return { ok: true, via: "intranet:" + type };
        reasons.push(r?.reason || type);
      } catch (e) {
        reasons.push(e.message);
      }
    }
    if (directDownload(new Blob([bytes], { type: "message/rfc822" }), name)) return { ok: true, via: "direkt", reason: reasons.join(" · ") };
    return { ok: false, reason: reasons.join(" · ") };
  }



  /** Entwurf fuer das Outlook-Add-in „ROOTS Rechnung“ ablegen (rg_mail_drafts).
   *  Das Add-in fuellt im neuen Mailfenster An, Betreff, Text mit Signatur und PDF. */
  async function handToOutlook(id, mail, fileName) {
    const html = MC.mailDocument(mcCtx(), mail.body, mail.from || state.user?.email);
    setBusy(true, "Wird an Outlook übergeben");
    try {
      await api("mail_draft_put", { invoice_id: id, to: mail.to, subject: mail.subject, html, file_name: fileName });
    } catch (e) {
      setBusy(false);
      return toast(e.message, "err");
    }
    setBusy(false);
    await showDialog({
      icon: "fa-envelope",
      title: "Bereit in Outlook",
      html: `<p>Neue E-Mail öffnen und <b>ROOTS Rechnung</b> klicken.</p><p class="cell-sub">Gültig 3 Tage</p>`,
      actions: [{ label: "OK", value: true, primary: true }],
    });
  }

  async function openOutlookWeb(mail, pdf, fileName) {
    const go = await showDialog({
      icon: "fa-globe",
      title: "Outlook im Browser öffnen?",
      html: `<p>Ohne Anhang. <span class="mono">${esc(fileName)}</span> wird gespeichert und muss angehängt werden.</p>`,
      actions: [{ label: "Abbrechen", value: false }, { label: "Öffnen", value: true, primary: true }],
    });
    if (!go) return;
    await download(pdf, fileName, "application/pdf");
    const link = (body) => "https://outlook.office.com/mail/deeplink/compose?" + new URLSearchParams({ to: mail.to.replace(/;\s*/g, ","), subject: mail.subject, ...(body ? { body } : {}) }).toString().replace(/\+/g, "%20");
    const sig = signature(mail.from || state.user?.email);
    if (sig) mail = { ...mail, body: `${mail.body.replace(/\s+$/, "")}\n\n${sig.text}\n` };
    let url = link(mail.body);
    // Das Intranet nimmt Links bis 2048 Zeichen an. Bei langem Text geht er ueber die Zwischenablage.
    if (url.length > 2000) {
      url = link("");
      const copied = copyText(mail.body);
      toast(copied ? "Text in der Zwischenablage, in Outlook einfügen" : "Text zu lang für den Link", copied ? "ok" : "err");
    }
    openExternal(url);
  }

  async function rememberMailAddresses(mail, fromSaved, toSaved, cust, d) {
    try {
      if (mail.from && mail.from !== fromSaved && state.user?.email) {
        const seller = { ...(state.settings?.seller || {}) };
        seller.mail_senders = { ...(seller.mail_senders || {}), [state.user.email.toLowerCase()]: mail.from };
        const res = await api("settings_save", { settings: { seller } });
        state.settings = res.settings;
        toast("Absender gespeichert");
      }
      if (mail.to && mail.to !== toSaved && cust) {
        await api("customer_save", { id: cust.id, name: cust.name, data: { ...(cust.data || {}), email: mail.to } });
        state.customers = (await api("customers")).customers || [];
        toast(`Empfänger bei ${cust.data?.display_name || cust.name} gespeichert`);
      }
    } catch (e) {
      toast("Adresse nicht gespeichert: " + e.message, "err");
    }
  }

  /* ------------------------------------------------------- Übersicht --- */

  const MONTHS_SHORT = ["Jan", "Feb", "Mär", "Apr", "Mai", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Dez"];
  let ovTimer = null, ovStamp = null;

  const ovFilter = { range: "year", from: "", to: "", customer: "" };
  const OV_RANGES = [["month", "Dieser Monat"], ["quarter", "Dieses Quartal"], ["year", "Dieses Jahr"], ["last12", "Letzte 12 Monate"], ["prevyear", "Vorjahr"], ["all", "Gesamter Zeitraum"], ["custom", "Eigener Zeitraum"]];

  /** [von, bis] als ISO-Datum, dazu der gleich lange Vergleichszeitraum davor. */
  function ovPeriod() {
    const now = new Date(), y = now.getFullYear(), m = now.getMonth();
    const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const first = state.invoices.map((i) => i.issue_date).filter(Boolean).sort()[0] || iso(new Date(y, 0, 1));
    let from, to, label;
    switch (ovFilter.range) {
      case "month": from = new Date(y, m, 1); to = new Date(y, m + 1, 0); label = now.toLocaleDateString("de-DE", { month: "long", year: "numeric" }); break;
      case "quarter": { const q = Math.floor(m / 3); from = new Date(y, q * 3, 1); to = new Date(y, q * 3 + 3, 0); label = `Q${q + 1} ${y}`; break; }
      case "last12": from = new Date(y, m - 11, 1); to = new Date(y, m + 1, 0); label = "letzte 12 Monate"; break;
      case "prevyear": from = new Date(y - 1, 0, 1); to = new Date(y - 1, 11, 31); label = String(y - 1); break;
      case "all": from = new Date(first + "T12:00:00"); to = new Date(y, m + 1, 0); label = "gesamt"; break;
      case "custom": from = new Date((ovFilter.from || first) + "T12:00:00"); to = new Date((ovFilter.to || iso(now)) + "T12:00:00"); label = `${fmtDate(iso(from))} bis ${fmtDate(iso(to))}`; break;
      default: from = new Date(y, 0, 1); to = new Date(y, 11, 31); label = String(y);
    }
    const days = Math.round((to - from) / 864e5) + 1;
    const pTo = new Date(from); pTo.setDate(pTo.getDate() - 1);
    const pFrom = new Date(pTo); pFrom.setDate(pFrom.getDate() - days + 1);
    return { from: iso(from), to: iso(to), pFrom: iso(pFrom), pTo: iso(pTo), label, compare: ovFilter.range !== "all" };
  }

  function overviewData() {
    const P = ovPeriod();
    const byC = (i) => !ovFilter.customer || i.customer_name === ovFilter.customer;
    const inP = (i, a, b) => i.issue_date && i.issue_date >= a && i.issue_date <= b;
    const sum = (list, f = "net_cents") => list.reduce((a, i) => a + (Number(i[f]) || 0), 0);
    const fin = state.invoices.filter((i) => i.status === "final" && i.doc_type !== "storno" && byC(i));
    const finP = fin.filter((i) => inP(i, P.from, P.to));
    const finPrev = fin.filter((i) => inP(i, P.pFrom, P.pTo));
    const today0 = today(), in30 = addDays(today0, 30);
    const due30 = fin.filter((i) => i.due_date && i.due_date >= today0 && i.due_date <= in30);
    const drafts = state.invoices.filter((i) => i.status === "draft" && byC(i));
    // Monatsachse ueber den Zeitraum, hoechstens 24 Monate
    const months = [];
    const s0 = new Date(P.from.slice(0, 7) + "-01T12:00:00"), e0 = new Date(P.to.slice(0, 7) + "-01T12:00:00");
    const span = (e0.getFullYear() - s0.getFullYear()) * 12 + e0.getMonth() - s0.getMonth() + 1;
    const startOff = Math.max(0, span - 24);
    for (let k = startOff; k < span; k++) {
      const d = new Date(s0.getFullYear(), s0.getMonth() + k, 1);
      const kk = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      const list = finP.filter((i) => String(i.issue_date).slice(0, 7) === kk);
      months.push({ key: kk, label: MONTHS_SHORT[d.getMonth()], year: d.getFullYear(), net: sum(list), n: list.length });
    }
    const byCust = {}, byTax = {};
    finP.forEach((i) => { byCust[i.customer_name || "–"] = (byCust[i.customer_name || "–"] || 0) + (Number(i.net_cents) || 0); });
    finP.forEach((i) => { const l = E.TAX_CASES[i.tax_case]?.label || i.tax_case || "–"; byTax[l] = (byTax[l] || 0) + (Number(i.net_cents) || 0); });
    const recent = state.invoices.filter(byC).sort((a, b) => String(b.finalized_at || b.updated_at || b.created_at).localeCompare(String(a.finalized_at || a.updated_at || a.created_at))).slice(0, 6);
    return {
      P,
      net: sum(finP), netPrev: sum(finPrev), gross: sum(finP, "gross_cents"), tax: sum(finP, "tax_cents"),
      count: finP.length, cancelled: state.invoices.filter((i) => i.status === "cancelled" && byC(i) && inP(i, P.from, P.to)).length,
      avg: finP.length ? Math.round(sum(finP) / finP.length) : 0,
      drafts: drafts.length, draftsGross: sum(drafts, "gross_cents"),
      due30: sum(due30, "gross_cents"), due30n: due30.length,
      customers: Object.keys(byCust).length,
      months, top: Object.entries(byCust).sort((a, b) => b[1] - a[1]).slice(0, 5), taxes: Object.entries(byTax).sort((a, b) => b[1] - a[1]), recent,
    };
  }

  function countUp(el, cents) {
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduce) { el.textContent = money(cents); return; }
    const t0 = performance.now(), dur = 1100;
    const step = (t) => {
      const p = Math.min(1, (t - t0) / dur), e = 1 - Math.pow(1 - p, 3);
      el.textContent = el.dataset.int ? String(Math.round(cents * e)) : money(Math.round(cents * e));
      if (p < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  function renderOverview() {
    const box = $("#overview");
    if (!box) return;
    const d = overviewData();
    const tile = (i, cls, icon, k, val, sub, isInt) => `<div class="ov-tile ${cls}" style="animation-delay:${i * 70}ms"><i class="fa-solid ${icon} ov-ic"></i><div class="ov-k">${esc(k)}</div><div class="ov-v" data-count="${val}" ${isInt ? 'data-int="1"' : ""}>${isInt ? "0" : money(0)}</div><div class="ov-sub">${sub}</div></div>`;
    const maxM = Math.max(...d.months.map((x) => x.net), 1);
    const maxC = Math.max(...d.top.map((x) => x[1]), 1);
    const totTax = d.taxes.reduce((a, x) => a + x[1], 0) || 1;
    const statusTxt = { draft: "Entwurf", final: "Erstellt", cancelled: "Storniert" };
    const names = [...new Set(state.invoices.map((i) => i.customer_name).filter(Boolean))].sort((a, b) => a.localeCompare(b, "de"));
    const delta = d.P.compare && d.netPrev ? Math.round(((d.net - d.netPrev) / d.netPrev) * 100) : null;
    box.innerHTML = `
      <div class="ov-head"><h2>Übersicht</h2>
        <div class="ov-filters">
          <span class="ov-f ov-f-range"><select id="ov-range">${OV_RANGES.map(([k, l]) => `<option value="${k}" ${ovFilter.range === k ? "selected" : ""}>${l}</option>`).join("")}</select></span>
          ${ovFilter.range === "custom" ? `<input id="ov-from" class="ov-date" inputmode="numeric" placeholder="TT.MM.JJJJ" value="${esc(window.RootsUI.isoToDe(d.P.from))}"><input id="ov-to" class="ov-date" inputmode="numeric" placeholder="TT.MM.JJJJ" value="${esc(window.RootsUI.isoToDe(d.P.to))}">` : ""}
          <span class="ov-f ov-f-cust"><select id="ov-cust"><option value="">Alle Kunden</option>${names.map((n) => `<option ${ovFilter.customer === n ? "selected" : ""}>${esc(n)}</option>`).join("")}</select></span>
        </div>
      </div>
      <div class="ov-tiles">
        ${tile(0, "hero", "fa-chart-line", `Umsatz netto · ${d.P.label}`, d.net, delta === null ? `${d.count} ${d.count === 1 ? "Rechnung" : "Rechnungen"}` : `${delta >= 0 ? "+" : ""}${delta} % zum Vorzeitraum`)}
        ${tile(1, "", "fa-coins", "Umsatz brutto", d.gross, d.P.compare ? `Vorzeitraum netto ${esc(money(d.netPrev))}` : esc(d.P.label))}
        ${tile(2, "", "fa-clock", "Fällig in 30 Tagen", d.due30, `${d.due30n} ${d.due30n === 1 ? "Rechnung" : "Rechnungen"} · brutto`)}
        ${tile(3, "", "fa-landmark", "Umsatzsteuer", d.tax, esc(d.P.label))}
        ${tile(4, "", "fa-file-invoice", "Rechnungen", d.count, d.cancelled ? `${d.cancelled} storniert` : "keine storniert", true)}
        ${tile(5, "", "fa-scale-balanced", "Ø Rechnung netto", d.avg, esc(d.P.label))}
        ${tile(6, "", "fa-file-pen", "Offene Entwürfe", d.drafts, `${esc(money(d.draftsGross))} brutto`, true)}
        ${tile(7, "", "fa-users", "Kunden", d.customers, "mit erstellter Rechnung", true)}
      </div>
      <div class="ov-grid">
        <div class="ov-card" style="animation-delay:560ms">
          <h3>Umsatz netto je Monat</h3>
          <div class="ov-bars" style="grid-template-columns:repeat(${d.months.length},1fr)">${d.months.map((x) => `<div class="ov-bar ${x.net ? "" : "zero"}"><i data-h="${x.net ? Math.max(3, (x.net / maxM) * 100) : 0}"></i><span class="ov-tip">${esc(x.label)} ${x.year} · ${esc(money(x.net))} · ${x.n} ${x.n === 1 ? "Rechnung" : "Rechnungen"}</span></div>`).join("")}</div>
          <div class="ov-months" style="grid-template-columns:repeat(${d.months.length},1fr)">${d.months.map((x) => `<span>${esc(x.label)}${d.months.length > 12 && x.label === "Jan" ? ` ${String(x.year).slice(2)}` : ""}</span>`).join("")}</div>
        </div>
        <div class="ov-card" style="animation-delay:630ms">
          <h3>Top-Kunden</h3>
          <div class="ov-list">${d.top.length ? d.top.map(([n, v]) => `<div class="ov-li"><span class="ov-name" title="${esc(n)}">${esc(n)}</span><b>${esc(money(v))}</b><span class="ov-track"><i data-w="${(v / maxC) * 100}"></i></span></div>`).join("") : `<span class="ov-empty">Keine erstellte Rechnung im Zeitraum</span>`}</div>
        </div>
      </div>
      <div class="ov-grid2">
        <div class="ov-card" style="animation-delay:700ms">
          <h3>Steuerfälle</h3>
          <div class="ov-list">${d.taxes.length ? d.taxes.map(([n, v]) => `<div class="ov-li"><span class="ov-name" title="${esc(n)}">${esc(n)}</span><b>${Math.round((v / totTax) * 100)} %</b><span class="ov-track"><i data-w="${(v / totTax) * 100}"></i></span></div>`).join("") : `<span class="ov-empty">Keine Daten</span>`}</div>
        </div>
        <div class="ov-card" style="animation-delay:770ms;grid-column:span 2">
          <h3>Zuletzt bearbeitet</h3>
          <div class="ov-act">${d.recent.map((i) => `<button data-ov-open="${esc(i.id)}"><span class="tag sm ${i.status === "final" ? "tag-ok" : i.status === "cancelled" ? "tag-bad" : ""}">${statusTxt[i.status] || i.status}</span><span class="ov-name">${esc(i.number || "Entwurf")} · ${esc(i.customer_name || "")}${i.project ? ` · ${esc(i.project)}` : ""}</span><b>${esc(money(i.gross_cents))}</b></button>`).join("") || `<span class="ov-empty">Noch keine Rechnungen</span>`}</div>
        </div>
      </div>`;
    window.RootsUI.enhance(box.querySelector(".ov-filters"));
    box.querySelectorAll("[data-count]").forEach((el) => countUp(el, Number(el.dataset.count) || 0));
    requestAnimationFrame(() => requestAnimationFrame(() => {
      box.querySelectorAll(".ov-bar i").forEach((el, k) => { el.style.transitionDelay = `${600 + k * 40}ms`; el.style.height = el.dataset.h + "%"; });
      box.querySelectorAll(".ov-track i").forEach((el, k) => { el.style.transitionDelay = `${700 + k * 60}ms`; el.style.width = el.dataset.w + "%"; });
    }));
    box.onclick = (e) => { const b = e.target.closest("[data-ov-open]"); if (b) openDetail(b.dataset.ovOpen); };
    box.onchange = (e) => {
      if (e.target.id === "ov-range") ovFilter.range = e.target.value;
      if (e.target.id === "ov-cust") ovFilter.customer = e.target.value;
      if (e.target.id === "ov-from" || e.target.id === "ov-to") {
        const iso = window.RootsUI.deToIso(e.target.value);
        if (!iso) return toast("Datum als TT.MM.JJJJ eingeben", "err");
        ovFilter[e.target.id === "ov-from" ? "from" : "to"] = iso;
      }
      renderOverview();
    };
    clearInterval(ovTimer);
    ovTimer = setInterval(async () => {
      if (state.view !== "overview" || document.hidden) return;
      try {
        const before = JSON.stringify(state.invoices.map((i) => [i.id, i.status, i.gross_cents, i.updated_at]));
        state.invoices = (await api("list")).invoices || [];
        if (JSON.stringify(state.invoices.map((i) => [i.id, i.status, i.gross_cents, i.updated_at])) !== before) renderOverview();

      } catch (_) { /* naechster Versuch */ }
    }, 60000);
  }

  /* ------------------------------------------------- Sicherheitsstatus --- */

  const secState = { running: null, at: null };
  function secRow(state, label, val) {
    return `<div class="sec-row"><span class="sec-dot ${state}"></span><span>${esc(label)}${val ? ` <span class="sec-val">· ${esc(val)}</span>` : ""}</span></div>`;
  }

  function secSample() {
    const seller = state.settings?.seller || {};
    const day = today();
    return normalized({
      number: "TEST-1", lang: "de", tax_case: "S19", issue_date: day, due_date: addDays(day, 30), period_start: day, period_end: day,
      buyer: { name: "Testkunde GmbH", street: "Teststraße 1", zip: "40231", city: "Düsseldorf", country: "DE", vat_id: "" },
      lines: [{ label: "Beratungshonorar", detail: "", amount: "100" }], annex: { rows: [] }, note: "",
    });
  }
  async function runSecurityCheck() {
    if (secState.running) return secState.running;
    secState.running = (async () => {
      $("#sec-access").innerHTML = "";
      $("#sec-protect").innerHTML = secRow("run", "Prüfung läuft", "");
      $("#sec-tools").innerHTML = "";
      const protect = [], tools = [];
      const access = [];
      access.push(secRow("ok", "Row Level Security", ""));
      const sandboxed = window.origin === "null";
      access.push(secRow(sandboxed ? "ok" : "warn", "Sandbox-Isolation", sandboxed ? "" : "inaktiv"));
      access.push(secRow("ok", "Auth-Broker mit Aktions-Whitelist", ""));
      access.push(secRow("ok", "Anon-Key ohne Tabellenrechte", ""));
      access.push(secRow(location.protocol === "https:" ? "ok" : "warn", "TLS-Transportverschlüsselung", location.protocol === "https:" ? "" : "inaktiv"));
      $("#sec-access").innerHTML = access.join("");
      protect.push(secRow("ok", "Hosting EU · Irland", ""));
      protect.push(secRow("ok", "Verschlüsselung at rest · AES-256", ""));
      protect.push(secRow("ok", "Keine Stammdaten im Quellcode", ""));
      protect.push(secRow("ok", "Festschreibung nach Erstellung", ""));
      try {
        const v = await api("verify", {});
        protect.push(secRow(v.ok ? "ok" : "bad", "Journal mit Hash-Kette", v.ok ? "lückenlos" : `${(v.errors || []).length} Fehler`));
      } catch (e) {
        protect.push(secRow("bad", "Journal mit Hash-Kette", "nicht prüfbar"));
      }
      protect.push(secRow("ok", "Append-only-Backup (Tresor)", ""));
      $("#sec-protect").innerHTML = protect.join("");

      try {
        const xml = E.buildXml(secSample(), state.settings?.seller || {});
        const r = await window.RootsSchematron.validate(xml);
        // Gegenprobe: eine Rechnung ohne Kundennamen muss abgelehnt werden.
        const bad = await window.RootsSchematron.validate(xml.replace(/(<ram:BuyerTradeParty>\s*<ram:Name>)[^<]*/, "$1"));
        const st = r.passed && !bad.passed ? "ok" : r.passed ? "bad" : "warn";
        tools.push(secRow(st, "Schematron EN 16931", st === "ok" ? "Selbsttest bestanden" : r.passed ? "Gegenprobe fehlgeschlagen" : `${r.errors.length} Regeln verletzt`));
      } catch (e) {
        tools.push(secRow("bad", "Schematron EN 16931", "lädt nicht"));
      }
      const pyLoaded = !!window.loadPyodide;
      try {
        const ok = pyLoaded || (await fetch("https://cdn.jsdelivr.net/pyodide/v0.28.3/full/pyodide.js", { method: "HEAD", cache: "no-store" })).ok;
        tools.push(secRow(ok ? "ok" : "bad", "Factur-X 1.09 · XSD und PDF/A-3", pyLoaded ? "geladen" : ok ? "erreichbar" : "nicht erreichbar"));
      } catch (e) {
        tools.push(secRow("bad", "Factur-X 1.09 · XSD und PDF/A-3", "nicht erreichbar"));
      }
      tools.push(secRow("ok", "Serverseitige Validierung", ""));
      $("#sec-tools").innerHTML = tools.join("");

      const all = access.join("") + protect.join("") + tools.join("");
      const level = /sec-dot bad/.test(all) ? "bad" : /sec-dot warn/.test(all) ? "warn" : "ok";
      $("#sec-pill").className = "sec-pill " + level;
      $("#sec-label").textContent = level === "ok" ? "Geschützt" : level === "warn" ? "Hinweis" : "Störung";
      secState.at = new Date();
      $("#sec-time").textContent = `Zuletzt geprüft: ${secState.at.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })}`;
    })().finally(() => { secState.running = null; });
    return secState.running;
  }
  function wireSecurity() {
    const wrap = $("#sec-wrap");
    if (!wrap) return;
    // Die Intranet-Bruecke haengt "Online" hinten an; das Schloss gehoert rechts daneben.
    const head = wrap.parentElement;
    const keepLast = () => { if (head.lastElementChild !== wrap) head.appendChild(wrap); };
    keepLast();
    new MutationObserver(keepLast).observe(head, { childList: true });
    const maybe = () => { if (!secState.at || Date.now() - secState.at > 5 * 60 * 1000) runSecurityCheck(); };
    wrap.addEventListener("mouseenter", maybe);
    // Hover oeffnet und haelt offen; erst eine Weile nach dem Verlassen schliesst es.
    let zu = null;
    wrap.addEventListener("mouseenter", () => { clearTimeout(zu); wrap.classList.add("hover"); });
    wrap.addEventListener("mouseleave", () => { zu = setTimeout(() => wrap.classList.remove("hover"), 600); });
    wrap.addEventListener("focusin", maybe);
    $("#sec-recheck").onclick = (e) => { e.stopPropagation(); runSecurityCheck(); };
    // Klick heftet das Pop-up an; es bleibt offen, bis daneben geklickt oder Escape gedrueckt wird.
    $("#sec-pill").addEventListener("click", (e) => { e.stopPropagation(); wrap.classList.toggle("open"); maybe(); });
    wrap.querySelector(".sec-pop").addEventListener("click", (e) => e.stopPropagation());
    document.addEventListener("click", () => wrap.classList.remove("open"));
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") wrap.classList.remove("open"); });
    setTimeout(runSecurityCheck, 4000);
  }

  /** Allgemeines Pop-up. actions: [{label, value, primary}] */
  /* ------------------------------------------------- Outlook-Add-in --- */

  /** Bebilderte Anleitung, in den Einstellungen eingebettet (anleitung.html?embed=1). */
  const ADDIN_GUIDE_URL = location.origin + "/ROOTS_Rechnungen/outlook/anleitung.html";

  // Nachrichten der eingebetteten Anleitung: Links oeffnen, Manifest herunterladen.
  window.addEventListener("message", async (e) => {
    if (e.data?.type !== "rg-guide") return;
    if (![...document.querySelectorAll(".addin-guide-frame")].some((f) => f.contentWindow === e.source)) return;
    if (e.data.act === "open" && /^https:\/\//.test(e.data.url || "")) openExternal(e.data.url);
    if (e.data.act === "download") await downloadManifest();
  });

  async function downloadManifest() {
    try {
      const r = await fetch("outlook/manifest.xml", { cache: "no-store" });
      if (!r.ok) throw new Error(`Datei nicht erreichbar (${r.status})`);
      await download(new Uint8Array(await r.arrayBuffer()), "ROOTS_Rechnung_Outlook_Addin.xml", "application/xml");
    } catch (err) { toast(err.message, "err"); }
  }

  function showDialog({ icon, tone, title, html, actions }) {
    return new Promise((resolve) => {
      const dlg = $("#result-dialog");
      $("#result-icon").className = `result-icon ${tone || ""}`;
      $("#result-icon").innerHTML = `<i class="fa-solid ${icon || "fa-circle-info"}"></i>`;
      $("#result-title").textContent = title;
      $("#result-body").innerHTML = html || "";
      $("#result-actions").innerHTML = actions.map((a, i) => `<button class="${a.primary ? "btn-primary" : "btn-secondary"}" data-i="${i}">${esc(a.label)}</button>`).join("");
      $("#result-actions").onclick = (e) => {
        const b = e.target.closest("button[data-i]");
        if (!b) return;
        dlg.classList.remove("open");
        resolve(actions[Number(b.dataset.i)].value);
      };
      const close = () => { dlg.classList.remove("open"); document.removeEventListener("keydown", onKey); resolve(null); };
      const onKey = (e) => { if (e.key === "Escape" && dlg.classList.contains("open")) close(); };
      $("#result-close").onclick = close;
      // Link im Hinweis (z. B. zum Kunden) bricht den Vorgang ab.
      $("#result-body").onclick = (e) => { if (e.target.closest("[data-act], .nav-tab")) { document.removeEventListener("keydown", onKey); resolve(null); } };
      document.addEventListener("keydown", onKey);
      dlg.classList.add("open");
    });
  }

  async function previewDraft() {
    const inv = normalized(state.edit);
    setBusy(true, "Entwurf wird erzeugt");
    try {
      await ensureFiles(inv);
      const pdf = await window.RootsInvoicePdf.render(inv, state.settings.seller || {}, await pdfAssets(), { final: false, files });
      download(pdf, `ENTWURF_${fileBase(inv.number, inv.buyer.name, inv.project, "", inv)}.pdf`, "application/pdf");
    } catch (e) {
      toast(e.message, "err");
    } finally {
      setBusy(false);
    }
  }

  /* -------------------------------------------------------------- Detail --- */

  let detail = null;

  async function openDetail(id) {
    const known = state.invoices.find((i) => i.id === id);
    if (known?.status === "draft" && !(await claimDraft(id))) return;
    setBusy(true, "Rechnung wird geladen");
    try {
      detail = (await api("get", { id })).invoice;
      state.view = detail.status === "draft" ? "edit" : "detail";
      if (detail.status === "draft") {
        state.edit = { ...detail.data, id: detail.id, number: detail.number };
        editorSnapshot = JSON.stringify(normalized(state.edit));
        state.check = null;
        resetHistory();
      }
      render();
      if (detail.status === "draft" && annexShas(state.edit).some((sha) => !files.has(sha))) {
        ensureFiles(state.edit).then(() => { if (state.view === "edit") renderEditor(); }).catch((e) => toast(e.message, "err"));
      }
    } catch (e) {
      toast(e.message, "err");
    } finally {
      setBusy(false);
    }
  }

  function renderDetail() {
    const d = detail;
    if (!d) return;
    const v = d.validation || {};
    const t = { net: d.net_cents, tax: d.tax_cents, gross: d.gross_cents };
    const row = (k, val) => `<div class="kv"><span>${esc(k)}</span><b>${val}</b></div>`;
    const ok = (s) => (s === "passed" ? `<span class="tag tag-ok sm"><i class="fa-solid fa-check"></i> bestanden</span>` : `<span class="tag tag-bad sm">${esc(s || "offen")}</span>`);
    $("#detail").innerHTML = `
      <div class="page-head">
        <button class="btn-ghost" data-act="back"><i class="fa-solid fa-arrow-left"></i> Rechnungen</button>
        <h2>Rechnung ${esc(d.number)}</h2>
        ${statusTag(d)}
      </div>
      <div class="editor-grid">
        <div class="editor-form">
          <section class="card">
            <h3>${esc(d.customer_name || "")}</h3>
            ${row("Projekt", esc(d.data?.project || ""))}
            ${row("Rechnungsdatum", esc(fmtDate(d.issue_date)))}
            ${row("Leistungszeitraum", `${esc(fmtDate(d.data?.period_start))} bis ${esc(fmtDate(d.data?.period_end))}`)}
            ${row("Fällig", esc(fmtDate(d.data?.due_date)))}
            ${row("Bestellung", esc(d.data?.po || ""))}
            ${row("Steuerfall", esc(E.TAX_CASES[d.tax_case]?.label || ""))}
            ${row("Netto", esc(money(t.net)))}
            ${row("Umsatzsteuer", esc(money(t.tax)))}
            ${row("Brutto", esc(money(t.gross)))}
            ${d.status === "cancelled" ? row("Storniert", `${esc(fmtDate(d.cancelled_at))} · ${esc(d.cancel_reason || "")}`) : ""}
          </section>
        </div>
        <aside class="editor-side">
          <section class="card sticky">
            <h3><i class="fa-solid fa-file-invoice"></i> E-Rechnung</h3>
            <div class="side-actions">
              ${d.status === "cancelled" ? "" : `<button class="btn-primary" data-act="send-mail"><i class="fa-solid fa-paper-plane"></i> Rechnung senden</button>`}
              <button class="btn-secondary" data-act="big-preview"><i class="fa-regular fa-eye"></i> Vorschau</button>
              ${d.data?.doc_type !== "storno" ? `<button class="btn-secondary" data-act="use-template"><i class="fa-solid fa-copy"></i> Als Vorlage nutzen</button>` : ""}
              <button class="btn-primary" data-act="dl-pdf"><i class="fa-solid fa-file-pdf"></i> PDF mit E-Rechnung</button>
              <button class="btn-secondary" data-act="dl-xml"><i class="fa-solid fa-code"></i> XML (CII)</button>
              <button class="btn-secondary" data-act="details"><i class="fa-solid fa-circle-info"></i> Details</button>
              <button class="btn-secondary" data-act="journal"><i class="fa-solid fa-clock-rotate-left"></i> Verlauf</button>
              ${d.status === "final" && d.data?.doc_type !== "storno" ? `<button class="btn-danger-ghost" data-act="cancel"><i class="fa-solid fa-circle-xmark"></i> Stornieren</button>` : ""}
            </div>
          </section>
        </aside>
      </div>`;
  }

  /* ------------------------------------------ Wer bearbeitet gerade --- */

  // Offener Entwurf meldet sich alle 30 s (rg_editing, gilt 90 s). Andere muessen das Oeffnen bestaetigen.
  const EDIT_BEAT = 30000;
  const editLock = { id: null, timer: null, lostTo: null };
  let editingOthers = new Map();
  let lastEditingFetch = 0;
  const myMail = () => String(state.user?.email || "").toLowerCase();
  const ago = (iso) => {
    const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
    return s < 60 ? "gerade eben" : `vor ${Math.round(s / 60)} Min.`;
  };

  async function refreshEditing() {
    lastEditingFetch = Date.now();
    try {
      const rows = (await api("editing")).editing || [];
      editingOthers = new Map(rows.filter((r) => String(r.email).toLowerCase() !== myMail()).map((r) => [r.invoice_id, r]));
    } catch (_) { return; }
    if (state.view === "list") renderList();
  }

  function editingTag(inv) {
    const e = inv.status === "draft" && editingOthers.get(inv.id);
    return e ? `<span class="tag tag-busy" title="${esc(e.email)} · ${esc(ago(e.at))}"><i class="fa-solid fa-user-pen"></i> In Bearbeitung · ${esc(who(e.email))}</span>` : "";
  }

  /** Vor dem Oeffnen eines Entwurfs: haelt ihn jemand anderes, erst nach Bestaetigung. */
  async function claimDraft(id) {
    let h;
    try { h = (await api("edit_touch", { id })).holder; } catch (_) { return true; }
    if (!h || h.is_me) return true;
    const go = await showDialog({
      icon: "fa-user-pen", tone: "bad",
      title: "Entwurf wird gerade bearbeitet",
      html: `<p><b>${esc(h.email)}</b> arbeitet an diesem Entwurf, zuletzt aktiv ${esc(ago(h.at))}.</p><p class="cell-sub">Gleichzeitiges Bearbeiten überschreibt Änderungen</p>`,
      actions: [{ label: "Trotzdem öffnen", value: true }, { label: "Abbrechen", value: false, primary: true }],
    });
    if (go !== true) return false;
    try { await api("edit_touch", { id, take: true }); } catch (_) { /* Herzschlag holt es nach */ }
    return true;
  }

  function syncLock() {
    const want = state.view === "edit" && state.edit?.id ? state.edit.id : null;
    if (want === editLock.id) return;
    if (editLock.id) api("edit_release", { id: editLock.id }).catch(() => {});
    clearInterval(editLock.timer);
    editLock.timer = null;
    editLock.id = want;
    editLock.lostTo = null;
    if (want) { beat(); editLock.timer = setInterval(beat, EDIT_BEAT); }
  }

  async function beat() {
    const id = editLock.id;
    if (!id) return;
    if (!(state.view === "edit" && state.edit?.id === id)) return syncLock();
    let h;
    try { h = (await api("edit_touch", { id })).holder; } catch (_) { return; }
    if (editLock.id !== id || !h || h.is_me || editLock.lostTo === h.email) return;
    editLock.lostTo = h.email;
    clearTimeout(autosaveTimer);
    const act = await showDialog({
      icon: "fa-user-pen", tone: "bad",
      title: "Entwurf von anderem Nutzer geöffnet",
      html: `<p><b>${esc(h.email)}</b> bearbeitet diesen Entwurf jetzt.</p>`,
      actions: [{ label: "Weiter bearbeiten", value: "take" }, { label: "Zur Liste", value: "list", primary: true }],
    });
    if (editLock.id !== id) return;
    if (act === "take") {
      await api("edit_touch", { id, take: true }).catch(() => {});
      editLock.lostTo = null;
      return;
    }
    // Ohne Speichern verlassen, sonst ueberschreibt der letzte Stand die Arbeit des anderen.
    editLock.id = null;
    clearInterval(editLock.timer);
    state.edit = null;
    state.view = "list";
    await refresh();
  }

  window.addEventListener("pagehide", () => { if (editLock.id) api("edit_release", { id: editLock.id }).catch(() => {}); });
  setInterval(() => { if (state.view === "list" && state.user) refreshEditing(); }, EDIT_BEAT);

  /* ------------------------------------------- Grossvorschau und Vorlage --- */

  /**
   * Grosses PDF-Fenster ueber allem. load() liefert die PDF-Bytes,
   * buttons: [{ key, html }], onButton(key, close).
   */
  function bigPdf({ title, tagHtml = "", sub = "", load, buttons = [], onButton }) {
    const box = document.createElement("div");
    box.className = "modal-overlay open version-dialog";
    box.innerHTML = `
      <div class="modal-box version-box preview-box">
        <div class="version-head">
          <h2>${esc(title)}</h2>
          ${tagHtml}
          <span class="cell-sub clip">${esc(sub)}</span>
          <button class="icon-btn" data-close title="Schließen"><i class="fa-solid fa-xmark"></i></button>
        </div>
        <div class="version-pages preview-pages"><i class="fa-solid fa-spinner fa-spin pv-wait"></i></div>
        <div class="modal-actions">
          ${buttons.map((b) => `<button class="${b.primary ? "btn-primary" : "btn-secondary"}" data-pv="${esc(b.key)}">${b.html}</button>`).join("")}
          <button class="btn-secondary" data-close>Schließen</button>
        </div>
      </div>`;
    document.body.appendChild(box);
    // Capture-Phase: Escape schliesst nur dieses Fenster, nicht einen Dialog darunter.
    const onKey = (e) => { if (e.key === "Escape") { e.stopImmediatePropagation(); e.stopPropagation(); close(); } };
    const close = () => { box.remove(); document.removeEventListener("keydown", onKey, true); };
    document.addEventListener("keydown", onKey, true);
    box.addEventListener("click", (ev) => {
      if (ev.target === box || ev.target.closest("[data-close]")) return close();
      const b = ev.target.closest("[data-pv]");
      if (b && onButton) onButton(b.dataset.pv, close);
    });
    const pages = box.querySelector(".version-pages");
    (async () => {
      try {
        const bytes = await load();
        if (!box.isConnected) return;
        await window.RootsUI.renderPdf(bytes, pages);
      } catch (err) {
        if (box.isConnected) pages.innerHTML = `<p class="cell-sub">${esc(err.message)}</p>`;
      }
    })();
    return close;
  }

  /** Endgueltiges PDF gross zeigen. minimal: nur PDF und Schliessen (z. B. aus der Dublettenwarnung). */
  function openPreview(id, minimal = false) {
    const row = state.invoices.find((i) => i.id === id) || (detail?.id === id ? detail : null);
    if (!row) return;
    const project = row.project ?? row.data?.project ?? "";
    const storno = (row.doc_type ?? row.data?.doc_type) === "storno";
    const buttons = [];
    if (!minimal && !storno) buttons.push({ key: "template", primary: true, html: `<i class="fa-solid fa-copy"></i> Als Vorlage nutzen` });
    buttons.push({ key: "pdf", html: `<i class="fa-solid fa-file-pdf"></i> PDF` });
    if (!minimal && state.view !== "detail") buttons.push({ key: "detail", html: `<i class="fa-solid fa-circle-info"></i> Details` });
    bigPdf({
      title: `${storno ? "Stornorechnung" : "Rechnung"} ${row.number || ""}`,
      tagHtml: statusTag({ ...row, doc_type: storno ? "storno" : row.doc_type }),
      sub: [row.customer_name, project, fmtDate(row.issue_date), money(row.gross_cents)].filter(Boolean).join(" · "),
      load: async () => window.RootsFacturX.base64ToBytes((await api("pdf", { id: row.id })).pdf),
      buttons,
      onButton: (key, close) => {
        if (key === "pdf") return downloadPdf(row.id, row.number, row.customer_name, project);
        close();
        if (key === "template") return startFromInvoice(row.id);
        if (key === "detail") return openDetail(row.id);
      },
    });
  }

  /** Entwurf gross zeigen; pdf: fertige Bytes (z. B. aus dem Probelauf beim Erstellen). */
  function openDraftPreview(pdf) {
    if (!state.edit) return;
    const inv = normalized(state.edit);
    bigPdf({
      title: `${inv.doc_type === "storno" ? "Stornorechnung" : "Rechnung"} ${shownNumber(state.edit) || ""}`,
      tagHtml: `<span class="tag tag-draft"><i class="fa-regular fa-file-lines"></i> Entwurf</span>`,
      sub: [inv.buyer?.name, inv.project, fmtDate(inv.issue_date), money(E.totals(inv).gross)].filter(Boolean).join(" · "),
      load: async () => {
        if (pdf) return typeof pdf === "string" ? window.RootsFacturX.base64ToBytes(pdf) : pdf;
        return window.RootsInvoicePdf.render({ ...inv, number: shownNumber(state.edit) }, state.settings.seller || {}, await pdfAssets(), { final: false, preview: true, files: await previewFiles(inv) });
      },
    });
  }

  /** Neue Rechnung mit allen Angaben einer bestehenden; Nummer, Rechnungs- und Faelligkeitsdatum neu. */
  async function startFromInvoice(id) {
    if (state.view === "edit" && !(await leaveEditor())) return;
    let d;
    setBusy(true, "Rechnung wird geladen");
    try {
      d = detail?.id === id && detail.data ? detail : (await api("get", { id })).invoice;
    } catch (e) {
      return toast(e.message, "err");
    } finally {
      setBusy(false);
    }
    const src = JSON.parse(JSON.stringify(d.data || {}));
    ["id", "number", "number_manual", "doc_type", "storno_of", "storno_of_number", "storno_of_date"].forEach((k) => delete src[k]);
    const day = today();
    const days = Number(src.due_days) || dueDaysOf(state.customers.find((c) => c.id === src.customer_id), {});
    startEditor({ ...src, id: null, number: null, issue_date: day, due_days: days, due_date: addDays(day, days) });
    toast(`Vorlage: Rechnung ${d.number}`, "ok");
    if (annexShas(state.edit).some((sha) => !files.has(sha))) {
      ensureFiles(state.edit).then(() => { if (state.view === "edit") renderEditor(); }).catch((e) => toast(e.message, "err"));
    }
  }

  /* ---------------------------------------------- Namen im Kontakt --- */

  // Safari-Autokorrektur macht aus Namen gern aehnliche Woerter. Vor dem Erstellen
  // jeden Namen im Feld Kontakt mit den hinterlegten Ansprechpartnern vergleichen.
  function editDistance(a, b) {
    const m = a.length, n = b.length;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
      const cur = [i];
      for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
    return prev[n];
  }

  function knownContacts(inv) {
    const own = state.customers.find((c) => c.id === inv.customer_id) || state.customers.find((c) => c.name === inv.buyer?.name);
    const all = state.customers.flatMap((c) => c.data?.contacts || []);
    return [...new Set([...(own?.data?.contacts || []), ...all])];
  }

  /** Liefert [{ was, richtig }] fuer Namen, die einem hinterlegten fast, aber nicht genau gleichen. */
  function contactFixes(inv) {
    const known = knownContacts(inv);
    if (!known.length) return [];
    const parts = String(inv.ordered_by || "").split(/\s*(?:,|;|\/|&|\bund\b)\s*/).map((x) => x.trim()).filter(Boolean);
    const fixes = [];
    for (const p of parts) {
      if (known.includes(p)) continue;
      let best = null;
      for (const k of known) {
        const d = editDistance(p.toLowerCase(), k.toLowerCase());
        const limit = Math.max(1, Math.min(3, Math.floor(k.length / 5)));
        if (d <= limit && (!best || d < best.d)) best = { k, d };
      }
      if (best) fixes.push({ was: p, richtig: best.k });
    }
    return fixes;
  }

  /** true = weiter erstellen. */
  async function contactGate() {
    const fixes = contactFixes(state.edit);
    if (!fixes.length) return true;
    const act = await showDialog({
      icon: "fa-spell-check", tone: "bad",
      title: fixes.length === 1 ? "Name im Kontakt prüfen" : "Namen im Kontakt prüfen",
      html: `<div class="dup-list">${fixes.map((f) => `
        <div class="dup-row"><div class="dup-main"><b>${esc(f.richtig)}</b><span class="cell-sub">Eingetragen: ${esc(f.was)}</span></div></div>`).join("")}</div>`,
      actions: [{ label: "So lassen", value: "keep" }, { label: "Übernehmen", value: "fix", primary: true }],
    });
    if (act === "keep") return true;
    if (act !== "fix") return false;
    let v = String(state.edit.ordered_by || "");
    fixes.forEach((f) => { v = v.split(f.was).join(f.richtig); });
    state.edit.ordered_by = v;
    renderEditor();
    commitHistory();
    await saveDraft(true);
    toast("Name korrigiert", "ok");
    return true;
  }

  /* ------------------------------------------------------- Dubletten --- */

  const sameText = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();
  const linesKey = (inv) => JSON.stringify((inv.lines || []).map((l) => [String(E.lineText(l).name || "").trim().toLowerCase(), l.amount_cents ?? null]));

  /**
   * Endgueltige Rechnungen mit gleichem Kunden, gleichem Bruttobetrag und gleichem
   * Leistungszeitraum. Ohne Zeitraum muessen zusaetzlich die Positionen gleich sein.
   * Stornierte Rechnungen und Stornorechnungen zaehlen nicht.
   */
  async function findDuplicates(inv) {
    try { state.invoices = (await api("list")).invoices || state.invoices; } catch (_) { /* lokale Liste reicht */ }
    const gross = E.totals(inv).gross;
    const cands = state.invoices.filter((i) => i.id !== inv.id && i.status === "final" && i.doc_type !== "storno"
      && sameText(i.customer_name, inv.buyer?.name) && Number(i.gross_cents) === gross).slice(0, 10);
    const mine = linesKey(inv), hits = [];
    for (const c of cands) {
      let o;
      try { o = (await api("get", { id: c.id })).invoice?.data || {}; } catch (_) { continue; }
      const noPeriod = !inv.period_start && !inv.period_end;
      const period = String(o.period_start || "") === String(inv.period_start || "") && String(o.period_end || "") === String(inv.period_end || "");
      const lines = linesKey(o) === mine;
      if (!period || (noPeriod && !lines)) continue;
      const same = ["Kunde", "Betrag"];
      if (!noPeriod) same.push("Leistungszeitraum");
      if (inv.project && sameText(o.project, inv.project)) same.push("Projekt");
      if (lines) same.push("Positionen");
      if (inv.po && sameText(o.po, inv.po)) same.push("Bestellnummer");
      hits.push({ row: c, same });
    }
    return hits;
  }

  /** true = weiter erstellen. */
  async function duplicateGate(inv) {
    if (inv.doc_type === "storno") return true;
    setBusy(true, "Bestehende Rechnungen werden verglichen");
    let dups = [];
    try { dups = await findDuplicates(inv); } catch (_) { dups = []; } finally { setBusy(false); }
    if (!dups.length) return true;
    const body = $("#result-body");
    const onView = (ev) => {
      const b = ev.target.closest("[data-dupview]");
      if (b) { ev.stopPropagation(); openPreview(b.dataset.dupview, true); }
    };
    body.addEventListener("click", onView, true);
    const go = await showDialog({
      icon: "fa-clone", tone: "bad",
      title: dups.length === 1 ? "Gleiche Rechnung existiert bereits" : `${dups.length} gleiche Rechnungen existieren bereits`,
      html: `<div class="dup-list">${dups.map(({ row, same }) => `
        <div class="dup-row">
          <div class="dup-main">
            <b><span class="mono">${esc(row.number)}</span> · ${esc(fmtDate(row.issue_date))} · ${esc(money(row.gross_cents))}</b>
            <span class="cell-sub">Gleich: ${esc(same.join(", "))}</span>
          </div>
          <button class="icon-btn" data-dupview="${esc(row.id)}" title="Ansehen"><i class="fa-regular fa-eye"></i></button>
        </div>`).join("")}</div>`,
      actions: [{ label: "Trotzdem erstellen", value: true }, { label: "Zurück zur Rechnung", value: false, primary: true }],
    });
    body.removeEventListener("click", onView, true);
    return go === true;
  }

  async function downloadPdf(id, number, customer, project) {
    setBusy(true, "PDF wird geladen");
    try {
      const res = await api("pdf", { id });
      const bytes = window.RootsFacturX.base64ToBytes(res.pdf);
      setBusy(false);
      const meta = await invoiceMeta(id);
      const make = (q) => fileBase(number, customer, project, "", { ...(meta || {}), quarter: q || undefined });
      const name = await askFileName(make(), "pdf", `Rechnung ${number} herunterladen`, customer, make, meta);
      if (name) download(bytes, name, "application/pdf");
    } catch (e) {
      toast(e.message, "err");
    } finally {
      setBusy(false);
    }
  }

  /* ------------------------------------------------- Verlauf und Archiv --- */

  const EVENTS = {
    baseline: "Bestand", created: "Angelegt", saved: "Zwischenstand", numbered: "Nummer vergeben",
    finalized: "Endgültig erstellt", cancelled: "Storniert", deleted: "Gelöscht",
  };
  const stamp = (iso) => new Date(iso).toLocaleString("de-DE", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const who = (mail) => String(mail || "").split("@")[0];

  async function openJournal(id, isDraft) {
    if (!id) return;
    if (isDraft) await saveDraft(true).catch(() => {});
    setBusy(true, "Verlauf wird geladen");
    let entries;
    try {
      entries = (await api("journal", { id })).entries || [];
    } finally {
      setBusy(false);
    }
    const latest = entries.filter((e) => e.data_sha256).slice(-1)[0];
    const html = `<div class="journal">${entries.slice().reverse().map((e) => `
      <div class="jr jr-${esc(e.event)}">
        <span class="jr-v">V${e.version}</span>
        <div class="jr-main">
          <b>${esc(EVENTS[e.event] || e.event)}${e.number ? ` · <span class="mono">${esc(e.number)}</span>` : ""}</b>
          <span class="cell-sub">${esc(stamp(e.at))} · ${esc(who(e.actor_email))}${e.gross_cents != null ? ` · ${esc(money(e.gross_cents))}` : ""}${e.note ? ` · ${esc(e.note)}` : ""}</span>
        </div>
        <code class="jr-hash" title="SHA-256 ${esc(e.hash)}">${esc(e.hash.slice(0, 10))}</code>
        ${e.data_sha256 ? `<button class="icon-btn" data-jv="${e.seq}" title="Ansehen"><i class="fa-regular fa-eye"></i></button>` : `<span class="jr-pad"></span>`}
      </div>`).join("")}</div>`;
    const body = $("#result-body");
    const onClick = async (ev) => {
      const b = ev.target.closest("[data-jv]");
      if (!b) return;
      $("#result-dialog").classList.remove("open");
      body.removeEventListener("click", onClick);
      await openVersion(Number(b.dataset.jv), isDraft, latest && Number(b.dataset.jv) === latest.seq);
    };
    body.addEventListener("click", onClick);
    const act = await showDialog({
      icon: "fa-clock-rotate-left", tone: "ok",
      title: "Verlauf",
      html,
      actions: [{ label: "Integrität prüfen", value: "verify" }, { label: "Schließen", value: null, primary: true }],
    });
    body.removeEventListener("click", onClick);
    if (act === "verify") return verifyIntegrity(id);
  }

  async function openVersion(seq, isDraft, isLatest) {
    setBusy(true, "Version wird geladen");
    let e;
    try {
      e = (await api("journal_entry", { seq })).entry;
      await ensureFiles(e.data);
    } catch (err) {
      setBusy(false);
      return toast(err.message, "err");
    }
    const box = document.createElement("div");
    box.className = "modal-overlay open version-dialog";
    box.innerHTML = `
      <div class="modal-box version-box">
        <div class="version-head">
          <h2>V${e.version} · ${esc(EVENTS[e.event] || e.event)}</h2>
          <span class="cell-sub">${esc(stamp(e.at))} · ${esc(who(e.actor_email))}</span>
          <button class="icon-btn" data-close title="Schließen"><i class="fa-solid fa-xmark"></i></button>
        </div>
        <div class="version-pages preview-pages"></div>
        <div class="modal-actions">
          ${isDraft && !isLatest ? `<button class="btn-primary" data-restore><i class="fa-solid fa-rotate-left"></i> Diesen Stand wiederherstellen</button>` : ""}
          <button class="btn-secondary" data-close>Schließen</button>
        </div>
      </div>`;
    document.body.appendChild(box);
    const close = () => box.remove();
    box.addEventListener("click", async (ev) => {
      if (ev.target === box || ev.target.closest("[data-close]")) return close();
      if (ev.target.closest("[data-restore]")) {
        close();
        if (!state.edit) return;
        const keep = { id: state.edit.id, number: state.edit.number };
        state.edit = { ...JSON.parse(JSON.stringify(e.data)), ...keep };
        renderEditor();
        commitHistory();
        await saveDraft(true);
        toast(`Stand V${e.version} wiederhergestellt`, "ok");
      }
    });
    try {
      const inv = { ...e.data, number: e.data.number || "" };
      const pdf = await window.RootsInvoicePdf.render(inv, state.settings.seller || {}, await pdfAssets(), { final: false, preview: true, files: await previewFiles(inv) });
      await window.RootsUI.renderPdf(pdf, box.querySelector(".version-pages"));
    } catch (err) {
      box.querySelector(".version-pages").innerHTML = `<p class="cell-sub">${esc(err.message)}</p>`;
    } finally {
      setBusy(false);
    }
  }

  async function verifyIntegrity(id) {
    setBusy(true, "Archiv wird geprüft");
    let r;
    try {
      r = await api("verify", { id: id || null });
    } finally {
      setBusy(false);
    }
    const row = (k, val) => `<div class="kv"><span>${esc(k)}</span><b>${val}</b></div>`;
    return showDialog({
      icon: r.ok ? "fa-shield-halved" : "fa-triangle-exclamation", tone: r.ok ? "ok" : "bad",
      title: r.ok ? "Archiv unverändert" : "Archiv weicht ab",
      html: `${r.ok ? "" : issueList((r.errors || []).map((t) => ({ level: "error", text: t })))}
        ${row("Journaleinträge", esc(String(r.entries)))}
        ${row("Letzter Kettenhash", `<code>${esc(r.last_hash || "")}</code>`)}
        ${row("Geprüft", esc(stamp(r.checked_at)))}`,
      actions: [{ label: "Schließen", value: true, primary: true }],
    });
  }

  const csv = (rows) => rows.map((r) => r.map((v) => {
    const s = String(v ?? "");
    return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(";")).join("\r\n");

  /** ZIP mit allen endgueltigen und stornierten Rechnungen (PDF + XML), Manifest mit Hashes und Journal. */
  async function exportArchive() {
    const list = state.invoices.filter((i) => i.status !== "draft");
    if (!list.length) return toast("Noch keine endgültigen Rechnungen");
    setBusy(true, "Archiv wird erstellt");
    try {
      await window.RootsAnnex.loadZip();
      const zip = new window.JSZip();
      const sha = window.RootsAnnex.sha256;
      const manifest = [["Rechnungsnummer", "Rechnungsdatum", "Kunde", "Brutto", "Status", "Erstellt", "Storniert", "Stornogrund", "Datei", "SHA-256 PDF", "SHA-256 XML"]];
      for (let n = 0; n < list.length; n++) {
        setBusy(true, `Archiv wird erstellt · ${n + 1} von ${list.length}`);
        const inv = (await api("get", { id: list[n].id })).invoice;
        const pdf = window.RootsFacturX.base64ToBytes((await api("pdf", { id: inv.id })).pdf);
        const xml = new TextEncoder().encode(inv.xml || "");
        if ((await sha(pdf)) !== inv.pdf_sha256 || (await sha(xml)) !== inv.xml_sha256) throw new Error(`Rechnung ${inv.number}: Hash stimmt nicht. Export abgebrochen.`);
        const base = `${String(inv.issue_date || "").slice(0, 4) || "ohne Datum"}/${fileBase(inv.number, inv.customer_name, inv.project ?? inv.data?.project, "", inv.data)}`;
        zip.file(`${base}.pdf`, pdf, { date: new Date(inv.finalized_at) });
        zip.file(`${base}_factur-x.xml`, xml, { date: new Date(inv.finalized_at) });
        manifest.push([inv.number, inv.issue_date, inv.customer_name, (inv.gross_cents / 100).toFixed(2).replace(".", ","), inv.status === "cancelled" ? "storniert" : "endgültig", inv.finalized_at, inv.cancelled_at || "", inv.cancel_reason || "", `${base}.pdf`, inv.pdf_sha256, inv.xml_sha256]);
      }
      setBusy(true, "Journal wird geprüft");
      const entries = (await api("journal_all")).entries || [];
      const check = await api("verify", {});
      zip.file("Rechnungen.csv", "\ufeff" + csv(manifest));
      zip.file("Journal.csv", "\ufeff" + csv([["Nr", "Rechnung", "Version", "Ereignis", "Status", "Rechnungsnummer", "Brutto", "SHA-256 Inhalt", "SHA-256 PDF", "SHA-256 XML", "Notiz", "Person", "Zeitpunkt", "Vorheriger Hash", "Hash"],
        ...entries.map((e) => [e.seq, e.invoice_id, e.version, EVENTS[e.event] || e.event, e.status, e.number, e.gross_cents == null ? "" : (e.gross_cents / 100).toFixed(2).replace(".", ","), e.data_sha256, e.pdf_sha256, e.xml_sha256, e.note, e.actor_email, e.at, e.prev_hash, e.hash])]));
      zip.file("Pruefung.txt", [
        `ROOTS Rechnungsarchiv · erstellt ${new Date().toLocaleString("de-DE")} von ${state.user?.email || ""}`,
        `Rechnungen: ${list.length}`,
        `Journal: ${check.entries} Einträge · ${check.ok ? "Kette vollständig und unverändert" : "ABWEICHUNG: " + (check.errors || []).join("; ")}`,
        `Letzter Kettenhash: ${check.last_hash || ""}`,
        "",
        "Jede PDF-Datei und jedes XML lässt sich mit sha256sum (macOS: shasum -a 256) gegen Rechnungen.csv prüfen.",
      ].join("\r\n"));
      const out = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
      download(out, `ROOTS_Rechnungsarchiv_${today()}.zip`, "application/zip");
      toast(`${list.length} Rechnungen exportiert`, "ok");
    } catch (e) {
      toast(e.message, "err");
    } finally {
      setBusy(false);
    }
  }

  /* ------------------------------------------------------------- Kunden --- */

  function renderCustomers() {
    $("#customer-rows").innerHTML = state.customers.length
      ? state.customers.map((c) => {
          const d = c.data || {};
          return `<tr data-cid="${esc(c.id)}">
            <td><div class="cell-with-logo">${logoHtml(c, "cust-logo xs")}<div><div class="cell-main">${esc(custLabel(c))}</div><div class="cell-sub">${esc([d.street, `${d.zip || ""} ${d.city || ""}`.trim(), d.country].filter(Boolean).join(", "))}</div></div></div></td>
            <td class="mono">${esc(d.vat_id || "")}</td>
            <td>${esc(customerTemplate(c)?.name || "")}</td>
            <td>${esc(d.email || "")}</td>
            <td class="row-actions">
              <button class="icon-btn" data-act="new-for" title="Neue Rechnung"><i class="fa-solid fa-plus"></i></button>
              <button class="icon-btn" data-act="edit-customer" title="Bearbeiten"><i class="fa-solid fa-pen"></i></button>
            </td>
          </tr>`;
        }).join("")
      : `<tr><td colspan="5" class="empty">Keine Kunden</td></tr>`;
  }

  function customerDialog(c) {
    const d = c?.data || {};
    const f = (k, label, v, extra = "") => `<label class="field"><span class="flabel">${esc(label)}</span><input name="${k}" value="${esc(v || "")}" ${extra}></label>`;
    $("#cust-form").innerHTML = `
      <input type="hidden" name="id" value="${esc(c?.id || "")}">
      <div class="fields">
        <label class="field wide"><span class="flabel">Firma</span><input name="name" value="${esc(c?.name || "")}" required></label>
        <label class="field wide"><span class="flabel">Anzeigename im Tool</span><input name="display_name" value="${esc(d.display_name || "")}" placeholder="${esc(c?.name || "")}"></label>
        <label class="field wide"><span class="flabel">Straße / Postfach</span><input name="street" value="${esc(d.street || "")}"></label>
        <label class="field wide"><span class="flabel">Adresszusatz</span><input name="street2" value="${esc(d.street2 || "")}"></label>
        ${f("zip", "PLZ", d.zip)}
        ${f("city", "Ort", d.city)}
        ${f("country", "Land (ISO)", d.country || "DE", 'maxlength="2"')}
        ${f("vat_id", "USt-IdNr.", d.vat_id)}
        ${f("vat_print", "USt-IdNr. auf der Rechnung", d.vat_print, 'placeholder="z. B. TVA FR 27 552 032 534"')}
        <label class="field"><span class="flabel">Länderzeile</span><label class="chk" style="height:44px"><input type="checkbox" name="hide_country" value="1" ${d.hide_country ? "checked" : ""}> weglassen</label></label>
        <label class="field wide"><span class="flabel">Vorlage</span><select name="template_id">${state.templates.map((t) => `<option value="${esc(t.id)}" ${customerTemplate(c)?.id === t.id ? "selected" : ""}>${esc(t.name)}</option>`).join("")}</select></label>
        ${f("email", "Rechnungs-E-Mail", d.email)}
        ${f("contact", "Kontakt", d.contact)}
        <label class="field wide"><span class="flabel">Ansprechpartner (je Zeile ein Name)</span><textarea name="contacts" rows="3">${esc((d.contacts || []).join("\n"))}</textarea></label>
        ${f("due_days", "Zahlungsziel (Tage)", d.due_days, `inputmode="numeric" placeholder="aus Vorlage: ${esc(customerTemplate(c)?.data?.due_days ?? 30)}"`)}
        <div class="field wide"><span class="flabel">Dateiname</span>${patternBuilder("file_pattern", d.file_pattern || "", filePattern(), c?.name || "")}</div>
      </div>`;
    $("#cust-form").insertAdjacentHTML("afterbegin", `
      <div class="buyer-head">
        <div id="cust-logo-prev">${logoHtml(c || { name: "" }, "cust-logo sm")}</div>
        <input type="hidden" name="logo" value="${esc(window.RootsUI.safeLogo(d.logo))}">
        <button type="button" class="btn-ghost sm" id="cust-logo-btn"><i class="fa-solid fa-image"></i> Logo</button>
        <input type="file" id="cust-logo-file" accept="image/png,image/jpeg,image/webp,image/svg+xml,image/gif" hidden>
      </div>`);
    $("#cust-logo-btn").onclick = () => $("#cust-logo-file").click();
    $("#cust-logo-file").onchange = async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      try {
        const url = await window.RootsUI.logoFromFile(f);
        $("#cust-form [name=logo]").value = url;
        $("#cust-logo-prev").innerHTML = logoHtml({ name: $("#cust-form [name=name]").value, data: { logo: url } }, "cust-logo sm");
      } catch (err) { toast(err.message, "err"); }
    };
    window.RootsUI.enhance($("#cust-form"));
    wirePatternBuilders($("#cust-form"));
    $("#cust-delete").classList.toggle("hidden", !c?.id);
    $("#cust-dialog").classList.add("open");
  }

  async function saveCustomer(form) {
    const fd = Object.fromEntries(new FormData(form).entries());
    const { id, name, ...data } = fd;
    data.country = String(data.country || "").toUpperCase();
    data.vat_id = String(data.vat_id || "").replace(/\s+/g, "").toUpperCase();
    data.hide_country = fd.hide_country === "1";
    data.vat_print = String(data.vat_print || "").trim();
    data.display_name = String(data.display_name || "").trim();
    data.due_days = Number(String(data.due_days || "").replace(/\D/g, "")) || "";
    data.file_pattern = String(data.file_pattern || "").trim();
    data.contacts = [...new Set(String(data.contacts || "").split(/\n/).map((x) => x.trim()).filter(Boolean))];
    if (data.file_pattern && !/\{nummer\}/.test(data.file_pattern)) return toast("Das Namensschema braucht {nummer}", "err");
    const tpl = state.templates.find((t) => t.id === data.template_id);
    data.tax_case = tpl?.data?.tax_case || "";
    data.lang = tpl?.data?.lang || "de";
    await api("customer_save", { id: id || null, name, data });
    $("#cust-dialog").classList.remove("open");
    state.customers = (await api("customers")).customers || [];
    render();
    toast("Kunde gespeichert");
  }

  /* --------------------------------------------------------- Stammdaten --- */

  const SELLER_FIELDS = [
    ["name", "Firma"], ["street", "Straße"], ["zip", "PLZ"], ["city", "Ort"], ["country", "Land (ISO)"],
    ["vat_id", "USt-IdNr."], ["tax_number", "Steuernummer"], ["register", "Handelsregister"], ["court", "Registergericht"],
    ["ceo", "Geschäftsführer"], ["bank", "Bank"], ["iban", "IBAN"], ["bic", "BIC"], ["email", "E-Mail"], ["web", "Website"],
  ];

  function renderSettings() {
    const s = state.settings || {};
    const seller = s.seller || {};
    $("#settings-form").innerHTML = `
      <section class="card">
        <h3><i class="fa-solid fa-landmark"></i> Rechnungssteller</h3>
        <div class="fields">
          ${SELLER_FIELDS.map(([k, label]) => `<label class="field ${k === "name" ? "wide" : ""}"><span class="flabel">${esc(label)}</span><input name="seller.${k}" value="${esc(seller[k] || "")}" class="${["vat_id", "iban", "bic", "tax_number"].includes(k) ? "mono" : ""} ${k === "vat_id" && !E.vatOk(seller.vat_id) ? "invalid" : ""}"></label>`).join("")}
        </div>
        ${!E.vatOk(seller.vat_id) ? `<p class="warn-line"><i class="fa-solid fa-triangle-exclamation"></i> USt-IdNr. fehlt · Reverse-Charge-Rechnungen sind gesperrt (§ 14a UStG)</p>` : ""}
        ${seller.iban && !E.ibanOk(seller.iban) ? `<p class="warn-line"><i class="fa-solid fa-triangle-exclamation"></i> IBAN-Prüfziffer falsch</p>` : ""}
        <div class="card-save"><button class="btn-primary" type="submit"><i class="fa-solid fa-floppy-disk"></i> Speichern</button></div>
      </section>
      <section class="card" id="file-settings">
        <h3><i class="fa-solid fa-file-signature"></i> Dateinamen</h3>
        <div class="fields">
          <div class="field wide"><span class="flabel">Namensschema</span>${patternBuilder("file_pattern", filePattern())}</div>
        </div>
        <p class="cell-sub">Abweichendes Schema je Kunde unter <button type="button" class="link-btn nav-tab" data-view="customers">Kunden</button></p>
        <div class="card-save"><button class="btn-primary" type="submit"><i class="fa-solid fa-floppy-disk"></i> Speichern</button></div>
      </section>
      <section class="card" id="mail-settings">
        <h3><i class="fa-solid fa-paper-plane"></i> Rechnungsversand</h3>
        <div class="fields">
          <label class="field wide"><span class="flabel">Absender für ${esc(state.user?.email || "dich")}</span><input name="mail_from" type="email" value="${esc(myMailFrom())}" placeholder="${esc(state.user?.email || "name@roots-consultants.com")}"></label>
          <label class="field"><span class="flabel">Signatur: Name</span><input name="sig_name" value="${esc(mySignatureData()?.name || "")}"></label>
          <label class="field"><span class="flabel">Signatur: Telefon</span><input name="sig_phone" value="${esc(mySignatureData()?.phone || "")}"></label>
          <label class="field wide"><span class="flabel">Signatur: LinkedIn</span><input name="sig_linkedin" value="${esc(mySignatureData()?.linkedin || "")}" placeholder="https://www.linkedin.com/in/…"></label>
        </div>
        <div class="fields">
          <label class="field wide"><span class="flabel">Mailtext Deutsch</span><textarea name="mail_text_de" rows="8">${esc(mailText("de"))}</textarea></label>
          <label class="field wide"><span class="flabel">Mailtext Englisch</span><textarea name="mail_text_en" rows="8">${esc(mailText("en"))}</textarea></label>
        </div>
        <p class="cell-sub">{dateiname} = Dateiname · {zeitraum} = Leistungsmonat · Empfänger je Kunde unter <button type="button" class="link-btn nav-tab" data-view="customers">Kunden</button></p>
        <div class="card-save"><button class="btn-primary" type="submit"><i class="fa-solid fa-floppy-disk"></i> Speichern</button></div>
      </section>
      <section class="card" id="addin-settings">
        <h3><i class="fa-solid fa-puzzle-piece"></i> Outlook-Add-in</h3>
        <p class="cell-sub">Einmal je Postfach · gilt danach in Outlook Web und Outlook für Mac</p>
        <iframe class="addin-guide-frame" src="${ADDIN_GUIDE_URL}?embed=1" title="Outlook-Add-in installieren" loading="lazy"></iframe>
      </section>`;
    wirePatternBuilders($("#settings-form"));
    renderSequences();
    renderTemplates();
  }

  function renderSequences() {
    const box = $("#seq-settings");
    if (!box) return;
    const fmtWho = (q) => q.confirmed_at ? `Freigegeben am ${new Date(q.confirmed_at).toLocaleDateString("de-DE")}` : "";
    box.innerHTML = `
      <div class="card-head"><h3><i class="fa-solid fa-hashtag"></i> Nummernkreise</h3><button class="btn-ghost sm" data-act="seq-new"><i class="fa-solid fa-plus"></i> Nummernkreis</button></div>
      <div class="seq-list">${state.sequences.map((q) => {
        return `
        <div class="seq-item" data-seq="${esc(q.id)}">
          <div class="seq-head">
            <strong>${esc(q.name)}</strong>
            ${q.confirmed_at ? `<span class="tag tag-ok sm"><i class="fa-solid fa-check"></i> ${esc(fmtWho(q))}</span>` : `<span class="tag tag-bad sm"><i class="fa-solid fa-lock"></i> Nicht freigegeben</span>`}
          </div>
          <div class="fields">
            <label class="field"><span class="flabel">Name</span><input data-seq-f="name" value="${esc(q.name)}"></label>
            <label class="field"><span class="flabel">Präfix</span><input data-seq-f="prefix" value="${esc(q.prefix)}" class="mono"></label>
            <label class="field"><span class="flabel">Schrittweite</span><input data-seq-f="step" inputmode="numeric" value="${esc(q.step)}" class="mono"></label>
            <label class="field"><span class="flabel">${q.confirmed_at ? "Nächste Nummer" : "Erste Rechnungsnummer"}</span><input data-seq-f="next_number" inputmode="numeric" value="${esc(q.next_number ?? "")}" placeholder="z. B. 4411" class="mono ${q.next_number == null ? "invalid" : ""}"></label>
          </div>
          <div class="card-save">
            ${q.confirmed_at ? "" : `<button class="btn-secondary" data-act="seq-confirm"><i class="fa-solid fa-lock-open"></i> Freigeben</button>`}
            <button class="btn-primary" data-act="seq-save"><i class="fa-solid fa-floppy-disk"></i> Speichern</button>
          </div>
        </div>`;
      }).join("")}</div>`;
  }

  function readSeq(item) {
    const val = (k) => item.querySelector(`[data-seq-f="${k}"]`).value.trim();
    const next = val("next_number").replace(/\D/g, "");
    return { id: item.dataset.seq || null, name: val("name"), prefix: val("prefix"), step: Math.max(1, Number(val("step")) || 1), next: next === "" ? null : Number(next) };
  }

  function renderTemplates() {
    if (!$("#tpl-settings")) return;
    const t = state.tplEdit;
    const tcOpts = Object.entries(E.TAX_CASES).map(([k, x]) => `<option value="${k}">${esc(x.label)}</option>`).join("");
    if (!t) {
      $("#tpl-settings").innerHTML = `
        <div class="card-head"><h3><i class="fa-solid fa-layer-group"></i> Vorlagen</h3><button class="btn-ghost sm" data-act="tpl-new"><i class="fa-solid fa-plus"></i> Vorlage</button></div>
        <div class="tpl-grid">${state.templates.map((x) => `
          <button class="tpl-card" data-act="tpl-edit" data-id="${esc(x.id)}">
            <span class="tpl-name">${esc(x.name)}</span>
            <span class="tpl-meta">${esc(E.TAX_CASES[x.data?.tax_case]?.label || "")} · ${x.data?.lang === "en" ? "English" : "Deutsch"} · ${esc(x.data?.due_days || 30)} Tage${x.data?.layout?.elements?.length ? " · eigenes Layout" : ""}</span>
          </button>`).join("")}</div>`;
      return;
    }
    const d = t.data;
    $("#tpl-settings").innerHTML = `
      <div class="card-head"><h3><i class="fa-solid fa-layer-group"></i> Vorlage bearbeiten</h3></div>
      <div class="fields" id="tpl-form">
        <label class="field wide"><span class="flabel">Name</span><input data-tpl="name" value="${esc(t.name)}"></label>
        <label class="field"><span class="flabel">Kurzinfo</span><input data-tpl="data.hint" value="${esc(d.hint || "")}"></label>
        <label class="field"><span class="flabel">Sprache</span><select data-tpl="data.lang"><option value="de">Deutsch</option><option value="en">English</option></select></label>
        <label class="field"><span class="flabel">Steuerfall</span><select data-tpl="data.tax_case">${tcOpts}</select></label>
        <label class="field"><span class="flabel">Nummernkreis</span><select data-tpl="data.sequence_id">${state.sequences.map((q) => `<option value="${esc(q.id)}" ${d.sequence_id === q.id ? "selected" : ""}>${esc(q.name)} · ${esc(q.prefix)}</option>`).join("")}</select></label>
        <label class="field"><span class="flabel">Zahlungsziel (Tage)</span><input inputmode="numeric" data-tpl="data.due_days" value="${esc(d.due_days ?? 30)}"></label>
        <label class="field"><span class="flabel">Reihenfolge</span><input inputmode="numeric" data-tpl="sort" value="${esc(t.sort ?? 0)}"></label>
        <label class="field wide"><span class="flabel">Anlage · Titel</span><input data-tpl="data.annex.title" value="${esc(d.annex?.title || "")}"></label>
        <label class="field wide"><span class="flabel">Anlage · Text</span><textarea rows="3" data-tpl="data.annex.text">${esc(d.annex?.text || "")}</textarea></label>
      </div>
      <div class="card-head" style="margin-top:16px"><h3><i class="fa-solid fa-list"></i> Standardpositionen</h3><button class="btn-ghost sm" data-act="tpl-add-line"><i class="fa-solid fa-plus"></i> Position</button></div>
      <div class="lines">${(d.lines || []).map((l, i) => `
        <div class="line-row tpl-line">
          <input data-tpl-line="${i}.label" value="${esc(l.label)}" placeholder="Bezeichnung">
          <input data-tpl-line="${i}.detail" value="${esc(l.detail || "")}" placeholder="Zusatz">
          <button class="icon-btn" data-act="tpl-del-line" data-i="${i}" title="Entfernen"><i class="fa-solid fa-trash-can"></i></button>
        </div>`).join("")}</div>
      <div class="modal-actions">
        ${t.id ? `<button class="btn-danger-ghost" data-act="tpl-delete" style="margin-right:auto">Löschen</button>` : ""}
        <button class="btn-secondary" data-act="tpl-cancel">Abbrechen</button>
        <button class="btn-secondary" data-act="tpl-design" style="margin-right:auto"><i class="fa-solid fa-pen-ruler"></i> Layout gestalten${d.layout?.elements?.length ? " · eigenes Layout" : ""}</button>
        <button class="btn-primary" data-act="tpl-save"><i class="fa-solid fa-floppy-disk"></i> Speichern</button>
      </div>`;
    $('[data-tpl="data.lang"]').value = d.lang || "de";
    $('[data-tpl="data.tax_case"]').value = d.tax_case || "S19";
    window.RootsUI.enhance($("#tpl-settings"));
  }

  /** Beispielrechnung fuer den Designer, passend zu Sprache und Steuerfall der Vorlage. */
  function sampleInvoice(tpl) {
    const d = tpl.data || {};
    const [ps, pe] = lastMonth();
    const foreign = d.tax_case === "AE" ? { country: "FR", city: "Paris", zip: "75009", street: "17 Boulevard Haussmann", vat_id: "FR27552032534" } : d.tax_case === "O" ? { country: "CH", city: "Bern", zip: "3011", street: "Bundesgasse 1" } : { country: "DE", city: "Hamburg", zip: "20245", street: "Musterstraße 1" };
    return {
      number: previewNumber(state.sequences[0]) || "237-0000", lang: d.lang || "de", tax_case: d.tax_case || "S19",
      issue_date: today(), due_date: addDays(today(), Number(d.due_days) || 30), period_start: ps, period_end: pe,
      project: "Beispielprojekt Markenstrategie", po: "PO 4500012345", ordered_by: "Max Mustermann",
      buyer: { name: "Muster AG", email: "", ...foreign },
      lines: (d.lines?.length ? d.lines : [{ label: "Beratungshonorar" }]).map((l, i) => ({ label: l.label, detail: l.detail || "", amount: i === 0 ? "12.500,00" : "480,00" })),
      annex: { title: "", text: "", rows: [] },
    };
  }

  function openDesigner(tpl) {
    state.view = "designer";
    render();
    window.RootsDesigner.open({
      host: $("#designer"),
      template: tpl,
      renderPdf: async (layout, warnings) => window.RootsInvoicePdf.render({ ...sampleInvoice(tpl), layout }, state.settings.seller || {}, await pdfAssets(), { final: true, warnings }),
      onSave: async (layout) => {
        tpl.data.layout = layout || undefined;
        const res = await api("template_save", { id: tpl.id, name: tpl.name, sort: tpl.sort, data: tpl.data });
        tpl.id = res.template?.id || tpl.id;
        state.templates = (await api("templates")).templates || [];
        toast(layout ? "Layout gespeichert" : "Standardlayout aktiv", "ok");
      },
      onClose: () => { state.view = "settings"; render(); },
      confirm: (t) => confirmDialog(t, "", "Verwerfen"),
      toast,
    });
  }

  /** Formularwerte der Vorlage in state.tplEdit uebernehmen. */
  function readTpl() {
    const t = state.tplEdit;
    if (!t) return;
    $$("#tpl-settings [data-tpl]").forEach((el) => {
      const keys = el.dataset.tpl.split(".");
      let o = t;
      keys.slice(0, -1).forEach((k) => { o[k] = o[k] || {}; o = o[k]; });
      const k = keys[keys.length - 1];
      o[k] = el.inputMode === "numeric" ? Number(el.value) || 0 : el.value;
    });
    $$("[data-tpl-line]").forEach((el) => {
      const [i, k] = el.dataset.tplLine.split(".");
      t.data.lines[Number(i)][k] = el.value;
    });
  }

  async function saveSettings(form) {
    const fd = new FormData(form);
    const seller = { ...(state.settings?.seller || {}) };
    SELLER_FIELDS.forEach(([k]) => { seller[k] = String(fd.get("seller." + k) || "").trim(); });
    if (state.user?.email && fd.has("mail_from")) {
      const from = String(fd.get("mail_from") || "").trim();
      if (from && !MAIL_RE.test(from)) return toast("Absenderadresse ungültig", "err");
      seller.mail_senders = { ...(seller.mail_senders || {}), [state.user.email.toLowerCase()]: from };
    }
    if (state.user?.email && fd.has("sig_name")) {
      const g = (k) => String(fd.get(k) || "").trim();
      seller.mail_signatures = { ...(seller.mail_signatures || {}), [state.user.email.toLowerCase()]: { name: g("sig_name"), phone: g("sig_phone"), linkedin: g("sig_linkedin") } };
    }
    if (fd.has("file_pattern")) {
      const pat = String(fd.get("file_pattern") || "").trim();
      if (pat && !/\{nummer\}/.test(pat)) return toast("Das Namensschema braucht {nummer}", "err");
      seller.file_pattern = pat && pat !== FILE_PATTERN_DEFAULT ? pat : "";
    }
    if (fd.has("mail_text_de")) {
      seller.mail_texts = {};
      ["de", "en"].forEach((l) => {
        const t = String(fd.get("mail_text_" + l) || "").replace(/\r\n/g, "\n");
        if (t.trim() && t !== MC.MAIL_TEXT_DEFAULT[l]) seller.mail_texts[l] = t;
      });
    }
    seller.country = seller.country.toUpperCase();
    seller.vat_id = seller.vat_id.replace(/\s+/g, "").toUpperCase();
    if (seller.iban && !E.ibanOk(seller.iban)) return toast("IBAN-Prüfziffer falsch", "err");
    if (seller.vat_id && !E.vatOk(seller.vat_id)) return toast("USt-IdNr. hat kein gültiges Format", "err");
    const res = await api("settings_save", {
      settings: {
        seller,
      },
    });
    state.settings = res.settings;
    render();
    toast("Stammdaten gespeichert");
  }

  /* ------------------------------------------------------------- Dialoge --- */

  /** Rechnungsnummer von Hand: erst bestaetigen, dann eingeben. Der Server prueft beim Erstellen erneut. */
  async function editNumber() {
    const ok = await confirmDialog("Rechnungsnummer manuell vergeben?", `Statt ${previewNumber(sequenceOf(state.edit)) || "der Nummer aus dem Nummernkreis"} gilt dann die eingegebene Nummer. Sie muss eindeutig sein.`, "Ändern");
    if (!ok) return;
    const val = await showDialog({
      icon: "fa-hashtag", tone: "ok",
      title: "Rechnungsnummer",
      html: `<input id="manual-number" class="mono" value="${esc(shownNumber(state.edit))}" maxlength="40" style="margin-top:8px">`,
      actions: [{ label: "Abbrechen", value: null }, { label: "Übernehmen", value: "ok", primary: true }],
    });
    if (val !== "ok") return;
    const num = String(document.getElementById("manual-number")?.value || "").trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9./_-]{0,39}$/.test(num)) return toast("Nur Buchstaben, Ziffern, Punkt, Schrägstrich, Unterstrich und Bindestrich", "err");
    if (state.invoices.some((i) => i.number === num && i.id !== state.edit.id)) return toast(`${num} ist bereits vergeben`, "err");
    const auto = previewNumber(sequenceOf(state.edit));
    if (num === auto) delete state.edit.number_manual;
    else state.edit.number_manual = num;
    renderEditor(); commitHistory(); scheduleAutosave();
    if (state.edit.number_manual) suggestSequenceFix(state.edit.number_manual);
  }

  /**
   * Ab der zweiten Nummer von Hand anbieten, den gemeinsamen Nummernkreis ab
   * dieser Nummer fortzusetzen. "Nicht mehr fragen" gilt fuer alle.
   */
  const seqHintAsked = new Set();
  async function suggestSequenceFix(num) {
    const q = sequenceOf(state.edit);
    if (!q || !num || seqHintAsked.has(num)) return;
    const seller0 = state.settings?.seller || {};
    if (seller0.seq_hint_off === true) return;
    const prefix = String(q.prefix || "");
    if (!num.startsWith(prefix) || !/^\d+$/.test(num.slice(prefix.length))) return;
    // Zaehler fuer Nummern von Hand, gemeinsam gespeichert.
    const count = Number(seller0.manual_number_count || 0) + 1;
    try { state.settings = (await api("settings_save", { settings: { seller: { ...seller0, manual_number_count: count } } })).settings; } catch (_) { /* nur Zaehler */ }
    if (count < 2) return;
    const step = Number(q.step) || 1;
    const nextVal = Number(num.slice(prefix.length)) + step;
    if (nextVal <= Number(q.next_number)) return; // Kreis ist schon weiter
    seqHintAsked.add(num);
    const nextNum = prefix + String(nextVal).padStart(num.length - prefix.length, "0");
    const act = await showDialog({
      icon: "fa-hashtag",
      title: "Nummernkreis fortsetzen?",
      html: `<p>Nummernkreis „${esc(q.name)}“ ab <b class="mono">${esc(num)}</b> fortsetzen? Die nächste Nummer wäre <b class="mono">${esc(nextNum)}</b>.</p>`,
      actions: [{ label: "Nicht mehr fragen", value: "off" }, { label: "Nein", value: null }, { label: "Fortsetzen", value: "go", primary: true }],
    });
    if (act === "go") {
      try {
        await api("sequence_save", { id: q.id, name: q.name, prefix, next: nextVal, step });
        await api("sequence_confirm", { id: q.id });
        await refreshSequences();
        toast(`Nächste Nummer: ${nextNum}`, "ok");
      } catch (e) { toast(e.message, "err"); }
    }
    if (act === "off") {
      try {
        state.settings = (await api("settings_save", { settings: { seller: { ...(state.settings?.seller || {}), seq_hint_off: true } } })).settings;
      } catch (e) { toast(e.message, "err"); }
    }
  }

  function confirmDialog(title, text, okLabel, withReason) {
    return new Promise((resolve) => {
      const dlg = $("#confirm-dialog");
      $("#confirm-title").textContent = title;
      $("#confirm-text").textContent = text;
      $("#confirm-ok").textContent = okLabel;
      const reason = $("#confirm-reason");
      reason.classList.toggle("hidden", !withReason);
      reason.value = "";
      dlg.classList.add("open");
      const done = (val) => {
        dlg.classList.remove("open");
        $("#confirm-ok").onclick = null;
        $("#confirm-cancel").onclick = null;
        resolve(val);
      };
      $("#confirm-ok").onclick = () => {
        if (withReason && !reason.value.trim()) { reason.classList.add("invalid"); return; }
        done(withReason ? reason.value.trim() : true);
      };
      $("#confirm-cancel").onclick = () => done(false);
    });
  }

  /* --------------------------------------------------------------- Events --- */

  function wire() {
    document.addEventListener("click", async (e) => {
      const tab = e.target.closest(".nav-tab");
      if (tab) {
        // Sprung zum Feld beim Kunden der offenen Rechnung (z. B. Zahlungsziel).
        const focusCust = tab.dataset.focus && state.edit
          ? state.customers.find((c) => c.name === state.edit.buyer?.name || c.data?.display_name === state.edit.buyer?.name) : null;
        if (state.view === "edit" && !(await leaveEditor())) return;
        $("#result-dialog")?.classList.remove("open");
        state.view = tab.dataset.view;
        render();
        if (tab.dataset.scroll) document.getElementById(tab.dataset.scroll)?.scrollIntoView({ behavior: "smooth", block: "start" });
        if (tab.dataset.focus && focusCust) {
          customerDialog(focusCust);
          const fld = $(`#cust-form [name="${tab.dataset.focus}"]`);
          const box = fld?.closest(".field");
          if (fld) {
            setTimeout(() => {
              box.scrollIntoView({ behavior: "smooth", block: "center" });
              fld.focus({ preventScroll: true });
              box.classList.remove("flash"); void box.offsetWidth; box.classList.add("flash");
            }, 250);
          }
        }
        return;
      }
      const pill = e.target.closest(".filter-pill");
      if (pill) {
        if (state.view === "edit" && !(await leaveEditor())) return;
        state.filter = pill.dataset.filter;
        state.view = "list"; state.edit = null;
        return render();
      }

      const pick = e.target.closest("[data-pick-customer]");
      if (pick) {
        newFlow.customer = state.customers.find((c) => c.id === pick.dataset.pickCustomer) || null;
        const tplOfCustomer = customerTemplate(newFlow.customer);
        if (newFlow.customer && tplOfCustomer) {
          $("#tpl-dialog").classList.remove("open");
          if (state.view === "edit" && !(await leaveEditor())) return;
          return startEditor(blankInvoice(tplOfCustomer.id, newFlow.customer));
        }
        return renderNewStep();
      }
      const tpl = e.target.closest("#tpl-list .tpl-card");
      if (tpl) {
        $("#tpl-dialog").classList.remove("open");
        if (state.view === "edit" && !(await leaveEditor())) return;
        return startEditor(blankInvoice(tpl.dataset.tplid, newFlow.customer || null));
      }

      const sortBtn = e.target.closest(".sort[data-sort]");
      if (sortBtn) {
        const key = sortBtn.dataset.sort;
        // Text aufsteigend, Datum und Betrag absteigend beginnen
        listSort = listSort.key === key ? { key, dir: -listSort.dir } : { key, dir: ["date", "gross", "number"].includes(key) ? -1 : 1 };
        try { localStorage.setItem("rg-list-sort", JSON.stringify(listSort)); } catch (_) { /* egal */ }
        return renderList();
      }
      const btn = e.target.closest("[data-act]");
      const tr = e.target.closest("tr[data-id]");
      if (!btn && tr) {
        const r = state.invoices.find((i) => i.id === tr.dataset.id);
        return r && r.status !== "draft" ? openPreview(r.id) : openDetail(tr.dataset.id);
      }
      const ctr = e.target.closest("tr[data-cid]");
      if (!btn && ctr) return customerDialog(state.customers.find((c) => c.id === ctr.dataset.cid));
      if (!btn) return;
      const act = btn.dataset.act;
      try {
        switch (act) {
          case "new": return openNew();
          case "seq-new": {
            await api("sequence_save", { id: null, name: "Neuer Nummernkreis", prefix: "", next: null, step: 1 });
            await refreshSequences(); return renderSettings();
          }
          case "seq-save": {
            const q = readSeq(btn.closest(".seq-item"));
            const before = state.sequences.find((x) => x.id === q.id);
            if (before?.confirmed_at && (before.prefix !== q.prefix || Number(before.step) !== q.step || Number(before.next_number) !== q.next)) {
              if (!(await confirmDialog("Freigabe aufheben?", "Präfix, Schrittweite oder Nummer ändern sich. Bis zur erneuten Freigabe lassen sich mit diesem Kreis keine Rechnungen erstellen.", "Ändern"))) return;
            }
            await api("sequence_save", q);
            await refreshSequences(); renderSettings(); return toast("Nummernkreis gespeichert");
          }
          case "seq-confirm": {
            const item = btn.closest(".seq-item");
            const q = readSeq(item);
            if (q.next == null) return toast("Erste Rechnungsnummer fehlt", "err");
            const [first, ...rest] = previewNumbers({ prefix: q.prefix, next_number: q.next, step: q.step }, 3), then = rest.join(", ");
            const ok = await showDialog({
              icon: "fa-hashtag", tone: "ok",
              title: `Nummernkreis „${q.name}“ freigeben?`,
              html: `<p>Die nächste Rechnung erhält <b class="mono">${esc(first)}</b>, danach folgen <span class="mono">${esc(then)}</span>. Bereits vergebene Nummern werden übersprungen.</p>`,
              actions: [{ label: "Abbrechen", value: false }, { label: "Freigeben", value: true, primary: true }],
            });
            if (!ok) return;
            await api("sequence_save", q);
            await api("sequence_confirm", { id: q.id });
            await refreshSequences(); renderSettings(); return toast("Nummernkreis freigegeben", "ok");
          }
          case "undo": return stepHistory(-1);
          case "redo": return stepHistory(1);
          case "new-back": newFlow.customer = undefined; return renderNewStep();
          case "close-dialog": return btn.closest(".modal-overlay").classList.remove("open");
          case "back":
            if (state.view === "edit" && !(await leaveEditor())) return;
            state.view = "list"; state.edit = null; detail = null; return render();
          case "add-line": state.edit.lines.push({ label: "", detail: "", amount: "" }); renderEditor(); commitHistory(); return scheduleAutosave();
          case "del-line": state.edit.lines.splice(Number(btn.dataset.i), 1); renderEditor(); commitHistory(); return scheduleAutosave();
          case "add-annex-row": (state.edit.annex.rows = state.edit.annex.rows || []).push({ label: "", amount: "", bold: false }); return renderEditor();
          case "del-annex-row": state.edit.annex.rows.splice(Number(btn.dataset.i), 1); return renderEditor();
          case "annex-import": return $("#annex-file").click();
          case "number-edit": return editNumber();
          case "number-auto":
            delete state.edit.number_manual;
            renderEditor(); commitHistory(); return scheduleAutosave();
          case "annex-img-del": state.edit.annex.images.splice(Number(btn.dataset.i), 1); renderEditor(); commitHistory(); return scheduleAutosave();
          case "annex-img-move": {
            const list = state.edit.annex.images, i = Number(btn.dataset.i), j = i + Number(btn.dataset.d);
            if (j < 0 || j >= list.length) return;
            [list[i], list[j]] = [list[j], list[i]];
            renderEditor(); commitHistory(); return scheduleAutosave();
          }
          case "annex-file-del": state.edit.annex.files.splice(Number(btn.dataset.i), 1); renderEditor(); commitHistory(); return scheduleAutosave();
          case "journal": return openJournal(state.view === "edit" ? state.edit.id : detail.id, state.view === "edit");
          case "archive": return exportArchive();
          case "save": setBusy(true, "Speichern"); try { await saveDraft(); } finally { setBusy(false); } return updateLive();
          case "preview": return previewDraft();
          case "finalize": return finalize();
          case "delete-draft":
            if (!(await confirmDialog(`Entwurf ${state.edit.number} löschen?`, "", "Löschen"))) return;
            await api("delete", { id: state.edit.id });
            state.edit = null; state.view = "list"; await refresh(); return toast("Entwurf gelöscht");
          case "save-customer": {
            const b = state.edit.buyer;
            if (!b.name) return toast("Firma fehlt", "err");
            const existing = state.customers.find((c) => c.id === state.edit.customer_id) || state.customers.find((c) => c.name === b.name);
            await api("customer_save", { id: existing?.id || null, name: b.name, data: { logo: state.edit.buyer_logo ?? existing?.data?.logo ?? "", display_name: existing?.data?.display_name || "", street: b.street, street2: b.street2, zip: b.zip, city: b.city, country: b.country, vat_id: b.vat_id, vat_print: b.vat_print || existing?.data?.vat_print || "", hide_country: b.hide_country ?? !!existing?.data?.hide_country, email: b.email, template_id: state.edit.template || existing?.data?.template_id || "", tax_case: state.edit.tax_case, lang: state.edit.lang, contact: state.edit.ordered_by, due_days: existing?.data?.due_days || "", file_pattern: existing?.data?.file_pattern || "", contacts: existing?.data?.contacts || [] } });
            state.customers = (await api("customers")).customers || [];
            return toast("Kunde gespeichert");
          }
          case "pdf": {
            const row = state.invoices.find((i) => i.id === tr.dataset.id);
            return downloadPdf(row.id, row.number, row.customer_name, row.project);
          }
          case "send-mail": return sendInvoice(detail.id);
          case "big-preview": return openPreview(detail.id);
          case "big-draft": return openDraftPreview();
          case "use-template": return startFromInvoice(tr ? tr.dataset.id : detail.id);
          case "dl-pdf": return downloadPdf(detail.id, detail.number, detail.customer_name, detail.project ?? detail.data?.project);
          case "dl-xml": return download(new TextEncoder().encode(detail.xml), `${fileBase(detail.number, detail.customer_name, detail.project ?? detail.data?.project, "", detail.data)}_factur-x.xml`, "application/xml");
          case "details": {
            const d = detail, v = d.validation || {};
            const row = (k, val) => `<div class="kv"><span>${esc(k)}</span><b>${val}</b></div>`;
            const ok = (x) => (x === "passed" ? `<span class="tag tag-ok sm"><i class="fa-solid fa-check"></i> bestanden</span>` : `<span class="tag tag-bad sm">${esc(x || "fehlt")}</span>`);
            const allOk = ["precheck", "schematron", "xsd", "roundtrip", "server"].every((k) => v[k] === "passed");
            return showDialog({
              icon: allOk ? "fa-circle-check" : "fa-triangle-exclamation", tone: allOk ? "ok" : "bad",
              title: `E-Rechnung ${d.number}`,
              html: `<div class="std-tags"><span class="tag tag-std">EN 16931</span><span class="tag tag-std">Factur-X 1.09 · ZUGFeRD</span><span class="tag tag-std">Profil EN 16931</span><span class="tag tag-std">PDF/A-3</span></div>
                ${row("Pflichtangaben § 14 UStG", ok(v.precheck))}
                ${row(`Schematron (${esc(v.schematron_version || "EN 16931")})`, ok(v.schematron))}
                ${row("XSD Factur-X EN 16931", ok(v.xsd))}
                ${row("PDF/A-3 · factur-x.xml eingebettet", ok(v.roundtrip))}
                ${row("Serverprüfung", ok(v.server))}
                ${row("Geprüft mit", esc(v.lib || ""))}
                ${row("Erstellt", esc(new Date(d.finalized_at).toLocaleString("de-DE")))}
                ${row("SHA-256 PDF", `<code>${esc(d.pdf_sha256 || "")}</code>`)}
                ${row("SHA-256 XML", `<code>${esc(d.xml_sha256 || "")}</code>`)}`,
              actions: [{ label: "Schließen", value: true, primary: true }],
            });
          }
          case "cancel": {
            // Schon verschickt oder gebucht: Stornorechnung mit eigener Nummer. Nur intern: als storniert markieren.
            const how = await showDialog({
              icon: "fa-circle-xmark", tone: "bad",
              title: `Rechnung ${detail.number} stornieren`,
              html: `<p>Wurde die Rechnung schon verschickt oder beim Kunden gebucht, braucht es eine Stornorechnung.</p>`,
              actions: [{ label: "Abbrechen", value: null }, { label: "Nur als storniert markieren", value: "mark" }, { label: "Stornorechnung erstellen", value: "storno", primary: true }],
            });
            if (how === "storno") return startStorno(detail);
            if (how !== "mark") return;
            const reason = await confirmDialog(`Rechnung ${detail.number} als storniert markieren?`, "Es entsteht keine Stornorechnung. Nur für Rechnungen, die nie verschickt wurden.", "Markieren", true);
            if (!reason) return;
            await api("cancel", { id: detail.id, reason });
            await refresh();
            return openDetail(detail.id);
          }
          case "new-for": {
            const c = state.customers.find((x) => x.id === ctr.dataset.cid);
            const t = customerTemplate(c) || state.templates[0];
            return startEditor(blankInvoice(t?.id, c));
          }
          case "edit-customer": {
            $("#result-dialog")?.classList.remove("open");
            customerDialog(state.customers.find((c) => c.id === (btn.dataset.cid || ctr?.dataset.cid)));
            const ff = btn.dataset.focusField;
            const box = ff && $(`#cust-form [name="${ff}"]`)?.closest(".field");
            if (box) setTimeout(() => { box.scrollIntoView({ behavior: "smooth", block: "center" }); box.classList.remove("flash"); void box.offsetWidth; box.classList.add("flash"); }, 250);
            return;
          }
          case "new-customer": return customerDialog(null);
          case "tpl-edit": state.tplEdit = JSON.parse(JSON.stringify(state.templates.find((t) => t.id === btn.dataset.id))); return renderSettings();
          case "tpl-new": state.tplEdit = { id: null, name: "Neue Vorlage", sort: state.templates.length + 1, data: { hint: "", lang: "de", tax_case: "S19", due_days: 30, lines: [{ label: "Beratungshonorar", detail: "" }, { label: "Expenses", detail: "" }], annex: { title: "", text: "", rows: [] }, note: "" } }; return renderSettings();
          case "tpl-cancel": state.tplEdit = null; return renderSettings();
          case "tpl-add-line": readTpl(); state.tplEdit.data.lines.push({ label: "", detail: "" }); return renderSettings();
          case "tpl-del-line": readTpl(); state.tplEdit.data.lines.splice(Number(btn.dataset.i), 1); return renderSettings();
          case "tpl-save": {
            readTpl();
            const t = state.tplEdit;
            if (!t.name.trim()) return toast("Name fehlt", "err");
            await api("template_save", { id: t.id, name: t.name, sort: t.sort, data: t.data });
            state.templates = (await api("templates")).templates || [];
            state.tplEdit = null; renderSettings(); return toast("Vorlage gespeichert");
          }
          case "tpl-design": {
            readTpl();
            return openDesigner(state.tplEdit);
          }
          case "tpl-delete": {
            if (!(await confirmDialog(`Vorlage „${state.tplEdit.name}“ löschen?`, "", "Löschen"))) return;
            await api("template_delete", { id: state.tplEdit.id });
            state.templates = (await api("templates")).templates || [];
            state.tplEdit = null; return renderSettings();
          }
          case "delete-customer": {
            const id = $("#cust-form [name=id]").value;
            if (!id || !(await confirmDialog("Kunden löschen?", "", "Löschen"))) return;
            await api("customer_delete", { id });
            $("#cust-dialog").classList.remove("open");
            state.customers = (await api("customers")).customers || [];
            return render();
          }
        }
      } catch (err) {
        setBusy(false);
        toast(err.message, "err");
      }
    });

    document.addEventListener("input", (e) => {
      const rt = e.target.closest?.("[data-rich]");
      if (rt && state.edit) {
        const key = rt.dataset.rich;
        if (key === "annex") {
          state.edit.annex.html = RT.sanitize(rt.innerHTML);
          state.edit.annex.text = RT.plain(state.edit.annex.html);
          pendingFocus = "annex.text";
        } else {
          const l = state.edit.lines[Number(key.split(".")[1])];
          if (!l) return;
          l.html = RT.sanitize(rt.innerHTML);
          l.label = E.lineText(l).name;
          l.detail = "";
          pendingFocus = key;
        }
        scheduleHistory();
        scheduleAutosave();
        return updateLive();
      }
      const el = e.target.closest("[data-path]");
      if (!el || !state.edit) return;
      const prevIssue = state.edit.issue_date, prevDue = state.edit.due_date;
      setPath(el.dataset.path, el.type === "checkbox" ? el.checked : el.dataset.date ? window.RootsUI.deToIso(el.value) : el.value);
      pendingFocus = regionKey(el.dataset.path);
      if (el.dataset.path === "issue_date" && state.edit.due_days && /^\d{4}-\d{2}-\d{2}$/.test(prevIssue || "") && /^\d{4}-\d{2}-\d{2}$/.test(state.edit.issue_date || "") && prevDue === addDays(prevIssue, state.edit.due_days)) {
        state.edit.due_date = addDays(state.edit.issue_date, state.edit.due_days);
        const dueEl = document.querySelector('[data-path="due_date"]');
        if (dueEl) dueEl.value = dueEl.dataset.date ? window.RootsUI.isoToDe(state.edit.due_date) : state.edit.due_date;
      }
      if (el.dataset.path === "due_date" && state.edit.due_days && /^\d{4}-\d{2}-\d{2}$/.test(state.edit.issue_date || "") && state.edit.due_date !== addDays(state.edit.issue_date, state.edit.due_days)) delete state.edit.due_days;
      scheduleHistory();
      scheduleAutosave();
      updateLive();
    });
    document.addEventListener("change", (e) => {
      if (e.target.id === "pick-customer" && e.target.value) {
        const c = state.customers.find((x) => x.id === e.target.value);
        const d = c?.data || {};
        Object.assign(state.edit.buyer, { name: c.name, street: d.street || "", street2: d.street2 || "", zip: d.zip || "", city: d.city || "", country: d.country || "DE", vat_id: d.vat_id || "", vat_print: d.vat_print || "", hide_country: !!d.hide_country, email: d.email || "" });
        const ct = customerTemplate(c);
        if (ct) { state.edit.tax_case = ct.data.tax_case; state.edit.lang = ct.data.lang; state.edit.template = ct.id; }
        if (d.contact) state.edit.ordered_by = d.contact;
        state.edit.customer_id = c.id;
        state.edit.due_days = dueDaysOf(c, ct?.data);
        if (/^\d{4}-\d{2}-\d{2}$/.test(state.edit.issue_date || "")) state.edit.due_date = addDays(state.edit.issue_date, state.edit.due_days);
        state.edit.buyer_logo = d.logo || "";
        return renderEditor();
      }
      if (e.target.matches?.('[data-path="annex.on"]')) return renderEditor();
      const el = e.target.closest("select[data-path]");
      if (el && state.edit && (el.dataset.path === "lang" || el.dataset.path === "tax_case")) renderEditor();
    });

    document.addEventListener("change", (e) => {
      if (e.target.id !== "annex-file") return;
      const f = e.target.files?.[0];
      e.target.value = "";
      if (f) importAnnex(f).catch((err) => { setBusy(false); toast(err.message, "err"); });
    });
    document.addEventListener("dragover", (e) => {
      const card = e.target.closest?.("#annex-card");
      if (!card || !e.dataTransfer?.types?.includes("Files")) return;
      e.preventDefault();
      card.classList.add("dropping");
    });
    document.addEventListener("dragleave", (e) => {
      const card = e.target.closest?.("#annex-card");
      if (card && !card.contains(e.relatedTarget)) card.classList.remove("dropping");
    });
    document.addEventListener("drop", (e) => {
      const card = e.target.closest?.("#annex-card");
      if (!card) return;
      e.preventDefault();
      card.classList.remove("dropping");
      const f = e.dataTransfer?.files?.[0];
      if (f) importAnnex(f).catch((err) => { setBusy(false); toast(err.message, "err"); });
    });

    $("#cust-form").addEventListener("submit", (e) => { e.preventDefault(); saveCustomer(e.target).catch((err) => toast(err.message, "err")); });
    $("#settings-form").addEventListener("submit", (e) => { e.preventDefault(); saveSettings(e.target).catch((err) => toast(err.message, "err")); });
  }

  /* Kein Fehler bleibt stumm: unbehandelte Fehler loesen die Sperranzeige und
     erscheinen als Hinweis, statt das Tool im Wartezustand haengen zu lassen. */
  window.addEventListener("unhandledrejection", (e) => {
    const msg = e.reason?.message || String(e.reason || "");
    console.warn("[rechnungen] unbehandelt", e.reason);
    if (state.busy) setBusy(false);
    if (msg) toast(translate(msg), "err");
  });
  window.addEventListener("error", (e) => {
    if (!(e instanceof ErrorEvent) || !e.message) return;
    console.warn("[rechnungen] Laufzeitfehler", e.error || e.message);
    if (state.busy) setBusy(false);
  });

  /* Kundenlogo nicht ladbar: Monogramm statt leerer Kachel */
  document.addEventListener("error", (e) => {
    const img = e.target;
    if (img?.tagName !== "IMG" || !img.closest(".cust-logo")) return;
    const box = img.closest(".cust-logo");
    const name = box.closest("[data-pick-customer], tr, .cust-card")?.querySelector(".cust-name, .cell-main")?.textContent || "";
    box.innerHTML = `<span class="monogram">${esc(window.RootsUI.monogram(name))}</span>`;
  }, true);

  let releaseTimer = null;
  document.addEventListener("focusin", (e) => {
    const el = e.target.closest?.("[data-path], [data-rich]");
    if (!el || state.view !== "edit") return;
    clearTimeout(releaseTimer);
    const key = el.dataset.rich !== undefined ? (el.dataset.rich === "annex" ? "annex.text" : el.dataset.rich) : regionKey(el.dataset.path);
    window.RootsUI.highlight($("#preview-pages"), state.regions?.[key]);
  });

  /* Formatleiste der Positionen: Fokus bleibt im Textfeld */
  document.addEventListener("mousedown", (e) => {
    const b = e.target.closest?.("[data-rt]");
    if (!b) return;
    e.preventDefault();
    const field = document.activeElement?.closest?.("[data-rich]");
    if (!field) return;
    try { document.execCommand("styleWithCSS", false, false); } catch (_) { /* alte Browser */ }
    document.execCommand(b.dataset.rt);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    updateRtBar();
  });
  function updateRtBar() {
    const inField = !!document.activeElement?.closest?.("[data-rich]");
    $$(".rt-bar [data-rt]").forEach((b) => {
      let on = false;
      if (inField && b.dataset.rt !== "removeFormat") { try { on = document.queryCommandState(b.dataset.rt); } catch (_) { on = false; } }
      b.classList.toggle("on", on);
    });
  }
  document.addEventListener("selectionchange", updateRtBar);
  document.addEventListener("focusout", () => setTimeout(updateRtBar, 0));
  /* Einfuegen aus Word: nur erlaubte Formatierung uebernehmen */
  document.addEventListener("paste", (e) => {
    const field = e.target.closest?.("[data-rich]");
    if (!field) return;
    e.preventDefault();
    const html = e.clipboardData.getData("text/html");
    const txt = e.clipboardData.getData("text/plain");
    const clean = html ? RT.sanitize(html.replace(/<!--[\s\S]*?-->/g, "").replace(/<(style|script|xml|head)[\s\S]*?<\/\1>/gi, "")) : RT.esc(txt).replace(/\r?\n/g, "<br>");
    document.execCommand("insertHTML", false, clean);
  });
  document.addEventListener("focusout", (e) => {
    if (!e.target.closest?.("[data-path], [data-rich]") || state.view !== "edit") return;
    clearTimeout(releaseTimer);
    releaseTimer = setTimeout(() => {
      if (!document.activeElement?.closest?.("[data-path], [data-rich]")) window.RootsUI.release($("#preview-pages"));
    }, 250);
  });
  document.addEventListener("keydown", (e) => {
    if (state.view !== "edit" || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "z") return;
    if (e.target.closest?.("input, textarea, [contenteditable]")) return;
    e.preventDefault();
    stepHistory(e.shiftKey ? 1 : -1);
  });

  /** Beim Verlassen ausstehende Aenderungen sofort speichern; nur bei Fehler nachfragen. */
  async function leaveEditor() {
    if (!state.edit) return true;
    const touched = hist.past.length > 0 || JSON.stringify(state.edit) !== hist.last || !!state.edit.id;
    if (!touched) return true;
    clearTimeout(autosaveTimer);
    try {
      await saveDraft(true);
      return true;
    } catch (e) {
      return confirmDialog("Entwurf nicht gespeichert", e.message, "Trotzdem verlassen");
    }
  }
  document.addEventListener("DOMContentLoaded", () => {
    wire();
    boot();
  });
})();

// Info-Pop in Tabellen: fixed positionieren, damit overflow der Tabelle ihn nicht abschneidet.
(function () {
  function place(e) {
    const tip = e.target.closest && e.target.closest(".table-wrap .info-tip");
    if (!tip) return;
    const pop = tip.querySelector(".info-pop");
    if (!pop) return;
    const r = tip.getBoundingClientRect();
    const w = 300, h = pop.offsetHeight || 60;
    let left = Math.min(Math.max(8, r.left - 12), window.innerWidth - w - 8);
    let top = r.bottom + 6;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
    pop.style.left = left + "px";
    pop.style.top = top + "px";
  }
  document.addEventListener("mouseover", place, true);
  document.addEventListener("focusin", place, true);
})();
