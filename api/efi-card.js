const { PLANS, TEST_EMAIL, PUBLIC_ORIGIN, cors, getDoc } = require("../lib/efi");
const { createTransparentSubscription, cancelSubscription, subscriptionStatus } = require("../lib/cobrancas");
const digits = (v) => String(v || "").replace(/\D/g, "");
function validCpf(c) {
  c = digits(c);
  if (c.length !== 11 || /^(\d)\1{10}$/.test(c)) return false;
  for (const t of [9, 10]) {
    let sum = 0;
    for (let i = 0; i < t; i++) sum += Number(c[i]) * (t + 1 - i);
    let d = (sum * 10) % 11;
    if (d === 10) d = 0;
    if (d !== Number(c[t])) return false;
  }
  return true;
}
function validCustomer(customer, addr) {
  if (!customer || !addr) return "Preencha os dados do cartão e do titular para continuar.";
  if (String(customer.name || "").trim().length < 3) return "Informe o nome impresso no cartão.";
  if (!validCpf(customer.cpf)) return "Confira o CPF do titular do cartão (não o CPF da empresa).";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(customer.email || "").trim())) return "Informe o e-mail do titular do cartão.";
  const phone = digits(customer.phone_number);
  if (phone.length < 10 || phone.length > 11) return "Informe o celular do titular com DDD.";
  const bm = String(customer.birth || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!bm) return "Informe a data de nascimento do titular.";
  const bd = new Date(Date.UTC(+bm[1], +bm[2] - 1, +bm[3]));
  if (+bm[1] < 1900 || bd.getUTCFullYear() !== +bm[1] || bd.getUTCMonth() !== +bm[2] - 1 ||
      bd.getUTCDate() !== +bm[3] || bd > new Date()) return "Confira a data de nascimento do titular.";
  if (!String(addr.street || "").trim() || !String(addr.neighborhood || "").trim() ||
      !String(addr.city || "").trim()) return "Preencha o endereço de cobrança completo.";
  if (digits(addr.zipcode).length !== 8) return "Confira o CEP do endereço de cobrança.";
  if (!/^[A-Za-z]{2}$/.test(String(addr.state || "").trim())) return "Confira a UF do endereço de cobrança.";
  return "";
}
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
  const { accountId, email, tier, payment_token, customer, billing_address, action } = req.body || {};
  if (action === "cancel") {
    if (!accountId || !email) return res.status(400).json({ error: "dados incompletos" });
    try { return res.json(await cancelSubscription(accountId, email)); }
    catch (e) { return res.status(502).json({ error: String(e && e.message || e) }); }
  }
  const plan = PLANS[String(tier)];
  if (!accountId || !plan) return res.status(400).json({ error: "dados incompletos" });
  // A conta precisa existir e o e-mail precisa ser o dela (vale p/ todo plano,
  // não só o teste): ninguém assina/cancela na conta de outro.
  const acc = await getDoc("accounts", accountId).catch(() => null);
  if (!acc || String(acc.email || "").toLowerCase() !== String(email || "").toLowerCase())
    return res.status(403).json({ error: "conta não encontrada para assinar" });
  if (String(tier) === "teste1" && String(acc.email || "").toLowerCase() !== TEST_EMAIL)
    return res.status(403).json({ error: "plano de teste indisponível" });
  if (!payment_token) return res.status(400).json({ error: "Preencha os dados do cartão e do titular para continuar." });
  const invalid = validCustomer(customer, billing_address);
  if (invalid) return res.status(400).json({ error: invalid });
  try {
    const origin = PUBLIC_ORIGIN;
    billing_address.number = String(billing_address.number || "").trim() || "S/N";
    const r = await createTransparentSubscription({ accountId, email, tier: String(tier), origin, payment_token, customer, billing_address });
    return res.json({ ...r, payer_notice: "Pagamento processado via Nexo Pay. Plano " + plan.name + "." });
  } catch (e) { return res.status(502).json({ error: String(e && e.message || e) }); }
};
