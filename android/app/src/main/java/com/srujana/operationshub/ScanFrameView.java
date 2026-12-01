package com.srujana.operationshub;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.PorterDuff;
import android.graphics.PorterDuffXfermode;
import android.graphics.RectF;
import android.util.AttributeSet;
import android.view.View;
import android.view.animation.LinearInterpolator;

public class ScanFrameView extends View {
    private final Paint dim = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint clear = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint bracket = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint line = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final RectF frame = new RectF();
    private float phase;
    private ValueAnimator anim;

    public ScanFrameView(Context context, AttributeSet attrs) {
        super(context, attrs);
        setLayerType(LAYER_TYPE_SOFTWARE, null);
        dim.setColor(0xB3000000);
        clear.setXfermode(new PorterDuffXfermode(PorterDuff.Mode.CLEAR));
        bracket.setColor(0xFFC4511A);
        bracket.setStyle(Paint.Style.STROKE);
        bracket.setStrokeWidth(dp(4));
        bracket.setStrokeCap(Paint.Cap.ROUND);
        line.setColor(0xFFC4511A);
        line.setStrokeWidth(dp(2));
        line.setStrokeCap(Paint.Cap.ROUND);
    }

    void start() {
        if (anim != null) {
            return;
        }
        anim = ValueAnimator.ofFloat(0f, 1f);
        anim.setDuration(1600);
        anim.setRepeatMode(ValueAnimator.REVERSE);
        anim.setRepeatCount(ValueAnimator.INFINITE);
        anim.setInterpolator(new LinearInterpolator());
        anim.addUpdateListener(animation -> {
            phase = (float) animation.getAnimatedValue();
            invalidate();
        });
        anim.start();
    }

    void stop() {
        if (anim != null) {
            anim.cancel();
            anim = null;
        }
    }

    @Override
    protected void onDraw(Canvas canvas) {
        float width = getWidth();
        float height = getHeight();
        float size = Math.min(width * 0.78f, height * 0.46f);
        float left = (width - size) / 2f;
        float top = height * 0.24f;
        frame.set(left, top, left + size, top + size);

        int checkpoint = canvas.saveLayer(0, 0, width, height, null);
        canvas.drawRect(0, 0, width, height, dim);
        canvas.drawRoundRect(frame, dp(20), dp(20), clear);
        canvas.restoreToCount(checkpoint);

        float arm = dp(28);
        float inset = bracket.getStrokeWidth();
        corner(canvas, frame.left + inset, frame.top + inset, 1, 1, arm);
        corner(canvas, frame.right - inset, frame.top + inset, -1, 1, arm);
        corner(canvas, frame.left + inset, frame.bottom - inset, 1, -1, arm);
        corner(canvas, frame.right - inset, frame.bottom - inset, -1, -1, arm);

        float y = frame.top + dp(18) + phase * (frame.height() - dp(36));
        canvas.drawLine(frame.left + dp(16), y, frame.right - dp(16), y, line);
    }

    private void corner(Canvas canvas, float x, float y, float dx, float dy, float arm) {
        canvas.drawLine(x, y, x + dx * arm, y, bracket);
        canvas.drawLine(x, y, x, y + dy * arm, bracket);
    }

    private float dp(float value) {
        return value * getResources().getDisplayMetrics().density;
    }
}
