from base64 import b64encode, urlsafe_b64encode
from datetime import datetime, timedelta
from hashlib import sha256
import unittest
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from sqlalchemy import event
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlencode, urlsplit

from werkzeug.security import generate_password_hash

from tests import test_mcp
from app.extensions import db
from app.identity import merge_users
from app.models import McpAuthCode, McpRefreshHistory, McpToken, User


_Base = test_mcp.McpTestCase.__dict__

ISSUER = "http://localhost:5000"
RESOURCE = ISSUER + "/mcp"
VERIFIER = "v" * 64
CHALLENGE = urlsafe_b64encode(sha256(VERIFIER.encode()).digest()).rstrip(b"=").decode()

# Copies of the documents the vendors publish, reduced to the fields Termin reads.
WEB_APP = {
    "client_id": "https://chatgpt.com/oauth/client.json",
    "client_name": "ChatGPT",
    "redirect_uris": ["https://chatgpt.com/connector_platform_oauth_redirect"],
}
LOCAL_APP = {
    "client_id": "https://claude.ai/oauth/claude-code-client-metadata",
    "client_name": "Claude Code",
    "redirect_uris": ["http://localhost/callback", "http://127.0.0.1/callback"],
}
GEMINI_APP = {
    "client_id": "termin-gemini",
    "redirect_uris": ["https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-test-termin_solids_group"],
}
GEMINI_SECRET = "gemini-test-secret"


def fake_get(url, **kwargs):
    documents = {document["client_id"]: document for document in (WEB_APP, LOCAL_APP)}
    document = documents.get(url)
    return Mock(status_code=200 if document else 404, json=lambda: document)


