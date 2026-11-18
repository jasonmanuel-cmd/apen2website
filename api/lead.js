// Vercel Serverless Function: /api/lead.js
// Receives the website's consultation form, stores it in Supabase (public.leads), then emails it via Resend.
// The database write comes first, so a lead survives an email outage. Both are best effort
// individually; the visitor only sees a failure when the lead could be neither stored nor emailed.
// Same-origin only: no CORS headers, so other websites can't post leads through it.
import { assessLead, normalizeText } from '../lib/spam.js';

const esc = (s = '') =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Coerce any input to a trimmed, length-capped string (bots send numbers, arrays, huge payloads).
const str = (v, max = 200) => (v == null ? '' : String(v)).trim().slice(0, max);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// A callable number: 10 to 15 digits once spaces, dashes, parentheses and a leading + are ignored.
const validPhone = (p) => { const d = p.replace(/\D/g, ''); return d.length >= 10 && d.length <= 15; };

const CALL = 'Please call (661) 776-8635.';

// Supabase over its REST API (PostgREST), so no database driver is needed. The service-role key bypasses
// row level security and must only ever live in server-side environment variables (see .env.example).
// Database calls must never hold the form hostage: give up after a few seconds and fall through to email.
const DB_TIMEOUT_MS = 4000;
const DB_RECORD_TIMEOUT_MS = 2500; // bookkeeping after the email; must not eat the function's time budget
// Error responses can echo submitted values, so logs only get a short tag, never a message or body.
const errTag = (err) => String(err?.code || err?.name || 'error');
const orNull = (v) => (v === '' || v == null ? null : v);

const supabaseConfig = () => {
  const url = str(process.env.SUPABASE_URL, 300).replace(/\/+$/, '');
  const key = str(process.env.SUPABASE_SERVICE_ROLE_KEY, 600);
  return url && key ? { url, key } : null;
};

const supabase = async (db, path, init, ms) => {
  const res = await fetch(`${db.url}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: db.key,
      // Legacy service_role keys are JWTs and go in both headers; newer sb_secret_ keys go in apikey only.
      ...(db.key.startsWith('eyJ') && { Authorization: `Bearer ${db.key}` }),
      'Content-Type': 'application/json',
      ...init.headers
    },
    signal: AbortSignal.timeout(ms)
  });
  if (!res.ok) throw Object.assign(new Error('Supabase request failed'), { code: `HTTP_${res.status}` });
  return res;
};

const saveLead = async (db, l) => {
  const res = await supabase(db, 'leads?select=id', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({
      name: l.name,
      phone: l.phone,
      email: orNull(l.email),
      interest: orNull(l.timeline),
      plan: orNull(l.plan),
      community: orNull(l.community),
      contact_pref: orNull(l.contactPref),
      stage: orNull(l.stage),
      buy_window: orNull(l.when),
      budget: orNull(l.budget),
      first_time: l.firstTime,
      military: l.military,
      notes: orNull(l.notes),
      source: l.source,
      origin_domain: orNull(l.originDomain),
      // Suspected spam is kept (so a real buyer can be rescued from /hq/) but filed as spam and never emailed.
      ...(l.spam && { status: 'spam' }),
      raw: { tags: l.tags, ...(l.spam && { spam: l.spam }) }
    })
  }, DB_TIMEOUT_MS);
  const rows = await res.json();
  // Quarantined submissions have no email fallback: require the existing single-row
  // insert representation with a nonblank string id. Do not impose a UUID format.
  if (l.spam && (!Array.isArray(rows) || rows.length !== 1 ||
    typeof rows[0]?.id !== 'string' || !rows[0].id.trim())) return null;
  return rows?.[0]?.id || null;
};

const recordEmail = (db, id, sent, error) =>
  supabase(db, `leads?id=eq.${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ email_sent: sent, email_error: error })
  }, DB_RECORD_TIMEOUT_MS);

