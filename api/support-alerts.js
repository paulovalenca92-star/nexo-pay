const { secretOk, listOpenSupport } = require("../lib/support");
module.exports = async (req, res) => {
  if (req.method !== "GET") return res.status(405).json({ error: "method" });
  if (!secretOk(req)) return res.status(401).json({ error: "unauthorized" });
  try {
    const alerts = await listOpenSupport(20);
    return res.json({ count: alerts.length, alerts });
  } catch (e) {
    return res.status(502).json({ error: String((e && e.message) || e) });
  }
};
