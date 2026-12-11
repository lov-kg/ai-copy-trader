"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Bot,
  CheckCircle2,
  ChevronDown,
  Clock3,
  History,
  Layers,
  Link2,
  ListOrdered,
  Lock,
  LogOut,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  Send,
  Settings2,
  Shield,
  ShieldAlert,
  Target,
  Trash2,
  Wifi,
  WifiOff,
  X,
  Zap,
} from "lucide-react";
import {
  ApiError,
  type DashboardPayload,
  type HistoryRow,
  type OrderRow,
  type PositionRow,
  type Settings,
  type SettingsPatch,
  type SignalRow,
  type SymbolLevelsRow,
  type TradeRow,
  getDashboard,
  postReset,
  postSettings,
  postTestWebhook,
} from "@/lib/api";
import { clearConfig, loadConfig, saveConfig } from "@/lib/storage";

type Conn = "disconnected" | "connecting" | "connected" | "error";

const POLL_MS = 5000;

const DEFAULT_SETTINGS: Settings = {
  is_paused: false,
  risk_mode: "FIXED",
  fixed_lot: 0.01,
  risk_percent: 1,
  max_open_trades: 5,
  ai_filter_enabled: true,
  min_rr_ratio: 1.5,
  allowed_symbols: ["XAUUSD", "EURUSD", "GBPUSD", "USDJPY", "BTCUSD"],
  symbol_suffix: "",
  updated_at: "",
};

function fmtTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

function fmtNum(n: number | null | undefined, digits = 2): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  return Number(n).toLocaleString(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits: digits,
  });
}

function fmtSigned(n: number | null | undefined, digits = 5): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  const abs = fmtNum(Math.abs(n), digits);
  if (n > 0) return `+${abs}`;
  if (n < 0) return `-${abs}`;
  return abs;
}

/**
 * D1 stores timestamps as naive UTC ("YYYY-MM-DD HH:MM:SS"), while API rows use
 * ISO with a zone. Normalise both so freshness/age maths is correct everywhere.
 */
function parseDbTime(v: string | null | undefined): number | null {
  if (!v) return null;
  const s = v.trim();
  if (!s) return null;
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)
    ? `${s.replace(" ", "T")}Z`
    : s;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? null : t;
}

function fmtAge(ms: number | null, nowMs: number): string {
  if (ms === null) return "—";
  const sec = Math.max(0, Math.round((nowMs - ms) / 1000));
  if (sec < 5) return "just now";
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ${min % 60}m ago`;
  const day = Math.floor(hr / 24);
  return `${day}d ago`;
}

function fmtMinutes(sec: number | null): string {
  if (sec === null) return "—";
  if (sec < 60) return `${Math.max(0, Math.round(sec))}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h ${min % 60}m`;
}

function relationLabel(distance: number | null): string {
  if (distance === null) return "no live price";
  if (Math.abs(distance) < 1e-9) return "at pivot";
  return distance > 0 ? "above pivot" : "below pivot";
}

/** A symbol's telemetry older than this is flagged STALE. */
const STALE_AFTER_SEC = 180;
/** Bridge considered offline when no telemetry arrived within this window. */
const OFFLINE_AFTER_SEC = 900;

function badgeClass(kind: string): string {
  const k = kind.toUpperCase();
  if (
    k === "APPROVED" ||
    k === "OPEN" ||
    k === "OK" ||
    k === "CONNECTED" ||
    k === "ACTIVE" ||
    k === "LIVE" ||
    k === "BUY"
  )
    return "bg-emerald-500/15 text-emerald-300 border-emerald-500/30";
  if (k === "REJECTED" || k === "ERROR" || k === "FAILED" || k === "OFFLINE" || k === "SELL")
    return "bg-rose-500/15 text-rose-300 border-rose-500/30";
  if (k === "PENDING" || k === "SKIPPED" || k === "PAUSED" || k === "WAITING" || k === "STALE")
    return "bg-amber-500/15 text-amber-300 border-amber-500/30";
  if (k === "CLOSED" || k === "WATCHING" || k === "IDLE")
    return "bg-slate-500/15 text-slate-300 border-slate-500/30";
  return "bg-sky-500/15 text-sky-300 border-sky-500/30";
}

function Badge({ value }: { value: string }) {
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide ${badgeClass(
        value,
      )}`}
    >
      {value}
    </span>
  );
}

type BridgeState = "live" | "stale" | "offline" | "none";

type OpsState = "active" | "waiting" | "stale" | "watching" | "idle";

/** Merged per-symbol view of levels, positions, orders and recent signals. */
interface SymbolOps {
  symbol: string;
  state: OpsState;
  bias: "BUY" | "SELL" | null;
  biasSource: string;
  price: number | null;
  pivot: number | null;
  distance: number | null;
  lots: number | null;
  updatedAt: string | null;
  note: string;
}

/**
 * Derive signal bias + execution state for every symbol the terminal reported.
 * Bias priority: open position -> pending trade -> latest signal -> price vs PP.
 */
function buildSymbolOps(
  levels: SymbolLevelsRow[],
  positions: PositionRow[],
  orders: OrderRow[],
  trades: TradeRow[],
  nowMs: number,
): SymbolOps[] {
  const symbols = new Set<string>();
  levels.forEach((r) => symbols.add(r.symbol));
  positions.forEach((r) => symbols.add(r.symbol));
  orders.forEach((r) => symbols.add(r.symbol));
  // Only include symbols with a live/pending signal; closed history would add noise.
  trades.forEach((r) => {
    const status = String(r.status).toUpperCase();
    if (status === "PENDING" || status === "OPEN") symbols.add(r.symbol);
  });

  const recency = (v: string | null | undefined) => parseDbTime(v) ?? 0;
  const stateOrder: Record<OpsState, number> = {
    active: 0,
    waiting: 1,
    stale: 2,
    watching: 3,
    idle: 4,
  };

  return Array.from(symbols)
    .map((symbol) => {
      const level = levels.find((r) => r.symbol === symbol) ?? null;
      const symPositions = positions.filter((r) => r.symbol === symbol);
      const symOrders = orders.filter((r) => r.symbol === symbol);
      const symTrades = trades
        .filter((r) => r.symbol === symbol)
        .sort((a, b) => recency(b.updated_at) - recency(a.updated_at));

      const pendingTrade = symTrades.find(
        (t) =>
          String(t.status).toUpperCase() === "PENDING" &&
          (t.action === "BUY" || t.action === "SELL"),
      );
      const latestTrade = symTrades.find((t) => t.action === "BUY" || t.action === "SELL");

      const price =
        symPositions.find((p) => p.price_current !== null)?.price_current ??
        symOrders.find((o) => o.price_open !== null)?.price_open ??
        latestTrade?.fill_price ??
        latestTrade?.entry_price ??
        null;
      const pivot = level?.pp ?? null;

      const posBias = symPositions.find((p) => p.action === "BUY" || p.action === "SELL");
      let bias: "BUY" | "SELL" | null = null;
      let biasSource = "no signal";
      if (posBias) {
        bias = posBias.action === "SELL" ? "SELL" : "BUY";
        biasSource = "open position";
      } else if (pendingTrade) {
        bias = pendingTrade.action === "SELL" ? "SELL" : "BUY";
        biasSource = "pending trade";
      } else if (latestTrade) {
        bias = latestTrade.action === "SELL" ? "SELL" : "BUY";
        biasSource = "latest signal";
      } else if (price !== null && pivot !== null) {
        bias = price >= pivot ? "BUY" : "SELL";
        biasSource = "price vs pivot";
      }

      // Newest telemetry timestamp touching this symbol.
      const stamp = [
        level?.updated_at,
        ...symPositions.map((r) => r.updated_at),
        ...symOrders.map((r) => r.updated_at),
        symTrades[0]?.updated_at,
      ]
        .map((v) => (v ? { v, t: recency(v) } : null))
        .filter((x): x is { v: string; t: number } => x !== null)
        .sort((a, b) => b.t - a.t)[0];
      const ageSec = stamp ? Math.max(0, (nowMs - stamp.t) / 1000) : null;

      let state: OpsState;
      if (symPositions.length > 0) state = "active";
      else if (symOrders.length > 0 || pendingTrade) state = "waiting";
      else if (ageSec !== null && ageSec > STALE_AFTER_SEC) state = "stale";
      else if (level) state = "watching";
      else state = "idle";

      const distance = price !== null && pivot !== null ? price - pivot : null;
      const lots = symPositions.reduce((sum, p) => sum + (p.lot ?? 0), 0) || null;

      let note: string;
      if (state === "active") {
        note = `${fmtNum(lots ?? 0, 2)} lot open · ${biasSource}`;
      } else if (state === "waiting") {
        note = distance !== null ? `Order armed ${relationLabel(distance)}` : "Order awaiting price";
      } else if (state === "stale") {
        note = `Telemetry ${fmtMinutes(ageSec)} old`;
      } else if (state === "watching") {
        note = distance !== null ? `Watching · ${relationLabel(distance)}` : "Levels loaded, no signal";
      } else {
        note = "No telemetry";
      }

      return {
        symbol,
        state,
        bias,
        biasSource,
        price,
        pivot,
        distance,
        lots,
        updatedAt: stamp?.v ?? level?.updated_at ?? null,
        note,
      };
    })
    .sort((a, b) => stateOrder[a.state] - stateOrder[b.state] || a.symbol.localeCompare(b.symbol));
}

