// Ping público de suporte: retorna SOMENTE {open, latest}.
// Sem conteúdo, nome, email ou id de mensagem — por isso não exige segredo.
const { supportPing } = require("../lib/support");
module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,OPTIONS");
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "GET") return res.status(405).json({ error: "method" });
  try {
    return res.json(await supportPing());
  } catch (e) {
    console.error("support-ping:", e && e.message);
    return res.status(502).json({ error: "unavailable", detail: String((e && e.message) || "").slice(0, 120) });
  }
};
