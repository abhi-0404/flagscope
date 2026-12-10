# FlagScope: submission text

Toggle Wars: The Flagsmith Experimentation Hackathon (WeMakeDevs). Paste each section into the matching field of the
submission form. Source facts: `README.md`, `docs/HANDOFF.md`, `docs/WALKTHROUGH.md`, `docs/phase0-facts.md`,
`docs/events-sql.md`.

## Form fields

The official rules (hackathon brief, fetched 2026-11-25) name three required items: a public GitHub repo, a README with
setup steps and how Flagsmith is used, and a short demo video. They do not list the form's other fields, so the standard
set below is used.

| Field | Answer |
|---|---|
| Project name | FlagScope |
| Tagline (one line) | Your self-hosted Flagsmith experiments, live in the Grafana you already run, with an alarm when the traffic split is broken. |
| Track | Build on Open Source Flagsmith |
| Repository | <REPO_URL> |
| Demo video | <VIDEO_URL> |
| Live app | <LIVE_URL> (FlagScope runs locally with Docker; there is no hosted instance, so this may be left empty) |
| Team size | Rules allow 1-4; fill in on the form |

## Description (about 240 words)

Flagsmith Experimentation computes good results: chance to beat control, lift, credible intervals. But they live only in
the Flagsmith UI, while teams that self-host Flagsmith already watch everything else in Grafana. And an experiment with a
broken traffic split (a sample ratio mismatch, SRM) is worthless while nobody is looking at it.

FlagScope puts the numbers next to your other dashboards. It is a Grafana data source plugin (TypeScript, no backend)
with an "Experiment Room" dashboard: an experiments table, chance to beat control per variant, a results table,
conversions and exposures per minute per variant, the exposure split, an SRM chi-square check that turns red, and
Flagsmith flag changes drawn as annotations on the charts. A provisioned Grafana alert runs the same SRM check and, when
it fires, marks the flag Unhealthy in Flagsmith's own Feature Health.

One command, `docker compose up -d --wait`, starts a pinned Flagsmith 2.295.2, Postgres, Grafana 13.2.7, a small
allow-list proxy called the gatekeeper and an idempotent bootstrap that creates the organisation, project, warehouse, a
multivariate flag, a metric and a running experiment. A simulator using the real Node SDK sends deterministic traffic and
can break the split on purpose.

FlagScope is read only. It never ends or completes an experiment, never edits a flag and does not scan code. The
gatekeeper holds the Flagsmith master key so Grafana users, including anonymous viewers, cannot read identities,
server-side keys or webhook URLs through the data source.

## What problem it solves and for whom

Teams that self-host Flagsmith and already use Grafana for monitoring. Their experiment results sit in a separate UI that
nobody watches daily, and a broken split can ruin an experiment unnoticed. FlagScope shows results and traffic health on
the dashboard they already open, and alerts on a bad split.

## How Flagsmith is used

- **Self-hosted Flagsmith 2.295.2** (pinned) in the bundled stack, with the Experimentation feature and a database
  warehouse (Postgres).
- **Experimentation REST API (Beta)**: reads experiments, experiment detail and results through the gatekeeper. The only
  write is the throttled `results/refresh/` call (at most once per 5 minutes per experiment).
- **Flagsmith database warehouse**: SDK events (`$flag_exposure` and custom events) are read directly with a read-only
  Postgres role for per-minute exposure and conversion charts and the SRM test.
- **Flagsmith SDK events**: the simulator uses `@flagsmith/nodejs` 9.5.0; `getExperimentFlag` records exposures and
  `trackEvent` records conversions.
- **Grafana integration**: Flagsmith pushes an annotation on every flag change; the dashboard shows them on the charts.
- **Feature Health**: the SRM alert reaches Flagsmith through the gatekeeper relay and marks the flag Unhealthy (and Healthy
  when it resolves).
- **Multivariate flag** `paypal_button` and metric `checkout_completed` in the bootstrap's demo experiment.

## What is technically hard

- **Safe access to a master key.** Grafana data source routes match by path prefix only, so a pasted master key would let
  any Viewer read identities (personal data), server-side keys and webhook URLs. The gatekeeper (one file, `node:http`
  only) forwards exact method and path pairs, refuses everything else with 403, drops client `Authorization` and `Host`
  headers, rejects `..`, any percent-encoding, `;`, `//` and unknown query parameters, never forwards a request body and
  disconnects clients that stream more than 16 KiB. It has 24 tests, including request-smuggling cases.
- **SRM when Flagsmith does not provide it.** `srm_p_value` is empty in 2.295.2, so the chi-square test is computed in
  SQL, with exact critical values (p < 0.01) for 2-7 arms, an approximation for more, only exposures inside the
  experiment window and with a matching `experiment_id`, and any variant outside the plan turning the check red.
- **An idempotent one-command stack.** The bootstrap uses only REST and Node's `fetch`; the second run reports
  `0 change(s) (no-op)`.
- **Alert to Feature Health without exposing the webhook secret.** The secret stays in the gatekeeper because in Grafana 13
  any Viewer can read contact point settings.

## What is honest about limits

- The Experimentation API is Beta and the Flagsmith database warehouse is meant for evaluation, not production volume.
- The SRM check needs a started experiment (before that it shows "Split OK" with no limit) and stays "Split OK" if no
  rollout allocation can be found.
