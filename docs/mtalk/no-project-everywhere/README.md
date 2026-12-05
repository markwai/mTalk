# No project on every machine

Status: **built on branch `t3/scratch-all-environments`; PR against `sync/upstream-2026-12-04`.**

## Problem & Goal

On iOS, starting a "No project" thread offered only one of Mark's three connected Macs. Ordinary
projects offered all three.

**Goal:** a user with several connected machines can start a No project thread on any of them,
from the phone, with no setup on any machine. If a machine truly cannot host one, the phone still
lists it and says why when it is picked.

### Why it happened

- The server only offers No project when its scratch root (`<mTalk home>/scratch`, normally
  `~/.mtalk/scratch`) is outside every Git work tree. Agents run Git in these folders, so a scratch
  folder inside someone's repository would show that repository's status and get its checkpoints.
  When the mTalk home sits inside a repository (most often because the whole home directory is
  one, e.g. a dotfiles repo or an accidental `git init ~`), the server left `scratchWorkspaceRoot`
  out of its config. A failed Git check (for example a timeout on a busy machine) did the same
  until the next check.
- Mobile and web listed a machine for No project only when its cached config carried that root, so
  the machine silently disappeared. Nothing said why.

Which of the two causes applies on Mark's other two machines was not established; the change
handles both.

## Upstream Prior Art

Checked against `upstream/main` and open PRs on 2026-12-04.

- t3code#13612 (merged): threads without a project.
- t3code#32342 (merged), fixing issue #32339: says why scratch is unavailable and states that the
  inside-a-repository rule is intended. #32339 is exactly the home-directory-is-a-repo case.
- t3code#36704 (merged): a timed-out Git check no longer disables scratch until restart.
- t3code#34478 (open): shows machines that can't host No project in the web "Run on" pickers,
  disabled, with the reason, via a new `scratchUnavailableReason` config field.
- t3code#46289 (open): sends `scratchBlockedByRepository` so web can explain why No project is off.
- t3code#26573 (open): an opt-in `T3CODE_SCRATCH_DIR` to move scratch folders elsewhere.
- t3code#45627 (open): choose which machine No project uses by default on web.

None of these makes No project work on a machine whose home is a repository; they explain the
failure or need manual setup. We build our own and keep the diff in the same files so later syncs
conflict little. If upstream lands #34478 or #46289, reuse their field for the "every candidate
failed" reason rather than adding another.

## Options Considered

1. **Explain only** (like #34478 / #46289). Honest, but the user still has to fix a machine by
   hand. Fails the "no setup" goal.
2. **Configurable scratch directory** (like #26573). Still setup on every affected machine.
3. **Relax the rule** and allow scratch inside a work tree. Rejected: agents would run Git against
   the user's own repository and checkpoints would snapshot it.
4. **Make the scratch root a Git boundary** (an empty bare repository at the root, or
   `GIT_CEILING_DIRECTORIES`). Rejected: a bare repo makes every tool see "a repository that is not
   a work tree", and the environment variable only reaches processes mTalk starts itself.
5. **Ordered search for a root outside any work tree** (chosen), plus clients that list every
   connected machine and ask the server when one is picked.

## Decision

### Server: an ordered search for the scratch root

`ManagedProjectFolders` tries these roots in order and takes the first that can be created and is
outside every Git work tree:

1. `<mTalk home>/scratch` — unchanged, so every machine that works today keeps its root.
2. A per-user data folder: `$XDG_DATA_HOME/mtalk` when set, else
   `~/Library/Application Support/mTalk Scratch` (macOS), `~/.local/share/mtalk` (Linux) or
   `%LOCALAPPDATA%\mTalk` (Windows). Covers a repository at the mTalk home itself, or an mTalk home
   pointed into a project.
3. macOS only: `/Users/Shared/mTalk-<uid>`, created `0700` directly in the sticky `/Users/Shared`
   (so no other user can rename or replace it) and used only when it is a real directory owned by
   this user. This is the one durable, per-user place outside a home directory
   that is itself a repository.

Roots 2 and 3 end in `scratch-<hash of the mTalk home>` so two servers on one machine (the app and
a dev server) never share a root; storage cleanup treats unknown folders in its root as its own.

Why these and not others: `/tmp` and `/var/tmp` are purged by the OS (macOS periodic cleanup,
systemd-tmpfiles), `XDG_RUNTIME_DIR` is cleared at logout, and anything under `~` is inside a home
repository. **Linux with a whole-home repository and no `XDG_DATA_HOME` outside it has no
candidate** — there is no durable, user-writable folder outside home without root — so No project
stays off there and the message says what was tried.

- **Stability.** A root that already hosts the No project is tried first, so the root does not move
  back to `~/.mtalk/scratch` when a home repository is later removed (which would turn the old No
  project into an ordinary project). The outside-a-work-tree rule still wins: if a repository
  appears around the current root, the search moves on.
- **Git errors.** A failed Git check is not an answer: the search stops (it does not fall through
  to the next root, so a timeout cannot move the root), the result is not cached, and the user is
  told to try again.
- **Re-probe on demand.** "Every root failed" is cached briefly; starting a No project asks again,
  so fixing a machine never needs a restart.
- **Clients learn the root.** When a probe finds a root the config did not carry, the server sends a
  fresh config snapshot, and `openScratch` waits (within its existing budget) for the project to be
  marked No project before returning.
- **One source.** Server config, `ThreadWorkspaceService` and storage cleanup read the chosen root
  from `ManagedProjectFolders`. Recreating a missing scratch folder before a turn accepts any of the
  candidate roots, all of which are mTalk-owned.
- mTalk logs once where scratch landed when it is not the default.

### Clients: list every connected machine

Mobile (No project row on the project picker, machine list on a No project draft) and web
(`useScratchProject` and its users, Run on for No project drafts, triage) offer every connected
machine. Picking one calls `openScratch`; on failure the server's reason is shown. The default
machine is the selected one, then one known to have a root, then any connected one.

### Divergence from upstream

Upstream turns No project off when the T3 home is inside a work tree. mTalk instead searches for
another root outside any work tree. The invariant (never inside a work tree) is the same.

## Implementation

See the PR for files and proof.
