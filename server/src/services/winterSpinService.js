const crypto = require("crypto");
const { Op } = require("sequelize");
const winterCampaignEmailService = require("./winterCampaignEmailService");
const winterCampaigns = require("./winterCampaigns");
const {
  sequelize,
  WinterSpinEntry,
  WinterSpinWeeklyStock,
  WinterSpinToken,
  WinterCampaignSetting,
} = require("../models");

/** Shared secret for trusted server-to-server token issue calls. */
const ISSUE_API_KEY = process.env.WINTER_SPIN_API_KEY || "";
/** Token lifetime in hours (default 72h). */
const TOKEN_TTL_HOURS = Number(process.env.WINTER_SPIN_TOKEN_TTL_HOURS || 72);
/** Public site base for issued redirect URLs. */
const PUBLIC_BASE_URL = (
  process.env.WINTER_SPIN_PUBLIC_BASE_URL ||
  process.env.CLIENT_URL ||
  "http://localhost:3030"
).replace(/\/$/, "");

/**
 * Refex Winter Campaign prize inventory (Asia/Kolkata).
 *
 * Weekly gifts reset each Monday:
 *   ₹2,000 × 3, ₹5,000 × 3.
 * Longer gifts are not weekly:
 *   ₹7,000 × 1 every 10 days, ₹10,000 × 1 every 15 days.
 * Every other spin is an independent coin flip between Better Luck Next Time
 * and participation in the weekly bumper draw. There is no fixed count
 * for either of those.
 */
const PRIZES = [
  {
    code: "better_luck",
    label: "Better Luck Next Time",
    shortLabel: "Better Luck Next Time",
    isWin: false,
    weeklyCap: null,
  },
  {
    code: "win_2000",
    label: "Gift worth up to ₹2,000",
    shortLabel: "Gift up to ₹2,000",
    isWin: true,
    weeklyCap: 3,
  },
  {
    code: "win_5000",
    label: "Gift worth up to ₹5,000",
    shortLabel: "Gift up to ₹5,000",
    isWin: true,
    weeklyCap: 3,
  },
  {
    code: "win_7000",
    label: "Gift worth up to ₹7,000",
    shortLabel: "Gift up to ₹7,000",
    isWin: true,
    weeklyCap: null,
    intervalDays: 10,
  },
  {
    code: "win_10000",
    label: "Gift worth up to ₹10,000",
    shortLabel: "Gift up to ₹10,000",
    isWin: true,
    weeklyCap: null,
    intervalDays: 15,
  },
  {
    code: "bumper",
    label: "Participation in weekly bumper draw",
    shortLabel: "Participation in weekly bumper draw",
    isWin: true,
    weeklyCap: null,
  },
];

const PRIZE_BY_CODE = Object.fromEntries(PRIZES.map((p) => [p.code, p]));

/**
 * Opening estimate of spins per day, used only until this week has a real sample.
 * After that, the week's own pace spreads the gift prizes across the days left.
 * The live value is stored in winter_campaign_settings and can be changed in the Prizes tab.
 */
const EST_SPINS_PER_DAY = Number(process.env.WINTER_SPIN_EST_SPINS_PER_DAY || 50);
const PACE_SAMPLE_SPINS = 8;
const CAPPED_PRIZE_CODES = PRIZES.filter((prize) => prize.weeklyCap != null).map((prize) => prize.code);
const INTERVAL_PRIZES = PRIZES.filter((prize) => prize.intervalDays);
const configCache = {};

function prizesFor(campaign) {
  return winterCampaigns.applyPrizeLabels(PRIZES, campaign);
}

function prizeByCode(code, campaign = "pune") {
  return prizesFor(campaign).find((prize) => prize.code === code) || null;
}

function builtinCaps() {
  const caps = {};
  PRIZES.forEach((prize) => {
    if (prize.weeklyCap != null) caps[prize.code] = prize.weeklyCap;
  });
  return caps;
}

function fallbackConfig() {
  return {
    startDate: process.env.WINTER_SPIN_START_DATE || "2026-11-09",
    endDate: process.env.WINTER_SPIN_END_DATE || "2027-01-15",
    estSpinsPerDay: Math.max(1, EST_SPINS_PER_DAY || 50),
    defaultCaps: builtinCaps(),
  };
}

function isRealIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return false;
  const [year, month, day] = String(value).split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function parseCaps(raw) {
  const base = builtinCaps();
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      parsed = null;
    }
  }
  if (!parsed || typeof parsed !== "object") return base;
  const caps = { ...base };
  Object.keys(base).forEach((code) => {
    const count = Number(parsed[code]);
    if (Number.isInteger(count) && count >= 0 && count <= 500) caps[code] = count;
  });
  return caps;
}

