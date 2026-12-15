"""Credentials for the MCP server: personal access tokens and OAuth sign-ins."""
from base64 import urlsafe_b64encode
from datetime import datetime, timedelta
from hashlib import sha256
import secrets

from app.extensions import db
from app.models import McpAuthCode, McpRefreshHistory, McpToken, User


TOKEN_PREFIX = "termin_"
LAST_USED_RESOLUTION = timedelta(minutes=5)
CODE_LIFETIME = timedelta(minutes=5)
ACCESS_LIFETIME = timedelta(hours=8)
# How long a client can go unused before the user has to sign in again.
REFRESH_LIFETIME = timedelta(days=90)


def _hash_token(raw_token: str) -> str:
    return sha256(raw_token.encode("utf-8")).hexdigest()


def create_mcp_token(user_id: int, name: str, *, can_write: bool) -> tuple[McpToken, str]:
    """Add a personal token and return it with its secret, which is never stored."""
    raw_token = TOKEN_PREFIX + secrets.token_urlsafe(32)
    token = McpToken(user_id=user_id, name=name, token_hash=_hash_token(raw_token), can_write=can_write)
    db.session.add(token)
    db.session.commit()
    return token, raw_token


def revoke_mcp_tokens(query) -> None:
    """Delete grants and their history, including on SQLite without FK cascades."""
    families = [row.family_id for row in query.all() if row.family_id]
    query.delete(synchronize_session=False)
    if families:
        McpRefreshHistory.query.filter(McpRefreshHistory.family_id.in_(families)).delete(synchronize_session=False)


def authenticate_mcp_token(authorization: str | None) -> McpToken | None:
    """Return the token named by an Authorization header, if it is valid."""
    scheme, _, raw_token = (authorization or "").partition(" ")
    raw_token = raw_token.strip()
    if scheme.lower() != "bearer" or not raw_token.startswith(TOKEN_PREFIX):
        return None
    token = McpToken.query.filter_by(token_hash=_hash_token(raw_token)).first()
    if token is None or db.session.get(User, token.user_id) is None:
        return None
    now = datetime.utcnow()
    if token.expires_at is not None and token.expires_at <= now:
        return None
    if token.last_used_at is None or now - token.last_used_at > LAST_USED_RESOLUTION:
        token.last_used_at = now
        db.session.commit()
    return token


# --- OAuth -------------------------------------------------------------------


def create_auth_code(**fields) -> str:
    """Store what the user approved and return the code that redeems it once."""
    now = datetime.utcnow()
    McpAuthCode.query.filter(McpAuthCode.expires_at <= now).delete()
    raw_code = secrets.token_urlsafe(32)
    db.session.add(McpAuthCode(code_hash=_hash_token(raw_code), expires_at=now + CODE_LIFETIME, **fields))
    db.session.commit()
    return raw_code


def _new_oauth_secrets() -> tuple[dict, dict]:
    """Return the columns to store and the matching secrets to send to the client."""
    access_token = TOKEN_PREFIX + secrets.token_urlsafe(32)
    refresh_token = secrets.token_urlsafe(32)
    columns = {
        "token_hash": _hash_token(access_token),
        "refresh_hash": _hash_token(refresh_token),
        "expires_at": datetime.utcnow() + ACCESS_LIFETIME,
    }
    return columns, {"access_token": access_token, "refresh_token": refresh_token}


def _token_response(raw_tokens: dict, can_write: bool) -> dict:
    return {
        **raw_tokens,
        "token_type": "Bearer",
        "expires_in": int(ACCESS_LIFETIME.total_seconds()),
        "scope": "read write" if can_write else "read",
    }


def redeem_auth_code(raw_code: str, *, client_id: str, redirect_uri: str, code_verifier: str) -> dict | None:
    """Exchange a code for tokens, or return None if the client may not have them."""
    code = McpAuthCode.query.filter_by(code_hash=_hash_token(raw_code)).first()
    if code is None:
        return None
    challenge = urlsafe_b64encode(sha256(code_verifier.encode("utf-8")).digest()).rstrip(b"=").decode()
    valid = (
        code.expires_at > datetime.utcnow()
        and (code.client_id, code.redirect_uri) == (client_id, redirect_uri)
        and secrets.compare_digest(code.code_challenge, challenge)
    )
    columns, raw_tokens = _new_oauth_secrets()
    token = McpToken(
        user_id=code.user_id, name=code.client_name, client_id=code.client_id, can_write=code.can_write, **columns,
    )
    # A code works once, even if two requests arrive together or the first was wrong.
    claimed = McpAuthCode.query.filter_by(id=code.id).delete()
    if not valid or not claimed:
        db.session.commit()
        return None
    db.session.add(token)
    db.session.commit()
    return _token_response(raw_tokens, token.can_write)


def refresh_oauth_token(refresh_token: str, *, client_id: str) -> dict | None:
    """Replace a client's tokens, or return None if it has to sign in again."""
    refresh_hash = _hash_token(refresh_token)
    token = McpToken.query.filter_by(refresh_hash=refresh_hash, client_id=client_id).first()
    if token is None:
        _revoke_replayed_family(refresh_hash, client_id)
        return None
    if token.expires_at + REFRESH_LIFETIME <= datetime.utcnow():
        return None
    can_write = token.can_write
    columns, raw_tokens = _new_oauth_secrets()
    # Matching the old hash again means only one of two simultaneous requests wins.
    replaced = McpToken.query.filter_by(id=token.id, refresh_hash=refresh_hash).update(columns)
    if replaced:
        db.session.add(McpRefreshHistory(
            refresh_hash=refresh_hash, family_id=token.family_id, client_id=client_id,
        ))
        db.session.commit()
        return _token_response(raw_tokens, can_write)
    # A concurrent refresh won. Start a fresh transaction to see its history.
    db.session.rollback()
    _revoke_replayed_family(refresh_hash, client_id)
    return None


def _revoke_replayed_family(refresh_hash: str, client_id: str) -> None:
    used = McpRefreshHistory.query.filter_by(refresh_hash=refresh_hash, client_id=client_id).first()
    if used is not None:
        family_id = used.family_id
        revoke_mcp_tokens(McpToken.query.filter_by(family_id=family_id, client_id=client_id))
        db.session.commit()
