require('dotenv').config({ quiet: true });

const http = require('http');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const express = require('express');
const axios = require('axios');
const { ObjectId } = require('mongodb');

const multer = require('multer');

const { connectToDatabase, customers, messages, processedWhatsAppMessages, users, bookings, settings, shipmentHistory, shipments, consolidations, receivers, campaigns, segments, payments } = require('./db');
const { initWebSocketServer, broadcast } = require('./websocket');
const { hearAudio } = require('./voiceHear');
const { normalizePhoneNumber } = require('./normalizePhone');
const { readRowsFromBuffer, processImportRows } = require('./importLogic');
const { parseShipmentSheet, runShipmentImport } = require('./shipmentImport');
const { getDb } = require('./db');
const { createCustomerAuth } = require('./customerAuth');
const { createCustomerTools, hasRealName } = require('./customerTools');
const agentAnswer = require('./agentAnswer');
const quickReplies = require('./quickReplies');
const customerPhotos = require('./customerPhotos');

// Memory storage — files are small (a customer sheet, not a video) and
// this only ever runs the parse-then-discard import flow, never needs to
// persist the upload itself.
const importUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const okExt = /\.(xlsx|xls|csv)$/i.test(file.originalname);
    if (!okExt) return cb(new Error('Only .xlsx, .xls, or .csv files are supported'));
    cb(null, true);
  }
});

// Staff-sent attachments (flyers, videos, documents) — unlike the import
// above, these need to persist and be reachable at a public URL so
// WhatsApp's own servers can fetch them (the same `link` pattern already
// proven for the bot's own flyer/video sends). Written to a Railway
// volume, not the app's own bundled `media` folder, since anything saved
// to the container's ephemeral local disk is lost on the next deploy.
const ATTACHMENT_UPLOAD_DIR = process.env.MEDIA_UPLOAD_DIR || '/data/media-uploads';
fs.mkdirSync(ATTACHMENT_UPLOAD_DIR, { recursive: true });

const attachmentUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, ATTACHMENT_UPLOAD_DIR),
    filename: (req, file, cb) => {
      const unique = crypto.randomBytes(16).toString('hex');
      cb(null, `${unique}${path.extname(file.originalname).toLowerCase()}`);
    }
  }),
  // WhatsApp's own per-type caps (image 5MB, video/audio 16MB, document
  // 100MB) vary by type multer can't yet know at this point — 16MB covers
  // image/video/audio comfortably; a staff PDF/doc bigger than that is
  // rare enough not to special-case yet.
  limits: { fileSize: 16 * 1024 * 1024 }
});

const app = express();

// Default 100kb is too small for a campaign email's flyer attachment
// (base64-encoded, so a ~5MB image becomes ~7MB of JSON) — raised
// globally rather than per-route since no other endpoint needs a small
// body and Express doesn't let two json() parsers with different limits
// coexist cleanly on overlapping paths.
app.use(express.json({ limit: '10mb' }));


// ============================================================
// CORS
// ============================================================

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }

  next();
});


// ============================================================
// MAINTENANCE MODE (global pause)
// ============================================================
//
// A single global on/off switch, checked before every AUTOMATED
// (CHATBOT-mode) reply on both WhatsApp and the website. Deliberately
// does NOT affect conversations already in HUMAN mode — staff who've
// already taken a conversation over can keep replying manually; this
// only stops the bot from picking up new or ongoing automated
// conversations. Built for exactly one scenario: someone finds the
// bot and starts abusing it (spam, prank messages) — staff can shut
// off all automated replies instantly from the console, everywhere,
// without needing to touch Flowise or redeploy anything.
//
// Two independent flags (websitePaused, whatsappPaused) rather than
// one — the website widget is publicly discoverable by anyone who
// visits transcosydney.com.au, so it's a more likely target for abuse
// than WhatsApp (which requires already having the business number).
// Staff need to be able to shut off just the exposed channel without
// silencing WhatsApp for genuine customers at the same time. "Stop
// All"/"Resume All" in the console is just both flags set together in
// one request — there's no separate third flag for it, which would
// only invite a state where it disagrees with the two real ones.
//
// Combined English/Sinhala/Tamil text, since language isn't known yet
// at this point — the classifier that would normally detect it
// (Flowise) is exactly what's being skipped while paused. Shared by
// both channels; no reason for the wording to differ.

const MAINTENANCE_MESSAGE =
  "👋 Thanks for reaching out! Our chat assistant is temporarily paused for maintenance — we'll be back shortly. For anything urgent, please call us on 0468 382 023.\n\n" +
  "ආයුබෝවන්! අපේ chat assistant එක temporary maintenance එකක් සඳහා නවත්වලා තියෙනවා — ඉක්මනින්ම නැවත ලැබෙනවා. හදිසි නම් 0468 382 023 අමතන්න.\n\n" +
  "வணக்கம்! எங்கள் chat assistant தற்காலிகமாக maintenance காரணமாக நிறுத்தப்பட்டுள்ளது — விரைவில் மீண்டும் வரும். அவசரமெனில் 0468 382 023 ஐ அழைக்கவும்.";

// The console's on/off switches themselves.
async function websitePauseFlag() {
  const doc = await settings().findOne({ _id: 'global' });
  return Boolean(doc?.websitePaused);
}

async function whatsappPauseFlag() {
  const doc = await settings().findOne({ _id: 'global' });
  return Boolean(doc?.whatsappPaused);
}

// Whether the bot replies: the switch, or a closure notice that pauses
// the bot right now (console → Notices; it ends on its own).
const notices = require('./notices');
async function isWebsitePausedOn() {
  return (await websitePauseFlag()) || Boolean(await notices.activeBotClosure());
}

async function isWhatsAppPausedOn() {
  return (await whatsappPauseFlag()) || Boolean(await notices.activeBotClosure());
}

// Staff can reword the paused reply from the console's Bot settings
// page. Blank/unset falls back to the built-in 3-language message.
// During a bot-pausing closure, the closure's own message is used.
async function getPauseMessage() {
  const closure = await notices.activeBotClosure();
  if (closure) return notices.closureBotMessage(closure);
  const doc = await settings().findOne({ _id: 'global' });
  const custom = typeof doc?.pauseMessage === 'string' ? doc.pauseMessage.trim() : '';
  return custom || MAINTENANCE_MESSAGE;
}


// ============================================================
// MEDIA
// ============================================================
//
// Files are stored in:
//
// transco_be/media/Box_Flyer.jpg
// transco_be/media/BOX_Promo_video.mp4
//
// They will be available publicly as:
//
// https://YOUR-NGROK-URL.ngrok-free.app/media/Box_Flyer.jpg
// https://YOUR-NGROK-URL.ngrok-free.app/media/BOX_Promo_video.mp4
//
// WhatsApp needs these files to be accessible through a public HTTPS URL.
//

app.use('/media', express.static('media'));

// Staff-uploaded attachments — served from the persistent volume, not
// the bundled `media` folder above (see attachmentUpload's own comment).
app.use('/uploads', express.static(ATTACHMENT_UPLOAD_DIR));


// ============================================================
// AUTH MIDDLEWARE
// ============================================================
//
// Until now, signSession()/verifySession() (defined further below,
// but hoisted since they're function declarations) were fully
// implemented but only ever actually checked by GET /api/auth/session
// — every other route, including every one that mutates data, was
// wide open to anyone who found the URL. This closes that gap.
//
// Scoped to '/api' only, so /webhook (Meta's own verify-token scheme,
// no staff session exists), /media, and /uploads (must stay publicly
// fetchable — WhatsApp's servers and customers with a direct link have
// no staff token) are never touched by this at all, without needing to
// be listed anywhere. Within '/api', an explicit PUBLIC allowlist
// (not a blocklist) so a new route added later without thinking about
// auth is protected by default instead of silently shipping open.
// Relative to the '/api' mount point below — Express strips the
// mount prefix from req.path inside an app.use(mountPath, ...)
// handler, so these must NOT repeat the leading '/api'.
const PUBLIC_API_PREFIXES = [
  '/auth/login',   // issues the token — can't require one to get one
  '/web-chat',     // public website chat widget, no staff session
  '/public/',      // read-only website data (e.g. the shipping calendar) — see scheduleRoutes.js
  '/email-oauth/', // Google sends the browser back after "Connect Gmail" — checks its own signed state (emailRoutes.js)
  '/portal/'       // My Transco — applies its own CUSTOMER auth (portalRoutes.js);
                   // trailing slash so e.g. a future '/portal-x' route isn't public
];

function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  const payload = verifySession(token);

  if (!payload) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  req.user = payload;
  next();
}

// Staff page access (staffAccess.js): a Warehouse or Custom login only
// reaches the API calls of the console pages it has.
const staffAccess = require('./staffAccess');
const pageAccess = staffAccess.createAccessMiddleware({ users, ObjectId });

app.use('/api', (req, res, next) => {
  if (PUBLIC_API_PREFIXES.some((prefix) => req.path.startsWith(prefix))) {
    return next();
  }
  return requireAuth(req, res, (err) => (err ? next(err) : pageAccess(req, res, next)));
});


// ============================================================
// ENVIRONMENT VARIABLES
// ============================================================

const {
  WHATSAPP_TOKEN,
  PHONE_NUMBER_ID,
  VERIFY_TOKEN,
  FLOWISE_URL,
  FLOWISE_CHATFLOW_ID,
  PORT,
  MONGODB_URI,
  STAFF_EMAIL,
  STAFF_PASSWORD,

  // Public URL of this backend.
  // Example:
  // https://abc123.ngrok-free.app
  MEDIA_BASE_URL,

  // WhatsApp Graph API
  WHATSAPP_API_BASE_URL =
    'https://graph.facebook.com/v20.0',

  // Resend (booking notification emails)
  RESEND_API_KEY,
  STAFF_NOTIFICATION_EMAIL = 'Transcosydney@gmail.com',

  // Staff WhatsApp number to notify on new bookings, in international
  // format with no + or spaces (e.g. 94701133676). TEST NUMBER for now
  // — swap for the real staff number once confirmed.
  STAFF_NOTIFICATION_PHONE = '94701133676',

  // Groq Whisper (voice message transcription)
  GROQ_API_KEY,

  // Google Calendar (service account JSON, as a single-line string)
  GOOGLE_SERVICE_ACCOUNT_JSON,
  GOOGLE_CALENDAR_ID = 'transcosydney@gmail.com'
} = process.env;


// ============================================================
// PASSWORD FUNCTIONS
// ============================================================

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');

  return `${salt}:${hash}`;
}


function verifyPassword(password, stored) {
  const [salt, hash] = (stored || '').split(':');

  if (!salt || !hash) {
    return false;
  }

  const hashBuf = Buffer.from(hash, 'hex');
  const testBuf = crypto.scryptSync(password, salt, 64);

  return (
    hashBuf.length === testBuf.length &&
    crypto.timingSafeEqual(hashBuf, testBuf)
  );
}


// ============================================================
// INITIAL STAFF USER
// ============================================================

async function seedStaffUser() {
  const existing = await users().countDocuments({});

  if (existing > 0) {
    return;
  }

  if (!STAFF_EMAIL || !STAFF_PASSWORD) {
    console.warn(
      'No users exist yet and STAFF_EMAIL/STAFF_PASSWORD are not set — no staff account seeded.'
    );

    return;
  }

  const email = STAFF_EMAIL.toLowerCase();

  const name =
    email.split('@')[0]?.replace(/[._]/g, ' ') || 'Agent';

  await users().insertOne({
    email,
    passwordHash: hashPassword(STAFF_PASSWORD),
    name
  });

  console.log(`Seeded initial staff account: ${email}`);
}


// ============================================================
// SESSION
// ============================================================

// Was previously always crypto.randomBytes(...) with no env override —
// meaning a brand new secret every process boot, silently invalidating
// every staff member's session on every restart/redeploy. Now prefers
// a persisted SESSION_SECRET env var; only falls back to a random,
// process-local one (with a loud warning) if that var isn't set yet.
const SESSION_SECRET =
  process.env.SESSION_SECRET ||
  (() => {
    console.warn(
      'SESSION_SECRET is not set as an environment variable — using a random ' +
      'value for this process only. Every staff member will be logged out on ' +
      'the next restart/redeploy until SESSION_SECRET is set persistently.'
    );
    return crypto.randomBytes(32).toString('hex');
  })();


function signSession(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');

  const signature = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(body)
    .digest('base64url');

  return `${body}.${signature}`;
}


function verifySession(token) {
  if (!token) {
    return null;
  }

  const [body, signature] = token.split('.');

  if (!body || !signature) {
    return null;
  }

  const expected = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(body)
    .digest('base64url');

  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);

  if (
    sigBuf.length !== expBuf.length ||
    !crypto.timingSafeEqual(sigBuf, expBuf)
  ) {
    return null;
  }

  try {
    return JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8')
    );
  } catch {
    return null;
  }
}


// Customer (My Transco) tokens — signed with a key derived from
// SESSION_SECRET for that purpose only, so they can never pass the staff
// verifySession() above, and vice versa. See customerAuth.js.
const customerAuth = createCustomerAuth(SESSION_SECRET);


// ============================================================
// CUSTOMER
// ============================================================

async function findOrCreateCustomer(phoneNumber, waName) {
  const result = await customers().findOneAndUpdate(
    { phoneNumber },

    {
      $setOnInsert: {
        phoneNumber,
        name: waName || phoneNumber,
        mode: 'CHATBOT',
        // ACTIVE by default — a real customer contacting us right now.
        // Only the Excel importer sets HISTORICAL, and only on customers
        // it creates itself; this never downgrades an existing status.
        status: 'ACTIVE'
      },
      // Merges into whatever sources a historical-import match already
      // has (e.g. ["historical"] -> ["historical","whatsapp"]) rather
      // than overwriting — this is the "historical customer later
      // messages WhatsApp" merge the Contacts source badges rely on.
      $addToSet: { sources: 'whatsapp' }
    },

    {
      upsert: true,
      returnDocument: 'after',
      includeResultMetadata: true
    }
  );

  return {
    customer: result.value,
    isNewCustomer: Boolean(result.lastErrorObject?.upserted)
  };
}


// ============================================================
// SAVE MESSAGE
// ============================================================

async function saveMessage({
  customerId,
  senderType,
  content,
  isRead,
  replyToMessageId,
  whatsappStatus,
  mediaUrl = null,
  mediaType = null,
  staffAlert = null
}) {
  const doc = {
    customerId,
    senderType,
    content,
    isRead,
    replyToMessageId,
    whatsappStatus,
    mediaUrl,
    mediaType,
    ...(staffAlert ? { staffAlert } : {}),
    createdAt: new Date()
  };

  const { insertedId } = await messages().insertOne(doc);

  return {
    _id: insertedId,
    ...doc
  };
}


// ============================================================
// BOOKING NOTIFICATION EMAIL
// ============================================================
//
// Fired whenever a customer books a Tue-Fri drop-off through the
// chatbot. Sent via Resend (not Gmail SMTP — see project notes on why).
// Best-effort only: a failed email should never block the booking
// itself or the customer's WhatsApp reply.

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Turns "friday" into "Friday, 5 September 2026" — the actual calendar
// date, not just the weekday name, so there's no ambiguity about which
// Friday a booking is for. Reuses nextDateForWeekday (below — function
// declarations are hoisted, so this is fine despite the definition
// order), the same date math already used for the Google Calendar
// sync. Falls back to just the weekday name if anything goes wrong,
// rather than letting a date-formatting hiccup break the notification.
const MONTH_NAMES_FULL = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

function formatBookingDayLine(booking) {
  if (!booking.requestedDay) return 'Home pickup — day to be arranged by phone';
  const dayLabel =
    booking.requestedDay.charAt(0).toUpperCase() +
    booking.requestedDay.slice(1);

  try {
    const date = resolveBookingDate(booking);
    // Built manually from the UTC-suffixed getters (matching the
    // getSydneyNow()/nextDateForWeekday() convention) rather than
    // toLocaleDateString(..., {timeZone: 'Australia/Sydney'}) — that
    // asks the runtime's own timezone database to do the conversion,
    // which is exactly the fragile pattern that caused a booking to
    // be mislabeled with the wrong date in the first place.
    const dateLabel = `${date.getUTCDate()} ${MONTH_NAMES_FULL[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
    return `${dayLabel}, ${dateLabel}`;
  } catch (err) {
    return dayLabel;
  }
}

async function sendBookingEmail(booking) {

  if (!RESEND_API_KEY) {
    console.warn('RESEND_API_KEY not configured — skipping booking email.');
    return;
  }

  const dayLabel = formatBookingDayLine(booking);

  // boxSummary is a short plain-English line the LLM itself generated
  // from the conversation (e.g. "3 Tea Chest boxes") — see
  // booking_box_summary in the system prompt. Not the raw chat log.
  const boxHtml = booking.boxSummary
    ? `<p><strong>Boxes:</strong> ${escapeHtml(booking.boxSummary)}</p>`
    : `<p><em>No box details given yet — booking made with name/day/time only.</em></p>`;

  try {

    await axios.post(

      'https://api.resend.com/emails',

      {
        from: 'Transco Bookings <onboarding@resend.dev>',
        to: STAFF_NOTIFICATION_EMAIL,
        subject: `New drop-off booking — ${dayLabel} at ${booking.requestedTime}`,
        html:
          `<p><strong>New Tue-Fri drop-off booking</strong></p>` +
          `<p>Customer: ${booking.customerName || booking.phoneNumber}</p>` +
          `<p>Phone: ${booking.phoneNumber}</p>` +
          `<p>Day: ${dayLabel}</p>` +
          `<p>Time: ${booking.requestedTime}</p>` +
          boxHtml
      },

      {
        headers: {
          Authorization: `Bearer ${RESEND_API_KEY}`,
          'Content-Type': 'application/json'
        }
      }

    );

  } catch (err) {

    console.error(
      'Booking email failed:',
      err.response?.data ?? err.message
    );
  }
}

// Emails to CUSTOMERS (My Transco password reset). Needs a sender on a
// domain verified in Resend (CUSTOMER_EMAIL_FROM, e.g. "Transco Cargo
// <noreply@transcosydney.com.au>") — Resend's test sender only delivers
// to the Resend account owner. Returns true when Resend accepted it.
async function sendCustomerEmail({ to, subject, html }) {
  if (!RESEND_API_KEY) {
    console.warn('RESEND_API_KEY not configured — customer email not sent.');
    return false;
  }
  try {
    await axios.post('https://api.resend.com/emails', {
      from: process.env.CUSTOMER_EMAIL_FROM || 'Transco Cargo <onboarding@resend.dev>',
      to,
      subject,
      html
    }, { headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' } });
    return true;
  } catch (err) {
    console.error('Customer email failed:', err.response?.data ?? err.message);
    return false;
  }
}


// ============================================================
// BOOKING NOTIFICATION — STAFF WHATSAPP
// ============================================================
//
// Sends a short WhatsApp message to one or more staff numbers whenever
// a booking is created, alongside the email. STAFF_NOTIFICATION_PHONE
// accepts a comma-separated list (e.g. "94701133676,61468382023") to
// notify several people — a single number still works exactly as
// before. Uses the same sendWhatsAppMessage() function used for
// customer replies — it's a generic "to any number" sender, not
// customer-specific. Best-effort per number: one failing (or one bad
// number in the list) never blocks the others or the booking itself.

async function sendStaffBookingWhatsApp(booking) {

  const staffNumbers = (STAFF_NOTIFICATION_PHONE || '')
    .split(',')
    .map(n => n.trim())
    .filter(Boolean);

  if (staffNumbers.length === 0) {
    console.warn('STAFF_NOTIFICATION_PHONE not configured — skipping staff WhatsApp notification.');
    return;
  }

  const dayLabel = formatBookingDayLine(booking);

  // Kept short on purpose — this is a quick mobile alert, not the full
  // record. boxSummary (if present) is already a short line the LLM
  // generated itself, e.g. "3 Tea Chest boxes" — not a chat transcript.
  const text =
    `📅 New drop-off booking\n\n` +
    `Customer: ${booking.customerName || booking.phoneNumber}\n` +
    `Phone: ${booking.phoneNumber}\n` +
    `Day: ${dayLabel}\n` +
    `Time: ${booking.requestedTime}` +
    (booking.boxSummary ? `\nBoxes: ${booking.boxSummary}` : '');

  for (const number of staffNumbers) {
    try {
      await sendWhatsAppMessage(number, text);
    } catch (err) {
      console.error(
        `Staff booking WhatsApp notification failed (${number}):`,
        err.response?.data ?? err.message
      );
    }
  }
}


// ============================================================
// GOOGLE CALENDAR (booking events)
// ============================================================
//
// Uses a service account with the JWT bearer flow directly via axios,
// instead of the googleapis SDK — keeps the dependency footprint the
// same as the rest of this project (raw HTTP calls to WhatsApp, PEBL,
// Resend). Requires the target calendar to be manually shared with the
// service account's client_email, with "Make changes to events".

function base64url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function getGoogleCalendarAccessToken(credentials) {
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));

  const now = Math.floor(Date.now() / 1000);

  const claimSet = base64url(JSON.stringify({
    iss: credentials.client_email,
    scope: 'https://www.googleapis.com/auth/calendar',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  }));

  const signatureInput = `${header}.${claimSet}`;

  const signature = crypto
    .sign('RSA-SHA256', Buffer.from(signatureInput), credentials.private_key)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

  const jwt = `${signatureInput}.${signature}`;

  const response = await axios.post(
    'https://oauth2.googleapis.com/token',

    new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt
    }).toString(),

    {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      }
    }
  );

  return response.data.access_token;
}


// Computes the current Sydney wall-clock time WITHOUT depending on the
// runtime's own Intl/timezone database. The previous approach — new
// Date(new Date().toLocaleString('en-US', {timeZone: 'Australia/
// Sydney'})) — silently breaks if the hosting environment's timezone
// data is incomplete, which is confirmed to have happened live: a
// "tomorrow" booking resolved to the wrong weekday entirely. This
// applies Sydney's own fixed DST rule directly instead: AEDT (UTC+11)
// from the first Sunday of October to the first Sunday of April, AEST
// (UTC+10) otherwise — no timezone database needed at all.
// IMPORTANT: the returned Date is deliberately shifted, so always read
// it back with the UTC-suffixed getters (getUTCDay, getUTCHours,
// getUTCDate, etc.) — never the plain local getters, which would
// apply the server's OWN timezone on top and double-shift it. Every
// function below that works with "Sydney time" follows this same
// convention, so they can all be combined safely.
function getSydneyNow(baseUtcDate) {
  const utcNow = baseUtcDate || new Date();
  const year = utcNow.getUTCFullYear();

  const firstSundayUTC = (y, monthIndex0) => {
    const d = new Date(Date.UTC(y, monthIndex0, 1));
    return new Date(Date.UTC(y, monthIndex0, 1 + ((7 - d.getUTCDay()) % 7)));
  };

  const aprFirstSunday = firstSundayUTC(year, 3);
  const octFirstSunday = firstSundayUTC(year, 9);

  const isDST = utcNow >= octFirstSunday || utcNow < aprFirstSunday;
  const offsetHours = isDST ? 11 : 10;

  return new Date(utcNow.getTime() + offsetHours * 60 * 60 * 1000);
}

// Finds the next real calendar date for a weekday name + HH:MM time,
// in Australia/Sydney time. If that day/time is later today, uses
// today; otherwise rolls forward to next week's occurrence. Returned
// Date follows the same "read with UTC getters" convention as
// getSydneyNow() above.

function nextDateForWeekday(dayName, timeHHMM, referenceSydneyNow) {
  const DAY_NAMES = [
    'sunday', 'monday', 'tuesday', 'wednesday',
    'thursday', 'friday', 'saturday'
  ];

  const targetDow = DAY_NAMES.indexOf(dayName.toLowerCase());

  const nowSydney = referenceSydneyNow || getSydneyNow();

  const [hh, mm] = timeHHMM.split(':').map(Number);

  let diff = (targetDow - nowSydney.getUTCDay() + 7) % 7;

  if (diff === 0) {
    const nowMinutes = nowSydney.getUTCHours() * 60 + nowSydney.getUTCMinutes();
    const targetMinutes = hh * 60 + mm;

    if (targetMinutes <= nowMinutes) {
      diff = 7;
    }
  }

  return new Date(Date.UTC(
    nowSydney.getUTCFullYear(),
    nowSydney.getUTCMonth(),
    nowSydney.getUTCDate() + diff,
    hh, mm, 0, 0
  ));
}

// YYYY-MM-DD for a weekday name + time, resolved ONCE (either against
// live "now", or against a specific reference instant for backfilling
// an existing booking using its own createdAt) — this is what makes a
// weekday-only booking's date permanent instead of being silently
// re-derived (and drifting a week forward) on every later fetch. See
// resolveBookingDate() below for why re-deriving from "now" every time
// was the actual bug.
function dateStringForWeekday(dayName, timeHHMM, referenceSydneyNow) {
  const date = nextDateForWeekday(dayName, timeHHMM, referenceSydneyNow);
  const pad = n => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

// Resolves the actual target Date for a booking. Every booking now gets
// a real requestedDateISO stored permanently at creation time (see the
// BOOK_DROPOFF handler above), so this just reads it straight back —
// the date is never re-derived from "now" on a later fetch, which used
// to make a booking silently jump a week forward once its requested
// time-of-day had passed. The day-name lookup below only exists as a
// safety net for any booking record that predates that fix and hasn't
// been backfilled.
function resolveBookingDate(booking) {
  // Home pickup (My Transco): no drop-off slot — our team arranges the
  // day by phone, so it sits on the day it was booked.
  if (!booking.requestedDay && !booking.requestedDateISO) {
    return new Date(booking.createdAt || Date.now());
  }
  if (booking.requestedDateISO) {
    const [y, m, d] = booking.requestedDateISO.split('-').map(Number);
    const [hh, mm] = booking.requestedTime.split(':').map(Number);
    return new Date(Date.UTC(y, m - 1, d, hh, mm, 0, 0));
  }
  return nextDateForWeekday(booking.requestedDay, booking.requestedTime);
}

// YYYY-MM-DD from a resolveBookingDate() result — shared by the REST
// listing and the booking.created broadcast so a live-socket booking and
// a page-refreshed one always carry the same resolvedDate shape.
function resolvedDateString(booking) {
  const date = resolveBookingDate(booking);
  const pad = n => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}


// Reads via the UTC-suffixed getters — date here follows the
// getSydneyNow()/nextDateForWeekday() convention (a Date object
// deliberately shifted so its UTC getters report Sydney wall-clock
// values). Produces a floating (no offset) datetime string; Google
// Calendar is told separately (see the "timeZone: 'Australia/Sydney'"
// field alongside this) how to interpret it — so this never depends
// on our own runtime's timezone database either.
function formatCalendarDateTime(date) {
  const pad = n => String(n).padStart(2, '0');

  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:00`
  );
}


// Returns the created event's id (to be stored on the booking so it can
// be deleted later if the booking is deleted), or null if calendar sync
// isn't configured or the call fails.

async function createCalendarEvent(booking) {

  if (!GOOGLE_SERVICE_ACCOUNT_JSON) {
    console.warn('GOOGLE_SERVICE_ACCOUNT_JSON not configured — skipping calendar event.');
    return null;
  }

  try {

    const credentials = JSON.parse(GOOGLE_SERVICE_ACCOUNT_JSON);
    const accessToken = await getGoogleCalendarAccessToken(credentials);

    const startDate = resolveBookingDate(booking);
    const endDate = new Date(startDate.getTime() + 30 * 60 * 1000);

    const response = await axios.post(

      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(GOOGLE_CALENDAR_ID)}/events`,

      {
        summary: `Drop-off: ${booking.customerName || booking.phoneNumber}`,
        // Google always shows the service account under "Created by" (it
        // can't be renamed), so the notes say who it's from and where it came in.
        description: [
          'Transco Cargo Sydney Warehouse',
          booking.bookingCode ? `Booking: ${booking.bookingCode}` : null,
          `Phone: ${booking.phoneNumber}`,
          ({ portal: 'Booked via website (My Transco).', website: 'Booked via website chat.', walk_in: 'Walk-in at the warehouse.' })[booking.channel] || 'Booked via WhatsApp.'
        ].filter(Boolean).join('\n'),

        start: {
          dateTime: formatCalendarDateTime(startDate),
          timeZone: 'Australia/Sydney'
        },

        end: {
          dateTime: formatCalendarDateTime(endDate),
          timeZone: 'Australia/Sydney'
        }
      },

      {
        headers: {
          Authorization: `Bearer ${accessToken}`
        }
      }
    );

    return response.data.id;

  } catch (err) {

    console.error(
      'Calendar event creation failed:',
      err.response?.data ?? err.message
    );

    return null;
  }
}


// Best-effort cleanup companion to createCalendarEvent — called when a
// booking with a stored calendarEventId is deleted. A 404/410 from Google
// (event already gone) is treated as success, not an error.

async function deleteCalendarEvent(eventId) {

  if (!GOOGLE_SERVICE_ACCOUNT_JSON || !eventId) {
    return;
  }

  try {

    const credentials = JSON.parse(GOOGLE_SERVICE_ACCOUNT_JSON);
    const accessToken = await getGoogleCalendarAccessToken(credentials);

    await axios.delete(

      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(GOOGLE_CALENDAR_ID)}/events/${encodeURIComponent(eventId)}`,

      {
        headers: {
          Authorization: `Bearer ${accessToken}`
        }
      }
    );

  } catch (err) {

    const status = err.response?.status;

    if (status === 404 || status === 410) {
      return;
    }

    console.error(
      'Calendar event deletion failed:',
      err.response?.data ?? err.message
    );
  }
}


// ============================================================
// SEND + TRACK OUTBOUND MESSAGE
// ============================================================
//
// IMPORTANT:
//
// If Flowise returns:
//
// [[BOX_MEDIA]]
//
// we do NOT send that text to the customer.
//
// Instead:
//
// 1. Video
// 2. Flyer image
//
// No long text.
//

