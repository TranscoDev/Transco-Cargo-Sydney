// Agent knowledge (console → Agent Transco): the business details and
// information sections the chat bot uses, edited by staff instead of in
// the Flowise prompt/tool.
//
// - details: contacts, addresses, links, payment. The bot's ready-made
//   replies (English, Sinhala, Tamil) have the defaults below written in;
//   when staff change one, the bot swaps it into every reply.
// - sections: information in plain words. The bot answers questions it
//   has no ready-made reply for from these, in the customer's language,
//   and hands the chat to staff when the answer isn't here.
//
// Prices, zones and shipping dates are NOT here: prices are worked out by
// the bot's calculator, dates come from the shipping calendar.
//
// Every save keeps the previous version (agentKnowledgeHistory) so a
// mistake can be undone. Payment details can be changed by admins only.

const express = require('express');
const { ObjectId } = require('mongodb');
const { getDb } = require('./db');

const DOC_ID = 'current';
const MAX_DETAIL = 200;
const MAX_SECTION = 4000;
const HISTORY_KEEP = 50;

// The defaults are exactly what the bot's replies say today (first variant
// in the Flowise tool's KNOWLEDGE_SWAPS) — change both together.
const DETAILS = [
  { key: 'warehouse_address', group: 'Sydney warehouse', label: 'Warehouse address', default: 'Unit 1, No 79 Station Road, Seven Hills NSW 2147' },
  { key: 'warehouse_map', group: 'Sydney warehouse', label: 'Warehouse map link', default: 'https://maps.app.goo.gl/HzSHFnTAfMU89JLh6' },
  { key: 'office_phone', group: 'Sydney contacts', label: 'Transco #1 phone (office)', default: '0434 842 023' },
  { key: 'pickup_name', group: 'Sydney contacts', label: 'Pickup & appointments — name', default: 'Sajith' },
  { key: 'pickup_phone', group: 'Sydney contacts', label: 'Pickup & appointments — phone (Transco #2)', default: '0468 382 023' },
  { key: 'insurance_name', group: 'Sydney contacts', label: 'Insurance — name', default: 'Supun' },
  { key: 'insurance_phone', group: 'Sydney contacts', label: 'Insurance — phone', default: '03 9357 7228' },
  { key: 'insurer_name', group: 'Sydney contacts', label: 'Insurance company (customers get quotes here)', default: 'Midas Insurance Brokers' },
  { key: 'insurer_phone', group: 'Sydney contacts', label: 'Insurance company — phone', default: '1300 664 272' },
  { key: 'insurer_website', group: 'Sydney contacts', label: 'Insurance company — website', default: 'www.midas.net.au' },
  { key: 'insurer_quote_link', group: 'Sydney contacts', label: 'Insurance company — quote form link', default: 'https://www.midas.net.au/insurance-enquiry/' },
  { key: 'home_city', group: 'Sydney warehouse', label: 'Home city (where customers drop off)', default: 'Sydney' },
  { key: 'head_office_phone', group: 'Head office & India', label: 'Melbourne head office / India phone', default: '+61 3 9703 2255' },
  { key: 'head_office_name', group: 'Head office & India', label: 'Personal effects contact — name', default: 'Geeshani Bhagya' },
  { key: 'head_office_email', group: 'Head office & India', label: 'Personal effects contact — email', default: 'peops@transcocargo.com.au' },
  { key: 'head_office_fax', group: 'Head office & India', label: 'Head office fax', default: '+61 3 9790 0677' },
  { key: 'india_name', group: 'Head office & India', label: 'India shipments contact — name', default: 'Kaushika Hemachandra' },
  { key: 'india_email', group: 'Head office & India', label: 'India shipments contact — email', default: 'kaushika@transcocargo.com.au' },
  { key: 'colombo_address', group: 'Colombo warehouse', label: 'Colombo (Wattala) warehouse address', default: '176/2 Alwis Town, Hendala, Wattala' },
  { key: 'colombo_phone_1', group: 'Colombo warehouse', label: 'Colombo phone 1', default: '070 644 0604' },
  { key: 'colombo_phone_2', group: 'Colombo warehouse', label: 'Colombo phone 2', default: '070 644 0601' },
  { key: 'colombo_phone_3', group: 'Colombo warehouse', label: 'Colombo phone 3', default: '011 298 1910' },
  { key: 'colombo_hotline', group: 'Colombo warehouse', label: 'Colombo hotline', default: '+94 70 644 0330' },
  { key: 'tracking_link', group: 'Tracking', label: 'BL tracking website', default: 'https://pebl-tracker.transcocargo.com.au/search-bl/' },
  // "Name, address, Suburb — phone"; "-" = no shop in that slot.
  { key: 'partner_shop_1', group: 'Partner shops (boxes)', label: 'Partner shop 1 — name, address, suburb — phone', default: 'Balajie Groceries, 20 Aurelia St, Toongabbie — 0469 587 525' },
  { key: 'partner_shop_2', group: 'Partner shops (boxes)', label: 'Partner shop 2 (type - for none)', default: 'Hills Mega Mart, 37-39 Boomerang Pl, Seven Hills — 0423 836 324' },
  { key: 'partner_shop_3', group: 'Partner shops (boxes)', label: 'Partner shop 3 (type - for none)', default: 'Kate Food Products, 41 Boomerang Place, Seven Hills — 02 9831 5820' },
  { key: 'payid', group: 'Payment (admin only)', label: 'PayID', default: 'transcosydney@gmail.com', adminOnly: true },
  { key: 'payid_name', group: 'Payment (admin only)', label: 'PayID account name', default: 'JDM CARS PTY LTD', adminOnly: true },
  { key: 'bank_bsb', group: 'Payment (admin only)', label: 'Bank BSB', default: '814282', adminOnly: true },
  { key: 'bank_account', group: 'Payment (admin only)', label: 'Bank account number', default: '51609262', adminOnly: true }
];

