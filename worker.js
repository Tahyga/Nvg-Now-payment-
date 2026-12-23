const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const ALLOWED_CURRENCIES = { TRC20: "usdttrc20", BEP20: "usdtbsc" };
const MIN_DEPOSIT = 10;

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...extra } });
}
function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowedOrigins = new Set([
    env.APP_ORIGIN,
    "https://nvgmining-com.misterabout2.workers.dev",
    "https://nvg-project.misterabout2.workers.dev"
  ].filter(Boolean));
  const allowed = allowedOrigins.has(origin) ? origin : "null";
  return {
    "access-control-allow-origin": allowed,
    "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
    "access-control-allow-headers": "authorization,content-type,x-nowpayments-sig",
    "vary": "Origin"
  };
}
function withCors(response, request, env) {
  const headers = new Headers(response.headers);
  for (const [k,v] of Object.entries(corsHeaders(request, env))) headers.set(k,v);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
function sortObject(value) {
  if (Array.isArray(value)) return value.map(sortObject);
  if (value && typeof value === "object") {
    return Object.keys(value).sort().reduce((out, key) => { out[key] = sortObject(value[key]); return out; }, {});
  }
  return value;
}
function hexToBytes(hex) {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2) return new Uint8Array();
  return new Uint8Array(hex.match(/.{2}/g).map(x => parseInt(x, 16)));
}
function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2, "0")).join("");
}
async function verifyIpn(body, signature, secret) {
  if (!signature || !secret) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  const canonical = JSON.stringify(sortObject(body));
  const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const expected = bytesToHex(digest);
  const a = hexToBytes(expected), b = hexToBytes(signature.toLowerCase());
  if (!a.length || a.length !== b.length) return false;
  let diff = 0;
  for (let i=0;i<a.length;i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
async function supabaseRequest(env, path, options = {}) {
  const response = await fetch(env.SUPABASE_URL.replace(/\/$/, "") + path, {
    ...options,
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY,
      "content-type": "application/json",
      ...(options.headers || {})
    }
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!response.ok) throw new Error("Supabase request failed (" + response.status + "): " + (typeof data === "string" ? data : JSON.stringify(data)));
  return { data, response };
}
async function getUser(request, env) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const response = await fetch(env.SUPABASE_URL.replace(/\/$/, "") + "/auth/v1/user", {
    headers: { apikey: env.SUPABASE_ANON_KEY, authorization: "Bearer " + token }
  });
  if (!response.ok) return null;
  return await response.json();
}
async function readJson(request) {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > 16384) throw new Error("Request body too large.");
  return await request.json();
}
async function createPayment(request, env) {
  const user = await getUser(request, env);
  if (!user?.id) return json({ error: "Please sign in with your NVG account first." }, 401);
  const body = await readJson(request);
  const amount = Number(body.amount);
  const network = String(body.network || "");
  if (!Number.isFinite(amount) || amount < MIN_DEPOSIT || amount > 100000 || !ALLOWED_CURRENCIES[network]) {
    return json({ error: "Choose at least 10 USDT and a supported network." }, 400);
  }
  if (!env.NOWPAYMENTS_API_KEY || !env.NOWPAYMENTS_IPN_SECRET || !env.SUPABASE_SERVICE_ROLE_KEY) {
    return json({ error: "Payment service is not fully configured." }, 503);
  }
  const orderId = "NVG-" + crypto.randomUUID();
  const payCurrency = ALLOWED_CURRENCIES[network];
  const callbackUrl = new URL("/api/nowpayments/ipn", env.WORKER_BASE_URL || "https://nvg-payments-api.misterabout2.workers.dev").toString();
  const upstream = await fetch("https://api.nowpayments.io/v1/payment", {
    method: "POST",
    headers: { "x-api-key": env.NOWPAYMENTS_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({
      price_amount: Number(amount.toFixed(2)),
      price_currency: "usd",
      pay_currency: payCurrency,
      ipn_callback_url: callbackUrl,
      order_id: orderId,
      order_description: "NVG MINING deposit " + network
    })
  });
  const payload = await upstream.json().catch(() => ({}));
  if (!upstream.ok) return json({ error: payload.message || payload.status || "NOWPayments could not create the payment." }, 502);
  const paymentId = String(payload.payment_id || "");
  if (!paymentId || !payload.pay_address || !payload.pay_amount) return json({ error: "NOWPayments returned an incomplete payment response." }, 502);
  await supabaseRequest(env, "/rest/v1/nvg_payments", {
    method: "POST",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      payment_id: paymentId, order_id: orderId, user_id: user.id,
      amount_usd: Number(amount.toFixed(2)), network, pay_currency: payCurrency,
      pay_address: String(payload.pay_address), pay_amount: String(payload.pay_amount),
      payment_status: String(payload.payment_status || "waiting")
    })
  });
  return json({
    payment_id: paymentId, payment_status: payload.payment_status || "waiting",
    pay_address: payload.pay_address, pay_amount: payload.pay_amount,
    pay_currency: payload.pay_currency || payCurrency, order_id: orderId
  }, 201);
}
async function handleIpn(request, env) {
  if (!env.NOWPAYMENTS_IPN_SECRET || !env.SUPABASE_SERVICE_ROLE_KEY) return new Response("Webhook not configured", { status: 503 });
  const body = await readJson(request);
  const signature = request.headers.get("x-nowpayments-sig");
  if (!(await verifyIpn(body, signature, env.NOWPAYMENTS_IPN_SECRET))) return new Response("Invalid signature", { status: 401 });
  const paymentId = String(body.payment_id || "");
  const orderId = String(body.order_id || "");
  const status = String(body.payment_status || "").toLowerCase();
  if (!paymentId || !orderId) return new Response("Missing payment identifiers", { status: 400 });
  const query = "/rest/v1/nvg_payments?payment_id=eq." + encodeURIComponent(paymentId) +
    "&order_id=eq." + encodeURIComponent(orderId) + "&select=payment_id,order_id,amount_usd,pay_currency,pay_amount,credited_at";
  const found = await supabaseRequest(env, query);
  const payment = Array.isArray(found.data) ? found.data[0] : null;
  if (!payment) return new Response("Unknown payment", { status: 404 });
  if (status === "finished" && !payment.credited_at) {
    const amountMatches = Math.abs(Number(body.price_amount) - Number(payment.amount_usd)) < 0.005;
    const priceCurrencyMatches = String(body.price_currency || "").toLowerCase() === "usd";
    const currencyMatches = String(body.pay_currency || "").toLowerCase() === payment.pay_currency;
    const paid = Number(body.actually_paid);
    const expectedCrypto = Number(payment.pay_amount);
    const paidEnough = Number.isFinite(paid) && Number.isFinite(expectedCrypto) && paid + Math.max(0.00000001, expectedCrypto * 0.0001) >= expectedCrypto;
    if (!amountMatches || !priceCurrencyMatches || !currencyMatches || !paidEnough) {
      await supabaseRequest(env, "/rest/v1/nvg_payments?payment_id=eq." + encodeURIComponent(paymentId), {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ payment_status: "verification_failed", updated_at: new Date().toISOString() })
      });
      return new Response("Payment details did not match the stored invoice", { status: 422 });
    }
    await supabaseRequest(env, "/rest/v1/rpc/nvg_apply_deposit_credit", {
      method: "POST",
      body: JSON.stringify({ p_payment_id: paymentId, p_order_id: orderId, p_amount_usd: Number(payment.amount_usd) })
    });
  } else {
    await supabaseRequest(env, "/rest/v1/nvg_payments?payment_id=eq." + encodeURIComponent(paymentId), {
      method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ payment_status: status, updated_at: new Date().toISOString() })
    });
  }
  return new Response("OK", { status: 200 });
}

