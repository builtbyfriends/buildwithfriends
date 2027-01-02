/* Persistent HTTP/2 + TLS connection-pooled client for macOS using NSURLSession.
 * Eliminates per-request curl subprocess fork/exec and cold DNS/TCP/TLS handshakes. */
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

@interface BWFHttpResponse : NSObject
@property(nonatomic, assign) uint64_t status;
@property(nonatomic, strong) NSData *headers;
@property(nonatomic, strong) NSData *body;
@end

@implementation BWFHttpResponse
@end

@interface BWFHttpDelegate : NSObject <NSURLSessionDelegate, NSURLSessionTaskDelegate>
@property(nonatomic, strong) NSArray *customAnchors;
@property(nonatomic, strong) NSArray<NSData *> *customDers;
@end

static void bwf_load_pem_anchors(NSArray **anchorsOut, NSArray<NSData *> **dersOut) {
    *anchorsOut = nil;
    *dersOut = nil;
    const char *envPath = getenv("SSL_CERT_FILE");
    if (envPath == NULL || envPath[0] == '\0') envPath = getenv("CURL_CA_BUNDLE");
    if (envPath == NULL || envPath[0] == '\0') return;

    NSString *path = [NSString stringWithUTF8String:envPath];
    NSString *pem = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil];
    if (pem.length == 0) return;

    NSMutableArray *certs = [NSMutableArray array];
    NSMutableArray<NSData *> *ders = [NSMutableArray array];
    NSString *beginMarker = @"-----BEGIN CERTIFICATE-----";
    NSString *endMarker = @"-----END CERTIFICATE-----";
    NSUInteger pos = 0;
    while (pos < pem.length) {
        NSRange start = [pem rangeOfString:beginMarker options:0 range:NSMakeRange(pos, pem.length - pos)];
        if (start.location == NSNotFound) break;
        NSUInteger bodyStart = start.location + start.length;
        NSRange end = [pem rangeOfString:endMarker options:0 range:NSMakeRange(bodyStart, pem.length - bodyStart)];
        if (end.location == NSNotFound) break;
        NSString *b64 = [pem substringWithRange:NSMakeRange(bodyStart, end.location - bodyStart)];
        NSData *der = [[NSData alloc] initWithBase64EncodedString:b64 options:NSDataBase64DecodingIgnoreUnknownCharacters];
        if (der.length > 0) {
            SecCertificateRef cert = SecCertificateCreateWithData(NULL, (__bridge CFDataRef)der);
            if (cert != NULL) {
                [certs addObject:(__bridge_transfer id)cert];
                [ders addObject:der];
            }
        }
        pos = end.location + end.length;
    }
    if (certs.count > 0) {
        *anchorsOut = certs;
        *dersOut = ders;
    }
}

@implementation BWFHttpDelegate

- (instancetype)init {
    self = [super init];
    if (self != nil) {
        NSArray *anchors = nil;
        NSArray<NSData *> *ders = nil;
        bwf_load_pem_anchors(&anchors, &ders);
        _customAnchors = anchors;
        _customDers = ders;
    }
    return self;
}

/* Match curl's default no-follow behavior so OAuth PKCE 302 Location headers are returned to Blood. */
- (void)URLSession:(NSURLSession *)session
              task:(NSURLSessionTask *)task
willPerformHTTPRedirection:(NSHTTPURLResponse *)response
        newRequest:(NSURLRequest *)request
 completionHandler:(void (^)(NSURLRequest * _Nullable))completionHandler {
    (void)session;
    (void)task;
    (void)response;
    (void)request;
    completionHandler(nil);
}

/* Honor SSL_CERT_FILE / CURL_CA_BUNDLE for local dev-backend self-signed HTTPS without weakening TLS. */
- (void)URLSession:(NSURLSession *)session
didReceiveChallenge:(NSURLAuthenticationChallenge *)challenge
 completionHandler:(void (^)(NSURLSessionAuthChallengeDisposition, NSURLCredential * _Nullable))completionHandler {
    (void)session;
    if (self.customAnchors != nil &&
        [challenge.protectionSpace.authenticationMethod isEqualToString:NSURLAuthenticationMethodServerTrust]) {
        SecTrustRef trust = challenge.protectionSpace.serverTrust;
        if (trust != NULL) {
            SecTrustSetAnchorCertificates(trust, (__bridge CFArrayRef)self.customAnchors);
            SecTrustSetAnchorCertificatesOnly(trust, false);
            CFErrorRef err = NULL;
            if (SecTrustEvaluateWithError(trust, &err)) {
                NSURLCredential *cred = [NSURLCredential credentialForTrust:trust];
                completionHandler(NSURLSessionAuthChallengeUseCredential, cred);
                return;
            }
            if (err != NULL) CFRelease(err);

            /* Exact leaf-certificate pin for self-signed CA:FALSE dev certs (e.g. script/dev-backend.sh). */
            CFArrayRef chain = SecTrustCopyCertificateChain(trust);
            if (chain != NULL) {
                BOOL pinned = NO;
                if (CFArrayGetCount(chain) > 0) {
                    SecCertificateRef leaf = (SecCertificateRef)CFArrayGetValueAtIndex(chain, 0);
                    NSData *leafDer = (__bridge_transfer NSData *)SecCertificateCopyData(leaf);
                    for (NSData *allowed in self.customDers) {
                        if ([leafDer isEqualToData:allowed]) {
                            pinned = YES;
                            break;
                        }
                    }
                }
                CFRelease(chain);
                if (pinned) {
                    NSURLCredential *cred = [NSURLCredential credentialForTrust:trust];
                    completionHandler(NSURLSessionAuthChallengeUseCredential, cred);
                    return;
                }
            }
        }
    }
    completionHandler(NSURLSessionAuthChallengePerformDefaultHandling, nil);
}