// Started from the manager's "Agent Transco" document, with our current
// details where they differ (booking includes the declaration, live dates,
// India, My Transco).
// Website address in the default texts follows PORTAL_SITE_URL (Railway).
// Sections already saved on the Agent Transco page keep their own text.
const SITE = (process.env.PORTAL_SITE_URL || 'https://my.transcosydney.com.au').replace(/\/$/, '');
const SECTIONS = [
  {
    key: 'about', title: 'About us',
    default: 'Transco Cargo Sydney ships personal effects from Sydney, Australia to Sri Lanka (and India) by Sea Freight and Express Air Freight. We give quotes, shipping dates, drop-off and pickup details, packing and customs guidance, and tracking help.\nWebsite: ' + SITE
  },
  {
    key: 'hours', title: 'Drop-off, box collection & home pickup',
    default: 'Drop-off and box collection at the Seven Hills warehouse:\n- Saturday 11am–3pm (no appointment needed)\n- Tuesday to Friday 5pm–6pm, by appointment only\n- Closed Sunday and Monday\nHome pickup (Sydney Metro): weekdays after 5pm and weekends all day. Don\'t quote a pickup fee — the pickup contact confirms it.\nClosures and holidays come from Website notices.'
  },
  {
    key: 'booking', title: 'Booking & declaration',
    default: 'Customers book online at ' + SITE + '/account.html#/book — the shipping declaration is part of the booking (the old website declaration form is no longer used).\nAt the warehouse counter, customers can scan our QR code and fill the drop-off form on their phone; staff help them.\nCustomers can see their bookings, BL number and status in My Transco: ' + SITE + '/account.html'
  },
  {
    key: 'boxes', title: 'Where to get boxes',
    default: 'Sydney (official Transco boxes):\n- Transco warehouse, Seven Hills — Saturdays 11am–3pm\n- Balajie Groceries, 20 Aurelia St, Toongabbie — 0469 587 525\n- Hills Mega Mart, 37-39 Boomerang Pl, Seven Hills — 0423 836 324\n- Kate Food Products, 41 Boomerang Pl, Seven Hills — 02 9831 5820\nInterstate / far away (approved 104L heavy-duty tea chest):\n- Kennards Self Storage "Jumbo Box Heavy Duty" (431 x 406 x 596 mm, 104L) — recommended, stronger\n- Bunnings "104L Heavy Duty Large Tea Chest Box"'
  },
  {
    key: 'packing', title: 'Packing rules',
    default: '- Maximum 30 kg per Tea Chest box.\n- Write the sender details (name, Sydney address, phone) and receiver details (name, Sri Lanka address, phone) clearly and attach them to the outside of each box.\n- All boxes to one receiver go on one Bill of Lading; different receivers are billed separately.\n- Electrical items (TVs, washing machines, fridges, microwaves…) have no door delivery — the receiver collects them from the Wattala warehouse.'
  },
  {
    key: 'customs', title: 'Sri Lanka customs',
    default: '- Sri Lanka Customs charges duty/tax on electrical appliances, vehicle/machinery spare parts, perfumes & cosmetics, and alcohol.\n- Declare all contents in detail. Sender and receiver passport numbers must be on all forms, and names must match the passports exactly.\n- Commercial quantities for resale are not allowed as personal cargo.\n- New clothes: keep the brand labels/tags on, or Customs may tax them as commercial goods.\n- Returning-resident duty-free allowance: more than 1 year in Australia → up to USD 1,000; 6–12 months → up to USD 500.\n- Never give a duty amount — Sri Lanka Customs assesses it, and it is paid to them directly, not through us.\n- Cars: ask for make & model, year, engine CC and fuel type, and location; the team gives the full breakdown.'
  },
  {
    key: 'banned', title: 'Banned & restricted items (air freight)',
    default: 'Not accepted by air:\n- Dangerous goods: hazardous chemicals, flammable liquids, explosives\n- Aerosols and sprays\n- Loose lithium batteries and power banks\n- Cash, negotiable instruments, precious metals and high-value jewellery'
  },
  {
    key: 'tracking', title: 'Tracking',
    default: 'Customers track with their 6-digit BL (Bill of Lading) number on the tracking website. The BL number is on the drop-off receipt. Signed-in My Transco customers also see their BL and status there. India shipments: contact the India team (head office).'
  },
  {
    key: 'handoff', title: 'When to pass to staff',
    default: 'Pass the chat to staff when the answer isn\'t in this information, when the customer is upset, or when they ask for a person. Give everything you do know first, then say what the team will confirm.'
  },
  {
    key: 'faq', title: 'Other questions & answers',
    default: 'Q: I don\'t have a Sri Lankan passport or NIC — I\'m an Australian citizen. What do I put on the declaration?\nA: For the declaration form, please enter your Australian passport number in the passport/NIC field. Please also take the same passport with you when you collect your box in Sri Lanka.'
  }
];

