/* Gemeinsame Mail-Logik fuer Rechnungstool (app.js) und Outlook-Add-in (outlook/taskpane.js):
 * Dateiname nach Namensschema, Betreff, Mailtext, HTML-Text und Signatur.
 * Reine Funktionen; der Zustand kommt als ctx = { settings, customers, invoices, userEmail }. */
(function () {
  "use strict";

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const safeName = (s, max = 40) => String(s || "").replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_|_$/g, "").slice(0, max);

  // Einheitlich fuer alle Sprachen: Nummer vorn, damit die Dateien in Vergaberreihenfolge stehen.
  const FILE_PATTERN_DEFAULT = "{nummer}_Invoice {kunde}_{projekt}";
  const filePattern = (ctx) => String(ctx.settings?.seller?.file_pattern || "").trim() || FILE_PATTERN_DEFAULT;

  /** Leistungszeitraum kurz: ganzes Quartal Q2_2025, ein Monat 2025-06, sonst von_bis. */
  const periodTag = (ps, pe) => {
    const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
    if (!ok(ps) && !ok(pe)) return "";
    if (!ok(ps) || !ok(pe)) return (ps || pe).slice(0, 7);
    const [y1, m1, d1] = ps.split("-").map(Number), [y2, m2] = pe.split("-").map(Number);
    const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
    const fullEnd = Number(pe.slice(8)) === lastDay(y2, m2);
    if (y1 === y2 && m1 === m2) return ps.slice(0, 7);
    if (y1 === y2 && d1 === 1 && fullEnd && m1 % 3 === 1 && m2 === m1 + 2) return `Q${(m1 + 2) / 3}_${y1}`;
    if (y1 === y2 && d1 === 1 && fullEnd && m1 === 1 && m2 === 12) return String(y1);
    return `${ps.slice(0, 7)}_${pe.slice(0, 7)}`;
  };
  // Lesbare Teile: Leerzeichen, Bindestriche, Klammern bleiben, nur fuer Dateinamen verbotene Zeichen fallen weg.
  const keepName = (s, max) => String(s || "").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max).trim();

  /** Dateiname nach dem Namensschema aus den Einstellungen; leere Teile fallen weg. */
  function fileBase(ctx, number, customer, project, pattern, meta) {
    const customers = ctx.customers || [], invoices = ctx.invoices || [];
    // Kunde: Anzeigename aus der Kundenliste (Danone statt DANONE SA); eigenes Schema des Kunden geht vor.
    const kunde = customers.find((c) => c.name === customer || c.data?.display_name === customer);
    pattern = pattern || String(kunde?.data?.file_pattern || "").trim() || filePattern(ctx);
    // Datum: Rechnungsdatum der Rechnung mit dieser Nummer, sonst heute.
    const row = invoices.find((i) => i.number && i.number === number);
    meta = meta || row?.data || {};
    const rd = String(meta.issue_date || row?.issue_date || "").slice(0, 10);
    const dt = /^\d{4}-\d{2}-\d{2}$/.test(rd) ? rd : new Date().toISOString().slice(0, 10);
    const [y, m] = dt.split("-");
    const qSrc = /^\d{4}-\d{2}/.test(String(meta.period_start || "")) ? String(meta.period_start) : dt;
    const teile = {
      nummer: String(number || "").replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_|_$/g, "").slice(0, 40), kunde: keepName(kunde?.data?.display_name || customer, 40),
      kunde_voll: keepName(kunde?.name || customer, 60), projekt: keepName(project, 100),
      jahr: y, jahr_kurz: y.slice(2), monat: m, quartal: meta.quarter || "Q" + Math.ceil(Number(qSrc.slice(5, 7)) / 3),
      datum: dt, datum_kompakt: dt.replace(/-/g, ""),
      zeitraum: periodTag(String(meta.period_start || ""), String(meta.period_end || "")),
    };
    return pattern.replace(/\{([a-z_]+)\}/g, (_, k) => teile[k] || "")
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
      .replace(/ *_[ _]*/g, "_").replace(/ {2,}/g, " ").replace(/([.-])\1+/g, "$1")
      .replace(/^[_.\- ]+|[_.\- ]+$/g, "").slice(0, 180).trim().replace(/^/, meta.doc_type === "storno" || row?.doc_type === "storno" ? "Storno_" : "") || safeName(number) || "Rechnung";
  }

  const MAIL_TEXT_DEFAULT = {
    en: "Dear Sir or Madam,\n\nPlease find attached our {dateiname}.\n\nIf you have any questions, please do not hesitate to contact us.\n\nThank you for your trust, and we look forward to continuing our collaboration!\n\nBest regards,\n",
    de: "Sehr geehrte Damen und Herren,\n\nanbei erhalten Sie unsere {dateiname}.\n\nFür Rückfragen stehen wir jederzeit zur Verfügung.\n\nWir bedanken uns für das entgegengebrachte Vertrauen und freuen uns auf die weitere Zusammenarbeit!\n\nBeste Grüße / Best regards,\n",
  };
  const MONTHS = {
    de: ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"],
    en: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
  };
  function mailText(ctx, lang) {
    const t = ctx.settings?.seller?.mail_texts?.[lang];
    return typeof t === "string" && t.trim() ? t : MAIL_TEXT_DEFAULT[lang];
  }
  /** Empfaenger, Betreff (= Dateiname) und Text fuer eine Rechnung. d: {number, customer_name, issue_date, data}. */
  function mailDraft(ctx, d) {
    const data = d.data || {};
    const en = data.lang === "en";
    const customers = ctx.customers || [];
    const cust = customers.find((c) => c.id === data.customer_id) || customers.find((c) => c.name === d.customer_name);
    const ref = /^\d{4}-\d{2}/.test(data.period_end || "") ? data.period_end : d.issue_date;
    const m = /^(\d{4})-(\d{2})/.exec(ref || "");
    const period = m ? `${MONTHS[en ? "en" : "de"][Number(m[2]) - 1]} ${m[1]}` : "";
    // Betreff = Dateiname (wie Richard verschickt), damit beides einheitlich ist.
    const subject = fileBase(ctx, d.number, d.customer_name, data.project, "", data);
    const tpl = mailText(ctx, en ? "en" : "de");
    const body = tpl.replace(/\{dateiname\}|\{filename\}/gi, subject).replace(/ ?\{zeitraum\}/gi, period ? ` ${period}` : "").replace(/ ?\{period\}/gi, period ? ` ${period}` : "");
    return { to: cust?.data?.email || data.buyer?.email || "", subject, body, cust };
  }

  // Signatur je Absender: Markup 1:1 aus Richards Outlook-Signatur (Outlook Desktop, Aptos 11pt,
  // quadratisches ROOTS-Logo 1in, Trennzeilen als durchgestrichene Leerzeichen).
  const SIG_LOGO_URL = "https://pgoutzeris-stack.github.io/ROOTS_Rechnungen/assets/signatur-logo.png";
  const SIG_COMPANY = "ROOTS Brand Strategy Consultants GmbH";
  const SIG_FONT = "font-family:Aptos,Arial,Helvetica,sans-serif;font-size:11pt;color:black";
  function signatureData(ctx) {
    return (ctx.settings?.seller?.mail_signatures || {})[String(ctx.userEmail || "").toLowerCase()] || null;
  }
  function mailHtml(body) {
    return String(body).replace(/\s+$/, "").split(/\r?\n/).map((l) => `<p class="MsoNormal" style="margin:0cm"><span style="${SIG_FONT}">${l.trim() ? esc(l) : "&nbsp;"}</span></p>`).join("");
  }
  function signature(ctx, email) {
    const d = signatureData(ctx);
    if (!d?.name) return null;
    const mail = String(email || ctx.userEmail || "").trim();
    const phone = String(d.phone || "").trim();
    const li = String(d.linkedin || "").trim();
    const P = (inner, extra = "") => `<p class="MsoNormal" style="margin:0cm${extra};font-family:Aptos,sans-serif;font-size:10pt"><span style="font-size:11pt;color:black">${inner}</span></p>`;
    const rule = P(`<s>${"&nbsp;".repeat(76)}</s>`);
    const a = (href, t) => `<a href="${esc(href)}" style="color:black"><u>${esc(t)}</u></a>`;
    const html = (logoSrc) => [
      P("<b>&nbsp;</b>", " 1pt 1pt 0cm"),
      P(`<b>${esc(d.name)}</b>`, " 1pt 1pt 0cm"),
      P(esc(SIG_COMPANY)),
      P("&nbsp;"),
      P(`<img src="${logoSrc}" alt="ROOTS" width="96" height="92" style="width:1in;height:.9687in">`),
      `<p class="MsoNormal" style="margin:0cm;font-family:Aptos,sans-serif;font-size:10pt"><span style="font-size:5.5pt;color:black">&nbsp;</span></p>`,
      rule,
      phone ? P(`<a href="tel:${esc(phone.replace(/[^\d+]/g, ""))}">${esc(phone)}</a>`) : "",
      mail ? P(a("mailto:" + mail, mail)) : "",
      P(a("https://www.roots-consultants.com/", "Website") + (li ? "&nbsp;I " + a(li, "LinkedIn") : "")),
      rule,
    ].join("");
    const text = [d.name, SIG_COMPANY, "", phone, mail, "Website: https://www.roots-consultants.com/" + (li ? "\nLinkedIn: " + li : "")].filter((x, i) => x || i === 2).join("\n");
    return { html, text };
  }
  /** Komplettes HTML der Mail mit Signatur; das Logo als oeffentliche URL (Add-in tauscht es gegen cid). */
  function mailDocument(ctx, body, email) {
    const sig = signature(ctx, email);
    return `<html><head><meta charset="utf-8"></head><body>${mailHtml(body)}${sig ? sig.html(SIG_LOGO_URL) : ""}</body></html>`;
  }

  window.RootsMailCore = {
    esc, safeName, FILE_PATTERN_DEFAULT, filePattern, periodTag, keepName, fileBase,
    MAIL_TEXT_DEFAULT, MONTHS, mailText, mailDraft,
    SIG_LOGO_URL, SIG_COMPANY, SIG_FONT, signatureData, mailHtml, signature, mailDocument,
  };
})();
