// Teste grátis de 7 dias sem cartão (modelo das grandes, ex.: Sólides).
// Uma única vez por conta, só para quem nunca pagou e confirmou o e-mail.
// O teste libera o acesso completo (Corporativo: até 50 funcionários e
// 4 empresas) e NÃO cadastra cartão: nada é cobrado ao fim dos 7 dias —
// a conta simplesmente pausa até assinar no Pix ou no cartão.
const { MASTER_EMAILS, getDoc, setDoc } = require("./efi");

const TRIAL_DAYS = 7;
const TRIAL_TIER = "50"; // acesso completo durante o teste

// Decisão pura (testável sem rede): o que fazer com esta conta agora?
function trialDecision(acc, at) {
  const nowMs = at || Date.now();
  if (!acc || acc.deleted) return { action: "deny", reason: "conta não encontrada" };
  if (MASTER_EMAILS.includes(String(acc.email || "").toLowerCase()))
    return { action: "master", reason: "conta chefe já tem tudo liberado" };
  const trialUntil = Math.max(Number(acc.trialUntil) || 0, Number(acc.freeTrialUntil) || 0);
  if (trialUntil > nowMs)
    return { action: "active", trialUntil, reason: "teste já está ativo" };
  if (acc.trialUsed)
    return { action: "deny", reason: "os 7 dias grátis já foram usados nesta conta" };
  if (acc.neverPaid === false || Number(acc.paidUntil) > 0 || Number(acc.pixUntil) > 0)
    return { action: "deny", reason: "o teste grátis é para contas novas, antes da primeira assinatura" };
  if ((Number(acc.planUntil) || 0) > nowMs)
    return { action: "deny", reason: "já existe um plano ativo nesta conta" };
  return { action: "grant", trialUntil: nowMs + TRIAL_DAYS * 864e5 };
}

async function activateFreeTrial(accountId, deps) {
  const db = deps || { getDoc, setDoc };
  const acc = await db.getDoc("accounts", accountId);
  const d = trialDecision(acc);
  if (d.action === "deny") {
    const e = new Error(d.reason);
    e.statusCode = 403;
    throw e;
  }
  if (d.action === "master")
    return { activated: true, master: true, trial_until: 0, days: 0 };
  if (d.action === "active")
    return { activated: true, already: true, trial_until: d.trialUntil, days: TRIAL_DAYS };
  const nowMs = Date.now();
  await db.setDoc("accounts", accountId, {
    plan: "trial",
    planTier: TRIAL_TIER,
    trialTier: TRIAL_TIER,
    trialUntil: d.trialUntil,
    freeTrialUntil: d.trialUntil,
    trialStartedAt: nowMs,
    trialUsed: true,
    efiStatus: "free_trial",
    lastActivityAt: nowMs,
    inactiveSince: 0,
    deletionWarnedAt: 0,
    deletionScheduledAt: 0,
  });
  return { activated: true, trial_until: d.trialUntil, days: TRIAL_DAYS };
}

module.exports = { TRIAL_DAYS, TRIAL_TIER, trialDecision, activateFreeTrial };
