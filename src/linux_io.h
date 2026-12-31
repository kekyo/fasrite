/* fasrite - Faster native Azurite implementation
 * Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
 * Under MIT.
 * https://github.com/kekyo/fasrite/
 */

#pragma once
#ifndef _WIN32
#include <cardio.h>
#include <memory>
#include <optional>
#include <span>
#include <set>
#include <string>

namespace fasrite {
struct file_loop;

/// Process-local Linux backend, selected before storage or listeners are opened.
/// Keep this object and borrowed buffers alive until their last completion.
struct io_engine {
    std::optional<cardio::io_uring> ring; ///< Present only on the kernel path.
    std::set<int> sockets; ///< Live sockets on the service dispatcher.
    cardio::cancellation_source stopping; ///< Stops timers and connection acceptance.
    std::string description; ///< Selected backend and optional fallback reason.

    /// Probe kernel support and create the selected backend.
    /// @param entries Queue capacity for the kernel backend.
    explicit io_engine(unsigned entries);
    ~io_engine();

    /// Create a directory with the given permission bits.
    /// @param path Directory name.
    /// @param mode Initial mode before umask.
    /// @return Completion or system error.
    cardio::promise<void> mkdir(const std::string& path,int mode);
    /// Open a regular file or directory.
    /// @param path File name.
    /// @param flags Linux open flags.
    /// @param mode Creation permissions before umask.
    /// @return Owned descriptor.
    cardio::promise<int> open(const std::string& path,int flags,int mode=0);
    /// Release an owned descriptor.
    /// @param fd Descriptor to close.
    /// @return Completion or system error.
    cardio::promise<void> close(int fd);
    /// Flush buffered changes.
    /// @param fd File or directory to synchronize.
    /// @return Completion or system error.
    cardio::promise<void> fsync(int fd);
    /// Measure an open file.
    /// @param fd File descriptor.
    /// @return Length in bytes.
    cardio::promise<uint64_t> size(int fd);
    /// Move a file atomically.
    /// @param from Existing path.
    /// @param to Destination path.
    /// @return Completion or system error.
    cardio::promise<void> rename(const std::string& from,const std::string& to);
    /// Remove a file.
    /// @param path Existing path.
    /// @return Completion or system error.
    cardio::promise<void> unlink(const std::string& path);
    /// Read into a borrowed buffer.
    /// @param fd Input descriptor.
    /// @param bytes Destination valid through completion.
    /// @param offset Absolute byte position, or -1 for sequential reads.
    /// @return Number of bytes received.
    cardio::promise<size_t> read(int fd,std::span<std::byte> bytes,int64_t offset=-1);
    /// Write a borrowed buffer.
    /// @param fd Output descriptor.
    /// @param bytes Source valid through completion.
    /// @param offset Absolute byte position, or -1 for sequential writes.
    /// @return Number of bytes transferred.
    cardio::promise<size_t> write(int fd,std::span<const std::byte> bytes,int64_t offset=-1);
private:
    std::unique_ptr<file_loop> files;
};
}
#endif
