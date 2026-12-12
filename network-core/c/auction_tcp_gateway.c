/**
 * RoyalAuction Cross-Platform C TCP Gateway (Port 5003 -> Backend Core 5001)
 * Showcases LTM Coursework Techniques:
 *   1. I/O Multiplexing: poll() / WSAPoll() across listen_fd, client_fds, upstream_fds
 *   2. Finite State Machine & Partial Stream Framing: recv_buf accumulation per client
 *   3. Multi-Threading: pthread / Win32 Worker Thread Pool inspecting frames & stats
 *   4. Multi-Processing: fork() + pipe() + SIGCHLD zombie reaper (POSIX) / IPC pipe worker (Win)
 *   5. Advanced I/O: Non-blocking sockets (O_NONBLOCK/FIONBIO), TCP_NODELAY, flock/LockFileEx
 */
#include "common/protocol.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_GATEWAY_CLIENTS 64
#define MAX_PENDING_OPS 32
#define LOG_FILE_PATH "c_gateway_audit.log"

typedef struct {
  int active;
  int upstream_connecting;
  sock_t client_fd;
  sock_t upstream_fd;
  char peer_addr[64];
  ClientFsmState state;
  uint8_t pending_ops[MAX_PENDING_OPS];
  int pending_count;
  uint8_t c2s_buf[RA_BUF_CAP];
  size_t c2s_len;
  uint8_t s2c_buf[RA_BUF_CAP];
  size_t s2c_len;
  uint8_t to_upstream_buf[RA_BUF_CAP];
  size_t to_upstream_len;
  uint8_t to_client_buf[RA_BUF_CAP];
  size_t to_client_len;
  unsigned long frames_relayed;
} GatewaySession;

typedef struct {
  int used;
  char line[512];
} AuditJob;

#define JOB_QUEUE_CAP 256
static AuditJob job_queue[JOB_QUEUE_CAP];
static int jq_head = 0, jq_tail = 0, jq_count = 0;
static volatile int g_running = 1;
static int g_pipe_write_fd = -1;

#ifdef _WIN32
static CRITICAL_SECTION jq_lock;
static HANDLE jq_sem;
#else
static pthread_mutex_t jq_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t jq_cond = PTHREAD_COND_INITIALIZER;

static void sigchld_handler(int sig) {
  (void)sig;
  while (waitpid(-1, NULL, WNOHANG) > 0) {}
}
#endif

static void enqueue_audit_job(const char *line) {
#ifdef _WIN32
  EnterCriticalSection(&jq_lock);
  if (jq_count < JOB_QUEUE_CAP) {
    snprintf(job_queue[jq_tail].line, sizeof(job_queue[jq_tail].line), "%s", line);
    jq_tail = (jq_tail + 1) % JOB_QUEUE_CAP;
    jq_count++;
    ReleaseSemaphore(jq_sem, 1, NULL);
  }
  LeaveCriticalSection(&jq_lock);
#else
  pthread_mutex_lock(&jq_lock);
  if (jq_count < JOB_QUEUE_CAP) {
    snprintf(job_queue[jq_tail].line, sizeof(job_queue[jq_tail].line), "%s", line);
    jq_tail = (jq_tail + 1) % JOB_QUEUE_CAP;
    jq_count++;
    pthread_cond_signal(&jq_cond);
  }
  pthread_mutex_unlock(&jq_lock);
#endif
}

#ifndef _WIN32
static void write_ipc_or_file(const char *line) {
  if (g_pipe_write_fd >= 0) {
    char msg[520];
    int n = snprintf(msg, sizeof(msg), "%s\n", line);
    if (write(g_pipe_write_fd, msg, (size_t)n) > 0) return;
  }
  log_audit_locked(LOG_FILE_PATH, "%s", line);
}
#endif

