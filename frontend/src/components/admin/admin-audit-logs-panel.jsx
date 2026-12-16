import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Cpu,
  Download,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Search,
  Server,
  Terminal,
} from 'lucide-react';
import { API_URL, apiRequest } from '../../config/api';
import { useAuth } from '../../context/AuthContext';
import { useSocket } from '../../context/SocketContext';
import { AdminBotSwarmCard } from './admin-bot-swarm-card';

const SEVERITY_BADGES = {
  INFO: 'bg-[#e8f3fe] text-[#004680] border-[#cce3fb]',
  WARN: 'bg-amber-50 text-amber-800 border-amber-200',
  ERROR: 'bg-red-50 text-red-700 border-red-200',
  SECURITY: 'bg-purple-50 text-purple-800 border-purple-200',
};

const TRANSPORT_BADGES = {
  TCP_BINARY: 'bg-[#17181c] text-white',
  WS: 'bg-[#e2f8ea] text-[#126b37]',
  UDP: 'bg-indigo-50 text-indigo-800',
  HTTP: 'bg-[#f6f6f6] text-[#17181c]',
  SYSTEM: 'bg-[#efefef] text-[#4a4f59]',
};

function formatTimestampMs(iso) {
  if (!iso) return '--';
  const d = new Date(iso);
  return d.toISOString().replace('T', ' ').replace('Z', '');
}

