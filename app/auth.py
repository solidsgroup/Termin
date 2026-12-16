from datetime import datetime, timedelta
from functools import wraps

from flask import Blueprint, current_app, redirect, render_template, request, session, url_for
from werkzeug.security import check_password_hash

from app.extensions import db
from app.identity import (
    add_user_email,
    claim_collaborator_profile,
    ensure_primary_user_email,
    find_user_by_email,
    find_user_by_external_identity,
    normalize_email,
    remove_external_identity,
    sync_user_avatar_from_primary_email,
    upsert_external_identity,
)
from app.models import CollaboratorProfile, User, UserEmail
from app.google_oauth import GOOGLE_CALENDAR_SCOPE, GOOGLE_DRIVE_SCOPE, google_account_has_scope, normalize_google_scopes
from app.oauth import oauth
from app.team_invites import accept_team_invite, pending_team_invite_for_email


auth_bp = Blueprint("auth", __name__)
OWNER_BOOTSTRAP_EMAIL = "brunnels@solids.group"


def _establish_session(user_id: int) -> None:
    session.permanent = True
    session["user_id"] = int(user_id)


def _after_login_redirect():
    """Return to the page that asked for the login, or open the dashboard."""
    return redirect(session.pop("login_next", None) or url_for("ui.dashboard"))


def _can_self_bootstrap_account(email: str | None) -> bool:
    return normalize_email(email) == OWNER_BOOTSTRAP_EMAIL


def _pending_team_invite_allows_account(email: str | None) -> bool:
    return pending_team_invite_for_email(session.get("team_invite_token"), email) is not None


def _accept_pending_team_invite_if_available(user: User) -> None:
    invite = pending_team_invite_for_email(session.get("team_invite_token"), user.email)
    if not invite:
        return
    accept_team_invite(invite, user)
    db.session.commit()
    session.pop("team_invite_token", None)


def _provider_login_error(message: str, *, kind: str | None = None):
    session["auth_error"] = message
    if kind:
        session["auth_error_kind"] = kind
    else:
        session.pop("auth_error_kind", None)
    return redirect(url_for("auth.login"))


def _microsoft_login_error(exc: Exception | None = None):
    detail = " ".join(
        [
            str(request.args.get("error") or ""),
            str(request.args.get("error_description") or ""),
            str(exc or ""),
        ]
    ).lower()
    if (
        "admin consent" in detail
        or "need admin approval" in detail
        or "consent" in detail
        or "aadsts65001" in detail
        or "aadsts90094" in detail
        or "unverified" in detail
    ):
        return _provider_login_error(
            "Your Microsoft organization blocked consent for Termin. Try Google, GitHub, or your password instead, or ask your Microsoft 365 admin to approve the app.",
            kind="microsoft_consent",
        )
    return _provider_login_error("Microsoft sign-in failed. Try Google, GitHub, or your password instead.", kind="microsoft_generic")


def _public_url(endpoint: str, **values) -> str:
    base_url = str(current_app.config.get("PUBLIC_BASE_URL") or "").rstrip("/")
    if base_url:
        return f"{base_url}{url_for(endpoint, **values)}"
    return url_for(endpoint, _external=True, **values)


def _get_or_create_user(email: str, display_name: str | None, avatar_url: str | None):
    normalized_email = normalize_email(email)
    user = find_user_by_email(normalized_email)
    if not user:
        if not _can_self_bootstrap_account(normalized_email) and not _pending_team_invite_allows_account(normalized_email):
            raise ValueError("No account is available for that email yet. Use your invitation email link to claim access first.")
        user = User(email=normalized_email, display_name=display_name, avatar_url=avatar_url)
        db.session.add(user)
    else:
        if display_name and user.display_name != display_name:
            user.display_name = display_name
    db.session.flush()
    primary_email = ensure_primary_user_email(user)
    login_alias = UserEmail.query.filter(UserEmail.email.ilike(normalized_email)).first()
    if normalized_email and normalized_email != user.email:
        try:
            login_alias = add_user_email(user, normalized_email)
        except ValueError:
            login_alias = UserEmail.query.filter(UserEmail.email.ilike(normalized_email)).first()
    if avatar_url and login_alias and login_alias.user_id == user.id and login_alias.avatar_url != avatar_url:
        login_alias.avatar_url = avatar_url
    if primary_email and primary_email.id == (login_alias.id if login_alias else primary_email.id):
        user.avatar_url = primary_email.avatar_url or avatar_url
    else:
        sync_user_avatar_from_primary_email(user)
    db.session.commit()
    return user


