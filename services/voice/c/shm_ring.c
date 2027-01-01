#if !defined(__APPLE__) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif

#include <errno.h>
#include <fcntl.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

#define BWF_SHM_MAGIC        0x42574652u
#define BWF_SHM_VERSION      1u
#define BWF_SHM_CAPACITY     1024u
#define BWF_SHM_SLOT_SIZE    1280u
#define BWF_SHM_MAX_PAYLOAD  1200u

typedef struct {
    _Atomic uint32_t magic;
    uint32_t version;
    uint32_t capacity;
    uint32_t slot_size;
    uint8_t  _pad0[48];
    _Alignas(64) _Atomic uint64_t write_idx;
    _Alignas(64) _Atomic uint64_t read_idx;
    _Alignas(64) _Atomic uint64_t dropped_oldest;
    _Alignas(64) _Atomic uint64_t total_pushed;
    uint8_t  _pad1[56];
} ShmRingHeader;

typedef struct {
    _Alignas(64) _Atomic uint64_t seq_stamp;
    uint32_t ssrc;
    uint32_t rtp_ts;
    uint16_t rtp_seq;
    uint16_t payload_len;
    uint8_t  audio_level;
    uint8_t  flags;
    uint8_t  _pad[10];
    uint8_t  payload[BWF_SHM_MAX_PAYLOAD];
    uint8_t  _tail[48];
} ShmSlot;

_Static_assert(sizeof(ShmRingHeader) == 320, "ShmRingHeader must be 320 bytes");
_Static_assert(sizeof(ShmSlot) == 1280, "ShmSlot must be 1280 bytes");

typedef struct {
    ShmRingHeader *hdr;
    ShmSlot *slots;
    size_t map_bytes;
    int32_t is_producer;
} BwfShmRing;

static size_t shm_total_bytes(void) {
    return sizeof(ShmRingHeader) + ((size_t)BWF_SHM_CAPACITY * sizeof(ShmSlot));
}

