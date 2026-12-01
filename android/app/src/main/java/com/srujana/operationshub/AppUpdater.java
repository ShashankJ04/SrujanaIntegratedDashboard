package com.srujana.operationshub;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.ProgressDialog;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.content.FileProvider;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

final class AppUpdater {
    private static boolean checked;
    private static File pending;

    private AppUpdater() {
    }

    static void discardInstalledDownload(android.content.Context context) {
        if (pending != null) {
            return;
        }
        File apk = new File(new File(context.getCacheDir(), "updates"), "OperationsHub.apk");
        if (apk.isFile()) {
            apk.delete();
        }
    }

    static void check(Activity activity, String baseUrl) {
        if (checked || baseUrl == null || baseUrl.isEmpty() || activity.isFinishing()) {
            return;
        }
        checked = true;
        new Thread(() -> {
            try {
                JSONObject body = getJson(baseUrl + "/app-version");
                int remote = body.optInt("versionCode", 0);
                if (remote <= BuildConfig.VERSION_CODE) {
                    return;
                }
                String name = body.optString("versionName", String.valueOf(remote));
                activity.runOnUiThread(() -> offer(activity, baseUrl, name));
            } catch (Exception ignored) {
                checked = false;
            }
        }, "ops-hub-update").start();
    }

    static void resumeInstall(Activity activity) {
        if (pending == null || activity.isFinishing()) {
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && !activity.getPackageManager().canRequestPackageInstalls()) {
            return;
        }
        File file = pending;
        pending = null;
        launchInstaller(activity, file);
    }

    private static void offer(Activity activity, String baseUrl, String versionName) {
        if (activity.isFinishing()) {
            return;
        }
        new AlertDialog.Builder(activity)
                .setTitle(R.string.update_title)
                .setMessage(activity.getString(R.string.update_message, versionName))
                .setNegativeButton(R.string.later, null)
                .setPositiveButton(R.string.update, (dialog, which) -> download(activity, baseUrl))
                .show();
    }

    private static void download(Activity activity, String baseUrl) {
        ProgressDialog progress = new ProgressDialog(activity);
        progress.setMessage(activity.getString(R.string.downloading));
        progress.setCancelable(false);
        progress.show();
        new Thread(() -> {
            try {
                File dir = new File(activity.getCacheDir(), "updates");
                if (!dir.isDirectory() && !dir.mkdirs()) {
                    throw new IllegalStateException("cache");
                }
                File dest = new File(dir, "OperationsHub.apk");
                downloadFile(baseUrl + "/operations-hub.apk", dest);
                activity.runOnUiThread(() -> {
                    progress.dismiss();
                    install(activity, dest);
                });
            } catch (Exception ignored) {
                activity.runOnUiThread(() -> {
                    progress.dismiss();
                    android.widget.Toast.makeText(activity, R.string.update_failed, android.widget.Toast.LENGTH_LONG).show();
                });
            }
        }, "ops-hub-apk").start();
    }

    private static void install(Activity activity, File file) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && !activity.getPackageManager().canRequestPackageInstalls()) {
            pending = file;
            android.widget.Toast.makeText(activity, R.string.allow_installs, android.widget.Toast.LENGTH_LONG).show();
            Intent settings = new Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + activity.getPackageName()));
            activity.startActivity(settings);
            return;
        }
        launchInstaller(activity, file);
    }

    private static void launchInstaller(Activity activity, File file) {
        Uri uri = FileProvider.getUriForFile(activity, activity.getPackageName() + ".files", file);
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(uri, "application/vnd.android.package-archive");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        activity.startActivity(intent);
    }

    private static JSONObject getJson(String url) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(8000);
        conn.setReadTimeout(8000);
        conn.setInstanceFollowRedirects(true);
        try (InputStream in = conn.getInputStream()) {
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] chunk = new byte[4096];
            int n;
            while ((n = in.read(chunk)) != -1) {
                buf.write(chunk, 0, n);
            }
            return new JSONObject(buf.toString(StandardCharsets.UTF_8.name()));
        } finally {
            conn.disconnect();
        }
    }

    private static void downloadFile(String url, File dest) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(8000);
        conn.setReadTimeout(60000);
        conn.setInstanceFollowRedirects(true);
        try (InputStream in = conn.getInputStream(); FileOutputStream out = new FileOutputStream(dest)) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) != -1) {
                out.write(buf, 0, n);
            }
        } finally {
            conn.disconnect();
        }
    }
}
