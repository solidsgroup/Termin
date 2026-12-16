from __future__ import annotations

from datetime import datetime
import secrets

from sqlalchemy import or_

from app.extensions import db
from app.mcp_tokens import revoke_mcp_tokens
from app.models import Assignment, CalendarAccount, CollaboratorProfile, EmailVerification, ExternalIdentity, GroupMember, McpAuthCode, McpToken, Project, ProjectMember, User, UserEmail


def normalize_email(email: str | None) -> str:
    return (email or "").strip().lower()


def find_user_by_email(email: str | None) -> User | None:
    normalized = normalize_email(email)
    if not normalized:
        return None
    alias = UserEmail.query.filter(db.func.lower(UserEmail.email) == normalized).first()
    if alias:
        return User.query.get(alias.user_id)
    user = User.query.filter(db.func.lower(User.email) == normalized).first()
    if user:
        return user

    identity_user_ids = [
        row.user_id
        for row in ExternalIdentity.query.with_entities(ExternalIdentity.user_id)
        .filter(db.func.lower(ExternalIdentity.email) == normalized)
        .distinct()
        .limit(2)
        .all()
    ]
    if len(identity_user_ids) != 1:
        return None
    return User.query.get(identity_user_ids[0])


def find_user_by_external_identity(provider: str, provider_user_id: str | None) -> User | None:
    if not provider_user_id:
        return None
    identity = ExternalIdentity.query.filter_by(provider=provider, provider_user_id=str(provider_user_id)).first()
    if not identity:
        return None
    return User.query.get(identity.user_id)


def ensure_primary_user_email(user: User) -> UserEmail:
    normalized = normalize_email(user.email)
    primary = UserEmail.query.filter_by(user_id=user.id, is_primary=True).first()
    if primary:
        if primary.email != normalized:
            primary.email = normalized
        if user.avatar_url and primary.avatar_url != user.avatar_url:
            primary.avatar_url = user.avatar_url
        return primary

    alias = UserEmail.query.filter(UserEmail.email.ilike(normalized)).first()
    if alias:
        alias.user_id = user.id
        alias.is_primary = True
        alias.email = normalized
        if user.avatar_url and alias.avatar_url != user.avatar_url:
            alias.avatar_url = user.avatar_url
        return alias

    alias = UserEmail(user_id=user.id, email=normalized, avatar_url=user.avatar_url, is_primary=True)
    db.session.add(alias)
    return alias


def list_user_emails(user_id: int) -> list[UserEmail]:
    return UserEmail.query.filter_by(user_id=user_id).order_by(UserEmail.is_primary.desc(), UserEmail.email.asc()).all()


def list_external_identities(user_id: int) -> list[ExternalIdentity]:
    return ExternalIdentity.query.filter_by(user_id=user_id).order_by(ExternalIdentity.provider.asc(), ExternalIdentity.created_at.asc()).all()


def add_user_email(user: User, email: str) -> UserEmail:
    normalized = normalize_email(email)
    if not normalized:
        raise ValueError("Email is required.")
    existing = UserEmail.query.filter(UserEmail.email.ilike(normalized)).first()
    if existing and existing.user_id != user.id:
        raise ValueError("That email is already attached to another account.")
    if User.query.filter(User.email.ilike(normalized), User.id != user.id).first():
        raise ValueError("That email is already the primary email for another account.")
    if existing:
        return existing
    alias = UserEmail(user_id=user.id, email=normalized, is_primary=False)
    db.session.add(alias)
    return alias


def sync_user_avatar_from_primary_email(user: User) -> None:
    primary = UserEmail.query.filter_by(user_id=user.id, is_primary=True).first()
    user.avatar_url = primary.avatar_url if primary and primary.avatar_url else None


