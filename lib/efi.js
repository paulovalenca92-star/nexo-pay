// Nexo Pay / Efí — Vercel serverless (Node). mTLS com pfx da env, sem PC.
const https = require("https");
const crypto = require("crypto");
const TEST_EMAIL = "paulovalenca94@gmail.com";
// Preço por funcionário contratado (lib/pricing): PLANS guarda só as faixas
// (nome/limites). O valor cobrado é sempre employees x preço unitário,
// calculado no servidor; amount aqui é o teto da faixa, apenas referência.
// Teste interno: Pix R$1, cartão R$3 = mínimo Efí, só conta de teste.
const { TIERS, PRICE_PER_EMPLOYEE_CENTS } = require("./pricing");
const PLANS = { "teste1": { amount: 1.00, cardAmount: 3.00, name: "Teste", activatesTier: "5", employees: 5 } };
for (const t of TIERS)
  PLANS[t.tier] = { amount: t.maxEmployees * PRICE_PER_EMPLOYEE_CENTS / 100, name: t.name, employees: t.maxEmployees, companies: t.companies };
const PROJECT = "veroponto-f7f73";
const EFI_BASE = "https://pix.api.efipay.com.br";
// Origem fixa: nunca montar webhook a partir do Host da requisição (um Host
// forjado desviaria as notificações Pix/cartão para outro servidor).
const PUBLIC_ORIGIN = (process.env.PUBLIC_ORIGIN || "https://nexo-pay-sigma.vercel.app").replace(/\/+$/, "");
// Contas chefe nunca entram na limpeza por inatividade.
const MASTER_EMAILS = ["suportevalencatech@gmail.com", "paulovalenca92@gmail.com"];
const INACTIVE_WARN_DAYS = 60;   // aviso prévio: 30 dias antes da exclusão
const INACTIVE_DELETE_DAYS = 90; // 3 meses sem usar e sem plano ativo
const LEGAL_PUNCH_DAYS = 5 * 365; // registro de ponto: guarda legal de 5 anos
const LEGAL_DOC_DAYS = 365;       // atestado/documento: 12 meses

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
}
function agent() {
  return new https.Agent({
    pfx: Buffer.from(process.env.EFI_CERT_P12_BASE64 || "", "base64"),
    passphrase: "",
  });
}
function efiRequest(method, path, body, headers) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request(EFI_BASE + path, {
      method, agent: agent(),
      headers: { "Content-Type": "application/json", ...(data ? { "Content-Length": Buffer.byteLength(data) } : {}), ...(headers || {}) },
    }, (r) => {
      let buf = ""; r.on("data", c => buf += c);
      r.on("end", () => { let j = {}; try { j = JSON.parse(buf); } catch (e) {} resolve({ status: r.statusCode, json: j }); });
    });
    req.setTimeout(15000, () => req.destroy(new Error("Efí demorou a responder"))); req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}
