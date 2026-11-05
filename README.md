# Moderne Workshop Telemetry

![Workshop impact dashboard showing hours saved, recipes run, people, and recipe savings cards](docs/dashboard.png)

A small, dependency-free Node.js microsite for Moderne workshops.

- **`/`: live dashboard.** Shows total hours saved, total recipe runs, and the number of
  people running recipes. It updates on every open screen as soon as anyone uploads.
- **`/upload`: upload page.** Participants drag their `~/.moderne/cli/trace` folder into
  the browser, and it is uploaded to the server.

## Run

```sh
npm start          # http://localhost:3000
npm test
```

Requires Node 18+. No `npm install` needed: there are no runtime dependencies.

## Configuration

Settings are in `config.json` (or point `CONFIG_FILE` at a different JSON file).

| Key | Default | Notes |
| --- | --- | --- |
| `server.host` / `server.port` | `0.0.0.0` / `3000` | Override with `HOST` / `PORT` env vars |
| `storage.dir` | `./data` | **Persistent storage folder.** Uploaded traces go in a `trace/` folder inside it. Relative paths resolve against the config file's directory; `~` is expanded. Override with `STORAGE_DIR`. Mount a persistent volume here in containers. |
| `storage.maxFileSizeMb` | `200` | Per-file limit |
| `metrics.rescanIntervalSec` | `60` | How often to check the storage folder for trace files that didn't come through the upload page (e.g. copied in by hand). `0` turns it off. |
| `dashboard.hourlyRate` | `0` | Blended developer cost per hour at your location, used for the $ figures on recipe cards. `0` hides the $ figures. |
| `dashboard.currency` | `USD` | ISO 4217 currency code used to format the $ figures |
| `dashboard.recipeCards` | `[]` | "Capacity unlocked" cards; see below |
| `branding.*` | Moderne | `company`, `siteTitle`, `tagline` (shown on the dashboard), `logoUrl`, and the colors `primary`, `accent`, `success` |

## Recipe savings cards

Each entry in `dashboard.recipeCards` adds a card to the dashboard. The card estimates the
manual effort a recipe saved:

```json
"dashboard": {
  "hourlyRate": 78,
  "currency": "USD",
  "recipeCards": [
    {
      "title": "Java 25 upgrade",
      "recipe": "org.openrewrite.java.migrate.UpgradeToJava25",
      "minHours": 24,
      "mediumHours": 52,
      "maxHours": 80
    }
  ]
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `recipe` | yes | Recipe ID (`runRecipeId`) or display name (`runRecipeInstanceName`), case-insensitive. Use an array to combine several recipes into one card; a repository is counted once even if more than one of them ran on it. |
| `minHours`, `mediumHours`, `maxHours` | yes | Hours to do this migration by hand, per repository. Must satisfy min ≤ medium ≤ max. |
| `title` | no | Card heading. Defaults to the recipe. |
| `countRepos` | no | `"succeeded"` (default): repos where the recipe ran successfully. `"changed"`: only repos where it also changed at least one file, which excludes repos that were already migrated. |

The card shows:

- **hours** = unique repositories × `mediumHours`
- **$** = hours × `hourlyRate`
- **range** = repositories × `minHours` up to repositories × `maxHours`

A repository is identified by `origin` + `path`, so running a recipe on several branches of
one repo counts once. Runs that Failed or were Skipped don't count. The server validates
the cards at startup and refuses to start on bad values. Restart it after editing
`config.json`; the cards are recalculated from all stored traces.

## How the metrics are calculated

Only **run traces** are counted: CSV files (or `.zip` files containing CSVs) under a `run/`
folder, such as `trace/run/*.csv` and `trace/run/pushed/*.csv`. Other trace types are stored
but not counted.

| Metric | Calculation |
| --- | --- |
| Time saved | Sum of `runEstimatedEffortTimeSavingsMs` ÷ 3,600,000 |
| Recipes run | Number of distinct `runId` values |
| People | Number of distinct `developer` values (case-insensitive). All rows with a blank developer count together as one person, "Unknown Developer". |

Each row is identified by `runId` + `origin` + `path` + `branch`, and is counted only once.
Re-uploading the same folder, or two people uploading overlapping traces, doesn't
inflate the totals.

The metrics are kept in memory. They are rebuilt from the storage folder at startup and
updated with each file as it is uploaded. Dashboards receive updates over Server-Sent
Events (`/api/metrics/stream`), with up to ~2 updates per second during large uploads.
If the stream can't connect, dashboards fall back to polling. If you delete traces from
disk, restart the server to recalculate the metrics.

> Behind a reverse proxy, make sure response buffering is off for `/api/metrics/stream`.
> nginx respects the `X-Accel-Buffering: no` header the server sends.

## Storage layout

All uploads share one folder with the same structure as `~/.moderne/cli/trace`:

```
<storage.dir>/
  trace/
    run/run-trace-....csv
    run/pushed/trace-....csv
    build/...
    telemetry.log
    telemetry.3f9a1c2e.log   # a different person's telemetry.log
```

Uploads aren't tracked individually, so it's safe to upload the same folder repeatedly:

- **Identical content is stored once.** Each file is hashed (SHA-256) as it arrives and
  discarded if that content is already stored, even under a different path, such as a trace
  that has since moved from `run/` to `run/pushed/`. The bytes are still sent, so a repeat
  upload costs bandwidth but no disk. One exception: run traces and other files are compared
  separately, so a CSV first uploaded outside a `run/` folder can't stop the same file under
  `run/` from counting.
- **Nothing is overwritten.** If a path is taken by different content, the new file is stored
  with a content hash in its name.
- **The dropped folder doesn't matter.** Dropping `trace`, `cli` or `.moderne` gives the same
  layout, as everything up to and including `trace` is removed from the path.

Files are written to `<storage.dir>/.tmp` and moved into place only when complete, so a
partial upload never looks like a complete file. The content index is rebuilt by hashing the
stored files at startup.

## API

| Method | Path | Body |
| --- | --- | --- |
| `PUT` | `/api/files?path=<relative path>` | raw file bytes → `{ path, bytes, duplicate }` (`201` if stored, `200` if the content was already stored) |
| `GET` | `/api/metrics` | → `{ hoursSaved, recipeRuns, people, hourlyRate, currency, recipeCards: [{ id, title, recipes, repos, perRepo, hours: { min, medium, max }, cost }], updatedAt }` |
| `GET` | `/api/metrics/stream` | Server-Sent Events: a `metrics` event with the same payload on every change |
| `GET` | `/api/config`, `/api/health` | — |

Paths are checked on the server: anything absolute, containing `..`, or resolving
outside the trace folder is rejected.

> There is no authentication. Run the site on a trusted network, or put it behind your
> existing SSO or reverse proxy.
