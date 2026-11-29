/* ROOTS Rechnung: Outlook-Add-in im Verfassen-Fenster.
 * Zeigt die endgueltigen Rechnungen (rg_invoices) und die im Tool vorbereiteten Mails
 * (rg_mail_drafts, nur eigene). Auswahl fuellt An, Betreff, HTML-Text mit Signatur und PDF.
 * Betreff, Text und Signatur kommen aus mailcore.js, wie im Rechnungstool. */
(function () {
  "use strict";

  const SB_URL = "https://csmguwcvzreefluhahyu.supabase.co";
  const SB_ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImNzbWd1d2N2enJlZWZsdWhhaHl1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzY5NjM0ODcsImV4cCI6MjA5MjUzOTQ4N30.Fiafx7XBaQZXUX3bKQIBH7znBHx3B51yL-bftOHsL4Q";
  const MC = window.RootsMailCore;
  const FRESH_MS = 10 * 60 * 1000;
  const INV_COLS = "id,number,status,customer_name,issue_date,gross_cents,finalized_at,cancelled_at,project:data->>project,lang:data->>lang,period_start:data->>period_start,period_end:data->>period_end,customer_id:data->>customer_id,buyer_email:data->buyer->>email,doc_type:data->>doc_type";

  const $ = (id) => document.getElementById(id);
  const esc = MC.esc;
  let storage;
  try { localStorage.setItem("roots-rg-probe", "1"); localStorage.removeItem("roots-rg-probe"); storage = localStorage; } catch { storage = undefined; }
  const sb = window.supabase.createClient(SB_URL, SB_ANON, {
    auth: { persistSession: !!storage, autoRefreshToken: true, detectSessionInUrl: false, storage, storageKey: "roots-rg-outlook" },
  });

  const st = { ctx: null, invoices: [], drafts: [], inserted: new Set(), busyKey: null, animate: true };
  $("year").textContent = String(new Date().getFullYear());

  /* ------------------------------------------------------------ Toasts --- */
  function toast(text, tone = "") {
    const icon = tone === "ok" ? "fa-circle-check" : tone === "err" ? "fa-circle-exclamation" : "fa-circle-info";
    const el = document.createElement("div");
    el.className = "toast" + (tone ? " " + tone : "");
    el.innerHTML = `<i class="fa-solid ${icon}"></i><span>${esc(text)}</span>`;
    $("toasts").appendChild(el);
    setTimeout(() => { el.classList.add("out"); setTimeout(() => el.remove(), 300); }, tone === "err" ? 6000 : 3500);
  }

  /** Office-Callback-API als Promise. */
  function call(fn, ...args) {
    return new Promise((resolve, reject) => {
      fn(...args, (r) => (r.status === Office.AsyncResultStatus.Succeeded ? resolve(r.value) : reject(new Error(r.error?.message || "Outlook hat die Aktion abgelehnt"))));
    });
  }
  const unwrap = ({ data, error }) => {
    if (error) throw new Error(error.message);
    return data;
  };

  const fmtDate = (iso) => (iso ? new Date(String(iso).slice(0, 10) + "T12:00:00").toLocaleDateString("de-DE") : "");
  const fmtEur = (c) => (Number.isFinite(c) ? (c / 100).toLocaleString("de-DE", { style: "currency", currency: "EUR" }) : "");
  function timeLabel(iso) {
    const d = new Date(iso);
    return new Date().toDateString() === d.toDateString()
      ? d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })
      : d.toLocaleString("de-DE", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  }

  /** Zeile aus der Liste als Rechnung im Format von mailcore ({number, customer_name, issue_date, data}). */
  const asInvoice = (r) => ({
    id: r.id, number: r.number, customer_name: r.customer_name, issue_date: r.issue_date, doc_type: r.doc_type,
    data: { project: r.project, lang: r.lang, period_start: r.period_start, period_end: r.period_end, customer_id: r.customer_id, buyer: { email: r.buyer_email }, issue_date: r.issue_date, doc_type: r.doc_type },
  });
  const custLabel = (name) => {
    const c = (st.ctx?.customers || []).find((x) => x.name === name);
    return c?.data?.display_name || name || "";
  };

  /* ----------------------------------------------------------- Ansichten --- */
  function showLogin(err = "") {
    $("app").hidden = true;
    $("reload").hidden = true;
    $("foot-actions").hidden = true;
    $("login").hidden = false;
    $("login-err").hidden = !err;
    $("login-err").innerHTML = err ? `<i class="fa-solid fa-circle-exclamation"></i>${esc(err)}` : "";
    const user = Office.context?.mailbox?.userProfile?.emailAddress;
    if (user && !$("email").value) $("email").value = user;
    ($("email").value ? $("password") : $("email")).focus();
  }

  function skeleton() {
    $("drafts-wrap").hidden = true;
    $("inv-count").textContent = "";
    $("invoices").innerHTML = '<div class="skel"></div><div class="skel"></div><div class="skel"></div>';
  }

  async function load({ auto = false } = {}) {
    const { data: { session } } = await sb.auth.getSession();
    if (!session) return showLogin();
    $("login").hidden = true;
    $("app").hidden = false;
    $("reload").hidden = false;
    $("foot-actions").hidden = false;
    $("who").textContent = session.user.email;
    $("reload").classList.add("spin");
    if (!st.ctx) skeleton();
    try {
      const [settings, customers, invoices, drafts] = await Promise.all([
        sb.from("rg_settings").select("seller").eq("id", 1).maybeSingle().then(unwrap),
        sb.from("rg_customers").select("id,name,data").order("name").then(unwrap),
        sb.from("rg_invoices").select(INV_COLS).eq("status", "final").order("finalized_at", { ascending: false }).limit(300).then(unwrap),
        sb.from("rg_mail_drafts").select("id,invoice_id,to_addr,subject,file_name,created_at,used_at").order("created_at", { ascending: false }).limit(20).then(unwrap),
      ]);
      st.invoices = invoices || [];
      st.drafts = drafts || [];
      st.ctx = { settings: settings || {}, customers: customers || [], invoices: st.invoices, userEmail: session.user.email };
    } catch (e) {
      if (/JWT|token/i.test(e.message)) { await sb.auth.signOut(); return showLogin(); }
      $("invoices").innerHTML = `<div class="empty"><i class="fa-solid fa-triangle-exclamation"></i>${esc(e.message)}</div>`;
      return;
    } finally {
      $("reload").classList.remove("spin");
    }
    st.animate = true;
    render();
    const now = Date.now();
    const fresh = st.drafts.filter((d) => !d.used_at && now - new Date(d.created_at).getTime() < FRESH_MS);
    if (auto && fresh.length === 1) insertDraft(fresh[0].id);
  }

  // Gestaffeltes Einblenden nur beim Laden, nicht bei jedem Tastendruck in der Suche.
  const delay = (i) => (st.animate ? ` style="animation-delay:${Math.min(i, 12) * 40}ms"` : ' style="animation-duration:0s"');

  function render() {
    const now = Date.now();
    const openDrafts = st.drafts.filter((d) => !d.used_at || st.inserted.has("d:" + d.id));
    $("drafts-wrap").hidden = !openDrafts.length;
    $("drafts-count").textContent = openDrafts.length || "";
    $("drafts").innerHTML = openDrafts.map((d, i) => {
      const key = "d:" + d.id, done = st.inserted.has(key), busy = st.busyKey === key;
      const fresh = now - new Date(d.created_at).getTime() < FRESH_MS;
      return `<button type="button" class="item${fresh && !done ? " fresh" : ""}${done ? " is-done" : ""}${busy ? " is-busy" : ""}" data-draft="${esc(d.id)}"${done || st.busyKey ? " disabled" : ""}${delay(i)}>
        <span class="ic"><i class="fa-solid ${done ? "fa-check" : busy ? "fa-circle-notch" : "fa-paper-plane"}"></i></span>
        <span>
          <span class="row"><span class="num">${esc(d.subject)}</span></span>
          <span class="meta"><span><i class="fa-regular fa-envelope"></i>${esc(d.to_addr)}</span></span>
          <span class="meta">${done ? '<span class="tag tag-ok"><i class="fa-solid fa-check"></i>Eingefügt</span>' : `<span><i class="fa-regular fa-clock"></i>${esc(timeLabel(d.created_at))}</span>`}</span>
        </span>
      </button>`;
    }).join("");

    const q = $("search").value.trim().toLowerCase();
    const rows = st.invoices.filter((r) => !q || [r.number, r.customer_name, custLabel(r.customer_name), r.project].some((v) => String(v || "").toLowerCase().includes(q)));
    $("inv-count").textContent = q ? `${rows.length} von ${st.invoices.length}` : st.invoices.length || "";
    $("invoices").innerHTML = rows.length
      ? rows.map((r, i) => {
        const key = "i:" + r.id, done = st.inserted.has(key), busy = st.busyKey === key;
        return `<button type="button" class="item${done ? " is-done" : ""}${busy ? " is-busy" : ""}" data-inv="${esc(r.id)}"${done || st.busyKey ? " disabled" : ""}${delay(i)}>
          <span class="ic"><i class="fa-solid ${done ? "fa-check" : busy ? "fa-circle-notch" : "fa-file-invoice"}"></i></span>
          <span>
            <span class="row"><span class="num">${esc(r.number)}</span><span class="amt">${esc(fmtEur(r.gross_cents))}</span></span>
            <span class="cust">${esc(custLabel(r.customer_name))}${r.project ? " · " + esc(r.project) : ""}</span>
            <span class="meta"><span><i class="fa-regular fa-calendar"></i>${esc(fmtDate(r.issue_date))}</span>${r.doc_type === "storno" ? '<span class="tag tag-bad">Storno</span>' : ""}${done ? '<span class="tag tag-ok"><i class="fa-solid fa-check"></i>Eingefügt</span>' : ""}</span>
          </span>
        </button>`;
      }).join("")
      : `<div class="empty"><i class="fa-solid ${q ? "fa-magnifying-glass" : "fa-inbox"}"></i>${q ? "Keine Treffer" : "Keine endgültigen Rechnungen"}</div>`;
    st.animate = false;
  }

  /* ------------------------------------------------------------ Einfügen --- */
  async function blobToBase64(blob) {
    const buf = new Uint8Array(await blob.arrayBuffer());
    let bin = "";
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  /** Mail im Verfassen-Fenster fuellen. mail: {to, subject, html, fileName, invoiceId}. */
  async function fill(mail) {
    const item = Office.context?.mailbox?.item;
    if (!item || !item.to?.setAsync) throw new Error("Nur im Fenster einer neuen Nachricht verfügbar");
    if (!Office.context.requirements.isSetSupported("Mailbox", "1.8")) throw new Error("Diese Outlook-Version kann keine Anhänge aus Add-ins einfügen (Mailbox 1.8 fehlt)");
    const inv = unwrap(await sb.from("rg_invoices").select("pdf_base64,status").eq("id", mail.invoiceId).single());
    if (!inv?.pdf_base64 || inv.status === "draft") throw new Error("Zu dieser Rechnung gibt es kein endgültiges PDF");

    const to = String(mail.to || "").split(/[;,]\s*/).map((s) => s.trim()).filter(Boolean);
    if (to.length) await call(item.to.setAsync.bind(item.to), to);
    await call(item.subject.setAsync.bind(item.subject), mail.subject);

    // Logo als Inline-Bild, damit es beim Empfaenger ohne Nachladen erscheint.
    let html = mail.html;
    if (html.includes(MC.SIG_LOGO_URL)) {
      try {
        const r = await fetch("../assets/signatur-logo.png", { cache: "force-cache" });
        if (r.ok) {
          await call(item.addFileAttachmentFromBase64Async.bind(item), await blobToBase64(await r.blob()), "roots-logo.png", { isInline: true });
          html = html.split(MC.SIG_LOGO_URL).join("cid:roots-logo.png");
        }
      } catch (_) { /* Logo bleibt als Link */ }
    }
    await call(item.body.setAsync.bind(item.body), html, { coercionType: Office.CoercionType.Html });
    await call(item.addFileAttachmentFromBase64Async.bind(item), inv.pdf_base64, mail.fileName, { isInline: false });
    return to.length;
  }

  async function run(key, task) {
    if (st.busyKey || st.inserted.has(key)) return;
    st.busyKey = key;
    render();
    try {
      const { fileName, hasTo } = await task();
      st.inserted.add(key);
      toast(hasTo ? `${fileName} angehängt` : `${fileName} angehängt · Empfänger fehlt`, hasTo ? "ok" : "err");
    } catch (e) {
      toast(e.message || String(e), "err");
    } finally {
      st.busyKey = null;
      render();
    }
  }

  function insertDraft(id) {
    return run("d:" + id, async () => {
      const d = unwrap(await sb.from("rg_mail_drafts").select("id,invoice_id,to_addr,subject,html,file_name").eq("id", id).single());
      const n = await fill({ to: d.to_addr, subject: d.subject, html: d.html, fileName: d.file_name, invoiceId: d.invoice_id });
      await sb.from("rg_mail_drafts").update({ used_at: new Date().toISOString() }).eq("id", id);
      const row = st.drafts.find((x) => x.id === id);
      if (row) row.used_at = new Date().toISOString();
      return { fileName: d.file_name, hasTo: n > 0 };
    });
  }

  function insertInvoice(id) {
    return run("i:" + id, async () => {
      const r = st.invoices.find((x) => x.id === id);
      if (!r) throw new Error("Rechnung nicht gefunden");
      const draft = MC.mailDraft(st.ctx, asInvoice(r));
      const fileName = `${draft.subject}.pdf`;
      const html = MC.mailDocument(st.ctx, draft.body, st.ctx.userEmail);
      const n = await fill({ to: draft.to, subject: draft.subject, html, fileName, invoiceId: id });
      return { fileName, hasTo: n > 0 };
    });
  }

  /* ------------------------------------------------------------ Ereignisse --- */
  $("login").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const btn = $("login").querySelector("button[type=submit]");
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i>Anmelden';
    const { error } = await sb.auth.signInWithPassword({ email: $("email").value.trim(), password: $("password").value });
    btn.disabled = false;
    btn.innerHTML = '<i class="fa-solid fa-right-to-bracket"></i>Anmelden';
    $("password").value = "";
    if (error) return showLogin(/invalid/i.test(error.message) ? "E-Mail oder Passwort falsch" : error.message);
    load({ auto: true });
  });
  $("drafts").addEventListener("click", (ev) => {
    const id = ev.target.closest("[data-draft]")?.dataset.draft;
    if (id) insertDraft(id);
  });
  $("invoices").addEventListener("click", (ev) => {
    const id = ev.target.closest("[data-inv]")?.dataset.inv;
    if (id) insertInvoice(id);
  });
  $("search").addEventListener("input", render);
  $("reload").addEventListener("click", () => load());
  $("logout").addEventListener("click", async () => { await sb.auth.signOut(); st.ctx = null; showLogin(); });

  Office.onReady(() => load({ auto: true }).catch((e) => toast(e.message, "err")));
})();
