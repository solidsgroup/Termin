from __future__ import annotations

from dataclasses import dataclass, field
from collections import OrderedDict
from copy import deepcopy
from hashlib import md5
from datetime import datetime, timedelta, timezone
import re
from threading import Lock, Thread
from time import perf_counter, sleep, monotonic
from urllib.parse import parse_qs, quote, urlparse

import requests
from flask import current_app
from sqlalchemy.orm.attributes import flag_modified

from app.extensions import db
from app.docx_comments import DOCX_MIME, MAX_DOCUMENT_BYTES, read_docx_comments
from app.google_oauth import GOOGLE_DRIVE_SCOPE, GoogleOAuthError, ensure_google_access_token
from app.identity import find_user_by_email, normalize_email
from app.info_utils import load_info_payload, normalize_info_payload
from app.models import (
    Assignment,
    CalendarAccount,
    CollaboratorTaskRead,
    DiscussionEvent,
    ExternalEvent,
    GoogleDriveCommentLink,
    GoogleDriveIntegration,
    Group,
    Invite,
    Task,
    TaskCollaboratorStatus,
    TaskComment,
    TaskFollower,
    TaskNotification,
    TaskPrerequisite,
    TaskUserStatus,
    UserDiscussionActivity,
)


GOOGLE_DRIVE_SPECIALTY_TYPE = "google_drive"
GOOGLE_DRIVE_API_ROOT = "https://www.googleapis.com/drive/v3"
GOOGLE_DRIVE_FULL_SYNC_INTERVAL = timedelta(hours=1)
GOOGLE_DRIVE_SYNC_OVERLAP = timedelta(minutes=2)
_FILE_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{10,255}$")
_TERMIN_DUE_META_KEYS = {
    "due_mode",
    "due_relative_days",
    "due_relative_start_days",
    "due_relative_task_id",
    "start_date",
}
_active_group_ids: set[int] = set()
_active_group_lock = Lock()
_worker_started = False
_docx_cache = OrderedDict()
_docx_cache_lock = Lock()
_DOCX_CACHE_SECONDS = 30
_DOCX_DELETION_DELAY = timedelta(minutes=2)


class GoogleDriveSyncError(RuntimeError):
    pass


class GoogleDriveSyncBusy(GoogleDriveSyncError):
    pass


class _DriveRevisionChanged(GoogleDriveSyncError):
    pass


class GoogleDriveAuthorizationRequired(GoogleDriveSyncError):
    pass


@dataclass(frozen=True)
class GoogleDriveComment:
    comment_id: str
    content: str
    created_at: datetime | None
    modified_at: datetime | None
    resolved: bool
    deleted: bool
    assignee_emails: tuple[str, ...]
    author_name: str
    author_avatar_url: str
    quoted_content: str
    replies: tuple[dict, ...]


@dataclass(frozen=True)
class GoogleDriveFile:
    file_id: str
    name: str
    mime_type: str
    web_view_link: str
    comments: tuple[GoogleDriveComment, ...]
    complete_snapshot: bool = False
    docx_downloaded: bool = False
    docx_checksum_verified: bool = False


@dataclass
class GoogleDriveSyncResult:
    created_tasks: list[Task] = field(default_factory=list)
    updated_tasks: list[Task] = field(default_factory=list)
    deleted_tasks: list[Task] = field(default_factory=list)
    scanned: int = 0
    full_sync: bool = False
    group_changed: bool = False

    def as_dict(self) -> dict:
        return {
            "created": len(self.created_tasks),
            "updated": len(self.updated_tasks),
            "removed": len(self.deleted_tasks),
            "total": len(self.created_tasks) + len(self.updated_tasks),
            "scanned": self.scanned,
            "full_sync": self.full_sync,
        }


