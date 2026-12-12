import React from 'react';
import { motion } from 'motion/react';
import { Award, CheckCircle2, Gavel, Sparkles, X, XCircle } from 'lucide-react';
import { formatVND } from '../../config/api';

export function WinnerSpotlightBanner({ announcement, onDismiss }) {
  if (!announcement) return null;

  const isSold = announcement.result === 'SOLD';
  const startingPrice = Number(announcement.startingPrice) || 0;
  const soldPrice = Number(announcement.soldPrice) || 0;
  const surgePct =
    isSold && startingPrice > 0 && soldPrice > startingPrice
      ? (((soldPrice - startingPrice) / startingPrice) * 100).toFixed(1)
      : null;

  return (
    <motion.div
      initial={{ opacity: 0, y: -12, scale: 0.99 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      className={`rounded-[22px] border p-5 sm:p-6 shadow-sm relative overflow-hidden ${
        isSold
          ? 'bg-gradient-to-r from-[#ecfdf3] via-[#f4fbf7] to-[#eef5ff] border-[#a7e6be]'
          : 'bg-[#fafafa] border-[#e5e7eb]'
      }`}
    >
      <button
        type="button"
        onClick={onDismiss}
        className="absolute top-4 right-4 w-8 h-8 rounded-full bg-white/80 hover:bg-white border border-[#e5e7eb] flex items-center justify-center text-[#4a4f59]"
        aria-label="Đóng thông báo"
      >
        <X className="w-4 h-4" />
      </button>

      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pr-8">
        <div className="flex items-start gap-4">
          <div
            className={`w-12 h-12 rounded-2xl flex items-center justify-center shrink-0 ${
              isSold ? 'bg-[#1b9e52] text-white' : 'bg-[#e5e7eb] text-[#4a4f59]'
            }`}
          >
            {isSold ? <Award className="w-6 h-6" /> : <XCircle className="w-6 h-6" />}
          </div>

          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`text-[11px] font-semibold uppercase tracking-wider px-2.5 py-0.5 rounded-full inline-flex items-center gap-1 ${
                  isSold ? 'bg-[#1b9e52] text-white' : 'bg-[#666b75] text-white'
                }`}
              >
                {announcement.soldType === 'BUY_NOW' ? (
                  <>
                    <Sparkles className="w-3 h-3" />
                    CHỐT GIÁ MUA NGAY
                  </>
                ) : isSold ? (
                  <>
                    <Gavel className="w-3 h-3" />
                    GÕ BÚA THẮNG CUỘC
                  </>
                ) : (
                  'KẾT THÚC KHÔNG CÓ GIÁ TRẢ'
                )}
              </span>

              {announcement.bidCount > 0 && (
                <span className="text-xs font-mono text-[#4a4f59]">
                  {announcement.bidCount} lượt đẩy giá
                </span>
              )}
            </div>

            <h3 className="text-lg sm:text-xl font-semibold text-[#17181c]">
              {isSold
                ? `Chúc mừng ${announcement.winnerName} đã sở hữu vật phẩm!`
                : `Lô "${announcement.itemTitle}" chưa có người đặt giá`}
            </h3>

            <p className="text-xs sm:text-sm text-[#4a4f59]">
              {isSold ? (
                <>
                  Lô <strong>{announcement.itemTitle}</strong> đã được chốt hợp lệ và đang tự động chuyển sang lô tiếp theo trong hàng đợi FIFO.
                </>
              ) : (
                'Hết chu kỳ 3 lần thông báo không có lượt đặt giá. Hệ thống đang chuyển sang lô tiếp theo.'
              )}
            </p>
          </div>
        </div>

        {isSold && (
          <div className="bg-white rounded-2xl border border-[#ccebd7] px-5 py-3.5 shrink-0 min-w-[210px]">
            <p className="text-[11px] uppercase tracking-wider font-semibold text-[#126b37] flex items-center gap-1">
              <CheckCircle2 className="w-3.5 h-3.5" />
              Giá chốt chính thức
            </p>
            <p className="text-xl sm:text-2xl font-bold font-mono text-[#17181c] tabular-nums mt-0.5">
              {formatVND(soldPrice)}
            </p>
            {surgePct && Number(surgePct) > 0 && (
              <p className="text-[11px] font-mono text-[#1b9e52] mt-0.5">
                +{surgePct}% so với giá khởi điểm ({formatVND(startingPrice)})
              </p>
            )}
          </div>
        )}
      </div>
    </motion.div>
  );
}