const DETAIL_KEYS = DETAILS.map(d => d.key);
const SECTION_KEYS = SECTIONS.map(s => s.key);

const store = () => getDb().collection('agentKnowledge');
const history = () => getDb().collection('agentKnowledgeHistory');
// Questions & answers (console → Agent Transco → Questions & answers):
// one document each, instead of the old "Other questions & answers"
// text box (section 'faq'), which is moved in here once and then hidden.
const faqs = () => getDb().collection('agentFaqs');
const FAQS_MOVED_ID = 'faqsMoved';
const MAX_Q = 500;
const MAX_A = 2000;

// "Q: …\nA: …" pairs from the old text box.
function parseFaqText(text) {
  const out = [];
  let cur = null;
  for (const line of String(text || '').split('\n')) {
    const q = line.match(/^\s*Q\s*[:.-]\s*(.*)$/i);
    const a = line.match(/^\s*A\s*[:.-]\s*(.*)$/i);
    if (q) { cur = { question: q[1].trim(), answer: '' }; out.push(cur); }
    else if (a && cur) cur.answer = a[1].trim();
    else if (cur && line.trim()) {
      if (cur.answer) cur.answer += '\n' + line.trim(); else cur.question += ' ' + line.trim();
    }
  }
  return out.filter(f => f.question && f.answer);
}

// Moves the old text box's Q&As into the list, once.
async function ensureFaqsMoved() {
  if (await store().findOne({ _id: FAQS_MOVED_ID })) return;
  const old = parseFaqText(sectionText(await current(), SECTIONS.find(s => s.key === 'faq')));
  if (old.length && !(await faqs().countDocuments({}))) {
    const now = new Date();
    await faqs().insertMany(old.map(f => ({ ...f, enabled: true, createdAt: now, updatedAt: now, updatedBy: null })));
  }
  await store().updateOne({ _id: FAQS_MOVED_ID }, { $set: { movedAt: new Date() } }, { upsert: true });
}

async function faqList() {
  await ensureFaqsMoved();
  return faqs().find({}).sort({ createdAt: -1 }).toArray();
}

