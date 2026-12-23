/**
 * Screen time: each kid gets a daily allowance of computer time, enforced on the family computer(s) by
 * the agent in tools/screentime-agent (a root daemon plus a PAM login check).
 *
 * Data (all family tables, in the event log):
 *   screentime_settings     one row per person (id = users.id): on/off, weekday/weekend minutes, the
 *                           computer login name that maps to them, warning thresholds, grace minutes.
 *   screentime_usage        one row per (person, day, computer): seconds used. Computers report their own
 *                           running total for the day (not deltas), and the server keeps the larger value,
 *                           so reports are idempotent and a computer that was offline just catches up.
 *   screentime_adjustments  parent changes for one day (+30 min bonus, -15 min...).
 *   screentime_devices      computers allowed to report. They authenticate with a bearer token
 *                           (psd_<device id>.<secret>); only a hash of the secret is stored.
 *
 *   screentime_turns        one row per person: how charged their current turn is (see "Turns").
 *
 * Days are the computer's local date (it sends it). Saturday, Sunday and days off on the school calendar
 * (lib/school.js) use the weekend allowance.
 * remaining = allowance + adjustments - used (summed over all computers).
 *
 * What happens at zero is the person's mode: "nag" (default: repeated reminders, never logged out or
 * blocked) or "logout" (grace period, logout, login blocked). Version 1 agents only know "logout", so for
 * someone on "nag" they're told there is no limit.
 *
 * Turns: inside the daily allowance, screen time comes in turns (turn_minutes, 0 = off), like a battery.
 * Playing drains it; not playing recharges it, at a speed that depends on what they say they're doing
 * (ACTIVITIES). Empty means a break, which lasts until it is fully charged again. Playing on through a
 * break doesn't recharge anything. The row is only written when something happens; the charge right now is
 * worked out from charge_at (settleTurn).
 *
 * Endpoints:
 *   GET    /api/screentime/state?date=     family session; kids see only themselves
 *   PUT    /api/screentime/members/:id     parent: settings
 *   POST   /api/screentime/members/:id/adjust  parent: { minutes, date, note }
 *   DELETE /api/screentime/adjustments/:id parent
 *   POST   /api/screentime/members/:id/activity  { activity } (or null): themselves, or a parent for anyone
 *   POST   /api/screentime/members/:id/end-break parent: fully charge their turn now
 *   POST   /api/screentime/devices         parent: { name } -> token (shown once)
 *   DELETE /api/screentime/devices/:id     parent
 *   POST   /api/screentime/device/report   device token: { date, usage: {login: seconds}, active: [login], states: {login: state} }
 *   GET    /screentime-agent/<file>        the agent's install files (public, no secrets), so a computer can fetch them
 * Changes broadcast "screentime:changed" on the family SSE stream.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const school = require("./school");

const SCREENTIME_TABLES = ["screentime_settings", "screentime_usage", "screentime_adjustments", "screentime_devices", "screentime_turns"];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// Linux login names (what `loginctl` reports).
const LOGIN_RE = /^[a-z_][a-z0-9_.-]{0,31}$/;
const DEFAULTS = { weekdayMinutes: 120, weekendMinutes: 180, warnMinutes: [15, 5, 1], graceMinutes: 2, mode: "nag", turnMinutes: 60, rechargeFast: 30, rechargeNormal: 60, rechargeSlow: 120 };
const MODES = new Set(["nag", "logout"]);
// What a kid can say they're doing on a break, and how fast it recharges their turn. Saying nothing
// is normal for now, while the page hides the choice. When the choice comes back make it slow, so owning up
// to TV never costs anything and saying what you're doing always pays.
const NOTHING_SAID = "normal";
const ACTIVITIES = {
  outside: "fast", reading: "fast", making: "fast", chores: "fast",
  other: "normal", screen: "slow",
};
// Playing this soon after picking an activity doesn't clear it (they may have picked it on this computer).
const ACTIVITY_SETTLE_MS = 3 * 60 * 1000;
// Agents from this version on understand modes and turns, and update themselves.
const AGENT_VERSION = 2;
const LIMITS = { minutes: 24 * 60, adjust: 12 * 60, note: 200, deviceName: 60, devices: 20, warnings: 6, grace: 30, logins: 50, recharge: 12 * 60 };
const AGENT_STATES = new Set(["ok", "warning", "grace", "blocked", "offline", "over"]);
// A computer counts as online if it reported within this long.
const ONLINE_MS = 3 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const AGENT_DIR = path.join(__dirname, "..", "tools", "screentime-agent");
const AGENT_FILES = new Set(["parentslop-screentime", "parentslop-screentime.sig", "release-signers", "parentslop-screentime.service", "install.sh"]);
// The version we serve; computers running an older one fetch it (and check its signature, see release.sh).
const LATEST_AGENT = Number(/^VERSION = "(\d+)"$/m.exec(fs.readFileSync(path.join(AGENT_DIR, "parentslop-screentime"), "utf8"))?.[1]) || 0;

function addColumn(db, table, col, def) {
  if (db.pragma(`table_info(${table})`).some((c) => c.name === col)) return;
  db.exec(`SELECT crsql_begin_alter('${table}')`);
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  db.exec(`SELECT crsql_commit_alter('${table}')`);
}

function initScreentimeSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS screentime_settings (
      id TEXT NOT NULL PRIMARY KEY,
      family_id TEXT DEFAULT '',
      enabled INTEGER DEFAULT 0,
      weekday_minutes INTEGER DEFAULT ${DEFAULTS.weekdayMinutes},
      weekend_minutes INTEGER DEFAULT ${DEFAULTS.weekendMinutes},
      login_name TEXT DEFAULT '',
      warn_minutes TEXT DEFAULT '${DEFAULTS.warnMinutes.join(",")}',
      grace_minutes INTEGER DEFAULT ${DEFAULTS.graceMinutes},
      updated_at TEXT DEFAULT ''
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS screentime_usage (
      id TEXT NOT NULL PRIMARY KEY,
      family_id TEXT DEFAULT '',
      user_id TEXT DEFAULT '',
      date TEXT DEFAULT '',
      device_id TEXT DEFAULT '',
      seconds INTEGER DEFAULT 0,
      updated_at TEXT DEFAULT ''
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS screentime_adjustments (
      id TEXT NOT NULL PRIMARY KEY,
      family_id TEXT DEFAULT '',
      user_id TEXT DEFAULT '',
      date TEXT DEFAULT '',
      minutes INTEGER DEFAULT 0,
      note TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT ''
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS screentime_devices (
      id TEXT NOT NULL PRIMARY KEY,
      family_id TEXT DEFAULT '',
      name TEXT DEFAULT '',
      token_hash TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT ''
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS screentime_turns (
      id TEXT NOT NULL PRIMARY KEY,
      family_id TEXT DEFAULT '',
      charge_seconds REAL DEFAULT 0,
      charge_at TEXT DEFAULT '',
      on_break INTEGER DEFAULT 0,
      activity TEXT DEFAULT '',
      activity_at TEXT DEFAULT '',
      activity_by TEXT DEFAULT ''
    )
  `);
  for (const table of SCREENTIME_TABLES) {
    try { db.exec(`SELECT crsql_as_crr('${table}')`); } catch (e) {
      if (!e.message.includes("already")) throw e;
    }
  }
  addColumn(db, "screentime_settings", "mode", `TEXT DEFAULT '${DEFAULTS.mode}'`);
  addColumn(db, "screentime_settings", "turn_minutes", `INTEGER DEFAULT ${DEFAULTS.turnMinutes}`);
  addColumn(db, "screentime_settings", "recharge_fast", `INTEGER DEFAULT ${DEFAULTS.rechargeFast}`);
  addColumn(db, "screentime_settings", "recharge_normal", `INTEGER DEFAULT ${DEFAULTS.rechargeNormal}`);
  addColumn(db, "screentime_settings", "recharge_slow", `INTEGER DEFAULT ${DEFAULTS.rechargeSlow}`);
  db.exec("CREATE INDEX IF NOT EXISTS screentime_usage_day ON screentime_usage (family_id, user_id, date)");
  db.exec("CREATE INDEX IF NOT EXISTS screentime_adjustments_day ON screentime_adjustments (family_id, user_id, date)");
}

// --- Helpers -------------------------------------------------------------------

const hashSecret = (s) => crypto.createHash("sha256").update(s).digest("hex");

function str(v, max) {
  if (typeof v !== "string") return undefined;
  return v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

function shiftDate(date, days) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function validDate(v) {
  if (typeof v !== "string" || !DATE_RE.test(v)) return null;
  const t = Date.parse(`${v}T12:00:00Z`);
  return Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== v ? null : v;
}

function parseWarn(v) {
  const list = (Array.isArray(v) ? v : String(v || "").split(","))
    .map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0 && x <= 120);
  return [...new Set(list)].sort((a, b) => b - a).slice(0, LIMITS.warnings);
}

function settingsRowToObj(r) {
  return {
    enabled: !!r?.enabled,
    weekdayMinutes: r ? r.weekday_minutes : DEFAULTS.weekdayMinutes,
    weekendMinutes: r ? r.weekend_minutes : DEFAULTS.weekendMinutes,
    loginName: r?.login_name || "",
    warnMinutes: r ? parseWarn(r.warn_minutes) : DEFAULTS.warnMinutes,
    graceMinutes: r ? r.grace_minutes : DEFAULTS.graceMinutes,
    // ?? because rows from before these columns existed can come back from a snapshot without them.
    mode: MODES.has(r?.mode) ? r.mode : DEFAULTS.mode,
    turnMinutes: r?.turn_minutes ?? DEFAULTS.turnMinutes,
    rechargeFast: r?.recharge_fast ?? DEFAULTS.rechargeFast,
    rechargeNormal: r?.recharge_normal ?? DEFAULTS.rechargeNormal,
    rechargeSlow: r?.recharge_slow ?? DEFAULTS.rechargeSlow,
  };
}

// --- Turns (pure, tested directly) ------------------------------------------------
// turn = { charge: seconds left, at: ms, onBreak, activity, activityAt: ms, activityBy }; s = settings.

/** Charge gained per second of not playing. */
function rechargeRate(turn, s) {
  const speed = ACTIVITIES[turn.activity] || NOTHING_SAID;
  const minutes = { fast: s.rechargeFast, normal: s.rechargeNormal, slow: s.rechargeSlow }[speed];
  return minutes > 0 ? s.turnMinutes / minutes : Infinity;
}