def extract_google_drive_file_id(value: str) -> str:
    raw = str(value or "").strip()
    if _FILE_ID_PATTERN.fullmatch(raw):
        return raw
    parsed = urlparse(raw)
    hostname = str(parsed.hostname or "").lower()
    if parsed.scheme != "https" or hostname not in {
        "drive.google.com",
        "docs.google.com",
        "sheets.google.com",
        "slides.google.com",
    }:
        raise GoogleDriveSyncError("Use a Google Drive, Docs, Sheets, or Slides URL.")
    parts = [part for part in parsed.path.split("/") if part]
    file_id = ""
    if "d" in parts:
        index = parts.index("d")
        file_id = parts[index + 1] if index + 1 < len(parts) else ""
    if not file_id:
        file_id = str((parse_qs(parsed.query).get("id") or [""])[0]).strip()
    if not _FILE_ID_PATTERN.fullmatch(file_id):
        raise GoogleDriveSyncError("The Google Drive URL does not contain a valid file ID.")
    return file_id


def _parse_google_datetime(value) -> datetime | None:
    raw = str(value or "").strip()
    if not raw:
        return None
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is not None:
        parsed = parsed.astimezone(timezone.utc).replace(tzinfo=None)
    return parsed


def _google_timestamp(value: datetime) -> str:
    return value.replace(tzinfo=timezone.utc).isoformat().replace("+00:00", "Z")


# Drive can expose mentions as structured addresses or as literal text in Office files.
_EMAIL_ADDRESS = r"[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+"
_EMAIL_MENTION = re.compile(rf"(?<![\w@])@(?:\[({_EMAIL_ADDRESS})\]|({_EMAIL_ADDRESS}))")


def _comment_assignee_emails(payload: dict, replies: tuple[dict, ...]) -> tuple[str, ...]:
    explicit = normalize_email(payload.get("assigneeEmailAddress"))
    addresses = {explicit: None} if explicit else {}
    for item in (payload, *replies):
        if item.get("deleted"):
            continue
        mentioned = item.get("mentionedEmailAddresses")
        emails = list(mentioned) if isinstance(mentioned, list) else []
        for match in _EMAIL_MENTION.finditer(item.get("content") or ""):
            emails.append(match.group(1) or match.group(2))
        for email in emails:
            if normalized := normalize_email(email):
                addresses[normalized] = None
    return tuple(addresses)


def _comment_resolved(row: dict, replies: tuple[dict, ...]) -> bool:
    if "resolved" in row:
        return bool(row["resolved"])
    for reply in reversed(replies):
        if not reply.get("deleted") and reply.get("action") in {"resolve", "reopen"}:
            return reply["action"] == "resolve"
    return False


def _drive_get(account: CalendarAccount, path: str, *, params: dict | None = None, media=False) -> dict | bytes:
    try:
        token = ensure_google_access_token(account, required_scope=GOOGLE_DRIVE_SCOPE)
    except GoogleOAuthError as exc:
        raise GoogleDriveAuthorizationRequired(str(exc)) from exc

    url = GOOGLE_DRIVE_API_ROOT + path
    for attempt in range(2):
        try:
            response = requests.get(
                url,
                headers={"Authorization": f"Bearer {token}", "Accept": "application/octet-stream" if media else "application/json"},
                params=params,
                timeout=(5, 20),
                **({"stream": True} if media else {}),
            )
        except requests.RequestException as exc:
            raise GoogleDriveSyncError("Could not connect to Google Drive.") from exc
        if response.status_code != 401 or attempt:
            break
        response.close()
        account.access_token = None
        account.token_expires_at = None
        try:
            token = ensure_google_access_token(account, required_scope=GOOGLE_DRIVE_SCOPE)
        except GoogleOAuthError as exc:
            raise GoogleDriveAuthorizationRequired(str(exc)) from exc

    if response.status_code in {401, 403}:
        response.close()
        raise GoogleDriveAuthorizationRequired(
            "Termin cannot access this file. Reconnect Google Drive, then choose the file with Google Picker."
        )
    if response.status_code == 404:
        response.close()
        raise GoogleDriveSyncError("The Google Drive file no longer exists or is not accessible.")
    if response.status_code == 429 or response.status_code >= 500:
        response.close()
        raise GoogleDriveSyncError("Google Drive is temporarily unavailable. Termin will retry automatically.")
    if response.status_code >= 400:
        response.close()
        raise GoogleDriveSyncError(f"Google Drive returned HTTP {response.status_code}.")
    if media:
        try:
            content = bytearray()
            for chunk in response.iter_content(65536):
                content.extend(chunk)
                if len(content) > MAX_DOCUMENT_BYTES:
                    raise GoogleDriveSyncError("Word document exceeds the 32 MB comment-import limit.")
            return bytes(content)
        except requests.RequestException as exc:
            raise GoogleDriveSyncError("Could not download Word document comments.") from exc
        finally:
            response.close()
    try:
        payload = response.json()
    except ValueError as exc:
        raise GoogleDriveSyncError("Google Drive returned invalid data.") from exc
    if not isinstance(payload, dict):
        raise GoogleDriveSyncError("Google Drive returned invalid data.")
    return payload