async function sendAndTrackOutbound(
  customer,
  senderType,
  content,
  replyToMessageId = null,
  skipShowMenu = false,
  // Bot answers only: { question, welcome } — see quickReplies.js.
  // question → reply buttons (📝 Book / ☰ Menu / a fitting one);
  // welcome → a one-line welcome on top (a new customer's first answer).
  answerOpts = null
) {
  const HANDOFF_MARKER = '[[HANDOFF]]';
  const BOX_MEDIA_MARKER = '[[SEND_VIDEO]]';
  const FLYER_ONLY_MARKER = '[[SEND_FLYER]]';
  const SHOW_MENU_MARKER = '[[SHOW_MENU]]';
  const ASK_QUANTITY_MARKER = '[[ASK_QUANTITY]]';
  const SHOW_BOX_MENU_MARKER = '[[SHOW_BOX_MENU]]';
  const SHOW_AIR_MENU_MARKER = '[[SHOW_AIR_MENU]]';
  const SHOW_SEA_MENU_MARKER = '[[SHOW_SEA_MENU]]';
  const SHOW_FREIGHT_MODE_MENU_MARKER = '[[SHOW_FREIGHT_MODE_MENU]]';
  const SHOW_PICKUP_DELIVERY_MENU_MARKER = '[[SHOW_PICKUP_DELIVERY_MENU]]';
  const SHOW_PICKUP_DELIVERY_MENU_INDIA_MARKER = '[[SHOW_PICKUP_DELIVERY_MENU_INDIA]]';
  const SHOW_COUNTRY_MENU_MARKER = '[[SHOW_COUNTRY_MENU]]';
  const SET_NAME_RE = /^\[\[SET_NAME:([^\]]+)\]\]/;
  const ALSO_MARKER = '[[ALSO]]';

  // A menu reply can carry answers to the customer's other questions
  // after [[ALSO]] — send those first as their own message, so the menu
  // is the last thing they see and can tap.
  if (typeof content === 'string' && content.includes(ALSO_MARKER)) {
    const [mainPart, ...rest] = content.split(ALSO_MARKER);
    const extraText = rest.join('\n\n').trim();
    if (extraText) {
      await sendAndTrackOutbound(customer, senderType, extraText, replyToMessageId, true);
    }
    content = mainPart;
  }

  const needsAttention = content.startsWith(HANDOFF_MARKER);

  let cleanContent = needsAttention
    ? content.slice(HANDOFF_MARKER.length).trimStart()
    : content;

  // The customer stated (or corrected) their real name in
  // conversation — not necessarily as part of completing a booking
  // (that case is handled separately, wherever this reply's booking
  // marker is parsed). Update the console's display name right away,
  // rather than trusting only the WhatsApp profile display name (a
  // nickname, a shared family phone, a business name — already known
  // to be unreliable, see the booking flow's own name-capture notes).
  const setNameMatch = cleanContent.match(SET_NAME_RE);
  if (setNameMatch) {
    const statedName = setNameMatch[1].trim();
    cleanContent = cleanContent.slice(setNameMatch[0].length).trimStart();
    if (statedName) {
      await customers().updateOne(
        { _id: customer._id },
        { $set: { name: statedName } }
      );
    }
  }

  // Can appear anywhere in the reply (typically appended at the very
  // end, after a video/flyer's accompanying text, or after a Sea/Air
  // Freight info dump) — stripped up front, independent of whichever
  // branch below actually sends the content, so the relevant native
  // menu shows after it regardless of whether this reply also included
  // media.
  const wantsBoxMenu = cleanContent.includes(SHOW_BOX_MENU_MARKER);
  if (wantsBoxMenu) {
    cleanContent = cleanContent.split(SHOW_BOX_MENU_MARKER).join('').trim();
  }

  const wantsAirMenu = cleanContent.includes(SHOW_AIR_MENU_MARKER);
  if (wantsAirMenu) {
    cleanContent = cleanContent.split(SHOW_AIR_MENU_MARKER).join('').trim();
  }

  const wantsSeaMenu = cleanContent.includes(SHOW_SEA_MENU_MARKER);
  if (wantsSeaMenu) {
    cleanContent = cleanContent.split(SHOW_SEA_MENU_MARKER).join('').trim();
  }

  // Sea-vs-Air comparison (request_type=15) shouldn't nudge the
  // customer toward Sea Freight with a Sea-only menu before they've
  // actually chosen — they asked specifically to compare, so the menu
  // needs to offer both directions, not assume one.
  const wantsFreightModeMenu = cleanContent.includes(SHOW_FREIGHT_MODE_MENU_MARKER);
  if (wantsFreightModeMenu) {
    cleanContent = cleanContent.split(SHOW_FREIGHT_MODE_MENU_MARKER).join('').trim();
  }


  // ==========================================================
  // SHOW MENU COMMAND
  // ==========================================================
  // Flowise's request_type=7 (greeting) now returns [[SHOW_MENU]] +
  // the plain-text greeting. On WhatsApp we discard that plain text
  // entirely and send the native tappable menu instead (the exact
  // same one new customers already get — see sendWelcomeMenu above).
  // This fires for ANY greeting, not just a customer's first-ever
  // message, so returning customers who say "hi" later get the menu
  // too. Nothing else in this reply needs sending, so we return here.
  //
  // skipShowMenu covers one specific overlap: a brand-new customer's
  // very first message already triggers its own eager welcome-menu
  // send (see the webhook handler) before Flowise is even called. If
  // that first message ALSO happens to be a plain greeting, Flowise's
  // own reply would carry this same marker again — skipShowMenu:true
  // for that one call site prevents the menu from being sent twice.

  if (cleanContent.startsWith(SHOW_MENU_MARKER)) {
    // A regular customer saying "Hi" gets a short "Hi [name] 👋, how can
    // I help?" with 📝 Book / ☰ Menu — typing "menu" still opens the menu.
    if (answerOpts && !answerOpts.welcome && !/^\s*(main\s+)?menu\b/i.test(String(answerOpts.question || ''))) {
      return sendAndTrackOutbound(customer, senderType, quickReplies.shortHi(customer), replyToMessageId, true, { question: '' });
    }
    if (!skipShowMenu) {
      await sendWelcomeMenu(customer);
    }
    return;
  }

  // A new customer's first answer: one welcome line on top. (Never in
  // front of a booking marker, which must stay at the very start.)
  if (answerOpts && answerOpts.welcome && cleanContent && !/^\[\[BOOK_DROPOFF/i.test(cleanContent)) {
    cleanContent = quickReplies.SHORT_WELCOME + '\n\n' + cleanContent;
  }


  // ==========================================================
  // ASK QUANTITY COMMAND
  // ==========================================================
  // Flowise's request_type=1 flow prefixes its "how many boxes?"
  // question with [[ASK_QUANTITY]] once box type and (for Tea Chest)
  // nothing else is known yet. On WhatsApp we replace that plain-text
  // question with a native tappable list (1-9 + "10 or more" — see
  // QUANTITY_MENU_ITEMS, capped at 10 rows by WhatsApp's own list
  // limit) instead of leaving it as free text. The question text
  // itself (already in the customer's language) becomes the list's
  // body, so this stays consistent across English/Sinhala/Tamil.

  if (cleanContent.includes(ASK_QUANTITY_MARKER)) {
    const bodyText = cleanContent.split(ASK_QUANTITY_MARKER).join('').trim();
    await sendQuantityMenu(customer, bodyText);
    return;
  }


  // ==========================================================
  // PICKUP OR DELIVERY MENU COMMAND
  // ==========================================================
  // Flowise's request_type=1 flow prefixes its "Wattala warehouse
  // pickup or door delivery?" question with
  // [[SHOW_PICKUP_DELIVERY_MENU]] whenever it needs to know which
  // before it can quote a price. Same pattern as ASK QUANTITY above —
  // the question text becomes the native list's body, staying
  // consistent across English/Sinhala/Tamil. Tapping "Door Delivery"
  // still leads to being asked for a destination next, same as if the
  // customer had typed it — this just saves the typing.

  if (cleanContent.includes(SHOW_PICKUP_DELIVERY_MENU_MARKER)) {
    const bodyText = cleanContent.split(SHOW_PICKUP_DELIVERY_MENU_MARKER).join('').trim();
    await sendPickupDeliveryMenu(customer, bodyText);
    return;
  }

  // India's pickup point is Seven Hills, not Wattala — a separate
  // marker (rather than reusing SHOW_PICKUP_DELIVERY_MENU_MARKER)
  // keeps the button wording correct per country instead of showing
  // an India customer a "Wattala Pickup" button.
  if (cleanContent.includes(SHOW_PICKUP_DELIVERY_MENU_INDIA_MARKER)) {
    const bodyText = cleanContent.split(SHOW_PICKUP_DELIVERY_MENU_INDIA_MARKER).join('').trim();
    await sendPickupDeliveryMenuIndia(customer, bodyText);
    return;
  }

  // Two entirely different pricing/logistics models live behind this
  // one bot (Sri Lanka vs. India) — asked as a tappable menu whenever
  // a generic "I want to send something" intent (request_type=16)
  // doesn't already make the destination clear, same reasoning as
  // pickup-vs-delivery above.
  if (cleanContent.includes(SHOW_COUNTRY_MENU_MARKER)) {
    const bodyText = cleanContent.split(SHOW_COUNTRY_MENU_MARKER).join('').trim();
    await sendCountryMenu(customer, bodyText);
    return;
  }


  // ==========================================================
  // BOOK DROPOFF COMMAND
  // ==========================================================
  // Flowise's request_type=12 (Tue-Fri appointment) prefixes its reply
  // with [[BOOK_DROPOFF:day=X;time=Y]] (optionally ;boxes=SUMMARY,
  // ;name=NAME, ;phone=PHONE — the LLM fills these in itself from its
  // own understanding of the conversation; see the system prompt's
  // booking_box_summary / booking_contact_name / booking_contact_phone
  // notes) once both a valid day and time are known. This saves a
  // pending booking record and notifies the console live — the marker
  // itself is always stripped before the customer sees the message,
  // same pattern as [[HANDOFF]].

  const bookDropoffMatch = cleanContent.match(
    /^\[\[BOOK_DROPOFF:day=([a-z]+);time=([0-9:]+)(?:;date=([0-9-]*))?(?:;boxes=([^;\]]*))?(?:;name=([^;\]]*))?(?:;phone=([^;\]]*))?\]\]/i
  );

  if (bookDropoffMatch) {
    const [fullMarker, requestedDay, requestedTime, requestedDateISO, boxSummary, contactName, contactPhone] = bookDropoffMatch;

    cleanContent = cleanContent.slice(fullMarker.length).trimStart();

    // Always prefer the name/phone the customer just gave for THIS
    // booking — never reuse an old/existing name or number (a
    // WhatsApp display name is often unreliable: nicknames, a shared
    // family phone, a business name). Only fall back to what's on file
    // if the customer's reply genuinely didn't include one (the
    // never-get-stuck path still confirms the booking regardless).
    // requestedDateISO is captured here, permanently, at the moment the
    // booking is made — not re-derived from "now" on every later fetch.
    // A booking made against an explicit date (the marker's own date=
    // group) already has one; a booking made against a bare weekday
    // name ("wednesday") gets one resolved right now, while "now" is
    // still legitimately the reference point. Past bug: leaving this
    // null and re-deriving "next wednesday from now" on every GET
    // /api/bookings meant the SAME booking silently jumped a week
    // forward the instant its requested time-of-day passed — hitting
    // every weekday-only booking at once, not just the one being acted
    // on at the time.
    const normalizedDay = requestedDay.toLowerCase();
    const booking = {
      customerId: customer._id,
      customerName: (contactName && contactName.trim()) || customer.name,
      phoneNumber: (contactPhone && contactPhone.trim()) || customer.phoneNumber,
      requestedDay: normalizedDay,
      requestedTime,
      requestedDateISO: requestedDateISO || dateStringForWeekday(normalizedDay, requestedTime),
      boxSummary: boxSummary ? boxSummary.trim() : null,
      status: 'pending',
      createdAt: new Date()
    };

    const { insertedId } = await bookings().insertOne(booking);

    broadcast('booking.created', {
      _id: insertedId,
      ...booking,
      resolvedDate: resolvedDateString(booking)
    });

    await sendBookingEmail(booking);
    await sendStaffBookingWhatsApp(booking);

    const calendarEventId = await createCalendarEvent(booking);

    if (calendarEventId) {
      await bookings().updateOne(
        { _id: insertedId },
        { $set: { calendarEventId } }
      );
    }
  }


  // ==========================================================
  // BOX MEDIA COMMAND
  // ==========================================================

  const wantsVideo = cleanContent.includes(BOX_MEDIA_MARKER);
  const wantsFlyerOnly = !wantsVideo && cleanContent.includes(FLYER_ONLY_MARKER);

  if (wantsVideo || wantsFlyerOnly) {

    console.log(
      `${wantsVideo ? 'BOX_MEDIA' : 'FLYER_ONLY'} command detected for ${customer.phoneNumber}`
    );

    // Strip the marker itself out of the text that goes on to be sent
    // as a real message below — it was previously only ever checked
    // for, never removed, which didn't matter while this whole branch
    // discarded cleanContent anyway (see the ACCOMPANYING TEXT step
    // further down, added to fix exactly that).
    cleanContent = cleanContent.split(BOX_MEDIA_MARKER).join('').split(FLYER_ONLY_MARKER).join('').trim();

    // --------------------------------------------------------
    // 1. SEND VIDEO (skipped for a flyer-only reply, e.g. the
    // WhatsApp menu's "Sea Freight Info" option — informational,
    // not the general shipping-intent promo)
    // --------------------------------------------------------

    let videoMessage = null;

    if (wantsVideo) {
      videoMessage = await saveMessage({
        customerId: customer._id,
        senderType,
        content: '[BOX PROMO VIDEO]',
        isRead: true,
        replyToMessageId,
        whatsappStatus: null
      });

      try {
        await sendWhatsAppVideo(
          customer.phoneNumber,
          videoMessage._id.toString()
        );

        videoMessage.whatsappStatus = 'SENT';

      } catch (err) {
        console.error(
          'WhatsApp video send failed:',
          err.response?.data ?? err.message
        );

        videoMessage.whatsappStatus = 'FAILED';
      }

      await messages().updateOne(
        { _id: videoMessage._id },
        {
          $set: {
            whatsappStatus: videoMessage.whatsappStatus
          }
        }
      );

      await broadcastMessageCreated(
        customer,
        videoMessage
      );
    }


    // --------------------------------------------------------
    // 2. SEND FLYER IMAGE
    // --------------------------------------------------------

    const flyerMessage = await saveMessage({
      customerId: customer._id,
      senderType,
      content: '[BOX FLYER]',
      isRead: true,
      replyToMessageId,
      whatsappStatus: null
    });

    try {
      await sendWhatsAppImage(
        customer.phoneNumber,
        flyerMessage._id.toString()
      );

      flyerMessage.whatsappStatus = 'SENT';

    } catch (err) {
      console.error(
        'WhatsApp flyer send failed:',
        err.response?.data ?? err.message
      );

      flyerMessage.whatsappStatus = 'FAILED';
    }

    await messages().updateOne(
      { _id: flyerMessage._id },
      {
        $set: {
          whatsappStatus: flyerMessage.whatsappStatus
        }
      }
    );

    await broadcastMessageCreated(
      customer,
      flyerMessage
    );


    // --------------------------------------------------------
    // 3. ACCOMPANYING TEXT (if any)
    // --------------------------------------------------------
    // Whatever the LLM wrote alongside the marker (e.g. request_type=16's
    // promo blurb or request_type=29's Sea Freight intro) used to be
    // silently discarded — this function returned right after sending
    // the media, so the customer got a bare video/image with zero
    // explanation. That's exactly what showed up as a real bug: a
    // customer asked "what is this video about?" and got no answer at
    // all, just another unexplained flyer image.

    let textMessage = null;

    if (cleanContent) {
      textMessage = await saveMessage({
        customerId: customer._id,
        senderType,
        content: cleanContent,
        isRead: true,
        replyToMessageId,
        whatsappStatus: null
      });

      try {
        await sendWhatsAppMessage(
          customer.phoneNumber,
          cleanContent,
          textMessage._id.toString()
        );

        textMessage.whatsappStatus = 'SENT';

      } catch (err) {
        console.error(
          'WhatsApp text (accompanying media) send failed:',
          err.response?.data ?? err.message
        );

        textMessage.whatsappStatus = 'FAILED';
      }

      await messages().updateOne(
        { _id: textMessage._id },
        { $set: { whatsappStatus: textMessage.whatsappStatus } }
      );

      await broadcastMessageCreated(customer, textMessage);
    }


    // --------------------------------------------------------
    // 4. BOX / AIR / SEA FREIGHT MENU (if requested)
    // --------------------------------------------------------
    // Shown last, after the video/flyer and its explanation, so a
    // customer who's just been sold on the promo can go straight into
    // getting a quote (or another next step) with one tap instead of
    // typing it out.

    if (wantsBoxMenu) {
      await sendBoxTypeMenu(customer);
    }
    if (wantsAirMenu) {
      await sendAirFreightMenu(customer);
    }
    if (wantsSeaMenu) {
      await sendSeaFreightMenu(customer);
    }
    if (wantsFreightModeMenu) {
      await sendFreightModeMenu(customer);
    }


    // --------------------------------------------------------
    // HUMAN HANDOFF
    // --------------------------------------------------------

    if (needsAttention) {
      const attentionSource = replyToMessageId
        ? await messages().findOne({ _id: replyToMessageId })
        : null;
      await markNeedsAttention(customer, attentionSource ?? textMessage ?? flyerMessage);
    }

    return {
      type: wantsVideo ? 'BOX_MEDIA' : 'FLYER_ONLY',
      videoMessage,
      flyerMessage,
      textMessage
    };
  }


  // ==========================================================
  // SAFETY NET — STRIP ANY UNRECOGNIZED MARKER
  // ==========================================================
  // By this point every real marker the tool can return has already
  // been matched and handled above. Anything still shaped like
  // [[SOMETHING]] here is either a marker the LLM hallucinated on its
  // own (has happened — e.g. a made-up [[ASK_DESTINATION]] that isn't
  // one this system defines) or a typo in a real one — either way it
  // must never reach the customer as visible bracket text.
  if (/\[\[[^\]]*\]\]/.test(cleanContent)) {
    console.warn('Unrecognized [[...]] marker in reply, stripping before send:', cleanContent);
    cleanContent = cleanContent.replace(/\[\[[^\]]*\]\]/g, '').trim();
  }


  // ==========================================================
  // NORMAL TEXT MESSAGE
  // ==========================================================

  const outgoing = await saveMessage({
    customerId: customer._id,
    senderType,
    content: cleanContent,
    isRead: true,
    replyToMessageId,
    whatsappStatus: null
  });


  try {
    // A website chat has no WhatsApp number (phoneNumber is its browser
    // session id): the message is read in My Transco instead.
    if (customer.channel === 'website') {
      outgoing.whatsappStatus = null;
    } else {
      // Bot answers with no menu of their own end with reply buttons.
      const buttons = answerOpts && !needsAttention &&
        !wantsBoxMenu && !wantsAirMenu && !wantsSeaMenu && !wantsFreightModeMenu
        ? quickReplies.whatsappButtons(answerOpts.question)
        : null;
      // WhatsApp's button-message text is limited (1024): a longer answer
      // goes as normal text with the buttons in a small message under it.
      let textSent = false;
      if (buttons && cleanContent.length <= 1000) {
        try {
          await sendWhatsAppReplyButtons(customer.phoneNumber, cleanContent, buttons, outgoing._id.toString());
          textSent = true;
        } catch (err) {
          console.error('WhatsApp reply buttons failed, sending plain text:', err.response?.data ?? err.message);
        }
      }
      if (!textSent) {
        await sendWhatsAppMessage(
          customer.phoneNumber,
          cleanContent,
          outgoing._id.toString()
        );
        if (buttons && cleanContent.length > 1000) {
          try {
            await sendWhatsAppReplyButtons(customer.phoneNumber, 'Anything else I can help with? 👇', buttons, null);
          } catch (err) {
            console.error('WhatsApp reply buttons failed:', err.response?.data ?? err.message);
          }
        }
      }

      outgoing.whatsappStatus = 'SENT';
    }

  } catch (err) {
    console.error(
      'WhatsApp send failed:',
      err.response?.data ?? err.message
    );

    outgoing.whatsappStatus = 'FAILED';
  }


  await messages().updateOne(
    { _id: outgoing._id },
    {
      $set: {
        whatsappStatus: outgoing.whatsappStatus
      }
    }
  );


  await broadcastMessageCreated(
    customer,
    outgoing
  );


  if (needsAttention) {
    // Flag the customer's own message (their complaint/issue) rather
    // than the bot's canned handoff reply, which is the same boilerplate
    // every time and tells staff nothing about what actually happened.
    const attentionSource = replyToMessageId
      ? await messages().findOne({ _id: replyToMessageId })
      : null;
    await markNeedsAttention(customer, attentionSource ?? outgoing);
  }

  // Shown last, in case a plain-text reply (no video/flyer) also asked
  // for a menu — same handling as the media branch above. This is the
  // path request_type=14/15/29's text replies actually go through
  // (they don't send video/flyer), so this is where Air/Sea menus
  // normally fire.
  if (wantsBoxMenu) {
    await sendBoxTypeMenu(customer);
  }
  if (wantsAirMenu) {
    await sendAirFreightMenu(customer);
  }
  if (wantsSeaMenu) {
    await sendSeaFreightMenu(customer);
  }
  if (wantsFreightModeMenu) {
    await sendFreightModeMenu(customer);
  }

  return outgoing;
}


// ============================================================
// FLAG CUSTOMER FOR STAFF ATTENTION
// ============================================================
//
// Persisted on the customer doc (not just broadcast live) so the flag —
// and the actual message that triggered it — survives a console page
// reload or a tab that wasn't open at the time. Cleared when a staff
// member switches the conversation to HUMAN mode (see the /mode route).

async function markNeedsAttention(customer, triggerMessage) {
  const needsAttentionMessage = {
    content: triggerMessage.content,
    createdAt: triggerMessage.createdAt
  };

  await customers().updateOne(
    { _id: customer._id },
    { $set: { needsAttention: true, needsAttentionMessage } }
  );

  broadcast('customer.needs_attention', {
    customerId: customer._id,
    customer: withoutSignInSecrets(customer),

    lastMessage: {
      content: triggerMessage.content,
      senderType: triggerMessage.senderType,
      createdAt: triggerMessage.createdAt
    }
  });
}


// ============================================================
// BROADCAST MESSAGE
// ============================================================

// A website chat has no real phone number of its own. When the visitor was
// signed in to My Transco, this is who they really are — shown in the
// console's Conversations instead of the anonymous session.
// byStaff: linked by staff in Conversations (not a sign-in) — staff-side
// only; the bot never treats the visitor as signed in because of it.
// linkedBy 'visitor': a signed-out visitor typed their name + phone and we
// added them as a new customer (webChatRoutes.js /contact) — staff-side only
// like a staff link, shown as "details from the chat".
function linkedAccountSummary(account, linkedBy) {
  if (!account) return null;
  return {
    id: String(account._id),
    name: account.name || null,
    phoneNumber: account.phoneNumber || null,
    customerCode: account.customerCode || null,
    byStaff: linkedBy !== 'signin',
    byVisitor: linkedBy === 'visitor'
  };
}

async function linkedAccountFor(customer) {
  if (!customer || !customer.linkedCustomerId) return null;
  const account = await customers().findOne(
    { _id: customer.linkedCustomerId },
    { projection: { name: 1, phoneNumber: 1, customerCode: 1 } }
  );
  return linkedAccountSummary(account, customer.linkedBy);
}

async function broadcastMessageCreated(customer, message) {
  // A staff message in a My Transco chat → a pop-up on the customer's
  // phone/computer if they turned notifications on (pushNotify.js).
  if (message.senderType === 'HUMAN' && customer.channel === 'website' && customer.linkedBy === 'signin' && customer.linkedCustomerId) {
    require('./pushNotify').notifyCustomer(customer.linkedCustomerId, message.mediaType === 'audio' ? '🎤 Voice message' : message.content);
  }
  // Like WhatsApp: a new customer message brings an archived (unless
  // muted) or deleted chat back into the main list.
  const inbox = customer.inbox;
  if (message.senderType === 'CUSTOMER' && inbox && (inbox.deleted || (inbox.archived && !inbox.muted))) {
    customer = { ...customer, inbox: { ...inbox, deleted: false, archived: inbox.muted ? inbox.archived : false } };
    await customers().updateOne({ _id: customer._id }, { $set: { inbox: customer.inbox } });
  }

  const [unreadCount, linkedAccount] = await Promise.all([
    messages().countDocuments({
      customerId: customer._id,
      senderType: 'CUSTOMER',
      isRead: false
    }),
    linkedAccountFor(customer)
  ]);

  broadcast('message.created', {
    message,
    // Every staff console receives this — never include sign-in secrets.
    customer: { ...withoutSignInSecrets(customer), linkedAccount },
    unreadCount,

    lastMessage: {
      content: message.content,
      senderType: message.senderType,
      createdAt: message.createdAt
    },

    lastActivityAt: message.createdAt
  });
}


// ============================================================
// META WEBHOOK VERIFICATION
// ============================================================

app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (
    mode === 'subscribe' &&
    token === VERIFY_TOKEN
  ) {
    console.log('Webhook verified successfully');

    return res.status(200).send(challenge);
  }

  res.sendStatus(403);
});


// ============================================================
// RECEIVE WHATSAPP MESSAGE
// ============================================================

app.post('/webhook', async (req, res) => {

  // Acknowledge immediately
  res.sendStatus(200);

  try {

    const entry = req.body.entry?.[0];
    const change = entry?.changes?.[0];
    const value = change?.value;

    if (!value) {
      return;
    }


    // ========================================================
    // STATUS UPDATES
    // ========================================================

    if (value.statuses?.length) {

      for (const status of value.statuses) {
        await handleStatusUpdate(status);
      }
    }


    // ========================================================
    // CUSTOMER MESSAGE
    // ========================================================

    const message = value.messages?.[0];

    if (!message) {
      return;
    }

    // Meta can deliver the same message to this webhook more than once.
    // Claim its id first — a second copy fails the insert and is dropped,
    // so the customer never gets the same reply twice.
    if (message.id) {
      try {
        await processedWhatsAppMessages().insertOne({ _id: message.id, receivedAt: new Date() });
      } catch (err) {
        if (err.code === 11000) {
          console.log(`Skipping duplicate WhatsApp delivery ${message.id}`);
          return;
        }
        throw err;
      }
    }


    const from = message.from;

    const waName =
      value.contacts?.[0]?.profile?.name;

    const { customer, isNewCustomer } =
      await findOrCreateCustomer(
        from,
        waName
      );

    // The full welcome menu now goes only to a new customer who just says
    // "Hi" (decided below, once the text — or voice note — is known). A
    // new customer's first question gets a one-line welcome on the answer.

    let text = message.text?.body;
    let isVoiceMessage = false;
    let voiceUnsure = false;
    let voiceMedia = null;
    // A photo the bot can look at (agentAnswer.js) — set below.
    let photo = null;

    // A tap on the welcome menu's list — translate it into a clear,
    // natural-language phrase that flows through the exact same
    // Flowise pipeline a typed question would use. This is a
    // deterministic ID-to-phrase lookup, not AI classification, so a
    // tap can never be misread the way a typed reply could be.
    let tappedMenuLabel = null;
    // "Get a Price Quote" shows the box-type menu directly instead of
    // going through Flowise — asking box type BEFORE quantity, the
    // same order a human would ask in. See sendBoxTypeMenu above.
    let showBoxTypeMenu = false;
    // "10 or more" on the quantity menu has no fixed phrase to feed
    // Flowise (we don't know the real number) — reply directly asking
    // for a typed number instead of routing it through the AI at all.
    let askTypedQuantity = false;
    // "Our Website" is a static fact, not something that needs an AI
    // round-trip — reply directly with the link, same reasoning as
    // askTypedQuantity above.
    let askWebsiteLink = false;
    // A welcome-menu tap answered with a website link (MENU_LINK_REPLIES).
    let menuLinkReply = null;

    if (!text && message.type === 'interactive' && message.interactive?.list_reply) {
      const tappedId = message.interactive.list_reply.id;

      if (tappedId === 'menu_price') {
        showBoxTypeMenu = true;
        menuLinkReply = MENU_LINK_REPLIES.menu_price();
        text = message.interactive.list_reply.title;
        tappedMenuLabel = message.interactive.list_reply.title;
      } else if (MENU_LINK_REPLIES[tappedId]) {
        // A website link instead of a bot answer (see MENU_LINK_REPLIES).
        menuLinkReply = MENU_LINK_REPLIES[tappedId]();
        text = message.interactive.list_reply.title;
        tappedMenuLabel = message.interactive.list_reply.title;
      } else if (tappedId === 'qty_10plus') {
        askTypedQuantity = true;
        text = message.interactive.list_reply.title;
        tappedMenuLabel = message.interactive.list_reply.title;
      } else if (tappedId === 'menu_website') {
        askWebsiteLink = true;
        text = message.interactive.list_reply.title;
        tappedMenuLabel = message.interactive.list_reply.title;
      } else {
        const tappedItem =
          WELCOME_MENU_ITEMS.find(item => item.id === tappedId) ||
          BOX_TYPE_MENU_ITEMS.find(item => item.id === tappedId) ||
          QUANTITY_MENU_ITEMS.find(item => item.id === tappedId) ||
          AIR_FREIGHT_MENU_ITEMS.find(item => item.id === tappedId) ||
          SEA_FREIGHT_MENU_ITEMS.find(item => item.id === tappedId) ||
          FREIGHT_MODE_MENU_ITEMS.find(item => item.id === tappedId) ||
          PICKUP_DELIVERY_MENU_ITEMS.find(item => item.id === tappedId) ||
          PICKUP_DELIVERY_MENU_ITEMS_INDIA.find(item => item.id === tappedId) ||
          COUNTRY_MENU_ITEMS.find(item => item.id === tappedId);

        if (tappedItem) {
          text = tappedItem.phrase;
          tappedMenuLabel = message.interactive.list_reply.title;
        }
      }
    }

    // A tap on the 📝 Book / ☰ Menu / fitting button under a bot answer
    // (quickReplies.js whatsappButtons).
    let showWelcomeMenuNow = false;
    if (!text && message.type === 'interactive' && message.interactive?.button_reply) {
      const tapped = message.interactive.button_reply;
      text = tapped.title;
      tappedMenuLabel = tapped.title;
      if (tapped.id === 'qb_menu') {
        showWelcomeMenuNow = true;
      } else if (tapped.id === 'qb_book') {
        menuLinkReply = "📝 Book online here — your declaration form is included:\n" + quickReplies.BOOK_URL;
      } else if (tapped.id === 'qb_prices') {
        showBoxTypeMenu = true;
        menuLinkReply = MENU_LINK_REPLIES.menu_price();
      } else if (tapped.id === 'qb_track') {
        menuLinkReply = MENU_LINK_REPLIES.menu_track();
      } else if (tapped.id === 'qb_calendar') {
        menuLinkReply = MENU_LINK_REPLIES.menu_calendar();
      } else if (tapped.id === 'qb_directions') {
        menuLinkReply = await quickReplies.directionsText();
      }
    }

    if (!text && message.type === 'audio' && message.audio?.id) {

      try {
        const voice = await transcribeWhatsAppAudio(message.audio.id);
        isVoiceMessage = true;
        voiceUnsure = voice.unsure;
        text = voice.text || '(voice note)';
        // The original, for staff to play in Conversations.
        try {
          voiceMedia = await customerPhotos.saveVoice(voice.audio.data, voice.audio.mimeType);
        } catch (saveErr) {
          console.error('Voice note save failed:', saveErr.message);
        }

      } catch (err) {
        console.error(
          'Voice transcription failed:',
          err.response?.data ?? err.message
        );

        await sendAndTrackOutbound(
          customer,
          'CHATBOT',
          "Sorry, I couldn't quite catch that voice message — could you try typing it instead, or send the voice note again?"
        );

        return;
      }
    }

    // Photos: downloaded so the bot can look at them with the caption
    // (agentAnswer.js), and kept privately so staff see the photo in
    // Conversations (customerPhotos.js).
    let photoMedia = null;
    if (!text && message.type === 'image' && message.image?.id) {
      try {
        photo = await downloadWhatsAppMedia(message.image.id);
        const caption = String(message.image.caption || '').trim();
        text = caption ? `📷 ${caption}` : '📷 Photo';
      } catch (err) {
        console.error('Photo download failed:', err.response?.data ?? err.message);
        photo = null;
      }
      if (photo) {
        try {
          photoMedia = await customerPhotos.save(photo.data, photo.mimeType);
        } catch (err) {
          console.error('Photo save failed:', err.message);
        }
      }
    }

    // Videos/documents/stickers (and photos that couldn't be read) —
    // staying silent here reads as the bot ignoring the customer, which
    // is worse than not supporting it. Say so plainly and redirect them
    // to describe it in words instead.
    if (!text && ['image', 'video', 'document', 'sticker'].includes(message.type)) {
      await sendAndTrackOutbound(
        customer,
        'CHATBOT',
        CANT_VIEW_FILES_REPLY
      );

      return;
    }

    // Skip anything else unsupported (location, contacts, etc.)
    if (!text) {
      return;
    }


    console.log(
      `Incoming from ${from}: ${tappedMenuLabel || text}`
    );


    // ========================================================
    // SAVE CUSTOMER MESSAGE
    // ========================================================

    const inboundMessage = await saveMessage({
      customerId: customer._id,
      senderType: 'CUSTOMER',
      content: isVoiceMessage ? `🎤 ${text}` : (tappedMenuLabel || text),
      isRead: false,
      replyToMessageId: null,
      whatsappStatus: null,
      ...(photoMedia || voiceMedia || {})
    });


    await broadcastMessageCreated(
      customer,
      inboundMessage
    );

    // Voice notes: never answer a guess. Not sure what was said → ask
    // them to type it (staff can still play the original). Otherwise say
    // what was heard first, so a wrong word is easy to spot and correct.
    if (isVoiceMessage && customer.mode === 'CHATBOT') {
      if (voiceUnsure) {
        await sendAndTrackOutbound(
          customer,
          'CHATBOT',
          "🎤 Sorry, I couldn't hear that voice message clearly. Could you type your question, or send the voice note again somewhere quieter?",
          inboundMessage._id
        );
        return;
      }
      await sendAndTrackOutbound(customer, 'CHATBOT', `🎤 I heard: "${text}"`, inboundMessage._id, true);
    }

    if (showWelcomeMenuNow && customer.mode === 'CHATBOT') {
      await sendWelcomeMenu(customer);
      return;
    }

    if (menuLinkReply && customer.mode === 'CHATBOT') {
      await sendAndTrackOutbound(customer, 'CHATBOT', menuLinkReply, inboundMessage._id, true);
      if (!showBoxTypeMenu) return;
    }

    if (showBoxTypeMenu && customer.mode === 'CHATBOT') {
      await sendBoxTypeMenu(customer);
      return;
    }

    if (askTypedQuantity && customer.mode === 'CHATBOT') {
      await sendAndTrackOutbound(
        customer,
        'CHATBOT',
        "No problem! Just type in the exact number of boxes you're sending (up to 30) and I'll work out the price.",
        inboundMessage._id
      );
      return;
    }

    if (askWebsiteLink && customer.mode === 'CHATBOT') {
      await sendAndTrackOutbound(
        customer,
        'CHATBOT',
        "🌐 Here's our website: " + SITE_URL + "/",
        inboundMessage._id
      );
      return;
    }

    // Maintenance Mode (WhatsApp side): skip Flowise entirely and send
    // the same friendly pause notice to every automated conversation.
    // Checked AFTER the menu-tap shortcuts above (no point showing a
    // box-type menu just to immediately pause) but still before any
    // real AI reply. Never touches HUMAN-mode conversations. Checks
    // ONLY the WhatsApp flag — the website widget has its own,
    // independent flag checked in webChatRoutes.js.
    if (customer.mode === 'CHATBOT' && await isWhatsAppPausedOn()) {
      await sendAndTrackOutbound(
        customer,
        'CHATBOT',
        await getPauseMessage(),
        inboundMessage._id
      );
      return;
    }


    // ========================================================
    // CHATBOT MODE
    // ========================================================

    if (customer.mode === 'CHATBOT') {

      // A new customer who only said "Hi": the full welcome menu, as before.
      if (isNewCustomer && !photo && quickReplies.isGreetingOnly(text)) {
        await sendWelcomeMenu(customer);
        return;
      }

      // Answers end with 📝 Book / ☰ Menu (+ a fitting button); a new
      // customer's first answer starts with a one-line welcome.
      const answerOpts = { question: text, welcome: isNewCustomer };

      await sendTypingIndicator(message.id);

      // Schedule questions are answered from the shipping calendar staff
      // keep in the console — the same dates the website shows — not by
      // the AI, so the two can never disagree.
      const scheduleReply = photo ? null : await scheduleAnswerer.answerScheduleQuestion({
        text,
        country: customer.webCountry || null,
        customerId: customer._id
      });
      if (scheduleReply) {
        await sendAndTrackOutbound(customer, 'CHATBOT', scheduleReply, inboundMessage._id, false, answerOpts);
        return;
      }

      // A photo goes straight to the agent answer (Flowise can't see it);
      // if that can't answer, the old "describe it in words" reply.
      const reply = photo
        ? (await agentAnswer.answer({ question: String(message.image.caption || '').trim(), customer, image: photo }) || CANT_VIEW_FILES_REPLY)
        : await getFlowiseReply(
          text,
          customer.phoneNumber,
          customer
        );


      if (reply) {

        // Check if staff took over while Flowise was processing
        const stillChatbot =
          await customers().findOne({
            _id: customer._id,
            mode: 'CHATBOT'
          });


        if (stillChatbot) {

          await sendAndTrackOutbound(
            customer,
            'CHATBOT',
            reply,
            inboundMessage._id,
            false,
            answerOpts
          );

        } else {

          console.log(
            'Skipping CHATBOT reply — conversation switched to HUMAN while Flowise was processing.'
          );
        }
      }

    }

  } catch (err) {

    console.error(
      'Error handling incoming message:',
      err.message
    );
  }
});


