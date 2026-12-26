const { PLANS, TEST_EMAIL, cors, efi, newTxid, getDoc, setDoc, efiEnsureWebhook } = require("../lib/efi");
module.exports = async (req, res) => {
  cors(res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST" });
  const { accountId, email, tier } = req.body || {};
  const plan = PLANS[String(tier)];
  if (!accountId || !plan) return res.status(400).json({ error: "dados incompletos" });
  if (String(tier) === "teste1") {
    if (String(email || "").toLowerCase() !== TEST_EMAIL) return res.status(403).json({ error: "plano de teste indisponível" });
    const acc = await getDoc("accounts", accountId).catch(() => null);
    if (!acc || String(acc.email || "").toLowerCase() !== TEST_EMAIL) return res.status(403).json({ error: "plano de teste indisponível" });
  }
  try {
    const txid = newTxid();
    await setDoc("efi_charges", txid, { accountId, tier: String(tier), email: email || "", status: "PENDING", amountCents: Math.round(plan.amount * 100), createdAt: Date.now() });
    const { status, json: cob } = await efi("PUT", "/v2/cob/" + txid, {
      calendario: { expiracao: 3 * 86400 },
      valor: { original: plan.amount.toFixed(2) },
      chave: process.env.EFI_PIX_KEY,
      solicitacaoPagador: "VeroPonto plano " + plan.name + " (1 mes) via Nexo Pay",
      infoAdicionais: [
        { nome: "Aplicativo", valor: "VeroPonto via Nexo Pay" },
        { nome: "Plano", valor: String(tier) === "teste1" ? "Teste (ativa Essencial)" : plan.name + " ate " + tier + " funcionarios" },
      ],
    });
    if (!cob.loc || !cob.loc.id) return res.status(status || 502).json({ error: cob.mensagem || cob.title || "Efí recusou a cobrança Pix" });
    const { json: qr } = await efi("GET", "/v2/loc/" + cob.loc.id + "/qrcode");
    const origin = "https://" + (req.headers["x-forwarded-host"] || req.headers.host);
    efiEnsureWebhook(origin);
    return res.json({
      txid, qr_code: qr.qrcode || cob.pixCopiaECola || null, qr_base64: qr.imagemQrcode || null,
      amount: plan.amount, expires: new Date(Date.now() + 3 * 864e5).toISOString(),
      payer_notice: "Pagamento processado via Nexo Pay. Plano " + plan.name + ".",
    });
  } catch (e) { return res.status(502).json({ error: String(e && e.message || e) }); }
};
