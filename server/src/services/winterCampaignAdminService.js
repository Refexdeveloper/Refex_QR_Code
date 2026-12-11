const fs = require("fs");
const path = require("path");
const XLSX = require("xlsx");
const { Op } = require("sequelize");
const {
  sequelize,
  WinterCampaignSubmission,
  WinterCampaignBill,
  WinterSpinEntry,
  WinterSpinToken,
} = require("../models");
const winterSpinService = require("./winterSpinService");
const winterCampaigns = require("./winterCampaigns");
const { buildCampaignFilter } = require("./winterCampaignFilters");

const BILLS_DIR = path.join(__dirname, "..", "..", "uploads", "winter-campaign");

function normalizeEmail(raw) {
  return String(raw || "").trim().toLowerCase();
}

function isValidName(name) {
  return /^[\p{L}][\p{L}\s.'-]{1,119}$/u.test(name);
}

function isValidEmail(email) {
  return email.length <= 180 && /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email);
}

function paging(query) {
  const page = Math.max(parseInt(query.page || "1", 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(query.limit || "10", 10) || 10, 1), 50);
  return { page, limit, offset: (page - 1) * limit };
}

function searchWhere(search, fields) {
  const term = String(search || "").trim();
  if (!term) return undefined;
  return {
    [Op.or]: fields.map((field) => ({ [field]: { [Op.like]: `%${term}%` } })),
  };
}

function mapBill(bill) {
  return {
    id: bill.id,
    originalName: bill.original_name,
    mimeType: bill.mime_type,
    sizeBytes: bill.size_bytes,
    kind: bill.kind || "invoice",
  };
}

function prizeLabelFor(entry) {
  const catalog = winterCampaigns
    .applyPrizeLabels(winterSpinService.PRIZES, entry.campaign)
    .find((prize) => prize.code === entry.prize_code);
  return catalog ? catalog.label : entry.prize_label;
}

function entryForSubmission(submission, entries) {
  return (
    entries.find((entry) => entry.submission_id === submission.id) ||
    entries.find((entry) => submission.token && entry.token && entry.token === submission.token) ||
    entries.find(
      (entry) =>
        entry.outlet &&
        entry.phone === submission.phone &&
        entry.outlet === submission.outlet &&
        winterCampaigns.key(entry.campaign) === winterCampaigns.key(submission.campaign)
    ) ||
    null
  );
}

function submissionForEntry(entry, submissions) {
  const samePhone = submissions.filter((row) => row.phone === entry.phone);
  return (
    submissions.find((row) => entry.submission_id && row.id === entry.submission_id) ||
    submissions.find((row) => entry.token && row.token && row.token === entry.token) ||
    submissions.find(
      (row) =>
        entry.outlet &&
        row.phone === entry.phone &&
        row.outlet === entry.outlet &&
        winterCampaigns.key(row.campaign) === winterCampaigns.key(entry.campaign)
    ) ||
    (samePhone.length === 1 ? samePhone[0] : null)
  );
}

async function loadEntriesForSubmissions(rows) {
  const ids = rows.map((row) => row.id);
  const tokens = rows.map((row) => row.token).filter(Boolean);
  const phones = [...new Set(rows.map((row) => row.phone))];
  const or = [];
  if (ids.length) or.push({ submission_id: ids });
  if (tokens.length) or.push({ token: tokens });
  if (phones.length) or.push({ phone: phones });
  if (!or.length) return [];
  return WinterSpinEntry.findAll({ where: { [Op.or]: or } });
}

async function loadSubmissionsForEntries(entries) {
  const ids = entries.map((entry) => entry.submission_id).filter(Boolean);
  const tokens = entries.map((entry) => entry.token).filter(Boolean);
  const phones = [...new Set(entries.map((entry) => entry.phone))];
  const or = [];
  if (ids.length) or.push({ id: ids });
  if (tokens.length) or.push({ token: tokens });
  if (phones.length) or.push({ phone: phones });
  if (!or.length) return [];
  return WinterCampaignSubmission.findAll({
    where: { [Op.or]: or },
    attributes: ["id", "phone", "email", "token", "outlet", "invoice_value", "address", "created_at"],
    include: [
      {
        model: WinterCampaignBill,
        as: "bills",
        attributes: ["id", "original_name", "mime_type", "size_bytes", "kind"],
      },
    ],
  });
}

