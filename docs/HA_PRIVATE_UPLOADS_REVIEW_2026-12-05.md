# Private upload HA patch — review only

No production HA script, Caddy configuration, environment, grant or service was changed by this work. This is a concrete draft for root/backend review, not a claim that private storage is enabled.

## Contracts

Private live data: `/var/lib/freetalk/chat-uploads`, owned by `freetalk:freetalk`, directories0700 and chunks0600. This is under the API unit's existing `ReadWritePaths=/var/lib/freetalk`; no new security drop-in is needed. The directory must be a real directory, not a symlink, and must never be inside public WWW roots.

Backend configuration on the active primary, only after reviewed provisioning: `CHAT_UPLOAD_STORAGE_DIR=/var/lib/freetalk/chat-uploads` and `CHAT_UPLOAD_STORAGE_MAX_BYTES=2147483648`. Keep these values unset while preparing. API58's source has an8MiB chunk size, exclusive per-chunk temporary files, `fsync`, and rename to `<offset>.part`. The DB offset commits only after that rename. A repeated committed offset returns409, so an exported committed inode is never overwritten in place. Deleting or replacing a source filename does not change an existing snapshot hard link.

The helper `scripts/ha/private_uploads.py` enforces a2GiB reservation/payload quota and bounded metadata (10,000 rows /65,536 parts). Full hashes and exact committed offsets are recorded in `private-uploads.json`; temporary/uncommitted files are excluded. Exported parts are hard-linked while short `FOR SHARE` upload-row locks prevent concurrent chunk/prune updates, then hashed outside the DB transaction. A fresh WAL flush LSN is captured before releasing the transaction. Lock wait is3s, SQL deadline30s. A stalled upload causes a failed export, not an unbounded application pause.

Export payload is extended with `private/` and `private-uploads.json`; the global manifest becomes version2. Verification still accepts old version1 snapshots during staged installation. All existing API, signaling, environment, WWW, Caddy, role, freshness and final-files-ready checks are preserved. The reserve remains inactive and in PostgreSQL recovery while import happens. Exact path/hash pruning applies only to previously manifest-owned HA copies; unknown files are preserved and no recursive deletion of a live upload root is used.

## Review files and generation

- Helper: `scripts/ha/private_uploads.py`.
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

A periodic export is not synchronous file replication. PostgreSQL can contain a newly acknowledged chunk/message before its file reaches the reserve. The patch therefore checks current DB offsets against private files before marking a reserve snapshot ready. It repeats the completeness gate **after source fencing and WAL receive/replay catch-up, before `pg_promote`**. The received LSN must remain stable across two checks. Missing chunks refuse promotion; they are not silently replaced with empty files.

This deliberately trades availability for file durability: if the primary dies after acknowledging a chunk but before its next export, automatic promotion can remain blocked until a valid file copy is recovered. Existing fencing, witness ownership, sync eligibility and no-automatic-failback rules remain unchanged. Immediate failover with zero lost acknowledged file bytes would require synchronous file replication integrated into chunk commit; this patch does not claim that property. The owner must accept this explicit tradeoff before enabling large uploads. A refusal after fencing must be resolved by the existing manual recovery procedure, not by powering on the old primary automatically.

## Scoped logging

Primary Caddy is2.11.9, reserve2.11.7. Both currently log complete request URIs. The proposed matcher suppresses access-log entries only for `/(api/)?v1/messages/<UUID>/file`. It does not change request URLs, authorization, proxying, headers or all other logs. Scoped `log_skip` avoids relying on query-filter parsing in the older reserve version. The backend must also sanitize/suppress its request URL for that exact endpoint; Caddy cannot redact Fastify's logs. See the [official Caddy logging directive](https://caddyserver.com/docs/caddyfile/directives/log) and [log_skip](https://caddyserver.com/docs/caddyfile/directives/log_skip).

The primary's generated failover Caddyfile inherits the new API snippet. The reserve's current proxy site needs its own scoped matcher. Validate both complete configurations with their installed Caddy versions and a fake-ticket request in an isolated test before any reload. No real download ticket should be used as test data.

## Validation and deployment conditions

Local checks passed: Python syntax, shell syntax for generated exporter/importer, and five filesystem tests covering committed offsets/quota, full hash corruption, unknown files/traversal, hard-link publication and preserving unknown/changed data during pruning. Test fixtures are confined to this worktree's ignored output directory. No production helpers were executed.

Required before apply: independent code review, real PostgreSQL/Linux integration of row-lock capture and rollback, isolated export/import/promotion tests including a missing post-fence chunk, exact Caddy validation/redaction proof, fresh baseline hashes and space checks. Gift activation is a separate reviewed snapshot operation. Neither large uploads nor lifetime grants should be described as deployed based only on this draft.
