import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SECRET_KEYS = Deno.env.get("SUPABASE_SECRET_KEYS");
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const HF006_OPERATOR_PIN = Deno.env.get("HF006_OPERATOR_PIN") ?? "";
const HF006_GESTAO_PIN = Deno.env.get("HF006_GESTAO_PIN") ?? "";
const HF006_PRODUCAO_PIN = Deno.env.get("HF006_PRODUCAO_PIN") ?? "";
const DEVICE_ID = Deno.env.get("HF006_DEVICE_ID") ?? "hf006-usina-concreto-01";

function adminKey() {
  if (SUPABASE_SECRET_KEYS) {
    try {
      const keys = JSON.parse(SUPABASE_SECRET_KEYS);
      if (keys?.default) return keys.default;
    } catch {}
  }
  return SUPABASE_SERVICE_ROLE_KEY ?? "";
}

const ADMIN_KEY = adminKey();
if (!SUPABASE_URL || !ADMIN_KEY) throw new Error("Configuracao Supabase incompleta.");

const supabase = createClient(SUPABASE_URL, ADMIN_KEY, {
  auth: { persistSession: false, autoRefreshToken: false }
});

function originAllowed(origin: string | null) {
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return u.protocol === "https:" &&
      (u.hostname === "horimetrosuc0012.vercel.app" ||
       u.hostname.startsWith("horimetrosuc0012-") && u.hostname.endsWith(".vercel.app"));
  } catch { return false; }
}

function cors(req: Request) {
  const origin = req.headers.get("origin");
  return {
    "Access-Control-Allow-Origin": originAllowed(origin) && origin ? origin : "https://horimetrosuc0012.vercel.app",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Operator-Pin",
    "Access-Control-Max-Age": "600",
    "Cache-Control": "no-store",
    "Vary": "Origin"
  };
}

function json(req: Request, body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors(req), "Content-Type": "application/json; charset=utf-8" }
  });
}

function secureEqual(a: string, b: string) {
  const enc = new TextEncoder();
  const aa = enc.encode(a), bb = enc.encode(b);
  const n = Math.max(aa.length, bb.length);
  let d = aa.length ^ bb.length;
  for (let i = 0; i < n; i++) d |= (aa[i] ?? 0) ^ (bb[i] ?? 0);
  return d === 0;
}

// Cada escopo tem o seu PIN. Enquanto o secret proprio nao existir,
// usa o HF006_OPERATOR_PIN, para o painel continuar funcionando na transicao.
const PIN_BY_SCOPE = new Map<string, string>([
  ["gestao", HF006_GESTAO_PIN || HF006_OPERATOR_PIN],
  ["producao", HF006_PRODUCAO_PIN || HF006_OPERATOR_PIN],
]);

// Acoes de gravacao e o escopo de PIN que cada uma exige.
const SCOPE_BY_KIND = new Map<string, string>([
  ["save_stop", "gestao"],
  ["save_day", "gestao"],
  ["save_targets", "gestao"],
  ["save_mixer_outage", "gestao"],
  ["delete_mixer_outage", "gestao"],
  ["save_production", "producao"],
  ["delete_production", "producao"],
]);

function authorized(req: Request, scope: string) {
  const pin = req.headers.get("x-operator-pin") ?? "";
  const expected = PIN_BY_SCOPE.get(scope) ?? "";
  return expected.length > 0 && secureEqual(pin, expected);
}

type Interval = { start: number; end: number; motor?: number; tailOf?: number };
type StopOverride = {
  segment_key: string;
  adjusted_start_at: string | null;
  adjusted_end_at: string | null;
  reason_code: string;
  note: string | null;
};

const TZ = "America/Sao_Paulo";
const OFFSET = "-03:00";
const fmtDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit"
});
const fmtHour = new Intl.DateTimeFormat("en-GB", {
  timeZone: TZ, hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
});

function dateKey(ms: number) {
  return fmtDate.format(new Date(ms));
}

function localMinutes(ms: number) {
  const parts = fmtHour.formatToParts(new Date(ms));
  const h = Number(parts.find(p => p.type === "hour")?.value ?? 0);
  const m = Number(parts.find(p => p.type === "minute")?.value ?? 0);
  return h * 60 + m;
}

function dayStartMs(date: string) {
  return new Date(`${date}T00:00:00${OFFSET}`).getTime();
}

function addDays(date: string, amount: number) {
  const d = new Date(dayStartMs(date) + amount * 86400000);
  return dateKey(d.getTime());
}

function listDates(start: string, end: string) {
  const out: string[] = [];
  let cur = start;
  for (let i = 0; i < 370 && cur <= end; i++) {
    out.push(cur);
    cur = addDays(cur, 1);
  }
  return out;
}

function mergeIntervals(input: Interval[], gapSeconds = 0) {
  const arr = input
    .filter(x => Number.isFinite(x.start) && Number.isFinite(x.end) && x.end > x.start)
    .sort((a, b) => a.start - b.start);
  const out: Interval[] = [];
  const gap = gapSeconds * 1000;
  for (const it of arr) {
    const last = out[out.length - 1];
    if (!last || it.start > last.end + gap) out.push({ start: it.start, end: it.end });
    else last.end = Math.max(last.end, it.end);
  }
  return out;
}

function clipIntervals(input: Interval[], start: number, end: number) {
  return input
    .map(x => ({ start: Math.max(start, x.start), end: Math.min(end, x.end) }))
    .filter(x => x.end > x.start);
}

function seconds(input: Interval[]) {
  return input.reduce((s, x) => s + (x.end - x.start) / 1000, 0);
}

function segmentKey(date: string, start: number, _end: number) {
  // O inicio identifica de forma estavel a mesma parada.
  // O fim de uma parada aberta muda a cada refresh e nao pode fazer parte da chave.
  return `${date}|${new Date(start).toISOString()}`;
}

function gapSegments(start: number, end: number, runs: Interval[]) {
  const out: Interval[] = [];
  let cursor = start;
  for (const r of runs) {
    if (r.start > cursor) out.push({ start: cursor, end: r.start });
    cursor = Math.max(cursor, r.end);
  }
  if (cursor < end) out.push({ start: cursor, end });
  return out.filter(x => x.end > x.start);
}

// Fim da producao do dia (ultima ligada que conta).
// Uma parada grande no fim do expediente encerra o dia de producao; o que roda depois dela
// (limpeza, teste) fica fora da jornada. Se a producao continua depois da parada, o dia se estende.
//  - regra antiga: parada >= 1 h comecando depois das 16h, com no maximo 10 min de producao depois;
//  - parada que ocupa a faixa 17:30-18:30 (>= 45 min dentro dela, comecando depois das 16h):
//    aceita ate 30 min de producao depois.
const BAND_START_MIN = 17 * 60 + 30;
const BAND_END_MIN = 18 * 60 + 30;
function choosePastEnd(runs: Interval[]) {
  if (!runs.length) return null;
  let end = runs[runs.length - 1].end;
  for (let i = 0; i < runs.length - 1; i++) {
    const gap = runs[i + 1].start - runs[i].end;
    if (gap < 45 * 60 * 1000) continue;
    const g0 = localMinutes(runs[i].end);
    if (g0 < 16 * 60) continue;
    const g1 = g0 + gap / 60000;
    const laterSeconds = seconds(runs.slice(i + 1));
    const oldRule = gap >= 60 * 60 * 1000 && laterSeconds <= 10 * 60;
    const overlap = Math.min(g1, BAND_END_MIN) - Math.max(g0, BAND_START_MIN);
    const bandRule = overlap >= 45 && laterSeconds <= 30 * 60;
    if (oldRule || bandRule) {
      end = runs[i].end;
      break;
    }
  }
  return end;
}

