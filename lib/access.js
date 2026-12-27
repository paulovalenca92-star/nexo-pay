// Acessos mínimos para as regras endurecidas do Firestore.
//
// O cliente não consulta mais accounts/companies/employees de forma ampla:
// ele chama /api/access com o próprio idToken e recebe só o resultado
// necessário (indicador, empresa criada ou bloqueado/liberado). O servidor
// usa o usuário sistema já existente; nenhuma credencial nova é criada.
const crypto = require("crypto");
const { MASTER_EMAILS } = require("./efi");
const { TIERS } = require("./pricing");

const TIER_LIMITS = {
  none: { employees: 0, companies: 1 },
  top: { employees: 100, companies: 8 },
};
for (const t of TIERS) TIER_LIMITS[t.tier] = { employees: t.maxEmployees, companies: t.companies };

function fail(message, statusCode) {
  const e = new Error(message);
  e.statusCode = statusCode || 400;
  return e;
}
function isMaster(acc) {
  return !!acc && MASTER_EMAILS.includes(String(acc.email || "").toLowerCase());
}
function premiumUntil(acc) {
  return Math.max(Number(acc && acc.planUntil) || 0, Number(acc && acc.trialUntil) || 0);
}
function planLimits(acc, at) {
  const nowMs = at || Date.now();
  if (!acc) return { ...TIER_LIMITS.none };
  if (isMaster(acc)) return { employees: Infinity, companies: Infinity, facialRequired: true };
  if (premiumUntil(acc) <= nowMs) return { ...TIER_LIMITS.none, facialRequired: false };
  const paid = (Number(acc.planUntil) || 0) > nowMs;
  let tier = paid ? String(acc.planTier || "10") : String(acc.trialTier || "50");
  if (!paid && tier === "50") tier = "50";
  if (!TIER_LIMITS[tier]) tier = paid ? "10" : "50";
  const base = TIER_LIMITS[tier];
  return {
    employees: paid && Number(acc.planEmployees) > 0 ? Number(acc.planEmployees) : base.employees,
    companies: base.companies,
    facialRequired: ["50", "100", "200", "500", "1000", "top"].includes(tier),
  };
}
function employeePlanDecision({ acc, companies, employees, employee, company, at }) {
  const nowMs = at || Date.now();
  if (!acc || !employee || !company) return { blocked: true, ownerBlocked: true, facialRequired: false, reason: "not-found" };
  if (isMaster(acc)) return { blocked: false, ownerBlocked: false, facialRequired: true, reason: "master" };
  if (premiumUntil(acc) <= nowMs)
    return { blocked: true, ownerBlocked: true, facialRequired: false, reason: "no-plan" };
  const lim = planLimits(acc, nowMs);
  const sortedCompanies = [...(companies || [])].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  if (sortedCompanies.slice(lim.companies).some(c => String(c.id) === String(company.id)))
    return { blocked: true, ownerBlocked: false, facialRequired: lim.facialRequired, reason: "company-limit" };
  const companyIds = new Set(sortedCompanies.map(c => String(c.id)));
  const active = [...(employees || [])]
    .filter(e => e.active !== false && companyIds.has(String(e.companyId)))
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  if (active.slice(lim.employees).some(e => String(e.id) === String(employee.id)))
    return { blocked: true, ownerBlocked: false, facialRequired: lim.facialRequired, reason: "employee-limit" };
  return { blocked: false, ownerBlocked: false, facialRequired: lim.facialRequired, reason: "active" };
}

async function resolveReferral(callerUid, rawCode, deps) {
  const code = String(rawCode || "").trim().toUpperCase();
  if (!/^VERO-[A-Z0-9]{6}$/.test(code)) return { found: false, referredBy: "" };
  const db = deps || require("./efi");
  const found = await db.queryDocs("accounts", [["referralCode", code]], 5);
  const referrer = found.find(a => String(a.id) !== String(callerUid) && !a.deleted);
  return referrer ? { found: true, referredBy: String(referrer.id) } : { found: false, referredBy: "" };
}

