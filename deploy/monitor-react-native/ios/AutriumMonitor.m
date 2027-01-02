// Monitor crash reporting, iOS side (AUT-432).
//
// - Objective-C exceptions: an uncaught exception handler saves the report before the app dies.
// - Crashes (signals such as SIGSEGV) and hangs: MetricKit's diagnostic reports, which iOS hands over on a later
//   launch (iOS 14 and later; on iOS 15 and later usually the next launch).
// - JS fatal errors: saved synchronously by the JS side.
// Everything saved is handed to JS on the next launch, which sends it with the session it ended.
#import <React/RCTBridgeModule.h>
#import <UIKit/UIKit.h>
#import <MetricKit/MetricKit.h>
#import <sys/utsname.h>
#import <os/proc.h>

static NSString *AMDir(void) {
  NSString *base = NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES).firstObject;
  NSString *dir = [base stringByAppendingPathComponent:@"autrium-monitor"];
  [[NSFileManager defaultManager] createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil];
  return dir;
}

static BOOL AMWrite(NSString *tag, NSDictionary *obj) {
  NSData *data = [NSJSONSerialization dataWithJSONObject:obj options:0 error:nil];
  if (!data) return NO;
  long long ms = (long long)([[NSDate date] timeIntervalSince1970] * 1000);
  NSString *path = [AMDir() stringByAppendingPathComponent:[NSString stringWithFormat:@"%lld-%@-%@.json", ms, tag, [[NSUUID UUID] UUIDString]]];
  return [data writeToFile:path atomically:YES];
}

static NSMutableDictionary *AMSession(void) {
  NSUserDefaults *d = [NSUserDefaults standardUserDefaults];
  NSMutableDictionary *o = [NSMutableDictionary dictionary];
  for (NSString *k in @[ @"sessionId", @"release", @"build", @"userId" ]) {
    NSString *v = [d stringForKey:[@"autriumMonitor." stringByAppendingString:k]];
    if (v.length) o[k] = v;
  }
  return o;
}

static double AMFreeMemoryMb(void) {
  if (@available(iOS 13.0, *)) return (double)os_proc_available_memory() / (1024.0 * 1024.0);
  return -1;
}

static NSUncaughtExceptionHandler *AMPrevious = NULL;

static void AMHandleException(NSException *e) {
  @try {
    NSMutableDictionary *o = AMSession();
    o[@"kind"] = @"crash";
    o[@"type"] = e.name ?: @"NSException";
    o[@"message"] = e.reason ?: e.name ?: @"Uncaught exception";
    o[@"stack"] = [e.callStackSymbols componentsJoinedByString:@"\n"] ?: @"";
    o[@"timestamp"] = @((long long)([[NSDate date] timeIntervalSince1970] * 1000));
    o[@"source"] = @"objc";
    double free = AMFreeMemoryMb();
    if (free >= 0) o[@"freeMemoryMb"] = @((long long)free);
    AMWrite(@"objc", o);
  } @catch (__unused NSException *ignored) {
  }
  if (AMPrevious) AMPrevious(e);
}

API_AVAILABLE(ios(14.0))
@interface AMMetricSubscriber : NSObject <MXMetricManagerSubscriber>
@end

@implementation AMMetricSubscriber
- (void)didReceiveDiagnosticPayloads:(NSArray<MXDiagnosticPayload *> *)payloads {
  for (MXDiagnosticPayload *p in payloads) {
    long long at = (long long)([p.timeStampEnd timeIntervalSince1970] * 1000);
    for (MXCrashDiagnostic *c in p.crashDiagnostics ?: @[]) {
      NSMutableDictionary *o = AMSession();
      [o removeObjectForKey:@"sessionId"]; // MetricKit can arrive a day later, so the session is not known.
      o[@"kind"] = @"crash";
      o[@"type"] = c.exceptionType ? [NSString stringWithFormat:@"EXC %@ signal %@", c.exceptionType, c.signal ?: @"?"] : @"NativeCrash";
      o[@"message"] = c.terminationReason ?: c.virtualMemoryRegionInfo ?: @"The app crashed in native code";
      o[@"stack"] = [[NSString alloc] initWithData:[c.callStackTree JSONRepresentation] encoding:NSUTF8StringEncoding] ?: @"";
      if (c.metaData.applicationBuildVersion) o[@"build"] = c.metaData.applicationBuildVersion;
      o[@"timestamp"] = @(at);
      o[@"source"] = @"metrickit";
      AMWrite(@"mxcrash", o);
    }
    for (MXHangDiagnostic *h in p.hangDiagnostics ?: @[]) {
      NSMutableDictionary *o = AMSession();
      [o removeObjectForKey:@"sessionId"];
      o[@"kind"] = @"anr";
      o[@"type"] = @"AppHang";
      o[@"message"] = [NSString stringWithFormat:@"The app hung for %@", h.hangDuration];
      o[@"stack"] = [[NSString alloc] initWithData:[h.callStackTree JSONRepresentation] encoding:NSUTF8StringEncoding] ?: @"";
      o[@"timestamp"] = @(at);
      o[@"source"] = @"metrickit";
      AMWrite(@"mxhang", o);
    }
  }
}
@end

