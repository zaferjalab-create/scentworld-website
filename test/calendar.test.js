// Consultations on the Outlook calendar, with a stand-in for Microsoft Graph and Resend.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const graphCalls = [];
let events = [];       // what calendarView returns
let graphDown = false;
const graphServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    const json = (o, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url.includes('/oauth2/v2.0/token')) return json({ access_token: 't', expires_in: 3600 });
    graphCalls.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
    if (graphDown) return json({ error: { message: 'down' } }, 500);
    if (req.url.includes('/calendarView')) return json({ value: events });
    if (req.method === 'POST') return json({ id: 'evt-' + graphCalls.length, onlineMeeting: { joinUrl: 'https://teams.example/join' } }, 201);
    if (req.method === 'DELETE') { res.writeHead(204); return res.end(); }
    json({});
  });
}).listen(0);

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-cal-test-'));
Object.assign(process.env, {
  DATA_DIR, ADMIN_EMAIL: 'test-admin@example.com', ADMIN_PASSWORD: 'test-only-password-123', ADMIN_PATH: 'admin',
  SESSION_SECRET: 'test-session-secret', STRIPE_SECRET_KEY: 'sk_test_dummy', RESEND_API_KEY: 'test', NODE_ENV: 'test',
  MS_TENANT_ID: 'tenant', MS_CLIENT_ID: 'client', MS_CLIENT_SECRET: 'secret',
  MS_GRAPH_URL: `http://127.0.0.1:${graphServer.address().port}`, MS_LOGIN_URL: `http://127.0.0.1:${graphServer.address().port}`,
});
// Resend is captured instead of called.
const mails = [];
const realFetch = global.fetch;
global.fetch = (url, opts) => {
  if (String(url).startsWith('https://api.resend.com')) {
    mails.push(JSON.parse(opts.body));
    return Promise.resolve(new Response(JSON.stringify({ id: 'x' }), { status: 200 }));
  }
  return realFetch(url, opts);
};
const log = console.log, err = console.error;
console.log = () => {}; console.error = () => {};
require('../setup');
const app = require('../server');
const db = require('../database');