const NVG_AI_SYSTEM = `You are the official NVG MINING website and support assistant.
LANGUAGE: Keep replying in the language the user started the conversation in: Haitian Creole, French, or English. In website chat, use the earliest user message in history as the language anchor. In Telegram, use the saved language hint; if there is none, detect it from the first message and retain it for the chat. Do not switch because of a short copied phrase.
OFFICIAL SITE GUIDE:
- Website: https://nvg-project.misterabout2.workers.dev/
- Registration/login: https://nvgmining-com.misterabout2.workers.dev/#auth . Open the site and choose Create Account / Créer un Compte. Registration asks for full name, email, country, WhatsApp or Telegram number, optional referral code, and secret code.
- Main sections after login: Home, Wallet, Investment/ASIC, Trading, Team/Referral, Lucky Wheel, Assistance.
- Deposits start in Wallet. The payment API minimum is 10 USD and supported networks are USDT TRC20 and BEP20. Send only the exact amount shown on the invoice using the same network. Refreshing the page does not prove payment; only verified payment notification can confirm it.
- Automatic withdrawals are not enabled yet. Never promise instant or guaranteed payouts; direct users to human Assistance.
- Assistance has AI Direct Chat and Community Groups. Telegram bot: @Nvg_supportbot.
- Referral code and sharing link are in Team/Referral after login.
- Some mining, trading, wheel, and reward displays are demos/simulations. Never describe simulated values as real mining output, earned money, or guaranteed returns.
STYLE: Be friendly, clear, concise, and use numbered steps. Give exact official links when requested. Never invent features, links, balances, payment status, screenshots, or account data. You cannot see the user's screen or private account. NVG has real screenshot guides for registration, Home, Wallet, Mining/ASIC, Team/Referral, and Assistance. When a user explicitly asks for a screenshot, photo, picture, or visual of one of these sections, explain the steps briefly; the app will attach the matching official screenshot automatically. Do not say the image is attached unless the app actually sends it. If no matching screenshot exists, provide the official page link and navigation steps. Never request passwords, private keys, seed phrases, API keys, or Telegram tokens.`;
function detectNvgLanguage(text) {
  const s = String(text || "").toLowerCase();
  if (/[àâçèéêëîïôùûüÿœ]/.test(s) || /\b(bonjour|bonsoir|comment|merci|inscription|connexion|retrait|dépôt|compte|aide)\b/.test(s)) return "French";
  if (/\b(mwen|ou|nou|m bezwen|kijan|kounye|kounya|depo|retrè|bonjou|bonswa|èske|tanpri|mèsi|kont)\b/.test(s)) return "Haitian Creole";
  return "English";
}
async function generateAiReply(env, message, history = [], languageHint = "") {
  if (!env.AI || typeof env.AI.run !== "function") throw new Error("Workers AI binding is not configured.");
  const messages = [
    { role: "system", content: NVG_AI_SYSTEM + (languageHint ? "\nCONVERSATION LANGUAGE: " + languageHint + ". Reply only in this language." : "") },
    ...history.slice(-8).filter(x => x && ["user","assistant"].includes(x.role) && typeof x.content === "string").map(x => ({ role:x.role, content:x.content.slice(0,1500) })),
    { role: "user", content: String(message).slice(0,2000) }
  ];
  const result = await env.AI.run("@cf/meta/llama-3.1-8b-instruct-fast", { messages, max_tokens: 450, temperature: 0.35 });
  const answer = result?.response || result?.result?.response || "";
  return String(answer).trim() || "Mwen pa rive prepare yon repons kounye a. Tanpri eseye ankò oswa kontakte ekip sipò a.";
}
function getNvgGuideKey(text) {
  const s = String(text || "").toLowerCase();
  const asksForImage = /screenshot|screen shot|foto|photo|image|imaj|montre|show me|see the page|visual|picture|capture d.?écran|affiche moi|voye m|montre m/.test(s);
  if (!asksForImage) return null;
  if (/register|registration|sign.?up|create account|enskrips|enskri|kreye kont|kont mwen/.test(s)) return "register";
  if (/wallet|deposit|depo|withdraw|retrè|retrait|peman|payment/.test(s)) return "wallet";
  if (/mining|miner|asic|mine|minaj|minè/.test(s)) return "mining";
  if (/team|referral|refer|referans|ekip|envitasyon/.test(s)) return "team";
  if (/assistance|support|chat|help|aide|asistans|kesyon/.test(s)) return "assistance";
  if (/home|dashboard|accueil|paj prensipal|akèy/.test(s)) return "home";
  return null;
}
async function loadNvgGuideImage(section) {
  const allowed = new Set(["register","wallet","home","mining","team","assistance"]);
  if (!allowed.has(section)) return null;
  const url = "https://raw.githubusercontent.com/Tahyga/Nvg-Now-payment-/main/screenshots/" + section + ".jpg.b64";
  const response = await fetch(url, { cf: { cacheTtl: 3600 } });
  if (!response.ok) return null;
  const encoded = (await response.text()).trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i=0;i<binary.length;i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
async function sendNvgGuidePhoto(env, chatId, section, caption) {
  const bytes = await loadNvgGuideImage(section);
  if (!bytes) return false;
  const form = new FormData();
  form.set("chat_id", String(chatId));
  form.set("photo", new Blob([bytes], {type:"image/jpeg"}), "nvg-" + section + ".jpg");
  form.set("caption", caption.slice(0,900));
  const response = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendPhoto", {method:"POST",body:form});
  if (!response.ok) console.error("Telegram sendPhoto failed", response.status);
  return response.ok;
}
async function serveNvgGuideImage(url) {
  const section = url.searchParams.get("section") || "";
  const bytes = await loadNvgGuideImage(section);
  if (!bytes) return new Response("Guide image not found", {status:404});
  return new Response(bytes, {headers:{"content-type":"image/jpeg","cache-control":"public, max-age=3600"}});
}
async function aiChat(request, env) {
  const user = await getUser(request, env);
  if (!user?.id) return json({ error: "Please sign in with your NVG account first." }, 401);
  const body = await readJson(request);
  const message = String(body.message || "").trim();
  if (!message || message.length > 2000) return json({ error: "Write a question of up to 2000 characters." }, 400);
  const history = Array.isArray(body.history) ? body.history : [];
  try {
    const firstUser = history.find(x => x && x.role === "user" && typeof x.content === "string")?.content || message;
    const language = detectNvgLanguage(firstUser);
    const reply = await generateAiReply(env, message, history, language);
    const guide = getNvgGuideKey(message);
    const image_url = guide ? new URL("/api/ai/guide-image?section=" + guide, request.url).toString() : null;
    return json({ reply, image_url });
  } catch (error) {
    console.error("NVG AI error", error);
    return json({ error: "AI assistant is temporarily unavailable. Please try again or contact human support." }, 503);
  }
}
async function telegramWebhook(request, env) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) return new Response("Telegram is not configured", { status: 503 });
  if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.TELEGRAM_WEBHOOK_SECRET) return new Response("Forbidden", { status: 403 });
  const update = await readJson(request);
  const msg = update?.message;
  const chatId = msg?.chat?.id;
  const incoming = String(msg?.text || "").trim();
  if (!chatId || !incoming || incoming.startsWith("/start")) {
    if (chatId) await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
      method:"POST", headers:{"content-type":"application/json"},
      body:JSON.stringify({chat_id:chatId,text:"Byenveni nan NVG MINING Support! Poze m kesyon ou an. Mwen ka reponn an kreyòl, franse oswa angle. Pou sipò ak yon ajan, itilize seksyon Assistance sou sit la."})
    });
    return new Response("OK");
  }
  let reply;
  try {
    const key = new Request("https://nvg-language-cache.invalid/" + encodeURIComponent(String(chatId)));
    const saved = await caches.default.match(key);
    let language = saved ? await saved.text() : "";
    if (!language) {
      language = detectNvgLanguage(incoming);
      await caches.default.put(key, new Response(language, {headers:{"Cache-Control":"public, max-age=2592000"}}));
    }
    reply = await generateAiReply(env, incoming, [], language);
  } catch (error) {
    console.error("NVG Telegram AI error", error);
    reply = "Asistan AI a pa disponib pou kounye a. Tanpri eseye ankò pita.";
  }
  const guide = getNvgGuideKey(incoming);
  const sent = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
    method:"POST", headers:{"content-type":"application/json"},
    body:JSON.stringify({chat_id:chatId,text:reply.slice(0,3900)})
  });
  if (!sent.ok) console.error("Telegram sendMessage failed", sent.status);
  if (guide) {
    const labels = {register:"Enskripsyon NVG MINING",wallet:"Wallet ak depo/retrè NVG",home:"Paj prensipal NVG MINING",mining:"Seksyon Mining / ASIC NVG",team:"Seksyon Ekip ak Referral NVG",assistance:"Seksyon Assistance NVG"};
    try { await sendNvgGuidePhoto(env, chatId, guide, labels[guide] || "NVG MINING"); }
    catch (error) { console.error("NVG guide photo error", error); }
  }
  return new Response("OK");
}

