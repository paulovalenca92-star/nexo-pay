const { TEST_EMAIL, PUBLIC_ORIGIN, cors, efi, newTxid, getDoc, setDoc, efiEnsureWebhook } = require("../lib/efi");
const { checkoutPlan } = require("../lib/pricing");
module.exports = async (req, res) => {
  cors(res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST" });
  const { accountId, email, tier, employees } = req.body || {};
  // Valor recalculado no servidor pela quantidade de funcionários; nenhum
  // valor enviado pelo cliente é aceito.
  const plan = checkoutPlan({ tier, employees });
  if (!accountId || !plan) return res.status(400).json({ error: "Informe a quantidade de funcionários da proposta para assinar." });
  const acc = await getDoc("accounts", accountId).catch(() => null);
  if (!acc || String(acc.email || "").toLowerCase() !== String(email || "").toLowerCase())
    return res.status(403).json({ error: "conta não encontrada para assinar" });
  if (plan.test && String(acc.email || "").toLowerCase() !== TEST_EMAIL)
    return res.status(403).json({ error: "plano de teste indisponível" });
  try {
    const txid = newTxid();
    await setDoc("efi_charges", txid, { accountId, tier: plan.tier, employees: plan.employees, email: email || "", status: "PENDING", amountCents: plan.amountCents, createdAt: Date.now() });
    const { status, json: cob } = await efi("PUT", "/v2/cob/" + txid, {
      calendario: { expiracao: 3 * 86400 },
      valor: { original: plan.amount.toFixed(2) },
      chave: process.env.EFI_PIX_KEY,
      solicitacaoPagador: "VeroPonto " + plan.employees + " funcionarios (1 mes) via Nexo Pay",
      infoAdicionais: [
        { nome: "Aplicativo", valor: "VeroPonto via Nexo Pay" },
        { nome: "Plano", valor: plan.test ? "Teste" : plan.name + " - " + plan.employees + " funcionarios" },
      ],
    });
    if (!cob.loc || !cob.loc.id) return res.status(status || 502).json({ error: cob.mensagem || cob.title || "Efí recusou a cobrança Pix" });
    const { json: qr } = await efi("GET", "/v2/loc/" + cob.loc.id + "/qrcode");
    await efiEnsureWebhook(PUBLIC_ORIGIN);
    return res.json({
      txid, qr_code: qr.qrcode || cob.pixCopiaECola || null, qr_base64: qr.imagemQrcode || null,
      amount: plan.amount, expires: new Date(Date.now() + 3 * 864e5).toISOString(),
      employees: plan.employees, tier: plan.tier,
      payer_notice: "Pagamento processado via Nexo Pay. Plano " + plan.name + " para " + plan.employees + " funcionário(s).",
    });
  } catch (e) { return res.status(502).json({ error: String(e && e.message || e) }); }
};
