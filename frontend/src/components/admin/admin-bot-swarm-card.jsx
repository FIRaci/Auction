import React, { useEffect, useState } from 'react';
import { Bot, Play, Square, Users } from 'lucide-react';
import { apiRequest } from '../../config/api';
import { useAuth } from '../../context/AuthContext';

export function AdminBotSwarmCard({ rooms = [], initialSwarm = null, onSwarmChanged }) {
  const { token } = useAuth();
  const availableRooms = rooms.filter((r) => r.status !== 'ENDED');
  const [selectedRoomId, setSelectedRoomId] = useState(
    availableRooms[0]?.id ? String(availableRooms[0].id) : ''
  );
  const [botCount, setBotCount] = useState(5);
  const [intensity, setIntensity] = useState('FAST');
  const [swarmStatus, setSwarmStatus] = useState(initialSwarm);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  useEffect(() => {
    if (initialSwarm) setSwarmStatus(initialSwarm);
  }, [initialSwarm]);

  useEffect(() => {
    if (!selectedRoomId && availableRooms[0]?.id) {
      setSelectedRoomId(String(availableRooms[0].id));
    }
  }, [availableRooms, selectedRoomId]);

  const handleStart = async () => {
    if (!selectedRoomId || !token) return;
    setBusy(true);
    setMsg('');
    try {
      const res = await apiRequest(
        '/admin/swarm/start',
        'POST',
        { roomId: selectedRoomId, botCount: Number(botCount), intensity },
        token
      );
      setSwarmStatus(res.data);
      setMsg(res.message || 'Đã bật Bot Simulator.');
      if (onSwarmChanged) onSwarmChanged();
    } catch (err) {
      setMsg(err.message || 'Không thể bật Bot Simulator.');
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async (roomId = null) => {
    if (!token) return;
    setBusy(true);
    setMsg('');
    try {
      const res = await apiRequest('/admin/swarm/stop', 'POST', roomId ? { roomId } : {}, token);
      setSwarmStatus(res.data);
      setMsg(res.message || 'Đã dừng Bot Simulator.');
      if (onSwarmChanged) onSwarmChanged();
    } catch (err) {
      setMsg(err.message || 'Không thể dừng Simulator.');
    } finally {
      setBusy(false);
    }
  };

  const activeSwarms = swarmStatus?.swarms || [];

  return (
    <div className="bg-white rounded-[20px] border border-[#e5e7eb] p-5 space-y-4">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-[#17181c] text-white flex items-center justify-center shrink-0">
            <Bot className="w-5 h-5" />
          </div>
          <div>
            <h3 className="text-sm sm:text-base font-semibold text-[#17181c]">
              Kích hoạt Sàn Sôi Động (Multi-Client TCP Binary Bot Swarm)
            </h3>
            <p className="text-xs text-[#4a4f59] mt-0.5">
              Sinh N kết nối TCP Socket thật (`:5001`) cho các Nhà Sưu Tầm Ảo với chiến lược Early / Momentum / Call-2-3 Sniper để đẩy giá real-time, ghi log & thử tải LTM.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={selectedRoomId}
            onChange={(e) => setSelectedRoomId(e.target.value)}
            className="text-xs bg-[#fafafa] border border-[#e5e7eb] rounded-xl px-3 py-2 text-[#17181c]"
          >
            {availableRooms.map((r) => (
              <option key={r.id} value={r.id}>
                #{r.id} · {r.code} ({r.status})
              </option>
            ))}
          </select>

          <select
            value={botCount}
            onChange={(e) => setBotCount(Number(e.target.value))}
            className="text-xs bg-[#fafafa] border border-[#e5e7eb] rounded-xl px-2.5 py-2 text-[#17181c]"
          >
            <option value={3}>3 Bot TCP</option>
            <option value={5}>5 Bot TCP</option>
            <option value={8}>8 Bot TCP</option>
          </select>

          <select
            value={intensity}
            onChange={(e) => setIntensity(e.target.value)}
            className="text-xs bg-[#fafafa] border border-[#e5e7eb] rounded-xl px-2.5 py-2 text-[#17181c]"
          >
            <option value="FAST">Nhịp nhanh (1-2.5s)</option>
            <option value="NORMAL">Nhịp tiêu chuẩn (2-5s)</option>
          </select>

          <button
            type="button"
            disabled={busy || !selectedRoomId}
            onClick={handleStart}
            className="px-4 py-2 rounded-full text-xs font-semibold bg-[#1b9e52] text-white hover:bg-[#158343] inline-flex items-center gap-1.5 disabled:opacity-50"
          >
            <Play className="w-3.5 h-3.5" />
            Bắt đầu đấu giá
          </button>

          {activeSwarms.length > 0 && (
            <button
              type="button"
              disabled={busy}
              onClick={() => handleStop()}
              className="px-4 py-2 rounded-full text-xs font-semibold bg-red-50 text-red-700 border border-red-200 hover:bg-red-100 inline-flex items-center gap-1.5"
            >
              <Square className="w-3 h-3" />
              Dừng tất cả
            </button>
          )}
        </div>
      </div>

      {msg && (
        <p className="text-xs font-mono text-[#004680] bg-[#e8f3fe] px-3 py-2 rounded-lg">
          {msg}
        </p>
      )}

      {activeSwarms.length > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-2 border-t border-dashed border-[#e5e7eb]">
          {activeSwarms.map((sw) => (
            <div key={sw.roomId} className="rounded-xl bg-[#fafafa] border border-[#eceef2] p-3 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-[#17181c] flex items-center gap-1.5">
                  <Users className="w-3.5 h-3.5 text-[#1b9e52]" />
                  Phòng #{sw.roomId} ({sw.roomCode}) · {sw.botCount} TCP sockets
                </p>
                <p className="text-[11px] font-mono text-[#4a4f59] mt-0.5">
                  Đã đẩy: {sw.totalBidsPlaced} lượt · Port :{sw.tcpPort} · Nhịp: {sw.intensity}
                </p>
              </div>
              <button
                type="button"
                onClick={() => handleStop(sw.roomId)}
                className="px-3 py-1.5 rounded-full text-xs font-medium bg-white border border-[#e5e7eb] hover:bg-red-50 hover:text-red-700 shrink-0"
              >
                Dừng
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
