// Copyright 2020-2024 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT

use std::{
  borrow::Cow,
  ffi::{CStr, c_char},
  panic::AssertUnwindSafe,
  ptr::NonNull,
  sync::Mutex,
};

use dispatch2::{DispatchQueue, MainThreadBound};
use http::{
  Request, Response as HttpResponse, StatusCode, Version,
  header::{CONTENT_LENGTH, CONTENT_TYPE},
};
use objc2::{
  AllocAnyThread, ClassType, MainThreadMarker, Message,
  rc::Retained,
  runtime::{AnyClass, AnyObject, ClassBuilder, ProtocolObject},
};
use objc2_foundation::{
  NSData, NSHTTPURLResponse, NSMutableDictionary, NSObject, NSObjectProtocol, NSString, NSURL,
  NSUUID,
};
use objc2_web_kit::{WKURLSchemeHandler, WKURLSchemeTask};

use crate::{RequestAsyncResponder, WryWebView, wkwebview::WEBVIEW_STATE};

/// Keeps main-thread-only values safe to send without synchronously blocking
/// the dropping thread when the value is abandoned there.
struct AsyncMainThreadBound<T: 'static>(Option<MainThreadBound<T>>);

impl<T: 'static> AsyncMainThreadBound<T> {
  fn new(inner: T, mtm: MainThreadMarker) -> Self {
    Self(Some(MainThreadBound::new(inner, mtm)))
  }

  fn into_inner(mut self, mtm: MainThreadMarker) -> T {
    self.0.take().unwrap().into_inner(mtm)
  }
}

impl<T: 'static> Drop for AsyncMainThreadBound<T> {
  fn drop(&mut self) {
    let Some(inner) = self.0.take() else {
      return;
    };

    if let Some(mtm) = MainThreadMarker::new() {
      drop(inner.into_inner(mtm));
    } else {
      DispatchQueue::main().exec_async(move || {
        // SAFETY: this closure is executing on the main dispatch queue.
        let mtm = unsafe { MainThreadMarker::new_unchecked() };
        drop(inner.into_inner(mtm));
      });
    }
  }
}

pub fn create(name: &str) -> &AnyClass {
  unsafe {
    // Include the address of WEBVIEW_STATE in the class name so that each dylib in the process
    // gets its own ObjC class with method pointers into its own code and data segments.
    let unique_id = std::ptr::addr_of!(WEBVIEW_STATE) as usize;
    let scheme_name = format!("{name}URLSchemeHandler_{unique_id:x}\0");
    let scheme_name = CStr::from_bytes_with_nul(scheme_name.as_bytes()).unwrap();
    let cls = ClassBuilder::new(scheme_name, NSObject::class());
    match cls {
      Some(mut cls) => {
        cls.add_ivar::<*mut c_char>(c"webview_id");
        cls.add_ivar::<usize>(c"protocol_index");
        cls.add_method(
          objc2::sel!(webView:startURLSchemeTask:),
          start_task as extern "C" fn(_, _, _, _),
        );
        cls.add_method(
          objc2::sel!(webView:stopURLSchemeTask:),
          stop_task as extern "C" fn(_, _, _, _),
        );
        cls.register()
      }
      None => AnyClass::get(scheme_name).expect("Failed to get the class definition"),
    }
  }
}

/// 最近一次进入的自定义协议 URI（主线程专用）。入口在拿到 URL 后立刻记录，
/// 异常分支里就能指出是哪条请求打死/触发了失败（2026-12-11 真机判例：崩溃
/// 报告里只有 `abort() called`，没有 `lastExceptionBacktrace`，不知道是哪条）。
static LAST_SCHEME_URI: Mutex<Option<String>> = Mutex::new(None);

fn note_scheme_uri(uri: &str) {
  if let Ok(mut slot) = LAST_SCHEME_URI.lock() {
    *slot = Some(uri.to_string());
  }
}

fn last_scheme_uri() -> String {
  LAST_SCHEME_URI
    .lock()
    .ok()
    .and_then(|slot| slot.clone())
    .unwrap_or_else(|| "(uri unknown: 异常发生在取到 URL 之前)".to_string())
}

fn log_scheme_failure(kind: &str, detail: &str) {
  let line = format!("[wry-patched] start_task {kind}, request dropped: {detail} (uri: {})", last_scheme_uri());
  eprintln!("{line}");
  if let Ok(mut file) = std::fs::OpenOptions::new()
    .create(true)
    .append(true)
    .open(std::env::temp_dir().join("pure-wry-panic.log"))
  {
    use std::io::Write;
    let _ = writeln!(file, "{line}");
  }
}

