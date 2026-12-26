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
  const r = await fetch(COB_BASE + path, {
    method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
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
    items: [{ name: "VeroPonto plano " + plan.name + " via Nexo Pay", value: Math.round(plan.amount * 100), amount: 1 }],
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
    amountCents: Math.round(plan.amount * 100), createdAt: Date.now(),
  });
  return { subscription_id: d.subscription_id, payment_url: d.payment_url, amount: plan.amount };
}
// Ativa/renova a partir de evento confirmado na Efí (nunca só do payload).
async function activateFromSubscription(subscriptionId, chargeId, fallbackCustomId) {
  let rec = await getDoc("efi_card_charges", String(subscriptionId)).catch(() => null);
  if (!rec) { const f = parseCustomId(fallbackCustomId); if (f) rec = { ...f, email: "" }; }
  if (!rec || !rec.accountId || !PLANS[rec.tier]) return { mapped: false };
  if (rec.tier === "teste1" && String(rec.email || "").toLowerCase() !== TEST_EMAIL) return { mapped: false };
  const key = chargeId ? String(chargeId) : "sub" + subscriptionId;
  if (String(rec.lastPaidCharge || "") === key) return { mapped: true, duplicate: true };
  await activatePremium(rec.accountId, PLANS[rec.tier].activatesTier || rec.tier, (rec.trialDays&&!chargeId)?rec.trialDays:30,
    { efiSubscriptionId: String(subscriptionId), efiStatus: "card_approved" }, rec.tier === "teste1");
  await setDoc("efi_card_charges", String(subscriptionId), { ...rec, status: "PAID", lastPaidCharge: key, paidAt: Date.now() });
  return { mapped: true };
}
async function handleNotification(token) {
  const { json } = await cob("GET", "/v1/notification/" + encodeURIComponent(token));
  const events = (json && json.data) || [];
  let acted = 0;
  for (const ev of events) {
    const ids = ev.identifiers || {};
    const current = ev.status && ev.status.current;
    if (!ids.subscription_id) continue;
    if ((ev.type === "subscription" && current === "active") ||
        (ev.type === "subscription_charge" && current === "paid")) {
      const r = await activateFromSubscription(ids.subscription_id, ids.charge_id, ids.custom_id || (ev.metadata && ev.metadata.custom_id) || ev.custom_id);
      if (r.mapped && !r.duplicate) acted++;
    }
  }
  return acted;
}
async function subscriptionStatus(subscriptionId) {
  const { json } = await cob("GET", "/v1/subscription/" + encodeURIComponent(subscriptionId));
  const d = (json && json.data) || {};
  if (d.status === "active") await activateFromSubscription(subscriptionId, null, d.metadata && d.metadata.custom_id);
  return d.status || "unknown";
}
async function createTransparentSubscription({accountId,email,tier,origin,payment_token,customer,billing_address}){
 const plan=PLANS[String(tier)]; const planId=await ensurePlan(tier,plan);
 const trialDays=String(tier)==="teste1"?0:14;
 const cc={customer:{name:String(customer.name).trim(),cpf:String(customer.cpf).replace(/\D/g,''),email:String(customer.email).trim().toLowerCase(),phone_number:String(customer.phone_number).replace(/\D/g,''),birth:customer.birth},billing_address:{...billing_address,number:String((billing_address&&billing_address.number)||"").trim()||"S/N"},payment_token,message:"Pagamento processado via Nexo Pay. Plano "+plan.name+"."};
 if(trialDays)cc.trial_days=trialDays;
 const diag=customerDiag({customer:cc.customer,billing_address:cc.billing_address,accountEmail:email,tier});
 console.log("[efi-card] tentativa",JSON.stringify(diag));
 const {status,json}=await cob("POST","/v1/plan/"+planId+"/subscription/one-step",{items:[{name:"VeroPonto plano "+plan.name+" via Nexo Pay",value:Math.round(plan.amount*100),amount:1}],metadata:{custom_id:customId(accountId,tier),notification_url:origin+"/api/efi-card-webhook"},payment:{credit_card:cc}});
 const d=json&&json.data; if(!d||!d.subscription_id){const m=cobErr(status,json,"Efí recusou a assinatura no cartão");console.log("[efi-card] recusada",JSON.stringify({...diag,efiStatus:status,efiCode:(json&&(json.code||(json.error&&json.error.code)))||null,samePerson:/mesma pessoa/i.test(m)}));throw new Error(/mesma pessoa/i.test(m)?"A Efí identificou o titular como o recebedor. Confira se nome, CPF, nascimento, e-mail, celular e endereço são todos de quem é o cartão (não da empresa).":m);}
 await setDoc("efi_card_charges",String(d.subscription_id),{accountId,tier:String(tier),email:email||"",status:"PENDING",trialDays,amountCents:Math.round(plan.amount*100),createdAt:Date.now()});
 return {subscription_id:d.subscription_id,status:d.status||"active",trial_days:trialDays,amount:plan.amount};
}
module.exports = { cob, createCardSubscription, createTransparentSubscription, handleNotification, subscriptionStatus, customerDiag };