def _store_external_identity(
    *,
    user: User,
    provider: str,
    provider_user_id: str | None,
    email: str | None,
    display_name: str | None,
    avatar_url: str | None,
    access_token: str | None = None,
    refresh_token: str | None = None,
    expires_in: int | None = None,
):
    if not provider_user_id:
        return
    token_expires_at = datetime.utcnow() + timedelta(seconds=int(expires_in)) if expires_in else None
    upsert_external_identity(
        user=user,
        provider=provider,
        provider_user_id=str(provider_user_id),
        email=email,
        display_name=display_name,
        avatar_url=avatar_url,
        access_token=access_token,
        refresh_token=refresh_token,
        token_expires_at=token_expires_at,
    )
    if display_name:
        normalized_display_name = display_name.strip()
        if normalized_display_name and (not user.display_name or user.display_name == user.email):
            user.display_name = normalized_display_name
            db.session.flush()


def _attach_provider_identity(
    *,
    user: User,
    provider: str,
    provider_user_id: str | None,
    email: str | None,
    display_name: str | None,
    avatar_url: str | None,
    access_token: str | None = None,
    refresh_token: str | None = None,
    expires_in: int | None = None,
) -> None:
    normalized_email = normalize_email(email)
    identity_user = find_user_by_external_identity(provider, provider_user_id)
    if identity_user and identity_user.id != user.id:
        raise ValueError(f"That {provider.title()} account is already linked to another user.")

    email_user = find_user_by_email(normalized_email) if normalized_email else None
    if email_user and email_user.id != user.id:
        raise ValueError("That email is already attached to another account.")

    if normalized_email:
        ensure_primary_user_email(user)
        if normalized_email != normalize_email(user.email):
            add_user_email(user, normalized_email)

    _store_external_identity(
        user=user,
        provider=provider,
        provider_user_id=provider_user_id,
        email=normalized_email,
        display_name=display_name,
        avatar_url=avatar_url,
        access_token=access_token,
        refresh_token=refresh_token,
        expires_in=expires_in,
    )

    login_alias = UserEmail.query.filter(UserEmail.email.ilike(normalized_email)).first() if normalized_email else None
    if avatar_url and login_alias and login_alias.user_id == user.id:
        login_alias.avatar_url = avatar_url
    sync_user_avatar_from_primary_email(user)


def _link_provider_account(
    *,
    provider: str,
    provider_user_id: str | None,
    email: str | None,
    display_name: str | None,
    avatar_url: str | None,
    access_token: str | None = None,
    refresh_token: str | None = None,
    expires_in: int | None = None,
) -> User:
    link_user_id = session.pop("oauth_link_user_id", None)
    if not link_user_id or session.get("user_id") != link_user_id:
        raise ValueError("Provider linking session expired. Start the link again from the Account page.")

    user = User.query.get(link_user_id)
    if not user:
        raise ValueError("Signed-in account not found.")

    _attach_provider_identity(
        user=user,
        provider=provider,
        provider_user_id=provider_user_id,
        email=email,
        display_name=display_name,
        avatar_url=avatar_url,
        access_token=access_token,
        refresh_token=refresh_token,
        expires_in=expires_in,
    )
    db.session.commit()
    _establish_session(user.id)
    _accept_pending_team_invite_if_available(user)
    return user


