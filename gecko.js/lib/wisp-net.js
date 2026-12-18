// WISP TCP transport for the WasmFS socket backend (emsdk-patches/wisp_socket.h).
//
// Under WASMFS=1 the socket syscalls are C++ (libwasmfs), not JS -- so the old
// SOCKFS-based wisp shim (wisp-bridge.js + wisp-syscalls.js) can't attach. This
// --js-library instead provides the C-imported hooks the C++ SocketFile calls
// (wisp_open/connect/send/close) and, on incoming WISP DATA, calls back into
// the exported C delivery functions (_wisp_deliver / _wisp_set_connected /
// _wisp_set_eof / _wisp_set_error), each of which appends to the socket's rx
// buffer / flips state and wakes the C++ poll() futex.
//
// The WISP protocol itself (framing, v1/v2 negotiation, per-stream flow control
// via CONTINUE, extensions) is handled by @mercuryworkshop/wisp-js's
// ClientConnection, injected by the loader (js/index.ts) as
// Module.WispClientConnection. This library only bridges that client to the C++
// SocketFile contract: one ClientConnection to the WISP server, with each C++
// socket mapped to a wisp-js ClientStream keyed by the C++ socket id (which is
// monotonic and never reused, so it doubles as our stream map key). The client's
// WebSocket lives on the runtime main thread R; the hooks are __proxy:'sync' so
// they run there regardless of which Gecko pthread issued the syscall (matching
// the old SOCKFS-proxied-to-main model).