def _fetch_docx_comments(account, file_id, metadata, *, force_download=False):
    revision = (metadata.get('version'), metadata.get('modifiedTime'), metadata.get('md5Checksum'))
    key = (getattr(account, 'id', None), file_id, revision)
    cacheable = any(revision)
    with _docx_cache_lock:
        cached = _docx_cache.get(key) if cacheable else None
        if cached and not force_download and monotonic() - cached[0] < _DOCX_CACHE_SECONDS:
            _docx_cache.move_to_end(key)
            return deepcopy(cached[1]), False
    path = f"/files/{quote(file_id, safe='')}"
    document = _drive_get(account, path, params={'alt': 'media'}, media=True)
    checksum = metadata.get('md5Checksum')
    if checksum and md5(document, usedforsecurity=False).hexdigest() != checksum:
        # Office autosave can serve different revisions from files.get and alt=media.
        revision_id = metadata.get('headRevisionId')
        mismatch = 'The Word download does not match its revision. Termin will retry automatically.'
        if not revision_id:
            raise _DriveRevisionChanged(mismatch)
        revision_path = f"{path}/revisions/{quote(revision_id, safe='')}"
        document = _drive_get(account, revision_path, params={'alt': 'media'}, media=True)
        if md5(document, usedforsecurity=False).hexdigest() != checksum:
            raise _DriveRevisionChanged(mismatch)
    if cacheable:
        after = _drive_get(account, path, params={'fields': 'version,modifiedTime,md5Checksum'})
        if revision != (after.get('version'), after.get('modifiedTime'), after.get('md5Checksum')):
            raise _DriveRevisionChanged('The Word document changed during download. Termin will retry automatically.')
    try:
        comments = read_docx_comments(document)
    except ValueError as exc:
        raise GoogleDriveSyncError(str(exc)) from exc
    if cacheable:
        with _docx_cache_lock:
            _docx_cache[key] = (monotonic(), deepcopy(comments))
            _docx_cache.move_to_end(key)
            while len(_docx_cache) > 16:
                _docx_cache.popitem(last=False)
    return comments, True


def fetch_google_drive_file(
    account: CalendarAccount,
    file_id: str,
    *,
    modified_since: datetime | None = None,
    force_document_download: bool = False,
) -> GoogleDriveFile:
    normalized_file_id = extract_google_drive_file_id(file_id)
    try:
        return _fetch_drive_snapshot(account, normalized_file_id, modified_since, force_document_download)
    except _DriveRevisionChanged:
        # A save raced the poll. Retry against fresh metadata before entering error backoff.
        return _fetch_drive_snapshot(account, normalized_file_id, modified_since, True)


