package com.srujana.operationshub;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.content.ContentValues;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.View;
import android.print.PrintManager;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.core.content.FileProvider;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.TextView;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.ContextCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.journeyapps.barcodescanner.BarcodeCallback;
import com.journeyapps.barcodescanner.BarcodeResult;
import com.journeyapps.barcodescanner.BarcodeView;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

public class MainActivity extends AppCompatActivity {
    private static final String PREFS = "ops_hub";
    private static final String KEY_URL = "base_url";
    private static final long HANDLE_VISIBLE_MS = 4000L;

    private final Runnable hideHandle = this::hideHandleNow;

    private WebView webView;
    private View setup;
    private View scanner;
    private View sheet;
    private View handle;
    private EditText serverUrl;
    private EditText sheetUrl;
    private BarcodeView barcodeView;
    private ScanFrameView scanFrame;
    private boolean siteVisible;
    private View offline;
    private TextView offlineUrl;
    private WebView printView;
    private String printToken = "";
    private final Object saveLock = new Object();
    private FileOutputStream saveOut;
    private File saveFile;
    private String saveName;
    private final AtomicBoolean scanHandled = new AtomicBoolean(true);
    private ValueCallback<Uri[]> filePathCallback;
    private Uri pendingCameraUri;

    private final BarcodeCallback barcodeCallback = new BarcodeCallback() {
        @Override
        public void barcodeResult(BarcodeResult result) {
            if (result == null || result.getText() == null || result.getText().isEmpty()) {
                return;
            }
            finishScan(result.getText());
        }
    };

    private final ActivityResultLauncher<String> cameraPermission =
            registerForActivityResult(new ActivityResultContracts.RequestPermission(), granted -> {
                if (Boolean.TRUE.equals(granted)) {
                    openScanner();
                } else {
                    Toast.makeText(this, R.string.camera_denied, Toast.LENGTH_LONG).show();
                    deliverScan("");
                }
            });

