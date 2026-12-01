const { withTransaction } = require('../config/db');
const { nextCode, reserveCodes } = require('../utils/codes');
const { writeAuditLog, createNotification } = require('../utils/audit');
const { syncAssignmentEarnings } = require('./earningsService');
const { AppError } = require('../middleware/error');
const {
  Client,
  Campaign,
  AdCreative,
  Vehicle,
  Partner,
  VehicleAdAssignment,
  AdStatusHistory,
  PartnerEarning,
  Notification,
  AuditLog,
  serialize
} = require('../model');

async function createAssignmentsBatch({
  clientId,
  campaignId,
  creativeId,
  vehicleIds,
  startAt,
  plannedEndAt,
  partnerDailyRate,
  earningPolicy = 'ACTIVE_DAYS_ONLY',
  specialTerms = null,
  actor
}) {
  if (!Array.isArray(vehicleIds) || vehicleIds.length === 0) {
    throw new AppError(400, 'Select at least one vehicle to assign');
  }

  const uniqueVehicleIds = Array.from(new Set(vehicleIds.map((v) => String(v))));

  return withTransaction(async (session) => {
    const campaign = await Campaign.findById(campaignId).session(session || null);
    if (!campaign) {
      throw new AppError(404, 'Campaign not found');
    }
    const client = await Client.findById(campaign.client_id).session(session || null);
    if (!client) {
      throw new AppError(404, 'Client not found');
    }
    if (clientId && String(clientId) !== String(campaign.client_id)) {
      throw new AppError(400, 'Campaign does not belong to the selected client');
    }
    if (client.status !== 'ACTIVE') {
      throw new AppError(400, 'Cannot assign vehicles to a suspended or inactive client');
    }
    if (!['DRAFT', 'ACTIVE'].includes(campaign.status)) {
      throw new AppError(400, `Cannot assign vehicles to a ${campaign.status} campaign`);
    }

    const creative = await AdCreative.findOne({ _id: creativeId, campaign_id: campaign._id }).session(session || null);
    if (!creative) {
      throw new AppError(404, 'Creative not found for this campaign');
    }

    const rate = partnerDailyRate !== undefined && partnerDailyRate !== null && partnerDailyRate !== ''
      ? Number(partnerDailyRate)
      : Number(campaign.default_partner_daily_rate);

    if (!Number.isFinite(rate) || rate < 0) {
      throw new AppError(400, 'Invalid partner daily rate');
    }

    const effectiveStart = startAt ? new Date(startAt) : new Date(`${campaign.start_date}T00:00:00Z`);
    const effectiveEnd = plannedEndAt ? new Date(plannedEndAt) : new Date(`${campaign.end_date}T23:59:59Z`);
    if (effectiveStart >= effectiveEnd) {
      throw new AppError(400, 'Assignment start date/time must be before planned end date/time');
    }

    // Pre-validate all vehicles and check conflicts in bulk BEFORE inserting any assignment
    const [vehiclesList, existingConflicts] = await Promise.all([
      Vehicle.find({ _id: { $in: uniqueVehicleIds } }).session(session || null).lean(),
      VehicleAdAssignment.find({
        vehicle_id: { $in: uniqueVehicleIds },
        status: { $in: ['ACTIVE', 'PAUSED'] }
      }).session(session || null).lean()
    ]);

    const vehicleMap = new Map(vehiclesList.map((v) => [String(v._id), v]));
    const partnerIds = Array.from(new Set(vehiclesList.map((v) => String(v.partner_id))));
    const partnersList = await Partner.find({ _id: { $in: partnerIds } }).session(session || null).lean();
    const partnerMap = new Map(partnersList.map((p) => [String(p._id), p]));
    const conflictMap = new Map(existingConflicts.map((c) => [String(c.vehicle_id), c]));

    const vehicleRecords = [];
    for (const vehicleId of uniqueVehicleIds) {
      const vehicle = vehicleMap.get(vehicleId);
      if (!vehicle) {
        throw new AppError(404, `Vehicle ID ${vehicleId} not found`);
      }
      const partner = partnerMap.get(String(vehicle.partner_id));
      if (!partner || vehicle.approval_status !== 'APPROVED' || partner.approval_status !== 'APPROVED') {
        throw new AppError(400, `Vehicle ${vehicle.vehicle_code} (${vehicle.registration_number}) is not approved for assignments`);
      }

      const conflict = conflictMap.get(String(vehicle._id));
      if (conflict) {
        const conflictCamp = await Campaign.findById(conflict.campaign_id).select('name').lean();
        throw new AppError(
          409,
          `Vehicle ${vehicle.vehicle_code} already has an active/paused assignment (${conflict.assignment_code} - ${conflictCamp?.name || 'Campaign'}). Stop or complete it before assigning a new ad.`,
          { vehicle_id: String(vehicle._id), conflicting_assignment: conflict }
        );
      }
      vehicleRecords.push({ vehicle, partner });
    }

    const ruleSnapshot = JSON.stringify({
      partner_daily_rate: rate,
      earning_policy: earningPolicy,
      captured_at: new Date().toISOString(),
      campaign_code: campaign.campaign_code,
      special_terms: specialTerms || null
    });

    const asnCodes = await reserveCodes('vehicle_ad_assignments', 'ASN', vehicleRecords.length, 4, session);
    const createdAssignments = [];
    const createdIdsForRollback = [];

    try {
      const asnPayloads = vehicleRecords.map(({ vehicle }, idx) => ({
        assignment_code: asnCodes[idx],
        client_id: campaign.client_id,
        campaign_id: campaign._id,
        creative_id: creative._id,
        vehicle_id: vehicle._id,
        partner_id: vehicle.partner_id,
        status: 'ACTIVE',
        start_at: effectiveStart,
        planned_end_at: effectiveEnd,
        partner_daily_rate: rate,
        earning_policy: earningPolicy,
        earning_rule_snapshot: ruleSnapshot,
        special_terms: specialTerms || null,
        assigned_by: actor._id || actor.id
      }));

      const asnDocs = await VehicleAdAssignment.insertMany(asnPayloads, session ? { session } : {});
      for (const d of asnDocs) createdIdsForRollback.push(d._id);

      const historyPayloads = asnDocs.map((d) => ({
        assignment_id: d._id,
        vehicle_id: d.vehicle_id,
        old_status: null,
        new_status: 'ACTIVE',
        reason: 'Campaign assigned by admin',
        changed_by: actor._id || actor.id,
        changed_by_name: actor.name
      }));
      await AdStatusHistory.insertMany(historyPayloads, session ? { session } : {});

      await Vehicle.updateMany(
        { _id: { $in: vehicleRecords.map((r) => r.vehicle._id) } },
        { $set: { physical_cover_status: 'PENDING_VERIFICATION' } },
        session ? { session } : {}
      );

      const todayStr = new Date().toISOString().slice(0, 10);
      if (effectiveStart.toISOString().slice(0, 10) <= todayStr) {
        for (const asnDoc of asnDocs) {
          await syncAssignmentEarnings(asnDoc._id, todayStr, actor, session);
        }
      }

      const notifPayloads = asnDocs.map((asnDoc, idx) => {
        const { vehicle, partner } = vehicleRecords[idx];
        return {
          user_id: partner.user_id,
          portal: 'PARTNER',
          channel: 'IN_APP',
          title: 'New Ad Assigned',
          message: `Campaign "${campaign.name}" (${client.company_name}) assigned to your vehicle ${vehicle.vehicle_code} at ₹${rate}/day.`,
          entity_type: 'vehicle_ad_assignments',
          entity_id: String(asnDoc._id)
        };
      });
      await Notification.insertMany(notifPayloads, session ? { session } : {});

      const auditPayloads = asnDocs.map((asnDoc) => {
        const out = serialize(asnDoc);
        createdAssignments.push(out);
        return {
          actor_user_id: actor._id || actor.id,
          actor_role: actor.role_code,
          actor_name: actor.name,
          action: 'ASSIGNMENT_CREATED',
          entity_type: 'vehicle_ad_assignments',
          entity_id: out.id,
          client_id: campaign.client_id,
          after_json: JSON.stringify(out)
        };
      });
      await AuditLog.insertMany(auditPayloads, session ? { session } : {});
    } catch (err) {
      // Compensating cleanup on standalone MongoDB when a parallel E11000 conflict occurs
      if (!session && createdIdsForRollback.length > 0) {
        await VehicleAdAssignment.deleteMany({ _id: { $in: createdIdsForRollback } });
        await AdStatusHistory.deleteMany({ assignment_id: { $in: createdIdsForRollback } });
        await PartnerEarning.deleteMany({ assignment_id: { $in: createdIdsForRollback } });
      }
      if (err?.code === 11000) {
        throw new AppError(409, 'Vehicle already has an active/paused assignment (unique constraint enforced).');
      }
      throw err;
    }

    if (campaign.status === 'DRAFT') {
      campaign.status = 'ACTIVE';
      await campaign.save(session ? { session } : {});
    }

    return createdAssignments;
  });
}

