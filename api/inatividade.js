// Limpeza diária de contas inativas: aviso aos 60 dias sem uso/sem plano,
// exclusão aos 90 (com aviso prévio de 30 dias), exceto guarda legal.
// Protegido: Vercel Cron manda Authorization: Bearer <CRON_SECRET>;
// manualmente, x-support-secret com o SUPPORT_SECRET já existente.
const crypto = require("crypto");
const { runInactivityCleanup } = require("../lib/efi");
function ok(req) {
  const given = String((req.headers && (req.headers.authorization || req.headers["x-support-secret"])) || "").replace(/^Bearer\s+/i, "");
  for (const expected of [process.env.CRON_SECRET, process.env.SUPPORT_SECRET]) {
    if (!expected || !given) continue;
    const a = Buffer.from(given), b = Buffer.from(String(expected));
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  }
  return false;
}
module.exports = async (req, res) => {
  if (!ok(req)) return res.status(401).json({ error: "unauthorized" });
  try { return res.json({ ok: true, ...(await runInactivityCleanup()) }); }
  catch (e) { return res.status(500).json({ error: String(e && e.message || e) }); }
};