    private final ActivityResultLauncher<Intent> fileChooser =
            registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), result -> {
                deliverFileChooserResult(result.getResultCode(), result.getData());
            });

    private final ActivityResultLauncher<String> cameraForCapture =
            registerForActivityResult(new ActivityResultContracts.RequestPermission(), granted -> {
                if (Boolean.TRUE.equals(granted)) {
                    launchPendingCapture();
                } else {
                    cancelFileChooser(R.string.camera_denied);
                }
            });

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        WindowCompat.setDecorFitsSystemWindows(getWindow(), true);
        setContentView(R.layout.activity_main);
        AppUpdater.discardInstalledDownload(this);

        webView = findViewById(R.id.web);
        offline = findViewById(R.id.offline);
        offlineUrl = findViewById(R.id.offline_url);
        setup = findViewById(R.id.setup);
        scanner = findViewById(R.id.scanner);
        sheet = findViewById(R.id.sheet_scrim);
        handle = findViewById(R.id.server_handle);
        serverUrl = findViewById(R.id.server_url);
        sheetUrl = findViewById(R.id.sheet_url);
        barcodeView = findViewById(R.id.barcode);
        scanFrame = findViewById(R.id.scan_frame);
        Button open = findViewById(R.id.open);
        Button save = findViewById(R.id.sheet_save);

        prepareWebView();
        // Trim old captures/temps in the background; WebView disk cache only ~weekly.
        CacheCleanup.runAsync(this, webView);
        findViewById(R.id.offline_retry).setOnClickListener(v -> retrySite());
        findViewById(R.id.offline_server).setOnClickListener(v -> {
            hideOffline();
            showSheet();
        });
        open.setOnClickListener(v -> commitUrl(serverUrl.getText().toString()));
        save.setOnClickListener(v -> commitUrl(sheetUrl.getText().toString()));
        sheet.setOnClickListener(v -> hideSheet());
        findViewById(R.id.scan_close).setOnClickListener(v -> finishScan(""));
        handle.setOnLongClickListener(v -> {
            showSheet();
            return true;
        });

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (scanner.getVisibility() == View.VISIBLE) {
                    finishScan("");
                    return;
                }
                if (sheet.getVisibility() == View.VISIBLE) {
                    hideSheet();
                    return;
                }
                if (siteVisible && webView.canGoBack()) {
                    webView.goBack();
                    return;
                }
                setEnabled(false);
                getOnBackPressedDispatcher().onBackPressed();
                setEnabled(true);
            }
        });

        String saved = getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_URL, "");
        serverUrl.setText(saved);
        sheetUrl.setText(saved);
        if (saved == null || saved.isEmpty()) {
            showSetup();
        } else {
            showSite(saved);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (scanner.getVisibility() == View.VISIBLE) {
            barcodeView.resume();
            return;
        }
        if (siteVisible) {
            flashHandle();
            AppUpdater.check(this, savedUrl());
        }
        AppUpdater.resumeInstall(this);
    }

    @Override
    protected void onPause() {
        handle.removeCallbacks(hideHandle);
        barcodeView.pause();
        CookieManager.getInstance().flush();
        super.onPause();
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void prepareWebView() {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(webView, true);
        webView.addJavascriptInterface(new ScanBridge(this), "OpsHubAndroid");
        webView.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) ->
                saveHttpDownload(url, userAgent, contentDisposition, mimeType));
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(
                    WebView view,
                    ValueCallback<Uri[]> filePathCallback,
                    FileChooserParams fileChooserParams) {
                if (MainActivity.this.filePathCallback != null) {
                    MainActivity.this.filePathCallback.onReceiveValue(null);
                    MainActivity.this.filePathCallback = null;
                }
                MainActivity.this.filePathCallback = filePathCallback;
                pendingCameraUri = null;
                try {
                    if (fileChooserParams.isCaptureEnabled()) {
                        // Take photo — camera only (after permission).
                        if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.CAMERA)
                                != PackageManager.PERMISSION_GRANTED) {
                            cameraForCapture.launch(Manifest.permission.CAMERA);
                            return true;
                        }
                        launchPendingCapture();
                        return true;
                    }
                    // Choose file — documents / gallery only (no broken Camera tile).
                    fileChooser.launch(buildContentIntent(fileChooserParams));
                    return true;
                } catch (Exception ex) {
                    cancelFileChooser(R.string.file_picker_fail);
                    return true;
                }
            }
        });
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String scheme = request.getUrl().getScheme();
                return scheme == null || !(scheme.equals("http") || scheme.equals("https"));
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                hideOffline();
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                CookieManager.getInstance().flush();
                if (url != null && (url.contains("://") && (url.endsWith("/login") || url.contains("/login?")))) {
                    view.clearHistory();
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request != null && request.isForMainFrame()) {
                    showOffline(request.getUrl() == null ? "" : request.getUrl().toString());
                }
            }
        });
    }

    private void launchPendingCapture() {
        try {
            Intent camera = buildCameraIntent();
            fileChooser.launch(camera);
        } catch (Exception ex) {
            cancelFileChooser(R.string.camera_open_fail);
        }
    }

    private void cancelFileChooser(int messageRes) {
        ValueCallback<Uri[]> callback = filePathCallback;
        filePathCallback = null;
        pendingCameraUri = null;
        if (callback != null) {
            callback.onReceiveValue(null);
        }
        Toast.makeText(this, messageRes, Toast.LENGTH_LONG).show();
    }

    private void deliverFileChooserResult(int resultCode, Intent data) {
        ValueCallback<Uri[]> callback = filePathCallback;
        Uri cameraUri = pendingCameraUri;
        filePathCallback = null;
        pendingCameraUri = null;
        if (callback == null) {
            return;
        }
        if (resultCode != RESULT_OK) {
            callback.onReceiveValue(null);
            return;
        }
        Uri[] uris = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
        if ((uris == null || uris.length == 0) && cameraUri != null) {
            File captured = uriToFileIfExists(cameraUri);
            if (captured != null && captured.length() > 0) {
                uris = new Uri[] { cameraUri };
            }
        }
        callback.onReceiveValue(uris);
        // Drop stale camera files after a successful attach.
        new Thread(() -> CacheCleanup.cleanCaptures(getApplicationContext()), "ops-hub-captures")
                .start();
    }

    private File uriToFileIfExists(Uri uri) {
        if (uri == null) {
            return null;
        }
        String path = uri.getPath();
        if (path == null) {
            return null;
        }
        // content://…/captures/name.jpg → find matching cache file by name
        String name = uri.getLastPathSegment();
        if (name == null || name.isEmpty()) {
            return null;
        }
        File file = new File(new File(getCacheDir(), "captures"), name);
        return file.isFile() ? file : null;
    }

    private Intent buildContentIntent(WebChromeClient.FileChooserParams params) {
        try {
            return params.createIntent();
        } catch (Exception ex) {
            Intent content = new Intent(Intent.ACTION_GET_CONTENT);
            content.addCategory(Intent.CATEGORY_OPENABLE);
            content.setType("*/*");
            content.putExtra(Intent.EXTRA_MIME_TYPES, new String[] {
                    "application/pdf",
                    "image/jpeg",
                    "image/png",
                    "image/*",
                    "application/msword",
                    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                    "application/vnd.ms-excel",
                    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            });
            return Intent.createChooser(content, getString(R.string.file_picker_title));
        }
    }

    private Intent buildCameraIntent() {
        File dir = new File(getCacheDir(), "captures");
        if (!dir.exists() && !dir.mkdirs()) {
            throw new IllegalStateException("capture dir");
        }
        File photo = new File(dir, "capture_" + System.currentTimeMillis() + ".jpg");
        Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".files", photo);
        pendingCameraUri = uri;

        Intent intent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
        intent.putExtra(MediaStore.EXTRA_OUTPUT, uri);
        intent.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
        intent.setClipData(ClipData.newUri(getContentResolver(), "capture", uri));

        int grant = Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION;
        List<ResolveInfo> cameras = getPackageManager()
                .queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY);
        if (cameras == null || cameras.isEmpty()) {
            pendingCameraUri = null;
            throw new IllegalStateException("no camera app");
        }
        for (ResolveInfo info : cameras) {
            if (info.activityInfo == null) {
                continue;
            }
            grantUriPermission(info.activityInfo.packageName, uri, grant);
        }
        // Explicit target avoids ActivityNotFound / silent no-op on some OEMs.
        ResolveInfo first = cameras.get(0);
        intent.setClassName(first.activityInfo.packageName, first.activityInfo.name);
        return intent;
    }

    void startScanner() {
        if (scanner.getVisibility() == View.VISIBLE) {
            return;
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            cameraPermission.launch(Manifest.permission.CAMERA);
            return;
        }
        openScanner();
    }

    private void openScanner() {
        scanHandled.set(false);
        hideSheet();
        scanner.setVisibility(View.VISIBLE);
        handle.setVisibility(View.GONE);
        scanFrame.start();
        setLightStatus(false);
        barcodeView.resume();
        barcodeView.decodeContinuous(barcodeCallback);
    }

    private void finishScan(String text) {
        if (!scanHandled.compareAndSet(false, true)) {
            return;
        }
        barcodeView.pause();
        scanFrame.stop();
        scanner.setVisibility(View.GONE);
        handle.setVisibility(View.GONE);
        setLightStatus(true);
        deliverScan(text);
    }

    private void deliverScan(String text) {
        if (!siteVisible) {
            return;
        }
        String quoted = JSONObject.quote(text == null ? "" : text);
        webView.evaluateJavascript(
                "window.__opsHubScanResult && window.__opsHubScanResult(" + quoted + ")",
                null);
    }

    private void commitUrl(String raw) {
        String url = normalize(raw);
        if (url == null) {
            Toast.makeText(this, R.string.bad_url, Toast.LENGTH_LONG).show();
            return;
        }
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_URL, url).apply();
        serverUrl.setText(url);
        sheetUrl.setText(url);
        hideSheet();
        showSite(url);
    }

    private void showSite(String url) {
        siteVisible = true;
        setup.setVisibility(View.GONE);
        webView.setVisibility(View.VISIBLE);
        hideOffline();
        flashHandle();
        AppUpdater.check(this, url);
        if (!url.equals(webView.getUrl())) {
            webView.loadUrl(url);
        }
    }

    private void showOffline(String url) {
        if (!siteVisible || scanner.getVisibility() == View.VISIBLE) {
            return;
        }
        offlineUrl.setText(url == null ? "" : url);
        offline.setVisibility(View.VISIBLE);
        handle.setVisibility(View.GONE);
    }

    private void hideOffline() {
        if (offline != null) {
            offline.setVisibility(View.GONE);
        }
    }

    private void retrySite() {
        hideOffline();
        if (webView.getUrl() == null) {
            webView.loadUrl(savedUrl());
            return;
        }
        webView.reload();
    }

    private void hideHandleNow() {
        if (sheet.getVisibility() == View.VISIBLE) {
            return;
        }
        handle.animate().alpha(0f).setDuration(350).withEndAction(() -> {
            handle.setVisibility(View.GONE);
            handle.setAlpha(1f);
        });
    }

    private void flashHandle() {
        if (!siteVisible || scanner.getVisibility() == View.VISIBLE) {
            return;
        }
        handle.animate().cancel();
        handle.removeCallbacks(hideHandle);
        handle.setAlpha(1f);
        handle.setVisibility(View.VISIBLE);
        handle.postDelayed(hideHandle, HANDLE_VISIBLE_MS);
    }

    private String savedUrl() {
        return getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_URL, "");
    }

    private void showSetup() {
        siteVisible = false;
        setup.setVisibility(View.VISIBLE);
        webView.setVisibility(View.GONE);
        handle.setVisibility(View.GONE);
    }

    private void showSheet() {
        sheetUrl.setText(getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_URL, ""));
        sheet.setVisibility(View.VISIBLE);
    }

    private void hideSheet() {
        sheet.setVisibility(View.GONE);
    }

    private void setLightStatus(boolean light) {
        WindowInsetsControllerCompat controller = new WindowInsetsControllerCompat(getWindow(), getWindow().getDecorView());
        controller.setAppearanceLightStatusBars(light);
    }

    void startSave(String name) {
        synchronized (saveLock) {
            closeSaveLocked();
            String safe = (name == null || name.trim().isEmpty()) ? "download.xlsx" : name.trim();
            safe = safe.replaceAll("[\\\\/:*?\"<>|]", "_");
            saveName = safe;
            File dir = new File(getCacheDir(), "downloads");
            if (!dir.isDirectory() && !dir.mkdirs()) {
                return;
            }
            saveFile = new File(dir, safe);
            try {
                saveOut = new FileOutputStream(saveFile);
            } catch (Exception ex) {
                saveOut = null;
                saveFile = null;
            }
        }
    }

    void appendSave(String chunk) {
        if (chunk == null || chunk.isEmpty()) {
            return;
        }
        synchronized (saveLock) {
            if (saveOut == null) {
                return;
            }
            try {
                saveOut.write(Base64.decode(chunk, Base64.DEFAULT));
            } catch (Exception ex) {
                closeSaveLocked();
            }
        }
    }

    void finishSave() {
        File file;
        String name;
        synchronized (saveLock) {
            try {
                if (saveOut != null) {
                    saveOut.close();
                }
            } catch (Exception ignored) {
                // The file may still be usable.
            }
            saveOut = null;
            file = saveFile;
            name = saveName;
            saveFile = null;
            saveName = null;
        }
        if (file == null || !file.isFile()) {
            runOnUiThread(() -> Toast.makeText(this, R.string.download_failed, Toast.LENGTH_LONG).show());
            return;
        }
        runOnUiThread(() -> publishDownload(file, name));
    }

    private void closeSaveLocked() {
        try {
            if (saveOut != null) {
                saveOut.close();
            }
        } catch (Exception ignored) {
            // Closing a failed download should not surface another error.
        }
        saveOut = null;
        saveFile = null;
        saveName = null;
    }

    private void publishDownload(File file, String name) {
        String mime = mimeFor(name);
        try {
            Uri uri = copyToDownloads(file, name, mime);
            Toast.makeText(this, getString(R.string.saved_download, name), Toast.LENGTH_LONG).show();
            try {
                android.content.Intent view = new android.content.Intent(android.content.Intent.ACTION_VIEW);
                view.setDataAndType(uri, mime);
                view.addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION);
                startActivity(android.content.Intent.createChooser(view, name));
            } catch (Exception ignored) {
                // The file is already in Downloads. Opening it is optional.
            }
        } catch (Exception ex) {
            Toast.makeText(this, R.string.download_failed, Toast.LENGTH_LONG).show();
        } finally {
            file.delete();
        }
    }

    private Uri copyToDownloads(File file, String name, String mime) throws Exception {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentValues values = new ContentValues();
            values.put(MediaStore.Downloads.DISPLAY_NAME, name);
            values.put(MediaStore.Downloads.MIME_TYPE, mime);
            values.put(MediaStore.Downloads.IS_PENDING, 1);
            Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) {
                throw new IllegalStateException("downloads");
            }
            try (OutputStream out = getContentResolver().openOutputStream(uri);
                 java.io.InputStream in = new java.io.FileInputStream(file)) {
                if (out == null) {
                    throw new IllegalStateException("stream");
                }
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) != -1) {
                    out.write(buf, 0, n);
                }
            }
            values.clear();
            values.put(MediaStore.Downloads.IS_PENDING, 0);
            getContentResolver().update(uri, values, null, null);
            return uri;
        }
        File dest = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), name);
        try (OutputStream out = new FileOutputStream(dest);
             java.io.InputStream in = new java.io.FileInputStream(file)) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) != -1) {
                out.write(buf, 0, n);
            }
        }
        return androidx.core.content.FileProvider.getUriForFile(this, getPackageName() + ".files", dest);
    }

    private void saveHttpDownload(String url, String userAgent, String disposition, String mime) {
        if (url == null || url.startsWith("blob:") || url.startsWith("data:")) {
            return;
        }
        String name = fileNameFromDisposition(disposition, url);
        android.app.DownloadManager manager = (android.app.DownloadManager) getSystemService(DOWNLOAD_SERVICE);
        if (manager == null) {
            return;
        }
        android.app.DownloadManager.Request request = new android.app.DownloadManager.Request(Uri.parse(url));
        String cookie = CookieManager.getInstance().getCookie(url);
        if (cookie != null) {
            request.addRequestHeader("Cookie", cookie);
        }
        if (userAgent != null) {
            request.addRequestHeader("User-Agent", userAgent);
        }
        request.setMimeType(mime);
        request.setTitle(name);
        request.setNotificationVisibility(android.app.DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
        request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
        try {
            manager.enqueue(request);
            Toast.makeText(this, getString(R.string.saved_download, name), Toast.LENGTH_LONG).show();
        } catch (Exception ex) {
            Toast.makeText(this, R.string.download_failed, Toast.LENGTH_LONG).show();
        }
    }

    private static String fileNameFromDisposition(String disposition, String url) {
        if (disposition != null) {
            int idx = disposition.indexOf("filename=");
            if (idx >= 0) {
                String name = disposition.substring(idx + 9).replace("\"", "").trim();
                int semi = name.indexOf(';');
                if (semi >= 0) {
                    name = name.substring(0, semi).trim();
                }
                if (!name.isEmpty()) {
                    return name;
                }
            }
        }
        String path = Uri.parse(url).getLastPathSegment();
        return path == null || path.isEmpty() ? "download.xlsx" : path;
    }

    private static String mimeFor(String name) {
        String lower = name == null ? "" : name.toLowerCase();
        if (lower.endsWith(".pdf")) {
            return "application/pdf";
        }
        if (lower.endsWith(".csv")) {
            return "text/csv";
        }
        return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    }

    void printUrl(String raw) {
        if (raw == null) {
            return;
        }
        String url = raw.trim();
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            return;
        }
        Uri parsed = Uri.parse(url);
        Uri.Builder clean = parsed.buildUpon().clearQuery();
        for (String key : parsed.getQueryParameterNames()) {
            if ("print".equals(key) || "opsprint".equals(key)) {
                continue;
            }
            for (String value : parsed.getQueryParameters(key)) {
                clean.appendQueryParameter(key, value);
            }
        }
        clean.appendQueryParameter("opsprint", "1");
        url = clean.build().toString();
        ensurePrintView();
        printToken = url + "#" + System.currentTimeMillis();
        String token = printToken;
        printView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String finished) {
                if (!token.equals(printToken) || finished == null || finished.startsWith("about:")) {
                    return;
                }
                view.evaluateJavascript(
                        "(function(){var imgs=[].filter.call(document.images,function(i){return !i.complete;});"
                                + "function ready(){if(window.OpsHubAndroid){OpsHubAndroid.printReady("
                                + JSONObject.quote(token) + ");}}"
                                + "if(!imgs.length){ready();return;}var left=imgs.length;"
                                + "imgs.forEach(function(i){var done=function(){left-=1;if(left===0)ready();};"
                                + "i.addEventListener('load',done);i.addEventListener('error',done);});})()",
                        null);
            }
        });
        printView.loadUrl(url);
    }

    void onPrintReady(String token) {
        if (printView == null || token == null || !token.equals(printToken)) {
            return;
        }
        printToken = "";
        PrintManager manager = (PrintManager) getSystemService(PRINT_SERVICE);
        if (manager == null) {
            return;
        }
        manager.print(getString(R.string.app_name), printView.createPrintDocumentAdapter(getString(R.string.app_name)), null);
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void ensurePrintView() {
        if (printView != null) {
            return;
        }
        printView = new WebView(this);
        WebSettings settings = printView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(printView, true);
        printView.addJavascriptInterface(new ScanBridge(this), "OpsHubAndroid");
        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(1080, 1600);
        params.leftMargin = -4000;
        ((ViewGroup) findViewById(android.R.id.content)).addView(printView, params);
    }

    static String normalize(String raw) {
        if (raw == null) {
            return null;
        }
        String url = raw.trim();
        if (url.isEmpty()) {
            return null;
        }
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            url = "http://" + url;
        }
        while (url.endsWith("/")) {
            url = url.substring(0, url.length() - 1);
        }
        return url;
    }
}