// Per-address limit on submissions, in memory (resets on redeploy; enough to stop a script hammering the form).
const RATE_LIMIT = 8;
const RATE_WINDOW_MS = 10 * 60_000;
const submissions = new Map();
const rateOk = (ip) => {
  const now = Date.now();
  const rec = submissions.get(ip);
  if (!rec || rec.resetAt <= now) { submissions.set(ip, { n: 1, resetAt: now + RATE_WINDOW_MS }); return true; }
  rec.n += 1;
  return rec.n <= RATE_LIMIT;
};
const sweeper = setInterval(() => { const now = Date.now(); for (const [k, v] of submissions) if (v.resetAt <= now) submissions.delete(k); }, RATE_WINDOW_MS);
if (sweeper.unref) sweeper.unref();
// Vercel sets x-forwarded-for; local tests and odd clients without it are simply not rate limited.
const clientIp = (req) => str(req.headers?.['x-forwarded-for'], 200).split(',')[0].trim();

// The same person sending the same message again within a day is a duplicate (or a spammer re-sending).
const isDuplicate = async (db, { email, notes }) => {
  const since = new Date(Date.now() - 864e5).toISOString();
  const res = await supabase(db, `leads?select=notes&email=eq.${encodeURIComponent(email)}&created_at=gte.${encodeURIComponent(since)}&limit=20`, {}, 2500);
  const want = normalizeText(notes);
  return (await res.json()).some((r) => normalizeText(r.notes ?? '') === want);
};

// A plain HTML form post (JavaScript off or blocked) gets a page back instead of raw JSON.
const isFormPost = (req) => /application\/x-www-form-urlencoded|multipart\/form-data/i.test(req.headers?.['content-type'] || '');

