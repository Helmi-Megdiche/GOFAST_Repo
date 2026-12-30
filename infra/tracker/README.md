# Delivery tracker page

Page: https://helmi-megdiche.github.io/GOFAST_Repo/ (GitHub Pages, branch `gh-pages`, public).

GitHub builds it (`.github/workflows/tracker.yml`) at every push to `main`. There is no schedule. Nothing runs on anyone's PC. No percentage is typed by hand: `build.mjs` counts everything.

| Figure | Counted from |
|---|---|
| Build for 15 Jan | Slices of the groups marked `jan15` in `docs/tracker.json`: merged out of all, each slice counting the same |
| Whole cahier | Features and lots of `docs/spec/fonctionnalites.md` (with `lotOverrides`, the 4 Nov 2026 moves to L2), and the state of each feature in `docs/tracker.json`. A partly built feature counts for half |
| Acceptance rows | The Status column of `docs/spec/recette.md` |
| Proven on a real server | The rows named in `serverProofRows` that are Covered |
| Running now, last merged | Open and merged pull requests, read from GitHub at build time. The browser reads the open list again when the page is opened (one public API call; if it is refused, the list of the last build stays). Only branches of this repository count, never forks. A slice is "running" when a part of it is merged or an open pull request's title names its id (two letters or more, then digits: `MER3`) |
| Waits on | The `waiting` list of `docs/tracker.json`, kept by hand; `waitingCheckedOn` is the day someone last checked it |

## Keeping it true

In the pull request that changes it, update `docs/tracker.json`:

- a slice that this PR finishes: `"state": "done"` and its PR numbers in `prs`;
- a feature whose state changes: `done` (built and merged with tests), `partial` (say what is missing in `note`) or `todo`;
- an item that stops or starts waiting on someone: the `waiting` list, and `waitingCheckedOn` once the whole list was read again.

States are `done`, `partial`, `todo` for a feature and `done`, `todo`, `blocked` for a slice. The feature states are judgments; the page says so. The page is public: write project status only, nothing personal.

The build fails, on the pull request, when a record does not fit the cahier: a feature with no state, a feature id that is not in the cahier, an unknown state or group. The page itself shows a "To check" box when a slice is recorded as merged with a PR that is not merged, when a merged PR names a slice still recorded as not done 12 hours later with nothing open (only ids such as `MER3`; `S13` or `MAIL` cannot be matched), or when merges kept coming for more than 12 hours after the last change of the records, when 10 pull requests merged since that change, or when the waiting list was not checked for more than 3 days.

## Run it

```sh
node --test infra/tracker/build.test.mjs
node infra/tracker/build.mjs --out /tmp/tracker            # no pull request list
GITHUB_TOKEN=... node infra/tracker/build.mjs --out /tmp/tracker
```

Plain Node, no dependency. The page is one file, `template.html`, with the counted model put in as JSON.