def create_email_verification(*, user: User, email: str, purpose: str, source_user: User | None = None) -> EmailVerification:
    normalized = normalize_email(email)
    if not normalized:
        raise ValueError("Email is required.")
    if purpose not in {"add_email", "merge_account"}:
        raise ValueError("Unsupported verification purpose.")

    if purpose == "add_email":
        existing = UserEmail.query.filter(UserEmail.email.ilike(normalized)).first()
        if existing and existing.user_id != user.id:
            raise ValueError("That email is already attached to another account.")
        if User.query.filter(User.email.ilike(normalized), User.id != user.id).first():
            raise ValueError("That email is already the primary email for another account.")
    if purpose == "merge_account":
        if not source_user or source_user.id == user.id:
            raise ValueError("Choose a different account to merge.")

    pending = EmailVerification.query.filter(
        EmailVerification.user_id == user.id,
        EmailVerification.email.ilike(normalized),
        EmailVerification.purpose == purpose,
        EmailVerification.consumed_at.is_(None),
    ).first()
    if pending:
        pending.token = secrets.token_hex(24)
        pending.created_at = datetime.utcnow()
        pending.source_user_id = source_user.id if source_user else None
        return pending

    verification = EmailVerification(
        user_id=user.id,
        source_user_id=source_user.id if source_user else None,
        email=normalized,
        token=secrets.token_hex(24),
        purpose=purpose,
        created_at=datetime.utcnow(),
    )
    db.session.add(verification)
    return verification


def consume_email_verification(token: str) -> EmailVerification | None:
    verification = EmailVerification.query.filter_by(token=token).first()
    if not verification or verification.consumed_at is not None:
        return None
    verification.consumed_at = datetime.utcnow()
    return verification


def set_primary_user_email(user: User, email_id: int) -> None:
    alias = UserEmail.query.filter_by(id=email_id, user_id=user.id).first()
    if not alias:
        raise ValueError("Email not found on this account.")
    UserEmail.query.filter_by(user_id=user.id, is_primary=True).update({"is_primary": False})
    alias.is_primary = True
    user.email = alias.email
    user.avatar_url = alias.avatar_url


def remove_user_email(user: User, email_id: int) -> None:
    alias = UserEmail.query.filter_by(id=email_id, user_id=user.id).first()
    if not alias:
        raise ValueError("Email not found on this account.")
    if alias.is_primary:
        raise ValueError("Choose another primary email before unlinking this one.")

    EmailVerification.query.filter(
        EmailVerification.user_id == user.id,
        EmailVerification.email.ilike(alias.email),
        EmailVerification.consumed_at.is_(None),
    ).delete(synchronize_session=False)
    db.session.delete(alias)


def upsert_external_identity(
    *,
    user: User,
    provider: str,
    provider_user_id: str,
    email: str | None = None,
    display_name: str | None = None,
    avatar_url: str | None = None,
    access_token: str | None = None,
    refresh_token: str | None = None,
    token_expires_at: datetime | None = None,
) -> ExternalIdentity:
    identity = ExternalIdentity.query.filter_by(provider=provider, provider_user_id=str(provider_user_id)).first()
    if identity and identity.user_id != user.id:
        raise ValueError(f"That {provider.title()} account is already linked to another user.")
    if not identity:
        identity = ExternalIdentity(user_id=user.id, provider=provider, provider_user_id=str(provider_user_id))
        db.session.add(identity)

    identity.email = normalize_email(email) if email else identity.email
    if display_name:
        identity.display_name = display_name
    if avatar_url:
        identity.avatar_url = avatar_url
    if access_token:
        identity.access_token = access_token
    if refresh_token:
        identity.refresh_token = refresh_token
    if token_expires_at is not None:
        identity.token_expires_at = token_expires_at
    return identity


def remove_external_identity(user: User, identity_id: int) -> None:
    identity = ExternalIdentity.query.filter_by(id=identity_id, user_id=user.id).first()
    if not identity:
        raise ValueError("Connected account not found.")
    db.session.delete(identity)