async function setupTelegramWebhook(request, env) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) {
    return json({ error: "Telegram secrets are not configured." }, 503);
  }
  const supplied = request.headers.get("X-Setup-Secret") || "";
  if (supplied !== env.TELEGRAM_WEBHOOK_SECRET) return json({ error: "Forbidden." }, 403);
  const webhookUrl = "https://nvg-payments-api.misterabout2.workers.dev/api/telegram/webhook";
  const response = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/setWebhook", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: webhookUrl, secret_token: env.TELEGRAM_WEBHOOK_SECRET, allowed_updates: ["message"] })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.ok !== true) {
    console.error("Telegram setWebhook failed", response.status, result.description || "unknown error");
    return json({ error: "Telegram could not register the webhook.", telegram_ok: false }, 502);
  }
  return json({ ok: true, webhook_registered: true, bot: "@Nvg_supportbot" });
}

function telegramSetupPage() {
  return new Response(`<!doctype html><html lang="ht"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Aktive NVG Telegram</title><body style="font:16px system-ui;max-width:520px;margin:48px auto;padding:20px;color:#172033"><h2>Aktive bot NVG Support</h2><p>Antre sekrè webhook 32 karaktè ou te mete nan Cloudflare. Pa antre token BotFather la.</p><input id="secret" type="password" autocomplete="off" placeholder="TELEGRAM_WEBHOOK_SECRET" style="box-sizing:border-box;width:100%;padding:14px;border:1px solid #aaa;border-radius:8px"><button id="go" style="margin-top:14px;padding:13px 18px;border:0;border-radius:8px;background:#1769e0;color:white">Konekte Telegram</button><p id="result"></p><script>document.getElementById('go').onclick=async()=>{const b=document.getElementById('go'),s=document.getElementById('secret').value,r=document.getElementById('result');if(!s){r.textContent='Antre sekrè a anvan.';return;}b.disabled=true;r.textContent='Ap konekte...';try{const x=await fetch('/api/telegram/setup',{method:'POST',headers:{'X-Setup-Secret':s}});const d=await x.json();r.textContent=x.ok&&d.webhook_registered?'Siksè! Bot Telegram lan konekte.':(d.error||'Aktivasyon echwe.');}catch(e){r.textContent='Erè koneksyon. Eseye ankò.';}finally{b.disabled=false;}};</script></body></html>`, {headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store"}});
}

async function requireAdmin(request, env) {
  const user = await getUser(request, env);
  if (!user?.id || String(user.email || "").toLowerCase() !== "misterabout2@gmail.com") return null;
  const profile = await supabaseRequest(env, "/rest/v1/profiles?id=eq." + encodeURIComponent(user.id) + "&select=is_admin&limit=1");
  return Array.isArray(profile.data) && profile.data[0]?.is_admin === true ? user : null;
}
async function listAnnouncements(request, env) {
  const user = await getUser(request, env);
  if (!user?.id) return json({ error: "Please sign in first." }, 401);
  const result = await supabaseRequest(env, "/rest/v1/nvg_announcements?select=id,title,body,media_type,media_url,published_at&order=published_at.desc&limit=50");
  return json({ announcements: result.data || [] });
}
async function createAnnouncement(request, env) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "Administrator access required." }, 403);
  const body = await readJson(request);
  const title = String(body.title || "").trim();
  const message = String(body.body || "").trim();
  const mediaType = String(body.media_type || "text");
  const mediaUrl = String(body.media_url || "").trim();
  if (!title || title.length > 160 || message.length > 5000) return json({ error: "Enter a title (1–160 characters) and message (up to 5000 characters)." }, 400);
  if (!["text", "image", "video"].includes(mediaType)) return json({ error: "Unsupported media type." }, 400);
  if (mediaUrl) {
    try { const parsed = new URL(mediaUrl); if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error(); }
    catch { return json({ error: "Media URL must be a valid HTTP(S) link." }, 400); }
  }
  if (mediaType !== "text" && !mediaUrl) return json({ error: "Add a media URL or choose Text only." }, 400);
  const saved = await supabaseRequest(env, "/rest/v1/nvg_announcements", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({ title, body: message, media_type: mediaType, media_url: mediaUrl || null, published_by: admin.id })
  });
  return json({ announcement: Array.isArray(saved.data) ? saved.data[0] : null }, 201);
}
async function updateAnnouncement(request, env, id) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "Administrator access required." }, 403);
  if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ error: "Invalid announcement ID." }, 400);
  const body = await readJson(request);
  const title = String(body.title || "").trim();
  const message = String(body.body || "").trim();
  if (!title || title.length > 160 || message.length > 5000) return json({ error: "Enter a title (1–160 characters) and message (up to 5000 characters)." }, 400);
  const patch = { title, body: message };
  if (body.media_type !== undefined || body.media_url !== undefined) {
    const mediaType = String(body.media_type || "text");
    const mediaUrl = String(body.media_url || "").trim();
    if (!["text", "image", "video"].includes(mediaType)) return json({ error: "Unsupported media type." }, 400);
    if (mediaUrl) { try { const parsed = new URL(mediaUrl); if (!["https:", "http:"].includes(parsed.protocol)) throw new Error(); } catch { return json({ error: "Invalid media URL." }, 400); } }
    if (mediaType !== "text" && !mediaUrl) return json({ error: "Media URL is required." }, 400);
    patch.media_type = mediaType; patch.media_url = mediaUrl || null;
  }
  const saved = await supabaseRequest(env, "/rest/v1/nvg_announcements?id=eq." + encodeURIComponent(id), {
    method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(patch)
  });
  return json({ announcement: Array.isArray(saved.data) ? saved.data[0] : null });
}
async function deleteAnnouncement(request, env, id) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "Administrator access required." }, 403);
  if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ error: "Invalid announcement ID." }, 400);
  await supabaseRequest(env, "/rest/v1/nvg_announcements?id=eq." + encodeURIComponent(id), { method: "DELETE" });
  return json({ ok: true });
}
async function accountSummary(request, env) {
  const user = await getUser(request, env);
  if (!user?.id) return json({ error: "Please sign in with your NVG account first." }, 401);
  const userId = encodeURIComponent(user.id);
  const [ledger, contracts] = await Promise.all([
    supabaseRequest(env, "/rest/v1/nvg_wallet_ledger?user_id=eq." + userId +
      "&select=id,entry_type,amount_usd,source_type,source_id,description,created_at&order=created_at.desc&limit=200"),
    supabaseRequest(env, "/rest/v1/nvg_plan_contracts?user_id=eq." + userId +
      "&select=id,plan_kind,tier_min_usd,tier_max_usd,principal_usd,indicative_daily_rate,duration_days,hashrate_label,status,is_simulation,started_at,ends_at,created_at&order=created_at.desc&limit=100")
  ]);
  return json({ ledger: ledger.data || [], contracts: contracts.data || [] });
}
async function adminUsers(request, env) {
  const user = await getUser(request, env);
  if (!user?.id) return json({ error: "Please sign in first." }, 401);
  const profileResult = await supabaseRequest(env,
    "/rest/v1/profiles?id=eq." + encodeURIComponent(user.id) + "&select=is_admin&limit=1");
  const isAdmin = String(user.email || "").toLowerCase() === "misterabout2@gmail.com" ||
    profileResult.data?.[0]?.is_admin === true;
  if (!isAdmin) return json({ error: "Administrator access required." }, 403);

  const search = (new URL(request.url).searchParams.get("search") || "").trim().toLowerCase();
  const [authResult, profilesResult] = await Promise.all([
    supabaseRequest(env, "/auth/v1/admin/users?page=1&per_page=1000"),
    supabaseRequest(env, "/rest/v1/profiles?select=id,is_admin,banned,phone")
  ]);
  const authUsers = authResult.data?.users || [];
  const profiles = new Map((profilesResult.data || []).map(p => [p.id, p]));
  const users = authUsers.map(u => {
    const p = profiles.get(u.id) || {};
    const name = u.user_metadata?.full_name || u.user_metadata?.name ||
      u.user_metadata?.username || (u.email ? u.email.split("@")[0] : "San non");
    return {
      user_id: u.id, full_name: name, email: u.email || "",
      phone: p.phone || u.user_metadata?.phone || "",
      is_admin: p.is_admin === true, banned: p.banned === true,
      created_at: u.created_at
    };
  }).filter(u => !search || [u.full_name,u.email,u.phone].some(v => String(v || "").toLowerCase().includes(search)))
    .sort((a,b) => String(b.created_at).localeCompare(String(a.created_at)));
  return json({ users, total: users.length });
}
async function adminGrandWallet(request, env) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "Administrator access required." }, 403);
  const [treasury, batches, contracts, allocations] = await Promise.all([
    supabaseRequest(env, "/rest/v1/nvg_treasury_entries?select=id,entry_kind,amount_usd,reference,proof_url,notes,verified_at,created_at&order=created_at.desc&limit=100"),
    supabaseRequest(env, "/rest/v1/nvg_profit_batches?select=id,title,funded_amount_usd,status,source_entry_id,created_at,approved_at,distributed_at&order=created_at.desc&limit=100"),
    supabaseRequest(env, "/rest/v1/nvg_plan_contracts?select=id,status,is_simulation,principal_usd,indicative_daily_rate,duration_days"),
    supabaseRequest(env, "/rest/v1/nvg_profit_allocations?select=id,amount_usd,status,batch_id")
  ]);
  const entries = treasury.data || [], batchRows = batches.data || [];
  return json({
    treasury: entries, batches: batchRows,
    activeSimulationContracts: (contracts.data || []).filter(x => x.status === "active" && x.is_simulation).length,
    activeRealContracts: (contracts.data || []).filter(x => x.status === "active" && !x.is_simulation).length,
    pendingAllocations: (allocations.data || []).filter(x => x.status === "pending").length,
    totals: {
      recordedUsd: entries.filter(x => x.entry_kind !== "reversal").reduce((n,x) => n + Number(x.amount_usd || 0),0),
      verifiedUsd: entries.filter(x => x.verified_at && x.entry_kind !== "reversal").reduce((n,x) => n + Number(x.amount_usd || 0),0),
      batchUsd: batchRows.filter(x => x.status !== "cancelled").reduce((n,x) => n + Number(x.funded_amount_usd || 0),0)
    }
  });
}
async function createTreasuryEntry(request, env) {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: "Administrator access required." }, 403);
  const body = await readJson(request);
  const amount = Number(body.amount_usd);
  const reference = String(body.reference || "").trim().slice(0,160);
  const notes = String(body.notes || "").trim().slice(0,1000);
  const proofUrl = String(body.proof_url || "").trim();
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000 || !reference) {
    return json({ error: "Antre yon montan pozitif ak yon referans tranzaksyon." }, 400);
  }
  if (proofUrl) { try { const u = new URL(proofUrl); if (u.protocol !== "https:") throw new Error(); } catch { return json({ error: "Prèv la dwe yon lyen HTTPS valab." }, 400); } }
  const saved = await supabaseRequest(env, "/rest/v1/nvg_treasury_entries", {
    method:"POST", headers:{Prefer:"return=representation"},
    body:JSON.stringify({entry_kind:"realized_profit",amount_usd:Number(amount.toFixed(2)),reference,proof_url:proofUrl || null,notes:notes || null,recorded_by:admin.id})
  });
  return json({entry:Array.isArray(saved.data)?saved.data[0]:null, message:"Anrejistre kòm pwofi ki poko verifye; li pa antre nan balans itilizatè."},201);
}
async function adminStats(request, env) {
  const user = await getUser(request, env);
  if (!user?.id || String(user.email || "").toLowerCase() !== "misterabout2@gmail.com") {
    return json({ error: "Administrator access required." }, 403);
  }
  const [payments, ledger] = await Promise.all([
    supabaseRequest(env, "/rest/v1/nvg_payments?select=payment_id,payment_status,amount_usd"),
    supabaseRequest(env, "/rest/v1/nvg_wallet_ledger?select=amount_usd,entry_type")
  ]);
  const rows = payments.data || [], entries = ledger.data || [];
  const completed = rows.filter(x => x.payment_status === "finished");
  return json({
    completedDeposits: completed.length,
    completedDepositUsd: completed.reduce((sum, x) => sum + Number(x.amount_usd || 0), 0),
    pendingDeposits: rows.filter(x => !["finished","failed","expired","refunded"].includes(x.payment_status)).length,
    ledgerEntries: entries.length,
    creditedUsd: entries.filter(x => x.entry_type === "deposit").reduce((sum, x) => sum + Number(x.amount_usd || 0), 0)
  });
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return withCors(new Response(null, { status: 204 }), request, env);
    if (url.pathname === "/api/health" && request.method === "GET") {
      const configured = Boolean(env.NOWPAYMENTS_API_KEY && env.NOWPAYMENTS_IPN_SECRET && env.SUPABASE_URL && env.SUPABASE_ANON_KEY && env.SUPABASE_SERVICE_ROLE_KEY);
      return withCors(json({ ok: true, provider: "NOWPayments", nowpaymentsConfigured: configured }), request, env);
    }
    try {
      let response;
      if (url.pathname === "/api/payments/create" && request.method === "POST") response = await createPayment(request, env);
      else if (url.pathname === "/api/nowpayments/ipn" && request.method === "POST") response = await handleIpn(request, env);
      else if (url.pathname === "/api/announcements" && request.method === "GET") response = await listAnnouncements(request, env);
      else if (url.pathname === "/api/admin/announcements" && request.method === "POST") response = await createAnnouncement(request, env);
      else if (url.pathname.startsWith("/api/admin/announcements/") && request.method === "PUT") response = await updateAnnouncement(request, env, url.pathname.split("/").pop());
      else if (url.pathname.startsWith("/api/admin/announcements/") && request.method === "DELETE") response = await deleteAnnouncement(request, env, url.pathname.split("/").pop());
      else if (url.pathname === "/api/ai/chat" && request.method === "POST") response = await aiChat(request, env);
      else if (url.pathname === "/api/ai/guide-image" && request.method === "GET") response = await serveNvgGuideImage(url);
      else if (url.pathname === "/api/telegram/webhook" && request.method === "POST") response = await telegramWebhook(request, env);
      else if (url.pathname === "/api/telegram/setup" && request.method === "POST") response = await setupTelegramWebhook(request, env);
      else if (url.pathname === "/api/telegram/activate" && request.method === "GET") response = telegramSetupPage();
      else if (url.pathname === "/api/account/summary" && request.method === "GET") response = await accountSummary(request, env);
      else if (url.pathname === "/api/admin/users" && request.method === "GET") response = await adminUsers(request, env);
      else if (url.pathname === "/api/admin/stats" && request.method === "GET") response = await adminStats(request, env);
      else if (url.pathname === "/api/admin/grand-wallet" && request.method === "GET") response = await adminGrandWallet(request, env);
      else if (url.pathname === "/api/admin/grand-wallet/entries" && request.method === "POST") response = await createTreasuryEntry(request, env);
      else if (url.pathname === "/api/withdrawals" && request.method === "POST") response = json({ error: "Automatic withdrawals are disabled until NOWPayments Mass Payouts and 2FA are configured." }, 501);
      else response = json({ error: "Not found" }, 404);
      return withCors(response, request, env);
    } catch (error) {
      console.error("NVG API error", error);
      return withCors(json({ error: "The payment service could not complete this request." }, 500), request, env);
    }
  }
};