function mapPrize(entry) {
  if (!entry) return null;
  return {
    id: entry.id,
    prizeCode: entry.prize_code,
    prizeLabel: prizeLabelFor(entry),
    isWin: entry.is_win,
    spunAt: entry.spun_at,
  };
}

async function listWhere(kind, query) {
  const filter = await buildCampaignFilter(kind, query);
  if (filter.error) {
    const error = new Error(filter.error);
    error.status = 400;
    throw error;
  }
  const searchFields =
    kind === "winners" ? ["name", "phone", "prize_label"] : ["name", "email", "phone", "outlet"];
  const clauses = [searchWhere(query.search, searchFields), filter.where].filter(Boolean);
  const where = { campaign: winterCampaigns.key(query.campaign) };
  if (kind === "winners") where.is_win = true;
  if (clauses.length) where[Op.and] = clauses;
  return where;
}

async function listSubmissions(query) {
  const { page, limit, offset } = paging(query);
  const where = await listWhere("entries", query);
  const { rows, count } = await WinterCampaignSubmission.findAndCountAll({
    where,
    include: [
      {
        model: WinterCampaignBill,
        as: "bills",
        attributes: ["id", "original_name", "mime_type", "size_bytes", "kind"],
      },
    ],
    order: [["created_at", "DESC"]],
    limit,
    offset,
    distinct: true,
  });

  const entries = await loadEntriesForSubmissions(rows);

  return {
    page,
    limit,
    total: count,
    totalPage: Math.max(Math.ceil(count / limit), 1),
    records: rows.map((row) => ({
      id: row.id,
      name: row.name,
      email: row.email,
      phone: row.phone,
      address: row.address || "",
      outlet: row.outlet || "",
      invoiceValue: row.invoice_value == null ? null : Number(row.invoice_value),
      consent: row.consent,
      createdAt: row.created_at,
      bills: (row.bills || []).map(mapBill),
      prize: mapPrize(entryForSubmission(row, entries)),
    })),
  };
}

async function listWinners(query) {
  const { page, limit, offset } = paging(query);
  const where = await listWhere("winners", query);
  const { rows, count } = await WinterSpinEntry.findAndCountAll({
    where,
    order: [["spun_at", "DESC"]],
    limit,
    offset,
  });
  const submissions = await loadSubmissionsForEntries(rows);

  return {
    page,
    limit,
    total: count,
    totalPage: Math.max(Math.ceil(count / limit), 1),
    records: rows.map((row) => {
      const submission = submissionForEntry(row, submissions);
      return {
        id: row.id,
        name: row.name,
        email: submission?.email || "",
        phone: row.phone,
        outlet: submission?.outlet || "",
        invoiceValue: submission?.invoice_value == null ? null : Number(submission.invoice_value),
        address: submission?.address || "",
        createdAt: submission?.created_at || null,
        bills: (submission?.bills || []).map(mapBill),
        prizeCode: row.prize_code,
        prizeLabel: prizeLabelFor(row),
        prize: { prizeLabel: prizeLabelFor(row), isWin: true },
        weekKey: row.week_key,
        spunAt: row.spun_at,
      };
    }),
  };
}

