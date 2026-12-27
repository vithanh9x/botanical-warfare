// Botanical Warfare 4.0 — Cloudflare Worker + D1.
// Port từ server.mjs (Node/Solare) bản flat40: giữ nguyên hợp đồng client
//   POST /api/actions và POST /actions  {action,args} -> {data,result}
//   GET  /api/health -> {ok,version,db,...}
//   POST /api/sepay-webhook (HMAC-SHA256, secret qua env SEPAY_WEBHOOK_SECRET)
// Static game 4.0 phục vụ qua Workers Static Assets (binding ASSETS, thư mục public/).
// Facebook login: ĐÃ BỎ (theo lệnh Thành 2026-12-23), không có action nào cho Facebook.
// Secret KHÔNG nằm trong file này: đặt bằng `wrangler secret put` (xem README).

const SERVER_VERSION = "5.1";
const ADMIN_GOOGLE_EMAIL = "mikuthanh2305@gmail.com";
const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const GOOGLE_CLIENT_ID_FALLBACK =
  "1096238652358-mupsermtjarlr3at45qsfbbfd50rnea5.apps.googleusercontent.com";
const AUTH_KEYS = [
  "google_client_id",
  "google_client_secret",
  "google_redirect_uri",
  "payment_bank_bin",
  "payment_bank_name",
  "payment_account_number",
  "payment_account_name",
  "payment_rate_vnd",
  "payment_webhook_secret",
];
const SECRET_KEYS = new Set(["google_client_secret", "payment_webhook_secret"]);

// ---------- lỗi định dạng (tương đương zod 400 ở server cũ, nhưng rõ nghĩa) ----------
class BadRequest extends Error {}
function vStr(args, key, min, max, optional = false) {
  const v = args?.[key];
  if (v === undefined || v === null) {
    if (optional) return undefined;
    throw new BadRequest(`Thiếu thông tin "${key}".`);
  }
  if (typeof v !== "string") throw new BadRequest(`Thông tin "${key}" phải là chuỗi.`);
  const t = v.trim();
  if (t.length < min || t.length > max)
    throw new BadRequest(`Thông tin "${key}" phải dài ${min}–${max} ký tự.`);
  return key === "password" || key === "secret" || key === "credential" || key === "data" || key === "saveData" || key === "code" || key === "codeVerifier" || key === "token" || key === "linkToken" ? v : t;
}
function vNum(args, key, min, max, optional = false, int = false) {
  const v = args?.[key];
  if (v === undefined || v === null) {
    if (optional) return undefined;
    throw new BadRequest(`Thiếu thông tin "${key}".`);
  }
  if (typeof v !== "number" || !Number.isFinite(v) || (int && !Number.isInteger(v)) || v < min || v > max)
    throw new BadRequest(`Thông tin "${key}" không hợp lệ.`);
  return v;
}
function vBool(args, key) {
  if (typeof args?.[key] !== "boolean") throw new BadRequest(`Thiếu thông tin "${key}".`);
  return args[key];
}

// ---------- D1 helpers ----------
const q1 = (env, sql, ...p) => env.DB.prepare(sql).bind(...p).first();
const qAll = async (env, sql, ...p) => (await env.DB.prepare(sql).bind(...p).all()).results ?? [];
const qRun = (env, sql, ...p) => env.DB.prepare(sql).bind(...p).run();

function mapAccount(r) {
  if (!r) return null;
  return {
    id: r.id, username: r.username, usernameLower: r.username_lower,
    passHash: r.pass_hash, salt: r.salt, role: r.role, saveData: r.save_data,
    stars: r.stars, levelsDone: r.levels_done, kills: r.kills, endlessBest: r.endless_best,
    rating: r.rating, attackWins: r.attack_wins, attackLosses: r.attack_losses,
    defenseWins: r.defense_wins, defenseLosses: r.defense_losses,
    defenseDeck: r.defense_deck, defenseUpgrades: r.defense_upgrades, defenseWorld: r.defense_world,
    saveVersion: r.save_version, firstTopupBonusUsed: r.first_topup_bonus_used,
    failCount: r.fail_count, lockedUntil: r.locked_until,
    createdAt: r.created_at, lastSeenAt: r.last_seen_at,
  };
}
const accountById = async (env, id) => mapAccount(await q1(env, "SELECT * FROM accounts WHERE id=?", id));
const accountByLower = async (env, lower) =>
  mapAccount(await q1(env, "SELECT * FROM accounts WHERE username_lower=?", lower));

function mapOrder(r) {
  if (!r) return null;
  return {
    id: r.id, accountId: r.account_id, productId: r.product_id, productType: r.product_type,
    amountUsdCents: r.amount_usd_cents, amountVnd: r.amount_vnd, goldAmount: r.gold_amount,
    bonusGold: r.bonus_gold, plantId: r.plant_id, transferCode: r.transfer_code,
    status: r.status, providerTxn: r.provider_txn, paidVia: r.paid_via,
    createdAt: r.created_at, expiresAt: r.expires_at, paidAt: r.paid_at,
  };
}
const orderById = async (env, id) => mapOrder(await q1(env, "SELECT * FROM orders WHERE id=?", id));

