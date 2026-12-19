# Product usage data and diagnostics

Velo sends no product analytics or relay connection telemetry. Prompts, responses, file contents, and credentials stay local unless you explicitly approve an [agent feedback](#agent-feedback) card with conversation text attached.

## Product usage events

Velo does not send product usage events. The analytics service is permanently disabled.

## Disable telemetry

There is no product analytics setting to disable. Velo's server analytics service is a no-op.

## Agent feedback

Agent feedback is separate from analytics and is off by default. Configure it in **Settings → Labs → Agent feedback**:

- **Off** (default): Feedback tools and `velo feedback` are disabled.
- **When I ask**: When you ask, Velo shows a scrubbed report for your approval. In configured builds, nothing leaves this machine until you choose **Send to the Velo maintainer**. In unconfigured builds, reports stay local. Conversation text is off unless you enable it on the card.
- **Automatic**: Configured builds send short, scrubbed problem reports to the Velo maintainer's private beta inbox. Unconfigured builds save them locally. Reports contain the category, normalized subject, failure code, source, and provider/model. They contain no messages, replies, conversation trace, or report prose. Reports you ask for still show an approval card.

Approval cards show the exact scrubbed report that will be sent. They include expected, actual, workaround, and a turn outline. Enable **Include the conversation** to add scrubbed message text, capped at 16 KB. File paths, usernames, hostnames, git remotes, and secret-like strings are scrubbed before saving. If Velo can’t confirm delivery, it saves the report on the host machine and leaves the card open. The inbox may already have received it. Retrying sends the same report, including your original conversation choice. **Don't send** closes the card without another attempt. Existing saved reports are never uploaded automatically. Inspect local reports with `velo feedback list [--json]`.

## Agent activity for mobile notifications

**Settings → Sharing & access → Publish agent activity** sends project/thread titles, model names, and turn status to the T3 Connect relay for [mobile notifications and live activities](./mobile-notifications.md). This is independent of telemetry—turn it off directly on the host if you don't want it.

## Export diagnostics to your own OpenTelemetry receiver

Open **Settings → Maintenance → Diagnostics** (per environment) and enter OTLP HTTP endpoints (e.g. `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to verify connectivity.

`T3CODE_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` env vars override saved settings (use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents for auth and protobuf). Saved endpoints are sent without headers (neither `T3CODE_OTLP_HEADERS` nor `OTEL_EXPORTER_OTLP_*HEADERS`). For a collector that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
