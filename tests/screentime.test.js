#!/usr/bin/env node
/**
 * Screen time: settings, parent adjustments, device tokens and device reports (idempotent running totals,
 * remaining time across computers, weekend allowance), access control and live updates.
 */

const { withTestServer } = require("./harness");
const { settleTurn } = require("../lib/screentime");

let BASE;
let passed = 0;
let failed = 0;
const failures = [];

function assert(cond, name) {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; failures.push(name); console.log(`  FAIL  ${name}`); }
}

async function req(path, { method = "GET", body, cookie, token } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (cookie) headers.Cookie = cookie;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (token && body && !body.agent) body = { ...body, agent: "2" };
  const res = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json };
}

const firstCookie = (r) => (r.headers.get("set-cookie") || "").split(";")[0];

async function register(prefix = "ScreenTest") {
  const name = prefix + "_" + Date.now() + Math.random().toString(36).slice(2, 6);
  const res = await fetch(BASE + "/api/auth/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ familyName: name, adminName: "Parent", password: "testpass123" }),
  });
  return { name, cookie: firstCookie(res) };
}

async function memberSession(fam, displayName, isAdmin) {
  const add = await req("/api/auth/add-member", { method: "POST", cookie: fam.cookie, body: { displayName, isAdmin } });
  const login = await fetch(BASE + "/api/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ familyName: fam.name, password: "testpass123" }),
  });
  const cookie = firstCookie(login);
  await req("/api/auth/select-member", { method: "POST", cookie, body: { memberId: add.json.id } });
  await req("/api/auth/me", { cookie }); // creates the matching users row
  return { id: add.json.id, cookie };
}

async function streamSees(cookie, trigger, needle = "screentime:changed", ms = 3000) {
  const ctrl = new AbortController();
  const res = await fetch(BASE + "/api/events/stream", { headers: { Cookie: cookie }, signal: ctrl.signal });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const timer = setTimeout(() => ctrl.abort(), ms);
  await reader.read();
  await trigger();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value);
      if (buf.includes(needle)) return true;
    }
  } catch {} finally { clearTimeout(timer); ctrl.abort(); }
  return false;
}

// A weekday and a Saturday close to today (reports refuse dates far from the server's clock).
function nearbyDate(wantWeekend) {
  for (let i = 0; i < 7; i++) {
    const d = new Date(Date.now() + (i - 1) * 86400000);
    const day = d.getUTCDay();
    if ((day === 0 || day === 6) === wantWeekend && i <= 2) return d.toISOString().slice(0, 10);
  }
  return null;
}

