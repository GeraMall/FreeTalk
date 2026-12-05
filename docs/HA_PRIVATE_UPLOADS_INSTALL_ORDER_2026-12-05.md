# Private upload installation order and recovery boundaries

Prepared for the root operator's review. This agent has executed no production write, upload, service/config change, key replacement or gift grant. Current implementation branch: `test/ha-private-files-239`; worktree `D:/DevCache/trlka-loadtest-239`. Use the final passing CI/code hash, not an earlier successful prototype.

## Before any apply

The root agent reports two outstanding gates: the owner's approval of the concrete Windows design preview required by `D:/FreeTalk/AGENTS.md`, and an active room. Do not publish the changed design or bypass the active-call guard. The authoritative release state is `D:/DevCache/trlka-release-239/checkpoint-current.json`; `progress.json` is stale.

Capture fresh primary/reserve roles, recovery flags, witness/ownership health, API/signaling PIDs and hashes, environment hashes, timer/pause states, complete authorized_keys hash, both Caddyfiles and all four HA source hashes. Back up these exact files into a new root-only0700 directory with0600 files. Do not print env contents, credentials, private keys or real ticket URLs. Verify private state directories are absent/empty; preserve unexpected content for review. Recheck disk space. The no-active-call guard remains mandatory for API restart and Caddy reload; an active room is not permission to interrupt it.

The captured HA originals are `scripts/ha/fixtures/production-baseline/`. Generate fresh review-only full files/diffs/hashes using `prepare_private_upload_patch.py` and `prepare_private_caddy_patch.py`; every live original must still match its before hash before replacement. Do not use `--apply` on the SSH-key helper until the helper code and whole-file key hash have both been reviewed.

## Ordered application

1. Deploy the reviewed API58 artifact **with private storage still unset**, using the hardened guarded deployer. Migrate034 and confirm health58, unchanged signaling PID/ACL/APNs, disabled checkout and zero disk-backed file rows. Then apply the independently reviewed signaling22 artifact under its own no-active-call guard **before** Caddy/HA changes, because that deployer protects the current Caddy baseline; otherwise capture/review a fresh baseline later. Retain previous code/DB backups; do not grant gifts yet.
2. On both nodes provision only these new known paths: freetalk-owned0700 `/var/lib/freetalk/chat-uploads` and `/var/lib/freetalk/upload-mirror-requests`; root-owned0755 `/var/lib/trlka-upload-mirror` and its `receipts` directory; root-owned0700 sibling `staging` and `published`. Receipt files will be root-owned0644. These paths remain private and the receipt directory stays outside the API's writable mount. Do not recursively chown existing unexpected data.
3. Install `private_uploads.py`, `upload_mirror.py` and the executable `upload_mirror_ssh` under root-owned `/usr/local/lib/trlka-ha`, not writable by freetalk. Install the four reviewed systemd unit/timer files and reload definitions; do not enable/start them yet.
4. Validate the exact scoped Caddy configurations on their installed versions. Back up/hash guard and reload only when the active-call rule permits. Preserve reserve's unrelated Golosom/CrossInk imports and all other routes/headers. Confirm ordinary API/site/download/feed/invite/internal404 behavior and suppression of a **fake** download-ticket URI. No real ticket is used for a log test.
5. On primary, run `patch_mirror_ssh_key.py EXPECTED_WHOLE_FILE_SHA256` in check mode. After peer review, apply its atomic same-key forced-command replacement with a root0600 backup. It preserves every key byte, restriction and unrelated owner line. Verify normal owner SSH still connects, reserve's original read-only rsync still works, and an unknown UUID/wrong-digest ACK fails without a receipt. No SSH service restart or new key is needed.
6. Quiesce the existing export/sync publication timers and wait for their current operations to finish. Preserve any pre-existing operator pause. Install compatible manifest verification on reserve first, then the exact exporter/importer/controller patch. New manifest verification accepts1/2; export emits2. Keep primary ownership proof fresh during this bounded operation; do not run an API restart while its ownership proof is paused/expired.
7. Generate a new guarded primary export and reserve sync while API storage is still disabled. Confirm actual manifest2, private empty state, all hashes/LSN, API58 files/configuration on inactive reserve, fresh files-ready state, unchanged database roles and normal synchronous HA eligibility. A skipped lock-contended command with exit0 is not evidence of a new snapshot; inspect its timestamp/hash.
8. Restart HA controllers to load the published-file gate, then restore only intended prior timer/pause states. Start `trlka-upload-prepare.timer` on primary and `trlka-upload-pull.timer` on reserve. The source condition uses current primary proof; receive requires reserve role, recovery and inactive API/signaling. Failover quiesces the mirror worker before promotion. Confirm an empty candidate queue transfers/ACK endpoint is constrained before enabling uploads.
9. Back up and exact-hash guard the primary API env change. Enable the five settings below only when all previous checks pass; restart **API only** when no active room exists. Export/sync this configuration to the reserve and confirm its API stays inactive. Signaling stays running.
10. Run a private synthetic upload/mirror/Range test, verify whole hash, receipt ownership, durable reserve bytes, quota/free floor and final gate. Exercise peer-unavailable completion as a finite file failure without blocking health/voice. Retire only deliberately created QA objects through their normal API lifecycle and verify HA/disk state again.
11. Apply the separate exact reviewed13-account lifetime snapshot only after the storage pipeline is verified. Check13 lifetime entitlements/audit rows, exclusion of later accounts and idempotent repeat. Do not mix this gift operation with HA file installation or restore an old DB dump over newer user data.

```text
CHAT_UPLOAD_STORAGE_DIR=/var/lib/freetalk/chat-uploads
CHAT_UPLOAD_STORAGE_MAX_BYTES=2147483648
CHAT_UPLOAD_REQUIRE_MIRROR=true
CHAT_UPLOAD_MIRROR_REQUEST_DIR=/var/lib/freetalk/upload-mirror-requests
CHAT_UPLOAD_MIRROR_RECEIPT_DIR=/var/lib/trlka-upload-mirror/receipts
```

## Space, failures and rollback

The reserve initially has about7.46GB free. No third full private generation is retained. Logical LIVE quota is2GiB; ordinary private snapshots use LIVE hard-link destinations, and verified redundant mirror staging copies retire after ACK. Old/new snapshot sets can temporarily coexist, so every transfer preserves at least1.5GiB free and checks additional required bytes before download. Unknown/changed data is preserved, never recursively removed to force a quota check to pass.

Before the first published disk-backed file, leave storage disabled on any failure and use the API deployer's verified code rollback; additive034 remains in DB. After publishing such files, old API code cannot be assumed safe: preserve current DB, private bytes, root manifests/receipts and exact config backups, and perform explicit recovery review. A mirror/peer failure rejects new large-file completion finitely; pending/unpublished files do not veto voice failover. Missing **published** durable bytes remain a genuine consistency error and are not silently ignored.

The same-key wrapper never authorizes a shell, caller path, env/code modification or generic write. Root receipt ACK is valid only for a fresh matching root candidate that is still fully received/unpublished. Candidate WAL barrier must replay before reserve ACK or cleanup can infer DB absence. Cleanup retires only known immutable copies or positively expired/cancelled unreferenced data and preserves a possible last published recovery copy.
