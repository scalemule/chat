import { EventEmitter } from '../core/EventEmitter';
import type { ConnectionStatus, PresenceMember } from '../types';
import {
  DEFAULT_WS_HEARTBEAT_INTERVAL,
  DEFAULT_WS_RECONNECT_BASE_DELAY,
  DEFAULT_WS_RECONNECT_MAX_DELAY,
  DEFAULT_WS_RECONNECT_MAX_RETRIES,
} from '../constants';

/** A connection counts as healthy, and the retry delay starts over, once it has stayed open this long. */
export const WS_STABLE_AFTER_MS = 5_000;
/** A ticket request that has not answered in this long counts as failed (and is retried). */
export const WS_TICKET_TIMEOUT_MS = 10_000;

type TicketResult = { ticket: string } | { ticket: null; status?: number };

interface WsEventMap {
  status: ConnectionStatus;
  reconnecting: { attempt: number };
  message: { channel: string; data: unknown };
  'presence:state': { channel: string; members: PresenceMember[] };
  'presence:join': { channel: string; user: PresenceMember };
  'presence:leave': { channel: string; userId: string };
  'presence:update': { channel: string; userId: string; status: string; userData?: unknown };
  /** `status`: the ticket endpoint's HTTP status, when a ticket was refused. */
  error: { message: string; status?: number };
}

export interface WebSocketTransportConfig {
  baseUrl: string;
  wsUrl?: string;
  apiKey?: string;
  getToken?: () => Promise<string | null>;
  reconnect?: {
    maxRetries?: number;
    baseDelay?: number;
    maxDelay?: number;
  };
}

export class WebSocketTransport extends EventEmitter<WsEventMap> {
  private ws: WebSocket | null = null;
  private status: ConnectionStatus = 'disconnected';
  private subscriptions = new Set<string>();
  private presenceChannels = new Map<string, unknown>();
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private config: WebSocketTransportConfig;
  private maxRetries: number;
  private baseDelay: number;
  private maxDelay: number;
  private ticketUrl: string;
  private wsBaseUrl: string;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  /** Counts connect() and disconnect() calls; a ticket that returns for an older one is dropped. */
  private connectSeq = 0;

  constructor(config: WebSocketTransportConfig) {
    super();
    this.config = config;
    this.maxRetries = config.reconnect?.maxRetries ?? DEFAULT_WS_RECONNECT_MAX_RETRIES;
    this.baseDelay = config.reconnect?.baseDelay ?? DEFAULT_WS_RECONNECT_BASE_DELAY;
    this.maxDelay = config.reconnect?.maxDelay ?? DEFAULT_WS_RECONNECT_MAX_DELAY;

    const baseUrl = config.baseUrl.replace(/\/$/, '');
    this.ticketUrl = `${baseUrl}/v1/realtime/ws/ticket`;
    // Use wsUrl for WebSocket connection if provided, otherwise derive from baseUrl
    const wsBase = config.wsUrl ? config.wsUrl.replace(/\/$/, '') : baseUrl;
    this.wsBaseUrl = wsBase.replace(/^http/, 'ws') + '/v1/realtime/ws';
  }

  getStatus(): ConnectionStatus {
    return this.status;
  }

  async connect(): Promise<void> {
    if (this.status === 'connected' || this.status === 'connecting') return;
    // A retry already scheduled is replaced by this attempt.
    this.clearReconnectTimer();
    const seq = ++this.connectSeq;
    this.setStatus('connecting');

    try {
      // Step 1: Exchange API key + JWT for a short-lived WS ticket
      const result = await this.obtainTicket();
      // disconnect() (and perhaps another connect()) ran while the ticket was on its way: open nothing.
      if (seq !== this.connectSeq) return;
      const ticket = result.ticket;
      if (!ticket) {
        const status = 'status' in result ? result.status : undefined;
        this.emit('error', { message: 'Failed to obtain WS ticket', ...(status ? { status } : {}) });
        if (status === 401 || status === 403) {
          // Not signed in, or not allowed: asking again cannot help until the host connects again.
          this.setStatus('disconnected');
          return;
        }
        // A temporary failure (a deploy, a network drop, a timeout) is asked for again with the usual
        // backoff, instead of ending live delivery for good.
        this.scheduleReconnect();
        return;
      }

      // Step 2: Open WebSocket with ticket
      const wsUrl = `${this.wsBaseUrl}?ticket=${encodeURIComponent(ticket)}`;
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      // Each handler acts only for the current socket: a replaced one can do nothing.
      ws.onopen = () => {
        if (this.ws !== ws) return;
        this.setStatus('connected');
        this.startHeartbeat();
        this.resubscribeAll();
        // The gateway accepts the socket before it reaches realtime and closes it if that fails, so
        // the retry delay starts over only once the connection has stayed open for a while.
        this.clearStableTimer();
        this.stableTimer = setTimeout(() => {
          this.stableTimer = null;
          this.reconnectAttempt = 0;
        }, WS_STABLE_AFTER_MS);
      };

      ws.onmessage = (event) => {
        if (this.ws !== ws) return;
        this.handleMessage(event.data as string);
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.stopHeartbeat();
        this.clearStableTimer();
        if (this.status !== 'disconnected') {
          this.scheduleReconnect();
        }
      };

      ws.onerror = () => {
        // onclose will fire after onerror
      };
    } catch {
      if (seq !== this.connectSeq) return;
      this.scheduleReconnect();
    }
  }

