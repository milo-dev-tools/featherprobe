import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import type { ServerInfo, TermSessionInfo } from "./types";

/* Multi-session terminal manager, ported 1:1 from the vanilla panel.
   Sessions survive drawer/server switching, dock collapse and panel WS
   reconnects; only closing the tab ends a shell. Binary frames:
   [version=1][flags][sid_len][session_id][payload], flags bit0 = replay. */

export const MAX_TERM_PER_SERVER = 4;
export const MAX_TERM_TOTAL = 16;

export interface TermTab {
  session_id: string;
  server_id: string;
  label: string;
  pane: HTMLDivElement;
  instance: Terminal | null;
  fit: FitAddon | null;
  confirmed: boolean;
  closed: boolean;
  unread: boolean;
  awaitingReplay: boolean;
  reconnecting: boolean;
  inputQueue: string;
  lastAttachAt: number;
  attachSocket: WebSocket | null;
  lastCols?: number;
  lastRows?: number;
}

export interface TermTabView {
  session_id: string; server_id: string; label: string;
  closed: boolean; reconnecting: boolean; unread: boolean;
}

function encodeTermFrame(sessionId: string, payload: Uint8Array): Uint8Array {
  const sid = new TextEncoder().encode(sessionId);
  const out = new Uint8Array(3 + sid.length + payload.length);
  out[0] = 1; out[1] = 0; out[2] = sid.length;
  out.set(sid, 3); out.set(payload, 3 + sid.length);
  return out;
}

export function decodeTermFrame(buf: ArrayBuffer) {
  const bytes = new Uint8Array(buf);
  if (bytes.length < 3 || bytes[0] !== 1) return null;
  const sidLen = bytes[2];
  if (bytes.length < 3 + sidLen) return null;
  return {
    flags: bytes[1],
    session_id: new TextDecoder().decode(bytes.subarray(3, 3 + sidLen)),
    payload: bytes.subarray(3 + sidLen),
  };
}

