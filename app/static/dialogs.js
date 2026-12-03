(() => {
  function show({ title, message = "", action = "OK", cancel = true, danger = false, field, choices }) {
    const dialog = document.getElementById("termin-dialog-template").content.firstElementChild.cloneNode(true);
    const heading = dialog.querySelector("h2");
    const detail = dialog.querySelector("p");
    const dismiss = dialog.querySelector("[data-dialog-cancel]");
    const submit = dialog.querySelector("[type=submit]");
    heading.textContent = title;
    dialog.setAttribute("aria-label", title);
    detail.textContent = message;
    detail.hidden = !message;
    dismiss.hidden = !cancel;
    submit.textContent = action;
    submit.classList.toggle("danger", danger);
    let input;
    if (field) {
      const label = dialog.querySelector("label");
      label.hidden = false;
      label.textContent = field;
      input = document.createElement(choices ? "select" : "input");
      if (choices) {
        for (const { value, label } of choices) input.add(new Option(label, value));
      }
      label.append(input);
    }
    document.body.append(dialog);
    return new Promise(resolve => {
      dismiss.onclick = () => dialog.close();
      dialog.querySelector("form").onsubmit = event => {
        event.preventDefault();
        dialog.close("accepted");
      };
      dialog.addEventListener("keydown", event => event.stopPropagation());
      dialog.addEventListener("close", () => {
        const value = dialog.returnValue === "accepted" ? (input ? input.value : true) : null;
        dialog.remove();
        resolve(value);
      }, { once: true });
      (input || (cancel ? dismiss : submit)).autofocus = true;
      dialog.showModal();
    });
  }

  window.terminDialog = {
    show,
    notice: (title, message) => show({ title, message, cancel: false }),
    remove: (kind, name, message = "") => show({
      title: 'Delete ' + kind + ' “' + name + '”?', message, action: 'Delete ' + kind, danger: true,
    }),
  };
})();
