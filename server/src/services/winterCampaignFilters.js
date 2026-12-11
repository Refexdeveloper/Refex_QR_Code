const { Op } = require("sequelize");
const { sequelize, WinterCampaignSubmission, WinterSpinEntry } = require("../models");
const winterCampaigns = require("./winterCampaigns");
const { PRIZES } = require("./winterSpinService");

const TEXT_OPERATORS = new Set(["contains", "equals", "not_equals", "starts_with", "ends_with"]);
const DATE_OPERATORS = new Set(["equals", "after", "before"]);

const ENTRY_FIELDS = {
  name: { type: "text", column: "name" },
  email: { type: "text", column: "email" },
  phone: { type: "text", column: "phone" },
  outlet: { type: "text", column: "outlet" },
  invoice_value: { type: "amount", column: "invoice_value" },
  prize: { type: "prize" },
  created_at: { type: "date", column: "created_at" },
};

const WINNER_FIELDS = {
  name: { type: "text", column: "name" },
  email: { type: "submission", column: "email" },
  phone: { type: "text", column: "phone" },
  outlet: { type: "submission", column: "outlet" },
  invoice_value: { type: "submissionAmount", column: "invoice_value" },
  prize: { type: "prizeEntry" },
  spun_at: { type: "date", column: "spun_at" },
};

function escapeLike(value) {
  return String(value).replace(/[%_\\]/g, "\\$&");
}

function buildTextCondition(operator, value) {
  const safe = escapeLike(value);
  switch (operator) {
    case "equals":
      return value;
    case "not_equals":
      return { [Op.ne]: value };
    case "starts_with":
      return { [Op.like]: `${safe}%` };
    case "ends_with":
      return { [Op.like]: `%${safe}` };
    case "contains":
    default:
      return { [Op.like]: `%${safe}%` };
  }
}

function buildDateCondition(operator, value) {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  if (operator === "after") return { [Op.gt]: parsed };
  if (operator === "before") return { [Op.lt]: parsed };
  const start = new Date(parsed);
  start.setHours(0, 0, 0, 0);
  const end = new Date(parsed);
  end.setHours(23, 59, 59, 999);
  return { [Op.between]: [start, end] };
}

function amountClause(column, operator, value) {
  const cleaned = String(value).replace(/[₹,\s]/g, "");
  const numeric = Number(cleaned);
  if (operator === "equals" || operator === "not_equals") {
    if (!Number.isFinite(numeric)) {
      return { error: "Enter a number for the invoice value." };
    }
    return {
      where: { [column]: operator === "equals" ? numeric : { [Op.ne]: numeric } },
    };
  }
  if (!TEXT_OPERATORS.has(operator)) {
    return { error: "Invalid filter operator" };
  }
  return {
    where: {
      [Op.and]: [
        sequelize.where(sequelize.cast(sequelize.col(column), "CHAR"), buildTextCondition(operator, cleaned)),
      ],
    },
  };
}

function noMatch() {
  return { id: { [Op.in]: [0] } };
}

function textMatches(operator, haystack, needle) {
  const left = String(haystack || "").toLowerCase();
  const right = String(needle || "").toLowerCase();
  if (operator === "equals") return left === right;
  if (operator === "starts_with") return left.startsWith(right);
  if (operator === "ends_with") return left.endsWith(right);
  return left.includes(right);
}

function prizeMatch(operator, value, campaign) {
  const codes = winterCampaigns
    .applyPrizeLabels(PRIZES, campaign)
    .filter((prize) => textMatches(operator, prize.label, value))
    .map((prize) => prize.code);
  const parts = [{ prize_label: buildTextCondition(operator, value) }];
  if (codes.length) parts.push({ prize_code: { [Op.in]: codes } });
  return { [Op.or]: parts };
}

async function prizeWhere(operator, value, campaign) {
  if (!TEXT_OPERATORS.has(operator)) return { error: "Invalid filter operator" };
  const rows = await WinterSpinEntry.findAll({
    attributes: ["submission_id"],
    where: {
      campaign,
      ...prizeMatch(operator === "not_equals" ? "equals" : operator, value, campaign),
      submission_id: { [Op.not]: null },
    },
  });
  const ids = [...new Set(rows.map((row) => row.submission_id))];
  if (operator === "not_equals") {
    if (!ids.length) return { where: null };
    return { where: { id: { [Op.notIn]: ids } } };
  }
  if (!ids.length) return { where: noMatch() };
  return { where: { id: { [Op.in]: ids } } };
}

async function submissionWhere(column, operator, value, campaign, amount) {
  if (!TEXT_OPERATORS.has(operator)) return { error: "Invalid filter operator" };
  const lookupOperator = operator === "not_equals" ? "equals" : operator;
  const clause = amount
    ? amountClause(column, lookupOperator, value)
    : { where: { [column]: buildTextCondition(lookupOperator, value) } };
  if (clause.error) return clause;

  const rows = await WinterCampaignSubmission.findAll({
    attributes: ["id"],
    where: { campaign, ...clause.where },
  });
  const ids = rows.map((row) => row.id);
  if (operator === "not_equals") {
    if (!ids.length) return { where: null };
    return {
      where: {
        [Op.or]: [{ submission_id: { [Op.notIn]: ids } }, { submission_id: { [Op.is]: null } }],
      },
    };
  }
  if (!ids.length) return { where: { submission_id: { [Op.in]: [0] } } };
  return { where: { submission_id: { [Op.in]: ids } } };
}

async function buildCampaignFilter(kind, query) {
  const field = String(query.filterField || "").trim();
  const operator = String(query.filterOperator || "").trim();
  const value = String(query.filterValue ?? "").trim();
  if (!field && !value) return { where: null };
  if (!field) return { error: "Filter column is required" };
  if (!value) return { error: "Filter value is required" };

  const fields = kind === "winners" ? WINNER_FIELDS : ENTRY_FIELDS;
  const config = fields[field];
  if (!config) return { error: "Invalid filter column" };
  const campaign = winterCampaigns.key(query.campaign);

  if (config.type === "text") {
    if (!TEXT_OPERATORS.has(operator)) return { error: "Invalid filter operator" };
    return { where: { [config.column]: buildTextCondition(operator, value) } };
  }

  if (config.type === "date") {
    if (!DATE_OPERATORS.has(operator)) return { error: "Invalid filter operator" };
    const dateCondition = buildDateCondition(operator, value);
    if (!dateCondition) return { error: "Enter a valid date." };
    return { where: { [config.column]: dateCondition } };
  }

  if (config.type === "amount") {
    const clause = amountClause(config.column, operator, value);
    if (clause.error) return clause;
    return { where: clause.where };
  }

  if (config.type === "prize") {
    return prizeWhere(operator, value, campaign);
  }

  if (config.type === "prizeEntry") {
    if (!TEXT_OPERATORS.has(operator)) return { error: "Invalid filter operator" };
    const match = prizeMatch(operator === "not_equals" ? "equals" : operator, value, campaign);
    if (operator === "not_equals") return { where: { [Op.not]: match } };
    return { where: match };
  }

  if (config.type === "submission") {
    return submissionWhere(config.column, operator, value, campaign, false);
  }

  if (config.type === "submissionAmount") {
    return submissionWhere(config.column, operator, value, campaign, true);
  }

  return { error: "Invalid filter column" };
}

module.exports = { buildCampaignFilter };
