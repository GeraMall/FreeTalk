# Private upload HA — mirror before publication

No production HA script, Caddy configuration, environment, grant or service was changed by this work. This is a concrete draft for root/backend review, not a claim that private storage is enabled.

## Contracts

Private live data: `/var/lib/freetalk/chat-uploads`, owned by `freetalk:freetalk`, directories0700 and chunks0600. This is under the API unit's existing `ReadWritePaths=/var/lib/freetalk`; no new security drop-in is needed. The directory must be a real directory, not a symlink, and must never be inside public WWW roots.

Enable only after reviewed HA provisioning: `CHAT_UPLOAD_STORAGE_DIR=/var/lib/freetalk/chat-uploads`, `CHAT_UPLOAD_STORAGE_MAX_BYTES=2147483648`, `CHAT_UPLOAD_REQUIRE_MIRROR=true`, `CHAT_UPLOAD_MIRROR_REQUEST_DIR=/var/lib/freetalk/upload-mirror-requests`, and `CHAT_UPLOAD_MIRROR_RECEIPT_DIR=/var/lib/trlka-upload-mirror/receipts`. Keep storage unset during the first API58 rollout. The API receives bounded8MiB chunks, fsyncs each and atomically renames it to a committed offset. A repeated committed offset returns409; snapshots never depend on an inode overwritten in place.

Completion verifies identity, membership, plan and offsets, releases its row lock, writes `<UUID>.request`, and waits at most110 seconds for a root-owned receipt before rechecking authorization and committing the message. No receipt means no published file. The source root worker freezes fully received immutable chunks and hashes all bytes; the inactive reserve verifies, fsyncs and atomically publishes the complete UUID directory before ACK. Receipt JSON is `{version:1,uploadId,size,sha256:whole-file-SHA256,mirroredAt:ISO}`. Receipt directory/parent are root-owned0755; files root-owned0644, outside the API's writable state. The API receives no SSH key or root privilege.

`private_uploads.py` enforces a2GiB reservation/payload quota and bounded metadata (10,000 rows /65,536 parts). Periodic exports select only fully received uploads, excluding incomplete network chunks. Short row-share locks protect hard-link capture; hashing happens after release. Full hashes and WAL metadata are recorded. Lock wait is3s and SQL deadline30s; incomplete pending transfers cannot starve ordinary HA exports.

Export payload is extended with `private/` and `private-uploads.json`; the global manifest becomes version2. Verification still accepts old version1 snapshots during staged installation. All existing API, signaling, environment, WWW, Caddy, role, freshness and final-files-ready checks are preserved. The reserve remains inactive and in PostgreSQL recovery while import happens. Exact path/hash pruning applies only to previously manifest-owned HA copies; unknown files are preserved and no recursive deletion of a live upload root is used.

## Review files and generation

- Helper: `scripts/ha/private_uploads.py`.
- Root mirror: `scripts/ha/upload_mirror.py`; forced-command entry point `scripts/ha/upload_mirror_ssh`.
- Whole-file guarded same-key replacement: `scripts/ha/patch_mirror_ssh_key.py`.
- Separate workers: `scripts/ha/trlka-upload-{prepare,pull}.{service,timer}`.
- Filesystem regression checks: `scripts/ha/private_uploads_test.py`.
- Patch generator: `scripts/ha/prepare_private_upload_patch.py`.
- Scoped Caddy patch generator: `scripts/ha/prepare_private_caddy_patch.py`.
- Captured originals and review-only proposed files: `output/ha-private-review/{before,proposed-v1,caddy-v1}/`.

Example preparation from the captured originals, using a new output directory each time:

```text
python scripts/ha/prepare_private_upload_patch.py output/ha-private-review/before output/ha-private-review/proposed-v2
python scripts/ha/prepare_private_caddy_patch.py output/ha-private-review/before output/ha-private-review/caddy-v2
```

Each generator saves before/after hashes and a separate unified diff for every changed file. It never installs or reloads anything. Before any future installation, compare every live source hash with its captured original, preserve root-only backups, and review the entire diff. The helper must be installed root-owned and non-writable by the API user. Do not copy private environment files or grant snapshots into the repository.

## Reserve space and retained copies

Observed free space before provisioning: primary47.70GB, reserve7.46GB. Existing HA files occupy about833MB of allocated space on each node. No upload data currently exists in `/var/lib/freetalk`.

