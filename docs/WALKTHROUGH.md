# FlagScope walkthrough

A guided tour of the code for whoever presents FlagScope. After about two hours with this document and the repo you
should be able to explain any part of it and answer the questions judges are likely to ask. Read the
[README](../README.md) first; this file assumes you know what FlagScope does.

## 1. The idea in four sentences

Flagsmith Experimentation computes good results (chance to beat control, lift, intervals), but they only live in the
Flagsmith UI, while teams that self-host Flagsmith watch everything else in Grafana. FlagScope is a Grafana data
source plugin plus a one-command self-hosted stack: an "Experiment Room" dashboard shows results, live exposures and
conversions, and a sample ratio mismatch (SRM) check that turns red when the traffic split is broken. A Grafana alert
on that check marks the flag Unhealthy in Flagsmith's own Feature Health. It is read only: it never changes a flag or
ends an experiment.

The one line to remember: **"Your self-hosted Flagsmith experiments, live in the Grafana you already run, and an
alarm when the split is broken."**

## 2. Get it running (20 minutes, most of it Docker pulling images)

```
cd plugin && pnpm install && pnpm build && cd ../stack
cp .env.example .env              # set GRAFANA_ADMIN_PASSWORD
docker compose up -d --wait       # about 3 minutes the first time
cd ..
pnpm --dir simulator install
pnpm --dir simulator simulate --users 300                        # healthy split
pnpm --dir simulator simulate --users 300 --skew 70 --seed 2     # broken split: SRM turns red
```

Open Grafana at http://localhost:3000 (the Experiment Room is the home page) and Flagsmith at http://localhost:8000
(logins in `stack/.generated/credentials.txt`). Watch the SRM panel go red after the second simulator run, and toggle
the `paypal_button` flag in Flagsmith to see an annotation appear on the charts.

Plugin checks: `cd plugin && pnpm typecheck && pnpm lint && pnpm test:ci` (never `pnpm test`, it is watch mode).
Gatekeeper checks: `node --test stack/gatekeeper/gatekeeper.test.mjs`.

## 3. The architecture

```
                 ┌──────────── Grafana 13 ─────────────────────────────────────┐
 browser ──────> │ Experiment Room dashboard                                    │
                 │   ├─ FlagScope data source (plugin/) ──┐                     │
                 │   ├─ PostgreSQL data source ───────────┼──┐                  │
                 │   └─ SRM alert rule ─> contact point ──┼──┼──┐               │
                 └────────────────────────────────────────┼──┼──┼───────────────┘
                                                          │  │  │
                     gatekeeper (stack/gatekeeper/) <─────┘  │  └─> gatekeeper /hooks/feature-health
                       holds the master key, exact allow-list │        holds the webhook secret
                                │                             │                │
                                v                             v                v
                     Flagsmith REST API          Flagsmith Postgres     Flagsmith Feature Health
                     (experiments, results)      (SDK events, read-only role)   (flag marked Unhealthy)

 Flagsmith ──(Grafana integration)──> annotations on every flag change
 simulator/ ──(real Node SDK)──> exposures and conversions into Flagsmith
```

Two data paths, on purpose:

- **Flagsmith's API** (through the plugin) for what Flagsmith computes: the experiment list, results, chance to beat
  control, lift.
- **Flagsmith's Postgres** (read-only role) for what the API does not give: per-minute exposures and conversions per
  variant and the SRM chi-square. Flagsmith's own `srm_p_value` is empty in the version we pinned, so the test is
  computed in SQL.

## 4. Code tour, in reading order

### `stack/docker-compose.yml` and `stack/bootstrap.mjs` (the one-command stack)

- Compose runs Flagsmith 2.295.2 (pinned), Postgres, the task processor, Grafana 13.2.7, the gatekeeper, a one-shot
  `db-roles` service (creates the read-only role from `postgres-init/01-readonly.sql`) and a one-shot `bootstrap`.
