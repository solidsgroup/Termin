(() => {
  const registry = new Map();
  const latest = new Map();
  const colorProperty = id => "--team-page-color-" + Number(id);
  const colorReference = (id, fallback) => "var(" + colorProperty(id) + ", " + fallback + ")";

  function applyPageColor(id, color) {
    document.documentElement.style.setProperty(colorProperty(id), color);
  }
  for (const team of JSON.parse(document.getElementById("team-avatar-data").textContent)) {
    registry.set(team.id, team.appearance);
  }

  function draw(node, style) {
    node.replaceChildren();
    node.classList.toggle("is-borderless", Boolean(style.use_image && style.image && style.image_outline === false));
    node.style.setProperty("--team-color", style.color);
    if (node.parentElement?.classList.contains("is-team-share")) {
      node.parentElement.style.setProperty("--team-color", style.color);
    }
    if (style.image && style.use_image) {
      const img = document.createElement("img");
      img.alt = "";
      img.src = style.image;
      node.append(img);
    } else if (style.icon.startsWith("emoji-")) {
      node.textContent = String.fromCodePoint(...style.icon.slice(6).split("-").map(code => parseInt(code, 16)));
    } else {
      const icon = document.createElement("i");
      icon.classList.add("fa-solid", "fa-" + style.icon);
      node.append(icon);
    }
  }
  customElements.define("termin-team-avatar", class extends HTMLElement {
    connectedCallback() {
      const style = registry.get(Number(this.dataset.team));
      if (style) draw(this, style);
    }
  });
  function update(style) {
    if (!style) return;
    if (!latest.has(style.id)) applyPageColor(style.id, style.color);
    const old = registry.get(style.id);
    if (old && old.color === style.color && old.icon === style.icon && old.image === style.image && old.use_image === style.use_image && old.image_outline === style.image_outline) return;
    registry.set(style.id, style);
    document.querySelectorAll('termin-team-avatar[data-team="' + Number(style.id) + '"]').forEach(node => draw(node, style));
  }
  function html(id, fallback) {
    if (fallback && !registry.has(Number(id))) registry.set(Number(id), fallback);
    return '<termin-team-avatar aria-hidden="true" data-team="' + Number(id) + '"></termin-team-avatar>';
  }
  window.teamAvatars = { html, update, colorReference, color: id => registry.get(Number(id))?.color };

  let activeId, objectURL, selectedFile, saved, selectedIcon, useImage;
  const editor = () => document.getElementById("team-appearance-editor");
  function release() {
    if (objectURL) URL.revokeObjectURL(objectURL);
    objectURL = selectedFile = null;
  }
  function paintPreview() {
    const el = editor();
    const image = objectURL || saved.image;
    const draft = {color: el.querySelector("[data-team-custom-color]").value,
      icon: selectedIcon, image, use_image: useImage, image_outline: el.querySelector("[data-team-image-outline]").checked};
    el.querySelector("[data-team-outline-row]").hidden = !useImage;
    draw(el.querySelector("[data-team-preview]"), draft);
    const iconName = selectedIcon.replaceAll("-", " ");
    el.querySelector("[data-team-icon-label]").textContent = useImage ? "Custom image"
      : selectedIcon.startsWith("emoji-") ? "Emoji" : iconName[0].toUpperCase() + iconName.slice(1);
    let colorName = draft.color;
    for (const option of el.querySelectorAll("[data-team-color]")) {
      const selected = option.dataset.teamColor === draft.color;
      option.setAttribute("aria-pressed", String(selected));
      if (selected) colorName = option.textContent.trim();
    }
    el.querySelector("[data-team-color-label]").textContent = colorName;
    el.querySelector("[data-team-current-swatch]").style.backgroundColor = draft.color;
  }
  window.teamAvatars.edit = function(style) {
    const el = editor();
    const drawer = el.closest(".discussion-drawer");
    drawer.classList.toggle("team-settings-drawer", Boolean(style));
    if (style) drawer.style.setProperty("--project-color", colorReference(style.id, style.color));
    else drawer.style.removeProperty("--project-color");
    if (activeId !== style?.id) el.querySelector("details").open = false;
    el.hidden = !style;
    if (!style) {
      release();
      activeId = saved = null;
      return;
    }
    if (activeId === style.id && el.dataset.dirty === "1") return;
    activeId = style.id;
    saved = style;
    release();
    el.dataset.dirty = "";
    el.querySelector('input[type="file"]').value = "";
    el.querySelector("[data-team-custom-color]").value = style.color;
    selectedIcon = style.icon;
    useImage = style.use_image;
    el.querySelector("[data-team-image-outline]").checked = style.image_outline !== false;
    el.querySelector("[role=status]").textContent = "";
    paintPreview();
  };
  document.addEventListener("change", event => {
    if (!event.target.closest("#team-appearance-editor")) return;
    const el = editor();
    if (event.target.type === "file") {
      const file = event.target.files[0];
      if (file && file.size > 5 * 1024 * 1024) {
        event.target.value = "";
        el.querySelector("[role=status]").textContent = "Choose an image under 5 MB.";
        return;
      } else if (file) {
        release();
        selectedFile = file;
        objectURL = URL.createObjectURL(file);
        useImage = true;
        el.querySelector("[role=status]").textContent = "";
      } else return;
    } else if (event.target.matches("[data-team-custom-color]")) {
      closeColorPicker(true);
    }
    autosave();
  });
  function closeColorPicker(restoreFocus) {
    const details = editor()?.querySelector(".team-color-picker[open]");
    if (!details) return;
    details.open = false;
    if (restoreFocus) details.querySelector("summary").focus();
  }
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && event.target.closest(".team-color-picker[open]")) {
      event.stopPropagation();
      closeColorPicker(true);
    }
  }, true);
  document.addEventListener("click", event => {
    const color = event.target.closest("[data-team-color]");
    if (color) {
      editor().querySelector("[data-team-custom-color]").value = color.dataset.teamColor;
      closeColorPicker(true);
      autosave();
      return;
    }
    if (!event.target.closest(".team-color-picker")) closeColorPicker(false);
    const picker = event.target.closest("[data-team-icon-picker]");
    if (picker) {
      const id = activeId;
      const catalog = JSON.parse(picker.dataset.icons);
      const icons = Object.keys(catalog).sort().map(icon => "fa-" + icon);
      const actions = [];
      if ((objectURL || saved.image) && !useImage) {
        actions.push({label: "Use saved image", select() {
          if (activeId !== id) return;
          useImage = true;
          autosave();
        }});
      }
      actions.push({label: "Choose custom icon…", select() {
        editor().querySelector("[data-team-image-field]").click();
      }});
      window.__openIconEmojiPicker(picker, icons, icon => {
        if (id !== activeId) return;
        useImage = false;
        selectedIcon = icon.replace(/^fa-/, "");
        autosave();
      }, actions, catalog);
      return;
    }
  });

  // Capture each edit before the drawer can switch teams. Serialize requests
  // so an earlier icon upload cannot overwrite a later color or icon choice.
  let pending = Promise.resolve();
  function autosave() {
    const el = editor(), id = activeId, body = new FormData();
    body.set("color", el.querySelector("[data-team-custom-color]").value);
    body.set("icon", selectedIcon);
    body.set("image_outline", el.querySelector("[data-team-image-outline]").checked ? "1" : "0");
    body.set("mode", useImage ? "image" : "icon");
    if (selectedFile && useImage) body.set("image", selectedFile);
    latest.set(id, body);
    applyPageColor(id, body.get("color"));
    el.dataset.dirty = "1";
    el.querySelector("[role=status]").textContent = "";
    paintPreview();
    pending = pending.then(async () => {
      try {
        const response = await fetch("/api/teams/" + id + "/appearance", {method: "PUT", body});
        const result = await response.json();
        if (!response.ok) throw Error(result.error || "Could not save team settings.");
        update(result);
        if (activeId === id && latest.get(id) === body) {
          el.dataset.dirty = "";
          teamAvatars.edit(result);
        }
      } catch (error) {
        if (activeId === id && latest.get(id) === body) {
          el.dataset.dirty = "";
          teamAvatars.edit(registry.get(id) || saved);
          el.querySelector("[role=status]").textContent = error.message;
        }
      } finally {
        if (latest.get(id) === body) {
          latest.delete(id);
          const stored = registry.get(id);
          if (stored) applyPageColor(id, stored.color);
          else document.documentElement.style.removeProperty(colorProperty(id));
        }
      }
    });
  }
})();