const faqShape = f => ({
  id: String(f._id), question: f.question, answer: f.answer, enabled: f.enabled !== false,
  createdAt: f.createdAt || null, updatedAt: f.updatedAt || null, updatedBy: f.updatedBy || null
});

function validateFaq(body) {
  const question = clean(body && body.question, MAX_Q);
  const answer = clean(body && body.answer, MAX_A);
  if (!question) return { error: 'Write the question.' };
  if (!answer) return { error: 'Write the answer.' };
  return { value: { question, answer, enabled: !(body && body.enabled === false) } };
}

// What the bot reads: the knowledge, with the Q&A list as the
// "Other questions & answers" section.
async function botKnowledge() {
  const shape = botShape(await current());
  const list = (await faqList()).filter(f => f.enabled !== false);
  const title = SECTIONS.find(s => s.key === 'faq').title;
  shape.sections = shape.sections.filter(s => s.title !== title);
  if (list.length) shape.sections.push({ title, text: list.map(f => `Q: ${f.question}\nA: ${f.answer}`).join('\n\n') });
  return shape;
}

function clean(v, max) {
  return typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim().slice(0, max) : '';
}

async function current() {
  return (await store().findOne({ _id: DOC_ID })) || { details: {}, sections: {} };
}

// Saved value, or the default when staff haven't changed it.
function detailValue(doc, d) {
  const v = doc.details && doc.details[d.key];
  return typeof v === 'string' && v.trim() ? v.trim() : d.default;
}
function sectionText(doc, s) {
  const v = doc.sections && doc.sections[s.key];
  return typeof v === 'string' ? v : s.default;
}

function staffShape(doc) {
  return {
    details: DETAILS.map(d => ({ ...d, value: detailValue(doc, d) })),
    // The Q&As have their own page now (faqs below).
    sections: SECTIONS.filter(s => s.key !== 'faq').map(s => ({ key: s.key, title: s.title, default: s.default, text: sectionText(doc, s) })),
    updatedAt: doc.updatedAt || null,
    updatedBy: doc.updatedBy || null
  };
}

// What the bot reads: every detail (default or changed) and the sections
// that have text.
function botShape(doc) {
  const details = {};
  for (const d of DETAILS) details[d.key] = detailValue(doc, d);
  return {
    details,
    sections: SECTIONS.map(s => ({ title: s.title, text: sectionText(doc, s).trim() })).filter(s => s.text)
  };
}

function validate(body, isAdmin, doc) {
  const b = body || {};
  const details = {}, sections = {};
  for (const d of DETAILS) {
    const raw = b.details && b.details[d.key];
    const v = clean(raw, MAX_DETAIL);
    const before = detailValue(doc, d);
    const next = v || d.default;
    if (d.adminOnly && !isAdmin && next !== before) return { error: 'Only an admin can change the payment details.' };
    // Store only changes from the default, so a default can be updated later.
    if (v && v !== d.default) details[d.key] = v;
  }
  for (const s of SECTIONS) {
    const raw = b.sections && b.sections[s.key];
    if (typeof raw !== 'string') { sections[s.key] = sectionText(doc, s); continue; }
    if (raw.length > MAX_SECTION) return { error: `"${s.title}" is too long (${MAX_SECTION} characters max).` };
    sections[s.key] = clean(raw, MAX_SECTION);
  }
  return { value: { details, sections } };
}

async function saveVersion(value, by) {
  // The very first save keeps the standard text as the oldest version.
  const before = (await store().findOne({ _id: DOC_ID })) ||
    { details: {}, sections: Object.fromEntries(SECTIONS.map(s => [s.key, s.default])), updatedAt: null, updatedBy: null };
  {
    const { _id, ...rest } = before;
    await history().insertOne({ ...rest, savedAt: new Date() });
    // Keep the newest HISTORY_KEEP versions.
    const old = await history().find({}, { projection: { _id: 1 } }).sort({ savedAt: -1 }).skip(HISTORY_KEEP).toArray();
    if (old.length) await history().deleteMany({ _id: { $in: old.map(o => o._id) } });
  }
  const doc = { ...value, updatedAt: new Date(), updatedBy: by || null };
  await store().replaceOne({ _id: DOC_ID }, doc, { upsert: true });
  return doc;
}

