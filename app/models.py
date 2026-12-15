from datetime import date, datetime
import secrets
from sqlalchemy.orm import deferred, validates

from app.extensions import db
from app.info_utils import relative_due_reference_id


class User(db.Model):
    __tablename__ = "users"
    id = db.Column(db.Integer, primary_key=True)
    email = db.Column(db.String(255), unique=True, nullable=False)
    display_name = db.Column(db.String(255))
    avatar_url = db.Column(db.String(1024))
    password_hash = db.Column(db.String(255))
    theme_name = db.Column(db.String(32), nullable=False, default="termin")
    theme_mode = db.Column(db.String(16), nullable=False, default="dark")
    timezone = db.Column(db.String(64), nullable=False, default="UTC")
    notification_email_frequency_seconds = db.Column(db.Integer, nullable=False, default=0)
    notification_email_last_sent_at = db.Column(db.DateTime)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)


class UserEmail(db.Model):
    __tablename__ = "user_emails"
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False)
    email = db.Column(db.String(255), unique=True, nullable=False)
    avatar_url = db.Column(db.String(1024))
    is_primary = db.Column(db.Boolean, default=False, nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)


class UserNotificationPreference(db.Model):
    __tablename__ = "user_notification_preferences"
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False)
    event_key = db.Column(db.String(64), nullable=False)
    scope_key = db.Column(db.String(32), nullable=False, default="default")
    push_enabled = db.Column(db.Boolean, default=True, nullable=False)
    email_enabled = db.Column(db.Boolean, default=False, nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)

    __table_args__ = (
        db.UniqueConstraint("user_id", "event_key", "scope_key", name="uq_user_notification_preferences_user_event_scope"),
    )


class WebPushSubscription(db.Model):
    __tablename__ = "web_push_subscriptions"
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False)
    endpoint = db.Column(db.Text, nullable=False, unique=True)
    p256dh = db.Column(db.Text, nullable=False)
    auth = db.Column(db.Text, nullable=False)
    user_agent = db.Column(db.String(512))
    device_label = db.Column(db.String(255))
    last_seen_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)


class TaskPushDelivery(db.Model):
    __tablename__ = "task_push_deliveries"
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, nullable=False)
    subscription_id = db.Column(db.Integer, nullable=False)
    payload = db.Column(db.Text, nullable=False)
    attempts = db.Column(db.Integer, nullable=False, default=0)
    available_at = db.Column(db.DateTime, nullable=False, index=True, default=datetime.utcnow)


class CalendarFeed(db.Model):
    __tablename__ = "calendar_feeds"
    id = db.Column(db.Integer, primary_key=True)
    email = db.Column(db.String(255), unique=True, nullable=False)
    token = db.Column(db.String(128), unique=True, nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)


class McpToken(db.Model):
    """Lets an MCP client act as a user: a personal token, or a client the user signed in to with OAuth."""
    __tablename__ = "mcp_tokens"
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False, index=True)
    name = db.Column(db.String(100), nullable=False)
    # SHA-256 of the token. The token itself is shown once and never stored.
    token_hash = db.Column(db.String(64), nullable=False, unique=True, index=True)
    can_write = db.Column(db.Boolean, nullable=False, default=False)
    last_used_at = db.Column(db.DateTime)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)
    # Only set for OAuth clients. Personal tokens do not expire.
    client_id = db.Column(db.String(500))
    expires_at = db.Column(db.DateTime)
    refresh_hash = db.Column(db.String(64), unique=True, index=True)
    family_id = db.Column(db.String(64), unique=True, default=lambda: secrets.token_hex(32))


class McpRefreshHistory(db.Model):
    """Consumed refresh hashes retained for replay detection within a grant."""
    __tablename__ = "mcp_refresh_history"
    refresh_hash = db.Column(db.String(64), primary_key=True)
    family_id = db.Column(db.String(64), db.ForeignKey("mcp_tokens.family_id", ondelete="CASCADE"), nullable=False, index=True)
    client_id = db.Column(db.String(500), nullable=False)


