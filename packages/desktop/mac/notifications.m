/* Notifications under the app's own name and icon, which also show while the app is in front. */
#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#import <math.h>

/* How many clicks wait for the app, and how many notifications wait for their turn. */
static const NSUInteger KEPT = 32;

/* The time between two notifications. While the app is in front, macOS shows only one of those that come together. */
static const int64_t APART = 2 * NSEC_PER_SEC;

@interface BWFNotifications : NSObject <UNUserNotificationCenterDelegate>
@property(readonly) NSMutableArray<NSString *> *clicks;
@property(readonly) NSMutableArray<UNNotificationRequest *> *waiting;
/* Whether something takes care of those that wait. */
@property BOOL sending;
@end

@implementation BWFNotifications
- (instancetype)init {
    self = [super init];
    if (self != nil) {
        _clicks = [NSMutableArray array];
        _waiting = [NSMutableArray array];
    }
    return self;
}

/* macOS refuses a second question for permission while the first is open, so all of them wait for one answer. */
- (void)send:(UNNotificationRequest *)request {
    @synchronized(self) {
        if (self.waiting.count == KEPT) [self.waiting removeObjectAtIndex:0];
        [self.waiting addObject:request];
        if (self.sending) return;
        self.sending = YES;
    }
    // The person sees the question only the first time.
    [UNUserNotificationCenter.currentNotificationCenter
        requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionSound
                      completionHandler:^(BOOL granted, NSError *error) {
        if (granted) {
            [self sendNext];
            return;
        }
        @synchronized(self) {
            [self.waiting removeAllObjects];
            self.sending = NO;
        }
    }];
}

- (void)sendNext {
    UNNotificationRequest *next;
    @synchronized(self) {
        next = self.waiting.firstObject;
        if (next == nil) {
            self.sending = NO;
            return;
        }
        [self.waiting removeObjectAtIndex:0];
    }
    [UNUserNotificationCenter.currentNotificationCenter addNotificationRequest:next withCompletionHandler:nil];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, APART), dispatch_get_main_queue(), ^{ [self sendNext]; });
}

- (void)dismiss:(NSString *)identifier {
    @synchronized(self) {
        NSIndexSet *found = [self.waiting indexesOfObjectsPassingTest:^BOOL(UNNotificationRequest *one, NSUInteger at, BOOL *stop) {
            return [one.identifier isEqualToString:identifier];
        }];
        [self.waiting removeObjectsAtIndexes:found];
    }
    UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
    [center removePendingNotificationRequestsWithIdentifiers:@[ identifier ]];
    [center removeDeliveredNotificationsWithIdentifiers:@[ identifier ]];
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions))done {
    UNNotificationPresentationOptions options = UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList;
    if (notification.request.content.sound != nil) options |= UNNotificationPresentationOptionSound;
    done(options);
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
    didReceiveNotificationResponse:(UNNotificationResponse *)response
             withCompletionHandler:(void (^)(void))done {
    if ([response.actionIdentifier isEqualToString:UNNotificationDefaultActionIdentifier]) {
        @synchronized(self) {
            if (self.clicks.count == KEPT) [self.clicks removeObjectAtIndex:0];
            [self.clicks addObject:response.notification.request.identifier];
        }
    }
    done();
}
@end

static BWFNotifications *app_notifications(void) {
    static BWFNotifications *it = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        // `currentNotificationCenter` raises an exception outside of an app bundle.
        if (NSBundle.mainBundle.bundleIdentifier == nil) return;
        it = [[BWFNotifications alloc] init];
        UNUserNotificationCenter.currentNotificationCenter.delegate = it;
    });
    return it;
}

static NSString *text_of(const uint8_t *bytes, uint64_t len) {
    return [[NSString alloc] initWithBytes:bytes length:len encoding:NSUTF8StringEncoding] ?: @"";
}

/* 0 when the app isn't in a bundle, so that it has no name to send one under. */
uint8_t bwf_notify(const uint8_t *id, uint64_t id_len, const uint8_t *title, uint64_t title_len, const uint8_t *body,
                   uint64_t body_len, uint8_t sound) {
    @autoreleasepool {
        BWFNotifications *it = app_notifications();
        if (it == nil) return 0;
        UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
        content.title = text_of(title, title_len);
        content.body = text_of(body, body_len);
        if (sound) content.sound = UNNotificationSound.defaultSound;
        [it send:[UNNotificationRequest requestWithIdentifier:text_of(id, id_len) content:content trigger:nil]];
        return 1;
    }
}

void bwf_notify_dismiss(const uint8_t *id, uint64_t id_len) {
    @autoreleasepool {
        [app_notifications() dismiss:text_of(id, id_len)];
    }
}

/* The length of the id of the oldest click, which it takes away and copies to `into`, or 0. */
uint64_t bwf_notify_clicked(uint8_t *into, uint64_t room) {
    @autoreleasepool {
        BWFNotifications *it = app_notifications();
        if (it == nil) return 0;
        @synchronized(it) {
            NSString *first = it.clicks.firstObject;
            if (first == nil) return 0;
            [it.clicks removeObjectAtIndex:0];
            NSData *bytes = [first dataUsingEncoding:NSUTF8StringEncoding];
            if (bytes.length > room) return 0;
            [bytes getBytes:into length:bytes.length];
            return bytes.length;
        }
    }
}

