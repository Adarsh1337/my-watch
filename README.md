# My Watch

A small web app that replaces the DailyFit companion app for cheap JieLi-based smartwatches
(the kind sold as "Apple Watch Series 9" clones). It talks to the watch directly over
Web Bluetooth: no account, no ads, and your health data stays on your phone.

Open it in Chrome on Android (or desktop Chrome), close DailyFit and any other Bluetooth
app that might hold the watch, then tap **Connect watch**.

## What it does

- Sets the watch time and reads today's steps, distance and calories
- Measures heart rate, blood oxygen and blood pressure on demand
- Pulls stored step, heart, oxygen, pressure and sleep records and charts them
- Changes watch settings: raise to wake, 24-hour clock, silent mode, wrist, brightness,
  move reminder, language
- Finds the watch (makes it vibrate)

## Protocol

Commands go to characteristic `AE01` (write without response) in service `AE00`;
replies come back on `AE02` (notify). Packets are

    02 | command | length | payload | CRC-16/KERMIT over length + payload (big-endian)

The firmware expects local time encoded as if the phone were in UTC+8.
See `protocol.js` for every command, and `protocol.test.mjs` for checks against
real captured packets (`node protocol.test.mjs`).

Readings from the watch are estimates, not medical measurements.
