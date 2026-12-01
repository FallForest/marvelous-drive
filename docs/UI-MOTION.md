# UI motion

Motion is a layer of this app, not a decoration sprinkled on components. It has
three layers, a vocabulary, and ten rules — each rule is a bug that shipped once
and cost an afternoon to find.

```
styles/tokens.css    values only: colour, radii, --duration-*, --ease-*, --press-scale
styles/motion.css    keyframes + utilities (.motion-rise, .stagger, .press) + the contract
components/screens   consume names; never invent a duration, curve or scale
lib/motion.js        the same semantics on the JS side (timings, stagger cap, VT guard)
```

Each layer may only reference the ones above it. A component that needs a new
value adds a token first — that is what keeps "make everything 20% snappier" a
one-edit change.

## The vocabulary

Choose by intent, never by duration.

| The user… | Use | Token |
| --- | --- | --- |
| pressed a control | `.press` / `:active{transform:scale(var(--press-scale))}` | `--duration-instant` (80ms) |
| hovered a row | colour cross-fade | `--duration-fast` (140ms) |
| opened a menu | `.motion-rise` below the anchor / `.motion-sink` above it | `--duration-base` (220ms) |
| opened a dialog | `motion-sheet-in` from `scale(.97)` | `--duration-base` |
| switched screen | View Transition + `.motion-enter` on the swapped column | `--duration-base` |
| saw a list appear | `--i` stagger through `announceEntrance()` | 28ms steps, capped at 10 |
| expanded a folder | `motion-disclose` on the tree group | `--duration-fast` |
| waits on the network | `.spinner` / `.skeleton` | `--duration-loop` |

**Exits are always at least as fast as entrances** — 140ms out against 220ms in.
A dialog that takes as long to leave as to arrive feels stuck.

Springs (`--ease-spring-snappy`, `--ease-spring-bouncy`) are sampled from a
damped harmonic oscillator, not hand-tuned bezier, which is why the overshoot
reads like UIKit. Move with a spring; change colour or opacity with
`--ease-standard` — overshoot on a colour looks like a rendering glitch.

## The ten rules

| # | Rule | The failure it prevents |
| --- | --- | --- |
| 1 | Entrances fill `backwards`, never `both` | Hover and `:active` silently stop working |
| 2 | No standing `will-change` | A flash when the element changes render mode |
| 3 | Never transition `width`/`height`/`top`/`left` | Layout on every frame (jank) |
| 4 | Durations and curves come from tokens | "Make it 20% snappier" becomes a rewrite |
| 5 | One focus indicator per control | Two nested rings; the inner one hides content |
| 6 | Scope transition suppression to the swapped surface | The whole sidebar blinks on navigation |
| 7 | Page roots animate via a class, not inline | The page's entrance replays after the cross-fade |
| 8 | Cap the stagger index (10) | 20 items = half a second of waiting |
| 9 | Exits are never slower than entrances | The surface feels stuck |
| 10 | JS animation checks `prefers-reduced-motion` | The OS setting is ignored outside CSS |

## How the drive uses it

- **Press feedback** — every pressable surface (`.btn`, `.icon-btn`, `.side-row`,
  `.frow`, `.gcard`, `.menu-item`, `.segmented button`, `.crumb`, `.user-row`)
  shrinks on `:active`. This one line does more for perceived quality than any
  entrance animation.
- **One entrance per navigation** — `paintRoute()` in `app.js` cross-fades the
  `.view` column through `withViewTransition()` when the route token changes. A
  local re-render (star toggle, sort, view switch) keeps the same token and paints
  plainly, so the list never replays.
- **First paint** — when there is no previous paint to cross-fade from, the page
  root wears `.motion-enter` and the rows stagger. `onceOnRoute()` keys the run on
  the route, and the class is removed only after the **last** row has settled
  (`--duration-base + cap × step`), because cancelling a staggered row mid-flight
  leaves no fill and it snaps back to `opacity:0` — a flash.
- **Overlays** — dialogs spring in from `scale(.97)`, drawers slide from the inline
  end, menus arrive from the edge they are anchored to. All three play a faster
  exit before unmounting (`dismissOverlay()` in `lib/ui.js`).