function StatCard({
  title,
  value,
  sub,
  icon,
  tone = "sky",
}: {
  title: string;
  value: string;
  sub: string;
  icon: React.ReactNode;
  tone?: "sky" | "mint" | "amber" | "rose";
}) {
  const toneMap = {
    sky: "text-sky bg-sky/10 border-sky/20",
    mint: "text-emerald-300 bg-emerald-400/10 border-emerald-400/20",
    amber: "text-amber-300 bg-amber-400/10 border-amber-400/20",
    rose: "text-rose-300 bg-rose-400/10 border-rose-400/20",
  } as const;
  return (
    <div className="panel p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 sm:text-xs">{title}</p>
          <p className="mt-1.5 truncate text-2xl font-bold tracking-tight text-white sm:mt-2 sm:text-3xl">
            {value}
          </p>
          <p className="mt-1.5 text-[11px] leading-4 text-slate-400 sm:mt-2 sm:text-xs">{sub}</p>
        </div>
        <div className={`shrink-0 rounded-xl border p-2.5 sm:p-3 ${toneMap[tone]}`}>{icon}</div>
      </div>
    </div>
  );
}

function InfoTile({
  label,
  value,
  sub,
  valueClass = "text-white",
  icon,
  badge,
}: {
  label: string;
  value: string;
  sub: string;
  valueClass?: string;
  icon?: React.ReactNode;
  badge?: string;
}) {
  return (
    <div className="rounded-xl border border-line bg-[#0c1526] p-3 sm:p-4">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 sm:text-[11px]">
          {label}
        </p>
        {badge ? (
          <Badge value={badge} />
        ) : icon ? (
          <span className="text-slate-500">{icon}</span>
        ) : null}
      </div>
      <p className={`mt-1.5 truncate text-lg font-bold sm:text-xl ${valueClass}`}>{value}</p>
      <p className="mt-1 text-[11px] leading-4 text-slate-400">{sub}</p>
    </div>
  );
}

