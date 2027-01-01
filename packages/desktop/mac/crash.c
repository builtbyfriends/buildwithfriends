/* Async-signal-safe native crash writer for macOS: writes pending-crash.json on fatal signals. */
#include <execinfo.h>
#include <fcntl.h>
#include <mach-o/dyld.h>
#include <mach-o/loader.h>
#include <signal.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>

#define CRASH_PATH_CAP 1024
#define CRASH_TAG_CAP 128
#define CRASH_BUF_CAP 4096
#define CRASH_MAX_FRAMES 32
#define CRASH_ALTSTACK_SIZE (64 * 1024)

static char g_crash_path[CRASH_PATH_CAP];
static char g_binary_uuid[40];
static uintptr_t g_load_addr = 0;
static char g_last_msg_tag[CRASH_TAG_CAP];
static uint8_t g_altstack[CRASH_ALTSTACK_SIZE];
static int g_installed = 0;

static void append_str(char *buf, size_t cap, size_t *pos, const char *s) {
    while (*s && *pos + 1 < cap) {
        buf[(*pos)++] = *s++;
    }
}

static void append_hex_u64(char *buf, size_t cap, size_t *pos, uint64_t val) {
    static const char hex[] = "0123456789abcdef";
    append_str(buf, cap, pos, "0x");
    for (int shift = 60; shift >= 0; shift -= 4) {
        if (*pos + 1 < cap) {
            buf[(*pos)++] = hex[(val >> shift) & 0xf];
        }
    }
}

static void read_main_binary_info(void) {
    const struct mach_header *hdr = _dyld_get_image_header(0);
    if (!hdr) return;
    g_load_addr = (uintptr_t)hdr;

    const uint8_t *cmd_ptr = NULL;
    uint32_t ncmds = 0;
    if (hdr->magic == MH_MAGIC_64) {
        const struct mach_header_64 *h64 = (const struct mach_header_64 *)hdr;
        cmd_ptr = (const uint8_t *)(h64 + 1);
        ncmds = h64->ncmds;
    } else if (hdr->magic == MH_MAGIC) {
        cmd_ptr = (const uint8_t *)(hdr + 1);
        ncmds = hdr->ncmds;
    } else {
        return;
    }

    static const char hex[] = "0123456789ABCDEF";
    for (uint32_t i = 0; i < ncmds; i++) {
        const struct load_command *lc = (const struct load_command *)cmd_ptr;
        if (lc->cmd == LC_UUID && lc->cmdsize >= sizeof(struct uuid_command)) {
            const struct uuid_command *uc = (const struct uuid_command *)cmd_ptr;
            size_t out = 0;
            for (int b = 0; b < 16; b++) {
                if (b == 4 || b == 6 || b == 8 || b == 10) g_binary_uuid[out++] = '-';
                g_binary_uuid[out++] = hex[(uc->uuid[b] >> 4) & 0xf];
                g_binary_uuid[out++] = hex[uc->uuid[b] & 0xf];
            }
            g_binary_uuid[out] = '\0';
            return;
        }
        if (lc->cmdsize == 0) break;
        cmd_ptr += lc->cmdsize;
    }
}

static const char *signal_name(int sig) {
    switch (sig) {
        case SIGSEGV: return "SIGSEGV";
        case SIGABRT: return "SIGABRT";
        case SIGBUS:  return "SIGBUS";
        case SIGILL:  return "SIGILL";
        case SIGFPE:  return "SIGFPE";
        default:      return "UNKNOWN";
    }
}

static void bwf_crash_handler(int sig) {
    if (g_crash_path[0] != '\0') {
        void *frames[CRASH_MAX_FRAMES];
        int count = backtrace(frames, CRASH_MAX_FRAMES);

        char buf[CRASH_BUF_CAP];
        size_t pos = 0;
        append_str(buf, sizeof(buf), &pos, "{\"signal\":\"");
        append_str(buf, sizeof(buf), &pos, signal_name(sig));
        append_str(buf, sizeof(buf), &pos, "\",\"binary_uuid\":\"");
        append_str(buf, sizeof(buf), &pos, g_binary_uuid);
        append_str(buf, sizeof(buf), &pos, "\",\"load_addr\":\"");
        append_hex_u64(buf, sizeof(buf), &pos, (uint64_t)g_load_addr);
        append_str(buf, sizeof(buf), &pos, "\",\"last_msg_tag\":\"");
        append_str(buf, sizeof(buf), &pos, g_last_msg_tag);
        append_str(buf, sizeof(buf), &pos, "\",\"frames_hex\":\"");
        for (int i = 0; i < count; i++) {
            if (i > 0) append_str(buf, sizeof(buf), &pos, " ");
            append_hex_u64(buf, sizeof(buf), &pos, (uint64_t)(uintptr_t)frames[i]);
        }
        append_str(buf, sizeof(buf), &pos, "\"}\n");

        int fd = open(g_crash_path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
        if (fd >= 0) {
            ssize_t _ignored = write(fd, buf, pos);
            (void)_ignored;
            close(fd);
        }
    }
    raise(sig);
}

void bwf_crash_install(const uint8_t *path, uint64_t path_len) {
    if (path_len == 0 || path_len >= CRASH_PATH_CAP) return;
    memcpy(g_crash_path, path, (size_t)path_len);
    g_crash_path[path_len] = '\0';

    if (g_installed) return;
    g_installed = 1;
    read_main_binary_info();

    stack_t ss;
    ss.ss_sp = g_altstack;
    ss.ss_size = sizeof(g_altstack);
    ss.ss_flags = 0;
    sigaltstack(&ss, NULL);

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = bwf_crash_handler;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = SA_ONSTACK | SA_RESETHAND;

    sigaction(SIGSEGV, &sa, NULL);
    sigaction(SIGABRT, &sa, NULL);
    sigaction(SIGBUS, &sa, NULL);
    sigaction(SIGILL, &sa, NULL);
    sigaction(SIGFPE, &sa, NULL);
}

void bwf_crash_set_msg_tag(const uint8_t *tag, uint64_t tag_len) {
    size_t n = tag_len < (CRASH_TAG_CAP - 1) ? (size_t)tag_len : (CRASH_TAG_CAP - 1);
    size_t out = 0;
    for (size_t i = 0; i < n; i++) {
        uint8_t c = tag[i];
        if (c >= 0x20 && c < 0x7f && c != '"' && c != '\\') {
            g_last_msg_tag[out++] = (char)c;
        }
    }
    g_last_msg_tag[out] = '\0';
}