class McpAuthCode(db.Model):
    """A one-time code that an OAuth client exchanges for an McpToken."""
    __tablename__ = "mcp_auth_codes"
    id = db.Column(db.Integer, primary_key=True)
    code_hash = db.Column(db.String(64), nullable=False, unique=True, index=True)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False, index=True)
    client_id = db.Column(db.String(500), nullable=False)
    client_name = db.Column(db.String(100), nullable=False)
    redirect_uri = db.Column(db.Text, nullable=False)
    code_challenge = db.Column(db.String(43), nullable=False)
    can_write = db.Column(db.Boolean, nullable=False, default=False)
    expires_at = db.Column(db.DateTime, nullable=False)


class EmailVerification(db.Model):
    __tablename__ = "email_verifications"
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False)
    source_user_id = db.Column(db.Integer, db.ForeignKey("users.id"))
    email = db.Column(db.String(255), nullable=False)
    token = db.Column(db.String(64), unique=True, nullable=False)
    purpose = db.Column(db.String(32), nullable=False)
    consumed_at = db.Column(db.DateTime)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)


class ExternalIdentity(db.Model):
    __tablename__ = "external_identities"
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False)
    provider = db.Column(db.String(32), nullable=False)
    provider_user_id = db.Column(db.String(255), nullable=False)
    email = db.Column(db.String(255))
    display_name = db.Column(db.String(255))
    avatar_url = db.Column(db.String(1024))
    access_token = db.Column(db.Text)
    refresh_token = db.Column(db.Text)
    token_expires_at = db.Column(db.DateTime)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)

    __table_args__ = (
        db.UniqueConstraint("provider", "provider_user_id", name="uq_external_identities_provider_user"),
    )


class Project(db.Model):
    __tablename__ = "projects"
    team_color = db.Column(db.String(7))
    team_icon = db.Column(db.String(40))
    team_image_key = db.Column(db.String(64))
    team_image = db.deferred(db.Column(db.LargeBinary))
    team_use_image = db.Column(db.Boolean)
    team_image_outline = db.Column(db.Boolean, nullable=False, server_default=db.true())
    id = db.Column(db.Integer, primary_key=True)
    name = db.Column(db.String(255), nullable=False)
    owner_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False)
    is_direct = db.Column(db.Boolean, default=False, nullable=False)
    is_team = db.Column(db.Boolean, default=False, nullable=False)
    direct_user_a_id = db.Column(db.Integer, db.ForeignKey("users.id"))
    direct_user_b_id = db.Column(db.Integer, db.ForeignKey("users.id"))
    division_id = db.Column(db.Integer, db.ForeignKey("divisions.id"))
    position = db.Column(db.Integer, default=0, nullable=False)
    default_owner_calendar_opt_in = db.Column(db.Boolean, default=False, nullable=False)
    default_invitee_calendar_opt_in = db.Column(db.Boolean, default=False, nullable=False)
    info = db.Column(db.Text)
    link = db.Column(db.String(1024))
    description = db.Column(db.Text)
    description_format = db.Column(db.String(32), default="markdown")
    start_date = db.Column(db.Date)
    end_date = db.Column(db.Date)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False)


class ProjectSidebarPreference(db.Model):
    __tablename__ = "project_sidebar_preferences"
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False)
    project_id = db.Column(db.Integer, db.ForeignKey("projects.id"), nullable=False)
    division_id = db.Column(db.Integer, db.ForeignKey("divisions.id"))
    position = db.Column(db.Integer, default=0, nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)

    __table_args__ = (
        db.UniqueConstraint("user_id", "project_id", name="uq_project_sidebar_preferences_user_project"),
    )


class ProjectMember(db.Model):
    __tablename__ = "project_members"
    id = db.Column(db.Integer, primary_key=True)
    project_id = db.Column(db.Integer, db.ForeignKey("projects.id"), nullable=False)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)


