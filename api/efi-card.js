const { PLANS, TEST_EMAIL, cors, getDoc } = require("../lib/efi");
const { createTransparentSubscription, subscriptionStatus } = require("../lib/cobrancas");
module.exports = async (req, res) => {
  cors(res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method === "GET") {
    if(req.query&&req.query.config){const id=String(process.env.EFI_ACCOUNT_ID||"").trim(); if(!id)return res.status(503).json({error:"Identificador da conta Efí não configurado (EFI_ACCOUNT_ID)"}); return res.json({account_id:id,environment:"production"});}
    const id = req.query && req.query.subscription_id;
    if (!id) return res.status(400).json({ error: "subscription_id" });
    try {
      const st = await subscriptionStatus(id);
      return res.json({ status: st === "active" ? "approved" : st });
    } catch (e) { return res.status(502).json({ error: String(e && e.message || e) }); }
  }
  if (req.method !== "POST") return res.status(405).json({ error: "POST" });
  const { accountId, email, tier, payment_token, customer, billing_address } = req.body || {};
  const plan = PLANS[String(tier)];
  if (!accountId || !plan) return res.status(400).json({ error: "dados incompletos" });
  if (String(tier) === "teste1") {
    if (String(email || "").toLowerCase() !== TEST_EMAIL) return res.status(403).json({ error: "plano de teste indisponível" });
    const acc = await getDoc("accounts", accountId).catch(() => null);
    if (!acc || String(acc.email || "").toLowerCase() !== TEST_EMAIL) return res.status(403).json({ error: "plano de teste indisponível" });
  }
  if(!payment_token||!customer||!customer.name||!customer.cpf||!customer.email||!customer.phone_number||!customer.birth||!billing_address||!billing_address.street||!billing_address.neighborhood||!billing_address.zipcode||!billing_address.city||!billing_address.state) return res.status(400).json({error:"Preencha os dados do cartão e do titular para continuar."});
  try {
    const origin = "https://" + (req.headers["x-forwarded-host"] || req.headers.host);
    billing_address.number = String(billing_address.number || "").trim() || "S/N";
    const r = await createTransparentSubscription({ accountId, email, tier: String(tier), origin, payment_token, customer, billing_address });
    return res.json({ ...r, payer_notice: "Pagamento processado via Nexo Pay. Plano " + plan.name + "." });
  } catch (e) { return res.status(502).json({ error: String(e && e.message || e) }); }
};
