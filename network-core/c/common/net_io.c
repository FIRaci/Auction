/**
 * Shared Low-Level Network & Advanced I/O Primitives
 * - Reliable stream I/O (send_all / stream buffer framing)
 * - Non-blocking socket setup & TCP_NODELAY
 * - DNS Resolver via getaddrinfo / getnameinfo (HW2)
 * - File-locked timestamped audit logging (HW1 & HW6)
 */
#include "protocol.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdarg.h>
#include <errno.h>
#include <time.h>

int net_init(void) {
#ifdef _WIN32
  WSADATA wsa;
  return WSAStartup(MAKEWORD(2, 2), &wsa) == 0 ? 0 : -1;
#else
  signal(SIGPIPE, SIG_IGN);
  return 0;
#endif
}

void net_cleanup(void) {
#ifdef _WIN32
  WSACleanup();
#endif
}

int net_would_block(void) {
#ifdef _WIN32
  int err = WSAGetLastError();
  return (err == WSAEWOULDBLOCK || err == WSAEINPROGRESS);
#else
  return (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINPROGRESS);
#endif
}

int net_set_nonblocking(sock_t fd, int enabled) {
#ifdef _WIN32
  u_long mode = enabled ? 1UL : 0UL;
  return ioctlsocket(fd, FIONBIO, &mode);
#else
  int flags = fcntl(fd, F_GETFL, 0);
  if (flags < 0) return -1;
  if (enabled) flags |= O_NONBLOCK;
  else flags &= ~O_NONBLOCK;
  return fcntl(fd, F_SETFL, flags);
#endif
}

int net_set_nodelay(sock_t fd) {
  int flag = 1;
  return setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, (const char *)&flag, sizeof(flag));
}

int net_set_reuseaddr(sock_t fd) {
  int flag = 1;
  return setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, (const char *)&flag, sizeof(flag));
}

int send_all(sock_t sock, const void *buf, size_t len) {
  const char *p = (const char *)buf;
  size_t total = 0;
  int retries = 0;
  while (total < len) {
    int n = send(sock, p + total, (int)(len - total), 0);
    if (n > 0) {
      total += (size_t)n;
      retries = 0;
    } else if (n < 0 && net_would_block() && retries < 50) {
      SLEEP_MS(2);
      retries++;
    } else {
      return -1;
    }
  }
  return 0;
}

int encode_ra_frame_buf(uint8_t *dst, size_t dst_cap, uint8_t opcode, const char *payload, uint16_t len) {
  size_t total = (size_t)RA_HEADER_SIZE + (size_t)len;
  if (total > dst_cap) return -1;
  dst[0] = RA_MAGIC_0;
  dst[1] = RA_MAGIC_1;
  dst[2] = opcode;
  uint16_t net_len = htons(len);
  memcpy(dst + 3, &net_len, 2);
  if (len > 0 && payload != NULL) {
    memcpy(dst + RA_HEADER_SIZE, payload, len);
  }
  return (int)total;
}

/**
 * Advanced I/O (HW8 Scatter/Gather): Send RA header (5B) + payload in a single
 * vectored I/O syscall using writev() on POSIX or WSASend() on Windows.
 */
