# Cross-reader consistency

When refreshes of different keys appear together, and when two components
reading the same key can disagree.

Lane keeps each key's promise in `useState` + `useTransition` rather than in a
`useSyncExternalStore` read during render. That is what makes it
transition-native — a suspending read holds the previous screen instead of
forcing a synchronous fallback (see [Transitions, and the back/forward
caveat](./integrations.md#transitions-and-the-backforward-caveat)). The trade is
that Lane converges readers *after* a commit rather than preventing an
inconsistent one.

## When different keys update together

**If a list and its count should change together, invalidate both synchronously
in the same handler.** Each mounted `useLane` reader starts its own transition.
In one React root, those transitions share the event's transition lane, so
both previous values stay on screen until the slower read finishes. A single
focus event that refetches both keys works the same way.

Lane leaves that grouping to React. Overlap alone gives you no guarantee.
[React 19.3](https://react.dev/blog/2026/09/09/react-19-3#changelog) can commit
unrelated transitions independently. In React 19.2, a slow refresh can hold up
even a later transition on another key in the same root.

Here's what Chrome showed with Lane 0.11.0 and two mounted readers in one
root. We invalidated B first. Each cell shows the screen **after A loads,
while B is still pending**.

| When you invalidate A | React 19.2.7 | React 19.3.1 |
| --- | --- | --- |
| Immediately after B in the same handler | Old A, old B | Old A, old B |
| In a separate timer 100 ms later | Old A, old B | New A, old B |

Once B loads, both values are new. The timer just separates the events.
Even on 19.3, updates that join the [same async Action](#announce-pending-at-the-start-of-a-mutation-not-the-end)
can still wait for each other across events.

`background: true` selects `isBackgroundPending` instead of
`isInvalidationPending`. Both paths use React transitions and gave the same
results above. A slow background refresh can also delay a `lane.set` on
another key or a tab switch in `startTransition` when they share the event.
On 19.3 either can commit first if started independently in a later event.
An urgent tab switch can go ahead on either version.

## What holds

**Subscribed readers of one key converge in a single commit.** Invalidation
notifies every subscriber synchronously, in one tick, so their transitions share
React's per-event transition lane and land together. No frame shows them
disagreeing.

**Readers of one key agree on which pending flag is set.** A reader subscribes
in the layout phase of the commit that mounts it — on the line after the
reconciliation that reads the store — so there is no window in which a change
reaches neither channel, and every reader of a key learns about an update from
the notification itself rather than by noticing afterwards that the store moved.
Which transition an update converges through is something only the notification
knows, so a reader that had to work it out after the fact could report
`isBackgroundPending` where its siblings report `isInvalidationPending`. None of
them has to.

**An uncommitted mount is never pinned to a superseded promise.** A suspended
fiber has not committed, so React re-runs its `useState` initializer on every
retry, and whatever the store holds at the last retry is what renders. The retry
does not have to wait for the old load: such a reader has no subscription to
notify, so when `set`, `invalidate`, `remove`, or collection moves the key on,
the store ends the promise it is suspended on. That holds whether or not the
loader forwards its `signal`.

**A pending promise is absorbed by Suspense.** `use()` tags a thenable the first
time it sees one, so even a promise the store considers settled suspends the
first reader that touches it. The update is routed through Suspense, where a
transition holds the previous screen. This is why an ordinary
`invalidate` → refetch cannot produce an inconsistent frame on its own: the
reader that mounts mid-refetch waits on the very promise the mounted readers are
waiting on, and they all wake together.

## What does not

> Readers of one key can show two different values when an **urgent render-phase
> read** of that key happens while a **transition on the same key cannot commit**
> — and only for as long as that transition stays blocked.

Three things have to be true at once:

1. **A render-phase read.** Either a fresh mount, or a reader switching its
   `key` / lane / `enabled`. A reader that is already mounted converges through
   its subscription instead.
2. **The read does not suspend.** Because `use()` tags a thenable on first
   sight, this is the hard one to satisfy — it needs a promise React can already
   read synchronously.
3. **A transition on that key that cannot commit yet.** Not "the refetch is
   slow": readers waiting on the same promise wake together. It takes something
   *else* holding the transition back.

Condition 3 is what you control. It appears when a single transition does more
than one thing and one of them is slow:

```tsx
onClick={() => {
  setShowDetail(true);                    // urgent — commits on its own
  startTransition(() => {
    lane.set(["task", id], task);         // ready immediately
    lane.invalidate(["activity"]);        // slow — holds the transition back
  });
}}
```

`showDetail` commits at once, and the detail view reads `["task", id]` straight
from the store, so it shows the new task while the already-mounted readers of
that key are still on the old one — until `["activity"]` resolves. A reader
switching its key onto `["task", id]` in the same click does the same thing.

## Avoiding it

### Keep one key's update at one priority

Put the state change that causes the render-phase read — the mount, the key
switch — in the same transition as the write:

```tsx
onClick={() => {
  startTransition(() => {
    setShowDetail(true);                  // now part of the same transition
    lane.set(["task", id], task);
    lane.invalidate(["activity"]);
  });
}}
```

React now holds the previous screen until the whole thing can commit, and
everything lands together. **This alone removes both entry points.** Urgent
updates that don't cause a read of the key are irrelevant — the rule is about
splitting *one key's* update across priorities, not about avoiding urgent
updates.

### Don't create readers you don't need

Every reader of a key is another independently scheduled convergence, so the
window above only exists where a key has more than one. Reading `["task", id]`
in a parent and again in its child costs one request either way — dedupe sees to
that — but it doubles the number of things that have to agree, for data a prop
would have carried. Read where the data enters the screen and pass it down; read
the same key twice only across genuinely separate surfaces, where threading a
prop would mean routing it through components that have no business knowing
about it. See
[read a key once, then pass the value down](./common-mistakes.md#read-a-key-once-then-pass-the-value-down).

### Decide what the newly revealed content does

This is a presentation choice rather than a consistency one, but it is the one
you will notice:

- **No `<Suspense>` of its own** — the commit waits for everything, and the new
  content appears with the rest.
- **Its own `<Suspense>`** — the new content shows its fallback while the
  existing readers keep their current value.

Neither is inconsistent; they just feel different. Pick per surface.

### Under `<Activity>` and router keep-alive

<a id="activity"></a>

A hidden `<Activity>` — including the router keep-alive Next builds on it — is
the one place a reader can hold a value the store has moved past, so it gets its
own account here.

**What hiding does.** The subtree keeps its state and its DOM, which is why
revealing it is instant, and React tears down its effects, which is why the
reader stops being a subscriber. Notification is Lane's only channel to a mounted
reader, so for as long as the tree is hidden, nothing that happens in the store
reaches it. Hidden trees also keep *rendering* (a context change, a parent
re-render), and Lane deliberately does not read on those renders: reading while
hidden would fetch data that is stale again by the time anyone sees it.

**What revealing does.** A reveal re-creates layout effects inside the commit
that unhides the tree, before paint, and Lane reconciles there: it compares the
promise the reader is holding against the store's current one, and adopts the
store's if they differ. Four outcomes, all decided by what the store holds
rather than by what happened while hidden:

| Store state at the reveal | What the first revealed frame shows |
| --- | --- |
| the same promise the reader holds | that value, immediately — no work, no request |
| a replacement that has landed (a publication, a `set`, a finished read, a warmed prefetch) | the replacement, adopted synchronously — no fallback |
| a replacement still loading | the boundary's fallback, until it lands |
| invalidated or absent (removed, collected) | the boundary's fallback, with the re-read starting *at* the reveal |

The last row is the guarantee worth stating plainly: **an invalidated value is
never painted.** The correction happens in the same task as the unhide, and the
browser does not paint mid-task, so there is no frame in which the old value is
on screen.

**A reveal that carries a publication converges in the render itself.** When the
reveal re-renders the tree under a new publication — an App Router navigation that
re-streams the payload — readers adopt the new seed during that render, inside the
navigation's transition, and the whole thing commits once. That is what keeps a
framework's "fetch, then reveal" intact instead of converting resolved data into a
loading state.

Per ownership, in one line each:

- **[Published keys](./api-reference.md#external--a-read-the-owner-publishes)** —
  a reveal that carries a republication converges in that render; one that does
  not shows what the tree held. If the value is *gone* — invalidated while the
  tree was hidden, or collected with its payload — the reveal's re-read
  suspends and asks the owner through
  [`refresh`](./api-reference.md#refresh--the-owner-ask); nothing was asked
  while the tree was hidden, which is the point of deferring the ask to the
  read. Retention needs no `gcTime` tuning because it is
  [reachability](./api-reference.md#external-retention): as long as the framework
  holds the payload or a committed reader holds the promise, the value is there.
  A client write onto the key shares that retention — it takes the place of what
  it overwrote — so a `set` that converged behind the hidden tree is still there
  at the reveal, before anything has read it, for exactly as long as the
  publication it replaced would have been.
- **Client-owned keys** — converge through notifications while visible, and
  through the reveal reconciliation for everything missed while hidden. Retention
  is `gcTime`: if the entry was collected while the tree was hidden, the reveal
  re-reads through the loader and falls back until it lands.

#### Flash-free reveals: a read that has landed says so

`use()` cannot tell whether a promise it has never seen is settled, so it
suspends once to find out. That is usually invisible, because a suspend inside a
transition holds the current screen. **A reveal is not a transition**: it adopts
from a layout effect, a synchronous update with nowhere to wait, so the boundary
commits its fallback and comes back on a retry React throttles fallbacks on for
~300ms. Mounting a reader from a plain `setState` — opening a modal, switching a
tab — is the same kind of update.

So Lane writes the answer on the promise, as `status` and `value`
([React's promise cache protocol](https://react.dev/reference/react/use#how-to-implement-a-promise-cache)).
A value handed to the store — `set(key, value)`, a `<LaneHydration>` seed — has
them when it is handed back, with no microtask in between; a load has them as
soon as it fulfills. `use()` reads either in the render that receives it, so **a
reveal that adopts a read which has landed commits without a fallback**, even
though nothing has ever read it: a mutation converged behind a hidden tree, a
navigation's payload seeding a key the tree never saw, a `lane.prefetch` that
finished before the click.

What this does not buy is a promise that is still loading. A pending replacement
suspends, as it should: it has nothing to show, and the boundary's fallback is
the specified presentation for a new appearance. Nor does it reach
`useLanesAll`, whose `Promise.all` is a new promise React has not seen: a
synchronous mount of a warmed batch still suspends once.

### Announce pending at the start of a mutation, not the end

*(Every key, published or not. On a published key `invalidate` is what asks the
owner, so announcing it early buys the same thing it does anywhere else — except
after a revalidating Server Action, whose own transition is already the pending
signal and whose response already carries the new payload.)*

```ts
await saveTodo(patch);
lane.invalidateAll(["todos"]);   // readers learn about it only now
```

Notification is Lane's only channel to a reader, so this leaves every reader
showing nothing for the whole request — stale data with no sign that anything is
happening. Which tool fixes that depends on what the action gives you, in this
order:

1. **The action resolves to the key's value** → [`set(key, promise)`](./api-reference.md#set)
   publishes the in-flight promise under that key: pending starts with the
   action, and there is no second round-trip. Only for a promise of the key's
   *value* — a mutation's promise does not go here, or its failure arrives at
   every reader as `error`.
2. **You can show the outcome before it lands** → `useOptimistic`. The reader
   already shows the new state, so pending is not the right signal at all.
3. **Neither** → [`startInvalidationTransition`](./api-reference.md#startinvalidationtransition--pending-from-the-start-of-an-action),
   for the action that refreshes a list, a counter, and a detail view it returns
   none of. Run the action in the reader's transition; the other keys that should
   look busy join with `lane.startInvalidationTransition(scope)` from inside it,
   in the same synchronous fan-out, so the whole set goes pending in one tick and
   converges in one commit:

```ts
startInvalidationTransition(async () => {
  await saveTodo(patch);   // announces ["counters"] from inside, and converges it
  invalidate();
});
```

None of this is a default to apply everywhere. When the pending signal is
already where the user is looking — a submit button on `useActionState` — and
the affected reads are elsewhere, the plain shape above is the right one: a
window nobody is watching costs renders and buys nothing. See
[`startInvalidationTransition`](./api-reference.md#startinvalidationtransition--pending-from-the-start-of-an-action)
for the rest.

### Let readers of one key agree on freshness

`staleTime` and `gcTime` are the reader's, and readers of one key that disagree
about them get a policy decided by whoever acted last: the earliest trigger
refreshes for everyone, and the last reader to leave decides how long the value
outlives them all. Neither is wrong, and both are hard to predict from any one
component. Share the options object, or derive it from one place.

A [published key](./api-reference.md#external--a-read-the-owner-publishes) cannot
have this problem: its read spec carries no freshness options at all — freshness
is the owner's — so every reader of it agrees by construction, and the
publication is what changes the value for all of them at once. What a reader
*can* say is "this is stale now", explicitly, with `invalidate`; that is an
event, not a policy, and every reader of the key sees the same one.

## What not to reach for

- **Wrapping the read in `useSyncExternalStore`.** Its consistency check is a
  passive-effect snapshot comparison followed by a *synchronous* re-render. That
  is the de-opt Lane exists to avoid: it would force Suspense fallbacks during
  transitions and change how `useDeferredValue` commits downstream. It buys back
  a narrow window at the cost of the model.
- **`flushSync`.** Same de-opt, applied by hand.
- **Catching up in a layout effect.** A synchronous update before paint is still
  an urgent update: it jumps ahead of any pending transition, so it can split a
  multi-key update that was meant to be atomic.

## Where this is pinned

`packages/lane/src/__tests__/tearing.test.ts` checks agreement between readers
of one key against a log of *committed DOM frames*, so a frame that is repaired
one commit later still fails the test.
`transition-entanglement.test.ts` pins the React behavior the pending window
relies on: a reader invalidated from inside `startTransition(async () => …)`
joins that transition rather than opening one of its own, and an empty
`startTransition` still reports pending for as long as the enclosing scope runs.

## See also

- [Design notes](./design-notes.md) — why Lane is transition-native by
  construction.
- [Transitions, and the back/forward caveat](./integrations.md#transitions-and-the-backforward-caveat)
  — the routing side of the same trade.
- [Common mistakes](./common-mistakes.md) — the anti-patterns, in detail.
