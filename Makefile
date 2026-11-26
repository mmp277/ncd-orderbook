BASE_URL ?= http://localhost:8080
ADMIN_KEY ?= local-admin-key

.PHONY: up down test burst burst-quick

up:
	docker compose up --build -d

down:
	docker compose down -v

test:
	npm test

# Full opening-minute burst (20k clients) against BASE_URL.
burst:
	node burst/burst.mjs $(BASE_URL) $(ADMIN_KEY)

# Smaller smoke burst (2k clients).
burst-quick:
	CLIENTS=2000 QUOTA_IV=5000 S1_CAP=400 SHARED_PANS=10 node burst/burst.mjs $(BASE_URL) $(ADMIN_KEY)
