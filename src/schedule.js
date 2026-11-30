'use strict';

/*
 * Daily report times ("HH:MM" in a time zone, e.g. ["12:00"] in Asia/Shanghai).
 * A report is due when the most recent scheduled time is later than the last report, so a monitor
 * that was down at 12:00 sends the report as soon as it is back.
 */

// UTC offset (ms) of `tz` at the instant `atMs`.
function tzOffsetMs(tz, atMs) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(atMs)).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return Math.round((asUtc - atMs) / 60000) * 60000;
}

function parseTimes(times) {
  return (times || []).map((t) => {
    const m = String(t).match(/^(\d{1,2}):(\d{2})$/);
    if (!m || +m[1] > 23 || +m[2] > 59) throw new Error(`bad report time "${t}", expected HH:MM`);
    return [+m[1], +m[2]];
  });
}

// Scheduled instants (ms) on the local days around nowMs, sorted.
function candidates(nowMs, times, tz) {
  const out = [];
  for (const dayShift of [-1, 0, 1]) {
    const at = nowMs + dayShift * 86400000;
    const off = tzOffsetMs(tz, at);
    const local = new Date(at + off); // fields of this Date in UTC = local fields in tz
    for (const [h, m] of parseTimes(times)) {
      const localMs = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), h, m);
      out.push(localMs - tzOffsetMs(tz, localMs - off));
    }
  }
  return out.sort((a, b) => a - b);
}

// Most recent scheduled instant <= nowMs.
function latestScheduled(nowMs, times, tz) {
  return candidates(nowMs, times, tz).filter((t) => t <= nowMs).pop();
}

// Next scheduled instant > nowMs.
function nextScheduled(nowMs, times, tz) {
  return candidates(nowMs, times, tz).find((t) => t > nowMs);
}

module.exports = { latestScheduled, nextScheduled, parseTimes, tzOffsetMs };
