import { useMemo } from 'react';
import { Text } from '@mantine/core';
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { FuelReading } from '../api/types';
import { dateTime } from '../utils/format';
import { SERIES } from './VisualChart';

const MAX_SERIES = SERIES.length;

/** Fuel level (%) over time, one line per vehicle (the first 8 with readings). */
export function FuelChart({ rows }: { rows: FuelReading[] }) {
  const series = useMemo(() => {
    const by = new Map<string, { name: string; points: { t: number; pct: number }[] }>();
    for (const r of rows) {
      if (r.fuel_pct == null) continue;
      let s = by.get(r.imei);
      if (!s) {
        if (by.size >= MAX_SERIES) continue;
        s = { name: r.device_name, points: [] };
        by.set(r.imei, s);
      }
      s.points.push({ t: new Date(r.recorded_at).getTime(), pct: r.fuel_pct });
    }
    for (const s of by.values()) s.points.sort((a, b) => a.t - b.t);
    return [...by.entries()];
  }, [rows]);

  if (!series.length) {
    return <Text size="sm" c="dimmed" p="md">No OBD fuel level readings in this period.</Text>;
  }
  const short = (t: number) => new Date(t).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return (
    <ResponsiveContainer width="100%" height="100%">
      <LineChart margin={{ top: 8, right: 16, bottom: 4, left: 0 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--mantine-color-default-border)" />
        <XAxis dataKey="t" type="number" scale="time" domain={['dataMin', 'dataMax']} tickFormatter={short}
               tick={{ fontSize: 11 }} minTickGap={40} allowDuplicatedCategory={false} />
        <YAxis domain={[0, 100]} unit="%" tick={{ fontSize: 11 }} width={44} />
        <Tooltip labelFormatter={(t) => dateTime(new Date(t as number).toISOString())}
                 formatter={(v: number, name: string) => [`${v} %`, name]}
                 contentStyle={{ background: 'var(--mantine-color-body)', border: '1px solid var(--mantine-color-default-border)', fontSize: 12 }} />
        {series.length > 1 && <Legend wrapperStyle={{ fontSize: 12 }} />}
        {series.map(([imei, s], i) => (
          <Line key={imei} data={s.points} dataKey="pct" name={s.name} stroke={SERIES[i]} strokeWidth={2}
                dot={s.points.length < 60 ? { r: 2 } : false} isAnimationActive={false} />
        ))}
      </LineChart>
    </ResponsiveContainer>
  );
}
