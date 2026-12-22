.PHONY: install-dev fmt fmt-check lint typecheck build build-web build-go test check race smoke browser-smoke prefix-browser input-browser cross-browser vt-callbacks release demo-video demo-gif clean
.DEFAULT_GOAL := build

VERSION ?= $(shell cat VERSION)

install-dev:
	go mod download
	cd web && bun install --frozen-lockfile

vt-callbacks:
	bun scripts/build-vt-callbacks.ts

fmt:
	gofmt -w .
	cd web && bun run fmt
	bun fmt --no-script scripts tests

fmt-check:
	test -z "$$(gofmt -l .)"
	cd web && bun run fmt:check
	bun fmt --no-script --check scripts tests

lint: build-web
	go vet ./...
	cd web && bun run lint
	bun lint --no-script --quiet scripts tests

typecheck:
	cd web && bun run typecheck

build: build-go

build-web:
	cd web && bun run build

build-go: build-web
	CGO_ENABLED=0 go build -o bin/rexweb ./cmd/rexweb

test: build-web
	go test ./...
	cd web && bun test

check: fmt-check lint
	$(MAKE) test

race: build-web
	CGO_ENABLED=1 go test -race ./...

smoke: build-go
	sh tests/rex-smoke.sh

browser-smoke: build-go
	bun tests/browser-smoke.ts

prefix-browser: build-go
	bun tests/prefix-browser.ts

input-browser: build-go
	bun tests/input-browser.ts

cross-browser: build-web
	bun tests/cross-browser-checks.ts

release: build-web
	sh scripts/release.sh "$(VERSION)"
	bun tests/release-smoke.ts

demo-video: build-go
	sh scripts/demo-video.sh $(DEMO_SIZES)

# Rebuild a GIF preview from an existing MP4: make demo-gif DEMO_MP4=dist/demo/rexweb-pane-layout-demo-720p.mp4
demo-gif:
	sh scripts/demo-gif.sh $(or $(DEMO_MP4),dist/demo/rexweb-pane-layout-demo-720p.mp4)

clean:
	rm -rf bin dist web/dist
