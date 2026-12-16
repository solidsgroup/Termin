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
**Server URL:** `https://termin.solids.group/mcp`. If you self-host Termin, get your instance's URL in **Settings > AI assistants**.

Sign in with your own Termin account and choose **Read only** to start, or **Read and write** if you want the assistant to make changes. Try asking **"List my Termin projects."** Assistants act under your name and with your permissions. You can disconnect them anytime from **Settings > AI assistants**.

### ChatGPT

1. In [ChatGPT Plugins](https://chatgpt.com/plugins), click **+ > Add custom MCP server**.
2. Name it **Termin** and paste the server URL. Choose **OAuth** and **Client ID Metadata Document (CIMD)** if prompted for a registration method. Leave any custom client ID and secret blank.
3. Create the plugin, connect your Termin account, then type `@Termin` and select the plugin in a chat.

If the add option is missing, your workspace may not allow custom MCP servers. See [ChatGPT setup and permissions](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt).

### Codex

```sh
codex mcp add termin --url https://termin.solids.group/mcp
```

If the browser sign-in doesn't start automatically, run `codex mcp login termin`. After authorizing Termin, start a new Codex session to load the connection. See the [Codex MCP guide](https://learn.chatgpt.com/docs/extend/mcp).

### Claude

1. In [Claude Connectors](https://claude.ai/customize/connectors), choose **Add custom connector** and paste the server URL.
2. Choose **OAuth** and use **Claude's OAuth client (CIMD)** if prompted. Don't choose automatic registration or supply your own credentials.
3. Add the connector, click **Connect**, and authorize Termin. Enable the connector in your conversation if needed.

On Team or Enterprise, someone with connector management permissions may need to add it first. See [Claude's custom connector guide](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp).

### Claude Code

```sh
claude mcp add --transport http --scope user termin https://termin.solids.group/mcp
```

Open Claude Code, type `/mcp`, select `termin`, and authenticate in the browser. Alternatively, run `claude mcp login termin` from your shell. See the [Claude Code MCP guide](https://code.claude.com/docs/en/mcp).

### MCP server notes

For other clients and scripts, create a personal token in **Settings > AI assistants** and send it as `Authorization: Bearer <token>`. Keep the token private.

Assistants can read projects, groups and their chats; create, edit, move and assign tasks; create and answer polls; respond to volunteer and confirmation requests; add groups; and comment. They can't delete anything, share projects or invite people.

Task listings return `next_offset`; pass it as `offset` with the same filters until it is null to retrieve all pages. Listings are live, so concurrent edits can change page boundaries.

OAuth refresh tokens rotate on every use. Reusing a consumed token disconnects that entire grant (including its current access token), so clients must serialize refresh requests and reconnect after replay detection.

Web assistants need Termin on a public HTTPS address that matches `PUBLIC_BASE_URL`. Run the tests with `python -m unittest tests.test_mcp tests.test_mcp_oauth tests.test_mcp_migration`.

### Gemini web setup

Use a [Gemini custom app](https://developers.google.com/connected-apps/mcp/dev-mode/usage) to test the connection before publishing it. In Google Connected Console, select **User-delegated (Authorization Code)** and **Pre-registered** credentials. In Gemini Developer Mode, use **Manual Client Registration**. Both use Termin's OAuth server, not the Google Cloud client credentials used for signing into Termin.

1. Set `MCP_GEMINI_CLIENT_SECRET` in the Termin service environment to a fresh random secret (for example, generate one with `openssl rand -hex 32`). Enter the same secret in Gemini, with client ID `termin-gemini`. Don't commit the secret.
2. Set `MCP_GEMINI_REDIRECT_URIS` to the exact app-specific HTTPS callback URLs provided by Google, comma-separated. For Google Connected Console, copy the URLs from **Server auth credentials**. If testing a custom app directly, use the `redirect_uri` sent to Termin's authorization page. Wildcards are not accepted.
3. Use `https://<your-termin-host>/mcp` as the MCP server URL. If Gemini asks for explicit OAuth endpoints, use `https://<your-termin-host>/oauth/authorize` and `https://<your-termin-host>/oauth/token`. Keep PKCE enabled. Sign into Termin, select read-only for the first test, then ask Gemini to list your Termin projects.

If the [Connected Console requests domain verification](https://developers.google.com/connected-apps/gpc/perform-the-steps#step_3_enter_your_mcp_endpoint_and_verify_domain_ownership), set `MCP_GOOGLE_VERIFICATION_TOKENS` to the comma-separated values from the challenge file's `verification_tokens` array. Termin serves these as JSON at `/.well-known/google-connected-apps`. This setting is separate from the OAuth secret.

## Environment Variables
- `SECRET_KEY`
- `DATABASE_URL` (default: `sqlite:///instance/app.db`)
- `PUBLIC_BASE_URL` (for links, notifications, MCP sign-in)
- `MCP_OAUTH_CLIENT_HOSTS` (default: `claude.ai,chatgpt.com`; sites whose apps may sign in to the MCP server)
- `MCP_GEMINI_CLIENT_SECRET`, `MCP_GEMINI_REDIRECT_URIS` (optional Gemini OAuth client)
- `MCP_GOOGLE_VERIFICATION_TOKENS` (optional Google Connected Console domain verification)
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