  disconnect(): void {
    this.connectSeq++;
    this.setStatus('disconnected');
    this.stopHeartbeat();
    this.clearStableTimer();
    this.clearReconnectTimer();
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
  }

  subscribe(channel: string): () => void {
    this.subscriptions.add(channel);
    if (this.status === 'connected') {
      this.send({ type: 'subscribe', channel });
    } else if (this.status === 'disconnected') {
      this.connect();
    }
    return () => this.unsubscribe(channel);
  }

  unsubscribe(channel: string): void {
    this.subscriptions.delete(channel);
    if (this.status === 'connected') {
      this.send({ type: 'unsubscribe', channel });
    }
  }

  publish(channel: string, data: unknown): void {
    if (this.status === 'connected') {
      this.send({ type: 'publish', channel, data });
    }
  }

  joinPresence(channel: string, userData?: unknown): void {
    this.presenceChannels.set(channel, userData);
    if (this.status === 'connected') {
      this.send({ type: 'presence_join', channel, user_data: userData ?? {} });
    }
  }

  leavePresence(channel: string): void {
    this.presenceChannels.delete(channel);
    if (this.status === 'connected') {
      this.send({ type: 'presence_leave', channel });
    }
  }

  private async obtainTicket(): Promise<TicketResult> {
    // One deadline for the whole request, a token refresh by getToken() included.
    const controller = typeof AbortController === 'undefined' ? null : new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const expired = new Promise<'expired'>((resolve) => {
      timer = setTimeout(() => {
        controller?.abort();
        resolve('expired');
      }, WS_TICKET_TIMEOUT_MS);
    });
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (this.config.apiKey) {
        headers['x-api-key'] = this.config.apiKey;
      }
      if (this.config.getToken) {
        const token = await Promise.race([this.config.getToken(), expired]);
        if (token === 'expired') return { ticket: null };
        if (token) {
          headers['Authorization'] = `Bearer ${token}`;
        }
      }
      const response = await Promise.race([
        fetch(this.ticketUrl, {
          method: 'POST',
          headers,
          ...(controller ? { signal: controller.signal } : {}),
        }),
        expired,
      ]);
      if (response === 'expired') return { ticket: null };
      if (!response.ok) return { ticket: null, status: response.status };
      const json = await response.json();
      const ticket = json.ticket ?? json.data?.ticket ?? null;
      return typeof ticket === 'string' && ticket ? { ticket } : { ticket: null };
    } catch {
      return { ticket: null };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  send(data: unknown): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(data));
    }
  }

  private handleMessage(raw: string): void {
    if (raw === 'pong') return;

    try {
      const msg = JSON.parse(raw);
      switch (msg.type) {
        case 'auth_success':
          // Already handled by onopen
          break;
        case 'subscribed':
          break;
        case 'message':
          this.emit('message', { channel: msg.channel, data: msg.data });
          break;
        case 'presence_state':
          this.emit('presence:state', { channel: msg.channel, members: msg.members ?? [] });
          break;
        case 'presence_join':
          this.emit('presence:join', { channel: msg.channel, user: msg.user });
          break;
        case 'presence_leave':
          this.emit('presence:leave', { channel: msg.channel, userId: msg.user_id });
          break;
        case 'presence_update':
          this.emit('presence:update', {
            channel: msg.channel,
            userId: msg.user_id,
            status: msg.status,
            userData: msg.user_data,
          });
          break;
        case 'error':
          this.emit('error', { message: msg.message ?? 'Unknown error' });
          break;
        case 'token_expiring': {
          // Token about to expire: close this socket, then re-obtain a ticket and reconnect.
          const old = this.ws;
          this.ws = null;
          if (old) {
            old.onclose = null;
            old.close();
          }
          this.stopHeartbeat();
          this.clearStableTimer();
          this.reconnectAttempt = 0;
          this.scheduleReconnect();
          break;
        }
      }
    } catch {
      // Non-JSON message, ignore
    }
  }

  private resubscribeAll(): void {
    for (const channel of this.subscriptions) {
      this.send({ type: 'subscribe', channel });
    }
    for (const [channel, userData] of this.presenceChannels) {
      this.send({ type: 'presence_join', channel, user_data: userData ?? {} });
    }
  }

  private startHeartbeat(): void {
    this.heartbeatTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send('ping');
      }
    }, DEFAULT_WS_HEARTBEAT_INTERVAL);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearStableTimer(): void {
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectAttempt >= this.maxRetries) {
      this.setStatus('disconnected');
      return;
    }

    this.setStatus('reconnecting');
    this.emit('reconnecting', { attempt: this.reconnectAttempt + 1 });

    // Jitter after the cap (50-100% of the capped delay), so tabs that all lost their connection at
    // once do not all ask for a ticket at the same moment every 30 seconds.
    const capped = Math.min(this.baseDelay * Math.pow(2, this.reconnectAttempt), this.maxDelay);
    const delay = capped * (0.5 + Math.random() * 0.5);

    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.reconnectAttempt++;
      this.connect();
    }, delay);
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.status !== status) {
      this.status = status;
      this.emit('status', status);
    }
  }
}