function parseDetails(raw) {
  if (!raw) return null;
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

export function AdminAuditLogsPanel({ rooms = [] }) {
  const { token } = useAuth();
  const { socket } = useSocket();
  const [logs, setLogs] = useState([]);
  const [total, setTotal] = useState(0);
  const [facets, setFacets] = useState({ bySeverity: [], byTransport: [] });
  const [metrics, setMetrics] = useState(null);
  const [loading, setLoading] = useState(true);
  const [liveStreaming, setLiveStreaming] = useState(true);
  const [expandedLogId, setExpandedLogId] = useState(null);
  const [showFdTable, setShowFdTable] = useState(true);

  const [filters, setFilters] = useState({
    search: '',
    severity: 'ALL',
    transport: 'ALL',
    roomId: 'ALL',
  });

  const fetchLogsAndMetrics = useCallback(async () => {
    if (!token) return;
    const params = new URLSearchParams({ limit: '100' });
    if (filters.search.trim()) params.set('search', filters.search.trim());
    if (filters.severity !== 'ALL') params.set('severity', filters.severity);
    if (filters.transport !== 'ALL') params.set('transport', filters.transport);
    if (filters.roomId !== 'ALL') params.set('roomId', filters.roomId);

    try {
      const [logsRes, metricsRes] = await Promise.all([
        apiRequest(`/admin/logs?${params.toString()}`, 'GET', null, token),
        apiRequest('/admin/network-metrics', 'GET', null, token),
      ]);
      setLogs(logsRes.data?.logs || []);
      setTotal(logsRes.data?.total || 0);
      setFacets(logsRes.data?.facets || { bySeverity: [], byTransport: [] });
      setMetrics(metricsRes.data || null);
    } catch (err) {
      console.error('Lỗi tải Audit Logs / Telemetry:', err.message);
    } finally {
      setLoading(false);
    }
  }, [token, filters]);

  useEffect(() => {
    let active = true;
    const run = async () => {
      if (!active) return;
      await fetchLogsAndMetrics();
    };
    run();
    return () => {
      active = false;
    };
  }, [fetchLogsAndMetrics]);

  useEffect(() => {
    if (!socket || !liveStreaming) return undefined;

    socket.emit('join_admin_logs');
    const handleNewLog = (record) => {
      if (!record) return;
      if (filters.severity !== 'ALL' && record.severity !== filters.severity) return;
      if (filters.transport !== 'ALL' && record.transport !== filters.transport) return;
      if (filters.roomId === 'GLOBAL' && record.roomId !== null) return;
      if (
        filters.roomId !== 'ALL' &&
        filters.roomId !== 'GLOBAL' &&
        String(record.roomId) !== String(filters.roomId)
      ) {
        return;
      }
      if (filters.search.trim()) {
        const q = filters.search.trim().toLowerCase();
        const hay = `${record.message} ${record.eventType} ${record.actorEmail || ''} ${record.details || ''}`.toLowerCase();
        if (!hay.includes(q)) return;
      }

      setLogs((prev) => [record, ...prev].slice(0, 150));
      setTotal((t) => t + 1);
    };

    socket.on('admin:new_log', handleNewLog);
    return () => {
      socket.off('admin:new_log', handleNewLog);
    };
  }, [socket, liveStreaming, filters]);

  const handleExport = async (format) => {
    try {
      const params = new URLSearchParams({ format });
      if (filters.search.trim()) params.set('search', filters.search.trim());
      if (filters.severity !== 'ALL') params.set('severity', filters.severity);
      if (filters.transport !== 'ALL') params.set('transport', filters.transport);
      if (filters.roomId !== 'ALL') params.set('roomId', filters.roomId);

      const res = await fetch(`${API_URL}/admin/logs/export?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `royalauction-audit.${format === 'json' ? 'json' : 'log'}`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error('Export log error:', err);
    }
  };

  const tcp = metrics?.tcpGateway;
  const udp = metrics?.udpArqEngine;
  const fork = metrics?.workers?.forkWorker;
  const thread = metrics?.workers?.threadWorker;

  return (
    <div className="space-y-5">
      {/* LTM Network & Worker Telemetry Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
        <div className="bg-white rounded-2xl border border-[#e5e7eb] p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-[#666b75]">
            <span className="inline-flex items-center gap-1.5 font-medium text-[#17181c]">
              <Terminal className="w-3.5 h-3.5 text-[#004680]" />
              TCP Binary Gateway
            </span>
            <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-[#e2f8ea] text-[#126b37]">
              :{tcp?.port || 5001}
            </span>
          </div>
          <p className="text-xl font-bold font-mono text-[#17181c] tabular-nums">
            {tcp?.connectedCount ?? 0} <span className="text-xs font-normal text-[#666b75]">FD active</span>
          </p>
          <p className="text-[11px] font-mono text-[#4a4f59]">
            Frames In/Out: {tcp?.totalFramesIn ?? 0} / {tcp?.totalFramesOut ?? 0}
          </p>
        </div>

        <div className="bg-white rounded-2xl border border-[#e5e7eb] p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-[#666b75]">
            <span className="inline-flex items-center gap-1.5 font-medium text-[#17181c]">
              <Server className="w-3.5 h-3.5 text-[#1b9e52]" />
              Fork Child Process
            </span>
            <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-[#f6f6f6] text-[#17181c]">
              PID {fork?.pid || '--'}
            </span>
          </div>
          <p className="text-xl font-bold font-mono text-[#17181c] tabular-nums">
            {fork?.writtenCount ?? 0} <span className="text-xs font-normal text-[#666b75]">file lines</span>
          </p>
          <p className="text-[11px] font-mono text-[#4a4f59]">
            IPC Written: {fork?.bytesWritten ?? 0} B · Rotations: {fork?.rotations ?? 0}
          </p>
        </div>

        <div className="bg-white rounded-2xl border border-[#e5e7eb] p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-[#666b75]">
            <span className="inline-flex items-center gap-1.5 font-medium text-[#17181c]">
              <Cpu className="w-3.5 h-3.5 text-purple-700" />
              Worker Thread HMAC
            </span>
            <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-purple-50 text-purple-800">
              TID {thread?.threadId ?? '--'}
            </span>
          </div>
          <p className="text-xl font-bold font-mono text-[#17181c] tabular-nums">
            {thread?.signedCount ?? 0} <span className="text-xs font-normal text-[#666b75]">seals</span>
          </p>
          <p className="text-[11px] font-mono text-[#4a4f59]">
            Avg: {thread?.avgLatencyMs ?? 0}ms · p95: {thread?.p95LatencyMs ?? 0}ms
          </p>
        </div>

        <div className="bg-white rounded-2xl border border-[#e5e7eb] p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-[#666b75]">
            <span className="inline-flex items-center gap-1.5 font-medium text-[#17181c]">
              <Radio className="w-3.5 h-3.5 text-indigo-700" />
              UDP ARQ Telemetry
            </span>
            <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-indigo-50 text-indigo-800">
              :{udp?.port || 5002}
            </span>
          </div>
          <p className="text-xl font-bold font-mono text-[#17181c] tabular-nums">
            {udp?.subscriberCount ?? 0} <span className="text-xs font-normal text-[#666b75]">monitors</span>
          </p>
          <p className="text-[11px] font-mono text-[#4a4f59]">
            Sent: {udp?.packetsSent ?? 0} · ACK: {udp?.acksReceived ?? 0} · Retrans: {udp?.retransmissions ?? 0}
          </p>
        </div>
      </div>

      {/* Multi-Client TCP Binary Bot Swarm Control */}
      <AdminBotSwarmCard
        rooms={rooms}
        initialSwarm={metrics?.swarm}
        onSwarmChanged={fetchLogsAndMetrics}
      />

      {/* Connected TCP Binary Sockets Table (FD + FSM State) */}
      <div className="bg-white rounded-[20px] border border-[#e5e7eb] overflow-hidden">
        <button
          type="button"
          onClick={() => setShowFdTable((v) => !v)}
          className="w-full px-5 py-3.5 flex items-center justify-between bg-[#fafafa] border-b border-[#e5e7eb] text-left"
        >
          <div className="flex items-center gap-2">
            <Activity className="w-4 h-4 text-[#004680]" />
            <span className="text-sm font-semibold text-[#17181c]">
              Bảng Socket FD & State Machine TCP Console ({tcp?.clients?.length || 0} kết nối đang mở)
            </span>
          </div>
          {showFdTable ? <ChevronDown className="w-4 h-4 text-[#4a4f59]" /> : <ChevronRight className="w-4 h-4 text-[#4a4f59]" />}
        </button>

        {showFdTable && (
          <div className="overflow-x-auto">
            {!tcp?.clients?.length ? (
              <div className="p-4 text-xs text-[#666b75] font-mono">
                Chưa có Console Client nào kết nối vào cổng TCP Binary :5001 (hoặc C Poll Gateway :5003). Dùng `npm run cli` hoặc `auction_cli_client.exe` để kết nối.
              </div>
            ) : (
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-[#eceef2] text-[11px] uppercase tracking-wider text-[#666b75]">
                    <th className="py-2.5 px-4 font-semibold">Socket FD</th>
                    <th className="py-2.5 px-4 font-semibold">Remote Addr</th>
                    <th className="py-2.5 px-4 font-semibold">FSM State</th>
                    <th className="py-2.5 px-4 font-semibold">User</th>
                    <th className="py-2.5 px-4 font-semibold">Room</th>
                    <th className="py-2.5 px-4 font-semibold text-right">Frames In/Out</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#eceef2] font-mono">
                  {tcp.clients.map((c) => (
                    <tr key={c.connId} className="hover:bg-[#fafafa]">
                      <td className="py-2 px-4 font-semibold text-[#17181c]">FD:{c.fd}</td>
                      <td className="py-2 px-4 text-[#4a4f59]">{c.remoteAddr}</td>
                      <td className="py-2 px-4">
                        <span className="px-2 py-0.5 rounded bg-[#e8f3fe] text-[#004680] text-[11px]">
                          {c.state}
                        </span>
                      </td>
                      <td className="py-2 px-4">{c.userEmail || 'guest'}</td>
                      <td className="py-2 px-4">{c.roomId ? `#${c.roomId}` : '-'}</td>
                      <td className="py-2 px-4 text-right">{c.framesIn} / {c.framesOut}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </div>

      {/* Detailed Audit Logs Explorer */}
      <div className="bg-white rounded-[24px] border border-[#e5e7eb] overflow-hidden shadow-xs">
        <div className="px-6 py-4 border-b border-[#e5e7eb] flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#17181c]">
              Nhật ký Kiểm toán & Sự kiện Hệ thống Chi tiết ({total})
            </h2>
            <p className="text-xs text-[#666b75] mt-0.5">
              Lưu đồng thời vào SQLite (`AuctionEventLog`), file xoay vòng qua `fork()` Worker (`backend/logs/auction-audit.log`) và stream realtime.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setLiveStreaming((v) => !v)}
              className={`px-3 py-1.5 rounded-full text-xs font-semibold inline-flex items-center gap-1.5 border ${
                liveStreaming
                  ? 'bg-[#e2f8ea] border-[#bdebd0] text-[#126b37]'
                  : 'bg-[#f6f6f6] border-[#e5e7eb] text-[#4a4f59]'
              }`}
            >
              {liveStreaming ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
              {liveStreaming ? 'Live Stream BẬT' : 'Đã Tạm Dừng'}
            </button>

            <button
              type="button"
              onClick={fetchLogsAndMetrics}
              className="px-3 py-1.5 rounded-full text-xs font-medium bg-[#f6f6f6] hover:bg-[#e9eaee] text-[#17181c] inline-flex items-center gap-1"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Làm mới
            </button>

            <button
              type="button"
              onClick={() => handleExport('txt')}
              className="px-3 py-1.5 rounded-full text-xs font-medium bg-[#17181c] text-white hover:bg-[#2c2f36] inline-flex items-center gap-1"
            >
              <Download className="w-3.5 h-3.5" />
              Xuất .LOG
            </button>

            <button
              type="button"
              onClick={() => handleExport('json')}
              className="px-3 py-1.5 rounded-full text-xs font-medium bg-[#f6f6f6] hover:bg-[#e9eaee] text-[#17181c] border border-[#e5e7eb] inline-flex items-center gap-1"
            >
              <Download className="w-3.5 h-3.5" />
              Xuất .JSON
            </button>
          </div>
        </div>

        {/* Multi-dimensional Filter Bar */}
        <div className="px-6 py-3 bg-[#fafafa] border-b border-[#e5e7eb] flex flex-wrap items-center gap-2.5">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-3.5 h-3.5 text-[#666b75] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={filters.search}
              onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))}
              placeholder="Tìm theo sự kiện, email, IP, nội dung, details..."
              className="w-full pl-8 pr-3 py-1.5 text-xs bg-white border border-[#e5e7eb] rounded-lg focus:outline-none focus:border-[#004680]"
            />
          </div>

          <select
            value={filters.severity}
            onChange={(e) => setFilters((f) => ({ ...f, severity: e.target.value }))}
            className="text-xs bg-white border border-[#e5e7eb] rounded-lg px-2.5 py-1.5 text-[#17181c]"
          >
            <option value="ALL">Mức độ: Tất cả</option>
            <option value="INFO">INFO ({facets.bySeverity.find((s) => s.key === 'INFO')?.count || 0})</option>
            <option value="WARN">WARN ({facets.bySeverity.find((s) => s.key === 'WARN')?.count || 0})</option>
            <option value="SECURITY">SECURITY ({facets.bySeverity.find((s) => s.key === 'SECURITY')?.count || 0})</option>
            <option value="ERROR">ERROR ({facets.bySeverity.find((s) => s.key === 'ERROR')?.count || 0})</option>
          </select>

          <select
            value={filters.transport}
            onChange={(e) => setFilters((f) => ({ ...f, transport: e.target.value }))}
            className="text-xs bg-white border border-[#e5e7eb] rounded-lg px-2.5 py-1.5 text-[#17181c]"
          >
            <option value="ALL">Giao thức: Tất cả</option>
            <option value="WS">WebSocket ({facets.byTransport.find((t) => t.key === 'WS')?.count || 0})</option>
            <option value="TCP_BINARY">TCP Binary ({facets.byTransport.find((t) => t.key === 'TCP_BINARY')?.count || 0})</option>
            <option value="UDP">UDP ARQ ({facets.byTransport.find((t) => t.key === 'UDP')?.count || 0})</option>
            <option value="HTTP">HTTP API ({facets.byTransport.find((t) => t.key === 'HTTP')?.count || 0})</option>
            <option value="SYSTEM">SYSTEM ({facets.byTransport.find((t) => t.key === 'SYSTEM')?.count || 0})</option>
          </select>

          <select
            value={filters.roomId}
            onChange={(e) => setFilters((f) => ({ ...f, roomId: e.target.value }))}
            className="text-xs bg-white border border-[#e5e7eb] rounded-lg px-2.5 py-1.5 text-[#17181c]"
          >
            <option value="ALL">Phòng: Tất cả</option>
            <option value="GLOBAL">Hệ thống / Toàn cục (GLOBAL)</option>
            {rooms.map((r) => (
              <option key={r.id} value={r.id}>
                #{r.id} · {r.code}
              </option>
            ))}
          </select>
        </div>

        {/* Log Rows */}
        {loading ? (
          <div className="p-8 text-center text-xs text-[#666b75]">Đang tải nhật ký hệ thống...</div>
        ) : logs.length === 0 ? (
          <div className="p-8 text-center text-xs text-[#666b75]">Không có bản ghi log phù hợp bộ lọc.</div>
        ) : (
          <div className="divide-y divide-[#eceef2] max-h-[640px] overflow-y-auto">
            {logs.map((log) => {
              const isOpen = expandedLogId === log.id;
              const formattedDetails = parseDetails(log.details);
              return (
                <div key={log.id} className="hover:bg-[#fafafa] transition-colors">
                  <button
                    type="button"
                    onClick={() => setExpandedLogId(isOpen ? null : log.id)}
                    className="w-full px-5 py-3 text-left flex flex-col gap-1.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-[11px] text-[#666b75] tabular-nums">
                          {formatTimestampMs(log.createdAt)}
                        </span>
                        <span
                          className={`font-mono text-[10px] font-semibold px-2 py-0.5 rounded border ${
                            SEVERITY_BADGES[log.severity] || SEVERITY_BADGES.INFO
                          }`}
                        >
                          {log.severity}
                        </span>
                        <span
                          className={`font-mono text-[10px] font-semibold px-2 py-0.5 rounded ${
                            TRANSPORT_BADGES[log.transport] || TRANSPORT_BADGES.SYSTEM
                          }`}
                        >
                          {log.transport}
                        </span>
                        <span className="font-mono text-[11px] font-semibold text-[#17181c] bg-[#f6f6f6] px-2 py-0.5 rounded">
                          {log.eventType}
                        </span>
                        {log.room?.code ? (
                          <span className="font-mono text-[11px] text-[#004680]">
                            {log.room.code}
                          </span>
                        ) : (
                          <span className="font-mono text-[11px] text-[#8a8d96]">GLOBAL</span>
                        )}
                      </div>

                      <div className="flex items-center gap-2 font-mono text-[11px] text-[#666b75]">
                        {typeof log.latencyMs === 'number' && (
                          <span className="text-[#126b37]">{log.latencyMs.toFixed(2)}ms</span>
                        )}
                        <span>{log.actorEmail || log.actorName || 'SYSTEM'}</span>
                        {isOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                      </div>
                    </div>

                    <p className="text-xs sm:text-sm text-[#17181c] font-medium">
                      {log.message}
                    </p>
                  </button>

                  {isOpen && (
                    <div className="px-5 pb-3.5 pt-1 bg-[#f8fafc] border-t border-dashed border-[#e5e7eb] text-xs space-y-2">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 font-mono text-[11px] text-[#4a4f59]">
                        <div>
                          <span className="text-[#8a8d96]">Source Addr: </span>
                          <span className="text-[#17181c]">{log.sourceAddr || '--'}</span>
                        </div>
                        <div>
                          <span className="text-[#8a8d96]">Worker / FD: </span>
                          <span className="text-[#17181c]">{log.workerInfo || '--'}</span>
                        </div>
                        <div>
                          <span className="text-[#8a8d96]">Actor ID / Item: </span>
                          <span className="text-[#17181c]">
                            {log.actorId ? `User#${log.actorId}` : 'System'} · {log.item?.title || '--'}
                          </span>
                        </div>
                      </div>
                      {formattedDetails && (
                        <pre className="p-3 rounded-xl bg-[#17181c] text-[#e5e7eb] font-mono text-[11px] overflow-x-auto leading-relaxed">
                          {formattedDetails}
                        </pre>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
