package app.tellurion.mobile;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.view.HapticFeedbackConstants;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.annotation.ActivityCallback;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.FileInputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.Signature;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ConcurrentHashMap;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

@CapacitorPlugin(name = "TellurionPhone")
public final class TellurionPhone extends Plugin {
    private static final String ALIAS = "tellurion.phone.v1";
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    // Touchpad batches must not wait behind the picture request, which the computer may hold for a second.
    private final ExecutorService touch = Executors.newSingleThreadExecutor();
    private interface Job { JSObject run() throws Exception; }

    @PluginMethod public void haptic(PluginCall call) {
        String style = call.getString("style");
        final int feedback;
        if ("light".equals(style)) feedback = HapticFeedbackConstants.CLOCK_TICK;
        else if ("medium".equals(style)) feedback = HapticFeedbackConstants.VIRTUAL_KEY;
        else if ("snap".equals(style)) feedback = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                ? HapticFeedbackConstants.CONFIRM : HapticFeedbackConstants.VIRTUAL_KEY;
        else { call.resolve(); return; }

        if (!new Handler(Looper.getMainLooper()).post(() -> {
            try {
                if (getBridge() != null && getBridge().getWebView() != null && localPage()
                        && getBridge().getWebView().hasWindowFocus()) {
                    getBridge().getWebView().performHapticFeedback(feedback);
                }
            } catch (RuntimeException ignored) {
                // Optional feedback on a view that may already be detaching.
            } finally {
                call.resolve();
            }
        })) call.resolve();
    }

    private void runLocal(PluginCall call, Job job) { runLocal(call, worker, job); }
    private void runLocal(PluginCall call, ExecutorService queue, Job job) {
        getActivity().runOnUiThread(() -> {
            if (!localPage()) {
                call.reject("FORBIDDEN");
                return;
            }
            queue.execute(() -> {
                try { call.resolve(job.run()); } catch (Exception ignored) { call.reject("OFFLINE"); }
            });
        });
    }

    private static final int MAX_FILE_BYTES = 4 * 1024 * 1024;
    private byte[] pendingExport;

    private boolean localPage() {
        String url = getBridge().getWebView().getUrl();
        return url != null && "https".equals(Uri.parse(url).getScheme()) &&
                "localhost".equals(Uri.parse(url).getAuthority());
    }

    // A save is always explicit. The caller cannot supply a destination URI.
    // Do not persist the payload in the activity saved state or the bridge.
    @Override protected android.os.Bundle saveInstanceState() { return null; }

    @PluginMethod public void saveFile(PluginCall call) {
        String name = call.getString("name", "");
        String encoded = call.getString("content");
        call.getData().remove("content");
        call.getData().remove("name");
        if (name.isEmpty() || name.length() > 160 || !name.equals(name.trim()) || name.startsWith(".") ||
                name.startsWith("~") || name.getBytes(StandardCharsets.UTF_8).length > 240 ||
                !name.matches("(?i)[^/\\\\:*?\"<>|\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]+\\.(txt|md|csv|json|pdf|png|jpg|jpeg|gif|webp|docx|xlsx|pptx|mp4|mov|m4v|webm)") ||
                encoded == null || encoded.length() > 4 * ((MAX_FILE_BYTES + 2) / 3)) {
            call.reject("INVALID");
            return;
        }
        worker.execute(() -> {
            final byte[] bytes;
            try {
                bytes = Base64.decode(encoded, Base64.NO_WRAP);
                if (bytes.length > MAX_FILE_BYTES) throw new IllegalArgumentException();
            } catch (IllegalArgumentException error) { call.reject("INVALID"); return; }
            getActivity().runOnUiThread(() -> {
                if (!localPage() || pendingExport != null || pendingLarge != null) { call.reject("FORBIDDEN"); return; }
                Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("application/octet-stream");
                intent.putExtra(Intent.EXTRA_LOCAL_ONLY, true);
                intent.putExtra(Intent.EXTRA_TITLE, name);
                pendingExport = bytes;
                try { startActivityForResult(call, intent, "documentSelected"); }
                catch (Exception e) { pendingExport = null; call.reject("SAVE_FAILED"); }
            });
        });
    }

