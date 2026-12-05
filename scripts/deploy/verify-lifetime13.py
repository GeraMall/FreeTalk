"""Read-only aggregate verification of exactly the reviewed13 recipients. Never prints UUIDs."""
from hashlib import sha256
from pathlib import Path
from uuid import UUID
import json
import subprocess
import sys

path, expected_sha = sys.argv[1:]
raw = Path(path).read_bytes()
assert sha256(raw).hexdigest() == expected_sha
snapshot = json.loads(raw)
assert snapshot['schemaVersion'] == 1 and snapshot['campaign'] == 'existing-users-lifetime-v1'
ids = snapshot['userIds']
assert len(ids) == len(set(ids)) == 13
assert snapshot['cutoffAt'] == '2026-12-05T11:31:40.451332Z'
for value in ids + [snapshot['actorId']]:
    assert str(UUID(value)) == value.lower()
assert snapshot['actorId'] in ids
# UUID validation above is stricter than SQL string syntax; SQL is sent on stdin, not through a shell.
array = 'ARRAY[' + ','.join("'%s'::uuid" % value for value in ids) + ']'
sql = """WITH targets AS(SELECT unnest(%s) id), actual AS(
 SELECT target.id,users.deleted_at,subscription.lifetime,subscription.expires_at,subscription.revoked_at
 FROM targets target LEFT JOIN users ON users.id=target.id
 LEFT JOIN user_subscriptions subscription ON subscription.user_id=target.id
), batch AS(SELECT id,user_count,snapshot_sha256 FROM subscription_grant_batches
 WHERE campaign='existing-users-lifetime-v1')
SELECT json_build_object('expected',13,'existingNonDeleted',
 (SELECT count(*) FROM targets JOIN users ON users.id=targets.id WHERE users.deleted_at IS NULL),
 'activeLifetime',(SELECT count(*) FROM actual WHERE deleted_at IS NULL AND lifetime=true AND expires_at IS NULL AND revoked_at IS NULL),
 'batchCount',(SELECT count(*) FROM batch),
 'batchRecipients',(SELECT user_count FROM batch),
 'snapshotMatches',(SELECT snapshot_sha256='%s' FROM batch),
 'auditRows',(SELECT count(*) FROM subscription_audit audit JOIN batch ON batch.id=audit.batch_id
   WHERE audit.user_id=ANY(%s) AND audit.action='grant' AND audit.lifetime AND audit.expires_at IS NULL),
 'duplicateAuditRows',(SELECT COALESCE(sum(number-1),0) FROM(
   SELECT count(*) number FROM subscription_audit audit JOIN batch ON batch.id=audit.batch_id
   WHERE audit.user_id=ANY(%s) GROUP BY audit.user_id HAVING count(*)>1) duplicates),
 'verifiedAdminActor',(SELECT EXISTS(SELECT 1 FROM users WHERE id='%s'::uuid AND role='admin' AND deleted_at IS NULL)))
""" % (array, expected_sha, array, array, snapshot['actorId'])
result = subprocess.run(['runuser','-u','postgres','--','psql','-X','-At','-v','ON_ERROR_STOP=1','-d','freetalk'],
                        input=sql, text=True, capture_output=True, check=True, timeout=15)
data = json.loads(result.stdout)
print(json.dumps(data))
assert data['existingNonDeleted'] == data['activeLifetime'] == data['batchRecipients'] == data['auditRows'] == 13
assert data['batchCount'] == 1 and data['snapshotMatches'] is True and data['duplicateAuditRows'] == 0
assert data['verifiedAdminActor'] is True