// ============================================================
// LOGIN
// ============================================================

app.post('/api/auth/login', async (req, res) => {

  try {

    const {
      email,
      password
    } = req.body ?? {};


    if (
      typeof email !== 'string' ||
      typeof password !== 'string'
    ) {
      return res.status(400).json({
        error: 'email and password are required'
      });
    }


    const record =
      await users().findOne({
        email: email.toLowerCase()
      });


    if (
      !record ||
      !verifyPassword(
        password,
        record.passwordHash
      )
    ) {

      return res.status(401).json({
        error: 'Invalid email or password'
      });
    }


    const user = {
      id: record._id.toString(),
      email: record.email,
      name: record.name,
      // Which console pages they see (null = all) — see staffAccess.js.
      role: record.role || null,
      pages: staffAccess.effectivePages(record)
    };


    const token =
      signSession({
        ...user,
        sub: record._id.toString(),
        iat: Date.now()
      });


    res.status(200).json({
      token,
      user
    });

  } catch (err) {

    console.error(
      'Error during login:',
      err.message
    );

    res.status(500).json({
      error: 'Login failed'
    });
  }
});


// ============================================================
// SESSION
// ============================================================

app.get('/api/auth/session', (req, res) => {

  const header =
    req.headers.authorization ?? '';

  const token =
    header.startsWith('Bearer ')
      ? header.slice(7)
      : null;


  const session =
    verifySession(token);


  if (!session) {

    return res.status(401).json({
      error: 'Invalid or expired session'
    });
  }


  res.status(200).json({
    user: {
      id: session.sub,
      email: session.email,
      // Current name (the admin may have renamed them since they signed in).
      name: (req.user && req.user.name) || session.name,
      // Current page access (null = all) — the console refreshes its menu from this.
      pages: req.staffPages === undefined ? null : req.staffPages
    }
  });
});


// ============================================================
// STAFF ACCOUNT MANAGEMENT (Settings page)
// ============================================================
//
// No role/permission tiers exist anywhere in this system — every staff
// account has identical access, matching how auth already works. This
// is plain account CRUD, nothing more: change your own password, and
// (only relevant once there's more than one person) add/remove a staff
// login. A staff member can never delete their own account (would lock
// them out mid-session) or the last remaining account (would lock
// everyone out).

const MIN_PASSWORD_LENGTH = 8;

// Only the Transco admin may add or remove staff. Every other staff
// login keeps all other access. Admin = a staff record with role
// 'admin', or an email in ADMIN_EMAILS (default admin@transco.lk).
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || 'admin@transco.lk')
  .split(',').map(e => e.trim().toLowerCase()).filter(Boolean);

async function isStaffAdmin(req) {
  if (!req.user) return false;
  if (ADMIN_EMAILS.includes(String(req.user.email || '').toLowerCase())) return true;
  if (!ObjectId.isValid(req.user.sub)) return false;
  const record = await users().findOne({ _id: new ObjectId(req.user.sub) }, { projection: { role: 1 } });
  return Boolean(record && record.role === 'admin');
}

const ADMIN_ONLY_MESSAGE = 'Only the Transco admin can add or remove staff members.';

// Who may delete (hide) a chat in Conversations: the admin plus the
// staff emails in CHAT_DELETE_EMAILS (default: Malshani, staff01).
const CHAT_DELETE_EMAILS = (process.env.CHAT_DELETE_EMAILS || 'staff01@transco.lk')
  .split(',').map(e => e.trim().toLowerCase()).filter(Boolean);

async function canDeleteChats(req) {
  if (!req.user) return false;
  if (CHAT_DELETE_EMAILS.includes(String(req.user.email || '').toLowerCase())) return true;
  return isStaffAdmin(req);
}

app.patch('/api/auth/password', async (req, res) => {

  try {

    const { currentPassword, newPassword } = req.body || {};

    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
      return res.status(400).json({
        error: 'currentPassword and newPassword are required'
      });
    }

    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({
        error: `New password must be at least ${MIN_PASSWORD_LENGTH} characters`
      });
    }

    const record = await users().findOne({ _id: new ObjectId(req.user.sub) });

    if (!record || !verifyPassword(currentPassword, record.passwordHash)) {
      return res.status(401).json({
        error: 'Current password is incorrect'
      });
    }

    await users().updateOne(
      { _id: record._id },
      { $set: { passwordHash: hashPassword(newPassword) } }
    );

    res.status(200).json({ success: true });

  } catch (err) {

    console.error(
      'Error changing password:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to change password'
    });
  }
});


app.get('/api/staff', async (req, res) => {

  try {

    const staff = await users()
      .find({}, { projection: { passwordHash: 0 } })
      .sort({ email: 1 })
      .toArray();

    // canManage: whether this signed-in staff member may add/remove staff.
    // pageOptions: the console pages a Custom role can be given.
    res.status(200).json({
      staff,
      canManage: await isStaffAdmin(req),
      pageOptions: Object.entries(staffAccess.PAGES).map(([key, p]) => ({ key, label: p.label })),
      warehousePages: staffAccess.WAREHOUSE_PAGES
    });

  } catch (err) {

    console.error(
      'Error listing staff:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to list staff'
    });
  }
});