def claim_collaborator_profile(
    collaborator: CollaboratorProfile,
    *,
    display_name: str | None = None,
    avatar_url: str | None = None,
) -> User:
    user = User.query.get(collaborator.user_id) if collaborator.user_id else find_user_by_email(collaborator.email)
    if not user:
        user = User(
            email=collaborator.email,
            display_name=display_name or collaborator.display_name,
            avatar_url=avatar_url,
        )
        db.session.add(user)
        db.session.flush()
    else:
        if display_name and not user.display_name:
            user.display_name = display_name
        elif collaborator.display_name and not user.display_name:
            user.display_name = collaborator.display_name
        if avatar_url and not user.avatar_url:
            user.avatar_url = avatar_url

    ensure_primary_user_email(user)
    collaborator.user_id = user.id
    Assignment.query.filter(
        Assignment.email == collaborator.email,
        Assignment.user_id.is_(None),
    ).update({"user_id": user.id}, synchronize_session=False)
    return user


def users_matching_identity(query: str):
    pattern = f"%{normalize_email(query)}%"
    aliases = db.select(UserEmail.user_id).where(UserEmail.email.ilike(pattern))
    return User.query.filter(or_(User.email.ilike(pattern), User.display_name.ilike(pattern), User.id.in_(aliases)))


def search_users_by_identity(query: str, exclude_user_id: int | None = None, limit: int = 10) -> list[User]:
    if not normalize_email(query):
        return []
    users = users_matching_identity(query)
    if exclude_user_id:
        users = users.filter(User.id != exclude_user_id)
    return users.limit(limit).all()


def merge_users(*, target_user: User, source_user: User) -> None:
    if target_user.id == source_user.id:
        raise ValueError("Cannot merge the same account.")

    Project.query.filter_by(owner_id=source_user.id).update({"owner_id": target_user.id})

    for row in ProjectMember.query.filter_by(user_id=source_user.id).all():
        exists = ProjectMember.query.filter_by(project_id=row.project_id, user_id=target_user.id).first()
        if exists:
            db.session.delete(row)
        else:
            row.user_id = target_user.id

    for row in GroupMember.query.filter_by(user_id=source_user.id).all():
        exists = GroupMember.query.filter_by(group_id=row.group_id, user_id=target_user.id).first()
        if exists:
            db.session.delete(row)
        else:
            row.user_id = target_user.id

    Assignment.query.filter_by(user_id=source_user.id).update({"user_id": target_user.id})

    for account in CalendarAccount.query.filter_by(user_id=source_user.id).all():
        existing = CalendarAccount.query.filter_by(user_id=target_user.id, provider=account.provider).first()
        if existing:
            existing.provider_user_id = existing.provider_user_id or account.provider_user_id
            existing.access_token = existing.access_token or account.access_token
            existing.refresh_token = existing.refresh_token or account.refresh_token
            existing.token_expires_at = existing.token_expires_at or account.token_expires_at
            db.session.delete(account)
        else:
            account.user_id = target_user.id

    for identity in ExternalIdentity.query.filter_by(user_id=source_user.id).all():
        existing = ExternalIdentity.query.filter_by(
            user_id=target_user.id,
            provider=identity.provider,
            provider_user_id=identity.provider_user_id,
        ).first()
        if existing:
            existing.email = existing.email or identity.email
            existing.display_name = existing.display_name or identity.display_name
            existing.avatar_url = existing.avatar_url or identity.avatar_url
            existing.access_token = existing.access_token or identity.access_token
            existing.refresh_token = existing.refresh_token or identity.refresh_token
            existing.token_expires_at = existing.token_expires_at or identity.token_expires_at
            db.session.delete(identity)
        else:
            identity.user_id = target_user.id

    # Tokens were granted for the source account only, so they do not carry over.
    McpAuthCode.query.filter_by(user_id=source_user.id).delete()
    revoke_mcp_tokens(McpToken.query.filter_by(user_id=source_user.id))

    ensure_primary_user_email(target_user)
    source_aliases = list_user_emails(source_user.id)
    for alias in source_aliases:
        duplicate = UserEmail.query.filter(UserEmail.email.ilike(alias.email), UserEmail.user_id == target_user.id).first()
        if duplicate:
            if not duplicate.avatar_url and alias.avatar_url:
                duplicate.avatar_url = alias.avatar_url
            db.session.delete(alias)
            continue
        alias.user_id = target_user.id
        alias.is_primary = False

    sync_user_avatar_from_primary_email(target_user)
    db.session.delete(source_user)
