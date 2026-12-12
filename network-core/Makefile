CC = gcc
CFLAGS = -Wall -Wextra -O2

ifeq ($(OS),Windows_NT)
  EXT = .exe
  LDFLAGS = -lws2_32
  MKDIR_BIN = if not exist bin mkdir bin
  RM_BIN = if exist bin rmdir /s /q bin
else
  EXT =
  LDFLAGS = -lpthread
  MKDIR_BIN = mkdir -p bin
  RM_BIN = rm -rf bin
endif

BINS = bin/auction_tcp_gateway$(EXT) bin/auction_cli_client$(EXT) bin/udp_arq_monitor$(EXT)

all: dir $(BINS)

dir:
	$(MKDIR_BIN)

bin/auction_tcp_gateway$(EXT): c/auction_tcp_gateway.c c/common/net_io.c c/common/protocol.h
	$(CC) $(CFLAGS) c/auction_tcp_gateway.c c/common/net_io.c -o $@ $(LDFLAGS)

bin/auction_cli_client$(EXT): c/auction_cli_client.c c/common/net_io.c c/common/protocol.h
	$(CC) $(CFLAGS) c/auction_cli_client.c c/common/net_io.c -o $@ $(LDFLAGS)

bin/udp_arq_monitor$(EXT): c/udp_arq_monitor.c c/common/net_io.c c/common/protocol.h
	$(CC) $(CFLAGS) c/udp_arq_monitor.c c/common/net_io.c -o $@ $(LDFLAGS)

clean:
	$(RM_BIN)

.PHONY: all dir clean