    @ActivityCallback
    private void documentSelected(PluginCall call, ActivityResult result) {
        byte[] bytes = pendingExport;
        pendingExport = null;
        if (call == null) return;
        if (bytes == null || !localPage()) { call.reject("FORBIDDEN"); return; }
        if (result.getResultCode() == Activity.RESULT_CANCELED) {
            JSObject reply = new JSObject();
            reply.put("saved", false);
            call.resolve(reply);
            return;
        }
        Uri uri = result.getData() == null ? null : result.getData().getData();
        if (result.getResultCode() != Activity.RESULT_OK || uri == null || !"content".equals(uri.getScheme())) {
            call.reject("SAVE_FAILED"); return;
        }
        worker.execute(() -> {
            try (OutputStream out = getContext().getContentResolver().openOutputStream(uri, "w")) {
                if (out == null) throw new IllegalStateException();
                out.write(bytes);
            } catch (Exception e) { call.reject("SAVE_FAILED"); return; }
            JSObject reply = new JSObject();
            reply.put("saved", true);
            call.resolve(reply);
        });
    }

    private static final int CHUNK = 384000, TRANSFER_LIMIT = 200 * 1024 * 1024;
    private File partFile;
    private String partRef, partName, partHash;
    private int partTotal;
    private MessageDigest partDigest;
    private volatile File pendingLarge;
    private android.os.Handler expiry = new android.os.Handler(android.os.Looper.getMainLooper());
    private final Runnable purge = () -> { if (!worker.isShutdown()) worker.execute(this::clearPart); };

    private void clearPart() {
        expiry.removeCallbacks(purge);
        if (partFile != null) partFile.delete();
        partFile = null;
        partDigest = null;
    }

    // One private sequential download. The temporary name is never supplied by JS.
    @PluginMethod public void savePart(PluginCall call) {
        String ref = call.getString("ref", ""), name = call.getString("name", "");
        String hash = call.getString("sha256", ""), encoded = call.getString("content", "");
        int offset = call.getInt("offset", -1), total = call.getInt("bytes", -1);
        call.getData().remove("content");
        if (total <= 0 || total > TRANSFER_LIMIT || offset < 0 || offset >= total || offset % CHUNK != 0 ||
            !ref.matches("[0-9a-f]{32}") || !hash.matches("[0-9a-f]{64}") ||
            name.length()>160 || name.getBytes(StandardCharsets.UTF_8).length>240 ||
            !name.equals(name.trim()) || name.startsWith(".") || name.startsWith("~") ||
            !name.matches("(?i)[^/\\\\:*?\"<>|\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]+\\.(txt|md|csv|json|pdf|png|jpg|jpeg|gif|webp|docx|xlsx|pptx|mp4|mov|m4v|webm)") ||
            encoded.length()>512000) { call.reject("INVALID"); return; }
        getActivity().runOnUiThread(() -> {
            if (!localPage() || pendingExport != null || pendingLarge != null) { call.reject("FORBIDDEN"); return; }
            worker.execute(() -> {
                try {
                    byte[] data = Base64.decode(encoded, Base64.NO_WRAP);
                    if (data.length != Math.min(total-offset,CHUNK)) throw new IllegalArgumentException();
                    if (offset == 0) {
                        clearPart();
                        partFile = File.createTempFile("tellurion-export-", ".part", getContext().getCacheDir());
                        partRef=ref; partName=name; partTotal=total; partHash=hash;
                        partDigest=MessageDigest.getInstance("SHA-256");
                    }
                    if (partFile==null || !partFile.isFile() || partFile.length()!=offset || !ref.equals(partRef) ||
                        !name.equals(partName) || total!=partTotal || !hash.equals(partHash)) throw new IllegalArgumentException();
                    try (FileOutputStream out = new FileOutputStream(partFile,true)) { out.write(data); }
                    partDigest.update(data);
                    expiry.removeCallbacks(purge);
                    if (offset+data.length<total) {
                        expiry.postDelayed(purge,20 * 60_000L);
                        JSObject reply=new JSObject();
                        reply.put("received",offset+data.length);
                        call.resolve(reply);
                        return;
                    }
                    if (!hex(partDigest.digest()).equals(hash)) throw new IllegalArgumentException();
                    final File done=partFile;
                    partFile=null;
                    getActivity().runOnUiThread(() -> {
                        if (!localPage() || pendingExport!=null || pendingLarge!=null) { done.delete(); call.reject("FORBIDDEN"); return; }
                        Intent intent=new Intent(Intent.ACTION_CREATE_DOCUMENT);
                        intent.addCategory(Intent.CATEGORY_OPENABLE);
                        intent.setType("application/octet-stream");
                        intent.putExtra(Intent.EXTRA_LOCAL_ONLY, true);
                        intent.putExtra(Intent.EXTRA_TITLE,name);
                        pendingLarge=done;
                        try { startActivityForResult(call,intent,"saveLarge"); }
                        catch (Exception e) { pendingLarge=null; done.delete(); call.reject("SAVE_FAILED"); }
                    });
                } catch (Exception e) { clearPart(); call.reject("SAVE_FAILED"); }
            });
        });
    }