class McpOAuthTestCase(unittest.TestCase):
    setUpClass = _Base["setUpClass"]
    tearDownClass = _Base["tearDownClass"]
    login, create_user = _Base["login"], _Base["create_user"]
    create_project, create_task = _Base["create_project"], _Base["create_task"]

    def setUp(self):
        _Base["setUp"](self)
        patcher = patch("app.mcp_oauth.requests.get", side_effect=fake_get)
        self.fetch = patcher.start()
        self.addCleanup(patcher.stop)

    def authorize_url(self, app=WEB_APP, **changes):
        params = {
            "response_type": "code",
            "client_id": app["client_id"],
            "redirect_uri": app["redirect_uris"][0],
            "code_challenge": CHALLENGE,
            "code_challenge_method": "S256",
            "state": "a b&c",
            "resource": RESOURCE,
            **changes,
        }
        return "/oauth/authorize?" + urlencode({name: value for name, value in params.items() if value is not None})

    def form_key(self, url):
        page = self.client.get(url)
        self.assertEqual(page.status_code, 200, page.text)
        return page.text.split('name="form_key" value="')[1].split('"')[0]

    def answer(self, url, decision="allow", access="read"):
        data = {"form_key": self.form_key(url), "decision": decision, "access": access}
        return self.result(self.client.post(url, data=data))

    def result(self, response):
        """Return the parameters the app is sent."""
        self.assertEqual(response.status_code, 303, response.text)
        return {name: values[0] for name, values in parse_qs(urlsplit(response.location).query).items()}

    def post_token(self, **form):
        response = self.client.post("/oauth/token", data=form)
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        return response

    def redeem(self, code, app=WEB_APP, **changes):
        return self.post_token(**{
            "grant_type": "authorization_code", "code": code, "client_id": app["client_id"],
            "redirect_uri": app["redirect_uris"][0], "code_verifier": VERIFIER, "resource": RESOURCE, **changes,
        })

    def refresh(self, refresh_token, app=WEB_APP):
        return self.post_token(grant_type="refresh_token", refresh_token=refresh_token, client_id=app["client_id"])

    def connect(self, access="read"):
        self.login(self.client, self.owner_id)
        return self.redeem(self.answer(self.authorize_url(), access=access)["code"]).json

    def mcp_tools(self, access_token):
        """Return the tool names offered to a token, or None if it is rejected."""
        response = self.client.post(
            "/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"}, headers={"Authorization": f"Bearer {access_token}"},
        )
        return None if response.status_code == 401 else {tool["name"] for tool in response.json["result"]["tools"]}

    def test_discovery(self):
        response = self.client.post("/mcp", json={})
        self.assertEqual(response.status_code, 401)
        metadata_url = response.headers["WWW-Authenticate"].split('resource_metadata="')[1].split('"')[0]
        resource = self.client.get(urlsplit(metadata_url).path).json
        self.assertEqual(resource, self.client.get("/.well-known/oauth-protected-resource").json)
        self.assertEqual((resource["resource"], resource["authorization_servers"]), (RESOURCE, [ISSUER]))
        server = self.client.get("/.well-known/oauth-authorization-server").json
        self.assertEqual(server["issuer"], ISSUER)
        self.assertEqual(server["authorization_endpoint"], ISSUER + "/oauth/authorize")
        self.assertEqual(server["token_endpoint"], ISSUER + "/oauth/token")

    def test_google_connected_apps_verification_is_opt_in(self):
        path = "/.well-known/google-connected-apps"
        self.assertEqual(self.client.get(path).status_code, 404)
        with patch.dict(self.app.config, MCP_GOOGLE_VERIFICATION_TOKENS="workspace-one, workspace-two"):
            response = self.client.get(path)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json, {"verification_tokens": ["workspace-one", "workspace-two"]})

    def test_gemini_requires_configuration_and_exact_google_redirect(self):
        self.login(self.client, self.owner_id)
        self.assertEqual(self.client.get(self.authorize_url(GEMINI_APP)).status_code, 400)
        configured = ",".join([
            *GEMINI_APP["redirect_uris"],
            "https://oauth-redirect.googleusercontent.com/r/*",
            "https://oauth-redirect.googleusercontent.com@elsewhere.example/r/abc",
            "https://elsewhere.example/r/abc",
        ])
        with patch.dict(self.app.config, MCP_GEMINI_CLIENT_SECRET=GEMINI_SECRET, MCP_GEMINI_REDIRECT_URIS=configured):
            page = self.client.get(self.authorize_url(GEMINI_APP))
            self.assertEqual(page.status_code, 200)
            self.assertIn("Connect Gemini to Termin", page.text)
            for uri in (
                "https://oauth-redirect.googleusercontent.com/r/other-app",
                GEMINI_APP["redirect_uris"][0] + "?other=1",
                "https://oauth-redirect.googleusercontent.com/r/*",
                "https://oauth-redirect.googleusercontent.com@elsewhere.example/r/abc",
                "https://elsewhere.example/r/abc",
            ):
                with self.subTest(uri=uri):
                    response = self.client.get(self.authorize_url(GEMINI_APP, redirect_uri=uri))
                    self.assertEqual(response.status_code, 400)
                    self.assertNotIn("Location", response.headers)
        self.fetch.assert_not_called()

    def test_gemini_oauth_requires_client_secret_at_exchange_and_refresh(self):
        self.login(self.client, self.owner_id)
        with patch.dict(self.app.config, MCP_GEMINI_CLIENT_SECRET=GEMINI_SECRET,
                        MCP_GEMINI_REDIRECT_URIS=GEMINI_APP["redirect_uris"][0]):
            server = self.client.get("/.well-known/oauth-authorization-server").json
            self.assertEqual(server["token_endpoint_auth_methods_supported"],
                             ["none", "client_secret_post", "client_secret_basic"])
            code = self.answer(self.authorize_url(GEMINI_APP))["code"]
            for secret in ("", "wrong", "\u2603"):
                response = self.redeem(code, GEMINI_APP, client_secret=secret)
                self.assertEqual(response.json, {"error": "invalid_client"})
            # A valid secret is not a substitute for PKCE.
            response = self.redeem(code, GEMINI_APP, client_secret=GEMINI_SECRET, code_verifier="x" * 64)
            self.assertEqual(response.json, {"error": "invalid_grant"})
            code = self.answer(self.authorize_url(GEMINI_APP))["code"]
            response = self.redeem(code, GEMINI_APP, client_secret=GEMINI_SECRET)
            self.assertEqual(response.status_code, 200)
            tokens = response.json
            self.assertEqual(tokens["scope"], "read")
            self.assertIn("list_tasks", self.mcp_tools(tokens["access_token"]))
            self.assertNotIn("create_task", self.mcp_tools(tokens["access_token"]))
            self.assertEqual(self.refresh(tokens["refresh_token"], GEMINI_APP).json, {"error": "invalid_client"})

            refresh = {"grant_type": "refresh_token", "refresh_token": tokens["refresh_token"]}
            authorization = "Basic " + b64encode(f"{GEMINI_APP['client_id']}:{GEMINI_SECRET}".encode()).decode()
            response = self.client.post("/oauth/token", data=refresh, headers={"Authorization": authorization})
            self.assertEqual(response.status_code, 200)
            successor = response.json
            self.assertNotEqual(successor["refresh_token"], tokens["refresh_token"])
            self.assertIsNotNone(self.mcp_tools(successor["access_token"]))
            self.assertEqual(self.refresh(tokens["refresh_token"], GEMINI_APP).json, {"error": "invalid_client"})
            self.assertIsNotNone(self.mcp_tools(successor["access_token"]))
            self.assertEqual(self.post_token(**refresh, client_id=GEMINI_APP["client_id"],
                                             client_secret=GEMINI_SECRET).json, {"error": "invalid_grant"})
            self.assertIsNone(self.mcp_tools(successor["access_token"]))

            code = self.answer(self.authorize_url(GEMINI_APP), access="write")["code"]
            write_tokens = self.redeem(code, GEMINI_APP, client_secret=GEMINI_SECRET).json
            self.assertEqual(write_tokens["scope"], "read write")
            self.assertIn("create_task", self.mcp_tools(write_tokens["access_token"]))
            # A configured Gemini client does not change the public CIMD flow.
            self.assertIsNotNone(self.mcp_tools(self.connect()["access_token"]))

    def test_signing_in_and_connecting(self):
        with self.app.app_context():
            db.session.get(User, self.owner_id).password_hash = generate_password_hash("secret")
            db.session.commit()
        url = self.authorize_url()
        self.assertEqual(self.client.get(url).location, "/login")
        login = self.client.post("/login", data={"email": "owner@example.com", "password": "secret"})
        self.assertEqual(login.location, url)
        page = self.client.get(url)
        for text in ("Connect ChatGPT", "owner@example.com", "return to chatgpt.com"):
            self.assertIn(text, page.text)
        self.assertEqual(page.headers["X-Frame-Options"], "DENY")

        result = self.answer(url, access="write")
        self.assertEqual((result["state"], result["iss"]), ("a b&c", ISSUER))
        tokens = self.redeem(result["code"]).json
        self.assertEqual((tokens["token_type"], tokens["scope"]), ("Bearer", "read write"))
        self.assertIn("create_task", self.mcp_tools(tokens["access_token"]))
        with self.app.app_context():
            stored = McpToken.query.filter_by(client_id=WEB_APP["client_id"]).one()
            self.assertEqual((stored.user_id, stored.name), (self.owner_id, "ChatGPT"))
            self.assertNotIn(tokens["access_token"], stored.token_hash)
            self.assertEqual(McpAuthCode.query.count(), 0)
            stored_id = stored.id
        self.assertIn("ChatGPT", self.client.get("/account?section=mcp").text)
        self.client.post(f"/account/mcp-tokens/{stored_id}/revoke")
        self.assertIsNone(self.mcp_tools(tokens["access_token"]))
        self.assertEqual(self.refresh(tokens["refresh_token"]).json, {"error": "invalid_grant"})
        # Later logins open the dashboard again.
        login = self.client.post("/login", data={"email": "owner@example.com", "password": "secret"})
        self.assertEqual(login.location, "/")

    def test_returning_after_a_provider_login(self):
        url = self.authorize_url()
        self.client.get(url)
        with patch("app.auth.oauth") as oauth:
            oauth.google.authorize_access_token.return_value = {"access_token": "x", "expires_in": 3600}
            oauth.google.get.return_value.json.return_value = {"sub": "1", "email": "owner@example.com", "name": "Owner"}
            self.assertEqual(self.client.get("/auth/google/callback").location, url)
        self.assertIn("owner@example.com", self.client.get(url).text)

    def test_read_only_and_cancel(self):
        tokens = self.connect("read")
        self.assertEqual(tokens["scope"], "read")
        self.assertNotIn("create_task", self.mcp_tools(tokens["access_token"]))
        result = self.answer(self.authorize_url(), decision="deny")
        self.assertEqual(result, {"error": "access_denied", "state": "a b&c", "iss": ISSUER})

    def test_only_our_form_can_approve(self):
        self.login(self.client, self.owner_id)
        url = self.authorize_url()
        self.assertEqual(self.client.post(url, data={"decision": "allow"}).status_code, 200)
        key = self.form_key(url)
        self.assertEqual(self.client.post(url, data={"decision": "allow", "form_key": "wrong"}).status_code, 200)
        self.assertEqual(self.client.post(url, data={"decision": "allow", "form_key": key}).status_code, 200)
        with self.app.app_context():
            self.assertEqual(McpAuthCode.query.count(), 0)

    def test_untrusted_apps_are_never_redirected_to(self):
        self.login(self.client, self.owner_id)
        for client_id in (
            "", "chatgpt", "http://chatgpt.com/oauth/client.json", "https://evil.example/client.json",
            "https://chatgpt.com.evil.example/x", "https://chatgpt.com@evil.example/x", "https://chatgpt.com:8443/x",
            "https://evil.example\\@chatgpt.com/x", "https://[", "https://127.0.0.1/x",
        ):
            with self.subTest(client_id=client_id):
                self.assertEqual(self.client.get(self.authorize_url(client_id=client_id)).status_code, 400)
        self.fetch.assert_not_called()
        self.assertEqual(self.client.get(self.authorize_url(client_id="https://chatgpt.com/other.json")).status_code, 400)
        for document in (None, [], {**WEB_APP, "client_id": "https://chatgpt.com/else"}, {**WEB_APP, "redirect_uris": None}):
            with self.subTest(document=document):
                self.fetch.side_effect = lambda url, **kwargs: Mock(status_code=200, json=lambda: document)
                self.assertEqual(self.client.get(self.authorize_url()).status_code, 400)

    def test_redirect_addresses(self):
        self.login(self.client, self.owner_id)
        for app, redirect_uri, status in (
            (LOCAL_APP, "http://localhost:3118/callback", 200),
            (LOCAL_APP, "http://127.0.0.1:50000/callback", 200),
            (LOCAL_APP, "http://localhost/callback", 200),
            (LOCAL_APP, "http://localhost:3118/other", 400),
            (LOCAL_APP, "https://localhost:3118/callback", 400),
            (LOCAL_APP, "http://localhost:3118@evil.example/callback", 400),
            (LOCAL_APP, "http://localhost.evil.example/callback", 400),
            (WEB_APP, "https://chatgpt.com:444/connector_platform_oauth_redirect", 400),
            (WEB_APP, "https://chatgpt.com/connector_platform_oauth_redirect/..", 400),
            (WEB_APP, "", 400),
        ):
            with self.subTest(redirect_uri=redirect_uri):
                page = self.client.get(self.authorize_url(app, redirect_uri=redirect_uri))
                self.assertEqual(page.status_code, status)
                self.assertEqual("on this computer" in page.text, status == 200)

    def test_bad_requests_are_reported_to_the_app(self):
        self.login(self.client, self.owner_id)
        for changes, error in (
            ({"response_type": "token"}, "unsupported_response_type"),
            ({"code_challenge": None}, "invalid_request"),
            ({"code_challenge_method": "plain"}, "invalid_request"),
            ({"resource": "https://elsewhere.example/mcp"}, "invalid_target"),
        ):
            with self.subTest(changes=changes):
                result = self.result(self.client.get(self.authorize_url(**changes)))
                self.assertEqual((result["error"], result["iss"]), (error, ISSUER))

    def test_codes_are_bound_to_the_request_and_work_once(self):
        self.login(self.client, self.owner_id)
        for changes in (
            {"code_verifier": "w" * 64},
            {"client_id": LOCAL_APP["client_id"]},
            {"redirect_uri": "https://chatgpt.com/else"},
        ):
            with self.subTest(changes=changes):
                code = self.answer(self.authorize_url())["code"]
                response = self.redeem(code, **changes)
                self.assertEqual((response.status_code, response.json), (400, {"error": "invalid_grant"}))
                self.assertEqual(self.redeem(code).status_code, 400)
        code = self.answer(self.authorize_url())["code"]
        self.assertEqual(self.redeem(code, resource="https://elsewhere.example").json, {"error": "invalid_target"})
        self.assertEqual(self.redeem(code).status_code, 200)
        self.assertEqual(self.redeem(code).status_code, 400)
        code = self.answer(self.authorize_url())["code"]
        with self.app.app_context():
            McpAuthCode.query.update({"expires_at": datetime.utcnow()})
            db.session.commit()
        self.assertEqual(self.redeem(code).status_code, 400)
        self.assertEqual(self.post_token(grant_type="password").json, {"error": "unsupported_grant_type"})
        self.assertEqual(self.post_token().status_code, 400)

    def test_tokens_expire_and_refresh(self):
        first = self.connect("write")
        with self.app.app_context():
            McpToken.query.filter(McpToken.client_id.isnot(None)).update({"expires_at": datetime.utcnow()})
            db.session.commit()
        self.assertIsNone(self.mcp_tools(first["access_token"]))
        self.assertEqual(self.refresh(first["refresh_token"], LOCAL_APP).status_code, 400)
        second = self.refresh(first["refresh_token"]).json
        self.assertEqual(second["scope"], "read write")
        self.assertIn("create_task", self.mcp_tools(second["access_token"]))
        self.assertIsNone(self.mcp_tools(second["refresh_token"]))
        with self.app.app_context():
            McpToken.query.filter(McpToken.client_id.isnot(None)).update({"expires_at": datetime.utcnow() - timedelta(days=91)})
            db.session.commit()
        self.assertEqual(self.refresh(second["refresh_token"]).status_code, 400)

    def test_disconnect_removes_refresh_history(self):
        first = self.connect()
        successor = self.refresh(first["refresh_token"]).json
        with self.app.app_context():
            token_id = McpToken.query.filter(McpToken.client_id.isnot(None)).one().id
            self.assertEqual(McpRefreshHistory.query.count(), 1)
        self.client.post(f"/account/mcp-tokens/{token_id}/revoke")
        with self.app.app_context():
            self.assertEqual(McpRefreshHistory.query.count(), 0)
        self.assertIsNone(self.mcp_tools(successor["access_token"]))
        self.assertEqual(self.refresh(successor["refresh_token"]).status_code, 400)

    def test_concurrent_refresh_revokes_winning_successor(self):
        first = self.connect("write")
        barrier = Barrier(2)
        with self.app.app_context():
            engine = db.engine

        def before_update(conn, cursor, statement, parameters, context, executemany):
            if statement.startswith("UPDATE mcp_tokens SET") and "refresh_hash" in statement:
                barrier.wait(timeout=10)

        def refresh():
            with self.app.test_client() as client:
                return client.post("/oauth/token", data={
                    "grant_type": "refresh_token", "refresh_token": first["refresh_token"],
                    "client_id": WEB_APP["client_id"],
                })

        event.listen(engine, "before_cursor_execute", before_update)
        try:
            with ThreadPoolExecutor(max_workers=2) as executor:
                responses = list(executor.map(lambda _: refresh(), range(2)))
        finally:
            event.remove(engine, "before_cursor_execute", before_update)
        self.assertEqual(sorted(r.status_code for r in responses), [200, 400])
        winner = next(r.json for r in responses if r.status_code == 200)
        self.assertIsNone(self.mcp_tools(winner["access_token"]))
        self.assertEqual(self.refresh(winner["refresh_token"]).status_code, 400)

    def test_refresh_replay_revokes_entire_family_only(self):
        first = self.connect("write")
        unrelated = self.connect("read")
        second = self.refresh(first["refresh_token"]).json
        third = self.refresh(second["refresh_token"]).json
        # Neither a wrong client nor a random token can revoke this grant.
        self.assertEqual(self.refresh(first["refresh_token"], LOCAL_APP).status_code, 400)
        self.assertEqual(self.refresh("unknown-token").status_code, 400)
        self.assertIsNotNone(self.mcp_tools(third["access_token"]))
        self.assertEqual(self.refresh(first["refresh_token"]).json, {"error": "invalid_grant"})
        for tokens in (first, second, third):
            self.assertIsNone(self.mcp_tools(tokens["access_token"]))
            self.assertEqual(self.refresh(tokens["refresh_token"]).status_code, 400)
        self.assertIsNotNone(self.mcp_tools(unrelated["access_token"]))
        self.assertEqual(self.refresh(unrelated["refresh_token"]).status_code, 200)
        # Personal access tokens are not affected.
        self.assertIsNotNone(self.mcp_tools(self.token))

    def test_merging_accounts_cancels_pending_codes(self):
        self.login(self.client, self.owner_id)
        code = self.answer(self.authorize_url())["code"]
        with self.app.app_context():
            merge_users(target_user=db.session.get(User, self.peer_id), source_user=db.session.get(User, self.owner_id))
            db.session.commit()
        self.assertEqual(self.redeem(code).status_code, 400)


if __name__ == "__main__":
    unittest.main()
