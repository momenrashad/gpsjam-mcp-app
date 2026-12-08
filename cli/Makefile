.PHONY: build test lint install clean

BIN_EXT := $(if $(filter windows,$(shell go env GOOS)),.exe,)

build:
	go build -trimpath -o bin/gpsjam-pp-cli$(BIN_EXT) ./cmd/gpsjam-pp-cli

test:
	go test ./...

lint:
	golangci-lint run

install:
	go install ./cmd/gpsjam-pp-cli

clean:
	rm -rf bin/

build-mcp:
	go build -trimpath -o bin/gpsjam-pp-mcp$(BIN_EXT) ./cmd/gpsjam-pp-mcp

install-mcp:
	go install ./cmd/gpsjam-pp-mcp

build-all: build build-mcp