@end

static NSURLSession *bwf_shared_session(void) {
    static NSURLSession *session = nil;
    static BWFHttpDelegate *delegate = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSURLSessionConfiguration *cfg = [NSURLSessionConfiguration ephemeralSessionConfiguration];
        cfg.URLCache = nil;
        cfg.HTTPCookieStorage = nil;
        cfg.HTTPCookieAcceptPolicy = NSHTTPCookieAcceptPolicyNever;
        cfg.HTTPShouldSetCookies = NO;
        cfg.HTTPMaximumConnectionsPerHost = 12;
        cfg.requestCachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
        cfg.timeoutIntervalForRequest = 30.0;
        cfg.timeoutIntervalForResource = 300.0;
        delegate = [[BWFHttpDelegate alloc] init];
        session = [NSURLSession sessionWithConfiguration:cfg delegate:delegate delegateQueue:nil];
    });
    return session;
}

static NSMutableDictionary<NSNumber *, BWFHttpResponse *> *bwf_response_store(void) {
    static NSMutableDictionary<NSNumber *, BWFHttpResponse *> *store = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        store = [NSMutableDictionary dictionary];
    });
    return store;
}

static uint64_t bwf_next_handle(void) {
    static uint64_t counter = 0;
    @synchronized(bwf_response_store()) {
        counter += 1;
        if (counter == 0) counter = 1;
        return counter;
    }
}

static NSString *bwf_str(const uint8_t *bytes, uint64_t len) {
    if (bytes == NULL || len == 0) return @"";
    return [[NSString alloc] initWithBytes:bytes length:(NSUInteger)len encoding:NSUTF8StringEncoding] ?: @"";
}

static NSMutableURLRequest *bwf_build_request(
    const uint8_t *method, uint64_t method_len,
    const uint8_t *url_bytes, uint64_t url_len,
    const uint8_t *headers_bytes, uint64_t headers_len,
    const uint8_t *body_bytes, uint64_t body_len,
    uint64_t timeout_ms
) {
    NSString *urlStr = bwf_str(url_bytes, url_len);
    NSURL *url = [NSURL URLWithString:urlStr];
    if (url == nil) return nil;
    NSString *scheme = url.scheme.lowercaseString;
    if (![scheme isEqualToString:@"https"] && ![scheme isEqualToString:@"http"]) return nil;

    NSTimeInterval timeout = (timeout_ms > 0) ? ((double)timeout_ms / 1000.0) : 300.0;
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url
                                                       cachePolicy:NSURLRequestReloadIgnoringLocalCacheData
                                                   timeoutInterval:timeout];
    NSString *m = bwf_str(method, method_len);
    req.HTTPMethod = (m.length > 0) ? m : @"GET";

    if (headers_bytes != NULL && headers_len > 0) {
        NSString *hdrs = bwf_str(headers_bytes, headers_len);
        NSArray<NSString *> *lines = [hdrs componentsSeparatedByString:@"\r\n"];
        for (NSString *line in lines) {
            NSRange colon = [line rangeOfString:@":"];
            if (colon.location == NSNotFound || colon.location == 0) continue;
            NSString *k = [[line substringToIndex:colon.location] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
            NSString *v = [[line substringFromIndex:colon.location + 1] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
            if (k.length > 0) [req setValue:v forHTTPHeaderField:k];
        }
    }

    if (body_bytes != NULL && body_len > 0) {
        req.HTTPBody = [NSData dataWithBytes:body_bytes length:(NSUInteger)body_len];
    }
    return req;
}

static NSData *bwf_encode_headers(NSHTTPURLResponse *httpResp) {
    NSMutableString *out = [NSMutableString string];
    NSDictionary *all = httpResp.allHeaderFields;
    for (id key in all) {
        NSString *k = [[NSString stringWithFormat:@"%@", key] lowercaseString];
        NSString *v = [NSString stringWithFormat:@"%@", all[key]];
        [out appendFormat:@"%@: %@\r\n", k, v];
    }
    return [out dataUsingEncoding:NSUTF8StringEncoding] ?: [NSData data];
}

/* Executes an HTTP request on the shared pooled NSURLSession.
 * Returns a non-zero response handle on HTTP completion, or 0 on transport/timeout failure. */
uint64_t bwf_http_send(
    const uint8_t *method, uint64_t method_len,
    const uint8_t *url, uint64_t url_len,
    const uint8_t *headers, uint64_t headers_len,
    const uint8_t *body, uint64_t body_len,
    uint64_t timeout_ms,
    uint64_t *meta, uint64_t meta_len
) {
    @autoreleasepool {
        if (meta == NULL || meta_len < 3) return 0;
        meta[0] = 0;
        meta[1] = 0;
        meta[2] = 0;

        NSMutableURLRequest *req = bwf_build_request(method, method_len, url, url_len, headers, headers_len, body, body_len, timeout_ms);
        if (req == nil) return 0;

        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        __block NSData *respData = nil;
        __block NSURLResponse *respObj = nil;
        __block NSError *respErr = nil;

        NSURLSessionDataTask *task = [bwf_shared_session() dataTaskWithRequest:req
                                                             completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
            respData = data;
            respObj = response;
            respErr = error;
            dispatch_semaphore_signal(sem);
        }];
        [task resume];

        dispatch_time_t deadline = (timeout_ms > 0)
            ? dispatch_time(DISPATCH_TIME_NOW, (int64_t)timeout_ms * NSEC_PER_MSEC)
            : DISPATCH_TIME_FOREVER;
        if (dispatch_semaphore_wait(sem, deadline) != 0) {
            [task cancel];
            return 0;
        }
        if (respErr != nil || ![respObj isKindOfClass:[NSHTTPURLResponse class]]) {
            return 0;
        }

        NSHTTPURLResponse *httpResp = (NSHTTPURLResponse *)respObj;
        BWFHttpResponse *saved = [[BWFHttpResponse alloc] init];
        saved.status = (httpResp.statusCode > 0) ? (uint64_t)httpResp.statusCode : 0;
        saved.headers = bwf_encode_headers(httpResp);
        saved.body = respData ?: [NSData data];

        uint64_t handle = bwf_next_handle();
        NSMutableDictionary *store = bwf_response_store();
        @synchronized(store) {
            store[@(handle)] = saved;
        }
        meta[0] = saved.status;
        meta[1] = (uint64_t)saved.headers.length;
        meta[2] = (uint64_t)saved.body.length;
        return handle;
    }
}

