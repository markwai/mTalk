# Folded iPhone Duo thread rail

Scrolling toward newer messages hides Back, More, and the iOS status bar. Scrolling toward older messages or reaching either end restores them. The keyboard dismiss button stays available. The thread keeps its full width throughout.

## Native status bar

Upstream [#44161](https://github.com/pingdotgg/t3code/pull/44161) established that iOS reads status bar appearance from the native screen surrounding the workspace tabs. We keep its theme handling and pass visibility from the visible route through that same screen, including in stacks opened without Home. [#50550](https://github.com/pingdotgg/t3code/pull/50550) covers Duo sheets in the separate Nitro client. [Discussion #49372](https://github.com/pingdotgg/t3code/discussions/49372) concerns the full-screen image viewer.

The thread header uses the existing rail state while its route and tab are active. This keeps the clock and battery in sync with the controls without changing the vertical bar layout or adding another scroll listener. Leaving the thread releases its status bar preference.