    @ActivityCallback
    private void saveLarge(PluginCall call, ActivityResult result) {
        final File done=pendingLarge;
        pendingLarge=null;
        if (call==null || done==null || !localPage()) {
            if (done!=null) done.delete();
            if (call!=null) call.reject("FORBIDDEN");
            return;
        }
        Uri uri=result.getData()==null ? null : result.getData().getData();
        worker.execute(() -> {
            try {
                boolean saved=result.getResultCode()==Activity.RESULT_OK;
                if (saved) {
                    if (uri==null || !"content".equals(uri.getScheme())) throw new IllegalArgumentException();
                    try (InputStream in=new FileInputStream(done);
                         OutputStream out=getContext().getContentResolver().openOutputStream(uri,"w")) {
                        if (out==null) throw new IllegalStateException();
                        byte[] buf=new byte[64*1024];
                        for (int n;(n=in.read(buf))>=0;) out.write(buf,0,n);
                    }
                } else if (result.getResultCode()!=Activity.RESULT_CANCELED) throw new IllegalArgumentException();
                JSObject reply=new JSObject();
                reply.put("saved",saved);
                reply.put("received",done.length());
                call.resolve(reply);
            } catch (Exception e) { call.reject("SAVE_FAILED"); }
            finally { done.delete(); }
        });
    }

    @Override protected void handleOnDestroy() {
        pendingExport=null;
        if (pendingLarge!=null) pendingLarge.delete();
        expiry.removeCallbacks(purge);
        worker.execute(this::clearPart);
        worker.shutdown();
        touch.shutdown();
        for (HttpsURLConnection conn : apiCalls.values()) conn.disconnect();
        api.shutdownNow();
    }

    private static String hex(byte[] bytes) {
        StringBuilder out = new StringBuilder();
        for (byte b : bytes) out.append(String.format(Locale.ROOT, "%02x", b & 255));
        return out.toString();
    }

