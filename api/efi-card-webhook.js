const { cors } = require("../lib/efi");
const { handleNotification } = require("../lib/cobrancas");
// Efí Cobranças: POST form com notification=<token>; consultamos o token na API.
module.exports = async (req, res) => {
  cors(res);
  if (req.method === "OPTIONS") return res.status(204).end();
  const token = (req.body && req.body.notification) || (req.query && req.query.notification);
  if (!token) return res.status(200).send("ok");
  try { await handleNotification(token); } catch (e) { /* Efí tenta de novo; status também confirma */ }
  return res.status(200).send("ok");
};
