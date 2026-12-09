import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActionIcon, Badge, Button, Checkbox, CloseButton, Group, MultiSelect, Paper, Progress, ScrollArea, Select, Stack, Text,
  TextInput, Tooltip,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import {
  IconAlertTriangle, IconCar, IconEraser, IconEye, IconEyeOff, IconMapPin, IconMaximize, IconMinimize, IconRoute,
  IconGasStation, IconInfoCircle, IconMapPinPlus, IconPencil, IconSearch, IconTimeline,
} from '@tabler/icons-react';
import type { ColDef, ICellRendererParams } from 'ag-grid-community';
import { useNavigate } from 'react-router-dom';
import { useLocalStorage } from '@mantine/hooks';
import { fetchTrip, useCan, useCategories, useFleetStatus, useEvents, useFuelLevels, useEventTypes, useLive, usePlaces, useTrips, useVehicles, type Range } from '../api/hooks';
import { detail, type DeviceEvent, type FleetStatusRow, type FuelReading, type Trip, type TripDetail, type Vehicle } from '../api/types';
import { DataGrid } from '../components/DataGrid';
import { VehiclePanel } from '../components/VehiclePanel';
import { FuelChart } from '../components/FuelChart';
import { FleetMap, type FleetMapHandle, type MapAction, type MapPoint, type MapTarget, type MapRoute, type MapVehicle } from '../components/FleetMap';
import { PlaceEditor, clickDraft, draftExtent, draftLayers, newDraft, type PlaceDraft } from '../components/PlaceEditor';
import { RangePicker, defaultRange } from '../components/RangePicker';
import { STATUS } from '../theme';
import { ago, dateTime, duration, km, vehicleName } from '../utils/format';
import { toMapPlace } from '../utils/places';
import { ALL_VEHICLES, inGroup, toMapVehicle } from './vehicles';
import { msg, useT, type Msg } from '../i18n';
import classes from './WorkspacePage.module.css';

type Panel = 'vehicles' | 'trips' | 'events' | 'fuel' | 'places';

// Categorical colours for plotted trips (assigned in order, never cycled per redraw)
const TRIP_COLORS = ['#2563eb', '#ea580c', '#16a34a', '#9333ea', '#db2777', '#0891b2', '#ca8a04', '#4f46e5'];

const EVENT_COLORS: Record<string, string> = {
  trip_start: '#16a34a', trip_end: '#dc2626', overspeed: '#ea580c', harsh_braking: '#b91c1c',
  harsh_acceleration: '#b91c1c', harsh_cornering: '#b91c1c', idling_start: '#ca8a04', crash: '#7f1d1d', engine_fault: '#c2410c', engine_fault_cleared: '#16a34a',
};
const eventColor = (code: string | null, kind: string) =>
  (code && EVENT_COLORS[code]) || (kind === 'alert' ? '#ef4444' : kind === 'position' ? '#64748b' : '#0ea5e9');

const fuelText = (f: FuelReading) =>
  [f.fuel_pct != null ? `${f.fuel_pct} %` : null, f.fuel_l != null ? `${f.fuel_l.toFixed(1)} L` : null].filter(Boolean).join(' · ');

/** Last known OBD fuel level and RPM on a plotted vehicle's marker (only for vehicles that report them). */
function withObd(m: MapVehicle | null, st: FleetStatusRow | undefined): MapVehicle | null {
  if (!m || !st) return m;
  const readings: NonNullable<MapVehicle['readings']> = [];
  if (st.fuel_pct != null) readings.push({ label: 'Fuel', value: `${st.fuel_pct}%`, title: `Fuel level ${st.fuel_pct}% of tank · read ${dateTime(st.fuel_at)}` });
  if (st.rpm != null) readings.push({ label: 'RPM', value: st.rpm.toLocaleString(), title: `Engine RPM · read ${dateTime(st.rpm_at)}` });
  return readings.length ? { ...m, readings } : m;
}

const RIBBON: { key: Panel; label: Msg; icon: typeof IconCar; permission: string }[] = [
  { key: 'vehicles', label: msg('app.workspace.vehicles', 'Vehicles'), icon: IconCar, permission: 'map.view' },
  { key: 'trips', label: msg('app.workspace.trips', 'Trips'), icon: IconRoute, permission: 'history.view' },
  { key: 'events', label: msg('app.workspace.events', 'Events'), icon: IconTimeline, permission: 'events.view' },
  { key: 'fuel', label: msg('app.workspace.fuel', 'Fuel level'), icon: IconGasStation, permission: 'history.view' },
  { key: 'places', label: msg('app.workspace.places', 'Places'), icon: IconMapPin, permission: 'places.view' },
];

