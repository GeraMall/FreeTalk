# Authenticated chat capacity with the actual three-socket client shape

The current 512 MiB API budget did **not** pass 10,000 or 20,000 simultaneous users in this isolated test. The clean 5,000-user stage is a laboratory result, not a production-VPS capacity certificate.

Each seeded account opened three separate authenticated physical WebSockets, matching the App, HomeView and AccountSidebar consumers. A user counted as ready only after all three sockets received `ready`. Message delivery required all 30 sockets in each ten-person group to receive the message. Ten percent of users generated the existing chat workload. The application group had two CPU cores, 4 GiB RAM and no swap; the API child cgroup had a hard 512 MiB cap. PostgreSQL 16 and the test proxy shared the remaining group budget.

| Stage | Physical sockets | Result | HTTP p95 | Delivery to all 30 recipients p95 | Peak sampled API cgroup |
| --- | ---: | --- | ---: | ---: | ---: |
| 5,000 accounts, 30-second hold | 15,000 | Passed, zero counted errors | 80.4 ms | 87.3 ms | 294,584,320 bytes |
| 10,000 accounts | 30,000 reached | Failed during the workload | 2,942.8 ms, failed requests | No completed fanout | 466,317,312 bytes |
| 20,000 accounts | Not reached | Not tested | — | — | — |

The API exited with status **134** and `FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory`. The API cgroup reported zero kernel OOM kills and zero memory-limit hits. This establishes a V8 heap exhaustion, rather than a kernel OOM or a forwarded-IP rate-limit rejection. The failed stage recorded 234 unexpected authenticated socket closes (sampled close code 1006) and 82 failed HTTP operations. No authentication, socket-connection or delivery-timeout errors were counted. Bounded reconnects could not recover after the process died; all original errors remained counted, so recovery never made an errored stage pass.

The heap ceiling and complete memory budget need measured follow-up. Increasing the V8 heap blindly while retaining a 512 MiB process limit can merely replace a V8 failure with a kernel kill. Sharing one realtime transport per account is another follow-up; that architecture change was not made in this benchmark.

## Reproducible evidence

- Final diagnostic: [CI run 47518677613](https://github.com/GeraMall/FreeTalk/actions/runs/47518677613), source `b8cc042`; artifact `capacity-lab-report/capacity-20000.json` and `capacity-fixture.json`.
- Strict no-recovery comparison: [CI run 47518044233](https://github.com/GeraMall/FreeTalk/actions/runs/47518044233), source `ae191d5`; clean 5,000-user stage, followed by 9,996 fully ready accounts and seven closes before the strict ramp aborted.
- The earlier run 47517512993 was invalid for capacity: new proxy source addresses were outside the API's trusted-proxy policy, causing the normal per-IP limiter to reject the synthetic connections. Its 120-user ceiling must not be presented as application capacity.

The corrected fixture uses 20,000 distinct forwarded addresses (`10.20.floor(index/250).(index%250+1)`), with all three sockets of an account sharing its address. Three dedicated loopback source addresses on both proxy legs avoid exhausting a single ephemeral-port pool. A guarded esbuild hook adds only the proxy's three exact loopback addresses to the **in-memory CI fixture bundle**. It requires both `GITHUB_ACTIONS=true` and `TRLKA_CAPACITY_LAB=isolated-ci`, rejects source-policy drift and records the original server-source SHA-256 in the artifact. Production API source on disk, authentication and all rate limits remain unchanged. Three guard tests pass.

The test excludes password-hashing/login storms, production TLS/Caddy/DDoS handling, geographic latency, file/image traffic, voice/video/TURN, browser rendering, HA replication/failover and future community servers. No production load was generated.