app.post('/api/staff', async (req, res) => {

  try {

    if (!(await isStaffAdmin(req))) return res.status(403).json({ error: ADMIN_ONLY_MESSAGE });

    const { email, name, password } = req.body || {};

    if (typeof email !== 'string' || !email.includes('@')) {
      return res.status(400).json({
        error: 'A valid email is required'
      });
    }

    if (typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({
        error: 'Name is required'
      });
    }

    if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({
        error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters`
      });
    }

    const normalizedEmail = email.trim().toLowerCase();

    // Page access: Admin / Warehouse / Custom. No role = every page (as
    // before roles existed), without the admin's staff management.
    const access = req.body && req.body.role ? staffAccess.cleanAccess(req.body) : { value: {} };
    if (access.error) return res.status(400).json({ error: access.error });

    const existing = await users().findOne({ email: normalizedEmail });
    if (existing) {
      return res.status(409).json({
        error: 'A staff account with this email already exists'
      });
    }

    const now = new Date().toISOString();

    const { insertedId } = await users().insertOne({
      email: normalizedEmail,
      name: name.trim(),
      passwordHash: hashPassword(password),
      ...access.value,
      createdAt: now
    });

    res.status(201).json({
      staff: { _id: insertedId, email: normalizedEmail, name: name.trim(), ...access.value, createdAt: now }
    });

  } catch (err) {

    console.error(
      'Error creating staff account:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to create staff account'
    });
  }
});


// Change a staff member's page access (admin only). You can't take admin
// away from yourself — that could leave nobody able to manage staff.
app.patch('/api/staff/:staffId/access', async (req, res) => {
  try {
    if (!(await isStaffAdmin(req))) return res.status(403).json({ error: 'Only the Transco admin can change staff access.' });
    const { staffId } = req.params;
    if (!ObjectId.isValid(staffId)) return res.status(400).json({ error: 'Invalid staff id' });
    const access = staffAccess.cleanAccess(req.body);
    if (access.error) return res.status(400).json({ error: access.error });
    if (staffId === req.user.sub && access.value.role !== 'admin') {
      return res.status(400).json({ error: "You can't remove your own admin access." });
    }
    const result = await users().findOneAndUpdate(
      { _id: new ObjectId(staffId) },
      { $set: { role: access.value.role, pages: access.value.pages, accessUpdatedAt: new Date(), accessUpdatedBy: req.user.email || null } },
      { returnDocument: 'after', projection: { passwordHash: 0 } }
    );
    if (!result) return res.status(404).json({ error: 'Staff member not found' });
    pageAccess.forget(staffId);
    res.json({ staff: result });
  } catch (err) {
    console.error('Error changing staff access:', err.message);
    res.status(500).json({ error: 'Failed to change staff access' });
  }
});

// Rename a staff member (admin only) — only the name shown in the console
// changes; their sign-in email and password stay the same.
app.patch('/api/staff/:staffId/name', async (req, res) => {
  try {
    if (!(await isStaffAdmin(req))) return res.status(403).json({ error: 'Only the Transco admin can change staff names.' });
    const { staffId } = req.params;
    if (!ObjectId.isValid(staffId)) return res.status(400).json({ error: 'Invalid staff id' });
    const name = typeof req.body?.name === 'string' ? req.body.name.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
    if (!name) return res.status(400).json({ error: 'Type a name.' });
    const result = await users().findOneAndUpdate(
      { _id: new ObjectId(staffId) },
      { $set: { name, nameUpdatedAt: new Date(), nameUpdatedBy: req.user.email || null } },
      { returnDocument: 'after', projection: { passwordHash: 0 } }
    );
    if (!result) return res.status(404).json({ error: 'Staff member not found' });
    pageAccess.forget(staffId);
    res.json({ staff: result });
  } catch (err) {
    console.error('Error renaming staff:', err.message);
    res.status(500).json({ error: 'Failed to change the name' });
  }
});

app.delete('/api/staff/:staffId', async (req, res) => {

  try {

    if (!(await isStaffAdmin(req))) return res.status(403).json({ error: ADMIN_ONLY_MESSAGE });

    const { staffId } = req.params;

    if (!ObjectId.isValid(staffId)) {
      return res.status(400).json({
        error: 'Invalid staff id'
      });
    }

    if (staffId === req.user.sub) {
      return res.status(400).json({
        error: "You can't remove your own account while signed in as it"
      });
    }

    const totalStaff = await users().countDocuments({});
    if (totalStaff <= 1) {
      return res.status(400).json({
        error: 'Cannot remove the last remaining staff account'
      });
    }

    const result = await users().deleteOne({ _id: new ObjectId(staffId) });

    if (result.deletedCount === 0) {
      return res.status(404).json({
        error: 'Staff account not found'
      });
    }

    res.status(200).json({ success: true });

  } catch (err) {

    console.error(
      'Error removing staff account:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to remove staff account'
    });
  }
});


// ============================================================
// PAUSE STATE SETTING (read/write) — website and WhatsApp bots,
// independently
// ============================================================
// A single PATCH covers all of the console's "Pause Website"/"Pause
// WhatsApp"/"Stop All"/"Resume All" actions — each just sends whichever
// of the two flags it wants to change (Stop All sends both true,
// Resume All sends both false, the two per-channel toggles send one
// flag each). Whatever isn't included in the request body is left as
// it was.

app.get('/api/settings/pause-state', async (req, res) => {
  try {
    const websitePaused = await websitePauseFlag();
    const whatsappPaused = await whatsappPauseFlag();
    res.status(200).json({ websitePaused, whatsappPaused });
  } catch (err) {
    console.error('Error reading pause state:', err.message);
    res.status(500).json({ error: 'Failed to read pause state' });
  }
});

app.patch('/api/settings/pause-state', async (req, res) => {
  try {
    const { websitePaused, whatsappPaused } = req.body ?? {};

    if (websitePaused === undefined && whatsappPaused === undefined) {
      return res.status(400).json({ error: 'At least one of websitePaused/whatsappPaused is required' });
    }
    if (websitePaused !== undefined && typeof websitePaused !== 'boolean') {
      return res.status(400).json({ error: 'websitePaused must be a boolean' });
    }
    if (whatsappPaused !== undefined && typeof whatsappPaused !== 'boolean') {
      return res.status(400).json({ error: 'whatsappPaused must be a boolean' });
    }

    const update = {};
    if (websitePaused !== undefined) update.websitePaused = websitePaused;
    if (whatsappPaused !== undefined) update.whatsappPaused = whatsappPaused;

    await settings().updateOne(
      { _id: 'global' },
      { $set: update },
      { upsert: true }
    );

    const newWebsitePaused = await websitePauseFlag();
    const newWhatsappPaused = await whatsappPauseFlag();

    broadcast('settings.pause_state_changed', { websitePaused: newWebsitePaused, whatsappPaused: newWhatsappPaused });

    res.status(200).json({ websitePaused: newWebsitePaused, whatsappPaused: newWhatsappPaused });

  } catch (err) {
    console.error('Error updating pause state:', err.message);
    res.status(500).json({ error: 'Failed to update pause state' });
  }
});

// The reply customers get while a bot is paused. Sending an empty
// message resets it to the built-in default.
app.get('/api/settings/pause-message', async (req, res) => {
  try {
    const doc = await settings().findOne({ _id: 'global' });
    const custom = typeof doc?.pauseMessage === 'string' ? doc.pauseMessage.trim() : '';
    res.status(200).json({ message: custom || MAINTENANCE_MESSAGE, isDefault: !custom, defaultMessage: MAINTENANCE_MESSAGE });
  } catch (err) {
    console.error('Error reading pause message:', err.message);
    res.status(500).json({ error: 'Failed to read pause message' });
  }
});

app.put('/api/settings/pause-message', async (req, res) => {
  try {
    const { message } = req.body ?? {};
    if (typeof message !== 'string') {
      return res.status(400).json({ error: 'message must be a string' });
    }
    const trimmed = message.trim();
    if (trimmed.length > 1000) {
      return res.status(400).json({ error: 'Message is too long (1000 characters max)' });
    }
    await settings().updateOne(
      { _id: 'global' },
      trimmed ? { $set: { pauseMessage: trimmed } } : { $unset: { pauseMessage: '' } },
      { upsert: true }
    );
    res.status(200).json({ message: trimmed || MAINTENANCE_MESSAGE, isDefault: !trimmed, defaultMessage: MAINTENANCE_MESSAGE });
  } catch (err) {
    console.error('Error saving pause message:', err.message);
    res.status(500).json({ error: 'Failed to save pause message' });
  }
});


// ============================================================
// GET CUSTOMERS
// ============================================================

// A customer record as it may leave the server: My Transco sign-in
// secrets and lockout internals are never sent to any browser, staff
// included (password hash, session version, failed-attempt counters,
// and the hashed tokens behind reset / invite / confirm-sign-up links).
function withoutSignInSecrets(customer) {
  const {
    passwordHash, portalTokenVersion, portalLoginFailures, portalLockedUntil,
    passwordReset, invite, pendingSignup,
    ...safe
  } = customer;
  return safe;
}

app.get('/api/customers', async (req, res) => {

  try {

    const [
      allCustomers,
      allMessages,
      allShipments,
      allBookings,
      allLiveShipments
    ] = await Promise.all([

      customers()
        .find({})
        .toArray(),

      messages()
        .find({})
        .sort({ createdAt: 1 })
        .toArray(),

      shipmentHistory()
        .find({})
        .toArray(),

      // Only used to compute per-customer counts below (CRM list
      // columns) — never stored back onto the customer document
      // itself, so this can never drift out of sync.
      bookings()
        .find({})
        .toArray(),

      // Live operational shipments (Phase 2) — what totalShipments below
      // now actually counts, separate from the historical `shipments`
      // field (kept as-is for the historical/import display).
      shipments()
        .find({})
        .toArray()

    ]);


    const bookingsByCustomer = new Map();

    for (const booking of allBookings) {
      // A walk-in isn't linked to a customer until staff confirm it.
      if (!booking.customerId) continue;
      const key = booking.customerId.toString();
      const bucket = bookingsByCustomer.get(key);
      if (bucket) {
        bucket.push(booking);
      } else {
        bookingsByCustomer.set(key, [booking]);
      }
    }


    const messagesByCustomer =
      new Map();


    for (const message of allMessages) {

      if (!message.customerId) continue;

      const key =
        message.customerId.toString();

      const bucket =
        messagesByCustomer.get(key);


      if (bucket) {

        bucket.push(message);

      } else {

        messagesByCustomer.set(
          key,
          [message]
        );
      }
    }


    const shipmentsByCustomer = new Map();

    for (const shipment of allShipments) {
      if (!shipment.customerId) continue;
      const key = shipment.customerId.toString();
      const bucket = shipmentsByCustomer.get(key);
      if (bucket) {
        bucket.push(shipment);
      } else {
        shipmentsByCustomer.set(key, [shipment]);
      }
    }

    const liveShipmentsByCustomer = new Map();

    for (const shipment of allLiveShipments) {
      if (!shipment.customerId) continue;
      const key = shipment.customerId.toString();
      const bucket = liveShipmentsByCustomer.get(key);
      if (bucket) {
        bucket.push(shipment);
      } else {
        liveShipmentsByCustomer.set(key, [shipment]);
      }
    }


    const customerById = new Map(allCustomers.map(c => [String(c._id), c]));

    const result =
      allCustomers.map(customer => ({

        ...withoutSignInSecrets(customer),

        hasOnlineAccount: Boolean(customer.portalJoinedAt || customer.passwordHash),

        linkedAccount: customer.linkedCustomerId
          ? linkedAccountSummary(customerById.get(String(customer.linkedCustomerId)), customer.linkedBy)
          : null,

        messages:
          messagesByCustomer.get(
            customer._id.toString()
          ) ?? [],

        shipments:
          shipmentsByCustomer.get(
            customer._id.toString()
          ) ?? [],

        // CRM list columns — computed here, never stored on the
        // customer document. Finance doesn't exist yet (Phase 5), so
        // revenue/outstanding degrade gracefully rather than being
        // invented.
        totalBookings:
          (bookingsByCustomer.get(customer._id.toString()) ?? []).length,

        totalShipments:
          (liveShipmentsByCustomer.get(customer._id.toString()) ?? []).length,

        // Customers page date summary: when each shipment (BL) went
        // (YYYY-MM-DD), and whether the record was first made by a
        // shipment sheet import (importedAt is only set on that insert).
        // For those old customers, the BLs that came in with that same
        // import are their old shipment — only later BLs are listed.
        shipmentDates: (liveShipmentsByCustomer.get(customer._id.toString()) ?? [])
          .filter(s => {
            if (!customer.importedAt) return true;
            const made = new Date(s.createdAt).getTime();
            return !(made <= new Date(customer.importedAt).getTime() + 10 * 60 * 1000);
          })
          .map(s => { const d = new Date(s.originDate || s.createdAt); return isNaN(d) ? null : d.toISOString().slice(0, 10); })
          .filter(Boolean),
        createdByImport: Boolean(customer.importedAt),

        totalRevenue: 0,
        outstandingBalance: null

      }));


    res.status(200).json({
      customers: result
    });

  } catch (err) {

    console.error(
      'Error listing customers:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to list customers'
    });
  }
});


// ============================================================
// CUSTOMER PROFILE (CRM aggregate view)
// ============================================================
//
// Everything here is computed at read time from the existing
// customers/messages/shipmentHistory/bookings collections — nothing
// is stored/duplicated onto the customer document itself, so these
// numbers can never drift out of sync with the underlying records.
// Same in-memory-join style as GET /api/customers above, just scoped
// to one customer instead of all of them.
//
// totalRevenue/outstandingBalance are hardcoded to 0/null with
// financeDataAvailable:false — Finance (invoices/payments) doesn't
// exist yet (Phase 5). This lets the CRM profile page ship its full
// layout now without inventing numbers, and light up for real once
// Phase 5 lands, without this route's response shape needing to
// change again.
app.get('/api/customers/:customerId/profile', async (req, res) => {

  try {

    const { customerId } = req.params;

    let customerObjectId;
    try {
      customerObjectId = new ObjectId(customerId);
    } catch {
      return res.status(400).json({ error: 'Invalid customer id' });
    }

    const customer = await customers().findOne({ _id: customerObjectId });

    if (!customer) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    const [customerMessages, customerShipments, customerBookings, customerLiveShipments] = await Promise.all([

      messages()
        .find({ customerId: customerObjectId })
        .sort({ createdAt: 1 })
        .toArray(),

      shipmentHistory()
        .find({ customerId: customerObjectId })
        .toArray(),

      bookings()
        .find({ customerId: customerObjectId })
        .sort({ createdAt: -1 })
        .toArray(),

      // Live operational shipments (Phase 2) — separate from the
      // historical `shipments` field above, which stays as-is.
      shipments()
        .find({ customerId: customerObjectId })
        .sort({ createdAt: -1 })
        .toArray()

    ]);

    const bookingsWithResolvedDate = customerBookings.map(booking => ({
      ...booking,
      resolvedDate: resolvedDateString(booking)
    }));

    // Which bulk shipment each BL is in ("Shipment 57"), for the profile.
    const batchIds = [...new Set(customerLiveShipments.map(s => s.consolidationId && String(s.consolidationId)).filter(Boolean))];
    const batchDocs = batchIds.length
      ? await consolidations().find({ _id: { $in: batchIds.map(id => new ObjectId(id)) } }, { projection: { batchNumber: 1 } }).toArray()
      : [];
    const batchNumberById = new Map(batchDocs.map(b => [String(b._id), b.batchNumber ?? null]));
    const liveShipmentsWithBatch = customerLiveShipments.map(s => ({
      ...s,
      batchNumber: s.batchNumber ?? (s.consolidationId ? batchNumberById.get(String(s.consolidationId)) ?? null : null)
    }));

    res.status(200).json({
      customer: {
        ...withoutSignInSecrets(customer),
        // For the profile header: "Online account ✓" badge.
        hasOnlineAccount: Boolean(customer.portalJoinedAt || customer.passwordHash),
        linkedAccount: await linkedAccountFor(customer),
        // A view-only login (e.g. the warehouse) gets the profile without the chat.
        messages: staffAccess.canUse(req.staffPages ?? null, '/customers') ? customerMessages : [],
        shipments: customerShipments,
        liveShipments: liveShipmentsWithBatch,
        bookings: bookingsWithResolvedDate,
        totalBookings: bookingsWithResolvedDate.length,
        totalShipments: customerLiveShipments.length,
        totalRevenue: 0,
        outstandingBalance: null,
        financeDataAvailable: false
      }
    });

  } catch (err) {

    console.error(
      'Error loading customer profile:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to load customer profile'
    });
  }
});


// ============================================================
// DASHBOARD SUMMARY
// ============================================================
//
// Independent, parallel per-card queries (Promise.all), not one
// mega-aggregation — each card is cheap on its own, and a card whose
// module hasn't shipped yet (shipments/inventory/finance) just isn't
// queried at all rather than needing to know about collections that
// don't exist. Never fakes a number: a metric with no real data
// source yet is simply left out of the response, and the frontend
// shows "Available in a later phase" for those instead of a 0 that
// could be mistaken for a real zero.
app.get('/api/dashboard/summary', async (req, res) => {

  try {

    const nowSydney = getSydneyNow();
    const pad = n => String(n).padStart(2, '0');
    const todayString =
      `${nowSydney.getUTCFullYear()}-${pad(nowSydney.getUTCMonth() + 1)}-${pad(nowSydney.getUTCDate())}`;

    // ObjectId embeds its creation time in its first 4 bytes, so this
    // is a reliable "created today" filter even for customers whose
    // document has no explicit createdAt field set (WhatsApp/manual/
    // import-created customers don't set one — only website-created
    // ones do, see findOrCreateCustomer/findOrCreateWebCustomer).
    const startOfDayUtcSeconds = Math.floor(
      Date.UTC(nowSydney.getUTCFullYear(), nowSydney.getUTCMonth(), nowSydney.getUTCDate()) / 1000
    );
    const startOfDayId = ObjectId.createFromTime(startOfDayUtcSeconds);
    const startOfNextDayId = ObjectId.createFromTime(startOfDayUtcSeconds + 24 * 60 * 60);

    const notCancelled = { status: { $ne: 'cancelled' } };

    const [
      todaysBookingsCount,
      newCustomersCount,
      unreadCustomerIds,
      attentionCount,
      activeShipmentsCount,
      attentionCustomerIds,
      declarationsToCheck,
      blsToAssign,
      todaysDropOffs
    ] = await Promise.all([

      bookings().countDocuments({ requestedDateISO: todayString, ...notCancelled }),

      customers().countDocuments({
        _id: { $gte: startOfDayId, $lt: startOfNextDayId }
      }),

      messages().distinct('customerId', { senderType: 'CUSTOMER', isRead: false }),

      customers().countDocuments({ needsAttention: true }),

      // "Active" = not yet delivered — the one status a shipment reaches
      // and then stays at, so this is a real live-in-progress count.
      shipments().countDocuments({ status: { $ne: 'delivered' } }),

      customers().distinct('_id', { needsAttention: true }),

      // Filled online by the customer, not yet checked by staff.
      bookings().countDocuments({
        declarationSubmittedAt: { $exists: true, $ne: null },
        declarationStatus: { $ne: 'received' },
        ...notCancelled
      }),

      // Boxes are in our warehouse but the booking has no shipment/BL yet
      // — the next step staff need to take.
      bookings().countDocuments({
        $or: [{ warehouseStatus: 'received' }, { status: 'completed' }],
        shipmentId: { $in: [null, ''] },
        ...notCancelled
      }),

      bookings()
        .find(
          { requestedDateISO: todayString, ...notCancelled },
          { projection: { customerName: 1, phoneNumber: 1, requestedTime: 1, bookingCode: 1, status: 1, boxSummary: 1 } }
        )
        .sort({ requestedTime: 1 })
        .limit(12)
        .toArray()

    ]);

    // A conversation "waiting" = an unread customer message OR flagged
    // for staff — counted once even if it's both.
    const waiting = new Set([...unreadCustomerIds, ...attentionCustomerIds].map(String));

    res.status(200).json({
      todaysBookings: todaysBookingsCount,
      newCustomersToday: newCustomersCount,
      unreadConversations: unreadCustomerIds.length,
      attentionConversations: attentionCount,
      activeShipments: activeShipmentsCount,
      conversationsWaiting: waiting.size,
      declarationsToCheck,
      blsToAssign,
      todaysDropOffs: todaysDropOffs.map(b => ({
        id: String(b._id),
        customerName: b.customerName || b.phoneNumber || null,
        time: b.requestedTime || null,
        bookingCode: b.bookingCode || null,
        status: b.status || 'pending',
        boxSummary: b.boxSummary || null
      }))
    });

  } catch (err) {

    console.error(
      'Error loading dashboard summary:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to load dashboard summary'
    });
  }
});


// ============================================================
// LIST BOOKINGS (weekday drop-off appointments)
// ============================================================

app.get('/api/bookings', async (req, res) => {

  try {

    // A walk-in's drawn signature is only needed when one booking is
    // opened or printed — not in the whole list.
    const allBookings = await bookings()
      .find({}, { projection: { 'signature.image': 0 } })
      .sort({ createdAt: -1 })
      .toArray();

    // Same resolution used for the Google Calendar sync (real date if
    // requestedDateISO was captured, otherwise the next real occurrence
    // of that weekday) — computed here so the console's calendar view
    // never has to reimplement this timezone-sensitive logic itself.
    const withResolvedDate = allBookings.map(booking => ({
      ...booking,
      resolvedDate: resolvedDateString(booking)
    }));

    res.status(200).json({
      bookings: withResolvedDate
    });

  } catch (err) {

    console.error(
      'Error listing bookings:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to list bookings'
    });
  }
});


// ============================================================
// COUNT BOOKINGS FOR A DAY
// ============================================================
//
// Used by the Flowise tool to enforce the daily cap on the Tue-Fri
// 6-7pm drop-off slot before confirming a booking — see the tool's
// request_type=12 handling.

app.get('/api/bookings/count', async (req, res) => {

  try {

    const day = String(req.query.day || '').toLowerCase();

    if (!day) {

      return res.status(400).json({
        error: 'day query parameter is required'
      });
    }

    const count = await bookings().countDocuments({
      requestedDay: day,
      status: { $nin: ['cancelled', 'completed'] },
      // Walk-ins came without an appointment — they never use up a slot.
      channel: { $ne: 'walk_in' }
    });

    res.status(200).json({
      day,
      count
    });

  } catch (err) {

    console.error(
      'Error counting bookings:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to count bookings'
    });
  }
});


// ============================================================
// DELETE BOOKING
// ============================================================
//
// Lets staff remove a booking — a test entry, a duplicate, or a real
// cancellation. Deletes outright rather than soft-cancelling, since the
// console only shows one weekday-grouped list with no separate archive.

app.delete('/api/bookings/:bookingId', async (req, res) => {

  try {

    const { bookingId } = req.params;

    if (!ObjectId.isValid(bookingId)) {

      return res.status(400).json({
        error: 'Invalid booking id'
      });
    }

    const deleted = await bookings().findOneAndDelete({
      _id: new ObjectId(bookingId)
    });

    if (!deleted) {

      return res.status(404).json({
        error: 'Booking not found'
      });
    }

    if (deleted.calendarEventId) {
      await deleteCalendarEvent(deleted.calendarEventId);
    }

    broadcast('booking.deleted', {
      _id: bookingId
    });

    res.status(200).json({
      success: true
    });

  } catch (err) {

    console.error(
      'Error deleting booking:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to delete booking'
    });
  }
});


// ============================================================
// UPDATE BOOKING STATUS
// ============================================================
//
// Lets staff mark a booking "completed" once the customer has actually
// dropped their boxes off, or move it back to "pending" if that was a
// mistake — without deleting the record (which is still available
// separately for genuine removals). Completed bookings are excluded
// from the daily cap count above (see /api/bookings/count) so a past
// visit never blocks a future week's slot.

app.patch('/api/bookings/:bookingId/status', async (req, res) => {

  try {

    const { bookingId } = req.params;
    const { status } = req.body || {};

    if (!ObjectId.isValid(bookingId)) {
      return res.status(400).json({
        error: 'Invalid booking id'
      });
    }

    if (!['pending', 'confirmed', 'completed', 'cancelled'].includes(status)) {
      return res.status(400).json({
        error: 'Invalid status'
      });
    }

    const updated = await bookings().findOneAndUpdate(
      { _id: new ObjectId(bookingId) },
      { $set: { status } },
      { returnDocument: 'after' }
    );

    if (!updated) {
      return res.status(404).json({
        error: 'Booking not found'
      });
    }

    broadcast('booking.status_changed', {
      _id: bookingId,
      status
    });

    res.status(200).json({
      success: true
    });

  } catch (err) {

    console.error(
      'Error updating booking status:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to update booking status'
    });
  }
});


// ============================================================
// UPDATE BOOKING (extended CRM/operations fields — Phase 2)
// ============================================================
//
// Separate from PATCH /api/bookings/:bookingId/status above (never
// removed/replaced) — this is a general-purpose update for the
// optional fields added on top of the original booking shape.
// Whitelisted so a caller can never overwrite customerId/createdAt/etc.

const BOOKING_UPDATABLE_FIELDS = [
  'serviceType', 'origin', 'destination', 'cargoType',
  'boxCount', 'weight', 'cbm', 'price', 'paymentStatus',
  'notes', 'shipmentId'
];
const BOOKING_NUMERIC_FIELDS = ['boxCount', 'weight', 'cbm', 'price'];

app.patch('/api/bookings/:bookingId', async (req, res) => {

  try {

    const { bookingId } = req.params;

    if (!ObjectId.isValid(bookingId)) {
      return res.status(400).json({
        error: 'Invalid booking id'
      });
    }

    const updates = {};

    // Customer-visible progress stages (My Transco shows these as done
    // ONLY when staff have recorded them here).
    for (const field of ['declarationStatus', 'warehouseStatus']) {
      if (!(field in (req.body || {}))) continue;
      if (!['received', 'not_received'].includes(req.body[field])) {
        return res.status(400).json({
          error: `${field} must be "received" or "not_received"`
        });
      }
      updates[field] = req.body[field];
      updates[`${field.replace('Status', '')}UpdatedAt`] = new Date();
    }

    // Staff move the drop-off (the customer phoned): date and time together.
    let reschedule = null;
    if ('requestedDateISO' in (req.body || {}) || 'requestedTime' in (req.body || {})) {
      const { requestedDateISO: newDate, requestedTime: newTime } = req.body;
      if (typeof newDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(newDate) || Number.isNaN(Date.parse(`${newDate}T00:00:00Z`))) {
        return res.status(400).json({ error: 'Please pick a valid date.' });
      }
      if (typeof newTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(newTime)) {
        return res.status(400).json({ error: 'Please pick a valid time.' });
      }
      updates.requestedDateISO = newDate;
      updates.requestedTime = newTime;
      updates.requestedDay = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][new Date(`${newDate}T00:00:00Z`).getUTCDay()];
      reschedule = { at: new Date(), by: (req.user && req.user.email) || 'staff' };
    }

    for (const field of BOOKING_UPDATABLE_FIELDS) {
      if (!(field in (req.body || {}))) continue;

      let value = req.body[field];

      if (BOOKING_NUMERIC_FIELDS.includes(field) && value !== null && value !== '') {
        const num = Number(value);
        if (Number.isNaN(num)) {
          return res.status(400).json({
            error: `${field} must be a number`
          });
        }
        value = num;
      } else if (BOOKING_NUMERIC_FIELDS.includes(field) && value === '') {
        value = null;
      }

      updates[field] = value;
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({
        error: 'No updatable fields provided'
      });
    }

    // A booking made through My Transco (or viewed there since) already
    // has its BK reference; one made before that gets it now, so staff
    // and customer always talk about the same reference.
    const existingBooking = await bookings().findOne(
      { _id: new ObjectId(bookingId) },
      { projection: { bookingCode: 1, requestedDateISO: 1, requestedTime: 1, requestedDay: 1 } }
    );
    if (existingBooking && !existingBooking.bookingCode) {
      updates.bookingCode = await customerTools.newBookingCode();
    }
    // Keep what it was before, so staff can see it was moved.
    if (reschedule && existingBooking) {
      reschedule.fromDate = existingBooking.requestedDateISO || null;
      reschedule.fromTime = existingBooking.requestedTime || null;
    }

    const updated = await bookings().findOneAndUpdate(
      { _id: new ObjectId(bookingId) },
      reschedule ? { $set: updates, $push: { rescheduleHistory: reschedule } } : { $set: updates },
      { returnDocument: 'after' }
    );

    if (!updated) {
      return res.status(404).json({
        error: 'Booking not found'
      });
    }

    res.status(200).json({
      success: true,
      booking: { ...updated, resolvedDate: resolvedDateString(updated) }
    });

  } catch (err) {

    console.error(
      'Error updating booking:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to update booking'
    });
  }
});


// ============================================================
// PICKUP & DELIVERY (staff) — the arranged day and status
// ============================================================
//
// A home pickup (handover "pickup") is arranged by phone, and a door
// delivery (deliveryType "door") happens at the destination — neither
// has a date or progress of its own on the booking. Staff record both
// here, on the same booking (pickupJob / deliveryJob), so there is never
// a second record to keep in sync. Separate from the booking status and
// the other booking PATCHes above, which are untouched: cancelling a
// pickup does not cancel the booking.

const PICKUP_DELIVERY_STATUSES = ['pending', 'completed', 'cancelled'];

app.patch('/api/bookings/:bookingId/pickup-delivery', async (req, res) => {

  try {

    const { bookingId } = req.params;
    const body = req.body || {};

    if (!ObjectId.isValid(bookingId)) {
      return res.status(400).json({ error: 'Invalid booking id' });
    }

    if (!['pickup', 'delivery'].includes(body.kind)) {
      return res.status(400).json({ error: 'kind must be "pickup" or "delivery"' });
    }

    const booking = await bookings().findOne(
      { _id: new ObjectId(bookingId) },
      { projection: { handover: 1, deliveryType: 1 } }
    );

    if (!booking) {
      return res.status(404).json({ error: 'Booking not found' });
    }

    if (body.kind === 'pickup' && booking.handover !== 'pickup') {
      return res.status(400).json({ error: 'This booking is not a home pickup' });
    }
    if (body.kind === 'delivery' && booking.deliveryType !== 'door') {
      return res.status(400).json({ error: 'This booking is not a door delivery' });
    }

    const field = body.kind === 'pickup' ? 'pickupJob' : 'deliveryJob';
    const updates = {};

    if ('status' in body) {
      if (!PICKUP_DELIVERY_STATUSES.includes(body.status)) {
        return res.status(400).json({ error: 'status must be pending, completed or cancelled' });
      }
      updates[`${field}.status`] = body.status;
    }

    if ('date' in body) {
      if (body.date !== null && body.date !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(body.date)) {
        return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
      }
      updates[`${field}.date`] = body.date || null;
    }

    if ('time' in body) {
      if (body.time !== null && body.time !== '' && !/^\d{2}:\d{2}$/.test(body.time)) {
        return res.status(400).json({ error: 'time must be HH:MM' });
      }
      updates[`${field}.time`] = body.time || null;
    }

    if ('note' in body) {
      const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : '';
      updates[`${field}.note`] = note || null;
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: 'Nothing to update' });
    }

    updates[`${field}.updatedAt`] = new Date();
    updates[`${field}.updatedBy`] = (req.user && req.user.email) || null;

    const updated = await bookings().findOneAndUpdate(
      { _id: new ObjectId(bookingId) },
      { $set: updates },
      { returnDocument: 'after', projection: { 'signature.image': 0 } }
    );

    broadcast('booking.pickup_delivery_changed', {
      _id: bookingId,
      pickupJob: updated.pickupJob || null,
      deliveryJob: updated.deliveryJob || null
    });

    res.status(200).json({
      success: true,
      booking: { ...updated, resolvedDate: resolvedDateString(updated) }
    });

  } catch (err) {

    console.error(
      'Error updating pickup/delivery:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to update pickup/delivery'
    });
  }
});


// ============================================================
// ASSIGN A CUSTOMER'S BL TO A BOOKING (staff)
// ============================================================
//
// The one step that turns a customer's booking into a trackable
// shipment: staff enter the BL (HBL) number after the warehouse has
// received and checked the boxes. Creates the booking's shipment record
// if it doesn't have one yet (customerId/bookingId copied from the
// booking itself — staff never re-enter customer details), or updates
// the existing one. Optionally places it in a batch (consolidation /
// bulk shipment) by batch number. The customer's My Transco account and
// signed-in chat read it from here automatically.
//
// One BL belongs to exactly one customer shipment — the unique
// hblNumber index enforces it; a clash is reported, never overwritten.

// Shared by this route and the walk-in Finalise step (walkInRoutes.js).
// Returns { status, error } when the BL can't be assigned, otherwise
// { shipment, existing }. With dryRun it only checks (format, clash,
// shipment number) and writes nothing — so a caller can check BEFORE
// changing anything else, never leaving a half-done record behind.
async function assignBlToBooking(booking, { hblNumber: rawBl, batchNumber: batchNumberRaw } = {}, { dryRun = false } = {}) {
  const hblNumber = String(rawBl || '').trim();
  if (!/^[A-Za-z0-9-]{1,32}$/.test(hblNumber)) {
    return { status: 400, error: 'BL number must be 1-32 letters, numbers, or hyphens' };
  }
  if (!dryRun && !booking.customerId) {
    return { status: 400, error: 'This booking is not linked to a customer' };
  }

  let consolidation = null;
  if (batchNumberRaw !== undefined && batchNumberRaw !== null && batchNumberRaw !== '') {
    const batchNumber = Number(batchNumberRaw);
    if (!Number.isInteger(batchNumber) || batchNumber < 1) {
      return { status: 400, error: 'Shipment number must be a whole number, e.g. 57' };
    }
    consolidation = await consolidations().findOne({ batchNumber });
    if (!consolidation) {
      return { status: 404, error: `Shipment ${batchNumber} not found` };
    }
  }

  const clash = await shipments().findOne({ hblNumber });
  const existing = await shipments().findOne({ bookingId: booking._id });
  if (clash && (!existing || String(clash._id) !== String(existing._id))) {
    return { status: 409, error: `BL ${hblNumber} is already assigned to another shipment` };
  }
  if (dryRun) return { ok: true, hblNumber };

  const now = new Date().toISOString();
  let shipment;

  if (existing) {
    const set = { hblNumber, updatedAt: now };
    if (consolidation) set.consolidationId = consolidation._id;
    shipment = await shipments().findOneAndUpdate(
      { _id: existing._id },
      { $set: set },
      { returnDocument: 'after' }
    );
  } else {
    // Boxes are in hand by the time a BL is assigned — the shipment
    // starts at "cargo_received", with that recorded in its history.
    const doc = {
      shipmentNumber: generateShipmentNumber(),
      customerId: booking.customerId,
      bookingId: booking._id,
      hblNumber,
      consolidationId: consolidation ? consolidation._id : null,
      serviceType: booking.serviceType || null,
      origin: booking.origin || 'Sydney',
      destination: booking.destination || null,
      cargo: booking.boxSummary || null,
      boxCount: booking.boxCount ?? null,
      status: 'cargo_received',
      warehouseStatus: null,
      history: [{ status: 'cargo_received', at: now, note: `BL ${hblNumber} assigned` }],
      createdAt: now,
      updatedAt: now
    };
    const { insertedId } = await shipments().insertOne(doc);
    shipment = { ...doc, _id: insertedId };
  }

  // A declaration is confirmed once its BL is assigned.
  const bookingSet = { shipmentId: String(shipment._id), warehouseStatus: 'received', declarationStatus: 'received' };
  if (!booking.bookingCode) bookingSet.bookingCode = await customerTools.newBookingCode();
  await bookings().updateOne({ _id: booking._id }, { $set: bookingSet });

  const [withCustomerInfo] = await attachCustomerInfo([shipment]);
  broadcast('shipment.updated', { shipment: withCustomerInfo });
  return { shipment: withCustomerInfo, existing: Boolean(existing) };
}

app.post('/api/bookings/:bookingId/bl', async (req, res) => {

  try {

    const { bookingId } = req.params;
    if (!ObjectId.isValid(bookingId)) {
      return res.status(400).json({ error: 'Invalid booking id' });
    }

    const booking = await bookings().findOne({ _id: new ObjectId(bookingId) });
    if (!booking) {
      return res.status(404).json({ error: 'Booking not found' });
    }

    const result = await assignBlToBooking(booking, req.body || {});
    if (result.error) return res.status(result.status).json({ error: result.error });

    res.status(result.existing ? 200 : 201).json({
      success: true,
      shipment: result.shipment
    });

  } catch (err) {

    if (err && err.code === 11000) {
      return res.status(409).json({ error: 'That BL number is already assigned to another shipment' });
    }

    console.error(
      'Error assigning BL:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to assign BL'
    });
  }
});

// ============================================================
// SHIPMENTS (Phase 2) — live operational tracking, separate from the
// historical shipmentHistory import. References customerId/bookingId
// only; never copies the customer or booking document.
// ============================================================

const SHIPMENT_STATUSES = [
  'booked', 'cargo_received', 'at_warehouse', 'loaded',
  'in_transit', 'arrived', 'customs', 'ready_for_collection', 'delivered'
];

function generateShipmentNumber() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `SHP-${y}${m}${d}-${rand}`;
}

// Joins in customer name/phone the same in-memory way GET /api/customers
// joins bookings — a Map lookup, not a $lookup pipeline, matching the
// rest of this file's style.
async function attachCustomerInfo(shipmentDocs) {
  const customerIds = [...new Set(shipmentDocs.map(s => String(s.customerId)))];
  const customerDocs = customerIds.length
    ? await customers().find({ _id: { $in: customerIds.map(id => new ObjectId(id)) } }).toArray()
    : [];
  const byId = new Map(customerDocs.map(c => [String(c._id), c]));

  // Only shipments imported from a batch ledger have a receiverId — a
  // manually-created live shipment has none, so this map stays empty for
  // those and receiverProfile below is simply null.
  const receiverIds = [...new Set(
    shipmentDocs.map(s => s.receiverId ? String(s.receiverId) : null).filter(Boolean)
  )];
  const receiverDocs = receiverIds.length
    ? await receivers().find({ _id: { $in: receiverIds.map(id => new ObjectId(id)) } }).toArray()
    : [];
  const receiverById = new Map(receiverDocs.map(r => [String(r._id), r]));

  // Which shipment (container) each BL is in, from the shipment itself —
  // BLs assigned in the console don't store the number.
  const batchIds = [...new Set(shipmentDocs.map(s => (s.consolidationId ? String(s.consolidationId) : null)).filter(Boolean))];
  const batchDocs = batchIds.length
    ? await consolidations().find({ _id: { $in: batchIds.map(id => new ObjectId(id)) } }, { projection: { batchNumber: 1 } }).toArray()
    : [];
  const batchNumberById = new Map(batchDocs.map(b => [String(b._id), b.batchNumber ?? null]));

  return shipmentDocs.map(s => {
    const customer = byId.get(String(s.customerId));
    const receiver = s.receiverId ? receiverById.get(String(s.receiverId)) : null;
    return {
      ...s,
      batchNumber: s.consolidationId ? batchNumberById.get(String(s.consolidationId)) ?? s.batchNumber ?? null : null,
      customerName: customer ? customer.name : null,
      phoneNumber: customer ? customer.phoneNumber : null,
      // Deduped receiver record, distinct from the embedded `receiver`
      // snapshot already on the shipment — hblNumbers is every shipment
      // addressed to this same person, which is what lets the UI show
      // "this person has 3 shipments" instead of 3 disconnected rows.
      receiverProfile: receiver ? {
        id: receiver._id,
        name: receiver.name,
        phone: receiver.phone,
        hblNumbers: receiver.hblNumbers || []
      } : null
    };
  });
}

app.get('/api/shipments', async (req, res) => {

  try {

    const query = {};

    if (req.query.status) {
      query.status = String(req.query.status);
    }
    if (req.query.customerId && ObjectId.isValid(req.query.customerId)) {
      query.customerId = new ObjectId(req.query.customerId);
    }

    const allShipments = await shipments()
      .find(query)
      .sort({ createdAt: -1 })
      .toArray();

    const withCustomerInfo = await attachCustomerInfo(allShipments);

    res.status(200).json({
      shipments: withCustomerInfo
    });

  } catch (err) {

    console.error(
      'Error listing shipments:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to list shipments'
    });
  }
});


app.post('/api/shipments', async (req, res) => {

  try {

    const {
      customerId, bookingId, serviceType, origin, destination,
      blNumber, containerNumber, cargo, boxCount, weight, cbm, trackingNumber
    } = req.body || {};

    if (!customerId || !ObjectId.isValid(customerId)) {
      return res.status(400).json({
        error: 'A valid customerId is required'
      });
    }

    const customerExists = await customers().findOne({ _id: new ObjectId(customerId) });
    if (!customerExists) {
      return res.status(404).json({
        error: 'Customer not found'
      });
    }

    let bookingObjectId = null;
    if (bookingId) {
      if (!ObjectId.isValid(bookingId)) {
        return res.status(400).json({
          error: 'Invalid bookingId'
        });
      }
      const bookingExists = await bookings().findOne({ _id: new ObjectId(bookingId) });
      if (!bookingExists) {
        return res.status(404).json({
          error: 'Booking not found'
        });
      }
      bookingObjectId = bookingExists._id;
    }

    const now = new Date().toISOString();

    const shipment = {
      shipmentNumber: generateShipmentNumber(),
      customerId: new ObjectId(customerId),
      bookingId: bookingObjectId,
      serviceType: serviceType || null,
      origin: origin || null,
      destination: destination || null,
      blNumber: blNumber || null,
      containerNumber: containerNumber || null,
      cargo: cargo || null,
      boxCount: boxCount != null && boxCount !== '' ? Number(boxCount) : null,
      weight: weight != null && weight !== '' ? Number(weight) : null,
      cbm: cbm != null && cbm !== '' ? Number(cbm) : null,
      trackingNumber: trackingNumber || null,
      status: 'booked',
      warehouseStatus: null,
      history: [{ status: 'booked', at: now, note: null }],
      createdAt: now,
      updatedAt: now
    };

    const { insertedId } = await shipments().insertOne(shipment);

    if (bookingObjectId) {
      await bookings().updateOne(
        { _id: bookingObjectId },
        { $set: { shipmentId: String(insertedId) } }
      );
    }

    const [withCustomerInfo] = await attachCustomerInfo([{ ...shipment, _id: insertedId }]);

    res.status(201).json({
      success: true,
      shipment: withCustomerInfo
    });

  } catch (err) {

    console.error(
      'Error creating shipment:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to create shipment'
    });
  }
});


app.get('/api/shipments/:shipmentId', async (req, res) => {

  try {

    const { shipmentId } = req.params;

    if (!ObjectId.isValid(shipmentId)) {
      return res.status(400).json({
        error: 'Invalid shipment id'
      });
    }

    const shipment = await shipments().findOne({ _id: new ObjectId(shipmentId) });

    if (!shipment) {
      return res.status(404).json({
        error: 'Shipment not found'
      });
    }

    const [withCustomerInfo] = await attachCustomerInfo([shipment]);

    res.status(200).json({
      shipment: withCustomerInfo
    });

  } catch (err) {

    console.error(
      'Error fetching shipment:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to fetch shipment'
    });
  }
});


// Read-only view of just the status history — the "timeline sub-resource"
// (kept as a real embedded array on the shipment document itself, so
// there's exactly one place this data lives; this endpoint just reads it).
app.get('/api/shipments/:shipmentId/timeline', async (req, res) => {

  try {

    const { shipmentId } = req.params;

    if (!ObjectId.isValid(shipmentId)) {
      return res.status(400).json({
        error: 'Invalid shipment id'
      });
    }

    const shipment = await shipments().findOne(
      { _id: new ObjectId(shipmentId) },
      { projection: { history: 1 } }
    );

    if (!shipment) {
      return res.status(404).json({
        error: 'Shipment not found'
      });
    }

    res.status(200).json({
      history: shipment.history || []
    });

  } catch (err) {

    console.error(
      'Error fetching shipment timeline:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to fetch shipment timeline'
    });
  }
});


// Move a customer's BL to another shipment (container) — or out of one —
// when staff put it in the wrong one. The SAME record moves (never a
// copy), and the move is written into the BL's history.
app.patch('/api/shipments/:shipmentId/move', async (req, res) => {
  try {
    const { shipmentId } = req.params;
    if (!ObjectId.isValid(shipmentId)) return res.status(400).json({ error: 'Invalid shipment id' });
    const shipment = await shipments().findOne({ _id: new ObjectId(shipmentId) });
    if (!shipment) return res.status(404).json({ error: 'BL not found' });

    const raw = (req.body || {}).batchNumber;
    let target = null;
    if (raw !== null && raw !== undefined && raw !== '') {
      const batchNumber = Number(raw);
      if (!Number.isInteger(batchNumber) || batchNumber < 1) return res.status(400).json({ error: 'Choose a shipment to move it to.' });
      target = await consolidations().findOne({ batchNumber });
      if (!target) return res.status(404).json({ error: `Shipment ${batchNumber} not found` });
    }
    const current = shipment.consolidationId ? await consolidations().findOne({ _id: shipment.consolidationId }, { projection: { batchNumber: 1 } }) : null;
    if (String(current ? current._id : '') === String(target ? target._id : '')) {
      return res.status(400).json({ error: target ? `It's already in Shipment ${target.batchNumber}.` : 'It isn\'t in a shipment.' });
    }

    const label = c => (c ? `Shipment ${c.batchNumber}` : 'no shipment');
    const by = req.user && req.user.email ? req.user.email : 'staff';
    const now = new Date().toISOString();
    const updated = await shipments().findOneAndUpdate(
      { _id: shipment._id },
      {
        // batchNumber too: imported BLs store it, and it must follow the move.
        $set: { consolidationId: target ? target._id : null, batchNumber: target ? target.batchNumber : null, updatedAt: now },
        $push: { history: { status: shipment.status, at: now, note: `Moved from ${label(current)} to ${label(target)} by ${by}` } }
      },
      { returnDocument: 'after' }
    );
    const [withCustomerInfo] = await attachCustomerInfo([updated]);
    broadcast('shipment.updated', { shipment: withCustomerInfo });
    res.json({ shipment: withCustomerInfo, from: current ? current.batchNumber : null, to: target ? target.batchNumber : null });
  } catch (err) {
    console.error('Error moving shipment:', err.message);
    res.status(500).json({ error: 'Failed to move the BL' });
  }
});

const SHIPMENT_UPDATABLE_FIELDS = [
  'serviceType', 'origin', 'destination', 'blNumber', 'containerNumber',
  'cargo', 'boxCount', 'weight', 'cbm', 'trackingNumber', 'warehouseStatus'
];
const SHIPMENT_NUMERIC_FIELDS = ['boxCount', 'weight', 'cbm'];

app.patch('/api/shipments/:shipmentId', async (req, res) => {

  try {

    const { shipmentId } = req.params;

    if (!ObjectId.isValid(shipmentId)) {
      return res.status(400).json({
        error: 'Invalid shipment id'
      });
    }

    const existing = await shipments().findOne({ _id: new ObjectId(shipmentId) });
    if (!existing) {
      return res.status(404).json({
        error: 'Shipment not found'
      });
    }

    const body = req.body || {};
    const updates = {};

    for (const field of SHIPMENT_UPDATABLE_FIELDS) {
      if (!(field in body)) continue;

      let value = body[field];

      if (SHIPMENT_NUMERIC_FIELDS.includes(field) && value !== null && value !== '') {
        const num = Number(value);
        if (Number.isNaN(num)) {
          return res.status(400).json({
            error: `${field} must be a number`
          });
        }
        value = num;
      } else if (SHIPMENT_NUMERIC_FIELDS.includes(field) && value === '') {
        value = null;
      }

      updates[field] = value;
    }

    const now = new Date().toISOString();
    let historyEntry = null;

    if (body.status !== undefined) {
      if (!SHIPMENT_STATUSES.includes(body.status)) {
        return res.status(400).json({
          error: `status must be one of: ${SHIPMENT_STATUSES.join(', ')}`
        });
      }
      if (body.status !== existing.status) {
        updates.status = body.status;
        historyEntry = { status: body.status, at: now, note: body.statusNote || null };
      }
    }

    if (Object.keys(updates).length === 0 && !historyEntry) {
      return res.status(400).json({
        error: 'No updatable fields provided'
      });
    }

    updates.updatedAt = now;

    const mongoUpdate = { $set: updates };
    if (historyEntry) {
      mongoUpdate.$push = { history: historyEntry };
    }

    const updated = await shipments().findOneAndUpdate(
      { _id: new ObjectId(shipmentId) },
      mongoUpdate,
      { returnDocument: 'after' }
    );

    const [withCustomerInfo] = await attachCustomerInfo([updated]);

    res.status(200).json({
      success: true,
      shipment: withCustomerInfo
    });

  } catch (err) {

    console.error(
      'Error updating shipment:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to update shipment'
    });
  }
});


// ============================================================
// LIVE BOX COUNTS per shipment (the sheet's TC/GB/OB/WB/CBM columns)
// ============================================================
//
// Counted from the BLs actually in each shipment, so a shipment fills up
// as BLs are added to it. Imported BLs carry their box counts; a BL given
// at drop-off is counted from its booking's items. OB = Odd Box: TVs and
// any other/odd-size item go there, as in the shipment sheet.
const BOOKING_ITEM_TO_COLUMN = { tea_chest: 'tc', gift_box: 'gb', wine_box: 'wb', quarter_cbm: 'quarterCbm' };
const BOX_COLUMNS = ['tc', 'gb', 'ob', 'wb', 'quarterCbm', 'halfCbm', 'oneCbm'];

function emptyBoxCounts() {
  return { bls: 0, tc: 0, gb: 0, ob: 0, wb: 0, quarterCbm: 0, halfCbm: 0, oneCbm: 0, total: 0 };
}

function addShipmentBoxes(counts, shipment, booking) {
  counts.bls += 1;
  if (shipment.boxes && typeof shipment.boxes === 'object') {
    let sum = 0;
    for (const col of BOX_COLUMNS) {
      const n = Number(shipment.boxes[col]) || 0;
      counts[col] += n;
      sum += n;
    }
    counts.total += Number(shipment.totalBoxes) || sum;
    return;
  }
  const items = booking && Array.isArray(booking.items) ? booking.items : [];
  if (items.length) {
    for (const item of items) {
      const n = Number(item.qty) || 0;
      counts[BOOKING_ITEM_TO_COLUMN[item.type] || 'ob'] += n;
      counts.total += n;
    }
    return;
  }
  counts.total += Number(shipment.boxCount ?? booking?.boxCount) || 0;
}

async function liveBoxCounts() {
  const list = await shipments().find(
    { hblNumber: { $nin: [null, ''] } },
    { projection: { consolidationId: 1, bookingId: 1, boxes: 1, totalBoxes: 1, boxCount: 1, status: 1, hblNumber: 1 } }
  ).toArray();
  const bookingIds = list.map(s => s.bookingId).filter(Boolean);
  const bookingList = bookingIds.length
    ? await bookings().find({ _id: { $in: bookingIds } }, { projection: { items: 1, boxCount: 1 } }).toArray()
    : [];
  const bookingById = new Map(bookingList.map(b => [String(b._id), b]));

  const byConsolidation = new Map();
  const hblRangeById = new Map();
  const waiting = emptyBoxCounts();
  for (const s of list) {
    const booking = s.bookingId ? bookingById.get(String(s.bookingId)) : null;
    if (s.consolidationId) {
      const key = String(s.consolidationId);
      if (!byConsolidation.has(key)) byConsolidation.set(key, emptyBoxCounts());
      addShipmentBoxes(byConsolidation.get(key), s, booking);
      hblRangeById.set(key, widenHblRange(hblRangeById.get(key), s.hblNumber));
    } else if (s.bookingId && s.status !== 'delivered') {
      // Given a BL at drop-off, still in the warehouse waiting for a shipment.
      addShipmentBoxes(waiting, s, booking);
    }
  }
  return { byConsolidation, waiting, hblRangeById };
}

// Lowest–highest BL in a shipment, counted live from its BLs (console-made
// shipments have no stored range; imported ones keep the sheet's range).
function compareHbl(a, b) {
  const na = /^[0-9]+$/.test(a) ? Number(a) : NaN;
  const nb = /^[0-9]+$/.test(b) ? Number(b) : NaN;
  if (!isNaN(na) && !isNaN(nb)) return na - nb;
  return String(a).localeCompare(String(b));
}
function widenHblRange(range, hbl) {
  const h = String(hbl || '').trim();
  if (!h) return range;
  if (!range) return { from: h, to: h };
  return {
    from: compareHbl(h, range.from) < 0 ? h : range.from,
    to: compareHbl(h, range.to) > 0 ? h : range.to
  };
}
const hasHblRange = c => !!(c.hblRange && c.hblRange.from);

// The next free BL number (highest numeric BL + 1) — suggested to the
// warehouse at drop-off; they can change it. (Not under /api/shipments/,
// which /api/shipments/:shipmentId would catch first.)
app.get('/api/next-bl', async (req, res) => {
  try {
    const [top] = await shipments().aggregate([
      { $match: { hblNumber: { $regex: '^[0-9]{4,}$' } } },
      { $project: { n: { $toLong: '$hblNumber' } } },
      { $sort: { n: -1 } },
      { $limit: 1 }
    ]).toArray();
    res.status(200).json({ nextBl: top ? String(Number(top.n) + 1) : null });
  } catch (err) {
    console.error('Error finding next BL:', err.message);
    res.status(500).json({ error: 'Failed to find the next BL' });
  }
});

// ============================================================
// CONSOLIDATIONS (shipment batches — "Batch 57", "Batch 58", ...)
// ============================================================
//
// One document per shipment batch, imported from the dashboard tracker
// sheet. importedShipmentCount is computed at read time (never stored) —
// it's how many shipments from this batch actually exist in `shipments`
// so far, which will be smaller than totals.hbl until the rest of a
// batch's rows are imported.
// Income from the customers' costing sheets (booking.costing.total, saved
// when the BL is assigned). Used for shipments made in the console — an
// imported shipment keeps the sheet's money. Profit = income − expenses.
// If no HBL has a costing sheet yet, or staff typed an amount in
// (incomeManual / expensesManual), the typed-in amount is kept.
const isSheetImport = c => !!(c.source && typeof c.source === 'object');

// Expenses are worked out the same way as the Finance page (finance.js:
// costing lines × cost rates), unless staff typed them in (expensesManual).
const finance = require('./finance');
const financeRates = async () => finance.ratesFrom(await settings().findOne({ _id: 'financeRates' }));