int send_ra_frame(sock_t sock, uint8_t opcode, const char *payload, uint16_t len) {
  uint8_t header[RA_HEADER_SIZE];
  header[0] = RA_MAGIC_0;
  header[1] = RA_MAGIC_1;
  header[2] = opcode;
  uint16_t net_len = htons(len);
  memcpy(header + 3, &net_len, 2);

  size_t total = (size_t)RA_HEADER_SIZE + ((payload != NULL) ? (size_t)len : 0);
  size_t sent_total = 0;
  int retries = 0;

  while (sent_total < total) {
#ifdef _WIN32
    WSABUF bufs[2];
    DWORD buf_count = 0;
    if (sent_total < RA_HEADER_SIZE) {
      bufs[buf_count].buf = (CHAR *)(header + sent_total);
      bufs[buf_count].len = (ULONG)(RA_HEADER_SIZE - sent_total);
      buf_count++;
      if (len > 0 && payload != NULL) {
        bufs[buf_count].buf = (CHAR *)payload;
        bufs[buf_count].len = (ULONG)len;
        buf_count++;
      }
    } else {
      size_t payload_off = sent_total - RA_HEADER_SIZE;
      bufs[buf_count].buf = (CHAR *)(payload + payload_off);
      bufs[buf_count].len = (ULONG)(len - payload_off);
      buf_count++;
    }
    DWORD bytes_sent = 0;
    int rc = WSASend(sock, bufs, buf_count, &bytes_sent, 0, NULL, NULL);
    if (rc == 0 && bytes_sent > 0) {
      sent_total += (size_t)bytes_sent;
      retries = 0;
    } else if (rc == SOCKET_ERROR && net_would_block() && retries < 50) {
      SLEEP_MS(2);
      retries++;
    } else {
      return -1;
    }
#else
    struct iovec iov[2];
    int iovcnt = 0;
    if (sent_total < RA_HEADER_SIZE) {
      iov[iovcnt].iov_base = header + sent_total;
      iov[iovcnt].iov_len = RA_HEADER_SIZE - sent_total;
      iovcnt++;
      if (len > 0 && payload != NULL) {
        iov[iovcnt].iov_base = (void *)payload;
        iov[iovcnt].iov_len = len;
        iovcnt++;
      }
    } else {
      size_t payload_off = sent_total - RA_HEADER_SIZE;
      iov[iovcnt].iov_base = (void *)(payload + payload_off);
      iov[iovcnt].iov_len = len - payload_off;
      iovcnt++;
    }
    ssize_t n = writev(sock, iov, iovcnt);
    if (n > 0) {
      sent_total += (size_t)n;
      retries = 0;
    } else if (n < 0 && (net_would_block() || errno == EINTR) && retries < 50) {
      SLEEP_MS(2);
      retries++;
    } else {
      return -1;
    }
#endif
  }
  return 0;
}

int ra_try_extract_frame(uint8_t *buf, size_t *buf_len, uint8_t *out_opcode,
                         char *out_payload, uint16_t *out_len, size_t max_out) {
  if (*buf_len < RA_HEADER_SIZE) return 0;

  if (buf[0] != RA_MAGIC_0 || buf[1] != RA_MAGIC_1) {
    return -1;
  }

  uint16_t net_len = 0;
  memcpy(&net_len, buf + 3, 2);
  uint16_t plen = ntohs(net_len);

  if (plen > RA_MAX_PAYLOAD || plen >= max_out) {
    return -1;
  }

  size_t total = (size_t)RA_HEADER_SIZE + (size_t)plen;
  if (*buf_len < total) {
    return 0;
  }

  *out_opcode = buf[2];
  *out_len = plen;
  if (plen > 0) {
    memcpy(out_payload, buf + RA_HEADER_SIZE, plen);
  }
  out_payload[plen] = '\0';

  size_t remain = *buf_len - total;
  if (remain > 0) {
    memmove(buf, buf + total, remain);
  }
  *buf_len = remain;
  return 1;
}

sock_t net_connect_tcp(const char *host, const char *port) {
  struct addrinfo hints, *res = NULL, *rp = NULL;
  memset(&hints, 0, sizeof(hints));
  hints.ai_family = AF_INET;
  hints.ai_socktype = SOCK_STREAM;

  if (getaddrinfo(host, port, &hints, &res) != 0) {
    return INVALID_SOCK;
  }

  sock_t s = INVALID_SOCK;
  for (rp = res; rp != NULL; rp = rp->ai_next) {
    s = socket(rp->ai_family, rp->ai_socktype, rp->ai_protocol);
    if (s == INVALID_SOCK) continue;
    if (connect(s, rp->ai_addr, (int)rp->ai_addrlen) == 0) {
      net_set_nodelay(s);
      break;
    }
    CLOSE_SOCK(s);
    s = INVALID_SOCK;
  }

  freeaddrinfo(res);
  return s;
}

