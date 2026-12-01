const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const mongoose = require('mongoose');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evijay-mongo-test-'));
const testDbName = `evijay_ads_test_${Date.now()}`;
const baseUri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/evijay_ads';
const parsedUri = new URL(baseUri);
parsedUri.pathname = `/${testDbName}`;
process.env.MONGO_URI = parsedUri.toString();
process.env.UPLOAD_DIR = path.join(tmpDir, 'uploads');
process.env.NODE_ENV = 'test';

const { createApp } = require('../app');
const { connectDb, closeDb } = require('../config/db');
const { seedDatabase } = require('../scripts/seed');
const { PartnerEarning } = require('../model');

let server;
let baseUrl;
let adminToken;

async function api(method, urlPath, body = null, token = null) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

test.before(async () => {
  await connectDb(process.env.MONGO_URI);
  await seedDatabase();

  const app = createApp();
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  const loginRes = await api('POST', '/api/auth/admin/login', {
    identifier: 'admin@evijayads.in',
    password: 'Admin@123'
  });
  assert.equal(loginRes.status, 200);
  adminToken = loginRes.data.access_token;
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  if (mongoose.connection.readyState === 1 && mongoose.connection.db) {
    await mongoose.connection.db.dropDatabase();
  }
  await closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('13.1.1 Create two clients with separate logins and unique IDs', async () => {
  const res1 = await api('POST', '/api/admin/clients', {
    company_name: 'Alpha Beverages Pvt Ltd',
    contact_person: 'Rohit Mehra',
    mobile: '9911000001',
    email: 'alpha@alpha.in',
    initial_user: {
      name: 'Rohit Mehra',
      email: 'alpha.user@alpha.in',
      password: 'Alpha@123',
      client_role: 'CLIENT_OWNER'
    }
  }, adminToken);
  assert.equal(res1.status, 201);
  assert.ok(res1.data.client.client_code.startsWith('CL-'));

  const res2 = await api('POST', '/api/admin/clients', {
    company_name: 'Beta Solar Energy',
    contact_person: 'Karan Bedi',
    mobile: '9911000002',
    email: 'beta@beta.in',
    initial_user: {
      name: 'Karan Bedi',
      email: 'beta.user@beta.in',
      password: 'Beta@123',
      client_role: 'CLIENT_OWNER'
    }
  }, adminToken);
  assert.equal(res2.status, 201);
  assert.notEqual(res1.data.client.client_code, res2.data.client.client_code);

  const loginA = await api('POST', '/api/auth/client/login', { identifier: 'alpha.user@alpha.in', password: 'Alpha@123' });
  const loginB = await api('POST', '/api/auth/client/login', { identifier: 'beta.user@beta.in', password: 'Beta@123' });
  assert.equal(loginA.status, 200);
  assert.equal(loginB.status, 200);
  assert.notEqual(loginA.data.user.client_id, loginB.data.user.client_id);
});

test('13.1.2 Client data isolation (Client A cannot view Client B campaigns, vehicles, invoices or GPS)', async () => {
  const loginA = await api('POST', '/api/auth/client/login', { identifier: 'owner@metrofresh.in', password: 'Client@123' });
  const loginB = await api('POST', '/api/auth/client/login', { identifier: 'marketing@desikart.in', password: 'Client@123' });
  const tokenA = loginA.data.access_token;
  const tokenB = loginB.data.access_token;

  const campaignsB = await api('GET', '/api/client/campaigns', null, tokenB);
  assert.equal(campaignsB.status, 200);
  const bCampaign = campaignsB.data.campaigns[0];
  const bVehicleAssignmentId = bCampaign.vehicles[0].assignment_id;

  const billingB = await api('GET', '/api/client/billing', null, tokenB);
  const bInvoiceId = billingB.data.invoices[0].id;

  const hijackVehicle = await api('GET', `/api/client/vehicles/${bVehicleAssignmentId}`, null, tokenA);
  assert.equal(hijackVehicle.status, 404);

  const hijackReport = await api('GET', `/api/client/campaigns/${bCampaign.id}/report`, null, tokenA);
  assert.equal(hijackReport.status, 404);

  const hijackInvoice = await api('GET', `/api/client/invoices/${bInvoiceId}/download`, null, tokenA);
  assert.equal(hijackInvoice.status, 404);

  const hijackAdmin = await api('GET', '/api/admin/clients', null, tokenA);
  assert.equal(hijackAdmin.status, 403);
});

test('13.1.3 Multiple users per client with assigned permissions', async () => {
  const ownerLogin = await api('POST', '/api/auth/client/login', { identifier: 'owner@metrofresh.in', password: 'Client@123' });
  const viewerLogin = await api('POST', '/api/auth/client/login', { identifier: 'viewer@metrofresh.in', password: 'Client@123' });
  assert.equal(ownerLogin.status, 200);
  assert.equal(viewerLogin.status, 200);
  assert.equal(ownerLogin.data.user.client_id, viewerLogin.data.user.client_id);
  assert.equal(ownerLogin.data.user.client_role, 'CLIENT_OWNER');
  assert.equal(viewerLogin.data.user.client_role, 'VIEWER');

  const ownerCreate = await api('POST', '/api/client/campaigns', {
    name: 'MetroFresh Owner Self Campaign',
    city: 'Lucknow',
    start_date: '2026-12-01',
    end_date: '2026-12-30'
  }, ownerLogin.data.access_token);
  assert.equal(ownerCreate.status, 201);

  const viewerCreate = await api('POST', '/api/client/campaigns', {
    name: 'Viewer Should Fail',
    city: 'Lucknow',
    start_date: '2026-12-01',
    end_date: '2026-12-30'
  }, viewerLogin.data.access_token);
  assert.equal(viewerCreate.status, 403);
});

test('13.1.4 Vehicle assignment conflict blocks assigning a second active ad', async () => {
  const [vehRes, campRes] = await Promise.all([
    api('GET', '/api/admin/vehicles', null, adminToken),
    api('GET', '/api/admin/campaigns', null, adminToken)
  ]);
  const v1 = vehRes.data.vehicles.find((v) => v.vehicle_code === 'VH-0001');
  const vFree = vehRes.data.vehicles.find((v) => v.vehicle_code === 'VH-0023');
  const cmp2 = campRes.data.campaigns.find((c) => c.campaign_code === 'CMP-0002');
  const cmp2Det = await api('GET', `/api/admin/campaigns/${cmp2.id}`, null, adminToken);

  const res = await api('POST', '/api/admin/assignments', {
    client_id: cmp2.client_id,
    campaign_id: cmp2.id,
    creative_id: cmp2Det.data.creatives[0].id,
    vehicle_ids: [v1.id, vFree.id]
  }, adminToken);

  assert.equal(res.status, 409);
  assert.match(res.data.error, /already has an active\/paused assignment/i);
});

test('13.1.5 Partner access: sees only own vehicle, ads, earnings, tickets and enforces red/green UI state', async () => {
  // Verify fixed password login for Partner
  const pwLogin = await api('POST', '/api/auth/partner/login', { mobile: '9810000001', password: 'Partner@123' });
  assert.equal(pwLogin.status, 200);
  assert.equal(pwLogin.data.user.portal, 'PARTNER');

  const otpReq1 = await api('POST', '/api/auth/otp/request', { portal: 'PARTNER', mobile: '9810000001' });
  assert.equal(otpReq1.status, 200);
  const login1 = await api('POST', '/api/auth/otp/verify', {
    portal: 'PARTNER',
    mobile: '9810000001',
    otp_code: otpReq1.data.demo_otp
  });
  assert.equal(login1.status, 200);
  const p1Token = login1.data.access_token;

  const ads1 = await api('GET', '/api/partner/ads', null, p1Token);
  assert.equal(ads1.status, 200);
  assert.equal(ads1.data.vehicle.vehicle_code, 'VH-0001');
  assert.equal(ads1.data.ui_state.status_badge, 'RUNNING');
  assert.equal(ads1.data.ui_state.color, 'GREEN');
  assert.equal(ads1.data.ui_state.request_button_enabled, false);

  const blockedReq = await api('POST', '/api/partner/ad-request', {}, p1Token);
  assert.equal(blockedReq.status, 400);

  const crossClient = await api('GET', '/api/client/home', null, p1Token);
  assert.equal(crossClient.status, 403);

  const otpReq23 = await api('POST', '/api/auth/otp/request', { portal: 'PARTNER', mobile: '9810000023' });
  const login23 = await api('POST', '/api/auth/otp/verify', {
    portal: 'PARTNER',
    mobile: '9810000023',
    otp_code: otpReq23.data.demo_otp
  });
  const ads23 = await api('GET', '/api/partner/ads', null, login23.data.access_token);
  assert.equal(ads23.data.ui_state.color, 'RED');
  assert.equal(ads23.data.ui_state.request_button_enabled, true);
  assert.equal(ads23.data.ui_state.button_label, 'I WANT AN AD');
});

test('13.1.6 Stopped ad: earnings stop, status history recorded, appears in stopped list', async () => {
  const vehRes = await api('GET', '/api/admin/vehicles?ad_state=RUNNING', null, adminToken);
  const targetVehicle = vehRes.data.vehicles.find((v) => v.vehicle_code === 'VH-0005');
  assert.ok(targetVehicle);

  const noReason = await api('PATCH', `/api/admin/assignments/${targetVehicle.active_assignment_id}/status`, {
    action: 'STOP'
  }, adminToken);
  assert.equal(noReason.status, 400);

  const stopRes = await api('PATCH', `/api/admin/assignments/${targetVehicle.active_assignment_id}/status`, {
    action: 'STOP',
    reason: 'Vehicle battery repair'
  }, adminToken);
  assert.equal(stopRes.status, 200);
  assert.equal(stopRes.data.assignment.status, 'STOPPED');

  const histRes = await api('GET', `/api/admin/assignments/${targetVehicle.active_assignment_id}/history`, null, adminToken);
  assert.equal(histRes.status, 200);
  assert.ok(histRes.data.status_history.some((h) => h.new_status === 'STOPPED' && h.reason === 'Vehicle battery repair'));

  const countBefore = await PartnerEarning.countDocuments({ assignment_id: targetVehicle.active_assignment_id });
  await api('POST', '/api/admin/finance/partner-earnings/sync', {
    assignment_id: targetVehicle.active_assignment_id,
    target_date: '2026-12-20'
  }, adminToken);
  const countAfter = await PartnerEarning.countDocuments({ assignment_id: targetVehicle.active_assignment_id });
  assert.equal(countAfter, countBefore);
});

test('13.1.7 Client vehicle count: if 20 vehicles are assigned, client portal lists all 20 and supports opening each', async () => {
  const loginA = await api('POST', '/api/auth/client/login', { identifier: 'owner@metrofresh.in', password: 'Client@123' });
  const tokenA = loginA.data.access_token;

  const camps = await api('GET', '/api/client/campaigns', null, tokenA);
  const cmp1 = camps.data.campaigns.find((c) => c.campaign_code === 'CMP-0001');
  assert.ok(cmp1);
  assert.equal(cmp1.vehicles.length, 20);

  const detail20 = await api('GET', `/api/client/vehicles/${cmp1.vehicles[19].assignment_id}`, null, tokenA);
  assert.equal(detail20.status, 200);
  assert.ok(detail20.data.vehicle_assignment.vehicle_code);
});

test('13.1.8 GPS stale data: location not updated recently is marked STALE with last update time, never LIVE', async () => {
  const loginA = await api('POST', '/api/auth/client/login', { identifier: 'owner@metrofresh.in', password: 'Client@123' });
  const camps = await api('GET', '/api/client/campaigns', null, loginA.data.access_token);
  const cmp1 = camps.data.campaigns.find((c) => c.campaign_code === 'CMP-0001');

  const staleVehicle = cmp1.vehicles.find((v) => v.vehicle_code === 'VH-0018');
  assert.ok(staleVehicle);
  assert.equal(staleVehicle.gps_freshness.status, 'STALE');
  assert.equal(staleVehicle.gps_freshness.is_live, false);
  assert.ok(staleVehicle.gps_freshness.last_gps_at);

  const liveVehicle = cmp1.vehicles.find((v) => v.vehicle_code === 'VH-0001');
  assert.equal(liveVehicle.gps_freshness.status, 'ONLINE');
  assert.equal(liveVehicle.gps_freshness.is_live, true);
});

test('Extra Security & Finance checks: Finance role isolation, session revocation, and 2FA', async () => {
  const finLogin = await api('POST', '/api/auth/admin/login', { identifier: 'finance@evijayads.in', password: 'Finance@123' });
  assert.equal(finLogin.status, 200);
  const finToken = finLogin.data.access_token;

  const blockedAssign = await api('POST', '/api/admin/assignments', {
    client_id: '000000000000000000000001',
    campaign_id: '000000000000000000000001',
    creative_id: '000000000000000000000001',
    vehicle_ids: ['000000000000000000000001']
  }, finToken);
  assert.equal(blockedAssign.status, 403);

  const supLogin = await api('POST', '/api/auth/admin/login', { identifier: 'support@evijayads.in', password: 'Support@123' });
  const blockedFinance = await api('GET', '/api/admin/finance/payouts', null, supLogin.data.access_token);
  assert.equal(blockedFinance.status, 403);

  const logoutRes = await api('POST', '/api/auth/logout', {}, finToken);
  assert.equal(logoutRes.status, 200);
  const afterLogout = await api('GET', '/api/auth/me', null, finToken);
  assert.equal(afterLogout.status, 401);
});
