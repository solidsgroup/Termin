"""OAuth sign-in for the MCP server.

Elsewhere Termin is an OAuth *client*: Google, GitHub or Microsoft tells it who
someone is. Here it is the OAuth *provider*: it tells apps such as ChatGPT and
Claude who someone is and gives them a token for /mcp. The person signs in to
Termin as usual, so every existing login method works.

ChatGPT and Claude identify themselves using Client ID Metadata Documents on
sites in MCP_OAUTH_CLIENT_HOSTS. Gemini can use a pre-registered OAuth client.
Other apps can use a personal token.
"""
import re
import secrets
from urllib.parse import unquote_plus, urlencode, urlsplit

from flask import Blueprint, current_app, jsonify, make_response, redirect, render_template, request, session, url_for
import requests

from app.mcp_tokens import create_auth_code, redeem_auth_code, refresh_oauth_token
from app.utils import current_user, public_base_url


mcp_oauth_bp = Blueprint("mcp_oauth", __name__)

CLIENT_FETCH_TIMEOUT = 5
LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1"}
LOOPBACK_PORT = re.compile(r"^(http://(?:localhost|127\.0\.0\.1|\[::1\])):\d{1,5}(?=/)")
CODE_CHALLENGE = re.compile(r"[A-Za-z0-9_-]{43}")
GEMINI_CLIENT_ID = "termin-gemini"
GEMINI_REDIRECT_URI = re.compile(
    r"https://oauth-redirect(?:-sandbox|-test)?\.googleusercontent\.com/[ra]/[A-Za-z0-9][A-Za-z0-9._~-]*"
)


class ClientError(Exception):
    """The app cannot be trusted, so the user must not be sent back to it."""


# --- Discovery ---------------------------------------------------------------


def _configured_values(name: str) -> list[str]:
    return [value.strip() for value in (current_app.config.get(name) or "").split(",") if value.strip()]


def _gemini_redirect_uris() -> list[str]:
    if not current_app.config.get("MCP_GEMINI_CLIENT_SECRET"):
        return []
    return [uri for uri in _configured_values("MCP_GEMINI_REDIRECT_URIS") if GEMINI_REDIRECT_URI.fullmatch(uri)]


@mcp_oauth_bp.get("/.well-known/google-connected-apps")
def google_connected_apps_verification():
    tokens = _configured_values("MCP_GOOGLE_VERIFICATION_TOKENS")
    if not tokens:
        return {"error": "Google Connected Apps verification is not configured"}, 404
    return jsonify({"verification_tokens": tokens})


@mcp_oauth_bp.get("/.well-known/oauth-protected-resource")
@mcp_oauth_bp.get("/.well-known/oauth-protected-resource/mcp")
def protected_resource_metadata():
    return jsonify({
        "resource": _mcp_url(),
        "resource_name": "Termin",
        "authorization_servers": [public_base_url()],
        "bearer_methods_supported": ["header"],
    })