#ifdef _WIN32
static unsigned __stdcall worker_thread_proc(void *arg) {
  int wid = *(int *)arg;
  free(arg);
  while (g_running) {
    WaitForSingleObject(jq_sem, 500);
    while (1) {
      char local[512];
      int has_job = 0;
      EnterCriticalSection(&jq_lock);
      if (jq_count > 0) {
        snprintf(local, sizeof(local), "%s", job_queue[jq_head].line);
        jq_head = (jq_head + 1) % JOB_QUEUE_CAP;
        jq_count--;
        has_job = 1;
      }
      LeaveCriticalSection(&jq_lock);
      if (!has_job) break;
      log_audit_locked(LOG_FILE_PATH, "[WorkerThread #%d] %s", wid, local);
    }
  }
  return 0;
}
#else
static void *worker_thread_proc(void *arg) {
  int wid = *(int *)arg;
  free(arg);
  while (g_running) {
    char local[512];
    pthread_mutex_lock(&jq_lock);
    while (jq_count == 0 && g_running) {
      pthread_cond_wait(&jq_cond, &jq_lock);
    }
    if (!g_running && jq_count == 0) {
      pthread_mutex_unlock(&jq_lock);
      break;
    }
    snprintf(local, sizeof(local), "%s", job_queue[jq_head].line);
    jq_head = (jq_head + 1) % JOB_QUEUE_CAP;
    jq_count--;
    pthread_mutex_unlock(&jq_lock);

    char out[600];
    snprintf(out, sizeof(out), "[Pthread #%d] %s", wid, local);
    write_ipc_or_file(out);
  }
  return NULL;
}
#endif

static void start_forked_audit_process(void) {
#ifndef _WIN32
  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = sigchld_handler;
  sigemptyset(&sa.sa_mask);
  sa.sa_flags = SA_RESTART | SA_NOCLDSTOP;
  sigaction(SIGCHLD, &sa, NULL);

  int fds[2];
  if (pipe(fds) == 0) {
    pid_t pid = fork();
    if (pid == 0) {
      /* Child Process: Audit Log Consumer via POSIX pipe() + flock() */
      close(fds[1]);
      FILE *fp = fdopen(fds[0], "r");
      char line[600];
      while (fp && fgets(line, sizeof(line), fp) != NULL) {
        size_t l = strlen(line);
        if (l > 0 && line[l - 1] == '\n') line[l - 1] = '\0';
        log_audit_locked(LOG_FILE_PATH, "[ForkChild] %s", line);
      }
      if (fp) fclose(fp);
      _exit(0);
    } else if (pid > 0) {
      close(fds[0]);
      g_pipe_write_fd = fds[1];
      log_audit_locked(LOG_FILE_PATH, "[Master] Forked POSIX audit process child_pid=%d pipe_fd=%d", pid, g_pipe_write_fd);
    }
  }
#else
  (void)g_pipe_write_fd;
  log_audit_locked(LOG_FILE_PATH, "[Master] Win32 ThreadPool + FileLock Audit engine ready (fork POSIX mode active on Linux)");
#endif
}

static void start_worker_pool(int num_threads) {
#ifdef _WIN32
  InitializeCriticalSection(&jq_lock);
  jq_sem = CreateSemaphore(NULL, 0, JOB_QUEUE_CAP, NULL);
  for (int i = 0; i < num_threads; i++) {
    int *id = (int *)malloc(sizeof(int));
    *id = i + 1;
    HANDLE h = (HANDLE)_beginthreadex(NULL, 0, worker_thread_proc, id, 0, NULL);
    if (h) CloseHandle(h);
  }
#else
  for (int i = 0; i < num_threads; i++) {
    int *id = (int *)malloc(sizeof(int));
    *id = i + 1;
    pthread_t tid;
    if (pthread_create(&tid, NULL, worker_thread_proc, id) == 0) {
      pthread_detach(tid);
    }
  }
#endif
}

static void close_session(GatewaySession *s) {
  if (!s->active) return;
  char note[256];
  snprintf(note, sizeof(note), "CLOSE peer=%s fd=%lu frames=%lu state=%d",
           s->peer_addr, (unsigned long)s->client_fd, s->frames_relayed, (int)s->state);
  enqueue_audit_job(note);
  if (s->client_fd != INVALID_SOCK) CLOSE_SOCK(s->client_fd);
  if (s->upstream_fd != INVALID_SOCK) CLOSE_SOCK(s->upstream_fd);
  memset(s, 0, sizeof(*s));
  s->client_fd = INVALID_SOCK;
  s->upstream_fd = INVALID_SOCK;
}

