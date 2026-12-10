// Run: node webapp/protocol.test.mjs
// Checks the JS protocol against packets captured from DailyFit and the real watch.
import assert from "node:assert/strict";
import * as P from "./protocol.js";

const h = (s) => Uint8Array.from(s.split(" ").map((x) => parseInt(x, 16)));

const captured = [
  "02 03 04 6B 1A 38 DF D4 16",
  "02 03 04 6B 1A 39 AB F8 6D",
  "02 02 00 00 00",
  "02 01 02 03 00 9F D0",
  "02 01 02 0A 00 48 C8",
  "02 02 04 6B 1A 38 E1 0C EB",
  "02 0A 0F 00 00 00 01 00 00 00 00 17 00 00 03 00 FF E0 28 00",
];
for (const s of captured) {
  const p = P.parsePacket(h(s));
  assert.ok(p, `parses ${s}`);
  assert.deepEqual(P.buildPacket(p.cmd, [...p.payload]), h(s), `rebuilds ${s}`);
}

assert.equal(P.parsePacket(h("02 01 02 03 00 9F D1")), null, "rejects bad CRC");

// Time: 2026-12-10 13:30:07 in India must encode to 6B1A38DF (DailyFit capture).
process.env.TZ = "Asia/Kolkata";
const t = new Date(2026, 11, 10, 13, 30, 7);
assert.equal(P.dateToWatchTs(t), 0x6b1a38df);
assert.equal(P.watchTsToDate(0x6b1a38df).getTime(), t.getTime());

// Settings block decodes to what DailyFit sent and re-encodes identically.
const block = P.parsePacket(h(captured[6])).payload;
const s = P.decodeSettings(block);
assert.deepEqual(s, { dial: 0, hour24: true, raiseToWake: false, language: 0, silent: false,
  rightHand: false, sedentaryMinutes: 0, brightness: 3, notifyA: 0xff, notifyB: 0xe0 });
assert.deepEqual(P.encodeSettings(s), [...block]);

assert.deepEqual(P.parseToday(Uint8Array.from([0, 0, 0x1f, 0x40, 0, 0, 0x17, 0x70, 0, 0, 0x4e, 0x20])),
  { steps: 8000, distanceM: 6000, calories: 20 });

console.log("protocol: all tests passed");
