import fs from 'node:fs';
import path from 'node:path';

// The provisioned SRM alert (stack/grafana/provisioning/alerting) must judge the split exactly like the "Traffic split
// check (SRM)" panel of the Experiment Room. The alert cannot read the $experiment dashboard variable, so it resolves the
// experiment by feature and environment name; everything from the allocation to the verdict must stay identical.
const root = path.resolve(__dirname, '../../stack/grafana');
const ruleText = fs.readFileSync(path.join(root, 'provisioning/alerting/srm-feature-health.yaml'), 'utf8');
const contactText = fs.readFileSync(path.join(root, 'provisioning/alerting/contact-point.yaml'), 'utf8');
const dashboard = JSON.parse(fs.readFileSync(path.join(root, 'dashboards/experiment-room.json'), 'utf8'));

/** The `rawSql: |` block scalar, dedented (no YAML dependency: the block is everything indented deeper than the key). */
function blockScalar(text: string, key: string): string {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trimStart().startsWith(`${key}: |`));
  if (start < 0) {
    throw new Error(`no ${key} block`);
  }
  const keyIndent = lines[start].length - lines[start].trimStart().length;
  const body: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (l.trim() !== '' && l.length - l.trimStart().length <= keyIndent) {
      break;
    }
    body.push(l);
  }
  const indent = Math.min(...body.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length));
  return body.map((l) => l.slice(indent)).join('\n').trim();
}

/** Text of the SQL from `alloc AS (` up to the end of the `verdict` CTE, whitespace collapsed. */
function sharedPart(sql: string): string {
  const from = sql.indexOf('alloc AS (');
  const verdictAt = sql.indexOf('verdict AS (');
  const end = sql.indexOf('\n)', verdictAt);
  expect(from).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(verdictAt);
  return sql.slice(from, end + 2).replace(/\s+/g, ' ');
}

function scalar(text: string, key: string): string {
  const m = text.match(new RegExp(`^\\s*${key}:\\s*(.+?)\\s*$`, 'm'));
  if (!m) {
    throw new Error(`no ${key}`);
  }
  return m[1];
}

const alertSql = blockScalar(ruleText, 'rawSql');
const panel = (dashboard.panels as Array<{ title: string; type: string; targets: Array<{ rawSql?: string }> }>).find(
  (p) => p.type === 'stat' && p.targets.some((t) => /verdict AS \(/.test(t.rawSql ?? ''))
);
const panelSql = panel?.targets[0].rawSql ?? '';

describe('SRM alert rule (Feature Health)', () => {
  it('finds the SRM stat panel to compare against', () => {
    expect(panel?.title).toBe('Traffic split check (SRM)');
  });

  it('shares the allocation, exposure, chi-square and verdict SQL with the SRM panel, character for character', () => {
    expect(sharedPart(alertSql)).toBe(sharedPart(panelSql));
  });

  it('selects the same columns for the experiment, and only the WHERE differs', () => {
    const exp = (sql: string) => sql.slice(0, sql.indexOf('WHERE e.id =')).replace(/\s+/g, ' ');
    expect(exp(alertSql)).toBe(exp(panelSql));
    expect(panelSql).toMatch(/WHERE e\.id = \$\{experiment:sqlstring\}::bigint/);
    expect(alertSql).not.toMatch(/\$\{?experiment/);
    expect(alertSql).toMatch(/x\.status = 'running'/);
    expect(alertSql).toMatch(/x\.deleted_at IS NULL/);
  });

  it('watches the feature and environment named in its labels', () => {
    const feature = scalar(ruleText, 'flagsmith_feature');
    const environment = scalar(ruleText, 'flagsmith_environment');
    expect(alertSql).toContain(`xf.name = '${feature}'`);
    expect(alertSql).toContain(`xe.name = '${environment}'`);
  });

  it('fires only on "SRM DETECTED" (verdict 1), not on no exposures (NULL) or plan unavailable (2)', () => {
    expect(alertSql).toMatch(/SELECT COALESCE\(\(srm = 1\)::int, 0\) AS srm_alert\s+FROM verdict\s*$/);
    expect(ruleText).toMatch(/type: gt\s+params:\s+- 0\.5/);
  });

  it('never marks the feature Unhealthy because the check itself broke', () => {
    expect(scalar(ruleText, 'noDataState')).toBe('OK');
    expect(scalar(ruleText, 'execErrState')).toBe('OK');
  });

  it('is read only SQL and keeps $flag_exposure out of Grafana variable syntax', () => {
    expect(alertSql).not.toMatch(/\$flag_exposure/);
    expect(alertSql).not.toMatch(/\b(insert|update|delete|drop|alter|create|grant|truncate)\b/i);
    expect(scalar(ruleText, 'datasourceUid')).toBe('flagscope-postgres');
  });

  it('routes to the contact point, which posts to the gatekeeper relay and holds no Flagsmith secret', () => {
    expect(scalar(ruleText, 'receiver')).toBe(scalar(contactText, 'name'));
    expect(scalar(contactText, 'url')).toBe('http://gatekeeper:8080/hooks/feature-health');
    expect(contactText).not.toMatch(/feature-health\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+/);
  });
});
