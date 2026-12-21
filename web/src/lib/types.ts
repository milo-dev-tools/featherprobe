export interface Metrics {
  ts?: number;
  cpu_pct?: number;
  mem_used?: number; mem_total?: number;
  disk_used?: number; disk_total?: number;
  swap_used?: number; swap_total?: number;
  net_rx_bps?: number; net_tx_bps?: number;
  load1?: number; load5?: number; load15?: number;
  tcp_conn?: number; process_count?: number;
  uptime_sec?: number; latency_ms?: number;
}

export interface Hello {
  hostname?: string; os?: string; kernel?: string;
  cpu_model?: string; cpu_cores?: number; arch?: string;
  agent_version?: string;
}

export interface NetInfo {
  country?: string; city?: string; region?: string; colo?: string;
  ip?: string; asn?: number; as_org?: string;
}

export interface ServerInfo {
  id: string; name: string; group?: string;
  terminal_enabled: boolean; created_at?: number;
  last_seen?: number | null; online: boolean;
  hello?: Hello | null; net?: NetInfo | null; latest?: Metrics | null;
  spark: [number, number][];
}

export interface AlertEvent {
  id: number; server_id: string; server_name: string; group?: string;
  type: string; metric?: string; status: "active" | "recovered" | string;
  message?: string; value?: number | null; peak_value?: number | null;
  threshold?: number | null; started_at: number;
  recovered_at?: number | null; duration_ms?: number | null;
}

export interface HistoryPoint {
  ts: number; cpu_pct?: number;
  mem_used?: number; mem_total?: number;
  net_rx_bps?: number; net_tx_bps?: number;
}

export interface TermSessionInfo { session_id: string; server_id: string }