There must be no third full private-data backup generation on the small reserve. Live/staging identical chunks share inodes. During replacement, old live chunks plus a new full staging payload can temporarily consume4GiB; network pull refuses to begin unless another2GiB plus a1.5GiB free-space floor is available. After download, hard-link publication requires at least1.5GiB still free. A previous private copy is retired only by an exact recorded path/hash check; unknown data is retained for manual review. These are bounds, not permission to delete arbitrary user files or old backups. Recheck free bytes immediately before enabling storage and before every pull; the exporter also reserves space conservatively.

## Failover durability and availability

A periodic export is a recovery/fallback copy, not the publication durability barrier. Every published disk-backed message requires a durable reserve mirror and root receipt **before** its DB message commit. The promotion gate checks only published non-expired file references. It repeats that check after fencing and WAL receive/replay catch-up, before `pg_promote`; the received LSN must be stable across two checks. Pending/unpublished uploads are retryable and do not block voice failover. Missing published chunks indicate actual missing durable state and refuse unsafe promotion.

Existing fencing, witness ownership, sync eligibility and no-automatic-failback rules remain unchanged. Mirror pull and ordinary private publication share a lock; failover quiesces the mirror worker before promotion. An unavailable peer causes finite large-file completion failure/retry while voice and ordinary chat continue. It does not require a new availability exception or permission to block voice because of pending uploads.

The existing reserve key can only read the primary export today. The narrow extension preserves the same key bytes/fingerprint/restrict options and every unrelated owner SSH line. A root-owned forced-command wrapper delegates original read-only rrsync unchanged and accepts exactly `trlka-upload-ack UUID 64hex`. No shell/eval/user path is accepted. ACK validates a fresh root-generated candidate and still fully received unpublished DB row, then atomically writes only that UUID's receipt. Installation must guard the entire authorized_keys hash and retain a0600 root backup.

## Scoped logging

Primary Caddy is2.11.9, reserve2.11.7. Both currently log complete request URIs. The proposed matcher suppresses access-log entries only for `/(api/)?v1/messages/<UUID>/file`. It does not change request URLs, authorization, proxying, headers or all other logs. Scoped `log_skip` avoids relying on query-filter parsing in the older reserve version. The backend must also sanitize/suppress its request URL for that exact endpoint; Caddy cannot redact Fastify's logs. See the [official Caddy logging directive](https://caddyserver.com/docs/caddyfile/directives/log) and [log_skip](https://caddyserver.com/docs/caddyfile/directives/log_skip).

The primary's generated failover Caddyfile inherits the new API snippet. The reserve's current proxy site needs its own scoped matcher. Validate both complete configurations with their installed Caddy versions and a fake-ticket request in an isolated test before any reload. No real download ticket should be used as test data.

## Validation and deployment conditions

Local checks passed: Python/shell syntax, five filesystem tests and six root-command/key-preservation tests. Real Linux/PG16 physical-replica CI47519095618 passed the full8MiB boundary flow: responsive API wait before receipt/commit, durable mirror/ACK, pending exclusion, missing-published-data refusal, repaired hash/ownership import and actual Range206 after isolated DB promotion. No HA provider or production SSH/fencing action was performed. Exact1GiB/128-chunk and runtime Caddy checks are tracked by the latest isolated CI run; report its actual outcome before clearance.

Final code/lab evidence: peer-reviewed HA runtime23522bb, unchanged in harness1c7c1f6; API58 source8d5a3acc51328da7a0fa8abc44a8d5847c319e05. CI47521056959 passed exact1GiB/128 chunks, real replica pause before a new upload row, replay-barrier refusal/resume, mirror-before-commit, Range206, ownership and both Caddy versions. Peer clearance is affirmative for code/lab, conditional on fresh production baselines, roles, free space, same-key guard, empty calls and real mirror smoke. This is not production proof or an executed rollout.

Gift activation is a separate reviewed13-account snapshot operation after storage/HA verification. Neither large uploads nor lifetime grants are deployed by this draft. Preserve all bytes and current DB on rollback; old API code must not be started against already-published disk-backed files without explicit recovery review. Follow `HA_PRIVATE_UPLOADS_INSTALL_ORDER_2026-12-05.md`, including signaling22 before Caddy/HA and the current owner-design/active-room gates.
