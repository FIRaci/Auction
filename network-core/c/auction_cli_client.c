/**
 * RoyalAuction C Interactive Console Client (I/O Multiplexing select() + Binary Protocol)
 * Connects either directly to Node TCP Binary Gateway (:5001) or via C Poll Gateway (:5003).
 *
 * Techniques demonstrated:
 *   - select() I/O multiplexing (stdin + socket on POSIX; non-blocking socket + stdin thread on Win)
 *   - Forward & Reverse DNS lookup via getaddrinfo/getnameinfo
 *   - Non-blocking TCP stream framing (RA | Opcode | Length | Payload)
 *   - Periodic heartbeat PING (keeps session alive past server 5-min idle timeout)
 */
#include "common/protocol.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <ctype.h>
#include <time.h>

static uint8_t g_recv_buf[RA_BUF_CAP];
static size_t g_recv_len = 0;
static char g_current_room_ref[64] = "";
static char g_pending_room_ref[64] = "";
static int g_is_admin = 0;
static int g_running = 1;
static int g_silent_ping = 0;
static time_t g_last_ping_sent = 0;

#ifdef _WIN32
static HANDLE g_stdin_thread = NULL;
static char g_line_buf[1024];
static volatile int g_line_ready = 0;

static unsigned __stdcall win_stdin_reader(void *arg) {
  (void)arg;
  while (g_running) {
    while (g_line_ready && g_running) SLEEP_MS(10);
    if (!g_running) break;
    if (fgets(g_line_buf, sizeof(g_line_buf), stdin) == NULL) {
      g_running = 0;
      break;
    }
    g_line_ready = 1;
  }
  return 0;
}
#endif

static int read_sync_line(char *out, size_t cap) {
#ifdef _WIN32
  while (g_running && !g_line_ready) SLEEP_MS(15);
  if (!g_running) return 0;
  snprintf(out, cap, "%s", g_line_buf);
  g_line_ready = 0;
  return 1;
#else
  return fgets(out, (int)cap, stdin) != NULL;
#endif
}

static int confirm_action(const char *prompt) {
  printf("%s [y/N]: ", prompt);
  fflush(stdout);
  char ans[64] = {0};
  if (!read_sync_line(ans, sizeof(ans))) return 0;
  char *p = ans;
  while (*p == ' ' || *p == '\t') p++;
  char c = (char)tolower((unsigned char)*p);
  return (c == 'y');
}

static double parse_money(const char *raw) {
  if (!raw || *raw == '\0') return -1.0;
  char cleaned[64];
  size_t j = 0;
  for (size_t i = 0; raw[i] != '\0' && j + 1 < sizeof(cleaned); i++) {
    unsigned char c = (unsigned char)raw[i];
    if (isdigit(c)) {
      cleaned[j++] = (char)c;
    } else if (c == '.' || c == ',' || c == '_' || c == ' ' || c == 'd' || c == 'D') {
      continue;
    } else {
      return -1.0;
    }
  }
  cleaned[j] = '\0';
  if (j == 0) return -1.0;
  return atof(cleaned);
}

static int parse_req_opcode(const char *json) {
  const char *p = strstr(json, "\"reqOpcode\":");
  if (!p) return -1;
  p += 12;
  while (*p == ' ') p++;
  return atoi(p);
}

