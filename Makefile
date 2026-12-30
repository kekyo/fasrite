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

CPPCHECK ?= cppcheck
CHECK_FLAGS = --quiet -j4 --std=c++20 --enable=warning,performance,portability --inline-suppr \
    --error-exitcode=1 -Isrc -D__GNUC__=1 -D__x86_64__=1
CHECK_NATIVE = --platform=unix64 -DCARDIO_WITH_LINUX_IO_URING=1
CHECK_WINDOWS = --platform=win64 -D_WIN32=1 -D_WIN64=1 $(filter -D%,$(WIN_CPPFLAGS))

# Keep Cppcheck's per-file cache separate for each preprocessing environment.
define analyze
	@command -v $(CPPCHECK) >/dev/null || { echo "Install cppcheck to build fasrite." >&2; exit 1; }
	@mkdir -p build/check/$@
	$(CPPCHECK) $(CHECK_FLAGS) $(1) --cppcheck-build-dir=build/check/$@ $(2)
endef

.PHONY: cppcheck check-linux check-storage check-drivers check-windows check-win-storage
cppcheck: check-linux check-storage check-drivers
check-linux:
	$(call analyze,$(CHECK_NATIVE),$(wildcard src/*.cpp))
check-storage:
	$(call analyze,$(CHECK_NATIVE) -DFASRITE_TEST,src/storage.cpp)
check-drivers:
	$(call analyze,$(CHECK_NATIVE),$(wildcard benchmarks/*.cpp tests/compatibility/adapter/*.cpp))
check-windows:
	$(call analyze,$(CHECK_WINDOWS),$(wildcard src/*.cpp) tests/compatibility/adapter/native.cpp)
check-win-storage:
	$(call analyze,$(CHECK_WINDOWS) -DFASRITE_TEST,src/storage.cpp)

build/fasrite build/fasrite-test build/native-driver build/batch-driver: | check-linux
build/fasrite-test: | check-storage
build/native-driver build/batch-driver build/checksum build/get build/extents-bench build/sync-bench build/splice-bench: | check-drivers
build/windows/fasrite.exe build/windows/fasrite-test.exe build/windows/native-driver.exe: | check-windows
build/windows/fasrite-test.exe: | check-win-storage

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

test: build/fasrite-test build/checksum deps/azurite/dist/tests/blob/apis/blockblob.test.js build/fasrite node_modules/.package-lock.json
	build/checksum --verify
	npm run check
	npm test -- --reporter=default --reporter=json --outputFile.json=build/native-tests.json
	node tests/compatibility/runner/ported.ts

build/storage-test.o: src/storage.cpp
	@mkdir -p $(@D)
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) -DFASRITE_TEST -MMD -MP -c $< -o $@

-include build/storage-test.d

build/fasrite-test: build/storage-test.o $(filter-out build/storage.o,$(OBJECTS))
	$(CXX) $(LDFLAGS) $^ $(LDLIBS) -o $@

build/checksum: benchmarks/checksum.cpp build/crc64.o
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) $(LDFLAGS) $^ $(LDLIBS) -o $@

.PHONY: bench-checksum
bench-checksum: build/checksum
	build/checksum

bench-http: build/fasrite
	node benchmarks/http.ts

.PHONY: bench-idle
bench-idle: build/fasrite
	node benchmarks/idle.ts

clean:
	$(RM) -r build/check
	$(RM) build/extents-bench build/sync-bench build/splice-bench
	$(RM) build/get $(OBJECTS) $(OBJECTS:.o=.d) build/fasrite build/batch-driver build/native-driver build/checksum build/fasrite-test build/storage-test.o build/storage-test.d $(WIN_OBJECTS) $(WIN_OBJECTS:.o=.d) build/windows/fasrite.exe build/windows/storage-test.o build/windows/storage-test.d build/windows/fasrite-test.exe build/windows/native-driver.exe

-include $(OBJECTS:.o=.d)

.PHONY: inventory compatibility

deps/azurite/dist/tests/blob/apis/blockblob.test.js: deps/azurite/package-lock.json
	cd deps/azurite && npm ci --ignore-scripts --no-audit --no-fund && npm run build

inventory: node_modules/.package-lock.json
	@mkdir -p build
	node tests/compatibility/runner/inventory.ts

build/native-driver: tests/compatibility/adapter/native.cpp $(filter-out build/main.o,$(OBJECTS))
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) $(LDFLAGS) $^ $(LDLIBS) -o $@

build/batch-driver: tests/compatibility/adapter/batch.cpp $(filter-out build/main.o,$(OBJECTS))
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) $(LDFLAGS) $^ $(LDLIBS) -o $@

compatibility: build/fasrite build/native-driver deps/azurite/dist/tests/blob/apis/blockblob.test.js inventory $(if $(filter blockblob.versioning blob/apis/blockblob.versioning all,$(SUITE)),build/batch-driver)
	node tests/compatibility/runner/official.ts

.PHONY: bench-blob
bench-blob: build/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	node benchmarks/blob.ts

.PHONY: bench-stream
bench-stream: build/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	node benchmarks/stream.ts
.PHONY: compatibility-all
compatibility-all: build/fasrite build/batch-driver build/native-driver deps/azurite/dist/tests/blob/apis/blockblob.test.js inventory
	SERVICE=all SUITE=all node tests/compatibility/runner/official.ts

.PHONY: compatibility-report
compatibility-report:
	node tests/compatibility/runner/summary.ts

# Cross compile against the mingw64 OpenSSL and libxml2 development packages.
# An explicit WIN_PREFIX selects an already provisioned development tree.
WIN_CACHE ?= build/cross
WIN_PREFIX ?= $(WIN_CACHE)/mingw64
WIN_REPO = https://repo.msys2.org/mingw/mingw64
.PHONY: windows-deps
windows-deps: $(WIN_CACHE)/.installed

$(WIN_CACHE)/.installed: windows-packages.sha256
	@mkdir -p $(@D)
	@set -eu; cd $(@D); \
	while read -r digest package; do \
		if test ! -f "$$package" || ! printf '%s  %s\n' "$$digest" "$$package" | sha256sum --check --status -; then \
			curl --fail --silent --show-error --location --proto '=https' --retry 3 -o "$$package.tmp" "$(WIN_REPO)/$$package"; \
			printf '%s  %s\n' "$$digest" "$$package.tmp" | sha256sum --check -; \
			mv "$$package.tmp" "$$package"; \
		fi; \
		tar --zstd -xf "$$package" mingw64; \
	done < "$(abspath $<)"
	@touch $@

WIN_CXX ?= x86_64-w64-mingw32-g++-posix
WIN_CC ?= x86_64-w64-mingw32-gcc-posix
WIN_CPPFLAGS = -Isrc -isystem deps/cardio/include -isystem deps/llhttp/include -isystem deps/json/single_include \
	-isystem $(WIN_PREFIX)/include -isystem $(WIN_PREFIX)/include/libxml2 -D_WIN32_WINNT=0x0A00 -DWIN32_LEAN_AND_MEAN -DNOMINMAX
WIN_OBJECTS = $(OBJECTS:build/%=build/windows/%)
ifeq ($(WIN_PREFIX),$(WIN_CACHE)/mingw64)
$(WIN_OBJECTS) build/windows/storage-test.o: $(WIN_CACHE)/.installed
endif
.PHONY: windows
windows: build/windows/fasrite.exe

build/windows/%.o: src/%.cpp
	@mkdir -p $(@D)
	$(WIN_CXX) $(WIN_CPPFLAGS) $(CXXFLAGS) -MMD -MP -c $< -o $@

build/windows/llhttp/%.o: deps/llhttp/src/%.c deps/llhttp/include/llhttp.h
	@mkdir -p $(@D)
	$(WIN_CC) $(WIN_CPPFLAGS) $(CFLAGS) -c $< -o $@

WIN_LDLIBS = -L$(WIN_PREFIX)/lib -lssl -lcrypto -lxml2 -lmswsock -lws2_32 -luser32

build/windows/fasrite.exe: $(WIN_OBJECTS)
	$(WIN_CXX) -static-libstdc++ -static-libgcc $^ $(WIN_LDLIBS) -o $@

build/windows/storage-test.o: src/storage.cpp
	@mkdir -p $(@D)
	$(WIN_CXX) $(WIN_CPPFLAGS) $(CXXFLAGS) -DFASRITE_TEST -MMD -MP -c $< -o $@

build/windows/fasrite-test.exe: build/windows/storage-test.o $(filter-out build/windows/storage.o,$(WIN_OBJECTS))
	$(WIN_CXX) -static-libstdc++ -static-libgcc $^ $(WIN_LDLIBS) -o $@

build/windows/native-driver.exe: tests/compatibility/adapter/native.cpp $(filter-out build/windows/main.o,$(WIN_OBJECTS))
	$(WIN_CXX) $(WIN_CPPFLAGS) $(CXXFLAGS) -static-libstdc++ -static-libgcc $^ $(WIN_LDLIBS) -o $@

-include $(WIN_OBJECTS:.o=.d) build/windows/storage-test.d

.PHONY: windows-runtime windows-tests test-wine
windows-tests: windows-runtime build/windows/fasrite-test.exe build/windows/native-driver.exe

windows-runtime: windows
	cp "$$($(WIN_CXX) -print-file-name=libwinpthread-1.dll)" build/windows/
	cp $(addprefix $(WIN_PREFIX)/bin/,libcrypto-3-x64.dll libssl-3-x64.dll libxml2-2.dll liblzma-5.dll libiconv-2.dll zlib1.dll) build/windows/

test-wine: windows-runtime node_modules/.package-lock.json deps/azurite/dist/tests/blob/apis/blockblob.test.js
	npm run check
	WINEARCH=win64 WINEPREFIX="$(CURDIR)/build/wine" WINEDEBUG=-all FASRITE_WINE=1 npm test
.PHONY: bench-queue bench-table
bench-queue bench-table: build/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	node benchmarks/$(@:bench-%=%).ts

.PHONY: bench-checkpoint
bench-checkpoint: build/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	node benchmarks/checkpoint.ts

.PHONY: bench-compare
bench-compare: build/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	node benchmarks/compare.ts

.PHONY: bench-writes
bench-writes: build/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	MODE=file node benchmarks/writes.ts

build/get: benchmarks/get.cpp
	@mkdir -p $(@D)
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) $< -luring -pthread -o $@

.PHONY: bench-get
bench-get: build/get build/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	node benchmarks/get.ts

.PHONY: bench-mixed
bench-mixed: build/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	node benchmarks/mixed.ts

.PHONY: bench-fragments
bench-fragments: build/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	node benchmarks/fragments.ts

.PHONY: bench-extents
bench-extents: build/extents-bench
	build/extents-bench

build/extents-bench: benchmarks/extents.cpp build/extents.o
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) $(LDFLAGS) $^ $(LDLIBS) -o $@

.PHONY: bench-sync
bench-sync: build/sync-bench
	build/sync-bench

build/sync-bench: benchmarks/sync.cpp
	@mkdir -p $(@D)
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) $(LDFLAGS) $< -luring -pthread -o $@

.PHONY: bench-splice
bench-splice: build/splice-bench
	build/splice-bench

build/splice-bench: benchmarks/splice.cpp
	@mkdir -p $(@D)
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) $(LDFLAGS) $< -luring -pthread -lcrypto -o $@
