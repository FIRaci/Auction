import React, { useEffect, useState } from 'react';
import { Award, Clock, TrendingUp, X } from 'lucide-react';
import { apiRequest, formatVND } from '../../config/api';

function formatTimeFull(iso) {
  if (!iso) return '--';
  return new Date(iso).toLocaleString('vi-VN', { hour12: false });
}

export function ItemPriceTimelineModal({ itemId, onClose }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!itemId) return undefined;
    let active = true;

    async function load() {
      setLoading(true);
      setError('');
      try {
        const res = await apiRequest(`/items/${itemId}/timeline`, 'GET');
        if (active) setData(res.data);
      } catch (err) {
        if (active) setError(err.message || 'Không thể tải lịch sử tăng giá.');
      } finally {
        if (active) setLoading(false);
      }
    }

    load();
    return () => {
      active = false;
    };
  }, [itemId]);

  if (!itemId) return null;

  const item = data?.item;
  const summary = data?.summary;
  const steps = data?.priceSteps || [];
  const logs = data?.eventLogs || [];

  return (
    <div className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white rounded-[24px] border border-[#e5e7eb] max-w-2xl w-full max-h-[88vh] flex flex-col overflow-hidden shadow-xl">
        <div className="px-6 py-4 border-b border-[#e5e7eb] flex items-center justify-between gap-3 bg-[#fafafa]">
          <div className="min-w-0">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-[#004680] flex items-center gap-1.5">
              <TrendingUp className="w-3.5 h-3.5" />
              Hành trình Đẩy giá & Kết quả Phiên
            </p>
            <h3 className="text-base sm:text-lg font-semibold text-[#17181c] truncate mt-0.5">
              {item ? item.title : `Vật phẩm #${itemId}`}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-9 h-9 rounded-full bg-white border border-[#e5e7eb] flex items-center justify-center text-[#4a4f59] hover:text-[#17181c]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-6 overflow-y-auto space-y-5">
          {loading ? (
            <div className="py-10 text-center text-sm text-[#666b75]">Đang tải biên bản đẩy giá...</div>
          ) : error ? (
            <div className="p-4 rounded-xl bg-red-50 text-red-700 text-sm">{error}</div>
          ) : (
            <>
              {/* Summary Bar */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="rounded-xl bg-[#fafafa] border border-[#eceef2] p-3">
                  <p className="text-[11px] text-[#666b75]">Giá khởi điểm</p>
                  <p className="font-mono text-sm font-bold text-[#17181c] mt-0.5">
                    {formatVND(item.startingPrice)}
                  </p>
                </div>
                <div className="rounded-xl bg-[#fafafa] border border-[#eceef2] p-3">
                  <p className="text-[11px] text-[#666b75]">
                    {item.status === 'SOLD' ? 'Giá chốt cuối' : 'Giá hiện tại'}
                  </p>
                  <p className="font-mono text-sm font-bold text-[#1b9e52] mt-0.5">
                    {formatVND(item.soldPrice || item.currentPrice)}
                  </p>
                </div>
                <div className="rounded-xl bg-[#fafafa] border border-[#eceef2] p-3">
                  <p className="text-[11px] text-[#666b75]">Tổng lượt trả giá</p>
                  <p className="font-mono text-sm font-bold text-[#17181c] mt-0.5">
                    {summary.totalBids} lượt (+{summary.increasePct}%)
                  </p>
                </div>
                <div className="rounded-xl bg-[#fafafa] border border-[#eceef2] p-3">
                  <p className="text-[11px] text-[#666b75]">Người thắng / Dẫn đầu</p>
                  <p className="text-xs font-semibold text-[#17181c] truncate mt-0.5">
                    {item.winner?.fullName || steps[0]?.bidder?.fullName || 'Chưa có'}
                  </p>
                </div>
              </div>

              {item.status === 'SOLD' && item.winner && (
                <div className="rounded-xl bg-[#e2f8ea] border border-[#b8eccb] px-4 py-3 flex items-center gap-3 text-sm text-[#126b37]">
                  <Award className="w-5 h-5 shrink-0" />
                  <span>
                    Đã chốt ({item.soldType === 'BUY_NOW' ? 'Mua ngay' : 'Gõ búa 3 lần'}):{' '}
                    <strong>{item.winner.fullName}</strong> thắng ở mức{' '}
                    <strong className="font-mono">{formatVND(item.soldPrice)}</strong> lúc{' '}
                    {formatTimeFull(item.soldAt)}.
                  </span>
                </div>
              )}

              {/* Chronological Price Steps */}
              <div className="space-y-2">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-[#4a4f59]">
                  Chi tiết từng bước đẩy giá ({steps.length})
                </h4>
                {steps.length === 0 ? (
                  <p className="text-xs text-[#666b75] py-3">Chưa có lượt đặt giá nào cho vật phẩm này.</p>
                ) : (
                  <div className="divide-y divide-[#eceef2] border border-[#e5e7eb] rounded-xl overflow-hidden">
                    {steps.map((s) => (
                      <div key={s.bidId} className="px-4 py-3 flex items-center justify-between gap-3 bg-white">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-[#f6f6f6] text-[#4a4f59]">
                              Bước #{s.step}
                            </span>
                            <span className="text-sm font-semibold text-[#17181c] truncate">
                              {s.bidder?.fullName || s.bidder?.email}
                            </span>
                          </div>
                          <p className="text-[11px] font-mono text-[#666b75] mt-0.5 flex items-center gap-1">
                            <Clock className="w-3 h-3" />
                            {formatTimeFull(s.createdAt)} · +{formatVND(s.deltaFromPrevious)} so với bước trước
                          </p>
                        </div>
                        <span className="font-mono text-sm font-bold text-[#17181c] shrink-0">
                          {formatVND(s.amount)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Event Milestones */}
              {logs.length > 0 && (
                <div className="space-y-2">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-[#4a4f59]">
                    Nhật ký gọi giá & chốt phiên ({logs.length})
                  </h4>
                  <div className="space-y-1.5">
                    {logs.map((l) => (
                      <div key={l.id} className="text-xs bg-[#fafafa] border border-[#eceef2] rounded-lg px-3 py-2 flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-white border border-[#e5e7eb] mr-2">
                            {l.transport} · {l.eventType}
                          </span>
                          <span className="text-[#17181c]">{l.message}</span>
                        </div>
                        <span className="font-mono text-[10px] text-[#666b75] shrink-0">
                          {formatTimeFull(l.createdAt)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
