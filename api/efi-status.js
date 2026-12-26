const { cors, efiConfirmPaid } = require("../lib/efi");
module.exports = async (req, res) => {
  cors(res);
  if (req.method === "OPTIONS") return res.status(204).end();
  const txid = (req.query && (req.query.txid || req.query.id)) || null;
  if (!txid) return res.status(400).json({ error: "txid" });
  try {
    const r = await efiConfirmPaid(txid);
    return res.json({ status: r.paid && r.mapped !== false ? "approved" : (r.expired ? "expired" : ((r.status === "ATIVA" || r.paid) ? "pending" : String(r.status).toLowerCase())), efi_status: r.status });
  } catch (e) { return res.status(502).json({ error: String(e && e.message || e) }); }
};