/** The turn as of NOW, with PLAYED seconds of the time since turn.at spent playing and the rest resting. */
function settleTurn(turn, s, now, played = 0) {
  const full = s.turnMinutes * 60;
  if (!turn) turn = { charge: full, at: now, onBreak: false, activity: "", activityAt: 0, activityBy: "" };
  const t = { ...turn, charge: Math.min(turn.charge, full), at: Math.max(now, turn.at) };
  const rest = Math.max(0, (now - turn.at) / 1000 - played);
  if (rest > 0) t.charge = Math.min(full, t.charge + rest * rechargeRate(turn, s));
  if (t.onBreak && t.charge >= full) t.onBreak = false;
  if (played > 0) {
    t.charge = Math.max(0, t.charge - played);
    if (t.charge <= 0) t.onBreak = true;
    if (t.activity && now - t.activityAt > ACTIVITY_SETTLE_MS) Object.assign(t, { activity: "", activityAt: 0, activityBy: "" });
  }
  return t;
}

/** When a settled turn will be fully charged (ms), if they don't play until then. */
function fullAt(turn, s) {
  const missing = s.turnMinutes * 60 - turn.charge;
  return missing <= 0 ? turn.at : turn.at + (missing / rechargeRate(turn, s)) * 1000;
}

function registerScreentime({ app, db, emitEvent, broadcastSSE, requireFamilyAuth, requireAdmin, rateLimit }) {
  const now = () => new Date().toISOString();
  // deviceId -> { at, active: [login], states: {login: state}, hostname }. In memory: it's "who is on right now".
  const live = new Map();

  function insertRow(fid, table, row) {
    const id = row.id || crypto.randomUUID();
    const data = { ...row, family_id: fid };
    delete data.id;
    const cols = ["id", ...Object.keys(data)];
    db.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
      .run(id, ...Object.values(data));
    emitEvent(fid, table, id, "insert", data);
    return id;
  }
  function updateRow(fid, table, id, fields) {
    if (Object.keys(fields).length === 0) return;
    const sets = Object.keys(fields).map((c) => `${c} = ?`).join(", ");
    db.prepare(`UPDATE ${table} SET ${sets} WHERE id = ? AND family_id = ?`).run(...Object.values(fields), id, fid);
    emitEvent(fid, table, id, "update", fields);
  }
  function deleteRow(fid, table, id) {
    db.prepare(`DELETE FROM ${table} WHERE id = ? AND family_id = ?`).run(id, fid);
    emitEvent(fid, table, id, "delete");
  }

  const isAdmin = (fid, mid) => !!db.prepare("SELECT is_admin FROM family_members WHERE id = ? AND family_id = ?").get(mid || "", fid)?.is_admin;
  const getUser = (fid, id) => db.prepare("SELECT * FROM users WHERE id = ? AND family_id = ?").get(id, fid);
  const getSettings = (fid, uid) => db.prepare("SELECT * FROM screentime_settings WHERE id = ? AND family_id = ?").get(uid, fid);
  const changed = (fid) => broadcastSSE(fid, "screentime:changed", {});

  const allowanceMinutes = (s, breaks, date) => (school.isSchoolDay(breaks, date) ? s.weekdayMinutes : s.weekendMinutes);

  function loadTurn(fid, uid) {
    const r = db.prepare("SELECT * FROM screentime_turns WHERE id = ? AND family_id = ?").get(uid, fid);
    return r && {
      charge: r.charge_seconds, at: Date.parse(r.charge_at) || 0, onBreak: !!r.on_break,
      activity: r.activity || "", activityAt: Date.parse(r.activity_at) || 0, activityBy: r.activity_by || "",
    };
  }
  function saveTurn(fid, uid, t) {
    const fields = {
      charge_seconds: Math.round(t.charge * 10) / 10, charge_at: new Date(t.at).toISOString(), on_break: t.onBreak ? 1 : 0,
      activity: t.activity, activity_at: t.activityAt ? new Date(t.activityAt).toISOString() : "", activity_by: t.activityBy,
    };
    if (db.prepare("SELECT 1 FROM screentime_turns WHERE id = ? AND family_id = ?").get(uid, fid)) updateRow(fid, "screentime_turns", uid, fields);
    else insertRow(fid, "screentime_turns", { id: uid, ...fields });
  }
  /** Their turn right now, for clients; null when turns are off for them. */
  function turnFor(fid, uid, s) {
    if (!s.enabled || !s.turnMinutes) return null;
    const t = settleTurn(loadTurn(fid, uid), s, Date.now());
    return {
      remainingSeconds: Math.floor(t.charge), fullSeconds: s.turnMinutes * 60, onBreak: t.onBreak,
      fullAt: new Date(fullAt(t, s)).toISOString(), activity: t.activity || null,
      speed: ACTIVITIES[t.activity] || NOTHING_SAID, activitySetBy: t.activityBy || null,
    };
  }

  /** One person's numbers for one day. */
  function dayFor(fid, uid, date, settingsRow) {
    const s = settingsRowToObj(settingsRow);
    const usage = db.prepare("SELECT device_id, seconds FROM screentime_usage WHERE family_id = ? AND user_id = ? AND date = ?").all(fid, uid, date);
    const adjustments = db.prepare("SELECT * FROM screentime_adjustments WHERE family_id = ? AND user_id = ? AND date = ? ORDER BY created_at").all(fid, uid, date);
    const usedSeconds = usage.reduce((t, u) => t + u.seconds, 0);
    const bonusSeconds = adjustments.reduce((t, a) => t + a.minutes * 60, 0);
    const allowanceSeconds = s.enabled ? allowanceMinutes(s, school.listBreaks(db, fid), date) * 60 : null;
    return {
      date, allowanceSeconds, bonusSeconds, usedSeconds,
      remainingSeconds: allowanceSeconds == null ? null : allowanceSeconds + bonusSeconds - usedSeconds,
      byDevice: usage.map((u) => ({ deviceId: u.device_id, seconds: u.seconds })),
      adjustments: adjustments.map((a) => ({ id: a.id, minutes: a.minutes, note: a.note, createdBy: a.created_by, createdAt: a.created_at })),
    };
  }

  /** Where this person is logged in right now, from recent device reports. */
  function liveFor(fid, login) {
    if (!login) return null;
    for (const [deviceId, l] of live) {
      if (l.familyId !== fid || Date.now() - l.at > ONLINE_MS || !l.active.includes(login)) continue;
      const dev = db.prepare("SELECT name FROM screentime_devices WHERE id = ? AND family_id = ?").get(deviceId, fid);
      if (!dev) continue;
      return { deviceId, deviceName: dev.name, state: l.states[login] || "ok", graceEndsAt: l.graceEndsAt?.[login] || null, at: new Date(l.at).toISOString() };
    }
    return null;
  }

  // --- Family endpoints ----------------------------------------------------------

  app.get("/api/screentime/state", requireFamilyAuth, (req, res) => {
    const fid = req.familyId;
    const date = validDate(req.query.date) || new Date().toISOString().slice(0, 10);
    const admin = isAdmin(fid, req.memberId);
    const settingsRows = new Map(db.prepare("SELECT * FROM screentime_settings WHERE family_id = ?").all(fid).map((r) => [r.id, r]));
    let people = db.prepare("SELECT id, name, role FROM users WHERE family_id = ? ORDER BY created_at, name").all(fid);
    people = admin
      ? people.filter((u) => u.role === "kid" || settingsRows.get(u.id)?.enabled)
      : people.filter((u) => u.id === req.memberId);
    const deviceNames = new Map(db.prepare("SELECT id, name FROM screentime_devices WHERE family_id = ?").all(fid).map((d) => [d.id, d.name]));
    const weekStart = shiftDate(date, -6);
    const breaks = school.listBreaks(db, fid);

    const out = people.map((u) => {
      const row = settingsRows.get(u.id);
      const settings = settingsRowToObj(row);
      const today = dayFor(fid, u.id, date, row);
      today.byDevice = today.byDevice.map((d) => ({ ...d, deviceName: deviceNames.get(d.deviceId) || "Removed computer" }));
      const used = new Map(db.prepare("SELECT date, SUM(seconds) AS s FROM screentime_usage WHERE family_id = ? AND user_id = ? AND date BETWEEN ? AND ? GROUP BY date")
        .all(fid, u.id, weekStart, date).map((r) => [r.date, r.s]));
      const bonus = new Map(db.prepare("SELECT date, SUM(minutes) AS m FROM screentime_adjustments WHERE family_id = ? AND user_id = ? AND date BETWEEN ? AND ? GROUP BY date")
        .all(fid, u.id, weekStart, date).map((r) => [r.date, r.m]));
      const week = [];
      for (let i = 6; i >= 0; i--) {
        const d = shiftDate(date, -i);
        const base = settings.enabled ? allowanceMinutes(settings, breaks, d) * 60 : null;
        week.push({ date: d, usedSeconds: used.get(d) || 0, allowanceSeconds: base == null ? null : base + (bonus.get(d) || 0) * 60 });
      }
      return { id: u.id, name: u.name, role: u.role, settings, today, week, turn: turnFor(fid, u.id, settings), live: settings.enabled ? liveFor(fid, settings.loginName) : null };
    });

    const result = { date, isAdmin: admin, people: out, serverTime: now(), schoolDay: school.isSchoolDay(breaks, date), dayOff: school.breakOn(breaks, date)?.name || null };
    // Everyone sees whose turn it could be (that's how kids know when to swap), not each other's history.
    result.turns = db.prepare("SELECT s.*, u.name FROM screentime_settings s JOIN users u ON u.id = s.id WHERE s.family_id = ? AND s.enabled = 1 ORDER BY u.name").all(fid)
      .map((r) => ({ id: r.id, name: r.name, turn: turnFor(fid, r.id, settingsRowToObj(r)), doneToday: dayFor(fid, r.id, date, r).remainingSeconds <= 0 }))
      .filter((r) => r.turn);
    if (admin) {
      result.devices = db.prepare("SELECT id, name, created_at FROM screentime_devices WHERE family_id = ? ORDER BY created_at").all(fid).map((d) => {
        const l = live.get(d.id);
        return { id: d.id, name: d.name, createdAt: d.created_at, lastSeenAt: l ? new Date(l.at).toISOString() : null, online: !!l && Date.now() - l.at < ONLINE_MS, hostname: l?.hostname || "", outdated: !!l && l.agent < AGENT_VERSION, agentVersion: l?.agent || null, updateError: l?.updateError || "" };
      });
    }
    res.json(result);
  });

  app.put("/api/screentime/members/:id", requireFamilyAuth, requireAdmin, (req, res) => {
    const fid = req.familyId;
    const user = getUser(fid, req.params.id);
    if (!user) return res.status(404).json({ error: "person not found" });
    const b = req.body || {};
    const fields = {};
    if (b.enabled !== undefined) fields.enabled = b.enabled ? 1 : 0;
    for (const [key, col] of [["weekdayMinutes", "weekday_minutes"], ["weekendMinutes", "weekend_minutes"]]) {
      if (b[key] === undefined) continue;
      if (!Number.isInteger(b[key]) || b[key] < 0 || b[key] > LIMITS.minutes) return res.status(400).json({ error: `${key} must be 0-${LIMITS.minutes} minutes` });
      fields[col] = b[key];
    }
    if (b.loginName !== undefined) {
      const login = str(b.loginName, 32)?.toLowerCase() ?? "";
      if (login && !LOGIN_RE.test(login)) return res.status(400).json({ error: "computer login should look like a Linux username (e.g. alex)" });
      if (login) {
        const taken = db.prepare("SELECT s.id, u.name FROM screentime_settings s LEFT JOIN users u ON u.id = s.id WHERE s.family_id = ? AND s.login_name = ? AND s.id != ?").get(fid, login, user.id);
        if (taken) return res.status(409).json({ error: `${taken.name || "someone else"} already uses the login "${login}"` });
      }
      fields.login_name = login;
    }
    if (b.warnMinutes !== undefined) {
      if (!Array.isArray(b.warnMinutes)) return res.status(400).json({ error: "warnMinutes must be a list of minutes" });
      fields.warn_minutes = parseWarn(b.warnMinutes).join(",");
    }
    if (b.graceMinutes !== undefined) {
      if (!Number.isInteger(b.graceMinutes) || b.graceMinutes < 0 || b.graceMinutes > LIMITS.grace) return res.status(400).json({ error: `graceMinutes must be 0-${LIMITS.grace}` });
      fields.grace_minutes = b.graceMinutes;
    }
    if (b.mode !== undefined) {
      if (!MODES.has(b.mode)) return res.status(400).json({ error: "mode must be nag or logout" });
      fields.mode = b.mode;
    }
    for (const [key, col] of [["turnMinutes", "turn_minutes"], ["rechargeFast", "recharge_fast"], ["rechargeNormal", "recharge_normal"], ["rechargeSlow", "recharge_slow"]]) {
      if (b[key] === undefined) continue;
      if (!Number.isInteger(b[key]) || b[key] < 0 || b[key] > LIMITS.recharge) return res.status(400).json({ error: `${key} must be 0-${LIMITS.recharge} minutes` });
      fields[col] = b[key];
    }
    fields.updated_at = now();
    if (getSettings(fid, user.id)) updateRow(fid, "screentime_settings", user.id, fields);
    else {
      insertRow(fid, "screentime_settings", {
        id: user.id, enabled: 0, weekday_minutes: DEFAULTS.weekdayMinutes, weekend_minutes: DEFAULTS.weekendMinutes,
        login_name: "", warn_minutes: DEFAULTS.warnMinutes.join(","), grace_minutes: DEFAULTS.graceMinutes, ...fields,
      });
    }
    changed(fid);
    res.json({ id: user.id, settings: settingsRowToObj(getSettings(fid, user.id)) });
  });

  app.post("/api/screentime/members/:id/adjust", requireFamilyAuth, requireAdmin, (req, res) => {
    const fid = req.familyId;
    const user = getUser(fid, req.params.id);
    if (!user) return res.status(404).json({ error: "person not found" });
    const b = req.body || {};
    const date = validDate(b.date);
    if (!date) return res.status(400).json({ error: "date (YYYY-MM-DD) required" });
    if (!Number.isInteger(b.minutes) || b.minutes === 0 || Math.abs(b.minutes) > LIMITS.adjust) {
      return res.status(400).json({ error: `minutes must be a whole number between -${LIMITS.adjust} and ${LIMITS.adjust}, not 0` });
    }
    const id = insertRow(fid, "screentime_adjustments", {
      user_id: user.id, date, minutes: b.minutes, note: str(b.note, LIMITS.note) || "", created_by: req.memberId, created_at: now(),
    });
    changed(fid);
    res.json({ id, today: dayFor(fid, user.id, date, getSettings(fid, user.id)) });
  });

  app.post("/api/screentime/members/:id/activity", requireFamilyAuth, (req, res) => {
    const fid = req.familyId;
    if (req.params.id !== req.memberId && !isAdmin(fid, req.memberId)) return res.status(403).json({ error: "you can only set this for yourself" });
    const user = getUser(fid, req.params.id);
    if (!user) return res.status(404).json({ error: "person not found" });
    const activity = req.body?.activity || "";
    if (activity && !Object.hasOwn(ACTIVITIES, activity)) return res.status(400).json({ error: "unknown activity" });
    const s = settingsRowToObj(getSettings(fid, user.id));
    if (!s.enabled || !s.turnMinutes) return res.status(400).json({ error: "turns are off for this person" });
    // Bank what the old activity earned so far, then switch.
    const t = settleTurn(loadTurn(fid, user.id), s, Date.now());
    saveTurn(fid, user.id, { ...t, activity, activityAt: activity ? t.at : 0, activityBy: activity ? req.memberId : "" });
    changed(fid);
    res.json({ turn: turnFor(fid, user.id, s) });
  });

  app.post("/api/screentime/members/:id/end-break", requireFamilyAuth, requireAdmin, (req, res) => {
    const fid = req.familyId;
    const user = getUser(fid, req.params.id);
    if (!user) return res.status(404).json({ error: "person not found" });
    const s = settingsRowToObj(getSettings(fid, user.id));
    if (!s.enabled || !s.turnMinutes) return res.status(400).json({ error: "turns are off for this person" });
    saveTurn(fid, user.id, settleTurn(null, s, Date.now()));
    changed(fid);
    res.json({ turn: turnFor(fid, user.id, s) });
  });

  app.delete("/api/screentime/adjustments/:id", requireFamilyAuth, requireAdmin, (req, res) => {
    const row = db.prepare("SELECT id FROM screentime_adjustments WHERE id = ? AND family_id = ?").get(req.params.id, req.familyId);
    if (!row) return res.status(404).json({ error: "not found" });
    deleteRow(req.familyId, "screentime_adjustments", row.id);
    changed(req.familyId);
    res.json({ ok: true });
  });

  app.post("/api/screentime/devices", requireFamilyAuth, requireAdmin, (req, res) => {
    const fid = req.familyId;
    const name = str(req.body?.name, LIMITS.deviceName);
    if (!name) return res.status(400).json({ error: "name required" });
    const count = db.prepare("SELECT COUNT(*) AS n FROM screentime_devices WHERE family_id = ?").get(fid).n;
    if (count >= LIMITS.devices) return res.status(400).json({ error: "too many computers" });
    const id = crypto.randomUUID();
    const secret = crypto.randomBytes(24).toString("base64url");
    insertRow(fid, "screentime_devices", { id, name, token_hash: hashSecret(secret), created_by: req.memberId, created_at: now() });
    changed(fid);
    res.json({ id, name, token: `psd_${id}.${secret}` });
  });

  app.delete("/api/screentime/devices/:id", requireFamilyAuth, requireAdmin, (req, res) => {
    const row = db.prepare("SELECT id FROM screentime_devices WHERE id = ? AND family_id = ?").get(req.params.id, req.familyId);
    if (!row) return res.status(404).json({ error: "not found" });
    deleteRow(req.familyId, "screentime_devices", row.id);
    live.delete(row.id);
    changed(req.familyId);
    res.json({ ok: true });
  });

  // The agent's files, for `curl -O` on the family computer. Fixed list, nothing secret in them.
  app.get("/screentime-agent/:file", (req, res) => {
    if (!AGENT_FILES.has(req.params.file)) return res.status(404).send("not found");
    res.setHeader("Cache-Control", "no-cache");
    res.type("text/plain").sendFile(path.join(AGENT_DIR, req.params.file));
  });

  // --- Device endpoint -------------------------------------------------------------

  const deviceLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false,
    skipSuccessfulRequests: true, message: { error: "too many failed device requests" },
  });

  function requireDevice(req, res, next) {
    const m = /^Bearer psd_([0-9a-f-]{36})\.([A-Za-z0-9_-]{20,64})$/.exec(req.get("authorization") || "");
    const dev = m && db.prepare("SELECT * FROM screentime_devices WHERE id = ?").get(m[1]);
    if (!dev || !crypto.timingSafeEqual(Buffer.from(hashSecret(m[2])), Buffer.from(dev.token_hash))) {
      return res.status(401).json({ error: "unknown or removed computer" });
    }
    req.device = dev;
    req.familyId = dev.family_id;
    next();
  }

  app.post("/api/screentime/device/report", deviceLimiter, requireDevice, (req, res) => {
    const fid = req.familyId;
    const dev = req.device;
    const b = req.body || {};
    const date = validDate(b.date);
    // The computer's local date: allow for time zones, refuse anything wildly off.
    if (!date || Math.abs(Date.parse(`${date}T12:00:00Z`) - Date.now()) > 2 * DAY_MS) {
      return res.status(400).json({ error: "date must be the computer's local date (YYYY-MM-DD)" });
    }
    const usage = b.usage && typeof b.usage === "object" && !Array.isArray(b.usage) ? b.usage : {};
    if (Object.keys(usage).length > LIMITS.logins) return res.status(400).json({ error: "too many logins" });
    const active = (Array.isArray(b.active) ? b.active : []).filter((l) => typeof l === "string" && LOGIN_RE.test(l)).slice(0, LIMITS.logins);
    const states = {};
    const graceEndsAt = {};
    for (const [login, st] of Object.entries(b.states && typeof b.states === "object" ? b.states : {}).slice(0, LIMITS.logins)) {
      if (LOGIN_RE.test(login) && AGENT_STATES.has(st)) states[login] = st;
    }
    for (const [login, t] of Object.entries(b.graceEndsAt && typeof b.graceEndsAt === "object" ? b.graceEndsAt : {}).slice(0, LIMITS.logins)) {
      if (LOGIN_RE.test(login) && typeof t === "string" && !Number.isNaN(Date.parse(t))) graceEndsAt[login] = new Date(t).toISOString();
    }

    const settings = db.prepare("SELECT * FROM screentime_settings WHERE family_id = ? AND enabled = 1 AND login_name != ''").all(fid);
    let dirty = false;
    db.transaction(() => {
      for (const s of settings) {
        const reported = usage[s.login_name];
        if (!Number.isFinite(reported) || reported <= 0) continue;
        const seconds = Math.min(Math.floor(reported), 86400);
        const id = `${s.id}:${date}:${dev.id}`;
        const row = db.prepare("SELECT seconds FROM screentime_usage WHERE id = ? AND family_id = ?").get(id, fid);
        if (!row) {
          insertRow(fid, "screentime_usage", { id, user_id: s.id, date, device_id: dev.id, seconds, updated_at: now() });
        } else if (seconds > row.seconds) {
          updateRow(fid, "screentime_usage", id, { seconds, updated_at: now() });
        } else continue;
        dirty = true;
        const o = settingsRowToObj(s);
        if (o.turnMinutes) saveTurn(fid, s.id, settleTurn(loadTurn(fid, s.id), o, Date.now(), seconds - (row?.seconds || 0)));
      }
    })();

    const prev = live.get(dev.id);
    const next = { familyId: fid, at: Date.now(), active, states, graceEndsAt, hostname: str(b.hostname, 64) || "", agent: parseInt(b.agent, 10) || 1, updateError: str(b.updateError, 200) || "" };
    live.set(dev.id, next);
    if (dirty || !prev || Date.now() - prev.at > ONLINE_MS || JSON.stringify([prev.active, prev.states]) !== JSON.stringify([active, states])) changed(fid);

    const names = new Map(db.prepare("SELECT id, name FROM users WHERE family_id = ?").all(fid).map((u) => [u.id, u.name]));
    const breaks = school.listBreaks(db, fid);
    const everyone = settings.map((s) => {
      const o = settingsRowToObj(s);
      return { s, o, day: dayFor(fid, s.id, date, s), turn: turnFor(fid, s.id, o) };
    });
    res.json({
      date,
      serverTime: now(),
      agentVersion: LATEST_AGENT,
      members: everyone.map(({ s, o, day, turn }) => {
        const upNext = everyone.filter((x) => x.s.id !== s.id && x.turn && !x.turn.onBreak && x.day.remainingSeconds > 0)
          .sort((a, b) => b.turn.remainingSeconds - a.turn.remainingSeconds)[0];
        const unlimited = o.mode === "nag" && next.agent < 2; // it would log them out
        return {
          login: s.login_name, userId: s.id, name: names.get(s.id) || "",
          allowanceSeconds: day.allowanceSeconds, bonusSeconds: day.bonusSeconds, usedSeconds: day.usedSeconds,
          deviceSeconds: day.byDevice.find((d) => d.deviceId === dev.id)?.seconds || 0,
          remainingSeconds: unlimited ? null : day.remainingSeconds,
          weekdayMinutes: unlimited ? null : o.weekdayMinutes, weekendMinutes: unlimited ? null : o.weekendMinutes,
          // Allowances for the next days, for a computer that's offline then (it doesn't know about days off).
          upcoming: Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((i) => shiftDate(date, i)).map((d) => [d, allowanceMinutes(o, breaks, d) * 60])),
          mode: o.mode, turn: turn && { ...turn, upNext: upNext ? names.get(upNext.s.id) || "" : "" },
          warnMinutes: o.warnMinutes, graceMinutes: o.graceMinutes,
        };
      }),
    });
  });
}

module.exports = { initScreentimeSchema, registerScreentime, SCREENTIME_TABLES, shiftDate, settleTurn, fullAt, ACTIVITIES };
