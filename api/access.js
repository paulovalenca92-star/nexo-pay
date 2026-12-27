// POST /api/access { idToken, action, ... }
// Ações mínimas para funcionar com as regras endurecidas do Firestore:
// - resolveReferral: código de indicação -> apenas o id do indicador;
// - createCompany: cria empresa com código VPxxxx único no servidor;
// - employeePlanStatus: devolve só bloqueado/liberado + facialRequired.
// A identidade vem sempre do idToken do Firebase, nunca de uid enviado.
const { cors } = require("../lib/efi");
const { resolveReferral, createCompanyForOwner, employeePlanStatus } = require("../lib/access");

const hits = new Map();
function rateLimited(uid, action) {
  const limits = { resolveReferral: 30, createCompany: 20, employeePlanStatus: 600 };
  const max = limits[action] || 60;
  const key = uid + "|" + action;
  const nowMs = Date.now();
  const list = (hits.get(key) || []).filter(t => nowMs - t < 60 * 60 * 1000);
  if (list.length >= max) return true;
  list.push(nowMs);
  hits.set(key, list);
  if (hits.size > 5000) hits.clear();
  return false;
}

async function callerFromToken(idToken) {
  if (!idToken) return null;
  const r = await fetch(
    "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + process.env.FIREBASE_API_KEY,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken }) });
  const j = await r.json().catch(() => ({}));
  const user = j && j.users && j.users[0];
  if (!r.ok || !user || !user.localId) return null;
  return { uid: user.localId, email: String(user.email || "").toLowerCase(), emailVerified: !!user.emailVerified };
}

module.exports = async (req, res) => {
  cors(res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST", code: "METHOD" });
  const body = req.body || {};
  const action = String(body.action || "");
  try {
    const caller = await callerFromToken(String(body.idToken || ""));
    if (!caller) return res.status(401).json({ error: "Sessão expirada. Entre de novo.", code: "AUTH" });
    if (rateLimited(caller.uid, action))
      return res.status(429).json({ error: "Muitas tentativas seguidas. Aguarde um pouco.", code: "RATE_LIMIT" });
    if (action === "resolveReferral") return res.json(await resolveReferral(caller.uid, body.code));
    if (action === "createCompany") return res.json(await createCompanyForOwner(caller, body.company || {}));
    if (action === "employeePlanStatus") return res.json(await employeePlanStatus(caller, body));
    return res.status(400).json({ error: "Ação inválida.", code: "ACTION" });
  } catch (e) {
    return res.status(e.statusCode || 502).json({ error: String((e && e.message) || e), code: "ACCESS" });
  }
};
