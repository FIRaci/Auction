.PHONY: help setup seed build-c build-fe build backend frontend gateway c-cli cli cli-admin udp-mon test-ltm test-e2e clean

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
	@echo  RoyalAuction (IT4062 LTM) - Makefile
	@echo ==================================================================
	@echo   make setup       Cai dat npm, tao SQLite DB, seed va build cum C
	@echo   make build-c     Bien dich cum C (Gateway :5003, C CLI, UDP ARQ)
	@echo   make build-fe    Build production Frontend (Vite)
	@echo   make build       Build ca cum C va Frontend
	@echo   make seed        Reset va seed lai du lieu mau
	@echo   make backend     Chay Backend (:5000 HTTP/WS, :5001 TCP, :5002 UDP)
	@echo   make frontend    Chay Frontend dev server (:5173)
	@echo   make gateway     Chay C Poll/Thread/Fork Gateway (:5003 to :5001)
	@echo   make c-cli       Chay C Console Client ket noi :5003
	@echo   make cli         Chay Node Console Client ket noi :5001
	@echo   make cli-admin   Chay Node Admin Console (:5001)
	@echo   make udp-mon     Chay C UDP Stop-and-Wait ARQ Monitor (:5002)
	@echo   make test-ltm    Chay bo test tich hop LTM (yeu cau backend dang chay)
	@echo   make test-e2e    Chay bo test E2E (yeu cau backend dang chay)
	@echo   make clean       Xoa binary C da bien dich
	@echo ==================================================================

setup:
	npm --prefix backend install
	npm --prefix frontend install
	npm --prefix backend run prisma:generate
	npm --prefix backend run prisma:push
	npm --prefix backend run seed
	$(MAKE_NET)

seed:
	npm --prefix backend run seed

build-c:
	$(MAKE_NET)

build-fe:
	npm run build

build: build-c build-fe

backend:
	npm run dev:backend

frontend:
	npm run dev:frontend

gateway: build-c
	./$(BIN_DIR)/auction_tcp_gateway$(EXT) 5003 127.0.0.1 5001

c-cli: build-c
	./$(BIN_DIR)/auction_cli_client$(EXT) 127.0.0.1 5003

cli:
	npm run cli

cli-admin:
	npm run cli:admin

udp-mon: build-c
	./$(BIN_DIR)/udp_arq_monitor$(EXT) 127.0.0.1 5002

test-ltm: build-c
	npm run test:ltm

test-e2e:
	npm run test:e2e

clean:
	$(MAKE_NET) clean