static NSData *bwf_build_wav_chime(uint8_t kind) {
    const uint32_t sample_rate = 44100;
    const double duration = (kind == 0) ? 0.28 : (kind == 1 ? 0.20 : 0.34);
    const uint32_t frames = (uint32_t)(sample_rate * duration);
    const uint32_t data_bytes = frames * 2;
    const uint32_t file_bytes = 44 + data_bytes;
    NSMutableData *wav = [NSMutableData dataWithLength:file_bytes];
    uint8_t *buf = (uint8_t *)wav.mutableBytes;
    memcpy(buf + 0, "RIFF", 4);
    uint32_t riff_size = file_bytes - 8;
    memcpy(buf + 4, &riff_size, 4);
    memcpy(buf + 8, "WAVEfmt ", 8);
    uint32_t fmt_size = 16;
    uint16_t audio_fmt = 1, channels = 1, block_align = 2, bits = 16;
    uint32_t byte_rate = sample_rate * 2;
    memcpy(buf + 16, &fmt_size, 4);
    memcpy(buf + 20, &audio_fmt, 2);
    memcpy(buf + 22, &channels, 2);
    memcpy(buf + 24, &sample_rate, 4);
    memcpy(buf + 28, &byte_rate, 4);
    memcpy(buf + 32, &block_align, 2);
    memcpy(buf + 34, &bits, 2);
    memcpy(buf + 36, "data", 4);
    memcpy(buf + 40, &data_bytes, 4);

    int16_t *pcm = (int16_t *)(buf + 44);
    const double two_pi = 2.0 * M_PI;
    for (uint32_t i = 0; i < frames; i++) {
        double t = (double)i / (double)sample_rate;
        double s = 0.0;
        if (kind == 0) {
            /* Mention / DM: crisp rising fifth bell (E5 -> B5) */
            double a1 = (t < 0.004 ? t / 0.004 : 1.0) * exp(-t * 14.0);
            s += a1 * (0.70 * sin(two_pi * 659.25 * t) + 0.22 * sin(two_pi * 1318.5 * t));
            if (t >= 0.065) {
                double t2 = t - 0.065;
                double a2 = (t2 < 0.004 ? t2 / 0.004 : 1.0) * exp(-t2 * 11.0);
                s += a2 * (0.75 * sin(two_pi * 987.77 * t2) + 0.20 * sin(two_pi * 1975.53 * t2));
            }
        } else if (kind == 1) {
            /* Reply done: soft warm marimba/glass note (G5) */
            double a = (t < 0.004 ? t / 0.004 : 1.0) * exp(-t * 16.0);
            s = a * (0.78 * sin(two_pi * 783.99 * t) + 0.18 * sin(two_pi * 1567.98 * t));
        } else {
            /* Approval needed: clean rising triad (C5 -> G5 -> C6) */
            double notes[3][2] = {{0.0, 523.25}, {0.075, 783.99}, {0.15, 1046.50}};
            for (int n = 0; n < 3; n++) {
                if (t >= notes[n][0]) {
                    double tn = t - notes[n][0];
                    double an = (tn < 0.004 ? tn / 0.004 : 1.0) * exp(-tn * 12.0);
                    s += an * 0.48 * sin(two_pi * notes[n][1] * tn);
                }
            }
        }
        double clamped = fmax(-1.0, fmin(1.0, s * 0.35));
        pcm[i] = (int16_t)(clamped * 32767.0);
    }
    return wav;
}

static NSString *bwf_find_sound_file(NSString *name) {
    NSArray<NSString *> *exts = @[ @"mp3", @"wav", @"caf", @"aiff" ];
    NSMutableArray<NSString *> *dirs = [NSMutableArray array];
    NSString *home = NSHomeDirectory();
    if (home.length > 0) [dirs addObject:[home stringByAppendingPathComponent:@".config/bwf/sounds"]];
    NSString *res = NSBundle.mainBundle.resourcePath;
    if (res.length > 0) [dirs addObject:[res stringByAppendingPathComponent:@"sounds"]];
    [dirs addObject:@"sounds"];
    NSFileManager *fm = NSFileManager.defaultManager;
    for (NSString *dir in dirs) {
        for (NSString *ext in exts) {
            NSString *path = [[dir stringByAppendingPathComponent:name] stringByAppendingPathExtension:ext];
            if ([fm isReadableFileAtPath:path]) return path;
        }
    }
    return nil;
}

void bwf_notify_sound(uint8_t kind) {
    @autoreleasepool {
        static NSMutableArray<NSSound *> *active_sounds = nil;
        static NSData *chimes[3] = {nil, nil, nil};
        static dispatch_once_t once;
        dispatch_once(&once, ^{
            active_sounds = [NSMutableArray array];
            chimes[0] = bwf_build_wav_chime(0);
            chimes[1] = bwf_build_wav_chime(1);
            chimes[2] = bwf_build_wav_chime(2);
        });
        uint8_t idx = kind < 3 ? kind : 0;
        NSString *name = (idx == 0) ? @"mention" : (idx == 1 ? @"reply" : @"approval");
        NSString *path = bwf_find_sound_file(name);
        dispatch_async(dispatch_get_main_queue(), ^{
            NSSound *snd = path != nil
                ? [[NSSound alloc] initWithContentsOfFile:path byReference:NO]
                : [[NSSound alloc] initWithData:chimes[idx]];
            if (snd == nil) return;
            /* Drop finished sounds so the ring stays tiny. */
            NSMutableIndexSet *done = [NSMutableIndexSet indexSet];
            for (NSUInteger i = 0; i < active_sounds.count; i++) {
                if (!active_sounds[i].isPlaying) [done addIndex:i];
            }
            [active_sounds removeObjectsAtIndexes:done];
            [active_sounds addObject:snd];
            [snd play];
        });
    }
}
