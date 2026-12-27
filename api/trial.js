// POST /api/trial { idToken } — ativa os 7 dias grátis sem cartão.
// A identidade vem do token do Firebase (nunca de um accountId enviado pelo
// cliente) e o e-mail precisa estar confirmado, para o teste não virar
// cadastro em massa com e-mails falsos.
const { cors, getDoc } = require("../lib/efi");
const { activateFreeTrial } = require("../lib/trial");
const accessHandler = require("../lib/access-handler");

module.exports = async (req, res) => {
  cors(res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST" });
  // /api/access é reescrito para cá para respeitar o limite de 12 funções
  // do plano Hobby; as ações de acesso têm autenticação própria no handler.
  if (["resolveReferral", "createCompany", "employeePlanStatus"].includes(String((req.body || {}).action || "")))
    return accessHandler(req, res);
  const idToken = String((req.body || {}).idToken || "");
  if (!idToken) return res.status(400).json({ error: "Entre na sua conta para ativar o teste grátis." });
  try {
    const r = await fetch(
      "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + process.env.FIREBASE_API_KEY,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken }) });
    const j = await r.json().catch(() => ({}));
    const user = j && j.users && j.users[0];
    if (!r.ok || !user || !user.localId)
      return res.status(401).json({ error: "Sessão expirada. Entre de novo para ativar o teste grátis." });
    if (!user.emailVerified)
      return res.status(403).json({ error: "Confirme seu e-mail para ativar os 7 dias grátis.", code: "EMAIL_NOT_VERIFIED" });
    const acc = await getDoc("accounts", user.localId).catch(() => null);
    if (!acc || String(acc.email || "").toLowerCase() !== String(user.email || "").toLowerCase())
      return res.status(403).json({ error: "Conta da empresa não encontrada para este login." });
    const out = await activateFreeTrial(user.localId);
    return res.json({ ...out, notice: "Teste de 7 dias grátis ativado, sem cartão. Nada será cobrado ao fim do teste." });
  } catch (e) {
    return res.status(e.statusCode || 502).json({ error: String((e && e.message) || e) });
  }
};
