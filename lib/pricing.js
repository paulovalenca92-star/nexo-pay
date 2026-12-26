// Preço VeroPonto: valor por funcionário contratado, calculado só no
// servidor. O site e o aplicativo não exibem o valor unitário nem a tabela
// pública: a empresa solicita uma proposta e vê o total mensal antes de
// assinar. O total sempre é recalculado aqui — nunca vem do cliente.
const crypto = require("crypto");

const PRICE_PER_EMPLOYEE_CENTS = 390;
const MAX_EMPLOYEES = 1000;

// As faixas continuam definindo limite de empresas e funções liberadas.
// O limite de funcionários da conta paga é a quantidade contratada.
const TIERS = [
  { tier: "5", name: "Essencial", maxEmployees: 5, companies: 1 },
  { tier: "10", name: "Equipe", maxEmployees: 10, companies: 2 },
  { tier: "25", name: "Empresa", maxEmployees: 25, companies: 3 },
  { tier: "50", name: "Corporativo", maxEmployees: 50, companies: 4 },
  { tier: "100", name: "Grande Empresa", maxEmployees: 100, companies: 8 },
  { tier: "200", name: "Grande Empresa", maxEmployees: 200, companies: 12 },
  { tier: "500", name: "Grande Empresa", maxEmployees: 500, companies: 24 },
  { tier: "1000", name: "Grande Empresa", maxEmployees: 1000, companies: 48 },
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
  const amountCents = n * PRICE_PER_EMPLOYEE_CENTS;
  return {
    employees: n,
    tier: tier.tier,
    planName: tier.name,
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
    amount: quote.amount,
    amountCents: quote.amountCents,
    notice: "Proposta registrada. Nossa equipe entrará em contato para confirmar os dados e negociar as condições.",
  };
}

module.exports = {
  PRICE_PER_EMPLOYEE_CENTS,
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