class ProjectTeamShare(db.Model):
    __tablename__ = "project_team_shares"
    id = db.Column(db.Integer, primary_key=True)
    project_id = db.Column(db.Integer, db.ForeignKey("projects.id"), nullable=False)
    team_project_id = db.Column(db.Integer, db.ForeignKey("projects.id"), nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)

    __table_args__ = (
        db.UniqueConstraint("project_id", "team_project_id", name="uq_project_team_shares_project_team"),
    )


class Division(db.Model):
    __tablename__ = "divisions"
    id = db.Column(db.Integer, primary_key=True)
    owner_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False)
    name = db.Column(db.String(255), nullable=False)
    color = db.Column(db.String(32))
    color_slot = db.Column(db.Integer)
    position = db.Column(db.Integer, default=0, nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False)


class Group(db.Model):
    __tablename__ = "groups"
    id = db.Column(db.Integer, primary_key=True)
    project_id = db.Column(db.Integer, db.ForeignKey("projects.id"), nullable=False)
    name = db.Column(db.String(255), nullable=False)
    view_access = db.Column(db.String(8), nullable=False, server_default="off")
    view_layout = db.Column(db.String(24), nullable=False, server_default="default")
    view_show_title = db.Column(db.Boolean, nullable=False, server_default=db.true())
    public_view_token = db.Column(db.String(43), unique=True, index=True)
    position = db.Column(db.Integer, default=0, nullable=False)
    color = db.Column(db.String(32))
    info = db.Column(db.Text)
    link = db.Column(db.String(1024))
    description = db.Column(db.Text)
    description_format = db.Column(db.String(32), default="markdown")
    specialty_type = db.Column(db.String(32))
    specialty_source_url = db.Column(db.String(2048))
    specialty_last_synced_at = db.Column(db.DateTime)
    specialty_last_sync_attempt_at = db.Column(db.DateTime)
    specialty_sync_error = db.Column(db.Text)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False)


class GroupTemplate(db.Model):
    __tablename__ = "group_templates"
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False)
    title = db.Column(db.String(255), nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False)


class GroupTemplateTask(db.Model):
    __tablename__ = "group_template_tasks"
    id = db.Column(db.Integer, primary_key=True)
    group_template_id = db.Column(db.Integer, db.ForeignKey("group_templates.id"), nullable=False)
    title = db.Column(db.String(255), nullable=False)
    description = db.Column(db.Text)
    position = db.Column(db.Integer, default=0, nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)


class GroupMember(db.Model):
    __tablename__ = "group_members"
    id = db.Column(db.Integer, primary_key=True)
    group_id = db.Column(db.Integer, db.ForeignKey("groups.id"), nullable=False)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)


task_assigned_teams = db.Table(
    "task_assigned_teams",
    db.Column("task_id", db.Integer, db.ForeignKey("tasks.id", ondelete="CASCADE"), primary_key=True),
    db.Column("team_id", db.Integer, db.ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True, index=True),
)


class Task(db.Model):
    __tablename__ = "tasks"
    assigned_teams = db.relationship("Project", secondary=task_assigned_teams, order_by="Project.name", lazy="selectin")
    id = db.Column(db.Integer, primary_key=True)
    project_id = db.Column(db.Integer, db.ForeignKey("projects.id"), nullable=False)
    group_id = db.Column(db.Integer, db.ForeignKey("groups.id"))
    creator_user_id = db.Column(db.Integer, db.ForeignKey("users.id"))
    position = db.Column(db.Integer, default=0, nullable=False)
    title = db.Column(db.String(255), nullable=False)
    description = db.Column(db.Text)
    description_format = db.Column(db.String(32), default="plain")
    info = db.Column(db.Text)
    link = db.Column(db.String(1024))
    due_at = db.Column(db.DateTime)
    relative_due_reference_id = db.Column(db.BigInteger, index=True)
    locked = db.Column(db.Boolean, default=False, nullable=False)
    assignee_email = db.Column(db.String(255))
    status = db.Column(db.String(50), default="open", nullable=False)
    status_mode = db.Column(db.String(32), default="single", nullable=False)
    per_user_status_enabled = db.Column(db.Boolean, default=False, nullable=False)
    assign_group_members = db.Column(db.Boolean, default=False, nullable=False)
    volunteers_required = db.Column(db.Integer, nullable=True)
    owner_calendar_opt_in = db.Column(db.Boolean, default=False, nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False)

    @validates("info")
    def _index_relative_due_reference(self, _key, value):
        self.relative_due_reference_id = relative_due_reference_id(value)
        return value


