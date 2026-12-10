import * as P from "./protocol.js";

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const store = {
  get(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
  },
  set(key, value) { localStorage.setItem(key, JSON.stringify(value)); },
};

// ------------------------------------------------------------------ Bluetooth link
class WatchLink extends EventTarget {
  device = null;
  cmdChar = null;
  replyChar = null;
  waiters = new Set();
  writes = Promise.resolve();

  get connected() { return !!(this.device?.gatt?.connected && this.cmdChar); }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  adopt(device) {
    if (this.device === device) return;
    this.device = device;
    device.addEventListener("gattserverdisconnected", () => {
      this.cmdChar = null;
      this.emit("status");
    });
  }

  async pick() {
    const device = await navigator.bluetooth.requestDevice({
      // The watch advertises as "AppleWatchSeries9"; name filters are case-sensitive.
      filters: [{ services: [P.SERVICE] }, { namePrefix: "Apple" }, { namePrefix: "APPLE" }],
      optionalServices: [P.SERVICE],
    });
    this.adopt(device);
    store.set("deviceId", device.id);
  }

  async remembered() {
    if (!navigator.bluetooth?.getDevices) return false;
    const id = store.get("deviceId");
    const device = (await navigator.bluetooth.getDevices()).find((d) => d.id === id);
    if (device) this.adopt(device);
    return !!device;
  }

  async connect() {
    this.emit("status", "busy");
    const server = await this.device.gatt.connect();
    const service = await server.getPrimaryService(P.SERVICE);
    this.cmdChar = await service.getCharacteristic(P.CMD_CHAR);
    const reply = await service.getCharacteristic(P.REPLY_CHAR);
    if (reply !== this.replyChar) {
      reply.addEventListener("characteristicvaluechanged", (e) => {
        const v = e.target.value;
        this.onData(new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)));
      });
      this.replyChar = reply;
    }
    await reply.startNotifications();
    this.emit("status");
  }

  disconnect() { this.device?.gatt?.disconnect(); }

  onData(data) {
    this.emit("log", `<- ${P.hex(data)}`);
    const pkt = P.parsePacket(data);
    if (!pkt) return; // JieLi RCSP frames (FE DC BA ...) and anything unknown
    if (pkt.cmd === P.CMD.LIVE) {
      this.send(P.CMD.ACK, [P.CMD.LIVE, 0]);
      this.emit("live", P.parseLive(pkt.payload));
    }
    for (const w of this.waiters) {
      if (w.match(pkt.cmd, pkt.payload)) { this.waiters.delete(w); w.resolve(pkt.payload); }
    }
  }

  send(cmd, payload = []) {
    const pkt = P.buildPacket(cmd, payload);
    this.writes = this.writes
      .then(() => {
        if (!this.cmdChar) throw new Error("Watch is not connected");
        this.emit("log", `-> ${P.hex(pkt)}`);
        return this.cmdChar.writeValueWithoutResponse(pkt);
      })
      .then(() => sleep(40));
    const done = this.writes;
    this.writes = this.writes.catch(() => {});
    return done;
  }

  wait(match, ms = 5000) {
    return new Promise((resolve) => {
      const w = { match, resolve };
      this.waiters.add(w);
      setTimeout(() => { if (this.waiters.delete(w)) resolve(null); }, ms);
    });
  }

  async request(cmd, payload = [], match = (c) => c === cmd, ms = 5000) {
    const reply = this.wait(match, ms);
    await this.send(cmd, payload);
    return reply;
  }
}

const watch = new WatchLink();

// ------------------------------------------------------------------ data
const KINDS = ["steps", "heart", "oxygen", "pressure", "sleep"];
const history = Object.fromEntries(KINDS.map((k) => [k, store.get(`hist:${k}`, [])]));

function addRecords(kind, rows) {
  const byTime = new Map(history[kind].map((r) => [r.t, r]));
  for (const r of rows) byTime.set(r.t, r);
  history[kind] = [...byTime.values()].sort((a, b) => a.t - b.t).slice(-500);
  store.set(`hist:${kind}`, history[kind]);
}

const fmtTime = (d) => d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const fmtDay = (d) => d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
const fmtWhen = (t) => {
  const d = new Date(t);
  const today = new Date().toDateString() === d.toDateString();
  return today ? `Today, ${fmtTime(d)}` : `${fmtDay(d)}, ${fmtTime(d)}`;
};
const valueText = (kind, r) => {
  if (!r) return "–";
  if (kind === "pressure") return `${r.high}/${r.low}`;
  if (kind === "sleep") return ((r.light + r.deep) / 60).toFixed(1);
  return String(r.value);
};