async function updateAssignmentStatus({
  assignmentId,
  action,
  reason,
  actor,
  effectiveAt = null,
  replacement = null
}) {
  const normalizedAction = String(action || '').toUpperCase();
  const validActions = ['PAUSE', 'RESUME', 'STOP', 'COMPLETE', 'REPLACE'];
  if (!validActions.includes(normalizedAction)) {
    throw new AppError(400, `Invalid assignment action. Allowed: ${validActions.join(', ')}`);
  }

  if (['STOP', 'REPLACE'].includes(normalizedAction) && (!reason || !String(reason).trim())) {
    throw new AppError(400, `A reason is required when ${normalizedAction.toLowerCase()}ping an advertisement assignment`);
  }

  return withTransaction(async (session) => {
    const existing = await VehicleAdAssignment.findById(assignmentId).session(session || null);
    if (!existing) {
      throw new AppError(404, 'Assignment not found');
    }

    const [partner, vehicle, campaign] = await Promise.all([
      Partner.findById(existing.partner_id).session(session || null).lean(),
      Vehicle.findById(existing.vehicle_id).session(session || null).lean(),
      Campaign.findById(existing.campaign_id).session(session || null).lean()
    ]);

    const statusMap = {
      PAUSE: 'PAUSED',
      RESUME: 'ACTIVE',
      STOP: 'STOPPED',
      COMPLETE: 'COMPLETED',
      REPLACE: 'REPLACED'
    };
    const nextStatus = statusMap[normalizedAction];

    if (['STOPPED', 'COMPLETED', 'REPLACED'].includes(existing.status)) {
      throw new AppError(400, `Assignment ${existing.assignment_code} is already closed (${existing.status})`);
    }
    if (normalizedAction === 'PAUSE' && existing.status !== 'ACTIVE') {
      throw new AppError(400, 'Only ACTIVE assignments can be paused');
    }
    if (normalizedAction === 'RESUME' && existing.status !== 'PAUSED') {
      throw new AppError(400, 'Only PAUSED assignments can be resumed');
    }

    const beforeObj = serialize(existing);
    const timestamp = effectiveAt ? new Date(effectiveAt) : new Date();
    const isClosing = ['STOP', 'COMPLETE', 'REPLACE'].includes(normalizedAction);

    if (existing.status === 'ACTIVE' && ['PAUSE', 'STOP', 'COMPLETE', 'REPLACE'].includes(normalizedAction)) {
      await syncAssignmentEarnings(existing._id, timestamp.toISOString().slice(0, 10), actor, session);
    }

    existing.status = nextStatus;
    if (isClosing) existing.actual_end_at = timestamp;
    if (reason && String(reason).trim()) existing.stop_reason = String(reason).trim();
    await existing.save(session ? { session } : {});

    await AdStatusHistory.create([{
      assignment_id: existing._id,
      vehicle_id: existing.vehicle_id,
      old_status: beforeObj.status,
      new_status: nextStatus,
      reason: reason ? String(reason).trim() : `Status changed to ${nextStatus}`,
      changed_by: actor._id || actor.id,
      changed_by_name: actor.name
    }], session ? { session } : {});

    if (isClosing) {
      await Vehicle.updateOne(
        { _id: existing.vehicle_id },
        { $set: { physical_cover_status: 'NONE' } },
        session ? { session } : {}
      );
    }

    const updated = serialize(existing);

    await writeAuditLog({
      actor,
      action: `ASSIGNMENT_${normalizedAction}`,
      entityType: 'vehicle_ad_assignments',
      entityId: updated.id,
      clientId: existing.client_id,
      before: beforeObj,
      after: updated,
      session
    });

    if (partner) {
      await createNotification({
        userId: partner.user_id,
        portal: 'PARTNER',
        title: `Ad ${nextStatus}`,
        message: `Your ad "${campaign?.name}" on ${vehicle?.vehicle_code} is now ${nextStatus}${reason ? `: ${reason}` : ''}.`,
        entityType: 'vehicle_ad_assignments',
        entityId: updated.id,
        session
      });
    }

    let newReplacementAssignment = null;
    if (normalizedAction === 'REPLACE' && replacement) {
      const {
        campaign_id,
        creative_id,
        start_at,
        planned_end_at,
        partner_daily_rate,
        earning_policy,
        special_terms
      } = replacement;

      const camp = await Campaign.findById(campaign_id).session(session || null);
      if (!camp) throw new AppError(404, 'Replacement campaign not found');
      const cr = await AdCreative.findOne({ _id: creative_id, campaign_id: camp._id }).session(session || null);
      if (!cr) throw new AppError(404, 'Replacement creative not found for campaign');

      const rate = partner_daily_rate !== undefined && partner_daily_rate !== null
        ? Number(partner_daily_rate)
        : Number(camp.default_partner_daily_rate);
      const policy = earning_policy || 'ACTIVE_DAYS_ONLY';
      const newCode = await nextCode('vehicle_ad_assignments', 'ASN', 4, session);
      const snap = JSON.stringify({
        partner_daily_rate: rate,
        earning_policy: policy,
        captured_at: new Date().toISOString(),
        replaced_assignment_code: existing.assignment_code
      });

      const [newDoc] = await VehicleAdAssignment.create([{
        assignment_code: newCode,
        client_id: camp.client_id,
        campaign_id: camp._id,
        creative_id: cr._id,
        vehicle_id: existing.vehicle_id,
        partner_id: existing.partner_id,
        status: 'ACTIVE',
        start_at: start_at ? new Date(start_at) : timestamp,
        planned_end_at: planned_end_at ? new Date(planned_end_at) : new Date(`${camp.end_date}T23:59:59Z`),
        partner_daily_rate: rate,
        earning_policy: policy,
        earning_rule_snapshot: snap,
        special_terms: special_terms || null,
        assigned_by: actor._id || actor.id
      }], session ? { session } : {});

      await AdStatusHistory.create([{
        assignment_id: newDoc._id,
        vehicle_id: existing.vehicle_id,
        old_status: null,
        new_status: 'ACTIVE',
        reason: `Replacement for ${existing.assignment_code}`,
        changed_by: actor._id || actor.id,
        changed_by_name: actor.name
      }], session ? { session } : {});

      await Vehicle.updateOne(
        { _id: existing.vehicle_id },
        { $set: { physical_cover_status: 'PENDING_VERIFICATION' } },
        session ? { session } : {}
      );

      newReplacementAssignment = serialize(newDoc);
    }

    return {
      assignment: updated,
      replacement_assignment: newReplacementAssignment
    };
  });
}

module.exports = {
  createAssignmentsBatch,
  updateAssignmentStatus
};