- `bootstrap.mjs` has no dependencies (Node's own `fetch`) and talks only REST. It creates the Flagsmith user,
  organisation, project, two environments, the database warehouse, a master API key, the multivariate flag
  `paypal_button`, the metric `checkout_completed` and a started experiment. Then it wires Grafana: service account,
  both data sources, Flagsmith's Grafana integration (annotations) and the Feature Health provider.
- It is **idempotent**: a second run prints `0 change(s) (no-op)`. Be ready to explain why that matters: the stack
  can be restarted, upgraded or re-run without breaking or duplicating anything.
- `docker compose up -d --wait` returns only when bootstrap succeeded (its healthcheck waits for a marker file).

### `stack/gatekeeper/gatekeeper.mjs` (the security story, about 290 lines)

This is the part most worth understanding, because it is the most original.

- **The problem:** Grafana's data source proxy matches routes by path prefix only. If you put a Flagsmith master key
  in the data source, every Grafana Viewer (even anonymous ones) can read anything under `/api/v1/projects/` and
  `/api/v1/environments/` with it: identities (personal data), server-side keys, webhook URLs.
- **The fix:** the gatekeeper is a tiny proxy (Node's `http` module only) that holds the key instead of Grafana and
  forwards only the exact method and path pairs in `RULES`: version, projects, environments, experiments, experiment,
  results, exposures, and one write, the throttled results refresh. Everything else is 403 and never reaches Flagsmith.
- `judge()` normalises each request and refuses anything odd: percent-encoding, `..`, `//`, backslashes, unknown or
  repeated query parameters. Request bodies are never forwarded. Logs hold method, path and status only.
- **The relay:** `POST /hooks/feature-health` forwards Grafana alert JSON to Flagsmith's Feature Health webhook. That
  webhook URL contains a secret, and in Grafana 13 any Viewer can read contact point settings, so the secret lives
  in the gatekeeper and the Grafana contact point only knows `http://gatekeeper:8080/hooks/feature-health`.
- `gatekeeper.test.mjs` (about 520 lines) attacks it: request smuggling, case tricks, CONNECT and TRACE, oversized
  bodies, a malformed key, an upstream that echoes the key.

### `plugin/` (the Grafana data source, TypeScript, no backend)

- `src/plugin.json`: the data proxy route `flagsmith`. Results refresh is Admin only (`reqRole: Admin`); Viewers
  read the last computed results.
- `src/api/client.ts`: `FlagsmithClient`, typed read-only calls plus the refresh throttle (Flagsmith allows one
  refresh per experiment per 5 minutes; a 429 seeds the timer from Flagsmith's "available in N seconds").
- `src/query/transform.ts`: pure functions that turn API JSON into Grafana data frames. Easiest file to explain.
- `src/datasource.ts`: `DataSource` with `query()` (query types `experiments` and `results`), `testDatasource()`
  ("Save & test" checks `experimentation_enabled`) and `metricFindQuery()` for the project, environment and
  experiment dropdowns.
- `src/components/`: the config and query editors.
- `tests/`: recorded real Flagsmith responses in `tests/fixtures/`, plus `routes.test.ts` (pins the proxy route table),
  `dashboard.test.ts` (checks the dashboard JSON and the SRM critical values against chi-square tables, that
  `$experiment` is never put into SQL raw, that the conversions query joins exposures first, and that the per-minute
  series use the `(empty)` name), `alerting.test.ts` (keeps the alert's SQL identical to the SRM panel and checks the
  contact point holds no secret) and `workflows.test.ts` (checks the CI files point at paths that exist).
  Be honest that the SQL tests are string checks: they fail on the old query shapes but do not run SQL.

### `stack/grafana/` (dashboard and alert)

- `dashboards/experiment-room.json`: 8 panels. The SRM panels share one SQL verdict with four states: no exposures
  yet, plan unavailable, SRM detected, split OK. The SQL is explained in [events-sql.md](events-sql.md) (Query 2).
- The SRM check compares observed exposures per variant with the experiment's planned allocation using chi-square
  (p < 0.01, at least 100 exposures). It counts only exposures of this experiment since it started, and any exposure
  to a variant that is not in the plan turns it red on its own.
- `provisioning/alerting/srm-feature-health.yaml`: the same SRM query as an alert rule every 20 seconds. Firing marks
  `paypal_button` Unhealthy in Flagsmith; resolving marks it Healthy.

Three details in the dashboard SQL that came out of review and are worth being able to explain (panel numbers are the
dashboard order: 4 conversions per minute, 5 exposures per minute, 6 to 8 the SRM panels):

- **Conversions count only after the first exposure (panel 4).** Each identity is counted once, in the variant of
  their first exposure. The `conv` step joins that first exposure and keeps only conversions at or after it
  (`s."timestamp" >= f.exposed_at`), and only then picks the earliest one per identity (`DISTINCT ON`). The old query
  picked the first conversion in the window first and compared it with the exposure afterwards, so a user who
  converted before being exposed and again after was thrown away. Now that user counts once, at the later
  conversion. The reason is plain: a purchase made before the user saw a variant cannot be an effect of it.
- **Safe variable use (all five SQL panels).** Every use of the dashboard's `$experiment` variable is
  `${experiment:sqlstring}::bigint`. Grafana's `sqlstring` format wraps the value in quotes and escapes any quote
  inside it, and `::bigint` turns anything that is not a whole number into a database error instead of SQL. This
  is safe here because the `experiment` variable allows exactly one value (not multi-select, no "All") and its
  values are Flagsmith experiment ids (`experimentsToVariable` turns each numeric id into text). `events-sql.md` Query 2 uses the same form, and a test
  fails if a bare `$experiment` appears in any query. The SRM alert has no variable: it finds its experiment by
  feature and environment name.
- **`(empty)` series (panels 4 and 5).** A variant whose value is NULL or an empty string is shown as `(empty)`
  (`COALESCE(NULLIF(variant, ''), '(empty)')`), the same name the SRM panels already use, so the chart legend and the
  SRM table agree and no series is left without a name.

### `.github/` (CI, at the repo root)

GitHub only reads workflows from the repository root, so the plugin template's `plugin/.github` was moved to
`.github/` and every step was pointed back at `plugin/`.

- `workflows/ci.yml`: the plugin jobs run with `working-directory: plugin` (and the pnpm and cache paths point at
  `plugin/`). A new `gatekeeper` job runs `node --test stack/gatekeeper/gatekeeper.test.mjs` on Node 22 from the repo
  root, so the security proxy is tested on every push. `dependabot.yml` watches `/plugin`.
- `workflows/is-compatible.yml` had a bug found in review: its "find module.ts" step inherited the `plugin` working
  directory but searched `./plugin/src`, which is `plugin/plugin/src`. `find` fails on a missing path, so the
  compatibility check would have failed on every pull request. The step now runs from the repo root
  (`working-directory: .`). `workflows.test.ts` reproduces the way Actions resolves that path and fails without the fix.
- Three workflows are **disabled on purpose** (`if: ${{ false }}`): `release.yml` and `cp-update.yml`, because the Grafana
  actions they call (`build-plugin`, `create-plugin-update`) have no working-directory input and run at the repo root,
  where there is no `package.json`; and `bundle-stats.yml`, because the `bundle-size` action does accept a working
  directory but its own "Install dependencies" step ignores it and runs at the root (it still fails in v1.1.2, so a
  version bump does not help). A workflow cannot fix a step inside someone else's action. They come back once there is
  a plugin-only release flow with explicit `pnpm` build and zip steps in `plugin/`. Disabled jobs show as "skipped".
- None of these workflows has run on GitHub yet, because the repo has not been pushed. The paths they use are
  checked by `workflows.test.ts`; the first real run is still to come.

### `simulator/simulate.mjs`

Real `@flagsmith/nodejs` SDK traffic: `getExperimentFlag` records an exposure, `trackEvent` records a conversion.
Seeded, so the same command gives the same users. `--skew 70` pushes 70% of exposures to control to break the split
on purpose. All users are named `sim-...`; never present this as real traffic.

## 5. Questions judges are likely to ask

**Why Grafana?** Teams that self-host Flagsmith already run Grafana for everything else. Experiments are the one
thing they have to open a separate UI for, and a broken experiment is worthless while nobody looks at it.

**What is a sample ratio mismatch?** The experiment planned, say, a third of users per variant, but the exposures
came out 70/15/15. Users were not assigned the way the test assumes (a tracking bug, a redirect, a caching layer), so
the comparison is no longer fair and any "winner" is suspect. FlagScope tests the split with chi-square and turns red.

**Why compute SRM yourselves?** Flagsmith's own `srm_p_value` field was empty on the version we pinned (2.295.2). The
SQL is tested against chi-square tables (exact for 2-7 arms, a standard approximation within 0.3% above).

**Why a gatekeeper instead of just a Grafana plugin?** Because of how Grafana routes work: a key in the data source
would let every Viewer read personal data and secrets from Flagsmith. Showing that problem and the fix is a strong
moment; have the 403 for `GET .../identities/` ready to show.

**Is the SQL injectable through the dashboard variables?** Not through `$experiment`. Every use is
`${experiment:sqlstring}::bigint`: Grafana quotes and escapes the value, and the cast makes a non-number fail as an
error instead of running as SQL. The variable is single-select with no "All", and its values come from Flagsmith's
experiment list. A test rejects any bare `$experiment` or older `[[experiment]]` use. The Postgres user is also
read only. Be candid about the neighbouring risk: anonymous viewing in the demo stack lets visitors run read-only SQL
on the granted tables anyway, which is fine locally and not for production.

**Why count conversions only after exposure?** A conversion that happened before the user was assigned a variant cannot
have been caused by it, so counting it would credit or blame the wrong thing. The query keeps conversions at or after
each user's first exposure and counts a user once, at their first such conversion. A user who bought before being
exposed and again after is now counted (the old query lost them).

**Why is a user counted only once?** The panel measures first conversion per user, in the variant of their first
exposure, the same rule as the SRM check. Repeat purchases are not counted, and a first post-exposure conversion that
falls before the dashboard's time range is not counted again inside the range. That is intended, say so if asked.

**Why are release and bundle-size CI disabled?** They use Grafana's own actions, which run at the repo root. In this
repo the plugin lives in `plugin/` and there is no root `package.json`, so they fail, and a workflow cannot reach
inside someone else's action to change where it installs. They are switched off with a comment rather than left red,
and come back with a plugin-only release flow. The tests and the gatekeeper job, which matter for correctness, are on.

**How did you find the CI path bug?** In review. The compatibility check searched `plugin/plugin/src` and would have
failed every pull request. It is now fixed and pinned by a test that resolves the working directory the way Actions
does. It is a good example of why the CI move was reviewed rather than trusted.

**Is it really read only?** Yes. The only write is asking Flagsmith to recompute results (throttled, Admin only), and
Feature Health status via the alert. It never edits flags or ends experiments. (That is Lander's job, a separate
project in a different track.)

**What does "uses open source Flagsmith" mean here?** The whole stack is self-hosted Flagsmith with its own database
warehouse, its Grafana integration, Feature Health webhooks and the Node SDK. Nothing needs Flagsmith Cloud.

## 6. Honest limits (say these before a judge finds them)

- The Experimentation API is Beta, and the Flagsmith database warehouse is meant for evaluation, not production
  volume.
- The plugin is unsigned and its id uses a placeholder org slug (`abhi0404`); it changes to your grafana.com org
  before a release zip.
- The alert rule watches one bundled feature (`paypal_button` in Development); watching another means editing names
  in the rule. A real Grafana alert has been seen marking the flag Unhealthy in Flagsmith (Nov 26); the way back to
  Healthy has only been tested with a hand-built payload, not from Grafana.
- Plugin query types for exposures and flag states are not built; the dashboard reads exposures from Postgres.
- Anonymous viewing is on in the demo stack, which also lets visitors run read-only SQL on the granted tables. Fine
  locally, not for production.
- Still open from the latest changes (say these plainly):
  - The new SQL (conversions after exposure, `${experiment:sqlstring}::bigint`, the `(empty)` mapping) has **not been run
    in psql** against the stack: no Docker was started. The tests are string checks. Before presenting, run panel 4 for a
    user who converted before and after exposure (expect one conversion, counted after the exposure) and confirm the
    quoted `'<id>'::bigint` form returns the same rows through Grafana's query API.
  - **Grafana must be restarted** after the dashboard JSON change so it loads the new panels (see "Known quirks" in
    HANDOFF.md).
  - The CI workflows have never run on GitHub. With no experiment selected, panels now show
    `invalid input syntax for type bigint: ""` instead of a plain syntax error: still an error, as before.
  - The numbers 13/19/34 in `events-sql.md` Query 1b were measured with the earlier form of the query and not rerun.

## 7. Where to look for more

- [HANDOFF.md](HANDOFF.md): the build log, every decision, and how to start, stop and reset the stack.
- [phase0-facts.md](phase0-facts.md): every Flagsmith fact verified while building, including the surprises.
- [events-sql.md](events-sql.md): the SQL behind the live panels and the SRM check.
