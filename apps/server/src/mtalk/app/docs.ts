import bundledDocs from "./bundledDocs.json" with { type: "json" };
export const appDocs: Readonly<Record<string, string>> = {
  ...bundledDocs,
  "settings-chat.md": `# Settings chat
Open Your mTalk App on the Mac you want to change. Ask what a setting does, inspect its schema, then use mtalk_config_update. Tools come first; mtalk settings is the CLI fallback. Never edit settings.json or a database by hand.
Reversible preferences apply immediately and return a change id. Undo with mtalk_config_changes or mtalk settings revert. Changes that run code, enable Labs, spend tokens unattended, or change the config repo wait for your approval of the exact diff. Changes expire after 15 minutes. If the config changed meanwhile, ask for a fresh diff.
The chat cannot remove tunnels, revoke sessions or pairings, sign out of Fleet, change auth or managed policy, delete projects or threads, or uninstall. Use the corresponding manual control in Settings (Sharing & access, Fleet, or managed policy) or the project's own menu.
Supervised and plan mode threads cannot write. Linked machines can read, but change this Mac from a local Settings chat. Device appearance and font preferences stay on that device; use its Settings page.
Secrets never belong in chat or command arguments. Use request_secret, then a secret reference. Reads show { stored: true }. Recent changes last 30 days. Undo refuses if that setting has changed since.
CLI: mtalk settings get [scope.path], schema [scope.path], set <scope.path> <json>, validate, changes, revert <change-id> (tier 1 only). Tier 2 confirmation and undo require the owner's approval in the mTalk app prompt or Settings, never via CLI. mtalk docs [query] searches these guides. A running server is required.`,
  "fleet-jobs.md": `# Fleet jobs preview
Fleet jobs are planned for a later release. A job belongs to one Mac. An asleep Mac is shown as asleep; there is no automatic failover. Moving a job requires approval on its owner. Synced code and unattended prompts require approval before running. Use ordinary waits for active work; do not create persistent jobs just to wait for a tool or a pull request.`,
  "bigquery-history.md": `# Optional BigQuery history setup
mTalk sends no telemetry. Agent-history export is optional and belongs to you: mTalk does not provision a project, enable export, or send history automatically.
To configure your own exporter, create or choose your own GCP project, enable the BigQuery API, and create a dataset in your chosen region with a retention policy. Create a dedicated service account with BigQuery Job User on the project and Data Editor only on that dataset. Prefer workload identity or application default credentials; keep any credential file outside repositories and chat.
Install and configure your chosen agent-history exporter separately. Point it at your own project and dataset, choose which machines and sessions to export, review a small local sample for credentials and private customer text, then explicitly run a test export. Verify rows in your own BigQuery console and monitor its billing. Exported conversation history can contain sensitive information; restrict dataset readers and set expiration. Disable or remove your exporter to stop exports. mTalk itself does not use that exporter or contact BigQuery.`,
};