// Jornada minima: o dia conta pelo menos ate as 18h, mesmo que a usina tenha parado antes.
const MIN_JOURNEY_END_MIN = 18 * 60;
const LUNCH_MS = 60 * 60 * 1000;

// Janela do dia (inicio, fim, paradas e refeicao) a partir das ligadas da usina.
//  - inicio: primeira ligada; fim: o maior entre o fim da producao e as 18h;
//  - dia de hoje: conta ate agora enquanto for antes das 18h ou a usina estiver rodando; depois disso fecha como os demais;
//  - horarios corrigidos manualmente (overrideStart/overrideEnd) valem como foram informados;
//  - sem refeicao detectada, 1 h de almoco e descontada da parada que vai da ultima ligada ate o fim do dia
//    (a partir das 12h, ou do momento em que a usina parou, se foi depois do meio-dia e antes das 13h).
function planDay(o: {
  plantRuns: Interval[]; dayStart: number; dayEnd: number; now: number; isToday: boolean;
  overrideStart?: number | null; overrideEnd?: number | null;
}) {
  const runs = o.plantRuns;
  const minEnd = o.dayStart + MIN_JOURNEY_END_MIN * 60000;
  const firstStart = runs[0].start;
  const lastEnd = runs[runs.length - 1].end;
  const prodEnd = choosePastEnd(runs)!;
  let autoEnd: number;
  if (o.isToday && o.now > firstStart) {
    const live = lastEnd >= o.now - 120000;
    autoEnd = (live || o.now < minEnd) ? Math.min(o.now, o.dayEnd) : Math.min(Math.max(prodEnd, minEnd), o.dayEnd);
  } else {
    autoEnd = Math.min(Math.max(prodEnd, minEnd), o.dayEnd);
  }
  const start = o.overrideStart ?? firstStart;
  let end = o.overrideEnd ?? autoEnd;
  if (!(end > start)) end = lastEnd;

  const clippedRuns = mergeIntervals(clipIntervals(runs, start, end), 60);
  let gaps = gapSegments(start, end, clippedRuns);
  const mealIdx = autoMealIndex(gaps, clippedRuns);
  let mealGap: Interval | null = mealIdx >= 0 ? gaps[mealIdx] : null;
  let syntheticMeal = false;

  if (!mealGap && gaps.length) {
    const tail = gaps[gaps.length - 1];
    const lastRunEnd = clippedRuns.length ? clippedRuns[clippedRuns.length - 1].end : start;
    if (tail.end === end && tail.start >= lastRunEnd) {
      const noon = o.dayStart + 12 * 3600000;
      const ls = Math.max(tail.start, noon);
      if (ls < o.dayStart + 13 * 3600000 && ls + LUNCH_MS <= tail.end) {
        // As partes depois do almoco herdam a classificacao da parada original (tailOf = inicio dessa parada).
        const pieces: Interval[] = [];
        if (ls > tail.start) pieces.push({ start: tail.start, end: ls });
        mealGap = { start: ls, end: ls + LUNCH_MS };
        pieces.push(mealGap);
        if (ls + LUNCH_MS < tail.end) pieces.push({ start: ls + LUNCH_MS, end: tail.end, tailOf: tail.start });
        gaps = [...gaps.slice(0, -1), ...pieces];
        syntheticMeal = true;
      }
    }
  }
  return { start, end, autoEnd, prodEnd, clippedRuns, gaps, mealGap, syntheticMeal };
}

function autoMealIndex(gaps: Interval[], runs: Interval[]) {
  let best = -1;
  let bestDur = 0;
  for (let i = 0; i < gaps.length; i++) {
    const g = gaps[i];
    const dur = (g.end - g.start) / 1000;
    const min = localMinutes(g.start);
    const hasRunAfter = runs.some(r => r.start >= g.end - 1000);
    if (dur >= 30 * 60 && dur <= 120 * 60 &&
        min >= 10 * 60 + 30 && min <= 13 * 60 + 15 && hasRunAfter &&
        dur > bestDur) {
      best = i;
      bestDur = dur;
    }
  }
  return best;
}