function rowToConfig(row) {
  return {
    startDate: row.start_date,
    endDate: row.end_date,
    estSpinsPerDay: Math.max(1, Number(row.est_spins_per_day) || 50),
    defaultCaps: parseCaps(row.default_caps),
  };
}

async function getCampaignConfig(campaign = "pune") {
  const place = winterCampaigns.key(campaign);
  if (configCache[place]) return configCache[place];
  const fallback = fallbackConfig();
  try {
    const row = await winterCampaigns.ensureSettings(WinterCampaignSetting, place);
    if (await migrateLegacyGiftRules(row, place)) {
      await row.reload();
    }
    configCache[place] = rowToConfig(row);
  } catch (error) {
    return fallback;
  }
  return configCache[place];
}

function readStoredCaps(raw) {
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (error) {
    return null;
  }
}

async function migrateLegacyGiftRules(row, campaign = "pune") {
  const stored = readStoredCaps(row.default_caps);
  const legacy =
    stored &&
    Number(stored.win_2000) === 2 &&
    Number(stored.win_5000) === 2 &&
    Number(stored.win_7000) === 1 &&
    Number(stored.win_10000) === 1;
  if (stored && !legacy) return false;

  await row.update({
    default_caps: JSON.stringify(builtinCaps()),
    updated_at: new Date(),
  });
  await WinterSpinWeeklyStock.update(
    { cap: 3 },
    {
      where: {
        campaign: winterCampaigns.key(campaign),
        week_key: getWeekKey(),
        prize_code: ["win_2000", "win_5000"],
        cap: 2,
      },
    }
  );
  return true;
}

function clearCampaignConfigCache(campaign) {
  if (campaign) delete configCache[winterCampaigns.key(campaign)];
  else Object.keys(configCache).forEach((place) => delete configCache[place]);
}

function getIstParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = Object.fromEntries(
    fmt.formatToParts(date).map((p) => [p.type, p.value])
  );
  return parts;
}

