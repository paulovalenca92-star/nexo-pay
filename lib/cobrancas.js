// Nexo Pay / Efí API Cobranças (cartão/assinatura) — host próprio, sem mTLS.
// Mesmas credenciais da aplicação (EFI_CLIENT_ID/EFI_CLIENT_SECRET já na Vercel).
// Requer "API de Emissão de cobranças" ativada na aplicação Efí e, para cartão
// não presente (link/checkout), análise de limite da Efí (formulário, até 5 dias úteis).
const crypto = require("crypto");
const { PLANS, TEST_EMAIL, getDoc, setDoc, activatePremium } = require("./efi");
// Diagnóstico seguro: só booleanos e hash curto com chave (HMAC), sem dado pessoal.
// Permite comparar tentativas e saber se algum campo do titular bate com a conta
// logada ou com o recebedor conhecido (env opcional EFI_RECEIVER_EMAIL/CPF/PHONE).
function diagHash(v) {
  const key = process.env.SUPPORT_SECRET || process.env.EFI_CLIENT_SECRET || "";
  const s = String(v || "").trim().toLowerCase();
  if (!key || !s) return null;
  return crypto.createHmac("sha256", key).update(s).digest("hex").slice(0, 8);
}
const digits = (v) => String(v || "").replace(/\D/g, "");
function customerDiag({ customer, billing_address, accountEmail, tier }) {
  const c = customer || {}, a = billing_address || {};
  const recEmail = String(process.env.EFI_RECEIVER_EMAIL || "").trim().toLowerCase();
  const recCpf = digits(process.env.EFI_RECEIVER_CPF);
  const recPhone = digits(process.env.EFI_RECEIVER_PHONE);
  return {
    tier: String(tier || ""),
    emailEqualsAccount: !!accountEmail && String(c.email || "").trim().toLowerCase() === String(accountEmail).trim().toLowerCase(),
    emailEqualsReceiver: recEmail ? String(c.email || "").trim().toLowerCase() === recEmail : null,
    cpfEqualsReceiver: recCpf ? digits(c.cpf) === recCpf : null,
    phoneEqualsReceiver: recPhone ? digits(c.phone_number) === recPhone : null,
    cpfDigits: digits(c.cpf).length,
    phoneDigits: digits(c.phone_number).length,
    birthFormatOk: /^\d{4}-\d{2}-\d{2}$/.test(String(c.birth || "")),
    addressNumberSN: String(a.number || "").trim().toUpperCase() === "S/N",
    h: {
      name: diagHash(c.name), cpf: diagHash(digits(c.cpf)), email: diagHash(c.email),
      phone: diagHash(digits(c.phone_number)), birth: diagHash(c.birth),
      addr: diagHash([a.zipcode, a.street, a.number, a.complement].join("|")),
    },
  };
}
const COB_BASE = "https://cobrancas.api.efipay.com.br";
let cobTokenCache = { token: null, until: 0 };
async function cobToken() {
  if (cobTokenCache.token && Date.now() < cobTokenCache.until) return cobTokenCache.token;
  const basic = Buffer.from(process.env.EFI_CLIENT_ID + ":" + process.env.EFI_CLIENT_SECRET).toString("base64");
  const r = await fetch(COB_BASE + "/v1/authorize", {
    method: "POST",
    headers: { Authorization: "Basic " + basic, "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "client_credentials" }),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error("Efí Cobranças recusou autorização (" + r.status + "): " + (j.error_description || j.error || "verifique se a API de Emissão de cobranças está ativada na aplicação"));
  cobTokenCache = { token: j.access_token, until: Date.now() + Math.max(60, (j.expires_in || 600) - 60) * 1000 };
  return j.access_token;
}
async function cob(method, path, body) {
  const token = await cobToken();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  let r;
  try {
    r = await fetch(COB_BASE + path, {
      method, signal: ctl.signal,
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
  } finally { clearTimeout(timer); }
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
// Efí custom_id só aceita [a-zA-Z0-9_-] (sem | nem @): vp-<tier>-<accountId>
const customId = (accountId, tier) => "vp-" + String(tier).replace(/[^a-zA-Z0-9_-]/g, "_") + "-" + String(accountId).replace(/[^a-zA-Z0-9_-]/g, "_");
function parseCustomId(v) {
  const str = String(v || "");
  for (const tier of Object.keys(PLANS)) {
    const prefix = "vp-" + tier + "-";
    if (str.startsWith(prefix) && /^[a-zA-Z0-9_-]+$/.test(str.slice(prefix.length)))
      return { tier, accountId: str.slice(prefix.length) };
  }
  return null;
}
const cardAmount = (plan) => plan.cardAmount != null ? plan.cardAmount : plan.amount;
const cobErr = (status, j, fallback) => (j && (j.error_description || (j.error && j.error.message) || j.message)) || fallback + " (" + status + ")";
// Um plano Efí mensal por tier, criado uma vez e guardado no Firestore.
async function ensurePlan(tier, plan) {
  const saved = await getDoc("efi_plans", String(tier)).catch(() => null);
  if (saved && saved.planId) return saved.planId;
  const name = "VeroPonto " + plan.name + " mensal via Nexo Pay";
  const found = await cob("GET", "/v1/plans?name=" + encodeURIComponent(name) + "&limit=1");
  let planId = found.json && found.json.data && found.json.data[0] && found.json.data[0].plan_id;
  if (!planId) {
    const created = await cob("POST", "/v1/plan", { name, interval: 1 });
    planId = created.json && created.json.data && created.json.data.plan_id;
    if (!planId) throw new Error(cobErr(created.status, created.json, "Efí não criou o plano de assinatura"));
  }
  await setDoc("efi_plans", String(tier), { planId: Number(planId), name });
  return planId;
}
// Assinatura com link de pagamento (só cartão). OBS: o link NÃO aceita trial_days;
// trial só no checkout transparente (payment_token). Primeira cobrança é na confirmação.
async function createCardSubscription({ accountId, email, tier, origin }) {
  const plan = PLANS[String(tier)];
  const planId = await ensurePlan(tier, plan);
  const expire = new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10);
  const { status, json } = await cob("POST", "/v1/plan/" + planId + "/subscription/one-step/link", {
    items: [{ name: "VeroPonto plano " + plan.name + " via Nexo Pay", value: Math.round(cardAmount(plan) * 100), amount: 1 }],
    metadata: { custom_id: customId(accountId, tier), notification_url: origin + "/api/efi-card-webhook" },
    settings: {
      payment_method: "credit_card",
      message: "Pagamento processado via Nexo Pay. Plano " + plan.name + ".",
      expire_at: expire,
      request_delivery_address: false,
    },
  });
  const d = json && json.data;
  if (!d || !d.payment_url) throw new Error(cobErr(status, json, "Efí não retornou o link de pagamento no cartão"));
  await setDoc("efi_card_charges", String(d.subscription_id), {
    accountId, tier: String(tier), email: email || "", status: "PENDING",
    chargeId: d.charge && d.charge.id ? Number(d.charge.id) : 0,
    amountCents: Math.round(cardAmount(plan) * 100), createdAt: Date.now(),
  });
  return { subscription_id: d.subscription_id, payment_url: d.payment_url, amount: cardAmount(plan) };
}
// Ativa/renova a partir de evento confirmado na Efí (nunca só do payload).
// Idempotência por estado, porque os eventos chegam em qualquer ordem e se
// repetem: "subscription active" concede o trial (ou, sem trial, os 30 dias
// da 1ª cobrança); "subscription_charge paid" concede 30 dias por cobrança,
// sem duplicar a 1ª quando ela já foi concedida pelo evento "active".
async function loadRec(subscriptionId, fallbackCustomId) {
  let rec = await getDoc("efi_card_charges", String(subscriptionId)).catch(() => null);
  if (!rec) { const f = parseCustomId(fallbackCustomId); if (f) rec = { ...f, email: "", trialDays: 14 }; }
  if (!rec || !rec.accountId || !PLANS[rec.tier]) return null;
  if (rec.tier === "teste1" && String(rec.email || "").toLowerCase() !== TEST_EMAIL) return null;
  return rec;
}
async function grant(subscriptionId, rec, days, efiStatus, opts) {
  await activatePremium(rec.accountId, PLANS[rec.tier].activatesTier || rec.tier, days,
    { efiSubscriptionId: String(subscriptionId), efiStatus }, rec.tier === "teste1", opts || null);
}
async function activateFromSubscription(subscriptionId, chargeId, fallbackCustomId, isPaidCharge) {
  const rec = await loadRec(subscriptionId, fallbackCustomId);
  if (!rec) return { mapped: false };
  const save = (patch) => setDoc("efi_card_charges", String(subscriptionId), { ...rec, ...patch });
  if (isPaidCharge) {
    const key = chargeId ? String(chargeId) : "";
    if (key && String(rec.lastPaidCharge || "") === key) return { mapped: true, duplicate: true };
    // 1ª cobrança já concedida pelo evento "active" (sem trial): só registra,
    // sem somar outros 30 dias. Cobrança antiga (>20d da criação) é renovação.
    const recentFirst = rec.activeGrant && !rec.paidGrantConsumed &&
      Date.now() - (Number(rec.createdAt) || 0) < 20 * 864e5;
    if (recentFirst) {
      await save({ status: "PAID", lastPaidCharge: key, paidGrantConsumed: true, paidAt: Date.now() });
      return { mapped: true, duplicate: true };
    }
    await grant(subscriptionId, rec, 30, "card_approved",
      rec.tier === "teste1" ? { noStack: true, keepNeverPaid: true } : null);
    await save({ status: "PAID", lastPaidCharge: key, paidGrantConsumed: true, paidAt: Date.now() });
    return { mapped: true };
  }
  // Evento "assinatura ativa" / consulta de status.
  if (Number(rec.trialDays) > 0) {
    if (rec.trialGranted || rec.paidGrantConsumed) return { mapped: true, duplicate: true };
    await grant(subscriptionId, rec, Number(rec.trialDays), "trial",
      rec.tier === "teste1" ? { trial: true, noStack: true, keepNeverPaid: true, keepTrialUnused: true } : { trial: true, noStack: true });
    await save({ status: "TRIAL", trialGranted: true });
    return { mapped: true };
  }
  // Sem trial, "assinatura ativa" NÃO prova pagamento (a cobrança pode estar
  // waiting/unpaid): só a cobrança aprovada/paga concede os 30 dias.
  return { mapped: true, duplicate: true };
}
// Cancelar no trial (nada foi cobrado): acesso bloqueia na hora.
// Cancelar depois de pagar (cartão ou Pix): acesso fica até o fim do
// período já pago. Vale para o botão do app/site e para cancelamento
// feito direto na Efí (webhook).
async function applyCancellation(rec, status) {
  const acc = await getDoc("accounts", rec.accountId).catch(() => null);
  if (!acc || String(acc.efiSubscriptionId || "") !== String(rec.subscriptionId || acc.efiSubscriptionId))
    return { blockedNow: false, accessUntil: 0 };
  const nowMs = Date.now();
  const paidUntil = Math.max(Number(acc.paidUntil) || 0, Number(acc.pixUntil) || 0,
    (rec.paidAt || rec.paidGrantConsumed) ? Number(acc.planUntil) || 0 : 0);
  const inTrial = Number(rec.trialDays) > 0 && !!rec.trialGranted && !rec.paidAt && !rec.paidGrantConsumed;
  if (inTrial && paidUntil <= nowMs) {
    await setDoc("accounts", rec.accountId, { efiStatus: String(status).toLowerCase(),
      plan: "none", planUntil: 0, trialUntil: 0, canceledAt: nowMs, inactiveSince: nowMs });
    return { blockedNow: true, accessUntil: 0 };
  }
  const accessUntil = Math.max(paidUntil, Number(acc.planUntil) || 0);
  await setDoc("accounts", rec.accountId, { efiStatus: String(status).toLowerCase(),
    canceledAt: nowMs, inactiveSince: accessUntil > nowMs ? accessUntil : nowMs });
  return { blockedNow: accessUntil <= nowMs, accessUntil };
}
async function markSubscriptionStatus(subscriptionId, status, fallbackCustomId) {
  const rec = await loadRec(subscriptionId, fallbackCustomId);
  if (!rec) return { mapped: false };
  await setDoc("efi_card_charges", String(subscriptionId), { ...rec, status: String(status).toUpperCase() });
  const r = (status === "canceled" || status === "expired")
    ? await applyCancellation({ ...rec, subscriptionId: String(subscriptionId) }, status)
    : { blockedNow: false, accessUntil: 0 };
  return { mapped: true, ...r };
}
async function handleNotification(token) {
  const { json } = await cob("GET", "/v1/notification/" + encodeURIComponent(token));
  const events = (json && json.data) || [];
  let acted = 0;
  for (const ev of events) {
    const ids = ev.identifiers || {};
    const current = ev.status && ev.status.current;
    if (!ids.subscription_id) continue;
    const custom = ids.custom_id || (ev.metadata && ev.metadata.custom_id) || ev.custom_id;
    if (ev.type === "subscription_charge" && (current === "paid" || current === "approved")) {
      const r = await activateFromSubscription(ids.subscription_id, ids.charge_id, custom, true);
      if (r.mapped && !r.duplicate) acted++;
    } else if (ev.type === "subscription" && current === "active") {
      const r = await activateFromSubscription(ids.subscription_id, null, custom, false);
      if (r.mapped && !r.duplicate) acted++;
    } else if (ev.type === "subscription" && (current === "canceled" || current === "expired")) {
      await markSubscriptionStatus(ids.subscription_id, current, custom);
    } else if (ev.type === "subscription_charge" && (current === "unpaid" || current === "refunded" || current === "canceled")) {
      // Cobrança recusada/estornada não ativa nada; o período já pago segue
      // até o vencimento e a conta pausa sozinha se não houver novo pagamento.
      const rec = await loadRec(ids.subscription_id, custom);
      if (rec) await setDoc("efi_card_charges", String(ids.subscription_id),
        { ...rec, lastChargeStatus: current, lastChargeId: ids.charge_id ? String(ids.charge_id) : "" });
    }
  }
  return acted;
}
async function subscriptionStatus(subscriptionId) {
  const { json } = await cob("GET", "/v1/subscription/" + encodeURIComponent(subscriptionId));
  const d = (json && json.data) || {};
  const custom = d.custom_id || (d.metadata && d.metadata.custom_id);
  if (d.status === "active") {
    // Se o detalhe trouxer as cobranças, uma paga confirma sem depender do webhook.
    const charges = [...(Array.isArray(d.charges) ? d.charges : []),
      ...(Array.isArray(d.history) ? d.history : [])];
    const paid = charges.filter(c => c && (c.status === "paid" || c.status === "approved"));
    if (paid.length) {
      const last = paid[paid.length - 1];
      await activateFromSubscription(subscriptionId, last.charge_id || last.id, custom, true);
    } else {
      await activateFromSubscription(subscriptionId, null, custom, false);
    }
  } else if (d.status === "canceled" || d.status === "expired") {
    await markSubscriptionStatus(subscriptionId, d.status, custom);
  }
  return d.status || "unknown";
}
async function cancelSubscription(accountId, email) {
  const acc = await getDoc("accounts", accountId).catch(() => null);
  if (!acc || String(acc.email || "").toLowerCase() !== String(email || "").toLowerCase())
    throw new Error("conta não encontrada para cancelar");
  const subId = String(acc.efiSubscriptionId || "");
  if (!subId) throw new Error("nenhuma assinatura no cartão ativa nesta conta");
  if (String(acc.efiStatus || "") === "canceled") {
    const rec0 = await getDoc("efi_card_charges", subId).catch(() => null);
    const paidUntil = Math.max(Number(acc.paidUntil) || 0, Number(acc.pixUntil) || 0);
    return { canceled: true, already: true, blockedNow: !(paidUntil > Date.now()) && !((Number(acc.planUntil) || 0) > Date.now() && rec0 && (rec0.paidAt || rec0.paidGrantConsumed)),
      accessUntil: Math.max(paidUntil, (rec0 && (rec0.paidAt || rec0.paidGrantConsumed)) ? Number(acc.planUntil) || 0 : 0) };
  }
  const rec = await getDoc("efi_card_charges", subId).catch(() => null);
  if (rec && String(rec.accountId) !== String(accountId)) throw new Error("assinatura de outra conta");
  const { status, json } = await cob("PUT", "/v1/subscription/" + encodeURIComponent(subId) + "/cancel");
  if (status >= 400) {
    // Se a Efí já considera cancelada/expirada, sincroniza e considera feito.
    const st = await subscriptionStatus(subId).catch(() => "unknown");
    if (st !== "canceled" && st !== "expired")
      throw new Error(cobErr(status, json, "Efí não cancelou a assinatura"));
  }
  const r = await markSubscriptionStatus(subId, "canceled", null);
  return { canceled: true, blockedNow: !!r.blockedNow, accessUntil: r.accessUntil || 0 };
}
async function createTransparentSubscription({accountId,email,tier,origin,payment_token,customer,billing_address}){
 const plan=PLANS[String(tier)];
 const acc=await getDoc("accounts",accountId).catch(()=>null);
 if(!acc||String(acc.email||"").toLowerCase()!==String(email||"").toLowerCase())
   throw new Error("conta não encontrada para assinar");
 // Uma assinatura no cartão por conta: sem isso, trocar de plano criaria uma
 // segunda assinatura cobrando junto com a primeira.
 if(acc.efiSubscriptionId&&String(acc.efiStatus||"")!=="canceled"&&String(acc.efiStatus||"")!=="expired")
   throw new Error("Você já tem uma assinatura no cartão ativa. Cancele a atual em Planos antes de assinar outro plano, ou fale com a gente para trocar.");
 const planId=await ensurePlan(tier,plan);
 // Trial de 14 dias: plano normal só na 1ª vez (quem já pagou/usou assina
 // cobrando na hora). Teste também tem trial no cartão (depois cobra
 // R$3/mês, mínimo da Efí) e não consome o trial real; Pix do teste é R$1 imediato.
 const trialEligible=String(tier)==="teste1"||(!acc.trialUsed&&acc.neverPaid!==false);
 // Pix ativo: cartão só cobra depois do fim do Pix (+14d grátis se elegível).
 // trial_days da Efí é adiado pelo período já pago no Pix — sem cobrança dupla.
 const pixUntil=Number(acc.pixUntil)||(String(acc.efiStatus||"")==="pix_approved"?Number(acc.planUntil)||0:0);
 const pixDays=pixUntil>Date.now()?Math.ceil((pixUntil-Date.now())/864e5):0;
 const trialDays=pixDays+(trialEligible?14:0);
 const cc={customer:{name:String(customer.name).trim(),cpf:String(customer.cpf).replace(/\D/g,''),email:String(customer.email).trim().toLowerCase(),phone_number:String(customer.phone_number).replace(/\D/g,''),birth:customer.birth},billing_address:{...billing_address,number:String((billing_address&&billing_address.number)||"").trim()||"S/N"},payment_token,message:"Pagamento processado via Nexo Pay. Plano "+plan.name+"."};
 if(trialDays)cc.trial_days=trialDays;
 const diag=customerDiag({customer:cc.customer,billing_address:cc.billing_address,accountEmail:email,tier});
 console.log("[efi-card] tentativa",JSON.stringify(diag));
 const {status,json}=await cob("POST","/v1/plan/"+planId+"/subscription/one-step",{items:[{name:"VeroPonto plano "+plan.name+" via Nexo Pay",value:Math.round(cardAmount(plan)*100),amount:1}],metadata:{custom_id:customId(accountId,tier),notification_url:origin+"/api/efi-card-webhook"},payment:{credit_card:cc}});
 const d=json&&json.data; if(!d||!d.subscription_id){const m=cobErr(status,json,"Efí recusou a assinatura no cartão");console.log("[efi-card] recusada",JSON.stringify({...diag,efiStatus:status,efiCode:(json&&(json.code||(json.error&&json.error.code)))||null,samePerson:/mesma pessoa/i.test(m)}));throw new Error(/mesma pessoa/i.test(m)?"A Efí identificou o titular como o recebedor. Confira se nome, CPF, nascimento, e-mail, celular e endereço são todos de quem é o cartão (não da empresa).":m);}
 const charge=d.charge||{};
 await setDoc("efi_card_charges",String(d.subscription_id),{accountId,tier:String(tier),email:email||"",status:"PENDING",trialDays,amountCents:Math.round(cardAmount(plan)*100),createdAt:Date.now(),deferredUntil:pixDays?pixUntil:0,chargeId:charge.id?Number(charge.id):0,lastChargeStatus:charge.status||""});
 await setDoc("accounts",accountId,{efiSubscriptionId:String(d.subscription_id),efiStatus:"card_pending"});
 // Ativa na hora quando a Efí confirma, sem depender só do webhook:
 // trial concede os 14 dias; sem trial, só concede com a cobrança paga.
 let activated=false;
 const chargeOk=charge.status==="paid"||charge.status==="approved";
 if(d.status==="active"&&(trialDays>0||chargeOk)){
   const r=await activateFromSubscription(d.subscription_id,chargeOk?charge.id:null,null,chargeOk);
   activated=!!(r&&r.mapped);
 }
 return {subscription_id:d.subscription_id,status:d.status||"unknown",charge_status:charge.status||"",activated,trial_days:trialDays,deferred_until:pixDays?pixUntil:0,first_charge_after:trialDays?Date.now()+trialDays*864e5:Date.now(),amount:cardAmount(plan)};
}
module.exports = { cob, cardAmount, createCardSubscription, createTransparentSubscription, cancelSubscription, applyCancellation, handleNotification, subscriptionStatus, customerDiag };