const reply = (req, res, code, body, unconfirmed = false) => {
  if (!isFormPost(req)) return res.status(code).json(body);
  if (body.success) {
    res.setHeader('Location', '/thank-you/');
    return res.status(303).end();
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(code).end(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${unconfirmed ? 'Request not confirmed' : 'Request not sent'} | Aspen II Homes</title>` +
    `<body style="font:18px/1.6 Georgia,serif;max-width:36rem;margin:15vh auto;padding:0 20px;color:#15302A;background:#F7F2E8">` +
    `<h1>${unconfirmed ? "We couldn't confirm your request." : "Your request didn't go through."}</h1><p>${esc(body.error)}</p>` +
    `<p><a href="tel:+16617768635">Call (661) 776-8635</a> or <a href="/contact/">go back to the form</a>.</p></body>`
  );
};

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed. Use POST.' });
  }
  const ip = clientIp(req);
  if (ip && !rateOk(ip)) {
    return reply(req, res, 429, { success: false, error: `Too many requests from your connection. ${CALL}` });
  }

  let data;
  try {
    data = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  } catch {
    return res.status(400).json({ success: false, error: 'Invalid request.' });
  }
  data = data && typeof data === 'object' ? data : {};

  try {
    const name = str(data.name, 100);
    const phone = str(data.phone, 40);
    const rawEmail = str(data.email, 150);
    const email = EMAIL.test(rawEmail) ? rawEmail : '';
    const community = str(data.community, 100);
    const timeline = str(data.timeline, 150);
    const plan = str(data.plan, 100);
    const ownLot = data.inquiryType === 'own-lot';
    const parcelLocation = str(data.parcelLocation, 300);
    const notes = [ownLot && `Parcel location: ${parcelLocation}`, str(data.notes, ownLot ? 2600 : 3000)].filter(Boolean).join('\n\n');
    const source = str(data.source, 100) || 'Website';
    const contactPref = str(data.contactPref, 20);
    const stage = str(data.stage, 60);
    const when = str(data.when, 40);
    const budget = str(data.budget, 40);
    const firstTime = str(data.firstTime, 5) === 'yes';
    const military = str(data.military, 5) === 'yes';
    // Short routing tags for the subject line, so the team can sort leads at a glance.
    const tags = [
      ownLot && 'Own lot feasibility',
      /reserve/i.test(timeline) && 'Sunset Retreat',
      /model/i.test(timeline) && 'Model pricing',
      (/financ/i.test(timeline) || firstTime) && 'Financing',
      (/military|\bVA\b/.test(timeline) || military) && 'Military/VA',
    ].filter(Boolean);

    // 1. Bot trap: if the hidden honeypot field is filled, pretend success.
    if (str(data.honeypot)) {
      return reply(req, res, 200, { success: true, message: 'Received' });
    }

    if (ownLot && (!parcelLocation || !when)) {
      return reply(req, res, 400, { success: false, error: 'Please enter your parcel location and choose a desired timeline.' });
    }

    // 2. Validate required inputs
    if (!name || !phone) {
      return reply(req, res, 400, {
        success: false,
        error: 'Missing required fields: name and phone number are required.'
      });
    }
    // The form marks phone required; make sure it is a real number, not a placeholder like "none" or "123".
    if (!validPhone(phone)) {
      return reply(req, res, 400, {
        success: false,
        error: 'Please enter a valid phone number, including area code, so we can reach you.'
      });
    }
    // The form marks email required; enforce it here too so a missing or malformed address can't slip past the browser check.
    if (!email) {
      return reply(req, res, 400, {
        success: false,
        error: 'Please enter a valid email address so we can reply.'
      });
    }

    const leadPayload = { timestamp: new Date().toISOString(), name, phone, email, community, timeline, plan, notes, source };

    // Log only non-identifying fields; names, phones, emails and notes stay out of hosting logs.
    console.log('[ASPEN II LEAD]', JSON.stringify({ timestamp: leadPayload.timestamp, source, plan, community }));

    // 3. Store the lead first (Supabase, see .env.example). If this fails the lead can still reach the
    // team by email, so a database problem is logged and the request carries on.
    const db = supabaseConfig();

    // Spam check (lib/spam.js). Suspected spam is stored with status "spam" and is not emailed.
    let duplicate = false;
    if (db && email) {
      try { duplicate = await isDuplicate(db, { email, notes }); } catch (err) { console.error('Duplicate check failed:', errTag(err)); }
    }
    const verdict = assessLead({
      name, notes, duplicate,
      elapsedMs: data.elapsedMs === '' || data.elapsedMs == null ? undefined : Number(data.elapsedMs)
    });
    const spam = verdict.spam ? { score: verdict.score, reasons: verdict.reasons } : null;
    if (spam) console.log('[ASPEN II SPAM]', JSON.stringify({ score: spam.score, source }));

    let leadId = null;
    if (db) {
      try {
        const originDomain = str(req.headers?.host, 100).toLowerCase().replace(/:\d+$/, '');
        leadId = await saveLead(db, {
          name, phone, email, timeline, plan, community, contactPref, stage, when, budget,
          firstTime, military, notes, source, originDomain, tags, spam
        });
      } catch (err) {
        console.error('Lead NOT stored in database:', errTag(err));
      }
    } else {
      console.error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set; lead will not be stored.');
    }

    // Stay quiet, but only acknowledge a quarantined submission with a confirmed save receipt.
    if (spam) {
      if (!leadId) {
        // A timeout or malformed receipt may follow a committed write. Do not claim
        // it was lost, retry automatically, or expose the internal classification.
        return reply(req, res, 503, { success: false, error: `We couldn't confirm your request was saved. ${CALL}` }, true);
      }
      return reply(req, res, 200, { success: true, message: 'Consultation request received successfully.', emailDispatched: false, saved: Boolean(leadId) });
    }

    // 4. Email the lead via Resend (see .env.example).
    // Until the domain is verified in Resend, RESEND_FROM must stay onboarding@resend.dev,
    // and Resend only delivers to the email address that owns the Resend account.
    const resendKey = process.env.RESEND_API_KEY;
    const destinationEmail = process.env.NOTIFICATION_EMAIL || 'Aspen2homes@gmail.com';
    const from = process.env.RESEND_FROM || 'Aspen II Homes <onboarding@resend.dev>';

    let emailSent = false;
    let emailError = null;

    if (resendKey) {
      const message = {
        from,
        ...(email && { reply_to: email }),
        subject: `[New Lead]${tags.map((t) => `[${t}]`).join('')} ${name} - ${plan || community || 'General Inquiry'}`,
        html: `
          <h2>New Aspen II Homes Lead</h2>
          <p><strong>Name:</strong> ${esc(name)}</p>
          <p><strong>Phone:</strong> <a href="tel:${esc(phone)}">${esc(phone)}</a></p>
          <p><strong>Email:</strong> ${email ? `<a href="mailto:${esc(email)}">${esc(email)}</a>` : 'Not provided'}</p>
          <p><strong>Interested in:</strong> ${esc(timeline)}</p>
          <p><strong>Model:</strong> ${esc(plan) || 'Not sure yet'}</p>
          <p><strong>Community:</strong> ${esc(community) || 'Not sure yet'}</p>
          <p><strong>Best way to reach:</strong> ${esc(contactPref) || 'Any'}</p>
          <p><strong>Stage:</strong> ${esc(stage) || 'Not given'} · <strong>Timeline:</strong> ${esc(when) || 'Not given'} · <strong>Budget:</strong> ${esc(budget) || 'Not given'}</p>
          <p><strong>Ask about:</strong> ${[firstTime && 'First-time buyer options', military && 'VA / military options'].filter(Boolean).join(', ') || 'Nothing extra'}</p>
          <p><strong>Notes:</strong><br>${notes ? esc(notes).replace(/\n/g, '<br>') : 'None'}</p>
          <hr>
          <small>From ${esc(source)} at ${leadPayload.timestamp}. Reply to this email to answer the buyer directly.</small>
        `
      };
      // One email per recipient, so one rejected address (e.g. Resend's test sender only
      // reaches the account owner) can't block delivery to the others.
      const recipients = destinationEmail.split(',').map((s) => s.trim()).filter(Boolean);
      const results = await Promise.all(recipients.map(async (to) => {
        try {
          const resendRes = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${resendKey}` },
            body: JSON.stringify({ ...message, to: [to] })
          });
          if (!resendRes.ok) console.error('Resend rejected the email:', resendRes.status, await resendRes.text());
          return resendRes.ok;
        } catch (err) {
          console.error('Resend dispatch error:', err.message);
          return false;
        }
      }));
      emailSent = results.some(Boolean);
      if (!emailSent) emailError = 'Resend rejected or unreachable';
    } else {
      console.error('RESEND_API_KEY is not set; lead not emailed.');
      emailError = 'RESEND_API_KEY not set';
    }

    // 5. Record how the email went on the stored lead, so unsent ones are easy to find.
    if (db && leadId) {
      try {
        await recordEmail(db, leadId, emailSent, emailError);
      } catch (err) {
        console.error('Could not record email outcome:', errTag(err));
      }
    }

    // 6. Only tell the visitor it failed when the lead was neither stored nor emailed.
    if (!emailSent && !leadId) {
      return resendKey
        ? reply(req, res, 502, { success: false, error: `Could not deliver your request. ${CALL}` })
        : reply(req, res, 503, { success: false, error: `Our form is temporarily unavailable. ${CALL}` });
    }
    if (!emailSent) console.error('Lead stored but NOT emailed. Find it with: select * from public.leads where not email_sent;');

    return reply(req, res, 200, {
      success: true,
      message: 'Consultation request received successfully.',
      emailDispatched: emailSent,
      saved: Boolean(leadId)
    });
  } catch (error) {
    console.error('Lead processing error:', error);
    return reply(req, res, 500, { success: false, error: `Something went wrong. ${CALL}` });
  }
}
