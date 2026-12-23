// ps-admin-school: the family's school calendar (days off). Used by screen time (days off get the weekend
// allowance) and by "school days only" tasks. Dates can be added one at a time or pasted as a list.
class PsAdminSchool extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._msg = "";
    this._unsubs = [];
    this.shadowRoot.addEventListener("click", (e) => this._onClick(e));
    this.shadowRoot.addEventListener("submit", (e) => this._onSubmit(e));
  }

  connectedCallback() {
    this._unsubs.push(
      eventBus.on("school:changed", () => this.render()),
      eventBus.on("user:changed", () => this.render()),
    );
    this.render();
  }

  disconnectedCallback() { this._unsubs.forEach((u) => u()); }

  _esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  // The server pushes "school:changed" with the new list, which re-renders this.
  async _api(url, method, body) {
    try {
      return await tracker.apiFetch(url, { method, body: body && JSON.stringify(body) });
    } catch (e) {
      this._msg = e.message;
      const el = this.shadowRoot.getElementById("msg");
      if (el) el.textContent = this._msg; // keep what they typed
      return null;
    }
  }

  async _onClick(e) {
    const btn = e.target.closest("[data-remove]");
    if (!btn || !confirm(`Remove ${btn.dataset.name}?`)) return;
    this._msg = "";
    await this._api(`/api/school/breaks/${btn.dataset.remove}`, "DELETE");
  }

  async _onSubmit(e) {
    e.preventDefault();
    const f = e.target.elements;
    const body = e.target.dataset.form === "paste"
      ? { text: f.text.value }
      : { startDate: f.start.value, endDate: f.end.value || f.start.value, name: f.name.value };
    const r = await this._api("/api/school/breaks", "POST", body);
    if (!r) return;
    this._msg = r.added ? `Added ${r.added}.` : "Those dates were already there.";
    // The push may have re-rendered already, so the submitted form is gone: clear by rendering anew.
    this.shadowRoot.innerHTML = "";
    this.render();
  }

  _range(b) {
    const fmt = (d) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
    if (!b.endDate) return `${fmt(b.startDate)} onwards`;
    return b.startDate === b.endDate ? fmt(b.startDate) : `${fmt(b.startDate)} – ${fmt(b.endDate)}`;
  }

  render() {
    // Don't wipe a half-filled form when an update arrives.
    const old = this.shadowRoot.querySelector("textarea")?.value || "";
    const today = tracker.dateKey(new Date().toISOString());
    const breaks = tracker.getSchoolBreaks();
    const current = breaks.filter((b) => !b.endDate || b.endDate >= today);
    const past = breaks.length - current.length;
    const off = tracker.getSchoolBreak(today);
    this.shadowRoot.innerHTML = `
      <style>${tracker.TRACKER_CSS}
        .row { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-radius: var(--radius-md); background: #161724; margin-bottom: 6px; }
        .row .grow { flex: 1; min-width: 0; }
        .name { font-size: 0.88rem; }
        .when { font-size: 0.75rem; color: var(--muted); margin-top: 2px; }
        .now { color: var(--success); }
        form { margin-top: 16px; }
        textarea { width: 100%; box-sizing: border-box; min-height: 130px; font-family: monospace; font-size: 0.78rem; }
        .hint { font-size: 0.75rem; color: var(--muted); margin: 4px 0 10px; }
        #msg { font-size: 0.82rem; min-height: 1.2em; margin-top: 10px; }
      </style>
      <div class="panel">
        <div class="panel-title">School calendar</div>
        <div class="panel-subtitle">Today is ${off ? `a day off (${this._esc(off.name)})` : tracker.isSchoolDay(today) ? "a school day" : "the weekend"}. Days off get the weekend screen time, and tasks marked "School days only" are skipped.</div>
        <div style="margin-top:12px">
          ${current.map((b) => `<div class="row"><div class="grow">
              <div class="name">${this._esc(b.name)}</div>
              <div class="when ${b === off ? "now" : ""}">${this._esc(this._range(b))}${b === off ? " · now" : ""}</div></div>
            <button class="btn btn-sm btn-ghost" data-remove="${this._esc(b.id)}" data-name="${this._esc(b.name)}">Remove</button></div>`).join("")
            || `<div class="empty-state">No days off coming up. Add them below.</div>`}
          ${past ? `<div class="hint">${past} past ${past === 1 ? "entry" : "entries"} not shown (kept so streaks stay right).</div>` : ""}
        </div>
        <div id="msg" role="status">${this._esc(this._msg)}</div>
        <form data-form="one">
          <div class="form-row">
            <div class="form-group"><label>First day off<input type="date" name="start" required></label></div>
            <div class="form-group"><label>Last day off<input type="date" name="end"></label></div>
            <div class="form-group" style="flex:2"><label>Name<input type="text" name="name" maxlength="80" placeholder="Spring break"></label></div>
          </div>
          <button class="btn btn-sm" type="submit">Add</button>
        </form>
        <form data-form="paste">
          <div class="form-group"><label>Or paste a list, one per line
            <textarea name="text" required placeholder="2030-12-23 to 2031-01-03 Winter break&#10;2031-02-17 Presidents' Day&#10;2031-06-12 onwards Summer break">${this._esc(old)}</textarea></label></div>
          <button class="btn btn-sm" type="submit">Add list</button>
        </form>
      </div>`;
  }
}

customElements.define("ps-admin-school", PsAdminSchool);
