const { secretOk, replySupport } = require("../lib/support");
module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  if (!secretOk(req)) return res.status(401).json({ error: "unauthorized" });
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = null; } }
  const id = body && String(body.id || "").trim();
  const reply = body && String(body.reply || "").trim();
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) return res.status(400).json({ error: "id" });
  if (!reply || reply.length > 2000) return res.status(400).json({ error: "reply" });
  try {
    const out = await replySupport(id, reply);
    return res.json({ ok: true, id: out.id, status: out.status });
  } catch (e) {
    return res.status(502).json({ error: String((e && e.message) || e) });
  }
};
