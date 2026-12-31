WIN_CPU ?= x86_64
WIN_OUT ?= build/windows$(if $(filter x86,$(WIN_CPU)),-x86)
WIN_TRIPLE = $(if $(filter x86,$(WIN_CPU)),i686,x86_64)-w64-mingw32
WIN_DIST = $(if $(filter x86,$(WIN_CPU)),mingw32,mingw64)
WIN_SUFFIX = $(if $(filter x86,$(WIN_CPU)),,-x64)
NATIVE_CPU ?= $(shell uname -m)
ALLOCATOR ?= jemalloc
ifeq ($(ALLOCATOR),jemalloc)
OUT ?= build
JEMALLOC_LIBS ?= -ljemalloc
SERVER_LIBS = $(JEMALLOC_LIBS)
ALLOCATOR_CHECK = check-jemalloc
else ifeq ($(ALLOCATOR),system)
OUT ?= build/system
else
$(error ALLOCATOR must be system or jemalloc)
endif
export FASRITE_BUILD_DIR := $(abspath $(OUT))
CXX = g++
CC = gcc
# musl does not define _POSIX_C_SOURCE implicitly for cardio's fd detection.
LINUX_IO_FLAGS = -DCARDIO_HAS_POSIX_FD=1 -DCARDIO_WITH_LINUX_IO_URING=1
CPPFLAGS = -Isrc -isystem deps/cardio/include -isystem deps/llhttp/include $(LINUX_IO_FLAGS) -D_FILE_OFFSET_BITS=64
CXXFLAGS = -std=c++20 -O2 -g -Wall -Wextra -Wpedantic
CFLAGS = -std=c99 -O2
ifneq ($(DIAGNOSTIC),)
CPPFLAGS += -DFASRITE_DIAGNOSTICS $(if $(filter valgrind,$(DIAGNOSTIC)),-DFASRITE_MEMCHECK)
SANITIZE_asan = -fsanitize=address -fno-pie
SANITIZE_ubsan = -fsanitize=undefined -fno-sanitize-recover=undefined
CFLAGS += -O1 -g -fno-omit-frame-pointer $(SANITIZE_$(DIAGNOSTIC))
CXXFLAGS += -O1 -g -fno-omit-frame-pointer $(SANITIZE_$(DIAGNOSTIC))
LDFLAGS += $(SANITIZE_$(DIAGNOSTIC)) $(if $(filter asan,$(DIAGNOSTIC)),-no-pie)
endif
CPPFLAGS += -isystem deps/json/single_include $(shell pkg-config --cflags libxml-2.0)
UV_LIBS ?= -luv
LDLIBS = $(UV_LIBS) -luring -pthread -lssl -lcrypto $(shell pkg-config --libs libxml-2.0)
# -MMD omits headers under -isystem. Keep all users of cardio on the same
# dispatcher layout when the submodule is updated in an existing build.
CARDIO_HEADER = deps/cardio/include/cardio.h
OBJECTS = $(patsubst src/%.cpp,$(OUT)/%.o,$(wildcard src/*.cpp)) $(addprefix $(OUT)/llhttp/,api.o http.o llhttp.o)

.PHONY: all test clean bench-http
all: $(OUT)/fasrite

CPPCHECK ?= cppcheck
CHECK_DIR = $(OUT)
check-windows check-win-storage: CHECK_DIR = $(WIN_OUT)
CHECK_FLAGS = $(CHECK_LEVEL) --quiet -j4 --std=c++20 --enable=warning,performance,portability --inline-suppr \
    --error-exitcode=1 -Isrc -D__GNUC__=1
CHECK_ARCH = -D__$(if $(filter i686,$(1)),i386,$(if $(filter armv7l,$(1)),arm,$(if $(filter riscv64,$(1)),riscv,$(1))))__=1
CHECK_NATIVE = $(filter -DFASRITE_DIAGNOSTICS -DFASRITE_MEMCHECK,$(CPPFLAGS)) --platform=unix$(if $(filter i686 armv7l,$(NATIVE_CPU)),32,64) $(call CHECK_ARCH,$(NATIVE_CPU)) $(LINUX_IO_FLAGS)
CHECK_WINDOWS = -D_WIN32=1 $(if $(filter x86,$(WIN_CPU)),--platform=win32A -D__i386__=1,--platform=win64 -D_WIN64=1 -D__x86_64__=1) $(filter -D%,$(WIN_CPPFLAGS))

# Keep Cppcheck's per-file cache separate for each preprocessing environment.
define analyze
	@command -v $(CPPCHECK) >/dev/null || { echo "Install cppcheck to build fasrite." >&2; exit 1; }
	@mkdir -p $(CHECK_DIR)/check/$@
	$(CPPCHECK) $(CHECK_FLAGS) $(1) --cppcheck-build-dir=$(CHECK_DIR)/check/$@ $(2)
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
	$(call analyze,$(CHECK_WINDOWS),$(wildcard src/*.cpp) benchmarks/checksum.cpp tests/compatibility/adapter/native.cpp)
check-win-storage:
	$(call analyze,$(CHECK_WINDOWS) -DFASRITE_TEST,src/storage.cpp)

$(OUT)/fasrite $(OUT)/fasrite-test $(OUT)/native-driver $(OUT)/batch-driver: | check-linux
# Relink binaries left by the old default or a different allocator in the same OUT.
$(OUT)/.allocator-$(ALLOCATOR):
	@mkdir -p $(@D)
	@$(RM) $(OUT)/.allocator-jemalloc $(OUT)/.allocator-system
	@touch $@

$(OUT)/fasrite $(OUT)/fasrite-test: $(OUT)/.allocator-$(ALLOCATOR) | $(ALLOCATOR_CHECK)
.PHONY: check-jemalloc
check-jemalloc:
	@$(CC) $(LDFLAGS) -shared $(JEMALLOC_LIBS) -x c /dev/null -o /dev/null || { echo "Install libjemalloc-dev, set JEMALLOC_LIBS, or use ALLOCATOR=system." >&2; exit 1; }

$(OUT)/fasrite-test: | check-storage
$(OUT)/native-driver $(OUT)/batch-driver $(OUT)/checksum $(OUT)/get $(OUT)/extents-bench $(OUT)/sync-bench $(OUT)/splice-bench: | check-drivers
$(WIN_OUT)/fasrite.exe $(WIN_OUT)/fasrite-test.exe $(WIN_OUT)/native-driver.exe $(WIN_OUT)/checksum.exe: | check-windows
$(WIN_OUT)/fasrite-test.exe: | check-win-storage

$(OUT)/fasrite: $(OBJECTS)
	$(CXX) $(LDFLAGS) $(filter %.o,$^) $(SERVER_LIBS) $(LDLIBS) -o $@

$(OUT)/%.o: src/%.cpp $(CARDIO_HEADER)
	@mkdir -p $(@D)
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) -MMD -MP -c $< -o $@

$(OUT)/llhttp/%.o: deps/llhttp/src/%.c deps/llhttp/include/llhttp.h
	@mkdir -p $(@D)
	$(CC) $(CPPFLAGS) $(CFLAGS) -c $< -o $@

node_modules/.package-lock.json: package-lock.json
	npm ci

# Git tags and working tree changes can affect the version without touching a source file.
# Refresh the metadata on every build, but only recompile the CLI when it changes.
ifndef PREBUILT_VERSION
.PHONY: force-version
build/generated/version.h: src/version.h.in deps/azurite/package.json node_modules/.package-lock.json force-version
	@mkdir -p $(@D)
	@set -eu; \
	tmp=$$(mktemp -d "$(@D)/version.XXXXXX"); \
	trap '$(RM) -r "$$tmp"' EXIT; \
	npx --no --loglevel=warn screw-up format -i $< > "$$tmp/fasrite.h"; \
	npx --no --loglevel=warn -c 'cd deps/azurite && screw-up format --no-git-version-override -b "[[,]]"' \
	    < "$$tmp/fasrite.h" > "$$tmp/version.h"; \
	if grep -Fq -e '{version}' -e '[[' "$$tmp/version.h"; then \
	    echo "Cannot resolve fasrite or Azurite version metadata." >&2; exit 1; \
	fi; \
	cmp -s "$$tmp/version.h" "$@" || mv "$$tmp/version.h" "$@"

endif

$(OUT)/cli.o $(WIN_OUT)/cli.o check-linux check-windows: build/generated/version.h
$(OUT)/cli.o: CPPFLAGS += -Ibuild/generated
$(WIN_OUT)/cli.o: WIN_CPPFLAGS += -Ibuild/generated
check-linux check-windows: CHECK_FLAGS += -Ibuild/generated

test: $(OUT)/fasrite-test $(OUT)/checksum deps/azurite/dist/tests/blob/apis/blockblob.test.js $(OUT)/fasrite node_modules/.package-lock.json
	$(OUT)/checksum --verify
	npm run check
	FASRITE_TEST_REPORT=$(OUT)/native-tests.json npm test
	node tests/compatibility/runner/ported.ts

$(OUT)/storage-test.o: src/storage.cpp $(CARDIO_HEADER)
	@mkdir -p $(@D)
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) -DFASRITE_TEST -MMD -MP -c $< -o $@

-include $(OUT)/storage-test.d

$(OUT)/fasrite-test: $(OUT)/storage-test.o $(filter-out $(OUT)/storage.o,$(OBJECTS))
	$(CXX) $(LDFLAGS) $(filter %.o,$^) $(SERVER_LIBS) $(LDLIBS) -o $@

$(OUT)/checksum: benchmarks/checksum.cpp $(OUT)/crc64.o
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) $(LDFLAGS) $^ $(LDLIBS) -o $@

$(OUT)/offset: tests/packages/offset.cpp $(OUT)/linux_io.o $(OUT)/extents.o
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) $(LDFLAGS) $^ $(LDLIBS) -o $@

$(WIN_OUT)/offset.exe: tests/packages/offset.cpp $(WIN_OUT)/extents.o Makefile
	$(WIN_CXX) $(WIN_CPPFLAGS) $(CXXFLAGS) $(WIN_RUNTIME) $(filter-out Makefile,$^) $(WIN_LDLIBS) -o $@

$(OUT)/restrict: tests/packages/restrict.c
	@mkdir -p $(@D)
	$(CC) $(CFLAGS) -Wall -Wextra $< -o $@

.PHONY: test-io
test-io: $(OUT)/restrict $(OUT)/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	node tests/packages/io.ts
	$(OUT)/restrict 1 node tests/packages/smoke.ts $(OUT)/fasrite

.PHONY: bench-checksum
bench-checksum: $(OUT)/checksum
	$(OUT)/checksum

bench-http: $(OUT)/fasrite
	node benchmarks/http.ts

.PHONY: bench-idle
bench-idle: $(OUT)/fasrite
	node benchmarks/idle.ts

clean:
	$(RM) build/generated/version.h
	$(RM) -r build/check build/asan build/ubsan build/valgrind build/system
	$(RM) $(OUT)/.allocator-jemalloc $(OUT)/.allocator-system
	$(RM) $(OUT)/extents-bench $(OUT)/sync-bench $(OUT)/splice-bench
	$(RM) $(OUT)/get $(OBJECTS) $(OBJECTS:.o=.d) $(OUT)/fasrite $(OUT)/batch-driver $(OUT)/native-driver $(OUT)/checksum $(OUT)/fasrite-test $(OUT)/storage-test.o $(OUT)/storage-test.d $(WIN_OBJECTS) $(WIN_OBJECTS:.o=.d) $(WIN_OUT)/fasrite.exe $(WIN_OUT)/storage-test.o $(WIN_OUT)/storage-test.d $(WIN_OUT)/fasrite-test.exe $(WIN_OUT)/native-driver.exe $(WIN_OUT)/checksum.exe $(WIN_OUT)/console.exe

-include $(OBJECTS:.o=.d)

.PHONY: inventory compatibility

deps/azurite/dist/tests/blob/apis/blockblob.test.js: deps/azurite/package-lock.json
	cd deps/azurite && npm ci --ignore-scripts --no-audit --no-fund && npm run build

inventory: node_modules/.package-lock.json
	@mkdir -p build
	node tests/compatibility/runner/inventory.ts

$(OUT)/native-driver: tests/compatibility/adapter/native.cpp $(filter-out $(OUT)/main.o,$(OBJECTS))
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) $(LDFLAGS) $^ $(LDLIBS) -o $@

$(OUT)/batch-driver: tests/compatibility/adapter/batch.cpp $(filter-out $(OUT)/main.o,$(OBJECTS))
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) $(LDFLAGS) $^ $(LDLIBS) -o $@

compatibility: $(OUT)/fasrite $(OUT)/native-driver deps/azurite/dist/tests/blob/apis/blockblob.test.js inventory $(if $(filter blockblob.versioning blob/apis/blockblob.versioning all,$(SUITE)),$(OUT)/batch-driver)
	node tests/compatibility/runner/official.ts

.PHONY: bench-blob
bench-blob: $(OUT)/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	node benchmarks/blob.ts

.PHONY: bench-stream
bench-stream: $(OUT)/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	node benchmarks/stream.ts
.PHONY: compatibility-all
compatibility-all: $(OUT)/fasrite $(OUT)/batch-driver $(OUT)/native-driver deps/azurite/dist/tests/blob/apis/blockblob.test.js inventory
	SERVICE=all SUITE=all node tests/compatibility/runner/official.ts

.PHONY: compatibility-report
compatibility-report:
	node tests/compatibility/runner/summary.ts

# Cross compile against the mingw64 OpenSSL and libxml2 development packages.
# An explicit WIN_PREFIX selects an already provisioned development tree.
WIN_CACHE ?= build/cross$(if $(filter x86,$(WIN_CPU)),-x86)
WIN_PREFIX ?= $(WIN_CACHE)/$(WIN_DIST)
WIN_REPO = https://repo.msys2.org/mingw/$(WIN_DIST)
.PHONY: windows-deps
windows-deps: $(WIN_CACHE)/.installed

$(WIN_CACHE)/.installed: windows-packages$(if $(filter x86,$(WIN_CPU)),-x86).sha256
	@mkdir -p $(@D)
	@set -eu; cd $(@D); \
	while read -r digest package; do \
		if test ! -f "$$package" || ! printf '%s  %s\n' "$$digest" "$$package" | sha256sum --check --status -; then \
			curl --fail --silent --show-error --location --proto '=https' --retry 3 -o "$$package.tmp" "$(WIN_REPO)/$$package"; \
			printf '%s  %s\n' "$$digest" "$$package.tmp" | sha256sum --check -; \
			mv "$$package.tmp" "$$package"; \
		fi; \
		tar --zstd -xf "$$package" $(WIN_DIST); \
	done < "$(abspath $<)"
	@touch $@

# MSYS2 libxml2 imports the DW2 runtime on x86. Mixing static and shared
# unwinding state aborts even a caught exception in the executable.
WIN_RUNTIME = -static-libstdc++ $(if $(filter x86,$(WIN_CPU)),-shared-libgcc,-static-libgcc)
WIN_CXX ?= $(WIN_TRIPLE)-g++-posix
WIN_CC ?= $(WIN_TRIPLE)-gcc-posix
WIN_CPPFLAGS = -Isrc -isystem deps/cardio/include -isystem deps/llhttp/include -isystem deps/json/single_include \
	-isystem $(WIN_PREFIX)/include -isystem $(WIN_PREFIX)/include/libxml2 -D_WIN32_WINNT=0x0A00 -DWIN32_LEAN_AND_MEAN -DNOMINMAX
WIN_OBJECTS = $(OBJECTS:$(OUT)/%=$(WIN_OUT)/%)
ifeq ($(WIN_PREFIX),$(WIN_CACHE)/$(WIN_DIST))
$(WIN_OBJECTS) $(WIN_OUT)/storage-test.o: $(WIN_CACHE)/.installed
endif
.PHONY: windows
windows: $(WIN_OUT)/fasrite.exe

$(WIN_OUT)/%.o: src/%.cpp $(CARDIO_HEADER)
	@mkdir -p $(@D)
	$(WIN_CXX) $(WIN_CPPFLAGS) $(CXXFLAGS) -MMD -MP -c $< -o $@

$(WIN_OUT)/llhttp/%.o: deps/llhttp/src/%.c deps/llhttp/include/llhttp.h
	@mkdir -p $(@D)
	$(WIN_CC) $(WIN_CPPFLAGS) $(CFLAGS) -c $< -o $@

WIN_LDLIBS = -L$(WIN_PREFIX)/lib -lssl -lcrypto -lxml2 -lmswsock -lws2_32 -luser32

$(WIN_OUT)/fasrite.exe: $(WIN_OBJECTS) Makefile
	$(WIN_CXX) $(WIN_RUNTIME) $(filter-out Makefile,$^) $(WIN_LDLIBS) -o $@

$(WIN_OUT)/storage-test.o: src/storage.cpp $(CARDIO_HEADER)
	@mkdir -p $(@D)
	$(WIN_CXX) $(WIN_CPPFLAGS) $(CXXFLAGS) -DFASRITE_TEST -MMD -MP -c $< -o $@

$(WIN_OUT)/fasrite-test.exe: $(WIN_OUT)/storage-test.o $(filter-out $(WIN_OUT)/storage.o,$(WIN_OBJECTS)) Makefile
	$(WIN_CXX) $(WIN_RUNTIME) $(filter-out Makefile,$^) $(WIN_LDLIBS) -o $@

$(WIN_OUT)/native-driver.exe: tests/compatibility/adapter/native.cpp $(filter-out $(WIN_OUT)/main.o,$(WIN_OBJECTS)) Makefile
	$(WIN_CXX) $(WIN_CPPFLAGS) $(CXXFLAGS) $(WIN_RUNTIME) $(filter-out Makefile,$^) $(WIN_LDLIBS) -o $@

-include $(WIN_OBJECTS:.o=.d) $(WIN_OUT)/storage-test.d

.PHONY: windows-runtime windows-tests test-wine
windows-tests: windows-runtime $(WIN_OUT)/console.exe $(WIN_OUT)/fasrite-test.exe $(WIN_OUT)/native-driver.exe $(WIN_OUT)/checksum.exe

$(WIN_OUT)/checksum.exe: benchmarks/checksum.cpp $(WIN_OUT)/crc64.o Makefile
	$(WIN_CXX) $(WIN_CPPFLAGS) $(CXXFLAGS) $(WIN_RUNTIME) $(filter-out Makefile,$^) $(WIN_LDLIBS) -o $@

.PHONY: test-simd
test-simd: $(OUT)/checksum
	$(OUT)/checksum --verify
	qemu-x86_64 -cpu max,+pclmulqdq $< --expect-pclmul
	qemu-x86_64 -cpu max,-pclmulqdq $< --expect-table

windows-runtime: windows
ifeq ($(WIN_CPU),x86)
	cp "$$($(WIN_CXX) -print-file-name=libgcc_s_dw2-1.dll)" $(WIN_OUT)/
endif
	cp "$$($(WIN_CXX) -print-file-name=libwinpthread-1.dll)" $(WIN_OUT)/
	cp $(addprefix $(WIN_PREFIX)/bin/,libcrypto-3$(WIN_SUFFIX).dll libssl-3$(WIN_SUFFIX).dll libxml2-2.dll liblzma-5.dll libiconv-2.dll zlib1.dll) $(WIN_OUT)/

test-wine: export WINEARCH = win64
test-wine: export FASRITE_BUILD_DIR := $(abspath build)
test-wine: export WINEPREFIX = $(CURDIR)/build/wine
test-wine: export WINEDEBUG = -all
test-wine: windows-runtime node_modules/.package-lock.json deps/azurite/dist/tests/blob/apis/blockblob.test.js
	npm run check
	# Wine 9 starts services in system32 before it finishes creating a new prefix.
	mkdir -p "$$WINEPREFIX/drive_c/windows/system32"
	# Keep Wine running between short CLI tests. Exit 2 means it is already running.
	@set -e; \
	if wineserver -p60; then \
		trap 'wineserver -k && wineserver -w' EXIT; \
	else \
		test $$? -eq 2; \
	fi; \
	wineboot --init; \
	FASRITE_WINE=1 FASRITE_TEST_REPORT=$(WIN_OUT)/native-tests.json npm test
.PHONY: bench-queue bench-table
bench-queue bench-table: $(OUT)/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	node benchmarks/$(@:bench-%=%).ts

.PHONY: bench-sustained
bench-sustained: $(OUT)/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	node benchmarks/sustained.ts

.PHONY: bench-checkpoint
bench-checkpoint: $(OUT)/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	node benchmarks/checkpoint.ts

.PHONY: bench-compare
bench-compare: $(OUT)/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	node benchmarks/compare.ts

.PHONY: bench-writes
bench-writes: $(OUT)/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	MODE=file node benchmarks/writes.ts

$(OUT)/get: benchmarks/get.cpp $(CARDIO_HEADER)
	@mkdir -p $(@D)
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) $< -luring -pthread -o $@

.PHONY: bench-get
bench-get: $(OUT)/get $(OUT)/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	node benchmarks/get.ts

.PHONY: bench-mixed
bench-mixed: $(OUT)/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	node benchmarks/mixed.ts

.PHONY: bench-fragments
bench-fragments: $(OUT)/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js
	node benchmarks/fragments.ts

.PHONY: bench-extents
bench-extents: $(OUT)/extents-bench
	$(OUT)/extents-bench

$(OUT)/extents-bench: benchmarks/extents.cpp $(OUT)/extents.o
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) $(LDFLAGS) $^ $(LDLIBS) -o $@

.PHONY: bench-sync
bench-sync: $(OUT)/sync-bench
	$(OUT)/sync-bench

$(OUT)/sync-bench: benchmarks/sync.cpp $(CARDIO_HEADER)
	@mkdir -p $(@D)
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) $(LDFLAGS) $< -luring -pthread -o $@

.PHONY: bench-splice
bench-splice: $(OUT)/splice-bench
	$(OUT)/splice-bench

$(OUT)/splice-bench: benchmarks/splice.cpp $(CARDIO_HEADER)
	@mkdir -p $(@D)
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) $(LDFLAGS) $< -luring -pthread -lcrypto -o $@

.PHONY: test-asan test-ubsan test-valgrind diagnostic-test
test-asan test-ubsan test-valgrind: DIAG = $(@:test-%=%)
test-asan test-ubsan test-valgrind: node_modules/.package-lock.json deps/azurite/dist/tests/blob/apis/blockblob.test.js
	@mkdir -p build/$(DIAG)/logs
	@$(RM) build/$(DIAG)/logs/*
	+env -u FASRITE_BINARY -u LD_PRELOAD -u FASRITE_WINE FASRITE_DIAGNOSTIC=1 \
	    ASAN_OPTIONS=halt_on_error=1:log_path=$(abspath build/asan/logs/asan) \
	    UBSAN_OPTIONS=halt_on_error=1:print_stacktrace=1:log_path=$(abspath build/ubsan/logs/ubsan) \
	    $(MAKE) ALLOCATOR=system OUT=build/$(DIAG) DIAGNOSTIC=$(DIAG) diagnostic-test

diagnostic-test: $(OUT)/checksum $(OUT)/fasrite $(OUT)/fasrite-test $(OUT)/native-driver $(OUT)/batch-driver deps/azurite/dist/tests/blob/apis/blockblob.test.js node_modules/.package-lock.json $(if $(filter asan ubsan,$(DIAGNOSTIC)),test)
	node tests/diagnostics.ts $(DIAGNOSTIC)
	@test -z "$$(find $(OUT)/logs -name '$(DIAGNOSTIC).*' -print)" || { echo "See $(OUT)/logs" >&2; exit 1; }

.PHONY: windows-test-package test-windows-rover
windows-test-package: windows-tests deps/azurite/dist/tests/blob/apis/blockblob.test.js node_modules/.package-lock.json
	node tests/rover/package.ts

test-windows-rover: windows-test-package
	node tests/rover/run.ts

.PHONY: bench-allocator bench-allocator-report
# The A/B benchmark needs an unmodified system malloc for its baseline.
ifeq ($(ALLOCATOR),system)
bench-allocator: $(OUT)/fasrite deps/azurite/dist/tests/blob/apis/blockblob.test.js node_modules/.package-lock.json
	node benchmarks/allocator.ts

bench-allocator-report: node_modules/.package-lock.json
	node benchmarks/allocator-report.ts
else
bench-allocator bench-allocator-report:
	$(MAKE) ALLOCATOR=system $@
endif
PACKAGE_TARGETS = package-stage image package-tar-gz package-zip package-deb package-appimage package-nsis package-npm package-all
.PHONY: $(PACKAGE_TARGETS)
$(PACKAGE_TARGETS): build/generated/version.h
	node packaging/build.ts $@ "$(OS)" "$(CPU)" "$(DIST)"

.PHONY: test-packages
test-packages: node_modules/.package-lock.json deps/azurite/dist/tests/blob/apis/blockblob.test.js
	node tests/packages/release.ts "$(OS)" "$(CPU)" "$(DIST)"

$(WIN_OUT)/console.exe: tests/rover/console.c
	@mkdir -p $(@D)
	$(WIN_CC) $(CFLAGS) -Wall -Wextra -Wpedantic $< -o $@