function newSessionId(): string {
  const rand = [...crypto.getRandomValues(new Uint8Array(12))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  return `term_${rand}`;
}

export class TerminalManager {
  tabs = new Map<string, TermTab>();
  private seqByServer = new Map<string, number>();
  activeId: string | null = null;
  dockOpen = false;
  /** host element React renders; panes are appended here imperatively */
  panesHost: HTMLDivElement | null = null;

  constructor(
    private getWs: () => WebSocket | null,
    private getServer: (id: string) => ServerInfo | undefined,
    private onChange: () => void,
    private toast: (msg: string) => void,
  ) {}

  views(): TermTabView[] {
    return [...this.tabs.values()].map((t) => ({
      session_id: t.session_id, server_id: t.server_id, label: t.label,
      closed: t.closed, reconnecting: t.reconnecting, unread: t.unread,
    }));
  }
  live(): TermTab[] { return [...this.tabs.values()].filter((t) => !t.closed); }
  liveCount(): number { return this.live().length; }
  reconnectingCount(): number {
    return [...this.tabs.values()].filter((t) => t.reconnecting && !t.closed).length;
  }

  /** React mounts the dock; re-attach existing panes into the new host. */
  setPanesHost(host: HTMLDivElement | null) {
    this.panesHost = host;
    if (host) for (const t of this.tabs.values()) host.appendChild(t.pane);
  }

  openDock() {
    this.dockOpen = true;
    this.onChange();
    const tab = this.activeId ? this.tabs.get(this.activeId) : undefined;
    if (tab) this.scheduleFit(tab, true);
  }
  closeDock() { this.dockOpen = false; this.onChange(); }

  private fitTab(tab: TermTab, sendResize: boolean, forceResize = false): boolean {
    if (!tab || tab.session_id !== this.activeId || !tab.instance) return false;
    if (!this.dockOpen || tab.pane.classList.contains("hidden")) return false;
    const rect = tab.pane.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 20) return false;
    try { tab.fit?.fit(); } catch { return false; }
    const cols = tab.instance.cols, rows = tab.instance.rows;
    if (!cols || !rows) return false;
    const changed = tab.lastCols !== cols || tab.lastRows !== rows;
    tab.lastCols = cols; tab.lastRows = rows;
    const ws = this.getWs();
    if (sendResize && (changed || forceResize) && !tab.closed && ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: "term_resize", session_id: tab.session_id, server_id: tab.server_id, cols, rows,
      }));
    }
    return true;
  }

  scheduleFit(tab: TermTab, sendResize = true) {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      this.fitTab(tab, sendResize, true);
    }));
  }
  fitActive() {
    const tab = this.activeId ? this.tabs.get(this.activeId) : undefined;
    if (tab) this.scheduleFit(tab, true);
  }

  activate(sessionId: string) {
    this.activeId = sessionId;
    for (const t of this.tabs.values()) {
      t.pane.classList.toggle("hidden", t.session_id !== sessionId);
      if (t.session_id === sessionId) t.unread = false;
    }
    this.onChange();
    const tab = this.tabs.get(sessionId);
    if (tab) {
      this.scheduleFit(tab, true);
      requestAnimationFrame(() => tab.instance?.focus());
    }
  }

  createTab(sessionId: string, serverId: string, confirmed = false): TermTab {
    const existing = this.tabs.get(sessionId);
    if (existing) { existing.confirmed = existing.confirmed || confirmed; return existing; }
    const server = this.getServer(serverId);
    const seq = (this.seqByServer.get(serverId) || 0) + 1;
    this.seqByServer.set(serverId, seq);
    const pane = document.createElement("div");
    pane.className = "term-pane hidden";
    this.panesHost?.appendChild(pane);
    const tab: TermTab = {
      session_id: sessionId, server_id: serverId,
      label: `${server?.name || serverId} · ${seq}`,
      pane, instance: null, fit: null, confirmed,
      closed: false, unread: false, awaitingReplay: false,
      reconnecting: false, inputQueue: "", lastAttachAt: 0, attachSocket: null,
    };
    tab.instance = new Terminal({
      fontSize: 13, cursorBlink: true, scrollback: 5000,
      theme: { background: "rgba(0,0,0,0)", foreground: "#d7e3ff", cursor: "#9db8e8" },
      allowTransparency: true,
    });
    tab.fit = new FitAddon();
    tab.instance.loadAddon(tab.fit);
    tab.instance.open(pane);
    // Wheel/touch stays inside xterm scrollback; CSS overscroll-behavior
    // plus the body scroll lock stop the page behind from moving.
    pane.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });
    pane.addEventListener("touchmove", (e) => e.stopPropagation(), { passive: true });
    tab.instance.onData((data) => {
      if (tab.closed) return;
      const srv = this.getServer(tab.server_id);
      const ws = this.getWs();
      if (!tab.reconnecting && srv?.online !== false && ws?.readyState === WebSocket.OPEN) {
        ws.send(encodeTermFrame(sessionId, new TextEncoder().encode(data)));
      } else if (tab.inputQueue.length < 16384) {
        tab.inputQueue += data; // queued while disconnected, flushed on reattach
      }
    });
    new ResizeObserver(() => this.fitTab(tab, true)).observe(pane);
    this.tabs.set(sessionId, tab);
    this.onChange();
    return tab;
  }

  markReconnecting(serverId: string | null, on = true) {
    let changed = false;
    for (const tab of this.tabs.values()) {
      if (tab.closed || (serverId && tab.server_id !== serverId)) continue;
      if (tab.reconnecting !== on) { tab.reconnecting = on; changed = true; }
      if (on) tab.lastAttachAt = 0;
    }
    if (changed) this.onChange();
  }

  private flushInput(tab: TermTab) {
    const ws = this.getWs();
    if (!tab.inputQueue || tab.closed || ws?.readyState !== WebSocket.OPEN) return;
    const data = tab.inputQueue;
    tab.inputQueue = "";
    ws.send(encodeTermFrame(tab.session_id, new TextEncoder().encode(data)));
  }

  attach(tab: TermTab) {
    const ws = this.getWs();
    if (!tab || tab.closed || ws?.readyState !== WebSocket.OPEN) return;
    if (tab.awaitingReplay && tab.attachSocket === ws && Date.now() - tab.lastAttachAt < 4000) return;
    tab.awaitingReplay = true;
    tab.lastAttachAt = Date.now();
    tab.attachSocket = ws;
    const msg: Record<string, unknown> = {
      type: "term_attach", session_id: tab.session_id, server_id: tab.server_id,
    };
    // Only send a size measured from a visible fitted pane; hidden tabs
    // must not reset the PTY to xterm's 80x24 construction default.
    if (this.fitTab(tab, false) && tab.instance) {
      msg.cols = tab.instance.cols;
      msg.rows = tab.instance.rows;
    }
    ws.send(JSON.stringify(msg));
  }

  newTerminal(serverId: string | undefined) {
    const server = serverId ? this.getServer(serverId) : undefined;
    if (!server) { this.toast("先选择一台服务器"); return; }
    if (!server.terminal_enabled) { this.toast("该服务器终端权限未开启，先在详情里开启"); return; }
    if (!server.online) { this.toast("服务器离线，无法连接终端"); return; }
    const ws = this.getWs();
    if (!ws || ws.readyState !== WebSocket.OPEN) { this.toast("面板连接未就绪，请稍候再试"); return; }
    const live = this.live();
    if (live.filter((t) => t.server_id === server.id).length >= MAX_TERM_PER_SERVER) {
      this.toast(`该服务器终端已达上限（${MAX_TERM_PER_SERVER} 个）`); return;
    }
    if (live.length >= MAX_TERM_TOTAL) {
      this.toast(`终端总数已达上限（${MAX_TERM_TOTAL} 个）`); return;
    }
    const tab = this.createTab(newSessionId(), server.id);
    this.openDock();
    this.activate(tab.session_id);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      this.fitTab(tab, false, true);
      ws.send(JSON.stringify({
        type: "term_open", session_id: tab.session_id, server_id: server.id,
        cols: tab.instance?.cols || 80, rows: tab.instance?.rows || 24,
      }));
      tab.instance?.focus();
    }));
  }

  closeTab(sessionId: string) {
    const tab = this.tabs.get(sessionId);
    if (!tab) return;
    const ws = this.getWs();
    if (!tab.closed && ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "term_close", session_id: sessionId, server_id: tab.server_id }));
    }
    tab.instance?.dispose();
    tab.pane.remove();
    this.tabs.delete(sessionId);
    if (this.activeId === sessionId) {
      const next = [...this.tabs.keys()].pop();
      this.activeId = null;
      if (next) this.activate(next);
    }
    this.onChange();
  }

  markClosed(sessionId: string, reason?: string) {
    const tab = this.tabs.get(sessionId);
    if (!tab || tab.closed) return;
    tab.closed = true;
    tab.awaitingReplay = false;
    tab.reconnecting = false;
    tab.inputQueue = "";
    const text = reason === "idle_timeout" ? "空闲超时，会话已结束"
      : reason === "closed" ? "会话已关闭" : "会话已结束";
    tab.instance?.writeln(`\r\n\x1b[90m[${text}]\x1b[0m`);
    this.onChange();
  }

  syncSessions(list: TermSessionInfo[], reattachExisting = false) {
    if (!Array.isArray(list)) return;
    const liveIds = new Set(list.map((s) => s.session_id));
    for (const sess of list) {
      const isNew = !this.tabs.has(sess.session_id);
      const tab = this.createTab(sess.session_id, sess.server_id, true);
      const server = this.getServer(sess.server_id);
      if (server && server.online === false && !tab.closed) {
        tab.reconnecting = true;
      } else if (isNew || reattachExisting || tab.reconnecting) {
        this.attach(tab);
      }
    }
    for (const tab of this.tabs.values()) {
      if (tab.confirmed && !tab.closed && !liveIds.has(tab.session_id)) {
        this.markClosed(tab.session_id, "exit");
      }
    }
    if (!this.activeId && this.tabs.size) this.activate([...this.tabs.keys()][0]);
    this.onChange();
  }

  handleBinary(buf: ArrayBuffer) {
    const frame = decodeTermFrame(buf);
    const tab = frame && this.tabs.get(frame.session_id);
    if (!tab?.instance || !frame) return;
    if (frame.flags & 1) { // replay replaces scrollback
      tab.instance.clear();
      tab.awaitingReplay = false;
    }
    tab.instance.write(frame.payload);
    if (tab.session_id !== this.activeId || !this.dockOpen) {
      tab.unread = true;
      this.onChange();
    }
  }

  handleMessage(msg: Record<string, any>): boolean {
    switch (msg.type) {
      case "term_sessions":
        this.syncSessions(msg.term_sessions || []);
        return true;
      case "term_opened": {
        const tab = this.tabs.get(msg.session_id) ||
          this.createTab(msg.session_id, msg.server_id, true);
        tab.confirmed = true;
        if (tab.session_id === this.activeId) tab.instance?.focus();
        else this.attach(tab);
        this.onChange();
        return true;
      }
      case "term_attached": {
        const tab = this.tabs.get(msg.session_id);
        if (tab) {
          tab.confirmed = true;
          tab.awaitingReplay = false;
          if (tab.reconnecting) tab.reconnecting = false;
          this.flushInput(tab);
          if (tab.session_id === this.activeId) tab.instance?.focus();
          this.onChange();
        }
        return true;
      }
      case "term_waiting": {
        const tab = this.tabs.get(msg.session_id);
        if (tab && !tab.closed) {
          tab.awaitingReplay = false;
          tab.lastAttachAt = 0;
          this.markReconnecting(tab.server_id, true);
        }
        return true;
      }
      case "term_closed":
        this.markClosed(msg.session_id, msg.reason);
        return true;
      case "error": {
        const tab = msg.session_id && this.tabs.get(msg.session_id);
        if (tab && !tab.confirmed) this.closeTab(msg.session_id);
        return false; // caller still toasts
      }
      default:
        return false;
    }
  }

  onServerOnline(serverId: string) {
    for (const tab of this.tabs.values()) {
      if (tab.server_id === serverId && !tab.closed && (tab.reconnecting || tab.awaitingReplay)) {
        this.attach(tab);
      }
    }
  }
  onServerDeleted(serverId: string) {
    for (const t of this.tabs.values()) {
      if (t.server_id === serverId) this.markClosed(t.session_id, "closed");
    }
  }
  disposeAll() {
    for (const tab of this.tabs.values()) {
      tab.instance?.dispose();
      tab.pane.remove();
    }
    this.tabs.clear();
    this.activeId = null;
    this.dockOpen = false;
    this.onChange();
  }
}