int net_poll(struct pollfd *fds, unsigned long nfds, int timeout_ms) {
#ifdef _WIN32
  typedef int (WSAAPI *PFN_WSAPOLL)(struct pollfd *fdarray, ULONG nfds, INT timeout);
  static PFN_WSAPOLL pWSAPoll = NULL;
  static int initialized = 0;
  if (!initialized) {
    HMODULE hMod = GetModuleHandleA("ws2_32.dll");
    if (!hMod) hMod = LoadLibraryA("ws2_32.dll");
    if (hMod) {
      pWSAPoll = (PFN_WSAPOLL)(void *)GetProcAddress(hMod, "WSAPoll");
    }
    initialized = 1;
  }
  if (pWSAPoll) {
    return pWSAPoll(fds, (ULONG)nfds, timeout_ms);
  }
  /* Fallback to select() on legacy Winsock */
  fd_set rfds, efds;
  FD_ZERO(&rfds);
  FD_ZERO(&efds);
  for (unsigned long i = 0; i < nfds; i++) {
    fds[i].revents = 0;
    if (fds[i].events & POLLIN) FD_SET(fds[i].fd, &rfds);
    FD_SET(fds[i].fd, &efds);
  }
  struct timeval tv;
  tv.tv_sec = timeout_ms / 1000;
  tv.tv_usec = (timeout_ms % 1000) * 1000;
  int r = select(0, &rfds, NULL, &efds, timeout_ms >= 0 ? &tv : NULL);
  if (r > 0) {
    for (unsigned long i = 0; i < nfds; i++) {
      if (FD_ISSET(fds[i].fd, &rfds)) fds[i].revents |= POLLIN;
      if (FD_ISSET(fds[i].fd, &efds)) fds[i].revents |= POLLERR;
    }
  }
  return r;
#else
  return poll(fds, (nfds_t)nfds, timeout_ms);
#endif
}

int net_is_ipv4(const char *str, struct in_addr *out_addr) {
  unsigned int a, b, c, d;
  char tail;
  if (sscanf(str, "%u.%u.%u.%u%c", &a, &b, &c, &d, &tail) != 4) return 0;
  if (a > 255 || b > 255 || c > 255 || d > 255) return 0;
  if (out_addr) {
    uint32_t ip_host = (a << 24) | (b << 16) | (c << 8) | d;
    out_addr->s_addr = htonl(ip_host);
  }
  return 1;
}

const char *net_format_ipv4(struct in_addr addr, char *buf, size_t cap) {
  uint32_t ip = ntohl(addr.s_addr);
  snprintf(buf, cap, "%u.%u.%u.%u",
           (unsigned)((ip >> 24) & 0xFF),
           (unsigned)((ip >> 16) & 0xFF),
           (unsigned)((ip >> 8) & 0xFF),
           (unsigned)(ip & 0xFF));
  return buf;
}

int net_resolve_dns(const char *param, char *out_buf, size_t out_cap) {
  struct in_addr addr;
  if (net_is_ipv4(param, &addr)) {
    /* Reverse DNS Lookup: IP -> Hostname */
    struct sockaddr_in sa;
    memset(&sa, 0, sizeof(sa));
    sa.sin_family = AF_INET;
    sa.sin_addr = addr;
    char host[NI_MAXHOST];
    if (getnameinfo((struct sockaddr *)&sa, sizeof(sa), host, sizeof(host), NULL, 0, NI_NAMEREQD) != 0) {
      snprintf(out_buf, out_cap, "IP %s -> Khong tim thay ten mien dao nguoc", param);
      return -1;
    }
    snprintf(out_buf, out_cap, "Reverse DNS [%s] => Hostname: %s", param, host);
    return 0;
  }

  /* Forward DNS Lookup: Hostname -> IPs */
  struct addrinfo hints, *res = NULL, *p = NULL;
  memset(&hints, 0, sizeof(hints));
  hints.ai_family = AF_INET;
  hints.ai_socktype = SOCK_STREAM;
  if (getaddrinfo(param, NULL, &hints, &res) != 0) {
    snprintf(out_buf, out_cap, "Forward DNS [%s] => Khong phan giai duoc", param);
    return -1;
  }

  size_t pos = (size_t)snprintf(out_buf, out_cap, "Forward DNS [%s] => ", param);
  int count = 0;
  for (p = res; p != NULL && pos + 32 < out_cap; p = p->ai_next) {
    struct sockaddr_in *ipv4 = (struct sockaddr_in *)p->ai_addr;
    char ipstr[32];
    net_format_ipv4(ipv4->sin_addr, ipstr, sizeof(ipstr));
    pos += (size_t)snprintf(out_buf + pos, out_cap - pos, "%s%s", count > 0 ? ", " : "", ipstr);
    count++;
  }
  freeaddrinfo(res);
  return 0;
}

