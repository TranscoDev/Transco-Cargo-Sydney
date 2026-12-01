// My Transco (customer portal) end-to-end tests: spawns the real
// server.js against an isolated Mongo database, with WhatsApp, Flowise
// and the PEBL tracker redirected to local stubs — same approach as
// integration.test.js. Focus: sign-in, one-customer-per-phone, booking
// creation with backend references, staff BL assignment, and — above
// all — that no customer can ever reach another customer's data.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { MongoClient, ObjectId } = require('mongodb');

require('dotenv').config({ quiet: true });
const pii = require('../pii');

const TEST_DB_NAME = `transco_portal_test_${Date.now()}`;
const TEST_PORT = 3197;
const STUB_WHATSAPP_PORT = 3198;
const STUB_FLOWISE_PORT = 3199;
const STUB_PEBL_PORT = 3196;
const BASE_URL = `http://localhost:${TEST_PORT}`;
const TEST_STAFF_EMAIL = 'portal.test@transco.lk';
const TEST_STAFF_PASSWORD = 'portal-test-password';

let serverProcess;
let mongoClient;
let db;
let staffToken;

let whatsappRequests = [];
let flowiseRequests = [];
let flowiseReplyText = 'Stubbed Flowise reply';
let peblMode = 'found'; // 'found' | 'missing' | 'down'
let peblArrival = '12 Nov 2026';

function collectBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => resolve(body));
  });
}

const stubWhatsApp = http.createServer(async (req, res) => {
  const body = await collectBody(req);
  whatsappRequests.push({ url: req.url, body: JSON.parse(body || '{}') });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ messages: [{ id: 'wamid.STUB' }] }));
});

const stubFlowise = http.createServer(async (req, res) => {
  const body = await collectBody(req);
  flowiseRequests.push(JSON.parse(body || '{}'));
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ text: flowiseReplyText }));
});

const stubPebl = http.createServer((req, res) => {
  if (peblMode === 'down') {
    res.writeHead(503);
    return res.end('down');
  }
  if (peblMode === 'missing') {
    res.writeHead(404);
    return res.end('No shipment found');
  }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(
    '<dl><dt>Shipment #</dt><dd>PE-57</dd><dt>Port of loading</dt><dd>Sydney</dd>' +
    `<dt>Port of discharge</dt><dd>Colombo</dd><dt>Estimated arrival date</dt><dd>${peblArrival}</dd></dl>`
  );
});

function waitForPort(port, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    (function attempt() {
      const req = http.get(`http://localhost:${port}/webhook`, () => resolve());
      req.on('error', () => {
        if (Date.now() - start > timeoutMs) reject(new Error(`Timed out waiting for port ${port}`));
        else setTimeout(attempt, 150);
      });
    })();
  });
}

async function api(method, urlPath, { token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE_URL}${urlPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty body */ }
  return { status: res.status, body: json };
}

function lastCodeSentTo(phoneNumber) {
  const sent = [...whatsappRequests].reverse().find(r => r.body.to === phoneNumber);
  assert.ok(sent, `no WhatsApp message was sent to ${phoneNumber}`);
  const text = sent.body.text ? sent.body.text.body : '';
  const match = text.match(/\b(\d{6})\b/);
  assert.ok(match, 'sign-in message contains a 6-digit code');
  return match[1];
}

// Clears the per-phone resend cooldown between sign-ins in one test run.
async function clearOtps(phoneNumber) {
  await db.collection('customerOtps').deleteMany({ phoneNumber });
}

async function signIn(localPhone, countryCode = '61', source) {
  const requested = await api('POST', '/api/portal/auth/request-code', { body: { countryCode, phone: localPhone } });
  assert.equal(requested.status, 200, JSON.stringify(requested.body));
  const intl = countryCode + localPhone.replace(/^0/, '');
  const code = lastCodeSentTo(intl);
  const verified = await api('POST', '/api/portal/auth/verify-code', { body: { countryCode, phone: localPhone, code, source } });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  return { token: verified.body.token, profile: verified.body.profile, needsName: verified.body.needsName, phoneNumber: intl };
}

// Sender + receiver details every online booking now carries (they are
// the declaration). The town is the booking's destination.
function decl(town, overrides = {}) {
  return {
    sender: { isMe: true, fullName: 'Alpha Sender', address: '1 Test St, Seven Hills NSW 2147', mobile: '+61 400 000 001', email: 'sender@example.com', idNumber: 'N1234567', ...(overrides.sender || {}) },
    receiver: { fullName: 'Rita Receiver', address: '12 Temple Rd', town, mobile: '+94 77 123 4567', email: 'rita@example.com', idNumber: '199012345678', ...(overrides.receiver || {}) },
    // The rest of the declaration, collected with every online booking.
    contents: [{ description: 'Clothes', condition: 'used', qty: 10, value: 30 }],
    insurance: false,
    declarationAccepted: true,
    signedName: 'Alpha Sender',
    // Needed for Air Freight bookings (ignored for Sea).
    dangerousGoods: { noProhibited: true, medications: false, lithium: false, liquids: false },
    ...(overrides.signOff || {})
  };
}

function nextDropOff(options) {
  const d = options.dropOffDates.find(x => !x.full);
  return { date: d.date, time: d.slots[0] };
}

async function chat(sessionId, payload, token) {
  return api('POST', '/api/web-chat', { token, body: { sessionId, ...payload } });
}

