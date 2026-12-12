const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const prisma = require('../config/prisma');
const { JWT_SECRET } = require('../middlewares/auth');
const auditLogService = require('../services/auditLogService');

const HTTP_LOGIN_MAX_ATTEMPTS = 10;
const HTTP_LOGIN_WINDOW_MS = 60 * 1000;
const httpLoginLimiter = new Map(); // "ip|email" -> { count, resetAt }

function checkHttpLoginLimit(key) {
  const now = Date.now();
  if (httpLoginLimiter.size > 5000) {
    for (const [k, v] of httpLoginLimiter.entries()) {
      if (v.resetAt <= now) httpLoginLimiter.delete(k);
    }
    if (httpLoginLimiter.size > 5000) {
      const oldest = httpLoginLimiter.keys().next().value;
      if (oldest !== undefined) httpLoginLimiter.delete(oldest);
    }
  }
  const entry = httpLoginLimiter.get(key);
  if (!entry || entry.resetAt <= now) return { blocked: false, waitSec: 0 };
  if (entry.count >= HTTP_LOGIN_MAX_ATTEMPTS) {
    return { blocked: true, waitSec: Math.ceil((entry.resetAt - now) / 1000) };
  }
  return { blocked: false, waitSec: 0 };
}

function recordHttpLoginFailure(key) {
  const now = Date.now();
  const entry = httpLoginLimiter.get(key);
  if (!entry || entry.resetAt <= now) {
    httpLoginLimiter.set(key, { count: 1, resetAt: now + HTTP_LOGIN_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

async function register(req, res) {
  try {
    const { email, password, fullName, phone } = req.body;

    if (!email || !password || !fullName) {
      return res.status(400).json({ success: false, message: 'Vui lòng cung cấp email, mật khẩu và họ tên' });
    }

    const existingUser = await prisma.user.findUnique({ where: { email } });
    if (existingUser) {
      return res.status(400).json({ success: false, message: 'Email này đã được sử dụng trên hệ thống' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const user = await prisma.user.create({
      data: {
        email,
        passwordHash,
        fullName,
        phone: phone || null,
        role: 'MEMBER',
        balance: 500000000, // Tặng 500 triệu VNĐ mặc định để trải nghiệm đấu giá
      },
      select: {
        id: true,
        email: true,
        fullName: true,
        phone: true,
        role: true,
        balance: true,
        createdAt: true,
      },
    });

    const token = jwt.sign({ userId: user.id, email: user.email, role: user.role }, JWT_SECRET, {
      expiresIn: '7d',
    });

    await auditLogService.logEvent({
      eventType: 'AUTH_REGISTER',
      transport: 'HTTP',
      actor: user,
      sourceAddr: req.ip,
      message: `Tài khoản mới đăng ký: ${user.fullName} (${user.email})`,
    });

    return res.status(201).json({
      success: true,
      message: 'Đăng ký tài khoản thành công',
      data: { user, token },
    });
  } catch (error) {
    console.error('Lỗi register:', error);
    return res.status(500).json({ success: false, message: 'Lỗi máy chủ khi đăng ký' });
  }
}

async function login(req, res) {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Vui lòng nhập email và mật khẩu' });
    }

    const rateKey = `${req.ip || 'unknown'}|${String(email).trim().toLowerCase()}`;
    const rateStatus = checkHttpLoginLimit(rateKey);
    if (rateStatus.blocked) {
      return res.status(429).json({
        success: false,
        message: `Thử đăng nhập sai quá nhiều lần. Vui lòng thử lại sau ${rateStatus.waitSec} giây.`,
      });
    }

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      recordHttpLoginFailure(rateKey);
      await auditLogService.logEvent({
        eventType: 'AUTH_LOGIN_FAILED',
        severity: 'SECURITY',
        transport: 'HTTP',
        sourceAddr: req.ip,
        message: `Đăng nhập thất bại: email không tồn tại (${email})`,
      });
      return res.status(401).json({ success: false, message: 'Email hoặc mật khẩu không chính xác' });
    }

    const isMatch = await bcrypt.compare(password, user.passwordHash);
    if (!isMatch) {
      recordHttpLoginFailure(rateKey);
      await auditLogService.logEvent({
        eventType: 'AUTH_LOGIN_FAILED',
        severity: 'SECURITY',
        transport: 'HTTP',
        actor: { id: user.id, email: user.email, fullName: user.fullName },
        sourceAddr: req.ip,
        message: `Đăng nhập thất bại: sai mật khẩu (${email})`,
      });
      return res.status(401).json({ success: false, message: 'Email hoặc mật khẩu không chính xác' });
    }

    httpLoginLimiter.delete(rateKey);

    const token = jwt.sign({ userId: user.id, email: user.email, role: user.role }, JWT_SECRET, {
      expiresIn: '7d',
    });

    await auditLogService.logEvent({
      eventType: 'AUTH_LOGIN',
      transport: 'HTTP',
      actor: user,
      sourceAddr: req.ip,
      message: `${user.fullName} (${user.role}) đăng nhập qua HTTP API`,
    });

    const safeUser = {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      phone: user.phone,
      role: user.role,
      balance: user.balance,
      createdAt: user.createdAt,
    };

    return res.json({
      success: true,
      message: 'Đăng nhập thành công',
      data: { user: safeUser, token },
    });
  } catch (error) {
    console.error('Lỗi login:', error);
    return res.status(500).json({ success: false, message: 'Lỗi máy chủ khi đăng nhập' });
  }
}

async function getMe(req, res) {
  try {
    const activeParticipant = await prisma.roomParticipant.findUnique({
      where: { userId: req.user.id },
      include: {
        room: {
          select: { id: true, title: true, code: true, status: true },
        },
      },
    });

    return res.json({
      success: true,
      data: {
        user: req.user,
        currentRoom: activeParticipant ? activeParticipant.room : null,
      },
    });
  } catch (error) {
    console.error('Lỗi getMe:', error);
    return res.status(500).json({ success: false, message: 'Lỗi máy chủ khi lấy thông tin người dùng' });
  }
}

module.exports = {
  register,
  login,
  getMe,
};

