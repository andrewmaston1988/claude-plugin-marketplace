# Cursor usage fixtures

Captured 2026-11-29 from `grok.com/dashboard/api/dashboard` with the operator's cookie, then sanitised: ids, names and emails redacted; no cookie or header values are stored.

- `current-period-usage.json`: `POST /get-current-period-usage`, body `{}`.
- `query-daily-usage.json`: `POST /v2/query-daily-usage`, body `{scope:"user", startTime, endTime (RFC3339), groupBy:["model"], filters:{}}`. An epoch-ms `startTime` is rejected with 400 "startTime must be an RFC3339 string".
