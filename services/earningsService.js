const { withTransaction } = require('../config/db');
const { nextCode, reserveCodes } = require('../utils/codes');
const { writeAuditLog, createNotification } = require('../utils/audit');
const { AppError } = require('../middleware/error');
const { VehicleAdAssignment, PartnerEarning, PartnerPayout, Partner, serialize } = require('../model');

function toDateOnly(isoOrDate) {
  if (!isoOrDate) return null;
  if (isoOrDate instanceof Date) return isoOrDate.toISOString().slice(0, 10);
  return String(isoOrDate).slice(0, 10);
}

function enumerateDates(startDateStr, endDateStr) {
  const dates = [];
  const start = new Date(`${startDateStr}T00:00:00Z`);
  const end = new Date(`${endDateStr}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
    return dates;
  }
  const cur = new Date(start);
  while (cur <= end) {
    dates.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return dates;
}

async function syncAssignmentEarnings(assignmentId, targetDateStr = null, actor = null, session = null) {
  const assignment = await VehicleAdAssignment.findById(assignmentId).session(session || null);
  if (!assignment) {
    throw new AppError(404, 'Assignment not found');
  }

  const todayStr = targetDateStr || new Date().toISOString().slice(0, 10);
  const startDate = toDateOnly(assignment.start_at);
  const plannedEnd = toDateOnly(assignment.planned_end_at);
  const actualEnd = assignment.actual_end_at ? toDateOnly(assignment.actual_end_at) : null;

  let effectiveEnd = todayStr;
  if (plannedEnd && plannedEnd < effectiveEnd) effectiveEnd = plannedEnd;
  if (actualEnd && actualEnd < effectiveEnd) effectiveEnd = actualEnd;

  if (assignment.status !== 'ACTIVE' && !actualEnd) {
    return { accrued_days: 0, added_amount: 0 };
  }

  const allDates = enumerateDates(startDate, effectiveEnd);
  if (allDates.length === 0) {
    return { accrued_days: 0, added_amount: 0 };
  }

  const existingRows = await PartnerEarning.find({
    assignment_id: assignment._id,
    entry_type: 'DAILY_ACCRUAL'
  }).select('earning_date').session(session || null).lean();
  const existingSet = new Set(existingRows.map((r) => r.earning_date));

  const missingDates = allDates.filter((d) => !existingSet.has(d));
  if (missingDates.length === 0) {
    return { accrued_days: 0, added_amount: 0 };
  }

  const codes = await reserveCodes('partner_earnings', 'ERN', missingDates.length, 5, session);
  let addedDays = 0;
  let addedAmount = 0;
  const docsToInsert = [];

  missingDates.forEach((d, idx) => {
    let eligibleDay = 1;
    let amount = Number(assignment.partner_daily_rate);

    if (assignment.earning_policy === 'PRORATED_HOURS' && actualEnd && d === actualEnd && assignment.actual_end_at) {
      const endDt = new Date(assignment.actual_end_at);
      const hours = Math.max(1, endDt.getUTCHours() + endDt.getUTCMinutes() / 60);
      if (hours < 24) {
        eligibleDay = Number((hours / 24).toFixed(2));
        amount = Number((assignment.partner_daily_rate * eligibleDay).toFixed(2));
      }
    }

    docsToInsert.push({
      earning_code: codes[idx],
      partner_id: assignment.partner_id,
      vehicle_id: assignment.vehicle_id,
      assignment_id: assignment._id,
      entry_type: 'DAILY_ACCRUAL',
      earning_date: d,
      eligible_days: eligibleDay,
      rate_applied: assignment.partner_daily_rate,
      amount,
      policy_note: `Policy: ${assignment.earning_policy} @ ₹${assignment.partner_daily_rate}/day`,
      created_by: actor ? (actor._id || actor.id) : null
    });
    addedDays += eligibleDay;
    addedAmount += amount;
  });

  if (docsToInsert.length > 0) {
    await PartnerEarning.insertMany(docsToInsert, session ? { session } : {});
    assignment.last_accrued_date = allDates[allDates.length - 1];
    await assignment.save(session ? { session } : {});
  }

  return {
    accrued_days: Number(addedDays.toFixed(2)),
    added_amount: Number(addedAmount.toFixed(2))
  };
}

async function getPartnerEarningsSummary(partnerId) {
  const rows = await PartnerEarning.find({ partner_id: partnerId }).lean();
  const monthPrefix = new Date().toISOString().slice(0, 7);

  let grossEarned = 0;
  let pendingAmount = 0;
  let paidAmount = 0;
  let totalEligibleDays = 0;
  let monthlyEarned = 0;

  for (const r of rows) {
    const signed = r.entry_type === 'DEDUCTION' ? -Number(r.amount) : Number(r.amount);
    grossEarned += signed;
    if (r.payout_status === 'PENDING') pendingAmount += signed;
    if (r.payout_status === 'PAID') paidAmount += signed;
    if (r.entry_type === 'DAILY_ACCRUAL') totalEligibleDays += Number(r.eligible_days || 0);
    if (String(r.earning_date || '').startsWith(monthPrefix)) monthlyEarned += signed;
  }

  return {
    gross_earned: Number(grossEarned.toFixed(2)),
    pending_amount: Number(pendingAmount.toFixed(2)),
    paid_amount: Number(paidAmount.toFixed(2)),
    total_eligible_days: Number(totalEligibleDays.toFixed(2)),
    monthly_earned: Number(monthlyEarned.toFixed(2))
  };
}

async function addEarningAdjustment({ assignmentId, entryType, amount, policyNote, actor }) {
  if (!['ADJUSTMENT', 'BONUS', 'DEDUCTION'].includes(entryType)) {
    throw new AppError(400, 'entry_type must be ADJUSTMENT, BONUS, or DEDUCTION');
  }
  const numAmount = Number(amount);
  if (!Number.isFinite(numAmount) || numAmount === 0) {
    throw new AppError(400, 'Adjustment amount must be a non-zero number');
  }
  if (!policyNote || !String(policyNote).trim()) {
    throw new AppError(400, 'Policy note / reason is required for financial adjustments');
  }

  const assignment = await VehicleAdAssignment.findById(assignmentId).lean();
  if (!assignment) {
    throw new AppError(404, 'Assignment not found');
  }

  const code = await nextCode('partner_earnings', 'ERN', 5);
  const today = new Date().toISOString().slice(0, 10);

  const created = await PartnerEarning.create({
    earning_code: code,
    partner_id: assignment.partner_id,
    vehicle_id: assignment.vehicle_id,
    assignment_id: assignment._id,
    entry_type: entryType,
    earning_date: today,
    eligible_days: 0,
    rate_applied: 0,
    amount: Math.abs(numAmount),
    policy_note: policyNote.trim(),
    created_by: actor._id || actor.id
  });

  const out = serialize(created);
  await writeAuditLog({
    actor,
    action: 'PARTNER_EARNING_ADJUSTMENT',
    entityType: 'partner_earnings',
    entityId: out.id,
    after: out
  });

  return out;
}

async function createPartnerPayout({ partnerId, earningIds = [], paymentMethod, transactionReference, paidAt, batchLabel, notes, actor }) {
  if (!paymentMethod || !transactionReference) {
    throw new AppError(400, 'payment_method and transaction_reference are required');
  }

  const partner = await Partner.findById(partnerId).lean();
  if (!partner) {
    throw new AppError(404, 'Partner not found');
  }

  return withTransaction(async (session) => {
    const query = { partner_id: partner._id, payout_status: 'PENDING' };
    if (Array.isArray(earningIds) && earningIds.length > 0) {
      query._id = { $in: earningIds };
    }

    const pendingRows = await PartnerEarning.find(query).session(session || null).lean();
    if (pendingRows.length === 0) {
      throw new AppError(400, 'No pending earnings found to pay out for this partner');
    }

    const totalAmount = pendingRows.reduce((sum, r) => {
      return sum + (r.entry_type === 'DEDUCTION' ? -Number(r.amount) : Number(r.amount));
    }, 0);

    if (totalAmount <= 0) {
      throw new AppError(400, 'Net payout amount must be greater than zero');
    }

    const payoutCode = await nextCode('partner_payouts', 'PAY', 4, session);
    const paidDate = paidAt ? new Date(paidAt) : new Date();

    const [payoutDoc] = await PartnerPayout.create([{
      payout_code: payoutCode,
      partner_id: partner._id,
      batch_label: batchLabel || `Payout ${paidDate.toISOString().slice(0, 10)}`,
      amount: Number(totalAmount.toFixed(2)),
      payment_method: paymentMethod,
      transaction_reference: transactionReference.trim(),
      paid_at: paidDate,
      status: 'PAID',
      notes: notes || null,
      processed_by: actor._id || actor.id
    }], session ? { session } : {});

    await PartnerEarning.updateMany(
      { _id: { $in: pendingRows.map((r) => r._id) } },
      { $set: { payout_status: 'PAID', payout_id: payoutDoc._id } },
      session ? { session } : {}
    );

    const payout = serialize(payoutDoc);

    await writeAuditLog({
      actor,
      action: 'PARTNER_PAYOUT_RECORDED',
      entityType: 'partner_payouts',
      entityId: payout.id,
      after: payout,
      session
    });

    await createNotification({
      userId: partner.user_id,
      portal: 'PARTNER',
      title: 'Payout Processed',
      message: `₹${payout.amount} paid via ${payout.payment_method} (Ref: ${payout.transaction_reference}).`,
      entityType: 'partner_payouts',
      entityId: payout.id,
      session
    });

    return payout;
  });
}

module.exports = {
  syncAssignmentEarnings,
  getPartnerEarningsSummary,
  addEarningAdjustment,
  createPartnerPayout
};