function formatExportWhen(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function exportPhone(value) {
  const digits = String(value || "");
  if (!digits) return "";
  return digits.length > 10 ? `+${digits}` : digits;
}

function sheetFrom(headers, rows) {
  const data = [headers, ...rows.map((row) => headers.map((key) => row[key] ?? ""))];
  const sheet = XLSX.utils.aoa_to_sheet(data);
  sheet["!cols"] = headers.map((header) => ({
    wch: Math.min(48, Math.max(header.length + 2, 18)),
  }));
  return sheet;
}

async function buildExport(query) {
  const entryQuery = query.scope === "winners" ? { ...query, filterField: "", filterOperator: "", filterValue: "" } : query;
  const winnerQuery = query.scope === "entries" ? { ...query, filterField: "", filterOperator: "", filterValue: "" } : query;
  const submissions = await WinterCampaignSubmission.findAll({
    where: await listWhere("entries", entryQuery),
    include: [{ model: WinterCampaignBill, as: "bills", attributes: ["original_name", "kind"] }],
    order: [["created_at", "DESC"]],
  });
  const spinEntries = await loadEntriesForSubmissions(submissions);

  const entryRows = submissions.map((row) => {
    const prize = entryForSubmission(row, spinEntries);
    return {
      Name: row.name,
      Email: row.email,
      Phone: exportPhone(row.phone),
      Address: row.address || "",
      Outlet: row.outlet || "",
      "Invoice value": row.invoice_value == null ? "" : Number(row.invoice_value),
      Submitted: formatExportWhen(row.created_at),
      Prize: prize ? prizeLabelFor(prize) : "Not spun",
      Winner: prize?.is_win ? "Yes" : "No",
      Bills: (row.bills || [])
        .filter((bill) => bill.kind !== "boarding_pass")
        .map((bill) => bill.original_name)
        .filter(Boolean)
        .join(", "),
      "Boarding pass": (row.bills || [])
        .filter((bill) => bill.kind === "boarding_pass")
        .map((bill) => bill.original_name)
        .filter(Boolean)
        .join(", "),
    };
  });

  const winners = await WinterSpinEntry.findAll({
    where: await listWhere("winners", winnerQuery),
    order: [["spun_at", "DESC"]],
  });
  const winnerSubmissions = await loadSubmissionsForEntries(winners);
  const winnerRows = winners.map((row) => {
    const submission = submissionForEntry(row, winnerSubmissions);
    return {
    Name: row.name,
    Email: submission?.email || "",
    Phone: exportPhone(row.phone),
    Prize: prizeLabelFor(row),
    Week: row.week_key,
    Won: formatExportWhen(row.spun_at),
  };
  });

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    workbook,
    sheetFrom(
      ["Name", "Email", "Phone", "Address", "Outlet", "Invoice value", "Submitted", "Prize", "Winner", "Bills", "Boarding pass"],
      entryRows
    ),
    "Entries"
  );
  XLSX.utils.book_append_sheet(
    workbook,
    sheetFrom(["Name", "Email", "Phone", "Prize", "Week", "Won"], winnerRows),
    "Winners"
  );
  return XLSX.write(workbook, { bookType: "xlsx", type: "buffer" });
}

async function billFile(id) {
  const bill = await WinterCampaignBill.findByPk(id);
  if (!bill) return { ok: false, status: 404, message: "Bill not found." };
  const root = path.resolve(BILLS_DIR);
  const filePath = path.resolve(root, path.basename(bill.stored_name));
  if (!filePath.startsWith(`${root}${path.sep}`) || !fs.existsSync(filePath)) {
    return { ok: false, status: 404, message: "Bill file is missing." };
  }
  return {
    ok: true,
    filePath,
    mimeType: bill.mime_type || "application/octet-stream",
    originalName: bill.original_name,
  };
}