async function insertAccount(env, { id, username, usernameLower, passHash, salt, role, save }) {
  const st = statsOf(save);
  const now = Date.now();
  await qRun(env,
    `INSERT INTO accounts (id,username,username_lower,pass_hash,salt,role,save_data,
       stars,levels_done,kills,endless_best,defense_deck,defense_upgrades,defense_world,
       created_at,last_seen_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, username, usernameLower, passHash, salt, role, JSON.stringify(save),
    st.stars, st.levelsDone, st.kills, st.endlessBest,
    JSON.stringify((save.deck ?? []).slice(0, 96)), JSON.stringify(save.upgrades ?? {}),
    Math.min(9, Math.floor(st.levelsDone / 10)), now, now);
  return accountById(env, id);
}

var enc = new TextEncoder;
var toHex = (buf) => [...new Uint8Array(buf instanceof Uint8Array ? buf.buffer : buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
var fromHex = (hex) => {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0;i < out.length; i++)
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};
var randomHex = (bytes) => toHex(crypto.getRandomValues(new Uint8Array(bytes)));
async function hashPassword(password, saltHex) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: fromHex(saltHex), iterations: 100000 /* trần cứng WebCrypto của Workers production; local không chặn nên dễ sót */, hash: "SHA-256" }, key, 256);
  return toHex(bits);
}
async function sha256Hex(text) {
  return toHex(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}
function safeEqual(a, b) {
  if (a.length !== b.length)
    return false;
  let diff = 0;
  for (let i = 0;i < a.length; i++)
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function safeParse3(raw, fallback) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}
var VIP_PLANT_IDS = ["sen-quy-lua", "bonsai-set-den", "hoa-ho-den", "rong-sen-bang-hoa", "nam-vang-rong", "cay-the-gioi-hac-am"];
function applyAdminFloor(save) {
  save.vipPlants = [...new Set([...save.vipPlants ?? [], ...VIP_PLANT_IDS])];
  save.gold = Math.max(save.gold ?? 0, 1e6);
  save.materials = Math.max(save.materials ?? 0, 1e5);
  save.fragments = Math.max(save.fragments ?? 0, 1e5);
  return save;
}
function statsOf(save) {
  const stars = save.stars ?? {};
  return {
    stars: Object.values(stars).reduce((a, b) => a + (Number(b) || 0), 0),
    levelsDone: Object.keys(stars).length,
    kills: Math.max(0, Math.floor(save.kills ?? 0)),
    endlessBest: Math.max(0, Math.floor(save.endlessBest ?? 0))
  };
}
var PLANT_UNLOCK = { solar: 0, "crystal-lotus": 6, moonbell: 10, honey: 16, aurora: 24, thorn: 0, ember: 0, frost: 0, "thunder-cactus": 0, venom: 8, bamboo: 0, "dragon-bloom": 18, coral: 0, "meteor-dahlia": 20, prism: 28, ironbark: 0, agave: 5, magnolia: 14, pumpkin: 22, briar: 0, gravity: 26, poppy: 9, "storm-lotus": 17, "frost-shroom": 0, magnet: 7, sandroot: 11, ivy: 30, volcano: 0, "thunder-melon": 15, spore: 13, "meteor-seed": 32, cyclone: 34, jasmine: 0, drum: 19, clover: 23, time: 36, mirror: 38, celestial: 42, phoenix: 46, dragonroot: 50, "lan-phao-vang": 4, "sen-ba-dau": 12, "tre-ban-tia": 18, "cuc-lien-thanh": 15, "hong-no-chum": 20, "dua-dam-boc": 6, "bang-lien-nu-hoang": 22, "ot-dung-nham": 14, "nam-doc-vuong": 24, "tu-dang-set": 26, "thuy-tien-song": 8, "lang-kinh-mat-troi": 34, "cay-vang-rong": 10, "hoa-sao-dem": 9, "oai-huong-y-ta": 16, "chuong-gio": 21, "sen-khien-ngoc": 27, "dong-ho-cat-hoa": 38, "soi-gia-hiep-si": 11, "da-hoa-cuong": 25, "bi-ngo-hoang-gia": 30, "gai-hong-nu-vuong": 17, "pha-le-phan-chieu": 23, "tre-thanh-luy": 5, "hoa-mong-mi": 19, "nam-cham-vuong": 13, "day-leo-bong-dem": 32, "sen-bao-to": 28, "nam-tuyet-nu": 36, "cat-lun-hoa": 7, "dua-hau-phao": 29, "bap-ngo-ten-lua": 40, "luu-dan-hoa-hong": 15, "dua-dien-xanh": 31, "nam-bao-tu-doc": 18, "hoa-cuong-phong": 42, "kiem-lan": 33, "cung-anh-dao": 3, "no-tre-co": 37, "hoa-an-thit": 12, "roi-may": 9, "den-long-lua": 26, "rong-nuoc": 30, "cay-the-gioi": 55, "phuong-hoang-sen": 52, "rong-re-bang": 60, "guong-hoa-trang": 44, "cuc-quang-lan": 35, "ho-den-hoa": 46, "vua-hoa-mat-troi": 48, "sen-quy-lua": 0, "bonsai-set-den": 0, "hoa-ho-den": 0, "rong-sen-bang-hoa": 0, "nam-vang-rong": 0, "cay-the-gioi-hac-am": 0 };
var CONSUMABLE_PRICE = {
  "essence-flask": 120,
  "sun-bomb": 200,
  "frost-scroll": 180,
  "heal-dew": 150,
  "shield-rune": 160,
  "frenzy-tonic": 170,
  "mower-kit": 220
};
var ACHIEVEMENT_IDS = ["first-win", "w10", "w50", "w100", "stars30", "kills500", "kills3000", "boss1", "boss10", "endless10", "upgrade5", "upgrade10"];
var SKILL_UNLOCK = {
  "solar-burst": 2,
  healing: 4,
  lightning: 6,
  "root-prison": 8,
  "essence-rain": 12,
  "poison-mist": 14,
  "emergency-shield": 16,
  "thorn-rain": 18,
  tornado: 20,
  earthquake: 24,
  "global-freeze": 28,
  "time-distortion": 34,
  frenzy: 40,
  "meteor-storm": 48,
  "natures-wrath": 60
};
var clampInt = (v, lo, hi, dflt = 0) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dflt;
};
var completedOf = (save) => Object.keys(save.stars ?? {}).length;
function achievementMet(id, save) {
  const done = completedOf(save);
  const starSum = Object.values(save.stars ?? {}).reduce((a, b) => a + (Number(b) || 0), 0);
  switch (id) {
    case "first-win":
      return done >= 1;
    case "w10":
      return done >= 10;
    case "w50":
      return done >= 50;
    case "w100":
      return done >= 100;
    case "stars30":
      return starSum >= 30;
    case "kills500":
      return (save.kills ?? 0) >= 500;
    case "kills3000":
      return (save.kills ?? 0) >= 3000;
    case "boss1":
      return (save.bosses ?? 0) >= 1;
    case "boss10":
      return (save.bosses ?? 0) >= 10;
    case "endless10":
      return (save.endlessBest ?? 0) >= 10;
    case "upgrade5":
      return Object.values(save.upgrades ?? {}).some((v) => v >= 6);
    case "upgrade10":
      return Object.values(save.upgrades ?? {}).some((v) => v >= 10);
    default:
      return false;
  }
}
function sanitizeSave(raw) {
  const stars = {};
  for (const [k, v] of Object.entries(raw.stars ?? {})) {
    const g = Number(k);
    if (Number.isInteger(g) && g >= 1 && g <= 100) {
      const st = clampInt(v, 0, 3);
      if (st > 0)
        stars[String(g)] = st;
    }
  }
  const upgrades = {};
  for (const [k, v] of Object.entries(raw.upgrades ?? {}))
    if (k in PLANT_UNLOCK)
      upgrades[k] = clampInt(v, 1, 10, 1);
  const inventory = {};
  for (const [k, v] of Object.entries(raw.inventory ?? {}))
    if (k in CONSUMABLE_PRICE)
      inventory[k] = clampInt(v, 0, 999);
  const vipPlants = [...new Set((raw.vipPlants ?? []).filter((id) => VIP_PLANT_IDS.includes(id)))];
  const done = Object.keys(stars).length;
  const deck = [...new Set((raw.deck ?? []).filter((id) => (id in PLANT_UNLOCK) && (VIP_PLANT_IDS.includes(id) ? vipPlants.includes(id) : done >= (PLANT_UNLOCK[id] ?? 0))))].slice(0, 96);
  const claimed = [...new Set((raw.claimed ?? []).filter((id) => ACHIEVEMENT_IDS.includes(id)))];
  const legacySkills = raw.legacySkills === true;
  const skillSlots = legacySkills || done >= 25 ? 4 : done >= 10 ? 3 : 2;
  const skillLoadout = [...new Set((raw.skillLoadout ?? []).filter((id) => (id in SKILL_UNLOCK) && (legacySkills || done >= (SKILL_UNLOCK[id] ?? 0))))].slice(0, skillSlots);
  const st = raw.settings ?? {};
  return {
    stars,
    upgrades,
    inventory,
    vipPlants,
    claimed,
    skillLoadout,
    legacySkills,
    tutorialDone: raw.tutorialDone === true,
    tutorialLevel: clampInt(raw.tutorialLevel, 0, 3),
    introSeen: raw.introSeen === true,
    deck: deck.length ? deck : ["solar", "thorn", "frost", "ember", "thunder-cactus", "bamboo", "coral", "briar", "frost-shroom", "volcano"],
    vipBannerSeen: [...new Set((raw.vipBannerSeen ?? []).map((n) => clampInt(n, 0, 100)).filter((n) => n > 0))].slice(0, 20),
    gold: clampInt(raw.gold, 0, 1e7),
    materials: clampInt(raw.materials, 0, 1e6),
    fragments: clampInt(raw.fragments, 0, 1e6),
    kills: clampInt(raw.kills, 0, 1e7),
    bosses: clampInt(raw.bosses, 0, 1e5),
    endlessBest: clampInt(raw.endlessBest, 0, 1e5),
    dailyDone: typeof raw.dailyDone === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.dailyDone) ? raw.dailyDone : "",
    settings: {
      music: Math.max(0, Math.min(1, Number(st.music ?? 0.6) || 0)),
      sfx: Math.max(0, Math.min(1, Number(st.sfx ?? 0.8) || 0)),
      quality: ["low", "medium", "high", "ultra"].includes(String(st.quality)) ? String(st.quality) : "medium",
      speed: [1, 2, 3, 4, 5].includes(Number(st.speed)) ? Number(st.speed) : 1
    },
    updatedAt: clampInt(raw.updatedAt, 0, Date.now() + 86400000)
  };
}
function sanitizeImport(raw) {
  const s = sanitizeSave(raw);
  if (raw.gold === undefined)
    s.gold = 300;
  if (raw.materials === undefined)
    s.materials = 20;
  s.vipPlants = [];
  s.gold = Math.min(s.gold ?? 0, 6000);
  s.materials = Math.min(s.materials ?? 0, 600);
  s.fragments = Math.min(s.fragments ?? 0, 120);
  s.kills = Math.min(s.kills ?? 0, 20000);
  let budget = 30;
  for (const id of Object.keys(s.upgrades ?? {})) {
    const extra = Math.max(0, (s.upgrades[id] ?? 1) - 1);
    const allowed = Math.min(extra, budget);
    budget -= allowed;
    s.upgrades[id] = 1 + allowed;
  }
  for (const id of Object.keys(s.inventory ?? {}))
    s.inventory[id] = Math.min(s.inventory[id] ?? 0, 20);
  s.claimed = (s.claimed ?? []).filter((id) => achievementMet(id, s));
  if (completedOf(s) === 0 && (s.kills ?? 0) === 0) {
    s.legacySkills = false;
    s.skillLoadout = [];
  }
  s.deck = (s.deck ?? []).filter((id) => !VIP_PLANT_IDS.includes(id));
  if (!s.deck.length)
    s.deck = ["solar", "thorn", "frost", "ember", "thunder-cactus", "bamboo", "coral", "briar", "frost-shroom", "volcano"];
  return s;
}
var upgradeCostOf = (lv) => ({ gold: 60 * lv + 25 * lv * lv, materials: 3 + 2 * lv });
function validateTransition(oldRaw, next) {
  const old = sanitizeSave(oldRaw);
  const gain = { gold: 0, materials: 0, fragments: 0, kills: 0, levels: 0 };
  const isReset = completedOf(next) === 0 && (next.gold ?? 0) <= 300 && (next.materials ?? 0) <= 20 && (next.fragments ?? 0) === 0 && Object.values(next.upgrades ?? {}).every((v) => v <= 1) && Object.values(next.inventory ?? {}).every((v) => v === 0) && !(next.claimed ?? []).length && (next.kills ?? 0) === 0;
  if (isReset) {
    if ((next.vipPlants ?? []).some((id) => !(old.vipPlants ?? []).includes(id)))
      return { error: "Bản lưu chứa cây VIP chưa được server cấp.", gain, isReset };
    return { error: null, gain, isReset };
  }
  const oldVip = new Set(old.vipPlants ?? []), newVip = new Set(next.vipPlants ?? []);
  if (oldVip.size !== newVip.size || [...newVip].some((id) => !oldVip.has(id)))
    return { error: "Cây VIP chỉ mở khi thanh toán thật được server xác nhận; bản lưu gửi lên không khớp số cây VIP server đang giữ.", gain, isReset };
  for (const [k, v] of Object.entries(old.stars ?? {}))
    if ((next.stars?.[k] ?? 0) < v)
      return { error: "Bản lưu gửi lên cũ hơn tiến trình server đang giữ (sao/màn bị lùi).", gain, isReset };
  for (const id of old.claimed ?? [])
    if (!(next.claimed ?? []).includes(id))
      return { error: "Bản lưu gửi lên cũ hơn tiến trình server đang giữ (thành tựu đã nhận bị mất).", gain, isReset };
  for (const id of next.claimed ?? [])
    if (!achievementMet(id, next))
      return { error: "Thành tựu chưa đạt điều kiện nên chưa nhận thưởng được.", gain, isReset };
  if ((next.kills ?? 0) < (old.kills ?? 0) || (next.bosses ?? 0) < (old.bosses ?? 0) || (next.endlessBest ?? 0) < (old.endlessBest ?? 0))
    return { error: "Bản lưu gửi lên cũ hơn kỷ lục server đang giữ.", gain, isReset };
  if ((next.bosses ?? 0) - (old.bosses ?? 0) > 3)
    return { error: "Số boss hạ tăng bất thường so với bản lưu trước.", gain, isReset };
  let upGold = 0, upMat = 0;
  for (const id of Object.keys(PLANT_UNLOCK)) {
    const from = old.upgrades?.[id] ?? 1, to = next.upgrades?.[id] ?? 1;
    if (to < from)
      return { error: "Cấp nâng cấp cây không thể giảm trong bản lưu gửi lên.", gain, isReset };
    for (let lv = from;lv < to; lv++) {
      const c = upgradeCostOf(lv);
      upGold += c.gold;
      upMat += c.materials;
    }
  }
  let itemGold = 0;
  for (const [id, price] of Object.entries(CONSUMABLE_PRICE)) {
    const inc = Math.max(0, (next.inventory?.[id] ?? 0) - (old.inventory?.[id] ?? 0));
    if (inc > 20)
      return { error: "Số vật phẩm tăng bất thường so với bản lưu trước.", gain, isReset };
    itemGold += inc * price;
  }
  gain.gold = Math.max(0, (next.gold ?? 0) - (old.gold ?? 0) + upGold + itemGold);
  gain.materials = Math.max(0, (next.materials ?? 0) - (old.materials ?? 0) + upMat);
  gain.fragments = Math.max(0, (next.fragments ?? 0) - (old.fragments ?? 0));
  gain.kills = Math.max(0, (next.kills ?? 0) - (old.kills ?? 0));
  gain.levels = Math.max(0, completedOf(next) - completedOf(old));
  return { error: null, gain, isReset };
}
var CREDIT_CAPS = { gold: 6000, materials: 400, fragments: 80, kills: 600, levels: 6 };
var CREDIT_RATES = { gold: 1.2, materials: 0.08, fragments: 0.01, kills: 0.5, levels: 1 / 180 };
function refilledCredits(row, now) {
  const sec = Math.max(0, (now - row.updatedAt) / 1000);
  return {
    gold: Math.min(CREDIT_CAPS.gold, row.goldCredit + sec * CREDIT_RATES.gold),
    materials: Math.min(CREDIT_CAPS.materials, row.materialsCredit + sec * CREDIT_RATES.materials),
    fragments: Math.min(CREDIT_CAPS.fragments, row.fragmentsCredit + sec * CREDIT_RATES.fragments),
    kills: Math.min(CREDIT_CAPS.kills, row.killsCredit + sec * CREDIT_RATES.kills),
    levels: Math.min(CREDIT_CAPS.levels, row.levelsCredit + sec * CREDIT_RATES.levels)
  };
}
var rateBuckets = new Map;
function rateLimited(key, limit, windowMs) {
  const now = Date.now();
  const hits = (rateBuckets.get(key) ?? []).filter((t) => now - t < windowMs);
  hits.push(now);
  rateBuckets.set(key, hits);
  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets)
      if (!v.length || now - v[v.length - 1] > windowMs)
        rateBuckets.delete(k);
  }
  return hits.length > limit;
}
var clientIpOf = (ctx) => String(ctx.ip ?? "unknown");
function normalizeVnPhone(raw) {
  const t = raw.replace(/[\s.()-]/g, "");
  if (/^0[35789]\d{8}$/.test(t))
    return "+84" + t.slice(1);
  if (/^84[35789]\d{8}$/.test(t))
    return "+" + t;
  if (/^\+84[35789]\d{8}$/.test(t))
    return t;
  return null;
}
var maskPhone = (phone) => phone.replace(/^\+84(\d{3})\d{3}(\d{3})$/, "0$1***$2");
async function fetchJson(url, init) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(12000) });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}
async function verifyGoogleIdToken(cfg, credential) {
  let info;
  try {
    const r = await fetchJson("https://oauth2.googleapis.com/tokeninfo", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ id_token: credential }).toString()
    });
    if (r.status !== 200) {
      try {
        const payload = JSON.parse(atob(credential.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
        if (payload.exp && payload.exp * 1000 < Date.now())
          return { ok: false, error: "Phiên Google đã hết hạn. Bấm Thử lại để đăng nhập lại từ đầu." };
        if (payload.aud && payload.aud !== cfg.google_client_id)
          return { ok: false, error: "ID token không thuộc ứng dụng Google của game này. Admin kiểm tra Google Client ID trong Bảng quản trị." };
      } catch {}
      return { ok: false, error: "Google không xác nhận được phiên đăng nhập này (mã có thể đã hết hạn hoặc đã dùng rồi). Bấm Thử lại để đăng nhập lại từ đầu." };
    }
    info = r.json;
  } catch {
    return { ok: false, error: "Server chưa gọi được tới Google để kiểm chứng. Thử lại sau ít phút." };
  }
  if (info.aud !== cfg.google_client_id)
    return { ok: false, error: "ID token không thuộc ứng dụng Google của game này." };
  if (info.iss !== "accounts.google.com" && info.iss !== "https://accounts.google.com")
    return { ok: false, error: "ID token không do Google cấp." };
  if (Number(info.exp ?? 0) * 1000 < Date.now())
    return { ok: false, error: "Phiên Google đã hết hạn, hãy đăng nhập lại." };
  const sub = String(info.sub ?? "");
  if (!sub)
    return { ok: false, error: "Google không trả về định danh tài khoản." };
  const email = String(info.email ?? "");
  if (email && info.email_verified !== true && info.email_verified !== "true")
    return { ok: false, error: "Email Google này chưa được Google xác thực nên chưa đăng nhập được. Hãy xác thực email trong tài khoản Google rồi thử lại." };
  const name = String(info.name ?? email.split("@")[0] ?? "Người chơi Google");
  return { ok: true, sub, email, name, nonce: String(info.nonce ?? "") };
}
var PVP_COST = { "0": 50, "15": 90, "4": 110, "20": 150, "12": 160, "19": 170, "22": 220, "28": 320 };
var PVP_ZOMBIE_HP_SPEED = { "0": [200, 16], "15": [280, 46], "4": [300, 16], "20": [460, 16], "12": [700, 14], "19": [420, 30], "22": [640, 13], "28": [1900, 11] };
var PLANT_TABLE = { solar: ["producer", "Năng lượng", 300, 0, 12], "crystal-lotus": ["producerBig", "Năng lượng", 350, 0, 16], moonbell: ["producerNight", "Năng lượng", 300, 0, 12], honey: ["producerHaste", "Năng lượng", 320, 0, 13], aurora: ["aurora", "Năng lượng", 350, 0, 0], thorn: ["shooter", "Bắn xa", 300, 24, 1.35], ember: ["burn", "Bắn xa", 300, 18, 1.5], frost: ["frost", "Bắn xa", 320, 18, 1.5], "thunder-cactus": ["chain", "Bắn xa", 380, 26, 1.9], venom: ["poison", "Bắn xa", 300, 12, 1.2], bamboo: ["pierce", "Bắn xa", 300, 24, 1.7], "dragon-bloom": ["cone", "Tầm gần", 420, 16, 0.55], coral: ["water", "Bắn xa", 320, 16, 1.15], "meteor-dahlia": ["lob", "Pháo", 320, 70, 2.8], prism: ["beam", "Tia sáng", 300, 18, 1.1], ironbark: ["wall", "Phòng thủ", 1800, 0, 0], agave: ["reflect", "Phòng thủ", 1200, 0, 0], magnolia: ["regenWall", "Phòng thủ", 1500, 0, 0], pumpkin: ["shieldWall", "Phòng thủ", 1600, 0, 0], briar: ["thornWall", "Phòng thủ", 1300, 0, 0], gravity: ["gravity", "Khống chế", 380, 10, 7], poppy: ["sleep", "Khống chế", 300, 0, 6], "storm-lotus": ["push", "Khống chế", 350, 12, 6], "frost-shroom": ["freezeArea", "Khống chế", 350, 20, 9], magnet: ["magnet", "Khống chế", 350, 0, 5], sandroot: ["slowAura", "Khống chế", 500, 4, 1], ivy: ["root", "Khống chế", 380, 8, 7], volcano: ["bomb", "Nổ", 300, 650, 0], "thunder-melon": ["bombElectric", "Nổ", 300, 420, 0], spore: ["toxicCloud", "Nổ", 300, 34, 0], "meteor-seed": ["meteorPlant", "Nổ", 300, 900, 0], cyclone: ["tornadoPlant", "Nổ", 300, 260, 0], jasmine: ["healer", "Hỗ trợ", 350, 0, 2.5], drum: ["hasteAura", "Hỗ trợ", 400, 0, 0], clover: ["shieldSupport", "Hỗ trợ", 400, 0, 5], time: ["timeAura", "Hỗ trợ", 350, 0, 0], mirror: ["mirror", "Hỗ trợ", 350, 0, 0], celestial: ["celestial", "Huyền thoại", 600, 55, 2.2], phoenix: ["phoenix", "Huyền thoại", 500, 34, 1.2], dragonroot: ["dragonroot", "Huyền thoại", 900, 40, 1.6], "lan-phao-vang": ["double", "Bắn xa", 340, 22, 1.6], "sen-ba-dau": ["triple", "Bắn xa", 360, 20, 1.7], "tre-ban-tia": ["sniper", "Bắn xa", 300, 112, 3.4], "cuc-lien-thanh": ["rapid", "Bắn xa", 330, 11, 0.34], "hong-no-chum": ["splash", "Bắn xa", 330, 34, 1.9], "dua-dam-boc": ["knock", "Tầm gần", 520, 42, 1.6], "bang-lien-nu-hoang": ["frost", "Bắn xa", 360, 26, 1.5], "ot-dung-nham": ["burn", "Bắn xa", 360, 26, 1.5], "nam-doc-vuong": ["poison", "Bắn xa", 380, 16, 1.2], "tu-dang-set": ["chain", "Bắn xa", 360, 32, 1.9], "thuy-tien-song": ["water", "Bắn xa", 340, 20, 1.15], "lang-kinh-mat-troi": ["beam", "Tia sáng", 340, 22, 1.1], "cay-vang-rong": ["gold", "Năng lượng", 380, 0, 9], "hoa-sao-dem": ["producerNight", "Năng lượng", 330, 0, 11], "oai-huong-y-ta": ["healer", "Hỗ trợ", 400, 0, 2.5], "chuong-gio": ["hasteAura", "Hỗ trợ", 420, 0, 0], "sen-khien-ngoc": ["shieldSupport", "Hỗ trợ", 440, 0, 5], "dong-ho-cat-hoa": ["timeAura", "Hỗ trợ", 380, 0, 0], "soi-gia-hiep-si": ["wall", "Phòng thủ", 2200, 0, 0], "da-hoa-cuong": ["regenWall", "Phòng thủ", 1900, 0, 0], "bi-ngo-hoang-gia": ["shieldWall", "Phòng thủ", 2000, 0, 0], "gai-hong-nu-vuong": ["thornWall", "Phòng thủ", 1600, 0, 0], "pha-le-phan-chieu": ["reflect", "Phòng thủ", 1500, 0, 0], "tre-thanh-luy": ["wall", "Phòng thủ", 1800, 0, 0], "hoa-mong-mi": ["sleep", "Khống chế", 340, 0, 6], "nam-cham-vuong": ["magnet", "Khống chế", 400, 0, 5], "day-leo-bong-dem": ["root", "Khống chế", 420, 10, 7], "sen-bao-to": ["push", "Khống chế", 380, 16, 6], "nam-tuyet-nu": ["freezeArea", "Khống chế", 400, 28, 9], "cat-lun-hoa": ["slowAura", "Khống chế", 560, 6, 1], "dua-hau-phao": ["lob", "Pháo", 380, 90, 2.8], "bap-ngo-ten-lua": ["meteorPlant", "Nổ", 340, 1000, 0], "luu-dan-hoa-hong": ["bomb", "Nổ", 320, 750, 0], "dua-dien-xanh": ["bombElectric", "Nổ", 340, 480, 0], "nam-bao-tu-doc": ["toxicCloud", "Nổ", 340, 42, 0], "hoa-cuong-phong": ["tornadoPlant", "Nổ", 340, 320, 0], "kiem-lan": ["pierce", "Tầm gần", 420, 30, 1.5], "cung-anh-dao": ["shooter", "Bắn xa", 320, 32, 1.35], "no-tre-co": ["sniper", "Bắn xa", 420, 138, 3.8], "hoa-an-thit": ["chomp", "Tầm gần", 560, 260, 4.2], "roi-may": ["chomp", "Tầm gần", 480, 72, 1.8], "den-long-lua": ["cone", "Tầm gần", 460, 20, 0.55], "rong-nuoc": ["cone", "Tầm gần", 460, 18, 0.55], "cay-the-gioi": ["celestial", "Huyền thoại", 700, 70, 2.2], "phuong-hoang-sen": ["phoenix", "Huyền thoại", 560, 40, 1.2], "rong-re-bang": ["dragonroot", "Huyền thoại", 1000, 46, 1.6], "guong-hoa-trang": ["mirror", "Hỗ trợ", 400, 0, 0], "cuc-quang-lan": ["aurora", "Năng lượng", 400, 0, 0], "ho-den-hoa": ["gravity", "Khống chế", 440, 14, 7], "vua-hoa-mat-troi": ["producerBig", "Năng lượng", 460, 0, 14], "sen-quy-lua": ["cone", "Cây VIP", 560, 26, 0.5], "bonsai-set-den": ["chain", "Cây VIP", 520, 42, 1.8], "hoa-ho-den": ["gravity", "Cây VIP", 620, 30, 6], "rong-sen-bang-hoa": ["dragonroot", "Cây VIP", 1100, 52, 1.5], "nam-vang-rong": ["gold", "Cây VIP", 620, 0, 7], "cay-the-gioi-hac-am": ["celestial", "Cây VIP", 900, 85, 2] };
function laneDefense(snapshot) {
  const prefCol = (kind, role) => kind.startsWith("producer") || kind === "aurora" || kind === "gold" ? 0 : ["wall", "reflect", "regenWall", "shieldWall", "thornWall"].includes(kind) ? 5 : role === "Hỗ trợ" ? 1 : ["bomb", "bombElectric", "toxicCloud", "meteorPlant", "tornadoPlant", "chomp", "cone", "knock"].includes(kind) ? 4 : 2;
  const defs = snapshot.deck.map((id) => ({ id, t: PLANT_TABLE[id] })).filter((d) => d.t).sort((a, b) => prefCol(a.t[0], a.t[1]) - prefCol(b.t[0], b.t[1]));
  const lanes = Array.from({ length: 5 }, () => ({ dps: 0, hp: 0, count: 0 }));
  for (const d of defs) {
    const lane = lanes.reduce((best, l, i) => l.count < lanes[best].count ? i : best, 0);
    const lv = Math.max(1, Math.min(10, snapshot.upgrades[d.id] ?? 1));
    const dmgMul = 1 + (lv - 1) * 0.16 + (lv >= 3 ? 0.12 : 0) + (lv >= 6 ? 0.15 : 0) + (lv >= 9 ? 0.18 : 0) + (lv >= 10 ? 0.35 : 0);
    const [, , hp, dmg, rate] = d.t;
    lanes[lane].count++;
    lanes[lane].hp += hp * (1 + (lv - 1) * 0.14);
    if (dmg > 0 && rate > 0)
      lanes[lane].dps += dmg * dmgMul / (rate * (1 - (lv - 1) * 0.035));
  }
  return lanes;
}
function validateChallengeResult(snapshot, args, elapsedReal) {
  const dur = args.durationSec ?? 0;
  const spawns = args.spawns ?? [];
  if (dur < 10 || dur > 215)
    return "Thời lượng trận không hợp lệ so với luật thách đấu (tối đa 210 giây).";
  if (elapsedReal < dur / 5.5 - 3)
    return "Kết quả đến quá nhanh so với thời lượng trận đã báo, server chưa ghi nhận.";
  if (spawns.length > 90)
    return "Nhật ký gửi zombie vượt quá giới hạn một trận.";
  let balance = 220, lastT = 0, spent = 0;
  for (const sp of spawns) {
    const cost = PVP_COST[sp.idx];
    if (cost == null || sp.lane < 0 || sp.lane > 4 || sp.t < lastT || sp.t > dur + 1)
      return "Nhật ký gửi zombie không hợp lệ.";
    balance = Math.min(650, balance + 6 * (sp.t - lastT));
    balance -= cost;
    spent += cost;
    lastT = sp.t;
    if (balance < -2)
      return "Nhật ký gửi zombie vượt ngân sách tinh chất bóng tối của trận.";
  }
  if (args.plantsDestroyed > snapshot.deck.length)
    return "Số cây phá vượt quá đội hình phòng thủ trong bản chụp của trận.";
  if (args.plantsDestroyed > 0 && spawns.length === 0)
    return "Không gửi zombie nào mà phá được cây là không khả thi.";
  if (args.plantsDestroyed > spawns.length * 3)
    return "Số cây phá vượt khả năng của đội zombie đã gửi.";
  if (!args.win) {
    if (dur < 185)
      return "Thua thách đấu chỉ xảy ra khi hết giờ (210 giây); kết quả này chưa đủ thời lượng.";
    return null;
  }
  if (dur < 28)
    return "Zombie chưa thể đi hết sân vào thánh địa trong thời gian đã báo.";
  if (spawns.length < 2 || spent < 300)
    return "Đội tấn công quá nhỏ để phá vỡ một khu vườn phòng thủ thật.";
  const winLane = args.winLane ?? -1;
  if (winLane < 0 || winLane > 4)
    return "Thiếu làn phá vỡ của trận thắng.";
  const lanes = laneDefense(snapshot);
  const lane = lanes[winLane];
  const laneSpawns = spawns.filter((sp) => sp.lane === winLane);
  if (!laneSpawns.length)
    return "Không có zombie nào được gửi vào làn phá vỡ đã báo.";
  const laneHp = laneSpawns.reduce((a, sp) => a + (PVP_ZOMBIE_HP_SPEED[sp.idx]?.[0] ?? 200), 0) * (laneSpawns.some((sp) => sp.idx === 22) ? 1.35 : 1);
  const exposure = Math.max(0, dur - Math.min(...laneSpawns.map((sp) => sp.t)));
  if (args.plantsDestroyed === 0 && lane.dps * exposure > laneHp * 6 + 3000)
    return "Kết quả không khả thi trước hỏa lực của làn phòng thủ trong bản chụp; server chưa ghi nhận.";
  return null;
}
var PVP_ZOMBIE = {
  0: { kind: "normal", hp: 200, speed: 16, dmg: 30, armor: 0 },
  15: { kind: "sprint", hp: 280, speed: 46, dmg: 36, armor: 0 },
  4: { kind: "armor", hp: 300, speed: 16, dmg: 38, armor: 10 },
  20: { kind: "engineer", hp: 460, speed: 16, dmg: 36, armor: 8 },
  12: { kind: "shield", hp: 700, speed: 14, dmg: 40, armor: 6 },
  19: { kind: "ninja", hp: 420, speed: 30, dmg: 85, armor: 4 },
  22: { kind: "necromancer", hp: 640, speed: 13, dmg: 40, armor: 8 },
  28: { kind: "brute", hp: 1900, speed: 11, dmg: 150, armor: 14 }
};
function simulateChallenge(snapshot, spawns) {
  const prefCol = (kind, role) => kind.startsWith("producer") || kind === "aurora" || kind === "gold" ? 0 : ["wall", "reflect", "regenWall", "shieldWall", "thornWall"].includes(kind) ? 5 : role === "Hỗ trợ" ? 1 : ["bomb", "bombElectric", "toxicCloud", "meteorPlant", "tornadoPlant", "chomp", "cone", "knock"].includes(kind) ? 4 : 2;
  const defs = snapshot.deck.map((id) => ({ id, t: PLANT_TABLE[id] })).filter((d) => d.t).sort((a, b) => prefCol(a.t[0], a.t[1]) - prefCol(b.t[0], b.t[1]));
  const plants = [];
  const laneCount = [0, 0, 0, 0, 0];
  for (const d of defs) {
    const [kind, role, hp, dmg, rate] = d.t;
    const lane = laneCount.indexOf(Math.min(...laneCount));
    const pref = prefCol(kind, role);
    let placed = false;
    for (const col of [pref, pref + 1, pref - 1, pref + 2, pref - 2, 3, 6, 1]) {
      if (col < 0 || col > 6 || plants.some((p) => p.lane === lane && p.col === col))
        continue;
      const lv = Math.max(1, Math.min(10, snapshot.upgrades[d.id] ?? 1));
      const dmgMul = 1 + (lv - 1) * 0.16 + (lv >= 3 ? 0.12 : 0) + (lv >= 6 ? 0.15 : 0) + (lv >= 9 ? 0.18 : 0) + (lv >= 10 ? 0.35 : 0);
      const maxHp = hp * (1 + (lv - 1) * 0.14);
      plants.push({ id: d.id, kind, lane, col, x: 218 + col * 128 + 64, hp: maxHp, maxHp, dmg: dmg * dmgMul, rate: rate * (1 - (lv - 1) * 0.035), lv, fuse: 0 });
      placed = true;
      break;
    }
    if (placed)
      laneCount[lane] = (laneCount[lane] ?? 0) + 1;
  }
  const zombies = [];
  const mowers = [true, true, true, true, true];
  let plantsDestroyed = 0;
  let spawnI = 0;
  const dt = 0.25;
  const auraBoost = (p) => plants.some((q) => q.hp > 0 && q !== p && Math.abs(q.lane - p.lane) <= 1 && ["hasteAura", "timeAura", "producerHaste"].includes(q.kind)) ? 1.3 : 1;
  const hitDps = (p, z) => {
    if (p.dmg <= 0 || p.rate <= 0)
      return 0;
    let perHit = p.dmg;
    const frontal = ["shooter", "pierce", "rapid", "double", "triple", "sniper", "splash"].includes(p.kind);
    if (frontal && z.kind === "shield")
      perHit *= 0.28;
    if (!["poison", "burn"].includes(p.kind))
      perHit = Math.max(perHit * 0.38, perHit - z.armor);
    let dps = perHit / p.rate * auraBoost(p) * 1.08;
    if (z.kind === "ninja")
      dps *= 0.65;
    if (p.kind === "double")
      dps *= 1.7;
    if (p.kind === "triple")
      dps *= 1.4;
    if (p.lv >= 9 && ["shooter", "burn", "frost", "poison", "pierce", "water", "phoenix", "rapid", "splash", "sniper"].includes(p.kind))
      dps *= 1.55;
    if (p.lv >= 10 && ["shooter", "burn", "frost", "poison", "pierce", "water", "phoenix", "rapid", "splash", "sniper"].includes(p.kind))
      dps *= 1.45;
    return dps;
  };
  for (let t = 0;t <= 210; t += dt) {
    while (spawnI < spawns.length && spawns[spawnI].t <= t) {
      const sp = spawns[spawnI++];
      const d = PVP_ZOMBIE[sp.idx];
      zombies.push({
        idx: sp.idx,
        kind: d.kind,
        lane: sp.lane,
        x: 1550,
        hp: d.hp * 0.82 * 1.08,
        speed: d.speed * (d.speed > 25 ? 1.4 : 1.78),
        dmg: d.dmg * 1.08,
        armor: d.armor,
        slowUntil: 0,
        special: 6
      });
    }
    for (const p of plants) {
      if (p.hp <= 0)
        continue;
      if (["bomb", "bombElectric", "toxicCloud", "meteorPlant", "tornadoPlant"].includes(p.kind)) {
        const near = zombies.some((z) => z.hp > 0 && z.lane === p.lane && z.x > p.x && z.x < p.x + 260);
        if (near)
          p.fuse += dt;
        if (p.fuse >= 0.95) {
          for (const z of zombies)
            if (z.hp > 0 && Math.abs(z.lane - p.lane) <= 1 && Math.abs(z.x - p.x) < 190)
              z.hp -= p.dmg;
          p.hp = 0;
          plantsDestroyed++;
        }
        continue;
      }
      if (p.kind === "healer") {
        for (const q of plants)
          if (q.hp > 0 && q !== p && Math.abs(q.lane - p.lane) <= 1)
            q.hp = Math.min(q.maxHp, q.hp + 90 / 2.5 * dt);
        continue;
      }
      if (p.kind === "regenWall") {
        p.hp = Math.min(p.maxHp, p.hp + 60 * dt);
        continue;
      }
      const inLane = zombies.filter((z) => z.hp > 0 && z.lane === p.lane && z.x > p.x - 10).sort((a, b) => a.x - b.x);
      if (!inLane.length)
        continue;
      const range = p.kind === "cone" ? 330 : ["chomp", "knock"].includes(p.kind) ? 120 : 1600;
      const targets = inLane.filter((z) => z.x - p.x < range);
      if (!targets.length)
        continue;
      const multi = p.kind === "beam" || p.kind === "dragonroot" ? targets.length : p.kind === "chain" ? Math.min(3 + (p.lv >= 6 ? 1 : 0) + (p.lv >= 9 ? 1 : 0) + (p.lv >= 10 ? 1 : 0), targets.length) : p.kind === "celestial" ? Math.min(4, zombies.filter((z) => z.hp > 0).length) : p.kind === "cone" ? targets.length : 1;
      const pool = p.kind === "celestial" ? zombies.filter((z) => z.hp > 0).sort((a, b) => b.hp - a.hp).slice(0, multi) : targets.slice(0, multi);
      for (const z of pool) {
        z.hp -= hitDps(p, z) * dt;
        if (p.kind === "frost")
          z.slowUntil = t + 3.2;
        if (p.kind === "lob" || p.kind === "splash") {
          for (const q of zombies)
            if (q !== z && q.hp > 0 && q.lane === z.lane && Math.abs(q.x - z.x) < 110)
              q.hp -= hitDps(p, q) * 0.5 * dt;
        }
      }
    }
    for (const z of zombies) {
      if (z.hp <= 0)
        continue;
      z.special -= dt;
      if (z.special <= 0) {
        if (z.kind === "necromancer") {
          z.special = 10;
          const d = PVP_ZOMBIE[0];
          zombies.push({ idx: 0, kind: d.kind, lane: z.lane, x: Math.min(1560, z.x + 90), hp: d.hp * 0.82 * 1.08, speed: d.speed * 1.78, dmg: d.dmg * 1.08, armor: 0, slowUntil: 0, special: 99 });
        } else if (z.kind === "engineer") {
          z.special = 3;
          for (const q of zombies)
            if (q.hp > 0 && q.lane === z.lane && Math.abs(q.x - z.x) < 280)
              q.hp += 38;
        } else
          z.special = 99;
      }
      const blocker = plants.filter((p) => p.hp > 0 && p.lane === z.lane && p.x < z.x + 8 && p.x > z.x - 74).sort((a, b) => b.col - a.col)[0];
      if (blocker) {
        blocker.hp -= z.dmg / 0.92 * dt;
        if (blocker.kind === "thornWall")
          z.hp -= 36 / 0.92 * dt;
        if (blocker.kind === "reflect")
          z.hp -= z.dmg * 0.55 / 0.92 * dt;
        if (blocker.hp <= 0)
          plantsDestroyed++;
        continue;
      }
      let sp = z.speed * (t < z.slowUntil ? 0.55 : 1);
      const control = plants.filter((p) => p.hp > 0 && p.lane === z.lane);
      if (control.some((p) => p.kind === "slowAura"))
        sp *= 0.72;
      if (control.some((p) => p.kind === "freezeArea"))
        sp *= 0.8;
      if (control.some((p) => p.kind === "sleep" || p.kind === "root"))
        sp *= 0.88;
      if (control.some((p) => p.kind === "push"))
        sp *= 0.85;
      z.x -= sp * dt;
      if (z.x < 198 && mowers[z.lane]) {
        mowers[z.lane] = false;
        for (const q of zombies)
          if (q.lane === z.lane && q.x < 1450)
            q.hp = 0;
        continue;
      }
      if (z.x < 110)
        return { win: true, winLane: z.lane, plantsDestroyed, endT: t };
    }
    for (let i = zombies.length - 1;i >= 0; i--)
      if (zombies[i].hp <= 0)
        zombies.splice(i, 1);
  }
  return { win: false, winLane: -1, plantsDestroyed, endT: 210 };
}
var GOLD_CATALOG = {
  "gold-1": { usdCents: 100, gold: 1500, name: "Gói 1.500 vàng" },
  "gold-3": { usdCents: 300, gold: 5000, name: "Gói 5.000 vàng" },
  "gold-6": { usdCents: 600, gold: 11000, name: "Gói 11.000 vàng" },
  "gold-12": { usdCents: 1200, gold: 24000, name: "Gói 24.000 vàng" },
  "gold-20": { usdCents: 2000, gold: 42000, name: "Gói 42.000 vàng" },
  "gold-50": { usdCents: 5000, gold: 115000, name: "Gói 115.000 vàng" }
};
var VIP_CATALOG = {
  "vip-sen-quy-lua": { usdCents: 200, plantId: "sen-quy-lua", name: "Cây VIP Sen Quỷ Lửa" },
  "vip-bonsai-set-den": { usdCents: 300, plantId: "bonsai-set-den", name: "Cây VIP Bonsai Sét Đen" },
  "vip-hoa-ho-den": { usdCents: 400, plantId: "hoa-ho-den", name: "Cây VIP Hoa Hố Đen Hoàng Kim" },
  "vip-rong-sen-bang-hoa": { usdCents: 500, plantId: "rong-sen-bang-hoa", name: "Cây VIP Rồng Sen Băng Hỏa" },
  "vip-nam-vang-rong": { usdCents: 400, plantId: "nam-vang-rong", name: "Cây VIP Nấm Vàng Ròng" },
  "vip-cay-the-gioi-hac-am": { usdCents: 500, plantId: "cay-the-gioi-hac-am", name: "Cây VIP Cây Thế Giới Hắc Ám" }
};
var ORDER_TTL_MS = 30 * 60 * 1000;
function paymentInfo(cfg) {
  const rate = Number(cfg.payment_rate_vnd ?? 0);
  const configured = !!(cfg.payment_bank_bin && cfg.payment_account_number && cfg.payment_account_name && rate >= 1000);
  return {
    configured,
    bankBin: cfg.payment_bank_bin ?? null,
    bankName: cfg.payment_bank_name ?? null,
    accountNumber: cfg.payment_account_number ?? null,
    accountName: cfg.payment_account_name ?? null,
    rateVndPerUsd: rate >= 1000 ? rate : null,
    webhookConfigured: !!cfg.payment_webhook_secret
  };
}
function vietQrUrl(cfg, amountVnd, code) {
  const info = paymentInfo(cfg);
  if (!info.configured)
    return null;
  const q = new URLSearchParams({
    amount: String(amountVnd),
    addInfo: code,
    accountName: info.accountName
  });
  return `https://img.vietqr.io/image/${info.bankBin}-${info.accountNumber}-compact2.png?${q.toString()}`;
}

// ---------- hình dạng trả về client (giữ nguyên server cũ) ----------
const publicAccount = (a) => ({
  id: a.id, username: a.username, role: a.role, rating: a.rating,
  stars: a.stars, levelsDone: a.levelsDone, kills: a.kills, endlessBest: a.endlessBest,
  attackWins: a.attackWins, attackLosses: a.attackLosses,
  defenseWins: a.defenseWins, defenseLosses: a.defenseLosses,
  defenseDeck: safeParse3(a.defenseDeck, []), createdAt: a.createdAt,
});
const publicOrder = (o) => ({
  id: o.id, productId: o.productId, productType: o.productType,
  name: GOLD_CATALOG[o.productId]?.name ?? VIP_CATALOG[o.productId]?.name ?? o.productId,
  amountUsdCents: o.amountUsdCents, amountVnd: o.amountVnd,
  goldAmount: o.goldAmount, bonusGold: o.bonusGold, plantId: o.plantId,
  transferCode: o.transferCode,
  status: o.status === "pending" && o.expiresAt > 0 && o.expiresAt < Date.now() ? "expired" : o.status,
  paidVia: o.paidVia, createdAt: o.createdAt, expiresAt: o.expiresAt, paidAt: o.paidAt,
});
const authFail = (error) => ({ ok: false, error, token: null, account: null, saveData: null, saveVersion: null });

// ---------- cấu hình tích hợp: DB auth_config + env (env thắng khi có giá trị) ----------
async function getAuthConfig(ctx) {
  const rows = await qAll(ctx.env, "SELECT key,value FROM auth_config");
  const out = {};
  for (const r of rows) if (AUTH_KEYS.includes(r.key)) out[r.key] = r.value;
  const e = ctx.env;
  const fromEnv = {
    google_client_id: e.GOOGLE_CLIENT_ID,
    google_client_secret: e.GOOGLE_CLIENT_SECRET,
    google_redirect_uri: e.GOOGLE_REDIRECT_URI,
    payment_bank_bin: e.PAYMENT_BANK_BIN,
    payment_bank_name: e.PAYMENT_BANK_NAME,
    payment_account_number: e.PAYMENT_ACCOUNT_NUMBER,
    payment_account_name: e.PAYMENT_ACCOUNT_NAME,
    payment_rate_vnd: e.PAYMENT_RATE_VND,
    payment_webhook_secret: e.SEPAY_WEBHOOK_SECRET,
  };
  for (const [k, v] of Object.entries(fromEnv))
    if (v !== undefined && String(v).trim() !== "") out[k] = String(v).trim();
  if (!out.google_client_id) out.google_client_id = GOOGLE_CLIENT_ID_FALLBACK;
  if (!out.google_redirect_uri) out.google_redirect_uri = "https://botanical-warfare.online/";
  return out;
}
const googleReady = (cfg) => !!cfg.google_client_id;
const googleRedirectReady = (cfg) => !!(cfg.google_client_id && cfg.google_client_secret && cfg.google_redirect_uri);

// ---------- phiên đăng nhập ----------
async function accountFromToken(ctx, token) {
  if (!token || typeof token !== "string" || token.length < 16) return null;
  const sess = await q1(ctx.env,
    "SELECT account_id FROM sessions WHERE token_hash=? AND expires_at>?",
    await sha256Hex(token), Date.now());
  if (!sess) return null;
  return accountById(ctx.env, sess.account_id);
}
async function newSession(ctx, accountId) {
  const token = randomHex(32);
  const now = Date.now();
  await qRun(ctx.env,
    "INSERT INTO sessions (token_hash,account_id,expires_at,created_at) VALUES (?,?,?,?)",
    await sha256Hex(token), accountId, now + 30 * 24 * 3600 * 1000, now);
  return token;
}
async function authOk(ctx, account) {
  return {
    ok: true, error: null, token: await newSession(ctx, account.id),
    account: publicAccount(account), saveData: account.saveData, saveVersion: account.saveVersion,
  };
}

// ---------- đăng nhập xã hội (chỉ Google; phone đi đường registerPhone/loginPhone) ----------
async function uniqueUsername(ctx, base) {
  const clean = String(base || "").normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9_]/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "").slice(0, 16) || "nguoi_choi";
  for (let i = 0; i < 60; i++) {
    const candidate = i === 0 && clean.length >= 3 ? clean : `${clean}_${randomHex(2)}`.slice(0, 20);
    if (candidate.toLowerCase() === "vithanh") continue;
    if (!(await accountByLower(ctx.env, candidate.toLowerCase()))) return candidate;
  }
  return `nguoi_choi_${randomHex(4)}`;
}

