import unittest
from api58_database_access import TABLES, checked_role, grant_sql, privilege_query


class ScopedAccessTest(unittest.TestCase):
    def test_only_exact_five_tables_and_one_sequence_are_granted(self):
        sql = grant_sql('freetalk')
        self.assertEqual(len(TABLES), 5)
        self.assertEqual(sql.count('GRANT '), 2)
        self.assertIn('SELECT,INSERT,UPDATE,DELETE ON TABLE ' + ','.join('public.' + name for name in TABLES), sql)
        self.assertIn('USAGE,SELECT ON SEQUENCE public.subscription_audit_id_seq TO "freetalk"', sql)
        for forbidden in ('ALL TABLES', 'ALL SEQUENCES', 'ALTER ROLE', 'OWNER TO', 'DEFAULT PRIVILEGES'):
            self.assertNotIn(forbidden, sql)

    def test_identifier_is_validated_before_sql_generation(self):
        for value in ['freetalk;DROP ROLE x', 'a"b', 'MixedCase', 'x y', 'x\n', '', 'x'*64]:
            with self.assertRaises(RuntimeError):
                grant_sql(value)
        self.assertEqual(checked_role('freetalk'), 'freetalk')

    def test_readiness_uses_the_application_role_and_every_crud_permission(self):
        sql = privilege_query('freetalk')
        self.assertIn('SET LOCAL ROLE "freetalk"', sql)
        for action in ('SELECT', 'INSERT', 'UPDATE', 'DELETE'):
            self.assertIn("has_table_privilege(current_user,'public.'||name,'%s')" % action, sql)
        self.assertIn("'USAGE'", sql)
        self.assertIn("'SELECT'", sql)


if __name__ == '__main__':
    unittest.main()
