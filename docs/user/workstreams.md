# Pods

Pods group related threads across projects and machines using upstream Thread Groups, with automatic grouping and a top-level Orchestrator chat for each Pod.

## Threads vs Pods

- **Threads** shows a flat, chronological sidebar matching upstream T3 Code's default layout (with Boring sidebar project folders if enabled in Labs).
- **Pods** shows your grouped threads as expandable Pods. On web and desktop, switch between **Threads** and **Pods** at the top of the sidebar. On mobile, use the **Threads | Pods** segmented switch at the top of **Chats**.

## Automatic grouping

Pods group related threads in two tiers:

1. **Deterministic rules** — threads sharing an owned pull request, or sharing a non-default feature branch/worktree in the same repository, join automatically.
2. **Topic clustering** — when enabled on an organizer machine, a small model clusters remaining ungrouped threads with a completed turn after ~2 quiet minutes, picking a short Pod name, Lucide icon, and color.

Your manual edits always win: moving a thread into a Pod or ungrouping it records an opt-out so background auto-grouping does not re-file it. Click the sparkle (**Auto-group Pods now**) button on the **Pods** tab or in **Settings → Pods** to run auto-grouping immediately.

## Pod Orchestrator chat

Clicking a Pod heading expands its chevron (if collapsed) and opens that Pod's top-level **Orchestrator** chat. Click the chevron itself to collapse or expand without switching chats.

- No orchestrator thread is created until you send your first message.
- On every turn, the server injects a live `<mtalk_pod_orchestrator>` summary of the Pod's member threads (status, branch, open PRs, and environment).
- The orchestrator uses your normal default model (changeable per thread in the composer) and has full access to standard mTalk MCP tools (`t3_thread_read`, `t3_thread_send`, `t3_thread_launch`, `t3_thread_organize`, and PR tools).
- Click any member chip in the Pod strip above the composer to inspect that thread in the right panel (or Cmd-click to open it in the main view).
- If you ungroup/dissolve a Pod, its orchestrator thread remains as a normal thread so history is never lost.

## Settings → Pods

Configure Pods under **Settings → Pods** on web, desktop, and mobile:

- **Enable Pods** — shows or hides the `Threads | Pods` switcher on this device without deleting groups or chats.
- **Auto-grouping** — choose **Auto** (small model on a recognized plan), **Manual** (rules and manual grouping only), or a specific model per connected machine.
- **Pod color background** — toggles subtle group-colored tinting behind Pods in the sidebar.
