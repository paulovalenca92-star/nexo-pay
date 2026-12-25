// Aviso leve do app: só registra o id da mensagem criada (sem conteúdo).
module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  const id = req.body && typeof req.body.id === "string" ? req.body.id.slice(0, 128) : "";
  console.log("support-notify", id || "(sem id)", new Date().toISOString());
  return res.json({ ok: true });
};