class TaskUserStatus(db.Model):
    __tablename__ = "task_user_statuses"
    id = db.Column(db.Integer, primary_key=True)
    task_id = db.Column(db.Integer, db.ForeignKey("tasks.id"), nullable=False)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False)
    status = db.Column(db.String(50), nullable=False, default="open")
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)

    __table_args__ = (
        db.UniqueConstraint("task_id", "user_id", name="uq_task_user_statuses_task_user"),
    )


class TaskCollaboratorStatus(db.Model):
    __tablename__ = "task_collaborator_statuses"
    id = db.Column(db.Integer, primary_key=True)
    task_id = db.Column(db.Integer, db.ForeignKey("tasks.id"), nullable=False)
    email = db.Column(db.String(255), nullable=False)
    status = db.Column(db.String(50), nullable=False, default="open")
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)

    __table_args__ = (
        db.UniqueConstraint("task_id", "email", name="uq_task_collaborator_statuses_task_email"),
    )


class TaskCommentFigure(db.Model):
    __tablename__ = "task_comment_figures"
    id = db.Column(db.Integer, primary_key=True)
    comment_id = db.Column(db.Integer, db.ForeignKey("task_comments.id", ondelete="CASCADE"), nullable=False, index=True)
    data = deferred(db.Column(db.LargeBinary, nullable=False))


class TaskComment(db.Model):
    __tablename__ = "task_comments"
    id = db.Column(db.Integer, primary_key=True)
    task_id = db.Column(db.Integer, db.ForeignKey("tasks.id"), nullable=False)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"))
    collaborator_id = db.Column(db.Integer, db.ForeignKey("collaborator_profiles.id"))
    body = db.Column(db.Text, nullable=False)
    figures = db.relationship("TaskCommentFigure", order_by="TaskCommentFigure.id",
                              lazy="selectin", cascade="all, delete-orphan")
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)


class ProjectCommentFigure(db.Model):
    __tablename__ = "project_comment_figures"
    id = db.Column(db.Integer, primary_key=True)
    comment_id = db.Column(db.Integer, db.ForeignKey("project_comments.id", ondelete="CASCADE"), nullable=False, index=True)
    data = deferred(db.Column(db.LargeBinary, nullable=False))


class ProjectComment(db.Model):
    __tablename__ = "project_comments"
    id = db.Column(db.Integer, primary_key=True)
    project_id = db.Column(db.Integer, db.ForeignKey("projects.id"), nullable=False)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False)
    body = db.Column(db.Text, nullable=False)
    figures = db.relationship("ProjectCommentFigure", order_by="ProjectCommentFigure.id",
                              lazy="selectin", cascade="all, delete-orphan")
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)


class GroupCommentFigure(db.Model):
    __tablename__ = "group_comment_figures"
    id = db.Column(db.Integer, primary_key=True)
    comment_id = db.Column(db.Integer, db.ForeignKey("group_comments.id", ondelete="CASCADE"), nullable=False, index=True)
    data = deferred(db.Column(db.LargeBinary, nullable=False))


