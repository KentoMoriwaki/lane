# Common mistakes

Patterns people (and AI agents) reach for out of React Query / SWR / `useEffect`
habit, and the use-lane way to write them instead.

The single best heuristic: **if you are adding `useState` / `useEffect` /
`setState` around data that came from a Lane read, stop — that is almost always
the mistake.** Lane keeps the data in React state *for you*, behind the promise.
You read it with `use()`; Suspense, Error Boundaries, and transitions do the
rest. There is no second copy to keep in sync.

For the reasoning behind these rules, see [design notes](./design-notes.md); for
exact signatures, [API reference](./api-reference.md).

## Reading data

How you read a Lane promise — and where loading and errors actually live.

### Reading data through an effect (the big one)

**Don't** fetch in an effect and mirror the result into state:

```tsx
function Profile({ id }: { id: string }) {
  const { promise } = useLane({
    key: ["user", id],
    loader: ({ signal }) => fetchUser(id, signal),
  });
  const [user, setUser] = useState<User>();
  const [error, setError] = useState<unknown>();

  useEffect(() => {
    promise.then(({ data }) => setUser(data)).catch(setError);
  }, [promise]);

  if (error) return <ErrorView />;
  if (!user) return <Spinner />;
  return <h1>{user.name}</h1>;
}
```

This re-creates everything Lane and React already give you, and it is *worse*:
the `.then` resolves after commit (an extra render with no data), the mirrored
state can tear from the promise under concurrent rendering, and you lose
transitions, so the screen flashes on every refetch.

**Do** read the promise with `use()` and let the boundaries own loading/errors:

```tsx
function Profile({ id }: { id: string }) {
  const { promise } = useLane({
    key: ["user", id],
    loader: ({ signal }) => fetchUser(id, signal),
  });
  const { data: user } = use(promise);
  return <h1>{user.name}</h1>;
}

// Loading and errors live in the boundaries — once, around the subtree:
<ErrorBoundary fallback={<ErrorView />}>
  <Suspense fallback={<Spinner />}>
    <Profile id={id} />
  </Suspense>
</ErrorBoundary>;
```

No `useState`, no `useEffect`, no `.then`. (Also don't make the component `async`
or `await` the promise in the body — `use(promise)` is the read.)

### Reads that wait for each other

A `use()` that suspends ends the render there. Nothing below it runs, including
the reads on the next lines, so each starts only when the one above has come back.

**Don't** unwrap a read before the next one has started:

```tsx
const user = use(useLane(userLanes.current()).promise).data;
const projects = use(useLane(projectLanes.list()).promise).data; // starts after `user`
```

**Do** call every hook first, then unwrap:

```tsx
const userRead = useLane(userLanes.current());
const projectsRead = useLane(projectLanes.list());

const user = use(userRead.promise).data;
const projects = use(projectsRead.promise).data;
```

Reads that depend on each other's data have no such order to choose. Load those
together in one loader, or start the second with `lane.prefetch` where its key is
first known.

### "But I need a loading / error state"

You have them — they live in React, not in your component's state:

| You want | Use |
| --- | --- |
| Initial loading (no data yet) | a `Suspense` fallback |
| Initial-load failure (nothing to show) | an Error Boundary |
| "Refreshing" while the current data stays on screen | `isInvalidationPending` (explicit) / `isBackgroundPending` (focus, poll, …) from `useLane` |
| A refresh that failed *over* existing data | `error` from `use(promise)` — render `data` **and** a small inline hint |

**Don't** keep `const [isLoading, setIsLoading] = useState(true)` — there is no
place to set it correctly and it duplicates Suspense.

**Don't** treat `error` as fatal (throwing it, or replacing the whole UI).
A failed load keeps the last good `data`; show it with a non-blocking hint. Only
a load with nothing to serve — no previous value, and no `fallback` that returned
one — rejects and reaches the Error Boundary.

## Loading & revealing on your terms

Three patterns, one idea: **owning a read and suspending on it are separate
acts.** `useLane` starts (and caches) the load; `use()` is what suspends and
reveals it — and unlike other hooks, `use()` may be called conditionally. So you
get to choose *whether* to load (gate the loader), *when* to reveal (gate the
`use()`), and *how* to switch keys without a flash (transition the change).

