// ============================================================
// WEBSITE CHAT WIDGET — POST /api/web-chat
// ============================================================
//
// Fully additive and isolated from the WhatsApp flow: separate
// customer-lookup function (findOrCreateWebCustomer, keyed by a
// browser-generated sessionId instead of a phone number), and its own
// copy of the marker-stripping logic instead of reusing
// sendAndTrackOutbound (which is tightly coupled to sending an actual
// WhatsApp message). Nothing in this file is imported by, or modifies,
// anything on the WhatsApp path.
//
// Reused as-is from server.js (passed in, not re-implemented):
// getFlowiseReply, saveMessage, markNeedsAttention,
// broadcastMessageCreated, broadcast — all already channel-agnostic.
// The six menu item arrays (WELCOME_MENU_ITEMS etc.) are also passed
// in from server.js rather than duplicated here, so a menu edited on
// the WhatsApp side (new item, changed phrase) never drifts out of
// sync with what the website offers.

const express = require('express');
const { customers, bookings, messages } = require('./db');
const { detectAccountIntent, handleAccountIntent, ACTION_INTENTS, parsePriceQuoteTap } = require('./portalChat');
const { hasRealName } = require('./customerTools');
const agentAnswer = require('./agentAnswer');
const customerPhotos = require('./customerPhotos');
const { hearAudio } = require('./voiceHear');
const { ObjectId } = require('mongodb');
const { normalizePhoneNumber } = require('./normalizePhone');
const quickReplies = require('./quickReplies');

// Photos from the website chat's 📎 button (shrunk in the browser first).
const PHOTO_MAX_BYTES = 3 * 1024 * 1024;
const PHOTOS_PER_HOUR = 5;
// Voice messages from the 🎤 button (2 minutes of browser audio ≈ 1–2 MB).
const VOICE_MAX_BYTES = 4 * 1024 * 1024;
const VOICE_PER_HOUR = 30;
const VOICE_MIME_RE = /^audio\/(webm|ogg|mp4|x-m4a|aac|mpeg)(;.*)?$/;
const VOICE_UNCLEAR_REPLY =
  "🎤 Sorry, I couldn't hear that voice message clearly. Could you type your question, or record it again somewhere quieter?";
// Asked in all three languages: the voice note wasn't heard, so we don't
// know which one they speak.
const VOICE_LIMIT_REPLY =
  '🙏 Could you please type your question as a text message?\n' +
  'කරුණාකර ඔබේ ප්‍රශ්නය text message එකක් ලෙස type කරන්න.\n' +
  'தயவுசெய்து உங்கள் கேள்வியை text message ஆக type செய்யுங்கள்.';
// Signed-out visitors: the My Transco invite + name/phone form (see /contact).
const ACCOUNT_URL = (process.env.PORTAL_SITE_URL || 'https://my.transcosydney.com.au').replace(/\/$/, '') + '/account.html';
const CONTACT_SAVED_REPLY = (name, phone) =>
  `Thanks ${name.split(' ')[0]}! 🙏 We've saved your details — our team can reach you on ${phone}.\n\n` +
  `👉 Create your free My Transco account to see our replies, your bookings and tracking anytime: ${ACCOUNT_URL}`;
const CONTACT_SKIPPED_REPLY =
  `No problem! If you'd like to see our replies anytime, you can create a free My Transco account: ${ACCOUNT_URL}`;
const CANT_VIEW_PHOTO_REPLY =
  "📸 Thanks for the photo — I couldn't look at it just now. Could you tell me what it is and what you'd like to know?";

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
// The website's Sri Lanka / India pages send `country` with every
// message instead of posting a fake "I'm shipping to ..." message on
// each page load (which used to fill the transcript, the console and
// the assistant's memory with repeats). The assistant is told once per
// visitor — and again only if they switch country — by putting the same
// phrase the country menu uses in front of their real question. The
// saved transcript keeps only what the visitor actually typed.
const COUNTRY_CONTEXT_PHRASES = {
  sri_lanka: "I'm shipping to Sri Lanka",
  india: "I'm shipping to India"
};
const BOOK_DROPOFF_RE = /^\[\[BOOK_DROPOFF:day=([a-z]+);time=([0-9:]+)(?:;date=([0-9-]*))?(?:;boxes=([^;\]]*))?(?:;name=([^;\]]*))?(?:;phone=([^;\]]*))?\]\]/i;
const SET_NAME_RE = /^\[\[SET_NAME:([^\]]+)\]\]/;
// Typed in the website chat → the welcome menu, without asking the AI.
const MENU_WORDS_RE = /^(main\s+)?menu[.!]?$|^back\s+to\s+(the\s+)?(main\s+)?menu[.!]?$/i;

// Shown once, prepended to a brand-new visitor's real answer when
// their very first message is itself a real question rather than a
// greeting (a plain "hi" already gets the full greeting on its own,
// via the SHOW_MENU_MARKER branch below). Kept in sync by hand with
// request_type=7 in the Flowise tool — deliberately duplicated rather
// than triggered by a second, synthetic Flowise call, which would
// pollute that customer's conversation memory with a "hi" they never
// actually sent. Ends without "How can I help you today?", since the
// real answer follows immediately in the same message.
const WEB_GREETING_TEXT =
  "👋 *Welcome to Transco Cargo Sydney!*\n\n" +
  "I'm your Transco Cargo agent — here to help you ship to Sri Lanka 🇱🇰 and India 🇮🇳.\n\n" +
  "📦 Shipping & Pricing\n" +
  "🔎 Shipment Tracking\n" +
  "🕐 Opening Hours & Bookings\n" +
  "🚚 Shipping Information\n\n" +
  "💬 Happy to chat in English, සිංහල, or தமிழ் — just write in whichever you're comfortable with.\n\n" +
  "🎉 *Current Promotion:* Every 3rd Tea Chest is FREE! (Sea Freight, Tea Chests only)\n\n" +
  "📝 Book online (your declaration is included): " + (process.env.PORTAL_SITE_URL || "https://my.transcosydney.com.au").replace(/\/$/, "") + "/account.html#/book";

