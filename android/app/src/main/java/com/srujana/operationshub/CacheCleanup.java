package com.srujana.operationshub;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import android.webkit.WebView;

import java.io.File;
import java.util.Arrays;
import java.util.Comparator;

/** Keeps app cache from growing forever without wiping it on every launch. */
final class CacheCleanup {
    private static final String PREFS = "ops_hub";
    private static final String KEY_WEB_TRIM_AT = "web_cache_trim_at";

    /** Camera / temp files older than this are deleted. */
    private static final long FILE_MAX_AGE_MS = 24L * 60 * 60 * 1000;
    /** Always keep a few of the newest captures even if older. */
    private static final int KEEP_NEWEST_CAPTURES = 3;
    private static final int KEEP_NEWEST_DOWNLOADS = 2;
    /** Full WebView disk trim at most this often. */
    private static final long WEB_TRIM_INTERVAL_MS = 7L * 24 * 60 * 60 * 1000;

    private CacheCleanup() {}

    static void runAsync(Context context, WebView webView) {
        Context app = context.getApplicationContext();
        new Thread(
                        () -> {
                            cleanCaptures(app);
                            cleanDownloads(app);
                            maybeTrimWebView(app, webView);
                        },
                        "ops-hub-cache")
                .start();
    }

    static void cleanCaptures(Context context) {
        cleanDir(new File(context.getCacheDir(), "captures"), FILE_MAX_AGE_MS, KEEP_NEWEST_CAPTURES);
    }

    static void cleanDownloads(Context context) {
        cleanDir(new File(context.getCacheDir(), "downloads"), FILE_MAX_AGE_MS, KEEP_NEWEST_DOWNLOADS);
    }

    private static void maybeTrimWebView(Context context, WebView webView) {
        if (webView == null) {
            return;
        }
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        long last = prefs.getLong(KEY_WEB_TRIM_AT, 0L);
        long now = System.currentTimeMillis();
        if (last > 0 && now - last < WEB_TRIM_INTERVAL_MS) {
            return;
        }
        prefs.edit().putLong(KEY_WEB_TRIM_AT, now).apply();
        new Handler(Looper.getMainLooper())
                .post(
                        () -> {
                            try {
                                // true = disk + RAM; only every ~7 days so old phones stay snappy day-to-day.
                                webView.clearCache(true);
                            } catch (Exception ignored) {
                                // WebView may already be gone.
                            }
                        });
    }

    private static void cleanDir(File dir, long maxAgeMs, int keepNewest) {
        if (dir == null || !dir.isDirectory()) {
            return;
        }
        File[] files = dir.listFiles(File::isFile);
        if (files == null || files.length == 0) {
            return;
        }
        Arrays.sort(files, Comparator.comparingLong(File::lastModified).reversed());
        long cutoff = System.currentTimeMillis() - maxAgeMs;
        int maxTotal = keepNewest + 10;
        for (int i = 0; i < files.length; i++) {
            if (i < keepNewest) {
                continue;
            }
            File file = files[i];
            if (file.lastModified() < cutoff || i >= maxTotal) {
                //noinspection ResultOfMethodCallIgnored
                file.delete();
            }
        }
    }
}
