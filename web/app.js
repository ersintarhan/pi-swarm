"use strict";

(() => {
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  const SVG_NS = "http://www.w3.org/2000/svg";
  const THEME_KEY = "pi-swarm-theme";
  const DENSITY_KEY = "pi-swarm-density";
  const TABS = ["feed", "tasks", "media"];
  const prefersReducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

  function storageGet(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function storageSet(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Ignore storage failures in restricted contexts.
    }
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function svgEl(tag, attrs = {}, text) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v != null) node.setAttribute(k, String(v));
    }
    if (text != null) node.textContent = text;
    return node;
  }

  function waveBarsNode() {
    const wrap = el("span", "wave-bars");
    wrap.setAttribute("aria-hidden", "true");
    wrap.append(el("i"), el("i"), el("i"));
    return wrap;
  }

  const emptyNode = (text) => el("p", "empty", text);

  const TONE_MAP = new Map([
    ["working", "active"],
    ["active", "active"],
    ["review", "review"],
    ["done", "done"],
    ["completed", "done"],
    ["blocked", "blocked"],
    ["stale", "blocked"],
    ["failed", "failed"],
    ["paused", "failed"],
    ["stopped", "failed"],
    ["coordinator", "hub"],
    ["hub", "hub"],
  ]);

  const toneOf = (state) => TONE_MAP.get(state) || "idle";
  const toneClass = (state) => `tone-${toneOf(state)}`;
  const badge = (label, toneState = label) => el("span", `badge ${toneClass(toneState)}`, label);
  const memberDisplayState = (m) =>
    m?.stage && m.stage !== "waiting" && m.name !== "coordinator" ? m.stage : m?.state;
  const isTaskWorking = (task) => task?.state === "active" || task?.state === "working";

  function avatarClass(name) {
    if (name === "coordinator") return "avatar-hub";
    let hash = 2166136261;
    for (let i = 0; i < name.length; i++) {
      hash ^= name.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return `avatar-${Math.abs(hash) % 6}`;
  }

  function initialOf(name) {
    const match = String(name || "").match(/[a-zA-Z0-9]/);
    return match ? match[0].toUpperCase() : "?";
  }

  function avatarNode(name) {
    const node = el("span", `avatar ${avatarClass(name)}`, initialOf(name));
    node.setAttribute("aria-hidden", "true");
    return node;
  }

  function formatRelative(ts) {
    const ms = typeof ts === "number" ? ts : Date.parse(ts);
    if (!Number.isFinite(ms)) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 5) return "just now";
    if (diffSec < 60) return `${diffSec}s ago`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    const diffDay = Math.floor(diffHr / 24);
    return `${diffDay}d ago`;
  }

  function formatExact(ts) {
    const ms = typeof ts === "number" ? ts : Date.parse(ts);
    if (!Number.isFinite(ms)) return "";
    return new Date(ms).toLocaleString();
  }

  // --- Application State ---
  let current = null;
  let latest = null;
  let connected = false;
  let hasReceivedData = false;
  let paused = false;
  let bufferedCount = 0;

  let activeTab = "feed";
  let taskStateFilter = "all";
  let stageFilter = "all";
  let sortNewest = true;
  let selectedPostId = null;
  let unseenNewPosts = 0;
  let knownPostIds = new Set();

  let inspectedMember = null;
  let lastFocusBeforeDrawer = null;

  let frames = [];
  let imageIndex = 0;

  let paletteItems = [];
  let paletteIndex = 0;

  const postNodes = new Map();
  const postSnapshots = new Map();
  let highlightTimer = null;

  // --- DOM Handles ---
  const root = document.documentElement;
  const heroSection = $("#overview");
  const gridEl = $("#grid");

  const connectionEl = $("#connection");
  const workingIndicatorEl = $("#working-indicator");
  const workingCountEl = $("#working-count");
  const bufferedEl = $("#buffered");
  const pauseBtn = $("#pause");
  const themeBtn = $("#theme-toggle");
  const helpBtn = $("#help-toggle");
  const cmdBtn = $("#cmd-trigger");

  const tabListEl = $(".tab-list");
  const countFeedEl = $("#count-feed");
  const countTasksEl = $("#count-tasks");
  const countMediaEl = $("#count-media");
  const feedActionsEl = $("#feed-actions");
  const filterToggleBtn = $("#filter-toggle");
  const feedFiltersEl = $("#feed-filters");
  const taskFiltersEl = $("#task-filters");

  const searchInput = $("#search");
  const searchClearBtn = $("#search-clear");
  const memberSelect = $("#filter");
  const stageFiltersEl = $("#stage-filters");
  const activeFilterEl = $("#active-filter");
  const sortToggleBtn = $("#sort-toggle");
  const densityToggleBtn = $("#density-toggle");
  const newPostsPill = $("#new-posts-pill");
  const postsEl = $("#posts");

  const inspectorEl = $("#inspector");
  const inspectorBackdrop = $("#inspector-backdrop");
  const inspectorCloseBtn = $("#inspector-close");
  const inspectorFilterBtn = $("#inspector-filter");

  const paletteDialog = $("#palette");
  const paletteInput = $("#palette-input");
  const paletteListEl = $("#palette-list");

  const shortcutsDialog = $("#shortcuts");
  const shortcutsCloseBtn = $("#shortcuts-close");

  const lightboxDialog = $("#lightbox");
  const previewEl = $("#preview");
  const lightboxPrevBtn = $("#prev");
  const lightboxNextBtn = $("#next");
  const lightboxPostBtn = $("#lightbox-post");
  const lightboxZoomBtn = $("#zoom");
  const lightboxCloseBtn = $("#close");
  const lightboxPosEl = $("#position");
  const lightboxCaptionEl = $("#caption");
  const lightboxStripEl = $("#lightbox-strip");

  // --- Swarm Root State & Working Indicator ---
  function computeSwarmState(snapshot) {
    if (paused) return "paused";
    if (!snapshot) return "idle";
    if (snapshot.meta?.stopped) return "stopped";
    if (snapshot.meta?.completed || snapshot.view?.completed) return "completed";
    if ((snapshot.members || []).some((m) => m.state === "working")) return "working";
    return "idle";
  }

  function syncSwarmState() {
    const state = computeSwarmState(current);
    root.dataset.swarmState = state;
    const workingCount = (current?.members || []).filter((m) => m.state === "working").length;
    const showWorking = state === "working" && workingCount > 0;
    workingIndicatorEl.hidden = !showWorking;
    if (showWorking) {
      workingCountEl.textContent = `${workingCount} working`;
    }
  }

  // --- Theme, Density & Sort ---
  function applyTheme(theme) {
    const next = theme === "light" ? "light" : "dark";
    root.dataset.theme = next;
    storageSet(THEME_KEY, next);
    const label = next === "dark" ? "Switch to light theme" : "Switch to dark theme";
    themeBtn.setAttribute("aria-label", label);
    themeBtn.title = `${label} (T)`;
  }

  function applyDensity(density) {
    const next = density === "compact" ? "compact" : "comfortable";
    root.dataset.density = next;
    storageSet(DENSITY_KEY, next);
    densityToggleBtn.textContent = next === "compact" ? "Compact" : "Comfortable";
    densityToggleBtn.setAttribute("aria-pressed", String(next === "compact"));
  }

  function applySortLabel() {
    sortToggleBtn.textContent = sortNewest ? "Newest" : "Oldest";
    sortToggleBtn.setAttribute("aria-pressed", String(!sortNewest));
  }

  applyTheme(storageGet(THEME_KEY) || "dark");
  applyDensity(storageGet(DENSITY_KEY) || "comfortable");
  applySortLabel();
  syncSwarmState();

  themeBtn.addEventListener("click", () => {
    applyTheme(root.dataset.theme === "dark" ? "light" : "dark");
  });

  densityToggleBtn.addEventListener("click", () => {
    applyDensity(root.dataset.density === "compact" ? "comfortable" : "compact");
  });

  sortToggleBtn.addEventListener("click", () => {
    sortNewest = !sortNewest;
    applySortLabel();
    if (current) renderPosts(true);
  });

  // --- Workspace Tabs & Collapsible Filter Drawer ---
  function setActiveTab(tab, focusTab = false) {
    if (!TABS.includes(tab)) return;
    activeTab = tab;
    for (const btn of $$("button.tab[data-tab]", tabListEl)) {
      const selected = btn.dataset.tab === tab;
      btn.setAttribute("aria-selected", String(selected));
      btn.tabIndex = selected ? 0 : -1;
      if (selected && focusTab) btn.focus();
    }
    for (const name of TABS) {
      const panel = $(`#panel-${name}`);
      if (panel) panel.hidden = name !== tab;
    }
    feedActionsEl.hidden = tab !== "feed";
    taskFiltersEl.hidden = tab !== "tasks";
  }

  function setFilterDrawerOpen(open) {
    feedFiltersEl.hidden = !open;
    filterToggleBtn.setAttribute("aria-expanded", String(open));
  }

  tabListEl.addEventListener("click", (event) => {
    const btn = event.target.closest("button.tab[data-tab]");
    if (!btn) return;
    setActiveTab(btn.dataset.tab);
  });

  tabListEl.addEventListener("keydown", (event) => {
    const idx = TABS.indexOf(activeTab);
    if (event.key === "ArrowRight") {
      event.preventDefault();
      setActiveTab(TABS[(idx + 1) % TABS.length], true);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      setActiveTab(TABS[(idx - 1 + TABS.length) % TABS.length], true);
    } else if (event.key === "Home") {
      event.preventDefault();
      setActiveTab(TABS[0], true);
    } else if (event.key === "End") {
      event.preventDefault();
      setActiveTab(TABS[TABS.length - 1], true);
    }
  });

  filterToggleBtn.addEventListener("click", () => {
    setFilterDrawerOpen(feedFiltersEl.hidden);
  });

  setActiveTab("feed");

  // --- Member Helpers ---
  function computeMemberStats(posts) {
    const stats = new Map();
    for (const post of posts) {
      const entry = stats.get(post.author) || { count: 0, lastTs: 0 };
      entry.count++;
      if (post.time > entry.lastTs) entry.lastTs = post.time;
      stats.set(post.author, entry);
    }
    return stats;
  }

  function knownMemberNames() {
    if (!current) return new Set();
    return new Set((current.members || []).map((m) => m.name));
  }

  function workingMemberNames() {
    if (!current) return new Set();
    return new Set((current.members || []).filter((m) => m.state === "working").map((m) => m.name));
  }

  // --- Overview ---
  const taskStages = ["failed", "blocked", "stale", "review", "active", "queued", "done"];
  const stageLabels = { active: "working", queued: "waiting", review: "in review" };
  const stageOf = (task) => task.stale ? "stale" : task.state;
  const stageLabel = (task) => stageLabels[stageOf(task)] || stageOf(task);
  const priority = (task) => taskStages.indexOf(stageOf(task));
  const countDone = (tasks) => tasks.filter((task) => task.state === "done").length;

  function taskGroups(view) {
    const byId = new Map((view.workstreams || []).map((task) => [task.id, task]));
    return (view.threads || []).map((thread) => ({
      thread,
      tasks: (thread.workstreams || []).map((id) => byId.get(id)).filter(Boolean),
    }));
  }

  const progressList = $("#overview-progress");
  const groupDialog = $("#group-dialog");
  const groupTasks = $("#group-tasks");
  const groupClose = $("#group-close");

  function groupName(thread, goal) {
    // Unplanned tasks share a synthetic thread named after the mission.
    if (thread.title === goal.title && thread.goal === goal.line) return "Workstreams";
    return thread.title;
  }

  function updateCard(card, group) {
    const { title, tasks, done } = group;
    const lead = tasks[0];
    const stage = stageOf(lead);
    card.className = `overview-card ${toneClass(stage)}`;
    card.dataset.id = group.thread.id;
    card.type = "button";
    card.setAttribute("aria-haspopup", "dialog");
    card.setAttribute("aria-controls", "group-dialog");
    const heading = el("span", "overview-heading");
    const name = el("bdi", "overview-name", title);
    name.title = title;
    heading.append(name, el("span", "overview-score", `${done}/${tasks.length}`));
    const meter = el("progress", "thread-meter");
    meter.max = tasks.length;
    meter.value = done;
    meter.setAttribute("aria-label", `${title}: ${done} of ${tasks.length} done`);

    const detail = el("span", "overview-detail");
    detail.append(el("span", "overview-status", stageLabel(lead)));
    if (stage !== "done") {
      const owner = lead.owners[0];
      const currentTask = lead.title !== title && lead.title !== owner ? lead.title : lead.note;
      detail.append(el("bdi", "overview-owner", `@${owner}`));
      if (currentTask && currentTask !== lead.state) detail.append(el("bdi", "overview-current", currentTask));
    }
    card.replaceChildren(heading, meter, detail);
    card.onclick = () => {
      card.focus({ preventScroll: true });
      renderGroupDialog(group);
      groupTasks.scrollTop = 0;
      groupDialog.showModal();
    };
  }

  function renderGroupDialog({ thread, title, tasks, done }) {
    groupDialog.dataset.id = thread.id;
    $("#group-title").textContent = title;
    const total = $("#group-total");
    const text = `${done}/${tasks.length} done`;
    if (text !== total.textContent) total.textContent = text;
    const rows = tasks.map((task) => createTaskRow(task, null, { readOnly: true }));
    if (thread.goal && thread.goal !== title) rows.unshift(el("p", "group-goal", thread.goal));
    groupTasks.replaceChildren(...rows);
  }

  groupClose.onclick = () => groupDialog.close();
  groupDialog.addEventListener("click", (event) => {
    if (event.target === groupDialog) groupDialog.close();
  });

  function renderProgress(view) {
    const tasks = view.workstreams || [];
    const total = $("#overview-total");
    const text = tasks.length
      ? `${countDone(tasks)} of ${tasks.length} ${tasks.length === 1 ? "task" : "tasks"} done`
      : "No workstreams";
    if (total.textContent !== text) total.textContent = text;

    // Keep the unfiltered groups independent of the Workstreams tab's filter.
    const groups = taskGroups(view).filter((group) => group.tasks.length);
    for (const group of groups) {
      group.title = groupName(group.thread, view.goal);
      group.done = countDone(group.tasks);
      group.tasks.sort((a, b) => priority(a) - priority(b));
    }
    const urgency = (group) => Math.min(priority(group.tasks[0]), taskStages.indexOf("active"));
    groups.sort((a, b) => urgency(a) - urgency(b));

    // Keep the button identities stable through SSE updates, including a group's
    // move to the front on a blocker. A modal can then restore its opener on Esc.
    const cards = new Map(Array.from(progressList.children, (card) => [card.dataset.id, card]));
    const focused = document.activeElement;
    const hadFocus = progressList.contains(focused);
    progressList.hidden = !groups.length;
    for (const [index, group] of groups.entries()) {
      const card = cards.get(group.thread.id) || el("button");
      updateCard(card, group);
      const at = progressList.children[index];
      if (card !== at) progressList.insertBefore(card, at || null);
      cards.delete(group.thread.id);
    }
    for (const unused of cards.values()) unused.remove();
    if (hadFocus && document.activeElement !== focused) {
      (focused.isConnected ? focused : progressList.firstChild || heroSection).focus({ preventScroll: true });
    }
    if (groupDialog.open) {
      const selected = groups.find((group) => group.thread.id === groupDialog.dataset.id);
      if (selected) renderGroupDialog(selected);
      else {
        groupDialog.close();
        (progressList.firstChild || heroSection).focus({ preventScroll: true });
      }
    }
  }

  function renderHero(snapshot) {
    const { view, members, posts, meta } = snapshot;
    const workstreams = view.workstreams || [];

    const isStopped = Boolean(meta?.stopped);
    const isCompleted = Boolean(meta?.completed || view.completed);
    const workingCount = members.filter((m) => m.state === "working").length;
    const hasActivity = workstreams.length > 0 || posts.length > 0 || workingCount > 0;

    let missionLabel = "Standby";
    let missionTone = "idle";
    if (isStopped) {
      missionLabel = "Stopped";
      missionTone = "failed";
    } else if (isCompleted) {
      missionLabel = "Completed";
      missionTone = "done";
    } else if (workingCount > 0) {
      missionLabel = "Working";
      missionTone = "active";
    } else if (hasActivity) {
      missionLabel = "Active";
      missionTone = "active";
    }

    heroSection.classList.toggle("is-standby", !hasActivity && !isCompleted && !isStopped);

    const missionPill = $("#mission-state");
    missionPill.textContent = missionLabel;
    missionPill.className = `mission-pill ${toneClass(missionTone)}`;

    const updatedEl = $("#updated-at");
    const updatedTs = Date.parse(view.updated_at);
    if (Number.isFinite(updatedTs)) {
      updatedEl.dataset.ts = String(updatedTs);
      updatedEl.textContent = `Updated ${formatRelative(updatedTs)}`;
      updatedEl.title = `${formatExact(updatedTs)} · seq #${view.as_of_seq}`;
    } else {
      delete updatedEl.dataset.ts;
      updatedEl.textContent = view.as_of_seq ? `Seq #${view.as_of_seq}` : "Live projection";
      updatedEl.title = "";
    }

    const titleText = view.goal?.title || "Swarm Mission Control";
    $("#title").textContent = titleText;
    document.title = view.goal?.title ? `${view.goal.title} · Swarm` : "Swarm · Mission Control";

    const goalLine = view.goal?.line && view.goal.line !== view.goal.title ? view.goal.line : "";
    const goalEl = $("#goal");
    const resolvedGoal = goalLine || (!hasActivity ? "Swarm is in standby — waiting for tasks and public board posts." : "");
    goalEl.textContent = resolvedGoal;
    goalEl.hidden = !resolvedGoal;

    renderProgress(view);

    const workers = members.filter((m) => m.name !== "coordinator" && !m.observer);
    const observers = members.filter((m) => Boolean(m.observer));
    const activeWorkers = workers.filter((m) => m.state === "working").length;
    const totalPosts = meta?.totalPosts ?? posts.length;
    const shownPosts = meta?.shownPosts ?? posts.length;
    const lastPostTs = posts.length ? posts[posts.length - 1].time : 0;

    const statNodes = [];
    const workersItem = el(
      "span",
      `stat-item ${toneClass(activeWorkers > 0 ? "active" : "idle")}`,
      `${activeWorkers} / ${workers.length} active`,
    );
    const workerTitle = [];
    if (workers.length > 0) {
      const idleWorkers = workers.length - activeWorkers;
      workerTitle.push(idleWorkers ? `${idleWorkers} idle` : "All workers engaged");
    } else {
      workerTitle.push("No workers");
    }
    if (observers.length > 0) {
      workerTitle.push(`${observers.length} observer${observers.length === 1 ? "" : "s"}`);
    }
    workersItem.title = workerTitle.join(" · ");
    statNodes.push(workersItem);

    const postsLabel = `${totalPosts} post${totalPosts === 1 ? "" : "s"}`;
    const postsItem = el("span", "stat-item", postsLabel);
    if (lastPostTs) {
      postsItem.title = `${shownPosts < totalPosts ? `Showing ${shownPosts} of ${totalPosts} · ` : ""}Last post ${formatExact(lastPostTs)}`;
    } else {
      postsItem.title = "No public posts yet";
    }
    statNodes.push(postsItem);

    $("#stats").replaceChildren(...statNodes);

    // Keep narrator prose, not the generated tally already shown above.
    const summaryText = view.running_summary || "";
    const summaryEl = $("#summary");
    summaryEl.textContent = summaryText;
    summaryEl.hidden = !summaryText || summaryText === "Awaiting assignments" || isCompleted || isStopped ||
      /^\d+\/\d+ done(?: · \d+ \w+)*$/.test(summaryText);
  }

  // --- Slim Collapsible Attention Strip ---
  function renderAttention(view) {
    const attention = view.attention || [];
    const strip = $("#attention");
    const list = $("#alerts");

    strip.hidden = attention.length === 0;
    if (!attention.length) {
      list.replaceChildren();
      return;
    }

    const highAlerts = attention.filter((a) => a.severity === "high").length;
    const medAlerts = attention.length - highAlerts;
    strip.classList.toggle("has-high", highAlerts > 0);

    $("#attention-label").textContent = `${attention.length} ${attention.length === 1 ? "item needs" : "items need"} attention`;
    const countParts = [];
    if (highAlerts) countParts.push(`${highAlerts} high`);
    if (medAlerts) countParts.push(`${medAlerts} med`);
    $("#attention-counts").textContent = countParts.join(" · ");

    const postIds = new Set(current.posts.map((p) => p.id));
    list.replaceChildren(
      ...attention.map((item) => {
        const isHigh = item.severity === "high";
        const row = el("div", `issue ${isHigh ? "sev-high" : "sev-med"}`);
        const head = el("div", "issue-head");
        const itemTone = item.kind === "review" ? "review" : isHigh ? "failed" : "blocked";
        head.append(badge(item.kind || item.severity, itemTone));

        const title = el("strong", "", item.title);
        title.dir = "auto";
        head.append(title);

        const refs = Array.isArray(item.refs) ? item.refs : [];
        const seq = refs.find((r) => r.seq && postIds.has(r.seq))?.seq;
        if (seq) {
          const refBtn = el("button", "chip-ref", `#${seq}`);
          refBtn.type = "button";
          refBtn.title = `Jump to post #${seq}`;
          refBtn.addEventListener("click", () => showPost(seq));
          head.append(refBtn);
        }

        const seenMembers = new Set();
        for (const ref of refs) {
          if (!ref.member || seenMembers.has(ref.member)) continue;
          seenMembers.add(ref.member);
          const mBtn = el("button", "chip-member", `@${ref.member}`);
          mBtn.type = "button";
          mBtn.title = `Inspect @${ref.member} (Shift+click to filter feed)`;
          mBtn.addEventListener("click", (e) => {
            if (e.shiftKey) setMemberFilter(ref.member);
            else openInspector(ref.member);
          });
          head.append(mBtn);
        }

        row.append(head);
        if (item.why) {
          const why = el("p", "issue-why", item.why);
          why.dir = "auto";
          row.append(why);
        }
        return row;
      }),
    );
  }

  // --- Workstreams ---
  function matchesTaskFilter(task) {
    if (taskStateFilter === "all") return true;
    if (taskStateFilter === "active") return task.state === "active" || task.state === "working" || task.state === "queued" || task.state === "review";
    if (taskStateFilter === "attention") return task.state === "blocked" || task.state === "failed" || Boolean(task.stale);
    if (taskStateFilter === "done") return task.state === "done";
    return true;
  }

  function createTaskRow(task, postIds, { closeDrawerOnJump = false, readOnly = false } = {}) {
    const working = isTaskWorking(task);
    const row = el("div", `task-row ${toneClass(task.state)}${working ? " is-working" : ""}`);

    if (working) {
      const sheen = el("span", "task-bar-sheen");
      sheen.setAttribute("aria-hidden", "true");
      row.append(sheen);
    }

    const top = el("div", "task-top");
    const title = el("span", "task-title", task.title);
    title.dir = "auto";
    top.append(title);
    if (working) top.append(waveBarsNode());
    top.append(badge(task.state));
    row.append(top);

    const metaRow = el("div", "task-meta");
    if (readOnly) {
      for (const owner of task.owners) metaRow.append(el("span", "overview-owner", `@${owner}`));
    } else if (!closeDrawerOnJump) {
      for (const owner of task.owners || []) {
        const ownerBtn = el("button", "chip-member", `@${owner}`);
        ownerBtn.type = "button";
        ownerBtn.title = `Inspect @${owner} (Shift+click to filter feed)`;
        ownerBtn.addEventListener("click", (e) => {
          if (e.shiftKey) setMemberFilter(owner);
          else openInspector(owner);
        });
        metaRow.append(ownerBtn);
      }
    }

    const seq = (task.refs || []).find((r) => r.seq && postIds?.has(r.seq))?.seq;
    if (seq) {
      const refBtn = el("button", "chip-ref", `#${seq}`);
      refBtn.type = "button";
      refBtn.title = `Jump to post #${seq}`;
      refBtn.addEventListener("click", () => {
        if (closeDrawerOnJump) closeInspector();
        showPost(seq);
      });
      metaRow.append(refBtn);
    }

    if (task.stale) {
      const staleChip = el("span", "chip-stale", "stale");
      staleChip.title = "No recent public progress";
      metaRow.append(staleChip);
    }

    if (metaRow.childNodes.length > 0) row.append(metaRow);

    if (task.note && task.note !== task.state && task.note !== task.title) {
      const note = el("p", "task-note", task.note);
      note.dir = "auto";
      row.append(note);
    }

    return row;
  }

  function renderTasks(view) {
    const workstreams = view.workstreams || [];
    const threads = view.threads || [];
    const postIds = new Set(current.posts.map((p) => p.id));

    let shownCount = 0;
    const renderedGroups = [];

    for (const { thread, tasks: threadTasks } of taskGroups(view)) {
      const filteredTasks = threadTasks.filter(matchesTaskFilter);
      if (taskStateFilter !== "all" && filteredTasks.length === 0) continue;
      shownCount += filteredTasks.length;

      const group = el("div", "thread-group");
      const doneInThread = countDone(threadTasks);

      if (threads.length > 1 || thread.title !== view.goal?.title || threadTasks.length > 0) {
        const head = el("div", "thread-head");
        const heading = el("h3", "", thread.title || "Workstream");
        heading.dir = "auto";
        if (thread.goal) heading.title = thread.goal;
        const meta = el("span", "thread-meta", `${doneInThread}/${threadTasks.length} done`);
        const meter = document.createElement("progress");
        meter.className = "thread-meter";
        meter.value = doneInThread;
        meter.max = Math.max(1, threadTasks.length);
        meter.setAttribute("aria-label", `${thread.title || "Thread"} completion: ${doneInThread} of ${threadTasks.length}`);
        head.append(heading, meta, meter);
        group.append(head);
      }

      for (const task of filteredTasks) {
        group.append(createTaskRow(task, postIds));
      }

      renderedGroups.push(group);
    }

    countTasksEl.textContent = taskStateFilter === "all" ? String(workstreams.length) : `${shownCount}/${workstreams.length}`;

    const container = $("#groups");
    if (renderedGroups.length > 0) {
      container.replaceChildren(...renderedGroups);
    } else if (workstreams.length === 0) {
      container.replaceChildren(emptyNode("No workstreams assigned yet"));
    } else {
      container.replaceChildren(emptyNode("No workstreams match this filter"));
    }
  }

  taskFiltersEl.addEventListener("click", (event) => {
    const btn = event.target.closest("button.chip[data-state]");
    if (!btn) return;
    taskStateFilter = btn.dataset.state || "all";
    for (const chip of $$("button.chip[data-state]", taskFiltersEl)) {
      chip.setAttribute("aria-pressed", String(chip === btn));
    }
    if (current) renderTasks(current.view);
  });

  // --- Feed Tokenization & Rendering ---
  function buildPostBody(text, membersSet, postIdSet) {
    const body = el("div", "post-body");
    body.dir = "auto";
    const regex = /(@[a-zA-Z0-9_-]+|#\d+)/g;
    let lastIndex = 0;
    let match;

    while ((match = regex.exec(text)) !== null) {
      if (match.index > lastIndex) {
        body.append(document.createTextNode(text.slice(lastIndex, match.index)));
      }
      const token = match[0];
      if (token.startsWith("@")) {
        const handle = token.slice(1);
        if (membersSet.has(handle)) {
          const btn = el("button", "mention-chip", token);
          btn.type = "button";
          btn.title = `Filter feed by ${token} (Shift+click to inspect)`;
          btn.addEventListener("click", (e) => {
            e.stopPropagation();
            if (e.shiftKey) openInspector(handle);
            else setMemberFilter(handle);
          });
          body.append(btn);
        } else if (handle === "all") {
          body.append(el("span", "mention-chip", token));
        } else {
          body.append(document.createTextNode(token));
        }
      } else {
        const seq = Number(token.slice(1));
        if (Number.isInteger(seq) && postIdSet.has(seq)) {
          const btn = el("button", "ref-chip", token);
          btn.type = "button";
          btn.title = `Jump to post ${token}`;
          btn.addEventListener("click", (e) => {
            e.stopPropagation();
            showPost(seq);
          });
          body.append(btn);
        } else {
          body.append(document.createTextNode(token));
        }
      }
      lastIndex = regex.lastIndex;
    }

    if (lastIndex < text.length) {
      body.append(document.createTextNode(text.slice(lastIndex)));
    }
    return body;
  }

  function createPostNode(post, membersSet, postIdSet, workingAuthors, isEntering) {
    const classes = ["post"];
    if (post.brief) classes.push("is-brief");
    if (post.final) classes.push("is-final");
    if (selectedPostId === post.id) classes.push("is-selected");
    if (workingAuthors.has(post.author)) classes.push("is-working-author");
    if (isEntering) classes.push("is-entering");

    const item = el("article", classes.join(" "));
    item.tabIndex = -1;
    item.dataset.postId = String(post.id);

    const head = el("div", "post-head");
    head.append(avatarNode(post.author));

    const authorBtn = el("button", "post-author", `@${post.author}`);
    authorBtn.type = "button";
    authorBtn.title = `Inspect @${post.author} (Shift+click to filter feed)`;
    authorBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (e.shiftKey) setMemberFilter(post.author);
      else openInspector(post.author);
    });
    head.append(authorBtn);

    head.append(el("span", "post-seq", `#${post.id}`));
    if (post.stage) head.append(badge(post.stage));
    if (post.brief) head.append(el("span", "post-kind", "Brief"));
    else if (post.final) head.append(el("span", "post-kind", "Final"));

    const timeEl = el("time", "post-time", formatRelative(post.time));
    timeEl.dataset.ts = String(post.time);
    timeEl.dateTime = new Date(post.time).toISOString();
    timeEl.title = formatExact(post.time);
    head.append(timeEl);

    item.append(head, buildPostBody(post.body || "", membersSet, postIdSet));

    if (isEntering) {
      setTimeout(() => item.classList.remove("is-entering"), 1200);
    }

    item.addEventListener("click", () => selectPost(post.id, false));
    return item;
  }

  function postMatchesFilters(post, query) {
    const member = memberSelect.value;
    if (member && post.author !== member && !(post.to || []).includes(member)) return false;

    if (stageFilter !== "all") {
      if (stageFilter === "brief") {
        if (!post.brief) return false;
      } else if (post.stage !== stageFilter) {
        return false;
      }
    }

    if (query) {
      const hay = `#${post.id} @${post.author} ${post.stage || ""} ${post.body || ""}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }

    return true;
  }

  function updateActiveFilterBar() {
    const query = searchInput.value.trim();
    const member = memberSelect.value;
    searchClearBtn.hidden = !query;

    const hasAny = Boolean(query || member || stageFilter !== "all");
    filterToggleBtn.classList.toggle("has-filters", hasAny);
    activeFilterEl.hidden = !hasAny;
    if (!hasAny) {
      activeFilterEl.replaceChildren();
      return;
    }

    const chips = [];
    if (member) {
      const btn = el("button", "chip", `@${member} ×`);
      btn.type = "button";
      btn.setAttribute("aria-pressed", "true");
      btn.title = "Remove member filter";
      btn.addEventListener("click", () => {
        memberSelect.value = "";
        updateFilters();
      });
      chips.push(btn);
    }
    if (stageFilter !== "all") {
      const btn = el("button", "chip", `stage: ${stageFilter} ×`);
      btn.type = "button";
      btn.setAttribute("aria-pressed", "true");
      btn.title = "Remove stage filter";
      btn.addEventListener("click", () => setStageFilter("all"));
      chips.push(btn);
    }
    if (query) {
      const btn = el("button", "chip", `"${query}" ×`);
      btn.type = "button";
      btn.setAttribute("aria-pressed", "true");
      btn.title = "Clear search query";
      btn.addEventListener("click", () => {
        searchInput.value = "";
        updateFilters();
      });
      chips.push(btn);
    }

    const clearBtn = el("button", "mini-btn chip-clear", "Clear all");
    clearBtn.type = "button";
    clearBtn.addEventListener("click", clearAllFeedFilters);
    chips.push(clearBtn);

    activeFilterEl.replaceChildren(...chips);
  }

  function updateNewPostsPill() {
    if (unseenNewPosts <= 0) {
      newPostsPill.hidden = true;
      return;
    }
    const arrow = sortNewest ? "↑" : "↓";
    const word = unseenNewPosts === 1 ? "post" : "posts";
    newPostsPill.textContent = `${arrow} ${unseenNewPosts} new ${word}`;
    newPostsPill.hidden = false;
  }

  function isAtNewestEdge() {
    if (sortNewest) return postsEl.scrollTop <= 24;
    return postsEl.scrollHeight - postsEl.scrollTop - postsEl.clientHeight <= 24;
  }

  function renderPosts(reset = false) {
    if (!current) return;
    const query = searchInput.value.trim().toLowerCase();
    const membersSet = knownMemberNames();
    const workingAuthors = workingMemberNames();
    const postIdSet = new Set(current.posts.map((p) => p.id));

    const filtered = current.posts.filter((p) => postMatchesFilters(p, query));
    const ordered = sortNewest ? filtered.slice().reverse() : filtered.slice();

    const totalShown = current.posts.length;
    countFeedEl.textContent = ordered.length === totalShown ? String(totalShown) : `${ordered.length}/${totalShown}`;
    updateActiveFilterBar();

    const prevScrollHeight = postsEl.scrollHeight;
    const prevScrollTop = postsEl.scrollTop;
    const wasAtEdge = reset || isAtNewestEdge();

    let addedNewVisible = 0;
    const visibleIds = new Set();
    const enteringIds = new Set();

    for (const post of ordered) {
      visibleIds.add(post.id);
      if (!reset && knownPostIds.size > 0 && !knownPostIds.has(post.id)) {
        addedNewVisible++;
        enteringIds.add(post.id);
      }
    }

    for (const [id, node] of postNodes) {
      if (!visibleIds.has(id)) {
        node.remove();
        postNodes.delete(id);
        postSnapshots.delete(id);
      }
    }
    postsEl.querySelector(".empty")?.remove();

    let cursor = postsEl.firstChild;
    for (const post of ordered) {
      const sig = `${post.body}|${post.stage || ""}|${post.brief ? 1 : 0}|${post.final ? 1 : 0}|${membersSet.size}`;
      let node = postNodes.get(post.id);
      if (!node || postSnapshots.get(post.id) !== sig) {
        const fresh = createPostNode(post, membersSet, postIdSet, workingAuthors, enteringIds.has(post.id));
        if (node) {
          node.replaceWith(fresh);
          if (cursor === node) cursor = fresh;
        }
        node = fresh;
        postNodes.set(post.id, node);
        postSnapshots.set(post.id, sig);
      } else {
        node.classList.toggle("is-working-author", workingAuthors.has(post.author));
      }
      if (cursor !== node) {
        postsEl.insertBefore(node, cursor);
      }
      cursor = node.nextSibling;
    }

    if (!ordered.length) {
      postsEl.append(emptyNode(current.posts.length ? "No posts match current filters" : "No public posts yet"));
    }

    knownPostIds = postIdSet;

    if (wasAtEdge) {
      unseenNewPosts = 0;
      if (reset) {
        postsEl.scrollTop = sortNewest ? 0 : postsEl.scrollHeight;
      } else if (!sortNewest) {
        postsEl.scrollTop = postsEl.scrollHeight;
      } else {
        postsEl.scrollTop = 0;
      }
    } else {
      if (sortNewest) {
        const delta = postsEl.scrollHeight - prevScrollHeight;
        if (delta > 0) postsEl.scrollTop = prevScrollTop + delta;
      }
      if (addedNewVisible > 0) {
        unseenNewPosts += addedNewVisible;
      }
    }
    updateNewPostsPill();
  }

  postsEl.addEventListener("scroll", () => {
    if (unseenNewPosts > 0 && isAtNewestEdge()) {
      unseenNewPosts = 0;
      updateNewPostsPill();
    }
  });

  newPostsPill.addEventListener("click", () => {
    unseenNewPosts = 0;
    updateNewPostsPill();
    postsEl.scrollTo({
      top: sortNewest ? 0 : postsEl.scrollHeight,
      behavior: prefersReducedMotion() ? "auto" : "smooth",
    });
  });

  function selectPost(id, focusNode = true) {
    if (selectedPostId != null && selectedPostId !== id) {
      postNodes.get(selectedPostId)?.classList.remove("is-selected");
    }
    selectedPostId = id;
    const node = postNodes.get(id);
    if (!node) return;
    node.classList.add("is-selected");
    if (focusNode) {
      node.scrollIntoView({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" });
      node.focus({ preventScroll: true });
    }
  }

  function stepPostSelection(direction) {
    if (activeTab !== "feed") setActiveTab("feed");
    const articles = $$("article.post", postsEl);
    if (!articles.length) return;
    const idx = articles.findIndex((a) => Number(a.dataset.postId) === selectedPostId);
    let nextIdx;
    if (idx === -1) nextIdx = direction > 0 ? 0 : articles.length - 1;
    else nextIdx = Math.max(0, Math.min(articles.length - 1, idx + direction));
    selectPost(Number(articles[nextIdx].dataset.postId), true);
  }

  function showPost(seq) {
    if (!current) return;
    setActiveTab("feed");
    if (!postNodes.has(seq)) {
      searchInput.value = "";
      memberSelect.value = "";
      setStageFilter("all", false);
      updateFilters();
    }
    const node = postNodes.get(seq);
    if (!node) return;
    selectPost(seq, false);
    node.scrollIntoView({ block: "center", behavior: prefersReducedMotion() ? "auto" : "smooth" });
    node.focus({ preventScroll: true });
    node.classList.remove("is-highlight");
    void node.offsetWidth;
    node.classList.add("is-highlight");
    clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => node.classList.remove("is-highlight"), 2000);
  }

  function syncMemberSelectionUI() {
    const selected = memberSelect.value;
    for (const btn of $$(".member-main", $("#members"))) {
      btn.setAttribute("aria-pressed", String(btn.value === selected));
    }
    applyGraphHighlight(selected || null);
  }

  function updateFilters() {
    syncMemberSelectionUI();
    renderPosts(true);
  }

  function setMemberFilter(name) {
    const next = memberSelect.value === name ? "" : name;
    memberSelect.value = next;
    setActiveTab("feed");
    updateFilters();
    if (matchMedia("(max-width: 1080px)").matches && next) {
      $("#panel-feed").scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth" });
    }
  }

  function setStageFilter(stage, triggerRender = true) {
    stageFilter = stage;
    for (const chip of $$("button.chip[data-stage]", stageFiltersEl)) {
      chip.setAttribute("aria-pressed", String(chip.dataset.stage === stage));
    }
    if (triggerRender) updateFilters();
  }

  function clearAllFeedFilters() {
    searchInput.value = "";
    memberSelect.value = "";
    setStageFilter("all", false);
    updateFilters();
  }

  searchInput.addEventListener("input", updateFilters);
  searchClearBtn.addEventListener("click", () => {
    searchInput.value = "";
    updateFilters();
    searchInput.focus();
  });
  memberSelect.addEventListener("change", updateFilters);
  stageFiltersEl.addEventListener("click", (event) => {
    const btn = event.target.closest("button.chip[data-stage]");
    if (!btn) return;
    setStageFilter(btn.dataset.stage || "all");
  });

  // --- Animated Interactive SVG Topology ---
  function applyGraphHighlight(targetMember) {
    const chart = $("#network svg.graph-svg");
    if (!chart) return;
    const edges = $$("path.graph-edge", chart);
    const flows = $$("path.graph-edge-flow", chart);
    const nodes = $$("g.graph-node", chart);

    if (!targetMember) {
      for (const e of edges) e.classList.remove("is-active", "is-dimmed");
      for (const f of flows) f.classList.remove("is-active", "is-dimmed");
      for (const n of nodes) n.classList.remove("is-active", "is-dimmed");
      return;
    }

    const connectedNeighbors = new Set([targetMember]);
    for (const e of edges) {
      const hit = e.dataset.from === targetMember || e.dataset.to === targetMember;
      e.classList.toggle("is-active", hit);
      e.classList.toggle("is-dimmed", !hit);
      if (hit) {
        connectedNeighbors.add(e.dataset.from);
        connectedNeighbors.add(e.dataset.to);
      }
    }
    for (const f of flows) {
      const hit = f.dataset.from === targetMember || f.dataset.to === targetMember;
      f.classList.toggle("is-active", hit);
      f.classList.toggle("is-dimmed", !hit);
    }
    for (const n of nodes) {
      const hit = connectedNeighbors.has(n.dataset.member);
      n.classList.toggle("is-active", n.dataset.member === targetMember || hit);
      n.classList.toggle("is-dimmed", !hit);
    }
  }

  function edgeWeightClass(count) {
    if (count >= 6) return "weight-3";
    if (count >= 3) return "weight-2";
    return "weight-1";
  }

  function renderGraph(edges, members) {
    const totalLinks = edges.reduce((sum, e) => sum + e.count, 0);
    const activeCount = members.filter((m) => m.state === "working").length;
    const linkLabel = `${totalLinks} link${totalLinks === 1 ? "" : "s"}`;
    $("#graph-meta").textContent = activeCount > 0 ? `${activeCount} active · ${linkLabel}` : linkLabel;

    const details = $("#edges-details");
    details.hidden = !edges.length;
    $("#edges").replaceChildren(
      ...edges.map(({ from, to, count }) => el("li", "", `@${from} → @${to} · ${count}`)),
    );

    const container = $("#network");
    const sweep = el("div", "stage-sweep");
    sweep.setAttribute("aria-hidden", "true");

    const names = new Set();
    for (const m of members) names.add(m.name);
    for (const e of edges) {
      names.add(e.from);
      names.add(e.to);
    }

    if (!names.size) {
      container.replaceChildren(sweep, emptyNode("Waiting for swarm agents…"));
      return;
    }

    const hasHub = names.delete("coordinator");
    const others = Array.from(names);
    const n = others.length;
    const width = 420;
    const height = n > 8 ? Math.max(330, Math.ceil(n / 2) * 76 + 60) : 330;

    const chart = svgEl("svg", {
      class: "graph-svg",
      viewBox: `0 0 ${width} ${height}`,
      role: "img",
      "aria-label": `Live swarm topology across ${n + (hasHub ? 1 : 0)} members`,
    });

    const defs = svgEl("defs");
    const marker = svgEl("marker", {
      id: "arrow",
      markerWidth: 7,
      markerHeight: 7,
      refX: 6,
      refY: 3.5,
      orient: "auto",
      markerUnits: "userSpaceOnUse",
    });
    marker.append(svgEl("path", { d: "M0 0L7 3.5 0 7Z", fill: "currentColor" }));
    defs.append(marker);
    chart.append(defs);

    const positions = new Map();
    const cx = width / 2;
    const cy = n > 8 ? height / 2 - 6 : 158;

    if (hasHub) {
      if (n === 0) positions.set("coordinator", [cx, cy]);
      else if (n === 1) positions.set("coordinator", [126, cy]);
      else if (n === 2) positions.set("coordinator", [cx, 94]);
      else positions.set("coordinator", [cx, cy]);
    }

    others.forEach((name, i) => {
      if (n > 8) {
        positions.set(name, [i % 2 ? width - 82 : 82, 46 + 74 * Math.floor(i / 2)]);
      } else if (n === 1) {
        positions.set(name, [hasHub ? 294 : cx, cy]);
      } else if (n === 2) {
        if (hasHub) positions.set(name, [i === 0 ? 114 : 306, 224]);
        else positions.set(name, [i === 0 ? 126 : 294, cy]);
      } else {
        const angle = (2 * Math.PI * i) / n - Math.PI / 2;
        positions.set(name, [cx + 142 * Math.cos(angle), cy + 104 * Math.sin(angle)]);
      }
    });

    const memberByName = new Map(members.map((m) => [m.name, m]));

    for (const { from, to, count } of edges) {
      if (from === to) continue;
      const start = positions.get(from);
      const end = positions.get(to);
      if (!start || !end) continue;
      const [x1, y1] = start;
      const [x2, y2] = end;
      const dist = Math.hypot(x2 - x1, y2 - y1) || 1;
      const dx = (x2 - x1) / dist;
      const dy = (y2 - y1) / dist;
      const curve = 22;
      const mx = (x1 + x2) / 2 - dy * curve;
      const my = (y1 + y2) / 2 + dx * curve;
      const endPad = to === "coordinator" ? 24 : 21;
      const tx = x2 - dx * endPad - dy * 4;
      const ty = y2 - dy * endPad + dx * 4;
      const dPath = `M${x1.toFixed(1)} ${y1.toFixed(1)} Q${mx.toFixed(1)} ${my.toFixed(1)} ${tx.toFixed(1)} ${ty.toFixed(1)}`;

      const path = svgEl("path", {
        class: `graph-edge ${edgeWeightClass(count)}`,
        d: dPath,
        fill: "none",
        "marker-end": "url(#arrow)",
        "data-from": from,
        "data-to": to,
      });
      path.append(svgEl("title", {}, `@${from} → @${to} · ${count} mention${count === 1 ? "" : "s"}`));
      chart.append(path);

      const fromWorking = memberByName.get(from)?.state === "working";
      const toWorking = memberByName.get(to)?.state === "working";
      if (fromWorking || toWorking) {
        const flow = svgEl("path", {
          class: "graph-edge-flow",
          d: dPath,
          fill: "none",
          "data-from": from,
          "data-to": to,
          "aria-hidden": "true",
        });
        chart.append(flow);
      }
    }

    for (const [name, [x, y]] of positions) {
      const m = memberByName.get(name);
      const isHub = name === "coordinator";
      const isWorking = m?.state === "working";
      const nodeTone = isHub ? "tone-hub" : toneClass(memberDisplayState(m));

      const nodeClasses = ["graph-node", nodeTone];
      if (isWorking) nodeClasses.push("is-working");
      if (isHub) nodeClasses.push("is-hub");

      const group = svgEl("g", {
        class: nodeClasses.join(" "),
        transform: `translate(${x.toFixed(1)}, ${y.toFixed(1)})`,
        "data-member": name,
        tabindex: "0",
        role: "button",
        "aria-label": `Filter feed by @${name} (Shift+click to inspect)`,
      });

      const statusText = m ? `${m.state}${m.stage && m.stage !== m.state ? ` · ${m.stage}` : ""}` : "member";
      group.append(
        svgEl("title", {}, `@${name} (${statusText}) — Click to filter feed, Shift+click or double-click to inspect`),
      );

      if (isHub) {
        group.append(
          svgEl("circle", { class: "node-core-pulse", cx: 0, cy: 0, r: 25 }),
          svgEl("polygon", {
            class: "node-hex",
            points: "0,-20 17.3,-10 17.3,10 0,20 -17.3,10 -17.3,-10",
          }),
          svgEl("text", { class: "node-initial", y: 5, "text-anchor": "middle" }, initialOf(name)),
          svgEl("text", { class: "node-label", y: 34, "text-anchor": "middle" }, name),
        );
      } else {
        if (isWorking) {
          group.append(
            svgEl("circle", { class: "node-ripple", cx: 0, cy: 0, r: 18 }),
            svgEl("circle", { class: "node-orbit", cx: 0, cy: 0, r: 23 }),
          );
        }
        group.append(
          svgEl("circle", { class: "node-halo", cx: 0, cy: 0, r: 21 }),
          svgEl("circle", { class: "node-circle", cx: 0, cy: 0, r: 16 }),
          svgEl("text", { class: "node-initial", y: 5, "text-anchor": "middle" }, initialOf(name)),
          svgEl("text", { class: "node-label", y: 33, "text-anchor": "middle" }, name.length > 13 ? `${name.slice(0, 11)}…` : name),
        );
      }

      group.addEventListener("mouseenter", () => applyGraphHighlight(name));
      group.addEventListener("focus", () => applyGraphHighlight(name));
      group.addEventListener("mouseleave", () => applyGraphHighlight(memberSelect.value || null));
      group.addEventListener("blur", () => applyGraphHighlight(memberSelect.value || null));
      group.addEventListener("click", (e) => {
        if (e.shiftKey) openInspector(name);
        else setMemberFilter(name);
      });
      group.addEventListener("dblclick", (e) => {
        e.preventDefault();
        openInspector(name);
      });
      group.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          if (e.shiftKey) openInspector(name);
          else setMemberFilter(name);
        }
      });

      chart.append(group);
    }

    container.replaceChildren(sweep, chart);
    if (memberSelect.value) applyGraphHighlight(memberSelect.value);
  }

  // --- Clean Live Roster ---
  function inspectIconSvg() {
    const icon = svgEl("svg", {
      width: 15,
      height: 15,
      viewBox: "0 0 16 16",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": 1.6,
      "aria-hidden": "true",
    });
    icon.append(
      svgEl("circle", { cx: 8, cy: 8, r: 6.2 }),
      svgEl("path", { d: "M8 7.2v3.6", "stroke-linecap": "round" }),
      svgEl("circle", { cx: 8, cy: 4.8, r: 0.7, fill: "currentColor", stroke: "none" }),
    );
    return icon;
  }

  function renderTeam(members, posts) {
    $("#team-count").textContent = members.length
      ? `${members.length} ${members.length === 1 ? "agent" : "agents"}`
      : "0";

    const selected = memberSelect.value;
    const list = $("#members");
    const activeEl = document.activeElement;
    const focusedMember = list.contains(activeEl) ? activeEl.closest(".member-row")?.dataset.member : null;
    const focusedWasInspect = list.contains(activeEl) && activeEl.classList.contains("member-inspect");

    memberSelect.replaceChildren(new Option("All members", ""));
    for (const m of members) {
      memberSelect.add(new Option(`@${m.name}`, m.name, false, selected === m.name));
    }

    if (!members.length) {
      list.replaceChildren(emptyNode("No members yet"));
      return;
    }

    const stats = computeMemberStats(posts);
    const groups = [
      { label: "Coordinator", items: members.filter((m) => m.name === "coordinator") },
      { label: "Workers", items: members.filter((m) => m.name !== "coordinator" && !m.observer) },
      { label: "Observers", items: members.filter((m) => Boolean(m.observer)) },
    ].filter((g) => g.items.length > 0);

    const frag = document.createDocumentFragment();

    for (const group of groups) {
      frag.append(el("div", "member-group-label", `${group.label} · ${group.items.length}`));
      for (const m of group.items) {
        const isWorking = m.state === "working";
        const row = el("div", isWorking ? "member-row is-working" : "member-row");
        row.dataset.member = m.name;

        const mainBtn = el("button", "member-main");
        mainBtn.type = "button";
        mainBtn.value = m.name;
        mainBtn.setAttribute("aria-pressed", String(selected === m.name));
        mainBtn.title = `Filter feed by @${m.name}`;
        mainBtn.addEventListener("click", () => setMemberFilter(m.name));

        const avatar = avatarNode(m.name);
        const displayState = memberDisplayState(m);
        const dot = el("span", `status-dot ${toneClass(displayState)}`);
        dot.setAttribute("aria-hidden", "true");
        avatar.append(dot);

        const info = el("span", "member-info");
        const titleRow = el("strong", "", `@${m.name}`);
        if (m.group) titleRow.append(el("span", "member-group-tag", m.group));

        const st = stats.get(m.name);
        const sub = el("small", "member-sub");
        if (st && st.count > 0) {
          const countLabel = `${st.count} post${st.count === 1 ? "" : "s"}`;
          sub.textContent = `${countLabel} · ${formatRelative(st.lastTs)}`;
          sub.dataset.lastTs = String(st.lastTs);
          sub.dataset.prefix = countLabel;
          sub.title = `Last public post: ${formatExact(st.lastTs)}`;
        } else {
          sub.textContent = m.observer ? "observer" : m.stage || m.state;
        }
        info.append(titleRow, sub);

        mainBtn.append(avatar, info);
        if (isWorking) mainBtn.append(waveBarsNode());
        mainBtn.append(badge(displayState));

        const inspectBtn = el("button", "member-inspect icon-btn");
        inspectBtn.type = "button";
        inspectBtn.setAttribute("aria-label", `Inspect @${m.name}`);
        inspectBtn.title = `Inspect @${m.name}`;
        inspectBtn.append(inspectIconSvg());
        inspectBtn.addEventListener("click", () => openInspector(m.name));

        row.append(mainBtn, inspectBtn);
        frag.append(row);
      }
    }

    list.replaceChildren(frag);

    if (focusedMember) {
      const targetRow = $(`.member-row[data-member="${CSS.escape(focusedMember)}"]`, list);
      const targetBtn = targetRow ? $(focusedWasInspect ? ".member-inspect" : ".member-main", targetRow) : null;
      targetBtn?.focus({ preventScroll: true });
    }
  }

  // --- Agent Inspector Drawer ---
  function openInspector(name) {
    if (!current) return;
    const wasHidden = inspectorEl.hidden;
    if (wasHidden) lastFocusBeforeDrawer = document.activeElement;
    inspectedMember = name;
    renderInspector();
    inspectorBackdrop.hidden = false;
    inspectorEl.hidden = false;
    if (wasHidden) inspectorCloseBtn.focus();
  }

  function closeInspector() {
    if (inspectorEl.hidden) return;
    inspectorEl.hidden = true;
    inspectorBackdrop.hidden = true;
    inspectedMember = null;
    if (lastFocusBeforeDrawer && typeof lastFocusBeforeDrawer.focus === "function") {
      lastFocusBeforeDrawer.focus();
    }
    lastFocusBeforeDrawer = null;
  }

  function renderInspector() {
    if (!inspectedMember || !current) return;
    const name = inspectedMember;
    const member = current.members.find((m) => m.name === name);
    const posts = current.posts || [];
    const edges = current.edges || [];
    const view = current.view;

    const avatarEl = $("#inspector-avatar");
    avatarEl.className = `avatar ${avatarClass(name)}`;
    avatarEl.textContent = initialOf(name);

    $("#inspector-name").textContent = `@${name}`;
    const roleParts = [];
    if (name === "coordinator") roleParts.push("Coordinator");
    else if (member?.observer) roleParts.push("Observer");
    else roleParts.push("Worker");
    if (member?.group) roleParts.push(member.group);
    $("#inspector-role").textContent = roleParts.join(" · ");

    // Status Section
    const statusSec = $("#inspector-status");
    const authored = posts.filter((p) => p.author === name);
    const lastTs = authored.length ? authored[authored.length - 1].time : 0;
    const kv = el("div", "inspector-kv");
    const addKv = (label, valueNode) => {
      const cell = el("div");
      cell.append(el("small", "", label), valueNode);
      kv.append(cell);
    };
    addKv("State", badge(member?.state || "unknown"));
    addKv("Stage", badge(member?.stage || "idle"));
    addKv("Public Posts", el("strong", "", String(authored.length)));
    const lastEl = el("strong", "", lastTs ? formatRelative(lastTs) : "None");
    if (lastTs) lastEl.title = formatExact(lastTs);
    addKv("Last Post", lastEl);
    statusSec.replaceChildren(el("h3", "inspector-heading", "Status"), kv);

    // Owned Workstreams
    const wsSec = $("#inspector-workstreams");
    const owned = (view.workstreams || []).filter((w) => (w.owners || []).includes(name));
    const postIds = new Set(posts.map((p) => p.id));
    wsSec.replaceChildren(el("h3", "inspector-heading", `Workstreams (${owned.length})`));
    if (!owned.length) {
      wsSec.append(emptyNode("No owned workstreams"));
    } else {
      for (const task of owned) {
        wsSec.append(createTaskRow(task, postIds, { closeDrawerOnJump: true }));
      }
    }

    // Open Attention Items
    const attSec = $("#inspector-attention");
    const memberAlerts = (view.attention || []).filter((a) => (a.refs || []).some((r) => r.member === name));
    attSec.replaceChildren(el("h3", "inspector-heading", `Attention (${memberAlerts.length})`));
    if (!memberAlerts.length) {
      attSec.append(emptyNode("No open attention items"));
    } else {
      for (const item of memberAlerts) {
        const card = el("div", `issue ${item.severity === "high" ? "sev-high" : "sev-med"}`);
        const head = el("div", "issue-head");
        head.append(el("strong", "", item.title));
        const seq = (item.refs || []).find((r) => r.seq && postIds.has(r.seq))?.seq;
        if (seq) {
          const refBtn = el("button", "chip-ref", `#${seq}`);
          refBtn.type = "button";
          refBtn.addEventListener("click", () => {
            closeInspector();
            showPost(seq);
          });
          head.append(refBtn);
        }
        card.append(head);
        if (item.why) {
          const why = el("p", "issue-why", item.why);
          why.dir = "auto";
          card.append(why);
        }
        attSec.append(card);
      }
    }

    // Mention Links
    const linksSec = $("#inspector-links");
    const outgoing = edges.filter((e) => e.from === name);
    const incoming = edges.filter((e) => e.to === name);
    linksSec.replaceChildren(el("h3", "inspector-heading", `Mention Links (${outgoing.length + incoming.length})`));
    if (!outgoing.length && !incoming.length) {
      linksSec.append(emptyNode("No public mention links yet"));
    } else {
      const linksList = el("div", "inspector-links-list");
      for (const e of outgoing) {
        const btn = el("button", "chip-member", `→ @${e.to} · ${e.count}`);
        btn.type = "button";
        btn.title = `Inspect @${e.to}`;
        btn.addEventListener("click", () => openInspector(e.to));
        linksList.append(btn);
      }
      for (const e of incoming) {
        const btn = el("button", "chip-member", `← @${e.from} · ${e.count}`);
        btn.type = "button";
        btn.title = `Inspect @${e.from}`;
        btn.addEventListener("click", () => openInspector(e.from));
        linksList.append(btn);
      }
      linksSec.append(linksList);
    }

    // Recent Public Posts
    const postsSec = $("#inspector-posts");
    const related = posts.filter((p) => p.author === name || (p.to || []).includes(name)).slice(-6).reverse();
    postsSec.replaceChildren(el("h3", "inspector-heading", `Recent Public Posts (${related.length})`));
    if (!related.length) {
      postsSec.append(emptyNode("No recent public posts"));
    } else {
      for (const p of related) {
        const item = el("div", "inspector-post-item");
        const head = el("div", "post-head");
        head.append(el("strong", "", `@${p.author}`));
        const jump = el("button", "chip-ref", `#${p.id}`);
        jump.type = "button";
        jump.addEventListener("click", () => {
          closeInspector();
          showPost(p.id);
        });
        head.append(jump);
        if (p.stage) head.append(badge(p.stage));
        head.append(el("time", "post-time", formatRelative(p.time)));
        const excerpt = el("p", "task-note", (p.body || "").slice(0, 180) + ((p.body || "").length > 180 ? "…" : ""));
        excerpt.dir = "auto";
        item.append(head, excerpt);
        postsSec.append(item);
      }
    }

    const isFiltered = memberSelect.value === name;
    inspectorFilterBtn.textContent = isFiltered ? `Clear @${name} feed filter` : `Filter feed by @${name}`;
  }

  inspectorCloseBtn.addEventListener("click", closeInspector);
  inspectorBackdrop.addEventListener("click", closeInspector);
  inspectorFilterBtn.addEventListener("click", () => {
    if (!inspectedMember) return;
    const target = inspectedMember;
    closeInspector();
    setMemberFilter(target);
  });

  // --- Media Grid & Lightbox ---
  function createPhoto(frame) {
    const img = document.createElement("img");
    img.alt = frame.caption || `Screenshot from post #${frame.seq}`;
    img.addEventListener("error", () => img.replaceWith(emptyNode("Image unavailable")));
    if (/^image-[a-zA-Z0-9_-]+$/.test(frame.url)) {
      img.src = frame.url;
    }
    return img;
  }

  function setLightboxZoom(enabled) {
    previewEl.classList.toggle("zoom", enabled);
    lightboxZoomBtn.textContent = enabled ? "Fit" : "Zoom in";
    lightboxZoomBtn.setAttribute("aria-pressed", String(enabled));
  }

  function renderLightboxStrip() {
    lightboxStripEl.replaceChildren(
      ...frames.map((frame, i) => {
        const btn = el("button", i === imageIndex ? "lightbox-thumb is-current" : "lightbox-thumb");
        btn.type = "button";
        btn.title = `#${frame.seq} · ${frame.caption || "Screenshot"}`;
        btn.setAttribute("aria-label", `View screenshot ${i + 1}: #${frame.seq}`);
        const img = createPhoto(frame);
        img.loading = "lazy";
        img.alt = "";
        btn.append(img);
        btn.addEventListener("click", () => openLightbox(i));
        return btn;
      }),
    );
  }

  function openLightbox(index) {
    if (index < 0 || index >= frames.length) return;
    imageIndex = index;
    const frame = frames[index];
    setLightboxZoom(false);
    previewEl.replaceChildren(createPhoto(frame));
    lightboxPosEl.textContent = `${index + 1} / ${frames.length}`;
    lightboxPrevBtn.disabled = index === 0;
    lightboxNextBtn.disabled = index === frames.length - 1;
    lightboxCaptionEl.textContent = frame.caption ? `#${frame.seq} · ${frame.caption}` : `#${frame.seq}`;

    const postExists = Boolean(current?.posts?.some((p) => p.id === frame.seq));
    lightboxPostBtn.textContent = `Post #${frame.seq}`;
    lightboxPostBtn.disabled = !postExists;

    renderLightboxStrip();
    if (!lightboxDialog.open) lightboxDialog.showModal();
  }

  function renderFrames(nextFrames) {
    const previousUrl = frames[imageIndex]?.url;
    frames = (nextFrames || []).slice().reverse();
    countMediaEl.textContent = String(frames.length);

    const reelEl = $("#reel");
    if (!frames.length) {
      reelEl.replaceChildren(emptyNode("No media captures yet"));
      if (lightboxDialog.open) lightboxDialog.close();
      return;
    }

    const cards = frames.map((frame, i) => {
      const btn = el("button", "frame");
      btn.type = "button";
      btn.addEventListener("click", () => openLightbox(i));
      const thumb = createPhoto(frame);
      thumb.loading = "lazy";
      thumb.alt = "";
      const meta = el("span", "frame-meta");
      meta.append(
        el("span", "frame-seq", `#${frame.seq}`),
        el("span", "frame-caption", frame.caption || "Capture"),
      );
      btn.append(thumb, meta);
      return btn;
    });
    reelEl.replaceChildren(...cards);

    if (lightboxDialog.open) {
      const idx = frames.findIndex((f) => f.url === previousUrl);
      if (idx < 0) lightboxDialog.close();
      else openLightbox(idx);
    }
  }

  lightboxCloseBtn.addEventListener("click", () => lightboxDialog.close());
  lightboxPrevBtn.addEventListener("click", () => openLightbox(imageIndex - 1));
  lightboxNextBtn.addEventListener("click", () => openLightbox(imageIndex + 1));
  lightboxZoomBtn.addEventListener("click", () => setLightboxZoom(!previewEl.classList.contains("zoom")));
  lightboxPostBtn.addEventListener("click", () => {
    const frame = frames[imageIndex];
    if (!frame) return;
    lightboxDialog.close();
    showPost(frame.seq);
  });
  previewEl.addEventListener("click", (e) => {
    if (e.target.matches("img")) lightboxZoomBtn.click();
  });
  lightboxDialog.addEventListener("close", () => {
    previewEl.replaceChildren();
    lightboxStripEl.replaceChildren();
  });
  lightboxDialog.addEventListener("click", (e) => {
    if (e.target === lightboxDialog) lightboxDialog.close();
  });
  lightboxDialog.addEventListener("keydown", (e) => {
    if (previewEl.classList.contains("zoom")) return;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      openLightbox(imageIndex - 1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      openLightbox(imageIndex + 1);
    }
  });

  // --- Command Palette ---
  function fuzzyScore(query, haystack) {
    if (!query) return 1;
    const h = haystack.toLowerCase();
    const q = query.toLowerCase();
    const direct = h.indexOf(q);
    if (direct !== -1) return 1000 - direct;
    let qi = 0;
    let score = 0;
    for (let hi = 0; hi < h.length && qi < q.length; hi++) {
      if (h[hi] === q[qi]) {
        score += 10;
        qi++;
      }
    }
    return qi === q.length ? score : 0;
  }

  function buildPaletteCandidates() {
    const items = [];

    items.push(
      { group: "Actions", icon: "◐", label: `Switch to ${root.dataset.theme === "dark" ? "light" : "dark"} theme`, meta: "T", run: () => themeBtn.click() },
      { group: "Actions", icon: paused ? "▶" : "❚❚", label: paused ? "Resume live updates" : "Pause live updates", meta: "P", run: () => { if (!pauseBtn.disabled) pauseBtn.click(); } },
      { group: "Actions", icon: "≡", label: `Switch feed to ${root.dataset.density === "compact" ? "comfortable" : "compact"} density`, meta: "D", run: () => densityToggleBtn.click() },
      { group: "Actions", icon: "⇅", label: `Sort feed: ${sortNewest ? "Oldest first" : "Newest first"}`, meta: "S", run: () => sortToggleBtn.click() },
      { group: "Actions", icon: "⧩", label: feedFiltersEl.hidden ? "Open feed filter drawer" : "Close feed filter drawer", meta: "Filter", run: () => { setActiveTab("feed"); setFilterDrawerOpen(feedFiltersEl.hidden); } },
      { group: "Actions", icon: "✕", label: "Clear all feed filters", meta: "Reset", run: clearAllFeedFilters },
      { group: "Actions", icon: "?", label: "Keyboard shortcuts", meta: "?", run: openShortcuts },
    );

    items.push(
      { group: "Navigate", icon: "1", label: "Switch to Activity tab", meta: "1", run: () => setActiveTab("feed") },
      { group: "Navigate", icon: "2", label: "Switch to Workstreams tab", meta: "2", run: () => setActiveTab("tasks") },
      { group: "Navigate", icon: "3", label: "Switch to Media tab", meta: "3", run: () => setActiveTab("media") },
      { group: "Navigate", icon: "↗", label: "Jump to Overview", meta: "#overview", run: () => $("#overview")?.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth" }) },
      { group: "Navigate", icon: "↗", label: "Jump to Live Swarm Topology", meta: "#graph", run: () => $("#graph")?.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth" }) },
      { group: "Navigate", icon: "↗", label: "Jump to Team Roster", meta: "#team", run: () => $("#team")?.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth" }) },
    );

    if (current) {
      for (const m of current.members || []) {
        items.push({
          group: "Team",
          icon: "@",
          label: `Inspect @${m.name}`,
          meta: `${m.state}${m.group ? ` · ${m.group}` : ""}`,
          search: `${m.name} ${m.state} ${m.stage || ""} ${m.group || ""} inspect`,
          run: () => openInspector(m.name),
        });
        items.push({
          group: "Team",
          icon: "⧩",
          label: `Filter feed by @${m.name}`,
          meta: "Activity",
          search: `${m.name} filter feed posts`,
          run: () => setMemberFilter(m.name),
        });
      }

      const postIds = new Set((current.posts || []).map((p) => p.id));
      for (const w of current.view.workstreams || []) {
        const seq = (w.refs || []).find((r) => r.seq && postIds.has(r.seq))?.seq;
        const firstOwner = (w.owners || [])[0];
        items.push({
          group: "Workstreams",
          icon: "◆",
          label: w.title,
          meta: `${w.state}${firstOwner ? ` · @${firstOwner}` : ""}`,
          search: `${w.title} ${w.state} ${(w.owners || []).join(" ")} ${w.note || ""}`,
          run: () => {
            if (seq) showPost(seq);
            else if (firstOwner) openInspector(firstOwner);
            else setActiveTab("tasks");
          },
        });
      }

      const recentPosts = (current.posts || []).slice(-30).reverse();
      for (const p of recentPosts) {
        const snippet = (p.body || "").replace(/\s+/g, " ").slice(0, 72);
        items.push({
          group: "Posts",
          icon: `#${p.id}`,
          label: `@${p.author}: ${snippet}`,
          meta: p.stage || formatRelative(p.time),
          search: `#${p.id} @${p.author} ${p.stage || ""} ${p.body || ""}`,
          run: () => showPost(p.id),
        });
      }
    }

    return items;
  }

  function renderPaletteList() {
    const query = paletteInput.value.trim();
    const candidates = buildPaletteCandidates();

    const scored = candidates
      .map((item) => ({
        item,
        score: fuzzyScore(query, item.search || `${item.label} ${item.meta} ${item.group}`),
      }))
      .filter((x) => x.score > 0);

    if (query) scored.sort((a, b) => b.score - a.score);
    paletteItems = scored.slice(0, 36).map((x) => x.item);
    paletteIndex = paletteItems.length ? Math.min(paletteIndex, paletteItems.length - 1) : 0;

    if (!paletteItems.length) {
      paletteListEl.replaceChildren(emptyNode("No matching commands, members, or posts"));
      return;
    }

    const frag = document.createDocumentFragment();
    let lastGroup = null;
    paletteItems.forEach((item, idx) => {
      if (!query && item.group !== lastGroup) {
        lastGroup = item.group;
        frag.append(el("div", "palette-group", item.group));
      }
      const btn = el("button", "palette-item");
      btn.type = "button";
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(idx === paletteIndex));
      btn.dataset.index = String(idx);
      btn.append(
        el("span", "palette-icon", item.icon),
        el("span", "palette-label", item.label),
        el("span", "palette-meta", item.meta || ""),
      );
      btn.addEventListener("mouseenter", () => setPaletteActive(idx));
      btn.addEventListener("click", () => executePaletteItem(idx));
      frag.append(btn);
    });
    paletteListEl.replaceChildren(frag);
  }

  function setPaletteActive(nextIdx) {
    if (!paletteItems.length) return;
    paletteIndex = (nextIdx + paletteItems.length) % paletteItems.length;
    for (const node of $$("button.palette-item", paletteListEl)) {
      const isActive = Number(node.dataset.index) === paletteIndex;
      node.setAttribute("aria-selected", String(isActive));
      if (isActive) node.scrollIntoView({ block: "nearest" });
    }
  }

  function executePaletteItem(idx) {
    const item = paletteItems[idx];
    if (!item) return;
    paletteDialog.close();
    item.run();
  }

  function openPalette() {
    if (shortcutsDialog.open) shortcutsDialog.close();
    paletteInput.value = "";
    paletteIndex = 0;
    renderPaletteList();
    if (!paletteDialog.open) paletteDialog.showModal();
    paletteInput.focus();
  }

  cmdBtn.addEventListener("click", openPalette);
  paletteInput.addEventListener("input", () => {
    paletteIndex = 0;
    renderPaletteList();
  });
  paletteDialog.addEventListener("click", (e) => {
    if (e.target === paletteDialog) paletteDialog.close();
  });
  paletteDialog.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setPaletteActive(paletteIndex + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setPaletteActive(paletteIndex - 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      executePaletteItem(paletteIndex);
    }
  });

  // --- Shortcuts Help Dialog ---
  function openShortcuts() {
    if (paletteDialog.open) paletteDialog.close();
    if (!shortcutsDialog.open) shortcutsDialog.showModal();
  }

  helpBtn.addEventListener("click", openShortcuts);
  shortcutsCloseBtn.addEventListener("click", () => shortcutsDialog.close());
  shortcutsDialog.addEventListener("click", (e) => {
    if (e.target === shortcutsDialog) shortcutsDialog.close();
  });

  // --- Global Keyboard Navigation ---
  function isTypingTarget(target) {
    if (!target) return false;
    if (target.isContentEditable) return true;
    const tag = target.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  }

  document.addEventListener("keydown", (e) => {
    if (groupDialog.open) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (paletteDialog.open) paletteDialog.close();
      else openPalette();
      return;
    }

    if (e.key === "Escape") {
      if (document.activeElement === searchInput && searchInput.value) {
        e.preventDefault();
        searchInput.value = "";
        updateFilters();
        return;
      }
      if (!inspectorEl.hidden) {
        e.preventDefault();
        closeInspector();
        return;
      }
      return;
    }

    if (paletteDialog.open || shortcutsDialog.open || lightboxDialog.open) return;
    if (isTypingTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;

    if (e.key === "1") {
      e.preventDefault();
      setActiveTab("feed");
    } else if (e.key === "2") {
      e.preventDefault();
      setActiveTab("tasks");
    } else if (e.key === "3") {
      e.preventDefault();
      setActiveTab("media");
    } else if (e.key === "/") {
      e.preventDefault();
      setActiveTab("feed");
      searchInput.focus();
      searchInput.select();
    } else if (e.key === "?") {
      e.preventDefault();
      openShortcuts();
    } else if (e.key === "p") {
      if (!pauseBtn.disabled) {
        e.preventDefault();
        pauseBtn.click();
      }
    } else if (e.key === "t") {
      e.preventDefault();
      themeBtn.click();
    } else if (e.key === "d") {
      e.preventDefault();
      densityToggleBtn.click();
    } else if (e.key === "s") {
      e.preventDefault();
      sortToggleBtn.click();
    } else if (e.key === "j") {
      e.preventDefault();
      stepPostSelection(1);
    } else if (e.key === "k") {
      e.preventDefault();
      stepPostSelection(-1);
    }
  });

  // --- Relative Time Ticker (No Full Re-render) ---
  setInterval(() => {
    const updatedEl = $("#updated-at");
    if (updatedEl?.dataset.ts) {
      updatedEl.textContent = `Updated ${formatRelative(Number(updatedEl.dataset.ts))}`;
    }
    for (const timeEl of $$("time.post-time[data-ts]", postsEl)) {
      timeEl.textContent = formatRelative(Number(timeEl.dataset.ts));
    }
    for (const sub of $$(".member-sub[data-last-ts]", $("#members"))) {
      sub.textContent = `${sub.dataset.prefix} · ${formatRelative(Number(sub.dataset.lastTs))}`;
    }
  }, 10_000);

  // --- Top-Level Render ---
  function render(snapshot) {
    const old = current;
    const changed = (a, b) => JSON.stringify(a) !== JSON.stringify(b);
    current = snapshot;
    gridEl.hidden = false;

    syncSwarmState();

    const teamChanged = changed(snapshot.members, old?.members);
    const postsChanged = changed(snapshot.posts, old?.posts);
    const edgesChanged = changed(snapshot.edges, old?.edges);
    const framesChanged = changed(snapshot.view.reel?.frames, old?.view?.reel?.frames);

    renderHero(snapshot);
    renderAttention(snapshot.view);
    renderTasks(snapshot.view);
    if (teamChanged || postsChanged) renderTeam(snapshot.members, snapshot.posts);
    if (teamChanged || edgesChanged || !old) renderGraph(snapshot.edges, snapshot.members);
    if (teamChanged || postsChanged || !old) renderPosts(!old);
    if (framesChanged || !old) renderFrames(snapshot.view.reel?.frames || []);
    if (inspectedMember) renderInspector();
  }

  // --- Connection Status & SSE ---
  function updateConnectionStatus() {
    let label = "Connecting…";
    let statusClass = "status-pill offline";
    if (!connected) {
      label = hasReceivedData ? "Reconnecting…" : "Connecting…";
      statusClass = "status-pill offline";
    } else if (paused) {
      label = "Paused";
      statusClass = "status-pill paused";
    } else {
      label = "Live";
      statusClass = "status-pill online";
    }

    if (connectionEl.textContent !== label) connectionEl.textContent = label;
    connectionEl.className = statusClass;

    bufferedEl.textContent = `+${bufferedCount}`;
    bufferedEl.hidden = !paused || bufferedCount === 0;

    pauseBtn.disabled = !latest;
    const pauseLabel = paused ? "Resume updates" : "Pause updates";
    pauseBtn.title = `${pauseLabel} (P)`;
    pauseBtn.setAttribute("aria-label", pauseLabel);
    pauseBtn.classList.toggle("paused", paused);

    syncSwarmState();
  }

  pauseBtn.addEventListener("click", () => {
    paused = !paused;
    if (!paused) {
      bufferedCount = 0;
      if (latest) render(latest);
    }
    updateConnectionStatus();
  });

  const events = new EventSource("events");
  events.onmessage = (event) => {
    try {
      latest = JSON.parse(event.data);
    } catch {
      return;
    }
    connected = true;
    hasReceivedData = true;
    if (paused) {
      bufferedCount++;
    } else {
      bufferedCount = 0;
      render(latest);
    }
    updateConnectionStatus();
  };

  events.onerror = () => {
    connected = false;
    updateConnectionStatus();
  };
})();