function createAgentKnowledgeRouters() {
  const publicRouter = express.Router();
  // Read by the Flowise tool before every reply.
  publicRouter.get('/agent-knowledge', async (req, res, next) => {
    try {
      res.set('Cache-Control', 'no-store');
      // The company's own name and website (Settings → Company), so a
      // copy of the bot for another company says their name, not ours.
      const c = await require('./company').companyDetails();
      res.json({ ...(await botKnowledge()), company: { name: c.name, short_name: c.short_name, website: c.website, bot_name: c.bot_name } });
    } catch (err) { next(err); }
  });

  const staffRouter = express.Router();

  // ---- Questions & answers ----
  staffRouter.get('/faqs', async (req, res, next) => {
    try { res.json({ faqs: (await faqList()).map(faqShape) }); } catch (err) { next(err); }
  });

  staffRouter.post('/faqs', async (req, res, next) => {
    try {
      const v = validateFaq(req.body);
      if (v.error) return res.status(400).json(v);
      const now = new Date();
      const doc = { ...v.value, createdAt: now, updatedAt: now, updatedBy: by(req) };
      const { insertedId } = await faqs().insertOne(doc);
      res.json(faqShape({ _id: insertedId, ...doc }));
    } catch (err) { next(err); }
  });

  staffRouter.put('/faqs/:id', async (req, res, next) => {
    try {
      if (!ObjectId.isValid(req.params.id)) return res.status(404).json({ error: 'Question not found' });
      const v = validateFaq(req.body);
      if (v.error) return res.status(400).json(v);
      const r = await faqs().findOneAndUpdate(
        { _id: new ObjectId(req.params.id) },
        { $set: { ...v.value, updatedAt: new Date(), updatedBy: by(req) } },
        { returnDocument: 'after' }
      );
      const doc = r && r.value !== undefined ? r.value : r;
      if (!doc) return res.status(404).json({ error: 'Question not found' });
      res.json(faqShape(doc));
    } catch (err) { next(err); }
  });

  staffRouter.delete('/faqs/:id', async (req, res, next) => {
    try {
      if (!ObjectId.isValid(req.params.id)) return res.status(404).json({ error: 'Question not found' });
      await faqs().deleteOne({ _id: new ObjectId(req.params.id) });
      res.status(204).send();
    } catch (err) { next(err); }
  });
  const isAdmin = req => req.staffPages === null || req.staffPages === undefined;
  const by = req => (req.user && req.user.email) || null;

  staffRouter.get('/', async (req, res, next) => {
    try {
      res.json({ ...staffShape(await current()), isAdmin: isAdmin(req) });
    } catch (err) { next(err); }
  });

  staffRouter.put('/', async (req, res, next) => {
    try {
      const v = validate(req.body, isAdmin(req), await current());
      if (v.error) return res.status(400).json(v);
      const doc = await saveVersion(v.value, by(req));
      res.json({ ...staffShape(doc), isAdmin: isAdmin(req) });
    } catch (err) { next(err); }
  });

  staffRouter.get('/history', async (req, res, next) => {
    try {
      const list = await history().find({}, { projection: { updatedAt: 1, updatedBy: 1, savedAt: 1 } }).sort({ savedAt: -1 }).limit(HISTORY_KEEP).toArray();
      res.json({ versions: list.map(h => ({ id: String(h._id), updatedAt: h.updatedAt || null, updatedBy: h.updatedBy || null, replacedAt: h.savedAt })) });
    } catch (err) { next(err); }
  });

  // Puts an older version back (the current one goes into history first).
  staffRouter.post('/history/:id/restore', async (req, res, next) => {
    try {
      if (!ObjectId.isValid(req.params.id)) return res.status(404).json({ error: 'Version not found' });
      const old = await history().findOne({ _id: new ObjectId(req.params.id) });
      if (!old) return res.status(404).json({ error: 'Version not found' });
      const v = validate({ details: old.details || {}, sections: old.sections || {} }, isAdmin(req), await current());
      if (v.error) return res.status(400).json(v);
      const doc = await saveVersion(v.value, by(req));
      res.json({ ...staffShape(doc), isAdmin: isAdmin(req) });
    } catch (err) { next(err); }
  });

  return { publicRouter, staffRouter };
}

module.exports = { createAgentKnowledgeRouters, botShape, botKnowledge, current, validate, parseFaqText, DETAILS, SECTIONS, DETAIL_KEYS, SECTION_KEYS };