def _fetch_drive_snapshot(
    account: CalendarAccount, normalized_file_id: str, modified_since: datetime | None, force_document_download: bool,
) -> GoogleDriveFile:
    file_payload = _drive_get(
        account,
        f"/files/{quote(normalized_file_id, safe='')}",
        params={"fields": "id,name,mimeType,webViewLink,version,modifiedTime,md5Checksum,headRevisionId"},
    )
    name = str(file_payload.get("name") or "Google Drive file").strip()[:255]
    is_docx = file_payload.get("mimeType") == DOCX_MIME
    # Embedded comments have no incremental API; reconcile the whole snapshot,
    # including Drive comments, so removed Word comments are removed from Termin.
    if is_docx:
        modified_since = None
    web_view_link = str(file_payload.get("webViewLink") or "").strip()
    comments: list[GoogleDriveComment] = []
    docx_downloaded = False
    page_token = ""
    for _ in range(100):
        params = {
            "includeDeleted": "true",
            "pageSize": "100",
            "fields": (
                "nextPageToken,comments(id,content,createdTime,modifiedTime,resolved,deleted,"
                "quotedFileContent(value,mimeType),author(displayName,photoLink,me),assigneeEmailAddress,"
                "mentionedEmailAddresses,"
                "replies(id,content,createdTime,modifiedTime,action,deleted,mentionedEmailAddresses,author(displayName,photoLink,me)))"
            ),
        }
        if modified_since:
            params["startModifiedTime"] = _google_timestamp(modified_since)
        if page_token:
            params["pageToken"] = page_token
        payload = _drive_get(
            account,
            f"/files/{quote(normalized_file_id, safe='')}/comments",
            params=params,
        )
        rows = payload.get("comments") if isinstance(payload.get("comments"), list) else []
        if is_docx and not page_token:
            embedded, docx_downloaded = _fetch_docx_comments(
                account, normalized_file_id, file_payload, force_download=force_document_download)
            rows = rows + embedded
        for row in rows:
            if not isinstance(row, dict) or not str(row.get("id") or "").strip():
                continue
            author = row.get("author") if isinstance(row.get("author"), dict) else {}
            quoted_content = row.get("quotedFileContent") if isinstance(row.get("quotedFileContent"), dict) else {}
            replies = tuple(reply for reply in (row.get("replies") or []) if isinstance(reply, dict))
            comments.append(
                GoogleDriveComment(
                    comment_id=str(row.get("id")).strip(),
                    content=str(row.get("content") or "").strip(),
                    created_at=_parse_google_datetime(row.get("createdTime")),
                    modified_at=_parse_google_datetime(row.get("modifiedTime")),
                    resolved=_comment_resolved(row, replies),
                    deleted=bool(row.get("deleted")),
                    assignee_emails=_comment_assignee_emails(row, replies),
                    author_name=str(author.get("displayName") or "").strip(),
                    author_avatar_url=str(author.get("photoLink") or "").strip(),
                    quoted_content=str(quoted_content.get("value") or "").strip(),
                    replies=replies,
                )
            )
        page_token = str(payload.get("nextPageToken") or "").strip()
        if not page_token:
            break
    else:
        raise GoogleDriveSyncError("This file has too many pages of comments to import.")

    comments.sort(key=lambda comment: (comment.created_at or datetime.min, comment.comment_id))
    return GoogleDriveFile(
        file_id=normalized_file_id,
        name=name or "Google Drive file",
        mime_type=str(file_payload.get("mimeType") or "").strip(),
        web_view_link=web_view_link,
        comments=tuple(comments),
        complete_snapshot=is_docx,
        docx_downloaded=docx_downloaded,
        docx_checksum_verified=docx_downloaded and bool(file_payload.get("md5Checksum")),
    )


def _comment_content(comment: GoogleDriveComment) -> str:
    content = str(comment.content or "")
    cleaned = _EMAIL_MENTION.sub("", content)
    cleaned = re.sub(r"[ \t]{2,}", " ", cleaned)
    cleaned = re.sub(r"(?m)^[ \t]+", "", cleaned)
    return cleaned.strip()


def _comment_title(comment: GoogleDriveComment) -> str:
    for line in _comment_content(comment).splitlines():
        normalized = " ".join(line.split())
        if normalized:
            return normalized[:255]
    return "Google Drive comment"


def _comment_description(comment: GoogleDriveComment) -> str:
    parts = [_comment_content(comment)]
    if comment.quoted_content:
        quoted = "\n".join("> " + line for line in comment.quoted_content.splitlines())
        parts.append("Referenced text:\n\n" + quoted)
    reply_lines: list[str] = []
    for reply in comment.replies:
        if reply.get("deleted"):
            continue
        content = str(reply.get("content") or "").strip()
        if not content:
            continue
        author = reply.get("author") if isinstance(reply.get("author"), dict) else {}
        author_name = str(author.get("displayName") or "Reply").strip()
        reply_lines.append(f"**{author_name}:** {content}")
    if reply_lines:
        parts.append("Replies:\n\n" + "\n\n".join(reply_lines))
    return "\n\n".join(part for part in parts if part).strip()


