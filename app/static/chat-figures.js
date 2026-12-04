window.createChatComposer = function (input, send, discussionUrl) {
  const composer = input.closest(".discussion-compose");
  const picker = composer.querySelector("[data-figure-file]");
  const tray = composer.querySelector("[data-figure-tray]");
  const attach = composer.querySelector("[data-attach-figure]");
  const status = composer.querySelector("[data-comment-error]");
  const attachments = new Map();
  let thread = null;

  function remove(tile) {
    const item = attachments.get(tile);
    if (!item) return;
    URL.revokeObjectURL(item.url);
    attachments.delete(tile);
    tile.remove();
    tray.hidden = !attachments.size;
    if (tray.hidden) thread = null;
  }

  function reset() {
    for (const tile of attachments.keys()) remove(tile);
    picker.value = "";
    status.textContent = "";
  }

  function choose(files) {
    const url = discussionUrl();
    if (thread && url !== thread) reset();
    status.textContent = "";
    for (const file of files) {
      if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 5 * 1024 * 1024) {
        status.textContent = "Choose PNG, JPEG, or WebP images up to 5 MB each.";
        continue;
      }
      const total = Array.from(attachments.values()).reduce((sum, item) => sum + item.file.size, file.size);
      if (total > 20 * 1024 * 1024) {
        status.textContent = "Attach up to 20 MB of images per comment.";
        continue;
      }
      thread = url;
      const tile = document.createElement("li");
      tile.className = "chat-attachment-tile";
      const image = document.createElement("img");
      image.src = URL.createObjectURL(file);
      image.alt = file.name;
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "×";
      button.setAttribute("aria-label", "Remove " + file.name);
      button.onclick = () => {
        const neighbor = tile.nextElementSibling || tile.previousElementSibling;
        remove(tile);
        status.textContent = "";
        (neighbor?.querySelector("button") || attach).focus();
      };
      attachments.set(tile, { file, url: image.src });
      tile.append(image, button);
      tray.append(tile);
      tray.hidden = false;
    }
  }

  attach.onclick = () => picker.click();
  picker.onchange = () => {
    choose(picker.files);
    picker.value = "";
  };
  input.addEventListener("paste", event => {
    const images = Array.from(event.clipboardData.files).filter(item => item.type.startsWith("image/"));
    if (images.length) {
      event.preventDefault();
      choose(images);
    }
  });

  return {
    reset,
    sync(url) { if (thread && thread !== url) reset(); },
    async submit(onSent) {
      const url = discussionUrl();
      if (thread && url !== thread) reset();
      const body = input.value.trim();
      const pending = Array.from(attachments.entries());
      if (!url || send.disabled || (!body && !pending.length)) return;
      const options = { method: "POST" };
      if (pending.length) {
        options.body = new FormData();
        options.body.append("body", body);
        for (const [, item] of pending) options.body.append("figure", item.file);
      } else {
        options.headers = { "Content-Type": "application/json" };
        options.body = JSON.stringify({ body });
      }
      send.disabled = true;
      status.textContent = "";
      try {
        const response = await fetch(url, options);
        const result = await response.json().catch(() => ({}));
        if (!response.ok || !result.comment) throw new Error(result.error || "Could not send comment.");
        if (url === discussionUrl()) {
          if (input.value.trim() === body) input.value = "";
          for (const [tile] of pending) remove(tile);
          onSent(result);
        }
      } catch (error) {
        if (url === discussionUrl()) status.textContent = error.message || "Could not send comment.";
      } finally {
        send.disabled = false;
      }
    },
  };
};

window.chatFigureHtml = function (comment, commentsUrl) {
  if (!comment.has_figure) return "";
  const links = document.createElement("div");
  const count = comment.figure_count || 1;
  for (let index = 0; index < count; index++) {
    const url = commentsUrl + "/" + Number(comment.id) + "/figure/" + index;
    const link = document.createElement("a");
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.className = "chat-figure";
    const image = document.createElement("img");
    image.src = url;
    image.alt = count === 1 ? "Open attached figure" : "Open attached figure " + (index + 1);
    image.loading = "lazy";
    link.appendChild(image);
    links.appendChild(link);
  }
  return links.innerHTML;
};