uint64_t bwf_shm_ring_open(const char *path, int32_t create, int32_t use_posix_shm) {
    if (path == NULL || path[0] == '\0') {
        return 0ULL;
    }

    const size_t total = shm_total_bytes();
    int fd = -1;
    if (use_posix_shm != 0) {
        int oflag = create != 0 ? (O_RDWR | O_CREAT) : O_RDWR;
        fd = shm_open(path, oflag, 0660);
    } else {
        int oflag = create != 0 ? (O_RDWR | O_CREAT) : O_RDWR;
        fd = open(path, oflag, 0660);
    }
    if (fd < 0) {
        return 0ULL;
    }

    if (create != 0) {
        if (ftruncate(fd, (off_t)total) != 0) {
            close(fd);
            return 0ULL;
        }
    } else {
        struct stat st;
        if (fstat(fd, &st) != 0 || (size_t)st.st_size < total) {
            close(fd);
            return 0ULL;
        }
    }

    void *mapped = mmap(NULL, total, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (mapped == MAP_FAILED) {
        return 0ULL;
    }

    ShmRingHeader *hdr = (ShmRingHeader *)mapped;
    if (create != 0) {
        memset(mapped, 0, total);
        hdr->version = BWF_SHM_VERSION;
        hdr->capacity = BWF_SHM_CAPACITY;
        hdr->slot_size = BWF_SHM_SLOT_SIZE;
        atomic_init(&hdr->write_idx, 0ULL);
        atomic_init(&hdr->read_idx, 0ULL);
        atomic_init(&hdr->dropped_oldest, 0ULL);
        atomic_init(&hdr->total_pushed, 0ULL);
        atomic_thread_fence(memory_order_release);
        atomic_store_explicit(&hdr->magic, BWF_SHM_MAGIC, memory_order_release);
    } else {
        uint32_t magic = atomic_load_explicit(&hdr->magic, memory_order_acquire);
        if (magic != BWF_SHM_MAGIC ||
            hdr->version != BWF_SHM_VERSION ||
            hdr->capacity != BWF_SHM_CAPACITY ||
            hdr->slot_size != BWF_SHM_SLOT_SIZE) {
            munmap(mapped, total);
            return 0ULL;
        }
    }

    BwfShmRing *ring = (BwfShmRing *)calloc(1, sizeof(BwfShmRing));
    if (ring == NULL) {
        munmap(mapped, total);
        return 0ULL;
    }
    ring->hdr = hdr;
    ring->slots = (ShmSlot *)((uint8_t *)mapped + sizeof(ShmRingHeader));
    ring->map_bytes = total;
    ring->is_producer = create != 0 ? 1 : 0;
    return (uint64_t)(uintptr_t)ring;
}

void bwf_shm_ring_close(uint64_t handle) {
    if (handle == 0ULL) {
        return;
    }
    BwfShmRing *ring = (BwfShmRing *)(uintptr_t)handle;
    if (ring->hdr != NULL && ring->map_bytes > 0) {
        munmap((void *)ring->hdr, ring->map_bytes);
    }
    free(ring);
}

int32_t bwf_shm_ring_push(
    uint64_t handle,
    uint32_t ssrc,
    uint16_t rtp_seq,
    uint32_t rtp_ts,
    uint8_t audio_level,
    uint8_t flags,
    const uint8_t *payload,
    uint32_t payload_len
) {
    if (handle == 0ULL || payload_len > BWF_SHM_MAX_PAYLOAD) {
        return -1;
    }
    if (payload_len > 0u && payload == NULL) {
        return -1;
    }

    BwfShmRing *ring = (BwfShmRing *)(uintptr_t)handle;
    ShmRingHeader *hdr = ring->hdr;
    const uint64_t cap = (uint64_t)BWF_SHM_CAPACITY;

    uint64_t w = atomic_load_explicit(&hdr->write_idx, memory_order_relaxed);
    uint64_t r = atomic_load_explicit(&hdr->read_idx, memory_order_acquire);

    // Non-blocking drop-oldest eviction when consumer stalls or lags.
    while (w >= r && (w - r) >= cap) {
        uint64_t target_r = w - cap + 1ULL;
        if (atomic_compare_exchange_weak_explicit(
                &hdr->read_idx,
                &r,
                target_r,
                memory_order_acq_rel,
                memory_order_acquire)) {
            atomic_fetch_add_explicit(&hdr->dropped_oldest, 1ULL, memory_order_relaxed);
            break;
        }
    }

    ShmSlot *slot = &ring->slots[w % cap];
    uint64_t stamp = atomic_load_explicit(&slot->seq_stamp, memory_order_relaxed);
    uint64_t odd_stamp = (stamp & 1ULL) != 0ULL ? stamp : (stamp + 1ULL);
    uint64_t even_stamp = odd_stamp + 1ULL;

    // Seqlock write begin (odd stamp).
    atomic_store_explicit(&slot->seq_stamp, odd_stamp, memory_order_release);
    atomic_thread_fence(memory_order_release);

    slot->ssrc = ssrc;
    slot->rtp_ts = rtp_ts;
    slot->rtp_seq = rtp_seq;
    slot->payload_len = (uint16_t)payload_len;
    slot->audio_level = audio_level;
    slot->flags = flags;
    if (payload_len > 0u) {
        memcpy(slot->payload, payload, (size_t)payload_len);
    }

    // Seqlock write commit (even stamp) followed by write_idx publish.
    atomic_store_explicit(&slot->seq_stamp, even_stamp, memory_order_release);
    atomic_store_explicit(&hdr->write_idx, w + 1ULL, memory_order_release);
    atomic_fetch_add_explicit(&hdr->total_pushed, 1ULL, memory_order_relaxed);
    return 0;
}

int32_t bwf_shm_ring_pop(
    uint64_t handle,
    uint32_t *out_meta_6,
    uint8_t *out_payload,
    uint32_t out_cap
) {
    if (handle == 0ULL || out_meta_6 == NULL || out_payload == NULL || out_cap < BWF_SHM_MAX_PAYLOAD) {
        return -1;
    }

    BwfShmRing *ring = (BwfShmRing *)(uintptr_t)handle;
    ShmRingHeader *hdr = ring->hdr;
    const uint64_t cap = (uint64_t)BWF_SHM_CAPACITY;

    for (;;) {
        uint64_t r = atomic_load_explicit(&hdr->read_idx, memory_order_acquire);
        uint64_t w = atomic_load_explicit(&hdr->write_idx, memory_order_acquire);
        if (r >= w) {
            return 0;
        }

        if ((w - r) > cap) {
            uint64_t jump_r = w - cap;
            (void)atomic_compare_exchange_weak_explicit(
                &hdr->read_idx,
                &r,
                jump_r,
                memory_order_acq_rel,
                memory_order_acquire);
            continue;
        }

        ShmSlot *slot = &ring->slots[r % cap];
        uint64_t s1 = atomic_load_explicit(&slot->seq_stamp, memory_order_acquire);
        if ((s1 & 1ULL) != 0ULL) {
            uint64_t next_r = r + 1ULL;
            (void)atomic_compare_exchange_weak_explicit(
                &hdr->read_idx,
                &r,
                next_r,
                memory_order_acq_rel,
                memory_order_acquire);
            continue;
        }

        uint32_t ssrc = slot->ssrc;
        uint32_t rtp_ts = slot->rtp_ts;
        uint16_t rtp_seq = slot->rtp_seq;
        uint16_t plen = slot->payload_len;
        uint8_t level = slot->audio_level;
        uint8_t flags = slot->flags;
        if (plen > BWF_SHM_MAX_PAYLOAD) {
            plen = BWF_SHM_MAX_PAYLOAD;
        }
        if (plen > 0u) {
            memcpy(out_payload, slot->payload, (size_t)plen);
        }

        atomic_thread_fence(memory_order_acquire);
        uint64_t s2 = atomic_load_explicit(&slot->seq_stamp, memory_order_acquire);
        uint64_t w2 = atomic_load_explicit(&hdr->write_idx, memory_order_acquire);

        if (s1 != s2 || (s2 & 1ULL) != 0ULL || (w2 >= r && (w2 - r) > cap)) {
            uint64_t skip_r = (w2 > cap && (w2 - r) > cap) ? (w2 - cap) : (r + 1ULL);
            (void)atomic_compare_exchange_weak_explicit(
                &hdr->read_idx,
                &r,
                skip_r,
                memory_order_acq_rel,
                memory_order_acquire);
            continue;
        }

        uint64_t next_r = r + 1ULL;
        if (atomic_compare_exchange_strong_explicit(
                &hdr->read_idx,
                &r,
                next_r,
                memory_order_acq_rel,
                memory_order_acquire)) {
            out_meta_6[0] = ssrc;
            out_meta_6[1] = (uint32_t)rtp_seq;
            out_meta_6[2] = rtp_ts;
            out_meta_6[3] = (uint32_t)level;
            out_meta_6[4] = (uint32_t)flags;
            out_meta_6[5] = (uint32_t)plen;
            return 1;
        }
    }
}

int32_t bwf_shm_ring_stats(uint64_t handle, uint64_t *out_stats_4) {
    if (handle == 0ULL || out_stats_4 == NULL) {
        return -1;
    }
    BwfShmRing *ring = (BwfShmRing *)(uintptr_t)handle;
    ShmRingHeader *hdr = ring->hdr;
    out_stats_4[0] = atomic_load_explicit(&hdr->write_idx, memory_order_acquire);
    out_stats_4[1] = atomic_load_explicit(&hdr->read_idx, memory_order_acquire);
    out_stats_4[2] = atomic_load_explicit(&hdr->dropped_oldest, memory_order_relaxed);
    out_stats_4[3] = atomic_load_explicit(&hdr->total_pushed, memory_order_relaxed);
    return 0;
}
