import json
import unittest
from datetime import datetime
from unittest.mock import patch

# Imported as a module so unittest does not collect its test case again here.
from tests import test_dashboard_realtime as dashboard_tests
from app.extensions import db
from app.identity import merge_users
from app.mcp import TOOLS
from app.mcp_tokens import create_mcp_token
from app.models import Assignment, DiscussionEvent, Group, McpToken, Project, ProjectMember, Task, TaskNotification, TaskPrerequisite, User


_Base = dashboard_tests.DashboardRealtimeTestCase.__dict__


class McpTestCase(unittest.TestCase):
    tearDownClass = _Base["tearDownClass"]
    login = _Base["login"]
    create_user = _Base["create_user"]
    create_project = _Base["create_project"]
    create_task = _Base["create_task"]

    @classmethod
    def setUpClass(cls):
        # The dashboard suite deletes the shared directory when it finishes.
        dashboard_tests.TEST_ROOT.mkdir(exist_ok=True)
        _Base["setUpClass"].__func__(cls)

    def setUp(self):
        _Base["setUp"](self)
        # A pushed context would share one session across requests, so the
        # fixture keeps only IDs and every request gets its own context.
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            peer = self.create_user("peer@example.com", "Peer")
            outsider = self.create_user("outsider@example.com", "Outsider")
            project = self.create_project(owner, "Research")
            db.session.add(ProjectMember(project_id=project.id, user_id=peer.id))
            group = Group(project_id=project.id, name="Milestones", position=1)
            db.session.add(group)
            db.session.commit()
            private = self.create_project(outsider, "Private")
            secret = self.create_task(private, "Secret plan", creator=outsider)
            self.owner_id, self.peer_id, self.outsider_id = owner.id, peer.id, outsider.id
            self.project_id, self.group_id = project.id, group.id
            self.private_id, self.secret_id = private.id, secret.id
            self.token = create_mcp_token(owner.id, "Writer", can_write=True)[1]
            self.read_token = create_mcp_token(owner.id, "Reader", can_write=False)[1]

    def post(self, body, token=None, **headers):
        headers = {name.replace("_", "-"): value for name, value in headers.items()}
        headers["Authorization"] = "Bearer " + (token or self.token)
        return self.client.post("/mcp", json=body, headers=headers)

    def rpc(self, method, params=None, token=None):
        response = self.post({"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}, token)
        self.assertEqual(response.status_code, 200)
        return response.json

    def call(self, tool, token=None, **arguments):
        result = self.rpc("tools/call", {"name": tool, "arguments": arguments}, token)["result"]
        self.assertFalse(result["isError"], result["content"][0]["text"])
        return json.loads(result["content"][0]["text"])

    def fail_call(self, tool, token=None, **arguments):
        result = self.rpc("tools/call", {"name": tool, "arguments": arguments}, token)["result"]
        self.assertTrue(result["isError"], result["content"][0]["text"])
        return result["content"][0]["text"]

    def new_task(self, title="Draft paper", **arguments):
        return self.call("create_task", project_id=self.project_id, title=title, **arguments)

    def test_task_pagination_exceeds_page_limit(self):
        with self.app.app_context():
            project = db.session.get(Project, self.project_id)
            owner = db.session.get(User, self.owner_id)
            expected = {self.create_task(project, f"Paged task {i}", creator=owner).id for i in range(205)}
        first = self.call("list_tasks", project_id=self.project_id, limit=200, status="all")
        self.assertEqual((first["returned"], first["total_matching"], first["next_offset"]), (200, 205, 200))
        second = self.call("list_tasks", project_id=self.project_id, limit=200, offset=first["next_offset"], status="all")
        self.assertEqual(second["returned"], 5)
        self.assertIsNone(second["next_offset"])
        ids = [t["id"] for t in first["tasks"] + second["tasks"]]
        self.assertEqual(len(set(ids)), 205)
        self.assertEqual(set(ids), expected)
        empty = self.call("list_tasks", project_id=self.project_id, offset=999)
        self.assertEqual(empty["tasks"], [])
        self.assertIsNone(empty["next_offset"])
        self.fail_call("list_tasks", offset=-1)
        self.fail_call("list_tasks", offset="200")

    # Protocol

    def test_handshake_and_version_negotiation(self):
        for requested, expected in (("2025-06-18", "2025-06-18"), ("2025-11-25", "2025-11-25"), ("2099-01-01", "2025-11-25")):
            result = self.rpc("initialize", {"protocolVersion": requested, "capabilities": {}})["result"]
            self.assertEqual(result["protocolVersion"], expected)
        self.assertEqual(result["capabilities"], {"tools": {}})
        self.assertIn("owner@example.com", result["instructions"])
        self.assertIn("rather than trying to automate the Termin website", result["instructions"])
        self.assertEqual(self.rpc("ping")["result"], {})
        response = self.post({"jsonrpc": "2.0", "method": "notifications/initialized"})
        self.assertEqual((response.status_code, response.data), (202, b""))
        self.assertEqual(self.client.get("/mcp").status_code, 405)
        self.assertEqual(self.client.delete("/mcp").status_code, 405)

    def test_protocol_errors(self):
        ping = {"jsonrpc": "2.0", "id": 1, "method": "ping"}
        self.assertEqual(self.post(ping, MCP_Protocol_Version="2025-11-25").status_code, 200)
        self.assertEqual(self.post(ping, MCP_Protocol_Version="2026-07-28").status_code, 400)
        self.assertEqual(self.post(ping, Origin="https://evil.example").status_code, 403)
        for origin in ("https://claude.ai", "https://chatgpt.com", "http://localhost:5000"):
            self.assertEqual(self.post(ping, Origin=origin).status_code, 200)
        self.assertEqual(self.post([ping]).status_code, 400)
        headers = {"Authorization": "Bearer " + self.token}
        self.assertEqual(self.client.post("/mcp", data="{", headers=headers).json["error"]["code"], -32700)
        self.assertEqual(self.rpc("resources/list")["error"]["code"], -32601)
        self.assertEqual(self.rpc("tools/call", {"name": "nope"})["error"]["code"], -32602)
        self.assertEqual(self.rpc("tools/call", {"name": ["x"]})["error"]["code"], -32602)
        bad_params = self.post({**ping, "params": [1]})
        self.assertEqual(bad_params.json["error"]["code"], -32602)

    # Tokens

    def test_requests_without_a_valid_token_are_rejected(self):
        ping = {"jsonrpc": "2.0", "id": 1, "method": "ping"}
        self.login(self.client, self.owner_id)
        response = self.client.post("/mcp", json=ping)
        self.assertEqual(response.status_code, 401)
        self.assertTrue(response.headers["WWW-Authenticate"].startswith("Bearer"))
        self.assertEqual(self.post(ping, token="termin_wrong").status_code, 401)
        with self.app.app_context():
            McpToken.query.filter_by(name="Writer").delete()
            db.session.commit()
        self.assertEqual(self.post(ping).status_code, 401)
        self.assertEqual(self.post(ping, token=self.read_token).status_code, 200)

    def test_token_settings(self):
        self.assertEqual(self.client.post("/account/mcp-tokens", data={"name": "x"}).status_code, 302)
        self.login(self.client, self.peer_id)
        page = self.client.post("/account/mcp-tokens", data={"name": "Laptop", "access": "read"})
        self.assertEqual(page.headers["Cache-Control"], "no-store")
        raw_token = page.text.split('id="mcp-new-token" value="')[1].split('"')[0]
        self.assertEqual(self.call("list_projects", raw_token)["me"]["email"], "peer@example.com")
        listing = self.client.get("/account?section=mcp").text
        self.assertIn("Laptop", listing)
        self.assertIn("http://localhost:5000/mcp", listing)
        self.assertNotIn(raw_token, listing)
        with self.app.app_context():
            mine = McpToken.query.filter_by(user_id=self.peer_id).one()
            self.assertFalse(mine.can_write)
            self.assertNotIn(raw_token, mine.token_hash)
            mine_id = mine.id
            other_id = McpToken.query.filter_by(user_id=self.owner_id).first().id
        self.client.post(f"/account/mcp-tokens/{other_id}/revoke")
        self.client.post(f"/account/mcp-tokens/{mine_id}/revoke")
        with self.app.app_context():
            self.assertIsNotNone(db.session.get(McpToken, other_id))
            self.assertIsNone(db.session.get(McpToken, mine_id))
        self.assertIn("Name the token", self.client.post("/account/mcp-tokens", data={"name": " "}).text)

    def test_merging_accounts_revokes_the_source_tokens(self):
        with self.app.app_context():
            merge_users(target_user=db.session.get(User, self.peer_id), source_user=db.session.get(User, self.owner_id))
            db.session.commit()
            self.assertEqual(McpToken.query.count(), 0)

    def test_read_only_tokens_cannot_write(self):
        names = {tool["name"] for tool in self.rpc("tools/list", token=self.read_token)["result"]["tools"]}
        self.assertEqual(names, {name for name, tool in TOOLS.items() if not tool.write})
        self.assertIn("read-only", self.fail_call("create_task", self.read_token, project_id=self.project_id, title="No"))
        with self.app.app_context():
            self.assertEqual(Task.query.filter_by(project_id=self.project_id).count(), 0)

    def test_tool_definitions(self):
        tools = self.rpc("tools/list")["result"]["tools"]
        self.assertEqual([tool["name"] for tool in tools], list(TOOLS))
        for tool in tools:
            self.assertEqual(tool["annotations"]["readOnlyHint"], not TOOLS[tool["name"]].write)
            self.assertLessEqual(set(tool["inputSchema"].get("required", [])), set(tool["inputSchema"]["properties"]))

    # Access

    def test_other_peoples_projects_stay_private(self):
        self.assertNotIn("Private", json.dumps(self.call("list_projects")))
        self.assertNotIn("Secret", json.dumps(self.call("list_tasks", status="all")))
        self.assertEqual(self.call("list_tasks", project_id=self.private_id)["total_matching"], 0)
        self.assertEqual(self.call("search", query="Secret")["results"], [])
        for tool, arguments in (
            ("get_task", {"task_id": self.secret_id}),
            ("list_project_members", {"project_id": self.private_id}),
            ("create_task", {"project_id": self.private_id, "title": "x"}),
            ("update_task", {"task_id": self.secret_id, "title": "x"}),
            ("set_task_status", {"task_id": self.secret_id, "status": "complete"}),
            ("add_comment", {"target_type": "task", "target_id": self.secret_id, "body": "x"}),
            ("add_comment", {"target_type": "project", "target_id": self.private_id, "body": "x"}),
            ("assign_task", {"task_id": self.secret_id, "email": "owner@example.com"}),
        ):
            with self.subTest(tool=tool, arguments=arguments):
                self.assertEqual(self.fail_call(tool, **arguments), "unauthorized")

    # Tools

    def test_create_read_and_list(self):
        task = self.new_task(
            group_id=self.group_id, description="See **this**", due_date="2026-03-10",
            start_date="2026-03-01", assignee_email="PEER@example.com",
        )
        self.assertEqual((task["due_date"], task["start_date"], task["group"]), ("2026-03-10", "2026-03-01", "Milestones"))
        self.assertEqual([row["email"] for row in task["assignees"]], ["peer@example.com"])
        self.assertEqual(task["url"], f"http://localhost:5000/task/{task['id']}")
        with self.app.app_context():
            self.assertEqual(db.session.get(Task, task["id"]).description_format, "markdown")
            self.assertEqual(db.session.get(Task, task["id"]).creator_user_id, self.owner_id)
            self.assertIsNotNone(TaskNotification.query.filter_by(user_id=self.peer_id, task_id=task["id"]).first())
            self.assertIsNotNone(DiscussionEvent.query.filter_by(entity_type="task", entity_id=task["id"]).first())
        projects = self.call("list_projects")["projects"]
        self.assertEqual(projects[0]["groups"], [{"id": self.group_id, "name": "Milestones"}])
        self.assertEqual([row["type"] for row in self.call("search", query="draft")["results"]], ["task"])
        self.assertEqual(self.call("search", query="Research", type="project")["results"][0]["id"], self.project_id)
        self.assertEqual({row["access"] for row in self.call("list_project_members", project_id=self.project_id)["members"]}, {"Owner", "Shared"})

    def test_list_filters(self):
        mine = self.new_task("Mine", due_date="2026-03-10", assignee_email="owner@example.com")["id"]
        grouped = self.new_task("Grouped", group_id=self.group_id, due_date="2026-04-10")["id"]
        undated = self.new_task("Undated")["id"]
        self.call("set_task_status", task_id=undated, status="complete")

        def ids(**arguments):
            return [row["id"] for row in self.call("list_tasks", **arguments)["tasks"]]

        self.assertEqual(ids(), [mine, grouped])
        self.assertEqual(ids(assigned_to_me=True), [mine])
        self.assertEqual(ids(group_id=self.group_id), [grouped])
        self.assertEqual(ids(due_by="2026-03-10"), [mine])
        self.assertEqual(ids(status="complete"), [undated])
        self.assertEqual(len(ids(status="all")), 3)
        page = self.call("list_tasks", status="all", limit=1)
        self.assertEqual((page["total_matching"], page["returned"]), (3, 1))

    def test_update_changes_only_given_fields(self):
        task_id = self.new_task(description="Old", due_date="2026-03-10", start_date="2026-03-01")["id"]
        task = self.call("update_task", task_id=task_id, title="Renamed")
        self.assertEqual((task["title"], task["description"], task["due_date"]), ("Renamed", "Old", "2026-03-10"))
        task = self.call("update_task", task_id=task_id, start_date="2026-03-02", due_date=None)
        self.assertEqual((task["start_date"], task["due_date"]), ("2026-03-02", "2026-03-10"))
        task = self.call("update_task", task_id=task_id, due_mode="none", description="")
        for field in ("due_date", "start_date", "description"):
            self.assertNotIn(field, task)
        self.assertIn("needs a due_date", self.fail_call("update_task", task_id=task_id, start_date="2026-03-01"))
        self.assertIn("Nothing to change", self.fail_call("update_task", task_id=task_id))

    def test_invalid_arguments(self):
        base = {"project_id": self.project_id, "title": "x"}
        for arguments, message in (
            ({"title": "x"}, "Missing arguments: project_id"),
            ({**base, "colour": "red"}, "Unknown arguments: colour"),
            ({**base, "project_id": "1"}, "must be of type integer"),
            ({**base, "project_id": True}, "must be of type integer"),
            ({**base, "title": "  "}, "1 to 255 characters"),
            ({**base, "title": "x" * 256}, "1 to 255 characters"),
            ({**base, "due_date": "tomorrow"}, "must be a date"),
            ({**base, "due_date": "2026-03-01", "start_date": "2026-03-02"}, "must not be after"),
            ({**base, "due_date": "2026-03-01", "due_mode": "asap"}, "not both"),
            ({**base, "due_mode": "someday"}, "must be one of"),
            ({**base, "assignee_email": "outsider@example.com"}, "not a member"),
        ):
            with self.subTest(arguments=arguments):
                self.assertIn(message, self.fail_call("create_task", **arguments))
        with self.app.app_context():
            self.assertEqual(Task.query.filter_by(project_id=self.project_id).count(), 0)

    def test_status_follows_the_task_mode(self):
        single = self.new_task("Single")["id"]
        self.assertEqual(self.call("set_task_status", task_id=single, status="complete")["status"], "complete")
        self.assertEqual(self.call("set_task_status", task_id=single, status="open")["status"], "open")
        self.assertIn("does not track", self.fail_call("set_task_status", task_id=single, percentage=50))
        self.assertIn("either", self.fail_call("set_task_status", task_id=single))

        shared = self.new_task("Shared", assignee_email="owner@example.com")["id"]
        self.call("assign_task", task_id=shared, email="peer@example.com")
        task = self.call("set_task_status", task_id=shared, status="complete")
        self.assertEqual((task["status"], task["my_status"]), ("open", "complete"))
        self.assertNotIn(shared, [row["id"] for row in self.call("list_tasks", assigned_to_me=True)["tasks"]])

        self.login(self.client, self.owner_id)
        others = self.new_task("Others", assignee_email="peer@example.com")["id"]
        self.client.patch(f"/api/tasks/{others}", json={"status_mode": "multi"})
        self.assertIn("not one of them", self.fail_call("set_task_status", task_id=others, status="complete"))

        percent = self.new_task("Percent")["id"]
        self.client.patch(f"/api/tasks/{percent}", json={"status_mode": "percent"})
        self.assertEqual(self.call("set_task_status", task_id=percent, percentage=40)["percent_complete"], 40)
        self.assertIn("percentage", self.fail_call("set_task_status", task_id=percent, status="open"))
        self.assertEqual(self.call("set_task_status", task_id=percent, status="complete")["status"], "complete")

        poll = self.new_task("Poll")["id"]
        self.client.patch(f"/api/tasks/{poll}", json={"task_type": "poll", "poll": {"question": "When?", "options": [{"label": "Now"}]}})
        self.assertIn("poll", self.fail_call("set_task_status", task_id=poll, status="complete"))

    def test_blocked_tasks_cannot_be_completed(self):
        first, second = self.new_task("First")["id"], self.new_task("Second")["id"]
        with self.app.app_context():
            db.session.add(TaskPrerequisite(task_id=second, prerequisite_task_id=first))
            db.session.commit()
        self.assertIn("prerequisites", self.fail_call("set_task_status", task_id=second, status="complete"))
        task = self.call("get_task", task_id=second)
        self.assertEqual((task["status"], task["prerequisites"][0]["id"]), ("blocked", first))
        self.call("set_task_status", task_id=first, status="complete")
        self.assertEqual(self.call("set_task_status", task_id=second, status="complete")["status"], "complete")

    def test_comments_and_notifications(self):
        task_id = self.new_task(assignee_email="peer@example.com")["id"]
        self.assertEqual(self.call("add_comment", target_type="task", target_id=task_id, body="Ready?")["author"], "Owner")
        self.call("add_comment", target_type="project", target_id=self.project_id, body="Hi")
        self.call("add_comment", target_type="group", target_id=self.group_id, body="Hi")
        task = self.call("get_task", task_id=task_id)
        self.assertEqual([row["body"] for row in task["comments"]], ["Ready?"])
        self.assertEqual(task["comment_count"], 1)
        with self.app.app_context():
            peer_token = create_mcp_token(self.peer_id, "Peer", can_write=False)[1]
        inbox = self.call("list_notifications", peer_token)
        self.assertGreater(inbox["unread_total"], 0)
        self.assertIn("Ready?", [row.get("detail") for row in inbox["notifications"]])

    def test_assigning_twice_keeps_the_existing_assignment(self):
        task_id = self.new_task()["id"]
        self.call("assign_task", task_id=task_id, email="peer@example.com")
        with self.app.app_context():
            Assignment.query.filter_by(task_id=task_id).update({"volunteered_at": datetime(2026, 1, 1)})
            db.session.commit()
        self.call("assign_task", task_id=task_id, email="peer@example.com")
        with self.app.app_context():
            self.assertEqual(Assignment.query.filter_by(task_id=task_id).one().volunteered_at, datetime(2026, 1, 1))
        self.assertIn("not a member", self.fail_call("assign_task", task_id=task_id, email="outsider@example.com"))

    # Failures

    def test_answers_that_did_nothing_are_errors(self):
        # Both handlers answer 200 when access is missing.
        with patch("app.mcp._require_member", return_value={"id": self.outsider_id, "email": "outsider@example.com"}):
            task_id = self.new_task()["id"]
            self.assertIn("does not have access", self.fail_call("assign_task", task_id=task_id, email="outsider@example.com"))
            self.assertIn("does not have access", self.fail_call(
                "create_task", project_id=self.project_id, title="Lost", assignee_email="outsider@example.com"))
        with self.app.app_context():
            self.assertIsNone(Task.query.filter_by(title="Lost").first())
            self.assertEqual(Assignment.query.count(), 0)

    def test_locked_tasks_and_crashes_are_reported_without_changes(self):
        task_id = self.new_task("Original")["id"]
        with patch("app.routes.log_task_history", side_effect=RuntimeError("private detail")), self.assertLogs(self.app.logger):
            message = self.fail_call("update_task", task_id=task_id, title="Changed")
        self.assertIn("internal error", message)
        self.assertNotIn("private detail", message)
        self.assertEqual(self.call("get_task", task_id=task_id)["title"], "Original")
        with self.app.app_context():
            db.session.get(Task, task_id).locked = True
            db.session.commit()
        self.assertIn("locked", self.fail_call("update_task", task_id=task_id, title="Changed"))


if __name__ == "__main__":
    unittest.main()
