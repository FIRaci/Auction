.PHONY: help setup seed build-c build server client gateway c-cli cli-admin udp-mon test-ltm clean

ifeq ($(OS),Windows_NT)
  EXT = .exe
  MAKE_NET = mingw32-make -C network-core
  BIN_DIR = network-core/bin
else
  EXT =
  MAKE_NET = $(MAKE) -C network-core
  BIN_DIR = network-core/bin
endif

help:
	@echo ==================================================================
	@echo  RoyalAuction CLI (IT4062 LTM) - Makefile
	@echo ==================================================================
	@echo   make setup       Cai dat npm, tao SQLite DB, seed va build cum C
	@echo   make build-c     Bien dich cum C (Gateway :5003, C CLI, UDP ARQ)
	@echo   make seed        Reset va seed lai du lieu mau
	@echo   make server      Chay Server (:5001 TCP Binary, :5002 UDP ARQ)
	@echo   make client      Chay Node Console CLI ket noi :5001
	@echo   make gateway     Chay C Poll/Thread/Fork Gateway (:5003 to :5001)
	@echo   make c-cli       Chay C Console Client ket noi :5003
	@echo   make cli-admin   Chay Node Admin Console (:5001)
	@echo   make udp-mon     Chay C UDP Stop-and-Wait ARQ Monitor (:5002)
	@echo   make test-ltm    Chay bo test tich hop LTM (yeu cau server dang chay)
	@echo   make clean       Xoa binary C da bien dich
	@echo ==================================================================

setup:
	npm --prefix backend install
	npm --prefix backend run prisma:generate
	npm --prefix backend run prisma:push
	npm --prefix backend run seed
	$(MAKE_NET)

seed:
	npm --prefix backend run seed

build-c:
	$(MAKE_NET)

build: build-c

server:
	npm run server

client:
	npm run client

gateway: build-c
	./$(BIN_DIR)/auction_tcp_gateway$(EXT) 5003 127.0.0.1 5001

c-cli: build-c
	./$(BIN_DIR)/auction_cli_client$(EXT) 127.0.0.1 5003

cli-admin:
	npm run cli:admin

udp-mon: build-c
	./$(BIN_DIR)/udp_arq_monitor$(EXT) 127.0.0.1 5002

test-ltm: build-c
	npm run test:ltm

clean:
	$(MAKE_NET) clean