export function WorkspacePage() {
  const t = useT();
  const mapRef = useRef<FleetMapHandle>(null);
  const can = useCan();
  const navigate = useNavigate();
  const ribbon = RIBBON.filter((r) => can(r.permission));
  const [panel, setPanel] = useState<Panel | null>(() => ribbon.find((r) => r.key === 'trips')?.key ?? ribbon[0]?.key ?? null);
  const canHistory = can('history.view');
  const [maximized, setMaximized] = useState(false);
  // Panel height: drag the handle on its top edge; remembered per browser
  const rootRef = useRef<HTMLDivElement>(null);
  const [dockHeight, setDockHeight] = useLocalStorage({ key: 'vt-dock-height', defaultValue: 360 });
  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const start = dockHeight;
    const max = (rootRef.current?.clientHeight ?? 800) - 90;
    setMaximized(false);
    const move = (ev: PointerEvent) => setDockHeight(Math.round(Math.min(max, Math.max(180, start + (startY - ev.clientY)))));
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const [range, setRange] = useState<Range>(defaultRange);
  const [group, setGroup] = useState(ALL_VEHICLES);
  const [search, setSearch] = useState('');
  const [focus, setFocus] = useState<string | null>(null);   // imei filtering trips/events
  const [eventCodes, setEventCodes] = useState<string[]>([]);

  const [plottedVehicles, setPlottedVehicles] = useState<Set<string>>(new Set());
  const [plottedTrips, setPlottedTrips] = useState<Map<string, TripDetail & { color: string }>>(new Map());
  const [plottedEvents, setPlottedEvents] = useState<Map<number, DeviceEvent>>(new Map());
  const [plottedPlaces, setPlottedPlaces] = useState<Set<string>>(new Set());
  const [plottedFuel, setPlottedFuel] = useState<Map<number, FuelReading>>(new Map());
  const colorIndex = useRef(0);

  const { data: vehicles = [] } = useVehicles();
  const { data: categories = [] } = useCategories();
  const { data: places = [] } = usePlaces();
  const { data: eventTypes } = useEventTypes();
  const trips = useTrips(range, focus, canHistory);
  const events = useEvents(range, focus, eventCodes, canHistory);
  const fuel = useFuelLevels(range, focus, canHistory && panel === 'fuel');

  const listed = useMemo(() => vehicles.filter((v) => inGroup(v, group) && (!search ||
    [vehicleName(v), v.imei, detail(v, 'registration'), detail(v, 'driver')].join(' ').toLowerCase().includes(search.toLowerCase()))),
  [vehicles, group, search]);
  // Also while vehicles are plotted: their markers show OBD fuel level and RPM
  const fleet = useFleetStatus(panel === 'vehicles' || plottedVehicles.size > 0);
  const statusByImei = useMemo(() => new Map((fleet.data ?? []).map((r) => [r.imei, r])), [fleet.data]);
  const groupCounts = useMemo(() => {
    const m = new Map<string, number>();
    vehicles.forEach((v) => v.category_name && m.set(v.category_name, (m.get(v.category_name) ?? 0) + 1));
    return m;
  }, [vehicles]);

  // Follow one vehicle live (from its details panel): 5-second position and trail, map re-centred
  const [followImei, setFollowImei] = useState<string | null>(null);
  const { data: live } = useLive(followImei);
  const livePos = live?.position;

  // ── map layers from plotted state ──
  const mapVehicles = useMemo(() => vehicles.filter((v) => plottedVehicles.has(v.imei)).map((v) => withObd(toMapVehicle(v), statusByImei.get(v.imei)))
    .filter(Boolean).map((m) => (m!.id === followImei && livePos
      ? { ...m!, lat: livePos.latitude, lng: livePos.longitude, heading: livePos.heading } : m)) as MapVehicle[],
  [vehicles, plottedVehicles, followImei, livePos, statusByImei]);
  const routes: MapRoute[] = useMemo(() => [...plottedTrips.values()].map((t) => ({
    id: t.id, color: t.color, coords: t.points.map((p) => [p[0], p[1]] as [number, number]), arrows: true,
  })), [plottedTrips]);
  const liveTrail: MapRoute[] = followImei && live && live.trail.length > 1
    ? [{ id: 'live-trail', color: '#22c55e', coords: live.trail, arrows: true }] : [];
  const points: MapPoint[] = useMemo(() => {
    const out: MapPoint[] = [];
    for (const t of plottedTrips.values()) {
      for (const e of t.events) {
        if (e.latitude == null || e.longitude == null) continue;
        out.push({ id: `te-${t.id}-${e.id}`, lat: e.latitude, lng: e.longitude, color: eventColor(e.code, e.kind),
          shape: e.kind === 'alert' ? 'warning' : 'dot', label: e.label, detail: `${dateTime(e.recorded_at)} · ${e.speed ?? 0} km/h` });
      }
    }
    for (const e of plottedEvents.values()) {
      if (e.latitude == null || e.longitude == null) continue;
      out.push({ id: `ev-${e.id}`, lat: e.latitude, lng: e.longitude, color: eventColor(e.code, e.kind),
        shape: e.kind === 'alert' ? 'warning' : 'dot', label: `${e.label} — ${e.device_name}`,
        detail: `${dateTime(e.recorded_at)} · ${e.speed ?? 0} km/h\n${e.io.filter((x) => ['Ignition', 'External voltage', 'Over speeding', 'Green driving value'].includes(x.name)).map((x) => `${x.name}: ${x.display}`).join('\n')}` });
    }
    for (const f of plottedFuel.values()) {
      if (f.latitude == null || f.longitude == null) continue;
      out.push({ id: `fu-${f.id}`, lat: f.latitude, lng: f.longitude, color: '#0891b2', shape: 'dot',
        label: `Fuel ${fuelText(f)} — ${f.device_name}`, detail: `${dateTime(f.recorded_at)} · ${f.speed ?? 0} km/h` });
    }
    return out;
  }, [plottedTrips, plottedEvents, plottedFuel]);
  // Place being drawn from a plotted vehicle or event (Create place here)
  const [placeDraft, setPlaceDraft] = useState<PlaceDraft | null>(null);
  const draft = draftLayers(placeDraft);
  const canPlaces = can('places.manage');
  // Vehicle details panel (right): opened from a vehicle's popup or the list
  const [detailsImei, setDetailsImei] = useState<string | null>(null);
  const [detailsCollapsed, setDetailsCollapsed] = useState(false);
  const detailsVehicle = vehicles.find((v) => v.imei === detailsImei) ?? null;
  const openDetails = (imei: string) => {
    if (imei !== detailsImei) setFollowImei(null);
    setDetailsImei(imei); setDetailsCollapsed(false); setPlaceDraft(null);
  };
  const closeDetails = () => { setDetailsImei(null); setFollowImei(null); };
  const toggleFollow = (imei: string) => {
    if (followImei === imei) { setFollowImei(null); return; }
    setFollowImei(imei);
    setPlottedVehicles((s) => (s.has(imei) ? s : new Set(s).add(imei)));
  };
  const panelRight = detailsVehicle ? (detailsCollapsed ? 68 : 404) : 12;

  const startPlace = (lat: number, lng: number, imei: string | null, name: string) => {
    closeDetails();
    const tagId = vehicles.find((v) => v.imei === imei)?.id;
    const d = newDraft([lat, lng], tagId ? [tagId] : [], name);
    setPlaceDraft(d);
    mapRef.current?.fit(draftExtent(d));
  };
  const eventFor = (t: { kind: string; id: string }) => (t.kind === 'point' ? [...plottedEvents.values()].find((e) => `ev-${e.id}` === t.id) : null);
  const mapActions: MapAction[] = placeDraft ? [] : [
    ...(canPlaces ? [{
      label: 'Draw place',
      onClick: (t: MapTarget) => startPlace(t.lat, t.lng, t.kind === 'vehicle' ? t.id : eventFor(t)?.imei ?? null,
                                            t.kind === 'vehicle' ? `${t.label} location` : ''),
    }] : []),
    {
      label: 'Details',
      onClick: (t: MapTarget) => { const imei = t.kind === 'vehicle' ? t.id : eventFor(t)?.imei; if (imei) openDetails(imei); },
    },
  ];

  const mapPlaces = useMemo(() => {
    const out = places.filter((p) => plottedPlaces.has(p.id)).map(toMapPlace);
    return draft.place ? [...out, draft.place] : out;
  }, [places, plottedPlaces, placeDraft]); // eslint-disable-line react-hooks/exhaustive-deps

  const fitAll = (extra: [number, number][] = []) => {
    const pts: [number, number][] = [...extra, ...mapVehicles.map((v) => [v.lat, v.lng] as [number, number])];
    routes.forEach((r) => pts.push(...r.coords));
    points.forEach((p) => pts.push([p.lat, p.lng]));
    mapPlaces.forEach((p) => pts.push([p.lat, p.lng]));
    if (pts.length) mapRef.current?.fit(pts);
  };
  // What was plotted last: the map zooms to it, not to everything plotted (else a new trip is lost among the others).
  // Unplotting leaves it null, so the map shows everything still plotted.
  const focusNext = useRef<{ kind: 'trip' | 'event' | 'fuel' | 'vehicle' | 'place'; id: string } | null>(null);
  const focusPoints = (f: NonNullable<typeof focusNext.current>): [number, number][] => {
    if (f.kind === 'trip') {
      return [...(routes.find((r) => r.id === f.id)?.coords ?? []),
        ...points.filter((p) => p.id.startsWith(`te-${f.id}-`)).map((p) => [p.lat, p.lng] as [number, number])];
    }
    if (f.kind === 'event') return points.filter((p) => p.id === `ev-${f.id}`).map((p) => [p.lat, p.lng]);
    if (f.kind === 'fuel') return points.filter((p) => p.id === `fu-${f.id}`).map((p) => [p.lat, p.lng]);
    if (f.kind === 'vehicle') return mapVehicles.filter((v) => v.id === f.id).map((v) => [v.lat, v.lng]);
    const place = mapPlaces.find((p) => p.id === f.id);
    if (!place) return [];
    if (place.polygon?.length) return place.polygon;
    const dLat = place.radius / 111320, dLng = place.radius / (111320 * Math.cos((place.lat * Math.PI) / 180));
    return [[place.lat - dLat, place.lng - dLng], [place.lat + dLat, place.lng + dLng]];
  };
  useEffect(() => {
    const f = focusNext.current;
    focusNext.current = null;
    if (followImei) return;
    const pts = f ? focusPoints(f) : [];
    if (pts.length) mapRef.current?.fit(pts); else fitAll();
  }, [plottedTrips.size, plottedEvents.size, plottedVehicles.size, plottedPlaces.size, plottedFuel.size]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (followImei && livePos) mapRef.current?.panTo(livePos.latitude, livePos.longitude);
  }, [followImei, livePos?.latitude, livePos?.longitude]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── plot / unplot ──
  const toggleVehicle = (imei: string) => {
    focusNext.current = plottedVehicles.has(imei) ? null : { kind: 'vehicle', id: imei };
    setPlottedVehicles((s) => { const n = new Set(s); n.has(imei) ? n.delete(imei) : n.add(imei); return n; });
  };
  const toggleTrip = async (trip: Trip) => {
    if (plottedTrips.has(trip.id)) {
      setPlottedTrips((m) => { const n = new Map(m); n.delete(trip.id); return n; });
      return;
    }
    try {
      const detail = await fetchTrip(trip.id);
      const color = TRIP_COLORS[colorIndex.current++ % TRIP_COLORS.length];
      focusNext.current = { kind: 'trip', id: trip.id };
      setPlottedTrips((m) => new Map(m).set(trip.id, { ...detail, color }));
    } catch (e) {
      notifications.show({ color: 'red', title: 'Could not plot trip', message: (e as Error).message });
    }
  };
  const toggleEvent = (e: DeviceEvent) => {
    focusNext.current = plottedEvents.has(e.id) ? null : { kind: 'event', id: String(e.id) };
    setPlottedEvents((m) => { const n = new Map(m); n.has(e.id) ? n.delete(e.id) : n.set(e.id, e); return n; });
  };
  const togglePlace = (id: string) => {
    focusNext.current = plottedPlaces.has(id) ? null : { kind: 'place', id };
    setPlottedPlaces((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  };
  const toggleFuel = (f: FuelReading) => {
    if (!plottedFuel.has(f.id) && f.latitude != null && f.longitude != null) focusNext.current = { kind: 'fuel', id: String(f.id) };
    setPlottedFuel((m) => { const n = new Map(m); n.has(f.id) ? n.delete(f.id) : n.set(f.id, f); return n; });
  };
  const clearMap = () => { setPlottedVehicles(new Set()); setPlottedTrips(new Map()); setPlottedEvents(new Map()); setPlottedPlaces(new Set()); setPlottedFuel(new Map()); };
  const plotted = plottedVehicles.size + plottedTrips.size + plottedEvents.size + plottedPlaces.size + plottedFuel.size;

  // ── grids ──
  const PlotCell = (on: boolean, onClick: () => void, label: string) => (
    <Tooltip label={on ? `Unplot ${label}` : `Plot ${label}`} withinPortal>
      <ActionIcon size="sm" variant={on ? 'filled' : 'subtle'} color={on ? 'brand' : 'gray'} onClick={onClick} aria-label={on ? 'Unplot' : 'Plot'}>
        {on ? <IconEye size={15} /> : <IconEyeOff size={15} />}
      </ActionIcon>
    </Tooltip>
  );

  // Columns as in the Journeys view; the gear (top-left) shows/hides them and headers can be dragged to reorder
  const tripCols: ColDef<Trip>[] = [
    { colId: 'plot', headerName: '', width: 54, minWidth: 54, sortable: false, filter: false, pinned: 'left', suppressMovable: true,
      lockPosition: 'left',
      cellRenderer: (p: ICellRendererParams<Trip>) => p.data && PlotCell(plottedTrips.has(p.data.id), () => toggleTrip(p.data!), 'trip') },
    { colId: 'vehicle', headerName: 'Vehicle', valueGetter: (p) => p.data?.device_name ?? p.data?.imei, flex: 1, minWidth: 150 },
    { colId: 'duration', headerName: 'Duration', field: 'duration_s', valueFormatter: (p) => duration(p.value), width: 110, type: 'numericColumn' },
    { colId: 'distance', headerName: 'Distance', field: 'distance_m', valueFormatter: (p) => km(p.value), width: 110, type: 'numericColumn' },
    { colId: 'fuel_used', headerName: 'Fuel Used', field: 'fuel_used_l', width: 115, type: 'numericColumn',
      headerTooltip: 'Distance × the vehicle’s travelling consumption (Configuration → vehicle → Fuel)',
      valueFormatter: (p) => (p.value == null ? '—' : `${p.value.toFixed(1)} L`) },
    { colId: 'start_location', headerName: 'Start Location', valueGetter: (p) => p.data?.start_address ?? (p.data?.start ? 'Looking up address…' : '—'),
      flex: 1.4, minWidth: 200, tooltipValueGetter: (p) => p.data?.start_address },
    { colId: 'start_time', headerName: 'Start Time', field: 'started_at', valueFormatter: (p) => dateTime(p.value), sort: 'desc', width: 165 },
    { colId: 'end_location', headerName: 'End Location', flex: 1.4, minWidth: 200, tooltipValueGetter: (p) => p.data?.end_address,
      valueGetter: (p) => (p.data?.status === 'open' ? 'In progress' : p.data?.end_address ?? (p.data?.end ? 'Looking up address…' : '—')) },
    { colId: 'end_time', headerName: 'End Time', field: 'ended_at', valueFormatter: (p) => (p.data?.status === 'open' ? 'In progress' : dateTime(p.value)), width: 165 },
    { colId: 'driver', headerName: 'Driver', field: 'driver', valueFormatter: (p) => p.value || '—', width: 150 },
    { colId: 'max_speed', headerName: 'Max speed', field: 'max_speed', valueFormatter: (p) => `${p.value} km/h`, width: 115, type: 'numericColumn' },
    { colId: 'driving_events', headerName: 'Driving events', width: 190, filter: false,
      valueGetter: (p) => (p.data ? p.data.speeding_count + p.data.harsh_braking_count + p.data.harsh_acceleration_count + p.data.harsh_cornering_count : 0),
      cellRenderer: (p: ICellRendererParams<Trip>) => p.data && (
        <Group gap={4} h="100%" wrap="nowrap">
          {p.data.speeding_count > 0 && <Badge size="sm" color="orange" variant="light">{p.data.speeding_count} speeding</Badge>}
          {p.data.harsh_braking_count + p.data.harsh_acceleration_count + p.data.harsh_cornering_count > 0 &&
            <Badge size="sm" color="red" variant="light">{p.data.harsh_braking_count + p.data.harsh_acceleration_count + p.data.harsh_cornering_count} harsh</Badge>}
          {p.value === 0 && <Text size="xs" c="dimmed">—</Text>}
        </Group>) },
  ];

  const eventCols: ColDef<DeviceEvent>[] = [
    { colId: 'plot', headerName: '', width: 54, minWidth: 54, sortable: false, filter: false, pinned: 'left', lockPosition: 'left',
      cellRenderer: (p: ICellRendererParams<DeviceEvent>) => p.data && PlotCell(plottedEvents.has(p.data.id), () => toggleEvent(p.data!), 'event') },
    { headerName: 'Vehicle', field: 'device_name', flex: 1, minWidth: 140 },
    { headerName: 'Event', field: 'label', flex: 1, minWidth: 160,
      cellRenderer: (p: ICellRendererParams<DeviceEvent>) => p.data && (
        <Group gap={6} h="100%" wrap="nowrap"><span className={classes.dot} style={{ background: eventColor(p.data.code, p.data.kind) }} />{p.data.label}</Group>) },
    { headerName: 'Time', field: 'recorded_at', valueFormatter: (p) => dateTime(p.value), sort: 'desc', flex: 1, minWidth: 165 },
    { headerName: 'Latitude', field: 'latitude', width: 110, valueFormatter: (p) => (p.value != null ? p.value.toFixed(5) : '—') },
    { headerName: 'Longitude', field: 'longitude', width: 110, valueFormatter: (p) => (p.value != null ? p.value.toFixed(5) : '—') },
    { headerName: 'Speed', field: 'speed', width: 100, valueFormatter: (p) => `${p.value ?? 0} km/h`, type: 'numericColumn' },
    { headerName: 'Odometer', field: 'odometer_km', width: 115, valueFormatter: (p) => (p.value != null ? `${p.value} km` : '—'), type: 'numericColumn' },
    { colId: 'battery', headerName: 'Battery', width: 105, type: 'numericColumn',
      headerTooltip: 'Vehicle battery voltage (external voltage, IO 66) in this record; blank if the record has none',
      valueGetter: (p) => {
        const v = p.data?.io.find((i) => i.id === 66)?.value;
        return typeof v === 'number' ? v / 1000 : null;
      },
      valueFormatter: (p) => (p.value == null ? '' : `${p.value.toFixed(2)} V`) },
    ...(canPlaces ? [{ headerName: '', width: 56, minWidth: 56, sortable: false, filter: false, pinned: 'right' as const,
      cellRenderer: (p: ICellRendererParams<DeviceEvent>) => p.data && p.data.latitude != null && (
        <Tooltip label="Draw place at this event" withinPortal>
          <ActionIcon size="sm" variant="subtle" color="gray" aria-label="Draw place at this event"
                      onClick={() => startPlace(p.data!.latitude!, p.data!.longitude!, p.data!.imei, `${p.data!.label} — ${p.data!.device_name}`)}>
            <IconMapPinPlus size={15} />
          </ActionIcon>
        </Tooltip>) }] : []),
  ];

  const fuelCols: ColDef<FuelReading>[] = [
    { colId: 'plot', headerName: '', width: 54, minWidth: 54, sortable: false, filter: false, pinned: 'left', lockPosition: 'left',
      cellRenderer: (p: ICellRendererParams<FuelReading>) => p.data && p.data.latitude != null && PlotCell(plottedFuel.has(p.data.id), () => toggleFuel(p.data!), 'reading') },
    { colId: 'vehicle', headerName: 'Vehicle', field: 'device_name', flex: 1, minWidth: 130 },
    { colId: 'time', headerName: 'Time', field: 'recorded_at', valueFormatter: (p) => dateTime(p.value), sort: 'desc', width: 165 },
    { colId: 'fuel_pct', headerName: 'Fuel level', field: 'fuel_pct', width: 110, type: 'numericColumn',
      headerTooltip: 'OBD fuel level (IO 48), % of the tank',
      valueFormatter: (p) => (p.value == null ? '—' : `${p.value} %`) },
    { colId: 'fuel_l', headerName: 'Fuel (OEM)', field: 'fuel_l', width: 110, type: 'numericColumn', hide: true,
      headerTooltip: 'OBD OEM fuel level (IO 390), litres — only some vehicles report it',
      valueFormatter: (p) => (p.value == null ? '—' : `${p.value.toFixed(1)} L`) },
    { colId: 'record', headerName: 'Record', field: 'label', width: 150 },
    { colId: 'ignition', headerName: 'Ignition', field: 'ignition', width: 95, valueFormatter: (p) => (p.value == null ? '—' : p.value ? 'On' : 'Off') },
    { colId: 'speed', headerName: 'Speed', field: 'speed', width: 95, valueFormatter: (p) => `${p.value ?? 0} km/h`, type: 'numericColumn' },
    { colId: 'odometer', headerName: 'Odometer', field: 'odometer_km', width: 110, hide: true, type: 'numericColumn',
      valueFormatter: (p) => (p.value != null ? `${p.value} km` : '—') },
    { colId: 'position', headerName: 'Position', width: 170,
      valueGetter: (p) => (p.data?.latitude != null ? `${p.data.latitude.toFixed(5)}, ${p.data.longitude!.toFixed(5)}` : 'No fix') },
  ];
  const fuelRows = fuel.data ?? [];

  // Vehicle grid: actions, then the columns of the Vehicles view (more via the gear)
  type Row = Vehicle & { st?: FleetStatusRow };
  const vehicleRows: Row[] = listed.map((v) => ({ ...v, st: statusByImei.get(v.imei) }));
  const staleAfterMs = 24 * 3600 * 1000;
  const vehicleCols: ColDef<Row>[] = [
    { colId: 'actions', headerName: '', width: 150, minWidth: 150, sortable: false, filter: false, pinned: 'left', lockPosition: 'left',
      cellRenderer: (p: ICellRendererParams<Row>) => p.data && (
        <Group gap={2} wrap="nowrap">
          {PlotCell(plottedVehicles.has(p.data.imei), () => toggleVehicle(p.data!.imei), 'vehicle')}
          <Tooltip label="Details" withinPortal><ActionIcon size="sm" variant="subtle" color="gray" aria-label="Vehicle details"
            onClick={() => openDetails(p.data!.imei)}><IconInfoCircle size={15} /></ActionIcon></Tooltip>
          {can('vehicles.manage') && <Tooltip label="Edit vehicle" withinPortal><ActionIcon size="sm" variant="subtle" color="gray" aria-label={`Edit ${vehicleName(p.data!)}`}
            onClick={() => navigate(`/configuration/devices?edit=${p.data!.id}`)}><IconPencil size={15} /></ActionIcon></Tooltip>}
          {canPlaces && p.data.latitude && p.data.longitude && <Tooltip label="Draw place at this vehicle" withinPortal>
            <ActionIcon size="sm" variant="subtle" color="gray" aria-label="Draw place at this vehicle"
              onClick={() => startPlace(parseFloat(p.data!.latitude!), parseFloat(p.data!.longitude!), p.data!.imei, `${vehicleName(p.data!)} location`)}>
              <IconMapPinPlus size={15} /></ActionIcon></Tooltip>}
        </Group>) },
    { colId: 'state', headerName: '', width: 40, minWidth: 40, sortable: false, filter: false,
      cellRenderer: (p: ICellRendererParams<Row>) => p.data && <span className={classes.dot} style={{ background: STATUS[p.data.activity_status] }} title={p.data.activity_status} /> },
    { colId: 'description', headerName: 'Description', valueGetter: (p) => p.data && vehicleName(p.data), flex: 1, minWidth: 160, sort: 'asc' },
    { colId: 'registration', headerName: 'Registration', valueGetter: (p) => p.data && (detail(p.data, 'registration') || '—'), width: 130 },
    { colId: 'event', headerName: 'Event Type', valueGetter: (p) => p.data?.st?.event ?? '—', width: 160 },
    { colId: 'timestamp', headerName: 'Timestamp', valueGetter: (p) => p.data?.st?.recorded_at ?? p.data?.last_seen ?? null, width: 130,
      valueFormatter: (p) => ago(p.value), tooltipValueGetter: (p) => dateTime(p.value),
      cellStyle: (p) => (p.value && Date.now() - new Date(p.value).getTime() > staleAfterMs ? { color: 'var(--mantine-color-red-5)' } : null) },
    { colId: 'speed', headerName: 'Speed', valueGetter: (p) => p.data?.st?.speed ?? null, width: 100, type: 'numericColumn',
      valueFormatter: (p) => (p.value == null ? '—' : `${p.value} km/h`) },
    { colId: 'position', headerName: 'Last position', flex: 1.4, minWidth: 200, tooltipValueGetter: (p) => p.value,
      valueGetter: (p) => p.data?.st?.address ?? (p.data?.latitude ? `${parseFloat(p.data.latitude).toFixed(5)}, ${parseFloat(p.data.longitude!).toFixed(5)}` : '—') },
    { colId: 'odometer', headerName: 'Odometer', valueGetter: (p) => p.data?.st?.odometer_km ?? null, width: 120, type: 'numericColumn',
      valueFormatter: (p) => (p.value == null ? '—' : `${p.value.toLocaleString()} km`) },
    { colId: 'fuel', headerName: 'Fuel Level (%)', hide: true, width: 150,
      headerTooltip: 'Last known fuel level as % of the tank, from the OBD port (blank for vehicles that don’t report it)',
      valueGetter: (p) => p.data?.st?.fuel_pct ?? null,
      tooltipValueGetter: (p) => {
        const st = p.data?.st;
        if (!st?.fuel_at) return undefined;
        return `${st.fuel_pct != null ? `${st.fuel_pct}% of tank` : ''}${st.fuel_l != null ? ` · ${st.fuel_l.toFixed(1)} L` : ''} · read ${dateTime(st.fuel_at)} (${ago(st.fuel_at)})`;
      },
      cellRenderer: (p: ICellRendererParams<Row>) => {
        const pct = p.value as number | null;
        if (pct == null) return p.data?.st?.fuel_l != null ? `${p.data.st.fuel_l.toFixed(1)} L` : null;
        return (
          <Group gap={8} h="100%" wrap="nowrap">
            <Progress value={pct} w={56} size="sm" color={pct <= 15 ? 'red' : pct <= 30 ? 'yellow' : 'teal'} aria-hidden />
            <Text size="sm">{pct}%</Text>
          </Group>);
      } },
    { colId: 'rpm', headerName: 'RPM', hide: true, width: 110, type: 'numericColumn',
      headerTooltip: 'Last known engine RPM, from the OBD port (blank for vehicles that don’t report it)',
      valueGetter: (p) => p.data?.st?.rpm ?? null,
      valueFormatter: (p) => (p.value == null ? '' : `${p.value.toLocaleString()} rpm`),
      tooltipValueGetter: (p) => (p.data?.st?.rpm_at ? `Read ${dateTime(p.data.st.rpm_at)} (${ago(p.data.st.rpm_at)})` : undefined) },
    { colId: 'battery', headerName: 'Battery', width: 110, type: 'numericColumn',
      headerTooltip: 'Last known vehicle battery voltage (external voltage, IO 66). Red when below the low battery voltage set on the vehicle’s type',
      valueGetter: (p) => p.data?.st?.battery_v ?? null,
      valueFormatter: (p) => (p.value == null ? '' : `${p.value.toFixed(2)} V`),
      cellStyle: (p) => {
        const limit = p.data?.st?.battery_limit_v;
        return p.value != null && limit != null && p.value < limit ? { color: 'var(--mantine-color-red-7)', fontWeight: 600 } : null;
      },
      tooltipValueGetter: (p) => {
        const st = p.data?.st;
        if (!st?.battery_at) return undefined;
        return `Read ${dateTime(st.battery_at)} (${ago(st.battery_at)})${st.battery_limit_v != null ? ` · low battery alert below ${st.battery_limit_v} V` : ''}`;
      } },
    { colId: 'faults', headerName: 'Fault codes', hide: true, width: 150,
      headerTooltip: 'Last known engine fault codes, from the OBD port (blank for vehicles that don’t report them)',
      valueGetter: (p) => {
        const f = p.data?.st?.fault_codes;
        return f == null ? null : f.length ? f.map((c) => c.code).join(', ') : 'None';
      },
      cellStyle: (p) => (p.value && p.value !== 'None' ? { color: 'var(--mantine-color-red-7)', fontWeight: 600 } : null),
      tooltipValueGetter: (p) => {
        const st = p.data?.st;
        if (!st?.fault_codes || !st.fault_at) return undefined;
        const when = `${dateTime(st.fault_at)} (${ago(st.fault_at)})`;
        return st.fault_codes.length
          ? `${st.fault_codes.map((c) => `${c.code} ${c.description}`).join(' · ')} · read ${when}`
          : `No fault codes · read ${when}`;
      } },
    { colId: 'ignition', headerName: 'Ignition', hide: true, valueGetter: (p) => (p.data?.st?.ignition == null ? '—' : p.data.st.ignition ? 'On' : 'Off'), width: 100 },
    { colId: 'driver', headerName: 'Driver', valueGetter: (p) => p.data && (detail(p.data, 'driver') || '—'), width: 140 },
    { colId: 'group', headerName: 'Vehicle group', hide: true, field: 'category_name', valueFormatter: (p) => p.value || '—', width: 150 },
    { colId: 'imei', headerName: 'IMEI', hide: true, field: 'imei', width: 170 },
  ];
  const vehicleOptions = [{ value: '', label: 'All vehicles' }, ...vehicles.map((v) => ({ value: v.imei, label: vehicleName(v) }))];

  return (
    <div className={classes.root} ref={rootRef}>
      <FleetMap ref={mapRef} vehicles={mapVehicles} routes={[...routes, ...liveTrail, ...draft.routes]} points={[...points, ...draft.points]}
                places={mapPlaces} actions={mapActions}
                onMapClick={placeDraft ? (lat, lng) => setPlaceDraft((d) => d && clickDraft(d, lat, lng)) : undefined}
                fitPadding={{ top: 80, left: 60, right: placeDraft ? 400 : panelRight + 48, bottom: panel ? (maximized ? 60 : dockHeight + 24) : 60 }} />

      {detailsVehicle && (
        <VehiclePanel vehicle={detailsVehicle} collapsed={detailsCollapsed} onCollapse={setDetailsCollapsed}
                      onClose={closeDetails}
                      following={followImei === detailsVehicle.imei} onFollow={() => toggleFollow(detailsVehicle.imei)}
                      plotted={plottedVehicles.has(detailsVehicle.imei)} onTogglePlot={() => toggleVehicle(detailsVehicle.imei)}
                      plottedTrips={new Set(plottedTrips.keys())} onToggleTrip={toggleTrip} />
      )}

      {placeDraft && (
        <Paper className={classes.placePanel} shadow="xl" withBorder>
          <ScrollArea h="100%" type="auto">
            <Stack p="md" gap="sm">
              <Group justify="space-between"><Text fw={650}>New place</Text>
                <CloseButton onClick={() => setPlaceDraft(null)} aria-label="Cancel new place" /></Group>
              <PlaceEditor draft={placeDraft} setDraft={setPlaceDraft} places={places} vehicles={vehicles}
                           onLocate={(pts) => pts.length && mapRef.current?.fit(pts)} onCancel={() => setPlaceDraft(null)}
                           onSaved={(p) => { setPlaceDraft(null); setPlottedPlaces((s) => new Set(s).add(p.id)); }} />
            </Stack>
          </ScrollArea>
        </Paper>
      )}

      <Paper className={classes.ribbon} shadow="md" p={4}>
        <Group gap={4} wrap="nowrap">
          {ribbon.map((r) => (
            <Button key={r.key} size="xs" variant={panel === r.key ? 'filled' : 'subtle'} color={panel === r.key ? 'brand' : 'gray'}
                    leftSection={<r.icon size={16} />} onClick={() => setPanel(panel === r.key ? null : r.key)}>
              {t(r.label)}
            </Button>
          ))}
          <div className={classes.sep} />
          <Tooltip label="Remove everything from the map">
            <Button size="xs" variant="subtle" color="gray" leftSection={<IconEraser size={16} />} onClick={clearMap} disabled={!plotted}>
              Clear map{plotted ? ` (${plotted})` : ''}
            </Button>
          </Tooltip>
        </Group>
      </Paper>

      {panel && (
        <Paper className={`${classes.dock} ${maximized ? classes.dockMax : ''}`} shadow="xl"
               style={{ right: panelRight, height: maximized ? undefined : dockHeight }}>
          <div className={classes.resize} onPointerDown={startResize} onDoubleClick={() => setMaximized((m) => !m)}
               role="separator" aria-orientation="horizontal" aria-label="Drag to resize the panel" title="Drag to resize · double-click to maximise">
            <span />
          </div>
          <div className={classes.content}>
            <Group justify="space-between" mb="sm" wrap="nowrap" gap="sm">
              <Group gap="sm" wrap="nowrap" style={{ minWidth: 0 }}>
                <Text fw={650} size="lg">{(() => { const r = RIBBON.find((x) => x.key === panel); return r ? t(r.label) : ''; })()}</Text>
                {panel === 'vehicles' && <>
                  <TextInput size="xs" w={240} placeholder="Search vehicle, registration, driver" leftSection={<IconSearch size={14} />}
                             value={search} onChange={(e) => setSearch(e.currentTarget.value)} aria-label="Search vehicles" />
                  <Select size="xs" w={220} value={group} onChange={(v) => setGroup(v ?? ALL_VEHICLES)} allowDeselect={false} searchable
                          aria-label="Vehicle group" leftSection={<IconCar size={14} />}
                          data={[{ value: ALL_VEHICLES, label: `All vehicles (${vehicles.length})` },
                                 ...categories.map((c) => ({ value: c.name, label: `${c.name} (${groupCounts.get(c.name) ?? 0})` }))]} />
                  <Text size="xs" c="dimmed" style={{ whiteSpace: 'nowrap' }}>{listed.length} shown</Text>
                </>}
                {(panel === 'trips' || panel === 'events' || panel === 'fuel') && (
                  <Select size="xs" w={220} value={focus ?? ''} onChange={(v) => setFocus(v || null)} searchable allowDeselect={false}
                          aria-label="Vehicle" leftSection={<IconCar size={14} />} data={vehicleOptions} />
                )}
              </Group>
              <Group gap="xs" wrap="nowrap">
                {panel === 'vehicles' && <>
                  <Button size="xs" variant="light" onClick={() => setPlottedVehicles(new Set(listed.map((v) => v.imei)))} disabled={!listed.length}>
                    Plot {listed.length === vehicles.length ? 'all' : `${listed.length} listed`}</Button>
                  <Button size="xs" variant="subtle" color="gray" onClick={() => setPlottedVehicles(new Set())} disabled={!plottedVehicles.size}>Unplot</Button>
                </>}
                {(panel === 'trips' || panel === 'events' || panel === 'fuel') && <RangePicker value={range} onChange={setRange} />}
                {panel === 'events' && (
                  <MultiSelect size="xs" placeholder={eventCodes.length ? '' : 'All event types'} w={240} clearable searchable maxValues={12}
                               value={eventCodes} onChange={setEventCodes} aria-label="Event types"
                               data={(eventTypes?.events ?? []).map((e) => ({ value: e.code, label: e.label }))} />
                )}
                <ActionIcon variant="subtle" color="gray" onClick={() => setMaximized((m) => !m)} aria-label={maximized ? 'Restore panel' : 'Maximise panel'}>
                  {maximized ? <IconMinimize size={18} /> : <IconMaximize size={18} />}
                </ActionIcon>
                <CloseButton onClick={() => setPanel(null)} aria-label="Close panel" />
              </Group>
            </Group>

            {panel === 'vehicles' && (
              <DataGrid rowData={vehicleRows} columnDefs={vehicleCols} loading={fleet.isLoading && !vehicles.length} stateKey="workspace-vehicles"
                        tooltipShowDelay={400} getRowId={(p) => p.data.imei}
                        rowClassRules={{ [classes.focusedRow]: (p) => p.data?.imei === focus }}
                        onRowClicked={(e) => e.data && setFocus(e.data.imei)}
                        onRowDoubleClicked={(e) => e.data && toggleVehicle(e.data.imei)} />
            )}
            {panel === 'trips' && (
              <DataGrid rowData={trips.data ?? []} columnDefs={tripCols} loading={trips.isFetching} stateKey="workspace-trips" tooltipShowDelay={400}
                        getRowId={(p) => p.data.id} onRowDoubleClicked={(e) => e.data && toggleTrip(e.data)} />
            )}
            {panel === 'events' && (
              <DataGrid rowData={events.data ?? []} columnDefs={eventCols} loading={events.isFetching} stateKey="workspace-events"
                        getRowId={(p) => String(p.data.id)} onRowDoubleClicked={(e) => e.data && toggleEvent(e.data)} />
            )}
            {panel === 'fuel' && (
              <div style={{ display: 'flex', gap: 12, minHeight: 0 }}>
                <div style={{ flex: '1 1 45%', minWidth: 0, minHeight: 0 }}>
                  {fuel.isFetching && !fuelRows.length ? <Text size="sm" c="dimmed" p="md">Loading fuel readings…</Text> : <FuelChart rows={fuelRows} />}
                </div>
                <div style={{ flex: '1 1 55%', minWidth: 0, minHeight: 0 }}>
                  <DataGrid rowData={fuelRows} columnDefs={fuelCols}
                            loading={fuel.isFetching} stateKey="workspace-fuel" tooltipShowDelay={400}
                            getRowId={(p) => String(p.data.id)} onRowDoubleClicked={(e) => e.data && e.data.latitude != null && toggleFuel(e.data)} />
                </div>
              </div>
            )}
            {panel === 'places' && (
              <ScrollArea h="100%">
                {places.length === 0 && <Text c="dimmed" size="sm">No places yet — add them under Configuration → Places.</Text>}
                {places.map((p) => (
                  <Group key={p.id} className={classes.placeRow} wrap="nowrap">
                    <Checkbox size="xs" checked={plottedPlaces.has(p.id)} onChange={() => togglePlace(p.id)} aria-label="Plot place" />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <Text size="sm" fw={500} truncate>{p.name}</Text>
                      <Text size="xs" c="dimmed" truncate>{p.address || `${p.latitude.toFixed(5)}, ${p.longitude.toFixed(5)}`}</Text>
                    </div>
                    <Badge size="sm" variant="light" color="violet">{p.shape_type === 'polygon' ? 'Polygon' : `${Math.round(p.radius)} m`}</Badge>
                    {p.armed_count > 0 && <Badge size="sm" variant="light" leftSection={<IconAlertTriangle size={12} />}>{p.armed_count} armed</Badge>}
                  </Group>
                ))}
              </ScrollArea>
            )}
          </div>
        </Paper>
      )}
    </div>
  );
}
