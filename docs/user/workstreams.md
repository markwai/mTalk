# Pods

Pods group related threads across projects and machines using upstream Thread Groups, with automatic grouping and a top-level Orchestrator chat for each Pod.

## Zoom levels: Areas, Pods, and Threads

- **Areas** *(zoomed out)* groups your active Pods and any remaining ungrouped threads into 3–7 broad, mentally manageable umbrellas (such as products, engineering themes, management/ops, or side projects). Expanding an Area shows compact child Pods and stray threads with rolled-up attention badges; clicking an Area opens its overview radar on web and desktop.
- **Pods** *(mid)* shows your grouped threads as expandable Pods.
- **Threads** *(zoomed in)* shows a flat, chronological sidebar matching upstream T3 Code's default layout (with Boring sidebar project folders if enabled in Labs).

Switch zoom levels at the top of the sidebar on web and desktop, or at the top of **Chats** on mobile (`Areas | Pods | Threads`).

## Automatic grouping

Pods group related threads in two tiers:

1. **Deterministic rules** — threads sharing an owned pull request, or sharing a non-default feature branch/worktree in the same repository, join automatically.
2. **Topic clustering** — when enabled on an organizer machine, a small model clusters remaining ungrouped threads with a completed turn after ~2 quiet minutes, picking a short Pod name, Lucide icon, and color.

Your manual edits always win: moving a thread into a Pod or ungrouping it records an opt-out so background auto-grouping does not re-file it. Click the **Auto-group Pods now** button on the **Pods** tab or in **Settings → Pods** to run auto-grouping immediately.

## Pod Orchestrator chat

Clicking a Pod heading expands its chevron (if collapsed) and opens that Pod's top-level **Orchestrator** chat. Click the chevron itself to collapse or expand without switching chats.

- No orchestrator thread is created until you send your first message.
- On every turn, the server injects a live `<velo_pod_orchestrator>` summary of the Pod's member threads (status, branch, open PRs, and environment).
- The orchestrator uses your normal default model (changeable per thread in the composer) and has full access to standard Velo MCP tools (`t3_thread_read`, `t3_thread_send`, `t3_thread_launch`, `t3_thread_organize`, and PR tools).
- Click any member chip in the Pod strip above the composer to inspect that thread in the right panel (or Cmd-click to open it in the main view).
- If you ungroup/dissolve a Pod, its orchestrator thread remains as a normal thread so history is never lost.

## Settings → Pods

Configure Pods under **Settings → Pods** on web, desktop, and mobile:

- **Enable Pods** — shows or hides the `Areas | Pods | Threads` switcher on this device without deleting groups or chats.
- **Auto-grouping** — choose **Auto** (small model on a recognized plan), **Manual** (rules and manual grouping only), or a specific model per connected machine.
- **Pod color background** — toggles subtle group-colored tinting behind Pods in the sidebar.