function OperationsPanel({
  conn,
  lastSync,
  nowMs,
  telemetryMs,
  bridgeState,
  settings,
  stats,
  ops,
}: {
  conn: Conn;
  lastSync: Date | null;
  nowMs: number;
  telemetryMs: number | null;
  bridgeState: BridgeState;
  settings: Settings;
  stats: DashboardPayload["stats"] | undefined;
  ops: SymbolOps[];
}) {
  const activeCount = ops.filter((o) => o.state === "active").length;
  const waitingCount = ops.filter((o) => o.state === "waiting").length;
  const staleCount = ops.filter((o) => o.state === "stale").length;

  const bridgeValue =
    bridgeState === "live"
      ? "LIVE"
      : bridgeState === "stale"
        ? "STALE"
        : bridgeState === "offline"
          ? "OFFLINE"
          : "NO DATA";
  const bridgeClass =
    bridgeState === "live"
      ? "text-emerald-300"
      : bridgeState === "stale"
        ? "text-amber-300"
        : bridgeState === "offline"
          ? "text-rose-300"
          : "text-slate-400";
  const bridgeSub =
    telemetryMs === null
      ? "No MT5 telemetry received yet"
      : `Last telemetry ${fmtAge(telemetryMs, nowMs)} · ${activeCount} active / ${waitingCount} waiting / ${staleCount} stale`;

  return (
    <section className="panel p-4 sm:p-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold text-white">
            <Wifi size={18} className="text-sky" />
            Bridge &amp; Execution Status
          </h2>
          <p className="mt-1 text-xs text-slate-400">
            Worker API health, master switch, risk envelope and per-symbol execution state.
          </p>
        </div>
        <Badge
          value={
            conn === "connected" ? "API CONNECTED" : conn === "error" ? "API ERROR" : "API CONNECTING"
          }
        />
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <InfoTile
          label="MT5 Bridge"
          value={bridgeValue}
          valueClass={bridgeClass}
          sub={bridgeSub}
          icon={<Wifi size={15} />}
        />
        <InfoTile
          label="Copy Trading"
          value={settings.is_paused ? "PAUSED" : "LIVE"}
          valueClass={settings.is_paused ? "text-rose-300" : "text-emerald-300"}
          sub={`Master switch · updated ${
            settings.updated_at ? fmtAge(parseDbTime(settings.updated_at), nowMs) : "—"
          }`}
          icon={settings.is_paused ? <PauseCircle size={15} /> : <PlayCircle size={15} />}
        />
        <InfoTile
          label="Max Open Trades"
          value={String(settings.max_open_trades ?? "—")}
          sub={`${stats?.open_trades ?? 0} open · ${stats?.pending_orders ?? 0} pending orders`}
          icon={<Layers size={15} />}
        />
        <InfoTile
          label="Symbol Suffix"
          value={settings.symbol_suffix || "(none)"}
          sub={`Allowed: ${
            settings.allowed_symbols?.length ? settings.allowed_symbols.join(", ") : "all symbols"
          }`}
          icon={<Link2 size={15} />}
        />
      </div>

      <div className="mt-5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-white">Per-symbol execution</h3>
          <p className="text-[11px] text-slate-500">
            Updated {lastSync ? fmtAge(lastSync.getTime(), nowMs) : "—"} · polls every{" "}
            {POLL_MS / 1000}s
          </p>
        </div>

        {ops.length === 0 ? (
          <div className="rounded-xl border border-dashed border-line bg-[#0c1526] p-6 text-center text-sm text-slate-500">
            No symbol telemetry yet. Connect the MT5 EA to populate levels and execution state.
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {ops.map((o) => (
              <div key={o.symbol} className="rounded-xl border border-line bg-[#0c1526] p-3 sm:p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-sm font-bold text-white">{o.symbol}</span>
                  <Badge value={o.state.toUpperCase()} />
                </div>

                <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px]">
                  {o.bias ? <Badge value={o.bias} /> : <span className="text-slate-500">No bias</span>}
                  <span className="text-slate-500">{o.biasSource}</span>
                </div>

                <dl className="mt-3 grid grid-cols-2 gap-2 text-xs">
                  <div>
                    <dt className="text-[10px] uppercase tracking-wider text-slate-500">Pivot</dt>
                    <dd className="font-semibold text-amber-200">{levelFmt(o.pivot)}</dd>
                  </div>
                  <div>
                    <dt className="text-[10px] uppercase tracking-wider text-slate-500">Price</dt>
                    <dd className="font-semibold text-slate-200">{levelFmt(o.price)}</dd>
                  </div>
                  <div>
                    <dt className="text-[10px] uppercase tracking-wider text-slate-500">
                      Pivot distance
                    </dt>
                    <dd className="font-semibold text-slate-200">
                      {o.distance === null ? "—" : fmtSigned(o.distance, 5)}
                      <span className="ml-1 text-[10px] font-normal text-slate-500">
                        {relationLabel(o.distance)}
                      </span>
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[10px] uppercase tracking-wider text-slate-500">Updated</dt>
                    <dd className="font-semibold text-slate-300">
                      {o.updatedAt ? fmtAge(parseDbTime(o.updatedAt), nowMs) : "—"}
                    </dd>
                  </div>
                </dl>

                <p className="mt-2 truncate text-[11px] text-slate-400" title={o.note}>
                  {o.note}
                </p>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function Modal({
  title,
  onClose,
  children,
  wide,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  wide?: boolean;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
      <div className={`panel w-full ${wide ? "max-w-2xl" : "max-w-lg"} max-h-[90vh] overflow-auto p-6`}>
        <div className="mb-5 flex items-center justify-between gap-4">
          <h2 className="text-lg font-semibold text-white">{title}</h2>
          <button onClick={onClose} className="rounded-lg p-2 text-slate-400 hover:bg-white/5 hover:text-white">
            <X size={18} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function parseSymbolsInput(v: string): string[] {
  return Array.from(
    new Set(
      v
        .split(/[\s,;]+/)
        .map((s) => s.trim().toUpperCase().replace(/[^A-Z0-9]/g, ""))
        .filter(Boolean),
    ),
  );
}

export default function Dashboard() {
  // Config / auth
  const [dashboardPassword, setDashboardPassword] = useState("");
  const [webhookSecret, setWebhookSecret] = useState("");
  const [unlocked, setUnlocked] = useState(false);
  const [loginError, setLoginError] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);

  // Live data
  const [conn, setConn] = useState<Conn>("disconnected");
  const [payload, setPayload] = useState<DashboardPayload | null>(null);
  const [lastSync, setLastSync] = useState<Date | null>(null);
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // UI state
  const [showUrlModal, setShowUrlModal] = useState(false);
  const [showTestModal, setShowTestModal] = useState(false);
  const [showResetModal, setShowResetModal] = useState(false);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [killBusy, setKillBusy] = useState(false);

  // Reset form
  const [resetConfirm, setResetConfirm] = useState("");
  const [resetSettings, setResetSettings] = useState(true);
  const [resetBusy, setResetBusy] = useState(false);
  const [resetError, setResetError] = useState("");

  // Settings form
  const [draft, setDraft] = useState<Settings>(DEFAULT_SETTINGS);
  const [symbolsText, setSymbolsText] = useState(DEFAULT_SETTINGS.allowed_symbols.join(", "));
  const dirtyRef = useRef(false);
  const setDirty = useCallback((v: boolean) => {
    dirtyRef.current = v;
  }, []);

  // Test signal form
  const [testText, setTestText] = useState("XAUUSD BUY NOW 2655 SL 2648 TP 2675");
  const [testBusy, setTestBusy] = useState(false);
  const [testResult, setTestResult] = useState<string>("");

  // A slow clock keeps relative "x ago" labels honest between polls.
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setClock(Date.now()), 10_000);
    return () => window.clearInterval(id);
  }, []);

  // Load saved config
  useEffect(() => {
    const cfg = loadConfig();
    setDashboardPassword(cfg.dashboardPassword);
    setWebhookSecret(cfg.webhookSecret);
    if (cfg.dashboardPassword) {
      // Attempt auto-unlock (the first fetch validates the password).
      setUnlocked(true);
    }
  }, []);

  const applyPayload = useCallback((data: DashboardPayload) => {
    setPayload(data);
    // Don't clobber in-progress edits during auto-refresh.
    if (!dirtyRef.current) {
      setDraft(data.settings);
      setSymbolsText((data.settings.allowed_symbols || []).join(", "));
    }
    setLastSync(new Date());
    setConn("connected");
  }, []);

  const refresh = useCallback(
    async (silent = false) => {
      if (!dashboardPassword) return;
      if (!silent) setConn((c) => (c === "connected" ? c : "connecting"));
      try {
        const data = await getDashboard(dashboardPassword, 50);
        applyPayload(data);
        setBanner(null);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setConn("error");
        if (!silent) setBanner({ kind: "err", text: msg });
        // Bad password: force re-lock.
        if (err instanceof ApiError && err.status === 401) {
          setUnlocked(false);
          setLoginError("Dashboard password was rejected by the API.");
        }
      }
    },
    [dashboardPassword, applyPayload],
  );

  // Poll when unlocked
  useEffect(() => {
    if (!unlocked || !dashboardPassword) return;
    void refresh(false);
    const id = window.setInterval(() => void refresh(true), POLL_MS);
    return () => window.clearInterval(id);
  }, [unlocked, dashboardPassword, refresh]);

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError("");
    if (!dashboardPassword) {
      setLoginError("Enter the dashboard password.");
      return;
    }
    setLoginBusy(true);
    try {
      const data = await getDashboard(dashboardPassword, 50);
      saveConfig({ dashboardPassword });
      applyPayload(data);
      setUnlocked(true);
      setBanner({ kind: "ok", text: "Connected to the API." });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setLoginError(msg);
      setConn("error");
    } finally {
      setLoginBusy(false);
    }
  };

  const handleLogout = () => {
    clearConfig();
    setUnlocked(false);
    setPayload(null);
    setConn("disconnected");
    setDashboardPassword("");
    setWebhookSecret("");
    setBanner(null);
  };

  const saveSecrets = () => {
    saveConfig({ webhookSecret });
    setShowUrlModal(false);
    setBanner({ kind: "ok", text: "Secrets saved." });
  };

  const patchSettings = async (patch: SettingsPatch, okText: string) => {
    setSettingsBusy(true);
    try {
      const res = await postSettings(dashboardPassword, patch);
      setPayload((p) => (p ? { ...p, settings: res.settings } : p));
      setDraft(res.settings);
      setSymbolsText((res.settings.allowed_symbols || []).join(", "));
      setDirty(false);
      setBanner({ kind: "ok", text: okText });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setBanner({ kind: "err", text: msg });
    } finally {
      setSettingsBusy(false);
    }
  };

  const toggleKillSwitch = async () => {
    if (!payload) return;
    setKillBusy(true);
    try {
      await patchSettings(
        { is_paused: !payload.settings.is_paused },
        !payload.settings.is_paused ? "Master copy-trading PAUSED." : "Master copy-trading RESUMED.",
      );
    } finally {
      setKillBusy(false);
    }
  };

  const submitSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    const symbols = parseSymbolsInput(symbolsText);
    await patchSettings(
      {
        risk_mode: draft.risk_mode,
        fixed_lot: Number(draft.fixed_lot),
        risk_percent: Number(draft.risk_percent),
        min_rr_ratio: Number(draft.min_rr_ratio),
        max_open_trades: Number(draft.max_open_trades),
        symbol_suffix: draft.symbol_suffix || "",
        allowed_symbols: symbols,
        ai_filter_enabled: draft.ai_filter_enabled,
      },
      "Settings saved.",
    );
  };

  const runTestSignal = async (e: React.FormEvent) => {
    e.preventDefault();
    setTestResult("");
    if (!webhookSecret) {
      setTestResult("Enter the WEBHOOK_SECRET (this is different from the dashboard password).");
      return;
    }
    if (!testText.trim()) {
      setTestResult("Paste a signal first.");
      return;
    }
    setTestBusy(true);
    try {
      saveConfig({ webhookSecret });
      const res = await postTestWebhook(webhookSecret, testText.trim());
      setTestResult(JSON.stringify(res, null, 2));
      // Refresh dashboard so the new signal/trade appears.
      void refresh(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const body = err instanceof ApiError ? err.body : null;
      setTestResult(
        body ? `${msg}\n\n${JSON.stringify(body, null, 2)}` : msg,
      );
    } finally {
      setTestBusy(false);
    }
  };

  const openResetModal = () => {
    setResetConfirm("");
    setResetError("");
    setResetSettings(true);
    setShowResetModal(true);
  };

  const runReset = async (e: React.FormEvent) => {
    e.preventDefault();
    setResetError("");
    if (resetConfirm.trim().toUpperCase() !== "RESET") {
      setResetError("Type RESET to confirm.");
      return;
    }
    setResetBusy(true);
    try {
      await postReset(dashboardPassword, resetSettings);
      // Wipe local secrets/cached state and hard-reload so the page really is
      // blank: fresh login screen, empty feed, default settings.
      clearConfig();
      window.location.reload();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setResetError(msg);
      setResetBusy(false);
    }
  };

  const stats = payload?.stats;
  const settings = payload?.settings || DEFAULT_SETTINGS;
  const approvalRate = useMemo(() => {
    if (!stats) return "—";
    const total = (stats.approved_signals || 0) + (stats.rejected_signals || 0);
    if (total === 0) return "—";
    return `${((stats.approved_signals / total) * 100).toFixed(1)}%`;
  }, [stats]);

  const totalCopiedTrades = useMemo(() => {
    if (!stats) return "—";
    // "Copied/executed" trades = open + closed winners/losers + pending orders.
    const n = (stats.open_trades || 0) + (stats.winning_trades || 0) + (stats.losing_trades || 0) + (stats.pending_orders || 0);
    return String(n);
  }, [stats]);

  const riskLabel =
    settings.risk_mode === "FIXED"
      ? `FIXED · ${fmtNum(settings.fixed_lot, 2)} lot`
      : `PERCENT · ${fmtNum(settings.risk_percent, 2)}%`;

  // Per-symbol execution state merges telemetry, positions, orders and trades.
  const ops = useMemo(
    () =>
      buildSymbolOps(
        payload?.levels || [],
        payload?.positions || [],
        payload?.orders || [],
        payload?.trades || [],
        clock,
      ),
    [payload, clock],
  );

  // Newest telemetry timestamp across everything the MT5 bridge reported.
  const telemetryMs = useMemo(() => {
    let newest: number | null = null;
    const consider = (v: string | null | undefined) => {
      const t = parseDbTime(v);
      if (t !== null && (newest === null || t > newest)) newest = t;
    };
    (payload?.levels || []).forEach((r) => consider(r.updated_at));
    (payload?.positions || []).forEach((r) => consider(r.updated_at));
    (payload?.orders || []).forEach((r) => consider(r.updated_at));
    (payload?.history || []).forEach((r) => consider(r.updated_at));
    return newest;
  }, [payload]);

  const bridgeAgeSec =
    telemetryMs === null ? null : Math.max(0, (clock - telemetryMs) / 1000);
  const bridgeState: BridgeState =
    bridgeAgeSec === null
      ? "none"
      : bridgeAgeSec <= STALE_AFTER_SEC
        ? "live"
        : bridgeAgeSec <= OFFLINE_AFTER_SEC
          ? "stale"
          : "offline";

  // ---------- Login screen ----------
  if (!unlocked) {
    return (
      <div className="min-h-screen px-4 py-10">
        <div className="mx-auto flex min-h-[80vh] max-w-lg items-center">
          <div className="panel w-full p-8">
            <div className="mb-6 flex items-center gap-3">
              <div className="rounded-xl border border-sky/30 bg-sky/10 p-3 text-sky">
                <Shield size={22} />
              </div>
              <div>
                <p className="text-xs font-semibold uppercase tracking-[0.2em] text-slate-400">AI Copy-Trader</p>
                <h1 className="text-2xl font-bold text-white">Dashboard Access</h1>
              </div>
            </div>
            <p className="mb-6 text-sm leading-6 text-slate-400">
              Enter the dashboard password. It is checked by this Pages project&apos;s own
              <code className="mx-1 text-slate-300">/api/dashboard</code>
              function and stored locally in this browser.
            </p>
            <form onSubmit={handleUnlock} className="space-y-4">
              <div>
                <label className="label">Dashboard Password</label>
                <input
                  className="input"
                  type="password"
                  placeholder="DASHBOARD_PASSWORD"
                  value={dashboardPassword}
                  onChange={(e) => setDashboardPassword(e.target.value)}
                />
              </div>
              {loginError && (
                <div className="rounded-lg border border-rose/30 bg-rose/10 px-3 py-2 text-sm text-rose-200">
                  {loginError}
                </div>
              )}
              <button type="submit" className="btn-primary w-full" disabled={loginBusy}>
                <Lock size={16} />
                {loginBusy ? "Connecting…" : "Unlock Dashboard"}
              </button>
            </form>
            <p className="mt-5 text-xs text-slate-500">
              Full-stack Cloudflare Pages deployment: static UI plus Pages Functions and D1. Nothing else to configure.
            </p>
          </div>
        </div>
      </div>
    );
  }

  // ---------- Main dashboard ----------
  return (
    <div className="min-h-screen">
      {/* Header */}
      <header className="sticky top-0 z-30 border-b border-line/80 bg-[#0b1220]/80 backdrop-blur">
        <div className="mx-auto flex max-w-[1600px] flex-col gap-4 px-4 py-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex items-center gap-3">
            <div className="rounded-xl border border-sky/30 bg-sky/10 p-2.5 text-sky">
              <Zap size={20} />
            </div>
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-[0.22em] text-slate-400">
                Cloudflare Pages · D1 · Gemini
              </p>
              <h1 className="text-xl font-bold text-white sm:text-2xl">AI Copy-Trader Dashboard</h1>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 sm:justify-end">
            {/* Connection badge */}
            <div
              className={`inline-flex items-center gap-2 rounded-full border px-3 py-2 text-xs font-semibold ${
                conn === "connected"
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                  : conn === "error"
                    ? "border-rose-500/30 bg-rose-500/10 text-rose-300"
                    : "border-amber-500/30 bg-amber-500/10 text-amber-300"
              }`}
            >
              {conn === "connected" ? <Wifi size={14} /> : conn === "error" ? <WifiOff size={14} /> : <Activity size={14} />}
              {conn === "connected" ? "Connected" : conn === "error" ? "Connection error" : conn === "connecting" ? "Connecting…" : "Disconnected"}
            </div>

            <button className="btn-muted" onClick={() => setShowUrlModal(true)} title="Webhook secret">
              <Link2 size={15} />
              <span className="hidden sm:inline">Secrets</span>
            </button>

            <button className="btn-muted" onClick={() => void refresh(false)} title="Refresh now">
              <RefreshCw size={15} />
              <span className="hidden sm:inline">Refresh</span>
            </button>

            <button
              className="btn-danger"
              onClick={openResetModal}
              title="Erase all signals, trades and reset settings"
            >
              <Trash2 size={15} />
              <span>Wipe</span>
            </button>

            <button className="btn-muted" onClick={handleLogout} title="Lock dashboard">
              <LogOut size={15} />
              <span className="hidden sm:inline">Lock</span>
            </button>

            {/* Kill switch */}
            <button
              onClick={() => void toggleKillSwitch()}
              disabled={killBusy || !payload}
              className={`inline-flex w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-extrabold tracking-wide transition border sm:w-auto ${
                settings.is_paused
                  ? "bg-rose-500/15 text-rose-200 border-rose-500/40 hover:bg-rose-500/25"
                  : "bg-emerald-500/15 text-emerald-200 border-emerald-500/40 hover:bg-emerald-500/25"
              } disabled:opacity-50`}
              title="Master kill switch (updates is_paused)"
            >
              {settings.is_paused ? <PauseCircle size={18} /> : <PlayCircle size={18} />}
              <span className="hidden sm:inline">
                {settings.is_paused ? "MASTER COPY-TRADING: PAUSED" : "MASTER COPY-TRADING: ON"}
              </span>
              <span className="sm:hidden">
                {settings.is_paused ? "COPY-TRADING PAUSED" : "COPY-TRADING LIVE"}
              </span>
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1600px] space-y-6 px-4 py-6">
        {banner && (
          <div
            className={`rounded-xl border px-4 py-3 text-sm ${
              banner.kind === "ok"
                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200"
                : "border-rose-500/30 bg-rose-500/10 text-rose-200"
            }`}
          >
            {banner.text}
          </div>
        )}

        {/* Stats */}
        <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <StatCard
            title="Total Copied Trades"
            value={totalCopiedTrades}
            sub="Open + pending + closed (from worker stats)"
            icon={<Activity size={22} />}
            tone="sky"
          />
          <StatCard
            title="AI Approval Rate"
            value={approvalRate}
            sub={`${stats?.approved_signals ?? 0} approved / ${(stats?.approved_signals ?? 0) + (stats?.rejected_signals ?? 0)} decided`}
            icon={<Bot size={22} />}
            tone="mint"
          />
          <StatCard
            title="Active Open Trades"
            value={String(stats?.open_trades ?? "—")}
            sub={`Pending queue: ${stats?.pending_orders ?? 0} · commands: ${stats?.pending_commands ?? 0}`}
            icon={<Clock3 size={22} />}
            tone="amber"
          />
          <StatCard
            title="Current Risk Setting"
            value={settings.risk_mode}
            sub={riskLabel}
            icon={<ShieldAlert size={22} />}
            tone="rose"
          />
        </section>

        <OperationsPanel
          conn={conn}
          lastSync={lastSync}
          nowMs={clock}
          telemetryMs={telemetryMs}
          bridgeState={bridgeState}
          settings={settings}
          stats={stats}
          ops={ops}
        />

        <TerminalStatePanel
          levels={payload?.levels || []}
          positions={payload?.positions || []}
          orders={payload?.orders || []}
          history={payload?.history || []}
          ops={ops}
          nowMs={clock}
        />

        <div className="grid gap-6 xl:grid-cols-[420px_minmax(0,1fr)]">
          {/* Settings panel */}
          <section className="panel p-6">
            <div className="mb-5 flex items-center justify-between gap-3">
              <div>
                <h2 className="flex items-center gap-2 text-lg font-semibold text-white">
                  <Settings2 size={18} className="text-sky" />
                  Risk &amp; AI Configuration
                </h2>
                <p className="mt-1 text-xs text-slate-400">Updates the live settings in D1 immediately.</p>
              </div>
              <span className="text-[11px] text-slate-500">
                {settings.updated_at ? `Updated ${fmtTime(settings.updated_at)}` : ""}
              </span>
            </div>

            <form onSubmit={submitSettings} className="space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="label">Risk Mode</label>
                  <div className="relative">
                    <select
                      className="input appearance-none pr-9"
                      value={draft.risk_mode}
                      onChange={(e) => {
                        setDirty(true);
                        setDraft({ ...draft, risk_mode: e.target.value as "FIXED" | "PERCENT" });
                      }}
                    >
                      <option value="FIXED">FIXED</option>
                      <option value="PERCENT">PERCENT</option>
                    </select>
                    <ChevronDown size={16} className="pointer-events-none absolute right-3 top-3.5 text-slate-400" />
                  </div>
                </div>
                <div>
                  <label className="label">AI Filter</label>
                  <button
                    type="button"
                    onClick={() => {
                      setDirty(true);
                      setDraft({ ...draft, ai_filter_enabled: !draft.ai_filter_enabled });
                    }}
                    className={`flex w-full items-center justify-between rounded-lg border px-3 py-2.5 text-sm font-semibold transition ${
                      draft.ai_filter_enabled
                        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200"
                        : "border-line bg-[#0c1526] text-slate-300"
                    }`}
                  >
                    <span>{draft.ai_filter_enabled ? "ENABLED" : "DISABLED"}</span>
                    <span className={`h-2.5 w-2.5 rounded-full ${draft.ai_filter_enabled ? "bg-emerald-400" : "bg-slate-500"}`} />
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="label">Fixed Lot Size</label>
                  <input
                    className="input"
                    type="number"
                    step="0.01"
                    min="0.01"
                    max="100"
                    value={draft.fixed_lot}
                    onChange={(e) => { setDirty(true); setDraft({ ...draft, fixed_lot: Number(e.target.value) }); }}
                  />
                </div>
                <div>
                  <label className="label">Risk % (equity)</label>
                  <input
                    className="input"
                    type="number"
                    step="0.1"
                    min="0.1"
                    max="10"
                    value={draft.risk_percent}
                    onChange={(e) => { setDirty(true); setDraft({ ...draft, risk_percent: Number(e.target.value) }); }}
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="label">Min Risk : Reward</label>
                  <input
                    className="input"
                    type="number"
                    step="0.1"
                    min="0"
                    max="20"
                    value={draft.min_rr_ratio}
                    onChange={(e) => { setDirty(true); setDraft({ ...draft, min_rr_ratio: Number(e.target.value) }); }}
                  />
                </div>
                <div>
                  <label className="label">Max Open Trades</label>
                  <input
                    className="input"
                    type="number"
                    step="1"
                    min="1"
                    max="50"
                    value={draft.max_open_trades}
                    onChange={(e) => { setDirty(true); setDraft({ ...draft, max_open_trades: Number(e.target.value) }); }}
                  />
                </div>
              </div>

              <div>
                <label className="label">Symbol Suffix</label>
                <input
                  className="input"
                  placeholder='e.g. "m" or ".pro" (leave empty for none)'
                  value={draft.symbol_suffix || ""}
                  onChange={(e) => { setDirty(true); setDraft({ ...draft, symbol_suffix: e.target.value }); }}
                />
                <p className="mt-1.5 text-[11px] text-slate-500">
                  Appended to the master symbol if missing (XAUUSD → XAUUSD{draft.symbol_suffix || "m"}).
                </p>
              </div>

              <div>
                <label className="label">Allowed Symbols</label>
                <textarea
                  className="input min-h-[88px] resize-y"
                  placeholder="XAUUSD, EURUSD, GBPUSD"
                  value={symbolsText}
                  onChange={(e) => { setDirty(true); setSymbolsText(e.target.value); }}
                />
                <p className="mt-1.5 text-[11px] text-slate-500">Comma/space separated. Master symbols only (no suffix).</p>
              </div>

              <div className="flex gap-3 pt-2">
                <button type="submit" className="btn-primary flex-1" disabled={settingsBusy}>
                  <CheckCircle2 size={16} />
                  {settingsBusy ? "Saving…" : "Save Settings"}
                </button>
                <button
                  type="button"
                  className="btn-muted"
                  onClick={() => {
                    setDraft(settings);
                    setSymbolsText((settings.allowed_symbols || []).join(", "));
                    setDirty(false);
                  }}
                >
                  Reset
                </button>
              </div>
            </form>

            <div className="mt-6 rounded-xl border border-rose-500/30 bg-rose-500/5 p-4">
              <p className="flex items-center gap-2 text-sm font-semibold text-rose-200">
                <Trash2 size={15} /> Danger zone
              </p>
              <p className="mt-1 text-[11px] leading-5 text-slate-400">
                Permanently delete every signal, trade and pending command, and optionally reset
                settings to defaults. The dashboard returns to a completely clean state.
              </p>
              <button type="button" className="btn-danger mt-3 w-full" onClick={openResetModal}>
                <Trash2 size={16} /> Reset dashboard data
              </button>
            </div>
          </section>

          {/* Feed */}
          <section className="panel min-w-0 p-6">
            <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="flex items-center gap-2 text-lg font-semibold text-white">
                  <Activity size={18} className="text-sky" />
                  Live AI Signal &amp; Trade Feed
                </h2>
                <p className="mt-1 text-xs text-slate-400">
                  Auto-refreshes every 5 seconds. Showing latest signals and their trade outcomes.
                </p>
              </div>
              <button className="btn-primary" onClick={() => setShowTestModal(true)}>
                <Send size={15} />
                Test Signal
              </button>
            </div>

            <div className="overflow-x-auto rounded-xl border border-line">
              <table className="min-w-full divide-y divide-line text-left text-sm">
                <thead className="bg-[#0d1628] text-xs uppercase tracking-wider text-slate-400">
                  <tr>
                    <th className="hidden px-4 py-3 sm:table-cell">Time</th>
                    <th className="px-4 py-3">Signal</th>
                    <th className="px-4 py-3">AI Decision</th>
                    <th className="hidden px-4 py-3 lg:table-cell">AI Reasoning</th>
                    <th className="px-4 py-3">Symbol</th>
                    <th className="hidden px-4 py-3 md:table-cell">Entry</th>
                    <th className="hidden px-4 py-3 md:table-cell">SL / TP</th>
                    <th className="px-4 py-3">Execution</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line/70">
                  {(payload?.signals || []).length === 0 && (
                    <tr>
                      <td colSpan={8} className="px-4 py-10 text-center text-slate-500">
                        No signals yet. Use <span className="text-slate-300">Test Signal</span> to send one.
                      </td>
                    </tr>
                  )}
                  {(payload?.signals || []).map((s) => (
                    <SignalRowView key={s.id} signal={s} trades={payload?.trades || []} />
                  ))}
                </tbody>
              </table>
            </div>

            <p className="mt-3 text-[11px] text-slate-500">
              Last poll: {lastSync ? fmtAge(lastSync.getTime(), clock) : "—"} · Server time:{" "}
              {payload?.server_time ? fmtTime(payload.server_time) : "—"}
            </p>
          </section>
        </div>
      </main>

      {/* Secrets modal */}
      {showUrlModal && (
        <Modal title="API Secrets" onClose={() => setShowUrlModal(false)}>
          <div className="space-y-4">
            <div className="rounded-lg border border-line bg-[#0c1526] px-3 py-2.5 text-[11px] leading-5 text-slate-400">
              The dashboard and API are deployed together on this domain. All requests go to relative
              <code className="mx-1 text-slate-300">/api/*</code> paths, so there is no URL to configure.
            </div>
            <div>
              <label className="label">Webhook Secret (for Test Signal only)</label>
              <input
                className="input"
                type="password"
                value={webhookSecret}
                onChange={(e) => setWebhookSecret(e.target.value)}
                placeholder="WEBHOOK_SECRET (stored locally)"
              />
              <p className="mt-1.5 text-[11px] text-slate-500">
                Used only by the Test Signal simulator to POST to <code>/api/webhook</code>. Not the dashboard password.
              </p>
            </div>
            <div className="flex gap-3 pt-2">
              <button className="btn-primary flex-1" onClick={saveSecrets}>Save</button>
              <button className="btn-muted" onClick={() => setShowUrlModal(false)}>Cancel</button>
            </div>
          </div>
        </Modal>
      )}

      {/* Test signal modal */}
      {showTestModal && (
        <Modal title="Test Signal Simulator" onClose={() => setShowTestModal(false)} wide>
          <form onSubmit={runTestSignal} className="space-y-4">
            <p className="text-sm text-slate-400">
              Sends a raw Telegram-style signal to <code className="text-slate-200">POST /api/webhook</code> using your{" "}
              <code className="text-slate-200">WEBHOOK_SECRET</code>. This tests the real Gemini parser + risk engine end-to-end.
            </p>
            <div>
              <label className="label">Webhook Secret</label>
              <input
                className="input"
                type="password"
                value={webhookSecret}
                onChange={(e) => setWebhookSecret(e.target.value)}
                placeholder="WEBHOOK_SECRET"
              />
            </div>
            <div>
              <label className="label">Signal Text</label>
              <textarea
                className="input min-h-[120px] font-mono text-[13px]"
                value={testText}
                onChange={(e) => setTestText(e.target.value)}
                placeholder={'XAUUSD BUY NOW\nEntry: 2655\nSL: 2648\nTP: 2675'}
              />
            </div>
            <div className="flex flex-wrap gap-2">
              {[
                "XAUUSD BUY NOW 2655 SL 2648 TP 2675",
                "EURUSD SELL 1.0840 SL 1.0865 TP 1.0790",
                "BTCUSD BUY 103500 SL 102800 TP 105200",
              ].map((sample) => (
                <button
                  key={sample}
                  type="button"
                  className="rounded-full border border-line bg-[#0c1526] px-3 py-1.5 text-[11px] text-slate-300 hover:border-sky/40 hover:text-white"
                  onClick={() => setTestText(sample)}
                >
                  {sample.slice(0, 28)}…
                </button>
              ))}
            </div>
            <div className="flex gap-3">
              <button type="submit" className="btn-primary" disabled={testBusy}>
                <Send size={15} />
                {testBusy ? "Sending…" : "Send to /api/webhook"}
              </button>
              <button type="button" className="btn-muted" onClick={() => setShowTestModal(false)}>
                Close
              </button>
            </div>
            {testResult && (
              <div>
                <label className="label">Response</label>
                <pre className="max-h-72 overflow-auto rounded-xl border border-line bg-[#0a1120] p-4 text-xs leading-5 text-slate-200">
                  {testResult}
                </pre>
              </div>
            )}
          </form>
        </Modal>
      )}

      {/* Reset modal */}
      {showResetModal && (
        <Modal title="Reset Everything" onClose={() => setShowResetModal(false)}>
          <form onSubmit={runReset} className="space-y-4">
            <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm leading-6 text-rose-100">
              <p className="flex items-center gap-2 font-semibold">
                <Trash2 size={16} /> This permanently erases the dashboard.
              </p>
              <p className="mt-1 text-rose-200/80">
                Every signal, trade and pending command in D1 will be deleted. The feed, stats and
                PnL history reset to zero. This cannot be undone.
              </p>
            </div>

            <label className="flex items-start gap-3 rounded-lg border border-line bg-[#0c1526] px-3 py-3 text-sm">
              <input
                type="checkbox"
                className="mt-1 h-4 w-4 accent-rose-500"
                checked={resetSettings}
                onChange={(e) => setResetSettings(e.target.checked)}
              />
              <span>
                <span className="font-semibold text-slate-200">Also reset settings to defaults</span>
                <span className="mt-0.5 block text-[11px] leading-5 text-slate-500">
                  Risk mode, lots, max trades, symbols and suffix return to defaults. Master
                  copy-trading is left PAUSED as a safety measure.
                </span>
              </span>
            </label>

            <div>
              <label className="label">Type RESET to confirm</label>
              <input
                className="input font-mono uppercase tracking-widest"
                value={resetConfirm}
                onChange={(e) => setResetConfirm(e.target.value)}
                placeholder="RESET"
                autoFocus
              />
            </div>

            {resetError && (
              <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">
                {resetError}
              </div>
            )}

            <div className="flex gap-3 pt-1">
              <button
                type="submit"
                className="btn-danger flex-1"
                disabled={resetBusy || resetConfirm.trim().toUpperCase() !== "RESET"}
              >
                <Trash2 size={16} />
                {resetBusy ? "Erasing…" : "Erase Everything"}
              </button>
              <button
                type="button"
                className="btn-muted"
                onClick={() => setShowResetModal(false)}
                disabled={resetBusy}
              >
                Cancel
              </button>
            </div>
          </form>
        </Modal>
      )}

      <footer className="mx-auto max-w-[1600px] px-4 pb-8 pt-2 text-xs text-slate-500">
        Cloudflare Pages (static UI + Functions + D1) · same-origin /api/* · auto-refresh {POLL_MS / 1000}s
      </footer>
    </div>
  );
}

function SignalRowView({ signal, trades }: { signal: SignalRow; trades: TradeRow[] }) {
  // Find the most relevant trade for this signal (latest).
  const trade = trades.find((t) => t.signal_id === signal.id);
  const parsed = safeParse(signal.parsed_json);
  const symbol = trade?.symbol || (typeof parsed?.symbol === "string" ? parsed.symbol : "—");
  const entry = trade?.entry_price ?? parsed?.entry ?? null;
  const sl = trade?.sl ?? parsed?.sl ?? null;
  const tp = trade?.tp ?? parsed?.tp ?? null;

  const ai =
    signal.ai_approved === 1
      ? "APPROVED"
      : signal.ai_approved === 0
        ? "REJECTED"
        : "SKIPPED";
  const exec = trade ? trade.status : signal.ai_approved === 0 ? "REJECTED" : "—";

  return (
    <tr className="align-top hover:bg-white/[0.02]">
      <td className="hidden whitespace-nowrap px-4 py-3 text-slate-300 sm:table-cell">
        <div>{fmtTime(signal.created_at)}</div>
        <div className="mt-1 text-[11px] text-slate-500">#{signal.id}</div>
      </td>
      <td className="max-w-[280px] px-4 py-3">
        <div className="line-clamp-3 text-slate-200" title={signal.raw_text || ""}>
          {signal.raw_text || "—"}
        </div>
        <div className="mt-1 text-[11px] text-slate-500">webhook</div>
      </td>
      <td className="px-4 py-3">
        <Badge value={ai} />
        {signal.confidence_score !== null && signal.confidence_score !== undefined && (
          <div className="mt-1 text-[11px] text-slate-500">conf {fmtNum(Number(signal.confidence_score), 0)}</div>
        )}
      </td>
      <td className="hidden max-w-[320px] px-4 py-3 lg:table-cell">
        <p className="line-clamp-4 text-xs leading-5 text-slate-300" title={signal.ai_reason || ""}>
          {signal.ai_reason || "—"}
        </p>
      </td>
      <td className="whitespace-nowrap px-4 py-3 font-semibold text-white">{symbol}</td>
      <td className="hidden whitespace-nowrap px-4 py-3 text-slate-200 md:table-cell">
        {fmtNum(numOrNull(entry), 5)}
      </td>
      <td className="hidden whitespace-nowrap px-4 py-3 text-slate-200 md:table-cell">
        <span className="text-rose-300">{fmtNum(numOrNull(sl), 5)}</span>
        <span className="text-slate-500"> / </span>
        <span className="text-emerald-300">{fmtNum(numOrNull(tp), 5)}</span>
      </td>
      <td className="px-4 py-3">
        <Badge value={String(exec).toUpperCase()} />
        {trade?.follower_ticket && (
          <div className="mt-1 text-[11px] text-slate-500">ticket {trade.follower_ticket}</div>
        )}
      </td>
    </tr>
  );
}

function safeParse(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------------------
// Live terminal state (pivot levels, open positions, orders, closed positions)
// ---------------------------------------------------------------------------

type TerminalTab = "levels" | "positions" | "orders" | "closed";

function sideClass(side: string | null | undefined): string {
  const s = (side || "").toUpperCase();
  if (s === "BUY") return "text-emerald-300";
  if (s === "SELL") return "text-rose-300";
  return "text-slate-300";
}

function profitClass(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(v)) return "text-slate-400";
  return v > 0 ? "text-emerald-300" : v < 0 ? "text-rose-300" : "text-slate-300";
}

function levelFmt(v: number | null | undefined): string {
  return fmtNum(v ?? null, 5);
}

function EmptyRow({ colSpan }: { colSpan: number }) {
  return (
    <tr>
      <td colSpan={colSpan} className="px-4 py-8 text-center text-slate-500">
        No data reported yet.
      </td>
    </tr>
  );
}

function TerminalStatePanel({
  levels,
  positions,
  orders,
  history,
  ops,
  nowMs,
}: {
  levels: SymbolLevelsRow[];
  positions: PositionRow[];
  orders: OrderRow[];
  history: HistoryRow[];
  ops: SymbolOps[];
  nowMs: number;
}) {
  const [tab, setTab] = useState<TerminalTab>("levels");
  const [symbol, setSymbol] = useState("ALL");

  const opBySymbol = useMemo(() => new Map(ops.map((o) => [o.symbol, o])), [ops]);

  const symbols = useMemo(() => {
    const set = new Set<string>();
    levels.forEach((r) => set.add(r.symbol));
    positions.forEach((r) => set.add(r.symbol));
    orders.forEach((r) => set.add(r.symbol));
    history.forEach((r) => set.add(r.symbol));
    return Array.from(set).sort();
  }, [levels, positions, orders, history]);

  const match = useCallback(
    <T extends { symbol: string }>(rows: T[]): T[] =>
      symbol === "ALL" ? rows : rows.filter((r) => r.symbol === symbol),
    [symbol],
  );

  const viewLevels = match(levels);
  const viewPositions = match(positions);
  const viewOrders = match(orders);
  const viewHistory = match(history);

  const tabs: Array<{ id: TerminalTab; label: string; count: number; icon: React.ReactNode }> = [
    { id: "levels", label: "Levels", count: viewLevels.length, icon: <Layers size={15} /> },
    { id: "positions", label: "Open Positions", count: viewPositions.length, icon: <Target size={15} /> },
    { id: "orders", label: "Orders", count: viewOrders.length, icon: <ListOrdered size={15} /> },
    { id: "closed", label: "Closed Positions", count: viewHistory.length, icon: <History size={15} /> },
  ];

  return (
    <section className="panel p-4 sm:p-6">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold text-white">
            <Layers size={18} className="text-sky" />
            Live Terminal State
          </h2>
          <p className="mt-1 text-xs text-slate-400">
            Pivot levels, open positions, pending orders and recent closed deals reported by the MT5 EA.
          </p>
        </div>
        <div className="w-full sm:w-auto sm:max-w-[220px]">
          <select className="input" value={symbol} onChange={(e) => setSymbol(e.target.value)}>
            <option value="ALL">All symbols</option>
            {symbols.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="mb-4 flex flex-wrap gap-2">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTab(t.id)}
            className={`inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-semibold transition ${
              tab === t.id
                ? "border-sky/40 bg-sky/15 text-white"
                : "border-line bg-[#0c1526] text-slate-300 hover:border-sky/30 hover:text-white"
            }`}
          >
            {t.icon}
            {t.label}
            <span
              className={`rounded-full px-1.5 py-0.5 text-[10px] ${
                tab === t.id ? "bg-white/15 text-white" : "bg-white/5 text-slate-400"
              }`}
            >
              {t.count}
            </span>
          </button>
        ))}
      </div>

      {tab === "levels" && (
        <>
          {/* Mobile / small-screen cards: keep PP and key targets scannable. */}
          <div className="space-y-2 md:hidden">
            {viewLevels.length === 0 && (
              <div className="rounded-xl border border-dashed border-line bg-[#0c1526] p-6 text-center text-sm text-slate-500">
                No data reported yet.
              </div>
            )}
            {viewLevels.map((r) => {
              const op = opBySymbol.get(r.symbol);
              return (
                <div key={r.symbol} className="rounded-xl border border-line bg-[#0c1526] p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-bold text-white">{r.symbol}</span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {op?.bias && <Badge value={op.bias} />}
                      <Badge value={(op?.state ?? "idle").toUpperCase()} />
                    </div>
                  </div>

                  <div className="mt-3 grid grid-cols-3 gap-2 text-center">
                    <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/5 px-2 py-1.5">
                      <p className="text-[10px] uppercase tracking-wider text-emerald-300/80">S1</p>
                      <p className="truncate text-sm font-semibold text-emerald-200">{levelFmt(r.s1)}</p>
                    </div>
                    <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2 py-1.5">
                      <p className="text-[10px] uppercase tracking-wider text-amber-300/80">PP</p>
                      <p className="truncate text-sm font-bold text-amber-200">{levelFmt(r.pp)}</p>
                    </div>
                    <div className="rounded-lg border border-sky-500/20 bg-sky-500/5 px-2 py-1.5">
                      <p className="text-[10px] uppercase tracking-wider text-sky-300/80">R1</p>
                      <p className="truncate text-sm font-semibold text-sky-200">{levelFmt(r.r1)}</p>
                    </div>
                  </div>

                  <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] text-slate-500">
                    <span>
                      <span className="text-slate-400">Bias</span> {op?.bias ?? "—"}
                      {op?.distance !== null && op?.distance !== undefined && (
                        <>
                          <span className="text-slate-600"> · </span>
                          <span className="text-slate-400">{fmtSigned(op.distance, 5)}</span>{" "}
                          {relationLabel(op.distance)}
                        </>
                      )}
                    </span>
                    <span className="whitespace-nowrap">
                      Updated {fmtAge(parseDbTime(r.updated_at), nowMs)}
                    </span>
                  </div>

                  <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-slate-600">
                    <span>R2 {levelFmt(r.r2)}</span>
                    <span>R3 {levelFmt(r.r3)}</span>
                    <span>S2 {levelFmt(r.s2)}</span>
                    <span>S3 {levelFmt(r.s3)}</span>
                    <span>TF {r.pivot_timeframe || "—"}</span>
                    <span>Buf {levelFmt(r.buffer)}</span>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Tablet / desktop table: secondary levels collapse as width shrinks. */}
          <div className="hidden overflow-x-auto rounded-xl border border-line md:block">
            <table className="min-w-full divide-y divide-line text-left text-sm">
              <thead className="bg-[#0d1628] text-xs uppercase tracking-wider text-slate-400">
                <tr>
                  <th className="px-4 py-3">Symbol</th>
                  <th className="hidden px-4 py-3 2xl:table-cell">TF</th>
                  <th className="hidden px-4 py-3 text-sky-300 xl:table-cell">R3</th>
                  <th className="hidden px-4 py-3 text-sky-300 lg:table-cell">R2</th>
                  <th className="px-4 py-3 text-sky-300">R1</th>
                  <th className="px-4 py-3 text-amber-300">PP</th>
                  <th className="px-4 py-3 text-emerald-300">S1</th>
                  <th className="hidden px-4 py-3 text-emerald-300 lg:table-cell">S2</th>
                  <th className="hidden px-4 py-3 text-emerald-300 xl:table-cell">S3</th>
                  <th className="hidden px-4 py-3 2xl:table-cell">Buffer</th>
                  <th className="px-4 py-3">Bias</th>
                  <th className="px-4 py-3">State</th>
                  <th className="hidden px-4 py-3 sm:table-cell">Updated</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line/70">
                {viewLevels.length === 0 && <EmptyRow colSpan={13} />}
                {viewLevels.map((r) => {
                  const op = opBySymbol.get(r.symbol);
                  return (
                    <tr key={r.symbol} className="hover:bg-white/[0.02]">
                      <td className="whitespace-nowrap px-4 py-3 font-semibold text-white">{r.symbol}</td>
                      <td className="hidden whitespace-nowrap px-4 py-3 text-slate-300 2xl:table-cell">
                        {r.pivot_timeframe || "—"}
                      </td>
                      <td className="hidden whitespace-nowrap px-4 py-3 text-sky-200 xl:table-cell">
                        {levelFmt(r.r3)}
                      </td>
                      <td className="hidden whitespace-nowrap px-4 py-3 text-sky-200 lg:table-cell">
                        {levelFmt(r.r2)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-sky-200">{levelFmt(r.r1)}</td>
                      <td className="whitespace-nowrap px-4 py-3 font-bold text-amber-200">{levelFmt(r.pp)}</td>
                      <td className="whitespace-nowrap px-4 py-3 text-emerald-200">{levelFmt(r.s1)}</td>
                      <td className="hidden whitespace-nowrap px-4 py-3 text-emerald-200 lg:table-cell">
                        {levelFmt(r.s2)}
                      </td>
                      <td className="hidden whitespace-nowrap px-4 py-3 text-emerald-200 xl:table-cell">
                        {levelFmt(r.s3)}
                      </td>
                      <td className="hidden whitespace-nowrap px-4 py-3 text-slate-200 2xl:table-cell">
                        {levelFmt(r.buffer)}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-col gap-1">
                          {op?.bias ? (
                            <Badge value={op.bias} />
                          ) : (
                            <span className="text-slate-500">—</span>
                          )}
                          {op?.distance !== null && op?.distance !== undefined && (
                            <span className="whitespace-nowrap text-[10px] text-slate-500">
                              {fmtSigned(op.distance, 5)} {relationLabel(op.distance)}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <Badge value={(op?.state ?? "idle").toUpperCase()} />
                      </td>
                      <td className="hidden whitespace-nowrap px-4 py-3 text-[11px] text-slate-500 sm:table-cell">
                        {fmtAge(parseDbTime(r.updated_at), nowMs)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab !== "levels" && (
        <div className="overflow-x-auto rounded-xl border border-line">
          {tab === "positions" && (
          <table className="min-w-full divide-y divide-line text-left text-sm">
            <thead className="bg-[#0d1628] text-xs uppercase tracking-wider text-slate-400">
              <tr>
                <th className="hidden px-4 py-3 xl:table-cell">Ticket</th>
                <th className="px-4 py-3">Symbol</th>
                <th className="px-4 py-3">Side</th>
                <th className="px-4 py-3">Lot</th>
                <th className="px-4 py-3">Entry</th>
                <th className="hidden px-4 py-3 lg:table-cell">SL</th>
                <th className="hidden px-4 py-3 lg:table-cell">TP</th>
                <th className="px-4 py-3">Current</th>
                <th className="px-4 py-3">P/L</th>
                <th className="hidden px-4 py-3 sm:table-cell">Opened</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line/70">
              {viewPositions.length === 0 && <EmptyRow colSpan={10} />}
              {viewPositions.map((r) => (
                <tr key={r.ticket} className="hover:bg-white/[0.02]">
                  <td className="hidden whitespace-nowrap px-4 py-3 text-slate-300 xl:table-cell">
                    <div>{r.ticket}</div>
                    {r.master_ticket && (
                      <div className="mt-1 text-[11px] text-slate-500">master {r.master_ticket}</div>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 font-semibold text-white">{r.symbol}</td>
                  <td className={`whitespace-nowrap px-4 py-3 font-bold ${sideClass(r.action)}`}>
                    {r.action || "—"}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-slate-200">{fmtNum(r.lot, 2)}</td>
                  <td className="whitespace-nowrap px-4 py-3 text-slate-200">{levelFmt(r.entry)}</td>
                  <td className="hidden whitespace-nowrap px-4 py-3 text-rose-300 lg:table-cell">
                    {levelFmt(r.sl)}
                  </td>
                  <td className="hidden whitespace-nowrap px-4 py-3 text-emerald-300 lg:table-cell">
                    {levelFmt(r.tp)}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-slate-200">{levelFmt(r.price_current)}</td>
                  <td className={`whitespace-nowrap px-4 py-3 font-semibold ${profitClass(r.profit)}`}>
                    {fmtNum(r.profit, 2)}
                  </td>
                  <td className="hidden whitespace-nowrap px-4 py-3 text-[11px] text-slate-500 sm:table-cell">
                    {fmtTime(r.opened_at)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {tab === "orders" && (
          <table className="min-w-full divide-y divide-line text-left text-sm">
            <thead className="bg-[#0d1628] text-xs uppercase tracking-wider text-slate-400">
              <tr>
                <th className="hidden px-4 py-3 xl:table-cell">Ticket</th>
                <th className="px-4 py-3">Symbol</th>
                <th className="px-4 py-3">Type</th>
                <th className="hidden px-4 py-3 md:table-cell">Lot</th>
                <th className="px-4 py-3">Price</th>
                <th className="hidden px-4 py-3 lg:table-cell">SL</th>
                <th className="hidden px-4 py-3 lg:table-cell">TP</th>
                <th className="hidden px-4 py-3 sm:table-cell">Placed</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line/70">
              {viewOrders.length === 0 && <EmptyRow colSpan={8} />}
              {viewOrders.map((r) => (
                <tr key={r.ticket} className="hover:bg-white/[0.02]">
                  <td className="hidden whitespace-nowrap px-4 py-3 text-slate-300 xl:table-cell">
                    {r.ticket}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 font-semibold text-white">{r.symbol}</td>
                  <td className="whitespace-nowrap px-4 py-3">
                    <Badge value={r.type || "ORDER"} />
                  </td>
                  <td className="hidden whitespace-nowrap px-4 py-3 text-slate-200 md:table-cell">
                    {fmtNum(r.lot, 2)}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-slate-200">{levelFmt(r.price_open)}</td>
                  <td className="hidden whitespace-nowrap px-4 py-3 text-rose-300 lg:table-cell">
                    {levelFmt(r.sl)}
                  </td>
                  <td className="hidden whitespace-nowrap px-4 py-3 text-emerald-300 lg:table-cell">
                    {levelFmt(r.tp)}
                  </td>
                  <td className="hidden whitespace-nowrap px-4 py-3 text-[11px] text-slate-500 sm:table-cell">
                    {fmtTime(r.placed_at)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {tab === "closed" && (
          <table className="min-w-full divide-y divide-line text-left text-sm">
            <thead className="bg-[#0d1628] text-xs uppercase tracking-wider text-slate-400">
              <tr>
                <th className="hidden px-4 py-3 lg:table-cell">Deal</th>
                <th className="px-4 py-3">Symbol</th>
                <th className="px-4 py-3">Side</th>
                <th className="hidden px-4 py-3 md:table-cell">Lot</th>
                <th className="hidden px-4 py-3 md:table-cell">Price</th>
                <th className="px-4 py-3">Net P/L</th>
                <th className="hidden px-4 py-3 sm:table-cell">Closed</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line/70">
              {viewHistory.length === 0 && <EmptyRow colSpan={7} />}
              {viewHistory.map((r) => {
                const net = (r.profit ?? 0) + (r.swap ?? 0) + (r.commission ?? 0);
                return (
                  <tr key={r.deal_ticket} className="hover:bg-white/[0.02]">
                    <td className="hidden whitespace-nowrap px-4 py-3 text-slate-300 lg:table-cell">
                      <div>{r.deal_ticket}</div>
                      {r.position_ticket && (
                        <div className="mt-1 text-[11px] text-slate-500">pos {r.position_ticket}</div>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 font-semibold text-white">{r.symbol}</td>
                    <td className={`whitespace-nowrap px-4 py-3 font-bold ${sideClass(r.action)}`}>
                      {r.action || "—"}
                    </td>
                    <td className="hidden whitespace-nowrap px-4 py-3 text-slate-200 md:table-cell">
                      {fmtNum(r.lot, 2)}
                    </td>
                    <td className="hidden whitespace-nowrap px-4 py-3 text-slate-200 md:table-cell">
                      {levelFmt(r.price)}
                    </td>
                    <td className={`whitespace-nowrap px-4 py-3 font-semibold ${profitClass(net)}`}>
                      {fmtNum(net, 2)}
                    </td>
                    <td className="hidden whitespace-nowrap px-4 py-3 text-[11px] text-slate-500 sm:table-cell">
                      {fmtTime(r.closed_at)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        </div>
      )}
    </section>
  );
}