async function socialLogin(ctx, args) {
  const env = ctx.env;
  const linkAccount = args.linkToken ? await accountFromToken(ctx, args.linkToken) : null;
  if (args.linkToken && !linkAccount)
    return authFail("Phiên đăng nhập đã hết hạn, hãy đăng nhập lại rồi liên kết.");
  const existing = await q1(env,
    "SELECT * FROM identities WHERE provider=? AND provider_user_id=?", args.provider, args.providerUserId);
  const isAdminGoogle = args.provider === "google" &&
    String(args.email || "").toLowerCase() === ADMIN_GOOGLE_EMAIL;
  if (existing) {
    if (linkAccount && existing.account_id !== linkAccount.id)
      return authFail("Danh tính này đã liên kết với một tài khoản game khác.");
    let account = await accountById(env, existing.account_id);
    if (!account) return authFail("Tài khoản gắn với danh tính này không còn tồn tại.");
    if (isAdminGoogle && account.role !== "admin") {
      const save = applyAdminFloor(sanitizeSave(safeParse3(account.saveData, {})));
      const st = statsOf(save);
      await qRun(env,
        `UPDATE accounts SET role='admin',save_data=?,save_version=save_version+1,
           stars=?,levels_done=?,kills=?,endless_best=? WHERE id=?`,
        JSON.stringify(save), st.stars, st.levelsDone, st.kills, st.endlessBest, account.id);
      account = await accountById(env, account.id);
    }
    await qRun(env, "UPDATE accounts SET last_seen_at=? WHERE id=?", Date.now(), account.id);
    return authOk(ctx, account);
  }
  let account = linkAccount;
  if (!account) {
    const username = await uniqueUsername(ctx, args.usernameBase);
    let save = sanitizeImport(safeParse3(args.saveData ?? "{}", {}));
    if (isAdminGoogle) save = applyAdminFloor(save);
    const salt = randomHex(16);
    account = await insertAccount(env, {
      id: randomHex(12), username, usernameLower: username.toLowerCase(),
      passHash: await hashPassword(randomHex(24), salt), salt,
      role: isAdminGoogle ? "admin" : "player", save,
    });
  } else if (isAdminGoogle && account.role !== "admin") {
    const save = applyAdminFloor(sanitizeSave(safeParse3(account.saveData, {})));
    await qRun(env,
      "UPDATE accounts SET role='admin',save_data=?,save_version=save_version+1 WHERE id=?",
      JSON.stringify(save), account.id);
    account = await accountById(env, account.id);
  }
  await qRun(env,
    `INSERT INTO identities (id,account_id,provider,provider_user_id,display_name,email,created_at)
     VALUES (?,?,?,?,?,?,?)`,
    randomHex(12), account.id, args.provider, args.providerUserId,
    String(args.displayName || "").slice(0, 80), String(args.email || "").slice(0, 120), Date.now());
  return authOk(ctx, account);
}

