package com.qwenaudio.agent;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Iterator;
import java.util.concurrent.ConcurrentHashMap;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;
import okhttp3.*;

@CapacitorPlugin(name = "LanTls")
public class LanTlsPlugin extends Plugin {
    private final ConcurrentHashMap<String, WebSocket> sockets = new ConcurrentHashMap<>();
    private final OkHttpClient base = new OkHttpClient.Builder()
        .followRedirects(false).followSslRedirects(false).build();

    private OkHttpClient client(PluginCall call) throws Exception {
        String pin = call.getString("fingerprint", "");
        if (!pin.matches("[0-9a-f]{64}")) throw new IOException("Invalid certificate fingerprint");
        byte[] expected = new byte[32];
        for (int i = 0; i < expected.length; i++) {
            int offset = i * 2;
            expected[i] = (byte) Integer.parseInt(pin.substring(offset, offset + 2), 16);
        }
        X509TrustManager trust = new X509TrustManager() {
            public void checkServerTrusted(X509Certificate[] chain, String auth) throws CertificateException {
                try {
                    chain[0].checkValidity();
                    byte[] actual = MessageDigest.getInstance("SHA-256").digest(chain[0].getEncoded());
                    if (!MessageDigest.isEqual(actual, expected)) throw new CertificateException("Gateway certificate changed");
                } catch (Exception e) { throw new CertificateException("Gateway certificate verification failed", e); }
            }
            public void checkClientTrusted(X509Certificate[] c, String a) throws CertificateException {
                throw new CertificateException("Client certificates unsupported");
            }
            public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
        };
        SSLContext tls = SSLContext.getInstance("TLS");
        tls.init(null, new TrustManager[]{trust}, null);
        // OkHttp's normal hostname verification remains active for the IP SAN.
        return base.newBuilder().sslSocketFactory(tls.getSocketFactory(), trust).build();
    }

    private Request.Builder target(PluginCall call, String scheme) throws IOException {
        String url = call.getString("url", "");
        if (!url.startsWith(scheme + "://")) throw new IOException("Secure Gateway endpoint required");
        return new Request.Builder().url(url);
    }

    @PluginMethod public void request(PluginCall call) {
        try {
            Request.Builder builder = target(call, "https");
            JSObject headers = call.getObject("headers", new JSObject());
            for (Iterator<String> it = headers.keys(); it.hasNext();) {
                String key = it.next();
                builder.header(key, headers.getString(key));
            }
            String body = call.getString("body");
            builder.method(call.getString("method", "GET"), body == null ? null :
                RequestBody.create(body, MediaType.parse(headers.optString("content-type", "application/json"))));
            client(call).newCall(builder.build()).enqueue(new Callback() {
                public void onFailure(Call request, IOException error) { call.reject("LAN HTTPS connection failed", error); }
                public void onResponse(Call request, Response response) {
                    try (Response r = response) {
                        JSObject result = new JSObject(), h = new JSObject();
                        for (String key : r.headers().names()) h.put(key, r.header(key));
                        result.put("headers", h);
                        result.put("status", r.code());
                        result.put("body", r.body() == null ? "" : r.body().string());
                        call.resolve(result);
                    } catch (Exception e) { call.reject("LAN response failed", e); }
                }
            });
        } catch (Exception e) { call.reject("LAN HTTPS request failed", e); }
    }

    private void event(String id, String type, String text, int code) {
        JSObject event = new JSObject();
        event.put("id", id); event.put("type", type);
        event.put("text", text); event.put("code", code);
        notifyListeners("socketEvent", event);
    }

    @PluginMethod public void open(PluginCall call) {
        try {
            String id = call.getString("id");
            Request request = target(call, "wss").header("Sec-WebSocket-Protocol",
                String.join(", ", call.getArray("protocols").<String>toList())).build();
            WebSocket socket = client(call).newWebSocket(request, new WebSocketListener() {
                public void onOpen(WebSocket ws, Response r) { event(id, "open", "", 0); }
                public void onMessage(WebSocket ws, String text) { event(id, "message", text, 0); }
                public void onClosing(WebSocket ws, int code, String reason) { ws.close(code, null); }
                public void onClosed(WebSocket ws, int code, String reason) {
                    sockets.remove(id, ws); event(id, "close", "", code);
                }
                public void onFailure(WebSocket ws, Throwable t, Response r) {
                    sockets.remove(id, ws); event(id, "close", "", 1006);
                }
            });
            sockets.put(id, socket);
            call.resolve();
        } catch (Exception e) { call.reject("LAN WSS connection failed", e); }
    }

    @PluginMethod public void send(PluginCall call) {
        WebSocket ws = sockets.get(call.getString("id"));
        // OkHttp acknowledges enqueueing, not transmission. Include its queue
        // so the existing JS microphone backpressure also sees native writes.
        if (ws != null && ws.send(call.getString("text"))) {
            call.resolve(new JSObject().put("bufferedAmount", ws.queueSize()));
        }
        else call.reject("LAN socket is closed");
    }

    @PluginMethod public void getBufferedAmount(PluginCall call) {
        WebSocket ws = sockets.get(call.getString("id"));
        // A close event may still be crossing the bridge after map removal.
        // Let that event preserve the server's close code instead of failing a poll.
        call.resolve(new JSObject().put("bufferedAmount", ws == null ? 0 : ws.queueSize()));
    }

    @PluginMethod public void close(PluginCall call) {
        WebSocket ws = sockets.remove(call.getString("id"));
        if (ws != null) ws.cancel();
        call.resolve();
    }

    @Override protected void handleOnDestroy() {
        for (WebSocket ws : sockets.values()) ws.cancel();
        sockets.clear();
        base.dispatcher().cancelAll();
    }
}