static void print_help(void) {
  printf("\n=== LENH CONSOLE ROYALAUCTION (C BINARY CLIENT) ===\n");
  printf("  HELP                                   Hien thi bang lenh\n");
  printf("  PING                                   Kiem tra do tre RTT toi TCP Gateway\n");
  printf("  RESOLVE <domain|ip>                    Phan giai DNS thuan/nguoc (getaddrinfo)\n");
  printf("  REGISTER <email> <pass> <ho_ten>       Dang ky tai khoan MEMBER moi\n");
  printf("  LOGIN <email> <password>               Dang nhap phien TCP\n");
  printf("  LOGOUT                                 Dang xuat phien hien tai\n");
  printf("  WHOAMI / BALANCE                       Xem ho so, so du vi & vat pham da thang\n");
  printf("  ROOMS                                  Liet ke phong (Room ID & Ma phong)\n");
  printf("  CREATEROOM <ten>|[ma]|[mo_ta]          Tao phong dau gia moi\n");
  printf("  STARTROOM [RoomID|MaPhong]             Mo phien LIVE (chu phong / ADMIN)\n");
  printf("  JOIN <RoomID|MaPhong>                  Vao phong (vd: JOIN 40 hoac JOIN SERKO-LUX-01)\n");
  printf("  LEAVE                                  Roi phong hien tai\n");
  printf("  STATUS [RoomID|MaPhong]                Xem vat pham & thanh vien trong phong\n");
  printf("  BID <amount>                           Dat gia (co xac nhan [y/N])\n");
  printf("  BUYNOW                                 Chot gia ngay lap tuc (co xac nhan [y/N])\n");
  printf("  SELL <ten>|<giaKhoiDiem>|[chot]        Dang ban vat pham vao FIFO\n");
  if (g_is_admin) {
    printf("  --- LENH QUAN TRI (ADMIN) ---\n");
    printf("  METRICS                                Xem TCP FDs, Fork PID, Thread TID, ARQ\n");
    printf("  LOGS [limit]                           Xem log kiem toan chi tiet gan nhat\n");
    printf("  STREAM                                 Bat nhan live log tu Server\n");
    printf("  HAMMER [RoomID|MaPhong]                Go bua cuong buc chot lo hien tai\n");
    printf("  SKIP [RoomID|MaPhong]                  Bo qua lo hien tai sang lo ke tiep\n");
    printf("  DEMO <on|off>                          Bat/tat che do Demo Fast-Forward\n");
    printf("  SIM start <RoomID|Ma> [n] [fast]       Kich hoat N bot ao qua TCP\n");
    printf("  SIM stop [RoomID|Ma]                   Dung Bot Swarm\n");
  }
  printf("  QUIT                                   Thoat chuong trinh\n");
  printf("===================================================\n\n");
}

static void json_escape(const char *src, char *dst, size_t cap) {
  size_t j = 0;
  for (size_t i = 0; src[i] != '\0' && j + 2 < cap; i++) {
    char c = src[i];
    if (c == '"' || c == '\\') {
      dst[j++] = '\\';
      dst[j++] = c;
    } else if (c == '\n' || c == '\r' || c == '\t') {
      dst[j++] = ' ';
    } else {
      dst[j++] = c;
    }
  }
  dst[j] = '\0';
}

static void print_pretty_json(const char *s) {
  int indent = 0;
  int in_str = 0;
  int escaped = 0;
  for (size_t i = 0; s[i] != '\0'; i++) {
    char c = s[i];
    if (in_str) {
      putchar(c);
      if (escaped) escaped = 0;
      else if (c == '\\') escaped = 1;
      else if (c == '"') in_str = 0;
      continue;
    }
    if (c == '"') {
      in_str = 1;
      putchar(c);
    } else if (c == '{' || c == '[') {
      putchar(c);
      if (s[i + 1] != '}' && s[i + 1] != ']') {
        indent++;
        putchar('\n');
        for (int k = 0; k < indent * 2; k++) putchar(' ');
      }
    } else if (c == '}' || c == ']') {
      if (i > 0 && s[i - 1] != '{' && s[i - 1] != '[') {
        indent--;
        if (indent < 0) indent = 0;
        putchar('\n');
        for (int k = 0; k < indent * 2; k++) putchar(' ');
      }
      putchar(c);
    } else if (c == ',') {
      putchar(',');
      putchar('\n');
      for (int k = 0; k < indent * 2; k++) putchar(' ');
    } else if (c == ':') {
      printf(": ");
    } else {
      putchar(c);
    }
  }
  putchar('\n');
}