// ---------- đơn nạp: cộng thưởng đúng một lần ----------
async function firstTopupEligible(ctx, accountId) {
  const acc = await q1(ctx.env, "SELECT first_topup_bonus_used AS used FROM accounts WHERE id=?", accountId);
  if (acc?.used) return false;
  const paid = await q1(ctx.env,
    "SELECT id FROM orders WHERE account_id=? AND status='paid' AND product_type='gold' LIMIT 1", accountId);
  return !paid;
}

async function grantOrder(ctx, orderIn, via, providerTxn) {
  const env = ctx.env;
  const order = await orderById(env, orderIn.id);
  if (!order) return { ok: false, alreadyPaid: false, bonusGold: 0, error: "Không tìm thấy đơn này." };
  if (order.status === "paid")
    return { ok: true, alreadyPaid: true, bonusGold: order.bonusGold, error: null };
  if (order.status === "cancelled")
    return { ok: false, alreadyPaid: false, bonusGold: 0, error: "Đơn đã bị hủy, không cộng được." };
  const goldCat = GOLD_CATALOG[order.productId], vipCat = VIP_CATALOG[order.productId];
  if (order.productType === "gold" && (!goldCat || goldCat.gold !== order.goldAmount || goldCat.usdCents !== order.amountUsdCents))
    return { ok: false, alreadyPaid: false, bonusGold: 0, error: "Đơn không khớp catalog gói vàng của server, không cộng." };
  if (order.productType === "vip" && (!vipCat || vipCat.plantId !== order.plantId || vipCat.usdCents !== order.amountUsdCents))
    return { ok: false, alreadyPaid: false, bonusGold: 0, error: "Đơn không khớp catalog cây VIP của server, không cộng." };
  if (via !== "admin-free" && order.amountVnd <= 0)
    return { ok: false, alreadyPaid: false, bonusGold: 0, error: "Đơn 0 đồng không được cộng thưởng. Hãy hủy đơn này và tạo đơn mới khi đã cấu hình ngân hàng." };
  if (providerTxn) {
    const dup = await q1(env,
      "SELECT id FROM orders WHERE provider_txn=? AND status='paid' LIMIT 1", providerTxn);
    if (dup && dup.id !== order.id)
      return { ok: false, alreadyPaid: false, bonusGold: 0, error: "Mã giao dịch ngân hàng này đã dùng cho một đơn khác." };
  }
  if (!(await accountById(env, order.accountId)))
    return { ok: false, alreadyPaid: false, bonusGold: 0, error: "Tài khoản của đơn không còn tồn tại." };
  // Giành quyền cộng: chỉ request thắng UPDATE này mới cộng (chống cộng trùng
  // khi SePay gửi lại webhook / hai request song song). Unique index trên
  // provider_txn (khi khác rỗng) chặn cùng một giao dịch dùng cho hai đơn.
  let claimed;
  try {
    claimed = await qAll(env,
      `UPDATE orders SET status='paid',paid_via=?,provider_txn=?,paid_at=?
       WHERE id=? AND status IN ('pending','expired') RETURNING id`,
      via, providerTxn || order.providerTxn, Date.now(), order.id);
  } catch {
    return { ok: false, alreadyPaid: false, bonusGold: 0, error: "Mã giao dịch ngân hàng này đã dùng cho một đơn khác." };
  }
  if (!claimed.length) {
    const again = await orderById(env, order.id);
    if (again?.status === "paid")
      return { ok: true, alreadyPaid: true, bonusGold: again.bonusGold, error: null };
    return { ok: false, alreadyPaid: false, bonusGold: 0, error: "Đơn không còn ở trạng thái chờ thanh toán." };
  }
  let bonus = 0, bonusClaimed = false;
  if (order.productType === "gold") {
    if (via === "admin-free") bonus = order.goldAmount;
    else {
      const won = await qAll(env,
        `UPDATE accounts SET first_topup_bonus_used=1
         WHERE id=? AND first_topup_bonus_used=0 RETURNING id`, order.accountId);
      if (won.length) {
        bonusClaimed = true;
        const others = await qAll(env,
          "SELECT id FROM orders WHERE account_id=? AND status='paid' AND product_type='gold'",
          order.accountId);
        if (others.every((r) => r.id === order.id)) bonus = order.goldAmount; // nạp đầu x2
      }
    }
  }
  let granted = false;
  for (let attempt = 0; attempt < 10 && !granted; attempt++) {
    const account = await accountById(env, order.accountId);
    if (!account) break;
    const save = sanitizeSave(safeParse3(account.saveData, {}));
    if (order.productType === "gold") save.gold = (save.gold ?? 0) + order.goldAmount + bonus;
    else if (order.plantId) save.vipPlants = [...new Set([...(save.vipPlants ?? []), order.plantId])];
    const finalSave = account.role === "admin" ? applyAdminFloor(save) : save;
    const upd = await qAll(env,
      `UPDATE accounts SET save_data=?,save_version=save_version+1
       WHERE id=? AND save_version=? RETURNING id`,
      JSON.stringify(finalSave), account.id, account.saveVersion);
    granted = upd.length > 0;
  }
  if (!granted) {
    await qRun(env,
      "UPDATE orders SET status='pending',paid_via='',provider_txn=?,paid_at=NULL WHERE id=? AND status='paid'",
      order.providerTxn, order.id);
    if (bonusClaimed)
      await qRun(env, "UPDATE accounts SET first_topup_bonus_used=0 WHERE id=?", order.accountId);
    return { ok: false, alreadyPaid: false, bonusGold: 0, error: "Chưa cộng được vào tài khoản do ghi đồng thời, hãy thử lại." };
  }
  await qRun(env, "UPDATE orders SET bonus_gold=? WHERE id=?", bonus, order.id);
  return { ok: true, alreadyPaid: false, bonusGold: bonus, error: null };
}

async function newTransferCode(env) {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  for (let attempt = 0; attempt < 20; attempt++) {
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    const candidate = "BW" + [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
    if (!(await q1(env, "SELECT id FROM orders WHERE transfer_code=?", candidate))) return candidate;
  }
  return "";
}
async function insertOrder(env, o) {
  await qRun(env,
    `INSERT INTO orders (id,account_id,product_id,product_type,amount_usd_cents,amount_vnd,
       gold_amount,bonus_gold,plant_id,transfer_code,status,created_at,expires_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,'pending',?,?)`,
    o.id, o.accountId, o.productId, o.productType, o.amountUsdCents, o.amountVnd,
    o.goldAmount, o.bonusGold, o.plantId, o.transferCode, Date.now(), Date.now() + ORDER_TTL_MS);
  return orderById(env, o.id);
}



// ---------- email: lien ket + quen mat khau (5.1) ----------
// Kenh gui: Resend/Brevo (secret RESEND_API_KEY/BREVO_API_KEY, gui moi
// nguoi choi) uu tien truoc; Cloudflare Email Sending binding EMAIL
// (Workers Free chi gui dia chi da xac thuc trong tai khoan, Paid gui
// moi nguoi). Khong co kenh nao thi bao ro, khong gia gui.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MAIL_FROM = "Botanical Warfare <no-reply@botanical-warfare.online>";
function mailProvider(env) {
  if (env.RESEND_API_KEY) return "resend";
  if (env.BREVO_API_KEY) return "brevo";
  if (env.EMAIL && typeof env.EMAIL.send === "function") return "cloudflare";
  return null;
}
async function sendMail(env, to, subject, text) {
  const provider = mailProvider(env);
  if (!provider) return { ok: false, error: "Server chưa cấu hình kênh gửi email. Admin cần bật Resend/Brevo hoặc Cloudflare Email Sending." };
  const html = `<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.6;color:#24351c"><h2 style="color:#2c5a24">Botanical Warfare</h2><p>${text.replace(/\n/g, "<br>")}</p><p style="color:#7a6a52;font-size:13px">Nếu bạn không yêu cầu việc này, hãy bỏ qua email và đổi mật khẩu ngay khi đăng nhập được.</p></div>`;
  try {
    if (provider === "resend") {
      const r = await fetch("https://api.resend.com/emails", { method: "POST",
        headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: MAIL_FROM, to: [to], subject, text, html }),
        signal: AbortSignal.timeout(12000) });
      if (!r.ok) return { ok: false, error: `Kênh gửi email từ chối (Resend ${r.status}). Kiểm tra domain gửi đã xác thực chưa.` };
      return { ok: true, provider };
    }
    if (provider === "brevo") {
      const r = await fetch("https://api.brevo.com/v3/smtp/email", { method: "POST",
        headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ sender: { name: "Botanical Warfare", email: "no-reply@botanical-warfare.online" },
          to: [{ email: to }], subject, textContent: text, htmlContent: html }),
        signal: AbortSignal.timeout(12000) });
      if (!r.ok) return { ok: false, error: `Kênh gửi email từ chối (Brevo ${r.status}). Kiểm tra người gửi đã xác thực chưa.` };
      return { ok: true, provider };
    }
    await env.EMAIL.send({ from: { email: "no-reply@botanical-warfare.online", name: "Botanical Warfare" },
      to, subject, text, html });
    return { ok: true, provider };
  } catch (e) {
    const msg = String(e?.message ?? e);
    if (msg.includes("E_RECIPIENT_PLAN_RESTRICTED") || msg.includes("10208"))
      return { ok: false, error: "Kênh Cloudflare Email đang ở gói Free nên chỉ gửi được tới email đã xác thực trong tài khoản Cloudflare của admin. Admin cần nâng Workers Paid hoặc cấu hình Resend/Brevo miễn phí để gửi cho mọi người chơi." };
    return { ok: false, error: "Chưa gửi được email, thử lại sau ít phút." };
  }
}
async function ensureEmailCodes(env) {
  await qRun(env, `CREATE TABLE IF NOT EXISTS email_codes (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL, email TEXT NOT NULL,
    purpose TEXT NOT NULL, code_hash TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)`);
  await qRun(env, "DELETE FROM email_codes WHERE expires_at<?", Date.now());
}
const maskEmail = (email) => {
  const [u, d] = String(email).split("@");
  return d ? `${u.slice(0, 2)}***@${d}` : "***";
};
async function linkedEmailOf(env, accountId) {
  const row = await q1(env,
    `SELECT email FROM identities WHERE account_id=? AND email<>''
     ORDER BY CASE provider WHEN 'email' THEN 0 WHEN 'google' THEN 1 ELSE 2 END LIMIT 1`, accountId);
  return row?.email ? String(row.email).toLowerCase() : null;
}
async function issueEmailCode(ctx, account, email, purpose) {
  await ensureEmailCodes(ctx.env);
  const recent = await q1(ctx.env,
    "SELECT created_at FROM email_codes WHERE account_id=? AND purpose=? ORDER BY created_at DESC LIMIT 1",
    account.id, purpose);
  if (recent && Date.now() - recent.created_at < 60_000)
    return { ok: false, error: "Mã vừa được gửi, chờ 1 phút rồi xin mã mới." };
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
  await qRun(ctx.env, "DELETE FROM email_codes WHERE account_id=? AND purpose=?", account.id, purpose);
  await qRun(ctx.env,
    "INSERT INTO email_codes (id,account_id,email,purpose,code_hash,attempts,expires_at,created_at) VALUES (?,?,?,?,?,0,?,?)",
    randomHex(12), account.id, email, purpose,
    await sha256Hex(`${account.id}:${purpose}:${code}`), Date.now() + 10 * 60000, Date.now());
  const subject = purpose === "link"
    ? "Mã xác thực liên kết email — Botanical Warfare"
    : "Mã đặt lại mật khẩu — Botanical Warfare";
  const text = purpose === "link"
    ? `Xin chào ${account.username},\nMã xác thực liên kết email của bạn là: ${code}\nMã hết hạn sau 10 phút. Nhập mã này trong game để hoàn tất liên kết.`
    : `Xin chào ${account.username},\nMã đặt lại mật khẩu của bạn là: ${code}\nMã hết hạn sau 10 phút. Nhập mã này trong game rồi đặt mật khẩu mới.`;
  const sent = await sendMail(ctx.env, email, subject, text);
  if (!sent.ok) {
    await qRun(ctx.env, "DELETE FROM email_codes WHERE account_id=? AND purpose=?", account.id, purpose);
    return sent;
  }
  return { ok: true, error: null, emailMasked: maskEmail(email) };
}
async function verifyEmailCode(env, account, purpose, code) {
  await ensureEmailCodes(env);
  const row = await q1(env,
    "SELECT * FROM email_codes WHERE account_id=? AND purpose=? ORDER BY created_at DESC LIMIT 1",
    account.id, purpose);
  if (!row || row.expires_at < Date.now())
    return { ok: false, error: "Mã đã hết hạn hoặc chưa được gửi. Xin mã mới rồi thử lại." };
  if (row.attempts >= 5) {
    await qRun(env, "DELETE FROM email_codes WHERE id=?", row.id);
    return { ok: false, error: "Nhập sai mã quá nhiều lần, mã đã bị hủy. Xin mã mới." };
  }
  const hash = await sha256Hex(`${account.id}:${purpose}:${code}`);
  if (!safeEqual(hash, row.code_hash)) {
    await qRun(env, "UPDATE email_codes SET attempts=attempts+1 WHERE id=?", row.id);
    return { ok: false, error: "Mã xác thực chưa đúng. Kiểm tra lại email mới nhất." };
  }
  await qRun(env, "DELETE FROM email_codes WHERE id=?", row.id);
  return { ok: true, email: row.email };
}
async function accountByIdentifier(env, identifier) {
  const idf = identifier.trim();
  const phone = normalizeVnPhone(idf);
  if (phone) { const a = await accountByLower(env, phone); if (a) return a; }
  const byName = await accountByLower(env, idf.toLowerCase());
  if (byName) return byName;
  if (EMAIL_RE.test(idf)) {
    const row = await q1(env,
      "SELECT account_id FROM identities WHERE lower(email)=? AND email<>'' LIMIT 1", idf.toLowerCase());
    if (row) return accountById(env, row.account_id);
  }
  return null;
}

