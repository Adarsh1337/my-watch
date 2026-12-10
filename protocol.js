// DailyFit watch protocol (decoded from DailyFit 1.7.8 and live captures).
// Packet: 02 | cmd | len | payload[len] | CRC-16/KERMIT(len + payload), big-endian.
// Commands are written to AE01 (write without response); replies arrive on AE02 (notify).

export const SERVICE = 0xae00;
export const CMD_CHAR = 0xae01;
export const REPLY_CHAR = 0xae02;

export const CMD = {
  ACK: 0x01,          // watch -> app: [cmd, status]; app -> watch to ack a 0x13 push
  GET_TIME: 0x02,     // -> 4-byte watch time
  SET_TIME: 0x03,     // 4-byte watch time
  HISTORY_COUNT: 0x05, // [type] -> [type, count(4)]
  HISTORY_ITEM: 0x06, // [type, index] -> [type, index, time(4), value...]
  TODAY: 0x07,        // -> steps(4) distance_m(4) calories*1000(4)
  VERSION: 0x09,      // -> ASCII firmware + hardware version
  SETTINGS: 0x0a,     // 15-byte settings block
  SEDENTARY: 0x0d,    // [enabled, minutes]
  FIND: 0x0e,
  MEASURE: 0x12,      // [type, 1=start | 0=stop]
  LIVE: 0x13,         // watch -> app: [type, value...]
  BATTERY: 0x17,
  DIAL_INFO: 0x20,
};

export const HISTORY = { steps: 1, heart: 2, pressure: 5, oxygen: 6, sleep: 7 };
export const MEASURE = { heart: 1, pressure: 2, oxygen: 3 };

export function crc16kermit(bytes) {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ 0x8408 : crc >>> 1;
  }
  return crc;
}

export function buildPacket(cmd, payload = []) {
  const body = [payload.length, ...payload];
  const crc = crc16kermit(body);
  return Uint8Array.from([0x02, cmd, ...body, crc >> 8, crc & 0xff]);
}

export function parsePacket(data) {
  const d = data instanceof Uint8Array ? data : Uint8Array.from(data);
  if (d.length < 5 || d[0] !== 0x02) return null;
  const n = d[2];
  if (d.length !== 5 + n) return null;
  const crc = (d[d.length - 2] << 8) | d[d.length - 1];
  if (crc16kermit(d.subarray(2, 3 + n)) !== crc) return null;
  return { cmd: d[1], payload: d.slice(3, 3 + n) };
}

export const u32 = (p, i) => ((p[i] << 24) | (p[i + 1] << 16) | (p[i + 2] << 8) | p[i + 3]) >>> 0;
export const u16 = (p, i) => (p[i] << 8) | p[i + 1];
export const be32 = (v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];

// The firmware assumes China time: the app sends local wall-clock time as if it were UTC+8.
const CHINA = 8 * 3600;

export function dateToWatchTs(date) {
  return Math.floor(date.getTime() / 1000) - date.getTimezoneOffset() * 60 - CHINA;
}

export function watchTsToDate(ts) {
  const u = new Date((ts + CHINA) * 1000);
  return new Date(u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate(),
    u.getUTCHours(), u.getUTCMinutes(), u.getUTCSeconds());
}

// Settings block, byte by byte (DailyFit sa1.m):
// 0, dial, 0, 24h, raise-to-wake, language, silent, 0, 23, right hand,
// sedentary minutes, brightness, 0, notification bits A, notification bits B
export const LANGUAGES = {
  English: 0, Hindi: 14, "Chinese (simplified)": 1, French: 3, German: 4, Russian: 5,
  Turkish: 6, Arabic: 7, Indonesian: 9, Malay: 10, Thai: 11, Vietnamese: 12,
  Portuguese: 16, Korean: 17, Spanish: 18, Italian: 20, Dutch: 15,
};

export const DEFAULT_SETTINGS = {
  dial: 0, hour24: true, raiseToWake: true, language: 0, silent: false,
  rightHand: false, sedentaryMinutes: 0, brightness: 3, notifyA: 0xff, notifyB: 0xe0,
};

export function encodeSettings(s) {
  return [0, s.dial & 255, 0, s.hour24 ? 1 : 0, s.raiseToWake ? 1 : 0, s.language & 255,
    s.silent ? 1 : 0, 0, 23, s.rightHand ? 1 : 0, s.sedentaryMinutes & 255,
    s.brightness & 255, 0, s.notifyA & 255, s.notifyB & 255];
}

export function decodeSettings(p) {
  return {
    dial: p[1], hour24: !!p[3], raiseToWake: !!p[4], language: p[5], silent: !!p[6],
    rightHand: !!p[9], sedentaryMinutes: p[10], brightness: p[11], notifyA: p[13], notifyB: p[14],
  };
}

export function parseToday(p) {
  if (p.length < 12) return null;
  return { steps: u32(p, 0), distanceM: u32(p, 4), calories: u32(p, 8) / 1000 };
}

export function parseHistoryItem(kind, p) {
  const when = watchTsToDate(u32(p, 2));
  if (kind === "sleep") return { when, light: u16(p, 6), deep: u16(p, 8) };
  if (kind === "pressure") return { when, high: u16(p, 6), low: u16(p, 8) };
  return { when, value: u32(p, 6) };
}

export function parseLive(p) {
  const type = p[0];
  if (type === MEASURE.pressure) return { type, high: u16(p, 1), low: u16(p, 3) };
  return { type, value: u32(p, 1) };
}

export const hex = (d) => Array.from(d, (b) => b.toString(16).padStart(2, "0")).join(" ");
