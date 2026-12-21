#include <Foundation/Foundation.h>
#include <ScreenCaptureKit/ScreenCaptureKit.h>
#include <node_api.h>

struct ScreenRequest {
  napi_async_work work;
  napi_deferred deferred;
  bool allowed = false;
};

static void Request(napi_env, void* data) {
  auto* request = static_cast<ScreenRequest*>(data);
  @autoreleasepool {
    if (@available(macOS 12.3, *)) {
      dispatch_semaphore_t completed = dispatch_semaphore_create(0);
      __block bool allowed = false;
      // Enumerate shareable sources to register the app with macOS. No
      // screenshots or other screen contents are returned to JavaScript.
      [SCShareableContent getShareableContentWithCompletionHandler:
          ^(SCShareableContent* content, NSError* error) {
            allowed = content != nil && error == nil;
            dispatch_semaphore_signal(completed);
          }];
      if (dispatch_semaphore_wait(completed,
                                  dispatch_time(DISPATCH_TIME_NOW, 8 * NSEC_PER_SEC)) == 0) {
        request->allowed = allowed;
      }
    }
  }
}

static void Finish(napi_env env, napi_status status, void* data) {
  auto* request = static_cast<ScreenRequest*>(data);
  napi_value allowed;
  napi_get_boolean(env, status == napi_ok && request->allowed, &allowed);
  napi_resolve_deferred(env, request->deferred, allowed);
  napi_delete_async_work(env, request->work);
  delete request;
}

static napi_value RequestScreenRecording(napi_env env, napi_callback_info) {
  auto* request = new ScreenRequest{};
  napi_value promise, name;
  napi_create_promise(env, &request->deferred, &promise);
  napi_create_string_utf8(env, "screen-recording-request", NAPI_AUTO_LENGTH, &name);
  if (napi_create_async_work(env, nullptr, name, Request, Finish, request, &request->work) != napi_ok) {
    delete request;
    napi_throw_error(env, nullptr, "Could not create Screen Recording request");
    return nullptr;
  }
  if (napi_queue_async_work(env, request->work) != napi_ok) {
    napi_delete_async_work(env, request->work);
    delete request;
    napi_throw_error(env, nullptr, "Could not start Screen Recording request");
    return nullptr;
  }
  return promise;
}

NAPI_MODULE_INIT() {
  napi_value request;
  napi_create_function(env, "requestScreenRecording", NAPI_AUTO_LENGTH,
                       RequestScreenRecording, nullptr, &request);
  napi_set_named_property(env, exports, "requestScreenRecording", request);
  return exports;
}