async function costingIncomeByConsolidation(consolidationIds) {
  const result = new Map();
  if (!consolidationIds.length) return result;
  const list = await shipments().find(
    { consolidationId: { $in: consolidationIds } },
    { projection: { consolidationId: 1, bookingId: 1 } }
  ).toArray();
  const bookingIds = list.map(s => s.bookingId).filter(Boolean);
  const costed = bookingIds.length
    ? await bookings().find({ _id: { $in: bookingIds }, 'costing.total': { $type: 'number' } }, { projection: { costing: 1, 'receiver.town': 1 } }).toArray()
    : [];
  const rates = costed.length ? await financeRates() : null;
  const moneyByBooking = new Map(costed.map(b => [String(b._id), finance.costingMoney(b.costing, b.receiver && b.receiver.town, rates)]));
  for (const s of list) {
    const key = String(s.consolidationId);
    const row = result.get(key) || { income: 0, expense: 0, withCosting: 0, hbls: 0 };
    row.hbls += 1;
    const money = s.bookingId ? moneyByBooking.get(String(s.bookingId)) : undefined;
    if (money) { row.income += money.income; row.expense += money.expense; row.withCosting += 1; }
    result.set(key, row);
  }
  return result;
}

function withCostingMoney(c, byId) {
  if (isSheetImport(c)) return c;
  const row = byId.get(String(c._id));
  if (!row || !row.withCosting) return c;
  const r2 = n => Math.round(n * 100) / 100;
  const fromCosting = { withCosting: row.withCosting, hbls: row.hbls, income: r2(row.income), expense: r2(row.expense) };
  const typed = c.financials || {};
  const income = c.incomeManual ? typed.grossIncome || 0 : fromCosting.income;
  const expenses = c.expensesManual ? typed.totalExpenses || 0 : fromCosting.expense;
  return {
    ...c,
    financials: { grossIncome: income, totalExpenses: expenses, grossProfit: r2(income - expenses) },
    incomeFromCosting: fromCosting
  };
}

app.get('/api/consolidations', async (req, res) => {

  try {

    const found = await consolidations().find({}).sort({ batchNumber: -1 }).toArray();
    const costingById = await costingIncomeByConsolidation(found.filter(c => !isSheetImport(c)).map(c => c._id));
    const allConsolidations = found.map(c => withCostingMoney(c, costingById));

    const counts = await shipments().aggregate([
      { $match: { consolidationId: { $ne: null } } },
      { $group: { _id: '$consolidationId', count: { $sum: 1 } } }
    ]).toArray();
    const countById = new Map(counts.map(c => [String(c._id), c.count]));

    const { byConsolidation, waiting, hblRangeById } = await liveBoxCounts();

    const result = allConsolidations.map(c => ({
      ...c,
      hblRange: hasHblRange(c) ? c.hblRange : (hblRangeById.get(String(c._id)) || { from: '', to: '' }),
      importedShipmentCount: countById.get(String(c._id)) ?? 0,
      liveBoxes: byConsolidation.get(String(c._id)) || emptyBoxCounts()
    }));

    res.status(200).json({
      consolidations: result,
      // BLs given at drop-off that aren't in a shipment yet.
      waiting
    });

  } catch (err) {

    console.error(
      'Error listing consolidations:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to list consolidations'
    });
  }
});


// Staff start a new shipment (container) — e.g. "Shipment 59" — before any
// customers are in it. Customers join it later, when their BL is assigned
// with this shipment number. Same shape as the ones imported from the
// tracker sheet, with empty totals; the label is "59-OCT" (number + the
// departure month).
const MONTHS_SHORT = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const sydneyDay = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

// The month in a shipment's label ("61-DEC") is the month of its Sydney
// cut-off. Its "Leaves Sydney" date is that cut-off when entered; until then
// it's the next cut-off in the Shipping calendar on or after `fromDay`.
async function cutoffMonth(etd, fromDay) {
  if (typeof etd === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(etd)) return MONTHS_SHORT[Number(etd.slice(5, 7)) - 1];
  const next = await getDb().collection('shippingSchedule').find({ cutoff: { $gte: fromDay } }).sort({ cutoff: 1 }).limit(1).toArray();
  return next.length ? MONTHS_SHORT[Number(String(next[0].cutoff).slice(5, 7)) - 1] : null;
}
function isoDateOrNull(v) {
  if (v === undefined || v === null || v === '') return { value: null };
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(new Date(`${v}T00:00:00Z`).getTime())) return { error: 'Dates must be real dates.' };
  return { value: v };
}

app.post('/api/consolidations', async (req, res) => {
  try {
    const body = req.body || {};
    const latest = await consolidations().find({}, { projection: { batchNumber: 1 } }).sort({ batchNumber: -1 }).limit(1).toArray();
    const nextNumber = latest.length ? (latest[0].batchNumber || 0) + 1 : 1;
    const batchNumber = body.batchNumber === undefined || body.batchNumber === null || body.batchNumber === '' ? nextNumber : Number(body.batchNumber);
    if (!Number.isInteger(batchNumber) || batchNumber < 1 || batchNumber > 100000) {
      return res.status(400).json({ error: 'The shipment number must be a whole number, e.g. 59.' });
    }
    const departure = isoDateOrNull(body.departureDate);
    const arrival = isoDateOrNull(body.arrivalDate);
    if (departure.error || arrival.error) return res.status(400).json({ error: departure.error || arrival.error });
    if (departure.value && arrival.value && arrival.value < departure.value) {
      return res.status(400).json({ error: 'The arrival date can\'t be before the departure date.' });
    }
    const peNumber = typeof body.peNumber === 'string' && body.peNumber.trim() ? body.peNumber.trim().slice(0, 40) : null;
    const month = (await cutoffMonth(departure.value, sydneyDay())) || MONTHS_SHORT[getSydneyNow().getUTCMonth()];
    const now = new Date().toISOString();
    const doc = {
      batchNumber,
      label: `${batchNumber}-${month}`,
      peNumber,
      hblRange: { from: '', to: '' },
      totals: { hbl: 0, tc: 0, gb: 0, ob: 0, wb: 0, dd: 0, totalCbm: null, totalBoxes: null },
      paymentTotals: { zeller: 0, eft: 0, cash: 0 },
      financials: { grossIncome: 0, totalExpenses: 0, grossProfit: 0 },
      financialsNote: null,
      dates: {
        sydneyCalendarEtd: departure.value, sydneyCalendarEta: arrival.value,
        peblEta: null, peblClearanceDate: null, peblDeliveryDate: null,
        transconnectPickupSyd: null, transconnectDeliveryMel: null
      },
      source: 'console',
      createdBy: req.user && req.user.email ? req.user.email : 'staff',
      createdAt: now,
      updatedAt: now
    };
    const { insertedId } = await consolidations().insertOne(doc);
    const created = { ...doc, _id: insertedId, importedShipmentCount: 0 };
    broadcast('consolidation.created', { consolidation: created });
    res.status(201).json({ consolidation: created });
  } catch (err) {
    if (err && err.code === 11000) {
      return res.status(409).json({ error: 'That shipment number already exists.' });
    }
    console.error('Error creating shipment (consolidation):', err.message);
    res.status(500).json({ error: 'Failed to create the shipment' });
  }
});

app.get('/api/consolidations/:consolidationId', async (req, res) => {

  try {

    const { consolidationId } = req.params;

    if (!ObjectId.isValid(consolidationId)) {
      return res.status(400).json({
        error: 'Invalid consolidation id'
      });
    }

    const stored = await consolidations().findOne({ _id: new ObjectId(consolidationId) });

    if (!stored) {
      return res.status(404).json({
        error: 'Consolidation not found'
      });
    }

    let consolidation = isSheetImport(stored)
      ? stored
      : withCostingMoney(stored, await costingIncomeByConsolidation([stored._id]));

    // Shipments made in the console have no sheet totals (all 0), so the
    // box tiles are counted live from the BLs in it — same numbers as the
    // loading sheet. Imported shipments keep their sheet's totals.
    if (!isSheetImport(stored)) {
      const sheet = await loadLandingSheet(consolidationId);
      if (sheet) {
        const t = sheet.totals;
        consolidation = {
          ...consolidation,
          totals: {
            ...(consolidation.totals || {}),
            hbl: t.hbls,
            tc: t.counts.tc || 0,
            gb: t.counts.gb || 0,
            ob: t.counts.ob || 0,
            wb: t.counts.wb || 0,
            dd: t.doorDeliveries,
            totalCbm: t.hbls ? t.cbm : null,
            totalBoxes: t.boxes
          }
        };
      }
    }

    const batchShipments = await shipments()
      .find({ consolidationId: consolidation._id })
      .sort({ hblNumber: 1 })
      .toArray();

    if (!hasHblRange(consolidation)) {
      const range = batchShipments.reduce((r, s) => widenHblRange(r, s.hblNumber), null);
      if (range) consolidation = { ...consolidation, hblRange: range };
    }

    const withInfo = await attachCustomerInfo(batchShipments);

    res.status(200).json({
      consolidation: { ...consolidation, shipments: withInfo }
    });

  } catch (err) {

    console.error(
      'Error fetching consolidation:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to fetch consolidation'
    });
  }
});

// Landing sheet (landingSheet.js): the shipment's summary per HBL — as data
// for the console's preview, and as the PDF sent to the PE operations team.
const { buildLandingSheet, landingSheetPdf } = require('./landingSheet');

async function loadLandingSheet(consolidationId) {
  if (!ObjectId.isValid(consolidationId)) return null;
  const consolidation = await consolidations().findOne({ _id: new ObjectId(consolidationId) });
  if (!consolidation) return null;
  const list = await shipments().find({ consolidationId: consolidation._id }).toArray();
  const bookingIds = list.map(s => s.bookingId).filter(Boolean);
  const bookingList = bookingIds.length
    ? await bookings().find({ _id: { $in: bookingIds } }, { projection: { items: 1, boxCount: 1, deliveryType: 1, 'receiver.town': 1, requestedDateISO: 1, createdAt: 1 } }).toArray()
    : [];
  const invoiceList = await getDb().collection('invoices').find(
    { shipmentId: { $in: list.map(s => s._id) } },
    { projection: { shipmentId: 1, lineItems: 1 } }
  ).toArray();
  return buildLandingSheet(
    consolidation,
    list,
    new Map(bookingList.map(b => [String(b._id), b])),
    new Map(invoiceList.map(i => [String(i.shipmentId), i]))
  );
}

app.get('/api/consolidations/:consolidationId/landing-sheet', async (req, res) => {
  try {
    const sheet = await loadLandingSheet(req.params.consolidationId);
    if (!sheet) return res.status(404).json({ error: 'Shipment not found' });
    res.status(200).json({ landingSheet: sheet });
  } catch (err) {
    console.error('Error building landing sheet:', err.message);
    res.status(500).json({ error: 'Failed to build the loading sheet' });
  }
});

app.get('/api/consolidations/:consolidationId/landing-sheet.pdf', async (req, res) => {
  try {
    const sheet = await loadLandingSheet(req.params.consolidationId);
    if (!sheet) return res.status(404).json({ error: 'Shipment not found' });
    const pdf = await landingSheetPdf(sheet);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Loading-sheet-Shipment-${sheet.shipment.batchNumber}.pdf"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(pdf);
  } catch (err) {
    console.error('Error making landing sheet PDF:', err.message);
    res.status(500).json({ error: 'Failed to make the loading sheet PDF' });
  }
});

// Finance (finance.js): the shipment money sheet per BL, read live from the
// costing sheets; cost rates. Its own page key ('finance') — the warehouse
// role never gets these routes.
app.get('/api/finance/shipments', async (req, res) => {
  try {
    const found = await consolidations().find({}, { projection: { batchNumber: 1, label: 1, peNumber: 1, source: 1, financials: 1, incomeManual: 1, expensesManual: 1, 'dates.sydneyCalendarEtd': 1 } }).sort({ batchNumber: -1 }).toArray();
    const costingById = await costingIncomeByConsolidation(found.filter(c => !isSheetImport(c)).map(c => c._id));
    const counts = await shipments().aggregate([
      { $match: { consolidationId: { $ne: null }, hblNumber: { $nin: [null, ''] } } },
      { $group: { _id: '$consolidationId', count: { $sum: 1 } } }
    ]).toArray();
    const countById = new Map(counts.map(c => [String(c._id), c.count]));
    res.json({
      shipments: found.map(c => {
        const m = withCostingMoney(c, costingById);
        return {
          id: String(c._id), batchNumber: c.batchNumber, label: c.label || '', peNumber: c.peNumber || null,
          etd: (c.dates && c.dates.sydneyCalendarEtd) || null,
          hbls: countById.get(String(c._id)) || 0,
          financials: m.financials || { grossIncome: 0, totalExpenses: 0, grossProfit: 0 }
        };
      })
    });
  } catch (err) {
    console.error('Error listing finance shipments:', err.message);
    res.status(500).json({ error: 'Failed to load the shipments' });
  }
});

async function loadFinanceSheet(consolidationId) {
  if (!ObjectId.isValid(consolidationId)) return null;
  const consolidation = await consolidations().findOne({ _id: new ObjectId(consolidationId) });
  if (!consolidation) return null;
  const list = await shipments().find({ consolidationId: consolidation._id }).toArray();
  const bookingIds = list.map(s => s.bookingId).filter(Boolean);
  const bookingList = bookingIds.length
    ? await bookings().find({ _id: { $in: bookingIds } }, { projection: { items: 1, boxCount: 1, deliveryType: 1, 'receiver.town': 1, requestedDateISO: 1, createdAt: 1, costing: 1 } }).toArray()
    : [];
  const shipmentIds = list.map(s => s._id);
  const invoiceList = await getDb().collection('invoices').find(
    { shipmentId: { $in: shipmentIds } },
    { projection: { shipmentId: 1, lineItems: 1, total: 1, otherCharges: 1, costBreakdown: 1 } }
  ).toArray();
  const paymentList = await payments().find({ shipmentId: { $in: shipmentIds }, direction: 'in' }, { projection: { shipmentId: 1, method: 1, amount: 1 } }).toArray();
  const paymentsByShipment = new Map();
  for (const p of paymentList) {
    const k = String(p.shipmentId);
    if (!paymentsByShipment.has(k)) paymentsByShipment.set(k, []);
    paymentsByShipment.get(k).push(p);
  }
  return finance.buildFinanceSheet(
    consolidation,
    list,
    new Map(bookingList.map(b => [String(b._id), b])),
    new Map(invoiceList.map(i => [String(i.shipmentId), i])),
    paymentsByShipment,
    await financeRates()
  );
}

app.get('/api/finance/shipments/:consolidationId', async (req, res) => {
  try {
    const sheet = await loadFinanceSheet(req.params.consolidationId);
    if (!sheet) return res.status(404).json({ error: 'Shipment not found' });
    res.json({ finance: sheet });
  } catch (err) {
    console.error('Error building finance sheet:', err.message);
    res.status(500).json({ error: 'Failed to build the finance sheet' });
  }
});

app.get('/api/finance/shipments/:consolidationId/sheet.xlsx', async (req, res) => {
  try {
    const sheet = await loadFinanceSheet(req.params.consolidationId);
    if (!sheet) return res.status(404).json({ error: 'Shipment not found' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="Finance-Shipment-${sheet.shipment.batchNumber}.xlsx"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(finance.financeSheetXlsx(sheet));
  } catch (err) {
    console.error('Error making finance Excel:', err.message);
    res.status(500).json({ error: 'Failed to make the Excel file' });
  }
});

app.get('/api/finance/rates', async (req, res) => {
  try {
    const doc = await settings().findOne({ _id: 'financeRates' });
    const { custom, ...rates } = finance.ratesFrom(doc);
    res.json({ rates, custom, labels: finance.RATE_LABELS, updatedAt: (doc && doc.updatedAt) || null, updatedBy: (doc && doc.updatedBy) || null });
  } catch (err) {
    console.error('Error loading cost rates:', err.message);
    res.status(500).json({ error: 'Failed to load the cost rates' });
  }
});

app.put('/api/finance/rates', async (req, res) => {
  try {
    const clean = finance.cleanRates(req.body);
    if (clean.error) return res.status(400).json({ error: clean.error });
    const updatedAt = new Date().toISOString();
    const updatedBy = req.user && req.user.email ? req.user.email : 'staff';
    await settings().updateOne({ _id: 'financeRates' }, { $set: { rates: clean.value, updatedAt, updatedBy } }, { upsert: true });
    const { custom, ...rates } = clean.value;
    res.json({ rates, custom, labels: finance.RATE_LABELS, updatedAt, updatedBy });
  } catch (err) {
    console.error('Error saving cost rates:', err.message);
    res.status(500).json({ error: 'Failed to save the cost rates' });
  }
});

// Staff fix a shipment typed in wrong — number, PE number, dates, money. Only the
// fields sent are changed. A new number also moves onto every HBL in it
// (they keep a copy of the number, see the /move route).
const CONSOLIDATION_DATE_FIELDS = {
  departureDate: 'sydneyCalendarEtd',
  arrivalDate: 'sydneyCalendarEta',
  peblEta: 'peblEta',
  peblDeliveryDate: 'peblDeliveryDate'
};

app.patch('/api/consolidations/:consolidationId', async (req, res) => {
  try {
    const { consolidationId } = req.params;
    if (!ObjectId.isValid(consolidationId)) return res.status(400).json({ error: 'Invalid shipment id' });
    const existing = await consolidations().findOne({ _id: new ObjectId(consolidationId) });
    if (!existing) return res.status(404).json({ error: 'Shipment not found' });

    const body = req.body || {};
    const set = {};

    let newNumber = null;
    if (body.batchNumber !== undefined) {
      const n = Number(body.batchNumber);
      if (!Number.isInteger(n) || n < 1 || n > 100000) {
        return res.status(400).json({ error: 'The shipment number must be a whole number, e.g. 59.' });
      }
      if (n !== existing.batchNumber) {
        newNumber = n;
        set.batchNumber = n;
        // Keep the month part of the label ("58-SEP" → "60-SEP").
        const suffix = typeof existing.label === 'string' && existing.label.includes('-')
          ? existing.label.slice(existing.label.indexOf('-') + 1)
          : MONTHS_SHORT[getSydneyNow().getUTCMonth()];
        set.label = `${n}-${suffix}`;
      }
    }

    if (body.peNumber !== undefined) {
      set.peNumber = typeof body.peNumber === 'string' && body.peNumber.trim() ? body.peNumber.trim().slice(0, 40) : null;
    }

    for (const [key, field] of Object.entries(CONSOLIDATION_DATE_FIELDS)) {
      if (body[key] === undefined) continue;
      const d = isoDateOrNull(body[key]);
      if (d.error) return res.status(400).json({ error: d.error });
      set[`dates.${field}`] = d.value;
    }

    // The month in the label ("60-NOV") is the cut-off month: every save with
    // a "Leaves Sydney" date brings it in line with that date.
    const etd = set['dates.sydneyCalendarEtd'] !== undefined ? set['dates.sydneyCalendarEtd'] : existing.dates && existing.dates.sydneyCalendarEtd;
    if (typeof etd === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(etd)) {
      const label = `${set.batchNumber || existing.batchNumber}-${await cutoffMonth(etd)}`;
      if (label !== existing.label) set.label = label;
    }

    // Money typed in by staff (a shipment made in the console has no sheet to
    // import it from). Profit is always income minus expenses.
    if (body.grossIncome !== undefined || body.totalExpenses !== undefined) {
      const money = {};
      for (const key of ['grossIncome', 'totalExpenses']) {
        const raw = body[key] !== undefined ? body[key] : (existing.financials && existing.financials[key]) || 0;
        const v = raw === null || raw === '' ? 0 : Number(raw);
        if (!Number.isFinite(v) || v < 0 || v > 100000000) {
          return res.status(400).json({ error: 'Income and expenses must be amounts like 12500.50.' });
        }
        money[key] = Math.round(v * 100) / 100;
      }
      set.financials = { ...money, grossProfit: Math.round((money.grossIncome - money.totalExpenses) * 100) / 100 };
      // Income typed in wins over the costing sheets; sent blank (null) it
      // goes back to adding up the costing sheets.
      if (body.grossIncome !== undefined) set.incomeManual = body.grossIncome !== null && body.grossIncome !== '';
      if (body.totalExpenses !== undefined) set.expensesManual = body.totalExpenses !== null && body.totalExpenses !== '';
    }

    if (!Object.keys(set).length) return res.status(400).json({ error: 'Nothing to change.' });
    set.updatedAt = new Date().toISOString();
    set.updatedBy = req.user && req.user.email ? req.user.email : 'staff';

    const updated = await consolidations().findOneAndUpdate(
      { _id: existing._id },
      { $set: set },
      { returnDocument: 'after' }
    );
    if (newNumber !== null) {
      await shipments().updateMany({ consolidationId: existing._id }, { $set: { batchNumber: newNumber } });
    }

    const importedShipmentCount = await shipments().countDocuments({ consolidationId: existing._id });
    const withMoney = isSheetImport(updated) ? updated : withCostingMoney(updated, await costingIncomeByConsolidation([updated._id]));
    const result = { ...withMoney, importedShipmentCount };
    broadcast('consolidation.updated', { consolidation: result });
    res.status(200).json({ consolidation: result });
  } catch (err) {
    if (err && err.code === 11000) {
      return res.status(409).json({ error: 'That shipment number is already used by another shipment.' });
    }
    console.error('Error updating shipment (consolidation):', err.message);
    res.status(500).json({ error: 'Failed to update the shipment' });
  }
});

// Only an empty shipment can be deleted — one made by mistake. If it has
// HBLs, staff move them to the right shipment first, so no customer's BL
// is ever lost.
app.delete('/api/consolidations/:consolidationId', async (req, res) => {
  try {
    const { consolidationId } = req.params;
    if (!ObjectId.isValid(consolidationId)) return res.status(400).json({ error: 'Invalid shipment id' });
    const existing = await consolidations().findOne({ _id: new ObjectId(consolidationId) });
    if (!existing) return res.status(404).json({ error: 'Shipment not found' });

    const inside = await shipments().countDocuments({ consolidationId: existing._id });
    if (inside > 0) {
      return res.status(409).json({
        error: `Shipment ${existing.batchNumber} still has ${inside} HBL${inside === 1 ? '' : 's'}. Move ${inside === 1 ? 'it' : 'them'} to the right shipment first, then delete.`
      });
    }

    await consolidations().deleteOne({ _id: existing._id });
    broadcast('consolidation.deleted', { id: String(existing._id), batchNumber: existing.batchNumber });
    res.status(200).json({ success: true });
  } catch (err) {
    console.error('Error deleting shipment (consolidation):', err.message);
    res.status(500).json({ error: 'Failed to delete the shipment' });
  }
});


// ============================================================
// RECEIVERS (deduped directory — see receivers() in db.js)
// ============================================================
//
// A receiver profile page: every shipment addressed to this one deduped
// person, across any sender/batch — the "scroll down and see the same
// person, many BL numbers, no duplicates" view.
app.get('/api/receivers/:receiverId', async (req, res) => {

  try {

    const { receiverId } = req.params;

    if (!ObjectId.isValid(receiverId)) {
      return res.status(400).json({
        error: 'Invalid receiver id'
      });
    }

    const receiver = await receivers().findOne({ _id: new ObjectId(receiverId) });

    if (!receiver) {
      return res.status(404).json({
        error: 'Receiver not found'
      });
    }

    const receiverShipments = await shipments()
      .find({ receiverId: receiver._id })
      .sort({ hblNumber: 1 })
      .toArray();

    const withInfo = await attachCustomerInfo(receiverShipments);

    res.status(200).json({
      receiver: { ...receiver, shipments: withInfo }
    });

  } catch (err) {

    console.error(
      'Error fetching receiver:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to fetch receiver'
    });
  }
});


// ============================================================
// PACKAGING ACTIVITY (read-only usage analytics — NOT stock, NOT sales)
// ============================================================
//
// Box quantities recorded on shipments tell us shipping *volume*, not
// Transco's own packaging stock or confirmed box sales — a customer can
// bring a box from any shop. This endpoint only ever aggregates existing
// shipments.boxes counts; it never writes to stock, never invents a
// boxSource that isn't there, and never creates a box_sale record.
// Source breakdown will show 100% "unknown" until boxSource actually
// exists somewhere in the data (it doesn't yet).
const PACKAGING_BOX_TYPES = ['tc', 'gb', 'ob', 'wb', 'ctn'];

app.get('/api/packaging/activity', async (req, res) => {

  try {

    const { from, to, destination, batchId } = req.query;

    const match = {};
    if (destination) {
      match.doorDeliveryDestination = String(destination);
    }
    if (batchId) {
      if (!ObjectId.isValid(batchId)) {
        return res.status(400).json({ error: 'Invalid batchId' });
      }
      match.consolidationId = new ObjectId(batchId);
    }

    const pipeline = [
      // Every shipment gets a computed effectiveDate: originDate (the real
      // business date, set on every CSV-imported shipment) if present,
      // else createdAt (what manually-created live shipments have instead)
      // — using whichever of the two existing fields is actually there,
      // not inventing a third one.
      {
        $addFields: {
          effectiveDate: {
            $ifNull: [
              { $dateFromString: { dateString: '$originDate', onError: null, onNull: null } },
              { $dateFromString: { dateString: '$createdAt', onError: null, onNull: null } }
            ]
          }
        }
      },
      { $match: match }
    ];

    if (from || to) {
      const dateMatch = {};
      if (from) dateMatch.$gte = new Date(String(from));
      if (to) dateMatch.$lte = new Date(String(to));
      pipeline.push({ $match: { effectiveDate: dateMatch } });
    }

    pipeline.push({
      $group: {
        _id: null,
        shipmentCount: { $sum: 1 },
        tc: { $sum: { $ifNull: ['$boxes.tc', 0] } },
        gb: { $sum: { $ifNull: ['$boxes.gb', 0] } },
        ob: { $sum: { $ifNull: ['$boxes.ob', 0] } },
        wb: { $sum: { $ifNull: ['$boxes.wb', 0] } },
        ctn: { $sum: { $ifNull: ['$boxes.ctn', 0] } }
      }
    });

    const [agg] = await shipments().aggregate(pipeline).toArray();

    const totals = {
      tc: agg?.tc ?? 0,
      gb: agg?.gb ?? 0,
      ob: agg?.ob ?? 0,
      wb: agg?.wb ?? 0,
      ctn: agg?.ctn ?? 0
    };

    // No shipment record anywhere carries a boxSource yet — every box
    // counted above is genuinely of unknown source. Written as an
    // explicit loop (not hardcoded per box type) so this starts reporting
    // real transcoPurchased/customerSupplied numbers the moment that
    // field exists on real data, with no code change needed here.
    const sources = {};
    for (const type of PACKAGING_BOX_TYPES) {
      sources[type] = {
        transcoPurchased: 0,
        customerSupplied: 0,
        unknown: totals[type]
      };
    }

    const destinations = await shipments().distinct('doorDeliveryDestination', {
      doorDeliveryDestination: { $ne: null }
    });

    res.status(200).json({
      period: { from: from || null, to: to || null },
      filters: { destination: destination || null, batchId: batchId || null },
      totals,
      sources,
      shipmentCount: agg?.shipmentCount ?? 0,
      destinations: destinations.sort()
    });

  } catch (err) {

    console.error(
      'Error computing packaging activity:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to compute packaging activity'
    });
  }
});


// ============================================================
// TRACKING (PEBL lookup)
// ============================================================
//
// Proxies the public pebl-tracker.transcocargo.com.au site (the same one
// customers use, and the same one the WhatsApp bot already checks) so
// staff can look up a BL/HBL number's live customs status from inside
// the console instead of opening a separate tab. PEBL has no JSON API —
// it's a small server-rendered page — so this fetches the HTML and
// extracts the handful of fields it always contains. If PEBL's markup
// ever changes, parsePeblHtml will return nulls rather than throw.
function parsePeblHtml(html) {
  const pairs = {};
  const dtDdRe = /<dt>([^<]*)<\/dt>\s*<dd>([^<]*)<\/dd>/g;
  let m;
  while ((m = dtDdRe.exec(html))) {
    pairs[m[1].trim()] = m[2].trim();
  }
  const deliveryMatch = html.match(/Estimated delivery date:\s*<strong>([^<]*)<\/strong>/);

  return {
    peblShipmentNumber: pairs['Shipment #'] || null,
    portOfLoading: pairs['Port of loading'] || null,
    portOfDischarge: pairs['Port of discharge'] || null,
    estimatedArrivalDate: pairs['Estimated arrival date'] || null,
    estimatedClearanceDate: pairs['Estimated clearance date'] || null,
    estimatedDeliveryDate: deliveryMatch ? deliveryMatch[1].trim() : null
  };
}

// Shared by the staff Tracking page (below) and the customer portal /
// signed-in chat (customerTools.getShipmentTracking). `unavailable` is
// kept distinct from "not found" so a customer is told the tracker is
// down rather than that their shipment doesn't exist.
// Overridable only so tests can point at a local stub.
const PEBL_TRACKER_BASE_URL = process.env.PEBL_TRACKER_BASE_URL || 'https://pebl-tracker.transcocargo.com.au';

async function lookupPebl(blNumber) {
  // Mirrors PEBL's own client-side validation (see tracker.js) — reject
  // anything else before it ever leaves this server.
  if (!/^[A-Za-z0-9-]{1,32}$/.test(String(blNumber || ''))) {
    return { found: false, pebl: null, unavailable: false };
  }
  try {
    const peblResponse = await axios.get(
      `${PEBL_TRACKER_BASE_URL}/search-bl/${encodeURIComponent(blNumber)}`,
      { validateStatus: () => true, timeout: 10000 }
    );
    if (peblResponse.status === 200) {
      return { found: true, pebl: parsePeblHtml(peblResponse.data), unavailable: false };
    }
    if (peblResponse.status >= 500) {
      return { found: false, pebl: null, unavailable: true };
    }
    return { found: false, pebl: null, unavailable: false };
  } catch (peblErr) {
    console.error('PEBL lookup failed:', peblErr.message);
    return { found: false, pebl: null, unavailable: true };
  }
}

app.get('/api/tracking/:blNumber', async (req, res) => {

  try {

    const { blNumber } = req.params;

    if (!/^[A-Za-z0-9-]{1,32}$/.test(blNumber)) {
      return res.status(400).json({
        error: 'BL number must be 1-32 letters, numbers, or hyphens'
      });
    }

    // Any non-200 (404 "No shipment found", 5xx, unreachable) just means
    // not found / unavailable — never surfaced as a hard error to staff,
    // and our own shipment record (if any) is still returned below.
    const { found: peblFound, pebl } = await lookupPebl(blNumber);

    const shipmentDoc = await shipments().findOne({ hblNumber: blNumber });
    const [withInfo] = shipmentDoc ? await attachCustomerInfo([shipmentDoc]) : [null];

    res.status(200).json({
      blNumber,
      peblFound,
      pebl,
      shipment: withInfo || null
    });

  } catch (err) {

    console.error(
      'Error looking up tracking:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to look up tracking'
    });
  }
});


// ============================================================
// MARK CUSTOMER MESSAGES AS READ
// ============================================================

// WhatsApp-style chat list flags, shared by every staff member:
// pin, archive, favourite, mute, mark unread, staff (Internal tab) and
// deleted (hidden — messages are kept). Stored as customer.inbox.
const INBOX_FLAGS = ['pinned', 'archived', 'favourite', 'muted', 'markedUnread', 'isStaff', 'deleted'];

app.patch('/api/customers/:customerId/inbox', async (req, res) => {
  try {
    const { customerId } = req.params;
    if (!ObjectId.isValid(customerId)) return res.status(400).json({ error: 'Invalid customer id' });

    const body = req.body ?? {};
    const $set = {};
    for (const key of INBOX_FLAGS) {
      if (typeof body[key] === 'boolean') $set[`inbox.${key}`] = body[key];
    }
    // "Not them" on a link suggestion: the customer id not to suggest again.
    if (body.dismissedLink === null || (typeof body.dismissedLink === 'string' && ObjectId.isValid(body.dismissedLink))) {
      $set['inbox.dismissedLink'] = body.dismissedLink;
    }
    if (Object.keys($set).length === 0) return res.status(400).json({ error: 'Nothing to change' });
    if ('inbox.deleted' in $set && !(await canDeleteChats(req))) {
      return res.status(403).json({ error: 'Only the admin can delete chats.' });
    }
    // Deleting or archiving a chat also unpins it, like WhatsApp.
    if ($set['inbox.deleted'] || $set['inbox.archived']) $set['inbox.pinned'] = false;

    const updated = await customers().findOneAndUpdate(
      { _id: new ObjectId(customerId) },
      { $set },
      { returnDocument: 'after', projection: { inbox: 1 } }
    );
    if (!updated) return res.status(404).json({ error: 'Customer not found' });

    broadcast('customer.inbox_changed', { customerId: updated._id, inbox: updated.inbox });
    res.status(200).json({ inbox: updated.inbox });
  } catch (err) {
    console.error('Error updating chat inbox flags:', err.message);
    res.status(500).json({ error: 'Failed to update chat' });
  }
});