// ------------------------------------------------------------------ watch actions
async function setWatchTime() {
  const ok = await watch.request(P.CMD.SET_TIME, P.be32(P.dateToWatchTs(new Date())),
    (c, p) => c === P.CMD.ACK && p[0] === P.CMD.SET_TIME);
  return !!ok && ok[1] === 0;
}

async function readWatch() {
  const t = await watch.request(P.CMD.GET_TIME);
  if (t) store.set("watchTimeOffset", P.watchTsToDate(P.u32(t, 0)).getTime() - Date.now());
  const today = await watch.request(P.CMD.TODAY);
  if (today) store.set("today", { ...P.parseToday(today), at: Date.now() });
  render();
}

async function readAbout() {
  const v = await watch.request(P.CMD.VERSION);
  if (v) {
    const text = new TextDecoder().decode(v);
    const [fw, hw] = text.split("-");
    store.set("about", { ...store.get("about", {}), fw, hw: hw ?? "" });
  }
  const dial = await watch.request(P.CMD.DIAL_INFO);
  if (dial) store.set("about", { ...store.get("about", {}), dial: P.hex(dial) });
  const bat = await watch.request(P.CMD.BATTERY, [], (c) => c === P.CMD.BATTERY, 2500);
  if (bat) store.set("about", { ...store.get("about", {}), battery: bat[0] });
  renderAbout();
}

async function pullHistory(kind) {
  const type = P.HISTORY[kind];
  const head = await watch.request(P.CMD.HISTORY_COUNT, [type],
    (c, p) => c === P.CMD.HISTORY_COUNT && p[0] === type);
  if (!head) throw new Error("The watch did not answer");
  const count = P.u32(head, 1);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const p = await watch.request(P.CMD.HISTORY_ITEM, [type, i],
      (c, q) => c === P.CMD.HISTORY_ITEM && q[0] === type && q[1] === i);
    if (!p) continue;
    const r = P.parseHistoryItem(kind, p);
    rows.push({ t: r.when.getTime(), ...r, when: undefined, src: "watch" });
  }
  addRecords(kind, rows);
  return rows.length;
}

async function measure(kind) {
  const type = P.MEASURE[kind];
  const result = watch.wait((c, p) => c === P.CMD.LIVE && p[0] === type, 70000);
  await watch.send(P.CMD.MEASURE, [type, 1]);
  const p = await result;
  await watch.send(P.CMD.MEASURE, [type, 0]).catch(() => {});
  if (!p) return null;
  const live = P.parseLive(p);
  const row = kind === "pressure" ? { high: live.high, low: live.low } : { value: live.value };
  addRecords(kind, [{ t: Date.now(), ...row, src: "live" }]);
  return row;
}

async function saveSettings(settings) {
  store.set("settings", settings);
  const ack = await watch.request(P.CMD.SETTINGS, P.encodeSettings(settings),
    (c, p) => c === P.CMD.ACK && p[0] === P.CMD.SETTINGS);
  if (settings.sedentaryMinutes) {
    await watch.send(P.CMD.SEDENTARY, [1, settings.sedentaryMinutes]);
  } else {
    await watch.send(P.CMD.SEDENTARY, [0, 0]);
  }
  return !!ack && ack[1] === 0;
}

// ------------------------------------------------------------------ connection flow
async function onConnected() {
  setButtons();
  toast("Connected");
  try {
    await setWatchTime();
    await readWatch();
    await readAbout();
  } catch (e) {
    log(`! ${e.message}`);
  }
}

async function connectFlow(pick) {
  try {
    if (pick || !watch.device) await watch.pick();
    await watch.connect();
    await onConnected();
  } catch (e) {
    watch.emit("status");
    if (e.name === "NotFoundError") return; // picker closed
    toast(e.name === "NetworkError"
      ? "Couldn't reach the watch. Close DailyFit and nRF Connect, then try again."
      : e.message);
    log(`! ${e.name}: ${e.message}`);
  }
}

let poll = null;
watch.addEventListener("status", (e) => {
  const busy = e.detail === "busy";
  const link = $("#link");
  link.dataset.state = busy ? "busy" : watch.connected ? "on" : "off";
  link.textContent = busy ? "Connecting" : watch.connected ? "Connected" : "Connect";
  setButtons();
  render();
  clearInterval(poll);
  if (watch.connected) poll = setInterval(() => readWatch().catch(() => {}), 60000);
});
watch.addEventListener("live", (e) => log(`live ${JSON.stringify(e.detail)}`));
watch.addEventListener("log", (e) => log(e.detail));