- The alert rule watches the bundled `paypal_button` experiment in the Development environment; watching another feature
  means editing two names in its SQL and two labels together.
- The plugin is unsigned until published, so it needs `GF_PLUGINS_ALLOW_LOADING_UNSIGNED_PLUGINS`; the plugin id uses the
  placeholder org slug `abhi0404`; a release zip is planned, not built; the release and bundle-size CI workflows are
  disabled until they get a plugin-only flow.
- Anonymous Viewer access in the demo stack also lets visitors run read-only SQL on granted Flagsmith tables (simulated
  identifiers, client environment keys). Fine for a local demo, not for production.
- The latest SQL changes (conversions counted after exposure, `${experiment:sqlstring}::bigint`, `(empty)` series names)
  were checked by tests that read the dashboard text, not by running the SQL against Postgres. The Docker stack was not
  started after them. The Grafana "resolved" path (flag back to Healthy) has not been seen.
- Query types `exposures` and `flag-states` are not built; the dashboard reads exposures from Postgres.
- As of the earlier notes, the plugin's query editor and config editor screens had not been checked in a real browser.

## Results: real and simulated, kept apart

All traffic in FlagScope is simulated: there are no real visitors. Simulator identities are labelled `sim-...`. What is
real is the software stack and its behaviour on that traffic.

### Real (the system, checked)

- Plugin: 81 tests pass, typecheck and lint clean. Gatekeeper: 24 `node:test` tests pass.
- On a fresh separate Docker project: up in 148 s, bootstrap run 2 reported `0 change(s) (no-op)`, the dashboard was
  provisioned for admin and anonymous users, all five Postgres panel queries returned rows through Grafana, results
  through the FlagScope route returned per-variant counts, disallowed paths answered 403 from the gatekeeper, and the SRM
  panel turned red after `--skew 70` (chi-square about 100).
- A flag toggle created Grafana annotations.
- A real Grafana-originated alert reached Flagsmith: the rule `SRM on paypal_button` fired on the skewed traffic, the
  contact point posted to the gatekeeper relay (`POST /hooks/feature-health 200`), and Flagsmith recorded an UNHEALTHY
  Feature Health event from provider Grafana.
- Screenshots in `docs/img/`: `experiment-room.png` (healthy split) and `srm-red.png` (after `--skew 70`).

### Simulated

- Traffic: the simulator with the real Node SDK, for example 300 users (about 105/96/99 per variant on a natural split)
  and a skewed run sending 70% of exposures to control. Numbers shown on the dashboard in the screenshots come from this
  traffic, not from real users.

## Judging criteria

| Criterion | How FlagScope meets it |
|---|---|
| Use of Flagsmith: is it core? do flags and experiments do real work? | Everything on the dashboard comes from a self-hosted Flagsmith: Experimentation API results, warehouse events, flag-change annotations through Flagsmith's Grafana integration, and Feature Health marked by the alert. It reads a running experiment, a multivariate flag and a metric. |
| Impact: real problem? would a developer or team use it? | Teams that self-host Flagsmith and use Grafana get experiment results and a broken-split alarm in the place they already watch. It is read only, so it is safe to point at an existing instance. Adoption is not yet measured. |
| Creativity: new idea or a familiar idea taken somewhere new? | A Grafana data source for Flagsmith experiments, an SRM check computed in SQL because Flagsmith's own field is empty, and an alert that writes back to Flagsmith Feature Health through a secret-holding relay. |
| Demo video: problem, what was built, how Flagsmith fits | Planned shape: start the stack, show the Experiment Room, run the simulator with `--skew 70`, watch SRM turn red and the flag go Unhealthy, toggle a flag to show an annotation. A README GIF placeholder exists. Not recorded yet: <VIDEO_URL>. |

### Track 3 judging points (Build on Open Source Flagsmith)

| Point | Evidence |
|---|---|
| Self-hosted Flagsmith | The bundled stack runs Flagsmith 2.295.2 with Postgres and the Experimentation warehouse. |
| Integrations and plugins | A Grafana data source plugin, a provisioned dashboard and alert rule, and Flagsmith's own Grafana and Feature Health integrations wired by the bootstrap. |
| Developer tools | A gatekeeper proxy, a deterministic traffic simulator with `--skew`, and documented SQL (`docs/events-sql.md`). |
| Easy for others to reuse | One command stack (`docker compose up -d --wait`) and an idempotent bootstrap; install steps for an existing Grafana 13.2 or newer. Reuse is limited today by the unsigned plugin and the missing release zip. |

## Business lens

Who needs it: organisations that self-host Flagsmith and run Grafana, typically platform or DevOps teams. Would anyone pay
or adopt: as free Apache-2.0 open source for the Flagsmith self-hosting community, adoption is plausible; there is no paid
model and no demand evidence yet. Does it scale: technically, the dashboard queries run on the Flagsmith database, and the
Flagsmith warehouse is documented as meant for evaluation, so heavy event volume needs a managed or separate warehouse.
Cost: it adds a small proxy, a read-only database role and a Grafana plugin to infrastructure the team already pays
for. Operations: the plugin must be signed or explicitly allowed, depends on a Beta API and a pinned Flagsmith version,
and the bundled alert rule is tied to one experiment until edited.
