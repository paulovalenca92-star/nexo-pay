// Alerta de suporte VeroPonto — leitura protegida da coleção `support`.
const crypto = require("crypto");
const PROJECT = "veroponto-f7f73";

function secretOk(req) {
  const expected = process.env.SUPPORT_SECRET || "";
  const given = (req.headers && (req.headers["x-support-secret"] || req.headers["X-Support-Secret"])) || "";
  if (!expected || !given) return false;
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function firebaseToken(fetchFn) {
  const f = fetchFn || fetch;
  const r = await f("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=" + process.env.FIREBASE_API_KEY, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: process.env.WORKER_EMAIL, password: process.env.WORKER_PASSWORD, returnSecureToken: true }),
  });
  const j = await r.json();
  if (!j.idToken) throw new Error("Firebase Auth recusou o usuário do sistema");
  return j.idToken;
}

const parseFields = (j) => {
  const o = {};
  for (const [k, v] of Object.entries((j && j.fields) || {}))
    o[k] = v.integerValue !== undefined ? Number(v.integerValue)
      : v.doubleValue !== undefined ? Number(v.doubleValue)
      : v.booleanValue !== undefined ? v.booleanValue
      : v.timestampValue !== undefined ? Date.parse(v.timestampValue)
      : v.stringValue;
  return o;
};

function summarize(doc) {
  const f = parseFields(doc);
  const id = String((doc && doc.name) || "").split("/").pop();
  const text = String(f.text || "");
  return {
    id,
    empresa: f.companyName || f.fromName || "",
    remetente: f.fromName || "",
    email: f.email || "",
    papel: f.fromRole || "",
    status: f.status || "",
    mensagem: text.length > 280 ? text.slice(0, 280) + "…" : text,
    criadaEm: f.createdAt || 0,
    criadaEmISO: f.createdAt ? new Date(f.createdAt).toISOString() : null,
  };
}

// Lista documentos recentes e filtra abertas (sem exigir índice composto).
async function listOpenSupport(limit, fetchFn) {
  const f = fetchFn || fetch;
  const token = await firebaseToken(f);
  const url = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/support?pageSize=100`;
  const r = await f(url, { headers: { Authorization: "Bearer " + token } });
  if (!r.ok) throw new Error("Firestore recusou a leitura de suporte (" + r.status + ")");
  const j = await r.json();
  return (j.documents || [])
    .map(summarize)
    .filter(m => m.status === "aberta")
    .sort((a, b) => b.criadaEm - a.criadaEm)
    .slice(0, limit || 20);
}

// Ping público: SOMENTE quantidade de abertas e timestamp (ms) da mais recente.
// Nenhum conteúdo, nome, email ou id sai daqui — dispensa segredo manual.
async function supportPing(fetchFn) {
  const open = await listOpenSupport(100, fetchFn);
  return { open: open.length, latest: open.length && open[0].criadaEm ? open[0].criadaEm : null };
}

async function replySupport(id, reply, fetchFn) {
  const f = fetchFn || fetch;
  const token = await firebaseToken(f);
  const url = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/support/${encodeURIComponent(id)}?updateMask.fieldPaths=reply&updateMask.fieldPaths=status`;
  const r = await f(url, {
    method: "PATCH",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ fields: { reply: { stringValue: String(reply) }, status: { stringValue: "respondida" } } }),
  });
  if (!r.ok) throw new Error("Firestore recusou a resposta de suporte (" + r.status + ")");
  return { id, status: "respondida" };
}

module.exports = { secretOk, firebaseToken, parseFields, summarize, listOpenSupport, supportPing, replySupport };
