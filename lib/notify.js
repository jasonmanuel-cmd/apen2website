import { createHash } from 'node:crypto';

// Temporary staff-only delivery hold. Remove the digest to resume future sends.
// Apply after resolving the fallback so an all-held list never falls back again.
const heldStaff = new Set(['7969b7c9a171d60f7a03f1b6ff68ae0368f42775a774d4cc9284874b3df40166']);
export function staffRecipients(configured = process.env.NOTIFICATION_EMAIL, holds = heldStaff) {
  return (configured || 'Aspen2homes@gmail.com').split(',').map((s) => s.trim()).filter((entry) => {
    if (!entry) return false;
    const address = (entry.match(/<([^<>]+)>/)?.[1] ?? entry).trim().toLowerCase();
    const gmail = address.match(/^([^@]+)@(?:gmail|googlemail)\.com$/);
    const canonical = gmail ? gmail[1].split('+')[0].replace(/[."]/g, '') + '@gmail.com' : address;
    return !holds.has(createHash('sha256').update(canonical).digest('hex'));
  });
}

// Staff email through Resend, shared by the chat endpoints. Same environment variables as api/lead.js.
// One email per recipient, so one rejected address can't block the others. Never throws: a notification
// failure must not break a conversation. Returns true when at least one email was accepted.
export const esc = (s = '') =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export async function notifyStaff({ subject, html, replyTo }) {
  const key = process.env.RESEND_API_KEY;
  if (!key) { console.error('RESEND_API_KEY is not set; staff not emailed.'); return false; }
  const from = process.env.RESEND_FROM || 'Aspen II Homes <onboarding@resend.dev>';
  const to = staffRecipients();
  const results = await Promise.all(to.map(async (addr) => {
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ from, to: [addr], subject, html, ...(replyTo && { reply_to: replyTo }) }),
        signal: AbortSignal.timeout(5000)
      });
      if (!r.ok) console.error('Resend rejected the email:', r.status);
      return r.ok;
    } catch (err) {
      console.error('Resend dispatch error:', String(err?.name || 'error'));
      return false;
    }
  }));
  return results.some(Boolean);
}