    private static KeyStore keys() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        return store;
    }

    @PluginMethod public void key(PluginCall call) {
        runLocal(call, () -> {
            KeyStore store = keys();
            if (!store.containsAlias(ALIAS)) {
                KeyPairGenerator generator = KeyPairGenerator.getInstance("EC", "AndroidKeyStore");
                generator.initialize(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
                    .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                    .setDigests(KeyProperties.DIGEST_SHA256).build());
                generator.generateKeyPair();
            }
            ECPublicKey key = (ECPublicKey) store.getCertificate(ALIAS).getPublicKey();
            byte[] spki = key.getEncoded();
            byte[] raw = java.util.Arrays.copyOfRange(spki, spki.length - 65, spki.length);
            if (raw[0] != 4) throw new IllegalStateException();
            JSObject reply = new JSObject();
            reply.put("platform", "android");
            reply.put("publicKey", hex(raw));
            reply.put("fingerprint", hex(MessageDigest.getInstance("SHA-256").digest(raw)));
            return reply;
        });
    }

    // Convert the two DER integers returned by the Android signing provider to r || s.
    private static byte[] fixed(byte[] der) {
        if (der.length < 8 || der[0] != 48 || der[1] != der.length - 2) throw new IllegalArgumentException();
        byte[] raw = new byte[64];
        int pos = 2;
        for (int end : new int[]{32,64}) {
            if (der[pos++] != 2) throw new IllegalArgumentException();
            int n = der[pos++];
            if (n == 33 && der[pos] == 0) { n--; pos++; }
            if (n < 1 || n > 32) throw new IllegalArgumentException();
            System.arraycopy(der, pos, raw, end - n, n);
            pos += n;
        }
        if (pos != der.length) throw new IllegalArgumentException();
        return raw;
    }

    @PluginMethod public void sign(PluginCall call) {
        runLocal(call, () -> {
            String msg = call.getString("message", "");
            if (msg.length() > 512 || !(msg.startsWith("Tellurion/pair/v1\n") || msg.startsWith("Tellurion/prove/v1\n")
                || msg.matches("Tellurion/phone-write/v1\\n[0-9a-f]{64}\\n[0-9]{13}\\n[0-9a-f]{64}")))
                throw new IllegalArgumentException();
            Signature signer = Signature.getInstance("SHA256withECDSA");
            signer.initSign((PrivateKey) keys().getKey(ALIAS, null));
            signer.update(msg.getBytes(StandardCharsets.UTF_8));
            JSObject reply = new JSObject();
            reply.put("signature", hex(fixed(signer.sign())));
            return reply;
        });
    }

    private static boolean matches(X509Certificate cert, String pin) {
        try {
            cert.checkValidity();
            return hex(MessageDigest.getInstance("SHA-256").digest(cert.getEncoded())).startsWith(pin);
        } catch (Exception e) { return false; }
    }

    @PluginMethod public void exchange(PluginCall call) {
        boolean pad = call.getString("body", "").startsWith("{\"op\":\"pad\",");
        runLocal(call, pad ? touch : worker, () -> {
            String ip = call.getString("address", "");
            String pin = call.getString("pin", "");
            byte[] body = call.getString("body", "").getBytes(StandardCharsets.UTF_8);
            if (body.length > 524288 || !pin.matches("[a-f0-9]{32}") || ip.equals("100.100.100.100")
                || !ip.matches("100\\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])(\\.(0|[1-9][0-9]{0,2})){2}"))
                throw new IllegalArgumentException();
            String op = new org.json.JSONObject(new String(body,StandardCharsets.UTF_8)).optString("op");
            if (body.length > 4096 && !"part".equals(op)) throw new IllegalArgumentException();
            boolean isFile = "file".equals(op);
            int limit = isFile ? 6 * 1024 * 1024 : 524288;
            for (String part : ip.split("\\.")) if (Integer.parseInt(part) > 255) throw new IllegalArgumentException();
            SSLContext tls = SSLContext.getInstance("TLS");
            tls.init(null, new TrustManager[]{new X509TrustManager() {
                public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
                public void checkClientTrusted(X509Certificate[] chain, String auth) throws CertificateException { throw new CertificateException(); }
                public void checkServerTrusted(X509Certificate[] chain, String auth) throws CertificateException {
                    if (chain == null || chain.length == 0 || !matches(chain[0],pin)) throw new CertificateException();
                }
            }}, null);
            HttpsURLConnection conn = (HttpsURLConnection) new URL("https://" + ip + ":43821/phone/v1").openConnection(Proxy.NO_PROXY);
            try {
                conn.setSSLSocketFactory(tls.getSocketFactory());
                conn.setHostnameVerifier((host, session) -> {
                    try { return ip.equals(host) && matches((X509Certificate)session.getPeerCertificates()[0], pin); }
                    catch (Exception ignored) { return false; }
                });
                conn.setConnectTimeout(6000);
                conn.setReadTimeout(14000);
                conn.setUseCaches(false);
                conn.setInstanceFollowRedirects(false);
                conn.setRequestMethod("POST");
                conn.setRequestProperty("Content-Type","application/json");
                conn.setRequestProperty("Connection","close");
                conn.setDoOutput(true);
                conn.setFixedLengthStreamingMode(body.length);
                try (OutputStream out = conn.getOutputStream()) { out.write(body); }
                if (conn.getResponseCode() != 200) throw new IllegalStateException();
                try (InputStream in = conn.getInputStream()) {
                    ByteArrayOutputStream data = new ByteArrayOutputStream();
                    byte[] buf = new byte[4096];
                    for (int n; (n=in.read(buf))!=-1;) {
                        if (data.size()+n > limit) throw new IllegalStateException();
                        data.write(buf,0,n);
                    }
                    JSObject reply = new JSObject();
                    reply.put("body", data.toString("UTF-8"));
                    return reply;
                }
            } finally { conn.disconnect(); }
        });
    }

    // S413: chat with an API service straight from the phone. The key is encrypted by the system
    // keystore, belongs to one address, and is never handed back to the page.
    private static final String API_ALIAS = "tellurion.api.v1";
    private final ExecutorService api = Executors.newCachedThreadPool();
    private final ConcurrentHashMap<String, HttpsURLConnection> apiCalls = new ConcurrentHashMap<>();

    private static String apiBase(PluginCall call) throws Exception {
        String base = call.getString("baseUrl", "");
        URL url = new URL(base);
        if (base.length() > 2048 || !base.matches("https://[A-Za-z0-9.\\-\\[\\]:]+(/[A-Za-z0-9._~\\-/]*)?") || base.endsWith("/")
                || !"https".equals(url.getProtocol()) || url.getHost().isEmpty() || url.getUserInfo() != null)
            throw new IllegalArgumentException();
        return base;
    }

    private android.content.SharedPreferences apiKeys() {
        return getContext().getSharedPreferences("tellurion.api", android.content.Context.MODE_PRIVATE);
    }

    private static SecretKey apiSecret(boolean create) throws Exception {
        KeyStore store = keys();
        if (!store.containsAlias(API_ALIAS)) {
            if (!create) throw new IllegalStateException();
            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            generator.init(new KeyGenParameterSpec.Builder(API_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
            return generator.generateKey();
        }
        return (SecretKey) store.getKey(API_ALIAS, null);
    }

    private String apiKeyFor(String base) throws Exception {
        String saved = apiKeys().getString(base, null);
        if (saved == null) return null;
        byte[] raw = Base64.decode(saved, Base64.NO_WRAP);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, apiSecret(false), new GCMParameterSpec(128, raw, 0, 12));
        cipher.updateAAD(base.getBytes(StandardCharsets.UTF_8));
        return new String(cipher.doFinal(raw, 12, raw.length - 12), StandardCharsets.UTF_8);
    }

    // With "key" this saves it, an empty one forgets it. Without it only tells whether one is saved.
    @PluginMethod public void apiKey(PluginCall call) {
        final String key = call.getString("key");
        call.getData().remove("key");
        runLocal(call, () -> {
            String base = apiBase(call);
            if (key != null && key.isEmpty()) {
                if (!apiKeys().edit().remove(base).commit()) throw new IllegalStateException();
            } else if (key != null) {
                if (!key.matches("[\\x21-\\x7e]{1,4096}")) throw new IllegalArgumentException();
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.ENCRYPT_MODE, apiSecret(true));
                cipher.updateAAD(base.getBytes(StandardCharsets.UTF_8));
                byte[] body = cipher.doFinal(key.getBytes(StandardCharsets.UTF_8)), iv = cipher.getIV();
                if (iv.length != 12) throw new IllegalStateException();
                byte[] raw = java.util.Arrays.copyOf(iv, 12 + body.length);
                System.arraycopy(body, 0, raw, 12, body.length);
                if (!apiKeys().edit().putString(base, Base64.encodeToString(raw, Base64.NO_WRAP)).commit()) throw new IllegalStateException();
            }
            boolean saved;
            try { saved = apiKeyFor(base) != null; } catch (Exception e) { saved = false; }
            JSObject reply = new JSObject();
            reply.put("saved", saved);
            return reply;
        });
    }

    @PluginMethod public void apiStop(PluginCall call) {
        HttpsURLConnection conn = apiCalls.remove(call.getString("id", ""));
        if (conn != null) api.execute(conn::disconnect);
        call.resolve();
    }

    @PluginMethod public void apiRequest(PluginCall call) {
        String id = call.getString("id", ""), body = call.getString("body");
        runLocal(call, api, () -> {
            String base = apiBase(call), path = body == null ? "/models" : "/chat/completions";
            if (!id.matches("[0-9a-f-]{36}")) throw new IllegalArgumentException();
            byte[] bytes = body == null ? null : body.getBytes(StandardCharsets.UTF_8);
            if (bytes != null && bytes.length > 1024 * 1024) throw new IllegalArgumentException();
            String key = apiKeyFor(base);
            if (key == null) throw new IllegalStateException();
            HttpsURLConnection conn = (HttpsURLConnection) new URL(base + path).openConnection();
            if (apiCalls.putIfAbsent(id, conn) != null) throw new IllegalArgumentException();
            try {
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(180000);
                conn.setUseCaches(false);
                conn.setInstanceFollowRedirects(false);
                conn.setRequestProperty("User-Agent", "Tellurion");
                conn.setRequestProperty("Authorization", "Bearer " + key);
                if (bytes != null) {
                    conn.setRequestMethod("POST");
                    conn.setRequestProperty("Content-Type", "application/json");
                    conn.setDoOutput(true);
                    conn.setFixedLengthStreamingMode(bytes.length);
                    try (OutputStream out = conn.getOutputStream()) { out.write(bytes); }
                }
                int status = conn.getResponseCode(), total = 0;
                if (status == 200) try (InputStream in = conn.getInputStream()) {
                    byte[] buf = new byte[8192];
                    for (int n; (n = in.read(buf)) != -1;) {
                        if (!apiCalls.containsKey(id) || (total += n) > 4 * 1024 * 1024) throw new IllegalStateException();
                        JSObject chunk = new JSObject();
                        chunk.put("id", id);
                        chunk.put("data", Base64.encodeToString(buf, 0, n, Base64.NO_WRAP));
                        notifyListeners("apiChunk", chunk);
                    }
                }
                if (!apiCalls.containsKey(id)) throw new IllegalStateException();
                JSObject reply = new JSObject();
                reply.put("status", status);
                return reply;
            } finally {
                apiCalls.remove(id, conn);
                conn.disconnect();
            }
        });
    }
}