/* Copies headers and body for `handle` into caller-allocated buffers and releases `handle`. */
uint8_t bwf_http_take(
    uint64_t handle,
    uint8_t *hdr_buf, uint64_t hdr_cap,
    uint8_t *body_buf, uint64_t body_cap
) {
    @autoreleasepool {
        if (handle == 0) return 0;
        BWFHttpResponse *saved = nil;
        NSMutableDictionary *store = bwf_response_store();
        @synchronized(store) {
            saved = store[@(handle)];
            [store removeObjectForKey:@(handle)];
        }
        if (saved == nil) return 0;
        if (saved.headers.length > 0 && hdr_buf != NULL && hdr_cap >= saved.headers.length) {
            memcpy(hdr_buf, saved.headers.bytes, saved.headers.length);
        }
        if (saved.body.length > 0 && body_buf != NULL && body_cap >= saved.body.length) {
            memcpy(body_buf, saved.body.bytes, saved.body.length);
        }
        return 1;
    }
}

/* Downloads an HTTP response body directly to `out_path` using the shared pooled NSURLSession.
 * Returns the HTTP status code, or 0 on transport/IO failure. */
uint64_t bwf_http_download(
    const uint8_t *url, uint64_t url_len,
    const uint8_t *headers, uint64_t headers_len,
    const uint8_t *out_path, uint64_t out_path_len,
    uint64_t timeout_ms
) {
    @autoreleasepool {
        const uint8_t get_m[3] = {'G', 'E', 'T'};
        NSMutableURLRequest *req = bwf_build_request(get_m, 3, url, url_len, headers, headers_len, NULL, 0, timeout_ms);
        if (req == nil) return 0;
        NSString *dest = bwf_str(out_path, out_path_len);
        if (dest.length == 0) return 0;

        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        __block NSData *respData = nil;
        __block NSURLResponse *respObj = nil;
        __block NSError *respErr = nil;

        NSURLSessionDataTask *task = [bwf_shared_session() dataTaskWithRequest:req
                                                             completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
            respData = data;
            respObj = response;
            respErr = error;
            dispatch_semaphore_signal(sem);
        }];
        [task resume];

        dispatch_time_t deadline = (timeout_ms > 0)
            ? dispatch_time(DISPATCH_TIME_NOW, (int64_t)timeout_ms * NSEC_PER_MSEC)
            : DISPATCH_TIME_FOREVER;
        if (dispatch_semaphore_wait(sem, deadline) != 0) {
            [task cancel];
            return 0;
        }
        if (respErr != nil || ![respObj isKindOfClass:[NSHTTPURLResponse class]]) return 0;

        NSHTTPURLResponse *httpResp = (NSHTTPURLResponse *)respObj;
        uint64_t status = (httpResp.statusCode > 0) ? (uint64_t)httpResp.statusCode : 0;
        if (status >= 200 && status < 300 && respData != nil) {
            if (![respData writeToFile:dest atomically:YES]) return 0;
        }
        return status;
    }
}
