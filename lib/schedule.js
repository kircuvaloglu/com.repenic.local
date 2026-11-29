'use strict';

/**
 * Week program codec for DP 28.
 * Base64 of 7 days x 6 switch points x 4 bytes: [hour, minute, temp_hi, temp_lo] (temp x10 °C).
 * Day 1 is assumed to be Monday (Tuya convention).
 */

const DAYS = 7;
const POINTS = 6;
const DAY_NAMES = ['Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cmt', 'Paz'];

function decode(b64) {
  const buf = Buffer.from(String(b64), 'base64');
  if (buf.length !== DAYS * POINTS * 4) throw new Error(`Unexpected program length ${buf.length}`);
  const days = [];
  for (let d = 0; d < DAYS; d++) {
    const points = [];
    for (let p = 0; p < POINTS; p++) {
      const o = (d * POINTS + p) * 4;
      points.push({ hour: buf[o], minute: buf[o + 1], temp: buf.readUInt16BE(o + 2) / 10 });
    }
    days.push(points);
  }
  return days;
}

function encode(days) {
  const buf = Buffer.alloc(DAYS * POINTS * 4);
  days.forEach((points, d) => points.forEach((pt, p) => {
    const o = (d * POINTS + p) * 4;
    buf[o] = pt.hour;
    buf[o + 1] = pt.minute;
    buf.writeUInt16BE(Math.round(pt.temp * 10), o + 2);
  }));
  return buf.toString('base64');
}

const pad = n => String(n).padStart(2, '0');
const formatDay = points => points.map(pt => `${pad(pt.hour)}:${pad(pt.minute)}=${pt.temp}`).join(', ');

/** Human readable summary, collapsing identical days. */
function format(days) {
  const groups = [];
  days.forEach((points, d) => {
    const text = formatDay(points);
    const last = groups[groups.length - 1];
    if (last && last.text === text) last.to = d;
    else groups.push({ from: d, to: d, text });
  });
  return groups.map(g => {
    const label = g.from === g.to ? DAY_NAMES[g.from] : `${DAY_NAMES[g.from]}–${DAY_NAMES[g.to]}`;
    return `${label}: ${g.text}`;
  }).join(' | ');
}

/** Parse "06:00=20, 08:00=15, ..." into exactly six switch points. */
function parseDay(text) {
  const parts = String(text).split(/[,;\n]+/).map(s => s.trim()).filter(Boolean);
  if (parts.length !== POINTS) throw new Error(`Exactly ${POINTS} switch points are needed, got ${parts.length}`);
  let previous = -1;
  return parts.map(part => {
    const m = part.match(/^(\d{1,2})[:.](\d{2})\s*=\s*(\d{1,2}(?:[.,]\d)?)$/);
    if (!m) throw new Error(`Cannot read "${part}", use HH:MM=TEMP`);
    const hour = Number(m[1]);
    const minute = Number(m[2]);
    const temp = Number(m[3].replace(',', '.'));
    if (hour > 23 || minute > 59) throw new Error(`Invalid time "${part}"`);
    if (temp < 5 || temp > 40) throw new Error(`Temperature must be 5–40 °C in "${part}"`);
    const minutes = hour * 60 + minute;
    if (minutes <= previous) throw new Error('Switch points must be in chronological order');
    previous = minutes;
    return { hour, minute, temp: Math.round(temp * 2) / 2 };
  });
}

/** Day indexes (0 = Monday) for a flow card selection. */
function selectDays(selection) {
  if (selection === 'all') return [0, 1, 2, 3, 4, 5, 6];
  if (selection === 'weekdays') return [0, 1, 2, 3, 4];
  if (selection === 'weekend') return [5, 6];
  return [Number(selection) - 1];
}

module.exports = { decode, encode, format, parseDay, selectDays };
