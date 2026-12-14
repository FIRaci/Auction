/**
 * RoyalAuction Cross-Platform Network Protocol & LTM Primitives
 * Supports POSIX (Linux/macOS) and Windows (MinGW / Winsock2).
 */
#ifndef RA_PROTOCOL_H
#define RA_PROTOCOL_H

#ifdef _WIN32
  #ifndef _WIN32_WINNT
    #define _WIN32_WINNT 0x0600
  #endif
  #include <winsock2.h>
  #include <ws2tcpip.h>
  #include <windows.h>
  #include <process.h>
  #include <io.h>
  #include <conio.h>
  typedef SOCKET sock_t;
  typedef int socklen_t;
  #define INVALID_SOCK INVALID_SOCKET
  #define CLOSE_SOCK(s) closesocket(s)
  #define SLEEP_MS(ms) Sleep(ms)
  #define GET_PID() ((int)GetCurrentProcessId())
  #define GET_TID() ((unsigned long)GetCurrentThreadId())

  #ifndef POLLIN
    typedef struct pollfd {
      SOCKET fd;
      SHORT events;
      SHORT revents;
    } WSAPOLLFD, *LPWSAPOLLFD;
    #define POLLIN   0x0100
    #define POLLOUT  0x0010
    #define POLLERR  0x0001
    #define POLLHUP  0x0002
    #define POLLNVAL 0x0004
  #endif
#else
  #include <sys/types.h>
  #include <sys/socket.h>
  #include <sys/uio.h>
  #include <sys/select.h>
  #include <sys/wait.h>
  #include <sys/file.h>
  #include <netinet/in.h>
  #include <netinet/tcp.h>
  #include <arpa/inet.h>
  #include <netdb.h>
  #include <poll.h>
  #include <fcntl.h>
  #include <unistd.h>
  #include <signal.h>
  #include <pthread.h>
  typedef int sock_t;
  #define INVALID_SOCK (-1)
  #define CLOSE_SOCK(s) close(s)
  #define SLEEP_MS(ms) usleep((ms) * 1000)
  #define GET_PID() ((int)getpid())
  #define GET_TID() ((unsigned long)pthread_self())
#endif

#include <stdint.h>
#include <stddef.h>

#define RA_MAGIC_0        0x52  /* 'R' */
#define RA_MAGIC_1        0x41  /* 'A' */
#define RA_HEADER_SIZE    5
#define RA_MAX_PAYLOAD    32768
#define RA_BUF_CAP        65536

/* Opcodes aligned 1:1 with backend/src/network/protocolConstants.js */
#define OP_PING           0x01
#define OP_AUTH_LOGIN     0x02
#define OP_LIST_ROOMS     0x03
#define OP_JOIN_ROOM      0x04
#define OP_LEAVE_ROOM     0x05
#define OP_ROOM_STATUS    0x06
#define OP_PLACE_BID      0x07
#define OP_BUY_NOW        0x08
#define OP_SELL_ITEM      0x09
#define OP_ADMIN_CMD      0x0A
#define OP_AUTH_REGISTER  0x0B
#define OP_AUTH_LOGOUT    0x0C
#define OP_USER_PROFILE   0x0D
#define OP_CREATE_ROOM    0x0E
#define OP_START_ROOM     0x0F
#define OP_TOPUP          0x10

#define OP_RESPONSE_OK    0x81
#define OP_RESPONSE_ERR   0x82
#define OP_EVENT_PUSH     0x83

typedef enum {
  FSM_CONNECTED = 0,
  FSM_AUTHENTICATED = 1,
  FSM_IN_ROOM = 2
} ClientFsmState;

int net_init(void);
void net_cleanup(void);
int net_set_nonblocking(sock_t fd, int enabled);
int net_set_nodelay(sock_t fd);
int net_set_reuseaddr(sock_t fd);
int net_would_block(void);

int send_all(sock_t sock, const void *buf, size_t len);
int encode_ra_frame_buf(uint8_t *dst, size_t dst_cap, uint8_t opcode, const char *payload, uint16_t len);
int send_ra_frame(sock_t sock, uint8_t opcode, const char *payload, uint16_t len);

/* Extract one complete RA binary frame from an accumulating stream buffer.
 * Returns: 1 (extracted), 0 (need more bytes), -1 (protocol error). */
int ra_try_extract_frame(uint8_t *buf, size_t *buf_len, uint8_t *out_opcode,
                         char *out_payload, uint16_t *out_len, size_t max_out);

sock_t net_connect_tcp(const char *host, const char *port);
int net_poll(struct pollfd *fds, unsigned long nfds, int timeout_ms);
int net_is_ipv4(const char *str, struct in_addr *out_addr);
const char *net_format_ipv4(struct in_addr addr, char *buf, size_t cap);
int net_resolve_dns(const char *param, char *out_buf, size_t out_cap);
void log_audit_locked(const char *filepath, const char *fmt, ...);
const char *opcode_name(uint8_t op);

#endif
