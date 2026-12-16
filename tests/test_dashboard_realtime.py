from io import BytesIO
from PIL import Image

import gzip
import json
import os
import re
import shutil
import sys
import tempfile
import types
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from threading import Event
from time import perf_counter, perf_counter_ns
from unittest.mock import patch
from zoneinfo import ZoneInfo

from sqlalchemy import event, inspect as sqlalchemy_inspect


TEST_ROOT = Path(tempfile.mkdtemp(prefix="termin-tests-"))
os.environ.setdefault("DATABASE_URL", f"sqlite:///{TEST_ROOT / 'test.db'}")
os.environ.setdefault("SECRET_KEY", "test-secret")
os.environ.setdefault("PUBLIC_BASE_URL", "http://localhost:5000")

if "pywebpush" not in sys.modules:
    pywebpush_stub = types.ModuleType("pywebpush")

    class WebPushException(Exception):
        pass

    def webpush(*args, **kwargs):
        return None

    pywebpush_stub.WebPushException = WebPushException
    pywebpush_stub.webpush = webpush
    sys.modules["pywebpush"] = pywebpush_stub

from app import create_app
from app import favicon_cache
from app.canvas_sync import CanvasAssignment, CanvasCourse, CanvasSyncError, apply_canvas_course, fetch_canvas_course
from app.google_drive_sync import GoogleDriveComment, GoogleDriveFile, apply_google_drive_file, fetch_google_drive_file
from app.extensions import db, socketio
from app.info_utils import load_info_payload, normalize_info_payload
from app.models import Assignment, CalendarAccount, CanvasAssignmentLink, CollaboratorProfile, DevMailboxMessage, Division, ExternalIdentity, GoogleDriveCommentLink, GoogleDriveIntegration, Group, Project, ProjectMember, ProjectSidebarPreference, ProjectTeamShare, Task, TaskComment, TaskFollower, TaskPrerequisite, TaskUserStatus, TeamInvite, User, UserEmail
from app.realtime import emit_task_updated
from app.task_status import task_status_meta


class DashboardRealtimeTestCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = create_app()
        cls.app.config.update(
            TESTING=True,
            SQLALCHEMY_DATABASE_URI=os.environ["DATABASE_URL"],
            DEV_MAILBOX_ENABLED=True,
            DEV_MAILBOX_CAPTURE_ONLY=True,
            MAIL_FROM_EMAIL="noreply@example.com",
        )

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(TEST_ROOT, ignore_errors=True)

    def setUp(self):
        self.app = self.__class__.app
        self.client = self.app.test_client()
        with self.app.app_context():
            db.drop_all()
            db.create_all()

    def login(self, client, user):
        user_id = user if isinstance(user, int) else sqlalchemy_inspect(user).identity[0]
        with client.session_transaction() as session:
            session["user_id"] = user_id

    def create_user(self, email, display_name=None):
        user = User(email=email, display_name=display_name or email.split("@", 1)[0], timezone="America/Chicago")
        db.session.add(user)
        db.session.commit()
        return user

    def create_project(self, owner, name="Project", *, is_direct=False, is_team=False, direct_peer=None):
        project = Project(
            name=name,
            owner_id=owner.id,
            is_direct=is_direct,
            is_team=is_team,
            direct_user_a_id=owner.id if is_direct else None,
            direct_user_b_id=direct_peer.id if (is_direct and direct_peer) else None,
            created_at=datetime.utcnow(),
            updated_at=datetime.utcnow(),
        )
        db.session.add(project)
        db.session.flush()
        if direct_peer:
            db.session.add(ProjectMember(project_id=project.id, user_id=direct_peer.id))
        db.session.commit()
        return project

    def create_task(self, project, title, *, creator=None, due_at=None, status="open"):
        task = Task(
            project_id=project.id,
            creator_user_id=creator.id if creator else None,
            title=title,
            due_at=due_at,
            status=status,
            created_at=datetime.utcnow(),
            updated_at=datetime.utcnow(),
        )
        db.session.add(task)
        db.session.commit()
        return task

    def add_assignment(self, task, *, user=None, email=None, status="assigned"):
        assignment = Assignment(task_id=task.id, user_id=user.id if user else None, email=email, status=status)
        db.session.add(assignment)
        db.session.commit()
        return assignment

    def test_group_view_access_and_public_content(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com")
            outsider = self.create_user("outsider@example.com")
            project = self.create_project(owner)
            group = Group(project_id=project.id, name="Milestones")
            db.session.add(group)
            task = self.create_task(project, "Ship release", status="complete")
            task.group_id = group.id
            task.description = "Private discussion details"
            self.create_task(project, "Unrelated task")
            group_id, owner_id, outsider_id = group.id, owner.id, outsider.id
        view = f"/view/group/{group_id}"
        api = f"/api/groups/{group_id}"
        guest = self.app.test_client()
        self.login(self.client, owner_id)
        self.assertEqual(self.client.get(view).status_code, 404)
        self.assertEqual(self.client.patch(api, json={"view_access": "private"}).status_code, 200)
        self.assertEqual(self.client.get(view).status_code, 200)
        self.assertEqual(guest.get(view).status_code, 404)
        self.login(self.client, outsider_id)
        self.assertEqual(self.client.get(view).status_code, 404)
        self.assertEqual(self.client.patch(api, json={"view_access": "public"}).status_code, 403)
        self.login(self.client, owner_id)
        def publish():
            response = self.client.patch(api, json={"view_access": "public"})
            self.assertEqual(response.status_code, 200)
            return response.get_json()["view_url"]

        magic_link = publish()
        self.assertRegex(magic_link, r"^/view/shared/[A-Za-z0-9_-]{43}$")
        self.assertEqual(self.client.get(api).get_json()["view_url"], magic_link)
        self.assertEqual(publish(), magic_link)
        self.assertEqual(guest.get(view).status_code, 404)
        self.assertEqual(guest.get(magic_link + "x").status_code, 404)
        page = guest.get(magic_link)
        self.assertEqual(page.status_code, 200)
        for published in (b"Milestones", b"Ship release", b"Complete"):
            self.assertIn(published, page.data)
        for private in (b"Private discussion details", b"Unrelated task", b"owner@example.com"):
            self.assertNotIn(private, page.data)
        self.assertTrue(page.cache_control.no_store)
        self.assertEqual(guest.post(magic_link).status_code, 405)
        for revoked_state in ("private", "off"):
            self.assertEqual(self.client.patch(api, json={"view_access": revoked_state}).status_code, 200)
            self.assertEqual(guest.get(magic_link).status_code, 404)
            new_link = publish()
            self.assertNotEqual(new_link, magic_link)
            self.assertEqual(guest.get(magic_link).status_code, 404)
            self.assertEqual(guest.get(new_link).status_code, 200)
            magic_link = new_link

    def test_meeting_schedule_shows_dates_descriptions_and_assignees(self):
        with self.app.app_context():
            owner = self.create_user("casey@example.com", "Casey Lee")
            owner.avatar_url = "/uploads/avatars/casey.png"
            project = self.create_project(owner)
            group = Group(project_id=project.id, name="Lab meetings")
            db.session.add(group)
            undated = self.create_task(project, "Future discussion")
            undated.group_id = group.id
            meeting = self.create_task(project, "Lab update", due_at=datetime(2027, 1, 15))
            meeting.group_id = group.id
            meeting.description_format = "markdown"
            meeting.description = "**Progress** report"
            self.add_assignment(meeting, user=owner)
            self.add_assignment(meeting, email="guest@example.com")
            self.add_assignment(meeting, email="declined@example.com", status="denied")
            owner_id, group_id = owner.id, group.id
        self.login(self.client, owner_id)
        api = f"/api/groups/{group_id}"
        view = self.client.patch(api, json={"view_access": "public"}).get_json()["view_url"]
        guest = self.app.test_client()
        self.assertNotIn(b"Progress", guest.get(view).data)
        self.assertEqual(self.client.patch(api, json={"view_layout": "unknown"}).status_code, 400)
        self.assertEqual(self.client.patch(api, json={"view_layout": "meeting_schedule"}).get_json()["view_url"], view)
        self.assertEqual(self.client.get(api).get_json()["view_layout"], "meeting_schedule")
        page = guest.get(view)
        for visible in (b"Jan 15, 2027", b"<strong>Progress</strong>", b"Casey Lee", b"/uploads/avatars/casey.png",
                        b"guest", b"Unscheduled", b"Unassigned"):
            self.assertIn(visible, page.data)
        self.assertLess(page.data.index(b"Lab update"), page.data.index(b"Future discussion"))
        self.assertNotIn(b"@example.com", page.data)
        self.assertNotIn(b"declined", page.data)

    def test_meeting_schedule_shows_assignment_sources_and_marks_local_dates(self):
        with self.app.app_context():
            owner = self.create_user("chair@example.com", "Meeting Chair")
            member = self.create_user("member@example.com", "Inherited Member")
            project = self.create_project(owner, name="Seminar")
            team = self.create_project(owner, name="Current Students", is_team=True, direct_peer=member)
            team.team_icon = "graduation-cap"
            group = Group(project_id=project.id, name="Talks", view_access="private", view_layout="meeting_schedule")
            db.session.add(group)
            db.session.flush()
            now = datetime.now(ZoneInfo(owner.timezone)).replace(tzinfo=None)
            for offset in (-1, 0, 1):
                task = self.create_task(project, f"Talk {offset}", due_at=now + timedelta(days=offset))
                task.group_id = group.id
                if offset == 0:
                    task.assign_group_members = True
                    task.assigned_teams.append(team)
                    self.add_assignment(task, user=owner)
                    db.session.add(Assignment(task_id=task.id, user_id=member.id, is_direct=False))
            db.session.commit()
            group_id, owner_id = group.id, owner.id
        self.login(self.client, owner_id)
        page = self.client.get(f"/view/group/{group_id}").get_data(as_text=True)
        rows = dict(re.findall(r'<tr class="meeting-(\w+)">(.*?)</tr>', page, re.S))
        self.assertIn("Talk -1", rows["past"])
        self.assertIn("Talk 1", rows["future"])
        for text in ('aria-current="date"', 'Today', 'Talk 0', 'fa-users', '>Project<',
                     'Current Students', 'fa-graduation-cap', 'Meeting Chair'):
            self.assertIn(text, rows["today"])
        self.assertNotIn("Inherited Member", page)

    def test_mention_search_limits_results_within_the_discussion(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com")
            member = self.create_user("zebra@example.com", "Zebra")
            outsider = self.create_user("outsider@example.com")
            project = self.create_project(owner, direct_peer=member)
            task = self.create_task(project, "Unassigned", creator=owner)
            db.session.add_all(User(email=f"early{i}@example.com", display_name=f"A{i}") for i in range(105))
            db.session.add(UserEmail(user_id=member.id, email="secondary@example.com"))
            db.session.commit()
            owner_id, member_id, outsider_id, task_id = owner.id, member.id, outsider.id, task.id
        url = f"/api/users?entity_type=task&entity_id={task_id}"
        self.login(self.client, owner_id)
        for query in ("", "example", "secondary"):
            result = self.client.get(url + "&q=" + query)
            self.assertEqual([u["id"] for u in result.get_json()["results"]], [member_id])
        self.login(self.client, outsider_id)
        self.assertEqual(self.client.get(url).status_code, 403)

    def test_task_comment_push_names_the_author_for_participants_and_mentions(self):
        with self.app.app_context():
            author = self.create_user("author@example.com", "Abhijith")
            recipient = self.create_user("recipient@example.com")
            mentioned = self.create_user("mentioned@example.com")
            project = self.create_project(author, direct_peer=mentioned)
            db.session.add(ProjectMember(project_id=project.id, user_id=recipient.id))
            task = self.create_task(project, "Review", creator=author)
            self.add_assignment(task, user=recipient)
            guest = CollaboratorProfile(email="guest@example.com", display_name="Priya", access_token="guest-token")
            db.session.add(guest)
            self.add_assignment(task, email=guest.email)
            task_id, author_id, recipient_id, mentioned_id = task.id, author.id, recipient.id, mentioned.id

        self.login(self.client, author_id)
        with patch("app.realtime.send_web_push_notification") as send:
            response = self.client.post(f"/api/tasks/{task_id}/comments", json={"body": "Hello @{mentioned@example.com}"})
            self.assertEqual(response.status_code, 201)
            self.assertCountEqual(
                [(call.kwargs["user_id"], call.kwargs["payload"]["title"]) for call in send.call_args_list],
                [(recipient_id, "Abhijith commented"), (mentioned_id, "Abhijith commented")],
            )

            send.reset_mock()
            response = self.app.test_client().post(f"/collaborators/guest-token/tasks/{task_id}/comments", json={"body": "Thanks"})
            self.assertEqual(response.status_code, 201)
            self.assertCountEqual(
                [(call.kwargs["user_id"], call.kwargs["payload"]["title"]) for call in send.call_args_list],
                [(author_id, "Priya commented"), (recipient_id, "Priya commented")],
            )

    def test_chat_figures_follow_discussion_access_and_comment_lifetime(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com")
            other = self.create_user("other@example.com")
            project = self.create_project(owner)
            group = Group(project_id=project.id, name="Group")
            guest = CollaboratorProfile(email="guest@example.com", access_token="guest-token")
            db.session.add_all([group, guest])
            task = self.create_task(project, "Task", creator=owner)
            self.add_assignment(task, email=guest.email)
            owner_id, other_id = owner.id, other.id
            portal = f"/collaborators/guest-token/tasks/{task.id}/comments"
            discussions = [f"/api/tasks/{task.id}/comments", f"/api/projects/{project.id}/comments",
                           f"/api/groups/{group.id}/comments", portal]

        image = BytesIO()
        Image.new("RGB", (2000, 400), "white").save(image, "PNG")
        outsider = self.app.test_client()
        self.login(outsider, other_id)
        self.login(self.client, owner_id)
        for discussion in discussions:
            with self.subTest(discussion=discussion):
                response = self.client.post(discussion, data={"figure": [(BytesIO(image.getvalue()), "plot.png"), (BytesIO(image.getvalue()), "plot2.png")]})
                self.assertEqual(response.status_code, 201, response.data)
                comment = response.get_json()["comment"]
                self.assertEqual(comment["figure_count"], 2)
                figure_url = f"{discussion}/{comment['id']}/figure"
                self.assertEqual(self.client.get(figure_url + "/1").mimetype, "image/webp")
                self.assertEqual(self.client.get(figure_url + "/2").status_code, 404)
                response = self.client.get(figure_url)
                self.assertEqual(response.mimetype, "image/webp")
                self.assertEqual(Image.open(BytesIO(response.data)).size, (1600, 320))
                if discussion == portal:
                    self.assertEqual(outsider.get(figure_url.replace("guest-token", "invalid")).status_code, 403)
                else:
                    self.assertEqual(outsider.get(figure_url).status_code, 403)
                    self.assertEqual(self.client.delete(f"{discussion}/{comment['id']}").status_code, 200)
                    self.assertEqual(self.client.get(figure_url).status_code, 404)
        response = self.client.post(discussions[0], data={"figure": (BytesIO(b"invalid data"), "plot.png")})
        self.assertEqual(response.status_code, 400)

    def test_delete_division_detaches_legacy_project_and_preserves_tasks(self):
        with self.app.app_context():
            owner = self.create_user("division-owner@example.com")
            division = Division(owner_id=owner.id, name="Old division")
            db.session.add(division)
            project = self.create_project(owner)
            project.division_id = division.id
            pref = ProjectSidebarPreference(user_id=owner.id, project_id=project.id, division_id=division.id)
            db.session.add(pref)
            task = self.create_task(project, "Keep this task")
            owner_id, division_id, project_id, task_id, pref_id = owner.id, division.id, project.id, task.id, pref.id
        self.login(self.client, owner_id)
        self.assertEqual(self.client.delete(f"/api/divisions/{division_id}").status_code, 200)
        with self.app.app_context():
            self.assertIsNone(db.session.get(Division, division_id))
            self.assertIsNone(db.session.get(Project, project_id).division_id)
            self.assertIsNone(db.session.get(ProjectSidebarPreference, pref_id).division_id)
            self.assertEqual(db.session.get(Task, task_id).project_id, project_id)

    def test_assignment_count_auto_mode_and_manual_override(self):
        with self.app.app_context():
            owner = self.create_user("auto-owner@example.com")
            member = self.create_user("auto-member@example.com")
            project = self.create_project(owner, direct_peer=member)
            task = self.create_task(project, "Auto mode", creator=owner)
            task_id, owner_id = task.id, owner.id
        self.login(self.client, owner_id)
        def assign(email):
            response = self.client.post("/api/assignments", json={
                "target_type": "task", "target_id": task_id, "email": email,
            })
            self.assertIn(response.status_code, (200, 201))
        def mode():
            return self.client.get(f"/api/tasks/{task_id}").json["status_mode"]
        assign("auto-owner@example.com")
        self.assertEqual(mode(), "single")
        assign("auto-owner@example.com")
        self.assertEqual(mode(), "single")
        assign("auto-member@example.com")
        self.assertEqual(mode(), "multi")
        self.assertEqual(self.client.patch(f"/api/tasks/{task_id}", json={"status_mode": "single"}).status_code, 200)
        assign("external@example.com")
        self.assertEqual(mode(), "single")
        self.assertEqual(self.client.post(f"/api/tasks/{task_id}/assign_all").status_code, 200)
        self.assertEqual(mode(), "single")

    def test_bulk_assignment_auto_mode_preserves_explicit_modes(self):
        with self.app.app_context():
            owner = self.create_user("bulk-owner@example.com")
            member = self.create_user("bulk-member@example.com")
            project = self.create_project(owner, direct_peer=member)
            project_id, owner_id = project.id, owner.id
        self.login(self.client, owner_id)
        for selected in (None, "single", "percent", "poll", "legacy-single"):
            with self.subTest(mode=selected):
                task_id = self.client.post("/api/tasks", json={"project_id": project_id, "title": "Bulk " + str(selected)}).json["id"]
                if selected == "poll":
                    payload = {"task_type": "poll", "poll": {"question": "Which?", "options": [{"id": "a", "label": "A"}]}}
                elif selected == "legacy-single":
                    payload = {"per_user_status_enabled": False}
                else:
                    payload = {"status_mode": selected} if selected else None
                if payload:
                    self.assertEqual(self.client.patch(f"/api/tasks/{task_id}", json=payload).status_code, 200)
                self.assertEqual(self.client.post(f"/api/tasks/{task_id}/assign_all").status_code, 200)
                fresh = self.client.get(f"/api/tasks/{task_id}").json
                self.assertEqual(fresh["status_meta"]["mode"], "single" if selected == "legacy-single" else selected or "multi")
                self.assertEqual(len(fresh["assignments"]), 2)

    def test_multi_status_observer_uses_aggregate_but_assignees_keep_personal_status(self):
        from app.task_status import effective_task_status_for_user
        with self.app.app_context():
            owner = self.create_user("observer@example.com")
            member = self.create_user("assignee@example.com")
            project = self.create_project(owner, direct_peer=member)
            task = self.create_task(project, "Completed multi task", creator=owner)
            task.status_mode = "multi"
            task.per_user_status_enabled = True
            self.add_assignment(task, user=member)
            status = TaskUserStatus(task_id=task.id, user_id=member.id, status="complete")
            db.session.add(status)
            db.session.commit()
            self.assertEqual(effective_task_status_for_user(task, viewer_user_id=owner.id), "complete")
            status.status = "critical"
            db.session.commit()
            self.assertEqual(effective_task_status_for_user(task, viewer_user_id=owner.id), "critical")
            status.status = "complete"
            self.add_assignment(task, user=owner)
            db.session.commit()
            self.assertEqual(effective_task_status_for_user(task, viewer_user_id=owner.id), "open")
            self.assertEqual(effective_task_status_for_user(task, viewer_user_id=member.id), "complete")

    def test_dashboard_routes_render_dashboard_view(self):
        with self.app.app_context():
            user = self.create_user("owner@example.com", "Owner")
            user_id = sqlalchemy_inspect(user).identity[0]

        self.login(self.client, user_id)

        root_response = self.client.get("/")
        dashboard_response = self.client.get("/dashboard")

        self.assertEqual(root_response.status_code, 200)
        self.assertEqual(dashboard_response.status_code, 200)
        self.assertIn('data-dashboard-current-view="dashboard"', root_response.get_data(as_text=True))
        self.assertIn('data-dashboard-current-view="dashboard"', dashboard_response.get_data(as_text=True))

    def test_problem_task_modes_persist_and_assigning_clears_no_assignee(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            owner_id = owner.id
            project = self.create_project(owner, "Task modes")
            project_id = project.id

        self.login(self.client, owner_id)
        create_response = self.client.post(
            "/api/tasks",
            json={
                "project_id": project_id,
                "title": "External deadline",
                "due_mode": "urgent",
                "assignee_mode": "none",
            },
        )

        self.assertEqual(create_response.status_code, 201)
        created = create_response.get_json()["task"]
        task_id = created["id"]
        self.assertEqual(created["creator_user_id"], owner_id)
        self.assertEqual(created["due_mode"], "urgent")
        self.assertEqual(created["assignee_mode"], "none")
        self.assertIsNone(created["due_at"])

        bootstrap = self.client.get("/api/dashboard-bootstrap").get_json()["dashboard"]
        bootstrap_task = bootstrap["entities"]["tasks"][str(task_id)]
        self.assertEqual(bootstrap_task["due_mode"], "urgent")
        self.assertEqual(bootstrap_task["assignee_mode"], "none")

        low_priority_response = self.client.patch(
            f"/api/tasks/{task_id}",
            json={"due_mode": "low_priority"},
        )
        self.assertEqual(low_priority_response.status_code, 200)
        self.assertEqual(low_priority_response.get_json()["due_mode"], "low_priority")
        self.assertEqual(low_priority_response.get_json()["assignee_mode"], "none")

        assignment_response = self.client.post(
            "/api/assignments",
            json={
                "target_type": "task",
                "target_id": task_id,
                "email": "owner@example.com",
            },
        )
        self.assertEqual(assignment_response.status_code, 201)
        task_response = self.client.get(f"/api/tasks/{task_id}")
        self.assertEqual(task_response.status_code, 200)
        self.assertEqual(task_response.get_json()["assignee_mode"], "default")

    def test_problems_route_renders_problem_view(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            owner_id = owner.id

        self.login(self.client, owner_id)
        response = self.client.get("/problems")

        self.assertEqual(response.status_code, 200)
        self.assertIn('data-dashboard-current-view="problems"', response.get_data(as_text=True))
        self.assertIn('data-problems-list', response.get_data(as_text=True))

    def test_dashboard_uses_cached_stylesheets_and_gzip(self):
        with self.app.app_context():
            user = self.create_user("owner@example.com", "Owner")
            user_id = sqlalchemy_inspect(user).identity[0]

        self.login(self.client, user_id)
        response = self.client.get("/dashboard", headers={"Accept-Encoding": "gzip"})

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers.get("Content-Encoding"), "gzip")
        self.assertIn("Accept-Encoding", response.headers.get("Vary", ""))
        html = gzip.decompress(response.get_data()).decode("utf-8")
        self.assertIn("/static/base.css?v=", html)
        self.assertIn("/static/dashboard.css?v=", html)

    def test_dashboard_changes_omits_full_entity_store(self):
        with self.app.app_context():
            user = self.create_user("owner@example.com", "Owner")
            user_id = sqlalchemy_inspect(user).identity[0]
            project = self.create_project(user, "Delta")
            self.create_task(project, "Delta task", creator=user)

        self.login(self.client, user_id)
        bootstrap_response = self.client.get("/api/dashboard-bootstrap")
        cursor = bootstrap_response.get_json()["dashboard"]["meta"]["cursor"]
        changes_response = self.client.get(
            "/api/dashboard-changes",
            query_string={"cursor": cursor},
        )

        self.assertEqual(changes_response.status_code, 200)
        dashboard = changes_response.get_json()["dashboard"]
        self.assertNotIn("entities", dashboard)
        self.assertIn("changes", dashboard)

    def test_slow_notification_provider_does_not_block_health(self):
        from app import notification_emailer

        sending = Event()
        finished = Event()
        release = Event()
        worker_threads = []
        real_thread = notification_emailer.Thread

        def delayed_delivery(**_kwargs):
            sending.set()
            release.wait(5)

        def start_once_thread(*, target, **kwargs):
            def run():
                try:
                    target()
                except SystemExit:
                    pass
                finally:
                    finished.set()

            thread = real_thread(target=run, **kwargs)
            worker_threads.append(thread)
            return thread

        def stop_after_delivery(_interval):
            raise SystemExit

        with (
            patch.object(notification_emailer, "_worker_started", False),
            patch.object(notification_emailer, "Thread", side_effect=start_once_thread),
            patch.object(notification_emailer, "sleep", side_effect=stop_after_delivery),
            patch.object(notification_emailer, "deliver_due_notification_emails", side_effect=delayed_delivery),
        ):
            try:
                notification_emailer.start_notification_email_worker(self.app)
                self.assertTrue(sending.wait(2))
                self.assertEqual(self.client.get("/health").status_code, 200)
                self.assertFalse(finished.is_set())
            finally:
                release.set()
                for thread in worker_threads:
                    thread.join(timeout=2)
            self.assertTrue(finished.is_set())

    def test_dashboard_delta_only_serializes_changed_tasks(self):
        from app import dashboard_state

        with self.app.app_context():
            user = self.create_user("owner@example.com")
            project = self.create_project(user)
            self.create_task(project, "Unchanged", creator=user)
            edited = self.create_task(project, "Edited", creator=user)
            user_id, task_id = user.id, edited.id
        self.login(self.client, user_id)
        cursor = self.client.get("/api/dashboard-bootstrap").json["dashboard"]["meta"]["cursor"]
        self.assertEqual(self.client.patch(f"/api/tasks/{task_id}", json={
            "due_mode": "date", "due_at": "2028-01-01",
        }).status_code, 200)
        with patch.object(dashboard_state, "_serialize_task", wraps=dashboard_state._serialize_task) as serialize:
            response = self.client.get("/api/dashboard-changes", query_string={"cursor": cursor})
        self.assertEqual(response.status_code, 200)
        dashboard = response.json["dashboard"]
        self.assertEqual(serialize.call_count, 1)
        self.assertEqual([task["id"] for task in dashboard["changes"]["upserts"]["tasks"]], [task_id])
        self.assertEqual(len(dashboard["views"]["todo"]["task_ids"]), 2)

    def test_task_batch_sends_each_viewer_only_their_project_tasks(self):
        from app.realtime import emit_tasks_updated

        with self.app.app_context():
            first_user = self.create_user("first@example.com")
            second_user = self.create_user("second@example.com")
            first_project = self.create_project(first_user)
            second_project = self.create_project(second_user)
            first_task = self.create_task(first_project, "First", creator=first_user)
            second_task = self.create_task(second_project, "Second", creator=second_user)
            user_ids = [first_user.id, second_user.id]
            task_ids = [first_task.id, second_task.id]

        clients = []
        try:
            for user_id in user_ids:
                http = self.app.test_client()
                self.login(http, user_id)
                clients.append(socketio.test_client(self.app, flask_test_client=http))
            with self.app.app_context():
                emit_tasks_updated([db.session.get(Task, task_id) for task_id in task_ids])
            for client, task_id in zip(clients, task_ids):
                batches = [event for event in client.get_received() if event["name"] == "tasks_updated"]
                self.assertEqual(len(batches), 1)
                self.assertEqual([task["id"] for task in batches[0]["args"][0]["tasks"]], [task_id])
        finally:
            for client in clients:
                client.disconnect()

    def test_poll_incomplete_assignees_follow_results_visibility(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            member = self.create_user("member@example.com", "Member")
            project = self.create_project(owner, "Poll policy")
            task = self.create_task(project, "Private poll", creator=owner)
            self.add_assignment(task, user=owner)
            self.add_assignment(task, user=member)
            task.info = normalize_info_payload(
                {
                    "meta": {
                        "task_type": "poll",
                        "poll": {
                            "question": "Choose one",
                            "results_visibility": "creator",
                            "options": [{"id": "option-a", "label": "Option A"}],
                            "responses": [
                                {
                                    "user_id": member.id,
                                    "email": member.email,
                                    "option_ids": ["option-a"],
                                }
                            ],
                        },
                    }
                }
            )
            db.session.add(task)
            db.session.commit()

            owner_meta = task_status_meta(task, viewer_user_id=owner.id)
            member_meta = task_status_meta(task, viewer_user_id=member.id)

            self.assertTrue(owner_meta["poll_results_visible"])
            self.assertEqual(
                [row["display_name"] for row in owner_meta["poll_incomplete_assignees"]],
                ["Owner"],
            )
            self.assertFalse(member_meta["poll_results_visible"])
            self.assertEqual(member_meta["poll_incomplete_assignees"], [])

            info = load_info_payload(task.info, task.link)
            info["meta"]["poll"]["results_visibility"] = "everyone"
            task.info = normalize_info_payload(info, task.link)
            db.session.add(task)
            db.session.commit()
            member_meta = task_status_meta(task, viewer_user_id=member.id)

            self.assertTrue(member_meta["poll_results_visible"])
            self.assertEqual(
                [row["display_name"] for row in member_meta["poll_incomplete_assignees"]],
                ["Owner"],
            )

    def test_task_api_hides_raw_poll_answers_from_other_members(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            member = self.create_user("member@example.com", "Member")
            project = self.create_project(owner, "Poll policy")
            db.session.add(ProjectMember(project_id=project.id, user_id=member.id))
            task = self.create_task(project, "Private poll", creator=owner)
            self.add_assignment(task, user=owner)
            task.info = normalize_info_payload({"meta": {"task_type": "poll", "poll": {
                "results_visibility": "creator",
                "options": [{"id": "option-a", "label": "Option A"}],
                "responses": [{"user_id": owner.id, "email": owner.email, "option_ids": ["option-a"]}],
            }}})
            db.session.commit()
            owner_id, member_id, url = owner.id, member.id, f"/api/tasks/{task.id}"
        self.login(self.client, owner_id)
        self.assertEqual(len(self.client.get(url).json["info"]["meta"]["poll"]["responses"]), 1)
        member_client = self.app.test_client()
        self.login(member_client, member_id)
        self.assertNotIn("responses", member_client.get(url).json["info"]["meta"]["poll"])

    def test_following_and_unfollowing_a_task(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            task = self.create_task(self.create_project(owner, "Followed"), "Watch me", creator=owner)
            owner_id, task_id = owner.id, task.id
        self.login(self.client, owner_id)
        with patch("app.routes.emit_tasks_updated") as emitted:
            response = self.client.post(f"/api/tasks/{task_id}/followers", json={"user_id": owner_id})
            self.assertEqual(response.status_code, 201)
            self.assertEqual(self.client.delete(f"/api/task-followers/{response.json['id']}").status_code, 200)
        self.assertEqual(emitted.call_count, 2)

    def test_copy_group_to_other_projects_copies_tasks_and_internal_prerequisites(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            peer = self.create_user("peer@example.com", "Peer")
            owner_id = sqlalchemy_inspect(owner).identity[0]
            source_project = self.create_project(owner, "Source")
            target_project = self.create_project(owner, "Target")
            direct_project = self.create_project(owner, "Direct", is_direct=True, direct_peer=peer)
            source_group = Group(
                project_id=source_project.id,
                name="Launch",
                position=1,
                color="#4cc9f0",
                info=normalize_info_payload({"html": "<p>group notes</p>", "attachments": []}),
                link="https://example.com/group",
                description="Group description",
                description_format="markdown",
            )
            db.session.add(source_group)
            db.session.flush()
            first = Task(
                project_id=source_project.id,
                group_id=source_group.id,
                creator_user_id=owner.id,
                title="First",
                position=1,
                status="open",
                status_mode="single",
                info=normalize_info_payload({"html": "<p>first</p>", "attachments": []}),
            )
            second = Task(
                project_id=source_project.id,
                group_id=source_group.id,
                creator_user_id=owner.id,
                title="Second",
                position=2,
                status="complete",
                status_mode="single",
                info=normalize_info_payload({"html": "<p>second</p>", "attachments": []}),
            )
            db.session.add_all([first, second])
            db.session.flush()
            db.session.add(TaskPrerequisite(task_id=second.id, prerequisite_task_id=first.id))
            db.session.commit()
            source_group_id = source_group.id
            target_project_id = target_project.id
            direct_project_id = direct_project.id

        self.login(self.client, owner_id)
        response = self.client.post(
            f"/api/groups/{source_group_id}/copy",
            json={"project_ids": [target_project_id, direct_project_id]},
        )
        self.assertEqual(response.status_code, 201)
        payload = response.get_json()
        self.assertEqual(len(payload["groups"]), 2)
        self.assertEqual({row["project_id"] for row in payload["groups"]}, {target_project_id, direct_project_id})

        with self.app.app_context():
            for project_id in (target_project_id, direct_project_id):
                copied_group = Group.query.filter_by(project_id=project_id, name="Launch").one()
                self.assertEqual(copied_group.color, "#4cc9f0")
                self.assertEqual(copied_group.link, "https://example.com/group")
                copied_tasks = Task.query.filter_by(group_id=copied_group.id).order_by(Task.position.asc()).all()
                self.assertEqual([task.title for task in copied_tasks], ["First", "Second"])
                self.assertTrue(all(task.project_id == project_id for task in copied_tasks))
                copied_prerequisite = TaskPrerequisite.query.filter_by(task_id=copied_tasks[1].id).one()
                self.assertEqual(copied_prerequisite.prerequisite_task_id, copied_tasks[0].id)

    def test_project_gantt_ranges_persist_in_project_payloads(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            owner_id = sqlalchemy_inspect(owner).identity[0]
            project = self.create_project(owner, "Planning")
            project.start_date = datetime(2026, 1, 1).date()
            project.end_date = datetime(2026, 3, 31).date()
            db.session.commit()
            project_id = sqlalchemy_inspect(project).identity[0]

        self.login(self.client, owner_id)
        ranges = [
            {
                "id": "range-alpha",
                "label": "Conference travel",
                "start": "2026-02-03",
                "end": "2026-02-10",
                "color": "#4cc9f0",
            }
        ]

        patch_response = self.client.patch(f"/api/projects/{project_id}", json={"gantt_ranges": ranges})
        self.assertEqual(patch_response.status_code, 200)
        self.assertEqual(patch_response.get_json()["gantt_ranges"], ranges)

        project_response = self.client.get(f"/api/projects/{project_id}")
        self.assertEqual(project_response.status_code, 200)
        self.assertEqual(project_response.get_json()["gantt_ranges"], ranges)

        snapshot_response = self.client.get(f"/api/projects/{project_id}/tree_snapshot")
        self.assertEqual(snapshot_response.status_code, 200)
        self.assertEqual(snapshot_response.get_json()["project"]["gantt_ranges"], ranges)

    def test_tree_snapshot_query_count_stays_bounded_as_tasks_grow(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            owner_id = sqlalchemy_inspect(owner).identity[0]
            project = self.create_project(owner, "Large project")
            tasks = [
                Task(
                    project_id=project.id,
                    creator_user_id=owner.id,
                    title=f"Task {index}",
                    position=index,
                    status="open",
                )
                for index in range(40)
            ]
            db.session.add_all(tasks)
            db.session.flush()
            db.session.add_all([
                Assignment(task_id=task.id, user_id=owner.id, status="assigned")
                for task in tasks
            ])
            db.session.commit()
            project_id = project.id
            engine = db.engine

        self.login(self.client, owner_id)
        statements = []

        def record_statement(_connection, _cursor, statement, _parameters, _context, _executemany):
            statements.append(statement)

        event.listen(engine, "before_cursor_execute", record_statement)
        try:
            response = self.client.get(f"/api/projects/{project_id}/tree_snapshot")
        finally:
            event.remove(engine, "before_cursor_execute", record_statement)

        self.assertEqual(response.status_code, 200)
        payload = response.get_json()
        task_count = len(payload["ungrouped_tasks"]) + sum(
            len(group["tasks"])
            for group in payload["groups"]
        )
        self.assertEqual(task_count, 40)
        self.assertLessEqual(
            len(statements),
            30,
            f"Tree snapshot issued {len(statements)} SQL statements for 40 tasks",
        )

    def test_favicon_cache_miss_returns_while_discovery_runs_in_background(self):
        target = f"https://favicon-perf-{perf_counter_ns()}.invalid/example"
        worker_started = Event()
        release_worker = Event()

        def slow_cache(_app, _target):
            worker_started.set()
            release_worker.wait(timeout=2)
            return False

        try:
            with patch("app.favicon_cache.cache_favicon_for_link", side_effect=slow_cache):
                with self.app.test_request_context("/link-favicon"):
                    started_at = perf_counter()
                    response = favicon_cache.favicon_response_for_link(self.app, target)
                    elapsed = perf_counter() - started_at

                self.assertEqual(response.headers.get("X-Termin-Favicon-Pending"), "1")
                self.assertLess(elapsed, 0.1)
                self.assertTrue(worker_started.wait(timeout=1))
                response.close()
        finally:
            release_worker.set()

    def test_automatic_github_sync_is_scheduled_without_blocking_request(self):
        with self.app.app_context():
            owner = self.create_user("github-owner@example.com", "GitHub Owner")
            owner_id = sqlalchemy_inspect(owner).identity[0]
            db.session.add(ExternalIdentity(
                user_id=owner_id,
                provider="github",
                provider_user_id="github-owner",
                access_token="test-token",
            ))
            db.session.commit()

        self.login(self.client, owner_id)
        with patch("app.routes.schedule_github_sync_for_user", return_value=True) as schedule_sync:
            started_at = perf_counter()
            response = self.client.post("/api/github/sync")
            elapsed = perf_counter() - started_at

        self.assertEqual(response.status_code, 202)
        self.assertEqual(response.get_json(), {"ok": True, "scheduled": True})
        self.assertLess(elapsed, 0.1)
        schedule_sync.assert_called_once()

    def test_canvas_group_import_and_refresh_reconcile_assignments(self):
        source_url = "https://canvas.example.edu/courses/129714/assignments"
        with self.app.app_context():
            owner = self.create_user("canvas-owner@example.com", "Canvas Owner")
            owner_id = sqlalchemy_inspect(owner).identity[0]
            project = self.create_project(owner, "Coursework")
            project_id = project.id

        initial_course = CanvasCourse(
            source_url=source_url,
            name="Advanced Flight Structures (Fall 2026)",
            course_id="129714",
            assignments=(
                CanvasAssignment(
                    assignment_id="2850948",
                    title="Problem Set 1",
                    description='<p>Read the <a href="https://example.edu/brief.pdf">brief</a>.</p>',
                    due_at=datetime(2026, 9, 2, 16, 0),
                    html_url="https://canvas.example.edu/courses/129714/assignments/2850948",
                    links=(
                        "https://canvas.example.edu/courses/129714/assignments/2850948",
                        "https://example.edu/brief.pdf",
                    ),
                    position=1,
                    assignment_group_id="622939",
                    assignment_group_name="Problem Sets",
                    points_possible=100.0,
                    unlock_at="2026-08-24T05:00:00Z",
                    start_at=datetime(2026, 8, 24, 0, 0),
                    submission_types=("on_paper",),
                ),
            ),
        )
        self.login(self.client, owner_id)
        with patch("app.routes.fetch_canvas_course", return_value=initial_course):
            response = self.client.post(
                f"/api/projects/{project_id}/canvas-groups",
                json={"url": source_url},
            )

        self.assertEqual(response.status_code, 201)
        payload = response.get_json()
        self.assertEqual(payload["group"]["specialty_type"], "canvas")
        self.assertEqual(payload["group"]["canvas"]["source_url"], source_url)
        self.assertEqual(payload["sync"], {"created": 1, "updated": 0, "removed": 0, "total": 1})
        created_task = payload["tasks"][0]
        self.assertTrue(created_task["locked"])
        self.assertEqual(created_task["assignee_mode"], "none")
        self.assertEqual(created_task["due_mode"], "date")
        self.assertEqual(created_task["due_at"], "2026-09-02T16:00:00")
        self.assertEqual(created_task["description_format"], "html")
        self.assertEqual(created_task["start_date"], "2026-08-24")
        self.assertEqual(created_task["info"]["meta"]["canvas"]["assignment_id"], "2850948")
        self.assertEqual(created_task["info"]["meta"]["canvas"]["canvas_task_key"], "2850948")
        self.assertEqual(
            created_task["info"]["links"],
            [
                "https://canvas.example.edu/courses/129714/assignments/2850948",
                "https://example.edu/brief.pdf",
            ],
        )

        group_id = payload["group"]["id"]
        original_task_id = created_task["id"]
        manual_task_response = self.client.post(
            "/api/tasks",
            json={"project_id": project_id, "group_id": group_id, "title": "Manual task"},
        )
        self.assertEqual(manual_task_response.status_code, 409)
        for task_update in (
            {"locked": False},
            {"description": "Locally edited description"},
            {"links": ["https://example.edu/replacement"]},
        ):
            update_response = self.client.patch(f"/api/tasks/{original_task_id}", json=task_update)
            self.assertEqual(update_response.status_code, 423)
            self.assertEqual(update_response.get_json()["error"], "Canvas tasks are managed by Canvas")
        with self.app.app_context():
            db.session.add(TaskFollower(task_id=original_task_id, user_id=owner_id))
            db.session.add(TaskComment(task_id=original_task_id, user_id=owner_id, body="Remember this assignment"))
            db.session.commit()
        refreshed_course = CanvasCourse(
            source_url=source_url,
            name=initial_course.name,
            course_id="129714",
            assignments=(
                CanvasAssignment(
                    assignment_id="2850950",
                    title="Problem Set 2",
                    description="<p>Second assignment.</p>",
                    due_at=None,
                    html_url="https://canvas.example.edu/courses/129714/assignments/2850950",
                    links=("https://canvas.example.edu/courses/129714/assignments/2850950",),
                    position=1,
                ),
            ),
        )
        with patch("app.canvas_sync.fetch_canvas_course", return_value=refreshed_course):
            refresh_response = self.client.post(f"/api/groups/{group_id}/canvas/refresh")

        self.assertEqual(refresh_response.status_code, 200)
        refresh_payload = refresh_response.get_json()
        self.assertEqual(refresh_payload["sync"], {"created": 1, "updated": 0, "removed": 1, "total": 1})
        self.assertEqual(refresh_payload["removed_task_ids"], [original_task_id])
        with self.app.app_context():
            tasks = Task.query.filter_by(group_id=group_id).all()
            self.assertEqual([(task.title, task.locked) for task in tasks], [("Problem Set 2", True)])
            self.assertEqual(CanvasAssignmentLink.query.filter_by(group_id=group_id).count(), 1)
            self.assertEqual(Assignment.query.filter_by(task_id=tasks[0].id).count(), 0)
            self.assertEqual(TaskFollower.query.filter_by(task_id=original_task_id).count(), 0)
            self.assertEqual(TaskComment.query.filter_by(task_id=original_task_id).count(), 0)
            self.assertEqual(load_info_payload(tasks[0].info, tasks[0].link)["meta"]["assignee_mode"], "none")

    def test_google_drive_comments_sync_assignments_resolution_and_deletion(self):
        with self.app.app_context():
            owner = self.create_user("drive-owner@example.com", "Drive Owner")
            assignee = self.create_user("drive-assignee-primary@example.com", "Drive Assignee")
            alternate_assignee_email = "drive-assignee@alternate.example.com"
            db.session.add(ExternalIdentity(
                user_id=assignee.id,
                provider="google",
                provider_user_id="alternate-google-account",
                email=alternate_assignee_email,
            ))
            project = self.create_project(owner, "Drive Project")
            group = Group(project_id=project.id, name="Draft", specialty_type="google_drive")
            db.session.add(group)
            db.session.flush()
            integration = GoogleDriveIntegration(
                group_id=group.id,
                authorized_user_id=owner.id,
                file_id="drive-file-12345",
                file_name="Draft",
            )
            db.session.add(integration)
            db.session.flush()
            initial_file = GoogleDriveFile(
                file_id="drive-file-12345",
                name="Proposal Draft",
                mime_type="application/vnd.google-apps.document",
                web_view_link="https://docs.google.com/document/d/drive-file-12345/edit",
                comments=(
                    GoogleDriveComment(
                        comment_id="comment-1",
                        content=f"@{alternate_assignee_email} Revise the abstract\nwith the new result.",
                        created_at=datetime(2026, 9, 1, 12, 0),
                        modified_at=datetime(2026, 9, 1, 12, 30),
                        resolved=False,
                        deleted=False,
                        assignee_emails=(alternate_assignee_email,),
                        author_name="Reviewer",
                        author_avatar_url="https://example.com/reviewer.png",
                        quoted_content="Old abstract",
                        replies=(),
                    ),
                    GoogleDriveComment(
                        comment_id="comment-2",
                        content="Check the figure caption",
                        created_at=datetime(2026, 9, 1, 13, 0),
                        modified_at=datetime(2026, 9, 1, 13, 0),
                        resolved=True,
                        deleted=False,
                        assignee_emails=(),
                        author_name="Editor",
                        author_avatar_url="",
                        quoted_content="Figure 2",
                        replies=(),
                    ),
                ),
            )

            result = apply_google_drive_file(
                group,
                integration,
                initial_file,
                actor_user_id=owner.id,
                full_sync=True,
            )
            db.session.commit()

            self.assertEqual(result.as_dict(), {
                "created": 2,
                "updated": 0,
                "removed": 0,
                "total": 2,
                "scanned": 2,
                "full_sync": True,
            })
            tasks = Task.query.filter_by(group_id=group.id).order_by(Task.position.asc()).all()
            first_task_id, second_task_id = tasks[0].id, tasks[1].id
            self.assertEqual([task.title for task in tasks], ["Revise the abstract", "Check the figure caption"])
            self.assertEqual(tasks[0].description.splitlines()[0], "Revise the abstract")
            self.assertEqual([task.status for task in tasks], ["open", "complete"])
            self.assertTrue(all(task.locked for task in tasks))
            first_info = load_info_payload(tasks[0].info)
            self.assertEqual(first_info["meta"]["google_drive"]["comment_id"], "comment-1")
            self.assertEqual(first_info["meta"]["google_drive"]["assignee_email"], alternate_assignee_email)
            first_assignment = Assignment.query.filter_by(task_id=first_task_id).one()
            self.assertEqual(first_assignment.user_id, assignee.id)
            self.assertIsNone(first_assignment.email)
            self.assertEqual(Assignment.query.filter_by(task_id=second_task_id).count(), 0)
            self.assertEqual(load_info_payload(tasks[1].info)["meta"]["assignee_mode"], "none")

            tasks[0].due_at = datetime(2026, 9, 12)
            first_info["meta"]["due_mode"] = "urgent"
            tasks[0].info = normalize_info_payload(first_info, tasks[0].link)
            db.session.commit()

            resolved_comment = GoogleDriveComment(
                **{**initial_file.comments[0].__dict__, "resolved": True, "modified_at": datetime(2026, 9, 2, 9, 0)}
            )
            incremental_file = GoogleDriveFile(
                file_id=initial_file.file_id,
                name=initial_file.name,
                mime_type=initial_file.mime_type,
                web_view_link=initial_file.web_view_link,
                comments=(resolved_comment,),
            )
            incremental_result = apply_google_drive_file(
                group,
                integration,
                incremental_file,
                actor_user_id=owner.id,
                full_sync=False,
            )
            db.session.commit()
            self.assertEqual([task.id for task in incremental_result.updated_tasks], [first_task_id])
            refreshed_first_task = Task.query.get(first_task_id)
            self.assertEqual(refreshed_first_task.status, "complete")
            self.assertEqual(refreshed_first_task.due_at, datetime(2026, 9, 12))
            self.assertEqual(load_info_payload(refreshed_first_task.info)["meta"]["due_mode"], "urgent")
            self.assertIsNotNone(Task.query.get(second_task_id))
            group_version_after_change = Group.query.get(group.id).updated_at

            unchanged_result = apply_google_drive_file(
                group,
                integration,
                incremental_file,
                actor_user_id=owner.id,
                full_sync=False,
            )
            db.session.commit()
            self.assertEqual(unchanged_result.updated_tasks, [])
            self.assertEqual(Group.query.get(group.id).updated_at, group_version_after_change)

            from dataclasses import replace
            tombstone = replace(resolved_comment, deleted=True, content="")
            removed = apply_google_drive_file(group, integration, replace(incremental_file, comments=(tombstone,)),
                                              actor_user_id=owner.id, full_sync=False)
            db.session.commit()
            self.assertEqual([task.id for task in removed.deleted_tasks], [first_task_id])
            self.assertIsNone(db.session.get(Task, first_task_id))
            self.assertIsNotNone(db.session.get(Task, second_task_id))

            empty_full_file = GoogleDriveFile(
                file_id=initial_file.file_id,
                name=initial_file.name,
                mime_type=initial_file.mime_type,
                web_view_link=initial_file.web_view_link,
                comments=(),
            )
            removed_result = apply_google_drive_file(
                group,
                integration,
                empty_full_file,
                actor_user_id=owner.id,
                full_sync=True,
            )
            db.session.commit()
            self.assertEqual({task.id for task in removed_result.deleted_tasks}, {second_task_id})
            self.assertEqual(Task.query.filter_by(group_id=group.id).count(), 0)
            self.assertEqual(GoogleDriveCommentLink.query.filter_by(group_id=group.id).count(), 0)

    def test_google_drive_connection_records_secondary_google_identity(self):
        with self.app.app_context():
            user = self.create_user("primary@example.com", "Primary User")
            user_id = user.id

        self.login(self.client, user_id)
        with self.client.session_transaction() as session:
            session["google_drive_connect_user_id"] = user_id
            session["google_drive_connect_popup"] = True

        userinfo_response = types.SimpleNamespace(json=lambda: {
            "sub": "secondary-google-account",
            "email": "Secondary.Google@example.com",
            "name": "Secondary Google",
            "picture": "https://example.com/secondary.png",
        })
        with (
            patch("app.auth.oauth.google.authorize_access_token", return_value={
                "access_token": "drive-access-token",
                "refresh_token": "drive-refresh-token",
                "expires_in": 3600,
                "scope": "openid email profile https://www.googleapis.com/auth/drive.readonly",
            }),
            patch("app.auth.oauth.google.get", return_value=userinfo_response),
        ):
            response = self.client.get("/auth/google/callback")

        self.assertEqual(response.status_code, 200)
        with self.app.app_context():
            identity = ExternalIdentity.query.filter_by(
                provider="google",
                provider_user_id="secondary-google-account",
            ).one()
            self.assertEqual(identity.user_id, user_id)
            self.assertEqual(identity.email, "secondary.google@example.com")
            alias = UserEmail.query.filter_by(email="secondary.google@example.com").one()
            self.assertEqual(alias.user_id, user_id)
            self.assertFalse(alias.is_primary)
            account = CalendarAccount.query.filter_by(user_id=user_id, provider="google").one()
            self.assertEqual(account.provider_user_id, "secondary-google-account")

    def test_google_drive_group_route_requires_scope_and_creates_locked_tasks(self):
        file_url = "https://docs.google.com/document/d/drive-file-98765/edit"
        with self.app.app_context():
            owner = self.create_user("drive-route@example.com", "Drive Route")
            owner_id = owner.id
            project = self.create_project(owner, "Drive Route Project")
            project_id = project.id
            db.session.add(CalendarAccount(
                user_id=owner.id,
                provider="google",
                provider_user_id="google-drive-route",
                access_token="picker-token",
                refresh_token="refresh-token",
                token_expires_at=datetime.utcnow() + timedelta(hours=1),
                scopes="openid email https://www.googleapis.com/auth/drive.file",
            ))
            db.session.commit()

        drive_file = GoogleDriveFile(
            file_id="drive-file-98765",
            name="Review Document",
            mime_type="application/vnd.google-apps.document",
            web_view_link=file_url,
            comments=(
                GoogleDriveComment(
                    comment_id="route-comment-1",
                    content="Resolve this question",
                    created_at=datetime(2026, 9, 3, 10, 0),
                    modified_at=datetime(2026, 9, 3, 10, 0),
                    resolved=False,
                    deleted=False,
                    assignee_emails=(),
                    author_name="Reviewer",
                    author_avatar_url="",
                    quoted_content="",
                    replies=(),
                ),
            ),
        )
        self.login(self.client, owner_id)
        with patch("app.routes.fetch_google_drive_file", return_value=drive_file):
            response = self.client.post(
                f"/api/projects/{project_id}/google-drive-groups",
                json={"url": file_url},
            )

        self.assertEqual(response.status_code, 201)
        payload = response.get_json()
        self.assertEqual(payload["group"]["specialty_type"], "google_drive")
        self.assertEqual(payload["group"]["google_drive"]["file_id"], "drive-file-98765")
        self.assertTrue(payload["tasks"][0]["locked"])
        self.assertEqual(payload["tasks"][0]["assignee_mode"], "none")
        task_id = payload["tasks"][0]["id"]
        update_response = self.client.patch(f"/api/tasks/{task_id}", json={"status": "complete"})
        self.assertEqual(update_response.status_code, 423)
        self.assertEqual(update_response.get_json()["error"], "Google Drive tasks are managed by Google Drive")
        due_response = self.client.patch(
            f"/api/tasks/{task_id}",
            json={"due_at": "2026-09-21", "due_mode": "date"},
        )
        self.assertEqual(due_response.status_code, 200)
        self.assertEqual(due_response.get_json()["due_at"], "2026-09-21T00:00:00")
        self.assertEqual(due_response.get_json()["due_mode"], "date")
        self.assertEqual(
            due_response.get_json()["info"]["meta"]["google_drive"]["comment_id"],
            "route-comment-1",
        )

        with patch.dict(self.app.config, {
            "GOOGLE_PICKER_API_KEY": "test-picker-key",
            "GOOGLE_CLOUD_PROJECT_NUMBER": "123456789",
        }):
            with patch("app.google_oauth.requests.get") as tokeninfo:
                tokeninfo.return_value.status_code = 200
                tokeninfo.return_value.ok = True
                tokeninfo.return_value.json.return_value = {"scope": "https://www.googleapis.com/auth/drive.file"}
                picker_response = self.client.get("/api/google/drive/picker-token")
        self.assertEqual(picker_response.status_code, 200)
        self.assertEqual(picker_response.get_json(), {
            "oauth_token": "picker-token",
            "developer_key": "test-picker-key",
            "app_id": "123456789",
        })

    def test_google_drive_connect_prompts_for_google_account_selection(self):
        with self.app.app_context():
            owner = self.create_user("drive-account-choice@example.com", "Drive Account Choice")
            owner_id = owner.id
        self.login(self.client, owner_id)

        with patch("app.auth.oauth.google.authorize_redirect", return_value="oauth redirect") as authorize_redirect:
            response = self.client.get("/connect/google/drive?popup=1")

        self.assertEqual(response.status_code, 200)
        call_kwargs = authorize_redirect.call_args.kwargs
        self.assertEqual(call_kwargs["prompt"], "select_account consent")
        self.assertIn("https://www.googleapis.com/auth/drive.file", call_kwargs["scope"])

    def test_drive_refresh_resolves_reopens_and_deletes_word_task_on_verified_revision(self):
        from hashlib import md5
        from app.docx_comments import DOCX_MIME
        from tests.test_docx_comments import document, ROOT

        with self.app.app_context():
            owner = self.create_user("drive@example.com")
            project = self.create_project(owner)
            group = Group(project_id=project.id, name="Review", specialty_type="google_drive")
            db.session.add(group)
            db.session.flush()
            db.session.add(GoogleDriveIntegration(group_id=group.id, authorized_user_id=owner.id,
                                                  file_id="verified-file-12345", file_name=group.name))
            db.session.add(CalendarAccount(user_id=owner.id, provider="google"))
            db.session.commit()
            group_id, owner_id = group.id, owner.id
        self.login(self.client, owner_id)
        socket = socketio.test_client(self.app, flask_test_client=self.client)
        self.addCleanup(socket.disconnect)
        task_id = None
        previous_content = None
        for version, state in enumerate(("open", "complete", "open", "deleted"), start=1):
            done = int(state == "complete")
            content = document(ROOT, f'<w15:commentEx w15:paraId="B" w15:done="{done}"/>') if state != "deleted" else document()
            revision = {"version": str(version), "md5Checksum": md5(content, usedforsecurity=False).hexdigest()}
            responses = [dict(revision, mimeType=DOCX_MIME, headRevisionId=str(version)), {"comments": []}]
            if state == "complete":
                responses.append(previous_content)  # files.get served the bytes from before resolution.
            responses.extend((content, revision))
            with patch("app.google_drive_sync._drive_get", side_effect=responses) as drive_get:
                response = self.client.post(f"/api/groups/{group_id}/google-drive/refresh")
            self.assertEqual(response.status_code, 200, response.data)
            payload = response.get_json()
            if state == "complete":
                self.assertTrue(drive_get.call_args_list[3].args[1].endswith("/revisions/2"))
            if state == "deleted":
                self.assertEqual(payload["removed_task_ids"], [task_id])
                self.assertEqual(self.client.get(f"/api/tasks/{task_id}").status_code, 404)
                deleted = [event["args"][0] for event in socket.get_received() if event["name"] == "task_updated"]
                self.assertTrue(any(event["action"] == "deleted" and event["task"]["id"] == task_id for event in deleted))
            else:
                task, = payload["tasks"]
                task_id = task_id or task["id"]
                self.assertEqual((task["id"], task["status"]), (task_id, state))
                self.assertEqual(task["status_meta"]["task_status_state"], state)
            previous_content = content

    def test_google_drive_docx_snapshot_reconciles_on_incremental_poll(self):
        with self.app.app_context():
            owner = self.create_user("word-sync@example.com", "Reviewer")
            project = self.create_project(owner)
            group = Group(project_id=project.id, name="Revision.docx", specialty_type="google_drive")
            db.session.add(group)
            db.session.flush()
            integration = GoogleDriveIntegration(group_id=group.id, file_id="word-file-12345",
                                                 file_name=group.name, authorized_user_id=owner.id)
            db.session.add(integration)
            comment = GoogleDriveComment(
                comment_id="docx:0", content="Revise figure", created_at=None, modified_at=None,
                resolved=False, deleted=False, assignee_emails=(), author_name="Reviewer",
                author_avatar_url="", quoted_content="", replies=(),
            )
            file = GoogleDriveFile(file_id=integration.file_id, name=group.name,
                                   mime_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                                   web_view_link="", comments=(comment,), complete_snapshot=True)
            result = apply_google_drive_file(group, integration, file, actor_user_id=owner.id, full_sync=False)
            db.session.commit()
            self.assertEqual(len(result.created_tasks), 1)
            self.assertTrue(result.full_sync)
            result = apply_google_drive_file(group, integration, file, actor_user_id=owner.id, full_sync=False)
            db.session.commit()
            self.assertEqual(len(result.created_tasks), 0)
            from dataclasses import replace
            task = Task.query.filter_by(group_id=group.id).one()
            original_id = task.id
            edited = replace(comment, content="Revise both figures", replies=({"content": "Fixed", "author": {"displayName": "Author"}},))
            for resolved in (False, True, False):
                updated = replace(file, comments=(replace(edited, resolved=resolved),))
                apply_google_drive_file(group, integration, updated, actor_user_id=owner.id, full_sync=False)
                db.session.commit()
                task = Task.query.filter_by(group_id=group.id).one()
                self.assertEqual(task.id, original_id)
                self.assertEqual(task.status, "complete" if resolved else "open")
                self.assertIn("Fixed", task.description)
                self.assertEqual(task.title, "Revise both figures")
            empty = GoogleDriveFile(file_id=file.file_id, name=file.name, mime_type=file.mime_type,
                                    web_view_link="", comments=(), complete_snapshot=True, docx_downloaded=True)
            result = apply_google_drive_file(group, integration, empty, actor_user_id=owner.id, full_sync=False)
            db.session.commit()
            self.assertEqual(len(result.deleted_tasks), 0)
            task = Task.query.filter_by(group_id=group.id).one()
            task_id = task.id
            # A reappearance clears the pending deletion and preserves the task.
            apply_google_drive_file(group, integration, file, actor_user_id=owner.id, full_sync=False)
            db.session.commit()
            self.assertNotIn("missing_since", load_info_payload(task.info, task.link)["meta"]["google_drive"])
            self.assertEqual(task.id, task_id)
            apply_google_drive_file(group, integration, empty, actor_user_id=owner.id, full_sync=False)
            db.session.commit()
            info = load_info_payload(task.info, task.link)
            info["meta"]["google_drive"]["missing_since"] = (datetime.utcnow() - timedelta(minutes=3)).isoformat()
            task.info = normalize_info_payload(info, task.link)
            db.session.commit()
            from dataclasses import replace
            # Repeated cached snapshots cannot confirm a deletion.
            result = apply_google_drive_file(group, integration, replace(empty, docx_downloaded=False), actor_user_id=owner.id, full_sync=False)
            db.session.commit()
            self.assertEqual(len(result.deleted_tasks), 0)
            result = apply_google_drive_file(group, integration, empty, actor_user_id=owner.id, full_sync=False)
            db.session.commit()
            self.assertEqual(len(result.deleted_tasks), 1)
            self.assertEqual(Task.query.filter_by(group_id=group.id).count(), 0)

    def test_google_drive_login_preserves_broader_credentials(self):
        from app.auth import _upsert_calendar_account
        with self.app.app_context():
            user = self.create_user("scope-test@example.com")
            account = _upsert_calendar_account(user_id=user.id, provider="google", provider_user_id="identity1",
                access_token="drive-token", refresh_token="drive-refresh", expires_in=3600,
                scopes="openid https://www.googleapis.com/auth/drive.file")
            _upsert_calendar_account(user_id=user.id, provider="google", provider_user_id="identity1",
                access_token="login-token", refresh_token=None, expires_in=3600, scopes="openid")
            self.assertEqual(account.access_token, "drive-token")
            self.assertEqual(account.refresh_token, "drive-refresh")
            _upsert_calendar_account(user_id=user.id, provider="google", provider_user_id="identity2",
                access_token="other-token", refresh_token=None, expires_in=3600, scopes="openid")
            self.assertIsNone(account.refresh_token)
            self.assertEqual(account.scopes, "openid")

    def test_google_drive_picker_repairs_stale_scope_flags(self):
        from app.google_oauth import ensure_google_access_token, GOOGLE_DRIVE_SCOPE, GoogleOAuthError
        from types import SimpleNamespace
        with self.app.app_context():
            user = self.create_user("picker-scope@example.com")
            account = CalendarAccount(user_id=user.id, provider="google", access_token="login-token",
                refresh_token="refresh-token", scopes="openid " + GOOGLE_DRIVE_SCOPE,
                token_expires_at=datetime.utcnow() + timedelta(hours=1))
            db.session.add(account); db.session.commit()
            checked = SimpleNamespace(ok=True, status_code=200, json=lambda: {"scope":"openid"})
            refreshed = SimpleNamespace(status_code=200, json=lambda: {"access_token":"recovered-token", "scope":"openid " + GOOGLE_DRIVE_SCOPE, "expires_in":3600})
            with patch("app.google_oauth.requests.get", return_value=checked), patch("app.google_oauth.requests.post", return_value=refreshed):
                self.assertEqual(ensure_google_access_token(account, required_scope=GOOGLE_DRIVE_SCOPE, verify_scope=True), "recovered-token")
            refreshed.json = lambda: {"access_token":"still-limited", "scope":"openid", "expires_in":3600}
            with patch("app.google_oauth.requests.get", return_value=checked), patch("app.google_oauth.requests.post", return_value=refreshed):
                with self.assertRaises(GoogleOAuthError):
                    ensure_google_access_token(account, required_scope=GOOGLE_DRIVE_SCOPE, verify_scope=True)
            self.assertEqual(account.scopes, "openid")

    def test_google_drive_word_mentions_resolve_identity_and_reassign(self):
        from tests.test_docx_comments import document, ROOT
        from app.docx_comments import DOCX_MIME
        from types import SimpleNamespace
        with self.app.app_context():
            owner = self.create_user("word-owner@example.com")
            first = self.create_user("first@example.com")
            second = self.create_user("second@example.com")
            self.create_user("guestXlab@example.com")
            db.session.add(UserEmail(user_id=first.id, email="first.alias@example.com", is_primary=False))
            db.session.add(ExternalIdentity(user_id=second.id, provider="google", provider_user_id="word-identity", email="second.alias@example.com"))
            project = self.create_project(owner)
            group = Group(project_id=project.id, name="Revision.docx", specialty_type="google_drive")
            db.session.add(group); db.session.flush()
            integration = GoogleDriveIntegration(group_id=group.id, authorized_user_id=owner.id, file_id="word-assign-12345", file_name=group.name)
            db.session.add(integration); db.session.commit()
            task_id = None
            for text, expected in [
                ("@FIRST.ALIAS@example.com Fix the figure", {(first.id, None)}),
                ("@second.alias@example.com Fix the figure", {(second.id, None)}),
                ("@first@example.com Fix the figure", {(first.id, None)}),
                ("@first@example.com @[second@example.com] @first.alias@example.com @guest_lab@example.com Fix the figure",
                 {(first.id, None), (second.id, None), (None, "guest_lab@example.com")}),
                ("Fix the figure", set()),
            ]:
                source = ROOT.replace('Fix the figure', text)
                with patch('app.google_drive_sync._drive_get', side_effect=[
                    {'mimeType': DOCX_MIME, 'name': group.name}, {'comments': []}, document(source),
                ]):
                    file = fetch_google_drive_file(SimpleNamespace(), integration.file_id)
                apply_google_drive_file(group, integration, file, actor_user_id=owner.id, full_sync=False)
                db.session.commit()
                task = Task.query.filter_by(group_id=group.id).one()
                if task_id is None:
                    task_id = task.id
                self.assertEqual(task.id, task_id)
                assignments = Assignment.query.filter_by(task_id=task.id).all()
                self.assertCountEqual([(a.user_id, a.email) for a in assignments], expected)
                if expected:
                    self.assertEqual(task.title, 'Fix the figure')

    def test_google_drive_fetch_uses_incremental_comment_fields(self):
        class FakeResponse:
            def __init__(self, payload):
                self.status_code = 200
                self._payload = payload

            def json(self):
                return self._payload

        with self.app.app_context():
            owner = self.create_user("drive-fetch@example.com", "Drive Fetch")
            account = CalendarAccount(
                user_id=owner.id,
                provider="google",
                access_token="drive-access-token",
                refresh_token="drive-refresh-token",
                token_expires_at=datetime.utcnow() + timedelta(hours=1),
                scopes="https://www.googleapis.com/auth/drive.file",
            )
            db.session.add(account)
            db.session.commit()
            responses = [
                FakeResponse({
                    "id": "drive-file-24680",
                    "name": "Design Notes",
                    "mimeType": "application/vnd.google-apps.document",
                    "webViewLink": "https://docs.google.com/document/d/drive-file-24680/edit",
                }),
                FakeResponse({
                    "comments": [
                        {
                            "id": "comment-24680",
                            "content": "@ASSIGNEE@example.com Update this section",
                            "createdTime": "2026-09-05T15:00:00Z",
                            "modifiedTime": "2026-09-05T15:05:00Z",
                            "resolved": False,
                            "deleted": False,
                            "mentionedEmailAddresses": ["ASSIGNEE@example.com"],
                            "author": {"displayName": "Reviewer", "photoLink": "https://example.com/avatar.png"},
                            "quotedFileContent": {"value": "Original section"},
                            "replies": [{"content": "I will revise it", "author": {"displayName": "Author"}}],
                        },
                        {
                            "id": "comment-explicit",
                            "content": "Assign this directly",
                            "createdTime": "2026-09-05T15:01:00Z",
                            "modifiedTime": "2026-09-05T15:06:00Z",
                            "assigneeEmailAddress": "EXPLICIT@example.com",
                            "mentionedEmailAddresses": ["mentioned@example.com"],
                            "replies": [{"action": "resolve", "content": "Thanks @[helper@example.com]."},
                                        {"deleted": True, "content": "@gone@example.com", "action": "reopen"}],
                        },
                        {
                            "id": "comment-multiple-mentions",
                            "content": "Ask two people",
                            "createdTime": "2026-09-05T15:02:00Z",
                            "modifiedTime": "2026-09-05T15:07:00Z",
                            "mentionedEmailAddresses": ["first@example.com", "second@example.com"],
                            "replies": [{"action": "resolve"}, {"action": "reopen"}],
                        },
                    ],
                }),
            ]
            with patch("app.google_drive_sync.requests.get", side_effect=responses) as drive_get:
                drive_file = fetch_google_drive_file(
                    account,
                    "drive-file-24680",
                    modified_since=datetime(2026, 9, 5, 14, 58),
                )

        self.assertEqual(drive_file.name, "Design Notes")
        self.assertEqual(
            [comment.assignee_emails for comment in drive_file.comments],
            [("assignee@example.com",), ("explicit@example.com", "mentioned@example.com", "helper@example.com"),
             ("first@example.com", "second@example.com")],
        )
        self.assertEqual([c.resolved for c in drive_file.comments], [False, True, False])
        self.assertEqual(drive_file.comments[0].modified_at, datetime(2026, 9, 5, 15, 5))
        comment_params = drive_get.call_args_list[1].kwargs["params"]
        self.assertEqual(comment_params["includeDeleted"], "true")
        self.assertEqual(comment_params["startModifiedTime"], "2026-09-05T14:58:00Z")
        self.assertIn("assigneeEmailAddress", comment_params["fields"])
        self.assertIn("mentionedEmailAddresses", comment_params["fields"])
        self.assertIn("resolved", comment_params["fields"])
        self.assertIn("replies", comment_params["fields"])

    def test_canvas_fetch_establishes_anonymous_session_before_assignment_groups_api(self):
        source_url = "https://canvas.example.edu/courses/129714/assignments"

        class FakeResponse:
            def __init__(self, body, *, headers=None):
                self.status_code = 200
                self.headers = headers or {}
                self._body = body

            def iter_content(self, chunk_size):
                del chunk_size
                yield self._body

            def close(self):
                return None

        class FakeSession:
            def __init__(self):
                self.headers = {}
                self.calls = []
                self.responses = [
                    FakeResponse(b'<title>Assignments: Test Course</title><script>ENV={"TIMEZONE":"America/Chicago"}</script>'),
                    FakeResponse(json.dumps([{
                        "id": 2,
                        "name": "Homework",
                        "position": 1,
                        "assignments": [{
                            "id": 7,
                            "name": "Homework 1",
                            "description": '<a href="/files/3">Brief</a>',
                            "due_at": "2026-09-03T04:59:00Z",
                            "html_url": "/courses/129714/assignments/7",
                            "position": 1,
                        }],
                    }]).encode("utf-8")),
                ]

            def get(self, url, **kwargs):
                self.calls.append((url, kwargs))
                return self.responses.pop(0)

        session = FakeSession()
        with patch("app.canvas_sync.requests.Session", return_value=session), patch("app.canvas_sync._assert_public_host"):
            course = fetch_canvas_course(source_url)

        self.assertEqual(session.calls[0][0], source_url)
        self.assertIn("/api/v1/courses/129714/assignment_groups?", session.calls[1][0])
        self.assertIn("include%5B%5D=assignments", session.calls[1][0])
        self.assertIn("include%5B%5D=overrides", session.calls[1][0])
        self.assertNotIn("/api/v1/courses/129714/assignments", session.calls[1][0])
        self.assertEqual(course.name, "Test Course")
        self.assertEqual([(item.assignment_id, item.title) for item in course.assignments], [("7", "Homework 1")])
        self.assertEqual(course.assignments[0].due_at, datetime(2026, 9, 2, 23, 59))
        self.assertEqual(course.assignments[0].start_at, None)
        self.assertEqual(
            course.assignments[0].links,
            (
                "https://canvas.example.edu/courses/129714/assignments/7",
                "https://canvas.example.edu/files/3",
            ),
        )

    def test_canvas_public_assignment_overrides_import_as_separate_tasks(self):
        source_url = "https://canvas.example.edu/courses/129714/assignments"

        class FakeResponse:
            def __init__(self, body, *, headers=None):
                self.status_code = 200
                self.headers = headers or {}
                self._body = body

            def iter_content(self, chunk_size):
                del chunk_size
                yield self._body

            def close(self):
                return None

        class FakeSession:
            def __init__(self):
                self.headers = {}
                self.responses = [
                    FakeResponse(b'<title>Assignments: Flight Structures</title><script>ENV={"TIMEZONE":"America/Chicago"}</script>'),
                    FakeResponse(json.dumps([{
                        "id": 622940,
                        "name": "Labs",
                        "position": 1,
                        "assignments": [{
                            "id": 2850942,
                            "name": "Lab 2",
                            "description": '<a href="https://drive.example.edu/lab2">Lab 2</a>',
                            "due_at": None,
                            "unlock_at": None,
                            "lock_at": None,
                            "html_url": "https://canvas.example.edu/courses/129714/assignments/2850942",
                            "position": 2,
                            "assignment_group_id": 622940,
                            "only_visible_to_overrides": True,
                            "visible_to_everyone": False,
                            "overrides": [
                                {
                                    "id": 424661,
                                    "title": "Section AERE-4210-A",
                                    "assignment_id": 2850942,
                                    "due_at": "2026-09-14T18:55:00Z",
                                    "unlock_at": "2026-09-09T05:00:00Z",
                                },
                                {
                                    "id": 424662,
                                    "title": "Section AERE-4210-B",
                                    "assignment_id": 2850942,
                                    "due_at": "2026-09-16T18:55:00Z",
                                    "unlock_at": "2026-09-09T05:00:00Z",
                                },
                            ],
                        }],
                    }]).encode("utf-8")),
                ]

            def get(self, url, **kwargs):
                del url, kwargs
                return self.responses.pop(0)

        with patch("app.canvas_sync.requests.Session", return_value=FakeSession()), patch("app.canvas_sync._assert_public_host"):
            course = fetch_canvas_course(source_url)

        self.assertEqual([item.assignment_id for item in course.assignments], [
            "2850942:override:424661",
            "2850942:override:424662",
        ])
        self.assertEqual([item.title for item in course.assignments], [
            "Lab 2 - Section AERE-4210-A",
            "Lab 2 - Section AERE-4210-B",
        ])
        self.assertEqual(course.assignments[0].due_at, datetime(2026, 9, 14, 13, 55))
        self.assertEqual(course.assignments[1].due_at, datetime(2026, 9, 16, 13, 55))
        self.assertEqual(course.assignments[0].start_at, datetime(2026, 9, 9, 0, 0))
        self.assertEqual(course.assignments[0].source_assignment_id, "2850942")
        self.assertEqual(course.assignments[0].override_id, "424661")

        with self.app.app_context():
            owner = self.create_user("canvas-overrides@example.com", "Canvas Overrides")
            project = self.create_project(owner, "Coursework")
            group = Group(project_id=project.id, name="Canvas Course", specialty_type="canvas", specialty_source_url=source_url)
            db.session.add(group)
            db.session.flush()
            result = apply_canvas_course(group, course, actor_user_id=owner.id)
            db.session.commit()
            tasks = Task.query.filter_by(group_id=group.id).order_by(Task.position.asc()).all()
            infos = [load_info_payload(task.info, task.link) for task in tasks]

        self.assertEqual(result.as_dict(), {"created": 2, "updated": 0, "removed": 0, "total": 2})
        self.assertEqual([task.title for task in tasks], ["Lab 2 - Section AERE-4210-A", "Lab 2 - Section AERE-4210-B"])
        self.assertEqual([task.due_at for task in tasks], [datetime(2026, 9, 14, 13, 55), datetime(2026, 9, 16, 13, 55)])
        self.assertEqual([info["meta"].get("start_date") for info in infos], ["2026-09-09", "2026-09-09"])
        self.assertEqual([info["meta"]["canvas"]["assignment_id"] for info in infos], ["2850942", "2850942"])
        self.assertEqual([info["meta"]["canvas"]["override_id"] for info in infos], ["424661", "424662"])

    def test_canvas_refresh_failure_is_visible_and_throttled(self):
        source_url = "https://canvas.example.edu/courses/12/assignments"
        with self.app.app_context():
            owner = self.create_user("canvas-failure@example.com", "Canvas Failure")
            owner_id = owner.id
            project = self.create_project(owner, "Canvas Failure")
            group = Group(
                project_id=project.id,
                name="Canvas Course",
                specialty_type="canvas",
                specialty_source_url=source_url,
                specialty_last_synced_at=datetime.utcnow() - timedelta(days=2),
            )
            db.session.add(group)
            db.session.commit()
            group_id = group.id

        self.login(self.client, owner_id)
        with patch("app.canvas_sync.fetch_canvas_course", side_effect=CanvasSyncError("Canvas is unavailable")):
            response = self.client.post(f"/api/groups/{group_id}/canvas/refresh")

        self.assertEqual(response.status_code, 502)
        self.assertEqual(response.get_json()["group"]["canvas"]["sync_error"], "Canvas is unavailable")
        with patch("app.routes.schedule_canvas_sync_for_user", return_value=True) as schedule_sync:
            automatic_response = self.client.post("/api/canvas/sync")
        self.assertEqual(automatic_response.status_code, 200)
        self.assertEqual(automatic_response.get_json(), {"ok": True, "skipped": True})
        schedule_sync.assert_not_called()

    def test_same_bucket_task_move_returns_affected_positions(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            owner_id = sqlalchemy_inspect(owner).identity[0]
            project = self.create_project(owner, "Planning")
            group = Group(project_id=project.id, name="Work", position=1)
            db.session.add(group)
            db.session.flush()
            first = self.create_task(project, "First", creator=owner)
            second = self.create_task(project, "Second", creator=owner)
            third = self.create_task(project, "Third", creator=owner)
            first.group_id = group.id
            second.group_id = group.id
            third.group_id = group.id
            first.position = 1
            second.position = 2
            third.position = 3
            db.session.commit()
            project_id = project.id
            group_id = group.id
            first_id = first.id
            second_id = second.id
            third_id = third.id

        self.login(self.client, owner_id)
        socket_client = socketio.test_client(self.app, flask_test_client=self.client)
        self.addCleanup(lambda: socket_client.disconnect() if socket_client.is_connected() else None)
        self.assertTrue(socket_client.is_connected())
        socket_client.emit("join_project", {"project_id": project_id})
        socket_client.get_received()
        response = self.client.post(
            f"/api/tasks/{third_id}/move",
            json={
                "project_id": project_id,
                "group_id": group_id,
                "before_task_id": first_id,
            },
        )
        self.assertEqual(response.status_code, 200)
        payload = response.get_json()
        self.assertEqual(payload["task_id"], third_id)
        affected = {row["id"]: row["position"] for row in payload.get("affected_tasks", [])}
        self.assertEqual(affected, {third_id: 1, first_id: 2, second_id: 3})
        reorder_events = [
            event
            for event in socket_client.get_received()
            if event["name"] == "tasks_updated" and event["args"][0].get("action") == "reordered"
        ]
        self.assertEqual(len(reorder_events), 1)
        socket_positions = {
            row["id"]: row["position"]
            for row in reorder_events[0]["args"][0].get("tasks", [])
        }
        self.assertEqual(socket_positions, {third_id: 1, first_id: 2, second_id: 3})

        with self.app.app_context():
            rows = (
                Task.query.filter(Task.id.in_([first_id, second_id, third_id]))
                .order_by(Task.position.asc(), Task.id.asc())
                .all()
            )
            self.assertEqual([row.id for row in rows], [third_id, first_id, second_id])
            self.assertEqual([row.position for row in rows], [1, 2, 3])

    def test_get_task_includes_status_meta_after_single_status_completion(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            owner_id = sqlalchemy_inspect(owner).identity[0]
            project = self.create_project(owner, "Planning")
            task = self.create_task(project, "Complete Me", creator=owner, status="open")
            self.add_assignment(task, user=owner)
            project_id = project.id
            task_id = task.id

        self.login(self.client, owner_id)
        patch_response = self.client.patch(f"/api/tasks/{task_id}", json={"status": "complete"})
        self.assertEqual(patch_response.status_code, 200)

        get_response = self.client.get(f"/api/tasks/{task_id}")
        self.assertEqual(get_response.status_code, 200)
        payload = get_response.get_json()
        self.assertEqual(payload["project_id"], project_id)
        self.assertEqual(payload["status"], "complete")
        self.assertEqual(payload["status_meta"]["mode"], "single")
        self.assertEqual(payload["status_meta"]["task_status_state"], "complete")

    def test_dashboard_action_items_only_show_tasks_assigned_to_current_user(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            other = self.create_user("other@example.com", "Other")
            owner_id = sqlalchemy_inspect(owner).identity[0]
            project = self.create_project(owner, "Planning")
            mine = self.create_task(project, "Assigned to me", creator=owner, due_at=datetime.utcnow() - timedelta(days=1))
            someone_else = self.create_task(project, "Assigned to someone else", creator=owner, due_at=datetime.utcnow())
            self.add_assignment(mine, user=owner)
            self.add_assignment(someone_else, user=other)

        self.login(self.client, owner_id)
        response = self.client.get("/")
        html = response.get_data(as_text=True)

        self.assertEqual(response.status_code, 200)
        self.assertIn("Assigned to me", html)
        self.assertNotIn("Assigned to someone else", html)
        self.assertRegex(html, r"Overdue</div>\s*<div class=\"dashboard-stat-value\"[^>]*>1</div>")
        self.assertRegex(html, r"Today / ASAP</div>\s*<div class=\"dashboard-stat-value\"[^>]*>0</div>")

    def test_dashboard_overdue_count_excludes_completed_assigned_tasks(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            owner_id = sqlalchemy_inspect(owner).identity[0]
            project = self.create_project(owner, "Planning")
            overdue_open = self.create_task(
                project,
                "Overdue open",
                creator=owner,
                due_at=datetime.utcnow() - timedelta(days=2),
                status="open",
            )
            overdue_complete = self.create_task(
                project,
                "Overdue complete",
                creator=owner,
                due_at=datetime.utcnow() - timedelta(days=3),
                status="complete",
            )
            self.add_assignment(overdue_open, user=owner)
            self.add_assignment(overdue_complete, user=owner)

        self.login(self.client, owner_id)
        response = self.client.get("/")
        html = response.get_data(as_text=True)

        self.assertEqual(response.status_code, 200)
        self.assertIn("Overdue open", html)
        self.assertNotIn("Overdue complete", html)
        self.assertRegex(html, r"Overdue</div>\s*<div class=\"dashboard-stat-value\"[^>]*>1</div>")

    def test_dashboard_action_items_only_include_tasks_assigned_to_current_user(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            other = self.create_user("other@example.com", "Other")
            owner_id = sqlalchemy_inspect(owner).identity[0]
            project = self.create_project(owner, "Action Items")
            mine = self.create_task(
                project,
                "Assigned to me",
                creator=owner,
                due_at=datetime.utcnow() - timedelta(days=2),
                status="open",
            )
            someone_else = self.create_task(
                project,
                "Assigned to someone else",
                creator=owner,
                due_at=datetime.utcnow() - timedelta(days=3),
                status="open",
            )
            completed_mine = self.create_task(
                project,
                "Completed mine",
                creator=owner,
                due_at=datetime.utcnow() - timedelta(days=4),
                status="complete",
            )
            self.add_assignment(mine, user=owner)
            self.add_assignment(someone_else, user=other)
            self.add_assignment(completed_mine, user=owner)

        self.login(self.client, owner_id)
        response = self.client.get("/")
        html = response.get_data(as_text=True)

        self.assertEqual(response.status_code, 200)
        self.assertIn("Assigned to me", html)
        self.assertNotIn("Assigned to someone else", html)
        self.assertNotIn("Completed mine", html)

    def test_create_team_creates_team_project_and_member_access(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            member = self.create_user("member@example.com", "Member")
            owner_id = sqlalchemy_inspect(owner).identity[0]
            member_id = sqlalchemy_inspect(member).identity[0]

        self.login(self.client, owner_id)
        response = self.client.post("/api/teams", json={"name": "Research Team", "member_ids": [member_id]})
        payload = response.get_json()

        self.assertEqual(response.status_code, 201)
        self.assertTrue(payload["project"]["is_team"])
        self.assertFalse(payload["project"]["is_direct"])
        self.assertIsNone(payload["project"]["division_id"])
        self.assertEqual(payload["project"]["display_name"], "Research Team")
        project_id = payload["project"]["id"]

        with self.app.app_context():
            project = Project.query.get(project_id)
            self.assertIsNotNone(project)
            self.assertTrue(project.is_team)
            self.assertFalse(project.is_direct)
            self.assertEqual(project.name, "Research Team")
            self.assertIsNotNone(ProjectMember.query.filter_by(project_id=project_id, user_id=member_id).first())

        member_client = self.app.test_client()
        self.login(member_client, member_id)
        list_response = member_client.get("/api/teams")
        list_payload = list_response.get_json()
        self.assertEqual(list_response.status_code, 200)
        self.assertEqual([item["id"] for item in list_payload["results"]], [project_id])

        tree_response = member_client.get(f"/tree/project/{project_id}")
        self.assertEqual(tree_response.status_code, 200)
        html = tree_response.get_data(as_text=True)
        self.assertIn('data-tree-team-project="%d"' % project_id, html)
        self.assertIn("Research Team", html)

    def test_team_project_members_can_be_added_and_removed(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            member = self.create_user("member@example.com", "Member")
            owner_id = sqlalchemy_inspect(owner).identity[0]
            member_id = sqlalchemy_inspect(member).identity[0]
            project = self.create_project(owner, "Operations", is_team=True)
            project_id = sqlalchemy_inspect(project).identity[0]

        self.login(self.client, owner_id)
        add_response = self.client.post(f"/api/projects/{project_id}/members", json={"user_id": member_id})
        self.assertEqual(add_response.status_code, 201)
        with self.app.app_context():
            self.assertIsNotNone(ProjectMember.query.filter_by(project_id=project_id, user_id=member_id).first())

        member_client = self.app.test_client()
        self.login(member_client, member_id)
        self.assertEqual(member_client.get(f"/tree/project/{project_id}").status_code, 200)

        remove_response = self.client.delete(f"/api/projects/{project_id}/members/{member_id}")
        self.assertEqual(remove_response.status_code, 200)
        with self.app.app_context():
            self.assertIsNone(ProjectMember.query.filter_by(project_id=project_id, user_id=member_id).first())
        self.assertEqual(member_client.get("/api/teams").get_json()["results"], [])

    def test_team_invite_sends_email_and_accepts_new_member(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            owner_id = sqlalchemy_inspect(owner).identity[0]
            team = self.create_project(owner, "Invite Team", is_team=True)
            team_id = sqlalchemy_inspect(team).identity[0]

        self.login(self.client, owner_id)
        invite_response = self.client.post(f"/api/teams/{team_id}/invites", json={"email": "newperson@example.com"})
        self.assertEqual(invite_response.status_code, 201)
        invite_payload = invite_response.get_json()
        self.assertEqual(invite_payload["status"], "sent")
        self.assertIn("/team-invites/", invite_payload["invite_url"])

        with self.app.app_context():
            invite = TeamInvite.query.filter_by(team_project_id=team_id, email="newperson@example.com").first()
            self.assertIsNotNone(invite)
            self.assertEqual(invite.status, "sent")
            message = DevMailboxMessage.query.filter_by(to_email="newperson@example.com").first()
            self.assertIsNotNone(message)
            self.assertIn("Invite Team", message.subject)
            token = invite.token
            invite_url = f"/team-invites/{token}"

        anonymous_client = self.app.test_client()
        landing_response = anonymous_client.get(invite_url)
        self.assertEqual(landing_response.status_code, 200)
        self.assertIn("Sign in with the invited email address", landing_response.get_data(as_text=True))
        with anonymous_client.session_transaction() as session:
            self.assertEqual(session.get("team_invite_token"), token)

        invited_client = self.app.test_client()
        with self.app.app_context():
            invited = self.create_user("newperson@example.com", "New Person")
            invited_id = sqlalchemy_inspect(invited).identity[0]
        self.login(invited_client, invited_id)
        accept_response = invited_client.post(f"/team-invites/{token}/accept")
        self.assertEqual(accept_response.status_code, 200)
        self.assertIn("You are now a member of Invite Team", accept_response.get_data(as_text=True))

        with self.app.app_context():
            accepted_invite = TeamInvite.query.filter_by(token=token).first()
            self.assertEqual(accepted_invite.status, "accepted")
            self.assertEqual(accepted_invite.accepted_user_id, invited_id)
            self.assertIsNotNone(ProjectMember.query.filter_by(project_id=team_id, user_id=invited_id).first())

    def test_project_can_be_shared_with_team_and_resolves_members_dynamically(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            member = self.create_user("member@example.com", "Member")
            late_member = self.create_user("late@example.com", "Late")
            owner_id = sqlalchemy_inspect(owner).identity[0]
            member_id = sqlalchemy_inspect(member).identity[0]
            late_member_id = sqlalchemy_inspect(late_member).identity[0]
            project = self.create_project(owner, "Shared Report")
            team = self.create_project(owner, "Research Team", is_team=True)
            db.session.add(ProjectMember(project_id=team.id, user_id=member.id))
            db.session.commit()
            project_id = sqlalchemy_inspect(project).identity[0]
            team_id = sqlalchemy_inspect(team).identity[0]

        self.login(self.client, owner_id)
        share_response = self.client.post(f"/api/projects/{project_id}/teams", json={"team_project_id": team_id})
        self.assertEqual(share_response.status_code, 201)
        teams_response = self.client.get(f"/api/projects/{project_id}/teams")
        self.assertEqual(teams_response.status_code, 200)
        self.assertEqual([item["id"] for item in teams_response.get_json()["teams"]], [team_id])
        self.assertEqual(set(teams_response.get_json()["teams"][0]["member_ids"]), {owner_id, member_id})
        with self.app.app_context():
            self.assertIsNotNone(ProjectTeamShare.query.filter_by(project_id=project_id, team_project_id=team_id).first())
            self.assertIsNone(ProjectMember.query.filter_by(project_id=project_id, user_id=member_id).first())

        member_client = self.app.test_client()
        self.login(member_client, member_id)
        self.assertEqual(member_client.get(f"/tree/project/{project_id}").status_code, 200)
        members_response = member_client.get(f"/api/projects/{project_id}/members")
        self.assertEqual(members_response.status_code, 200)
        member_ids = {item["id"] for item in members_response.get_json()["members"]}
        self.assertIn(member_id, member_ids)

        late_client = self.app.test_client()
        self.login(late_client, late_member_id)
        self.assertEqual(late_client.get(f"/api/projects/{project_id}/tree_snapshot").status_code, 403)

        add_response = self.client.post(f"/api/projects/{team_id}/members", json={"user_id": late_member_id})
        self.assertEqual(add_response.status_code, 201)
        self.assertEqual(late_client.get(f"/tree/project/{project_id}").status_code, 200)
        with self.app.app_context():
            self.assertIsNone(ProjectMember.query.filter_by(project_id=project_id, user_id=late_member_id).first())

    def test_team_image_requires_access_and_survives_switching_back_to_an_icon(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com")
            viewer = self.create_user("viewer@example.com")
            third = self.create_user("third@example.com")
            project = self.create_project(viewer)
            team = self.create_project(owner, "Lab", is_team=True)
            db.session.add(ProjectTeamShare(project_id=project.id, team_project_id=team.id))
            db.session.commit()
            team_id, owner_id, viewer_id, third_id = team.id, owner.id, viewer.id, third.id
        url = f"/api/teams/{team_id}/appearance"
        style = {"color": "#99c6c6", "icon": "flask", "mode": "image"}
        self.login(self.client, owner_id)
        bad = self.client.put(url, data=dict(style, image=(BytesIO(b"not an image"), "bad.png")))
        self.assertEqual(bad.status_code, 400)
        photo = BytesIO()
        Image.new("RGB", (400, 240), "purple").save(photo, format="PNG")
        photo.seek(0)
        uploaded = self.client.put(url, data=dict(style, image=(photo, "lab.png")))
        self.assertEqual(uploaded.status_code, 200)
        image_url = uploaded.json["image"]
        self.assertTrue(uploaded.json["use_image"])
        icon = self.client.put(url, data=dict(style, mode="icon"))
        self.assertFalse(icon.json["use_image"])
        self.assertEqual(icon.json["image"], image_url)
        self.assertTrue(self.client.put(url, data=style).json["use_image"])
        self.login(self.client, viewer_id)
        response = self.client.get(image_url)
        self.assertEqual(response.mimetype, "image/webp")
        self.assertEqual(Image.open(BytesIO(response.data)).width, 192)
        self.assertEqual(self.client.put(url, data=style).status_code, 403)
        self.login(self.client, third_id)
        self.assertEqual(self.client.get(image_url).status_code, 404)

    def test_assignee_search_distinguishes_project_access_before_creating_task(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com")
            inherited = self.create_user("inherited@example.com")
            outside = self.create_user("outside@example.com")
            project = self.create_project(owner)
            shared = self.create_project(inherited, "Lab members", is_team=True)
            other = self.create_project(owner, "Lab visitors", is_team=True)
            db.session.add(ProjectTeamShare(project_id=project.id, team_project_id=shared.id))
            db.session.commit()
            project_id, owner_id, outside_id = project.id, owner.id, outside.id
            shared_id, other_id = shared.id, other.id
        self.login(self.client, owner_id)
        url = f"/api/assignees?project_id={project_id}"
        initial = self.client.get(url).json["results"]
        self.assertEqual({row["email"] for row in initial if row["type"] == "user"},
                         {"owner@example.com", "inherited@example.com"})
        self.assertEqual([row["team_id"] for row in initial if row["type"] == "team"], [shared_id])
        self.assertFalse(any(row["requires_project_share"] for row in initial))
        teams = self.client.get(url + "&q=lab").json["results"]
        self.assertEqual({row["team_id"]: row["requires_project_share"] for row in teams},
                         {shared_id: False, other_id: True})
        person = self.client.get(url + "&q=outsid").json["results"][0]
        self.assertEqual(person["id"], outside_id)
        self.assertTrue(person["requires_project_share"])
        payload = {"project_id": project_id, "title": "Pending consent", "assignee_email": person["email"]}
        self.assertTrue(self.client.post("/api/tasks", json=payload).json["requires_project_member"])
        with self.app.app_context():
            self.assertEqual(Task.query.filter_by(project_id=project_id).count(), 0)
        self.login(self.client, outside_id)
        self.assertEqual(self.client.get(url).status_code, 403)

    def test_team_assignment_sources_follow_membership_and_preserve_direct_assignments(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com")
            member = self.create_user("member@example.com")
            project = self.create_project(owner)
            team = self.create_project(owner, "Lab", is_team=True)
            owner_id, member_id, project_id, team_id = owner.id, member.id, project.id, team.id
        self.login(self.client, owner_id)
        create_payload = {"project_id": project_id, "title": "Review figures", "assign_team_id": team_id}
        self.assertTrue(self.client.post("/api/tasks", json=create_payload).json["share_required"])
        self.client.post(f"/api/projects/{project_id}/teams", json={"team_id": team_id})
        created = self.client.post("/api/tasks", json=create_payload)
        self.assertEqual(created.status_code, 201)
        task_id = created.json["id"]
        task_url = f"/api/tasks/{task_id}"
        team_url = task_url + f"/assigned_teams/{team_id}"
        self.assertEqual(len(self.client.put(team_url).json["assignments"]), 1)
        self.client.post(f"/api/projects/{team_id}/members", json={"user_id": member_id})
        snapshot = self.client.get(task_url).json
        self.assertEqual({row["id"] for row in snapshot["assigned_teams"][0]["members"]}, {owner_id, member_id})
        self.assertEqual({row["user_id"] for row in snapshot["assignments"]}, {owner_id, member_id})
        owner_assignment = next(row for row in snapshot["assignments"] if row["user_id"] == owner_id)
        direct = {"target_type": "task", "target_id": task_id, "email": "owner@example.com"}
        self.assertEqual(self.client.post("/api/assignments", json=direct).json["id"], owner_assignment["id"])
        removed = self.client.delete(f"/api/assignments/{owner_assignment['id']}")
        self.assertEqual(removed.json["status"], "removed_direct")
        self.assertEqual(len(self.client.get(task_url).json["assignments"]), 2)
        self.client.post("/api/assignments", json=direct)
        self.client.delete(f"/api/projects/{team_id}/members/{member_id}")
        snapshot = self.client.get(task_url).json
        self.assertEqual([row["user_id"] for row in snapshot["assignments"]], [owner_id])
        self.client.delete(f"/api/projects/{project_id}/teams/{team_id}")
        snapshot = self.client.get(task_url).json
        self.assertEqual(snapshot["assigned_teams"], [])
        self.assertEqual([row["id"] for row in snapshot["assignments"]], [owner_assignment["id"]])

    def test_removing_project_team_share_revokes_team_member_access(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            member = self.create_user("member@example.com", "Member")
            owner_id = sqlalchemy_inspect(owner).identity[0]
            member_id = sqlalchemy_inspect(member).identity[0]
            project = self.create_project(owner, "Shared Report")
            team = self.create_project(owner, "Research Team", is_team=True)
            db.session.add(ProjectMember(project_id=team.id, user_id=member.id))
            db.session.add(ProjectTeamShare(project_id=project.id, team_project_id=team.id))
            db.session.commit()
            project_id = sqlalchemy_inspect(project).identity[0]
            team_id = sqlalchemy_inspect(team).identity[0]

        member_client = self.app.test_client()
        self.login(member_client, member_id)
        self.assertEqual(member_client.get(f"/tree/project/{project_id}").status_code, 200)

        self.login(self.client, owner_id)
        remove_response = self.client.delete(f"/api/projects/{project_id}/teams/{team_id}")
        self.assertEqual(remove_response.status_code, 200)
        self.assertEqual(member_client.get(f"/api/projects/{project_id}/tree_snapshot").status_code, 403)

    def test_direct_project_tree_snapshot_matches_assignments_for_both_users(self):
        with self.app.app_context():
            user_a = self.create_user("brunnels@iastate.edu", "Brunnels")
            user_b = self.create_user("bsrunnels@gmail.com", "Bsrunnels")
            user_a_id = sqlalchemy_inspect(user_a).identity[0]
            user_b_id = sqlalchemy_inspect(user_b).identity[0]
            project = self.create_project(user_a, "Direct", is_direct=True, direct_peer=user_b)
            project_id = sqlalchemy_inspect(project).identity[0]
            task = self.create_task(project, "Create seminar flyer", creator=user_a)
            self.add_assignment(task, user=user_a)
            self.add_assignment(task, user=user_b)

        client_a = self.app.test_client()
        client_b = self.app.test_client()
        self.login(client_a, user_a_id)
        self.login(client_b, user_b_id)

        response_a = client_a.get(f"/api/projects/{project_id}/tree_snapshot")
        response_b = client_b.get(f"/api/projects/{project_id}/tree_snapshot")
        payload_a = response_a.get_json()
        payload_b = response_b.get_json()

        self.assertEqual(response_a.status_code, 200)
        self.assertEqual(response_b.status_code, 200)
        self.assertEqual(payload_a["ungrouped_tasks"][0]["title"], "Create seminar flyer")
        self.assertEqual(payload_b["ungrouped_tasks"][0]["title"], "Create seminar flyer")
        self.assertEqual(
            sorted(item["display_email"] for item in payload_a["ungrouped_tasks"][0]["assignments"]),
            sorted(item["display_email"] for item in payload_b["ungrouped_tasks"][0]["assignments"]),
        )

    def test_tree_snapshot_reflects_latest_task_changes_after_update(self):
        with self.app.app_context():
            user_a = self.create_user("owner@example.com", "Owner")
            user_b = self.create_user("member@example.com", "Member")
            user_b_id = sqlalchemy_inspect(user_b).identity[0]
            project = self.create_project(user_a, "Shared", direct_peer=user_b)
            project_id = sqlalchemy_inspect(project).identity[0]
            task = self.create_task(project, "Old title", creator=user_a)
            self.add_assignment(task, user=user_a)

            task.title = "New title"
            db.session.add(task)
            self.add_assignment(task, user=user_b)
            db.session.commit()

        client_b = self.app.test_client()
        self.login(client_b, user_b_id)
        response = client_b.get(f"/api/projects/{project_id}/tree_snapshot")
        payload = response.get_json()
        task_payload = payload["ungrouped_tasks"][0]

        self.assertEqual(response.status_code, 200)
        self.assertEqual(task_payload["title"], "New title")
        self.assertEqual(
            sorted(item["display_email"] for item in task_payload["assignments"]),
            ["member@example.com", "owner@example.com"],
        )

    def test_task_updated_socket_payload_includes_assignments(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            member = self.create_user("member@example.com", "Member")
            owner_id = sqlalchemy_inspect(owner).identity[0]
            project = self.create_project(owner, "Realtime", direct_peer=member)
            project_id = sqlalchemy_inspect(project).identity[0]
            task = self.create_task(project, "Socket task", creator=owner)
            task_id = sqlalchemy_inspect(task).identity[0]
            self.add_assignment(task, user=owner)
            self.add_assignment(task, user=member)

        socket_client_http = self.app.test_client()
        self.login(socket_client_http, owner_id)
        socket_client = socketio.test_client(self.app, flask_test_client=socket_client_http)
        try:
            self.assertTrue(socket_client.is_connected())
            socket_client.emit("join_project", {"project_id": project_id})
            socket_client.get_received()

            with self.app.app_context():
                task = Task.query.get(task_id)
                emit_task_updated(task)

            received = socket_client.get_received()
            task_events = [event for event in received if event["name"] == "task_updated"]
            self.assertTrue(task_events, "Expected a task_updated socket event")
            payload = task_events[-1]["args"][0]["task"]
            self.assertEqual(payload["title"], "Socket task")
            self.assertEqual(
                sorted(item["display_email"] for item in payload["assignments"]),
                ["member@example.com", "owner@example.com"],
            )
        finally:
            socket_client.disconnect()

    def test_date_patch_queries_only_indexed_dependents_and_preserves_start_date(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com")
            project = self.create_project(owner)
            root = self.create_task(project, "Reference", creator=owner)
            child = self.create_task(project, "Child", creator=owner)
            leaf = self.create_task(project, "Leaf", creator=owner)
            owner_id, root_id, child_id, leaf_id = owner.id, root.id, child.id, leaf.id
            db.session.execute(db.insert(Task), [
                {"project_id": project.id, "title": f"Unrelated task {i}"} for i in range(1000)
            ])
            db.session.commit()
            engine = db.engine

        self.login(self.client, owner_id)
        root_url = f"/api/tasks/{root_id}"
        self.assertEqual(self.client.patch(root_url, json={
            "due_mode": "date", "due_at": "2027-01-10", "start_date": "2027-01-01",
        }).status_code, 200)
        for task_id, reference_id, days in ((child_id, root_id, 3), (leaf_id, child_id, 2)):
            response = self.client.patch(f"/api/tasks/{task_id}", json={
                "due_mode": "relative", "due_relative_task_id": reference_id,
                "due_relative_days": days, "due_relative_start_days": 1,
            })
            self.assertEqual(response.status_code, 200, response.get_json())

        statements = []

        def record_statement(_conn, _cursor, statement, _params, _context, _executemany):
            statements.append(statement)

        event.listen(engine, "before_cursor_execute", record_statement)
        try:
            response = self.client.patch(root_url, json={"start_date": "2027-01-02"})
            self.assertEqual(response.status_code, 200)
            self.assertFalse(any("WHERE tasks.relative_due_reference_id" in sql for sql in statements))
            statements.clear()
            response = self.client.patch(root_url, json={"due_at": "2027-01-15"})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json["start_date"], "2027-01-02")
            self.assertIn("propagation;dur=", response.headers["Server-Timing"])
            self.assertEqual(sum("WHERE tasks.relative_due_reference_id" in sql for sql in statements), 3)
            self.assertFalse(any("WHERE tasks.id !=" in sql for sql in statements))
        finally:
            event.remove(engine, "before_cursor_execute", record_statement)

        child = self.client.get(f"/api/tasks/{child_id}").json
        leaf = self.client.get(f"/api/tasks/{leaf_id}").json
        self.assertEqual((child["due_at"], child["start_date"]), ("2027-01-18T00:00:00", "2027-01-17"))
        self.assertEqual((leaf["due_at"], leaf["start_date"]), ("2027-01-20T00:00:00", "2027-01-19"))

        self.assertEqual(self.client.patch(root_url, json={"due_mode": "none"}).status_code, 200)
        leaf = self.client.get(f"/api/tasks/{leaf_id}").json
        self.assertIsNone(leaf["due_at"])
        self.assertEqual(leaf["start_date"], "")
        self.assertEqual(self.client.patch(f"/api/tasks/{child_id}", json={
            "due_mode": "date", "due_at": "2027-02-01",
        }).status_code, 200)
        with self.app.app_context():
            self.assertIsNone(db.session.get(Task, child_id).relative_due_reference_id)


    def test_task_patch_emits_one_batch_socket_update_without_individual_duplicate(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            owner_id = sqlalchemy_inspect(owner).identity[0]
            project = self.create_project(owner, "Realtime")
            project_id = sqlalchemy_inspect(project).identity[0]
            task = self.create_task(project, "Socket task", creator=owner)
            task_id = sqlalchemy_inspect(task).identity[0]

        socket_client_http = self.app.test_client()
        self.login(socket_client_http, owner_id)
        socket_client = socketio.test_client(self.app, flask_test_client=socket_client_http)
        try:
            self.assertTrue(socket_client.is_connected())
            socket_client.emit("join_project", {"project_id": project_id})
            socket_client.get_received()

            response = socket_client_http.patch(
                f"/api/tasks/{task_id}",
                json={"due_mode": "urgent", "due_at": ""},
            )
            self.assertEqual(response.status_code, 200)

            received = socket_client.get_received()
            batch_events = [event for event in received if event["name"] == "tasks_updated"]
            individual_events = [event for event in received if event["name"] == "task_updated"]
            self.assertEqual(len(batch_events), 1)
            self.assertEqual(individual_events, [])
            tasks = batch_events[0]["args"][0]["tasks"]
            self.assertEqual([row["id"] for row in tasks].count(task_id), 1)
            task_payload = next(row for row in tasks if row["id"] == task_id)
            self.assertEqual(task_payload["due_mode"], "urgent")
            self.assertTrue(task_payload["updated_at"])
        finally:
            socket_client.disconnect()

    def test_task_patch_queues_push_and_retries_failed_delivery(self):
        from app.models import TaskPushDelivery, WebPushSubscription
        from app.web_push import deliver_task_web_push

        with self.app.app_context():
            owner = self.create_user("owner@example.com")
            recipient = self.create_user("recipient@example.com")
            project = self.create_project(owner)
            task = self.create_task(project, "Queued push", creator=owner)
            owner_id, task_id, recipient_id = owner.id, task.id, recipient.id
            db.session.add_all([
                ProjectMember(project_id=project.id, user_id=recipient_id),
                Assignment(task_id=task_id, user_id=recipient_id, status="assigned"),
                WebPushSubscription(user_id=recipient_id, endpoint="https://push.example.com/device",
                                    p256dh="p256dh", auth="auth"),
            ])
            db.session.commit()

        self.login(self.client, owner_id)
        with patch.dict(self.app.config, WEB_PUSH_ENABLED=True, WEB_PUSH_PUBLIC_KEY="public",
                        WEB_PUSH_PRIVATE_KEY="private", WEB_PUSH_SUBJECT="mailto:push@example.com"):
            with patch("app.web_push.webpush", side_effect=[OSError("offline"), None]) as send:
                response = self.client.patch(f"/api/tasks/{task_id}", json={"due_mode": "date", "due_at": "2027-01-10"})
                self.assertEqual(response.status_code, 200)
                send.assert_not_called()
                with self.app.app_context():
                    self.assertEqual(TaskPushDelivery.query.one().user_id, recipient_id)
                    with self.assertLogs(self.app.logger, level="ERROR"):
                        deliver_task_web_push()
                    row = TaskPushDelivery.query.one()
                    self.assertEqual(row.attempts, 1)
                    deliver_task_web_push()
                    self.assertEqual(send.call_count, 1)
                    row.available_at = datetime.utcnow() - timedelta(seconds=1)
                    db.session.commit()
                    deliver_task_web_push()
                    self.assertEqual(TaskPushDelivery.query.count(), 0)
                    self.assertEqual(send.call_count, 2)

    def test_task_updated_socket_payload_is_viewer_specific_for_status_meta(self):
        with self.app.app_context():
            owner = self.create_user("owner@example.com", "Owner")
            member = self.create_user("member@example.com", "Member")
            owner_id = sqlalchemy_inspect(owner).identity[0]
            member_id = sqlalchemy_inspect(member).identity[0]
            project = self.create_project(owner, "Realtime", direct_peer=member)
            project_id = sqlalchemy_inspect(project).identity[0]
            task = self.create_task(project, "Socket status task", creator=owner, status="open")
            task_id = sqlalchemy_inspect(task).identity[0]
            self.add_assignment(task, user=owner)
            self.add_assignment(task, user=member)
            task.status_mode = "multi"
            task.per_user_status_enabled = True
            db.session.add(task)
            db.session.flush()
            db.session.add(TaskUserStatus(task_id=task.id, user_id=owner.id, status="open"))
            db.session.add(TaskUserStatus(task_id=task.id, user_id=member.id, status="critical"))
            db.session.commit()

        owner_http = self.app.test_client()
        member_http = self.app.test_client()
        self.login(owner_http, owner_id)
        self.login(member_http, member_id)
        owner_socket = socketio.test_client(self.app, flask_test_client=owner_http)
        member_socket = socketio.test_client(self.app, flask_test_client=member_http)
        try:
            self.assertTrue(owner_socket.is_connected())
            self.assertTrue(member_socket.is_connected())
            owner_socket.emit("join_project", {"project_id": project_id})
            member_socket.emit("join_project", {"project_id": project_id})
            owner_socket.get_received()
            member_socket.get_received()

            with self.app.app_context():
                task = Task.query.get(task_id)
                emit_task_updated(task)

            owner_events = [event for event in owner_socket.get_received() if event["name"] == "task_updated"]
            member_events = [event for event in member_socket.get_received() if event["name"] == "task_updated"]
            self.assertTrue(owner_events, "Expected owner task_updated event")
            self.assertTrue(member_events, "Expected member task_updated event")
            owner_task = owner_events[-1]["args"][0]["task"]
            member_task = member_events[-1]["args"][0]["task"]
            self.assertEqual(owner_task["status_meta"]["my_status"], "open")
            self.assertEqual(member_task["status_meta"]["my_status"], "critical")
            self.assertEqual(owner_task["status_meta"]["task_status"], "open")
            self.assertEqual(member_task["status_meta"]["task_status"], "open")
        finally:
            owner_socket.disconnect()
            member_socket.disconnect()


    def test_email_invite_response_updates_creator_inbox_with_delivery_channels_off(self):
        from app.models import Invite, UserNotificationPreference

        with self.app.app_context():
            owner = self.create_user("creator@example.com")
            project = self.create_project(owner)
            task = self.create_task(project, "Review draft", creator=owner)
            task.info = normalize_info_payload({"meta": {"assignee_mode": "confirm"}}, None)
            assignment = self.add_assignment(task, email="guest@example.com")
            invite = Invite(task_id=task.id, assignment_id=assignment.id, email=assignment.email,
                            token="guest-confirm-token", status="sent")
            pref = UserNotificationPreference(user_id=owner.id, event_key="task_assigned", scope_key="all",
                                              email_enabled=False, push_enabled=False)
            db.session.add_all([invite, pref])
            db.session.commit()
            owner_id = owner.id
        self.login(self.client, owner_id)
        creator = socketio.test_client(self.app, flask_test_client=self.client)
        try:
            creator.get_received()
            guest = self.app.test_client()
            with patch("app.realtime.send_web_push_notification") as push:
                self.assertEqual(guest.post("/invites/guest-confirm-token/quick/accept").status_code, 200)
                self.assertEqual(guest.post("/invites/guest-confirm-token/respond", data={"action": "accept"}).status_code, 200)
                push.assert_not_called()
            updates = [event for event in creator.get_received() if event["name"] == "notification_state"]
            self.assertEqual(len(updates), 1)
            notices = updates[0]["args"][0]["regular_notifications"]
            self.assertEqual([row["preview"] for row in notices], ["guest@example.com confirmed the assignment for Review draft"])
        finally:
            creator.disconnect()

    def test_calendar_feed_includes_only_confirmed_volunteer_assignments(self):
        from app.ui import _calendar_feed_tasks

        with self.app.app_context():
            user = self.create_user("volunteer@example.com")
            project = self.create_project(user)
            task = self.create_task(project, "Volunteer calendar task", creator=user, due_at=datetime.utcnow())
            task.info = normalize_info_payload({"meta": {"assignee_mode": "volunteer"}}, None)
            assignment = self.add_assignment(task, user=user)
            self.assertEqual(_calendar_feed_tasks(user.email), [])
            assignment.volunteered_at = datetime.utcnow()
            db.session.commit()
            self.assertEqual([row.id for row in _calendar_feed_tasks(user.email)], [task.id])
            task.status = "complete"
            db.session.commit()
            self.assertEqual(_calendar_feed_tasks(user.email), [])


    def test_volunteer_invitation_changes_are_included_in_reconnect_updates(self):
        with self.app.app_context():
            user = self.create_user("owner@example.com")
            project = self.create_project(user)
            task = self.create_task(project, "Volunteer reconnect task", creator=user)
            task.info = normalize_info_payload({"meta": {"assignee_mode": "volunteer"}}, None)
            db.session.commit()
            task_id, user_id = task.id, user.id
        self.login(self.client, user_id)
        cursor = self.client.get("/api/dashboard-bootstrap").json["dashboard"]["meta"]["cursor"]
        response = self.client.post("/api/assignments", json={"target_type": "task", "target_id": task_id, "email": "owner@example.com"})
        self.assertEqual(response.status_code, 201)
        assignment_id = response.json["id"]
        changes = self.client.get("/api/dashboard-changes", query_string={"cursor": cursor}).json["dashboard"]
        updated = next(row for row in changes["changes"]["upserts"]["tasks"] if row["id"] == task_id)
        self.assertEqual(updated["volunteer"]["invitee_count"], 1)
        cursor = changes["meta"]["cursor"]
        self.assertEqual(self.client.delete(f"/api/assignments/{assignment_id}").status_code, 200)
        changes = self.client.get("/api/dashboard-changes", query_string={"cursor": cursor}).json["dashboard"]
        updated = next(row for row in changes["changes"]["upserts"]["tasks"] if row["id"] == task_id)
        self.assertEqual(updated["volunteer"]["invitee_count"], 0)


    def test_unlimited_and_confirm_assignments_wait_for_every_invitee(self):
        with self.app.app_context():
            owner = self.create_user('response-owner@example.com')
            member = self.create_user('response-member@example.com')
            project = self.create_project(owner, direct_peer=member)
            owner_id, member_id, project_id = owner.id, member.id, project.id
        member_client = self.app.test_client()
        self.login(self.client, owner_id)
        self.login(member_client, member_id)
        for mode in ('volunteer', 'confirm'):
            with self.subTest(mode=mode):
                response = self.client.post('/api/tasks', json={
                    'project_id': project_id, 'title': 'Every response ' + mode,
                    'assignee_mode': mode,
                    # Confirmation ignores any stored volunteer limit.
                    'volunteers_required': 1 if mode == 'confirm' else None,
                })
                self.assertEqual(response.status_code, 201)
                task_id = response.json['id']
                self.assertIsNone(response.json['task']['volunteer']['required'])
                self.assertEqual(self.client.post(f'/api/tasks/{task_id}/assign_all').status_code, 200)
                self.assertEqual(self.client.patch(f'/api/tasks/{task_id}', json={'status_mode': 'multi'}).status_code, 200)
                self.assertEqual(self.client.post(f'/api/tasks/{task_id}/volunteer').status_code, 200)
                response = self.client.patch(f'/api/tasks/{task_id}', json={'user_status': 'complete', 'status_user_id': owner_id})
                self.assertEqual(response.json['status_meta']['aggregate_state'], 'open')
                response = member_client.post(f'/api/tasks/{task_id}/volunteer')
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json['volunteer']['accepted_count'], 2)
                self.assertEqual(response.json['assignee_mode'], mode)
                inbox = self.client.get('/inbox')
                self.assertEqual(inbox.status_code, 200)
                self.assertIn(b'Assignment confirmed' if mode == 'confirm' else b'Volunteer confirmed', inbox.data)
                # Duplicate responses are idempotent, even beyond a stored limit.
                self.assertEqual(member_client.post(f'/api/tasks/{task_id}/volunteer').json['volunteer']['accepted_count'], 2)
                response = member_client.patch(f'/api/tasks/{task_id}', json={'user_status': 'complete', 'status_user_id': member_id})
                self.assertEqual(response.json['status_meta']['aggregate_state'], 'complete')

    def test_response_assign_all_preserves_existing_volunteers_outside_project_membership(self):
        for mode in ("volunteer", "confirm"):
            with self.subTest(mode=mode), self.app.app_context():
                owner = self.create_user(mode + "-owner@example.com")
                former_member = self.create_user(mode + "-former@example.com")
                project = self.create_project(owner)
                task = self.create_task(project, "Keep confirmed people", creator=owner)
                task.info = normalize_info_payload({"meta": {"assignee_mode": mode}}, None)
                assignment = self.add_assignment(task, user=former_member)
                assignment.volunteered_at = datetime.utcnow()
                db.session.commit()
                task_id, assignment_id = task.id, assignment.id
                self.login(self.client, owner.id)
                for _ in range(2):
                    response = self.client.post(f"/api/tasks/{task_id}/assign_all")
                    self.assertEqual(response.status_code, 200)
                    self.assertIn(assignment_id, [row["id"] for row in response.json["assignments"]])
                    self.assertIn(assignment_id, response.json["volunteer"]["accepted_assignment_ids"])

    def test_reinviting_duplicate_assignment_preserves_volunteer_response_and_invite(self):
        from app.models import Invite
        with self.app.app_context():
            owner = self.create_user("duplicate-owner@example.com")
            project = self.create_project(owner)
            task = self.create_task(project, "Keep response during deduplication", creator=owner)
            task.info = normalize_info_payload({"meta": {"assignee_mode": "volunteer"}}, None)
            primary = self.add_assignment(task, user=owner)
            duplicate = self.add_assignment(task, user=owner)
            duplicate.volunteered_at = datetime.utcnow()
            invite = Invite(task_id=task.id, assignment_id=duplicate.id, email=owner.email,
                            token="preserved-volunteer-invite", status="accepted")
            db.session.add(invite)
            db.session.commit()
            task_id, owner_id, primary_id, invite_id = task.id, owner.id, primary.id, invite.id
        self.login(self.client, owner_id)
        response = self.client.post("/api/assignments", json={
            "target_type": "task", "target_id": task_id, "email": "duplicate-owner@example.com"})
        self.assertEqual(response.status_code, 200)
        response = self.client.get(f"/api/tasks/{task_id}")
        self.assertEqual(response.json["volunteer"]["accepted_count"], 1)
        self.assertEqual(len(response.json["assignments"]), 1)
        with self.app.app_context():
            invite = db.session.get(Invite, invite_id)
            self.assertIsNotNone(invite)
            self.assertEqual(invite.assignment_id, primary_id)

    def test_assign_all_merges_duplicate_responses_and_keeps_invite_links(self):
        from app.models import Invite
        with self.app.app_context():
            owner = self.create_user("group-duplicate@example.com")
            project = self.create_project(owner)
            task = self.create_task(project, "Keep duplicate acceptance", creator=owner)
            task.info = normalize_info_payload({"meta": {"assignee_mode": "confirm"}}, None)
            primary = self.add_assignment(task, user=owner)
            duplicate = self.add_assignment(task, user=owner)
            duplicate.volunteered_at = datetime.utcnow()
            invite = Invite(task_id=task.id, assignment_id=duplicate.id, email=owner.email,
                            token="group-preserved-invite", status="accepted")
            db.session.add(invite)
            db.session.commit()
            task_id, owner_id, primary_id, invite_id = task.id, owner.id, primary.id, invite.id
        self.login(self.client, owner_id)
        response = self.client.post(f"/api/tasks/{task_id}/assign_all")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json["volunteer"]["accepted_assignment_ids"], [primary_id])
        with self.app.app_context():
            self.assertEqual(db.session.get(Invite, invite_id).assignment_id, primary_id)

    def test_optional_volunteer_limit_can_be_cleared_and_still_validates_caps(self):
        with self.app.app_context():
            owner = self.create_user('capacity-owner@example.com')
            project = self.create_project(owner)
            owner_id, project_id = owner.id, project.id
        self.login(self.client, owner_id)
        response = self.client.post('/api/tasks', json={'project_id': project_id, 'title': 'No default cap', 'assignee_mode': 'volunteer'})
        self.assertEqual(response.status_code, 201)
        task_id = response.json['id']
        self.assertIsNone(response.json['task']['volunteers_required'])
        for value in (2, None, 3, ''):
            response = self.client.patch(f'/api/tasks/{task_id}', json={'volunteers_required': value})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json['volunteers_required'], value or None)
        for value in (0, -1, True, 1.5, '2', 2147483648):
            response = self.client.patch(f'/api/tasks/{task_id}', json={'volunteers_required': value})
            self.assertEqual(response.status_code, 400)

    def test_confirm_assignments_calendar_access_locks_and_mode_changes(self):
        from app.ui import _calendar_feed_tasks
        with self.app.app_context():
            owner = self.create_user('confirmation-owner@example.com')
            member = self.create_user('confirmation-member@example.com')
            project = self.create_project(owner, direct_peer=member)
            owner_id, member_id, project_id = owner.id, member.id, project.id
        self.login(self.client, owner_id)
        member_client = self.app.test_client()
        self.login(member_client, member_id)
        response = self.client.post('/api/tasks', json={
            'project_id': project_id, 'title': 'Confirm calendar', 'assignee_mode': 'confirm',
            'assignee_email': 'confirmation-owner@example.com', 'due_mode': 'date', 'due_at': '2027-01-01',
        })
        task_id = response.json['id']
        self.assertEqual(member_client.post(f'/api/tasks/{task_id}/volunteer').status_code, 403)
        with self.app.app_context():
            self.assertEqual(_calendar_feed_tasks('confirmation-owner@example.com'), [])
        self.client.patch(f'/api/tasks/{task_id}', json={'locked': True})
        self.assertEqual(self.client.post(f'/api/tasks/{task_id}/volunteer').status_code, 423)
        self.assertEqual(self.client.post(f'/api/tasks/{task_id}/volunteer/decline').status_code, 423)
        self.client.patch(f'/api/tasks/{task_id}', json={'locked': False})
        response = self.client.post(f'/api/tasks/{task_id}/volunteer')
        self.assertEqual(response.status_code, 200)
        with self.app.app_context():
            self.assertEqual([task.id for task in _calendar_feed_tasks('confirmation-owner@example.com')], [task_id])
        assignment_id = response.json['assignments'][0]['id']
        self.assertEqual(self.client.delete(f'/api/tasks/{task_id}/volunteer/{assignment_id}').json['volunteer']['accepted_count'], 0)
        self.client.post(f'/api/tasks/{task_id}/volunteer')
        self.client.patch(f'/api/tasks/{task_id}', json={'assignee_mode': 'default'})
        response = self.client.patch(f'/api/tasks/{task_id}', json={'assignee_mode': 'confirm'})
        self.assertEqual(response.json['volunteer']['accepted_count'], 0)
        response = self.client.post(f'/api/tasks/{task_id}/volunteer/decline')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json['assignments'], [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
