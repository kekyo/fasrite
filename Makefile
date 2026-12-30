CXX = g++
CC = gcc
CPPFLAGS = -Isrc -isystem deps/cardio/include -isystem deps/llhttp/include -DCARDIO_WITH_LINUX_IO_URING=1
CXXFLAGS = -std=c++20 -O2 -g -Wall -Wextra -Wpedantic
CFLAGS = -std=c99 -O2
LDLIBS = -luring -pthread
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

test: build/fasrite node_modules/.package-lock.json
	npm run check
	npm test

bench-http: build/fasrite
	node benchmarks/http.ts

clean:
	$(RM) $(OBJECTS) $(OBJECTS:.o=.d) build/fasrite

-include $(OBJECTS:.o=.d)