static void push_pending_op(GatewaySession *s, uint8_t opcode) {
  if (s->pending_count < MAX_PENDING_OPS) {
    s->pending_ops[s->pending_count++] = opcode;
  }
}

static void update_fsm_on_server_reply(GatewaySession *s, uint8_t resp_opcode) {
  if (resp_opcode != OP_RESPONSE_OK && resp_opcode != OP_RESPONSE_ERR) {
    return; /* Async OP_EVENT_PUSH does not consume a pending request */
  }
  uint8_t req_op = 0;
  if (s->pending_count > 0) {
    req_op = s->pending_ops[0];
    if (s->pending_count > 1) {
      memmove(&s->pending_ops[0], &s->pending_ops[1], (size_t)(s->pending_count - 1));
    }
    s->pending_count--;
  }
  if (resp_opcode == OP_RESPONSE_OK) {
    if (req_op == OP_AUTH_LOGIN) {
      s->state = FSM_AUTHENTICATED;
    } else if (req_op == OP_JOIN_ROOM) {
      s->state = FSM_IN_ROOM;
    } else if (req_op == OP_LEAVE_ROOM) {
      s->state = FSM_AUTHENTICATED;
    }
  }
}

static sock_t start_nonblocking_connect(const struct sockaddr_storage *addr, socklen_t addr_len, int *out_connecting) {
  sock_t ufd = socket(addr->ss_family, SOCK_STREAM, 0);
  if (ufd == INVALID_SOCK) return INVALID_SOCK;
  net_set_nonblocking(ufd, 1);
  net_set_nodelay(ufd);

  int rc = connect(ufd, (const struct sockaddr *)addr, (int)addr_len);
  if (rc == 0) {
    *out_connecting = 0;
    return ufd;
  }
  if (net_would_block()) {
    *out_connecting = 1;
    return ufd;
  }
  CLOSE_SOCK(ufd);
  return INVALID_SOCK;
}

/**
 * Non-blocking flush of a per-session output buffer driven by POLLOUT.
 * Never sleeps or blocks the main poll() loop.
 */
static int flush_out_buffer(sock_t fd, uint8_t *out_buf, size_t *out_len) {
  while (*out_len > 0) {
    int n = send(fd, (const char *)out_buf, (int)(*out_len), 0);
    if (n > 0) {
      size_t remain = *out_len - (size_t)n;
      if (remain > 0) {
        memmove(out_buf, out_buf + n, remain);
      }
      *out_len = remain;
    } else if (n < 0 && net_would_block()) {
      return 0; /* Wait for next POLLOUT readiness */
    } else {
      return -1;
    }
  }
  return 0;
}

static int relay_socket_stream(GatewaySession *s, int from_client) {
  sock_t src = from_client ? s->client_fd : s->upstream_fd;
  sock_t dst = from_client ? s->upstream_fd : s->client_fd;
  uint8_t *buf = from_client ? s->c2s_buf : s->s2c_buf;
  size_t *len = from_client ? &s->c2s_len : &s->s2c_len;
  uint8_t *out_buf = from_client ? s->to_upstream_buf : s->to_client_buf;
  size_t *out_len = from_client ? &s->to_upstream_len : &s->to_client_len;

  int space = (int)(RA_BUF_CAP - *len);
  if (space <= 0) return -1;

  int n = recv(src, (char *)(buf + *len), space, 0);
  if (n == 0) return -1;
  if (n < 0) {
    if (net_would_block()) return 0;
    return -1;
  }
  *len += (size_t)n;

  /* Reuse static scratch buffer (single-threaded poll loop) — zero malloc per frame */
  static char payload[RA_MAX_PAYLOAD + 1];
  uint8_t opcode = 0;
  uint16_t plen = 0;

  while (1) {
    int rc = ra_try_extract_frame(buf, len, &opcode, payload, &plen, sizeof(payload));
    if (rc == 0) break;
    if (rc < 0) return -1;

    if (from_client) {
      push_pending_op(s, opcode);
    } else {
      update_fsm_on_server_reply(s, opcode);
    }
    s->frames_relayed++;

    char note[320];
    snprintf(note, sizeof(note), "%s peer=%s fd=%lu op=%s(%u) len=%u state=%d",
             from_client ? "C->S" : "S->C",
             s->peer_addr, (unsigned long)s->client_fd,
             opcode_name(opcode), (unsigned)opcode, (unsigned)plen, (int)s->state);
    enqueue_audit_job(note);

    int encoded = encode_ra_frame_buf(out_buf + *out_len, RA_BUF_CAP - *out_len, opcode, payload, plen);
    if (encoded < 0) {
      return -1; /* Output buffer overflow — drop slow consumer */
    }
    *out_len += (size_t)encoded;

    if (!(from_client && s->upstream_connecting)) {
      if (flush_out_buffer(dst, out_buf, out_len) < 0) {
        return -1;
      }
    }
  }
  return 0;
}

