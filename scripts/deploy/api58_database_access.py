"""Migration034 access for the existing application role; no schema-wide/role grants."""
from pathlib import Path
import json
import os
import re
import subprocess
import sys

TABLES = ('user_subscriptions', 'subscription_grant_batches', 'subscription_audit',
          'chat_file_uploads', 'file_download_tickets')
SEQUENCE = 'subscription_audit_id_seq'


def checked_role(value):
    if not isinstance(value, str) or not re.fullmatch(r'[a-z_][a-z0-9_]{0,62}', value):
        raise RuntimeError('Unexpected runtime database role identifier')
    return value


def grant_sql(role):
    role = checked_role(role)
    return ('GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE ' +
            ','.join('public.' + name for name in TABLES) + ' TO "' + role + '";\n' +
            'GRANT USAGE,SELECT ON SEQUENCE public.' + SEQUENCE + ' TO "' + role + '";\n')


def privilege_query(role):
    role = checked_role(role)
    names = ','.join("'%s'" % name for name in TABLES)
    return (f'BEGIN; SET LOCAL ROLE "{role}";\n' +
            "SELECT json_build_object('tablesCrud',bool_and(" +
            " AND ".join("has_table_privilege(current_user,'public.'||name,'%s')" % action
                         for action in ('SELECT', 'INSERT', 'UPDATE', 'DELETE')) +
            "),'sequenceUsage',has_sequence_privilege(current_user,'public." + SEQUENCE +
            "','USAGE'),'sequenceSelect',has_sequence_privilege(current_user,'public." +
            SEQUENCE + "','SELECT')) FROM unnest(ARRAY[" + names +
            "]::text[]) name;\nROLLBACK;\n")


def runtime_role(pid, code_root='/opt/freetalk/api'):
    if os.geteuid() != 0 or not isinstance(pid, int) or pid < 1:
        raise RuntimeError('Root and a running application process are required')
    environment = {}
    for item in Path(f'/proc/{pid}/environ').read_bytes().split(b'\0'):
        if b'=' in item:
            key, value = item.split(b'=', 1)
            environment[key.decode()] = value.decode()
    code = """import {pathToFileURL} from 'node:url';
const {db}=await import(pathToFileURL(process.argv[1]+'/dist/db.js').href);
try {const result=await db.query('SELECT current_user AS role');console.log(JSON.stringify(result.rows[0]));}
catch(error){console.log(JSON.stringify({errorCode:error.code??'DB_ROLE_PROBE_FAILED'}));process.exitCode=1;}
finally{await db.end();}"""
    result = subprocess.run(['/opt/node-v22/bin/node', '--input-type=module', '-e', code, code_root],
                            env=environment, text=True, capture_output=True, timeout=12, check=True)
    return checked_role(json.loads(result.stdout)['role'])


def assert_access(role):
    result = subprocess.run(['runuser', '-u', 'postgres', '--', 'psql', '-XAtq', '-v',
                             'ON_ERROR_STOP=1', '-d', 'freetalk'],
                            input=privilege_query(role), text=True, capture_output=True,
                            check=True, timeout=15)
    checks = json.loads(result.stdout)
    if not all(checks.values()):
        raise RuntimeError('Migration034 is not ready for the runtime database role')
    return checks


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == 'grant-sql':
        print(grant_sql(sys.argv[2]), end='')
    elif len(sys.argv) == 4 and sys.argv[1] == 'check':
        actual = runtime_role(int(sys.argv[2]))
        if actual != checked_role(sys.argv[3]):
            raise RuntimeError('Runtime database role changed after restart')
        assert_access(actual)
        print('API58_RUNTIME_DATABASE_ACCESS_CHECKED')
    else:
        raise RuntimeError('Expected grant-sql <role> or check <runtime-PID> <expected-role>')
