# Folded iPhone Duo thread rail

By default, a thread expands across the folded Duo's vertical rail: scrolling toward newer messages hides Back, More, the rail layout toggle, and the iOS status bar, while scrolling toward older messages or reaching either end restores them. The keyboard dismiss button stays available, and interactive back-swipe stays active even while the Back button is hidden.

A **Fit to screen** / **Expand** button in the thread rail switches between that full-width mode and giving the system rail dedicated horizontal space. When fitted to the screen, the thread resizes beside the rail and keeps the rail buttons and iOS status bar visible while scrolling. The choice persists in mobile preferences (`foldedDuoThreadFitToScreen`).

## Back swipe while Back is hidden

UIKit disables `UINavigationController`'s interactive pop gestures whenever `navigationItem.hidesBackButton` is `true` by rejecting touches in its delegate's receive-event check. Because hiding the rail on scroll sets `headerBackVisible: false`, screens that opt in via `unstable_allowBackSwipeWhenBackHidden` mount `NativeBackSwipeGuard` ([T3BackSwipeView.swift](../../../apps/mobile/modules/t3-native-controls/ios/T3BackSwipeView.swift)) when attached, poppable, and not withheld for `preventRemove` or `gestureEnabled: false`. The guard temporarily proxies the enclosing poppable `UINavigationController`'s gesture delegates only while Back is hidden for that screen—allowing touches through while forwarding `gestureRecognizerShouldBegin:` unchanged to `RNSStackPopGestureDelegate` and UIKit.

## Native status bar

Upstream [#44161](https://github.com/pingdotgg/t3code/pull/44161) established that iOS reads status bar appearance from the native screen surrounding the workspace tabs. We keep its theme handling and pass visibility from the visible route through that same screen, including in stacks opened without Home. [#50550](https://github.com/pingdotgg/t3code/pull/50550) covers Duo sheets in the separate Nitro client. [Discussion #49372](https://github.com/pingdotgg/t3code/discussions/49372) concerns the full-screen image viewer.

The thread header uses the existing rail state while its route and tab are active. This keeps the clock and battery in sync with the controls without changing the vertical bar layout or adding another scroll listener. Leaving the thread releases its status bar preference.