// One "customer" document per website visitor session. Separate query
// shape (sessionId, not phoneNumber) so this can never collide with or
// be picked up by any WhatsApp-side lookup.
//
// phoneNumber is set to the sessionId itself, NOT null. The customers
// collection has a UNIQUE index on phoneNumber (for WhatsApp numbers),
// and a plain (non-sparse) unique index treats every null the same —
// so a literal null here would let only the very first web visitor
// ever be created; every visitor after that would collide with it and
// fail outright. sessionId is already guaranteed unique per browser
// (see getSessionId() in web-chat-widget.html) and already reads
// clearly as "not a real phone number", so it doubles as a safe,
// collision-free placeholder without needing any database migration.
function deviceLabel(ua) {
  const s = String(ua || '');
  if (/iPad/i.test(s)) return 'iPad';
  if (/iPhone/i.test(s)) return 'iPhone';
  if (/Android/i.test(s)) return /Mobile/i.test(s) ? 'Android phone' : 'Android tablet';
  if (/Windows/i.test(s)) return 'Windows computer';
  if (/Macintosh|Mac OS X/i.test(s)) return 'Mac';
  return 'Computer';
}

async function findOrCreateWebCustomer(sessionId) {
  // A short, readable tag so staff can tell different visitors apart
  // in the console instead of seeing an identical "Website Visitor"
  // for everyone. Taken from the end of sessionId, which is always
  // "web-<timestamp>-<random>" (see getSessionId() in
  // web-chat-widget.html) — the last 4 characters always fall within
  // the random part, never the timestamp, so this stays readable and
  // effectively unique per browser. Overwritten with their real name
  // below once they complete a booking and we actually know who they
  // are (see the BOOK DROPOFF handling further down).
  const visitorTag = sessionId.slice(-4).toUpperCase();

  const result = await customers().findOneAndUpdate(
    { sessionId, channel: 'website' },
    {
      $setOnInsert: {
        sessionId,
        phoneNumber: sessionId,
        name: `Website Visitor #${visitorTag}`,
        mode: 'CHATBOT',
        channel: 'website',
        status: 'ACTIVE',
        createdAt: new Date()
      },
      $addToSet: { sources: 'website' }
    },
    { upsert: true, returnDocument: 'after', includeResultMetadata: true }
  );

  return {
    customer: result.value,
    isNewCustomer: Boolean(result.lastErrorObject?.upserted)
  };
}

