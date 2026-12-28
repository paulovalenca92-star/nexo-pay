// Preço VeroPonto: tabela suave por funcionários ativos somando todas as
// empresas/CNPJs da conta, calculada só no servidor. Simulador, painel e
// checkout usam esta mesma fonte central; o cliente vê plano, faixa e total,
// sem fórmula interna. O total nunca vem do cliente.
const crypto = require("crypto");

const MAX_EMPLOYEES = 1000;

// Configuração central e ajustável por ambiente, sem espalhar valores pelo
// site/painel/checkout. VEROPONTO_PRICING_JSON pode sobrescrever somente os
// campos numéricos conhecidos; qualquer valor inválido volta ao padrão seguro.
// Exemplo: {"baseCents":2990,"ratesCents":[400,350,270,450]}
const DEFAULT_PRICING = Object.freeze({
  baseEmployees: 5,
  baseCents: 2990,
  // 6–10, 11–25, 26–50 e 51+ (centavos por funcionário acima da faixa anterior)
  ratesCents: Object.freeze([400, 350, 270, 450]),
});
function pricingConfig(env) {
  const source = env || process.env;
  let parsed = {};
  try { parsed = JSON.parse(source.VEROPONTO_PRICING_JSON || "{}") || {}; } catch (_) { parsed = {}; }
  const intIn = (v, min, max, fallback) =>
    Number.isInteger(Number(v)) && Number(v) >= min && Number(v) <= max ? Number(v) : fallback;
  const rates = Array.isArray(parsed.ratesCents) ? parsed.ratesCents : [];
  return {
    baseEmployees: intIn(parsed.baseEmployees, 1, 50, DEFAULT_PRICING.baseEmployees),
    baseCents: intIn(parsed.baseCents, 100, 1000000, DEFAULT_PRICING.baseCents),
    ratesCents: DEFAULT_PRICING.ratesCents.map((fallback, i) =>
      intIn(rates[i], 0, 100000, fallback)),
  };
}
const PRICING = pricingConfig();

// As faixas continuam definindo limite de empresas e funções liberadas.
// O limite de funcionários da conta paga é a quantidade contratada.
const TIERS = [
  { tier: "5", name: "Inicial", rangeLabel: "até 5 funcionários", maxEmployees: 5, companies: 1 },
  { tier: "10", name: "Operação", rangeLabel: "6 a 10 funcionários", maxEmployees: 10, companies: 2 },
  { tier: "25", name: "Gestão", rangeLabel: "11 a 25 funcionários", maxEmployees: 25, companies: 3 },
  { tier: "50", name: "Escala", rangeLabel: "26 a 50 funcionários", maxEmployees: 50, companies: 4 },
  { tier: "100", name: "Corporativo automático", rangeLabel: "51 ou mais funcionários", maxEmployees: 100, companies: 8 },
  { tier: "200", name: "Corporativo automático", rangeLabel: "51 ou mais funcionários", maxEmployees: 200, companies: 12 },
  { tier: "500", name: "Corporativo automático", rangeLabel: "51 ou mais funcionários", maxEmployees: 500, companies: 24 },
  { tier: "1000", name: "Corporativo automático", rangeLabel: "51 ou mais funcionários", maxEmployees: 1000, companies: 48 },
];

function normalizeEmployees(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > MAX_EMPLOYEES) return null;
  return n;
}

function tierForEmployees(employees) {
  const n = normalizeEmployees(employees);
  if (!n) return null;
  return TIERS.find((t) => n <= t.maxEmployees) || null;
}

function quoteForEmployees(employees) {
  const n = normalizeEmployees(employees);
  const tier = tierForEmployees(n);
  if (!n || !tier) return null;
  const cfg = PRICING;
  const extra = (from, to, rate) => Math.max(0, Math.min(n, to) - from) * rate;
  const amountCents = cfg.baseCents
    + extra(cfg.baseEmployees, 10, cfg.ratesCents[0])
    + extra(10, 25, cfg.ratesCents[1])
    + extra(25, 50, cfg.ratesCents[2])
    + Math.max(0, n - 50) * cfg.ratesCents[3];
  return {
    employees: n,
    tier: tier.tier,
    planName: tier.name,
    rangeLabel: tier.rangeLabel,
    companies: tier.companies,
    amountCents,
    amount: amountCents / 100,
  };
}

// Plano de cobrança para Pix/cartão. O plano de teste interno é a única
// exceção e continua restrito à conta de teste nas rotas de pagamento.
function checkoutPlan({ tier, employees } = {}) {
  if (String(tier || "") === "teste1") {
    return {
      tier: "teste1", name: "Teste", employees: 5, companies: 1,
      amount: 1.00, cardAmount: 3.00, amountCents: 100,
      cardAmountCents: 300, activatesTier: "5", test: true,
    };
  }
  const quote = quoteForEmployees(employees);
  if (!quote) return null;
  if (tier !== undefined && tier !== null && tier !== "" && String(tier) !== quote.tier)
    return null;
  return {
    tier: quote.tier,
    name: quote.planName,
    employees: quote.employees,
    companies: quote.companies,
    amount: quote.amount,
    cardAmount: quote.amount,
    amountCents: quote.amountCents,
    cardAmountCents: quote.amountCents,
    activatesTier: quote.tier,
    test: false,
  };
}

