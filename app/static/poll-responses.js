/* Shared custom poll responses for account and email collaborators. */
(function () {
  "use strict";
  const colors = ["#1f77b4", "#ff7f0e", "#2ca02c", "#d62728", "#9467bd", "#8c564b", "#e377c2", "#7f7f7f", "#bcbd22", "#17becf"];
  const esc = value => String(value == null ? "" : value).replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  function glyph(choice, index) {
    const color = /^#[0-9a-f]{6}$/i.test(choice.color) ? choice.color : colors[index % colors.length];
    const icon = /^fa-[a-z0-9-]+$/.test(choice.icon) ? choice.icon : "number";
    let emoji = "";
    if (/^emoji-[0-9a-f-]+$/.test(choice.icon)) {
      try { emoji = String.fromCodePoint(...choice.icon.slice(6).split("-").map(value => parseInt(value, 16))); } catch (_) {}
    }
    return '<span class="poll-choice-glyph" style="--choice-color:' + color + '">' +
      (emoji ? esc(emoji) : icon === "number" ? '<span class="poll-choice-number">' + (index + 1) + '</span>' : '<i class="fa-solid ' + icon + '" aria-hidden="true"></i>') + '</span>';
  }
  function instructions(selection) {
    if (selection === 'single') return 'Choose one row and a response for it.';
    if (selection === 'multiple') return 'Choose one or more rows and one response per row.';
    return 'Choose one response for every row to complete the poll.';
  }
  function render(poll, meta, canRespond, canSuggest, renderResponders) {
    const answers = meta.poll_viewer_answers || {};
    const choices = poll.response_options || [];
    function row(option) {
      const label = option ? option.label : 'Suggested option';
      const heading = option ? esc(label) : '<input type="text" data-poll-suggestion-label maxlength="200" aria-label="Suggest an option" placeholder="Suggest an option">';
      const cells = choices.map((choice, index) => {
        const color = /^#[0-9a-f]{6}$/i.test(choice.color) ? choice.color : colors[index % colors.length];
        const rgb = [1, 3, 5].map(offset => {
          const c = parseInt(color.slice(offset, offset + 2), 16) / 255;
          return c <= .04045 ? c / 12.92 : Math.pow((c + .055) / 1.055, 2.4);
        });
        const ink = rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722 > .179 ? '#111111' : '#ffffff';
        const responders = option && meta.poll_results_visible && renderResponders ? renderResponders(option.id, choice.id) : '';
        return '<td><button type="button" class="poll-vote-box" data-custom-poll-choice="' + esc(choice.id) +
          '" style="--response-color:' + color + ';--response-ink:' + ink + '" aria-label="' + esc(label + ': ' + choice.label) +
          '" title="' + esc(choice.label) + '" aria-pressed="' + (option && answers[option.id] === choice.id ? 'true' : 'false') + '"' +
          (canRespond && option ? '' : ' disabled') + '><span aria-hidden="true">' + glyph(choice, index) + '</span></button>' + responders + '</td>';
      }).join('');
      const attr = option ? 'data-custom-poll-item="' + esc(option.id) + '"' : 'data-poll-suggestion';
      return '<tr ' + attr + '>' + cells + '<th scope="row">' + heading + '</th></tr>';
    }
    const rows = (poll.options || []).map(row).join('') + (canSuggest ? row(null) : '');
    const addButton = canSuggest && poll.row_selection !== 'single'
      ? '<button class="btn secondary" type="button" data-add-poll-suggestion disabled>Add another option</button>' : '';
    return '<div class="poll-vote-scroll" data-row-selection="' + esc(poll.row_selection || 'all') + '" tabindex="0" role="region" aria-label="Poll response choices">' +
      '<table class="poll-vote-grid" aria-label="Choose a response for each poll item"><colgroup>' +
      choices.map(() => '<col class="poll-vote-choice-col">').join('') + '<col></colgroup><thead><tr>' +
      choices.map(choice => '<th scope="col" title="' + esc(choice.label) + '"><span class="poll-vote-column-label">' + esc(choice.label) + '</span></th>').join('') +
      '<th scope="col"><span class="poll-vote-sr-only">Poll item</span></th></tr></thead><tbody>' + rows +
      '</tbody></table>' + addButton + '</div>';
  }
  function answers(root) {
    const result = {};
    root.querySelectorAll('[data-custom-poll-item]').forEach(item => {
      const selected = item.querySelector('[data-custom-poll-choice][aria-pressed="true"]');
      if (selected) result[item.dataset.customPollItem] = selected.dataset.customPollChoice;
    });
    return result;
  }
  function payload(root, optionIds, newOptionLabel) {
    const result = { option_ids: optionIds, answers: answers(root), new_option_label: newOptionLabel };
    const rows = root.querySelectorAll('[data-poll-suggestion]');
    if (rows.length) {
      result.new_options = [];
      for (const row of rows) {
        const label = row.querySelector('[data-poll-suggestion-label]').value.trim();
        if (!label) continue;
        const choice = row.querySelector('[aria-pressed="true"]');
        result.new_options.push({label, response_id: choice?.dataset.customPollChoice || null});
      }
    }
    return result;
  }
  function resetChoices(root) {
    root.querySelectorAll('[data-custom-poll-choice]').forEach(button => button.setAttribute('aria-pressed', 'false'));
  }
  function clear(root) {
    resetChoices(root);
    root.querySelectorAll('[data-poll-suggestion] ~ [data-poll-suggestion]').forEach(row => row.remove());
    const label = root.querySelector('[data-poll-suggestion-label]');
    if (label) {
      label.value = '';
      label.dispatchEvent(new Event('input', {bubbles: true}));
    }
  }
  document.addEventListener('input', event => {
    if (!event.target.matches('[data-poll-suggestion-label]')) return;
    const row = event.target.closest('tr');
    const empty = !event.target.value.trim();
    if (empty) resetChoices(row);
    const add = row.closest('.poll-vote-scroll').querySelector('[data-add-poll-suggestion]');
    if (add) add.disabled = !row.parentElement.lastElementChild.querySelector('input').value.trim();
    row.querySelectorAll('button').forEach(button => { button.disabled = empty; });
  });
  document.addEventListener('click', event => {
    const add = event.target.closest('[data-add-poll-suggestion]');
    if (add) {
      const last = add.parentElement.querySelector('tbody').lastElementChild;
      const next = last.cloneNode(true);
      last.after(next);
      const input = next.querySelector('input');
      input.value = '';
      input.dispatchEvent(new Event('input', {bubbles: true}));
      input.focus();
      return;
    }
    const button = event.target.closest('[data-custom-poll-choice]');
    if (!button || button.disabled) return;
    const selected = button.getAttribute('aria-pressed') === 'true';
    const grid = button.closest('.poll-vote-scroll');
    resetChoices(grid.dataset.rowSelection === 'single' ? grid : button.closest('tr'));
    button.setAttribute('aria-pressed', selected ? 'false' : 'true');
  });
  window.TerminPollResponses = { colors, esc, glyph, instructions, render, payload, clear };
})();
