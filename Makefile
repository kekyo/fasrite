CXX = g++
CC = gcc
CPPFLAGS = -Isrc -isystem deps/cardio/include -isystem deps/llhttp/include -DCARDIO_WITH_LINUX_IO_URING=1
CXXFLAGS = -std=c++20 -O2 -g -Wall -Wextra -Wpedantic
CFLAGS = -std=c99 -O2
CPPFLAGS += -isystem deps/json/single_include $(shell pkg-config --cflags libxml-2.0)
LDLIBS = -luring -pthread -lssl -lcrypto $(shell pkg-config --libs libxml-2.0)
OBJECTS = $(patsubst src/%.cpp,build/%.o,$(wildcard src/*.cpp)) $(addprefix build/llhttp/,api.o http.o llhttp.o)

.PHONY: all test clean bench-http
all: build/fasrite

build/fasrite: $(OBJECTS)
	$(CXX) $(LDFLAGS) $^ $(LDLIBS) -o $@

build/%.o: src/%.cpp
	@mkdir -p $(@D)
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) -MMD -MP -c $< -o $@

build/llhttp/%.o: deps/llhttp/src/%.c deps/llhttp/include/llhttp.h
	@mkdir -p $(@D)
	$(CC) $(CPPFLAGS) $(CFLAGS) -c $< -o $@

node_modules/.package-lock.json: package-lock.json
	npm ci

test: deps/azurite/dist/tests/blob/apis/blockblob.test.js build/fasrite node_modules/.package-lock.json
	npm run check
	npm test

bench-http: build/fasrite
	node benchmarks/http.ts

clean:
	$(RM) $(OBJECTS) $(OBJECTS:.o=.d) build/fasrite

-include $(OBJECTS:.o=.d)

.PHONY: inventory compatibility

deps/azurite/dist/tests/blob/apis/blockblob.test.js: deps/azurite/package-lock.json
	cd deps/azurite && npm ci --ignore-scripts --no-audit --no-fund && npm run build

inventory: node_modules/.package-lock.json
	@mkdir -p build
	node tests/compatibility/runner/inventory.ts

compatibility: build/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js inventory
	node tests/compatibility/runner/official.ts

.PHONY: bench-blob
bench-blob: build/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	node benchmarks/blob.ts

.PHONY: bench-stream
bench-stream: build/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	node benchmarks/stream.ts
.PHONY: compatibility-all
compatibility-all: build/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js inventory
	SERVICE=all SUITE=all node tests/compatibility/runner/official.ts
