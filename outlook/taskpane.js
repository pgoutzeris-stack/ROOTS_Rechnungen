/* ROOTS Rechnung: Outlook-Add-in im Verfassen-Fenster.
 * Liest die im Rechnungstool abgelegten Entwuerfe (public.rg_mail_drafts, RLS: nur eigene)
 * und fuellt An, Betreff, HTML-Text mit Signatur und das Rechnungs-PDF in die neue Mail. */
(function () {
  "use strict";

  const SB_URL = "https://csmguwcvzreefluhahyu.supabase.co";
  const SB_ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImNzbWd1d2N2enJlZWZsdWhhaHl1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzY5NjM0ODcsImV4cCI6MjA5MjUzOTQ4N30.Fiafx7XBaQZXUX3bKQIBH7znBHx3B51yL-bftOHsL4Q";
  const SIG_LOGO_URL = "https://pgoutzeris-stack.github.io/ROOTS_Rechnungen/assets/signatur-logo.png";
  const FRESH_MS = 10 * 60 * 1000;

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  let storage;
  try { localStorage.setItem("roots-rg-probe", "1"); localStorage.removeItem("roots-rg-probe"); storage = localStorage; } catch { storage = undefined; }
  const sb = window.supabase.createClient(SB_URL, SB_ANON, {
    auth: { persistSession: !!storage, autoRefreshToken: true, detectSessionInUrl: false, storage, storageKey: "roots-rg-outlook" },
  });
  const inserted = new Set();
  let busy = false;

  function status(text, tone = "") {
    const el = $("status");
    el.textContent = text || "";
    el.className = "status" + (tone ? " " + tone : "");
  }

  /** Office-Callback-API als Promise. */
  function call(fn, ...args) {
    return new Promise((resolve, reject) => {
      fn(...args, (r) => (r.status === Office.AsyncResultStatus.Succeeded ? resolve(r.value) : reject(new Error(r.error?.message || "Outlook hat die Aktion abgelehnt"))));
    });
  }

  function timeLabel(iso) {
    const d = new Date(iso);
    const today = new Date().toDateString() === d.toDateString();
    return today ? d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" }) : d.toLocaleString("de-DE", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  }

  async function showLogin() {
    $("drafts").hidden = true;
    $("login").hidden = false;
    const user = Office.context?.mailbox?.userProfile?.emailAddress;
    if (user && !$("email").value) $("email").value = user;
    ($("email").value ? $("password") : $("email")).focus();
  }

  async function loadDrafts({ auto = false } = {}) {
    const { data: { session } } = await sb.auth.getSession();
    if (!session) return showLogin();
    $("login").hidden = true;
    $("drafts").hidden = false;
    $("who").textContent = session.user.email;
    const { data, error } = await sb.from("rg_mail_drafts").select("id,invoice_id,to_addr,subject,file_name,created_at,used_at").order("created_at", { ascending: false }).limit(20);
    if (error) {
      if (/JWT|token/i.test(error.message)) { await sb.auth.signOut(); return showLogin(); }
      return status(error.message, "err");
    }
    const list = $("list");
    if (!data.length) {
      list.innerHTML = '<p class="empty">Keine vorbereitete Rechnungsmail</p>';
      return;
    }
    const now = Date.now();
    list.innerHTML = data.map((d) => {
      const fresh = !d.used_at && now - new Date(d.created_at).getTime() < FRESH_MS;
      const done = inserted.has(d.id);
      return `<div class="item${fresh ? " fresh" : ""}">
        <div class="subject">${esc(d.subject)}</div>
        <div class="meta">An ${esc(d.to_addr)}</div>
        <div class="meta">${esc(timeLabel(d.created_at))}${d.used_at ? " · bereits eingefügt" : ""}</div>
        <button class="primary" type="button" data-id="${esc(d.id)}"${done ? " disabled" : ""}>${done ? "Eingefügt" : "Einfügen"}</button>
      </div>`;
    }).join("");
    const freshOnes = data.filter((d) => !d.used_at && now - new Date(d.created_at).getTime() < FRESH_MS);
    if (auto && freshOnes.length === 1) insertDraft(freshOnes[0].id);
  }

  async function blobToBase64(blob) {
    const buf = new Uint8Array(await blob.arrayBuffer());
    let bin = "";
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  async function insertDraft(id) {
    if (busy || inserted.has(id)) return;
    const item = Office.context?.mailbox?.item;
    if (!item || !item.to?.setAsync) return status("Nur im Fenster einer neuen Nachricht verfügbar", "err");
    if (!Office.context.requirements.isSetSupported("Mailbox", "1.8")) return status("Diese Outlook-Version kann keine Anhänge aus Add-ins einfügen (Mailbox 1.8 fehlt)", "err");
    busy = true;
    const btn = document.querySelector(`button[data-id="${CSS.escape(id)}"]`);
    if (btn) btn.disabled = true;
    try {
      status("Rechnung wird geladen");
      const { data: draft, error: e1 } = await sb.from("rg_mail_drafts").select("id,invoice_id,to_addr,subject,html,file_name").eq("id", id).single();
      if (e1) throw new Error(e1.message);
      const { data: inv, error: e2 } = await sb.from("rg_invoices").select("pdf_base64,status").eq("id", draft.invoice_id).single();
      if (e2) throw new Error(e2.message);
      if (!inv?.pdf_base64 || inv.status === "draft") throw new Error("Zu dieser Rechnung gibt es kein endgültiges PDF");

      status("Mail wird gefüllt");
      const to = draft.to_addr.split(/[;,]\s*/).map((s) => s.trim()).filter(Boolean);
      await call(item.to.setAsync.bind(item.to), to);
      await call(item.subject.setAsync.bind(item.subject), draft.subject);

      // Logo als Inline-Bild, damit es beim Empfaenger ohne Nachladen erscheint.
      let html = draft.html;
      if (html.includes(SIG_LOGO_URL)) {
        try {
          const r = await fetch("../assets/signatur-logo.png", { cache: "force-cache" });
          if (r.ok) {
            await call(item.addFileAttachmentFromBase64Async.bind(item), await blobToBase64(await r.blob()), "roots-logo.png", { isInline: true });
            html = html.split(SIG_LOGO_URL).join("cid:roots-logo.png");
          }
        } catch (_) { /* Logo bleibt als Link */ }
      }
      await call(item.body.setAsync.bind(item.body), html, { coercionType: Office.CoercionType.Html });
      await call(item.addFileAttachmentFromBase64Async.bind(item), inv.pdf_base64, draft.file_name, { isInline: false });

      inserted.add(id);
      await sb.from("rg_mail_drafts").update({ used_at: new Date().toISOString() }).eq("id", id);
      status(`${draft.file_name} angehängt`, "ok");
      await loadDrafts();
    } catch (e) {
      status(e.message || String(e), "err");
      if (btn) btn.disabled = false;
    } finally {
      busy = false;
    }
  }

  $("login").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const btn = ev.submitter || $("login").querySelector("button");
    btn.disabled = true;
    status("");
    const { error } = await sb.auth.signInWithPassword({ email: $("email").value.trim(), password: $("password").value });
    btn.disabled = false;
    $("password").value = "";
    if (error) return status(/invalid/i.test(error.message) ? "E-Mail oder Passwort falsch" : error.message, "err");
    loadDrafts({ auto: true });
  });
  $("list").addEventListener("click", (ev) => {
    const id = ev.target.closest("button[data-id]")?.dataset.id;
    if (id) insertDraft(id);
  });
  $("reload").addEventListener("click", () => { status(""); loadDrafts(); });
  $("logout").addEventListener("click", async () => { await sb.auth.signOut(); status(""); showLogin(); });

  Office.onReady(() => loadDrafts({ auto: true }).catch((e) => status(e.message, "err")));
})();
