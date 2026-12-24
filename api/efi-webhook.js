const { cors, efiConfirmPaid } = require("../lib/efi");
// Efí chama POST {webhookUrl}/pix — rewrite no vercel.json manda /api/efi-webhook/pix pra cá.
module.exports = async (req, res) => {
  cors(res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (process.env.EFI_WEBHOOK_HMAC && (!req.query || req.query.hmac !== process.env.EFI_WEBHOOK_HMAC))
    return res.status(401).send("hmac");
  for (const p of ((req.body && req.body.pix) || [])) {
    if (p.txid) { try { await efiConfirmPaid(p.txid); } catch (e) { /* reconsulta no status */ } }
  }
  return res.status(200).send("ok");
};