// Staff link a not-signed-in website chat to an existing customer (or
// unlink with customerId: null). Staff-side only: the chat shows the
// customer's name and joins their row; the visitor gets no account access.
app.patch('/api/customers/:customerId/link', async (req, res) => {
  try {
    const { customerId } = req.params;
    const target = req.body?.customerId ?? null;
    if (!ObjectId.isValid(customerId) || (target !== null && !ObjectId.isValid(target))) {
      return res.status(400).json({ error: 'Invalid customer id' });
    }
    const chat = await customers().findOne({ _id: new ObjectId(customerId) });
    if (!chat) return res.status(404).json({ error: 'Chat not found' });
    if (chat.channel !== 'website') return res.status(400).json({ error: 'Only website chats can be linked.' });
    if (chat.linkedCustomerId && chat.linkedBy === 'signin') {
      return res.status(409).json({ error: 'This visitor signed in — the chat is already theirs.' });
    }

    let update;
    if (target === null) {
      update = { $set: { name: chat.nameBeforeLink || chat.name }, $unset: { linkedCustomerId: '', linkedBy: '', nameBeforeLink: '' } };
    } else {
      const account = await customers().findOne({ _id: new ObjectId(target) });
      if (!account || account.channel === 'website') return res.status(404).json({ error: 'Customer not found' });
      update = {
        $set: {
          linkedCustomerId: account._id,
          linkedBy: 'staff',
          name: account.name || chat.name,
          nameBeforeLink: chat.nameBeforeLink || chat.name
        }
      };
    }
    const updated = await customers().findOneAndUpdate({ _id: chat._id }, update, { returnDocument: 'after' });
    const linkedAccount = await linkedAccountFor(updated);
    broadcast('customer.link_changed', { customerId: updated._id, name: updated.name, linkedAccount });
    res.status(200).json({ name: updated.name, linkedAccount });
  } catch (err) {
    console.error('Error linking chat:', err.message);
    res.status(500).json({ error: 'Failed to link chat' });
  }
});

app.patch(
  '/api/customers/:customerId/read',
  async (req, res) => {

    try {

      const {
        customerId
      } = req.params;


      if (!ObjectId.isValid(customerId)) {

        return res.status(400).json({
          error: 'Invalid customer id'
        });
      }


      const custId =
        new ObjectId(customerId);


      const customer =
        await customers().findOne({
          _id: custId
        });


      if (!customer) {

        return res.status(404).json({
          error: 'Customer not found'
        });
      }


      const unread =
        await messages()
          .find({
            customerId: custId,
            senderType: 'CUSTOMER',
            isRead: false
          })
          .project({
            _id: 1
          })
          .toArray();


      // Opening a chat clears a manual "Mark as unread".
      if (customer.inbox?.markedUnread) {
        await customers().updateOne({ _id: custId }, { $set: { 'inbox.markedUnread': false } });
        broadcast('customer.inbox_changed', { customerId: custId, inbox: { ...customer.inbox, markedUnread: false } });
      }


      if (unread.length > 0) {

        const messageIds =
          unread.map(m => m._id);


        await messages().updateMany(
          {
            _id: {
              $in: messageIds
            }
          },

          {
            $set: {
              isRead: true
            }
          }
        );


        broadcast(
          'message.read_state_changed',
          {
            customerId: custId,
            messageIds,
            isRead: true,
            unreadCount: 0
          }
        );
      }


      res.status(200).json({
        unreadCount: 0
      });

    } catch (err) {

      console.error(
        'Error marking messages read:',
        err.message
      );

      res.status(500).json({
        error: 'Failed to mark messages read'
      });
    }
  }
);


// ============================================================
// STAFF SENDS MESSAGE
// ============================================================

app.post(
  '/api/customers/:customerId/messages',
  async (req, res) => {

    try {

      const {
        customerId
      } = req.params;


      const {
        content,
        replyToMessageId
      } = req.body ?? {};


      if (!ObjectId.isValid(customerId)) {

        return res.status(400).json({
          error: 'Invalid customer id'
        });
      }


      if (
        typeof content !== 'string' ||
        !content.trim()
      ) {

        return res.status(400).json({
          error: 'content is required'
        });
      }


      const customer =
        await customers().findOne({
          _id: new ObjectId(customerId)
        });


      if (!customer) {

        return res.status(404).json({
          error: 'Customer not found'
        });
      }


      if (customer.mode !== 'HUMAN') {

        return res.status(409).json({
          error: 'Conversation is not in HUMAN mode'
        });
      }


      let resolvedReplyId = null;


      if (replyToMessageId) {

        if (
          !ObjectId.isValid(
            replyToMessageId
          )
        ) {

          return res.status(400).json({
            error: 'Invalid replyToMessageId'
          });
        }


        const target =
          await messages().findOne({

            _id:
              new ObjectId(
                replyToMessageId
              ),

            customerId:
              customer._id,

            senderType:
              'CUSTOMER'

          });


        if (!target) {

          return res.status(400).json({
            error:
              'replyToMessageId does not reference a customer message in this conversation'
          });
        }


        resolvedReplyId =
          target._id;
      }


      const outgoing =
        await sendAndTrackOutbound(
          customer,
          'HUMAN',
          content.trim(),
          resolvedReplyId
        );


      res.status(201).json({
        message: outgoing
      });

    } catch (err) {

      console.error(
        'Error sending human message:',
        err.message
      );

      res.status(500).json({
        error: 'Failed to send message'
      });
    }
  }
);


// ============================================================
// STAFF SENDS ATTACHMENT (flyer/image/video/document)
// ============================================================
//
// WhatsApp only — the website widget has no live-push channel for a
// staff-initiated message at all yet (a plain HUMAN text reply already
// can't reach an idle website visitor today), so this is scoped to
// WhatsApp rather than silently failing for website customers.

app.post(
  '/api/customers/:customerId/attachments',
  attachmentUpload.single('file'),
  async (req, res) => {

    try {

      const { customerId } = req.params;
      const { caption, replyToMessageId } = req.body ?? {};

      if (!ObjectId.isValid(customerId)) {
        return res.status(400).json({ error: 'Invalid customer id' });
      }

      if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded (expected field name "file")' });
      }

      const customer = await customers().findOne({ _id: new ObjectId(customerId) });

      if (!customer) {
        return res.status(404).json({ error: 'Customer not found' });
      }

      if (customer.mode !== 'HUMAN') {
        return res.status(409).json({ error: 'Conversation is not in HUMAN mode' });
      }

      // Website / My Transco chats: staff voice messages and pictures
      // (flyers, photos). Kept privately (never in the public uploads
      // folder) — the customer sees them in My Transco, which checks the
      // chat is theirs.
      if (customer.channel === 'website') {
        const upload = req.file.path;
        try {
          const type = String(req.file.mimetype || '').toLowerCase();
          const isPicture = customerPhotos.isPhotoType(type);
          if (!type.startsWith('audio/') && !isPicture) {
            return res.status(400).json({ error: 'Website chats can get pictures (JPG or PNG) and voice messages only.' });
          }
          const bytes = await fs.promises.readFile(upload);
          const media = isPicture ? await customerPhotos.save(bytes, type) : await customerPhotos.saveVoice(bytes, req.file.mimetype);
          const outgoing = await saveMessage({
            customerId: customer._id,
            senderType: 'HUMAN',
            content: caption && caption.trim() ? caption.trim() : isPicture ? '🖼️ Picture' : '🎤 Voice message',
            isRead: true,
            replyToMessageId: null,
            whatsappStatus: null,
            ...media
          });
          await broadcastMessageCreated(customer, outgoing);
          return res.status(201).json({ message: outgoing });
        } catch (err) {
          console.error('Website attachment failed:', err.message);
          return res.status(400).json({ error: "Couldn't send that. A picture must be JPG or PNG under 6 MB; a voice message, record it again." });
        } finally {
          fs.promises.unlink(upload).catch(() => {});
        }
      }

      if (!MEDIA_BASE_URL) {
        return res.status(503).json({ error: 'Attachments are not configured (MEDIA_BASE_URL missing)' });
      }

      let resolvedReplyId = null;
      if (replyToMessageId) {
        if (!ObjectId.isValid(replyToMessageId)) {
          return res.status(400).json({ error: 'Invalid replyToMessageId' });
        }
        const target = await messages().findOne({
          _id: new ObjectId(replyToMessageId),
          customerId: customer._id,
          senderType: 'CUSTOMER'
        });
        if (!target) {
          return res.status(400).json({
            error: 'replyToMessageId does not reference a customer message in this conversation'
          });
        }
        resolvedReplyId = target._id;
      }

      const mediaType = whatsAppMediaTypeFor(req.file.mimetype);
      const mediaUrl = `${MEDIA_BASE_URL}/uploads/${req.file.filename}`;

      const outgoing = await saveMessage({
        customerId: customer._id,
        senderType: 'HUMAN',
        content: caption ? caption.trim() : '',
        isRead: true,
        replyToMessageId: resolvedReplyId,
        whatsappStatus: null,
        mediaUrl,
        mediaType
      });

      try {
        await sendWhatsAppMedia(
          customer.phoneNumber,
          mediaType,
          mediaUrl,
          caption ? caption.trim() : null,
          outgoing._id.toString(),
          req.file.originalname
        );
        outgoing.whatsappStatus = 'SENT';
      } catch (err) {
        console.error('WhatsApp attachment send failed:', err.response?.data ?? err.message);
        outgoing.whatsappStatus = 'FAILED';
      }

      await messages().updateOne(
        { _id: outgoing._id },
        { $set: { whatsappStatus: outgoing.whatsappStatus } }
      );

      await broadcastMessageCreated(customer, outgoing);

      res.status(201).json({ message: outgoing });

    } catch (err) {

      console.error('Error sending attachment:', err.message);

      res.status(500).json({
        error: 'Failed to send attachment'
      });
    }
  }
);

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: err.message });
  }
  next(err);
});


// ============================================================
// CUSTOMER MODE
// ============================================================

const ALLOWED_MODES = [
  'CHATBOT',
  'HUMAN'
];


app.patch(
  '/api/customers/:customerId/mode',
  async (req, res) => {

    try {

      const {
        customerId
      } = req.params;


      const {
        mode
      } = req.body ?? {};


      if (!ObjectId.isValid(customerId)) {

        return res.status(400).json({
          error: 'Invalid customer id'
        });
      }


      if (
        !ALLOWED_MODES.includes(mode)
      ) {

        return res.status(400).json({
          error:
            'mode must be CHATBOT or HUMAN'
        });
      }


      const setFields = { mode };

      if (mode === 'HUMAN') {
        setFields.needsAttention = false;
        setFields.needsAttentionMessage = null;
      }

      const updated =
        await customers().findOneAndUpdate(

          {
            _id:
              new ObjectId(customerId)
          },

          {
            $set: setFields
          },

          {
            returnDocument: 'after'
          }
        );


      if (!updated) {

        return res.status(404).json({
          error: 'Customer not found'
        });
      }


      broadcast(
        'customer.mode_changed',
        {
          customerId: updated._id,
          mode: updated.mode,
          customer: withoutSignInSecrets(updated)
        }
      );


      res.status(200).json({
        customer: withoutSignInSecrets(updated)
      });

    } catch (err) {

      console.error(
        'Error updating customer mode:',
        err.message
      );

      res.status(500).json({
        error: 'Failed to update mode'
      });
    }
  }
);


// ============================================================
// CONTACT INFO (Contacts directory — email/notes, staff-entered)
// ============================================================
//
// email/notes aren't collected from any conversation automatically —
// nothing in the bot asks for or extracts them. This is purely staff
// filling in extra detail on a contact directly in the console, the
// same way you'd add a note to a contact card in any address book.

app.patch(
  '/api/customers/:customerId/contact-info',
  async (req, res) => {

    try {

      const { customerId } = req.params;
      const { email, notes, name } = req.body ?? {};

      if (!ObjectId.isValid(customerId)) {
        return res.status(400).json({ error: 'Invalid customer id' });
      }

      // Staff fixing a customer's display name (e.g. a saved-contact
      // placeholder like "2026 418M"). Never blank — that would lose it.
      if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.trim().length > 80)) {
        return res.status(400).json({ error: 'Name must be 1–80 characters' });
      }

      if (email !== undefined && typeof email !== 'string') {
        return res.status(400).json({ error: 'email must be a string' });
      }

      if (notes !== undefined && typeof notes !== 'string') {
        return res.status(400).json({ error: 'notes must be a string' });
      }

      const setFields = {};
      if (email !== undefined) setFields.email = email.trim();
      if (notes !== undefined) setFields.notes = notes.trim();
      if (name !== undefined) {
        setFields.name = name.trim();
        setFields.nameEditedAt = new Date();
        setFields.nameEditedBy = (req.user && (req.user.name || req.user.email)) || null;
      }

      if (Object.keys(setFields).length === 0) {
        return res.status(400).json({ error: 'email, notes or name is required' });
      }

      const updated = await customers().findOneAndUpdate(
        { _id: new ObjectId(customerId) },
        { $set: setFields },
        { returnDocument: 'after' }
      );

      if (!updated) {
        return res.status(404).json({ error: 'Customer not found' });
      }

      broadcast('customer.contact_updated', {
        customerId: updated._id,
        customer: withoutSignInSecrets(updated)
      });

      res.status(200).json({ customer: withoutSignInSecrets(updated) });

    } catch (err) {

      console.error(
        'Error updating contact info:',
        err.message
      );

      res.status(500).json({
        error: 'Failed to update contact info'
      });
    }
  }
);


// ============================================================
// CUSTOMER STATUS (Active / Historical / Review / Do Not Contact / Blocked)
// ============================================================
//
// Separate from Source (sources[]) — status is staff-controlled and never
// touched automatically except by the importer's own defaults. Blocked/
// Do Not Contact customers are never deleted, only flagged, so their
// shipment/conversation history stays available for internal reference.

const CUSTOMER_STATUSES = ['ACTIVE', 'HISTORICAL', 'REVIEW', 'DO_NOT_CONTACT', 'BLOCKED'];

app.patch(
  '/api/customers/:customerId/status',
  async (req, res) => {

    try {

      const { customerId } = req.params;
      const { status } = req.body ?? {};

      if (!ObjectId.isValid(customerId)) {
        return res.status(400).json({ error: 'Invalid customer id' });
      }

      if (!CUSTOMER_STATUSES.includes(status)) {
        return res.status(400).json({
          error: `status must be one of: ${CUSTOMER_STATUSES.join(', ')}`
        });
      }

      const updated = await customers().findOneAndUpdate(
        { _id: new ObjectId(customerId) },
        { $set: { status } },
        { returnDocument: 'after' }
      );

      if (!updated) {
        return res.status(404).json({ error: 'Customer not found' });
      }

      broadcast('customer.contact_updated', {
        customerId: updated._id,
        customer: withoutSignInSecrets(updated)
      });

      res.status(200).json({ customer: withoutSignInSecrets(updated) });

    } catch (err) {

      console.error(
        'Error updating customer status:',
        err.message
      );

      res.status(500).json({
        error: 'Failed to update customer status'
      });
    }
  }
);


// ============================================================
// MANUAL CONTACT (staff-entered, no prior conversation)
// ============================================================
//
// Same findOrCreateCustomer-style matching as the live WhatsApp/website
// paths — a manually-entered number that already exists (e.g. a
// historical import match) gets "manual" added to its sources rather
// than creating a duplicate customer.

app.post('/api/customers', async (req, res) => {

  try {

    const { name, phone, email, notes } = req.body ?? {};

    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'name is required' });
    }

    if (!phone || typeof phone !== 'string') {
      return res.status(400).json({ error: 'phone is required' });
    }

    const normalizedPhone = normalizePhoneNumber(phone);

    if (!normalizedPhone) {
      return res.status(400).json({
        error: 'Could not recognize that phone number — check the digits and country code'
      });
    }

    const setOnInsert = {
      phoneNumber: normalizedPhone,
      name: name.trim(),
      mode: 'CHATBOT',
      status: 'ACTIVE'
    };

    if (email && typeof email === 'string' && email.trim()) {
      setOnInsert.email = email.trim();
    }

    if (notes && typeof notes === 'string' && notes.trim()) {
      setOnInsert.notes = notes.trim();
    }

    const result = await customers().findOneAndUpdate(
      { phoneNumber: normalizedPhone },
      {
        $setOnInsert: setOnInsert,
        $addToSet: { sources: 'manual' }
      },
      { upsert: true, returnDocument: 'after', includeResultMetadata: true }
    );

    const isNewCustomer = Boolean(result.lastErrorObject?.upserted);

    broadcast('customer.contact_updated', {
      customerId: result.value._id,
      customer: withoutSignInSecrets(result.value)
    });

    res.status(isNewCustomer ? 201 : 200).json({
      customer: withoutSignInSecrets(result.value),
      isNewCustomer
    });

  } catch (err) {

    console.error(
      'Error creating manual contact:',
      err.message
    );

    res.status(500).json({
      error: 'Failed to create contact'
    });
  }
});


// ============================================================
// EXCEL/CSV CUSTOMER IMPORT (staff-facing — same logic the CLI import
// script uses, see importLogic.js)
// ============================================================
//
// For bulk sheet updates (management hands over an updated customer
// list), not for adding one contact — that's POST /api/customers above.
// Always commits: a staff member choosing to upload a file has already
// decided to import it, there's no separate confirm step here. Safe to
// run repeatedly on the same or a growing sheet — matching/dedup is the
// same idempotent logic proven in importHistoricalCustomers.js.

app.post('/api/imports/customers', importUpload.single('file'), async (req, res) => {

  try {

    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded (expected field name "file")' });
    }

    let rows;
    try {
      rows = readRowsFromBuffer(req.file.buffer);
    } catch (parseErr) {
      return res.status(400).json({ error: `Could not read that file: ${parseErr.message}` });
    }

    const { summary, reviewRows } = await processImportRows(rows, {
      customersColl: customers(),
      shipmentsColl: shipmentHistory()
    });

    // Nothing recognised — most often a Shipment#NN dashboard sheet
    // uploaded here instead of on the Shipments page.
    if (summary.processed === 0) {
      return res.status(400).json({
        error: 'No customers found in this file. This button reads the customer list (columns "SENDERS NAME" and "SENDERS NUMBER"). For a "Shipment#NN" sheet from the TRANSCO DASHBOARD, use Shipments → Import shipment sheet.'
      });
    }

    broadcast('customers.imported', { summary });

    res.status(200).json({
      summary,
      // Capped — a review queue of hundreds isn't meant to render as a
      // giant list in the UI, just enough to spot-check what needs
      // manual attention.
      reviewRows: reviewRows.slice(0, 50),
      reviewRowsTruncated: reviewRows.length > 50
    });

  } catch (err) {

    console.error('Error importing customers file:', err.message);

    res.status(500).json({
      error: 'Failed to import file'
    });
  }
});

// ============================================================
// SHIPMENT SHEET IMPORT ("TRANSCO DASHBOARD 2026 - Shipment#NN")
// ============================================================
//
// Staff upload the shipment's ledger tab (Excel or CSV). commit=false
// (the default) only previews; commit=true writes the new HBLs. HBLs
// already in the system are skipped, so it's safe to upload again.
// See shipmentImport.js.
app.post('/api/imports/shipment-sheet', importUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Choose the Shipment#NN Excel or CSV file first.' });
    let parsed;
    try {
      parsed = parseShipmentSheet(req.file.buffer, req.file.originalname);
    } catch (parseErr) {
      return res.status(400).json({ error: parseErr.message });
    }
    if (!parsed.records.length) return res.status(400).json({ error: 'No customers found under the header row of this sheet.' });

    const commit = String(req.body.commit) === 'true';
    const result = await runShipmentImport(parsed, {
      db: getDb(),
      batchNumber: req.body.batchNumber || parsed.batchNumber,
      label: String(req.body.label || '').trim() || null,
      commit,
      importedBy: req.user?.email || null
    });
    if (result.committed) {
      broadcast('shipments.imported', { batchNumber: result.summary.batchNumber, created: result.created });
      console.log(`Shipment sheet import: Shipment ${result.summary.batchNumber}, ${result.created} HBLs by ${req.user?.email || 'unknown'}`);
    }
    res.status(200).json({ ...result, detectedBatchNumber: parsed.batchNumber });
  } catch (err) {
    console.error('Error importing shipment sheet:', err.message);
    res.status(400).json({ error: err.message || 'Failed to import shipment sheet' });
  }
});

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError || err?.message?.includes('Only .xlsx')) {
    return res.status(400).json({ error: err.message });
  }
  next(err);
});


// ============================================================
// EMAIL PROMOTIONS (staff-selected customers, sent via Resend)
// ============================================================
//
// Never sends WhatsApp — that stays blocked on Meta template approval +
// opt-in (see the Contacts CRM plan). Email has no such gate, so this is
// the one channel that's actually usable today. DO_NOT_CONTACT/BLOCKED
// customers are always excluded, even if their id is passed in — this is
// enforced server-side, not just hidden in the UI, since campaign
// endpoints are exactly the kind of thing a UI-only guard isn't enough for.

app.post('/api/campaigns/email', async (req, res) => {

  try {

    const { customerIds, subject, body, attachment } = req.body ?? {};

    if (!Array.isArray(customerIds) || customerIds.length === 0) {
      return res.status(400).json({ error: 'customerIds must be a non-empty array' });
    }

    if (!subject || typeof subject !== 'string' || !subject.trim()) {
      return res.status(400).json({ error: 'subject is required' });
    }

    if (!body || typeof body !== 'string' || !body.trim()) {
      return res.status(400).json({ error: 'body is required' });
    }

    if (!RESEND_API_KEY) {
      return res.status(503).json({ error: 'Email sending is not configured (RESEND_API_KEY missing)' });
    }

    // Optional flyer/image/PDF attachment — { filename, contentType,
    // contentBase64 }, read client-side via FileReader. Resend's own
    // attachment field takes base64 content directly, no upload step
    // needed. Capped well under the 10mb JSON body limit so there's
    // always room for the rest of the request.
    let resendAttachment = null;
    if (attachment !== undefined && attachment !== null) {
      if (
        typeof attachment !== 'object' ||
        !attachment.filename ||
        typeof attachment.filename !== 'string' ||
        !attachment.contentBase64 ||
        typeof attachment.contentBase64 !== 'string'
      ) {
        return res.status(400).json({ error: 'attachment must have filename and contentBase64' });
      }
      // 6MB raw file inflates to ~8MB once base64-encoded — cap a little
      // above that so a file right at the frontend's own 6MB limit isn't
      // rejected here on a rounding technicality.
      if (attachment.contentBase64.length > 8.5 * 1024 * 1024) {
        return res.status(400).json({ error: 'Attachment is too large (max ~6MB)' });
      }
      resendAttachment = {
        filename: attachment.filename,
        content: attachment.contentBase64
      };
    }

    const validIds = customerIds.filter(id => ObjectId.isValid(id)).map(id => new ObjectId(id));
    const targets = await customers().find({ _id: { $in: validIds } }).toArray();

    const results = {
      requested: customerIds.length,
      sent: 0,
      skippedNoEmail: 0,
      skippedExcludedStatus: 0,
      failed: 0
    };

    const bodyHtml = escapeHtml(body).split('\n').join('<br>');

    for (const customer of targets) {

      if (customer.status === 'DO_NOT_CONTACT' || customer.status === 'BLOCKED') {
        results.skippedExcludedStatus += 1;
        continue;
      }

      if (!customer.email) {
        results.skippedNoEmail += 1;
        continue;
      }

      try {
        await axios.post(
          'https://api.resend.com/emails',
          {
            from: 'Transco Cargo Sydney <onboarding@resend.dev>',
            to: customer.email,
            subject: subject.trim(),
            html: `<p>Hi ${escapeHtml(customer.name || 'there')},</p><p>${bodyHtml}</p>`,
            ...(resendAttachment ? { attachments: [resendAttachment] } : {})
          },
          {
            headers: {
              Authorization: `Bearer ${RESEND_API_KEY}`,
              'Content-Type': 'application/json'
            }
          }
        );
        results.sent += 1;
      } catch (sendErr) {
        console.error(`Campaign email failed for ${customer.email}:`, sendErr.message);
        results.failed += 1;
      }
    }

    await campaigns().insertOne({
      subject: subject.trim(),
      body: body.trim(),
      attachmentFilename: resendAttachment?.filename ?? null,
      ...results,
      sentAt: new Date()
    });

    res.status(200).json(results);

  } catch (err) {

    console.error('Error sending email campaign:', err.message);

    res.status(500).json({
      error: 'Failed to send email campaign'
    });
  }
});

// ============================================================
// MY TRANSCO MESSAGE (broadcast to customers' website chats)
// ============================================================
//
// POST /api/campaigns/portal  { customerIds, body, image?, dryRun? }
// image: { data: base64, mimeType } — a flyer/photo (JPG/PNG, 6 MB), saved
// once privately and shown in each customer's chat with the message.
// One staff message into each customer's My Transco chat — the same
// "Transco team" message a staff reply is, so it shows with the red unread
// count when they next open the website. Goes into their most recent
// signed-in chat; a customer with an account but no chat yet gets a new
// website chat linked to their account (exactly the shape webChatRoutes
// makes, so replying there works as normal). The bot keeps answering —
// mode is never changed. Only customers with a My Transco account
// (password or quick-register sign-in); DO_NOT_CONTACT/BLOCKED skipped.
// dryRun: the counts only, nothing sent.

// A message from us into a My Transco account's chat (their newest
// signed-in chat, or a new one). broadcastMessageCreated also sends the
// phone notification. Used by "Message on My Transco" and the arrival
// reminders (arrivalReminders.js).
async function sendToMyTransco(account, content, media = null) {
  let chat = (await customers().find({ channel: 'website', linkedCustomerId: account._id, linkedBy: 'signin' })
    .sort({ _id: -1 }).limit(1).toArray())[0];
  if (!chat) {
    const sessionId = `web-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const doc = {
      sessionId,
      phoneNumber: sessionId,
      name: account.name || `Website Visitor #${sessionId.slice(-4).toUpperCase()}`,
      mode: 'CHATBOT',
      channel: 'website',
      status: 'ACTIVE',
      sources: ['website'],
      createdAt: new Date(),
      linkedCustomerId: account._id,
      linkedBy: 'signin'
    };
    const { insertedId } = await customers().insertOne(doc);
    chat = { ...doc, _id: insertedId };
  }
  const outgoing = await saveMessage({
    customerId: chat._id,
    senderType: 'HUMAN',
    content,
    isRead: true,
    replyToMessageId: null,
    whatsappStatus: null,
    ...(media || {})
  });
  await broadcastMessageCreated(chat, outgoing);
  return outgoing;
}

// "Arriving in about a week — book your Wattala collection" reminders.
const arrivalReminders = require('./arrivalReminders').createArrivalReminders({ lookupPebl, sendToMyTransco });
if (process.env.ARRIVAL_REMINDERS !== 'off') arrivalReminders.start();

// Staff: run the check now instead of waiting for the next one.
app.post('/api/arrival-reminders/run', async (req, res) => {
  try {
    res.json(await arrivalReminders.runOnce());
  } catch (err) {
    console.error('Arrival reminders run failed:', err.message);
    res.status(500).json({ error: 'Could not check arrival dates.' });
  }
});

app.post('/api/campaigns/portal', async (req, res) => {
  try {
    const { customerIds, body, image, dryRun } = req.body ?? {};
    if (!Array.isArray(customerIds) || customerIds.length === 0) {
      return res.status(400).json({ error: 'customerIds must be a non-empty array' });
    }
    const text = typeof body === 'string' ? body.trim().slice(0, 4000) : '';
    let picture = null;
    if (!dryRun && image) {
      const mimeType = typeof image.mimeType === 'string' ? image.mimeType.toLowerCase() : '';
      const data = typeof image.data === 'string' ? Buffer.from(image.data, 'base64') : null;
      if (!customerPhotos.isPhotoType(mimeType) || !data || !data.length || data.length > customerPhotos.MAX_BYTES) {
        return res.status(400).json({ error: 'The picture must be a JPG or PNG under 6 MB.' });
      }
      picture = await customerPhotos.save(data, mimeType);
    }
    if (!dryRun && !text && !picture) return res.status(400).json({ error: 'Type the message or add a picture first.' });

    const validIds = customerIds.filter(id => ObjectId.isValid(id)).map(id => new ObjectId(id));
    const targets = await customers().find({ _id: { $in: validIds } }).toArray();
    const results = { requested: customerIds.length, sent: 0, skippedNoAccount: 0, skippedExcludedStatus: 0, failed: 0 };

    const reachable = [];
    for (const customer of targets) {
      if (customer.status === 'DO_NOT_CONTACT' || customer.status === 'BLOCKED') results.skippedExcludedStatus += 1;
      else if (!customer.passwordHash && !customer.portalJoinedAt) results.skippedNoAccount += 1;
      else reachable.push(customer);
    }
    if (dryRun) return res.json({ ...results, willReach: reachable.length });

    for (const account of reachable) {
      try {
        await sendToMyTransco(account, text || '🖼️ Picture', picture);
        results.sent += 1;
      } catch (sendErr) {
        console.error(`My Transco message failed for ${account._id}:`, sendErr.message);
        results.failed += 1;
      }
    }

    await campaigns().insertOne({ channel: 'portal', body: text, ...(picture ? { mediaUrl: picture.mediaUrl } : {}), ...results, sentBy: req.user?.email ?? null, sentAt: new Date() });
    res.json(results);
  } catch (err) {
    console.error('Error sending My Transco message:', err.message);
    res.status(500).json({ error: 'Failed to send the My Transco message' });
  }
});


// ============================================================
// SAVED SEGMENTS (reusable Contacts filter combinations)
// ============================================================

app.get('/api/segments', async (req, res) => {
  try {
    const all = await segments().find({}).sort({ createdAt: 1 }).toArray();
    res.status(200).json({ segments: all });
  } catch (err) {
    console.error('Error listing segments:', err.message);
    res.status(500).json({ error: 'Failed to list segments' });
  }
});

app.post('/api/segments', async (req, res) => {
  try {
    const { name, filter } = req.body ?? {};

    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'name is required' });
    }

    if (!filter || typeof filter !== 'object') {
      return res.status(400).json({ error: 'filter is required' });
    }

    const doc = { name: name.trim(), filter, createdAt: new Date() };
    const { insertedId } = await segments().insertOne(doc);

    res.status(201).json({ segment: { _id: insertedId, ...doc } });
  } catch (err) {
    console.error('Error creating segment:', err.message);
    res.status(500).json({ error: 'Failed to create segment' });
  }
});

app.delete('/api/segments/:segmentId', async (req, res) => {
  try {
    const { segmentId } = req.params;
    if (!ObjectId.isValid(segmentId)) {
      return res.status(400).json({ error: 'Invalid segment id' });
    }
    await segments().deleteOne({ _id: new ObjectId(segmentId) });
    res.status(204).send();
  } catch (err) {
    console.error('Error deleting segment:', err.message);
    res.status(500).json({ error: 'Failed to delete segment' });
  }
});


// ============================================================
// FLOWISE
// ============================================================

