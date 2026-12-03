# A routine works in a profile

Status: built 3 Dec 2026, in `fix/routine-profile`, released as 0.2.159. Tests: `apps/desktop/test/routine-profile.test.ts`, `apps/desktop/test/routine-profile-node.test.ts`, and the profile block in `apps/desktop/test/tools-routines.test.ts`.

## The bug

A routine made with `routine_create` could name a `profile` only when its kind was `event`: the tool's description said "event only" and the create path threw the value away for `at`, `daily` and `interval`. A clock routine therefore ran with no profile at all, which for the tools means General: a run with none of the person's connected accounts, and the agent's own browser partition instead of the one whose sign-ins belong to the job.

The 2 Dec 2026 meeting follow-up job was the case that showed it. The Meetings scheduler made one `at` routine per meeting; each follow-up needed the Fathom account and the Guavas Gmail, got neither, and fell back to a browser that was not signed in.

## The rule

A routine runs in a profile: the one on its row, for every kind, exactly as a helper works in its profile and an event routine's desk works in the profile it names.

- **Named**: the run's tool context carries that profile's id. Its `apps_*` tools see only that profile's connected accounts, `webapp_*` only that profile's learned apps plus the ones signed in in its browser, and the browser tools use that profile's sign-ins. The run's prompt says `YOUR PROFILE: <name>` with its accounts, the same section a helper gets, so the model knows what it has instead of finding out by being refused.
- **None**: General, which holds none of the person's accounts. Unchanged for a run that needs nothing of theirs (files, research, the web), and refused plainly when it does.
- **A profile that is gone** (renamed or removed on this computer, or missing on a node that never received it): the run still happens, in General, and its result starts `Ran in General: no profile called "X" on this computer.` Nothing fails silently.

Why it is worth having even where a run could reach every account anyway: a profile is also the account picker. With two Gmail accounts connected, a run in no profile has to be told which one, and the model cannot know; the Meetings profile holds one, so the job gets the right one.

## Where it lives

| Piece | File |
| --- | --- |
| `profile` on every kind, validated, inherited; `routine_list` says it | `apps/desktop/src/main/tools/routines.ts` |
| The toolset passes the person's profiles to those tools | `apps/desktop/src/main/runtime/toolset.ts` |
| The run resolves its profile, gives it to the tools and to the prompt, says when it fell back | `apps/desktop/src/main/runtime/runner.ts` (`routineProfile`, `toolContext`) |
| `YOUR PROFILE` in a routine's prompt | `apps/desktop/src/main/runtime/prompt.ts` |
| The Profile picker and the line on each routine's card | `apps/desktop/src/renderer/views/Routines.tsx` |

The scheduler needs no change: it already hands the row to `runner.runRoutine`, and the row carries the profile.

### Validation

`routine_create` and `routine_update` look the name up the way the rest of the app does (by id, then by name ignoring case) and store the profile's real name, so `meetings` is stored as `Meetings`. A name that is not there creates nothing and answers with the profiles that are:

```
Not created: No profile called "Meeting". The person's profiles: General, Meetings, Creek, Guavas.
```

A build with no profiles to look at (a test, or an app before any profile exists) stores what it was given.

### Carrying a profile on (the generic default for meeting jobs)

A routine created by a running routine inherits the creator's profile when it names none. Nothing is hardcoded to one person or one job: the Meetings scheduler runs in the Meetings profile, so the follow-ups it makes are in Meetings too, and a scheduler that runs in Creek makes Creek jobs. General is never inherited: it holds no accounts, so a routine made from a General run stays General until someone names a profile.

### On the server node

The headless node is first in the answer order and runs most routines, so the same code path is used there: `runner.routineProfile` reads the profiles the node holds (its `profiles.json`, filled from the desktop by the devices bundle) and puts the id in the tool context; the profile gate, the apps tools and the prompt are the same ones the desktop uses. `apps/desktop/test/routine-profile-node.test.ts` boots the whole node, unpaired, with a fake AI and a fake Composio, and proves it.

## The Meetings scheduler routine (live edit, for the main agent)

Two changes on the live routine, after this build is deployed. Do them with `routine_update`, not by hand.

1. Put the scheduler itself in the profile:

```
routine_update { id: "<Meetings scheduler id>", profile: "Meetings" }
```

2. Say it in its prompt, so every job it makes names the profile too (it now inherits it, but the explicit line survives a later edit of the scheduler's own profile). Replace any earlier sentence about profiles in the prompt with:

```
Every job you make with routine_create passes profile: "Meetings": profile: "Meetings" on the call, so the follow-up reaches the Fathom account and the Guavas Gmail through Composio instead of a browser that is not signed in. Its prompt must still carry the meeting's title, the join link, its id and what it must do.
```

Routines that already exist with no profile keep working as before (General) until each is given one. If the scheduler has follow-ups already queued as `at` routines, set them too:

```
routine_update { id: "<each follow-up id>", profile: "Meetings" }
```

## What this does not cover

- Profiles stay on the computer that has them (not a synced entity beyond the devices bundle), so a routine placed on a node without that profile runs in General and says so in its result.
- A routine that runs on a plan (Claude or Codex) gets the profile in its prompt and in the app tools it calls through MCP, but the engine's own tools are outside the profile.
- A project chat (the main agent's tools in a project) still has no profile of its own: its helpers work in the project's profile.
