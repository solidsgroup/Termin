const { test, expect } = require('@playwright/test');
const {
  createStepRecorder,
  captureFailureSnapshot,
  installBrowserErrorCollectorOnContext,
} = require('./test-helpers');

test.beforeEach(async ({ page, browser }, testInfo) => {
  const assertions = [];
  assertions.push(installBrowserErrorCollectorOnContext(page.context(), testInfo));

  const originalNewContext = browser.newContext.bind(browser);
  browser.newContext = async (...args) => {
    const context = await originalNewContext(...args);
    assertions.push(installBrowserErrorCollectorOnContext(context, testInfo));
    return context;
  };

  testInfo.__assertNoBrowserErrors = async function assertNoBrowserErrors() {
    for (const assertContextErrors of assertions) {
      await assertContextErrors();
    }
  };
});

test.afterEach(async ({}, testInfo) => {
  if (typeof testInfo.__assertNoBrowserErrors === 'function') {
    await testInfo.__assertNoBrowserErrors();
  }
});

function isoDateWithOffset(days) {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + days);
  return date.toISOString().slice(0, 10);
}

async function fetchSeedState(request) {
  const reset = await request.post('/_e2e/reset');
  expect(reset.ok()).toBeTruthy();
  const response = await request.get('/_e2e/state');
  expect(response.ok()).toBeTruthy();
  return response.json();
}

async function login(page, email, password, todoMode = 'default') {
  await page.goto('/login');
  // List-view scenarios start with an explicit saved preference. Passing null
  // exercises the real default, without changing modes after application startup.
  let seededUser = null;
  if (todoMode !== null) {
    const seed = await (await page.request.get('/_e2e/state')).json();
    seededUser = Object.values(seed).find(value => value && value.email === email && value.id);
    if (seededUser) {
      await page.evaluate(({ id, mode }) => {
        localStorage.setItem(`termin:todo-view-mode:v1:user:${id}`, mode);
      }, { id: seededUser.id, mode: todoMode });
    }
  }
  await page.locator('#login-email').fill(email);
  await page.locator('#login-password').fill(password);
  await page.locator('.auth-submit').click();
  if (todoMode !== null && !seededUser) {
    await page.waitForFunction(() => typeof window.__setTodoViewMode === 'function');
    await page.evaluate(mode => window.__setTodoViewMode(mode), todoMode);
  }
}

async function installFakeGooglePicker(page, selectedFile, action = 'picked') {
  await page.addInitScript(({ file, pickerAction }) => {
    class DocsView {
      setIncludeFolders() { return this; }
      setSelectFolderEnabled() { return this; }
    }
    class PickerBuilder {
      addView() { return this; }
      setOAuthToken() { return this; }
      setDeveloperKey() { return this; }
      setAppId() { return this; }
      setOrigin() { return this; }
      setCallback(callback) {
        this.callback = callback;
        return this;
      }
      build() {
        const callback = this.callback;
        return {
          setVisible(visible) {
            if (!visible) return;
            const modal = document.getElementById('google-drive-group-modal');
            window.__drivePickerOpenedWithTerminModalHidden = !!modal && modal.style.display === 'none';
            setTimeout(() => callback({ action: pickerAction, docs: pickerAction === 'picked' ? [file] : [] }), 0);
          },
        };
      }
    }
    window.google = {
      picker: {
        Action: { PICKED: 'picked', CANCEL: 'cancel' },
        ViewId: { DOCS: 'docs' },
        DocsView,
        PickerBuilder,
      },
    };
  }, { file: selectedFile, pickerAction: action });
}

async function waitForRealtimeSocketIfPresent(page) {
  try {
    await page.waitForFunction(() => {
      if (typeof window === 'undefined') return true;
      const path = String((window.location && window.location.pathname) || '');
      const needsDashboardRealtime =
        path === '/dashboard'
        || path === '/todo'
        || path.indexOf('/tree/') === 0;
      if (!needsDashboardRealtime) return true;
      const uiReady = !!document.querySelector(
        '.dashboard-action-list, [data-dashboard-home-shell], .todo-board, [data-tree-project-board], .tasks-table'
      );
      if (!uiReady) return false;
      if (!('socketConnected' in window)) return true;
      return !!window.socketConnected;
    }, { timeout: 4000 });
  } catch (_error) {
    // Some pages in the suite do not initialize the dashboard socket runtime.
  }
}

async function patchTask(page, taskId, payload) {
  await waitForRealtimeSocketIfPresent(page);
  const result = await page.evaluate(async ({ taskId, payload }) => {
    const response = await fetch(`/api/tasks/${taskId}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    let data = null;
    try {
      data = await response.json();
    } catch (error) {
      data = null;
    }
    return { ok: response.ok, status: response.status, data };
  }, { taskId, payload });
  expect(result.ok).toBeTruthy();
  return result.data;
}

async function fetchTaskViaApi(page, taskId) {
  await waitForRealtimeSocketIfPresent(page);
  const result = await page.evaluate(async (targetTaskId) => {
    const response = await fetch(`/api/tasks/${targetTaskId}`, {
      credentials: 'same-origin',
      cache: 'no-store',
    });
    let data = null;
    try {
      data = await response.json();
    } catch (error) {
      data = null;
    }
    return { ok: response.ok, status: response.status, data };
  }, taskId);
  expect(result.ok).toBeTruthy();
  return result.data;
}

async function createTask(page, payload) {
  await waitForRealtimeSocketIfPresent(page);
  const result = await page.evaluate(async (taskPayload) => {
    const response = await fetch('/api/tasks', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(taskPayload),
    });
    let data = null;
    try {
      data = await response.json();
    } catch (error) {
      data = null;
    }
    return { ok: response.ok, status: response.status, data };
  }, payload);
  expect(result.ok).toBeTruthy();
  return result.data;
}

async function deleteAssignment(page, assignmentId) {
  const result = await page.evaluate(async (assignmentIdArg) => {
    const response = await fetch(`/api/assignments/${assignmentIdArg}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    });
    return { ok: response.ok, status: response.status };
  }, assignmentId);
  expect(result.ok).toBeTruthy();
}

async function createAssignment(page, taskId, email) {
  const result = await page.evaluate(async ({ taskId: targetTaskId, email: targetEmail }) => {
    const response = await fetch('/api/assignments', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target_type: 'task',
        target_id: targetTaskId,
        email: targetEmail,
      }),
    });
    let data = null;
    try {
      data = await response.json();
    } catch (_error) {
      data = null;
    }
    return { ok: response.ok, status: response.status, data };
  }, { taskId, email });
  expect(result.ok).toBeTruthy();
  return result.data;
}

async function patchGroup(page, groupId, payload) {
  const result = await page.evaluate(async ({ groupId, payload }) => {
    const response = await fetch(`/api/groups/${groupId}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    let data = null;
    try {
      data = await response.json();
    } catch (error) {
      data = null;
    }
    return { ok: response.ok, status: response.status, data };
  }, { groupId, payload });
  expect(result.ok).toBeTruthy();
  return result.data;
}

async function createTaskPrerequisite(page, taskId, prerequisiteTaskId) {
  const result = await page.evaluate(async ({ taskId: targetTaskId, prerequisiteTaskId: requiredTaskId }) => {
    const response = await fetch(`/api/tasks/${targetTaskId}/prerequisites`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prerequisite_task_id: requiredTaskId }),
    });
    let data = null;
    try {
      data = await response.json();
    } catch (error) {
      data = null;
    }
    return { ok: response.ok, status: response.status, data };
  }, { taskId, prerequisiteTaskId });
  expect(result.ok).toBeTruthy();
  return result.data;
}

async function deleteTaskPrerequisite(page, prerequisiteId) {
  const result = await page.evaluate(async (rowId) => {
    const response = await fetch(`/api/task-prerequisites/${rowId}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    });
    let data = null;
    try {
      data = await response.json();
    } catch (error) {
      data = null;
    }
    return { ok: response.ok, status: response.status, data };
  }, prerequisiteId);
  expect(result.ok).toBeTruthy();
  return result.data;
}

async function deleteTask(page, taskId) {
  const result = await page.evaluate(async (rowTaskId) => {
    const response = await fetch(`/api/tasks/${rowTaskId}?confirm=1`, {
      method: 'DELETE',
      credentials: 'same-origin',
    });
    let data = null;
    try {
      data = await response.json();
    } catch (error) {
      data = null;
    }
    return { ok: response.ok, status: response.status, data };
  }, taskId);
  expect(result.ok).toBeTruthy();
  return result.data;
}

async function convertCollaborator(request) {
  const response = await request.post('/_e2e/convert-collaborator');
  expect(response.ok()).toBeTruthy();
  return response.json();
}

async function fetchDirectProjects(page) {
  const result = await page.evaluate(async () => {
    const response = await fetch('/api/direct-projects', {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    });
    let data = {};
    try {
      data = await response.json();
    } catch (_error) {
      data = {};
    }
    return {
      ok: response.ok,
      status: response.status,
      data,
    };
  });
  expect(result.ok).toBeTruthy();
  return result.data;
}

async function fetchNotificationState(page) {
  return page.evaluate(async () => {
    const response = await fetch('/api/notifications', {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    });
    let data = {};
    try {
      data = await response.json();
    } catch (_error) {
      data = {};
    }
    return {
      ok: response.ok,
      status: response.status,
      data,
    };
  });
}

async function waitForRegularNotificationCount(page, expectedMinimum) {
  await page.waitForFunction(async (minimum) => {
    const response = await fetch('/api/notifications', {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    });
    const payload = await response.json().catch(() => ({}));
    return Number((payload && payload.unread_regular_total) || 0) >= minimum;
  }, expectedMinimum);
}

async function annotateTaskStatusView(page, taskId, label) {
  await page.locator(`[data-task-row-id="${taskId}"]`).scrollIntoViewIfNeeded();
  await page.evaluate(({ taskId, label }) => {
    document.querySelectorAll('[data-playwright-task-status-debug]').forEach((node) => node.remove());
    var row = document.querySelector(`[data-task-row-id="${taskId}"]`);
    if (!row) return;
    row.style.outline = '3px solid #ff8c42';
    row.style.outlineOffset = '2px';
    row.style.backgroundColor = 'rgba(255, 140, 66, 0.06)';
    var statusNode = row.querySelector('[data-task-status-host] [data-status-state], [data-status-cell][data-status-state]');
    var debug = document.createElement('div');
    debug.setAttribute('data-playwright-task-status-debug', '1');
    debug.style.position = 'fixed';
    debug.style.right = '20px';
    debug.style.bottom = '20px';
    debug.style.zIndex = '99999';
    debug.style.padding = '12px 14px';
    debug.style.borderRadius = '14px';
    debug.style.background = 'rgba(15, 23, 42, 0.94)';
    debug.style.color = '#fff';
    debug.style.font = '600 14px/1.4 system-ui, sans-serif';
    debug.style.boxShadow = '0 18px 40px rgba(15, 23, 42, 0.28)';
    debug.innerHTML =
      '<div style="font-size:12px;opacity:.72;text-transform:uppercase;letter-spacing:.08em;">' + label + '</div>' +
      '<div style="margin-top:4px;">Task row status: ' + (row.getAttribute('data-status-state') || '(none)') + '</div>' +
      '<div>Status cell: ' + (statusNode ? statusNode.textContent.trim() : '(missing)') + '</div>' +
      '<div>Status cell state: ' + (statusNode ? (statusNode.getAttribute('data-status-state') || '(none)') : '(missing)') + '</div>';
    document.body.appendChild(debug);
  }, { taskId, label });
}

async function annotateLocator(page, selector, label, lines = []) {
  const target = page.locator(selector).first();
  await expect(target).toHaveCount(1);
  try {
    await target.scrollIntoViewIfNeeded();
  } catch (_error) {
    await page.waitForTimeout(150);
    const retry = page.locator(selector).first();
    await expect(retry).toHaveCount(1);
    await retry.scrollIntoViewIfNeeded();
  }
  await page.evaluate(({ selector, label, lines }) => {
    document.querySelectorAll('[data-playwright-annotation-overlay]').forEach((node) => node.remove());
    document.querySelectorAll('[data-playwright-annotation-highlight]').forEach((node) => {
      node.removeAttribute('data-playwright-annotation-highlight');
      node.style.outline = '';
      node.style.outlineOffset = '';
      node.style.background = '';
    });
    const target = document.querySelector(selector);
    if (!target) return;
    target.setAttribute('data-playwright-annotation-highlight', '1');
    target.style.outline = '3px solid #2f6fed';
    target.style.outlineOffset = '3px';
    target.style.backgroundColor = 'rgba(47, 111, 237, 0.06)';
    const overlay = document.createElement('div');
    overlay.setAttribute('data-playwright-annotation-overlay', '1');
    overlay.style.position = 'fixed';
    overlay.style.right = '20px';
    overlay.style.bottom = '20px';
    overlay.style.zIndex = '99999';
    overlay.style.maxWidth = 'min(560px, calc(100vw - 40px))';
    overlay.style.padding = '12px 14px';
    overlay.style.borderRadius = '14px';
    overlay.style.background = 'rgba(15, 23, 42, 0.94)';
    overlay.style.color = '#fff';
    overlay.style.font = '600 14px/1.4 system-ui, sans-serif';
    overlay.style.boxShadow = '0 18px 40px rgba(15, 23, 42, 0.28)';
    overlay.innerHTML = [
      '<div style="font-size:12px;opacity:.72;text-transform:uppercase;letter-spacing:.08em;">Snapshot Focus</div>',
      '<div style="margin-top:4px;">' + label + '</div>',
      ...lines.map((line) => '<div style="margin-top:4px;opacity:.92;">' + line + '</div>'),
    ].join('');
    document.body.appendChild(overlay);
  }, { selector, label, lines });
}

async function focusTreeTask(page, taskId, label, extraLines = []) {
  const selector = `[data-task-row-id="${taskId}"]`;
  const row = page.locator(selector);
  const status = await row.getAttribute('data-status-state');
  const text = ((await row.textContent()) || '').trim().replace(/\s+/g, ' ').slice(0, 180);
  const assignmentLabels = await row.locator('.assignments .badge-label').allTextContents();
  await annotateLocator(page, selector, label, [
    `Row status: ${status || '(none)'}`,
    `Assignees: ${assignmentLabels.length ? assignmentLabels.join(', ') : '(none)'}`,
    `Text: ${text}`,
    ...extraLines,
  ]);
}

async function focusTreeDirectProjectRow(page, projectId, label, extraLines = []) {
  const selector = `[data-tree-direct-project="${projectId}"] .todo-tree-row`;
  const row = page.locator(selector).first();
  const text = ((await row.textContent()) || '').trim().replace(/\s+/g, ' ').slice(0, 180);
  const hasAvatar = await row.locator('.avatar-stack.is-tree-direct .avatar-chip').count();
  const shareIcons = await row.locator('.shared-with-me-icon').count();
  const toggles = await row.locator('[data-tree-toggle-project], .todo-tree-toggle.is-hidden, .todo-tree-toggle.is-project-toggle').count();
  await annotateLocator(page, selector, label, [
    `Row text: ${text}`,
    `Direct avatar chips: ${hasAvatar}`,
    `Share icons: ${shareIcons}`,
    `Project toggles: ${toggles}`,
    ...extraLines,
  ]);
}

async function expectTreeAssignmentsWithFailure(page, testInfo, taskId, expectedLabels, label, note = '') {
  const selector = `[data-task-row-id="${taskId}"] .assignments`;
  const locator = page.locator(selector).first();
  for (const expected of expectedLabels) {
    try {
      await expect(locator).toContainText(expected);
    } catch (error) {
      await captureFailureSnapshot(page, testInfo, label, {
        selector,
        expected: `contains assignee "${expected}"`,
        actual: (((await locator.textContent()) || '').trim().replace(/\s+/g, ' ').slice(0, 260)),
        note,
      });
      throw error;
    }
  }
}

async function setTreeTaskSingleStatus(page, taskId, nextStatus) {
  const statusCell = page.locator(`[data-task-row-id="${taskId}"] [data-task-status-host="${taskId}"] [data-field="status"]`).first();
  await expect(statusCell).toHaveCount(1);
  await statusCell.scrollIntoViewIfNeeded();
  await statusCell.click();
  await expect(page.locator('#status-menu')).toBeVisible();
  await page.locator(`#status-menu [data-status-option="${nextStatus}"]`).click();
}

async function waitForTreeTaskUiToSettle(page, taskId, ms = 1400) {
  await expect(page.locator(`[data-task-row-id="${taskId}"]`)).toHaveCount(1);
  await page.waitForTimeout(ms);
}

async function waitForTreeProjectReady(page, projectId, taskId) {
  const board = page.locator(`[data-tree-project-board="${projectId}"]`).first();
  await expect(board).toHaveCount(1);
  if (taskId != null) {
    await expect(page.locator(`[data-task-row-id="${taskId}"]`)).toHaveCount(1, { timeout: 15000 });
    await page.waitForFunction(({ projectId: targetProjectId, taskId: targetTaskId }) => {
      const boardEl = document.querySelector(`[data-tree-project-board="${targetProjectId}"]`);
      if (!boardEl) return false;
      const taskRow = document.querySelector(`[data-task-row-id="${targetTaskId}"]`);
      if (!taskRow) return false;
      const loadingPanel = boardEl.querySelector('[data-tree-project-loading-panel]');
      return !loadingPanel || loadingPanel.hidden || loadingPanel.style.display === 'none' || loadingPanel.getAttribute('aria-hidden') === 'true';
    }, { projectId, taskId }, { timeout: 15000 }).catch(() => {});
  } else {
    await page.waitForFunction((targetProjectId) => {
      const boardEl = document.querySelector(`[data-tree-project-board="${targetProjectId}"]`);
      if (!boardEl) return false;
      const loadingPanel = boardEl.querySelector('[data-tree-project-loading-panel]');
      return !loadingPanel || loadingPanel.hidden || loadingPanel.style.display === 'none' || loadingPanel.getAttribute('aria-hidden') === 'true';
    }, projectId, { timeout: 15000 }).catch(() => {});
  }
}

async function focusTodoTask(page, taskId, label, extraLines = []) {
  const selector = `.todo-item[data-task-id="${taskId}"]`;
  const item = page.locator(selector);
  const status = await item.getAttribute('data-status-state');
  const text = ((await item.textContent()) || '').trim().replace(/\s+/g, ' ').slice(0, 180);
  await annotateLocator(page, selector, label, [
    `Item status: ${status || '(none)'}`,
    `Text: ${text}`,
    ...extraLines,
  ]);
}

async function expectTodoTaskLinkBadge(page, testInfo, taskId, linkUrl, label, note = '') {
  const selector = `.todo-item[data-task-id="${taskId}"] a[href="${linkUrl}"]`;
  const locator = page.locator(selector).first();
  try {
    await expect(locator).toHaveCount(1);
    await expect(locator.locator('img')).toHaveCount(1);
  } catch (error) {
    await captureFailureSnapshot(page, testInfo, label, {
      selector: `.todo-item[data-task-id="${taskId}"]`,
      expected: `link badge for ${linkUrl}`,
      actual: (((await page.locator(`.todo-item[data-task-id="${taskId}"]`).first().innerHTML()) || '').replace(/\s+/g, ' ').slice(0, 500)),
      note,
    });
    throw error;
  }
}

async function focusActivity(page, selector, label) {
  const text = ((await page.locator(selector).first().textContent()) || '').trim().replace(/\s+/g, ' ').slice(0, 180);
  await annotateLocator(page, selector, label, [`Text: ${text}`]);
}

async function expectAttributeWithFailure(page, testInfo, selector, name, expected, label, note = '') {
  const locator = page.locator(selector).first();
  try {
    await expect(locator).toHaveAttribute(name, expected);
  } catch (error) {
    await captureFailureSnapshot(page, testInfo, label, {
      selector,
      expected: `${name} = ${expected}`,
      actual: await locator.getAttribute(name),
      note,
    });
    throw error;
  }
}

async function expectContainsTextWithFailure(page, testInfo, selector, expected, label, note = '') {
  const locator = page.locator(selector).first();
  try {
    await expect(locator).toContainText(expected);
  } catch (error) {
    await captureFailureSnapshot(page, testInfo, label, {
      selector,
      expected: `contains text "${expected}"`,
      actual: (((await locator.textContent()) || '').trim().replace(/\s+/g, ' ').slice(0, 260)),
      note,
    });
    throw error;
  }
}

function formatCompactTreeDueLabel(isoDate) {
  if (!isoDate) return '';
  const parsed = new Date(`${String(isoDate).slice(0, 10)}T00:00:00`);
  if (Number.isNaN(parsed.getTime())) return String(isoDate);
  return parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

async function expectPrereqHoverCard(page, triggerSelector, expectedTitle) {
  await page.locator(triggerSelector).first().hover();
  const hoverCard = page.locator('#prereq-hover-card');
  await expect(hoverCard).toBeVisible();
  await expect(hoverCard).toContainText('Prerequisites');
  if (expectedTitle) {
    await expect(hoverCard).toContainText(expectedTitle);
  }
}

async function installTaskFetchRecorder(page, taskId) {
  await page.evaluate((targetTaskId) => {
    const needle = `/api/tasks/${targetTaskId}`;
    window.__prereqTaskFetchRecorder = { needle, urls: [] };
    if (!window.__prereqTaskFetchRecorderOriginalFetch) {
      window.__prereqTaskFetchRecorderOriginalFetch = window.fetch.bind(window);
      window.fetch = function patchedPrereqTaskFetch(input, init) {
        const url = typeof input === 'string' ? input : ((input && input.url) || '');
        if (String(url).indexOf(window.__prereqTaskFetchRecorder.needle) >= 0) {
          window.__prereqTaskFetchRecorder.urls.push({
            url: String(url),
            method: String((init && init.method) || (input && input.method) || 'GET').toUpperCase(),
          });
        }
        return window.__prereqTaskFetchRecorderOriginalFetch(input, init);
      };
    }
  }, String(taskId));
}

async function expectNoRecordedTaskFetches(page) {
  const recorded = await page.evaluate(() => (window.__prereqTaskFetchRecorder && window.__prereqTaskFetchRecorder.urls) || []);
  expect(recorded).toEqual([]);
}

async function openPollDialogFromTree(page, taskId) {
  const trigger = page.locator(`[data-task-row-id="${taskId}"] [data-task-poll-trigger="${taskId}"]`).first();
  await expect(trigger).toHaveCount(1);
  await trigger.scrollIntoViewIfNeeded();
  await trigger.click();
  await expect(page.locator('#poll-response-dialog')).toBeVisible();
}

async function submitPollResponse(page, optionId) {
  const option = page.locator(`#poll-response-options [data-poll-response-option="${optionId}"]`).first();
  await expect(option).toHaveCount(1);
  await option.click();
  await page.locator('#poll-response-save').click();
  await expect(page.locator('#poll-response-dialog')).toBeHidden();
}

test.describe('dashboard and realtime flows', () => {
  test('dashboard stays on dashboard after refresh', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['dashboard', 'routing', 'refresh']);
    const state = await fetchSeedState(request);
    await page.goto('/login');
    await steps.step('Open the app login page.', page);
    await login(page, state.owner.email, state.owner.password);
    await page.waitForURL('**/dashboard');
    await steps.step('Sign in as owner@example.com with password123 and wait for the dashboard to load.', page);
    await page.reload();
    await page.waitForURL('**/dashboard');
    await expect(page.locator('.dashboard-home-title')).toContainText('Owner');
    await steps.step('Refresh the page and verify the URL stays on /dashboard with the Owner greeting visible.', page);
  });

  test('typing @ in a task chat suggests project members even when the task has no assignee', async ({ page, request }) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    const task = await createTask(page, { project_id: state.project.id, title: 'Shared discussion', assignee_mode: 'none' });
    await page.goto('/tree/project/' + state.project.id);
    await page.locator(`[data-task-row-id="${task.id}"] [data-open-discussion]`).first().click();
    const input = page.locator('#discussion-input');
    await input.click();
    await input.pressSequentially('@');
    const menu = page.getByRole('menu', { name: 'Person mentions' });
    const member = menu.getByRole('menuitem').filter({ hasText: state.member.email });
    await expect(member).toBeVisible();
    await input.pressSequentially(state.member.email.split('@')[0]);
    await member.click();
    await expect(input).toHaveValue(`@{${state.member.email}}`);
    await expect(menu).toBeHidden();
  });

  test('chat figure appears inline, survives reload and can be opened at full size', async ({ page, request }) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    await page.goto('/tree/project/' + state.project.id);
    const openDiscussion = page.locator(`[data-task-row-id="${state.task.id}"] [data-open-discussion]`).first();
    await openDiscussion.click();
    const file = { name: 'plot.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAQCAIAAAD4YuoOAAAAHklEQVR4nGP8z0BbwERj80ctGLVg1IJRC0YtoAoAAHBbAR/iw2C0AAAAAElFTkSuQmCC', 'base64') };
    const tray = page.getByRole('list', { name: 'Attached images' });
    const attach = page.getByRole('button', { name: 'Attach figures' });
    const emoji = page.locator('#discussion-emoji-trigger');
    expect((await attach.boundingBox()).height).toBe((await emoji.boundingBox()).height);
    const picker = page.locator('[data-figure-file]');
    await picker.setInputFiles([file, { ...file, name: 'remove.png' }]);
    await picker.setInputFiles({ ...file, name: 'keep.png' });
    await expect(tray.getByRole('img')).toHaveCount(3);
    await tray.getByRole('button', { name: 'Remove remove.png' }).click();
    await expect(tray.getByRole('img')).toHaveCount(2);
    await expect(tray.getByRole('img', { name: 'keep.png' })).toBeVisible();
    await page.locator('#discussion-input').click();
    await page.locator('#discussion-input').fill('Test plot');
    await page.locator('#discussion-send').click();
    const message = page.locator('#discussion-list .discussion-comment').filter({ hasText: 'Test plot' });
    await expect(message.locator('.chat-figure img')).toHaveCount(2);
    await expect(tray).toBeHidden();
    await expect(message.locator('.chat-figure img').first()).toHaveJSProperty('naturalWidth', 32);
    await page.reload();
    await openDiscussion.click();
    await expect(message.locator('.chat-figure img').last()).toHaveJSProperty('naturalHeight', 16);
    const response = await page.request.get(await message.locator('.chat-figure').last().getAttribute('href'));
    expect(response.headers()['content-type']).toBe('image/webp');
    await page.locator('#discussion-input').evaluate((input, base64) => {
      const data = new DataTransfer();
      const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
      data.items.add(new File([bytes], 'screenshot.png', { type: 'image/png' }));
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true }));
    }, file.buffer.toString('base64'));
    await expect(tray.getByRole('img', { name: 'screenshot.png' })).toBeVisible();
    await page.locator('#discussion-send').click();
    await expect(page.locator('#discussion-list .chat-figure')).toHaveCount(3);
  });

  test('deleting a division preserves its projects in Other Projects', async ({ page, request }) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    expect((await page.request.post('/divisions', { form: { name: 'Archive & Review' } })).ok()).toBeTruthy();
    await page.goto('/tree/project/' + state.project.id);
    const division = page.locator('[data-tree-division-row]').filter({ hasText: 'Archive & Review' });
    const id = await division.getAttribute('data-tree-division-row');
    const project = page.locator('[data-tree-project-node="' + state.project.id + '"]');
    const projectRow = project.locator('[data-tree-project-row]');
    await projectRow.click({ button: 'right' });
    await page.locator('#context-menu [data-action="delete"]').click();
    const projectDialog = page.getByRole('dialog', { name: 'Delete project “Realtime Project”?' });
    await expect(projectDialog).toContainText('Its groups and tasks will also be deleted.');
    await projectDialog.getByRole('button', { name: 'Cancel' }).click();

    await projectRow.click({ button: 'right' });
    await page.locator('#context-menu [data-action="move"]').click();
    const moveDialog = page.getByRole('dialog', { name: 'Move project “Realtime Project”' });
    await moveDialog.getByLabel('Destination').selectOption(id);
    await moveDialog.getByRole('button', { name: 'Move project' }).click();
    await expect(project).toHaveAttribute('data-tree-division-id', id);
    await division.click({ button: 'right' });
    const deleteAction = page.locator('#context-menu [data-action="delete"]');
    await deleteAction.click();
    const confirmation = page.getByRole('dialog', { name: 'Delete division “Archive & Review”?' });
    await expect(confirmation).toContainText('Its projects will move to Other Projects.');
    await expect(confirmation.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(confirmation).toHaveCount(0);
    await expect(division).toBeVisible();
    await division.click({ button: 'right' });
    await deleteAction.click();
    await confirmation.getByRole('button', { name: 'Delete division' }).click();
    await expect(division).toHaveCount(0);
    await expect(project).toHaveAttribute('data-tree-division-id', 'none');
    await page.waitForLoadState('networkidle');
    await page.reload();
    await expect(division).toHaveCount(0);
    await expect(project).toHaveAttribute('data-tree-division-id', 'none');
  });

  test('project checkmark ignores explicit No assignee placeholders', async ({ page, request }) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    const response = await page.request.post('/projects', {
      form: { name: 'Project completion check' },
      maxRedirects: 0,
    });
    expect(response.status()).toBe(302);
    const projectId = new URL(response.headers().location, page.url()).searchParams.get('project_id');
    expect(projectId).toBeTruthy();
    const work = await createTask(page, {
      project_id: projectId, title: 'Assigned work', assignee_email: state.owner.email,
    });
    const placeholder = await createTask(page, { project_id: projectId, title: 'Placeholder' });
    await patchTask(page, work.id, { status: 'complete' });
    await page.goto(`/tree/project/${projectId}`);
    const icon = page.locator(`[data-tree-project-row="${projectId}"] [data-tree-project-complete-icon]`);
    await expect(icon).toBeHidden();

    await patchTask(page, placeholder.id, { assignee_mode: 'none' });
    await expect(icon).toBeVisible();
    await page.reload();
    await expect(icon).toBeVisible();
    await patchTask(page, work.id, { status: 'open' });
    await expect(icon).toBeHidden();
    await patchTask(page, work.id, { status: 'complete' });
    await expect(icon).toBeVisible();
    await patchTask(page, placeholder.id, { assignee_mode: 'default' });
    await expect(icon).toBeHidden();
  });

  test('problem task alerts resolve intentional gaps and urgent tasks lead Todo', async ({ page, request }) => {
    const state = await fetchSeedState(request);
    const tomorrow = isoDateWithOffset(1);
    await login(page, state.owner.email, state.owner.password);

    const urgentTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Urgent alert regression task',
      assignee_email: state.owner.email,
      due_mode: 'urgent',
    });
    const otherUrgentTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Other user urgent alert should stay hidden',
      assignee_email: state.member.email,
      due_mode: 'urgent',
    });
    const ownerPrereqTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Owner prerequisite makes urgent alert visible',
      assignee_email: state.owner.email,
      due_at: tomorrow,
      due_mode: 'date',
    });
    const dependentUrgentTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Urgent task depending on owner prerequisite',
      assignee_email: state.member.email,
      due_mode: 'urgent',
    });
    await createTaskPrerequisite(page, dependentUrgentTask.id, ownerPrereqTask.id);
    const missingDateTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Problem missing date regression task',
      assignee_email: state.owner.email,
      link: 'https://example.com/problem-context',
    });
    const missingAssigneeTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Problem missing assignee regression task',
      due_at: tomorrow,
      due_mode: 'date',
    });
    const assignableTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Problem inline assignment regression task',
      due_at: tomorrow,
      due_mode: 'date',
    });
    const noAssigneePickerTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'No assignee picker regression task',
      due_at: tomorrow,
      due_mode: 'date',
    });
    const dualGapTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Problem assignee then date regression task',
      due_mode: 'date',
    });
    const dualGapNoAssigneeTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Problem no-assignee then date regression task',
      due_mode: 'date',
    });
    const intentionalTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Intentional external milestone regression task',
      due_mode: 'low_priority',
      assignee_mode: 'none',
    });
    const githubTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'GitHub problem exclusion regression task',
    });
    const canvasTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Canvas problem exclusion regression task',
    });

    await page.goto('/dashboard');
    const alerts = page.locator('[data-alerts-menu]');
    await expect(alerts).toBeVisible();
    await expect(alerts.locator('.alerts-trigger > i')).toHaveClass(/fa-triangle-exclamation/);
    await alerts.locator('[data-notifications-trigger]').click();
    await expect(alerts.locator(`[data-alert-task-id="${urgentTask.id}"]`)).toContainText('Urgent alert regression task');
    await expect(alerts.locator(`[data-alert-task-id="${dependentUrgentTask.id}"]`)).toContainText('Urgent task depending on owner prerequisite');
    await expect(alerts.locator(`[data-alert-task-id="${dependentUrgentTask.id}"]`)).toContainText('Owner prerequisite makes urgent alert visible');
    await expect(alerts.locator(`[data-alert-task-id="${otherUrgentTask.id}"]`)).toHaveCount(0);
    await expect(alerts.locator('[data-alert-view="problems"]')).toContainText('Problem tasks');
    const alertMenuSpacing = await alerts.locator('[data-alerts-menu-content]').evaluate((menu) => {
      const rows = Array.from(menu.querySelectorAll('.alert-item'));
      return {
        rowHeights: rows.map((row) => Math.round(row.getBoundingClientRect().height)),
        firstPaddingTop: parseFloat(getComputedStyle(rows[0]).paddingTop),
      };
    });
    expect(alertMenuSpacing.rowHeights.every((height) => height >= 58)).toBe(true);
    expect(alertMenuSpacing.firstPaddingTop).toBeGreaterThanOrEqual(10);

    await alerts.locator(`[data-alert-task-id="${dependentUrgentTask.id}"]`).click();
    await page.waitForURL(`**/task/${dependentUrgentTask.id}`);
    await expect(page.locator(`#discussion-drawer.open #discussion-title`)).toContainText('Urgent task depending on owner prerequisite');
    await expect(page.locator(`[data-task-row-id="${dependentUrgentTask.id}"]`)).toBeVisible();
    await alerts.locator('[data-notifications-trigger]').click();
    await alerts.locator('[data-alert-view="problems"]').click();
    await page.waitForURL('**/problems');
    await page.evaluate(({ githubTaskId, canvasTaskId }) => {
      const githubTask = window.__dashboardTaskEntity(githubTaskId);
      githubTask.github_meta = { issue_url: 'https://github.com/example/repo/issues/1', item_type: 'issue' };
      const canvasTask = window.__dashboardTaskEntity(canvasTaskId);
      canvasTask.info = Object.assign({}, canvasTask.info || {}, {
        meta: Object.assign({}, (canvasTask.info && canvasTask.info.meta) || {}, {
          canvas: { assignment_id: 'canvas-regression' },
        }),
      });
      window.__renderProblemTasksFromStore();
      window.__refreshDashboardAlerts();
    }, { githubTaskId: githubTask.id, canvasTaskId: canvasTask.id });
    const missingDateRow = page.locator(`[data-problem-task-id="${missingDateTask.id}"]`);
    const missingAssigneeRow = page.locator(`[data-problem-task-id="${missingAssigneeTask.id}"]`);
    const assignableRow = page.locator(`[data-problem-task-id="${assignableTask.id}"]`);
    const noAssigneePickerRow = page.locator(`[data-problem-task-id="${noAssigneePickerTask.id}"]`);
    const dualGapRow = page.locator(`[data-problem-task-id="${dualGapTask.id}"]`);
    const dualGapNoAssigneeRow = page.locator(`[data-problem-task-id="${dualGapNoAssigneeTask.id}"]`);
    await expect(missingDateRow).toBeVisible();
    await expect(missingAssigneeRow).toBeVisible();
    await expect(assignableRow).toBeVisible();
    await expect(noAssigneePickerRow).toBeVisible();
    await expect(dualGapRow).toBeVisible();
    await expect(dualGapNoAssigneeRow).toBeVisible();
    await expect(page.locator(`[data-problem-task-id="${intentionalTask.id}"]`)).toHaveCount(0);
    await expect(page.locator(`[data-problem-task-id="${githubTask.id}"]`)).toHaveCount(0);
    await expect(page.locator(`[data-problem-task-id="${canvasTask.id}"]`)).toHaveCount(0);
    await expect(page.locator('[data-dashboard-view-target="problems"]')).toHaveCount(0);
    await expect(missingDateRow.locator('.problem-task-title-line .task-link-badge')).toHaveCount(1);
    await expect(missingDateRow.locator('.problem-avatar')).toHaveCount(1);
    await expect(missingAssigneeRow.locator('.due-input')).toHaveValue(tomorrow);
    await expect(missingDateRow.locator('.task-pill, .todo-item-controls')).toHaveCount(0);
    await expect(missingAssigneeRow.locator('.problem-task-assignees > :first-child')).toHaveClass(/problem-assign-action/);
    await expect(missingAssigneeRow.locator('[data-problem-no-assignee]')).toHaveText(/Mark as not assigned/);
    await expect(page.locator('.problems-header')).toHaveText(/The following tasks are missing an assignee or date designation\./);
    await expect(page.locator('.problems-header')).not.toContainText('Task hygiene');
    await noAssigneePickerRow.locator('.problem-task-title').click();
    await expect(page.locator('#discussion-drawer')).toHaveClass(/open/);
    const drawerStacking = await page.evaluate(() => {
      const header = document.querySelector('.problems-header');
      const drawer = document.querySelector('#discussion-drawer');
      const headerStyle = getComputedStyle(header);
      const drawerStyle = getComputedStyle(drawer);
      return {
        headerPosition: headerStyle.position,
        headerZIndex: headerStyle.zIndex,
        drawerPosition: drawerStyle.position,
        drawerZIndex: drawerStyle.zIndex,
      };
    });
    expect(drawerStacking).toEqual({
      headerPosition: 'static',
      headerZIndex: 'auto',
      drawerPosition: 'fixed',
      drawerZIndex: '120',
    });
    await page.locator('[data-drawer-tab="settings"]').click();
    await expect(page.locator('#task-settings-no-assignee')).toHaveCount(0);
    const drawerAssigneeInput = page.locator('#task-settings-assignee');
    await drawerAssigneeInput.focus();
    const assignmentMenu = page.locator('.assign-suggest');
    await expect(assignmentMenu).toBeVisible();
    await expect(assignmentMenu.locator('button').nth(0)).toContainText('Assign me');
    await expect(assignmentMenu.locator('button').nth(1)).toContainText('Project members');
    const noAssigneeOption = assignmentMenu.locator('.assign-suggest-no-assignee');
    await expect(noAssigneeOption).toContainText('No assignee');
    await expect(noAssigneeOption.locator('.assign-suggest-avatar')).toHaveClass(/is-no-assignee/);
    await noAssigneeOption.click();
    await expect(noAssigneePickerRow).toHaveCount(0);
    const noAssigneePickerMode = await page.evaluate(async (taskId) => {
      const response = await fetch(`/api/tasks/${taskId}`, { credentials: 'same-origin' });
      const task = await response.json();
      return task.assignee_mode;
    }, noAssigneePickerTask.id);
    expect(noAssigneePickerMode).toBe('none');
    await page.locator('#discussion-close').click();
    await expect(page.locator('#discussion-drawer')).not.toHaveClass(/open/);
    await expect(missingDateRow.locator('.problem-task-date-actions > :first-child')).toHaveAttribute('data-problem-due', String(missingDateTask.id));
    await expect(missingDateRow.locator('.problem-task-date-actions > :last-child')).toHaveText(/Mark as low priority/);
    await expect(missingDateRow.locator('[data-problem-due] .due-summary-label')).toBeHidden();
    await expect(missingDateRow.locator('[data-problem-low-priority]')).toHaveClass(/problem-mark-button/);
    await expect(missingAssigneeRow.locator('[data-problem-no-assignee]')).toHaveClass(/problem-mark-button/);
    await expect(missingDateRow.locator('[data-problem-due] .due-summary')).toHaveClass(/problem-primary-control/);
    await expect(missingAssigneeRow.locator('.problem-assign-add')).toHaveClass(/problem-primary-control/);
    const remediationAlignment = await missingDateRow.evaluate((row) => {
      const assignees = row.querySelector('.problem-task-assignees').getBoundingClientRect();
      const dates = row.querySelector('.problem-task-date-actions').getBoundingClientRect();
      const lowPriority = row.querySelector('[data-problem-low-priority]').getBoundingClientRect();
      const calendar = row.querySelector('[data-problem-due] .due-summary').getBoundingClientRect();
      const card = row.getBoundingClientRect();
      return {
        sameLine: Math.abs((assignees.top + assignees.bottom) / 2 - (dates.top + dates.bottom) / 2) < 3,
        ordered: assignees.left < dates.left,
        rightGap: Math.round(card.right - dates.right),
        lowPriorityWidth: Math.round(lowPriority.width),
        lowPriorityHeight: Math.round(lowPriority.height),
        calendarWidth: Math.round(calendar.width),
        calendarHeight: Math.round(calendar.height),
        controlHeights: Array.from(row.querySelectorAll('.problem-task-remediation button')).map((button) => Math.round(button.getBoundingClientRect().height)),
        listGap: getComputedStyle(row.parentElement).gap,
        rowRadius: parseFloat(getComputedStyle(row).borderRadius),
        categoryColor: row.style.getPropertyValue('--problem-color'),
      };
    });
    expect(remediationAlignment.sameLine).toBe(true);
    expect(remediationAlignment.ordered).toBe(true);
    expect(remediationAlignment.rightGap).toBeLessThanOrEqual(14);
    expect(remediationAlignment.lowPriorityWidth).toBeGreaterThanOrEqual(145);
    expect(remediationAlignment.lowPriorityHeight).toBe(24);
    expect(remediationAlignment.calendarWidth).toBe(24);
    expect(remediationAlignment.calendarHeight).toBe(24);
    expect(remediationAlignment.controlHeights).toEqual([24, 24]);
    expect(remediationAlignment.listGap).toBe('0px');
    expect(remediationAlignment.rowRadius).toBe(0);
    expect(remediationAlignment.categoryColor).not.toBe('');
    const assigneeControlSizes = await missingAssigneeRow.locator('.problem-task-remediation').evaluate((remediation) => {
      return Array.from(remediation.querySelectorAll('button')).map((button) => {
        const bounds = button.getBoundingClientRect();
        return { width: Math.round(bounds.width), height: Math.round(bounds.height) };
      });
    });
    expect(assigneeControlSizes.map(({ height }) => height)).toEqual([24, 24, 24]);
    expect(assigneeControlSizes[0]).toEqual({ width: 24, height: 24 });
    const desktopViewport = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileProblemLayout = await missingAssigneeRow.evaluate((row) => {
      const remediation = row.querySelector('.problem-task-remediation');
      return {
        rowOverflow: row.scrollWidth > row.clientWidth,
        remediationOverflow: remediation.scrollWidth > remediation.clientWidth,
        controlHeights: Array.from(remediation.querySelectorAll('button')).map((button) => Math.round(button.getBoundingClientRect().height)),
      };
    });
    expect(mobileProblemLayout).toEqual({
      rowOverflow: false,
      remediationOverflow: false,
      controlHeights: [24, 24, 24],
    });
    await page.setViewportSize(desktopViewport);

    await assignableRow.locator('.problem-assign-add').click();
    const assignInput = assignableRow.locator('[data-assign-input]');
    await expect(assignInput).toBeVisible();
    await page.locator('.problems-header').click();
    const restoredAssignButton = assignableRow.locator('.problem-assign-add');
    await expect(restoredAssignButton).toBeVisible();
    await expect(restoredAssignButton).toHaveClass(/problem-primary-control/);
    await expect(restoredAssignButton.locator('.fa-plus')).toHaveCount(1);
    await expect(restoredAssignButton).toHaveAttribute('aria-label', 'Add assignee');
    await restoredAssignButton.click();
    await expect(assignInput).toBeVisible();
    await assignInput.fill(state.owner.email);
    await assignInput.press('Enter');
    await expect(assignableRow).toHaveCount(0);

    await dualGapRow.locator('.problem-assign-add').click();
    const dualGapAssignInput = dualGapRow.locator('[data-assign-input]');
    await dualGapAssignInput.fill(state.owner.email);
    await dualGapAssignInput.press('Enter');
    await expect(dualGapRow).toBeVisible();
    await expect(dualGapRow.locator('.problem-avatar')).toHaveCount(1);
    await expect(dualGapRow.locator('[data-problem-low-priority]')).toBeVisible();
    await expect(dualGapRow.locator('[data-problem-no-assignee]')).toHaveCount(0);

    const noAssigneePatchPromise = page.waitForResponse((response) => (
      response.request().method() === 'PATCH'
      && response.url().endsWith(`/api/tasks/${dualGapNoAssigneeTask.id}`)
    ));
    await dualGapNoAssigneeRow.locator('[data-problem-no-assignee]').click();
    const noAssigneePatch = await noAssigneePatchPromise;
    expect(noAssigneePatch.ok()).toBeTruthy();
    const noAssigneePayload = await noAssigneePatch.json();
    expect({
      assigneeMode: noAssigneePayload.assignee_mode,
      dueMode: noAssigneePayload.due_mode,
      dueAt: noAssigneePayload.due_at,
    }).toEqual({ assigneeMode: 'none', dueMode: 'date', dueAt: null });
    await expect.poll(() => page.evaluate((taskId) => {
      const task = window.__dashboardTaskEntity(taskId);
      return task ? task.assignee_mode : null;
    }, dualGapNoAssigneeTask.id)).toBe('none');
    await expect(dualGapNoAssigneeRow).toBeVisible();
    await expect(dualGapNoAssigneeRow.locator('[data-problem-no-assignee]')).toHaveCount(0);
    await expect(dualGapNoAssigneeRow.locator('[data-problem-assignee-intent="none"]')).toHaveText(/No assignee/);
    await expect(dualGapNoAssigneeRow.locator('[data-problem-low-priority]')).toBeVisible();
    await expect(dualGapNoAssigneeRow.locator('[data-problem-due]')).toBeVisible();
    await dualGapNoAssigneeRow.locator('[data-problem-due] .due-summary').click();
    const dueModeMenu = page.locator('.due-mode-menu');
    await expect(dueModeMenu).toBeVisible();
    const dueModeButtons = dueModeMenu.locator('[data-due-mode-action]');
    await expect(dueModeButtons).toHaveCount(6);
    for (const label of ['No date', 'Urgent', 'ASAP', 'Date', 'Relative date', 'Low priority']) {
      await expect(dueModeMenu.getByRole('button', { name: label, exact: true })).toBeVisible();
    }
    await expect(dueModeMenu.getByRole('button', { name: 'Date', exact: true })).toHaveAttribute('aria-pressed', 'true');
    expect(await dueModeButtons.allTextContents()).toEqual(['', '', '', '', '', '']);
    const dueModePalette = await dueModeButtons.evaluateAll((buttons) => buttons.map((button) => {
      const style = getComputedStyle(button);
      return {
        mode: button.getAttribute('data-due-mode-action'),
        color: style.color,
        borderColor: style.borderColor,
        backgroundColor: style.backgroundColor,
        boxShadow: style.boxShadow,
      };
    }));
    expect(new Set(dueModePalette.map((item) => item.color)).size).toBe(6);
    expect(new Set(dueModePalette.map((item) => item.borderColor)).size).toBe(6);
    const activeDateMode = dueModePalette.find((item) => item.mode === 'date');
    expect(activeDateMode.backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
    expect(activeDateMode.boxShadow).not.toBe('none');
    const dueModeLayout = await dueModeMenu.locator('.due-mode-actions').evaluate((actions) => ({
      overflows: actions.scrollWidth > actions.clientWidth,
      tops: Array.from(actions.querySelectorAll('button')).map((button) => Math.round(button.getBoundingClientRect().top)),
    }));
    expect(dueModeLayout.overflows).toBe(false);
    expect(new Set(dueModeLayout.tops).size).toBe(1);
    await page.locator('.problems-header').click();
    await expect(dueModeMenu).toHaveCount(0);

    await missingDateRow.locator('[data-problem-low-priority]').click();
    await expect(missingDateRow).toHaveCount(0);
    await missingAssigneeRow.locator('[data-problem-no-assignee]').click();
    await expect(missingAssigneeRow).toHaveCount(0);

    await page.goto('/todo');
    await page.waitForURL('**/todo');
    await expect(page.locator('.todo-board')).toHaveAttribute('data-todo-board-ready', '1');
    const urgentGroup = page.locator('.todo-date-group').first();
    const urgentRow = urgentGroup.locator(`.todo-item[data-task-id="${urgentTask.id}"]`);
    await expect(urgentGroup).toHaveAttribute('data-todo-date-key', 'urgent');
    await expect(urgentRow).toBeVisible();
    await expect(urgentRow).toHaveAttribute('data-due-mode', 'urgent');
    await expect(urgentGroup.locator('.todo-urgent-heading-title')).toContainText('Urgent');
    await expect(urgentGroup.locator('.todo-urgent-heading-title > i')).toHaveClass(/fa-triangle-exclamation/);
    await expect(urgentGroup.locator('.todo-urgent-heading-badge')).toHaveCount(0);
    const urgentVisuals = await urgentRow.evaluate((row) => {
      const group = row.closest('.todo-date-group');
      const groupStyle = getComputedStyle(group);
      const rowStyle = getComputedStyle(row);
      const titleStyle = getComputedStyle(row.querySelector('.todo-item-title'));
      return {
        groupBorder: parseFloat(groupStyle.borderTopWidth),
        groupBackground: groupStyle.backgroundImage,
        groupShadow: groupStyle.boxShadow,
        rowRail: parseFloat(rowStyle.borderLeftWidth),
        rowBackground: rowStyle.backgroundImage,
        rowShadow: rowStyle.boxShadow,
        titleWeight: Number(titleStyle.fontWeight),
      };
    });
    expect(urgentVisuals.groupBorder).toBeGreaterThanOrEqual(2);
    expect(urgentVisuals.groupBackground).not.toBe('none');
    expect(urgentVisuals.groupShadow).not.toBe('none');
    expect(urgentVisuals.rowRail).toBeGreaterThanOrEqual(5);
    expect(urgentVisuals.rowBackground).not.toBe('none');
    expect(urgentVisuals.rowShadow).not.toBe('none');
    expect(urgentVisuals.titleWeight).toBeGreaterThanOrEqual(800);

    const completedUrgentTodoVisuals = await urgentRow.evaluate((row) => {
      row.setAttribute('data-status-state', 'complete');
      const rowStyle = getComputedStyle(row);
      const titleStyle = getComputedStyle(row.querySelector('.todo-item-title'));
      const visuals = {
        rail: parseFloat(rowStyle.borderLeftWidth),
        background: rowStyle.backgroundImage,
        titleWeight: Number(titleStyle.fontWeight),
      };
      row.setAttribute('data-status-state', 'open');
      return visuals;
    });
    expect(completedUrgentTodoVisuals.rail).toBeLessThan(5);
    expect(completedUrgentTodoVisuals.background).toBe('none');
    expect(completedUrgentTodoVisuals.titleWeight).toBeLessThan(800);

    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, urgentTask.id);
    const urgentTreeRow = page.locator(`[data-task-row-id="${urgentTask.id}"]`);
    await expect(urgentTreeRow).toBeVisible();
    await expect(urgentTreeRow).toHaveAttribute('data-due-mode', 'urgent');
    const urgentTreeVisuals = await urgentTreeRow.evaluate((row) => {
      const cells = row.querySelectorAll('td');
      const rowStyle = getComputedStyle(row);
      const firstCellStyle = getComputedStyle(cells[0]);
      const taskCellStyle = getComputedStyle(cells[1]);
      const titleStyle = getComputedStyle(row.querySelector('.editable[data-field="title"], .github-task-link'));
      const dueStyle = getComputedStyle(row.querySelector('.due-summary'));
      return {
        rowBackground: rowStyle.backgroundImage,
        rowRail: parseFloat(rowStyle.borderLeftWidth),
        firstCellRail: firstCellStyle.boxShadow,
        taskBackground: taskCellStyle.backgroundImage,
        titleWeight: Number(titleStyle.fontWeight),
        dueBorder: parseFloat(dueStyle.borderTopWidth),
      };
    });
    expect(urgentTreeVisuals.firstCellRail).not.toBe('none');
    expect(urgentTreeVisuals.rowBackground).not.toBe('none');
    expect(urgentTreeVisuals.taskBackground).toBe('none');
    expect(urgentTreeVisuals.titleWeight).toBeGreaterThanOrEqual(800);
    expect(urgentTreeVisuals.dueBorder).toBeGreaterThanOrEqual(1);

    await page.setViewportSize({ width: 390, height: 844 });
    const mobileUrgentTreeVisuals = await urgentTreeRow.evaluate((row) => {
      const style = getComputedStyle(row);
      return {
        rail: parseFloat(style.borderLeftWidth),
        background: style.backgroundImage,
        shadow: style.boxShadow,
      };
    });
    expect(mobileUrgentTreeVisuals.rail).toBeGreaterThanOrEqual(5);
    expect(mobileUrgentTreeVisuals.background).not.toBe('none');
    expect(mobileUrgentTreeVisuals.shadow).not.toBe('none');

    await page.setViewportSize(desktopViewport);
    await patchTask(page, urgentTask.id, { status: 'complete' });
    await expect(urgentTreeRow).toHaveAttribute('data-due-mode', 'urgent');
    await expect(urgentTreeRow).toHaveAttribute('data-status-state', 'complete');
    const completedUrgentVisuals = await urgentTreeRow.evaluate((row) => {
      const cells = row.querySelectorAll('td');
      const rowStyle = getComputedStyle(row);
      const firstCellStyle = getComputedStyle(cells[0]);
      const taskCellStyle = getComputedStyle(cells[1]);
      const titleStyle = getComputedStyle(row.querySelector('.editable[data-field="title"], .github-task-link'));
      return {
        rowBackground: rowStyle.backgroundImage,
        firstCellRail: firstCellStyle.boxShadow,
        taskCellBackground: taskCellStyle.backgroundColor,
        titleWeight: Number(titleStyle.fontWeight),
      };
    });
    expect(completedUrgentVisuals.rowBackground).toBe('none');
    expect(completedUrgentVisuals.firstCellRail).toBe('none');
    expect(completedUrgentVisuals.taskCellBackground).not.toBe('rgba(0, 0, 0, 0)');
    expect(completedUrgentVisuals.titleWeight).toBeLessThan(800);
  });

  test('dashboard action items remove a completed task without refresh', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['dashboard', 'action-items', 'status', 'regression']);
    const state = await fetchSeedState(request);
    const today = isoDateWithOffset(0);

    await login(page, state.owner.email, state.owner.password);
    await patchTask(page, state.task.id, { due_at: today, due_mode: 'date', status: 'open' });
    await page.goto('/dashboard');

    const actionList = page.locator('.dashboard-action-list');
    const taskTitle = page.locator('.dashboard-action-title', { hasText: 'Realtime Task' });

    await expect(actionList).toContainText('Realtime Task');
    await steps.step(`Open /dashboard with Realtime Task due ${today} so it appears in Action Items.`, page);

    await patchTask(page, state.task.id, { status: 'complete' });
    await steps.step('Mark Realtime Task complete while staying on the dashboard.', page);

    await expect(taskTitle).toHaveCount(0);
    await steps.step('Verify the completed task disappears from Action Items without a refresh.', page);
  });

  test('dashboard action items remove a per-user completed task without refresh', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['dashboard', 'action-items', 'multi-status', 'regression']);
    const state = await fetchSeedState(request);
    const today = isoDateWithOffset(0);

    await login(page, state.owner.email, state.owner.password);
    await patchTask(page, state.task.id, { due_at: today, due_mode: 'date', status_mode: 'multi' });
    await page.goto('/dashboard');

    const actionList = page.locator('.dashboard-action-list');
    const taskTitle = page.locator('.dashboard-action-title', { hasText: 'Realtime Task' });

    await expect(actionList).toContainText('Realtime Task');
    await steps.step(`Open /dashboard with Realtime Task in multi-status mode due ${today} so it appears in Action Items.`, page);

    await patchTask(page, state.task.id, { user_status: 'complete', status_user_id: state.owner.id });
    await steps.step('Mark only the owner status complete while staying on the dashboard.', page);

    await expect(taskTitle).toHaveCount(0);
    await steps.step('Verify the task disappears from Action Items when the viewer-specific status becomes complete.', page);
  });

  test('stale drawer status-mode save does not reopen a completed per-user task', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['dashboard', 'status', 'multi-status', 'regression']);
    const state = await fetchSeedState(request);
    const today = isoDateWithOffset(0);

    await login(page, state.owner.email, state.owner.password);
    const task = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Stale Mode Completed Task',
      assignee_email: state.owner.email,
      due_at: today,
      due_mode: 'date',
    });
    await patchTask(page, task.id, { status: 'open', status_mode: 'multi' });
    await patchTask(page, task.id, { user_status: 'complete', status_user_id: state.owner.id });
    await steps.step('Create an owner-assigned multi-status task and mark the owner status complete.', page);

    await patchTask(page, task.id, {
      title: 'Stale Mode Completed Task',
      due_at: today,
      due_mode: 'date',
      start_date: '',
      status_mode: 'single',
      description: '',
      description_format: 'plain',
    });
    await steps.step('Replay the stale full drawer save that used to arrive after completion with only status_mode=single.', page);

    await expect.poll(async () => {
      const freshTask = await fetchTaskViaApi(page, task.id);
      return {
        mode: String(freshTask.status_mode || '').toLowerCase(),
        status: String(freshTask.status || '').toLowerCase(),
        state: String((freshTask.status_meta && freshTask.status_meta.task_status_state) || '').toLowerCase(),
      };
    }).toEqual({ mode: 'single', status: 'complete', state: 'complete' });
    await steps.step('Verify the stale status-mode save preserves the completed state instead of reopening the task.', page);
  });

  test('dashboard action items remove a 100 percent progress task without refresh', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['dashboard', 'action-items', 'percent-status', 'regression']);
    const state = await fetchSeedState(request);
    const today = isoDateWithOffset(0);

    await login(page, state.owner.email, state.owner.password);
    await patchTask(page, state.task.id, { due_at: today, due_mode: 'date', status_mode: 'percent', status_percentage: 25 });
    await page.goto('/dashboard');

    const actionList = page.locator('.dashboard-action-list');
    const taskTitle = page.locator('.dashboard-action-title', { hasText: 'Realtime Task' });

    await expect(actionList).toContainText('Realtime Task');
    await steps.step(`Open /dashboard with Realtime Task at 25% progress due ${today} so it appears in Action Items.`, page);

    await patchTask(page, state.task.id, { status_mode: 'percent', status_percentage: 100 });
    await steps.step('Update the same task to 100% progress while staying on the dashboard.', page);

    await expect(taskTitle).toHaveCount(0);
    await steps.step('Verify the task disappears from Action Items when progress reaches 100% without a refresh.', page);
  });

  test('dashboard action items remove a converted collaborator task without refresh', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['dashboard', 'action-items', 'converted-collaborator', 'regression']);
    const state = await fetchSeedState(request);
    const today = isoDateWithOffset(0);
    const conversion = await convertCollaborator(request);
    const convertedUser = conversion.user;

    const convertedContext = await browser.newContext();
    const convertedPage = await convertedContext.newPage();

    await login(convertedPage, convertedUser.email, convertedUser.password);
    await patchTask(convertedPage, state.collaborator_dated_task.id, { due_at: today, due_mode: 'date', status: 'open' });
    await convertedPage.goto('/dashboard');

    const actionList = convertedPage.locator('.dashboard-action-list');
    const taskTitle = convertedPage.locator('.dashboard-action-title', { hasText: 'Email Collaborator Due Soon' });

    await expect(actionList).toContainText('Email Collaborator Due Soon');
    await steps.step(`Open /dashboard as the converted collaborator with Email Collaborator Due Soon due ${today} so it appears in Action Items.`, convertedPage);

    await patchTask(convertedPage, state.collaborator_dated_task.id, { status: 'complete' });
    await steps.step('Mark the converted collaborator task complete while staying on the dashboard.', convertedPage);

    await expect(taskTitle).toHaveCount(0);
    await steps.step('Verify the converted collaborator dashboard removes the completed task from Action Items without a refresh.', convertedPage);

    await convertedContext.close();
  });

  test('quick task add creates and selects the self direct project for a user without one', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['dashboard', 'quick-add', 'direct-project', 'regression']);
    const state = await fetchSeedState(request);

    await login(page, state.owner.email, state.owner.password);
    await page.goto('/dashboard');

    const before = await fetchDirectProjects(page);
    const beforeResults = Array.isArray(before.results) ? before.results : [];
    expect(beforeResults.some((project) => (project.display_name || project.name) === 'Owner')).toBeFalsy();
    await steps.step('Verify the owner starts without a self direct project in the direct-project API results.', page);

    await page.locator('#dashboard-quick-task-fab').click();
    await expect(page.locator('#quick-task-modal')).toBeVisible();
    await expect(page.locator('#quick-task-project-title')).toHaveText('Owner');
    await expect(page.locator('#quick-task-assignee')).toHaveValue(state.owner.email);
    await expect(page.locator('#quick-task-date')).toHaveAttribute('data-due-mode', 'asap');
    await expect(page.locator('[data-quick-task-due-mode="asap"]')).toHaveClass(/is-active/);
    await expect(page.locator('[data-quick-task-due-mode="asap"]')).toHaveAttribute('aria-pressed', 'true');
    await steps.step('Open quick task add and confirm it selects the self direct project with the owner as default assignee.', page);

    const after = await fetchDirectProjects(page);
    const afterResults = Array.isArray(after.results) ? after.results : [];
    expect(afterResults.some((project) => (project.display_name || project.name) === 'Owner')).toBeTruthy();
    expect(afterResults).toHaveLength(beforeResults.length + 1);
    await steps.step('Verify opening quick task add created the self direct project for the owner.', page);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => page.locator('#quick-task-modal .quick-task-modal-panel').evaluate((panel) => {
      const rect = panel.getBoundingClientRect();
      return rect.left >= 9 && rect.top >= 9 && rect.right <= window.innerWidth - 9
        && rect.bottom <= window.innerHeight - 9 && rect.height >= window.innerHeight - 22;
    })).toBe(true);
    await steps.step('Verify Quick Task Add becomes a padded full-screen panel on mobile.', page);

    await page.locator('#quick-task-title').fill('Quick add toast target');
    await page.locator('#quick-task-submit').click();
    const toast = page.locator('.action-toast').filter({ hasText: 'Quick add toast target' }).first();
    await expect(toast.locator('.action-toast-title')).toContainText('Task added');
    await expect(page.locator('#quick-task-modal')).toBeHidden();
    await steps.step('Create a quick task and verify the task-added toast appears.', page);

    await toast.click();
    await page.waitForURL(/\/task\/\d+/);
    await expect(page.locator('#discussion-drawer.open #discussion-title')).toContainText('Quick add toast target');
    await steps.step('Click the task-added toast and verify it opens the new task drawer.', page);
  });

  test('dashboard action item drawer can delete a task and close without refresh', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['dashboard', 'action-items', 'delete', 'regression']);
    const state = await fetchSeedState(request);
    const today = isoDateWithOffset(0);

    await login(page, state.owner.email, state.owner.password);
    await patchTask(page, state.task.id, { due_at: today, due_mode: 'date', status: 'open' });
    await page.goto('/dashboard');

    const taskTitle = page.locator('.dashboard-action-title', { hasText: 'Realtime Task' });
    await expect(taskTitle).toHaveCount(1);
    await steps.step(`Open /dashboard with Realtime Task due ${today} so it appears in Action Items.`, page);

    await taskTitle.click();
    await expect(page.locator('#discussion-drawer')).toHaveClass(/open/);
    await steps.step('Open the task drawer from the dashboard Action Items title.', page);

    await page.locator('#task-settings-delete').click();
    await expect(page.locator('#discussion-drawer')).not.toHaveClass(/open/);
    await expect(page.locator('.dashboard-action-title', { hasText: 'Realtime Task' })).toHaveCount(0);
    await steps.step('Delete the task from the drawer and verify the drawer closes and the task disappears without a refresh.', page);
  });

  test('dashboard delete toast can undo a task delete', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['dashboard', 'action-items', 'delete', 'toast', 'undo']);
    const state = await fetchSeedState(request);
    const today = isoDateWithOffset(0);

    await login(page, state.owner.email, state.owner.password);
    await patchTask(page, state.task.id, { due_at: today, due_mode: 'date', status: 'open' });
    await page.goto('/dashboard');

    await page.locator('.dashboard-action-title', { hasText: 'Realtime Task' }).click();
    await expect(page.locator('#discussion-drawer')).toHaveClass(/open/);
    await page.locator('#task-settings-delete').click();
    await expect(page.locator('.action-toast-title', { hasText: 'Task deleted' })).toHaveCount(1);
    await expect(page.locator('.dashboard-action-title', { hasText: 'Realtime Task' })).toHaveCount(0);
    await steps.step('Delete Realtime Task from the dashboard drawer and verify the undo toast appears while the task disappears locally.', page);

    await page.locator('.action-toast').filter({ hasText: 'Realtime Task' }).locator('button', { hasText: 'Undo' }).click();
    await expect(page.locator('.dashboard-action-title', { hasText: 'Realtime Task' })).toHaveCount(1);
    await steps.step('Click Undo on the delete toast and verify the task returns to the dashboard Action Items list.', page);
  });

  test('dashboard delete toast dismiss commits the delete', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['dashboard', 'action-items', 'delete', 'toast', 'dismiss']);
    const state = await fetchSeedState(request);
    const today = isoDateWithOffset(0);

    await login(page, state.owner.email, state.owner.password);
    await patchTask(page, state.task.id, { due_at: today, due_mode: 'date', status: 'open' });
    await page.goto('/dashboard');

    await page.locator('.dashboard-action-title', { hasText: 'Realtime Task' }).click();
    await page.locator('#task-settings-delete').click();
    const toast = page.locator('.action-toast').filter({ hasText: 'Realtime Task' }).first();
    await expect(toast).toBeVisible();
    await toast.locator('button', { hasText: 'Dismiss' }).click();
    await expect(page.locator('.dashboard-action-title', { hasText: 'Realtime Task' })).toHaveCount(0);
    await page.reload();
    await expect(page.locator('.dashboard-action-title', { hasText: 'Realtime Task' })).toHaveCount(0);
    await steps.step('Dismiss the delete toast and verify the task remains deleted after a reload.', page);
  });

  test('dashboard completion toast can undo marking a task complete', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['dashboard', 'action-items', 'complete', 'toast', 'undo']);
    const state = await fetchSeedState(request);
    const today = isoDateWithOffset(0);

    await login(page, state.owner.email, state.owner.password);
    await patchTask(page, state.task.id, { due_at: today, due_mode: 'date', status: 'open', status_mode: 'single' });
    await page.goto('/dashboard');

    await page.locator('.dashboard-action-title', { hasText: 'Realtime Task' }).click();
    await expect(page.locator('#discussion-drawer')).toHaveClass(/open/);
    await page.locator('#task-settings-status').click();
    await expect(page.locator('#status-menu')).toBeVisible();
    await page.locator('#status-menu [data-status-option="complete"]').click();
    await expect(page.locator('.action-toast-title', { hasText: 'Task completed' })).toHaveCount(1);
    await expect(page.locator('.dashboard-action-title', { hasText: 'Realtime Task' })).toHaveCount(0);
    await steps.step('Mark Realtime Task complete from the dashboard drawer and verify the completion toast appears while the action item disappears.', page);

    await page.locator('.action-toast').filter({ hasText: 'Realtime Task' }).locator('button', { hasText: 'Undo' }).click();
    await expect(page.locator('.dashboard-action-title', { hasText: 'Realtime Task' })).toHaveCount(1);
    await steps.step('Click Undo on the completion toast and verify the task returns to the dashboard Action Items list.', page);
  });

  test('dashboard delete undo restores action item order', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['dashboard', 'action-items', 'delete', 'toast', 'undo', 'order']);
    const state = await fetchSeedState(request);
    const today = isoDateWithOffset(0);

    await login(page, state.owner.email, state.owner.password);
    const firstTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Undo Order First',
      assignee_email: state.owner.email,
    });
    const secondTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Undo Order Second',
      assignee_email: state.owner.email,
    });
    await patchTask(page, firstTask.id, { due_at: today, due_mode: 'date', status: 'open' });
    await patchTask(page, secondTask.id, { due_at: today, due_mode: 'date', status: 'open' });
    await page.goto('/dashboard');

    const actionTitles = page.locator('.dashboard-action-title');
    await expect(actionTitles.filter({ hasText: 'Undo Order First' })).toHaveCount(1);
    await expect(actionTitles.filter({ hasText: 'Undo Order Second' })).toHaveCount(1);

    const beforeOrder = await actionTitles.evaluateAll((nodes) =>
      nodes.map((node) => (node.textContent || '').trim()).filter((value) => value === 'Undo Order First' || value === 'Undo Order Second')
    );
    expect(beforeOrder).toHaveLength(2);
    expect(new Set(beforeOrder)).toEqual(new Set(['Undo Order First', 'Undo Order Second']));

    await page.locator('.dashboard-action-title', { hasText: 'Undo Order First' }).click();
    await page.locator('#task-settings-delete').click();
    await page.locator('.action-toast').filter({ hasText: 'Undo Order First' }).locator('button', { hasText: 'Undo' }).click();

    const afterOrder = await actionTitles.evaluateAll((nodes) =>
      nodes.map((node) => (node.textContent || '').trim()).filter((value) => value === 'Undo Order First' || value === 'Undo Order Second')
    );
    expect(afterOrder).toEqual(beforeOrder);
    await steps.step('Delete the first of two adjacent action items, undo it, and verify the original ordering is preserved.', page);
  });

  test('dashboard delete propagates to another dashboard window without refresh', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['dashboard', 'socket', 'delete', 'toast']);
    const state = await fetchSeedState(request);
    const today = isoDateWithOffset(0);
    const ownerContextA = await browser.newContext();
    const ownerPageA = await ownerContextA.newPage();
    const ownerContextB = await browser.newContext();
    const ownerPageB = await ownerContextB.newPage();

    await login(ownerPageA, state.owner.email, state.owner.password);
    await login(ownerPageB, state.owner.email, state.owner.password);
    await patchTask(ownerPageA, state.task.id, { due_at: today, due_mode: 'date', status: 'open' });
    await ownerPageA.goto('/dashboard');
    await ownerPageB.goto('/dashboard');

    await expect(ownerPageA.locator('.dashboard-action-title', { hasText: 'Realtime Task' })).toHaveCount(1);
    await expect(ownerPageB.locator('.dashboard-action-title', { hasText: 'Realtime Task' })).toHaveCount(1);

    await ownerPageA.locator('.dashboard-action-title', { hasText: 'Realtime Task' }).click();
    await ownerPageA.locator('#task-settings-delete').click();
    const toast = ownerPageA.locator('.action-toast').filter({ hasText: 'Realtime Task' }).first();
    await expect(toast).toBeVisible();
    await toast.locator('button', { hasText: 'Dismiss' }).click();
    await expect(ownerPageA.locator('.dashboard-action-title', { hasText: 'Realtime Task' })).toHaveCount(0);
    await expect(ownerPageB.locator('.dashboard-action-title', { hasText: 'Realtime Task' })).toHaveCount(0);
    await steps.step('Dismiss a delete toast in one dashboard window and verify the task disappears in another dashboard window without a refresh.', ownerPageA);

    await ownerContextA.close();
    await ownerContextB.close();
  });

  test('prereq-blocked tasks render as readonly prereq status in tree todo and drawer', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['prereq', 'status', 'tree', 'todo', 'drawer']);
    const state = await fetchSeedState(request);
    const today = isoDateWithOffset(0);

    await login(page, state.owner.email, state.owner.password);
    await patchTask(page, state.task.id, { due_at: today, due_mode: 'date', status: 'open' });
    await patchTask(page, state.linked_todo_task.id, { status: 'open' });
    await createTaskPrerequisite(page, state.task.id, state.linked_todo_task.id);

    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);
    const treeStatusCell = page.locator(`[data-task-row-id="${state.task.id}"] [data-status-cell="1"]`).first();
    await expect(treeStatusCell).toHaveAttribute('data-status-state', 'prereq');
    await expect(treeStatusCell).not.toHaveAttribute('role', 'button');
    await expect(treeStatusCell).not.toHaveAttribute('data-field', 'status');
    await expect(treeStatusCell).toHaveClass(/status-editable/);
    await steps.step('Verify the Tree row renders a readonly prereq-blocked status cell.', page);

    await page.goto('/todo');
    const todoStatusCell = page.locator(`.todo-item[data-task-id="${state.task.id}"] [data-status-cell="1"]`).first();
    await expect(todoStatusCell).toHaveAttribute('data-status-state', 'prereq');
    await expect(todoStatusCell).not.toHaveAttribute('role', 'button');
    await expect(todoStatusCell).not.toHaveAttribute('data-field', 'status');
    await expect(todoStatusCell).toHaveClass(/status-editable/);
    await steps.step('Verify the Todo row renders the same readonly prereq-blocked status treatment.', page);

    await page.goto(`/tree/project/${state.project.id}`);
    await page.locator(`[data-task-row-id="${state.task.id}"] [data-open-settings="${state.task.id}"]`).click();
    await expect(page.locator('#discussion-drawer')).toHaveClass(/open/);
    await expect(page.locator('#task-settings-status')).toBeHidden();
    await expect(page.locator('#task-settings-status-mode-picker')).toBeVisible();
    const drawerReadonly = page.locator('#task-settings-status-readonly');
    await expect(drawerReadonly).toBeVisible();
    await expect(drawerReadonly).toHaveAttribute('data-status-state', 'prereq');
    await steps.step('Verify the drawer hides the interactive status control, keeps the mode picker available, and shows a readonly prereq status indicator.', page);
  });

  test('poll task status badge opens the dialog and updates response counts live', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['poll', 'status', 'dialog', 'socket']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);

    const pollTask = await createTask(ownerPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Live Poll Task',
      assignee_email: state.owner.email,
    });
    await createAssignment(ownerPage, pollTask.id, state.member.email);
    await patchTask(ownerPage, pollTask.id, {
      task_type: 'poll',
      poll: {
        question: 'Choose a session',
        allows_multiple: false,
        results_visibility: 'everyone',
        options: [
          { id: 'session-a', label: 'Session A' },
          { id: 'session-b', label: 'Session B' },
        ],
      },
    });

    await ownerPage.goto(`/tree/project/${state.project.id}`);
    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(ownerPage, state.project.id, pollTask.id);
    await waitForTreeProjectReady(memberPage, state.project.id, pollTask.id);

    const ownerBadge = ownerPage.locator(`[data-task-row-id="${pollTask.id}"] [data-task-poll-trigger="${pollTask.id}"]`).first();
    await expect(ownerBadge).toContainText('0/2');
    await steps.step('Open the same poll task in two Tree views and verify the initial poll badge count is 0/2.', ownerPage);

    await openPollDialogFromTree(memberPage, pollTask.id);
    await expect(memberPage.locator('#poll-response-question')).toContainText('Live Poll Task');
    await submitPollResponse(memberPage, 'session-a');
    await steps.step('Respond to the poll from the member browser by selecting Session A.', memberPage);

    await expect(ownerBadge).toContainText('1/2');
    await steps.step('Verify the owner Tree view updates the poll badge live to 1/2 without a refresh.', ownerPage);

    await ownerContext.close();
    await memberContext.close();
  });

  test('poll configuration edits preserve responses and lock voted options', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['poll', 'responses', 'editor', 'regression']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);

    const pollTask = await createTask(ownerPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Durable Poll Responses',
      assignee_email: state.owner.email,
    });
    await createAssignment(ownerPage, pollTask.id, state.member.email);
    await patchTask(ownerPage, pollTask.id, {
      task_type: 'poll',
      poll: {
        question: 'Choose the durable option',
        allows_multiple: false,
        results_visibility: 'everyone',
        options: [
          { id: 'durable-a', label: 'Durable A' },
          { id: 'durable-b', label: 'Durable B' },
        ],
      },
    });

    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(memberPage, state.project.id, pollTask.id);
    await openPollDialogFromTree(memberPage, pollTask.id);
    await submitPollResponse(memberPage, 'durable-a');

    await ownerPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(ownerPage, state.project.id, pollTask.id);
    await ownerPage.locator(`[data-task-row-id="${pollTask.id}"] [data-open-settings="${pollTask.id}"]`).click();
    await expect(ownerPage.locator('#discussion-drawer')).toHaveClass(/open/);
    await ownerPage.locator('[data-drawer-tab="poll"]').click();

    const votedInput = ownerPage.locator('[data-poll-option-input="durable-a"]');
    await expect(votedInput).toBeDisabled();
    await expect(ownerPage.locator('[data-poll-option-locked="durable-a"]')).toHaveCount(1);
    await expect(ownerPage.locator('[data-poll-option-input="durable-b"]')).toBeEnabled();
    await expect(ownerPage.locator('#task-settings-poll-response-mode')).toBeDisabled();
    await expect(ownerPage.locator('#task-settings-type')).toBeDisabled();
    await steps.step('Open the poll editor and verify the voted option and selection mode are locked.', ownerPage);

    await expect(ownerPage.locator('#task-settings-poll-question')).toHaveCount(0);

    await ownerPage.locator('#task-settings-poll-results-visibility').selectOption('creator');
    await ownerPage.locator('#task-settings-poll-new-option').click();
    await ownerPage.locator('#task-settings-poll-new-option').fill('Durable C');
    await ownerPage.locator('#task-settings-poll-add-option').click();
    await expect.poll(async () => {
      const task = await fetchTaskViaApi(ownerPage, pollTask.id);
      return {
        visibility: task.poll.results_visibility,
        labels: task.poll.options.map((option) => option.label),
        complete: task.status_meta.poll_complete_count,
      };
    }).toEqual({
      visibility: 'creator',
      labels: ['Durable A', 'Durable B', 'Durable C'],
      complete: 1,
    });

    const rejectedRemoval = await ownerContext.request.patch(`/api/tasks/${pollTask.id}`, {
      data: {
        task_type: 'poll',
        poll: {
          question: 'Choose the updated durable option',
          allows_multiple: false,
          results_visibility: 'creator',
          options: [
            { id: 'durable-b', label: 'Durable B' },
            { id: 'durable-c-direct', label: 'Durable C' },
          ],
        },
      },
    });
    expect(rejectedRemoval.status()).toBe(409);
    expect((await rejectedRemoval.json()).error).toContain('cannot be removed');

    const memberTask = await fetchTaskViaApi(memberPage, pollTask.id);
    expect(memberTask.status_meta.poll_viewer_option_ids).toEqual(['durable-a']);
    expect(memberTask.status_meta.poll_complete_count).toBe(1);
    expect(memberTask.poll.options.map((option) => option.label)).toEqual(['Durable A', 'Durable B', 'Durable C']);
    await steps.step('Edit safe poll settings and verify the existing response survives while destructive API edits are rejected.', ownerPage);

    await ownerContext.close();
    await memberContext.close();
  });

  test('assigned voters can add and select poll options when enabled', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['poll', 'voter-options', 'response', 'editor']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);

    const pollTask = await createTask(ownerPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Suggested Poll Options',
      assignee_email: state.member.email,
    });
    await patchTask(ownerPage, pollTask.id, {
      task_type: 'poll',
      poll: {
        question: 'Suggest a destination',
        allows_multiple: false,
        allow_voter_options: true,
        results_visibility: 'everyone',
        options: [
          { id: 'destination-a', label: 'Destination A' },
        ],
      },
    });

    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(memberPage, state.project.id, pollTask.id);
    await openPollDialogFromTree(memberPage, pollTask.id);
    await expect(memberPage.locator('#poll-response-add-option')).toBeVisible();
    await memberPage.locator('#poll-response-new-option').click();
    await memberPage.locator('#poll-response-new-option').fill('Destination B');
    await memberPage.locator('#poll-response-save').click();
    await expect(memberPage.locator('#poll-response-dialog')).toBeHidden();

    const memberTask = await fetchTaskViaApi(memberPage, pollTask.id);
    const addedOption = memberTask.poll.options.find((option) => option.label === 'Destination B');
    expect(addedOption).toBeTruthy();
    expect(memberTask.status_meta.poll_viewer_option_ids).toEqual([addedOption.id]);
    expect(memberTask.status_meta.poll_complete_count).toBe(1);
    await steps.step('Add an option while voting and verify the new option is selected and counted atomically.', memberPage);

    await ownerPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(ownerPage, state.project.id, pollTask.id);
    await ownerPage.locator(`[data-task-row-id="${pollTask.id}"] [data-open-settings="${pollTask.id}"]`).click();
    await ownerPage.locator('[data-drawer-tab="poll"]').click();
    await expect(ownerPage.locator(`[data-poll-option-input="${addedOption.id}"]`)).toBeDisabled();
    await expect(ownerPage.locator(`[data-poll-option-locked="${addedOption.id}"]`)).toHaveCount(1);
    await expect(ownerPage.locator('#task-settings-poll-voter-options')).toBeChecked();
    await steps.step('Open the owner editor and verify the participant-created option is persisted and vote-locked.', ownerPage);

    await ownerContext.close();
    await memberContext.close();
  });

  test('locked poll tasks still allow assigned participants to update their vote', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['poll', 'locked', 'response']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);

    const pollTask = await createTask(ownerPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Locked Poll Task',
      assignee_email: state.owner.email,
    });
    await createAssignment(ownerPage, pollTask.id, state.member.email);
    await patchTask(ownerPage, pollTask.id, {
      task_type: 'poll',
      locked: true,
      poll: {
        question: 'Pick a locked option',
        allows_multiple: false,
        results_visibility: 'everyone',
        options: [
          { id: 'locked-a', label: 'Locked A' },
          { id: 'locked-b', label: 'Locked B' },
        ],
      },
    });

    await ownerPage.goto(`/tree/project/${state.project.id}`);
    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(ownerPage, state.project.id, pollTask.id);
    await waitForTreeProjectReady(memberPage, state.project.id, pollTask.id);

    const ownerBadge = ownerPage.locator(`[data-task-row-id="${pollTask.id}"] [data-task-poll-trigger="${pollTask.id}"]`).first();
    await expect(ownerBadge).toContainText('0/2');
    await expect(ownerBadge).toBeEnabled();

    await openPollDialogFromTree(memberPage, pollTask.id);
    await submitPollResponse(memberPage, 'locked-a');
    await expect(ownerBadge).toContainText('1/2');
    await steps.step('Open a locked poll as an assigned participant and verify saving a vote still updates the shared count.', memberPage);

    await ownerContext.close();
    await memberContext.close();
  });

  test('closed poll tasks open but do not accept new responses', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['poll', 'closed', 'response']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);

    const pollTask = await createTask(ownerPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Closed Poll Task',
      assignee_email: state.member.email,
    });
    await patchTask(ownerPage, pollTask.id, {
      task_type: 'poll',
      poll: {
        question: 'Pick a closed option',
        allows_multiple: false,
        closed: true,
        results_visibility: 'everyone',
        options: [
          { id: 'closed-a', label: 'Closed A' },
          { id: 'closed-b', label: 'Closed B' },
        ],
      },
    });

    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(memberPage, state.project.id, pollTask.id);
    const pollBadge = memberPage.locator(`[data-task-row-id="${pollTask.id}"] [data-task-poll-trigger="${pollTask.id}"]`).first();
    await expect(pollBadge).toBeEnabled();

    await openPollDialogFromTree(memberPage, pollTask.id);
    await expect(memberPage.locator('#poll-response-note')).toContainText('closed');
    await expect(memberPage.locator('[data-poll-response-option="closed-a"]')).toBeDisabled();
    await expect(memberPage.locator('#poll-response-save')).toBeDisabled();
    await steps.step('Open a closed poll and verify the dialog remains viewable while response controls are disabled.', memberPage);

    await ownerContext.close();
    await memberContext.close();
  });

  test('poll results visible to everyone show responder avatars in the poll dialog', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['poll', 'results', 'avatars', 'visibility']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);

    const pollTask = await createTask(ownerPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Visible Poll Results Task',
      assignee_email: state.owner.email,
    });
    await createAssignment(ownerPage, pollTask.id, state.member.email);
    await patchTask(ownerPage, pollTask.id, {
      task_type: 'poll',
      poll: {
        question: 'Which venue works?',
        allows_multiple: false,
        results_visibility: 'everyone',
        options: [
          { id: 'venue-a', label: 'Venue A' },
          { id: 'venue-b', label: 'Venue B' },
        ],
      },
    });

    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(memberPage, state.project.id, pollTask.id);
    await openPollDialogFromTree(memberPage, pollTask.id);
    await submitPollResponse(memberPage, 'venue-a');

    await ownerPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(ownerPage, state.project.id, pollTask.id);
    await openPollDialogFromTree(ownerPage, pollTask.id);
    await expect(ownerPage.locator('#poll-response-options [data-poll-response-option="venue-a"] .poll-response-responder')).toHaveCount(1);
    await expect(ownerPage.locator('#poll-response-options [data-poll-response-option="venue-b"] .poll-response-responder')).toHaveCount(0);
    const ownerPending = ownerPage.locator('#poll-response-pending');
    await expect(ownerPending).toBeVisible();
    await expect(ownerPending.locator('.poll-response-pending-label')).toHaveText('Awaiting response (1)');
    await expect(ownerPending.locator('.poll-response-pending-avatar[aria-label="Owner"]')).toHaveCount(1);
    await steps.step('Open the poll as the owner and verify responder and awaiting-response avatars are visible.', ownerPage);

    await ownerContext.close();
    await memberContext.close();
  });

  test('poll results visible only to the creator hide responder avatars from non creators', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['poll', 'results', 'visibility', 'creator-only']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);

    const pollTask = await createTask(ownerPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Creator Only Poll Results Task',
      assignee_email: state.owner.email,
    });
    await createAssignment(ownerPage, pollTask.id, state.member.email);
    await patchTask(ownerPage, pollTask.id, {
      task_type: 'poll',
      poll: {
        question: 'Who can see this?',
        allows_multiple: false,
        results_visibility: 'creator',
        options: [
          { id: 'creator-a', label: 'Private Option A' },
          { id: 'creator-b', label: 'Private Option B' },
        ],
      },
    });

    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(memberPage, state.project.id, pollTask.id);
    await openPollDialogFromTree(memberPage, pollTask.id);
    await submitPollResponse(memberPage, 'creator-a');

    await ownerPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(ownerPage, state.project.id, pollTask.id);
    await openPollDialogFromTree(ownerPage, pollTask.id);
    await expect(ownerPage.locator('#poll-response-options [data-poll-response-option="creator-a"] .poll-response-responder')).toHaveCount(1);
    await expect(ownerPage.locator('#poll-response-pending')).toBeVisible();
    await expect(ownerPage.locator('#poll-response-pending .poll-response-pending-avatar[aria-label="Owner"]')).toHaveCount(1);
    await steps.step('Open the creator-only poll as the owner and verify responder and awaiting-response avatars are visible to the creator.', ownerPage);

    await openPollDialogFromTree(memberPage, pollTask.id);
    await expect(memberPage.locator('#poll-response-options .poll-response-responder')).toHaveCount(0);
    await expect(memberPage.locator('#poll-response-pending')).toBeHidden();
    await expect(memberPage.locator('#poll-response-pending-avatars .poll-response-responder')).toHaveCount(0);
    await steps.step('Open the same poll as the non-creator and verify responder and awaiting-response identities are hidden.', memberPage);

    await ownerContext.close();
    await memberContext.close();
  });

  test('non-owner poll tasks keep the poll badge and dialog instead of the normal status menu', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['poll', 'non-owner', 'status', 'tree']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);

    const pollTask = await createTask(ownerPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Non Owner Poll Task',
      assignee_email: state.owner.email,
    });
    await createAssignment(ownerPage, pollTask.id, state.member.email);
    await patchTask(ownerPage, pollTask.id, {
      task_type: 'poll',
      poll: {
        question: 'Which time works?',
        allows_multiple: false,
        results_visibility: 'everyone',
        options: [
          { id: 'time-a', label: 'Time A' },
          { id: 'time-b', label: 'Time B' },
        ],
      },
    });

    await ownerPage.goto(`/tree/project/${state.project.id}`);
    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(ownerPage, state.project.id, pollTask.id);
    await waitForTreeProjectReady(memberPage, state.project.id, pollTask.id);

    await openPollDialogFromTree(ownerPage, pollTask.id);
    await submitPollResponse(ownerPage, 'time-a');
    await expect(ownerPage.locator(`[data-task-row-id="${pollTask.id}"] [data-task-poll-trigger="${pollTask.id}"]`).first()).toContainText('1/2');
    await steps.step('Respond to the poll as the owner so the shared poll count becomes 1/2.', ownerPage);

    const memberPollBadge = memberPage.locator(`[data-task-row-id="${pollTask.id}"] [data-task-poll-trigger="${pollTask.id}"]`).first();
    await expect(memberPollBadge).toHaveCount(1);
    await expect(memberPollBadge).toContainText('1/2');
    await expect(memberPage.locator(`[data-task-row-id="${pollTask.id}"] [data-field="status"]`)).toHaveCount(0);
    await steps.step('Verify the non-owner sees the same shared 1/2 poll count and no single-status control.', memberPage);

    await memberPollBadge.click();
    await expect(memberPage.locator('#poll-response-dialog')).toBeVisible();
    await expect(memberPage.locator('#status-menu')).toBeHidden();
    await expect(memberPage.locator('#poll-response-question')).toContainText('Non Owner Poll Task');
    await steps.step('Click the non-owner poll badge and verify it opens the poll dialog instead of the normal status menu.', memberPage);

    await ownerContext.close();
    await memberContext.close();
  });

  test('blocked prereq status hover shows the prerequisite list in tree and todo', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['prereq', 'hover', 'tree', 'todo']);
    const state = await fetchSeedState(request);

    await login(page, state.owner.email, state.owner.password);
    const prerequisiteTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Hover Source Task',
      assignee_email: state.owner.email,
    });
    const dependentTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Hover Dependent Task',
      assignee_email: state.owner.email,
    });
    await createTaskPrerequisite(page, dependentTask.id, prerequisiteTask.id);

    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, dependentTask.id);
    await expect(page.locator(`[data-task-row-id="${dependentTask.id}"] [data-status-cell="1"]`)).toHaveAttribute('data-status-state', 'prereq');
    await expectPrereqHoverCard(page, `[data-task-row-id="${dependentTask.id}"] [data-status-cell="1"]`, 'Hover Source Task');
    await installTaskFetchRecorder(page, prerequisiteTask.id);
    await page.locator(`#prereq-hover-card [data-prerequisite-task-id="${prerequisiteTask.id}"]`).click();
    await expect(page.locator('#discussion-drawer')).toHaveClass(/open/);
    await expect(page.locator('#discussion-drawer')).toHaveAttribute('data-open-task-id', String(prerequisiteTask.id));
    await expect(page.locator('#discussion-title')).toHaveText('Hover Source Task');
    await expectNoRecordedTaskFetches(page);
    await steps.step('Hover the blocked Tree status badge and verify the prereq hover card shows the prerequisite task.', page);

    await page.goto('/todo');
    await expect(page.locator(`.todo-item[data-task-id="${dependentTask.id}"] [data-status-cell="1"]`)).toHaveAttribute('data-status-state', 'prereq');
    const todoPrereqCheck = page.locator(`.todo-item[data-task-id="${dependentTask.id}"] [data-todo-check-toggle]`);
    await expect(todoPrereqCheck).toBeDisabled();
    await expect(todoPrereqCheck).toHaveClass(/is-prereq-blocked/);
    await expectPrereqHoverCard(page, `.todo-item[data-task-id="${dependentTask.id}"] [data-todo-check-toggle]`, 'Hover Source Task');
    await installTaskFetchRecorder(page, prerequisiteTask.id);
    await page.locator(`#prereq-hover-card [data-prerequisite-task-id="${prerequisiteTask.id}"]`).click();
    await expect(page.locator('#discussion-drawer')).toHaveClass(/open/);
    await expect(page.locator('#discussion-drawer')).toHaveAttribute('data-open-task-id', String(prerequisiteTask.id));
    await expect(page.locator('#discussion-title')).toHaveText('Hover Source Task');
    await expectNoRecordedTaskFetches(page);
    await steps.step('Hover the blocked Todo checkbox, inspect its prerequisites, and open one in the drawer.', page);
  });

  test('todo checkbox distinguishes completed prerequisites and keeps them inspectable', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['prereq', 'todo', 'checkbox', 'complete', 'drawer']);
    const state = await fetchSeedState(request);

    await login(page, state.owner.email, state.owner.password);
    const prerequisiteTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Completed Prerequisite Task',
      assignee_email: state.owner.email,
      due_at: isoDateWithOffset(0),
      due_mode: 'date',
    });
    const dependentTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Ready Dependent Task',
      assignee_email: state.owner.email,
      due_at: isoDateWithOffset(0),
      due_mode: 'date',
    });
    await patchTask(page, prerequisiteTask.id, { status: 'complete' });
    await createTaskPrerequisite(page, dependentTask.id, prerequisiteTask.id);

    await page.goto('/todo');
    const checkButton = page.locator(`.todo-item[data-task-id="${dependentTask.id}"] [data-todo-check-toggle]`);
    await expect(checkButton).toBeEnabled();
    await expect(checkButton).toHaveClass(/is-prereq-complete/);
    await expect(checkButton).not.toHaveClass(/is-complete/);
    await expect(checkButton.locator('.fa-circle-check')).toHaveCount(1);
    await expectPrereqHoverCard(page, `.todo-item[data-task-id="${dependentTask.id}"] [data-todo-check-toggle]`, 'Completed Prerequisite Task');
    await page.locator(`#prereq-hover-card [data-prerequisite-task-id="${prerequisiteTask.id}"]`).click();
    await expect(page.locator('#discussion-drawer')).toHaveClass(/open/);
    await expect(page.locator('#discussion-drawer')).toHaveAttribute('data-open-task-id', String(prerequisiteTask.id));
    await expect(page.locator('#discussion-title')).toHaveText('Completed Prerequisite Task');
    await steps.step('Verify completed prerequisites have a muted green indicator and remain available from the Todo prerequisite card.', page);
  });

  test('dependency badge shows dependent tasks in tree todo and gantt', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['dependency', 'prereq', 'hover', 'tree', 'todo', 'gantt']);
    const state = await fetchSeedState(request);

    await login(page, state.owner.email, state.owner.password);
    await page.evaluate(async (projectId) => {
      const response = await fetch(`/api/projects/${projectId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ start_date: '2026-01-01', end_date: '2026-12-31' }),
      });
      if (!response.ok) throw new Error(await response.text());
    }, state.project.id);
    const sourceTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Dependency Badge Source',
      assignee_email: state.owner.email,
      due_at: '2026-04-01T12:00:00',
    });
    const dependentTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Dependency Badge Dependent',
      assignee_email: state.owner.email,
      due_at: '2026-04-05T12:00:00',
    });
    await createTaskPrerequisite(page, dependentTask.id, sourceTask.id);

    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, sourceTask.id);
    const treeBadge = page.locator(`[data-task-row-id="${sourceTask.id}"] [data-task-dependency-badge="${sourceTask.id}"]`);
    await expect(treeBadge).toBeVisible();
    await expect(treeBadge).toContainText('1');
    await treeBadge.hover();
    await expect(page.locator('#prereq-hover-card')).toBeVisible();
    await expect(page.locator('#prereq-hover-card')).toContainText('Dependent Tasks');
    await expect(page.locator('#prereq-hover-card')).toContainText('Dependency Badge Dependent');
    await steps.step('Tree rows show a dependency badge with the dependent task in the hover card.', page);

    await page.goto('/todo');
    const todoBadge = page.locator(`.todo-item[data-task-id="${sourceTask.id}"] [data-task-dependency-badge="${sourceTask.id}"]`);
    await expect(todoBadge).toBeVisible();
    await expect(todoBadge).toContainText('1');
    await todoBadge.hover();
    await expect(page.locator('#prereq-hover-card')).toContainText('Dependency Badge Dependent');
    await steps.step('Todo rows show the same dependency badge.', page);

    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, sourceTask.id);
    await page.locator('[data-project-mode-button="gantt"]').first().click();
    const ganttBadge = page.locator(`.project-gantt-task-title-row [data-task-dependency-badge="${sourceTask.id}"]`);
    await expect(ganttBadge).toBeVisible();
    await expect(ganttBadge).toContainText('1');
    await ganttBadge.hover();
    await expect(page.locator('#prereq-hover-card')).toContainText('Dependency Badge Dependent');
    await steps.step('Gantt rows show the same dependency badge.', page);
  });

  test('adding and removing a prerequisite updates the dependent live in tree', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['prereq', 'socket', 'tree', 'add-remove']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);

    const prerequisiteTask = await createTask(memberPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Live Prerequisite Source',
      assignee_email: state.owner.email,
    });
    const dependentTask = await createTask(memberPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Live Dependent Task',
      assignee_email: state.owner.email,
    });

    await ownerPage.goto(`/tree/project/${state.project.id}`);
    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(ownerPage, state.project.id, dependentTask.id);
    await waitForTreeProjectReady(memberPage, state.project.id, dependentTask.id);
    await expect(ownerPage.locator(`[data-task-row-id="${dependentTask.id}"]`)).toHaveAttribute('data-status-state', 'open');
    await steps.step('Open the same Tree project in both browsers with a fresh prerequisite source task and dependent task starting as open.', ownerPage);

    const prerequisiteRow = await createTaskPrerequisite(memberPage, dependentTask.id, prerequisiteTask.id);
    await expect(ownerPage.locator(`[data-task-row-id="${dependentTask.id}"]`)).toHaveAttribute('data-status-state', 'prereq');
    await expect(ownerPage.locator(`[data-task-row-id="${dependentTask.id}"] [data-status-cell="1"]`)).toHaveAttribute('data-status-state', 'prereq');
    await focusTreeTask(ownerPage, dependentTask.id, 'Dependent task after prerequisite add', ['The dependent should switch into prereq-blocked state without a refresh.']);
    await steps.step('Add the prerequisite in one browser and verify the dependent task turns prereq-blocked live in the other browser.', ownerPage);

    await deleteTaskPrerequisite(memberPage, prerequisiteRow.id);
    await expect(ownerPage.locator(`[data-task-row-id="${dependentTask.id}"]`)).toHaveAttribute('data-status-state', 'open');
    await expect(ownerPage.locator(`[data-task-row-id="${dependentTask.id}"] [data-status-cell="1"]`)).toHaveAttribute('data-status-state', 'open');
    await focusTreeTask(ownerPage, dependentTask.id, 'Dependent task after prerequisite removal', ['Removing the prerequisite should restore the normal open status live.']);
    await steps.step('Remove the prerequisite in one browser and verify the dependent task returns to normal open state live in the other browser.', ownerPage);

    await ownerContext.close();
    await memberContext.close();
  });

  test('prerequisite completion updates dependent status live in tree', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['prereq', 'socket', 'tree', 'status-propagation']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);

    const prerequisiteTask = await createTask(memberPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Status Source Task',
      assignee_email: state.owner.email,
    });
    const dependentTask = await createTask(memberPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Status Dependent Task',
      assignee_email: state.owner.email,
    });
    await createTaskPrerequisite(memberPage, dependentTask.id, prerequisiteTask.id);

    await ownerPage.goto(`/tree/project/${state.project.id}`);
    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(ownerPage, state.project.id, dependentTask.id);
    await waitForTreeProjectReady(memberPage, state.project.id, dependentTask.id);
    await expect(ownerPage.locator(`[data-task-row-id="${dependentTask.id}"]`)).toHaveAttribute('data-status-state', 'prereq');
    await steps.step('Start both browsers on the same Tree project with a dependent task blocked by an incomplete prerequisite.', ownerPage);

    await patchTask(memberPage, prerequisiteTask.id, { status: 'complete' });
    await expect(ownerPage.locator(`[data-task-row-id="${dependentTask.id}"]`)).toHaveAttribute('data-status-state', 'open');
    await expect(ownerPage.locator(`[data-task-row-id="${dependentTask.id}"] [data-status-cell="1"]`)).toHaveAttribute('data-status-state', 'open');
    await focusTreeTask(ownerPage, dependentTask.id, 'Dependent task after prerequisite completion', ['Completing the prerequisite should unblock the dependent immediately.']);
    await steps.step('Complete the prerequisite in one browser and verify the dependent task unblocks live in the other browser.', ownerPage);

    await patchTask(memberPage, prerequisiteTask.id, { status: 'open' });
    await expect(ownerPage.locator(`[data-task-row-id="${dependentTask.id}"]`)).toHaveAttribute('data-status-state', 'prereq');
    await expect(ownerPage.locator(`[data-task-row-id="${dependentTask.id}"] [data-status-cell="1"]`)).toHaveAttribute('data-status-state', 'prereq');
    await focusTreeTask(ownerPage, dependentTask.id, 'Dependent task after prerequisite reopen', ['Reopening the prerequisite should block the dependent again live.']);
    await steps.step('Reopen the prerequisite and verify the dependent task returns to prereq-blocked live in the other browser.', ownerPage);

    await ownerContext.close();
    await memberContext.close();
  });

  test('recursive prerequisite changes propagate to downstream dependents live', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['prereq', 'socket', 'tree', 'recursive']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);

    const taskA = await createTask(memberPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Chain Task A',
      assignee_email: state.owner.email,
    });
    const taskB = await createTask(memberPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Chain Task B',
      assignee_email: state.owner.email,
    });
    const taskC = await createTask(memberPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Chain Task C',
      assignee_email: state.owner.email,
    });
    await createTaskPrerequisite(memberPage, taskB.id, taskA.id);
    await createTaskPrerequisite(memberPage, taskC.id, taskB.id);

    await ownerPage.goto(`/tree/project/${state.project.id}`);
    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(ownerPage, state.project.id, taskC.id);
    await waitForTreeProjectReady(memberPage, state.project.id, taskC.id);

    await expect(ownerPage.locator(`[data-task-row-id="${taskB.id}"]`)).toHaveAttribute('data-status-state', 'prereq');
    await expect(ownerPage.locator(`[data-task-row-id="${taskC.id}"]`)).toHaveAttribute('data-status-state', 'prereq');
    await steps.step('Start with a three-task dependency chain where both downstream tasks begin blocked.', ownerPage);

    await patchTask(memberPage, taskA.id, { status: 'complete' });
    await expect(ownerPage.locator(`[data-task-row-id="${taskB.id}"]`)).toHaveAttribute('data-status-state', 'open');
    await expect(ownerPage.locator(`[data-task-row-id="${taskC.id}"]`)).toHaveAttribute('data-status-state', 'prereq');
    await focusTreeTask(ownerPage, taskB.id, 'Middle task after upstream completion', ['Task B should unblock once Task A completes.']);
    await focusTreeTask(ownerPage, taskC.id, 'Downstream task remains blocked', ['Task C should stay blocked because Task B is still incomplete.']);
    await steps.step('Complete the root prerequisite and verify the middle task unblocks while the downstream task stays blocked.', ownerPage);

    await patchTask(memberPage, taskB.id, { status: 'complete' });
    await expect(ownerPage.locator(`[data-task-row-id="${taskC.id}"]`)).toHaveAttribute('data-status-state', 'open');
    await expect(ownerPage.locator(`[data-task-row-id="${taskC.id}"] [data-status-cell="1"]`)).toHaveAttribute('data-status-state', 'open');
    await focusTreeTask(ownerPage, taskC.id, 'Downstream task after middle completion', ['Task C should unblock once Task B completes.']);
    await steps.step('Complete the middle task and verify the downstream dependent unblocks live as well.', ownerPage);

    await ownerContext.close();
    await memberContext.close();
  });

  test('deleting a prerequisite task clears dependent blocked status live', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['prereq', 'socket', 'tree', 'delete-cleanup']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);

    const prerequisiteTask = await createTask(memberPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Delete Source Task',
      assignee_email: state.owner.email,
    });
    const dependentTask = await createTask(memberPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Delete Dependent Task',
      assignee_email: state.owner.email,
    });
    await createTaskPrerequisite(memberPage, dependentTask.id, prerequisiteTask.id);

    await ownerPage.goto(`/tree/project/${state.project.id}`);
    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(ownerPage, state.project.id, dependentTask.id);
    await waitForTreeProjectReady(memberPage, state.project.id, dependentTask.id);
    await expect(ownerPage.locator(`[data-task-row-id="${dependentTask.id}"]`)).toHaveAttribute('data-status-state', 'prereq');
    await steps.step('Start with a dependent task blocked by a prerequisite task that still exists in the Tree board.', ownerPage);

    await ownerPage.evaluate(id => window.__openTaskDrawer(id), prerequisiteTask.id);
    await expect(ownerPage.locator('#discussion-drawer')).toHaveClass(/open/);
    await deleteTask(memberPage, prerequisiteTask.id);
    await expect(ownerPage.locator('#discussion-drawer')).not.toHaveClass(/open/);
    await expect(ownerPage.locator(`[data-task-row-id="${prerequisiteTask.id}"]`)).toHaveCount(0);
    await expect(ownerPage.locator(`[data-task-row-id="${dependentTask.id}"]`)).toHaveAttribute('data-status-state', 'open');
    await expect(ownerPage.locator(`[data-task-row-id="${dependentTask.id}"] [data-status-cell="1"]`)).toHaveAttribute('data-status-state', 'open');
    await focusTreeTask(ownerPage, dependentTask.id, 'Dependent task after prerequisite deletion', ['Deleting the prerequisite task should clear the blocked state live.']);
    await steps.step('Delete the prerequisite task in one browser and verify the blocked dependent task immediately returns to normal open state in the other browser.', ownerPage);

    await ownerContext.close();
    await memberContext.close();
  });

  test('adding and removing a prerequisite updates the dependent live in todo', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['prereq', 'socket', 'todo', 'add-remove']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);

    const prerequisiteTask = await createTask(memberPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Todo Prerequisite Source',
      assignee_email: state.owner.email,
    });
    const dependentTask = await createTask(memberPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Todo Dependent Task',
      assignee_email: state.owner.email,
    });

    await ownerPage.goto('/todo');
    await memberPage.goto('/todo');
    await expect(ownerPage.locator(`.todo-item[data-task-id="${dependentTask.id}"]`)).toHaveCount(1);
    await expect(memberPage.locator(`.todo-item[data-task-id="${dependentTask.id}"]`)).toHaveCount(1);
    await expect(ownerPage.locator(`.todo-item[data-task-id="${dependentTask.id}"]`)).toHaveAttribute('data-status-state', 'open');
    await steps.step('Open Todo in both browsers with a fresh dependent task starting in the normal open state.', ownerPage);

    const prerequisiteRow = await createTaskPrerequisite(memberPage, dependentTask.id, prerequisiteTask.id);
    await expect(ownerPage.locator(`.todo-item[data-task-id="${dependentTask.id}"]`)).toHaveAttribute('data-status-state', 'prereq');
    await expect(ownerPage.locator(`.todo-item[data-task-id="${dependentTask.id}"] [data-status-cell="1"]`)).toHaveAttribute('data-status-state', 'prereq');
    await focusTodoTask(ownerPage, dependentTask.id, 'Todo dependent after prerequisite add', ['The Todo row should turn prereq-blocked without a refresh.']);
    await steps.step('Add the prerequisite in one browser and verify the dependent Todo row turns prereq-blocked live in the other browser.', ownerPage);

    await deleteTaskPrerequisite(memberPage, prerequisiteRow.id);
    await expect(ownerPage.locator(`.todo-item[data-task-id="${dependentTask.id}"]`)).toHaveAttribute('data-status-state', 'open');
    await expect(ownerPage.locator(`.todo-item[data-task-id="${dependentTask.id}"] [data-status-cell="1"]`)).toHaveAttribute('data-status-state', 'open');
    await focusTodoTask(ownerPage, dependentTask.id, 'Todo dependent after prerequisite removal', ['Removing the prerequisite should restore the Todo row to open live.']);
    await steps.step('Remove the prerequisite in one browser and verify the dependent Todo row returns to open live in the other browser.', ownerPage);

    await ownerContext.close();
    await memberContext.close();
  });

  test('prerequisite completion updates dependent status live in todo', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['prereq', 'socket', 'todo', 'status-propagation']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);

    const prerequisiteTask = await createTask(memberPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Todo Status Source Task',
      assignee_email: state.owner.email,
    });
    const dependentTask = await createTask(memberPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Todo Status Dependent Task',
      assignee_email: state.owner.email,
    });
    await createTaskPrerequisite(memberPage, dependentTask.id, prerequisiteTask.id);

    await ownerPage.goto('/todo');
    await memberPage.goto('/todo');
    await expect(ownerPage.locator(`.todo-item[data-task-id="${dependentTask.id}"]`)).toHaveAttribute('data-status-state', 'prereq');
    await expect(memberPage.locator(`.todo-item[data-task-id="${dependentTask.id}"]`)).toHaveAttribute('data-status-state', 'prereq');
    const ownerDependentCheck = ownerPage.locator(`.todo-item[data-task-id="${dependentTask.id}"] [data-todo-check-toggle]`);
    await expect(ownerDependentCheck).toHaveClass(/is-prereq-blocked/);
    await expect(ownerDependentCheck).toBeDisabled();
    await steps.step('Open Todo in both browsers with a dependent task initially blocked by an incomplete prerequisite.', ownerPage);

    let staleBootstrapCaptured;
    const staleBootstrapCapturedPromise = new Promise((resolve) => { staleBootstrapCaptured = resolve; });
    let releaseStaleBootstrap;
    const staleBootstrapGate = new Promise((resolve) => { releaseStaleBootstrap = resolve; });
    let interceptNextBootstrap = true;
    await ownerPage.route('**/api/dashboard-bootstrap**', async (route) => {
      if (!interceptNextBootstrap) {
        await route.continue();
        return;
      }
      interceptNextBootstrap = false;
      const response = await route.fetch();
      staleBootstrapCaptured();
      await staleBootstrapGate;
      await route.fulfill({ response });
    });
    await ownerPage.evaluate(() => {
      window.__prerequisiteRaceBootstrap = window.__fetchDashboardBootstrapStore();
    });
    await staleBootstrapCapturedPromise;

    const ownerPrerequisiteCheck = ownerPage.locator(`.todo-item[data-task-id="${prerequisiteTask.id}"] [data-todo-check-toggle]`);
    await expect(ownerPrerequisiteCheck).toBeEnabled();
    await ownerPrerequisiteCheck.click();
    await expect(ownerPage.locator(`.todo-item[data-task-id="${dependentTask.id}"]`)).toHaveAttribute('data-status-state', 'open');
    await expect(ownerPage.locator(`.todo-item[data-task-id="${dependentTask.id}"] [data-status-cell="1"]`)).toHaveAttribute('data-status-state', 'open');
    await expect(ownerDependentCheck).toHaveClass(/is-prereq-complete/);
    await expect(ownerDependentCheck).not.toHaveClass(/is-prereq-blocked/);
    await expect(ownerDependentCheck).toBeEnabled();
    await expect(ownerDependentCheck.locator('.fa-circle-check')).toHaveCount(1);
    releaseStaleBootstrap();
    await ownerPage.evaluate(() => window.__prerequisiteRaceBootstrap);
    await expect(ownerDependentCheck).toHaveClass(/is-prereq-complete/);
    await expect(ownerDependentCheck).not.toHaveClass(/is-prereq-blocked/);
    await focusTodoTask(ownerPage, dependentTask.id, 'Todo dependent after prerequisite completion', ['Completing the prerequisite should unblock the Todo row immediately.']);
    await steps.step('Complete the prerequisite in one browser and verify the dependent Todo row unblocks live in the other browser.', ownerPage);

    await patchTask(memberPage, prerequisiteTask.id, { status: 'open' });
    await expect(ownerPage.locator(`.todo-item[data-task-id="${dependentTask.id}"]`)).toHaveAttribute('data-status-state', 'prereq');
    await expect(ownerPage.locator(`.todo-item[data-task-id="${dependentTask.id}"] [data-status-cell="1"]`)).toHaveAttribute('data-status-state', 'prereq');
    await expect(ownerDependentCheck).toHaveClass(/is-prereq-blocked/);
    await expect(ownerDependentCheck).not.toHaveClass(/is-prereq-complete/);
    await expect(ownerDependentCheck).toBeDisabled();
    await focusTodoTask(ownerPage, dependentTask.id, 'Todo dependent after prerequisite reopen', ['Reopening the prerequisite should block the Todo row again live.']);
    await steps.step('Reopen the prerequisite and verify the dependent Todo row returns to prereq-blocked live in the other browser.', ownerPage);

    await ownerContext.close();
    await memberContext.close();
  });

  test('open drawer updates live when prerequisites are added and cleared remotely', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['prereq', 'socket', 'drawer', 'live-update']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);

    const prerequisiteTask = await createTask(memberPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Drawer Prerequisite Source',
      assignee_email: state.owner.email,
    });
    const dependentTask = await createTask(memberPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Drawer Dependent Task',
      assignee_email: state.owner.email,
    });

    await ownerPage.goto(`/tree/project/${state.project.id}`);
    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(ownerPage, state.project.id, dependentTask.id);
    await waitForTreeProjectReady(memberPage, state.project.id, dependentTask.id);

    await ownerPage.locator(`[data-task-row-id="${dependentTask.id}"] [data-open-settings="${dependentTask.id}"]`).click();
    await expect(ownerPage.locator('#discussion-drawer')).toHaveClass(/open/);
    await expect(ownerPage.locator('#task-settings-status')).toBeVisible();
    await expect(ownerPage.locator('#task-settings-status-readonly')).toBeHidden();
    await expect(ownerPage.locator('#task-settings-prerequisites')).not.toContainText('Drawer Prerequisite Source');
    await steps.step('Open the dependent task drawer before any prerequisites exist, with the normal status control still visible.', ownerPage);

    const prerequisiteRow = await createTaskPrerequisite(memberPage, dependentTask.id, prerequisiteTask.id);
    const readonlyStatus = ownerPage.locator('#task-settings-status-readonly');
    await expect(readonlyStatus).toBeVisible();
    await expect(readonlyStatus).toHaveAttribute('data-status-state', 'prereq');
    await expect(ownerPage.locator('#task-settings-status')).toBeHidden();
    await expect(ownerPage.locator('#task-settings-prerequisites')).toContainText('Drawer Prerequisite Source');
    await steps.step('Add the prerequisite remotely and verify the open drawer switches into readonly prereq-blocked state and lists the prerequisite live.', ownerPage);

    await patchTask(memberPage, prerequisiteTask.id, { status: 'complete' });
    await expect(ownerPage.locator('#task-settings-status-readonly')).toBeHidden();
    await expect(ownerPage.locator('#task-settings-status')).toBeVisible();
    await expect(ownerPage.locator('#task-settings-prerequisites')).toContainText('Drawer Prerequisite Source');
    await steps.step('Complete the prerequisite remotely and verify the open drawer unlocks the normal status control while keeping the prerequisite list visible.', ownerPage);

    await deleteTaskPrerequisite(memberPage, prerequisiteRow.id);
    await expect(ownerPage.locator('#task-settings-prerequisites')).not.toContainText('Drawer Prerequisite Source');
    await expect(ownerPage.locator('#task-settings-status')).toBeVisible();
    await expect(ownerPage.locator('#task-settings-status-readonly')).toBeHidden();
    await steps.step('Remove the prerequisite remotely and verify the open drawer removes the prerequisite row and stays on the normal status control.', ownerPage);

    await ownerContext.close();
    await memberContext.close();
  });

  test('blocked prereq hover updates live after remote prerequisite add in tree', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['prereq', 'hover', 'socket', 'tree']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);

    const prerequisiteTask = await createTask(memberPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Hover Live Source',
      assignee_email: state.owner.email,
    });
    const dependentTask = await createTask(memberPage, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Hover Live Dependent',
      assignee_email: state.owner.email,
    });

    await ownerPage.goto(`/tree/project/${state.project.id}`);
    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(ownerPage, state.project.id, dependentTask.id);
    await waitForTreeProjectReady(memberPage, state.project.id, dependentTask.id);
    await expect(ownerPage.locator(`[data-task-row-id="${dependentTask.id}"] [data-status-cell="1"]`)).toHaveAttribute('data-status-state', 'open');
    await steps.step('Open the same Tree board in both browsers with a dependent task that starts unblocked.', ownerPage);

    const prerequisiteRow = await createTaskPrerequisite(memberPage, dependentTask.id, prerequisiteTask.id);
    const ownerStatusCell = ownerPage.locator(`[data-task-row-id="${dependentTask.id}"] [data-status-cell="1"]`).first();
    await expect(ownerStatusCell).toHaveAttribute('data-status-state', 'prereq');
    await expectPrereqHoverCard(ownerPage, `[data-task-row-id="${dependentTask.id}"] [data-status-cell="1"]`, 'Hover Live Source');
    await steps.step('Add the prerequisite remotely and verify the blocked Tree status hover card appears with the new prerequisite.', ownerPage);

    await deleteTaskPrerequisite(memberPage, prerequisiteRow.id);
    await expect(ownerStatusCell).toHaveAttribute('data-status-state', 'open');
    await steps.step('Remove the prerequisite remotely and verify the Tree row itself returns to open after the hover-based blocked state had been exercised.', ownerPage);

    await ownerContext.close();
    await memberContext.close();
  });

  test('tree updates live when another user changes task title', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['socket', 'tree', 'title']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);
    await steps.multiStep('Open one browser as owner@example.com and another as member@example.com.', [
      { name: 'owner', page: ownerPage },
      { name: 'member', page: memberPage },
    ]);
    await ownerPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(ownerPage, state.project.id, state.task.id);
    await expect(ownerPage.locator('[data-tree-project-board]')).toContainText('Realtime Task');
    await steps.multiStep('In the owner browser, open /tree/project/1 and confirm Realtime Task is visible.', [
      { name: 'owner', page: ownerPage },
    ]);
    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(memberPage, state.project.id, state.task.id);
    await patchTask(memberPage, state.task.id, { title: 'Realtime Task Updated' });
    await focusTreeTask(memberPage, state.task.id, 'Member changed task title', ['Title should now read Realtime Task Updated.']);
    await steps.multiStep('In the member browser, update task 1 title to "Realtime Task Updated".', [
      { name: 'member', page: memberPage },
    ]);

    await expectContainsTextWithFailure(ownerPage, test.info(), '[data-tree-project-board]', 'Realtime Task Updated', 'tree-title-live-update', 'Owner tree board should show the renamed task immediately.');
    await focusTreeTask(ownerPage, state.task.id, 'Owner received live title update');
    await steps.multiStep('Return to the owner browser and verify the tree board updates in place to show the new title.', [
      { name: 'owner', page: ownerPage },
    ]);

    await ownerContext.close();
    await memberContext.close();
  });

  test('tree single-status updates live and stays stable after a follow-up edit', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['socket', 'tree', 'status', 'single-status']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);
    await ownerPage.goto(`/tree/project/${state.project.id}`);
    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(ownerPage, state.project.id, state.task.id);
    await waitForTreeProjectReady(memberPage, state.project.id, state.task.id);
    await steps.multiStep('Open the same tree project in both browsers with the shared task visible.', [
      { name: 'owner', page: ownerPage },
      { name: 'member', page: memberPage },
    ]);

    await patchTask(memberPage, state.task.id, { status: 'critical' });
    await focusTreeTask(memberPage, state.task.id, 'Member changed task status to Critical', ['The highlighted task should now show Critical.']);
    await steps.multiStep('In the member browser, change the task status to Critical.', [
      { name: 'member', page: memberPage },
    ]);

    await expectAttributeWithFailure(ownerPage, test.info(), `[data-task-row-id="${state.task.id}"]`, 'data-status-state', 'critical', 'tree-single-status-live-owner', 'Owner tree row should update to Critical immediately.');
    await focusTreeTask(ownerPage, state.task.id, 'Owner received live Critical status');
    await steps.multiStep('Verify the owner browser updates to the same Critical status without a refresh.', [
      { name: 'owner', page: ownerPage },
    ]);

    await patchTask(memberPage, state.task.id, { title: 'Realtime Task After Status' });
    await focusTreeTask(memberPage, state.task.id, 'Member changed title after status update', ['Status should remain Critical after this non-status edit.']);
    await steps.multiStep('In the member browser, change the task title after the status update.', [
      { name: 'member', page: memberPage },
    ]);

    await expectAttributeWithFailure(ownerPage, test.info(), `[data-task-row-id="${state.task.id}"]`, 'data-status-state', 'critical', 'tree-single-status-stable-owner', 'Owner tree row should stay Critical after the follow-up title edit.');
    await expectContainsTextWithFailure(ownerPage, test.info(), `[data-task-row-id="${state.task.id}"]`, 'Realtime Task After Status', 'tree-single-status-title-owner', 'Owner should also receive the follow-up title change.');
    await focusTreeTask(ownerPage, state.task.id, 'Owner sees critical status after follow-up edit');
    await steps.multiStep('Verify the owner browser still shows Critical after the title edit, with the new title visible too.', [
      { name: 'owner', page: ownerPage },
    ]);

    await ownerContext.close();
    await memberContext.close();
  });

  test('multi-status host does not pick up single-status classes after my-status changes', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['tree', 'todo', 'status', 'multi-status', 'regression']);
    const state = await fetchSeedState(request);

    await login(page, state.owner.email, state.owner.password);
    await patchTask(page, state.task.id, { status_mode: 'multi' });

    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);
    const treeMultiButton = page.locator(`[data-task-row-id="${state.task.id}"] [data-task-status-host="${state.task.id}"] .task-status-multi-button`).first();
    await expect(treeMultiButton).toHaveCount(1);
    await expect(treeMultiButton).not.toHaveClass(/status-editable/);
    await expect(treeMultiButton).not.toHaveClass(/editable/);

    await patchTask(page, state.task.id, { user_status: 'complete', status_user_id: state.owner.id });
    await expect(treeMultiButton).toHaveCount(1);
    await expect(treeMultiButton).not.toHaveClass(/status-editable/);
    await expect(treeMultiButton).not.toHaveClass(/editable/);
    await steps.step('Switch the seeded task into multi-status mode, change only the viewer status, and verify the Tree multi-status button does not pick up single-status classes.', page);

    await page.goto('/todo');
    const todoMultiButton = page.locator(`.todo-item[data-task-id="${state.task.id}"] [data-task-status-host="${state.task.id}"] .task-status-multi-button`).first();
    await expect(todoMultiButton).toHaveCount(1);
    await expect(todoMultiButton).not.toHaveClass(/status-editable/);
    await expect(todoMultiButton).not.toHaveClass(/editable/);
    await steps.step('Open Todo and verify the same multi-status host stays a proper multi-status button there as well.', page);
  });

  test('tree shows project and group descriptions in the board layout', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['tree', 'descriptions', 'project', 'group']);
    const state = await fetchSeedState(request);

    await login(page, state.owner.email, state.owner.password);
    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);

    await expectContainsTextWithFailure(
      page,
      test.info(),
      `[data-tree-project-board="${state.project.id}"] [data-project-description="${state.project.id}"]`,
      'Realtime project description for the tree board.',
      'tree-project-description-visible',
      'The project description should render below the project header and above the mode tabs.'
    );
    await expectContainsTextWithFailure(
      page,
      test.info(),
      `.group-block[data-group-id="${state.group.id}"] [data-group-description="${state.group.id}"]`,
      'Realtime group description for the tree board.',
      'tree-group-description-visible',
      'The group description should render below the group title and above the task table.'
    );
    await steps.step('Open Tree on the seeded realtime project and verify both the project and group descriptions are visible in the board layout.', page);
  });

  test('tree group description updates live for another user', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['socket', 'tree', 'group', 'description']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);
    await ownerPage.goto(`/tree/project/${state.project.id}`);
    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(ownerPage, state.project.id, state.task.id);
    await waitForTreeProjectReady(memberPage, state.project.id, state.task.id);

    await expectContainsTextWithFailure(
      ownerPage,
      test.info(),
      `.group-block[data-group-id="${state.group.id}"] [data-group-description="${state.group.id}"]`,
      'Realtime group description for the tree board.',
      'tree-group-description-initial-owner',
      'The receiving browser should start with the seeded group description.'
    );

    await patchGroup(memberPage, state.group.id, {
      description: 'Live group description updated from another browser.',
      description_format: 'markdown',
    });
    await annotateLocator(
      memberPage,
      `.group-block[data-group-id="${state.group.id}"] [data-group-description="${state.group.id}"]`,
      'Member updated group description',
      ['The new group description should show immediately in the editing browser.']
    );
    await steps.multiStep('In the member browser, update the group description for the realtime group.', [
      { name: 'member', page: memberPage },
    ]);

    await expectContainsTextWithFailure(
      ownerPage,
      test.info(),
      `.group-block[data-group-id="${state.group.id}"] [data-group-description="${state.group.id}"]`,
      'Live group description updated from another browser.',
      'tree-group-description-live-owner',
      'The receiving browser should show the updated group description without a refresh.'
    );
    await annotateLocator(
      ownerPage,
      `.group-block[data-group-id="${state.group.id}"] [data-group-description="${state.group.id}"]`,
      'Owner received live group description update',
      ['The updated group description should appear without refreshing the Tree page.']
    );
    await steps.multiStep('Verify the owner browser receives the new group description immediately over realtime updates.', [
      { name: 'owner', page: ownerPage },
    ]);

    await ownerContext.close();
    await memberContext.close();
  });

  test('project context menu applies a group template', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['templates', 'groups', 'tree', 'settings']);
    const state = await fetchSeedState(request);

    await login(page, state.owner.email, state.owner.password);
    await page.goto('/account?section=templates');
    await page.locator('[data-group-template-create-form] #group-template-title').fill('Semester Template');
    const createForm = page.locator('[data-group-template-create-form]');
    await createForm.locator('input[name="task_title"]').first().fill('Draft outline');
    await createForm.locator('textarea[name="task_description"]').first().fill('Write the **initial** outline.');
    await createForm.locator('[data-group-template-add-task]').click();
    await expect(createForm.locator('input[name="task_title"]')).toHaveCount(2);
    await createForm.locator('input[name="task_title"]').nth(1).fill('Review budget');
    await createForm.locator('textarea[name="task_description"]').nth(1).fill('Confirm the budget assumptions.');
    await createForm.locator('button[type="submit"]').click();
    const createdTemplateCard = page.locator('[data-group-template-card]').first();
    await expect(createdTemplateCard.locator('input[name="title"]')).toHaveValue('Semester Template');
    await expect(createdTemplateCard.locator('input[name="task_title"]').first()).toHaveValue('Draft outline');
    await expect(createdTemplateCard.locator('textarea[name="task_description"]').first()).toHaveValue('Write the **initial** outline.');
    await steps.step('Create a private group template in Settings with two task rows.', page);

    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);
    const projectRow = page.locator(`[data-tree-project-row="${state.project.id}"]`).first();
    await projectRow.click({ button: 'right' });
    const contextMenu = page.locator('#context-menu');
    const addGroup = contextMenu.locator('[data-action="add-group"]');
    const addGroupSubmenu = page.locator('#context-group-create-submenu');
    await expect(addGroup).toBeVisible();
    await addGroup.hover();
    await expect(addGroupSubmenu).toBeVisible();
    await expect(addGroupSubmenu.locator('[data-context-group-create-kind]')).toHaveCount(4);
    await expect.poll(async () => {
      const [menuBox, submenuBox] = await Promise.all([contextMenu.boundingBox(), addGroupSubmenu.boundingBox()]);
      return !!menuBox && !!submenuBox && submenuBox.x >= menuBox.x + menuBox.width - 5;
    }).toBe(true);
    await addGroupSubmenu.locator('[data-context-group-create-kind="template"]').click();
    await expect(page.locator('#group-template-modal')).toBeVisible();
    const applyResponsePromise = page.waitForResponse((response) => response.url().includes(`/api/projects/${state.project.id}/group-templates/`) && response.request().method() === 'POST');
    await page.locator('#group-template-list [data-apply-group-template]').filter({ hasText: 'Semester Template' }).click();
    const applyResponse = await applyResponsePromise;
    const applyPayload = await applyResponse.json();

    const templateGroup = page.locator('.group-block', {
      has: page.locator('.group-title-text', { hasText: 'Semester Template' }),
    }).first();
    await expect(templateGroup).toContainText('Draft outline');
    await expect(templateGroup).toContainText('Review budget');
    expect(applyPayload.tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: 'Draft outline', description: 'Write the **initial** outline.' }),
        expect.objectContaining({ title: 'Review budget', description: 'Confirm the budget assumptions.' }),
      ])
    );
    await steps.step('Open the project context menu in Tree, apply the template, and verify the new group and its tasks render immediately.', page);
  });

  test('group add menu opens the Canvas URL importer', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['canvas', 'groups', 'tree']);
    const state = await fetchSeedState(request);
    const canvasUrl = 'https://canvas.example.edu/courses/129714/assignments';
    let submittedPayload = null;

    await page.route(`**/api/projects/${state.project.id}/canvas-groups`, async (route) => {
      submittedPayload = route.request().postDataJSON();
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          group: {
            id: 99001,
            project_id: state.project.id,
            name: 'Canvas Course',
            position: 99,
            specialty_type: 'canvas',
            canvas: { source_url: canvasUrl },
          },
          tasks: [],
          sync: { created: 0, updated: 0, removed: 0, total: 0 },
        }),
      });
    });

    await login(page, state.owner.email, state.owner.password);
    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);
    const addGroupButton = page.locator('.group-insert-wrap:not(.disabled) .group-insert-btn').last();
    await addGroupButton.click();
    await expect(page.locator('#group-create-menu')).toBeVisible();
    await expect(page.locator('#group-create-menu [data-group-create-kind]')).toHaveCount(4);
    await page.locator('#group-create-menu [data-group-create-kind="canvas"]').click();
    await expect(page.locator('#canvas-group-modal')).toBeVisible();
    await page.locator('#canvas-group-url').fill(canvasUrl);
    await page.locator('#canvas-group-submit').click();
    await expect.poll(() => submittedPayload).toEqual({ url: canvasUrl });
    await expect(page.locator('#canvas-group-modal')).toBeHidden();
    await steps.step('Choose Canvas from an inline Add group menu and submit the public assignments URL.', page);
  });

  test('Canvas group settings expose source and refresh now', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['canvas', 'groups', 'settings']);
    const state = await fetchSeedState(request);
    const canvasUrl = 'https://canvas.example.edu/courses/129714/assignments';
    let refreshRequested = false;

    await page.route(`**/api/groups/${state.group.id}`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: state.group.id,
          project_id: state.project.id,
          name: state.group.name,
          description: '',
          description_format: 'markdown',
          rendered_description: '',
          links: [canvasUrl],
          specialty_type: 'canvas',
          canvas: {
            source_url: canvasUrl,
            last_synced_at: '2026-09-02T16:00:00',
            sync_error: null,
            refresh_interval_hours: 24,
          },
        }),
      });
    });
    await page.route(`**/api/groups/${state.group.id}/canvas/refresh`, async (route) => {
      refreshRequested = true;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          group: {
            id: state.group.id,
            project_id: state.project.id,
            name: state.group.name,
            specialty_type: 'canvas',
            canvas: {
              source_url: canvasUrl,
              last_synced_at: '2026-09-02T17:00:00',
              sync_error: null,
            },
          },
          tasks: [],
          removed_task_ids: [],
          sync: { created: 0, updated: 1, removed: 0, total: 1 },
        }),
      });
    });

    await login(page, state.owner.email, state.owner.password);
    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);
    await page.locator(`.group-block[data-group-id="${state.group.id}"] [data-open-entity="settings"]`).click();
    await expect(page.locator('#canvas-group-settings')).toBeVisible();
    await expect(page.locator('#canvas-group-settings-source')).toHaveAttribute('href', canvasUrl);
    await page.locator('#canvas-group-settings-refresh').click();
    await expect.poll(() => refreshRequested).toBe(true);
    await expect(page.locator('#canvas-group-settings-status')).toContainText('Updated 1 assignments.');
    await steps.step('Open Canvas group settings and refresh its published assignments on demand.', page);
  });

  test('group add menu opens the Google Drive comment importer', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['google-drive', 'groups', 'tree']);
    const state = await fetchSeedState(request);
    const driveUrl = 'https://docs.google.com/document/d/drive-file-12345/edit';
    let submittedPayload = null;

    await page.route('**/api/google/drive/status', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ connected: true, picker_configured: true }),
      });
    });
    await page.route(`**/api/projects/${state.project.id}/google-drive-groups`, async (route) => {
      submittedPayload = route.request().postDataJSON();
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          group: {
            id: 99002,
            project_id: state.project.id,
            name: 'Review Document',
            position: 100,
            specialty_type: 'google_drive',
            google_drive: { file_id: 'drive-file-12345', source_url: driveUrl },
          },
          tasks: [],
          sync: { created: 0, updated: 0, removed: 0, total: 0, scanned: 0, full_sync: true },
        }),
      });
    });

    await login(page, state.owner.email, state.owner.password);
    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);
    await page.locator('.group-insert-wrap:not(.disabled) .group-insert-btn').last().click();
    await page.locator('#group-create-menu [data-group-create-kind="google-drive"]').click();
    await expect(page.locator('#google-drive-group-modal')).toBeVisible();
    await expect(page.locator('#google-drive-group-picker')).toContainText('Choose from Google Drive');
    await expect(page.locator('#google-drive-group-submit')).toContainText('Use link');
    await page.locator('#google-drive-group-url').fill(driveUrl);
    await page.locator('#google-drive-group-submit').click();
    await expect.poll(() => submittedPayload).toEqual({ url: driveUrl });
    await expect(page.locator('#google-drive-group-modal')).toBeHidden();
    await steps.step('Choose Google Drive from Add group and submit an authorized Drive file URL.', page);
  });

  test('Google Picker selection immediately creates the Drive group', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['google-drive', 'groups', 'picker']);
    const state = await fetchSeedState(request);
    const driveFile = {
      id: 'drive-picker-file-12345',
      name: 'Picker Review Document',
      url: 'https://docs.google.com/document/d/drive-picker-file-12345/edit',
    };
    let submittedPayload = null;

    await installFakeGooglePicker(page, driveFile);
    await page.route('**/api/google/drive/status', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ connected: true, picker_configured: true }),
      });
    });
    await page.route('**/api/google/drive/picker-token', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ oauth_token: 'picker-token', developer_key: 'picker-key', app_id: '123456789' }),
      });
    });
    await page.route(`**/api/projects/${state.project.id}/google-drive-groups`, async (route) => {
      submittedPayload = route.request().postDataJSON();
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          group: {
            id: 99003,
            project_id: state.project.id,
            name: driveFile.name,
            position: 101,
            specialty_type: 'google_drive',
            google_drive: { file_id: driveFile.id, source_url: driveFile.url },
          },
          tasks: [],
          sync: { created: 0, updated: 0, removed: 0, total: 0, scanned: 0, full_sync: true },
        }),
      });
    });

    await login(page, state.owner.email, state.owner.password);
    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);
    await page.locator('.group-insert-wrap:not(.disabled) .group-insert-btn').last().click();
    await page.locator('#group-create-menu [data-group-create-kind="google-drive"]').click();
    await expect(page.locator('#google-drive-group-modal')).toBeVisible();
    await page.locator('#google-drive-group-picker').click();
    await expect.poll(() => page.evaluate(() => window.__drivePickerOpenedWithTerminModalHidden)).toBe(true);
    await expect.poll(() => submittedPayload).toEqual({ file_id: driveFile.id });
    await expect(page.locator('#google-drive-group-modal')).toBeHidden();
    await steps.step('Select a file in Google Picker and verify that selection creates the Drive group.', page);
  });

  test('disconnected Drive group flow opens OAuth and resumes in Picker', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['google-drive', 'groups', 'oauth', 'picker']);
    const state = await fetchSeedState(request);
    const driveFile = {
      id: 'drive-after-oauth-12345',
      name: 'Connected Review Document',
      url: 'https://docs.google.com/document/d/drive-after-oauth-12345/edit',
    };
    let connected = false;
    let submittedPayload = null;

    await installFakeGooglePicker(page, driveFile);
    await page.addInitScript(() => {
      const popup = {
        closed: false,
        location: { href: '' },
        close() { this.closed = true; },
      };
      window.open = (url) => {
        window.__driveConnectPopupUrl = url;
        popup.location.href = url;
        popup.closed = false;
        return popup;
      };
    });
    await page.route('**/api/google/drive/status', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          connected,
          picker_configured: true,
          connect_url: '/connect/google/drive?popup=1',
        }),
      });
    });
    await page.route('**/api/google/drive/picker-token', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ oauth_token: 'picker-token', developer_key: 'picker-key', app_id: '123456789' }),
      });
    });
    await page.route(`**/api/projects/${state.project.id}/google-drive-groups`, async (route) => {
      submittedPayload = route.request().postDataJSON();
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          group: {
            id: 99004,
            project_id: state.project.id,
            name: driveFile.name,
            position: 102,
            specialty_type: 'google_drive',
            google_drive: { file_id: driveFile.id, source_url: driveFile.url },
          },
          tasks: [],
          sync: { created: 0, updated: 0, removed: 0, total: 0, scanned: 0, full_sync: true },
        }),
      });
    });

    await login(page, state.owner.email, state.owner.password);
    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);
    await page.evaluate(() => window.__refreshGoogleDriveConnectionState());
    await page.locator('.group-insert-wrap:not(.disabled) .group-insert-btn').last().click();
    await page.locator('#group-create-menu [data-group-create-kind="google-drive"]').click();
    await expect(page.locator('#google-drive-group-modal')).toBeHidden();
    await expect.poll(() => page.evaluate(() => window.__driveConnectPopupUrl)).toContain('/connect/google/drive?popup=1');

    connected = true;
    await page.evaluate(() => {
      window.postMessage({ type: 'termin:google-drive-connected', connected: true }, window.location.origin);
    });
    await expect.poll(() => page.evaluate(() => window.__drivePickerOpenedWithTerminModalHidden)).toBe(true);
    await expect.poll(() => submittedPayload).toEqual({ file_id: driveFile.id });
    await expect(page.locator('#google-drive-group-modal')).toBeHidden();
    await steps.step('Start a Drive group while disconnected, complete OAuth, and continue directly through Picker.', page);
  });

  test('Google Drive group settings expose source and refresh now', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['google-drive', 'groups', 'settings']);
    const state = await fetchSeedState(request);
    const driveUrl = 'https://docs.google.com/document/d/drive-file-12345/edit';
    let refreshRequested = false;

    await page.route(`**/api/groups/${state.group.id}`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: state.group.id,
          project_id: state.project.id,
          name: 'Review Document',
          description: '',
          description_format: 'markdown',
          rendered_description: '',
          links: [driveUrl],
          specialty_type: 'google_drive',
          google_drive: {
            file_id: 'drive-file-12345',
            source_url: driveUrl,
            last_synced_at: '2026-09-05T16:00:00',
            sync_error: null,
            refresh_interval_seconds: 30,
          },
        }),
      });
    });
    await page.route(`**/api/groups/${state.group.id}/google-drive/refresh`, async (route) => {
      refreshRequested = true;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          group: {
            id: state.group.id,
            project_id: state.project.id,
            name: 'Review Document',
            specialty_type: 'google_drive',
            google_drive: {
              file_id: 'drive-file-12345',
              source_url: driveUrl,
              last_synced_at: '2026-09-05T17:00:00',
              sync_error: null,
            },
          },
          tasks: [],
          removed_task_ids: [],
          sync: { created: 0, updated: 1, removed: 0, total: 1, scanned: 1, full_sync: true },
        }),
      });
    });

    await login(page, state.owner.email, state.owner.password);
    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);
    await page.locator(`.group-block[data-group-id="${state.group.id}"] [data-open-entity="settings"]`).click();
    await expect(page.locator('#google-drive-group-settings')).toBeVisible();
    await expect(page.locator('#google-drive-group-settings-source')).toHaveAttribute('href', driveUrl);
    await page.locator('#google-drive-group-settings-refresh').click();
    await expect.poll(() => refreshRequested).toBe(true);
    await expect(page.locator('#google-drive-group-settings-status')).toContainText('Updated 1 comments.');
    await steps.step('Open Google Drive group settings and refresh comments on demand.', page);
  });

  test('Drive group header refreshes inline and keeps imported due dates editable', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['google-drive', 'groups', 'refresh', 'due-date']);
    const state = await fetchSeedState(request);
    let lastSyncedAt = new Date(Date.now() - (5 * 60 * 1000)).toISOString();
    let refreshRequested = false;

    await page.route(`**/api/projects/${state.project.id}/tree_snapshot*`, async (route) => {
      const response = await route.fetch();
      const payload = await response.json();
      const group = payload.groups.find((item) => Number(item.id) === Number(state.group.id));
      group.specialty_type = 'google_drive';
      group.google_drive = {
        file_id: 'drive-header-file-12345',
        source_url: 'https://docs.google.com/document/d/drive-header-file-12345/edit',
        last_synced_at: lastSyncedAt,
        sync_error: null,
      };
      const task = group.tasks.find((item) => Number(item.id) === Number(state.task.id));
      task.locked = true;
      await route.fulfill({
        status: response.status(),
        contentType: 'application/json',
        body: JSON.stringify(payload),
      });
    });
    await page.route(`**/api/groups/${state.group.id}/google-drive/refresh`, async (route) => {
      refreshRequested = true;
      lastSyncedAt = new Date().toISOString();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          group: {
            id: state.group.id,
            project_id: state.project.id,
            name: state.group.name,
            specialty_type: 'google_drive',
            google_drive: {
              file_id: 'drive-header-file-12345',
              last_synced_at: lastSyncedAt,
              sync_error: null,
            },
          },
          tasks: [],
          removed_task_ids: [],
          sync: { created: 0, updated: 0, removed: 0, total: 0, scanned: 1, full_sync: true },
        }),
      });
    });

    await login(page, state.owner.email, state.owner.password);
    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);
    const groupBlock = page.locator(`.group-block[data-group-id="${state.group.id}"]`);
    const refreshControl = groupBlock.locator(`[data-specialty-refresh-group="${state.group.id}"]`);
    await expect(refreshControl.locator('[data-specialty-refresh-age]')).toContainText('5 min ago');

    const dueInput = groupBlock.locator(`.due-input[data-task-id="${state.task.id}"]`);
    await expect(dueInput).toBeEnabled();
    await groupBlock.locator(`[data-task-row-id="${state.task.id}"] [data-due-cell]`).click();
    await expect(page.locator('.due-mode-menu')).toBeVisible();
    await page.locator('.due-mode-menu [data-due-mode-action="date"]').click();

    await refreshControl.locator('[data-specialty-refresh-trigger]').click();
    await expect.poll(() => refreshRequested).toBe(true);
    await expect(refreshControl.locator('[data-specialty-refresh-age]')).toContainText('0 min ago');
    await steps.step('Refresh a Drive group from its header and open the date picker on a locked imported task.', page);
  });

  test('Drive-managed tasks are excluded from problem tasks', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['google-drive', 'problems']);
    const state = await fetchSeedState(request);

    await page.route('**/api/dashboard-bootstrap', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      const dashboard = body.dashboard || body;
      const group = dashboard.entities.groups[String(state.group.id)];
      const task = dashboard.entities.tasks[String(state.task.id)];
      group.specialty_type = 'google_drive';
      group.google_drive = { file_id: 'drive-problem-file-12345', last_synced_at: new Date().toISOString() };
      task.assignments = [];
      task.assignee_mode = 'default';
      task.due_at = null;
      task.due_mode = 'none';
      task.locked = true;
      await route.fulfill({
        status: response.status(),
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
    });

    await login(page, state.owner.email, state.owner.password);
    await page.goto('/problems');
    await expect(page.locator('[data-problems-list]')).toBeVisible();
    await expect(page.locator(`[data-problem-task-id="${state.task.id}"]`)).toHaveCount(0);
    await steps.step('Verify a Drive-managed task with no date or assignee does not enter the Problems view.', page);
  });

  test('email collaborator invite accepts from the magic link page', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['collaborator', 'email', 'invite']);
    const state = await fetchSeedState(request);

    await page.goto(`/invites/${state.collaborator_invite.token}`);
    await expectContainsTextWithFailure(
      page,
      test.info(),
      '.panel',
      'Email Collaborator Invite',
      'collaborator-invite-page-task',
      'The invite landing page should show the task title for the emailed collaborator.'
    );
    await page.locator('button[name="action"][value="accept"]').click();
    await expectContainsTextWithFailure(
      page,
      test.info(),
      '.panel',
      'already accepted',
      'collaborator-invite-accepted',
      'Accepting the invite should transition the page into the accepted state.'
    );
    await expect(page.locator('a[href*="/collaborators/"]')).toHaveCount(1);
    await steps.step('Open the emailed invite link, accept it, and verify the invite page reflects the accepted state with a collaborator portal link.', page);
  });

  test('email collaborator portal can mark an email assignment complete and undo it', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['collaborator', 'email', 'portal']);
    const state = await fetchSeedState(request);

    await page.goto(`/collaborators/${state.collaborator.access_token}`);
    const collaboratorRow = page.locator(`[data-collab-task-row="${state.collaborator_assignment_task.id}"]`).first();
    await expectContainsTextWithFailure(
      page,
      test.info(),
      `[data-collab-task-row="${state.collaborator_assignment_task.id}"]`,
      'Email Collaborator Assignment',
      'collaborator-portal-task-visible',
      'The collaborator portal should show the email-only assignment row.'
    );
    await expect(collaboratorRow.locator('button[name="action"][value="complete"]')).toBeDisabled();

    await collaboratorRow.locator('button[name="action"][value="accept"]').click();
    await expect(collaboratorRow.locator('button[name="action"][value="complete"]')).toBeEnabled();
    await collaboratorRow.locator('button[name="action"][value="complete"]').click();
    await expect(collaboratorRow).toHaveClass(/complete/);
    await expect(collaboratorRow.locator('button[name="action"][value="accept"]')).toHaveCount(0);
    await expect(collaboratorRow.locator('button[name="action"][value="decline"]')).toHaveCount(0);
    await expect(collaboratorRow.locator('button[name="action"][value="uncomplete"]')).toHaveCount(1);

    await collaboratorRow.locator('button[name="action"][value="uncomplete"]').click();
    await expect(collaboratorRow).not.toHaveClass(/complete/);
    await expect(collaboratorRow.locator('button[name="action"][value="accept"]')).toHaveCount(1);
    await expect(collaboratorRow.locator('button[name="action"][value="decline"]')).toHaveCount(1);
    await expect(collaboratorRow.locator('button[name="action"][value="complete"]')).toHaveCount(1);
    await expect(collaboratorRow.locator('button[name="action"][value="complete"]')).toBeEnabled();
    await steps.step('Open the collaborator portal, confirm Mark complete is disabled until Accept is selected, then mark complete and verify Accept/Decline disappear until the task is uncompleted.', page);
  });

  test('email collaborator portal still loads after task description changes', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['collaborator', 'email', 'portal', 'description']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const collaboratorContext = await browser.newContext();
    const collaboratorPage = await collaboratorContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await patchTask(ownerPage, state.collaborator_assignment_task.id, {
      description: 'Updated plain text description for collaborator portal.\n\nSecond paragraph after edit.',
      description_format: 'plain',
    });
    await steps.step('As the owner, update the shared collaborator task description to plain text with multiple paragraphs.', ownerPage);

    await collaboratorPage.goto(`/collaborators/${state.collaborator.access_token}`);
    const collaboratorRowSelector = `[data-collab-task-row="${state.collaborator_assignment_task.id}"]`;
    await expectContainsTextWithFailure(
      collaboratorPage,
      test.info(),
      collaboratorRowSelector,
      'Email Collaborator Assignment',
      'collaborator-portal-description-task-visible',
      'The collaborator portal should still load the shared task row after the owner edits its description.'
    );
    await expectContainsTextWithFailure(
      collaboratorPage,
      test.info(),
      `${collaboratorRowSelector} .collab-description`,
      'Updated plain text description for collaborator portal.',
      'collaborator-portal-description-visible',
      'The collaborator portal should render the updated plain text description instead of failing to load.'
    );
    await steps.step('Open the collaborator portal and verify the task row and updated description both render after the owner edit.', collaboratorPage);

    await ownerContext.close();
    await collaboratorContext.close();
  });

  test('email collaborator portal shows ASAP for asap due mode', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['collaborator', 'email', 'portal', 'due-mode']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const collaboratorContext = await browser.newContext();
    const collaboratorPage = await collaboratorContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await patchTask(ownerPage, state.collaborator_assignment_task.id, {
      due_mode: 'asap',
      due_at: '',
    });
    await steps.step('As the owner, change the shared collaborator task due mode to ASAP.', ownerPage);

    await collaboratorPage.goto(`/collaborators/${state.collaborator.access_token}`);
    await expectContainsTextWithFailure(
      collaboratorPage,
      test.info(),
      `[data-collab-task-row="${state.collaborator_assignment_task.id}"] .collab-due`,
      'ASAP',
      'collaborator-portal-asap-visible',
      'The collaborator portal should show ASAP when the shared task due mode is ASAP.'
    );
    await steps.step('Open the collaborator portal and verify the task row shows ASAP instead of falling back to Created.', collaboratorPage);

    await ownerContext.close();
    await collaboratorContext.close();
  });

  test('email collaborator portal orders asap first, then dated, then undated by table order', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['collaborator', 'email', 'portal', 'ordering']);
    const state = await fetchSeedState(request);

    await page.goto(`/collaborators/${state.collaborator.access_token}`);
    const titles = await page.locator('[data-collab-task-row] .collab-title > span:first-child').allTextContents();
    expect(titles.indexOf('Email Collaborator ASAP')).toBeGreaterThanOrEqual(0);
    expect(titles.indexOf('Email Collaborator Due Soon')).toBeGreaterThanOrEqual(0);
    expect(titles.indexOf('Email Collaborator Assignment')).toBeGreaterThanOrEqual(0);
    expect(titles.indexOf('Email Collaborator Followup')).toBeGreaterThanOrEqual(0);
    expect(titles.indexOf('Email Collaborator ASAP')).toBeLessThan(titles.indexOf('Email Collaborator Due Soon'));
    expect(titles.indexOf('Email Collaborator Due Soon')).toBeLessThan(titles.indexOf('Email Collaborator Assignment'));
    expect(titles.indexOf('Email Collaborator Assignment')).toBeLessThan(titles.indexOf('Email Collaborator Followup'));
    await steps.step('Open the collaborator portal and verify tasks are ordered with ASAP first, then dated tasks, then undated tasks in project-table order.', page);
  });

  test('email collaborator portal reorders live after socket updates', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['collaborator', 'email', 'portal', 'socket', 'ordering']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const collaboratorContext = await browser.newContext();
    const collaboratorPage = await collaboratorContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await collaboratorPage.goto(`/collaborators/${state.collaborator.access_token}`);
    const initialTitles = await collaboratorPage.locator('[data-collab-task-row] .collab-title > span:first-child').allTextContents();
    expect(initialTitles.indexOf('Email Collaborator Due Soon')).toBeLessThan(initialTitles.indexOf('Email Collaborator Assignment'));
    await steps.step('Open the collaborator portal and confirm the dated task starts below the existing ASAP task but above undated tasks.', collaboratorPage);

    await patchTask(ownerPage, state.collaborator_dated_task.id, {
      due_mode: 'asap',
      due_at: '',
    });
    await collaboratorPage.waitForFunction(() => {
      const titles = Array.from(document.querySelectorAll('[data-collab-task-row] .collab-title > span:first-child')).map((node) => (node.textContent || '').trim());
      return titles[0] === 'Email Collaborator ASAP' && titles[1] === 'Email Collaborator Due Soon';
    });
    const updatedTitles = await collaboratorPage.locator('[data-collab-task-row] .collab-title > span:first-child').allTextContents();
    expect(updatedTitles.indexOf('Email Collaborator Due Soon')).toBeLessThan(updatedTitles.indexOf('Email Collaborator Assignment'));
    await steps.step('Change the dated task to ASAP in the owner browser and verify the collaborator portal reorders it immediately after the existing ASAP row.', collaboratorPage);

    await ownerContext.close();
    await collaboratorContext.close();
  });

  test('email collaborator actions notify the owner dashboard', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['collaborator', 'email', 'notifications', 'dashboard']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const collaboratorContext = await browser.newContext();
    const collaboratorPage = await collaboratorContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await ownerPage.waitForURL('**/dashboard');
    const initialNotificationState = await fetchNotificationState(ownerPage);
    expect(initialNotificationState.ok).toBeTruthy();
    const initialRegularCount = Number((initialNotificationState.data && initialNotificationState.data.unread_regular_total) || 0);
    await steps.step('Open the owner dashboard and capture the starting unread regular notification count.', ownerPage);

    await collaboratorPage.goto(`/collaborators/${state.collaborator.access_token}`);
    const collaboratorRow = collaboratorPage.locator(`[data-collab-task-row="${state.collaborator_asap_task.id}"]`).first();
    await collaboratorRow.locator('button[name="action"][value="accept"]').click();
    await collaboratorRow.locator('button[name="action"][value="complete"]').click();
    await steps.step('In the email collaborator portal, accept and complete the ASAP collaborator task.', collaboratorPage);

    await waitForRegularNotificationCount(ownerPage, initialRegularCount + 1);
    await ownerPage.locator('[data-notification-kind="regular"] [data-notifications-trigger]').click();
    await expectContainsTextWithFailure(
      ownerPage,
      test.info(),
      '[data-notification-kind="regular"] .notifications-menu',
      'Email Collaborator ASAP',
      'email-collaborator-owner-notification-task',
      'The owner should receive a regular notification mentioning the email collaborator task title.'
    );
    await expectContainsTextWithFailure(
      ownerPage,
      test.info(),
      '[data-notification-kind="regular"] .notifications-menu',
      'Email Collaborator',
      'email-collaborator-owner-notification-actor',
      'The owner notification menu should identify the email collaborator actor.'
    );
    await steps.step('Verify the owner dashboard receives a new regular notification for the collaborator completion, including the task title and actor name.', ownerPage);

    await ownerContext.close();
    await collaboratorContext.close();
  });

  test('converted collaborator account actions notify the owner and render as account badges', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['collaborator', 'conversion', 'notifications', 'tree', 'assignments']);
    const state = await fetchSeedState(request);

    const ownerContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const collaboratorContext = await browser.newContext();
    const collaboratorPage = await collaboratorContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await ownerPage.waitForURL('**/dashboard');
    await collaboratorPage.goto(`/collaborators/${state.collaborator.access_token}`);
    const portalRow = collaboratorPage.locator(`[data-collab-task-row="${state.collaborator_assignment_task.id}"]`).first();
    await portalRow.locator('button[name="action"][value="accept"]').click();
    await portalRow.locator('button[name="action"][value="complete"]').click();
    await steps.step('Start from the email-only collaborator state and complete one shared task in the collaborator portal.', collaboratorPage);

    const conversion = await convertCollaborator(request);
    const convertedUser = conversion.user;
    expect(convertedUser).toBeTruthy();
    await steps.step('Use the e2e conversion helper to convert the collaborator email into a full account and migrate assignment state.', ownerPage);

    const ownerInitialNotificationState = await fetchNotificationState(ownerPage);
    expect(ownerInitialNotificationState.ok).toBeTruthy();
    const ownerInitialRegularCount = Number((ownerInitialNotificationState.data && ownerInitialNotificationState.data.unread_regular_total) || 0);

    const convertedContext = await browser.newContext();
    const convertedPage = await convertedContext.newPage();
    await login(convertedPage, convertedUser.email, convertedUser.password);
    await convertedPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(convertedPage, state.project.id, state.task.id);
    await patchTask(convertedPage, state.collaborator_dated_task.id, { status: 'critical' });
    await steps.step('Sign in as the converted collaborator account and update another shared task from the Tree view.', convertedPage);

    await waitForRegularNotificationCount(ownerPage, ownerInitialRegularCount + 1);

    await ownerPage.locator('[data-notification-kind="regular"] [data-notifications-trigger]').click();
    await expectContainsTextWithFailure(
      ownerPage,
      test.info(),
      '[data-notification-kind="regular"] .notifications-menu',
      'Email Collaborator Due Soon',
      'converted-collaborator-owner-notification-task',
      'The owner should receive a notification for the converted collaborator account action.'
    );
    await expectContainsTextWithFailure(
      ownerPage,
      test.info(),
      '[data-notification-kind="regular"] .notifications-menu',
      'Email Collaborator',
      'converted-collaborator-owner-notification-actor',
      'The owner notification menu should identify the converted collaborator account actor.'
    );

    await ownerPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(ownerPage, state.project.id, state.task.id);
    await expectTreeAssignmentsWithFailure(
      ownerPage,
      test.info(),
      state.collaborator_dated_task.id,
      ['Email Collaborator'],
      'converted-collaborator-tree-assignment-badge',
      'After conversion, the collaborator should render as an account assignee badge in the tree row.'
    );
    await focusTreeTask(ownerPage, state.collaborator_dated_task.id, 'Owner sees converted collaborator assignee badge', [
      'The assignee badges should now include the converted collaborator as an account user.',
    ]);
    await steps.step('Verify the owner sees both a new regular notification and a proper tree-row assignee badge for the converted collaborator account.', ownerPage);

    await ownerContext.close();
    await collaboratorContext.close();
    await convertedContext.close();
  });

  test('tree single-status control updates its button state after each inline change', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['tree', 'status', 'single-status', 'ui']);
    const state = await fetchSeedState(request);

    await login(page, state.owner.email, state.owner.password);
    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);
    await expectTreeAssignmentsWithFailure(page, test.info(), state.task.id, ['Owner', 'Member'], 'tree-inline-status-initial-assignments', 'The seed task should start with both assignee badges visible.');
    await focusTreeTask(page, state.task.id, 'Initial tree task status', ['This task starts as open before any inline status changes.']);
    await steps.step('Open /tree/project/1 as owner@example.com and locate the shared task row in the Tree board.', page);

    await setTreeTaskSingleStatus(page, state.task.id, 'critical');
    await waitForTreeTaskUiToSettle(page, state.task.id);
    await expectAttributeWithFailure(page, test.info(), `[data-task-row-id="${state.task.id}"]`, 'data-status-state', 'critical', 'tree-inline-status-critical-row', 'The Tree row should switch to Critical immediately after selecting Critical.');
    await expectContainsTextWithFailure(page, test.info(), `[data-task-row-id="${state.task.id}"] [data-task-status-host="${state.task.id}"]`, 'critical', 'tree-inline-status-critical-cell', 'The inline status control should read Critical after selecting it.');
    await expectTreeAssignmentsWithFailure(page, test.info(), state.task.id, ['Owner', 'Member'], 'tree-inline-status-critical-assignments', 'Changing only the status should not drop any assignee badges.');
    await focusTreeTask(page, state.task.id, 'Tree status after selecting Critical', ['The highlighted status control should now read Critical.', 'Both assignee badges should still be present.']);
    await steps.step('Use the inline status control to set the task to Critical, then verify the row and status button both update to Critical.', page);

    await setTreeTaskSingleStatus(page, state.task.id, 'complete');
    await waitForTreeTaskUiToSettle(page, state.task.id);
    await expectAttributeWithFailure(page, test.info(), `[data-task-row-id="${state.task.id}"]`, 'data-status-state', 'complete', 'tree-inline-status-complete-row', 'The Tree row should switch to Complete immediately after selecting Complete.');
    await expectContainsTextWithFailure(page, test.info(), `[data-task-row-id="${state.task.id}"] [data-task-status-host="${state.task.id}"]`, 'complete', 'tree-inline-status-complete-cell', 'The inline status control should read Complete after selecting it.');
    await expectTreeAssignmentsWithFailure(page, test.info(), state.task.id, ['Owner', 'Member'], 'tree-inline-status-complete-assignments', 'Changing only the status should not drop any assignee badges.');
    await focusTreeTask(page, state.task.id, 'Tree status after selecting Complete', ['The highlighted status control should now read Complete.', 'Both assignee badges should still be present.']);
    await steps.step('Use the same inline status control to set the task to Complete, then verify the row and status button both update to Complete.', page);

    await setTreeTaskSingleStatus(page, state.task.id, 'open');
    await waitForTreeTaskUiToSettle(page, state.task.id);
    await expectAttributeWithFailure(page, test.info(), `[data-task-row-id="${state.task.id}"]`, 'data-status-state', 'open', 'tree-inline-status-open-row', 'The Tree row should switch back to Open immediately after selecting Open.');
    await expectContainsTextWithFailure(page, test.info(), `[data-task-row-id="${state.task.id}"] [data-task-status-host="${state.task.id}"]`, 'open', 'tree-inline-status-open-cell', 'The inline status control should read Open after selecting it.');
    await expectTreeAssignmentsWithFailure(page, test.info(), state.task.id, ['Owner', 'Member'], 'tree-inline-status-open-assignments', 'Changing only the status should not drop any assignee badges.');
    await focusTreeTask(page, state.task.id, 'Tree status after selecting Open again', ['The highlighted status control should now be back to Open.', 'Both assignee badges should still be present.']);
    await steps.step('Set the same task back to Open and verify the row and status button return to the Open state.', page);
  });

  test('tree assignee suggestions stay inside the viewport for bottom rows', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['tree', 'assignee', 'menu', 'positioning']);
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);

    let targetTask = null;
    for (let index = 0; index < 12; index += 1) {
      targetTask = await createTask(page, {
        project_id: state.project.id,
        group_id: state.group.id,
        title: `Bottom assignee menu task ${index + 1}`,
        due_mode: 'none',
      });
    }

    await page.setViewportSize({ width: 1280, height: 520 });
    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, targetTask.id);
    const taskRow = page.locator(`[data-task-row-id="${targetTask.id}"]:visible`).first();
    await taskRow.evaluate((row) => row.scrollIntoView({ block: 'end', inline: 'nearest' }));
    const assignButton = taskRow.locator('.assign-add-btn:visible').first();
    await expect(assignButton).toBeVisible();
    await assignButton.click();

    const input = taskRow.locator('[data-assign-input="task"]').first();
    const menu = page.locator('.assign-suggest').first();
    await expect(menu).toBeVisible();
    await expect(menu).toHaveAttribute('data-placement', 'top');
    const geometry = await page.evaluate(({ taskId }) => {
      const row = document.querySelector(`[data-task-row-id="${taskId}"]`);
      const anchor = row && row.querySelector('[data-assign-input="task"]');
      const popup = document.querySelector('.assign-suggest');
      const anchorRect = anchor.getBoundingClientRect();
      const popupRect = popup.getBoundingClientRect();
      return {
        viewportHeight: document.documentElement.clientHeight,
        anchorTop: anchorRect.top,
        popupTop: popupRect.top,
        popupBottom: popupRect.bottom,
      };
    }, { taskId: String(targetTask.id) });
    expect(geometry.popupTop).toBeGreaterThanOrEqual(11);
    expect(geometry.popupBottom).toBeLessThanOrEqual(geometry.viewportHeight - 11);
    expect(geometry.popupBottom).toBeLessThanOrEqual(geometry.anchorTop);
    await steps.step('Open the assignee menu on the final visible Tree row and verify it flips above the input without leaving the viewport.', page);

    await input.press('Escape');
    await expect(menu).toHaveCount(0);
  });

  test('tree no-assignee selection is immediate and remains a single badge', async ({ page, request }) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    const task = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Tree no-assignee badge regression task',
      due_at: isoDateWithOffset(1),
      due_mode: 'date',
    });

    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, task.id);
    const taskRow = page.locator(`[data-task-row-id="${task.id}"]`).first();
    const assignments = taskRow.locator('.assignments').first();

    await page.evaluate((taskId) => {
      const container = document.querySelector(`[data-task-row-id="${taskId}"] .assignments`);
      window.__treeNoAssigneeBadgeCounts = [];
      const recordCount = () => {
        window.__treeNoAssigneeBadgeCounts.push(container.querySelectorAll('.no-assignee-badge').length);
      };
      window.__treeNoAssigneeObserver = new MutationObserver(recordCount);
      window.__treeNoAssigneeObserver.observe(container, { childList: true, subtree: true });
      recordCount();
    }, String(task.id));

    await page.route(`**/api/tasks/${task.id}`, async (route) => {
      if (route.request().method() === 'PATCH') {
        await new Promise((resolve) => setTimeout(resolve, 600));
      }
      await route.continue();
    });

    await assignments.locator('.assign-add-btn').click();
    const noAssigneeOption = page.locator('.assign-suggest .assign-suggest-no-assignee');
    await expect(noAssigneeOption).toBeVisible();
    const patchResponse = page.waitForResponse((response) => (
      response.request().method() === 'PATCH'
      && response.url().endsWith(`/api/tasks/${task.id}`)
    ));
    await noAssigneeOption.click();
    await page.waitForTimeout(150);
    const badgeCountBeforeResponse = await assignments.locator('.no-assignee-badge').count();
    await patchResponse;

    await page.evaluate((taskId) => {
      const currentTask = window.__dashboardTaskEntity(taskId);
      window.__renderTaskAssignments(taskId, currentTask.assignments || []);
      window.__renderTaskAssignments(taskId, currentTask.assignments || []);
    }, String(task.id));
    await page.waitForTimeout(100);

    const observedCounts = await page.evaluate(() => {
      window.__treeNoAssigneeObserver.disconnect();
      return window.__treeNoAssigneeBadgeCounts.slice();
    });
    expect(Math.max(...observedCounts)).toBe(1);
    expect(badgeCountBeforeResponse).toBe(1);
    const treeNoAssigneeBadge = assignments.locator('.no-assignee-badge');
    await expect(treeNoAssigneeBadge).toHaveCount(1);
    await expect(treeNoAssigneeBadge).toContainText('No assignee');
    await expect(treeNoAssigneeBadge).toHaveCSS('border-style', 'dashed');
    const noAssigneeColors = await treeNoAssigneeBadge.evaluate((badge) => {
      const icon = badge.querySelector('.badge-icon');
      const accentProbe = document.createElement('span');
      accentProbe.style.color = 'var(--accent)';
      document.body.appendChild(accentProbe);
      const accent = getComputedStyle(accentProbe).color;
      accentProbe.remove();
      return {
        border: getComputedStyle(badge).borderColor,
        iconBackground: getComputedStyle(icon).backgroundColor,
        accent,
      };
    });
    expect(noAssigneeColors.border).not.toBe(noAssigneeColors.accent);
    expect(noAssigneeColors.iconBackground).not.toBe(noAssigneeColors.accent);

    await taskRow.locator(`[data-open-settings="${task.id}"]`).click();
    await expect(page.locator('#discussion-drawer')).toHaveClass(/open/);
    await page.locator('[data-drawer-tab="settings"]').click();
    const drawerNoAssigneeRow = page.locator('#task-settings-assignments [data-assignee-intent="none"]');
    await expect(drawerNoAssigneeRow).toBeVisible();
    await expect(drawerNoAssigneeRow).toContainText('No assignee');
    await expect(drawerNoAssigneeRow).toContainText('Intentionally unassigned');
    await expect(drawerNoAssigneeRow.locator('[data-remove-assignee-intent]')).toBeEnabled();
    await page.locator('#discussion-close').click();
    await expect(page.locator('#discussion-drawer')).not.toHaveClass(/open/);

    const clearResponse = page.waitForResponse((response) => (
      response.request().method() === 'PATCH'
      && response.url().endsWith(`/api/tasks/${task.id}`)
    ));
    await treeNoAssigneeBadge.locator('[data-remove-assignee-intent]').click();
    await page.waitForTimeout(150);
    await expect(assignments.locator('.no-assignee-badge')).toHaveCount(0);
    await clearResponse;
    const clearedTask = await fetchTaskViaApi(page, task.id);
    expect(clearedTask.assignee_mode).toBe('default');
  });

  test('tree task reorder never reconciles through an older visible order', async ({ page, request }) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    const first = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Reorder stability first',
    });
    const second = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Reorder stability second',
    });
    const third = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Reorder stability third',
    });
    const trackedIds = [String(first.id), String(second.id), String(third.id)];
    const expectedOrder = [String(third.id), String(first.id), String(second.id)];

    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, third.id);
    await page.evaluate((ids) => {
      const row = document.querySelector(`[data-task-row-id="${ids[0]}"]`);
      const tbody = row.closest('tbody[data-task-dropzone="1"]');
      const readOrder = () => Array.from(tbody.querySelectorAll('tr[data-task-row-id]'))
        .map((taskRow) => taskRow.getAttribute('data-task-row-id'))
        .filter((taskId) => ids.includes(taskId));
      window.__treeReorderOrders = [readOrder()];
      window.__treeReorderFrameId = 0;
      window.__treeReorderObserver = new MutationObserver(() => {
        if (window.__treeReorderFrameId) return;
        window.__treeReorderFrameId = requestAnimationFrame(() => {
          window.__treeReorderFrameId = 0;
          window.__treeReorderOrders.push(readOrder());
        });
      });
      window.__treeReorderObserver.observe(tbody, { childList: true });
    }, trackedIds);

    await page.route(`**/api/tasks/${third.id}/move`, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 650));
      await route.continue();
    });
    const moveRequest = page.waitForRequest((req) => (
      req.method() === 'POST' && req.url().endsWith(`/api/tasks/${third.id}/move`)
    ));
    const moveResponse = page.waitForResponse((response) => (
      response.request().method() === 'POST'
      && response.url().endsWith(`/api/tasks/${third.id}/move`)
    ));
    const handle = page.locator(`[data-task-row-id="${third.id}"] [data-drag-task-handle]`);
    const target = page.locator(`[data-task-row-id="${first.id}"]`);
    const handleBox = await handle.boundingBox();
    const targetBox = await target.boundingBox();
    expect(handleBox).not.toBeNull();
    expect(targetBox).not.toBeNull();
    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + 3, { steps: 8 });
    await page.mouse.up();
    await moveRequest;

    const optimisticOrder = await page.evaluate((ids) => {
      const row = document.querySelector(`[data-task-row-id="${ids[0]}"]`);
      return Array.from(row.closest('tbody').querySelectorAll('tr[data-task-row-id]'))
        .map((taskRow) => taskRow.getAttribute('data-task-row-id'))
        .filter((taskId) => ids.includes(taskId));
    }, trackedIds);
    expect(optimisticOrder).toEqual(expectedOrder);
    await page.evaluate((ids) => {
      const row = document.querySelector(`[data-task-row-id="${ids[0]}"]`);
      window.__treeReorderOrders = [Array.from(row.closest('tbody').querySelectorAll('tr[data-task-row-id]'))
        .map((taskRow) => taskRow.getAttribute('data-task-row-id'))
        .filter((taskId) => ids.includes(taskId))];
      if (window.__treeReorderFrameId) cancelAnimationFrame(window.__treeReorderFrameId);
      window.__treeReorderFrameId = 0;
    }, trackedIds);

    await page.evaluate((staleTask) => {
      window.__applyTaskRowUpdate(staleTask);
    }, third);
    const orderAfterStaleSnapshot = await page.evaluate((ids) => {
      const row = document.querySelector(`[data-task-row-id="${ids[0]}"]`);
      return Array.from(row.closest('tbody').querySelectorAll('tr[data-task-row-id]'))
        .map((taskRow) => taskRow.getAttribute('data-task-row-id'))
        .filter((taskId) => ids.includes(taskId));
    }, trackedIds);

    await moveResponse;
    await page.waitForTimeout(250);
    const recordedOrders = await page.evaluate(() => {
      window.__treeReorderObserver.disconnect();
      return window.__treeReorderOrders.slice();
    });
    const firstOptimisticIndex = recordedOrders.findIndex((order) => (
      order.join(',') === expectedOrder.join(',')
    ));
    const regressedOrders = recordedOrders.slice(firstOptimisticIndex + 1).filter((order) => (
      order.length === trackedIds.length && order.join(',') !== expectedOrder.join(',')
    ));
    expect(orderAfterStaleSnapshot).toEqual(expectedOrder);
    expect(firstOptimisticIndex).toBeGreaterThanOrEqual(0);
    expect(regressedOrders).toEqual([]);
  });

  test('project Gantt infers only missing bounds from task deadlines', async ({ page, request }) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    const team = await page.request.post('/api/teams', {data: {name: 'Undated schedule'}});
    expect(team.ok()).toBeTruthy();
    const {project} = await team.json();
    await page.goto(`/tree/project/${project.id}`);
    const board = page.locator(`[data-tree-project-board="${project.id}"]`);
    await board.getByRole('button', {name: 'Gantt', exact: true}).click();
    const axis = board.locator('.project-gantt-axis-track');
    async function expectRange(start, end) {
      await expect(axis).toHaveAttribute('data-project-start-date', start);
      await expect(axis).toHaveAttribute('data-project-end-date', end);
    }
    async function setProjectDates(start, end) {
      const response = await page.request.patch(`/api/projects/${project.id}`, {data: {start_date: start, end_date: end}});
      expect(response.ok()).toBeTruthy();
    }
    await expectRange(isoDateWithOffset(-7), isoDateWithOffset(7));
    const first = await createTask(page, {project_id: project.id, title: 'First deadline', due_at: '2030-03-10'});
    await createTask(page, {project_id: project.id, title: 'Last deadline', due_at: '2030-04-02'});
    await expectRange('2030-03-03', '2030-04-09');
    await board.locator('[data-project-gantt-filter]').fill('First deadline');
    await expectRange('2030-03-03', '2030-04-09');
    await patchTask(page, first.id, {due_at: '2030-03-01'});
    await expectRange('2030-02-22', '2030-04-09');
    await setProjectDates('2030-03-05', null);
    await expectRange('2030-03-05', '2030-04-09');
    await setProjectDates(null, '2030-04-01');
    await expectRange('2030-02-22', '2030-04-01');
    await setProjectDates('2030-03-05', '2030-04-01');
    await expectRange('2030-03-05', '2030-04-01');
  });

  for (const view of ['project', 'todo']) {
    test(`${view} gantt track clicks set missing dates and preserve existing dates`, async ({ page, request }) => {
      test.setTimeout(60_000);
      await page.addInitScript(() => {
        const originalFetch = window.fetch.bind(window);
        window.fetch = (input, init) => {
          if (window.__rejectGanttDatePatch && init?.method === 'PATCH'
              && String(input) === window.__rejectGanttDatePatch) {
            window.__rejectGanttDatePatch = null;
            return Promise.resolve(new Response(JSON.stringify({ error: 'Test rejected date edit' }), {
              status: 409, headers: { 'Content-Type': 'application/json' },
            }));
          }
          return originalFetch(input, init);
        };
      });
      const state = await fetchSeedState(request);
      await login(page, state.owner.email, state.owner.password);
      const configured = await page.evaluate(async ({ projectId, start, end }) => {
        const response = await fetch(`/api/projects/${projectId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ start_date: start, end_date: end }),
        });
        return response.ok;
      }, { projectId: state.project.id, start: isoDateWithOffset(-2), end: isoDateWithOffset(30) });
      expect(configured).toBeTruthy();
      const task = await createTask(page, {
        project_id: state.project.id,
        group_id: state.group.id,
        title: 'Click to schedule Gantt task',
        assignee_email: state.owner.email,
        due_mode: 'none',
      });
      let panel;
      if (view === 'project') {
        await page.goto(`/tree/project/${state.project.id}`);
        await waitForTreeProjectReady(page, state.project.id, task.id);
        const board = page.locator(`[data-tree-project-board="${state.project.id}"]`);
        await board.locator('[data-project-mode-button="gantt"]').click();
        panel = board.locator('[data-project-gantt]');
      } else {
        await page.goto('/todo');
        await expect(page.locator('.todo-board[data-todo-client-board="1"]')).toHaveAttribute('data-todo-board-ready', '1');
        await page.locator('[data-todo-mode-trigger]').click();
        await page.locator('[data-todo-mode-option="gantt"]').click();
        panel = page.locator('[data-todo-gantt]');
      }
      const track = panel.locator(`[data-gantt-track][data-task-id="${task.id}"]`);
      async function pointAt(fraction) {
        await expect(async () => {
          await track.scrollIntoViewIfNeeded({ timeout: 1000 });
        }).toPass({ timeout: 5000 });
        const box = await track.boundingBox();
        const start = await track.getAttribute('data-project-start-date');
        const end = await track.getAttribute('data-project-end-date');
        const range = Math.round((Date.parse(end) - Date.parse(start)) / 86400000);
        return {
          x: box.x + box.width * fraction,
          // Above the small handle: the entire track must accept the click.
          y: box.y + 1,
          iso: new Date(Date.parse(start) + Math.round(range * fraction) * 86400000).toISOString().slice(0, 10),
        };
      }
      async function clickTrack(fraction) {
        const point = await pointAt(fraction);
        await page.mouse.click(point.x, point.y);
        return point.iso;
      }
      const due = await clickTrack(0.64);
      await expect(track).toHaveAttribute('data-task-due-date', new RegExp(`^${due}`));
      expect((await fetchTaskViaApi(page, task.id)).due_mode).toBe('date');
      await page.reload();
      if (view === 'project') {
        await waitForTreeProjectReady(page, state.project.id, task.id);
        await page.locator(`[data-tree-project-board="${state.project.id}"] [data-project-mode-button="gantt"]`).click();
      }
      await expect(track).toHaveAttribute('data-task-due-date', new RegExp(`^${due}`));

      const start = await clickTrack(0.24);
      await expect(track).toHaveAttribute('data-task-start-date', start);
      expect((await fetchTaskViaApi(page, task.id)).start_date).toBe(start);
      await expect(track.locator('.project-gantt-span')).toBeVisible();
      await page.reload();
      if (view === 'project') {
        await waitForTreeProjectReady(page, state.project.id, task.id);
        await page.locator(`[data-tree-project-board="${state.project.id}"] [data-project-mode-button="gantt"]`).click();
      }
      await expect(track).toHaveAttribute('data-task-start-date', start);
      await expect(track).toHaveAttribute('data-task-due-date', new RegExp(`^${due}`));

      // Blank track clicks must not replace an existing range.
      await clickTrack(0.9);
      expect((await fetchTaskViaApi(page, task.id)).start_date).toBe(start);
      await track.locator('[data-gantt-handle="start"]').click();
      await expect(track).toHaveAttribute('data-task-start-date', '');
      // Click beyond the due date must not create an invalid start date.
      await clickTrack(0.9);
      expect((await fetchTaskViaApi(page, task.id)).start_date || '').toBe('');
      const replacementStart = await clickTrack(0.36);
      await expect(track).toHaveAttribute('data-task-start-date', replacementStart);

      // Existing due-date dragging continues to work.
      const endHandle = track.locator('[data-gantt-handle="end"]');
      async function dragDue(fraction) {
        await endHandle.hover();
        const handleBox = await endHandle.boundingBox();
        const destination = await pointAt(fraction);
        await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
        await page.mouse.down();
        await page.mouse.move(destination.x, destination.y, { steps: 5 });
        await page.mouse.up();
        return destination.iso;
      }
      const savedDue = await dragDue(0.8);
      await expect(track).toHaveAttribute('data-task-due-date', new RegExp(`^${savedDue}`));
      await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).due_at).toMatch(new RegExp(`^${savedDue}`));

      await page.evaluate(taskId => {
        window.__rejectGanttDatePatch = `/api/tasks/${taskId}`;
      }, task.id);
      const rejectedDue = await dragDue(0.7);
      expect(rejectedDue).not.toBe(savedDue);
      await expect(page.getByText('Could not save Gantt date', { exact: true })).toBeVisible();
      await expect(track).toHaveAttribute('data-task-due-date', new RegExp(`^${savedDue}`));

      await patchTask(page, task.id, { due_mode: 'none', due_at: '', start_date: '', locked: true });
      await expect(track).toHaveAttribute('data-task-locked', '1');
      await clickTrack(0.5);
      const lockedTask = await fetchTaskViaApi(page, task.id);
      expect(lockedTask.due_mode).toBe('none');
      expect(lockedTask.due_at).toBeFalsy();
      expect(lockedTask.start_date).toBeFalsy();
    });
  }

  test('gantt ruler follows the full timeline and its header stays visible while scrolling', async ({ page, request }) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    const projectStart = isoDateWithOffset(-14);
    const projectEnd = isoDateWithOffset(45);
    const configured = await page.evaluate(async ({ projectId, projectStart, projectEnd }) => {
      const response = await fetch(`/api/projects/${projectId}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          start_date: projectStart,
          end_date: projectEnd,
          gantt_ranges: [{
            id: 'writing-window',
            label: 'Writing window',
            start: projectStart,
            end: projectEnd,
            color: '#4cc9f0',
          }, {
            id: 'kickoff', label: 'Kickoff', start: projectStart, end: projectStart,
          }, {
            id: 'wrap-up', label: 'Wrap up', start: projectEnd, end: projectEnd,
          }],
        }),
      });
      return response.ok;
    }, { projectId: state.project.id, projectStart, projectEnd });
    expect(configured).toBeTruthy();

    const taskPayloads = Array.from({ length: 28 }, (_, index) => ({
      project_id: state.project.id,
      group_id: state.group.id,
      title: `Gantt sticky row ${String(index + 1).padStart(2, '0')}`,
      due_mode: 'date',
      due_at: isoDateWithOffset(index - 5),
    }));
    const createdTasks = await page.evaluate(async (payloads) => {
      const tasks = [];
      for (const payload of payloads) {
        const response = await fetch('/api/tasks', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!response.ok) return [];
        const data = await response.json();
        tasks.push(data.task || data);
      }
      return tasks;
    }, taskPayloads);
    expect(createdTasks).toHaveLength(taskPayloads.length);

    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, createdTasks.at(-1).id);
    const board = page.locator(`[data-tree-project-board="${state.project.id}"]`);
    await board.locator('[data-project-mode-button="gantt"]').click();
    const shell = board.locator('.project-gantt-shell');
    const axis = shell.locator('.project-gantt-axis');
    const axisTrack = axis.locator('[data-gantt-hover-track]');
    const sectionTitle = shell.locator('.project-gantt-section-title').first();
    await expect(axisTrack).toBeVisible();
    await expect(sectionTitle).toBeVisible();

    const toolbarMetrics = await board.locator('.project-gantt-toolbar').evaluate((toolbar) => {
      const selectors = [
        '[data-project-gantt-major]',
        '[data-project-gantt-minor]',
        '[data-project-gantt-day-mask-panel]:not([hidden])',
        '[data-project-gantt-range-add]',
        '.project-gantt-filter-control',
        '[data-project-gantt-export]',
      ];
      return selectors.map((selector) => {
        const control = toolbar.querySelector(selector);
        if (!control) return null;
        const rect = control.getBoundingClientRect();
        return { selector, top: rect.top, height: rect.height, center: rect.top + rect.height / 2 };
      }).filter(Boolean);
    });
    expect(toolbarMetrics.length).toBeGreaterThanOrEqual(5);
    expect(Math.max(...toolbarMetrics.map((row) => row.height)) - Math.min(...toolbarMetrics.map((row) => row.height))).toBeLessThanOrEqual(1);
    expect(Math.max(...toolbarMetrics.map((row) => row.center)) - Math.min(...toolbarMetrics.map((row) => row.center))).toBeLessThanOrEqual(1);
    expect(toolbarMetrics.every((row) => Math.abs(row.height - 32) <= 1)).toBeTruthy();
    await expect(board.locator('[data-project-gantt-export]')).toBeVisible();

    const weekGuide = axis.locator('[data-gantt-guide-unit="week"]').first();
    await expect(weekGuide).toBeVisible();
    const weekGuidePosition = await weekGuide.evaluate((guide, range) => {
      const start = new Date(`${range.start}T00:00:00`);
      const end = new Date(`${range.end}T00:00:00`);
      const sunday = new Date(`${guide.dataset.ganttGuideDate}T00:00:00`);
      const rangeDays = Math.round((end - start) / 86400000);
      const sundayOffset = Math.round((sunday - start) / 86400000);
      return {
        weekday: sunday.getDay(),
        renderedOffset: Number.parseFloat(guide.style.left) * rangeDays / 100,
        expectedOffset: sundayOffset - 0.5,
      };
    }, { start: projectStart, end: projectEnd });
    expect(weekGuidePosition.weekday).toBe(0);
    expect(weekGuidePosition.renderedOffset).toBeCloseTo(weekGuidePosition.expectedOffset, 2);

    const axisBox = await axisTrack.boundingBox();
    const axisOuterBox = await axis.boundingBox();
    const sectionBox = await sectionTitle.boundingBox();
    const rangeLabelBox = await axis.locator('.project-gantt-range-label', { hasText: 'Writing window' }).boundingBox();
    expect(axisBox).not.toBeNull();
    expect(axisOuterBox).not.toBeNull();
    expect(sectionBox).not.toBeNull();
    expect(rangeLabelBox).not.toBeNull();
    expect(rangeLabelBox.y).toBeGreaterThanOrEqual(axisOuterBox.y);
    expect(Math.abs((axisBox.y + axisBox.height) - (axisOuterBox.y + axisOuterBox.height))).toBeLessThanOrEqual(1);
    expect(sectionBox.y - (axisOuterBox.y + axisOuterBox.height)).toBeGreaterThanOrEqual(9);
    const kickoffBox = await axis.getByText('Kickoff', { exact: true }).boundingBox();
    const wrapUpBox = await axis.getByText('Wrap up', { exact: true }).boundingBox();
    expect(kickoffBox.y).toBeGreaterThanOrEqual(axisOuterBox.y);
    expect(kickoffBox.y + kickoffBox.height).toBeLessThan(rangeLabelBox.y);
    expect(wrapUpBox.y).toBe(kickoffBox.y);
    const hoverPoint = {
      x: axisBox.x + axisBox.width * 0.56,
      y: sectionBox.y + sectionBox.height / 2,
    };
    const hoverPointIsTaskTrack = await page.evaluate(({ x, y }) => {
      const target = document.elementFromPoint(x, y);
      return !!(target && target.closest('[data-gantt-track]'));
    }, hoverPoint);
    expect(hoverPointIsTaskTrack).toBeFalsy();
    await page.mouse.move(hoverPoint.x, hoverPoint.y);

    await expect(shell).toHaveClass(/is-gantt-hovering/);
    const hoverDate = axis.locator('[data-gantt-hover-date]');
    await expect(hoverDate).toBeVisible();
    await expect(hoverDate).toHaveText(/^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2}$/);
    const rulerOpacity = await shell.locator('.project-gantt-overlay-track').evaluate((track) => (
      Number(getComputedStyle(track, '::after').opacity)
    ));
    expect(rulerOpacity).toBeGreaterThan(0.5);

    const content = page.locator('[data-dashboard-content]');
    await content.evaluate((node) => { node.scrollTop += 520; });
    await page.waitForTimeout(100);
    const [contentAfter, axisAfter, contentScrollTop] = await Promise.all([
      content.boundingBox(),
      axis.boundingBox(),
      content.evaluate((node) => node.scrollTop),
    ]);
    expect(contentAfter).not.toBeNull();
    expect(axisAfter).not.toBeNull();
    expect(contentScrollTop).toBeGreaterThan(400);
    expect(axisAfter.y).toBeGreaterThanOrEqual(contentAfter.y - 1);
    expect(axisAfter.y).toBeLessThanOrEqual(contentAfter.y + 2);
    await expect(axis.locator('.project-gantt-range-label', { hasText: 'Writing window' })).toBeVisible();
    await expect(axis.locator('.project-gantt-axis-label').first()).toBeVisible();
    await expect(hoverDate).toBeVisible();
  });

  test('off-tree updates are visible when navigating into tree later', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['socket', 'tree', 'navigation', 'cache']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await expect(ownerPage).toHaveURL(/\/dashboard$/);
    await login(memberPage, state.member.email, state.member.password);
    await steps.multiStep('Open one browser as owner@example.com on the dashboard and another as member@example.com.', [
      { name: 'owner', page: ownerPage },
      { name: 'member', page: memberPage },
    ]);
    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(memberPage, state.project.id, state.task.id);
    await patchTask(memberPage, state.task.id, { title: 'Off Tree Update' });
    await focusTreeTask(memberPage, state.task.id, 'Member changed task while owner stayed off Tree', ['Owner remains on the dashboard for this step.']);
    await steps.multiStep('In the member browser, update task 1 title to "Off Tree Update" while the owner stays off Tree.', [
      { name: 'member', page: memberPage },
      { name: 'owner', page: ownerPage },
    ]);

    await ownerPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(ownerPage, state.project.id, state.task.id);
    await expectContainsTextWithFailure(ownerPage, test.info(), '[data-tree-project-board]', 'Off Tree Update', 'off-tree-navigation-title', 'Owner tree view should already contain the updated title on navigation.');
    await focusTreeTask(ownerPage, state.task.id, 'Owner navigated into updated tree view');
    await steps.multiStep('Go back to the owner browser, navigate to /tree/project/1, and verify the tree view already shows "Off Tree Update".', [
      { name: 'owner', page: ownerPage },
    ]);

    await ownerContext.close();
    await memberContext.close();
  });

  test('dashboard recent activity updates immediately when another user comments', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['socket', 'dashboard', 'activity', 'comments']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await ownerPage.waitForURL('**/dashboard');
    await login(memberPage, state.member.email, state.member.password);
    await steps.multiStep('Open one browser as owner@example.com on the dashboard and another as member@example.com.', [
      { name: 'owner', page: ownerPage },
      { name: 'member', page: memberPage },
    ]);
    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(memberPage, state.project.id, state.task.id);
    const commentResult = await memberPage.evaluate(async (taskId) => {
      const response = await fetch(`/api/tasks/${taskId}/comments`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: 'Playwright comment from member' }),
      });
      return { ok: response.ok, status: response.status };
    }, state.task.id);
    expect(commentResult.ok).toBeTruthy();
    await focusTreeTask(memberPage, state.task.id, 'Member posted a comment on the task');
    await steps.multiStep('In the member browser, post a comment on task 1 with the text "Playwright comment from member".', [
      { name: 'member', page: memberPage },
    ]);

    await expectContainsTextWithFailure(ownerPage, test.info(), '[data-dashboard-activity-list]', 'Playwright comment from member', 'dashboard-recent-activity-comment', 'Recent Activity should include the new comment preview.');
    await focusActivity(ownerPage, '[data-dashboard-activity-list]', 'Dashboard recent activity updated');
    await steps.multiStep('Return to the owner dashboard and verify Recent Activity shows the new comment immediately.', [
      { name: 'owner', page: ownerPage },
    ]);

    await ownerContext.close();
    await memberContext.close();
  });

  test('direct-project assignees stay consistent after off-tree assignment changes', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['socket', 'tree', 'assignments', 'direct']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await ownerPage.waitForURL('**/dashboard');
    await login(memberPage, state.member.email, state.member.password);
    await steps.multiStep('Open one browser as owner@example.com and another as member@example.com.', [
      { name: 'owner', page: ownerPage },
      { name: 'member', page: memberPage },
    ]);
    await memberPage.goto(`/tree/project/${state.direct_project.id}`);
    await waitForTreeProjectReady(memberPage, state.direct_project.id, state.direct_task.id);
    await deleteAssignment(memberPage, state.assignments.direct_owner.id);
    await focusTreeTask(memberPage, state.direct_task.id, 'Member removed owner assignment', ['Direct task should now keep only Member assigned.']);
    await steps.multiStep('In the member browser, remove the owner assignment from the direct-project task.', [
      { name: 'member', page: memberPage },
    ]);

    await ownerPage.goto(`/tree/project/${state.direct_project.id}`);
    await memberPage.goto(`/tree/project/${state.direct_project.id}`);
    await waitForTreeProjectReady(ownerPage, state.direct_project.id, state.direct_task.id);
    await waitForTreeProjectReady(memberPage, state.direct_project.id, state.direct_task.id);
    await steps.multiStep('Open /tree/project/2 in both browsers.', [
      { name: 'owner', page: ownerPage },
      { name: 'member', page: memberPage },
    ]);

    const ownerBadges = ownerPage
      .locator(`[data-task-row-id="${state.direct_task.id}"] .assignments .badge-label`)
      .filter({ hasText: /Owner|Member/ });
    const memberBadges = memberPage
      .locator(`[data-task-row-id="${state.direct_task.id}"] .assignments .badge-label`)
      .filter({ hasText: /Owner|Member/ });

    await expect(ownerBadges).toHaveCount(1);
    await expect(memberBadges).toHaveCount(1);
    await expect(ownerBadges.first()).toHaveText('Member');
    await expect(memberBadges.first()).toHaveText('Member');
    await focusTreeTask(ownerPage, state.direct_task.id, 'Owner direct task assignments after sync');
    await focusTreeTask(memberPage, state.direct_task.id, 'Member direct task assignments after sync');
    await steps.multiStep('Inspect the assignee badges on Direct Task in both sessions and verify both browsers show only Member.', [
      { name: 'owner', page: ownerPage },
      { name: 'member', page: memberPage },
    ]);

    await ownerContext.close();
    await memberContext.close();
  });

  test('direct-project single-status task view stays consistent across users after remote update and reopen', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['socket', 'tree', 'status', 'single-status', 'direct', 'cache']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await ownerPage.waitForURL('**/dashboard');
    await login(memberPage, state.member.email, state.member.password);
    await memberPage.waitForURL('**/dashboard');
    await steps.multiStep('Open one browser as owner@example.com and another as member@example.com, both starting on the dashboard.', [
      { name: 'owner', page: ownerPage },
      { name: 'member', page: memberPage },
    ]);

    await ownerPage.goto(`/tree/project/${state.direct_project.id}`);
    await waitForTreeProjectReady(ownerPage, state.direct_project.id, state.direct_task.id);
    await expect(ownerPage.locator(`[data-task-row-id="${state.direct_task.id}"]`)).toHaveAttribute('data-status-state', 'open');
    await steps.multiStep('In the owner browser, open the direct project tree view once so the initial Open snapshot is cached locally.', [
      { name: 'owner', page: ownerPage },
    ]);

    await ownerPage.goto('/dashboard');
    await expect(ownerPage).toHaveURL(/\/dashboard$/);
    await steps.multiStep('Return the owner browser to the dashboard, leaving the cached direct-project snapshot behind.', [
      { name: 'owner', page: ownerPage },
    ]);

    await memberPage.goto(`/tree/project/${state.direct_project.id}`);
    await waitForTreeProjectReady(memberPage, state.direct_project.id, state.direct_task.id);
    await patchTask(memberPage, state.direct_task.id, { status: 'critical' });
    await focusTreeTask(memberPage, state.direct_task.id, 'Member changed direct task status', ['Single-status task should now read Critical.']);
    await steps.multiStep('In the member browser, update the same direct-project task to Critical while the owner is off Tree.', [
      { name: 'member', page: memberPage },
    ]);

    await ownerPage.route(`**/api/projects/${state.direct_project.id}/tree_snapshot?**`, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 4000));
      await route.continue();
    });

    await ownerPage.goto(`/tree/project/${state.direct_project.id}`);
    await memberPage.goto(`/tree/project/${state.direct_project.id}`);
    await waitForTreeProjectReady(ownerPage, state.direct_project.id, state.direct_task.id);
    await waitForTreeProjectReady(memberPage, state.direct_project.id, state.direct_task.id);
    const ownerRow = ownerPage.locator(`[data-task-row-id="${state.direct_task.id}"]`);
    const memberRow = memberPage.locator(`[data-task-row-id="${state.direct_task.id}"]`);
    await annotateTaskStatusView(ownerPage, state.direct_task.id, 'Owner task view');
    await annotateTaskStatusView(memberPage, state.direct_task.id, 'Member task view');
    await expectAttributeWithFailure(ownerPage, test.info(), `[data-task-row-id="${state.direct_task.id}"]`, 'data-status-state', 'critical', 'owner-direct-single-status', 'Owner should see the same single-status state after reopening Tree.');
    await expectAttributeWithFailure(memberPage, test.info(), `[data-task-row-id="${state.direct_task.id}"]`, 'data-status-state', 'critical', 'member-direct-single-status', 'Member should still see Critical on the same direct task.');
    await steps.multiStep('Re-open the direct project in both browsers and inspect the single-status task row itself. The highlighted task view should now match in both sessions, with both users seeing Critical.', [
      { name: 'owner', page: ownerPage },
      { name: 'member', page: memberPage },
    ]);

    await ownerContext.close();
    await memberContext.close();
  });

  test('tree direct-project click keeps avatar and avoids regular project chrome', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['tree', 'direct', 'sidebar', 'avatar']);
    const state = await fetchSeedState(request);

    await login(page, state.owner.email, state.owner.password);
    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);
    await expect(page.locator(`[data-tree-direct-project="${state.direct_project.id}"]`)).toHaveCount(1);

    const directRowSelector = `[data-tree-direct-project="${state.direct_project.id}"] .todo-tree-row`;
    const directButtonSelector = `[data-tree-direct-project="${state.direct_project.id}"] [data-tree-select-type="project"][data-tree-select-id="${state.direct_project.id}"]`;
    const directNodeSelector = `[data-tree-direct-project="${state.direct_project.id}"]`;

    await expect(page.locator(`${directRowSelector} .avatar-stack.is-tree-direct .avatar-chip`)).toHaveCount(1);
    await expect(page.locator(`${directRowSelector} .shared-with-me-icon`)).toHaveCount(0);
    await expect(page.locator(`${directRowSelector} [data-tree-toggle-project="${state.direct_project.id}"]`)).toHaveCount(0);
    await focusTreeDirectProjectRow(page, state.direct_project.id, 'Direct project row before click', [
      'The sidebar row should show the peer avatar.',
      'No shared/share-out icon should be present.',
      'No project toggle should be present.',
    ]);
    await steps.step('Open Tree on a regular project first and inspect the direct-project row in the sidebar before clicking it.', page);

    await page.locator(directButtonSelector).click();
    await waitForTreeProjectReady(page, state.direct_project.id, state.direct_task.id);
    await expect(page.locator(directButtonSelector)).toHaveClass(/is-active/);
    await expect(page.locator(`${directRowSelector} .avatar-stack.is-tree-direct .avatar-chip`)).toHaveCount(1);
    await expect(page.locator(`${directRowSelector} .shared-with-me-icon`)).toHaveCount(0);
    await expect(page.locator(`${directRowSelector} [data-tree-toggle-project="${state.direct_project.id}"]`)).toHaveCount(0);
    await expect(page.locator(`${directNodeSelector} .todo-tree-groups [data-tree-group-row]`)).toHaveCount(0);
    const directBoard = page.locator(`[data-tree-project-board="${state.direct_project.id}"]`);
    await expect.poll(() => directBoard.evaluate((board) => (
      getComputedStyle(board).getPropertyValue('--project-color').trim().toLowerCase()
    ))).toBe('#9aa6b2');
    const directAddGroup = directBoard.locator(`[data-tree-group-insert-tail="${state.direct_project.id}"] .group-insert-btn`);
    await expect(directAddGroup).toBeVisible();
    await directAddGroup.click();
    await expect(page.locator('#group-create-menu')).toBeVisible();
    await expect(page.locator('#group-create-menu [data-group-create-kind]')).toHaveCount(4);
    await expect(page.locator('#group-create-menu [data-group-create-kind="blank"]')).toContainText('Blank');
    await expect(page.locator('#group-create-menu [data-group-create-kind="template"]')).toContainText('From Template');
    await expect(page.locator('#group-create-menu [data-group-create-kind="canvas"]')).toContainText('Canvas');
    await expect(page.locator('#group-create-menu [data-group-create-kind="google-drive"]')).toContainText('Google Drive');
    await page.locator('#group-create-menu [data-group-create-kind="canvas"]').click();
    await expect(page.locator('#canvas-group-modal')).toBeVisible();
    await page.locator('#canvas-group-cancel').click();

    await page.locator(directRowSelector).click({ button: 'right' });
    const contextAddGroup = page.locator('#context-menu [data-action="add-group"]');
    const contextGroupCreateSubmenu = page.locator('#context-group-create-submenu');
    await expect(contextAddGroup).toBeVisible();
    await contextAddGroup.hover();
    await expect(contextGroupCreateSubmenu).toBeVisible();
    await expect(contextGroupCreateSubmenu.locator('[data-context-group-create-kind]')).toHaveCount(4);
    await directBoard.locator('.project-board-header').click();
    await focusTreeDirectProjectRow(page, state.direct_project.id, 'Direct project row after click', [
      'The avatar should still be present after selection.',
      'No shared/share-out icon should appear after click.',
      'The direct row should not grow project-group children.',
      'Both inline and context-menu Add Group controls should expose Blank, From Template, Canvas, and Google Drive.',
    ]);
    await steps.step('Click the direct-project row and verify it stays avatar-based, with no share icon and no expandable group chrome injected.', page);

    const regularProjectButton = page.locator(`[data-tree-select-type="project"][data-tree-select-id="${state.project.id}"]`).first();
    await regularProjectButton.evaluate((button) => button.click());
    await waitForTreeProjectReady(page, state.project.id, state.task.id);
    const regularBoard = page.locator(`[data-tree-project-board="${state.project.id}"]`);
    const regularTail = regularBoard.locator(`[data-tree-group-insert-tail="${state.project.id}"]`);
    await expect(regularTail.locator('.group-insert-btn')).toBeVisible();
    await expect.poll(() => regularBoard.locator(`.group-block[data-group-id="${state.group.id}"]`).evaluate((groupBlock, tailSelector) => {
      const tail = groupBlock.parentElement.querySelector(tailSelector);
      return !!tail && !!(groupBlock.compareDocumentPosition(tail) & Node.DOCUMENT_POSITION_FOLLOWING);
    }, `[data-tree-group-insert-tail="${state.project.id}"]`)).toBe(true);
    await steps.step('Navigate back through the client-side builder and verify existing groups remain before the trailing Add Group control.', page);
  });

  test('tree team project opens after creation without client errors', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['tree', 'teams', 'sidebar']);
    const state = await fetchSeedState(request);

    await login(page, state.owner.email, state.owner.password);
    const result = await page.evaluate(async (memberId) => {
      const response = await fetch('/api/teams', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Playwright Team', member_ids: [memberId] }),
      });
      let data = null;
      try {
        data = await response.json();
      } catch (error) {
        data = null;
      }
      return { ok: response.ok, status: response.status, data };
    }, state.member.id);
    expect(result.ok).toBeTruthy();
    const teamId = result.data.project.id;

    await page.goto(`/tree/project/${teamId}`);
    await waitForTreeProjectReady(page, teamId, null);
    await expect(page.locator(`[data-tree-team-project="${teamId}"]`)).toHaveCount(1);
    const teamBoard = page.locator(`[data-tree-project-board="${teamId}"]`);
    await expect(teamBoard).toContainText('Playwright Team');
    await expect.poll(() => teamBoard.evaluate((board) => (
      getComputedStyle(board).getPropertyValue('--project-color').trim().toLowerCase()
    ))).toBe(result.data.project.appearance.color);
    await teamBoard.locator('[data-open-entity="settings"]').first().click();
    const editor = page.locator('#team-appearance-editor');
    await expect(editor).toBeVisible();
    await expect(editor.getByRole('button', {name: 'Save'})).toHaveCount(0);
    await expect(teamBoard.locator('.is-sharing-out')).toHaveCount(0);
    await expect(page.locator(`[data-tree-team-project="${teamId}"] .is-sharing-out`)).toHaveCount(0);
    await editor.getByLabel('Choose team color', {exact: true}).click();
    await editor.getByRole('button', {name: 'C1 · Orange'}).click();
    await editor.getByRole('button', { name: 'Choose icon' }).click();
    await page.getByRole('searchbox', {name: 'Search icons and emoji'}).fill('satellite dish');
    await page.locator('[data-discussion-emoji="fa-satellite-dish"]').click();
    const avatar = page.locator(`[data-tree-team-project="${teamId}"] termin-team-avatar`);
    await expect(avatar.locator('.fa-satellite-dish')).toHaveCount(1);
    await expect.poll(() => avatar.evaluate(el => el.style.getPropertyValue('--team-color'))).toBe('#ff7f0e');
    await expect(page.locator(`[data-tree-team-project="${teamId}"] .avatar-stack`)).toHaveCount(0);
    await editor.getByRole('button', { name: 'Choose icon' }).click();
    await page.locator('[data-discussion-emoji=":robot:"]').click();
    await expect(avatar).toHaveText('🤖');
    await editor.getByRole('button', {name: 'Choose icon'}).click();
    const footer = page.getByRole('menuitem', {name: 'Choose custom icon…'});
    const before = await footer.boundingBox();
    await page.locator('.icon-picker-options').evaluate(el => { el.scrollTop = el.scrollHeight; });
    expect((await footer.boundingBox()).y).toBe(before.y);
    const chooser = page.waitForEvent('filechooser');
    await footer.click();
    await (await chooser).setFiles({name: 'team.png', mimeType: 'image/png',
      buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAQCAIAAAD4YuoOAAAAHklEQVR4nGP8z0BbwERj80ctGLVg1IJRC0YtoAoAAHBbAR/iw2C0AAAAAElFTkSuQmCC', 'base64')});
    await expect(avatar.locator('img')).toHaveJSProperty('naturalWidth', 32);
    await editor.getByRole('switch', {name: 'Show outline'}).uncheck();
    await expect(avatar).toHaveCSS('border-top-width', '0px');
    await page.reload();
    await expect(avatar).toHaveCSS('border-top-width', '0px');
    await expect(avatar.locator('img')).toHaveJSProperty('naturalWidth', 32);
    await steps.step('Create a Team through the API, open its tree page, and verify the Team sidebar row and board render without client errors.', page);
  });

  test('group Links can publish, embed and revoke a read-only view', async ({ page, request, browser }) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    const photo = new URL('/static/brand/termin-icon-192.png', page.url()).href;
    expect((await page.request.post('/account/avatar', {form: {avatar_url: photo}})).ok()).toBeTruthy();
    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);
    await page.locator(`[data-open-entity="links"][data-entity-type="group"][data-entity-id="${state.group.id}"]`).first().click();
    const enable = page.getByRole('switch', {name: 'Enable Views', exact: true});
    const publish = page.getByRole('switch', {name: 'Public', exact: true});
    await expect(publish).toBeHidden();
    await expect(page.locator('#group-view-settings')).toHaveText('Enable Views', {useInnerText: true});
    await enable.check();
    await expect(publish).toBeEnabled();
    const url = await page.getByRole('link', {name: 'Open view'}).evaluate(el => el.href);
    // Let the embedding document supply the scheme instead of forcing a browser-wide test preference.
    const guest = await browser.newContext({colorScheme: null});
    try {
      expect((await guest.request.get(url)).status()).toBe(404);
      await publish.check();
      await expect(page.getByRole('button', {name: 'Copy embed code'})).toBeVisible();
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      await page.getByRole('button', {name: 'Copy magic link'}).click();
      await expect(page.locator('#group-view-status')).toHaveText('Link copied.');
      const magicLink = await page.evaluate(() => navigator.clipboard.readText());
      expect(magicLink).not.toBe(url);
      expect((await guest.request.get(url)).status()).toBe(404);
      await page.getByRole('button', {name: 'Copy embed code'}).click();
      await expect(page.locator('#group-view-status')).toHaveText('Embed code copied.');
      const embed = await page.evaluate(() => navigator.clipboard.readText());
      const slide = await guest.newPage();
      const slideServer = require('node:http').createServer((req, res) => {
        res.writeHead(200, {'Content-Type': 'text/html'});
        res.end(embed);
      });
      await new Promise(resolve => slideServer.listen(0, '127.0.0.1', resolve));
      try {
        await slide.goto('http://127.0.0.1:' + slideServer.address().port);
        const frame = slide.frameLocator('iframe');
        await expect(slide.locator('iframe')).toHaveAttribute('src', magicLink);
        await expect(frame.locator('main li').first()).toBeVisible();
        await expect(frame.locator('button, input, textarea, form')).toHaveCount(0);
        await expect(frame.getByRole('heading', {level: 1})).toBeVisible();
        await slide.evaluate(() => { document.documentElement.style.colorScheme = 'dark'; });
        await expect(frame.locator('html')).toHaveCSS('background-color', 'rgb(23, 33, 43)');
        await slide.evaluate(() => { document.documentElement.style.colorScheme = 'light'; });
        await expect(frame.locator('html')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
        const showTitle = page.getByRole('switch', {name: 'Show title'});
        await expect(showTitle).toBeChecked();
        await showTitle.uncheck();
        await expect(showTitle).toBeEnabled();
        const layout = page.getByLabel('Layout', {exact: true});
        await expect(layout).toHaveValue('default');
        await patchTask(page, state.task.id, {
          assign_group_members: true, description: 'First line\nSecond line\n\nAnother topic', description_format: 'plain',
        });
        await layout.selectOption('meeting_schedule');
        await expect(layout).toBeEnabled();
        await slide.reload();
        const schedule = frame.getByRole('table', {name: 'Meeting Schedule'});
        await expect(frame.locator('h1')).toHaveCount(0);
        await expect(schedule.locator('thead th')).toHaveText(['Date', 'Title', 'Description', 'Assignees']);
        const meeting = schedule.getByRole('row').filter({hasText: 'Realtime Task'});
        await expect(meeting.locator('.meeting-person')).toHaveText(['O Owner', 'M Member']);
        await expect(meeting.locator('.meeting-team')).toHaveText('Project');
        await expect(meeting.locator('.meeting-team-avatar .fa-users')).toBeVisible();
        await expect(meeting.locator('img')).toHaveJSProperty('naturalWidth', 192);
        await slide.setViewportSize({width: 390, height: 844});
        expect(await meeting.evaluate(row => row.ownerDocument.documentElement.scrollWidth <= row.ownerDocument.documentElement.clientWidth)).toBeTruthy();
        const tops = await meeting.locator('.meeting-avatar').evaluateAll(avatars => avatars.map(el => el.getBoundingClientRect().top));
        expect(new Set(tops).size).toBe(1);
        expect(await meeting.locator('.meeting-description').evaluate(el => el.clientHeight)).toBeLessThan(30);
        await layout.selectOption('default');
        await expect(layout).toBeEnabled();
        await showTitle.check();
        await expect(showTitle).toBeEnabled();
        await slide.reload();
        await expect(frame.getByRole('heading', {level: 1})).toBeVisible();
        await expect(frame.locator('.task-list')).toBeVisible();
      } finally {
        slideServer.close();
      }
      await publish.uncheck();
      await expect.poll(async () => (await guest.request.get(magicLink)).status()).toBe(404);
      await enable.uncheck();
      await expect(page.getByRole('link', {name: 'Open view'})).toHaveCount(0);
    } finally {
      await guest.close();
    }
  });

  test('team member picker can invite an unregistered email', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['tree', 'teams', 'invites']);
    const state = await fetchSeedState(request);

    await login(page, state.owner.email, state.owner.password);
    const result = await page.evaluate(async () => {
      const response = await fetch('/api/teams', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Invite UI Team' }),
      });
      const data = await response.json().catch(() => ({}));
      return { ok: response.ok, data };
    });
    expect(result.ok).toBeTruthy();
    const teamId = result.data.project.id;

    await page.goto(`/tree/project/${teamId}`);
    await waitForTreeProjectReady(page, teamId, null);
    await page.locator(`[data-open-share-project="${teamId}"]`).first().click();
    await expect(page.locator('#share-title')).toHaveText('Team Members');
    await expect(page.locator('#share-input-label')).toHaveText('Add member or invite by email');
    await page.locator('#share-input').fill('newinvitee@example.com');
    const inviteSuggestion = page.locator('#share-suggest [data-share-suggestion="invite"]').first();
    await expect(inviteSuggestion).toContainText('Invite newinvitee@example.com');
    await expect(inviteSuggestion).toContainText('Send invitation email');
    await inviteSuggestion.click();
    await expect(page.locator('#share-status')).toContainText('Invitation sent to newinvitee@example.com');
    await steps.step('Open a Team member picker, type an unregistered email, choose the invite suggestion, and verify the invitation email action succeeds.', page);
  });

  test('project Team share chip follows the team name, color and icon live', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['tree', 'teams', 'sharing', 'realtime']);
    const state = await fetchSeedState(request);

    await login(page, state.owner.email, state.owner.password);
    const setup = await page.evaluate(async ({ projectId, memberId }) => {
      const teamResponse = await fetch('/api/teams', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Teaching Team', member_ids: [memberId] }),
      });
      const teamData = await teamResponse.json().catch(() => ({}));
      if (!teamResponse.ok) return { ok: false, status: teamResponse.status, data: teamData };
      const shareResponse = await fetch(`/api/projects/${projectId}/teams`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ team_project_id: teamData.project.id }),
      });
      const shareData = await shareResponse.json().catch(() => ({}));
      return { ok: shareResponse.ok, status: shareResponse.status, data: shareData, teamId: teamData.project.id };
    }, { projectId: state.project.id, memberId: state.member.id });
    expect(setup.ok).toBeTruthy();

    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);
    const chip = page.locator(`.project-header-avatars .is-team-share[data-team-id="${setup.teamId}"]`);
    await expect(chip).toContainText('Teaching Team');

    const rename = await page.evaluate(async (teamId) => {
      const response = await fetch(`/api/projects/${teamId}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Teaching Team Renamed' }),
      });
      const data = await response.json().catch(() => ({}));
      return { ok: response.ok, status: response.status, data };
    }, setup.teamId);
    expect(rename.ok).toBeTruthy();
    await expect(chip).toContainText('Teaching Team Renamed');
    const update = await page.request.put(`/api/teams/${setup.teamId}/appearance`, {
      form: {color: '#99c6c6', icon: 'flask', mode: 'icon'},
    });
    expect(update.ok()).toBeTruthy();
    await expect(chip).toHaveCSS('border-top-color', 'rgb(153, 198, 198)');
    await expect(chip.locator('.fa-flask')).toBeVisible();
    await chip.hover();
    await expect(page.locator('#team-hover-card')).toContainText('Teaching Team Renamed');
    await steps.step('Share a project with Teaching Team, rename the Team, and verify the existing project share chip updates without a refresh.', page);
  });

  test('tree shared structure project shows header avatars', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['tree', 'shared', 'project-header', 'avatars']);
    const state = await fetchSeedState(request);

    await login(page, state.owner.email, state.owner.password);
    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);

    const headerAvatarSelector = `[data-tree-project-board="${state.project.id}"] .project-header-avatars .avatar-chip`;
    await expect(page.locator(headerAvatarSelector)).toHaveCount(2);
    await expect(page.locator(`[data-tree-project-board="${state.project.id}"] .project-header-avatars [data-user-id="${state.owner.id}"]`)).toHaveCount(1);
    await expect(page.locator(`[data-tree-project-board="${state.project.id}"] .project-header-avatars [data-user-id="${state.member.id}"]`)).toHaveCount(1);
    await expect(page.locator(`[data-tree-project-board="${state.project.id}"] .project-header-share-tools`)).toHaveCount(1);
    await annotateLocator(page, `[data-tree-project-board="${state.project.id}"] .project-board-header`, 'Shared structure project header avatars', [
      'The shared structure project should show header avatars for Owner and Member.',
      'The share tools container should remain present on the board header.',
    ]);
    await steps.step('Open the shared structure project and verify its board header renders Owner and Member avatar chips immediately.', page);
  });

  test('tree project status update does not reset unrelated assignees or status pills', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['socket', 'tree', 'status', 'single-status', 'assignments', 'jannaf']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);
    await ownerPage.goto(`/tree/project/${state.jannaf_project.id}`);
    await memberPage.goto(`/tree/project/${state.jannaf_project.id}`);
    await waitForTreeProjectReady(ownerPage, state.jannaf_project.id, state.jannaf_status_task.id);
    await waitForTreeProjectReady(memberPage, state.jannaf_project.id, state.jannaf_status_task.id);
    await expect(ownerPage.locator(`[data-task-row-id="${state.jannaf_assignee_task.id}"]`)).toHaveCount(1);
    await focusTreeTask(ownerPage, state.jannaf_status_task.id, 'Owner initial JANNAF status task', ['Register for JANNAF starts as Open.']);
    await focusTreeTask(ownerPage, state.jannaf_assignee_task.id, 'Owner initial JANNAF assignee task', ['Get JANNAF accounts starts as Critical with both Owner and Member assigned.']);
    await steps.multiStep('Open the JANNAF project tree view in both browsers and confirm both target rows are visible.', [
      { name: 'owner', page: ownerPage },
      { name: 'member', page: memberPage },
    ]);

    await expectAttributeWithFailure(ownerPage, test.info(), `[data-task-row-id="${state.jannaf_assignee_task.id}"]`, 'data-status-state', 'critical', 'jannaf-initial-related-row-state', 'The unaffected JANNAF row should begin in Critical state.');
    await expectContainsTextWithFailure(ownerPage, test.info(), `[data-task-row-id="${state.jannaf_assignee_task.id}"] [data-task-status-host="${state.jannaf_assignee_task.id}"]`, 'critical', 'jannaf-initial-related-row-pill', 'The unaffected JANNAF row should begin with a Critical status pill.');
    await expectTreeAssignmentsWithFailure(ownerPage, test.info(), state.jannaf_assignee_task.id, ['Owner', 'Member'], 'jannaf-initial-related-row-assignees', 'The unaffected JANNAF row should begin with both assignee badges.');

    await patchTask(memberPage, state.jannaf_status_task.id, { status: 'complete' });
    await focusTreeTask(memberPage, state.jannaf_status_task.id, 'Member changed Register for JANNAF to Complete', ['The changed row should now show Complete in the member browser.']);
    await steps.multiStep('In the member browser, change Register for JANNAF to Complete.', [
      { name: 'member', page: memberPage },
    ]);

    await expectAttributeWithFailure(ownerPage, test.info(), `[data-task-row-id="${state.jannaf_status_task.id}"]`, 'data-status-state', 'complete', 'jannaf-changed-row-state-owner', 'The receiving browser should mark Register for JANNAF as Complete.');
    await expectContainsTextWithFailure(ownerPage, test.info(), `[data-task-row-id="${state.jannaf_status_task.id}"] [data-task-status-host="${state.jannaf_status_task.id}"]`, 'complete', 'jannaf-changed-row-pill-owner', 'The receiving browser should show a Complete status pill for Register for JANNAF.');
    await focusTreeTask(ownerPage, state.jannaf_status_task.id, 'Owner received Register for JANNAF status update', ['The status pill should now read Complete.']);
    await steps.multiStep('Return to the owner browser and verify Register for JANNAF updates to Complete immediately.', [
      { name: 'owner', page: ownerPage },
    ]);

    await expectAttributeWithFailure(ownerPage, test.info(), `[data-task-row-id="${state.jannaf_assignee_task.id}"]`, 'data-status-state', 'critical', 'jannaf-unrelated-row-state-owner', 'Get JANNAF accounts should keep its existing Critical row state.');
    await expectContainsTextWithFailure(ownerPage, test.info(), `[data-task-row-id="${state.jannaf_assignee_task.id}"] [data-task-status-host="${state.jannaf_assignee_task.id}"]`, 'critical', 'jannaf-unrelated-row-pill-owner', 'Get JANNAF accounts should keep its existing Critical status pill.');
    await expectTreeAssignmentsWithFailure(ownerPage, test.info(), state.jannaf_assignee_task.id, ['Owner', 'Member'], 'jannaf-unrelated-row-assignees-owner', 'Get JANNAF accounts should keep both assignee badges after the other row changes status.');
    await focusTreeTask(ownerPage, state.jannaf_assignee_task.id, 'Owner unrelated JANNAF row after remote status update', ['Get JANNAF accounts should still show Critical and both assignees.']);
    await steps.multiStep('Inspect Get JANNAF accounts in the owner browser and verify it still shows Critical with both Owner and Member assigned.', [
      { name: 'owner', page: ownerPage },
    ]);

    await ownerContext.close();
    await memberContext.close();
  });

  test('mobile dashboard to todo keeps the sidebar trigger usable', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['mobile', 'navigation', 'sidebar']);
    const state = await fetchSeedState(request);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/login');
    await steps.step('Open the app in a mobile-sized viewport.', page);
    await login(page, state.owner.email, state.owner.password);
    await page.waitForURL('**/dashboard');
    await steps.step('Sign in as owner@example.com with password123.', page);

    const trigger = page.locator('[data-mobile-sidebar-trigger]');
    await expect(trigger).toHaveCount(1);
    await expect(trigger).toBeHidden();
    await steps.step('Confirm the dashboard loads and the mobile sidebar trigger is hidden there.', page);

    await page.locator('.view-switcher [data-dashboard-view-target="todo"]').click();
    await page.waitForURL(/\/todo/);
    await steps.step('Tap the Todo tab in the header switcher.', page);
    await expect(trigger).toBeVisible();
    await trigger.click();
    await expect(page.locator('.layout > .sidebar.is-mobile-open')).toBeVisible();
    await steps.step('Verify the sidebar trigger becomes visible and opens the mobile sidebar drawer.', page);
  });

  test('desktop sidebar collapse control works in todo and tree and persists', async ({ page, request }) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    await page.goto('/todo');

    const layout = page.locator('[data-layout]');
    const sidebar = page.locator('[data-dashboard-sidebar]');
    const handle = sidebar.locator('[data-sidebar-toggle]');
    const todoPane = sidebar.locator('[data-dashboard-sidebar-pane="todo"]');
    await expect(todoPane).toBeVisible();
    await expect(handle).toBeVisible();
    const expandedBounds = await sidebar.evaluate((node) => {
      const sidebarRect = node.getBoundingClientRect();
      const handleRect = node.querySelector('[data-sidebar-toggle]').getBoundingClientRect();
      return {
        sidebarWidth: sidebarRect.width,
        containedLeft: handleRect.left >= sidebarRect.left,
        containedRight: handleRect.right <= sidebarRect.right + 1,
      };
    });
    expect(expandedBounds.sidebarWidth).toBeGreaterThan(200);
    expect(expandedBounds.containedLeft).toBeTruthy();
    expect(expandedBounds.containedRight).toBeTruthy();

    await handle.click();
    await expect(layout).toHaveClass(/sidebar-collapsed/);
    await expect(sidebar).toHaveClass(/is-collapsed/);
    await expect(handle).toHaveAttribute('aria-expanded', 'false');
    await expect(handle).toHaveAttribute('aria-label', 'Expand sidebar');
    await expect(todoPane).toBeHidden();
    await expect.poll(() => sidebar.evaluate((node) => Math.round(node.getBoundingClientRect().width))).toBe(38);
    const collapsedContained = await sidebar.evaluate((node) => {
      const sidebarRect = node.getBoundingClientRect();
      const handleRect = node.querySelector('[data-sidebar-toggle]').getBoundingClientRect();
      return handleRect.left >= sidebarRect.left && handleRect.right <= sidebarRect.right + 1;
    });
    expect(collapsedContained).toBeTruthy();

    await handle.click();
    await expect(layout).not.toHaveClass(/sidebar-collapsed/);
    await expect(todoPane).toBeVisible();
    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);
    const treePane = sidebar.locator('[data-dashboard-sidebar-pane="tree"]');
    await expect(treePane).toBeVisible();
    await handle.click();
    await expect(layout).toHaveClass(/sidebar-collapsed/);
    await expect(treePane).toBeHidden();
    await expect.poll(() => page.evaluate(() => localStorage.getItem('termin:dashboard-sidebar:collapsed'))).toBe('true');

    await page.reload();
    await waitForTreeProjectReady(page, state.project.id, state.task.id);
    await expect(layout).toHaveClass(/sidebar-collapsed/);
    await expect(handle).toHaveAttribute('aria-expanded', 'false');
    await handle.click();
    await expect(treePane).toBeVisible();
  });

  test('todo compact mode uses dense rows and persists after refresh', async ({ page, request }) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    await patchTask(page, state.task.id, {
      due_mode: 'relative',
      due_relative_task_id: state.collaborator_dated_task.id,
      due_relative_days: 123,
    });
    await page.goto('/todo');

    const board = page.locator('.todo-board[data-todo-client-board="1"]');
    const pane = page.locator('[data-dashboard-view="todo"]');
    const task = board.locator(`.todo-item[data-task-id="${state.task.id}"]`);
    const modeTrigger = page.locator('[data-todo-mode-trigger]');
    await expect(board).toHaveAttribute('data-todo-board-ready', '1');
    await expect(task).toBeVisible();
    await expect(modeTrigger).toContainText('List');

    const defaultHeight = (await task.boundingBox()).height;
    await modeTrigger.click();
    await page.locator('[data-todo-mode-option="compact"]').click();

    await expect(board).toHaveAttribute('data-todo-view-mode', 'compact');
    await expect(pane).toHaveAttribute('data-todo-view-mode', 'compact');
    await expect(modeTrigger).toContainText('Compact');
    await expect(page.locator('[data-todo-mode-option="compact"]')).toHaveAttribute('aria-selected', 'true');
    await expect(task.locator('[data-todo-check-toggle]')).toBeVisible();
    await expect(task.locator('.todo-mobile-due-text')).toBeVisible();

    const compactMetrics = await task.evaluate((element) => {
      const style = getComputedStyle(element);
      const row = element.getBoundingClientRect();
      const project = element.querySelector('.todo-project-meta').getBoundingClientRect();
      const title = element.querySelector('.todo-item-title-row').getBoundingClientRect();
      const date = element.querySelector('.todo-control-due').getBoundingClientRect();
      return {
        display: style.display,
        borderRadius: style.borderRadius,
        height: row.height,
        rowCenter: row.top + (row.height / 2),
        projectCenter: project.top + (project.height / 2),
        titleCenter: title.top + (title.height / 2),
        dateCenter: date.top + (date.height / 2),
      };
    });
    expect(compactMetrics.display).toBe('grid');
    expect(compactMetrics.borderRadius).toBe('0px');
    expect(compactMetrics.height).toBeLessThan(defaultHeight);
    expect(Math.abs(compactMetrics.projectCenter - compactMetrics.titleCenter)).toBeLessThan(4);
    expect(Math.abs(compactMetrics.rowCenter - compactMetrics.dateCenter)).toBeLessThan(4);
    const compactTitleStarts = await board.locator('.todo-item .todo-item-title-row').evaluateAll((titles) => (
      titles
        .filter((title) => title.getBoundingClientRect().height > 0)
        .map((title) => Math.round(title.getBoundingClientRect().left * 10) / 10)
    ));
    expect(compactTitleStarts.length).toBeGreaterThan(1);
    expect(Math.max(...compactTitleStarts) - Math.min(...compactTitleStarts)).toBeLessThan(1);
    const compactDateMetrics = await board.locator('.todo-item .todo-control-due').evaluateAll((dates) => (
      dates
        .filter((date) => date.getBoundingClientRect().height > 0)
        .map((date) => ({
          left: Math.round(date.getBoundingClientRect().left * 10) / 10,
          width: Math.round(date.getBoundingClientRect().width),
        }))
    ));
    expect([...new Set(compactDateMetrics.map((date) => date.width))]).toEqual([64]);
    expect(Math.max(...compactDateMetrics.map((date) => date.left)) - Math.min(...compactDateMetrics.map((date) => date.left))).toBeLessThan(1);
    const relativeDateLabel = task.locator('.todo-mobile-due-text');
    await expect(relativeDateLabel).toContainText('after Email Collaborator Due Soon');
    await expect(task.locator('.due-summary')).toHaveAttribute('title', /after Email Collaborator Due Soon/);
    const relativeDateOverflow = await relativeDateLabel.evaluate((label) => ({
      clientWidth: label.clientWidth,
      scrollWidth: label.scrollWidth,
      textOverflow: getComputedStyle(label).textOverflow,
    }));
    expect(relativeDateOverflow.scrollWidth).toBeGreaterThan(relativeDateOverflow.clientWidth);
    expect(relativeDateOverflow.textOverflow).toBe('ellipsis');

    const contextHandles = board.locator('[data-todo-compact-resize="context"]:visible');
    const dueHandles = board.locator('[data-todo-compact-resize="due"]:visible');
    await expect(contextHandles.first()).toBeVisible();
    await expect(dueHandles.first()).toBeVisible();
    expect(await contextHandles.count()).toBeGreaterThan(1);
    expect(await dueHandles.count()).toBe(await contextHandles.count());

    const titleLeftBeforeResize = await task.locator('.todo-item-title-row').evaluate((title) => title.getBoundingClientRect().left);
    const contextHandleBox = await contextHandles.first().boundingBox();
    await page.mouse.move(contextHandleBox.x + (contextHandleBox.width / 2), contextHandleBox.y + (contextHandleBox.height / 2));
    await page.mouse.down();
    await page.mouse.move(contextHandleBox.x + (contextHandleBox.width / 2) + 48, contextHandleBox.y + (contextHandleBox.height / 2));
    await page.mouse.up();
    await expect(contextHandles.first()).toHaveAttribute('aria-valuenow', '238');
    await expect(contextHandles.last()).toHaveAttribute('aria-valuenow', '238');
    const titleLeftAfterResize = await task.locator('.todo-item-title-row').evaluate((title) => title.getBoundingClientRect().left);
    expect(titleLeftAfterResize - titleLeftBeforeResize).toBeGreaterThan(47);
    expect(titleLeftAfterResize - titleLeftBeforeResize).toBeLessThan(49);

    const actionPill = task.locator('.todo-control-cluster > .task-pill');
    const dateCell = task.locator('.todo-control-due');
    const rightHandleCenter = await dueHandles.first().evaluate((handle) => {
      const rect = handle.getBoundingClientRect();
      return rect.left + (rect.width / 2);
    });
    const actionAndDateBoundary = await task.evaluate((element) => {
      const action = element.querySelector('.todo-control-cluster > .task-pill').getBoundingClientRect();
      const date = element.querySelector('.todo-control-due').getBoundingClientRect();
      return { actionRight: action.right, dateLeft: date.left };
    });
    expect(rightHandleCenter).toBeGreaterThan(actionAndDateBoundary.actionRight);
    expect(rightHandleCenter).toBeLessThan(actionAndDateBoundary.dateLeft);
    await expect(actionPill).toBeVisible();
    await expect(dateCell).toBeVisible();

    await dueHandles.first().focus();
    await dueHandles.first().press('ArrowLeft');
    await expect(dueHandles.first()).toHaveAttribute('aria-valuenow', '72');
    await expect(dueHandles.last()).toHaveAttribute('aria-valuenow', '72');
    await expect(dateCell).toHaveCSS('width', '72px');
    await expect.poll(() => page.evaluate((userId) => {
      const value = localStorage.getItem(`termin:todo-compact-columns:v2:user:${userId}`);
      return value ? JSON.parse(value) : null;
    }, state.owner.id)).toEqual({ context: 238, due: 72 });
    await expect.poll(() => page.evaluate((userId) => (
      localStorage.getItem(`termin:todo-view-mode:v1:user:${userId}`)
    ), state.owner.id)).toBe('compact');

    await page.reload();
    await expect(board).toHaveAttribute('data-todo-board-ready', '1');
    await expect(board).toHaveAttribute('data-todo-view-mode', 'compact');
    await expect(modeTrigger).toContainText('Compact');
    await expect(board.locator('[data-todo-compact-resize="context"]').first()).toHaveAttribute('aria-valuenow', '238');
    await expect(board.locator('[data-todo-compact-resize="due"]').first()).toHaveAttribute('aria-valuenow', '72');
    await expect(task.locator('.todo-control-due')).toHaveCSS('width', '72px');
  });

  test('todo gantt task links open directly from the timeline', async ({ page, request, context }) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    const urls = ['https://example.com/agenda', 'https://example.com/notes'];
    await patchTask(page, state.task.id, { links: urls });
    await page.goto('/todo');
    await page.locator('[data-todo-mode-trigger]').click();
    await page.locator('[data-todo-mode-option="gantt"]').click();
    const row = page.locator(`[data-todo-gantt-task="${state.task.id}"]`);
    const links = row.locator('.task-link-badge');
    await expect(links).toHaveCount(2);
    await expect(links.first()).toBeVisible();
    await expect(links.first()).toHaveAttribute('href', urls[0]);
    await context.route(urls[1], route => route.fulfill({ body: 'Task notes' }));
    const [popup] = await Promise.all([page.waitForEvent('popup'), links.last().click()]);
    await expect(popup).toHaveURL(urls[1]);
    await expect(row).toBeVisible();
  });

  test('todo gantt mode preserves todo ordering and persists timeline controls', async ({ page, request }) => {
    const state = await fetchSeedState(request);
    const overdueDate = isoDateWithOffset(-12);
    await login(page, state.owner.email, state.owner.password);
    await patchTask(page, state.task.id, {
      due_at: overdueDate,
      due_mode: 'date',
      start_date: isoDateWithOffset(-16),
      status: 'open',
      status_mode: 'single',
    });
    await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Undo Overdue Peer',
      assignee_email: state.owner.email,
      due_at: overdueDate,
      due_mode: 'date',
    });
    const urgentTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Todo Gantt Urgent Task',
      assignee_email: state.owner.email,
      due_mode: 'urgent',
    });
    const activeTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Todo Gantt Active Task',
      assignee_email: state.owner.email,
      start_date: isoDateWithOffset(0),
      due_at: isoDateWithOffset(14),
      due_mode: 'date',
    });
    await page.goto('/todo');

    const board = page.locator('.todo-board[data-todo-client-board="1"]');
    const pane = page.locator('[data-dashboard-view="todo"]');
    const ganttView = page.locator('[data-todo-gantt-view]');
    const panel = page.locator('[data-todo-gantt]');
    const modeTrigger = page.locator('[data-todo-mode-trigger]');
    await expect(board).toHaveAttribute('data-todo-board-ready', '1');

    const todoLayout = await page.evaluate(() => {
      const now = new Date();
      const today = [
        now.getFullYear(),
        String(now.getMonth() + 1).padStart(2, '0'),
        String(now.getDate()).padStart(2, '0'),
      ].join('-');
      const rows = Array.from(document.querySelectorAll('.todo-date-group .todo-item:not(.is-filtered)'));
      const activeOrder = new Map(Array.from(document.querySelectorAll('[data-todo-active-tasks-list] .todo-active-task-row:not(.is-filtered)')).map((row, index) => (
        [row.getAttribute('data-task-id'), index]
      )));
      const startDate = rows.reduce((earliest, row) => {
        if (String(row.getAttribute('data-status-state') || '').toLowerCase() === 'complete') return earliest;
        const task = window.__dashboardTaskEntity(row.getAttribute('data-task-id'));
        const due = String(task && task.due_at || '').slice(0, 10);
        return due && due < earliest ? due : earliest;
      }, today);
      const ganttRows = rows.map((row, sourceIndex) => {
        const taskId = row.getAttribute('data-task-id');
        const originalBucket = row.closest('.todo-date-group').getAttribute('data-todo-date-key');
        const bucket = originalBucket !== 'urgent' && activeOrder.has(taskId) ? 'active' : originalBucket;
        return { taskId, bucket, sourceIndex, activeIndex: activeOrder.get(taskId) ?? -1 };
      }).sort((a, b) => {
        const priority = (entry) => (entry.bucket === 'urgent' ? 0 : (entry.bucket === 'active' ? 1 : 2));
        const priorityDiff = priority(a) - priority(b);
        if (priorityDiff) return priorityDiff;
        if (a.bucket === 'active' && b.bucket === 'active' && a.activeIndex !== b.activeIndex) {
          return a.activeIndex - b.activeIndex;
        }
        return a.sourceIndex - b.sourceIndex;
      });
      const buckets = [];
      ganttRows.forEach((row) => {
        if (buckets[buckets.length - 1] !== row.bucket) buckets.push(row.bucket);
      });
      return {
        startDate,
        taskIds: ganttRows.map((row) => row.taskId),
        buckets,
      };
    });
    const defaultEndDate = await page.evaluate(() => {
      const now = new Date();
      const target = new Date(now.getFullYear(), now.getMonth() + 1, 1);
      const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
      target.setDate(Math.min(now.getDate(), lastDay));
      return [
        target.getFullYear(),
        String(target.getMonth() + 1).padStart(2, '0'),
        String(target.getDate()).padStart(2, '0'),
      ].join('-');
    });
    const twoMonthEndDate = await page.evaluate(() => {
      const now = new Date();
      const target = new Date(now.getFullYear(), now.getMonth() + 2, 1);
      const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
      target.setDate(Math.min(now.getDate(), lastDay));
      return [
        target.getFullYear(),
        String(target.getMonth() + 1).padStart(2, '0'),
        String(target.getDate()).padStart(2, '0'),
      ].join('-');
    });

    await modeTrigger.click();
    await page.locator('[data-todo-mode-option="gantt"]').click();
    await expect(pane).toHaveAttribute('data-todo-view-mode', 'gantt');
    await expect(board).toBeHidden();
    await expect(ganttView).toBeVisible();
    await expect(panel).toHaveAttribute('data-todo-gantt-ready', '1');
    await expect(panel).toHaveAttribute('data-project-start-date', todoLayout.startDate);
    await expect(panel).toHaveAttribute('data-project-end-date', defaultEndDate);
    await expect(page.locator('[data-todo-gantt-start]')).toHaveCount(0);
    await expect(page.locator('[data-todo-gantt-end]')).toHaveCount(0);
    await expect(page.locator('[data-todo-gantt-horizon]')).toHaveValue('1m');
    await expect(ganttView.locator('[data-project-gantt-export]')).toHaveCount(0);
    await expect.poll(() => panel.locator('[data-todo-gantt-task]').evaluateAll((rows) => (
      rows.map((row) => row.getAttribute('data-todo-gantt-task'))
    ))).toEqual(todoLayout.taskIds);
    await expect.poll(() => panel.locator('[data-todo-gantt-bucket]').evaluateAll((sections) => (
      sections.map((section) => section.getAttribute('data-todo-gantt-bucket'))
    ))).toEqual(todoLayout.buckets);
    await expect(panel.locator('[data-todo-gantt-bucket]').nth(0)).toHaveAttribute('data-todo-gantt-bucket', 'urgent');
    await expect(panel.locator('[data-todo-gantt-bucket]').nth(1)).toHaveAttribute('data-todo-gantt-bucket', 'active');
    await expect(panel.locator('[data-todo-gantt-bucket="active"] .project-gantt-section-title-text')).toHaveText('Active Tasks');
    await expect(panel.locator(`[data-todo-gantt-bucket="active"] [data-todo-gantt-task="${activeTask.id}"]`)).toHaveCount(1);
    await expect(panel.locator(`[data-todo-gantt-task="${activeTask.id}"]`)).toHaveCount(1);

    const urgentRow = panel.locator(`[data-todo-gantt-task="${urgentTask.id}"]`);
    await expect(urgentRow).toHaveAttribute('data-due-mode', 'urgent');
    await expect(urgentRow).toHaveAttribute('data-status-state', 'open');
    await expect(panel.locator('[data-todo-gantt-bucket="urgent"] .todo-urgent-heading-title > i')).toHaveClass(/fa-triangle-exclamation/);
    const urgentVisuals = await urgentRow.evaluate((row) => {
      const rowStyle = getComputedStyle(row);
      const titleStyle = getComputedStyle(row.querySelector('.project-gantt-task-title'));
      return {
        background: rowStyle.backgroundImage,
        shadow: rowStyle.boxShadow,
        titleWeight: Number(titleStyle.fontWeight),
      };
    });
    expect(urgentVisuals.background).not.toBe('none');
    expect(urgentVisuals.shadow).not.toBe('none');
    expect(urgentVisuals.titleWeight).toBeGreaterThanOrEqual(800);
    const completedUrgentVisuals = await urgentRow.evaluate((row) => {
      row.setAttribute('data-status-state', 'complete');
      const rowStyle = getComputedStyle(row);
      const titleStyle = getComputedStyle(row.querySelector('.project-gantt-task-title'));
      const visuals = {
        background: rowStyle.backgroundImage,
        shadow: rowStyle.boxShadow,
        titleWeight: Number(titleStyle.fontWeight),
      };
      row.setAttribute('data-status-state', 'open');
      return visuals;
    });
    expect(completedUrgentVisuals.background).toBe('none');
    expect(completedUrgentVisuals.shadow).toBe('none');
    expect(completedUrgentVisuals.titleWeight).toBeLessThan(800);

    const taskRow = panel.locator(`[data-todo-gantt-task="${state.task.id}"]`);
    await expect(taskRow).toBeVisible();
    await expect(taskRow.locator('[data-todo-check-toggle]')).toBeVisible();
    await expect(taskRow.locator('[data-open-gantt-task]')).toContainText('Realtime Task');
    await expect(taskRow.locator('[data-gantt-track]')).toHaveAttribute('data-project-id', String(state.project.id));
    const categoryColor = await taskRow.evaluate((row) => getComputedStyle(row).getPropertyValue('--todo-gantt-color').trim());
    expect(categoryColor).toMatch(/^#[0-9a-f]{3,8}$/i);
    const ganttCategoryMetrics = await taskRow.evaluate((row) => {
      const marker = row.querySelector('.project-gantt-marker:not(.status-complete)');
      const colorProbe = document.createElement('span');
      colorProbe.style.color = getComputedStyle(row).getPropertyValue('--todo-gantt-color');
      document.body.appendChild(colorProbe);
      const expectedMarkerColor = getComputedStyle(colorProbe).color;
      colorProbe.remove();
      const stripe = getComputedStyle(row, '::before');
      return {
        markerColor: getComputedStyle(marker).backgroundColor,
        expectedMarkerColor,
        stripeTop: stripe.top,
        stripeBottom: stripe.bottom,
        stripeRadius: stripe.borderRadius,
      };
    });
    expect(ganttCategoryMetrics.markerColor).toBe(ganttCategoryMetrics.expectedMarkerColor);
    expect(ganttCategoryMetrics.stripeTop).toBe('-1px');
    expect(ganttCategoryMetrics.stripeBottom).toBe('-1px');
    expect(ganttCategoryMetrics.stripeRadius).toBe('0px');
    const overdueSpan = taskRow.locator(`[data-todo-gantt-overdue-span="${state.task.id}"]`);
    await expect(overdueSpan).toBeVisible();
    await expect(overdueSpan).toHaveAttribute('data-overdue-days', '12');
    const overdueSpanMetrics = await taskRow.evaluate((row) => {
      const marker = row.querySelector('.project-gantt-marker');
      const span = row.querySelector('[data-todo-gantt-overdue-span]');
      const todayGuide = document.querySelector('.todo-gantt .project-gantt-axis .project-gantt-guide.is-today');
      return {
        markerLeft: Number.parseFloat(marker.style.left),
        spanLeft: Number.parseFloat(span.style.left),
        spanWidth: Number.parseFloat(span.style.width),
        todayLeft: Number.parseFloat(todayGuide.style.left),
        backgroundImage: getComputedStyle(span).backgroundImage,
      };
    });
    expect(overdueSpanMetrics.spanLeft).toBeCloseTo(overdueSpanMetrics.markerLeft, 2);
    expect(overdueSpanMetrics.spanLeft + overdueSpanMetrics.spanWidth).toBeCloseTo(overdueSpanMetrics.todayLeft, 2);
    expect(overdueSpanMetrics.backgroundImage).toContain('repeating-linear-gradient');
    const ganttRowGaps = await panel.locator('[data-todo-gantt-bucket]').evaluateAll((sections) => sections.flatMap((section) => {
      const rows = Array.from(section.querySelectorAll('[data-todo-gantt-task]'));
      return rows.slice(1).map((row, index) => {
        const previous = rows[index].getBoundingClientRect();
        return row.getBoundingClientRect().top - previous.bottom;
      });
    }));
    expect(Math.max(0, ...ganttRowGaps)).toBeLessThan(0.5);

    const major = page.locator(`[data-project-gantt-major="todo-${state.owner.id}"]`);
    const minor = page.locator(`[data-project-gantt-minor="todo-${state.owner.id}"]`);
    const majorTrigger = page.locator('[data-todo-gantt-unit-trigger="major"]');
    const minorTrigger = page.locator('[data-todo-gantt-unit-trigger="minor"]');
    const majorMenu = page.locator('[data-todo-gantt-unit-menu="major"]');
    const minorMenu = page.locator('[data-todo-gantt-unit-menu="minor"]');
    const minorDayPanel = minorMenu.locator('[data-project-gantt-day-mask-panel="minor"]');
    await expect(majorMenu).toBeHidden();
    await expect(minorMenu).toBeHidden();
    await expect(minorDayPanel).toBeHidden();
    await majorTrigger.click();
    await expect(majorMenu).toBeVisible();
    await majorMenu.locator('[data-todo-gantt-unit-option="major"][data-todo-gantt-unit-value="month"]').click();
    await expect(majorTrigger).toContainText('Month');
    await expect(majorMenu).toBeHidden();
    await minorTrigger.click();
    await expect(minorMenu).toBeVisible();
    await expect(minorDayPanel).toBeVisible();
    await minorDayPanel.locator('.project-gantt-day-chip[title="Sunday"]').click();
    await page.keyboard.press('Escape');
    await expect(minorMenu).toBeHidden();
    await page.locator('[data-todo-gantt-horizon]').selectOption('2m');
    const ganttFilter = page.locator(`[data-project-gantt-filter="todo-${state.owner.id}"]`);
    await ganttFilter.click();
    await ganttFilter.fill('Realtime');
    await expect(panel).toHaveAttribute('data-project-end-date', twoMonthEndDate);
    await expect(taskRow).toBeVisible();
    await expect.poll(() => page.evaluate((userId) => {
      const raw = localStorage.getItem(`termin:todo-gantt-settings:v1:user:${userId}`);
      return raw ? JSON.parse(raw) : null;
    }, state.owner.id)).toEqual({
      major: 'month',
      minor: 'day',
      majorDays: [0, 1, 2, 3, 4, 5, 6],
      minorDays: [1, 2, 3, 4, 5, 6],
      horizon: '2m',
      filter: 'Realtime',
    });

    await page.reload();
    await expect(pane).toHaveAttribute('data-todo-view-mode', 'gantt');
    await expect(modeTrigger).toContainText('Gantt');
    await expect(ganttView).toBeVisible();
    await expect(panel).toHaveAttribute('data-todo-gantt-ready', '1');
    await expect(panel).toHaveAttribute('data-project-start-date', todoLayout.startDate);
    await expect(panel).toHaveAttribute('data-project-end-date', twoMonthEndDate);
    await expect(page.locator('[data-todo-gantt-horizon]')).toHaveValue('2m');
    await expect(major).toHaveValue('month');
    await expect(minor).toHaveValue('day');
    await expect(majorTrigger).toContainText('Month');
    await expect(minorTrigger).toContainText('Day');
    await expect(page.locator('[data-project-gantt-day-mask="minor"][value="0"]')).not.toBeChecked();
    await expect(minorDayPanel).toBeHidden();
    await minorTrigger.click();
    await expect(minorDayPanel).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(ganttFilter).toHaveValue('Realtime');
    await expect(taskRow).toBeVisible();
    await ganttFilter.click();
    await ganttFilter.fill('');
    await expect.poll(() => panel.locator('[data-todo-gantt-task]').evaluateAll((rows) => (
      rows.map((row) => row.getAttribute('data-todo-gantt-task'))
    ))).toEqual(todoLayout.taskIds);
    const ganttOrderBeforeCompletion = await panel.locator('[data-todo-gantt-task]').evaluateAll((rows) => (
      rows.map((row) => row.getAttribute('data-todo-gantt-task'))
    ));
    await taskRow.locator('[data-todo-check-toggle]').click();
    await expect(taskRow).toHaveCount(0, { timeout: 5000 });
    const ganttUndoToast = page.locator('.action-toast').filter({ hasText: 'Realtime Task' }).first();
    await expect(ganttUndoToast).toBeVisible();
    await ganttUndoToast.locator('button', { hasText: 'Undo' }).click();
    await expect(taskRow).toBeVisible();
    await expect(taskRow.locator('[data-todo-check-toggle]')).toBeVisible();
    await expect.poll(async () => {
      const freshTask = await fetchTaskViaApi(page, state.task.id);
      return String(freshTask.status || '').toLowerCase();
    }).toBe('open');
    await page.waitForTimeout(1500);
    await expect(taskRow).toBeVisible();
    await expect(taskRow.locator('.project-gantt-marker:not(.status-complete)')).toBeVisible();
    await expect.poll(() => taskRow.evaluate((row) => getComputedStyle(row).getPropertyValue('--todo-gantt-color').trim())).toBe(categoryColor);
    await expect.poll(() => panel.locator('[data-todo-gantt-task]').evaluateAll((rows) => (
      rows.map((row) => row.getAttribute('data-todo-gantt-task'))
    ))).toEqual(ganttOrderBeforeCompletion);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(pane).toHaveAttribute('data-todo-view-mode', 'default');
    await expect(board).toHaveAttribute('data-todo-view-mode', 'default');
    await expect(ganttView).toBeHidden();
    await expect(modeTrigger).toContainText('List');
    await expect(page.locator('[data-todo-mode-option="compact"]')).toBeDisabled();
    await expect(page.locator('[data-todo-mode-option="gantt"]')).toBeDisabled();
    await expect.poll(() => page.evaluate((userId) => (
      localStorage.getItem(`termin:todo-view-mode:v1:user:${userId}`)
    ), state.owner.id)).toBe('gantt');

    await page.setViewportSize({ width: 1280, height: 720 });
    await expect(pane).toHaveAttribute('data-todo-view-mode', 'gantt');
    await expect(ganttView).toBeVisible();
    await expect(page.locator('[data-todo-mode-option="compact"]')).toBeEnabled();
    await expect(page.locator('[data-todo-mode-option="gantt"]')).toBeEnabled();
  });

  test('fresh Todo defaults persist overrides and give the task title priority over its project', async ({page, request}) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password, null);
    const task = await createTask(page, {project_id: state.project.id, title: 'Draft', assignee_email: state.owner.email});
    await page.goto('/tree');
    await page.goto('/todo');
    const divisions = page.locator('[data-todo-tree] .todo-tree-node[data-division-id]:not(.is-project)');
    const expanded = divisions.locator('> .todo-tree-children:visible');
    await expect(divisions.first()).toBeVisible();
    await expect(expanded).toHaveCount(0);
    const summary = page.locator('[data-todo-assignee-summary]');
    await expect(summary).toHaveText('Just me');
    await expect(page.locator('[data-todo-assignee]:checked')).toHaveCount(1);
    const completed = page.locator('[data-todo-show-completed-master]');
    await expect(completed).not.toBeChecked();
    const title = page.locator(`[data-todo-gantt-task="${task.id}"] .project-gantt-task-title`);
    await expect(title).toBeVisible();
    const label = title.locator('.todo-gantt-project-name');
    await expect(label).toHaveText('Realtime Project');
    for (const [width, fits] of [[220, true], [65, false], [220, true]]) {
      await title.evaluate((button, width) => { button.style.flex = '0 0 ' + width + 'px'; }, width);
      expect(await label.evaluate(el => el.getBoundingClientRect().bottom <= el.parentNode.getBoundingClientRect().bottom + 1)).toBe(fits);
      expect(await title.locator('.gantt-task-name').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    await divisions.first().locator('[data-toggle-division]').first().click();
    await completed.check();
    await page.locator('[data-todo-assignee-trigger]').click();
    await page.locator('[data-todo-assignees-all]').click();
    await page.reload();
    await expect(summary).toHaveText('All assignees');
    await expect(completed).toBeChecked();
    await expect(expanded).toHaveCount(1);
  });

  test('tree and drawer assignment warn before adding someone outside the project', async ({page, request}) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    const workspace = (await (await page.request.post('/api/teams', {data: {name: 'Review workspace'}})).json()).project;
    const task = await createTask(page, {project_id: workspace.id, title: 'Review a draft'});
    await page.goto('/tree/project/' + workspace.id);
    await waitForTreeProjectReady(page, workspace.id, task.id);
    const row = page.locator(`[data-task-row-id="${task.id}"]:visible`).first();
    const menu = page.locator('.assign-suggest:visible');
    const member = menu.locator('button').filter({has: page.locator('.assign-suggest-label', {hasText: /^Member$/})});
    await row.locator('.assign-add-btn:visible').first().click();
    await expect(menu).toContainText('Project members');
    await expect(member).toHaveCount(0);
    await row.locator('[data-assign-input="task"]').fill('Memb');
    await expect(member).toContainText('Requires project access');
    await member.click();
    await page.locator('dialog[open] [data-dialog-cancel]').click();
    const members = async () => (await (await page.request.get(`/api/projects/${workspace.id}/members`)).json()).members;
    expect((await members()).some(user => user.id === state.member.id)).toBe(false);
    await row.locator('[data-open-settings]').first().click();
    const input = page.locator('#task-settings-assignee');
    await input.click();
    await input.fill('Memb');
    await expect(member).toHaveClass(/requires-project-share/);
    await member.click();
    await page.getByRole('button', {name: 'Add member', exact: true}).click();
    await expect.poll(async () => (await members()).some(user => user.id === state.member.id)).toBe(true);
    await expect(page.locator('#task-settings-assignments [data-remove-assignment]')).toHaveCount(1);
  });

  test('quick assignment searches outside project access and asks before sharing a team', async ({page, request}) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    const team = (await (await page.request.post('/api/teams', {data: {name: 'Guest Reviewers', member_ids: [state.member.id]}})).json()).project;
    await page.goto('/todo');
    await page.locator('#dashboard-quick-task-fab').click();
    await page.locator('#quick-task-project-trigger').click();
    await page.locator(`[data-quick-task-select-project="${state.project.id}"]`).click();
    await page.locator('#quick-task-assignee-trigger').click();
    const option = page.locator(`[data-quick-task-assignee-option="team:${team.id}"]`);
    await expect(option).toHaveCount(0);
    await page.locator('#quick-task-assignee-search').fill('Guest Rev');
    await expect(option).toContainText('Requires project access');
    await expect(option).toHaveClass(/requires-project-share/);
    await option.click();
    await page.locator('#quick-task-title').fill('Team review');
    await page.locator('#quick-task-submit').click();
    await page.locator('dialog[open] [data-dialog-cancel]').click();
    const roster = async () => (await (await page.request.get(`/api/projects/${state.project.id}/members?assignment_teams=1`)).json()).teams;
    expect(await roster()).toEqual([]);
    await page.locator('#quick-task-submit').click();
    await page.getByRole('button', {name: 'Share and assign'}).click();
    await expect(page.locator('#quick-task-modal')).toBeHidden();
    expect((await roster()).map(t => t.id)).toEqual([team.id]);
  });

  test('todo gantt quick add inserts tasks by due date within the section', async ({ page, request }) => {
    const state = await fetchSeedState(request);
    const earlierDue = isoDateWithOffset(180);
    const laterDue = isoDateWithOffset(181);
    await login(page, state.owner.email, state.owner.password);
    const laterTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Later Gantt Quick Add Peer',
      assignee_email: state.owner.email,
      due_at: laterDue,
      due_mode: 'date',
    });
    await page.goto('/todo');

    await expect(page.locator('.todo-board')).toHaveAttribute('data-todo-board-ready', '1');
    await page.locator('[data-todo-mode-trigger]').click();
    await page.locator('[data-todo-mode-option="gantt"]').click();
    const panel = page.locator('[data-todo-gantt]');
    await expect(panel).toHaveAttribute('data-todo-gantt-ready', '1');
    await expect(panel.locator(`[data-todo-gantt-task="${laterTask.id}"]`)).toBeVisible();

    await page.locator('#dashboard-quick-task-fab').click();
    await expect(page.locator('#quick-task-modal')).toBeVisible();
    await expect(page.locator('#quick-task-project-title')).toHaveText('Owner');
    const quickTaskModalPanel = page.locator('#quick-task-modal .quick-task-modal-panel');
    const closedModalHeight = await quickTaskModalPanel.evaluate((modal) => modal.getBoundingClientRect().height);
    await page.locator('#quick-task-project-trigger').click();
    const projectSearch = page.locator('#quick-task-project-search');
    await expect(page.locator('#quick-task-project-trigger')).toBeHidden();
    await expect(projectSearch).toBeVisible();
    const targetProjectOption = page.locator(`[data-quick-task-select-project="${state.project.id}"]`);
    await expect(projectSearch).toBeFocused();
    await expect(page.locator('#quick-task-project-picker')).toHaveCSS('position', 'fixed');
    await expect.poll(() => page.locator('#quick-task-project-picker').evaluate((picker) => {
      const rect = picker.getBoundingClientRect();
      return rect.left >= 11 && rect.top >= 11 && rect.right <= window.innerWidth - 11 && rect.bottom <= window.innerHeight - 11;
    })).toBe(true);
    await expect.poll(() => quickTaskModalPanel.evaluate((modal) => modal.getBoundingClientRect().height)).toBe(closedModalHeight);
    const targetProjectName = (await targetProjectOption.locator('.quick-task-option-title').textContent()).trim();
    await projectSearch.fill(targetProjectName);
    await expect(targetProjectOption).toBeVisible();
    const targetProjectColor = await targetProjectOption.locator('.quick-task-project-option-dot').evaluate((dot) => getComputedStyle(dot).backgroundColor);
    await targetProjectOption.click();
    await expect(page.locator('#quick-task-project-trigger')).toBeVisible();
    await expect(projectSearch).toBeHidden();
    await expect.poll(() => page.locator('#quick-task-project-trigger-dot').evaluate((dot) => getComputedStyle(dot).backgroundColor)).toBe(targetProjectColor);
    const projectTrigger = page.locator('#quick-task-project-trigger');
    const assigneeTrigger = page.locator('#quick-task-assignee-trigger');
    await expect(assigneeTrigger).toBeEnabled();
    await expect(assigneeTrigger).toContainText('Owner');
    await expect.poll(async () => {
      const projectStyle = await projectTrigger.evaluate((button) => {
        const style = getComputedStyle(button);
        return [button.getBoundingClientRect().height, style.borderRadius, style.backgroundColor];
      });
      const assigneeStyle = await assigneeTrigger.evaluate((button) => {
        const style = getComputedStyle(button);
        return [button.getBoundingClientRect().height, style.borderRadius, style.backgroundColor];
      });
      return { projectStyle, assigneeStyle };
    }).toEqual({
      projectStyle: [46, '6px', 'rgb(15, 20, 28)'],
      assigneeStyle: [46, '6px', 'rgb(15, 20, 28)'],
    });
    const selectedProjectModalHeight = await quickTaskModalPanel.evaluate((modal) => modal.getBoundingClientRect().height);
    await assigneeTrigger.click();
    const assigneeSearch = page.locator('#quick-task-assignee-search');
    await expect(assigneeTrigger).toBeHidden();
    await expect(assigneeSearch).toBeFocused();
    await expect(page.locator('#quick-task-assignee-picker')).toHaveCSS('position', 'fixed');
    await expect.poll(() => page.locator('#quick-task-assignee-picker').evaluate((picker) => {
      const rect = picker.getBoundingClientRect();
      return rect.left >= 11 && rect.top >= 11 && rect.right <= window.innerWidth - 11 && rect.bottom <= window.innerHeight - 11;
    })).toBe(true);
    await assigneeSearch.fill('Own');
    await expect.poll(() => quickTaskModalPanel.evaluate((modal) => modal.getBoundingClientRect().height)).toBe(selectedProjectModalHeight);
    const ownerAssigneeOption = page.locator(`[data-quick-task-assignee-option="${state.owner.email}"]`);
    await expect(ownerAssigneeOption).toBeVisible();
    await expect(ownerAssigneeOption.locator('.quick-task-assignee-avatar')).toContainText('O');
    await ownerAssigneeOption.click();
    await expect(page.locator('#quick-task-assignee')).toHaveValue(state.owner.email);
    await page.locator('#quick-task-title').fill('Earlier Gantt Quick Add Task');
    const quickDueModes = page.locator('#quick-task-due-mode [data-quick-task-due-mode]');
    await expect(quickDueModes).toHaveCount(6);
    await expect(page.locator('[data-quick-task-due-mode="asap"]')).toHaveAttribute('aria-pressed', 'true');
    const dueModeColors = await quickDueModes.evaluateAll((buttons) => buttons.map((button) => getComputedStyle(button).color));
    expect(new Set(dueModeColors).size).toBe(6);
    const dueModeBackgrounds = await quickDueModes.evaluateAll((buttons) => buttons.map((button) => getComputedStyle(button).backgroundColor));
    expect(dueModeBackgrounds[2]).not.toBe(dueModeBackgrounds[0]);
    expect(dueModeBackgrounds[2]).toBe('rgb(245, 158, 11)');
    await page.locator('[data-quick-task-due-mode="date"]').click();
    const quickDatePicker = page.locator('#quick-task-date');
    await expect(quickDatePicker).toBeVisible();
    await expect.poll(() => quickDatePicker.evaluate((input) => {
      const rect = input.getBoundingClientRect();
      return rect.top >= 11 && rect.left >= 11 && rect.right <= window.innerWidth - 11 && rect.bottom <= window.innerHeight - 11;
    })).toBe(true);
    await quickDatePicker.fill(earlierDue);
    await expect(page.locator('#quick-task-date')).toHaveAttribute('data-due-mode', 'date');
    await expect(page.locator('#quick-task-date')).toHaveValue(earlierDue);
    const createResponsePromise = page.waitForResponse((response) => (
      response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/tasks'
    ));
    await page.locator('#quick-task-submit').click();
    const createResponse = await createResponsePromise;
    expect(createResponse.ok()).toBeTruthy();
    const createdPayload = await createResponse.json();
    const createdTaskId = String(createdPayload.id);
    await expect(page.locator('#quick-task-modal')).toBeHidden();

    const laterSection = panel.locator('[data-todo-gantt-bucket="later"]');
    await expect(laterSection.locator(`[data-todo-gantt-task="${createdTaskId}"]`)).toBeVisible();
    await expect.poll(() => laterSection.locator('[data-todo-gantt-task]').evaluateAll((rows, ids) => {
      const taskIds = rows.map((row) => row.getAttribute('data-todo-gantt-task'));
      return taskIds.indexOf(ids.createdId) < taskIds.indexOf(ids.laterId);
    }, { createdId: createdTaskId, laterId: String(laterTask.id) })).toBe(true);
    await expect.poll(() => page.evaluate(({ createdId, laterId }) => {
      const ids = window.__dashboardBootstrapStore.views.todo.task_ids.map(String);
      return ids.indexOf(createdId) < ids.indexOf(laterId);
    }, { createdId: createdTaskId, laterId: String(laterTask.id) })).toBe(true);
  });

  test('tree navigation does not eagerly build the hidden todo board', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['performance', 'navigation', 'todo', 'tree']);
    const state = await fetchSeedState(request);

    await login(page, state.owner.email, state.owner.password);
    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);
    await page.waitForFunction(() => !!window.__dashboardBootstrapStore);

    const hiddenTodoItems = page.locator('.todo-board[data-todo-client-board="1"] .todo-item');
    await expect(hiddenTodoItems).toHaveCount(0);
    await steps.step('Verify Tree loads without constructing the offscreen Todo task list.', page);

    await page.locator('.view-switcher [data-dashboard-view-target="todo"]').click();
    await page.waitForURL(/\/todo/);
    await expect(page.locator(`.todo-board .todo-item[data-task-id="${state.task.id}"]`)).toBeVisible();

    const treeSwitchStartedAt = Date.now();
    await page.locator('.view-switcher [data-dashboard-view-target="tree"]').click();
    await page.waitForURL(/\/tree\/project\//);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);
    expect(Date.now() - treeSwitchStartedAt).toBeLessThan(1500);
    await steps.step('Open Todo on demand, then verify returning to the loaded Tree view stays responsive.', page);
  });

  test('agent-created tasks appear in Todo with Tree already loaded', async ({ page, request }) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    const tokenResponse = await page.request.post('/account/mcp-tokens', {
      form: { name: 'Playwright agent', access: 'write' },
    });
    expect(tokenResponse.ok()).toBeTruthy();
    const token = (await tokenResponse.text()).match(/id="mcp-new-token" value="([^"]+)"/)?.[1];
    expect(Boolean(token)).toBe(true);

    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);
    await page.locator('.view-switcher [data-dashboard-view-target="todo"]').click();
    await page.waitForURL('**/todo');
    await expect(page.locator(`.todo-item[data-task-id="${state.task.id}"]`)).toBeVisible();
    await expect(page.locator(`[data-task-row-id="${state.task.id}"]`).first()).toBeAttached();
    await waitForRealtimeSocketIfPresent(page);

    let navigated = false;
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame()) navigated = true;
    });
    const title = 'Task created by an agent';
    const response = await request.post('/mcp', {
      headers: { Authorization: `Bearer ${token}` },
      data: {
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: {
          name: 'create_task',
          arguments: {
            project_id: state.project.id, group_id: state.group.id,
            title, assignee_email: state.owner.email, due_mode: 'asap',
          },
        },
      },
    });
    expect(response.ok()).toBeTruthy();
    const { result } = await response.json();
    expect(result.isError).toBe(false);
    const { id } = JSON.parse(result.content[0].text);
    const todoItem = page.locator(`.todo-item[data-task-id="${id}"]`);
    await expect(todoItem).toBeVisible();
    await expect(todoItem.locator('.todo-item-title')).toHaveText(title);
    await expect(page.locator(`[data-task-row-id="${id}"]`).first()).toBeAttached();
    expect(navigated).toBe(false);
  });

  test('todo updates live when another user changes task title', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['socket', 'todo', 'title']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);
    await ownerPage.goto('/todo');
    await expect(ownerPage.locator(`.todo-item[data-task-id="${state.task.id}"]`)).toContainText('Realtime Task');
    await steps.multiStep('Open /todo as owner@example.com and keep member@example.com in a second browser.', [
      { name: 'owner', page: ownerPage },
      { name: 'member', page: memberPage },
    ]);

    await memberPage.goto('/todo');
    await patchTask(memberPage, state.task.id, { title: 'Todo Socket Rename' });
    await focusTodoTask(memberPage, state.task.id, 'Member renamed Todo task');
    await steps.multiStep('In the member browser, rename the task to "Todo Socket Rename".', [
      { name: 'member', page: memberPage },
    ]);

    await expectContainsTextWithFailure(ownerPage, test.info(), `.todo-item[data-task-id="${state.task.id}"]`, 'Todo Socket Rename', 'todo-title-live-update', 'Owner Todo item should reflect the renamed title.');
    await focusTodoTask(ownerPage, state.task.id, 'Owner Todo item after live title update');
    await steps.multiStep('Verify the owner Todo board updates the task title in place.', [
      { name: 'owner', page: ownerPage },
    ]);

    await ownerContext.close();
    await memberContext.close();
  });

  test('todo refresh preserves link favicons', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['todo', 'links', 'refresh', 'favicons']);
    const state = await fetchSeedState(request);
    const taskId = state.linked_todo_task.id;
    const linkUrl = state.linked_todo_task.link;

    await login(page, state.owner.email, state.owner.password);
    await page.goto('/todo');
    await expect(page.locator(`.todo-item[data-task-id="${taskId}"]`)).toContainText('Linked Todo Task');
    await expectTodoTaskLinkBadge(page, test.info(), taskId, linkUrl, 'todo-link-badge-before-refresh', 'The linked Todo task should show its favicon badge on the initial Todo load.');
    await focusTodoTask(page, taskId, 'Linked Todo task before refresh', [`Expected link badge: ${linkUrl}`]);
    await steps.step('Open /todo as owner@example.com and verify Linked Todo Task shows its link favicon badge.', page);

    await page.reload();
    await expect(page.locator(`.todo-item[data-task-id="${taskId}"]`)).toContainText('Linked Todo Task');
    await expectTodoTaskLinkBadge(page, test.info(), taskId, linkUrl, 'todo-link-badge-after-refresh', 'The same Todo task should still show its favicon badge immediately after a full page refresh.');
    await focusTodoTask(page, taskId, 'Linked Todo task after refresh', [`Expected link badge: ${linkUrl}`]);
    await steps.step('Refresh /todo and verify Linked Todo Task still shows the same link favicon badge immediately after reload.', page);
  });

  test('todo checkbox persists single-status completion and supports toast undo', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['todo', 'status', 'persistence', 'single']);
    const state = await fetchSeedState(request);

    await login(page, state.owner.email, state.owner.password);
    const task = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Todo Single Persist Task',
      assignee_email: state.owner.email,
      due_at: isoDateWithOffset(0),
      due_mode: 'date',
    });
    await patchTask(page, task.id, { status: 'open', status_mode: 'single' });

    await page.goto('/todo');
    const taskRow = page.locator(`.todo-item[data-task-id="${task.id}"]`);
    const checkButton = page.locator(`.todo-item[data-task-id="${task.id}"] [data-todo-check-toggle="${task.id}"]`).first();
    await expect(checkButton).toHaveCount(1);
    const originalTodoColor = await taskRow.evaluate((row) => getComputedStyle(row).getPropertyValue('--todo-color').trim());
    await checkButton.click();

    const toast = page.locator('.action-toast').filter({ hasText: 'Todo Single Persist Task' }).first();
    await expect(toast).toBeVisible();
    await expect(toast.locator('.action-toast-title')).toHaveText('Task completed');

    await expect.poll(async () => {
      const freshTask = await fetchTaskViaApi(page, task.id);
      return String(freshTask.status || '').toLowerCase();
    }).toBe('complete');
    await expect(taskRow).toHaveCount(0, { timeout: 5000 });
    await steps.step('Click the Todo checkbox and verify the completion toast appears while the task is removed.', page);

    await toast.locator('button', { hasText: 'Undo' }).click();
    await expect(taskRow).toBeVisible();
    await expect.poll(() => taskRow.evaluate((row) => getComputedStyle(row).getPropertyValue('--todo-color').trim())).toBe(originalTodoColor);
    await expect(taskRow).not.toHaveClass(/is-completion-preview|is-completing|is-collapsing/);
    await expect.poll(async () => {
      const freshTask = await fetchTaskViaApi(page, task.id);
      return String(freshTask.status || '').toLowerCase();
    }).toBe('open');
    await steps.step('Click Undo after the Todo row has disappeared and verify the task is restored on the server and in the view.', page);
  });

  test('todo checkbox completion toast undoes the viewer multi-status', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['todo', 'status', 'persistence', 'multi']);
    const state = await fetchSeedState(request);

    await login(page, state.owner.email, state.owner.password);
    const task = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Todo Multi Persist Task',
      assignee_email: state.owner.email,
      due_at: isoDateWithOffset(0),
      due_mode: 'date',
    });
    await patchTask(page, task.id, { status_mode: 'multi' });

    await page.goto('/todo');
    await page.locator('[data-todo-mode-trigger]').click();
    await page.locator('[data-todo-mode-option="compact"]').click();
    const taskRow = page.locator(`.todo-item[data-task-id="${task.id}"]`);
    const checkButton = page.locator(`.todo-item[data-task-id="${task.id}"] [data-todo-check-toggle="${task.id}"]`).first();
    await expect(checkButton).toHaveCount(1);
    const originalTodoColor = await taskRow.evaluate((row) => getComputedStyle(row).getPropertyValue('--todo-color').trim());
    await checkButton.click();

    const toast = page.locator('.action-toast').filter({ hasText: 'Todo Multi Persist Task' }).first();
    await expect(toast).toBeVisible();

    await expect.poll(async () => {
      const freshTask = await fetchTaskViaApi(page, task.id);
      return String((freshTask.status_meta && freshTask.status_meta.my_status) || '').toLowerCase();
    }).toBe('complete');
    await expect(taskRow).toHaveCount(0, { timeout: 5000 });

    await toast.locator('button', { hasText: 'Undo' }).click();
    await expect(taskRow).toBeVisible();
    await expect.poll(() => taskRow.evaluate((row) => getComputedStyle(row).getPropertyValue('--todo-color').trim())).toBe(originalTodoColor);
    await expect(taskRow).not.toHaveClass(/is-completion-preview|is-completing|is-collapsing/);
    await expect.poll(async () => {
      const freshTask = await fetchTaskViaApi(page, task.id);
      return String((freshTask.status_meta && freshTask.status_meta.my_status) || '').toLowerCase();
    }).toBe('open');
    await steps.step('Complete a multi-status Todo task and verify Undo restores the viewer-specific status.', page);
  });

  test('todo shows a compact active tasks section for started future work', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['todo', 'active-tasks', 'start-date']);
    const state = await fetchSeedState(request);
    const today = isoDateWithOffset(0);
    const futureDue = isoDateWithOffset(14);

    await login(page, state.owner.email, state.owner.password);
    await patchTask(page, state.task.id, {
      due_at: futureDue,
      due_mode: 'date',
      start_date: today,
      status: 'open',
    });
    await page.goto('/todo');

    const activeTasks = page.locator('[data-todo-active-tasks]');
    const activeRows = activeTasks.locator('.todo-active-task-row');
    await expect(activeTasks).toBeVisible();
    await expect(activeRows).toHaveCount(1);
    await expect(activeRows.first()).toContainText('Realtime Task');
    await expect(activeRows.first()).toContainText((state.project && (state.project.display_name || state.project.name)) || 'Realtime Project');
    await activeRows.first().locator('[data-active-task-open]').click();
    await expect(page.locator('#discussion-drawer')).toHaveAttribute('data-open-task-id', String(state.task.id));
    await expect(page.locator('#discussion-title')).toHaveText('Realtime Task');
    await page.locator('#discussion-close').click();
    await expect(activeRows.first().locator('[data-active-project-link]')).toHaveAttribute('href', `/tree/project/${state.project.id}`);
    await expect(activeRows.first().locator('[data-active-group-link]')).toHaveAttribute('href', `/tree/project/${state.project.id}/group/${state.group.id}`);
    await activeRows.first().locator('[data-active-group-link]').click();
    await expect(page).toHaveURL(new RegExp(`/tree/project/${state.project.id}/group/${state.group.id}`));
    await steps.step(`Open /todo with a task started on ${today} and due ${futureDue}, then verify the compact Active Tasks title opens the drawer and the group link navigates to Tree.`, page);
  });

  test('todo active tasks are ordered by nearest due date first', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['todo', 'active-tasks', 'ordering']);
    const state = await fetchSeedState(request);
    const today = isoDateWithOffset(0);
    const soonerDue = isoDateWithOffset(7);
    const laterDue = isoDateWithOffset(21);

    await login(page, state.owner.email, state.owner.password);
    const laterTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Later Active Task',
      due_at: laterDue,
      due_mode: 'date',
      start_date: today,
      assignee_email: state.owner.email,
    });
    const soonerTask = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Sooner Active Task',
      due_at: soonerDue,
      due_mode: 'date',
      start_date: today,
      assignee_email: state.owner.email,
    });

    await page.goto('/todo');
    const activeTaskTitles = page.locator('[data-todo-active-tasks-list] .todo-active-task-title');
    await expect.poll(async () => {
      return activeTaskTitles.evaluateAll((nodes) =>
        nodes.map((node) => (node.textContent || '').trim()).filter(Boolean)
      );
    }).toEqual(expect.arrayContaining(['Sooner Active Task', 'Later Active Task']));
    const labels = await activeTaskTitles.evaluateAll((nodes) =>
      nodes.map((node) => (node.textContent || '').trim()).filter(Boolean)
    );
    expect(labels.indexOf('Sooner Active Task')).toBeGreaterThanOrEqual(0);
    expect(labels.indexOf('Later Active Task')).toBeGreaterThanOrEqual(0);
    expect(labels.indexOf('Sooner Active Task')).toBeLessThan(labels.indexOf('Later Active Task'));
    await steps.step(`Open /todo with two started tasks due on ${soonerDue} and ${laterDue}, then verify the compact Active Tasks section orders the nearer due task first.`, page);
  });

  test('todo active tasks respect assignee filters', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['todo', 'active-tasks', 'filters']);
    const state = await fetchSeedState(request);
    const today = isoDateWithOffset(0);
    const futureDue = isoDateWithOffset(10);

    await login(page, state.owner.email, state.owner.password);
    await patchTask(page, state.task.id, {
      due_at: futureDue,
      due_mode: 'date',
      start_date: today,
      status: 'open',
    });
    await page.goto('/todo');

    const activeTasks = page.locator('[data-todo-active-tasks]');
    const activeRow = activeTasks.locator('.todo-active-task-row', { hasText: 'Realtime Task' });
    await expect(activeRow).toHaveCount(1);

    await page.locator('[data-todo-assignee-dropdown]').click();
    await expect(page.locator('[data-todo-assignees-none]')).toBeVisible();
    await page.locator('[data-todo-assignees-none]').click();
    await expect(activeRow).toHaveCSS('display', 'none');
    await steps.step('Switch the Todo assignee filter to no assignees and verify the compact Active Tasks strip hides the assigned active task.', page);
  });

  test('todo rebuckets at local midnight without a page refresh', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['todo', 'date-rollover', 'freshness', 'midnight']);
    const state = await fetchSeedState(request);
    const today = isoDateWithOffset(0);

    await login(page, state.owner.email, state.owner.password);
    await page.clock.install({ time: new Date(`${today}T23:53:58`) });
    const task = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Midnight Rollover Task',
      due_at: today,
      due_mode: 'date',
      assignee_email: state.owner.email,
    });

    await page.goto('/todo');
    const taskSelector = `.todo-item[data-task-id="${task.id}"]`;
    await expect(page.locator(`.todo-date-group[data-todo-date-key="today"] ${taskSelector}`)).toHaveCount(1);
    await page.clock.fastForward(5000);
    await page.waitForTimeout(100);

    const sameDayDashboardRequests = [];
    page.on('request', (request) => {
      if (/\/api\/dashboard-(?:bootstrap|changes)/.test(request.url())) {
        sameDayDashboardRequests.push(request.url());
      }
    });
    await page.clock.fastForward(5 * 60 * 1000 + 20 * 1000);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForTimeout(100);
    expect(sameDayDashboardRequests).toEqual([]);

    const midnightBootstrap = page.waitForResponse((response) =>
      response.url().includes('/api/dashboard-bootstrap') && response.ok()
    );

    await page.clock.fastForward(40 * 1000);
    await midnightBootstrap;
    await expect(page.locator(`.todo-date-group[data-todo-date-key="overdue"] ${taskSelector}`)).toHaveCount(1);
    await expect(page.locator(`.todo-date-group[data-todo-date-key="today"] ${taskSelector}`)).toHaveCount(0);
    await steps.step('Leave Todo open across local midnight and verify the due-today task moves to Overdue while the dashboard refreshes in place.', page);
  });

  test('todo rebuckets live when another user changes due date', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['socket', 'todo', 'due-date', 'buckets']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();
    const tomorrow = isoDateWithOffset(1);

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);
    await ownerPage.goto('/todo');
    await expect(ownerPage.locator(`.todo-item[data-task-id="${state.task.id}"]`)).toContainText('Realtime Task');
    await steps.multiStep('Open /todo and confirm the task starts in the No Due Date bucket.', [
      { name: 'owner', page: ownerPage },
    ]);

    await memberPage.goto('/todo');
    await patchTask(memberPage, state.task.id, { due_at: tomorrow, due_mode: 'date' });
    await focusTodoTask(memberPage, state.task.id, 'Member changed Todo due date', [`Due date should now be ${tomorrow}.`]);
    await steps.multiStep(`In the member browser, set the task due date to ${tomorrow}.`, [
      { name: 'member', page: memberPage },
    ]);

    await expectContainsTextWithFailure(ownerPage, test.info(), '.todo-date-group[data-todo-date-key="tomorrow"]', 'Realtime Task', 'todo-rebucket-tomorrow', 'Owner Todo board should move the task into Tomorrow.');
    await focusActivity(ownerPage, '.todo-date-group[data-todo-date-key="tomorrow"]', 'Owner Tomorrow bucket after rebucket');
    await steps.multiStep('Verify the owner Todo board moves the task into the Tomorrow bucket.', [
      { name: 'owner', page: ownerPage },
    ]);

    await ownerContext.close();
    await memberContext.close();
  });

  test('tree updates live when another user changes due date', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['socket', 'tree', 'due-date']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();
    const tomorrow = isoDateWithOffset(1);
    const compactTomorrow = formatCompactTreeDueLabel(tomorrow);

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);
    await ownerPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(ownerPage, state.project.id, state.task.id);
    await expect(ownerPage.locator('[data-tree-project-board]')).toContainText('Realtime Task');
    await steps.multiStep('Open the project tree board as owner@example.com.', [
      { name: 'owner', page: ownerPage },
    ]);

    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(memberPage, state.project.id, state.task.id);
    const ownerTaskSnapshotGets = [];
    ownerPage.on('request', (request) => {
      if (request.method() === 'GET' && request.url().endsWith(`/api/tasks/${state.task.id}`)) {
        ownerTaskSnapshotGets.push(request.url());
      }
    });
    await patchTask(memberPage, state.task.id, { due_at: tomorrow, due_mode: 'date' });
    await focusTreeTask(memberPage, state.task.id, 'Member changed tree due date', [`Due date should now be ${tomorrow}.`]);
    await steps.multiStep(`In the member browser, set the task due date to ${tomorrow}.`, [
      { name: 'member', page: memberPage },
    ]);

    await expectContainsTextWithFailure(ownerPage, test.info(), `[data-task-row-id="${state.task.id}"]`, compactTomorrow, 'tree-due-date-live-update', 'Owner tree row should show the updated compact due date immediately.');
    await focusTreeTask(ownerPage, state.task.id, 'Owner tree row after live due-date update');
    await steps.multiStep('Verify the owner tree row updates its due-date display immediately.', [
      { name: 'owner', page: ownerPage },
    ]);

    const memberTreeRow = memberPage.locator(`[data-task-row-id="${state.task.id}"]`);
    await memberTreeRow.evaluate((row) => {
      row.style.background = '';
    });
    await memberTreeRow.locator('[data-due-summary]').click();
    const memberDueModeMenu = memberPage.locator('.due-mode-menu');
    await expect(memberDueModeMenu).toBeVisible();
    const urgentPatchPromise = memberPage.waitForResponse((response) => (
      response.request().method() === 'PATCH'
      && response.url().endsWith(`/api/tasks/${state.task.id}`)
    ));
    await memberDueModeMenu.getByRole('button', { name: 'Urgent', exact: true }).click();
    expect(await memberTreeRow.getAttribute('data-due-mode')).toBe('urgent');
    const initiatingUrgentVisuals = await memberTreeRow.evaluate((row) => ({
      rowBackground: getComputedStyle(row).backgroundImage,
      firstCellRail: getComputedStyle(row.querySelector('td')).boxShadow,
      taskBackground: getComputedStyle(row.querySelector('td:nth-child(2)')).backgroundImage,
      titleWeight: Number(getComputedStyle(row.querySelector('.editable[data-field="title"]')).fontWeight),
    }));
    expect(initiatingUrgentVisuals.firstCellRail).not.toBe('none');
    expect(initiatingUrgentVisuals.rowBackground).not.toBe('none');
    expect(initiatingUrgentVisuals.taskBackground).toBe('none');
    expect(initiatingUrgentVisuals.titleWeight).toBeGreaterThanOrEqual(800);
    expect((await urgentPatchPromise).ok()).toBeTruthy();
    await expect(memberTreeRow).toHaveAttribute('data-due-mode', 'urgent');
    const ownerTreeRow = ownerPage.locator(`[data-task-row-id="${state.task.id}"]`);
    await expect(ownerTreeRow).toHaveAttribute('data-due-mode', 'urgent');
    const liveUrgentVisuals = await ownerTreeRow.evaluate((row) => ({
      rowBackground: getComputedStyle(row).backgroundImage,
      firstCellRail: getComputedStyle(row.querySelector('td')).boxShadow,
      taskBackground: getComputedStyle(row.querySelector('td:nth-child(2)')).backgroundImage,
      titleWeight: Number(getComputedStyle(row.querySelector('.editable[data-field="title"]')).fontWeight),
    }));
    expect(liveUrgentVisuals.firstCellRail).not.toBe('none');
    expect(liveUrgentVisuals.rowBackground).not.toBe('none');
    expect(liveUrgentVisuals.taskBackground).toBe('none');
    expect(liveUrgentVisuals.titleWeight).toBeGreaterThanOrEqual(800);
    expect(ownerTaskSnapshotGets).toEqual([]);
    await steps.multiStep('Change the task to Urgent and verify the receiving Tree view applies its urgency treatment without a refresh.', [
      { name: 'owner', page: ownerPage },
      { name: 'member', page: memberPage },
    ]);

    await ownerContext.close();
    await memberContext.close();
  });

  test('pending local task state does not flicker when an older snapshot arrives', async ({ page, request }) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);

    const taskRow = page.locator(`[data-task-row-id="${state.task.id}"]`);
    const initialMode = await taskRow.getAttribute('data-due-mode');
    const staleTask = await page.evaluate((taskId) => {
      const task = window.__dashboardTaskEntity(taskId);
      return task ? JSON.parse(JSON.stringify(task)) : null;
    }, state.task.id);
    expect(staleTask).toBeTruthy();

    await page.evaluate((taskId) => {
      const row = document.querySelector(`[data-task-row-id="${taskId}"]`);
      window.__taskDueModeTransitions = [row.getAttribute('data-due-mode')];
      window.__taskDueModeTransitionObserver = new MutationObserver(() => {
        window.__taskDueModeTransitions.push(row.getAttribute('data-due-mode'));
      });
      window.__taskDueModeTransitionObserver.observe(row, {
        attributes: true,
        attributeFilter: ['data-due-mode'],
      });
    }, state.task.id);

    await page.route(`**/api/tasks/${state.task.id}`, async (route) => {
      if (route.request().method() === 'PATCH') {
        await new Promise((resolve) => setTimeout(resolve, 600));
      }
      await route.continue();
    });

    await taskRow.locator('[data-due-summary]').click();
    const dueModeMenu = page.locator('.due-mode-menu');
    await expect(dueModeMenu).toBeVisible();
    const patchPromise = page.waitForResponse((response) => (
      response.request().method() === 'PATCH'
      && response.url().endsWith(`/api/tasks/${state.task.id}`)
    ));
    await dueModeMenu.getByRole('button', { name: 'Urgent', exact: true }).click();
    expect(await taskRow.getAttribute('data-due-mode')).toBe('urgent');
    expect(await page.evaluate((taskId) => window.__pendingTaskMutationCount(taskId), state.task.id)).toBe(1);

    await page.evaluate((task) => {
      window.__applyTaskRowUpdate(task);
    }, staleTask);
    await page.waitForTimeout(50);
    expect(await taskRow.getAttribute('data-due-mode')).toBe('urgent');

    expect((await patchPromise).ok()).toBeTruthy();
    await expect(taskRow).toHaveAttribute('data-due-mode', 'urgent');
    await expect.poll(() => page.evaluate((taskId) => window.__pendingTaskMutationCount(taskId), state.task.id)).toBe(0);
    const transitions = await page.evaluate(() => {
      if (window.__taskDueModeTransitionObserver) {
        window.__taskDueModeTransitionObserver.disconnect();
      }
      return window.__taskDueModeTransitions || [];
    });
    const urgentIndex = transitions.indexOf('urgent');
    expect(urgentIndex).toBeGreaterThanOrEqual(0);
    expect(transitions.slice(urgentIndex + 1)).not.toContain(initialMode);
  });

  test('rapid local task patches are serialized in user action order', async ({ page, request }) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, state.task.id);

    let activePatchCount = 0;
    let maximumActivePatchCount = 0;
    const receivedModes = [];
    await page.route(`**/api/tasks/${state.task.id}`, async (route) => {
      if (route.request().method() !== 'PATCH') {
        await route.continue();
        return;
      }
      activePatchCount += 1;
      maximumActivePatchCount = Math.max(maximumActivePatchCount, activePatchCount);
      receivedModes.push((route.request().postDataJSON() || {}).due_mode);
      await new Promise((resolve) => setTimeout(resolve, 150));
      const response = await route.fetch();
      activePatchCount -= 1;
      await route.fulfill({ response });
    });

    const results = await page.evaluate(async (taskId) => {
      const patch = (dueMode) => fetch(`/api/tasks/${taskId}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ due_at: '', due_mode: dueMode }),
      }).then(async (response) => ({ ok: response.ok, task: await response.json() }));
      return Promise.all([patch('urgent'), patch('low_priority')]);
    }, state.task.id);

    expect(results.map((result) => result.ok)).toEqual([true, true]);
    expect(maximumActivePatchCount).toBe(1);
    expect(receivedModes).toEqual(['urgent', 'low_priority']);
    await expect(page.locator(`[data-task-row-id="${state.task.id}"]`)).toHaveAttribute('data-due-mode', 'low_priority');
    const canonicalTask = await fetchTaskViaApi(page, state.task.id);
    expect(canonicalTask.due_mode).toBe('low_priority');
  });

  test('tree updates live when another user changes assignments', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['socket', 'tree', 'assignments']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);
    await ownerPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(ownerPage, state.project.id, state.task.id);
    await expect(ownerPage.locator(`[data-task-row-id="${state.task.id}"] .assignments`)).toContainText('Owner');
    await expect(ownerPage.locator(`[data-task-row-id="${state.task.id}"] .assignments`)).toContainText('Member');
    await steps.multiStep('Open the shared project tree board and confirm both Owner and Member are assigned.', [
      { name: 'owner', page: ownerPage },
    ]);

    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(memberPage, state.project.id, state.task.id);
    await deleteAssignment(memberPage, state.assignments.task_owner.id);
    await focusTreeTask(memberPage, state.task.id, 'Member removed shared task assignment', ['Owner badge should disappear after sync.']);
    await steps.multiStep('In the member browser, remove the owner assignment from the shared task.', [
      { name: 'member', page: memberPage },
    ]);

    await expect(ownerPage.locator(`[data-task-row-id="${state.task.id}"] .assignments`)).not.toContainText('Owner');
    await expect(ownerPage.locator(`[data-task-row-id="${state.task.id}"] .assignments`)).toContainText('Member');
    await focusTreeTask(ownerPage, state.task.id, 'Owner tree row after assignment update');
    await steps.multiStep('Verify the owner tree row updates its assignment badges in place.', [
      { name: 'owner', page: ownerPage },
    ]);

    await ownerContext.close();
    await memberContext.close();
  });

  test('task assignment preserves team overlap and lets people inspect a roster', async ({ page, request }) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    const task = await createTask(page, {project_id: state.project.id, group_id: state.group.id,
      title: 'Overlapping teams', assignee_email: state.owner.email});
    await page.goto('about:blank');
    const teams = [];
    const colors = new Map();
    for (const name of ['Current Students', 'Lab team']) {
      const created = await page.request.post('/api/teams', {data: {name, member_ids: [state.member.id]}});
      const {id, appearance} = (await created.json()).project;
      colors.set(id, appearance.color);
      teams.push(id);
      expect((await page.request.post('/api/projects/' + state.project.id + '/teams', {data: {team_id: id}})).ok()).toBeTruthy();
    }
    await page.goto('/tree/project/' + state.project.id);
    await waitForTreeProjectReady(page, state.project.id, task.id);
    const row = page.locator('[data-task-row-id="' + task.id + '"]').first();
    const divisionColor = await row.evaluate(node =>
      getComputedStyle(node.closest('[data-tree-project-board]')).getPropertyValue('--project-color').trim());
    await row.locator('[data-open-settings]').first().click();
    await expect(page.locator('#task-settings-assignments [data-remove-assignment]')).toHaveCount(1);
    for (const name of ['Current Students', 'Lab team']) {
      await page.locator('#task-settings-assignee').focus();
      await page.locator('#task-settings-assignee').fill(name);
      await expect.poll(() => page.locator('.assign-suggest').evaluate(menu =>
        menu.style.getPropertyValue('--assignment-color').trim())).toBe(divisionColor);
      await page.locator('.assign-suggest button').filter({hasText: name}).first().click();
      await expect(page.locator('.discussion-assignment-group').filter({hasText: name})).toHaveCount(1);
    }
    await expect(page.locator('.discussion-assignment-group .discussion-assignment-user')).toHaveCount(4);
    await expect(page.locator('#task-settings-assignments [data-remove-assignment]')).toHaveCount(1);
    await page.locator('#discussion-close').click();
    for (const [id, color] of colors) {
      const rgb = 'rgb(' + color.slice(1).match(/../g).map(byte => parseInt(byte, 16)).join(', ') + ')';
      const teamBadge = row.locator('[data-group-assignment-badge]').filter({has: page.locator(`termin-team-avatar[data-team="${id}"]`)});
      await expect(teamBadge).toHaveCSS('border-top-color', rgb);
      await expect(teamBadge.locator('termin-team-avatar')).toHaveCSS('border-top-color', rgb);
    }
    const badge = row.locator('[data-roster]').first();
    const shape = await badge.evaluate(el => {
      const style = getComputedStyle(el);
      return {square: style.width === style.height, radius: style.borderRadius};
    });
    expect(shape).toEqual({square: true, radius: '4px'});
    await badge.hover();
    await expect(page.locator('.assignment-roster .assignment-person')).toHaveCount(2);
    await badge.click();
    await page.mouse.move(1, 1);
    await expect(page.locator('.assignment-roster')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.assignment-roster')).toHaveCount(0);
    for (const id of teams) expect((await page.request.delete('/api/tasks/' + task.id + '/assigned_teams/' + id)).ok()).toBeTruthy();
    const snapshot = await (await page.request.get('/api/tasks/' + task.id)).json();
    expect(snapshot.assignments.map(row => row.user_id)).toEqual([state.owner.id]);
  });

  test('tree shows project assignment badge after refresh instead of expanded member badges', async ({ page, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['tree', 'assignments', 'project-mode', 'refresh']);
    const state = await fetchSeedState(request);

    await login(page, state.owner.email, state.owner.password);
    const task = await createTask(page, {
      project_id: state.project.id,
      group_id: state.group.id,
      title: 'Project Assignment Badge Task',
      assignee_email: state.owner.email,
    });

    const assignAllResult = await page.evaluate(async (taskId) => {
      const response = await fetch(`/api/tasks/${taskId}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assign_group_members: true }),
      });
      let data = {};
      try {
        data = await response.json();
      } catch (_error) {
        data = {};
      }
      return {
        ok: response.ok,
        status: response.status,
        data,
      };
    }, task.id);
    expect(assignAllResult.ok).toBeTruthy();

    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, task.id);
    await page.reload();
    await waitForTreeProjectReady(page, state.project.id, task.id);

    const assignmentCell = page.locator(`[data-task-row-id="${task.id}"] .assignments`).first();
    await expect(assignmentCell.locator('[data-group-assignment-badge]')).toHaveCount(1);
    await expect(assignmentCell).toContainText('Project');
    const accent = await assignmentCell.evaluate(el =>
      getComputedStyle(el.closest('[data-tree-project-board]')).getPropertyValue('--project-color').trim());
    const rgb = 'rgb(' + accent.slice(1).match(/../g).map(byte => parseInt(byte, 16)).join(', ') + ')';
    await expect(assignmentCell.locator('[data-group-assignment-badge]')).toHaveCSS('border-top-color', rgb);
    await expect(assignmentCell.locator('[data-roster]')).toHaveCSS('border-top-color', rgb);
    await expect(assignmentCell.locator('[data-assignment-id]')).toHaveCount(1);
    await expect(assignmentCell).not.toContainText('Member');
    await focusTreeTask(page, task.id, 'Tree project assignment badge after refresh', [
      'The assignee column should keep the Project badge after reload.',
      'Expanded individual member badges should not replace project assignment mode.',
    ]);
    await steps.step('Enable project assignment mode, hard-reload the Tree view, and verify the assignee column still shows the Project badge rather than expanded member badges.', page);
  });

  test('inbox updates immediately when another user comments while viewing inbox', async ({ browser, request }) => {
    const steps = createStepRecorder(test.info());
    await steps.tags(['socket', 'inbox', 'comments', 'notifications']);
    const state = await fetchSeedState(request);
    const ownerContext = await browser.newContext();
    const memberContext = await browser.newContext();
    const ownerPage = await ownerContext.newPage();
    const memberPage = await memberContext.newPage();

    await login(ownerPage, state.owner.email, state.owner.password);
    await login(memberPage, state.member.email, state.member.password);
    await ownerPage.goto('/inbox');
    await expect(ownerPage.locator('[data-inbox-feed]')).toBeVisible();
    await steps.multiStep('Open /inbox as owner@example.com and keep member@example.com in a second browser.', [
      { name: 'owner', page: ownerPage },
      { name: 'member', page: memberPage },
    ]);

    await memberPage.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(memberPage, state.project.id, state.task.id);
    const commentResult = await memberPage.evaluate(async (taskId) => {
      const response = await fetch(`/api/tasks/${taskId}/comments`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: 'Inbox comment from member' }),
      });
      return { ok: response.ok, status: response.status };
    }, state.task.id);
    expect(commentResult.ok).toBeTruthy();
    await focusTreeTask(memberPage, state.task.id, 'Member posted inbox-driving comment');
    await steps.multiStep('In the member browser, post a comment with the text "Inbox comment from member".', [
      { name: 'member', page: memberPage },
    ]);

    await expectContainsTextWithFailure(ownerPage, test.info(), '[data-inbox-feed]', 'Inbox comment from member', 'inbox-live-comment-preview', 'Owner inbox should show the new comment preview immediately.');
    await focusActivity(ownerPage, '[data-inbox-feed]', 'Owner inbox feed after live comment');
    await steps.multiStep('Verify the owner inbox feed shows the new comment preview immediately.', [
      { name: 'owner', page: ownerPage },
    ]);

    await ownerContext.close();
    await memberContext.close();
  });
});

test('volunteer requests are prioritized, persistent, and accepted live across views', async ({ page, browser, request }) => {
  test.setTimeout(60000);
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, { project_id: state.project.id, title: 'Volunteer for the open house', assignee_email: state.member.email, due_mode: 'none' });
  await createTask(page, { project_id: state.project.id, title: 'An active task', assignee_email: state.member.email, due_mode: 'date', due_at: isoDateWithOffset(2), start_date: isoDateWithOffset(-1) });
  await createTask(page, { project_id: state.project.id, title: 'An urgent task', assignee_email: state.member.email, due_mode: 'urgent' });
  await page.goto(`/task/${task.id}`);
  await expect(page.locator('#task-assignment-mode')).toBeVisible();
  await page.locator('#task-assignment-mode').selectOption('volunteer');
  await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).assignee_mode).toBe('volunteer');
  await page.locator('#task-volunteers-required').fill('2');
  await page.locator('#task-volunteers-required').press('Tab');
  await expect(page.locator('#task-assignment-mode')).toHaveClass(/needs-volunteers/);
  await page.locator('#task-volunteers-required').fill('1');
  await page.locator('#task-volunteers-required').press('Tab');
  await expect(page.locator('#task-assignment-mode')).not.toHaveClass(/needs-volunteers/);

  const memberContext = await browser.newContext();
  const member = await memberContext.newPage();
  await login(member, state.member.email, state.member.password);
  await member.goto('/todo');
  const requestRow = member.locator(`.todo-item[data-task-id="${task.id}"]`);
  await expect(requestRow).toBeVisible();
  await expect(member.locator('.todo-date-group').first()).toHaveAttribute('data-todo-date-key', 'volunteer');
  await expect(requestRow.locator('[data-volunteer-task]')).toBeVisible();
  await expect(member.locator(`[data-alert-task-id="${task.id}"]`)).toHaveCount(1);
  await expect(member.locator('[data-todo-active-tasks]')).toBeVisible();
  await expect.poll(async () => member.evaluate(() => {
    const volunteers = document.querySelector('[data-todo-date-key="volunteer"]');
    const active = document.querySelector('[data-todo-active-tasks]');
    return volunteers.getBoundingClientRect().top < active.getBoundingClientRect().top;
  })).toBe(true);
  await member.locator('[data-todo-mode-trigger]').click();
  await member.locator('[data-todo-mode-option="gantt"]').click();
  await expect(member.locator('[data-todo-gantt-bucket]').first()).toHaveAttribute('data-todo-gantt-bucket', 'volunteer');
  await member.locator('[data-todo-mode-trigger]').click();
  await member.locator('[data-todo-mode-option="default"]').click();
  await member.reload();
  await expect(member.locator(`[data-alert-task-id="${task.id}"]`)).toHaveCount(1);
  await member.setViewportSize({ width: 390, height: 844 });
  await member.goto('/dashboard');
  const homeRow = member.locator(`[data-dashboard-action-task-id="${task.id}"]`);
  await expect(homeRow.locator('[data-volunteer-task]')).toBeVisible({ timeout: 15000 });
  await homeRow.locator('[data-volunteer-task]').selectOption('volunteer');
  await expect(page.locator('#volunteer-assignment-summary')).toContainText('1 confirmed');
  await expect(member.locator(`[data-alert-task-id="${task.id}"]`)).toHaveCount(0);
  await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).volunteer.accepted_count).toBe(1);
  const notifications = await page.request.get('/api/notifications');
  expect(JSON.stringify(await notifications.json())).toContain('volunteer_accepted');
  await member.goto(`/tree/project/${state.project.id}`);
  await expect(member.locator(`[data-tree-project-board="${state.project.id}"] [data-volunteer-task="${task.id}"]`).first()).toHaveText(/Accepted/, { timeout: 15000 });
  await expect(member.locator(`[data-tree-project-board="${state.project.id}"] [data-volunteer-task="${task.id}"]`).first()).toBeVisible();
  await memberContext.close();
});

test('volunteer capacity is enforced for duplicate, concurrent, and unauthorized requests', async ({ page, browser, request }) => {
  test.setTimeout(60000);
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, { project_id: state.project.id, title: 'One volunteer place', assignee_email: state.owner.email, assignee_mode: 'volunteer', volunteers_required: 1 });
  const memberContext = await browser.newContext();
  const member = await memberContext.newPage();
  await login(member, state.member.email, state.member.password);
  expect((await member.request.post(`/api/tasks/${task.id}/volunteer`)).status()).toBe(403);
  const assignment = await page.request.post('/api/assignments', { data: { target_type: 'task', target_id: task.id, email: state.member.email } });
  expect(assignment.ok()).toBeTruthy();
  await member.goto('/todo');
  await expect(member.locator(`.todo-item[data-task-id="${task.id}"]`).locator('[data-volunteer-task]')).toBeVisible();
  const results = await Promise.all([
    page.request.post(`/api/tasks/${task.id}/volunteer`),
    member.request.post(`/api/tasks/${task.id}/volunteer`),
  ]);
  expect(results.map(result => result.status()).sort()).toEqual([200, 409]);
  const winner = results[0].ok() ? page : member;
  expect((await winner.request.post(`/api/tasks/${task.id}/volunteer`)).ok()).toBeTruthy();
  const fresh = await fetchTaskViaApi(page, task.id);
  expect(fresh.assignee_mode).toBe('volunteer');
  expect(fresh.volunteer.accepted_count).toBe(1);
  for (const count of [0, -1, 1.5, '2', true]) {
    expect((await page.request.patch(`/api/tasks/${task.id}`, { data: { volunteers_required: count } })).status()).toBe(400);
  }
  await patchTask(page, task.id, { assignee_mode: 'default' });
  expect((await member.request.post(`/api/tasks/${task.id}/volunteer`)).status()).toBe(409);
  await memberContext.close();
});

test('volunteer buttons work in tree and gantt and requests reopen when a volunteer is removed', async ({ page, browser, request }) => {
  test.setTimeout(60000);
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  expect((await page.request.patch(`/api/projects/${state.project.id}`, { data: { start_date: isoDateWithOffset(-2), end_date: isoDateWithOffset(30) } })).ok()).toBeTruthy();
  const task = await createTask(page, { project_id: state.project.id, group_id: state.group.id, title: 'Gantt volunteer request', assignee_email: state.member.email, assignee_mode: 'volunteer', volunteers_required: 2, due_mode: 'date', due_at: isoDateWithOffset(2) });
  const assign = await page.request.post('/api/assignments', { data: { target_type: 'task', target_id: task.id, email: state.owner.email } });
  expect(assign.ok()).toBeTruthy();
  const memberContext = await browser.newContext();
  const member = await memberContext.newPage();
  await login(member, state.member.email, state.member.password);
  await member.goto(`/tree/project/${state.project.id}`);
  const board = member.locator(`[data-tree-project-board="${state.project.id}"]`);
  await expect(board.locator(`[data-volunteer-task="${task.id}"]`).first()).toHaveText(/Volunteer/);
  await board.locator('[data-project-mode-button="gantt"]').click();
  const ganttButton = board.locator(`[data-project-gantt] [data-volunteer-task="${task.id}"]`);
  await expect(ganttButton).toBeVisible();
  await ganttButton.selectOption('volunteer');
  await expect(ganttButton).toHaveText(/Accepted/);
  await expect(ganttButton).toBeEnabled();
  await page.goto(`/task/${task.id}`);
  await expect(page.locator('#discussion-volunteer select')).toHaveText(/Volunteer/);
  await page.locator('#discussion-volunteer select').selectOption('volunteer');
  await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).volunteer.accepted_count).toBe(2);
  await member.goto('/todo');
  await expect(member.locator(`[data-alert-task-id="${task.id}"]`)).toHaveCount(0);
  const fresh = await fetchTaskViaApi(page, task.id);
  const memberAssignment = fresh.assignments.find(row => row.user_id === state.member.id);
  expect((await page.request.delete(`/api/assignments/${memberAssignment.id}`)).ok()).toBeTruthy();
  await page.request.post('/api/assignments', { data: { target_type: 'task', target_id: task.id, email: state.member.email } });
  await expect(member.locator(`[data-alert-task-id="${task.id}"]`)).toHaveCount(1);
  await expect(member.locator('.todo-date-group').first()).toHaveAttribute('data-todo-date-key', 'volunteer');
  await patchTask(page, task.id, { locked: true });
  await expect(member.locator(`.todo-item[data-task-id="${task.id}"] [data-volunteer-task]`)).toBeDisabled();
  expect((await member.request.post(`/api/tasks/${task.id}/volunteer`)).status()).toBe(423);
  await memberContext.close();
});

test('email collaborators can volunteer and notify the creator without exceeding capacity', async ({ page, browser, request }) => {
  test.setTimeout(60000);
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, { project_id: state.project.id, title: 'Email volunteer request', assignee_email: state.collaborator.email, assignee_mode: 'volunteer', volunteers_required: 1 });
  await page.goto(`/task/${task.id}`);
  const context = await browser.newContext();
  const collaborator = await context.newPage();
  await collaborator.goto(`/collaborators/${state.collaborator.access_token}`);
  const button = collaborator.locator(`[data-collab-volunteer="${task.id}"]`);
  await expect(button).toHaveText(/Volunteer/);
  await button.selectOption('accept');
  await expect(button).toHaveText(/Accepted/);
  await expect(button).toBeEnabled();
  await expect(page.locator('#volunteer-assignment-summary')).toContainText('1 confirmed');
  const notifications = await page.request.get('/api/notifications');
  expect(JSON.stringify(await notifications.json())).toContain('volunteer_accepted');
  expect((await fetchTaskViaApi(page, task.id)).volunteer.accepted_count).toBe(1);
  await expect(button.locator('option[value="unvolunteer"]')).toHaveText('Un-volunteer');
  await button.selectOption('unvolunteer');
  await expect(button.locator('option[value="accept"]')).toHaveCount(1);
  await expect(page.locator('#volunteer-assignment-summary')).toHaveText('1 invited; 0 confirmed');
  await button.selectOption('accept');
  await expect(page.locator('#volunteer-assignment-summary')).toHaveText('1 invited; 1 confirmed');
  await button.selectOption('decline');
  await expect(button).toHaveCount(0);
  await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).assignments.length).toBe(0);
  await expect(page.locator('#volunteer-assignment-summary')).toContainText('0 confirmed');
  await context.close();
});

test('volunteer invitations preserve normal assignment tools and only confirmed people count toward completion', async ({ page, browser, request }) => {
  test.setTimeout(60000);
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, { project_id: state.project.id, title: 'Volunteer completion', assignee_mode: 'volunteer', volunteers_required: 1 });
  await patchTask(page, task.id, { status_mode: 'multi' });
  expect((await page.request.post(`/api/tasks/${task.id}/assign_all`)).ok()).toBeTruthy();
  const fresh = await fetchTaskViaApi(page, task.id);
  expect(fresh.assignee_mode).toBe('volunteer');
  expect(fresh.assignments).toHaveLength(2);
  await page.goto('/dashboard');
  await expect(page.locator(`[data-dashboard-action-task-id="${task.id}"]`)).toBeVisible();
  const context = await browser.newContext();
  const member = await context.newPage();
  await login(member, state.member.email, state.member.password);
  expect((await member.request.post(`/api/tasks/${task.id}/volunteer`)).ok()).toBeTruthy();
  await expect(page.locator(`[data-dashboard-action-task-id="${task.id}"]`)).toHaveCount(0);
  await patchTask(member, task.id, { user_status: 'complete', status_user_id: state.member.id });
  await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).status_meta.aggregate_state).toBe('complete');
  await patchTask(page, task.id, { volunteers_required: 2 });
  await expect(page.locator(`[data-alert-task-id="${task.id}"]`)).toHaveCount(1);
  await expect(page.locator(`[data-dashboard-action-task-id="${task.id}"]`).locator('[data-volunteer-task]')).toBeVisible();
  expect((await page.request.post(`/api/tasks/${task.id}/volunteer`)).ok()).toBeTruthy();
  expect((await page.request.patch(`/api/tasks/${task.id}`, { data: { volunteers_required: 1 } })).status()).toBe(400);
  await patchTask(page, task.id, { user_status: 'complete', status_user_id: state.owner.id });
  await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).status_meta.aggregate_state).toBe('complete');
  await context.close();
});

test('adding invitees through the drawer preserves volunteer mode and updates its required count warning', async ({ page, request }) => {
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, { project_id: state.project.id, title: 'Invite through the picker' });
  await page.goto(`/task/${task.id}`);
  await page.locator('#task-assignment-mode').selectOption('volunteer');
  await expect(page.locator('#task-volunteers-required')).toHaveValue('');
  await page.locator('#task-volunteers-required').fill('1');
  await page.locator('#volunteer-assignment-summary').click();
  await expect(page.locator('#task-assignment-mode')).toHaveClass(/needs-volunteers/);
  await page.locator('#task-settings-assignee').focus();
  await page.locator('.assign-suggest:visible button').filter({ has: page.locator('.assign-suggest-label', { hasText: /^Member$/ }) }).click();
  await expect(page.locator('#task-assignment-mode')).toHaveValue('volunteer');
  await expect(page.locator('#task-assignment-mode')).not.toHaveClass(/needs-volunteers/);
  await expect(page.locator('#volunteer-assignment-summary')).toHaveText('1 invited; 0 confirmed');
  const fresh = await fetchTaskViaApi(page, task.id);
  expect(fresh.assignee_mode).toBe('volunteer');
  expect(fresh.assignments.map(row => row.user_id)).toEqual([state.member.id]);
});


test('volunteer dropdown decline removes invitation and unvolunteer reopens a place live', async ({ page, browser, request }) => {
  test.setTimeout(60000);
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, { project_id: state.project.id, title: 'Reopen volunteer place', assignee_email: state.member.email, assignee_mode: 'volunteer', volunteers_required: 1 });
  await page.goto(`/task/${task.id}`);
  const context = await browser.newContext();
  const member = await context.newPage();
  await login(member, state.member.email, state.member.password);
  await member.goto(`/task/${task.id}`);
  const menu = member.locator('#discussion-volunteer select');
  await expect(menu).toBeVisible();
  await expect.poll(async () => {
    const box = await menu.boundingBox();
    return box ? box.height : Infinity;
  }).toBeLessThanOrEqual(26);
  await menu.selectOption('volunteer');
  const unvolunteer = page.locator('[data-unvolunteer-assignment]');
  await expect(unvolunteer).toBeVisible();
  const assignmentId = (await fetchTaskViaApi(page, task.id)).assignments[0].id;
  await patchTask(page, task.id, { locked: true });
  await expect(unvolunteer).toBeDisabled();
  expect((await page.request.delete(`/api/tasks/${task.id}/volunteer/${assignmentId}`)).status()).toBe(423);
  expect((await member.request.post(`/api/tasks/${task.id}/volunteer/decline`)).status()).toBe(423);
  await patchTask(page, task.id, { locked: false });
  await expect(unvolunteer).toBeEnabled();
  await unvolunteer.click();
  await expect(page.locator('#volunteer-assignment-summary')).toHaveText('1 invited; 0 confirmed');
  await expect(member.locator(`[data-alert-task-id="${task.id}"]`)).toHaveCount(1);
  await expect(menu.locator('option[value="volunteer"]')).toHaveCount(1);
  expect((await fetchTaskViaApi(page, task.id)).assignments[0].id).toBe(assignmentId);
  expect((await page.request.post(`/api/tasks/${task.id}/volunteer/decline`)).status()).toBe(403);
  await menu.selectOption('decline');
  await expect(page.locator('#volunteer-assignment-summary')).toHaveText('0 invited; 0 confirmed');
  await expect(member.locator(`[data-alert-task-id="${task.id}"]`)).toHaveCount(0);
  expect((await fetchTaskViaApi(page, task.id)).assignments).toHaveLength(0);
  await context.close();
});

test('creators can track outstanding requests above Todo in every layout', async ({ page, browser, request }) => {
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const tasks = {};
  for (const mode of ['volunteer', 'confirm']) {
    const task = await createTask(page, {
      project_id: state.project.id, title: 'Track ' + mode, assignee_email: state.member.email,
      due_mode: 'date', due_at: isoDateWithOffset(3),
    });
    await patchTask(page, task.id, { assignee_mode: mode });
    tasks[mode] = task;
  }
  expect((await page.request.post('/api/assignments', { data: {
    target_type: 'task', target_id: tasks.volunteer.id, email: state.collaborator.email,
  } })).ok()).toBeTruthy();
  await page.goto('/todo');
  const section = page.locator('[data-todo-pending-requests]');
  for (const mode of ['default', 'compact', 'gantt']) {
    await page.locator('[data-todo-mode-trigger]').click();
    await page.locator(`[data-todo-mode-option="${mode}"]`).click();
    const block = mode === 'gantt' ? page.locator('[data-todo-gantt-bucket="awaiting"]') : section;
    await expect(block.locator('[data-response="invited"]')).toHaveCount(2);
    await expect(block.locator('[data-response="unconfirmed"]')).toBeVisible();
    await expect(block.getByRole('button', { name: 'Track volunteer' })).toBeVisible();
    if (mode === 'gantt') {
      await expect(section).toBeHidden();
      await expect(block.locator(`[data-gantt-track][data-task-id="${tasks.confirm.id}"]`)).toHaveAttribute('data-task-due-date', new RegExp('^' + isoDateWithOffset(3)));
      await expect(page.locator(`[data-todo-gantt-task="${tasks.confirm.id}"]`)).toHaveCount(1);
    } else {
      await expect(section.getByText('Assignment confirmation · 1 pending')).toBeVisible();
    }
    await expect(block.locator('input, [role="checkbox"], [data-todo-check-toggle]')).toHaveCount(0);
  }
  const timeline = page.locator('[data-todo-gantt-bucket="awaiting"]');
  await timeline.getByRole('button', { name: 'Track confirm' }).click();
  await expect(page.locator('#task-assignment-mode')).toHaveValue('confirm');
  const context = await browser.newContext();
  try {
    const member = await context.newPage();
    await login(member, state.member.email, state.member.password);
    await member.goto('/todo');
    await expect(member.locator('[data-todo-pending-requests]')).toBeHidden();
    expect((await member.request.post(`/api/tasks/${tasks.volunteer.id}/volunteer`)).ok()).toBeTruthy();
    await expect(timeline.locator('[data-response="confirmed"]')).toBeVisible();
    await expect(timeline.locator('[data-response="invited"]')).toHaveCount(1);
    expect((await member.request.post(`/api/tasks/${tasks.confirm.id}/volunteer/decline`)).ok()).toBeTruthy();
    await expect(timeline.getByRole('button', { name: 'Track confirm' })).toHaveCount(0);
    await page.locator('[data-todo-mode-trigger]').click();
    await page.locator('[data-todo-mode-option="compact"]').click();
    await expect(section.locator('[data-response="confirmed"]')).toBeVisible();
  } finally {
    await context.close();
  }
});

for (const mode of ['confirm', 'volunteer']) {
  test(`creator can also respond in Todo and inspect the ${mode} response donut`, async ({ page, request }) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    const task = await createTask(page, {
      project_id: state.project.id, title: 'Shared request', assignee_email: state.owner.email,
    });
    await patchTask(page, task.id, {
      assignee_mode: mode, ...(mode === 'volunteer' ? { volunteers_required: 3 } : {}),
    });
    expect((await page.request.post('/api/assignments', { data: {
      target_type: 'task', target_id: task.id, email: state.member.email,
    } })).ok()).toBeTruthy();
    await page.goto('/todo');
    await page.locator('[data-todo-mode-trigger]').click();
    await page.locator('[data-todo-mode-option="gantt"]').click();
    const rows = page.locator(`[data-todo-gantt-task="${task.id}"]`);
    await expect(rows).toHaveCount(2);
    await expect(rows.first().locator('[data-volunteer-task]')).toHaveCount(0);
    await rows.last().locator('[data-volunteer-task]').selectOption('volunteer');
    const avatars = rows.first().locator('todo-response-avatars');
    await expect(avatars.locator('[data-response="confirmed"]')).toBeVisible();
    const titleRow = rows.first().locator('.project-gantt-task-title-row');
    const title = titleRow.locator('.project-gantt-task-title');
    const titleWidth = await title.evaluate(node => node.scrollWidth);
    const rightGap = avatar => avatar.evaluate(node =>
      node.closest('.project-gantt-task-title-row').getBoundingClientRect().right - node.getBoundingClientRect().right);
    expect(Math.abs(await rightGap(avatars.locator('.todo-avatar-strip')))).toBeLessThan(1);
    await titleRow.evaluate((node, width) => { node.style.width = width + 'px'; }, titleWidth + 40);

    const donut = avatars.locator('.todo-response-donut');
    await expect(donut).toBeVisible();
    await expect(donut).toHaveText('2');
    expect(Math.abs(await rightGap(donut))).toBeLessThan(1);
    expect(await title.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await donut.hover();
    const roster = page.locator('#todo-response-roster');
    const people = roster.getByRole('listitem');
    await expect(people).toHaveCount(2);
    const member = people.filter({ hasText: 'Member' });
    if (mode === 'confirm') await expect(member).toContainText('Unconfirmed');
    else await expect(member).toHaveText(/^[^·]*Member$/);
    await donut.click();
    await page.mouse.move(1, 1);
    await page.waitForTimeout(300);
    await expect(roster).toBeVisible();
    expect(await roster.evaluate(node => node.scrollHeight <= node.clientHeight)).toBe(true);
    await expect(people.filter({ hasText: 'Owner' })).toContainText(mode === 'confirm' ? 'Confirmed' : 'Volunteered');
    await expect(member.locator('.todo-response-avatar')).toBeVisible();
    await member.hover();
    await expect(page.locator('#person-hover-card')).toContainText(state.member.email);
    await page.keyboard.press('Escape');
    await expect(roster).toBeHidden();
    await donut.press('Enter');
    await expect(people.first()).toBeFocused();
    await page.keyboard.press('Escape');
    const colors = await donut.evaluate(node => getComputedStyle(node).backgroundImage);
    expect(colors).toContain(mode === 'confirm' ? '50%' : '33.3333%');
    expect(colors).toMatch(/^conic-gradient\(rgb\(84, 187, 133\)/);
    expect(colors).toContain(mode === 'confirm' ? 'rgb(236, 121, 121)' : 'rgb(146, 154, 164)');
    await titleRow.evaluate((node, width) => { node.style.width = width + 'px'; }, titleWidth);
    expect(await title.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
    await titleRow.evaluate(node => { node.style.width = ''; });
    await expect(donut).toBeHidden();
    await expect(avatars.locator('[data-response="confirmed"]')).toBeVisible();
  });
}

for (const mode of ['volunteer', 'confirm']) {
  test(`${mode} mode asks every invitee independently without an implicit capacity`, async ({ page, browser, request }) => {
    test.setTimeout(60000);
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    const task = await createTask(page, {
      project_id: state.project.id, title: `Everyone responds: ${mode}`,
      assignee_email: state.member.email, due_mode: 'none',
    });
    expect((await fetchTaskViaApi(page, task.id)).volunteers_required).toBeNull();
    await page.goto(`/task/${task.id}`);
    if (mode === 'confirm') await patchTask(page, task.id, { volunteers_required: 1 });
    await page.locator('#task-assignment-mode').selectOption(mode);
    await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).assignee_mode).toBe(mode);
    const count = page.locator('#task-volunteers-required');
    if (mode === 'volunteer') {
      await expect(count).toHaveValue('');
      await count.fill('2');
      await count.press('Tab');
      await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).volunteers_required).toBe(2);
      await count.fill('');
      await count.press('Tab');
      await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).volunteers_required).toBeNull();
      await expect(page.locator('#task-assignment-mode')).not.toHaveClass(/needs-volunteers/);
    } else {
      await expect(count).toBeHidden();
    }
    expect((await page.request.post(`/api/tasks/${task.id}/assign_all`)).ok()).toBeTruthy();
    await expect(page.locator('#task-assignment-mode')).toHaveValue(mode);
    const context = await browser.newContext();
    const member = await context.newPage();
    await login(member, state.member.email, state.member.password);
    await member.goto('/todo');
    await page.goto('/todo');
    const ownerMenu = page.locator(`.todo-item[data-task-id="${task.id}"] [data-volunteer-task]`);
    const memberMenu = member.locator(`.todo-item[data-task-id="${task.id}"] [data-volunteer-task]`);
    const responseLabel = mode === 'confirm' ? 'Confirm' : 'Volunteer';
    await expect(memberMenu.locator('option[value="volunteer"]')).toHaveText(responseLabel);
    await memberMenu.selectOption('volunteer');
    await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).volunteer.accepted_count).toBe(1);
    // The first response must not hide the remaining user's task or prompt.
    await expect(ownerMenu).toBeVisible();
    await expect(ownerMenu.locator('option[value="volunteer"]')).toHaveText(responseLabel);
    await page.reload();
    await expect(ownerMenu.locator('option[value="volunteer"]')).toHaveText(responseLabel);
    await ownerMenu.selectOption('volunteer');
    await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).volunteer.accepted_count).toBe(2);
    await expect(ownerMenu).toHaveText(mode === 'confirm' ? /Confirmed/ : /Accepted/);
    expect((await page.request.post(`/api/tasks/${task.id}/volunteer`)).ok()).toBeTruthy();
    const notifications = await page.request.get('/api/notifications');
    expect(JSON.stringify(await notifications.json())).toContain(mode === 'confirm' ? 'assignment_confirmed' : 'volunteer_accepted');

    // Newly invited email collaborators must also be able to respond after others.
    expect((await page.request.post('/api/assignments', { data: {
      target_type: 'task', target_id: task.id, email: state.collaborator.email,
    } })).ok()).toBeTruthy();
    expect((await fetchTaskViaApi(page, task.id)).assignee_mode).toBe(mode);
    const collaborator = await context.newPage();
    await collaborator.goto(`/collaborators/${state.collaborator.access_token}`);
    const collabMenu = collaborator.locator(`[data-collab-volunteer="${task.id}"]`);
    await expect(collabMenu.locator('option[value="accept"]')).toHaveText(responseLabel);
    await collabMenu.selectOption('accept');
    await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).volunteer.accepted_count).toBe(3);
    const kind = mode === 'confirm' ? 'assignment_confirmed' : 'volunteer_accepted';
    const creatorResponses = async () => {
      const response = await page.request.get('/api/notifications');
      return (await response.json()).regular_notifications.filter(row => row.task_id === task.id && row.kind === kind);
    };
    expect((await member.request.post(`/api/tasks/${task.id}/volunteer`)).ok()).toBeTruthy();
    const responses = await creatorResponses();
    expect(responses).toHaveLength(2);
    expect(responses.map(row => row.detail_payload.actor_name).sort()).toEqual(['Email Collaborator', 'Member']);
    const creatorMenu = page.locator('[data-notification-kind="regular"] .notifications-menu');
    for (const response of responses) {
      await expect(creatorMenu.locator(`[data-notification-id="${response.id}"]`)).toContainText(response.preview);
    }
    await collabMenu.selectOption('decline');
    await expect(collabMenu).toHaveCount(0);
    await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).volunteer.accepted_count).toBe(2);
    await memberMenu.selectOption('decline');
    await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).assignments.length).toBe(1);
    await context.close();
  });
}

for (const mode of ['volunteer', 'confirm']) {
  test(`${mode} names and responses survive live updates, repeated invitations, and reload`, async ({ page, browser, request }) => {
    test.setTimeout(60000);
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    const task = await createTask(page, { project_id: state.project.id, title: 'Keep every response ' + mode, assignee_mode: mode });
    for (const email of [state.owner.email, state.member.email, state.collaborator.email]) {
      expect((await page.request.post('/api/assignments', { data: { target_type: 'task', target_id: task.id, email } })).ok()).toBeTruthy();
    }
    const original = await fetchTaskViaApi(page, task.id);
    const ids = original.assignments.map(row => row.id).sort((a, b) => a - b);
    await page.goto(`/task/${task.id}`);
    const rows = page.locator('#task-settings-assignments [data-assignment-id]');
    await expect(rows).toHaveCount(3);
    const context = await browser.newContext();
    try {
      const member = await context.newPage();
      await login(member, state.member.email, state.member.password);
      const collaborator = await context.newPage();
      await collaborator.goto(`/collaborators/${state.collaborator.access_token}`);
      // Exercise account and email responses while the owner keeps the list open.
      const responses = await Promise.all([
        page.request.post(`/api/tasks/${task.id}/volunteer`),
        member.request.post(`/api/tasks/${task.id}/volunteer`),
      ]);
      responses.forEach(response => expect(response.ok()).toBeTruthy());
      await collaborator.locator(`[data-collab-volunteer="${task.id}"]`).selectOption('accept');
      await expect(page.locator('#volunteer-assignment-summary')).toHaveText('3 invited; 3 confirmed');
      await expect(rows).toHaveCount(3);
      await expect(page.locator('#task-settings-assignments [data-assignment-response="confirmed"]')).toHaveCount(3);
      for (let repeat = 0; repeat < 2; repeat++) {
        expect((await page.request.post(`/api/tasks/${task.id}/assign_all`)).ok()).toBeTruthy();
        expect((await page.request.post('/api/assignments', { data: { target_type: 'task', target_id: task.id, email: state.member.email } })).ok()).toBeTruthy();
      }
      await patchTask(page, task.id, { title: 'Responses retained ' + mode });
      // Opening the task URL again loads a fresh document and persisted assignments.
      await page.goto(`/task/${task.id}`);
      await expect(rows).toHaveCount(3);
      await expect(page.locator('#volunteer-assignment-summary')).toHaveText('3 invited; 3 confirmed');
      const saved = await fetchTaskViaApi(page, task.id);
      expect(saved.assignments.map(row => row.id).sort((a, b) => a - b)).toEqual(ids);
      expect(saved.volunteer.accepted_assignment_ids.sort((a, b) => a - b)).toEqual(ids);
      const memberId = saved.assignments.find(row => row.user_id === state.member.id).id;
      await page.locator(`[data-unvolunteer-assignment="${memberId}"]`).click();
      await expect(page.locator(`#task-settings-assignments [data-assignment-id="${memberId}"]`)).toHaveAttribute('data-assignment-response', 'pending');
      await expect(rows).toHaveCount(3);
      expect((await member.request.post(`/api/tasks/${task.id}/volunteer`)).ok()).toBeTruthy();
      await expect(page.locator('#volunteer-assignment-summary')).toHaveText('3 invited; 3 confirmed');
      await expect(rows).toHaveCount(3);
    } finally {
      await context.close();
    }
  });
}

test('a delayed volunteer response cannot erase a newer assignee from the open list', async ({ page, browser, request }) => {
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, { project_id: state.project.id, title: 'Delayed volunteer response', assignee_email: state.owner.email, assignee_mode: 'volunteer' });
  await page.goto(`/task/${task.id}`);
  const context = await browser.newContext();
  const member = await context.newPage();
  await login(member, state.member.email, state.member.password);
  let releaseResponse;
  let responseCaptured;
  const release = new Promise(resolve => { releaseResponse = resolve; });
  const captured = new Promise(resolve => { responseCaptured = resolve; });
  await page.route(`**/api/tasks/${task.id}/volunteer`, async route => {
    const response = await route.fetch();
    responseCaptured();
    await release;
    await route.fulfill({ response });
  });
  try {
    await page.locator('#discussion-volunteer select').selectOption('volunteer');
    await captured;
    expect((await page.request.post('/api/assignments', { data: { target_type: 'task', target_id: task.id, email: state.member.email } })).ok()).toBeTruthy();
    expect((await member.request.post(`/api/tasks/${task.id}/volunteer`)).ok()).toBeTruthy();
    await expect(page.locator('#volunteer-assignment-summary')).toHaveText('2 invited; 2 confirmed');
    const saved = await fetchTaskViaApi(page, task.id);
    const addedId = saved.assignments.find(row => row.user_id === state.member.id).id;
    const addedRow = page.locator(`#task-settings-assignments [data-assignment-id="${addedId}"]`);
    await expect(addedRow).toBeVisible();
    const delivered = page.waitForResponse(response => response.url().endsWith(`/api/tasks/${task.id}/volunteer`) && response.request().method() === 'POST');
    releaseResponse();
    await (await delivered).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(page.locator('#discussion-volunteer select')).toBeEnabled();
    // The delayed HTTP response must not replace the newer socket snapshot.
    await expect.poll(() => page.evaluate(id => window.__getCurrentTaskData().assignments.map(row => row.id).includes(id), addedId)).toBe(true);
    await expect(addedRow).toBeVisible();
    await expect(page.locator('#volunteer-assignment-summary')).toHaveText('2 invited; 2 confirmed');
  } finally {
    releaseResponse();
    await page.unrouteAll({ behavior: 'wait' });
    await context.close();
  }
});


for (const confirmation of [true, false]) {
  test(`volunteer dropdown ${confirmation ? 'Unaccept' : 'Un-volunteer'} restores pending requests without removing invitation`, async ({ page, browser, request }) => {
    test.setTimeout(60000);
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    const task = await createTask(page, { project_id: state.project.id, title: 'Withdraw confirmation', assignee_email: state.member.email, assignee_mode: confirmation ? 'confirm' : 'volunteer', volunteers_required: 1 });
    if (!confirmation) {
      expect((await page.request.post('/api/assignments', { data: { target_type: 'task', target_id: task.id, email: state.owner.email } })).ok()).toBeTruthy();
    }
    await page.goto(`/task/${task.id}`);
    const context = await browser.newContext();
    const member = await context.newPage();
    await login(member, state.member.email, state.member.password);
    await member.goto('/todo');
    const menu = member.locator(`.todo-item[data-task-id="${task.id}"] [data-volunteer-task]`);
    await expect(menu).toBeVisible();
    await expect(menu).toHaveCSS('background-color', 'rgb(37, 99, 235)');
    const before = await fetchTaskViaApi(page, task.id);
    await menu.selectOption('volunteer');
    await expect(page.locator('#volunteer-assignment-summary')).toContainText('1 confirmed');
    await expect(menu.locator('option[value="unvolunteer"]')).toHaveText(confirmation ? 'Unaccept' : 'Un-volunteer');
    await menu.selectOption('unvolunteer');
    await expect(page.locator('#volunteer-assignment-summary')).toContainText('0 confirmed');
    await expect(member.locator(`[data-todo-date-key="volunteer"] .todo-item[data-task-id="${task.id}"]`)).toBeVisible();
    await expect(member.locator(`[data-alert-task-id="${task.id}"]`)).toHaveCount(1);
    const after = await fetchTaskViaApi(page, task.id);
    expect(after.assignments.map(row => row.id)).toEqual(before.assignments.map(row => row.id));
    await member.goto('/dashboard');
    const homeMenu = member.locator(`[data-dashboard-action-task-id="${task.id}"] [data-volunteer-task]`);
    await expect(homeMenu).toBeVisible({ timeout: 15000 });
    await homeMenu.selectOption('volunteer');
    await expect(page.locator('#volunteer-assignment-summary')).toContainText('1 confirmed');
    await context.close();
  });
}

for (const visibility of ['everyone', 'creator']) {
  test(`unassigned poll creator can open read-only results from drawer and tree (${visibility})`, async ({ page, browser, request }) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    const task = await createTask(page, { project_id: state.project.id, group_id: state.group.id, title: 'Unassigned poll creator', assignee_email: state.member.email });
    await patchTask(page, task.id, { task_type: 'poll', poll: { question: 'Which day?', results_visibility: visibility, options: [{ id: 'monday', label: 'Monday' }, { id: 'tuesday', label: 'Tuesday' }] } });
    const context = await browser.newContext();
    const member = await context.newPage();
    await login(member, state.member.email, state.member.password);
    expect((await member.request.post(`/api/tasks/${task.id}/poll_response`, { data: { option_ids: ['monday'] } })).ok()).toBeTruthy();
    await page.goto(`/task/${task.id}`);
    const status = page.locator('#task-settings-status');
    await expect(status).toBeEnabled();
    await status.click();
    await expect(page.locator('#poll-response-dialog')).toBeVisible();
    await expect(page.locator('[data-poll-response-option="monday"] .poll-response-responder')).toHaveCount(1);
    await expect(page.locator('#poll-response-save')).toBeDisabled();
    await expect(page.locator('[data-poll-response-option="monday"]')).toBeDisabled();
    expect((await page.request.post(`/api/tasks/${task.id}/poll_response`, { data: { option_ids: ['tuesday'] } })).status()).toBe(403);
    await page.goto(`/tree/project/${state.project.id}`);
    await waitForTreeProjectReady(page, state.project.id, task.id);
    await openPollDialogFromTree(page, task.id);
    await expect(page.locator('[data-poll-response-option="monday"] .poll-response-responder')).toHaveCount(1);
    await expect(page.locator('#poll-response-save')).toBeDisabled();
    await context.close();
  });
}

test('unassigned non-creator can view public poll results but not creator-only results', async ({ page, browser, request }) => {
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, { project_id: state.project.id, group_id: state.group.id, title: 'Read only poll viewer', assignee_email: state.owner.email });
  const poll = { question: 'Which venue?', results_visibility: 'everyone', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] };
  await patchTask(page, task.id, { task_type: 'poll', poll });
  expect((await page.request.post(`/api/tasks/${task.id}/poll_response`, { data: { option_ids: ['a'] } })).ok()).toBeTruthy();
  const context = await browser.newContext();
  const member = await context.newPage();
  await login(member, state.member.email, state.member.password);
  await member.goto(`/task/${task.id}`);
  await expect(member.locator('#task-settings-status')).toBeEnabled();
  await member.locator('#task-settings-status').click();
  await expect(member.locator('#poll-response-dialog')).toBeVisible();
  await expect(member.locator('[data-poll-response-option="a"] .poll-response-responder')).toHaveCount(1);
  await expect(member.locator('#poll-response-save')).toBeDisabled();
  expect((await member.request.post(`/api/tasks/${task.id}/poll_response`, { data: { option_ids: ['b'] } })).status()).toBe(403);
  await patchTask(page, task.id, { poll: { ...poll, results_visibility: 'creator' } });
  await member.goto(`/task/${task.id}`);
  await expect(member.locator('#task-settings-status')).toBeVisible();
  await expect(member.locator('#task-settings-status')).toBeDisabled();
  const privateTask = await fetchTaskViaApi(member, task.id);
  expect(privateTask.status_meta.poll_results_visible).toBe(false);
  expect(privateTask.status_meta.poll_option_results.flatMap(option => option.responders)).toEqual([]);
  await member.goto(`/tree/project/${state.project.id}`);
  await waitForTreeProjectReady(member, state.project.id, task.id);
  await openPollDialogFromTree(member, task.id);
  await expect(member.locator('#poll-response-options .poll-response-responder')).toHaveCount(0);
  await expect(member.locator('#poll-response-save')).toBeDisabled();
  await context.close();
});

// Eventual assertions can pass during an optimistic flash. Sample for longer
// than the reported 2-3 second reversal window, checking UI and persisted state.
async function expectStableFor(check, durationMs = 4500) {
  const deadline = Date.now() + durationMs;
  do {
    await check();
    await new Promise(resolve => setTimeout(resolve, 200));
  } while (Date.now() < deadline);
}

test('drawer multi-status mode persists beyond delayed settings refresh', async ({ page, request }) => {
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, { project_id: state.project.id, title: 'Persist multi mode from UI', assignee_email: state.owner.email });
  await page.goto(`/task/${task.id}`);
  const saved = page.waitForResponse(response => response.url().endsWith(`/api/tasks/${task.id}`) && response.request().method() === 'PATCH');
  await page.locator('[data-status-mode-option="multi"]').click();
  await (await saved).finished();
  await expectStableFor(async () => {
    const fresh = await fetchTaskViaApi(page, task.id);
    expect(fresh.status_mode).toBe('multi');
    expect(await page.locator('#task-settings-status-mode').inputValue()).toBe('multi');
  });
});

test('existing multi-status completion stays complete after socket and settings refreshes', async ({ page, request }) => {
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, { project_id: state.project.id, title: 'Stable per-user completion', assignee_email: state.owner.email });
  await createAssignment(page, task.id, state.member.email);
  await patchTask(page, task.id, { status_mode: 'multi' });
  await page.goto(`/task/${task.id}`);
  await page.locator('#task-settings-status').click();
  const choice = page.locator(`#multi-status-menu [data-multi-status-user-id="${state.owner.id}"] [data-status-value="complete"]`);
  await choice.click();
  await expect(choice).toHaveClass(/is-active/);
  await expectStableFor(async () => {
    const fresh = await fetchTaskViaApi(page, task.id);
    expect(fresh.status_meta.my_status).toBe('complete');
    const current = await page.evaluate(() => window.__getCurrentTaskData());
    expect(current.status_meta.my_status).toBe('complete');
    expect(await choice.getAttribute('class')).toContain('is-active');
  });
});

test('multi-status completion survives a stale snapshot delivered three seconds later', async ({ page, request }) => {
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, { project_id: state.project.id, title: 'Delayed multi-status snapshot', assignee_email: state.owner.email });
  await patchTask(page, task.id, { status_mode: 'multi' });
  await page.goto(`/task/${task.id}`);
  await expect(page.locator('#task-settings-status')).toBeVisible();
  let captured;
  const capturedPromise = new Promise(resolve => { captured = resolve; });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let intercept = true;
  await page.route(`**/api/tasks/${task.id}`, async route => {
    if (route.request().method() !== 'GET' || !intercept) return route.continue();
    intercept = false;
    const response = await route.fetch();
    captured();
    await gate;
    await route.fulfill({ response });
  });
  try {
    await page.evaluate(id => {
      window.__delayedStatusSnapshot = window.__fetchTaskSnapshot(id, { preferCache: false })
        .then(task => window.__applyTaskRowUpdate(task));
    }, task.id);
    await capturedPromise;
    await page.locator('#task-settings-status').click();
    const choice = page.locator(`#multi-status-menu [data-multi-status-user-id="${state.owner.id}"] [data-status-value="complete"]`);
    await choice.click();
    await expect(choice).toHaveClass(/is-active/);
    await expectStableFor(async () => {
      expect((await page.evaluate(() => window.__getCurrentTaskData())).status_meta.my_status).toBe('complete');
    }, 3000);
    release();
    await page.evaluate(() => window.__delayedStatusSnapshot);
    await expectStableFor(async () => {
      expect((await fetchTaskViaApi(page, task.id)).status_meta.my_status).toBe('complete');
      expect((await page.evaluate(() => window.__getCurrentTaskData())).status_meta.my_status).toBe('complete');
      expect(await page.locator('#task-settings-status').getAttribute('data-status-state')).toBe('complete');
    });
  } finally {
    release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

for (const surface of ['drawer', 'tree', 'todo']) {
  test(`multi-status completion remains stable in ${surface} after delayed replies and remote edits`, async ({ page, browser, request }) => {
    test.setTimeout(60000);
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    const task = await createTask(page, { project_id: state.project.id, group_id: state.group.id, title: 'Stable multi completion ' + surface, assignee_email: state.owner.email, due_mode: 'date', due_at: isoDateWithOffset(0) });
    await createAssignment(page, task.id, state.member.email);
    await page.goto(`/task/${task.id}`);
    await page.locator('[data-status-mode-option="multi"]').click();
    await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).status_mode).toBe('multi');
    const context = await browser.newContext();
    const observer = await context.newPage();
    await login(observer, state.member.email, state.member.password);
    await observer.goto(`/task/${task.id}`);
    await expect(observer.locator('#task-settings-status')).toHaveAttribute('data-status-mode', 'multi');

    let captured;
    const capturedPromise = new Promise(resolve => { captured = resolve; });
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route(`**/api/tasks/${task.id}`, async route => {
      const body = route.request().postDataJSON();
      if (route.request().method() !== 'PATCH' || !body || body.user_status !== 'complete') return route.continue();
      const response = await route.fetch();
      captured();
      await gate;
      await route.fulfill({ response });
    });
    try {
      if (surface === 'tree') {
        await page.goto(`/tree/project/${state.project.id}`);
        await waitForTreeProjectReady(page, state.project.id, task.id);
        await page.locator(`[data-task-row-id="${task.id}"] .task-status-multi-button`).first().click();
      } else if (surface === 'todo') {
        await page.goto('/todo');
        await page.locator(`.todo-item[data-task-id="${task.id}"] .task-status-multi-button`).click();
      } else {
        await page.locator('#task-settings-status').click();
      }
      const choice = page.locator(`#multi-status-menu [data-multi-status-user-id="${state.owner.id}"] [data-status-value="complete"]`);
      await choice.click();
      await capturedPromise;
      // Keep the HTTP acknowledgment pending for three seconds. The socket
      // update arrives first, followed by a newer edit in the other browser.
      await expectStableFor(async () => {
        const fresh = await fetchTaskViaApi(page, task.id);
        expect(fresh.status_meta.my_status).toBe('complete');
        const remote = await observer.evaluate(() => window.__getCurrentTaskData());
        expect(remote.status_meta.user_statuses.find(row => row.user_id === state.owner.id).status).toBe('complete');
      }, 3000);
      await patchTask(observer, task.id, { title: 'Remote edit after completing ' + surface, user_status: 'complete', status_user_id: state.member.id });
      const memberChoice = page.locator(`#multi-status-menu [data-multi-status-user-id="${state.member.id}"] [data-status-value="complete"]`);
      await expect.poll(() => page.evaluate(id => {
        const host = document.querySelector('[data-task-status-host="' + id + '"]');
        return host && host._taskPayload && host._taskPayload.status_meta.aggregate_state;
      }, task.id)).toBe('complete');
      release();
      await expect(choice).toHaveClass(/is-active/);
      await expectStableFor(async () => {
        const fresh = await fetchTaskViaApi(page, task.id);
        expect(fresh.status_mode).toBe('multi');
        expect(fresh.status_meta.my_status).toBe('complete');
        expect(fresh.status_meta.user_statuses.find(row => row.user_id === state.member.id).status).toBe('complete');
        expect(await memberChoice.getAttribute('class')).toContain('is-active');
        expect(await choice.getAttribute('class')).toContain('is-active');
        expect(await page.evaluate(id => {
          const host = document.querySelector('[data-task-status-host="' + id + '"]');
          return host && host._taskPayload && host._taskPayload.status_meta.aggregate_state;
        }, task.id)).toBe('complete');
      });
      await page.goto(`/task/${task.id}`);
      await page.locator('#task-settings-status').click();
      await expect(choice).toHaveClass(/is-active/);
      await expect(page.locator('#task-settings-status-mode')).toHaveValue('multi');
    } finally {
      release();
      await page.unrouteAll({ behavior: 'wait' });
      await context.close();
    }
  });
}

test('Todo completion follows the selected assignees for a shared multi-status task', async ({ page, request }) => {
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, {
    project_id: state.project.id, title: 'Shared completion filter',
    assignee_email: state.owner.email, due_mode: 'date', due_at: isoDateWithOffset(-2),
  });
  await createAssignment(page, task.id, state.member.email);
  await patchTask(page, task.id, { status_mode: 'multi' });

  await page.goto('/todo');
  await expect(page.locator('[data-todo-client-board]')).toHaveAttribute('data-todo-board-ready', '1');
  const row = page.locator(`.todo-item[data-task-id="${task.id}"]`);
  await expect(row).toBeVisible();
  await row.locator('[data-todo-check-toggle]').click();
  await expect(row).toHaveCount(0);

  const dropdown = page.locator('[data-todo-assignee-trigger]');
  await dropdown.click();
  await page.locator('[data-todo-assignees-none]').click();
  await page.locator(`[data-todo-assignee="user:${state.member.id}"]`).check();
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute('data-todo-filter-status', 'open');
  await page.locator(`[data-todo-assignee="user:${state.owner.id}"]`).check();
  await expect(row).toBeVisible();
  await dropdown.click();

  await page.locator('[data-todo-mode-trigger]').click();
  await page.locator('[data-todo-mode-option="gantt"]').click();
  const ganttRow = page.locator(`[data-todo-gantt-task="${task.id}"]`);
  await expect(ganttRow).toHaveAttribute('data-status-state', 'open');
  await patchTask(page, task.id, { user_status: 'complete', status_user_id: state.member.id });
  await expect(ganttRow).toHaveCount(0);
  await page.locator('[data-todo-show-completed-window="past"]').check();
  await expect(ganttRow).toHaveAttribute('data-status-state', 'complete');
});

test('completed multi-status tasks for other assignees do not extend Todo Gantt', async ({ page, request }) => {
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, {
    project_id: state.project.id, title: 'Old completed task for someone else',
    assignee_email: state.member.email, status_mode: 'multi',
    due_mode: 'date', due_at: '2020-01-01', start_date: '2019-12-01',
  });
  await patchTask(page, task.id, { status_mode: 'multi' });
  await patchTask(page, task.id, { user_status: 'complete', status_user_id: state.member.id });
  const saved = await fetchTaskViaApi(page, task.id);
  expect(saved.status_meta.aggregate_state).toBe('complete');
  expect(saved.status_meta.my_status).toBeNull();
  await page.goto('/todo');
  await expect(page.locator('[data-todo-client-board]')).toHaveAttribute('data-todo-board-ready', '1');
  await page.locator('[data-todo-assignee-dropdown]').click();
  await page.locator('[data-todo-assignees-none]').click();
  await page.locator(`[data-todo-assignee="user:${state.member.id}"]`).check();
  await page.locator('[data-todo-assignee-dropdown]').click();
  await page.locator('[data-todo-show-completed-master]').check();
  await page.locator('[data-todo-show-completed-window="past"]').check();
  await page.locator('[data-todo-mode-trigger]').click();
  await page.locator('[data-todo-mode-option="gantt"]').click();
  const panel = page.locator('[data-todo-gantt]');
  const row = panel.locator(`[data-todo-gantt-task="${task.id}"]`);
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute('data-status-state', 'complete');
  await expect(row.locator('[data-todo-check-toggle]')).toHaveAttribute('aria-pressed', 'true');
  const normalStart = await panel.getAttribute('data-project-start-date');
  expect(normalStart > '2020-01-01').toBeTruthy();
  await page.locator('[data-todo-show-completed-master]').uncheck();
  await expect(row).toHaveCount(0);
  await expect(panel).toHaveAttribute('data-project-start-date', normalStart);
  // An actual incomplete assignee must still extend the range, and completion
  // must shrink it again immediately, without changing the viewer's assignments.
  await patchTask(page, task.id, { user_status: 'open', status_user_id: state.member.id });
  await expect(row).toHaveAttribute('data-status-state', 'open');
  await expect(panel).toHaveAttribute('data-project-start-date', '2020-01-01');
  await patchTask(page, task.id, { user_status: 'complete', status_user_id: state.member.id });
  await expect(row).toHaveCount(0);
  await expect(panel).toHaveAttribute('data-project-start-date', normalStart);
  await page.reload();
  await expect(panel).toHaveAttribute('data-todo-gantt-ready', '1');
  await expect(row).toHaveCount(0);
  await expect(panel).toHaveAttribute('data-project-start-date', normalStart);
});

test('Todo defaults to Gantt and remembers explicit list or compact preferences', async ({ page, request }) => {
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password, null);
  await page.goto('/todo');
  const pane = page.locator('[data-dashboard-view="todo"]');
  await expect(pane).toHaveAttribute('data-todo-view-mode', 'gantt');
  await expect(page.locator('[data-todo-gantt]')).toHaveAttribute('data-todo-gantt-ready', '1');
  await page.reload();
  await expect(pane).toHaveAttribute('data-todo-view-mode', 'gantt');
  for (const mode of ['default', 'compact', 'gantt']) {
    await page.locator('[data-todo-mode-trigger]').click();
    await page.locator(`[data-todo-mode-option="${mode}"]`).click();
    await expect(pane).toHaveAttribute('data-todo-view-mode', mode);
    await page.reload();
    await expect(pane).toHaveAttribute('data-todo-view-mode', mode);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(pane).toHaveAttribute('data-todo-view-mode', 'default');
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(pane).toHaveAttribute('data-todo-view-mode', 'gantt');
});

test('prerequisite-blocked task can configure multi-completion without completing it', async ({ page, request }) => {
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, { project_id: state.project.id, title: 'Configure blocked completion', assignee_email: state.owner.email });
  await createTaskPrerequisite(page, task.id, state.task.id);
  await page.goto(`/task/${task.id}`);
  const multi = page.locator('[data-status-mode-option="multi"]');
  await expect(multi).toBeEnabled();
  await multi.click();
  await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).status_mode).toBe('multi');
  await expectStableFor(async () => {
    const fresh = await fetchTaskViaApi(page, task.id);
    expect(fresh.status_mode).toBe('multi');
    expect(fresh.status_meta.prereq_blocked).toBe(true);
    expect(await multi.getAttribute('aria-pressed')).toBe('true');
  });
  await expect(page.locator('#task-settings-status')).toBeDisabled();
  await page.locator('[data-status-mode-option="single"]').click();
  await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).status_mode).toBe('single');
});

test('second assignee enables multi-completion live and explicit single choice persists', async ({ page, browser, request }) => {
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, { project_id: state.project.id, title: 'Automatic multi-completion', assignee_email: state.owner.email });
  await page.goto(`/task/${task.id}`);
  const context = await browser.newContext();
  const member = await context.newPage();
  await login(member, state.member.email, state.member.password);
  await member.goto(`/task/${task.id}`);
  await createAssignment(page, task.id, state.member.email);
  await expect(page.locator('[data-status-mode-option="multi"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(member.locator('[data-status-mode-option="multi"]')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('[data-status-mode-option="single"]').click();
  await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).status_mode).toBe('single');
  await createAssignment(page, task.id, state.collaborator.email);
  await expectStableFor(async () => {
    expect((await fetchTaskViaApi(page, task.id)).status_mode).toBe('single');
    expect(await page.locator('[data-status-mode-option="single"]').getAttribute('aria-pressed')).toBe('true');
  });
  await page.goto(`/task/${task.id}`);
  await expect(page.locator('[data-status-mode-option="single"]')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('[data-status-mode-option="multi"]').click();
  await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).status_mode).toBe('multi');
  await context.close();
});

test('poll results grid sorts locally, preserves option order and updates live', async ({ page, browser, request }) => {
  test.setTimeout(60000);
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, { project_id: state.project.id, title: 'Grid poll', assignee_email: state.owner.email });
  await createAssignment(page, task.id, state.member.email);
  const emailAssignment = await createAssignment(page, task.id, state.collaborator.email);
  expect((await request.post(`/collaborators/${state.collaborator.access_token}/assignments/${emailAssignment.id}`, { form: { action: 'accept' } })).ok()).toBeTruthy();
  await createAssignment(page, task.id, 'pending@example.com');
  await patchTask(page, task.id, { task_type: 'poll', poll: { question: 'Which options?', allows_multiple: true, results_visibility: 'everyone', options: [
    { id: 'z', label: 'Zebra' }, { id: 'a', label: 'Alpha' }, { id: 'm', label: 'Middle' },
  ] } });
  expect((await page.request.post(`/api/tasks/${task.id}/poll_response`, { data: { option_ids: ['z', 'm'] } })).ok()).toBeTruthy();
  const context = await browser.newContext();
  const member = await context.newPage();
  await login(member, state.member.email, state.member.password);
  expect((await member.request.post(`/api/tasks/${task.id}/poll_response`, { data: { option_ids: ['a', 'm'] } })).ok()).toBeTruthy();
  expect((await request.post(`/collaborators/${state.collaborator.access_token}/tasks/${task.id}/poll_response`, { data: { option_ids: ['m'] } })).ok()).toBeTruthy();
  await page.goto(`/task/${task.id}`);
  await page.locator('#task-settings-status').click();
  // An unsaved choice must survive opening and closing the read-only matrix.
  await page.locator('[data-poll-response-option="a"]').click();
  await page.locator('#poll-response-results').click();
  const dialog = page.locator('#poll-results-dialog');
  await expect(dialog).toBeVisible();
  await expect(page.locator('#poll-results-summary')).toContainText('3 responded; 1 awaiting response');
  await expect(dialog.locator('.poll-results-avatar')).toHaveCount(4);
  await expect(dialog.locator('.poll-results-person-name').first()).toHaveCSS('writing-mode', 'vertical-rl');
  const pendingHeader = dialog.locator('[data-poll-results-highlight-column="email:pending@example.com"]');
  await expect(pendingHeader.locator('..')).toHaveClass(/is-pending/);
  await expect(pendingHeader).toHaveAttribute('title', /Awaiting response/);
  await expect(pendingHeader.locator('.poll-results-person-name')).toHaveCSS('color', 'rgb(255, 146, 154)');
  const memberHeader = dialog.locator(`[data-poll-results-highlight-column="user:${state.member.id}"]`);
  await expect(memberHeader.locator('..')).not.toHaveClass(/is-pending/);
  const rows = dialog.locator('tbody tr');
  const order = () => rows.evaluateAll(items => items.map(item => item.dataset.pollResultsOption));
  expect(await order()).toEqual(['z', 'a', 'm']);
  await expect(rows.locator('[data-poll-results-total]')).toHaveText(['1', '1', '3']);
  async function sort(key) {
    await dialog.locator(`[data-poll-results-sort="${key}"]`).click();
  }
  await sort('order');
  expect(await order()).toEqual(['m', 'a', 'z']);
  await sort('order');
  expect(await order()).toEqual(['z', 'a', 'm']);
  await sort('option');
  expect(await order()).toEqual(['a', 'm', 'z']);
  await sort('option');
  expect(await order()).toEqual(['z', 'm', 'a']);
  await sort('total');
  expect(await order()).toEqual(['z', 'a', 'm']);
  await sort('total');
  expect(await order()).toEqual(['m', 'z', 'a']);
  await expect(rows.locator('.poll-results-number')).toHaveText(['3', '1', '2']);
  await sort('user:' + state.owner.id);
  expect(await order()).toEqual(['a', 'z', 'm']);
  await sort('user:' + state.owner.id);
  expect(await order()).toEqual(['z', 'm', 'a']);
  await expect(dialog.locator('[data-poll-results-person="email:pending@example.com"]').first()).toHaveAttribute('aria-label', 'Awaiting response');
  for (const key of ['user:' + state.member.id, 'email:' + state.collaborator.email, 'email:pending@example.com']) {
    await sort(key);
    await expect(dialog.locator(`[data-poll-results-sort="${key}"]`).locator('..')).toHaveAttribute('aria-sort', 'ascending');
    await sort(key);
    await expect(dialog.locator(`[data-poll-results-sort="${key}"]`).locator('..')).toHaveAttribute('aria-sort', 'descending');
  }
  await sort('total');
  await sort('total');
  expect((await fetchTaskViaApi(page, task.id)).status_meta.poll_viewer_option_ids.sort()).toEqual(['m', 'z']);
  expect((await member.request.post(`/api/tasks/${task.id}/poll_response`, { data: { option_ids: ['z'] } })).ok()).toBeTruthy();
  await expect(dialog.locator('[data-poll-results-option="a"] [data-poll-results-total]')).toHaveText('0');
  await expect(dialog.locator('[data-poll-results-sort="total"]').locator('..')).toHaveAttribute('aria-sort', 'descending');
  expect(await order()).toEqual(['z', 'm', 'a']);
  await page.screenshot({ path: test.info().outputPath('poll-results-desktop.png') });
  expect((await member.request.post(`/api/tasks/${task.id}/poll_response`, { data: { option_ids: [] } })).ok()).toBeTruthy();
  await expect(memberHeader.locator('..')).toHaveClass(/is-pending/);
  await expect(memberHeader).toHaveAttribute('aria-label', /Awaiting response/);
  expect((await member.request.post(`/api/tasks/${task.id}/poll_response`, { data: { option_ids: ['z'] } })).ok()).toBeTruthy();
  await expect(memberHeader.locator('..')).not.toHaveClass(/is-pending/);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => document.body.dataset.theme = 'light');
  await expect(pendingHeader.locator('.poll-results-person-name')).toHaveCSS('color', 'rgb(180, 35, 50)');
  const bounds = await dialog.boundingBox();
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(844);
  await expect(page.locator('#poll-results-grid')).toHaveCSS('overflow-x', 'auto');
  await page.screenshot({ path: test.info().outputPath('poll-results-mobile-light.png') });
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(page.locator('#poll-response-dialog')).toBeVisible();
  await expect(page.locator('[data-poll-response-option="a"]')).toHaveAttribute('data-selected', '1');
  await expect(page.locator('#poll-response-results')).toBeFocused();
  await context.close();
});

test('poll results grid respects creator-only visibility including live revocation', async ({ page, browser, request }) => {
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, { project_id: state.project.id, title: 'Private grid poll', assignee_email: state.member.email });
  const poll = { question: 'Private results?', results_visibility: 'everyone', options: [{ id: 'yes', label: 'Yes <script>alert(1)</script>' }] };
  await patchTask(page, task.id, { task_type: 'poll', poll });
  const context = await browser.newContext();
  const member = await context.newPage();
  await login(member, state.member.email, state.member.password);
  expect((await member.request.post(`/api/tasks/${task.id}/poll_response`, { data: { option_ids: ['yes'] } })).ok()).toBeTruthy();
  await member.goto(`/task/${task.id}`);
  await member.locator('#task-settings-status').click();
  await member.locator('#poll-response-results').click();
  await expect(member.locator('#poll-results-dialog')).toBeVisible();
  await patchTask(page, task.id, { poll: { ...poll, results_visibility: 'creator' } });
  await expect(member.locator('#poll-results-dialog')).toBeHidden();
  await expect(member.locator('#poll-results-grid')).toBeEmpty();
  await expect(member.locator('#poll-response-results')).toBeHidden();
  await member.locator('#poll-response-results').evaluate(button => button.click());
  await expect(member.locator('#poll-results-dialog')).toBeHidden();
  await page.goto(`/task/${task.id}`);
  await page.locator('#task-settings-status').click();
  await expect(page.locator('#poll-response-save')).toBeDisabled();
  await page.locator('#poll-response-results').click();
  await expect(page.locator('#poll-results-dialog')).toBeVisible();
  await expect(page.locator('#poll-results-grid tbody .poll-results-option')).toHaveText('Yes <script>alert(1)</script>');
  await expect(page.locator('#poll-results-grid script')).toHaveCount(0);
  await expect(page.locator('[data-poll-results-total]')).toHaveText('1');
  await page.locator('#poll-results-close').click();
  await expect(page.locator('#poll-response-dialog')).toBeVisible();
  await context.close();
});

test('poll results grid handles no responses, no options and closed polls', async ({ page, request }) => {
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, { project_id: state.project.id, title: 'Empty poll results' });
  await patchTask(page, task.id, { task_type: 'poll', poll: { question: 'No options yet', options: [], results_visibility: 'everyone' } });
  await page.goto(`/task/${task.id}`);
  await page.locator('#task-settings-status').click();
  await page.locator('#poll-response-results').click();
  await expect(page.locator('#poll-results-grid')).toContainText('No poll options configured yet.');
  await expect(page.locator('#poll-results-summary')).toContainText('0 responded; 0 awaiting response');
  await page.locator('#poll-results-close').click();
  await page.locator('#poll-response-close').click();
  await createAssignment(page, task.id, state.member.email);
  await patchTask(page, task.id, { poll: { question: 'Closed poll', closed: true, results_visibility: 'everyone', options: [{ id: 'first', label: 'First' }] } });
  await page.goto(`/task/${task.id}`);
  await page.locator('#task-settings-status').click();
  await page.locator('#poll-response-results').click();
  await expect(page.locator('#poll-results-summary')).toContainText('0 responded; 1 awaiting response');
  await expect(page.locator('#poll-results-summary')).toContainText('Poll closed.');
  await expect(page.locator('[data-poll-results-total]')).toHaveText('0');
  await expect(page.locator('.poll-results-cell')).toHaveAttribute('aria-label', 'Awaiting response');
  await page.screenshot({ path: test.info().outputPath('poll-results-desktop-dark.png') });
});

for (const mode of ['multi', 'poll']) {
  test(`urgent alerts stop after personal ${mode} completion while others are pending`, async ({ page, request }) => {
    const state = await fetchSeedState(request);
    await login(page, state.owner.email, state.owner.password);
    const task = await createTask(page, { project_id: state.project.id, title: 'Urgent personal completion', assignee_email: state.owner.email, due_mode: 'urgent' });
    await createAssignment(page, task.id, state.member.email);
    await patchTask(page, task.id, mode === 'poll'
      ? { task_type: 'poll', poll: { question: 'Choose', options: [{ id: 'yes', label: 'Yes' }] } }
      : { status_mode: 'multi' });
    await page.goto('/dashboard');
    const alert = page.locator(`[data-alerts-menu] [data-alert-task-id="${task.id}"]`);
    await expect(alert).toHaveCount(1);
    async function respond(complete) {
      if (mode === 'poll') {
        expect((await page.request.post(`/api/tasks/${task.id}/poll_response`, { data: { option_ids: complete ? ['yes'] : [] } })).ok()).toBeTruthy();
      } else {
        await patchTask(page, task.id, { user_status: complete ? 'complete' : 'open', status_user_id: state.owner.id });
      }
    }
    await respond(true);
    await expect(alert).toHaveCount(0);
    await expectStableFor(async () => {
      await expect(alert).toHaveCount(0);
      const fresh = await fetchTaskViaApi(page, task.id);
      expect(fresh.status_meta.my_status_state).toBe('complete');
      expect(fresh.status_meta.aggregate_state).not.toBe('complete');
    });
    await page.reload();
    await expect(page.locator('[data-alerts-menu]')).toBeVisible();
    await expect(alert).toHaveCount(0);
    await respond(false);
    await expect(alert).toHaveCount(1);
  });
}

test('tablet Todo permits Gantt and compact and retains preferences across viewport changes', async ({ page, request }) => {
  const state = await fetchSeedState(request);
  await page.setViewportSize({ width: 820, height: 1180 });
  await login(page, state.owner.email, state.owner.password, null);
  await page.goto('/todo');
  const pane = page.locator('[data-dashboard-view="todo"]');
  for (const mode of ['gantt', 'compact']) {
    await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
    await page.locator('[data-todo-mode-trigger]').click();
    const option = page.locator(`[data-todo-mode-option="${mode}"]`);
    await expect(option).toBeEnabled();
    await option.click();
    await expect(pane).toHaveAttribute('data-todo-view-mode', mode);
    if (mode === 'gantt') {
      await expect(page.locator('[data-todo-gantt]')).toHaveAttribute('data-todo-gantt-ready', '1');
      await expect(page.locator('[data-todo-gantt-view]')).toBeVisible();
    } else {
      await expect(pane.locator('.todo-board')).toBeVisible();
    }
    await page.reload();
    await expect(pane).toHaveAttribute('data-todo-view-mode', mode);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(pane).toHaveAttribute('data-todo-view-mode', 'default');
    await page.setViewportSize({ width: 820, height: 1180 });
    await expect(pane).toHaveAttribute('data-todo-view-mode', mode);
  }
});

test('poll results independently highlight multiple rows and columns through sorting and live updates', async ({ page, request }) => {
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, { project_id: state.project.id, title: 'Highlight scheduling results', assignee_email: state.owner.email });
  await createAssignment(page, task.id, state.member.email);
  await patchTask(page, task.id, { task_type: 'poll', poll: { question: 'Pick a meeting time', allows_multiple: true, results_visibility: 'everyone', options: [
    { id: 'mon', label: 'Monday' }, { id: 'tue', label: 'Tuesday' }, { id: 'wed', label: 'Wednesday' },
  ] } });
  expect((await page.request.post(`/api/tasks/${task.id}/poll_response`, { data: { option_ids: ['mon'] } })).ok()).toBeTruthy();
  await page.goto(`/task/${task.id}`);
  await page.locator('#task-settings-status').click();
  await page.locator('#poll-response-results').click();
  const dialog = page.locator('#poll-results-dialog');
  const row = id => dialog.locator(`[data-poll-results-option="${id}"]`);
  const rowToggle = id => dialog.locator(`[data-poll-results-highlight-row="${id}"]`);
  const columnToggle = id => dialog.locator(`[data-poll-results-highlight-column="${id}"]`);
  const personKey = `user:${state.owner.id}`;
  const writes = [];
  page.on('request', req => { if (req.url().includes('/api/') && ['POST', 'PATCH', 'DELETE'].includes(req.method())) writes.push(req.url()); });
  // Both whole-row clicks and keyboard activation support independent toggles.
  await row('mon').locator('[data-poll-results-total]').click();
  await rowToggle('tue').focus();
  await page.keyboard.press('Space');
  await expect(rowToggle('mon')).toHaveAttribute('aria-pressed', 'true');
  await expect(rowToggle('tue')).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.locator('tbody tr.is-highlighted')).toHaveCount(2);
  await expect(dialog.locator('.fa-highlighter')).toHaveCount(0);
  // Clicking the header cell itself (including padding) toggles its column.
  await columnToggle(personKey).locator('..').click({ position: { x: 2, y: 2 } });
  await expect(columnToggle(personKey).locator('..')).toHaveAttribute('aria-sort', 'none');
  await columnToggle('total').focus();
  await page.keyboard.press('Enter');
  await expect(columnToggle(personKey)).toHaveAttribute('aria-pressed', 'true');
  await expect(columnToggle('total')).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.locator('thead .is-column-highlighted')).toHaveCount(2);
  const intersection = row('mon').locator(`[data-poll-results-person="${personKey}"]`);
  await expect(intersection).toHaveClass(/is-row-highlighted/);
  await expect(intersection).toHaveClass(/is-column-highlighted/);
  for (const theme of ['dark', 'light']) {
    await page.evaluate(value => document.body.dataset.theme = value, theme);
    const colors = await dialog.evaluate(el => {
      const color = selector => getComputedStyle(el.querySelector(selector)).backgroundColor;
      return { both: color('tbody .is-row-highlighted.is-column-highlighted'), row: color('tbody .is-row-highlighted:not(.is-column-highlighted)'), plain: color('tbody [data-poll-results-column]:not(.is-row-highlighted):not(.is-column-highlighted)') };
    });
    expect(colors.both).not.toBe(colors.row);
    expect(colors.row).not.toBe(colors.plain);
    await page.screenshot({ path: test.info().outputPath(`poll-highlights-${theme}.png`) });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await columnToggle(personKey).scrollIntoViewIfNeeded();
  await expect(columnToggle(personKey)).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('poll-highlights-mobile.png') });
  await page.setViewportSize({ width: 1280, height: 720 });
  await dialog.locator('[data-poll-results-sort="option"]').click();
  await dialog.locator('[data-poll-results-sort="option"]').click();
  await expect(dialog.locator('tbody .poll-results-option')).toHaveText(['Wednesday', 'Tuesday', 'Monday']);
  await expect(rowToggle('mon')).toHaveAttribute('aria-pressed', 'true');
  await expect(columnToggle(personKey)).toHaveAttribute('aria-pressed', 'true');
  await row('mon').locator(`[data-poll-results-person="${personKey}"]`).click();
  await expect(intersection).not.toHaveClass(/is-row-highlighted/);
  await expect(intersection).toHaveClass(/is-column-highlighted/);
  await columnToggle('total').click();
  await expect(row('tue').locator('[data-poll-results-total]')).toHaveClass(/is-row-highlighted/);
  await expect(row('tue').locator('[data-poll-results-total]')).not.toHaveClass(/is-column-highlighted/);
  expect(writes).toEqual([]);
  // A real response update redraws the grid without losing highlights or focus.
  await columnToggle(personKey).focus();
  expect((await page.request.post(`/api/tasks/${task.id}/poll_response`, { data: { option_ids: ['wed'] } })).ok()).toBeTruthy();
  await expect(row('wed').locator('[data-poll-results-total]')).toHaveText('1');
  await expect(rowToggle('tue')).toHaveAttribute('aria-pressed', 'true');
  await expect(columnToggle(personKey)).toHaveAttribute('aria-pressed', 'true');
  await expect(columnToggle(personKey)).toBeFocused();
  await page.locator('#poll-results-close').click();
  await page.locator('#poll-response-results').click();
  await expect(rowToggle('tue')).toHaveAttribute('aria-pressed', 'true');
  await columnToggle(personKey).click();
  await rowToggle('tue').click();
  await expect(dialog.locator('.is-row-highlighted, .is-column-highlighted')).toHaveCount(0);
  await rowToggle('tue').click();
  await columnToggle(personKey).click();
  await page.locator('#poll-results-close').click();
  await page.locator('#poll-response-close').click();
  // Selections are local to this poll, even when another poll reuses option IDs.
  const other = await createTask(page, { project_id: state.project.id, title: 'Another poll', assignee_email: state.owner.email });
  await patchTask(page, other.id, { task_type: 'poll', poll: { question: 'Different meeting', options: [{ id: 'tue', label: 'Tuesday' }] } });
  await page.evaluate(id => window.__openTaskDrawer(id), other.id);
  await expect(page.locator('#task-settings-title')).toHaveValue('Another poll');
  await page.locator('#task-settings-status').click();
  await page.locator('#poll-response-results').click();
  await expect(rowToggle('tue')).toHaveAttribute('aria-pressed', 'false');
  await expect(columnToggle(personKey)).toHaveAttribute('aria-pressed', 'false');
});

test('poll response modes activate immediately and custom grid responses persist', async ({ page, request }) => {
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, { project_id: state.project.id, title: 'Custom scheduling poll', assignee_email: state.owner.email });
  await createAssignment(page, task.id, state.member.email);
  await patchTask(page, task.id, { task_type: 'poll', poll: { question: 'Legacy question', options: [{ id: 'a', label: 'Monday' }, { id: 'b', label: 'Tuesday' }] } });
  await page.goto(`/task/${task.id}`);
  await page.locator('[data-drawer-tab="poll"]').click();
  await expect(page.locator('#task-settings-poll-question, #task-settings-poll-multiple, .discussion-poll-hero')).toHaveCount(0);
  const mode = page.locator('#task-settings-poll-response-mode');
  await expect(mode).toHaveValue('single');
  for (const [value, expectedCount] of [['single', 1], ['checkbox', 2]]) {
    if (value === 'checkbox') {
      await mode.selectOption(value);
      await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).poll.allows_multiple).toBe(true);
    }
    await page.locator('[data-drawer-tab="settings"]').click();
    await page.locator('#task-settings-status').click();
    const choices = page.locator('[data-poll-response-option]');
    await choices.nth(0).click();
    await choices.nth(1).click();
    await expect(page.locator('[data-poll-response-option][data-selected="1"]')).toHaveCount(expectedCount);
    await page.locator('#poll-response-close').click();
    await page.locator('[data-drawer-tab="poll"]').click();
  }
  await mode.selectOption('custom');
  await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).poll.response_mode).toBe('custom');
  await expect(page.locator('#poll-choice-editor')).toBeVisible();
  await page.locator('[data-choice-icon="0"]').click();
  await page.locator('[data-discussion-emoji="fa-check"]').click();
  await page.locator('[data-choice-icon="1"]').click();
  await page.locator('[data-discussion-emoji=":star:"]').click();
  await page.locator('[data-choice-row="0"] [data-choice-field="label"]').fill('Yes "please" <now>');
  await page.locator('[data-choice-row="0"] [data-choice-field="color"]').fill('#ffff00');
  await page.locator('#poll-choice-save').click();
  await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).poll.response_options[1].icon).toBe('emoji-2b50');
  await page.locator('[data-drawer-tab="settings"]').click();
  await page.locator('#task-settings-status').click();
  await expect(page.locator('#poll-response-question')).toHaveText('Custom scheduling poll');
  const rows = page.locator('[data-custom-poll-item]');
  await expect(rows).toHaveCount(2);
  await expect(page.locator('.poll-vote-column-label')).toHaveText(['Yes "please" <now>', 'Prefer', 'If need be', 'No']);
  await expect(page.locator('.poll-vote-column-label').first()).toHaveCSS('writing-mode', 'vertical-rl');
  const yes = rows.first().locator('button').first();
  await expect(yes.locator('.poll-choice-glyph')).toHaveCSS('filter', 'grayscale(1)');
  await yes.click();
  await expect(yes).toHaveCSS('background-color', 'rgb(255, 255, 0)');
  await expect(yes.locator('.poll-choice-glyph')).toHaveCSS('color', 'rgb(17, 17, 17)');
  await page.locator('#poll-response-save').click();
  await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).status_meta.my_status_state).toBe('open');
  await page.locator('#task-settings-status').click();
  await expect(yes).toHaveAttribute('aria-pressed', 'true');
  await rows.nth(1).locator('button').last().click();
  await page.locator('#poll-response-save').click();
  await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).status_meta.my_status_state).toBe('complete');
  await page.goto(`/task/${task.id}`);
  await page.locator('#task-settings-status').click();
  await page.locator('#poll-response-results').click();
  const grid = page.locator('#poll-results-dialog');
  await expect(grid.locator('[data-poll-results-total]')).toHaveText(['1', '1']);
  await expect(grid.locator(`[data-poll-results-option="a"] [data-poll-results-person="user:${state.owner.id}"]`)).toHaveAttribute('aria-label', 'Yes "please" <now>');
  await expect(grid.locator('now')).toHaveCount(0);
  await grid.locator('[data-poll-results-option="a"]').click();
  await expect(grid.locator('[data-poll-results-option="a"]')).toHaveClass(/is-highlighted/);
  await page.locator('#poll-results-close').click();
  await page.locator('#poll-response-clear').click();
  await page.locator('#poll-response-save').click();
  await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).status_meta.poll_viewer_answers).toEqual({});
  await page.locator('[data-drawer-tab="messages"]').click();
  await page.locator('#discussion-emoji-trigger').click();
  await expect(page.locator('#discussion-emoji-menu')).toHaveClass(/is-open/);
});

test('custom poll response validation and email collaborator voting preserve privacy', async ({ page, request }) => {
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, { project_id: state.project.id, title: 'Custom email poll', assignee_email: state.owner.email });
  const assignment = await createAssignment(page, task.id, state.collaborator.email);
  const portal = `/collaborators/${state.collaborator.access_token}`;
  expect((await request.post(`${portal}/assignments/${assignment.id}`, { form: { action: 'accept' } })).ok()).toBeTruthy();
  const poll = { response_mode: 'custom', results_visibility: 'creator', response_options: [{ id: 'yes', label: 'Yes', icon: 'fa-check', color: '#1f77b4' }, { id: 'no', label: 'No', icon: 'number', color: '#d62728' }], options: [{ id: 'a', label: 'Monday' }, { id: 'b', label: 'Tuesday' }] };
  await patchTask(page, task.id, { task_type: 'poll', poll });
  for (const answers of [{ a: 'invalid' }, { invalid: 'yes' }, { a: [] }]) {
    expect((await page.request.post(`/api/tasks/${task.id}/poll_response`, { data: { answers } })).status()).toBe(409);
  }
  expect((await page.request.post(`/api/tasks/${task.id}/poll_response`, { data: { answers: { a: 'yes', b: 'no' } } })).ok()).toBeTruthy();
  expect((await page.request.patch(`/api/tasks/${task.id}`, { data: { poll: { ...poll, response_options: [poll.response_options[0]] } } })).status()).toBe(409);
  expect((await page.request.patch(`/api/tasks/${task.id}`, { data: { poll: { ...poll, response_mode: 'checkbox' } } })).status()).toBe(409);
  const response = await request.get(`${portal}/tasks/${task.id}/poll`);
  expect(response.ok()).toBeTruthy();
  const emailTask = (await response.json()).task;
  expect(emailTask.status_meta.poll_results_visible).toBe(false);
  expect(emailTask.status_meta.poll_option_results.flatMap(row => row.responders)).toEqual([]);
  expect(emailTask.status_meta.poll_viewer_answers).toEqual({});
  expect((await request.post(`${portal}/tasks/${task.id}/poll_response`, { data: { answers: { a: 'no', b: 'yes' } } })).ok()).toBeTruthy();
  const saved = (await (await request.get(`${portal}/tasks/${task.id}/poll`)).json()).task;
  expect(saved.status_meta.poll_viewer_answers).toEqual({ a: 'no', b: 'yes' });
  expect(saved.status_meta.my_status_state).toBe('complete');
  const full = await fetchTaskViaApi(page, task.id);
  expect(full.status_meta.poll_complete_count).toBe(2);
  expect(full.status_meta.poll_option_results[0].responders.map(row => row.response_option_id).sort()).toEqual(['no', 'yes']);
  await patchTask(page, task.id, {poll: {...poll, results_visibility: 'everyone', allow_voter_options: true}});
  await page.goto(portal);
  await page.locator(`[data-open-collab-poll="${task.id}"]`).click();
  const dialog = page.locator('#collab-poll-response-dialog');
  await expect(dialog.locator('[data-custom-poll-item="a"] .poll-response-responder')).toHaveCount(2);
  await dialog.getByRole('textbox', {name: 'Suggest an option'}).fill('Wednesday');
  await dialog.locator('[data-poll-suggestion] [data-custom-poll-choice="yes"]').click();
  await page.locator('#collab-poll-response-save').click();
  await expect(dialog).toBeHidden();
  const updated = (await (await request.get(`${portal}/tasks/${task.id}/poll`)).json()).task;
  const suggestedId = updated.poll.options.find(option => option.label === 'Wednesday').id;
  expect(updated.status_meta.poll_viewer_answers).toEqual({a: 'no', b: 'yes', [suggestedId]: 'yes'});
});

test('custom polls align settings and apply suggestions, closing and result visibility to voters', async ({page, browser, request}) => {
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, {project_id: state.project.id, title: 'Meeting dates', assignee_email: state.member.email});
  await patchTask(page, task.id, {task_type: 'poll', poll: {response_mode: 'custom',
    response_options: [{id: 'yes', label: 'Yes'}, {id: 'no', label: 'No'}], options: [{id: 'mon', label: 'Monday'}]}});
  await page.goto('/task/' + task.id);
  await page.locator('[data-drawer-tab="poll"]').click();
  const editor = page.locator('#task-settings-poll-editor');
  const suggestions = editor.locator('#task-settings-poll-voter-options');
  const closed = editor.locator('#task-settings-poll-closed');
  const visibility = editor.locator('#task-settings-poll-results-visibility');
  for (const width of [1280, 390]) {
    await page.setViewportSize({width, height: 840});
    await expect(suggestions).toBeVisible();
    const positions = await editor.locator(':scope > .discussion-setting-field').evaluateAll(rows => rows.map(row => {
      const control = row.querySelector('input, select').getBoundingClientRect();
      const label = row.firstElementChild.getBoundingClientRect();
      return [Math.round(label.left), Math.round(control.left), Math.round((control.top + control.bottom - label.top - label.bottom) / 2)];
    }));
    expect(new Set(positions.map(([x]) => x)).size).toBe(1);
    expect(new Set(positions.map(([, x]) => x)).size).toBe(1);
    expect(positions.every(([, , y]) => Math.abs(y) <= 1)).toBeTruthy();
  }
  await suggestions.check();
  await visibility.selectOption('creator');
  await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).poll).toMatchObject({allow_voter_options: true, results_visibility: 'creator'});
  const member = await browser.newPage();
  await login(member, state.member.email, state.member.password);
  await member.goto('/task/' + task.id);
  await member.locator('#task-settings-status').click();
  await expect(member.locator('#poll-response-results')).toBeHidden();
  await member.locator('[data-custom-poll-item="mon"] [data-custom-poll-choice="no"]').click();
  await member.getByRole('textbox', {name: 'Suggest an option'}).fill('Tuesday');
  await member.locator('[data-poll-suggestion] [data-custom-poll-choice="yes"]').click();
  await member.locator('#poll-response-save').click();
  await expect(member.locator('#poll-response-dialog')).toBeHidden();
  const saved = await fetchTaskViaApi(member, task.id);
  const tuesday = saved.poll.options.find(option => option.label === 'Tuesday');
  expect(saved.status_meta.poll_viewer_answers).toEqual({mon: 'no', [tuesday.id]: 'yes'});
  const responseUrl = '/api/tasks/' + task.id + '/poll_response';
  await closed.check();
  await visibility.selectOption('everyone');
  await expect.poll(async () => (await fetchTaskViaApi(member, task.id)).poll).toMatchObject({closed: true, results_visibility: 'everyone'});
  await member.goto('/task/' + task.id);
  await member.locator('[data-drawer-tab="settings"]').click();
  await member.locator('#task-settings-status').click();
  await expect(member.locator('#poll-response-save')).toBeDisabled();
  await expect(member.locator('[data-poll-suggestion]')).toHaveCount(0);
  await member.locator('#poll-response-results').click();
  await expect(member.locator('#poll-results-grid')).toContainText('Tuesday');
  expect((await member.request.post(responseUrl, {data: {answers: {}, new_option_label: 'Wednesday'}})).status()).toBe(423);
  await closed.uncheck();
  await suggestions.uncheck();
  await expect.poll(async () => (await fetchTaskViaApi(member, task.id)).poll).toMatchObject({closed: false, allow_voter_options: false});
  expect((await member.request.post(responseUrl, {data: {answers: {}, new_option_label: 'Wednesday'}})).status()).toBe(409);
  await member.close();
});

test('custom row selection limits votes and saves several suggested rows together', async ({page, request}) => {
  const state = await fetchSeedState(request);
  await login(page, state.owner.email, state.owner.password);
  const task = await createTask(page, {project_id: state.project.id, title: 'Choose days', assignee_email: state.owner.email});
  const config = {response_mode: 'custom', allow_voter_options: true,
    response_options: [{id: 'yes', label: 'Yes'}, {id: 'maybe', label: 'Maybe'}],
    options: [{id: 'mon', label: 'Monday'}, {id: 'tue', label: 'Tuesday'}]};
  await patchTask(page, task.id, {task_type: 'poll', poll: config});
  await page.goto('/task/' + task.id);
  const settings = page.locator('#task-settings-poll-row-selection');
  const changeSelection = async value => {
    await page.locator('[data-drawer-tab="poll"]').click();
    await settings.selectOption(value);
    await expect.poll(async () => (await fetchTaskViaApi(page, task.id)).poll.row_selection).toBe(value);
    await page.locator('[data-drawer-tab="settings"]').click();
    await page.locator('#task-settings-status').click();
  };
  await changeSelection('single');
  const choice = (row, value) => page.locator(`[data-custom-poll-item="${row}"] [data-custom-poll-choice="${value}"]`);
  await choice('mon', 'yes').click();
  await choice('tue', 'maybe').click();
  await expect(choice('mon', 'yes')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('[data-add-poll-suggestion]')).toHaveCount(0);
  const responseUrl = '/api/tasks/' + task.id + '/poll_response';
  for (const payload of [{answers: {mon: 'yes', tue: 'maybe'}}, {answers: {}, new_options: [{label: 'Wed'}, {label: 'Thu'}]}]) {
    expect((await page.request.post(responseUrl, {data: payload})).status()).toBe(409);
  }
  await page.locator('#poll-response-save').click();
  await expect(page.locator('#poll-response-dialog')).toBeHidden();
  let snapshot = await fetchTaskViaApi(page, task.id);
  expect(snapshot.status_meta.poll_viewer_answers).toEqual({tue: 'maybe'});
  expect(snapshot.status_meta.my_status_state).toBe('complete');
  await changeSelection('multiple');
  await expect(choice('tue', 'maybe')).toHaveAttribute('aria-pressed', 'true');
  await choice('tue', 'yes').click();
  await expect(choice('tue', 'maybe')).toHaveAttribute('aria-pressed', 'false');
  const add = page.locator('[data-add-poll-suggestion]');
  const suggestions = page.locator('[data-poll-suggestion]');
  for (const [index, [label, answer]] of [['Wednesday', 'maybe'], ['Thursday', 'yes']].entries()) {
    if (index) await add.click();
    const row = suggestions.nth(index);
    await row.getByRole('textbox').fill(label);
    await row.locator(`[data-custom-poll-choice="${answer}"]`).click();
  }
  await page.locator('#poll-response-save').click();
  await expect(page.locator('#poll-response-dialog')).toBeHidden();
  snapshot = await fetchTaskViaApi(page, task.id);
  expect(snapshot.poll.options.map(option => option.label)).toEqual(['Monday', 'Tuesday', 'Wednesday', 'Thursday']);
  expect(snapshot.status_meta.poll_viewer_answers).toEqual({tue: 'yes', [snapshot.poll.options[2].id]: 'maybe', [snapshot.poll.options[3].id]: 'yes'});
  expect(snapshot.status_meta.poll_complete_count).toBe(1);
  const bad = await page.request.post(responseUrl, {data: {answers: {}, new_options: [{label: 'Friday'}, {label: 'Saturday', response_id: 'invalid'}]}});
  expect(bad.status()).toBe(409);
  expect((await fetchTaskViaApi(page, task.id)).poll.options).toEqual(snapshot.poll.options);
  await page.locator('#task-settings-status').click();
  await page.locator('#poll-response-results').click();
  await expect(page.locator('#poll-results-summary')).toContainText('1 responded; 0 awaiting response');
});