function cleanCompany(input) {
  const body = input || {};
  const text = (v, max) => String(v || "").trim().slice(0, max);
  const num = (v, fallback, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
  };
  const company = {
    name: text(body.name, 160),
    cnpj: text(body.cnpj, 32),
    address: text(body.address, 300),
    lat: num(body.lat, 0, -90, 90),
    lng: num(body.lng, 0, -180, 180),
    radius: Math.round(num(body.radius, 100, 10, 5000)),
    journey: num(body.journey, 8, 1, 24),
  };
  if (!company.name) throw fail("Informe o nome da empresa.");
  return company;
}

async function createCompanyForOwner(caller, input, deps, randomCode) {
  const db = deps || require("./efi");
  const acc = await db.getDoc("accounts", caller.uid);
  if (!acc || acc.deleted || String(acc.email || "").toLowerCase() !== String(caller.email || "").toLowerCase())
    throw fail("Conta da empresa não encontrada para este login.", 403);
  const existing = await db.queryDocs("companies", [["ownerUid", caller.uid]], 1000);
  const lim = planLimits(acc);
  if (existing.length >= lim.companies)
    throw fail("Limite de empresas do plano atingido. Solicite uma proposta maior para ampliar.", 403);
  const data = cleanCompany(input);
  const makeCode = randomCode || (() => "VP" + String(1000 + Math.floor(Math.random() * 9000)));
  for (let attempt = 0; attempt < 30; attempt++) {
    const code = makeCode();
    if (!/^VP[0-9]{4}$/.test(code)) continue;
    const used = await db.queryDocs("companies", [["code", code]], 1);
    if (used.length) continue;
    const id = "co-" + crypto.randomBytes(12).toString("hex");
    const record = { ...data, code, ownerUid: caller.uid, createdAt: Date.now() };
    try {
      // Reserva atômica do código: duas criações simultâneas não conseguem
      // ficar com o mesmo VPxxxx. Se a empresa falhar depois, só aquele
      // código fica queimado; nenhum dado de cliente é exposto.
      await db.createDoc("companyCodes", code, {
        companyId: id, ownerUid: caller.uid, createdAt: record.createdAt,
      });
      const created = await db.createDoc("companies", id, record);
      return { company: { ...record, ...created, id } };
    } catch (e) {
      if (e && (e.statusCode === 409 || /already exists/i.test(String(e.message || "")))) continue;
      throw e;
    }
  }
  throw fail("Não foi possível gerar um código de empresa agora. Tente de novo.", 503);
}

async function employeePlanStatus(caller, input, deps) {
  const db = deps || require("./efi");
  const employeeId = String((input || {}).employeeId || "");
  const companyId = String((input || {}).companyId || "");
  if (!employeeId || !companyId) throw fail("Funcionário/empresa não informados.");
  const employee = await db.getDoc("employees", employeeId);
  const company = await db.getDoc("companies", companyId);
  if (!employee || !company || String(employee.companyId) !== companyId ||
      String(employee.authUid || "") !== String(caller.uid))
    throw fail("Acesso do funcionário não confere.", 403);
  const ownerUid = String(company.ownerUid || employee.ownerUid || "");
  const acc = await db.getDoc("accounts", ownerUid);
  if (!acc) return { blocked: false, ownerBlocked: false, facialRequired: false, reason: "owner-not-found" };
  const companies = await db.queryDocs("companies", [["ownerUid", ownerUid]], 1000);
  const employees = await db.queryDocs("employees", [["ownerUid", ownerUid]], 1000);
  // Compatibilidade: funcionários antigos podem não ter ownerUid gravado.
  // Nesse caso completa só pelas empresas do dono, ainda no servidor.
  const known = new Set(employees.map(e => String(e.id)));
  for (const c of companies) {
    const byCompany = await db.queryDocs("employees", [["companyId", String(c.id)]], 1000);
    for (const e of byCompany) if (!known.has(String(e.id))) { employees.push(e); known.add(String(e.id)); }
  }
  return employeePlanDecision({
    acc,
    companies,
    employees,
    employee: { ...employee, id: employeeId },
    company: { ...company, id: companyId },
  });
}

module.exports = {
  TIER_LIMITS,
  planLimits,
  employeePlanDecision,
  resolveReferral,
  cleanCompany,
  createCompanyForOwner,
  employeePlanStatus,
};
