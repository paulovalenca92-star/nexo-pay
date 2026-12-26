// Nexo Pay / Efí — Vercel serverless (Node). mTLS com pfx da env, sem PC.
const https = require("https");
const crypto = require("crypto");
const TEST_EMAIL = "paulovalenca94@gmail.com";
// amount = Pix; cardAmount = cartão (Teste: Pix R$1, cartão R$3 = mínimo Efí)
const PLANS = { "teste1": { amount: 1.00, cardAmount: 3.00, name: "Teste", activatesTier: "5" }, "5": { amount: 9.90, name: "Essencial" }, "10": { amount: 29.90, name: "Equipe" }, "25": { amount: 49.90, name: "Empresa" }, "50": { amount: 89.90, name: "Corporativo" } };
const PROJECT = "veroponto-f7f73";
const EFI_BASE = "https://pix.api.efipay.com.br";
// Origem fixa: nunca montar webhook a partir do Host da requisição (um Host
// forjado desviaria as notificações Pix/cartão para outro servidor).
const PUBLIC_ORIGIN = (process.env.PUBLIC_ORIGIN || "https://nexo-pay-sigma.vercel.app").replace(/\/+$/, "");

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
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
const parseFields = (j) => { const o = {}; for (const [k, v] of Object.entries(j.fields || {})) o[k] = v.integerValue !== undefined ? Number(v.integerValue) : (v.booleanValue !== undefined ? v.booleanValue : v.stringValue); return o; };
const toFields = (fields) => { const b = { fields: {} }; for (const [k, v] of Object.entries(fields)) b.fields[k] = typeof v === "number" ? { integerValue: String(Math.round(v)) } : typeof v === "boolean" ? { booleanValue: v } : { stringValue: String(v) }; return b; };
async function getDoc(coll, id) {
  const token = await firebaseToken();
  const r = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/${coll}/${id}`, { headers: { Authorization: "Bearer " + token } });
  return r.ok ? parseFields(await r.json()) : null;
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
  // noStack (Teste): garante 30 dias a partir de agora, sem somar a cada
  // novo teste; se já houver período maior, mantém o maior.
  const planUntil = opts.noStack ? Math.max(current, Date.now() + days * 864e5)
    : Math.max(Date.now(), current) + days * 864e5;
  const fields = { plan: "premium", planTier: tier, planUntil, ...(extra || {}) };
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
      await activatePremium(charge.accountId, PLANS[charge.tier].activatesTier || charge.tier, 30, { lastEfiTxid: txid, efiStatus: "pix_approved" }, charge.tier === "teste1",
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
module.exports = { PLANS, TEST_EMAIL, PUBLIC_ORIGIN, cors, efi, newTxid, getDoc, setDoc, activatePremium, efiConfirmPaid, efiEnsureWebhook };