def _comment_info(comment: GoogleDriveComment, drive_file: GoogleDriveFile, task: Task | None = None) -> str:
    existing_meta = load_info_payload(task.info, task.link).get("meta", {}) if task else {}
    meta = {
        key: existing_meta[key]
        for key in _TERMIN_DUE_META_KEYS
        if key in existing_meta
    }
    meta.setdefault("due_mode", "date" if task and task.due_at else "none")
    meta["google_drive"] = {
        "file_id": drive_file.file_id,
        "file_name": drive_file.name,
        "comment_id": comment.comment_id,
        "comment_modified_at": comment.modified_at.isoformat() if comment.modified_at else None,
        "resolved": comment.resolved,
        "assignee_email": comment.assignee_emails[0] if comment.assignee_emails else None,
        "assignee_emails": list(comment.assignee_emails),
        "author_name": comment.author_name or None,
        "author_avatar_url": comment.author_avatar_url or None,
    }
    if not comment.assignee_emails:
        meta["assignee_mode"] = "none"
    links = [drive_file.web_view_link] if drive_file.web_view_link else []
    return normalize_info_payload({"links": links, "meta": meta}, drive_file.web_view_link or None)


def _sync_comment_assignees(task: Task, emails: tuple[str, ...]) -> bool:
    desired = {}
    for email in emails:
        user = find_user_by_email(email)
        identity = (user.id, "") if user else (None, email)
        desired[identity] = None

    changed = False
    for row in Assignment.query.filter_by(task_id=task.id).order_by(Assignment.id).all():
        identity = (row.user_id, normalize_email(row.email))
        if identity not in desired:
            db.session.delete(row)
            changed = True
            continue
        del desired[identity]
        if row.status != "assigned":
            row.status = "assigned"
            changed = True
    for user_id, email in desired:
        db.session.add(Assignment(task_id=task.id, user_id=user_id, email=email or None, status="assigned"))
    return changed or bool(desired)


def _delete_drive_task(task: Task, link: GoogleDriveCommentLink) -> None:
    task_id = int(task.id)
    TaskNotification.query.filter_by(task_id=task_id).delete(synchronize_session=False)
    TaskComment.query.filter_by(task_id=task_id).delete(synchronize_session=False)
    TaskFollower.query.filter_by(task_id=task_id).delete(synchronize_session=False)
    TaskUserStatus.query.filter_by(task_id=task_id).delete(synchronize_session=False)
    TaskCollaboratorStatus.query.filter_by(task_id=task_id).delete(synchronize_session=False)
    CollaboratorTaskRead.query.filter_by(task_id=task_id).delete(synchronize_session=False)
    ExternalEvent.query.filter_by(task_id=task_id).delete(synchronize_session=False)
    UserDiscussionActivity.query.filter_by(task_id=task_id).delete(synchronize_session=False)
    UserDiscussionActivity.query.filter_by(entity_type="task", entity_id=task_id).delete(synchronize_session=False)
    DiscussionEvent.query.filter_by(task_id=task_id).delete(synchronize_session=False)
    DiscussionEvent.query.filter_by(entity_type="task", entity_id=task_id).delete(synchronize_session=False)
    Invite.query.filter_by(task_id=task_id).delete(synchronize_session=False)
    Assignment.query.filter_by(task_id=task_id).delete(synchronize_session=False)
    TaskPrerequisite.query.filter(
        (TaskPrerequisite.task_id == task_id) | (TaskPrerequisite.prerequisite_task_id == task_id)
    ).delete(synchronize_session=False)
    db.session.delete(link)
    db.session.delete(task)


