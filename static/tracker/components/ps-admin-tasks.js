// ps-admin-tasks: Admin task CRUD (rewards, recurrence, bonuses, penalties)
class PsAdminTasks extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._editing = null; // taskId or null
    this._unsubs = [];
  }

  connectedCallback() {
    this._unsubs.push(eventBus.on("tasks:changed", () => this.render()));
    this.render();
  }

  disconnectedCallback() {
    this._unsubs.forEach((u) => u());
  }

  _showForm(taskId = null) {
    this._editing = taskId;
    this.render();
  }

  render() {
    const tasks = trackerStore.tasks.data.filter((t) => !t.archived);
    const penalties = trackerStore.tasks.data.filter((t) => !t.archived && t.isPenalty);
    const currencies = trackerStore.currencies.data;
    const users = trackerStore.users.data;

    if (this._editing !== null || this._editing === "new") {
      this._renderForm();
      return;
    }

    this.shadowRoot.innerHTML = `
      <style>${tracker.TRACKER_CSS}
        .task-item {
          display: flex;
          align-items: center;
          gap: 10px;
          padding: 10px 12px;
          border-radius: var(--radius-md);
          background: linear-gradient(145deg, #161724, #0e0f18);
          border: 1px solid rgba(255, 255, 255, 0.03);
          margin-bottom: 6px;
        }
        .task-item-info { flex: 1; min-width: 0; }
        .task-item-name { font-size: 0.88rem; font-weight: 500; }
        .task-item-meta { font-size: 0.72rem; color: var(--muted); margin-top: 2px; }
        .penalty-tag { color: var(--danger); font-weight: 600; }
        .toolbar { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; }
        .section-label { font-size: 0.78rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; margin: 16px 0 8px; }
      </style>
      <div class="panel">
        <div class="toolbar">
          <div>
            <div class="panel-title">Manage Tasks</div>
            <div class="panel-subtitle">${tasks.length} tasks, ${penalties.length} penalties</div>
          </div>
          <div class="flex gap-2">
            <button class="btn btn-sm" id="add-task">+ Task</button>
            <button class="btn btn-sm btn-danger" id="add-penalty">+ Penalty</button>
          </div>
        </div>

        ${tasks.filter(t => !t.isPenalty).length > 0 ? `
          <div class="section-label">Tasks</div>
          ${tasks.filter(t => !t.isPenalty).map((t) => `
            <div class="task-item">
              <div class="task-item-info">
                <div class="task-item-name">${t.name}${t.recurrence === "transient" ? (t.available ? ' <span style="color:var(--success);font-size:0.72rem;font-weight:600">● active</span>' : ' <span style="color:var(--muted);font-size:0.72rem">○ inactive</span>') : ""}</div>
                <div class="task-item-meta">
                  ${t.recurrence}${t.activeDays?.length ? " (" + t.activeDays.map(d => ["Su","Mo","Tu","We","Th","Fr","Sa"][d]).join(",") + ")" : ""}${t.schoolDaysOnly && t.recurrence === "daily" ? " (school days)" : ""} · ${t.category === "jobboard" ? "job board" : "routine"} · ${this._rewardText(t)}
                  ${t.payType === "hourly" ? "· hourly" : ""}
                  ${t.maxPayout ? `· max ${this._rewardTextFromHash(t.maxPayout)}` : ""}
                  ${t.multiUser === false ? "· single" : ""}
                  ${t.requiredTags?.length ? `· tags: ${t.requiredTags.join(", ")}` : ""}
                  ${t.requiresApproval ? "· approval required" : ""}
                  ${t.streakBonus ? `· streak ${t.streakBonus.threshold}d=${t.streakBonus.multiplier}x` : ""}
                  ${t.timerBonus ? `· timer ${t.timerBonus.mode === "over" ? "≥" : "<"}${t.timerBonus.targetSeconds}s=${t.timerBonus.multiplier}x` : ""}
                  ${t.bonusCriteria?.length ? `· ${t.bonusCriteria.length} bonus criteria` : ""}
                </div>
              </div>
              ${t.recurrence === "transient" ? (t.available
                ? `<button class="btn btn-sm btn-ghost" data-deactivate="${t.id}" style="color:var(--warning)">Deactivate</button>`
                : `<button class="btn btn-sm btn-success" data-activate="${t.id}">Activate</button>`
              ) : ""}
              <button class="btn btn-sm btn-ghost" data-edit="${t.id}">Edit</button>
              <button class="btn btn-sm btn-ghost" data-archive="${t.id}" style="color:var(--danger)">×</button>
            </div>
          `).join("")}
        ` : ""}

        ${penalties.length > 0 ? `
          <div class="section-label">Penalties</div>
          ${penalties.map((t) => `
            <div class="task-item">
              <div class="task-item-info">
                <div class="task-item-name"><span class="penalty-tag">−</span> ${t.name}</div>
                <div class="task-item-meta">${this._rewardText(t)}</div>
              </div>
              <button class="btn btn-sm btn-ghost" data-apply-penalty="${t.id}">Apply</button>
              <button class="btn btn-sm btn-ghost" data-edit="${t.id}">Edit</button>
              <button class="btn btn-sm btn-ghost" data-archive="${t.id}" style="color:var(--danger)">×</button>
            </div>
          `).join("")}
        ` : ""}

        ${tasks.length === 0 ? `
          <div class="empty-state">
            <strong>No tasks yet.</strong> Create a task or penalty to get started.
          </div>
        ` : ""}
      </div>
    `;

    this.shadowRoot.getElementById("add-task")?.addEventListener("click", () => {
      this._editing = "new";
      this._isPenaltyForm = false;
      this.render();
    });

    this.shadowRoot.getElementById("add-penalty")?.addEventListener("click", () => {
      this._editing = "new";
      this._isPenaltyForm = true;
      this.render();
    });

    this.shadowRoot.querySelectorAll("[data-edit]").forEach((btn) => {
      btn.addEventListener("click", () => this._showForm(btn.dataset.edit));
    });

    this.shadowRoot.querySelectorAll("[data-activate]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await tracker.activateTransientTask(btn.dataset.activate);
        eventBus.emit("toast:show", { message: "Task activated!", type: "success" });
      });
    });

    this.shadowRoot.querySelectorAll("[data-deactivate]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await tracker.deactivateTransientTask(btn.dataset.deactivate);
        eventBus.emit("toast:show", { message: "Task deactivated.", type: "warning" });
      });
    });

    this.shadowRoot.querySelectorAll("[data-archive]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (confirm("Archive this task?")) {
          await tracker.archiveTask(btn.dataset.archive);
        }
      });
    });

    this.shadowRoot.querySelectorAll("[data-apply-penalty]").forEach((btn) => {
      btn.addEventListener("click", () => this._applyPenalty(btn.dataset.applyPenalty));
    });
  }

  _rewardText(t) {
    if (!t.rewards || Object.keys(t.rewards).length === 0) return "no reward";
    return Object.entries(t.rewards)
      .map(([cid, amt]) => tracker.formatAmount(amt, cid))
      .join(", ");
  }

  _rewardTextFromHash(hash) {
    if (!hash || Object.keys(hash).length === 0) return "";
    return Object.entries(hash)
      .map(([cid, amt]) => tracker.formatAmount(amt, cid))
      .join(", ");
  }

  _applyPenalty(taskId) {
    const users = trackerStore.users.data;
    if (users.length === 0) { alert("No users."); return; }

    const names = users.map((u, i) => `${i + 1}. ${u.name}`).join("\n");
    const choice = prompt(`Apply penalty to which user?\n${names}\n\nEnter number:`);
    if (!choice) return;
    const idx = parseInt(choice) - 1;
    if (idx < 0 || idx >= users.length) { alert("Invalid choice."); return; }

    const note = prompt("Optional note (leave blank for none):") || "";
    tracker.logPenalty(taskId, users[idx].id, note).then(() => this.render());
    if (typeof slopSFX !== "undefined") slopSFX.sadTrombone();
    eventBus.emit("toast:show", { message: "Penalty applied.", type: "danger" });
  }

  _renderForm() {
    const currencies = trackerStore.currencies.data;
    const users = trackerStore.users.data;
    const isNew = this._editing === "new";
    const task = isNew ? null : trackerStore.tasks.data.find((t) => t.id === this._editing);
    const isPenalty = isNew ? this._isPenaltyForm : (task?.isPenalty ?? false);

    const name = task?.name || "";
    const description = task?.description || "";
    const recurrence = task?.recurrence || "daily";
    const requiresApproval = task?.requiresApproval ?? false;
    const rewards = task?.rewards || {};
    const streakThreshold = task?.streakBonus?.threshold || "";
    const streakMultiplier = task?.streakBonus?.multiplier || "";
    const timerTarget = task?.timerBonus?.targetSeconds || "";
    const timerMultiplier = task?.timerBonus?.multiplier || "";
    const timerMode = task?.timerBonus?.mode || "under";
    const timerTickSound = task?.timerBonus?.tickSound || "click";
    const timerHitSound = task?.timerBonus?.hitSound || "success";
    const timerAnimation = task?.timerBonus?.animation || "none";
    const timerAnimationOverrides = task?.timerBonus?.animationOverrides || {};
    const brushPattern = task?.timerBonus?.brushPattern || "classic";
    const brushPatternOverrides = task?.timerBonus?.brushPatternOverrides || {};
    const usesGuidedBrush = timerAnimation === "toothbrush-guided" || Object.values(timerAnimationOverrides).includes("toothbrush-guided");
    const bonusCriteria = task?.bonusCriteria || [];
    const activeDays = task?.activeDays || [];
    const deadline = task?.deadline || "";
    const assignedUsers = task?.assignedUsers || [];
    const requiredTags = task?.requiredTags || [];
    const category = task?.category || "routine";
    const payType = task?.payType || "fixed";
    const multiUser = task?.multiUser ?? true;
    const maxPayout = task?.maxPayout || {};
    const allTags = [...new Set(users.flatMap((u) => u.tags || []))];

    this.shadowRoot.innerHTML = `
      <style>${tracker.TRACKER_CSS}
        h3 { font-size: 1rem; margin: 0 0 14px; color: var(--accent); }
        .checkbox-row {
          display: flex;
          align-items: center;
          gap: 8px;
          margin-bottom: 12px;
        }
        .checkbox-row label {
          font-size: 0.82rem;
          color: var(--muted);
          cursor: pointer;
        }
        .checkbox-row input[type="checkbox"] {
          accent-color: var(--accent);
          width: 18px;
          height: 18px;
        }
        .section-label {
          font-size: 0.75rem;
          color: var(--muted);
          text-transform: uppercase;
          letter-spacing: 0.04em;
          margin: 14px 0 8px;
        }
        .reward-row {
          display: flex;
          gap: 8px;
          align-items: center;
          margin-bottom: 6px;
        }
        .reward-row .currency-name {
          font-size: 0.82rem;
          min-width: 80px;
          color: var(--muted);
        }
        .reward-row input {
          width: 100px;
          background: #0d0e16;
          border: 1px solid var(--border-subtle);
          border-radius: var(--radius-sm);
          padding: 6px 10px;
          font-size: 0.84rem;
          color: var(--text);
          font-family: inherit;
        }
        .user-checkboxes {
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
        }
        .user-check { display: flex; align-items: center; gap: 4px; }
        .user-check label { font-size: 0.8rem; color: var(--muted); cursor: pointer; }
        .user-check input { accent-color: var(--accent); }
        .day-toggles {
          display: flex;
          gap: 4px;
          margin-bottom: 14px;
        }
        .day-toggle {
          width: 36px;
          height: 36px;
          border-radius: 50%;
          border: 1px solid var(--border-subtle);
          background: #0d0e16;
          color: var(--muted);
          font-size: 0.75rem;
          font-weight: 600;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          transition: background 120ms, border-color 120ms, color 120ms;
          font-family: inherit;
          appearance: none;
        }
        .day-toggle.active {
          background: var(--accent-soft);
          border-color: var(--accent);
          color: var(--accent);
        }
        .day-toggle:hover {
          border-color: var(--accent);
        }
        .bonus-criterion-row {
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
          align-items: center;
          margin-bottom: 6px;
        }
        .bonus-criterion-row input[type="text"] {
          flex: 1 1 100px;
          min-width: 0;
          background: #0d0e16;
          border: 1px solid var(--border-subtle);
          border-radius: var(--radius-sm);
          padding: 6px 10px;
          font-size: 0.84rem;
          color: var(--text);
          font-family: inherit;
        }
        .bonus-criterion-row input[type="number"] {
          width: 64px;
          background: #0d0e16;
          border: 1px solid var(--border-subtle);
          border-radius: var(--radius-sm);
          padding: 6px 10px;
          font-size: 0.84rem;
          color: var(--text);
          font-family: inherit;
        }
        .bonus-criterion-row .remove-criterion {
          appearance: none;
          border: none;
          background: transparent;
          color: var(--danger);
          cursor: pointer;
          font-size: 1.1rem;
          padding: 2px 6px;
          border-radius: 4px;
        }
        .bonus-criterion-row .remove-criterion:hover {
          background: rgba(255, 107, 129, 0.15);
        }
        .bonus-criterion-row .criterion-self {
          display: flex;
          align-items: center;
          gap: 4px;
          font-size: 0.72rem;
          color: var(--muted);
          white-space: nowrap;
          cursor: pointer;
        }
        .bonus-criterion-row .criterion-self input { accent-color: var(--accent); }
        .brush-steps {
          margin: 0 0 10px 4px;
          padding-left: 8px;
          border-left: 2px solid var(--border-subtle);
        }
        .brush-step-row {
          display: flex;
          gap: 6px;
          align-items: center;
          margin-bottom: 6px;
        }
        .brush-step-row select { flex: 1; min-width: 0; font-size: 0.8rem; }
        .brush-step-row input[type="number"] {
          width: 56px;
          background: #0d0e16;
          border: 1px solid var(--border-subtle);
          border-radius: var(--radius-sm);
          padding: 6px 8px;
          font-size: 0.84rem;
          color: var(--text);
          font-family: inherit;
        }
        .brush-step-row .remove-step {
          appearance: none;
          border: none;
          background: transparent;
          color: var(--danger);
          cursor: pointer;
          font-size: 1.1rem;
          padding: 2px 6px;
          border-radius: 4px;
        }
        .brush-hint { font-size: 0.72rem; color: var(--muted); margin: -2px 0 10px; }
        .brush-extras {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: 6px 14px;
          margin-top: 8px;
          font-size: 0.78rem;
          color: var(--muted);
        }
        .brush-extras label { display: flex; align-items: center; gap: 4px; cursor: pointer; }
        .brush-extras input { accent-color: var(--accent); }
        .bonus-criterion-row .criterion-round { font-size: 0.78rem; }
      </style>
      <div class="panel">
        <h3>${isNew ? (isPenalty ? "New Penalty" : "New Task") : "Edit " + (isPenalty ? "Penalty" : "Task")}</h3>

        <div class="form-group">
          <label>Name</label>
          <input type="text" id="f-name" value="${name}" placeholder="${isPenalty ? "e.g. Didn't clean room" : "e.g. Make bed"}" />
        </div>

        <div class="form-group">
          <label>Description (optional)</label>
          <input type="text" id="f-desc" value="${description}" />
        </div>

        ${!isPenalty ? `
          <div class="form-group">
            <label>Recurrence</label>
            <select id="f-recurrence">
              <option value="daily" ${recurrence === "daily" ? "selected" : ""}>Daily</option>
              <option value="weekly" ${recurrence === "weekly" ? "selected" : ""}>Weekly</option>
              <option value="once" ${recurrence === "once" ? "selected" : ""}>One-time</option>
              <option value="transient" ${recurrence === "transient" ? "selected" : ""}>Transient (on-demand)</option>
            </select>
          </div>

          <div id="active-days-row" style="${recurrence === "daily" ? "" : "display:none"}">
            <div class="form-group">
              <label>Active Days</label>
              <div class="day-toggles">
                ${["S","M","T","W","T","F","S"].map((label, i) =>
                  `<button type="button" class="day-toggle${activeDays.length === 0 || activeDays.includes(i) ? " active" : ""}" data-day="${i}">${label}</button>`
                ).join("")}
              </div>
              <label style="display:flex;align-items:center;gap:8px;margin-top:8px;cursor:pointer">
                <input type="checkbox" id="f-school-days" style="width:auto" ${task?.schoolDaysOnly ? "checked" : ""} />
                School days only (skips weekends and breaks from Admin › School)
              </label>
            </div>
          </div>

          <div id="deadline-row" style="${recurrence === "daily" ? "" : "display:none"}">
            <div class="form-group">
              <label>Daily Deadline</label>
              <div style="display:flex;align-items:center;gap:8px">
                <input type="time" id="f-deadline" value="${deadline}" style="flex:1;padding:8px;border-radius:var(--radius-md);border:1px solid rgba(255,255,255,0.1);background:rgba(0,0,0,0.3);color:var(--text);font-family:inherit" />
                ${deadline ? `<button type="button" id="deadline-clear" style="appearance:none;border:none;background:rgba(255,85,85,0.15);color:var(--danger);border-radius:var(--radius-md);padding:6px 12px;cursor:pointer;font-size:0.75rem;font-family:inherit">Clear</button>` : ""}
              </div>
              <div style="font-size:0.7rem;color:var(--muted);margin-top:4px">Task expires after this time each day</div>
            </div>
          </div>

          <div class="form-group">
            <label>Category</label>
            <select id="f-category">
              <option value="routine" ${category === "routine" ? "selected" : ""}>Daily Expectation (routine)</option>
              <option value="jobboard" ${category === "jobboard" ? "selected" : ""}>Job Board (optional/grab)</option>
            </select>
          </div>

          <div id="jobboard-options" style="${category === "jobboard" ? "" : "display:none"}">
            <div class="form-group">
              <label>Pay Type</label>
              <select id="f-paytype">
                <option value="fixed" ${payType === "fixed" ? "selected" : ""}>Fixed price</option>
                <option value="hourly" ${payType === "hourly" ? "selected" : ""}>Hourly rate</option>
              </select>
            </div>

            <div class="checkbox-row">
              <input type="checkbox" id="f-multiuser" ${multiUser ? "checked" : ""} />
              <label for="f-multiuser">Multiple kids can accept this job</label>
            </div>

            <div id="hourly-options" style="${payType === "hourly" ? "" : "display:none"}">
              <div class="section-label">Max Payout (optional cap per currency)</div>
              ${currencies.map((c) => {
                const val = maxPayout[c.id] != null ? maxPayout[c.id] : "";
                const step = c.decimals > 0 ? (1 / Math.pow(10, c.decimals)) : "1";
                return `
                <div class="reward-row">
                  <span class="currency-name">${c.symbol} ${c.name}</span>
                  <input type="number" data-maxpayout="${c.id}" value="${val}"
                    placeholder="no limit" step="${step}" min="0" />
                </div>
              `; }).join("")}
            </div>
          </div>

          <div class="checkbox-row">
            <input type="checkbox" id="f-approval" ${requiresApproval ? "checked" : ""} />
            <label for="f-approval">Requires admin approval</label>
          </div>
        ` : ""}

        <div class="section-label" id="rewards-label">Rewards ${isPenalty ? "(negative = deduction)" : ""}</div>
        ${currencies.map((c) => {
          const val = rewards[c.id] != null ? rewards[c.id] : "";
          const step = c.decimals > 0 ? (1 / Math.pow(10, c.decimals)) : "1";
          return `
          <div class="reward-row">
            <span class="currency-name">${c.symbol} ${c.name}</span>
            <input type="number" data-currency="${c.id}" value="${val}"
              placeholder="${isPenalty ? "-10" : "10"}" step="${step}" />
          </div>
        `; }).join("")}

        ${!isPenalty ? `
          <div class="section-label">Streak Bonus (optional)</div>
          <div class="form-row">
            <div class="form-group">
              <label>After N days</label>
              <input type="number" id="f-streak-threshold" value="${streakThreshold}" placeholder="e.g. 7" />
            </div>
            <div class="form-group">
              <label>Multiplier</label>
              <input type="number" id="f-streak-multiplier" value="${streakMultiplier}" placeholder="e.g. 1.5" step="0.1" />
            </div>
          </div>

          <div class="section-label">Timer Bonus (optional)</div>
          <div class="form-group">
            <label>Bonus condition</label>
            <select id="f-timer-mode">
              <option value="under" ${timerMode === "under" ? "selected" : ""}>Finish under target (e.g. bath &lt; 10 min)</option>
              <option value="over" ${timerMode === "over" ? "selected" : ""}>Spend at least target (e.g. brush teeth &ge; 2 min)</option>
            </select>
          </div>
          <div class="form-row">
            <div class="form-group">
              <label>Target seconds</label>
              <input type="number" id="f-timer-target" value="${timerTarget}" placeholder="e.g. 120" />
            </div>
            <div class="form-group">
              <label>Multiplier</label>
              <input type="number" id="f-timer-multiplier" value="${timerMultiplier}" placeholder="e.g. 1.25" step="0.1" />
            </div>
          </div>
          <div class="form-row">
            <div class="form-group">
              <label>Tick sound</label>
              <select id="f-timer-tick">
                <option value="click" ${timerTickSound === "click" ? "selected" : ""}>Click</option>
                <option value="soft" ${timerTickSound === "soft" ? "selected" : ""}>Soft</option>
                <option value="digital" ${timerTickSound === "digital" ? "selected" : ""}>Digital</option>
                <option value="none" ${timerTickSound === "none" ? "selected" : ""}>None</option>
              </select>
            </div>
            <div class="form-group">
              <label>Hit sound</label>
              <select id="f-timer-hit">
                <option value="success" ${timerHitSound === "success" ? "selected" : ""}>Success chime</option>
                <option value="celebrate" ${timerHitSound === "celebrate" ? "selected" : ""}>Celebrate!</option>
                <option value="warning" ${timerHitSound === "warning" ? "selected" : ""}>Warning tone</option>
                <option value="none" ${timerHitSound === "none" ? "selected" : ""}>None</option>
              </select>
            </div>
          </div>
          <div class="form-group">
            <label>Timer animation</label>
            <select id="f-timer-animation">
              <option value="none" ${timerAnimation === "none" ? "selected" : ""}>None</option>
              <option value="toothbrush" ${timerAnimation === "toothbrush" ? "selected" : ""}>Toothbrush</option>
              <option value="toothbrush-guided" ${timerAnimation === "toothbrush-guided" ? "selected" : ""}>Toothbrush (guided)</option>
              <option value="exercise" ${timerAnimation === "exercise" ? "selected" : ""}>Exercise</option>
              <option value="exercise-guided" ${timerAnimation === "exercise-guided" ? "selected" : ""}>Exercise (guided)</option>
              <option value="reading" ${timerAnimation === "reading" ? "selected" : ""}>Reading</option>
              <option value="reading-guided" ${timerAnimation === "reading-guided" ? "selected" : ""}>Reading (guided)</option>
              <option value="cleaning" ${timerAnimation === "cleaning" ? "selected" : ""}>Cleaning</option>
              <option value="cleaning-guided" ${timerAnimation === "cleaning-guided" ? "selected" : ""}>Cleaning (guided)</option>
            </select>
          </div>
          <div id="animation-overrides-section" style="${timerAnimation !== "none" ? "" : "display:none"}">
            <div class="section-label">Per-user animation override</div>
            ${users.filter(u => u.role !== "parent").map((u) => {
              const ov = timerAnimationOverrides[u.id] || "";
              return `
              <div class="reward-row">
                <span class="currency-name">${u.name}</span>
                <select data-anim-override="${u.id}">
                  <option value="" ${ov === "" ? "selected" : ""}>Default</option>
                  <option value="none" ${ov === "none" ? "selected" : ""}>None</option>
                  <option value="toothbrush" ${ov === "toothbrush" ? "selected" : ""}>Toothbrush</option>
                  <option value="toothbrush-guided" ${ov === "toothbrush-guided" ? "selected" : ""}>Toothbrush (guided)</option>
                  <option value="exercise" ${ov === "exercise" ? "selected" : ""}>Exercise</option>
                  <option value="exercise-guided" ${ov === "exercise-guided" ? "selected" : ""}>Exercise (guided)</option>
                  <option value="reading" ${ov === "reading" ? "selected" : ""}>Reading</option>
                  <option value="reading-guided" ${ov === "reading-guided" ? "selected" : ""}>Reading (guided)</option>
                  <option value="cleaning" ${ov === "cleaning" ? "selected" : ""}>Cleaning</option>
                  <option value="cleaning-guided" ${ov === "cleaning-guided" ? "selected" : ""}>Cleaning (guided)</option>
                </select>
              </div>
            `; }).join("")}
          </div>
          <div id="brush-pattern-section" style="${usesGuidedBrush ? "" : "display:none"}">
            <div class="section-label">Brushing pattern (guided toothbrush)</div>
            <div class="brush-hint">Steps split the timer target by weight. Bonus rounds (floss, tongue) come after the target is reached; tie a "Kid claims" bonus criterion to a round to pay for it.</div>
            ${this._brushPatternRowHtml("", "Default", brushPattern)}
            ${users.filter(u => u.role !== "parent").map((u) => this._brushPatternRowHtml(u.id, u.name, brushPatternOverrides[u.id])).join("")}
          </div>

          <div class="section-label">Bonus Criteria (optional)</div>
          <div id="bonus-criteria-list">
            ${bonusCriteria.map((bc) => `
              <div class="bonus-criterion-row" data-criterion-id="${bc.id}">
                <input type="text" class="criterion-label" value="${bc.label}" placeholder="e.g. Without reminding" />
                <input type="number" class="criterion-multiplier" value="${bc.multiplier}" placeholder="1.25" step="0.05" min="1" />
                <span style="font-size:0.72rem;color:var(--muted)">×</span>
                <label class="criterion-self" title="Kid can claim this when finishing a timer, without parent approval"><input type="checkbox" class="criterion-self-report" ${bc.selfReport ? "checked" : ""} />Kid claims</label>
                ${this._criterionRoundHtml(bc)}
                <button class="remove-criterion" type="button">×</button>
              </div>
            `).join("")}
          </div>
          <button class="btn btn-sm btn-ghost mt-2" id="add-criterion" type="button">+ Add criterion</button>

          <div class="section-label">Assign to users (empty = all)</div>
          <div class="user-checkboxes">
            ${users.filter(u => u.role !== "parent").map((u) => `
              <div class="user-check">
                <input type="checkbox" id="u-${u.id}" data-user-id="${u.id}" ${assignedUsers.includes(u.id) ? "checked" : ""} />
                <label for="u-${u.id}">${u.name}</label>
              </div>
            `).join("")}
          </div>

          ${allTags.length > 0 ? `
            <div class="section-label">Required Tags (only users with these tags see this task)</div>
            <div class="user-checkboxes">
              ${allTags.map((tag) => `
                <div class="user-check">
                  <input type="checkbox" id="tag-${tag}" data-required-tag="${tag}" ${requiredTags.includes(tag) ? "checked" : ""} />
                  <label for="tag-${tag}">${tag}</label>
                </div>
              `).join("")}
            </div>
          ` : ""}
        ` : ""}

        <div class="form-actions">
          <button class="btn btn-ghost" id="cancel-btn">Cancel</button>
          <button class="btn" id="save-btn">${isNew ? "Create" : "Save"}</button>
        </div>
      </div>
    `;

    this.shadowRoot.getElementById("cancel-btn").addEventListener("click", () => {
      this._editing = null;
      this.render();
    });

    this.shadowRoot.getElementById("save-btn").addEventListener("click", () => {
      this._saveForm(isPenalty);
    });

    // Toggle jobboard options visibility when category changes
    const categoryEl = this.shadowRoot.getElementById("f-category");
    const jobboardOpts = this.shadowRoot.getElementById("jobboard-options");
    const payTypeEl = this.shadowRoot.getElementById("f-paytype");
    const rewardsLabel = this.shadowRoot.getElementById("rewards-label");

    const updateRewardsLabel = () => {
      if (!rewardsLabel || isPenalty) return;
      const isHourly = payTypeEl && payTypeEl.value === "hourly";
      rewardsLabel.textContent = isHourly ? "Hourly Rate" : "Rewards";
    };

    const hourlyOpts = this.shadowRoot.getElementById("hourly-options");

    // Toggle active days / deadline visibility when recurrence changes
    const recurrenceEl = this.shadowRoot.getElementById("f-recurrence");
    const activeDaysRow = this.shadowRoot.getElementById("active-days-row");
    const deadlineRow = this.shadowRoot.getElementById("deadline-row");
    if (recurrenceEl && activeDaysRow) {
      recurrenceEl.addEventListener("change", () => {
        const isDaily = recurrenceEl.value === "daily";
        activeDaysRow.style.display = isDaily ? "" : "none";
        if (deadlineRow) deadlineRow.style.display = isDaily ? "" : "none";
        // Auto-switch category to jobboard when transient is selected
        if (recurrenceEl.value === "transient" && categoryEl) {
          categoryEl.value = "jobboard";
          categoryEl.dispatchEvent(new Event("change"));
        }
      });
    }

    // Day toggle buttons
    this.shadowRoot.querySelectorAll(".day-toggle").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        btn.classList.toggle("active");
      });
    });

    // Deadline clear button
    const deadlineClear = this.shadowRoot.getElementById("deadline-clear");
    if (deadlineClear) {
      deadlineClear.addEventListener("click", () => {
        const inp = this.shadowRoot.getElementById("f-deadline");
        if (inp) inp.value = "";
        deadlineClear.remove();
      });
    }

    if (categoryEl && jobboardOpts) {
      categoryEl.addEventListener("change", () => {
        jobboardOpts.style.display = categoryEl.value === "jobboard" ? "" : "none";
        if (hourlyOpts) hourlyOpts.style.display = (categoryEl.value === "jobboard" && payTypeEl && payTypeEl.value === "hourly") ? "" : "none";
        updateRewardsLabel();
      });
    }
    if (payTypeEl) {
      payTypeEl.addEventListener("change", () => {
        if (hourlyOpts) hourlyOpts.style.display = payTypeEl.value === "hourly" ? "" : "none";
        updateRewardsLabel();
      });
      updateRewardsLabel();
    }

    // Toggle animation overrides visibility when animation changes
    const animEl = this.shadowRoot.getElementById("f-timer-animation");
    const animOverrides = this.shadowRoot.getElementById("animation-overrides-section");
    if (animEl && animOverrides) {
      animEl.addEventListener("change", () => {
        animOverrides.style.display = animEl.value !== "none" ? "" : "none";
      });
    }

    // Brushing pattern: show when any user ends up on the guided toothbrush
    const brushSection = this.shadowRoot.getElementById("brush-pattern-section");
    const updateBrushSection = () => {
      if (!brushSection) return;
      const anims = [animEl?.value, ...[...this.shadowRoot.querySelectorAll("[data-anim-override]")].map((sel) => sel.value)];
      brushSection.style.display = anims.includes("toothbrush-guided") ? "" : "none";
    };
    animEl?.addEventListener("change", updateBrushSection);
    this.shadowRoot.querySelectorAll("[data-anim-override]").forEach((sel) => sel.addEventListener("change", updateBrushSection));

    this.shadowRoot.querySelectorAll("[data-brush-pattern]").forEach((sel) => {
      const key = sel.dataset.brushPattern;
      const editor = this.shadowRoot.querySelector(`[data-brush-steps="${key}"]`);
      let lastPreset = sel.value;
      sel.addEventListener("change", () => {
        editor.style.display = sel.value === "custom" ? "" : "none";
        // Start a new custom pattern from whichever pattern was selected (a
        // user on "Default" starts from the task's default pattern)
        if (sel.value === "custom" && editor.querySelectorAll(".brush-step-row").length === 0) {
          const base = lastPreset || this._readBrushPattern("");
          const pattern = typeof base === "object" ? base : (tracker.BRUSH_PRESETS[base] || tracker.BRUSH_PRESETS.classic);
          editor.querySelector(".brush-step-list").innerHTML = pattern.steps.map((st) => this._brushStepRowHtml(st)).join("");
          editor.querySelectorAll(".brush-extra").forEach((cb) => { cb.checked = !!pattern.extras?.includes(cb.value); });
        }
        if (sel.value !== "custom") lastPreset = sel.value;
      });
      editor.querySelector(".add-brush-step").addEventListener("click", () => {
        editor.querySelector(".brush-step-list").insertAdjacentHTML("beforeend", this._brushStepRowHtml({ zone: "upper-left", motion: "circles" }));
      });
      editor.addEventListener("click", (e) => {
        if (e.target.classList.contains("remove-step")) e.target.closest(".brush-step-row").remove();
      });
    });

    // Bonus criteria: add / remove
    const criteriaList = this.shadowRoot.getElementById("bonus-criteria-list");
    const addCriterionBtn = this.shadowRoot.getElementById("add-criterion");
    if (addCriterionBtn && criteriaList) {
      addCriterionBtn.addEventListener("click", () => {
        const row = document.createElement("div");
        row.className = "bonus-criterion-row";
        row.innerHTML = `
          <input type="text" class="criterion-label" value="" placeholder="e.g. Without reminding" />
          <input type="number" class="criterion-multiplier" value="1.25" placeholder="1.25" step="0.05" min="1" />
          <span style="font-size:0.72rem;color:var(--muted)">×</span>
          <label class="criterion-self" title="Kid can claim this when finishing a timer, without parent approval"><input type="checkbox" class="criterion-self-report" />Kid claims</label>
          ${this._criterionRoundHtml({})}
          <button class="remove-criterion" type="button">×</button>
        `;
        row.querySelector(".remove-criterion").addEventListener("click", () => row.remove());
        criteriaList.appendChild(row);
      });
    }
    if (criteriaList) {
      // Round link only applies to criteria the kid claims
      criteriaList.addEventListener("change", (e) => {
        if (!e.target.classList.contains("criterion-self-report")) return;
        const round = e.target.closest(".bonus-criterion-row").querySelector(".criterion-round");
        if (round) round.style.display = e.target.checked ? "" : "none";
      });
      criteriaList.querySelectorAll(".remove-criterion").forEach((btn) => {
        btn.addEventListener("click", () => btn.closest(".bonus-criterion-row").remove());
      });
    }
  }

  // Pattern select (+ custom step editor) for the default ("") or one user
  _brushPatternRowHtml(key, name, value) {
    const isCustom = value && typeof value === "object";
    const selected = isCustom ? "custom" : (value || "");
    return `
      <div class="reward-row">
        <span class="currency-name">${name}</span>
        <select data-brush-pattern="${key}">
          ${key ? `<option value="" ${selected === "" ? "selected" : ""}>Default</option>` : ""}
          ${Object.entries(tracker.BRUSH_PRESETS).map(([k, p]) => `<option value="${k}" ${selected === k ? "selected" : ""}>${p.label}</option>`).join("")}
          <option value="custom" ${selected === "custom" ? "selected" : ""}>Custom…</option>
        </select>
      </div>
      <div class="brush-steps" data-brush-steps="${key}" style="${isCustom ? "" : "display:none"}">
        <div class="brush-step-list">${isCustom ? value.steps.map((st) => this._brushStepRowHtml(st)).join("") : ""}</div>
        <button class="btn btn-sm btn-ghost add-brush-step" type="button">+ Add step</button>
        <div class="brush-extras">
          <span>Bonus rounds:</span>
          ${Object.entries(tracker.BRUSH_EXTRAS).map(([x, label]) => `
            <label><input type="checkbox" class="brush-extra" value="${x}" ${isCustom && value.extras?.includes(x) ? "checked" : ""} />${label}</label>
          `).join("")}
        </div>
      </div>
    `;
  }

  _brushStepRowHtml(step) {
    return `
      <div class="brush-step-row">
        <select class="brush-step-zone">
          ${Object.entries(tracker.BRUSH_ZONES).map(([k, label]) => `<option value="${k}" ${step.zone === k ? "selected" : ""}>${label}</option>`).join("")}
        </select>
        <select class="brush-step-motion">
          ${Object.entries(tracker.BRUSH_MOTIONS).map(([k, label]) => `<option value="${k}" ${(step.motion || "alternate") === k ? "selected" : ""}>${label}</option>`).join("")}
        </select>
        <input type="number" class="brush-step-weight" value="${step.weight || 1}" min="0.25" step="0.25" title="Relative duration" />
        <button class="remove-step" type="button">×</button>
      </div>
    `;
  }

  _readBrushPattern(key) {
    const s = this.shadowRoot;
    const sel = s.querySelector(`[data-brush-pattern="${key}"]`);
    if (!sel || !sel.value) return undefined;
    if (sel.value !== "custom") return sel.value;
    const steps = [...s.querySelectorAll(`[data-brush-steps="${key}"] .brush-step-row`)].map((row) => {
      const zone = row.querySelector(".brush-step-zone").value;
      const weight = parseFloat(row.querySelector(".brush-step-weight").value);
      return { zone, motion: row.querySelector(".brush-step-motion").value, weight: weight > 0 ? weight : 1 };
    });
    if (steps.length === 0) return undefined;
    const extras = [...s.querySelectorAll(`[data-brush-steps="${key}"] .brush-extra:checked`)].map((cb) => cb.value);
    return extras.length > 0 ? { steps, extras } : { steps };
  }

  _criterionRoundHtml(bc) {
    return `
      <select class="criterion-round" title="Claimed by finishing this toothbrush bonus round" style="${bc.selfReport ? "" : "display:none"}">
        <option value="">Any time</option>
        ${Object.entries(tracker.BRUSH_EXTRAS).map(([x, label]) => `<option value="${x}" ${bc.extra === x ? "selected" : ""}>${label} round</option>`).join("")}
      </select>
    `;
  }

  _saveForm(isPenalty) {
    const s = this.shadowRoot;
    const name = s.getElementById("f-name").value.trim();
    if (!name) { s.getElementById("f-name").focus(); return; }

    const description = s.getElementById("f-desc").value.trim();

    const rewards = {};
    s.querySelectorAll("[data-currency]").forEach((inp) => {
      const val = parseFloat(inp.value);
      if (!isNaN(val) && val !== 0) rewards[inp.dataset.currency] = val;
    });

    const data = { name, description, rewards, isPenalty };

    if (!isPenalty) {
      data.recurrence = s.getElementById("f-recurrence").value;

      // When converting an existing task to transient, auto-activate it
      const task = this._editing !== "new" ? trackerStore.tasks.data.find((t) => t.id === this._editing) : null;
      if (data.recurrence === "transient" && task && task.recurrence !== "transient") {
        data.available = true;
        data.lastActivatedAt = tracker.now();
      }

      // Active days (only meaningful for daily)
      if (data.recurrence === "daily") {
        const checked = [];
        s.querySelectorAll(".day-toggle.active").forEach((btn) => {
          checked.push(parseInt(btn.dataset.day));
        });
        data.activeDays = (checked.length === 7 || checked.length === 0) ? [] : checked.sort();
        data.schoolDaysOnly = !!s.getElementById("f-school-days")?.checked;
        // Deadline (only meaningful for daily)
        const deadlineVal = s.getElementById("f-deadline")?.value || "";
        data.deadline = deadlineVal || null;
      } else {
        data.activeDays = [];
        data.schoolDaysOnly = false;
        data.deadline = null;
      }

      data.category = data.recurrence === "transient" ? "jobboard" : s.getElementById("f-category").value;
      data.requiresApproval = s.getElementById("f-approval").checked;

      if (data.category === "jobboard") {
        data.payType = s.getElementById("f-paytype")?.value || "fixed";
        data.multiUser = s.getElementById("f-multiuser")?.checked ?? true;

        if (data.payType === "hourly") {
          const maxPayout = {};
          s.querySelectorAll("[data-maxpayout]").forEach((inp) => {
            const val = parseFloat(inp.value);
            if (!isNaN(val) && val > 0) maxPayout[inp.dataset.maxpayout] = val;
          });
          data.maxPayout = Object.keys(maxPayout).length > 0 ? maxPayout : null;
        } else {
          data.maxPayout = null;
        }
      } else {
        data.payType = "fixed";
        data.multiUser = true;
        data.maxPayout = null;
      }

      const st = parseInt(s.getElementById("f-streak-threshold")?.value);
      const sm = parseFloat(s.getElementById("f-streak-multiplier")?.value);
      data.streakBonus = (st > 0 && sm > 0) ? { threshold: st, multiplier: sm } : null;

      const tt = parseInt(s.getElementById("f-timer-target")?.value);
      const tm = parseFloat(s.getElementById("f-timer-multiplier")?.value);
      const tmode = s.getElementById("f-timer-mode")?.value || "under";
      const ttick = s.getElementById("f-timer-tick")?.value || "click";
      const thit = s.getElementById("f-timer-hit")?.value || "success";
      const tanim = s.getElementById("f-timer-animation")?.value || "none";
      if (tt > 0 && tm > 0) {
        data.timerBonus = { targetSeconds: tt, multiplier: tm, mode: tmode, tickSound: ttick, hitSound: thit, animation: tanim !== "none" ? tanim : undefined };
        const animOverrides = {};
        s.querySelectorAll("[data-anim-override]").forEach((sel) => {
          if (sel.value) animOverrides[sel.dataset.animOverride] = sel.value;
        });
        if (Object.keys(animOverrides).length > 0) data.timerBonus.animationOverrides = animOverrides;
        const pattern = this._readBrushPattern("");
        if (pattern) data.timerBonus.brushPattern = pattern;
        const patternOverrides = {};
        s.querySelectorAll("[data-brush-pattern]").forEach((sel) => {
          const key = sel.dataset.brushPattern;
          if (!key) return;
          const p = this._readBrushPattern(key);
          if (p) patternOverrides[key] = p;
        });
        if (Object.keys(patternOverrides).length > 0) data.timerBonus.brushPatternOverrides = patternOverrides;
      } else {
        data.timerBonus = null;
      }

      const bonusCriteria = [];
      s.querySelectorAll(".bonus-criterion-row").forEach((row) => {
        const label = row.querySelector(".criterion-label").value.trim();
        const multiplier = parseFloat(row.querySelector(".criterion-multiplier").value);
        if (label && multiplier > 0) {
          const existingId = row.dataset.criterionId;
          const criterion = { id: existingId || tracker.uid(), label, multiplier };
          if (row.querySelector(".criterion-self-report")?.checked) {
            criterion.selfReport = true;
            const round = row.querySelector(".criterion-round")?.value;
            if (round) criterion.extra = round;
          }
          bonusCriteria.push(criterion);
        }
      });
      data.bonusCriteria = bonusCriteria.length > 0 ? bonusCriteria : null;

      const assignedUsers = [];
      s.querySelectorAll("[data-user-id]").forEach((cb) => {
        if (cb.checked) assignedUsers.push(cb.dataset.userId);
      });
      data.assignedUsers = assignedUsers;

      const requiredTags = [];
      s.querySelectorAll("[data-required-tag]").forEach((cb) => {
        if (cb.checked) requiredTags.push(cb.dataset.requiredTag);
      });
      data.requiredTags = requiredTags;
    } else {
      data.recurrence = "once";
      data.requiresApproval = false;
      data.assignedUsers = [];
      data.streakBonus = null;
      data.timerBonus = null;
      data.bonusCriteria = null;
    }

    const p = this._editing === "new"
      ? tracker.createTask(data)
      : tracker.updateTask(this._editing, data);
    p.then(() => this.render());

    this._editing = null;
  }
}

customElements.define("ps-admin-tasks", PsAdminTasks);
