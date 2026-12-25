// macOS input only. No AX object lookup, application activation or cursor animation.
#include <ApplicationServices/ApplicationServices.h>
#include <node_api.h>
#include <vector>
#include <string>

static napi_value post(napi_env env, napi_callback_info info) {
  size_t n = 6;
  napi_value args[6], result;
  napi_get_cb_info(env, info, &n, args, nullptr, nullptr);
  int32_t v[5] = {};
  for (size_t i=0; i<5 && i<n; ++i) {
    if (napi_get_value_int32(env,args[i],&v[i]) != napi_ok) {
      napi_throw_type_error(env,nullptr,"Invalid input parameter"); return nullptr;
    }
  }
  if (!n || !v[0] || v[0]==-1) {
    napi_get_boolean(env, v[0]==-1 ? CGRequestPostEventAccess() : CGPreflightPostEventAccess(), &result);
    return result;
  }
  CGEventRef e = nullptr;
  switch (v[0]) {
    case 1: case 2: case 3: case 4: {
      const CGEventType kinds[][3] = {
        {kCGEventMouseMoved,kCGEventMouseMoved,kCGEventMouseMoved},
        {kCGEventLeftMouseDown,kCGEventRightMouseDown,kCGEventOtherMouseDown},
        {kCGEventLeftMouseUp,kCGEventRightMouseUp,kCGEventOtherMouseUp},
        {kCGEventLeftMouseDragged,kCGEventRightMouseDragged,kCGEventOtherMouseDragged}
      };
      if (v[3]<0 || v[3]>2) break;
      e=CGEventCreateMouseEvent(nullptr,kinds[v[0]-1][v[3]],CGPointMake(v[1],v[2]),CGMouseButton(v[3]));
      if (e && v[4]) CGEventSetIntegerValueField(e,kCGMouseEventClickState,v[4]);
      break;
    }
    case 5: e=CGEventCreateScrollWheelEvent(nullptr,kCGScrollEventUnitPixel,2,-v[2],-v[1]); break;
    case 6: case 7:
      e=CGEventCreateKeyboardEvent(nullptr,CGKeyCode(v[1]),v[0]==6);
      if (e) CGEventSetFlags(e,CGEventFlags(v[2]));
      if (e && n==6) {
        char16_t text[32];
        size_t length=0;
        napi_get_value_string_utf16(env,args[5],text,32,&length);
        CGEventKeyboardSetUnicodeString(e,length,reinterpret_cast<UniChar*>(text));
      }
      break;
  }
  if (!e) { napi_throw_error(env,nullptr,"Could not create input event"); return nullptr; }
  CGEventPost(kCGHIDEventTap,e);
  CFRelease(e);
  napi_get_undefined(env,&result);
  return result;
}
NAPI_MODULE_INIT() {
  napi_value fn;
  napi_create_function(env,"post",NAPI_AUTO_LENGTH,post,nullptr,&fn);
  return fn;
}