class GroupComment(db.Model):
    __tablename__ = "group_comments"
    id = db.Column(db.Integer, primary_key=True)
    group_id = db.Column(db.Integer, db.ForeignKey("groups.id"), nullable=False)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False)
    body = db.Column(db.Text, nullable=False)
    figures = db.relationship("GroupCommentFigure", order_by="GroupCommentFigure.id",
                              lazy="selectin", cascade="all, delete-orphan")
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)


class Assignment(db.Model):
    __tablename__ = "assignments"
    is_direct = db.Column(db.Boolean, nullable=False, default=True, server_default=db.true())
    id = db.Column(db.Integer, primary_key=True)
    task_id = db.Column(db.Integer, db.ForeignKey("tasks.id"))
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"))
    email = db.Column(db.String(255))
    status = db.Column(db.String(50), default="assigned", nullable=False)
    # Acceptance timestamp for both volunteer and confirmation assignment modes.
    volunteered_at = db.Column(db.DateTime)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)


class TaskFollower(db.Model):
    __tablename__ = "task_followers"
    id = db.Column(db.Integer, primary_key=True)
    task_id = db.Column(db.Integer, db.ForeignKey("tasks.id"), nullable=False)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)

    __table_args__ = (
        db.UniqueConstraint("task_id", "user_id", name="uq_task_followers_task_user"),
    )


class TaskPrerequisite(db.Model):
    __tablename__ = "task_prerequisites"
    id = db.Column(db.Integer, primary_key=True)
    task_id = db.Column(db.Integer, db.ForeignKey("tasks.id"), nullable=False)
    prerequisite_task_id = db.Column(db.Integer, db.ForeignKey("tasks.id"), nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)

    __table_args__ = (
        db.UniqueConstraint("task_id", "prerequisite_task_id", name="uq_task_prerequisites_task_prerequisite"),
    )


class Invite(db.Model):
    __tablename__ = "invites"
    id = db.Column(db.Integer, primary_key=True)
    task_id = db.Column(db.Integer, db.ForeignKey("tasks.id"))
    assignment_id = db.Column(db.Integer, db.ForeignKey("assignments.id"))
    email = db.Column(db.String(255), nullable=False)
    token = db.Column(db.String(64), unique=True, nullable=False)
    status = db.Column(db.String(50), default="sent", nullable=False)
    calendar_opt_in = db.Column(db.Boolean, default=False, nullable=False)
    calendar_invite_sent_at = db.Column(db.DateTime)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)


class CollaboratorProfile(db.Model):
    __tablename__ = "collaborator_profiles"
    id = db.Column(db.Integer, primary_key=True)
    email = db.Column(db.String(255), unique=True, nullable=False)
    access_token = db.Column(db.String(64), unique=True, nullable=False)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"))
    display_name = db.Column(db.String(255))
    default_calendar_opt_in = db.Column(db.Boolean, default=False, nullable=False)
    notification_preference = db.Column(db.String(24), nullable=False, default="email")
    new_task_notification_preference = db.Column(db.String(24), nullable=False, default="email")
    update_notification_preference = db.Column(db.String(24), nullable=False, default="email")
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)


class CollaboratorTaskRead(db.Model):
    __tablename__ = "collaborator_task_reads"
    id = db.Column(db.Integer, primary_key=True)
    collaborator_id = db.Column(db.Integer, db.ForeignKey("collaborator_profiles.id"), nullable=False)
    task_id = db.Column(db.Integer, db.ForeignKey("tasks.id"), nullable=False)
    last_read_at = db.Column(db.DateTime, nullable=False, default=datetime.utcnow)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)

    __table_args__ = (
        db.UniqueConstraint("collaborator_id", "task_id", name="uq_collaborator_task_reads_collaborator_task"),
    )