### Conditional reads (gate the loader)

**Don't** break the rules of hooks to skip a read:

```tsx
if (id) {
  const { promise } = useLane({
    key: ["user", id],
    loader,
  }); // conditional hook call
}
```

**Do** gate the read by passing `loader: undefined`, then unwrap conditionally:

```tsx
const { promise } = useLane({
  key: ["user", id],
  loader: id ? ({ signal }) => fetchUser(id, signal) : undefined,
});
const user = promise ? use(promise).data : null;
```

A gated read fetches nothing, subscribes to nothing, and stores nothing — use it
for data you might *never* need. The opposite need — load now, reveal later — is
[deferred reads](#deferred-reads-preload-reveal-lazily), next.

### Deferred reads (preload, reveal lazily)

You want a slow read's data, but not at the cost of first paint — render the
screen now, fill that one region in when it resolves, and never flash a fallback.

**Don't** reach for an effect + `setState` (the big one again), and **don't** gate
the *loader* to "hold it back" — `loader: reveal ? loader : undefined` delays the
FETCH, so the data lands late, not early. Gating the loader is the
[conditional](#conditional-reads-gate-the-loader) case — for data you might
*never* need.

**Do** keep the loader always set (the fetch starts and caches immediately), gate
only the `use()` call, and flip the reveal inside a transition, so the suspend
holds the committed placeholder instead of showing the fallback:

```tsx
const [reveal, setReveal] = useState(false);
const [isPending, startTransition] = useTransition();

useEffect(() => {
  startTransition(() => setReveal(true)); // reveal after the first commit, in a transition
}, []);

// Loader always set → the fetch starts on the first render, not when revealed.
const { promise } = useLane({
  key: ["graph", id],
  loader: ({ signal }) => fetchGraph(id, signal),
});

if (!reveal) return <GraphSkeleton busy={isPending} />; // first render: no use(), no suspend
const { data } = use(promise); // now suspends — the transition keeps the placeholder
return <Graph data={data} />;
```

The `useState` / `useEffect` here drive the *reveal* (local UI state), **not**
the data — the data still comes from `use(promise)`. See
[deferred reads](./api-reference.md#deferred-reads-render-first-swap-when-ready)
for staggered reveals and the full set of caveats.

### Key changes that flash (filters, navigation, props)

A key built from changing input — a filter, the route, or a prop — suspends and
flashes the Suspense fallback when that input changes, unless the change runs in a
transition. **Don't** stash the previous data in state to paper over it, and
**don't** change the key outside a transition.

**Do — transition at the source.** Whoever owns the state change wraps it, so the
key change is non-blocking:

```tsx
const [isPending, startTransition] = useTransition();
const select = (next) => startTransition(() => setSelectedId(next));
```

When the key derives from a **prop**, that source is usually the *parent* — it
should wrap the update so the child's key change is held. Lane keeps the promise in
React state, so the current screen stays live until the next one resolves; no
hand-rolled "keep previous data" needed. (A genuine *initial* load still suspends —
that is expected.)

**Do — defer locally when you don't own the source.** If the prop changes urgently
(a router param, a parent you can't change), or you want *only this subtree* to lag
while the rest updates now, `useDeferredValue` the input and derive **both the key
and the loader** from the deferred value:

```tsx
function Detail({ id }: { id: string }) {
  const deferredId = useDeferredValue(id);
  const isStale = deferredId !== id; // drive a pending affordance off this
  const { promise } = useLane({
    key: ["user", deferredId],
    loader: ({ signal }) => fetchUser(deferredId, signal),
  });
  return <Profile user={use(promise).data} stale={isStale} />;
}
```

Use the deferred value for the loader too, not just the key: during the lagging
render `useDeferredValue` returns the *old* `id` while the raw prop is already
the new one, so mixing them would register the old key against a fetch for the
new target. A genuine first load still suspends, so keep a `<Suspense>` above.
See [transitions & the back/forward
caveat](./integrations.md#transitions-and-the-backforward-caveat).

## Suspense boundaries decide what stays mounted

A boundary is not just where the spinner goes — it is the unit of UI that
**survives its own initial reads**. A read with no prior value suspends to the
*nearest ancestor* boundary, and React replaces everything below it with that
fallback until the read resolves. So a lazily mounted surface that fires an initial
read — a **modal, popover, combobox, dropdown, tab panel, drawer** — *unmounts
itself* (closes, loses focus, drops in-progress input) when its only boundary is
out on the page.

This is the one migration surprise with no analogue in the `isLoading` world: a
flag renders a spinner *in place*, but a suspend tears the subtree down to the
ancestor fallback.

**Don't** rely on a page-level boundary for content that opens in an overlay:

```tsx
// The page's <Suspense> is the nearest boundary. Opening this modal fires an
// initial read → it suspends → the *page* fallback replaces the modal. It closes.
<Modal isOpen={open}>
  <FilterEditor id={id} /> {/* reads options via useLane → suspends */}
</Modal>
```

**Do** give each ephemeral surface its own boundary at its content root, so the
fallback renders *inside* it and the surface stays mounted:

```tsx
<Modal isOpen={open}>
  <Suspense fallback={<Spinner />}>
    <FilterEditor id={id} />
  </Suspense>
</Modal>
```

The same rule covers **tab panels** (a boundary per panel, tab changes in a
transition) and **popover / combobox option lists** (the boundary goes inside
the popover, not on the trigger).

Mind the split: this is about a surface's *initial* read. Once a value exists,
changing a filter or key *inside* the surface rides a transition and keeps it
live (see [key changes that
flash](#key-changes-that-flash-filters-navigation-props)) — no extra boundary
needed for that.

## Keys & the loader

The two inputs to `useLane`: the **key** that identifies a read, and the
**loader** that runs it.

### Keep keys stable and serializable

**Don't** put a value that changes every render into the key — it refetches every
render:

```tsx
useLane({
  key: ["search", { q, ts: Date.now() }],
  loader,
}); // new key each render → fetch storm
```

**Do** derive the key deterministically from its inputs:

```tsx
useLane({
  key: ["search", q],
  loader,
}); // same q → same key → one shared, cached request
```

The loader is the opposite: Lane dedupes by **key**, not by loader identity, so
the loader can be an inline arrow — you do **not** need `useCallback` on it. Just
let it close over the current inputs.

### Sharing the key but not the loader

A key factory is the usual first step in organising reads, and on its own it
solves half the problem: the key is shared, while the loader and the options stay
at each call site.

**Don't** let the halves drift apart:

```tsx
// keys.ts
export const taskKeys = { detail: (id: string) => ["task", id] as const };

// One component
useLane({
  key: taskKeys.detail(id),
  loader: ({ signal }) => fetchTask(id, signal),
  staleTime: 60_000,
});

// Another — same key, different freshness, and (here) the wrong loader entirely.
useLane({
  key: taskKeys.detail(id),
  loader: ({ signal }) => fetchTaskSummary(id, signal),
});
```

Both compile. Both write to the *same entry*, so whichever mounts first decides
what the key holds, and the second reader shows data it did not ask for.

**Do** define the read once and pass it around:

```tsx
// lanes/tasks.ts
export const taskLanes = {
  detail: (id: string) =>
    laneRead({
      key: ["task", id],
      loader: ({ signal }) => fetchTask(id, signal),
      staleTime: 60_000,
    }),
};

// Reads take the definition; entry operations take its key.
useLane(taskLanes.detail(id));
lane.prefetch(taskLanes.detail(id));
lane.invalidate(taskLanes.detail(id).key);
lane.set(taskLanes.detail(task.id).key, task); // checked against what it holds
```

A module that only writes does not have to import the read at all — `laneKey<Task>`
gives it a typed key with no loader attached:

```ts
export const taskKeys = { detail: (id: string) => laneKey<Task>(["task", id]) };

lane.set(taskKeys.detail(saved.id), saved); // still checked
```

Two reads that genuinely differ should differ in their **key** — `["task", id]`
and `["task-summary", id]` are different data and belong in different entries.

### Wrapping the read in a custom hook

The other tempting way to share a read used in two places is a hook. Sharing
belongs in the **read definition**; a hook on top of it subtracts options
without adding anything.

**Don't** wrap `useLane` in a hook that reads the promise for its caller:

```tsx
export function useTask(id: string) {
  const { promise } = useLane({
    key: ["task", id],
    loader: ({ signal }) => fetchTask(id, signal),
  });
  return use(promise); // suspends *here*, for every consumer
}
```

The wrapper decides the suspension point once, for everyone. A component can no
longer take the promise and pass it down, start the read in a parent and `use`
it in a child, or hand it to the boundary that should own the wait — the
patterns under [deferred reads](#deferred-reads-preload-reveal-lazily) all
start from holding the promise. And a hook can only be called from a rendering
component: the same read's definition also serves `prefetch`, `invalidate` /
`set` (via `.key`), snapshots in a Server Component, and event handlers — none
of which can call `useTask`.

**Do** share the definition and let each call site decide the rest:

```tsx
// lanes/tasks.ts
export const taskLanes = {
  detail: (id: string) =>
    laneRead({
      key: ["task", id],
      loader: ({ signal }) => fetchTask(id, signal),
      staleTime: 60_000,
    }),
};

// A component that wants the value here:
const { data } = use(useLanePromise(taskLanes.detail(id)));

// A component that passes the wait down:
const { promise } = useLane(taskLanes.detail(id));
return <TaskPanel promise={promise} />;
```

### Binding a request context into the read factory

The loaders need a session, a tenant, an API client. The tempting move is to take
it at the top of the factory.

**Don't** — it makes the key unreachable:

```ts
export const taskLanes = (ctx: Ctx) => ({
  detail: (id: string) =>
    laneRead({ key: ["task", id], loader: () => fetchTask(ctx, id) }),
});

// Reading is fine.
useLane(taskLanes(ctx).detail(id));

// Naming the entry now needs a request context — in a mutation module, a Server
// Component, an error-boundary retry, a component above the provider.
lane.set(taskLanes(???).detail(task.id).key, task);
```

**Do** put the dependency on the lane and keep the read's arguments to what
decides its key:

```ts
declare module "use-lane" {
  interface LaneRegister { loaderMeta: Ctx }
}

// <LaneProvider loaderMeta={ctx}> — once, where the session lives.

export const taskLanes = {
  detail: (id: string) =>
    laneRead({ key: ["task", id], loader: ({ meta }) => fetchTask(meta, id) }),
};

lane.set(taskLanes.detail(task.id).key, task); // no context needed
```

The obligation that comes with it: the meta is **not part of the key**, so nothing
invalidates when it changes. Scope what it owns into the key, or give each value a
lane of its own with `<LaneProvider key={teamId}>`. Do not reach for `removeAll`:
keys on screen are read again with the old meta. See
[`LaneRegister`](./api-reference.md#laneregister--what-loaders-are-handed-besides-the-key).

### Read a key once, then pass the value down

Lane dedupes by key, so reading `["task", id]` in a parent *and* again in its
child costs one request either way. That makes it tempting to skip the prop and
just read it wherever it is needed. Don't — the cost isn't the fetch.

**Don't** re-read a key a component above you already has:

```tsx
function TaskPage({ id }: { id: string }) {
  const { data: task } = use(useLanePromise({
    key: ["task", id],
    loader,
  }));
  return <><TaskHeader id={id} /><TaskBody id={id} /></>;
}

function TaskHeader({ id }: { id: string }) {
  const { data: task } = use(useLanePromise({
    key: ["task", id],
    loader,
  })); // same data, third reader
  return <h1>{task.title}</h1>;
}
```

**Do** read where the data enters the screen and hand it down:

```tsx
function TaskPage({ id }: { id: string }) {
  const { data: task } = use(useLanePromise({
    key: ["task", id],
    loader,
  }));
  return <><TaskHeader task={task} /><TaskBody task={task} /></>;
}

function TaskHeader({ task }: { task: Task }) {
  return <h1>{task.title}</h1>;
}
```

Three readers of one key are three subscriptions, three pending flags to
reconcile, and three independently scheduled convergences — the whole reason
[cross-reader consistency](./consistency.md) has anything to say. A child taking
a prop cannot disagree with its parent.

**The exception is distance.** Two genuinely separate surfaces — a header badge
and a detail pane in different subtrees — should each read the key rather than
thread a prop through components with no business knowing about it. The rule is
*one owner per key per subtree*, not *one reader per key*. And it is about the
**same** key: rendering N rows that each read a *different* key is the right
shape — see
[batch reads](./api-reference.md#uselanesallreads-options--a-batch-read).

### Don't drop the abort signal

**Don't** ignore the `signal` the loader is handed — a superseded request keeps
running. No reader waits for it, but the network and your server still do the
work:

```tsx
useLane({ key: ["user", id], loader: () => fetchUser(id) });
```

**Do** forward it to `fetch`, so a stale request aborts when the key changes or
the entry refreshes:

```tsx
useLane({ key: ["user", id], loader: ({ signal }) => fetchUser(id, signal) });
```

### Holding an infinite list's depth in component state

An infinite list needs one more fact than its key describes: how many pages it
currently holds. The obvious place to put it is a ref next to the reader,
incremented after each append — and it is wrong in a way that is invisible until
it isn't.

**Don't** track the depth alongside the read:

```tsx
const pagesRef = useRef(1);
const { promise } = useLane({
  key: ["feed", filters],
  // "as deep as I think I am"
  loader: ({ signal }) => fetchPages(filters, pagesRef.current, signal),
});
```

The ref and the cache have different lifetimes, so they drift apart the moment
anything ends one and not the other: remounting (or switching a filter away and
back) restores six pages from cache with no request — and resets the ref to `1`.
The screen shows six pages and the reader believes it has one, so the next load
fetches the wrong thing and nothing says so.

**Do** derive the depth from the value itself, which is what
[`current`](./api-reference.md#uselaneread) is for — or reach for
[`useInfiniteLane`](./api-reference.md#useinfinitelaneread--a-cursor-paginated-list),
which is that pattern packaged:

```tsx
const { promise, loadMore } = useInfiniteLane({
  key: ["feed", filters],
  initialCursor: null as string | null,
  fetchPage: (cursor, { signal }) => fetchFeed({ cursor, filters, signal }),
  nextCursor: (page) => page.nextCursor,
});
const { data } = use(promise); // data.pages, data.hasNext
```

There is now no second copy to desync: the pages live in the value the screen is
rendering, and `loadMore` appends to it. (What a *load* produces is that list's
first page — see
[`useInfiniteLane`](./api-reference.md#useinfinitelaneread--a-cursor-paginated-list)
for why the depth is not reproduced for you.)

## Mutations & local state

Writing data, and the local React state that lives around a read.

### Mutating a key you were given

Everything below applies whoever fills the key. A key a publication seeded — an
RSC payload through [`LaneHydration`](./api-reference.md#lanehydration), a router
loader's data — takes the same `set` / `update` / `invalidate` a client-owned
one does; what differs is *who answers an invalidation*.

**Don't** invalidate a published key for data you are holding:

```tsx
await updateTaskAction(id, patch);  // a Server Action that revalidates
lane.invalidate(["task", id]);      // ✗ the payload is already on its way
```

**Don't** write a *guess* to one either — that is the same mistake as on a
client-owned key, and [`set` is not optimistic UI](#set-is-not-optimistic-ui).

**Do** pick by what you have in hand:

```tsx
// A Route Handler answered with the new task: write what you were given …
const task = await updateTask(id, patch);
lane.set(taskLanes.detail(id).key, task);
lane.update(taskLanes.list(filters).key, (rows) =>
  rows.map((row) => (row.id === task.id ? task : row)),
);
// … and mark what derives from it. Lane asks the owner when a reader needs it.
lane.invalidate(insightLanes.summary().key);
```

```tsx
// A Server Action that revalidates: nothing else to do. The action's response
// carries the re-rendered route, and every seeded key updates from it.
await updateTaskAction(id, patch);
```

See [the ownership rule](./architectures.md#the-ownership-rule) for choosing
where a key lives, [writing to a published
key](./api-reference.md#writing-to-a-published-key) for the full pattern, and
[the two mutation channels](./integrations.md#the-two-mutation-channels) for why
the two shapes above are not interchangeable.

The one pairing that has no answer is still refused: a key that is both **seeded
and read with a client loader** has two loaders, and whichever ran last decides
what is stored. That warns in development.

### Patching state after a mutation

**Don't** call the API and then hand-patch every copy of the data:

```tsx
const updated = await patchUser(id, { name });
setUser(updated);                                              // this copy…
setUserList((xs) => xs.map((u) => (u.id === id ? updated : u))); // …and every other copy
```

**Do** change the source, then converge by re-reading or publishing the confirmed
value:

```tsx
const lane = useLaneInstance();

await patchUser(id, { name });
lane.invalidate(["user", id]);      // re-read the affected key in a transition
// or publish the server-confirmed entity directly:
// lane.set(["user", id], updated);
// and invalidate broader derived reads by prefix:
// lane.invalidateAll(["users"]);
```

There is **no `useMutation`** by design — the mutation call and form state are
React's job; Lane only re-points the promise. See
[mutation convergence](./api-reference.md).

### Publishing responses in the order they arrive

Two saves of one entity can be answered out of order, and a `set` per response
keeps whichever came last. Lane does not know which value is newer. The entity
usually does.

**Don't** publish a response unconditionally when saves can overlap:

```tsx
const task = await updateTask(id, patch);
lane.set(taskLanes.detail(id).key, task); // an older answer may land on a newer one
```

**Do** compare versions in an `update`:

```tsx
const task = await updateTask(id, patch);
lane.update(taskLanes.detail(id).key, (held) =>
  held.updatedAt > task.updatedAt ? held : task,
);
```

Handing back the value it was given leaves the key untouched. A read still in
flight is compared too, since `update` waits for it. Where saves cannot overlap,
because the button is disabled or the form waits for its action, `set` is fine.

### Skipping a read in flight after a mutation

`onlyIf: "settled"` leaves a read that is still loading alone. That suits a poll,
where the read in flight is as good as a new one.

**Don't** use it for what a mutation made stale:

```tsx
await updateTask(id, patch);
lane.invalidate(insightLanes.summary().key, { onlyIf: "settled" });
```

A read that started before the write may have been answered before it as well. It
is kept, and nothing asks again.

**Do** invalidate unconditionally:

```tsx
lane.invalidate(insightLanes.summary().key);
```

### `set` is not optimistic UI

**Don't** use `set` for a *guess*, and don't write optimistic values into Lane
(every consumer would see the guess), or hold them in `useState` with manual
rollback.

**Do** keep optimistic state local to the action with `useOptimistic` /
`useActionState`. `set` is for data you *already have* (server-confirmed); the
rest of the app keeps rendering confirmed data until invalidation or `set`.

This is the whole answer for a published key too. `set` works there — but on
what the mutation *returned*, never on a guess: a published key's readers may be
several screens, and a guess written to the store has no rollback. `useOptimistic`
over the read value stays local to the component that made the change, and is
what covers a round trip that has not come back yet.

```tsx
const { data } = use(promise);
const [optimistic, addOptimistic] = useOptimistic(data, applyGuess);
```

### Editing loaded data (a draft)

"I loaded a user and want an editable form" looks like it breaks the
no-`setState` rule — it doesn't. A **draft is local UI state** (the user's
in-progress edits), not a cache of server data. Lane keeps the canonical value;
the draft is a copy you deliberately fork and mutate. So `useState` / form state
is exactly right here — the trick is *seeding* and *resyncing* it without an
effect.

**Simplest — an uncontrolled form.** Let the DOM hold the draft: seed it from the
loaded value with `defaultValue`, submit with `useActionState`, converge with
`set` / `invalidate`:

```tsx
const { data: user } = use(promise);
const lane = useLaneInstance();
const [, save, pending] = useActionState(async (_prev, form: FormData) => {
  const updated = await patchUser(id, { name: String(form.get("name")) });
  lane.set(["user", id], updated); // publish the confirmed value (or lane.invalidate)
  return null;
}, null);

return (
  <form action={save}>
    <input name="name" defaultValue={user.name} />
    <button disabled={pending}>Save</button>
  </form>
);
```

No fetched data in `useState` at all.

**When you need a controlled draft** (validation, dirty state, live preview), seed
`useState` from the value you already have at render — never from an effect:

```tsx
const { data: user } = use(promise);
const [draft, setDraft] = useState(user); // initialized once, at render
```

**Don't** resync it with an effect:

```tsx
useEffect(() => setDraft(user), [user]); // extra commit; can clobber edits mid-keystroke
```

**Do** resync during render with the previous-value pattern — when an `invalidate`
(or refetch) lands a new remote value, reset the draft *in the same render that
delivers it*. Because Lane swaps the promise inside a transition, this reset rides
that transition: the draft and the new data commit together, with no effect and no
extra paint.

```tsx
const { data: user } = use(promise);
const [draft, setDraft] = useState(user);
const [base, setBase] = useState(user); // the remote value the draft was forked from

if (user !== base) {
  // A new remote value arrived (post-invalidate / refetch) — adopt it.
  setBase(user);
  setDraft(user);
}
```

This is React's official "[adjust state while
rendering](https://react.dev/reference/react/useState#storing-information-from-previous-renders)"
pattern. `use(promise)` returns a new `data` reference only when the entry
actually re-read (structural sharing), so the reset fires on a real remote
change — not on every render.

This makes **remote updates win**: an in-flight refresh replaces the draft. To
*keep* edits across background refreshes instead, gate the reset (e.g. only when
the form is not dirty). To reset *all* local state when switching records,
re-key the component (`<EditUser key={id} />`).

**Either way, converge on save:** write to the API, then `lane.set(key,
confirmed)` with what came back, or `lane.invalidate(key)` when you do not have
it — on a published key that second one asks the owner. Submitting through a
revalidating Server Action instead needs nothing from Lane at all. **Never**
write the draft *into* Lane to "share" it.

## Reimplementing refetching

**Don't** hand-roll a `focus` / `reconnect` listener to revalidate, or mirror
refetch status into `useState` / `useEffect`.

**Do** use the read/instance options for revalidation and freshness:
`refetchOnFocus`, `refetchOnMount`, `refetchOnReconnect`, `staleTime`,
`gcTime`, and the revalidation triggers. See
[lifecycle behavior](./api-reference.md#lifecycle-behavior).

### Turning a trigger on without a `staleTime`

`refetchOnMount` / `refetchOnFocus` / `refetchOnReconnect` refresh only **stale**
values, and `staleTime` defaults to `Infinity` — so on their own they never fire.
Lane warns once in development when it sees that pairing. There is no
"refresh regardless of freshness" form of these options; `staleTime: 0` is how you
say it, and `lane.invalidate(key, { onlyIf: "settled" })` is where an unconditional
refresh on your own schedule lives.

```tsx
// Don't — accepted, and then nothing happens.
useLane({ ...taskLanes.detail(id), refetchOnFocus: true });

// Do — say how long a value stays fresh.
useLane({ ...taskLanes.detail(id), refetchOnFocus: true, staleTime: 30_000 });

// Every focus, if that is what you mean.
useLane({ ...taskLanes.detail(id), refetchOnFocus: true, staleTime: 0 });
```

The `staleTime` is not just a gate, it is the **rate limit**: a value refreshed
within it is not refreshed again, however many times the trigger fires. So
`staleTime: 0` deserves a thought — it is the setting with no limit, and on a
fresh mount it makes `refetchOnMount: true` fetch twice (the read starts during
render, the trigger fires from an effect). Coming from react-query, where `0` is
the default, this is the one number worth restating deliberately.

**Polling is userland** — there is no `refetchInterval` in core. A poll is a
self-scheduled `invalidate(key, { onlyIf: "settled", background: true })`. See
[polling](./api-reference.md#polling).

## So when *do* you call `useState` / `setState`?

For **local UI state**, which Lane has no opinion about:

- form inputs and controlled components, toggles, modal/disclosure state, the
  selected tab — the search box's text *before* it becomes a key
- `useOptimistic` / `useActionState` for a mutation's optimistic value and pending
  state
- `useTransition` / `useDeferredValue` to drive transitions

Rule of thumb: **never put fetched or async data in `useState`.** If a value came
from (or derives from) a Lane read, read it with `use(promise)` and let
invalidation — not `setState` — update it.

## See also

- [Design notes](./design-notes.md) — the reasoning behind these rules.
- [API reference](./api-reference.md) — exact signatures and options.
- [Supported architectures](./architectures.md) — who owns mutations and optimistic state.
