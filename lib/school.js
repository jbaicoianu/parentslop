/**
 * School calendar: the days a family's kids are off school. A school day is Monday-Friday outside every
 * break. Used by screen time (days off get the weekend allowance) and by tasks marked "school days only"
 * (hidden on days off, and days off don't break their streak).
 *
 * Data: school_breaks (in the event log): start_date, end_date (inclusive; '' = until further notice), name.
 * Dates are typed or pasted in by a parent (Admin > School). This repo is public, so don't add a real
 * school's calendar to it.
 *
 * Endpoints:
 *   GET    /api/school/breaks       family session
 *   POST   /api/school/breaks       parent: { startDate, endDate, name } or { text } (one break per line, see parseLine)
 *   DELETE /api/school/breaks/:id   parent
 * Changes broadcast "school:changed" with the full list.
 */

const crypto = require("crypto");

const SCHOOL_TABLES = ["school_breaks"];
const LIMITS = { name: 80, breaks: 300, text: 20000 };

function initSchoolSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS school_breaks (
      id TEXT NOT NULL PRIMARY KEY,
      family_id TEXT DEFAULT '',
      start_date TEXT DEFAULT '',
      end_date TEXT DEFAULT '',
      name TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT ''
    )
  `);
  try { db.exec("SELECT crsql_as_crr('school_breaks')"); } catch (e) {
    if (!e.message.includes("already")) throw e;
  }
  db.exec("CREATE INDEX IF NOT EXISTS school_breaks_family ON school_breaks (family_id, start_date)");
}

function validDate(v) {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const t = Date.parse(`${v}T12:00:00Z`);
  return Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== v ? null : v;
}

/** "2026-12-21 to 2027-01-01 Winter break", "2026-11-11 Veterans Day", "2027-06-11 onwards Summer". null = not a break. */
function parseLine(line) {
  const m = /^\s*(\d{4}-\d{2}-\d{2})(?:\s*(?:to|-|–|\.\.)\s*(\d{4}-\d{2}-\d{2})|\s+(onwards))?(.*)$/i.exec(line);
  if (!m) return null;
  return { startDate: m[1], endDate: m[3] ? "" : m[2] || m[1], name: m[4].replace(/^[\s,:\-–]+/, "") };
}

const listBreaks = (db, fid) => db.prepare("SELECT * FROM school_breaks WHERE family_id = ? ORDER BY start_date, end_date").all(fid)
  .map((r) => ({ id: r.id, startDate: r.start_date, endDate: r.end_date, name: r.name }));

const breakOn = (breaks, date) => breaks.find((b) => b.startDate <= date && (!b.endDate || date <= b.endDate)) || null;

/** Is DATE (YYYY-MM-DD) a school day, given listBreaks()? */
function isSchoolDay(breaks, date) {
  const dow = new Date(`${date}T12:00:00Z`).getUTCDay();
  return dow !== 0 && dow !== 6 && !breakOn(breaks, date);
}

function registerSchool({ app, db, emitEvent, broadcastSSE, requireFamilyAuth, requireAdmin }) {
  app.get("/api/school/breaks", requireFamilyAuth, (req, res) => res.json(listBreaks(db, req.familyId)));

  app.post("/api/school/breaks", requireFamilyAuth, requireAdmin, (req, res) => {
    const fid = req.familyId;
    const b = req.body || {};
    let items;
    if (typeof b.text === "string") {
      if (b.text.length > LIMITS.text) return res.status(400).json({ error: "too much text" });
      const lines = b.text.split(/\r?\n/).filter((l) => l.trim());
      items = lines.map(parseLine);
      const bad = items.findIndex((x) => !x);
      if (bad >= 0) return res.status(400).json({ error: `can't read this line: "${lines[bad].trim().slice(0, 80)}"` });
    } else items = [{ startDate: b.startDate, endDate: b.endDate ?? b.startDate, name: b.name }];
    if (!items.length) return res.status(400).json({ error: "nothing to add" });
    for (const it of items) {
      if (!validDate(it.startDate) || (it.endDate !== "" && (!validDate(it.endDate) || it.endDate < it.startDate))) {
        return res.status(400).json({ error: `check these dates: ${String(it.startDate).slice(0, 20)} to ${String(it.endDate).slice(0, 20)}` });
      }
    }
    const existing = listBreaks(db, fid);
    const seen = new Set(existing.map((x) => `${x.startDate}|${x.endDate}`));
    const fresh = items.filter((x) => !seen.has(`${x.startDate}|${x.endDate}`) && seen.add(`${x.startDate}|${x.endDate}`));
    if (existing.length + fresh.length > LIMITS.breaks) return res.status(400).json({ error: "too many dates" });
    db.transaction(() => {
      for (const it of fresh) {
        const id = crypto.randomUUID();
        const row = {
          family_id: fid, start_date: it.startDate, end_date: it.endDate, created_by: req.memberId, created_at: new Date().toISOString(),
          name: (typeof it.name === "string" ? it.name : "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, LIMITS.name) || "No school",
        };
        db.prepare(`INSERT INTO school_breaks (id, ${Object.keys(row).join(", ")}) VALUES (?, ${Object.keys(row).map(() => "?").join(", ")})`).run(id, ...Object.values(row));
        emitEvent(fid, "school_breaks", id, "insert", row);
      }
    })();
    const breaks = listBreaks(db, fid);
    broadcastSSE(fid, "school:changed", breaks);
    broadcastSSE(fid, "screentime:changed", {});
    res.json({ added: fresh.length, breaks });
  });

  app.delete("/api/school/breaks/:id", requireFamilyAuth, requireAdmin, (req, res) => {
    const fid = req.familyId;
    if (!db.prepare("DELETE FROM school_breaks WHERE id = ? AND family_id = ?").run(req.params.id, fid).changes) return res.status(404).json({ error: "not found" });
    emitEvent(fid, "school_breaks", req.params.id, "delete");
    const breaks = listBreaks(db, fid);
    broadcastSSE(fid, "school:changed", breaks);
    broadcastSSE(fid, "screentime:changed", {});
    res.json({ breaks });
  });
}

module.exports = { initSchoolSchema, registerSchool, SCHOOL_TABLES, listBreaks, breakOn, isSchoolDay, parseLine };
