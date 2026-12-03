(() => {
  function entityName(kind, id) {
    const selectors = {
      project: ['[data-tree-project-row] .todo-tree-label', '[data-project-title]'],
      group: ['[data-tree-group-row] .todo-tree-label', '.group-title-text'],
      division: ['[data-tree-division-row] .todo-tree-label', '.sidebar-division-title'],
    };
    const rows = document.querySelectorAll('[data-' + kind + '-context="' + CSS.escape(String(id)) + '"]');
    for (const row of rows) {
      for (const selector of selectors[kind]) {
        const name = row.querySelector(selector)?.textContent.trim();
        if (name) return name;
      }
    }
    return '#' + id;
  }

  async function deleteEntity(type, id) {
    const kind = type === "direct_project" ? "project" : type;
    const effects = {
      division: "Its projects will move to Other Projects.",
      project: "Its groups and tasks will also be deleted.",
      group: "Its tasks will also be deleted.",
    };
    if (!Object.hasOwn(effects, kind)) return;
    const name = entityName(kind, id);
    if (!await terminDialog.remove(kind, name, effects[kind])) return;
    try {
      const response = await fetch('/api/' + kind + 's/' + encodeURIComponent(id), { method: 'DELETE' });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.status !== 'deleted') throw new Error(result.error || 'Please try again.');
      const remove = { project: window.__removeProjectLocal, group: window.__removeGroupLocal, division: window.__removeDivisionLocal };
      remove[kind]?.(String(id));
    } catch (error) {
      await terminDialog.notice('Could not delete ' + kind + ' “' + name + '”', error.message);
    }
  }

  async function moveProject(id) {
    const choices = [{ value: "", label: "Other Projects" }];
    for (const row of document.querySelectorAll('[data-tree-division-row][data-division-context]')) {
      choices.push({ value: row.dataset.divisionContext, label: row.querySelector('.todo-tree-label').textContent.trim() });
    }
    const name = entityName("project", id);
    const value = await terminDialog.show({ title: 'Move project “' + name + '”', field: "Destination", choices, action: "Move project" });
    if (value === null) return;
    try {
      const response = await fetch('/api/projects/' + encodeURIComponent(id), {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ division_id: value || null }),
      });
      const project = await response.json();
      if (!response.ok || !project.id) throw new Error(project.error || "Please try again.");
      window.__moveProjectSidebarLocal?.(String(id), project.division_id);
    } catch (error) {
      await terminDialog.notice('Could not move project “' + name + '”', error.message);
    }
  }

  window.terminProjectMenu = { deleteEntity, moveProject };
})();