- **Reduced motion** — `tokens.css` collapses the durations, so travel becomes a
  cross-fade without a component opting in. JS paths check
  `prefersReducedMotion()` before adding a class or starting a transition.
- **The shell is an interface, not a document** — `base.css` makes everything
  unselectable by default (`html,body{user-select:none;caret-color:transparent}`)
  and content opts back in. Clicking a label that has no focusable target used to
  leave the browser a collapsed caret to draw, blinking between two words of a
  heading; dragging across the sidebar painted a text highlight over the chrome.
  `user-select` alone does not stop the caret, which is why `caret-color` is set
  with it. File names, previews, counts and error text stay selectable; fields
  reset both properties so typing keeps a real caret.

  The rule lives on the viewport and is inherited, **not** on `#app *`. An id
  beats any class, so an `#app *` reset would force every opt-in to use
  `!important` or an id of its own — the opt-in list is the one thing that must
  stay cheap to extend.

## Selects

There is no `<select>` in the shell, and adding one would be a regression: the
browser/OS paints the popup list and its highlight itself, so a themed control
still opens a white (or system-blue) sheet over a near-black UI. The control
also sizes itself from its widest option, which is how one dropdown drags a
toolbar row out of alignment.

`lib/select.js` provides the two shapes a form needs, both backed by
`openMenu()` from `lib/ui.js`:

| Shape | Use | Class |
| --- | --- | --- |
| `renderSelect({ name, value, options, onChange })` | inside a `.field` | `.select` |
| `renderMenu({ value, options, onChange })` | in a row of buttons (sort) | `.btn-menu` |

Both expose `.value` like a form control, so the submit handler that read a
native select keeps working. Both mark the current row with a tick and
`role="menuitemradio"`; the unchecked rows keep an invisible spacer icon so
every label starts on the same x.

A filter form needs more than `.value`, and `renderSelect` keeps all of it:
`name` lands on the trigger, so `form.querySelector('[name=kind]')` finds the
control exactly as it found the `<select>` it replaced; choosing a row
dispatches a bubbling `change` with the trigger as `target`, which is the event
those forms already listen for; and `data-value` carries the current value for
anything that reads attributes. That is why the recycle bin's filter is still
one navigation and the URL is still the only state.

In a filter form the dropdown must also *look* like the field beside it — same
30px box, same `--surface-2` fill, same `--control-border`. It is a `<button>`,
whose default geometry is not a field's, so `.select.search-select` (and the
trash/shares equivalents) restate those three values. Without them the control
is 0px tall next to 30px inputs.

The chevron is the shared `chevron-down` glyph, not a CSS triangle — the old
triangle was positioned `13px` from the top of a `26px` control, i.e. 2px below
the optical centre.

**Layering:** `--z-menu` is above `--z-modal`, because a dialog contains
controls that open menus. At the original 60-under-70 a menu opened inside the
share dialog was painted underneath the scrim — present in the DOM, invisible
to the user.

## Verifying

```sh
npm run motion-lint     # static: the ten rules, via scripts/motion-lint.mjs
npm run motion-check    # static + runtime feel check (needs a running server)
```

`scripts/motion-lint.mjs` is vendored from the skill so CI does not need the skill
installed. `scripts/feel-check.mjs` covers what a linter cannot see: that a real
pointer press actually shrinks a row, that row 13 waits 280ms and not 364, that a
star toggle does not replay the entrance, that the view-transition flag is
released, and that no `will-change` is left standing afterwards. It drives Chrome
over the DevTools protocol, so it needs `npm start` and Chrome or Edge.

## Adding motion to a new surface

1. **Name the intent** from the vocabulary table. Do not start from a duration.
2. **Check the utilities first** — `.motion-rise`, `.motion-sheet`, `.stagger`,
   `.press`. A second copy of the same entrance is how a system starts to drift.
3. **If nothing fits**, add the token to `tokens.css`, then the keyframe and
   utility to `motion.css`, then use it. Three files, in that order.
4. **If JS needs the timing**, read it from `lib/motion.js` rather than repeating
   the literal.
5. **Run the linter** and, for anything interactive, the feel check.