// Task handler for custom protocol.
//
// 真机判例（2026-12-06，pure）：`start_task` 入口内的 Rust panic（URL/header 的
// unwrap 或锁中毒）会穿过 `extern "C"` 的 nounwind 边界直接 abort；上游 #1856
// 只修了响应投递那条竞态，入口 panic 仍会打死整个 app。这里把入口体包进
// catch_unwind：请求被丢弃（WebKit 侧表现为该资源加载失败），进程继续活。
// panic 信息落临时文件，便于下次真机复现时拿到具体行号。
//
// 真机判例（2026-12-11，pure）：另一条路径是 **ObjC 异常**（WKURLSchemeTask
// 协议违规抛 NSException）。它撞上 catch_unwind 的 catch landing pad 时，Rust
// 会调 `__rust_foreign_exception` 直接 abort——`catch_unwind` 只能接 Rust
// panic，接不住 foreign exception。所以先让 objc2 的 @try 接一层，再交给
// catch_unwind；两层顺序不能反：
//   外层 catch_unwind(objc2 catch(inner)) —— ObjC 异常在 @try 处就停下；
//   内层若把 catch_unwind 放在前面，异常先到 Rust landing pad，进程死。
// Rust panic 从 @try 里穿过后仍会被外层 catch_unwind 接住，两层各管一类。
extern "C" fn start_task(
  this: &AnyObject,
  sel: objc2::runtime::Sel,
  webview: &WryWebView,
  task: &ProtocolObject<dyn WKURLSchemeTask>,
) {
  let outcome = std::panic::catch_unwind(AssertUnwindSafe(|| {
    objc2::exception::catch(AssertUnwindSafe(|| {
      start_task_inner(this, sel, webview, task)
    }))
  }));
  match outcome {
    Ok(Ok(())) => {}
    Ok(Err(exception)) => {
      let detail = exception
        .as_ref()
        .map(|exception| format!("{exception:?}"))
        .unwrap_or_else(|| "(nil NSException)".to_string());
      log_scheme_failure("caught ObjC exception", &detail);
    }
    Err(payload) => {
      let message = payload
        .downcast_ref::<&str>()
        .map(|value| (*value).to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "(non-string panic payload)".to_string());
      log_scheme_failure("panicked", &message);
    }
  }
}

