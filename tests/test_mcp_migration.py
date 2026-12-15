"""Exercise the refresh-history migration against an existing SQLite grant."""
import importlib.util
from pathlib import Path
import unittest

from alembic.migration import MigrationContext
from alembic.operations import Operations
import sqlalchemy as sa


class McpMigrationTestCase(unittest.TestCase):
    def test_existing_grants_survive_upgrade_and_downgrade(self):
        root = Path(__file__).resolve().parents[1] / "migrations" / "versions"

        def migration(prefix):
            path = next(root.glob(prefix + "*.py"))
            spec = importlib.util.spec_from_file_location(prefix, path)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            return module

        initial = migration("c7e1a94d20b6")
        history = migration("f3a8d62c901b")
        engine = sa.create_engine("sqlite://")
        try:
            with engine.begin() as conn:
                conn.exec_driver_sql("CREATE TABLE users (id INTEGER PRIMARY KEY)")
                conn.exec_driver_sql("INSERT INTO users VALUES (1)")
                with Operations.context(MigrationContext.configure(conn)):
                    initial.upgrade()
                    conn.exec_driver_sql(
                        "INSERT INTO mcp_tokens "
                        "(id,user_id,name,token_hash,can_write,created_at,client_id,refresh_hash) "
                        "VALUES (1,1,'Existing','access-hash',1,CURRENT_TIMESTAMP,'client','refresh-hash')"
                    )
                    history.upgrade()
                    row = conn.execute(sa.text("SELECT family_id, refresh_hash FROM mcp_tokens")).one()
                    self.assertEqual(tuple(row), ("access-hash", "refresh-hash"))
                    conn.exec_driver_sql(
                        "INSERT INTO mcp_refresh_history VALUES ('old-refresh','access-hash','client')"
                    )
                    history.downgrade()
                    self.assertNotIn("mcp_refresh_history", sa.inspect(conn).get_table_names())
                    self.assertEqual(conn.scalar(sa.text("SELECT refresh_hash FROM mcp_tokens")), "refresh-hash")
                    history.upgrade()
                    self.assertEqual(conn.scalar(sa.text("SELECT family_id FROM mcp_tokens")), "access-hash")
        finally:
            engine.dispose()