async function run(base) {
  BASE = base;
  const fam = await register();
  const P = { cookie: fam.cookie };
  const kid = await memberSession(fam, "Kiddo", false);
  const kid2 = await memberSession(fam, "Sib", false);
  const other = await register("OtherFam");
  const today = new Date().toISOString().slice(0, 10);

  console.log("\n-- settings --");
  assert((await req("/api/screentime/state")).status === 401, "state requires login");
  let st = (await req(`/api/screentime/state?date=${today}`, P)).json;
  assert(st.isAdmin && st.people.length === 2 && st.people.every((p) => !p.settings.enabled), "parent sees both kids, off by default");
  assert(Array.isArray(st.devices) && st.devices.length === 0, "parent sees the (empty) computer list");

  assert((await req(`/api/screentime/members/${kid.id}`, { method: "PUT", cookie: kid.cookie, body: { enabled: true } })).status === 403, "kids can't change settings");
  assert((await req(`/api/screentime/members/${kid.id}`, { method: "PUT", ...P, body: { weekdayMinutes: -5 } })).status === 400, "minutes validated");
  assert((await req(`/api/screentime/members/${kid.id}`, { method: "PUT", ...P, body: { loginName: "Not A Login!" } })).status === 400, "login name validated");
  assert((await req(`/api/screentime/members/nope`, { method: "PUT", ...P, body: { enabled: true } })).status === 404, "unknown person is 404");
  const set = await req(`/api/screentime/members/${kid.id}`, { method: "PUT", ...P, body: { enabled: true, weekdayMinutes: 60, weekendMinutes: 90, loginName: "Kiddo", warnMinutes: [1, 10, 5, 5], graceMinutes: 2 } });
  assert(set.status === 200 && set.json.settings.loginName === "kiddo", "parent turns it on; login lowercased");
  assert(JSON.stringify(set.json.settings.warnMinutes) === "[10,5,1]", "warnings sorted and de-duplicated");
  assert((await req(`/api/screentime/members/${kid2.id}`, { method: "PUT", ...P, body: { enabled: true, loginName: "kiddo" } })).status === 409, "two people can't share a login");
  await req(`/api/screentime/members/${kid2.id}`, { method: "PUT", ...P, body: { enabled: true, weekdayMinutes: 30, weekendMinutes: 30, loginName: "sib" } });
  assert((await req(`/api/screentime/members/${kid.id}`, { method: "PUT", cookie: other.cookie, body: { enabled: false } })).status === 404, "other families can't touch our kids");

  const kidView = (await req(`/api/screentime/state?date=${today}`, { cookie: kid.cookie })).json;
  assert(!kidView.isAdmin && kidView.people.length === 1 && kidView.people[0].id === kid.id && kidView.devices === undefined, "kids see only themselves, no computers");

  console.log("\n-- computers --");
  assert((await req("/api/screentime/devices", { method: "POST", cookie: kid.cookie, body: { name: "x" } })).status === 403, "kids can't add computers");
  assert((await req("/api/screentime/devices", { method: "POST", ...P, body: { name: " " } })).status === 400, "computer name required");
  const dev = await req("/api/screentime/devices", { method: "POST", ...P, body: { name: "Kidputer" } });
  assert(dev.status === 200 && /^psd_[0-9a-f-]{36}\.[A-Za-z0-9_-]{20,}$/.test(dev.json.token), "parent adds a computer and gets a token");
  const token = dev.json.token;
  const dev2 = (await req("/api/screentime/devices", { method: "POST", ...P, body: { name: "Laptop" } })).json;

  const R = "/api/screentime/device/report";
  assert((await req(R, { method: "POST", body: { date: today } })).status === 401, "report needs a token");
  assert((await req(R, { method: "POST", token: token.slice(0, -2) + "xx", body: { date: today } })).status === 401, "wrong secret refused");
  assert((await req(R, { method: "POST", token, body: { date: "2001-01-01" } })).status === 400, "date far from now refused");

  const wd = nearbyDate(false);
  const we = nearbyDate(true);
  let r = await req(R, { method: "POST", token, body: { date: wd, usage: {}, active: [] } });
  assert(r.status === 200 && r.json.members.length === 2, "report lists everyone with a login");
  let k = r.json.members.find((m) => m.login === "kiddo");
  assert(k.allowanceSeconds === 3600 && k.remainingSeconds === 3600 && k.usedSeconds === 0, "weekday allowance, nothing used yet");
  assert(JSON.stringify(k.warnMinutes) === "[10,5,1]" && k.graceMinutes === 2, "warnings and grace sent to the computer");

  r = await req(R, { method: "POST", token, body: { date: wd, usage: { kiddo: 600, stranger: 999 }, active: ["kiddo"], states: { kiddo: "ok" } } });
  k = r.json.members.find((m) => m.login === "kiddo");
  assert(k.usedSeconds === 600 && k.deviceSeconds === 600 && k.remainingSeconds === 3000, "usage recorded, unknown logins ignored");
  r = await req(R, { method: "POST", token, body: { date: wd, usage: { kiddo: 600 } } });
  assert(r.json.members.find((m) => m.login === "kiddo").usedSeconds === 600, "same total again doesn't double count");
  r = await req(R, { method: "POST", token, body: { date: wd, usage: { kiddo: 300 } } });
  assert(r.json.members.find((m) => m.login === "kiddo").usedSeconds === 600, "a lower total (agent restarted) doesn't lose time");
  r = await req(R, { method: "POST", token: dev2.token, body: { date: wd, usage: { kiddo: 900 } } });
  k = r.json.members.find((m) => m.login === "kiddo");
  assert(k.usedSeconds === 1500 && k.deviceSeconds === 900 && k.remainingSeconds === 2100, "time adds up across computers");

  if (we) {
    r = await req(R, { method: "POST", token, body: { date: we, usage: {} } });
    assert(r.json.members.find((m) => m.login === "kiddo").allowanceSeconds === 5400, "weekend allowance on Saturday/Sunday");
  }

  console.log("\n-- adjustments --");
  assert((await req(`/api/screentime/members/${kid.id}/adjust`, { method: "POST", cookie: kid.cookie, body: { date: wd, minutes: 60 } })).status === 403, "kids can't give themselves time");
  assert((await req(`/api/screentime/members/${kid.id}/adjust`, { method: "POST", ...P, body: { date: wd, minutes: 0 } })).status === 400, "zero minutes refused");
  assert((await req(`/api/screentime/members/${kid.id}/adjust`, { method: "POST", ...P, body: { date: "today", minutes: 5 } })).status === 400, "date validated");
  const adj = await req(`/api/screentime/members/${kid.id}/adjust`, { method: "POST", ...P, body: { date: wd, minutes: 30, note: "Finished homework" } });
  assert(adj.status === 200 && adj.json.today.bonusSeconds === 1800 && adj.json.today.remainingSeconds === 3900, "bonus time adds to remaining");
  r = await req(R, { method: "POST", token, body: { date: wd, usage: { kiddo: 600 } } });
  assert(r.json.members.find((m) => m.login === "kiddo").remainingSeconds === 3900, "computer sees the bonus");
  await req(`/api/screentime/members/${kid.id}/adjust`, { method: "POST", ...P, body: { date: wd, minutes: -120 } });
  r = await req(R, { method: "POST", token, body: { date: wd, usage: { kiddo: 600 } } });
  assert(r.json.members.find((m) => m.login === "kiddo").remainingSeconds === -3300, "taking time away can go below zero");

  // Computers send who is logged in with every report; the latest report wins.
  await req(R, { method: "POST", token, body: { date: wd, usage: { kiddo: 600 }, active: ["kiddo"], states: { kiddo: "grace" }, graceEndsAt: { kiddo: new Date(Date.now() + 90000).toISOString() } } });
  st = (await req(`/api/screentime/state?date=${wd}`, P)).json;
  const kp = st.people.find((p) => p.id === kid.id);
  assert(kp.today.usedSeconds === 1500 && kp.today.adjustments.length === 2 && kp.today.byDevice.length === 2, "state shows usage by computer and adjustments");
  assert(kp.week.length === 7 && kp.week[6].date === wd && kp.week[6].usedSeconds === 1500 && kp.week[6].allowanceSeconds === 3600 - 90 * 60, "week history includes adjustments");
  assert(kp.live && kp.live.deviceName === "Kidputer" && kp.live.state === "grace" && kp.live.graceEndsAt, "live: who is on which computer, and their state");
  assert(st.devices.length === 2 && st.devices.every((d) => d.online), "computers show as online");
  assert((await req(`/api/screentime/adjustments/${adj.json.id}`, { method: "DELETE", cookie: kid.cookie })).status === 403, "kids can't undo adjustments");
  assert((await req(`/api/screentime/adjustments/${adj.json.id}`, { method: "DELETE", cookie: other.cookie })).status === 404, "other families can't undo ours");
  assert((await req(`/api/screentime/adjustments/${adj.json.id}`, { method: "DELETE", ...P })).status === 200, "parent undoes an adjustment");

  console.log("\n-- modes --");
  const member = (res, login = "kiddo") => res.json.members.find((m) => m.login === login);
  const put = (body, id = kid.id) => req(`/api/screentime/members/${id}`, { method: "PUT", ...P, body });
  r = await req(R, { method: "POST", token, body: { date: wd, usage: {} } });
  assert(member(r).mode === "nag", "reminders only by default");
  r = await req(R, { method: "POST", token, body: { date: wd, usage: {}, agent: "1" } });
  assert(member(r).remainingSeconds === null && member(r).weekdayMinutes === null, "old agents, which would log out, are told there's no limit");
  assert((await req(`/api/screentime/state?date=${wd}`, P)).json.devices.find((d) => d.name === "Kidputer").outdated, "and parents see the computer needs an update");
  assert((await put({ mode: "explode" })).status === 400, "mode validated");
  await put({ mode: "logout" });
  r = await req(R, { method: "POST", token, body: { date: wd, usage: {}, agent: "1" } });
  assert(member(r).remainingSeconds !== null, "logout mode still works with old agents");
  await put({ mode: "nag" });

  console.log("\n-- turns --");
  const act = (cookie, activity, id = kid.id) => req(`/api/screentime/members/${id}/activity`, { method: "POST", cookie, body: { activity } });
  const mins = (t) => Math.round((Date.parse(t.fullAt) - Date.now()) / 60000);
  assert((await req(`/api/screentime/members/${kid.id}/end-break`, { method: "POST", ...P, body: {} })).json.turn.remainingSeconds === 3600, "parent recharges a turn");
  r = await req(R, { method: "POST", token, body: { date: wd, usage: { kiddo: 600 + 1800 } } });
  let turn = member(r).turn;
  assert(Math.abs(turn.remainingSeconds - 1800) <= 2 && !turn.onBreak, "playing drains the turn");
  r = await req(R, { method: "POST", token, body: { date: wd, usage: { kiddo: 600 + 3700 } } });
  turn = member(r).turn;
  assert(turn.remainingSeconds === 0 && turn.onBreak && mins(turn) === 60, "empty means a break, as long as the turn if they say nothing");
  assert(turn.upNext === "Sib", "the other kid is up next");
  assert((await act(kid2.cookie, "outside")).status === 403, "can't set a sibling's activity");
  assert((await act(kid.cookie, "constructor")).status === 400, "unknown activity refused");
  assert(mins((await act(kid.cookie, "outside")).json.turn) === 30, "outside recharges fast");
  assert(mins((await act(kid.cookie, "other")).json.turn) === 60, "something else at normal speed");
  turn = (await act(P.cookie, "screen")).json.turn;
  assert(mins(turn) === 120 && turn.activitySetBy, "parent corrects it to TV: slow");
  assert((await req(`/api/screentime/members/${kid.id}/end-break`, { method: "POST", cookie: kid.cookie, body: {} })).status === 403, "kids can't end their own break");
  const sibView = (await req(`/api/screentime/state?date=${wd}`, { cookie: kid2.cookie })).json;
  assert(sibView.people.length === 1 && sibView.turns.length === 2 && sibView.turns.find((t) => t.id === kid.id).turn.onBreak, "siblings see whose turn it is");
  await put({ turnMinutes: 0 });
  r = await req(R, { method: "POST", token, body: { date: wd, usage: {} } });
  assert(member(r).turn === null, "turns can be turned off");

  const S = { turnMinutes: 60, rechargeFast: 30, rechargeNormal: 60, rechargeSlow: 120 };
  const T0 = 1e12, M = 60000;
  let t = settleTurn(null, S, T0);
  for (let i = 1; i <= 60; i++) t = settleTurn(t, S, T0 + i * M, 60);
  assert(t.charge === 0 && t.onBreak, "an hour in one-minute reports uses up the hour");
  for (let i = 61; i <= 80; i++) t = settleTurn(t, S, T0 + i * M, 60);
  assert(t.charge === 0 && t.onBreak, "playing on through the break recharges nothing");
  const resting = { ...t, activity: "reading", activityAt: t.at };
  assert(settleTurn(resting, S, t.at + 29 * M).onBreak && !settleTurn(resting, S, t.at + 30 * M).onBreak, "a break lasts until fully recharged");
  assert(settleTurn(resting, S, t.at + 1 * M, 60).activity === "reading", "picking an activity on the computer itself sticks");
  assert(settleTurn(resting, S, t.at + 10 * M, 60).activity === "", "going back to playing clears it");

  console.log("\n-- days off --");
  const day = await req("/api/school/breaks", { method: "POST", ...P, body: { startDate: wd, name: "Snow day" } });
  r = await req(R, { method: "POST", token, body: { date: wd, usage: {} } });
  assert(day.status === 200 && member(r).allowanceSeconds === 5400, "a day off school gets the weekend allowance");
  assert(Object.keys(member(r).upcoming).length === 7, "computer gets the next days' allowances");
  assert((await req(`/api/screentime/state?date=${wd}`, P)).json.dayOff === "Snow day", "state names the day off");
  await req(`/api/school/breaks/${day.json.breaks[0].id}`, { method: "DELETE", ...P });

  console.log("\n-- agent files --");
  const agentFile = await fetch(BASE + "/screentime-agent/install.sh");
  assert(agentFile.status === 200 && (await agentFile.text()).includes("parentslop-screentime"), "install script is downloadable");
  const sig = await fetch(BASE + "/screentime-agent/parentslop-screentime.sig");
  assert(sig.status === 200 && (await sig.text()).startsWith("-----BEGIN SSH SIGNATURE"), "its signature is downloadable");
  r = await req(R, { method: "POST", token, body: { date: wd, usage: {}, updateError: "the signature is not valid" } });
  assert(r.json.agentVersion >= 2, "computers are told the newest agent version");
  assert((await req(`/api/screentime/state?date=${wd}`, P)).json.devices.find((d) => d.name === "Kidputer").updateError.includes("signature"), "parents see a failed update");
  assert((await fetch(BASE + "/screentime-agent/test_agent.py")).status === 404, "only the install files are served");
  assert((await fetch(BASE + "/screentime-agent/..%2Fserver.js")).status === 404, "no path tricks");

  console.log("\n-- turning off, live updates, removing a computer --");
  assert(await streamSees(fam.cookie, () => req(`/api/screentime/members/${kid2.id}`, { method: "PUT", ...P, body: { enabled: false } })), "settings change pushes screentime:changed");
  r = await req(R, { method: "POST", token, body: { date: wd, usage: { sib: 100 } } });
  assert(!r.json.members.some((m) => m.login === "sib"), "people with it off aren't sent to computers");
  assert(await streamSees(fam.cookie, () => req(R, { method: "POST", token, body: { date: wd, usage: { kiddo: 4400 }, active: ["kiddo"] } })), "a device report pushes screentime:changed");
  assert((await req(`/api/screentime/devices/${dev.json.id}`, { method: "DELETE", ...P })).status === 200, "parent removes a computer");
  assert((await req(R, { method: "POST", token, body: { date: wd, usage: {} } })).status === 401, "a removed computer's token stops working");
  st = (await req(`/api/screentime/state?date=${wd}`, P)).json;
  assert(st.people.find((p) => p.id === kid.id).today.usedSeconds === 5300, "its recorded time still counts");
}

(async () => {
  console.log("Screen time tests");
  try {
    await withTestServer(run);
  } catch (e) {
    failed++;
    failures.push(`crashed: ${e.stack}`);
    console.log(e);
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) { console.log("Failures:\n  " + failures.join("\n  ")); process.exit(1); }
})();