void log_audit_locked(const char *filepath, const char *fmt, ...) {
  time_t now = time(NULL);
  struct tm *t = localtime(&now);
  char ts[32];
  strftime(ts, sizeof(ts), "%Y-%m-%dT%H:%M:%S", t);

  char msg[1024];
  va_list args;
  va_start(args, fmt);
  vsnprintf(msg, sizeof(msg), fmt, args);
  va_end(args);

  printf("[%s] [PID:%d TID:%lu] %s\n", ts, GET_PID(), GET_TID(), msg);
  fflush(stdout);

  FILE *fp = fopen(filepath, "a");
  if (!fp) return;

#ifdef _WIN32
  OVERLAPPED ov;
  memset(&ov, 0, sizeof(ov));
  HANDLE hFile = (HANDLE)_get_osfhandle(_fileno(fp));
  LockFileEx(hFile, LOCKFILE_EXCLUSIVE_LOCK, 0, 1, 0, &ov);
  fprintf(fp, "[%s] [PID:%d TID:%lu] %s\n", ts, GET_PID(), GET_TID(), msg);
  fflush(fp);
  UnlockFileEx(hFile, 0, 1, 0, &ov);
#else
  flock(fileno(fp), LOCK_EX);
  fprintf(fp, "[%s] [PID:%d TID:%lu] %s\n", ts, GET_PID(), GET_TID(), msg);
  fflush(fp);
  flock(fileno(fp), LOCK_UN);
#endif
  fclose(fp);
}

const char *opcode_name(uint8_t op) {
  switch (op) {
    case OP_PING:         return "OP_PING";
    case OP_AUTH_LOGIN:   return "OP_AUTH_LOGIN";
    case OP_LIST_ROOMS:   return "OP_LIST_ROOMS";
    case OP_JOIN_ROOM:    return "OP_JOIN_ROOM";
    case OP_LEAVE_ROOM:   return "OP_LEAVE_ROOM";
    case OP_ROOM_STATUS:  return "OP_ROOM_STATUS";
    case OP_PLACE_BID:    return "OP_PLACE_BID";
    case OP_BUY_NOW:      return "OP_BUY_NOW";
    case OP_SELL_ITEM:     return "OP_SELL_ITEM";
    case OP_ADMIN_CMD:     return "OP_ADMIN_CMD";
    case OP_AUTH_REGISTER: return "OP_AUTH_REGISTER";
    case OP_AUTH_LOGOUT:   return "OP_AUTH_LOGOUT";
    case OP_USER_PROFILE:  return "OP_USER_PROFILE";
    case OP_CREATE_ROOM:   return "OP_CREATE_ROOM";
    case OP_START_ROOM:    return "OP_START_ROOM";
    case OP_RESPONSE_OK:   return "OP_RESPONSE_OK";
    case OP_RESPONSE_ERR: return "OP_RESPONSE_ERR";
    case OP_EVENT_PUSH:   return "OP_EVENT_PUSH";
    default:              return "OP_UNKNOWN";
  }
}