static void handle_server_packets(sock_t sock) {
  int space = (int)(RA_BUF_CAP - g_recv_len);
  if (space <= 0) {
    g_running = 0;
    return;
  }

  int n = recv(sock, (char *)(g_recv_buf + g_recv_len), space, 0);
  if (n == 0) {
    printf("\n[NET] Server da dong ket noi.\n");
    g_running = 0;
    return;
  }
  if (n < 0) {
    if (net_would_block()) return;
    printf("\n[NET] Loi doc du lieu tu server.\n");
    g_running = 0;
    return;
  }
  g_recv_len += (size_t)n;

  uint8_t op = 0;
  uint16_t plen = 0;
  char payload[RA_MAX_PAYLOAD + 1];
  while (1) {
    int rc = ra_try_extract_frame(g_recv_buf, &g_recv_len, &op, payload, &plen, sizeof(payload));
    if (rc == 0) break;
    if (rc < 0) {
      printf("\n[ERR] Loi framing giao thuc RA!\n");
      g_running = 0;
      return;
    }

    int req_op = parse_req_opcode(payload);
    if (op == OP_RESPONSE_OK && req_op == OP_PING && g_silent_ping) {
      g_silent_ping = 0;
      continue;
    }

    if (op == OP_RESPONSE_OK) {
      if (req_op == OP_AUTH_LOGIN || req_op == OP_AUTH_REGISTER) {
        g_current_room_ref[0] = '\0';
        g_pending_room_ref[0] = '\0';
        if (strstr(payload, "\"role\":\"ADMIN\"") != NULL) {
          g_is_admin = 1;
          printf("\n[RBAC] Quyen ADMIN da mo khoa — go HELP de xem nhom lenh Quan tri.\n");
        } else {
          g_is_admin = 0;
        }
      } else if (req_op == OP_AUTH_LOGOUT) {
        g_is_admin = 0;
        g_current_room_ref[0] = '\0';
        g_pending_room_ref[0] = '\0';
      } else if (req_op == OP_JOIN_ROOM || req_op == OP_START_ROOM) {
        if (g_pending_room_ref[0] != '\0') {
          snprintf(g_current_room_ref, sizeof(g_current_room_ref), "%s", g_pending_room_ref);
          g_pending_room_ref[0] = '\0';
        }
      } else if (req_op == OP_LEAVE_ROOM) {
        g_current_room_ref[0] = '\0';
        g_pending_room_ref[0] = '\0';
      }
    } else if (op == OP_RESPONSE_ERR) {
      if (req_op == OP_AUTH_LOGIN) {
        g_is_admin = 0;
        g_current_room_ref[0] = '\0';
        g_pending_room_ref[0] = '\0';
      } else if (req_op == OP_JOIN_ROOM || req_op == OP_START_ROOM) {
        g_pending_room_ref[0] = '\0';
      }
    }

    const char *tag = (op == OP_EVENT_PUSH) ? "[SU KIEN LIVE]" : (op == OP_RESPONSE_ERR) ? "[LOI / TU CHOI]" : "[THANH CONG]";
    printf("\n%s (%s, %u bytes):\n", tag, opcode_name(op), (unsigned)plen);
    print_pretty_json(payload);
    printf("> ");
    fflush(stdout);
  }
}

