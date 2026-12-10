import fs from 'node:fs';
import path from 'node:path';

// The provisioned Experiment Room dashboard lives in stack/grafana/dashboards. These checks catch the mistakes that
// only show up at runtime in Grafana: a wrong data source uid, an unknown query type, a `$flag_exposure` literal that
// Grafana would treat as a template variable, or a lost SRM panel.
const file = path.resolve(__dirname, '../../stack/grafana/dashboards/experiment-room.json');
const dashboard = JSON.parse(fs.readFileSync(file, 'utf8'));

interface Target {
  rawSql?: string;
  queryType?: string;
  environmentKey?: string;
  experimentId?: string;
  datasource?: { uid: string };
}
interface Panel {
  title: string;
  datasource: { uid: string };
  targets: Target[];
}
const panels = dashboard.panels as Panel[];

describe('Experiment Room dashboard JSON', () => {
  it('has the agreed uid and title', () => {
    expect(dashboard.uid).toBe('flagscope-experiment-room');
    expect(dashboard.title).toBe('Experiment Room');
  });

  it('only uses the two fixed data source uids', () => {
    for (const p of panels) {
      expect(['flagscope', 'flagscope-postgres']).toContain(p.datasource.uid);
      for (const t of p.targets) {
        expect(t.datasource?.uid).toBe(p.datasource.uid);
      }
    }
  });

  it('FlagScope queries use known query types and the dashboard variables', () => {
    const fsTargets = panels.filter((p) => p.datasource.uid === 'flagscope').flatMap((p) => p.targets);
    expect(fsTargets.length).toBeGreaterThanOrEqual(3);
    for (const t of fsTargets) {
      expect(['experiments', 'results']).toContain(t.queryType);
      expect(t.environmentKey).toBe('$environment');
      if (t.queryType === 'results') {
        expect(t.experimentId).toBe('$experiment');
      }
    }
  });

  it('SQL never contains the literal $flag_exposure (Grafana would read it as a variable)', () => {
    const sql = panels.flatMap((p) => p.targets.map((t) => t.rawSql ?? '')).filter(Boolean);
    expect(sql.length).toBeGreaterThanOrEqual(4);
    for (const q of sql) {
      expect(q).not.toMatch(/\$flag_exposure/);
      expect(q).toMatch(/\$\{experiment:sqlstring\}/);
      // read only: no statement other than SELECT
      expect(q).not.toMatch(/\b(insert|update|delete|drop|alter|create|grant|truncate)\b/i);
    }
  });

  it('never interpolates $experiment raw into SQL: always ${experiment:sqlstring} cast to bigint', () => {
    const sql = panels.flatMap((p) => p.targets.map((t) => t.rawSql ?? '')).filter(Boolean);
    expect(sql.length).toBe(5);
    for (const q of sql) {
      // no bare $experiment and no ${experiment} in any format other than sqlstring
      expect(q).not.toMatch(/\$experiment\b/);
      expect(q).not.toMatch(/\$\{experiment(?!:sqlstring\})/);
      // the old [[experiment]] syntax is still interpolated raw by Grafana
      expect(q).not.toMatch(/\[\[experiment/);
      const uses = q.match(/.*\$\{experiment:sqlstring\}.*/g) ?? [];
      expect(uses.length).toBeGreaterThanOrEqual(1);
      for (const line of uses) {
        expect(line).toMatch(/(e\.id|em\.experiment_id) = \$\{experiment:sqlstring\}::bigint\s*$/);
      }
    }
    // the conversions panel filters two tables by the experiment
    const conversions = sql.find((q) => /conv AS \(/.test(q))!;
    expect(conversions.match(/\$\{experiment:sqlstring\}::bigint/g)?.length).toBe(2);
  });

  describe('conversions panel', () => {
    const conversionSql = panels.flatMap((p) => p.targets.map((t) => t.rawSql ?? '')).filter((q) => /conv AS \(/.test(q));

    it('exists exactly once', () => {
      expect(conversionSql.length).toBe(1);
    });

    it("takes each identity's first conversion AFTER its first exposure, not its first conversion ever", () => {
      const q = conversionSql[0];
      const cte = /conv AS \(([\s\S]*?)\n\)/.exec(q)![1];
      // the exposure join and the >= exposure filter are inside the CTE, i.e. before DISTINCT ON picks the first row
      expect(cte).toMatch(/JOIN first_exposure f ON f\.identifier = s\.identifier/);
      expect(cte).toMatch(/s\."timestamp" >= f\.exposed_at/);
      expect(cte).toMatch(/DISTINCT ON \(s\.identifier\)/);
      expect(cte.indexOf('f.exposed_at')).toBeLessThan(cte.indexOf('ORDER BY'));
      // still inside the experiment window
      expect(cte).toMatch(/s\."timestamp" >= exp\.started_at/);
      expect(cte).toMatch(/exp\.ended_at IS NULL OR s\."timestamp" <= exp\.ended_at/);
      // the outer query only applies the dashboard time range
      const outer = q.slice(q.indexOf('SELECT date_trunc'));
      expect(outer).toMatch(/WHERE \$__timeFilter\(c\.converted_at\)/);
      expect(outer).not.toMatch(/converted_at >= f\.exposed_at/);
    });
  });

  it('names the per-minute series with the same (empty) mapping as the SRM panels', () => {
    const all = panels.flatMap((p) => p.targets.map((t) => t.rawSql ?? '')).filter(Boolean);
    const conversions = all.filter((q) => /conv AS \(/.test(q));
    const exposures = all.filter((q) => /AS exposures/.test(q));
    expect(conversions.length).toBe(1);
    expect(exposures.length).toBe(1);
    // the SRM panels map the variant with COALESCE(NULLIF(variant, ''), '(empty)'); panels 4 and 5 use the same expression
    expect(conversions[0]).toMatch(
      /SELECT date_trunc\('minute', c\.converted_at\) AS time, COALESCE\(NULLIF\(f\.variant, ''\), '\(empty\)'\) AS metric, count\(\*\) AS conversions/
    );
    expect(exposures[0]).toMatch(
      /SELECT date_trunc\('minute', exposed_at\) AS time, COALESCE\(NULLIF\(variant, ''\), '\(empty\)'\) AS metric, count\(\*\) AS exposures/
    );
    // no raw variant value is used as the series name any more
    for (const q of [...conversions, ...exposures]) {
      expect(q).not.toMatch(/\bvariant AS metric/);
    }
  });

  it('only counts exposures of this experiment, inside its start and end time', () => {
    const sql = panels.flatMap((p) => p.targets.map((t) => t.rawSql ?? '')).filter((q) => /first_exposure AS/.test(q));
    expect(sql.length).toBe(5);
    for (const q of sql) {
      const cte = /first_exposure AS \(([\s\S]*?)\n\)/.exec(q)![1];
      expect(cte).toMatch(/s\."timestamp" >= exp\.started_at/);
      expect(cte).toMatch(/exp\.ended_at IS NULL OR s\."timestamp" <= exp\.ended_at/);
      expect(cte).toMatch(/substring\(s\.metadata from '"experiment_id" \*: \*"\?\(\[0-9\]\+\)'\)/);
      expect(cte).toMatch(/= exp\.experiment_id::text/);
    }
  });

  describe('SRM critical value (p < 0.01) in the SQL', () => {
    const srmSql = panels.flatMap((p) => p.targets.map((t) => t.rawSql ?? '')).filter((q) => /CASE df/.test(q));
    // Chi-square 0.99 quantiles (standard tables).
    const exact: Record<number, number> = {
      1: 6.6349,
      2: 9.2103,
      3: 11.3449,
      4: 13.2767,
      5: 15.0863,
      6: 16.8119,
      7: 18.4753,
      8: 20.0902,
      10: 23.2093,
      15: 30.5779,
      20: 37.5662,
      30: 50.8922,
    };

    it('is used by the SRM stat, the exposure split and the observed vs expected table', () => {
      expect(srmSql.length).toBe(3);
    });

    it('counts variants outside the plan instead of dropping them, and only planned arms in df', () => {
      for (const q of srmSql) {
        expect(q).toMatch(/FROM expected x FULL JOIN observed o USING \(variant\)/);
        expect(q).not.toMatch(/LEFT JOIN observed/);
        expect(q).toMatch(/GREATEST\(count\(\*\) FILTER \(WHERE p > 0\) - 1, 0\) AS df/);
        expect(q).toMatch(/SUM\(observed\) FILTER \(WHERE p = 0\), 0\) AS unplanned/);
      }
    });

    it('sums allocations as numeric, so arms adding up to 100 leave control at exactly 0', () => {
      for (const q of srmSql) {
        expect(q).toMatch(/mv\.percentage_allocation::numeric \/ 100 AS p/);
        expect(q).not.toMatch(/percentage_allocation \/ 100\.0/);
      }
    });

    it('treats NULL and empty variant values as the same arm on both sides of the join', () => {
      for (const q of srmSql) {
        expect(q).toMatch(/SELECT COALESCE\(NULLIF\(variant, ''\), '\(empty\)'\) AS variant, p FROM alloc/);
        expect(q).toMatch(/SELECT COALESCE\(NULLIF\(\(SELECT control_value FROM exp\), ''\), '\(empty\)'\), 1 -/);
        expect(q).toMatch(/observed AS \(SELECT COALESCE\(NULLIF\(variant, ''\), '\(empty\)'\) AS variant, count/);
      }
    });

    it('does not mark variants "(not in plan)" when no allocation was found at all', () => {
      const tables = srmSql.filter((q) => /not in plan/.test(q));
      expect(tables.length).toBe(2);
      for (const q of tables) {
        expect(q).toMatch(/CASE WHEN c\.planned_arms > 0 AND j\.p = 0 AND j\.observed > 0 THEN/);
        expect(q).toMatch(/CASE WHEN c\.planned_arms > 0 THEN round\(j\.expected::numeric, 1\) END AS expected/);
      }
    });

    it('uses one shared verdict: no exposures, plan unavailable, red on any unplanned exposure, chi-square', () => {
      // The stat, bar gauge and table panels all compute the same verdict CTE.
      const withVerdict = srmSql.filter((q) => /AS srm/.test(q));
      expect(withVerdict.length).toBe(3);
      for (const q of withVerdict) {
        expect(q).toMatch(
          /CASE WHEN COALESCE\(total, 0\) = 0 THEN NULL\s+WHEN planned_arms = 0 THEN 2\s+WHEN unplanned > 0 THEN 1\s+WHEN total >= 100 AND chi > lim THEN 1 ELSE 0 END AS srm/
        );
      }
    });

    it('maps every verdict state on the SRM stat panel, including "Plan unavailable" and no data', () => {
      const panel = dashboard.panels.find((p: { title: string }) => p.title === 'Traffic split check (SRM)');
      const mappings = JSON.stringify(panel.fieldConfig.defaults.mappings);
      for (const text of ['Split OK', 'SRM DETECTED', 'Plan unavailable', 'No exposures yet']) {
        expect(mappings).toContain(text);
      }
    });

    it('handles df = 0 (one arm, experiment not started) before the Wilson-Hilferty branch divides by df', () => {
      for (const q of srmSql) {
        expect(q).toMatch(/CASE df WHEN 0 THEN NULL WHEN 1 THEN/);
      }
    });

    it('matches the chi-square tables: exact for df 1-6, Wilson-Hilferty within 0.3 percent above', () => {
      for (const q of srmSql) {
        const table = Object.fromEntries(
          Array.from(q.matchAll(/WHEN (\d+) THEN ([\d.]+)/g)).map((m) => [Number(m[1]), Number(m[2])])
        );
        const wh = /ELSE df \* \(1 - 2\.0 \/ \(9 \* df\) \+ ([\d.]+) \* sqrt\(2\.0 \/ \(9 \* df\)\)\) \^ 3 END/.exec(q);
        expect(wh).not.toBeNull();
        const z = Number(wh![1]);
        for (const [dfText, want] of Object.entries(exact)) {
          const df = Number(dfText);
          const got = table[df] ?? df * Math.pow(1 - 2 / (9 * df) + z * Math.sqrt(2 / (9 * df)), 3);
          const tolerance = table[df] !== undefined ? 0.001 : 0.003;
          expect(Math.abs(got - want) / want).toBeLessThan(tolerance);
        }
      }
    });
  });

  it('keeps the SRM panel, the flag-change annotation and the three variables', () => {
    expect(panels.some((p) => /SRM/.test(p.title))).toBe(true);
    const names = (dashboard.templating.list as Array<{ name: string }>).map((v) => v.name);
    expect(names).toEqual(['project', 'environment', 'experiment']);
    const flagAnnotation = (dashboard.annotations.list as Array<{ target?: { tags?: string[] } }>).find((a) =>
      a.target?.tags?.includes('flagsmith')
    );
    expect(flagAnnotation).toBeDefined();
  });
});