def apply_google_drive_file(
    group: Group,
    integration: GoogleDriveIntegration,
    drive_file: GoogleDriveFile,
    *,
    actor_user_id: int,
    full_sync: bool,
) -> GoogleDriveSyncResult:
    full_sync = full_sync or drive_file.complete_snapshot
    if not group.id:
        db.session.flush()
    now = datetime.utcnow()
    existing_links = {
        row.comment_id: row
        for row in GoogleDriveCommentLink.query.filter_by(group_id=group.id).all()
    }
    result = GoogleDriveSyncResult(scanned=len(drive_file.comments), full_sync=full_sync)
    seen_ids: set[str] = set()
    max_position = db.session.query(db.func.max(Task.position)).filter_by(group_id=group.id).scalar() or 0

    for index, comment in enumerate(drive_file.comments, start=1):
        seen_ids.add(comment.comment_id)
        link = existing_links.get(comment.comment_id)
        task = db.session.get(Task, link.task_id) if link else None
        if comment.deleted:
            if task and link:
                result.deleted_tasks.append(task)
                _delete_drive_task(task, link)
            elif link:
                db.session.delete(link)
            continue

        created = task is None
        if created:
            max_position += 1
            task = Task(
                project_id=group.project_id,
                group_id=group.id,
                creator_user_id=actor_user_id,
                position=index if full_sync else max_position,
                title=_comment_title(comment),
                status="complete" if comment.resolved else "open",
                status_mode="single",
                owner_calendar_opt_in=False,
            )
            db.session.add(task)
            db.session.flush()
            if link:
                link.task_id = task.id
            else:
                link = GoogleDriveCommentLink(
                    group_id=group.id,
                    task_id=task.id,
                    comment_id=comment.comment_id,
                    last_seen_at=now,
                )
                db.session.add(link)

        desired = {
            "project_id": group.project_id,
            "group_id": group.id,
            "position": index if full_sync else task.position,
            "title": _comment_title(comment),
            "description": _comment_description(comment) or None,
            "description_format": "markdown",
            "info": _comment_info(comment, drive_file, task),
            "link": drive_file.web_view_link or None,
            "locked": True,
            "status": "complete" if comment.resolved else "open",
            "status_mode": "single",
            "per_user_status_enabled": False,
            "assign_group_members": False,
            "owner_calendar_opt_in": False,
        }
        changed = created
        for attribute, value in desired.items():
            if getattr(task, attribute) != value:
                setattr(task, attribute, value)
                changed = True
        if _sync_comment_assignees(task, comment.assignee_emails):
            changed = True
        if changed:
            task.updated_at = now
            if created:
                result.created_tasks.append(task)
            else:
                result.updated_tasks.append(task)
        link.comment_modified_at = comment.modified_at
        link.last_seen_at = now

    if full_sync:
        for comment_id, link in existing_links.items():
            if comment_id in seen_ids:
                continue
            task = db.session.get(Task, link.task_id)
            if task:
                if comment_id.startswith('docx:') and not drive_file.docx_checksum_verified:
                    # Cached omissions are not independent confirmations. Persist
                    # the first observation so restarts cannot bypass the grace period.
                    if not drive_file.docx_downloaded:
                        continue
                    info = load_info_payload(task.info, task.link)
                    meta = info.setdefault('meta', {}).setdefault('google_drive', {})
                    missing_since = _parse_google_datetime(meta.get('missing_since'))
                    if missing_since is None:
                        meta['missing_since'] = now.isoformat()
                        task.info = normalize_info_payload(info, task.link)
                        continue
                    if now - missing_since < _DOCX_DELETION_DELAY:
                        continue
                result.deleted_tasks.append(task)
                _delete_drive_task(task, link)
            else:
                db.session.delete(link)

    old_group_name = group.name
    old_source_url = group.specialty_source_url
    old_sync_error = group.specialty_sync_error
    old_group_updated_at = group.updated_at
    group.name = drive_file.name
    group.specialty_type = GOOGLE_DRIVE_SPECIALTY_TYPE
    group.specialty_source_url = drive_file.web_view_link or group.specialty_source_url
    group.specialty_last_synced_at = now
    group.specialty_last_sync_attempt_at = now
    group.specialty_sync_error = None
    integration.file_name = drive_file.name
    integration.mime_type = drive_file.mime_type
    integration.web_view_link = drive_file.web_view_link or integration.web_view_link
    integration.updated_at = now
    if full_sync:
        integration.last_full_synced_at = now
    result.group_changed = (
        old_group_name != group.name
        or old_source_url != group.specialty_source_url
        or bool(old_sync_error)
    )
    if result.group_changed:
        group.updated_at = now
    elif old_group_updated_at is not None:
        group.updated_at = old_group_updated_at
        flag_modified(group, "updated_at")
    return result


