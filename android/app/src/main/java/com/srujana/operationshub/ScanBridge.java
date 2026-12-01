package com.srujana.operationshub;

import android.webkit.JavascriptInterface;

public class ScanBridge {
    private final MainActivity activity;

    ScanBridge(MainActivity activity) {
        this.activity = activity;
    }

    @JavascriptInterface
    public void scan() {
        activity.runOnUiThread(activity::startScanner);
    }

    @JavascriptInterface
    public void printUrl(String url) {
        activity.runOnUiThread(() -> activity.printUrl(url));
    }

    @JavascriptInterface
    public void printReady(String token) {
        activity.runOnUiThread(() -> activity.onPrintReady(token));
    }

    @JavascriptInterface
    public void startSave(String name) {
        activity.startSave(name);
    }

    @JavascriptInterface
    public void appendSave(String chunk) {
        activity.appendSave(chunk);
    }

    @JavascriptInterface
    public void finishSave() {
        activity.finishSave();
    }
}
