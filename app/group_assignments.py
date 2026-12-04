from app.team_appearance import team_appearance
from app.extensions import db
from app.models import Assignment, Project, ProjectTeamShare, Task, User
from app.team_shares import project_access_user_ids, team_member_user_ids
from app.volunteers import merge_assignment_response
from app.task_status import enable_multi_completion_for_assignees


def group_assignment_candidate_users(task: Task) -> list[User]:
    if not task or not task.project_id:
        return []
    ids = project_access_user_ids(task.project_id)
    return User.query.filter(User.id.in_(ids)).order_by(User.display_name, User.email).all()


def member_payload(user):
    return {"id": user.id, "email": user.email, "display_name": user.display_name, "avatar_url": user.avatar_url}


def serialize_group_assignment_members(task: Task) -> list[dict]:
    return [member_payload(user) for user in group_assignment_candidate_users(task)]


def serialize_assigned_teams(task):
    groups = []
    for team in task.assigned_teams:
        members = User.query.filter(User.id.in_(team_member_user_ids(team.id))).order_by(User.display_name, User.email)
        groups.append({"id": team.id, "name": team.name, "appearance": team_appearance(team), "members": [member_payload(user) for user in members]})
    return groups


def sync_group_task_assignments(task: Task, *, invite_project=False) -> dict:
    ids = project_access_user_ids(task.project_id) if task.assign_group_members or invite_project else set()
    for team in task.assigned_teams:
        ids.update(team_member_user_ids(team.id))
    existing_rows = Assignment.query.filter_by(task_id=task.id).order_by(Assignment.id.asc()).all()
    rows_by_user_id: dict[int, Assignment] = {}
    created: list[Assignment] = []
    deleted: list[Assignment] = []

    for row in existing_rows:
        if row.user_id and row.user_id in rows_by_user_id:
            rows_by_user_id[row.user_id].is_direct |= row.is_direct
            merge_assignment_response(rows_by_user_id[row.user_id], row)
            deleted.append(row)
            continue
        if row.user_id:
            rows_by_user_id[row.user_id] = row

    for user_id, row in rows_by_user_id.items():
        if user_id not in ids and not row.is_direct:
            deleted.append(row)
        elif invite_project and user_id in ids:
            row.is_direct = True

    for user_id in sorted(ids - rows_by_user_id.keys()):
        row = Assignment(task_id=task.id, user_id=user_id, status="assigned", is_direct=invite_project)
        db.session.add(row)
        db.session.flush()
        created.append(row)

    for row in deleted:
        db.session.delete(row)

    if created:
        enable_multi_completion_for_assignees(task)
    return {"created": created, "deleted": deleted}


def available_project_teams(project_id):
    shared_ids = db.select(ProjectTeamShare.team_project_id).where(ProjectTeamShare.project_id == project_id)
    return Project.query.filter(Project.is_team.is_(True), db.or_(Project.id == project_id, Project.id.in_(shared_ids)))


def move_task_assignments(task, project_id):
    if task.project_id == project_id:
        return
    task.project_id = project_id
    if task.assigned_teams or task.assign_group_members:
        eligible = {team.id for team in available_project_teams(project_id)}
        task.assigned_teams[:] = [team for team in task.assigned_teams if team.id in eligible]
        sync_group_task_assignments(task)
