/**
 * RoyalAuction C UDP Telemetry Monitor (Stop-and-Wait ARQ + Signal-driven I/O)
 * Showcases LTM Coursework Techniques:
 *   - HW3 + HW5: UDP datagrams + Stop-and-Wait ARQ (seq / ACK:<seq>)
 *   - HW8 Bài 2: Signal-driven UDP I/O via SIGIO + F_SETOWN + O_ASYNC (POSIX)
 *                with non-blocking select() fallback on Windows.
 */
#ifndef _WIN32
  #define _GNU_SOURCE
#endif
#include "common/protocol.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifndef _WIN32
static volatile sig_atomic_t g_sigio_flag = 0;
static volatile sig_atomic_t g_stop_flag = 0;

static void sigio_handler(int sig) {
  (void)sig;
  g_sigio_flag = 1;
}

static void sigint_handler(int sig) {
  (void)sig;
  g_stop_flag = 1;
}
#endif

static void drain_udp_datagrams(sock_t udp_fd) {
  char buf[4096];
  while (1) {
    struct sockaddr_in from;
    socklen_t from_len = sizeof(from);
    int n = recvfrom(udp_fd, buf, sizeof(buf) - 1, 0, (struct sockaddr *)&from, &from_len);
    if (n <= 0) {
      if (n < 0 && net_would_block()) break;
      break;
    }
    buf[n] = '\0';

    printf("[UDP TELEMETRY] %s\n", buf);
    const char *seq_ptr = strstr(buf, "\"seq\":");
    if (seq_ptr != NULL && strstr(buf, "\"type\":\"REGISTERED\"") == NULL) {
      int seq = atoi(seq_ptr + 6);
      if (seq > 0) {
        char ack[64];
        snprintf(ack, sizeof(ack), "ACK:%d", seq);
        sendto(udp_fd, ack, (int)strlen(ack), 0, (struct sockaddr *)&from, from_len);
        printf("  -> Sent Stop-and-Wait %s\n", ack);
      }
    }
    fflush(stdout);
  }
}

int main(int argc, char *argv[]) {
  const char *host = (argc >= 2) ? argv[1] : "127.0.0.1";
  const char *port = (argc >= 3) ? argv[2] : "5002";

  if (net_init() != 0) {
    fprintf(stderr, "Khoi tao mang that bai.\n");
    return 1;
  }

  struct addrinfo hints, *res = NULL;
  memset(&hints, 0, sizeof(hints));
  hints.ai_family = AF_INET;
  hints.ai_socktype = SOCK_DGRAM;
  if (getaddrinfo(host, port, &hints, &res) != 0) {
    fprintf(stderr, "Khong phan giai duoc UDP host %s:%s\n", host, port);
    net_cleanup();
    return 1;
  }

  sock_t udp_fd = socket(res->ai_family, res->ai_socktype, res->ai_protocol);
  if (udp_fd == INVALID_SOCK) {
    freeaddrinfo(res);
    net_cleanup();
    return 1;
  }

  net_set_nonblocking(udp_fd, 1);

#ifndef _WIN32
  /* HW8 Signal-driven I/O: Register SIGIO handler, F_SETOWN, and O_ASYNC */
  struct sigaction sa_io, sa_int;
  memset(&sa_io, 0, sizeof(sa_io));
  sa_io.sa_handler = sigio_handler;
  sigemptyset(&sa_io.sa_mask);
  sa_io.sa_flags = 0;
  sigaction(SIGIO, &sa_io, NULL);

  memset(&sa_int, 0, sizeof(sa_int));
  sa_int.sa_handler = sigint_handler;
  sigemptyset(&sa_int.sa_mask);
  sigaction(SIGINT, &sa_int, NULL);

  fcntl(udp_fd, F_SETOWN, getpid());
  int flags = fcntl(udp_fd, F_GETFL, 0);
  if (flags >= 0) {
    fcntl(udp_fd, F_SETFL, flags | O_NONBLOCK | O_ASYNC);
  }
#endif

  const char *reg_msg = "REGISTER";
  sendto(udp_fd, reg_msg, (int)strlen(reg_msg), 0, res->ai_addr, (int)res->ai_addrlen);

  printf("==============================================================\n");
  printf(" RoyalAuction UDP ARQ Telemetry Monitor -> %s:%s\n", host, port);
#ifndef _WIN32
  printf(" Mode: POSIX Signal-driven I/O (SIGIO + F_SETOWN + O_ASYNC)\n");
#else
  printf(" Mode: Non-blocking select() (POSIX SIGIO active on Linux/WSL)\n");
#endif
  printf(" Dang cho datagram su kien dau gia (Ctrl+C de dung)...\n");
  printf("==============================================================\n");

#ifndef _WIN32
  sigset_t io_mask, old_mask;
  sigemptyset(&io_mask);
  sigaddset(&io_mask, SIGIO);
  sigprocmask(SIG_BLOCK, &io_mask, &old_mask);
  while (!g_stop_flag) {
    if (g_sigio_flag) {
      g_sigio_flag = 0;
      sigprocmask(SIG_UNBLOCK, &io_mask, NULL);
      drain_udp_datagrams(udp_fd);
      sigprocmask(SIG_BLOCK, &io_mask, NULL);
    } else {
      sigsuspend(&old_mask);
    }
  }
  sigprocmask(SIG_SETMASK, &old_mask, NULL);
#else
  while (1) {
    fd_set rfds;
    FD_ZERO(&rfds);
    FD_SET(udp_fd, &rfds);
    struct timeval tv;
    tv.tv_sec = 5;
    tv.tv_usec = 0;

    int sel = select((int)udp_fd + 1, &rfds, NULL, NULL, &tv);
    if (sel < 0) break;
    if (sel == 0) continue;
    drain_udp_datagrams(udp_fd);
  }
#endif

  freeaddrinfo(res);
  CLOSE_SOCK(udp_fd);
  net_cleanup();
  return 0;
}