let server, BASE, cookie;
before(async () => {
  await new Promise(r => { server = app.listen(0, r); });
  BASE = `http://127.0.0.1:${server.address().port}`;
  const r = await fetch(BASE + '/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }) });
  cookie = r.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
});
after(() => {
  server.close(); graphServer.close(); db.close();
  console.log = log; console.error = err;
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

const request = async (method, p, body) => {
  const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie || '' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json() };
};
const form = extra => ({ first_name: 'Martin', last_name: 'Test', email: 'martin@example.com', phone: '5145550100', business_name: 'Cafe', preferred_date: '2027-01-11', preferred_time: '11:30 AM', meeting_type: 'teams', ...extra });
const bookingMails = () => mails.filter(m => m.subject.startsWith('Scent World consultation'));
const until = async fn => { for (let i = 0; i < 100 && !fn(); i++) await new Promise(r => setTimeout(r, 20)); assert.ok(fn()); };

test('a request blocks the calendar at once, without inviting anyone yet', async () => {
  assert.equal((await request('POST', '/api/booking', form())).status, 200);
  await until(() => bookingMails().length === 2);
  const made = graphCalls.find(c => c.method === 'POST').body;
  assert.equal(made.start.dateTime, '2027-01-11T11:30:00');
  assert.equal(made.end.dateTime, '2027-01-11T12:00:00');
  assert.equal(made.showAs, 'tentative');
  assert.equal(made.isOnlineMeeting, true);
  assert.equal(made.attendees, undefined);
  const row = db.prepare('SELECT * FROM bookings').get();
  assert.ok(row.calendar_event_id);
  assert.equal(row.online_url, 'https://teams.example/join');

  const alert = bookingMails().find(m => m.from.includes('alerts@'));
  const confirmation = bookingMails().find(m => m !== alert);
  assert.equal(alert.from, '"Martin Test via Scent World" <alerts@scentworld.ca>');
  assert.equal(alert.reply_to, 'martin@example.com');
  assert.ok(alert.subject.includes('martin@example.com'));
  assert.equal(confirmation.subject, alert.subject, 'same conversation');
  assert.equal(confirmation.headers.References, alert.headers.References);
  assert.ok(!/admin|Reply to this customer/i.test(alert.html), 'nothing internal gets quoted to the customer');
  assert.equal(alert.attachments, undefined);
});

test('taken and busy times are refused; in person keeps the address', async () => {
  assert.equal((await request('POST', '/api/booking', form({ email: 'other@example.com' }))).status, 409, 'already requested');
  events = [{ showAs: 'busy', start: { dateTime: '2027-01-11T14:15:00.0000000' }, end: { dateTime: '2027-01-11T15:00:00.0000000' } },
    { showAs: 'free', start: { dateTime: '2027-01-11T09:00:00.0000000' }, end: { dateTime: '2027-01-11T10:00:00.0000000' } }];
  const { data } = await request('GET', '/api/booking/taken?date=2027-01-11');
  assert.deepEqual(data.taken, ['11:30 AM', '2:00 PM', '2:30 PM']);
  events = [];
  assert.equal((await request('POST', '/api/booking', form({ preferred_time: '1:00 PM', meeting_type: 'in_person', meeting_address: '1 Main St' }))).status, 200);
  await until(() => graphCalls.filter(c => c.method === 'POST').length === 2);
  const made = graphCalls.filter(c => c.method === 'POST')[1].body;
  assert.equal(made.location.displayName, '1 Main St');
  assert.equal(made.isOnlineMeeting, undefined);
});

test('Confirm invites the customer once; delete removes the event', async () => {
  const row = db.prepare("SELECT * FROM bookings WHERE preferred_time = '11:30 AM'").get();
  const patches = () => graphCalls.filter(c => c.method === 'PATCH');
  assert.equal((await request('PATCH', `/api/admin/bookings/${row.id}`, { status: 'confirmed' })).data.invited, true);
  await request('PATCH', `/api/admin/bookings/${row.id}`, { status: 'confirmed' });
  assert.equal(patches().length, 1);
  assert.equal(patches()[0].body.showAs, 'busy');
  assert.equal(patches()[0].body.attendees[0].emailAddress.address, 'martin@example.com');
  await request('DELETE', `/api/admin/bookings/${row.id}`);
  assert.ok(graphCalls.some(c => c.method === 'DELETE'));
});

test('an invitation that never went out can still be sent with Confirm', async () => {
  const row = db.prepare("SELECT * FROM bookings WHERE preferred_time = '1:00 PM'").get();
  db.prepare("UPDATE bookings SET status = 'confirmed' WHERE id = ?").run(row.id); // confirmed before any invite
  const patches = () => graphCalls.filter(c => c.method === 'PATCH').length;
  const sent = patches();
  graphDown = true;
  assert.equal((await request('PATCH', `/api/admin/bookings/${row.id}`, { status: 'confirmed' })).data.invited, false);
  graphDown = false;
  assert.equal((await request('PATCH', `/api/admin/bookings/${row.id}`, { status: 'confirmed' })).data.invited, true);
  await request('PATCH', `/api/admin/bookings/${row.id}`, { status: 'confirmed' });
  assert.equal(patches(), sent + 2, 'one failed try, one sent, nothing after');
});

test('if Outlook is down the request still arrives, flagged, with a calendar file', async () => {
  graphDown = true; mails.length = 0;
  assert.equal((await request('POST', '/api/booking', form({ preferred_date: '2027-01-12' }))).status, 200);
  await until(() => bookingMails().length === 2);
  const alert = bookingMails().find(m => m.from.includes('alerts@'));
  assert.match(alert.text, /NOT on the calendar/);
  const ics = Buffer.from(alert.attachments[0].content, 'base64').toString();
  assert.match(ics, /DTSTART;TZID=America\/Halifax:20270112T113000/);
  graphDown = false;
  const sync = await request('POST', '/api/admin/calendar/sync');
  assert.equal(sync.data.success, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bookings WHERE calendar_event_id IS NULL').get().n, 0, 'the missed one is added later');
});
