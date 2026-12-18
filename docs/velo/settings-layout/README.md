# Settings layout

Workstreams and project import used to sit above the settings scroll area. Desktop updates and fleet setup had their own spacing. That left switches and buttons on different edges and kept unrelated controls in view while scrolling.

## Upstream

The merged [settings layout cleanup](https://github.com/pingdotgg/t3code/pull/10177) and [provider row fix](https://github.com/pingdotgg/t3code/pull/18190) established shared groups and row-based sizing. This pass adapts the merged [advanced row](https://github.com/pingdotgg/t3code/pull/51880) and [scope picker](https://github.com/pingdotgg/t3code/pull/53142) fixes for mTalk's machine labels. The open [scrollbar issue](https://github.com/pingdotgg/t3code/issues/42393) and [search focus discussion](https://github.com/pingdotgg/t3code/discussions/33387) concern the modal itself. The fork-specific spacing came from how pages composed its children.

The mobile layout follows upstream’s [Language move to General](https://github.com/pingdotgg/t3code/pull/37553) and [Voice grouping](https://github.com/pingdotgg/t3code/pull/50681). The [provider alignment issue](https://github.com/pingdotgg/t3code/issues/51268) describes the switch shifting on rows with a disclosure arrow. The [mobile list discussion](https://github.com/pingdotgg/t3code/discussions/40412) asks for consistent controls across clients.

Upstream [discussion #34466](https://github.com/pingdotgg/t3code/discussions/34466) proposes remembering the last category during a session. The earlier [tab restoration proposal](https://github.com/pingdotgg/t3code/pull/11663) closed without merging.

## Decision

Keep device preferences, per-machine actions and fleet setup in their existing categories. Use the shared page, section and row components so page width, dividers and search focus follow the same rules across web and desktop. Patching margins on each standalone panel would still leave those panels outside the page scroll area.

In General, Workstreams belongs with sidebar preferences. Recent changes and optional BigQuery setup follow the everyday controls and retain their machine labels. In Projects, the picker comes first and import scrolls with the page. In Environments, fleet setup, search and the repository catalog each have a heading and their own actions.

On mobile, keep the native grouped list. Use the same heading gaps and row insets as desktop. Put the disclosure arrow inside the provider’s details button so the separate switch always sits on the trailing edge. A machine can allow history without allowing new threads, so list its history independently of Ask mTalk.

On desktop and web, reopening Settings from a thread returns to the last screen in that window. Remember the scope, provider, expanded sections and scroll position in memory. Explicit links still choose their own destination. Sign-in stays with the hub so returning to Settings cannot start a second login.