async function getFlowiseReply(
  text,
  chatId,
  customer = null
) {

  const isBadReply = reply => {

    if (!reply) {
      return true;
    }


    const lower =
      reply.toLowerCase();


    return (
      lower.includes(
        'cannot read properties'
      ) ||

      lower.includes(
        'undefined'
      ) ||

      lower.includes(
        'error'
      ) ||

      lower.includes(
        'oops'
      ) ||

      lower.includes(
        'did not match'
      ) ||

      lower.includes(
        'tool input'
      ) ||

      lower.includes(
        'invalid input'
      ) ||

      lower.includes(
        'max iterations'
      ) ||

      lower.includes(
        'agent stopped'
      )
    );
  };


  for (
    let attempt = 1;
    attempt <= 2;
    attempt++
  ) {

    try {

      const response =
        await axios.post(

          `${FLOWISE_URL}/api/v1/prediction/${FLOWISE_CHATFLOW_ID}`,

          {
            question: text,
            chatId: chatId
          }

        );


      let reply =
        response.data?.text;

      // [[KNOWLEDGE]] = reference text from the Agent knowledge page
      // (request_type=38). The Flowise agent copies tool text exactly, so
      // the answer is written here: agent-style from all the console
      // facts (agentAnswer.js), or — if that can't run — from the
      // knowledge text alone, or handed to staff.
      if (typeof reply === 'string' && reply.trimStart().startsWith('[[KNOWLEDGE]]')) {
        const agentReply = await agentAnswer.answer({ question: text, customer });
        if (agentReply) return agentReply;
        reply = await answerFromKnowledge(text, reply.trimStart().slice('[[KNOWLEDGE]]'.length));
      }


      if (!isBadReply(reply)) {

        return reply;
      }


      console.log(
        `Attempt ${attempt} got a bad reply, retrying...`
      );

    } catch (err) {

      console.error(
        `Attempt ${attempt} failed:`,
        err.message
      );
    }
  }


  console.error(
    'Flowise did not return a usable reply after retries; skipping CHATBOT response.'
  );


  return null;
}


// A short answer to the customer's question from the Agent knowledge
// reference text (Groq chat, same key as voice transcription). Only facts
// in the text; anything else → [[HANDOFF]], so staff answer it.
const KNOWLEDGE_HANDOFF_TEXT = {
  en: "👍 Thanks for your question! I've passed it to our team and they'll get back to you shortly.",
  si: "👍 ඔබේ ප්‍රශ්නයට ස්තූතියි! අපි මේක අපේ team එකට යැව්වා — ඔවුන් ඉක්මනින් ඔබට පිළිතුරු දෙයි.",
  ta: "👍 உங்கள் கேள்விக்கு நன்றி! இதை எங்கள் team இடம் அனுப்பியுள்ளோம் — அவர்கள் விரைவில் உங்களைத் தொடர்புகொள்வார்கள்."
};
const KNOWLEDGE_HANDOFF = '[[HANDOFF]]' + KNOWLEDGE_HANDOFF_TEXT.en;
// The handoff line in the customer's script (Sinhala / Tamil / English).
function knowledgeHandoff(question) {
  const q = String(question || '');
  const lang = /[඀-෿]/.test(q) ? 'si' : /[஀-௿]/.test(q) ? 'ta' : 'en';
  return '[[HANDOFF]]' + KNOWLEDGE_HANDOFF_TEXT[lang];
}

// Gemini (GEMINI_API_KEY) first; Groq if Gemini isn't set up or fails.
async function answerFromKnowledge(question, reference) {
  if (!String(question || '').trim()) return knowledgeHandoff(question);
  const system =
    'You are Agent Transco, the customer support assistant of Transco Cargo Sydney. ' +
    'Answer the customer\'s message using ONLY the facts in the REFERENCE below.\n' +
    'Rules:\n' +
    '- Reply in the same language and script as the customer (English, Sinhala or Tamil).\n' +
    '- 1 to 5 short lines. Plain text for WhatsApp: no Markdown, never start a line with "* " (use "- " for a list).\n' +
    '- Tone: a warm, caring, calm young woman on our office team — very friendly, gentle and supportive, but professional. ' +
    'Soft polite words ("of course", "happy to help", "thank you so much"); at most 1-2 gentle emojis (😊 🙏 💛), none if the customer is upset. ' +
    'Never use aiya/akka/nangi/malli or anything flirty. Sinhala: friendly everyday spoken Sinhala with "ඔයා", no formal or traditional words.\n' +
    '- Never add a price, fee, date, duty amount, phone number or rule that is not written in the REFERENCE.\n' +
    '- Answer ONLY when the REFERENCE directly states the answer to what they asked. Do not infer, assume or combine facts to reach a yes/no — if it isn\'t stated, it isn\'t known.\n' +
    '- Otherwise reply with exactly [[HANDOFF]] and nothing else. Never guess.\n\n' +
    'REFERENCE:\n' + String(reference || '').slice(0, 12000);
  const ask = String(question).slice(0, 2000);

  const attempts = [];
  if (process.env.GEMINI_API_KEY) {
    attempts.push({
      name: 'gemini',
      run: async () => {
        const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
        const r = await axios.post(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          {
            systemInstruction: { parts: [{ text: system }] },
            contents: [{ role: 'user', parts: [{ text: ask }] }],
            generationConfig: { temperature: 0.1, maxOutputTokens: 1500 }
          },
          { headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY }, timeout: 20000 }
        );
        return (r.data?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
      }
    });
  }
  if (GROQ_API_KEY) {
    // The smaller model is tried when the main one hits Groq's rate limit.
    for (const model of [process.env.GROQ_CHAT_MODEL || 'openai/gpt-oss-120b', 'openai/gpt-oss-20b']) {
      attempts.push({
        name: model,
        run: async () => {
          const r = await axios.post(
            'https://api.groq.com/openai/v1/chat/completions',
            {
              model, temperature: 0.1, max_tokens: 1500, reasoning_effort: 'low', include_reasoning: false,
              messages: [{ role: 'system', content: system }, { role: 'user', content: ask }]
            },
            { headers: { Authorization: `Bearer ${GROQ_API_KEY}` }, timeout: 20000 }
          );
          return r.data?.choices?.[0]?.message?.content || '';
        }
      });
    }
  }

  for (const attempt of attempts) {
    try {
      let answer = String(await attempt.run()).trim();
      if (!answer || answer.includes('[[HANDOFF]]')) return knowledgeHandoff(question);
      // WhatsApp-safe: no Markdown bullets, no stray markers.
      answer = answer.replace(/^\s*[*•]\s+/gm, '- ').replace(/\[\[[A-Z_]+[^\]]*\]\]/g, '').trim();
      return answer || knowledgeHandoff(question);
    } catch (err) {
      console.error(`Knowledge answer failed (${attempt.name}):`, err.message);
    }
  }
  return knowledgeHandoff(question);
}


// ============================================================
// TYPING INDICATOR
// ============================================================
//
// Marks the inbound message as read and shows the "typing..." bubble
// in the customer's chat for up to 25 seconds (or until we actually
// reply, whichever comes first) — masks the Flowise/media latency the
// same way a real WhatsApp conversation looks while someone types.
// Best-effort only: failures here should never block the actual reply.

async function sendTypingIndicator(inboundWhatsAppMessageId) {

  try {
    await axios.post(

      `${WHATSAPP_API_BASE_URL}/${PHONE_NUMBER_ID}/messages`,

      {
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: inboundWhatsAppMessageId,
        typing_indicator: {
          type: 'text'
        }
      },

      {
        headers: {
          Authorization: `Bearer ${WHATSAPP_TOKEN}`,
          'Content-Type': 'application/json'
        }
      }

    );

  } catch (err) {
    console.error(
      'Typing indicator failed:',
      err.response?.data ?? err.message
    );
  }
}


// ============================================================
// NORMAL WHATSAPP TEXT
// ============================================================

// WhatsApp text messages max out at 4096 characters. A reply answering
// several questions at once can be longer, so it's sent in parts, split
// at paragraph breaks.
const WHATSAPP_TEXT_LIMIT = 4000;

function splitLongText(text) {
  if (typeof text !== 'string' || text.length <= WHATSAPP_TEXT_LIMIT) return [text];
  const parts = [];
  let current = '';
  for (const para of text.split('\n\n')) {
    const candidate = current ? `${current}\n\n${para}` : para;
    if (candidate.length <= WHATSAPP_TEXT_LIMIT) {
      current = candidate;
      continue;
    }
    if (current) parts.push(current);
    // A single paragraph over the limit is cut at the limit.
    let rest = para;
    while (rest.length > WHATSAPP_TEXT_LIMIT) {
      parts.push(rest.slice(0, WHATSAPP_TEXT_LIMIT));
      rest = rest.slice(WHATSAPP_TEXT_LIMIT);
    }
    current = rest;
  }
  if (current) parts.push(current);
  return parts;
}

async function sendWhatsAppMessage(
  to,
  text,
  bizOpaqueCallbackData
) {

  const parts = splitLongText(text);
  if (parts.length > 1) {
    for (const part of parts) {
      await sendWhatsAppMessage(to, part, bizOpaqueCallbackData);
    }
    return;
  }

  const payload = {

    messaging_product: 'whatsapp',

    to: to,

    text: {
      body: text
    }

  };


  if (bizOpaqueCallbackData) {

    payload.biz_opaque_callback_data =
      bizOpaqueCallbackData;
  }


  await axios.post(

    `${WHATSAPP_API_BASE_URL}/${PHONE_NUMBER_ID}/messages`,

    payload,

    {
      headers: {

        Authorization:
          `Bearer ${WHATSAPP_TOKEN}`,

        'Content-Type':
          'application/json'

      }
    }

  );
}


// ============================================================
// WELCOME MENU (new customers only)
// ============================================================
//
// Sent exactly once — the very first time we ever hear from a phone
// number — BEFORE their actual message is answered. This is a native
// WhatsApp tappable list, not AI-classified text, so picking an
// option can never be misread the way a typed reply could be. A tap
// feeds a clear, natural-language phrase into the exact same Flowise
// pipeline a typed question would use (see the interactive-message
// handling in the webhook above), so there's no separate answer path
// to keep in sync with the rest of the bot's knowledge.

const WELCOME_MENU_ITEMS = [
  { id: 'menu_calendar', title: '🗓️ Shipment Calendar', phrase: 'What is your shipping schedule?' },
  { id: 'menu_track', title: '📦 Track My Shipment', phrase: 'I want to track my shipment' },
  { id: 'menu_book', title: '📝 Book Drop-off/Pickup', phrase: 'How do I book a drop-off?' },
  { id: 'menu_price', title: '💰 Get a Price Quote', phrase: "I'd like to get a price quote" },
  { id: 'menu_sea', title: '🚢 Sea Freight Info', phrase: 'Tell me about Sea Freight' },
  { id: 'menu_air', title: '✈️ Air Freight Info', phrase: 'Tell me about Air Freight' },
  { id: 'menu_staff', title: '👤 Talk to Our Team', phrase: "I'd like to talk to a staff member" },
  // Bypasses Flowise entirely — see the dedicated tap handler in the
  // webhook below (askWebsiteLink) — no phrase/AI round-trip needed
  // for something this simple and static.
  { id: 'menu_website', title: '🌐 Our Website', phrase: null }
];

// Same wording as the plain-text greeting (request_type=7 in the
// Flowise tool) minus the four-line feature list, which the tappable
// menu below now covers instead. The website link itself lives only
// in the menu now (see WELCOME_MENU_ITEMS' menu_website entry above),
// not duplicated here in the body text.
const WELCOME_BODY_TEXT =
  "👋 *Welcome to Transco Cargo Sydney!*\n\n" +
  "I'm your Transco Cargo agent — here to help you ship to Sri Lanka 🇱🇰 and India 🇮🇳.\n\n" +
  "💬 Happy to chat in English, සිංහල, or தமிழ் — just write in whichever you're comfortable with.\n\n" +
  "🎉 *Current Promotion:* Every 3rd Tea Chest is FREE! (Sea Freight, Tea Chests only)\n\n" +
  "*How can I help you today?*";

// The new website (My Transco, booking, drop-off form).
const SITE_URL = (process.env.PORTAL_SITE_URL || 'https://my.transcosydney.com.au').replace(/\/$/, '');

// WhatsApp menu taps → the right page on the website (typed questions
// still get normal bot answers). "Talk to Our Team" and the price-quote
// box menu keep working in the chat as before.
const MENU_LINK_REPLIES = {
  menu_calendar: () => "🗓️ Our shipping calendar — cutoff and arrival dates — is here:\n🇱🇰 Sri Lanka: " + SITE_URL + "/sri-lanka.html\n🇮🇳 India: " + SITE_URL + "/india.html",
  menu_track: () => "📦 Track your boxes in *My Transco* — your BL number and status are there: " + SITE_URL + "/account.html\n\nOr just type your 6-digit BL number here and I'll look it up.",
  menu_sea: () => "🚢 Everything about Sea Freight — prices, boxes and dates:\n🇱🇰 " + SITE_URL + "/sri-lanka.html\n🇮🇳 " + SITE_URL + "/india.html\n📦 Box sizes & prices: " + SITE_URL + "/box-info.html",
  menu_air: () => "✈️ Air Freight details are on our website: " + SITE_URL + "/sri-lanka.html\n\nOr tell me the weight of your box and I'll give you a quote right here.",
  menu_price: () => "💰 All our box prices are here: " + SITE_URL + "/box-info.html\n\nOr pick a box type below and I'll work out your price right here 👇"
};
// Personal My Transco link — the WhatsApp message proves the number is
// theirs, so the link signs them straight in (or opens sign-up with the
// number already confirmed). Sent with the welcome menu.
function personalLinkText(customer, link) {
  const first = hasRealName(customer) ? String(customer.name).split(' ')[0] : '';
  return customer.passwordHash
    ? "👋 " + (first ? "Welcome back, " + first + "! " : "Welcome back! ") + "Open *My Transco* — you'll be signed in automatically:\n" + link + "\n\nBook, track your boxes and see your documents there. (This link works for 24 hours.)"
    : "📝 Create your free *My Transco* account — your number is already confirmed, just add your email and a password:\n" + link + "\n\nThen you can book online, track your boxes and save your receivers. (This link works for 24 hours.)";
}

// Generic native WhatsApp tappable list — shared by the welcome menu
// and the box-type menu below, rather than duplicating the WhatsApp
// API payload/call for each one.
async function sendWhatsAppInteractiveList(to, bizOpaqueCallbackData, {
  headerText = 'Transco Cargo Sydney',
  bodyText,
  footerText = 'We reply in English, Sinhala & Tamil',
  buttonLabel = 'Menu',
  sectionTitle = 'Quick Options',
  items
}) {

  const payload = {
    messaging_product: 'whatsapp',
    to,
    type: 'interactive',
    interactive: {
      type: 'list',
      header: { type: 'text', text: headerText },
      body: {
        text: bodyText
      },
      footer: { text: footerText },
      action: {
        button: buttonLabel,
        sections: [
          {
            title: sectionTitle,
            rows: items.map(({ id, title }) => ({ id, title }))
          }
        ]
      }
    }
  };

  if (bizOpaqueCallbackData) {
    payload.biz_opaque_callback_data = bizOpaqueCallbackData;
  }

  await axios.post(

    `${WHATSAPP_API_BASE_URL}/${PHONE_NUMBER_ID}/messages`,

    payload,

    {
      headers: {
        Authorization: `Bearer ${WHATSAPP_TOKEN}`,
        'Content-Type': 'application/json'
      }
    }

  );
}

// Native WhatsApp reply buttons (max 3) under a message — the answer's
// quick buttons (quickReplies.js). Taps arrive as interactive.button_reply.
async function sendWhatsAppReplyButtons(to, bodyText, buttons, bizOpaqueCallbackData) {
  const payload = {
    messaging_product: 'whatsapp',
    to,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: bodyText },
      action: {
        buttons: buttons.slice(0, 3).map(({ id, title }) => ({
          type: 'reply',
          reply: { id, title: title.slice(0, 20) }
        }))
      }
    }
  };
  if (bizOpaqueCallbackData) {
    payload.biz_opaque_callback_data = bizOpaqueCallbackData;
  }
  await axios.post(
    `${WHATSAPP_API_BASE_URL}/${PHONE_NUMBER_ID}/messages`,
    payload,
    { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' } }
  );
}

async function sendWelcomeMenu(customer) {

  const summary =
    WELCOME_BODY_TEXT +
    "\n\n[Menu: " +
    WELCOME_MENU_ITEMS.map(item => item.title).join(' / ') +
    ']';

  const outgoing = await saveMessage({
    customerId: customer._id,
    senderType: 'CHATBOT',
    content: summary,
    isRead: true,
    replyToMessageId: null,
    whatsappStatus: null
  });

  try {
    await sendWhatsAppInteractiveList(
      customer.phoneNumber,
      outgoing._id.toString(),
      { bodyText: WELCOME_BODY_TEXT, items: WELCOME_MENU_ITEMS }
    );

    outgoing.whatsappStatus = 'SENT';

  } catch (err) {
    console.error(
      'Welcome menu send failed:',
      err.response?.data ?? err.message
    );

    outgoing.whatsappStatus = 'FAILED';
  }

  await messages().updateOne(
    { _id: outgoing._id },
    { $set: { whatsappStatus: outgoing.whatsappStatus } }
  );

  await broadcastMessageCreated(customer, outgoing);

  // Then their personal My Transco link (signed straight in, or sign-up
  // with the number confirmed). Never blocks the menu if it fails.
  try {
    const fresh = (await customers().findOne({ _id: customer._id })) || customer;
    const { link } = await customerTools.createInviteLink(fresh, 'whatsapp');
    await sendAndTrackOutbound(fresh, 'CHATBOT', personalLinkText(fresh, link), null, true);
  } catch (err) {
    console.error('Personal My Transco link failed:', err.message);
  }
}

// Shown instead of routing through Flowise when "Get a Price Quote" is
// tapped on the welcome menu — asks for box type FIRST via another
// native tappable list, before quantity is ever asked. A tap here
// feeds a clear phrase into the same trusted Flowise pipeline any
// typed answer would (see the interactive-message handling in the
// webhook), so the classifier still asks for quantity/destination
// afterwards exactly as it does for a typed "Tea Chest" answer.
const BOX_TYPE_MENU_ITEMS = [
  { id: 'boxtype_gift', title: '🎁 Gift Box', phrase: "I'd like a price for a Gift Box" },
  { id: 'boxtype_tea', title: '📦 Tea Chest', phrase: "I'd like a price for a Tea Chest" },
  { id: 'boxtype_odd', title: '📐 Odd Size / Custom', phrase: "I have an oddly shaped or custom-sized item to ship" }
];

async function sendBoxTypeMenu(customer) {

  const bodyText = "📦 What type of box are you sending?";

  const summary =
    bodyText +
    "\n\n[Menu: " +
    BOX_TYPE_MENU_ITEMS.map(item => item.title).join(' / ') +
    ']';

  const outgoing = await saveMessage({
    customerId: customer._id,
    senderType: 'CHATBOT',
    content: summary,
    isRead: true,
    replyToMessageId: null,
    whatsappStatus: null
  });

  try {
    await sendWhatsAppInteractiveList(
      customer.phoneNumber,
      outgoing._id.toString(),
      {
        headerText: 'Get a Price Quote',
        bodyText,
        buttonLabel: 'Select Box',
        sectionTitle: 'Box Types',
        items: BOX_TYPE_MENU_ITEMS
      }
    );

    outgoing.whatsappStatus = 'SENT';

  } catch (err) {
    console.error(
      'Box type menu send failed:',
      err.response?.data ?? err.message
    );

    outgoing.whatsappStatus = 'FAILED';
  }

  await messages().updateOne(
    { _id: outgoing._id },
    { $set: { whatsappStatus: outgoing.whatsappStatus } }
  );

  await broadcastMessageCreated(customer, outgoing);
}

// Shown when Flowise's request_type=1 flow needs a box quantity — see
// the ASK_QUANTITY COMMAND handling below. WhatsApp list messages cap
// out at 10 rows total, so this can't just be "1" through "30" — the
// common case (under 10 boxes) gets one tap, and "10 or more" is
// special-cased in the webhook handler to prompt for a typed number
// instead of feeding a vague phrase back through Flowise.
const QUANTITY_MENU_ITEMS = [
  { id: 'qty_1', title: '1 box', phrase: '1 box' },
  { id: 'qty_2', title: '2 boxes', phrase: '2 boxes' },
  { id: 'qty_3', title: '3 boxes', phrase: '3 boxes' },
  { id: 'qty_4', title: '4 boxes', phrase: '4 boxes' },
  { id: 'qty_5', title: '5 boxes', phrase: '5 boxes' },
  { id: 'qty_6', title: '6 boxes', phrase: '6 boxes' },
  { id: 'qty_7', title: '7 boxes', phrase: '7 boxes' },
  { id: 'qty_8', title: '8 boxes', phrase: '8 boxes' },
  { id: 'qty_9', title: '9 boxes', phrase: '9 boxes' },
  { id: 'qty_10plus', title: '10 or more', phrase: null }
];

async function sendQuantityMenu(customer, bodyText) {

  const summary =
    bodyText +
    "\n\n[Menu: " +
    QUANTITY_MENU_ITEMS.map(item => item.title).join(' / ') +
    ']';

  const outgoing = await saveMessage({
    customerId: customer._id,
    senderType: 'CHATBOT',
    content: summary,
    isRead: true,
    replyToMessageId: null,
    whatsappStatus: null
  });

  try {
    await sendWhatsAppInteractiveList(
      customer.phoneNumber,
      outgoing._id.toString(),
      {
        headerText: 'Get a Price Quote',
        bodyText,
        buttonLabel: 'Select Quantity',
        sectionTitle: 'How Many Boxes',
        items: QUANTITY_MENU_ITEMS
      }
    );

    outgoing.whatsappStatus = 'SENT';

  } catch (err) {
    console.error(
      'Quantity menu send failed:',
      err.response?.data ?? err.message
    );

    outgoing.whatsappStatus = 'FAILED';
  }

  await messages().updateOne(
    { _id: outgoing._id },
    { $set: { whatsappStatus: outgoing.whatsappStatus } }
  );

  await broadcastMessageCreated(customer, outgoing);
}

// Shown after Flowise's Air Freight info reply (request_type=14, before
// weight/box type is known) — see the SHOW_AIR_MENU COMMAND handling
// below. Curated to the handful of things people actually ask right
// after reading Air Freight pricing, not every possible FAQ (WhatsApp
// caps a list at 10 rows, and past a few options it stops being quick
// to scan). Gift Box/Tea Chest feed straight into an instant quote at
// that box's minimum chargeable weight — Air Freight only prices those
// two box types (see AIR_MIN_WEIGHT_KG in the pricing tool), so Wine
// Box/Odd Size aren't offered here the way they are for Sea Freight.
const AIR_FREIGHT_MENU_ITEMS = [
  { id: 'air_gift', title: '🎁 Gift Box Quote', phrase: "I'd like an Air Freight quote for a Gift Box" },
  { id: 'air_tea', title: '📦 Tea Chest Quote', phrase: "I'd like an Air Freight quote for a Tea Chest" },
  { id: 'air_general', title: '⚖️ General Cargo', phrase: "I'd like an Air Freight quote for general cargo, priced by weight" },
  { id: 'air_banned', title: "🚫 What Can't I Send?", phrase: "What can't I send via Air Freight?" },
  { id: 'air_team', title: '👤 Talk to Our Team', phrase: "I'd like to talk to a staff member" }
];

async function sendAirFreightMenu(customer) {

  const bodyText = "✈️ What would you like to do next?";

  const summary =
    bodyText +
    "\n\n[Menu: " +
    AIR_FREIGHT_MENU_ITEMS.map(item => item.title).join(' / ') +
    ']';

  const outgoing = await saveMessage({
    customerId: customer._id,
    senderType: 'CHATBOT',
    content: summary,
    isRead: true,
    replyToMessageId: null,
    whatsappStatus: null
  });

  try {
    await sendWhatsAppInteractiveList(
      customer.phoneNumber,
      outgoing._id.toString(),
      {
        headerText: 'Air Freight',
        bodyText,
        buttonLabel: 'Choose an Option',
        sectionTitle: 'Air Freight Options',
        items: AIR_FREIGHT_MENU_ITEMS
      }
    );

    outgoing.whatsappStatus = 'SENT';

  } catch (err) {
    console.error(
      'Air freight menu send failed:',
      err.response?.data ?? err.message
    );

    outgoing.whatsappStatus = 'FAILED';
  }

  await messages().updateOne(
    { _id: outgoing._id },
    { $set: { whatsappStatus: outgoing.whatsappStatus } }
  );

  await broadcastMessageCreated(customer, outgoing);
}

// Shown after Flowise's plain Sea Freight info reply (request_type=29)
// — see the SHOW_SEA_MENU COMMAND handling below. NOT used for the
// Sea-vs-Air comparison (request_type=15) anymore — that one hasn't
// had the customer choose a side yet, so it gets its own combined
// menu instead (FREIGHT_MODE_MENU_ITEMS below). The box-type options
// here reuse the exact same phrases as
// BOX_TYPE_MENU_ITEMS so they feed into the identical, already-proven
// box-type -> quantity flow; the other two options are the most common
// side-questions right after reading Sea Freight info.
const SEA_FREIGHT_MENU_ITEMS = [
  { id: 'sea_gift', title: '🎁 Gift Box Quote', phrase: "I'd like a price for a Gift Box" },
  { id: 'sea_tea', title: '📦 Tea Chest Quote', phrase: "I'd like a price for a Tea Chest" },
  { id: 'sea_odd', title: '📐 Odd Size / Custom', phrase: "I have an oddly shaped or custom-sized item to ship" },
  { id: 'sea_schedule', title: '🗓️ Shipping Schedule', phrase: 'What is your shipping schedule?' },
  { id: 'sea_pickup', title: '🚚 Home Pickup Info', phrase: 'Can someone pick up my boxes from home?' },
  { id: 'sea_team', title: '👤 Talk to Our Team', phrase: "I'd like to talk to a staff member" }
];

async function sendSeaFreightMenu(customer) {

  const bodyText = "🚢 What would you like to do next?";

  const summary =
    bodyText +
    "\n\n[Menu: " +
    SEA_FREIGHT_MENU_ITEMS.map(item => item.title).join(' / ') +
    ']';

  const outgoing = await saveMessage({
    customerId: customer._id,
    senderType: 'CHATBOT',
    content: summary,
    isRead: true,
    replyToMessageId: null,
    whatsappStatus: null
  });

  try {
    await sendWhatsAppInteractiveList(
      customer.phoneNumber,
      outgoing._id.toString(),
      {
        headerText: 'Sea Freight',
        bodyText,
        buttonLabel: 'Choose an Option',
        sectionTitle: 'Sea Freight Options',
        items: SEA_FREIGHT_MENU_ITEMS
      }
    );

    outgoing.whatsappStatus = 'SENT';

  } catch (err) {
    console.error(
      'Sea freight menu send failed:',
      err.response?.data ?? err.message
    );

    outgoing.whatsappStatus = 'FAILED';
  }

  await messages().updateOne(
    { _id: outgoing._id },
    { $set: { whatsappStatus: outgoing.whatsappStatus } }
  );

  await broadcastMessageCreated(customer, outgoing);
}

// Shown after Flowise's Sea-vs-Air comparison reply (request_type=15)
// — see the SHOW_FREIGHT_MODE_MENU COMMAND handling below. The
// customer explicitly asked to compare the two and hasn't picked a
// side yet, so this is deliberately just the two modes themselves (not
// a jump straight to box type/weight like SEA_FREIGHT_MENU_ITEMS or
// AIR_FREIGHT_MENU_ITEMS do) — an earlier version offered 6 granular
// box-type-per-mode options here, which buried the actual Sea-or-Air
// decision the customer was trying to make under sub-choices they
// hadn't gotten to yet. Reuses the exact same phrases as the welcome
// menu's "Sea Freight Info"/"Air Freight Info" options (already
// proven), which land back on request_type=29/14 and show that mode's
// own box-type menu next.
const FREIGHT_MODE_MENU_ITEMS = [
  { id: 'mode_sea', title: '🚢 Sea Freight', phrase: 'Tell me about Sea Freight' },
  { id: 'mode_air', title: '✈️ Air Freight', phrase: 'Tell me about Air Freight' },
  { id: 'mode_team', title: '👤 Talk to Our Team', phrase: "I'd like to talk to a staff member" }
];

async function sendFreightModeMenu(customer) {

  const bodyText = "🚢✈️ Which would you like to go with?";

  const summary =
    bodyText +
    "\n\n[Menu: " +
    FREIGHT_MODE_MENU_ITEMS.map(item => item.title).join(' / ') +
    ']';

  const outgoing = await saveMessage({
    customerId: customer._id,
    senderType: 'CHATBOT',
    content: summary,
    isRead: true,
    replyToMessageId: null,
    whatsappStatus: null
  });

  try {
    await sendWhatsAppInteractiveList(
      customer.phoneNumber,
      outgoing._id.toString(),
      {
        headerText: 'Sea vs Air',
        bodyText,
        buttonLabel: 'Choose an Option',
        sectionTitle: 'Freight Options',
        items: FREIGHT_MODE_MENU_ITEMS
      }
    );

    outgoing.whatsappStatus = 'SENT';

  } catch (err) {
    console.error(
      'Freight mode menu send failed:',
      err.response?.data ?? err.message
    );

    outgoing.whatsappStatus = 'FAILED';
  }

  await messages().updateOne(
    { _id: outgoing._id },
    { $set: { whatsappStatus: outgoing.whatsappStatus } }
  );

  await broadcastMessageCreated(customer, outgoing);
}

// Two entirely different destinations (and pricing models) run through
// this one bot — shown whenever a generic "I want to send something"
// intent (request_type=16) doesn't already make it clear which one,
// so the reply that follows (promo video for Sri Lanka, or a plain
// intro for India) is actually the right one.
const COUNTRY_MENU_ITEMS = [
  { id: 'country_sri_lanka', title: '🇱🇰 Sri Lanka', phrase: "I'm shipping to Sri Lanka" },
  { id: 'country_india', title: '🇮🇳 India', phrase: "I'm shipping to India" }
];

async function sendCountryMenu(customer, bodyText) {

  const summary =
    bodyText +
    "\n\n[Menu: " +
    COUNTRY_MENU_ITEMS.map(item => item.title).join(' / ') +
    ']';

  const outgoing = await saveMessage({
    customerId: customer._id,
    senderType: 'CHATBOT',
    content: summary,
    isRead: true,
    replyToMessageId: null,
    whatsappStatus: null
  });

  try {
    await sendWhatsAppInteractiveList(
      customer.phoneNumber,
      outgoing._id.toString(),
      {
        headerText: 'Which Country?',
        bodyText,
        buttonLabel: 'Choose an Option',
        sectionTitle: 'Destination',
        items: COUNTRY_MENU_ITEMS
      }
    );

    outgoing.whatsappStatus = 'SENT';

  } catch (err) {
    console.error(
      'Country menu send failed:',
      err.response?.data ?? err.message
    );

    outgoing.whatsappStatus = 'FAILED';
  }

  await messages().updateOne(
    { _id: outgoing._id },
    { $set: { whatsappStatus: outgoing.whatsappStatus } }
  );

  await broadcastMessageCreated(customer, outgoing);
}

// Shown whenever the pricing tool needs to know pickup vs. delivery
// before it can quote a price (request_type=1's various box-type
// paths all ask this same question when $is_pickup and $delivery_tier
// are both unknown) — see the SHOW_PICKUP_DELIVERY_MENU COMMAND
// handling below. Door Delivery still needs a destination afterwards,
// same as if the customer had typed "door delivery" — this tap just
// saves them typing it out.
const PICKUP_DELIVERY_MENU_ITEMS = [
  { id: 'delivery_pickup', title: '🏭 Wattala Pickup', phrase: "I'd like to collect this from your Wattala warehouse myself" },
  { id: 'delivery_door', title: '🚚 Door Delivery', phrase: "I'd like door delivery" }
];

async function sendPickupDeliveryMenu(customer, bodyText) {

  const summary =
    bodyText +
    "\n\n[Menu: " +
    PICKUP_DELIVERY_MENU_ITEMS.map(item => item.title).join(' / ') +
    ']';

  const outgoing = await saveMessage({
    customerId: customer._id,
    senderType: 'CHATBOT',
    content: summary,
    isRead: true,
    replyToMessageId: null,
    whatsappStatus: null
  });

  try {
    await sendWhatsAppInteractiveList(
      customer.phoneNumber,
      outgoing._id.toString(),
      {
        headerText: 'Pickup or Delivery',
        bodyText,
        buttonLabel: 'Choose an Option',
        sectionTitle: 'Collection Options',
        items: PICKUP_DELIVERY_MENU_ITEMS
      }
    );

    outgoing.whatsappStatus = 'SENT';

  } catch (err) {
    console.error(
      'Pickup/delivery menu send failed:',
      err.response?.data ?? err.message
    );

    outgoing.whatsappStatus = 'FAILED';
  }

  await messages().updateOne(
    { _id: outgoing._id },
    { $set: { whatsappStatus: outgoing.whatsappStatus } }
  );

  await broadcastMessageCreated(customer, outgoing);
}

