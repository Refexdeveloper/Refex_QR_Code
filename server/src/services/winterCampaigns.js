function key(value) {
  return String(value || "").trim().toLowerCase() === "srinagar" ? "srinagar" : "pune";
}

function settingsId(campaign) {
  return key(campaign) === "srinagar" ? 2 : 1;
}

function spinPath(campaign) {
  return key(campaign) === "srinagar" ? "/srinagar-carnival/spin" : "/winter-carnival/spin";
}

function cookieName(campaign) {
  return key(campaign) === "srinagar" ? "refex_spin_srinagar" : "refex_spin";
}

function airportName(campaign) {
  return key(campaign) === "srinagar" ? "Srinagar Airport" : "Pune Airport";
}

function applyPrizeLabels(prizes, campaign) {
  if (key(campaign) !== "srinagar") return prizes;
  return prizes.map((prize) => {
    if (prize.code === "win_7000") {
      return { ...prize, label: "2nd Bumper Prize: ₹15,000", shortLabel: "₹15,000" };
    }
    if (prize.code === "win_10000") {
      return { ...prize, label: "1st Bumper Prize: ₹25,000", shortLabel: "₹25,000" };
    }
    return prize;
  });
}

async function ensureSettings(WinterCampaignSetting, campaign) {
  const id = settingsId(campaign);
  let row = await WinterCampaignSetting.findByPk(id);
  if (row) return row;
  const source = id === 2 ? await WinterCampaignSetting.findByPk(1) : null;
  row = await WinterCampaignSetting.create({
    id,
    start_date: source?.start_date || process.env.WINTER_SPIN_START_DATE || "2026-11-09",
    end_date: source?.end_date || process.env.WINTER_SPIN_END_DATE || "2027-01-15",
    est_spins_per_day: Math.max(
      1,
      Number(source?.est_spins_per_day || process.env.WINTER_SPIN_EST_SPINS_PER_DAY || 50)
    ),
    default_caps: source?.default_caps || JSON.stringify({ win_2000: 3, win_5000: 3 }),
    form_copy: null,
    updated_at: new Date(),
  });
  return row;
}

module.exports = {
  key,
  settingsId,
  spinPath,
  cookieName,
  airportName,
  applyPrizeLabels,
  ensureSettings,
};
