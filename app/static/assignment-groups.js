// The same roster is used by the compact badge and the task's assignment breakdown.
(() => {
  const esc = value => String(value ?? "").replace(/[&<>"']/g, ch => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[ch]);
  const sources = task => [
    ...(task?.assign_group_members ? [{ name: "Project", members: task.group_assignment_members || [] }] : []),
    ...(task?.assigned_teams || []),
  ];
  function badge(taskId, group) {
    const icon = group.id ? teamAvatars.html(group.id, group.appearance) : '<i class="fa-solid fa-users" aria-hidden="true"></i>';
    return `<span class="badge user badge-group-assignment" data-group-assignment-badge="${Number(taskId)}">
      <button type="button" class="badge-icon assignment-square" data-roster="${esc(JSON.stringify(group))}" aria-label="${esc(group.name)} · ${group.members.length} people" aria-expanded="false">${icon}</button>
      <span class="badge-label">${esc(group.name)}</span></span>`;
  }
  function people(group) {
    return group.members.map(person => {
      const name = person.display_name || person.email;
      return `<div class="assignment-person" title="${esc(person.email)}"><span class="assignment-person-photo">${esc(name.slice(0, 1))}${person.avatar_url ? `<img alt="" loading="lazy" src="${esc(person.avatar_url)}">` : ""}</span><span>${esc(name)}</span></div>`;
    }).join("") || '<small>Empty group</small>';
  }
  let trigger, panel, pinned, timer;
  function close() {
    clearTimeout(timer);
    trigger?.setAttribute("aria-expanded", "false");
    panel?.remove();
    trigger = panel = null;
    pinned = false;
  }
  function show(button) {
    clearTimeout(timer);
    if (button === trigger) return;
    close();
    const group = JSON.parse(button.dataset.roster);
    trigger = button;
    trigger.setAttribute("aria-expanded", "true");
    panel = document.createElement("div");
    panel.className = "assignment-roster";
    panel.innerHTML = `<strong>${esc(group.name)} · ${group.members.length}</strong>${people(group)}`;
    document.body.append(panel);
    const rect = button.getBoundingClientRect();
    panel.style.left = Math.max(4, Math.min(rect.left, innerWidth - panel.offsetWidth - 4)) + "px";
    panel.style.top = Math.max(4, Math.min(rect.bottom + 3, innerHeight - panel.offsetHeight - 4)) + "px";
    panel.onpointerenter = () => clearTimeout(timer);
    panel.onpointerleave = delayClose;
  }
  function delayClose() {
    clearTimeout(timer);
    if (!pinned) timer = setTimeout(close, 150);
  }
  for (const event of ["pointerover", "focusin"]) document.addEventListener(event, e => {
    const button = e.target.closest("[data-roster]");
    if (button && !pinned) show(button);
  });
  for (const event of ["pointerout", "focusout"]) document.addEventListener(event, e => {
    if (trigger?.contains(e.target) && !trigger.contains(e.relatedTarget)) delayClose();
  });
  document.addEventListener("click", e => {
    const button = e.target.closest("[data-roster]");
    if (!button) {
      if (!panel?.contains(e.target)) close();
    } else if (button === trigger && pinned) close();
    else {
      show(button);
      pinned = true;
    }
  });
  document.addEventListener("keydown", e => { if (e.key === "Escape") close(); });
  window.addEventListener("resize", close);
  window.addEventListener("scroll", e => { if (!panel?.contains(e.target instanceof Node ? e.target : null)) close(); }, true);
  window.assignmentGroups = { sources, badge };
})();