@interface AutriumMonitor : NSObject <RCTBridgeModule>
@end

@implementation AutriumMonitor

RCT_EXPORT_MODULE(AutriumMonitor)

+ (BOOL)requiresMainQueueSetup {
  return NO;
}

- (instancetype)init {
  if ((self = [super init])) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
      AMPrevious = NSGetUncaughtExceptionHandler();
      NSSetUncaughtExceptionHandler(&AMHandleException);
      if (@available(iOS 14.0, *)) {
        static AMMetricSubscriber *subscriber;
        subscriber = [AMMetricSubscriber new];
        [[MXMetricManager sharedManager] addSubscriber:subscriber];
      }
    });
  }
  return self;
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(saveReportSync : (NSString *)json) {
  NSData *data = [json dataUsingEncoding:NSUTF8StringEncoding];
  id obj = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
  if (![obj isKindOfClass:[NSDictionary class]]) return @NO;
  return @(AMWrite(@"js", obj));
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(memorySync) {
  double free = AMFreeMemoryMb();
  double total = (double)[NSProcessInfo processInfo].physicalMemory / (1024.0 * 1024.0);
  return @{ @"freeMemoryMb" : @((long long)MAX(free, 0)), @"totalMemoryMb" : @((long long)total) };
}

RCT_EXPORT_METHOD(setSession : (NSString *)sessionId release : (NSString *)release build : (NSString *)build userId : (NSString *)userId) {
  NSUserDefaults *d = [NSUserDefaults standardUserDefaults];
  [d setObject:sessionId forKey:@"autriumMonitor.sessionId"];
  [d setObject:release forKey:@"autriumMonitor.release"];
  [d setObject:build forKey:@"autriumMonitor.build"];
  [d setObject:userId forKey:@"autriumMonitor.userId"];
}

RCT_EXPORT_METHOD(markBackground) {
  [[NSUserDefaults standardUserDefaults] setDouble:[[NSDate date] timeIntervalSince1970] forKey:@"autriumMonitor.backgroundAt"];
}

RCT_EXPORT_METHOD(getDeviceInfo : (RCTPromiseResolveBlock)resolve reject : (RCTPromiseRejectBlock)reject) {
  struct utsname info;
  uname(&info);
  NSDictionary *bundle = [NSBundle mainBundle].infoDictionary;
  double free = AMFreeMemoryMb();
  resolve(@{
    @"model" : [NSString stringWithCString:info.machine encoding:NSUTF8StringEncoding] ?: [UIDevice currentDevice].model,
    @"manufacturer" : @"Apple",
    @"osVersion" : [UIDevice currentDevice].systemVersion ?: @"",
    @"appVersion" : bundle[@"CFBundleShortVersionString"] ?: @"",
    @"build" : bundle[@"CFBundleVersion"] ?: @"",
    @"freeMemoryMb" : @((long long)MAX(free, 0)),
    @"totalMemoryMb" : @((long long)((double)[NSProcessInfo processInfo].physicalMemory / (1024.0 * 1024.0))),
  });
}

RCT_EXPORT_METHOD(takePendingReports : (RCTPromiseResolveBlock)resolve reject : (RCTPromiseRejectBlock)reject) {
  NSFileManager *fm = [NSFileManager defaultManager];
  NSString *dir = AMDir();
  NSArray *names = [[fm contentsOfDirectoryAtPath:dir error:nil] sortedArrayUsingSelector:@selector(compare:)] ?: @[];
  NSMutableArray *out = [NSMutableArray array];
  for (NSString *name in names) {
    NSString *path = [dir stringByAppendingPathComponent:name];
    NSString *text = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil];
    if (text.length) [out addObject:text];
    [fm removeItemAtPath:path error:nil];
  }
  resolve(out);
}

RCT_EXPORT_METHOD(testCrash) {
  dispatch_async(dispatch_get_main_queue(), ^{
    @throw [NSException exceptionWithName:@"MonitorTestCrash" reason:@"Monitor test crash" userInfo:nil];
  });
}

@end
