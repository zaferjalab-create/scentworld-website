// Owner notifications for consultation bookings and quote requests: every
// field the customer gave, laid out so the owner can call or reply straight
// from the email. (The old one-line notices dropped the phone number.)
const { sendOwnerAlert, escapeHtml } = require('./email');
const calendar = require('./outlook-calendar');

const v = x => (x == null || String(x).trim() === '' ? null : String(x).trim());

// "2026-10-24" -> "Saturday, October 24, 2026" (date-only, no timezone shift)
function niceDate(d) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d || ''));
  if (!m) return v(d) || '—';
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).toLocaleDateString('en-CA', { timeZone: 'UTC', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
}

function rowsText(rows) {
  return rows.map(([k, val]) => `${k}: ${val == null ? '—' : val}`).join('\n');
}

function rowsHtml(rows) {
  const td = 'padding:6px 12px 6px 0;vertical-align:top;border-bottom:1px solid #eee';
  return `<table style="border-collapse:collapse;font-size:15px">${rows.map(([k, val, html]) =>
    `<tr><td style="${td};color:#777;white-space:nowrap">${escapeHtml(k)}</td><td style="${td}">${html || (val == null ? '—' : escapeHtml(String(val)))}</td></tr>`).join('')}</table>`;
}

function contactRows(p) {
  const email = v(p.email), phone = v(p.phone);
  return [
    ['Name', `${v(p.first_name) || ''} ${v(p.last_name) || ''}`.trim() || null],
    ['Email', email, email && `<a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a>`],
    ['Phone', phone, phone && `<a href="tel:${escapeHtml(phone)}">${escapeHtml(phone)}</a>`],
  ];
}

// The alert shows the customer's name as the sender; the address stays ours (anything else is junked as spoofing).
const senderName = p => {
  const n = `${v(p.first_name) || ''} ${v(p.last_name) || ''}`.replace(/[^\p{L}\p{N} .'-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return `"${n || 'Website visitor'} via Scent World" <alerts@scentworld.ca>`;
};

// One subject and one thread id for the alert and the customer's own confirmation, so replies from
// either side gather in the same conversation.
function bookingThread(b) {
  const who = `${v(b.first_name) || ''} ${v(b.last_name) || ''}`.trim();
  const id = `<booking-${b.id || 0}-${String(b.created_at || '').replace(/\D/g, '')}@scentworld.ca>`;
  return {
    subject: `Scent World consultation: ${who}${v(b.business_name) ? ' (' + v(b.business_name) + ')' : ''}, ${v(b.email)}, ${niceDate(b.preferred_date)} ${v(b.preferred_time) || ''}`.replace(/(https?:\/\/|www\.)\S+/gi, '').replace(/[\r\n]+/g, ' ').trim().slice(0, 180), // no links: this subject also goes to whatever address was typed
    headers: { References: id, 'In-Reply-To': id },
  };
}

// Everything here gets quoted back to the customer when the owner presses Reply: no internal notes.
function wrapHtml(title, subtitle, rows, message) {
  return `<div style="font-family:Arial,sans-serif;max-width:620px;color:#222">
  <h2 style="margin:0 0 4px">${escapeHtml(title)}</h2>
  <div style="color:#777;font-size:13px;margin-bottom:16px">${escapeHtml(subtitle)}</div>
  ${rowsHtml(rows)}
  <h3 style="margin:20px 0 6px;font-size:14px;letter-spacing:1px">THEIR MESSAGE</h3>
  <div style="font-size:15px;line-height:1.5;background:#f6f3ee;padding:12px 14px;border-radius:4px;white-space:pre-wrap">${message ? escapeHtml(message) : '<span style="color:#999">(no message)</span>'}</div>
</div>`;
}

function bookingEmail(b, cal = {}) {
  const rows = [
    ...contactRows(b),
    ['Business', v(b.business_name)],
    ['Requested time', `${niceDate(b.preferred_date)} at ${v(b.preferred_time) || '—'} (Halifax time)`],
    ['Meeting', b.meeting_type === 'in_person' ? 'In person' + (v(b.meeting_address) ? ' at ' + v(b.meeting_address) : ' at our Quinpool Road office') : 'Microsoft Teams'],
    ['Topic', v(b.topic) || 'General consultation'],
    ['Type of space', v(b.space_type)],
    ['Size of space', v(b.space_size)],
  ];
  const note = cal.status === 'added' ? 'Received through scentworld.ca. The time is held on the calendar.'
    : cal.status === 'failed' ? 'Received through scentworld.ca. NOT on the calendar yet: please add it (file attached).'
    : 'Received through scentworld.ca. Open the attached file to add it to the calendar.';
  return {
    ...bookingThread(b),
    text: `NEW CONSULTATION REQUEST\n${note}\n\n${rowsText(rows)}\n\nTHEIR MESSAGE\n${v(b.message) || '(no message)'}\n`,
    html: wrapHtml('New consultation request', note, rows, v(b.message)),
    from: senderName(b),
    ...(cal.status === 'added' ? {} : icsAttachment(b)),
  };
}

// A calendar file for the alert when the site could not place the event itself.
function icsAttachment(b) {
  const start = calendar.minutesOf(b.preferred_time);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(b.preferred_date || '');
  if (start == null || !m) return {};
  const pad = n => String(n).padStart(2, '0');
  const stamp = mins => `${m[1]}${m[2]}${m[3]}T${pad(Math.floor(mins / 60))}${pad(mins % 60)}00`;
  const clean = s => String(s || '').replace(/[\r\n]+/g, ' ').replace(/([\\;,])/g, '\\$1');
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Scent World Canada//Website//EN', 'METHOD:PUBLISH',
    'BEGIN:VTIMEZONE', 'TZID:America/Halifax',
    'BEGIN:STANDARD', 'DTSTART:19701101T020000', 'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU', 'TZOFFSETFROM:-0300', 'TZOFFSETTO:-0400', 'END:STANDARD',
    'BEGIN:DAYLIGHT', 'DTSTART:19700308T020000', 'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU', 'TZOFFSETFROM:-0400', 'TZOFFSETTO:-0300', 'END:DAYLIGHT',
    'END:VTIMEZONE',
    'BEGIN:VEVENT', `UID:sw-booking-${b.id || 0}-${stamp(start)}@scentworld.ca`, `DTSTAMP:${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}`,
    `DTSTART;TZID=America/Halifax:${stamp(start)}`, `DTEND;TZID=America/Halifax:${stamp(start + calendar.SLOT_MINUTES)}`,
    `SUMMARY:${clean('Consultation: ' + (b.first_name || '') + ' ' + (b.last_name || ''))}`,
    `DESCRIPTION:${clean([b.business_name, b.phone, b.email].filter(Boolean).join(' / '))}`,
    `LOCATION:${clean(b.meeting_type === 'in_person' ? b.meeting_address || calendar.OFFICE : 'Microsoft Teams')}`,
    'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  return { attachments: [{ filename: 'consultation.ics', content: Buffer.from(ics).toString('base64') }] };
}

function quoteEmail(c) {
  const rows = [
    ...contactRows(c),
    ['Customer type', v(c.customer_type)],
    ['Interested in', v(c.product_interest)],
  ];
  const who = `${v(c.first_name) || ''} ${v(c.last_name) || ''}`.trim();
  return {
    subject: `Scent World quote request: ${who}, ${v(c.email)}${v(c.product_interest) ? ', ' + v(c.product_interest) : ''}`,
    from: senderName(c),
    text: `NEW QUOTE REQUEST\n\n${rowsText(rows)}\n\nTHEIR MESSAGE\n${v(c.message) || '(no message)'}\n`,
    html: wrapHtml('New quote request', 'Received through scentworld.ca.', rows, v(c.message)),
  };
}

function send(mail, replyTo) {
  const { from, headers, attachments } = mail;
  return sendOwnerAlert(mail.subject, mail.html, mail.text, v(replyTo), { from, headers, attachments });
}

module.exports = {
  bookingEmail, quoteEmail, niceDate, bookingThread,
  notifyBooking: (b, cal) => send(bookingEmail(b, cal), b.email),
  notifyQuote: c => send(quoteEmail(c), c.email),
};