fn start_task_inner(
  this: &AnyObject,
  _sel: objc2::runtime::Sel,
  webview: &WryWebView,
  task: &ProtocolObject<dyn WKURLSchemeTask>,
) {
  #[cfg(feature = "tracing")]
  let span =
    tracing::info_span!(parent: None, "wry::custom_protocol::handle", uri = tracing::field::Empty)
      .entered();

  let task_key = task.hash(); // hash by task object address
  let task_uuid = webview.add_custom_task_key(task_key);

  let ivar = this.class().instance_variable(c"webview_id").unwrap();
  let webview_id = unsafe {
    let webview_id_ptr: *mut c_char = *ivar.load(this);
    CStr::from_ptr(webview_id_ptr)
      .to_str()
      .ok()
      .unwrap_or_default()
  };

  let ivar = this.class().instance_variable(c"protocol_index").unwrap();
  let protocol_index: usize = unsafe { *ivar.load(this) };

  let function = WEBVIEW_STATE
    .read()
    .unwrap_or_else(|poisoned| poisoned.into_inner())
    .get(webview_id)
    .and_then(|v| v.protocol_ptrs.get(protocol_index))
    .cloned();

  if let Some(function) = function {
    // Get url request
    let request = unsafe { task.request() };
    let url = request.URL().unwrap();

    let uri = url.absoluteString().unwrap().to_string();
    note_scheme_uri(&uri);

    #[cfg(feature = "tracing")]
    span.record("uri", uri.clone());

    // Get request method (GET, POST, PUT etc...)
    let method = request.HTTPMethod().unwrap().to_string();

    // Prepare our HttpRequest
    let mut http_request = Request::builder().uri(uri).method(method.as_str());

    // Get body
    let mut sent_form_body = Vec::new();
    let body = request.HTTPBody();
    let body_stream = request.HTTPBodyStream();
    if let Some(body) = body {
      sent_form_body = body.to_vec();
    } else if let Some(body_stream) = body_stream {
      body_stream.open();

      let mut buf = [0u8; 128];
      while body_stream.hasBytesAvailable() {
        let count =
          unsafe { body_stream.read_maxLength(NonNull::new(buf.as_mut_ptr()).unwrap(), buf.len()) };
        sent_form_body.extend_from_slice(&buf[..count as usize]);
      }

      body_stream.close();
    }

    // Extract all headers fields
    let all_headers = request.allHTTPHeaderFields();

    // get all our headers values and inject them in our request
    if let Some(all_headers) = all_headers {
      for current_header in all_headers.allKeys().iter() {
        let header_value = all_headers.valueForKey(&current_header).unwrap();
        // inject the header into the request
        http_request = http_request.header(current_header.to_string(), header_value.to_string());
      }
    }

    let respond_with_404 = || {
      let urlresponse = NSHTTPURLResponse::alloc();
      let response = NSHTTPURLResponse::initWithURL_statusCode_HTTPVersion_headerFields(
        urlresponse,
        &url,
        StatusCode::NOT_FOUND.as_u16().try_into().unwrap(),
        Some(&NSString::from_str(
          format!("{:#?}", Version::HTTP_11).as_str(),
        )),
        None,
      )
      .unwrap();
      unsafe {
        task.didReceiveResponse(&response);
        // Finish
        task.didFinish();
      }
    };

    fn check_webview_id_valid(webview_id: &str) -> crate::Result<()> {
      if !WEBVIEW_STATE.read().unwrap_or_else(|poisoned| poisoned.into_inner()).contains_key(webview_id) {
        return Err(crate::Error::CustomProtocolTaskInvalid);
      }
      Ok(())
    }

    /// Task may not live longer than async custom protocol handler.
    ///
    /// There are roughly 2 ways to cause segfault:
    /// 1. Task has stopped. pointer of the task not valid anymore.
    /// 2. Task had stopped, but the pointer of the task has allocated to a new task.
    ///    Outdated custom handler may call to the new task instance and cause segfault.
    fn check_task_is_valid(
      webview: &WryWebView,
      task_key: usize,
      current_uuid: Retained<NSUUID>,
    ) -> crate::Result<()> {
      let latest_task_uuid = webview.get_custom_task_uuid(task_key);
      let Some(latest_uuid) = latest_task_uuid else {
        return Err(crate::Error::CustomProtocolTaskInvalid);
      };
      if latest_uuid != current_uuid {
        return Err(crate::Error::CustomProtocolTaskInvalid);
      }
      Ok(())
    }

    // send response
    match http_request.body(sent_form_body) {
      Ok(final_request) => {
        let Some(mtm) = MainThreadMarker::new() else {
          #[cfg(feature = "tracing")]
          tracing::error!("WKURLSchemeHandler callback did not run on the main thread");
          webview.remove_custom_task_key(task_key);
          return;
        };
        // These WebKit objects originate on the main thread and must only be
        // accessed there, even when the responder is sent to a worker thread.
        let response_context =
          AsyncMainThreadBound::new((task.retain(), webview.retain(), task_uuid, url), mtm);
        let responder_webview_id = webview_id.to_owned();
        let responder: Box<dyn FnOnce(HttpResponse<Cow<'static, [u8]>>)> =
          Box::new(move |sent_response| {
            fn response(
              // FIXME: though we give it a static lifetime, it's not guaranteed to be valid.
              task: Retained<ProtocolObject<dyn WKURLSchemeTask>>,
              // FIXME: though we give it a static lifetime, it's not guaranteed to be valid.
              webview: Retained<WryWebView>,
              task_key: usize,
              task_uuid: Retained<NSUUID>,
              webview_id: &str,
              url: Retained<NSURL>,
              sent_response: HttpResponse<Cow<'_, [u8]>>,
            ) -> crate::Result<()> {
              // Validate
              check_webview_id_valid(webview_id)?;
              check_task_is_valid(&webview, task_key, task_uuid.clone())?;

              let content_len = sent_response.body().len();
              // default: application/octet-stream, but should be provided by the client
              let wanted_mime = sent_response.headers().get(CONTENT_TYPE);
              // default to 200
              let wanted_status_code = sent_response.status().as_u16() as i32;
              // default to HTTP/1.1
              let wanted_version = format!("{:#?}", sent_response.version());

              let headers = NSMutableDictionary::new();
              if let Some(mime) = wanted_mime {
                headers.insert(
                  &*NSString::from_str(CONTENT_TYPE.as_str()),
                  &*NSString::from_str(mime.to_str().unwrap()),
                );
              }
              headers.insert(
                &*NSString::from_str(CONTENT_LENGTH.as_str()),
                &*NSString::from_str(&content_len.to_string()),
              );

              // add headers
              for (name, value) in sent_response.headers().iter() {
                if let Ok(value) = value.to_str() {
                  headers.insert(
                    &*NSString::from_str(name.as_str()),
                    &*NSString::from_str(value),
                  );
                }
              }

              let urlresponse = NSHTTPURLResponse::alloc();
              let response = NSHTTPURLResponse::initWithURL_statusCode_HTTPVersion_headerFields(
                urlresponse,
                &url,
                wanted_status_code.try_into().unwrap(),
                Some(&NSString::from_str(&wanted_version)),
                Some(&headers),
              )
              .unwrap();

              // Re-validate before calling didReceiveResponse
              check_webview_id_valid(webview_id)?;
              check_task_is_valid(&webview, task_key, task_uuid.clone())?;

              // Use map_err to convert Option<Retained<Exception>> to crate::Error
              objc2::exception::catch(AssertUnwindSafe(|| unsafe {
                task.didReceiveResponse(&response);
              }))
              .map_err(|_e| crate::Error::CustomProtocolTaskInvalid)?;

              let data = match sent_response.into_body() {
                Cow::Owned(content) => NSData::from_vec(content),
                Cow::Borrowed(content) => NSData::with_bytes(content),
              };

              // Check validity again
              check_webview_id_valid(webview_id)?;
              check_task_is_valid(&webview, task_key, task_uuid.clone())?;

              objc2::exception::catch(AssertUnwindSafe(|| unsafe {
                task.didReceiveData(&data);
              }))
              .map_err(|_e| crate::Error::CustomProtocolTaskInvalid)?;

              check_webview_id_valid(webview_id)?;
              check_task_is_valid(&webview, task_key, task_uuid)?;

              objc2::exception::catch(AssertUnwindSafe(|| unsafe {
                task.didFinish();
              }))
              .map_err(|_e| crate::Error::CustomProtocolTaskInvalid)?;

              if WEBVIEW_STATE.read().unwrap_or_else(|poisoned| poisoned.into_inner()).contains_key(webview_id) {
                webview.remove_custom_task_key(task_key);
                Ok(())
              } else {
                Err(crate::Error::CustomProtocolTaskInvalid)
              }
            }

            let deliver_response = move |mtm| {
              let (task, webview, task_uuid, url) = response_context.into_inner(mtm);

              #[cfg(feature = "tracing")]
              let _span = tracing::info_span!("wry::custom_protocol::call_handler").entered();

              if let Err(_e) = response(
                task,
                webview,
                task_key,
                task_uuid,
                &responder_webview_id,
                url,
                sent_response,
              ) {
                #[cfg(feature = "tracing")]
                tracing::error!("Error responding to task: {:?}", _e);
              }
            };

            if let Some(mtm) = MainThreadMarker::new() {
              deliver_response(mtm);
            } else {
              // Queue validation and the complete response sequence as one
              // unit so stopURLSchemeTask cannot interleave with the did* calls.
              DispatchQueue::main().exec_async(move || {
                // SAFETY: this closure is executing on the main dispatch queue.
                let mtm = unsafe { MainThreadMarker::new_unchecked() };
                deliver_response(mtm);
              });
            }
          });

        #[cfg(feature = "tracing")]
        let _span = tracing::info_span!("wry::custom_protocol::call_handler").entered();

        function(
          webview_id,
          final_request,
          RequestAsyncResponder { responder },
        );
      }
      Err(_) => respond_with_404(),
    };
  } else {
    #[cfg(feature = "tracing")]
    tracing::warn!(
      "Either WebView or WebContext instance is dropped! This handler shouldn't be called."
    );
  };
}

extern "C" fn stop_task(
  _this: &ProtocolObject<dyn WKURLSchemeHandler>,
  _sel: objc2::runtime::Sel,
  webview: &WryWebView,
  task: &ProtocolObject<dyn WKURLSchemeTask>,
) {
  webview.remove_custom_task_key(task.hash());
}
