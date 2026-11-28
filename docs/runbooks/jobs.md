# Background jobs

The `Job` table is the queue for background work (today: every email). Rows hold ids and enums only, never addresses, names or tokens.

| Status | Meaning |
|---|---|
| `QUEUED` | Waiting; runnable once `runAt` has passed (retries wait for their back-off) |
| `RUNNING` | Claimed by `holder` until `leaseUntil`; the worker renews the lease every 20 s |
| `SUCCEEDED` | Done (or nothing to do any more, e.g. the account was verified meanwhile) |
| `DEAD` | All attempts failed; `lastError` holds a symbolic code (`EMAIL_SEND_FAILED`, `LEASE_EXPIRED`, …) |
| `CANCELLED` | Reserved for cancellable work (calibration) |

Finished jobs are deleted after `JOB_RETENTION_DAYS` (default 7), dead ones after 30 days.

## Is the queue healthy?

- Metrics: `job_queue_depth{status="QUEUED"}` should return to 0. `job_queue_lag_seconds` shows how long runnable jobs wait for a worker. `job_runs_total{result="dead"}` should stay flat.
- Nothing is processed: check that at least one process runs with `APP_ROLE=all` or `APP_ROLE=worker`; the log line `Job worker started` appears at start-up.
- Read-only overview:
    ```sql
    SELECT type, status, count(*), min("runAt") AS oldest
    FROM "Job" GROUP BY type, status ORDER BY type, status;
    ```

## Re-queue dead email jobs (after an SMTP outage)

Find them first. The payload shows only ids:

```sql
SELECT id, payload, attempts, "lastError", "finishedAt" FROM "Job"
WHERE type = 'email.send' AND status = 'DEAD' ORDER BY "finishedAt" DESC;
```

Give them one more round of attempts. The `activeKey` was released when they died; it is restored, unless a newer job for the same email is already pending:

```sql
UPDATE "Job" j
SET status = 'QUEUED', "runAt" = now(), attempts = 0, "finishedAt" = NULL, "lastError" = NULL,
    "activeKey" = 'email.send:' || (payload->>'kind') || ':' || COALESCE(payload->>'userId', payload->>'reminderId')
WHERE j.type = 'email.send' AND j.status = 'DEAD'
  AND NOT EXISTS (
    SELECT 1 FROM "Job" p
    WHERE p."activeKey" = 'email.send:' || (j.payload->>'kind') || ':' || COALESCE(j.payload->>'userId', j.payload->>'reminderId')
  );
```

Users can also simply request a new verification or reset email; that creates a fresh job.

## Running separate workers

Same image, a different command: `node dist/jobs/worker/worker.main.js` with `APP_ROLE=worker`, and `APP_ROLE=api` on the HTTP instances. Run one or more workers; claiming uses `FOR UPDATE SKIP LOCKED`, so they never take the same job. On `SIGTERM` a worker stops claiming, waits up to 10 s for running jobs and hands the rest back to the queue.