async function updateSubmission(id, { name, email, phone }) {
  const submission = await WinterCampaignSubmission.findByPk(id);
  if (!submission) return { ok: false, status: 404, message: "Entry not found." };

  const cleanName = winterSpinService.normalizeName(name);
  const cleanEmail = normalizeEmail(email);
  const cleanPhone = winterSpinService.normalizePhone(phone);

  if (!isValidName(cleanName)) {
    return { ok: false, status: 400, message: "Enter a valid name." };
  }
  if (!isValidEmail(cleanEmail)) {
    return { ok: false, status: 400, message: "Enter a valid email address." };
  }
  if (!winterSpinService.isValidPhone(cleanPhone)) {
    return { ok: false, status: 400, message: "Enter a valid mobile number." };
  }

  const clash = await WinterCampaignSubmission.findOne({
    where: {
      id: { [Op.ne]: submission.id },
      campaign: winterCampaigns.key(submission.campaign),
      outlet: submission.outlet || { [Op.is]: null },
      [Op.or]: [{ email: cleanEmail }, { phone: cleanPhone }],
    },
  });
  if (clash) {
    return {
      ok: false,
      status: 409,
      message: "Another entry for this outlet already uses this email or mobile number.",
    };
  }

  const previousPhone = submission.phone;
  const previousScope = winterSpinService.spinScopeFor(previousPhone, submission.outlet, submission.campaign);
  const nextScope = winterSpinService.spinScopeFor(cleanPhone, submission.outlet, submission.campaign);
  const tokenMatch = submission.token ? [{ token: submission.token }] : [];
  try {
    await sequelize.transaction(async (transaction) => {
      await submission.update(
        { name: cleanName, email: cleanEmail, phone: cleanPhone },
        { transaction }
      );
      await WinterSpinToken.update(
        { name: cleanName, phone: cleanPhone },
        {
          where: { [Op.or]: [{ submission_id: submission.id }, ...tokenMatch] },
          transaction,
        }
      );
      await WinterSpinEntry.update(
        { name: cleanName, phone: cleanPhone, spin_scope: nextScope },
        {
          where: {
            [Op.or]: [{ submission_id: submission.id }, ...tokenMatch, { spin_scope: previousScope }],
          },
          transaction,
        }
      );
    });
  } catch (error) {
    if (error.name === "SequelizeUniqueConstraintError") {
      return {
        ok: false,
        status: 409,
        message: "Another entry for this outlet already uses this email or mobile number.",
      };
    }
    throw error;
  }

  return { ok: true, message: "Entry updated." };
}

function removeBillFiles(bills) {
  (bills || []).forEach((bill) => {
    const root = path.resolve(BILLS_DIR);
    const filePath = path.resolve(root, path.basename(bill.stored_name || ""));
    if (filePath.startsWith(`${root}${path.sep}`)) {
      fs.unlink(filePath, () => {});
    }
  });
}

async function deleteSubmission(id) {
  const submission = await WinterCampaignSubmission.findByPk(id, {
    include: [{ model: WinterCampaignBill, as: "bills" }],
  });
  if (!submission) return { ok: false, status: 404, message: "Entry not found." };

  const bills = submission.bills || [];
  const scope = winterSpinService.spinScopeFor(submission.phone, submission.outlet, submission.campaign);
  const tokenMatch = submission.token ? [{ token: submission.token }] : [];
  await sequelize.transaction(async (transaction) => {
    await WinterCampaignBill.destroy({ where: { submission_id: submission.id }, transaction });
    await WinterSpinToken.destroy({
      where: { [Op.or]: [{ submission_id: submission.id }, ...tokenMatch] },
      transaction,
    });
    await WinterSpinEntry.destroy({
      where: {
        [Op.or]: [{ submission_id: submission.id }, ...tokenMatch, { spin_scope: scope }],
      },
      transaction,
    });
    await submission.destroy({ transaction });
  });
  removeBillFiles(bills);
  return { ok: true, message: "Entry removed." };
}

async function deleteWinner(id) {
  const entry = await WinterSpinEntry.findByPk(id);
  if (!entry || !entry.is_win) return { ok: false, status: 404, message: "Winner not found." };
  await entry.destroy();
  return { ok: true, message: "Winner removed." };
}

module.exports = {
  listSubmissions,
  listWinners,
  buildExport,
  billFile,
  updateSubmission,
  deleteSubmission,
  deleteWinner,
};