def refresh_google_drive_group(group: Group, *, full_sync: bool | None = None) -> GoogleDriveSyncResult:
    if group.specialty_type != GOOGLE_DRIVE_SPECIALTY_TYPE:
        raise GoogleDriveSyncError("This is not a Google Drive group.")
    integration = GoogleDriveIntegration.query.filter_by(group_id=group.id).first()
    if not integration:
        raise GoogleDriveSyncError("Google Drive connection data is missing for this group.")
    account = CalendarAccount.query.filter_by(
        user_id=integration.authorized_user_id,
        provider="google",
    ).first()
    if not account:
        raise GoogleDriveAuthorizationRequired("Reconnect Google Drive to refresh this group.")
    group_id = int(group.id)
    with _active_group_lock:
        if group_id in _active_group_ids:
            raise GoogleDriveSyncBusy("This Google Drive group is already refreshing.")
        _active_group_ids.add(group_id)
    try:
        now = datetime.utcnow()
        do_full_sync = full_sync if full_sync is not None else (
            integration.last_full_synced_at is None
            or integration.last_full_synced_at <= now - GOOGLE_DRIVE_FULL_SYNC_INTERVAL
        )
        modified_since = None
        if not do_full_sync and group.specialty_last_synced_at:
            modified_since = group.specialty_last_synced_at - GOOGLE_DRIVE_SYNC_OVERLAP
        try:
            drive_file = fetch_google_drive_file(account, integration.file_id, modified_since=modified_since,
                                                force_document_download=full_sync is True)
        except GoogleDriveSyncError as exc:
            attempted_at = datetime.utcnow()
            next_error = str(exc)[:2000]
            old_group_updated_at = group.updated_at
            group.specialty_last_sync_attempt_at = attempted_at
            if str(group.specialty_sync_error or "") != next_error:
                group.specialty_sync_error = next_error
                group.updated_at = attempted_at
            elif old_group_updated_at is not None:
                group.updated_at = old_group_updated_at
                flag_modified(group, "updated_at")
            db.session.commit()
            raise
        result = apply_google_drive_file(
            group,
            integration,
            drive_file,
            actor_user_id=integration.authorized_user_id,
            full_sync=do_full_sync,
        )
        db.session.commit()
        return result
    finally:
        with _active_group_lock:
            _active_group_ids.discard(group_id)


def google_drive_group_metadata(group: Group) -> dict:
    if str(getattr(group, "specialty_type", None) or "").strip().lower() != GOOGLE_DRIVE_SPECIALTY_TYPE:
        return {}
    integration = GoogleDriveIntegration.query.filter_by(group_id=group.id).first()
    last_synced = getattr(group, "specialty_last_synced_at", None)
    last_attempted = getattr(group, "specialty_last_sync_attempt_at", None)
    interval_seconds = int(current_app.config.get("GOOGLE_DRIVE_POLL_INTERVAL_SECONDS", 30))
    return {
        "google_drive": {
            "file_id": integration.file_id if integration else None,
            "file_name": integration.file_name if integration else group.name,
            "mime_type": integration.mime_type if integration else None,
            "source_url": (integration.web_view_link if integration else None) or group.specialty_source_url,
            "authorized_user_id": integration.authorized_user_id if integration else None,
            "last_synced_at": last_synced.isoformat() if last_synced else None,
            "last_attempted_at": last_attempted.isoformat() if last_attempted else None,
            "last_full_synced_at": (
                integration.last_full_synced_at.isoformat()
                if integration and integration.last_full_synced_at
                else None
            ),
            "next_sync_at": (last_attempted + timedelta(seconds=interval_seconds)).isoformat() if last_attempted else None,
            "sync_error": getattr(group, "specialty_sync_error", None),
            "refresh_interval_seconds": interval_seconds,
        }
    }


