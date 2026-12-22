// Consultations on the company's Outlook calendar (Microsoft 365, through Microsoft Graph).
//
// A request blocks the slot right away as "tentative" (no invitation goes out). Pressing Confirm in
// the admin turns it "busy" and invites the customer, who gets the Teams link from Outlook.
//
// Needs an app registration in the company's Microsoft tenant with the APPLICATION permission
// Calendars.ReadWrite, and these variables: MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET
// (MS_CALENDAR_MAILBOX defaults to hello@scentworld.ca). Without them every call is skipped.

const SLOT_MINUTES = 30;
const ZONE = 'Atlantic Standard Time'; // Outlook's name for Halifax time (includes daylight saving)
const OFFICE = '6156 Quinpool Road, Halifax, NS';

const env = k => String(process.env[k] || '').trim();
const configured = () => !!(env('MS_TENANT_ID') && env('MS_CLIENT_ID') && env('MS_CLIENT_SECRET'));
const mailbox = () => env('MS_CALENDAR_MAILBOX') || 'hello@scentworld.ca';
const graphUrl = () => env('MS_GRAPH_URL') || 'https://graph.microsoft.com/v1.0';
const loginUrl = () => env('MS_LOGIN_URL') || 'https://login.microsoftonline.com';

let cached = null; // { token, expires, key }
async function token() {
  const key = env('MS_TENANT_ID') + '|' + env('MS_CLIENT_ID') + '|' + env('MS_CLIENT_SECRET');
  if (cached && cached.key === key && cached.expires > Date.now() + 60000) return cached.token;
  const res = await fetch(`${loginUrl()}/${encodeURIComponent(env('MS_TENANT_ID'))}/oauth2/v2.0/token`, {
    method: 'POST', signal: AbortSignal.timeout(8000),
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env('MS_CLIENT_ID'), client_secret: env('MS_CLIENT_SECRET'), scope: 'https://graph.microsoft.com/.default' }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error('Microsoft sign-in failed: ' + String(data.error_description || data.error || res.status).split('\r\n')[0]);
  cached = { key, token: data.access_token, expires: Date.now() + (data.expires_in || 3600) * 1000 };
  return cached.token;
}

async function graph(method, path, body) {
  const res = await fetch(`${graphUrl()}/users/${encodeURIComponent(mailbox())}${path}`, {
    method, signal: AbortSignal.timeout(10000),
    headers: { Authorization: 'Bearer ' + (await token()), 'Content-Type': 'application/json', Prefer: `outlook.timezone="${ZONE}"` },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204 || (method === 'DELETE' && res.status === 404)) return {};
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error('Outlook calendar: ' + (data.error?.message || res.status));
  return data;
}

// "11:30 AM" -> minutes after midnight (null if unreadable)
function minutesOf(time) {
  const m = /^\s*(\d{1,2}):(\d{2})\s*([AP]M)\s*$/i.exec(String(time || ''));
  if (!m) return null;
  return ((+m[1] % 12) + (/pm/i.test(m[3]) ? 12 : 0)) * 60 + +m[2];
}
const pad = n => String(n).padStart(2, '0');
const at = (date, mins) => `${date}T${pad(Math.floor(mins / 60))}:${pad(mins % 60)}:00`;
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nameOf = b => `${b.first_name || ''} ${b.last_name || ''}`.trim();

// The customer is invited to this event once confirmed, so it only holds what they may see.
function eventFor(b) {
  const start = minutesOf(b.preferred_time);
  if (start == null || !/^\d{4}-\d{2}-\d{2}$/.test(b.preferred_date || '')) throw new Error('Booking has no readable date and time');
  const teams = b.meeting_type !== 'in_person';
  return {
    subject: `Scent World consultation: ${nameOf(b)}${b.business_name ? ' (' + b.business_name + ')' : ''}`,
    body: { contentType: 'HTML', content: `<p>Scent World Canada consultation (30 minutes).</p><p>${esc(nameOf(b))}${b.business_name ? ', ' + esc(b.business_name) : ''}<br>${esc(b.phone || '')}<br>Topic: ${esc(b.topic || 'General consultation')}</p><p>Scent World Canada: (902) 707-0807</p>` },
    start: { dateTime: at(b.preferred_date, start), timeZone: ZONE },
    end: { dateTime: at(b.preferred_date, start + SLOT_MINUTES), timeZone: ZONE },
    location: { displayName: teams ? 'Microsoft Teams' : (b.meeting_address || OFFICE) },
    showAs: b.status === 'confirmed' ? 'busy' : 'tentative',
    ...(teams ? { isOnlineMeeting: true, onlineMeetingProvider: 'teamsForBusiness' } : {}),
    transactionId: `sw-booking-${b.id}-${String(b.created_at || '').replace(/\D/g, '')}`, // a retry never makes a duplicate
  };
}

async function addBooking(b) {
  const ev = await graph('POST', '/events', eventFor(b));
  return { id: ev.id, joinUrl: ev.onlineMeeting?.joinUrl || null };
}

// Mark busy and invite the customer (Outlook emails them the invitation).
const confirmBooking = b => graph('PATCH', '/events/' + encodeURIComponent(b.calendar_event_id), {
  showAs: 'busy',
  attendees: [{ emailAddress: { address: b.email, name: nameOf(b) }, type: 'required' }],
});
const removeBooking = eventId => graph('DELETE', '/events/' + encodeURIComponent(eventId));

// Everything on that day that is not "free", as [startMinutes, endMinutes].
async function busyOn(date) {
  const day = d => new Date(Date.parse(date + 'T00:00:00Z') + d * 86400000).toISOString();
  const data = await graph('GET', `/calendarView?startDateTime=${day(-1)}&endDateTime=${day(2)}&$select=start,end,showAs,isCancelled&$top=200`);
  const mins = iso => {
    const [d, t] = String(iso).split('T');
    if (d < date) return 0;
    if (d > date) return 24 * 60;
    return +t.slice(0, 2) * 60 + +t.slice(3, 5);
  };
  return (data.value || []).filter(e => !e.isCancelled && e.showAs !== 'free')
    .map(e => [mins(e.start.dateTime), mins(e.end.dateTime)]).filter(([s, e]) => e > s);
}

const overlaps = (time, busy) => {
  const s = minutesOf(time);
  return s != null && busy.some(([a, b]) => s < b && s + SLOT_MINUTES > a);
};

module.exports = { SLOT_MINUTES, OFFICE, configured, mailbox, minutesOf, eventFor, addBooking, confirmBooking, removeBooking, busyOn, overlaps };