static void process_command(sock_t sock, const char *raw_line) {
  char line[1024];
  snprintf(line, sizeof(line), "%s", raw_line);
  size_t L = strlen(line);
  while (L > 0 && (line[L - 1] == '\n' || line[L - 1] == '\r' || line[L - 1] == ' ')) {
    line[--L] = '\0';
  }
  if (L == 0) {
    printf("> ");
    fflush(stdout);
    return;
  }

  char cmd[64] = {0};
  const char *rest = "";
  const char *sp = strchr(line, ' ');
  if (sp) {
    size_t clen = (size_t)(sp - line);
    if (clen >= sizeof(cmd)) clen = sizeof(cmd) - 1;
    memcpy(cmd, line, clen);
    rest = sp + 1;
    while (*rest == ' ') rest++;
  } else {
    snprintf(cmd, sizeof(cmd), "%s", line);
  }
  for (size_t i = 0; cmd[i]; i++) cmd[i] = (char)toupper((unsigned char)cmd[i]);

  char json_buf[2048];
  if (strcmp(cmd, "HELP") == 0) {
    print_help();
  } else if (strcmp(cmd, "QUIT") == 0 || strcmp(cmd, "EXIT") == 0) {
    g_running = 0;
    return;
  } else if (strcmp(cmd, "PING") == 0) {
    g_silent_ping = 0;
    g_last_ping_sent = time(NULL);
    snprintf(json_buf, sizeof(json_buf), "{\"ts\":%ld}", (long)g_last_ping_sent);
    send_ra_frame(sock, OP_PING, json_buf, (uint16_t)strlen(json_buf));
  } else if (strcmp(cmd, "RESOLVE") == 0) {
    if (*rest == '\0') {
      printf("Cu phap: RESOLVE <domain|ip>\n");
    } else {
      char out[512];
      net_resolve_dns(rest, out, sizeof(out));
      printf("%s\n", out);
    }
  } else if (strcmp(cmd, "QADMIN") == 0) {
    printf("[SECURITY] Lenh QADMIN da bi vo hieu hoa. Hay dung: LOGIN <email> <password>\n");
  } else if (strcmp(cmd, "REGISTER") == 0) {
    char email[128] = {0}, pass[128] = {0}, name[256] = {0};
    if (sscanf(rest, "%127s %127s %255[^\n]", email, pass, name) < 3) {
      printf("Cu phap: REGISTER <email> <password> <ho_ten>\n");
    } else if (strlen(pass) < 6) {
      printf("[ERR] Mat khau phai >= 6 ky tu.\n");
    } else {
      char e_esc[256], p_esc[256], n_esc[512];
      json_escape(email, e_esc, sizeof(e_esc));
      json_escape(pass, p_esc, sizeof(p_esc));
      json_escape(name, n_esc, sizeof(n_esc));
      snprintf(json_buf, sizeof(json_buf), "{\"email\":\"%s\",\"password\":\"%s\",\"fullName\":\"%s\"}", e_esc, p_esc, n_esc);
      send_ra_frame(sock, OP_AUTH_REGISTER, json_buf, (uint16_t)strlen(json_buf));
    }
  } else if (strcmp(cmd, "LOGIN") == 0) {
    char email[128] = {0}, pass[128] = {0};
    if (sscanf(rest, "%127s %127s", email, pass) != 2) {
      printf("Cu phap: LOGIN <email> <password>\n");
    } else {
      char e_esc[256], p_esc[256];
      json_escape(email, e_esc, sizeof(e_esc));
      json_escape(pass, p_esc, sizeof(p_esc));
      snprintf(json_buf, sizeof(json_buf), "{\"email\":\"%s\",\"password\":\"%s\"}", e_esc, p_esc);
      send_ra_frame(sock, OP_AUTH_LOGIN, json_buf, (uint16_t)strlen(json_buf));
    }
  } else if (strcmp(cmd, "LOGOUT") == 0) {
    send_ra_frame(sock, OP_AUTH_LOGOUT, "{}", 2);
  } else if (strcmp(cmd, "WHOAMI") == 0 || strcmp(cmd, "BALANCE") == 0 || strcmp(cmd, "PROFILE") == 0) {
    send_ra_frame(sock, OP_USER_PROFILE, "{}", 2);
  } else if (strcmp(cmd, "ROOMS") == 0) {
    send_ra_frame(sock, OP_LIST_ROOMS, "{}", 2);
  } else if (strcmp(cmd, "CREATEROOM") == 0) {
    char copy[1024];
    snprintf(copy, sizeof(copy), "%s", rest);
    char *t = strtok(copy, "|");
    char *c = strtok(NULL, "|");
    char *d = strtok(NULL, "|");
    if (!t || *t == '\0') {
      printf("Cu phap: CREATEROOM <TenPhong>|[MaPhong]|[MoTa]\n");
    } else {
      char t_esc[512], c_esc[128] = "", d_esc[512] = "";
      json_escape(t, t_esc, sizeof(t_esc));
      if (c) json_escape(c, c_esc, sizeof(c_esc));
      if (d) json_escape(d, d_esc, sizeof(d_esc));
      snprintf(json_buf, sizeof(json_buf), "{\"title\":\"%s\",\"code\":\"%s\",\"description\":\"%s\"}", t_esc, c_esc, d_esc);
      send_ra_frame(sock, OP_CREATE_ROOM, json_buf, (uint16_t)strlen(json_buf));
    }
  } else if (strcmp(cmd, "STARTROOM") == 0) {
    char ref[64] = {0};
    if (sscanf(rest, "%63s", ref) != 1) snprintf(ref, sizeof(ref), "%s", g_current_room_ref);
    if (ref[0] == '\0') {
      printf("Cu phap: STARTROOM <RoomID|MaPhong>\n");
    } else {
      char r_esc[128];
      json_escape(ref, r_esc, sizeof(r_esc));
      snprintf(g_pending_room_ref, sizeof(g_pending_room_ref), "%s", ref);
      snprintf(json_buf, sizeof(json_buf), "{\"roomId\":\"%s\",\"roomCode\":\"%s\"}", r_esc, r_esc);
      send_ra_frame(sock, OP_START_ROOM, json_buf, (uint16_t)strlen(json_buf));
    }
  } else if (strcmp(cmd, "JOIN") == 0) {
    char ref[64] = {0};
    if (sscanf(rest, "%63s", ref) != 1) {
      printf("Cu phap: JOIN <RoomID|MaPhong> (vd: JOIN 40 hoac JOIN SERKO-LUX-01)\n");
    } else {
      char r_esc[128];
      json_escape(ref, r_esc, sizeof(r_esc));
      snprintf(g_pending_room_ref, sizeof(g_pending_room_ref), "%s", ref);
      snprintf(json_buf, sizeof(json_buf), "{\"roomId\":\"%s\",\"roomCode\":\"%s\"}", r_esc, r_esc);
      send_ra_frame(sock, OP_JOIN_ROOM, json_buf, (uint16_t)strlen(json_buf));
    }
  } else if (strcmp(cmd, "LEAVE") == 0) {
    send_ra_frame(sock, OP_LEAVE_ROOM, "{}", 2);
  } else if (strcmp(cmd, "STATUS") == 0) {
    char ref[64] = {0};
    if (sscanf(rest, "%63s", ref) != 1) snprintf(ref, sizeof(ref), "%s", g_current_room_ref);
    if (ref[0] == '\0') {
      printf("Cu phap: STATUS <RoomID|MaPhong> (hoac JOIN phong truoc)\n");
    } else {
      char r_esc[128];
      json_escape(ref, r_esc, sizeof(r_esc));
      snprintf(json_buf, sizeof(json_buf), "{\"roomId\":\"%s\",\"roomCode\":\"%s\"}", r_esc, r_esc);
      send_ra_frame(sock, OP_ROOM_STATUS, json_buf, (uint16_t)strlen(json_buf));
    }
  } else if (strcmp(cmd, "BID") == 0) {
    if (g_current_room_ref[0] == '\0') {
      printf("[ERR] Ban chua vao phong nao. Hay dung: ROOMS -> JOIN <RoomID|MaPhong>\n");
    } else {
      double amount = parse_money(rest);
      if (amount <= 0) {
        printf("Cu phap: BID <so_tien_hop_le> (vd: BID 186000000)\n");
      } else {
        char q[128];
        snprintf(q, sizeof(q), "Xac nhan dat gia %.0f VND?", amount);
        if (confirm_action(q)) {
          char r_esc[128];
          json_escape(g_current_room_ref, r_esc, sizeof(r_esc));
          snprintf(json_buf, sizeof(json_buf), "{\"roomId\":\"%s\",\"roomCode\":\"%s\",\"amount\":%.0f}", r_esc, r_esc, amount);
          send_ra_frame(sock, OP_PLACE_BID, json_buf, (uint16_t)strlen(json_buf));
        } else {
          printf("[HUY] Da huy lenh dat gia.\n");
        }
      }
    }
  } else if (strcmp(cmd, "BUYNOW") == 0) {
    if (g_current_room_ref[0] == '\0') {
      printf("[ERR] Ban chua vao phong nao. Hay dung: JOIN <RoomID|MaPhong>\n");
    } else if (confirm_action("Xac nhan MUA NGAY vat pham hien tai?")) {
      char r_esc[128];
      json_escape(g_current_room_ref, r_esc, sizeof(r_esc));
      snprintf(json_buf, sizeof(json_buf), "{\"roomId\":\"%s\",\"roomCode\":\"%s\"}", r_esc, r_esc);
      send_ra_frame(sock, OP_BUY_NOW, json_buf, (uint16_t)strlen(json_buf));
    } else {
      printf("[HUY] Da huy lenh mua ngay.\n");
    }
  } else if (strcmp(cmd, "SELL") == 0) {
    if (g_current_room_ref[0] == '\0') {
      printf("[ERR] Ban chua vao phong nao. Hay dung: JOIN <RoomID|MaPhong> truoc khi dang ban.\n");
    } else {
      char copy[1024];
      snprintf(copy, sizeof(copy), "%s", rest);
      char *t = strtok(copy, "|");
      char *p = strtok(NULL, "|");
      char *b = strtok(NULL, "|");
      double sp_val = p ? parse_money(p) : -1.0;
      double bn_val = b ? parse_money(b) : 0.0;
      if (!t || !p || sp_val <= 0) {
        printf("Cu phap: SELL <TenVatPham>|<GiaKhoiDiem>|[GiaChot]\n");
      } else if (b && (bn_val <= 0 || bn_val <= sp_val)) {
        printf("[ERR] Gia chot phai la so hop le va lon hon gia khoi diem.\n");
      } else {
        char t_esc[512], r_esc[128];
        json_escape(t, t_esc, sizeof(t_esc));
        json_escape(g_current_room_ref, r_esc, sizeof(r_esc));
        if (bn_val > 0) {
          snprintf(json_buf, sizeof(json_buf),
                   "{\"roomId\":\"%s\",\"roomCode\":\"%s\",\"title\":\"%s\",\"startingPrice\":%.0f,\"buyNowPrice\":%.0f}",
                   r_esc, r_esc, t_esc, sp_val, bn_val);
        } else {
          snprintf(json_buf, sizeof(json_buf),
                   "{\"roomId\":\"%s\",\"roomCode\":\"%s\",\"title\":\"%s\",\"startingPrice\":%.0f}",
                   r_esc, r_esc, t_esc, sp_val);
        }
        send_ra_frame(sock, OP_SELL_ITEM, json_buf, (uint16_t)strlen(json_buf));
      }
    }
  } else if (strcmp(cmd, "METRICS") == 0 || strcmp(cmd, "LOGS") == 0 ||
             strcmp(cmd, "STREAM") == 0 || strcmp(cmd, "HAMMER") == 0 ||
             strcmp(cmd, "SKIP") == 0 || strcmp(cmd, "DEMO") == 0 ||
             strcmp(cmd, "SIM") == 0) {
    if (!g_is_admin) {
      printf("[RBAC] Lenh quan tri chi kha dung sau khi dang nhap tai khoan ADMIN.\n");
    } else if (strcmp(cmd, "METRICS") == 0) {
      const char *p = "{\"action\":\"METRICS\"}";
      send_ra_frame(sock, OP_ADMIN_CMD, p, (uint16_t)strlen(p));
    } else if (strcmp(cmd, "LOGS") == 0) {
      int limit = (*rest != '\0') ? atoi(rest) : 20;
      if (limit <= 0) limit = 20;
      snprintf(json_buf, sizeof(json_buf), "{\"action\":\"LOGS\",\"limit\":%d}", limit);
      send_ra_frame(sock, OP_ADMIN_CMD, json_buf, (uint16_t)strlen(json_buf));
    } else if (strcmp(cmd, "STREAM") == 0) {
      const char *p = "{\"action\":\"SUBSCRIBE_LOGS\"}";
      send_ra_frame(sock, OP_ADMIN_CMD, p, (uint16_t)strlen(p));
    } else if (strcmp(cmd, "HAMMER") == 0) {
      char ref[64] = {0};
      if (sscanf(rest, "%63s", ref) != 1) snprintf(ref, sizeof(ref), "%s", g_current_room_ref);
      char r_esc[128];
      json_escape(ref, r_esc, sizeof(r_esc));
      snprintf(json_buf, sizeof(json_buf), "{\"action\":\"FORCE_HAMMER\",\"roomId\":\"%s\",\"roomCode\":\"%s\"}", r_esc, r_esc);
      send_ra_frame(sock, OP_ADMIN_CMD, json_buf, (uint16_t)strlen(json_buf));
    } else if (strcmp(cmd, "SKIP") == 0) {
      char ref[64] = {0};
      if (sscanf(rest, "%63s", ref) != 1) snprintf(ref, sizeof(ref), "%s", g_current_room_ref);
      char r_esc[128];
      json_escape(ref, r_esc, sizeof(r_esc));
      snprintf(json_buf, sizeof(json_buf), "{\"action\":\"SKIP_ITEM\",\"roomId\":\"%s\",\"roomCode\":\"%s\"}", r_esc, r_esc);
      send_ra_frame(sock, OP_ADMIN_CMD, json_buf, (uint16_t)strlen(json_buf));
    } else if (strcmp(cmd, "DEMO") == 0) {
      char mode_str[16] = {0};
      sscanf(rest, "%15s", mode_str);
      for (size_t i = 0; mode_str[i]; i++) mode_str[i] = (char)tolower((unsigned char)mode_str[i]);
      if (strcmp(mode_str, "on") != 0 && strcmp(mode_str, "off") != 0) {
        printf("Cu phap: DEMO <on|off>\n");
      } else {
        int enabled = (strcmp(mode_str, "on") == 0);
        snprintf(json_buf, sizeof(json_buf), "{\"action\":\"DEMO_MODE\",\"enabled\":%s}", enabled ? "true" : "false");
        send_ra_frame(sock, OP_ADMIN_CMD, json_buf, (uint16_t)strlen(json_buf));
      }
    } else if (strcmp(cmd, "SIM") == 0) {
      char sub[16] = {0}, ref[64] = {0}, mode[16] = {0};
      int bot_count = 5;
      sscanf(rest, "%15s %63s %d %15s", sub, ref, &bot_count, mode);
      for (size_t i = 0; sub[i]; i++) sub[i] = (char)tolower((unsigned char)sub[i]);
      for (size_t i = 0; mode[i]; i++) mode[i] = (char)tolower((unsigned char)mode[i]);
      if (strcmp(sub, "start") == 0) {
        if (ref[0] == '\0') snprintf(ref, sizeof(ref), "%s", g_current_room_ref);
        if (bot_count <= 0) bot_count = 5;
        char r_esc[128];
        json_escape(ref, r_esc, sizeof(r_esc));
        snprintf(json_buf, sizeof(json_buf),
                 "{\"action\":\"SIM_START\",\"roomId\":\"%s\",\"roomCode\":\"%s\",\"botCount\":%d,\"intensity\":\"%s\"}",
                 r_esc, r_esc, bot_count, (strcmp(mode, "fast") == 0) ? "FAST" : "NORMAL");
        send_ra_frame(sock, OP_ADMIN_CMD, json_buf, (uint16_t)strlen(json_buf));
      } else if (strcmp(sub, "stop") == 0) {
        if (ref[0] == '\0') snprintf(ref, sizeof(ref), "%s", g_current_room_ref);
        char r_esc[128];
        json_escape(ref, r_esc, sizeof(r_esc));
        snprintf(json_buf, sizeof(json_buf), "{\"action\":\"SIM_STOP\",\"roomId\":\"%s\",\"roomCode\":\"%s\"}", r_esc, r_esc);
        send_ra_frame(sock, OP_ADMIN_CMD, json_buf, (uint16_t)strlen(json_buf));
      } else {
        printf("Cu phap: SIM start <RoomID|MaPhong> [soBot] [fast]  hoac  SIM stop [RoomID|Ma]\n");
      }
    }
  } else if (strcmp(cmd, "JOINS") == 0) {
    printf("Ban muon go \"JOIN %s\" phai khong? Hay dung lenh: JOIN <RoomID|MaPhong>\n", (*rest != '\0') ? rest : "SERKO-LUX-01");
  } else {
    printf("Lenh khong hop le: %s (go HELP de xem huong dan)\n", cmd);
  }
  printf("> ");
  fflush(stdout);
}

