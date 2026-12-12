# Mobile project icon selection

## Problem and goal

Mobile project settings already show a project's saved icon, but they do not let a user choose one. Saved Lucide icons also fall back to title initials in mobile surfaces. The goal is for an iOS user to choose the same built-in project icon types as desktop, then see that choice in project rows, project settings, new-thread choices, and thread project chips.

## Upstream prior art

- [Discussion #46249](https://github.com/pingdotgg/t3code/discussions/46249) requested rendering saved Lucide icons in mobile Chats. Before this change mTalk mapped only `message-square-dashed` to a native symbol.
- [PR #43721](https://github.com/pingdotgg/t3code/pull/43721) adds a lazy `lucide-react-native` renderer for saved Lucide icons. It is open upstream. This change adapts the smaller path-data approach from upstream commit `c44b1f15d2` so the full name set remains compatible without adding a server contract.

## Options considered

A small symbol mapping leaves most saved desktop selections looking like initials. Loading Lucide path data on demand preserves the full catalog and keeps it out of Android. A checkout image browser would also require filesystem permissions and a separate preview flow. This build retains existing image icons and defers file selection.

## Decision

This is one iOS-focused change. The picker is a native sheet opened from Settings → Projects → a project overview. It has Icons, Emoji, and Monogram modes, explicit Cancel and Save actions, and an immediate Reset/Automatic action on the overview row. Lucide uses the desktop's popular-first search behavior and saved-name aliases. Emoji and monogram validation are safe on Hermes. Image-file selection, phone-photo import, external Finder-style paths, Android UI and project creation are outside this build.

Grouped writes follow desktop's strict semantics. The selected settings scope must contain only connected, writable checkouts. Writes run sequentially and stop at the first failure. The iOS Projects filter lists offline machines alongside connected ones so a user can exclude an unavailable checkout. Changing only an offline selection preserves a pending rename. A built-in icon clears `faviconPath`. Reset restores the automatic icon or the scratch project's default and refreshes favicon state. Existing reserved-project title, archive, and removal behavior is unchanged.

## What users will hit

| Action / case                          | What happens                                                                                  | When       | Who chose       | Type        | Why                                                                   |
| -------------------------------------- | --------------------------------------------------------------------------------------------- | ---------- | --------------- | ----------- | --------------------------------------------------------------------- |
| Open a project overview                | Current icon preview and summary appear with Choose icon and Reset/Automatic when applicable  | this build | user asked      | consequence | Mirrors desktop's project settings entry point                        |
| Choose a Lucide icon                   | Popular icons show first. Search returns up to 60 compatible names. Color applies to the icon | this build | user asked      | consequence | Matches desktop's saved icon contract                                 |
| Choose an emoji                        | Presets or one valid pasted emoji can be selected                                             | this build | user asked      | consequence | Matches desktop's picker without a phone file import                  |
| Choose a monogram                      | One or two letters or numbers can be selected with a color                                    | this build | user asked      | consequence | Matches the server's project icon contract                            |
| Save a built-in icon                   | Selected checkouts update sequentially, clearing any favicon path                             | this build | user asked      | consequence | Keeps grouped checkouts consistent                                    |
| Offline or read-only selected checkout | Editing is disabled with a reason until the scope is narrowed or connections return           | this build | user asked      | decision 1  | Desktop requires every selected checkout to be writable and connected |
| Reset                                  | Clears the favicon and restores automatic identity or the scratch default                     | this build | user asked      | consequence | Matches desktop reset behavior                                        |
| Cancel or swipe away                   | Draft changes are discarded                                                                   | this build | agent chose     | consequence | Native form-sheet behavior                                            |
| Reserved mTalk project                 | Icon editing remains available. Name, archive, and remove rules stay unchanged                | this build | already existed | consequence | Existing desktop behavior allows icon updates                         |
| Saved Lucide icon in mobile            | Project rows and thread references in drafts and sent messages show the same glyph and color  | this build | user asked      | consequence | Removes the current initials fallback                                 |
| Unknown saved Lucide name              | Folder-code fallback renders without a crash                                                  | this build | agent chose     | consequence | Protects mixed-version clients                                        |
| Android                                | No behavior change in this build                                                              | later      | user asked      | decision 2  | No Android device is available for the requested proof                |
| Image-file selection                   | No mobile picker is added                                                                     | later      | user asked      | decision 3  | Keep the change small and avoid a new mobile file-picker flow         |

## Implementation and proof

- Reuse `ProjectIconOverride`, `projectEnvironment.update`, existing settings scope and permission state.
- Add pure picker data and Hermes-safe validation in mobile-owned modules.
- Keep Lucide rendering lazy and use the same 0.564 icon names and aliases as desktop.
- Add focused tests for picker state, validation, saved Lucide lookup, and project update scope.
- Prove the picker and saved icon on an iOS simulator. Run the mobile accessibility audit and compare the touched screen against the captured baseline. Android remains outside the proof table by explicit decision.