let tokenCache = { token: null, until: 0 };
async function efiToken() {
  if (tokenCache.token && Date.now() < tokenCache.until) return tokenCache.token;
  const basic = Buffer.from(process.env.EFI_CLIENT_ID + ":" + process.env.EFI_CLIENT_SECRET).toString("base64");
  const { status, json } = await efiRequest("POST", "/oauth/token", { grant_type: "client_credentials" }, { Authorization: "Basic " + basic });
  if (!json.access_token) throw new Error("Efí OAuth recusou (" + status + "): " + (json.error_description || json.error || "sem detalhe"));
  tokenCache = { token: json.access_token, until: Date.now() + Math.max(60, (json.expires_in || 3600) - 120) * 1000 };
  return json.access_token;
}
async function efi(method, path, body, extra) {
  const token = await efiToken();
  return efiRequest(method, path, body, { Authorization: "Bearer " + token, ...(extra || {}) });
}
function newTxid() {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  return "VERO" + [...crypto.randomBytes(28)].map(b => chars[b % 62]).join("");
}
// Firestore REST (mesma lógica do Worker)
let fbTokenCache = { token: null, until: 0 };
async function firebaseToken() {
  if (fbTokenCache.token && Date.now() < fbTokenCache.until) return fbTokenCache.token;
  const r = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=" + process.env.FIREBASE_API_KEY, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: process.env.WORKER_EMAIL, password: process.env.WORKER_PASSWORD, returnSecureToken: true }),
  });
  const j = await r.json();
  if (!j.idToken) throw new Error("Firebase recusou o acesso do servidor de pagamento");
  fbTokenCache = { token: j.idToken, until: Date.now() + 50 * 60 * 1000 };
  return j.idToken;
}
const parseFields = (j) => { const o = {}; for (const [k, v] of Object.entries(j.fields || {})) o[k] = v.integerValue !== undefined ? Number(v.integerValue) : (v.doubleValue !== undefined ? Number(v.doubleValue) : (v.booleanValue !== undefined ? v.booleanValue : v.stringValue)); return o; };
const toFields = (fields) => { const b = { fields: {} }; for (const [k, v] of Object.entries(fields)) b.fields[k] = typeof v === "number" ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }) : typeof v === "boolean" ? { booleanValue: v } : { stringValue: String(v) }; return b; };
async function getDoc(coll, id) {
  const token = await firebaseToken();
  const r = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/${coll}/${id}`, { headers: { Authorization: "Bearer " + token } });
  return r.ok ? parseFields(await r.json()) : null;
}
async function listDocs(coll) {
  const token = await firebaseToken();
  const out = []; let pageToken = "";
  do {
    const url = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/${coll}?pageSize=300` +
      (pageToken ? "&pageToken=" + encodeURIComponent(pageToken) : "");
    const r = await fetch(url, { headers: { Authorization: "Bearer " + token } });
    if (!r.ok) throw new Error("Firestore recusou listar " + coll + " (" + r.status + ")");
    const j = await r.json();
    for (const d of j.documents || []) out.push({ ...parseFields(d), id: String(d.name || "").split("/").pop() });
    pageToken = j.nextPageToken || "";
  } while (pageToken);
  return out;
}