before(async () => {
  await new Promise((r) => stubWhatsApp.listen(STUB_WHATSAPP_PORT, r));
  await new Promise((r) => stubFlowise.listen(STUB_FLOWISE_PORT, r));
  await new Promise((r) => stubPebl.listen(STUB_PEBL_PORT, r));

  serverProcess = spawn('node', ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      MONGODB_DB_NAME: TEST_DB_NAME,
      FLOWISE_URL: `http://localhost:${STUB_FLOWISE_PORT}`,
      WHATSAPP_API_BASE_URL: `http://localhost:${STUB_WHATSAPP_PORT}`,
      WHATSAPP_TOKEN: 'test-token',
      PHONE_NUMBER_ID: 'test-phone-id',
      WHATSAPP_OTP_TEMPLATE: '',
      // WhatsApp sign-in codes are off in production; on here so the code
      // flows keep their coverage.
      WHATSAPP_LOGIN_CODES: 'on',
      PEBL_TRACKER_BASE_URL: `http://localhost:${STUB_PEBL_PORT}`,
      STAFF_EMAIL: TEST_STAFF_EMAIL,
      STAFF_PASSWORD: TEST_STAFF_PASSWORD,
      STAFF_NOTIFICATION_PHONE: '',
      RESEND_API_KEY: '',
      GOOGLE_SERVICE_ACCOUNT_JSON: '',
      // No voice hearing in tests: a voice message takes the "couldn't hear it" path.
      GEMINI_API_KEY: '',
      GROQ_API_KEY: '',
      SESSION_SECRET: 'portal-test-secret',
      PORTAL_AUTH_IP_LIMIT: '1000',
      WALKIN_IP_LIMIT: '1000'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  serverProcess.stderr.on('data', (d) => process.env.DEBUG_PORTAL_TESTS && console.error('[server:err]', d.toString()));

  await waitForPort(TEST_PORT);

  mongoClient = new MongoClient(process.env.MONGODB_URI);
  await mongoClient.connect();
  db = mongoClient.db(TEST_DB_NAME);

  const login = await api('POST', '/api/auth/login', { body: { email: TEST_STAFF_EMAIL, password: TEST_STAFF_PASSWORD } });
  assert.equal(login.status, 200);
  staffToken = login.body.token;
});

after(async () => {
  if (db) await db.dropDatabase();
  if (mongoClient) await mongoClient.close();
  if (serverProcess) serverProcess.kill();
  await new Promise((r) => stubWhatsApp.close(r));
  await new Promise((r) => stubFlowise.close(r));
  await new Promise((r) => stubPebl.close(r));
});

// ---------- public chat ----------

test('scenario 1: a general question works without signing in and goes to the assistant', async () => {
  flowiseRequests = [];
  flowiseReplyText = 'We are open Saturdays 11am-3pm.';
  const res = await chat('agentsite-public-1', { message: 'What time are you open?' });
  assert.equal(res.status, 200);
  assert.match(res.body.reply, /Saturdays 11am-3pm/);
  assert.equal(flowiseRequests.length, 1);
  assert.deepEqual(res.body.actions, []);
});

test('scenario 2: asking for personal bookings while signed out asks to sign in, without calling the assistant', async () => {
  flowiseRequests = [];
  const res = await chat('agentsite-public-2', { message: 'Show my bookings' });
  assert.equal(res.status, 200);
  assert.match(res.body.reply, /sign in/i);
  assert.equal(res.body.actions[0].kind, 'login');
  assert.equal(flowiseRequests.length, 0);
});

test('signed-out tracking still reaches the public BL tracker flow, with a sign-in suggestion added', async () => {
  flowiseRequests = [];
  flowiseReplyText = 'Please send me your BL number.';
  const res = await chat('agentsite-public-3', { message: 'I want to track my shipment' });
  assert.equal(res.status, 200);
  assert.equal(flowiseRequests.length, 1);
  assert.match(res.body.reply, /BL number/);
  assert.equal(res.body.actions[0].kind, 'login');
});

// ---------- sign in / accounts ----------

test('scenario 3: a new customer can create an account with no shipment, and gets a CUS code', async () => {
  const a = await signIn('0400111001', '61', 'warehouse_qr');
  assert.match(a.profile.customerCode, /^CUS-\d{6}$/);
  assert.equal(a.needsName, true);

  const customer = await db.collection('customers').findOne({ phoneNumber: '61400111001' });
  assert.ok(customer);
  assert.equal(customer.acquisitionSource, 'warehouse_qr');
  assert.equal(await db.collection('bookings').countDocuments({ customerId: customer._id }), 0);
});

test('a wrong code is rejected, and a code only works once', async () => {
  await clearOtps('61400111002');
  await api('POST', '/api/portal/auth/request-code', { body: { countryCode: '61', phone: '0400111002' } });
  const code = lastCodeSentTo('61400111002');
  const wrong = code === '000000' ? '111111' : '000000';

  const bad = await api('POST', '/api/portal/auth/verify-code', { body: { countryCode: '61', phone: '0400111002', code: wrong } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /isn't right/);

  const good = await api('POST', '/api/portal/auth/verify-code', { body: { countryCode: '61', phone: '0400111002', code } });
  assert.equal(good.status, 200);

  const replay = await api('POST', '/api/portal/auth/verify-code', { body: { countryCode: '61', phone: '0400111002', code } });
  assert.equal(replay.status, 400);
});

test('asking for codes too quickly is rate limited', async () => {
  await clearOtps('61400111003');
  const first = await api('POST', '/api/portal/auth/request-code', { body: { countryCode: '61', phone: '0400111003' } });
  assert.equal(first.status, 200);
  const second = await api('POST', '/api/portal/auth/request-code', { body: { countryCode: '61', phone: '0400111003' } });
  assert.equal(second.status, 429);
});

test('scenario 4: a returning customer gets the same record and customer code — no duplicate', async () => {
  await clearOtps('61400111004');
  const first = await signIn('0400111004');
  await clearOtps('61400111004');
  const second = await signIn('0400111004');
  assert.equal(first.profile.customerCode, second.profile.customerCode);
  assert.equal(await db.collection('customers').countDocuments({ phoneNumber: '61400111004' }), 1);
});

test('an existing WhatsApp customer signing in reuses their record (no duplicate), and a Sri Lankan number works', async () => {
  const { insertedId } = await db.collection('customers').insertOne({
    phoneNumber: '94771234567', name: 'Nimal Perera', mode: 'CHATBOT', status: 'ACTIVE', sources: ['whatsapp']
  });
  const a = await signIn('0771234567', '94');
  assert.equal(a.profile.name, 'Nimal Perera');
  assert.equal(a.needsName, false);
  const all = await db.collection('customers').find({ phoneNumber: '94771234567' }).toArray();
  assert.equal(all.length, 1);
  assert.equal(String(all[0]._id), String(insertedId));
  assert.deepEqual(all[0].sources.sort(), ['portal', 'whatsapp']);
});

test('profile: saves valid details and rejects bad input with a friendly message', async () => {
  await clearOtps('61400111005');
  const a = await signIn('0400111005');

  const bad = await api('PATCH', '/api/portal/me', { token: a.token, body: { email: 'not-an-email' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.field, 'email');

  const saved = await api('PATCH', '/api/portal/me', {
    token: a.token,
    body: {
      name: 'Tharushi Silva',
      email: 'T@Example.com',
      address: { line1: '1 Station Rd', suburb: 'Seven Hills', state: 'nsw', postcode: '2147' },
      preferredLanguage: 'si'
    }
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.profile.name, 'Tharushi Silva');
  assert.equal(saved.body.profile.email, 't@example.com');
  assert.equal(saved.body.profile.address.state, 'NSW');
  assert.equal(saved.body.needsName, false);
  // Never exposes internal ids/keys.
  assert.equal(saved.body.profile._id, undefined);
  assert.equal(saved.body.profile.portalTokenVersion, undefined);
});

// ---------- auth boundaries ----------

test('staff and customer tokens are not interchangeable, and tampered/revoked tokens are rejected', async () => {
  await clearOtps('61400111006');
  const a = await signIn('0400111006');

  assert.equal((await api('GET', '/api/portal/me', { token: staffToken })).status, 401);
  assert.equal((await api('GET', '/api/customers', { token: a.token })).status, 401);
  assert.equal((await api('GET', '/api/bookings', { token: a.token })).status, 401);
  assert.equal((await api('GET', '/api/portal/me')).status, 401);

  const [body, sig] = a.token.split('.');
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
  payload.sub = new ObjectId().toString();
  const forged = `${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${sig}`;
  assert.equal((await api('GET', '/api/portal/me', { token: forged })).status, 401);

  assert.equal((await api('POST', '/api/portal/auth/logout-all', { token: a.token })).status, 200);
  assert.equal((await api('GET', '/api/portal/me', { token: a.token })).status, 401);
});

// ---------- bookings, BL, shipments, privacy ----------

let custA;
let custB;
let bookingA;
let bookingB;

test('scenario 5 + 11: a booking belongs to the signed-in customer and its reference comes from the backend', async () => {
  await clearOtps('61400222001');
  await clearOtps('61400222002');
  custA = await signIn('0400222001');
  custB = await signIn('0400222002');
  await api('PATCH', '/api/portal/me', { token: custA.token, body: { name: 'Customer Alpha' } });
  await api('PATCH', '/api/portal/me', { token: custB.token, body: { name: 'Customer Beta' } });

  const options = await api('GET', '/api/portal/booking-options', { token: custA.token });
  assert.equal(options.status, 200);
  assert.ok(options.body.dropOffDates.length > 0);

  const invalid = await api('POST', '/api/portal/bookings', {
    token: custA.token,
    body: { country: 'sri_lanka', service: 'sea', items: [], ...decl('Kandy'), deliveryType: 'door', dropOff: nextDropOff(options.body) }
  });
  assert.equal(invalid.status, 400);

  const created = await api('POST', '/api/portal/bookings', {
    token: custA.token,
    body: {
      country: 'sri_lanka', service: 'sea',
      items: [{ type: 'tea_chest', qty: 2 }],
      ...decl('Kandy'), deliveryType: 'door',
      dropOff: nextDropOff(options.body),
      // A browser-supplied owner must be ignored.
      customerId: String(new ObjectId())
    }
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  bookingA = created.body.booking;
  assert.match(bookingA.code, /^BK-\d{6}$/);
  assert.equal(bookingA.items, '2 Tea Chests');
  assert.equal(bookingA.blNumber, null);
  assert.equal(bookingA.steps.find(s => s.key === 'bl_assigned').done, false);

  const stored = await db.collection('bookings').findOne({ _id: new ObjectId(bookingA.id) });
  const ownerA = await db.collection('customers').findOne({ phoneNumber: '61400222001' });
  assert.equal(String(stored.customerId), String(ownerA._id));
  assert.equal(stored.bookingCode, bookingA.code);

  const createdB = await api('POST', '/api/portal/bookings', {
    token: custB.token,
    body: {
      country: 'sri_lanka', service: 'air', items: [{ type: 'gift_box', qty: 1 }],
      ...decl('Colombo'), deliveryType: 'collect', dropOff: nextDropOff(options.body)
    }
  });
  assert.equal(createdB.status, 201);
  bookingB = createdB.body.booking;
});

test('scenario 8: a customer cannot read, cancel or track another customer\'s booking', async () => {
  const read = await api('GET', `/api/portal/bookings/${bookingA.id}`, { token: custB.token });
  assert.equal(read.status, 404);

  const cancel = await api('POST', `/api/portal/bookings/${bookingA.id}/cancel`, { token: custB.token });
  assert.equal(cancel.status, 404);

  const listB = await api('GET', '/api/portal/bookings', { token: custB.token });
  assert.ok(!listB.body.bookings.some(b => b.id === bookingA.id));

  const own = await api('GET', `/api/portal/bookings/${bookingA.id}`, { token: custA.token });
  assert.equal(own.status, 200);
});

test('scenario 6 + 7: staff assign BLs; each customer sees only their own BL, even in the same bulk shipment', async () => {
  await db.collection('consolidations').insertOne({ batchNumber: 57 });

  const noAuth = await api('POST', `/api/bookings/${bookingA.id}/bl`, { body: { hblNumber: '203115' } });
  assert.equal(noAuth.status, 401);
  const asCustomer = await api('POST', `/api/bookings/${bookingA.id}/bl`, { token: custA.token, body: { hblNumber: '203115' } });
  assert.equal(asCustomer.status, 401);

  const assignA = await api('POST', `/api/bookings/${bookingA.id}/bl`, { token: staffToken, body: { hblNumber: '203115', batchNumber: 57 } });
  assert.equal(assignA.status, 201, JSON.stringify(assignA.body));
  const assignB = await api('POST', `/api/bookings/${bookingB.id}/bl`, { token: staffToken, body: { hblNumber: '203116', batchNumber: 57 } });
  assert.equal(assignB.status, 201);

  const clash = await api('POST', `/api/bookings/${bookingB.id}/bl`, { token: staffToken, body: { hblNumber: '203115' } });
  assert.equal(clash.status, 409);

  const shipmentsA = await api('GET', '/api/portal/shipments', { token: custA.token });
  assert.equal(shipmentsA.body.shipments.length, 1);
  assert.equal(shipmentsA.body.shipments[0].blNumber, '203115');
  assert.equal(shipmentsA.body.shipments[0].batchLabel, 'Shipment 57');
  assert.ok(!JSON.stringify(shipmentsA.body).includes('203116'));
  assert.ok(!JSON.stringify(shipmentsA.body).includes('Customer Beta'));

  // Home shows the customer's own latest BL as soon as staff assign it.
  const summaryA = await api('GET', '/api/portal/summary', { token: custA.token });
  assert.equal(summaryA.body.latestBl.blNumber, '203115');
  assert.equal(summaryA.body.latestBl.batchLabel, 'Shipment 57');
  assert.ok(!JSON.stringify(summaryA.body).includes('203116'));

  const bookingNow = await api('GET', `/api/portal/bookings/${bookingA.id}`, { token: custA.token });
  assert.equal(bookingNow.body.booking.blNumber, '203115');
  const steps = Object.fromEntries(bookingNow.body.booking.steps.map(s => [s.key, s.done]));
  assert.equal(steps.warehouse_received, true);
  assert.equal(steps.bl_assigned, true);
  assert.equal(steps.in_transit, false);
  // A declaration is confirmed once its BL is assigned.
  assert.equal(steps.declaration, true);
  assert.equal(bookingNow.body.booking.declaration.status, 'received');

  const shipmentBId = (await api('GET', '/api/portal/shipments', { token: custB.token })).body.shipments[0].id;
  assert.equal((await api('GET', `/api/portal/shipments/${shipmentBId}`, { token: custA.token })).status, 404);
  assert.equal((await api('GET', `/api/portal/shipments/${shipmentBId}/tracking`, { token: custA.token })).status, 404);
});

test('staff can record the declaration as received after checking it', async () => {
  const res = await api('PATCH', `/api/bookings/${bookingA.id}`, { token: staffToken, body: { declarationStatus: 'received' } });
  assert.equal(res.status, 200);
  const bad = await api('PATCH', `/api/bookings/${bookingA.id}`, { token: staffToken, body: { declarationStatus: 'maybe' } });
  assert.equal(bad.status, 400);
  const view = await api('GET', `/api/portal/bookings/${bookingA.id}`, { token: custA.token });
  assert.equal(view.body.booking.declaration.status, 'received');
});

test('a booking can no longer be cancelled online once a BL is assigned; a fresh one can', async () => {
  const locked = await api('POST', `/api/portal/bookings/${bookingA.id}/cancel`, { token: custA.token });
  assert.equal(locked.status, 409);

  const options = await api('GET', '/api/portal/booking-options', { token: custA.token });
  const fresh = await api('POST', '/api/portal/bookings', {
    token: custA.token,
    body: { country: 'india', service: 'sea', items: [{ type: 'general', qty: 1 }], ...decl('Chennai'), deliveryType: 'collect', dropOff: nextDropOff(options.body) }
  });
  assert.equal(fresh.status, 201);
  const cancelled = await api('POST', `/api/portal/bookings/${fresh.body.booking.id}/cancel`, { token: custA.token });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.booking.status.key, 'cancelled');
});

// ---------- signed-in chat ----------

test('signed-in chat: "what is my BL?" is answered from the database, not the assistant', async () => {
  flowiseRequests = [];
  const res = await chat('agentsite-a-1', { message: "What's my BL number?" }, custA.token);
  assert.equal(res.status, 200);
  assert.equal(flowiseRequests.length, 0);
  assert.equal(res.body.cards[0].title, 'BL 203115');
  assert.ok(!JSON.stringify(res.body).includes('203116'));

  const transcript = await db.collection('customers').findOne({ sessionId: 'agentsite-a-1' });
  const owner = await db.collection('customers').findOne({ phoneNumber: '61400222001' });
  assert.equal(String(transcript.linkedCustomerId), String(owner._id));
});

test('scenario 10: tracking uses the real tracker result and never invents dates when it is unavailable', async () => {
  const shipmentAId = (await api('GET', '/api/portal/shipments', { token: custA.token })).body.shipments[0].id;

  peblMode = 'found';
  const found = await chat('agentsite-a-2', { action: 'track_shipment', shipmentId: shipmentAId, label: 'Track this' }, custA.token);
  assert.match(found.body.reply, /BL\): 203115/);
  assert.match(found.body.reply, /12 Nov 2026/);

  peblMode = 'down';
  const down = await chat('agentsite-a-2', { action: 'track_shipment', shipmentId: shipmentAId }, custA.token);
  assert.match(down.body.reply, /couldn't reach the shipping line tracker/);
  assert.doesNotMatch(down.body.reply, /Estimated arrival/);

  peblMode = 'missing';
  const missing = await api('GET', `/api/portal/shipments/${shipmentAId}/tracking`, { token: custA.token });
  assert.equal(missing.body.live.state, 'not_found');
  peblMode = 'found';
});

test('signed-in chat cannot be used to track someone else\'s shipment', async () => {
  const shipmentBId = (await api('GET', '/api/portal/shipments', { token: custB.token })).body.shipments[0].id;
  const res = await chat('agentsite-a-3', { action: 'track_shipment', shipmentId: shipmentBId }, custA.token);
  assert.equal(res.status, 200);
  assert.match(res.body.reply, /couldn't find that shipment/);
  assert.ok(!JSON.stringify(res.body).includes('203116'));

  const anon = await chat('agentsite-anon-4', { action: 'track_shipment', shipmentId: shipmentBId });
  assert.match(anon.body.reply, /sign in/i);
  assert.ok(!JSON.stringify(anon.body).includes('203116'));
});

test('signed-in chat booking via the assistant is saved to the account with a backend reference', async () => {
  // Not the session's first message (a brand-new session's first reply
  // gets the welcome text prepended — see webChatRoutes.js).
  flowiseReplyText = 'Sure, which day suits you?';
  await chat('agentsite-b-1', { message: 'I want to drop off boxes' }, custB.token);
  flowiseReplyText = '[[BOOK_DROPOFF:day=saturday;time=12:00;date=;boxes=3 Tea Chest boxes]]Great, see you Saturday at 12pm!';
  const res = await chat('agentsite-b-1', { message: 'Book me in for Saturday at 12' }, custB.token);
  assert.equal(res.status, 200);
  const ref = res.body.reply.match(/Booking reference: \*(BK-\d{6})\*/);
  assert.ok(ref, res.body.reply);

  const stored = await db.collection('bookings').findOne({ bookingCode: ref[1] });
  const ownerB = await db.collection('customers').findOne({ phoneNumber: '61400222002' });
  assert.equal(String(stored.customerId), String(ownerB._id));
  assert.equal(stored.customerName, 'Customer Beta');
  flowiseReplyText = 'Stubbed Flowise reply';
});

test('anonymous chat with a forged customer token behaves like the public chat', async () => {
  flowiseRequests = [];
  const res = await chat('agentsite-forged', { message: 'Show my bookings' }, 'abc.def');
  assert.equal(res.status, 200);
  assert.match(res.body.reply, /sign in/i);
});

// ---------- phone + password ----------

test('password sign-up: a new number gets an account straight away and can book', async () => {
  const reg = await api('POST', '/api/portal/auth/register', {
    body: { privacyAccepted: true, email: `reg553@example.com`, countryCode: '61', phone: '0400333001', name: 'Priya Nadarajah', password: 'harbour-lights-9' }
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  assert.match(reg.body.profile.customerCode, /^CUS-\d{6}$/);
  assert.equal(reg.body.profile.phoneVerified, false);
  assert.equal(reg.body.profile.hasPassword, true);

  const stored = await db.collection('customers').findOne({ phoneNumber: '61400333001' });
  assert.notEqual(stored.passwordHash, 'harbour-lights-9');

  const options = await api('GET', '/api/portal/booking-options', { token: reg.body.token });
  const created = await api('POST', '/api/portal/bookings', {
    token: reg.body.token,
    body: { country: 'sri_lanka', service: 'sea', items: [{ type: 'tea_chest', qty: 1 }], ...decl('Jaffna'), deliveryType: 'door', dropOff: nextDropOff(options.body) }
  });
  assert.equal(created.status, 201);
  const list = await api('GET', '/api/portal/bookings', { token: reg.body.token });
  assert.equal(list.body.bookings.length, 1);
});

test('sign-up takes over a saved WhatsApp contact with nothing on it, and its real name replaces the placeholder', async () => {
  const { insertedId } = await db.collection('customers').insertOne({ phoneNumber: '61400333009', name: '2026 009M', mode: 'CHATBOT', status: 'ACTIVE', sources: ['whatsapp'] });
  const reg = await api('POST', '/api/portal/auth/register', {
    body: { privacyAccepted: true, email: 'bare009@example.com', countryCode: '61', phone: '0400333009', name: 'Nimal Perera', password: 'long-enough-pw' }
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  assert.equal(reg.body.profile.name, 'Nimal Perera');
  const stored = await db.collection('customers').findOne({ phoneNumber: '61400333009' });
  assert.equal(String(stored._id), String(insertedId));
  assert.equal(stored.name, 'Nimal Perera');
  assert.equal(stored.phoneVerified, false);
  assert.equal(await db.collection('customers').countDocuments({ phoneNumber: '61400333009' }), 1);
});

test('password sign-up is refused for a number that already has history, and for weak input', async () => {
  await db.collection('customers').insertOne({ phoneNumber: '61400333002', name: 'Existing WhatsApp', mode: 'CHATBOT', status: 'ACTIVE', sources: ['whatsapp'], address: { line1: '1 Old St', suburb: 'Auburn' } });
  const known = await api('POST', '/api/portal/auth/register', {
    body: { privacyAccepted: true, email: `reg576@example.com`, countryCode: '61', phone: '0400333002', name: 'Someone Else', password: 'long-enough-pw' }
  });
  assert.equal(known.status, 409);
  assert.equal(known.body.reason, 'known_number');
  const unchanged = await db.collection('customers').findOne({ phoneNumber: '61400333002' });
  assert.equal(unchanged.name, 'Existing WhatsApp');
  assert.equal(unchanged.passwordHash, undefined);

  const short = await api('POST', '/api/portal/auth/register', { body: { privacyAccepted: true, email: `reg585@example.com`, countryCode: '61', phone: '0400333003', name: 'Ann Lee', password: 'short' } });
  assert.equal(short.status, 400);
  assert.equal(short.body.field, 'password');

  const again = await api('POST', '/api/portal/auth/register', { body: { privacyAccepted: true, email: `reg589@example.com`, countryCode: '61', phone: '0400333001', name: 'Priya N', password: 'another-password' } });
  assert.equal(again.status, 409);
  assert.equal(again.body.reason, 'has_account');
});

test('password sign-in works, gives one message for every failure, and locks after 5 wrong tries', async () => {
  const ok = await api('POST', '/api/portal/auth/login', { body: { countryCode: '61', phone: '0400 333 001', password: 'harbour-lights-9' } });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.token);

  const wrong = await api('POST', '/api/portal/auth/login', { body: { countryCode: '61', phone: '0400333001', password: 'nope-nope-nope' } });
  const unknown = await api('POST', '/api/portal/auth/login', { body: { countryCode: '61', phone: '0400999999', password: 'nope-nope-nope' } });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  // A number with no account is told to sign up, not "wrong password".
  assert.equal(wrong.body.reason, 'wrong_password');
  assert.equal(unknown.body.reason, 'no_account');
  assert.match(unknown.body.error, /Sign up/);

  for (let i = 0; i < 4; i++) {
    await api('POST', '/api/portal/auth/login', { body: { countryCode: '61', phone: '0400333001', password: 'still-wrong-pw' } });
  }
  const locked = await api('POST', '/api/portal/auth/login', { body: { countryCode: '61', phone: '0400333001', password: 'harbour-lights-9' } });
  assert.equal(locked.status, 429);
  await db.collection('customers').updateOne({ phoneNumber: '61400333001' }, { $unset: { portalLockedUntil: '' }, $set: { portalLoginFailures: 0 } });
});

test('an unproven password account never sees other history on its number; a WhatsApp code by the real owner removes the impostor', async () => {
  const reg = await api('POST', '/api/portal/auth/register', {
    body: { privacyAccepted: true, email: `reg617@example.com`, countryCode: '61', phone: '0400333004', name: 'Impostor', password: 'impostor-pass-1' }
  });
  assert.equal(reg.status, 201);
  const record = await db.collection('customers').findOne({ phoneNumber: '61400333004' });

  // The real owner later books over WhatsApp / gets a BL — lands on the same number.
  const { insertedId: waBooking } = await db.collection('bookings').insertOne({
    customerId: record._id, customerName: 'Real Owner', phoneNumber: '61400333004',
    requestedDay: 'saturday', requestedTime: '12:00', requestedDateISO: '2026-10-03', channel: 'whatsapp', status: 'pending', createdAt: new Date()
  });
  await db.collection('shipments').insertOne({ customerId: record._id, hblNumber: '777001', status: 'in_transit', createdAt: new Date().toISOString() });

  const seen = await api('GET', '/api/portal/bookings', { token: reg.body.token });
  assert.equal(seen.body.bookings.length, 0);
  const seenShip = await api('GET', '/api/portal/shipments', { token: reg.body.token });
  assert.equal(seenShip.body.shipments.length, 0);
  assert.equal((await api('GET', `/api/portal/bookings/${waBooking}`, { token: reg.body.token })).status, 404);
  const chatBl = await chat('agentsite-impostor', { message: "What's my BL number?" }, reg.body.token);
  assert.ok(!JSON.stringify(chatBl.body).includes('777001'));

  // Real owner proves the number with a WhatsApp code (signed out).
  await clearOtps('61400333004');
  const owner = await signIn('0400333004');
  assert.equal(owner.profile.phoneVerified, true);
  assert.equal(owner.profile.hasPassword, false);
  assert.equal((await api('GET', '/api/portal/me', { token: reg.body.token })).status, 401);
  const impostorLogin = await api('POST', '/api/portal/auth/login', { body: { countryCode: '61', phone: '0400333004', password: 'impostor-pass-1' } });
  assert.equal(impostorLogin.status, 401);
  const ownerSees = await api('GET', '/api/portal/shipments', { token: owner.token });
  assert.equal(ownerSees.body.shipments[0].blNumber, '777001');
});

test('a signed-in password customer verifying their own number keeps their password', async () => {
  const reg = await api('POST', '/api/portal/auth/register', {
    body: { privacyAccepted: true, email: `reg651@example.com`, countryCode: '61', phone: '0400333005', name: 'Kavya Raj', password: 'kavya-password-1' }
  });
  await clearOtps('61400333005');
  await api('POST', '/api/portal/auth/request-code', { body: { countryCode: '61', phone: '0400333005' } });
  const code = lastCodeSentTo('61400333005');
  const verified = await api('POST', '/api/portal/auth/verify-code', { token: reg.body.token, body: { countryCode: '61', phone: '0400333005', code } });
  assert.equal(verified.status, 200);
  assert.equal(verified.body.profile.phoneVerified, true);
  assert.equal(verified.body.profile.hasPassword, true);
  const login = await api('POST', '/api/portal/auth/login', { body: { countryCode: '61', phone: '0400333005', password: 'kavya-password-1' } });
  assert.equal(login.status, 200);
});

test('customers can set/change their password; staff can reset one (and customers cannot)', async () => {
  await clearOtps('61400333006');
  const a = await signIn('0400333006');
  const set = await api('PUT', '/api/portal/me/password', { token: a.token, body: { newPassword: 'first-password-1' } });
  assert.equal(set.status, 200);
  const badChange = await api('PUT', '/api/portal/me/password', { token: a.token, body: { currentPassword: 'wrong', newPassword: 'second-password-2' } });
  assert.equal(badChange.status, 400);
  assert.equal(badChange.body.field, 'currentPassword');

  await db.collection('customers').insertOne({ phoneNumber: '61400333007', name: 'Called In', mode: 'CHATBOT', status: 'ACTIVE', sources: ['whatsapp'] });
  const target = await db.collection('customers').findOne({ phoneNumber: '61400333007' });
  const asCustomer = await api('POST', `/api/customers/${target._id}/portal-password`, { token: a.token, body: { password: 'temp-pass-123' } });
  assert.equal(asCustomer.status, 401);
  const reset = await api('POST', `/api/customers/${target._id}/portal-password`, { token: staffToken, body: { password: 'temp-pass-123' } });
  assert.equal(reset.status, 200);
  assert.match(reset.body.customerCode, /^CUS-\d{6}$/);
  const login = await api('POST', '/api/portal/auth/login', { body: { countryCode: '61', phone: '0400333007', password: 'temp-pass-123' } });
  assert.equal(login.status, 200);
  assert.equal(login.body.profile.phoneVerified, true);
});

// ---------- staff live event stream (WebSocket) ----------

function openWs(protocols) {
  const WebSocket = require('ws');
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://localhost:${TEST_PORT}`, protocols);
    const events = [];
    ws.on('message', (raw) => events.push(JSON.parse(raw.toString())));
    ws.on('open', () => resolve({ ok: true, ws, events }));
    ws.on('unexpected-response', (req, res) => resolve({ ok: false, status: res.statusCode }));
    ws.on('error', () => resolve({ ok: false, status: 'error' }));
  });
}

test('the staff live event stream refuses anonymous and customer connections, and delivers to staff', async () => {
  const anon = await openWs();
  assert.equal(anon.ok, false);
  assert.equal(anon.status, 401);

  const fake = await openWs(['transco-staff', 'abc.def']);
  assert.equal(fake.ok, false);

  await clearOtps('61400444001');
  const customer = await signIn('0400444001');
  const asCustomer = await openWs(['transco-staff', customer.token]);
  assert.equal(asCustomer.ok, false);
  assert.equal(asCustomer.status, 401);

  const staff = await openWs(['transco-staff', staffToken]);
  assert.equal(staff.ok, true);
  assert.equal(staff.ws.protocol, 'transco-staff');

  // A live event reaches the staff connection.
  flowiseReplyText = 'Live event check';
  await chat('agentsite-ws-check', { message: 'Hello there' });
  await new Promise(r => setTimeout(r, 500));
  assert.ok(staff.events.some(e => e.type === 'message.created'), JSON.stringify(staff.events.map(e => e.type)));
  staff.ws.close();
});

// ---------- CRM → My Transco (staff) ----------

test('staff My Transco list: staff only; lists accounts, not website visitors or WhatsApp-only contacts', async () => {
  const reg = await api('POST', '/api/portal/auth/register', {
    body: { privacyAccepted: true, email: `reg729@example.com`, countryCode: '61', phone: '0400555001', name: 'Crm Listed', password: 'crm-listed-pass' }
  });
  assert.equal(reg.status, 201);
  await db.collection('customers').insertOne({ phoneNumber: '61400555099', name: 'WhatsApp Only', mode: 'CHATBOT', status: 'ACTIVE', sources: ['whatsapp'] });

  assert.equal((await api('GET', '/api/my-transco/customers')).status, 401);
  assert.equal((await api('GET', '/api/my-transco/customers', { token: reg.body.token })).status, 401);

  const list = await api('GET', '/api/my-transco/customers', { token: staffToken });
  assert.equal(list.status, 200);
  const phones = list.body.customers.map(c => c.phoneNumber);
  assert.ok(phones.includes('61400555001'));
  assert.ok(!phones.includes('61400555099'));
  assert.ok(!list.body.customers.some(c => /^agentsite-/.test(c.phoneNumber)));
  const row = list.body.customers.find(c => c.phoneNumber === '61400555001');
  assert.equal(row.phoneVerified, false);
  assert.equal(row.hasPassword, true);
  assert.match(row.customerCode, /^CUS-\d{6}$/);
  assert.ok(list.body.stats.accounts >= 1);
  assert.equal(JSON.stringify(list.body).includes('passwordHash'), false);
});

test('staff profile shows the full history; staff verify / sign-out / unlock / edit work', async () => {
  const reg = await api('POST', '/api/portal/auth/register', {
    body: { privacyAccepted: true, email: `reg753@example.com`, countryCode: '61', phone: '0400555002', name: 'Crm Profile', password: 'crm-profile-pass' }
  });
  const record = await db.collection('customers').findOne({ phoneNumber: '61400555002' });
  await db.collection('bookings').insertOne({
    customerId: record._id, customerName: 'Crm Profile', phoneNumber: '61400555002',
    requestedDay: 'saturday', requestedTime: '12:00', requestedDateISO: '2026-10-03', channel: 'whatsapp', status: 'pending', createdAt: new Date()
  });

  // Customer (unverified) can't see the WhatsApp booking; staff can.
  assert.equal((await api('GET', '/api/portal/bookings', { token: reg.body.token })).body.bookings.length, 0);
  const detail = await api('GET', `/api/my-transco/customers/${record._id}`, { token: staffToken });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.bookings.length, 1);
  assert.equal(detail.body.bookings[0].channel, 'whatsapp');
  assert.equal(detail.body.bookings[0].declarationStatus, 'not_received');
  assert.ok(Array.isArray(detail.body.bookings[0].steps));
  assert.equal(detail.body.customer.phoneVerified, false);

  // Edit (validated the same way as the customer's own form).
  assert.equal((await api('PATCH', `/api/my-transco/customers/${record._id}`, { token: staffToken, body: { email: 'bad' } })).status, 400);
  assert.equal((await api('PATCH', `/api/my-transco/customers/${record._id}`, { token: staffToken, body: { email: 'crm@example.com', preferredLanguage: 'ta' } })).status, 200);

  // Verify phone -> customer now sees the history.
  assert.equal((await api('POST', `/api/my-transco/customers/${record._id}/verify-phone`, { token: staffToken })).status, 200);
  assert.equal((await api('GET', '/api/portal/bookings', { token: reg.body.token })).body.bookings.length, 1);

  // Sign out everywhere -> token dead.
  assert.equal((await api('POST', `/api/my-transco/customers/${record._id}/sign-out`, { token: staffToken })).status, 200);
  assert.equal((await api('GET', '/api/portal/me', { token: reg.body.token })).status, 401);

  // Unlock after lockout.
  await db.collection('customers').updateOne({ _id: record._id }, { $set: { portalLockedUntil: new Date(Date.now() + 600000) } });
  assert.equal((await api('GET', `/api/my-transco/customers/${record._id}`, { token: staffToken })).body.customer.locked, true);
  assert.equal((await api('POST', `/api/my-transco/customers/${record._id}/unlock`, { token: staffToken })).status, 200);
  const login = await api('POST', '/api/portal/auth/login', { body: { countryCode: '61', phone: '0400555002', password: 'crm-profile-pass' } });
  assert.equal(login.status, 200);
  assert.equal(login.body.profile.email, 'crm@example.com');
});

// ---------- email sign-in + phone change ----------

test('email: sign up with an email, then sign in with it (any case); wrong password is refused', async () => {
  const reg = await api('POST', '/api/portal/auth/register', {
    body: { privacyAccepted: true, countryCode: '61', phone: '0400666001', name: 'Email User', password: 'email-user-pass', email: 'Email.User@Example.com' }
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  assert.equal(reg.body.profile.email, 'email.user@example.com');

  const ok = await api('POST', '/api/portal/auth/login', { body: { email: ' EMAIL.user@example.COM ', password: 'email-user-pass' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.profile.phoneNumber, '61400666001');

  const bad = await api('POST', '/api/portal/auth/login', { body: { email: 'email.user@example.com', password: 'nope-nope-nope' } });
  const unknown = await api('POST', '/api/portal/auth/login', { body: { email: 'nobody@example.com', password: 'nope-nope-nope' } });
  assert.equal(bad.status, 401);
  assert.equal(bad.body.reason, 'wrong_password');
  assert.equal(unknown.body.reason, 'no_account');
});

test('email: one account per email — refused at sign-up and on profile/staff edits', async () => {
  const dup = await api('POST', '/api/portal/auth/register', {
    body: { privacyAccepted: true, countryCode: '61', phone: '0400666002', name: 'Second User', password: 'second-user-pass', email: 'email.user@example.com' }
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.reason, 'email_taken');
  assert.equal(await db.collection('customers').countDocuments({ phoneNumber: '61400666002' }), 0);

  const other = await api('POST', '/api/portal/auth/register', {
    body: { privacyAccepted: true, email: `reg821@example.com`, countryCode: '61', phone: '0400666003', name: 'Third User', password: 'third-user-pass' }
  });
  const clash = await api('PATCH', '/api/portal/me', { token: other.body.token, body: { email: 'EMAIL.USER@example.com' } });
  assert.equal(clash.status, 409);
  assert.equal(clash.body.field, 'email');

  const record = await db.collection('customers').findOne({ phoneNumber: '61400666003' });
  const staffClash = await api('PATCH', `/api/my-transco/customers/${record._id}`, { token: staffToken, body: { email: 'email.user@example.com' } });
  assert.equal(staffClash.status, 409);

  // Keeping your own email is fine.
  const same = await api('POST', '/api/portal/auth/login', { body: { email: 'email.user@example.com', password: 'email-user-pass' } });
  assert.equal((await api('PATCH', '/api/portal/me', { token: same.body.token, body: { email: 'email.user@example.com' } })).status, 200);
});

test('staff can change a customer\'s phone number; history stays; clashes are refused; email sign-in keeps working', async () => {
  const login = await api('POST', '/api/portal/auth/login', { body: { email: 'email.user@example.com', password: 'email-user-pass' } });
  const record = await db.collection('customers').findOne({ phoneNumber: '61400666001' });
  await db.collection('bookings').insertOne({
    customerId: record._id, customerName: 'Email User', phoneNumber: '61400666001',
    requestedDay: 'saturday', requestedTime: '12:00', requestedDateISO: '2026-10-03', channel: 'portal', createdByAccount: true, status: 'pending', createdAt: new Date()
  });

  assert.equal((await api('POST', `/api/my-transco/customers/${record._id}/change-phone`, { token: login.body.token, body: { countryCode: '61', phone: '0400666099' } })).status, 401);

  const clash = await api('POST', `/api/my-transco/customers/${record._id}/change-phone`, { token: staffToken, body: { countryCode: '61', phone: '0400666003' } });
  assert.equal(clash.status, 409);

  const changed = await api('POST', `/api/my-transco/customers/${record._id}/change-phone`, { token: staffToken, body: { countryCode: '94', phone: '0771112233' } });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(changed.body.phoneNumber, '94771112233');

  const after = await db.collection('customers').findOne({ _id: record._id });
  assert.equal(after.phoneNumber, '94771112233');
  assert.equal(after.previousPhoneNumbers[0].phoneNumber, '61400666001');

  // Same session still works and still sees the booking.
  assert.equal((await api('GET', '/api/portal/bookings', { token: login.body.token })).body.bookings.length, 1);
  // Email and new number both sign in; the old number no longer does.
  assert.equal((await api('POST', '/api/portal/auth/login', { body: { email: 'email.user@example.com', password: 'email-user-pass' } })).status, 200);
  assert.equal((await api('POST', '/api/portal/auth/login', { body: { countryCode: '94', phone: '0771112233', password: 'email-user-pass' } })).status, 200);
  assert.equal((await api('POST', '/api/portal/auth/login', { body: { countryCode: '61', phone: '0400666001', password: 'email-user-pass' } })).status, 401);
});

test('website country pages: the country reaches the assistant once, never as a saved message', async () => {
  const sessionId = `agentsite-country-${Date.now()}`;
  const ask = async (message, country) => {
    flowiseRequests = [];
    const res = await chat(sessionId, country ? { message, country } : { message });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(flowiseRequests.length, 1);
    return flowiseRequests[0].question;
  };

  // First question from the Sri Lanka page carries the country…
  assert.equal(await ask('How much for door delivery?', 'sri_lanka'), "I'm shipping to Sri Lanka. How much for door delivery?");
  // …follow-ups (or another visit to the same page) don't repeat it.
  assert.equal(await ask('And for 2 boxes?', 'sri_lanka'), 'And for 2 boxes?');
  // Switching to the India page tells the assistant once more.
  assert.equal(await ask('What about India?', 'india'), "I'm shipping to India. What about India?");
  // Saying the country themselves counts — no doubled phrase afterwards.
  assert.equal(await ask("I'm shipping to Sri Lanka"), "I'm shipping to Sri Lanka");
  assert.equal(await ask('Door delivery price?', 'sri_lanka'), 'Door delivery price?');
  // Unknown values from an old/odd page are ignored, not an error.
  assert.equal(await ask('Hello again', 'narnia'), 'Hello again');

  // The transcript holds only what the visitor actually typed.
  const visitor = await db.collection('customers').findOne({ sessionId, channel: 'website' });
  const said = (await db.collection('messages').find({ customerId: visitor._id, senderType: 'CUSTOMER' }).toArray()).map(m => m.content);
  assert.deepEqual(said, ['How much for door delivery?', 'And for 2 boxes?', 'What about India?', "I'm shipping to Sri Lanka", 'Door delivery price?', 'Hello again']);
});

test('declaration: sender details are remembered only for the account holder, receivers are suggested next time, staff can print it', async () => {
  await clearOtps('61400777001');
  const me = await signIn('0400777001');
  await api('PATCH', '/api/portal/me', { token: me.token, body: { name: 'Decla Ration', email: 'decla@example.com' } });

  // First booking: nothing saved yet, so the form is pre-filled from the profile.
  let options = await api('GET', '/api/portal/booking-options', { token: me.token });
  assert.equal(options.body.declaration.senderSaved, false);
  assert.equal(options.body.declaration.sender.fullName, 'Decla Ration');
  assert.equal(options.body.declaration.sender.email, 'decla@example.com');
  assert.equal(options.body.declaration.sender.mobile, '+61400777001');
  assert.deepEqual(options.body.declaration.receivers, []);

  // Every field is required — a missing receiver email is refused and named.
  const noEmail = await api('POST', '/api/portal/bookings', {
    token: me.token,
    body: { country: 'sri_lanka', service: 'sea', items: [{ type: 'tea_chest', qty: 1 }], ...decl('Kandy', { receiver: { email: '' } }), deliveryType: 'collect', dropOff: nextDropOff(options.body) }
  });
  assert.equal(noEmail.status, 400);
  assert.equal(noEmail.body.field, 'receiver.email');
  const badId = await api('POST', '/api/portal/bookings', {
    token: me.token,
    body: { country: 'sri_lanka', service: 'sea', items: [{ type: 'tea_chest', qty: 1 }], ...decl('Kandy', { receiver: { idNumber: '12' } }), deliveryType: 'collect', dropOff: nextDropOff(options.body) }
  });
  assert.equal(badId.body.field, 'receiver.idNumber');

  // Collect from warehouse: no separate delivery location — the receiver's town is the destination.
  const first = await api('POST', '/api/portal/bookings', {
    token: me.token,
    body: {
      country: 'sri_lanka', service: 'sea', items: [{ type: 'tea_chest', qty: 1 }], deliveryType: 'collect', dropOff: nextDropOff(options.body),
      ...decl('Kandy', { sender: { fullName: 'Decla Ration Perera', address: '5 Home St, Blacktown NSW 2148' } })
    }
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.booking.destination, 'Kandy');
  assert.equal(first.body.booking.declaration.status, 'submitted');
  assert.equal(first.body.booking.declaration.receiver.fullName, 'Rita Receiver');
  // The customer's own view never echoes the receiver's ID number back.
  assert.ok(!JSON.stringify(first.body).includes('199012345678'));

  // Second booking: the account holder's details are now the saved ones, and the receiver is suggested.
  options = await api('GET', '/api/portal/booking-options', { token: me.token });
  assert.equal(options.body.declaration.senderSaved, true);
  assert.equal(options.body.declaration.sender.fullName, 'Decla Ration Perera');
  assert.equal(options.body.declaration.receivers.length, 1);
  const saved = options.body.declaration.receivers[0];
  assert.equal(saved.idNumber, pii.mask('199012345678'), 'customers see their saved numbers masked');
  assert.equal(saved.country, 'sri_lanka');

  // Someone else sends this time: their details must not replace the saved ones.
  // Same receiver again (by ID number) updates the entry instead of duplicating it.
  const second = await api('POST', '/api/portal/bookings', {
    token: me.token,
    body: {
      country: 'sri_lanka', service: 'sea', items: [{ type: 'gift_box', qty: 1 }], deliveryType: 'door', dropOff: nextDropOff(options.body),
      ...decl('Kandy', { sender: { isMe: false, fullName: 'Cousin Sender', email: 'cousin@example.com' }, receiver: { address: '14 New Temple Rd' } })
    }
  });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  options = await api('GET', '/api/portal/booking-options', { token: me.token });
  assert.equal(options.body.declaration.sender.fullName, 'Decla Ration Perera');
  assert.equal(options.body.declaration.receivers.length, 1);
  assert.equal(options.body.declaration.receivers[0].address, '14 New Temple Rd');

  // Staff: full details on the customer page and a print endpoint; customers can't reach it.
  const record = await db.collection('customers').findOne({ phoneNumber: '61400777001' });
  const detail = await api('GET', `/api/my-transco/customers/${record._id}`, { token: staffToken });
  const staffBooking = detail.body.bookings.find(b => b.id === second.body.booking.id);
  assert.equal(staffBooking.sender.fullName, 'Cousin Sender');
  assert.equal(staffBooking.senderIsAccountHolder, false);
  assert.equal(staffBooking.receiver.idNumber, pii.mask('199012345678'), 'masked in the CRM list; full in the booking');
  assert.ok(staffBooking.declarationSubmittedAt);

  assert.equal((await api('GET', `/api/my-transco/bookings/${second.body.booking.id}/declaration`, { token: me.token })).status, 401);
  const print = await api('GET', `/api/my-transco/bookings/${second.body.booking.id}/declaration`, { token: staffToken });
  assert.equal(print.status, 200, JSON.stringify(print.body));
  assert.equal(print.body.declaration.bookingCode, second.body.booking.code);
  assert.equal(print.body.declaration.sender.fullName, 'Cousin Sender');
  assert.equal(print.body.declaration.receiver.town, 'Kandy');
  assert.equal(print.body.declaration.delivery, 'Door delivery');
  assert.deepEqual(print.body.declaration.items, [{ type: 'gift_box', label: 'Gift Box', qty: 1 }]);
  assert.equal(print.body.declaration.customer.phoneNumber, '61400777001');
  assert.equal(print.body.declaration.customer.id, String(record._id));
  assert.equal((await api('GET', `/api/my-transco/bookings/${new ObjectId()}/declaration`, { token: staffToken })).status, 404);
});

test('dashboard: counts declarations to check and BLs to assign from real bookings', async () => {
  const before = (await api('GET', '/api/dashboard/summary', { token: staffToken })).body;
  assert.equal(typeof before.declarationsToCheck, 'number');
  assert.equal(typeof before.blsToAssign, 'number');
  assert.equal(typeof before.conversationsWaiting, 'number');
  assert.ok(Array.isArray(before.todaysDropOffs));

  // A fresh online booking adds one declaration to check…
  await clearOtps('61400777002');
  const me = await signIn('0400777002');
  const options = await api('GET', '/api/portal/booking-options', { token: me.token });
  const made = await api('POST', '/api/portal/bookings', {
    token: me.token,
    body: { country: 'sri_lanka', service: 'sea', items: [{ type: 'tea_chest', qty: 1 }], ...decl('Galle'), deliveryType: 'collect', dropOff: nextDropOff(options.body) }
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  let now = (await api('GET', '/api/dashboard/summary', { token: staffToken })).body;
  assert.equal(now.declarationsToCheck, before.declarationsToCheck + 1);

  // …checking it removes it; boxes received without a BL adds one BL to assign.
  await api('PATCH', `/api/bookings/${made.body.booking.id}`, { token: staffToken, body: { declarationStatus: 'received', warehouseStatus: 'received' } });
  now = (await api('GET', '/api/dashboard/summary', { token: staffToken })).body;
  assert.equal(now.declarationsToCheck, before.declarationsToCheck);
  assert.equal(now.blsToAssign, before.blsToAssign + 1);

  // Staff only.
  assert.equal((await api('GET', '/api/dashboard/summary', { token: me.token })).status, 401);
});

test('staff customer endpoints never send sign-in secrets, and flag online accounts', async () => {
  const record = await db.collection('customers').findOne({ passwordHash: { $exists: true } });
  assert.ok(record, 'a customer with a password exists from earlier tests');

  const list = await api('GET', '/api/customers', { token: staffToken });
  assert.equal(list.status, 200);
  const raw = JSON.stringify(list.body);
  assert.ok(!raw.includes('passwordHash'), 'list must not include password hashes');
  assert.ok(!raw.includes('portalTokenVersion'));
  const listed = (list.body.customers || list.body).find(c => String(c._id) === String(record._id));
  assert.equal(listed.hasOnlineAccount, true);

  const profile = await api('GET', `/api/customers/${record._id}/profile`, { token: staffToken });
  assert.equal(profile.status, 200);
  assert.ok(!JSON.stringify(profile.body).includes('passwordHash'));
  assert.equal(profile.body.customer.hasOnlineAccount, true);
  assert.ok(profile.body.customer.customerCode);
});

test('staff can edit a booking after drop-off (boxes, receiver), with validation and a change record', async () => {
  await clearOtps('61400777003');
  const me = await signIn('0400777003');
  const options = await api('GET', '/api/portal/booking-options', { token: me.token });
  const made = await api('POST', '/api/portal/bookings', {
    token: me.token,
    body: { country: 'sri_lanka', service: 'sea', items: [{ type: 'tea_chest', qty: 1 }], ...decl('Kandy'), deliveryType: 'collect', dropOff: nextDropOff(options.body) }
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = made.body.booking.id;

  // Customers can't reach the staff edit endpoints.
  assert.equal((await api('GET', `/api/my-transco/bookings/${id}/edit`, { token: me.token })).status, 401);
  assert.equal((await api('PATCH', `/api/my-transco/bookings/${id}/details`, { token: me.token, body: { items: [] } })).status, 401);

  const edit = await api('GET', `/api/my-transco/bookings/${id}/edit`, { token: staffToken });
  assert.equal(edit.status, 200);
  assert.equal(edit.body.booking.country, 'sri_lanka');
  assert.ok(edit.body.booking.itemTypes.some(t => t.key === 'gift_box'));
  assert.deepEqual(edit.body.booking.items, [{ type: 'tea_chest', qty: 1 }]);

  // Bad input is refused and nothing changes.
  const bad = await api('PATCH', `/api/my-transco/bookings/${id}/details`, { token: staffToken, body: { items: [{ type: 'tv_huge', qty: 1 }] } });
  assert.equal(bad.status, 400);
  const badPerson = await api('PATCH', `/api/my-transco/bookings/${id}/details`, { token: staffToken, body: { receiver: { ...decl('Kandy').receiver, idNumber: '1' } } });
  assert.equal(badPerson.body.field, 'receiver.idNumber');

  // The customer brought 2 tea chests + a gift box, and a different town.
  const saved = await api('PATCH', `/api/my-transco/bookings/${id}/details`, {
    token: staffToken,
    body: { items: [{ type: 'tea_chest', qty: 2 }, { type: 'gift_box', qty: 1 }], receiver: { ...decl('Galle').receiver, fullName: 'Rita Receiver-Perera' }, deliveryType: 'door' }
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.changed.sort(), ['boxes', 'delivery', 'receiver']);

  const stored = await db.collection('bookings').findOne({ _id: new ObjectId(id) });
  assert.equal(stored.boxSummary, '2 Tea Chests, 1 Gift Box');
  assert.equal(stored.boxCount, 3);
  assert.equal(stored.destination, 'Galle');
  assert.equal(stored.receiver.fullName, 'Rita Receiver-Perera');
  assert.equal(stored.staffEdits.length, 1);
  assert.deepEqual(stored.staffEdits[0].changed.sort(), ['boxes', 'delivery', 'receiver']);

  // The printout and the customer's own view both show the new details.
  const print = await api('GET', `/api/my-transco/bookings/${id}/declaration`, { token: staffToken });
  assert.equal(print.body.declaration.receiver.town, 'Galle');
  assert.equal(print.body.declaration.itemsText, '2 Tea Chests, 1 Gift Box');
  const mine = await api('GET', `/api/portal/bookings/${id}`, { token: me.token });
  assert.equal(mine.body.booking.items, '2 Tea Chests, 1 Gift Box');
});

test('a signed-in website chat is recognised in Conversations: real name, phone and customer number, kept in sync', async () => {
  await clearOtps('61400777004');
  const me = await signIn('0400777004');
  await api('PATCH', '/api/portal/me', { token: me.token, body: { name: 'Web Chatter' } });
  const sessionId = `agentsite-linked-${Date.now()}`;

  flowiseReplyText = 'Hello!';
  assert.equal((await chat(sessionId, { message: 'hi there' }, me.token)).status, 200);

  const list = await api('GET', '/api/customers', { token: staffToken });
  const rows = list.body.customers || list.body;
  const session = rows.find(c => c.sessionId === sessionId);
  assert.ok(session, 'the website chat appears in Conversations');
  assert.equal(session.name, 'Web Chatter');
  assert.equal(session.linkedAccount.phoneNumber, '61400777004');
  assert.equal(session.linkedAccount.name, 'Web Chatter');
  assert.ok(session.linkedAccount.customerCode);
  assert.ok(!JSON.stringify(list.body).includes('passwordHash'));

  // The customer renames themselves in My Transco — the chat follows.
  await api('PATCH', '/api/portal/me', { token: me.token, body: { name: 'Web Chatter Perera' } });
  await chat(sessionId, { message: 'one more question' }, me.token);
  const again = (await api('GET', '/api/customers', { token: staffToken })).body;
  const renamed = (again.customers || again).find(c => c.sessionId === sessionId);
  assert.equal(renamed.name, 'Web Chatter Perera');

  // The profile of the chat record points at the real account.
  const profile = await api('GET', `/api/customers/${session._id}/profile`, { token: staffToken });
  assert.equal(profile.body.customer.linkedAccount.phoneNumber, '61400777004');
});

test('shipping calendar: staff manage dates, the website reads upcoming ones without signing in', async () => {
  const iso = (days) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };

  // Staff only for management.
  assert.equal((await api('GET', '/api/schedule?country=sri_lanka')).status, 401);
  assert.equal((await api('POST', '/api/schedule', { body: { country: 'sri_lanka', cutoff: iso(10) } })).status, 401);

  const add = (body) => api('POST', '/api/schedule', { token: staffToken, body });
  const a = await add({ country: 'sri_lanka', cutoff: iso(10), seaArrival: iso(45), airArrival: iso(20) });
  assert.equal(a.status, 201, JSON.stringify(a.body));
  const b = await add({ country: 'sri_lanka', cutoff: iso(40), seaArrival: iso(75), airArrival: null, note: 'Christmas run' });
  assert.equal(b.status, 201);
  await add({ country: 'sri_lanka', cutoff: iso(-5), seaArrival: iso(30) }); // already past
  await add({ country: 'india', cutoff: iso(12), seaArrival: iso(50) });

  // Validation and duplicates.
  assert.equal((await add({ country: 'sri_lanka', cutoff: iso(10) })).status, 409);
  const early = await add({ country: 'sri_lanka', cutoff: iso(20), seaArrival: iso(5) });
  assert.equal(early.status, 400);
  assert.equal(early.body.field, 'seaArrival');
  assert.equal((await add({ country: 'nowhere', cutoff: iso(20) })).status, 400);
  assert.equal((await add({ country: 'sri_lanka', cutoff: '2026-02-31' })).status, 400);

  // Website: no sign-in, upcoming only, soonest first, just this country.
  const pub = await api('GET', '/api/public/schedule?country=sri_lanka');
  assert.equal(pub.status, 200);
  assert.deepEqual(pub.body.dates.map(d => d.cutoff), [iso(10), iso(40)]);
  assert.equal(pub.body.dates[0].airArrival, iso(20));
  assert.equal(pub.body.dates[1].airArrival, null);
  assert.equal(pub.body.dates[1].note, 'Christmas run');

  // Edit + delete.
  const edited = await api('PATCH', `/api/schedule/${a.body.date.id}`, { token: staffToken, body: { airArrival: iso(22) } });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.date.airArrival, iso(22));
  assert.equal((await api('DELETE', `/api/schedule/${b.body.date.id}`, { token: staffToken })).status, 204);
  const after = await api('GET', '/api/public/schedule?country=sri_lanka');
  assert.deepEqual(after.body.dates.map(d => d.cutoff), [iso(10)]);

  // Staff list includes the recent past (for reference).
  const staffList = await api('GET', '/api/schedule?country=sri_lanka', { token: staffToken });
  assert.ok(staffList.body.dates.some(d => d.cutoff === iso(-5)));
});

test('chat answers schedule questions from the shipping calendar, not the AI', async () => {
  // Uses the calendar entries added in the previous test (Sri Lanka + India).
  const sessionId = `agentsite-schedule-${Date.now()}`;

  flowiseRequests = [];
  const sl = await chat(sessionId, { message: 'What is your shipping schedule?', country: 'sri_lanka' });
  assert.equal(sl.status, 200, JSON.stringify(sl.body));
  assert.equal(flowiseRequests.length, 0, 'the AI is not asked');
  assert.match(sl.body.reply, /Shipping calendar — Sri Lanka/);
  assert.match(sl.body.reply, /Next cutoff:/);
  assert.match(sl.body.reply, /Sea freight arrives/);
  assert.match(sl.body.reply, /Air freight arrives/);
  assert.doesNotMatch(sl.body.reply, /India/);

  // A country named in the question wins over the page.
  const india = await chat(sessionId, { message: 'when is the next shipment to India?', country: 'sri_lanka' });
  assert.match(india.body.reply, /Shipping calendar — India/);

  // A country named earlier in the chat → only that calendar.
  const chosenSession = `agentsite-schedule-chosen-${Date.now()}`;
  flowiseReplyText = 'AI reply';
  await chat(chosenSession, { message: 'I want to send 3 boxes to India' });
  const chosen = await chat(chosenSession, { message: 'Can i see the shipping schedule' });
  assert.match(chosen.body.reply, /Shipping calendar — India/);
  assert.doesNotMatch(chosen.body.reply, /Sri Lanka/);
  flowiseRequests = [];

  // Asked in Sinhala → answered in Sinhala.
  const si = await chat(sessionId, { message: 'ඔබේ shipping කාලසටහන මොකක්ද?', country: 'sri_lanka' });
  assert.match(si.body.reply, /Shipping දින දර්ශනය/);
  assert.equal(flowiseRequests.length, 0);

  // Not schedule questions → the AI, as before.
  flowiseReplyText = 'AI reply';
  await chat(sessionId, { message: 'When will my shipment arrive?', country: 'sri_lanka' });
  await chat(sessionId, { message: 'How much for 2 tea chests?', country: 'sri_lanka' });
  assert.equal(flowiseRequests.length, 2);

  // The answer is in the transcript staff see.
  const visitor = await db.collection('customers').findOne({ sessionId, channel: 'website' });
  const botMessages = await db.collection('messages').find({ customerId: visitor._id, senderType: 'CHATBOT' }).toArray();
  assert.ok(botMessages.some(m => /Shipping calendar — Sri Lanka/.test(m.content)));
});

// ---------- walk-in drop-offs (Saturday customers without a booking) ----------

function walkInForm(overrides = {}) {
  return {
    country: 'sri_lanka',
    service: 'sea',
    sender: { fullName: 'Walk In Sender', address: 'Unit 3, 18 Sorrell Street, Parramatta NSW 2150', mobile: '0477 642 088', email: 'walkin@example.com', idNumber: 'n10388128' },
    receiver: { fullName: 'Walk In Receiver', address: '83/B/2/1, Mathgamuwa', town: 'Kadugannawa', mobile: '+94 76 107 2332', email: 'receiver@example.com', idNumber: 'N10388128' },
    items: [{ type: 'tea_chest', qty: 1 }],
    deliveryType: 'collect',
    contents: [{ description: 'Chocolate', condition: 'new', qty: 5, value: 20 }, { description: 'Clothes', condition: 'used', qty: 10, value: 30 }],
    insurance: false,
    declarationAccepted: true,
    signedName: 'Walk In Sender',
    signatureImage: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    ...overrides
  };
}

test('walk-in form: checks the details and needs the sender Passport/NIC for Sri Lanka', async () => {
  const noId = await api('POST', '/api/public/dropoff', { body: walkInForm({ sender: { ...walkInForm().sender, idNumber: '' } }) });
  assert.equal(noId.status, 400);
  assert.equal(noId.body.field, 'sender.idNumber');

  const noDeclaration = await api('POST', '/api/public/dropoff', { body: walkInForm({ declarationAccepted: false }) });
  assert.equal(noDeclaration.status, 400);
  assert.equal(noDeclaration.body.field, 'declarationAccepted');

  const noContents = await api('POST', '/api/public/dropoff', { body: walkInForm({ contents: [] }) });
  assert.equal(noContents.status, 400);
  assert.equal(noContents.body.field, 'contents');

  const badSignature = await api('POST', '/api/public/dropoff', { body: walkInForm({ signatureImage: 'javascript:alert(1)' }) });
  assert.equal(badSignature.status, 400);

  // India doesn't need the sender's Passport/NIC.
  const india = await api('POST', '/api/public/dropoff', {
    body: walkInForm({ country: 'india', items: [{ type: 'general', qty: 1 }], sender: { ...walkInForm().sender, idNumber: '' } })
  });
  assert.equal(india.status, 201, JSON.stringify(india.body));
});

test('walk-in form: a submission is a claim only — no customer is linked or created until staff finalise', async () => {
  const countBefore = await db.collection('customers').countDocuments({ phoneNumber: '61477642088' });
  const res = await api('POST', '/api/public/dropoff', { body: walkInForm() });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.match(res.body.bookingCode, /^BK-\d{6}$/);
  // Nothing personal comes back to the (public) page.
  assert.deepEqual(Object.keys(res.body).sort(), ['bookingCode', 'submittedAt']);

  const b = await db.collection('bookings').findOne({ bookingCode: res.body.bookingCode });
  assert.equal(b.channel, 'walk_in');
  assert.equal(b.customerId, null);
  assert.equal(b.status, 'pending');
  assert.equal(b.walkIn.status, 'submitted');
  assert.equal(pii.open(b.sender.idNumber), 'N10388128');
  assert.equal(b.contents.length, 2);
  assert.equal(await db.collection('customers').countDocuments({ phoneNumber: '61477642088' }), countBefore);

  // In the staff list, without the signature image.
  const list = await api('GET', '/api/bookings', { token: staffToken });
  const listed = list.body.bookings.find(x => x.bookingCode === res.body.bookingCode);
  assert.ok(listed);
  assert.equal(listed.signature.image, undefined);
  assert.equal(listed.signature.name, 'Walk In Sender');

  // An unconfirmed walk-in (no customer yet) never breaks the staff lists.
  const customersList = await api('GET', '/api/customers', { token: staffToken });
  assert.equal(customersList.status, 200, JSON.stringify(customersList.body));

  // Walk-ins never use up an appointment slot.
  const count = await api('GET', `/api/bookings/count?day=${b.requestedDay}`, { token: staffToken });
  const appointments = await db.collection('bookings').countDocuments({ requestedDay: b.requestedDay, status: { $nin: ['cancelled', 'completed'] }, channel: { $ne: 'walk_in' } });
  assert.equal(count.body.count, appointments);
});

test('walk-in finalise: staff only; links/creates the customer by phone and records office-use figures', async () => {
  const res = await api('POST', '/api/public/dropoff', { body: walkInForm({ sender: { ...walkInForm().sender, mobile: '+61 400 555 777', email: 'newwalkin@example.com' } }) });
  const b = await db.collection('bookings').findOne({ bookingCode: res.body.bookingCode });

  const anonymous = await api('POST', `/api/walk-ins/${b._id}/finalise`, { body: {} });
  assert.equal(anonymous.status, 401);

  // The declaration is confirmed once its BL is assigned — no BL, no finalise,
  // and nothing changes (no customer is created either).
  const noBl = await api('POST', `/api/walk-ins/${b._id}/finalise`, { token: staffToken, body: { weight: 10, contentValues: [70, 50] } });
  assert.equal(noBl.status, 400);
  assert.equal(noBl.body.field, 'hblNumber');
  assert.equal((await db.collection('bookings').findOne({ _id: b._id })).walkIn.status, 'submitted');
  assert.equal(await db.collection('customers').countDocuments({ phoneNumber: '61400555777' }), 0);

  // The customer gives each item's value; staff still confirm a value
  // for every item before confirming.
  assert.equal(b.contents[0].value, 20);
  const noValues = await api('POST', `/api/walk-ins/${b._id}/finalise`, { token: staffToken, body: { hblNumber: 'WALKIN-001', contentValues: [] } });
  assert.equal(noValues.status, 400);
  assert.equal(noValues.body.field, 'contentValues');
  const oneValue = await api('POST', `/api/walk-ins/${b._id}/finalise`, { token: staffToken, body: { hblNumber: 'WALKIN-001', contentValues: [70, ''] } });
  assert.equal(oneValue.status, 400);
  assert.equal(oneValue.body.index, 1);
  assert.equal((await db.collection('bookings').findOne({ _id: b._id })).walkIn.status, 'submitted');

  // A BL already used by someone else is refused, again changing nothing.
  const taken = await db.collection('shipments').insertOne({ shipmentNumber: 'SHP-TEST-TAKEN', hblNumber: 'WALKIN-TAKEN', customerId: new ObjectId(), status: 'cargo_received' });
  const clash = await api('POST', `/api/walk-ins/${b._id}/finalise`, { token: staffToken, body: { hblNumber: 'WALKIN-TAKEN', contentValues: [70, 50] } });
  assert.equal(clash.status, 409);
  assert.equal((await db.collection('bookings').findOne({ _id: b._id })).walkIn.status, 'submitted');
  assert.equal(await db.collection('customers').countDocuments({ phoneNumber: '61400555777' }), 0);
  await db.collection('shipments').deleteOne({ _id: taken.insertedId });

  const done = await api('POST', `/api/walk-ins/${b._id}/finalise`, {
    token: staffToken,
    body: { hblNumber: 'WALKIN-001', contentValues: [70, 50], weight: 28.5, cbm: 0.12, officeUse: { freight: 75, pickup: 0, doorToDoor: 0, discount: 5 }, collectionCentre: 'Wattala' }
  });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.ok(done.body.customerId);
  assert.equal(done.body.hblNumber, 'WALKIN-001');

  const after = await db.collection('bookings').findOne({ _id: b._id });
  const shipment = await db.collection('shipments').findOne({ bookingId: b._id });
  assert.equal(shipment.hblNumber, 'WALKIN-001');
  assert.equal(String(shipment.customerId), String(after.customerId));
  assert.equal(after.shipmentId, String(shipment._id));
  assert.equal(after.status, 'completed');
  assert.equal(after.warehouseStatus, 'received');
  assert.equal(after.declarationStatus, 'received');
  assert.equal(after.walkIn.status, 'finalised');
  assert.equal(after.officeUse.total, 70);
  assert.equal(after.price, 70);
  assert.equal(after.weight, 28.5);

  const customer = await db.collection('customers').findOne({ phoneNumber: '61400555777' });
  assert.ok(customer, 'a new customer was created for the new number');
  assert.equal(String(after.customerId), String(customer._id));
  assert.equal(customer.name, 'Walk In Sender');
  assert.ok(customer.sources.includes('walk_in'));
  assert.equal(customer.savedReceivers[0].fullName, 'Walk In Receiver');
  assert.deepEqual(after.contents.map(c => c.value), [70, 50]);

  // Confirming makes them a My Transco account (sign in with a WhatsApp
  // code), with the details staff checked; it shows in Online Accounts.
  assert.ok(customer.portalJoinedAt, 'a My Transco account was created');
  assert.match(customer.customerCode, /^CUS-\d{6}$/);
  assert.equal(customer.email, 'newwalkin@example.com');
  assert.deepEqual(customer.address, { line1: 'Unit 3, 18 Sorrell Street', suburb: 'Parramatta', state: 'NSW', postcode: '2150' });
  assert.equal(pii.open(customer.senderDetails.idNumber), 'N10388128');
  const accounts = await api('GET', '/api/my-transco/customers', { token: staffToken });
  assert.ok(JSON.stringify(accounts.body).includes(String(customer._id)));
  // ...and they find it in My Transco after signing in with their number.
  const walkInAccount = await signIn('0400555777');
  const portalSummary = await api('GET', '/api/portal/summary', { token: walkInAccount.token });
  assert.equal(portalSummary.body.latestBl.blNumber, 'WALKIN-001');
  const defaults = await api('GET', '/api/portal/booking-options', { token: walkInAccount.token });
  assert.equal(defaults.body.declaration.sender.idNumber, pii.mask('N10388128'));
  assert.equal(defaults.body.declaration.receivers[0].fullName, 'Walk In Receiver');

  // Next time from the same phone, staff see "Returning".
  const again1 = await api('POST', '/api/public/dropoff', { body: walkInForm({ sender: { ...walkInForm().sender, mobile: '+61 400 555 777' } }) });
  assert.equal((await db.collection('bookings').findOne({ bookingCode: again1.body.bookingCode })).walkIn.returning, true);
  assert.equal((await db.collection('bookings').findOne({ _id: b._id })).walkIn.returning, false);

  // Finalising again (e.g. fixing a figure) needs no BL now, keeps the
  // charges and doesn't make a second customer.
  const again = await api('POST', `/api/walk-ins/${b._id}/finalise`, { token: staffToken, body: { weight: 30 } });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.hblNumber, 'WALKIN-001');
  assert.equal((await db.collection('bookings').findOne({ _id: b._id })).officeUse.total, 70);
  assert.equal(await db.collection('customers').countDocuments({ phoneNumber: '61400555777' }), 1);

  // An existing customer (same phone) is linked, not duplicated.
  const existing = await db.collection('customers').insertOne({ phoneNumber: '61400555888', name: '61400555888', mode: 'CHATBOT', status: 'ACTIVE', sources: ['whatsapp'] });
  const res2 = await api('POST', '/api/public/dropoff', { body: walkInForm({ sender: { ...walkInForm().sender, mobile: '0400 555 888' } }) });
  const b2 = await db.collection('bookings').findOne({ bookingCode: res2.body.bookingCode });
  const done2 = await api('POST', `/api/walk-ins/${b2._id}/finalise`, { token: staffToken, body: { hblNumber: 'WALKIN-002', contentValues: [10, 0] } });
  assert.equal(done2.status, 200, JSON.stringify(done2.body));
  assert.equal(done2.body.customerId, String(existing.insertedId));
  const linked = await db.collection('customers').findOne({ _id: existing.insertedId });
  assert.equal(linked.name, 'Walk In Sender', 'a phone-number-only name is replaced with the real one');

  // Everything the printout needs, signature included.
  const print = await api('GET', `/api/my-transco/bookings/${b._id}/declaration`, { token: staffToken });
  assert.equal(print.status, 200);
  const d = print.body.declaration;
  assert.equal(d.serviceKey, 'sea');
  assert.equal(d.items[0].type, 'tea_chest');
  assert.equal(d.contents[1].condition, 'used');
  assert.equal(d.insurance, false);
  assert.match(d.signature.image, /^data:image\/png;base64,/);
  assert.equal(d.officeUse.total, 70);
  assert.equal(d.walkIn.status, 'finalised');
  assert.equal(d.blNumber, 'WALKIN-001');
  assert.equal(d.declarationStatus, 'received');

  // The filled original form as a PDF (staff only).
  const pdfNoAuth = await fetch(`${BASE_URL}/api/forms/${b._id}/declaration.pdf`);
  assert.equal(pdfNoAuth.status, 401);
  const pdfRes = await fetch(`${BASE_URL}/api/forms/${b._id}/declaration.pdf`, { headers: { Authorization: `Bearer ${staffToken}` } });
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
  assert.match(pdfRes.headers.get('content-disposition'), /Shipping-Declaration-BL-WALKIN-001\.pdf/);
  assert.equal(Buffer.from(await pdfRes.arrayBuffer()).subarray(0, 4).toString(), '%PDF');

  // Every form for the booking in one PDF: Sri Lanka → declaration + UPB
  // customs form + delivery agreement (3 pages for up to 20 items).
  const { PDFDocument } = require('pdf-lib');
  const allRes = await fetch(`${BASE_URL}/api/forms/${b._id}/forms.pdf`, { headers: { Authorization: `Bearer ${staffToken}` } });
  assert.equal(allRes.status, 200);
  assert.equal((await PDFDocument.load(Buffer.from(await allRes.arrayBuffer()))).getPageCount(), 3);
  // The list of forms, and each one on its own (for preview / printing one).
  const list = await api('GET', `/api/forms/${b._id}/list`, { token: staffToken });
  assert.deepEqual(list.body.forms.map(f => f.key), ['declaration', 'upb', 'delivery']);
  for (const key of ['declaration', 'upb', 'delivery']) {
    const one = await fetch(`${BASE_URL}/api/forms/${b._id}/forms/${key}`, { headers: { Authorization: `Bearer ${staffToken}` } });
    assert.equal(one.status, 200, key);
    assert.equal((await PDFDocument.load(Buffer.from(await one.arrayBuffer()))).getPageCount(), 1, key);
  }
  const notThisOne = await fetch(`${BASE_URL}/api/forms/${b._id}/forms/packing`, { headers: { Authorization: `Bearer ${staffToken}` } });
  assert.equal(notThisOne.status, 404, 'no India packing list on a Sri Lanka booking');
  // India → declaration + packing list.
  const india = await api('POST', '/api/public/dropoff', {
    body: walkInForm({ country: 'india', items: [{ type: 'general', qty: 1 }], sender: { ...walkInForm().sender, idNumber: '' } })
  });
  const indiaId = (await db.collection('bookings').findOne({ bookingCode: india.body.bookingCode }))._id;
  const indiaRes = await fetch(`${BASE_URL}/api/forms/${indiaId}/forms.pdf`, { headers: { Authorization: `Bearer ${staffToken}` } });
  assert.equal((await PDFDocument.load(Buffer.from(await indiaRes.arrayBuffer()))).getPageCount(), 2);

  // "Send email" only after a BL; here email isn't set up, so it says so
  // honestly and records nothing.
  const unconfirmed = await api('POST', '/api/public/dropoff', { body: walkInForm() });
  const unconfirmedId = (await db.collection('bookings').findOne({ bookingCode: unconfirmed.body.bookingCode }))._id;
  const tooEarly = await api('POST', `/api/forms/${unconfirmedId}/send-email`, { token: staffToken });
  assert.equal(tooEarly.status, 400);
  const noEmailSetup = await api('POST', `/api/forms/${b._id}/send-email`, { token: staffToken });
  assert.equal(noEmailSetup.status, 503);
  assert.equal((await db.collection('bookings').findOne({ _id: b._id })).formEmails, undefined);
});

test('assigning a BL to any booking confirms its declaration', async () => {
  const c = await db.collection('customers').insertOne({ phoneNumber: '61400555999', name: 'BL Rule', mode: 'CHATBOT', status: 'ACTIVE' });
  const bk = await db.collection('bookings').insertOne({
    customerId: c.insertedId, customerName: 'BL Rule', phoneNumber: '61400555999', requestedDay: 'saturday', requestedTime: '11:00',
    status: 'completed', declarationSubmittedAt: new Date(), declarationStatus: 'not_received', createdAt: new Date()
  });
  const res = await api('POST', `/api/bookings/${bk.insertedId}/bl`, { token: staffToken, body: { hblNumber: 'BLRULE-1' } });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const after = await db.collection('bookings').findOne({ _id: bk.insertedId });
  assert.equal(after.declarationStatus, 'received');
  assert.equal(after.warehouseStatus, 'received');
});

test('staff edits keep the walk-in sender Passport/NIC and home phone', async () => {
  const res = await api('POST', '/api/public/dropoff', { body: walkInForm({ sender: { ...walkInForm().sender, homePhone: '02 9600 1234' } }) });
  const b = await db.collection('bookings').findOne({ bookingCode: res.body.bookingCode });
  const edit = await api('PATCH', `/api/my-transco/bookings/${b._id}/details`, {
    token: staffToken,
    body: { sender: { fullName: 'Walk In Sender Fixed', address: b.sender.address, mobile: b.sender.mobile, email: b.sender.email } }
  });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  const after = await db.collection('bookings').findOne({ _id: b._id });
  assert.equal(after.sender.fullName, 'Walk In Sender Fixed');
  assert.equal(pii.open(after.sender.idNumber), 'N10388128');
  assert.equal(after.sender.homePhone, '02 9600 1234');
});

test('My Transco bookings collect the full declaration; at drop-off staff only value items and assign the BL', async () => {
  const acct = await signIn('0400555321');
  const options = await api('GET', '/api/portal/booking-options', { token: acct.token });
  const base = { country: 'sri_lanka', service: 'sea', items: [{ type: 'tea_chest', qty: 1 }], deliveryType: 'collect', dropOff: nextDropOff(options.body) };

  // The whole declaration is needed to book.
  const noItems = await api('POST', '/api/portal/bookings', { token: acct.token, body: { ...base, ...decl('Kandy'), contents: [] } });
  assert.equal(noItems.status, 400);
  assert.equal(noItems.body.field, 'contents');
  const noNic = await api('POST', '/api/portal/bookings', { token: acct.token, body: { ...base, ...decl('Kandy', { sender: { idNumber: '' } }) } });
  assert.equal(noNic.body.field, 'sender.idNumber');
  const noTick = await api('POST', '/api/portal/bookings', { token: acct.token, body: { ...base, ...decl('Kandy', { signOff: { declarationAccepted: false } }) } });
  assert.equal(noTick.body.field, 'declarationAccepted');
  const noInsurance = await api('POST', '/api/portal/bookings', { token: acct.token, body: { ...base, ...decl('Kandy', { signOff: { insurance: undefined } }) } });
  assert.equal(noInsurance.body.field, 'insurance');

  const made = await api('POST', '/api/portal/bookings', {
    token: acct.token,
    body: { ...base, ...decl('Kandy', { sender: { homePhone: '02 9600 0000' }, signOff: { insurance: true, contents: [{ description: 'Tea', condition: 'new', qty: 4, value: 10 }, { description: 'Shoes', condition: 'used', qty: 2, value: 40 }] } }) }
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const b = await db.collection('bookings').findOne({ _id: new ObjectId(made.body.booking.id) });
  assert.equal(b.contents.length, 2);
  assert.equal(b.contents[0].value, 10, 'the customer enters each value');
  assert.equal(b.insurance, true);
  assert.equal(pii.open(b.sender.idNumber), 'N1234567');
  if (pii.enabled()) assert.ok(pii.isSealed(b.sender.idNumber) && pii.isSealed(b.receiver.idNumber), 'stored encrypted');
  assert.equal(b.sender.homePhone, '02 9600 0000');
  assert.equal(b.signature.name, 'Alpha Sender');

  // Staff confirm it at drop-off like a walk-in: values + BL.
  const before = await db.collection('customers').findOne({ _id: b.customerId });
  const noValues = await api('POST', `/api/walk-ins/${b._id}/finalise`, { token: staffToken, body: { hblNumber: 'ONLINE-001', contentValues: [] } });
  assert.equal(noValues.body.field, 'contentValues');
  const done = await api('POST', `/api/walk-ins/${b._id}/finalise`, { token: staffToken, body: { hblNumber: 'ONLINE-001', contentValues: [40, 30], weight: 22 } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const after = await db.collection('bookings').findOne({ _id: b._id });
  assert.equal(after.status, 'completed');
  assert.equal(after.staffConfirm.status, 'finalised');
  assert.equal(after.walkIn, undefined);
  assert.equal(String(after.customerId), String(b.customerId), 'stays on the account that booked');
  const customerAfter = await db.collection('customers').findOne({ _id: b.customerId });
  assert.equal(customerAfter.name, before.name, 'an online booking never rewrites the account');

  const print = await api('GET', `/api/my-transco/bookings/${b._id}/declaration`, { token: staffToken });
  assert.equal(print.body.declaration.confirm.status, 'finalised');
  assert.equal(print.body.declaration.blNumber, 'ONLINE-001');
  assert.equal(print.body.declaration.insurance, true);

  // The customer sees the BL in My Transco.
  const summary = await api('GET', '/api/portal/summary', { token: acct.token });
  assert.equal(summary.body.latestBl.blNumber, 'ONLINE-001');

  // At the counter the customer adds/takes out items or changes their
  // mind on insurance — staff edit it in the same panel; it's logged.
  const edited = await api('POST', `/api/walk-ins/${b._id}/finalise`, {
    token: staffToken,
    body: { contents: [{ description: 'Tea', condition: 'new', qty: 6, value: 45 }, { description: 'Biscuits', condition: 'new', qty: 3, value: 12 }], insurance: false }
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const afterEdit = await db.collection('bookings').findOne({ _id: b._id });
  assert.deepEqual(afterEdit.contents.map(c => [c.description, c.qty, c.value]), [['Tea', 6, 45], ['Biscuits', 3, 12]]);
  assert.equal(afterEdit.insurance, false);
  assert.deepEqual(afterEdit.staffEdits[afterEdit.staffEdits.length - 1].changed, ['items inside', 'insurance']);
  const noValue = await api('POST', `/api/walk-ins/${b._id}/finalise`, { token: staffToken, body: { contents: [{ description: 'Tea', condition: 'new', qty: 6 }] } });
  assert.equal(noValue.body.field, 'contentValues');
  const empty = await api('POST', `/api/walk-ins/${b._id}/finalise`, { token: staffToken, body: { contents: [] } });
  assert.equal(empty.status, 400);

  // An older booking with no declaration can't be "confirmed" this way.
  const old = await db.collection('bookings').insertOne({ customerId: b.customerId, customerName: 'Old', phoneNumber: '61400555321', requestedDay: 'saturday', requestedTime: '11:00', status: 'pending', createdAt: new Date() });
  const notConfirmable = await api('POST', `/api/walk-ins/${old.insertedId}/finalise`, { token: staffToken, body: { hblNumber: 'OLD-1' } });
  assert.equal(notConfirmable.status, 404);
});

test('Air Freight: dangerous goods answers are required, and add the checklist (and lithium document) to the forms', async () => {
  const air = (dg) => ({ ...walkInForm({ service: 'air', sender: { ...walkInForm().sender, mobile: '+61 400 555 444' } }), ...(dg === undefined ? {} : { dangerousGoods: dg }) });
  const none = await api('POST', '/api/public/dropoff', { body: air() });
  assert.equal(none.status, 400);
  assert.equal(none.body.field, 'dangerousGoods.notInBoxes');

  // Someone may really have one of the items: allowed, but they must say so on purpose.
  const has = { notInBoxes: [true, true, false, true, true], medications: false, lithium: false, liquids: false };
  const noAck = await api('POST', '/api/public/dropoff', { body: air(has) });
  assert.equal(noAck.body.field, 'dangerousGoods.prohibitedAcknowledged');
  const withAck = await api('POST', '/api/public/dropoff', { body: air({ ...has, prohibitedAcknowledged: true }) });
  assert.equal(withAck.status, 201, JSON.stringify(withAck.body));
  const flagged = await db.collection('bookings').findOne({ bookingCode: withAck.body.bookingCode });
  assert.equal(flagged.dangerousGoods.noProhibited, false);
  assert.deepEqual(flagged.dangerousGoods.notInBoxes, [true, true, false, true, true]);
  const noDetails = await api('POST', '/api/public/dropoff', { body: air({ noProhibited: true, medications: false, lithium: true, liquids: false }) });
  assert.equal(noDetails.body.field, 'dangerousGoods.lithiumDetails');

  const ok = await api('POST', '/api/public/dropoff', {
    body: air({ noProhibited: true, medications: false, lithium: true, lithiumDetails: '1 phone with battery', liquids: false, liquidsDetails: 'ignored when No' })
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const b = await db.collection('bookings').findOne({ bookingCode: ok.body.bookingCode });
  assert.deepEqual(b.dangerousGoods, { noProhibited: true, notInBoxes: [true, true, true, true, true], medications: false, lithium: true, lithiumDetails: '1 phone with battery', liquids: false, liquidsDetails: '' });

  const list = await api('GET', `/api/forms/${b._id}/list`, { token: staffToken });
  assert.deepEqual(list.body.forms.map(f => f.key), ['declaration', 'upb', 'delivery', 'dangerous', 'lithium']);

  // Staff choose the lithium configuration (and can correct answers).
  const put = await api('PUT', `/api/forms/${b._id}/dangerous-goods`, { token: staffToken, body: { lithiumDoc: { configs: ['ion_967_ii', 'bogus'], phone: '+61 400 555 444' } } });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const after = await db.collection('bookings').findOne({ _id: b._id });
  assert.deepEqual(after.lithiumDoc.configs, ['ion_967_ii']);
  assert.ok(after.staffEdits.some(e => e.changed.includes('lithium battery document')));
  const noLithium = await api('PUT', `/api/forms/${b._id}/dangerous-goods`, { token: staffToken, body: { dangerousGoods: { noProhibited: true, medications: false, lithium: false, liquids: false } } });
  assert.equal(noLithium.status, 200);
  const list2 = await api('GET', `/api/forms/${b._id}/list`, { token: staffToken });
  assert.deepEqual(list2.body.forms.map(f => f.key), ['declaration', 'upb', 'delivery', 'dangerous']);

  // Sea bookings don't take dangerous goods answers.
  const sea = await api('POST', '/api/public/dropoff', { body: walkInForm() });
  const seaId = (await db.collection('bookings').findOne({ bookingCode: sea.body.bookingCode }))._id;
  const seaPut = await api('PUT', `/api/forms/${seaId}/dangerous-goods`, { token: staffToken, body: { lithiumDoc: { configs: [] } } });
  assert.equal(seaPut.status, 400);
});

test('staff create a new shipment (container) with no customers; customers join it when their BL is assigned', async () => {
  const anon = await api('POST', '/api/consolidations', { body: {} });
  assert.equal(anon.status, 401);
  const before = await db.collection('consolidations').find({}).sort({ batchNumber: -1 }).limit(1).toArray();
  const expected = (before[0] ? before[0].batchNumber : 0) + 1;

  const made = await api('POST', '/api/consolidations', { token: staffToken, body: { departureDate: '2026-10-10', arrivalDate: '2026-12-08', peNumber: 'PE-7001' } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.consolidation.batchNumber, expected, 'next number by default');
  assert.equal(made.body.consolidation.label, `${expected}-OCT`);
  assert.equal(made.body.consolidation.importedShipmentCount, 0);

  const dup = await api('POST', '/api/consolidations', { token: staffToken, body: { batchNumber: expected } });
  assert.equal(dup.status, 409);
  const badDates = await api('POST', '/api/consolidations', { token: staffToken, body: { departureDate: '2026-10-10', arrivalDate: '2026-10-01' } });
  assert.equal(badDates.status, 400);

  // A walk-in confirmed into the new shipment.
  const w = await api('POST', '/api/public/dropoff', { body: walkInForm({ sender: { ...walkInForm().sender, mobile: '+61 400 555 222' } }) });
  const wb = await db.collection('bookings').findOne({ bookingCode: w.body.bookingCode });
  const done = await api('POST', `/api/walk-ins/${wb._id}/finalise`, { token: staffToken, body: { hblNumber: 'NEWSHIP-1', batchNumber: expected, contentValues: [10, 5] } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const detail = await api('GET', `/api/consolidations/${made.body.consolidation._id}`, { token: staffToken });
  assert.deepEqual(detail.body.consolidation.shipments.map(s => s.hblNumber), ['NEWSHIP-1']);
});

test('staff move a BL to the right shipment without duplicating it, and the move is recorded', async () => {
  const a = await api('POST', '/api/consolidations', { token: staffToken, body: {} });
  const b = await api('POST', '/api/consolidations', { token: staffToken, body: {} });
  const numA = a.body.consolidation.batchNumber;
  const numB = b.body.consolidation.batchNumber;

  const w = await api('POST', '/api/public/dropoff', { body: walkInForm({ sender: { ...walkInForm().sender, mobile: '+61 400 555 111' } }) });
  const booking = await db.collection('bookings').findOne({ bookingCode: w.body.bookingCode });
  await api('POST', `/api/walk-ins/${booking._id}/finalise`, { token: staffToken, body: { hblNumber: 'MOVE-1', batchNumber: numA, contentValues: [1, 1] } });
  const before = await db.collection('shipments').findOne({ hblNumber: 'MOVE-1' });

  const anon = await api('PATCH', `/api/shipments/${before._id}/move`, { body: { batchNumber: numB } });
  assert.equal(anon.status, 401);
  const same = await api('PATCH', `/api/shipments/${before._id}/move`, { token: staffToken, body: { batchNumber: numA } });
  assert.equal(same.status, 400);

  const moved = await api('PATCH', `/api/shipments/${before._id}/move`, { token: staffToken, body: { batchNumber: numB } });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.from, numA);
  assert.equal(moved.body.to, numB);
  assert.equal(await db.collection('shipments').countDocuments({ hblNumber: 'MOVE-1' }), 1, 'still one BL record');
  const after = await db.collection('shipments').findOne({ _id: before._id });
  assert.equal(String(after.consolidationId), String(b.body.consolidation._id));
  assert.match(after.history[after.history.length - 1].note, new RegExp(`Moved from Shipment ${numA} to Shipment ${numB}`));
  assert.equal(after.batchNumber, numB, 'the stored number follows the move');
  const bl = await api('GET', `/api/shipments/${before._id}`, { token: staffToken });
  assert.equal((bl.body.shipment || bl.body).batchNumber, numB);

  // The booking page knows where it is now.
  const print = await api('GET', `/api/my-transco/bookings/${booking._id}/declaration`, { token: staffToken });
  assert.equal(print.body.declaration.batchNumber, numB);
  assert.equal(print.body.declaration.shipmentId, String(before._id));

  // Taken out of any shipment.
  const out = await api('PATCH', `/api/shipments/${before._id}/move`, { token: staffToken, body: { batchNumber: null } });
  assert.equal(out.status, 200);
  assert.equal((await db.collection('shipments').findOne({ _id: before._id })).consolidationId, null);
});

test('online booking: TVs need their screen size; odd-size items are just a count (staff measure)', async () => {
  const acct = await signIn('0400555432');
  const options = await api('GET', '/api/portal/booking-options', { token: acct.token });
  const base = { country: 'sri_lanka', service: 'sea', deliveryType: 'collect', dropOff: nextDropOff(options.body), ...decl('Kandy') };

  const noSize = await api('POST', '/api/portal/bookings', { token: acct.token, body: { ...base, items: [{ type: 'tv', qty: 2, sizes: ['46to55'] }] } });
  assert.equal(noSize.status, 400);
  assert.equal(noSize.body.field, 'items');
  // Categories (UPB declaration): value optional; "others" needs a description.
  const contents = [{ category: 'food', qty: 4, value: 15 }, { category: 'used_clothing', qty: 10, value: 50 }, { category: 'others', description: 'Kitchen utensils', qty: 1, value: 25 }];
  const noOthersText = await api('POST', '/api/portal/bookings', { token: acct.token, body: { ...base, contents: [{ category: 'others', qty: 1 }], items: [{ type: 'other', qty: 1 }] } });
  assert.equal(noOthersText.body.field, 'contents');
  const countOnly = await api('POST', '/api/portal/bookings', { token: acct.token, body: { ...base, contents, items: [{ type: 'other', qty: 2 }] } });
  assert.equal(countOnly.status, 201, JSON.stringify(countOnly.body));
  const co = await db.collection('bookings').findOne({ _id: new ObjectId(countOnly.body.booking.id) });
  assert.deepEqual(co.items, [{ type: 'other', qty: 2 }]);
  assert.deepEqual(co.contents.map(c => [c.category, c.description, c.condition, c.qty, c.value]),
    [['food', 'Food', null, 4, 15], ['used_clothing', 'Clothing', 'used', 10, 50], ['others', 'Kitchen utensils', null, 1, 25]]);

  const made = await api('POST', '/api/portal/bookings', {
    token: acct.token,
    body: { ...base, items: [{ type: 'tv', qty: 2, sizes: ['46to55', 'upto35'] }, { type: 'other', qty: 1, dims: [{ l: 120, w: 40, h: 80 }] }] }
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const b = await db.collection('bookings').findOne({ _id: new ObjectId(made.body.booking.id) });
  assert.deepEqual(b.items[0].sizes, ['46to55', 'upto35']);
  assert.deepEqual(b.items[1].dims, [{ l: 120, w: 40, h: 80 }]);
  assert.equal(b.boxSummary, '2 TVs (46–55", up to 35"), 1 Odd-size item (120×40×80 cm)');

  // A staff edit that only changes another item keeps the measurements.
  const edit = await api('PATCH', `/api/my-transco/bookings/${b._id}/details`, {
    token: staffToken, body: { items: [{ type: 'tv', qty: 2 }, { type: 'other', qty: 1 }, { type: 'gift_box', qty: 1 }] }
  });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  const afterEdit = await db.collection('bookings').findOne({ _id: b._id });
  assert.deepEqual(afterEdit.items[0].sizes, ['46to55', 'upto35']);
  assert.deepEqual(afterEdit.items[1].dims, [{ l: 120, w: 40, h: 80 }]);
});

test('walk-in form: TVs need their screen size, odd-size items their L × W × H', async () => {
  const noSize = await api('POST', '/api/public/dropoff', { body: walkInForm({ items: [{ type: 'tv', qty: 1 }] }) });
  assert.equal(noSize.status, 400);
  assert.equal(noSize.body.field, 'items');
  const ok = await api('POST', '/api/public/dropoff', {
    body: walkInForm({ items: [{ type: 'tv', qty: 1, sizes: ['other'] }, { type: 'other', qty: 1, dims: [{ l: 100, w: 50, h: 60 }] }] })
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const b = await db.collection('bookings').findOne({ bookingCode: ok.body.bookingCode });
  assert.equal(b.boxSummary, '1 TV (other size), 1 Odd-size item (100×50×60 cm)');
});

test('home pickup instead of a drop-off slot; the customer can edit their own booking until boxes arrive', async () => {
  const acct = await signIn('0400555654');
  const options = await api('GET', '/api/portal/booking-options', { token: acct.token });
  const base = { country: 'sri_lanka', service: 'sea', items: [{ type: 'tea_chest', qty: 1 }], deliveryType: 'collect', ...decl('Kandy') };

  // Home pickup: no day/time needed — our team calls to arrange it.
  const pickup = await api('POST', '/api/portal/bookings', { token: acct.token, body: { ...base, handover: 'pickup', pickupNote: 'Weekends best' } });
  assert.equal(pickup.status, 201, JSON.stringify(pickup.body));
  assert.equal(pickup.body.booking.handover, 'pickup');
  const stored = await db.collection('bookings').findOne({ _id: new ObjectId(pickup.body.booking.id) });
  assert.equal(stored.handover, 'pickup');
  assert.equal(stored.pickupNote, 'Weekends best');
  assert.equal(stored.requestedDateISO, null);

  // Edit: boxes, delivery and switch to a drop-off slot.
  const view = await api('GET', `/api/portal/bookings/${pickup.body.booking.id}`, { token: acct.token });
  assert.ok(view.body.booking.edit, 'editable while nothing has happened yet');
  const slot = nextDropOff(options.body);
  const edited = await api('PATCH', `/api/portal/bookings/${pickup.body.booking.id}`, {
    token: acct.token,
    body: { ...decl('Galle', { receiver: { fullName: 'New Receiver' } }), items: [{ type: 'tea_chest', qty: 2 }, { type: 'tv', qty: 1, sizes: ['upto35'] }], deliveryType: 'door', handover: 'dropoff', dropOff: slot, notes: 'Fragile' }
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const after = await db.collection('bookings').findOne({ _id: stored._id });
  assert.equal(after.boxSummary, '2 Tea Chests, 1 TV (up to 35")');
  // A TV to Sri Lanka by sea is Wattala collection only — door is switched.
  assert.equal(after.deliveryType, 'collect');
  assert.equal(after.handover, 'dropoff');
  assert.equal(after.requestedDateISO, slot.date);
  assert.equal(after.customerNotes, 'Fragile');
  assert.equal(after.receiver.fullName, 'New Receiver');
  assert.equal(after.destination, 'Galle');

  // Same rules as booking; someone else can't touch it.
  const bad = await api('PATCH', `/api/portal/bookings/${pickup.body.booking.id}`, { token: acct.token, body: { ...decl('Kandy'), items: [{ type: 'tv', qty: 1 }], deliveryType: 'door', handover: 'pickup' } });
  assert.equal(bad.status, 400);
  const other = await signIn('0400555655');
  const notMine = await api('PATCH', `/api/portal/bookings/${pickup.body.booking.id}`, { token: other.token, body: { ...decl('Kandy'), items: [{ type: 'tea_chest', qty: 1 }], deliveryType: 'door', handover: 'pickup' } });
  assert.equal(notMine.status, 404);

  // Once cancelled, it can't be edited any more.
  await api('POST', `/api/portal/bookings/${pickup.body.booking.id}/cancel`, { token: acct.token });
  const late = await api('PATCH', `/api/portal/bookings/${pickup.body.booking.id}`, { token: acct.token, body: { ...decl('Kandy'), items: [{ type: 'tea_chest', qty: 1 }], deliveryType: 'door', handover: 'pickup' } });
  assert.equal(late.status, 400);
});

test('staff arrange a home pickup / door delivery on the booking itself; booking status untouched', async () => {
  const acct = await signIn('0400555656');
  const base = { country: 'sri_lanka', service: 'sea', items: [{ type: 'tea_chest', qty: 1 }], ...decl('Kandy') };
  const made = await api('POST', '/api/portal/bookings', { token: acct.token, body: { ...base, deliveryType: 'door', handover: 'pickup', pickupNote: 'After 5pm' } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = made.body.booking.id;
  const url = `/api/bookings/${id}/pickup-delivery`;
  const statusBefore = (await db.collection('bookings').findOne({ _id: new ObjectId(id) })).status;

  // Staff only.
  assert.equal((await api('PATCH', url, { token: acct.token, body: { kind: 'pickup', status: 'completed' } })).status, 401);

  const set = await api('PATCH', url, { token: staffToken, body: { kind: 'pickup', date: '2026-10-10', time: '17:30', note: 'Call first' } });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.equal(set.body.booking.pickupJob.date, '2026-10-10');
  // The address the list shows comes along with the booking.
  assert.ok(set.body.booking.sender.address);

  // Partial update keeps what was set before.
  await api('PATCH', url, { token: staffToken, body: { kind: 'pickup', status: 'completed' } });
  await api('PATCH', url, { token: staffToken, body: { kind: 'delivery', status: 'cancelled' } });
  const b = await db.collection('bookings').findOne({ _id: new ObjectId(id) });
  assert.deepEqual([b.pickupJob.status, b.pickupJob.date, b.pickupJob.time, b.pickupJob.note], ['completed', '2026-10-10', '17:30', 'Call first']);
  assert.equal(b.deliveryJob.status, 'cancelled');
  assert.equal(b.status, statusBefore, 'cancelling the delivery leaves the booking status alone');

  // Bad input.
  assert.equal((await api('PATCH', url, { token: staffToken, body: { kind: 'pickup', status: 'done' } })).status, 400);
  assert.equal((await api('PATCH', url, { token: staffToken, body: { kind: 'pickup', date: '10/10/2026' } })).status, 400);
  assert.equal((await api('PATCH', url, { token: staffToken, body: { kind: 'other', status: 'pending' } })).status, 400);

  // A drop-off / collection booking has no pickup or door delivery to arrange.
  const options = await api('GET', '/api/portal/booking-options', { token: acct.token });
  const dropOff = await api('POST', '/api/portal/bookings', { token: acct.token, body: { ...base, deliveryType: 'collect', handover: 'dropoff', dropOff: nextDropOff(options.body) } });
  const dUrl = `/api/bookings/${dropOff.body.booking.id}/pickup-delivery`;
  assert.equal((await api('PATCH', dUrl, { token: staffToken, body: { kind: 'pickup', status: 'completed' } })).status, 400);
  assert.equal((await api('PATCH', dUrl, { token: staffToken, body: { kind: 'delivery', status: 'completed' } })).status, 400);
});

test('staff costing: lines, discount and total (the total becomes the price); staff only', async () => {
  const acct = await signIn('0400555876');
  const options = await api('GET', '/api/portal/booking-options', { token: acct.token });
  const made = await api('POST', '/api/portal/bookings', {
    token: acct.token, body: { country: 'sri_lanka', service: 'sea', items: [{ type: 'tea_chest', qty: 1 }], deliveryType: 'door', handover: 'dropoff', dropOff: nextDropOff(options.body), ...decl('Kandy') }
  });
  const id = made.body.booking.id;
  const body = { lines: [{ label: '1 × Tea Chest', amount: 75 }, { label: 'Door delivery', amount: 50 }], discount: 10 };
  assert.equal((await api('PUT', `/api/my-transco/bookings/${id}/costing`, { token: acct.token, body })).status, 401);
  const saved = await api('PUT', `/api/my-transco/bookings/${id}/costing`, { token: staffToken, body });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.costing.total, 115);
  const b = await db.collection('bookings').findOne({ _id: new ObjectId(id) });
  assert.equal(b.price, 115);
  // Fills the paper form's office-use boxes too.
  assert.deepEqual([b.officeUse.freight, b.officeUse.doorToDoor, b.officeUse.pickup, b.officeUse.discount, b.officeUse.total], [75, 50, null, 10, 115]);
  const print = await api('GET', `/api/my-transco/bookings/${id}/declaration`, { token: staffToken });
  assert.equal(print.body.declaration.costing.lines.length, 2);
  const bad = await api('PUT', `/api/my-transco/bookings/${id}/costing`, { token: staffToken, body: { lines: [{ label: 'X', amount: -1 }] } });
  assert.equal(bad.status, 400);
});

test('profile: own Passport/NIC, saved senders and receivers (add / edit / delete); bookings offer and remember them', async () => {
  const acct = await signIn('0400888001');
  // Own Passport/NIC on the profile — stored encrypted, shown masked.
  const own = await api('PATCH', '/api/portal/me', { token: acct.token, body: { idNumber: 'n 7654321' } });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.equal(own.body.profile.idNumber, pii.mask('N7654321'));
  const unchanged = await api('PATCH', '/api/portal/me', { token: acct.token, body: { idNumber: own.body.profile.idNumber, name: 'Own Id Person' } });
  assert.equal(unchanged.status, 200);
  const stored = await db.collection('customers').findOne({ phoneNumber: '61400888001' });
  assert.equal(pii.open(stored.senderDetails.idNumber), 'N7654321', 'masked value kept the real number');

  const sender = { fullName: 'Second Sender', address: '5 Other St, Blacktown NSW 2148', mobile: '0400 777 002', email: 's2@example.com', idNumber: 'P1234567' };
  const added = await api('POST', '/api/portal/me/people/senders', { token: acct.token, body: sender });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.equal(added.body.senders.length, 1);
  assert.equal(added.body.senders[0].idNumber, pii.mask('P1234567'));
  const sid = added.body.senders[0].id;

  const noCountry = await api('POST', '/api/portal/me/people/receivers', { token: acct.token, body: { fullName: 'Ravi R', address: '1 Main Rd', town: 'Colombo', mobile: '+94 77 000 0000', email: 'r@example.com', idNumber: '199011112222' } });
  assert.equal(noCountry.status, 400);
  const rec = await api('POST', '/api/portal/me/people/receivers', { token: acct.token, body: { country: 'sri_lanka', fullName: 'Ravi R', address: '1 Main Rd', town: 'Colombo', mobile: '+94 77 000 0000', email: 'r@example.com', idNumber: '199011112222' } });
  assert.equal(rec.status, 201, JSON.stringify(rec.body));
  const rid = rec.body.receivers[0].id;

  // Edit with the masked number left as it was: the real one is kept.
  const edited = await api('PUT', `/api/portal/me/people/receivers/${rid}`, { token: acct.token, body: { ...rec.body.receivers[0], town: 'Kandy' } });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const afterEdit = await db.collection('customers').findOne({ phoneNumber: '61400888001' });
  assert.equal(afterEdit.savedReceivers[0].town, 'Kandy');
  assert.equal(pii.open(afterEdit.savedReceivers[0].idNumber), '199011112222');

  // The booking form offers them; a saved sender's masked number works.
  const options = await api('GET', '/api/portal/booking-options', { token: acct.token });
  assert.equal(options.body.declaration.senders.length, 1);
  const s = options.body.declaration.senders[0];
  const r = options.body.declaration.receivers[0];
  const made = await api('POST', '/api/portal/bookings', {
    token: acct.token,
    body: { country: 'sri_lanka', service: 'sea', items: [{ type: 'tea_chest', qty: 1 }], deliveryType: 'collect', dropOff: nextDropOff(options.body),
      ...decl('Kandy', { sender: { ...s, isMe: false }, receiver: r }) }
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const b = await db.collection('bookings').findOne({ _id: new ObjectId(made.body.booking.id) });
  assert.equal(pii.open(b.sender.idNumber), 'P1234567');
  assert.equal(pii.open(b.receiver.idNumber), '199011112222');

  // A new "someone else" sender is remembered for next time.
  const third = await api('POST', '/api/portal/bookings', {
    token: acct.token,
    body: { country: 'sri_lanka', service: 'sea', items: [{ type: 'tea_chest', qty: 1 }], deliveryType: 'collect', handover: 'pickup',
      ...decl('Kandy', { sender: { isMe: false, fullName: 'Third Sender', mobile: '0400 777 003', email: 's3@example.com', idNumber: 'P7777777' }, receiver: r }) }
  });
  assert.equal(third.status, 201, JSON.stringify(third.body));
  const people = await api('GET', '/api/portal/me/people', { token: acct.token });
  assert.deepEqual(people.body.senders.map(x => x.fullName).sort(), ['Second Sender', 'Third Sender']);

  const del = await api('DELETE', `/api/portal/me/people/senders/${sid}`, { token: acct.token });
  assert.equal(del.status, 200);
  assert.deepEqual(del.body.senders.map(x => x.fullName), ['Third Sender']);
});

test('staff page access: Warehouse sees bookings/walk-ins/shipments only; admin can change it', async () => {
  // Make the test login an admin for this test.
  await db.collection('users').updateOne({ email: TEST_STAFF_EMAIL }, { $set: { role: 'admin' } });
  try {
    const made = await api('POST', '/api/staff', { token: staffToken, body: { email: 'wh.test@transco.lk', name: 'Warehouse Test', password: 'warehouse-pass-1', role: 'warehouse' } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const login = await api('POST', '/api/auth/login', { body: { email: 'wh.test@transco.lk', password: 'warehouse-pass-1' } });
    // Plus the view-only customer profile added on 2026-10-13 (cd3e666).
    assert.deepEqual(login.body.user.pages, ['bookings', 'walk-ins', 'shipments', 'pickup-delivery', 'customer-profile']);
    const wh = login.body.token;
    assert.equal((await api('GET', '/api/bookings', { token: wh })).status, 200);
    assert.equal((await api('GET', '/api/customers', { token: wh })).status, 403);
    assert.equal((await api('GET', '/api/staff', { token: wh })).status, 403);
    assert.equal((await api('GET', '/api/auth/session', { token: wh })).status, 200);

    // Custom: only Customers.
    const id = String(made.body.staff._id);
    const changed = await api('PATCH', `/api/staff/${id}/access`, { token: staffToken, body: { role: 'custom', pages: ['customers'] } });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal((await api('GET', '/api/customers', { token: wh })).status, 200);
    assert.equal((await api('GET', '/api/bookings', { token: wh })).status, 403);
    const empty = await api('PATCH', `/api/staff/${id}/access`, { token: staffToken, body: { role: 'custom', pages: [] } });
    assert.equal(empty.status, 400);
    // A non-admin can't change access.
    const notAdmin = await api('PATCH', `/api/staff/${id}/access`, { token: wh, body: { role: 'admin' } });
    assert.equal(notAdmin.status, 403);
  } finally {
    await db.collection('users').updateOne({ email: TEST_STAFF_EMAIL }, { $unset: { role: '' } });
  }
});

test('website notices: scheduled banners, closures block drop-off days, staff only', async () => {
  const acct = await signIn('0400888222');
  const before = await api('GET', '/api/portal/booking-options', { token: acct.token });
  const day = before.body.dropOffDates[1].date; // a future drop-off day
  const now = Date.now();
  const offer = await api('POST', '/api/notices', { token: staffToken, body: {
    kind: 'offer', theme: 'offer', message: { en: '10% off Tea Chests this week!' },
    startsAt: new Date(now - 60000).toISOString(), endsAt: new Date(now + 86400000).toISOString()
  } });
  assert.equal(offer.status, 201, JSON.stringify(offer.body));
  const later = await api('POST', '/api/notices', { token: staffToken, body: {
    kind: 'info', message: { en: 'Not shown yet — starts next week' },
    startsAt: new Date(now + 7 * 86400000).toISOString(), endsAt: new Date(now + 8 * 86400000).toISOString()
  } });
  assert.equal(later.status, 201);
  const closure = await api('POST', '/api/notices', { token: staffToken, body: {
    kind: 'closure', theme: 'christmas', message: { en: 'We are closed for the holidays.' }, pauseBot: false, blockDates: true,
    startsAt: `${day}T00:00:00+11:00`, endsAt: `${day}T23:59:00+11:00`
  } });
  assert.equal(closure.status, 201, JSON.stringify(closure.body));
  assert.equal(closure.body.notice.dismissible, false, 'closures always show');

  const shown = await api('GET', '/api/public/notices');
  assert.equal(shown.status, 200);
  assert.deepEqual(shown.body.notices.map(n => n.message.en), ['10% off Tea Chests this week!']);

  const after = await api('GET', '/api/portal/booking-options', { token: acct.token });
  assert.ok(!after.body.dropOffDates.some(d => d.date === day), 'closed day not offered');

  const bad = await api('POST', '/api/notices', { token: staffToken, body: { kind: 'offer', message: { en: 'Backwards dates' }, startsAt: new Date(now).toISOString(), endsAt: new Date(now - 1000).toISOString() } });
  assert.equal(bad.status, 400);
  assert.equal((await api('GET', '/api/notices')).status, 401);

  for (const n of [offer, later, closure]) await api('DELETE', `/api/notices/${n.body.notice.id}`, { token: staffToken });
  assert.equal((await api('GET', '/api/public/notices')).body.notices.length, 0);
});

test('sign-up needs an email; forgot password link resets it (single use) and signs in', async () => {
  const noEmail = await api('POST', '/api/portal/auth/register', { body: { privacyAccepted: true, countryCode: '94', phone: '0779876543', name: 'Kamal Silva', password: 'kamal-pass-123' } });
  assert.equal(noEmail.status, 400);
  assert.equal(noEmail.body.field, 'email');
  const reg = await api('POST', '/api/portal/auth/register', { body: { privacyAccepted: true, email: 'kamal@example.com', countryCode: '94', phone: '0779876543', name: 'Kamal Silva', password: 'kamal-pass-123' } });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  // Sign in with the email or the Sri Lankan mobile.
  assert.equal((await api('POST', '/api/portal/auth/login', { body: { email: 'kamal@example.com', password: 'kamal-pass-123' } })).status, 200);
  assert.equal((await api('POST', '/api/portal/auth/login', { body: { countryCode: '94', phone: '077 987 6543', password: 'kamal-pass-123' } })).status, 200);

  // Same answer for unknown emails (doesn't reveal who has an account).
  assert.deepEqual((await api('POST', '/api/portal/auth/forgot-password', { body: { email: 'nobody@example.com' } })).body, { sent: true });
  assert.deepEqual((await api('POST', '/api/portal/auth/forgot-password', { body: { email: 'kamal@example.com' } })).body, { sent: true });
  const c = await db.collection('customers').findOne({ email: 'kamal@example.com' });
  assert.ok(c.passwordReset && c.passwordReset.hash && c.passwordReset.hash.length === 64, 'only a hash is stored');

  // Use a known token (the real one is only in the email).
  const token = 'test-reset-token-abcdefghijklmnopqrstuvwxyz';
  await db.collection('customers').updateOne({ _id: c._id }, { $set: { 'passwordReset.hash': require('crypto').createHash('sha256').update(token).digest('hex') } });
  const short = await api('POST', '/api/portal/auth/reset-password', { body: { token, password: 'short' } });
  assert.equal(short.status, 400);
  const ok = await api('POST', '/api/portal/auth/reset-password', { body: { token, password: 'brand-new-pass-1' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.ok(ok.body.token);
  const again = await api('POST', '/api/portal/auth/reset-password', { body: { token, password: 'another-pass-22' } });
  assert.equal(again.body.reason, 'bad_link', 'single use');
  assert.equal((await api('POST', '/api/portal/auth/login', { body: { email: 'kamal@example.com', password: 'brand-new-pass-1' } })).status, 200);
  assert.equal((await api('GET', '/api/portal/me', { token: reg.body.token })).status, 401, 'old sessions signed out');
});

test('a number we already know signs up by confirming the email we have on file (no WhatsApp code)', async () => {
  // An imported customer: phone + email from an earlier shipment, no account.
  const imported = await db.collection('customers').insertOne({
    phoneNumber: '61411222333', name: 'Imported Sender', email: 'imported.sender@example.com',
    mode: 'CHATBOT', status: 'HISTORICAL', sources: ['historical'], importedAt: new Date()
  });
  const base = { privacyAccepted: true, countryCode: '61', phone: '0411 222 333', name: 'Imported Sender', password: 'imported-pass-1' };

  const wrongEmail = await api('POST', '/api/portal/auth/register', { body: { ...base, email: 'someone.else@example.com' } });
  assert.equal(wrongEmail.status, 409);
  assert.equal(wrongEmail.body.reason, 'known_number');
  assert.ok(!/WhatsApp code/i.test(wrongEmail.body.error), 'no longer points to WhatsApp codes');

  const ok = await api('POST', '/api/portal/auth/register', { body: { ...base, email: 'Imported.Sender@example.com' } });
  assert.equal(ok.status, 202, JSON.stringify(ok.body));
  assert.equal(ok.body.confirmEmailSent, true);
  assert.ok(!ok.body.token, 'not signed in until the email link is used');
  let c = await db.collection('customers').findOne({ _id: imported.insertedId });
  assert.ok(!c.passwordHash, 'nothing changes before the link is used');
  assert.equal(c.pendingSignup.hash.length, 64, 'only a hash of the link token is stored');
  assert.equal((await api('POST', '/api/portal/auth/login', { body: { countryCode: '61', phone: '0411222333', password: 'imported-pass-1' } })).body.reason, 'no_password');

  // Staff never see the pending sign-up (it holds a password hash).
  const profile = await api('GET', `/api/customers/${imported.insertedId}/profile`, { token: staffToken });
  assert.equal(profile.status, 200);
  assert.ok(!JSON.stringify(profile.body).includes('pendingSignup'));

  // Use a known token (the real one is only in the email).
  const token = 'test-confirm-token-abcdefghijklmnopqrstuvwxyz';
  await db.collection('customers').updateOne({ _id: imported.insertedId }, { $set: { 'pendingSignup.hash': require('crypto').createHash('sha256').update(token).digest('hex') } });
  const confirmed = await api('POST', '/api/portal/auth/confirm-signup', { body: { token } });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.ok(confirmed.body.token, 'signed in');
  c = await db.collection('customers').findOne({ _id: imported.insertedId });
  assert.equal(c.phoneVerified, true, 'the email on file proves the number');
  assert.ok(c.passwordHash && !c.pendingSignup);
  assert.ok(c.sources.includes('historical') && c.sources.includes('portal'), 'same record — no duplicate');
  assert.equal((await api('POST', '/api/portal/auth/confirm-signup', { body: { token } })).body.reason, 'bad_link', 'single use');
  assert.equal((await api('POST', '/api/portal/auth/login', { body: { email: 'imported.sender@example.com', password: 'imported-pass-1' } })).status, 200);
});

test('forgot password with a WhatsApp code; change password with a code instead of the current one', async () => {
  const reg = await api('POST', '/api/portal/auth/register', { body: { privacyAccepted: true, email: 'wa.reset@example.com', countryCode: '61', phone: '0498123987', name: 'Nimal Perera', password: 'old-pass-1234' } });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));

  // Forgot: code → reset token (not signed in), then the normal reset screen.
  await api('POST', '/api/portal/auth/request-code', { body: { countryCode: '61', phone: '0498123987' } });
  const wrong = await api('POST', '/api/portal/auth/verify-code', { body: { countryCode: '61', phone: '0498123987', code: '000000', purpose: 'reset' } });
  assert.equal(wrong.status, 400);
  const v = await api('POST', '/api/portal/auth/verify-code', { body: { countryCode: '61', phone: '0498123987', code: lastCodeSentTo('61498123987'), purpose: 'reset' } });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.ok(v.body.resetToken && !v.body.token, 'reset token only, no sign-in');
  const c = await db.collection('customers').findOne({ phoneNumber: '61498123987' });
  assert.equal(c.phoneVerified, true, 'the code proved the number');
  assert.equal(c.passwordHash, undefined, 'an unproven password is removed');
  assert.equal((await api('GET', '/api/portal/me', { token: reg.body.token })).status, 401, 'old sessions signed out');
  const ok = await api('POST', '/api/portal/auth/reset-password', { body: { token: v.body.resetToken, password: 'new-pass-5678' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal((await api('POST', '/api/portal/auth/login', { body: { email: 'wa.reset@example.com', password: 'new-pass-5678' } })).status, 200);

  // Unknown number: no account to reset.
  await api('POST', '/api/portal/auth/request-code', { body: { countryCode: '61', phone: '0498123988' } });
  const none = await api('POST', '/api/portal/auth/verify-code', { body: { countryCode: '61', phone: '0498123988', code: lastCodeSentTo('61498123988'), purpose: 'reset' } });
  assert.equal(none.body.reason, 'no_account');
  assert.equal(await db.collection('customers').countDocuments({ phoneNumber: '61498123988' }), 0, 'no record created');

  // Signed in, forgot the current password: a code to their own number.
  const me = ok.body.token;
  const noProof = await api('PUT', '/api/portal/me/password', { token: me, body: { newPassword: 'third-pass-999' } });
  assert.equal(noProof.body.field, 'currentPassword');
  await api('POST', '/api/portal/auth/request-code', { body: { countryCode: '61', phone: '61498123987' } });
  const badCode = await api('PUT', '/api/portal/me/password', { token: me, body: { code: '000000', newPassword: 'third-pass-999' } });
  assert.equal(badCode.body.field, 'code');
  const changed = await api('PUT', '/api/portal/me/password', { token: me, body: { code: lastCodeSentTo('61498123987'), newPassword: 'third-pass-999' } });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal((await api('POST', '/api/portal/auth/login', { body: { countryCode: '61', phone: '0498123987', password: 'third-pass-999' } })).status, 200);
});

test('walk-in form can create a My Transco account — switched on when staff confirm; staff invite link', async () => {
  const sender = { ...walkInForm().sender, mobile: '0477 555 101', email: 'walkin.acct@example.com' };
  const before = await api('GET', '/api/public/dropoff/account?mobile=' + encodeURIComponent('0477 555 101'));
  assert.deepEqual(before.body, { hasAccount: false });

  const sent = await api('POST', '/api/public/dropoff', { body: walkInForm({ sender, account: { email: 'my.account@example.com', password: 'walkin-pass-1', privacyAccepted: true } }) });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  const b = await db.collection('bookings').findOne({ bookingCode: sent.body.bookingCode });
  assert.equal(b.walkIn.wantsAccount, true);
  assert.ok(!JSON.stringify(b).includes('passwordHash'), 'no password hash on the booking');
  // Not usable until staff confirm.
  assert.equal((await api('POST', '/api/portal/auth/login', { body: { email: 'my.account@example.com', password: 'walkin-pass-1' } })).status, 401);

  const fin = await api('POST', `/api/walk-ins/${b._id}/finalise`, { token: staffToken, body: { hblNumber: 'WALKIN-ACCT-1', contentValues: [10, 20] } });
  assert.equal(fin.status, 200, JSON.stringify(fin.body));
  const login = await api('POST', '/api/portal/auth/login', { body: { email: 'my.account@example.com', password: 'walkin-pass-1' } });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  assert.equal(login.body.profile.phoneVerified, true);
  assert.equal(await db.collection('pendingAccounts').countDocuments({ bookingId: b._id }), 0);
  assert.deepEqual((await api('GET', '/api/public/dropoff/account?mobile=0477555101')).body, { hasAccount: true });

  // Staff invite for a walk-in who skipped the account step.
  const sent2 = await api('POST', '/api/public/dropoff', { body: walkInForm({ sender: { ...sender, mobile: '0477 555 202', email: 'skip@example.com' } }) });
  const b2 = await db.collection('bookings').findOne({ bookingCode: sent2.body.bookingCode });
  const early = await api('POST', `/api/my-transco/bookings/${b2._id}/invite`, { token: staffToken });
  assert.equal(early.status, 409, 'needs the confirmed customer');
  await api('POST', `/api/walk-ins/${b2._id}/finalise`, { token: staffToken, body: { hblNumber: 'WALKIN-ACCT-2', contentValues: [10, 20] } });
  const inv = await api('POST', `/api/my-transco/bookings/${b2._id}/invite`, { token: staffToken });
  assert.equal(inv.status, 200, JSON.stringify(inv.body));
  assert.equal(inv.body.hasAccount, false);
  const token = inv.body.link.split('#/join/')[1];
  const info = await api('GET', `/api/portal/auth/invite/${token}`);
  assert.equal(info.body.phoneNumber, '61477555202');
  const joined = await api('POST', '/api/portal/auth/invite', { body: { token, email: 'joined@example.com', password: 'joined-pass-1', privacyAccepted: true } });
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  assert.equal((await api('POST', '/api/portal/auth/invite', { body: { token } })).body.reason, 'bad_link', 'single use');

  // A second invite for someone who has an account just signs them in.
  const inv2 = await api('POST', `/api/my-transco/bookings/${b2._id}/invite`, { token: staffToken });
  assert.equal(inv2.body.hasAccount, true);
  const signedIn = await api('POST', '/api/portal/auth/invite', { body: { token: inv2.body.link.split('#/join/')[1] } });
  assert.equal(signedIn.status, 200);
  assert.ok(signedIn.body.token);
});

test('a confirmed walk-in fills the new My Transco profile: address parts, language, sender + receiver saved', async () => {
  const sender = { ...walkInForm().sender, mobile: '0477 555 303', email: 'profile.fill@example.com', address: '18 Sorrell St, Parramatta NSW 2150' };
  const sent = await api('POST', '/api/public/dropoff', { body: walkInForm({ sender, notes: 'Fragile', language: 'si', account: { email: 'profile.fill@example.com', password: 'profile-pass-1', privacyAccepted: true } }) });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  const b = await db.collection('bookings').findOne({ bookingCode: sent.body.bookingCode });
  assert.equal(b.customerNotes, 'Fragile');
  await api('POST', `/api/walk-ins/${b._id}/finalise`, { token: staffToken, body: { hblNumber: 'WALKIN-PROFILE-1', contentValues: [10, 20] } });
  const login = await api('POST', '/api/portal/auth/login', { body: { email: 'profile.fill@example.com', password: 'profile-pass-1' } });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const p = login.body.profile;
  assert.deepEqual(p.address, { line1: '18 Sorrell St', suburb: 'Parramatta', state: 'NSW', postcode: '2150' });
  assert.equal(p.preferredLanguage, 'si');
  assert.equal(p.idNumber, pii.mask('N10388128'), 'their passport is on the profile (masked)');
  const people = await api('GET', '/api/portal/me/people', { token: login.body.token });
  assert.equal(people.body.receivers[0].fullName, 'Walk In Receiver', 'receiver saved for next time');
});

test('walk-in: a Sri Lankan number typed as 07… finds the +94 account (no duplicate customer)', async () => {
  const reg = await api('POST', '/api/portal/auth/register', { body: { privacyAccepted: true, email: 'sl.user.0199@example.com', countryCode: '94', phone: '0715550199', name: 'Sri Lanka User', password: 'sl-user-pass-1' } });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  // Typed the local way, no country code — still "Welcome back".
  assert.deepEqual((await api('GET', '/api/public/dropoff/account?mobile=' + encodeURIComponent('071 555 0199'))).body, { hasAccount: true });
  const sender = { ...walkInForm().sender, mobile: '071 555 0199', email: 'sl.user.0199@example.com' };
  const sent = await api('POST', '/api/public/dropoff', { body: walkInForm({ sender }) });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  const b = await db.collection('bookings').findOne({ bookingCode: sent.body.bookingCode });
  assert.equal(b.phoneNumber, '94715550199');
  await api('POST', `/api/walk-ins/${b._id}/finalise`, { token: staffToken, body: { hblNumber: 'WALKIN-SL-1', contentValues: [10, 20] } });
  assert.equal(await db.collection('customers').countDocuments({ phoneNumber: { $in: ['94715550199', '61715550199'] } }), 1, 'one customer, not two');
  const after = await db.collection('bookings').findOne({ _id: b._id });
  assert.equal(String(after.customerId), String((await db.collection('customers').findOne({ phoneNumber: '94715550199' }))._id));
  // An Australian 04… number is still Australian.
  assert.deepEqual((await api('GET', '/api/public/dropoff/account?mobile=0477555101')).body, { hasAccount: true });
});

test('a long closure: booking dates jump past it (always enough days) and the form gets the closure + reopen date', async () => {
  const acct = await signIn('0400888333');
  const start = new Date(Date.now() + 86400000), end = new Date(Date.now() + 22 * 86400000);
  const closure = await api('POST', '/api/notices', { token: staffToken, body: {
    kind: 'closure', theme: 'christmas', message: { en: 'Closed for the holidays.' }, blockDates: true,
    startsAt: start.toISOString(), endsAt: end.toISOString() } });
  assert.equal(closure.status, 201, JSON.stringify(closure.body));
  try {
    const o = await api('GET', '/api/portal/booking-options', { token: acct.token });
    const c = o.body.closures.find(x => x.message.en === 'Closed for the holidays.');
    assert.ok(c, 'closure sent to the form');
    assert.ok(c.reopens && c.reopens > c.to, 'reopen date after the closure');
    const after = o.body.dropOffDates.filter(d => d.date > c.to);
    assert.ok(after.length >= 10 - o.body.dropOffDates.filter(d => d.date < c.from).length, 'enough open days after the closure');
    assert.ok(!o.body.dropOffDates.some(d => d.date >= c.from && d.date <= c.to), 'no closed day offered');
  } finally {
    await api('DELETE', `/api/notices/${closure.body.notice.id}`, { token: staffToken });
  }
});

test('WhatsApp: "Hi" gets the menu + a personal My Transco link; menu taps get website links', async () => {
  const from = '61499000777';
  const post = (msg) => api('POST', '/webhook', { body: { entry: [{ changes: [{ value: { contacts: [{ profile: { name: 'Wa Tester' } }], messages: [{ from, id: 'wamid.T' + Date.now() + Math.random(), timestamp: String(Math.floor(Date.now() / 1000)), ...msg }] } }] }] } });
  const sentTo = () => whatsappRequests.filter(r => r.body.to === from);
  const wait = async (check) => { for (let i = 0; i < 40 && !check(); i++) await new Promise(r => setTimeout(r, 100)); };

  whatsappRequests = [];
  await post({ type: 'text', text: { body: 'hi' } });
  await wait(() => sentTo().some(r => JSON.stringify(r.body).includes('#/join/')));
  const texts = sentTo().map(r => JSON.stringify(r.body));
  assert.ok(texts.some(t => t.includes('"interactive"')), 'menu sent');
  const linkMsg = texts.find(t => t.includes('#/join/'));
  assert.ok(linkMsg, 'personal link sent');
  assert.match(linkMsg, /Create your free/);
  const token = /#\/join\/([A-Za-z0-9_-]+)/.exec(linkMsg)[1];
  const info = await api('GET', `/api/portal/auth/invite/${token}`);
  assert.equal(info.body.phoneNumber, from);
  assert.equal(info.body.hasAccount, false);

  whatsappRequests = [];
  await post({ type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: 'menu_track', title: '📦 Track My Shipment' } } });
  await wait(() => sentTo().length > 0);
  assert.ok(sentTo().some(r => JSON.stringify(r.body).includes('/account.html')), 'tracking tap → My Transco link');
});

test('website 🎤: a voice message is kept for staff; not heard → asks the customer to type it', async () => {
  const sessionId = 'voice-test-' + Date.now();
  const audio = { data: Buffer.from('not really audio').toString('base64'), mimeType: 'audio/webm' };

  const bad = await chat(sessionId, { voice: { data: audio.data, mimeType: 'video/mp4' } });
  assert.equal(bad.status, 400);
  const both = await chat(sessionId, { voice: audio, image: { data: audio.data, mimeType: 'image/jpeg' } });
  assert.equal(both.status, 400);

  const sent = await chat(sessionId, { voice: audio });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.heard, null);
  assert.match(sent.body.reply, /couldn't hear that voice message/);

  const visitor = await db.collection('customers').findOne({ sessionId, channel: 'website' });
  const saved = await db.collection('messages').find({ customerId: visitor._id }).sort({ createdAt: 1 }).toArray();
  assert.equal(saved[0].senderType, 'CUSTOMER');
  assert.equal(saved[0].mediaType, 'audio');
  assert.match(saved[0].mediaUrl, /\.webm$/);
  assert.equal(saved[1].senderType, 'CHATBOT');
});

test('website visitor not signed in: asked once at the start, name + phone saves a new customer, staff replies reach the chat', async () => {
  const sessionId = 'agentsite-contact-test-' + Date.now();
  const first = await chat(sessionId, { message: 'hello' });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.askContact, 'start');
  const second = await chat(sessionId, { message: 'what are your hours' });
  assert.equal(second.body.askContact, undefined, 'only asked once at the start');

  const bad = await api('POST', '/api/web-chat/contact', { body: { sessionId, name: 'Nimal Visitor', phone: '12' } });
  assert.equal(bad.status, 400);

  const phone = '0499 7' + String(Date.now()).slice(-5);
  const saved = await api('POST', '/api/web-chat/contact', { body: { sessionId, name: 'Nimal Visitor', phone } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.match(saved.body.reply, /My Transco/);

  const visitor = await db.collection('customers').findOne({ sessionId, channel: 'website' });
  assert.equal(visitor.linkedBy, 'visitor');
  const added = await db.collection('customers').findOne({ _id: visitor.linkedCustomerId });
  assert.equal(added.name, 'Nimal Visitor');
  assert.equal(added.addedFrom, 'website_chat');

  const again = await api('POST', '/api/web-chat/contact', { body: { sessionId, name: 'Someone Else', phone } });
  assert.equal(again.status, 409);
  const third = await chat(sessionId, { message: 'thanks' });
  assert.equal(third.body.askContact, undefined, 'never asked after giving details');

  // A second visitor typing the SAME number: the customer is not changed and the chat is not linked.
  const other = 'agentsite-contact-test2-' + Date.now();
  await chat(other, { message: 'hi' });
  const dup = await api('POST', '/api/web-chat/contact', { body: { sessionId: other, name: 'Impostor', phone } });
  assert.equal(dup.status, 200);
  const otherChat = await db.collection('customers').findOne({ sessionId: other, channel: 'website' });
  assert.equal(otherChat.linkedCustomerId, undefined);
  assert.equal((await db.collection('customers').findOne({ _id: added._id })).name, 'Nimal Visitor');

  // Staff reply → the visitor's widget gets it.
  const none = await api('POST', '/api/web-chat/updates', { body: { sessionId } });
  assert.deepEqual(none.body.messages, []);
  await db.collection('messages').insertOne({ customerId: visitor._id, senderType: 'HUMAN', content: 'Hi Nimal, we can help', isRead: true, createdAt: new Date() });
  const got = await api('POST', '/api/web-chat/updates', { body: { sessionId } });
  assert.equal(got.body.messages.length, 1);
  assert.equal(got.body.messages[0].text, 'Hi Nimal, we can help');
  const after = await api('POST', '/api/web-chat/updates', { body: { sessionId, after: got.body.messages[0].id } });
  assert.deepEqual(after.body.messages, []);
});

test('arrival reminder: about a week before PEBL arrival, a My Transco account gets the Wattala message once', async () => {
  const inDays = (n) => new Date(Date.now() + n * 86400000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Australia/Sydney' });
  const account = await db.collection('customers').insertOne({ phoneNumber: '61499' + String(Date.now()).slice(-6), name: 'Arrival Tester', portalJoinedAt: new Date(), mode: 'CHATBOT', status: 'ACTIVE' });
  const noAccount = await db.collection('customers').insertOne({ phoneNumber: '61498' + String(Date.now()).slice(-6), name: 'No Account', mode: 'CHATBOT', status: 'ACTIVE' });
  const bl = 'ARR' + String(Date.now()).slice(-6);
  await db.collection('shipments').insertOne({ shipmentNumber: 'SHP-' + bl, hblNumber: bl, customerId: account.insertedId, status: 'in_transit' });
  await db.collection('shipments').insertOne({ shipmentNumber: 'SHP-X' + bl, hblNumber: 'X' + bl, customerId: noAccount.insertedId, status: 'in_transit' });
  await db.collection('shipments').insertOne({ shipmentNumber: 'SHP-D' + bl, hblNumber: 'D' + bl, customerId: account.insertedId, status: 'in_transit', doorDeliveryDestination: 'Kandy' });

  const chatMessages = async () => {
    const chat = await db.collection('customers').findOne({ channel: 'website', linkedCustomerId: account.insertedId, linkedBy: 'signin' });
    return chat ? db.collection('messages').find({ customerId: chat._id, senderType: 'HUMAN' }).toArray() : [];
  };

  try {
    peblArrival = inDays(20);
    const tooEarly = await api('POST', '/api/arrival-reminders/run', { token: staffToken });
    assert.equal(tooEarly.status, 200, JSON.stringify(tooEarly.body));
    assert.equal((await chatMessages()).length, 0, 'nothing 20 days out');

    // Next day's check: 5 days out → the reminder.
    await db.collection('shipments').updateMany({ hblNumber: { $in: [bl, 'D' + bl] } }, { $unset: { peblEta: '' } });
    peblArrival = inDays(5);
    await api('POST', '/api/arrival-reminders/run', { token: staffToken });
    let sent = await chatMessages();
    assert.equal(sent.length, 1, 'one reminder (door delivery BL skipped)');
    assert.match(sent[0].content, new RegExp(`BL ${bl}`));
    assert.match(sent[0].content, /Wattala/);
    const ship = await db.collection('shipments').findOne({ hblNumber: bl });
    assert.ok(ship.arrivalReminder && ship.arrivalReminder.sentAt);
    assert.equal(await db.collection('shipments').countDocuments({ hblNumber: 'X' + bl, arrivalReminder: { $exists: true } }), 0, 'no My Transco account → no reminder');

    // Same date again → nothing new; PEBL moves it 4 days later → one update.
    await db.collection('shipments').updateOne({ hblNumber: bl }, { $unset: { peblEta: '' } });
    await api('POST', '/api/arrival-reminders/run', { token: staffToken });
    assert.equal((await chatMessages()).length, 1);
    await db.collection('shipments').updateOne({ hblNumber: bl }, { $unset: { peblEta: '' } });
    peblArrival = inDays(9);
    await api('POST', '/api/arrival-reminders/run', { token: staffToken });
    sent = await chatMessages();
    assert.equal(sent.length, 2);
    assert.match(sent[1].content, /has changed/);
  } finally {
    peblArrival = '12 Nov 2026';
  }
});
