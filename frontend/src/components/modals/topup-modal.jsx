import React, { useState } from 'react';
import { CreditCard, Phone, Lock, X, Wallet } from 'lucide-react';
import { apiRequest, formatVND } from '../../config/api';
import { useAuth } from '../../context/AuthContext';

export function TopupModal({ isOpen, onClose }) {
  const { token, user, refreshMe } = useAuth();
  const [cardNumber, setCardNumber] = useState('4111 2222 3333 4444');
  const [phone, setPhone] = useState(user?.phone || '0901234567');
  const [pin, setPin] = useState('');
  const [amount, setAmount] = useState('500000000');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');

  if (!isOpen) return null;

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setSuccessMsg('');
    setLoading(true);
    try {
      const res = await apiRequest(
        '/auth/topup',
        'POST',
        { cardNumber, phone, pin, amount: Number(amount) },
        token
      );
      await refreshMe();
      setSuccessMsg(res.message || `Đã nạp ${formatVND(Number(amount))} thành công!`);
      setPin('');
      setTimeout(() => {
        setSuccessMsg('');
        onClose();
      }, 900);
    } catch (err) {
      setError(err.message || 'Nạp tiền thất bại');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white rounded-[24px] border border-[#e5e7eb] max-w-md w-full overflow-hidden shadow-xl">
        <div className="px-6 py-4 border-b border-[#e5e7eb] flex items-center justify-between bg-[#fafafa]">
          <div className="flex items-center gap-2">
            <Wallet className="w-4 h-4 text-[#1b9e52]" />
            <h3 className="text-base font-bold text-[#17181c]">Nạp Tiền Vào Ví Đấu Giá</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-white border border-[#e5e7eb] flex items-center justify-center text-[#4a4f59] hover:text-[#17181c] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-4">
          <div className="rounded-xl bg-[#f6f8fb] border border-[#e5e7eb] px-4 py-2.5 flex items-center justify-between text-xs">
            <span className="text-[#5b606b]">Số dư hiện tại:</span>
            <span className="font-mono font-bold text-[#1b9e52]">{formatVND(user?.balance || 0)}</span>
          </div>

          {error && <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs">{error}</div>}
          {successMsg && <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs">{successMsg}</div>}

          <div>
            <label className="block text-xs font-semibold text-[#17181c] mb-1">Số thẻ ngân hàng</label>
            <div className="relative">
              <CreditCard className="w-4 h-4 text-[#8a8d96] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                required
                value={cardNumber}
                onChange={(e) => setCardNumber(e.target.value)}
                placeholder="4111 2222 3333 4444"
                className="w-full pl-9 pr-3 py-2.5 rounded-xl border border-[#e5e7eb] text-sm font-mono focus:outline-none focus:border-[#17181c]"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-[#17181c] mb-1">Số điện thoại</label>
              <div className="relative">
                <Phone className="w-4 h-4 text-[#8a8d96] absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  required
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="0901234567"
                  className="w-full pl-9 pr-3 py-2.5 rounded-xl border border-[#e5e7eb] text-sm font-mono focus:outline-none focus:border-[#17181c]"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-[#17181c] mb-1">Mã PIN (6 số)</label>
              <div className="relative">
                <Lock className="w-4 h-4 text-[#8a8d96] absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="password"
                  required
                  maxLength={6}
                  value={pin}
                  onChange={(e) => setPin(e.target.value)}
                  placeholder="123456"
                  className="w-full pl-9 pr-3 py-2.5 rounded-xl border border-[#e5e7eb] text-sm font-mono focus:outline-none focus:border-[#17181c]"
                />
              </div>
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-[#17181c] mb-1">Số tiền muốn nạp (VNĐ)</label>
            <input
              type="number"
              required
              min={10000}
              step={10000}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              className="w-full px-3 py-2.5 rounded-xl border border-[#e5e7eb] text-sm font-mono font-semibold focus:outline-none focus:border-[#17181c]"
            />
          </div>

          <button
            type="submit"
            disabled={loading}
            className="w-full py-2.5 rounded-full bg-[#17181c] text-white text-sm font-semibold hover:bg-[#2a2c33] transition-colors disabled:opacity-50 cursor-pointer"
          >
            {loading ? 'Đang xử lý...' : 'Xác Nhận Nạp Tiền'}
          </button>
        </form>
      </div>
    </div>
  );
}