int main(int argc, char *argv[]) {
  int listen_port = (argc >= 2) ? atoi(argv[1]) : 5003;
  const char *upstream_host = (argc >= 3) ? argv[2] : "127.0.0.1";
  const char *upstream_port = (argc >= 4) ? argv[3] : "5001";

  if (net_init() != 0) {
    fprintf(stderr, "Khoi tao mang that bai.\n");
    return 1;
  }

  start_forked_audit_process();
  start_worker_pool(2);

  sock_t listen_fd = socket(AF_INET, SOCK_STREAM, 0);
  if (listen_fd == INVALID_SOCK) {
    fprintf(stderr, "Khong tao duoc socket.\n");
    return 1;
  }

  net_set_reuseaddr(listen_fd);
  net_set_nonblocking(listen_fd, 1);

  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = INADDR_ANY;
  addr.sin_port = htons((uint16_t)listen_port);

  if (bind(listen_fd, (struct sockaddr *)&addr, sizeof(addr)) < 0 || listen(listen_fd, 32) < 0) {
    fprintf(stderr, "Bind/Listen cong %d that bai.\n", listen_port);
    CLOSE_SOCK(listen_fd);
    net_cleanup();
    return 1;
  }

  printf("==================================================================\n");
  printf(" RoyalAuction C Multiplexing Gateway (poll/thread/fork/non-block)\n");
  printf(" Listening on :%d  --->  Core TCP Binary Engine %s:%s\n", listen_port, upstream_host, upstream_port);
  printf("==================================================================\n");

  struct addrinfo hints, *res = NULL;
  memset(&hints, 0, sizeof(hints));
  hints.ai_family = AF_INET;
  hints.ai_socktype = SOCK_STREAM;
  if (getaddrinfo(upstream_host, upstream_port, &hints, &res) != 0 || !res) {
    fprintf(stderr, "Khong phan giai duoc upstream %s:%s\n", upstream_host, upstream_port);
    net_cleanup();
    return 1;
  }
  struct sockaddr_storage upstream_addr;
  socklen_t upstream_addr_len = (socklen_t)res->ai_addrlen;
  memcpy(&upstream_addr, res->ai_addr, res->ai_addrlen);
  freeaddrinfo(res);

  static GatewaySession sessions[MAX_GATEWAY_CLIENTS];
  for (int i = 0; i < MAX_GATEWAY_CLIENTS; i++) {
    memset(&sessions[i], 0, sizeof(sessions[i]));
    sessions[i].client_fd = INVALID_SOCK;
    sessions[i].upstream_fd = INVALID_SOCK;
  }

  struct pollfd pfds[1 + MAX_GATEWAY_CLIENTS * 2];
  int session_idx_map[1 + MAX_GATEWAY_CLIENTS * 2];
  int is_client_map[1 + MAX_GATEWAY_CLIENTS * 2];

  while (g_running) {
    int nfds = 0;
    pfds[nfds].fd = listen_fd;
    pfds[nfds].events = POLLIN;
    pfds[nfds].revents = 0;
    session_idx_map[nfds] = -1;
    is_client_map[nfds] = 0;
    nfds++;

    for (int i = 0; i < MAX_GATEWAY_CLIENTS; i++) {
      if (!sessions[i].active) continue;
      pfds[nfds].fd = sessions[i].client_fd;
      pfds[nfds].events = POLLIN | (sessions[i].to_client_len > 0 ? POLLOUT : 0);
      pfds[nfds].revents = 0;
      session_idx_map[nfds] = i;
      is_client_map[nfds] = 1;
      nfds++;

      pfds[nfds].fd = sessions[i].upstream_fd;
      pfds[nfds].events = sessions[i].upstream_connecting
        ? POLLOUT
        : (POLLIN | (sessions[i].to_upstream_len > 0 ? POLLOUT : 0));
      pfds[nfds].revents = 0;
      session_idx_map[nfds] = i;
      is_client_map[nfds] = 0;
      nfds++;
    }

    int ready = net_poll(pfds, (unsigned long)nfds, 250);
    if (ready <= 0) continue;

    if (pfds[0].revents & POLLIN) {
      struct sockaddr_in cli_addr;
      socklen_t cli_len = sizeof(cli_addr);
      sock_t cfd = accept(listen_fd, (struct sockaddr *)&cli_addr, &cli_len);
      if (cfd != INVALID_SOCK) {
        int slot = -1;
        for (int i = 0; i < MAX_GATEWAY_CLIENTS; i++) {
          if (!sessions[i].active) { slot = i; break; }
        }
        int connecting = 0;
        sock_t ufd = (slot >= 0) ? start_nonblocking_connect(&upstream_addr, upstream_addr_len, &connecting) : INVALID_SOCK;
        if (slot < 0 || ufd == INVALID_SOCK) {
          CLOSE_SOCK(cfd);
          if (ufd != INVALID_SOCK) CLOSE_SOCK(ufd);
        } else {
          net_set_nonblocking(cfd, 1);
          net_set_nodelay(cfd);

          sessions[slot].active = 1;
          sessions[slot].upstream_connecting = connecting;
          sessions[slot].client_fd = cfd;
          sessions[slot].upstream_fd = ufd;
          sessions[slot].state = FSM_CONNECTED;
          char ip[32];
          net_format_ipv4(cli_addr.sin_addr, ip, sizeof(ip));
          snprintf(sessions[slot].peer_addr, sizeof(sessions[slot].peer_addr),
                   "%s:%d", ip, (int)ntohs(cli_addr.sin_port));

          char note[160];
          snprintf(note, sizeof(note), "ACCEPT peer=%s client_fd=%lu upstream_fd=%lu",
                   sessions[slot].peer_addr, (unsigned long)cfd, (unsigned long)ufd);
          enqueue_audit_job(note);
        }
      }
    }

    for (int k = 1; k < nfds; k++) {
      short rev = pfds[k].revents;
      if (rev == 0) continue;
      int idx = session_idx_map[k];
      if (idx < 0 || !sessions[idx].active) continue;

      if (rev & (POLLERR | POLLHUP | POLLNVAL)) {
        close_session(&sessions[idx]);
        continue;
      }
      if (rev & POLLOUT) {
        if (!is_client_map[k] && sessions[idx].upstream_connecting) {
          int so_err = 0;
          socklen_t so_len = sizeof(so_err);
          if (getsockopt(sessions[idx].upstream_fd, SOL_SOCKET, SO_ERROR, (char *)&so_err, &so_len) < 0 || so_err != 0) {
            close_session(&sessions[idx]);
            continue;
          }
          sessions[idx].upstream_connecting = 0;
        }
        int ok = is_client_map[k]
          ? flush_out_buffer(sessions[idx].client_fd, sessions[idx].to_client_buf, &sessions[idx].to_client_len)
          : flush_out_buffer(sessions[idx].upstream_fd, sessions[idx].to_upstream_buf, &sessions[idx].to_upstream_len);
        if (ok < 0) {
          close_session(&sessions[idx]);
          continue;
        }
      }
      if (rev & POLLIN) {
        if (relay_socket_stream(&sessions[idx], is_client_map[k]) < 0) {
          close_session(&sessions[idx]);
        }
      }
    }
  }

  CLOSE_SOCK(listen_fd);
  net_cleanup();
  return 0;
}