def _claim_collaborator_with_provider(
    *,
    provider: str,
    provider_user_id: str | None,
    email: str | None,
    display_name: str | None,
    avatar_url: str | None,
    access_token: str | None = None,
    refresh_token: str | None = None,
    expires_in: int | None = None,
) -> User:
    collaborator_token = session.pop("collaborator_claim_token", None)
    if not collaborator_token:
        raise ValueError("Collaborator claim session expired. Start again from the collaborator portal.")

    collaborator = CollaboratorProfile.query.filter_by(access_token=collaborator_token).first()
    if not collaborator:
        raise ValueError("Collaborator link not found.")

    user = claim_collaborator_profile(
        collaborator,
        display_name=display_name,
        avatar_url=avatar_url,
    )

    normalized_email = normalize_email(email)
    if normalized_email and normalized_email != collaborator.email:
        existing_user = find_user_by_email(normalized_email)
        if existing_user and existing_user.id != user.id:
            raise ValueError("That provider email is already attached to another account.")
        add_user_email(user, normalized_email)

    _store_external_identity(
        user=user,
        provider=provider,
        provider_user_id=provider_user_id,
        email=normalized_email,
        display_name=display_name,
        avatar_url=avatar_url,
        access_token=access_token,
        refresh_token=refresh_token,
        expires_in=expires_in,
    )

    login_alias = UserEmail.query.filter(UserEmail.email.ilike(normalized_email)).first() if normalized_email else None
    if avatar_url and login_alias and login_alias.user_id == user.id:
        login_alias.avatar_url = avatar_url
    sync_user_avatar_from_primary_email(user)
    db.session.commit()
    _establish_session(user.id)
    return user


def _login_with_provider(
    *,
    provider: str,
    provider_user_id: str | None,
    email: str | None,
    display_name: str | None,
    avatar_url: str | None,
    access_token: str | None = None,
    refresh_token: str | None = None,
    expires_in: int | None = None,
) -> User:
    user = find_user_by_external_identity(provider, provider_user_id)
    if not user:
        normalized_email = normalize_email(email)
        if not normalized_email:
            raise ValueError(f"Email not available from {provider.title()}")
        user = _get_or_create_user(
            email=normalized_email,
            display_name=display_name,
            avatar_url=avatar_url,
        )
    _store_external_identity(
        user=user,
        provider=provider,
        provider_user_id=provider_user_id,
        email=email,
        display_name=display_name,
        avatar_url=avatar_url,
        access_token=access_token,
        refresh_token=refresh_token,
        expires_in=expires_in,
    )
    db.session.commit()
    _establish_session(user.id)
    _accept_pending_team_invite_if_available(user)
    return user


def _github_primary_email(token: dict) -> str | None:
    response = oauth.github.get(
        "user/emails",
        token=token,
        headers={"Accept": "application/vnd.github+json"},
    )
    emails = response.json()
    if not isinstance(emails, list):
        return None
    primary_verified = next((row for row in emails if row.get("primary") and row.get("verified") and row.get("email")), None)
    if primary_verified:
        return primary_verified.get("email")
    verified = next((row for row in emails if row.get("verified") and row.get("email")), None)
    if verified:
        return verified.get("email")
    fallback = next((row for row in emails if row.get("email")), None)
    if fallback:
        return fallback.get("email")
    return None


def _microsoft_profile(token: dict) -> tuple[str | None, str | None, str | None, str | None]:
    claims = token.get("userinfo") or {}
    if not claims:
        try:
            claims = oauth.microsoft.parse_id_token(token, claims_options={}) or {}
        except Exception:
            claims = {}
    provider_user_id = claims.get("sub") or claims.get("oid")
    email = claims.get("email") or claims.get("preferred_username")
    display_name = claims.get("name") or email
    avatar_url = None
    return provider_user_id, email, display_name, avatar_url