@mcp_oauth_bp.get("/.well-known/oauth-authorization-server")
def authorization_server_metadata():
    issuer = public_base_url()
    auth_methods = ["none"]
    if _gemini_redirect_uris():
        auth_methods += ["client_secret_post", "client_secret_basic"]
    return jsonify({
        "issuer": issuer,
        "authorization_endpoint": issuer + url_for("mcp_oauth.authorize"),
        "token_endpoint": issuer + url_for("mcp_oauth.token"),
        "response_types_supported": ["code"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "code_challenge_methods_supported": ["S256"],
        "token_endpoint_auth_methods_supported": auth_methods,
        "scopes_supported": ["read", "write"],
        "client_id_metadata_document_supported": True,
        "authorization_response_iss_parameter_supported": True,
    })


def _mcp_url() -> str:
    return public_base_url() + url_for("mcp.mcp_endpoint")


def _wrong_resource(values) -> bool:
    """Whether the app asked for a token to something other than /mcp."""
    return any(resource.rstrip("/") != _mcp_url() for resource in values.getlist("resource"))


# --- Asking the user ---------------------------------------------------------


def _fetch_client(client_id: str) -> dict:
    """Resolve a pre-registered client or load its public metadata document."""
    if client_id == GEMINI_CLIENT_ID:
        if redirect_uris := _gemini_redirect_uris():
            return {"name": "Gemini", "host": "gemini.google.com", "redirect_uris": redirect_uris}
        raise ClientError("Gemini sign-in is not configured for this Termin server.")

    allowed_hosts = {host.strip() for host in current_app.config["MCP_OAUTH_CLIENT_HOSTS"].split(",") if host.strip()}
    try:
        url = urlsplit(client_id)
    except ValueError:
        raise ClientError("This app did not identify itself correctly.") from None
    if url.scheme != "https" or url.netloc not in allowed_hosts or len(client_id) > 500:
        raise ClientError(
            "This app is not set up to sign in to Termin. You can connect it with an access token from Settings instead."
        )
    try:
        response = requests.get(client_id, timeout=CLIENT_FETCH_TIMEOUT, allow_redirects=False)
        document = response.json() if response.status_code == 200 else None
    except (requests.RequestException, ValueError):
        document = None
    if (
        not isinstance(document, dict)
        or document.get("client_id") != client_id
        or not isinstance(document.get("client_name"), str)
        or not isinstance(document.get("redirect_uris"), list)
    ):
        raise ClientError("Termin could not check this app's identity. Try connecting again.")
    return {"name": document["client_name"][:100], "host": url.netloc, "redirect_uris": document["redirect_uris"]}


def _check_redirect_uri(client: dict, redirect_uri: str) -> None:
    """Require a registered address. Apps on the user's computer may use any port."""
    def without_port(uri) -> str:
        return LOOPBACK_PORT.sub(r"\1", str(uri))

    if without_port(redirect_uri) not in {without_port(uri) for uri in client["redirect_uris"]}:
        raise ClientError("This app asked to be sent to an address it has not registered.")


def _request_error() -> tuple[str, str] | None:
    if request.args.get("response_type") != "code":
        return "unsupported_response_type", "response_type must be code"
    if request.args.get("code_challenge_method") != "S256" or not CODE_CHALLENGE.fullmatch(request.args.get("code_challenge", "")):
        return "invalid_request", "An S256 code_challenge is required"
    if _wrong_resource(request.args):
        return "invalid_target", f"resource must be {_mcp_url()}"
    return None


def _return_to_client(redirect_uri: str, **result):
    result["iss"] = public_base_url()
    if "state" in request.args:
        result["state"] = request.args["state"]
    response = redirect(redirect_uri + ("&" if "?" in redirect_uri else "?") + urlencode(result), 303)
    response.headers["Cache-Control"] = "no-store"
    return response


def _page(status: int = 200, **context):
    response = make_response(render_template("mcp_authorize.html", **context), status)
    response.headers["Cache-Control"] = "no-store"
    # Another site must not be able to frame this page and trick people into clicking Allow.
    response.headers["Content-Security-Policy"] = "frame-ancestors 'none'"
    response.headers["X-Frame-Options"] = "DENY"
    return response


@mcp_oauth_bp.route("/oauth/authorize", methods=["GET", "POST"])
def authorize():
    """Ask the signed-in user whether an app may act as them.

    The form posts back to the same URL, so both methods check the same request.
    """
    user = current_user()
    if user is None:
        session["login_next"] = request.full_path
        return redirect(url_for("auth.login"))

    client_id, redirect_uri = request.args.get("client_id", ""), request.args.get("redirect_uri", "")
    try:
        client = _fetch_client(client_id)
        _check_redirect_uri(client, redirect_uri)
    except ClientError as error:
        return _page(400, error=str(error))
    if problem := _request_error():
        return _return_to_client(redirect_uri, error=problem[0], error_description=problem[1])

    # The key proves the answer came from our page and not from another site.
    form_key = session.get("mcp_form_key")
    if request.method == "POST" and form_key and request.form.get("form_key") == form_key:
        session.pop("mcp_form_key")
        if request.form.get("decision") != "allow":
            return _return_to_client(redirect_uri, error="access_denied")
        return _return_to_client(redirect_uri, code=create_auth_code(
            user_id=user.id,
            client_id=client_id,
            client_name=client["name"],
            redirect_uri=redirect_uri,
            code_challenge=request.args["code_challenge"],
            can_write=request.form.get("access") == "write",
        ))

    session["mcp_form_key"] = form_key = secrets.token_urlsafe(16)
    redirect_host = urlsplit(redirect_uri).hostname
    return _page(
        client=client,
        user=user,
        form_key=form_key,
        redirect_host=redirect_host,
        on_this_computer=redirect_host in LOOPBACK_HOSTS,
    )


# --- Issuing tokens ----------------------------------------------------------


@mcp_oauth_bp.post("/oauth/token")
def token():
    form = request.form
    client_id, grant_type = form.get("client_id", ""), form.get("grant_type")
    secret = form.get("client_secret", "")
    auth = request.authorization
    basic = auth is not None and auth.type == "basic"
    if basic:
        basic_client_id = unquote_plus(auth.username or "")
        if (
            basic_client_id != GEMINI_CLIENT_ID or (client_id and client_id != basic_client_id)
            or "client_secret" in form
        ):
            return _invalid_client(basic=True)
        client_id, secret = basic_client_id, unquote_plus(auth.password or "")

    if client_id == GEMINI_CLIENT_ID:
        redirect_uris = _gemini_redirect_uris()
        expected = current_app.config.get("MCP_GEMINI_CLIENT_SECRET") or ""
        if not redirect_uris or not secrets.compare_digest(secret.encode(), expected.encode()):
            return _invalid_client(basic=basic)
        if grant_type == "authorization_code" and form.get("redirect_uri") not in redirect_uris:
            return _token_response({"error": "invalid_grant"})

    if _wrong_resource(form):
        body = {"error": "invalid_target"}
    elif grant_type == "authorization_code":
        body = redeem_auth_code(
            form.get("code", ""),
            client_id=client_id,
            redirect_uri=form.get("redirect_uri", ""),
            code_verifier=form.get("code_verifier", ""),
        )
    elif grant_type == "refresh_token":
        body = refresh_oauth_token(form.get("refresh_token", ""), client_id=client_id)
    else:
        body = {"error": "unsupported_grant_type"}
    return _token_response(body or {"error": "invalid_grant"})


def _invalid_client(*, basic: bool):
    response = _token_response({"error": "invalid_client"})
    if basic:
        response.status_code = 401
        response.headers["WWW-Authenticate"] = 'Basic realm="Termin OAuth"'
    return response


def _token_response(body: dict):
    response = jsonify(body)
    response.status_code = 400 if "error" in body else 200
    response.headers["Cache-Control"] = "no-store"
    return response