/** Monday-start week key in Asia/Kolkata, e.g. 2026-11-03 */
function getWeekKey(date = new Date()) {
  const parts = getIstParts(date);
  const y = Number(parts.year);
  const m = Number(parts.month);
  const d = Number(parts.day);
  const utcNoon = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const weekdayMap = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  const weekday = weekdayMap[parts.weekday] || 1;
  const monday = new Date(utcNoon);
  monday.setUTCDate(utcNoon.getUTCDate() - (weekday - 1));
  const yy = monday.getUTCFullYear();
  const mm = String(monday.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(monday.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

function getIstDateString(date = new Date()) {
  const parts = getIstParts(date);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

async function isCampaignActive(date = new Date(), campaign = "pune") {
  const config = await getCampaignConfig(campaign);
  return getIstDateString(date) <= config.endDate;
}

function normalizePhone(raw) {
  if (raw == null) return "";
  // Keep the country code. The public form stores dial code + national number.
  return String(raw).replace(/\D/g, "").slice(0, 15);
}

function isValidPhone(digits) {
  if (!/^\d{7,15}$/.test(digits)) return false;
  // New Indian entries are 91 plus a 10-digit mobile. A 10-digit value that
  // happens to start with 91 is an older national number, not a country code.
  if (digits.startsWith("91") && digits.length !== 10) {
    return /^91[6-9]\d{9}$/.test(digits);
  }
  return true;
}

function normalizeName(raw) {
  return String(raw || "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 120);
}

function normalizeToken(raw) {
  const value = String(raw || "").trim();
  if (!value) return null;
  return value.slice(0, 255);
}

function campaignClosedMessage() {
  return "The Refex Winter Carnival contest is over.";
}

function mapEntry(entry) {
  if (!entry) return null;
  const prize = prizeByCode(entry.prize_code, entry.campaign);
  return {
    prizeCode: entry.prize_code,
    prizeLabel: prize ? prize.label : entry.prize_label,
    isWin: entry.is_win,
    weekKey: entry.week_key,
    spunAt: entry.spun_at,
  };
}

async function openSpinSession(token, campaign = "pune") {
  const cleanToken = normalizeToken(token);
  if (!cleanToken) {
    return { ok: false, status: 403, message: "Access denied." };
  }

  const record = await WinterSpinToken.findOne({ where: { token: cleanToken } });
  if (!record) {
    return { ok: false, status: 403, message: "Access denied." };
  }
  if (winterCampaigns.key(record.campaign || "pune") !== winterCampaigns.key(campaign)) {
    return { ok: false, status: 403, message: "Access denied." };
  }
  if (record.expires_at && new Date(record.expires_at).getTime() < Date.now()) {
    return { ok: false, status: 403, message: "Access denied. This spin session has expired." };
  }

  return {
    ok: true,
    cleanName: normalizeName(record.name),
    cleanPhone: record.phone,
    cleanToken: record.token,
    campaign: winterCampaigns.key(record.campaign || "pune"),
  };
}

function cryptoWeightedPick(items) {
  const total = items.reduce((sum, item) => sum + item.weight, 0);
  if (total <= 0) return null;
  const roll = crypto.randomInt(0, total);
  let cursor = 0;
  for (const item of items) {
    cursor += item.weight;
    if (roll < cursor) return item;
  }
  return items[items.length - 1];
}

/** Mon=1 … Sun=7 in Asia/Kolkata */
function getIstWeekdayNumber(date = new Date()) {
  const weekdayMap = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  return weekdayMap[getIstParts(date).weekday] || 1;
}

/** Days left in the IST week including today (1–7). */
function getRemainingDaysInWeek(date = new Date()) {
  return 8 - getIstWeekdayNumber(date);
}

/**
 * Spins still expected after this one. Sunday (or the last day) returns 0 so
 * any cash still in stock is awarded before the week ends. A brand-new week
 * uses the daily estimate; once eight people have spun, the week's own rate
 * takes over and a quiet week still gives out the weekly gifts that are left.
 */
function expectedFutureSpins(spinsSoFar, date = new Date(), estSpinsPerDay = EST_SPINS_PER_DAY) {
  const futureDays = Math.max(0, getRemainingDaysInWeek(date) - 1);
  if (futureDays === 0) return 0;

  const prior = Math.max(1, Number(estSpinsPerDay) || EST_SPINS_PER_DAY);
  if (spinsSoFar < PACE_SAMPLE_SPINS) return futureDays * prior;

  const observed = spinsSoFar / Math.max(1, getIstWeekdayNumber(date));
  return futureDays * Math.max(1, observed);
}

/** True when this spin should take one of the week's remaining cash slots. */
function shouldAwardCash(remainingSlots, spinsSoFar, date = new Date(), estSpinsPerDay = EST_SPINS_PER_DAY) {
  if (remainingSlots <= 0) return false;
  const horizon = expectedFutureSpins(spinsSoFar, date, estSpinsPerDay) + 1;
  const probability = Math.min(1, remainingSlots / horizon);
  const scale = 1_000_000;
  const threshold = Math.floor(probability * scale);
  return crypto.randomInt(0, scale) < threshold;
}

function pickOpenOutcome(campaign = "pune") {
  return crypto.randomInt(0, 2) === 0
    ? prizeByCode("better_luck", campaign)
    : prizeByCode("bumper", campaign);
}

async function ensureWeeklyStock(weekKey, transaction, campaign = "pune") {
  const place = winterCampaigns.key(campaign);
  const config = await getCampaignConfig(place);
  const capped = PRIZES.filter((prize) => prize.weeklyCap != null);
  for (const prize of capped) {
    await WinterSpinWeeklyStock.findOrCreate({
      where: { campaign: place, week_key: weekKey, prize_code: prize.code },
      defaults: {
        campaign: place,
        week_key: weekKey,
        prize_code: prize.code,
        cap: config.defaultCaps[prize.code] ?? prize.weeklyCap,
        used: 0,
      },
      transaction,
    });
  }
}

async function consumeWeeklyStock(weekKey, prizeCode, transaction, campaign = "pune") {
  const prize = prizeByCode(prizeCode, campaign);
  if (!prize || prize.weeklyCap == null) return true;

  const [, meta] = await sequelize.query(
    `UPDATE winter_spin_weekly_stock
     SET used = used + 1
     WHERE campaign = :campaign
       AND week_key = :weekKey
       AND prize_code = :prizeCode
       AND used < cap`,
    {
      replacements: { campaign: winterCampaigns.key(campaign), weekKey, prizeCode },
      transaction,
    }
  );
  return (meta?.affectedRows || 0) > 0;
}

function daysBetweenIso(earlier, later) {
  const [y1, m1, d1] = earlier.split("-").map(Number);
  const [y2, m2, d2] = later.split("-").map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

/**
 * A longer gift can be given once the previous one is intervalDays old.
 * It is then spread across the next interval, and the last day awards it
 * to the next spin so the gap does not run long.
 */
function intervalWindow(lastIso, todayIso, intervalDays, campaignStart) {
  const windowStart = lastIso ? addIsoDays(lastIso, intervalDays) : campaignStart;
  if (!windowStart || todayIso < windowStart) {
    return { eligible: false, nextDate: windowStart || todayIso };
  }
  const into = Math.max(0, daysBetweenIso(windowStart, todayIso));
  return {
    eligible: true,
    nextDate: null,
    daysLeftIncludingToday: Math.max(1, intervalDays - into),
  };
}

function shouldAwardInterval(daysLeftIncludingToday, estSpinsPerDay) {
  const futureDays = Math.max(0, daysLeftIncludingToday - 1);
  if (futureDays === 0) return true;
  const horizon = futureDays * Math.max(1, Number(estSpinsPerDay) || EST_SPINS_PER_DAY) + 1;
  const scale = 1_000_000;
  const threshold = Math.floor((1 / horizon) * scale);
  return crypto.randomInt(0, scale) < threshold;
}

async function lockIntervalAwardDate(prize, transaction, campaign = "pune") {
  const place = winterCampaigns.key(campaign);
  const [row] = await WinterSpinWeeklyStock.findOrCreate({
    where: { campaign: place, week_key: "interval", prize_code: prize.code },
    defaults: { campaign: place, week_key: "interval", prize_code: prize.code, cap: 1, used: 0 },
    transaction,
  });
  await row.reload({ transaction, lock: transaction.LOCK.UPDATE });
  const latest = await WinterSpinEntry.findOne({
    where: { campaign: place, prize_code: prize.code },
    order: [["spun_at", "DESC"]],
    transaction,
  });
  return latest?.spun_at ? getIstDateString(new Date(latest.spun_at)) : null;
}

async function pickSecurePrize(weekKey, transaction, campaign = "pune") {
  const place = winterCampaigns.key(campaign);
  await ensureWeeklyStock(weekKey, transaction, place);

  const stocks = await WinterSpinWeeklyStock.findAll({
    where: { campaign: place, week_key: weekKey },
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  const config = await getCampaignConfig(place);
  const today = getIstDateString();
  const spinsSoFar = await WinterSpinEntry.count({
    where: { campaign: place, week_key: weekKey },
    transaction,
  });

  const dueIntervals = [];
  const openIntervals = [];
  for (const prize of INTERVAL_PRIZES) {
    const labeled = prizeByCode(prize.code, place);
    const lastIso = await lockIntervalAwardDate(prize, transaction, place);
    const window = intervalWindow(lastIso, today, prize.intervalDays, config.startDate);
    if (!window.eligible) continue;
    if (window.daysLeftIncludingToday <= 1) dueIntervals.push(labeled);
    else openIntervals.push({ prize: labeled, daysLeft: window.daysLeftIncludingToday });
  }
  if (dueIntervals.length) {
    return dueIntervals[crypto.randomInt(0, dueIntervals.length)];
  }

  let cashChoices = stocks
    .map((row) => ({
      prize: prizeByCode(row.prize_code, place),
      weight: Number(row.cap) - Number(row.used),
    }))
    .filter((row) => row.prize && row.prize.weeklyCap != null && row.weight > 0);

  const remainingSlots = cashChoices.reduce((sum, row) => sum + row.weight, 0);
  let weeklyPick = null;
  if (shouldAwardCash(remainingSlots, spinsSoFar, new Date(), config.estSpinsPerDay)) {
    weeklyPick = cryptoWeightedPick(cashChoices);
  }

  const intervalHits = openIntervals
    .filter((item) => shouldAwardInterval(item.daysLeft, config.estSpinsPerDay))
    .map((item) => item.prize);

  if (intervalHits.length) {
    return intervalHits[crypto.randomInt(0, intervalHits.length)];
  }

  if (weeklyPick?.prize) {
    const chosen = new Set();
    while (cashChoices.length) {
      const picked = weeklyPick.prize && !chosen.has(weeklyPick.prize.code)
        ? weeklyPick
        : cryptoWeightedPick(cashChoices);
      weeklyPick = null;
      if (!picked?.prize) break;
      chosen.add(picked.prize.code);
      const ok = await consumeWeeklyStock(weekKey, picked.prize.code, transaction, place);
      if (ok) return picked.prize;
      cashChoices = cashChoices.filter((row) => row.prize.code !== picked.prize.code);
    }
  }

  return pickOpenOutcome(place);
}

/**
 * Only server-issued tokens are valid. Random query strings are rejected.
 */
async function assertValidIssuedToken({ token, phone, name, forSpin = false }) {
  const cleanToken = normalizeToken(token);
  const cleanPhone = normalizePhone(phone);
  const cleanName = normalizeName(name);

  if (!cleanToken) {
    return { ok: false, status: 403, message: "Access denied. A valid token is required." };
  }
  if (!isValidPhone(cleanPhone)) {
    return { ok: false, status: 400, message: "A valid mobile number is required." };
  }
  if (!cleanName || cleanName.length < 2) {
    return { ok: false, status: 400, message: "Name is required." };
  }

  const record = await WinterSpinToken.findOne({ where: { token: cleanToken } });
  if (!record) {
    return {
      ok: false,
      status: 403,
      message: "Access denied. Invalid or unknown token.",
    };
  }

  if (record.phone !== cleanPhone) {
    return {
      ok: false,
      status: 403,
      message: "Access denied. Token does not match this phone number.",
    };
  }

  // Name must match what was registered with the token
  if (normalizeName(record.name).toLowerCase() !== cleanName.toLowerCase()) {
    return {
      ok: false,
      status: 403,
      message: "Access denied. Token does not match this name.",
    };
  }

  if (record.expires_at && new Date(record.expires_at).getTime() < Date.now()) {
    return {
      ok: false,
      status: 403,
      message: "Access denied. This spin link has expired.",
    };
  }

  if (forSpin && record.used_at) {
    // Spin may still return existing entry for this phone; flag for caller
    return {
      ok: true,
      tokenRecord: record,
      tokenAlreadyUsed: true,
      cleanName,
      cleanPhone,
      cleanToken,
    };
  }

  return {
    ok: true,
    tokenRecord: record,
    tokenAlreadyUsed: Boolean(record.used_at),
    cleanName,
    cleanPhone,
    cleanToken,
  };
}

function isIssueApiKeyValid(providedKey) {
  if (!ISSUE_API_KEY) return false;
  const a = Buffer.from(String(providedKey || "").trim());
  const b = Buffer.from(String(ISSUE_API_KEY).trim());
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function buildSpinPath(name, phone, token) {
  return `/winter-carnival/spin?name=${encodeURIComponent(name)}&phone=${encodeURIComponent(
    phone
  )}&token=${encodeURIComponent(token)}`;
}

function spinScopeFor(phone, outlet, campaign = "pune") {
  const cleanOutlet = String(outlet || "").trim();
  const identity = cleanOutlet ? `${phone}::${cleanOutlet}` : phone;
  return `${winterCampaigns.key(campaign)}::${identity}`;
}

function tokenResult(record, reused) {
  const spinPath = buildSpinPath(record.name, record.phone, record.token);
  return {
    ok: true,
    reused,
    token: record.token,
    name: record.name,
    phone: record.phone,
    expiresAt: record.expires_at,
    spinPath,
    spinUrl: `${PUBLIC_BASE_URL}${spinPath}`,
  };
}

async function findScopedEntry(access, transaction, lock) {
  const record = access.tokenRecord || {};
  const submissionId = record.submission_id || null;
  const outlet = String(record.outlet || "").trim();
  const options = {};
  if (transaction) {
    options.transaction = transaction;
    if (lock) options.lock = transaction.LOCK.UPDATE;
  }

  if (submissionId) {
    const bySubmission = await WinterSpinEntry.findOne({
      where: { submission_id: submissionId },
      ...options,
    });
    if (bySubmission) return bySubmission;
  }

  if (access.cleanToken) {
    const byToken = await WinterSpinEntry.findOne({
      where: { token: access.cleanToken },
      ...options,
    });
    if (byToken) return byToken;
  }

  if (outlet) {
    return WinterSpinEntry.findOne({
      where: { phone: access.cleanPhone, outlet },
      ...options,
    });
  }

  return WinterSpinEntry.findOne({
    where: { phone: access.cleanPhone, outlet: { [Op.is]: null } },
    ...options,
  });
}

/**
 * Create or reuse a spin token. Used by our public campaign form.
 * A submission id keeps the spin tied to that outlet entry.
 */
async function mintSpinAccess({ name, phone, outlet, submissionId, campaign = "pune" }) {
  const place = winterCampaigns.key(campaign);
  const cleanName = normalizeName(name);
  const cleanPhone = normalizePhone(phone);

  if (!cleanName || cleanName.length < 2) {
    return { ok: false, status: 400, message: "Name is required." };
  }
  if (!isValidPhone(cleanPhone)) {
    return {
      ok: false,
      status: 400,
      message: "A valid mobile number is required.",
    };
  }
  if (!(await isCampaignActive(new Date(), place))) {
    return {
      ok: false,
      status: 403,
      message: campaignClosedMessage(),
    };
  }

  const cleanOutlet = String(outlet || "").trim() || null;

  if (submissionId) {
    const existing = await WinterSpinToken.findOne({
      where: { submission_id: submissionId },
      order: [["id", "DESC"]],
    });
    if (existing) {
      const expired = existing.expires_at && new Date(existing.expires_at).getTime() <= Date.now();
      if (existing.used_at && expired) {
        existing.expires_at = new Date(Date.now() + Math.max(1, TOKEN_TTL_HOURS) * 60 * 60 * 1000);
        await existing.update({ expires_at: existing.expires_at });
      }
      if (!expired || existing.used_at) return tokenResult(existing, true);
    }
  } else {
    const existing = await WinterSpinToken.findOne({
      where: {
        campaign: place,
        phone: cleanPhone,
        used_at: null,
        submission_id: { [Op.is]: null },
      },
      order: [["id", "DESC"]],
    });
    if (
      existing &&
      (!existing.expires_at || new Date(existing.expires_at).getTime() > Date.now())
    ) {
      return tokenResult(existing, true);
    }
  }

  const token = crypto.randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + Math.max(1, TOKEN_TTL_HOURS) * 60 * 60 * 1000);

  await WinterSpinToken.create({
    token,
    name: cleanName,
    phone: cleanPhone,
    campaign: place,
    outlet: cleanOutlet,
    submission_id: submissionId || null,
    created_at: new Date(),
    expires_at: expiresAt,
    used_at: null,
  });

  return tokenResult({ name: cleanName, phone: cleanPhone, token, expires_at: expiresAt }, false);
}

/**
 * Trusted server-to-server issue. The public form uses mintSpinAccess directly.
 */
async function getSessionStatus(token, campaign = "pune") {
  const session = await openSpinSession(token, campaign);
  if (!session.ok) return { ok: false, status: session.status, error: session.message };
  return getStatus({
    phone: session.cleanPhone,
    name: session.cleanName,
    token: session.cleanToken,
  });
}

async function spinSession({ token, ip, userAgent, campaign = "pune" }) {
  const session = await openSpinSession(token, campaign);
  if (!session.ok) return { ok: false, status: session.status, message: session.message };
  return spinOnce({
    name: session.cleanName,
    phone: session.cleanPhone,
    token: session.cleanToken,
    ip,
    userAgent,
  });
}

async function issueSpinToken({ name, phone, apiKey }) {
  if (!ISSUE_API_KEY) {
    return {
      ok: false,
      status: 503,
      message: "Token issuing is not configured (WINTER_SPIN_API_KEY).",
    };
  }
  if (!isIssueApiKeyValid(apiKey)) {
    return { ok: false, status: 401, message: "Unauthorized." };
  }
  return mintSpinAccess({ name, phone });
}

async function getStatus({ phone, name, token }) {
  const access = await assertValidIssuedToken({
    token,
    phone,
    name,
    forSpin: false,
  });
  if (!access.ok) {
    return { ok: false, status: access.status, error: access.message };
  }

  const entry = await findScopedEntry(access);
  const place = winterCampaigns.key(access.tokenRecord?.campaign || "pune");
  const weekKey = getWeekKey();
  const config = await getCampaignConfig(place);
  const campaignActive = getIstDateString() <= config.endDate;

  return {
    ok: true,
    campaignActive,
    campaignStart: config.startDate,
    campaignEnd: config.endDate,
    weekKey,
    alreadySpun: Boolean(entry),
    entry: mapEntry(entry),
    segments: prizesFor(place).map((p) => ({
      code: p.code,
      label: p.shortLabel,
      isWin: p.isWin,
    })),
  };
}

async function spinOnce({ name, phone, token, ip, userAgent }) {
  const access = await assertValidIssuedToken({
    token,
    phone,
    name,
    forSpin: true,
  });
  if (!access.ok) {
    return { ok: false, status: access.status, message: access.message };
  }

  const { cleanName, cleanPhone, cleanToken } = access;
  const place = winterCampaigns.key(access.tokenRecord?.campaign || "pune");

  if (!(await isCampaignActive(new Date(), place))) {
    return {
      ok: false,
      status: 403,
      message: campaignClosedMessage(),
    };
  }

  const weekKey = getWeekKey();

  try {
    const result = await sequelize.transaction(async (transaction) => {
      const existing = await findScopedEntry(access, transaction, true);

      if (existing) {
        return {
          alreadySpun: true,
          entry: existing,
        };
      }

      // Lock token row so the same link cannot be raced
      const lockedToken = await WinterSpinToken.findOne({
        where: { token: cleanToken },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!lockedToken || lockedToken.phone !== cleanPhone) {
        throw Object.assign(new Error("Invalid token"), { status: 403 });
      }
      if (lockedToken.used_at) {
        const usedEntry = await findScopedEntry(
          { ...access, tokenRecord: lockedToken },
          transaction,
          true
        );
        if (usedEntry) {
          return { alreadySpun: true, entry: usedEntry };
        }
      }

      const prize = await pickSecurePrize(weekKey, transaction, place);
      const outlet = String(lockedToken.outlet || "").trim() || null;

      const entry = await WinterSpinEntry.create(
        {
          name: cleanName,
          phone: cleanPhone,
          campaign: place,
          outlet,
          submission_id: lockedToken.submission_id || null,
          spin_scope: spinScopeFor(cleanPhone, outlet, place),
          token: cleanToken,
          prize_code: prize.code,
          prize_label: prize.label,
          is_win: prize.isWin,
          week_key: weekKey,
          spun_at: new Date(),
          user_agent: userAgent ? String(userAgent).slice(0, 512) : null,
          ip_address: ip ? String(ip).slice(0, 64) : null,
        },
        { transaction }
      );

      await lockedToken.update({ used_at: new Date() }, { transaction });

      return { alreadySpun: false, entry, prize };
    });

    if (!result.alreadySpun && result.entry) {
      try {
        await winterCampaignEmailService.sendSpinThankYou(result.entry);
      } catch (mailError) {
        console.error("Winter campaign thank-you email failed:", mailError.message);
      }
    }

    return {
      ok: true,
      alreadySpun: result.alreadySpun,
      weekKey,
      entry: mapEntry(result.entry),
    };
  } catch (error) {
    if (error.status === 403) {
      return { ok: false, status: 403, message: "Access denied. Invalid token." };
    }
    if (error.name === "SequelizeUniqueConstraintError") {
      const entry = await findScopedEntry(access);
      if (entry) {
        return {
          ok: true,
          alreadySpun: true,
          weekKey,
          entry: mapEntry(entry),
        };
      }
    }
    throw error;
  }
}

function addIsoDays(iso, days) {
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  const yy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

function formatShortDate(iso) {
  const [year, month, day] = iso.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

function formatOrdinalDate(iso) {
  const [year, month, day] = iso.split("-").map(Number);
  const monthName = new Date(Date.UTC(year, month - 1, day)).toLocaleString("en-GB", {
    month: "long",
    timeZone: "UTC",
  });
  const mod100 = day % 100;
  const suffix = mod100 >= 11 && mod100 <= 13 ? "th" : { 1: "st", 2: "nd", 3: "rd" }[day % 10] || "th";
  return `${day}${suffix} ${monthName} ${year}`;
}

function resolveWeekKey(input) {
  if (!input) return getWeekKey();
  if (!isRealIsoDate(input)) return null;
  const [year, month, day] = String(input).split("-").map(Number);
  return getWeekKey(new Date(Date.UTC(year, month - 1, day, 6, 30, 0)));
}

function readWholeCount(value, label) {
  const count = Number(value);
  if (!Number.isInteger(count) || count < 0 || count > 500) {
    return { ok: false, message: `${label} must be a whole number from 0 to 500.` };
  }
  return { ok: true, value: count };
}

async function buildSpinDesk(weekKey, campaign = "pune") {
  const place = winterCampaigns.key(campaign);
  const config = await getCampaignConfig(place);
  const currentWeek = getWeekKey();
  const stocks = await WinterSpinWeeklyStock.findAll({ where: { campaign: place, week_key: weekKey } });
  const stockByCode = Object.fromEntries(stocks.map((row) => [row.prize_code, row]));
  const awardedRows = await WinterSpinEntry.findAll({
    attributes: ["prize_code", [sequelize.fn("COUNT", sequelize.col("id")), "total"]],
    where: { campaign: place, week_key: weekKey },
    group: ["prize_code"],
    raw: true,
  });
  const awardedByCode = Object.fromEntries(
    awardedRows.map((row) => [row.prize_code, Number(row.total) || 0])
  );
  const intervalCodes = INTERVAL_PRIZES.map((prize) => prize.code);
  const intervalAwards = intervalCodes.length
    ? await WinterSpinEntry.findAll({
        where: { campaign: place, prize_code: intervalCodes },
        attributes: ["prize_code", "spun_at"],
        order: [["spun_at", "DESC"]],
      })
    : [];
  const lastAwardByCode = {};
  intervalAwards.forEach((row) => {
    if (!lastAwardByCode[row.prize_code] && row.spun_at) {
      lastAwardByCode[row.prize_code] = getIstDateString(new Date(row.spun_at));
    }
  });
  const today = getIstDateString();
  const weekEnd = addIsoDays(weekKey, 6);

  return {
    currentWeek,
    weekKey,
    weekLabel: `${formatShortDate(weekKey)} – ${formatShortDate(weekEnd)}`,
    isCurrentWeek: weekKey === currentWeek,
    startDate: config.startDate,
    endDate: config.endDate,
    startLabel: formatOrdinalDate(config.startDate),
    endLabel: formatOrdinalDate(config.endDate),
    estSpinsPerDay: config.estSpinsPerDay,
    campaignActive: getIstDateString() <= config.endDate,
    defaultCaps: config.defaultCaps,
    campaign: place,
    prizes: prizesFor(place).map((prize) => {
      const awarded = awardedByCode[prize.code] || 0;
      if (prize.intervalDays) {
        const window = intervalWindow(
          lastAwardByCode[prize.code] || null,
          today,
          prize.intervalDays,
          config.startDate
        );
        return {
          code: prize.code,
          label: prize.label,
          limited: false,
          interval: true,
          intervalDays: prize.intervalDays,
          rule: `1 every ${prize.intervalDays} days`,
          cap: null,
          used: awarded,
          remaining: null,
          available: window.eligible,
          nextDate: window.nextDate,
          nextLabel: window.nextDate ? formatShortDate(window.nextDate) : null,
        };
      }
      if (prize.weeklyCap == null) {
        return {
          code: prize.code,
          label: prize.label,
          limited: false,
          cap: null,
          used: awarded,
          remaining: null,
        };
      }
      const stock = stockByCode[prize.code];
      const cap = stock ? Number(stock.cap) : Number(config.defaultCaps[prize.code] ?? prize.weeklyCap);
      const used = stock ? Number(stock.used) : 0;
      return {
        code: prize.code,
        label: prize.label,
        limited: true,
        cap,
        used,
        remaining: Math.max(0, cap - used),
        stored: Boolean(stock),
      };
    }),
  };
}

async function getSpinDesk(weekInput, campaign = "pune") {
  const weekKey = resolveWeekKey(weekInput);
  if (!weekKey) return { ok: false, status: 400, message: "Choose a valid week." };
  return { ok: true, desk: await buildSpinDesk(weekKey, campaign) };
}

async function getCampaignPeriod(campaign = "pune") {
  const config = await getCampaignConfig(campaign);
  return {
    startDate: config.startDate,
    endDate: config.endDate,
    startLabel: formatOrdinalDate(config.startDate),
    endLabel: formatOrdinalDate(config.endDate),
    campaignActive: getIstDateString() <= config.endDate,
  };
}

async function saveCampaignSettings(body, campaign = "pune") {
  const startDate = String(body.startDate || "").trim();
  const endDate = String(body.endDate || "").trim();
  if (!isRealIsoDate(startDate) || !isRealIsoDate(endDate)) {
    return { ok: false, status: 400, message: "Enter a valid start date and end date." };
  }
  if (startDate > endDate) {
    return { ok: false, status: 400, message: "The end date must be on or after the start date." };
  }
  const pace = readWholeCount(body.estSpinsPerDay, "Expected spins per day");
  if (!pace.ok) return { ok: false, status: 400, message: pace.message };
  if (pace.value < 1) {
    return { ok: false, status: 400, message: "Expected spins per day must be at least 1." };
  }

  const caps = {};
  const place = winterCampaigns.key(campaign);
  for (const code of CAPPED_PRIZE_CODES) {
    const prize = prizeByCode(code, place);
    const count = readWholeCount(body.defaultCaps?.[code], prize.shortLabel);
    if (!count.ok) return { ok: false, status: 400, message: count.message };
    caps[code] = count.value;
  }

  const payload = {
    start_date: startDate,
    end_date: endDate,
    est_spins_per_day: pace.value,
    default_caps: JSON.stringify(caps),
    updated_at: new Date(),
  };
  const existing = await winterCampaigns.ensureSettings(WinterCampaignSetting, place);
  await existing.update(payload);
  clearCampaignConfigCache(place);
  const weekKey = resolveWeekKey(body.weekKey) || getWeekKey();
  return { ok: true, message: "Contest settings saved.", desk: await buildSpinDesk(weekKey, place) };
}

async function saveWeekStock({ weekKey: weekInput, caps }, campaign = "pune") {
  const place = winterCampaigns.key(campaign);
  const weekKey = resolveWeekKey(weekInput);
  if (!weekKey) return { ok: false, status: 400, message: "Choose a valid week." };

  const existing = await WinterSpinWeeklyStock.findAll({
    where: { campaign: place, week_key: weekKey },
  });
  const byCode = Object.fromEntries(existing.map((row) => [row.prize_code, row]));
  const nextCaps = {};
  for (const code of CAPPED_PRIZE_CODES) {
    const prize = prizeByCode(code, place);
    const count = readWholeCount(caps?.[code], prize.shortLabel);
    if (!count.ok) return { ok: false, status: 400, message: count.message };
    const used = byCode[code] ? Number(byCode[code].used) : 0;
    if (count.value < used) {
      return {
        ok: false,
        status: 400,
        message: `${prize.shortLabel} has already been given ${used} time${used === 1 ? "" : "s"} this week. The count cannot be lower than that.`,
      };
    }
    nextCaps[code] = count.value;
  }

  await sequelize.transaction(async (transaction) => {
    for (const code of CAPPED_PRIZE_CODES) {
      const row = byCode[code];
      if (row) {
        await row.update({ cap: nextCaps[code] }, { transaction });
      } else {
        await WinterSpinWeeklyStock.create(
          { campaign: place, week_key: weekKey, prize_code: code, cap: nextCaps[code], used: 0 },
          { transaction }
        );
      }
    }
  });

  return { ok: true, message: "This week's prize counts are saved.", desk: await buildSpinDesk(weekKey, place) };
}

module.exports = {
  PRIZES,
  PRIZE_BY_CODE,
  getWeekKey,
  isCampaignActive,
  getCampaignPeriod,
  getSpinDesk,
  saveCampaignSettings,
  saveWeekStock,
  normalizePhone,
  isValidPhone,
  normalizeName,
  spinScopeFor,
  getStatus,
  getStatusByPhone: getStatus,
  mintSpinAccess,
  issueSpinToken,
  getSessionStatus,
  spinSession,
  spinOnce,
};