mergeInto(LibraryManager.library, {
  // --- DNS: keep the synthetic-IP <-> hostname map on the main thread R -------
  // gethostbyname() -> _emscripten_lookup_name allocates a fake 172.x IP and
  // records IP<->name in $DNS. Stock emscripten doesn't proxy it, so when Gecko
  // resolves on a DNS-resolver pthread the mapping lands in THAT worker's
  // (per-thread) $DNS, while wisp_connect (on R) reverse-looks-up an empty map
  // and WISP CONNECTs to the raw IP. Proxy it to R so the alloc and the reverse
  // lookup share one map. (Carried over from wisp-syscalls.js; still a JS
  // override since _emscripten_lookup_name is JS, not a WasmFS C++ syscall.)
  _emscripten_lookup_name__proxy: 'sync',
  _emscripten_lookup_name__deps: ['$UTF8ToString', '$DNS', '$inetPton4'],
  _emscripten_lookup_name: function (name) {
    return inetPton4(DNS.lookup_name(UTF8ToString(name)));
  },

  // --- WISP connection state + helpers (only ever touched on R) --------------
  $WISP__deps: ['$DNS'],
  $WISP: {
    // SocketFile passes errors directly to Emscripten libc, not Linux libc.
    ECONNREFUSED: 14,
    ETIMEDOUT: 73,
    EPIPE: 64,
    conn: null,
    // Lazily open the single ClientConnection to Module.wispUrl (set by index.ts,
    // which also injects the wisp-js ClientConnection class as
    // Module.WispClientConnection). `ready` flips on the WISP handshake (onopen);
    // `streams` maps C++ socket id -> wisp-js ClientStream; `pending` holds
    // connects issued before the handshake completed.
    ensureConn: function () {
      if (WISP.conn) return WISP.conn;
      var url = (typeof Module !== 'undefined') && Module.wispUrl;
      if (!url) { err('[wisp] Module.wispUrl unset; networking disabled'); return null; }
      var Ctor = (typeof Module !== 'undefined') && Module.WispClientConnection;
      if (!Ctor) { err('[wisp] Module.WispClientConnection unset; networking disabled'); return null; }
      // wisp-js requires the endpoint to end with a trailing slash; be lenient.
      if (url[url.length - 1] !== '/') url += '/';
      var conn = { client: null, ready: false, dead: false, timer: null, pending: [], streams: {}, denied: new Set() };
      var client = new Ctor(url);
      conn.client = client;
      // Every failure path (ws error, ws close, handshake timeout, send failure)
      // funnels into WISP.invalidate. First call wins; later callbacks from the old
      // client are ignored (conn.dead), so they can't touch a newer connection.
      client.onopen = function () {
        if (conn.dead) return;
        if (conn.timer) { clearTimeout(conn.timer); conn.timer = null; }
        conn.ready = true;
        var p = conn.pending; conn.pending = [];
        for (var i = 0; i < p.length; i++) { try { p[i](); } catch (e) {} }
      };
      client.onclose = function () { WISP.invalidate(conn, 0); };
      client.onerror = function () { WISP.invalidate(conn, WISP.ECONNREFUSED); };
      var ms = (typeof Module !== 'undefined' && Module.wispHandshakeTimeoutMs) || 15000;
      conn.timer = setTimeout(function () {
        conn.timer = null;
        if (!conn.ready) WISP.invalidate(conn, WISP.ETIMEDOUT);
      }, ms);
      WISP.conn = conn;
      return conn;
    },
    // Retire a connection: detach it so the next request builds a fresh one, clear
    // the handshake timer, EOF/error live streams and fail queued connects exactly
    // once, and close the old socket (wisp-js close() only calls ws.close()).
    invalidate: function (conn, errno) {
      if (conn.dead) return;
      conn.dead = true;
      if (conn.timer) { clearTimeout(conn.timer); conn.timer = null; }
      if (WISP.conn === conn) WISP.conn = null;
      conn.ready = false;
      var ids = Object.keys(conn.streams);
      conn.streams = {};
      for (var i = 0; i < ids.length; i++) {
        var id = ids[i] >>> 0;
        try { errno ? _wisp_set_error(id, errno) : _wisp_set_eof(id); } catch (e) {}
      }
      var p = conn.pending; conn.pending = [];
      for (var j = 0; j < p.length; j++) { try { p[j](errno || WISP.ECONNREFUSED); } catch (e) {} }
      var c = conn.client;
      c.onopen = c.onclose = c.onerror = function () {};
      try { c.close(); } catch (e) {}
    },
    doConnect: function (id, ipBe, port) {
      var conn = WISP.ensureConn();
      if (!conn) { try { _wisp_set_error(id, WISP.ECONNREFUSED); } catch (e) {} return; }
      // ipBe is network order; on little-endian wasm byte 0 is the first octet.
      var dotted = (ipBe & 0xff) + '.' + ((ipBe >>> 8) & 0xff) + '.' +
                   ((ipBe >>> 16) & 0xff) + '.' + ((ipBe >>> 24) & 0xff);
      var host = dotted;
      try { if (DNS.lookup_addr) { var nm = DNS.lookup_addr(dotted); if (nm) host = nm; } } catch (e) {}
      // `failed` is set (with an errno) if the handshake collapsed while this
      // connect was still queued (teardown calls the pending thunk with an arg).
      var go = function (failed) {
        if (failed) { try { _wisp_set_error(id, failed); } catch (e) {} return; }
        var target = host + ':' + (port & 0xffff);
        if (conn.denied.has(target)) {
          // A synchronous failure makes media requests retry in a tight local loop and starve other requests. Closed ids are ignored by the socket table.
          setTimeout(function () { _wisp_set_error(id, WISP.ECONNREFUSED); }, 750);
          return;
        }
        var stream;
        try { stream = conn.client.create_stream(host, port & 0xffff); }
        catch (e) {
          err('[wisp] create_stream failed: ' + e);
          try { _wisp_set_error(id, WISP.ECONNREFUSED); } catch (e2) {}
          WISP.invalidate(conn, WISP.ECONNREFUSED); // socket is unusable (ws.send threw)
          return;
        }
        conn.streams[id] = stream;
        stream.onmessage = function (bytes) {
          if (conn.streams[id] !== stream) return; // stale stream
          var u8 = (bytes instanceof Uint8Array) ? bytes : new Uint8Array(bytes);
          var n = u8.length;
          if (n > 0) {
            // Copy the payload into the wasm heap; _wisp_deliver appends it to the
            // socket's rx buffer (under the File lock) and wakes the poll() futex.
            var ptr = _malloc(n);
            HEAPU8.set(u8, ptr);
            try { _wisp_deliver(id, ptr, n); } finally { _free(ptr); }
          }
        };
        // wisp-js calls onclose(reason) when the server sends CLOSE for this stream.
        stream.onclose = function (reason) {
          if (conn.streams[id] !== stream) return;
          delete conn.streams[id];
          // Back off briefly from targets the gateway explicitly rejected, so media retries do not exhaust the connection quota of other requests.
          if (reason === 0x48) {
            if (!conn.denied.has(target)) {
              conn.denied.add(target);
              setTimeout(function () { conn.denied.delete(target); }, 30000);
            }
            _wisp_set_error(id, WISP.ECONNREFUSED);
          } else {
            _wisp_set_eof(id);
          }
        };
        // WISP TCP doesn't ack connects; treat the stream as connected once CONNECT
        // is sent (matches the old shim's optimistic OPEN). Necko's poll then sees
        // POLLOUT and proceeds.
        try { _wisp_set_connected(id); } catch (e) {}
      };
      if (conn.ready) go(); else conn.pending.push(go);
    },
    doSend: function (id, ptr, len) {
      var conn = WISP.conn;
      if (!conn) return;
      var stream = conn.streams[id];
      if (!stream) return;
      // Copy out of the heap: wisp-js may buffer the reference (per-stream flow
      // control) and send it after this sync-proxied call returns, by which point
      // the heap view is no longer valid.
      try { stream.send(HEAPU8.slice(ptr, ptr + len)); }
      catch (e) { err('[wisp] send failed: ' + e); WISP.invalidate(conn, WISP.EPIPE); }
    },
    doClose: function (id) {
      var conn = WISP.conn;
      if (!conn) return;
      var stream = conn.streams[id];
      if (!stream) return;
      delete conn.streams[id];
      try { stream.close(); } catch (e) {}
    },
  },

  // --- C++ -> JS hooks (proxied to R, where the WebSocket lives) -------------
  wisp_open__proxy: 'sync',
  wisp_open__deps: ['$WISP'],
  wisp_open: function (id) { WISP.ensureConn(); },

  wisp_connect__proxy: 'sync',
  wisp_connect__deps: ['$WISP'],
  wisp_connect: function (id, ipBe, port) { WISP.doConnect(id >>> 0, ipBe >>> 0, port >>> 0); },

  wisp_send__proxy: 'sync',
  wisp_send__deps: ['$WISP'],
  wisp_send: function (id, ptr, len) { WISP.doSend(id >>> 0, ptr, len); },

  wisp_close__proxy: 'sync',
  wisp_close__deps: ['$WISP'],
  wisp_close: function (id) { WISP.doClose(id >>> 0); },
});