// ------------------------------------------------------------------ rendering
function render() {
  $("#screen-off").hidden = watch.connected;
  $("#screen-on").hidden = !watch.connected;
  const today = store.get("today");
  if (today) {
    $("#w-steps").textContent = today.steps.toLocaleString();
    $("#w-dist").textContent = `${(today.distanceM / 1000).toFixed(2)} km`;
    $("#w-kcal").textContent = `${Math.round(today.calories)} kcal`;
  }
  renderClock();
  for (const li of $$(".reading")) {
    const kind = li.dataset.kind;
    const rows = history[kind];
    const last = rows[rows.length - 1];
    $("[data-v]", li).textContent = valueText(kind, last);
    if (last) $("[data-when]", li).textContent = fmtWhen(last.t);
    drawSpark($("[data-spark]", li), rows.slice(-12).map((r) =>
      kind === "pressure" ? r.high : kind === "sleep" ? r.light + r.deep : r.value));
  }
}

function renderClock() {
  const offset = store.get("watchTimeOffset", 0);
  const now = new Date(Date.now() + offset);
  const parts = new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit" }).formatToParts(now);
  $("#w-time").textContent = parts.filter((p) => p.type !== "dayPeriod").map((p) => p.value).join("").trim();
  $("#w-ampm").textContent = parts.find((p) => p.type === "dayPeriod")?.value ?? "";
  $("#w-date").textContent = now.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
}

function drawSpark(svg, values) {
  if (values.length < 2) { svg.innerHTML = ""; return; }
  const min = Math.min(...values), max = Math.max(...values), span = max - min || 1;
  const pts = values.map((v, i) => `${(i / (values.length - 1)) * 100},${30 - ((v - min) / span) * 28}`);
  svg.innerHTML = `<polyline points="${pts.join(" ")}"/>`;
}

const KIND_COLOR = { steps: "--steps", heart: "--pulse", oxygen: "--oxygen", pressure: "--pressure", sleep: "--sleep" };
let historyKind = "steps";

function renderHistory() {
  const kind = historyKind;
  const rows = history[kind].slice(-14);
  const svg = $("#chart");
  const color = getComputedStyle(document.documentElement).getPropertyValue(KIND_COLOR[kind]).trim();
  if (!rows.length) {
    svg.innerHTML = `<text class="empty" x="160" y="84" text-anchor="middle">No records yet. Wear the watch, then get records.</text>`;
  } else {
    const val = (r) => (kind === "pressure" ? r.high : kind === "sleep" ? (r.light + r.deep) / 60 : r.value);
    const max = Math.max(...rows.map(val)) || 1;
    const w = 300 / rows.length;
    svg.innerHTML = rows.map((r, i) => {
      const h = (val(r) / max) * 120;
      const x = 10 + i * w;
      const label = new Date(r.t).toLocaleDateString([], { day: "numeric" });
      const deep = kind === "sleep" ? `<rect x="${x + w * .15}" y="${135 - (r.deep / 60 / max) * 120}" width="${w * .7}" height="${(r.deep / 60 / max) * 120}" fill="${color}"/>` : "";
      return `<rect x="${x + w * .15}" y="${135 - h}" width="${w * .7}" height="${h}" rx="2" fill="${color}" opacity="${kind === "sleep" ? .45 : 1}"/>${deep}
        <text x="${x + w / 2}" y="152" text-anchor="middle">${label}</text>`;
    }).join("");
  }
  const units = { steps: "steps", heart: "bpm", oxygen: "%", pressure: "mmHg", sleep: "h" };
  $("#records").innerHTML = history[kind].slice().reverse().slice(0, 60).map((r) => {
    const extra = kind === "sleep" ? ` (deep ${(r.deep / 60).toFixed(1)} h)` : "";
    return `<li><span>${fmtWhen(r.t)}</span><span>${valueText(kind, r)} ${units[kind]}${extra}</span></li>`;
  }).join("");
}

function renderAbout() {
  const a = store.get("about", {});
  $("#i-fw").textContent = a.fw || "–";
  $("#i-hw").textContent = a.hw || "–";
  $("#i-dial").textContent = a.dial || "–";
  $("#i-bat").textContent = a.battery != null ? `${a.battery}%` : "Not reported";
}

function setButtons() {
  const on = watch.connected;
  for (const b of $$("#sync-time, #find, .measure, #sync-history, #save-settings")) b.disabled = !on;
}

function log(line) {
  const pre = $("#log");
  pre.textContent = `${new Date().toLocaleTimeString()}  ${line}\n${pre.textContent}`.slice(0, 20000);
}