const clean = (v, max) => String(v || "").trim().replace(/\s+/g, " ").slice(0, max);
const digits = (v) => String(v || "").replace(/\D/g, "");

function validateProposal(input) {
  const body = input || {};
  if (clean(body.website, 100)) return { error: "Não foi possível enviar a proposta." };
  const employees = normalizeEmployees(body.employees);
  if (!employees)
    return { error: "Informe a quantidade de funcionários (de 1 a 1000). Para mais de 1000, fale com nossa equipe." };
  const companiesRaw = body.companies === undefined || body.companies === "" ? 1 : Number(body.companies);
  if (!Number.isInteger(companiesRaw) || companiesRaw < 1 || companiesRaw > 48)
    return { error: "Informe a quantidade de empresas (de 1 a 48)." };
  const quote = quoteForEmployees(employees);
  if (companiesRaw > quote.companies)
    return { error: "Para " + employees + " funcionário(s), a proposta inclui até " + quote.companies +
      " empresa(s). Para mais empresas, fale com nossa equipe." };
  const proposal = {
    company: clean(body.company, 120),
    name: clean(body.name, 120),
    email: clean(body.email, 160).toLowerCase(),
    phone: digits(body.phone).slice(0, 11),
    city: clean(body.city, 80),
    message: clean(body.message, 1000),
    employees,
    companies: companiesRaw,
    accountId: clean(body.accountId, 128),
  };
  if (proposal.company.length < 2) return { error: "Informe o nome da empresa." };
  if (proposal.name.length < 2) return { error: "Informe seu nome." };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(proposal.email))
    return { error: "Informe um e-mail válido para receber a proposta." };
  if (proposal.phone && (proposal.phone.length < 10 || proposal.phone.length > 11))
    return { error: "Informe o celular com DDD, ou deixe em branco." };
  return { proposal, quote };
}

function moneyBR(cents) {
  return "R$ " + (Number(cents) / 100).toFixed(2).replace(".", ",");
}

async function createProposal(input, deps) {
  const checked = validateProposal(input);
  if (checked.error) {
    const e = new Error(checked.error);
    e.statusCode = 400;
    throw e;
  }
  const { proposal, quote } = checked;
  const db = deps || require("./efi");
  const id = "prop-" + crypto.randomBytes(12).toString("hex");
  const nowMs = Date.now();
  const record = {
    ...proposal,
    tier: quote.tier,
    planName: quote.planName,
    rangeLabel: quote.rangeLabel,
    amountCents: quote.amountCents,
    status: "aberta",
    source: clean((input || {}).source, 40) || "site",
    createdAt: nowMs,
  };
  await db.setDoc("proposals", id, record);
  // A proposta também entra na fila de suporte: é assim que a equipe recebe
  // o aviso e responde/negocia, sem criar outra caixa para acompanhar.
  const text = "Solicitação de proposta VeroPonto\n" +
    "Empresa: " + proposal.company + "\n" +
    "Responsável: " + proposal.name + "\n" +
    "E-mail: " + proposal.email + "\n" +
    (proposal.phone ? "Celular: " + proposal.phone + "\n" : "") +
    (proposal.city ? "Cidade/UF: " + proposal.city + "\n" : "") +
    "Funcionários: " + proposal.employees + "\n" +
    "Empresas: " + proposal.companies + "\n" +
    "Total mensal calculado: " + moneyBR(quote.amountCents) + "\n" +
    (proposal.message ? "Mensagem: " + proposal.message : "");
  await db.setDoc("support", id, {
    companyId: "",
    ownerUid: proposal.accountId || "",
    fromUid: proposal.accountId || id,
    fromName: proposal.name,
    fromRole: "admin",
    companyName: proposal.company,
    email: proposal.email,
    kind: "proposta",
    text,
    chat: "",
    reply: "",
    status: "aberta",
    createdAt: nowMs,
  });
  return {
    proposalId: id,
    employees: quote.employees,
    companies: proposal.companies,
    companiesLimit: quote.companies,
    tier: quote.tier,
    planName: quote.planName,
    rangeLabel: quote.rangeLabel,
    amount: quote.amount,
    amountCents: quote.amountCents,
    notice: "Proposta registrada. Nossa equipe entrará em contato para confirmar os dados e negociar as condições.",
  };
}

module.exports = {
  DEFAULT_PRICING,
  PRICING,
  pricingConfig,
  MAX_EMPLOYEES,
  TIERS,
  normalizeEmployees,
  tierForEmployees,
  quoteForEmployees,
  checkoutPlan,
  validateProposal,
  createProposal,
  moneyBR,
};