def login_required(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if not session.get("user_id"):
            return redirect(url_for("auth.login"))
        from app.utils import current_user
        if not current_user():
            session.clear()
            return redirect(url_for("auth.login"))
        return fn(*args, **kwargs)

    return wrapper


@auth_bp.route("/login", methods=["GET", "POST"])
def login():
    error = session.pop("auth_error", None)
    error_kind = session.pop("auth_error_kind", None)
    if request.method == "POST":
        email = request.form.get("email")
        password = request.form.get("password") or ""
        normalized_email = normalize_email(email)
        admin_emails = (current_app.config.get("ADMIN_EMAILS") or "").strip()
        admin_password = current_app.config.get("LOCAL_ADMIN_PASSWORD") or ""
        if admin_emails and admin_password:
            admin_set = {normalize_email(item) for item in admin_emails.split(",") if item.strip()}
            if normalized_email in admin_set and password == admin_password:
                user = find_user_by_email(normalized_email)
                if not user:
                    user = User(email=normalized_email, display_name=normalized_email)
                    db.session.add(user)
                    db.session.flush()
                ensure_primary_user_email(user)
                db.session.commit()
                _establish_session(user.id)
                return _after_login_redirect()
        user = find_user_by_email(email)
        if not user or not user.password_hash or not check_password_hash(user.password_hash, password):
            error = "Invalid email or password."
        else:
            _establish_session(user.id)
            _accept_pending_team_invite_if_available(user)
            return _after_login_redirect()

    if session.get("collaborator_claim_token"):
        error = error or "Finish claiming your collaborator account by setting a password or linking an account."
    if session.get("oauth_link_user_id"):
        error = error or "Finish linking your provider account from the Account page."

    return render_template("login.html", error=error, error_kind=error_kind)


@auth_bp.get("/logout")
def logout():
    session.clear()
    return redirect(url_for("auth.login"))


@auth_bp.get("/login/google")
def login_google():
    session.pop("google_drive_connect_user_id", None)
    session.pop("google_drive_connect_popup", None)
    redirect_uri = _public_url("auth.google_callback")
    return oauth.google.authorize_redirect(
        redirect_uri,
        access_type="offline",
        include_granted_scopes="true",
    )


@auth_bp.get("/connect/google")
@login_required
def connect_google():
    session.pop("google_drive_connect_user_id", None)
    session.pop("google_drive_connect_popup", None)
    session["oauth_link_user_id"] = session.get("user_id")
    redirect_uri = _public_url("auth.google_callback")
    return oauth.google.authorize_redirect(
        redirect_uri,
        access_type="offline",
        include_granted_scopes="true",
    )


@auth_bp.get("/connect/google/drive")
@login_required
def connect_google_drive():
    session.pop("oauth_link_user_id", None)
    session["google_drive_connect_user_id"] = int(session.get("user_id"))
    session["google_drive_connect_popup"] = request.args.get("popup") == "1"
    redirect_uri = _public_url("auth.google_callback")
    return oauth.google.authorize_redirect(
        redirect_uri,
        scope=" ".join(("openid", "email", "profile", GOOGLE_CALENDAR_SCOPE, GOOGLE_DRIVE_SCOPE)),
        access_type="offline",
        include_granted_scopes="true",
        prompt="select_account consent",
    )


@auth_bp.get("/auth/google/callback")
def google_callback():
    token = oauth.google.authorize_access_token()
    userinfo = oauth.google.get("https://openidconnect.googleapis.com/v1/userinfo").json()

    email = userinfo.get("email")
    if not email:
        return "Email not available from Google", 400

    try:
        drive_connect_user_id = session.pop("google_drive_connect_user_id", None)
        drive_connect_popup = bool(session.pop("google_drive_connect_popup", False))
        if drive_connect_user_id is not None:
            if int(session.get("user_id") or 0) != int(drive_connect_user_id):
                return "Google Drive connection session expired", 403
            user = User.query.get(int(drive_connect_user_id))
            if not user:
                return "Termin account not found", 404
            _attach_provider_identity(
                user=user,
                provider="google",
                provider_user_id=userinfo.get("sub"),
                email=email,
                display_name=userinfo.get("name"),
                avatar_url=userinfo.get("picture"),
            )
            account = _upsert_calendar_account(
                user_id=user.id,
                provider="google",
                provider_user_id=userinfo.get("sub"),
                access_token=token.get("access_token"),
                refresh_token=token.get("refresh_token"),
                expires_in=token.get("expires_in"),
                scopes=token.get("scope"),
            )
            if drive_connect_popup:
                return render_template(
                    "google_drive_oauth_complete.html",
                    connected=google_account_has_scope(account, GOOGLE_DRIVE_SCOPE),
                )
            if not google_account_has_scope(account, GOOGLE_DRIVE_SCOPE):
                return "Google Drive permission was not granted", 400
            return redirect(url_for("ui.dashboard"))
        if session.get("collaborator_claim_token"):
            user = _claim_collaborator_with_provider(
                provider="google",
                provider_user_id=userinfo.get("sub"),
                email=email,
                display_name=userinfo.get("name"),
                avatar_url=userinfo.get("picture"),
            )
            _upsert_calendar_account(
                user_id=user.id,
                provider="google",
                provider_user_id=userinfo.get("sub"),
                access_token=token.get("access_token"),
                refresh_token=token.get("refresh_token"),
                expires_in=token.get("expires_in"),
                scopes=token.get("scope"),
            )
            return redirect(url_for("ui.dashboard"))
        if session.get("oauth_link_user_id"):
            user = _link_provider_account(
                provider="google",
                provider_user_id=userinfo.get("sub"),
                email=email,
                display_name=userinfo.get("name"),
                avatar_url=userinfo.get("picture"),
            )
            _upsert_calendar_account(
                user_id=user.id,
                provider="google",
                provider_user_id=userinfo.get("sub"),
                access_token=token.get("access_token"),
                refresh_token=token.get("refresh_token"),
                expires_in=token.get("expires_in"),
                scopes=token.get("scope"),
            )
            return redirect(url_for("ui.account"))

        user = _login_with_provider(
            provider="google",
            provider_user_id=userinfo.get("sub"),
            email=email,
            display_name=userinfo.get("name"),
            avatar_url=userinfo.get("picture"),
        )
    except ValueError as exc:
        return _provider_login_error(str(exc))

    _upsert_calendar_account(
        user_id=user.id,
        provider="google",
        provider_user_id=userinfo.get("sub"),
        access_token=token.get("access_token"),
        refresh_token=token.get("refresh_token"),
        expires_in=token.get("expires_in"),
        scopes=token.get("scope"),
    )

    return _after_login_redirect()

@auth_bp.get("/login/github")
def login_github():
    redirect_uri = _public_url("auth.github_callback")
    return oauth.github.authorize_redirect(redirect_uri)


@auth_bp.get("/connect/github")
@login_required
def connect_github():
    session["oauth_link_user_id"] = session.get("user_id")
    redirect_uri = _public_url("auth.github_callback")
    return oauth.github.authorize_redirect(redirect_uri)


@auth_bp.get("/auth/github/callback")
def github_callback():
    token = oauth.github.authorize_access_token()
    profile = oauth.github.get(
        "user",
        token=token,
        headers={"Accept": "application/vnd.github+json"},
    ).json()
    email = profile.get("email") or _github_primary_email(token)
    avatar_url = profile.get("avatar_url")
    display_name = profile.get("name") or profile.get("login")
    provider_user_id = profile.get("id")

    try:
        if session.get("collaborator_claim_token"):
            _claim_collaborator_with_provider(
                provider="github",
                provider_user_id=provider_user_id,
                email=email,
                display_name=display_name,
                avatar_url=avatar_url,
                access_token=token.get("access_token"),
                refresh_token=token.get("refresh_token"),
                expires_in=token.get("expires_in"),
            )
            return redirect(url_for("ui.dashboard"))
        if session.get("oauth_link_user_id"):
            _link_provider_account(
                provider="github",
                provider_user_id=provider_user_id,
                email=email,
                display_name=display_name,
                avatar_url=avatar_url,
                access_token=token.get("access_token"),
                refresh_token=token.get("refresh_token"),
                expires_in=token.get("expires_in"),
            )
            return redirect(url_for("ui.account"))

        _login_with_provider(
            provider="github",
            provider_user_id=provider_user_id,
            email=email,
            display_name=display_name,
            avatar_url=avatar_url,
            access_token=token.get("access_token"),
            refresh_token=token.get("refresh_token"),
            expires_in=token.get("expires_in"),
        )
    except ValueError as exc:
        return _provider_login_error(str(exc))

    return _after_login_redirect()


@auth_bp.get("/login/microsoft")
def login_microsoft():
    redirect_uri = _public_url("auth.microsoft_callback")
    return oauth.microsoft.authorize_redirect(redirect_uri)


@auth_bp.get("/connect/microsoft")
@login_required
def connect_microsoft():
    session["oauth_link_user_id"] = session.get("user_id")
    redirect_uri = _public_url("auth.microsoft_callback")
    return oauth.microsoft.authorize_redirect(redirect_uri)


@auth_bp.get("/auth/microsoft/callback")
def microsoft_callback():
    try:
        token = oauth.microsoft.authorize_access_token(claims_options={})
    except Exception as exc:
        return _microsoft_login_error(exc)
    provider_user_id, email, display_name, avatar_url = _microsoft_profile(token)

    try:
        if session.get("collaborator_claim_token"):
            _claim_collaborator_with_provider(
                provider="microsoft",
                provider_user_id=provider_user_id,
                email=email,
                display_name=display_name,
                avatar_url=avatar_url,
                access_token=token.get("access_token"),
                refresh_token=token.get("refresh_token"),
                expires_in=token.get("expires_in"),
            )
            return redirect(url_for("ui.dashboard"))
        if session.get("oauth_link_user_id"):
            _link_provider_account(
                provider="microsoft",
                provider_user_id=provider_user_id,
                email=email,
                display_name=display_name,
                avatar_url=avatar_url,
                access_token=token.get("access_token"),
                refresh_token=token.get("refresh_token"),
                expires_in=token.get("expires_in"),
            )
            return redirect(url_for("ui.account"))

        _login_with_provider(
            provider="microsoft",
            provider_user_id=provider_user_id,
            email=email,
            display_name=display_name,
            avatar_url=avatar_url,
            access_token=token.get("access_token"),
            refresh_token=token.get("refresh_token"),
            expires_in=token.get("expires_in"),
        )
    except ValueError as exc:
        return _microsoft_login_error(exc)

    return _after_login_redirect()


@auth_bp.post("/account/identities/<int:identity_id>/unlink")
@login_required
def unlink_external_account(identity_id: int):
    user = User.query.get(session.get("user_id"))
    try:
        remove_external_identity(user, identity_id)
        db.session.commit()
    except ValueError as exc:
        return str(exc), 400
    return redirect(url_for("ui.account"))


def _upsert_calendar_account(
    *,
    user_id: int,
    provider: str,
    provider_user_id: str | None,
    access_token: str | None,
    refresh_token: str | None,
    expires_in: int | None,
    scopes=None,
):
    from app.models import CalendarAccount

    expires_at = None
    if expires_in:
        expires_at = datetime.utcnow().replace(microsecond=0) + timedelta(seconds=expires_in)

    account = CalendarAccount.query.filter_by(user_id=user_id, provider=provider).first()
    if not account:
        account = CalendarAccount(user_id=user_id, provider=provider)
        db.session.add(account)

    granted_scopes = normalize_google_scopes(scopes)
    existing_scopes = normalize_google_scopes(account.scopes)
    same_identity = bool(provider_user_id and account.provider_user_id == provider_user_id)
    # Signing into Termin requests fewer permissions than connecting Drive.
    # Keep the existing integration credentials for the same Google identity.
    if (provider == "google" and same_identity and account.refresh_token
            and granted_scopes and granted_scopes < existing_scopes):
        return account
    if not same_identity:
        account.refresh_token = None
    account.provider_user_id = provider_user_id
    account.access_token = access_token
    account.refresh_token = refresh_token or account.refresh_token
    account.token_expires_at = expires_at
    account.scopes = " ".join(sorted(granted_scopes))
    db.session.commit()
    return account