let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 3200);
}

// ------------------------------------------------------------------ settings form
function fillSettings() {
  const s = { ...P.DEFAULT_SETTINGS, ...store.get("settings", {}) };
  const f = $("#settings");
  $("#lang").innerHTML = Object.entries(P.LANGUAGES)
    .map(([name, v]) => `<option value="${v}">${name}</option>`).join("");
  for (const k of ["raiseToWake", "hour24", "silent", "rightHand"]) f.elements[k].checked = s[k];
  f.elements.brightness.value = s.brightness;
  f.elements.sedentaryMinutes.value = String(s.sedentaryMinutes);
  f.elements.language.value = String(s.language);
}

function readSettingsForm() {
  const f = $("#settings");
  return {
    ...P.DEFAULT_SETTINGS, ...store.get("settings", {}),
    raiseToWake: f.elements.raiseToWake.checked,
    hour24: f.elements.hour24.checked,
    silent: f.elements.silent.checked,
    rightHand: f.elements.rightHand.checked,
    brightness: Number(f.elements.brightness.value),
    sedentaryMinutes: Number(f.elements.sedentaryMinutes.value),
    language: Number(f.elements.language.value),
  };
}

// ------------------------------------------------------------------ wiring
function showView(name) {
  for (const v of $$(".view")) v.hidden = v.id !== `view-${name}`;
  for (const b of $$(".tabs button")) {
    if (b.dataset.view === name) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  if (name === "history") renderHistory();
  if (name === "watch") renderAbout();
}

async function busy(button, label, fn) {
  const old = button.textContent;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  button.textContent = label;
  try { return await fn(); } catch (e) { toast(e.message); log(`! ${e.message}`); }
  finally {
    button.textContent = old;
    button.removeAttribute("aria-busy");
    button.disabled = !watch.connected;
  }
}

function init() {
  if (!navigator.bluetooth) {
    $("#connect").disabled = true;
    $("#bt-hint").textContent = "This browser can't use Bluetooth. Open this page in Chrome on Android or a desktop.";
  } else {
    $("#bt-hint").textContent = "Close DailyFit and nRF Connect first, so the watch is free.";
  }

  $("#connect").addEventListener("click", () => connectFlow(true));
  $("#link").addEventListener("click", () => {
    if (watch.connected) return showView("watch");
    connectFlow(!watch.device);
  });

  $("#sync-time").addEventListener("click", (e) => busy(e.currentTarget, "Setting…", async () => {
    toast((await setWatchTime()) ? "Watch time set" : "The watch didn't confirm the time");
    await readWatch();
  }));
  $("#find").addEventListener("click", (e) => busy(e.currentTarget, "Ringing…", async () => {
    await watch.send(P.CMD.FIND);
    toast("Your watch should vibrate now");
    await sleep(1500);
  }));
  for (const b of $$(".measure")) {
    b.addEventListener("click", () => busy(b, "Measuring…", async () => {
      toast("Keep still with the watch on your wrist");
      const r = await measure(b.dataset.measure);
      toast(r ? "Measurement saved" : "No result. Check the watch is on your wrist and try again.");
      render();
    }));
  }

  for (const b of $$(".kinds button")) {
    b.addEventListener("click", () => {
      historyKind = b.dataset.kind;
      for (const x of $$(".kinds button")) x.setAttribute("aria-selected", String(x === b));
      renderHistory();
    });
  }
  $("#sync-history").addEventListener("click", (e) => busy(e.currentTarget, "Getting records…", async () => {
    let total = 0;
    for (const k of KINDS) total += await pullHistory(k);
    toast(total ? `Got ${total} records from the watch` : "The watch has no stored records yet");
    renderHistory();
    render();
  }));

  fillSettings();
  $("#settings").addEventListener("submit", (e) => {
    e.preventDefault();
    busy($("#save-settings"), "Saving…", async () => {
      toast((await saveSettings(readSettingsForm())) ? "Saved to watch" : "The watch didn't confirm the settings");
    });
  });

  $("#forget").addEventListener("click", async () => {
    watch.disconnect();
    try { await watch.device?.forget?.(); } catch {}
    localStorage.removeItem("deviceId");
    watch.device = null;
    toast("Watch forgotten");
  });

  for (const b of $$(".tabs button")) b.addEventListener("click", () => showView(b.dataset.view));

  setInterval(renderClock, 15000);
  render();
  renderAbout();
  setButtons();

  // Reconnect to the last watch without the picker, where the browser allows it.
  watch.remembered().then((found) => found && connectFlow(false)).catch(() => {});

  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
}

init();