class DevMailboxMessage(db.Model):
    __tablename__ = "dev_mailbox_messages"
    id = db.Column(db.Integer, primary_key=True)
    to_email = db.Column(db.String(255), nullable=False)
    from_email = db.Column(db.String(255), nullable=False)
    from_name = db.Column(db.String(255))
    reply_to = db.Column(db.String(255))
    subject = db.Column(db.String(255), nullable=False)
    text_body = db.Column(db.Text, nullable=False)
    html_body = db.Column(db.Text)
    delivery_mode = db.Column(db.String(32), nullable=False, default="captured")
    transport_status = db.Column(db.String(32), nullable=False, default="captured")
    provider_message_id = db.Column(db.String(255))
    transport_details = db.Column(db.Text)
    smtp_host = db.Column(db.String(255))
    smtp_port = db.Column(db.Integer)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)


class TeamInvite(db.Model):
    __tablename__ = "team_invites"
    id = db.Column(db.Integer, primary_key=True)
    team_project_id = db.Column(db.Integer, db.ForeignKey("projects.id"), nullable=False)
    inviter_user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False)
    email = db.Column(db.String(255), nullable=False)
    token = db.Column(db.String(64), unique=True, nullable=False)
    status = db.Column(db.String(32), default="sent", nullable=False)
    accepted_user_id = db.Column(db.Integer, db.ForeignKey("users.id"))
    accepted_at = db.Column(db.DateTime)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)


class TaskNotification(db.Model):
    __tablename__ = "task_notifications"
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False)
    task_id = db.Column(db.Integer, db.ForeignKey("tasks.id"))
    comment_id = db.Column(db.Integer, db.ForeignKey("task_comments.id"))
    kind = db.Column(db.String(32), nullable=False, default="comment")
    notification_data = db.Column(db.Text)
    pinned = db.Column(db.Boolean, nullable=False, default=False)
    read_at = db.Column(db.DateTime)
    emailed_at = db.Column(db.DateTime)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)


class UserDiscussionActivity(db.Model):
    __tablename__ = "user_discussion_activities"
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False)
    entity_type = db.Column(db.String(16), nullable=False)
    entity_id = db.Column(db.Integer, nullable=False)
    task_id = db.Column(db.Integer, db.ForeignKey("tasks.id"))
    project_id = db.Column(db.Integer, db.ForeignKey("projects.id"))
    group_id = db.Column(db.Integer, db.ForeignKey("groups.id"))
    last_comment_id = db.Column(db.Integer, nullable=False)
    last_actor_user_id = db.Column(db.Integer, db.ForeignKey("users.id"))
    last_actor_collaborator_id = db.Column(db.Integer, db.ForeignKey("collaborator_profiles.id"))
    last_preview = db.Column(db.Text)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)

    __table_args__ = (
        db.UniqueConstraint("user_id", "entity_type", "entity_id", name="uq_user_discussion_activities_user_entity"),
    )


class DiscussionEvent(db.Model):
    __tablename__ = "discussion_events"
    id = db.Column(db.Integer, primary_key=True)
    entity_type = db.Column(db.String(16), nullable=False)
    entity_id = db.Column(db.Integer, nullable=False)
    task_id = db.Column(db.Integer, db.ForeignKey("tasks.id"))
    project_id = db.Column(db.Integer, db.ForeignKey("projects.id"))
    group_id = db.Column(db.Integer, db.ForeignKey("groups.id"))
    actor_user_id = db.Column(db.Integer, db.ForeignKey("users.id"))
    kind = db.Column(db.String(32), nullable=False, default="updated")
    body = db.Column(db.Text, nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)


class GitHubSyncState(db.Model):
    __tablename__ = "github_sync_states"
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False, unique=True)
    project_id = db.Column(db.Integer, db.ForeignKey("projects.id"), nullable=False)
    last_synced_at = db.Column(db.DateTime)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)