// ---------- actions (tên + hợp đồng giữ nguyên client 4.0/4.1) ----------
const Actions = {
  // Bản lưu khách dùng chung đã khóa từ 2.6 — giữ action để client cũ không vỡ.
  getSave: async () => ({ data: null }),
  putSave: async (ctx, args) => { vStr(args, "data", 2, 200000); return { ok: false }; },
  resetSave: async () => ({ ok: false }),

  async register(ctx, args) {
    const username = vStr(args, "username", 3, 20);
    let password = vStr(args, "password", 6, 72);
    const saveData = vStr(args, "saveData", 0, 200000, true);
    if (rateLimited(`register:${clientIpOf(ctx)}`, 10, 3600000))
      return authFail("Đăng ký quá nhiều lần từ mạng này. Thử lại sau ít phút.");
    if (!USERNAME_RE.test(username))
      return authFail("Tên đăng nhập gồm 3–20 ký tự chữ, số hoặc gạch dưới, không dấu và không khoảng trắng.");
    const lower = username.toLowerCase();
    if (await accountByLower(ctx.env, lower))
      return authFail(`Tên "${username}" đã có người đăng ký. Hãy đăng nhập hoặc chọn tên khác.`);
    if (lower === "vithanh") {
      // Admin vithanh: mật khẩu đăng ký = mật khẩu thật nối liền ADMIN_SETUP_CODE
      // (secret đặt bằng wrangler secret put). Không có code -> không ai chiếm được tên này.
      const code = ctx.env.ADMIN_SETUP_CODE;
      if (!code || !password.endsWith(code) || password.length <= code.length)
        return authFail("Tên “vithanh” dành riêng cho chủ khu vườn. Đăng ký bằng mật khẩu của bạn nối liền mã thiết lập admin ở cuối.");
      password = password.slice(0, -code.length);
      if (password.length < 6) return authFail("Mật khẩu phải dài ít nhất 6 ký tự (không tính mã thiết lập admin).");
    }
    const role = lower === "vithanh" ? "admin" : "player";
    let save = sanitizeImport(safeParse3(saveData ?? "{}", {}));
    if (role === "admin") save = applyAdminFloor(save);
    const salt = randomHex(16);
    const account = await insertAccount(ctx.env, {
      id: randomHex(12), username, usernameLower: lower,
      passHash: await hashPassword(password, salt), salt, role, save,
    });
    return authOk(ctx, account);
  },

  async login(ctx, args) {
    const username = vStr(args, "username", 1, 20);
    const password = vStr(args, "password", 1, 72);
    if (rateLimited(`login:${clientIpOf(ctx)}`, 30, 600000) ||
        rateLimited(`login-user:${username.toLowerCase()}`, 20, 600000))
      return authFail("Đăng nhập quá nhiều lần. Chờ ít phút rồi thử lại.");
    const account = await accountByLower(ctx.env, username.toLowerCase());
    if (!account) return authFail("Chưa có tài khoản với tên này. Hãy đăng ký trước.");
    return checkPassword(ctx, account, password);
  },

  async registerPhone(ctx, args) {
    const rawPhone = vStr(args, "phone", 8, 20);
    const password = vStr(args, "password", 6, 72);
    const saveData = vStr(args, "saveData", 0, 200000, true);
    if (rateLimited(`register:${clientIpOf(ctx)}`, 10, 3600000))
      return authFail("Đăng ký quá nhiều lần từ mạng này. Thử lại sau ít phút.");
    const phone = normalizeVnPhone(rawPhone);
    if (!phone)
      return authFail("Số điện thoại chưa đúng định dạng di động Việt Nam. Ví dụ: 0912345678 hoặc +84912345678.");
    if (await accountByLower(ctx.env, phone))
      return authFail("Số điện thoại này đã đăng ký tài khoản. Hãy đăng nhập bằng số này.");
    const linked = await q1(ctx.env,
      "SELECT id FROM identities WHERE provider='phone' AND provider_user_id=?", phone);
    if (linked)
      return authFail("Số điện thoại này đã gắn với một tài khoản khác. Hãy đăng nhập bằng cách đăng nhập cũ của tài khoản đó.");
    const save = sanitizeImport(safeParse3(saveData ?? "{}", {}));
    const salt = randomHex(16);
    const account = await insertAccount(ctx.env, {
      id: randomHex(12), username: maskPhone(phone), usernameLower: phone,
      passHash: await hashPassword(password, salt), salt, role: "player", save,
    });
    await qRun(ctx.env,
      `INSERT INTO identities (id,account_id,provider,provider_user_id,display_name,email,created_at)
       VALUES (?,?, 'phone', ?, ?, '', ?)`,
      randomHex(12), account.id, phone, maskPhone(phone), Date.now());
    return authOk(ctx, account);
  },

  async loginPhone(ctx, args) {
    const rawPhone = vStr(args, "phone", 8, 20);
    const password = vStr(args, "password", 1, 72);
    if (rateLimited(`login:${clientIpOf(ctx)}`, 30, 600000) ||
        rateLimited(`login-phone:${rawPhone.replace(/\D/g, "")}`, 20, 600000))
      return authFail("Đăng nhập quá nhiều lần. Chờ ít phút rồi thử lại.");
    const phone = normalizeVnPhone(rawPhone);
    if (!phone)
      return authFail("Số điện thoại chưa đúng định dạng di động Việt Nam. Ví dụ: 0912345678 hoặc +84912345678.");
    const account = await accountByLower(ctx.env, phone);
    if (!account) return authFail("Số điện thoại này chưa đăng ký tài khoản. Hãy đăng ký trước.");
    return checkPassword(ctx, account, password);
  },


  async requestEmailLink(ctx, args) {
    const token = vStr(args, "token", 0, 200);
    const email = vStr(args, "email", 5, 120).toLowerCase();
    const me = await accountFromToken(ctx, token);
    if (!me) return { ok: false, error: "Phiên đăng nhập đã hết hạn, đăng nhập lại rồi liên kết email." };
    if (!EMAIL_RE.test(email)) return { ok: false, error: "Email chưa đúng định dạng." };
    if (rateLimited(`email-link:${me.id}`, 5, 3600000) || rateLimited(`email-link-ip:${clientIpOf(ctx)}`, 10, 3600000))
      return { ok: false, error: "Xin mã quá nhiều lần. Chờ ít phút rồi thử lại." };
    const taken = await q1(ctx.env,
      "SELECT account_id FROM identities WHERE provider='email' AND provider_user_id=?", email);
    if (taken && taken.account_id !== me.id)
      return { ok: false, error: "Email này đã liên kết với tài khoản khác." };
    return issueEmailCode(ctx, me, email, "link");
  },

  async confirmEmailLink(ctx, args) {
    const token = vStr(args, "token", 0, 200);
    const email = vStr(args, "email", 5, 120).toLowerCase();
    const code = vStr(args, "code", 6, 6);
    const me = await accountFromToken(ctx, token);
    if (!me) return { ok: false, error: "Phiên đăng nhập đã hết hạn, đăng nhập lại rồi liên kết email." };
    const v = await verifyEmailCode(ctx.env, me, "link", code);
    if (!v.ok) return v;
    if (v.email !== email) return { ok: false, error: "Email không khớp mã đã gửi." };
    const taken = await q1(ctx.env,
      "SELECT account_id FROM identities WHERE provider='email' AND provider_user_id=?", email);
    if (taken && taken.account_id !== me.id)
      return { ok: false, error: "Email này đã liên kết với tài khoản khác." };
    await qRun(ctx.env, "DELETE FROM identities WHERE account_id=? AND provider='email'", me.id);
    await qRun(ctx.env,
      `INSERT INTO identities (id,account_id,provider,provider_user_id,display_name,email,created_at)
       VALUES (?,?, 'email', ?, ?, ?, ?)`,
      randomHex(12), me.id, email, email, email, Date.now());
    return { ok: true, error: null, email };
  },

  async requestPasswordReset(ctx, args) {
    const identifier = vStr(args, "identifier", 3, 120);
    if (rateLimited(`pw-reset:${clientIpOf(ctx)}`, 10, 3600000) ||
        rateLimited(`pw-reset-id:${identifier.toLowerCase()}`, 5, 3600000))
      return { ok: false, error: "Xin mã quá nhiều lần. Chờ ít phút rồi thử lại." };
    const account = await accountByIdentifier(ctx.env, identifier);
    // Khong lo tai khoan co ton tai hay khong: cung mot thong bao chung.
    const generic = { ok: true, error: null,
      message: "Nếu tài khoản có email đã liên kết, mã đặt lại mật khẩu đã được gửi tới email đó (kiểm tra cả thư rác). Mã hết hạn sau 10 phút." };
    if (!account) return generic;
    const email = await linkedEmailOf(ctx.env, account.id);
    if (!email) return { ok: false, needsEmailLink: true,
      error: "Tài khoản này chưa liên kết email nên chưa gửi mã được. Hãy đăng nhập bằng Google, số điện thoại hoặc mật khẩu cũ, vào mục Tài khoản liên kết email trước — từ lần sau quên mật khẩu sẽ gửi mã về email đó." };
    const r = await issueEmailCode(ctx, account, email, "reset");
    if (!r.ok) return r;
    return { ...generic, emailMasked: r.emailMasked };
  },

  async resetPassword(ctx, args) {
    const identifier = vStr(args, "identifier", 3, 120);
    const code = vStr(args, "code", 6, 6);
    const newPassword = vStr(args, "newPassword", 6, 72);
    if (rateLimited(`pw-reset-try:${clientIpOf(ctx)}`, 20, 3600000))
      return { ok: false, error: "Thử quá nhiều lần. Chờ ít phút rồi thử lại." };
    const account = await accountByIdentifier(ctx.env, identifier);
    if (!account) return { ok: false, error: "Mã xác thực chưa đúng hoặc đã hết hạn." };
    const v = await verifyEmailCode(ctx.env, account, "reset", code);
    if (!v.ok) return v;
    const salt = randomHex(16);
    await qRun(ctx.env,
      "UPDATE accounts SET pass_hash=?,salt=?,fail_count=0,locked_until=0 WHERE id=?",
      await hashPassword(newPassword, salt), salt, account.id);
    await qRun(ctx.env, "DELETE FROM sessions WHERE account_id=?", account.id);
    // Mail xac nhan da doi mat khau; khong gui mat khau dang ro qua mail.
    await sendMail(ctx.env, v.email, "Mật khẩu Botanical Warfare đã được đặt lại",
      `Xin chào ${account.username},\nMật khẩu tài khoản của bạn vừa được đặt lại thành công. Mọi phiên đăng nhập cũ đã bị đăng xuất.\nĐăng nhập lại bằng mật khẩu mới bạn vừa đặt trong game.`);
    return { ok: true, error: null, username: account.username };
  },

  async me(ctx, args) {
    const token = vStr(args, "token", 0, 200);
    const account = await accountFromToken(ctx, token);
    if (!account) return authFail("Phiên đăng nhập đã hết hạn.");
    return { ok: true, error: null, token, account: publicAccount(account),
             saveData: account.saveData, saveVersion: account.saveVersion };
  },

  async logout(ctx, args) {
    const token = vStr(args, "token", 0, 200);
    await qRun(ctx.env, "DELETE FROM sessions WHERE token_hash=?", await sha256Hex(token));
    return { ok: true };
  },

  async putAccountSave(ctx, args) {
    const token = vStr(args, "token", 0, 200);
    const data = vStr(args, "data", 2, 200000);
    const baseVersion = vNum(args, "baseVersion", 0, Number.MAX_SAFE_INTEGER, true, true);
    const account = await accountFromToken(ctx, token);
    if (!account)
      return { ok: false, error: "Phiên đăng nhập đã hết hạn, hãy đăng nhập lại.", saveVersion: null, saveData: null };
    const conflict = (acc, error) => ({ ok: false, error, saveVersion: acc.saveVersion, saveData: acc.saveData });
    if (baseVersion === undefined || baseVersion !== account.saveVersion)
      return conflict(account, "Dữ liệu trên server đã mới hơn bản máy này đang giữ (thiết bị khác hoặc phần thưởng vừa cộng). Game đã tải bản mới nhất từ server.");
    let parsed;
    try { parsed = JSON.parse(data); } catch { return conflict(account, "Bản lưu gửi lên không hợp lệ."); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return conflict(account, "Bản lưu gửi lên không hợp lệ.");
    let save = sanitizeSave(parsed);
    if (account.role !== "admin" && save.legacySkills) {
      const oldSave = sanitizeSave(safeParse3(account.saveData, {}));
      if (!oldSave.legacySkills && completedOf(oldSave) === 0 && (oldSave.kills ?? 0) === 0) {
        save.legacySkills = false;
        save.skillLoadout = (save.skillLoadout ?? [])
          .filter((id) => completedOf(save) >= (SKILL_UNLOCK[id] ?? 0))
          .slice(0, completedOf(save) >= 25 ? 4 : completedOf(save) >= 10 ? 3 : 2);
      }
    }
    let credits = null;
    let gain = { gold: 0, materials: 0, fragments: 0, kills: 0, levels: 0 };
    if (account.role === "admin") {
      save = applyAdminFloor(save);
    } else {
      const verdict = validateTransition(safeParse3(account.saveData, {}), save);
      if (verdict.error) return conflict(account, verdict.error);
      gain = verdict.gain;
      if (!verdict.isReset) {
        const now = Date.now();
        let row = await q1(ctx.env, "SELECT * FROM economy_credits WHERE account_id=?", account.id);
        if (!row) {
          await qRun(ctx.env,
            `INSERT OR IGNORE INTO economy_credits
               (account_id,gold_credit,materials_credit,fragments_credit,kills_credit,levels_credit,updated_at)
             VALUES (?,?,?,?,?,?,?)`,
            account.id, CREDIT_CAPS.gold, CREDIT_CAPS.materials, CREDIT_CAPS.fragments,
            CREDIT_CAPS.kills, CREDIT_CAPS.levels, now);
          row = await q1(ctx.env, "SELECT * FROM economy_credits WHERE account_id=?", account.id);
        }
        credits = refilledCredits({
          goldCredit: row.gold_credit, materialsCredit: row.materials_credit,
          fragmentsCredit: row.fragments_credit, killsCredit: row.kills_credit,
          levelsCredit: row.levels_credit, updatedAt: row.updated_at,
        }, now);
        if (gain.gold > credits.gold || gain.materials > credits.materials ||
            gain.fragments > credits.fragments || gain.kills > credits.kills ||
            gain.levels > credits.levels)
          return conflict(account, "Vàng/tài nguyên/tiến trình tăng nhanh hơn mức chơi thật cho phép nên server chưa ghi nhận phần tăng này. Hãy chơi tiếp bình thường, phần thưởng thật sẽ được ghi.");
      }
    }
    const st = statsOf(save);
    const upd = await qAll(ctx.env,
      `UPDATE accounts SET save_data=?,save_version=save_version+1,stars=?,levels_done=?,
         kills=?,endless_best=?,last_seen_at=?
       WHERE id=? AND save_version=? RETURNING id`,
      JSON.stringify(save), st.stars, st.levelsDone, st.kills, st.endlessBest,
      Date.now(), account.id, account.saveVersion);
    if (!upd.length) {
      const fresh = await accountById(ctx.env, account.id);
      return conflict(fresh, "Dữ liệu trên server vừa thay đổi, game đã tải bản mới nhất.");
    }
    if (credits) {
      await qRun(ctx.env,
        `UPDATE economy_credits SET gold_credit=?,materials_credit=?,fragments_credit=?,
           kills_credit=?,levels_credit=?,updated_at=? WHERE account_id=?`,
        Math.max(0, credits.gold - gain.gold), Math.max(0, credits.materials - gain.materials),
        Math.max(0, credits.fragments - gain.fragments), Math.max(0, credits.kills - gain.kills),
        Math.max(0, credits.levels - gain.levels), Date.now(), account.id);
    }
    return { ok: true, error: null, saveVersion: account.saveVersion + 1, saveData: JSON.stringify(save) };
  },

  async setDefense(ctx, args) {
    const token = vStr(args, "token", 0, 200);
    const world = vNum(args, "world", 0, 9, false, true);
    if (!Array.isArray(args?.deck) || args.deck.length < 1 || args.deck.length > 96 ||
        args.deck.some((d) => typeof d !== "string" || d.length > 60))
      throw new BadRequest('Thông tin "deck" không hợp lệ.');
    const account = await accountFromToken(ctx, token);
    if (!account) return { ok: false, error: "Hãy đăng nhập trước." };
    const save = sanitizeSave(safeParse3(account.saveData, {}));
    const done = completedOf(save);
    const deck = [...new Set(args.deck)];
    const notOwned = deck.filter((id) => !(id in PLANT_UNLOCK) ||
      (VIP_PLANT_IDS.includes(id)
        ? account.role !== "admin" && !(save.vipPlants ?? []).includes(id)
        : done < (PLANT_UNLOCK[id] ?? 0)));
    if (notOwned.length)
      return { ok: false, error: "Đội phòng thủ chứa cây chưa mở khóa/sở hữu nên server chưa lưu." };
    await qRun(ctx.env,
      "UPDATE accounts SET defense_deck=?,defense_upgrades=?,defense_world=? WHERE id=?",
      JSON.stringify(deck.slice(0, 96)), JSON.stringify(save.upgrades ?? {}), world, account.id);
    return { ok: true, error: null };
  },

  async leaderboard(ctx, args) {
    const token = vStr(args, "token", 0, 200, true);
    const me = token ? await accountFromToken(ctx, token) : null;
    const rows = await qAll(ctx.env,
      "SELECT * FROM accounts ORDER BY rating DESC, stars DESC LIMIT 50");
    return {
      total: rows.length,
      rows: rows.map((r) => {
        const a = mapAccount(r);
        return {
          id: a.id, username: a.username, role: a.role, rating: a.rating, stars: a.stars,
          levelsDone: a.levelsDone, endlessBest: a.endlessBest, kills: a.kills,
          attackWins: a.attackWins, defenseWins: a.defenseWins, defenseLosses: a.defenseLosses,
          defenseDeck: safeParse3(a.defenseDeck, []), isMe: me?.id === a.id,
        };
      }),
    };
  },

  async startChallenge(ctx, args) {
    const token = vStr(args, "token", 0, 200);
    const defenderId = vStr(args, "defenderId", 0, 60);
    const fail = (error) => ({ ok: false, error, challengeId: null, defender: null });
    const me = await accountFromToken(ctx, token);
    if (!me) return fail("Hãy đăng nhập để thách đấu online.");
    if (me.id === defenderId) return fail("Không tự thách đấu khu vườn của chính mình được.");
    const defender = await accountById(ctx.env, defenderId);
    if (!defender) return fail("Không tìm thấy người chơi này nữa.");
    const deck = safeParse3(defender.defenseDeck, []);
    if (!deck.length) return fail(`${defender.username} chưa dựng đội hình phòng thủ.`);
    const recent = await qAll(ctx.env,
      "SELECT * FROM challenges WHERE attacker_id=? AND created_at>?",
      me.id, Date.now() - 3600 * 1000);
    if (recent.length >= 12)
      return fail("Đã thách đấu 12 trận trong một giờ. Nghỉ một chút rồi đấu tiếp nhé.");
    const sameFoe = recent.filter((c) => c.defender_id === defender.id)
      .sort((a, b) => b.created_at - a.created_at)[0];
    if (sameFoe && Date.now() - sameFoe.created_at < 10 * 60 * 1000)
      return fail(`Vừa đấu ${defender.username} xong, chờ 10 phút hoặc chọn đối thủ khác.`);
    const id = randomHex(12);
    await qRun(ctx.env,
      `INSERT INTO challenges (id,attacker_id,defender_id,status,created_at,snapshot)
       VALUES (?,?,?,'open',?,?)`,
      id, me.id, defender.id, Date.now(),
      JSON.stringify({ deck, upgrades: safeParse3(defender.defenseUpgrades, {}), world: defender.defenseWorld }));
    return {
      ok: true, error: null, challengeId: id,
      defender: {
        id: defender.id, username: defender.username, rating: defender.rating,
        world: defender.defenseWorld, deck, upgrades: safeParse3(defender.defenseUpgrades, {}),
      },
    };
  },

  async recordPvpSpawn(ctx, args) {
    const token = vStr(args, "token", 0, 200);
    const challengeId = vStr(args, "challengeId", 0, 60);
    const idx = vNum(args, "idx", 0, 59, false, true);
    const lane = vNum(args, "lane", 0, 4, false, true);
    const gameT = vNum(args, "gameT", 0, 300);
    const clientEventId = vStr(args, "clientEventId", 4, 64, true);
    const fail = (error) => ({ ok: false, error });
    const me = await accountFromToken(ctx, token);
    if (!me) return fail("Phiên đăng nhập đã hết hạn.");
    if (PVP_COST[idx] == null) return fail("Zombie này không thuộc đội tấn công thách đấu.");
    const ch = await q1(ctx.env, "SELECT * FROM challenges WHERE id=?", challengeId);
    if (!ch || ch.attacker_id !== me.id || ch.status !== "open")
      return fail("Trận thách đấu không còn mở.");
    const elapsedReal = (Date.now() - ch.created_at) / 1000;
    if (elapsedReal > 2 * 3600) return fail("Trận thách đấu đã quá hạn.");
    if (gameT > elapsedReal * 5.5 + 5)
      return fail("Thời điểm gửi zombie vượt quá thời gian thật của trận.");
    const recorded = await qAll(ctx.env,
      "SELECT * FROM challenge_spawns WHERE challenge_id=?", ch.id);
    const spawnId = clientEventId ? `${ch.id}:${clientEventId}` : randomHex(12);
    if (recorded.some((r) => r.id === spawnId)) return { ok: true, error: null };
    if (recorded.length >= 90) return fail("Đã đạt giới hạn lượt gửi của một trận.");
    const prior = recorded.map((r) => ({ idx: r.idx, lane: r.lane, t: r.game_t / 10 }))
      .sort((a, b) => a.t - b.t);
    if (prior.length && gameT < prior[prior.length - 1].t - 0.5)
      return fail("Thời điểm gửi zombie đi ngược đồng hồ trận.");
    let balance = 220, lastT = 0;
    for (const sp of [...prior, { idx, lane, t: gameT }]) {
      balance = Math.min(650, balance + 6 * Math.max(0, sp.t - lastT));
      balance -= PVP_COST[sp.idx] ?? 0;
      lastT = sp.t;
      if (balance < -2) return fail("Vượt ngân sách tinh chất bóng tối của trận.");
    }
    await qRun(ctx.env,
      `INSERT OR IGNORE INTO challenge_spawns (id,challenge_id,idx,lane,game_t,created_at)
       VALUES (?,?,?,?,?,?)`,
      spawnId, ch.id, idx, lane, Math.round(gameT * 10), Date.now());
    return { ok: true, error: null };
  },

  async reportChallenge(ctx, args) {
    const token = vStr(args, "token", 0, 200);
    const challengeId = vStr(args, "challengeId", 0, 60);
    const win = vBool(args, "win");
    const plantsDestroyed = vNum(args, "plantsDestroyed", 0, 45, false, true);
    const durationSec = vNum(args, "durationSec", 0, 3600, true);
    const winLane = vNum(args, "winLane", -1, 4, true, true);
    if (args.spawns !== undefined &&
        (!Array.isArray(args.spawns) || args.spawns.length > 90 ||
         args.spawns.some((s) => !s || !Number.isInteger(s.idx) || s.idx < 0 || s.idx > 59 ||
           !Number.isInteger(s.lane) || s.lane < 0 || s.lane > 4 ||
           typeof s.t !== "number" || s.t < 0 || s.t > 300)))
      throw new BadRequest('Thông tin "spawns" không hợp lệ.');
    const fail = (error) => ({
      ok: false, error, ratingDelta: 0, rewardGold: 0, rewardMaterials: 0,
      newRating: 0, saveData: null, saveVersion: null,
    });
    const me = await accountFromToken(ctx, token);
    if (!me) return fail("Phiên đăng nhập đã hết hạn.");
    const ch = await q1(ctx.env, "SELECT * FROM challenges WHERE id=?", challengeId);
    if (!ch || ch.attacker_id !== me.id) return fail("Không tìm thấy trận thách đấu này.");
    if (ch.status !== "open") return fail("Trận này đã báo kết quả rồi.");
    if (Date.now() - ch.created_at > 2 * 3600 * 1000) {
      await qRun(ctx.env, "UPDATE challenges SET status='expired' WHERE id=? AND status='open'", ch.id);
      return fail("Trận thách đấu đã quá hạn 2 giờ, hãy bắt đầu trận mới.");
    }
    const defender = await accountById(ctx.env, ch.defender_id);
    if (!defender) return fail("Đối thủ không còn tồn tại.");
    const elapsedReal = (Date.now() - ch.created_at) / 1000;
    const snapshot = safeParse3(ch.snapshot, { deck: [], upgrades: {} });
    if (!snapshot.deck?.length) {
      snapshot.deck = safeParse3(defender.defenseDeck, []);
      snapshot.upgrades = safeParse3(defender.defenseUpgrades, {});
    }
    const recordedRows = await qAll(ctx.env,
      "SELECT * FROM challenge_spawns WHERE challenge_id=?", ch.id);
    const recorded = recordedRows.map((r) => ({ idx: r.idx, lane: r.lane, t: r.game_t / 10 }))
      .sort((a, b) => a.t - b.t);
    const claimed = args.spawns ?? [];
    if (!recorded.length)
      return fail("Server chưa ghi được lượt gửi zombie nào của trận này (mất mạng trong trận?) nên chưa thể kiểm chứng kết quả. Hãy đấu lại khi mạng ổn định.");
    if (claimed.length !== recorded.length ||
        claimed.some((sp, i) => sp.idx !== recorded[i].idx || sp.lane !== recorded[i].lane ||
          Math.abs(sp.t - recorded[i].t) > 1))
      return fail("Nhật ký gửi zombie báo về không khớp bản ghi server đã nhận trong lúc trận diễn ra.");
    const invalid = validateChallengeResult(snapshot,
      { win, plantsDestroyed, durationSec, winLane, spawns: recorded }, elapsedReal);
    if (invalid) return fail(invalid);
    const sim = simulateChallenge(snapshot, recorded);
    if (sim.win !== win)
      return fail(sim.win
        ? "Server mô phỏng lại trận từ nhật ký gửi zombie cho thấy đội tấn công phá vỡ được vườn — kết quả báo về chưa khớp, hãy đấu lại và báo đúng kết quả."
        : "Server mô phỏng lại trận từ nhật ký gửi zombie cho thấy khu vườn phòng thủ vẫn đứng vững hết giờ — kết quả thắng báo về chưa khớp mô phỏng nên chưa được ghi nhận.");
    if (win && sim.winLane !== (winLane ?? -1))
      return fail("Làn phá vỡ báo về không khớp mô phỏng của server.");
    if (Math.abs(sim.plantsDestroyed - plantsDestroyed) > 3)
      return fail("Số cây phá báo về lệch quá xa so với mô phỏng của server.");
    if (Math.abs((durationSec ?? 0) - sim.endT) > 30)
      return fail("Thời lượng trận báo về lệch quá xa so với mô phỏng của server.");
    if (elapsedReal < sim.endT / 5.5 - 3)
      return fail("Kết quả đến quá nhanh so với trận mô phỏng của server, chưa ghi nhận.");
    // Giành quyền chốt trận trước khi cộng thưởng (báo trùng không cộng hai lần).
    const claimedCh = await qAll(ctx.env,
      `UPDATE challenges SET status='done',attacker_won=?,finished_at=?
       WHERE id=? AND status='open' RETURNING id`,
      sim.win ? 1 : 0, Date.now(), ch.id);
    if (!claimedCh.length) return fail("Trận này đã báo kết quả rồi.");
    const officialWin = sim.win;
    const expected = 1 / (1 + Math.pow(10, (defender.rating - me.rating) / 400));
    const delta = Math.round(24 * ((officialWin ? 1 : 0) - expected));
    const rewardGold = officialWin ? 150 + Math.max(0, Math.round((defender.rating - me.rating) / 4)) : 30;
    const rewardMaterials = officialWin ? 12 : 3;
    let save = sanitizeSave(safeParse3(me.saveData, {}));
    save.gold = (save.gold ?? 0) + rewardGold;
    save.materials = (save.materials ?? 0) + rewardMaterials;
    if (me.role === "admin") save = applyAdminFloor(save);
    const st = statsOf(save);
    await qRun(ctx.env,
      `UPDATE accounts SET rating=?,attack_wins=attack_wins+?,attack_losses=attack_losses+?,
         save_data=?,save_version=save_version+1,stars=?,levels_done=?,kills=?,endless_best=?
       WHERE id=?`,
      Math.max(100, me.rating + delta), officialWin ? 1 : 0, officialWin ? 0 : 1,
      JSON.stringify(save), st.stars, st.levelsDone, st.kills, st.endlessBest, me.id);
    await qRun(ctx.env,
      `UPDATE accounts SET rating=?,defense_wins=defense_wins+?,defense_losses=defense_losses+?
       WHERE id=?`,
      Math.max(100, defender.rating - delta), officialWin ? 0 : 1, officialWin ? 1 : 0, defender.id);
    await qRun(ctx.env, "UPDATE challenges SET rating_delta=? WHERE id=?", delta, ch.id);
    return {
      ok: true, error: null, ratingDelta: delta, rewardGold, rewardMaterials,
      newRating: Math.max(100, me.rating + delta),
      saveData: JSON.stringify(save), saveVersion: me.saveVersion + 1,
    };
  },

  async myChallenges(ctx, args) {
    const token = vStr(args, "token", 0, 200);
    const me = await accountFromToken(ctx, token);
    if (!me) return { rows: [] };
    const rows = await qAll(ctx.env,
      `SELECT c.*, a.username AS foe_name FROM challenges c
       LEFT JOIN accounts a ON a.id = CASE WHEN c.attacker_id=? THEN c.defender_id ELSE c.attacker_id END
       WHERE c.attacker_id=? OR c.defender_id=?
       ORDER BY c.created_at DESC LIMIT 20`, me.id, me.id, me.id);
    return {
      rows: rows.map((c) => ({
        id: c.id, foe: c.foe_name ?? "người chơi đã rời vườn",
        iAttacked: c.attacker_id === me.id, status: c.status,
        attackerWon: c.attacker_won == null ? null : c.attacker_won === 1,
        ratingDelta: c.rating_delta, createdAt: c.created_at,
      })),
    };
  },

  async adminList(ctx, args) {
    const me = await requireAdmin(ctx, args);
    if (!me) return { ok: false, error: "Chỉ tài khoản admin mới vào được bảng quản trị.", rows: [] };
    const rows = await qAll(ctx.env, "SELECT * FROM accounts ORDER BY created_at DESC LIMIT 200");
    return {
      ok: true, error: null,
      rows: rows.map((r) => {
        const a = mapAccount(r);
        const save = safeParse3(a.saveData, {});
        return {
          id: a.id, username: a.username, role: a.role, rating: a.rating,
          levelsDone: a.levelsDone, stars: a.stars, gold: save.gold ?? 0,
          materials: save.materials ?? 0, fragments: save.fragments ?? 0,
          createdAt: a.createdAt, lastSeenAt: a.lastSeenAt,
        };
      }),
    };
  },

  async adminGrant(ctx, args) {
    const accountId = vStr(args, "accountId", 0, 60);
    const gold = vNum(args, "gold", 0, 1e6, false, true);
    const materials = vNum(args, "materials", 0, 1e5, false, true);
    const fragments = vNum(args, "fragments", 0, 1e5, false, true);
    const me = await requireAdmin(ctx, args);
    if (!me) return { ok: false, error: "Chỉ admin mới cấp tài nguyên được.", username: null };
    const target = await accountById(ctx.env, accountId);
    if (!target) return { ok: false, error: "Không tìm thấy tài khoản.", username: null };
    const save = sanitizeSave(safeParse3(target.saveData, {}));
    save.gold = (save.gold ?? 0) + gold;
    save.materials = (save.materials ?? 0) + materials;
    save.fragments = (save.fragments ?? 0) + fragments;
    await qRun(ctx.env,
      "UPDATE accounts SET save_data=?,save_version=save_version+1 WHERE id=?",
      JSON.stringify(save), target.id);
    return { ok: true, error: null, username: target.username };
  },

  async adminUnlock(ctx, args) {
    const accountId = vStr(args, "accountId", 0, 60);
    const me = await requireAdmin(ctx, args);
    if (!me) return { ok: false, error: "Chỉ admin mới mở khóa được.", username: null };
    const target = await accountById(ctx.env, accountId);
    if (!target) return { ok: false, error: "Không tìm thấy tài khoản.", username: null };
    const save = sanitizeSave(safeParse3(target.saveData, {}));
    const stars = { ...(save.stars ?? {}) };
    for (let g = 1; g <= 100; g++) stars[String(g)] = Math.max(stars[String(g)] ?? 0, 1);
    save.stars = stars;
    const st = statsOf(save);
    await qRun(ctx.env,
      `UPDATE accounts SET save_data=?,save_version=save_version+1,stars=?,levels_done=?,
         kills=?,endless_best=? WHERE id=?`,
      JSON.stringify(save), st.stars, st.levelsDone, st.kills, st.endlessBest, target.id);
    return { ok: true, error: null, username: target.username };
  },

  async authStatus(ctx) {
    const cfg = await getAuthConfig(ctx);
    const counts = await q1(ctx.env,
      `SELECT (SELECT COUNT(*) FROM accounts) AS accounts,
              (SELECT COUNT(*) FROM challenges) AS challenges,
              (SELECT COUNT(*) FROM identities) AS identities`);
    return {
      google: {
        configured: googleReady(cfg), clientId: cfg.google_client_id ?? null,
        redirectReady: googleRedirectReady(cfg), redirectUri: cfg.google_redirect_uri ?? null,
      },
      // Facebook đã bỏ hẳn: giữ trường này = false/null để client 4.0 không vỡ.
      facebook: { configured: false, appId: null },
      phone: { configured: false, provider: null },
      email: { configured: !!mailProvider(ctx.env), provider: mailProvider(ctx.env) },
      db: {
        accounts: counts?.accounts ?? 0, challenges: counts?.challenges ?? 0,
        identities: counts?.identities ?? 0, serverTime: Date.now(),
      },
    };
  },

  async myIdentities(ctx, args) {
    const token = vStr(args, "token", 0, 200);
    const me = await accountFromToken(ctx, token);
    if (!me) return { rows: [] };
    const rows = await qAll(ctx.env,
      "SELECT provider,display_name,email FROM identities WHERE account_id=?", me.id);
    return { rows: rows.map((r) => ({ provider: r.provider, displayName: r.display_name, email: r.email })) };
  },

  async beginGoogleLogin(ctx, args) {
    const nonce = vStr(args, "nonce", 16, 128);
    const secret = vStr(args, "secret", 16, 128);
    if (rateLimited(`google:${clientIpOf(ctx)}`, 30, 600000))
      return { ok: false, error: "Đăng nhập Google quá nhiều lần. Chờ ít phút rồi thử lại." };
    const now = Date.now();
    await qRun(ctx.env, "DELETE FROM google_login_attempts WHERE expires_at<?", now);
    await qRun(ctx.env,
      `INSERT INTO google_login_attempts (nonce_hash,secret_hash,expires_at,created_at)
       VALUES (?,?,?,?)
       ON CONFLICT(nonce_hash) DO UPDATE SET secret_hash=excluded.secret_hash,
         expires_at=excluded.expires_at,created_at=excluded.created_at`,
      await sha256Hex(nonce), await sha256Hex(secret), now + 10 * 60000, now);
    return { ok: true, error: null };
  },

  async loginGoogle(ctx, args) {
    const credential = typeof args?.credential === "string" ? args.credential : "";
    if (credential.length < 20 || credential.length > 4000)
      return authFail("Thiếu ID token Google (credential) nên server chưa kiểm chứng được. Hãy bấm nút Đăng nhập bằng Google trong game và đăng nhập lại từ đầu.");
    const nonce = vStr(args, "nonce", 16, 128);
    const secret = vStr(args, "secret", 16, 128);
    const saveData = vStr(args, "saveData", 0, 200000, true);
    const linkToken = vStr(args, "linkToken", 0, 200, true);
    const cfg = await getAuthConfig(ctx);
    if (!googleReady(cfg))
      return authFail("Đăng nhập Google đang tạm tắt phía server. Hãy đăng nhập bằng tài khoản game hoặc thử lại sau.");
    const v = await verifyGoogleIdToken(cfg, credential);
    if (!v.ok) return authFail(v.error);
    if (!v.nonce || v.nonce !== nonce)
      return authFail("Phiên đăng nhập Google không khớp với máy này nên game đã hủy để bảo vệ tài khoản. Hãy bấm nút Đăng nhập bằng Google trong game và đăng nhập lại từ đầu.");
    const nonceHash = await sha256Hex(nonce);
    const attempt = await q1(ctx.env,
      "SELECT * FROM google_login_attempts WHERE nonce_hash=?", nonceHash);
    if (!attempt || attempt.expires_at < Date.now() ||
        !safeEqual(attempt.secret_hash, await sha256Hex(secret)))
      return authFail("Phiên đăng nhập Google đã hết hạn hoặc không thuộc máy này. Hãy bấm nút Đăng nhập bằng Google trong game và đăng nhập lại từ đầu.");
    await qRun(ctx.env, "DELETE FROM google_login_attempts WHERE nonce_hash=?", nonceHash);
    const result = await socialLogin(ctx, {
      provider: "google", providerUserId: v.sub, displayName: v.name, email: v.email,
      usernameBase: v.email.split("@")[0] || v.name, saveData, linkToken,
    });
    // 5.0: luu ket qua phien cho de APK tu hoi server lay khi quay lai
    // foreground, khong phu thuoc deep link (Chrome chan mo app tu dong
    // khi khong co user gesture -> xanh man / khong nhay ve app).
    if (result && result.ok) {
      try {
        await qRun(ctx.env, `CREATE TABLE IF NOT EXISTS google_login_results (
          nonce_hash TEXT PRIMARY KEY, secret_hash TEXT NOT NULL,
          payload TEXT NOT NULL, expires_at INTEGER NOT NULL)`);
        await qRun(ctx.env, "DELETE FROM google_login_results WHERE expires_at<?", Date.now());
        await qRun(ctx.env,
          `INSERT INTO google_login_results (nonce_hash,secret_hash,payload,expires_at)
           VALUES (?,?,?,?) ON CONFLICT(nonce_hash) DO UPDATE SET
             secret_hash=excluded.secret_hash,payload=excluded.payload,expires_at=excluded.expires_at`,
          nonceHash, await sha256Hex(secret), JSON.stringify(result), Date.now() + 10 * 60000);
      } catch { /* ket qua van tra thang cho trang quay ve */ }
    }
    return result;
  },

  async pollGoogleLogin(ctx, args) {
    const nonce = vStr(args, "nonce", 16, 128);
    const secret = vStr(args, "secret", 16, 128);
    try {
      await qRun(ctx.env, `CREATE TABLE IF NOT EXISTS google_login_results (
        nonce_hash TEXT PRIMARY KEY, secret_hash TEXT NOT NULL,
        payload TEXT NOT NULL, expires_at INTEGER NOT NULL)`);
      const nonceHash = await sha256Hex(nonce);
      const row = await q1(ctx.env,
        "SELECT * FROM google_login_results WHERE nonce_hash=?", nonceHash);
      if (!row || row.expires_at < Date.now() ||
          !safeEqual(row.secret_hash, await sha256Hex(secret)))
        return { ok: false, pending: true, error: null, token: null, account: null, saveData: null, saveVersion: null };
      await qRun(ctx.env, "DELETE FROM google_login_results WHERE nonce_hash=?", nonceHash);
      return JSON.parse(row.payload);
    } catch {
      return { ok: false, pending: true, error: null, token: null, account: null, saveData: null, saveVersion: null };
    }
  },

  async loginGoogleCode(ctx, args) {
    const code = typeof args?.code === "string" ? args.code : "";
    if (code.length < 10 || code.length > 2000)
      return authFail("Thiếu authorization code của Google nên server chưa đổi được phiên đăng nhập. Hãy bấm đăng nhập Google lại từ đầu.");
    const codeVerifier = vStr(args, "codeVerifier", 43, 128);
    const saveData = vStr(args, "saveData", 0, 200000, true);
    const linkToken = vStr(args, "linkToken", 0, 200, true);
    const cfg = await getAuthConfig(ctx);
    if (!googleRedirectReady(cfg))
      return authFail("Đăng nhập Google bằng chuyển hướng chưa cấu hình đủ phía server (cần secret GOOGLE_CLIENT_SECRET và redirect URI).");
    let idToken = "";
    try {
      const r = await fetchJson("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code, client_id: cfg.google_client_id, client_secret: cfg.google_client_secret,
          redirect_uri: cfg.google_redirect_uri, grant_type: "authorization_code",
          code_verifier: codeVerifier,
        }).toString(),
      });
      if (r.status !== 200 || typeof r.json.id_token !== "string") {
        const err = String(r.json.error ?? "");
        return authFail(err === "redirect_uri_mismatch"
          ? "Google từ chối vì redirect URI phía server không khớp địa chỉ đã đăng ký trong Google Cloud Console. Admin kiểm tra GOOGLE_REDIRECT_URI."
          : "Google không đổi được mã đăng nhập này (mã có thể đã hết hạn hoặc đã dùng rồi). Hãy bấm đăng nhập Google lại từ đầu.");
      }
      idToken = r.json.id_token;
    } catch {
      return authFail("Server chưa gọi được tới Google để đổi mã đăng nhập. Thử lại sau ít phút.");
    }
    const v = await verifyGoogleIdToken(cfg, idToken);
    if (!v.ok) return authFail(v.error);
    return socialLogin(ctx, {
      provider: "google", providerUserId: v.sub, displayName: v.name, email: v.email,
      usernameBase: v.email.split("@")[0] || v.name, saveData, linkToken,
    });
  },

  async adminAuthConfig(ctx, args) {
    const me = await requireAdmin(ctx, args);
    if (!me) return { ok: false, error: "Chỉ tài khoản admin mới xem được cấu hình tích hợp.", values: {} };
    const cfg = await getAuthConfig(ctx);
    const values = {};
    for (const key of AUTH_KEYS)
      values[key] = { set: !!cfg[key], value: SECRET_KEYS.has(key) ? null : cfg[key] ?? null };
    return { ok: true, error: null, values };
  },

  async adminSetAuthConfig(ctx, args) {
    if (!args?.values || typeof args.values !== "object" || Array.isArray(args.values) ||
        Object.values(args.values).some((v) => typeof v !== "string" || v.length > 500))
      throw new BadRequest('Thông tin "values" không hợp lệ.');
    const me = await requireAdmin(ctx, args);
    if (!me) return { ok: false, error: "Chỉ admin mới lưu được khóa tích hợp.", saved: [] };
    const entries = Object.entries(args.values).filter(([k]) => AUTH_KEYS.includes(k));
    for (const [key, raw] of entries) {
      const value = raw.trim();
      if (!value) continue;
      if (key === "google_client_id" && !value.endsWith(".apps.googleusercontent.com"))
        return { ok: false, error: "Google Client ID phải kết thúc bằng .apps.googleusercontent.com — kiểm tra lại trong Google Cloud Console.", saved: [] };
      if (key === "google_redirect_uri" && (!value.startsWith("https://") || value.includes("#") || value.includes(" ")))
        return { ok: false, error: "Google Redirect URI phải là địa chỉ https:// công khai của game, không chứa dấu # hay khoảng trắng, và phải khớp từng ký tự với Authorized redirect URIs trong Google Cloud Console.", saved: [] };
      if (key === "payment_bank_bin" && !/^\d{6}$/.test(value))
        return { ok: false, error: "Mã BIN ngân hàng là 6 chữ số theo chuẩn VietQR (ví dụ Vietcombank 970436, MB Bank 970422, Techcombank 970407, ACB 970416, BIDV 970418, Agribank 970405, VietinBank 970415, TPBank 970423, VPBank 970432, Sacombank 970403).", saved: [] };
      if (key === "payment_account_number" && !/^\d{6,19}$/.test(value.replace(/\s/g, "")))
        return { ok: false, error: "Số tài khoản ngân hàng gồm 6-19 chữ số, không dấu cách.", saved: [] };
      if (key === "payment_rate_vnd" && !(Number(value) >= 1000 && Number(value) <= 1e5))
        return { ok: false, error: "Tỉ giá USD-VND phải là số từ 1.000 đến 100.000 (ví dụ 26000).", saved: [] };
    }
    const saved = [];
    for (const [key, raw] of entries) {
      const value = raw.trim();
      if (!value) {
        await qRun(ctx.env, "DELETE FROM auth_config WHERE key=?", key);
      } else {
        await qRun(ctx.env,
          `INSERT INTO auth_config (key,value,updated_at) VALUES (?,?,?)
           ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
          key, value, Date.now());
        saved.push(key);
      }
    }
    return { ok: true, error: null, saved };
  },

  async shopStatus(ctx, args) {
    const token = vStr(args, "token", 0, 200, true);
    const cfg = await getAuthConfig(ctx);
    const me = token ? await accountFromToken(ctx, token) : null;
    if (!me)
      return { payment: paymentInfo(cfg), loggedIn: false, isAdmin: false,
               firstTopupEligible: null, ownedVip: [], orders: [] };
    const rows = await qAll(ctx.env,
      "SELECT * FROM orders WHERE account_id=? ORDER BY created_at DESC LIMIT 30", me.id);
    const save = safeParse3(me.saveData, {});
    return {
      payment: paymentInfo(cfg), loggedIn: true, isAdmin: me.role === "admin",
      firstTopupEligible: await firstTopupEligible(ctx, me.id),
      ownedVip: me.role === "admin" ? VIP_PLANT_IDS : save.vipPlants ?? [],
      orders: rows.map((r) => publicOrder(mapOrder(r))),
    };
  },

  async createOrder(ctx, args) {
    const token = vStr(args, "token", 0, 200);
    const productId = vStr(args, "productId", 0, 60);
    const cfg = await getAuthConfig(ctx);
    const payment = paymentInfo(cfg);
    const fail = (error) => ({ ok: false, error, order: null, payment, qrUrl: null, firstTopupEligible: false });
    const me = await accountFromToken(ctx, token);
    if (!me) return fail("Hãy đăng nhập tài khoản game trước khi nạp — vàng và cây VIP gắn với tài khoản.");
    const gold = GOLD_CATALOG[productId];
    const vip = VIP_CATALOG[productId];
    if (!gold && !vip) return fail("Gói này không có trong cửa hàng.");
    const save = safeParse3(me.saveData, {});
    if (vip && me.role !== "admin" && (save.vipPlants ?? []).includes(vip.plantId))
      return fail("Bạn đã sở hữu cây VIP này rồi, không cần mua lại.");
    if (me.role === "admin") {
      const code = await newTransferCode(ctx.env);
      if (!code) return fail("Chưa tạo được mã đơn, thử lại sau ít phút.");
      const order = await insertOrder(ctx.env, {
        id: randomHex(12), accountId: me.id, productId,
        productType: gold ? "gold" : "vip", amountUsdCents: (gold ?? vip).usdCents,
        amountVnd: 0, goldAmount: gold?.gold ?? 0, bonusGold: 0,
        plantId: vip?.plantId ?? "", transferCode: code,
      });
      const granted = await grantOrder(ctx, order, "admin-free", "");
      if (!granted.ok) return fail(granted.error ?? "Chưa cộng được cho admin, thử lại sau.");
      return { ok: true, error: null, order: publicOrder(await orderById(ctx.env, order.id)),
               payment, qrUrl: null, firstTopupEligible: false };
    }
    if (!payment.configured || !payment.rateVndPerUsd)
      return fail("Chủ game chưa cấu hình tài khoản ngân hàng nhận tiền nên chưa tạo được đơn nạp. Hãy thử lại sau khi cửa hàng mở thanh toán.");
    const mine = (await qAll(ctx.env,
      "SELECT * FROM orders WHERE account_id=? AND status='pending'", me.id)).map(mapOrder);
    const live = mine.filter((o) => o.expiresAt > Date.now() && o.amountVnd > 0);
    const eligible = await firstTopupEligible(ctx, me.id);
    const reuse = live.find((o) => o.productId === productId);
    if (reuse)
      return { ok: true, error: null, order: publicOrder(reuse), payment,
               qrUrl: vietQrUrl(cfg, reuse.amountVnd, reuse.transferCode), firstTopupEligible: eligible };
    if (live.length >= 6)
      return fail("Bạn đang có 6 đơn chờ thanh toán. Thanh toán hoặc chờ đơn hết hạn (30 phút) rồi tạo đơn mới.");
    const usdCents = (gold ?? vip).usdCents;
    const amountVnd = Math.round(usdCents / 100 * payment.rateVndPerUsd / 1000) * 1000;
    if (amountVnd <= 0) return fail("Số tiền đơn không hợp lệ nên server chưa tạo đơn.");
    const code = await newTransferCode(ctx.env);
    if (!code) return fail("Chưa tạo được mã đơn, thử lại sau ít phút.");
    const order = await insertOrder(ctx.env, {
      id: randomHex(12), accountId: me.id, productId,
      productType: gold ? "gold" : "vip", amountUsdCents: usdCents, amountVnd,
      goldAmount: gold?.gold ?? 0, bonusGold: gold && eligible ? gold.gold : 0,
      plantId: vip?.plantId ?? "", transferCode: code,
    });
    return { ok: true, error: null, order: publicOrder(order), payment,
             qrUrl: vietQrUrl(cfg, order.amountVnd, order.transferCode), firstTopupEligible: eligible };
  },

  // Đường nội bộ của webhook SePay (route /api/sepay-webhook đã kiểm HMAC trước
  // rồi mới gọi vào đây kèm secret). Gọi thẳng qua /api/actions cũng phải biết secret.
  async sepayWebhook(ctx, args) {
    const secret = vStr(args, "secret", 8, 200);
    const transferAmount = vNum(args, "transferAmount", 0, 1e9, false, true);
    const content = vStr(args, "content", 0, 500, true);
    const description = vStr(args, "description", 0, 500, true);
    const transferType = vStr(args, "transferType", 0, 10, true);
    const referenceCode = vStr(args, "referenceCode", 0, 120, true);
    const fail = (error) => ({ ok: false, error, orderId: null, alreadyPaid: false, bonusGold: 0 });
    const cfg = await getAuthConfig(ctx);
    if (!cfg.payment_webhook_secret)
      return fail("Webhook SePay chưa được admin cấu hình khóa bí mật.");
    if (!safeEqual(secret, cfg.payment_webhook_secret)) return fail("Khóa webhook không đúng.");
    if (transferType && transferType.toLowerCase() !== "in")
      return fail("Giao dịch tiền ra, không phải tiền vào, bỏ qua.");
    const text = `${content ?? ""} ${description ?? ""}`.toUpperCase();
    const match = text.match(/BW[A-Z0-9]{8}/);
    if (!match) return fail("Nội dung chuyển khoản không chứa mã đơn BWxxxxxxxx.");
    const order = mapOrder(await q1(ctx.env,
      "SELECT * FROM orders WHERE transfer_code=?", match[0]));
    if (!order) return fail(`Không có đơn nào với mã ${match[0]}.`);
    const txnId = String(referenceCode || args.id || "").trim();
    if (!txnId)
      return fail("Webhook thiếu mã giao dịch ngân hàng nên server chưa cộng để chống cấp trùng.");
    if (order.status === "paid") {
      if (order.providerTxn && order.providerTxn !== txnId)
        return fail("Đơn đã thanh toán bằng một giao dịch khác; giao dịch này không cộng thêm.");
      return { ok: true, error: null, orderId: order.id, alreadyPaid: true, bonusGold: order.bonusGold };
    }
    if (order.amountVnd <= 0) return fail("Đơn 0 đồng không được cộng thưởng qua webhook.");
    if (transferAmount <= 0 || transferAmount < order.amountVnd)
      return fail(`Số tiền nhận ${transferAmount.toLocaleString("vi-VN")}đ ít hơn số tiền của đơn ${order.amountVnd.toLocaleString("vi-VN")}đ, chưa cộng.`);
    const granted = await grantOrder(ctx, order, "bank-webhook", txnId);
    if (!granted.ok) return fail(granted.error ?? "Chưa cộng được đơn này.");
    return { ok: true, error: null, orderId: order.id,
             alreadyPaid: granted.alreadyPaid, bonusGold: granted.bonusGold };
  },

  async adminOrders(ctx, args) {
    const me = await requireAdmin(ctx, args);
    if (!me) return { ok: false, error: "Chỉ admin mới xem được đơn nạp tiền.", rows: [] };
    const rows = await qAll(ctx.env,
      `SELECT o.*, a.username AS username FROM orders o
       LEFT JOIN accounts a ON a.id=o.account_id
       ORDER BY o.created_at DESC LIMIT 100`);
    return { ok: true, error: null,
             rows: rows.map((r) => ({ ...publicOrder(mapOrder(r)), username: r.username ?? "?" })) };
  },

  async adminConfirmOrder(ctx, args) {
    const orderId = vStr(args, "orderId", 0, 60);
    const me = await requireAdmin(ctx, args);
    if (!me)
      return { ok: false, error: "Chỉ admin mới xác nhận đơn được.", alreadyPaid: false, bonusGold: 0 };
    const order = await orderById(ctx.env, orderId);
    if (!order)
      return { ok: false, error: "Không tìm thấy đơn này.", alreadyPaid: false, bonusGold: 0 };
    const granted = await grantOrder(ctx, order, "admin-manual", "");
    return { ok: granted.ok, error: granted.error, alreadyPaid: granted.alreadyPaid, bonusGold: granted.bonusGold };
  },

  async adminCancelOrder(ctx, args) {
    const orderId = vStr(args, "orderId", 0, 60);
    const me = await requireAdmin(ctx, args);
    if (!me) return { ok: false, error: "Chỉ admin mới hủy đơn được." };
    const order = await orderById(ctx.env, orderId);
    if (!order) return { ok: false, error: "Không tìm thấy đơn này." };
    if (order.status === "paid")
      return { ok: false, error: "Đơn đã thanh toán và đã cộng thưởng, không hủy được." };
    await qRun(ctx.env, "UPDATE orders SET status='cancelled' WHERE id=?", orderId);
    return { ok: true, error: null };
  },
};

async function checkPassword(ctx, account, password) {
  if (account.lockedUntil > Date.now())
    return authFail(`Tài khoản tạm khóa do nhập sai nhiều lần. Thử lại sau ${Math.ceil((account.lockedUntil - Date.now()) / 60000)} phút.`);
  const hash = await hashPassword(password, account.salt);
  if (!safeEqual(hash, account.passHash)) {
    const fails = account.failCount + 1;
    await qRun(ctx.env, "UPDATE accounts SET fail_count=?,locked_until=? WHERE id=?",
      fails, fails >= 8 ? Date.now() + 15 * 60 * 1000 : 0, account.id);
    return authFail(fails >= 8
      ? "Sai mật khẩu quá nhiều lần, tài khoản khóa 15 phút."
      : "Sai mật khẩu. Kiểm tra lại nhé.");
  }
  await qRun(ctx.env,
    "UPDATE accounts SET fail_count=0,locked_until=0,last_seen_at=? WHERE id=?",
    Date.now(), account.id);
  return authOk(ctx, account);
}

async function requireAdmin(ctx, args) {
  const token = vStr(args, "token", 0, 200);
  const me = await accountFromToken(ctx, token);
  return me && me.role === "admin" ? me : null;
}


// ---------- HTTP entry ----------
// SUA 4.9 (APK khong ket noi duoc server de bat dau Google): client trong
// APK chay file://, fetch cross-origin toi domain bi chan vi server khong
// co CORS va OPTIONS tra 405. Chi cho phep origin cua chinh game + "null"
// (file:// trong WebView). Xac thuc bang token trong body, khong dung
// cookie, nen khong bat Access-Control-Allow-Credentials. Webhook SePay
// server-server khong cap CORS.
const CORS_ORIGINS = new Set([
  "null",
  "https://botanical-warfare.online",
  "https://www.botanical-warfare.online",
]);
const corsHeaders = (request) => {
  const origin = request?.headers?.get("origin");
  if (!origin || !CORS_ORIGINS.has(origin)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "POST, GET, OPTIONS",
    "access-control-allow-headers": "content-type, x-request-id",
    "access-control-max-age": "86400",
    "vary": "Origin",
  };
};
const json = (data, status = 200, request = null) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-frame-options": "SAMEORIGIN",
      "referrer-policy": "strict-origin-when-cross-origin",
      ...corsHeaders(request),
    },
  });

async function readBodyLimited(request, limit = 1_000_000) {
  const text = await request.text();
  if (text.length > limit) return null;
  return text;
}

async function handleAction(request, env) {
  const raw = await readBodyLimited(request);
  if (raw === null) return json({ error: "Dữ liệu gửi lên quá lớn." }, 413, request);
  let payload;
  try { payload = JSON.parse(raw); }
  catch { return json({ error: "Dữ liệu gửi lên không hợp lệ." }, 400, request); }
  const name = typeof payload?.action === "string" ? payload.action : "";
  const handler = Actions[name];
  if (!handler) return json({ error: `Không có thao tác "${name}".` }, 404, request);
  const args = payload.args && typeof payload.args === "object" ? payload.args : {};
  const ctx = { env, ip: request.headers.get("cf-connecting-ip") ?? "unknown" };
  try {
    const result = await handler(ctx, args);
    // Hợp đồng cũ: trả cả data lẫn result (client 4.0/4.1 đọc một trong hai).
    return json({ data: result, result }, 200, request);
  } catch (e) {
    if (e instanceof BadRequest) return json({ error: e.message }, 400, request);
    console.error("[Botanical Warfare] action lỗi:", name, e);
    return json({ error: "Server gặp sự cố, thử lại sau ít phút." }, 500, request);
  }
}

async function hmacSha256Hex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return toHex(sig);
}

async function handleSepayWebhook(request, env) {
  const raw = await readBodyLimited(request);
  if (raw === null) return json({ success: false }, 413);
  const secret = env.SEPAY_WEBHOOK_SECRET;
  if (!secret) return json({ success: false, message: "webhook secret not configured" }, 503);
  const sig = request.headers.get("x-sepay-signature") ?? "";
  const ts = request.headers.get("x-sepay-timestamp") ?? "";
  const expected = "sha256=" + (await hmacSha256Hex(secret, `${ts}.${raw}`));
  const okSig = safeEqual(sig, expected);
  if (!okSig || Math.abs(Date.now() / 1000 - Number(ts)) > 300)
    return json({ success: false, message: "invalid signature" }, 401);
  let body;
  try { body = JSON.parse(raw); }
  catch { return json({ success: false }, 400); }
  try {
    const ctx = { env, ip: request.headers.get("cf-connecting-ip") ?? "unknown" };
    const r = await Actions.sepayWebhook(ctx, {
      secret, id: body.id, content: body.content, description: body.description,
      transferAmount: body.transferAmount, transferType: body.transferType,
      referenceCode: body.referenceCode,
    });
    return json({ success: !!r.ok, ...r }, r.ok ? 200 : 400);
  } catch (e) {
    if (e instanceof BadRequest) return json({ success: false, message: e.message }, 400);
    console.error("[Botanical Warfare] sepay webhook lỗi:", e);
    return json({ success: false }, 500);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.hostname === "www.botanical-warfare.online") {
      url.hostname = "botanical-warfare.online";
      return Response.redirect(url.toString(), 301);
    }
    if (request.method === "OPTIONS" &&
        (url.pathname === "/api/actions" || url.pathname === "/actions" ||
         url.pathname === "/api/health"))
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    if (url.pathname === "/api/health") {
      let dbOk = false;
      try {
        dbOk = !!(await env.DB.prepare("SELECT 1 AS ok").first());
      } catch { dbOk = false; }
      return json({
        ok: dbOk, service: "botanical-warfare", version: SERVER_VERSION,
        db: dbOk ? "ok" : "error", time: Date.now(),
      }, dbOk ? 200 : 500, request);
    }
    if (url.pathname === "/api/sepay-webhook") {
      if (request.method !== "POST") return json({ success: false }, 405);
      return handleSepayWebhook(request, env);
    }
    if (url.pathname === "/api/actions" || url.pathname === "/actions") {
      if (request.method !== "POST") return json({ error: "Chỉ nhận POST." }, 405, request);
      return handleAction(request, env);
    }
    if (url.pathname.startsWith("/api/"))
      return json({ error: "Không tìm thấy API." }, 404);
    // Game tĩnh 4.0 qua Workers Static Assets (SPA fallback cấu hình trong wrangler.jsonc).
    // SUA 4.2 (xanh man): assets upload qua API khong co content-type,
    // trinh duyet chan module JS/CSS theo strict MIME -> body xanh #12291b.
    // Worker chay truoc moi route va gan content-type theo duoi file.
    const res = await env.ASSETS.fetch(request);
    // SUA 4.3 (Google 400): APK chay file:// nen window.location.origin
    // thanh file:// -> redirect_uri=file:/// bi Google chan invalid_request.
    // Co dinh redirect_uri ve domain chinh da dang ky trong Google Console.
    if (url.pathname.endsWith("/assets/index-pyw8gsdt.js") && res.ok) {
      const js = (await res.text()).replace(
        'D.searchParams.set("redirect_uri",window.location.origin+"/")',
        'D.searchParams.set("redirect_uri","https://botanical-warfare.online/")');
      return new Response(js, { status: 200, headers: {
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "no-cache",
        "x-content-type-options": "nosniff" } });
    }
    // SUA 4.8 (Google van loi): nonce/secret chi luu localStorage theo
    // origin; quay ve khac origin (www->apex) hoac app bi giet tien trinh
    // khi o Chrome thi mat phien -> "khong khop may nay". State mang theo
    // nonce.secret mot lan, server doi chieu hash + han 10 phut.
    if (url.pathname.endsWith("/assets/index-dj7t6pfw.js") && res.ok) {
      const js = (await res.text())
        .replace('if(t||e&&(o==="app"||o==="web"))return{idToken:t,state:o,error:e}',
          'if(t||e&&(o.startsWith("app")||o.startsWith("web")))return{idToken:t,state:o,error:e}')
        .replace('if(W.state==="app"&&!eP()){let On="botanicalwarfare://auth#id_token="+encodeURIComponent(W.idToken)+"&state=app"',
          'if(W.state.startsWith("app")&&!eP()){let On="botanicalwarfare://auth#id_token="+encodeURIComponent(W.idToken)+"&state="+encodeURIComponent(W.state)')
        .replace('nn={};try{nn=JSON.parse(localStorage.getItem(W_)??"{}"),localStorage.removeItem(W_)}catch{}',
          'nn={};try{nn=JSON.parse(localStorage.getItem(W_)??"{}"),localStorage.removeItem(W_)}catch{}try{let sp=String(W.state||"").split(".");if(sp.length===3&&sp[1]&&sp[2]&&(!nn.nonce||nn.nonce!==sp[1]))nn={nonce:sp[1],secret:sp[2],ts:Date.now()}}catch{}')
        .replace('D.searchParams.set("state",eP()?"app":"web")',
          'D.searchParams.set("state",(eP()?"app":"web")+"."+m+"."+c)');
      return new Response(js, { status: 200, headers: {
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "no-cache",
        "x-content-type-options": "nosniff" } });
    }
    // Pha cache immutable cua bundle cu: index.html tro JS kem ?v=48.
    if ((url.pathname === "/" || url.pathname.endsWith(".html")) && res.ok) {
      const html = (await res.text()).replaceAll(
        "assets/index-dj7t6pfw.js", "assets/index-dj7t6pfw.js?v=48");
      return new Response(html, { status: 200, headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-cache, must-revalidate",
        "x-content-type-options": "nosniff" } });
    }
    const headers = new Headers(res.headers);
    if (!headers.get("content-type")) {
      const MIME = {
        ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
        ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
        ".json": "application/json", ".webp": "image/webp", ".png": "image/png",
        ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
        ".svg": "image/svg+xml", ".ico": "image/x-icon", ".mp4": "video/mp4",
        ".webm": "video/webm", ".ogg": "audio/ogg", ".mp3": "audio/mpeg",
        ".wav": "audio/wav", ".woff": "font/woff", ".woff2": "font/woff2",
        ".ttf": "font/ttf", ".txt": "text/plain; charset=utf-8",
      };
      const ext = url.pathname.slice(url.pathname.lastIndexOf(".")).toLowerCase();
      headers.set("content-type", MIME[ext] || "text/html; charset=utf-8");
    }
    headers.set("x-content-type-options", "nosniff");
    headers.set("referrer-policy", "strict-origin-when-cross-origin");
    // Cache: HTML khong cache de nguoi choi nhan ban moi ngay;
    // asset co hash trong ten file thi cache dai immutable.
    if ((headers.get("content-type") ?? "").includes("text/html") || url.pathname === "/")
      headers.set("cache-control", "no-cache, must-revalidate");
    else if (/-[a-z0-9]{8}\.(js|css|webp|png|jpg|mp4|webm|ogg|mp3|woff2)$/.test(url.pathname))
      headers.set("cache-control", "public, max-age=31536000, immutable");
    else
      headers.set("cache-control", "public, max-age=0, must-revalidate");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  },
};
