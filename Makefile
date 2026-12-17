################################################################################
-include .env
export
# COMMANDS
DOCKER_COMPOSE := docker compose
DOCKER := docker

# ENVS
PG_MIGRATION_DIR := ./internal/adapter/outbound/postgres/migration
PG_DB_URL := postgresql://$(PG_USER):$(PG_PASSWORD)@$(PG_HOST):$(PG_PORT)/$(PG_DB)?sslmode=$(PG_SSL)
TEST_PG_DB_URL := postgresql://$(TEST_PG_USER):$(TEST_PG_PASSWORD)@$(TEST_PG_HOST):$(TEST_PG_PORT)/$(TEST_PG_DB)?sslmode=$(TEST_PG_SSL)
# FILES
DB_COMPOSE_FILE := db-docker-compose.yaml
TEST_DB_COMPOSE_FILE := db-docker-compose.test.yaml
# VARS 
HTTP_SERVER_BINARY=bin/server
CLI_BINARY=bin/owned-cli
################################################################################
# LOCAL DB COMMANDS
################################################################################
db-local-up:
	@echo "\nStarting local DB..."
	$(DOCKER_COMPOSE) -f $(DB_COMPOSE_FILE) -p local up -d --wait
	@echo "Local DB started."

db-local-down:
	@echo "\nStopping local DB..."
	$(DOCKER_COMPOSE) -f $(DB_COMPOSE_FILE) -p local down
	@echo "Local DB stopped."

db-local-reset:
	$(DOCKER_COMPOSE) -f $(DB_COMPOSE_FILE) -p local down -v
	$(MAKE) db-local-up

db-local-console:
	$(DOCKER) exec -it $$(docker ps -qf name=ownned_local_container) psql -h localhost -U postgres -d local_db

################################################################################
# TEST DB COMMANDS
################################################################################

test-local-up-db:
	$(DOCKER_COMPOSE) -f $(TEST_DB_COMPOSE_FILE) up -d --wait
	@sleep 1
	@echo "test database ready"

test-local-down-db:
	$(DOCKER_COMPOSE) -f $(TEST_DB_COMPOSE_FILE) down

test-migrate-up: test-local-up-db
	@PG_HOST=$(TEST_PG_HOST) PG_PORT=$(TEST_PG_PORT) PG_USER=$(TEST_PG_USER) \
	PG_PASSWORD=$(TEST_PG_PASSWORD) PG_DB=$(TEST_PG_DB) PG_SSL=$(TEST_PG_SSL) \
	SESSION_SECRET=$(or $(SESSION_SECRET),test-session-secret) \
	go run ./cmd/cli migrate up

test-migrate-down: check-migrate test-local-up-db
	@migrate -path $(PG_MIGRATION_DIR) -database $(TEST_PG_DB_URL) down

test-local: build-web test-migrate-up
	@echo "running tests"
	@go test ./... -count=1; status=$$?; \
	$(DOCKER_COMPOSE) -f $(TEST_DB_COMPOSE_FILE) down; \
	exit $$status

test-web-app:
	@pnpm run --dir=web/app test 

################################################################################
# DOCKER COMMANDS
################################################################################

check-migrate:
	@command -v migrate >/dev/null 2>&1 || { \
		echo "❌ migrate not installed"; \
		echo "👉 install: https://github.com/golang-migrate/migrate"; \
		exit 1; \
	}


migrate-create:
	migrate create -ext sql -dir $(PG_MIGRATION_DIR) -seq change_me

migrate-up: check-migrate
	migrate -path $(PG_MIGRATION_DIR) -database "$(PG_DB_URL)" up

migrate-down: check-migrate
	migrate -path $(PG_MIGRATION_DIR) -database "$(PG_DB_URL)" down

build-web:
	@cd web/app && pnpm install --frozen-lockfile && pnpm build
	@rm -rf web/dist
	@cp -r web/app/dist web/dist
	@echo "Web properly built!"

build-http: build-web
	@mkdir -p $(dir $(HTTP_SERVER_BINARY))
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
	go build -ldflags="-s -w" -o $(HTTP_SERVER_BINARY) ./cmd/server
	@echo "Bin properly compiled!"

build-http-lite:
	@mkdir -p $(dir $(HTTP_SERVER_BINARY))
	go build -o $(HTTP_SERVER_BINARY) ./cmd/server

build-cli:
	@mkdir -p $(dir $(CLI_BINARY))
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
	go build -ldflags="-s -w" -o $(CLI_BINARY) ./cmd/cli
	@echo "CLI properly compiled!"

build-all: build-server build-cli

build-server: build-http

start-http: build-http 
	@echo "Starting running HTTP Server..."
	@$(HTTP_SERVER_BINARY)

start-server-local: db-local-up start-http

superusr: 
	GOTRACEBACK=all go run ./cmd/cli superusr $(ARGS)

approot:
	go run ./cmd/cli approot $(ARGS)

migrate-up-cli:
	go run ./cmd/cli migrate up

migrate-down-cli:
	go run ./cmd/cli migrate down $(ARGS) 