class GitHubIssueLink(db.Model):
    __tablename__ = "github_issue_links"
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False)
    task_id = db.Column(db.Integer, db.ForeignKey("tasks.id"), nullable=False, unique=True)
    github_issue_id = db.Column(db.String(255), nullable=False)
    item_type = db.Column(db.String(32), nullable=False, default="issue")
    repository_full_name = db.Column(db.String(255), nullable=False)
    issue_number = db.Column(db.Integer, nullable=False)
    issue_url = db.Column(db.String(1024), nullable=False)
    issue_state = db.Column(db.String(32), nullable=False, default="open")
    assignees_json = db.Column(db.Text)
    last_seen_at = db.Column(db.DateTime)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)

    __table_args__ = (
        db.UniqueConstraint("user_id", "github_issue_id", name="uq_github_issue_links_user_issue"),
    )


class CanvasAssignmentLink(db.Model):
    __tablename__ = "canvas_assignment_links"
    id = db.Column(db.Integer, primary_key=True)
    group_id = db.Column(db.Integer, db.ForeignKey("groups.id", ondelete="CASCADE"), nullable=False)
    task_id = db.Column(db.Integer, db.ForeignKey("tasks.id", ondelete="CASCADE"), nullable=False, unique=True)
    canvas_assignment_id = db.Column(db.String(255), nullable=False)
    last_seen_at = db.Column(db.DateTime, nullable=False, default=datetime.utcnow)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)

    __table_args__ = (
        db.UniqueConstraint("group_id", "canvas_assignment_id", name="uq_canvas_assignment_links_group_assignment"),
    )


class GoogleDriveIntegration(db.Model):
    __tablename__ = "google_drive_integrations"
    id = db.Column(db.Integer, primary_key=True)
    group_id = db.Column(db.Integer, db.ForeignKey("groups.id", ondelete="CASCADE"), nullable=False, unique=True)
    authorized_user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False)
    file_id = db.Column(db.String(255), nullable=False)
    file_name = db.Column(db.String(255), nullable=False)
    mime_type = db.Column(db.String(255))
    web_view_link = db.Column(db.String(2048))
    last_full_synced_at = db.Column(db.DateTime)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False)


class GoogleDriveCommentLink(db.Model):
    __tablename__ = "google_drive_comment_links"
    id = db.Column(db.Integer, primary_key=True)
    group_id = db.Column(db.Integer, db.ForeignKey("groups.id", ondelete="CASCADE"), nullable=False)
    task_id = db.Column(db.Integer, db.ForeignKey("tasks.id", ondelete="CASCADE"), nullable=False, unique=True)
    comment_id = db.Column(db.String(255), nullable=False)
    comment_modified_at = db.Column(db.DateTime)
    last_seen_at = db.Column(db.DateTime, nullable=False, default=datetime.utcnow)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)

    __table_args__ = (
        db.UniqueConstraint("group_id", "comment_id", name="uq_google_drive_comment_links_group_comment"),
    )


class CalendarAccount(db.Model):
    __tablename__ = "calendar_accounts"
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("users.id"), nullable=False)
    provider = db.Column(db.String(50), nullable=False)  # google
    provider_user_id = db.Column(db.String(255))
    access_token = db.Column(db.Text)
    refresh_token = db.Column(db.Text)
    token_expires_at = db.Column(db.DateTime)
    scopes = db.Column(db.Text)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)


class ExternalEvent(db.Model):
    __tablename__ = "external_events"
    id = db.Column(db.Integer, primary_key=True)
    task_id = db.Column(db.Integer, db.ForeignKey("tasks.id"), nullable=False)
    provider = db.Column(db.String(50), nullable=False)
    calendar_id = db.Column(db.String(255), nullable=False)
    event_id = db.Column(db.String(255), nullable=False)
    last_sync_at = db.Column(db.DateTime)


class WebhookSubscription(db.Model):
    __tablename__ = "webhook_subscriptions"
    id = db.Column(db.Integer, primary_key=True)
    provider = db.Column(db.String(50), nullable=False)
    resource_id = db.Column(db.String(255), nullable=False)
    channel_id = db.Column(db.String(255))
    expiration = db.Column(db.DateTime)
    created_at = db.Column(db.DateTime, default=datetime.utcnow, nullable=False)