function parseIso(value: unknown) {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function num(value: unknown, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// O PostgREST devolve no maximo 1000 linhas por requisicao.
// Em periodos longos (um ano) pagina ate acabar, para nao perder eventos.
async function fetchAll(build: (from: number, to: number) => PromiseLike<{ data: any[] | null; error: any }>) {
  const PAGE = 1000;
  const out: any[] = [];
  for (let page = 0; page < 100; page++) {
    const { data, error } = await build(page * PAGE, page * PAGE + PAGE - 1);
    if (error) return { data: null as any[] | null, error };
    out.push(...(data ?? []));
    if (!data || data.length < PAGE) break;
  }
  return { data: out as any[] | null, error: null };
}

// Categoria de uma parada para os indicadores:
//  unavailability = fator mecanico/eletrico da usina (reduz a Disponibilidade)
//  efficiency     = fator externo (reduz a Eficiencia, nao a Disponibilidade)
//  unclassified   = parada sem motivo; conta como perda de eficiencia ate ser classificada
//  excluded       = fora da jornada (refeicao, sem operacao)
type Category = "unavailability" | "efficiency" | "unclassified" | "excluded";
function segCategory(reason: any): Category {
  if (!reason || reason.reason_code === "UNCLASSIFIED" || reason.category === "unclassified") return "unclassified";
  if (reason.affects_availability === false) return "excluded";
  return reason.category === "unavailability" ? "unavailability" : "efficiency";
}

const clampPct = (v: number) => Math.max(0, Math.min(100, v));

// Disponibilidade = (jornada - indisponibilidade) / jornada
// Eficiencia      = produzindo / (jornada - indisponibilidade)
// Utilizacao      = produzindo / jornada
function kpiFrom(journey: number, running: number, unavail: number, loss: number, unclassified: number, excluded: number) {
  const base = journey - unavail;
  return {
    journey_seconds: journey,
    running_seconds: running,
    unavailability_seconds: unavail,
    efficiency_loss_seconds: loss,
    unclassified_seconds: unclassified,
    excluded_seconds: excluded,
    availability_percent: journey > 0 ? clampPct(base / journey * 100) : null,
    efficiency_percent: base > 0 ? clampPct(running / base * 100) : null,
    utilization_percent: journey > 0 ? clampPct(running / journey * 100) : null
  };
}

// Disponibilidade por capacidade = (jornada - indisponibilidade) x fracao da capacidade em servico / jornada.
// Com um dos dois misturadores fora o dia todo e a usina sem indisponibilidade, da 50%.
function capacityKpi(list: any[], nominal: number) {
  let journey = 0, num = 0, cap = 0;
  for (const d of list) {
    const j = Number(d.kpi?.journey_seconds) || 0;
    const u = Number(d.kpi?.unavailability_seconds) || 0;
    const f = Number(d.capacity?.fraction ?? 1);
    journey += j; num += (j - u) * f; cap += j * f;
  }
  return {
    capacity_availability_percent: journey > 0 ? clampPct(num / journey * 100) : null,
    capacity_in_service_percent: journey > 0 ? clampPct(cap / journey * 100) : null,
    capacity_m3h: journey > 0 ? cap / journey * nominal : null,
    nominal_m3h: nominal
  };
}

function bucketKey(date: string, gran: string) {
  if (gran === "day") return date;
  if (gran === "month") return date.slice(0, 7);
  const wd = new Date(dayStartMs(date)).getUTCDay(); // 0 = domingo; 03:00Z cai no mesmo dia local
  return addDays(date, -(wd === 0 ? 6 : wd - 1)); // segunda-feira da semana
}

async function audit(action: string, operationDate: string | null, entityType: string, entityId: string | null, beforeData: unknown, afterData: unknown) {
  const { error } = await supabase.from("plant_management_audit").insert({
    device_id: DEVICE_ID,
    action,
    operation_date: operationDate,
    entity_type: entityType,
    entity_id: entityId,
    before_data: beforeData,
    after_data: afterData
  });
  if (error) console.error("audit:", error);
}

async function overview(startDate: string, endDate: string, compact = false, granularityOverride: string | null = null) {
  const firstMs = dayStartMs(startDate);
  const lastMs = dayStartMs(addDays(endDate, 1));
  const queryEnd = new Date(lastMs + 86400000).toISOString();

  const cfgReq = await supabase.from("plant_hourmeter_config")
    .select("official_started_at,initial_offset_seconds,mixer_motor_ids")
    .eq("device_id", DEVICE_ID).maybeSingle();

  if (cfgReq.error) throw cfgReq.error;

  const cfg = cfgReq.data;
  const officialStart = cfg?.official_started_at ? Date.parse(cfg.official_started_at) : firstMs;
  const queryStart = new Date(Math.min(firstMs - 86400000, officialStart - 86400000)).toISOString();

  const [eventsReq, stateReq, reasonsReq, dayReq, stopReq, prodReq, mixReq, targetsReq, mixerCfgReq, outageReq] = await Promise.all([
    fetchAll((from, to) => supabase.from("equipment_events")
      .select("event_type,motor_id,event_time,received_at,duration_seconds")
      .eq("device_id", DEVICE_ID)
      .eq("simulation", false)
      .in("motor_id", [0,1,2])
      .eq("event_type", "DESLIGOU")
      .gte("received_at", queryStart)
      .lte("received_at", queryEnd)
      .order("received_at", { ascending: true }).order("id", { ascending: true })
      .range(from, to)),
    supabase.from("equipment_state")
      .select("motor_id,name,running,hourmeter_seconds,current_run_seconds,current_stop_seconds,starts_total,stops_total,last_seen")
      .eq("device_id", DEVICE_ID).in("motor_id", [0,1,2]).order("motor_id"),
    supabase.from("plant_management_reason_catalog")
      .select("reason_code,label,display_order,affects_availability,is_meal,color_hex,category")
      .eq("enabled", true).order("display_order"),
    fetchAll((from, to) => supabase.from("plant_day_overrides")
      .select("operation_date,start_at,end_at,note")
      .eq("device_id", DEVICE_ID).gte("operation_date", startDate).lte("operation_date", endDate)
      .order("operation_date").range(from, to)),
    fetchAll((from, to) => supabase.from("plant_stop_overrides")
      .select("id,operation_date,segment_key,original_start_at,original_end_at,adjusted_start_at,adjusted_end_at,reason_code,note,updated_at")
      .eq("device_id", DEVICE_ID).gte("operation_date", startDate).lte("operation_date", endDate)
      .order("id").range(from, to)),
    fetchAll((from, to) => supabase.from("plant_production_records")
      .select("id,operation_date,mix_name,volume_m3,trucks_count,loads_count,note,updated_at")
      .eq("device_id", DEVICE_ID).gte("operation_date", startDate).lte("operation_date", endDate)
      .order("operation_date").order("id").range(from, to)),
    supabase.from("plant_mix_catalog")
      .select("id,mix_name,is_primary,display_order").eq("enabled", true).order("display_order"),
    supabase.from("plant_targets")
      .select("metric,target_percent,updated_at").eq("device_id", DEVICE_ID),
    supabase.from("plant_mixer_config")
      .select("motor_id,name,capacity_m3h").eq("device_id", DEVICE_ID).order("motor_id"),
    supabase.from("plant_mixer_outages")
      .select("id,motor_id,start_date,end_date,reason_code,note,updated_at")
      .eq("device_id", DEVICE_ID).order("start_date").order("id")
  ]);

  const errors = [eventsReq.error, stateReq.error, reasonsReq.error, dayReq.error, stopReq.error, prodReq.error, mixReq.error, targetsReq.error, mixerCfgReq.error, outageReq.error].filter(Boolean);
  if (errors.length) throw errors[0];
  const officialOffset = num(cfg?.initial_offset_seconds);
  const officialDate = dateKey(officialStart);
  const mixerIds = new Set<number>((cfg?.mixer_motor_ids ?? [0,1]).map((x: unknown) => Number(x)));

  // ---- Capacidade: cada misturador vale a sua fatia (manual: 100 m3/h cada). Situacao declarada por periodo. ----
  const mixerCfg = new Map<number, { name: string; capacity: number }>();
  for (const id of Array.from(mixerIds).sort((a, b) => a - b)) {
    const row: any = (mixerCfgReq.data ?? []).find((x: any) => Number(x.motor_id) === id);
    const st: any = (stateReq.data ?? []).find((x: any) => Number(x.motor_id) === id);
    const cap = row ? Number(row.capacity_m3h) : NaN;
    mixerCfg.set(id, { name: row?.name ?? st?.name ?? `Misturador ${id}`, capacity: Number.isFinite(cap) && cap > 0 ? cap : 100 });
  }
  const nominalM3h = Array.from(mixerCfg.values()).reduce((s, m) => s + m.capacity, 0);
  const outageRows = (outageReq.data ?? []).map((o: any) => ({
    id: Number(o.id), motor_id: Number(o.motor_id), start_date: String(o.start_date),
    end_date: o.end_date ? String(o.end_date) : null, reason_code: o.reason_code ?? null, note: o.note ?? null,
    updated_at: o.updated_at ?? null
  }));
  const inService = (id: number, date: string) =>
    !outageRows.some((o: any) => o.motor_id === id && o.start_date <= date && (o.end_date === null || o.end_date >= date));
  const capacityOf = (date: string) => {
    let available = 0;
    const flags: Record<number, boolean> = {};
    for (const [id, m] of mixerCfg) { const ok = inService(id, date); flags[id] = ok; if (ok) available += m.capacity; }
    return { nominal_m3h: nominalM3h, available_m3h: available, fraction: nominalM3h > 0 ? available / nominalM3h : 0, in_service: flags };
  };

  const byMotor = new Map<number, Interval[]>();
  for (const id of [0,1,2]) byMotor.set(id, []);

  for (const e of eventsReq.data ?? []) {
    const id = Number(e.motor_id);
    const end = Date.parse(e.event_time ?? e.received_at);
    const dur = num(e.duration_seconds);
    if (!byMotor.has(id) || !Number.isFinite(end) || dur <= 0) continue;
    byMotor.get(id)!.push({ start: end - dur * 1000, end, motor: id });
  }

  for (const s of stateReq.data ?? []) {
    const id = Number(s.motor_id);
    if (!s.running || !byMotor.has(id)) continue;
    const end = Date.parse(s.last_seen);
    const dur = num(s.current_run_seconds);
    if (Number.isFinite(end) && dur > 0) byMotor.get(id)!.push({ start: end - dur * 1000, end, motor: id });
  }

  const mixerRaw: Interval[] = [];
  for (const id of mixerIds) mixerRaw.push(...(byMotor.get(id) ?? []));
  const officialIntervals = mergeIntervals(
    mixerRaw.map(x => ({ start: Math.max(x.start, officialStart), end: x.end })).filter(x => x.end > officialStart),
    0
  );
  const officialSeconds = officialOffset + seconds(officialIntervals);

  const reasons = reasonsReq.data ?? [];
  const reasonMap = new Map(reasons.map((r: any) => [r.reason_code, r]));
  const dayOverrideMap = new Map((dayReq.data ?? []).map((x: any) => [x.operation_date, x]));
  const stopOverrideMap = new Map<string, StopOverride>();
  for (const x of stopReq.data ?? []) stopOverrideMap.set(x.segment_key, x as StopOverride);

  const now = Date.now();
  const today = dateKey(now);
  const dates = listDates(startDate, endDate);
  const days: any[] = [];

  for (const date of dates) {
    const ds = dayStartMs(date);
    const de = dayStartMs(addDays(date, 1));

    if (date < officialDate) {
      days.push({
        date,
        has_activity: false,
        before_official_start: true,
        detected_start_at: null,
        detected_end_at: null,
        scheduled_seconds: 0,
        running_seconds: 0,
        downtime_seconds: 0,
        meal_seconds: 0,
        availability_percent: null,
        timeline: [],
        production: []
      });
      continue;
    }

    const plantRunsRaw = clipIntervals(mixerRaw, Math.max(ds, officialStart), de);
    const plantRuns = mergeIntervals(plantRunsRaw, 60);
    if (!plantRuns.length) {
      days.push({
        date, has_activity: false, detected_start_at: null, detected_end_at: null,
        scheduled_seconds: 0, running_seconds: 0, downtime_seconds: 0,
        meal_seconds: 0, availability_percent: null, timeline: [],
        production: (prodReq.data ?? []).filter((p:any)=>p.operation_date===date)
      });
      continue;
    }

    const dov: any = dayOverrideMap.get(date);
    const plan = planDay({
      plantRuns, dayStart: ds, dayEnd: de, now, isToday: date === today,
      overrideStart: dov?.start_at ? Date.parse(dov.start_at) : null,
      overrideEnd: dov?.end_at ? Date.parse(dov.end_at) : null
    });
    const { start, end, clippedRuns, gaps, mealGap } = plan;

    const timeline: any[] = [];
    for (const r of clippedRuns) {
      timeline.push({
        type: "RUNNING",
        start_at: new Date(r.start).toISOString(),
        end_at: new Date(r.end).toISOString(),
        duration_seconds: (r.end-r.start)/1000,
        reason_code: null,
        reason_label: "Produção",
        source: "AUTO",
        color_hex: "#30c878"
      });
    }

    for (let i = 0; i < gaps.length; i++) {
      const g = gaps[i];
      const key = segmentKey(date, g.start, g.end);
      const own = stopOverrideMap.get(key);
      // Trecho depois do almoco descontado: usa o motivo/observacao da parada original, sem os horarios ajustados.
      const inherited = !own && g.tailOf !== undefined ? stopOverrideMap.get(segmentKey(date, g.tailOf, g.end)) : undefined;
      const ov = own ?? (inherited ? { ...inherited, adjusted_start_at: null, adjusted_end_at: null } : undefined);
      const reasonCode = ov?.reason_code ?? (g === mealGap ? "MEAL" : "UNCLASSIFIED");
      const reason: any = reasonMap.get(reasonCode) ?? reasonMap.get("UNCLASSIFIED");
      const adjStart = ov?.adjusted_start_at ? Date.parse(ov.adjusted_start_at) : g.start;
      const adjEnd = ov?.adjusted_end_at ? Date.parse(ov.adjusted_end_at) : g.end;
      timeline.push({
        type: "STOPPED",
        segment_key: key,
        original_start_at: new Date(g.start).toISOString(),
        original_end_at: new Date(g.end).toISOString(),
        start_at: new Date(adjStart).toISOString(),
        end_at: new Date(adjEnd).toISOString(),
        duration_seconds: Math.max(0,(adjEnd-adjStart)/1000),
        reason_code: reasonCode,
        reason_label: reason?.label ?? "Não classificada",
        category: segCategory(reason),
        affects_availability: reason?.affects_availability !== false,
        is_meal: reason?.is_meal === true,
        source: ov ? "MANUAL" : (g === mealGap ? "AUTO_MEAL" : "AUTO"),
        note: ov?.note ?? null,
        color_hex: reason?.color_hex ?? "#f6bd41"
      });
    }

    timeline.sort((a,b)=>Date.parse(a.start_at)-Date.parse(b.start_at));

    const mealSeconds = timeline
      .filter(x=>x.type==="STOPPED" && x.is_meal)
      .reduce((s,x)=>s+num(x.duration_seconds),0);

    const excludedAvailabilitySeconds = timeline
      .filter(x=>x.type==="STOPPED" && x.affects_availability===false)
      .reduce((s,x)=>s+num(x.duration_seconds),0);

    const runningSeconds = seconds(clippedRuns);
    const excludedSegs = timeline.filter(x => x.type === "STOPPED" && x.affects_availability === false);
    const mixerRun: Record<number, number> = {};
    for (const id of mixerCfg.keys()) {
      const own = mergeIntervals(clipIntervals(byMotor.get(id) ?? [], start, end), 60);
      let sec = seconds(own);
      for (const ex of excludedSegs) sec -= seconds(clipIntervals(own, Date.parse(ex.start_at), Date.parse(ex.end_at)));
      mixerRun[id] = Math.max(0, sec);
    }
    const totalWindow = Math.max(0,(end-start)/1000);
    const scheduledSeconds = Math.max(0,totalWindow-excludedAvailabilitySeconds);
    const downtimeSeconds = Math.max(0,scheduledSeconds-runningSeconds);
    const availability = scheduledSeconds > 0
      ? Math.max(0,Math.min(100,runningSeconds/scheduledSeconds*100))
      : null;

    // Indicadores novos: separam indisponibilidade (mecanica/eletrica) de perda de eficiencia (externa).
    // Os campos antigos acima continuam como estavam.
    const catSec: Record<Category, number> = { unavailability: 0, efficiency: 0, unclassified: 0, excluded: 0 };
    for (const seg of timeline) {
      if (seg.type === "STOPPED") catSec[seg.category as Category] += num(seg.duration_seconds);
    }
    const dayUnavail = Math.min(catSec.unavailability, downtimeSeconds);
    const dayLoss = Math.max(0, downtimeSeconds - dayUnavail);
    const dayUnclassified = Math.min(catSec.unclassified, dayLoss);
    const dayKpi = kpiFrom(scheduledSeconds, runningSeconds, dayUnavail, dayLoss, dayUnclassified, excludedAvailabilitySeconds);

    days.push({
      date, has_activity: true,
      detected_start_at: new Date(start).toISOString(),
      detected_end_at: new Date(end).toISOString(),
      auto_start_at: new Date(plantRuns[0].start).toISOString(),
      auto_end_at: new Date(plan.autoEnd).toISOString(),
      day_override: dov ?? null,
      scheduled_seconds: scheduledSeconds,
      running_seconds: runningSeconds,
      downtime_seconds: downtimeSeconds,
      meal_seconds: mealSeconds,
      excluded_availability_seconds: excludedAvailabilitySeconds,
      availability_percent: availability,
      kpi: dayKpi,
      capacity: capacityOf(date),
      mixer_running_seconds: mixerRun,
      timeline,
      production: (prodReq.data ?? []).filter((p:any)=>p.operation_date===date)
    });
  }

  const totalScheduled = days.reduce((s,d)=>s+num(d.scheduled_seconds),0);
  const totalRunning = days.reduce((s,d)=>s+num(d.running_seconds),0);
  const totalDowntime = Math.max(0,totalScheduled-totalRunning);
  const availability = totalScheduled>0 ? totalRunning/totalScheduled*100 : null;

  const paretoMap = new Map<string,{reason_code:string,label:string,seconds:number,count:number,color_hex:string}>();
  for (const d of days) {
    for (const seg of d.timeline ?? []) {
      if (seg.type !== "STOPPED" || seg.affects_availability===false) continue;
      const key = seg.reason_code ?? "UNCLASSIFIED";
      const cur = paretoMap.get(key) ?? { reason_code:key, label:seg.reason_label, seconds:0, count:0, color_hex:seg.color_hex };
      cur.seconds += num(seg.duration_seconds);
      cur.count += 1;
      paretoMap.set(key,cur);
    }
  }
  const pareto = Array.from(paretoMap.values()).sort((a,b)=>b.seconds-a.seconds);

  // ---- Indicadores do periodo: disponibilidade x eficiencia e os motivos de cada uma ----
  const activeDays = days.filter((d:any) => d.kpi);
  const sumKpi = (list: any[], f: string) => list.reduce((s, d) => s + num(d.kpi?.[f]), 0);
  const kpi = kpiFrom(
    sumKpi(activeDays, "journey_seconds"), sumKpi(activeDays, "running_seconds"),
    sumKpi(activeDays, "unavailability_seconds"), sumKpi(activeDays, "efficiency_loss_seconds"),
    sumKpi(activeDays, "unclassified_seconds"), sumKpi(activeDays, "excluded_seconds")
  );

  type Row = { reason_code: string; label: string; seconds: number; count: number; color_hex: string };
  const catRows: Record<Category, Map<string, Row>> = {
    unavailability: new Map(), efficiency: new Map(), unclassified: new Map(), excluded: new Map()
  };
  for (const d of activeDays) {
    for (const seg of d.timeline) {
      if (seg.type !== "STOPPED") continue;
      const m = catRows[seg.category as Category];
      const key = seg.reason_code ?? "UNCLASSIFIED";
      const cur = m.get(key) ?? { reason_code: key, label: seg.reason_label, seconds: 0, count: 0, color_hex: seg.color_hex };
      cur.seconds += num(seg.duration_seconds);
      cur.count += 1;
      m.set(key, cur);
    }
  }
  const rowsOf = (cats: Category[], base: number) => {
    const rows: any[] = [];
    for (const c of cats) for (const r of catRows[c].values()) rows.push({ ...r, category: c, unclassified: c === "unclassified" });
    rows.sort((a, b) => b.seconds - a.seconds);
    const total = rows.reduce((s, r) => s + r.seconds, 0);
    return rows.map(r => ({
      ...r,
      pct_of_category: total > 0 ? r.seconds / total * 100 : null,
      pct_of_journey: base > 0 ? r.seconds / base * 100 : null
    }));
  };
  const breakdown = {
    unavailability: rowsOf(["unavailability"], kpi.journey_seconds),
    efficiency: rowsOf(["efficiency", "unclassified"], kpi.journey_seconds),
    excluded: rowsOf(["excluded"], 0).map(r => ({ ...r, pct_of_journey: null }))
  };

  // ---- Evolucao do periodo (por dia, semana ou mes, conforme o tamanho do periodo) ----
  const granularity = granularityOverride ?? (dates.length <= 31 ? "day" : dates.length <= 140 ? "week" : "month");
  const buckets = new Map<string, any[]>();
  for (const d of activeDays) {
    const k = bucketKey(d.date, granularity);
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k)!.push(d);
  }
  const trend: any[] = Array.from(buckets.entries()).sort((a, b) => a[0].localeCompare(b[0])).map(([key, list]) => ({
    key,
    from_date: list[0].date,
    to_date: list[list.length - 1].date,
    days_count: list.length,
    ...kpiFrom(
      sumKpi(list, "journey_seconds"), sumKpi(list, "running_seconds"),
      sumKpi(list, "unavailability_seconds"), sumKpi(list, "efficiency_loss_seconds"),
      sumKpi(list, "unclassified_seconds"), sumKpi(list, "excluded_seconds")
    ),
    ...capacityKpi(list, nominalM3h)
  }));

  const componentStats: any[] = [];
  for (const id of [0,1,2]) {
    let run = 0, scheduled = 0;
    for (const d of days) {
      if (!d.has_activity) continue;
      const s = Date.parse(d.detected_start_at), e = Date.parse(d.detected_end_at);
      const componentRuns = mergeIntervals(clipIntervals(byMotor.get(id) ?? [], s, e), 60);
      let compRun = seconds(componentRuns);
      for (const excluded of (d.timeline ?? []).filter((x:any)=>x.affects_availability===false)) {
        const ms = Date.parse(excluded.start_at), me = Date.parse(excluded.end_at);
        compRun -= seconds(clipIntervals(componentRuns, ms, me));
      }
      run += Math.max(0,compRun);
      scheduled += num(d.scheduled_seconds);
    }
    const state = (stateReq.data ?? []).find((x:any)=>Number(x.motor_id)===id);
    componentStats.push({
      motor_id:id,
      name: state?.name ?? (id===0?"Misturador A":id===1?"Misturador B":"Correia Transportadora"),
      running: state?.running ?? false,
      hourmeter_seconds: num(state?.hourmeter_seconds),
      current_run_seconds: num(state?.current_run_seconds),
      current_stop_seconds: num(state?.current_stop_seconds),
      starts_total: num(state?.starts_total),
      stops_total: num(state?.stops_total),
      period_running_seconds: run,
      period_scheduled_seconds: scheduled,
      availability_percent: scheduled>0 ? Math.max(0,Math.min(100,run/scheduled*100)) : null
    });
  }

  const production = (prodReq.data ?? []).filter((p:any) => String(p.operation_date) >= officialDate);
  const productionTotal = production.reduce((s:any,p:any)=>s+num(p.volume_m3),0);
  const trucksByDay = new Map<string,number>();
  for (const p of production) {
    const d = String(p.operation_date);
    trucksByDay.set(d, Math.max(trucksByDay.get(d) ?? 0, num(p.trucks_count)));
  }
  const trucksTotal = Array.from(trucksByDay.values()).reduce((s,n)=>s+n,0);
  const loadsTotal = production.reduce((s:any,p:any)=>s+num(p.loads_count),0);

  // ---- Producao por hora: uma taxa por dia; o periodo e a media das taxas diarias ----
  // Taxa principal = m3 por hora produzindo (ritmo da usina). Tambem informa m3 por hora de jornada.
  const volumeByDate = new Map<string, number>();
  for (const p of production) {
    const d = String(p.operation_date);
    volumeByDate.set(d, (volumeByDate.get(d) ?? 0) + num(p.volume_m3));
  }
  // Producao por linha (misturador): o volume e lancado por dia. Se so um misturador rodou, e todo dele (exato);
  // se os dois rodaram, divide pelas horas de cada um (aproximado).
  const lineIds = Array.from(mixerCfg.keys());
  const linesFor = (d: any, vol: number | null) => {
    const run = d.mixer_running_seconds ?? {};
    const active = lineIds.filter(id => num(run[id]) > 0);
    const totalRun = active.reduce((s, id) => s + num(run[id]), 0);
    const exact = active.length === 1;
    return lineIds.map(id => {
      const r = num(run[id]);
      const has = vol !== null && vol > 0 && totalRun > 0;
      const v = has ? vol! * (r / totalRun) : null;
      return {
        motor_id: id,
        name: mixerCfg.get(id)!.name,
        running_seconds: r,
        share_percent: has ? r / totalRun * 100 : null,
        volume_m3: v,
        m3_per_running_hour: v !== null && v > 0 && r > 0 ? v / (r / 3600) : null,
        exact
      };
    });
  };
  const productionDaily = days.filter((d:any) => !d.before_official_start).map((d:any) => {
    const vol = volumeByDate.has(d.date) ? volumeByDate.get(d.date)! : null;
    const runH = num(d.running_seconds) / 3600;
    const jorH = num(d.scheduled_seconds) / 3600;
    return {
      date: d.date,
      is_today: d.date === today,
      has_activity: d.has_activity === true,
      volume_m3: vol,
      running_seconds: num(d.running_seconds),
      journey_seconds: num(d.scheduled_seconds),
      m3_per_running_hour: vol !== null && vol > 0 && runH > 0 ? vol / runH : null,
      m3_per_journey_hour: vol !== null && vol > 0 && jorH > 0 ? vol / jorH : null,
      capacity_m3h: capacityOf(d.date).available_m3h,
      lines: linesFor(d, vol)
    };
  });
  const rated = productionDaily.filter((x:any) => x.m3_per_running_hour !== null);
  const mean = (list: any[], f: string) => list.length ? list.reduce((s, x) => s + x[f], 0) / list.length : null;
  const monthMap = new Map<string, any[]>();
  for (const x of rated) {
    const k = x.date.slice(0, 7);
    if (!monthMap.has(k)) monthMap.set(k, []);
    monthMap.get(k)!.push(x);
  }
  const byRate = [...rated].sort((a:any, b:any) => a.m3_per_running_hour - b.m3_per_running_hour);
  const productionHourly = {
    basis: "m3_per_running_hour",
    days_counted: rated.length,
    avg_m3_per_running_hour: mean(rated, "m3_per_running_hour"),
    avg_m3_per_journey_hour: mean(rated.filter((x:any) => x.m3_per_journey_hour !== null), "m3_per_journey_hour"),
    best_day: byRate.length ? { date: byRate[byRate.length - 1].date, value: byRate[byRate.length - 1].m3_per_running_hour } : null,
    worst_day: byRate.length ? { date: byRate[0].date, value: byRate[0].m3_per_running_hour } : null,
    months: Array.from(monthMap.entries()).sort((a, b) => a[0].localeCompare(b[0])).map(([month, list]) => ({
      month,
      days_counted: list.length,
      total_m3: list.reduce((s, x) => s + x.volume_m3, 0),
      avg_m3_per_running_hour: mean(list, "m3_per_running_hour"),
      avg_m3_per_journey_hour: mean(list.filter((x:any) => x.m3_per_journey_hour !== null), "m3_per_journey_hour")
    }))
  };

  // Producao e ritmo por balde da evolucao (o ritmo do balde e a media das taxas diarias, como na aba Producao).
  for (const b of trend) {
    const inB = (date: string) => bucketKey(date, granularity) === b.key;
    let vol = 0, hasVol = false;
    for (const [date, v] of volumeByDate) if (inB(date)) { vol += v; hasVol = true; }
    const rates = rated.filter((x: any) => inB(x.date));
    b.volume_m3 = hasVol ? vol : null;
    b.m3_per_running_hour = mean(rates, "m3_per_running_hour");
    b.rated_days = rates.length;
  }

  // Resumo por linha no periodo.
  const lineMonths = new Map<string, Record<number, number>>();
  const lineTotals = lineIds.map(id => ({
    motor_id: id, name: mixerCfg.get(id)!.name, capacity_m3h: mixerCfg.get(id)!.capacity,
    total_m3: 0, running_seconds: 0, exact_days: 0, approx_days: 0, rates: [] as number[]
  }));
  let unattributed = 0;
  for (const x of productionDaily) {
    const vol = x.volume_m3 ?? 0;
    const got = x.lines.reduce((s: number, l: any) => s + (l.volume_m3 ?? 0), 0);
    if (vol > 0 && got <= 0) unattributed += vol;
    for (const l of x.lines) {
      const t = lineTotals.find(y => y.motor_id === l.motor_id)!;
      t.running_seconds += l.running_seconds;
      if (l.volume_m3 !== null && l.volume_m3 > 0) {
        t.total_m3 += l.volume_m3;
        if (l.exact) t.exact_days += 1; else t.approx_days += 1;
        if (l.m3_per_running_hour !== null) t.rates.push(l.m3_per_running_hour);
        const mk = x.date.slice(0, 7);
        const row = lineMonths.get(mk) ?? {};
        row[l.motor_id] = (row[l.motor_id] ?? 0) + l.volume_m3;
        lineMonths.set(mk, row);
      }
    }
  }
  const attributedTotal = lineTotals.reduce((s, t) => s + t.total_m3, 0);
  const productionLines = {
    lines: lineTotals.map(t => ({
      motor_id: t.motor_id, name: t.name, capacity_m3h: t.capacity_m3h,
      total_m3: t.total_m3, running_seconds: t.running_seconds,
      share_percent: attributedTotal > 0 ? t.total_m3 / attributedTotal * 100 : null,
      avg_m3_per_running_hour: t.rates.length ? t.rates.reduce((s, v) => s + v, 0) / t.rates.length : null,
      exact_days: t.exact_days, approx_days: t.approx_days
    })),
    unattributed_m3: unattributed,
    months: Array.from(lineMonths.entries()).sort((a, b) => a[0].localeCompare(b[0]))
      .map(([month, v]) => ({ month, volumes: lineIds.map(id => ({ motor_id: id, volume_m3: v[id] ?? 0 })) }))
  };

  // Capacidade do periodo e situacao de cada misturador.
  const capacity = {
    nominal_m3h: nominalM3h,
    kpi: capacityKpi(activeDays, nominalM3h),
    mixers: lineIds.map(id => {
      const m = mixerCfg.get(id)!;
      let runSec = 0, ranWhileOut = 0, outDays = 0, inDays = 0;
      for (const d of activeDays) {
        const r = num(d.mixer_running_seconds?.[id]);
        runSec += r;
        if (d.capacity?.in_service?.[id] === false) { outDays += 1; ranWhileOut += r; } else inDays += 1;
      }
      return {
        motor_id: id, name: m.name, capacity_m3h: m.capacity,
        share_percent: nominalM3h > 0 ? m.capacity / nominalM3h * 100 : null,
        running_seconds: runSec, in_service_days: inDays, out_days: outDays,
        ran_while_out_seconds: ranWhileOut,
        out_now: !inService(id, today)
      };
    }),
    outages: outageRows
  };

  const targets = { availability_percent: null as number | null, efficiency_percent: null as number | null, updated_at: null as string | null };
  for (const t of targetsReq.data ?? []) {
    const v = Number(t.target_percent);
    if (t.metric === "availability") targets.availability_percent = v;
    if (t.metric === "efficiency") targets.efficiency_percent = v;
    if (!targets.updated_at || String(t.updated_at) > targets.updated_at) targets.updated_at = String(t.updated_at);
  }

  return {
    ok:true,
    kind:"overview",
    timezone:TZ,
    official_hourmeter_seconds:officialSeconds,
    official_started_at:cfg?.official_started_at ?? null,
    period:{
      start:startDate,end:endDate,
      scheduled_seconds:totalScheduled,
      running_seconds:totalRunning,
      downtime_seconds:totalDowntime,
      availability_percent:availability
    },
    kpi,
    breakdown,
    trend: { granularity, buckets: trend },
    targets,
    reasons,
    mix_catalog:mixReq.data ?? [],
    // compact = true omite a linha do tempo de cada dia (periodos longos pesam MB) e mantem todos os indicadores.
    days: compact ? days.map(({ timeline: _t, ...d }: any) => d) : days,
    pareto,
    components:componentStats,
    production,
    production_summary:{
      total_m3:productionTotal,
      trucks_count:trucksTotal,
      loads_count:loadsTotal,
      m3_per_running_hour: totalRunning>0 ? productionTotal/(totalRunning/3600) : null
    },
    production_daily: productionDaily,
    production_hourly: productionHourly,
    production_lines: productionLines,
    capacity
  };
}

Deno.serve(async (req: Request) => {
  try {
    const origin = req.headers.get("origin");
    if (!originAllowed(origin)) return json(req,{ok:false,error:"Origem nao permitida"},403);
    if (req.method === "OPTIONS") return new Response(null,{status:204,headers:cors(req)});
    if (req.method !== "POST") return json(req,{ok:false,error:"Metodo nao permitido"},405);

    const raw = await req.text();
    if (new TextEncoder().encode(raw).byteLength > 65536) return json(req,{ok:false,error:"Payload muito grande"},413);
    let body:any;
    try { body = JSON.parse(raw); } catch { return json(req,{ok:false,error:"JSON invalido"},400); }
    if (!body || typeof body !== "object") return json(req,{ok:false,error:"Payload invalido"},400);

    if (body.kind === "overview") {
      const start = typeof body.start === "string" ? body.start : "";
      const end = typeof body.end === "string" ? body.end : "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || start > end)
        return json(req,{ok:false,error:"Periodo invalido"},400);
      const gran = ["day","week","month"].includes(String(body.granularity)) ? String(body.granularity) : null;
      return json(req, await overview(start,end,body.compact === true,gran));
    }

    const scope = SCOPE_BY_KIND.get(String(body.kind ?? ""));
    if (!scope) return json(req,{ok:false,error:"kind invalido"},400);
    if (!authorized(req, scope)) {
      const msg = scope === "gestao" ? "PIN da gestão inválido" : "PIN da produção inválido";
      return json(req,{ok:false,error:msg},401);
    }

    if (body.kind === "save_stop") {
      const date = String(body.operation_date ?? "");
      const key = String(body.segment_key ?? "");
      const originalStart = parseIso(body.original_start_at);
      const originalEnd = parseIso(body.original_end_at);
      const adjustedStart = parseIso(body.adjusted_start_at ?? body.original_start_at);
      const adjustedEnd = parseIso(body.adjusted_end_at ?? body.original_end_at);
      const reason = String(body.reason_code ?? "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !key || originalStart===null || originalEnd===null ||
          adjustedStart===null || adjustedEnd===null || adjustedEnd<=adjustedStart)
        return json(req,{ok:false,error:"Intervalo invalido"},400);
      const { data:reasonRow } = await supabase.from("plant_management_reason_catalog")
        .select("reason_code").eq("reason_code",reason).eq("enabled",true).maybeSingle();
      if (!reasonRow) return json(req,{ok:false,error:"Motivo invalido"},400);

      const { data:before } = await supabase.from("plant_stop_overrides")
        .select("*").eq("device_id",DEVICE_ID).eq("operation_date",date).eq("segment_key",key).maybeSingle();

      const startFoiAlterado =
        Math.abs(adjustedStart - originalStart) > 1500;
      const endFoiAlterado =
        Math.abs(adjustedEnd - originalEnd) > 1500;

      const payload = {
        device_id:DEVICE_ID, operation_date:date, segment_key:key,
        original_start_at:new Date(originalStart).toISOString(),
        original_end_at:new Date(originalEnd).toISOString(),
        // Null significa usar o limite detectado da parada.
        // Assim uma parada ainda aberta continua crescendo sem perder o motivo.
        adjusted_start_at:startFoiAlterado ? new Date(adjustedStart).toISOString() : null,
        adjusted_end_at:endFoiAlterado ? new Date(adjustedEnd).toISOString() : null,
        reason_code:reason,
        note: typeof body.note==="string" ? body.note.slice(0,1000) : null,
        updated_at:new Date().toISOString()
      };
      const { data:saved,error } = await supabase.from("plant_stop_overrides")
        .upsert(payload,{onConflict:"device_id,operation_date,segment_key"}).select("*").single();
      if (error) throw error;
      await audit("SAVE_STOP",date,"stop_override",String(saved.id),before,saved);
      return json(req,{ok:true,kind:"stop_saved",record:saved});
    }

    if (body.kind === "save_day") {
      const date = String(body.operation_date ?? "");
      const start = parseIso(body.start_at), end = parseIso(body.end_at);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || start===null || end===null || end<=start)
        return json(req,{ok:false,error:"Jornada invalida"},400);
      const { data:before } = await supabase.from("plant_day_overrides")
        .select("*").eq("device_id",DEVICE_ID).eq("operation_date",date).maybeSingle();
      const payload = {
        device_id:DEVICE_ID,operation_date:date,
        start_at:new Date(start).toISOString(),end_at:new Date(end).toISOString(),
        note: typeof body.note==="string" ? body.note.slice(0,1000) : null,
        updated_at:new Date().toISOString()
      };
      const { data:saved,error } = await supabase.from("plant_day_overrides")
        .upsert(payload,{onConflict:"device_id,operation_date"}).select("*").single();
      if (error) throw error;
      await audit("SAVE_DAY",date,"day_override",date,before,saved);
      return json(req,{ok:true,kind:"day_saved",record:saved});
    }

    if (body.kind === "save_targets") {
      // Campo ausente = nao mexe. Vazio/null = apaga a meta. Numero 0..100 = grava.
      const metrics: Array<[string, unknown]> = [
        ["availability", body.availability_percent],
        ["efficiency", body.efficiency_percent]
      ];
      const parsed: Array<[string, number | null]> = [];
      for (const [metric, raw] of metrics) {
        if (raw === undefined) continue;
        if (raw === null || raw === "") { parsed.push([metric, null]); continue; }
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0 || n > 100)
          return json(req,{ok:false,error:"Meta invalida: use um valor de 0 a 100"},400);
        parsed.push([metric, Math.round(n * 100) / 100]);
      }
      if (!parsed.length) return json(req,{ok:false,error:"Nenhuma meta informada"},400);

      const { data:before } = await supabase.from("plant_targets")
        .select("metric,target_percent").eq("device_id",DEVICE_ID);
      for (const [metric, value] of parsed) {
        const r = value === null
          ? await supabase.from("plant_targets").delete().eq("device_id",DEVICE_ID).eq("metric",metric)
          : await supabase.from("plant_targets").upsert(
              { device_id:DEVICE_ID, metric, target_percent:value, updated_at:new Date().toISOString() },
              { onConflict:"device_id,metric" });
        if (r.error) throw r.error;
      }
      const { data:after,error:afterErr } = await supabase.from("plant_targets")
        .select("metric,target_percent,updated_at").eq("device_id",DEVICE_ID);
      if (afterErr) throw afterErr;
      await audit("SAVE_TARGETS",null,"targets",DEVICE_ID,before,after);
      const out: Record<string, number | null> = { availability_percent:null, efficiency_percent:null };
      for (const t of after ?? []) out[t.metric === "availability" ? "availability_percent" : "efficiency_percent"] = Number(t.target_percent);
      return json(req,{ok:true,kind:"targets_saved",targets:out});
    }

    if (body.kind === "save_production") {
      const date = String(body.operation_date ?? "");
      const mix = String(body.mix_name ?? "").trim().slice(0,120);
      const volume = Number(body.volume_m3);
      const trucks = body.trucks_count==null || body.trucks_count==="" ? null : Number(body.trucks_count);
      const loads = body.loads_count==null || body.loads_count==="" ? null : Number(body.loads_count);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !mix || !Number.isFinite(volume) || volume<0 ||
          (trucks!==null && (!Number.isInteger(trucks)||trucks<0)) ||
          (loads!==null && (!Number.isInteger(loads)||loads<0)))
        return json(req,{ok:false,error:"Dados de producao invalidos"},400);

      await supabase.from("plant_mix_catalog").upsert({
        mix_name:mix,is_primary:mix.toLowerCase()==="pavimento rígido".toLowerCase(),
        enabled:true,display_order:mix.toLowerCase()==="pavimento rígido".toLowerCase()?10:100,
        updated_at:new Date().toISOString()
      },{onConflict:"mix_name"});

      let before:any = null, saved:any = null, error:any = null;
      const common = {
        device_id:DEVICE_ID,operation_date:date,mix_name:mix,volume_m3:volume,
        trucks_count:trucks,loads_count:loads,
        note:typeof body.note==="string"?body.note.slice(0,1000):null,
        updated_at:new Date().toISOString()
      };
      if (body.id) {
        const id = Number(body.id);
        const b = await supabase.from("plant_production_records").select("*").eq("id",id).eq("device_id",DEVICE_ID).maybeSingle();
        before = b.data;
        const u = await supabase.from("plant_production_records").update(common).eq("id",id).eq("device_id",DEVICE_ID).select("*").single();
        saved=u.data; error=u.error;
      } else {
        const i = await supabase.from("plant_production_records").insert(common).select("*").single();
        saved=i.data; error=i.error;
      }
      if (error) throw error;
      await audit("SAVE_PRODUCTION",date,"production",String(saved.id),before,saved);
      return json(req,{ok:true,kind:"production_saved",record:saved});
    }

    if (body.kind === "delete_production") {
      const id = Number(body.id);
      if (!Number.isInteger(id) || id<=0) return json(req,{ok:false,error:"ID invalido"},400);
      const { data:before } = await supabase.from("plant_production_records").select("*").eq("id",id).eq("device_id",DEVICE_ID).maybeSingle();
      const { error } = await supabase.from("plant_production_records").delete().eq("id",id).eq("device_id",DEVICE_ID);
      if (error) throw error;
      await audit("DELETE_PRODUCTION",before?.operation_date ?? null,"production",String(id),before,null);
      return json(req,{ok:true,kind:"production_deleted"});
    }

    if (body.kind === "save_mixer_outage") {
      const motor = Number(body.motor_id);
      const startD = String(body.start_date ?? "");
      const endD = body.end_date ? String(body.end_date) : null;
      const reason = body.reason_code ? String(body.reason_code).slice(0, 60) : null;
      const note = String(body.note ?? "").trim().slice(0, 500) || null;
      const id = body.id === undefined || body.id === null || body.id === "" ? null : Number(body.id);
      if (!Number.isInteger(motor) || !/^\d{4}-\d{2}-\d{2}$/.test(startD) || (endD !== null && !/^\d{4}-\d{2}-\d{2}$/.test(endD)) ||
          (id !== null && (!Number.isInteger(id) || id <= 0)))
        return json(req,{ok:false,error:"Dados da parada do misturador invalidos"},400);
      if (endD !== null && endD < startD) return json(req,{ok:false,error:"A data final não pode ser anterior à inicial"},400);
      const known = await supabase.from("plant_mixer_config").select("motor_id").eq("device_id",DEVICE_ID).eq("motor_id",motor).maybeSingle();
      if (known.error) throw known.error;
      if (!known.data) return json(req,{ok:false,error:"Misturador desconhecido"},400);
      if (reason) {
        const r = await supabase.from("plant_management_reason_catalog").select("reason_code,category").eq("reason_code",reason).eq("enabled",true).maybeSingle();
        if (r.error) throw r.error;
        if (!r.data || r.data.category !== "unavailability")
          return json(req,{ok:false,error:"Use um motivo de indisponibilidade"},400);
      }
      const row = { device_id:DEVICE_ID, motor_id:motor, start_date:startD, end_date:endD, reason_code:reason, note, updated_at:new Date().toISOString() };
      let before: unknown = null;
      let saved: any = null;
      if (id !== null) {
        const b = await supabase.from("plant_mixer_outages").select("*").eq("id",id).eq("device_id",DEVICE_ID).maybeSingle();
        if (b.error) throw b.error;
        if (!b.data) return json(req,{ok:false,error:"Registro não encontrado"},404);
        before = b.data;
        const u = await supabase.from("plant_mixer_outages").update(row).eq("id",id).eq("device_id",DEVICE_ID).select().single();
        if (u.error) throw u.error;
        saved = u.data;
      } else {
        const i = await supabase.from("plant_mixer_outages").insert(row).select().single();
        if (i.error) throw i.error;
        saved = i.data;
      }
      await audit("SAVE_MIXER_OUTAGE",startD,"mixer_outage",String(saved.id),before,saved);
      return json(req,{ok:true,kind:"mixer_outage_saved",record:saved});
    }

    if (body.kind === "delete_mixer_outage") {
      const id = Number(body.id);
      if (!Number.isInteger(id) || id <= 0) return json(req,{ok:false,error:"ID invalido"},400);
      const b = await supabase.from("plant_mixer_outages").select("*").eq("id",id).eq("device_id",DEVICE_ID).maybeSingle();
      if (b.error) throw b.error;
      const d = await supabase.from("plant_mixer_outages").delete().eq("id",id).eq("device_id",DEVICE_ID);
      if (d.error) throw d.error;
      await audit("DELETE_MIXER_OUTAGE",b.data?.start_date ?? null,"mixer_outage",String(id),b.data,null);
      return json(req,{ok:true,kind:"mixer_outage_deleted"});
    }

    return json(req,{ok:false,error:"kind invalido"},400);
  } catch (err) {
    console.error(err);
    return json(req,{ok:false,error:"Erro interno"},500);
  }
});