// Consulta estruturada do servidor (usuário sistema). Usada só por rotas
// autenticadas que devolvem o mínimo necessário ao cliente; nunca expõe a
// coleção inteira nem substitui as regras do Firestore.
async function queryDocs(coll, filters, limit) {
  const token = await firebaseToken();
  const fieldFilters = (filters || []).map(([field, value]) => ({
    fieldFilter: {
      field: { fieldPath: field },
      op: "EQUAL",
      value: typeof value === "number"
        ? { integerValue: String(Math.round(value)) }
        : typeof value === "boolean" ? { booleanValue: value } : { stringValue: String(value) },
    },
  }));
  const structuredQuery = { from: [{ collectionId: coll }], limit: Math.max(1, Math.min(1000, Number(limit) || 100)) };
  if (fieldFilters.length === 1) structuredQuery.where = fieldFilters[0];
  else if (fieldFilters.length > 1) structuredQuery.where = { compositeFilter: { op: "AND", filters: fieldFilters } };
  const r = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents:runQuery`, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ structuredQuery }),
  });
  const j = await r.json().catch(() => []);
  if (!r.ok) throw new Error("Firestore recusou consultar " + coll + " (" + r.status + ")");
  return (Array.isArray(j) ? j : []).filter(x => x.document)
    .map(x => ({ ...parseFields(x.document), id: String(x.document.name || "").split("/").pop() }));
}
// Cria documento com id escolhido somente se ele ainda não existir.
async function createDoc(coll, id, fields) {
  const token = await firebaseToken();
  const r = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/${coll}?documentId=${encodeURIComponent(id)}`, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ fields: toFields(fields).fields }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error((j.error && j.error.message) || ("Firestore recusou criar " + coll + " (" + r.status + ")"));
    e.statusCode = r.status;
    throw e;
  }
  return { ...parseFields(j), id };
}
async function deleteDoc(coll, id) {
  const token = await firebaseToken();
  const r = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/${coll}/${encodeURIComponent(id)}`,
    { method: "DELETE", headers: { Authorization: "Bearer " + token } });
  return r.status;
}
// PATCH com updateMask e sem o campo no corpo = apaga o campo no Firestore.
async function deleteFields(coll, id, fields) {
  const token = await firebaseToken();
  const mask = fields.map(k => "updateMask.fieldPaths=" + encodeURIComponent(k)).join("&");
  const r = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/${coll}/${encodeURIComponent(id)}?${mask}`,
    { method: "PATCH", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify({ fields: {} }) });
  return r.status;
}
async function setDoc(coll, id, fields) {
  const token = await firebaseToken();
  const mask = Object.keys(fields).map(k => "updateMask.fieldPaths=" + k).join("&");
  const r = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/${coll}/${id}?${mask}`,
    { method: "PATCH", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify(toFields(fields)) });
  return r.status;
}
async function activatePremium(accountId, tier, days, extra, skipReferral, opts) {
  opts = opts || {};
  const acc = await getDoc("accounts", accountId);
  const current = (acc && acc.planUntil) || 0;
  // Período pago soma a partir do fim do acesso já garantido (plano pago ou
  // teste grátis sem cartão): pagar no Pix durante o teste não perde dias.
  const guaranteed = Math.max(current, (acc && acc.trialUntil) || 0, (acc && acc.freeTrialUntil) || 0);
  // noStack (Teste): garante o período a partir de agora, sem somar a cada
  // novo teste; se já houver período maior, mantém o maior. opts.until fixa
  // a data exata (adiamento do cartão até o fim do Pix/teste grátis).
  const planUntil = opts.until ? Number(opts.until)
    : opts.noStack ? Math.max(guaranteed, Date.now() + days * 864e5)
    : Math.max(Date.now(), guaranteed) + days * 864e5;
  const fields = { plan: "premium", planTier: tier, planUntil, lastActivityAt: Date.now(),
    inactiveSince: 0, deletionWarnedAt: 0, deletionScheduledAt: 0, ...(extra || {}) };
  // Trial e período pago são coisas diferentes: cancelar no trial bloqueia
  // na hora; cancelar depois de pagar mantém até paidUntil/pixUntil.
  if (opts.trial) fields.trialUntil = planUntil; else fields.paidUntil = planUntil;
  if (!opts.keepNeverPaid) fields.neverPaid = false;
  if (opts.trial && !opts.keepTrialUnused) fields.trialUsed = true;
  if(opts.pixUntil)fields.pixUntil=planUntil;
  await setDoc("accounts", accountId, fields);
  return planUntil;
  if (!skipReferral && !opts.trial && acc && acc.referredBy && acc.referredBy !== accountId && !acc.referralCredited) {
    const ref = await getDoc("accounts", acc.referredBy);
    if (ref) {
      await setDoc("accounts", acc.referredBy, { plan: "premium", planTier: ref.planTier || "10", planUntil: Math.max(Date.now(), ref.planUntil || 0) + 30 * 864e5 });
      await setDoc("accounts", accountId, { referralCredited: true });
    }
  }
}
async function efiConfirmPaid(txid) {
  const { json: cob } = await efi("GET", "/v2/cob/" + txid);
  if (cob.status !== "CONCLUIDA") {
    const cal = cob.calendario || {};
    const expMs = cal.criacao ? Date.parse(cal.criacao) + (Number(cal.expiracao) || 0) * 1000 : 0;
    return { status: cob.status || "unknown", paid: false, expired: !!(expMs && expMs < Date.now()) };
  }
  const charge = await getDoc("efi_charges", txid);
  if (!charge || !charge.accountId || !PLANS[charge.tier]) return { status: "CONCLUIDA", paid: true, mapped: false };
  if (charge.tier === "teste1" && String(charge.email || "").toLowerCase() !== TEST_EMAIL) return { status: "CONCLUIDA", paid: true, mapped: false };
  const paidCents = Math.round(parseFloat((cob.valor && cob.valor.original) || "0") * 100);
  if (charge.amountCents && paidCents !== Number(charge.amountCents))
    return { status: "CONCLUIDA", paid: true, mapped: false, amountMismatch: true };
  if (charge.status !== "PAID") {
    const acc = await getDoc("accounts", charge.accountId);
    if (!acc || String(acc.lastEfiTxid || "") !== txid)
      await activatePremium(charge.accountId, PLANS[charge.tier].activatesTier || charge.tier, 30,
        { lastEfiTxid: txid, efiStatus: "pix_approved",
          planEmployees: Number(charge.employees) || PLANS[charge.tier].employees || 0,
          planAmountCents: Number(charge.amountCents) || 0 }, charge.tier === "teste1",
        charge.tier === "teste1" ? { noStack: true, keepNeverPaid: true, pixUntil: true } : { pixUntil: true });
    await setDoc("efi_charges", txid, { ...charge, status: "PAID", paidAt: Date.now() });
  }
  return { status: "CONCLUIDA", paid: true, mapped: true };
}
async function efiEnsureWebhook(origin) {
  const hmac = process.env.EFI_WEBHOOK_HMAC ? "?hmac=" + encodeURIComponent(process.env.EFI_WEBHOOK_HMAC) : "";
  await efi("PUT", "/v2/webhook/" + encodeURIComponent(process.env.EFI_PIX_KEY),
    { webhookUrl: origin + "/api/efi-webhook" + hmac }, { "x-skip-mtls-checking": "true" }).catch(() => null);
}
// ---------- inatividade: aviso aos 60 dias, exclusão aos 90 ----------
// "Sem usar" = sem plano ativo (pago ou trial) e sem entrar no app/site.
// Quem está pagando nunca é apagado, mesmo sem abrir o app.
function inactivityState(acc, at) {
  const nowMs = at || Date.now();
  if (!acc || acc.deleted) return { action: "none", reason: "deleted" };
  if (MASTER_EMAILS.includes(String(acc.email || "").toLowerCase())) return { action: "none", reason: "master" };
  const accessUntil = Math.max(Number(acc.planUntil) || 0, Number(acc.trialUntil) || 0);
  if (accessUntil > nowMs) return { action: "none", reason: "active-plan", accessUntil };
  const inactiveSince = Number(acc.inactiveSince) || Math.max(accessUntil, Number(acc.lastActivityAt) || 0, Number(acc.createdAt) || 0);
  if (!inactiveSince) return { action: "none", reason: "no-clock" };
  const deleteAt = inactiveSince + INACTIVE_DELETE_DAYS * 864e5;
  const warnedAt = Number(acc.deletionWarnedAt) || 0;
  // Só apaga com aviso prévio de pelo menos 30 dias: conta antiga descoberta
  // já vencida é avisada primeiro e ganha 30 dias para voltar.
  const scheduledAt = warnedAt ? Math.max(deleteAt, warnedAt + 30 * 864e5) : deleteAt;
  if (warnedAt && nowMs >= scheduledAt) return { action: "delete", inactiveSince, deleteAt: scheduledAt };
  if (!warnedAt && nowMs >= inactiveSince + INACTIVE_WARN_DAYS * 864e5)
    return { action: "warn", inactiveSince, deleteAt: Math.max(deleteAt, nowMs + 30 * 864e5) };
  return { action: "none", reason: "within-window", inactiveSince, deleteAt: scheduledAt };
}
async function deleteAccountData(accountId, acc, at, db) {
  const companies = (await db.listDocs("companies")).filter(c => String(c.ownerUid) === String(accountId));
  const companyIds = new Set(companies.map(c => String(c.id)));
  const inCompany = d => companyIds.has(String(d.companyId || ""));
  let deleted = 0, legalKept = 0;
  for (const e of await db.listDocs("employees"))
    if (String(e.ownerUid) === String(accountId) || inCompany(e)) { await db.deleteDoc("employees", e.id); deleted++; }
  for (const p of await db.listDocs("punches")) {
    if (!inCompany(p)) continue;
    if (Number(p.ts) > at - LEGAL_PUNCH_DAYS * 864e5) {
      // Obrigação legal: fica só o registro mínimo do ponto (sem foto,
      // localização nem observação) até completar 5 anos.
      await db.deleteFields("punches", p.id, ["selfie", "lat", "lng", "distance", "outside", "obs", "faceVerified", "faceConfidence"]);
      await db.setDoc("punches", p.id, { legalRetentionUntil: Number(p.ts) + LEGAL_PUNCH_DAYS * 864e5, selfieDeletedAt: at });
      legalKept++;
    } else { await db.deleteDoc("punches", p.id); deleted++; }
  }
  for (const r of await db.listDocs("requests")) {
    if (!inCompany(r)) continue;
    if (r.hasAttachment && Number(r.createdAt) > at - LEGAL_DOC_DAYS * 864e5) {
      await db.setDoc("requests", r.id, { legalRetentionUntil: Number(r.createdAt) + LEGAL_DOC_DAYS * 864e5 });
      legalKept++;
    } else { await db.deleteDoc("requests", r.id); deleted++; }
  }
  for (const s of await db.listDocs("support"))
    if (String(s.ownerUid) === String(accountId)) { await db.deleteDoc("support", s.id); deleted++; }
  for (const c of companies) { await db.deleteDoc("companies", c.id); deleted++; }
  // Conta vira só uma lápide mínima (id + data), para não renascer vazia no
  // próximo login. Cobranças (efi_charges/efi_card_charges) ficam: são
  // registro fiscal do pagamento.
  await db.deleteFields("accounts", accountId,
    ["email", "companyName", "planTier", "referralCode", "referredBy", "efiSubscriptionId", "lastEfiTxid", "pixUntil", "paidUntil"]);
  await db.setDoc("accounts", accountId, { deleted: true, deletedAt: at, plan: "none", planUntil: 0, trialUntil: 0, efiStatus: "deleted" });
  return { deleted, legalKept };
}
async function runInactivityCleanup(at, deps) {
  const nowMs = at || Date.now();
  const db = deps || { listDocs, setDoc, deleteDoc, deleteFields };
  const summary = { checked: 0, warned: 0, deletedAccounts: 0, deletedDocs: 0, legalKept: 0 };
  for (const acc of await db.listDocs("accounts")) {
    summary.checked++;
    const st = inactivityState(acc, nowMs);
    if (st.action === "warn") {
      await db.setDoc("accounts", acc.id, { inactiveSince: st.inactiveSince, deletionWarnedAt: nowMs, deletionScheduledAt: st.deleteAt });
      // Aviso prévio registrado e aberto no suporte (a equipe avisa o
      // cliente); o mesmo aviso aparece no app/site ao entrar.
      await db.setDoc("support", "aviso-exclusao-" + acc.id + "-" + nowMs, {
        companyId: "", ownerUid: String(acc.id), fromUid: "sistema", fromName: "VeroPonto",
        fromRole: "sistema", companyName: acc.companyName || "", email: acc.email || "",
        kind: "aviso_exclusao", status: "aberta", reply: "", chat: "", createdAt: nowMs,
        text: "Conta sem uso e sem plano ativo: os dados serão excluídos em " +
          new Date(st.deleteAt).toLocaleDateString("pt-BR") +
          " se a empresa não voltar a usar/assinar. Avisar o cliente (" + (acc.email || "sem e-mail") + ").",
      });
      summary.warned++;
    } else if (st.action === "delete") {
      const r = await deleteAccountData(acc.id, acc, nowMs, db);
      summary.deletedAccounts++; summary.deletedDocs += r.deleted; summary.legalKept += r.legalKept;
    }
  }
  return summary;
}
module.exports = { PLANS, TEST_EMAIL, PUBLIC_ORIGIN, MASTER_EMAILS, cors, efi, newTxid, getDoc, setDoc, listDocs, queryDocs, createDoc, deleteDoc, deleteFields, activatePremium, efiConfirmPaid, efiEnsureWebhook, inactivityState, runInactivityCleanup };
