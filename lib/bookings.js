// What happens around a consultation request: which times are taken, and putting it on the calendar.
const calendar = require('./outlook-calendar');

const SLOTS = ['9:00 AM', '9:30 AM', '10:00 AM', '10:30 AM', '11:00 AM', '11:30 AM', '1:00 PM', '1:30 PM', '2:00 PM', '2:30 PM', '3:00 PM', '3:30 PM', '4:00 PM', '4:30 PM'];

// Slots already requested on the website, plus anything busy on the Outlook calendar.
// If Outlook cannot be reached, booking still works (only website requests are considered).
async function takenSlots(db, date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return [];
  const taken = new Set(db.prepare("SELECT preferred_time FROM bookings WHERE preferred_date = ? AND status != 'cancelled'").all(date).map(r => r.preferred_time));
  if (calendar.configured()) {
    try {
      const busy = await calendar.busyOn(date);
      for (const s of SLOTS) if (calendar.overlaps(s, busy)) taken.add(s);
    } catch (e) { console.error('Calendar availability check failed:', e.message); }
  }
  return SLOTS.filter(s => taken.has(s));
}

// Put one booking on the calendar (once). Returns { status: 'added' | 'off' | 'failed', error }.
async function putOnCalendar(db, id) {
  if (!calendar.configured()) return { status: 'off' };
  const b = db.prepare('SELECT * FROM bookings WHERE id = ?').get(id);
  if (!b) return { status: 'failed', error: 'Booking not found' };
  if (b.calendar_event_id) return { status: 'added', joinUrl: b.online_url };
  try {
    const ev = await calendar.addBooking(b);
    db.prepare('UPDATE bookings SET calendar_event_id = ?, online_url = ? WHERE id = ?').run(ev.id, ev.joinUrl, id);
    return { status: 'added', joinUrl: ev.joinUrl };
  } catch (e) {
    console.error('Calendar add failed for booking', id, e.message);
    return { status: 'failed', error: e.message };
  }
}

// Upcoming requests that are not on the calendar yet (made before it was connected, or during an outage).
async function syncUpcoming(db) {
  if (!calendar.configured()) return { added: 0, failed: 0 };
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Halifax' });
  const rows = db.prepare("SELECT id FROM bookings WHERE calendar_event_id IS NULL AND status != 'cancelled' AND preferred_date >= ?").all(today);
  let added = 0, failed = 0;
  for (const r of rows) ((await putOnCalendar(db, r.id)).status === 'added' ? added++ : failed++);
  return { added, failed };
}

module.exports = { SLOTS, takenSlots, putOnCalendar, syncUpcoming };
