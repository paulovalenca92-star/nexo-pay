// POST /api/proposta
// { employees, quoteOnly:true } -> plano, faixa e total mensal, sem gravar nada.
// { company, name, email, phone, employees, companies, message } ->
// registra a proposta e coloca na fila de suporte para a equipe negociar.
// A fórmula interna não sai daqui: a resposta traz plano, faixa e total.
const { cors } = require("../lib/efi");
const { quoteForEmployees, createProposal } = require("../lib/pricing");

// Limite simples por instância contra envio em massa do formulário público.
const hits = new Map();
function rateLimited(req, email) {
  const ip = String((req.headers && (req.headers["x-forwarded-for"] || req.headers["x-real-ip"])) || "")
    .split(",")[0].trim();
  const key = ip + "|" + String(email || "").toLowerCase();
  const nowMs = Date.now();
  const list = (hits.get(key) || []).filter((t) => nowMs - t < 60 * 60 * 1000);
  if (list.length >= 5) return true;
  list.push(nowMs);
  hits.set(key, list);
  if (hits.size > 5000) hits.clear();
  return false;
}

module.exports = async (req, res) => {
  cors(res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST" });
  const body = req.body || {};
  try {
    if (body.quoteOnly) {
      const quote = quoteForEmployees(body.employees);
      if (!quote)
        return res.status(400).json({ error: "Informe a quantidade de funcionários (de 1 a 1000). Para mais de 1000, fale com nossa equipe." });
      return res.json({
        employees: quote.employees,
        tier: quote.tier,
        planName: quote.planName,
        rangeLabel: quote.rangeLabel,
        companiesLimit: quote.companies,
        amount: quote.amount,
        amountCents: quote.amountCents,
      });
    }
    if (rateLimited(req, body.email))
      return res.status(429).json({ error: "Muitas solicitações seguidas. Aguarde um pouco ou fale com nossa equipe." });
    return res.json(await createProposal(body));
  } catch (e) {
    return res.status(e.statusCode || 502).json({ error: String((e && e.message) || e) });
  }
};
