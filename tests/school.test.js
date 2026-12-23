#!/usr/bin/env node
/** School calendar: parsing pasted dates, access control, and "school days only" tasks (flag). */

const { withTestServer } = require("./harness");
const { parseLine, isSchoolDay } = require("../lib/school");

let passed = 0;
const failures = [];
function assert(cond, name) {
  if (cond) { passed++; console.log(`  PASS  ${name}`); } else { failures.push(name); console.log(`  FAIL  ${name}`); }
}

async function run(base) {
  const req = async (path, { method = "GET", body, cookie } = {}) => {
    const res = await fetch(base + path, { method, headers: { "Content-Type": "application/json", "X-Timezone-Offset": "0", ...(cookie && { Cookie: cookie }) }, body: body && JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => null), cookie: (res.headers.get("set-cookie") || "").split(";")[0] };
  };
  const register = (n) => req("/api/auth/register", { method: "POST", body: { familyName: `${n}_${Date.now()}`, adminName: "Parent", password: "testpass123" } });
  const { cookie } = await register("School");
  const other = (await register("Other")).cookie;
  const add = (body, c = cookie) => req("/api/school/breaks", { method: "POST", cookie: c, body });

  assert(JSON.stringify(parseLine("2030-12-23 to 2031-01-03 Winter break")) === '{"startDate":"2030-12-23","endDate":"2031-01-03","name":"Winter break"}', "parses a range");
  assert(parseLine("2031-02-17 - Presidents' Day").endDate === "2031-02-17" && parseLine("2031-02-17 - Presidents' Day").name === "Presidents' Day", "parses one day");
  assert(parseLine("2031-06-12 onwards Summer").endDate === "" && parseLine("Winter") === null, "parses open-ended, refuses junk");
  const b = [{ startDate: "2030-12-23", endDate: "2031-01-03" }, { startDate: "2031-06-12", endDate: "" }];
  assert(isSchoolDay(b, "2030-12-20") && !isSchoolDay(b, "2030-12-21") && !isSchoolDay(b, "2030-12-23") && !isSchoolDay(b, "2031-01-03") && isSchoolDay(b, "2031-01-06") && !isSchoolDay(b, "2031-08-06"), "school days: weekdays outside breaks, both ends included");

  assert((await req("/api/school/breaks")).status === 401, "needs a login");
  const text = "2030-12-23 to 2031-01-03 Winter break\n\n2031-02-17 Presidents' Day\n";
  let r = await add({ text });
  assert(r.status === 200 && r.json.added === 2, "adds a pasted list");
  assert((await add({ text })).json.added === 0, "pasting it again adds nothing");
  assert((await add({ text: "2031-03-01 ok\nnonsense" })).status === 400 && (await req("/api/school/breaks", { cookie })).json.length === 2, "one bad line adds nothing");
  assert((await add({ startDate: "2031-02-30" })).status === 400 && (await add({ startDate: "2031-03-05", endDate: "2031-03-01" })).status === 400, "dates validated");
  assert((await req("/api/state", { cookie })).json.schoolBreaks.length === 2 && (await req("/api/state", { cookie: other })).json.schoolBreaks.length === 0, "in the family's own state only");
  assert((await req(`/api/school/breaks/${r.json.breaks[0].id}`, { method: "DELETE", cookie: other })).status === 404, "other families can't remove it");

  await req("/api/auth/me", { cookie }); // creates the matching users row
  const me = (await req("/api/state", { cookie })).json.users[0].id;
  const cur = (await req("/api/state", { cookie })).json.currencies[0]?.id || (await req("/api/currencies", { method: "POST", cookie, body: { name: "Stars", symbol: "*" } })).json.id;
  const mk = async (schoolDaysOnly) => (await req("/api/tasks", { method: "POST", cookie, body: { name: "Homework", recurrence: "daily", rewards: { [cur]: 1 }, schoolDaysOnly } })).json;
  const school = await mk(true);
  const daily = await mk(false);
  assert(school.schoolDaysOnly === true && daily.schoolDaysOnly === false, "task flag saved");
  const kept = (await req(`/api/tasks/${school.id}`, { method: "PUT", cookie, body: { name: "HW" } })).json;
  assert(kept.schoolDaysOnly === true, "and kept when editing something else");

  // Streak: everything between the last completion and today is a day off, so today makes it two in a row.
  const iso = (n) => new Date(Date.now() - n * 86400000).toISOString();
  let back = 5; // a weekday at least 5 days ago
  while ([0, 6].includes(new Date(iso(back)).getUTCDay())) back++;
  for (const b of (await req("/api/school/breaks", { cookie })).json) await req(`/api/school/breaks/${b.id}`, { method: "DELETE", cookie });
  await add({ startDate: iso(back - 1).slice(0, 10), endDate: iso(1).slice(0, 10), name: "Break" });
  const streakTask = async (schoolDaysOnly) => {
    const t = (await req("/api/tasks", { method: "POST", cookie, body: { name: "S", recurrence: "daily", rewards: { [cur]: 1 }, streakBonus: { threshold: 2, multiplier: 3 }, schoolDaysOnly } })).json;
    await req("/api/completions/backfill", { method: "POST", cookie, body: { taskId: t.id, userId: me, dates: [iso(back).slice(0, 10)] } });
    return (await req("/api/completions", { method: "POST", cookie, body: { taskId: t.id, userId: me } })).json;
  };
  const a = await streakTask(true), b2 = await streakTask(false);
  // On a weekend, today isn't a school day either, so it can't extend the streak.
  if ([0, 6].includes(new Date().getUTCDay())) console.log("  SKIP  school-day streak (it's the weekend)");
  else assert(a.rewards?.[cur] === 3, "days off don't break a school-day streak");
  assert(b2.rewards?.[cur] === 1, "but do break an ordinary daily one");
}

(async () => {
  console.log("School calendar tests");
  try { await withTestServer(run); } catch (e) { failures.push(`crashed: ${e.stack}`); }
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) { console.log("Failures:\n  " + failures.join("\n  ")); process.exit(1); }
})();
