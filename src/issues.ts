import { query } from './db';

/**
 * Issue state, read in ONE statement so categories and series come from the same snapshot.
 * available_units is derived from the same row as accepted_units, so
 * available + accepted == quota holds in every response by construction.
 * With reconcile=true it also sums the accepted application lines in that same snapshot.
 */
export async function getIssueState(id: string, reconcile = false): Promise<Record<string, unknown> | null> {
  const rows = await query(
    `SELECT i.id, i.name, i.status, i.face_value_paise, i.min_units, i.last_seq,
            i.created_at, i.closed_at,
            (SELECT json_agg(json_build_object(
                'code', c.code, 'quota_units', c.quota_units, 'accepted_units', c.accepted_units,
                'available_units', c.quota_units - c.accepted_units,
                'per_pan_limit_paise', c.per_pan_limit_paise)
              ORDER BY array_position(ARRAY['I','II','III','IV'], c.code))
               FROM issue_categories c WHERE c.issue_id = i.id) AS categories,
            (SELECT json_agg(json_build_object(
                'code', s.code, 'tenor_months', s.tenor_months, 'coupon_bps', s.coupon_bps,
                'frequency', s.frequency, 'cap_units', s.cap_units, 'accepted_units', s.accepted_units,
                'available_units', s.cap_units - s.accepted_units)
              ORDER BY s.code COLLATE "C")
               FROM issue_series s WHERE s.issue_id = i.id) AS series,
            CASE WHEN $2 THEN (
              SELECT json_build_object(
                'category_line_units', (SELECT coalesce(json_object_agg(category, u), '{}') FROM (
                    SELECT a.category, sum(l.units) AS u FROM applications a
                      JOIN application_lines l ON l.application_id = a.id
                     WHERE a.issue_id = i.id AND a.status = 'accepted' GROUP BY a.category) x),
                'series_line_units', (SELECT coalesce(json_object_agg(series, u), '{}') FROM (
                    SELECT l.series, sum(l.units) AS u FROM applications a
                      JOIN application_lines l ON l.application_id = a.id
                     WHERE a.issue_id = i.id AND a.status = 'accepted' GROUP BY l.series) y))
            ) END AS line_sums
       FROM issues i WHERE i.id = $1`,
    [id, reconcile],
  );
  const r = rows[0];
  if (!r) return null;

  const out: Record<string, unknown> = {
    id: r.id,
    name: r.name,
    status: r.status,
    face_value_paise: Number(r.face_value_paise),
    min_units: r.min_units,
    last_sequence_no: Number(r.last_seq),
    created_at: r.created_at,
    closed_at: r.closed_at,
    categories: r.categories ?? [],
    series: r.series ?? [],
  };

  if (reconcile) {
    const sums = r.line_sums as { category_line_units: Record<string, number>; series_line_units: Record<string, number> };
    const cats = (r.categories ?? []) as { code: string; quota_units: number; accepted_units: number; available_units: number }[];
    const ser = (r.series ?? []) as { code: string; cap_units: number; accepted_units: number; available_units: number }[];
    const checks = [
      ...cats.map((c) => ({
        scope: `category ${c.code}`,
        ok:
          c.available_units + c.accepted_units === c.quota_units &&
          Number(sums.category_line_units[c.code] ?? 0) === c.accepted_units &&
          c.accepted_units <= c.quota_units,
        accepted_units: c.accepted_units,
        sum_of_accepted_lines: Number(sums.category_line_units[c.code] ?? 0),
      })),
      ...ser.map((s) => ({
        scope: `series ${s.code}`,
        ok:
          s.available_units + s.accepted_units === s.cap_units &&
          Number(sums.series_line_units[s.code] ?? 0) === s.accepted_units &&
          s.accepted_units <= s.cap_units,
        accepted_units: s.accepted_units,
        sum_of_accepted_lines: Number(sums.series_line_units[s.code] ?? 0),
      })),
    ];
    out.reconciliation = { ok: checks.every((c) => c.ok), checks };
  }
  return out;
}