static void maybe_send_heartbeat(sock_t sock) {
  time_t now = time(NULL);
  if (g_last_ping_sent == 0) {
    g_last_ping_sent = now;
    return;
  }
  if (!g_silent_ping && now - g_last_ping_sent >= 60) {
    char hb[64];
    g_silent_ping = 1;
    g_last_ping_sent = now;
    snprintf(hb, sizeof(hb), "{\"ts\":%ld,\"silent\":true}", (long)now);
    send_ra_frame(sock, OP_PING, hb, (uint16_t)strlen(hb));
  }
}

int main(int argc, char *argv[]) {
  const char *host = (argc >= 2) ? argv[1] : "127.0.0.1";
  const char *port = (argc >= 3) ? argv[2] : "5001";

  if (net_init() != 0) {
    fprintf(stderr, "Khoi tao mang that bai.\n");
    return 1;
  }

  sock_t sock = net_connect_tcp(host, port);
  if (sock == INVALID_SOCK) {
    fprintf(stderr, "Khong ket noi duoc toi %s:%s\n", host, port);
    net_cleanup();
    return 1;
  }

  net_set_nonblocking(sock, 1);
  g_last_ping_sent = time(NULL);
  printf("==============================================================\n");
  printf(" Da ket noi RoyalAuction TCP Binary Engine @ %s:%s\n", host, port);
  printf(" Su dung I/O Multiplexing select() + RA Binary Stream Framing\n");
  printf("==============================================================\n");
  print_help();
  printf("> ");
  fflush(stdout);

#ifdef _WIN32
  g_stdin_thread = (HANDLE)_beginthreadex(NULL, 0, win_stdin_reader, NULL, 0, NULL);
  while (g_running) {
    fd_set readfds;
    FD_ZERO(&readfds);
    FD_SET(sock, &readfds);
    struct timeval tv;
    tv.tv_sec = 0;
    tv.tv_usec = 80000;
    int r = select(0, &readfds, NULL, NULL, &tv);
    if (r > 0 && FD_ISSET(sock, &readfds)) {
      handle_server_packets(sock);
    }
    maybe_send_heartbeat(sock);
    if (g_line_ready) {
      char copy[1024];
      snprintf(copy, sizeof(copy), "%s", g_line_buf);
      g_line_ready = 0;
      process_command(sock, copy);
    }
  }
  if (g_stdin_thread) CloseHandle(g_stdin_thread);
#else
  while (g_running) {
    fd_set readfds;
    FD_ZERO(&readfds);
    FD_SET(STDIN_FILENO, &readfds);
    FD_SET(sock, &readfds);
    struct timeval tv;
    tv.tv_sec = 1;
    tv.tv_usec = 0;
    int max_fd = (sock > STDIN_FILENO ? sock : STDIN_FILENO) + 1;
    int r = select(max_fd, &readfds, NULL, NULL, &tv);
    if (r < 0) break;
    if (r > 0 && FD_ISSET(sock, &readfds)) {
      handle_server_packets(sock);
    }
    maybe_send_heartbeat(sock);
    if (r > 0 && FD_ISSET(STDIN_FILENO, &readfds)) {
      char line[1024];
      if (fgets(line, sizeof(line), stdin) == NULL) break;
      process_command(sock, line);
    }
  }
#endif

  CLOSE_SOCK(sock);
  net_cleanup();
  return 0;
}