def emit_google_drive_sync_result(group: Group, result: GoogleDriveSyncResult, *, emit_group: bool = True) -> None:
    from app.realtime import emit_group_updated, emit_task_updated, emit_tasks_updated

    actor_user_id = GoogleDriveIntegration.query.filter_by(group_id=group.id).with_entities(
        GoogleDriveIntegration.authorized_user_id
    ).scalar()
    if emit_group or result.group_changed:
        emit_group_updated(group, actor_user_id=actor_user_id)
    changed_tasks = result.created_tasks + result.updated_tasks
    if changed_tasks:
        emit_tasks_updated(changed_tasks, action="google_drive_synced", actor_user_id=actor_user_id)
    for task in result.deleted_tasks:
        emit_task_updated(
            task,
            action="deleted",
            old_project_id=task.project_id,
            old_group_id=task.group_id,
            actor_user_id=actor_user_id,
        )


def poll_google_drive_integrations() -> int:
    interval_seconds = max(int(current_app.config.get("GOOGLE_DRIVE_POLL_INTERVAL_SECONDS", 30)), 10)
    now = datetime.utcnow()
    cutoff = now - timedelta(seconds=interval_seconds)
    error_cutoff = now - timedelta(seconds=max(300, interval_seconds))
    integration_ids = [
        row[0]
        for row in db.session.query(GoogleDriveIntegration.id)
        .join(Group, Group.id == GoogleDriveIntegration.group_id)
        .filter(
            Group.specialty_type == GOOGLE_DRIVE_SPECIALTY_TYPE,
            (
                Group.specialty_last_sync_attempt_at.is_(None)
                | (Group.specialty_last_sync_attempt_at <= cutoff)
            ),
            (
                Group.specialty_sync_error.is_(None)
                | (Group.specialty_sync_error == "")
                | Group.specialty_last_sync_attempt_at.is_(None)
                | (Group.specialty_last_sync_attempt_at <= error_cutoff)
            ),
        )
        .all()
    ]
    started_at = perf_counter()
    refreshed = 0
    for integration_id in integration_ids:
        integration = db.session.get(GoogleDriveIntegration, integration_id)
        group = db.session.get(Group, integration.group_id) if integration else None
        if not group:
            continue
        previous_error = str(group.specialty_sync_error or "")
        try:
            result = refresh_google_drive_group(group)
            emit_google_drive_sync_result(group, result, emit_group=False)
            refreshed += 1
        except GoogleDriveSyncBusy:
            continue
        except GoogleDriveSyncError:
            if str(group.specialty_sync_error or "") != previous_error:
                from app.realtime import emit_group_updated

                emit_group_updated(group, actor_user_id=integration.authorized_user_id)
            current_app.logger.warning("Google Drive sync failed for group %s", group.id, exc_info=True)
        except Exception:
            db.session.rollback()
            current_app.logger.exception("Unexpected Google Drive sync failure for group %s", group.id)
    duration_ms = (perf_counter() - started_at) * 1000
    if duration_ms >= 250:
        current_app.logger.info("Drive poll took %.0f ms for %d integrations", duration_ms, len(integration_ids))
    return refreshed


def start_google_drive_poll_worker(app) -> None:
    global _worker_started
    if _worker_started or app.config.get("TESTING"):
        return
    if not app.config.get("GOOGLE_CLIENT_ID") or not app.config.get("GOOGLE_CLIENT_SECRET"):
        return
    _worker_started = True
    interval_seconds = max(int(app.config.get("GOOGLE_DRIVE_POLL_INTERVAL_SECONDS", 30)), 10)

    def runner() -> None:
        while True:
            sleep(interval_seconds)
            try:
                with app.app_context():
                    poll_google_drive_integrations()
            except Exception:
                app.logger.exception("Google Drive poll worker failed")

    Thread(target=runner, name="termin-drive-poll", daemon=True).start()