module.exports = function createWebChatRouter({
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
  // My Transco (optional — when absent, the widget behaves exactly as
  // it always has, for everyone).
  customerAuth,
  customerTools,
  // Schedule questions answered from the shipping calendar (optional).
  answerScheduleQuestion
}) {
  const router = express.Router();

  // Three menu items have no real phrase to feed Flowise — same three
  // special cases the WhatsApp webhook handles by ID (see the
  // interactive-message handling in server.js). Resolving a tap here
  // mirrors that exactly: these three bypass Flowise entirely, every
  // other tapped item resolves to its phrase and flows through the
  // normal pipeline below, same as a typed message would.
  function resolveMenuTap(menuItemId) {
    if (menuItemId === 'menu_price') {
      return { bypass: 'box_type_menu', title: '💰 Get a Price Quote' };
    }
    if (menuItemId === 'qty_10plus') {
      return { bypass: 'ask_typed_quantity', title: '10 or more' };
    }
    if (menuItemId === 'menu_website') {
      return { bypass: 'website_link', title: '🌐 Our Website' };
    }
    // Website only: the "🏠 Back to menu" button (chat-links.js).
    if (menuItemId === 'menu_home') {
      return { bypass: 'main_menu', title: '🏠 Back to menu' };
    }

    const item =
      (WELCOME_MENU_ITEMS || []).find(i => i.id === menuItemId) ||
      (BOX_TYPE_MENU_ITEMS || []).find(i => i.id === menuItemId) ||
      (QUANTITY_MENU_ITEMS || []).find(i => i.id === menuItemId) ||
      (AIR_FREIGHT_MENU_ITEMS || []).find(i => i.id === menuItemId) ||
      (SEA_FREIGHT_MENU_ITEMS || []).find(i => i.id === menuItemId) ||
      (FREIGHT_MODE_MENU_ITEMS || []).find(i => i.id === menuItemId) ||
      (PICKUP_DELIVERY_MENU_ITEMS || []).find(i => i.id === menuItemId) ||
      (PICKUP_DELIVERY_MENU_ITEMS_INDIA || []).find(i => i.id === menuItemId) ||
      (COUNTRY_MENU_ITEMS || []).find(i => i.id === menuItemId);

    if (!item) return null;
    return { bypass: null, title: item.title, phrase: item.phrase };
  }

  router.post('/', async (req, res) => {
    try {
      const { sessionId, menuItemId, action, shipmentId, label, country, image, voice } = req.body || {};
      let { message } = req.body || {};

      if (!sessionId || typeof sessionId !== 'string') {
        return res.status(400).json({ error: 'sessionId is required' });
      }

      // A photo from the 📎 button: { data: base64, mimeType }, already
      // shrunk by the widget. Read by the agent answer (agentAnswer.js)
      // and kept privately for staff (customerPhotos.js).
      let photo = null;
      if (image !== undefined && image !== null) {
        const mimeType = image && typeof image.mimeType === 'string' ? image.mimeType.toLowerCase() : '';
        const data = image && typeof image.data === 'string' ? Buffer.from(image.data, 'base64') : null;
        if (!customerPhotos.isPhotoType(mimeType) || !data || !data.length || data.length > PHOTO_MAX_BYTES) {
          return res.status(400).json({ error: 'Please send a JPG or PNG photo under 3 MB.' });
        }
        photo = { data, mimeType };
      }

      // A voice message from the 🎤 button: { data: base64, mimeType }.
      // Heard the same way as a WhatsApp voice note (voiceHear.js) and then
      // answered like a typed message; the original is kept for staff.
      let voiceNote = null;
      if (voice !== undefined && voice !== null) {
        const mimeType = voice && typeof voice.mimeType === 'string' ? voice.mimeType.toLowerCase() : '';
        const data = voice && typeof voice.data === 'string' ? Buffer.from(voice.data, 'base64') : null;
        if (!VOICE_MIME_RE.test(mimeType) || !data || !data.length || data.length > VOICE_MAX_BYTES) {
          return res.status(400).json({ error: 'Please record the voice message again (up to 2 minutes).' });
        }
        if (photo) return res.status(400).json({ error: 'Send a photo and a voice message separately.' });
        voiceNote = { data, mimeType };
      }

      // Signed-in My Transco customer, if the widget sent a valid
      // customer token — resolved server-side from the signature only.
      // Anything invalid/expired just means "not signed in": the public
      // chat must keep working for everyone.
      let account = null;
      if (customerAuth) {
        try {
          account = await customerAuth.customerFromRequest(req);
        } catch (authErr) {
          console.error('Web chat customer lookup failed:', authErr.message);
        }
      }

      // Either a typed message, a tapped menu item id, OR an account
      // action button (My bookings / Track this shipment / ...) — exactly
      // one of them.
      let resolvedTap = null;
      let accountAction = null;
      let priceTap = null;
      if (typeof menuItemId === 'string' && (menuItemId === 'menu_price' || menuItemId.startsWith('pq:'))) {
        // Price quote menu (country → sea/air → door/collect), see portalChat.js.
        priceTap = menuItemId === 'menu_price' ? { quote: null, title: '💰 Get a Price Quote' } : parsePriceQuoteTap(menuItemId);
        if (!priceTap) return res.status(400).json({ error: 'Unrecognized menuItemId' });
        accountAction = 'price_quote';
      } else if (action !== undefined) {
        if (typeof action !== 'string' || !ACTION_INTENTS.includes(action)) {
          return res.status(400).json({ error: 'Unrecognized action' });
        }
        if (action === 'track_shipment' && typeof shipmentId !== 'string') {
          return res.status(400).json({ error: 'shipmentId is required' });
        }
        accountAction = action;
      } else if (menuItemId !== undefined) {
        if (typeof menuItemId !== 'string' || !menuItemId.trim()) {
          return res.status(400).json({ error: 'menuItemId must be a non-empty string' });
        }
        resolvedTap = resolveMenuTap(menuItemId.trim());
        if (!resolvedTap) {
          return res.status(400).json({ error: 'Unrecognized menuItemId' });
        }
      } else if (!photo && typeof message === 'string' && MENU_WORDS_RE.test(message.trim())) {
        // Typed "menu" / "main menu" — same as the button, shown as typed.
        resolvedTap = { ...resolveMenuTap('menu_home'), title: message.trim() };
      } else if (!photo && !voiceNote && (!message || typeof message !== 'string' || !message.trim())) {
        return res.status(400).json({ error: 'message is required' });
      }
      if (photo && (resolvedTap || accountAction)) {
        return res.status(400).json({ error: 'Send a photo on its own or with a typed message.' });
      }
      if (voiceNote && (resolvedTap || accountAction)) {
        return res.status(400).json({ error: 'Send a voice message on its own.' });
      }
      const caption = photo && typeof message === 'string' ? message.trim().slice(0, 2000) : '';

      const { customer, isNewCustomer } = await findOrCreateWebCustomer(sessionId);

      let photoMedia = null;
      if (photo) {
        const recent = await messages().countDocuments({
          customerId: customer._id,
          senderType: 'CUSTOMER',
          mediaType: 'image',
          createdAt: { $gt: new Date(Date.now() - 60 * 60 * 1000) }
        });
        if (recent >= PHOTOS_PER_HOUR) {
          return res.status(429).json({ error: `You can send up to ${PHOTOS_PER_HOUR} photos an hour — please describe it in words instead.` });
        }
        photoMedia = await customerPhotos.save(photo.data, photo.mimeType);
      }

      let voiceMedia = null;
      let heard = null;
      if (voiceNote) {
        const recent = await messages().countDocuments({
          customerId: customer._id,
          senderType: 'CUSTOMER',
          mediaType: 'audio',
          createdAt: { $gt: new Date(Date.now() - 60 * 60 * 1000) }
        });
        voiceMedia = await customerPhotos.saveVoice(voiceNote.data, voiceNote.mimeType);
        // Over the hourly limit: not heard. The customer is only asked to
        // type it; staff see why on the kept voice note (staffAlert).
        if (recent >= VOICE_PER_HOUR) {
          const keptVoice = await saveMessage({
            customerId: customer._id, senderType: 'CUSTOMER', content: '🎤 Voice message',
            isRead: false, replyToMessageId: null, whatsappStatus: null, ...voiceMedia,
            staffAlert: `Voice limit reached (${VOICE_PER_HOUR} an hour) — not heard by the bot. Please listen and reply.`
          });
          await broadcastMessageCreated(customer, keptVoice);
          if (customer.mode !== 'CHATBOT') return res.json({ reply: null, handedOff: true, heard: null });
          const askText = await saveMessage({
            customerId: customer._id, senderType: 'CHATBOT', content: VOICE_LIMIT_REPLY,
            isRead: true, replyToMessageId: keptVoice._id, whatsappStatus: null
          });
          await broadcastMessageCreated(customer, askText);
          return res.json({ reply: VOICE_LIMIT_REPLY, media: null, menu: null, handedOff: false, heard: null });
        }
        let result = null;
        try {
          result = await hearAudio(voiceNote);
        } catch (err) {
          console.error('Web chat voice failed:', err.response?.data ?? err.message);
        }
        // Couldn't hear it: keep it for staff, ask the customer to type it.
        if (!result || result.unsure) {
          const incomingVoice = await saveMessage({
            customerId: customer._id, senderType: 'CUSTOMER', content: '🎤 Voice message',
            isRead: false, replyToMessageId: null, whatsappStatus: null, ...voiceMedia
          });
          await broadcastMessageCreated(customer, incomingVoice);
          if (customer.mode !== 'CHATBOT') return res.json({ reply: null, handedOff: true, heard: null });
          const sorry = await saveMessage({
            customerId: customer._id, senderType: 'CHATBOT', content: VOICE_UNCLEAR_REPLY,
            isRead: true, replyToMessageId: incomingVoice._id, whatsappStatus: null
          });
          await broadcastMessageCreated(customer, sorry);
          return res.json({ reply: VOICE_UNCLEAR_REPLY, media: null, menu: null, handedOff: false, heard: null });
        }
        heard = result.text;
        message = heard;
        // Every reply below tells the widget what was heard, so the
        // customer sees "🎤 I heard: …" and can spot a wrong word.
        const sendJson = res.json.bind(res);
        res.json = (body) => sendJson(body && typeof body === 'object' ? { ...body, heard } : body);
      }

      // Link this browser's chat transcript to the signed-in customer, so
      // staff see who they're talking to. The chat stays on its own
      // website-session record (the account's WhatsApp conversation and
      // mode are never touched from here).
      // Kept in sync on every signed-in message, so a name the customer
      // changes in My Transco shows up in the console's Conversations too.
      // A chat that belongs to another account (signed in on it) is never
      // moved to this one — its history is shown in that account's My Transco.
      if (account && customer.linkedBy === 'signin' && customer.linkedCustomerId && String(customer.linkedCustomerId) !== String(account._id)) {
        return res.status(409).json({ error: 'This chat belongs to another account. Please send your message again.', reason: 'other_account' });
      }

      if (account) {
        const link = {};
        if (String(customer.linkedCustomerId || '') !== String(account._id)) link.linkedCustomerId = account._id;
        if (customer.linkedBy !== 'signin') link.linkedBy = 'signin'; // a real sign-in replaces a staff link
        if (hasRealName(account) && customer.name !== account.name) link.name = account.name;
        if (Object.keys(link).length) {
          await customers().updateOne({ _id: customer._id }, { $set: link });
          Object.assign(customer, link);
        }
      }

      // A plain device name ("iPhone", "Windows computer") so a customer
      // with chats on several devices can tell them apart in My Transco.
      // Only this short label is kept, never the browser's full details.
      // Signed-out visitors (not linked to a customer yet): once at the
      // start, and again when they ask for the team if they skipped it,
      // the widget shows the My Transco invite + name/phone form under the
      // reply (askContact). staffWillReply = handed to the team, so the
      // widget starts checking for staff replies (POST /updates).
      let handoverNow = false;
      const askable = !account && !customer.linkedCustomerId && !customer.visitorContact;
      const asked = customer.contactAsked || {};
      const replyJson = res.json.bind(res);
      res.json = (body) => {
        if (!body || typeof body !== 'object' || body.error) return replyJson(body);
        const stage = !askable || !body.reply ? null
          : !asked.start ? 'start'
          : handoverNow && !asked.handover ? 'handover' : null;
        const out = {
          ...body,
          ...(handoverNow || body.handedOff ? { staffWillReply: true } : {}),
          ...(stage ? { askContact: stage } : {})
        };
        if (!stage) return replyJson(out);
        // Saved before the reply goes out, so a quick next message isn't asked again.
        customers().updateOne({ _id: customer._id }, { $set: { [`contactAsked.${stage}`]: new Date() } })
          .catch(err => console.error('contactAsked save failed:', err.message))
          .then(() => replyJson(out));
        return res;
      };

      if (!customer.device) {
        const device = deviceLabel(req.headers['user-agent']);
        await customers().updateOne({ _id: customer._id }, { $set: { device } });
        customer.device = device;
      }

      // What the customer "said", for the transcript and for staff to
      // read back later — the tapped item's readable title for a menu
      // tap (e.g. "🎁 Gift Box"), or the typed text otherwise. Mirrors
      // tappedMenuLabel || text on the WhatsApp side.
      const displayedCustomerText = priceTap
        ? priceTap.title
        : accountAction
        ? (typeof label === 'string' && label.trim() ? label.trim().slice(0, 80) : accountAction.replace(/_/g, ' '))
        : resolvedTap ? resolvedTap.title
        : photo ? (caption ? `📷 ${caption}` : '📷 Photo')
        : voiceNote ? `🎤 ${heard}`
        : message.trim();

      const incoming = await saveMessage({
        customerId: customer._id,
        senderType: 'CUSTOMER',
        content: displayedCustomerText,
        isRead: false,
        replyToMessageId: null,
        whatsappStatus: null,
        ...(photoMedia || voiceMedia || {})
      });

      await broadcastMessageCreated(customer, incoming);

      // Same as WhatsApp: say what was heard before answering.
      if (voiceNote && customer.mode === 'CHATBOT') {
        const heardMessage = await saveMessage({
          customerId: customer._id, senderType: 'CHATBOT', content: `🎤 I heard: "${heard}"`,
          isRead: true, replyToMessageId: incoming._id, whatsappStatus: null
        });
        await broadcastMessageCreated(customer, heardMessage);
      }

      // A human already took over this session — same rule as
      // WhatsApp: don't call Flowise, let staff handle it directly via
      // the console.
      if (customer.mode !== 'CHATBOT') {
        return res.json({
          reply: null,
          handedOff: true,
          note: 'A staff member is handling this conversation.'
        });
      }

      // Maintenance Mode (website side): skip Flowise entirely and
      // send the same friendly pause notice, without flagging the
      // conversation for staff attention (they already know, they're
      // the ones who turned it on). Checks ONLY the website flag —
      // independent of the WhatsApp flag checked in server.js, so
      // staff can pause the publicly-exposed website widget without
      // silencing WhatsApp for genuine customers.
      if (await isWebsitePausedOn()) {
        const pauseText = await getPauseMessage();
        const pauseMessage = await saveMessage({
          customerId: customer._id,
          senderType: 'CHATBOT',
          content: pauseText,
          isRead: true,
          replyToMessageId: incoming._id,
          whatsappStatus: null
        });

        await broadcastMessageCreated(customer, pauseMessage);

        return res.json({
          reply: pauseText,
          media: null,
          menu: null,
          handedOff: false
        });
      }

      // The three Flowise-bypass taps — same three special cases the
      // WhatsApp webhook short-circuits on (menu_price, qty_10plus,
      // menu_website). No AI round-trip, no booking/media handling
      // below applies to these; reply immediately and return.
      if (resolvedTap && resolvedTap.bypass) {
        let bypassReply;
        let bypassMenu = null;

        if (resolvedTap.bypass === 'box_type_menu') {
          bypassReply = '📦 What type of box are you sending?';
          bypassMenu = { items: BOX_TYPE_MENU_ITEMS };
        } else if (resolvedTap.bypass === 'main_menu') {
          bypassReply = WEB_GREETING_TEXT + '\n\nHow can I help you today?';
          bypassMenu = { items: WELCOME_MENU_ITEMS };
        } else if (resolvedTap.bypass === 'ask_typed_quantity') {
          bypassReply = "No problem! Just type in the exact number of boxes you're sending (up to 30) and I'll work out the price.";
        } else {
          bypassReply = '🌐 Here\'s our website: https://transcosydney.com.au/';
        }

        const outgoing = await saveMessage({
          customerId: customer._id,
          senderType: 'CHATBOT',
          content: bypassReply,
          isRead: true,
          replyToMessageId: incoming._id,
          whatsappStatus: null
        });

        await broadcastMessageCreated(customer, outgoing);

        return res.json({
          reply: bypassReply,
          media: null,
          menu: bypassMenu,
          handedOff: false
        });
      }

      // Either the tapped item's phrase (e.g. "I'd like a price for a
      // Gift Box"), or the customer's own typed text.
      let outgoingText = accountAction ? '' : resolvedTap ? resolvedTap.phrase : photo ? caption : message.trim();

      // Questions about the customer's OWN bookings/BLs/shipments are
      // answered from the database (portalChat.js), never by the LLM —
      // see that file for why. Not an account question -> null, and the
      // message carries on to Flowise below exactly as before.
      let accountExtras = null;
      if (customerTools && !photo) {
        const intent = accountAction || detectAccountIntent(outgoingText);
        if (intent) {
          const handled = await handleAccountIntent({
            intent, shipmentId, account, tools: customerTools, text: outgoingText,
            quote: priceTap ? priceTap.quote : null
          });
          if (handled && handled.passThrough) {
            accountExtras = handled;
          } else if (handled && handled.flowiseText) {
            // Price quote menu finished — its full question goes to the assistant.
            outgoingText = handled.flowiseText;
            accountAction = null;
          } else if (handled) {
            const accountReply = await saveMessage({
              customerId: customer._id,
              senderType: 'CHATBOT',
              content: handled.reply,
              isRead: true,
              replyToMessageId: incoming._id,
              whatsappStatus: null
            });
            await broadcastMessageCreated(customer, accountReply);
            return res.json({
              reply: handled.reply,
              media: null,
              menu: handled.menu || null,
              cards: handled.cards || [],
              actions: handled.actions || [],
              handedOff: false
            });
          }
        }
      }

      if (accountAction) {
        // An account button always gets an answer above; there is no
        // text to hand to Flowise, so never fall through with nothing.
        return res.status(400).json({ error: 'Unrecognized action' });
      }

      // Schedule questions: answered from the shipping calendar (the same
      // dates the website shows), not by the AI. Done before the country
      // context below, so the AI still gets that on the next real question.
      if (answerScheduleQuestion && !photo) {
        let scheduleReply = await answerScheduleQuestion({
          text: outgoingText,
          country: (Object.prototype.hasOwnProperty.call(COUNTRY_CONTEXT_PHRASES, country) && country) || customer.webCountry || null,
          customerId: customer._id
        });
        if (scheduleReply) {
          scheduleReply = `${account || !isNewCustomer ? '' : quickReplies.SHORT_WELCOME + '\n\n'}${scheduleReply}\n\n${await quickReplies.websiteLinks(outgoingText, scheduleReply)}`.trim();
          const saved = await saveMessage({
            customerId: customer._id,
            senderType: 'CHATBOT',
            content: scheduleReply,
            isRead: true,
            replyToMessageId: incoming._id,
            whatsappStatus: null
          });
          await broadcastMessageCreated(customer, saved);
          return res.json({ reply: scheduleReply, media: null, menu: null, cards: [], actions: [], handedOff: false });
        }
      }

      // Which country this visitor has already told the assistant about:
      // either in their own words (the country buttons/menu send exactly
      // these phrases) or via the page they're on. Unknown `country`
      // values are ignored, never an error — older pages don't send one.
      let flowiseText = outgoingText;
      const statedCountry = Object.keys(COUNTRY_CONTEXT_PHRASES)
        .find(key => COUNTRY_CONTEXT_PHRASES[key].toLowerCase() === outgoingText.toLowerCase());
      const pageCountry = Object.prototype.hasOwnProperty.call(COUNTRY_CONTEXT_PHRASES, country) ? country : null;
      if (statedCountry) {
        if (customer.webCountry !== statedCountry) {
          await customers().updateOne({ _id: customer._id }, { $set: { webCountry: statedCountry } });
        }
      } else if (pageCountry && customer.webCountry !== pageCountry) {
        flowiseText = `${COUNTRY_CONTEXT_PHRASES[pageCountry]}. ${outgoingText}`;
        await customers().updateOne({ _id: customer._id }, { $set: { webCountry: pageCountry } });
      }

      // A photo goes straight to the agent answer (Flowise can't see it).
      const rawReply = photo
        ? (await agentAnswer.answer({ question: caption, customer, image: photo }) || CANT_VIEW_PHOTO_REPLY)
        : await getFlowiseReply(flowiseText, sessionId, customer);

      if (!rawReply) {
        return res.status(502).json({ error: 'No reply from assistant — please try again.' });
      }

      // Answers to the customer's other questions can come after [[ALSO]]
      // (on a menu reply) — on the website they go above the question.
      let alsoText = '';
      let mainReply = rawReply;
      if (rawReply.includes('[[ALSO]]')) {
        const [mainPart, ...rest] = rawReply.split('[[ALSO]]');
        mainReply = mainPart;
        alsoText = rest.join('\n\n').trim();
      }

      const needsAttention = mainReply.startsWith(HANDOFF_MARKER);
      handoverNow = needsAttention;
      let cleanContent = needsAttention
        ? mainReply.slice(HANDOFF_MARKER.length).trimStart()
        : mainReply;

      // The customer stated (or corrected) their real name in
      // conversation — not necessarily as part of completing a
      // booking (that case is handled separately below, in case both
      // somehow overlap). Update the console's display name right
      // away rather than leaving it as the generic "Website Visitor
      // #XXXX" tag until/unless a booking happens to go through.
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

      // Menu markers now carry real tappable options for the website
      // widget too — not just WhatsApp. SHOW_MENU/ASK_QUANTITY are
      // PREFIX markers whose accompanying text is the whole message
      // (the welcome question / the "how many boxes" question), so
      // nothing else needs stripping alongside them. The other four
      // are markers appended after an already-complete message (e.g.
      // a price quote or comparison ending in "tap an option below"),
      // so their menu is attached to that same reply instead of a
      // separate message, which is the simplest mapping onto a single
      // chat bubble with buttons underneath it.
      let menu = null;
      // Regular = signed in, or has chatted in this browser before: no
      // welcome; a bare "Hi" gets a short "Hi [name] 👋" (quickReplies.js).
      const regularVisitor = Boolean(account) || !isNewCustomer;
      let shortWelcome = false;

      if (cleanContent.startsWith(SHOW_MENU_MARKER)) {
        cleanContent = cleanContent.slice(SHOW_MENU_MARKER.length).trimStart();
        if (regularVisitor) {
          cleanContent = quickReplies.shortHi(customer, account);
        } else {
          menu = { items: WELCOME_MENU_ITEMS };
        }

      } else if (cleanContent.includes(ASK_QUANTITY_MARKER)) {
        cleanContent = cleanContent.split(ASK_QUANTITY_MARKER).join('').trim();
        menu = { items: QUANTITY_MENU_ITEMS };

      } else if (cleanContent.includes(SHOW_PICKUP_DELIVERY_MENU_MARKER)) {
        cleanContent = cleanContent.split(SHOW_PICKUP_DELIVERY_MENU_MARKER).join('').trim();
        menu = { items: PICKUP_DELIVERY_MENU_ITEMS };

      } else if (cleanContent.includes(SHOW_PICKUP_DELIVERY_MENU_INDIA_MARKER)) {
        cleanContent = cleanContent.split(SHOW_PICKUP_DELIVERY_MENU_INDIA_MARKER).join('').trim();
        menu = { items: PICKUP_DELIVERY_MENU_ITEMS_INDIA };

      } else if (cleanContent.includes(SHOW_COUNTRY_MENU_MARKER)) {
        cleanContent = cleanContent.split(SHOW_COUNTRY_MENU_MARKER).join('').trim();
        menu = { items: COUNTRY_MENU_ITEMS };

      } else if (!regularVisitor) {
        // A brand-new visitor whose first message was a real question:
        // one short welcome line on top of the answer (added below, after
        // the booking marker is read), not the whole welcome menu.
        shortWelcome = true;
      }

      if (cleanContent.includes(SHOW_BOX_MENU_MARKER)) {
        cleanContent = cleanContent.split(SHOW_BOX_MENU_MARKER).join('').trim();
        menu = { items: BOX_TYPE_MENU_ITEMS };
      }
      if (cleanContent.includes(SHOW_AIR_MENU_MARKER)) {
        cleanContent = cleanContent.split(SHOW_AIR_MENU_MARKER).join('').trim();
        menu = { items: AIR_FREIGHT_MENU_ITEMS };
      }
      if (cleanContent.includes(SHOW_SEA_MENU_MARKER)) {
        cleanContent = cleanContent.split(SHOW_SEA_MENU_MARKER).join('').trim();
        menu = { items: SEA_FREIGHT_MENU_ITEMS };
      }
      if (cleanContent.includes(SHOW_FREIGHT_MODE_MENU_MARKER)) {
        cleanContent = cleanContent.split(SHOW_FREIGHT_MODE_MENU_MARKER).join('').trim();
        menu = { items: FREIGHT_MODE_MENU_ITEMS };
      }

      if (alsoText) cleanContent = `${alsoText}\n\n${cleanContent}`;

      // Strip the booking marker so it never leaks to the customer as
      // raw text. If the customer gave a name + phone for this booking
      // (now asked for on both channels — see booking_contact_name/
      // booking_contact_phone in the system prompt), create a REAL
      // booking here, identical to the WhatsApp path: calendar sync +
      // staff email/WhatsApp notification. Only falls back to a plain
      // "flag for follow-up" (no real booking) in the rare case the
      // never-get-stuck path confirmed without contact info ever being
      // given — there's nothing to call back on in that case.
      const bookMatch = cleanContent.match(BOOK_DROPOFF_RE);
      let bookingRequested = false;
      let bookingCreated = false;

      if (bookMatch) {
        const [fullMarker, requestedDay, requestedTime, requestedDateISO, boxSummary, contactName, contactPhone] = bookMatch;
        cleanContent = cleanContent.slice(fullMarker.length).trimStart();
        bookingRequested = true;

        // A signed-in customer is already known — their account fills in
        // whatever contact detail the conversation didn't capture, and
        // the booking belongs to their account (so it shows in My
        // Transco), not to this anonymous browser session.
        const finalName = (contactName && contactName.trim()) || (account && hasRealName(account) ? account.name : null);
        const finalPhone = (contactPhone && contactPhone.trim()) || (account ? account.phoneNumber : null);

        if (finalName && finalPhone) {
          const booking = {
            ...(customerTools ? { bookingCode: await customerTools.newBookingCode() } : {}),
            customerId: account ? account._id : customer._id,
            // Made by the signed-in account itself (see customerTools scope()).
            ...(account ? { createdByAccount: true } : {}),
            customerName: finalName,
            phoneNumber: finalPhone,
            requestedDay: requestedDay.toLowerCase(),
            requestedTime,
            requestedDateISO: requestedDateISO || null,
            boxSummary: boxSummary ? boxSummary.trim() : null,
            channel: 'website',
            status: 'pending',
            createdAt: new Date()
          };

          // Now that we actually know who this visitor is, replace the
          // generic "Website Visitor #XXXX" tag with their real name —
          // takes effect the next time the console loads this
          // conversation (doesn't repaint an already-open chat live).
          await customers().updateOne(
            { _id: customer._id },
            { $set: { name: finalName } }
          );

          const { insertedId } = await bookings().insertOne(booking);

          broadcast('booking.created', { _id: insertedId, ...booking });

          await sendBookingEmail(booking);
          await sendStaffBookingWhatsApp(booking);

          const calendarEventId = await createCalendarEvent(booking);
          if (calendarEventId) {
            await bookings().updateOne({ _id: insertedId }, { $set: { calendarEventId } });
          }

          bookingCreated = true;

          // The reference is appended by the server from the record just
          // written — the assistant never makes one up.
          if (booking.bookingCode) {
            cleanContent = `${cleanContent}\n\n📋 Booking reference: *${booking.bookingCode}*`;
          }
        }
      }

      // No WhatsApp-style "send a video message" equivalent for a
      // JSON reply — hand back direct media URLs instead so the widget
      // can render them inline.
      let media = null;
      if (cleanContent.includes(BOX_MEDIA_MARKER)) {
        cleanContent = cleanContent.split(BOX_MEDIA_MARKER).join('').trim();
        media = MEDIA_BASE_URL
          ? {
              videoUrl: `${MEDIA_BASE_URL}/media/BOX_Promo_video.mp4`,
              flyerUrl: `${MEDIA_BASE_URL}/media/Box_Flyer.jpg`
            }
          : null;
      } else if (cleanContent.includes(FLYER_ONLY_MARKER)) {
        cleanContent = cleanContent.split(FLYER_ONLY_MARKER).join('').trim();
        media = MEDIA_BASE_URL
          ? { flyerUrl: `${MEDIA_BASE_URL}/media/Box_Flyer.jpg` }
          : null;
      }

      // Safety net: by this point every real marker the tool can return
      // has already been matched and handled above. Anything still
      // shaped like [[SOMETHING]] here is either a marker the LLM
      // hallucinated on its own (has happened — e.g. a made-up
      // [[ASK_DESTINATION]] that isn't one this system defines) or a
      // typo in a real one — either way it must never reach the
      // customer as visible bracket text.
      if (/\[\[[^\]]*\]\]/.test(cleanContent)) {
        console.warn('Unrecognized [[...]] marker in web chat reply, stripping before send:', cleanContent);
        cleanContent = cleanContent.replace(/\[\[[^\]]*\]\]/g, '').trim();
      }

      if (shortWelcome && cleanContent) {
        cleanContent = `${quickReplies.SHORT_WELCOME}\n\n${cleanContent}`;
      }
      // Book (+ the button that fits the question) under every answer
      // that has no menu of its own; "🏠 Back to menu" is added by the
      // chat window itself (chat-links.js).
      if (!menu && !needsAttention && cleanContent) {
        const links = await quickReplies.websiteLinks(outgoingText, cleanContent);
        if (links) cleanContent = `${cleanContent}\n\n${links}`;
      }

      const outgoing = await saveMessage({
        customerId: customer._id,
        senderType: 'CHATBOT',
        content: cleanContent || '📦',
        isRead: true,
        replyToMessageId: incoming._id,
        whatsappStatus: null
      });

      await broadcastMessageCreated(customer, outgoing);

      // A successfully created real booking doesn't need a generic
      // "needs attention" flag too — staff already got the proper
      // booking email/WhatsApp notification for it. Only flag here for
      // an actual [[HANDOFF]], or a booking request that couldn't be
      // completed (no contact info ever given, despite asking).
      if (needsAttention || (bookingRequested && !bookingCreated)) {
        await markNeedsAttention(
          customer,
          bookingRequested
            ? { content: '📅 Requested a drop-off booking via website chat, but no contact info was given', senderType: 'CHATBOT', createdAt: new Date() }
            : outgoing
        );
      }

      if (accountExtras && accountExtras.note) {
        cleanContent = `${cleanContent}\n\n${accountExtras.note}`;
      }

      res.json({
        reply: cleanContent,
        media,
        menu,
        cards: [],
        actions: accountExtras ? accountExtras.actions : [],
        handedOff: false
      });

    } catch (err) {
      console.error('Web chat error:', err.response?.data ?? err.message ?? err);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  });

  // ---------- signed-out visitors: name + phone, and staff replies ----------

  const findChat = (sessionId) => (typeof sessionId === 'string' && sessionId.length >= 10 && sessionId.length <= 100
    ? customers().findOne({ sessionId, channel: 'website' })
    : Promise.resolve(null));

  // The visitor's name + phone from the form under the bot's reply (or
  // skip). A NEW number becomes a customer (added from the website chat,
  // no My Transco account yet) and this chat is linked to it, so staff see
  // who it is. A number we already know is NEVER changed or linked here —
  // anyone can type someone else's number — the details just show in the
  // chat and staff get the "This might be …" suggestion in Conversations.
  // Typing a number never gives the visitor any account access.
  router.post('/contact', async (req, res) => {
    try {
      const { sessionId, name, phone, skip } = req.body || {};
      const chat = await findChat(sessionId);
      if (!chat) return res.status(404).json({ error: 'Chat not found.' });
      if (skip === true) {
        await customers().updateOne({ _id: chat._id }, { $set: { contactSkippedAt: new Date() } });
        return res.json({ reply: CONTACT_SKIPPED_REPLY });
      }
      const cleanName = typeof name === 'string' ? name.trim().replace(/\s+/g, ' ').slice(0, 80) : '';
      const phoneNumber = typeof phone === 'string' ? normalizePhoneNumber(phone) : null;
      if (cleanName.length < 2) return res.status(400).json({ error: 'Please type your name.' });
      if (!phoneNumber || phoneNumber.length < 9) return res.status(400).json({ error: 'Please check the phone number.' });
      if (chat.visitorContact) return res.status(409).json({ error: 'Your details are already saved.' });

      const shown = '+' + phoneNumber;
      const contactMessage = await saveMessage({
        customerId: chat._id, senderType: 'CUSTOMER', content: `📇 My details: ${cleanName} · ${shown}`,
        isRead: false, replyToMessageId: null, whatsappStatus: null
      });

      const set = { visitorContact: { name: cleanName, phoneNumber, at: new Date() } };
      let known = await customers().findOne({ phoneNumber, channel: { $ne: 'website' } }, { projection: { _id: 1 } });
      let added = null;
      if (!known) {
        const doc = { phoneNumber, name: cleanName, mode: 'CHATBOT', status: 'ACTIVE', sources: ['website'], addedFrom: 'website_chat', createdAt: new Date() };
        try {
          const { insertedId } = await customers().insertOne(doc);
          added = { _id: insertedId, ...doc };
        } catch (err) {
          if (err.code !== 11000) throw err; // the same number added a moment ago — treat as known
          known = true;
        }
      }
      if (added) {
        Object.assign(set, { linkedCustomerId: added._id, linkedBy: 'visitor', nameBeforeLink: chat.name, name: cleanName });
      }
      await customers().updateOne({ _id: chat._id }, { $set: set });

      if (added) {
        broadcast('customer.contact_updated', { customerId: added._id, customer: added });
        broadcast('customer.link_changed', {
          customerId: chat._id,
          name: cleanName,
          linkedAccount: { id: String(added._id), name: cleanName, phoneNumber, customerCode: null, byStaff: true, byVisitor: true }
        });
      }
      await broadcastMessageCreated({ ...chat, ...set }, contactMessage);

      const reply = CONTACT_SAVED_REPLY(cleanName, shown);
      const thanks = await saveMessage({
        customerId: chat._id, senderType: 'CHATBOT', content: reply,
        isRead: true, replyToMessageId: contactMessage._id, whatsappStatus: null
      });
      await broadcastMessageCreated({ ...chat, ...set }, thanks);
      res.json({ reply });
    } catch (err) {
      console.error('Web chat contact failed:', err.message);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  });

  // Staff replies for this browser's chat (the widget checks every few
  // seconds after a handover, and when the visitor comes back). The
  // session id is the browser's own random key; only text goes out —
  // pictures and voice messages are named, not sent.
  router.post('/updates', async (req, res) => {
    try {
      const { sessionId, after } = req.body || {};
      const chat = await findChat(sessionId);
      if (!chat) return res.json({ messages: [] });
      const q = { customerId: chat._id, senderType: 'HUMAN' };
      if (typeof after === 'string' && ObjectId.isValid(after)) q._id = { $gt: new ObjectId(after) };
      const list = await messages().find(q).sort({ _id: 1 }).limit(20).toArray();
      res.json({
        messages: list.map(m => ({
          id: String(m._id),
          text: m.content || '',
          picture: m.mediaType === 'image',
          voice: m.mediaType === 'audio'
        }))
      });
    } catch (err) {
      console.error('Web chat updates failed:', err.message);
      res.status(500).json({ error: 'Could not check for replies.' });
    }
  });

  return router;
};
