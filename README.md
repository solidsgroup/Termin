<p align="center">
  <img src="logo/termin-light-full.svg" alt="Termin logo" width="420" />
</p>

**Termin** is a lightweight, calendar-first project and task collaboration platform built for academia. It combines direct messaging-style spaces, shared projects, and todo boards with real-time sync powered by WebSockets, Markdown + MathJax descriptions, and drag-and-drop organization—covering the teaching, research, and service triad plus the unique workflows involved in managing students on grant-funded projects.

![Status badge](https://img.shields.io/badge/status-internal-blue)

## Key Features
- real-time collaboration with per-user status tracking, Markdown+MathJax descriptions, and socket-driven updates
- direct (1:1) task spaces that pair two people with optional group assignments
- todo list + tree views that load client-side data, support keyboard navigation, and render shared metadata
- OAuth for Google/GitHub/Microsoft, magic-link invites, and email/collaborator workflows
- SQLite-backed persistence suitable for Render/any deploy with optional Postgres later
- volunteer requests with a required count, persistent alerts, and live confirmations

### Task Completion Modes

Adding a second assignee automatically changes a task's default completion mode to **Multi status**, including when using **Assign all**. Account users and email collaborators both count. You can choose **Single status** in the task drawer instead; that explicit choice is preserved when more people are added. Polls and percentage-progress tasks keep their existing modes.

You can configure the completion mode while prerequisites are incomplete, but the task remains blocked from completion until its prerequisites are satisfied.

### Poll Results

In the task drawer's **Poll** tab, choose **Single option**, **Checkbox** (multiple selections), or **Custom Options**. Custom responses are configured inline with text, a circled number, Font Awesome icon or emoji, and a Matplotlib C0-C9 or custom color. Selecting Custom Options activates the default responses immediately; use **Save responses** to save edits to their definitions. The voting grid shows vertical response labels above gray icon boxes; selected boxes fill with the configured color. Partial answers can be saved, but custom polls count as completed only after every item has an answer. An explicit "No" is an answer, not an unanswered item. Account users and email collaborators use the same response modes.

Open a task's Poll dialog and choose **View results** for a compact, read-only grid of options, totals, and respondents. Click any column heading to sort locally; click it again to reverse the order. The **#** column preserves the original option numbering. Respondent headers show rotated names and avatars, and cells distinguish selected options from pending responses through their labels. Results update live and follow the poll's existing visibility permissions.

For custom polls, results cells show the chosen response icon and its text on hover. Totals count all answers, including "No". Modes cannot be changed once responses exist, and response choices already in use cannot be deleted.

### Volunteer Requests

In a task's settings, select **Get Volunteer** under **Assignment mode**, set the number of volunteers needed, and add invitees using the usual assignee picker. The selector stays red until enough people have been invited. Invitees see a **Volunteer** button next to the title, or **Accept** when every invitee is needed. Requests appear first in their todo list, in Home, and in persistent alerts until they respond or all places are filled. The creator receives a notification for each confirmation. Email collaborators can respond from their existing Termin link too.

Only confirmed volunteers count toward per-person completion or appear in subscribed calendars. Removing a confirmed volunteer frees their place; increasing the required count reopens requests for remaining invitees. Switching back to **Assign** ends the volunteer request and clears its confirmations.

## Architecture & Stack
- Flask + SQLAlchemy + Alembic migrations
- Socket.IO for live updates and notifications
- OAuth integrations (Google, GitHub, Microsoft) with connected accounts and primary email sync
- HTML/JS frontend served from Flask templates (dashboard/tree/todo views) with helper scripts for drag/drop, MathJax, and assignment UI
- Persistent SQLite for Render-friendly deploys (switchable to Postgres or another RDBMS)

## Local Setup (development)
1. Create virtualenv: `python3 -m venv .venv && source .venv/bin/activate`
2. Install Python deps: `pip install -r requirements.txt`
3. Copy `.env.example` to `.env` (create one if missing) and fill in secrets.
4. Initialize the database: `flask db upgrade` or run `python3 app.py` and let it auto-run migrations.
5. Start the server: `python3 app.py` (development reload hooked into Flask).
6. Open `http://localhost:5000/` and use the onboarding flow.

The app will check the database on startup and apply migrations if needed.

## Running Tests
Termin currently has an end-to-end Playwright suite.

1. Activate the project virtualenv: `source .venv/bin/activate`
2. Install Node dependencies: `npm install`
3. Install the Playwright browser once: `npx playwright install chromium`
4. Run the full e2e suite: `npm run test:e2e`
5. Re-run only the last failed tests: `npm run test:e2e:failed`

Useful for focused debugging:
- Run a specific test by grep: `npm run test:e2e -- --grep "dashboard action items"`

Notes:
- The test runner starts its own local app server; you do not need to run `python3 app.py` separately.
- Run the tests from the activated `.venv` so the test server can import the Flask app and its Python dependencies.

## Connecting AI assistants (MCP)
Termin includes a [Model Context Protocol](https://modelcontextprotocol.io) server at `/mcp`, so ChatGPT, Codex, Claude, Claude Code and other MCP clients can read and update your tasks.

Add `https://<your-termin-host>/mcp` to your assistant. It opens Termin, where you sign in as usual (Google, GitHub, Microsoft or password) and choose **Read only** or **Read and write**.

| Assistant | How to add Termin |
| --- | --- |
| ChatGPT (web) | [Plugins](https://chatgpt.com/plugins) > **+** > **Add custom MCP server**, with OAuth. Needs a Business, Enterprise or Edu workspace, where an admin may have to add it. |
| Codex CLI, IDE extension, ChatGPT desktop | `codex mcp add termin --url https://<your-termin-host>/mcp`. If it doesn't open Termin by itself, run `codex mcp login termin`. |
| Claude (web, desktop, mobile) | **Connectors** > **Add custom connector**, with OAuth. On Team and Enterprise plans an owner adds it once, then each person connects. |
| Claude Code | `claude mcp add --transport http termin https://<your-termin-host>/mcp`, then `claude mcp login termin` |

Web and mobile assistants connect from their vendor's servers, so Termin must be reachable from the public internet over HTTPS.

**Other clients and scripts:** create an access token under **Settings > AI assistants** and send it as the header `Authorization: Bearer <token>`. The token is shown once and works until you revoke it.

The assistant acts as you. It sees what you can see, and its changes and comments appear under your name and notify people as usual. Disconnect it at any time under **Settings > AI assistants**.

| Access | Tools |
| --- | --- |
| Read | `list_projects`, `list_tasks`, `search`, `get_task`, `list_project_members`, `list_notifications` |
| Write | `create_task`, `update_task`, `set_task_status`, `add_comment`, `assign_task` |

There are no tools for deleting, sharing projects or inviting people. The server supports MCP protocol versions 2025-06-18 and 2025-11-25.

For sign-in, Termin is its own OAuth provider (`app/mcp_oauth.py`). The existing Google, GitHub and Microsoft setup needs no changes. Apps identify themselves with a [Client ID Metadata Document](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization), and only those hosted on `MCP_OAUTH_CLIENT_HOSTS` are accepted. `PUBLIC_BASE_URL` must be the address people use for Termin.

The Python tests for this run with `python -m unittest tests.test_mcp tests.test_mcp_oauth`.

## Environment Variables
- `SECRET_KEY`
- `DATABASE_URL` (default: `sqlite:///instance/app.db`)
- `PUBLIC_BASE_URL` (for links, notifications, MCP sign-in)
- `MCP_OAUTH_CLIENT_HOSTS` (default: `claude.ai,chatgpt.com`; sites whose apps may sign in to the MCP server)
- OAuth credentials: `GOOGLE_CLIENT_ID`/`SECRET`, `GITHUB_CLIENT_ID`/`SECRET`, `MICROSOFT_CLIENT_ID`/`SECRET`
- `GOOGLE_WEBHOOK_SECRET`
- Mail settings: `MAIL_PROVIDER`, `MAIL_FROM_EMAIL`, `MAIL_FROM_NAME`, `SMTP_*`
- `DEV_MAILBOX_ENABLED`, `DEV_MAILBOX_CAPTURE_ONLY` for local testing

## OAuth Redirect URIs (development)
- Google: `http://localhost:5000/auth/google/callback`
- GitHub: `http://localhost:5000/auth/github/callback`
- Microsoft: `http://localhost:5000/auth/microsoft/callback`

## Render Deploy
Use the provided [render.yaml](./render.yaml) to create a Blueprint deploy on Render. The service runs Gunicorn, mounts `/opt/render/project/src/instance` with SQLite, and executes migrations before launch.

Recommended first deploy flow:
1. In Render, create a new Blueprint from this repo.
2. Keep the persistent disk mount at `/opt/render/project/src/instance`.
3. Set OAuth and mail env vars in the Render dashboard as needed.
4. Production sends email with `DEV_MAILBOX_CAPTURE_ONLY=false` and keeps a delivery record with `DEV_MAILBOX_ENABLED=true`. For a test deployment, set `DEV_MAILBOX_CAPTURE_ONLY=true` to capture messages locally.
5. Deploy.

Notes:
- The checked-in start command is `python3 render_start.py`.
- That startup path runs DB checks and migrations in the live runtime instance.
- Render pre-deploy commands are not used here because this app currently relies on a persistent disk-backed SQLite database.
- Persistent-disk services on Render do not get zero-downtime deploys.

When you later move to Postgres/object storage, you can switch to a cleaner stateless deployment model.

## Notable Routes
- `GET /health`
- `GET /api/me`, `POST /api/tasks`, `/api/comments`, `/api/direct-projects`
- `/api/users?q=`, `/api/projects/<id>`, `/api/groups/<id>` for the tree view
- OAuth: `/login`, `/login/google`, `/login/microsoft`, `/auth/*` callbacks
- `/webhooks/google/calendar` for push notifications

## Current Workstreams
- Markdown + MathJax descriptions in settings and comments.
- Enhanced direct project UX with self-spaces and group assignment syncing.
- Tree view with drag-and-drop & context menus.
- Notifications with desktop prompts and multi-server Electron prototypes.

## Database Migrations
Use `flask db migrate` / `flask db upgrade` (Alembic). You can also drop and let `app.py` auto-migrate if the schema converges.

## Calendar Sync Notes
- Uses the primary calendar for now.
- Events are created only when a task has a due date.