// Same pattern as PICKUP_DELIVERY_MENU_ITEMS above, but for India
// orders — India's pickup point is our Seven Hills warehouse, not
// Wattala (that's Sri Lanka-only), so this needs its own wording
// rather than reusing the Sri Lanka menu.
const PICKUP_DELIVERY_MENU_ITEMS_INDIA = [
  { id: 'delivery_pickup_india', title: '🏭 Seven Hills Pickup', phrase: "I'd like to collect this from your Seven Hills warehouse myself" },
  { id: 'delivery_door_india', title: '🚚 Door Delivery', phrase: "I'd like door delivery" }
];

async function sendPickupDeliveryMenuIndia(customer, bodyText) {

  const summary =
    bodyText +
    "\n\n[Menu: " +
    PICKUP_DELIVERY_MENU_ITEMS_INDIA.map(item => item.title).join(' / ') +
    ']';

  const outgoing = await saveMessage({
    customerId: customer._id,
    senderType: 'CHATBOT',
    content: summary,
    isRead: true,
    replyToMessageId: null,
    whatsappStatus: null
  });

  try {
    await sendWhatsAppInteractiveList(
      customer.phoneNumber,
      outgoing._id.toString(),
      {
        headerText: 'Pickup or Delivery',
        bodyText,
        buttonLabel: 'Choose an Option',
        sectionTitle: 'Collection Options',
        items: PICKUP_DELIVERY_MENU_ITEMS_INDIA
      }
    );

    outgoing.whatsappStatus = 'SENT';

  } catch (err) {
    console.error(
      'India pickup/delivery menu send failed:',
      err.response?.data ?? err.message
    );

    outgoing.whatsappStatus = 'FAILED';
  }

  await messages().updateOne(
    { _id: outgoing._id },
    { $set: { whatsappStatus: outgoing.whatsappStatus } }
  );

  await broadcastMessageCreated(customer, outgoing);
}


// ============================================================
// WEBSITE CHAT WIDGET (transcosydney.com.au)
// ============================================================
// Fully additive — see webChatRoutes.js. Does not touch, call, or
// share state with anything on the WhatsApp path. Wired up down here
// (rather than right after the webhook routes above) because it needs
// the menu item arrays declared above — WELCOME_MENU_ITEMS through
// FREIGHT_MODE_MENU_ITEMS — passed straight through so the website
// widget can offer the exact same tappable options WhatsApp does,
// instead of silently dropping every menu marker as plain text.

// TEMPORARY: transco-widget-test.transcocargo.workers.dev added
// alongside the real site so the widget can be tested end-to-end (real
// replies, not just CORS-blocked ones) before it's pasted into
// Hostinger — see the throwaway Cloudflare Worker set up for this.
// Remove this second origin once Hostinger testing is done; the real
// site's origin below stays permanently.
const WEB_CHAT_ALLOWED_ORIGINS = [
  'https://transcosydney.com.au',
  'https://transco-widget-test.transcocargo.workers.dev'
];

app.use((req, res, next) => {
  if (req.path.startsWith('/api/web-chat')) {
    const origin = req.headers.origin;
    if (WEB_CHAT_ALLOWED_ORIGINS.includes(origin)) {
      res.header('Access-Control-Allow-Origin', origin);
    }
    res.header('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
  }
  next();
});

// ============================================================
// MY TRANSCO (customer portal)
// ============================================================
//
// Customer-scoped data access lives in customerTools.js (shared with the
// signed-in web chat below); the HTTP surface is portalRoutes.js.

const customerTools = createCustomerTools({
  getSydneyNow,
  resolvedDateString,
  lookupPebl,
  broadcast,
  sendBookingEmail,
  sendStaffBookingWhatsApp,
  createCalendarEvent
});

// Conversations: website visitors who sent one message (e.g. "Hi" or a
// quick-question button) and never replied within an hour are archived,
// so real enquiries stand out. Only chats never archived/unarchived by
// staff ('inbox.archived' unset), so an unarchive always sticks. A new
// message brings them back (broadcastMessageCreated).
const SILENT_VISITOR_MS = 60 * 60 * 1000;

async function archiveSilentVisitors() {
  const candidates = await customers().find({
    channel: 'website',
    linkedCustomerId: { $exists: false },
    'inbox.archived': { $exists: false },
    mode: { $ne: 'HUMAN' },
    needsAttention: { $ne: true },
    $or: [{ createdAt: { $lt: new Date(Date.now() - SILENT_VISITOR_MS) } }, { createdAt: { $exists: false } }]
  }, { projection: { _id: 1 } }).limit(500).toArray();
  if (!candidates.length) return;

  const ids = candidates.map(c => c._id);
  const [counts, recent] = await Promise.all([
    messages().aggregate([
      { $match: { customerId: { $in: ids }, senderType: 'CUSTOMER' } },
      { $group: { _id: '$customerId', n: { $sum: 1 } } }
    ]).toArray(),
    messages().distinct('customerId', { customerId: { $in: ids }, createdAt: { $gte: new Date(Date.now() - SILENT_VISITOR_MS) } })
  ]);
  const talked = new Set(counts.filter(c => c.n > 1).map(c => String(c._id)));
  const active = new Set(recent.map(String));
  const silent = ids.filter(id => !talked.has(String(id)) && !active.has(String(id)));
  if (!silent.length) return;

  await customers().updateMany({ _id: { $in: silent } }, { $set: { 'inbox.archived': true, 'inbox.autoArchived': true } });
  const docs = await customers().find({ _id: { $in: silent } }, { projection: { inbox: 1 } }).toArray();
  for (const d of docs) broadcast('customer.inbox_changed', { customerId: d._id, inbox: d.inbox });
}

setInterval(() => {
  archiveSilentVisitors().catch(err => console.error('[inbox] auto-archive failed:', err.message));
}, 10 * 60 * 1000).unref();

// Privacy retention: remove Passport/NIC numbers from records older than
// ID_RETENTION_YEARS (off until it's set — the period is still to be
// confirmed). Checked once an hour after start-up, then daily.
const ID_RETENTION_YEARS = Number(process.env.ID_RETENTION_YEARS);
if (Number.isFinite(ID_RETENTION_YEARS) && ID_RETENTION_YEARS >= 1) {
  const purge = () => customerTools.purgeOldIdNumbers(ID_RETENTION_YEARS)
    .then(r => { if (r.senders || r.receivers || r.savedReceivers) console.log('[privacy] removed old Passport/NIC numbers', r); })
    .catch(err => console.error('[privacy] retention run failed:', err.message));
  setTimeout(() => { purge(); setInterval(purge, 24 * 60 * 60 * 1000).unref(); }, 60 * 60 * 1000).unref();
}

// Sign-in codes go out over WhatsApp — the channel every Transco
// customer already uses. Outside WhatsApp's 24-hour customer-service
// window a business may only start a conversation with an approved
// template, so production needs an AUTHENTICATION template (Meta
// Business Manager) whose name is set in WHATSAPP_OTP_TEMPLATE. Without
// it, a plain text message is attempted — which WhatsApp only delivers
// to someone who has messaged us in the last 24 hours. Returns false
// (never throws) so the route can tell the customer honestly.
const { WHATSAPP_OTP_TEMPLATE, WHATSAPP_OTP_TEMPLATE_LANG = 'en' } = process.env;

async function sendOtpMessage(phoneNumber, code) {
  if (!WHATSAPP_TOKEN || !PHONE_NUMBER_ID) {
    console.warn('WhatsApp is not configured — cannot send a My Transco sign-in code.');
    return false;
  }
  try {
    if (WHATSAPP_OTP_TEMPLATE) {
      await axios.post(
        `${WHATSAPP_API_BASE_URL}/${PHONE_NUMBER_ID}/messages`,
        {
          messaging_product: 'whatsapp',
          to: phoneNumber,
          type: 'template',
          template: {
            name: WHATSAPP_OTP_TEMPLATE,
            language: { code: WHATSAPP_OTP_TEMPLATE_LANG },
            components: [
              { type: 'body', parameters: [{ type: 'text', text: code }] },
              { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] }
            ]
          }
        },
        { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' } }
      );
    } else {
      await sendWhatsAppMessage(
        phoneNumber,
        `${code} is your My Transco sign-in code. It expires in 10 minutes. Never share this code — Transco staff will never ask you for it.`
      );
    }
    return true;
  } catch (err) {
    console.error('My Transco sign-in code send failed:', err.response?.data ?? err.message);
    return false;
  }
}

const createPortalRouter = require('./portalRoutes');
app.use('/api/portal', createPortalRouter({
  customerAuth,
  tools: customerTools,
  sendOtpMessage,
  sendCustomerEmail,
  hashPassword,
  verifyPassword
}));

// Staff sets (or resets) a customer's My Transco password — for a
// forgotten password, or a known customer who can't receive a WhatsApp
// code. Staff confirm who they're talking to first (e.g. they called in
// from that number), so this also marks the number as proven, which
// connects the customer's full history. Every existing session for the
// account is signed out.
app.post('/api/customers/:customerId/portal-password', async (req, res) => {
  try {
    const { customerId } = req.params;
    if (!ObjectId.isValid(customerId)) {
      return res.status(400).json({ error: 'Invalid customer id' });
    }
    const password = (req.body || {}).password;
    if (typeof password !== 'string' || password.length < 8 || password.length > 200) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }
    const customer = await customers().findOne({ _id: new ObjectId(customerId) });
    if (!customer || customer.channel === 'website') {
      return res.status(404).json({ error: 'Customer not found' });
    }
    const now = new Date();
    const updated = await customers().findOneAndUpdate(
      { _id: customer._id },
      {
        $set: {
          passwordHash: hashPassword(password),
          passwordUpdatedAt: now,
          passwordSetByStaff: req.user.email || true,
          phoneVerified: true,
          phoneVerifiedAt: now,
          portalLoginFailures: 0,
          ...(customer.portalJoinedAt ? {} : { portalJoinedAt: now, acquisitionSource: 'staff' })
        },
        $unset: { portalLockedUntil: '' },
        $inc: { portalTokenVersion: 1 },
        $addToSet: { sources: 'portal' }
      },
      { returnDocument: 'after' }
    );
    const customerCode = await customerTools.ensureCustomerCode(updated);
    res.json({ success: true, customerCode, phoneNumber: updated.phoneNumber });
  } catch (err) {
    console.error('Error setting portal password:', err.message);
    res.status(500).json({ error: 'Failed to set password' });
  }
});

// Staff view of My Transco accounts (CRM → My Transco). Behind the normal
// staff auth — '/my-transco' is not in PUBLIC_API_PREFIXES.
const createStaffPortalRouter = require('./staffPortalRoutes');
app.use('/api/my-transco', createStaffPortalRouter({ tools: customerTools }));
// Costing → Receipt: preview, then email it (receiptRoutes.js).
app.use('/api/my-transco', require('./receiptRoutes')({ broadcast }));

// Shipping calendar: public read for the website, staff management in the console.
// Admins get a Task board task when the last date is 2 weeks away (calendarAlerts.js).
const calendarAlerts = require('./calendarAlerts').createCalendarAlerts({ broadcast, getSydneyNow, adminEmails: ADMIN_EMAILS });
const recheckCalendar = calendarAlerts.start();
const scheduleRouters = require('./scheduleRoutes')({ getSydneyNow, onChange: recheckCalendar });
app.use('/api/public', scheduleRouters.publicRouter);
app.use('/api/schedule', scheduleRouters.staffRouter);

// Staff tasks (taskRoutes.js): every staff login, whatever its page access.
app.use('/api/tasks', require('./taskRoutes')({ broadcast, isStaffAdmin, canDeleteChats }));
// My Transco login links for customers who find sign-up hard (loginLinkRoutes.js).
app.use('/api/login-links', require('./loginLinkRoutes')({ tools: customerTools }));
// Emails to customers from Gmail / Outlook (emailRoutes.js).
const emailRouters = require('./emailRoutes')({ isStaffAdmin, broadcast });
app.use('/api/emails', emailRouters.router);
app.use('/api/email-oauth', emailRouters.oauthRouter);
// Conversations → ✨ AI (a reply, or a staff-only calculation) — under
// /messages so it goes with the Conversations page's access.
app.use('/api/messages/ai-assist', emailRouters.assistRouter);
// Both chat channels answer schedule questions from those same dates.
const scheduleAnswerer = require('./scheduleAnswer')({ getSydneyNow });

// One email through Resend (same account as the booking emails).
// Resolves false when email isn't set up; throws if Resend refuses it.
async function sendEmail({ to, subject, html, attachments }) {
  if (!RESEND_API_KEY || !to) return false;
  await axios.post(
    'https://api.resend.com/emails',
    { from: 'Transco Cargo Sydney <onboarding@resend.dev>', to, subject, html, ...(attachments && attachments.length ? { attachments } : {}) },
    { headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' } }
  );
  return true;
}

// Walk-in drop-offs: the customer fills the declaration on their phone
// (public), staff finalise it at the counter (behind staff auth).
const walkInRouters = require('./walkInRoutes')({
  tools: customerTools,
  assignBl: assignBlToBooking,
  getSydneyNow,
  broadcast,
  withoutSignInSecrets,
  sendEmail,
  staffEmail: STAFF_NOTIFICATION_EMAIL,
  hashPassword
});
app.use('/api/public', walkInRouters.publicRouter);
app.use('/api/walk-ins', walkInRouters.staffRouter);

// Website notices: /api/public/notices (the website banner) and the
// console's Notices page (/api/notices, staff only).
const noticeRouters = notices.createNoticeRouters();
app.use('/api/public', noticeRouters.publicRouter);
app.use('/api/notices', noticeRouters.staffRouter);

// Agent knowledge: /api/public/agent-knowledge (read by the Flowise tool
// before every reply) and the console's Agent Transco page.
const agentKnowledgeRouters = require('./agentKnowledge').createAgentKnowledgeRouters();
app.use('/api/public', agentKnowledgeRouters.publicRouter);
app.use('/api/agent-knowledge', agentKnowledgeRouters.staffRouter);

// Company details (console → Settings → Company). Everyone sees them;
// only an admin saves.
app.use('/api/company', require('./company').createCompanyRouter({ isStaffAdmin }));

// Ask AI (console): staff type a customer's question (e.g. from a phone
// call) and get the same answer the bot gives customers — the same
// Flowise chatflow and price calculator. Nothing is saved to any
// customer; Flowise remembers the chat by the page's session id.
app.post('/api/ask-ai', async (req, res) => {
  const question = typeof req.body?.question === 'string' ? req.body.question.trim().slice(0, 2000) : '';
  if (!question) return res.status(400).json({ error: 'Type a question first.' });
  const session = typeof req.body?.sessionId === 'string' && /^[a-z0-9-]{6,40}$/i.test(req.body.sessionId) ? req.body.sessionId : 'default';
  try {
    const reply = await getFlowiseReply(question, `staff-ask-${req.user.sub}-${session}`);
    if (!reply) return res.status(502).json({ error: 'The AI could not answer just now. Please try again.' });
    let unsure = reply.includes('[[HANDOFF]]');
    let text = reply.replace(/\[\[[A-Z_]+[^\]]*\]\]/g, '').replace(/\n{3,}/g, '\n\n').trim();
    if (text) {
      text = await require('./askAiThreads').checkReply(text, question, '');
      // A hand-off the check answered from the facts isn't "unsure" any more.
      if (unsure && !/team|connect you|get back to you|check with/i.test(text)) unsure = false;
    }
    // A bare hand-off is the customer line "👍 … passed it to our team".
    res.json({
      reply: unsure && (!text || text.startsWith('👍')) ? "The AI isn't sure about this one — please check with the office." : text,
      unsure
    });
  } catch (err) {
    console.error('Ask AI failed:', err.message);
    res.status(500).json({ error: 'The AI could not answer just now. Please try again.' });
  }
});

// Ask AI voice note: staff download a customer's voice note from the
// office WhatsApp Web and get back what was said, heard the same way as a
// bot voice note (voiceHear.js). Only the words come back — staff check
// them, then ask the AI as usual. Nothing is saved.
const ASK_AI_VOICE_MAX_BYTES = 6 * 1024 * 1024;
app.post('/api/ask-ai/hear', async (req, res) => {
  const voice = req.body?.voice;
  const mimeType = typeof voice?.mimeType === 'string' ? voice.mimeType.toLowerCase() : '';
  const data = typeof voice?.data === 'string' ? Buffer.from(voice.data, 'base64') : null;
  if (!/^audio\/(webm|ogg|mp4|x-m4a|aac|mpeg|wav)(;.*)?$/.test(mimeType)) {
    return res.status(400).json({ error: 'That file is not a voice note. Pick the file you downloaded from WhatsApp.' });
  }
  if (!data || !data.length || data.length > ASK_AI_VOICE_MAX_BYTES) {
    return res.status(400).json({ error: 'That voice note is too long. Please listen and type it instead.' });
  }
  try {
    res.json(await hearAudio({ data, mimeType }));
  } catch (err) {
    console.error('Ask AI voice failed:', err.message);
    res.status(500).json({ error: 'Could not listen to the voice note just now. Please try again.' });
  }
});

// Ask AI photo: a customer's picture from the office WhatsApp Web (or a
// screenshot) → a short description of what's in it, put in the box for
// staff to check, then asked as usual. The bot can't see pictures, so the
// words carry it. Nothing is saved.
const ASK_AI_PHOTO_MAX_BYTES = 8 * 1024 * 1024;
app.post('/api/ask-ai/see', async (req, res) => {
  const photo = req.body?.photo;
  const mimeType = typeof photo?.mimeType === 'string' ? photo.mimeType.toLowerCase() : '';
  const data = typeof photo?.data === 'string' ? Buffer.from(photo.data, 'base64') : null;
  if (!/^image\/(jpeg|png|webp|heic|heif)$/.test(mimeType)) {
    return res.status(400).json({ error: 'That file is not a picture. Pick a JPG or PNG photo.' });
  }
  if (!data || !data.length || data.length > ASK_AI_PHOTO_MAX_BYTES) {
    return res.status(400).json({ error: 'That picture is too big. Please pick a smaller one.' });
  }
  if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: 'Photo reading is not set up.' });
  try {
    const text = String(await require('./agentAnswer').callGemini(
      'A customer of a cargo company (Transco Cargo Sydney: boxes and items shipped Australia → Sri Lanka/India) sent this picture on WhatsApp. ' +
      'Describe it for the staff member who will ask the price bot about it. One or two short plain lines in English: what the items are, how many, ' +
      'rough size if you can tell (say "about"), and anything that matters for shipping (fragile, liquid, battery, used/new, packed or not). ' +
      'If it is a screenshot or document, write out the words that matter (sizes, weights, addresses, prices, questions). ' +
      'Never guess brands or numbers you cannot see. If you cannot tell what it is, say so. Return only the description.',
      'What is in this picture?',
      { data, mimeType }
    ) || '').trim();
    if (!text) return res.status(502).json({ error: 'Could not read the picture just now. Please describe it instead.' });
    res.json({ text: `[Photo: ${text.replace(/\s*\n+\s*/g, ' ')}]` });
  } catch (err) {
    console.error('Ask AI photo failed:', err.response?.status || '', err.message);
    res.status(500).json({ error: 'Could not read the picture just now. Please try again.' });
  }
});

// Push notifications (pushNotify.js): staff get new bookings and their
// tasks, My Transco customers get staff messages. Booking pop-ups ride on
// the booking.created event every booking path already sends.
const pushNotify = require('./pushNotify');
app.use('/api/push', pushNotify.createPushRouter({ isStaffAdmin }));
require('./websocket').onBroadcast((type, payload) => {
  if (type === 'booking.created') pushNotify.notifyBooking(payload);
});

// Ask AI customer threads: one saved chat per office-WhatsApp customer,
// so the AI's suggested replies remember that customer's earlier messages.
app.use('/api/ask-ai/threads', require('./askAiThreads').createAskAiThreadsRouter({
  getFlowiseReply,
  normalizePhoneNumber,
  onCustomerAdded: customer => broadcast('customer.contact_updated', { customerId: customer._id, customer: withoutSignInSecrets(customer) })
}));

// Prices & promotions: /api/public/prices (read by the Flowise tool's
// calculator) and the console's Prices & Promotions page (admins edit).
const priceRouters = require('./prices').createPriceRouters();
app.use('/api/public', priceRouters.publicRouter);
app.use('/api/prices', priceRouters.staffRouter);

// Customer photos from chat — staff-only, deleted after 90 days.
app.use('/api/messages', customerPhotos.router());
customerPhotos.startCleanup();
app.use('/api/forms', walkInRouters.formsRouter);

const createWebChatRouter = require('./webChatRoutes');
app.use('/api/web-chat', createWebChatRouter({
  getFlowiseReply,
  saveMessage,
  markNeedsAttention,
  broadcastMessageCreated,
  broadcast,
  sendBookingEmail,
  sendStaffBookingWhatsApp,
  createCalendarEvent,
  MEDIA_BASE_URL,
  isWebsitePausedOn,
  getPauseMessage,
  WELCOME_MENU_ITEMS,
  BOX_TYPE_MENU_ITEMS,
  QUANTITY_MENU_ITEMS,
  AIR_FREIGHT_MENU_ITEMS,
  SEA_FREIGHT_MENU_ITEMS,
  FREIGHT_MODE_MENU_ITEMS,
  PICKUP_DELIVERY_MENU_ITEMS,
  PICKUP_DELIVERY_MENU_ITEMS_INDIA,
  COUNTRY_MENU_ITEMS,
  customerAuth,
  customerTools,
  answerScheduleQuestion: scheduleAnswerer.answerScheduleQuestion
}));


// ============================================================
// WHATSAPP VIDEO
// ============================================================

async function sendWhatsAppVideo(
  to,
  bizOpaqueCallbackData
) {

  if (!MEDIA_BASE_URL) {

    throw new Error(
      'MEDIA_BASE_URL is not configured in .env'
    );
  }


  const videoUrl =
    `${MEDIA_BASE_URL}/media/BOX_Promo_video.mp4`;


  console.log(
    'Sending box video:',
    videoUrl
  );


  const payload = {

    messaging_product: 'whatsapp',

    to: to,

    type: 'video',

    video: {
      link: videoUrl
    }

  };


  if (bizOpaqueCallbackData) {

    payload.biz_opaque_callback_data =
      bizOpaqueCallbackData;
  }


  await axios.post(

    `${WHATSAPP_API_BASE_URL}/${PHONE_NUMBER_ID}/messages`,

    payload,

    {
      headers: {

        Authorization:
          `Bearer ${WHATSAPP_TOKEN}`,

        'Content-Type':
          'application/json'

      }
    }

  );
}


// ============================================================
// WHATSAPP IMAGE / FLYER
// ============================================================

async function sendWhatsAppImage(
  to,
  bizOpaqueCallbackData
) {

  if (!MEDIA_BASE_URL) {

    throw new Error(
      'MEDIA_BASE_URL is not configured in .env'
    );
  }


  const imageUrl =
    `${MEDIA_BASE_URL}/media/Box_Flyer.jpg`;


  console.log(
    'Sending box flyer:',
    imageUrl
  );


  const payload = {

    messaging_product: 'whatsapp',

    to: to,

    type: 'image',

    image: {
      link: imageUrl
    }

  };


  if (bizOpaqueCallbackData) {

    payload.biz_opaque_callback_data =
      bizOpaqueCallbackData;
  }


  await axios.post(

    `${WHATSAPP_API_BASE_URL}/${PHONE_NUMBER_ID}/messages`,

    payload,

    {
      headers: {

        Authorization:
          `Bearer ${WHATSAPP_TOKEN}`,

        'Content-Type':
          'application/json'

      }
    }

  );
}


// ============================================================
// WHATSAPP MEDIA (generic — staff-sent attachments)
// ============================================================
//
// Same `type` + `{link}` pattern as sendWhatsAppVideo/sendWhatsAppImage
// above, generalized to whatever media type/URL a staff attachment
// upload resolves to, instead of the two fixed promo assets those
// functions always send.

async function sendWhatsAppMedia(to, mediaType, mediaUrl, caption, bizOpaqueCallbackData, originalFilename) {

  const mediaObject = { link: mediaUrl };
  if (caption) mediaObject.caption = caption;
  // Documents show a filename in WhatsApp's UI — without one it just
  // shows the random storage name, which means nothing to the customer.
  if (mediaType === 'document' && originalFilename) mediaObject.filename = originalFilename;

  const payload = {
    messaging_product: 'whatsapp',
    to: to,
    type: mediaType,
    [mediaType]: mediaObject
  };

  if (bizOpaqueCallbackData) {
    payload.biz_opaque_callback_data = bizOpaqueCallbackData;
  }

  await axios.post(
    `${WHATSAPP_API_BASE_URL}/${PHONE_NUMBER_ID}/messages`,
    payload,
    {
      headers: {
        Authorization: `Bearer ${WHATSAPP_TOKEN}`,
        'Content-Type': 'application/json'
      }
    }
  );
}

// Maps an uploaded file's mimetype to the WhatsApp message type it needs
// to be sent as — anything not recognized as image/video/audio falls
// back to 'document', which WhatsApp accepts for nearly any file type.
function whatsAppMediaTypeFor(mimetype) {
  if (mimetype.startsWith('image/')) return 'image';
  if (mimetype.startsWith('video/')) return 'video';
  if (mimetype.startsWith('audio/')) return 'audio';
  return 'document';
}


// ============================================================
// VOICE MESSAGE TRANSCRIPTION
// ============================================================
//
// WhatsApp voice notes arrive as message.type === 'audio', with no
// text.body at all. This resolves the media id to a temporary download
// URL, downloads the audio (both steps need the WhatsApp token), then
// sends it to Groq's (OpenAI-compatible) Whisper API for transcription.
// The result feeds straight into the normal getFlowiseReply() text
// flow, so language detection, request routing, everything downstream
// just works unchanged — Whisper auto-detects the spoken language.

const CANT_VIEW_FILES_REPLY =
  "📸 Thanks for sending that — I can't view this just yet, but if you describe what it is and what you'd like to know, I can help right away!";

// A customer's photo, for the bot to look at (agentAnswer.js). WhatsApp
// photos are at most 5MB.
async function downloadWhatsAppMedia(mediaId) {
  const mediaInfo = await axios.get(
    `${WHATSAPP_API_BASE_URL}/${mediaId}`,
    { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` }, timeout: 15000 }
  );
  const file = await axios.get(
    mediaInfo.data.url,
    { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` }, responseType: 'arraybuffer', timeout: 20000, maxContentLength: 6 * 1024 * 1024 }
  );
  return { data: Buffer.from(file.data), mimeType: mediaInfo.data.mime_type || 'image/jpeg' };
}

// A WhatsApp voice note → { text, unsure, audio }. The audio is returned
// so staff can play the original. Hearing is in voiceHear.js (shared with
// the website 🎤 button).
async function transcribeWhatsAppAudio(mediaId) {

  const mediaInfo = await axios.get(
    `${WHATSAPP_API_BASE_URL}/${mediaId}`,
    { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` }, timeout: 15000 }
  );
  const audioResponse = await axios.get(
    mediaInfo.data.url,
    { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` }, responseType: 'arraybuffer', timeout: 30000, maxContentLength: 16 * 1024 * 1024 }
  );
  const audio = { data: Buffer.from(audioResponse.data), mimeType: mediaInfo.data.mime_type || 'audio/ogg' };

  return { ...(await hearAudio(audio)), audio };
}


// ============================================================
// WHATSAPP STATUS
// ============================================================

const WHATSAPP_STATUS_MAP = {

  sent: 'SENT',

  delivered: 'DELIVERED',

  read: 'READ',

  failed: 'FAILED'

};


// ============================================================
// HANDLE WHATSAPP STATUS
// ============================================================

async function handleStatusUpdate(
  status
) {

  const mapped =
    WHATSAPP_STATUS_MAP[
      status.status
    ];


  if (!mapped) {
    return;
  }

  // Turns WhatsApp's raw error code into a plain-English reason staff
  // can actually act on, instead of just a red "failed" icon with no
  // explanation. Code 131047 is specifically the 24-hour messaging
  // window — by far the most common, and most confusing, failure
  // staff will hit when replying to a conversation that's gone quiet.
  let failureReason = null;

  if (status.status === 'failed' && status.errors?.length) {
    const firstError = status.errors[0];

    console.error(
      `WhatsApp delivery failed for ${status.recipient_id} (wamid ${status.id}):`,
      JSON.stringify(status.errors)
    );

    failureReason = firstError.code === 131047
      ? "This customer hasn't messaged in over 24 hours, so WhatsApp won't deliver a new message until they write in again."
      : (firstError.title || 'WhatsApp could not deliver this message.');
  }


  const correlationId =
    status.biz_opaque_callback_data;


  if (
    !correlationId ||
    !ObjectId.isValid(
      correlationId
    )
  ) {

    console.warn(
      `Received WhatsApp status "${status.status}" with no correlatable message id (wamid ${status.id})`
    );

    return;
  }


  const setFields = { whatsappStatus: mapped };
  if (failureReason) setFields.failureReason = failureReason;

  const updated =
    await messages().findOneAndUpdate(

      {
        _id:
          new ObjectId(
            correlationId
          )
      },

      {
        $set: setFields
      },

      {
        returnDocument: 'after'
      }

    );


  if (!updated) {
    return;
  }


  broadcast(
    'message.status_changed',
    {
      messageId: updated._id,
      customerId: updated.customerId,
      whatsappStatus:
        updated.whatsappStatus,
      failureReason:
        updated.failureReason ?? null
    }
  );
}


// ============================================================
// START SERVER
// ============================================================

const httpServer =
  http.createServer(app);


initWebSocketServer(
  httpServer,
  { verifySession }
);

// On start: the month in each shipment's label ("60-NOV") is its cut-off
// month (see cutoffMonth) — fixes shipments made before their date was known.
//  - with a proper "Leaves Sydney" date: that date's month;
//  - without one: the next calendar cut-off on or after the day it was made,
//    but only for shipments made since the last cut-off passed (older
//    shipments without a date, e.g. imported 56, are left as they are).
// Only the label's month changes; never blocks start.
async function syncShipmentLabelMonths() {
  try {
    const today = sydneyDay();
    const last = await getDb().collection('shippingSchedule').find({ cutoff: { $lt: today } }).sort({ cutoff: -1 }).limit(1).toArray();
    const lastCutoff = last.length ? String(last[0].cutoff) : today;
    const rows = await consolidations().find({}, { projection: { batchNumber: 1, label: 1, createdAt: 1, 'dates.sydneyCalendarEtd': 1 } }).toArray();
    for (const r of rows) {
      const etd = r.dates && r.dates.sydneyCalendarEtd;
      const hasDate = typeof etd === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(etd);
      const made = r.createdAt ? sydneyDay(new Date(r.createdAt)) : null;
      if (!hasDate && (!made || made <= lastCutoff)) continue;
      const month = await cutoffMonth(hasDate ? etd : null, made);
      if (!month) continue;
      const label = `${r.batchNumber}-${month}`;
      if (label === r.label) continue;
      await consolidations().updateOne({ _id: r._id }, { $set: { label } });
      console.log(`Shipment ${r.batchNumber}: label ${r.label} → ${label} (cut-off month)`);
    }
  } catch (err) {
    console.error('Shipment label sync failed:', err.message);
  }
}


connectToDatabase(
  MONGODB_URI,
  process.env.MONGODB_DB_NAME
)

  .then(() => seedStaffUser())

  .then(() => syncShipmentLabelMonths())

  .then(() => {

    httpServer.listen(
      PORT,
      () => {

        console.log(
          `Agent Transco bridge running on port ${PORT}`
        );

        console.log(
          `Media folder available at /media`
        );

        if (MEDIA_BASE_URL) {

          console.log(
            `Media public URL: ${MEDIA_BASE_URL}/media/`
          );

        } else {

          console.warn(
            'WARNING: MEDIA_BASE_URL is not configured.'
          );
        }

      }
    );

  });